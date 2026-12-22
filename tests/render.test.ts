import { describe, expect, it } from 'vitest';
import {
  clipPolygon,
  clipPolyline,
  clipSegment,
  exceedsLimit,
  flattenArc,
  flattenQuad,
  type Box,
} from '../src/render/clip';
import { levelFor, levelSize } from '../src/render/images';
import { createCanvas } from '@napi-rs/canvas';
import { createPath, defaultPrefs } from '../src/core/elements';
import type { PathElement, Style, ThemeName, WBElement } from '../src/core/types';
import type { ImageCache } from '../src/render/images';
import { type Ctx2D, drawnStarts, renderScene } from '../src/render/renderer';

const VIEW: Box = { x0: 0, y0: 0, x1: 100, y1: 100 };

describe('clipSegment', () => {
  it('returns the full range for a segment inside', () => {
    expect(clipSegment(10, 10, 90, 90, VIEW)).toEqual([0, 1]);
  });
  it('clips a segment crossing the box', () => {
    const r = clipSegment(-100, 50, 200, 50, VIEW);
    expect(r).not.toBeNull();
    if (!r) return;
    expect(-100 + 300 * r[0]).toBeCloseTo(0);
    expect(-100 + 300 * r[1]).toBeCloseTo(100);
  });
  it('rejects a segment outside', () => {
    expect(clipSegment(-10, -10, -5, 200, VIEW)).toBeNull();
    expect(clipSegment(200, 0, 300, 100, VIEW)).toBeNull();
  });
  it('handles astronomically long segments', () => {
    const r = clipSegment(-1e15, 40, 1e15, 40, VIEW);
    expect(r).not.toBeNull();
  });
});

describe('clipPolyline', () => {
  it('chains consecutive visible segments and tracks dash offsets', () => {
    const pieces = clipPolyline([-50, 50, 50, 50, 50, 150, 50, 300, 150, 300, 50, 20, -40, 20], false, VIEW);
    expect(pieces.length).toBe(2);
    expect(pieces[0].pts).toEqual([0, 50, 50, 50, 50, 100]);
    expect(pieces[0].offset).toBeCloseTo(50);
    // The diagonal enters the box and continues into the last (chained) segment.
    expect(pieces[1].pts.length).toBe(6);
    expect(pieces[1].pts.slice(-2)).toEqual([0, 20]);
  });
  it('returns nothing for an invisible polyline', () => {
    expect(clipPolyline([-1e9, -1e9, 1e9, -1e9], false, VIEW)).toEqual([]);
  });
  it('clips the closing edge of a closed polyline', () => {
    const pieces = clipPolyline([-1e12, 50, -1e12, -1e12, 1e12, -1e12, 1e12, 50], true, VIEW);
    expect(pieces.length).toBe(1);
    expect(pieces[0].pts[1]).toBe(50);
    expect(pieces[0].pts[3]).toBe(50);
  });
});

describe('clipPolygon', () => {
  it('keeps a polygon inside untouched', () => {
    expect(clipPolygon([10, 10, 90, 10, 50, 90], VIEW)).toEqual([10, 10, 90, 10, 50, 90]);
  });
  it('turns a huge covering polygon into the box', () => {
    const out = clipPolygon([-1e15, -1e15, 1e15, -1e15, 1e15, 1e15, -1e15, 1e15], VIEW);
    const xs = out.filter((_, i) => i % 2 === 0);
    const ys = out.filter((_, i) => i % 2 === 1);
    expect(Math.min(...xs)).toBe(0);
    expect(Math.max(...xs)).toBe(100);
    expect(Math.min(...ys)).toBe(0);
    expect(Math.max(...ys)).toBe(100);
  });
  it('produces exactly straight edges for a huge rect whose edge crosses the view', () => {
    const out = clipPolygon([-1e15, 37.25, 1e15, 37.25, 1e15, 1e15, -1e15, 1e15], VIEW);
    const ys = out.filter((_, i) => i % 2 === 1);
    expect(Math.min(...ys)).toBe(37.25);
  });
  it('returns [] when the polygon misses the box', () => {
    expect(clipPolygon([200, 200, 300, 200, 300, 300], VIEW)).toEqual([]);
  });
});

