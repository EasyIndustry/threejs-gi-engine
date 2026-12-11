// La geometría que ven los rayos: las mallas de la escena fusionadas en una sola, en coordenadas
// del mundo, con atributos por vértice de albedo (color del material × color promedio de su mapa ×
// colores de vértice, sin la parte metálica) y emisivo (emissive × emissiveIntensity × promedio
// del emissiveMap). La normal sale de la cara del triángulo en el shader.
//
// Qué entra: mallas visibles con material visible. Qué no: `userData.giIgnore`, vidrios
// (transmission > 0 u opacidad < 0,5: el sol tiene que pasar), puntos y líneas. Las mallas con
// `userData.giDynamic` van a otra geometría (la dinámica, que se reajusta cada cuadro).

/** @typedef {typeof import('three')} THREE */

/** @type {WeakMap<object, number[]>} */
const promedios = new WeakMap();

const srgbALineal = (/** @type {number} */ c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);

/**
 * El color promedio (lineal) de una textura, o blanco si no se puede leer (CORS, sin imagen).
 * @param {THREE} THREE @param {any} tex @returns {number[]}
 */
export function averageColor(THREE, tex) {
  if (!tex) return [1, 1, 1];
  const ya = promedios.get(tex);
  if (ya) return ya;
  let res = [1, 1, 1];
  try {
    const img = tex.image;
    const lineal = tex.colorSpace !== THREE.SRGBColorSpace;
    if (img && img.data && img.width && img.height) {
      // DataTexture: promedio directo (8 bits o float)
      const d = img.data, n = img.width * img.height, k = Math.max(1, Math.floor(n / 4096));
      const esc = d instanceof Uint8Array || d instanceof Uint8ClampedArray ? 1 / 255 : 1;
      const comp = Math.round(d.length / n) || 4;
      const s = [0, 0, 0]; let c = 0;
      for (let i = 0; i < n; i += k) { for (let a = 0; a < 3; a++) s[a] += d[i * comp + Math.min(a, comp - 1)] * esc; c++; }
      res = s.map((x) => x / c);
      if (!lineal) res = res.map(srgbALineal);
    } else if (img && (img.width || img.videoWidth) && typeof document !== 'undefined') {
      const cv = document.createElement('canvas'); cv.width = cv.height = 8;
      const g = /** @type {CanvasRenderingContext2D} */ (cv.getContext('2d', { willReadFrequently: true }));
      g.drawImage(img, 0, 0, 8, 8);
      const px = g.getImageData(0, 0, 8, 8).data;
      const s = [0, 0, 0];
      for (let i = 0; i < 64; i++) for (let a = 0; a < 3; a++) s[a] += lineal ? px[i * 4 + a] / 255 : srgbALineal(px[i * 4 + a] / 255);
      res = s.map((x) => x / 64);
    }
  } catch { res = [1, 1, 1]; }
  promedios.set(tex, res);
  return res;
}

/** ¿La ve la GI? (visible ella y todos sus padres, no ignorada). @param {any} o */
export function visibleForGI(o) {
  for (let x = o; x; x = x.parent) if (!x.visible || x.userData?.giIgnore) return false;
  return true;
}

/** ¿El material deja pasar la luz (vidrio) o no se ve? @param {any} m */
export function passesLight(m) {
  return !m || m.visible === false || (m.transmission ?? 0) > 0 || (m.transparent && (m.opacity ?? 1) < 0.5);
}

/**
 * Albedo y emisivo (lineales, sin la parte metálica) de un material.
 * @param {THREE} THREE @param {any} m
 */
export function materialColors(THREE, m) {
  const col = m.color ? [m.color.r, m.color.g, m.color.b] : [1, 1, 1];
  const map = averageColor(THREE, m.map);
  const metal = Math.min(Math.max(m.metalness ?? 0, 0), 1);
  const albedo = col.map((c, a) => Math.min(c * map[a] * (1 - metal), 0.98));
  const ei = m.emissiveIntensity ?? 1;
  const em = m.emissive ? [m.emissive.r, m.emissive.g, m.emissive.b] : [0, 0, 0];
  const emap = m.emissiveMap ? averageColor(THREE, m.emissiveMap) : [1, 1, 1];
  const emissive = em.map((c, a) => c * ei * emap[a]);
  const doubleSided = m.side === THREE.DoubleSide ? 1 : 0;
  return { albedo, emissive, doubleSided };
}

/**
 * Una parte de la geometría fusionada: de qué malla (e instancia) viene y qué vértices ocupa.
 * @typedef {{ mesh: any, instance: number, start: number, count: number, local: Float32Array, groups: { start: number, count: number, material: any }[], indexStart: number, indexCount: number }} Part
 */

/**
 * Junta las mallas que pasan `filter` en una geometría (posiciones del mundo, índice) con
 * atributos de albedo y emisivo (vec4: rgb, a = doble faz en el albedo).
 * @param {THREE} THREE @param {import('three').Object3D} root @param {(m: any) => boolean} filter
 * @param {{ lightAsAnalytic?: boolean }} [o]
 */
