/**
 * Turns a SolveResult into board elements and decides where they go.
 * Pure (uses core element factories and text layout; no DOM, no store).
 * Owner: solve-layout agent.
 *
 * UNITS: like everything on the board, sizes are chosen in SCREEN px and
 * divided by `zoom` (camera.z when the solve was started), so a result looks
 * the same on screen at any zoom depth (1e-12 .. 1e12). Never use an absolute
 * world-unit constant. The whole block is laid out in screen px first and is
 * scaled by 1 / zoom as the very last step, which makes it zoom-invariant by
 * construction.
 *
 * THE BLOCK (top to bottom, left-aligned, in a column COLUMN_PX wide):
 *   1. problem   small grey text ("Solve 2x + 3 = 11 for x"), wrapped       (skipped when '')
 *   2. answer    large green text, prefixed "Answer: " unless it already
 *                starts with that word (case-insensitive), wrapped            (skipped when '')
 *   3. solution  body text in 'ink', wrapped; '\n' in the source is kept      (skipped when '')
 *   4. graphs    one after another (see below)
 *   5. diagrams  one after another (see below)
 * with a vertical gap (SECTION_GAP_PX) between sections. Text is a 'text'
 * element (they do not wrap on their own), so it is wrapped with
 * layoutText(text, style, columnWidth) and the lines are joined with '\n'.
 * A graph or diagram may be wider than the column (axis names, labels).
 *
 * A GRAPH is drawn with native elements so it can be restyled, erased and
 * exported like anything else:
 *   - optional title (text, centred above the plot),
 *   - x and y axes as 'line' elements with an arrow head at the positive end,
 *     placed at 0 when 0 is inside the window, else on the nearer edge. The
 *     axes run AXIS_OVERHANG_PX past the plot at their positive end, so the
 *     arrow heads sit outside the window and no tick is ever under one,
 *   - tick marks (short 'line' elements) and tick labels (small grey text)
 *     from niceTicks / formatTick: x labels centred under their tick, y labels
 *     right-aligned left of theirs. Labels are thinned to every 2nd, 3rd ...
 *     tick until they no longer touch each other, a label that would lie on
 *     the other axis is dropped, and where the axes cross at the origin "0"
 *     is drawn once (below-left of the crossing); there is no tick mark on the
 *     crossing itself,
 *   - axis names (xLabel right of the x axis -- a long one goes under its
 *     right end instead --, yLabel above the y axis),
 *   - each curve: one 'path' element (highlighter: false) per polyline from
 *     sampleCurve, simplified (simplifyPoints, ~0.3 px) to stay light, in the
 *     curve's colour, dashed when asked. The renderer smooths a path through
 *     its segment midpoints, which would round off real corners (|x|), so a
 *     corner vertex is stored twice: that makes the stroke pass through it,
 *   - marked points inside the window: a small filled 'ellipse' (dot) plus its
 *     label (text) offset so it does not cover the dot, kept inside the plot
 *     (above-right by default, flipped to the left near the right edge and
 *     below near the top; a spot that is not crossed by a curve or an axis is
 *     preferred),
 *   - a legend (one line of text per labelled curve that was drawn, in the
 *     curve's colour) below the plot.
 *   The plot area is GRAPH_W_PX x GRAPH_H_PX screen px; graph y grows UP,
 *   board y grows DOWN. A graph whose curves all fail to compile still draws
 *   its axes; such curves are reported through `skipped`, and so is a curve
 *   that compiles but has nothing inside the window.
 *
 * A DIAGRAM maps its width x height units into a box at most DIAGRAM_MAX_W_PX
 * wide and DIAGRAM_MAX_H_PX high (uniform scale), optional title above:
 *   rect / ellipse / diamond -> shapes ('filled' = a light tint of the colour;
 *   `text` becomes the shape's label -- or, when the shape is too small to
 *   hold it without breaking words, a text element centred on the shape),
 *   line / arrow / double_arrow -> 'line' elements with the matching arrow
 *   heads and their `text` as a small label beside the midpoint (offset
 *   perpendicular to the line: above it, or to the right of a vertical one),
 *   text -> a text element centred on the point, dot -> a small filled ellipse
 *   + label (to its right, or to its left near the right edge). Shapes, lines
 *   and dots keep the order of the items; all text follows on top of them, so
 *   a filled shape cannot hide a label.
 *   Degenerate items (zero-size boxes, zero-length lines, empty text,
 *   non-finite coordinates) are skipped; coordinates far outside the diagram's
 *   own space are pulled back to within half its size of it. A diagram with
 *   items of which none can be drawn is left out and reported through `skipped`.
 *
 * Every created element has rotation 0, opacity 1, is unlocked, and passes
 * core/serialize.ts's sanitizeElements unchanged (finite numbers, valid colours).
 */
