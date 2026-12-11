import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  QUALITY_PRESETS, resolutionForProbeCount, normalizeOptions, mergeOptions, qualityOptions, GI_DEFAULTS,
  adjustProbesPerFrame, ema,
  summarizeRays, relocateProbe, classifyProbe, offsetAllowed, fixedRayCount, rayDirection, randomRotation, rotate, PROBE_ACTIVE, PROBE_EMPTY, PROBE_INSIDE,
  multiBounceAO, contactSample, alchemyTerm, alchemyAO, depthWeight, projectedRadius,
  fibonacciDirection, seededRandom, probeOrder,
} from '../src/index.js';

test('presets: crecen de baja a ultra y respetan los límites pedidos', () => {
  const qs = ['baja', 'media', 'alta', 'ultra'].map((q) => QUALITY_PRESETS[q]);
  for (let i = 1; i < qs.length; i++) for (const k of ['maxProbes', 'raysPerProbe', 'irradianceResolution', 'distanceResolution']) assert.ok(qs[i][k] > qs[i - 1][k], k);
  assert.deepEqual(qs.map((q) => q.irradianceResolution), [6, 8, 12, 16]);
  assert.deepEqual(qs.map((q) => q.distanceResolution), [14, 16, 24, 32]);
  assert.ok(qs.every((q) => q.raysPerProbe <= 256));
});

test('presets: lo explícito le gana al preset; sin quality queda lo de 0.1', () => {
  const a = normalizeOptions({ quality: 'alta' });
  assert.equal(a.raysPerProbe, 192); assert.equal(a.resolution, null); assert.equal(a.maxProbes, 3456);
  const b = normalizeOptions({ quality: 'alta', raysPerProbe: 64, resolution: [8, 4, 8] });
  assert.equal(b.raysPerProbe, 64); assert.deepEqual(b.resolution, [8, 4, 8]); assert.equal(b.irradianceResolution, 12);
  const c = normalizeOptions({});
  assert.deepEqual(c.resolution, GI_DEFAULTS.resolution); assert.equal(c.raysPerProbe, 128); assert.equal(c.quality, null);
  assert.throws(() => normalizeOptions({ quality: 'extrema' }), /quality/);
  // set({ quality }) pisa lo anterior
  const d = mergeOptions(b, { quality: 'baja' });
  assert.equal(d.raysPerProbe, 64); assert.equal(d.irradianceResolution, 6); assert.equal(d.resolution, null);
  const e = mergeOptions(d, { hysteresis: 0.9 });
  assert.equal(e.quality, 'baja'); assert.equal(e.hysteresis, 0.9);
  assert.equal(qualityOptions('ultra').raysPerProbe, 256);
});

test('contacto: false / true / objeto, y se mezcla en set', () => {
  assert.equal(normalizeOptions({}).contact.enabled, false);
  assert.equal(normalizeOptions({ contact: true }).contact.enabled, true);
  const o = normalizeOptions({ contact: { radius: 0.3, samples: 8 } });
  assert.equal(o.contact.enabled, true); assert.equal(o.contact.radius, 0.3); assert.equal(o.contact.intensity, 1);
  const m = mergeOptions(o, { contact: false });
  assert.equal(m.contact.enabled, false); assert.equal(m.contact.radius, 0.3);
  assert.equal(mergeOptions(m, { contact: { intensity: 2 } }).contact.radius, 0.3);
  assert.throws(() => normalizeOptions({ contact: { samples: 0 } }), /samples/);
});

test('grilla por cantidad: no pasa del tope y las celdas son casi cúbicas', () => {
  const box = { min: [0, 0, 0], max: [8, 3, 6] };
  for (const n of [64, 512, 1536, 3456, 6912]) {
    const r = resolutionForProbeCount(box, n);
    assert.ok(r[0] * r[1] * r[2] <= n, `${r} > ${n}`);
    assert.ok(r[0] * r[1] * r[2] > n * 0.6, `${r} muy lejos de ${n}`);
    const sp = r.map((k, a) => (box.max[a] - box.min[a]) / k);
    assert.ok(Math.max(...sp) / Math.min(...sp) < 1.6, `celdas ${sp}`);
  }
  assert.deepEqual(resolutionForProbeCount({ min: [0, 0, 0], max: [100, 0.1, 100] }, 512).slice(1, 2), [2]);
});

