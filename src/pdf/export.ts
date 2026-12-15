/**
 * "Export annotated PDF": the ORIGINAL document with what the user drew over
 * its pages stamped on. Owner: pdf agent.
 *
 * Every original page is kept as it is (vector content, text). For each page
 * element, everything above it on the board that reaches onto it is rendered
 * in light-theme colours to transparent pictures, clipped to the page, and
 * drawn over that page; highlighter strokes get pictures of their own, stamped
 * with the Multiply blend so the text under them stays readable. A page shown
 * more than once on the board gets an extra copy for each further set of
 * annotations. A document pdf-lib can not edit (encrypted, damaged) is
 * rasterised through pdf.js instead.
 *
 * pdf-lib and pdf.js are loaded on demand.
 */
import type { PDFDocument, PDFPage } from 'pdf-lib';
import type { App } from '../app';
import { hitTestAll, renderBounds } from '../core/elements';
import { rectsIntersect } from '../core/geometry';
import type { Store } from '../core/store';
import type { ImageElement, Point, Rect, WBElement } from '../core/types';
import { downloadBlob, timestampedName } from '../io/download';
import { ensureMathReady } from '../math';
import { renderScene } from '../render/renderer';
import {
  MAX_CANVAS_SIDE,
  type PageSize,
  type UnitRect,
  normalizeRotation,
  stampPlacement,
  unionUnit,
  visibleBox,
  visibleUnitRect,
} from './geometry';
import type { PageSource } from './pages';

export type PdfPageElement = ImageElement & { readonly page: number };

export function isPdfPage(el: WBElement): el is PdfPageElement {
  return el.type === 'image' && el.page !== undefined;
}

/**
 * Asset id of the PDF the selection is about, or null: pages of one document,
 * alone or with things drawn on them. A wider selection ("select all" on a
 * board with more on it) is an ordinary export.
 */
export function selectedPdfAsset(store: Store): string | null {
  const selected = store.selectedElements();
  const pages = selected.filter(isPdfPage).filter((el) => store.assets.has(el.assetId));
  const assetId = pages[0]?.assetId;
  if (assetId === undefined) return null;
  const boxes = pages.map((page) => renderBounds(page));
  const onPages = (el: WBElement): boolean => {
    if (isPdfPage(el)) return el.assetId === assetId;
    const b = renderBounds(el);
    return boxes.some((p) => rectsIntersect(p, b));
  };
  return selected.every(onPages) ? assetId : null;
}

/** The topmost PDF page under a world point, locked or not. */
export function pdfPageAt(elements: readonly WBElement[], world: Point, tolerance: number): PdfPageElement | null {
  const hit = hitTestAll(elements.filter(isPdfPage), world, tolerance, { includeLocked: true });
  return hit && isPdfPage(hit) ? hit : null;
}

// ---------------------------------------------------------------- what goes on which page

export interface Overlay {
  readonly highlighter: boolean;
  readonly elements: readonly WBElement[];
  /** The part of the page they reach. */
  readonly part: UnitRect;
}

export interface PageStamp {
  /** 1-based page of the original. */
  readonly page: number;
  /** Stamp onto an extra copy of the page: another element already uses the original. */
  readonly copy: boolean;
  readonly element: PdfPageElement;
  /** Bottom first. */
  readonly overlays: readonly Overlay[];
}

/** Beyond this many alternations, all highlighting goes under all the rest. */
const MAX_OVERLAYS = 8;

/** The part of a page element (fractions of the page) that a world rect reaches, or null. */
export function partOnPage(page: ImageElement, bounds: Rect): UnitRect | null {
  if (![bounds.x, bounds.y, bounds.w, bounds.h].every(Number.isFinite)) return { u0: 0, v0: 0, u1: 1, v1: 1 };
  return visibleUnitRect(
    {
      cx: page.x - bounds.x + page.w / 2,
      cy: page.y - bounds.y + page.h / 2,
      cos: Math.cos(page.rotation),
      sin: Math.sin(page.rotation),
      w: page.w,
      h: page.h,
    },
    bounds,
  );
}

