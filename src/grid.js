// La grilla de sondas: dónde está cada una, cómo se numeran y dónde cae su cuadradito en los
// atlas. Puro: no importa three ni DOM.

/** @typedef {[number, number, number]} Vec3 */
/** @typedef {{ min: Vec3, max: Vec3 }} Box */

/**
 * Una grilla de nx×ny×nz sondas que va de `origin` (la primera) a `origin + spacing·(n-1)` (la
 * última). Índice de la sonda (i, j, k): i + nx·(j + ny·k).
 * @typedef {{ origin: Vec3, spacing: Vec3, resolution: Vec3, count: number }} Grid
 */

/**
 * Las sondas en las esquinas de la caja: la primera en `min`, la última en `max`.
 * @param {Box} box @param {Vec3} resolution @returns {Grid}
 */
export function gridFromBounds(box, resolution) {
  const spacing = /** @type {Vec3} */ ([0, 1, 2].map((a) => (box.max[a] - box.min[a]) / (resolution[a] - 1)));
  return { origin: [...box.min], spacing, resolution: [...resolution], count: resolution[0] * resolution[1] * resolution[2] };
}

/**
 * Las sondas en el centro de nx×ny×nz celdas que llenan la caja (para `bounds: 'auto'`, la caja de
 * la escena): así ninguna queda justo sobre una pared, el piso o el techo.
 * @param {Box} box @param {Vec3} resolution @returns {Grid}
 */
export function gridInsideBox(box, resolution) {
  const spacing = /** @type {Vec3} */ ([0, 1, 2].map((a) => (box.max[a] - box.min[a]) / resolution[a]));
  const origin = /** @type {Vec3} */ ([0, 1, 2].map((a) => box.min[a] + spacing[a] / 2));
  return { origin, spacing, resolution: [...resolution], count: resolution[0] * resolution[1] * resolution[2] };
}

/**
 * Sondas por eje para una distancia entre sondas dada (al menos 2 por eje).
 * @param {Box} box @param {number} step @returns {Vec3}
 */
export function resolutionForSpacing(box, step) {
  if (!(step > 0)) throw new Error(`la distancia entre sondas tiene que ser > 0 (vino ${step})`);
  return /** @type {Vec3} */ ([0, 1, 2].map((a) => Math.max(2, Math.round((box.max[a] - box.min[a]) / step))));
}

/** @param {Grid} g @param {number} p @returns {Vec3} */
export function probeCoord(g, p) {
  const [nx, ny] = g.resolution;
  return [p % nx, Math.floor(p / nx) % ny, Math.floor(p / (nx * ny))];
}

/** @param {Grid} g @param {Vec3} c @returns {number} */
export function probeIndex(g, [i, j, k]) {
  const [nx, ny] = g.resolution;
  return i + nx * (j + ny * k);
}

/** @param {Grid} g @param {number} p @returns {Vec3} */
export function probePosition(g, p) {
  const c = probeCoord(g, p);
  return /** @type {Vec3} */ ([0, 1, 2].map((a) => g.origin[a] + g.spacing[a] * c[a]));
}

/** Todas las posiciones, [x, y, z, x, y, z, …]. @param {Grid} g @returns {Float32Array} */
export function probePositions(g) {
  const out = new Float32Array(g.count * 3);
  for (let p = 0; p < g.count; p++) out.set(probePosition(g, p), p * 3);
  return out;
}

/**
 * Cómo se acomodan las sondas en un atlas: `cols` cuadraditos por fila, cada uno de `tile` = R + 2
 * texeles (R interiores y el borde).
 * @param {number} count sondas @param {number} R texeles interiores por lado
 * @returns {{ cols: number, rows: number, tile: number, width: number, height: number }}
 */
export function atlasLayout(count, R) {
  const cols = Math.ceil(Math.sqrt(count)), rows = Math.ceil(count / cols), tile = R + 2;
  return { cols, rows, tile, width: cols * tile, height: rows * tile };
}

/** La esquina (en texeles) del cuadradito de la sonda p. @param {{ cols: number, tile: number }} layout @param {number} p @returns {[number, number]} */
export function tileOrigin({ cols, tile }, p) {
  return [(p % cols) * tile, Math.floor(p / cols) * tile];
}

/**
 * Qué sondas se actualizan en un cuadro: `count` seguidas desde `offset` (dando la vuelta). Para la
 * sonda p, en qué fila de la textura de rayos quedó, o -1 si este cuadro no le toca.
 * @param {number} p @param {number} offset @param {number} count @param {number} total
 */
export function rayRow(p, offset, count, total) {
  const r = (p - offset + total) % total;
  return r < count ? r : -1;
}

/** La caja que contiene una lista de puntos [x, y, z, …]. @param {ArrayLike<number>} pts @returns {Box} */
export function boxOfPoints(pts) {
  const min = /** @type {Vec3} */ ([Infinity, Infinity, Infinity]), max = /** @type {Vec3} */ ([-Infinity, -Infinity, -Infinity]);
  for (let i = 0; i + 2 < pts.length; i += 3) for (let a = 0; a < 3; a++) {
    min[a] = Math.min(min[a], pts[i + a]); max[a] = Math.max(max[a], pts[i + a]);
  }
  return { min, max };
}

const gcd = (/** @type {number} */ a, /** @type {number} */ b) => { while (b) [a, b] = [b, a % b]; return a; };

/**
 * En qué orden se recorren las sondas cuando se actualizan de a `probesPerFrame`: con un paso
 * ≈ 0,618 × total (coprimo con el total), así cada tanda es una muestra pareja de toda la grilla y
 * no una rebanada (las rebanadas cuestan distinto según cuánta geometría tengan cerca, y el
 * presupuesto por ms oscilaría). `order[k]` = la sonda que va k-ésima; `inverse[p]` = en qué lugar
 * va la sonda p.
 * @param {number} total @returns {{ order: Uint32Array, inverse: Uint32Array, stride: number }}
 */
export function probeOrder(total) {
  let stride = Math.max(1, Math.round(total * 0.6180339887498949));
  while (total > 1 && gcd(stride, total) !== 1) stride++;
  const order = new Uint32Array(total), inverse = new Uint32Array(total);
  for (let k = 0; k < total; k++) { const p = (k * stride) % total; order[k] = p; inverse[p] = k; }
  return { order, inverse, stride };
}
