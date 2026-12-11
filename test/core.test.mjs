import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  octEncode, octDecode, texelDirection, borderSource,
  gridFromBounds, gridInsideBox, resolutionForSpacing, probeCoord, probeIndex, probePosition, probePositions, atlasLayout, tileOrigin, rayRow, boxOfPoints,
  fibonacciDirection, randomRotation, rotate, seededRandom,
  chebyshev, backfaceWeight, crush, trilinear, surfaceBias, boostedHysteresis, angleBetween, lightChanged, sphereLightIrradiance,
  normalizeOptions, probesThisFrame, GI_DEFAULTS,
} from '../src/index.js';

const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const norm = (v) => { const l = Math.hypot(...v); return v.map((x) => x / l); };
const ang = (a, b) => Math.acos(Math.min(1, Math.max(-1, dot(norm(a), norm(b)))));

test('octaédrico: ida y vuelta en direcciones al azar (ambos hemisferios)', () => {
  const r = seededRandom(1);
  for (let i = 0; i < 2000; i++) {
    const d = norm([r() * 2 - 1, r() * 2 - 1, r() * 2 - 1]);
    const [u, v] = octEncode(d);
    assert.ok(Math.abs(u) <= 1 + 1e-9 && Math.abs(v) <= 1 + 1e-9);
    const e = octDecode(u, v);
    assert.ok(ang(d, e) < 1e-6, `${d} → ${e}`);
  }
  assert.deepEqual(octDecode(0, 0).map((x) => +x.toFixed(6)), [0, 0, 1]);
  assert.ok(Math.abs(octDecode(1, 1)[2] + 1) < 1e-9 && Math.abs(octDecode(-1, 1)[2] + 1) < 1e-9);
});

test('octaédrico: el borde copia un texel cuya dirección es vecina del interior de al lado', () => {
  for (const R of [6, 8, 16]) {
    const paso = (Math.PI / R) * 2.2; // ~2 texeles de ángulo
    for (let x = 0; x <= R + 1; x++) for (let y = 0; y <= R + 1; y++) {
      const [sx, sy] = borderSource(x, y, R);
      assert.ok(sx >= 1 && sx <= R && sy >= 1 && sy <= R, 'la fuente es interior');
      if (x >= 1 && x <= R && y >= 1 && y <= R) { assert.deepEqual([sx, sy], [x, y]); continue; }
      const ix = Math.min(Math.max(x, 1), R), iy = Math.min(Math.max(y, 1), R); // el interior pegado
      const a = texelDirection(sx - 1, sy - 1, R), b = texelDirection(ix - 1, iy - 1, R);
      assert.ok(ang(a, b) < paso, `R=${R} (${x},${y}) ← (${sx},${sy}): ${ang(a, b)}`);
    }
  }
});

test('grilla: posiciones, índices y caja interior', () => {
  const g = gridFromBounds({ min: [0, 0, 0], max: [10, 4, 6] }, [6, 3, 4]);
  assert.deepEqual(g.spacing, [2, 2, 2]);
  assert.equal(g.count, 72);
  assert.deepEqual(probePosition(g, 0), [0, 0, 0]);
  assert.deepEqual(probePosition(g, g.count - 1), [10, 4, 6]);
  for (let p = 0; p < g.count; p++) assert.equal(probeIndex(g, probeCoord(g, p)), p);
  assert.deepEqual(probeCoord(g, 1 + 6 * (2 + 3 * 3)), [1, 2, 3]);
  const pos = probePositions(g);
  assert.equal(pos.length, 216);
  assert.deepEqual(boxOfPoints(pos), { min: [0, 0, 0], max: [10, 4, 6] });
  const h = gridInsideBox({ min: [0, 0, 0], max: [8, 3, 8] }, [4, 3, 4]);
  assert.deepEqual(h.spacing, [2, 1, 2]);
  assert.deepEqual(probePosition(h, 0), [1, 0.5, 1]);
  assert.deepEqual(probePosition(h, h.count - 1), [7, 2.5, 7]);
  assert.deepEqual(resolutionForSpacing({ min: [0, 0, 0], max: [8, 0.5, 8] }, 0.5), [16, 2, 16]);
  assert.throws(() => resolutionForSpacing({ min: [0, 0, 0], max: [1, 1, 1] }, 0), /distancia/);
});

