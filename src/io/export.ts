/**
 * PNG / PDF export. Owner: io agent.
 *
 * Flow: actions.startExport -> beginExport(): the app enters 'export' mode
 * with an automatic crop; the user adjusts the crop on the board (crop tool)
 * or presses "Auto crop"; the export bar then calls exportAndDownload().
 */
import type { App } from '../app';
import type { Store } from '../core/store';
import type { Rect, WBElement } from '../core/types';

const TODO = (): never => {
  throw new Error('not implemented');
};

export type ExportFormat = 'png' | 'pdf';

export interface ExportSettings {
  readonly format: ExportFormat;
  /** Multiplier on exportBaseScale(): 1, 2 or 4. */
  readonly multiplier: number;
  /** Paint the theme background (false = transparent; forced true for PDF). */
  readonly background: boolean;
}

/**
 * Automatic crop: contentBounds(elements) grown on every side by 4% of its
 * longer side (so the padding is zoom-independent). null when there is
 * nothing on the board.
 */
export function autoCrop(elements: readonly WBElement[]): Rect | null {
  void elements;
  return TODO();
}

/**
 * Enter export mode:
 *  1. remember base scale = current camera.z (see exportBaseScale),
 *  2. store.setMode('export'),
 *  3. crop = autoCrop(elements), or -- for an empty board -- the visible world
 *     rect inset by 15%,
 *  4. if the crop is not comfortably visible (not fully inside the viewport,
 *     or smaller than 1/4 of it), zoomToRect(crop, 96 px padding).
 */
export function beginExport(store: Store): void {
  void store;
  TODO();
}

/** Leave export mode (store.setMode('board')). */
export function endExport(store: Store): void {
  void store;
  TODO();
}

/**
 * Pixels per world unit that "1x" means for the current export session: the
 * camera zoom the user was working at when export started.
 */
export function exportBaseScale(): number {
  return TODO();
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
  void crop;
  void scale;
  return TODO();
}

/**
 * Render the crop to a canvas: waits for images (images.ensure), paints the
 * theme background if requested, then renderScene with a camera
 * { x: crop.x, y: crop.y, z: scale } and pixelRatio 1. Text editing state
 * and overlays are never included.
 */
export async function renderExportCanvas(
  app: App,
  crop: Rect,
  settings: ExportSettings,
): Promise<HTMLCanvasElement> {
  void app;
  void crop;
  void settings;
  return TODO();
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
  void app;
  void settings;
  return TODO();
}

/**
 * exportBlob + downloadBlob("<timestamped>.png|pdf"), toast on success /
 * failure, and endExport on success. Resolves true on success.
 */
export async function exportAndDownload(app: App, settings: ExportSettings): Promise<boolean> {
  void app;
  void settings;
  return TODO();
}
