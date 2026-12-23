/**
 * The pencil tool: how a stylus' pressure and tilt become the widths of a
 * stroke (PathElement.widths). The same rules as the Mac app
 * (MacOS/QuickWB/QuickWB/Board/PenStroke.swift). Pure functions, no DOM.
 *
 * Positions are screen px, times seconds, widths factors of the chosen stroke
 * width, one for every point that `add` kept. The width at a point is an
 * average over what the pen did shortly before and after it, so noise never
 * shows and the width does not lag behind the hand. Near the tip only the past
 * is known: the last few widths of a running stroke still settle.
 */
import { distance, simplifyMask } from '../core/geometry';
import type { Point } from '../core/types';
import { MAX_WIDTH_FACTOR, clampWidth } from '../core/widths';

/** What a stylus says about itself. */
export interface PenReading {
  /** 0 ... 1. */
  readonly pressure: number;
  /** Radians from upright: 0 = straight up, PI/2 = flat on the screen. */
  readonly lean: number;
  /** Radians: where the upper end of the pen points to. 0 = right, PI/2 = down. */
  readonly azimuth: number;
}

const RAD = Math.PI / 180;
const clamp = (v: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, v));

/** The reading of a pointer event. Whole degrees of tilt are all that every browser has; PenStroke smooths them. */
export function penReading(e: { readonly pressure: number; readonly tiltX?: number; readonly tiltY?: number }): PenReading {
  const slope = (deg: number | undefined): number => Math.tan(clamp(Number.isFinite(deg) ? (deg as number) : 0, -85, 85) * RAD);
  const x = slope(e.tiltX);
  const y = slope(e.tiltY);
  return {
    pressure: Number.isFinite(e.pressure) ? clamp(e.pressure, 0, 1) : 0,
    lean: Math.atan(Math.hypot(x, y)),
    azimuth: x === 0 && y === 0 ? 0 : Math.atan2(y, x),
  };
}

export interface PenModel {
  /** The pressure at which a stroke has exactly the chosen width. */
  readonly mid: number;
  /** Factor at no pressure and at full pressure. */
  readonly minFactor: number;
  readonly maxFactor: number;
  /** 0 ... 1. */
  readonly tiltStrength: number;
}

/** Drawing tablets report about 0.3 to 0.5 when writing. */
export const TABLET_MODEL: PenModel = { mid: 0.42, minFactor: 0.3, maxFactor: 1.9, tiltStrength: 0.6 };
/** An Apple Pencil's pressure is a share of the most it can feel: writing is about a quarter of that. */
export const APPLE_PENCIL_MODEL: PenModel = { ...TABLET_MODEL, mid: 0.25 };

/** From here on a lean counts as laying the pen down: most hands write at 25 to 45 degrees. */
export const LEAN_FROM = 45 * RAD;
/** The most many tablets report. */
export const LEAN_FULL = 60 * RAD;

/** Factor for a pressure: from minFactor to maxFactor along a power curve through 1 at `mid`. */
export function pressureFactor(m: PenModel, p: number): number {
  const low = clamp(m.minFactor, 0.05, 0.9);
  const high = clamp(m.maxFactor, 1.1, MAX_WIDTH_FACTOR);
  const bend = Math.log((1 - low) / (high - low)) / Math.log(clamp(m.mid, 0.05, 0.9));
  return low + (high - low) * Math.pow(Number.isFinite(p) ? clamp(p, 0, 1) : 0, bend);
}

/**
 * Factor for a pen that leans towards `azimuth` and draws in `direction` (radians): the mark is an ellipse that lies
 * along the lean, so a stroke across it is broad and a stroke along it is not.
 */
export function tiltFactor(m: PenModel, lean: number, azimuth: number, direction: number | null): number {
  const t = Number.isFinite(lean) ? clamp((lean - LEAN_FROM) / (LEAN_FULL - LEAN_FROM), 0, 1) : 0;
  /** How much longer than wide the mark is. */
  const k = 1 + 2.5 * clamp(m.tiltStrength, 0, 1) * t * t * (3 - 2 * t);
  if (k <= 1) return 1;
  // No direction yet: the same area as a round mark.
  if (direction === null) return Math.sqrt(k);
  const a = direction - azimuth;
  return Math.hypot(Math.cos(a), k * Math.sin(a));
}

