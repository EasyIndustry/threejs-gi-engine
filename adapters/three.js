// La GI dinámica en three (WebGL2): una grilla de sondas DDGI (Majercik et al. 2019) que se
// actualiza cada cuadro trazando rayos en la GPU contra el BVH de three-mesh-bvh.
//
// Cada cuadro:
//  1. Si algo marcado `userData.giDynamic` se movió (o cambió su material), se reescriben sus
//     posiciones en la geometría dinámica, `refit()` de su BVH y se suben sus texturas.
//  2. Trazado: un pase de fragmentos donde cada píxel es (rayo, sonda). En el impacto: sol directo
//     (Lambert × un rayo de sombra), luces emisivas analíticas (esferas, con rayo de sombra),
//     emisivo, y la irradiancia de la propia grilla del cuadro anterior × albedo (rebotes
//     infinitos). Si no pega, el cielo. El rayo toma el impacto más cercano de los dos BVH.
//  3. Mezcla: dos pases sobre los atlas octaédricos (irradiancia y distancia media/media²) con
//     histéresis, bordes incluidos. Ping-pong: se lee el atlas de antes y se escribe el otro.
//  4. Reubicación y clasificación: con los mismos rayos, cada sonda trazada se corre hacia el
//     espacio libre (si está metida en algo o pegada a una superficie) y se apaga si no aporta
//     (adentro de algo, o sin superficies en su celda). Las apagadas trazan pocos rayos.
//  5. Los materiales estándar parchados (`apply`) leen la grilla: 8 sondas con pesos DDGI, en sus
//     posiciones reubicadas, y (opcional) el AO de contacto en pantalla modula la luz indirecta.
//
// Con `budgetMs`, las sondas por cuadro se ajustan solas según el timer query de la GPU.
//
// La luz directa del sol en lo que se ve la sigue poniendo three (DirectionalLight con sombras);
// la grilla da la indirecta (y la del cielo, y la de las luces emisivas).
import { MeshBVH, MeshBVHUniformStruct, FloatVertexAttributeTexture, BVHShaderGLSL, SAH, CENTER } from 'three-mesh-bvh';
import {
  normalizeOptions, mergeOptions, probesThisFrame, probeOrder, gridFromBounds, gridInsideBox, resolutionForSpacing, resolutionForProbeCount, atlasLayout,
  randomRotation, rotate, fixedRayCount, rayDirection, boostedHysteresis, lightChanged, adjustProbesPerFrame, ema,
  PROBE_ACTIVE, PROBE_INSIDE,
} from '../src/index.js';
import { createContact } from './contact.js';
import { collectGeometry, writePositions, writeColors, materialColors, visibleForGI } from './geometry.js';
import * as G from './glsl.js';

/** @typedef {typeof import('three')} THREE */
/** @typedef {[number, number, number]} Vec3 */

/**
 * @typedef {{ direction: Vec3 | import('three').Vector3, color?: any, intensity?: number }} SunSpec
 * @typedef {{ top?: any, bottom?: any, intensity?: number }} SkySpec
 * @typedef {import('../src/options.js').GIOptions & {
 *   THREE: THREE, renderer: import('three').WebGLRenderer, scene: import('three').Scene,
 *   sun?: SunSpec | import('three').DirectionalLight, sky?: SkySpec, envMap?: import('three').Texture | null,
 *   sync?: boolean,
 * }} CreateGIOptions
 */

const LUMA = [0.2126, 0.7152, 0.0722];

/**
 * Crea la GI. `update(dt)` va cada cuadro antes de `renderer.render`.
 * @param {Partial<CreateGIOptions> & { THREE: THREE, renderer: import('three').WebGLRenderer, scene: import('three').Scene }} opts
 */
/** @type {WeakMap<any, any>} */ const uniformesPorRenderer = new WeakMap();

