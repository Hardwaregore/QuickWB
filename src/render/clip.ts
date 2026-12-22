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
 * Distance-aware "does this piece matter" test for flattening. With reach 0
 * it is the plain hull-vs-view overlap test. With reach r > 0 (the curve is
 * the centre line of a stroke of half-width r) a piece matters when its hull
 * comes within r of the view, unless one of its end points (a curve point)
 * is within r of every view corner: the stroke then covers the whole view
 * and the piece's detail is invisible.
 */
function matters(
  view: Box,
  reach: number,
  hx0: number,
  hy0: number,
  hx1: number,
  hy1: number,
  ax: number,
  ay: number,
  bx: number,
  by: number,
): boolean {
  if (!(reach > 0)) return boxIntersects(view, hx0, hy0, hx1, hy1);
  const dx = Math.max(0, view.x0 - hx1, hx0 - view.x1);
  const dy = Math.max(0, view.y0 - hy1, hy0 - view.y1);
  if (!(Math.hypot(dx, dy) <= reach)) return false;
  return !(discCoversBox(ax, ay, reach, view) || discCoversBox(bx, by, reach, view));
}

/** True when the disc (x, y, r) contains the whole box. */
export function discCoversBox(x: number, y: number, r: number, b: Box): boolean {
  const fx = Math.max(Math.abs(x - b.x0), Math.abs(x - b.x1));
  const fy = Math.max(Math.abs(y - b.y0), Math.abs(y - b.y1));
  return Math.hypot(fx, fy) <= r;
}

/**
 * Flatten the quadratic Bezier (x0,y0) -(cx,cy)- (x1,y1), appending points
 * (excluding the start point) to `out`. Pieces whose control hull misses
 * `view` are emitted as a single chord: the chord lies inside the hull, so it
 * stays outside the view and neither strokes nor fills change visibly.
 * `reach` > 0: the curve is the centre line of a stroke of that half-width;
 * refinement then follows the stroke edges instead (see `matters`).
 * `lens` (optional) receives, per appended point, the TRUE arc length of the
 * curve piece ending there (not its chord), so dash phases computed from it do
 * not depend on how the view happened to subdivide the curve.
 * Returns false when it stopped halfway, because `out` would hold more than
 * `cap` numbers.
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
  reach = 0,
  lens?: number[],
  cap = Infinity,
): boolean {
  return quadPiece(out, x0, y0, cx, cy, x1, y1, view, tol, reach, 0, lens, cap);
}

function quadPiece(
  out: number[],
  x0: number,
  y0: number,
  cx: number,
  cy: number,
  x1: number,
  y1: number,
  view: Box,
  tol: number,
  reach: number,
  depth: number,
  lens: number[] | undefined,
  cap: number,
): boolean {
  const visible = matters(view, reach, min3(x0, cx, x1), min3(y0, cy, y1), max3(x0, cx, x1), max3(y0, cy, y1), x0, y0, x1, y1);
  // Max distance of the curve from its chord is |p0 - 2c + p1| / 4.
  const err = Math.hypot(x0 - 2 * cx + x1, y0 - 2 * cy + y1) / 4;
  if (!visible || !(err > tol) || depth >= MAX_DEPTH) {
    out.push(x1, y1);
    lens?.push(quadLength(x0, y0, cx, cy, x1, y1));
    return out.length <= cap;
  }
  const ax = (x0 + cx) / 2;
  const ay = (y0 + cy) / 2;
  const bx = (cx + x1) / 2;
  const by = (cy + y1) / 2;
  const mx = (ax + bx) / 2;
  const my = (ay + by) / 2;
  return (
    quadPiece(out, x0, y0, ax, ay, mx, my, view, tol, reach, depth + 1, lens, cap) &&
    quadPiece(out, mx, my, bx, by, x1, y1, view, tol, reach, depth + 1, lens, cap)
  );
}

/** Gauss-Legendre nodes / weights on [-1, 1] (5 points). */
const GL_X = [0, -0.5384693101056831, 0.5384693101056831, -0.906179845938664, 0.906179845938664];
const GL_W = [0.5688888888888889, 0.47862867049936647, 0.47862867049936647, 0.23692688505618908, 0.23692688505618908];