/** Points closer together than this are one. */
export const PEN_MIN_STEP_PX = 0.75;
/** Reach of the averaging: time, and for slow strokes distance. */
const SMOOTH_TIME = 0.011;
const SMOOTH_PX = 2.2;
/** Tilt comes in whole degrees, and they flicker. A hand turns a pen slowly: this much later nobody sees. */
const TILT_TIME = 0.04;
const WINDOW = 40;
const GRID_PX = 1 / 64;

export class PenStroke {
  readonly points: Point[] = [];
  private readonly widths: number[] = [];
  private readonly pressures: number[] = [];
  /** Without their flicker. */
  private readonly pens: PenReading[] = [];
  private readonly times: number[] = [];
  /** Length of the stroke up to each point. */
  private readonly lengths: number[] = [];
  private readonly raw: number[] = [];
  /** The lean so far, as a way on the screen (tangents). */
  private leaning: Point = { x: 0, y: 0 };
  private leaned = false;
  /** Any pressure at all: a pen that never reports one draws even strokes. */
  private felt = false;
  /** The pen's last report: how long it has rested on the last point and how far it is from it. */
  private restedUntil = 0;
  private loose = 0;
  /** Distance on each side from which the direction of the stroke is read. */
  private readonly chord: number;

  constructor(
    private readonly model: PenModel,
    /** Stroke width on screen, px. */
    private readonly strokePx: number,
  ) {
    this.chord = Math.min(12, Math.max(3, strokePx * 0.6));
  }

  /** Whether the widths say anything. */
  get varies(): boolean {
    return this.felt || this.leaned;
  }

  private steady(pen: PenReading, time: number): PenReading {
    const slope = Math.tan(Number.isFinite(pen.lean) ? clamp(pen.lean, 0, 1.5) : 0);
    const azimuth = Number.isFinite(pen.azimuth) ? pen.azimuth : 0;
    const to = { x: slope * Math.cos(azimuth), y: slope * Math.sin(azimuth) };
    if (this.points.length === 0) this.leaning = to;
    else {
      const share = 1 - Math.exp(-clamp(time - this.restedUntil, 0.002, 1) / TILT_TIME);
      this.leaning = { x: this.leaning.x + (to.x - this.leaning.x) * share, y: this.leaning.y + (to.y - this.leaning.y) * share };
    }
    const far = Math.hypot(this.leaning.x, this.leaning.y);
    return { pressure: pen.pressure, lean: Math.atan(far), azimuth: far === 0 ? 0 : Math.atan2(this.leaning.y, this.leaning.x) };
  }

  /** True when the point was kept, false when it is part of the one before. */
  add(screen: Point, reading: PenReading, seconds: number): boolean {
    const p = Number.isFinite(reading.pressure) ? clamp(reading.pressure, 0, 1) : 0;
    const time = Number.isFinite(seconds) ? seconds : this.restedUntil;
    if (p > 0) this.felt = true;
    const pen = this.steady(reading, time);
    if (pen.lean > LEAN_FROM) this.leaned = true;
    this.restedUntil = Math.max(this.restedUntil, time);
    this.loose = 0;
    const n = this.points.length;
    if (n > 0) {
      const step = distance(screen, this.points[n - 1]);
      if (step < PEN_MIN_STEP_PX) {
        this.loose = step;
        // The pen rests: the ink is what the firmest moment left. A pen that is lifted leaves no more.
        if (p > this.pressures[n - 1]) {
          this.pressures[n - 1] = p;
          this.settle(n - 1);
        }
        return false;
      }
      this.lengths.push(this.lengths[n - 1] + step);
      this.times.push(Math.max(this.times[n - 1], time));
    } else {
      this.lengths.push(0);
      this.times.push(time);
    }
    this.points.push({ x: screen.x, y: screen.y });
    this.pressures.push(p);
    this.pens.push(pen);
    this.raw.push(1);
    this.widths.push(1);
    this.settle(n);
    return true;
  }

