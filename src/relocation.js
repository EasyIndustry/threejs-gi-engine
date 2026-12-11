// Reubicación y clasificación de sondas (DDGI, Majercik et al. 2021, "Scaling Probe-Based
// Real-Time Dynamic Global Illumination for Production", §5; como ProbeRelocation /
// ProbeClassification de RTXGI). Con los rayos que tiró la sonda este cuadro:
//
// - Reubicación: si una fracción grande de rayos pega caras de atrás, la sonda está metida en algo
//   y se mueve atravesando la cara de atrás más cercana. Si está demasiado pegada a una superficie,
//   se aleja (hacia el impacto más lejano). Si no tiene nada cerca, vuelve de a poco al centro de
//   su celda. Nunca sale del elipsoide de 0,45 × el espaciado alrededor de su lugar en la grilla.
// - Clasificación: apagada si está adentro de algo (caras de atrás) o si no hay ninguna superficie
//   dentro de su celda (nadie la va a usar para sombrear); prendida si no.
//
// Es la referencia probada de `PROBE_UPDATE_FRAGMENT` en adapters/glsl.js. Puro: sin three ni DOM.

/** @typedef {[number, number, number]} Vec3 */

/** Estados de una sonda (lo que guarda la textura en `w`). */
export const PROBE_ACTIVE = 1, PROBE_EMPTY = 0.5, PROBE_INSIDE = 0;

/**
 * Un rayo de la sonda: dirección unitaria y distancia; `back` si pegó una cara de atrás; `t` =
 * Infinity si no pegó nada; `skipped` si no se trazó este cuadro (sondas apagadas trazan menos).
 * @typedef {{ dir: Vec3, t: number, back?: boolean, skipped?: boolean }} ProbeRay
 */

/**
 * @typedef {{ minFrontface: number, backfaceThreshold?: number, rate?: number, maxDistance?: number }} RelocationParams
 * `minFrontface`: a cuánto de una superficie como mínimo (unidades de la escena).
 * `backfaceThreshold`: qué fracción de caras de atrás significa "adentro" (0,25).
 * `rate`: cuánto del movimiento se hace por actualización (0,5: de a poco, para que el ruido de los
 *   rayos no la haga temblar). `maxDistance`: tope para distancias infinitas (los que no pegan).
 */

/**
 * Lo que se junta de los rayos: fracción de caras de atrás, la cara de atrás más cercana, el
 * impacto de frente más cercano y el más lejano (los que no pegan cuentan como lejanos).
 * @param {ProbeRay[]} rays @param {number} [maxDistance]
 */
export function summarizeRays(rays, maxDistance = 1e4) {
  let n = 0, back = 0;
  let cb = { t: Infinity, dir: /** @type {Vec3} */ ([0, 0, 0]) }, cf = { t: Infinity, dir: /** @type {Vec3} */ ([0, 0, 0]) }, ff = { t: -1, dir: /** @type {Vec3} */ ([0, 0, 0]) };
  for (const r of rays) {
    if (r.skipped) continue;
    n++;
    const t = Math.min(r.t, maxDistance);
    if (r.back) { back++; if (t < cb.t) cb = { t, dir: r.dir }; continue; }
    if (t < cf.t) cf = { t, dir: r.dir };
    if (t > ff.t) ff = { t, dir: r.dir };
  }
  return { count: n, backfaceFraction: n ? back / n : 0, closestBack: cb, closestFront: cf, farthestFront: ff };
}

const dot = (/** @type {Vec3} */ a, /** @type {Vec3} */ b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const add = (/** @type {Vec3} */ a, /** @type {Vec3} */ b, k = 1) => /** @type {Vec3} */ ([a[0] + b[0] * k, a[1] + b[1] * k, a[2] + b[2] * k]);

/** ¿El corrimiento está dentro del elipsoide permitido (0,45 × espaciado)? @param {Vec3} off @param {Vec3} spacing */
export function offsetAllowed(off, spacing) {
  const n = /** @type {Vec3} */ (off.map((v, a) => v / spacing[a]));
  return dot(n, n) < 0.45 * 0.45;
}

/**
 * El corrimiento nuevo de una sonda (relativo a su lugar en la grilla, en unidades de la escena),
 * dado el de antes y los rayos que tiró desde la posición corrida.
 * @param {Vec3} offset @param {ProbeRay[]} rays @param {Vec3} spacing @param {RelocationParams} p @returns {Vec3}
 */
export function relocateProbe(offset, rays, spacing, { minFrontface, backfaceThreshold = 0.25, rate = 0.5, maxDistance = 1e4 }) {
  const s = summarizeRays(rays, maxDistance);
  if (!s.count) return offset;
  let full = offset;
  if (s.backfaceFraction > backfaceThreshold) {
    // adentro de algo: atravesar la cara de atrás más cercana y quedar un poco del otro lado
    full = add(offset, s.closestBack.dir, s.closestBack.t + minFrontface * 0.5);
  } else if (s.closestFront.t < minFrontface) {
    // muy pegada: irse hacia donde hay más lugar (si eso no es hacia la misma pared)
    if (dot(s.closestFront.dir, s.farthestFront.dir) <= 0.5) full = add(offset, s.farthestFront.dir, Math.min(s.farthestFront.t, minFrontface));
  } else {
    // nada cerca: volver de a poco al lugar de la grilla
    const len = Math.hypot(...offset);
    if (len > 0) full = add(offset, offset, -Math.min(s.closestFront.t - minFrontface, len) / len);
  }
  const next = add(offset, add(full, offset, -1), rate);
  return offsetAllowed(next, spacing) ? next : offset;
}

/**
 * ¿Aporta la sonda? Adentro de algo (más de `backfaceThreshold` caras de atrás) → PROBE_INSIDE; sin
 * ninguna superficie dentro de su celda (cada eje hasta el espaciado) → PROBE_EMPTY; si no,
 * PROBE_ACTIVE.
 * @param {ProbeRay[]} rays @param {Vec3} spacing @param {{ backfaceThreshold?: number }} [p]
 */
export function classifyProbe(rays, spacing, { backfaceThreshold = 0.25 } = {}) {
  const s = summarizeRays(rays);
  if (!s.count) return PROBE_ACTIVE;
  if (s.backfaceFraction > backfaceThreshold) return PROBE_INSIDE;
  for (const r of rays) {
    if (r.skipped || r.back || !Number.isFinite(r.t)) continue;
    if (r.dir.every((d, a) => Math.abs(d * r.t) <= spacing[a])) return PROBE_ACTIVE;
  }
  return PROBE_EMPTY;
}

/**
 * Qué rayos traza una sonda apagada: uno de cada `stride` de la espiral de Fibonacci (repartidos
 * por toda la esfera; los primeros K de la espiral se juntarían en un polo).
 * @param {number} i @param {number} rays @param {number} inactiveRays
 */
export function tracedWhenInactive(i, rays, inactiveRays) {
  const stride = Math.max(1, Math.floor(rays / Math.max(1, inactiveRays)));
  return i % stride === 0;
}
