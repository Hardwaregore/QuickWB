import { describe, expect, it } from 'vitest';
import { createLine, createPath, createText } from '../src/core/elements';
import type { Rect, ShapeElement, WBElement } from '../src/core/types';
import {
  CAPTURE_LONG_SIDE_PX,
  CAPTURE_MARGIN,
  CAPTURE_MAX_UPSCALE,
  CAPTURE_MIN_SIDE_PX,
  blobToBase64,
  captureGeometry,
  elementsInRegion,
  normalizeRegion,
  regionText,
} from '../src/solve/capture';
import { STYLE, ids, rect } from './helpers';

const R = (x: number, y: number, w: number, h: number): Rect => ({ x, y, w, h });

/** A typed element with an exact box (createText would measure the string instead). */
function text(id: string, x: number, y: number, w: number, h: number, content: string): WBElement {
  return { id, type: 'text', x, y, w, h, rotation: 0, style: STYLE, text: content };
}
function shape(type: ShapeElement['type'], id: string, box: Rect, label: string): ShapeElement {
  return { id, type, ...box, rotation: 0, style: STYLE, text: label };
}

describe('normalizeRegion', () => {
  it('accepts a proper rect and returns a copy', () => {
    const src = R(1, 2, 3, 4);
    const out = normalizeRegion(src);
    expect(out).toEqual(src);
    expect(out).not.toBe(src);
  });
  it('rejects missing, non-finite and empty rects', () => {
    expect(normalizeRegion(null)).toBeNull();
    expect(normalizeRegion(undefined)).toBeNull();
    expect(normalizeRegion(R(NaN, 0, 1, 1))).toBeNull();
    expect(normalizeRegion(R(0, 0, Infinity, 1))).toBeNull();
    expect(normalizeRegion(R(0, -Infinity, 1, 1))).toBeNull();
    expect(normalizeRegion(R(0, 0, 0, 5))).toBeNull();
    expect(normalizeRegion(R(0, 0, 5, 0))).toBeNull();
    expect(normalizeRegion({ x: 0, y: 0 } as unknown as Rect)).toBeNull();
  });
  it('rejects a rect whose far edge overflows', () => {
    expect(normalizeRegion(R(1e308, 0, 1e308, 1))).toBeNull();
  });
  it('turns a negative size into the same area with a positive one', () => {
    expect(normalizeRegion(R(10, 10, -4, -6))).toEqual(R(6, 4, 4, 6));
  });
  it('has no absolute size threshold', () => {
    expect(normalizeRegion(R(0, 0, 1e-11, 1e-11))).toEqual(R(0, 0, 1e-11, 1e-11));
    expect(normalizeRegion(R(-1e13, -1e13, 2e13, 2e13))).toEqual(R(-1e13, -1e13, 2e13, 2e13));
  });
});

describe('elementsInRegion', () => {
  it('keeps what touches the region, in z-order, locked elements included', () => {
    const photo: WBElement = { id: 'photo', type: 'image', x: 0, y: 0, w: 100, h: 100, rotation: 0, style: STYLE, assetId: 'a', locked: true };
    const far = rect('far', 500, 500);
    const stroke = { ...createPath([{ x: 40, y: 40 }, { x: 60, y: 60 }], STYLE, false), id: 'stroke' };
    const label = text('label', 90, 90, 40, 10, 'x = ?');
    expect(ids(elementsInRegion([photo, far, stroke, label], R(30, 30, 70, 70)))).toEqual(['photo', 'stroke', 'label']);
  });
  it('a region strictly inside an empty outline holds nothing, inside a labelled one it does', () => {
    const hollow = rect('hollow', 0, 0, 100, 100);
    const labelled = rect('labelled', 0, 0, 100, 100, '2 + 2');
    expect(elementsInRegion([hollow], R(40, 40, 20, 20))).toEqual([]);
    expect(ids(elementsInRegion([labelled], R(40, 40, 20, 20)))).toEqual(['labelled']);
    // Crossing the outline counts either way.
    expect(ids(elementsInRegion([hollow], R(90, 40, 20, 20)))).toEqual(['hollow']);
  });
  it('works at microscopic and astronomic scales', () => {
    const tiny = { ...createLine({ x: 1e-10, y: 1e-10 }, { x: 3e-10, y: 3e-10 }, { ...STYLE, strokeWidth: 1e-12 }), id: 'tiny' };
    expect(ids(elementsInRegion([tiny], R(2e-10, 0, 1e-10, 5e-10)))).toEqual(['tiny']);
    expect(elementsInRegion([tiny], R(5e-10, 5e-10, 1e-10, 1e-10))).toEqual([]);
    const huge = rect('huge', 1e12, 1e12, 1e11, 1e11, 'big');
    expect(ids(elementsInRegion([huge], R(1.05e12, 1.05e12, 1e9, 1e9)))).toEqual(['huge']);
  });
});

