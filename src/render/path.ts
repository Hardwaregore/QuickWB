/**
 * Screen-space path builder + canvas emission with JS-side clipping.
 * Curves are flattened in float64 (refined only where visible) and huge
 * coordinates are clipped before they reach the float32 canvas path.
 */
import {
  type Box,
  CLIP_LIMIT,
  FLATTEN_TOLERANCE,
  clipPolygon,
  clipPolyline,
  exceedsLimit,
  flattenArc,
  flattenQuad,
  strokeOutline,
} from './clip';

export type Ctx2D = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;

export interface SubPath {
  readonly pts: number[];
  /** True length of each segment (lens[i]: point i -> i + 1): curve arc length for flattened curves, for dash phases. */
  readonly lens: number[];
  closed: boolean;
}

/**
 * Curve pieces of one path before the rest of it is drawn more coarsely. Far
 * more than any drawing needs: a scribble of a hundred thousand points all
 * over the window gets there.
 */
const MAX_PIECES = 500_000;
/**
 * The same for the centre line of an outlined stroke: when the view is about
 * one half-width away from all of a curve, all of it matters, and it can be
 * any size.
 */
const MAX_REACHING = 4096;

export class PathBuilder {
  readonly subs: SubPath[] = [];
  private cur: SubPath | null = null;

  /**
   * `view` = the region that must look right (viewport grown by stroke/shadow
   * margins). `reach` > 0: this path is the centre line of a stroke of that
   * half-width that will be outlined with `fillStrokeOutline` (curves are then
   * refined where the stroke EDGES are near the view, see clip.flattenQuad).
   */
  // Fields assigned by hand (no parameter properties): the server loads this file with Node's type stripping.
  readonly view: Box;
  readonly reach: number;
  private tolerance = FLATTEN_TOLERANCE;
  /** Points that curves may still add beyond one each. */
  private room: number;

  constructor(view: Box, reach = 0) {
    this.view = view;
    this.reach = reach;
    this.room = reach > 0 ? MAX_REACHING : MAX_PIECES;
  }

  moveTo(x: number, y: number): this {
    this.cur = { pts: [x, y], lens: [], closed: false };
    this.subs.push(this.cur);
    return this;
  }

  lineTo(x: number, y: number): this {
    if (!this.cur) return this.moveTo(x, y);
    const p = this.cur.pts;
    this.cur.lens.push(Math.hypot(x - p[p.length - 2], y - p[p.length - 1]));
    p.push(x, y);
    return this;
  }

  quadTo(cx: number, cy: number, x: number, y: number): this {
    if (!this.cur) return this.moveTo(x, y);
    const { pts, lens } = this.cur;
    const x0 = pts[pts.length - 2];
    const y0 = pts[pts.length - 1];
    return this.curve(this.cur, (tol, cap) => flattenQuad(pts, x0, y0, cx, cy, x, y, this.view, tol, this.reach, lens, cap));
  }

  /** Adds the pieces of a curve: `flatten` gets the tolerance and how long `pts` may become, and says if that was enough. */
  private curve({ pts, lens }: SubPath, flatten: (tol: number, cap: number) => boolean): this {
    const start = pts.length;
    const measured = lens.length;
    while (!flatten(this.tolerance, start + 2 * (1 + this.room))) {
      pts.length = start;
      lens.length = measured;
      this.tolerance *= 4;
      this.room = this.reach > 0 ? MAX_REACHING : MAX_PIECES;
    }
    this.room -= (pts.length - start) / 2 - 1;
    return this;
  }

  /** Arc p(t) = c + a cos t + b sin t; connects from the current point (or starts a subpath). */
  arc(cx: number, cy: number, ax: number, ay: number, bx: number, by: number, t0: number, t1: number): this {
    const sx = cx + ax * Math.cos(t0) + bx * Math.sin(t0);
    const sy = cy + ay * Math.cos(t0) + by * Math.sin(t0);
    this.lineTo(sx, sy);
    if (!this.cur) return this;
    const { pts, lens } = this.cur;
    return this.curve(this.cur, (tol, cap) => flattenArc(pts, cx, cy, ax, ay, bx, by, t0, t1, this.view, tol, this.reach, lens, cap));
  }

  close(): this {
    if (this.cur) this.cur.closed = true;
    this.cur = null;
    return this;
  }