/** Integral of f over [t0, t1] with `n` equal Gauss-Legendre panels. */
function integrate(f: (t: number) => number, t0: number, t1: number, n: number): number {
  const hw = (t1 - t0) / (2 * n);
  let sum = 0;
  for (let i = 0; i < n; i++) {
    const mid = t0 + (2 * i + 1) * hw;
    for (let k = 0; k < GL_X.length; k++) sum += GL_W[k] * f(mid + GL_X[k] * hw);
  }
  return sum * hw;
}

/** Arc length of the quadratic Bezier (closed form; numeric where that is ill-conditioned). */
export function quadLength(x0: number, y0: number, cx: number, cy: number, x1: number, y1: number): number {
  const ax = x0 - 2 * cx + x1;
  const ay = y0 - 2 * cy + y1;
  const bx = 2 * (cx - x0);
  const by = 2 * (cy - y0);
  const A = 4 * (ax * ax + ay * ay);
  const B = 4 * (ax * bx + ay * by);
  const C = bx * bx + by * by;
  const chord = Math.hypot(x1 - x0, y1 - y0);
  if (!(A > 1e-12 * C) || !(C > 0)) {
    // (Nearly) straight, or starting at the control point.
    if (!(A > 0)) return chord;
  } else {
    const sabc = 2 * Math.sqrt(A + B + C);
    const a2 = Math.sqrt(A);
    const a32 = 2 * A * a2;
    const c2 = 2 * Math.sqrt(C);
    const ba = B / a2;
    const num = 2 * a2 + ba + sabc;
    const den = ba + c2;
    if (num > 0 && den > 0) {
      const len = (a32 * sabc + a2 * B * (sabc - c2) + (4 * C * A - B * B) * Math.log(num / den)) / (4 * a32);
      if (Number.isFinite(len) && len >= chord * (1 - 1e-9)) return len;
    }
  }
  // Numeric, split where the speed is smallest (a cusp when the curve turns back on itself).
  const speed = (t: number): number => Math.hypot(2 * ax * t + bx, 2 * ay * t + by);
  const tm = A > 0 ? Math.min(1, Math.max(0, -B / (2 * A))) : 0;
  const len = (tm > 0 ? integrate(speed, 0, tm, 16) : 0) + (tm < 1 ? integrate(speed, tm, 1, 16) : 0);
  return Number.isFinite(len) ? Math.max(len, chord) : chord;
}

/** Arc length of p(t) = c + a cos t + b sin t over [t0, t1] (panels of at most pi / 32). */
export function arcLength(ax: number, ay: number, bx: number, by: number, t0: number, t1: number): number {
  const n = Math.max(1, Math.ceil(Math.abs(t1 - t0) / (Math.PI / 32)));
  const len = Math.abs(
    integrate((t) => {
      const s = Math.sin(t);
      const c = Math.cos(t);
      return Math.hypot(bx * c - ax * s, by * c - ay * s);
    }, t0, t1, n),
  );
  return Number.isFinite(len) ? len : Infinity;
}

