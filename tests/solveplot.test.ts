import { describe, expect, it } from 'vitest';
import type { Point } from '../src/core/types';
import {
  clipPolyline,
  curveIsValid,
  DEFAULT_WINDOW,
  formatTick,
  niceTicks,
  resolveWindow,
  resolveXRange,
  sampleCurve,
  type PlotWindow,
} from '../src/solve/plot';
import type { CurveKind, SolveCurve, SolveGraph, SolvePoint } from '../src/solve/types';

const P = (x: number, y: number): Point => ({ x, y });
const WIN = DEFAULT_WINDOW;

function curve(kind: CurveKind, expr: string, extra: Partial<SolveCurve> = {}): SolveCurve {
  return { kind, expr, expr2: '', tMin: 0, tMax: 0, label: '', color: 'ink', dashed: false, ...extra };
}

function graph(curves: SolveCurve[], extra: Partial<SolveGraph> = {}): SolveGraph {
  return { title: '', xMin: -10, xMax: 10, yMin: 0, yMax: 0, xLabel: 'x', yLabel: 'y', curves, points: [], ...extra };
}

const mark = (x: number, y: number): SolvePoint => ({ x, y, label: '', color: 'red' });

function expectInside(polylines: Point[][], win: PlotWindow): void {
  for (const line of polylines) {
    expect(line.length).toBeGreaterThanOrEqual(2);
    for (const p of line) {
      expect(p.x).toBeGreaterThanOrEqual(win.xMin);
      expect(p.x).toBeLessThanOrEqual(win.xMax);
      expect(p.y).toBeGreaterThanOrEqual(win.yMin);
      expect(p.y).toBeLessThanOrEqual(win.yMax);
    }
  }
}

/** Points that were sampled, not produced by clipping (those sit on the window border). */
function interior(line: Point[]): Point[] {
  return line.slice(1, -1);
}

const xsOf = (line: Point[]): number[] => line.map((p) => p.x);
const ysOf = (line: Point[]): number[] => line.map((p) => p.y);
const isAscending = (values: number[]): boolean => values.every((v, i) => i === 0 || v >= values[i - 1]);
const isDescending = (values: number[]): boolean => values.every((v, i) => i === 0 || v <= values[i - 1]);
const byFirstX = (a: Point[], b: Point[]): number => a[0].x - b[0].x;

