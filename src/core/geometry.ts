/**
 * Pure 2D math. No DOM, no state. Owner: core-geometry agent.
 * Remember: no absolute epsilons in world units (see types.ts).
 */
import type { Point, Rect } from './types';

export function rectFromPoints(a: Point, b: Point): Rect {
  return {
    x: Math.min(a.x, b.x),
    y: Math.min(a.y, b.y),
    w: Math.abs(b.x - a.x),
    h: Math.abs(b.y - a.y),
  };
}

/** Smallest rect containing all points; null for an empty list. */
export function boundsOfPoints(points: readonly Point[]): Rect | null {
  if (points.length === 0) return null;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const p of points) {
    if (p.x < minX) minX = p.x;
    if (p.y < minY) minY = p.y;
    if (p.x > maxX) maxX = p.x;
    if (p.y > maxY) maxY = p.y;
  }
  return { x: minX, y: minY, w: maxX - minX, h: maxY - minY };
}

/** Bounds of a flat [x0,y0,x1,y1,...] list; null when empty. */
export function boundsOfFlat(points: readonly number[]): Rect | null {
  if (points.length < 2) return null;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (let i = 0; i + 1 < points.length; i += 2) {
    const x = points[i];
    const y = points[i + 1];
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
  }
  return { x: minX, y: minY, w: maxX - minX, h: maxY - minY };
}

export function unionRects(a: Rect, b: Rect): Rect {
  const x = Math.min(a.x, b.x);
  const y = Math.min(a.y, b.y);
  return {
    x,
    y,
    w: Math.max(a.x + a.w, b.x + b.w) - x,
    h: Math.max(a.y + a.h, b.y + b.h) - y,
  };
}

/** Grow (or shrink, if negative) a rect on all sides. Never returns negative w/h. */
export function expandRect(r: Rect, amount: number): Rect {
  const w = r.w + 2 * amount;
  const h = r.h + 2 * amount;
  const cx = r.x + r.w / 2;
  const cy = r.y + r.h / 2;
  const nw = Math.max(0, w);
  const nh = Math.max(0, h);
  return { x: w >= 0 ? r.x - amount : cx, y: h >= 0 ? r.y - amount : cy, w: nw, h: nh };
}

/** True when the rects overlap or touch. */
export function rectsIntersect(a: Rect, b: Rect): boolean {
  return a.x <= b.x + b.w && b.x <= a.x + a.w && a.y <= b.y + b.h && b.y <= a.y + a.h;
}

/** True when `inner` lies entirely within `outer`. */
export function rectContainsRect(outer: Rect, inner: Rect): boolean {
  return (
    inner.x >= outer.x &&
    inner.y >= outer.y &&
    inner.x + inner.w <= outer.x + outer.w &&
    inner.y + inner.h <= outer.y + outer.h
  );
}

export function rectContainsPoint(r: Rect, p: Point): boolean {
  return p.x >= r.x && p.x <= r.x + r.w && p.y >= r.y && p.y <= r.y + r.h;
}

export function rectCenter(r: Rect): Point {
  return { x: r.x + r.w / 2, y: r.y + r.h / 2 };
}

/** Rotate `p` around `pivot` by `angle` radians (clockwise in y-down screen space). */
export function rotatePoint(p: Point, pivot: Point, angle: number): Point {
  if (angle === 0) return { x: p.x, y: p.y };
  const c = Math.cos(angle);
  const s = Math.sin(angle);
  const dx = p.x - pivot.x;
  const dy = p.y - pivot.y;
  return { x: pivot.x + dx * c - dy * s, y: pivot.y + dx * s + dy * c };
}

export function distance(a: Point, b: Point): number {
  return Math.hypot(b.x - a.x, b.y - a.y);
}

export function distanceToSegment(p: Point, a: Point, b: Point): number {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const len2 = dx * dx + dy * dy;
  // Exact zero check: a degenerate segment is a point (scale-independent).
  if (len2 === 0 || !Number.isFinite(len2)) return distance(p, a);
  let t = ((p.x - a.x) * dx + (p.y - a.y) * dy) / len2;
  t = Math.max(0, Math.min(1, t));
  return Math.hypot(p.x - (a.x + t * dx), p.y - (a.y + t * dy));
}

function cross(o: Point, a: Point, b: Point): number {
  return (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x);
}

function onSegment(p: Point, a: Point, b: Point): boolean {
  return (
    p.x >= Math.min(a.x, b.x) &&
    p.x <= Math.max(a.x, b.x) &&
    p.y >= Math.min(a.y, b.y) &&
    p.y <= Math.max(a.y, b.y)
  );
}

