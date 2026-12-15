/**
 * PNG / PDF export. Owner: io agent.
 *
 * Flow: actions.startExport -> beginExport(): the app enters 'export' mode
 * with an automatic crop; the user adjusts the crop on the board (crop tool)
 * or presses "Auto crop"; the export bar then calls exportAndDownload().
 */
import type { App } from '../app';
import { zoomToRect } from '../core/actions';
import { visibleWorldRect, worldRectToScreen } from '../core/camera';
import { MAX_EXPORT_DIMENSION, MAX_EXPORT_PIXELS, THEMES } from '../core/constants';
import { contentBounds } from '../core/elements';
import type { Store } from '../core/store';
import type { Camera, Rect, WBElement } from '../core/types';
import { ensureMathReady } from '../math';
import { renderScene } from '../render/renderer';
import { downloadBlob, timestampedName } from './download';
import { MAX_PAGE_PT, MIN_PAGE_PT, imageToPdf } from './pdf';

export type ExportFormat = 'png' | 'pdf';

export interface ExportSettings {
  readonly format: ExportFormat;
  /** Multiplier on exportBaseScale(): 1, 2 or 4. */
  readonly multiplier: number;
  /** Paint the theme background (false = transparent; forced true for PDF). */
  readonly background: boolean;
}

/** Fraction of the content's longer side added as padding on every side. */
const AUTO_CROP_PADDING = 0.04;
/** CSS px -> PostScript points. */
const PT_PER_PX = 0.75;

let baseScale = 1;
/** The user's camera when export mode was entered; restored by endExport. */
let savedCamera: Camera | null = null;

/**
 * Automatic crop: contentBounds(elements) grown on every side by 4% of its
 * longer side (so the padding is zoom-independent). null when there is
 * nothing on the board.
 */
export function autoCrop(elements: readonly WBElement[]): Rect | null {
  const b = contentBounds(elements);
  if (!b || ![b.x, b.y, b.w, b.h].every(Number.isFinite)) return null;
  const pad = Math.max(b.w, b.h) * AUTO_CROP_PADDING;
  return { x: b.x - pad, y: b.y - pad, w: b.w + 2 * pad, h: b.h + 2 * pad };
}

/**
 * Enter export mode:
 *  1. remember the camera (endExport restores it exactly) and base scale =
 *     its zoom (see exportBaseScale),
 *  2. store.setMode('export'),
 *  3. crop = autoCrop(elements), or -- for an empty board -- the visible world
 *     rect inset by 15%,
 *  4. if the crop is not comfortably visible (not fully inside the viewport,
 *     or smaller than 1/4 of it), zoomToRect(crop, 96 px padding).
 */
export function beginExport(store: Store): void {
  if (store.mode === 'export') return;
  savedCamera = store.camera;
  baseScale = store.camera.z;
  store.setMode('export');
  const vp = store.viewport;
  let crop = autoCrop(store.elements);
  if (!crop) {
    const v = visibleWorldRect(store.camera, vp);
    crop = { x: v.x + v.w * 0.15, y: v.y + v.h * 0.15, w: v.w * 0.7, h: v.h * 0.7 };
  }
  store.setCrop(crop);
  if (!(vp.w > 0 && vp.h > 0)) return;
  const s = worldRectToScreen(store.camera, crop);
  const inside = s.x >= 0 && s.y >= 0 && s.x + s.w <= vp.w && s.y + s.h <= vp.h;
  const small = s.w < vp.w / 4 && s.h < vp.h / 4;
  if (!inside || small) zoomToRect(store, crop, 96);
}

/**
 * Leave export mode (cancel or after a successful export): restore the camera
 * remembered by beginExport, so the user's view is identical before and after
 * an export session at any zoom depth, then store.setMode('board').
 */
export function endExport(store: Store): void {
  if (store.mode === 'export' && savedCamera) store.setCamera(savedCamera);
  savedCamera = null;
  store.setMode('board');
}

/**
 * Pixels per world unit that "1x" means for the current export session: the
 * zoom of the camera remembered when export started (the camera export mode
 * itself sets is never used, so repeated sessions give the same sizes).
 */
