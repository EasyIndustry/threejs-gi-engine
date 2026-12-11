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
//  4. Los materiales estándar parchados (`apply`) leen la grilla: 8 sondas con pesos DDGI.
//
// La luz directa del sol en lo que se ve la sigue poniendo three (DirectionalLight con sombras);
// la grilla da la indirecta (y la del cielo, y la de las luces emisivas).
import { MeshBVH, MeshBVHUniformStruct, FloatVertexAttributeTexture, BVHShaderGLSL, SAH, CENTER } from 'three-mesh-bvh';
import {
  normalizeOptions, probesThisFrame, gridFromBounds, gridInsideBox, resolutionForSpacing, atlasLayout,
  randomRotation, boostedHysteresis, lightChanged,
} from '../src/index.js';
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
  };
  const L = { // luces emisivas analíticas
    numLights: { value: 0 },
    lightPos: { value: Array.from({ length: Math.max(1, o.maxLights) }, () => new THREE.Vector4()) },
    lightRad: { value: Array.from({ length: Math.max(1, o.maxLights) }, () => new THREE.Vector3()) },
  };
  const rotation = { value: new THREE.Matrix3() };
  const shared = { giTotal: { value: 1 }, giOffset: { value: 0 }, giCount: { value: 1 }, giRays: { value: o.raysPerProbe }, giRotation: rotation };

  // ---------- BVH: estático y dinámico ----------
  const structS = new MeshBVHUniformStruct(), structD = new MeshBVHUniformStruct();
  const albS = new FloatVertexAttributeTexture(), emiS = new FloatVertexAttributeTexture();
  const albD = new FloatVertexAttributeTexture(), emiD = new FloatVertexAttributeTexture();
  /** @type {any} */ let estatica = null;
  /** @type {any} */ let dinamica = null;
  /** @type {MeshBVH | null} */ let bvhD = null;
  /** @type {any[]} */ let luces = [];
  /** @type {Map<any, { m: Float32Array, c: string }>} */ const vistos = new Map();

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
      giFeedback: { value: o.feedback ? 1 : 0 }, giEnergy: { value: o.energy }, giEps: { value: 1e-3 }, giSeed: { value: 0 },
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
    uniforms: { ...U, ...shared, ...mezcla, giPrev: { value: null }, giHyst: { value: o.distanceHysteresis }, giSharpness: { value: o.sharpness } }, depthTest: false, depthWrite: false,
  });
  const reduceMat = new THREE.ShaderMaterial({
    glslVersion: THREE.GLSL3, vertexShader: G.FULLSCREEN_VERT, fragmentShader: G.REDUCE_FRAGMENT,
    uniforms: { giSrc: { value: null }, giBlock: { value: new THREE.Vector2(1, 1) } }, depthTest: false, depthWrite: false,
  });

  /** @type {import('three').WebGLRenderTarget | null} */ let raysRT = null;
  /** @type {import('three').WebGLRenderTarget[]} */ let irrRT = [], distRT = [];
  let front = 0;
  const reduceRT = new THREE.WebGLRenderTarget(32, 32, { type: THREE.FloatType, minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter, depthBuffer: false });

  /** @type {import('../src/grid.js').Grid} */ let grid = { origin: [0, 0, 0], spacing: [1, 1, 1], resolution: [2, 2, 2], count: 8 };
  let offset = 0, primeraVuelta = 0, frame = 0, empujon = 0;
  /** @type {{ center: import('three').Vector3, radius: number, ttl: number }[]} */ let cambios = [];
  /** @type {{ direction: Vec3, color: Vec3, intensity: number } | null} */ let solAntes = null;
  let cieloAntes = '';
  let habilitada = true;

  const stats = {
    probes: 0, probesPerFrame: 0, raysPerFrame: 0, trianglesStatic: 0, trianglesDynamic: 0, lights: 0,
    gpuMs: /** @type {number | null} */ (null), syncMs: /** @type {number | null} */ (null), cpuMs: 0, refitMs: 0, refits: 0,
    hysteresis: o.hysteresis, frame: 0, timer: 'none', rebuildMs: 0,
  };

  // ---------- medición de GPU ----------
  const ext = gl.getExtension('EXT_disjoint_timer_query_webgl2');
  stats.timer = ext ? 'EXT_disjoint_timer_query_webgl2' : (opts.sync ? 'gl.finish' : 'none');
  /** @type {WebGLQuery[]} */ const consultas = [];
  /** @type {WebGLQuery[]} */ const libres = [];

  function leerConsultas() {
    while (consultas.length) {
      const q = consultas[0];
      if (!gl.getQueryParameter(q, gl.QUERY_RESULT_AVAILABLE)) break;
      const disjoint = gl.getParameter(/** @type {any} */ (ext).GPU_DISJOINT_EXT);
      const ns = gl.getQueryParameter(q, gl.QUERY_RESULT);
      if (!disjoint) stats.gpuMs = ns / 1e6;
      libres.push(/** @type {WebGLQuery} */ (consultas.shift()));
    }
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

  function crearRayos() {
    raysRT?.dispose();
    const n = probesThisFrame(o.probesPerFrame, grid.count);
    raysRT = new THREE.WebGLRenderTarget(o.raysPerProbe + Math.max(1, o.maxLights), n, {
      type: THREE.FloatType, format: THREE.RGBAFormat, minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter, depthBuffer: false, generateMipmaps: false,
    });
    shared.giRays.value = o.raysPerProbe; shared.giCount.value = n;
    stats.probesPerFrame = n; stats.raysPerFrame = n * o.raysPerProbe;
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
    const res = typeof o.resolution === 'number' ? resolutionForSpacing(b, o.resolution) : o.resolution;
    grid = o.bounds === 'auto' ? gridInsideBox(b, res) : gridFromBounds(b, res);
    U.giOrigin.value.fromArray(grid.origin); U.giSpacing.value.fromArray(grid.spacing); U.giRes.value.fromArray(grid.resolution);
    const [sx, sy, sz] = grid.spacing;
    U.giMaxDist.value = o.maxDistance ?? 1.5 * Math.hypot(sx, sy, sz);
    traceMat.uniforms.giEps.value = Math.min(sx, sy, sz) * 2e-3;
    shared.giTotal.value = grid.count;
    stats.probes = grid.count;
    crearAtlas(); crearRayos();
    offset = 0; primeraVuelta = grid.count; frame = 0;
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
    for (const part of dinamica.parts) vistos.set(part.mesh, { m: new Float32Array(part.mesh.matrixWorld.elements), c: firmaMaterial(part.mesh) });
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
    const s = new THREE.Sphere(), sc = new THREE.Vector3();
    let n = 0;
    for (const m of luces) {
      if (n >= o.maxLights) break;
      const vis = visibleForGI(m);
      const mats = Array.isArray(m.material) ? m.material : [m.material];
      const e = mats.reduce((acc, x) => { const c = materialColors(THREE, x).emissive; return acc.map((v, a) => Math.max(v, c[a])); }, [0, 0, 0]);
      if (!m.geometry.boundingSphere) m.geometry.computeBoundingSphere();
      s.copy(m.geometry.boundingSphere).applyMatrix4(m.matrixWorld);
      m.matrixWorld.decompose(new THREE.Vector3(), new THREE.Quaternion(), sc);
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
        const rad = (/** @type {Float32Array | number[]} */ mat) => { esfera.copy(m.geometry.boundingSphere).applyMatrix4(new THREE.Matrix4().fromArray(mat)); return { center: esfera.center.clone(), radius: esfera.radius }; };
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
    if (cerca) { cerca.center.lerp(center, 0.5); cerca.radius = Math.max(cerca.radius, radius); cerca.ttl = o.convergence.frames; return; }
    cambios.push({ center, radius, ttl: o.convergence.frames });
    if (cambios.length > 8) cambios.shift();
  }

  function empujar() { empujon = o.convergence.frames; }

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
  function update(_dt) {
    if (!estatica) rebuild();
    if (!habilitada) return;
    const t0 = performance.now();
    if (ext) leerConsultas();
    scene.updateMatrixWorld();
    aplicarSolYCielo();
    revisarDinamicos();
    aplicarLuces();

    const prevRT = renderer.getRenderTarget(), prevAuto = renderer.autoClear, prevXR = renderer.xr.enabled;
    renderer.autoClear = false; renderer.xr.enabled = false;
    if (opts.sync) gl.finish();
    const ts = performance.now();
    /** @type {WebGLQuery | null} */ let q = null;
    if (ext && consultas.length < 4) { q = libres.pop() ?? gl.createQuery(); gl.beginQuery(ext.TIME_ELAPSED_EXT, /** @type {WebGLQuery} */ (q)); }

    const n = shared.giCount.value;
    shared.giOffset.value = offset;
    rotation.value.fromArray(randomRotation());
    traceMat.uniforms.giSeed.value = Math.random() * 100;
    traceMat.uniforms.giFeedback.value = o.feedback ? 1 : 0;
    pase(traceMat, /** @type {any} */ (raysRT));

    const h = boostedHysteresis(o.hysteresis, empujon, o.convergence.frames, o.convergence.hysteresis);
    const hd = boostedHysteresis(o.distanceHysteresis, empujon, o.convergence.frames, Math.min(o.convergence.hysteresis, o.distanceHysteresis));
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

    if (q) { gl.endQuery(/** @type {any} */ (ext).TIME_ELAPSED_EXT); consultas.push(q); }
    if (opts.sync) { gl.finish(); stats.syncMs = performance.now() - ts; }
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
  /** @type {Map<any, { obc: any, key: any }>} */ const parchados = new Map();
  /** @param {any} mat */
  function parchar(mat) {
    if (!mat?.isMeshStandardMaterial || parchados.has(mat)) return;
    const obc = mat.onBeforeCompile, key = mat.customProgramCacheKey;
    parchados.set(mat, { obc, key });
    mat.onBeforeCompile = (/** @type {any} */ shader, /** @type {any} */ r) => {
      obc?.call(mat, shader, r);
      Object.assign(shader.uniforms, U);
      shader.fragmentShader = shader.fragmentShader
        .replace('#include <common>', `#include <common>\n${G.GI_PARS}`)
        .replace('#include <lights_fragment_maps>', `#include <lights_fragment_maps>\n${G.GI_APPLY}`);
    };
    mat.customProgramCacheKey = () => `${key.call(mat)}|ddgi1`;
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
  const debugU = { giOrigin2: { value: new THREE.Vector3() }, giSpacing2: { value: new THREE.Vector3() }, giRes2: { value: new THREE.Vector3() }, giRadius: { value: 0.05 } };
  function armarDebug() {
    const visible = debugMesh?.parent != null;
    if (debugMesh) { debugMesh.removeFromParent(); debugMesh.dispose(); }
    const mat = new THREE.ShaderMaterial({ vertexShader: G.PROBE_VERT, fragmentShader: G.PROBE_FRAG, uniforms: { ...U, ...debugU } });
    debugMesh = new THREE.InstancedMesh(new THREE.SphereGeometry(1, 16, 12), mat, grid.count);
    debugMesh.frustumCulled = false;
    debugMesh.userData.giHelper = true; debugMesh.userData.giIgnore = true;
    debugU.giOrigin2.value.fromArray(grid.origin); debugU.giSpacing2.value.fromArray(grid.spacing); debugU.giRes2.value.fromArray(grid.resolution);
    debugU.giRadius.value = Math.min(...grid.spacing) * 0.12;
    if (visible) scene.add(debugMesh);
  }
  /** Dibujar las sondas (esferitas con la irradiancia de cada dirección). @param {boolean} on */
  function debug(on) {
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

  // ---------- API ----------
  /**
   * Cambiar opciones en vivo (histéresis, rayos, sondas por cuadro, intensidad, bias, rebotes…).
   * Cambiar la grilla (bounds, resolution, resoluciones de los atlas) la rearma desde cero.
   * @param {Partial<import('../src/options.js').GIOptions>} p
   */
  function set(p) {
    const antes = o;
    o = normalizeOptions({ ...o, ...p, convergence: { ...o.convergence, ...(p.convergence ?? {}) } });
    if (o.maxLights !== antes.maxLights) throw new Error('maxLights no se puede cambiar en vivo: creá la GI de nuevo');
    U.giBias.value = o.bias; U.giIntensity.value = o.intensity;
    traceMat.uniforms.giEnergy.value = o.energy;
    distMat.uniforms.giSharpness.value = o.sharpness;
    const grilla = JSON.stringify([o.bounds, o.resolution, o.irradianceResolution, o.distanceResolution, o.maxDistance]);
    if (estatica && grilla !== JSON.stringify([antes.bounds, antes.resolution, antes.irradianceResolution, antes.distanceResolution, antes.maxDistance])) armarGrilla();
    else if (estatica && (o.raysPerProbe !== antes.raysPerProbe || o.probesPerFrame !== antes.probesPerFrame)) crearRayos();
  }

  const api = {
    update, apply, debug, rebuild, set, convergence,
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
    textures: { get irradiance() { return irrRT[front]?.texture; }, get distance() { return distRT[front]?.texture; }, get rays() { return raysRT?.texture; } },
    dispose() {
      for (const [mat, v] of parchados) { mat.onBeforeCompile = v.obc; mat.customProgramCacheKey = v.key; mat.needsUpdate = true; }
      parchados.clear();
      for (const rt of [...irrRT, ...distRT, raysRT, reduceRT]) rt?.dispose();
      for (const m of [traceMat, irrMat, distMat, reduceMat]) m.dispose();
      structS.dispose(); structD.dispose(); albS.dispose(); emiS.dispose(); albD.dispose(); emiD.dispose();
      estatica?.geometry.dispose(); dinamica?.geometry.dispose();
      if (debugMesh) { debugMesh.removeFromParent(); debugMesh.dispose(); }
      quad.geometry.dispose();
      for (const q of [...consultas, ...libres]) gl.deleteQuery(q);
    },
  };
  return api;
}
