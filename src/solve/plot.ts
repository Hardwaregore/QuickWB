/**
 * Turns the curves of a SolveGraph into polylines in GRAPH coordinates
 * (y up), ready for layout.ts to map onto the board. Pure; no DOM.
 * Owner: solve-math agent.
 *
 * Everything here is robust against bad model output: an expression that does
 * not compile yields no polylines (never throws), non-finite windows are
 * replaced by defaults, and work is bounded (see the sample counts).
 */
import type { Point } from '../core/types';
import type { SolveCurve, SolveGraph } from './types';

/** A view window in graph units with xMin < xMax and yMin < yMax, all finite. */
export interface PlotWindow {
  readonly xMin: number;
  readonly xMax: number;
  readonly yMin: number;
  readonly yMax: number;
}

export const DEFAULT_WINDOW: PlotWindow = { xMin: -10, xMax: 10, yMin: -10, yMax: 10 };

/**
 * "Nice" tick positions (multiples of 1, 2 or 5 x 10^k) covering [min, max],
 * about `target` of them (never more than 2 * target + 2), ascending, each
 * inside [min, max] (with a relative epsilon), free of float noise
 * (0.30000000000000004 -> 0.3). [] when the range is not finite or empty.
 */
export function niceTicks(min: number, max: number, target = 6): number[] {
  throw new Error(`not implemented: niceTicks(${min}, ${max}, ${target})`);
}

/**
 * Tick label: as few decimals as the tick `step` needs, a real minus sign
 * ("−"), scientific notation as "1.5e6" outside 1e-4 .. 1e6, and "0" for
 * anything that rounds to zero at that step.
 */
export function formatTick(value: number, step: number): string {
  throw new Error(`not implemented: formatTick(${value}, ${step})`);
}

/**
 * The x-range of a graph: DEFAULT_WINDOW's when xMin / xMax are not finite or
 * not ascending or span more than 1e12 or less than 1e-9 (relative guard too).
 */
export function resolveXRange(graph: Pick<SolveGraph, 'xMin' | 'xMax'>): { xMin: number; xMax: number } {
  throw new Error(`not implemented: resolveXRange(${graph.xMin})`);
}

/**
 * The full window for a graph.
 *  - x: resolveXRange.
 *  - y: the given yMin / yMax when finite, ascending and of sane span;
 *    otherwise fitted to the data: evaluate every curve over the x-range
 *    (parametric / polar over their t-range; implicit curves and curves that
 *    do not compile contribute nothing), include the marked points, ignore
 *    non-finite values and trim outliers robustly (so y = 1/x or tan x do not
 *    blow the range up: use the 2nd..98th percentile of the samples when the
 *    full range is more than ~20x that), then pad by 8% and make a zero-height
 *    range non-empty. With no usable data: DEFAULT_WINDOW's y-range.
 */
export function resolveWindow(graph: SolveGraph): PlotWindow {
  throw new Error(`not implemented: resolveWindow(${graph.title})`);
}

/**
 * Clip a polyline to the window (Liang-Barsky per segment), splitting it where
 * it leaves the window. Points with a non-finite coordinate also split. Pieces
 * with fewer than 2 points are dropped.
 */
export function clipPolyline(points: readonly Point[], win: PlotWindow): Point[][] {
  throw new Error(`not implemented: clipPolyline(${points.length}, ${win.xMin})`);
}

/**
 * Polylines (graph coordinates, clipped to `win`) for one curve.
 *  - function: y = f(x) sampled at >= 400 x-values across the window (more
 *    where it bends; at most ~4000 evaluations), split at discontinuities and
 *    poles (tan x, 1/x, floor x: a jump whose midpoint value is not between
 *    the neighbours, or non-finite values) so no vertical "connector" line is
 *    drawn across an asymptote.
 *  - function_of_y: the same with the roles of x and y swapped.
 *  - parametric / polar: t from tMin to tMax (when they are not finite or
 *    equal: 0 .. 2*pi; swapped if descending), >= 600 samples, split at non-finite points.
 *  - implicit: "lhs = rhs" (an expression without '=' means "= 0") traced with
 *    marching squares on a grid of about 160 x 160 cells with linear
 *    interpolation, segments chained into polylines; cells with non-finite
 *    corners are skipped, and sign changes across a pole (|F| huge on both
 *    sides) are not treated as roots.
 * `expr` goes through stripAssignment first ("y = x^2" is accepted for a
 * function, "x = ..." for function_of_y, "r = ..." for polar).
 * Returns [] when an expression does not compile or nothing is visible.
 */
export function sampleCurve(curve: SolveCurve, win: PlotWindow): Point[][] {
  throw new Error(`not implemented: sampleCurve(${curve.kind}, ${win.xMin})`);
}

/** True when the curve's expression(s) compile for its kind (used to tell the user about skipped curves). */
export function curveIsValid(curve: SolveCurve): boolean {
  throw new Error(`not implemented: curveIsValid(${curve.kind})`);
}