/**
 * Flatten the elliptical arc p(t) = c + a*cos(t) + b*sin(t), t from t0 to t1
 * (a, b are the screen-space semi-axis vectors; any affine image of a circle
 * works). Appends points for t in (t0, t1] to `out`. Only pieces whose hull
 * intersects `view` are refined until the chord error is below `tol`
 * (`reach`, `lens`, `cap` and the result: see flattenQuad).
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
  reach = 0,
  lens?: number[],
  cap = Infinity,
): boolean {
  const span = t1 - t0;
  if (!Number.isFinite(span) || span === 0) {
    out.push(cx + ax * Math.cos(t1) + bx * Math.sin(t1), cy + ay * Math.cos(t1) + by * Math.sin(t1));
    lens?.push(0);
    return out.length <= cap;
  }
  // Largest radius of the affine circle image (operator norm of [a b]).
  const p = ax * ax + ay * ay;
  const q = bx * bx + by * by;
  const r = ax * bx + ay * by;
  const radius = Math.sqrt((p + q) / 2 + Math.sqrt(((p - q) / 2) ** 2 + r * r));
  // Hull reasoning needs pieces of at most a quarter turn.
  const n = Math.max(1, Math.ceil(Math.abs(span) / (Math.PI / 2) - 1e-9));
  for (let i = 0; i < n; i++) {
    if (!arcPiece(out, cx, cy, ax, ay, bx, by, t0 + (span * i) / n, t0 + (span * (i + 1)) / n, radius, view, tol, reach, 0, lens, cap)) return false;
  }
  return true;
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
  reach: number,
  depth: number,
  lens: number[] | undefined,
  cap: number,
): boolean {
  const c1 = Math.cos(t1);
  const s1 = Math.sin(t1);
  const x1 = cx + ax * c1 + bx * s1;
  const y1 = cy + ay * c1 + by * s1;
  const h = Math.abs(t1 - t0) / 2;
  const err = radius * (1 - Math.cos(h));
  if (!(err > tol) || depth >= MAX_DEPTH || !Number.isFinite(radius)) {
    out.push(x1, y1);
    lens?.push(arcLength(ax, ay, bx, by, t0, t1));
    return out.length <= cap;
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
  if (!matters(view, reach, min3(x0, x1, tx), min3(y0, y1, ty), max3(x0, x1, tx), max3(y0, y1, ty), x0, y0, x1, y1)) {
    out.push(x1, y1);
    lens?.push(arcLength(ax, ay, bx, by, t0, t1));
    return out.length <= cap;
  }
  return (
    arcPiece(out, cx, cy, ax, ay, bx, by, t0, m, radius, view, tol, reach, depth + 1, lens, cap) &&
    arcPiece(out, cx, cy, ax, ay, bx, by, m, t1, radius, view, tol, reach, depth + 1, lens, cap)
  );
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
 * `lens[i]` (optional) is the true length of segment i (the curve piece it
 * flattens, see flattenQuad); the chord length is used where it is missing.
 */
export function clipPolyline(pts: readonly number[], closed: boolean, box: Box, lens?: readonly number[]): PolylinePiece[] {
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
    const len = segmentLength(lens, i, ax, ay, bx, by);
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
  // Closed: a piece running through the start point continues the last one (no cap pair at the seam).
  if (closed && cur !== null && pieces.length >= 2 && pieces[0].offset === 0 && pieces[0].pts[0] === pts[0] && pieces[0].pts[1] === pts[1]) {
    const first = pieces.shift();
    if (first) cur.push(...first.pts.slice(2));
  }
  return pieces;
}