export function segmentsIntersect(a1: Point, a2: Point, b1: Point, b2: Point): boolean {
  const d1 = Math.sign(cross(b1, b2, a1));
  const d2 = Math.sign(cross(b1, b2, a2));
  const d3 = Math.sign(cross(a1, a2, b1));
  const d4 = Math.sign(cross(a1, a2, b2));
  if (d1 * d2 < 0 && d3 * d4 < 0) return true;
  if (d1 === 0 && onSegment(a1, b1, b2)) return true;
  if (d2 === 0 && onSegment(a2, b1, b2)) return true;
  if (d3 === 0 && onSegment(b1, a1, a2)) return true;
  if (d4 === 0 && onSegment(b2, a1, a2)) return true;
  return false;
}

/** True when segment a-b intersects or lies inside the rect. */
export function segmentIntersectsRect(a: Point, b: Point, r: Rect): boolean {
  if (rectContainsPoint(r, a) || rectContainsPoint(r, b)) return true;
  // Quick reject on bounding boxes.
  if (!rectsIntersect(rectFromPoints(a, b), r)) return false;
  const tl = { x: r.x, y: r.y };
  const tr = { x: r.x + r.w, y: r.y };
  const br = { x: r.x + r.w, y: r.y + r.h };
  const bl = { x: r.x, y: r.y + r.h };
  return (
    segmentsIntersect(a, b, tl, tr) ||
    segmentsIntersect(a, b, tr, br) ||
    segmentsIntersect(a, b, br, bl) ||
    segmentsIntersect(a, b, bl, tl)
  );
}

/** Even-odd point-in-polygon test. */
export function pointInPolygon(p: Point, polygon: readonly Point[]): boolean {
  let inside = false;
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    const a = polygon[i];
    const b = polygon[j];
    if (a.y > p.y !== b.y > p.y) {
      const x = ((b.x - a.x) * (p.y - a.y)) / (b.y - a.y) + a.x;
      if (p.x < x) inside = !inside;
    }
  }
  return inside;
}

// ------------------------------------------------------------- ellipses
// Exact (zoom-independent) ellipse queries for an axis-aligned ellipse centred
// on the origin with semi-axes rx, ry > 0. Callers move points into that frame.
// All math is relative (p / r), so it holds at any scale.

/** (x/rx)^2 + (y/ry)^2: < 1 inside, 1 on the outline, > 1 outside. */
export function ellipseLevel(p: Point, rx: number, ry: number): number {
  const u = p.x / rx;
  const v = p.y / ry;
  return u * u + v * v;
}

/** Bisection for Eberly's root (robust; stops when the interval no longer shrinks). */
function ellipseRoot(r0: number, z0: number, z1: number, g: number): number {
  const n0 = r0 * z0;
  let s0 = z1 - 1;
  let s1 = g < 0 ? 0 : Math.hypot(n0, z1) - 1;
  let s = 0;
  for (let i = 0; i < 1100; i++) {
    s = (s0 + s1) / 2;
    if (s === s0 || s === s1) break;
    const a = n0 / (s + r0);
    const b = z1 / (s + 1);
    const v = a * a + b * b - 1;
    if (v > 0) s0 = s;
    else if (v < 0) s1 = s;
    else break;
  }
  return s;
}

/**
 * Euclidean distance from `p` to the OUTLINE of the ellipse (from inside or
 * outside). D. Eberly, "Distance from a Point to an Ellipse".
 */
export function distanceToEllipse(p: Point, rx: number, ry: number): number {
  // Work in the first quadrant with e0 >= e1.
  let y0 = Math.abs(p.x);
  let y1 = Math.abs(p.y);
  let e0 = rx;
  let e1 = ry;
  if (e1 > e0) {
    [e0, e1] = [e1, e0];
    [y0, y1] = [y1, y0];
  }
  if (y1 > 0) {
    if (y0 > 0) {
      const z0 = y0 / e0;
      const z1 = y1 / e1;
      const g = z0 * z0 + z1 * z1 - 1;
      if (g === 0) return 0;
      const r0 = (e0 / e1) * (e0 / e1);
      const sbar = ellipseRoot(r0, z0, z1, g);
      const x0 = (r0 * y0) / (sbar + r0);
      const x1 = y1 / (sbar + 1);
      return Math.hypot(x0 - y0, x1 - y1);
    }
    return Math.abs(y1 - e1);
  }
  const numer0 = e0 * y0;
  const denom0 = e0 * e0 - e1 * e1;
  if (numer0 < denom0) {
    const xde0 = numer0 / denom0;
    const x0 = e0 * xde0;
    const x1 = e1 * Math.sqrt(Math.max(0, 1 - xde0 * xde0));
    return Math.hypot(x0 - y0, x1);
  }
  return Math.abs(y0 - e0);
}

/**
 * Distance between segment a-b and the ellipse OUTLINE (0 when the segment
 * crosses or touches it). `filled`: the interior counts too, so a segment
 * inside the ellipse is at distance 0.
 */
