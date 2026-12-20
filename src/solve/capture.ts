/**
 * Renders the highlighted region to the picture the model sees and collects
 * the typed text inside it. Owner: solve-session agent.
 */
import type { App } from '../app';
import { THEMES } from '../core/constants';
import { elementAABB, elementIntersectsRect, renderBounds } from '../core/elements';
import { expandRect, rectsIntersect } from '../core/geometry';
import type { GraphElement, Rect, WBElement } from '../core/types';
import { curveToLine } from '../graph/model';
import { ensureMathReady } from '../math';
import { renderScene } from '../render/renderer';
import type { SolveCapture } from './types';
import { SolveError } from './types';

/** Target for the longer side of the capture, px (what Claude's vision reads comfortably). */
export const CAPTURE_LONG_SIDE_PX = 1568;
/** Never magnify the on-screen size by more than this. */
export const CAPTURE_MAX_UPSCALE = 3;
/**
 * Each side of the capture is at least this many px (tiny highlights are padded by scaling):
 * this lifts the upscale cap, but never the long-side cap.
 */
export const CAPTURE_MIN_SIDE_PX = 64;
/** Fraction of the region's longer side added around it, so strokes touching the edge are not cut. */
export const CAPTURE_MARGIN = 0.04;

const UNREADABLE = 'Could not read that part of the board.';

/** A usable region: finite numbers and w, h > 0 (normalised copy), else null. */
export function normalizeRegion(rect: Rect | null | undefined): Rect | null {
  if (!rect) return null;
  const { x, y, w, h } = rect;
  if (![x, y, w, h, x + w, y + h].every(Number.isFinite)) return null;
  if (w === 0 || h === 0) return null;
  // A rect dragged "backwards" (negative size) is the same area.
  return { x: Math.min(x, x + w), y: Math.min(y, y + h), w: Math.abs(w), h: Math.abs(h) };
}

/**
 * Elements that take part in the question: those whose bounds intersect the
 * region (elementIntersectsRect), locked ones included (an uploaded, locked
 * photo of a worksheet is a typical question), in z-order.
 */
export function elementsInRegion(elements: readonly WBElement[], region: Rect): WBElement[] {
  return elements.filter((el) => elementIntersectsRect(el, region));
}

/** What a graph on the board plots, in words. '' for an empty one. */
function graphText(el: GraphElement): string {
  const curves = el.curves.map(curveToLine).filter((line) => line !== '');
  if (curves.length === 0) return '';
  const params = el.params.map((p) => `${p.name} = ${p.value}`);
  return `Graph${el.title === '' ? '' : ` "${el.title}"`}: ${[...curves, ...params].join('; ')}`;
}

function typedTextOf(el: WBElement): string {
  switch (el.type) {
    case 'text':
    case 'rect':
    case 'ellipse':
    case 'diamond':
    case 'note':
      return typeof el.text === 'string' && el.text.trim() !== '' ? el.text : '';
    case 'graph':
      return graphText(el);
    default:
      return '';
  }
}

/**
 * The typed text of those elements (text elements, labels of rect / ellipse /
 * diamond, notes, the expressions of graphs; empty ones skipped) in reading order: top to bottom, then
 * left to right, where elements whose vertical centres are closer than half
 * the smaller of their heights count as the same row. One entry per element.
 *
 * "Same row" is not transitive, so rows are built greedily from the top: each
 * row is measured against its first (topmost) element, never against a
 * neighbour, so a staircase of slightly offset elements cannot chain into one row.
 */