  /** Works out the widths again that what happened at `changed` and later has a say in. */
  private settle(changed: number): void {
    const { lengths } = this;
    let first = changed;
    // The direction at a point reads this far ahead.
    while (first > 0 && lengths[changed] - lengths[first - 1] <= this.chord + 1 && changed - first < WINDOW) first--;
    for (let i = first; i < this.points.length; i++) this.raw[i] = this.target(i);
    let from = first;
    while (from > 0 && first - from < WINDOW && this.reach(from - 1, first) < 3) from--;
    for (let i = from; i < this.points.length; i++) this.widths[i] = this.smoothed(i);
  }

  private target(i: number): number {
    const pen = this.pens[i];
    const pressure = this.felt ? pressureFactor(this.model, this.pressures[i]) : 1;
    return clampWidth(pressure * tiltFactor(this.model, pen.lean, pen.azimuth, this.direction(i)));
  }

  /** The way the stroke goes at a point, from a chord around it. */
  private direction(i: number): number | null {
    const { lengths, points } = this;
    let a = i;
    let b = i;
    while (a > 0 && lengths[i] - lengths[a] < this.chord) a--;
    while (b < points.length - 1 && lengths[b] - lengths[i] < this.chord) b++;
    let from = points[a];
    let to = points[b];
    // A turn on the spot (hatching): the chord across it says nothing, the longer side does.
    if (distance(from, to) < 0.5 * (lengths[b] - lengths[a])) {
      if (lengths[i] - lengths[a] >= lengths[b] - lengths[i]) to = points[i];
      else from = points[i];
    }
    const dx = to.x - from.x;
    const dy = to.y - from.y;
    return dx === 0 && dy === 0 ? null : Math.atan2(dy, dx);
  }

  /** Distance between two points in units of the averaging. */
  private reach(a: number, b: number): number {
    const time = Math.abs(this.times[b] - this.times[a]) / SMOOTH_TIME;
    const way = Math.abs(this.lengths[b] - this.lengths[a]) / Math.max(SMOOTH_PX, this.strokePx * 0.35);
    return Math.min(time, way);
  }

  private smoothed(i: number): number {
    let sum = this.raw[i];
    let weight = 1;
    for (const step of [-1, 1]) {
      let left = WINDOW;
      for (let j = i + step; j >= 0 && j < this.raw.length && left > 0; j += step, left--) {
        const d = this.reach(i, j);
        if (d >= 3) break;
        const w = Math.exp((-d * d) / 2);
        sum += w * this.raw[j];
        weight += w;
      }
    }
    return sum / weight;
  }

  /** The widths of the running stroke, for the draft. Its start already has its taper. */
  drafted(): number[] {
    return this.shaped(false);
  }

  /** The widths of the finished stroke. */
  finished(): number[] {
    return this.shaped(true);
  }

  /**
   * What a board keeps of the finished stroke; `world` are the board's points for those that `add` kept. Nothing moves
   * by more than a fifth of a px, or small writing would twitch when the pen lifts (a broad stroke hides more). The
   * points lie on a grid too fine to see: that takes half the length out of their numbers.
   */
  stored(world: readonly Point[], zoom: number, strokeWidth: number): { points: readonly Point[]; widths: readonly number[] } {
    const kept = simplifyStroke(world, this.finished(), clamp(0.05 * this.strokePx, 0.2, 0.4) / zoom, strokeWidth);
    const grid = 2 ** Math.floor(Math.log2(GRID_PX / zoom));
    if (!Number.isFinite(grid) || !(grid > 0)) return kept;
    return { points: kept.points.map((p) => ({ x: Math.round(p.x / grid) * grid, y: Math.round(p.y / grid) * grid })), widths: kept.widths };
  }

