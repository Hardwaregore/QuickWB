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
 * THE COLUMN (top to bottom, left-aligned, in a column COLUMN_PX wide):
 *   1. problem   small grey text ("Solve 2x + 3 = 11 for x"), wrapped       (skipped when '')
 *   2. steps     numbered 1., 2., ... in a gutter (STEP_GUTTER_PX; a single step
 *                is neither numbered nor indented); each step is its blue title,
 *                its text in 'ink', and its display maths as a $$…$$ formula (an
 *                aligned / gathered environment for several lines, schema.ts),
 *                STEP_INNER_GAP_PX apart, STEP_GAP_PX between steps           (skipped when [])
 *   3. answer    green text in a light green box (the two grouped), prefixed
 *                "Answer: " unless it already starts with that word           (skipped when '')
 *   4. notes that found no place on the picture, one line each (a 'result'
 *      annotation is only ever written after its equal sign)
 *   5. graphs, 6. diagrams (see below), 7. the sketch ('figure' drawings,
 *   FIGURE_BOX units as px), 8. LaTeX figures (an image of the PDF's first
 *   page, at most FIGURE_MAX_W_PX x FIGURE_MAX_H_PX, title above)
 * with a vertical gap (SECTION_GAP_PX) between sections. Text is a 'text'
 * element (they do not wrap on their own), so it is wrapped with
 * layoutText(text, style, columnWidth) and the lines are joined with '\n'.
 * A graph or diagram may be wider than the column (axis names, labels).
 *
 * THE PICTURE (markUpPicture, only with a SolveLayoutContext.picture): drawings
 * in the 'picture' frame become the board's own elements (createPath, createShape,
 * createLine, createText, notes; styles from styleForTool, as hand-made ones) at
 * the world positions of their pixels (vision.ts pictureToWorld); each annotation
 * becomes a small card (a nearly opaque white rect + the text, grouped) in type
 * scaled to the picture's size on screen, next to the content it belongs to: the
 * nearest spot inside the picture or adjacent to it that covers no other card and,
 * where possible, no content (any annotation's content box, the drawings, what is
 * on the board there; the photo or page the question is on does not count).
 * Annotations with no spot at all join the column. The column then keeps clear
 * of the cards and marks too (chooseOrigin).
 *
 * A GRAPH is one interactive 'graph' element (src/graph/ draws it, sliders and
 * all) of GRAPH_W_PX x GRAPH_H_PX screen px (GRAPH_3D_H_PX high for surfaces),
 * with GRAPH_FONT_PX text. Curves that do not compile are left out and
 * reported through `skipped`; a graph whose curves all fail still shows its
 * axes (graphspec.ts).
 *
 * Lines of problem / answer / solution are never broken inside a $…$ / $$…$$
 * formula (core/text.ts layoutText); a formula wider than the column stands on
 * its own line. Sizes are those of the typeset formulas once the math engine is
 * loaded (session.ts loads it first).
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
import { NOTE_TEXT_COLOR } from '../core/constants';
import {
  contentBounds,
  createGraph,
  createImage,
  createLine,
  createPath,
  createShape,
  createText,
  defaultPrefs,
  elementsAABB,
  newId,
  relayout,
  renderBounds,
  styleForTool,
  translateElement,
} from '../core/elements';
import { rectContainsRect, rectFromPoints, rectsIntersect, unionRects } from '../core/geometry';
import { labelPadding, layoutText } from '../core/text';
import type { ArrowHead, Color, ImageElement, Point, Rect, ShapeElement, Style, TextAlign, TextElement, ToolId, WBElement } from '../core/types';
import { parseMath } from '../math/segments';
import { graphContentOf } from './graphspec';
import { inlineMath } from './latex';
import type {
  AnnotationSide,
  DiagramItem,
  DrawingSize,
  SolveAnnotation,
  SolveColor,
  SolveCurve,
  SolveDiagram,
  SolveDrawing,
  SolveGraph,
  SolveResult,
  SolveStep,
} from './types';
import { FIGURE_BOX } from './types';
import { pictureToWorld, type SolvePicture } from './vision';

export const COLUMN_PX = 460;
export const GRAPH_W_PX = 420;
export const GRAPH_H_PX = 300;
export const GRAPH_3D_H_PX = 360;
export const DIAGRAM_MAX_W_PX = 420;
export const DIAGRAM_MAX_H_PX = 320;
/** Gap between the highlighted region and the result block. */
export const REGION_GAP_PX = 28;
/** Vertical gap between the sections of a block. */
export const SECTION_GAP_PX = 18;
/** chooseOrigin's last resort goes right instead of down only when the way right is shorter than this share of the way down. */
export const SWEEP_RIGHT_BIAS = 0.9;

/** Left gutter of numbered steps (the numbers sit in it). */
export const STEP_GUTTER_PX = 26;
/** Vertical gap between steps, and between the parts of one step. */
export const STEP_GAP_PX = 14;
export const STEP_INNER_GAP_PX = 4;
/** Padding inside the answer box. */
export const ANSWER_PAD_PX = 10;
/** Largest LaTeX figure (screen px); small figures are enlarged by at most FIGURE_MAX_UPSCALE. */
export const FIGURE_MAX_W_PX = 420;
export const FIGURE_MAX_H_PX = 360;
const FIGURE_MAX_UPSCALE = 1.5;
/** CSS px per PDF point. */
const PX_PER_PT = 96 / 72;

const PROBLEM_FONT_PX = 13;
const ANSWER_FONT_PX = 20;
const STEP_TITLE_FONT_PX = 16;
const STEP_TEXT_FONT_PX = 15;
const STEP_MATH_FONT_PX = 16;
const TITLE_FONT_PX = 14;
const GRAPH_FONT_PX = 13;
const DIAGRAM_FONT_PX = 14;
const DIAGRAM_LABEL_FONT_PX = 13;

const DIAGRAM_STROKE_PX = 2;
/** Outer diameter of a dot (its outline included). */
const DOT_PX = 7;
const DOT_STROKE_PX = 1;

/** Wrapping width of labels that have no natural width (line / dot labels, diagram text). */
const LABEL_WRAP_PX = 200;

