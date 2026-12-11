// Las direcciones de los rayos: una espiral de Fibonacci esférica (n puntos repartidos parejo sobre
// la esfera) girada al azar cada cuadro, para que con pocos rayos por sonda, cuadro a cuadro, se
// cubran todas las direcciones. Puro: no importa three ni DOM.

/** @typedef {[number, number, number]} Vec3 */

const PHI = (Math.sqrt(5) * 0.5 + 0.5) - 1; // 0,618…

/**
 * La dirección i de n en la espiral de Fibonacci esférica (unitaria).
 * @param {number} i @param {number} n @returns {Vec3}
 */
export function fibonacciDirection(i, n) {
  const phi = 2 * Math.PI * ((i * PHI) % 1);
  const cosT = 1 - (2 * i + 1) / n, sinT = Math.sqrt(Math.max(0, 1 - cosT * cosT));
  return [Math.cos(phi) * sinT, Math.sin(phi) * sinT, cosT];
}

/**
 * Una rotación al azar, uniforme (cuaternión de Shoemake), como matriz 3×3 por columnas (el orden
 * de `Matrix3.fromArray` y de un `mat3` de GLSL).
 * @param {() => number} [rand] @returns {number[]}
 */
export function randomRotation(rand = Math.random) {
  const u1 = rand(), u2 = rand() * 2 * Math.PI, u3 = rand() * 2 * Math.PI;
  const a = Math.sqrt(1 - u1), b = Math.sqrt(u1);
  const x = a * Math.sin(u2), y = a * Math.cos(u2), z = b * Math.sin(u3), w = b * Math.cos(u3);
  // por columnas
  return [
    1 - 2 * (y * y + z * z), 2 * (x * y + z * w), 2 * (x * z - y * w),
    2 * (x * y - z * w), 1 - 2 * (x * x + z * z), 2 * (y * z + x * w),
    2 * (x * z + y * w), 2 * (y * z - x * w), 1 - 2 * (x * x + y * y),
  ];
}

/** Matriz por columnas × vector. @param {number[]} m @param {Vec3} v @returns {Vec3} */
export function rotate(m, [x, y, z]) {
  return [m[0] * x + m[3] * y + m[6] * z, m[1] * x + m[4] * y + m[7] * z, m[2] * x + m[5] * y + m[8] * z];
}

/** Un generador pseudoaleatorio con semilla (mulberry32), para pruebas y ejemplos repetibles. @param {number} seed */
export function seededRandom(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6D2B79F5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
