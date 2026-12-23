/**
 * Strokes of varying width: the rules of PathElement.widths (types.ts). How
 * such a stroke is outlined is in render/widths.ts. Pure functions, no DOM.
 * The server imports this file as it is (mcp-elements.ts), so it may only
 * import types.
 *
 * `widths` holds one factor of style.strokeWidth per point of a freehand path:
 * what pen pressure and tilt did to the pen. Absent = a stroke of even width.
 * It belongs to the points: a list whose length does not match them says
 * nothing and is dropped (matchWidths), so whatever gives a path another
 * number of points loses it. Being factors, the values stay as they are when
 * the path is moved, turned or resized (points and strokeWidth are scaled).
 *
 * Only a solid pen stroke shows them: dashed / dotted paths and highlighters
 * are drawn at their even width and keep the list for when they are solid
 * again.
 *
 * Clients that do not know the field ignore it and draw the even stroke. When
 * one of them moves or resizes the path it sends the points alone; their
 * number is the same, so the list still fits.
 */
import type { PathElement, WBElement } from './types';

export const MIN_WIDTH_FACTOR = 0.02;
export const MAX_WIDTH_FACTOR = 4;

/** One factor within the limits; anything that is no number counts as the even width. */
export function clampWidth(v: number): number {
  return Number.isFinite(v) ? Math.min(MAX_WIDTH_FACTOR, Math.max(MIN_WIDTH_FACTOR, v)) : 1;
}

/** Factors as a recorder stores them: clamped, three decimals. */
export function storedWidths(widths: readonly number[]): number[] {
  return widths.map((v) => Math.round(clampWidth(v) * 1000) / 1000);
}

/** A usable list for `count` points from untrusted input (each value clamped), else undefined. */
export function sanitizeWidths(v: unknown, count: number): number[] | undefined {
  if (!Array.isArray(v) || v.length !== count) return undefined;
  const out = new Array<number>(count);
  for (let i = 0; i < count; i++) {
    const n: unknown = v[i];
    if (typeof n !== 'number' || !Number.isFinite(n)) return undefined;
    out[i] = Math.min(MAX_WIDTH_FACTOR, Math.max(MIN_WIDTH_FACTOR, n));
  }
  return out;
}

/** The widths `el` is drawn with, or null when it is a stroke of even width (see the file comment). */
export function shownWidths(el: PathElement): readonly number[] | null {
  const w = el.widths;
  return w !== undefined && !el.highlighter && el.style.dash === 'solid' && w.length * 2 === el.points.length ? w : null;
}

/** The largest factor `el` is drawn with; 1 for a stroke of even width. */
export function widestFactor(el: PathElement): number {
  const w = shownWidths(el);
  if (!w) return 1;
  let max = 0;
  for (const v of w) if (v > max) max = v;
  return max;
}

/** `el` without widths that do not fit its points; `el` itself when there is nothing to drop. */
export function matchWidths<T extends WBElement>(el: T): T {
  if (el.type !== 'path' || el.widths === undefined || el.widths.length * 2 === el.points.length) return el;
  const { widths: _dropped, ...rest } = el;
  return rest as T;
}