const INK: Color = 'ink';
const GRAY: Color = '#868e96';
const GREEN: Color = '#2f9e44';
const BLUE: Color = '#1971c2';
/** A very light green behind the answer (fixed: the green text must read on it in either theme). */
const ANSWER_FILL: Color = '#ebfbee';
const ANSWER_STROKE_PX = 1.5;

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

/** A compiled LaTeX figure ready to be shown: a PDF asset (page 1 is the figure) and its page size. */
export interface SolveFigureImage {
  readonly assetId: string;
  readonly title: string;
  /** Page size in PDF points. */
  readonly width: number;
  readonly height: number;
}

/** What layout needs beyond the result: the picture the model saw (for annotations and marks) and the compiled figures. */
export interface SolveLayoutContext {
  /** Absent / null: nothing is written on the picture, annotations go in the answer column. */
  readonly picture?: SolvePicture | null;
  readonly figures?: readonly SolveFigureImage[];
}

export interface SolveBlock {
  /** Elements in z-order: marks on the picture first, then the answer column with its top-left at the origin. */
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

/** `text` wrapped to `width` px, as a text element with its top-left at (x, y). layoutText never breaks a formula. */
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

function curveName(curve: SolveCurve): string {
  const label = cleanLabel(curve.label);
  if (label !== '') return quote(label);
  const expr = cleanLabel(curve.expr);
  const expr2 = cleanLabel(curve.expr2);
  return quote(curve.kind === 'parametric' && expr2 !== '' ? `${expr}, ${expr2}` : expr);
}

/** One graph element, in px, at x = 0. */
function buildGraph(graph: SolveGraph, skipped: string[]): WBElement[] {
  const { content, rejected } = graphContentOf(graph, solveStrokeColor);
  for (const curve of rejected) skipped.push(`Could not graph "${curveName(curve)}"`);
  const height = content.curves.some((c) => c.kind === 'surface') ? GRAPH_3D_H_PX : GRAPH_H_PX;
  return [createGraph({ x: 0, y: 0, w: GRAPH_W_PX, h: height }, content, textStyle(GRAPH_FONT_PX, INK))];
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

// --------------------------------------------------------------------- steps

/** The numbered steps, in px, starting at (0, 0). A single step is not numbered and not indented. */
function buildSteps(steps: readonly SolveStep[]): WBElement[] {
  const els: WBElement[] = [];
  const numbered = steps.length > 1;
  const indent = numbered ? STEP_GUTTER_PX : 0;
  const width = COLUMN_PX - indent;
  let y = 0;
  steps.forEach((step, i) => {
    const parts: TextElement[] = [];
    let at = y;
    const add = (text: string, style: Style): void => {
      if (text === '') return;
      const el = wrappedText(indent, at, text, style, width);
      parts.push(el);
      at = el.y + el.h + STEP_INNER_GAP_PX;
    };
    add(cleanLabel(step.title), textStyle(STEP_TITLE_FONT_PX, BLUE));
    add(cleanText(step.text), textStyle(STEP_TEXT_FONT_PX, INK));
    const math = cleanLabel(step.math);
    if (math !== '') add(`$$${math}$$`, textStyle(STEP_MATH_FONT_PX, INK));
    if (parts.length === 0) return;
    if (numbered) {
      // On the first line of the step, in the same size, so the two share a baseline.
      const first = parts[0];
      els.push(createText({ x: 0, y: first.y }, `${i + 1}.`, textStyle(first.style.fontSize, BLUE)));
    }
    els.push(...parts);
    y = at - STEP_INNER_GAP_PX + STEP_GAP_PX;
  });
  return els;
}

/** The final answer in a light green box (the two grouped), in px at (0, 0). */
function buildAnswer(answer: string): WBElement[] {
  const label = /^answer\b/i.test(answer) ? answer : `Answer: ${inlineMath(answer)}`;
  const text = wrappedText(ANSWER_PAD_PX, ANSWER_PAD_PX, label, textStyle(ANSWER_FONT_PX, GREEN), COLUMN_PX - 2 * ANSWER_PAD_PX);
  const group = newId();
  const box = createShape(
    'rect',
    { x: 0, y: 0, w: text.w + 2 * ANSWER_PAD_PX, h: text.h + 2 * ANSWER_PAD_PX },
    { ...strokeStyle(GREEN, ANSWER_STROKE_PX, false), fill: ANSWER_FILL },
  );
  return [{ ...box, group }, { ...text, group }];
}

/** Annotations that found no place on the picture: one line each in their colour. */
function buildLooseAnnotations(annotations: readonly SolveAnnotation[]): WBElement[] {
  const els: WBElement[] = [];
  let y = 0;
  for (const a of annotations) {
    const text = cleanText(a.text);
    if (text === '') continue;
    const el = wrappedText(0, y, text, textStyle(STEP_TEXT_FONT_PX, solveStrokeColor(a.color)), COLUMN_PX);
    els.push(el);
    y = el.y + el.h + STEP_INNER_GAP_PX;
  }
  return els;
}

// ------------------------------------------------------------------ drawings

const STROKE_PX: Readonly<Record<DrawingSize, number>> = { small: 2, medium: 4, large: 8 };
/** Font sizes of text and notes in the answer column's sketch (px). */
const SKETCH_FONT_PX: Readonly<Record<DrawingSize, number>> = { small: 13, medium: 16, large: 20 };
/** Text on the picture: a share of the annotation size there. */
const PICTURE_FONT_SHARE: Readonly<Record<DrawingSize, number>> = { small: 0.85, medium: 1, large: 1.3 };
/** Width of a sticky note made by a drawing (px); it grows in height to fit its text. */
const DRAWING_NOTE_W_PX = 200;
const DRAWING_NOTE_H_PX = 80;

function sizeOf(size: DrawingSize): DrawingSize {
  return size === 'small' || size === 'large' ? size : 'medium';
}

/** The style a hand-made element of `tool` gets with these prefs (screen px) at `zoom`; the font size only matters to text and notes. */
function toolStyle(tool: ToolId, color: SolveColor, strokePx: number, fontPx: number, zoom: number): Style {
  const base = defaultPrefs();
  const prefs: Style = { ...base, stroke: solveStrokeColor(color), strokeWidth: strokePx, fontSize: tool === 'note' || tool === 'text' ? fontPx : base.fontSize };
  return styleForTool(prefs, zoom, tool);
}

/**
 * One drawing as board elements. `at` maps a point of the drawing's frame to
 * where it goes; strokes and boxes are made in those units with styles for
 * `zoom` (styleForTool, as the board's own tools do). Text and notes are made
 * in px and placed with toBoard. [] for a drawing with nothing to draw.
 */
function drawingElements(d: SolveDrawing, at: (x: number, y: number) => Point, zoom: number, fontPx: number): WBElement[] {
  const pts: Point[] = [];
  for (let i = 0; i + 1 < d.points.length; i += 2) {
    const p = at(d.points[i], d.points[i + 1]);
    if (Number.isFinite(p.x) && Number.isFinite(p.y)) pts.push(p);
  }
  const size = sizeOf(d.size);
  const k = 1 / zoomOf(zoom);
  switch (d.kind) {
    case 'pen':
    case 'highlighter':
      return pts.length >= 2 ? [createPath(pts, toolStyle(d.kind, d.color, STROKE_PX[size], fontPx, zoom), d.kind === 'highlighter')] : [];
    case 'rect':
    case 'ellipse': {
      if (pts.length < 2) return [];
      const box = rectFromPoints(pts[0], pts[1]);
      return box.w > 0 && box.h > 0 ? [createShape(d.kind, box, toolStyle(d.kind, d.color, STROKE_PX[size], fontPx, zoom))] : [];
    }
    case 'line':
    case 'arrow':
      if (pts.length < 2 || (pts[0].x === pts[1].x && pts[0].y === pts[1].y)) return [];
      return [createLine(pts[0], pts[1], toolStyle(d.kind, d.color, STROKE_PX[size], fontPx, zoom))];
    case 'text': {
      const text = cleanText(d.text);
      if (pts.length < 1 || text === '') return [];
      const el = wrappedText(0, 0, text, textStyle(fontPx, solveStrokeColor(d.color)), LABEL_WRAP_PX * 1.5);
      return [toBoard(el, k, pts[0].x, pts[0].y)];
    }
    case 'note': {
      const text = cleanText(d.text);
      if (pts.length < 1 || text === '') return [];
      const style = toolStyle('note', d.color, STROKE_PX.small, fontPx, 1);
      const note = relayout({ ...createShape('note', { x: 0, y: 0, w: DRAWING_NOTE_W_PX, h: DRAWING_NOTE_H_PX }, style), text });
      return [toBoard(note, k, pts[0].x, pts[0].y)];
    }
    default:
      return [];
  }
}

/** The 'figure' drawings as one sketch, in px (1 unit of FIGURE_BOX = 1 px), left-aligned at x = 0. */
function buildSketch(drawings: readonly SolveDrawing[], skipped: string[]): WBElement[] {
  const sketch = drawings.filter((d) => d.frame === 'figure');
  if (sketch.length === 0) return [];
  const clampX = (x: number): number => clamp(Number.isFinite(x) ? x : 0, 0, FIGURE_BOX.width);
  const clampY = (y: number): number => clamp(Number.isFinite(y) ? y : 0, 0, FIGURE_BOX.height);
  const els = sketch.flatMap((d) => drawingElements(d, (x, y) => ({ x: clampX(x), y: clampY(y) }), 1, SKETCH_FONT_PX[sizeOf(d.size)]));
  if (els.length === 0) {
    skipped.push('Could not draw the sketch');
    return [];
  }
  return alignLeft(els);
}

// -------------------------------------------------------------- the picture

/** Gap between an annotation and what it belongs to (a mark drawn around it included), and between annotations (px). */
export const ANNOTATION_GAP_PX = 12;
/** Room between an annotation's text and the edge of its card (px): more at the sides, as on a label. */
export const ANNOTATION_PAD_X_PX = 10;
export const ANNOTATION_PAD_Y_PX = 6;
/** Annotation text size: this share of the picture's longer side on screen, within these bounds (px). */
const ANNOTATION_FONT_SHARE = 0.022;
export const ANNOTATION_FONT_MIN_PX = 14;
export const ANNOTATION_FONT_MAX_PX = 22;
/** A result after an equal sign that no typed text gives a size for: this share of the height of the writing, within these bounds (px). */
const RESULT_FONT_SHARE = 0.6;
export const RESULT_FONT_MAX_PX = 48;
/** Space between the equal sign and the result written after it, in font sizes. */
const RESULT_GAP_EM = 0.3;
/** A result that would cover more than this share of itself in other writing goes on a card instead. */
const RESULT_COVER_SHARE = 0.25;
/** Nearly opaque white behind an annotation: readable over a photo, and the picture still shows at its edges. */
const ANNOTATION_FILL: Color = '#ffffffeb';
/** Board elements covering more than this share of the picture are what the question sits on (a photo, a page), not content to keep clear. */
const BACKDROP_SHARE = 0.5;
/** Positions tried per axis when looking for free space. */
const SEARCH_STEPS = 24;

/** Font size (screen px) of what is written on the picture: in proportion to how large the picture is on screen. */
export function annotationFontPx(picture: SolvePicture, zoom: number): number {
  const long = Math.max(picture.rect.w, picture.rect.h) * zoomOf(zoom);
  const px = Math.round(long * ANNOTATION_FONT_SHARE);
  return Number.isFinite(px) ? clamp(px, ANNOTATION_FONT_MIN_PX, ANNOTATION_FONT_MAX_PX) : ANNOTATION_FONT_MIN_PX;
}

/** The world box of an annotation's content (its pixel box on the picture, mapped). */
export function annotationSource(picture: SolvePicture, a: SolveAnnotation): Rect {
  const p = pictureToWorld(picture, Math.min(a.left, a.right), Math.min(a.top, a.bottom));
  const q = pictureToWorld(picture, Math.max(a.left, a.right), Math.max(a.top, a.bottom));
  return { x: p.x, y: p.y, w: q.x - p.x, h: q.y - p.y };
}

function overlapArea(a: Rect, b: Rect): number {
  const w = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x);
  const h = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
  return w > 0 && h > 0 ? w * h : 0;
}

function rectDistance(a: Rect, b: Rect): number {
  const dx = Math.max(0, b.x - (a.x + a.w), a.x - (b.x + b.w));
  const dy = Math.max(0, b.y - (a.y + a.h), a.y - (b.y + b.h));
  return Math.hypot(dx, dy);
}

/**
 * Top-left corners right next to `box` on each side (start, middle and end of
 * that side), the preferred side first. Beside something about its own size
 * (one line of writing, the ellipse round a mistake) the middle comes first, so
 * the two sit on one line; beside something much larger (a whole problem), the start.
 */
function besideBox(box: Rect, w: number, h: number, gap: number, side: AnnotationSide): Point[] {
  const along = (from: number, length: number, size: number): number[] => {
    const start = from;
    const middle = from + (length - size) / 2;
    const end = from + length - size;
    return size >= 0.4 * length ? [middle, start, end] : [start, middle, end];
  };
  const ys = along(box.y, box.h, h);
  const xs = along(box.x, box.w, w);
  const sides: Record<AnnotationSide, Point[]> = {
    right: ys.map((y) => ({ x: box.x + box.w + gap, y })),
    left: ys.map((y) => ({ x: box.x - gap - w, y })),
    below: xs.map((x) => ({ x, y: box.y + box.h + gap })),
    above: xs.map((x) => ({ x, y: box.y - gap - h })),
  };
  const order: AnnotationSide[] = [side, ...(['right', 'below', 'left', 'above'] as const).filter((s) => s !== side)];
  return order.flatMap((s) => sides[s]);
}

/**
 * Where an annotation of w x h (world) goes: the free spot nearest its content
 * (`source`) inside the picture, or just outside it (`area` = the picture grown
 * by the annotation's own size: inside or adjacent). Never on top of another
 * annotation (`taken`); covering content (`avoid`) is only accepted when there
 * is no other way, and then as little as possible. null when no spot is left.
 */
function findSpot(
  source: Rect,
  w: number,
  h: number,
  side: AnnotationSide,
  picture: Rect,
  avoid: readonly Rect[],
  taken: readonly Rect[],
  gap: number,
): Rect | null {
  const area: Rect = { x: picture.x - w - gap, y: picture.y - h - gap, w: picture.w + 2 * (w + gap), h: picture.h + 2 * (h + gap) };
  const candidates = besideBox(source, w, h, gap, side);
  // A grid over the area for when nothing beside the content is free.
  const sx = Math.max(area.w / SEARCH_STEPS, gap);
  const sy = Math.max(area.h / SEARCH_STEPS, gap);
  for (let y = area.y; y + h <= area.y + area.h + 1e-9 * area.h; y += sy) {
    for (let x = area.x; x + w <= area.x + area.w + 1e-9 * area.w; x += sx) candidates.push({ x, y });
  }
  const long = Math.max(picture.w, picture.h);
  // Going outside the picture costs as much as moving this far away inside it.
  const outside = 0.1 * long;
  let best: Rect | null = null;
  let bestCovered = Infinity;
  let bestCost = Infinity;
  for (const c of candidates) {
    const r: Rect = { x: c.x, y: c.y, w, h };
    if (!rectContainsRect(area, r)) continue;
    const spaced = { x: r.x - gap / 2, y: r.y - gap / 2, w: r.w + gap, h: r.h + gap };
    if (taken.some((t) => overlaps(t, spaced))) continue;
    let covered = 0;
    for (const o of avoid) covered += overlapArea(o, r);
    // Small differences in coverage do not count: they come from rounding, not from what is hidden.
    const share = Math.round((covered / (w * h)) * 20) / 20;
    // Right beside the content (one gap away) is as good as it gets; touching it is no better.
    const cost = Math.max(gap, rectDistance(r, source)) + (rectContainsRect(picture, r) ? 0 : outside);
    // Ties go to the earlier candidate (the preferred side first), whatever the rounding at this zoom depth.
    if (share < bestCovered || (share === bestCovered && cost < bestCost - 1e-9 * long)) {
      best = r;
      bestCovered = share;
      bestCost = cost;
    }
  }
  return best;
}

/** An annotation's elements in px at (0, 0): a soft white card and the text on it, grouped. */
function annotationCard(a: SolveAnnotation, fontPx: number, wrapPx: number): WBElement[] {
  const text = cleanText(a.text);
  // The card is light in either theme: 'ink' text would turn white on it in the dark one.
  const color = a.color === 'ink' ? NOTE_TEXT_COLOR : solveStrokeColor(a.color);
  const label = wrappedText(ANNOTATION_PAD_X_PX, ANNOTATION_PAD_Y_PX, text, textStyle(fontPx, color), wrapPx);
  const group = newId();
  const card = createShape(
    'rect',
    { x: 0, y: 0, w: label.w + 2 * ANNOTATION_PAD_X_PX, h: label.h + 2 * ANNOTATION_PAD_Y_PX },
    { ...strokeStyle(`${color}40`, 1, false), fill: ANNOTATION_FILL },
  );
  return [{ ...card, group }, { ...label, group }];
}

/** What is already on the picture that annotations should keep clear of (not the photo or page it is on). */
function contentOn(picture: Rect, existing: readonly WBElement[]): Rect[] {
  const grown = { x: picture.x - picture.w / 2, y: picture.y - picture.h / 2, w: picture.w * 2, h: picture.h * 2 };
  const out: Rect[] = [];
  for (const el of existing) {
    const b = renderBounds(el);
    if (![b.x, b.y, b.w, b.h].every(Number.isFinite) || !rectsIntersect(b, grown)) continue;
    if (overlapArea(b, picture) > BACKDROP_SHARE * picture.w * picture.h) continue;
    out.push(b);
  }
  return out;
}

/**
 * The box a card is put beside: the content, grown to take in a mark drawn
 * around it (the ellipse round a mistake), so that the card keeps its gap from
 * the mark and not only from what the mark is around. A mark much larger than
 * the content (an arrow across the picture) is not "around" it.
 */
function anchorOf(source: Rect, marks: readonly Rect[], gap: number): Rect {
  const cx = source.x + source.w / 2;
  const cy = source.y + source.h / 2;
  let box = source;
  for (const m of marks) {
    if (!(m.x <= cx && cx <= m.x + m.w && m.y <= cy && cy <= m.y + m.h)) continue;
    if (m.w > 2.5 * source.w + 4 * gap || m.h > 2.5 * source.h + 4 * gap) continue;
    box = unionRects(box, m);
  }
  return box;
}

/** Text that ends in an equal sign (a closing math delimiter or a question mark after it aside). */
const ENDS_OPEN = /=\s*\??\s*(?:\$\$?|\\\)|\\\])?\s*$/;

