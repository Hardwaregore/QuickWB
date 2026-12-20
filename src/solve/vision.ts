/**
 * Pixel positions in the captured picture: what size the model sees it at,
 * and how a position it gives maps back onto the board. Pure; no DOM.
 *
 * The Claude API resizes an image that is over its model's limits before the
 * model sees it, and positions the model gives are pixels of THAT image (origin
 * top-left, x right, y down). The guidance is to ask for absolute pixels (the
 * model does poorly with normalized coordinates), to tell the model the size it
 * sees, and to rescale what comes back with the limits of the model called:
 *   tier             models                 long edge   visual tokens
 *   high-resolution  Claude 4.7 and later   2576 px     4784
 *   standard         every other model      1568 px     1568
 * An image costs ceil(w / 28) * ceil(h / 28) visual tokens. The API pads to a
 * multiple of 28 on the right and bottom without moving the origin, so the
 * padded size is never used here.
 *
 * capture.ts already sends at most CAPTURE_LONG_SIDE_PX (1568) on the long side,
 * which every model of the high-resolution tier takes as it is, so for the
 * offered models the model's pixels ARE the sent image's pixels; the rescaling
 * only matters for a model this table does not know.
 */
import type { Point, Rect } from '../core/types';

export interface VisionLimits {
  readonly maxEdge: number;
  readonly maxTokens: number;
}

export const HIGH_RES_LIMITS: VisionLimits = { maxEdge: 2576, maxTokens: 4784 };
export const STANDARD_LIMITS: VisionLimits = { maxEdge: 1568, maxTokens: 1568 };

/** Claude 4.7 and later get the high-resolution limits; an id this does not recognise gets the standard ones (the safe side). */
export function visionLimits(model: string): VisionLimits {
  const m = /^claude-(?:opus|sonnet|haiku|fable)-(\d+)(?:-(\d{1,2}))?(?:-|$)/.exec(model);
  if (!m) return STANDARD_LIMITS;
  const major = Number(m[1]);
  // A date suffix (claude-sonnet-4-20250514) is not a minor version.
  const minor = m[2] !== undefined ? Number(m[2]) : 0;
  return major > 4 || (major === 4 && minor >= 7) ? HIGH_RES_LIMITS : STANDARD_LIMITS;
}

/** Python's round(): halves go to the even neighbour, as the API rounds. */
function roundHalfEven(v: number): number {
  const f = Math.floor(v);
  const diff = v - f;
  if (diff > 0.5) return f + 1;
  if (diff < 0.5) return f;
  return f % 2 === 0 ? f : f + 1;
}

function fits(w: number, h: number, limits: VisionLimits): boolean {
  return (
    Math.ceil(w / 28) * 28 <= limits.maxEdge &&
    Math.ceil(h / 28) * 28 <= limits.maxEdge &&
    Math.ceil(w / 28) * Math.ceil(h / 28) <= limits.maxTokens
  );
}

/**
 * The size the API resizes a `width` x `height` image to (before padding): the
 * largest aspect-preserving size that fits both limits; the image itself when
 * it fits already.
 */
export function resizedImageSize(width: number, height: number, limits: VisionLimits): { width: number; height: number } {
  const w0 = Math.max(1, Math.round(width));
  const h0 = Math.max(1, Math.round(height));
  if (fits(w0, h0, limits)) return { width: w0, height: h0 };
  if (h0 > w0) {
    const t = resizedImageSize(h0, w0, limits);
    return { width: t.height, height: t.width };
  }
  const aspect = w0 / h0;
  let lo = 1;
  let hi = w0;
  while (lo + 1 < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (fits(mid, Math.max(roundHalfEven(mid / aspect), 1), limits)) lo = mid;
    else hi = mid;
  }
  return { width: lo, height: Math.max(roundHalfEven(lo / aspect), 1) };
}

/** The size the model sees a sent `width` x `height` picture at. */
export function modelImageSize(width: number, height: number, model: string): { width: number; height: number } {
  return resizedImageSize(width, height, visionLimits(model));
}

/**
 * A position the model gave (pixels of the image as it saw it, `seen`) as a
 * position in the sent image (`sent`): clamped into the seen image, then scaled.
 */
export function toSentPixels(p: Point, seen: { width: number; height: number }, sent: { width: number; height: number }): Point {
  const x = Math.max(0, Math.min(seen.width, Number.isFinite(p.x) ? p.x : 0));
  const y = Math.max(0, Math.min(seen.height, Number.isFinite(p.y) ? p.y : 0));
  return { x: (x * sent.width) / seen.width, y: (y * sent.height) / seen.height };
}

/** The picture of a solve as layout needs it: its pixel size and the world rectangle it covers. */
export interface SolvePicture {
  readonly width: number;
  readonly height: number;
  readonly rect: Rect;
}

/** A usable picture (positive sizes, finite rect), else null. */
export function solvePicture(width: number, height: number, rect: Rect | null | undefined): SolvePicture | null {
  if (!rect || !(width > 0) || !(height > 0)) return null;
  if (![rect.x, rect.y, rect.w, rect.h].every(Number.isFinite) || !(rect.w > 0) || !(rect.h > 0)) return null;
  return { width, height, rect };
}

/** Pixel (px, py) of the sent picture as a world point (clamped into the picture). */
export function pictureToWorld(picture: SolvePicture, px: number, py: number): Point {
  const u = Math.max(0, Math.min(picture.width, Number.isFinite(px) ? px : 0));
  const v = Math.max(0, Math.min(picture.height, Number.isFinite(py) ? py : 0));
  return { x: picture.rect.x + (u * picture.rect.w) / picture.width, y: picture.rect.y + (v * picture.rect.h) / picture.height };
}