export function createGI(opts) {
  const { THREE, renderer, scene } = opts;
  if (!renderer.capabilities.isWebGL2) throw new Error('createGI necesita WebGL2');
  let o = normalizeOptions(opts);
  const gl = renderer.getContext();

  // ---------- uniformes compartidos (por referencia) entre los pases y los materiales ----------
  const U = {
    giIrr: { value: /** @type {any} */ (null) }, giDist: { value: /** @type {any} */ (null) },
    giOrigin: { value: new THREE.Vector3() }, giSpacing: { value: new THREE.Vector3(1, 1, 1) },
    giRes: { value: new THREE.Vector3(2, 2, 2) }, // ivec3
    giIrrAtlas: { value: new THREE.Vector4() }, giDistAtlas: { value: new THREE.Vector4() },
    giBias: { value: o.bias }, giMaxDist: { value: 1 }, giIntensity: { value: o.intensity }, giEnabled: { value: 1 },
    giProbes: { value: /** @type {any} */ (null) },
    // contacto (los lee solo el material)
    giContact: { value: /** @type {any} */ (null) }, giContactSize: { value: new THREE.Vector4(1, 1, 1, 1) },
    giContactMode: { value: 0 }, giContactStrength: { value: 1 }, giContactMB: { value: 1 },
  };
  // Los materiales leen siempre los mismos objetos de uniform (uno por renderer): una GI nueva
  // (apagar y prender) reusa el programa ya compilado y le cambia los valores, sin compilar ni
  // acumular programas. Una sola GI parchando materiales por renderer a la vez.
  const comunes = uniformesPorRenderer.get(renderer);
  if (comunes) for (const k of Object.keys(U)) { const u = /** @type {any} */ (U)[k]; if (comunes[k]) { comunes[k].value = u.value; /** @type {any} */ (U)[k] = comunes[k]; } else comunes[k] = u; }
  else uniformesPorRenderer.set(renderer, U);
  const L = { // luces emisivas analíticas
    numLights: { value: 0 },
    lightPos: { value: Array.from({ length: Math.max(1, o.maxLights) }, () => new THREE.Vector4()) },
    lightRad: { value: Array.from({ length: Math.max(1, o.maxLights) }, () => new THREE.Vector3()) },
  };
  // las direcciones de los rayos de este cuadro (Fibonacci girada), una por texel
  const dirsData = new Float32Array(1024 * 4);
  const dirsTex = new THREE.DataTexture(dirsData, 1024, 1, THREE.RGBAFormat, THREE.FloatType);
  dirsTex.minFilter = dirsTex.magFilter = THREE.NearestFilter;
  const shared = {
    giTotal: { value: 1 }, giOffset: { value: 0 }, giCount: { value: 1 }, giRays: { value: o.raysPerProbe }, giDirs: { value: dirsTex },
    giOrder: { value: /** @type {any} */ (null) }, giOrderInv: { value: /** @type {any} */ (null) },
  };

  // ---------- BVH: estático y dinámico ----------
  const structS = new MeshBVHUniformStruct(), structD = new MeshBVHUniformStruct();
  const albS = new FloatVertexAttributeTexture(), emiS = new FloatVertexAttributeTexture();
  const albD = new FloatVertexAttributeTexture(), emiD = new FloatVertexAttributeTexture();
  /** @type {any} */ let estatica = null;
  /** @type {any} */ let dinamica = null;
  /** @type {MeshBVH | null} */ let bvhD = null;
  /** @type {any[]} */ let luces = [];
  /** @type {Map<any, { m: Float64Array, c: string }>} */ const vistos = new Map();

  // ---------- pases a pantalla completa ----------
  const camara = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
  const quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2));
  quad.frustumCulled = false;
  const escenaQuad = new THREE.Scene();
  escenaQuad.add(quad);
  const sol = { sunDir: { value: new THREE.Vector3(0, 1, 0) }, sunColor: { value: new THREE.Vector3() } };
  const cielo = { skyTop: { value: new THREE.Vector3(0.5, 0.7, 1) }, skyBottom: { value: new THREE.Vector3(0.2, 0.2, 0.2) }, skyMap: { value: /** @type {any} */ (null) }, useSkyMap: { value: 0 } };
  const traceMat = new THREE.ShaderMaterial({
    glslVersion: THREE.GLSL3,
    vertexShader: G.FULLSCREEN_VERT,
    fragmentShader: G.traceFragment({ shaderStructs: BVHShaderGLSL.bvh_struct_definitions, shaderIntersectFunction: BVHShaderGLSL.common_functions + BVHShaderGLSL.bvh_ray_functions }, o.maxLights),
    uniforms: {
      ...U, ...L, ...shared, ...sol, ...cielo,
      bvhS: { value: structS }, bvhD: { value: structD },
      albedoS: { value: albS }, emissiveS: { value: emiS }, albedoD: { value: albD }, emissiveD: { value: emiD },
      giFeedback: { value: o.feedback ? 1 : 0 }, giEnergy: { value: o.energy }, giEps: { value: 1e-3 }, giSeed: { value: 0 }, giFixed: { value: 32 }, giClassifyOn: { value: 1 },
    },
    depthTest: false, depthWrite: false,
  });
  const mezcla = {
    giPrev: { value: /** @type {any} */ (null) }, giRaysTex: { value: /** @type {any} */ (null) },
    giHyst: { value: o.hysteresis }, giFirst: { value: 1 },
    giChanges: { value: Array.from({ length: 8 }, () => new THREE.Vector4()) }, giNumChanges: { value: 0 }, giLocalHyst: { value: o.convergence.localHysteresis },
  };
  const irrMat = new THREE.ShaderMaterial({
    glslVersion: THREE.GLSL3, vertexShader: G.FULLSCREEN_VERT, fragmentShader: G.blendIrradianceFragment(o.maxLights),
    uniforms: { ...U, ...L, ...shared, ...mezcla, giPrev: { value: null }, giHyst: { value: o.hysteresis } }, depthTest: false, depthWrite: false,
  });
  const distMat = new THREE.ShaderMaterial({
    glslVersion: THREE.GLSL3, vertexShader: G.FULLSCREEN_VERT, fragmentShader: G.BLEND_DISTANCE_FRAGMENT,
    uniforms: { ...U, ...shared, ...mezcla, giPrev: { value: null }, giHyst: { value: o.distanceHysteresis }, giSharpness: { value: o.sharpness }, giDistCos: { value: Math.pow(1e-3, 1 / o.sharpness) } }, depthTest: false, depthWrite: false,
  });
  const probeMat = new THREE.ShaderMaterial({
    glslVersion: THREE.GLSL3, vertexShader: G.FULLSCREEN_VERT, fragmentShader: G.PROBE_UPDATE_FRAGMENT,
    uniforms: {
      ...U, ...shared, giRaysTex: { value: null }, giPrevProbes: { value: null }, giFixed: { value: 32 },
      giRelocate: { value: 1 }, giClassify: { value: 1 }, giMinFront: { value: 0.1 }, giBackThr: { value: o.backfaceThreshold }, giRate: { value: o.relocationRate },
    },
    depthTest: false, depthWrite: false,
  });
  const reduceMat = new THREE.ShaderMaterial({
    glslVersion: THREE.GLSL3, vertexShader: G.FULLSCREEN_VERT, fragmentShader: G.REDUCE_FRAGMENT,
    uniforms: { giSrc: { value: null }, giBlock: { value: new THREE.Vector2(1, 1) } }, depthTest: false, depthWrite: false,
  });

  /** @type {import('three').WebGLRenderTarget | null} */ let raysRT = null;
  /** @type {import('three').WebGLRenderTarget[]} */ let irrRT = [], distRT = [], probeRT = [];
  let probeFront = 0;
  let front = 0;
  const reduceRT = new THREE.WebGLRenderTarget(32, 32, { type: THREE.FloatType, minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter, depthBuffer: false });

  /** @type {import('../src/grid.js').Grid} */ let grid = { origin: [0, 0, 0], spacing: [1, 1, 1], resolution: [2, 2, 2], count: 8 };
  let offset = 0, primeraVuelta = 0, frame = 0, empujon = 0;
  /** @type {{ center: import('three').Vector3, radius: number, ttl: number }[]} */ let cambios = [];
  /** @type {{ direction: Vec3, color: Vec3, intensity: number } | null} */ let solAntes = null;
  let cieloAntes = '';
  let habilitada = true;
  let ppf = 1;                 // sondas por cuadro ahora (con presupuesto, cambia sola)
  /** @type {number | null} */ let gpuEma = null;
  let ultimoAjuste = 0, avisoCamara = false;
  const contacto = createContact(THREE, renderer, U);

  const stats = {
    probes: 0, probesPerFrame: 0, raysPerFrame: 0, trianglesStatic: 0, trianglesDynamic: 0, lights: 0,
    gpuMs: /** @type {number | null} */ (null), syncMs: /** @type {number | null} */ (null), cpuMs: 0, refitMs: 0, refits: 0,
    hysteresis: o.hysteresis, frame: 0, timer: 'none', rebuildMs: 0,
    contactMs: /** @type {number | null} */ (null), budgetMs: /** @type {number | null} */ (null), gpuMsAvg: /** @type {number | null} */ (null),
    resolution: /** @type {number[]} */ ([2, 2, 2]),
  };

  // ---------- medición de GPU ----------
  const ext = gl.getExtension('EXT_disjoint_timer_query_webgl2');
  stats.timer = ext ? 'EXT_disjoint_timer_query_webgl2' : (opts.sync ? 'gl.finish' : 'none');
  /** @type {{ q: WebGLQuery, kind: 'gi' | 'contact' }[]} */ const consultas = [];
  /** @type {WebGLQuery[]} */ const libres = [];

  function leerConsultas() {
    while (consultas.length) {
      const { q, kind } = consultas[0];
      if (!gl.getQueryParameter(q, gl.QUERY_RESULT_AVAILABLE)) break;
      const disjoint = gl.getParameter(/** @type {any} */ (ext).GPU_DISJOINT_EXT);
      const ns = gl.getQueryParameter(q, gl.QUERY_RESULT);
      if (!disjoint) {
        if (kind === 'gi') { stats.gpuMs = ns / 1e6; gpuEma = ema(gpuEma, stats.gpuMs); stats.gpuMsAvg = gpuEma; }
        else stats.contactMs = ns / 1e6;
      }
      libres.push(consultas.shift()?.q ?? q);
    }
  }
  /** @param {'gi' | 'contact'} kind */
  function empezarConsulta(kind) {
    if (!ext || consultas.length >= 8) return null;
    const q = libres.pop() ?? gl.createQuery();
    gl.beginQuery(ext.TIME_ELAPSED_EXT, /** @type {WebGLQuery} */ (q));
    return { q: /** @type {WebGLQuery} */ (q), kind };
  }
  function terminarConsulta(/** @type {any} */ c) {
    if (!c) return;
    gl.endQuery(/** @type {any} */ (ext).TIME_ELAPSED_EXT); consultas.push(c);
  }

  // ---------- render targets ----------
  const rtAtlas = (/** @type {number} */ w, /** @type {number} */ h) => new THREE.WebGLRenderTarget(w, h, {
    type: THREE.HalfFloatType, format: THREE.RGBAFormat, minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter,
    depthBuffer: false, generateMipmaps: false, colorSpace: THREE.NoColorSpace,
  });

  function limpiar(/** @type {import('three').WebGLRenderTarget} */ rt, /** @type {number} */ a = 0) {
    const prev = renderer.getRenderTarget(), c = new THREE.Color(), al = renderer.getClearAlpha();
    renderer.getClearColor(c);
    renderer.setRenderTarget(rt); renderer.setClearColor(0x000000, a); renderer.clear(true, false, false);
    renderer.setClearColor(c, al); renderer.setRenderTarget(prev);
  }

  // la textura de rayos tiene lugar para todas las sondas si hay presupuesto (así cambiar las
  // sondas por cuadro es cambiar el viewport, sin volver a crearla)
  function crearRayos() {
    raysRT?.dispose();
    const n = probesThisFrame(o.probesPerFrame, grid.count);
    const filas = o.budgetMs != null ? grid.count : n;
    raysRT = new THREE.WebGLRenderTarget(o.raysPerProbe + Math.max(1, o.maxLights), filas, {
      type: THREE.FloatType, format: THREE.RGBAFormat, minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter, depthBuffer: false, generateMipmaps: false,
    });
    shared.giRays.value = o.raysPerProbe;
    // con presupuesto se arranca bajo y sube (cada 8 cuadros, como mucho ×1,25): sin tirones al empezar
    ponerPPF(o.budgetMs != null ? Math.min(n, 256) : n);
    stats.budgetMs = o.budgetMs;
  }

  function ponerPPF(/** @type {number} */ n) {
    ppf = Math.max(1, Math.min(n, grid.count, /** @type {any} */ (raysRT).height));
    /** @type {any} */ (raysRT).viewport.set(0, 0, /** @type {any} */ (raysRT).width, ppf);
    shared.giCount.value = ppf;
    stats.probesPerFrame = ppf; stats.raysPerFrame = ppf * o.raysPerProbe;
  }

  // el orden en que se recorren las sondas (tandas parejas por toda la grilla)
  function crearOrden() {
    shared.giOrder.value?.dispose(); shared.giOrderInv.value?.dispose();
    const { order, inverse } = probeOrder(grid.count);
    const W = 4096, H = Math.ceil(grid.count / W);
    const tex = (/** @type {Uint32Array} */ a) => {
      const d = new Float32Array(W * H); d.set(a);
      const t = new THREE.DataTexture(d, W, H, THREE.RedFormat, THREE.FloatType);
      t.minFilter = t.magFilter = THREE.NearestFilter; t.needsUpdate = true;
      return t;
    };
    shared.giOrder.value = tex(order); shared.giOrderInv.value = tex(inverse);
  }

  function crearSondas() {
    for (const rt of probeRT) rt.dispose();
    const [nx, ny, nz] = grid.resolution;
    const opt = { type: THREE.FloatType, format: THREE.RGBAFormat, minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter, depthBuffer: false, generateMipmaps: false };
    probeRT = [new THREE.WebGLRenderTarget(nx, ny * nz, opt), new THREE.WebGLRenderTarget(nx, ny * nz, opt)];
    limpiarSondas();
  }
  /** Todas en su lugar de la grilla y prendidas. */
  function limpiarSondas() {
    for (const rt of probeRT) limpiar(rt, 1);
    probeFront = 0; U.giProbes.value = probeRT[0].texture;
  }

  function crearAtlas() {
    for (const rt of [...irrRT, ...distRT]) rt.dispose();
    const li = atlasLayout(grid.count, o.irradianceResolution), ld = atlasLayout(grid.count, o.distanceResolution);
    irrRT = [rtAtlas(li.width, li.height), rtAtlas(li.width, li.height)];
    distRT = [rtAtlas(ld.width, ld.height), rtAtlas(ld.width, ld.height)];
    for (const rt of irrRT) limpiar(rt, 0);
    for (const rt of distRT) limpiar(rt, 1);
    U.giIrrAtlas.value.set(li.cols, o.irradianceResolution, li.width, li.height);
    U.giDistAtlas.value.set(ld.cols, o.distanceResolution, ld.width, ld.height);
    front = 0;
    U.giIrr.value = irrRT[0].texture; U.giDist.value = distRT[0].texture;
  }

  function armarGrilla() {
    const b = o.bounds === 'auto' ? cajaEstatica() : o.bounds;
    const res = o.resolution == null ? resolutionForProbeCount(b, o.maxProbes) : typeof o.resolution === 'number' ? resolutionForSpacing(b, o.resolution) : o.resolution;
    grid = o.bounds === 'auto' ? gridInsideBox(b, res) : gridFromBounds(b, res);
    U.giOrigin.value.fromArray(grid.origin); U.giSpacing.value.fromArray(grid.spacing); U.giRes.value.fromArray(grid.resolution);
    const [sx, sy, sz] = grid.spacing;
    U.giMaxDist.value = o.maxDistance ?? 1.5 * Math.hypot(sx, sy, sz);
    traceMat.uniforms.giEps.value = Math.min(sx, sy, sz) * 2e-3;
    shared.giTotal.value = grid.count;
    stats.probes = grid.count; stats.resolution = [...grid.resolution];
    probeMat.uniforms.giMinFront.value = o.minFrontface * Math.min(sx, sy, sz);
    crearAtlas(); crearSondas(); crearOrden(); crearRayos();
    gpuEma = null;
    offset = 0; primeraVuelta = grid.count;
    if (debugMesh) armarDebug();
  }

  /** @returns {{ min: Vec3, max: Vec3 }} */
  function cajaEstatica() {
    const box = new THREE.Box3();
    if (estatica?.triangles) box.setFromBufferAttribute(/** @type {any} */ (estatica.geometry.attributes.position));
    else box.setFromObject(scene);
    if (box.isEmpty()) throw new Error("bounds: 'auto' no encontró geometría: pasá bounds { min, max }");
    return { min: box.min.toArray(), max: box.max.toArray() };
  }

  // ---------- geometría ----------
  const esDinamica = (/** @type {any} */ m) => !!m.userData?.giDynamic;

  function construirDinamica() {
    dinamica = collectGeometry(THREE, scene, (m) => esDinamica(m) && !m.userData?.giHelper);
    bvhD = new MeshBVH(dinamica.geometry, { strategy: CENTER, maxLeafSize: 8 });
    structD.updateFrom(bvhD);
    albD.updateFrom(dinamica.albedo); emiD.updateFrom(dinamica.emissive);
    stats.trianglesDynamic = dinamica.triangles;
    vistos.clear();
    for (const part of dinamica.parts) vistos.set(part.mesh, { m: new Float64Array(part.mesh.matrixWorld.elements), c: firmaMaterial(part.mesh) });
  }

  function rebuild() {
    const t0 = performance.now();
    scene.updateMatrixWorld(true);
    estatica = collectGeometry(THREE, scene, (m) => !esDinamica(m) && !m.userData?.giHelper);
    const bvhS = new MeshBVH(estatica.geometry, { strategy: SAH, maxLeafSize: 4 });
    structS.updateFrom(bvhS);
    albS.updateFrom(estatica.albedo); emiS.updateFrom(estatica.emissive);
    stats.trianglesStatic = estatica.triangles;
    construirDinamica();
    luces = [];
    scene.traverse((m) => { if (/** @type {any} */ (m).isMesh && m.userData?.giLight) luces.push(m); });
    luces = luces.slice(0, o.maxLights);
    armarGrilla();
    stats.rebuildMs = performance.now() - t0;
  }

  const firmaMaterial = (/** @type {any} */ m) => {
    const ms = Array.isArray(m.material) ? m.material : [m.material];
    return ms.map((x) => { const c = materialColors(THREE, x); return [...c.albedo, ...c.emissive].map((v) => v.toFixed(4)).join(','); }).join(';') + (visibleForGI(m) ? '' : 'x');
  };

  // ---------- sol, cielo, luces ----------
  const v3 = (/** @type {any} */ x) => (x?.isVector3 ? x.toArray() : [...x]);
  const lineal = (/** @type {any} */ c) => { const k = c?.isColor ? c : new THREE.Color(c ?? 0xffffff); return [k.r, k.g, k.b]; };
  /** @type {any} */ let solSpec = opts.sun ?? { direction: [0.3, 1, 0.2], color: 0xffffff, intensity: 0 };
  /** @type {any} */ let cieloSpec = opts.sky ?? { top: 0x9ec6ff, bottom: 0x40372f, intensity: 1 };
  let envMap = opts.envMap ?? null;

  /** @returns {{ direction: Vec3, color: Vec3, intensity: number }} */
  function leerSol() {
    if (solSpec.isDirectionalLight) {
      const p = solSpec.getWorldPosition(new THREE.Vector3()), t = solSpec.target.getWorldPosition(new THREE.Vector3());
      return { direction: p.sub(t).normalize().toArray(), color: lineal(solSpec.color), intensity: solSpec.visible ? solSpec.intensity : 0 };
    }
    const d = new THREE.Vector3().fromArray(v3(solSpec.direction)).normalize();
    return { direction: d.toArray(), color: lineal(solSpec.color), intensity: solSpec.intensity ?? 1 };
  }

  function aplicarSolYCielo() {
    const s = leerSol();
    sol.sunDir.value.fromArray(s.direction);
    sol.sunColor.value.fromArray(s.color).multiplyScalar(s.intensity);
    if (solAntes && lightChanged(solAntes, s, o.sunThreshold)) empujar();
    solAntes = s;
    const k = cieloSpec.intensity ?? 1;
    if (envMap) { cielo.useSkyMap.value = 1; cielo.skyMap.value = envMap; cielo.skyTop.value.set(k, k, k); }
    else {
      cielo.useSkyMap.value = 0;
      cielo.skyTop.value.fromArray(lineal(cieloSpec.top)).multiplyScalar(k);
      cielo.skyBottom.value.fromArray(lineal(cieloSpec.bottom)).multiplyScalar(k);
    }
    const firma = [...cielo.skyTop.value.toArray(), ...cielo.skyBottom.value.toArray(), envMap?.uuid ?? ''].join(',');
    if (cieloAntes && firma !== cieloAntes) empujar();
    cieloAntes = firma;
  }

  /** @type {Map<any, string>} */ const lucesAntes = new Map();
  function aplicarLuces() {
    const s = new THREE.Sphere();
    let n = 0;
    for (const m of luces) {
      if (n >= o.maxLights) break;
      const vis = visibleForGI(m);
      const mats = Array.isArray(m.material) ? m.material : [m.material];
      const e = mats.reduce((acc, x) => { const c = materialColors(THREE, x).emissive; return acc.map((v, a) => Math.max(v, c[a])); }, [0, 0, 0]);
      if (!m.geometry.boundingSphere) m.geometry.computeBoundingSphere();
      s.copy(m.geometry.boundingSphere).applyMatrix4(m.matrixWorld);
      const encendida = vis && Math.max(...e) > 0;
      const firma = encendida ? [...s.center.toArray(), s.radius, ...e].map((v) => v.toFixed(4)).join(',') : 'off';
      const antes = lucesAntes.get(m);
      if (antes !== undefined && antes !== firma) empujar();
      lucesAntes.set(m, firma);
      if (!encendida) continue;
      L.lightPos.value[n].set(s.center.x, s.center.y, s.center.z, s.radius);
      L.lightRad.value[n].fromArray(e);
      n++;
    }
    L.numLights.value = n;
    stats.lights = n;
  }

  // ---------- objetos dinámicos ----------
  const esfera = new THREE.Sphere();
  function revisarDinamicos() {
    if (!dinamica?.parts.length) return;
    let movio = false, color = false;
    for (const part of dinamica.parts) {
      const m = part.mesh, v = vistos.get(m);
      if (!v) continue;
      const e = m.matrixWorld.elements;
      let distinta = false;
      for (let i = 0; i < 16; i++) if (Math.abs(e[i] - v.m[i]) > 1e-7) { distinta = true; break; }
      if (distinta) {
        // cerca de donde estaba y de donde está ahora, la histéresis baja (se olvida más rápido)
        if (!m.geometry.boundingSphere) m.geometry.computeBoundingSphere();
        const rad = (/** @type {ArrayLike<number>} */ mat) => { esfera.copy(m.geometry.boundingSphere).applyMatrix4(new THREE.Matrix4().fromArray(mat)); return { center: esfera.center.clone(), radius: esfera.radius }; };
        const extra = o.convergence.localRadius * Math.max(...grid.spacing);
        for (const s of [rad(v.m), rad(e)]) agregarCambio(s.center, s.radius + extra);
        v.m.set(e); movio = true;
      }
      const c = firmaMaterial(m);
      if (c !== v.c) { v.c = c; color = true; }
    }
    if (movio || color) {
      const t0 = performance.now();
      if (movio) { writePositions(THREE, dinamica); /** @type {MeshBVH} */ (bvhD).refit(); structD.updateFrom(/** @type {MeshBVH} */ (bvhD)); }
      if (color) { writeColors(THREE, dinamica); albD.updateFrom(dinamica.albedo); emiD.updateFrom(dinamica.emissive); }
      stats.refitMs = performance.now() - t0; stats.refits++;
    }
  }

  function agregarCambio(/** @type {import('three').Vector3} */ center, /** @type {number} */ radius) {
    // juntar con uno cercano si lo hay (arrastrar genera uno por cuadro)
    const cerca = cambios.find((c) => c.center.distanceTo(center) < radius * 0.5);
    if (cerca) { cerca.center.lerp(center, 0.5); cerca.radius = Math.max(cerca.radius, radius); cerca.ttl = duracionEmpujon(); return; }
    cambios.push({ center, radius, ttl: duracionEmpujon() });
    if (cambios.length > 8) cambios.shift();
  }

  // el empujón dura `convergence.frames` vueltas de actualización: si se actualiza 1 de cada N
  // sondas por cuadro, N veces más cuadros (si no, termina antes de que le toque a la mayoría)
  const duracionEmpujon = () => Math.round(o.convergence.frames * Math.max(1, grid.count / Math.max(1, ppf)));
  let empujonTotal = 1;
  function empujar() { empujonTotal = duracionEmpujon(); empujon = empujonTotal; }

  // ---------- un pase ----------
  function pase(/** @type {import('three').Material} */ mat, /** @type {import('three').WebGLRenderTarget} */ rt) {
    quad.material = mat;
    renderer.setRenderTarget(rt);
    renderer.render(escenaQuad, camara);
  }

  /**
   * Un cuadro de GI: trazar y mezclar. Antes de `renderer.render`.
   * @param {number} [_dt]
   */
  /** Las direcciones de los rayos de este cuadro: los fijos y el resto, Fibonacci girada al azar. */
  function direcciones() {
    const R = randomRotation(), n = o.raysPerProbe, F = fixedRayCount(n, o.fixedRays);
    traceMat.uniforms.giFixed.value = F; probeMat.uniforms.giFixed.value = F;
    const rot = (/** @type {any} */ d) => rotate(R, d);
    for (let i = 0; i < n; i++) {
      const d = rayDirection(i, n, F, rot);
      const l = Math.hypot(d[0], d[1], d[2]);
      dirsData[i * 4] = d[0] / l; dirsData[i * 4 + 1] = d[1] / l; dirsData[i * 4 + 2] = d[2] / l; dirsData[i * 4 + 3] = 0;
    }
    dirsTex.needsUpdate = true;
  }

  /** Con presupuesto: cada 8 cuadros, acercar las sondas por cuadro a `budgetMs` (lo medido llega atrasado). */
  function presupuesto() {
    if (o.budgetMs == null || gpuEma == null || frame - ultimoAjuste < 8) return;
    ultimoAjuste = frame;
    const n = adjustProbesPerFrame(ppf, gpuEma, o.budgetMs, grid.count, { min: Math.min(32, grid.count), step: 32 });
    if (n !== ppf) ponerPPF(n);
  }

  /**
   * Un cuadro de GI: trazar, mezclar, reubicar y (si hay cámara y está prendido) el contacto.
   * Antes de `renderer.render`.
   * @param {number} [_dt] @param {import('three').Camera} [camera] para el contacto en pantalla
   */
  function update(_dt, camera) {
    if (!estatica) rebuild();
    if (!habilitada) return;
    const t0 = performance.now();
    if (ext) leerConsultas();
    presupuesto();
    scene.updateMatrixWorld();
    aplicarSolYCielo();
    revisarDinamicos();
    aplicarLuces();

    const prevRT = renderer.getRenderTarget(), prevAuto = renderer.autoClear, prevXR = renderer.xr.enabled;
    renderer.autoClear = false; renderer.xr.enabled = false;
    if (opts.sync) gl.finish();
    const ts = performance.now();
    const q = empezarConsulta('gi');

    const n = shared.giCount.value;
    shared.giOffset.value = offset;
    direcciones();
    traceMat.uniforms.giSeed.value = Math.random() * 100;
    traceMat.uniforms.giFeedback.value = o.feedback ? 1 : 0;
    traceMat.uniforms.giClassifyOn.value = o.classification ? 1 : 0;
    pase(traceMat, /** @type {any} */ (raysRT));

    const h = boostedHysteresis(o.hysteresis, empujon, empujonTotal, o.convergence.hysteresis);
    const hd = boostedHysteresis(o.distanceHysteresis, empujon, empujonTotal, Math.min(o.convergence.hysteresis, o.distanceHysteresis));
    stats.hysteresis = h;
    const primera = primeraVuelta > 0 ? 1 : 0;
    const vivos = cambios.filter((c) => c.ttl > 0).slice(-8);
    vivos.forEach((c, i) => mezcla.giChanges.value[i].set(c.center.x, c.center.y, c.center.z, c.radius));
    mezcla.giNumChanges.value = vivos.length;
    mezcla.giLocalHyst.value = o.convergence.localHysteresis;
    for (const [mat, rts, hy] of /** @type {const} */ ([[irrMat, irrRT, h], [distMat, distRT, hd]])) {
      mat.uniforms.giPrev.value = rts[front].texture;
      mat.uniforms.giRaysTex.value = /** @type {any} */ (raysRT).texture;
      mat.uniforms.giHyst.value = hy;
      mat.uniforms.giFirst.value = primera;
      pase(mat, rts[1 - front]);
    }
    front = 1 - front;
    U.giIrr.value = irrRT[front].texture; U.giDist.value = distRT[front].texture;

    if (o.relocation || o.classification) {
      const pu = probeMat.uniforms;
      pu.giRaysTex.value = /** @type {any} */ (raysRT).texture; pu.giPrevProbes.value = probeRT[probeFront].texture;
      pu.giRelocate.value = o.relocation ? 1 : 0; pu.giClassify.value = o.classification ? 1 : 0;
      pu.giBackThr.value = o.backfaceThreshold; pu.giRate.value = o.relocationRate;
      pase(probeMat, probeRT[1 - probeFront]);
      probeFront = 1 - probeFront; U.giProbes.value = probeRT[probeFront].texture;
    }

    terminarConsulta(q);
    if (opts.sync) { gl.finish(); stats.syncMs = performance.now() - ts; }

    // contacto en pantalla
    const c = o.contact;
    if (!c.enabled) U.giContactMode.value = 0;
    else if (c.source) { U.giContact.value = c.source; U.giContactMode.value = 2; U.giContactStrength.value = Math.min(1, c.intensity); }
    else if (camera) {
      const qc = empezarConsulta('contact');
      contacto.render(scene, camera, { radius: c.radius ?? 0.6 * Math.min(...grid.spacing), intensity: c.intensity, samples: c.samples, scale: c.scale });
      terminarConsulta(qc);
      U.giContactMode.value = 1; U.giContactStrength.value = 1;
    } else {
      U.giContactMode.value = 0;
      if (!avisoCamara) { avisoCamara = true; console.warn('threejs-gi-engine: contact necesita la cámara: gi.update(dt, camera)'); }
    }
    U.giContactMB.value = c.multiBounce ? 1 : 0;
    renderer.setRenderTarget(prevRT); renderer.autoClear = prevAuto; renderer.xr.enabled = prevXR;

    offset = (offset + n) % grid.count;
    primeraVuelta = Math.max(0, primeraVuelta - n);
    empujon = Math.max(0, empujon - 1);
    for (const c of cambios) c.ttl--;
    cambios = cambios.filter((c) => c.ttl > 0);
    frame++; stats.frame = frame;
    stats.cpuMs = performance.now() - t0;
  }

  // ---------- materiales ----------
  /** @type {Map<any, { obc: any, key: any, propio: any, vivo: { v: boolean } }>} */ const parchados = new Map();
  /** @param {any} mat */
  function parchar(mat) {
    if (!mat?.isMeshStandardMaterial || parchados.has(mat)) return;
    const obc = mat.onBeforeCompile, key = mat.customProgramCacheKey;
    // `vivo` en falso deja el parche inerte (pasa de largo): así se suelta aunque otro (p. ej. las
    // sombras en cascada) haya encadenado su parche arriba de este después
    const vivo = { v: true };
    const propio = function (/** @type {any} */ shader, /** @type {any} */ r) {
      obc?.call(mat, shader, r);
      if (!vivo.v) return;
      Object.assign(shader.uniforms, U);
      shader.fragmentShader = shader.fragmentShader
        .replace('#include <common>', `#include <common>\n${G.GI_PARS}\n${G.CONTACT_PARS}`)
        .replace('#include <lights_fragment_maps>', `#include <lights_fragment_maps>\n${G.GI_APPLY}`);
    };
    mat.onBeforeCompile = propio;
    mat.customProgramCacheKey = () => vivo.v ? `${key.call(mat)}|ddgi2` : key.call(mat);
    parchados.set(mat, { obc, key, propio, vivo });
    mat.needsUpdate = true;
  }

  /**
   * Que lean la GI: un material estándar/físico, o todos los de un objeto (y sus hijos).
   * @param {import('three').Material | import('three').Object3D} target
   */
  function apply(target) {
    const t = /** @type {any} */ (target);
    if (t.isMaterial) { parchar(t); return; }
    t.traverse((/** @type {any} */ m) => { if (m.material && !m.userData?.giHelper) (Array.isArray(m.material) ? m.material : [m.material]).forEach(parchar); });
  }

  // ---------- debug: las sondas ----------
  /** @type {import('three').InstancedMesh | null} */ let debugMesh = null;
  const debugU = { giRadius: { value: 0.05 }, giDebugStates: { value: 1 } };
  function armarDebug() {
    const visible = debugMesh?.parent != null;
    if (debugMesh) { debugMesh.removeFromParent(); debugMesh.dispose(); }
    const mat = new THREE.ShaderMaterial({ vertexShader: G.PROBE_VERT, fragmentShader: G.PROBE_FRAG, uniforms: { ...U, ...debugU } });
    debugMesh = new THREE.InstancedMesh(new THREE.SphereGeometry(1, 16, 12), mat, grid.count);
    debugMesh.frustumCulled = false;
    debugMesh.userData.giHelper = true; debugMesh.userData.giIgnore = true;
    debugU.giRadius.value = Math.min(...grid.spacing) * 0.12;
    if (visible) scene.add(debugMesh);
  }
  /**
   * Dibujar las sondas (esferitas con la irradiancia de cada dirección). Con `states` (por
   * defecto), las apagadas van chiquitas (gris: vacías; bordó: adentro de algo) y las reubicadas
   * con un casquete magenta abajo.
   * @param {boolean} on @param {{ states?: boolean }} [o]
   */
  function debug(on, { states = true } = {}) {
    debugU.giDebugStates.value = states ? 1 : 0;
    if (!debugMesh) armarDebug();
    const d = /** @type {import('three').InstancedMesh} */ (debugMesh);
    if (on) scene.add(d); else d.removeFromParent();
  }

  // ---------- convergencia ----------
  /**
   * Lee (sincrónico, cuesta un poco: no cada cuadro) el estado del atlas de irradiancia: la
   * luminancia media y el cambio relativo medio y máximo del último cuadro.
   * @returns {{ meanLuminance: number, meanChange: number, maxChange: number }}
   */
  function convergence() {
    const src = irrRT[front];
    const bx = Math.ceil(src.width / 32), by = Math.ceil(src.height / 32);
    reduceMat.uniforms.giSrc.value = src.texture; reduceMat.uniforms.giBlock.value.set(bx, by);
    const prev = renderer.getRenderTarget();
    pase(reduceMat, reduceRT);
    const px = new Float32Array(32 * 32 * 4);
    renderer.readRenderTargetPixels(reduceRT, 0, 0, 32, 32, px);
    renderer.setRenderTarget(prev);
    let lum = 0, ch = 0, max = 0, n = 0;
    for (let i = 0; i < 32 * 32; i++) { lum += px[i * 4]; ch += px[i * 4 + 1]; max = Math.max(max, px[i * 4 + 2]); n += px[i * 4 + 3]; }
    return { meanLuminance: n ? lum / n : 0, meanChange: n ? ch / n : 0, maxChange: max };
  }

  /**
   * Lee (sincrónico) el estado de las sondas: cuántas prendidas, vacías, adentro de algo,
   * reubicadas, y el corrimiento medio y máximo (en fracción del espaciado mínimo).
   */
  function probeStats() {
    const rt = probeRT[probeFront];
    const px = new Float32Array(rt.width * rt.height * 4);
    renderer.readRenderTargetPixels(rt, 0, 0, rt.width, rt.height, px);
    const minS = Math.min(...grid.spacing);
    let active = 0, empty = 0, inside = 0, moved = 0, sum = 0, max = 0;
    for (let p = 0; p < grid.count; p++) {
      const w = px[p * 4 + 3], l = Math.hypot(px[p * 4], px[p * 4 + 1], px[p * 4 + 2]) / minS;
      if (w > 0.75) active++; else if (w > 0.25) empty++; else inside++;
      if (l > 0.02) moved++;
      sum += l; max = Math.max(max, l);
    }
    return { total: grid.count, active, empty, inside, moved, meanOffset: sum / grid.count, maxOffset: max, PROBE_ACTIVE, PROBE_INSIDE };
  }

  // ---------- API ----------
  /**
   * Cambiar opciones en vivo (histéresis, rayos, sondas por cuadro, intensidad, bias, rebotes…).
   * Cambiar la grilla (bounds, resolution, resoluciones de los atlas) la rearma desde cero.
   * @param {Partial<import('../src/options.js').GIOptions>} p
   */
  function set(p) {
    const antes = o;
    o = mergeOptions(o, p);
    if (o.maxLights !== antes.maxLights) throw new Error('maxLights no se puede cambiar en vivo: creá la GI de nuevo');
    U.giBias.value = o.bias; U.giIntensity.value = o.intensity;
    traceMat.uniforms.giEnergy.value = o.energy;
    distMat.uniforms.giSharpness.value = o.sharpness; distMat.uniforms.giDistCos.value = Math.pow(1e-3, 1 / o.sharpness);
    const firma = (/** @type {any} */ x) => JSON.stringify([x.bounds, x.resolution, x.maxProbes, x.irradianceResolution, x.distanceResolution, x.maxDistance]);
    if (estatica && firma(o) !== firma(antes)) armarGrilla();
    else if (estatica && (o.raysPerProbe !== antes.raysPerProbe || o.probesPerFrame !== antes.probesPerFrame || (o.budgetMs == null) !== (antes.budgetMs == null))) crearRayos();
    else stats.budgetMs = o.budgetMs;
    if (estatica) {
      probeMat.uniforms.giMinFront.value = o.minFrontface * Math.min(...grid.spacing);
      // sin reubicación las sondas vuelven a su lugar; sin clasificación, todas prendidas
      if ((antes.relocation && !o.relocation) || (antes.classification && !o.classification)) limpiarSondas();
    }
  }

  const api = {
    update, apply, debug, rebuild, set, convergence, probeStats,
    /** El AO de contacto del motor (r: AO, g: profundidad de vista) para usar en la app. */
    contact: { get texture() { return contacto.texture; } },
    /** Volver a converger desde cero (la primera vuelta pisa todo) y con la histéresis baja un rato. */
    reset() { primeraVuelta = grid.count; empujar(); },
    /** @param {Vec3 | import('three').Vector3} direction hacia el sol @param {any} [color] @param {number} [intensity] */
    setSun(direction, color, intensity) {
      if (solSpec.isDirectionalLight) solSpec = { direction, color: color ?? solSpec.color.clone(), intensity: intensity ?? solSpec.intensity };
      else solSpec = { direction, color: color ?? solSpec.color, intensity: intensity ?? solSpec.intensity };
    },
    /** Seguir a una DirectionalLight (dirección, color e intensidad, cada cuadro). @param {import('three').DirectionalLight} light */
    followLight(light) { solSpec = light; },
    /** @param {any} top @param {any} bottom @param {number} [intensity] */
    setSky(top, bottom, intensity) { cieloSpec = { top, bottom, intensity: intensity ?? cieloSpec.intensity ?? 1 }; envMap = null; },
    /** Cielo desde una textura equirectangular (lineal; mejor borrosa). @param {import('three').Texture | null} tex @param {number} [intensity] */
    setEnvMap(tex, intensity = 1) { envMap = tex; cieloSpec = { ...cieloSpec, intensity }; },
    /** GI prendida (se actualiza y se ve) o apagada (los materiales vuelven a lo de three). */
    get enabled() { return habilitada; },
    set enabled(v) { habilitada = !!v; U.giEnabled.value = v ? 1 : 0; },
    get options() { return o; },
    get grid() { return grid; },
    stats,
    uniforms: U,
    textures: { get irradiance() { return irrRT[front]?.texture; }, get distance() { return distRT[front]?.texture; }, get rays() { return raysRT?.texture; }, get probes() { return probeRT[probeFront]?.texture; }, get contact() { return contacto.texture; } },
    dispose() {
      // si otro parchó encima, no se le pisa el parche: el de la GI queda inerte en la cadena
      for (const [mat, p] of parchados) {
        p.vivo.v = false;
        if (mat.onBeforeCompile === p.propio) { mat.onBeforeCompile = p.obc; mat.customProgramCacheKey = p.key; }
        mat.needsUpdate = true;
      }
      parchados.clear();
      for (const rt of [...irrRT, ...distRT, ...probeRT, raysRT, reduceRT]) rt?.dispose();
      for (const m of [traceMat, irrMat, distMat, reduceMat, probeMat]) m.dispose();
      dirsTex.dispose(); contacto.dispose(); shared.giOrder.value?.dispose(); shared.giOrderInv.value?.dispose();
      structS.dispose(); structD.dispose(); albS.dispose(); emiS.dispose(); albD.dispose(); emiD.dispose();
      estatica?.geometry.dispose(); dinamica?.geometry.dispose();
      if (debugMesh) { debugMesh.removeFromParent(); debugMesh.dispose(); }
      quad.geometry.dispose();
      for (const q of [...consultas.map((c) => c.q), ...libres]) gl.deleteQuery(q);
    },
  };
  return api;
}
