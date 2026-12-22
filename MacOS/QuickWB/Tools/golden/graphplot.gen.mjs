// solve/plot.ts: ticks, labels, windows, clipping and every kind of curve; and JavaScript's number formats.
import { clipPolyline, curveIsValid, DEFAULT_WINDOW, formatTick, niceTicks, resolveWindow, resolveXRange, sampleCurve } from '../../../../src/solve/plot.ts';
import { rng, writeFixture } from './lib.mjs';
import { digest, num, nums } from './graphlib.mjs';

const random = rng(77);
const pick = (list) => list[Math.floor(random() * list.length)];
const signed = (lo, hi) => (random() < 0.5 ? -1 : 1) * 10 ** (lo + random() * (hi - lo));

// ---------------------------------------------------------------- numbers
const values = [0, -0, 0.5, 1.5, 2.5, 1.25, 1.35, 1.005, 0.125, 0.375, 1e21, 1e-7, 123456789, 0.000001, 5e-324, 1.7976931348623157e308, 999999.5, 99.95, 0.05, 1e6, 123.456, 1e20, 4.35, 8.345, 2 ** 53, 0.1 + 0.2, -1.5, -2.5, 1e-6, 1.5e-7, 1.5e21, 9.995, 0.00001];
for (let i = 0; i < 260; i++) values.push(random() < 0.3 ? Math.round(signed(0, 6)) / pick([2, 4, 8, 16, 32]) : signed(-12, 14));
const numbers = values.map((v) => {
  const d = Math.floor(random() * 13);
  const p = 1 + Math.floor(random() * 14);
  return [num(v), String(v), d, v.toFixed(d), p, num(Number(v.toPrecision(p))), v.toExponential(p - 1), num(Math.round(v))];
});

// ---------------------------------------------------------------- ticks
const ranges = [[0, 10, 11], [0, 10, 6], [0, 10, 3], [0, 10, 2], [0, 4, 4], [0.001, 0.0093, 1], [4.2, 5.9, 1], [0, 1, 6], [-0.3, 0.3, 6], [1.1, 1.7, 6], [-7e9, -3e9, 6], [1e-12, 3e-12, 5], [-1e300, 1e300, 5], [999.5, 1000.5, 3], [5, 5, 6], [5, 1, 6], [0, NaN, 6], [-Infinity, 0, 6],
  [-1.7e308, 1.7e308, 6], [1e15, 1e15 + 1, 6], [0, 1, NaN], [0, 1, 0], [0, 1, 1e9], [0, 1000, 1], [0, 1e-300, 3], [0, 1e-308, 3], [1e14, 1e14 + 3, 6], [0, 5e307, 3]];
for (let i = 0; i < 260; i++) {
  const a = random() < 0.2 ? 0 : signed(-9, 9);
  const w = random() < 0.3 ? pick([1, 2, 5, 10, 20, 0.1, 0.001, 1000, 1e6]) : 10 ** (-9 + random() * 18);
  ranges.push([a, a + w, pick([1, 2, 3, 4, 5, 6, 8, 10, 12, 25])]);
}
const ticks = ranges.map(([a, b, t]) => {
  const list = niceTicks(a, b, t);
  return { r: nums([a, b, t]), t: nums(list), l: list.map((v) => formatTick(v, list.length > 1 ? list[1] - list[0] : b - a)) };
});
const labels = [];
for (let i = 0; i < 400; i++) {
  const v = random() < 0.1 ? pick([0, -0, NaN, Infinity, -Infinity, 1e6, 999999.9999, 1e-4, 9.99999e-5, 1234567.5]) : signed(-15, 15);
  const s = random() < 0.1 ? pick([0, -1, NaN, Infinity, 1e-20]) : Math.abs(v) * 10 ** (random() * 6 - 5) || 0.1;
  labels.push([num(v), num(s), formatTick(v, s)]);
}
const xRanges = [[-2, 5], [0, 1e-6], [-5e11, 5e11], [5, 5], [5, -5], [NaN, 5], [0, Infinity], [-1e12, 1e12], [0, 1e-10], [1e9, 1e9 + 0.01], [1e9, 1e9 + 1.01]].map(([a, b]) => {
  const r = resolveXRange({ xMin: a, xMax: b });
  return [num(a), num(b), r.xMin, r.xMax];
});

// ---------------------------------------------------------------- clipping
const WIN = DEFAULT_WINDOW;
const clips = [
  [[-5, -5], [0, 3], [5, 5]], [[-10, -10], [10, 10]], [[-20, 0], [20, 0]], [[0, 0], [0, 20], [5, 20], [5, 0]], [[0, 0], [30, 0], [0, 30], [0, 5]], [[-15, 0], [0, 15]], [[-30, 20], [30, 20]], [[11, 0], [11, 5], [50, 50]], [[0, 20], [20, 0]],
  [[0, 0], [1, 1], [NaN, 2], [3, 3], [4, 4], [5, Infinity], [6, 6]], [], [[1, 1]], [[1, 1], [1, 1], [1, 1]], [[1, 1], [1, 1], [2, 2]], [[0, 0], [1e-9, 1e200], [2e-9, -1e200], [5, 5]], [[0, -1e308], [0, 1e308]],
];
for (let i = 0; i < 60; i++) clips.push(Array.from({ length: 2 + Math.floor(random() * 12) }, () => (random() < 0.05 ? [NaN, 1] : [Math.round(random() * 400 - 200) / 8, Math.round(random() * 400 - 200) / 8])));
const clipped = clips.map((line) => ({ p: nums(line.flat()), r: clipPolyline(line.map(([x, y]) => ({ x, y })), WIN).map((l) => nums(l.flatMap((p) => [p.x, p.y]))) }));