import { LINE_HEIGHT, NOTE_TEXT_COLOR } from '../core/constants';
import {
  contentBounds,
  createLine,
  createPath,
  createShape,
  createText,
  defaultPrefs,
  elementsAABB,
  relayout,
  renderBounds,
  styleForTool,
  translateElement,
} from '../core/elements';
import { distanceToSegment, rectContainsRect, rectsIntersect, segmentIntersectsRect, simplifyPoints } from '../core/geometry';
import { labelPadding, layoutText } from '../core/text';
import type { ArrowHead, Color, Point, Rect, ShapeElement, Style, TextAlign, TextElement, WBElement } from '../core/types';
import { curveIsValid, formatTick, niceTicks, resolveWindow, sampleCurve } from './plot';
import type { DiagramItem, SolveColor, SolveCurve, SolveDiagram, SolveGraph, SolvePoint, SolveResult } from './types';

export const COLUMN_PX = 460;
export const GRAPH_W_PX = 420;
export const GRAPH_H_PX = 300;
export const DIAGRAM_MAX_W_PX = 420;
export const DIAGRAM_MAX_H_PX = 320;
/** Gap between the highlighted region and the result block. */
export const REGION_GAP_PX = 28;
/** Vertical gap between the sections of a block. */
export const SECTION_GAP_PX = 18;
/** chooseOrigin's last resort goes right instead of down only when the way right is shorter than this share of the way down. */
export const SWEEP_RIGHT_BIAS = 0.9;
/** How far the axes run past the plot area at their positive (arrow) end. */
export const AXIS_OVERHANG_PX = 12;

const PROBLEM_FONT_PX = 13;
const ANSWER_FONT_PX = 22;
const BODY_FONT_PX = 16;
const TITLE_FONT_PX = 14;
const TICK_FONT_PX = 11;
const AXIS_NAME_FONT_PX = 13;
const LEGEND_FONT_PX = 13;
const POINT_FONT_PX = 12;
const DIAGRAM_FONT_PX = 14;
const DIAGRAM_LABEL_FONT_PX = 13;

const CURVE_STROKE_PX = 2.5;
const AXIS_STROKE_PX = 1.5;
const TICK_STROKE_PX = 1;
const TICK_LENGTH_PX = 5;
const DIAGRAM_STROKE_PX = 2;
/** Outer diameter of a dot (its outline included). */
const DOT_PX = 7;
const DOT_STROKE_PX = 1;

const X_TICK_TARGET = 7;
const Y_TICK_TARGET = 5;
/** Distance between an axis and the labels of its ticks. */
const TICK_LABEL_GAP_PX = 6;
/** Free space kept between neighbouring tick labels along the x axis. */
const TICK_LABEL_SPACING_PX = 5;
/** An x-axis name up to this wide sits right of the arrow; a wider one goes under the axis' right end. */
const AXIS_NAME_INLINE_PX = 64;
/** Wrapping width of labels that have no natural width (axis names, point / line / dot labels, diagram text). */
const LABEL_WRAP_PX = 200;
const CURVE_TOLERANCE_PX = 0.3;
/** A vertex the renderer's smoothing would miss by more than this is kept sharp. */
const CORNER_PX = 0.4;
/** Pieces of one curve that are drawn (the longest ones); far more than any sane curve has. */
const MAX_PIECES_PER_CURVE = 48;

const INK: Color = 'ink';
const GRAY: Color = '#868e96';
const GREEN: Color = '#2f9e44';

/** Board stroke colours (core/constants STROKE_COLORS) for the colours the model may pick. */
const STROKES: Readonly<Record<SolveColor, Color>> = {
  ink: INK,
  gray: GRAY,
  red: '#e03131',
  orange: '#f08c00',
  green: GREEN,
  blue: '#1971c2',
  purple: '#9c36b5',
};
/** The matching light fills (core/constants FILL_COLORS). */
const TINTS: Readonly<Record<SolveColor, Color>> = {
  ink: '#e9ecef',
  gray: '#e9ecef',
  red: '#ffc9c9',
  orange: '#ffd8a8',
  green: '#b2f2bb',
  blue: '#a5d8ff',
  purple: '#d0bfff',
};

/** Board colour for strokes and text of a SolveColor ('ink' for anything unknown). */
export function solveStrokeColor(color: SolveColor): Color {
  return Object.prototype.hasOwnProperty.call(STROKES, color) ? STROKES[color] : INK;
}
/** Light fill that goes with a SolveColor. */
export function solveFillColor(color: SolveColor): Color {
  return Object.prototype.hasOwnProperty.call(TINTS, color) ? TINTS[color] : TINTS.ink;
}

export interface SolveBlock {
  /** Elements in z-order, positioned with the block's top-left at the requested origin. */
  readonly elements: WBElement[];
  /** Bounding box of the block (world units), including every element's stroke. */
  readonly bounds: Rect;
  /** Human-readable notes about things that could not be drawn (e.g. 'Could not graph "y = foo(x)"'). */
  readonly skipped: string[];
}

// ------------------------------------------------------------------- helpers
// Everything from here down to `place` works in SCREEN px, with elements whose
// "world" is the px plane (zoom 1).

const TEXT_BASE: Style = styleForTool(defaultPrefs(), 1, 'text');
const LINE_BASE: Style = styleForTool(defaultPrefs(), 1, 'line');

function textStyle(fontSize: number, color: Color, textAlign: TextAlign = 'left'): Style {
  return { ...TEXT_BASE, stroke: color, fill: 'transparent', fontSize, textAlign, arrowStart: 'none', arrowEnd: 'none' };
}