  private shaped(ended: boolean): number[] {
    const n = this.points.length;
    if (n === 0) return [];
    const total = this.lengths[n - 1] + this.loose;
    const out = this.widths.slice();
    // A dot has to be seen: it is at least as wide as the stroke, also when the pen slides a little on the glass. A short
    // tick is something between a dot and a stroke.
    const dot = Math.max(6, this.strokePx * 0.75);
    if (total < dot) {
      const floor = Math.min(1, 1.25 * (1 - total / dot));
      return out.map((w) => Math.max(w, floor));
    }
    // Pressure alone gives a slow stroke its ends. A quick one touches down and lifts between two reports: it starts and
    // ends in a point all the same, over the way the pen went in the time that takes.
    const some = Math.min(n, WINDOW);
    this.taper(out, Array.from({ length: some }, (_, i) => i), this.times[0], total);
    if (ended) this.taper(out, Array.from({ length: some }, (_, i) => n - 1 - i), this.restedUntil, total);
    return out;
  }

  /** `order`: the points from this end on. `since`: when the pen touched down or lifted. */
  private taper(out: number[], order: readonly number[], since: number, total: number): void {
    const first = order[0];
    // Speed near this end, px per second. A pen that rests there is slow: its end is round.
    let far = first;
    for (const i of order) {
      far = i;
      if (Math.abs(this.times[i] - since) >= 0.02) break;
    }
    const time = Math.abs(this.times[far] - since);
    if (!(time > 0.004)) return;
    const speed = Math.abs(this.lengths[far] - this.lengths[first]) / time;
    const length = Math.min((speed - 250) * 0.018, this.strokePx * 4.5, total * 0.35, 60);
    if (!(length > 1)) return;
    for (const i of order) {
      const t = Math.abs(this.lengths[i] - this.lengths[first]) / length;
      if (t >= 1) break;
      out[i] = Math.min(out[i], out[i] * (0.4 + 0.6 * t * (2 - t)));
    }
  }
}

/**
 * Ramer-Douglas-Peucker for a stroke of varying width: a point stays when dropping it would move the edge of the ink
 * (centre line plus half width) by more than `tolerance`, which is in the units of the points, as is `strokeWidth`.
 */
export function simplifyStroke(
  points: readonly Point[],
  widths: readonly number[],
  tolerance: number,
  strokeWidth: number,
): { points: readonly Point[]; widths: readonly number[] } {
  if (points.length <= 2 || points.length !== widths.length || !(tolerance > 0)) return { points, widths };
  const half = strokeWidth > 0 && Number.isFinite(strokeWidth) ? strokeWidth / 2 : 0;
  const keep = simplifyMask(points.length, tolerance, (i, first, last) => {
    const p = points[i];
    const a = points[first];
    const b = points[last];
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const len2 = dx * dx + dy * dy;
    // Where the pen stood still there is no direction: the width changes with the points.
    const t = len2 > 0 && Number.isFinite(len2) ? clamp(((p.x - a.x) * dx + (p.y - a.y) * dy) / len2, 0, 1) : (i - first) / (last - first);
    const off = Math.hypot(p.x - (a.x + t * dx), p.y - (a.y + t * dy));
    return off + Math.abs(widths[i] - (widths[first] + t * (widths[last] - widths[first]))) * half;
  });
  keepCorners(points, keep, tolerance);
  return { points: points.filter((_, i) => keep[i] === 1), widths: widths.filter((_, i) => keep[i] === 1) };
}

/**
 * A stroke is drawn as curves from middle to middle between its points: with only far neighbours left, the tip of a sharp
 * turn (the top of an i) is cut off. There, points close to it stay too.
 */
function keepCorners(points: readonly Point[], keep: Uint8Array, tolerance: number): void {
  const kept: number[] = [];
  for (let i = 0; i < points.length; i++) if (keep[i] === 1) kept.push(i);
  for (let k = 1; k < kept.length - 1; k++) {
    const i = kept[k];
    const p = points[i];
    let a = kept[k - 1];
    let b = kept[k + 1];
    // How far the curve passes from the point.
    while (Math.hypot(points[a].x - 2 * p.x + points[b].x, points[a].y - 2 * p.y + points[b].y) / 8 > 3 * tolerance) {
      const before = i - a > 1 ? distance(points[a], p) : -1;
      const after = b - i > 1 ? distance(points[b], p) : -1;
      if (before < 0 && after < 0) break;
      if (before >= after) a = Math.floor((a + i + 1) / 2);
      else b = Math.floor((b + i) / 2);
    }
    keep[a] = 1;
    keep[b] = 1;
  }
}
