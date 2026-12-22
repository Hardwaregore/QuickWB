import { describe, expect, it } from 'vitest';
import type { PathElement } from '../src/core/types';
import { matchWidths, sanitizeWidths, shownWidths, widestFactor } from '../src/core/widths';
import { type Box, flattenQuad } from '../src/render/clip';
import { WIDTH_TOLERANCE, type WidthLine, flattenWidths, widthsOutline } from '../src/render/widths';
import { STYLE } from './helpers';

const VIEW: Box = { x0: -1000, y0: -1000, x1: 1000, y1: 1000 };
const EVERYWHERE: Box = { x0: -Infinity, y0: -Infinity, x1: Infinity, y1: Infinity };

function path(points: number[], widths?: number[], patch: Partial<PathElement> = {}): PathElement {
  return { id: 'p', type: 'path', x: 0, y: 0, w: 10, h: 10, rotation: 0, style: STYLE, points, highlighter: false, ...(widths ? { widths } : {}), ...patch };
}

/** Seeded random numbers (mulberry32). */
function seeded(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Nonzero winding number of a point over all polygons. */
function winding(polys: readonly number[][], x: number, y: number): number {
  let w = 0;
  for (const p of polys) {
    for (let i = 0, n = p.length; i < n; i += 2) {
      const ax = p[i];
      const ay = p[i + 1];
      const bx = p[(i + 2) % n];
      const by = p[(i + 3) % n];
      const side = (bx - ax) * (y - ay) - (by - ay) * (x - ax);
      if (ay <= y && by > y && side > 0) w++;
      else if (ay > y && by <= y && side < 0) w--;
    }
  }
  return w;
}

function area(p: readonly number[]): number {
  let a = 0;
  for (let i = 0; i < p.length; i += 2) a += p[i] * p[(i + 3) % p.length] - p[(i + 2) % p.length] * p[i + 1];
  return a / 2;
}

/**
 * How far (x, y) is outside the ink (negative: inside): the least distance to
 * the centre line minus the half-width there, both linear along each segment.
 * That function is convex per segment, so a ternary search finds its minimum.
 */
function outside(line: WidthLine, x: number, y: number): number {
  let best = Infinity;
  const { pts, half } = line;
  for (let i = 0; i < half.length; i++) best = Math.min(best, Math.hypot(x - pts[2 * i], y - pts[2 * i + 1]) - half[i]);
  for (let i = 0; i + 1 < half.length; i++) {
    const at = (t: number): number =>
      Math.hypot(x - (pts[2 * i] + (pts[2 * i + 2] - pts[2 * i]) * t), y - (pts[2 * i + 1] + (pts[2 * i + 3] - pts[2 * i + 1]) * t)) -
      (half[i] + (half[i + 1] - half[i]) * t);
    let lo = 0;
    let hi = 1;
    for (let k = 0; k < 60; k++) {
      const a = lo + (hi - lo) / 3;
      const b = hi - (hi - lo) / 3;
      if (at(a) < at(b)) hi = b;
      else lo = a;
    }
    best = Math.min(best, at((lo + hi) / 2));
  }
  return best;
}

/** Compares the polygons with the true ink at `count` random points around the line. */
function check(line: WidthLine, polys: readonly number[][], rnd: () => number, count: number, what = ''): void {
  for (const p of polys) expect(area(p), `${what}: every polygon winds the same way`).toBeGreaterThan(-1e-6);
  for (let k = 0; k < count; k++) {
    // Around a random point of the line, up to a little beyond its disc.
    const i = Math.floor(rnd() * line.half.length);
    const a = rnd() * 2 * Math.PI;
    const d = line.half[i] * 1.5 * Math.sqrt(rnd()) + rnd() * 2;
    const x = line.pts[2 * i] + d * Math.cos(a);
    const y = line.pts[2 * i + 1] + d * Math.sin(a);
    const gap = outside(line, x, y);
    const w = winding(polys, x, y);
    if (gap < -WIDTH_TOLERANCE * 1.01) expect(w, `${what}: ink at ${x}, ${y} (${gap})`).toBeGreaterThan(0);
    if (gap > 1e-6) expect(w, `${what}: nothing at ${x}, ${y} (${gap})`).toBe(0);
  }
}

describe('PathElement.widths', () => {
  it('sanitises: one finite number per point, clamped; anything else is no list', () => {
    expect(sanitizeWidths([1, 0.5, 9, 0, -3], 5)).toEqual([1, 0.5, 4, 0.02, 0.02]);
    expect(sanitizeWidths([1, 2], 3)).toBeUndefined();
    expect(sanitizeWidths([1, NaN], 2)).toBeUndefined();
    expect(sanitizeWidths([1, Infinity], 2)).toBeUndefined();
    expect(sanitizeWidths([1, '1'], 2)).toBeUndefined();
    expect(sanitizeWidths([1, null], 2)).toBeUndefined();
    expect(sanitizeWidths('11', 2)).toBeUndefined();
    expect(sanitizeWidths({ length: 2, 0: 1, 1: 1 }, 2)).toBeUndefined();
    expect(sanitizeWidths(undefined, 0)).toBeUndefined();
  });

  it('only solid pen strokes show them', () => {
    const w = [1, 2];
    expect(shownWidths(path([0, 0, 1, 1], w))).toBe(w);
    expect(shownWidths(path([0, 0, 1, 1]))).toBeNull();
    expect(shownWidths(path([0, 0, 1, 1, 2, 2], w))).toBeNull();
    expect(shownWidths(path([0, 0, 1, 1], w, { highlighter: true }))).toBeNull();
    expect(shownWidths(path([0, 0, 1, 1], w, { style: { ...STYLE, dash: 'dashed' } }))).toBeNull();
    expect(widestFactor(path([0, 0, 1, 1], [0.2, 0.7]))).toBe(0.7);
    expect(widestFactor(path([0, 0, 1, 1]))).toBe(1);
  });

  it('matchWidths drops a list that does not fit and leaves everything else alone', () => {
    const fits = path([0, 0, 1, 1], [1, 2]);
    expect(matchWidths(fits)).toBe(fits);
    const even = path([0, 0, 1, 1]);
    expect(matchWidths(even)).toBe(even);
    const stale = matchWidths(path([0, 0, 1, 1], [1, 2, 3]));
    expect('widths' in stale).toBe(false);
    expect(stale).toEqual(even);
  });
});

describe('flattenWidths', () => {
  it('has the centre line of an even stroke and the mean half-width at the midpoints', () => {
    const xs = [0, 100, 100, 200];
    const ys = [0, 0, 100, 100];
    const line = flattenWidths(xs, ys, [2, 2, 2, 2], VIEW, 0.25);
    const pts = [0, 0, 50, 0];
    flattenQuad(pts, 50, 0, 100, 0, 100, 50, VIEW, 0.25);
    flattenQuad(pts, 100, 50, 100, 100, 150, 100, VIEW, 0.25);
    pts.push(200, 100);
    expect(line.pts).toEqual(pts);
    expect(line.half).toEqual(new Array(pts.length / 2).fill(2));
  });

  it('reaches the width of every input point, on a straight line too', () => {
    const line = flattenWidths([0, 100, 200], [0, 0, 0], [1, 9, 1], VIEW);
    expect(line.pts).toEqual([0, 0, 50, 0, 100, 0, 150, 0, 200, 0]);
    expect(line.half).toEqual([1, 5, 9, 5, 1]);
  });

  it('takes one and two points as they are', () => {
    expect(flattenWidths([], [], [], VIEW)).toEqual({ pts: [], half: [] });
    expect(flattenWidths([3], [4], [5], VIEW)).toEqual({ pts: [3, 4], half: [5] });
    expect(flattenWidths([0, 10], [0, 0], [1, 2], VIEW)).toEqual({ pts: [0, 0, 10, 0], half: [1, 2] });
  });

  it('refines only what shows', () => {
    const away = flattenWidths([5000, 6000, 6000], [5000, 5000, 6000], [1, 9, 1], VIEW);
    expect(away.half.length).toBe(4);
    // Wide enough to reach the view from there, and wide enough to hide all of it.
    expect(flattenWidths([1100, 1500, 1100], [-500, 0, 500], [1, 900, 1], VIEW).half.length).toBeGreaterThan(8);
    expect(flattenWidths([0, 400, 0], [-500, 0, 500], [1e5, 2e5, 1e5], VIEW).half.length).toBe(4);
  });

  it('stops halving a giant stroke whose edge keeps passing by the view', () => {
    // A ring around the view, almost as thick as its radius: without a limit over 300 000 pieces, and with other sizes millions.
    const ring = (n: number, radius: number) => {
      const at = (i: number) => (i / n) * 2 * Math.PI;
      const list = (f: (i: number) => number) => Array.from({ length: n }, (_, i) => f(i));
      return flattenWidths(list((i) => 50 + radius * Math.cos(at(i))), list((i) => 50 + radius * Math.sin(at(i))), list(() => radius - 997), VIEW);
    };
    expect(ring(900, 1.68e9).half.length).toBeLessThan(21_000);
    // A stroke of many points keeps them all.
    expect(ring(30_000, 100).half.length).toBeGreaterThanOrEqual(30_000);
  });
});

// (Many points to check: several times slower on a small server.)
describe('widthsOutline', { timeout: 30_000 }, () => {
  it('is the ink within the tolerance, for random strokes', () => {
    const rnd = seeded(7);
    for (let c = 0; c < 60; c++) {
      const n = 2 + Math.floor(rnd() * 14);
      const step = [0.5, 4, 30, 150][c % 4];
      const lw = [1, 4, 20, 60][Math.floor(rnd() * 4)];
      const xs: number[] = [];
      const ys: number[] = [];
      const half: number[] = [];
      let x = rnd() * 100;
      let y = rnd() * 100;
      for (let i = 0; i < n; i++) {
        xs.push(x);
        ys.push(y);
        half.push((lw / 2) * (0.02 + rnd() * 3.98));
        // Now and then a repeated point (a pen held still).
        if (rnd() < 0.85) {
          x += (rnd() - 0.4) * step;
          y += (rnd() - 0.5) * step;
        }
      }
      const line = flattenWidths(xs, ys, half, VIEW);
      check(line, widthsOutline(line, VIEW), rnd, 200, `stroke ${c}`);
    }
  });

  it('is the ink within the tolerance, for smooth strokes with dense points', () => {
    const rnd = seeded(11);
    for (let c = 0; c < 12; c++) {
      const xs: number[] = [];
      const ys: number[] = [];
      const half: number[] = [];
      const loop = 5 + rnd() * 60;
      for (let i = 0; i <= 80; i++) {
        const t = (i / 80) * 4 * Math.PI;
        xs.push(loop * Math.cos(t) + 6 * t);
        ys.push(loop * Math.sin(t));
        half.push(1 + 9 * (0.5 + 0.5 * Math.sin(t * (1 + c / 3))));
      }
      const line = flattenWidths(xs, ys, half, VIEW);
      const polys = widthsOutline(line, VIEW);
      check(line, polys, rnd, 300, `loop ${c}`);
    }
  });

  it('is the ink within the tolerance, for lines that turn back and discs that nearly hold their neighbours', () => {
    const rnd = seeded(99);
    for (let c = 0; c < 400; c++) {
      const line: WidthLine = { pts: [], half: [] };
      let x = 0;
      let y = 0;
      let r = 1 + rnd() * 30;
      for (let i = Math.floor(rnd() * 7); i >= 0; i--) {
        line.pts.push(x, y);
        line.half.push(r);
        // Half of them on a grid: straight on, right angles, exact reversals.
        const a = c % 2 === 0 ? (Math.floor(rnd() * 8) * Math.PI) / 4 : rnd() * 2 * Math.PI;
        const d = rnd() < 0.1 ? 0 : c % 2 === 0 ? 10 + 10 * Math.floor(rnd() * 3) : rnd() * 40;
        x += Math.cos(a) * d;
        y += Math.sin(a) * d;
        const q = rnd();
        r = Math.max(0.01, q < 0.6 ? r + (q < 0.3 ? d : -d) * (1 - rnd() * 1e-3) : q < 0.7 ? r : rnd() * 40);
      }
      check(line, widthsOutline(line, VIEW), rnd, 40, `line ${c}`);
    }
    // A big disc between two small ones that touch it from inside, on the same side: all of it is there.
    const line = { pts: [9.99, 0, 0, 0, 9.99, 0.01], half: [10, 19.98, 10] };
    check(line, widthsOutline(line, VIEW), rnd, 500, 'big disc');
  });

  it('is one polygon around the ink for an ordinary stroke, without edges through it', () => {
    const t = Array.from({ length: 40 }, (_, i) => i / 39);
    const line = flattenWidths(t.map((v) => 300 * v), t.map((v) => 60 * Math.sin(5 * v)), t.map((v) => 3 + 2 * Math.sin(9 * v)), VIEW);
    const polys = widthsOutline(line, VIEW);
    expect(polys.length).toBe(1);
    for (let i = 0; i < polys[0].length; i += 2) expect(Math.abs(outside(line, polys[0][i], polys[0][i + 1]))).toBeLessThan(WIDTH_TOLERANCE);
  });

  it('degenerate input', () => {
    const one = widthsOutline({ pts: [10, 10], half: [5] }, VIEW);
    expect(one.length).toBe(1);
    expect(area(one[0])).toBeGreaterThan(Math.PI * 25 * 0.95);
    expect(area(one[0])).toBeLessThan(Math.PI * 25);
    // Repeated points, the same or with other widths: the largest disc.
    expect(widthsOutline({ pts: [10, 10, 10, 10, 10, 10], half: [5, 5, 5] }, VIEW)).toEqual(one);
    expect(widthsOutline({ pts: [10, 10, 10, 10, 10, 10], half: [2, 5, 3] }, VIEW)).toEqual(one);
    // A disc inside its neighbour's, first, last and in the middle.
    expect(widthsOutline({ pts: [11, 10, 10, 10, 9, 9], half: [1, 5, 2] }, VIEW)).toEqual(one);
    // Nothing to draw.
    expect(widthsOutline({ pts: [], half: [] }, VIEW)).toEqual([]);
    expect(widthsOutline({ pts: [1, 1, NaN, 2, 3, Infinity], half: [0, 1, 1] }, VIEW)).toEqual([]);
    // One point that cannot be drawn does not cost the others.
    expect(widthsOutline({ pts: [10, 10, NaN, 2], half: [5, 1] }, VIEW)).toEqual(one);
  });

  it('a thin line leaving a blob is not hidden or widened by it', () => {
    const line = { pts: [0, 0, 0, 0, 100, 0], half: [20, 1, 1] };
    const polys = widthsOutline(line, VIEW);
    expect(winding(polys, 15, 0)).toBeGreaterThan(0);
    expect(winding(polys, 60, 0.9)).toBeGreaterThan(0);
    expect(winding(polys, 60, 1.1)).toBe(0);
    check(line, polys, seeded(3), 500);
  });

  it('a hairpin turn has a round end', () => {
    const line = { pts: [0, 0, 100, 0, 0, 0.5], half: [5, 8, 5] };
    const polys = widthsOutline(line, VIEW);
    expect(winding(polys, 107.8, 0)).toBeGreaterThan(0);
    check(line, polys, seeded(4), 500);
  });

  it('leaves out what is out of view and cuts what is huge', () => {
    const clip: Box = { x0: 0, y0: 0, x1: 100, y1: 100 };
    expect(widthsOutline({ pts: [200, 200, 300, 200], half: [5, 90] }, clip)).toEqual([]);
    // A line across the view whose ends are astronomically far away, its half-width going from 10 to 30.
    const far = widthsOutline({ pts: [-1e14, 50, 1e14, 50], half: [10, 30] }, clip);
    expect(far.length).toBe(1);
    for (const v of far[0]) expect(Math.abs(v)).toBeLessThanOrEqual(1e5);
    expect(winding(far, 50, 69.9)).toBeGreaterThan(0);
    expect(winding(far, 50, 70.1)).toBe(0);
    // Only the edge of a gigantic disc crosses the view: it has to be smooth there.
    const edge = widthsOutline({ pts: [-1e9, 50], half: [1e9 + 50] }, clip);
    expect(winding(edge, 49.8, 50)).toBeGreaterThan(0);
    expect(winding(edge, 50.1, 50)).toBe(0);
    // A disc over the whole view.
    expect(widthsOutline({ pts: [0, 0, 1e7, 0], half: [1e6, 1] }, clip)).toEqual([[0, 0, 100, 0, 100, 100, 0, 100]]);
  });

  it('works without a view (the SVG export)', () => {
    const line = flattenWidths([0, 5e5, 1e6], [0, 10, 0], [1, 9, 1], EVERYWHERE);
    const polys = widthsOutline(line, EVERYWHERE);
    for (const p of polys) for (const v of p) expect(Number.isFinite(v)).toBe(true);
    expect(winding(polys, 5e5, 16.4)).toBeGreaterThan(0);
    expect(winding(polys, 5e5, 16.6)).toBe(0);
  });
});
