/**
 * Element creation, geometry queries, hit-testing and transforms.
 * Pure functions over immutable elements. Owner: core-geometry agent.
 *
 * Geometry conventions are documented on each element type in types.ts.
 */
import type {
  FileElement,
  HandleId,
  ImageElement,
  LineElement,
  PathElement,
  Point,
  Rect,
  SelectionFrame,
  ShapeElement,
  Style,
  TextElement,
  ToolId,
  WBElement,
} from './types';

const TODO = (): never => {
  throw new Error('not implemented');
};

/** Random URL-safe id (crypto.getRandomValues), ~16 chars. */
export function newId(): string {
  return TODO();
}

/**
 * Default `store.prefs`: stroke 'ink', fill 'transparent', strokeWidth
 * STROKE_WIDTHS[0], dash 'solid', opacity 1, fontSize FONT_SIZES[1], fontFamily 'sans',
 * textAlign 'left', arrowStart 'none', arrowEnd 'arrow'.  (Screen px units.)
 */
export function defaultPrefs(): Style {
  return TODO();
}

/**
 * Turn prefs (screen px) into the Style (world units) for an element created
 * with `tool` at zoom `zoom`:
 *  - strokeWidth and fontSize are divided by zoom.
 *  - pen:         fill 'transparent'.
 *  - highlighter: fill 'transparent'; stroke = prefs.stroke, except 'ink' becomes
 *                 HIGHLIGHTER_DEFAULT_COLOR; strokeWidth = prefs.strokeWidth * 5 / zoom.
 *  - line:        arrowStart = arrowEnd = 'none'.
 *  - arrow:       arrowStart as in prefs; arrowEnd = prefs.arrowEnd, except 'none' becomes 'arrow'.
 *  - note:        fill = prefs.fill, except 'transparent' becomes NOTE_DEFAULT_FILL;
 *                 dash 'solid'.
 *  - text:        fill 'transparent'.
 *  - everything else: prefs as is.
 */
export function styleForTool(prefs: Style, zoom: number, tool: ToolId): Style {
  return TODO();
}

/** A closed shape covering `rect` (rotation 0, empty label). */
export function createShape(type: ShapeElement['type'], rect: Rect, style: Style): ShapeElement {
  return TODO();
}
/** Free text whose top-left is `pos`; w/h are measured from the text. */
export function createText(pos: Point, text: string, style: Style): TextElement {
  return TODO();
}
/**
 * Freehand path through WORLD points (>= 1 point; a single point renders as a dot).
 * Computes the bounding box and stores points relative to it.
 */
export function createPath(worldPoints: readonly Point[], style: Style, highlighter: boolean): PathElement {
  return TODO();
}
/** Straight line/arrow between two WORLD points. */
export function createLine(start: Point, end: Point, style: Style): LineElement {
  return TODO();
}
export function createImage(assetId: string, rect: Rect, style: Style): ImageElement {
  return TODO();
}
/**
 * File card with its top-left at `pos`. The card is 240 x 64 screen px at
 * `zoom` (so w = 240 / zoom, h = 64 / zoom); style.fontSize should be 14 / zoom.
 */
export function createFile(
  asset: { id: string; name: string; mime: string; size: number },
  pos: Point,
  zoom: number,
  style: Style,
): FileElement {
  return TODO();
}

// ---------------------------------------------------------------- queries

/** World centre of the element's box. */
export function elementCenter(el: WBElement): Point {
  return TODO();
}
/** The four world corners of the (rotated) box: nw, ne, se, sw. */
export function elementCorners(el: WBElement): [Point, Point, Point, Point] {
  return TODO();
}
/** Axis-aligned world bounds of the rotated box (ignores stroke width). */
export function elementAABB(el: WBElement): Rect {
  return TODO();
}
/** Union of elementAABB; null for an empty list. */
export function elementsAABB(els: readonly WBElement[]): Rect | null {
  return TODO();
}
/**
 * Conservative world bounds of everything the renderer may paint for the
 * element: elementAABB grown by half the stroke width, arrowheads
 * (about 4 * strokeWidth around line ends), curve bulge, the note shadow, etc.
 * Used for culling and for export auto-crop.
 */
export function renderBounds(el: WBElement): Rect {
  return TODO();
}
/** Union of renderBounds; null for an empty list. */
export function contentBounds(els: readonly WBElement[]): Rect | null {
  return TODO();
}

