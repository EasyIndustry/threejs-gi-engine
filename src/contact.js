// Detalle de contacto en pantalla: oclusión ambiental de corto alcance (SSAO tipo Alchemy,
// McGuire et al. 2011) que modula la luz indirecta (la de la grilla y la ambiente) en las uniones
// que la grilla, con sondas cada metro, no ve: un objeto apoyado en el piso, rincones.
//
// Las versiones GLSL están en adapters/glsl.js (CONTACT_*); acá la referencia probada. Puro.

/**
 * La AO con varios rebotes (Jimenez et al. 2016, "Practical Real-Time Strategies for Accurate
 * Indirect Occlusion"): con albedo claro la oclusión real es menos oscura que la AO de un rebote.
 * @param {number} ao 0..1 @param {number} albedo 0..1
 */
export function multiBounceAO(ao, albedo) {
  const a = 2.0404 * albedo - 0.3324, b = -4.7951 * albedo + 0.6417, c = 2.7552 * albedo + 0.6903;
  return Math.max(ao, ((ao * a + b) * ao + c) * ao);
}

/**
 * La muestra k de n de la espiral del núcleo (en el disco unitario, rotada `angle`): radio
 * (k + 0,5)/n y vueltas `turns`. Igual que `contactSample` en GLSL.
 * @param {number} k @param {number} n @param {number} angle @param {number} [turns]
 * @returns {[number, number, number]} x, y, radio
 */
export function contactSample(k, n, angle, turns = 7) {
  const r = (k + 0.5) / n;
  const a = angle + (2 * Math.PI * turns * (k + 0.5)) / n;
  return [Math.cos(a) * r, Math.sin(a) * r, r];
}

/**
 * Lo que ocluye una muestra (Alchemy): max(0, v·n − β·z) / (v·v + ε), con un corte suave cuando la
 * muestra está más lejos que el radio.
 * @param {[number, number, number]} v del punto a la muestra (espacio de vista) @param {[number, number, number]} n normal
 * @param {number} z profundidad del punto (positiva) @param {number} radius
 * @param {number} [beta] @param {number} [eps]
 */
export function alchemyTerm(v, n, z, radius, beta = 0.002, eps = 0.01) {
  const vv = v[0] * v[0] + v[1] * v[1] + v[2] * v[2];
  const vn = v[0] * n[0] + v[1] * n[1] + v[2] * n[2];
  const fall = Math.max(0, 1 - vv / (radius * radius));
  return (Math.max(0, vn - beta * z) / (vv + eps * radius * radius)) * fall;
}

/**
 * La AO de n muestras: (1 − 2σ/n Σ términos)^k, recortada a [0, 1]. Los términos van en 1/longitud,
 * así que σ = 1,5 · intensidad · radio (no depende de la escala de la escena).
 * @param {number[]} terms @param {number} radius @param {number} [intensity] @param {number} [k]
 */
export function alchemyAO(terms, radius, intensity = 1, k = 1) {
  const n = Math.max(terms.length, 1);
  const s = terms.reduce((a, t) => a + t, 0) * radius * intensity * 1.5;
  return Math.max(0, Math.min(1, 1 - (2 * s) / n)) ** k;
}

/**
 * El peso bilateral por profundidad (blur y subida de media resolución): ~1 si las dos
 * profundidades se parecen, → 0 si una es un borde.
 * @param {number} z0 @param {number} z1 @param {number} [sharpness]
 */
export function depthWeight(z0, z1, sharpness = 16) {
  const d = Math.abs(z1 - z0) / Math.max(Math.min(z0, z1), 1e-6);
  return Math.exp(-d * d * sharpness * sharpness);
}

/**
 * El radio en píxeles de un radio del mundo a profundidad z, con la cámara perspectiva de altura
 * `height` px y la proyección `projY` (= projectionMatrix[5]).
 * @param {number} radius @param {number} z @param {number} projY @param {number} height
 */
export function projectedRadius(radius, z, projY, height) {
  return (radius * projY * height * 0.5) / Math.max(z, 1e-6);
}
