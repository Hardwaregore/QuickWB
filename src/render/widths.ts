/**
 * Outline of a stroke whose width varies along it (PathElement.widths, see
 * core/widths.ts). Pure functions over plain numbers. All lengths are in one
 * unit: screen px for the canvas, board units for the MCP server's SVG
 * (server/mcp-svg.ts imports this file as it is, hence the `.ts` in the import).
 *
 * THE INK
 *  Two steps: flattenWidths turns the input points into the flattened centre
 *  line with a half-width at each of its points, widthsOutline turns that into
 *  polygons. The ink is the union of the discs at the flattened points and,
 *  between two neighbours, everything between the outer tangent lines of their
 *  discs (each pair fills its convex hull). All polygons wind the same way and
 *  go into ONE path filled once with the nonzero rule, so opacity stays even
 *  where they overlap.
 *
 * BAND between a disc (A, ra) and a disc (B, rb), with u the unit vector from A to
 * B and len their distance:
 *    s = (ra - rb) / len,  c = sqrt(1 - s * s)
 *    left normal  L = u * s + perp(u) * c      perp(x, y) = (-y, x)
 *    right normal R = u * s - perp(u) * c
 *  The tangent lines touch the discs at A + L * ra, B + L * rb and at
 *  A + R * ra, B + R * rb. The band is the polygon
 *    A + R * ra, B + R * rb, B, B + L * rb, A + L * ra, A
 *  (through both centres: the normals lean when the widths differ). When
 *  |ra - rb| >= len the smaller disc lies inside the larger one: there are no
 *  tangent lines and no band, the larger disc is all the ink.
 *
 * JOINTS. Bands that follow each other are joined into one polygon that goes
 *  forwards along their right sides and back along their left sides, so that no
 *  edge runs through the ink (a canvas leaves faint lines along those). Where
 *  two bands meet at a disc (A, ra), with u, s the direction and the s of the
 *  one, u', s' those of the other, the right normal turns by
 *    right = angle(u, u') + asin(s') - asin(s)
 *  and the left one, counted the other way round, by
 *    left = -angle(u, u') + asin(s') - asin(s).
 *  On each side
 *   - above 0 there is a gap: the outline follows the disc from the one tangent
 *     point to the other (at a small angle that is one straight line);
 *   - below 0 the bands overlap: with P and N their normals there, the tangent
 *     lines cross at A + (P + N) * ra / (1 + P . N), which is
 *     ra * tan(|turn| / 2) before the end of the one and after the start of the
 *     other. The outline turns there, if that is at most half of either side.
 *     Else (points close together in a turn tighter than the pen is wide) it
 *     goes to the end of the one, the centre A, and the start of the other: the
 *     bands then simply lie over each other.
 *  Either way the winding is 1 or more all over the ink, never 0 or below: it is
 *  the sum of the bands' and the gap sectors', less one of the two bands inside
 *  of a crossing.
 *
 * ENDS. The first disc of the line is followed around the back, from the left
 *  tangent point to the right one, the last disc around the front. A polygon
 *  also ends at a disc that holds the next one (with a round end) or lies in it
 *  (straight through the centre, as that one is round), and where the ink leaves
 *  the clip box. A disc inside its neighbour's is never drawn.
 */
import { type Box, CLIP_LIMIT, boxIntersects, clipPolygon, clipSegment, discCoversBox, exceedsLimit, flattenArc } from './clip.ts';

/** How far a drawn edge may be from the true one, px. */
export const WIDTH_TOLERANCE = 0.125;
/** Recursion guard, as clip.ts flattenQuad. */
const MAX_DEPTH = 48;
/**
 * Pieces a stroke is flattened into at most, unless it has more points than half of that: far more than any drawn
 * stroke needs. Only one far larger than the view whose edge keeps passing by it gets there; the rest is straight.
 */
const MAX_PIECES = 20_000;
/** Arcs up to this radius have even steps; larger ones are refined only where they show. */
const PLAIN_ARC = 512;

/** A flattened centre line: flat points, and the half-width at each of them. */
export interface WidthLine {
  readonly pts: number[];
  readonly half: number[];
}