function overlaysFor(page: ImageElement, above: readonly WBElement[]): Overlay[] {
  const runs: { highlighter: boolean; elements: WBElement[]; part: UnitRect }[] = [];
  const add = (into: typeof runs, highlighter: boolean, el: WBElement, part: UnitRect): void => {
    const last = into[into.length - 1];
    if (last && last.highlighter === highlighter) {
      last.elements.push(el);
      last.part = unionUnit(last.part, part);
    } else into.push({ highlighter, elements: [el], part });
  };
  const items: { el: WBElement; part: UnitRect; highlighter: boolean }[] = [];
  for (const el of above) {
    if (isPdfPage(el)) continue;
    const part = partOnPage(page, renderBounds(el));
    if (part) items.push({ el, part, highlighter: el.type === 'path' && el.highlighter });
  }
  for (const it of items) add(runs, it.highlighter, it.el, it.part);
  if (runs.length <= MAX_OVERLAYS) return runs;
  runs.length = 0;
  for (const highlighter of [true, false]) {
    for (const it of items) if (it.highlighter === highlighter) add(runs, highlighter, it.el, it.part);
  }
  return runs;
}

/** What to stamp onto which page of the PDF `assetId`, in page order. */
export function planStamps(elements: readonly WBElement[], assetId: string): PageStamp[] {
  const stamps: PageStamp[] = [];
  const used = new Set<number>();
  elements.forEach((el, i) => {
    if (!isPdfPage(el) || el.assetId !== assetId || !(el.w > 0 && el.h > 0)) return;
    const overlays = overlaysFor(el, elements.slice(i + 1));
    if (overlays.length === 0) return;
    stamps.push({ page: el.page, copy: used.has(el.page), element: el, overlays });
    used.add(el.page);
  });
  return stamps.sort((a, b) => a.page - b.page);
}

// ---------------------------------------------------------------- building the file

export interface BuildDeps {
  /** A PNG of an overlay, and the part of the page the picture covers. */
  overlay(stamp: PageStamp, overlay: Overlay, size: PageSize): Promise<{ png: Uint8Array; part: UnitRect }>;
  /** Open the original with pdf.js, for documents that have to be rasterised. */
  openRaster(): Promise<PageSource>;
  jpeg(canvas: HTMLCanvasElement): Promise<Uint8Array>;
  progress?(done: number, total: number): void;
}

/** Resolution of rasterised pages, and their largest side. */
const RASTER_SCALE = 150 / 72;
const RASTER_MAX_SIDE = 4000;

async function stampDocument(doc: PDFDocument, stamps: readonly PageStamp[], deps: BuildDeps): Promise<void> {
  const { BlendMode, degrees } = await import('pdf-lib');
  const originals = doc.getPages();
  const todo = stamps.filter((s) => s.page <= originals.length);
  // Copies are made before anything is drawn on the originals, and inserted from the back.
  const copies = todo.filter((s) => s.copy);
  const copied = copies.length > 0 ? await doc.copyPages(doc, copies.map((s) => s.page - 1)) : [];
  const target = new Map<PageStamp, PDFPage>(todo.map((s) => [s, originals[s.page - 1]]));
  for (let i = copies.length - 1; i >= 0; i--) {
    doc.insertPage(copies[i].page, copied[i]);
    target.set(copies[i], copied[i]);
  }
  let done = 0;
  for (const stamp of todo) {
    deps.progress?.(done++, todo.length);
    const page = target.get(stamp) as PDFPage;
    const box = visibleBox(page.getCropBox(), page.getMediaBox());
    const rotation = normalizeRotation(page.getRotation().angle);
    const sideways = rotation === 90 || rotation === 270;
    const size = { width: sideways ? box.height : box.width, height: sideways ? box.width : box.height };
    for (const overlay of stamp.overlays) {
      const { png, part } = await deps.overlay(stamp, overlay, size);
      const image = await doc.embedPng(png);
      const at = stampPlacement(box, rotation, part);
      page.drawImage(image, {
        x: at.x,
        y: at.y,
        width: at.width,
        height: at.height,
        rotate: degrees(at.rotate),
        ...(overlay.highlighter ? { blendMode: BlendMode.Multiply } : {}),
      });
    }
  }
}