function strokeStyle(
  color: Color,
  strokeWidth: number,
  dashed: boolean,
  arrowStart: ArrowHead = 'none',
  arrowEnd: ArrowHead = 'none',
): Style {
  return { ...LINE_BASE, stroke: color, fill: 'transparent', strokeWidth, dash: dashed ? 'dashed' : 'solid', arrowStart, arrowEnd };
}

/** Multi-line text as the model wrote it: line breaks normalised, outer white space dropped. */
function cleanText(value: unknown): string {
  return typeof value === 'string' ? value.replace(/\r\n?/g, '\n').trim() : '';
}
/** A label that belongs on one line (it may still be wrapped). */
function cleanLabel(value: unknown): string {
  return typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '';
}
function listOf<T>(value: readonly T[]): readonly T[] {
  return Array.isArray(value) ? value : [];
}

/** `text` wrapped to `width` px, as a text element with its top-left at (x, y). */
function wrappedText(x: number, y: number, text: string, style: Style, width: number): TextElement {
  return createText({ x, y }, layoutText(text, style, width).lines.join('\n'), style);
}

/** Size of `text` wrapped to `width` px (null = unwrapped), and the wrapped text itself. */
function measure(text: string, style: Style, width: number | null): { text: string; w: number; h: number } {
  const layout = layoutText(text, style, width);
  return { text: layout.lines.join('\n'), w: layout.width, h: layout.height };
}

/** Do the rects overlap by more than a shared edge? */
function overlaps(a: Rect, b: Rect): boolean {
  return a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
}
function grow(r: Rect, by: number): Rect {
  return { x: r.x - by, y: r.y - by, w: r.w + 2 * by, h: r.h + 2 * by };
}
function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

/** A filled dot of DOT_PX centred on (x, y). */
function dotAt(x: number, y: number, color: Color): ShapeElement {
  const d = DOT_PX - DOT_STROKE_PX;
  const style: Style = { ...strokeStyle(color, DOT_STROKE_PX, false), fill: color };
  return createShape('ellipse', { x: x - d / 2, y: y - d / 2, w: d, h: d }, style);
}

/**
 * Move the elements so that their leftmost box starts at x = 0, where the text
 * sections start too. (Boxes, not renderBounds: those add a generous margin
 * around arrows, which would indent every graph.)
 */
function alignLeft(els: readonly WBElement[]): WBElement[] {
  const b = elementsAABB(els);
  return b ? els.map((el) => translateElement(el, -b.x, 0)) : [];
}

/** A label cut to a length that fits a toast (by code point, so no surrogate pair is split). */
function quote(text: string): string {
  const chars = Array.from(cleanLabel(text));
  return chars.length > 60 ? `${chars.slice(0, 59).join('')}…` : chars.join('');
}

// --------------------------------------------------------------------- graph

interface Tick {
  /** Position along the axis, plot px. */
  readonly pos: number;
  /** The tick's value as a multiple of the step (labels are thinned to multiples of 2, 3 ... steps). */
  readonly index: number;
  readonly text: string;
}

function ticksFor(min: number, max: number, target: number, toPx: (v: number) => number): Tick[] {
  const values = niceTicks(min, max, target);
  const step = values.length > 1 ? values[1] - values[0] : NaN;
  return values.map((value) => ({
    pos: toPx(value),
    index: step > 0 ? Math.round(value / step) : 0,
    text: formatTick(value, step),
  }));
}

/**
 * The ticks that get a label: every tick, or every 2nd, 3rd ... (those at
 * multiples of that many steps, so 0 stays labelled) until neighbouring labels
 * are `spacing` px apart along the axis.
 */
function thinLabels(ticks: readonly Tick[], rectOf: (t: Tick) => Rect, horizontal: boolean, spacing: number): Tick[] {
  for (let stride = 1; stride <= ticks.length; stride++) {
    const chosen = ticks.filter((t) => t.index % stride === 0);
    if (chosen.length === 0) continue;
    const spans = chosen
      .map(rectOf)
      .map((r) => (horizontal ? { from: r.x, to: r.x + r.w } : { from: r.y, to: r.y + r.h }))
      .sort((a, b) => a.from - b.from);
    if (spans.every((s, i) => i === 0 || s.from - spans[i - 1].to >= spacing)) return chosen;
  }
  return ticks.slice(0, 1);
}

/** Double the vertices the renderer's midpoint smoothing would visibly cut off (see the file comment). */
function keepCorners(pts: readonly Point[]): Point[] {
  if (pts.length < 3) return pts.slice();
  const out: Point[] = [pts[0]];
  for (let i = 1; i + 1 < pts.length; i++) {
    const prev = pts[i - 1];
    const v = pts[i];
    const next = pts[i + 1];
    out.push(v);
    // The smoothed stroke runs from one midpoint to the next and passes halfway between their chord and the vertex.
    const m1 = { x: (prev.x + v.x) / 2, y: (prev.y + v.y) / 2 };
    const m2 = { x: (v.x + next.x) / 2, y: (v.y + next.y) / 2 };
    if (distanceToSegment(v, m1, m2) / 2 > CORNER_PX) out.push(v);
  }
  out.push(pts[pts.length - 1]);
  return out;
}