/** World point -> element-local coordinates (relative to (x, y), rotation undone). */
export function toLocal(el: WBElement, world: Point): Point {
  return TODO();
}
/** Element-local point -> world. */
export function toWorld(el: WBElement, local: Point): Point {
  return TODO();
}
/** World-space points of a path or line element (rotation applied). */
export function worldPoints(el: PathElement | LineElement): Point[] {
  return TODO();
}
/** A line's world endpoints and (if curved) its through-point. */
export function lineEnds(el: LineElement): { start: Point; end: Point; mid: Point | null } {
  return TODO();
}
/**
 * World-space outline used for precise hit-testing and for rendering.
 *  - rect/note/image/file/text: the 4 rotated corners (closed).
 *  - diamond: 4 rotated edge midpoints (closed).
 *  - ellipse: polygon approximation with `segments` points (default 64, closed).
 *  - path: its points (open).  - line: the segment, or the curve sampled into
 *    `segments` pieces (open).
 */
export function elementOutline(el: WBElement, segments?: number): { points: Point[]; closed: boolean } {
  return TODO();
}

/**
 * Is the world point on the element? `tolerance` is in world units (callers
 * pass px / zoom).
 *  - Closed shapes with a non-transparent fill, notes, images, files, text and
 *    shapes with a label: anywhere inside the outline counts.
 *  - Unfilled shapes: only within tolerance + strokeWidth/2 of the outline.
 *  - Paths / lines: within tolerance + strokeWidth/2 of the stroke.
 */
export function hitTest(el: WBElement, world: Point, tolerance: number): boolean {
  return TODO();
}
/** Topmost element (last in array order) hit by the point, or null. */
export function hitTestAll(els: readonly WBElement[], world: Point, tolerance: number): WBElement | null {
  return TODO();
}
/** True when the element's geometry intersects the world rect (marquee: touching selects). */
export function elementIntersectsRect(el: WBElement, rect: Rect): boolean {
  return TODO();
}
/**
 * True when the swept segment a-b (world) touches the element, using the same
 * rules as hitTest. Used by the eraser so fast strokes do not skip elements.
 */
export function segmentHitsElement(el: WBElement, a: Point, b: Point, tolerance: number): boolean {
  return TODO();
}

// ------------------------------------------------------------- transforms

export function translateElement<T extends WBElement>(el: T, dx: number, dy: number): T {
  return TODO();
}
/**
 * Rotate elements by `delta` radians around the world `pivot`.
 * Box-like elements and paths: centre moves around the pivot, rotation += delta.
 * Lines: points are rotated, bounding box recomputed, rotation stays 0.
 */
export function rotateElements(originals: readonly WBElement[], pivot: Point, delta: number): WBElement[] {
  return TODO();
}

export interface ResizeOptions {
  /** Keep the frame's aspect ratio (Shift, and always for multi-selections / text / images by default). */
  readonly keepAspect: boolean;
  /** Resize symmetrically around the frame centre (Alt). */
  readonly fromCenter: boolean;
}

/**
 * Resize by dragging a frame handle ('nw' | 'n' | ... | 'w') to the world
 * `pointer` position. `originals` and `frame` are the state at drag start.
 * The handle opposite the dragged one stays fixed (or the centre if fromCenter).
 * Dragging past the anchor flips the content.
 *
 * Single element: `frame` is its own oriented box; the resize happens in the
 * element's rotated frame so a rotated rect stays a rect.
 *   - rect/ellipse/diamond/note/image/file: box changes.
 *   - text: uniform scale only; fontSize scales with it; w/h are re-measured.
 *   - path/line: points are scaled with the box.
 * Multiple elements: frame.rotation is 0 and the scale is always uniform
 * (keepAspect forced); every element's position, size, points, strokeWidth and
 * fontSize scale by the same factor about the anchor.
 *
 * Returns the resized elements in the same order as `originals`, plus the new frame.
 */
export function resizeElements(
  originals: readonly WBElement[],
  frame: SelectionFrame,
  handle: HandleId,
  pointer: Point,
  opts: ResizeOptions,
): { elements: WBElement[]; frame: SelectionFrame } {
  return TODO();
}

/**
 * Move one end ('start' | 'end') or the bend point ('mid') of a line to a
 * world position. Dragging 'mid' on a straight line turns it into a curve;
 * if the mid point ends up (nearly) on the straight chord -- within
 * `straightenTolerance` world units -- the line becomes straight again.
 * Recomputes the bounding box.
 */
export function moveLinePoint(
  el: LineElement,
  which: 'start' | 'end' | 'mid',
  world: Point,
  straightenTolerance: number,
): LineElement {
  return TODO();
}

/**
 * Recompute derived size after text or font changes:
 *  - text: w/h = layout size (keeps the top-left of the unrotated box).
 *  - note: h grows (never shrinks below its current h) to fit the wrapped label + padding.
 *  - others: returned unchanged.
 */
export function relayout<T extends WBElement>(el: T): T {
  return TODO();
}

/** Deep-enough copy with a fresh id, moved by (dx, dy). */
export function cloneElement<T extends WBElement>(el: T, dx: number, dy: number): T {
  return TODO();
}
