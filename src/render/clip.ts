/**
 * Pure screen-space geometry helpers for the renderer: adaptive curve
 * flattening that only refines what is visible, and JS-side clipping of huge
 * polylines / polygons (canvas path coordinates are float32 and Skia uses
 * absolute tolerances, so astronomically large coordinates must never reach it).
 *
 * All coordinates here are SCREEN px (float64). Flat point lists are
 * [x0, y0, x1, y1, ...].
 */

/** Screen-space clip window. */
export interface Box {
  readonly x0: number;
  readonly y0: number;
  readonly x1: number;
  readonly y1: number;
}

/** Coordinates beyond this many px are clipped in JS before reaching the canvas. */
export const CLIP_LIMIT = 1e5;
/** Maximum chord error of flattened curves, screen px. */
export const FLATTEN_TOLERANCE = 0.25;
/** Recursion guard for flattening (2^-48 of a quarter turn is far below float64 needs). */
const MAX_DEPTH = 48;

export function boxIntersects(b: Box, x0: number, y0: number, x1: number, y1: number): boolean {
  return x0 <= b.x1 && x1 >= b.x0 && y0 <= b.y1 && y1 >= b.y0;
}

/** True when any coordinate of the flat list is beyond +-limit (or not finite). */
export function exceedsLimit(pts: readonly number[], limit: number = CLIP_LIMIT): boolean {
  for (let i = 0; i < pts.length; i++) {
    const v = pts[i];
    if (!(v <= limit && v >= -limit)) return true;
  }
  return false;
}

function min3(a: number, b: number, c: number): number {
  return a < b ? (a < c ? a : c) : b < c ? b : c;
}
function max3(a: number, b: number, c: number): number {
  return a > b ? (a > c ? a : c) : b > c ? b : c;
}

/**
 * Flatten the quadratic Bezier (x0,y0) -(cx,cy)- (x1,y1), appending points
 * (excluding the start point) to `out`. Pieces whose control hull misses
 * `view` are emitted as a single chord: the chord lies inside the hull, so it
 * stays outside the view and neither strokes nor fills change visibly.
 */
export function flattenQuad(
  out: number[],
  x0: number,
  y0: number,
  cx: number,
  cy: number,
  x1: number,
  y1: number,
  view: Box,
  tol: number = FLATTEN_TOLERANCE,
  depth = 0,
): void {
  const visible = boxIntersects(view, min3(x0, cx, x1), min3(y0, cy, y1), max3(x0, cx, x1), max3(y0, cy, y1));
  // Max distance of the curve from its chord is |p0 - 2c + p1| / 4.
  const err = Math.hypot(x0 - 2 * cx + x1, y0 - 2 * cy + y1) / 4;
  if (!visible || !(err > tol) || depth >= MAX_DEPTH) {
    out.push(x1, y1);
    return;
  }
  const ax = (x0 + cx) / 2;
  const ay = (y0 + cy) / 2;
  const bx = (cx + x1) / 2;
  const by = (cy + y1) / 2;
  const mx = (ax + bx) / 2;
  const my = (ay + by) / 2;
  flattenQuad(out, x0, y0, ax, ay, mx, my, view, tol, depth + 1);
  flattenQuad(out, mx, my, bx, by, x1, y1, view, tol, depth + 1);
}

/**
 * Flatten the elliptical arc p(t) = c + a*cos(t) + b*sin(t), t from t0 to t1
 * (a, b are the screen-space semi-axis vectors; any affine image of a circle
 * works). Appends points for t in (t0, t1] to `out`. Only pieces whose hull
 * intersects `view` are refined until the chord error is below `tol`.
 */
export function flattenArc(
  out: number[],
  cx: number,
  cy: number,
  ax: number,
  ay: number,
  bx: number,
  by: number,
  t0: number,
  t1: number,
  view: Box,
  tol: number = FLATTEN_TOLERANCE,
): void {
  const span = t1 - t0;
  if (!Number.isFinite(span) || span === 0) {
    out.push(cx + ax * Math.cos(t1) + bx * Math.sin(t1), cy + ay * Math.cos(t1) + by * Math.sin(t1));
    return;
  }
  // Largest radius of the affine circle image (operator norm of [a b]).
  const p = ax * ax + ay * ay;
  const q = bx * bx + by * by;
  const r = ax * bx + ay * by;
  const radius = Math.sqrt((p + q) / 2 + Math.sqrt(((p - q) / 2) ** 2 + r * r));
  // Hull reasoning needs pieces of at most a quarter turn.
  const n = Math.max(1, Math.ceil(Math.abs(span) / (Math.PI / 2) - 1e-9));
  for (let i = 0; i < n; i++) {
    arcPiece(out, cx, cy, ax, ay, bx, by, t0 + (span * i) / n, t0 + (span * (i + 1)) / n, radius, view, tol, 0);
  }
}