/** The typed text on the board that `box` is about and that ends in an equal sign: where a result is written exactly. */
function openEquation(box: Rect, existing: readonly WBElement[]): TextElement | null {
  let best: TextElement | null = null;
  let most = 0;
  for (const el of existing) {
    if (el.type !== 'text' || Math.abs(el.rotation) > 1e-9 || !ENDS_OPEN.test(el.text)) continue;
    const shared = overlapArea({ x: el.x, y: el.y, w: el.w, h: el.h }, box);
    if (shared > most) {
      best = el;
      most = shared;
    }
  }
  return best;
}

/** Where a result goes: its font size, the x it starts at and the y of its middle (world units), and the font to match. */
interface ResultSpot {
  readonly fontSize: number;
  readonly x: number;
  readonly middle: number;
  readonly family?: Style['fontFamily'];
}

/** After the last line of typed text `el`, in its size. */
function afterText(el: TextElement): ResultSpot {
  const lines = layoutText(el.text, el.style, null).lines;
  const last = lines.length > 1 ? layoutText(lines[lines.length - 1], el.style, null) : null;
  const lineW = last ? Math.min(last.width, el.w) : el.w;
  const lineH = last ? Math.min(last.height, el.h) : el.h;
  // A display formula is centred in the element, whatever the text's alignment.
  const display = parseMath(lines[lines.length - 1].trim());
  const align = display.length === 1 && display[0].type === 'math' && display[0].display ? 'center' : el.style.textAlign;
  const end = el.x + (align === 'center' ? (el.w + lineW) / 2 : align === 'right' ? el.w : lineW);
  return { fontSize: el.style.fontSize, x: end + RESULT_GAP_EM * el.style.fontSize, middle: el.y + el.h - lineH / 2, family: el.style.fontFamily };
}

