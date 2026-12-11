// Presets de calidad: cuántas sondas, cuántos rayos, qué tan finos los atlas, cuántas sondas por
// cuadro y cuánta histéresis. Puro: no importa three ni DOM.

/** @typedef {[number, number, number]} Vec3 */
/** @typedef {'baja' | 'media' | 'alta' | 'ultra'} Quality */

/**
 * Lo que fija cada preset. `maxProbes`: cuántas sondas como mucho (la grilla se reparte sobre los
 * bounds con celdas lo más cúbicas posible; si pasás `resolution`, manda `resolution`).
 * `budgetMs`: presupuesto de GPU por cuadro (ajusta `probesPerFrame` solo); null = sin presupuesto.
 * @type {Readonly<Record<Quality, Readonly<{ maxProbes: number, raysPerProbe: number, irradianceResolution: number, distanceResolution: number, probesPerFrame: number | null, hysteresis: number, budgetMs: number | null }>>>}
 */
export const QUALITY_PRESETS = Object.freeze({
  baja: Object.freeze({ maxProbes: 512, raysPerProbe: 64, irradianceResolution: 6, distanceResolution: 14, probesPerFrame: null, hysteresis: 0.96, budgetMs: 2 }),
  media: Object.freeze({ maxProbes: 1536, raysPerProbe: 128, irradianceResolution: 8, distanceResolution: 16, probesPerFrame: null, hysteresis: 0.97, budgetMs: 4 }),
  alta: Object.freeze({ maxProbes: 3456, raysPerProbe: 192, irradianceResolution: 12, distanceResolution: 24, probesPerFrame: 1152, hysteresis: 0.97, budgetMs: 6 }),
  ultra: Object.freeze({ maxProbes: 6912, raysPerProbe: 256, irradianceResolution: 16, distanceResolution: 32, probesPerFrame: 1152, hysteresis: 0.975, budgetMs: 10 }),
});

/** @param {any} q @returns {q is Quality} */
export const isQuality = (q) => typeof q === 'string' && Object.hasOwn(QUALITY_PRESETS, q);

/**
 * Sondas por eje para que haya como mucho `maxProbes`, con celdas lo más cúbicas posible (al menos
 * 2 por eje, como mucho 128).
 * @param {{ min: Vec3, max: Vec3 }} box @param {number} maxProbes @returns {Vec3}
 */
export function resolutionForProbeCount(box, maxProbes) {
  if (!(maxProbes >= 8)) throw new Error(`maxProbes tiene que ser ≥ 8 (vino ${maxProbes})`);
  const size = [0, 1, 2].map((a) => Math.max(box.max[a] - box.min[a], 1e-9));
  const res = (/** @type {number} */ step) => /** @type {Vec3} */ (size.map((s) => Math.min(128, Math.max(2, Math.round(s / step)))));
  const count = (/** @type {Vec3} */ r) => r[0] * r[1] * r[2];
  // el paso que da maxProbes en un volumen continuo, y se agranda hasta que entre (redondear suma)
  let step = Math.cbrt((size[0] * size[1] * size[2]) / maxProbes);
  for (let i = 0; i < 200 && count(res(step)) > maxProbes; i++) step *= 1.02;
  return res(step);
}