function polylineLength(pts: readonly Point[]): number {
  let length = 0;
  for (let i = 1; i < pts.length; i++) length += Math.hypot(pts[i].x - pts[i - 1].x, pts[i].y - pts[i - 1].y);
  return length;
}

function curveName(curve: SolveCurve): string {
  const label = cleanLabel(curve.label);
  if (label !== '') return quote(label);
  const expr = cleanLabel(curve.expr);
  const expr2 = cleanLabel(curve.expr2);
  return quote(curve.kind === 'parametric' && expr2 !== '' ? `${expr}, ${expr2}` : expr);
}

/** One graph, in px, left-aligned at x = 0 (see alignLeft; its y is up to the caller). */
function buildGraph(graph: SolveGraph, skipped: string[]): WBElement[] {
  const win = resolveWindow(graph);
  const W = GRAPH_W_PX;
  const H = GRAPH_H_PX;
  const X = (x: number): number => ((x - win.xMin) / (win.xMax - win.xMin)) * W;
  const Y = (y: number): number => ((win.yMax - y) / (win.yMax - win.yMin)) * H;
  const zeroX = win.xMin <= 0 && win.xMax >= 0;
  const zeroY = win.yMin <= 0 && win.yMax >= 0;
  // Where the y axis (a vertical line at ax) and the x axis (a horizontal line at ay) go.
  const ax = zeroX ? X(0) : win.xMin > 0 ? 0 : W;
  const ay = zeroY ? Y(0) : win.yMin > 0 ? H : 0;
  const xTip = W + AXIS_OVERHANG_PX;
  const yTip = -AXIS_OVERHANG_PX;

  const els: WBElement[] = [];
  const axisStyle = strokeStyle(INK, AXIS_STROKE_PX, false, 'none', 'arrow');
  els.push(createLine({ x: 0, y: ay }, { x: xTip, y: ay }, axisStyle));
  els.push(createLine({ x: ax, y: H }, { x: ax, y: yTip }, axisStyle));

  // Tick marks; none on the crossing, where the other axis is.
  const xTicks = ticksFor(win.xMin, win.xMax, X_TICK_TARGET, X);
  const yTicks = ticksFor(win.yMin, win.yMax, Y_TICK_TARGET, Y);
  const onYAxis = (t: Tick): boolean => Math.abs(t.pos - ax) < 0.5;
  const onXAxis = (t: Tick): boolean => Math.abs(t.pos - ay) < 0.5;
  const tickStyle = strokeStyle(INK, TICK_STROKE_PX, false);
  const half = TICK_LENGTH_PX / 2;
  for (const t of xTicks) {
    if (!onYAxis(t)) els.push(createLine({ x: t.pos, y: ay - half }, { x: t.pos, y: ay + half }, tickStyle));
  }
  for (const t of yTicks) {
    if (!onXAxis(t)) els.push(createLine({ x: ax - half, y: t.pos }, { x: ax + half, y: t.pos }, tickStyle));
  }

  // Tick labels.
  const tickText = textStyle(TICK_FONT_PX, GRAY);
  const tickH = TICK_FONT_PX * LINE_HEIGHT;
  const tickW = (t: Tick): number => layoutText(t.text, tickText, null).width;
  const xLabelRect = (t: Tick): Rect => {
    const w = tickW(t);
    const y = ay + TICK_LABEL_GAP_PX;
    // On the crossing, with the y axis running on below it: beside that axis instead of on it.
    if (onYAxis(t) && y < H) return { x: ax - TICK_LABEL_GAP_PX - w, y, w, h: tickH };
    return { x: t.pos - w / 2, y, w, h: tickH };
  };
  const yLabelRect = (t: Tick): Rect => {
    const w = tickW(t);
    return { x: ax - TICK_LABEL_GAP_PX - w, y: t.pos - tickH / 2, w, h: tickH };
  };
  const axisRects: Rect[] = [
    { x: 0, y: ay - AXIS_STROKE_PX / 2, w: xTip, h: AXIS_STROKE_PX },
    { x: ax - AXIS_STROKE_PX / 2, y: yTip, w: AXIS_STROKE_PX, h: H - yTip },
  ];
  /** Rects of the labels placed so far (tick labels, later the labels of marked points). */
  const labels: Rect[] = [];
  const placeTickLabel = (t: Tick, rect: Rect): void => {
    const roomy = grow(rect, 2);
    if (axisRects.some((a) => overlaps(roomy, a)) || labels.some((l) => overlaps(roomy, l))) return;
    labels.push(rect);
    els.push(createText({ x: rect.x, y: rect.y }, t.text, tickText));
  };
  for (const t of thinLabels(xTicks, xLabelRect, true, TICK_LABEL_SPACING_PX)) placeTickLabel(t, xLabelRect(t));
  // Where the axes cross at the origin, the x axis' "0" stands for both.
  const yLabelled = yTicks.filter((t) => !(zeroX && zeroY && onXAxis(t)));
  for (const t of thinLabels(yLabelled, yLabelRect, false, 0)) placeTickLabel(t, yLabelRect(t));

  // Curves.
  const legend: SolveCurve[] = [];
  const drawn: Point[][] = [];
  for (const curve of listOf(graph.curves)) {
    if (!curveIsValid(curve)) {
      skipped.push(`Could not graph "${curveName(curve)}"`);
      continue;
    }
    let pieces: Point[][] = [];
    for (const polyline of sampleCurve(curve, win)) {
      const px = polyline.map((p) => ({ x: X(p.x), y: Y(p.y) })).filter((p) => Number.isFinite(p.x) && Number.isFinite(p.y));
      const piece = simplifyPoints(px, CURVE_TOLERANCE_PX);
      // Specks (a curve that only grazes the window) would render as stray dots.
      if (piece.length >= 2 && polylineLength(piece) >= 0.5) pieces.push(piece);
    }
    if (pieces.length === 0) {
      skipped.push(`"${curveName(curve)}" is outside the graph's window`);
      continue;
    }
    if (pieces.length > MAX_PIECES_PER_CURVE) {
      pieces = pieces
        .map((piece) => ({ piece, length: polylineLength(piece) }))
        .sort((a, b) => b.length - a.length)
        .slice(0, MAX_PIECES_PER_CURVE)
        .map((entry) => entry.piece);
    }
    const style = strokeStyle(solveStrokeColor(curve.color), CURVE_STROKE_PX, curve.dashed === true);
    for (const piece of pieces) els.push(createPath(keepCorners(piece), style, false));
    drawn.push(...pieces);
    if (cleanLabel(curve.label) !== '') legend.push(curve);
  }

  // Marked points: all dots first, so that every label can keep clear of every dot.
  const marks: Array<{ point: SolvePoint; x: number; y: number }> = [];
  for (const point of listOf(graph.points)) {
    const x = X(point.x);
    const y = Y(point.y);
    if (x >= -0.5 && x <= W + 0.5 && y >= -0.5 && y <= H + 0.5) marks.push({ point, x, y });
  }
  for (const m of marks) els.push(dotAt(m.x, m.y, solveStrokeColor(m.point.color)));
  const dots = marks.map((m): Rect => ({ x: m.x - DOT_PX / 2, y: m.y - DOT_PX / 2, w: DOT_PX, h: DOT_PX }));
  for (const m of marks) {
    const label = cleanLabel(m.point.label);
    if (label === '') continue;
    const style = textStyle(POINT_FONT_PX, solveStrokeColor(m.point.color));
    const size = measure(label, style, LABEL_WRAP_PX);
    const dx = DOT_PX / 2 + 2;
    const dy = DOT_PX / 2 - 1;
    // Above-right first; left near the right edge, below near the top, and preferably not across a curve or an axis.
    const spots: Rect[] = [
      { x: m.x + dx, y: m.y - dy - size.h, w: size.w, h: size.h },
      { x: m.x - dx - size.w, y: m.y - dy - size.h, w: size.w, h: size.h },
      { x: m.x + dx, y: m.y + dy, w: size.w, h: size.h },
      { x: m.x - dx - size.w, y: m.y + dy, w: size.w, h: size.h },
    ];
    const insideX = (r: Rect): boolean => r.x >= 0 && r.x + r.w <= W;
    const inside = (r: Rect): boolean => insideX(r) && r.y >= 0 && r.y + r.h <= H;
    const clear = (r: Rect): boolean => !dots.some((d) => overlaps(r, d)) && !labels.some((l) => overlaps(grow(r, 2), l));
    const quiet = (r: Rect): boolean =>
      !axisRects.some((a) => overlaps(r, a))
      && !drawn.some((piece) => piece.some((p, i) => i > 0 && segmentIntersectsRect(piece[i - 1], p, r)));
    const spot = spots.find((r) => inside(r) && clear(r) && quiet(r))
      ?? spots.find((r) => inside(r) && clear(r))
      ?? spots.find(inside)
      ?? spots.find(insideX)
      ?? spots[0];
    const rect = { ...spot, x: clamp(spot.x, 0, Math.max(0, W - size.w)) };
    labels.push(rect);
    els.push(createText({ x: rect.x, y: rect.y }, size.text, style));
  }

  // Axis names.
  const xName = cleanLabel(graph.xLabel);
  if (xName !== '') {
    const style = textStyle(AXIS_NAME_FONT_PX, INK);
    const inline = measure(xName, style, null);
    if (inline.w <= AXIS_NAME_INLINE_PX) {
      els.push(createText({ x: xTip + 6, y: ay - inline.h / 2 }, inline.text, style));
    } else {
      const right = textStyle(AXIS_NAME_FONT_PX, INK, 'right');
      const size = measure(xName, right, LABEL_WRAP_PX);
      els.push(createText({ x: xTip - size.w, y: ay + TICK_LABEL_GAP_PX + tickH + 2 }, size.text, right));
    }
  }
  const yName = cleanLabel(graph.yLabel);
  if (yName !== '') {
    const style = textStyle(AXIS_NAME_FONT_PX, INK, 'center');
    const size = measure(yName, style, LABEL_WRAP_PX);
    // Centred over the axis, but never wider to the left than the tick labels already are.
    const left = Math.min(0, elementsAABB(els)?.x ?? 0);
    const x = clamp(ax - size.w / 2, left, Math.max(left, xTip - size.w));
    els.push(createText({ x, y: yTip - 4 - size.h }, size.text, style));
  }

  const title = cleanLabel(graph.title);
  if (title !== '') {
    const style = textStyle(TITLE_FONT_PX, INK, 'center');
    const size = measure(title, style, W);
    const top = contentBounds(els)?.y ?? yTip;
    els.push(createText({ x: (W - size.w) / 2, y: top - 6 - size.h }, size.text, style));
  }

  if (legend.length > 0) {
    const b = contentBounds(els);
    let y = (b ? b.y + b.h : H) + 8;
    for (const curve of legend) {
      const style = textStyle(LEGEND_FONT_PX, solveStrokeColor(curve.color));
      const entry = wrappedText(0, y, `${curve.dashed === true ? '- -' : '—'} ${cleanLabel(curve.label)}`, style, W);
      els.push(entry);
      y += entry.h;
    }
  }

  return alignLeft(els);
}