export function segmentEllipseDistance(a: Point, b: Point, rx: number, ry: number, filled: boolean): number {
  const ux = a.x / rx;
  const uy = a.y / ry;
  const du = (b.x - a.x) / rx;
  const dv = (b.y - a.y) / ry;
  // level(t) - 1 along the segment is the convex quadratic A t^2 + B t + C.
  const A = du * du + dv * dv;
  const B = 2 * (ux * du + uy * dv);
  const C = ux * ux + uy * uy - 1;
  const at = (t: number): number => (A * t + B) * t + C;
  const tMin = A > 0 ? Math.max(0, Math.min(1, -B / (2 * A))) : 0;
  const minF = Math.min(at(0), at(1), at(tMin));
  const maxF = Math.max(at(0), at(1));
  if (minF <= 0 && (filled || maxF >= 0)) return 0;
  if (maxF < 0) {
    // Fully inside: distance to the boundary is concave there, so an end is closest.
    return Math.min(distanceToEllipse(a, rx, ry), distanceToEllipse(b, rx, ry));
  }
  // Fully outside a convex region: the distance is convex along the segment.
  const d = (t: number): number => distanceToEllipse({ x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t }, rx, ry);
  let lo = 0;
  let hi = 1;
  for (let i = 0; i < 80 && hi - lo > 1e-15; i++) {
    const m1 = lo + (hi - lo) / 3;
    const m2 = hi - (hi - lo) / 3;
    if (d(m1) <= d(m2)) hi = m2;
    else lo = m1;
  }
  return Math.min(d(0), d(1), d((lo + hi) / 2));
}

/** Ramer-Douglas-Peucker simplification. `tolerance` is in the same units as the points. */
export function simplifyPoints(points: readonly Point[], tolerance: number): Point[] {
  if (points.length <= 2 || !(tolerance > 0)) return points.slice();
  const keep = simplifyMask(points.length, tolerance, (i, first, last) => distanceToSegment(points[i], points[first], points[last]));
  return points.filter((_, i) => keep[i] === 1);
}

/**
 * The Douglas-Peucker loop: which of `count` items stay (1), given the error item i would have if everything between
 * `first` and `last` were dropped.
 */
export function simplifyMask(count: number, tolerance: number, error: (i: number, first: number, last: number) => number): Uint8Array {
  const keep = new Uint8Array(count);
  if (count === 0) return keep;
  keep[0] = 1;
  keep[count - 1] = 1;
  // Iterative to avoid deep recursion on long strokes.
  const stack: Array<[number, number]> = [[0, count - 1]];
  while (stack.length > 0) {
    const item = stack.pop();
    if (!item) break;
    const [first, last] = item;
    let maxD = -1;
    let idx = -1;
    for (let i = first + 1; i < last; i++) {
      const d = error(i, first, last);
      if (d > maxD) {
        maxD = d;
        idx = i;
      }
    }
    if (idx !== -1 && maxD > tolerance) {
      keep[idx] = 1;
      stack.push([first, idx], [idx, last]);
    }
  }
  return keep;
}

/** Normalize an angle to (-PI, PI]. */
export function normalizeAngle(a: number): number {
  if (!Number.isFinite(a)) return 0;
  const twoPi = Math.PI * 2;
  let r = a % twoPi;
  if (r <= -Math.PI) r += twoPi;
  else if (r > Math.PI) r -= twoPi;
  return r;
}

/** Snap an angle to the nearest multiple of `step` radians. */
export function snapAngle(a: number, step: number): number {
  if (!(step > 0)) return a;
  return Math.round(a / step) * step;
}

/** Point on the quadratic curve start -> end that passes through `mid` at t=0.5, at parameter t. */
export function curveThroughPoint(start: Point, mid: Point, end: Point, t: number): Point {
  const c = curveControlPoint(start, mid, end);
  const u = 1 - t;
  return {
    x: u * u * start.x + 2 * u * t * c.x + t * t * end.x,
    y: u * u * start.y + 2 * u * t * c.y + t * t * end.y,
  };
}

/** Bezier control point for the curve above: 2*mid - (start+end)/2. */
export function curveControlPoint(start: Point, mid: Point, end: Point): Point {
  return { x: 2 * mid.x - (start.x + end.x) / 2, y: 2 * mid.y - (start.y + end.y) / 2 };
}

export function flatToPoints(flat: readonly number[]): Point[] {
  const out: Point[] = [];
  for (let i = 0; i + 1 < flat.length; i += 2) out.push({ x: flat[i], y: flat[i + 1] });
  return out;
}

export function pointsToFlat(points: readonly Point[]): number[] {
  const out: number[] = [];
  for (const p of points) out.push(p.x, p.y);
  return out;
}