describe('niceTicks', () => {
  it('picks the step whose tick count is closest to the target, the coarser one on a tie', () => {
    expect(niceTicks(0, 10, 11)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    expect(niceTicks(0, 10, 6)).toEqual([0, 2, 4, 6, 8, 10]);
    expect(niceTicks(0, 10, 3)).toEqual([0, 5, 10]);
    expect(niceTicks(0, 10, 2)).toEqual([0, 10]);
    // Steps of 1 give 5 ticks, steps of 2 give 3: equally far from 4.
    expect(niceTicks(0, 4, 4)).toEqual([0, 2, 4]);
    // A range holding a single nice number still gets its tick.
    expect(niceTicks(0.001, 0.0093, 1)).toEqual([0.005]);
    expect(niceTicks(4.2, 5.9, 1)).toEqual([5]);
  });

  it('uses steps of 1, 2 or 5 times a power of ten', () => {
    expect(niceTicks(0, 1)).toEqual([0, 0.2, 0.4, 0.6, 0.8, 1]);
    expect(niceTicks(-10, 10)).toEqual([-10, -5, 0, 5, 10]);
    expect(niceTicks(0, 100, 5)).toEqual([0, 20, 40, 60, 80, 100]);
    expect(niceTicks(-3, 7)).toEqual([-2, 0, 2, 4, 6]);
    expect(niceTicks(0, 12)).toEqual([0, 2, 4, 6, 8, 10, 12]);
  });

  it('is free of float noise', () => {
    expect(niceTicks(-0.3, 0.3)).toEqual([-0.3, -0.2, -0.1, 0, 0.1, 0.2, 0.3]);
    expect(niceTicks(0, 0.7, 8)).toEqual([0, 0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7]);
    expect(niceTicks(1.1, 1.7)).toEqual([1.1, 1.2, 1.3, 1.4, 1.5, 1.6, 1.7]);
    expect(niceTicks(0.1, 0.9, 3)).toEqual([0.2, 0.4, 0.6, 0.8]);
    // No negative zero either (it would print as "-0").
    expect(niceTicks(-1, 1).some((t) => Object.is(t, -0))).toBe(false);
  });

  it('handles negative, tiny and huge ranges', () => {
    expect(niceTicks(-7e9, -3e9)).toEqual([-7e9, -6e9, -5e9, -4e9, -3e9]);
    expect(niceTicks(-3e9, 7e9)).toEqual([-2e9, 0, 2e9, 4e9, 6e9]);
    expect(niceTicks(1e-12, 3e-12, 5)).toEqual([1e-12, 1.5e-12, 2e-12, 2.5e-12, 3e-12]);
    expect(niceTicks(0, 2.5e-7, 5)).toEqual([0, 5e-8, 1e-7, 1.5e-7, 2e-7, 2.5e-7]);
    expect(niceTicks(-1e300, 1e300, 5)).toEqual([-1e300, -5e299, 0, 5e299, 1e300]);
    expect(niceTicks(999.5, 1000.5, 3)).toEqual([999.5, 1000, 1000.5]);
  });

  it('stays inside the range, ascending, with a bounded count', () => {
    const ranges: Array<[number, number]> = [[0, 1], [-1.37, 2.91], [3.3, 3.4], [-1234, 5678], [0.001, 0.0093], [-88, -87.2], [1e6, 1.7e6]];
    for (const [min, max] of ranges) {
      for (const target of [1, 2, 3, 6, 10, 25]) {
        const ticks = niceTicks(min, max, target);
        const eps = (max - min) * 1e-9;
        expect(ticks.length, `${min}..${max} / ${target}`).toBeGreaterThanOrEqual(1);
        expect(ticks.length, `${min}..${max} / ${target}`).toBeLessThanOrEqual(2 * target + 2);
        expect(isAscending(ticks)).toBe(true);
        expect(new Set(ticks).size).toBe(ticks.length);
        expect(ticks[0]).toBeGreaterThanOrEqual(min - eps);
        expect(ticks[ticks.length - 1]).toBeLessThanOrEqual(max + eps);
      }
    }
  });

  it('gives nothing for a degenerate range', () => {
    expect(niceTicks(5, 5)).toEqual([]);
    expect(niceTicks(5, 1)).toEqual([]);
    expect(niceTicks(0, NaN)).toEqual([]);
    expect(niceTicks(-Infinity, 0)).toEqual([]);
    expect(niceTicks(0, Infinity)).toEqual([]);
    expect(niceTicks(-1.7e308, 1.7e308)).toEqual([]);
    // Too narrow for doubles to tell ticks apart.
    expect(niceTicks(1e15, 1e15 + 1)).toEqual([]);
    // A nonsense target falls back instead of looping or throwing.
    expect(niceTicks(0, 1, NaN)).toEqual([0, 0.2, 0.4, 0.6, 0.8, 1]);
    expect(niceTicks(0, 1, 0).length).toBeGreaterThan(0);
    expect(niceTicks(0, 1, 1e9).length).toBeLessThanOrEqual(102);
  });
});

describe('formatTick', () => {
  it('uses the decimals the step needs and a real minus sign', () => {
    expect(formatTick(0.3, 0.1)).toBe('0.3');
    expect(formatTick(0.30000000000000004, 0.1)).toBe('0.3');
    expect(formatTick(-2, 1)).toBe('−2');
    expect(formatTick(-0.25, 0.05)).toBe('−0.25');
    expect(formatTick(1.5, 0.5)).toBe('1.5');
    expect(formatTick(1, 0.5)).toBe('1');
    expect(formatTick(1200, 200)).toBe('1200');
    expect(formatTick(0.0001, 0.0001)).toBe('0.0001');
    expect(formatTick(999999, 1)).toBe('999999');
  });

  it('prints anything that rounds to zero as "0"', () => {
    expect(formatTick(0, 1)).toBe('0');
    expect(formatTick(-0, 0.1)).toBe('0');
    expect(formatTick(1e-17, 0.1)).toBe('0');
    expect(formatTick(-2.7e-17, 0.5)).toBe('0');
  });

  it('switches to scientific notation outside 1e-4 .. 1e6', () => {
    expect(formatTick(1500000, 500000)).toBe('1.5e6');
    expect(formatTick(-2e6, 1e6)).toBe('−2e6');
    expect(formatTick(1e6, 2e5)).toBe('1e6');
    expect(formatTick(1.2e9, 2e8)).toBe('1.2e9');
    expect(formatTick(5e-5, 1e-5)).toBe('5e−5');
    expect(formatTick(-2.5e-7, 5e-8)).toBe('−2.5e−7');
    expect(formatTick(1e300, 5e299)).toBe('1e300');
  });

  it('labels every tick of an axis distinctly', () => {
    for (const [min, max] of [[-10, 10], [0, 1], [-0.004, 0.004], [2e6, 9e6], [1e-7, 9e-7], [-1234, 5678]]) {
      const ticks = niceTicks(min, max);
      const labels = ticks.map((t) => formatTick(t, ticks[1] - ticks[0]));
      expect(new Set(labels).size, labels.join(' ')).toBe(ticks.length);
    }
  });

  it('copes without a usable step or value', () => {
    expect(formatTick(1.5, 0)).toBe('1.5');
    expect(formatTick(-1 / 3, NaN)).toBe('−0.333333');
    expect(formatTick(2e7, -1)).toBe('2e7');
    expect(formatTick(NaN, 1)).toBe('');
    expect(formatTick(-Infinity, 1)).toBe('−∞');
  });
});

describe('resolveXRange', () => {
  it('keeps a sane range', () => {
    expect(resolveXRange({ xMin: -2, xMax: 5 })).toEqual({ xMin: -2, xMax: 5 });
    expect(resolveXRange({ xMin: 0, xMax: 1e-6 })).toEqual({ xMin: 0, xMax: 1e-6 });
    expect(resolveXRange({ xMin: -5e11, xMax: 5e11 })).toEqual({ xMin: -5e11, xMax: 5e11 });
  });

  it('falls back to the default for anything else', () => {
    const fallback = { xMin: -10, xMax: 10 };
    expect(resolveXRange({ xMin: 5, xMax: 5 })).toEqual(fallback);
    expect(resolveXRange({ xMin: 5, xMax: -5 })).toEqual(fallback);
    expect(resolveXRange({ xMin: NaN, xMax: 5 })).toEqual(fallback);
    expect(resolveXRange({ xMin: 0, xMax: Infinity })).toEqual(fallback);
    expect(resolveXRange({ xMin: -1e12, xMax: 1e12 })).toEqual(fallback);
    expect(resolveXRange({ xMin: 0, xMax: 1e-10 })).toEqual(fallback);
    // Wide enough in absolute terms, but not relative to where it sits.
    expect(resolveXRange({ xMin: 1e9, xMax: 1e9 + 0.01 })).toEqual(fallback);
  });
});

describe('resolveWindow', () => {
  it('keeps a given y-range and fixes a broken x-range', () => {
    expect(resolveWindow(graph([curve('function', 'x^2')], { xMin: 0, xMax: 4, yMin: -1, yMax: 20 })))
      .toEqual({ xMin: 0, xMax: 4, yMin: -1, yMax: 20 });
    expect(resolveWindow(graph([], { xMin: 3, xMax: 3, yMin: -1, yMax: 1 }))).toEqual({ xMin: -10, xMax: 10, yMin: -1, yMax: 1 });
  });

  it('fits y to the curves with some padding', () => {
    const win = resolveWindow(graph([curve('function', 'x^2')], { xMin: -3, xMax: 3 }));
    expect(win.xMin).toBe(-3);
    expect(win.xMax).toBe(3);
    expect(win.yMin).toBeCloseTo(-0.72, 6);
    expect(win.yMax).toBeCloseTo(9.72, 6);
  });

  it('fits when the y-range is descending, equal or not finite', () => {
    const fitted = resolveWindow(graph([curve('function', 'x')]));
    for (const [yMin, yMax] of [[5, -5], [2, 2], [NaN, 1], [0, Infinity], [-1e13, 1e13]]) {
      expect(resolveWindow(graph([curve('function', 'x')], { yMin, yMax }))).toEqual(fitted);
    }
    expect(fitted.yMin).toBeCloseTo(-11.6, 6);
    expect(fitted.yMax).toBeCloseTo(11.6, 6);
  });

  it('does not let a pole blow the range up', () => {
    const hyperbola = resolveWindow(graph([curve('function', '1/x')]));
    expect(hyperbola.yMax).toBeGreaterThan(1);
    expect(hyperbola.yMax).toBeLessThan(10);
    expect(hyperbola.yMin).toBeCloseTo(-hyperbola.yMax, 6);

    const tangent = resolveWindow(graph([curve('function', 'tan(x)')]));
    expect(tangent.yMax).toBeGreaterThan(2);
    expect(tangent.yMax).toBeLessThan(40);
    expect(tangent.yMin).toBeLessThan(-2);
    expect(tangent.yMin).toBeGreaterThan(-40);

    // The same wherever the samples happen to fall relative to the pole.
    for (const xMin of [-10, -9.99, -9.9731, -3.3]) {
      const win = resolveWindow(graph([curve('function', '1/(x - 1)')], { xMin, xMax: 10 }));
      expect(win.yMax, `xMin ${xMin}`).toBeLessThan(15);
      expect(win.yMin, `xMin ${xMin}`).toBeGreaterThan(-15);
    }
  });

  it('keeps the true range of steep but continuous curves', () => {
    const cubic = resolveWindow(graph([curve('function', 'x^3')]));
    expect(cubic.yMax).toBeGreaterThanOrEqual(1000);
    expect(cubic.yMin).toBeLessThanOrEqual(-1000);
    const exponential = resolveWindow(graph([curve('function', 'e^x')]));
    expect(exponential.yMax).toBeGreaterThan(22026);
    const steps = resolveWindow(graph([curve('function', 'floor(x)')]));
    expect(steps.yMin).toBeLessThanOrEqual(-10);
    expect(steps.yMax).toBeGreaterThanOrEqual(10);
  });

  it('ignores where a function is undefined', () => {
    const win = resolveWindow(graph([curve('function', 'sqrt(x)')]));
    expect(win.yMin).toBeCloseTo(-0.08 * Math.sqrt(10), 6);
    expect(win.yMax).toBeCloseTo(1.08 * Math.sqrt(10), 6);
  });

  it('includes the marked points inside the x-range', () => {
    const win = resolveWindow(graph([curve('function', 'x^2')], { xMin: -3, xMax: 3, points: [mark(0, -50), mark(99, 999), mark(1, NaN)] }));
    expect(win.yMin).toBeLessThan(-50);
    expect(win.yMax).toBeLessThan(20);
    // Points alone are enough.
    const dots = resolveWindow(graph([], { points: [mark(1, 2), mark(2, 6)] }));
    expect(dots.yMin).toBeCloseTo(1.68, 6);
    expect(dots.yMax).toBeCloseTo(6.32, 6);
  });

  it('makes a flat range non-empty', () => {
    const constant = resolveWindow(graph([curve('function', '3')]));
    expect(constant.yMin).toBeLessThan(3);
    expect(constant.yMax).toBeGreaterThan(3);
    const zero = resolveWindow(graph([curve('function', '0')]));
    expect(zero.yMin).toBeLessThan(0);
    expect(zero.yMax).toBeGreaterThan(0);
    const dot = resolveWindow(graph([], { points: [mark(0, -7)] }));
    expect(dot.yMin).toBeLessThan(-7);
    expect(dot.yMax).toBeGreaterThan(-7);
  });

  it('falls back to the default y-range without usable data', () => {
    const fallback = { xMin: -10, xMax: 10, yMin: -10, yMax: 10 };
    expect(resolveWindow(graph([]))).toEqual(fallback);
    expect(resolveWindow(graph([curve('function', 'foo(x)'), curve('function', 'sqrt(-1 - x^2)')]))).toEqual(fallback);
    // A vertical line says nothing about y.
    expect(resolveWindow(graph([curve('function_of_y', '3')]))).toEqual(fallback);
    expect(resolveWindow(graph([curve('function', '10^400')]))).toEqual(fallback);
  });

  it('fits parametric, polar, sideways and implicit curves', () => {
    const ellipse = resolveWindow(graph([curve('parametric', '5cos(t)', { expr2: '3sin(t)' })]));
    expect(ellipse.yMax).toBeCloseTo(3.48, 2);
    expect(ellipse.yMin).toBeCloseTo(-3.48, 2);

    // Only the part inside the x-range counts.
    const half = resolveWindow(graph([curve('parametric', 't', { expr2: 't', tMin: -100, tMax: 100 })], { xMin: 0, xMax: 4 }));
    expect(half.yMin).toBeGreaterThan(-1);
    expect(half.yMax).toBeLessThan(5);
    expect(half.yMax).toBeGreaterThan(3.9);

    const rose = resolveWindow(graph([curve('polar', '2')]));
    expect(rose.yMax).toBeCloseTo(2.32, 2);

    const sideways = resolveWindow(graph([curve('function_of_y', 'y^2')], { xMin: -1, xMax: 9 }));
    expect(sideways.yMax).toBeGreaterThan(3);
    expect(sideways.yMax).toBeLessThan(4);
    expect(sideways.yMin).toBeCloseTo(-sideways.yMax, 6);

    const circle = resolveWindow(graph([curve('implicit', 'x^2 + y^2 = 25')], { xMin: -6, xMax: 6 }));
    expect(circle.yMax).toBeGreaterThan(5);
    expect(circle.yMax).toBeLessThan(6.5);
    expect(circle.yMin).toBeCloseTo(-circle.yMax, 6);
  });

  it('always returns a usable window', () => {
    const odd: SolveGraph[] = [
      graph([curve('function', 'x^x^x')]),
      graph([curve('function', '1e300x')]),
      graph([curve('function', 'tan(1/x)')]),
      graph([curve('implicit', '1/(x - y) = 0')]),
      graph([curve('polar', '1/t', { tMin: -1, tMax: 1 })]),
      graph([curve('function', 'x')], { xMin: NaN, xMax: NaN, yMin: NaN, yMax: NaN }),
    ];
    for (const g of odd) {
      const win = resolveWindow(g);
      for (const v of [win.xMin, win.xMax, win.yMin, win.yMax]) expect(Number.isFinite(v), g.curves[0].expr).toBe(true);
      expect(win.xMin).toBeLessThan(win.xMax);
      expect(win.yMin).toBeLessThan(win.yMax);
    }
  });
});

describe('clipPolyline', () => {
  it('keeps what is inside', () => {
    const line = [P(-5, -5), P(0, 3), P(5, 5)];
    expect(clipPolyline(line, WIN)).toEqual([line]);
    expect(clipPolyline([P(-10, -10), P(10, 10)], WIN)).toEqual([[P(-10, -10), P(10, 10)]]);
  });

  it('cuts at the border and splits where the line leaves', () => {
    expect(clipPolyline([P(-20, 0), P(20, 0)], WIN)).toEqual([[P(-10, 0), P(10, 0)]]);
    expect(clipPolyline([P(0, 0), P(0, 20), P(5, 20), P(5, 0)], WIN)).toEqual([
      [P(0, 0), P(0, 10)],
      [P(5, 10), P(5, 0)],
    ]);
    // Out through one side and back in through another, in a single segment each.
    expect(clipPolyline([P(0, 0), P(30, 0), P(0, 30), P(0, 5)], WIN)).toEqual([
      [P(0, 0), P(10, 0)],
      [P(0, 10), P(0, 5)],
    ]);
  });

  it('clips a diagonal through a corner region', () => {
    const [piece] = clipPolyline([P(-15, 0), P(0, 15)], { xMin: -10, xMax: 10, yMin: -10, yMax: 10 });
    expect(piece).toEqual([P(-10, 5), P(-5, 10)]);
  });

  it('drops what is outside, including a line that only touches a corner', () => {
    expect(clipPolyline([P(-30, 20), P(30, 20)], WIN)).toEqual([]);
    expect(clipPolyline([P(11, 0), P(11, 5), P(50, 50)], WIN)).toEqual([]);
    expect(clipPolyline([P(0, 20), P(20, 0)], WIN)).toEqual([]);
  });

  it('splits at non-finite points and drops pieces of one point', () => {
    expect(clipPolyline([P(0, 0), P(1, 1), P(NaN, 2), P(3, 3), P(4, 4), P(5, Infinity), P(6, 6)], WIN)).toEqual([
      [P(0, 0), P(1, 1)],
      [P(3, 3), P(4, 4)],
    ]);
    expect(clipPolyline([], WIN)).toEqual([]);
    expect(clipPolyline([P(1, 1)], WIN)).toEqual([]);
    expect(clipPolyline([P(1, 1), P(1, 1), P(1, 1)], WIN)).toEqual([]);
    expect(clipPolyline([P(1, 1), P(1, 1), P(2, 2)], WIN)).toEqual([[P(1, 1), P(2, 2)]]);
  });

  it('survives astronomically long segments', () => {
    const pieces = clipPolyline([P(0, 0), P(1e-9, 1e200), P(2e-9, -1e200), P(5, 5)], WIN);
    expectInside(pieces, WIN);
    expect(clipPolyline([P(0, -1e308), P(0, 1e308)], WIN)).toEqual([]);
  });
});

describe('sampleCurve: functions', () => {
  it('draws a parabola as one polyline inside the window', () => {
    const lines = sampleCurve(curve('function', 'x^2'), WIN);
    expect(lines).toHaveLength(1);
    expectInside(lines, WIN);
    const [line] = lines;
    // Clipped exactly where it leaves through the top.
    expect(line[0].y).toBe(10);
    expect(line[0].x).toBeCloseTo(-Math.sqrt(10), 2);
    expect(line[line.length - 1].y).toBe(10);
    expect(line[line.length - 1].x).toBeCloseTo(Math.sqrt(10), 2);
    expect(isAscending(xsOf(line))).toBe(true);
    for (const p of interior(line)) expect(p.y).toBe(p.x * p.x);
    expect(Math.min(...ysOf(line))).toBeLessThan(0.001);
  });

  it('samples at least 400 x-values across the window', () => {
    const [line] = sampleCurve(curve('function', 'x/2'), WIN);
    expect(line.length).toBeGreaterThanOrEqual(400);
    expect(line[0]).toEqual(P(-10, -5));
    expect(line[line.length - 1]).toEqual(P(10, 5));
    // Evenly enough that no gap is wider than a base step.
    const xs = xsOf(line);
    for (let i = 1; i < xs.length; i++) expect(xs[i] - xs[i - 1]).toBeLessThanOrEqual(20 / 400 + 1e-9);
  });

  it('splits tan(x) at its poles: every branch rises, none jumps back down', () => {
    const lines = sampleCurve(curve('function', 'tan(x)'), WIN).sort(byFirstX);
    // Poles at ±pi/2, ±3pi/2, ±5pi/2 inside [-10, 10].
    expect(lines).toHaveLength(7);
    expectInside(lines, WIN);
    for (const line of lines) {
      expect(isAscending(xsOf(line))).toBe(true);
      expect(isAscending(ysOf(line))).toBe(true);
      for (const p of interior(line)) expect(p.y).toBe(Math.tan(p.x));
    }
    // The complete branches run from the bottom of the window to the top.
    for (const line of lines.slice(1, -1)) {
      expect(line[0].y).toBe(-10);
      expect(line[line.length - 1].y).toBe(10);
      expect(line[line.length - 1].x - line[0].x).toBeLessThan(Math.PI);
    }
  });

  it('splits 1/x at its pole, whether or not a sample lands on it', () => {
    for (const win of [WIN, { xMin: -9.973, xMax: 10.31, yMin: -10, yMax: 10 }, { xMin: -1, xMax: 3, yMin: -1e6, yMax: 1e6 }]) {
      const lines = sampleCurve(curve('function', '1/x'), win).sort(byFirstX);
      expect(lines).toHaveLength(2);
      expectInside(lines, win);
      const [left, right] = lines;
      expect(left.every((p) => p.x < 0 && p.y < 0)).toBe(true);
      expect(right.every((p) => p.x > 0 && p.y > 0)).toBe(true);
      for (const line of lines) {
        expect(isAscending(xsOf(line))).toBe(true);
        expect(isDescending(ysOf(line))).toBe(true);
      }
      // Each branch runs all the way to the edge of the window next to the asymptote.
      expect(left[left.length - 1].y).toBe(win.yMin);
      expect(right[0].y).toBe(win.yMax);
    }
  });

  it('draws both sides of an even pole without joining them', () => {
    const lines = sampleCurve(curve('function', '1/x^2'), WIN).sort(byFirstX);
    expect(lines).toHaveLength(2);
    expect(lines[0][lines[0].length - 1]).toMatchObject({ y: 10 });
    expect(lines[0][lines[0].length - 1].x).toBeCloseTo(-Math.sqrt(0.1), 2);
    expect(lines[1][0].x).toBeCloseTo(Math.sqrt(0.1), 2);
  });

  it('splits floor(x) at its jumps', () => {
    const lines = sampleCurve(curve('function', 'floor(x)'), WIN).sort(byFirstX);
    expect(lines).toHaveLength(20);
    lines.forEach((line, i) => {
      const n = i - 10;
      expect(line.every((p) => p.y === n)).toBe(true);
      // Each step reaches from one jump right up to the next.
      expect(line[0].x).toBeCloseTo(n, 5);
      expect(line[line.length - 1].x).toBeCloseTo(n + 1, 5);
      expect(line[line.length - 1].x).toBeLessThan(n + 1);
    });
  });

  it('splits a jump that sits exactly on a sample', () => {
    const lines = sampleCurve(curve('function', 'sign(x)'), WIN).sort(byFirstX);
    expect(lines).toHaveLength(2);
    expect(lines[0].every((p) => p.y === -1 && p.x < 0)).toBe(true);
    expect(lines[1].every((p) => p.y === 1 && p.x > 0)).toBe(true);
  });

  it('does not split steep continuous curves', () => {
    for (const expr of ['1000x', 'x^9', 'e^(5x)', '100sin(x)', 'cbrt(x)', 'abs(x) - 5', '10atan(1000x)/1.6']) {
      const lines = sampleCurve(curve('function', expr), WIN);
      expect(lines.length, expr).toBe(expr === '100sin(x)' ? 7 : 1);
      expectInside(lines, WIN);
    }
    const [steep] = sampleCurve(curve('function', '1000x'), WIN);
    expect(steep[0]).toMatchObject({ y: -10 });
    expect(steep[steep.length - 1]).toMatchObject({ y: 10 });
  });

  it('starts sqrt(x) at the edge of its domain', () => {
    for (const win of [WIN, { xMin: -9.97, xMax: 10, yMin: -10, yMax: 10 }, { xMin: -3.3, xMax: 21.7, yMin: -2, yMax: 6 }]) {
      const lines = sampleCurve(curve('function', 'sqrt(x)'), win);
      expect(lines).toHaveLength(1);
      const [line] = lines;
      expect(line[0].x).toBeGreaterThanOrEqual(0);
      expect(line[0].x).toBeLessThan(1e-6);
      expect(line[0].y).toBeLessThan(1e-3);
      expect(line[line.length - 1].x).toBe(win.xMax);
      // Refined where it is steep: the first visible bit is not one long chord.
      expect(line[1].x).toBeLessThan(0.01);
    }
  });

  it('reaches both ends of a bounded domain', () => {
    const [line] = sampleCurve(curve('function', 'sqrt(9.1 - x^2)'), WIN);
    const edge = Math.sqrt(9.1);
    expect(line[0].x).toBeCloseTo(-edge, 5);
    expect(line[0].y).toBeLessThan(0.01);
    expect(line[line.length - 1].x).toBeCloseTo(edge, 5);
    expect(line[line.length - 1].y).toBeLessThan(0.01);
  });

  it('follows ln(x) down to the bottom of the window', () => {
    const [line] = sampleCurve(curve('function', 'ln(x)'), WIN);
    expect(line[0].y).toBe(-10);
    expect(line[0].x).toBeCloseTo(Math.exp(-10), 4);
    expect(isAscending(ysOf(line))).toBe(true);
  });

  it('accepts "y = ..." and "f(x) = ..." and a function written in t', () => {
    const plain = sampleCurve(curve('function', 'x^2 - 4'), WIN);
    expect(sampleCurve(curve('function', 'y = x^2 - 4'), WIN)).toEqual(plain);
    expect(sampleCurve(curve('function', 'f(x) = x² − 4'), WIN)).toEqual(plain);
    expect(sampleCurve(curve('function', 'h(t) = t^2 - 4'), WIN)).toEqual(plain);
  });

  it('draws x = f(y) with the roles swapped', () => {
    const lines = sampleCurve(curve('function_of_y', 'y^2'), WIN);
    expect(lines).toHaveLength(1);
    expectInside(lines, WIN);
    const [line] = lines;
    expect(line[0]).toMatchObject({ x: 10 });
    expect(line[0].y).toBeCloseTo(-Math.sqrt(10), 2);
    expect(isAscending(ysOf(line))).toBe(true);
    for (const p of interior(line)) expect(p.x).toBe(p.y * p.y);
    expect(sampleCurve(curve('function_of_y', 'x = y^2'), WIN)).toEqual(lines);
  });

  it('draws a vertical line from function_of_y "3"', () => {
    const win = { xMin: -1, xMax: 6, yMin: -4, yMax: 9 };
    const lines = sampleCurve(curve('function_of_y', '3'), win);
    expect(lines).toHaveLength(1);
    const [line] = lines;
    expect(line.every((p) => p.x === 3)).toBe(true);
    expect(line[0].y).toBe(-4);
    expect(line[line.length - 1].y).toBe(9);
    // Outside the window there is nothing to draw.
    expect(sampleCurve(curve('function_of_y', '7'), win)).toEqual([]);
    // The same line when the model calls it a function or an implicit curve.
    for (const kind of ['function', 'implicit'] as const) {
      const again = sampleCurve(curve(kind, 'x = 3'), win);
      expect(again).toHaveLength(1);
      expect(again[0].every((p) => p.x === 3)).toBe(true);
    }
  });

  it('returns nothing when the curve is outside the window', () => {
    expect(sampleCurve(curve('function', 'x^2 + 50'), WIN)).toEqual([]);
    expect(sampleCurve(curve('function', 'sqrt(-1 - x^2)'), WIN)).toEqual([]);
  });

  it('stays within its budget on wild functions', () => {
    for (const expr of ['sin(50x)', 'tan(100x)', 'sin(1/x)', 'floor(100x)', 'mod(x, 0.01)', 'tan(1/x)', 'x^x^x', '1/sin(100x)', 'sqrt(sin(40x))']) {
      const lines = sampleCurve(curve('function', expr), WIN);
      const points = lines.reduce((sum, line) => sum + line.length, 0);
      expect(points, expr).toBeLessThan(8000);
      expectInside(lines, WIN);
    }
    // A curve too busy for the budget is still one polyline, and the detail is spread over all of it
    // (not spent on its left end).
    const [wave] = sampleCurve(curve('function', 'sin(80x)'), WIN);
    expect(wave.length).toBeGreaterThan(3000);
    const tenths = Array.from({ length: 10 }, (_, i) => wave.filter((p) => p.x >= -10 + 2 * i && p.x < -8 + 2 * i).length);
    expect(Math.max(...tenths) / Math.min(...tenths)).toBeLessThan(1.25);
  });
});

describe('sampleCurve: parametric and polar', () => {
  it('traces a parametric circle', () => {
    const lines = sampleCurve(curve('parametric', '5cos(t)', { expr2: '5sin(t)' }), WIN);
    expect(lines).toHaveLength(1);
    const [line] = lines;
    expect(line.length).toBeGreaterThanOrEqual(600);
    for (const p of line) expect(Math.hypot(p.x, p.y)).toBeCloseTo(5, 9);
    // Default range 0 .. 2 pi: it closes.
    expect(line[0].x).toBeCloseTo(5, 9);
    expect(line[line.length - 1].x).toBeCloseTo(5, 9);
    expect(line[line.length - 1].y).toBeCloseTo(0, 9);
    expect(Math.min(...xsOf(line))).toBeCloseTo(-5, 3);
  });

  it('uses the given t-range, in either order', () => {
    const upper = sampleCurve(curve('parametric', '5cos(t)', { expr2: '5sin(t)', tMin: 0, tMax: Math.PI }), WIN);
    expect(upper).toHaveLength(1);
    expect(upper[0].every((p) => p.y >= -1e-9)).toBe(true);
    expect(upper[0][0].x).toBeCloseTo(5, 9);
    expect(upper[0][upper[0].length - 1].x).toBeCloseTo(-5, 9);
    expect(sampleCurve(curve('parametric', '5cos(t)', { expr2: '5sin(t)', tMin: Math.PI, tMax: 0 }), WIN)).toEqual(upper);
    // Not finite: the default range.
    const full = sampleCurve(curve('parametric', '5cos(t)', { expr2: '5sin(t)' }), WIN);
    expect(sampleCurve(curve('parametric', '5cos(t)', { expr2: '5sin(t)', tMin: NaN, tMax: 3 }), WIN)).toEqual(full);
  });

  it('accepts "x = ..." / "y(t) = ..." and theta', () => {
    const plain = sampleCurve(curve('parametric', '2cos(t)', { expr2: '3sin(t)' }), WIN);
    expect(sampleCurve(curve('parametric', 'x = 2cos(θ)', { expr2: 'y(t) = 3 sin θ' }), WIN)).toEqual(plain);
  });

  it('clips a parametric curve and splits it where it leaves', () => {
    const lines = sampleCurve(curve('parametric', '15cos(t)', { expr2: '5sin(t)' }), WIN);
    // The ellipse sticks out left and right: an upper and a lower arc (the lower one cut in two at t = 0).
    expectInside(lines, WIN);
    expect(lines.length).toBeGreaterThanOrEqual(2);
    for (const line of lines) {
      expect(Math.abs(line[0].x)).toBe(10);
      for (const p of interior(line)) expect((p.x / 15) ** 2 + (p.y / 5) ** 2).toBeCloseTo(1, 9);
    }
  });

  it('does not join the two branches of a parametric hyperbola', () => {
    const lines = sampleCurve(curve('parametric', '1/cos(t)', { expr2: 'tan(t)' }), WIN);
    expectInside(lines, WIN);
    for (const line of lines) {
      // A connector would cross from x >= 1 to x <= -1.
      const sides = new Set(line.map((p) => Math.sign(p.x)));
      expect(sides.size).toBe(1);
      for (const p of interior(line)) expect(p.x * p.x - p.y * p.y).toBeCloseTo(1, 6);
    }
    expect(lines.some((line) => line[0].x < 0)).toBe(true);
    expect(lines.some((line) => line[0].x > 0)).toBe(true);
  });

  it('refines a curve that is much larger than the window', () => {
    const win = { xMin: 99, xMax: 100.5, yMin: -1, yMax: 1 };
    const lines = sampleCurve(curve('parametric', '100cos(t)', { expr2: '100sin(t)' }), win);
    const points = lines.flat();
    expect(points.length).toBeGreaterThan(20);
    expectInside(lines, win);
    for (const p of points) expect(Math.hypot(p.x, p.y)).toBeCloseTo(100, 3);
  });

  it('traces a polar rose', () => {
    const lines = sampleCurve(curve('polar', '5cos(3t)'), WIN);
    expect(lines).toHaveLength(1);
    const [line] = lines;
    expect(line.length).toBeGreaterThanOrEqual(600);
    for (const p of line) {
      const r = Math.hypot(p.x, p.y);
      expect(r).toBeLessThanOrEqual(5 + 1e-9);
      // r = 5 cos(3t) in Cartesian form: r^4 = 5 (x^3 - 3 x y^2).
      expect(r ** 4).toBeCloseTo(5 * (p.x ** 3 - 3 * p.x * p.y * p.y), 6);
    }
    // Three petals, at 0, 120 and 240 degrees.
    for (const angle of [0, (2 * Math.PI) / 3, (4 * Math.PI) / 3]) {
      const tip = P(5 * Math.cos(angle), 5 * Math.sin(angle));
      expect(Math.min(...line.map((p) => Math.hypot(p.x - tip.x, p.y - tip.y)))).toBeLessThan(0.01);
    }
    expect(sampleCurve(curve('polar', 'r = 5cos(3θ)'), WIN)).toEqual(lines);
  });

  it('splits at non-finite points', () => {
    // r = 1/t is undefined at t = 0, in the middle of the range.
    const lines = sampleCurve(curve('polar', '1/t', { tMin: -4, tMax: 4 }), WIN);
    expect(lines.length).toBeGreaterThanOrEqual(2);
    expectInside(lines, WIN);
  });
});

describe('sampleCurve: implicit', () => {
  it('traces a circle as one closed polyline on the curve', () => {
    const lines = sampleCurve(curve('implicit', 'x^2 + y^2 = 25'), WIN);
    expect(lines).toHaveLength(1);
    const [line] = lines;
    expect(line.length).toBeGreaterThan(100);
    expect(line[line.length - 1]).toEqual(line[0]);
    for (const p of line) expect(Math.hypot(p.x, p.y)).toBeCloseTo(5, 3);
    // All the way round, in small steps.
    expect(Math.min(...xsOf(line))).toBeLessThan(-4.99);
    expect(Math.max(...xsOf(line))).toBeGreaterThan(4.99);
    expect(Math.min(...ysOf(line))).toBeLessThan(-4.99);
    expect(Math.max(...ysOf(line))).toBeGreaterThan(4.99);
    for (let i = 1; i < line.length; i++) expect(Math.hypot(line[i].x - line[i - 1].x, line[i].y - line[i - 1].y)).toBeLessThan(0.2);
  });

  it('reads an expression without "=" as "= 0" and both sides of an equation', () => {
    const circle = sampleCurve(curve('implicit', 'x^2 + y^2 = 25'), WIN);
    expect(sampleCurve(curve('implicit', 'x^2 + y^2 - 25'), WIN)).toEqual(circle);
    const moved = sampleCurve(curve('implicit', 'x² = 25 − y²'), WIN);
    expect(moved).toHaveLength(1);
    for (const p of moved[0]) expect(Math.hypot(p.x, p.y)).toBeCloseTo(5, 3);
  });

  it('finds a curve through grid-aligned zeros and off-centre windows', () => {
    // On the default window the old-fashioned grid would have nodes exactly on (±3, ±4), (±5, 0) ...
    const win = { xMin: 0, xMax: 8, yMin: -2, yMax: 6 };
    const lines = sampleCurve(curve('implicit', '(x - 4)^2 + (y - 2)^2 = 4'), win);
    expect(lines).toHaveLength(1);
    expect(lines[0][lines[0].length - 1]).toEqual(lines[0][0]);
    for (const p of lines[0]) expect(Math.hypot(p.x - 4, p.y - 2)).toBeCloseTo(2, 3);
  });

  it('clips a curve that leaves the window', () => {
    const lines = sampleCurve(curve('implicit', 'x^2 + y^2 = 144'), WIN);
    // Four arcs, one in each corner.
    expect(lines).toHaveLength(4);
    expectInside(lines, WIN);
    for (const line of lines) {
      for (const p of line) expect(Math.hypot(p.x, p.y)).toBeCloseTo(12, 2);
      const ends = [line[0], line[line.length - 1]];
      expect(ends.every((p) => Math.abs(p.x) === 10 || Math.abs(p.y) === 10)).toBe(true);
    }
  });

  it('traces both branches of x*y = 1 and nothing along the axes', () => {
    const lines = sampleCurve(curve('implicit', 'x*y = 1'), WIN);
    expect(lines).toHaveLength(2);
    expectInside(lines, WIN);
    const quadrants = lines.map((line) => Math.sign(line[0].x)).sort();
    expect(quadrants).toEqual([-1, 1]);
    for (const line of lines) {
      const side = Math.sign(line[0].x);
      for (const p of line) {
        expect(Math.sign(p.x)).toBe(side);
        expect(Math.sign(p.y)).toBe(side);
        expect(p.x * p.y).toBeCloseTo(1, 2);
        expect(Math.abs(p.x)).toBeGreaterThanOrEqual(0.099);
        expect(Math.abs(p.y)).toBeGreaterThanOrEqual(0.099);
      }
      // From one edge of the window to another.
      expect(Math.max(Math.abs(line[0].x), Math.abs(line[0].y))).toBe(10);
      expect(Math.max(Math.abs(line[line.length - 1].x), Math.abs(line[line.length - 1].y))).toBe(10);
    }
  });

  it('does not draw the pole of y = 1/x, however the equation is written', () => {
    for (const expr of ['y = 1/x', '1/x = y', 'y - 1/x = 0', '2y = 2/x']) {
      for (const win of [WIN, { xMin: -8, xMax: 8, yMin: -6, yMax: 6 }]) {
        const lines = sampleCurve(curve('implicit', expr), win);
        expect(lines, expr).toHaveLength(2);
        expectInside(lines, win);
        for (const line of lines) {
          // A line up the pole would join the two branches, or run along x = 0.
          expect(new Set(line.map((p) => Math.sign(p.x))).size, expr).toBe(1);
          for (const p of line) expect(p.x * p.y, expr).toBeCloseTo(1, 2);
        }
      }
    }
  });

  it('follows a curve out of the window beside a pole of the equation', () => {
    // 1/x is undefined on the y axis, and the curve leaves through the top and bottom right next to it.
    const lines = sampleCurve(curve('implicit', 'y^2 = 1/x'), WIN);
    expect(lines).toHaveLength(2);
    for (const line of lines) {
      expect(Math.max(...ysOf(line).map(Math.abs))).toBe(10);
      expect(Math.max(...xsOf(line))).toBe(10);
      for (const p of line) {
        expect(p.x).toBeGreaterThan(0);
        expect(p.x * p.y * p.y).toBeCloseTo(1, 1);
      }
    }
    // The same with poles along horizontal lines, and several of them.
    const tangents = sampleCurve(curve('implicit', 'x + 0*x*y = tan(y)'), WIN);
    expect(tangents).toHaveLength(7);
    const complete = tangents.filter((line) => Math.abs(line[0].x) === 10 && Math.abs(line[line.length - 1].x) === 10);
    expect(complete.length).toBeGreaterThanOrEqual(5);
    for (const p of tangents.flat()) expect(Math.atan(p.x) - Math.atan(Math.tan(p.y))).toBeCloseTo(0, 2);
  });

  it('does not draw the risers of a step function given as an equation', () => {
    const lines = sampleCurve(curve('implicit', 'y - floor(x) = 0'), WIN);
    expect(lines.length).toBeGreaterThanOrEqual(19);
    for (const line of lines) {
      const level = Math.round(line[0].y);
      for (const p of line) expect(p.y).toBeCloseTo(level, 6);
    }
  });

  it('separates crossing lines and nested curves', () => {
    const cross = sampleCurve(curve('implicit', 'x^2 - y^2 = 0'), WIN);
    expect(cross.length).toBeGreaterThanOrEqual(2);
    for (const p of cross.flat()) expect(Math.abs(Math.abs(p.x) - Math.abs(p.y))).toBeLessThan(0.02);
    const rings = sampleCurve(curve('implicit', '(x^2 + y^2 - 4)(x^2 + y^2 - 49) = 0'), WIN);
    expect(rings).toHaveLength(2);
    const radii = rings.map((ring) => Math.round(Math.hypot(ring[0].x, ring[0].y))).sort((a, b) => a - b);
    expect(radii).toEqual([2, 7]);
  });

  it('skips where the equation is undefined', () => {
    // Only defined for x >= 0: the right half of a circle, and no throw on the NaN half.
    const lines = sampleCurve(curve('implicit', 'sqrt(x) + x^2 + y^2 = 25 + sqrt(x)'), WIN);
    expect(lines.length).toBeGreaterThanOrEqual(1);
    for (const p of lines.flat()) {
      expect(p.x).toBeGreaterThanOrEqual(0);
      expect(Math.hypot(p.x, p.y)).toBeCloseTo(5, 3);
    }
  });

  it('returns nothing when there is no curve', () => {
    expect(sampleCurve(curve('implicit', 'x^2 + y^2 = -1'), WIN)).toEqual([]);
    expect(sampleCurve(curve('implicit', '1 = 0'), WIN)).toEqual([]);
    expect(sampleCurve(curve('implicit', 'x^2 + y^2 = 1000'), WIN)).toEqual([]);
  });

  it('draws an equation mislabelled as a function', () => {
    const circle = sampleCurve(curve('implicit', 'x^2 + y^2 = 25'), WIN);
    expect(sampleCurve(curve('function', 'x^2 + y^2 = 25'), WIN)).toEqual(circle);
    expect(sampleCurve(curve('function_of_y', 'x^2 + y^2 = 25'), WIN)).toEqual(circle);
  });
});

describe('sampleCurve: bad input', () => {
  const bad: SolveCurve[] = [
    curve('function', ''),
    curve('function', 'foo(x)'),
    curve('function', 'x +'),
    curve('function', 'y'),
    curve('function', 'x ≤ 3'),
    curve('function', 'x'.repeat(5000)),
    curve('function', `${'('.repeat(300)}x${')'.repeat(300)}`),
    curve('function_of_y', 'x + 1'),
    curve('parametric', 'cos(t)', { expr2: '' }),
    curve('parametric', 'cos(t)', { expr2: 'sin(q)' }),
    curve('parametric', 'cos(x)', { expr2: 'sin(t)' }),
    curve('polar', 'x'),
    curve('implicit', 'x^2 + y^2 = '),
    curve('implicit', 'x = y = 2'),
    curve('implicit', 'y <= x'),
    curve('implicit', 'a + b = 1'),
    curve('sideways' as CurveKind, 'x'),
    { ...curve('function', 'x'), expr: undefined as unknown as string },
  ];

  it('gives [] without throwing, and curveIsValid says so', () => {
    for (const c of bad) {
      expect(sampleCurve(c, WIN), `${c.kind} ${String(c.expr).slice(0, 20)}`).toEqual([]);
      expect(curveIsValid(c), `${c.kind} ${String(c.expr).slice(0, 20)}`).toBe(false);
    }
  });

  it('accepts what it can draw', () => {
    const good: SolveCurve[] = [
      curve('function', 'x^2'),
      curve('function', 'y = 2x + 1'),
      curve('function', '5'),
      curve('function_of_y', '3'),
      curve('parametric', 'cos(t)', { expr2: 'sin(t)' }),
      curve('polar', '1 + cos(θ)'),
      curve('implicit', 'x^2 + y^2 = 25'),
      curve('implicit', 'x + y'),
      // Valid but invisible in this window: still a valid curve.
      curve('function', 'x^2 + 500'),
    ];
    for (const c of good) expect(curveIsValid(c), `${c.kind} ${c.expr}`).toBe(true);
  });

  it('gives [] for an unusable window', () => {
    const c = curve('function', 'x');
    expect(sampleCurve(c, { xMin: 0, xMax: 0, yMin: 0, yMax: 1 })).toEqual([]);
    expect(sampleCurve(c, { xMin: 0, xMax: 1, yMin: 1, yMax: 0 })).toEqual([]);
    expect(sampleCurve(c, { xMin: NaN, xMax: 1, yMin: 0, yMax: 1 })).toEqual([]);
    expect(sampleCurve(c, { xMin: -Infinity, xMax: Infinity, yMin: 0, yMax: 1 })).toEqual([]);
    expect(sampleCurve(curve('implicit', 'x = y'), { xMin: 0, xMax: 1, yMin: 2, yMax: 2 })).toEqual([]);
  });

  it('works in windows far from the origin and of any size', () => {
    const far = { xMin: 1e6, xMax: 1e6 + 10, yMin: -2, yMax: 2 };
    const [wave] = sampleCurve(curve('function', 'sin(x)'), far);
    expect(wave[0].x).toBe(1e6);
    expect(wave[wave.length - 1].x).toBe(1e6 + 10);
    const tiny = { xMin: -1e-6, xMax: 1e-6, yMin: -1e-12, yMax: 1e-12 };
    const [bowl] = sampleCurve(curve('function', 'x^2'), tiny);
    expect(bowl[0].y).toBe(1e-12);
    expect(bowl[0].x).toBeCloseTo(-1e-6, 12);
    expect(sampleCurve(curve('implicit', 'x^2 + 1e12y^2 = 5e-13'), tiny)).toHaveLength(1);
    const huge = { xMin: -1e9, xMax: 1e9, yMin: -1e9, yMax: 1e9 };
    expect(sampleCurve(curve('implicit', 'x^2 + y^2 = 25e16'), huge)).toHaveLength(1);
  });

  it('comes to an end in a window so low that a 256th of a grid step rounds to 0', () => {
    // The point makes the window 1e-320 high; the floor() puts jumps on many grid lines of it, which refines the grid.
    const steps = curve('implicit', 'sqrt(y)*0+sqrt(10^(-300)-y)*0+floor(y*10^300*10^20)=x+0.5');
    const g = graph([steps], { xMin: -5, xMax: 5, yMin: 0, yMax: 0 });
    const win = resolveWindow({ ...g, points: [{ x: 0, y: 1e-320, label: '', color: 'ink' }] });
    expect(win.yMax - win.yMin).toBeLessThan(1e-318);
    // The endless loop ended in no line at all, once the list of grid lines had filled the memory.
    const lines = sampleCurve(steps, win);
    expect(lines.length).toBeGreaterThan(0);
    expect(lines.length).toBeLessThan(1000);
  });
});

describe('sampleCurve: speed', () => {
  it('samples a curve well within a frame or two', () => {
    const curves: SolveCurve[] = [
      curve('function', 'x^3 - 2x^2 + sin(3x)/x'),
      curve('function', 'tan(x)'),
      curve('function', 'sin(50x)'),
      curve('function_of_y', 'y^2 - 3'),
      curve('parametric', '5cos(3t)cos(t)', { expr2: '5cos(3t)sin(t)' }),
      curve('polar', '1 + 2cos(5t)'),
      curve('implicit', 'x^2/9 + y^2/4 = 1'),
      curve('implicit', 'sin(x) + cos(y) = 0.5'),
      curve('implicit', '(x^2 + y^2)^2 = 50(x^2 - y^2)'),
    ];
    for (const c of curves) {
      sampleCurve(c, WIN); // warm-up
      // The best of a few runs: a busy machine must not fail this, an algorithmic slip should.
      const times: number[] = [];
      for (let i = 0; i < 7; i++) {
        const start = performance.now();
        const lines = sampleCurve(c, WIN);
        times.push(performance.now() - start);
        expect(lines.length).toBeGreaterThan(0);
      }
      expect(Math.min(...times), `${c.kind} ${c.expr}`).toBeLessThan(30);
    }
  });
});