/**
 * After writing that is not typed text (handwriting, a photo): beside the box
 * the model gave, its right edge moved to where the board's own content in it
 * ends (strokes), in a size taken from the height of the writing.
 */
function afterBox(box: Rect, content: readonly Rect[], k: number): ResultSpot {
  let end = box.x + box.w;
  let found = false;
  for (const c of content) {
    const cx = c.x + c.w / 2;
    const cy = c.y + c.h / 2;
    if (cx < box.x - 0.2 * box.w || cx > box.x + 1.2 * box.w || cy < box.y - 0.2 * box.h || cy > box.y + 1.2 * box.h) continue;
    end = found ? Math.max(end, c.x + c.w) : c.x + c.w;
    found = true;
  }
  const fontSize = clamp((box.h / k) * RESULT_FONT_SHARE, ANNOTATION_FONT_MIN_PX, RESULT_FONT_MAX_PX) * k;
  return { fontSize, x: end + RESULT_GAP_EM * fontSize, middle: box.y + box.h / 2 };
}

/**
 * A 'result' annotation as text straight after the equal sign its box ends in,
 * in the green of the answer box. null when it would run over other writing
 * there (the line was not left open after all): it then goes on a card.
 */
function resultText(a: SolveAnnotation, box: Rect, picture: Rect, existing: readonly WBElement[], k: number): WBElement | null {
  const typed = openEquation(box, existing);
  // Everything else that is written there: the line itself is what the value continues.
  const content = contentOn(picture, typed ? existing.filter((el) => el !== typed) : existing);
  const spot = typed ? afterText(typed) : afterBox(box, content, k);
  if (![spot.fontSize, spot.x, spot.middle].every(Number.isFinite) || !(spot.fontSize > 0)) return null;
  const style = textStyle(spot.fontSize, GREEN);
  const label = createText({ x: 0, y: 0 }, inlineMath(cleanText(a.text)), spot.family ? { ...style, fontFamily: spot.family } : style);
  const el = translateElement(label, spot.x, spot.middle - label.h / 2);
  const b = renderBounds(el);
  let covered = 0;
  for (const c of content) covered += overlapArea(c, b);
  return covered > RESULT_COVER_SHARE * b.w * b.h ? null : el;
}

