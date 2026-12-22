// core/geometry.ts, camera.ts and corners.ts.
import { rng, writeFixture } from './lib.mjs';
import { Calls, SCALES, makers } from './geometry-lib.mjs';
import * as G from '../../../../src/core/geometry.ts';
import * as C from '../../../../src/core/camera.ts';
import * as K from '../../../../src/core/corners.ts';

const rand = rng(1);
const m = makers(rand);
const calls = new Calls();
const run = (mod, f, ...args) => calls.add(f, args, mod[f](...args));

for (const s of [...SCALES, 1e-150]) {
  calls.scale = s;
  for (let i = 0; i < 12; i++) {
    const [a, b, c, d] = [0, 1, 2, 3].map(() => m.point(s));
    const [r, q] = [m.rect(s), m.rect(s)];
    const poly = Array.from({ length: 3 + (i % 5) }, () => m.point(s));
    run(G, 'rectFromPoints', a, b);
    run(G, 'boundsOfPoints', poly);
    run(G, 'boundsOfFlat', G.pointsToFlat(poly));
    run(G, 'unionRects', r, q);
    run(G, 'expandRect', r, m.num(-60, 60) * s);
    run(G, 'rectsIntersect', r, q);
    run(G, 'rectContainsRect', r, G.expandRect(r, m.num(-40, 3) * s));
    run(G, 'rectContainsPoint', r, a);
    run(G, 'rectCenter', r);
    run(G, 'rotatePoint', a, b, m.angle());
    run(G, 'distance', a, b);
    run(G, 'distanceToSegment', a, b, c);
    run(G, 'segmentsIntersect', a, b, c, d);
    run(G, 'segmentIntersectsRect', a, b, r);
    run(G, 'pointInPolygon', a, poly);
    const [rx, ry] = [m.num(1, 90) * s, m.num(1, 90) * s];
    run(G, 'ellipseLevel', a, rx, ry);
    run(G, 'distanceToEllipse', a, rx, ry);
    run(G, 'segmentEllipseDistance', a, b, rx, ry, i % 2 === 0);
    run(G, 'curveThroughPoint', a, b, c, rand());
    run(G, 'curveControlPoint', a, b, c);
    const stroke = Array.from({ length: 30 }, (_, k) => ({ x: (k * 3 + rand()) * s, y: (20 * Math.sin(k / 4) + rand()) * s }));
    if (i < 3) run(G, 'simplifyPoints', stroke, m.num(0.1, 4) * s);
    run(C, 'fitRect', r, { w: m.num(10, 2000), h: m.num(10, 2000) }, m.num(-5, 80), i % 2 ? { maxZoom: m.num(0.1, 3) } : {});
    const cam = { x: a.x, y: a.y, z: m.num(0.1, 3) / s };
    if (s > 1e-100) {
      run(C, 'worldToScreen', cam, b);
      run(C, 'screenToWorld', cam, m.point(1, 900));
      run(C, 'worldRectToScreen', cam, r);
      run(C, 'visibleWorldRect', cam, { w: 1200, h: 800 });
      run(C, 'panBy', cam, m.num(-50, 50), m.num(-50, 50));
      run(C, 'zoomAt', cam, m.point(1, 900), cam.z * m.num(0.1, 10));
    }
    const style = m.style(s, i % 3 ? { cornerRadius: m.num(-0.1, 0.7) } : {});
    for (const type of ['rect', 'note', 'diamond']) {
      const el = { type, w: r.w, h: r.h, style };
      if (type !== 'diamond') run(K, 'boxCornerRadius', type, r.w, r.h, style);
      run(K, 'cornerShare', el);
      run(K, 'labelInset', el);
    }
    run(K, 'diamondFillets', r.w, r.h, m.num(-0.1, 0.6));
  }
}
// Edges of the rules.
calls.scale = 1;
const o = { x: 0, y: 0 };
const box = { x: 0, y: 0, w: 10, h: 10 };
run(G, 'boundsOfPoints', []);
run(G, 'boundsOfPoints', [{ x: NaN, y: 1 }, { x: 2, y: 3 }]);
run(G, 'boundsOfFlat', []);
run(G, 'boundsOfFlat', [1]);
run(G, 'boundsOfFlat', [1, 2, 3]);
run(G, 'expandRect', box, -5);
run(G, 'expandRect', box, -6);
run(G, 'expandRect', { x: 0, y: 0, w: 2, h: 40 }, -5);
run(G, 'expandRect', box, NaN);
run(G, 'rectsIntersect', box, { x: 10, y: 10, w: 0, h: 0 });
run(G, 'rectContainsRect', box, box);
run(G, 'rectContainsPoint', box, { x: 10, y: 0 });
run(G, 'distanceToSegment', { x: 3, y: 4 }, o, o);
run(G, 'distanceToSegment', { x: 3, y: 4 }, o, { x: 1e200, y: 1e200 });
for (const [a, b, c, d] of [
  [[0, 0], [10, 0], [5, 0], [15, 0]], [[0, 0], [10, 0], [11, 0], [15, 0]], [[0, 0], [10, 0], [10, 0], [10, 5]], [[0, 0], [10, 10], [0, 10], [10, 0]],
  [[0, 0], [0, 0], [0, 0], [0, 0]], [[1, 1], [1, 1], [0, 0], [2, 2]], [[0, 0], [10, 0], [0, 1], [10, 1]],
]) run(G, 'segmentsIntersect', ...[a, b, c, d].map(([x, y]) => ({ x, y })));
for (const [a, b] of [[[-5, -5], [-1, 20]], [[-5, 5], [15, 5]], [[2, 2], [3, 3]], [[-5, 0], [0, -5]], [[-5, 5], [5, 20]], [[-1, 0], [11, 0]], [[-3, 8], [3, 14]]])
  run(G, 'segmentIntersectsRect', { x: a[0], y: a[1] }, { x: b[0], y: b[1] }, box);
