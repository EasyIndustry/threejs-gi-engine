// Cómo se mezclan las 8 sondas que rodean un punto (DDGI, Majercik et al. 2019, §4): trilineal por
// posición, por dirección (las sondas que están detrás de la superficie pesan poco) y por
// visibilidad (test de Chebyshev con la distancia media y media² que guarda cada sonda: si la sonda
// "ve" una pared antes de llegar al punto, el punto está del otro lado y casi no cuenta). Es la
// referencia probada de `ddgiIrradiance` en adapters/glsl.js.
//
// Puro: no importa three ni DOM.

/** @typedef {[number, number, number]} Vec3 */

/**
 * La probabilidad (cota de Chebyshev) de que el punto, a `dist` de la sonda en esa dirección, sea
 * visible desde ella, dado lo que vio la sonda en esa dirección (media y media² de la distancia al
 * primer impacto). Si está más cerca que la media, 1. Elevada al cubo, como en el paper, para que
 * corte más.
 * @param {number} mean @param {number} mean2 @param {number} dist
 */
export function chebyshev(mean, mean2, dist) {
  if (dist <= mean) return 1;
  const variance = Math.abs(mean * mean - mean2);
  const d = dist - mean;
  const p = variance / (variance + d * d);
  return Math.max(p * p * p, 0);
}

/**
 * Peso por dirección: (( dirHaciaSonda · normal + 1 ) / 2)² + 0,2 — una sonda detrás de la
 * superficie todavía suma un poco (si no, en las esquinas quedan agujeros).
 * @param {number} cos
 */
export function backfaceWeight(cos) {
  const t = (cos + 1) / 2;
  return t * t + 0.2;
}

/** Los pesos muy chicos se aplastan (w³/0,2²) para que una sonda casi tapada no tiña. @param {number} w */
export function crush(w, umbral = 0.2) {
  return w < umbral ? (w * w * w) / (umbral * umbral) : w;
}

/**
 * Las 8 sondas de la celda que contiene `p` y sus pesos trilineales.
 * @param {{ origin: Vec3, spacing: Vec3, resolution: Vec3 }} g @param {Vec3} p
 * @returns {{ base: Vec3, alpha: Vec3, corners: { offset: Vec3, coord: Vec3, weight: number }[] }}
 */
export function trilinear(g, p) {
  const base = /** @type {Vec3} */ ([0, 1, 2].map((a) => Math.min(Math.max(Math.floor((p[a] - g.origin[a]) / g.spacing[a]), 0), g.resolution[a] - 2)));
  const alpha = /** @type {Vec3} */ ([0, 1, 2].map((a) => Math.min(Math.max((p[a] - (g.origin[a] + base[a] * g.spacing[a])) / g.spacing[a], 0), 1)));
  const corners = [];
  for (let i = 0; i < 8; i++) {
    const offset = /** @type {Vec3} */ ([i & 1, (i >> 1) & 1, (i >> 2) & 1]);
    const coord = /** @type {Vec3} */ ([0, 1, 2].map((a) => base[a] + offset[a]));
    const weight = [0, 1, 2].reduce((w, a) => w * (offset[a] ? alpha[a] : 1 - alpha[a]), 1);
    corners.push({ offset, coord, weight });
  }
  return { base, alpha, corners };
}

/**
 * El corrimiento del punto donde se consulta la grilla (normal bias + view bias), en unidades de
 * la escena: (0,2·N + 0,8·V) · 0,75 · espaciado mínimo · bias, con V la dirección del punto hacia
 * la cámara (Majercik et al. 2019, §4.3: evita el acné de la autosombra de Chebyshev).
 * @param {Vec3} n normal unitaria @param {Vec3} v hacia la cámara, unitaria @param {Vec3} spacing @param {number} bias
 * @returns {Vec3}
 */
export function surfaceBias(n, v, spacing, bias) {
  const k = 0.75 * Math.min(...spacing) * bias;
  return [0, 1, 2].map((a) => (0.2 * n[a] + 0.8 * v[a]) * k);
}

/**
 * La histéresis de este cuadro: la normal, o más baja mientras dura un "empujón" (cambió mucho la
 * luz o se movió algo), que vuelve de a poco a la normal.
 * @param {number} base @param {number} framesLeft cuadros que le quedan al empujón @param {number} frames duración total @param {number} low histéresis al empezar el empujón
 */
export function boostedHysteresis(base, framesLeft, frames, low) {
  if (framesLeft <= 0 || frames <= 0) return base;
  const t = framesLeft / frames; // 1 al empezar, → 0 al terminar
  return Math.min(base, low + (base - low) * (1 - t));
}

/** El ángulo (en grados) entre dos direcciones. @param {Vec3} a @param {Vec3} b */
export function angleBetween(a, b) {
  const la = Math.hypot(...a), lb = Math.hypot(...b);
  if (!la || !lb) return 0;
  const c = (a[0] * b[0] + a[1] * b[1] + a[2] * b[2]) / (la * lb);
  return (Math.acos(Math.min(1, Math.max(-1, c))) * 180) / Math.PI;
}

/**
 * ¿Cambió la luz lo bastante como para empujar la convergencia? La dirección más de `deg` grados
 * o el color × intensidad más de `rel` (relativo).
 * @param {{ direction: Vec3, color: Vec3, intensity: number }} a @param {{ direction: Vec3, color: Vec3, intensity: number }} b
 */
export function lightChanged(a, b, deg = 1, rel = 0.05) {
  if (angleBetween(a.direction, b.direction) > deg) return true;
  const ea = a.color.map((c) => c * a.intensity), eb = b.color.map((c) => c * b.intensity);
  const m = Math.max(...ea, ...eb, 1e-6);
  return ea.some((c, i) => Math.abs(c - eb[i]) / m > rel);
}

/**
 * La irradiancia (sobre π) que pone en la sonda una esfera emisiva chica: radiancia × ángulo
 * sólido × coseno / π. Ángulo sólido de la esfera de radio r a distancia d: 2π(1 - √(1 - r²/d²)).
 * @param {number} radiance @param {number} r @param {number} d @param {number} cos
 */
export function sphereLightIrradiance(radiance, r, d, cos) {
  const s = Math.min(1, (r * r) / Math.max(d * d, 1e-9));
  const omega = 2 * Math.PI * (1 - Math.sqrt(1 - s));
  return (radiance * omega * Math.max(cos, 0)) / Math.PI;
}
