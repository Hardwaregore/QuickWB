/**
 * QuickWB shared data model. This file is the single source of truth for the
 * shapes of data that cross module boundaries.
 *
 * COORDINATES
 *  - "World" units are the board's own coordinate space (y grows downward).
 *  - "Screen" units are CSS pixels relative to the top-left of the board canvas.
 *  - screen = (world - camera.xy) * camera.z
 *
 * INFINITE ZOOM
 *  camera.z may be anywhere in [MIN_ZOOM, MAX_ZOOM] (1e-12 .. 1e12), so world
 *  sizes can be astronomically large or microscopically small. Therefore:
 *  - NEVER use absolute epsilons/thresholds in world units (no `w < 0.001`,
 *    no `tolerance = 5`). Every tolerance is expressed in screen px and
 *    converted with `/ camera.z`.
 *  - All sizes stored on elements (strokeWidth, fontSize, w, h, points) are
 *    world units. Sizes the user picks in the UI are screen px at the time
 *    of creation and are converted with `/ camera.z`.
 *
 * IMMUTABILITY
 *  Elements are immutable values. To change one, create a new object
 *  (`{ ...el, x: 1 }`). This is what makes undo history snapshots cheap.
 */

export interface Point {
  readonly x: number;
  readonly y: number;
}

/** Axis-aligned rectangle. w and h are always >= 0. */
export interface Rect {
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
}

/** (x, y) is the world point shown at the viewport's top-left; z is screen px per world unit. */
export interface Camera {
  readonly x: number;
  readonly y: number;
  readonly z: number;
}

/** Size of the board canvas in CSS px. */
export interface Viewport {
  readonly w: number;
  readonly h: number;
}

export type ThemeName = 'light' | 'dark';

/**
 * A color is one of:
 *  - 'ink'          theme foreground (near-black on light, near-white on dark)
 *  - 'transparent'  nothing is drawn
 *  - '#rrggbb' / '#rrggbbaa' hex
 */
export type Color = string;

export type Dash = 'solid' | 'dashed' | 'dotted';
export type ArrowHead = 'none' | 'arrow' | 'triangle' | 'dot';
export type FontFamily = 'sans' | 'serif' | 'mono';
export type TextAlign = 'left' | 'center' | 'right';

/**
 * Every element carries a full Style; fields that do not apply to an element
 * type are simply ignored by the renderer.
 *
 * On an ELEMENT, strokeWidth and fontSize are WORLD units.
 * In `store.prefs` (defaults for new elements) they are SCREEN px.
 */
export interface Style {
  readonly stroke: Color;
  readonly fill: Color;
  readonly strokeWidth: number;
  readonly dash: Dash;
  /** 0..1 */
  readonly opacity: number;
  readonly fontSize: number;
  readonly fontFamily: FontFamily;
  readonly textAlign: TextAlign;
  /** Only used by 'line' elements. */
  readonly arrowStart: ArrowHead;
  readonly arrowEnd: ArrowHead;
  /**
   * Roundness of the corners of rect, diamond and note elements: a SHARE in
   * 0..0.5, not a length (0 sharp, 0.5 as round as the shape can be; see
   * core/corners.ts). The same in prefs and on elements. Absent = the look
   * shapes always had (rect slightly rounded, note a little, diamond sharp).
   * Other element types never carry it.
   */
  readonly cornerRadius?: number;
}

interface BaseElement {
  readonly id: string;
  /**
   * Elements with the same group id are one unit for the pointer: selecting one
   * selects them all, and they move, resize, copy and delete together. Absent =
   * not grouped. Made and undone by actions.groupSelection / ungroupSelection.
   */
  readonly group?: string;
  /**
   * Unrotated bounding box in world units. (x, y) is its top-left.
   * `rotation` (radians, clockwise on screen) is applied about the box center.
   */
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
  readonly rotation: number;
  readonly style: Style;
  /**
   * Locked elements are part of the picture but out of the way: the pointer
   * cannot select, hover, move, resize, erase or text-edit them, marquee and
   * "select all" skip them, so the user can draw / annotate on top (typical
   * for an uploaded image or PDF page). They are unlocked from the context
   * menu (right-click the element -> Unlock). Absent = not locked.
   */
  readonly locked?: boolean;
}