test('presupuesto: proporcional, acotado, con banda muerta y entre min y total', () => {
  assert.equal(adjustProbesPerFrame(512, 4, 4, 4096), 512);          // en el presupuesto
  assert.equal(adjustProbesPerFrame(512, 4.1, 4, 4096), 512);        // banda muerta
  assert.equal(adjustProbesPerFrame(512, 8, 4, 4096), 352);          // a la mitad, pero baja como mucho 30 %
  assert.equal(adjustProbesPerFrame(512, 1, 4, 4096), 640);          // sube como mucho 25 %
  assert.equal(adjustProbesPerFrame(4096, 1, 4, 4096), 4096);        // ya están todas
  assert.equal(adjustProbesPerFrame(32, 50, 4, 4096), 32);           // piso
  assert.equal(adjustProbesPerFrame(512, 3, 4, 4096, { fixedMs: 2 }), 640);
  // converge en una simulación con costo lineal y atraso de 3 cuadros
  let n = 256, hist = [], m = null;
  const costo = (k) => 0.5 + k * 0.004;
  for (let f = 0; f < 400; f++) {
    hist.push(costo(n)); m = ema(m, hist[Math.max(0, hist.length - 4)]);
    if (f % 8 === 7) n = adjustProbesPerFrame(n, m, 4, 8192);
  }
  assert.ok(Math.abs(costo(n) - 4) < 0.5, `terminó en ${n} → ${costo(n)} ms`);
});

const fib = (n) => Array.from({ length: n }, (_, i) => fibonacciDirection(i, n));

/** Los rayos de una sonda en `pos` dentro de una sala-caja [0,L]³ con una caja maciza [a,b]³ adentro. */
function rayosEnCaja(pos, { L = 4, solido = null, n = 256, dirs = fib(n) } = {}) {
  return dirs.map((dir) => {
    let best = Infinity, back = false;
    // las paredes de la sala (de adentro: caras de frente)
    for (let a = 0; a < 3; a++) {
      if (dir[a] > 0) best = Math.min(best, (L - pos[a]) / dir[a]);
      if (dir[a] < 0) best = Math.min(best, -pos[a] / dir[a]);
    }
    if (solido) {
      const [lo, hi] = solido;
      const dentro = pos.every((p, a) => p > lo[a] && p < hi[a]);
      // intersección rayo-caja (slab)
      let t0 = -Infinity, t1 = Infinity;
      for (let a = 0; a < 3; a++) {
        const i0 = (lo[a] - pos[a]) / dir[a], i1 = (hi[a] - pos[a]) / dir[a];
        t0 = Math.max(t0, Math.min(i0, i1)); t1 = Math.min(t1, Math.max(i0, i1));
      }
      if (dentro && t1 < best) { best = t1; back = true; }
      else if (!dentro && t0 > 0 && t0 <= t1 && t0 < best) { best = t0; back = false; }
    }
    return { dir, t: best, back };
  });
}

test('reubicación: una sonda metida en una columna sale de a poco y queda afuera', () => {
  const spacing = [1, 1, 1], base = [2.0, 2, 2];
  const solido = [[1.75, 0, 1.75], [2.15, 4, 2.25]]; // columna fina: el centro de la celda queda adentro
  let off = [0, 0, 0];
  assert.equal(classifyProbe(rayosEnCaja(base, { solido }), spacing), PROBE_INSIDE);
  for (let i = 0; i < 30; i++) {
    const pos = base.map((b, a) => b + off[a]);
    off = relocateProbe(off, rayosEnCaja(pos, { solido }), spacing, { minFrontface: 0.2 });
    assert.ok(offsetAllowed(off, spacing));
  }
  const pos = base.map((b, a) => b + off[a]);
  const afuera = !pos.every((p, a) => p > solido[0][a] && p < solido[1][a]);
  assert.ok(afuera, `quedó en ${pos}`);
  assert.equal(classifyProbe(rayosEnCaja(pos, { solido }), spacing), PROBE_ACTIVE);
  assert.ok(summarizeRays(rayosEnCaja(pos, { solido })).closestFront.t > 0.05);
});

test('reubicación: pegada a una pared se separa; sin nada cerca vuelve al centro; nunca sale del elipsoide', () => {
  const spacing = [1, 1, 1];
  let off = [0, 0, 0];
  const base = [0.05, 2, 2]; // a 5 cm de la pared x = 0
  for (let i = 0; i < 20; i++) off = relocateProbe(off, rayosEnCaja(base.map((b, a) => b + off[a])), spacing, { minFrontface: 0.2 });
  assert.ok(base[0] + off[0] > 0.12, `x = ${base[0] + off[0]}`);
  // lejos de todo, con un corrimiento: vuelve
  let o2 = [0.3, 0, 0];
  for (let i = 0; i < 20; i++) o2 = relocateProbe(o2, rayosEnCaja([2 + o2[0], 2, 2], { L: 4 }), spacing, { minFrontface: 0.2 });
  assert.ok(Math.abs(o2[0]) < 0.02, `quedó en ${o2}`);
  // un paso que se saldría del elipsoide no se hace
  const rays = [{ dir: [1, 0, 0], t: 1, back: true }];
  assert.deepEqual(relocateProbe([0.4, 0, 0], rays, spacing, { minFrontface: 0.2, rate: 1 }), [0.4, 0, 0]);
});

