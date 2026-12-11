import { describe, expect, it } from 'vitest';
import { constrainAxis, dragRect, snapToAngle, wheelPixels, wheelZoomFactor } from '../src/tools/math';

describe('dragRect', () => {
  it('normalises any drag direction', () => {
    expect(dragRect({ x: 10, y: 10 }, { x: 0, y: 4 }, false, false)).toEqual({ x: 0, y: 4, w: 10, h: 6 });
  });
  it('square keeps the drag quadrant', () => {
    expect(dragRect({ x: 0, y: 0 }, { x: -2, y: 5 }, true, false)).toEqual({ x: -5, y: 0, w: 5, h: 5 });
  });
  it('from centre', () => {
    expect(dragRect({ x: 0, y: 0 }, { x: 2, y: 1 }, false, true)).toEqual({ x: -2, y: -1, w: 4, h: 2 });
  });
  it('works at extreme scales', () => {
    const r = dragRect({ x: 1e-9, y: 1e-9 }, { x: 3e-9, y: 2e-9 }, false, false);
    expect(r.w).toBeCloseTo(2e-9, 20);
    expect(r.h).toBeCloseTo(1e-9, 20);
  });
});

describe('snapToAngle', () => {
  it('snaps to 15 degree steps and keeps the length', () => {
    const p = snapToAngle({ x: 0, y: 0 }, { x: 10, y: 1 });
    expect(p.y).toBeCloseTo(0);
    expect(p.x).toBeCloseTo(Math.hypot(10, 1));
  });
  it('is scale independent', () => {
    const p = snapToAngle({ x: 0, y: 0 }, { x: 1e-10, y: 0.95e-10 });
    expect(p.x).toBeCloseTo(p.y, 20);
  });
  it('returns the point for a zero length', () => {
    expect(snapToAngle({ x: 1, y: 1 }, { x: 1, y: 1 })).toEqual({ x: 1, y: 1 });
  });
});

describe('constrainAxis', () => {
  it('keeps the dominant axis', () => {
    expect(constrainAxis(5, -2)).toEqual([5, 0]);
    expect(constrainAxis(1, -2)).toEqual([0, -2]);
  });
});

describe('wheel', () => {
  it('normalises delta modes and NaN', () => {
    expect(wheelPixels(1, 2, 1, 800)).toEqual([16, 32]);
    expect(wheelPixels(0, 1, 2, 800)).toEqual([0, 800]);
    expect(wheelPixels(NaN, 3, 0, 800)).toEqual([0, 3]);
  });
  it('one mouse notch zooms ~15-20%', () => {
    const f = wheelZoomFactor(-100);
    expect(f).toBeGreaterThan(1.15);
    expect(f).toBeLessThan(1.2);
    expect(wheelZoomFactor(100)).toBeCloseTo(1 / f);
  });
  it('small pinch deltas are continuous and absurd deltas are clamped', () => {
    expect(wheelZoomFactor(-2)).toBeCloseTo(Math.exp(0.02));
    expect(wheelZoomFactor(-1e9)).toBe(wheelZoomFactor(-120));
    expect(wheelZoomFactor(NaN)).toBe(1);
  });
});
