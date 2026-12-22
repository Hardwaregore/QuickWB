// graph/scene.ts, view.ts, ops.ts: scenes, layouts, projection, view changes and the point under the pointer.
import { graphScene } from '../../../../src/graph/scene.ts';
import { newCurve, newParam, parseLine } from '../../../../src/graph/model.ts';
import { frozenWindow, panGraph, pointAt, formatPoint, rotateGraph, setParams, squareGraph, zoomGraph } from '../../../../src/graph/ops.ts';
import { designSize, layout2D, projector, zoomWindow } from '../../../../src/graph/view.ts';
import { rng, writeFixture } from './lib.mjs';
import { digest, num, nums } from './graphlib.mjs';

const random = rng(99);
const pick = (list) => list[Math.floor(random() * list.length)];
const between = (a, b) => a + random() * (b - a);

const KEYS = ['xMin', 'xMax', 'yMin', 'yMax', 'zMin', 'zMax'];
const D = { xMin: -10, xMax: 10, yMin: -10, yMax: 10, zMin: 0, zMax: 0 };
const graph = (lines, extra = {}) => {
  const curves = [];
  for (const l of lines) {
    const [text, more] = Array.isArray(l) ? l : [l, {}];
    const p = parseLine(text, ['amp']);
    curves.push({ ...newCurve(curves), ...(p.ok ? p.body : { expr: text }), ...more });
  }
  return { w: 420, h: 300, style: { fontSize: 24 }, title: '', xLabel: 'x', yLabel: 'y', curves, points: [], params: [], window: D, yaw: -0.6, pitch: 0.5, ...extra };
};
const P = (x, y, label = '', color = '#e03131') => ({ x, y, label, color });
const par = (name, value) => ({ ...newParam(name), value });

const GRAPHS = [
  graph(['y = x^2']), graph(['sin(x)', 'x/2']), graph([]), graph(['y = x^2'], { window: { ...D, yMin: 0, yMax: 0 } }), graph(['y = a sin(b x)'], { params: [par('a', 3), par('b', 2)], title: 'Sine' }),
  graph(['x^2 + y^2 = 25', 'x = y^2', 'r = 5cos(3t)', '(cos t, 2 sin t)', '1/x']), graph(['(a, 2)', '(3, b)', '(20, 0)'], { params: [par('a', 1)] }), graph([['sin(x)', { label: 'wave', dashed: true }], ['x', { color: 'transparent' }], ['cos(x)', { color: 'ink' }], '((']),
  graph(['x^2'], { points: [P(0, 0, 'O'), P(2, 4), P(99, 3), P(NaN, 1)], window: { xMin: -3, xMax: 3, yMin: 0, yMax: 0, zMin: 0, zMax: 0 } }), graph(['ln x', 'tan x'], { w: 900, h: 700 }), graph(['e^x'], { w: 150, h: 90, title: 'T' }), graph(['1000x'], { w: 40, h: 700, style: { fontSize: 8 } }),
  graph(['z = x y']), graph(['z = sin(x) cos(y)', 'z = x/5', 'x^2+y^2=9', '(1, 2)'], { title: 'S', points: [P(1, 1, 'p')] }), graph(['z = 1/(x y)']), graph(['z = 5']), graph(['z = 0']), graph(['z = sqrt(x)', 'z = ln(y)', 'z = x + amp y'], { params: [par('amp', 2)], window: { xMin: -4, xMax: 4, yMin: -1, yMax: 3, zMin: -2, zMax: 6 } }),
  graph(['z = 0/0 x y']), graph([['x y', { color: 'transparent' }]]), graph(['z = x y'], { window: { ...D, yMin: 0, yMax: 0, zMin: 5, zMax: 5 } }), graph(['z = 1e200 x y']), graph(['z = 1e13 + x y']), graph(['z = floor(x) mod(y,2)'], { yaw: NaN, pitch: 9 }), graph([['z = x', { expr: '' }]]), graph([['x y', { expr: '((' }]]),
  graph(['x'], { window: { xMin: 5, xMax: -5, yMin: NaN, yMax: 3, zMin: 0, zMax: 0 } }), graph(['x'], { window: { xMin: 1e8, xMax: 1e8 + 1e-3, yMin: 0, yMax: 0, zMin: 0, zMax: 0 } }), graph(['a b c d f g h i x']), graph(['x^2'], { params: [par('a', NaN), par('q', 1)] }), graph(['a x'], { params: [par('a', NaN)] }),
  graph(['y = x'], { w: 1e-3, h: 5000 }), graph(['y = x'], { w: 8000, h: 40, style: { fontSize: 96 } }),
];
const PARTS = ['x^2', 'sin(x)', 'a x + b', '1/x', 'x^2 + y^2 = 9', 'x = y^2', 'r = 1 + 3cos(t)', '(3cos t, a sin t)', '(a, b)', 'z = x y', 'z = a sin(x) + cos(y)', 'z = x^2 - y^2', 'e^-x', 'tan(x)'];
for (let i = 0; i < 26; i++) {
  const n = 1 + Math.floor(random() * 3);
  const x = between(-12, 4);
  const y = between(-12, 4);
  GRAPHS.push(graph(Array.from({ length: n }, () => pick(PARTS)), {
    w: Math.round(between(120, 900)), h: Math.round(between(90, 700)), style: { fontSize: pick([16, 24, 24, 36]) }, title: random() < 0.4 ? 'Title' : '', params: [par('a', Math.round(between(-40, 40)) / 10)],
    window: random() < 0.4 ? D : { xMin: x, xMax: x + between(0.5, 30), yMin: random() < 0.4 ? 0 : y, yMax: random() < 0.4 ? 0 : y + between(0.5, 30), zMin: 0, zMax: random() < 0.3 ? 4 : 0 }, yaw: between(-3, 3), pitch: between(-1.5, 1.5), points: random() < 0.5 ? [P(1, 1, 'p')] : [],
  }));
}

