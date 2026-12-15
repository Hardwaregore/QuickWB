import { defaultPrefs } from '../src/core/elements';
import { selectedPdfAsset } from '../src/pdf/export';
import type { Store } from '../src/core/store';
import { deflateSync, crc32 } from 'node:zlib';
import { PDFDocument, degrees } from 'pdf-lib';
import { describe, expect, it } from 'vitest';
import { AssetStore } from '../src/core/assets';
import { createImage, createPath, createShape } from '../src/core/elements';
import type { ImageElement, WBElement } from '../src/core/types';
import { buildAnnotatedPdf, partOnPage, planStamps, type BuildDeps, type PageStamp } from '../src/pdf/export';
import {
  MAX_PAGE_PIXELS,
  MAX_PAGE_SIDE,
  covers,
  planPage,
  planRegion,
  stackPages,
  stampPlacement,
  visibleBox,
  visibleUnitRect,
  wantedScale,
  type UnitRect,
} from '../src/pdf/geometry';
import { PdfPageCache, type PageSource } from '../src/pdf/pages';
import { STYLE } from './helpers';

const LETTER = { width: 612, height: 792 };

/** A small opaque-red RGBA PNG. */
function png(): Uint8Array {
  const chunk = (type: string, data: Buffer): Buffer => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const sum = Buffer.alloc(4);
    sum.writeUInt32BE(crc32(body));
    return Buffer.concat([len, body, sum]);
  };
  const head = Buffer.alloc(13);
  head.writeUInt32BE(2, 0);
  head.writeUInt32BE(2, 4);
  head.set([8, 6, 0, 0, 0], 8);
  const rows = Buffer.from([0, 255, 0, 0, 255, 255, 0, 0, 255, 0, 255, 0, 0, 255, 255, 0, 0, 255]);
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', head),
    chunk('IDAT', deflateSync(rows)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

const page = (n: number, x = 0, y = 0, w = 612, h = 792): ImageElement => ({
  ...createImage('pdf', { x, y, w, h }, STYLE),
  page: n,
});

describe('bitmap planning', () => {
  it('renders the whole page at the size it is shown', () => {
    const scale = wantedScale(LETTER, 1224, 1584);
    expect(scale).toBeCloseTo(2);
    expect(planPage(LETTER, scale)).toMatchObject({ width: 1224, height: 1584, capped: false });
  });

  it('caps the whole page and marks it for a region render', () => {
    const plan = planPage(LETTER, 100);
    expect(plan.capped).toBe(true);
    expect(Math.max(plan.width, plan.height)).toBeLessThanOrEqual(MAX_PAGE_SIDE);
    expect(plan.width * plan.height).toBeLessThanOrEqual(MAX_PAGE_PIXELS * 1.01);
  });

  it('renders the visible region at full resolution, with a margin', () => {
    const visible = { u0: 0.4, v0: 0.4, u1: 0.5, v1: 0.45 };
    const plan = planRegion(LETTER, 20, visible);
    expect(plan.scale).toBe(20);
    expect(covers(plan, visible)).toBe(true);
    expect(plan.width).toBeGreaterThan(0.1 * 612 * 20);
    expect(plan.width).toBeLessThan(0.2 * 612 * 20);
    expect(plan.u0).toBeCloseTo(plan.x / (612 * 20), 6);
  });

  it('stays finite and bounded at extreme magnification', () => {
    const plan = planRegion(LETTER, 1e12, { u0: 0.5, v0: 0.5, u1: 0.5 + 1e-9, v1: 0.5 + 1e-9 });
    expect(plan.scale).toBeLessThan(1000);
    expect(plan.width).toBeGreaterThanOrEqual(1);
    expect(plan.width).toBeLessThan(100);
  });

  it('lowers the resolution when a region does not fit the pixel limit', () => {
    const plan = planRegion(LETTER, 50, { u0: 0, v0: 0, u1: 1, v1: 1 }, 0, 4_000_000);
    expect(plan.width * plan.height).toBeLessThanOrEqual(4_000_000 * 1.01);
  });

  it('finds the part of a turned element the viewport shows', () => {
    const vp = { w: 100, h: 100 };
    expect(visibleUnitRect({ cx: 50, cy: 50, cos: 1, sin: 0, w: 400, h: 400 }, vp)).toEqual({
      u0: 0.375,
      v0: 0.375,
      u1: 0.625,
      v1: 0.625,
    });
    expect(visibleUnitRect({ cx: 500, cy: 50, cos: 1, sin: 0, w: 100, h: 100 }, vp)).toBeNull();
    // Turned by 90 degrees, the element's left half is below its centre.
    const half = visibleUnitRect({ cx: 50, cy: 0, cos: 0, sin: 1, w: 100, h: 100 }, vp);
    expect(half?.u0).toBeCloseTo(0.5);
    expect(half?.u1).toBeCloseTo(1);
  });

  it('stacks pages with narrower ones centred', () => {
    const s = stackPages([{ width: 100, height: 200 }, { width: 60, height: 50 }], 10);
    expect(s).toEqual({ rects: [{ x: 0, y: 0, w: 100, h: 200 }, { x: 20, y: 210, w: 60, h: 50 }], w: 100, h: 260 });
  });

  it('uses the crop box inside the media box', () => {
    const media = { x: 0, y: 0, width: 300, height: 200 };
    expect(visibleBox({ x: 20, y: 30, width: 500, height: 100 }, media)).toEqual({ x: 20, y: 30, width: 280, height: 100 });
    expect(visibleBox({ x: 900, y: 900, width: 10, height: 10 }, media)).toEqual(media);
  });
});

type Matrix = [number, number, number, number, number, number];
const mul = (m: Matrix, n: Matrix): Matrix => [
  m[0] * n[0] + m[2] * n[1],
  m[1] * n[0] + m[3] * n[1],
  m[0] * n[2] + m[2] * n[3],
  m[1] * n[2] + m[3] * n[3],
  m[0] * n[4] + m[2] * n[5] + m[4],
  m[1] * n[4] + m[3] * n[5] + m[5],
];
const apply = (m: Matrix, x: number, y: number): [number, number] => [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];

/** Where pdf.js shows the images of each page: top-left and bottom-right corners as page fractions. */
async function shownImages(bytes: Uint8Array): Promise<{ topLeft: number[]; bottomRight: number[] }[][]> {
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const task = pdfjs.getDocument({ data: bytes.slice(), disableFontFace: true, verbosity: 0 });
  const doc = await task.promise;
  const out: { topLeft: number[]; bottomRight: number[] }[][] = [];
  for (let n = 1; n <= doc.numPages; n++) {
    const p = await doc.getPage(n);
    const viewport = p.getViewport({ scale: 1 });
    const ops = await p.getOperatorList();
    let ctm: Matrix = [1, 0, 0, 1, 0, 0];
    const stack: Matrix[] = [];
    const found: { topLeft: number[]; bottomRight: number[] }[] = [];
    ops.fnArray.forEach((fn: number, i: number) => {
      if (fn === pdfjs.OPS.save) stack.push(ctm);
      else if (fn === pdfjs.OPS.restore) ctm = stack.pop() ?? ctm;
      else if (fn === pdfjs.OPS.transform) ctm = mul(ctm, ops.argsArray[i] as Matrix);
      else if (fn === pdfjs.OPS.paintImageXObject) {
        const m = mul(viewport.transform as Matrix, ctm);
        const frac = ([x, y]: [number, number]): number[] => [x / viewport.width, y / viewport.height];
        // An image fills the unit square with its first row at y = 1.
        found.push({ topLeft: frac(apply(m, 0, 1)), bottomRight: frac(apply(m, 1, 0)) });
      }
    });
    out.push(found);
  }
  await task.destroy();
  return out;
}

const PART: UnitRect = { u0: 0.1, v0: 0.2, u1: 0.4, v1: 0.7 };

const deps = (extra: Partial<BuildDeps> = {}): BuildDeps => ({
  overlay: async (_stamp, overlay) => ({ png: png(), part: overlay.part }),
  openRaster: async () => {
    throw new Error('not expected');
  },
  jpeg: async () => new Uint8Array(),
  ...extra,
});

const stamp = (n: number, part = PART, highlighter = false, copy = false): PageStamp => ({
  page: n,
  copy,
  element: page(n) as ImageElement & { page: number },
  overlays: [{ highlighter, elements: [], part }],
});

describe('stamping the original document', () => {
  it('puts an overlay where it was drawn, whatever /Rotate and the crop box say', async () => {
    const doc = await PDFDocument.create();
    for (const r of [0, 90, 180, 270]) {
      const p = doc.addPage([300, 200]);
      p.setCropBox(20, 30, 200, 150);
      p.setRotation(degrees(r));
    }
    const { bytes, rasterised } = await buildAnnotatedPdf(await doc.save(), [1, 2, 3, 4].map((n) => stamp(n)), deps());
    expect(rasterised).toBe(false);
    const shown = await shownImages(bytes);
    expect(shown).toHaveLength(4);
    for (const images of shown) {
      expect(images).toHaveLength(1);
      expect(images[0].topLeft[0]).toBeCloseTo(PART.u0, 5);
      expect(images[0].topLeft[1]).toBeCloseTo(PART.v0, 5);
      expect(images[0].bottomRight[0]).toBeCloseTo(PART.u1, 5);
      expect(images[0].bottomRight[1]).toBeCloseTo(PART.v1, 5);
    }
  });

  it('keeps every page, adds a copy for a second set of annotations and multiplies highlighter', async () => {
    const doc = await PDFDocument.create();
    doc.addPage([100, 100]);
    doc.addPage([200, 100]);
    doc.addPage([300, 100]);
    const stamps = [stamp(2, PART, true), stamp(2, PART, false, true)];
    const { bytes } = await buildAnnotatedPdf(await doc.save(), stamps, deps());
    const out = await PDFDocument.load(bytes);
    expect(out.getPages().map((p) => p.getWidth())).toEqual([100, 200, 200, 300]);
    expect((await shownImages(bytes)).map((p) => p.length)).toEqual([0, 1, 1, 0]);
    const plain = await (await PDFDocument.load(bytes)).save({ useObjectStreams: false });
    expect(Buffer.from(plain).toString('latin1')).toContain('/BM /Multiply');
  });

  it('places the arguments for a sideways page', () => {
    const box = { x: 0, y: 0, width: 200, height: 100 };
    expect(stampPlacement(box, -90, { u0: 0, v0: 0, u1: 1, v1: 1 })).toEqual({ x: 0, y: 100, width: 100, height: 200, rotate: 270 });
  });

  it('rasterises a document pdf-lib can not load', async () => {
    const canvas = { width: 0, height: 0 } as HTMLCanvasElement;
    let destroyed = false;
    const source: PageSource = {
      numPages: 2,
      size: async () => ({ width: 100, height: 50 }),
      render: async () => canvas,
      destroy: async () => {
        destroyed = true;
      },
    };
    // The markers pdf-lib reads of a 1 x 1 JPEG.
    const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xc0, 0, 17, 8, 0, 1, 0, 1, 3, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1, 0xff, 0xd9]);
    const res = await buildAnnotatedPdf(new TextEncoder().encode('not a pdf'), [stamp(2)], deps({ openRaster: async () => source, jpeg: async () => jpeg }));
    expect(res.rasterised).toBe(true);
    expect(destroyed).toBe(true);
    const out = await PDFDocument.load(res.bytes);
    expect(out.getPages().map((p) => [p.getWidth(), p.getHeight()])).toEqual([[100, 50], [100, 50]]);
  });
});

