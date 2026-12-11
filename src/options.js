// Las opciones de la GI: valores por defecto y validación. Puro: no importa three ni DOM.

/** @typedef {[number, number, number]} Vec3 */

/**
 * `bounds`: 'auto' (la caja de la geometría estática; las sondas van al centro de las celdas) o
 *   `{ min, max }` (la primera sonda en min, la última en max).
 * `resolution`: sondas por eje `[nx, ny, nz]` (cada uno ≥ 2) o la distancia entre sondas (número).
 * `raysPerProbe`: rayos por sonda por cuadro (16 a 1024).
 * `probesPerFrame`: cuántas sondas se actualizan por cuadro (rotando); 0 o null = todas.
 * `hysteresis`: cuánto de lo anterior queda en la irradiancia cada cuadro (0 a 1; 0,97 ≈ 33 cuadros
 *   de memoria). `distanceHysteresis`: lo mismo para la distancia.
 * `irradianceResolution` / `distanceResolution`: texeles por lado del mapa octaédrico de cada sonda.
 * `intensity`: cuánto pesa la GI en los materiales. `bias`: corrimiento del punto consultado, en
 *   fracción del espaciado mínimo (normal + vista). `energy`: lo que conserva cada rebote (< 1 para
 *   que la realimentación no se dispare). `feedback`: rebotes infinitos (leer la grilla del cuadro
 *   anterior en cada impacto) o solo uno. `maxDistance`: hasta dónde cuenta la distancia (por
 *   defecto 1,5 × la diagonal de una celda). `sharpness`: exponente del peso de la distancia.
 * `convergence`: cuando cambia mucho la luz o se mueve algo, la histéresis baja a `hysteresis`
 *   durante `frames` cuadros y vuelve de a poco (`localRadius`: además, más baja cerca de lo que se
 *   movió, en múltiplos del espaciado). `sunThreshold`: cuántos grados tiene que moverse el sol.
 * @typedef {{
 *   bounds: 'auto' | { min: Vec3, max: Vec3 }, resolution: Vec3 | number, raysPerProbe: number,
 *   probesPerFrame: number | null, hysteresis: number, distanceHysteresis: number,
 *   irradianceResolution: number, distanceResolution: number, intensity: number, bias: number,
 *   energy: number, feedback: boolean, maxDistance: number | null, sharpness: number,
 *   convergence: { hysteresis: number, frames: number, localRadius: number, localHysteresis: number },
 *   sunThreshold: number, maxLights: number,
 * }} GIOptions
 */

/** @type {Readonly<GIOptions>} */
export const GI_DEFAULTS = Object.freeze({
  bounds: 'auto', resolution: [16, 6, 16], raysPerProbe: 128, probesPerFrame: null,
  hysteresis: 0.97, distanceHysteresis: 0.9, irradianceResolution: 8, distanceResolution: 16,
  intensity: 1, bias: 0.3, energy: 0.95, feedback: true, maxDistance: null, sharpness: 50,
  convergence: Object.freeze({ hysteresis: 0.6, frames: 30, localRadius: 2, localHysteresis: 0.75 }),
  sunThreshold: 1, maxLights: 4,
});

const entre = (/** @type {string} */ nombre, /** @type {any} */ v, /** @type {number} */ a, /** @type {number} */ b) => {
  if (typeof v !== 'number' || !Number.isFinite(v) || v < a || v > b) throw new Error(`${nombre} tiene que ser un número entre ${a} y ${b} (vino ${v})`);
  return v;
};

/**
 * Completa y valida las opciones (tira un Error que dice qué está mal).
 * @param {Partial<GIOptions>} [o] @returns {GIOptions}
 */
export function normalizeOptions(o = {}) {
  const r = /** @type {GIOptions} */ ({ ...GI_DEFAULTS, ...o, convergence: { ...GI_DEFAULTS.convergence, ...(o.convergence ?? {}) } });
  if (r.bounds !== 'auto') {
    const b = /** @type {any} */ (r.bounds);
    if (!b || !Array.isArray(b.min) || !Array.isArray(b.max) || b.min.length !== 3 || b.max.length !== 3) throw new Error("bounds tiene que ser 'auto' o { min: [x, y, z], max: [x, y, z] }");
    for (let a = 0; a < 3; a++) if (!(b.max[a] > b.min[a])) throw new Error(`bounds: max[${a}] tiene que ser mayor que min[${a}]`);
  }
  if (typeof r.resolution === 'number') { if (!(r.resolution > 0)) throw new Error('resolution (distancia entre sondas) tiene que ser > 0'); }
  else if (!Array.isArray(r.resolution) || r.resolution.length !== 3 || r.resolution.some((n) => !Number.isInteger(n) || n < 2 || n > 128)) throw new Error('resolution tiene que ser [nx, ny, nz] enteros entre 2 y 128, o la distancia entre sondas');
  if (!Number.isInteger(r.raysPerProbe)) throw new Error('raysPerProbe tiene que ser entero');
  entre('raysPerProbe', r.raysPerProbe, 16, 1024);
  if (r.probesPerFrame != null && (!Number.isInteger(r.probesPerFrame) || r.probesPerFrame < 0)) throw new Error('probesPerFrame tiene que ser un entero ≥ 0 o null (todas)');
  entre('hysteresis', r.hysteresis, 0, 1); entre('distanceHysteresis', r.distanceHysteresis, 0, 1);
  for (const k of /** @type {const} */ (['irradianceResolution', 'distanceResolution'])) {
    if (!Number.isInteger(r[k])) throw new Error(`${k} tiene que ser entero`);
    entre(k, r[k], 4, 32);
  }
  entre('intensity', r.intensity, 0, 100); entre('bias', r.bias, 0, 4); entre('energy', r.energy, 0, 1);
  entre('sharpness', r.sharpness, 1, 1000);
  if (r.maxDistance != null) entre('maxDistance', r.maxDistance, 1e-6, Infinity);
  entre('convergence.hysteresis', r.convergence.hysteresis, 0, 1); entre('convergence.frames', r.convergence.frames, 0, 10000);
  entre('convergence.localRadius', r.convergence.localRadius, 0, 100); entre('convergence.localHysteresis', r.convergence.localHysteresis, 0, 1);
  entre('sunThreshold', r.sunThreshold, 0, 180);
  if (!Number.isInteger(r.maxLights)) throw new Error('maxLights tiene que ser entero');
  entre('maxLights', r.maxLights, 0, 8);
  r.feedback = !!r.feedback;
  return r;
}

/**
 * Cuántas sondas se actualizan por cuadro, dado el total.
 * @param {number | null} probesPerFrame @param {number} total
 */
export function probesThisFrame(probesPerFrame, total) {
  return !probesPerFrame ? total : Math.min(probesPerFrame, total);
}