describe('flattening', () => {
  it('flattens a small circle within tolerance', () => {
    const out: number[] = [];
    const r = 40;
    flattenArc(out, 50, 50, r, 0, 0, r, 0, Math.PI * 2, VIEW, 0.25);
    expect(out.length / 2).toBeGreaterThan(16);
    for (let i = 0; i < out.length; i += 2) {
      expect(Math.hypot(out[i] - 50, out[i + 1] - 50)).toBeCloseTo(r, 6);
    }
    expect(out[out.length - 2]).toBeCloseTo(90);
  });
  it('only refines the visible part of a gigantic ellipse', () => {
    const out: number[] = [];
    const R = 1e12;
    // Circle whose leftmost edge passes through the view at x = 50.
    flattenArc(out, 50 + R, 50, R, 0, 0, R, 0, Math.PI * 2, VIEW, 0.25);
    expect(out.length / 2).toBeLessThan(1000);
    // Near the view, consecutive points must be close to the true circle.
    for (let i = 0; i < out.length; i += 2) {
      const x = out[i];
      const y = out[i + 1];
      if (Math.abs(y - 50) < 1000 && Math.abs(x) < 1000) {
        expect(Math.abs(x - 50)).toBeLessThan(1);
      }
    }
  });
  it('flattens a quadratic curve and ends at its end point', () => {
    const out: number[] = [];
    flattenQuad(out, 0, 0, 50, 100, 100, 0, VIEW, 0.25);
    expect(out.length / 2).toBeGreaterThan(4);
    expect(out.slice(-2)).toEqual([100, 0]);
  });
  it('uses a single chord for an invisible curve', () => {
    const out: number[] = [];
    flattenQuad(out, 1e9, 1e9, 2e9, 3e9, 3e9, 1e9, VIEW, 0.25);
    expect(out).toEqual([3e9, 1e9]);
  });
  it('survives non-finite input', () => {
    const out: number[] = [];
    flattenArc(out, NaN, 0, 1, 0, 0, 1, 0, Math.PI, VIEW);
    flattenQuad(out, NaN, 0, 1, 1, 2, 2, VIEW);
    expect(out.length).toBeGreaterThan(0);
  });
});

describe('exceedsLimit', () => {
  it('detects huge and non-finite coordinates', () => {
    expect(exceedsLimit([0, 1, 2, 3])).toBe(false);
    expect(exceedsLimit([0, 2e5])).toBe(true);
    expect(exceedsLimit([0, NaN])).toBe(true);
  });
});

describe('image level of detail', () => {
  it('keeps full resolution when no size is given or the image is magnified', () => {
    expect(levelFor(4000, 3000, null)).toBe(0);
    expect(levelFor(4000, 3000, { width: 4000, height: 3000 })).toBe(0);
    expect(levelFor(4000, 3000, { width: 2500, height: 1875 })).toBe(0);
    expect(levelFor(4000, 3000, { width: 1e9, height: 1e9 })).toBe(0);
  });
  it('picks the smallest power-of-two level still at least the on-screen size', () => {
    // 4000 / 2^k >= 100 -> k = 5 (125 px); k = 6 would be 63 px < 100.
    const k = levelFor(4000, 3000, { width: 100, height: 75 });
    expect(k).toBe(5);
    const l = levelSize(4000, 3000, k);
    expect(l.width).toBeGreaterThanOrEqual(100);
    expect(l.height).toBeGreaterThanOrEqual(75);
    expect(levelSize(4000, 3000, k + 1).width).toBeLessThan(100);
  });
  it('uses the larger requirement of both axes (stretched elements)', () => {
    const k = levelFor(4000, 3000, { width: 100, height: 1500 });
    expect(levelSize(4000, 3000, k).height).toBeGreaterThanOrEqual(1500);
    expect(k).toBe(1);
  });
  it('never goes below a few px and survives odd input', () => {
    expect(levelSize(4000, 3000, levelFor(4000, 3000, { width: 0.001, height: 0.001 })).height).toBeGreaterThanOrEqual(8);
    expect(levelFor(4000, 3000, { width: NaN, height: 10 })).toBe(0);
    expect(levelFor(5, 5, { width: 1, height: 1 })).toBe(0);
  });
});

describe('pixelEdges (F1: per-pixel raster drawing without seams)', async () => {
  const { pixelEdges } = await import('../src/render/renderer');
  it('gives neighbours one shared whole-pixel edge: no gaps, no overlaps', () => {
    for (const [start, step, scale] of [[-123.37, 31.7, 1], [-5e3 + 0.3, 47.123, 1.25], [0.49, 6.01, 2], [-1e14, 3e12, 2]] as const) {
      const e = pixelEdges(start, step, 0, 40, -900, 900, scale, 720);
      for (const v of e) expect(Number.isInteger(v)).toBe(true);
      for (let i = 1; i < e.length; i++) expect(e[i]).toBeGreaterThanOrEqual(e[i - 1]);
      // Edges sit within half a pixel of the true (clamped) position.
      for (let i = 0; i < e.length; i++) {
        const exact = scale * (Math.min(900, Math.max(-900, start + step * i)) + 720);
        expect(Math.abs(e[i] - exact)).toBeLessThanOrEqual(0.5);
      }
    }
  });
});