test('atlas: cuadraditos que no se pisan y caben', () => {
  const L = atlasLayout(1536, 8);
  assert.equal(L.tile, 10);
  assert.ok(L.cols * L.rows >= 1536);
  const vistos = new Set();
  for (let p = 0; p < 1536; p++) {
    const [x, y] = tileOrigin(L, p);
    assert.ok(x + L.tile <= L.width && y + L.tile <= L.height);
    vistos.add(`${x},${y}`);
  }
  assert.equal(vistos.size, 1536);
});

test('subconjunto rotativo: cada sonda en una fila, o -1', () => {
  assert.equal(rayRow(5, 3, 4, 10), 2);
  assert.equal(rayRow(1, 8, 4, 10), 3); // da la vuelta
  assert.equal(rayRow(7, 0, 4, 10), -1);
  let total = 0;
  for (let off = 0; off < 10; off += 4) for (let p = 0; p < 10; p++) if (rayRow(p, off, 4, 10) >= 0) total++;
  assert.equal(total, 12); // 3 cuadros de 4 cubren las 10 (y repiten 2)
  assert.equal(probesThisFrame(null, 50), 50);
  assert.equal(probesThisFrame(0, 50), 50);
  assert.equal(probesThisFrame(64, 50), 50);
  assert.equal(probesThisFrame(16, 50), 16);
});

test('Fibonacci: unitarias, parejas (media ≈ 0) y sin repetidas', () => {
  const n = 256, suma = [0, 0, 0];
  const dirs = Array.from({ length: n }, (_, i) => fibonacciDirection(i, n));
  for (const d of dirs) { assert.ok(Math.abs(Math.hypot(...d) - 1) < 1e-9); for (let a = 0; a < 3; a++) suma[a] += d[a]; }
  assert.ok(Math.hypot(...suma) / n < 0.01);
  // separación mínima razonable (≈ √(4π/n))
  let min = Infinity;
  for (let i = 0; i < n; i++) for (let j = i + 1; j < n; j++) min = Math.min(min, ang(dirs[i], dirs[j]));
  assert.ok(min > 0.5 * Math.sqrt((4 * Math.PI) / n), `mínima ${min}`);
});

test('rotación al azar: ortonormal, determinante 1', () => {
  const r = seededRandom(7);
  for (let k = 0; k < 50; k++) {
    const m = randomRotation(r);
    const cols = [m.slice(0, 3), m.slice(3, 6), m.slice(6, 9)];
    for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) assert.ok(Math.abs(dot(cols[i], cols[j]) - (i === j ? 1 : 0)) < 1e-9);
    const c = [cols[0][1] * cols[1][2] - cols[0][2] * cols[1][1], cols[0][2] * cols[1][0] - cols[0][0] * cols[1][2], cols[0][0] * cols[1][1] - cols[0][1] * cols[1][0]];
    assert.ok(Math.abs(dot(c, cols[2]) - 1) < 1e-9);
    assert.ok(Math.abs(Math.hypot(...rotate(m, [0.3, -0.4, 0.5])) - Math.hypot(0.3, 0.4, 0.5)) < 1e-9);
  }
});

test('Chebyshev: 1 delante de lo que vio la sonda, cae detrás de una pared', () => {
  assert.equal(chebyshev(2, 4.01, 1.5), 1);
  assert.equal(chebyshev(2, 4.01, 2), 1);
  const a = chebyshev(2, 4.01, 2.2), b = chebyshev(2, 4.01, 3);
  assert.ok(a < 1 && b < a, `${a} ${b}`);
  assert.ok(b < 1e-3, 'detrás de una pared nítida (varianza chica) casi 0');
  // varianza grande (la sonda ve cosas a distintas distancias): castiga menos
  assert.ok(chebyshev(2, 6, 3) > chebyshev(2, 4.01, 3));
});

test('pesos de dirección y aplastado', () => {
  assert.equal(backfaceWeight(1), 1.2);
  assert.equal(backfaceWeight(-1), 0.2);
  assert.ok(backfaceWeight(0) > 0.2 && backfaceWeight(0) < 1.2);
  assert.equal(crush(0.5), 0.5);
  assert.ok(Math.abs(crush(0.1) - 0.025) < 1e-12);
});