// ------------------------------------------------------------------- diagram

/** Can a shape of this size show `text` as its label: no word broken up, and not taller than the shape? */
function labelFits(text: string, style: Style, rect: Rect): boolean {
  const inner = rect.w - 2 * labelPadding(style);
  if (!(inner > 0)) return false;
  const widestWord = Math.max(...text.split(' ').map((word) => layoutText(word, style, null).width));
  return widestWord <= inner && layoutText(text, style, inner).height <= rect.h;
}

/** One diagram, in px, left-aligned at x = 0 (see alignLeft); [] when there is nothing to draw. */
function buildDiagram(diagram: SolveDiagram, skipped: string[]): WBElement[] {
  const items = listOf(diagram.items);
  const title = cleanLabel(diagram.title);
  const fail = (): WBElement[] => {
    if (items.length > 0) skipped.push(title !== '' ? `Could not draw the diagram "${quote(title)}"` : 'Could not draw a diagram');
    return [];
  };

  const usable = (n: number): boolean => Number.isFinite(n) && n > 0;
  let dw = diagram.width;
  let dh = diagram.height;
  if (!usable(dw) || !usable(dh)) {
    // No coordinate space given: take the one the items span.
    const coords = (pick: (item: DiagramItem) => number[]): number =>
      Math.max(0, ...items.flatMap(pick).filter((n) => Number.isFinite(n)));
    dw = coords((item) => [item.x1, item.x2]);
    dh = coords((item) => [item.y1, item.y2]);
    if (!usable(dw)) dw = usable(dh) ? dh : 1;
    if (!usable(dh)) dh = dw;
  }
  const scale = Math.min(DIAGRAM_MAX_W_PX / dw, DIAGRAM_MAX_H_PX / dh);
  if (!usable(scale) || !usable(dw * scale) || !usable(dh * scale)) return fail();
  const boxW = dw * scale;
  const PX = (x: number): number => clamp(x, -0.5 * dw, 1.5 * dw) * scale;
  const PY = (y: number): number => clamp(y, -0.5 * dh, 1.5 * dh) * scale;

  // Labels go on top of all shapes, so that a filled shape drawn later cannot hide one.
  const shapes: WBElement[] = [];
  const texts: WBElement[] = [];
  for (const item of items) {
    const color = solveStrokeColor(item.color);
    const text = cleanLabel(item.text);
    const dashed = item.dashed === true;
    if (!Number.isFinite(item.x1) || !Number.isFinite(item.y1)) continue;
    const x1 = PX(item.x1);
    const y1 = PY(item.y1);

    if (item.kind === 'text') {
      if (text === '') continue;
      const style = textStyle(DIAGRAM_FONT_PX, color, 'center');
      const size = measure(text, style, LABEL_WRAP_PX);
      texts.push(createText({ x: x1 - size.w / 2, y: y1 - size.h / 2 }, size.text, style));
      continue;
    }
    if (item.kind === 'dot') {
      shapes.push(dotAt(x1, y1, color));
      if (text === '') continue;
      const style = textStyle(DIAGRAM_LABEL_FONT_PX, color);
      const size = measure(text, style, LABEL_WRAP_PX);
      const offset = DOT_PX / 2 + 4;
      const flip = x1 + offset + size.w > boxW && x1 - offset - size.w >= 0;
      texts.push(createText({ x: flip ? x1 - offset - size.w : x1 + offset, y: y1 - size.h / 2 }, size.text, style));
      continue;
    }

    if (!Number.isFinite(item.x2) || !Number.isFinite(item.y2)) continue;
    const x2 = PX(item.x2);
    const y2 = PY(item.y2);

    if (item.kind === 'rect' || item.kind === 'ellipse' || item.kind === 'diamond') {
      const rect = { x: Math.min(x1, x2), y: Math.min(y1, y2), w: Math.abs(x2 - x1), h: Math.abs(y2 - y1) };
      if (!(rect.w > 0 && rect.h > 0)) continue;
      const filled = item.filled === true;
      const style: Style = {
        ...strokeStyle(color, DIAGRAM_STROKE_PX, dashed),
        fill: filled ? solveFillColor(item.color) : 'transparent',
        fontSize: DIAGRAM_FONT_PX,
        textAlign: 'center',
      };
      const shape = createShape(item.kind, rect, style);
      if (text === '' || labelFits(text, style, rect)) {
        shapes.push({ ...shape, text });
      } else {
        // Too small for its label (a shape wraps its label, down to single letters): the label goes across it instead.
        shapes.push(shape);
        // 'ink' follows the theme, a tint does not: keep the label dark on it.
        const labelStyle = textStyle(DIAGRAM_FONT_PX, filled && color === INK ? NOTE_TEXT_COLOR : color, 'center');
        const size = measure(text, labelStyle, Math.max(rect.w, LABEL_WRAP_PX));
        texts.push(createText({ x: rect.x + (rect.w - size.w) / 2, y: rect.y + (rect.h - size.h) / 2 }, size.text, labelStyle));
      }
      continue;
    }

    if (item.kind === 'line' || item.kind === 'arrow' || item.kind === 'double_arrow') {
      const length = Math.hypot(x2 - x1, y2 - y1);
      if (!(length > 0)) continue;
      const end: ArrowHead = item.kind === 'line' ? 'none' : 'arrow';
      const start: ArrowHead = item.kind === 'double_arrow' ? 'arrow' : 'none';
      shapes.push(createLine({ x: x1, y: y1 }, { x: x2, y: y2 }, strokeStyle(color, DIAGRAM_STROKE_PX, dashed, start, end)));
      if (text === '') continue;
      const style = textStyle(DIAGRAM_LABEL_FONT_PX, color, 'center');
      const size = measure(text, style, LABEL_WRAP_PX);
      // Unit normal pointing up (to the right for a vertical line).
      let nx = (y2 - y1) / length;
      let ny = -(x2 - x1) / length;
      if (ny > 0 || (ny === 0 && nx < 0)) {
        nx = -nx;
        ny = -ny;
      }
      // Far enough along the normal for the whole label box to clear the line.
      const reach = (Math.abs(nx) * size.w + Math.abs(ny) * size.h) / 2 + DIAGRAM_STROKE_PX / 2 + 3;
      const cx = (x1 + x2) / 2 + nx * reach;
      const cy = (y1 + y2) / 2 + ny * reach;
      texts.push(createText({ x: cx - size.w / 2, y: cy - size.h / 2 }, size.text, style));
    }
  }
  const els = [...shapes, ...texts];
  if (els.length === 0) return fail();

  if (title !== '') {
    const style = textStyle(TITLE_FONT_PX, INK, 'center');
    const size = measure(title, style, Math.max(boxW, LABEL_WRAP_PX));
    const top = Math.min(0, contentBounds(els)?.y ?? 0);
    els.push(createText({ x: (boxW - size.w) / 2, y: top - 8 - size.h }, size.text, style));
  }
  return alignLeft(els);
}