describe('regionText', () => {
  const all = R(-1000, -1000, 5000, 5000);

  it('reads rows top to bottom and each row left to right, whatever the z-order', () => {
    const els = [
      text('d', 200, 100, 80, 20, 'second row, right'),
      text('b', 300, 2, 80, 20, 'first row, right'),
      text('c', 0, 104, 80, 20, 'second row, left'),
      text('a', 0, 0, 80, 20, 'first row, left'),
    ];
    expect(regionText(els, all)).toEqual(['first row, left', 'first row, right', 'second row, left', 'second row, right']);
  });
  it('a row needs centres closer than half the smaller height', () => {
    // Centres 9 apart, smaller height 20: same row -> ordered by x.
    expect(regionText([text('r', 100, 0, 50, 20, 'right'), text('l', 0, 9, 50, 20, 'left')], all)).toEqual(['left', 'right']);
    // Centres 10 apart: not closer than half -> the higher one first, although it is further right.
    expect(regionText([text('r', 100, 0, 50, 20, 'right'), text('l', 0, 10, 50, 20, 'left')], all)).toEqual(['right', 'left']);
    // A tall box next to a small line: the small height decides.
    expect(regionText([text('big', 100, 0, 50, 200, 'tall'), text('small', 0, 60, 50, 20, 'line')], all)).toEqual(['line', 'tall']);
  });
  it('does not chain a staircase of small offsets into one row', () => {
    // Each step is 8 below the previous one (same row pairwise), but the fourth is 24 below the first.
    const els = [0, 1, 2, 3].map((i) => text(`s${i}`, 300 - i * 100, i * 8, 50, 20, `step ${i}`));
    expect(regionText(els, all)).toEqual(['step 1', 'step 0', 'step 3', 'step 2']);
  });
  it('takes text elements, shape labels and notes; skips empty text and everything untyped', () => {
    const els: WBElement[] = [
      text('t', 0, 0, 50, 20, 'solve for x'),
      shape('rect', 'r', R(0, 40, 50, 20), 'box label'),
      shape('ellipse', 'e', R(0, 80, 50, 20), 'oval label'),
      shape('diamond', 'd', R(0, 120, 50, 20), 'diamond label'),
      shape('note', 'n', R(0, 160, 50, 20), 'note text'),
      shape('rect', 'blank', R(0, 200, 50, 20), ''),
      text('spaces', 0, 240, 50, 20, '  \n '),
      { ...createPath([{ x: 0, y: 280 }, { x: 50, y: 290 }], STYLE, false), id: 'ink' },
      { id: 'file', type: 'file', x: 0, y: 320, w: 50, h: 20, rotation: 0, style: STYLE, assetId: 'a', name: 'secret.txt', mime: 'text/plain', size: 1 },
    ];
    expect(regionText(els, all)).toEqual(['solve for x', 'box label', 'oval label', 'diamond label', 'note text']);
  });
  it('keeps the text exactly as typed, one entry per element', () => {
    expect(regionText([text('t', 0, 0, 50, 40, ' x² + 1\n= 10 ')], all)).toEqual([' x² + 1\n= 10 ']);
  });
  it('only reads what touches the region (locked text too)', () => {
    const inside = { ...text('in', 0, 0, 50, 20, 'inside'), locked: true };
    const outside = text('out', 500, 0, 50, 20, 'outside');
    expect(regionText([inside, outside], R(-10, -10, 100, 100))).toEqual(['inside']);
  });
  it('orders real measured text elements and is scale independent', () => {
    for (const k of [1, 1e-9, 1e9]) {
      const style = { ...STYLE, fontSize: 20 * k, strokeWidth: 2 * k };
      const els = [
        createText({ x: 300 * k, y: 1 * k }, '= 11', style),
        createText({ x: 0, y: 60 * k }, 'find x', style),
        createText({ x: 0, y: 0 }, '2x + 3', style),
      ];
      expect(regionText(els, R(-10 * k, -10 * k, 1000 * k, 1000 * k))).toEqual(['2x + 3', '= 11', 'find x']);
    }
  });
});