describe('which annotations go on which page', () => {
  const rect = (x: number, y: number, w = 50, h = 50): WBElement => createShape('rect', { x, y, w, h }, STYLE);
  const marker = (x: number, y: number): WBElement => createPath([{ x, y }, { x: x + 40, y }], STYLE, true);

  it('takes what lies above the page and reaches onto it, highlighter apart, in z order', () => {
    const under = rect(10, 10);
    const a = rect(10, 10);
    const b = marker(100, 100);
    const c = rect(200, 200);
    const elements = [under, page(1), a, b, c, rect(5000, 5000), page(2, 0, 900)];
    const stamps = planStamps(elements, 'pdf');
    expect(stamps.map((s) => s.page)).toEqual([1]);
    expect(stamps[0].overlays.map((o) => [o.highlighter, o.elements.map((e) => e.id)])).toEqual([
      [false, [a.id]],
      [true, [b.id]],
      [false, [c.id]],
    ]);
  });

  it('marks a second annotated copy of the same page', () => {
    const elements = [page(1), page(1, 2000, 0), rect(10, 10), rect(2010, 10)];
    expect(planStamps(elements, 'pdf').map((s) => [s.page, s.copy])).toEqual([
      [1, false],
      [1, true],
    ]);
    expect(planStamps(elements, 'other')).toEqual([]);
  });

  it('measures the part in the frame of a moved, scaled and turned page, at any zoom depth', () => {
    for (const k of [1e-12, 1, 1e12]) {
      const p = { ...page(1, 3 * k, 5 * k, 100 * k, 200 * k), rotation: Math.PI / 2 };
      // Turned a quarter clockwise, the page's top-left corner is at the top right of the box it covers.
      const cx = p.x + p.w / 2;
      const cy = p.y + p.h / 2;
      const part = partOnPage(p, { x: cx + 80 * k, y: cy - 50 * k, w: 20 * k, h: 10 * k });
      expect(part?.u0).toBeCloseTo(0, 3);
      expect(part?.u1).toBeCloseTo(0.1, 3);
      expect(part?.v0).toBeCloseTo(0, 3);
      expect(part?.v1).toBeCloseTo(0.1, 3);
      expect(partOnPage(p, { x: cx + 200 * k, y: cy, w: k, h: k })).toBeNull();
    }
  });
});