/**
 * The centre line of a freehand stroke through (xs[i], ys[i]) with half-width
 * half[i] there. The line is the one an even stroke has: straight from the
 * first point to the first midpoint, a quadratic from midpoint to midpoint with
 * each inner point as its control point, straight to the last point (renderer.ts
 * drawPathElement). The half-width is the mean of both neighbours at a
 * midpoint, half[i] in the middle (t = 0.5) of the quadratic of point i, and
 * linear in t between those.
 *
 * Quadratics are halved until neither the line nor the half-width is off by
 * more than `tol`, but only where the ink can show in `view`, and into
 * MAX_PIECES at most.
 */
export function flattenWidths(
  xs: ArrayLike<number>,
  ys: ArrayLike<number>,
  half: ArrayLike<number>,
  view: Box,
  tol: number = WIDTH_TOLERANCE,
): WidthLine {
  const n = xs.length;
  const out: WidthLine = { pts: [], half: [] };
  if (n === 0) return out;
  const add = (x: number, y: number, r: number): void => {
    out.pts.push(x, y);
    out.half.push(r);
  };
  const limit = Math.max(MAX_PIECES, 2 * n);
  add(xs[0], ys[0], half[0]);
  if (n > 2) {
    let x = (xs[0] + xs[1]) / 2;
    let y = (ys[0] + ys[1]) / 2;
    let r = (half[0] + half[1]) / 2;
    add(x, y, r);
    for (let i = 1; i < n - 1; i++) {
      const x1 = (xs[i] + xs[i + 1]) / 2;
      const y1 = (ys[i] + ys[i + 1]) / 2;
      const r1 = (half[i] + half[i + 1]) / 2;
      quadPiece(out, x, y, xs[i], ys[i], x1, y1, r, half[i], r1, view, tol, limit, 0);
      x = x1;
      y = y1;
      r = r1;
    }
  }
  if (n > 1) add(xs[n - 1], ys[n - 1], half[n - 1]);
  return out;
}

/** The quadratic (x0, y0) -(cx, cy)- (x1, y1) without its start; its half-width is r0, rm, r1 at t = 0, 0.5, 1. */
function quadPiece(
  out: WidthLine,
  x0: number,
  y0: number,
  cx: number,
  cy: number,
  x1: number,
  y1: number,
  r0: number,
  rm: number,
  r1: number,
  view: Box,
  tol: number,
  limit: number,
  depth: number,
): void {
  // Distance of the curve from its chord, and of the half-width from a linear one, at t = 0.5.
  const err = Math.max(Math.hypot(x0 - 2 * cx + x1, y0 - 2 * cy + y1) / 4, Math.abs(rm - (r0 + r1) / 2));
  if (!(err > tol) || depth >= MAX_DEPTH || out.half.length >= limit || !shows(x0, y0, cx, cy, x1, y1, r0, rm, r1, view)) {
    out.pts.push(x1, y1);
    out.half.push(r1);
    return;
  }
  const ax = (x0 + cx) / 2;
  const ay = (y0 + cy) / 2;
  const bx = (cx + x1) / 2;
  const by = (cy + y1) / 2;
  const mx = (ax + bx) / 2;
  const my = (ay + by) / 2;
  quadPiece(out, x0, y0, ax, ay, mx, my, r0, (r0 + rm) / 2, rm, view, tol, limit, depth + 1);
  quadPiece(out, mx, my, bx, by, x1, y1, rm, (rm + r1) / 2, r1, view, tol, limit, depth + 1);
}

/** Can the detail of this piece be seen: its ink reaches the view, and no end disc hides the view whole. */
function shows(x0: number, y0: number, cx: number, cy: number, x1: number, y1: number, r0: number, rm: number, r1: number, view: Box): boolean {
  const dx = Math.max(0, view.x0 - Math.max(x0, cx, x1), Math.min(x0, cx, x1) - view.x1);
  const dy = Math.max(0, view.y0 - Math.max(y0, cy, y1), Math.min(y0, cy, y1) - view.y1);
  if (!(Math.hypot(dx, dy) <= Math.max(r0, rm, r1))) return false;
  return !(discCoversBox(x0, y0, r0, view) || discCoversBox(x1, y1, r1, view));
}

/**
 * The polygons of the ink (see the file comment) along a flattened centre
 * line, to be put in one path and filled once with the nonzero rule. What
 * cannot show in `clip` is left out; polygons with coordinates too large for a
 * canvas are cut to `clip`. When one disc covers all of `clip`, the result is
 * just that rectangle.
 *
 * Degenerate input: points that are not finite or have no width are skipped,
 * a point repeated with the same half-width counts once, a single point is a
 * disc, and repeated points of different widths (or any disc inside its
 * neighbour's) are the larger disc.
 */