/**
 * Closed shapes. `text` is an optional label ('' = none).
 *  - rect / ellipse / diamond: label is wrapped to the shape width and centred
 *    horizontally + vertically.
 *  - note: sticky note. Rounded filled card, no outline, label starts at the
 *    top-left (respecting textAlign) and the note grows in height to fit.
 */
export interface ShapeElement extends BaseElement {
  readonly type: 'rect' | 'ellipse' | 'diamond' | 'note';
  readonly text: string;
}

/** Free-floating text. w/h are derived from the text layout (no wrapping, '\n' breaks lines). */
export interface TextElement extends BaseElement {
  readonly type: 'text';
  readonly text: string;
}

/**
 * Freehand stroke (pen / highlighter).
 * `points` is a flat [x0, y0, x1, y1, ...] list in LOCAL coordinates: relative
 * to (x, y), inside the unrotated box. (x, y, w, h) is the tight bounding box
 * of the points (ignoring stroke width); w or h may be 0.
 */
export interface PathElement extends BaseElement {
  readonly type: 'path';
  readonly points: readonly number[];
  /** Highlighter strokes render semi-transparent and behind-looking (multiply-ish). */
  readonly highlighter: boolean;
  /**
   * Pen pressure and tilt: one factor of style.strokeWidth per point
   * (points.length / 2 values, each in 0.02..4). Shown only by solid,
   * non-highlighter strokes; absent = a stroke of even width. See
   * core/widths.ts.
   */
  readonly widths?: readonly number[];
}

/**
 * Straight or curved line / arrow.
 * `points` is flat LOCAL coordinates relative to (x, y), either
 *   [sx, sy, ex, ey]             straight segment start -> end
 *   [sx, sy, mx, my, ex, ey]     curve that passes THROUGH (mx, my) at t = 0.5
 *                                (quadratic Bezier with control = 2*m - (s+e)/2)
 * `rotation` is ALWAYS 0 for lines: rotating a line rotates its points.
 * (x, y, w, h) is the tight bounding box of the points; w or h may be 0.
 * Arrowheads come from style.arrowStart / style.arrowEnd.
 */
export interface LineElement extends BaseElement {
  readonly type: 'line';
  readonly points: readonly number[];
}

/** Raster/SVG image backed by an asset. */
export interface ImageElement extends BaseElement {
  readonly type: 'image';
  readonly assetId: string;
  /** Set when the asset is a PDF: the 1-based page this element shows. */
  readonly page?: number;
}

/**
 * 'surface' plots z = expr(x, y) and makes the graph 3D. The other kinds are
 * 2D and read `expr` / `expr2` like solve/types.ts CurveKind.
 */
export type GraphCurveKind = 'function' | 'function_of_y' | 'parametric' | 'polar' | 'implicit' | 'surface';

export interface GraphCurve {
  readonly kind: GraphCurveKind;
  /** solve/expr.ts syntax. */
  readonly expr: string;
  /** y(t) of a 'parametric' curve; '' otherwise. */
  readonly expr2: string;
  /** Parameter range of 'parametric' / 'polar'; 0 otherwise. */
  readonly tMin: number;
  readonly tMax: number;
  readonly color: Color;
  readonly dashed: boolean;
  /** Legend text; '' = the expression is shown. */
  readonly label: string;
}

export interface GraphPoint {
  readonly x: number;
  readonly y: number;
  readonly label: string;
  readonly color: Color;
}

/** A named constant of the expressions, set with a slider. */
export interface GraphParam {
  readonly name: string;
  readonly value: number;
  readonly min: number;
  readonly max: number;
  /** Slider step; 0 = continuous. */
  readonly step: number;
}

/**
 * View window in graph units. yMin >= yMax means "fit y to the curves"; for 3D,
 * zMin >= zMax means "fit z to the surfaces".
 */
export interface GraphWindow {
  readonly xMin: number;
  readonly xMax: number;
  readonly yMin: number;
  readonly yMax: number;
  readonly zMin: number;
  readonly zMax: number;
}

/**
 * An interactive 2D or 3D graph (src/graph/). Text in it is sized by
 * style.fontSize (world units).
 */