export function collectGeometry(THREE, root, filter, { lightAsAnalytic = true } = {}) {
  root.updateMatrixWorld(true);
  /** @type {Part[]} */ const parts = [];
  let nv = 0, ni = 0;
  root.traverse((o) => {
    const m = /** @type {any} */ (o);
    if (!m.isMesh || !m.geometry?.attributes?.position || !visibleForGI(m) || !filter(m)) return;
    const g = m.geometry, pos = g.attributes.position, idx = g.index;
    const mats = Array.isArray(m.material) ? m.material : [m.material];
    const total = idx ? idx.count : pos.count;
    const grupos = (Array.isArray(m.material) && g.groups.length ? g.groups : [{ start: 0, count: total, materialIndex: 0 }])
      .map((/** @type {any} */ gr) => ({ start: gr.start, count: Math.min(gr.count, total - gr.start), material: mats[gr.materialIndex ?? 0] }))
      .filter((/** @type {any} */ gr) => gr.material && !passesLight(gr.material) && gr.count > 0);
    if (!grupos.length) return;
    const local = new Float32Array(pos.count * 3);
    for (let i = 0; i < pos.count; i++) { local[i * 3] = pos.getX(i); local[i * 3 + 1] = pos.getY(i); local[i * 3 + 2] = pos.getZ(i); }
    const instancias = m.isInstancedMesh ? m.count : 1;
    const icount = grupos.reduce((a, gr) => a + gr.count - (gr.count % 3), 0);
    for (let k = 0; k < instancias; k++) {
      parts.push({ mesh: m, instance: m.isInstancedMesh ? k : -1, start: nv, count: pos.count, local, groups: grupos, indexStart: ni, indexCount: icount });
      nv += pos.count; ni += icount;
    }
  });
  const position = new Float32Array(Math.max(nv, 3) * 3);
  const albedo = new Float32Array(Math.max(nv, 3) * 4);
  const emissive = new Float32Array(Math.max(nv, 3) * 4);
  const index = new Uint32Array(Math.max(ni, 3));
  for (const part of parts) {
    const g = part.mesh.geometry, idx = g.index;
    let w = part.indexStart;
    for (const gr of part.groups) for (let k = gr.start; k + 2 < gr.start + gr.count; k++) {
      index[w++] = part.start + (idx ? idx.getX(k) : k);
    }
  }
  if (!ni) { // una geometría vacía: un triángulo chiquito lejísimos, para que el shader siempre tenga algo
    position.set([1e7, 1e7, 1e7, 1e7 + 1e-3, 1e7, 1e7, 1e7, 1e7 + 1e-3, 1e7]);
    index.set([0, 1, 2]);
  }
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.BufferAttribute(position, 3));
  geometry.setIndex(new THREE.BufferAttribute(index, 1));
  const merged = { geometry, parts, albedo: new THREE.BufferAttribute(albedo, 4), emissive: new THREE.BufferAttribute(emissive, 4), triangles: ni / 3 };
  writePositions(THREE, merged);
  writeColors(THREE, merged, { lightAsAnalytic });
  return merged;
}

/**
 * Reescribe las posiciones del mundo de cada parte (para la geometría dinámica, cada vez que algo
 * se movió).
 * @param {THREE} THREE @param {{ geometry: import('three').BufferGeometry, parts: Part[] }} merged
 */
export function writePositions(THREE, { geometry, parts }) {
  const pos = /** @type {Float32Array} */ (geometry.attributes.position.array);
  const M = new THREE.Matrix4(), I = new THREE.Matrix4();
  for (const part of parts) {
    if (part.instance >= 0) { part.mesh.getMatrixAt(part.instance, I); M.multiplyMatrices(part.mesh.matrixWorld, I); }
    else M.copy(part.mesh.matrixWorld);
    const e = M.elements, L = part.local;
    for (let i = 0; i < part.count; i++) {
      const x = L[i * 3], y = L[i * 3 + 1], z = L[i * 3 + 2], o = (part.start + i) * 3;
      pos[o] = e[0] * x + e[4] * y + e[8] * z + e[12];
      pos[o + 1] = e[1] * x + e[5] * y + e[9] * z + e[13];
      pos[o + 2] = e[2] * x + e[6] * y + e[10] * z + e[14];
    }
  }
  geometry.attributes.position.needsUpdate = true;
}

/**
 * Reescribe albedo y emisivo por vértice desde los materiales (y los colores de vértice). Las
 * luces analíticas (`userData.giLight`) quedan con emisivo 0: su luz entra por la esfera.
 * @param {THREE} THREE @param {{ parts: Part[], albedo: import('three').BufferAttribute, emissive: import('three').BufferAttribute }} merged
 * @param {{ lightAsAnalytic?: boolean }} [o]
 */
export function writeColors(THREE, { parts, albedo, emissive }, { lightAsAnalytic = true } = {}) {
  const A = /** @type {Float32Array} */ (albedo.array), E = /** @type {Float32Array} */ (emissive.array);
  for (const part of parts) {
    const g = part.mesh.geometry, vc = g.attributes.color, idx = g.index;
    const esLuz = lightAsAnalytic && !!part.mesh.userData?.giLight;
    // el color de cada vértice: el del material del primer grupo que lo usa
    for (const gr of part.groups) {
      const c = materialColors(THREE, gr.material);
      const usaVC = gr.material.vertexColors && vc;
      const ic = part.mesh.isInstancedMesh && part.mesh.instanceColor ? part.mesh.instanceColor : null;
      const icol = ic ? [ic.getX(part.instance), ic.getY(part.instance), ic.getZ(part.instance)] : [1, 1, 1];
      for (let k = gr.start; k < gr.start + gr.count; k++) {
        const v = idx ? idx.getX(k) : k, o = (part.start + v) * 4;
        for (let a = 0; a < 3; a++) {
          const vcol = usaVC ? (a === 0 ? vc.getX(v) : a === 1 ? vc.getY(v) : vc.getZ(v)) : 1;
          A[o + a] = Math.min(c.albedo[a] * vcol * icol[a], 0.98);
          E[o + a] = esLuz ? 0 : c.emissive[a];
        }
        A[o + 3] = c.doubleSided; E[o + 3] = 1;
      }
    }
  }
  albedo.needsUpdate = true; emissive.needsUpdate = true;
}
