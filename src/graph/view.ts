/**
 * The geometry of a graph on the board: its drawing size, where the plot sits
 * in it, the 3D projection, and pan / zoom / rotate of the view. Pure; no DOM.
 *
 * A graph is drawn in "design units" in which its text is BASE_FONT_PX tall
 * (GraphElement.style.fontSize in world units), so zooming the board scales it
 * like a picture while resizing the box gives the plot more room.
 */
import type { GraphElement, GraphWindow } from '../core/types';
import { formatTick, niceTicks, type PlotWindow } from '../solve/plot';

export const BASE_FONT_PX = 13;
/** Half height of the 3D box (its x and y run from -1 to 1). */
export const BOX_Z = 0.75;

const clamp = (v: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, v));

export interface Size {
  readonly w: number;
  readonly h: number;
}

/** The design size of an element (see the file comment); always finite and positive. */
export function designSize(el: Pick<GraphElement, 'w' | 'h' | 'style'>): Size {
  let w = (BASE_FONT_PX * el.w) / el.style.fontSize;
  w = Number.isFinite(w) && w > 0 ? clamp(w, 120, 2400) : 480;
  let h = (w * el.h) / el.w;
  h = Number.isFinite(h) && h > 0 ? clamp(h, 1, 4800) : w * 0.75;
  return { w, h };
}

export interface PlotRect {
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
}

export interface Layout2D {
  readonly plot: PlotRect;
  readonly xTicks: readonly number[];
  readonly yTicks: readonly number[];
  readonly xStep: number;
  readonly yStep: number;
  /** Graph -> design units. */
  px(x: number): number;
  py(y: number): number;
}

const stepOf = (ticks: readonly number[], span: number): number => (ticks.length > 1 ? ticks[1] - ticks[0] : span);

export function layout2D(size: Size, hasTitle: boolean, win: PlotWindow): Layout2D {
  const top = hasTitle ? 30 : 12;
  const bottom = 24;
  const plotH = Math.max(1, size.h - top - bottom);
  const spanX = win.xMax - win.xMin;
  const spanY = win.yMax - win.yMin;
  const yTicks = niceTicks(win.yMin, win.yMax, clamp(Math.round(plotH / 45), 2, 10));
  const yStep = stepOf(yTicks, spanY);
  let chars = 1;
  for (const t of yTicks) chars = Math.max(chars, formatTick(t, yStep).length);
  const left = Math.min(chars * 6.4 + 12, size.w * 0.3);
  const plot: PlotRect = { x: left, y: top, w: Math.max(1, size.w - left - 14), h: plotH };
  const xTicks = niceTicks(win.xMin, win.xMax, clamp(Math.round(plot.w / 70), 2, 12));
  return {
    plot,
    xTicks,
    yTicks,
    xStep: stepOf(xTicks, spanX),
    yStep,
    px: (x) => plot.x + ((x - win.xMin) / spanX) * plot.w,
    py: (y) => plot.y + plot.h - ((y - win.yMin) / spanY) * plot.h,
  };
}

export interface Projected {
  readonly x: number;
  readonly y: number;
  /** Larger is nearer to the viewer. */
  readonly d: number;
}

/**
 * Orthographic view of the box: turn by `yaw` about the z axis, then tilt the
 * viewer `pitch` above the xy plane. Input is in box coordinates (x, y in
 * [-1, 1], z in [-BOX_Z, BOX_Z]).
 */
export function projector(size: Size, hasTitle: boolean, yaw: number, pitch: number): (x: number, y: number, z: number) => Projected {
  const top = hasTitle ? 30 : 6;
  const height = Math.max(1, size.h - top);
  const cx = size.w / 2;
  const cy = top + height / 2;
  // Fixed scale: the box keeps its size while it turns.
  const scale = Math.max(1, Math.min(size.w, height) / 3.3);
  const a = Number.isFinite(yaw) ? yaw : 0;
  const b = Number.isFinite(pitch) ? clamp(pitch, -Math.PI / 2, Math.PI / 2) : 0;
  const ca = Math.cos(a);
  const sa = Math.sin(a);
  const cb = Math.cos(b);
  const sb = Math.sin(b);
  return (x, y, z) => {
    const rx = x * ca - y * sa;
    const ry = x * sa + y * ca;
    return { x: cx + rx * scale, y: cy - (z * cb + ry * sb) * scale, d: z * sb - ry * cb };
  };
}

// -------------------------------------------------------------- view changes

const MIN_SPAN = 1e-6;
const MAX_SPAN = 1e8;
const MAX_CENTRE = 1e9;

const tidy = (v: number): number => Number(v.toPrecision(12));

/** [min, max] moved and scaled within what doubles (and the tick labels) can resolve. */
function range(min: number, span: number): [number, number] {
  const s = clamp(Number.isFinite(span) ? span : 20, MIN_SPAN, MAX_SPAN);
  const centre = min + span / 2;
  const c = clamp(Number.isFinite(centre) ? centre : 0, -MAX_CENTRE, MAX_CENTRE);
  // Far from the origin a tiny span cannot be told apart.
  const usable = Math.max(s, Math.abs(c) * 1e-8);
  return [tidy(c - usable / 2), tidy(c + usable / 2)];
}

/** Move the view by a fraction of the plot: positive (dx, dy) = the picture was dragged right / down. */
export function panWindow(win: PlotWindow, dx: number, dy: number): PlotWindow {
  const sx = win.xMax - win.xMin;
  const sy = win.yMax - win.yMin;
  const [xMin, xMax] = range(win.xMin - dx * sx, sx);
  const [yMin, yMax] = range(win.yMin + dy * sy, sy);
  return { xMin, xMax, yMin, yMax };
}

/**
 * Scale the ranges by `factor` (> 1 shows more) keeping the graph point at
 * (ax, ay) -- fractions from the left and from the bottom -- where it is.
 */
export function zoomWindow(win: PlotWindow, factor: number, ax = 0.5, ay = 0.5): PlotWindow {
  const f = Number.isFinite(factor) && factor > 0 ? factor : 1;
  const axis = (min: number, max: number, at: number): [number, number] => {
    const span = max - min;
    const next = clamp(span * f, MIN_SPAN, MAX_SPAN);
    return range(min + at * (span - next), next);
  };
  const [xMin, xMax] = axis(win.xMin, win.xMax, ax);
  const [yMin, yMax] = axis(win.yMin, win.yMax, ay);
  return { xMin, xMax, yMin, yMax };
}

/** The y range that gives both axes the same unit length on a plot of this size. */
export function squareWindow(win: PlotWindow, plot: PlotRect): PlotWindow {
  const span = ((win.xMax - win.xMin) / plot.w) * plot.h;
  const [yMin, yMax] = range((win.yMin + win.yMax - span) / 2, span);
  return { ...win, yMin, yMax };
}

/** New view angles after a drag of (dx, dy) screen px: like turning the object with the pointer. */
export function rotateView(yaw: number, pitch: number, dx: number, dy: number): { yaw: number; pitch: number } {
  const a = (Number.isFinite(yaw) ? yaw : 0) + dx * 0.01;
  const b = (Number.isFinite(pitch) ? pitch : 0) + dy * 0.01;
  return {
    yaw: Math.atan2(Math.sin(a), Math.cos(a)),
    pitch: clamp(b, -Math.PI / 2, Math.PI / 2),
  };
}

/** A GraphWindow from resolved ranges, keeping the z range. */
export function withWindow(window: GraphWindow, win: PlotWindow): GraphWindow {
  return { ...window, xMin: win.xMin, xMax: win.xMax, yMin: win.yMin, yMax: win.yMax };
}