export function regionText(elements: readonly WBElement[], region: Rect): string[] {
  const items = elementsInRegion(elements, region)
    .map((el) => {
      const box = elementAABB(el);
      return { text: typedTextOf(el), x: box.x, cy: box.y + box.h / 2, h: box.h };
    })
    .filter((it) => it.text !== '' && Number.isFinite(it.x) && Number.isFinite(it.cy));
  // Array.prototype.sort is stable: ties keep z-order.
  items.sort((a, b) => a.cy - b.cy);

  const out: string[] = [];
  let row: typeof items = [];
  const flush = (): void => {
    row.sort((a, b) => a.x - b.x);
    for (const it of row) out.push(it.text);
    row = [];
  };
  for (const it of items) {
    const first = row[0];
    if (first && !(it.cy - first.cy < Math.min(it.h, first.h) / 2)) flush();
    row.push(it);
  }
  flush();
  return out;
}

/**
 * Output raster for a region at camera zoom `zoom`: the region is first grown
 * by CAPTURE_MARGIN on every side, then scaled so the longer side is
 * CAPTURE_LONG_SIDE_PX -- but magnified at most CAPTURE_MAX_UPSCALE x relative
 * to its on-screen size (grown.w * zoom), unless that would leave the shorter
 * side under CAPTURE_MIN_SIDE_PX (then it is scaled up to that, as far as the
 * long-side cap allows), and with both sides at least 1 px.
 * Returns the grown world rect, the integer pixel size and `scale` (px per
 * world unit) such that width ~= rect.w * scale. Works at any zoom depth
 * (1e-12 .. 1e12): no absolute world-unit constants. A non-finite or
 * non-positive `zoom` means "unknown": the upscale cap is not applied.
 */
export function captureGeometry(region: Rect, zoom: number): { rect: Rect; width: number; height: number; scale: number } {
  const rect = expandRect(region, Math.max(region.w, region.h) * CAPTURE_MARGIN);
  const long = Math.max(rect.w, rect.h);
  const short = Math.min(rect.w, rect.h);
  if (!(long > 0) || !Number.isFinite(long)) return { rect, width: 1, height: 1, scale: 1 };
  const fit = CAPTURE_LONG_SIDE_PX / long;
  let scale = fit;
  if (Number.isFinite(zoom) && zoom > 0) scale = Math.min(scale, zoom * CAPTURE_MAX_UPSCALE);
  if (short > 0) scale = Math.max(scale, Math.min(CAPTURE_MIN_SIDE_PX / short, fit));
  const px = (world: number): number => Math.min(CAPTURE_LONG_SIDE_PX, Math.max(1, Math.round(world * scale)));
  return { rect, width: px(rect.w), height: px(rect.h), scale };
}

/**
 * The world rectangle a captureGeometry raster covers exactly. renderScene puts
 * world (rect.x, rect.y) at pixel (0, 0) and draws `scale` px per world unit, so
 * the image spans width / scale world units: the grown rect, give or take the
 * rounding of the pixel size (and the long-side cap). Positions the model gives
 * in pixels of the image map back through this rect (layout.ts, vision.ts).
 */
export function capturedRect(rect: Rect, width: number, height: number, scale: number): Rect {
  if (!(scale > 0) || !Number.isFinite(scale)) return { ...rect };
  return { x: rect.x, y: rect.y, w: width / scale, h: height / scale };
}

/** Bytes per btoa call: a multiple of 3, so the pieces concatenate into one valid base64 string. */
const BASE64_CHUNK_BYTES = 3 * 8192;

/** Base64 of a blob's bytes (no data: prefix), encoded piecewise so a large image never becomes one huge argument list. */
export async function blobToBase64(blob: Blob): Promise<string> {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  const parts: string[] = [];
  for (let i = 0; i < bytes.length; i += BASE64_CHUNK_BYTES) {
    const chunk = bytes.subarray(i, i + BASE64_CHUNK_BYTES);
    parts.push(btoa(String.fromCharCode.apply(null, chunk as unknown as number[])));
  }
  return parts.join('');
}

/** Elements the renderer will not cull for a capture of `rect` (same test as renderScene; unknown bounds count). */
function elementsDrawnIn(elements: readonly WBElement[], rect: Rect): WBElement[] {
  return elements.filter((el) => {
    const b = renderBounds(el);
    return ![b.x, b.y, b.w, b.h].every(Number.isFinite) || rectsIntersect(b, rect);
  });
}