function arcPiece(
  out: number[],
  cx: number,
  cy: number,
  ax: number,
  ay: number,
  bx: number,
  by: number,
  t0: number,
  t1: number,
  radius: number,
  view: Box,
  tol: number,
  depth: number,
): void {
  const c1 = Math.cos(t1);
  const s1 = Math.sin(t1);
  const x1 = cx + ax * c1 + bx * s1;
  const y1 = cy + ay * c1 + by * s1;
  const h = Math.abs(t1 - t0) / 2;
  const err = radius * (1 - Math.cos(h));
  if (!(err > tol) || depth >= MAX_DEPTH || !Number.isFinite(radius)) {
    out.push(x1, y1);
    return;
  }
  const c0 = Math.cos(t0);
  const s0 = Math.sin(t0);
  const x0 = cx + ax * c0 + bx * s0;
  const y0 = cy + ay * c0 + by * s0;
  // A circular arc of <= 90 deg lies in the triangle (start, end, tangent intersection).
  const m = (t0 + t1) / 2;
  const k = 1 / Math.cos(h);
  const cm = Math.cos(m) * k;
  const sm = Math.sin(m) * k;
  const tx = cx + ax * cm + bx * sm;
  const ty = cy + ay * cm + by * sm;
  if (!boxIntersects(view, min3(x0, x1, tx), min3(y0, y1, ty), max3(x0, x1, tx), max3(y0, y1, ty))) {
    out.push(x1, y1);
    return;
  }
  arcPiece(out, cx, cy, ax, ay, bx, by, t0, m, radius, view, tol, depth + 1);
  arcPiece(out, cx, cy, ax, ay, bx, by, m, t1, radius, view, tol, depth + 1);
}

/**
 * Liang-Barsky: parametric range [t0, t1] of the segment inside the box, or
 * null when the segment misses it.
 */
export function clipSegment(
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  box: Box,
): [number, number] | null {
  const dx = x1 - x0;
  const dy = y1 - y0;
  let t0 = 0;
  let t1 = 1;
  const edges: Array<[number, number]> = [
    [-dx, x0 - box.x0],
    [dx, box.x1 - x0],
    [-dy, y0 - box.y0],
    [dy, box.y1 - y0],
  ];
  for (const [p, q] of edges) {
    if (p === 0) {
      if (q < 0) return null;
      continue;
    }
    const t = q / p;
    if (p < 0) {
      if (t > t1) return null;
      if (t > t0) t0 = t;
    } else {
      if (t < t0) return null;
      if (t < t1) t1 = t;
    }
  }
  if (!(t0 <= t1)) return null;
  return [t0, t1];
}

/** A visible piece of a clipped polyline and its distance from the polyline start (for dash phase). */
export interface PolylinePiece {
  readonly pts: number[];
  readonly offset: number;
}

/**
 * Clip an open (or closed) polyline against the box. Consecutive visible
 * segments are chained into one piece. `offset` is the arc length from the
 * original start to the piece start, so dash patterns stay in phase.
 */
export function clipPolyline(pts: readonly number[], closed: boolean, box: Box): PolylinePiece[] {
  const n = Math.floor(pts.length / 2);
  const pieces: PolylinePiece[] = [];
  if (n === 0) return pieces;
  if (n === 1) {
    const x = pts[0];
    const y = pts[1];
    if (x >= box.x0 && x <= box.x1 && y >= box.y0 && y <= box.y1) pieces.push({ pts: [x, y], offset: 0 });
    return pieces;
  }
  const segs = closed ? n : n - 1;
  let acc = 0;
  let cur: number[] | null = null;
  for (let i = 0; i < segs; i++) {
    const j = (i + 1) % n;
    const ax = pts[2 * i];
    const ay = pts[2 * i + 1];
    const bx = pts[2 * j];
    const by = pts[2 * j + 1];
    const len = Math.hypot(bx - ax, by - ay);
    const range = clipSegment(ax, ay, bx, by, box);
    if (range) {
      const [t0, t1] = range;
      const sx = t0 === 0 ? ax : ax + (bx - ax) * t0;
      const sy = t0 === 0 ? ay : ay + (by - ay) * t0;
      const ex = t1 === 1 ? bx : ax + (bx - ax) * t1;
      const ey = t1 === 1 ? by : ay + (by - ay) * t1;
      if (cur && t0 === 0) {
        cur.push(ex, ey);
      } else {
        cur = [sx, sy, ex, ey];
        pieces.push({ pts: cur, offset: acc + len * t0 });
      }
      if (t1 < 1) cur = null;
    } else {
      cur = null;
    }
    if (Number.isFinite(len)) acc += len;
  }
  return pieces;
}

/** Sutherland-Hodgman: clip a closed polygon against the box. Returns [] when nothing remains. */
export function clipPolygon(pts: readonly number[], box: Box): number[] {
  let poly = pts.slice(0, Math.floor(pts.length / 2) * 2);
  const planes: Array<(x: number, y: number) => number> = [
    (x) => x - box.x0,
    (x) => box.x1 - x,
    (_x, y) => y - box.y0,
    (_x, y) => box.y1 - y,
  ];
  for (let k = 0; k < 4; k++) {
    const dist = planes[k];
    const n = poly.length / 2;
    if (n === 0) break;
    const next: number[] = [];
    for (let i = 0; i < n; i++) {
      const j = (i + 1) % n;
      const ax = poly[2 * i];
      const ay = poly[2 * i + 1];
      const bx = poly[2 * j];
      const by = poly[2 * j + 1];
      const da = dist(ax, ay);
      const db = dist(bx, by);
      if (da >= 0) next.push(ax, ay);
      if ((da >= 0) !== (db >= 0)) {
        const t = da / (da - db);
        // Snap onto the plane exactly so clipped edges are perfectly straight.
        let x = ax + (bx - ax) * t;
        let y = ay + (by - ay) * t;
        if (k === 0) x = box.x0;
        else if (k === 1) x = box.x1;
        else if (k === 2) y = box.y0;
        else y = box.y1;
        if (Number.isFinite(x) && Number.isFinite(y)) next.push(x, y);
      }
    }
    poly = next;
  }
  return poly.length >= 6 ? poly : [];
}