describe('drawnStarts (text beside a formula keeps its space)', () => {
  it('moves each part by what the text before it is drawn wider than it was measured', () => {
    // "should be " measured 100 wide but drawn 106 wide, then a formula, then more text.
    const parts = [
      { x: 0, width: 100 },
      { x: 100, width: 20 },
      { x: 120, width: 50 },
      { x: 170, width: 30 },
    ];
    expect(drawnStarts(parts, [106, 20, 53, 30])).toEqual({ starts: [0, 106, 126, 179], grown: 9 });
    // Drawn as measured: nothing moves. Drawn narrower: what follows closes up, by the same rule.
    expect(drawnStarts(parts, [100, 20, 50, 30])).toEqual({ starts: [0, 100, 120, 170], grown: 0 });
    expect(drawnStarts(parts, [97, 20, 50, 30]).starts).toEqual([0, 97, 117, 167]);
    // A width that could not be measured leaves the layout's.
    expect(drawnStarts(parts, [NaN, 20, 50, 30])).toEqual({ starts: [0, 100, 120, 170], grown: 0 });
    expect(drawnStarts([], [])).toEqual({ starts: [], grown: 0 });
  });
});

describe('strokes of varying width (PathElement.widths)', () => {
  const W = 240;
  const H = 120;
  const NO_IMAGES = null as unknown as ImageCache;
  interface Look {
    readonly z?: number;
    readonly x?: number;
    readonly y?: number;
    readonly theme?: ThemeName;
    readonly ratio?: number;
  }
  /** The board's pixels, drawn by the real renderer on the canvas library the server uses. */
  function draw(els: readonly WBElement[], { z = 1, x = 0, y = 0, theme = 'light', ratio = 1 }: Look = {}): Uint8ClampedArray {
    const canvas = createCanvas(W * ratio, H * ratio);
    const ctx = canvas.getContext('2d');
    renderScene(ctx as unknown as Ctx2D, els, { x, y, z }, { w: W, h: H }, { theme, pixelRatio: ratio, images: NO_IMAGES, editingId: null });
    return ctx.getImageData(0, 0, W * ratio, H * ratio).data;
  }
  /** Rows of a column that are at least half ink (black on nothing). */
  function thickness(px: Uint8ClampedArray, col: number): number {
    let sum = 0;
    for (let row = 0; row < H; row++) sum += px[(row * W + col) * 4 + 3] / 255;
    return sum;
  }
  const P = (px: number, py: number) => ({ x: px, y: py });
  const path = (over: Partial<Style> = {}, highlighter = false): PathElement =>
    createPath([P(20, 60), P(70, 60), P(120, 60), P(170, 60), P(220, 60)], { ...defaultPrefs(), stroke: '#000000', strokeWidth: 10, ...over }, highlighter);
  const wide = [0.4, 0.4, 1.2, 3, 3];

  it('is as thick as its widths say, everywhere along the stroke', () => {
    const px = draw([{ ...path(), widths: wide }]);
    expect(thickness(px, 40)).toBeCloseTo(4, 0);
    expect(thickness(px, 200)).toBeCloseTo(30, 0);
    expect(thickness(px, 145)).toBeGreaterThan(17);
    expect(thickness(px, 145)).toBeLessThan(25);
    // Round ends: 2 to the left of the first point, 15 to the right of the last.
    expect(thickness(px, 17)).toBeLessThan(0.5);
    expect(thickness(px, 233)).toBeGreaterThan(8);
    expect(thickness(px, 236)).toBeLessThan(0.5);
  });

  it('is painted once: no darker seams in a stroke that is see-through', () => {
    const px = draw([{ ...path({ opacity: 0.5 }), widths: wide }]);
    let max = 0;
    for (let i = 3; i < px.length; i += 4) max = Math.max(max, px[i]);
    expect(max).toBeGreaterThan(125);
    expect(max).toBeLessThan(130);
  });

  it('has no light lines inside the ink where its pieces meet', () => {
    // Loops with dense points, magnified: 1 to 18 px wide.
    const t = Array.from({ length: 90 }, (_, i) => (i / 89) * 6 * Math.PI);
    const el = createPath(t.map((a) => P(5 * a + 12 * Math.sin(a), 14 * Math.cos(a))), { ...defaultPrefs(), stroke: '#000000', strokeWidth: 2 }, false);
    const px = draw([{ ...el, widths: t.map((a) => 1.1 + 0.9 * Math.sin(a)) }], { z: 4, x: 20, y: -15 });
    const alpha = (x: number, y: number): number => px[(y * W + x) * 4 + 3];
    let inside = 0;
    for (let y = 2; y < H - 2; y++) {
      for (let x = 2; x < W - 2; x++) {
        // Ink two pixels away on opposite sides, both ways: this pixel is ink as well.
        if (alpha(x - 2, y) < 255 || alpha(x + 2, y) < 255 || alpha(x, y - 2) < 255 || alpha(x, y + 2) < 255) continue;
        inside++;
        expect(alpha(x, y), `${x}, ${y}`).toBe(255);
      }
    }
    expect(inside).toBeGreaterThan(1000);
  });

  it('widths that are all the same are that even stroke, pixel for pixel; so is a dot', () => {
    expect(draw([{ ...path(), widths: [1, 1, 1, 1, 1] }])).toEqual(draw([path()]));
    expect(draw([{ ...path(), widths: [2, 2, 2, 2, 2] }])).toEqual(draw([path({ strokeWidth: 20 })]));
    const dot = createPath([P(50, 50)], { ...defaultPrefs(), strokeWidth: 10 }, false);
    expect(draw([{ ...dot, widths: [3] }])).toEqual(draw([{ ...dot, style: { ...dot.style, strokeWidth: 30 } }]));
  });

  it('dashed, dotted and highlighter paths, and widths that do not fit, are drawn even', () => {
    for (const el of [path({ dash: 'dashed' }), path({ dash: 'dotted' }), path({}, true)]) {
      expect(draw([{ ...el, widths: wide }])).toEqual(draw([el]));
    }
    expect(draw([{ ...path(), widths: [1, 3] }])).toEqual(draw([path()]));
  });

  it('looks the same at every scale: zoomed far in, on a high-density screen, at tiny and huge coordinates', () => {
    const at = (s: number): PathElement => {
      const p = path({ strokeWidth: 10 * s });
      return { ...p, x: p.x * s, y: p.y * s, w: p.w * s, h: p.h * s, points: p.points.map((v) => v * s), widths: wide };
    };
    const one = draw([at(1)]);
    for (const s of [1e-9, 1e9]) {
      const px = draw([at(s)], { z: 1 / s });
      for (const col of [40, 95, 145, 200]) expect(thickness(px, col)).toBeCloseTo(thickness(one, col), 1);
    }
    // Inside the thick part only ink is in view, at any depth.
    for (const z of [30, 1e4, 1e8]) {
      const px = draw([at(1)], { z, x: 200 - W / 2 / z, y: 60 - H / 2 / z });
      for (const i of [0, W - 1, W * (H - 1), W * H - 1]) expect(px[i * 4 + 3]).toBe(255);
    }
    // The edge of the straight thick end, 15 from the line, magnified a million times.
    const edge = draw([at(1)], { z: 1e6, x: 210, y: 75 - H / 2 / 1e6 });
    expect(thickness(edge, 5)).toBeCloseTo(60, 0);
  });

  it('keeps its overall weight when a board is zoomed out until the widths cannot be told apart', () => {
    const ink = (px: Uint8ClampedArray): number => {
      let sum = 0;
      for (let i = 3; i < px.length; i += 4) sum += px[i] / 255;
      return sum;
    };
    const el: PathElement = { ...path({ strokeWidth: 2 }), widths: [0.5, 1, 1.5, 1, 0.5] };
    for (const z of [0.5, 0.25, 0.1]) {
      const got = ink(draw([el], { z })) / z / z;
      expect(got).toBeGreaterThan(300);
      expect(got).toBeLessThan(520);
    }
  });

  it('follows the theme like any ink', () => {
    const el: PathElement = { ...path({ stroke: 'ink' }), widths: wide };
    const at = (px: Uint8ClampedArray) => [...px.subarray((60 * W + 200) * 4, (60 * W + 200) * 4 + 3)];
    expect(Math.max(...at(draw([el])))).toBeLessThan(60);
    expect(Math.min(...at(draw([el], { theme: 'dark' })))).toBeGreaterThan(190);
  });
});
