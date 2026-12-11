// Las opciones de la GI: valores por defecto y validación. Puro: no importa three ni DOM.
import { QUALITY_PRESETS, isQuality } from './quality.js';

/** @typedef {[number, number, number]} Vec3 */

/**
 * `bounds`: 'auto' (la caja de la geometría estática; las sondas van al centro de las celdas) o
 *   `{ min, max }` (la primera sonda en min, la última en max).
 * `quality`: 'baja' | 'media' | 'alta' | 'ultra' (src/quality.js) o null; un preset pone sondas,
 *   rayos, atlas, sondas por cuadro, histéresis y presupuesto. Lo que pases explícito le gana.
 * `resolution`: sondas por eje `[nx, ny, nz]` (cada uno ≥ 2), la distancia entre sondas (número),
 *   o null: tantas como `maxProbes` con celdas lo más cúbicas posible.
 * `maxProbes`: tope de sondas cuando `resolution` es null.
 * `budgetMs`: presupuesto de GPU por cuadro en ms: ajusta `probesPerFrame` solo con el timer query
 *   (null = sin presupuesto; `probesPerFrame` fijo).
 * `relocation`: mover las sondas que caen dentro o pegadas a la geometría hacia el espacio libre
 *   (dentro de su celda). `classification`: no trazar (casi) las que no aportan: adentro de algo o
 *   sin ninguna superficie en su celda. `relocationRate`, `minFrontface` (fracción del espaciado
 *   mínimo), `backfaceThreshold`, `fixedRays` (rayos sin girar con los que se reubica y
 *   clasifica; las apagadas tiran solo esos, para prenderse si se acerca algo).
 * `contact`: AO de contacto en pantalla que modula la luz indirecta (false, true o
 *   `{ radius, intensity, samples, scale, multiBounce, source }`; ver adapters/contact.js).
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
 *   quality: import('./quality.js').Quality | null, maxProbes: number, budgetMs: number | null,
 *   relocation: boolean, classification: boolean, relocationRate: number, minFrontface: number,
 *   backfaceThreshold: number, fixedRays: number, contact: ContactOptions,
 * }} GIOptions
 */

/**
 * `radius`: alcance en unidades de la escena (null = 0,6 × el espaciado mínimo de la grilla).
 * `intensity`: cuánto oscurece. `samples`: muestras por píxel. `scale`: resolución del pase (0,5 =
 * media). `multiBounce`: AO con rebotes según el albedo. `source`: una textura de AO de afuera (por
 * ejemplo la del GTAO de la app; se lee `.r`) en vez de calcularla.
 * @typedef {{ enabled: boolean, radius: number | null, intensity: number, samples: number, scale: number, multiBounce: boolean, source: any }} ContactOptions
 */

/** @type {Readonly<ContactOptions>} */
export const CONTACT_DEFAULTS = Object.freeze({ enabled: false, radius: null, intensity: 1, samples: 12, scale: 0.5, multiBounce: true, source: null });

/** @type {Readonly<GIOptions>} */
export const GI_DEFAULTS = Object.freeze({
  bounds: 'auto', resolution: [16, 6, 16], raysPerProbe: 128, probesPerFrame: null,
  hysteresis: 0.97, distanceHysteresis: 0.9, irradianceResolution: 8, distanceResolution: 16,
  intensity: 1, bias: 0.3, energy: 0.95, feedback: true, maxDistance: null, sharpness: 50,
  convergence: Object.freeze({ hysteresis: 0.6, frames: 30, localRadius: 2, localHysteresis: 0.75 }),
  sunThreshold: 1, maxLights: 4,
  quality: null, maxProbes: 1536, budgetMs: null,
  relocation: true, classification: true, relocationRate: 0.5, minFrontface: 0.05, backfaceThreshold: 0.25, fixedRays: 32,
  contact: CONTACT_DEFAULTS,
});

/**
 * Las opciones de un preset (las claves de GIOptions).
 * @param {import('./quality.js').Quality} q @returns {Partial<GIOptions>}
 */
export function qualityOptions(q) {
  if (!isQuality(q)) throw new Error(`quality tiene que ser 'baja', 'media', 'alta' o 'ultra' (vino ${q})`);
  return { ...QUALITY_PRESETS[q], resolution: null, quality: q };
}

