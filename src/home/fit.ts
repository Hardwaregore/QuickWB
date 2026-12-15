/**
 * The camera of a board's thumbnail. Pure (unit-tested). Zoom-independent:
 * every size is relative to what is on the board.
 */
import { fitRect } from '../core/camera';
import { contentBounds } from '../core/elements';
import type { Camera, Viewport, WBElement } from '../core/types';

/** The card shows at least this many stroke widths, so that a single dot stays a dot. */
const MIN_STROKES = 40;
/** Air around the content, as a fraction of the card's shorter side. */
const PADDING = 0.08;

/** Frames all of `elements` in `size`; null when there is nothing to show. */
export function thumbnailCamera(elements: readonly WBElement[], size: Viewport): Camera | null {
  const bounds = contentBounds(elements);
  if (!bounds || ![bounds.x, bounds.y, bounds.w, bounds.h].every(Number.isFinite)) return null;
  let min = 0;
  for (const el of elements) {
    const stroke = el.style.strokeWidth * MIN_STROKES;
    if (Number.isFinite(stroke)) min = Math.max(min, stroke);
  }
  const w = Math.max(bounds.w, min);
  const h = Math.max(bounds.h, min * (size.h / size.w));
  if (!(w > 0) && !(h > 0)) return null;
  const rect = { x: bounds.x - (w - bounds.w) / 2, y: bounds.y - (h - bounds.h) / 2, w, h };
  return fitRect(rect, size, Math.min(size.w, size.h) * PADDING);
}