  /** Closed polygon from a flat point list. */
  polygon(pts: readonly number[]): this {
    if (pts.length < 2) return this;
    this.moveTo(pts[0], pts[1]);
    for (let i = 2; i + 1 < pts.length; i += 2) this.lineTo(pts[i], pts[i + 1]);
    return this.close();
  }
}

function addPolyline(ctx: Ctx2D, pts: readonly number[], closed: boolean): void {
  if (pts.length < 2) return;
  ctx.moveTo(pts[0], pts[1]);
  if (pts.length === 2) {
    // A single point: zero-length segment so round caps draw a dot.
    ctx.lineTo(pts[0], pts[1]);
    return;
  }
  for (let i = 2; i + 1 < pts.length; i += 2) ctx.lineTo(pts[i], pts[i + 1]);
  if (closed) ctx.closePath();
}

/** Fill all closed subpaths (open ones are treated as closed, like canvas does). */
export function fillPath(ctx: Ctx2D, path: PathBuilder): void {
  ctx.beginPath();
  for (const sub of path.subs) {
    const pts = exceedsLimit(sub.pts) ? clipPolygon(sub.pts, path.view) : sub.pts;
    if (pts.length >= 6) addPolyline(ctx, pts, true);
  }
  ctx.fill();
}

/**
 * Stroke all subpaths with the context's current stroke settings. Clipped
 * pieces of dashed strokes are stroked one by one with a dash offset that
 * keeps the pattern in phase with the unclipped path.
 *
 * Dashed subpaths that leave the view are always clipped to it: off-view
 * curve pieces are flattened to single chords (shorter than the curve, and
 * which pieces those are depends on the view), so letting the canvas measure
 * the dash pattern along them would make dashes slide along curves while
 * panning. The offset of each visible piece comes from the TRUE lengths
 * (SubPath.lens) instead.
 */
export function strokePath(ctx: Ctx2D, path: PathBuilder, dashed: boolean): void {
  ctx.beginPath();
  const separate: Array<{ pts: number[]; offset: number }> = [];
  for (const sub of path.subs) {
    if (dashed ? insideBox(sub.pts, path.view) : !exceedsLimit(sub.pts)) {
      addPolyline(ctx, sub.pts, sub.closed);
      continue;
    }
    for (const piece of clipPolyline(sub.pts, sub.closed, path.view, sub.lens)) {
      if (dashed) separate.push(piece);
      else addPolyline(ctx, piece.pts, false);
    }
  }
  ctx.stroke();
  if (separate.length === 0) return;
  const base = ctx.lineDashOffset;
  const period = ctx.getLineDash().reduce((a, b) => a + b, 0);
  for (const piece of separate) {
    ctx.beginPath();
    addPolyline(ctx, piece.pts, false);
    ctx.lineDashOffset = base + (period > 0 ? piece.offset % period : 0);
    ctx.stroke();
  }
  ctx.lineDashOffset = base;
}

/**
 * Fill the true outline of a round-capped / round-joined stroke of width
 * `lw` along the path (for widths beyond what the canvas may stroke): all
 * pieces go into ONE path filled once with the nonzero rule, so opacity and
 * blend modes stay uniform. Uses the context's current fillStyle.
 */
export function fillStrokeOutline(ctx: Ctx2D, path: PathBuilder, lw: number, dash: readonly number[] | null): void {
  fillPolygons(ctx, strokeOutline(path.subs, lw / 2, dash, path.view));
}

/** Fill the union of polygons that all wind the same way, as one path, with the context's current fillStyle. */
export function fillPolygons(ctx: Ctx2D, polys: readonly (readonly number[])[]): void {
  if (polys.length === 0) return;
  ctx.beginPath();
  for (const poly of polys) addPolyline(ctx, poly, true);
  ctx.fill('nonzero');
}

function insideBox(pts: readonly number[], b: Box): boolean {
  for (let i = 0; i + 1 < pts.length; i += 2) {
    const x = pts[i];
    const y = pts[i + 1];
    if (!(x >= b.x0 && x <= b.x1 && y >= b.y0 && y <= b.y1)) return false;
  }
  return true;
}

/** Viewport box grown by `margin` px on every side. */
export function viewBox(w: number, h: number, margin: number): Box {
  const m = Number.isFinite(margin) ? Math.min(Math.max(0, margin), CLIP_LIMIT) : 0;
  return { x0: -m, y0: -m, x1: w + m, y1: h + m };
}