async function editOriginal(original: Uint8Array, stamps: readonly PageStamp[], deps: BuildDeps): Promise<Uint8Array> {
  const { PDFDocument } = await import('pdf-lib');
  // Throws for encrypted documents: pdf-lib can not decrypt them.
  const doc = await PDFDocument.load(original, { updateMetadata: false });
  const last = stamps.reduce((n, s) => Math.max(n, s.page), 1);
  if (doc.getPageCount() < last) throw new Error('pages are missing');
  await stampDocument(doc, stamps, deps);
  return doc.save();
}

async function rasterise(stamps: readonly PageStamp[], deps: BuildDeps): Promise<Uint8Array> {
  const { PDFDocument } = await import('pdf-lib');
  const source = await deps.openRaster();
  try {
    const doc = await PDFDocument.create();
    for (let n = 1; n <= source.numPages; n++) {
      const size = await source.size(n);
      const scale = Math.min(RASTER_SCALE, RASTER_MAX_SIDE / Math.max(size.width, size.height, 1));
      const width = Math.max(1, Math.round(size.width * scale));
      const height = Math.max(1, Math.round(size.height * scale));
      const canvas = await source.render(n, scale, 0, 0, width, height);
      const image = await doc.embedJpg(await deps.jpeg(canvas));
      canvas.width = 0;
      canvas.height = 0;
      doc.addPage([size.width, size.height]).drawImage(image, { x: 0, y: 0, width: size.width, height: size.height });
    }
    await stampDocument(doc, stamps, deps);
    return await doc.save();
  } finally {
    await source.destroy();
  }
}

/** The annotated file. `rasterised`: the original could not be edited, so its pages are pictures. */
export async function buildAnnotatedPdf(
  original: Uint8Array,
  stamps: readonly PageStamp[],
  deps: BuildDeps,
): Promise<{ bytes: Uint8Array; rasterised: boolean }> {
  try {
    return { bytes: await editOriginal(original, stamps, deps), rasterised: false };
  } catch (err) {
    console.warn('Could not edit the PDF; rasterising it instead', err);
    return { bytes: await rasterise(stamps, deps), rasterised: true };
  }
}

// ---------------------------------------------------------------- pictures of the annotations

/** Overlay resolution: 3 px per point (216 dpi), within canvas limits. */
const OVERLAY_PX_PER_PT = 3;
const OVERLAY_MAX_PIXELS = 12_000_000;

function makeCanvas(width: number, height: number): { canvas: HTMLCanvasElement; ctx: CanvasRenderingContext2D } {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.width === width && canvas.height === height ? canvas.getContext('2d') : null;
  if (!ctx) throw new Error('The page is too large for this browser.');
  return { canvas, ctx };
}

async function canvasBytes(canvas: HTMLCanvasElement, type: string, quality?: number): Promise<Uint8Array> {
  const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, type, quality));
  if (!blob) throw new Error('The page is too large for this browser.');
  return new Uint8Array(await blob.arrayBuffer());
}

/**
 * Render an overlay as seen in the page element's own frame (upright, whatever
 * the element's position, size and rotation on the board).
 */