describe('PdfPageCache', () => {
  const tick = (): Promise<void> => new Promise((r) => setTimeout(r, 10));
  const WHOLE = { u0: 0, v0: 0, u1: 1, v1: 1 };

  function setup(budget?: number) {
    const assets = new AssetStore();
    assets.put({ id: 'pdf', name: 'a.pdf', mime: 'application/octet-stream', blob: new Blob(['%PDF']) });
    const renders: { page: number; width: number; height: number }[] = [];
    let open = 0;
    let closed = 0;
    const cache = new PdfPageCache(assets, {
      budget,
      settleMs: 0,
      open: async () => {
        open++;
        return {
          numPages: 3,
          size: async () => LETTER,
          render: async (n, _s, _x, _y, width, height) => {
            renders.push({ page: n, width, height });
            return { width, height } as HTMLCanvasElement;
          },
          destroy: async () => {},
        };
      },
      snapshot: async (canvas) => ({ source: canvas, close: () => void closed++ }),
    });
    return { assets, cache, renders, stats: () => ({ open, closed }) };
  }

  it('renders on demand at the shown size, keeps it, and adds a region when magnified', async () => {
    const { cache, renders, stats } = setup();
    let ready = 0;
    cache.onReady = () => ready++;
    expect(cache.get('pdf', 1, 612, 792, WHOLE)).toBeNull();
    expect(cache.status('pdf', 1)).toBe('loading');
    await tick();
    expect(renders).toEqual([{ page: 1, width: 612, height: 792 }]);
    expect(ready).toBe(1);
    expect(cache.get('pdf', 1, 612, 792, WHOLE)?.base?.width).toBe(612);
    await tick();
    expect(renders).toHaveLength(1);

    const zoomed = { u0: 0.4, v0: 0.4, u1: 0.45, v1: 0.43 };
    // The old bitmap is shown while the sharper ones render.
    expect(cache.get('pdf', 1, 61200, 79200, zoomed)?.base?.width).toBe(612);
    for (let i = 0; i < 3; i++) {
      await tick();
      cache.get('pdf', 1, 61200, 79200, zoomed);
    }
    const draw = cache.get('pdf', 1, 61200, 79200, zoomed);
    expect(draw?.base?.width).toBeLessThanOrEqual(MAX_PAGE_SIDE);
    expect(draw?.detail && covers(draw.detail, zoomed)).toBe(true);
    expect(renders).toHaveLength(3);
    expect(stats().open).toBe(1);
    // Zoomed out again (a later frame), the region is dropped.
    await tick();
    expect(cache.get('pdf', 1, 612, 792, WHOLE)?.detail).toBeNull();
  });

  it('settles when the pixel limit keeps a region below the wanted scale', async () => {
    const { cache, renders } = setup();
    // A tiny page part of which can not be had at the full scale, and one with a sliver in view.
    for (const [n, visible] of [[1, WHOLE], [2, { u0: 0.999, v0: 0.999, u1: 1, v1: 1 }]] as const) {
      for (let i = 0; i < 4; i++) {
        cache.get('pdf', n, 61200, 79200, visible);
        await tick();
      }
    }
    expect(renders.filter((r) => r.page === 1)).toHaveLength(2);
    expect(renders.filter((r) => r.page === 2)).toHaveLength(2);
  });

  it('evicts pages no longer shown once over budget, and forgets removed assets', async () => {
    const { assets, cache, stats } = setup(612 * 792 * 4);
    cache.get('pdf', 1, 612, 792, WHOLE);
    await tick();
    cache.get('pdf', 2, 612, 792, WHOLE);
    await tick();
    expect(cache.heldBytes).toBe(612 * 792 * 4);
    expect(stats().closed).toBe(1);
    assets.delete('pdf');
    cache.prune();
    expect(cache.heldBytes).toBe(0);
    expect(cache.status('pdf', 2)).toBe('missing');
  });
});

describe('selectedPdfAsset', () => {
  const style = defaultPrefs();
  const page = createImage('doc', { x: 0, y: 0, w: 100, h: 140 }, style);
  const note = createShape('rect', { x: 10, y: 10, w: 20, h: 20 }, style);
  const elsewhere = createShape('rect', { x: 500, y: 500, w: 20, h: 20 }, style);
  const storeWith = (selected: WBElement[]) =>
    ({ selectedElements: () => selected, assets: { has: () => true } }) as unknown as Store;

  it('takes pages alone or with their annotations', () => {
    expect(selectedPdfAsset(storeWith([{ ...page, page: 1 }]))).toBe('doc');
    expect(selectedPdfAsset(storeWith([{ ...page, page: 1 }, note]))).toBe('doc');
  });

  it('leaves a wider selection to the ordinary export', () => {
    expect(selectedPdfAsset(storeWith([{ ...page, page: 1 }, elsewhere]))).toBeNull();
    expect(selectedPdfAsset(storeWith([note]))).toBeNull();
  });
});
