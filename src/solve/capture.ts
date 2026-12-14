/**
 * Renders the highlighted region to the picture the model sees and collects
 * the typed text inside it. Owner: solve-session agent.
 */
import type { App } from '../app';
import type { Rect, WBElement } from '../core/types';
import type { SolveCapture } from './types';

/** Target for the longer side of the capture, px (what Claude's vision reads comfortably). */
export const CAPTURE_LONG_SIDE_PX = 1568;
/** Never magnify the on-screen size by more than this. */
export const CAPTURE_MAX_UPSCALE = 3;
/** Each side of the capture is at least this many px (tiny highlights are padded by scaling). */
export const CAPTURE_MIN_SIDE_PX = 64;
/** Fraction of the region's longer side added around it, so strokes touching the edge are not cut. */
export const CAPTURE_MARGIN = 0.04;

/** A usable region: finite numbers and w, h > 0 (normalised copy), else null. */
export function normalizeRegion(rect: Rect | null | undefined): Rect | null {
  throw new Error(`not implemented: normalizeRegion(${rect?.x})`);
}

/**
 * Elements that take part in the question: those whose bounds intersect the
 * region (elementIntersectsRect), locked ones included (an uploaded, locked
 * photo of a worksheet is a typical question), in z-order.
 */
export function elementsInRegion(elements: readonly WBElement[], region: Rect): WBElement[] {
  throw new Error(`not implemented: elementsInRegion(${elements.length}, ${region.x})`);
}

/**
 * The typed text of those elements (text elements, labels of rect / ellipse /
 * diamond, notes; empty ones skipped) in reading order: top to bottom, then
 * left to right, where elements whose vertical centres are closer than half
 * the smaller of their heights count as the same row. One entry per element.
 */
export function regionText(elements: readonly WBElement[], region: Rect): string[] {
  throw new Error(`not implemented: regionText(${elements.length}, ${region.x})`);
}

/**
 * Output raster for a region at camera zoom `zoom`: the region is first grown
 * by CAPTURE_MARGIN on every side, then scaled so the longer side is
 * CAPTURE_LONG_SIDE_PX -- but magnified at most CAPTURE_MAX_UPSCALE x relative
 * to its on-screen size (grown.w * zoom), and with both sides at least 1 px.
 * Returns the grown world rect, the integer pixel size and `scale` (px per
 * world unit) such that width ~= rect.w * scale. Works at any zoom depth
 * (1e-12 .. 1e12): no absolute world-unit constants.
 */
export function captureGeometry(region: Rect, zoom: number): { rect: Rect; width: number; height: number; scale: number } {
  throw new Error(`not implemented: captureGeometry(${region.x}, ${zoom})`);
}

/**
 * Render the region to a PNG:
 *  - await app.images.ensure(referencedAssetIds(elements)) so pasted images are decoded,
 *  - a canvas of captureGeometry's size, filled with the LIGHT theme background,
 *  - renderScene(ctx, store.elements, { x: rect.x, y: rect.y, z: scale }, { w, h },
 *      { theme: 'light', pixelRatio: 1, images, editingId: null })
 *    (always the light theme: dark ink on white reads best, and 'ink' follows the theme),
 *  - canvas.toBlob('image/png') -> base64 (FileReader / arrayBuffer; no data: prefix),
 *  - release the canvas backing store (width = height = 0).
 * typedText = regionText(store.elements, region).
 * Rejects with SolveError('invalid', "Could not read that part of the board.")
 * when the canvas cannot be created or read back (e.g. a tainted image).
 */
export async function captureRegion(app: App, region: Rect): Promise<SolveCapture> {
  throw new Error(`not implemented: captureRegion(${app.store.elements.length}, ${region.x})`);
}