/** @param {any} c @returns {ContactOptions} */
function contactOptions(c) {
  if (c == null || c === false) return { ...CONTACT_DEFAULTS };
  if (c === true) return { ...CONTACT_DEFAULTS, enabled: true };
  return { ...CONTACT_DEFAULTS, enabled: true, ...c };
}

const entre = (/** @type {string} */ nombre, /** @type {any} */ v, /** @type {number} */ a, /** @type {number} */ b) => {
  if (typeof v !== 'number' || !Number.isFinite(v) || v < a || v > b) throw new Error(`${nombre} tiene que ser un número entre ${a} y ${b} (vino ${v})`);
  return v;
};

/**
 * Completa y valida las opciones (tira un Error que dice qué está mal).
 * @param {Partial<GIOptions>} [o] @returns {GIOptions}
 */
export function normalizeOptions(o = {}) {
  const preset = o.quality != null ? qualityOptions(o.quality) : {};
  const r = /** @type {GIOptions} */ ({ ...GI_DEFAULTS, ...preset, ...o, convergence: { ...GI_DEFAULTS.convergence, ...(o.convergence ?? {}) } });
  r.contact = contactOptions(o.contact);
  if (r.quality == null) r.quality = null;
  if (r.bounds !== 'auto') {
    const b = /** @type {any} */ (r.bounds);
    if (!b || !Array.isArray(b.min) || !Array.isArray(b.max) || b.min.length !== 3 || b.max.length !== 3) throw new Error("bounds tiene que ser 'auto' o { min: [x, y, z], max: [x, y, z] }");
    for (let a = 0; a < 3; a++) if (!(b.max[a] > b.min[a])) throw new Error(`bounds: max[${a}] tiene que ser mayor que min[${a}]`);
  }
  if (r.resolution == null) { r.resolution = null; if (!Number.isInteger(r.maxProbes)) throw new Error('maxProbes tiene que ser entero'); entre('maxProbes', r.maxProbes, 8, 2_000_000); }
  else if (typeof r.resolution === 'number') { if (!(r.resolution > 0)) throw new Error('resolution (distancia entre sondas) tiene que ser > 0'); }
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
  if (r.budgetMs != null) entre('budgetMs', r.budgetMs, 0.1, 1000);
  entre('relocationRate', r.relocationRate, 0, 1); entre('minFrontface', r.minFrontface, 0, 0.45);
  entre('backfaceThreshold', r.backfaceThreshold, 0, 1);
  if (!Number.isInteger(r.fixedRays)) throw new Error('fixedRays tiene que ser entero');
  entre('fixedRays', r.fixedRays, 4, 512);
  const c = r.contact;
  if (c.radius != null) entre('contact.radius', c.radius, 1e-6, Infinity);
  entre('contact.intensity', c.intensity, 0, 10); entre('contact.scale', c.scale, 0.125, 1);
  if (!Number.isInteger(c.samples)) throw new Error('contact.samples tiene que ser entero');
  entre('contact.samples', c.samples, 1, 64);
  c.enabled = !!c.enabled; c.multiBounce = !!c.multiBounce;
  r.feedback = !!r.feedback; r.relocation = !!r.relocation; r.classification = !!r.classification;
  return r;
}

/**
 * Cuántas sondas se actualizan por cuadro, dado el total.
 * @param {number | null} probesPerFrame @param {number} total
 */
export function probesThisFrame(probesPerFrame, total) {
  return !probesPerFrame ? total : Math.min(probesPerFrame, total);
}

/**
 * Las opciones de antes con un cambio encima (para `set`): si el cambio trae `quality`, el preset
 * pisa lo de antes y lo explícito del cambio le gana al preset. `contact` se mezcla.
 * @param {GIOptions} prev @param {Partial<GIOptions> & { contact?: any }} patch @returns {GIOptions}
 */
export function mergeOptions(prev, patch) {
  const preset = patch.quality != null ? qualityOptions(patch.quality) : {};
  const c = patch.contact;
  const contact = c === undefined ? prev.contact : (c === true || c === false || c == null) ? (c ? { ...prev.contact, enabled: true } : { ...prev.contact, enabled: false }) : { ...prev.contact, enabled: true, ...c };
  return normalizeOptions({ ...prev, ...preset, ...patch, contact, convergence: { ...prev.convergence, ...(patch.convergence ?? {}) } });
}