// ---------------------------------------------------------------- curves
const curve = (kind, expr, extra = {}) => ({ kind, expr, expr2: '', tMin: 0, tMax: 0, label: '', color: 'ink', dashed: false, ...extra });
const wins = {
  d: WIN, s: { xMin: -9.973, xMax: 10.31, yMin: -10, yMax: 10 }, z: { xMin: -1, xMax: 3, yMin: -1e6, yMax: 1e6 }, w: { xMin: -3.3, xMax: 21.7, yMin: -2, yMax: 6 }, q: { xMin: 0, xMax: 8, yMin: -2, yMax: 6 }, n: { xMin: 99, xMax: 100.5, yMin: -1, yMax: 1 },
  far: { xMin: 1e6, xMax: 1e6 + 10, yMin: -2, yMax: 2 }, tiny: { xMin: -1e-6, xMax: 1e-6, yMin: -1e-12, yMax: 1e-12 }, huge: { xMin: -1e9, xMax: 1e9, yMin: -1e9, yMax: 1e9 },
};
const FUNCTIONS = ['x^2', 'x/2', 'tan(x)', '1/x', '1/x^2', 'floor(x)', 'sign(x)', '1000x', 'x^9', 'e^(5x)', '100sin(x)', 'cbrt(x)', 'abs(x) - 5', '10atan(1000x)/1.6', 'sqrt(x)', 'sqrt(9.1 - x^2)', 'ln(x)', 'y = x^2 - 4', 'f(x) = x² − 4', 'h(t) = t^2 - 4', 'v(t) = 3t + 2', '5',
  'x^2 + 50', 'sqrt(-1 - x^2)', 'sin(50x)', 'tan(100x)', 'sin(1/x)', 'floor(100x)', 'mod(x, 0.01)', 'tan(1/x)', 'x^x^x', '1/sin(100x)', 'sqrt(sin(40x))', 'sin(80x)', 'x^3 - 2x^2 + sin(3x)/x', 'x!', 'sec x', 'csc x', 'round(x)', 'mod(x,3)', 'asin(x)', 'acosh x', 'x sin x', 'e^-x^2', '|x|', 'min(x,2)', 'x^2 + y^2 = 25', 'x = 3', '1/(x-1)(x+2)',
  'ln|x|', 'x^(1/3)', 'root(x,3)', 'atanh(x/5)', 'exp(1/x)', '(x^2-1)/(x-1)', 'sin(x)/x', '5sin(x)+sin(20x)', 'log2 x', 'a x^2 + b', 'a sin(b x)', '10^400', '1e300x', 'foo(x)', '', 'x +'];
const curves = [];
const add = (c, w = 'd', scope) => curves.push({ c, w, scope });
for (const f of FUNCTIONS) add(curve('function', f), 'd', /[ab]/.test(f) ? { a: 0.5, b: 2 } : undefined);
for (const f of ['1/x', 'tan(x)', 'sqrt(x)', 'floor(x)', 'x^2', 'sin(x)', 'ln(x)', 'x^3']) for (const w of ['s', 'z', 'w', 'q', 'far', 'tiny', 'huge']) add(curve('function', f), w);
for (const f of ['y^2', 'x = y^2', '3', '7', '1/y', 'sin(3y)', 'x^2 + y^2 = 25', 'floor(y)', 'x(y) = tan(y)', 'x + 1', 'sqrt(y)']) add(curve('function_of_y', f));
for (const [a, b, t0, t1] of [['5cos(t)', '5sin(t)', 0, 0], ['5cos(t)', '5sin(t)', 0, Math.PI], ['5cos(t)', '5sin(t)', Math.PI, 0], ['x = 2cos(θ)', 'y(t) = 3 sin θ', 0, 0], ['15cos(t)', '5sin(t)', 0, 0], ['1/cos(t)', 'tan(t)', 0, 0], ['t', 't^2', -3, 3], ['cos(3t)', 'sin(5t)', 0, 7],
  ['5cos(3t)cos(t)', '5cos(3t)sin(t)', 0, 0], ['1', '2', 0, 1], ['cos t', '', 0, 1], ['cos(x)', 'sin(t)', 0, 1], ['floor(t)', 't/2', -8, 8], ['a t', 'b t', -9, 9], ['16sin(t)^3/2', '(13cos t - 5cos(2t) - 2cos(3t) - cos(4t))/2', 0, 0]]) add(curve('parametric', a, { expr2: b, tMin: t0, tMax: t1 }), 'd', { a: 0.5, b: 2 });