// ------------------------------------------------------------- grading marks

/** A verdict's mark is this share of the height of the graded writing on screen, within these limits (px). */
const VERDICT_SHARE = 0.5;
export const VERDICT_MIN_PX = 16;
export const VERDICT_MAX_PX = 34;
/** The room between a graded item and its mark, and between a cross and its correction, in marks. */
const VERDICT_GAP_MARKS = 0.5;
/** The marks of one column of items stand in one line when the items end within this many marks of each other. */
const VERDICT_ALIGN_MARKS = 4;
/** A mark is in the way of other writing when this share of it is covered. */
const VERDICT_COVER_SHARE = 0.15;
/**
 * A mark reads as its own item's only with free room beyond it: this many marks
 * of nothing on the side away from the item. Between two columns that stand
 * close together it would read as either's, so it is not put there.
 */
const VERDICT_CLEAR_MARKS = 1;
/** A correction's font size, as a share of the mark it follows. */
const VERDICT_TEXT_SHARE = 0.75;
const RED: Color = STROKES.red;

function isVerdict(a: SolveAnnotation): boolean {
  return a.kind === 'correct' || a.kind === 'incorrect';
}

/**
 * The graded item on the board: its box drawn in to the writing that is in it
 * (the model's boxes are estimates; what is written there is exact). Writing
 * much larger than the box (one text holding every line) is not "in" it.
 */
function gradedItem(box: Rect, content: readonly Rect[]): Rect {
  let out: Rect | null = null;
  for (const c of content) {
    const cx = c.x + c.w / 2;
    const cy = c.y + c.h / 2;
    if (cx < box.x || cx > box.x + box.w || cy < box.y || cy > box.y + box.h) continue;
    if (c.w > 1.5 * box.w || c.h > 1.5 * box.h) continue;
    out = out ? unionRects(out, c) : c;
  }
  return out ?? box;
}

/** Which column of the page each item stands in: items whose widths overlap by half the narrower one share a column. */
function columnsOf(items: readonly Rect[]): number[] {
  const order = items.map((_, i) => i).sort((a, b) => items[a].x - items[b].x);
  const cols: { x0: number; x1: number }[] = [];
  const out = new Array<number>(items.length).fill(0);
  for (const i of order) {
    const r = items[i];
    let col = cols.findIndex((c) => Math.min(c.x1, r.x + r.w) - Math.max(c.x0, r.x) >= 0.5 * Math.min(c.x1 - c.x0, r.w));
    if (col < 0) col = cols.push({ x0: r.x, x1: r.x + r.w }) - 1;
    else cols[col] = { x0: Math.min(cols[col].x0, r.x), x1: Math.max(cols[col].x1, r.x + r.w) };
    out[i] = col;
  }
  return out;
}

