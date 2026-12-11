import { describe, expect, it } from 'vitest';
import {
  clampZoom,
  fitRect,
  formatZoom,
  panBy,
  screenToWorld,
  stepZoom,
  visibleWorldRect,
  worldRectToScreen,
  worldToScreen,
  zoomAt,
} from '../src/core/camera';
import { MAX_ZOOM, MIN_ZOOM } from '../src/core/constants';

const rel = (a: number, b: number) => Math.abs(a - b) / Math.max(Math.abs(a), Math.abs(b), Number.MIN_VALUE);

describe('camera transforms', () => {
  it('clampZoom', () => {
    expect(clampZoom(2)).toBe(2);
    expect(clampZoom(1e20)).toBe(MAX_ZOOM);
    expect(clampZoom(1e-20)).toBe(MIN_ZOOM);
    expect(clampZoom(NaN)).toBe(1);
    expect(clampZoom(0)).toBe(1);
    expect(clampZoom(-5)).toBe(1);
    expect(clampZoom(Infinity)).toBe(1);
  });
  it('world <-> screen round trip at extreme zooms', () => {
    for (const z of [1e-10, 1, 1e10]) {
      const cam = { x: 3 / z, y: -7 / z, z };
      const w = { x: 123.4 / z, y: -56.7 / z };
      const s = worldToScreen(cam, w);
      expect(s.x).toBeCloseTo(120.4, 6);
      expect(s.y).toBeCloseTo(-49.7, 6);
      const back = screenToWorld(cam, s);
      expect(rel(back.x, w.x)).toBeLessThan(1e-9);
      expect(rel(back.y, w.y)).toBeLessThan(1e-9);
    }
  });
  it('worldRectToScreen / visibleWorldRect', () => {
    const cam = { x: 10, y: 20, z: 2 };
    expect(worldRectToScreen(cam, { x: 10, y: 20, w: 5, h: 5 })).toEqual({ x: 0, y: 0, w: 10, h: 10 });
    expect(visibleWorldRect(cam, { w: 800, h: 600 })).toEqual({ x: 10, y: 20, w: 400, h: 300 });
  });
  it('panBy moves content with the pointer', () => {
    const cam = panBy({ x: 0, y: 0, z: 1e-10 }, 50, -20);
    const s = worldToScreen(cam, { x: 0, y: 0 });
    expect(s.x).toBeCloseTo(50, 6);
    expect(s.y).toBeCloseTo(-20, 6);
    expect(panBy(cam, NaN, 0)).toEqual(cam);
  });
  it('zoomAt keeps the anchor fixed', () => {
    for (const z0 of [1e-10, 1, 1e10]) {
      const cam = { x: 5 / z0, y: 9 / z0, z: z0 };
      const anchor = { x: 321, y: 123 };
      const before = screenToWorld(cam, anchor);
      const next = zoomAt(cam, anchor, z0 * 7.3);
      expect(next.z).toBeCloseTo(z0 * 7.3, 0);
      const after = screenToWorld(next, anchor);
      expect(rel(after.x, before.x)).toBeLessThan(1e-9);
      expect(rel(after.y, before.y)).toBeLessThan(1e-9);
    }
    expect(zoomAt({ x: 0, y: 0, z: 1 }, { x: 0, y: 0 }, 1e30).z).toBe(MAX_ZOOM);
  });
});

describe('fitRect', () => {
  const vp = { w: 800, h: 600 };
  it('centres and fits with padding', () => {
    const cam = fitRect({ x: 0, y: 0, w: 1000, h: 100 }, vp, 50);
    expect(cam.z).toBeCloseTo(0.7, 12);
    const c = worldToScreen(cam, { x: 500, y: 50 });
    expect(c.x).toBeCloseTo(400, 9);
    expect(c.y).toBeCloseTo(300, 9);
  });
  it('fits tiny and huge rects (no absolute limits)', () => {
    const tiny = fitRect({ x: 1e-9, y: 1e-9, w: 1e-9, h: 1e-9 }, vp, 0);
    expect(rel(tiny.z, 600 / 1e-9)).toBeLessThan(1e-9);
    const huge = fitRect({ x: 0, y: 0, w: 1e12, h: 1e12 }, vp, 0);
    expect(rel(huge.z, 600 / 1e12)).toBeLessThan(1e-9);
  });
  it('respects maxZoom and degenerate rects', () => {
    expect(fitRect({ x: 0, y: 0, w: 1, h: 1 }, vp, 0, { maxZoom: 1 }).z).toBe(1);
    const d = fitRect({ x: 10, y: 20, w: 0, h: 0 }, vp, 10, { fallbackZoom: 4 });
    expect(d.z).toBe(4);
    const c = worldToScreen(d, { x: 10, y: 20 });
    expect(c.x).toBeCloseTo(400, 9);
    expect(c.y).toBeCloseTo(300, 9);
    // Only one zero extent: fit the other axis.
    expect(fitRect({ x: 0, y: 0, w: 400, h: 0 }, vp, 0).z).toBeCloseTo(2, 12);
  });
});

describe('stepZoom', () => {
  it('steps by ~1.25 and lands on exactly 1', () => {
    expect(stepZoom(1, 1)).toBeCloseTo(1.25, 12);
    expect(stepZoom(1, -1)).toBeCloseTo(0.8, 12);
    expect(stepZoom(0.9, 1)).toBe(1);
    expect(stepZoom(1.1, -1)).toBe(1);
    expect(stepZoom(stepZoom(1, 1), -1)).toBe(1);
  });
  it('is monotonic and reversible across the whole range', () => {
    for (const z of [1e-11, 3.7e-6, 0.42, 1, 13, 9.9e9]) {
      const up = stepZoom(z, 1);
      const down = stepZoom(z, -1);
      expect(up).toBeGreaterThan(z);
      expect(down).toBeLessThan(z);
      expect(rel(stepZoom(up, -1), z)).toBeLessThan(0.25);
      // On-grid values round trip exactly (relative).
      expect(rel(stepZoom(stepZoom(up, 1), -1), up)).toBeLessThan(1e-9);
    }
    expect(stepZoom(MAX_ZOOM, 1)).toBe(MAX_ZOOM);
    expect(stepZoom(MIN_ZOOM, -1)).toBe(MIN_ZOOM);
    expect(stepZoom(NaN, 1)).toBeCloseTo(1.25, 12);
  });
});

describe('formatZoom', () => {
  it('formats common levels', () => {
    expect(formatZoom(1)).toBe('100%');
    expect(formatZoom(0.25)).toBe('25%');
    expect(formatZoom(12.5)).toBe('1,250%');
    expect(formatZoom(9999)).toBe('999,900%');
  });
  it('uses compact forms at the extremes', () => {
    expect(formatZoom(32000)).toBe('3.2M%');
    expect(formatZoom(4.5e7)).toBe('4.5B%');
    expect(formatZoom(1e12)).toBe('100T%');
    expect(formatZoom(0.00004)).toBe('0.004%');
    expect(formatZoom(1.5e-9)).toBe('1.5e-7%');
    expect(formatZoom(1e-12)).toBe('1e-10%');
    expect(formatZoom(NaN)).toBe('100%');
  });
});