run(G, 'pointInPolygon', o, []);
for (const p of [[0, 0], [5, 0], [0, 2], [10, 0], [0, -4], [12, 0], [3, 4], [1e-12, 0], [0, 1e-12], [9.375, 0]]) {
  const q = { x: p[0], y: p[1] };
  run(G, 'distanceToEllipse', q, 10, 4);
  run(G, 'distanceToEllipse', q, 4, 10);
  run(G, 'distanceToEllipse', q, 5, 5);
}
for (const filled of [true, false]) {
  run(G, 'segmentEllipseDistance', { x: -1, y: 0 }, { x: 1, y: 0 }, 10, 4, filled);
  run(G, 'segmentEllipseDistance', { x: -20, y: 0 }, { x: 20, y: 0 }, 10, 4, filled);
  run(G, 'segmentEllipseDistance', { x: -20, y: 9 }, { x: 20, y: 7 }, 10, 4, filled);
  run(G, 'segmentEllipseDistance', { x: 3, y: 3 }, { x: 3, y: 3 }, 10, 4, filled);
}
run(G, 'simplifyPoints', [], 1);
run(G, 'simplifyPoints', [o, { x: 1, y: 1 }], 1);
run(G, 'simplifyPoints', [o, { x: 1, y: 0 }, { x: 2, y: 0 }], 0);
run(G, 'simplifyPoints', [o, { x: 1, y: 0 }, { x: 2, y: 0 }], NaN);
run(G, 'simplifyPoints', [o, { x: 1, y: 0 }, { x: 2, y: 0 }, { x: 2, y: 5 }, o], 0.5);
for (const a of [0, Math.PI, -Math.PI, 3 * Math.PI, -3 * Math.PI, 7, -7, 1e9, NaN, Infinity, 0.5]) {
  run(G, 'normalizeAngle', a);
  run(G, 'snapAngle', a, Math.PI / 12);
}
for (const a of [0.5, 1.5, 2.5, -0.5, -1.5, 0.49999999999999994, 7]) run(G, 'snapAngle', a, 1);
run(G, 'snapAngle', 3, 0);
run(G, 'snapAngle', 3, NaN);
run(G, 'flatToPoints', [1, 2, 3, 4, 5]);
run(G, 'pointsToFlat', [{ x: 1, y: 2 }, { x: 3, y: 4 }]);

