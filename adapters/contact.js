// El detalle de contacto en pantalla: AO de corto alcance (Alchemy) a media resolución con blur
// bilateral, que los materiales parchados usan para modular la luz indirecta (la de la grilla y la
// ambiente) en las uniones: objeto contra piso, rincones. No toca la luz directa (las sombras ya
// las pone three) ni el color final, así que no depende de cómo la app compone la imagen.
//
// Tres maneras de usarlo (`contact` en las opciones de createGI):
//  - `true` / `{ radius, intensity, samples, scale }`: lo calcula el motor en `update(dt, camera)`
//    (un pase de normales y profundidad de la escena a media resolución + AO + blur).
//  - `{ source: textura }`: la app ya tiene un AO (por ejemplo el GTAO de su composer): se lee `.r`
//    en vez de calcularlo. Ojo: si ese AO se calcula después de dibujar la escena, va un cuadro
//    atrasado; y si la app además lo multiplica sobre la imagen final, se oscurece dos veces.
//  - La textura del motor queda en `gi.contact.texture` (r = AO, g = profundidad de vista) para
//    que la app la use donde quiera.
import * as G from './glsl.js';

/** @typedef {typeof import('three')} THREE */

/**
 * @param {THREE} THREE @param {import('three').WebGLRenderer} renderer
 * @param {Record<string, { value: any }>} U los uniformes de contacto que leen los materiales
 */
export function createContact(THREE, renderer, U) {
  const camara = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
  const quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2));
  quad.frustumCulled = false;
  const escenaQuad = new THREE.Scene();
  escenaQuad.add(quad);

  const normalMat = new THREE.MeshNormalMaterial({ side: THREE.DoubleSide });
  const aoMat = new THREE.ShaderMaterial({
    glslVersion: THREE.GLSL3, vertexShader: G.FULLSCREEN_VERT, fragmentShader: G.CONTACT_AO_FRAGMENT,
    uniforms: {
      tNormal: { value: null }, tDepth: { value: null }, projInv: { value: new THREE.Matrix4() }, projY: { value: 1 },
      size: { value: new THREE.Vector2(1, 1) }, radius: { value: 0.3 }, intensity: { value: 1 }, samples: { value: 12 }, frameJitter: { value: 0 },
    },
    depthTest: false, depthWrite: false,
  });
  const blurMat = new THREE.ShaderMaterial({
    glslVersion: THREE.GLSL3, vertexShader: G.FULLSCREEN_VERT, fragmentShader: G.CONTACT_BLUR_FRAGMENT,
    uniforms: { tAO: { value: null }, dir: { value: new THREE.Vector2(1, 0) } }, depthTest: false, depthWrite: false,
  });

  /** @type {import('three').WebGLRenderTarget | null} */ let gbuf = null;
  /** @type {import('three').WebGLRenderTarget[]} */ let ao = [];
  let w = 0, h = 0;
  const tam = new THREE.Vector2();

  function asegurar(/** @type {number} */ scale) {
    renderer.getDrawingBufferSize(tam);
    const nw = Math.max(1, Math.round(tam.x * scale)), nh = Math.max(1, Math.round(tam.y * scale));
    U.giContactSize.value.set(tam.x, tam.y, nw, nh);
    if (gbuf && nw === w && nh === h) return;
    w = nw; h = nh;
    gbuf?.dispose(); for (const rt of ao) rt.dispose();
    const depthTexture = new THREE.DepthTexture(w, h, THREE.UnsignedIntType);
    gbuf = new THREE.WebGLRenderTarget(w, h, { minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter, depthTexture, generateMipmaps: false });
    const opt = { type: THREE.HalfFloatType, minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter, depthBuffer: false, generateMipmaps: false };
    ao = [new THREE.WebGLRenderTarget(w, h, opt), new THREE.WebGLRenderTarget(w, h, opt)];
  }

  const pase = (/** @type {any} */ mat, /** @type {any} */ rt) => { quad.material = mat; renderer.setRenderTarget(rt); renderer.render(escenaQuad, camara); };
  let frame = 0;

  /**
   * Calcula el AO de esta cámara. Deja la textura en U.giContact.
   * @param {import('three').Scene} scene @param {import('three').Camera} camera
   * @param {{ radius: number, intensity: number, samples: number, scale: number }} o
   */
  function render(scene, camera, o) {
    asegurar(o.scale);
    const prevOverride = scene.overrideMaterial, prevBg = scene.background, c = new THREE.Color(), al = renderer.getClearAlpha();
    renderer.getClearColor(c);
    // lo que no es de la escena (las sondas de debug, ayudas) no tapa
    /** @type {any[]} */ const ocultos = [];
    scene.traverse((m) => { if (m.visible && m.userData?.giHelper) { m.visible = false; ocultos.push(m); } });
    const sombras = renderer.shadowMap.autoUpdate; renderer.shadowMap.autoUpdate = false;
    scene.overrideMaterial = normalMat; scene.background = null;
    renderer.setRenderTarget(gbuf); renderer.setClearColor(0x8080ff, 1); renderer.clear(true, true, false);
    renderer.render(scene, camera);
    scene.overrideMaterial = prevOverride; scene.background = prevBg;
    renderer.shadowMap.autoUpdate = sombras;
    for (const m of ocultos) m.visible = true;
    renderer.setClearColor(c, al);

    const u = aoMat.uniforms;
    u.tNormal.value = /** @type {any} */ (gbuf).texture; u.tDepth.value = /** @type {any} */ (gbuf).depthTexture;
    u.projInv.value.copy(camera.projectionMatrixInverse); u.projY.value = camera.projectionMatrix.elements[5];
    u.size.value.set(w, h); u.radius.value = o.radius; u.intensity.value = o.intensity; u.samples.value = o.samples;
    u.frameJitter.value = 0; frame++;
    pase(aoMat, ao[0]);
    blurMat.uniforms.tAO.value = ao[0].texture; blurMat.uniforms.dir.value.set(1, 0); pase(blurMat, ao[1]);
    blurMat.uniforms.tAO.value = ao[1].texture; blurMat.uniforms.dir.value.set(0, 1); pase(blurMat, ao[0]);
    U.giContact.value = ao[0].texture;
  }

  return {
    render,
    get texture() { return ao[0]?.texture ?? null; },
    get size() { return [w, h]; },
    dispose() { gbuf?.dispose(); for (const rt of ao) rt.dispose(); normalMat.dispose(); aoMat.dispose(); blurMat.dispose(); quad.geometry.dispose(); },
  };
}
