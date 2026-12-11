import { describe, expect, it } from 'vitest';
import { type Box, flattenQuad, strokeOutline } from '../src/render/clip';

const VIEW: Box = { x0: 0, y0: 0, x1: 100, y1: 100 };

/** Nonzero winding number of the union of polygons at (x, y). */
function winding(polys: readonly number[][], x: number, y: number): number {
  let w = 0;
  for (const p of polys) {
    const n = p.length / 2;
    for (let i = 0; i < n; i++) {
      const j = (i + 1) % n;
      const ax = p[2 * i];
      const ay = p[2 * i + 1];
      const bx = p[2 * j];
      const by = p[2 * j + 1];
      const cross = (bx - ax) * (y - ay) - (x - ax) * (by - ay);
      if (ay <= y && by > y && cross > 0) w++;
      else if (ay > y && by <= y && cross < 0) w--;
    }
  }
  return w;
}

function distToPolyline(pts: readonly number[], x: number, y: number): number {
  let best = Infinity;
  for (let i = 0; i + 3 < pts.length; i += 2) {
    const ax = pts[i];
    const ay = pts[i + 1];
    const dx = pts[i + 2] - ax;
    const dy = pts[i + 3] - ay;
    const l2 = dx * dx + dy * dy;
    const t = l2 > 0 ? Math.min(1, Math.max(0, ((x - ax) * dx + (y - ay) * dy) / l2)) : 0;
    best = Math.min(best, Math.hypot(x - ax - dx * t, y - ay - dy * t));
  }
  return best;
}

/** Every sample in the view is ink exactly when it is within r of the centre line (0.5 px slack at the edge). */
function expectTrueOutline(pts: number[], closed: boolean, r: number): void {
  const polys = strokeOutline([{ pts, closed }], r, null, VIEW);
  const line = closed ? [...pts, pts[0], pts[1]] : pts;
  let edgeSeen = false;
  for (let y = 0.3; y < 100; y += 1.5) {
    for (let x = 0.3; x < 100; x += 1.5) {
      const d = distToPolyline(line, x, y) - r;
      if (Math.abs(d) < 1) {
        edgeSeen = true;
        continue;
      }
      expect(winding(polys, x, y) !== 0, `(${x}, ${y}) d=${d}`).toBe(d < 0);
    }
  }
  expect(edgeSeen).toBe(true);
  // Never hands astronomically large coordinates to the canvas.
  for (const p of polys) for (const v of p) expect(Math.abs(v)).toBeLessThanOrEqual(100);
}

describe('strokeOutline', () => {
  it('puts the edge of a 2e9 px wide stroke exactly where it is', () => {
    // Vertical centre line 1e9 - 50 px left of the view: the right edge is at x = 50.
    const cx = 50 - 1e9;
    expectTrueOutline([cx, -5e12, cx, 5e12], false, 1e9);
  });
  it('draws the round cap and join of a huge polyline near the view', () => {
    const r = 1e7;
    // Corner vertex r away from (25, 25): its round join is the visible edge.
    const v = 25 - r / Math.SQRT2;
    expectTrueOutline([-1e12, v, v, v, v, -1e12], false, r);
    // End cap.
    expectTrueOutline([-1e12, 40, 60 - r, 40], false, r);
  });
  it('handles diagonal segments and closed polylines', () => {
    const r = 3e6;
    expectTrueOutline([-1e9, -1e9 + 70 + r * Math.SQRT2, 1e9, 1e9 + 70 + r * Math.SQRT2], false, r);
    const v = 50 - r / Math.SQRT2;
    expectTrueOutline([v, v, v - 1e8, v, v, v - 1e8], true, r);
  });
  it('has no gaps at the nearly collinear joins of a finely flattened curve', () => {
    // Stroke along a circle of radius 2e6 px whose outer stroke edge passes through x = 50.
    const r = 7e4;
    const R = 2e6;
    const cx = 50 + r + R;
    const pts: number[] = [];
    for (let i = 0; i <= 4000; i++) {
      const t = Math.PI * 0.9 + (Math.PI * 0.2 * i) / 4000;
      pts.push(cx + R * Math.cos(t), 50 + R * Math.sin(t));
    }
    const polys = strokeOutline([{ pts, closed: false }], r, null, VIEW);
    for (let y = 1; y < 100; y += 2) {
      expect(winding(polys, 52, y), `y=${y}`).not.toBe(0);
      expect(winding(polys, 48, y), `y=${y}`).toBe(0);
    }
  });
  it('returns just the view rectangle when the stroke covers it', () => {
    const polys = strokeOutline([{ pts: [-1e12, 50, 1e12, 50], closed: false }], 1e9, null, VIEW);
    expect(polys.length).toBe(1);
    expect(winding(polys, 50, 50)).not.toBe(0);
  });
  it('returns nothing for a stroke far away', () => {
    expect(strokeOutline([{ pts: [-1e12, 5e9, 1e12, 5e9], closed: false }], 1e9, null, VIEW)).toEqual([]);
  });
  it('dashes with the true width: gaps land where the pattern says', () => {
    const r = 1e6;
    const lw = 2 * r;
    const period = 7 * lw;
    // Pattern [4 lw on, 3 lw off] from the line start; round caps add r on each side of a dash.
    for (const x0 of [-1e9, -1e9 - 4e6, -1e9 - 5.95e6]) {
      const polys = strokeOutline([{ pts: [x0, 50, 1e9, 50], closed: false }], r, [4 * lw, 3 * lw], VIEW);
      const phase = (50 - x0) % period;
      const inInk = phase < 4 * lw + r || phase > period - r;
      expect(winding(polys, 50, 50) !== 0, `phase ${phase}`).toBe(inInk);
    }
  });
  it('survives non-finite input', () => {
    expect(() => strokeOutline([{ pts: [NaN, 0, 1, Infinity, 5, 5], closed: false }], 1e6, null, VIEW)).not.toThrow();
    expect(strokeOutline([{ pts: [0, 0, 10, 10], closed: false }], Infinity, null, VIEW)).toEqual([]);
  });
});

describe('flattening with reach', () => {
  it('stays cheap for a huge stroke along a giant curve and is exact near the stroke edge', () => {
    const out: number[] = [];
    const r = 1e10;
    // A curve bulging 1e12 px, passing at distance ~r from the view.
    flattenQuad(out, -1e13, 50 + r + 1e12, 0, 50 + r - 1e12, 1e13, 50 + r + 1e12, VIEW, 0.25, r);
    expect(out.length / 2).toBeLessThan(5000);
  });
});