export interface GraphElement extends BaseElement {
  readonly type: 'graph';
  readonly title: string;
  readonly xLabel: string;
  readonly yLabel: string;
  readonly curves: readonly GraphCurve[];
  readonly points: readonly GraphPoint[];
  readonly params: readonly GraphParam[];
  readonly window: GraphWindow;
  /** 3D view angles in radians: turn about the z axis, and tilt above the xy plane. */
  readonly yaw: number;
  readonly pitch: number;
}

/** A non-image attachment, shown as a small card (icon, name, size). */
export interface FileElement extends BaseElement {
  readonly type: 'file';
  readonly assetId: string;
  readonly name: string;
  readonly mime: string;
  /** bytes */
  readonly size: number;
}

export type WBElement =
  | ShapeElement
  | TextElement
  | PathElement
  | LineElement
  | ImageElement
  | FileElement
  | GraphElement;

export type ElementType = WBElement['type'];

export type ToolId =
  | 'select'
  | 'hand'
  | 'pen'
  /** A pen whose line follows the pressure and tilt of a stylus. */
  | 'pencil'
  | 'highlighter'
  | 'eraser'
  | 'rect'
  | 'ellipse'
  | 'diamond'
  | 'line'
  | 'arrow'
  | 'text'
  | 'note'
  /** Drag a highlight over a question on the board to have it solved (see src/solve/). */
  | 'solve';

/** Binary payload referenced by image / file elements. */
export interface Asset {
  readonly id: string;
  readonly blob: Blob;
  readonly mime: string;
  readonly name: string;
}

/** Serializable board contents (what gets autosaved and written to .qwb files). */
export interface DocumentData {
  readonly elements: readonly WBElement[];
  readonly camera?: Camera;
}

/**
 * Transient interaction visuals. Written by tools, drawn by the Board on top
 * of the scene. Never persisted, never in history.
 */
export interface Overlay {
  /** Rubber-band selection rectangle (world), or null. */
  readonly marquee: Rect | null;
  /** Element being created right now (pen stroke, shape, line). Drawn above everything. */
  readonly draft: WBElement | null;
  /** Eraser trail (world points, newest last), or null. */
  readonly eraserTrail: readonly Point[] | null;
  /** Elements the eraser has touched in the current gesture; drawn faded. */
  readonly erasing: ReadonlySet<string>;
  /** Element under the pointer while the select tool hovers (for a subtle outline), or null. */
  readonly hoverId: string | null;
}

/**
 * The solve tool's highlighted region (world units). Transient UI state, never
 * persisted, never in history. Written by tools/solve.ts while dragging
 * ('selecting') and by solve/session.ts while a request runs ('working').
 */
export interface SolveState {
  readonly rect: Rect;
  /** 'ready': released, waiting for a question (or Enter) before it is solved. */
  readonly phase: 'selecting' | 'ready' | 'working';
  /** Short progress text for the status chip while 'working' (e.g. "Thinking…"). */
  readonly message?: string;
}

/** What changed, passed to store subscribers. */
export type ChangeKind =
  | 'elements'
  | 'selection'
  | 'camera'
  | 'viewport'
  | 'tool'
  | 'prefs'
  | 'theme'
  | 'editing'
  | 'history'
  | 'overlay'
  | 'mode'
  | 'crop'
  | 'assets'
  | 'solve'
  /** Derived sizes changed (math engine loaded): repaint, nothing to save. */
  | 'measure'
  /** Store.access changed (a shared board became view only, or editable again). */
  | 'access';

/**
 * How the board on screen may change (Store.access): 'edit' a board only this
 * user edits; 'live' a shared board, where every change reaches everyone on
 * it; 'view' a shared board this user may only look at.
 */
export type BoardAccessMode = 'edit' | 'live' | 'view';

/** Oriented box around the current selection (see core/handles.ts). */
export interface SelectionFrame {
  /** World centre. */
  readonly cx: number;
  readonly cy: number;
  /** World size of the unrotated box. */
  readonly w: number;
  readonly h: number;
  readonly rotation: number;
}

export type HandleId =
  | 'nw' | 'n' | 'ne' | 'e' | 'se' | 's' | 'sw' | 'w'
  | 'rotate'
  /** line endpoints / bend handle */
  | 'start' | 'end' | 'mid';

export interface Handle {
  readonly id: HandleId;
  /** Screen position of the handle centre. */
  readonly x: number;
  readonly y: number;
  /** CSS cursor to show when hovering it. */
  readonly cursor: string;
}