export function exportBaseScale(): number {
  return baseScale > 0 && Number.isFinite(baseScale) ? baseScale : 1;
}

/**
 * Output raster size for a crop at `scale` px per world unit, limited to
 * MAX_EXPORT_DIMENSION per side and MAX_EXPORT_PIXELS in total (the scale is
 * reduced uniformly if needed) and at least 1 x 1.
 */
export function exportPixelSize(
  crop: Rect,
  scale: number,
): { width: number; height: number; scale: number; limited: boolean } {
  const cw = Number.isFinite(crop.w) && crop.w > 0 ? crop.w : 0;
  const ch = Number.isFinite(crop.h) && crop.h > 0 ? crop.h : 0;
  let s = Number.isFinite(scale) && scale > 0 ? scale : 1;
  const longest = Math.max(cw, ch);
  if (longest === 0) return { width: 1, height: 1, scale: s, limited: false };
  let limited = false;
  // Avoid overflow to Infinity before limiting (huge crop x huge scale).
  if (!Number.isFinite(longest * s)) {
    s = MAX_EXPORT_DIMENSION / longest;
    limited = true;
  }
  const w = cw * s;
  const h = ch * s;
  const k = Math.min(
    1,
    MAX_EXPORT_DIMENSION / Math.max(w, h),
    // sqrt per factor so w * h cannot overflow
    w > 0 && h > 0 ? Math.sqrt(MAX_EXPORT_PIXELS) / Math.sqrt(w) / Math.sqrt(h) : 1,
  );
  if (k < 1) {
    s *= k;
    limited = true;
  }
  let width = Math.max(1, Math.round(cw * s));
  let height = Math.max(1, Math.round(ch * s));
  // Rounding (or the 1 px minimum) can push past the caps by a pixel.
  width = Math.min(width, MAX_EXPORT_DIMENSION);
  height = Math.min(height, MAX_EXPORT_DIMENSION);
  while (width * height > MAX_EXPORT_PIXELS) {
    if (width >= height) width--;
    else height--;
  }
  return { width, height, scale: s, limited };
}

const TOO_LARGE = 'The export is too large for this browser. Try a smaller scale or crop.';

/**
 * Render the crop to a canvas: paints the theme background if requested, then,
 * once images and PDF pages are ready (images.renderWhenReady), renderScene
 * with a camera
 * { x: crop.x, y: crop.y, z: scale } and pixelRatio 1. Text editing state
 * and overlays are never included.
 */
export async function renderExportCanvas(
  app: App,
  crop: Rect,
  settings: ExportSettings,
): Promise<HTMLCanvasElement> {
  const { store, images } = app;
  const multiplier = Number.isFinite(settings.multiplier) && settings.multiplier > 0 ? settings.multiplier : 1;
  const { width, height, scale } = exportPixelSize(crop, exportBaseScale() * multiplier);
  // First: loading the math engine re-measures elements (their objects change).
  await ensureMathReady(store.elements);
  const elements = store.elements;

  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.width === width && canvas.height === height ? canvas.getContext('2d') : null;
  if (!ctx) throw new Error(TOO_LARGE);
  // Browsers may hand out a context for an oversized canvas that silently draws nothing: probe one pixel.
  ctx.fillStyle = '#ff0000';
  ctx.fillRect(width - 1, height - 1, 1, 1);
  if (ctx.getImageData(width - 1, height - 1, 1, 1).data[0] !== 255) throw new Error(TOO_LARGE);
  ctx.clearRect(0, 0, width, height);

  if (settings.background || settings.format === 'pdf') {
    ctx.fillStyle = THEMES[store.theme].background;
    ctx.fillRect(0, 0, width, height);
  }
  const camera = { x: crop.x, y: crop.y, z: scale };
  const size = { w: width, h: height };
  await images.renderWhenReady(elements, camera, size, 1, () =>
    renderScene(ctx, elements, camera, size, { theme: store.theme, pixelRatio: 1, images, editingId: null }),
  );
  return canvas;
}