/**
 * Render the region to a PNG:
 *  - app.images.renderWhenReady(...) with the elements that can show up in the
 *    capture, so pasted images are decoded and PDF pages rendered (not the whole
 *    board's: every image given is held at full resolution),
 *  - a canvas of captureGeometry's size, filled with the LIGHT theme background,
 *  - renderScene(ctx, elements, { x: rect.x, y: rect.y, z: scale }, { w, h },
 *      { theme: 'light', pixelRatio: 1, images, editingId: null })
 *    with the elements as they were when the capture was requested
 *    (always the light theme: dark ink on white reads best, and 'ink' follows the theme),
 *  - canvas.toBlob('image/png') -> base64 (no data: prefix),
 *  - release the canvas backing store (width = height = 0).
 * typedText = regionText of the same elements; worldRect = capturedRect (what the image covers).
 * Rejects with SolveError('invalid', "Could not read that part of the board. (reason)")
 * when the region is unusable or the canvas cannot be created or read back
 * (e.g. a tainted image).
 */
export async function captureRegion(app: App, region: Rect): Promise<SolveCapture> {
  let canvas: HTMLCanvasElement | null = null;
  try {
    const { store, images } = app;
    const usable = normalizeRegion(region);
    if (!usable) throw new Error('unusable region');
    const { rect, width, height, scale } = captureGeometry(usable, store.camera.z);
    // One snapshot for the picture and the text, however long the images take to decode.
    const elements = store.elements;
    const typedText = regionText(elements, usable);

    canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.width === width && canvas.height === height ? canvas.getContext('2d') : null;
    if (!ctx) throw new Error('no 2d context');
    // Browsers may hand out a context that silently draws nothing (out of canvas memory): probe one pixel.
    // Safari's fingerprinting protection adds noise to what getImageData returns, so "red" is not exactly 255.
    ctx.fillStyle = '#ff0000';
    ctx.fillRect(width - 1, height - 1, 1, 1);
    const probe = ctx.getImageData(width - 1, height - 1, 1, 1).data;
    if (probe[0] < 128 || probe[1] > 127 || probe[3] < 128) throw new Error('canvas does not draw');

    ctx.fillStyle = THEMES.light.background;
    ctx.fillRect(0, 0, width, height);
    const camera = { x: rect.x, y: rect.y, z: scale };
    const size = { w: width, h: height };
    const target = ctx;
    // Formulas are drawn as formulas (or as their source, if the engine cannot be loaded).
    await ensureMathReady(elementsDrawnIn(elements, rect));
    // Waits for images and renders PDF pages at the capture's resolution.
    await images.renderWhenReady(elementsDrawnIn(elements, rect), camera, size, 1, () =>
      renderScene(target, elements, camera, size, { theme: 'light', pixelRatio: 1, images, editingId: null }),
    );

    const source = canvas;
    // toBlob throws a SecurityError on a tainted canvas; inside the executor that becomes a rejection.
    const blob = await new Promise<Blob | null>((resolve) => source.toBlob(resolve, 'image/png'));
    if (!blob || blob.size === 0) throw new Error('empty image');
    return { imageBase64: await blobToBase64(blob), mediaType: 'image/png', width, height, typedText, worldRect: capturedRect(rect, width, height, scale) };
  } catch (err) {
    // The reason rides along (short): "could not read" alone cannot be told apart on a phone.
    const reason = err instanceof Error && err.message ? ` (${err.message.slice(0, 60)})` : '';
    throw new SolveError('invalid', UNREADABLE + reason, { cause: err });
  } finally {
    if (canvas) {
      // Release the backing store right away instead of waiting for GC.
      canvas.width = 0;
      canvas.height = 0;
    }
  }
}