type Side = 'left' | 'right';

/** Where each item's mark stands on one side of the items: beside its item, in line with the marks of its column. */
function verdictSpots(items: readonly Rect[], cols: readonly number[], side: Side, size: number): Rect[] {
  const gap = VERDICT_GAP_MARKS * size;
  return items.map((r, i) => {
    const edge = side === 'right' ? r.x + r.w : r.x;
    let line = edge;
    for (let j = 0; j < items.length; j++) {
      if (cols[j] !== cols[i]) continue;
      line = side === 'right' ? Math.max(line, items[j].x + items[j].w) : Math.min(line, items[j].x);
    }
    const at = Math.abs(line - edge) <= VERDICT_ALIGN_MARKS * size ? line : edge;
    return { x: side === 'right' ? at + gap : at - gap - size, y: r.y + r.h / 2 - size / 2, w: size, h: size };
  });
}

function covered(spot: Rect, content: readonly Rect[], share: number): boolean {
  let area = 0;
  for (const c of content) area += overlapArea(c, spot);
  return area > share * spot.w * spot.h;
}

/** A check mark (green) or a cross (red) in `spot`, as two grouped straight strokes. */
function verdictMark(kind: 'correct' | 'incorrect', spot: Rect, strokeWidth: number): WBElement[] {
  const at = (u: number, v: number): Point => ({ x: spot.x + u * spot.w, y: spot.y + v * spot.h });
  const group = newId();
  const strokes: [Point, Point][] =
    kind === 'correct'
      ? [
          [at(0.06, 0.56), at(0.36, 0.88)],
          [at(0.36, 0.88), at(0.96, 0.12)],
        ]
      : [
          [at(0.14, 0.14), at(0.86, 0.86)],
          [at(0.86, 0.14), at(0.14, 0.86)],
        ];
  const style = strokeStyle(kind === 'correct' ? GREEN : RED, strokeWidth, false);
  return strokes.map(([p, q]) => ({ ...createLine(p, q, style), group }));
}

interface Verdicts {
  /** The marks, then the corrections written beside a cross. */
  readonly elements: WBElement[];
  /** What they paint: later writing keeps clear of it. */
  readonly bounds: Rect[];
  /** Corrections that found no room beside their item: they go on a card, as a note. */
  readonly notes: SolveAnnotation[];
}

/**
 * The verdicts of a grading as a marked paper: one check mark or cross beside
 * every graded item, all the same size (from the height of the writing), in one
 * line per column of items. A side is good for a column when every mark there
 * is free and has free room beyond it (VERDICT_CLEAR_MARKS): the right for
 * every column when it is good for all, else the left when that is, else each
 * column its own good side (two columns close together: the left one's marks on
 * its left, the right one's on its right, never between them). The marks of
 * one column are always on one side. A cross's correction is written after it
 * in red.
 */
function verdictMarks(verdicts: readonly SolveAnnotation[], picture: SolvePicture, content: readonly Rect[], zoom: number, fontPx: number, wrapPx: number): Verdicts {
  const out: Verdicts = { elements: [], bounds: [], notes: [] };
  if (verdicts.length === 0) return out;
  const k = 1 / zoomOf(zoom);
  const items = verdicts.map((a) => gradedItem(annotationSource(picture, a), content));
  const heights = items.map((r) => r.h).sort((a, b) => a - b);
  const px = (heights[Math.floor(heights.length / 2)] / k) * VERDICT_SHARE;
  const size = clamp(Number.isFinite(px) ? px : VERDICT_MIN_PX, VERDICT_MIN_PX, VERDICT_MAX_PX) * k;
  const cols = columnsOf(items);
  const spots: Record<Side, Rect[]> = { right: verdictSpots(items, cols, 'right', size), left: verdictSpots(items, cols, 'left', size) };
  const blocked = (spot: Rect): boolean => covered(spot, content, VERDICT_COVER_SHARE);
  const clear = VERDICT_CLEAR_MARKS * size;
  /** Free, with free room beyond it on the side away from the item. */
  const roomy = (spot: Rect, side: Side): boolean =>
    !blocked(spot) && !covered({ x: side === 'right' ? spot.x : spot.x - clear, y: spot.y, w: spot.w + clear, h: spot.h }, content, 0.03);
  const of = (col: number): number[] => items.map((_, i) => i).filter((i) => cols[i] === col);
  const good = (col: number, side: Side): boolean => of(col).every((i) => roomy(spots[side][i], side));
  const all = [...new Set(cols)];
  const page: Side | null = all.every((c) => good(c, 'right')) ? 'right' : all.every((c) => good(c, 'left')) ? 'left' : null;
  const sideOf = new Map<number, Side>();
  for (const c of all) {
    const count = (side: Side): number => of(c).filter((i) => blocked(spots[side][i])).length;
    sideOf.set(c, page ?? (good(c, 'right') ? 'right' : good(c, 'left') ? 'left' : count('left') < count('right') ? 'left' : 'right'));
  }
  const taken: Rect[] = [];
  const corrections: WBElement[] = [];
  verdicts.forEach((a, i) => {
    const spot = spots[sideOf.get(cols[i]) ?? 'right'][i];
    const kind = a.kind === 'correct' ? 'correct' : 'incorrect';
    out.elements.push(...verdictMark(kind, spot, clamp(size / k / 8, 2, 4) * k));
    out.bounds.push(spot);
    taken.push(spot);
  });
  verdicts.forEach((a, i) => {
    if (a.kind !== 'incorrect' || cleanText(a.text) === '') return;
    const spot = out.bounds[i];
    const item = items[i];
    // In proportion to the marks, and never smaller than the notes.
    const font = Math.max(fontPx, clamp((size / k) * VERDICT_TEXT_SHARE, ANNOTATION_FONT_MIN_PX, ANNOTATION_FONT_MAX_PX));
    const label = wrappedText(0, 0, cleanText(a.text), textStyle(font, RED), wrapPx);
    const w = label.w * k;
    const h = label.h * k;
    const gap = VERDICT_GAP_MARKS * size;
    const end = Math.max(spot.x + spot.w, item.x + item.w);
    // After the cross (or after the item, when the cross is in front of it), else under the item.
    const tries: Point[] = [
      { x: end + gap, y: item.y + item.h / 2 - h / 2 },
      { x: item.x, y: item.y + item.h + gap / 2 },
    ];
    const free = tries.map((p) => ({ x: p.x, y: p.y, w, h })).find((r) => !covered(r, [...content, ...taken], RESULT_COVER_SHARE));
    if (!free) {
      out.notes.push({ ...a, kind: 'note', color: 'red' });
      return;
    }
    taken.push(free);
    out.bounds.push(free);
    corrections.push(toBoard(label, k, free.x, free.y));
  });
  out.elements.push(...corrections);
  return out;
}