const win4 = (w) => nums([w.xMin, w.xMax, w.yMin, w.yMax]);
const win6 = (w) => nums(KEYS.map((k) => w[k]));
const encode = (el) => ({
  w: el.w, h: el.h, f: el.style.fontSize, title: el.title, curves: el.curves.map((c) => [c.kind, c.expr, c.expr2, c.tMin, c.tMax, c.color, c.dashed, c.label]), points: el.points.map((p) => [num(p.x), num(p.y), p.label, p.color]),
  params: el.params.map((p) => [p.name, ...nums([p.value, p.min, p.max, p.step])]), window: win6(el.window), yaw: num(el.yaw), pitch: num(el.pitch),
});

const graphs = GRAPHS.map((el) => {
  const s = graphScene(el);
  const size = designSize(el);
  const out = {
    el: encode(el), size: [size.w, size.h], win: win4(s.mode === '2d' ? s.win : s.box), text: s.paramText, legend: s.legend.map((l) => [l.color, l.dashed, l.text, l.tex]),
    series: s.series.map((x) => ({ color: x.color, dashed: x.dashed, d: digest(x.lines, 10, 6), dot: x.dot && [x.dot.x, x.dot.y] })),
    frozen: win6(frozenWindow(el)), zoom: [], pan: [], square: null, turn: [], hits: [],
  };
  for (const [f, at] of [[1.25, null], [0.8, { x: 200, y: 100 }], [1e9, null], [1e-9, { x: 0, y: 0 }], [NaN, null], [0, null], [1.1, { x: 1e5, y: -4 }]]) out.zoom.push({ f: num(f), at: at && [at.x, at.y], r: win6(zoomGraph(el, f, at ?? undefined).window) });
  for (const [x, y] of [[30, -12], [1e7, 0], [-0.5, 1e12]]) out.pan.push({ d: [x, y], r: panGraph(el, x, y).window ? win6(panGraph(el, x, y).window) : null });
  out.square = squareGraph(el).window ? win6(squareGraph(el).window) : null;
  for (const [x, y] of [[10, 5], [-1000, 400], [0, -900]]) out.turn.push([x, y, rotateGraph(el, x, y).yaw, rotateGraph(el, x, y).pitch]);
  out.set = win6(setParams(el, []).window);
  for (let i = 0; i < 14; i++) {
    const at = { x: between(0, size.w), y: between(0, size.h) };
    const hit = pointAt(el, at, i < 7 ? 12 : 60);
    out.hits.push({ at: [at.x, at.y], reach: i < 7 ? 12 : 60, r: hit && [hit.px, hit.py, hit.color, nums(hit.values), formatPoint(el, hit.values)] });
  }
  out.format = [[1.23456789, -2.5], [1e9, 1e-9], [-1e12, 0.1 + 0.2], [-0, 5, 1 / 3]].map((v) => [nums(v), formatPoint(el, v)]);
  if (s.mode === '2d') {
    const l = layout2D(size, el.title !== '', s.win);
    out.layout = { plot: [l.plot.x, l.plot.y, l.plot.w, l.plot.h], x: l.xTicks, y: l.yTicks, steps: [l.xStep, l.yStep], at: nums([l.px(1.5), l.py(-2.5)]) };
  } else {
    const p = projector(size, el.title !== '', el.yaw, el.pitch);
    out.solid = {
      z: nums([s.box.zMin, s.box.zMax]), n: s.n, project: [[0, 0, 0], [1, -1, 0.75], [-0.3, 0.6, -0.2]].map((v) => [v, Object.values(p(...v))]),
      surfaces: s.surfaces.map((x) => ({ color: x.color, count: x.z.length, some: Array.from({ length: Math.ceil(x.z.length / 41) }, (_, i) => num(x.z[i * 41])) })),
    };
  }
  return out;
});
const zooms = Array.from({ length: 80 }, () => {
  const x = between(-1, 1) * 10 ** between(-6, 9);
  const w = { xMin: x, xMax: x + 10 ** between(-6, 8), yMin: -x, yMax: -x + 10 ** between(-6, 8) };
  const a = [10 ** between(-3, 3), random(), random()];
  return { w: win4(w), a, r: win4(zoomWindow(w, ...a)) };
});
writeFixture('graphscene', { graphs, zooms });
