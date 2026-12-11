/** Pure helpers for the tools (unit-tested in tests/tools.test.ts). */
import { distance, rectFromPoints, snapAngle } from '../core/geometry';
import type { Point, Rect } from '../core/types';

export const ANGLE_STEP = Math.PI / 12; // 15 deg

/**
 * Rect dragged from `start` to `cur`. square: equal sides (sign of each axis
 * kept); fromCenter: `start` is the centre.
 */
export function dragRect(start: Point, cur: Point, square: boolean, fromCenter: boolean): Rect {
  let dx = cur.x - start.x;
  let dy = cur.y - start.y;
  if (square) {
    const s = Math.max(Math.abs(dx), Math.abs(dy));
    dx = (dx < 0 ? -1 : 1) * s;
    dy = (dy < 0 ? -1 : 1) * s;
  }
  const a = fromCenter ? { x: start.x - dx, y: start.y - dy } : start;
  return rectFromPoints(a, { x: start.x + dx, y: start.y + dy });
}

/** `p` rotated around `anchor` so the direction anchor->p is a multiple of 15 deg (length kept). */
export function snapToAngle(anchor: Point, p: Point): Point {
  const len = distance(anchor, p);
  if (!(len > 0)) return p;
  const a = snapAngle(Math.atan2(p.y - anchor.y, p.x - anchor.x), ANGLE_STEP);
  return { x: anchor.x + Math.cos(a) * len, y: anchor.y + Math.sin(a) * len };
}

/** Keep only the dominant axis of a delta (Shift-drag). */
export function constrainAxis(dx: number, dy: number): [number, number] {
  return Math.abs(dx) >= Math.abs(dy) ? [dx, 0] : [0, dy];
}

/** Wheel deltas in CSS px (deltaMode 0 = px, 1 = lines, 2 = pages). Non-finite values become 0. */
export function wheelPixels(dx: number, dy: number, mode: number, pageHeight: number): [number, number] {
  const k = mode === 1 ? 16 : mode === 2 ? Math.max(1, pageHeight) : 1;
  const f = (n: number): number => (Number.isFinite(n) ? n * k : 0);
  return [f(dx), f(dy)];
}

/** Most a single ctrl/meta-wheel event zooms, in units of 0.01 ln(z): exp(-0.18) = ~16.5 % per mouse notch. */
const WHEEL_ZOOM_CAP = 18;

/**
 * Zoom multiplier for a ctrl/meta-wheel (or trackpad pinch) delta in px:
 * exp(-c * tanh(d / c) / 100) with c = WHEEL_ZOOM_CAP. Small deltas (trackpad
 * pinch, hi-res wheels) map ~exp(-d / 100), matching how browsers synthesize
 * pinch deltas; larger ones saturate smoothly so a mouse notch (100-120 px,
 * or 3 lines = 48 px) is ~15-16.5 %. Monotonic in d (never zooms less for a bigger delta), < 1 for d > 0.
 */
export function wheelZoomFactor(deltaPx: number): number {
  if (!Number.isFinite(deltaPx) || deltaPx === 0) return 1;
  return Math.exp((-WHEEL_ZOOM_CAP * Math.tanh(deltaPx / WHEEL_ZOOM_CAP)) / 100);
}