test('trilineal: 8 esquinas que suman 1 y reproducen la posición', () => {
  const g = gridFromBounds({ min: [0, 0, 0], max: [4, 2, 4] }, [5, 3, 5]);
  const r = seededRandom(3);
  for (let k = 0; k < 200; k++) {
    const p = [r() * 4, r() * 2, r() * 4];
    const { corners } = trilinear(g, p);
    assert.equal(corners.length, 8);
    const s = corners.reduce((a, c) => a + c.weight, 0);
    assert.ok(Math.abs(s - 1) < 1e-9);
    const q = [0, 1, 2].map((a) => corners.reduce((acc, c) => acc + c.weight * (g.origin[a] + c.coord[a] * g.spacing[a]), 0));
    for (let a = 0; a < 3; a++) assert.ok(Math.abs(q[a] - p[a]) < 1e-9);
    for (const c of corners) for (let a = 0; a < 3; a++) assert.ok(c.coord[a] >= 0 && c.coord[a] < g.resolution[a]);
  }
  // fuera de la grilla: se pega al borde
  const { corners } = trilinear(g, [-3, 9, 2]);
  assert.ok(corners.every((c) => c.coord[1] <= 2 && c.coord[0] >= 0));
});

test('bias, histéresis con empujón y cambios de luz', () => {
  const b = surfaceBias([0, 1, 0], [0, 0, 1], [0.5, 0.5, 1], 0.3);
  assert.ok(Math.abs(b[1] - 0.2 * 0.75 * 0.5 * 0.3) < 1e-12 && Math.abs(b[2] - 0.8 * 0.75 * 0.5 * 0.3) < 1e-12);
  assert.equal(boostedHysteresis(0.97, 0, 30, 0.6), 0.97);
  assert.equal(boostedHysteresis(0.97, 30, 30, 0.6), 0.6);
  const mitad = boostedHysteresis(0.97, 15, 30, 0.6);
  assert.ok(mitad > 0.6 && mitad < 0.97);
  assert.equal(boostedHysteresis(0.5, 30, 30, 0.6), 0.5, 'nunca sube la histéresis');
  assert.ok(Math.abs(angleBetween([1, 0, 0], [0, 1, 0]) - 90) < 1e-9);
  const sol = { direction: [0, 1, 0], color: [1, 1, 1], intensity: 3 };
  assert.equal(lightChanged(sol, { ...sol, direction: [0.001, 1, 0] }), false);
  assert.equal(lightChanged(sol, { ...sol, direction: [0.1, 1, 0] }), true);
  assert.equal(lightChanged(sol, { ...sol, intensity: 2 }), true);
});

test('luz de una esfera emisiva: ley de la inversa del cuadrado lejos, acotada cerca', () => {
  const lejos = sphereLightIrradiance(10, 0.1, 4, 1), mas = sphereLightIrradiance(10, 0.1, 8, 1);
  assert.ok(Math.abs(lejos / mas - 4) < 0.01);
  assert.ok(Math.abs(lejos - (10 * Math.PI * 0.01) / 16 / Math.PI) / lejos < 0.01);
  assert.equal(sphereLightIrradiance(10, 0.1, 4, -0.5), 0);
  assert.ok(Math.abs(sphereLightIrradiance(10, 1, 0.5, 1) - 20) < 1e-9, 'dentro de la esfera: medio espacio, 2π·L/π');
});

test('opciones: defaults y errores claros', () => {
  const o = normalizeOptions();
  assert.deepEqual(o.resolution, [16, 6, 16]);
  assert.equal(o.hysteresis, GI_DEFAULTS.hysteresis);
  assert.equal(normalizeOptions({ convergence: { frames: 10 } }).convergence.hysteresis, GI_DEFAULTS.convergence.hysteresis);
  assert.throws(() => normalizeOptions({ hysteresis: 1.2 }), /hysteresis/);
  assert.throws(() => normalizeOptions({ resolution: [16, 1, 16] }), /resolution/);
  assert.throws(() => normalizeOptions({ raysPerProbe: 8 }), /raysPerProbe/);
  assert.throws(() => normalizeOptions({ raysPerProbe: 100.5 }), /raysPerProbe/);
  assert.throws(() => normalizeOptions({ bounds: { min: [0, 0, 0], max: [1, 0, 1] } }), /max\[1\]/);
  assert.throws(() => normalizeOptions({ bounds: 'caja' }), /bounds/);
  assert.throws(() => normalizeOptions({ probesPerFrame: -1 }), /probesPerFrame/);
  assert.equal(normalizeOptions({ resolution: 0.5 }).resolution, 0.5);
});