// --------------------------------------------------------------------- block

/** The block in screen px: what it paints starts at (0, 0). */
interface Stage {
  readonly elements: WBElement[];
  readonly size: { readonly w: number; readonly h: number };
  readonly skipped: string[];
}

function buildStage(result: SolveResult): Stage {
  const skipped: string[] = [];
  const stacked: WBElement[] = [];
  let cursor = 0;
  /** Put a section under what is there, by what it paints (so strokes and arrow heads never run into the section above). */
  const add = (section: readonly WBElement[]): void => {
    const b = contentBounds(section);
    if (!b) return;
    for (const el of section) stacked.push(translateElement(el, 0, cursor - b.y));
    cursor += b.h + SECTION_GAP_PX;
  };

  const problem = cleanText(result.problem);
  if (problem !== '') add([wrappedText(0, 0, problem, textStyle(PROBLEM_FONT_PX, GRAY), COLUMN_PX)]);

  const answer = cleanText(result.answer);
  if (answer !== '') {
    const text = /^answer\b/i.test(answer) ? answer : `Answer: ${answer}`;
    add([wrappedText(0, 0, text, textStyle(ANSWER_FONT_PX, GREEN), COLUMN_PX)]);
  }

  const solution = cleanText(result.solution);
  if (solution !== '') add([wrappedText(0, 0, solution, textStyle(BODY_FONT_PX, INK), COLUMN_PX)]);

  for (const graph of listOf(result.graphs)) {
    try {
      add(buildGraph(graph, skipped));
    } catch {
      skipped.push('Could not draw a graph');
    }
  }
  for (const diagram of listOf(result.diagrams)) {
    try {
      add(buildDiagram(diagram, skipped));
    } catch {
      skipped.push('Could not draw a diagram');
    }
  }

  const b = contentBounds(stacked);
  if (!b) return { elements: [], size: { w: 0, h: 0 }, skipped };
  return { elements: stacked.map((el) => translateElement(el, -b.x, -b.y)), size: { w: b.w, h: b.h }, skipped };
}