export function widthsOutline(line: { readonly pts: readonly number[]; readonly half: readonly number[] }, clip: Box, tol: number = WIDTH_TOLERANCE): number[][] {
  const polys: number[][] = [];
  const x: number[] = [];
  const y: number[] = [];
  const r: number[] = [];
  for (let i = 0; i < line.half.length; i++) {
    const px = line.pts[2 * i];
    const py = line.pts[2 * i + 1];
    const pr = line.half[i];
    if (!(pr > 0) || !Number.isFinite(px) || !Number.isFinite(py) || !Number.isFinite(pr)) continue;
    const last = r.length - 1;
    if (last >= 0 && x[last] === px && y[last] === py && r[last] === pr) continue;
    if (discCoversBox(px, py, pr, clip)) return [[clip.x0, clip.y0, clip.x1, clip.y0, clip.x1, clip.y1, clip.x0, clip.y1]];
    x.push(px);
    y.push(py);
    r.push(pr);
  }
  const n = r.length;

  const emit = (poly: number[]): void => {
    const cut = exceedsLimit(poly) ? clipPolygon(poly, clip) : poly;
    if (cut.length >= 6) polys.push(cut);
  };

  // The polygon being built: the points along its right side (from the start, which may be a round end, on),
  // and along its left side, both forwards.
  let right: number[] = [];
  let left: number[] = [];
  const close = (): void => {
    if (right.length === 0) return;
    for (let k = left.length - 2; k >= 0; k -= 2) right.push(left[k], left[k + 1]);
    emit(right);
    right = [];
    left = [];
  };

  // The band before the current point: does it exist, its direction, s and normals, and the length of its sides.
  let before = false;
  let pux = 0;
  let puy = 0;
  let ps = 0;
  let pLx = 0;
  let pLy = 0;
  let pRx = 0;
  let pRy = 0;
  let pSide = 0;
  /** The current point's disc lies inside the previous point's. */
  let inside = false;
  for (let i = 0; i < n; i++) {
    const last = i === n - 1;
    let ax = x[i];
    let ay = y[i];
    let ra = r[i];
    let bx = last ? ax : x[i + 1];
    let by = last ? ay : y[i + 1];
    let rb = last ? ra : r[i + 1];
    const dx = bx - ax;
    const dy = by - ay;
    const dr = ra - rb;
    const len = Math.hypot(dx, dy);
    if (!(len > Math.abs(dr))) {
      // No band after this point: it is the last one, or one of this disc and the next holds the other.
      if (dr < 0) {
        if (right.length > 0) right.push(ax, ay);
      } else if (right.length > 0) {
        arc(right, ax, ay, ra, pRx, pRy, Math.PI - 2 * Math.asin(ps), clip, tol);
      } else if (!inside && boxIntersects(clip, ax - ra, ay - ra, ax + ra, ay + ra)) {
        const disc: number[] = [];
        arc(disc, ax, ay, ra, 1, 0, 2 * Math.PI, clip, tol);
        emit(disc);
      }
      close();
      inside = !last && dr >= 0;
      before = false;
      continue;
    }
    const s = dr / len;
    const c = Math.sqrt(1 - s * s);
    const ux = dx / len;
    const uy = dy / len;
    const Lx = ux * s - uy * c;
    const Ly = uy * s + ux * c;
    const Rx = ux * s + uy * c;
    const Ry = uy * s - ux * c;
    let side = len * c;

    const g = Math.max(ra, rb);
    let shown = boxIntersects(clip, Math.min(ax, bx) - g, Math.min(ay, by) - g, Math.max(ax, bx) + g, Math.max(ay, by) + g);
    let cutStart = false;
    let cutEnd = false;
    if (shown && (Math.abs(ax) > CLIP_LIMIT || Math.abs(ay) > CLIP_LIMIT || Math.abs(bx) > CLIP_LIMIT || Math.abs(by) > CLIP_LIMIT)) {
      // Far-reaching: only the part whose ink can show, for precision. (An end cut off is out of reach, its joint too.)
      const m = g + 2;
      const range = clipSegment(ax, ay, bx, by, { x0: clip.x0 - m, y0: clip.y0 - m, x1: clip.x1 + m, y1: clip.y1 + m });
      if (range) {
        const [t0, t1] = range;
        if (t1 < 1) {
          bx = ax + dx * t1;
          by = ay + dy * t1;
          rb = ra - dr * t1;
          cutEnd = true;
        }
        if (t0 > 0) {
          ax += dx * t0;
          ay += dy * t0;
          ra -= dr * t0;
          cutStart = true;
        }
        side *= t1 - t0;
      } else shown = false;
    }
    if (right.length > 0 && (!shown || cutStart)) {
      right.push(x[i], y[i]);
      close();
    }
    if (shown) {
      if (right.length > 0) {
        const turn = pux * ux + puy * uy;
        const cos = Math.min(1, pLx * Lx + pLy * Ly, pRx * Rx + pRy * Ry);
        let onRight: number;
        let onLeft: number;
        if (turn > 0 && ra * (1 - Math.sqrt((1 + cos) / 2)) <= tol / 2) {
          // Almost straight, as nearly all of them are: only the signs matter, and the sines have them.
          onRight = pRx * Ry - pRy * Rx;
          onLeft = pLy * Lx - pLx * Ly;
        } else {
          const angle = Math.atan2(pux * uy - puy * ux, turn);
          const lean = Math.asin(s) - Math.asin(ps);
          onRight = lean + angle;
          onLeft = lean - angle;
        }
        const least = Math.min(pSide, side) / 2;
        if (onRight >= 0) arc(right, ax, ay, ra, pRx, pRy, onRight, clip, tol);
        else overlap(right, ax, ay, ra, pRx, pRy, Rx, Ry, onRight, least);
        if (onLeft >= 0) arc(left, ax, ay, ra, pLx, pLy, -onLeft, clip, tol);
        else overlap(left, ax, ay, ra, pLx, pLy, Lx, Ly, onLeft, least);
      } else if (!before && !inside) {
        right.push(ax + Lx * ra, ay + Ly * ra);
        arc(right, ax, ay, ra, Lx, Ly, Math.PI + 2 * Math.asin(s), clip, tol);
      } else {
        right.push(ax + Lx * ra, ay + Ly * ra, ax, ay, ax + Rx * ra, ay + Ry * ra);
      }
      right.push(bx + Rx * rb, by + Ry * rb);
      left.push(bx + Lx * rb, by + Ly * rb);
      if (cutEnd) {
        right.push(bx, by);
        close();
      }
    }
    before = true;
    inside = false;
    pux = ux;
    puy = uy;
    ps = s;
    pLx = Lx;
    pLy = Ly;
    pRx = Rx;
    pRy = Ry;
    pSide = side;
  }
  return polys;
}