/** True length of segment i: lens[i] when given and finite, else the chord. */
function segmentLength(lens: readonly number[] | undefined, i: number, ax: number, ay: number, bx: number, by: number): number {
  const l = lens?.[i];
  return l !== undefined && Number.isFinite(l) && l > 0 ? l : Math.hypot(bx - ax, by - ay);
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

/** Shoelace orientation fix: every polygon of a stroke outline winds the same way (so nonzero = union). */
function orient(poly: number[]): number[] {
  let a = 0;
  const n = poly.length / 2;
  for (let i = 0; i < n; i++) {
    const j = (i + 1) % n;
    a += poly[2 * i] * poly[2 * j + 1] - poly[2 * j] * poly[2 * i + 1];
  }
  if (a >= 0) return poly;
  const out: number[] = [];
  for (let i = n - 1; i >= 0; i--) out.push(poly[2 * i], poly[2 * i + 1]);
  return out;
}

function distToSegment(px: number, py: number, ax: number, ay: number, bx: number, by: number): number {
  const dx = bx - ax;
  const dy = by - ay;
  const l2 = dx * dx + dy * dy;
  const t = l2 > 0 ? Math.min(1, Math.max(0, ((px - ax) * dx + (py - ay) * dy) / l2)) : 0;
  return Math.hypot(px - (ax + dx * t), py - (ay + dy * t));
}

/** An open or closed screen-space polyline (flat point list). */
export interface Polyline {
  readonly pts: readonly number[];
  readonly closed: boolean;
  /** True length per segment (see clipPolyline); chords where missing. */
  readonly lens?: readonly number[];
}

/** Upper bound on dash intervals per segment (the visible part of a segment spans about one period). */
const MAX_DASHES = 4096;

/**
 * Outline of a round-capped, round-joined stroke of half-width `r` along
 * `lines`, for strokes too wide to hand to the canvas (screen line widths
 * are capped; a clamped width would move the stroke edges). Returns
 * polygons (float64 screen px, each clipped to `clip`, all wound the same
 * way) whose nonzero union is the stroke: one quad per centre-line segment
 * plus a disc per cap / join (only the visible arc is refined). Segments are
 * first clipped to `clip` grown by r, so far-away geometry costs nothing.
 * When the stroke covers the whole of `clip`, returns just that rectangle.
 * `dash` = [on, off, ...] lengths along the centre line (true width based),
 * or null for a solid stroke.
 */
export function strokeOutline(
  lines: readonly Polyline[],
  r: number,
  dash: readonly number[] | null,
  clip: Box,
  tol: number = FLATTEN_TOLERANCE,
): number[][] {
  const polys: number[][] = [];
  if (!(r > 0) || !Number.isFinite(r)) return polys;
  const full = [clip.x0, clip.y0, clip.x1, clip.y0, clip.x1, clip.y1, clip.x0, clip.y1];
  const g = r + 2;
  const reachBox: Box = { x0: clip.x0 - g, y0: clip.y0 - g, x1: clip.x1 + g, y1: clip.y1 + g };
  const period = dash ? dash.reduce((a, b) => a + b, 0) : 0;
  const pattern = dash && period > 0 && Number.isFinite(period) && dash.every((d) => d >= 0) ? dash : null;
  let covered = false;

  const disc = (x: number, y: number): void => {
    if (covered || !Number.isFinite(x) || !Number.isFinite(y)) return;
    if (discCoversBox(x, y, r, clip)) {
      covered = true;
      return;
    }
    const dx = Math.max(0, clip.x0 - x, x - clip.x1);
    const dy = Math.max(0, clip.y0 - y, y - clip.y1);
    if (!(Math.hypot(dx, dy) < r)) return;
    const out = [x + r, y];
    flattenArc(out, x, y, r, 0, 0, r, 0, Math.PI * 2, clip, tol);
    const poly = clipPolygon(out, clip);
    if (poly.length >= 6) polys.push(orient(poly));
  };
  const quad = (ax: number, ay: number, bx: number, by: number): void => {
    if (covered) return;
    const len = Math.hypot(bx - ax, by - ay);
    if (!(len > 0) || !Number.isFinite(len)) return;
    let all = true;
    for (let k = 0; k < 8 && all; k += 2) all = distToSegment(full[k], full[k + 1], ax, ay, bx, by) <= r;
    if (all) {
      covered = true;
      return;
    }
    const nx = (-(by - ay) / len) * r;
    const ny = ((bx - ax) / len) * r;
    const poly = clipPolygon([ax + nx, ay + ny, bx + nx, by + ny, bx - nx, by - ny, ax - nx, ay - ny], clip);
    if (poly.length >= 6) polys.push(orient(poly));
  };
  // Nearly collinear joins (flattened curves): the triangles between the two quads' end edges, within tolerance of the disc.
  const wedge = (x: number, y: number, dx0: number, dy0: number, dx1: number, dy1: number): void => {
    if (covered) return;
    for (const k of [r, -r]) {
      const poly = clipPolygon([x, y, x - dy0 * k, y + dx0 * k, x - dy1 * k, y + dx1 * k], clip);
      if (poly.length >= 6) polys.push(orient(poly));
    }
  };
  // Sag of the round join beyond those triangles.
  const joinGap = (dx0: number, dy0: number, dx1: number, dy1: number): number => {
    const c = Math.min(1, Math.max(-1, dx0 * dx1 + dy0 * dy1));
    return r * (1 - Math.sqrt((1 + c) / 2));
  };

  for (const line of lines) {
    if (covered) break;
    const pts = line.pts;
    const n = Math.floor(pts.length / 2);
    if (n === 0) continue;
    if (n === 1) {
      disc(pts[0], pts[1]);
      continue;
    }
    const segs = line.closed ? n : n - 1;
    let acc = 0;
    // Ink that reached the end vertex of the previous segment: position and unit direction.
    let pending: { x: number; y: number; dx: number; dy: number } | null = null;
    for (let i = 0; i < segs && !covered; i++) {
      const j = (i + 1) % n;
      const ax = pts[2 * i];
      const ay = pts[2 * i + 1];
      const bx = pts[2 * j];
      const by = pts[2 * j + 1];
      const len = Math.hypot(bx - ax, by - ay);
      if (!(len > 0) || !Number.isFinite(len)) {
        if (!Number.isFinite(len) && pending) {
          disc(pending.x, pending.y);
          pending = null;
        }
        continue;
      }
      const range = clipSegment(ax, ay, bx, by, reachBox);
      const ranges: Array<[number, number]> = [];
      // Dash positions run along the true length (view-independent phase), mapped linearly onto the chord.
      const tl = segmentLength(line.lens, i, ax, ay, bx, by);
      if (range) {
        const [t0, t1] = range;
        if (!pattern) {
          ranges.push([t0, t1]);
        } else {
          const s0 = acc + tl * t0;
          const s1 = acc + tl * t1;
          let s = Math.floor(s0 / period) * period;
          let k = 0;
          for (let guard = 0; s < s1 && guard < MAX_DASHES; guard++) {
            const e = s + pattern[k];
            if (k % 2 === 0) {
              const u0 = Math.max(s, s0);
              const u1 = Math.min(e, s1);
              if (u1 >= u0) ranges.push([u0 <= s0 ? t0 : (u0 - acc) / tl, u1 >= s1 ? t1 : (u1 - acc) / tl]);
            }
            s = e;
            k = (k + 1) % pattern.length;
          }
        }
      }
      const ux = (bx - ax) / len;
      const uy = (by - ay) / len;
      const startClipped = range !== null && range[0] > 0;
      const endClipped = range !== null && range[1] < 1;
      if (pending && !(ranges.length > 0 && ranges[0][0] === 0)) {
        disc(pending.x, pending.y);
        pending = null;
      }
      for (const [u0, u1] of ranges) {
        const x0 = u0 === 0 ? ax : ax + (bx - ax) * u0;
        const y0 = u0 === 0 ? ay : ay + (by - ay) * u0;
        const x1 = u1 === 1 ? bx : ax + (bx - ax) * u1;
        const y1 = u1 === 1 ? by : ay + (by - ay) * u1;
        if (u0 === 0 && pending) {
          if (joinGap(pending.dx, pending.dy, ux, uy) > tol * 0.2) disc(ax, ay);
          else wedge(ax, ay, pending.dx, pending.dy, ux, uy);
        } else if (!(startClipped && range !== null && u0 === range[0])) {
          disc(x0, y0);
        }
        pending = null;
        quad(x0, y0, x1, y1);
        if (u1 === 1) pending = { x: bx, y: by, dx: ux, dy: uy };
        else if (!(endClipped && range !== null && u1 === range[1])) disc(x1, y1);
      }
      acc += tl;
    }
    if (pending) disc(pending.x, pending.y);
  }
  return covered ? [orient(full)] : polys;
}