/** A px-plane element as a board element: scaled by `k` world units per px, then moved by (dx, dy). */
function toBoard(el: WBElement, k: number, dx: number, dy: number): WBElement {
  const style: Style = { ...el.style, strokeWidth: el.style.strokeWidth * k, fontSize: el.style.fontSize * k };
  const box = { x: dx + el.x * k, y: dy + el.y * k, w: el.w * k, h: el.h * k, style };
  if (el.type === 'path' || el.type === 'line') return { ...el, ...box, points: el.points.map((v) => v * k) };
  // A text's size is derived from its font: measured again, exactly as the board will.
  return relayout({ ...el, ...box });
}

const zoomOf = (zoom: number): number => (Number.isFinite(zoom) && zoom > 0 ? zoom : 1);
const finiteOr0 = (n: number): number => (Number.isFinite(n) ? n : 0);

function place(stage: Stage, origin: Point, zoom: number): SolveBlock {
  const at = { x: finiteOr0(origin.x), y: finiteOr0(origin.y) };
  const k = 1 / zoomOf(zoom);
  const elements = stage.elements.map((el) => toBoard(el, k, at.x, at.y));
  return { elements, bounds: contentBounds(elements) ?? { x: at.x, y: at.y, w: 0, h: 0 }, skipped: stage.skipped };
}