for (const z of [0, -1, NaN, Infinity, 1e-13, 1e13, 1, 0.5]) run(C, 'clampZoom', z);
run(C, 'panBy', { x: 1, y: 2, z: 4 }, NaN, 8);
run(C, 'panBy', { x: 1, y: 2, z: 4 }, 8, Infinity);
run(C, 'zoomAt', { x: 1, y: 2, z: 4 }, { x: NaN, y: 0 }, 9);
run(C, 'zoomAt', { x: 1, y: 2, z: 4 }, o, 0);
for (const r of [{ x: 5, y: 6, w: 0, h: 0 }, { x: 5, y: 6, w: 10, h: 0 }, { x: 5, y: 6, w: 0, h: 10 }, { x: 5, y: 6, w: NaN, h: Infinity }, { x: 0, y: 0, w: 1e-20, h: 1e-20 }, { x: 0, y: 0, w: 1e20, h: 1 }])
  for (const opts of [{}, { fallbackZoom: 3 }, { fallbackZoom: -3 }, { maxZoom: 2 }, { maxZoom: 0 }, { maxZoom: 1e14, fallbackZoom: 1e14 }])
    for (const pad of [0, 40, 5000, NaN]) run(C, 'fitRect', r, { w: 800, h: 600 }, pad, opts);
for (let e = -12; e <= 12; e += 0.7) for (const d of [1, -1]) run(C, 'stepZoom', 10 ** e, d);
for (const z of [1, 0.8, 1.25, 0.9, 1.1, 0.99999999, 1.0000001, 0, NaN, 1e12, 1e-12, Math.pow(1.25, 7), Math.pow(1.25, -7)]) for (const d of [1, -1]) run(C, 'stepZoom', z, d);
for (const z of [
  1, 0.25, 12.5, 0.005, 0.0149, 0.015, 0.01, 0.0099, 0.00995, 0.001, 4e-5, 1.5e-9, 1e-12, 1e-7, 1.04e-7, 1.06e-7, 0.0000125, 9.99, 9999.99, 9999.994, 9999.995, 9999.996, 10000, 32000, 1e6, 1.25e4, 1.25e5, 1.35e4,
  9.95e6, 9.94e6, 9.96e6, 1e7, 1.234e8, 1e10, 9.96e9, 1e12, 9.9e12, 1e13, 1.25e13, 1e15, 0, -1, NaN, Infinity, 1.5, 15.004, 10.005, 123.456,
]) run(C, 'formatZoom', z);
for (let i = 0; i < 80; i++) run(C, 'formatZoom', 10 ** m.num(-12, 13));

for (const v of [0, 0.2, 0.5, 0.7, -1, NaN, Infinity]) run(K, 'cornerRadiusValue', v);
for (const type of ['rect', 'note', 'diamond', 'ellipse', 'text']) run(K, 'takesCornerRadius', type);
for (const type of ['rect', 'note', 'diamond']) {
  run(K, 'defaultCornerShare', type);
  for (const [w, h] of [[0, 0], [10, 0], [NaN, 5], [100, 1]]) for (const over of [{}, { cornerRadius: 0.5 }, { strokeWidth: 0 }]) {
    const el = { type, w, h, style: { ...m.style(1), ...over } };
    run(K, 'cornerShare', el);
    run(K, 'labelInset', el);
  }
}
for (const [w, h, s] of [[10, 20, 0], [0, 20, 0.5], [10, 0, 0.5], [10, 20, 0.5], [10, 20, NaN], [Infinity, 5, 0.5], [1e-200, 1e-200, 0.3]]) run(K, 'diamondFillets', w, h, s);

writeFixture('geometry', calls.list);
