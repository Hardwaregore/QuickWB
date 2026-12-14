/**
 * Turns a SolveResult into board elements and decides where they go.
 * Pure (uses core element factories and text layout; no DOM, no store).
 * Owner: solve-layout agent.
 *
 * UNITS: like everything on the board, sizes are chosen in SCREEN px and
 * divided by `zoom` (camera.z when the solve was started), so a result looks
 * the same on screen at any zoom depth (1e-12 .. 1e12). Never use an absolute
 * world-unit constant.
 *
 * THE BLOCK (top to bottom, left-aligned, in a column COLUMN_PX wide):
 *   1. problem   small grey text ("Solve 2x + 3 = 11 for x"), wrapped       (skipped when '')
 *   2. answer    large green text, prefixed "Answer: " unless it already
 *                starts with that word (case-insensitive), wrapped            (skipped when '')
 *   3. solution  body text in 'ink', wrapped; '\n' in the source is kept      (skipped when '')
 *   4. graphs    one after another (see below)
 *   5. diagrams  one after another (see below)
 * with a vertical gap between sections. Text is a 'text' element (they do not
 * wrap on their own), so wrap with layoutText(text, style, columnWidth) and
 * join the lines with '\n'.
 *
 * A GRAPH is drawn with native elements so it can be restyled, erased and
 * exported like anything else:
 *   - optional title (text, centred above the plot),
 *   - x and y axes as 'line' elements with an arrow head at the positive end,
 *     placed at 0 when 0 is inside the window, else on the nearer edge,
 *   - tick marks (short 'line' elements) and tick labels (small grey text)
 *     from niceTicks / formatTick; the label "0" is drawn once; ticks that
 *     would sit on the arrow heads are skipped,
 *   - axis names (xLabel right of the x axis, yLabel above the y axis),
 *   - each curve: one 'path' element (highlighter: false) per polyline from
 *     sampleCurve, simplified (simplifyPoints, ~0.3 px) to stay light, in the
 *     curve's colour, dashed when asked,
 *   - marked points: a small filled 'ellipse' (dot) plus its label (text)
 *     offset so it does not cover the dot, kept inside the plot,
 *   - a legend (one line of text per labelled curve, in the curve's colour)
 *     below the plot.
 *   The plot area is GRAPH_W_PX x GRAPH_H_PX screen px; graph y grows UP,
 *   board y grows DOWN. A graph whose curves all fail to compile still draws
 *   its axes; such curves are reported through `skipped`.
 *
 * A DIAGRAM maps its width x height units into a box at most DIAGRAM_MAX_W_PX
 * wide and DIAGRAM_MAX_H_PX high (uniform scale), optional title above:
 *   rect / ellipse / diamond -> shapes ('filled' = a light tint of the colour;
 *   `text` becomes the shape's label), line / arrow / double_arrow -> 'line'
 *   elements with the matching arrow heads and their `text` as a small label
 *   beside the midpoint (offset perpendicular to the line), text -> a text
 *   element centred on the point, dot -> a small filled ellipse + label.
 *   Degenerate items (zero-size boxes, zero-length lines, empty text) are skipped.
 *
 * Every created element has rotation 0, opacity 1, is unlocked, and passes
 * core/serialize.ts's sanitizeElements unchanged (finite numbers, valid colours).
 */
import type { Point, Rect, WBElement } from '../core/types';
import type { SolveResult } from './types';

export const COLUMN_PX = 460;
export const GRAPH_W_PX = 420;
export const GRAPH_H_PX = 300;
export const DIAGRAM_MAX_W_PX = 420;
export const DIAGRAM_MAX_H_PX = 320;
/** Gap between the highlighted region and the result block. */
export const REGION_GAP_PX = 28;

export interface SolveBlock {
  /** Elements in z-order, positioned with the block's top-left at the requested origin. */
  readonly elements: WBElement[];
  /** Bounding box of the block (world units), including every element's stroke. */
  readonly bounds: Rect;
  /** Human-readable notes about things that could not be drawn (e.g. 'Could not graph "y = foo(x)"'). */
  readonly skipped: string[];
}

/**
 * Build the block for `result` with its top-left corner at `origin` (world).
 * `zoom` is camera.z (non-finite or <= 0 is treated as 1). An empty result
 * gives no elements and a zero-size bounds at the origin.
 */
export function buildSolveBlock(result: SolveResult, origin: Point, zoom: number): SolveBlock {
  throw new Error(`not implemented: buildSolveBlock(${result.problem}, ${origin.x}, ${zoom})`);
}

/**
 * Where to put a block of `size` (world units) relative to the highlighted
 * `region` so that it does not cover existing content: try, in order,
 * directly BELOW the region (left edges aligned), to the RIGHT of it (top
 * edges aligned), to the LEFT, then ABOVE, each REGION_GAP_PX / zoom away;
 * take the first whose rectangle intersects no element's bounds
 * (renderBounds) other than those lying inside the region itself. If all four
 * are blocked, go below the region and further down past everything that
 * overlaps that column. Returns the block's top-left corner.
 */
export function chooseOrigin(
  region: Rect,
  size: { readonly w: number; readonly h: number },
  existing: readonly WBElement[],
  zoom: number,
): Point {
  throw new Error(`not implemented: chooseOrigin(${region.x}, ${size.w}, ${existing.length}, ${zoom})`);
}

/** buildSolveBlock at a provisional origin, chooseOrigin for its size, then translate the block there. */
export function layoutSolveResult(
  result: SolveResult,
  region: Rect,
  existing: readonly WBElement[],
  zoom: number,
): SolveBlock {
  throw new Error(`not implemented: layoutSolveResult(${result.problem}, ${region.x}, ${existing.length}, ${zoom})`);
}