async function renderOverlay(app: App, page: ImageElement, overlay: Overlay, size: PageSize): Promise<{ png: Uint8Array; part: UnitRect }> {
  const { part } = overlay;
  // The part in the element's frame, world units from its top-left corner.
  const lx = part.u0 * page.w;
  const ly = part.v0 * page.h;
  const lw = (part.u1 - part.u0) * page.w;
  const lh = (part.v1 - part.v0) * page.h;
  // Pixels per world unit.
  const z = Math.min(
    OVERLAY_PX_PER_PT * Math.max(size.width / page.w, size.height / page.h),
    // A turned page is first drawn into the box around it, which is up to twice as large.
    Math.sqrt(OVERLAY_MAX_PIXELS / lw / lh) / (page.rotation === 0 ? 1 : Math.SQRT2),
    MAX_CANVAS_SIDE / 2 / Math.max(lw, lh),
  );
  const width = Math.max(1, Math.ceil(lw * z));
  const height = Math.max(1, Math.ceil(lh * z));
  const out = makeCanvas(width, height);

  const draw = async (ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number): Promise<void> => {
    const camera = { x, y, z };
    const viewport = { w, h };
    await app.images.renderWhenReady(overlay.elements, camera, viewport, 1, () =>
      renderScene(ctx, overlay.elements, camera, viewport, { theme: 'light', pixelRatio: 1, images: app.images, editingId: null }),
    );
  };

  if (page.rotation === 0) {
    await draw(out.ctx, page.x + lx, page.y + ly, width, height);
  } else {
    // Draw the box around the turned part upright, then turn that back.
    const cos = Math.cos(page.rotation);
    const sin = Math.sin(page.rotation);
    const cx = page.x + page.w / 2;
    const cy = page.y + page.h / 2;
    const xs: number[] = [];
    const ys: number[] = [];
    for (const [px, py] of [[lx, ly], [lx + lw, ly], [lx + lw, ly + lh], [lx, ly + lh]]) {
      const dx = px - page.w / 2;
      const dy = py - page.h / 2;
      xs.push(cx + dx * cos - dy * sin);
      ys.push(cy + dx * sin + dy * cos);
    }
    const ox = Math.min(...xs);
    const oy = Math.min(...ys);
    const bw = Math.max(1, Math.ceil((Math.max(...xs) - ox) * z));
    const bh = Math.max(1, Math.ceil((Math.max(...ys) - oy) * z));
    const box = makeCanvas(bw, bh);
    await draw(box.ctx, ox, oy, bw, bh);
    out.ctx.translate((page.w / 2 - lx) * z, (page.h / 2 - ly) * z);
    out.ctx.rotate(-page.rotation);
    out.ctx.drawImage(box.canvas, (ox - cx) * z, (oy - cy) * z);
    box.canvas.width = 0;
    box.canvas.height = 0;
  }

  try {
    const png = await canvasBytes(out.canvas, 'image/png');
    // Rounding up to whole pixels widened the picture a fraction.
    return { png, part: { u0: part.u0, v0: part.v0, u1: part.u0 + width / z / page.w, v1: part.v0 + height / z / page.h } };
  } finally {
    out.canvas.width = 0;
    out.canvas.height = 0;
  }
}

// ---------------------------------------------------------------- the action

/** Progress is reported every this many pages. */
const PROGRESS_EVERY = 10;
let exporting = false;

/** Download the original PDF with what was drawn over its pages stamped on. */
export async function exportAnnotatedPdf(app: App, assetId: string): Promise<void> {
  if (exporting) {
    app.toast('A PDF is already being exported.');
    return;
  }
  const asset = app.store.assets.get(assetId);
  if (!asset) {
    app.toast('The PDF’s data is missing.', 'error');
    return;
  }
  exporting = true;
  try {
    app.toast('Preparing the annotated PDF…');
    // Annotations with math are measured and drawn typeset.
    await ensureMathReady(app.store.elements);
    const stamps = planStamps(app.store.elements, assetId);
    const original = new Uint8Array(await asset.blob.arrayBuffer());
    const { bytes, rasterised } = await buildAnnotatedPdf(original, stamps, {
      overlay: (stamp, overlay, size) => renderOverlay(app, stamp.element, overlay, size),
      openRaster: async () => (await import('./pdfjs')).openPdf(asset.blob),
      jpeg: (canvas) => canvasBytes(canvas, 'image/jpeg', 0.92),
      progress: (done, total) => {
        if (done > 0 && done % PROGRESS_EVERY === 0) app.toast(`Annotating page ${done + 1} of ${total}…`);
      },
    });
    const name = asset.name.replace(/\.pdf$/i, '') || timestampedName('quickwb');
    downloadBlob(new Blob([bytes as Uint8Array<ArrayBuffer>], { type: 'application/pdf' }), `${name}-annotated.pdf`);
    app.toast(
      rasterised
        ? 'Exported annotated PDF. The original is protected or damaged, so its pages were saved as pictures.'
        : 'Exported annotated PDF',
    );
  } catch (err) {
    console.error('PDF export failed', err);
    const locked = err instanceof Error && err.name === 'PasswordException';
    app.toast(
      locked ? 'This PDF is password-protected, so it can not be exported.' : 'Could not export the PDF.',
      'error',
    );
  } finally {
    exporting = false;
  }
}
