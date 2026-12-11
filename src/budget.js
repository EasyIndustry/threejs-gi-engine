// Presupuesto automático: cuántas sondas por cuadro para que la GI tarde `budgetMs` de GPU. Lo
// que se mide (timer query) llega con 2-4 cuadros de atraso, así que se suaviza y se ajusta cada
// tantos cuadros, con pasos acotados, para que no oscile. Puro: no importa three ni DOM.

/**
 * Promedio exponencial (null = todavía no hay medición).
 * @param {number | null} prev @param {number} x @param {number} [k] cuánto pesa lo nuevo
 */
export function ema(prev, x, k = 0.25) {
  return prev == null ? x : prev + (x - prev) * k;
}

/**
 * Las sondas por cuadro del próximo tramo: proporcional al presupuesto (ms por sonda ≈ constante),
 * con el cambio acotado a [`down`, `up`] por paso, redondeado a múltiplos de `step` y entre `min`
 * y `total`. Si se mide menos de lo que se pide pero ya están todas, quedan todas.
 * @param {number} current sondas por cuadro ahora
 * @param {number} gpuMs ms medidos (suavizados) con `current`
 * @param {number} budgetMs ms de presupuesto
 * @param {number} total sondas de la grilla
 * @param {{ min?: number, step?: number, up?: number, down?: number, fixedMs?: number }} [o]
 *   `fixedMs`: la parte del costo que no depende de las sondas por cuadro (mezcla de las que no se
 *   actualizan, etc.)
 */
export function adjustProbesPerFrame(current, gpuMs, budgetMs, total, { min = 32, step = 32, up = 1.25, down = 0.7, fixedMs = 0 } = {}) {
  const lo = Math.min(min, total);
  if (!(gpuMs > 0) || !(budgetMs > 0)) return Math.min(Math.max(current, lo), total);
  const variable = Math.max(gpuMs - fixedMs, 1e-3), meta = Math.max(budgetMs - fixedMs, 1e-3);
  let ratio = meta / variable;
  // banda muerta: ±7 % no se toca (si no, siempre cambia un poquito por el ruido)
  if (Math.abs(ratio - 1) < 0.07) return Math.min(Math.max(current, lo), total);
  ratio = Math.min(Math.max(ratio, down), up);
  let n = Math.round((current * ratio) / step) * step;
  if (n === current) n += ratio > 1 ? step : -step;
  return Math.min(Math.max(n, lo), total);
}