/**
 * The annotations that are written in the answer column when they have no
 * place on a picture: a 'result' only belongs after its equal sign, and a
 * verdict beside its item (its correction, when it has one, is still said).
 */
function looseNotes(result: SolveResult): SolveAnnotation[] {
  return listOf(result.annotations)
    .filter((a) => a.kind !== 'result' && cleanText(a.text) !== '')
    .map((a) => (isVerdict(a) ? { ...a, kind: 'note' as const, color: 'red' as const } : a));
}

export interface PictureMarks {
  /** Drawings on the picture, the grading marks, the results written after an equal sign, then the notes (each a grouped card + text), in world units. */
  readonly elements: WBElement[];
  /** Annotations for which no place was found: they go in the answer column. */
  readonly unplaced: SolveAnnotation[];
}

/**
 * What the result writes and draws on the picture: 'picture' drawings mapped
 * from pixels to the board (pictureToWorld), a check mark or a cross beside
 * each graded item (verdictMarks), each 'result' straight after the equal sign
 * of its line (resultText), then each note as a small card next to
 * its content or the mark drawn around it (findSpot: no two cards overlap; they
 * keep clear of the content of every annotation, of the drawings, of the
 * results and of what is on the board there when they can). Sizes follow the
 * picture's size on screen.
 */
export function markUpPicture(result: SolveResult, picture: SolvePicture, zoom: number, existing: readonly WBElement[]): PictureMarks {
  const k = 1 / zoomOf(zoom);
  const fontPx = annotationFontPx(picture, zoom);
  const at = (x: number, y: number): Point => pictureToWorld(picture, x, y);
  const drawn = listOf(result.drawings)
    .filter((d) => d.frame === 'picture')
    .flatMap((d) => drawingElements(d, at, zoom, fontPx * PICTURE_FONT_SHARE[sizeOf(d.size)]));

  const all = listOf(result.annotations);
  const annotations = all.filter((a) => !isVerdict(a) && cleanText(a.text) !== '');
  const content = contentOn(picture.rect, existing);
  const marks = drawn.map(renderBounds);
  const wrapPx = clamp(picture.rect.w * zoomOf(zoom) * 0.4, 140, 320);
  const graded = verdictMarks(all.filter(isVerdict), picture, content, zoom, fontPx, wrapPx);
  const avoid = [...content, ...marks, ...graded.bounds, ...all.map((a) => annotationSource(picture, a))];
  const gap = ANNOTATION_GAP_PX * k;
  const taken: Rect[] = [...graded.bounds];

  const written: WBElement[] = [];
  const notes: SolveAnnotation[] = [...graded.notes];
  for (const a of annotations) {
    const el = a.kind === 'result' ? resultText(a, annotationSource(picture, a), picture.rect, existing, k) : null;
    if (!el) {
      notes.push(a);
      continue;
    }
    const b = renderBounds(el);
    avoid.push(b);
    taken.push(b);
    written.push(el);
  }

  const cards: WBElement[] = [];
  const unplaced: SolveAnnotation[] = [];
  for (const a of notes) {
    const card = annotationCard(a, fontPx, wrapPx);
    const b = contentBounds(card);
    if (!b) continue;
    const anchor = anchorOf(annotationSource(picture, a), marks, gap);
    const spot = findSpot(anchor, b.w * k, b.h * k, a.side, picture.rect, avoid, taken, gap);
    if (!spot) {
      // A result that found no place is in the answer box already.
      if (a.kind !== 'result') unplaced.push(a);
      continue;
    }
    taken.push(spot);
    cards.push(...card.map((el) => toBoard(el, k, spot.x - b.x * k, spot.y - b.y * k)));
  }
  return { elements: [...drawn, ...graded.elements, ...written, ...cards], unplaced };
}

// ------------------------------------------------------------------- figures

/** A compiled figure as an image of its first page, in px at x = 0, title above; [] when its size is unusable. */
function buildFigure(figure: SolveFigureImage): WBElement[] {
  const w = figure.width * PX_PER_PT;
  const h = figure.height * PX_PER_PT;
  if (!(w > 0 && h > 0 && Number.isFinite(w) && Number.isFinite(h))) return [];
  const scale = Math.min(FIGURE_MAX_W_PX / w, FIGURE_MAX_H_PX / h, FIGURE_MAX_UPSCALE);
  const els: WBElement[] = [];
  const title = cleanLabel(figure.title);
  let top = 0;
  if (title !== '') {
    const style = textStyle(TITLE_FONT_PX, INK, 'center');
    const size = measure(title, style, Math.max(w * scale, LABEL_WRAP_PX));
    els.push(createText({ x: (w * scale - size.w) / 2, y: 0 }, size.text, style));
    top = size.h + 8;
  }
  // Paper: opaque whatever the drawing opacity is (as an imported PDF).
  const style: Style = { ...styleForTool(defaultPrefs(), 1, 'select'), opacity: 1 };
  const image: ImageElement = { ...createImage(figure.assetId, { x: 0, y: top, w: w * scale, h: h * scale }, style), page: 1 };
  els.push(image);
  return alignLeft(els);
}

// --------------------------------------------------------------------- block

/** The block in screen px: what it paints starts at (0, 0). */
interface Stage {
  readonly elements: WBElement[];
  readonly size: { readonly w: number; readonly h: number };
  readonly skipped: string[];
}

/**
 * The answer column: problem, steps, the boxed answer, annotations that found
 * no place on the picture, graphs, diagrams, the sketch, LaTeX figures.
 */