function hexToRgb(hex: string): [number, number, number] {
  const m = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})/i.exec(hex);
  return m ? [parseInt(m[1], 16), parseInt(m[2], 16), parseInt(m[3], 16)] : [255, 255, 255];
}

/** Page size in points for a crop at the base scale, scaled uniformly into [3, 14400] where possible. */
export function pdfPageSize(crop: Rect, base: number): { widthPt: number; heightPt: number } {
  let w = crop.w * base * PT_PER_PX;
  let h = crop.h * base * PT_PER_PX;
  if (!(w > 0) || !(h > 0) || !Number.isFinite(w) || !Number.isFinite(h)) {
    // Degenerate crop: keep its aspect if the sides are usable, else a square.
    const aspect = crop.w > 0 && crop.h > 0 && Number.isFinite(crop.w / crop.h) ? crop.w / crop.h : 1;
    w = aspect >= 1 ? MAX_PAGE_PT : MAX_PAGE_PT * aspect;
    h = aspect >= 1 ? MAX_PAGE_PT / aspect : MAX_PAGE_PT;
  }
  const big = Math.max(w, h);
  const small = Math.min(w, h);
  let k = 1;
  if (big > MAX_PAGE_PT) k = MAX_PAGE_PT / big;
  else if (small < MIN_PAGE_PT) k = Math.min(MIN_PAGE_PT / small, MAX_PAGE_PT / big);
  const clamp = (v: number): number => Math.min(MAX_PAGE_PT, Math.max(MIN_PAGE_PT, v));
  return { widthPt: clamp(w * k), heightPt: clamp(h * k) };
}

/**
 * Produce the export blob for store.crop.
 *  - png: canvas.toBlob('image/png').
 *  - pdf: imageToPdf with page size = crop size at base scale in CSS px
 *    converted to points (x 0.75), image at the chosen multiplier.
 * Rejects with a user-presentable Error if the canvas could not be created
 * (too large / out of memory).
 */
export async function exportBlob(app: App, settings: ExportSettings): Promise<Blob> {
  const { store } = app;
  const crop = store.crop ?? autoCrop(store.elements);
  if (!crop) throw new Error('There is nothing to export.');
  const canvas = await renderExportCanvas(app, crop, settings);
  try {
    if (settings.format === 'png') {
      const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png'));
      if (!blob) throw new Error(TOO_LARGE);
      return blob;
    }
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error(TOO_LARGE);
    const data = ctx.getImageData(0, 0, canvas.width, canvas.height);
    return await imageToPdf(
      { rgba: data.data, width: data.width, height: data.height },
      { ...pdfPageSize(crop, exportBaseScale()), title: 'QuickWB board', background: hexToRgb(THEMES[store.theme].background) },
    );
  } finally {
    // Release the (possibly huge) backing store right away instead of waiting for GC.
    canvas.width = 0;
    canvas.height = 0;
  }
}

/**
 * exportBlob + downloadBlob("<timestamped>.png|pdf"), toast on success /
 * failure, and endExport on success. Resolves true on success.
 */
export async function exportAndDownload(app: App, settings: ExportSettings): Promise<boolean> {
  try {
    const blob = await exportBlob(app, settings);
    downloadBlob(blob, `${timestampedName('quickwb')}.${settings.format}`);
    app.toast(`Exported ${settings.format.toUpperCase()}`);
    endExport(app.store);
    return true;
  } catch (err) {
    console.error('Export failed', err);
    // Only our own plain Errors carry user-presentable messages; platform errors (RangeError, DOMException) do not.
    const friendly = err instanceof Error && err.name === 'Error' && err.message;
    // A SecurityError means the browser refused to read back the canvas (an image it treats as cross-origin), not a size problem.
    const security = err instanceof DOMException && err.name === 'SecurityError';
    const fallback = security ? 'Export failed: the browser blocked an image in the crop.' : 'Export failed. Try a smaller scale or crop.';
    app.toast(friendly || fallback, 'error');
    return false;
  }
}