/**
 * Follows the circle (x, y, r) from its point at the unit vector (nx, ny) by
 * `sweep` radians (either way round): the points after the first one, up to and
 * including the last one.
 */
function arc(out: number[], x: number, y: number, r: number, nx: number, ny: number, sweep: number, clip: Box, tol: number): void {
  if (r > PLAIN_ARC) {
    flattenArc(out, x, y, nx * r, ny * r, -ny * r, nx * r, 0, sweep, clip, tol);
    return;
  }
  const step = Math.min(Math.PI / 4, 2 * Math.acos(1 - Math.min(1, tol / r)));
  const n = Math.max(1, Math.ceil(Math.abs(sweep) / step));
  for (let k = 1; k <= n; k++) {
    const c = Math.cos((sweep * k) / n) * r;
    const s = Math.sin((sweep * k) / n) * r;
    out.push(x + nx * c - ny * s, y + ny * c + nx * s);
  }
}

/**
 * Continues a side of the outline, which has come to the previous band's
 * tangent point on the disc (x, y, r), where the next band overlaps it by the
 * angle -turn: P and N are the normals of the two there, `least` is half of the
 * shorter band's side.
 */
function overlap(out: number[], x: number, y: number, r: number, Px: number, Py: number, Nx: number, Ny: number, turn: number, least: number): void {
  const cos = Px * Nx + Py * Ny;
  if (turn > -Math.PI && r * Math.sqrt(Math.max(0, 1 - cos) / (1 + cos)) <= least) {
    const k = r / (1 + cos);
    out[out.length - 2] = x + (Px + Nx) * k;
    out[out.length - 1] = y + (Py + Ny) * k;
  } else out.push(x, y, x + Nx * r, y + Ny * r);
}