function buildStage(result: SolveResult, loose: readonly SolveAnnotation[] = [], figures: readonly SolveFigureImage[] = []): Stage {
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

  add(buildSteps(listOf(result.steps)));

  const answer = cleanText(result.answer);
  if (answer !== '') add(buildAnswer(answer));

  add(buildLooseAnnotations(loose));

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
  try {
    add(buildSketch(listOf(result.drawings), skipped));
  } catch {
    skipped.push('Could not draw the sketch');
  }
  for (const figure of figures) add(buildFigure(figure));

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

/** The marks on the picture and the column together: one block, one bounds. */
function withMarks(column: SolveBlock, marks: readonly WBElement[]): SolveBlock {
  if (marks.length === 0) return column;
  const elements = [...marks, ...column.elements];
  const markBounds = contentBounds(marks) as Rect;
  const bounds = column.elements.length > 0 ? unionRects(markBounds, column.bounds) : markBounds;
  return { elements, bounds, skipped: column.skipped };
}

/** The marks on the picture of `context` (none without one), and the annotations left for the column. */
function pictureMarks(result: SolveResult, context: SolveLayoutContext, zoom: number, existing: readonly WBElement[]): PictureMarks {
  const picture = context.picture ?? null;
  if (!picture) return { elements: [], unplaced: looseNotes(result) };
  return markUpPicture(result, picture, zoom, existing);
}

/**
 * Build the column for `result` with its top-left corner at `origin` (world);
 * nothing is written on a picture. `zoom` is camera.z (non-finite or <= 0 is
 * treated as 1). An empty result gives no elements and a zero-size bounds at
 * the origin.
 */
export function buildSolveBlock(result: SolveResult, origin: Point, zoom: number, figures: readonly SolveFigureImage[] = []): SolveBlock {
  return place(buildStage(result, looseNotes(result), figures), origin, zoom);
}

/**
 * The block for a question that has no place on the board: in the middle of
 * `view` (the visible part of the board, world units); one taller than the view
 * starts at its top. When that would cover something on the board, the nearest
 * free spot (chooseOrigin) is taken instead: the session brings it into view.
 * Marks on the picture (the view, when it was sent) are placed as in layoutSolveResult.
 */
export function layoutSolveResultInView(
  result: SolveResult,
  view: Rect,
  zoom: number,
  existing: readonly WBElement[] = [],
  context: SolveLayoutContext = {},
): SolveBlock {
  const marks = pictureMarks(result, context, zoom, existing);
  const stage = buildStage(result, marks.unplaced, context.figures);
  const k = 1 / zoomOf(zoom);
  const w = stage.size.w * k;
  const h = stage.size.h * k;
  const x = view.x + (view.w - w) / 2;
  const y = h <= view.h ? view.y + (view.h - h) / 2 : view.y;
  // A region of no size whose "below" is the middle of the view, the first spot chooseOrigin tries.
  const above = { x, y: y - REGION_GAP_PX * k, w: 0, h: 0 };
  return withMarks(place(stage, chooseOrigin(above, { w, h }, [...existing, ...marks.elements], zoom), zoom), marks.elements);
}

/**
 * A heading and a body of plain text (the thinking summary) as a block placed
 * beside `region`, clear of what is on the board.
 */
export function layoutNote(heading: string, body: string, region: Rect, existing: readonly WBElement[], zoom: number): SolveBlock {
  const elements = [wrappedText(0, 0, heading, textStyle(PROBLEM_FONT_PX, GRAY), COLUMN_PX)];
  const text = cleanText(body);
  if (text !== '') elements.push(wrappedText(0, elements[0].h + SECTION_GAP_PX / 2, text, textStyle(PROBLEM_FONT_PX, INK), COLUMN_PX));
  const b = contentBounds(elements);
  const stage: Stage = {
    elements: b ? elements.map((el) => translateElement(el, -b.x, -b.y)) : elements,
    size: { w: b?.w ?? 0, h: b?.h ?? 0 },
    skipped: [],
  };
  const k = 1 / zoomOf(zoom);
  return place(stage, chooseOrigin(region, { w: stage.size.w * k, h: stage.size.h * k }, existing, zoom), zoom);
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

/**
 * What the answer is put beside: the writing in the region (what lies in it,
 * by its middle) and the marks made on it, not the region itself, which is as
 * loose as the drag that made it. Its left edge is the writing's (marks may
 * stand left of that). The region when nothing is written in it; something much
 * larger than the region (a page under it) is not "in" it.
 */
export function questionBounds(region: Rect, existing: readonly WBElement[], marks: readonly WBElement[] = []): Rect {
  let content: Rect | null = null;
  for (const el of existing) {
    const b = renderBounds(el);
    if (![b.x, b.y, b.w, b.h].every(Number.isFinite)) continue;
    const cx = b.x + b.w / 2;
    const cy = b.y + b.h / 2;
    if (cx < region.x || cx > region.x + region.w || cy < region.y || cy > region.y + region.h) continue;
    if (b.w > 2 * region.w || b.h > 2 * region.h) continue;
    content = content ? unionRects(content, b) : b;
  }
  if (!content) return region;
  const drawn = contentBounds(marks);
  const all = drawn ? unionRects(content, drawn) : content;
  return { x: content.x, y: all.y, w: all.x + all.w - content.x, h: all.h };
}

/**
 * The marks on the picture first (markUpPicture, when `context.picture` is
 * given), then the column: built at the px plane's own (0, 0), chooseOrigin
 * for its size beside the question (questionBounds: under the writing and in
 * line with it, keeping clear of the marks too), then scaled and moved there
 * once. Annotations without a place on the picture join the column.
 */
export function layoutSolveResult(
  result: SolveResult,
  region: Rect,
  existing: readonly WBElement[],
  zoom: number,
  context: SolveLayoutContext = {},
): SolveBlock {
  const marks = pictureMarks(result, context, zoom, existing);
  const stage = buildStage(result, marks.unplaced, context.figures);
  const k = 1 / zoomOf(zoom);
  const origin = chooseOrigin(questionBounds(region, existing, marks.elements), { w: stage.size.w * k, h: stage.size.h * k }, [...existing, ...marks.elements], zoom);
  return withMarks(place(stage, origin, zoom), marks.elements);
}
