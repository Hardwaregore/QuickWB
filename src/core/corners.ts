/**
 * Rounded corners of rects, diamonds and sticky notes (Style.cornerRadius).
 * Pure functions, no DOM. server/mcp-elements.ts mirrors boxCornerRadius,
 * diamondFillets and labelInset for the MCP server's SVG and note sizes
 * (tests/corners.test.ts holds the two together).
 *
 * REPRESENTATION
 *  cornerRadius is a SHARE, not a length: 0 = sharp corners, 0.5 = as round
 *  as the shape can be. For a rect or note the corner radius is
 *  cornerRadius * min(w, h) (0.5 gives a pill / circle); for a diamond it is
 *  how far the rounding reaches along each edge, as a share of the edge's
 *  length (0.5: the arcs meet at the edge midpoints). A share needs no unit
 *  conversion at any zoom, keeps the look when the shape is resized, and means
 *  the same on every shape of a mixed selection; its range is bounded, so a
 *  slider covers all of it.
 *
 *  Absent = the look shapes had before the setting existed: rects keep
 *  min(0.08 * min(w, h), 12 * strokeWidth), notes 0.04 * min(w, h), diamonds
 *  sharp corners. Such elements draw exactly as before and their labels keep
 *  their old width.
 */
import type { Style } from './types';

/** The largest share (see the file comment). */
export const MAX_CORNER_RADIUS = 0.5;

export type CornerShape = 'rect' | 'diamond' | 'note';

/** Element types (and tools: they share the names) that take a corner radius. */
export function takesCornerRadius(type: string): type is CornerShape {
  return type === 'rect' || type === 'diamond' || type === 'note';
}

/** A usable cornerRadius from untrusted input: a finite number clamped to 0..MAX_CORNER_RADIUS, else undefined. */
export function cornerRadiusValue(v: unknown): number | undefined {
  if (typeof v !== 'number' || !Number.isFinite(v)) return undefined;
  return Math.min(MAX_CORNER_RADIUS, Math.max(0, v));
}

const finite = (n: number): number => (Number.isFinite(n) ? n : 0);

/** The share a shape without cornerRadius looks closest to (rects: the usual case, before the stroke cap). */
export function defaultCornerShare(type: CornerShape): number {
  return type === 'rect' ? 0.08 : type === 'note' ? 0.04 : 0;
}

/** World corner radius of a rect / note box, before it is limited to half of each side. */
export function boxCornerRadius(type: 'rect' | 'note', w: number, h: number, style: Pick<Style, 'strokeWidth' | 'cornerRadius'>): number {
  const m = Math.min(finite(w), finite(h));
  const share = cornerRadiusValue(style.cornerRadius);
  if (share !== undefined) return share * m;
  if (type === 'note') return m * 0.04;
  const sw = finite(style.strokeWidth);
  return sw > 0 ? Math.min(m * 0.08, 12 * sw) : m * 0.08;
}

interface Sized {
  readonly type: string;
  readonly w: number;
  readonly h: number;
  readonly style: Pick<Style, 'strokeWidth' | 'cornerRadius'>;
}

/** The share the element is drawn with (what the style panel's slider shows); 0 for other types. */
export function cornerShare(el: Sized): number {
  if (!takesCornerRadius(el.type)) return 0;
  const share = cornerRadiusValue(el.style.cornerRadius);
  if (share !== undefined) return share;
  if (el.type === 'diamond') return 0;
  const m = Math.min(finite(el.w), finite(el.h));
  if (!(m > 0)) return defaultCornerShare(el.type);
  return Math.min(MAX_CORNER_RADIUS, boxCornerRadius(el.type, el.w, el.h, el.style) / m);
}

/** One rounded diamond corner in element-local coordinates: an arc of radius r about (cx, cy) from angle `from` to `to` (to > from). */
export interface Fillet {
  readonly cx: number;
  readonly cy: number;
  readonly r: number;
  readonly from: number;
  readonly to: number;
}

/**
 * The four rounded corners of a w x h diamond (top, right, bottom, left: the
 * drawing order, clockwise on screen), or null when it has sharp corners
 * (share 0, an empty box, or numbers that do not work out).
 */
export function diamondFillets(w: number, h: number, share: number): Fillet[] | null {
  const s = cornerRadiusValue(share) ?? 0;
  if (!(s > 0) || !(w > 0) || !(h > 0)) return null;
  const vs = [
    [w / 2, 0],
    [w, h / 2],
    [w / 2, h],
    [0, h / 2],
  ] as const;
  const out: Fillet[] = [];
  for (let i = 0; i < 4; i++) {
    const [vx, vy] = vs[i];
    const [px, py] = vs[(i + 3) % 4];
    const [nx, ny] = vs[(i + 1) % 4];
    const e1 = Math.hypot(px - vx, py - vy);
    const e2 = Math.hypot(nx - vx, ny - vy);
    const u1x = (px - vx) / e1;
    const u1y = (py - vy) / e1;
    const u2x = (nx - vx) / e2;
    const u2y = (ny - vy) / e2;
    const d = s * Math.min(e1, e2);
    // Half the angle at the vertex, and the bisector pointing inside.
    const half = Math.acos(Math.max(-1, Math.min(1, u1x * u2x + u1y * u2y))) / 2;
    const bl = Math.hypot(u1x + u2x, u1y + u2y);
    const r = d * Math.tan(half);
    const reach = d / Math.cos(half);
    const cx = vx + ((u1x + u2x) / bl) * reach;
    const cy = vy + ((u1y + u2y) / bl) * reach;
    const from = Math.atan2(vy + u1y * d - cy, vx + u1x * d - cx);
    const to = from + (Math.PI - 2 * half);
    if (![r, cx, cy, from, to].every(Number.isFinite) || !(r > 0)) return null;
    out.push({ cx, cy, r, from, to });
  }
  return out;
}

/** 1 - cos 45°: how far a quarter circle of radius 1 is from its box corner along the diagonal, per side. */
const DIAGONAL_INSET = 1 - Math.SQRT1_2;

/**
 * Extra room on each side of a shape label (added to labelPadding) so the
 * text keeps clear of rounded corners: the inset of the corner arc at 45° for
 * rects and notes, how far the rounded side corner pulls in for diamonds.
 * 0 when cornerRadius is absent (labels keep the width they always had).
 */
export function labelInset(el: Sized): number {
  const share = cornerRadiusValue(el.style.cornerRadius);
  if (share === undefined || !takesCornerRadius(el.type)) return 0;
  const w = finite(el.w);
  const h = finite(el.h);
  if (!(w > 0) || !(h > 0)) return 0;
  if (el.type === 'diamond') {
    const e = Math.hypot(w, h) / 2;
    const d = share * e;
    const sin = h / (2 * e);
    const cos = w / (2 * e);
    const inset = (d * (1 - sin)) / cos;
    return Number.isFinite(inset) && inset > 0 ? Math.min(inset, w / 2) : 0;
  }
  const r = Math.min(boxCornerRadius(el.type, w, h, el.style), w / 2, h / 2);
  return r > 0 ? DIAGONAL_INSET * r : 0;
}