describe('captureGeometry', () => {
  it('grows the region by the margin on every side', () => {
    const { rect: grown } = captureGeometry(R(100, 50, 400, 200), 1);
    const m = 400 * CAPTURE_MARGIN;
    expect(grown.x).toBeCloseTo(100 - m);
    expect(grown.y).toBeCloseTo(50 - m);
    expect(grown.w).toBeCloseTo(400 + 2 * m);
    expect(grown.h).toBeCloseTo(200 + 2 * m);
  });
  it('magnifies the on-screen size at most CAPTURE_MAX_UPSCALE times', () => {
    // 432 x 232 px on screen after the margin: x3 stays under the long-side target.
    const g = captureGeometry(R(0, 0, 400, 200), 1);
    expect(g.scale).toBeCloseTo(CAPTURE_MAX_UPSCALE);
    expect([g.width, g.height]).toEqual([1296, 696]);
  });
  it('gives the same picture for the same on-screen highlight at any zoom depth', () => {
    for (const zoom of [1, 1e-9, 1e9, 1e-12, 1e12]) {
      const g = captureGeometry(R(7 / zoom, -3 / zoom, 400 / zoom, 200 / zoom), zoom);
      expect([g.width, g.height]).toEqual([1296, 696]);
      expect(g.scale / zoom).toBeCloseTo(CAPTURE_MAX_UPSCALE);
      expect(g.rect.w * g.scale).toBeCloseTo(g.width, 6);
    }
  });
  it('caps the longer side for a region larger than the target', () => {
    const wide = captureGeometry(R(0, 0, 1e6, 5e5), 1);
    expect(wide.width).toBe(CAPTURE_LONG_SIDE_PX);
    expect(wide.height).toBe(Math.round((CAPTURE_LONG_SIDE_PX * 5.8e5) / 1.08e6));
    expect(wide.scale).toBeCloseTo(CAPTURE_LONG_SIDE_PX / 1.08e6, 12);
    const tall = captureGeometry(R(0, 0, 3000, 9000), 4);
    expect(tall.height).toBe(CAPTURE_LONG_SIDE_PX);
    expect(tall.width).toBeLessThan(CAPTURE_LONG_SIDE_PX);
  });
  it('scales a tiny highlight up to the minimum side, past the upscale cap', () => {
    const g = captureGeometry(R(0, 0, 2, 2), 1);
    expect([g.width, g.height]).toEqual([CAPTURE_MIN_SIDE_PX, CAPTURE_MIN_SIDE_PX]);
    const deep = captureGeometry(R(5e-10, 5e-10, 2e-12, 1e-12), 1e9);
    expect(deep.height).toBe(CAPTURE_MIN_SIDE_PX);
    expect(deep.width).toBeGreaterThan(CAPTURE_MIN_SIDE_PX);
  });
  it('keeps extreme aspect ratios inside both caps', () => {
    // The margin (a share of the LONG side) is what keeps a hairline region paintable.
    const line = captureGeometry(R(0, 0, 100000, 1e-6), 1);
    expect(line.width).toBe(CAPTURE_LONG_SIDE_PX);
    expect(line.height).toBeGreaterThanOrEqual(CAPTURE_MIN_SIDE_PX);
    const thin = captureGeometry(R(0, 0, 0.001, 100), 1);
    expect(thin.width).toBe(CAPTURE_MIN_SIDE_PX);
    expect(thin.height).toBeLessThanOrEqual(CAPTURE_LONG_SIDE_PX);
    expect(thin.height).toBeGreaterThan(CAPTURE_MIN_SIDE_PX);
  });
  it('always returns whole pixel sizes within [1, long side] and a matching scale', () => {
    const sizes = [1e-12, 3e-7, 0.5, 1, 37, 640, 5000, 2.5e6, 1e12];
    for (const zoom of [1e-12, 1e-9, 0.01, 1, 250, 1e9, 1e12]) {
      for (const w of sizes) {
        for (const h of sizes) {
          const g = captureGeometry(R(-w / 3, h * 2, w, h), zoom);
          for (const side of [g.width, g.height]) {
            expect(Number.isInteger(side)).toBe(true);
            expect(side).toBeGreaterThanOrEqual(1);
            expect(side).toBeLessThanOrEqual(CAPTURE_LONG_SIDE_PX);
          }
          expect(g.scale).toBeGreaterThan(0);
          expect(Number.isFinite(g.scale)).toBe(true);
          // Rounding moves a side by at most half a pixel.
          expect(Math.abs(g.rect.w * g.scale - g.width)).toBeLessThanOrEqual(0.5 + 1e-6);
          expect(Math.abs(g.rect.h * g.scale - g.height)).toBeLessThanOrEqual(0.5 + 1e-6);
        }
      }
    }
  });
  it('an unknown zoom applies no upscale cap', () => {
    for (const zoom of [NaN, 0, -1, Infinity]) {
      const g = captureGeometry(R(0, 0, 400, 200), zoom);
      expect(g.width).toBe(CAPTURE_LONG_SIDE_PX);
    }
  });
  it('survives a degenerate region', () => {
    const g = captureGeometry(R(0, 0, 0, 0), 1);
    expect([g.width, g.height]).toEqual([1, 1]);
  });
});

describe('blobToBase64', () => {
  it('is plain, unbroken base64 of the bytes across chunk boundaries', async () => {
    for (const n of [0, 1, 2, 3, 4, 24575, 24576, 24577, 49152, 100001]) {
      const bytes = new Uint8Array(n);
      for (let i = 0; i < n; i++) bytes[i] = (i * 31 + (i >> 8)) & 0xff;
      const out = await blobToBase64(new Blob([bytes], { type: 'image/png' }));
      // No data: prefix, and padding only at the very end (a chunk that is not a multiple of 3 would pad mid-string).
      expect(out).toMatch(/^[A-Za-z0-9+/]*={0,2}$/);
      expect(out.length).toBe(4 * Math.ceil(n / 3));
      const back = atob(out);
      expect(back.length).toBe(n);
      let same = true;
      for (let i = 0; i < n && same; i++) same = back.charCodeAt(i) === bytes[i];
      expect(same).toBe(true);
    }
  });
  it('encodes known bytes', async () => {
    expect(await blobToBase64(new Blob([new Uint8Array([0x89, 0x50, 0x4e, 0x47])]))).toBe('iVBORw==');
  });
});
