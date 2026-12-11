import { describe, expect, it } from 'vitest';
import { MAX_EXPORT_DIMENSION, MAX_EXPORT_PIXELS } from '../src/core/constants';
import { contentBounds } from '../src/core/elements';
import { Store } from '../src/core/store';
import { autoCrop, beginExport, endExport, exportBaseScale, exportPixelSize, pdfPageSize } from '../src/io/export';
import { rect } from './helpers';

describe('autoCrop', () => {
  it('is null for an empty board', () => {
    expect(autoCrop([])).toBeNull();
  });

  it('pads the content bounds by 4% of the longer side', () => {
    const els = [rect('a', 0, 0, 100, 50), rect('b', 200, 100, 100, 50)];
    const b = contentBounds(els);
    expect(b).not.toBeNull();
    if (!b) return;
    const crop = autoCrop(els);
    const pad = Math.max(b.w, b.h) * 0.04;
    expect(crop).toEqual({ x: b.x - pad, y: b.y - pad, w: b.w + 2 * pad, h: b.h + 2 * pad });
  });

  it('scales with the content at extreme sizes', () => {
    for (const s of [1e-9, 1, 1e9]) {
      const el = { ...rect('a', 5 * s, 5 * s, 10 * s, 5 * s), style: { ...rect('x').style, strokeWidth: 0.1 * s } };
      const crop = autoCrop([el]);
      expect(crop).not.toBeNull();
      if (!crop) continue;
      // Relative padding: same proportions at every scale.
      expect(crop.w / s).toBeCloseTo(10.1 * 1.08, 6);
      expect(crop.x / s).toBeCloseTo(5 - 0.05 - 10.1 * 0.04, 6);
    }
  });
});

describe('exportPixelSize', () => {
  it('returns the plain size when within limits', () => {
    expect(exportPixelSize({ x: 0, y: 0, w: 400, h: 300 }, 2)).toEqual({ width: 800, height: 600, scale: 2, limited: false });
  });

  it('honours the per-side limit and keeps the aspect ratio', () => {
    const r = exportPixelSize({ x: 0, y: 0, w: 40000, h: 1000 }, 1);
    expect(r.limited).toBe(true);
    expect(r.width).toBe(MAX_EXPORT_DIMENSION);
    expect(r.height).toBe(Math.round(MAX_EXPORT_DIMENSION / 40));
    expect(r.scale).toBeCloseTo(MAX_EXPORT_DIMENSION / 40000, 12);
  });

  it('honours the total pixel limit', () => {
    const r = exportPixelSize({ x: 0, y: 0, w: 10000, h: 10000 }, 1);
    expect(r.limited).toBe(true);
    expect(r.width * r.height).toBeLessThanOrEqual(MAX_EXPORT_PIXELS);
    expect(r.width).toBe(r.height);
    expect(r.width).toBeGreaterThan(7990);
  });

  it('handles extreme world sizes', () => {
    const tiny = exportPixelSize({ x: 1e-3, y: 0, w: 1e-9, h: 0.5e-9 }, 1e12);
    expect(tiny).toEqual({ width: 1000, height: 500, scale: 1e12, limited: false });

    const tinyLowZoom = exportPixelSize({ x: 0, y: 0, w: 1e-9, h: 1e-9 }, 1);
    expect(tinyLowZoom.width).toBe(1);
    expect(tinyLowZoom.height).toBe(1);

    const huge = exportPixelSize({ x: -5e8, y: 0, w: 1e9, h: 5e8 }, 1);
    expect(huge.limited).toBe(true);
    expect(huge.width / huge.height).toBeCloseTo(2, 3);
    expect(huge.width).toBeGreaterThan(11000);
    expect(huge.width * huge.height).toBeLessThanOrEqual(MAX_EXPORT_PIXELS);

    const hugeAtDeepZoom = exportPixelSize({ x: 0, y: 0, w: 1e9, h: 1e9 }, 1e12);
    expect(hugeAtDeepZoom.limited).toBe(true);
    expect(hugeAtDeepZoom.width * hugeAtDeepZoom.height).toBeLessThanOrEqual(MAX_EXPORT_PIXELS);

    const overflow = exportPixelSize({ x: 0, y: 0, w: 1e300, h: 1e300 }, 1e12);
    expect(Number.isFinite(overflow.scale)).toBe(true);
    expect(overflow.width).toBeGreaterThan(0);
    expect(overflow.width * overflow.height).toBeLessThanOrEqual(MAX_EXPORT_PIXELS);
  });

  it('never returns less than 1 x 1 or NaN', () => {
    for (const crop of [
      { x: 0, y: 0, w: 0, h: 0 },
      { x: 0, y: 0, w: Number.NaN, h: 10 },
      { x: 0, y: 0, w: 1e9, h: 0 },
    ]) {
      const r = exportPixelSize(crop, 1);
      expect(r.width).toBeGreaterThanOrEqual(1);
      expect(r.height).toBeGreaterThanOrEqual(1);
      expect(Number.isFinite(r.scale)).toBe(true);
    }
    expect(exportPixelSize({ x: 0, y: 0, w: 10, h: 10 }, Number.NaN).width).toBe(10);
  });
});

describe('pdfPageSize', () => {
  it('converts CSS px to points', () => {
    expect(pdfPageSize({ x: 0, y: 0, w: 800, h: 600 }, 1)).toEqual({ widthPt: 600, heightPt: 450 });
  });

  it('clamps uniformly into the PDF limits', () => {
    const big = pdfPageSize({ x: 0, y: 0, w: 1e9, h: 5e8 }, 1);
    expect(big).toEqual({ widthPt: 14400, heightPt: 7200 });
    const small = pdfPageSize({ x: 0, y: 0, w: 2e-9, h: 1e-9 }, 1);
    expect(small.heightPt).toBeCloseTo(3, 9);
    expect(small.widthPt).toBeCloseTo(6, 9);
  });
});

describe('export session camera', () => {
  function board(camera: { x: number; y: number; z: number }): Store {
    const s = new Store();
    s.setViewport({ w: 1280, h: 800 });
    s.addElements([rect('a', 0, 0, 120, 80), rect('b', 40, 100, 60, 20)]);
    s.commit();
    s.setCamera(camera);
    return s;
  }

  it('restores the camera exactly on cancel and keeps 1x stable across sessions', () => {
    const s = board({ x: -500, y: -300, z: 1 });
    const before = { ...s.camera };
    beginExport(s);
    expect(s.mode).toBe('export');
    expect(s.camera.z).not.toBe(1); // small content: export mode zooms in to frame it
    const firstBase = exportBaseScale();
    const firstSize = exportPixelSize(s.crop ?? { x: 0, y: 0, w: 1, h: 1 }, firstBase);
    endExport(s);
    expect(s.mode).toBe('board');
    expect(s.camera).toEqual(before);
    beginExport(s);
    expect(exportBaseScale()).toBe(firstBase);
    expect(exportPixelSize(s.crop ?? { x: 0, y: 0, w: 1, h: 1 }, exportBaseScale())).toEqual(firstSize);
    endExport(s);
    expect(s.camera).toEqual(before);
  });

  it('restores a deep-zoom camera', () => {
    const deep = { x: 3.123456789, y: 4.987654321, z: 652530 };
    const s = board(deep);
    const before = { ...s.camera };
    beginExport(s);
    expect(s.camera.z).toBeLessThan(100);
    expect(exportBaseScale()).toBe(before.z);
    endExport(s);
    expect(s.camera).toEqual(before);
  });
});