test('clasificación: vacía si no hay superficies en la celda; los rayos sin trazar no cuentan', () => {
  const spacing = [1, 1, 1];
  assert.equal(classifyProbe(rayosEnCaja([5, 5, 5], { L: 10 }), spacing), PROBE_EMPTY);
  assert.equal(classifyProbe(fib(64).map((dir) => ({ dir, t: Infinity })), spacing), PROBE_EMPTY);
  assert.equal(classifyProbe(rayosEnCaja([0.5, 5, 5], { L: 10 }), spacing), PROBE_ACTIVE);
  // una sonda apagada tira solo los fijos (16 de 256 + 240 sin trazar): alcanza para prenderse
  const F = fixedRayCount(256, 16), dirs = Array.from({ length: 256 }, (_, i) => rayDirection(i, 256, F, (d) => d));
  const r = rayosEnCaja([0.5, 5, 5], { L: 10, dirs }).map((x, i) => ({ ...x, skipped: i >= F }));
  assert.equal(classifyProbe(r, spacing), PROBE_ACTIVE);
  assert.equal(classifyProbe(rayosEnCaja([5, 5, 5], { L: 10, dirs }).map((x, i) => ({ ...x, skipped: i >= F })), spacing), PROBE_EMPTY);
});

test('rayos fijos: los primeros no giran y cubren la esfera; el resto gira', () => {
  assert.equal(fixedRayCount(128, 32), 32); assert.equal(fixedRayCount(32, 32), 16);
  const R = randomRotation(seededRandom(3)), rot = (d) => rotate(R, d);
  const F = fixedRayCount(128, 32);
  const fijos = Array.from({ length: F }, (_, i) => rayDirection(i, 128, F, rot));
  const otraVez = Array.from({ length: F }, (_, i) => rayDirection(i, 128, F, (d) => rotate(randomRotation(seededRandom(9)), d)));
  assert.deepEqual(fijos, otraVez);
  for (const a of [0, 1, 2]) { const v = fijos.map((d) => d[a]); assert.ok(Math.max(...v) > 0.6 && Math.min(...v) < -0.6, `eje ${a}`); }
  assert.ok(Math.abs(fijos.reduce((s, d) => s + d[2], 0)) / F < 0.05, 'parejos');
  const girado = rayDirection(F + 3, 128, F, rot);
  assert.ok(Math.abs(Math.hypot(...girado) - 1) < 1e-9);
});

test('contacto: multirrebote, núcleo, término de Alchemy, pesos', () => {
  assert.equal(multiBounceAO(1, 0.5), 1);
  for (const ao of [0.2, 0.5, 0.8]) {
    assert.ok(multiBounceAO(ao, 0.9) >= multiBounceAO(ao, 0.1));
    assert.ok(multiBounceAO(ao, 0) >= ao - 1e-9);
  }
  const s = Array.from({ length: 12 }, (_, k) => contactSample(k, 12, 0.3));
  assert.ok(s.every(([x, y, r]) => Math.abs(Math.hypot(x, y) - r) < 1e-9 && r > 0 && r < 1));
  // una pared perpendicular pegada ocluye; una muestra detrás del plano no
  assert.ok(alchemyTerm([0.1, 0.1, 0], [0, 1, 0], 2, 0.5) > 0);
  assert.equal(alchemyTerm([0.1, -0.1, 0], [0, 1, 0], 2, 0.5), 0);
  assert.equal(alchemyTerm([1, 1, 0], [0, 1, 0], 2, 0.5), 0); // más lejos que el radio
  assert.equal(alchemyAO([0, 0, 0], 0.5), 1);
  assert.ok(alchemyAO([5, 5, 5], 0.5) < 1);
  assert.ok(depthWeight(2, 2) === 1 && depthWeight(2, 3) < 0.01);
  assert.ok(Math.abs(projectedRadius(1, 2, 1, 100) - 25) < 1e-9);
});

test('orden de las sondas: biyección, y cada tanda cubre toda la grilla', () => {
  for (const total of [1, 2, 7, 432, 1445, 6728]) {
    const { order, inverse } = probeOrder(total);
    const vistas = new Set(order);
    assert.equal(vistas.size, total);
    for (let k = 0; k < total; k++) assert.equal(inverse[order[k]], k);
  }
  // una tanda de 1/16 de la grilla cae en todas las dieciseisavas partes
  const total = 6728, n = total / 16 | 0, { order } = probeOrder(total);
  const partes = new Set(Array.from(order.slice(0, n), (p) => Math.floor((p / total) * 16)));
  assert.equal(partes.size, 16);
});