add(curve('parametric', '100cos(t)', { expr2: '100sin(t)' }), 'n');
for (const [e, t0, t1] of [['5cos(3t)', 0, 0], ['r = 5cos(3θ)', 0, 0], ['1/t', -4, 4], ['1 + 2cos(5t)', 0, 0], ['t/3', 0, 25], ['2', 0, 1], ['r(t) = 4 sin(2t)', 0, 0], ['x', 0, 1], ['1/cos t', 0, 0], ['sqrt(9cos(2t))', 0, 0], ['a+cos t', 0, 0]]) add(curve('polar', e, { tMin: t0, tMax: t1 }), 'd', { a: 0.5 });
for (const [e, w] of [['x^2 + y^2 = 25'], ['x^2 + y^2 - 25'], ['x² = 25 − y²'], ['(x - 4)^2 + (y - 2)^2 = 4', 'q'], ['x^2 + y^2 = 144'], ['x*y = 1'], ['y = 1/x'], ['1/x = y'], ['y - 1/x = 0'], ['2y = 2/x'], ['y^2 = 1/x'], ['x + 0*x*y = tan(y)'], ['y - floor(x) = 0'], ['x^2 - y^2 = 0'],
  ['(x^2 + y^2 - 4)(x^2 + y^2 - 49) = 0'], ['sqrt(x) + x^2 + y^2 = 25 + sqrt(x)'], ['x^2 + y^2 = -1'], ['1 = 0'], ['x^2 + y^2 = 1000'], ['x = 3'], ['x + y'], ['x^2/9 + y^2/4 = 1'], ['sin(x) + cos(y) = 0.5'], ['(x^2 + y^2)^2 = 50(x^2 - y^2)'], ['x^2 + 1e12y^2 = 5e-13', 'tiny'], ['x^2 + y^2 = 25e16', 'huge'],
  ['x = y = 2'], ['y <= x'], ['a x^2 + b y^2 = 9'], ['sin(x y) = 0.3'], ['tan(x) = y^2'], ['x^3 + y^3 = 6 x y'], ['1/(x - y) = 0'], ['1/(x-y) = 1'], ['y^2 = x^3 - 4x + 1'], ['cos(x^2) = sin(y^2)'], ['max(|x|,|y|) = 4.1'], ['mod(x,2) = y/5'], ['(1/x)(1/y)=0.3'], ['e^y = x'], ['y^2=sin(x)/x']]) add(curve('implicit', e), w ?? 'd', { a: 0.5, b: 2 });
add(curve('surface', 'x y'));

const sampled = curves.map(({ c, w, scope }) => {
  const g = (xMin, xMax) => ({ title: '', xMin, xMax, yMin: 0, yMax: 0, xLabel: '', yLabel: '', curves: [c], points: [] });
  const fit = resolveWindow(g(wins[w].xMin, wins[w].xMax), scope);
  return {
    k: c.kind, e: c.expr, e2: c.expr2, t: [c.tMin, c.tMax], w: nums([wins[w].xMin, wins[w].xMax, wins[w].yMin, wins[w].yMax]), scope: scope ?? {},
    ok: curveIsValid(c, scope), d: digest(sampleCurve(c, wins[w], scope)), fit: nums([fit.xMin, fit.xMax, fit.yMin, fit.yMax]),
  };
});

const P = (x, y) => ({ x, y, label: '', color: 'red' });
const G = (cs, extra) => ({ title: '', xMin: -10, xMax: 10, yMin: 0, yMax: 0, xLabel: 'x', yLabel: 'y', curves: cs, points: [], ...extra });
const windows = [
  G([curve('function', 'x^2')], { xMin: 0, xMax: 4, yMin: -1, yMax: 20 }), G([], { xMin: 3, xMax: 3, yMin: -1, yMax: 1 }), G([curve('function', 'x^2')], { xMin: -3, xMax: 3, points: [P(0, -50), P(99, 999), P(1, NaN)] }), G([], { points: [P(1, 2), P(2, 6)] }), G([], { points: [P(0, -7)] }), G([]),
  G([curve('function', 'x'), curve('function', '1/(x-1)'), curve('implicit', 'x^2+y^2=400')], { yMin: 5, yMax: -5 }), G([curve('parametric', 't', { expr2: 't', tMin: -100, tMax: 100 })], { xMin: 0, xMax: 4 }), G([curve('function', '0')]), G([curve('function', 'x')], { xMin: NaN, xMax: NaN, yMin: NaN, yMax: NaN }),
  ...[-10, -9.99, -9.9731, -3.3].map((xMin) => G([curve('function', '1/(x - 1)')], { xMin })),
].map((g) => {
  const r = resolveWindow(g);
  return { x: nums([g.xMin, g.xMax, g.yMin, g.yMax]), c: g.curves.map((c) => [c.kind, c.expr, c.expr2, c.tMin, c.tMax]), p: g.points.map((p) => nums([p.x, p.y])), r: nums([r.xMin, r.xMax, r.yMin, r.yMax]) };
});

writeFixture('graphplot', { numbers, ticks, labels, xRanges, clipped, sampled, windows });
