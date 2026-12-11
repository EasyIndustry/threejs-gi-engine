// El mapa octaédrico: cómo una sonda guarda una función de la dirección (irradiancia, distancia) en
// un cuadradito de textura. La esfera se aplana sobre un octaedro y el octaedro se despliega en un
// cuadrado [-1, 1]²: el hemisferio de arriba (z ≥ 0) es el rombo del medio y el de abajo se dobla
// hacia las esquinas. Cada sonda tiene un cuadrado de R×R texeles más un borde de 1 texel que copia
// a los vecinos del otro lado del pliegue, para que el filtro bilineal no tenga costuras.
//
// Lo mismo está escrito en GLSL en adapters/glsl.js (octEncode/octDecode/borderSource): estas
// funciones son la referencia probada.
//
// Puro: no importa three ni DOM.

/** @typedef {[number, number, number]} Vec3 */

const signo = (/** @type {number} */ x) => (x >= 0 ? 1 : -1);

/**
 * Dirección (no hace falta que sea unitaria) → punto del cuadrado [-1, 1]².
 * @param {Vec3} d @returns {[number, number]}
 */
export function octEncode([x, y, z]) {
  const l1 = Math.abs(x) + Math.abs(y) + Math.abs(z);
  if (l1 === 0) return [0, 0];
  let u = x / l1, v = y / l1;
  if (z < 0) [u, v] = [(1 - Math.abs(v)) * signo(u), (1 - Math.abs(u)) * signo(v)];
  return [u, v];
}

/**
 * Punto del cuadrado [-1, 1]² → dirección unitaria.
 * @param {number} u @param {number} v @returns {Vec3}
 */
export function octDecode(u, v) {
  let x = u, y = v;
  const z = 1 - Math.abs(u) - Math.abs(v);
  if (z < 0) [x, y] = [(1 - Math.abs(v)) * signo(u), (1 - Math.abs(u)) * signo(v)];
  const l = Math.hypot(x, y, z);
  return [x / l, y / l, z / l];
}

/**
 * La dirección del centro de un texel interior (i, j) de un cuadrado de R×R (0 ≤ i, j < R).
 * @param {number} i @param {number} j @param {number} R @returns {Vec3}
 */
export function texelDirection(i, j, R) {
  return octDecode(((i + 0.5) / R) * 2 - 1, ((j + 0.5) / R) * 2 - 1);
}

/**
 * El borde: para un texel (x, y) del cuadrado con borde (0 ≤ x, y ≤ R + 1), de qué texel interior
 * toma el valor (en las mismas coordenadas con borde). Los interiores devuelven su propio lugar.
 * Las filas de arriba/abajo copian la fila interior vecina espejada en x; las columnas, la columna
 * vecina espejada en y; las esquinas, la esquina opuesta (las cuatro esquinas del mapa son la
 * misma dirección, -z).
 * @param {number} x @param {number} y @param {number} R @returns {[number, number]}
 */
export function borderSource(x, y, R) {
  const ult = R + 1;
  const bx = x === 0 || x === ult, by = y === 0 || y === ult;
  if (!bx && !by) return [x, y];
  if (bx && by) return [x === 0 ? R : 1, y === 0 ? R : 1];
  if (by) return [ult - x, y === 0 ? 1 : R];
  return [x === 0 ? 1 : R, ult - y];
}
