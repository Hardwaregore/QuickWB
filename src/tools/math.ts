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

// ---------------------------------------------------------------- wheel

/** What a wheel event says about itself. Browsers do not say which device sent it. */
export interface WheelSample {
  readonly deltaX: number;
  readonly deltaY: number;
  readonly deltaMode: number;
  /** The old non-standard field (Chrome, Edge, Safari). */
  readonly wheelDeltaY?: number;
}

export type WheelDevice = 'mouse' | 'trackpad';

/** macOS Chrome / Safari report an unaccelerated mouse wheel notch as this many px (and multiples of it). */
const MAC_NOTCH_PX = 4.000244140625;

function isMacNotch(dy: number): boolean {
  const n = Math.abs(dy) / MAC_NOTCH_PX;
  return n > 0.5 && Math.abs(n - Math.round(n)) < 1e-7;
}

/**
 * Best guess at the device behind the first event of a scroll. Null when the
 * event carries no movement.
 *  - Lines or pages (deltaMode): a wheel (Firefox; trackpads report pixels).
 *  - Any sideways movement: a trackpad (or a tilt wheel, which pans too).
 *  - macOS mouse notches: multiples of 4.000244140625.
 *  - wheelDeltaY: macOS trackpads report exactly -3 x deltaY; mouse wheels
 *    report multiples of 120 per notch, whatever deltaY is (Chrome on Windows,
 *    Linux and macOS); anything else small and irregular is a trackpad.
 *  - Without it: big steps are a wheel, small or fractional ones a trackpad.
 */
export function classifyWheel(s: WheelSample): WheelDevice | null {
  const x = Number.isFinite(s.deltaX) ? s.deltaX : 0;
  const y = Number.isFinite(s.deltaY) ? s.deltaY : 0;
  if (x === 0 && y === 0) return null;
  if (s.deltaMode !== 0) return 'mouse';
  if (x !== 0) return 'trackpad';
  if (isMacNotch(y)) return 'mouse';
  const size = Math.abs(y);
  const wheel = Math.abs(s.wheelDeltaY ?? 0);
  if (!(wheel > 0) || !Number.isFinite(wheel)) return size >= 40 ? 'mouse' : 'trackpad';
  // A finger does not start a scroll with a huge step; some wheels happen to report 3 x.
  if (Math.abs(wheel - 3 * size) < 1) return size >= 100 ? 'mouse' : 'trackpad';
  if (wheel % 120 === 0) return 'mouse';
  return size >= 50 ? 'mouse' : 'trackpad';
}

/** Events closer together than this belong to one scroll and keep its reading. */
export const WHEEL_STREAM_MS = 200;
/** A document scroll with a resting pointer stays one across slow wheel notches this far apart. */
export const DOCUMENT_CARRY_MS = 1000;
const RESTING_PX = 4;
/** Least zoom step of one mouse notch (macOS reports a slow notch as only 4 px). */
const NOTCH_PX = 40;

export interface WheelInput extends WheelSample {
  /** ms, e.g. the event's timeStamp. */
  readonly time: number;
  /** Pointer position, screen px. */
  readonly x: number;
  readonly y: number;
  readonly shift: boolean;
  /** Ctrl or Cmd held; trackpad pinches arrive like this. */
  readonly zoomKey: boolean;
}

export type WheelPlan =
  | { readonly kind: 'zoom'; readonly delta: number }
  | { readonly kind: 'pan'; readonly dx: number; readonly dy: number };

/**
 * Turns wheel events into "zoom by this delta" or "pan by this scroll" (px, the
 * sign of the event's deltas). It remembers the scroll in progress: its device,
 * and whether it started over a document, in which case it scrolls the document
 * to its end, also across the gaps between pages.
 */
export class WheelRouter {
  private device: WheelDevice | null = null;
  private document = false;
  private last = -Infinity;
  private px = 0;
  private py = 0;
  private held = false;

  /** The last route() was a mouse wheel scrolling a document instead of zooming: see clampDocumentScroll. */
  get wheelScrollsDocument(): boolean {
    return this.held;
  }

  route(e: WheelInput, mode: 'auto' | 'zoom' | 'pan', overDocument: () => boolean, pageHeight: number): WheelPlan {
    const [dx, dy] = wheelPixels(e.deltaX, e.deltaY, e.deltaMode, pageHeight);
    this.held = false;
    if (e.zoomKey) {
      // Zooming changes what is under the pointer: the next scroll is read afresh.
      this.last = -Infinity;
      this.document = false;
      return { kind: 'zoom', delta: dy };
    }
    const gap = e.time - this.last;
    if (!(gap >= 0 && gap < WHEEL_STREAM_MS)) {
      const resting = Math.hypot(e.x - this.px, e.y - this.py) < RESTING_PX;
      this.document = (this.document && resting && gap >= 0 && gap < DOCUMENT_CARRY_MS) || overDocument();
      this.device = null;
    }
    this.last = e.time;
    this.px = e.x;
    this.py = e.y;

    // Shift + vertical wheel scrolls sideways (for mice without a horizontal wheel).
    if (e.shift) return dx === 0 ? { kind: 'pan', dx: dy, dy: 0 } : { kind: 'pan', dx, dy };

    // Lines and two-axis movement are unmistakable, whatever the scroll began as.
    if (e.deltaMode !== 0) this.device = 'mouse';
    else if (dx !== 0 && dy !== 0) this.device = 'trackpad';
    else this.device ??= classifyWheel(e);

    const zooms = mode === 'zoom' || (mode === 'auto' && this.device === 'mouse');
    this.held = this.document && this.device === 'mouse' && mode !== 'pan';
    if (this.document || !zooms || !(Math.abs(dy) > Math.abs(dx))) return { kind: 'pan', dx, dy };
    const notch = this.device === 'mouse' && (Math.abs(e.wheelDeltaY ?? 0) >= 120 || isMacNotch(e.deltaY));
    return { kind: 'zoom', delta: notch ? Math.sign(dy) * Math.max(NOTCH_PX, Math.abs(dy)) : dy };
  }
}

/**
 * A wheel scroll of a document stops at its ends: past them the pointer would
 * be over empty board and the next notch would zoom instead of scrolling back.
 * `top` / `bottom` = screen y of the document's ends before the scroll; the
 * result keeps the pointer within them and never scrolls the other way.
 */
export function clampDocumentScroll(dy: number, pointerY: number, top: number, bottom: number): number {
  if (dy > 0) return Math.max(0, Math.min(dy, bottom - 1 - pointerY));
  if (dy < 0) return Math.min(0, Math.max(dy, top + 1 - pointerY));
  return 0;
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