/**
 * Build the block for `result` with its top-left corner at `origin` (world).
 * `zoom` is camera.z (non-finite or <= 0 is treated as 1). An empty result
 * gives no elements and a zero-size bounds at the origin.
 */
export function buildSolveBlock(result: SolveResult, origin: Point, zoom: number): SolveBlock {
  return place(buildStage(result), origin, zoom);
}

/**
 * Where to put a block of `size` (world units) relative to the highlighted
 * `region` so that it does not cover existing content: try, in order,
 * directly BELOW the region (left edges aligned), to the RIGHT of it (top
 * edges aligned), to the LEFT, then ABOVE, each REGION_GAP_PX / zoom away;
 * take the first whose rectangle intersects no element's bounds
 * (renderBounds) other than those lying inside the region itself. If all four
 * are blocked (a crowded board, or a question on a page that fills the
 * surroundings), slide the block away from the region to the first free spot:
 * down its column, or to the right along its row when that is clearly the
 * shorter way out (SWEEP_RIGHT_BIAS). Returns the block's top-left corner.
 */
export function chooseOrigin(
  region: Rect,
  size: { readonly w: number; readonly h: number },
  existing: readonly WBElement[],
  zoom: number,
): Point {
  const gap = REGION_GAP_PX / zoomOf(zoom);
  const r: Rect = {
    x: finiteOr0(region.x),
    y: finiteOr0(region.y),
    w: Math.max(0, finiteOr0(region.w)),
    h: Math.max(0, finiteOr0(region.h)),
  };
  const w = Math.max(0, finiteOr0(size.w));
  const h = Math.max(0, finiteOr0(size.h));

  const obstacles: Rect[] = [];
  for (const el of existing) {
    const b = renderBounds(el);
    if (!Number.isFinite(b.x) || !Number.isFinite(b.y) || !Number.isFinite(b.w) || !Number.isFinite(b.h)) continue;
    // The question itself.
    if (rectContainsRect(r, b)) continue;
    obstacles.push(b);
  }
  const isFree = (p: Point): boolean => {
    const block = { x: p.x, y: p.y, w, h };
    return !obstacles.some((o) => rectsIntersect(o, block));
  };

  const below = { x: r.x, y: r.y + r.h + gap };
  const candidates: Point[] = [
    below,
    { x: r.x + r.w + gap, y: r.y },
    { x: r.x - gap - w, y: r.y },
    { x: r.x, y: r.y - gap - h },
  ];
  for (const c of candidates) if (isFree(c)) return c;

  // Slide the block away from the region, along `axis`, from `start`: every obstacle it would touch pushes it past that obstacle.
  const sweep = (start: Point, axis: 'x' | 'y'): Point => {
    const along = (o: Rect): { from: number; to: number } => (axis === 'y' ? { from: o.y, to: o.y + o.h } : { from: o.x, to: o.x + o.w });
    const across = (o: Rect): { from: number; to: number } => (axis === 'y' ? { from: o.x, to: o.x + o.w } : { from: o.y, to: o.y + o.h });
    const lane = axis === 'y' ? { from: start.x, to: start.x + w } : { from: start.y, to: start.y + h };
    const length = axis === 'y' ? h : w;
    let at = start[axis];
    const inLane = obstacles
      .filter((o) => across(o).from <= lane.to && lane.from <= across(o).to && along(o).to >= at)
      .sort((a, b) => along(a).from - along(b).from);
    for (const o of inLane) {
      if (along(o).from > at + length) break;
      if (along(o).to >= at) at = along(o).to + gap;
    }
    return axis === 'y' ? { x: start.x, y: at } : { x: at, y: start.y };
  };
  const down = sweep(below, 'y');
  const right = sweep(candidates[1], 'x');
  // Below reads more naturally; go right only when that is clearly the shorter way out.
  return right.x - candidates[1].x < (down.y - below.y) * SWEEP_RIGHT_BIAS ? right : down;
}

/** buildSolveBlock at a provisional origin, chooseOrigin for its size, then translate the block there. */
export function layoutSolveResult(
  result: SolveResult,
  region: Rect,
  existing: readonly WBElement[],
  zoom: number,
): SolveBlock {
  const stage = buildStage(result);
  const k = 1 / zoomOf(zoom);
  // The provisional origin is the px plane's own (0, 0): the block is only scaled and moved once.
  return place(stage, chooseOrigin(region, { w: stage.size.w * k, h: stage.size.h * k }, existing, zoom), zoom);
}
