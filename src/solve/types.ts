/**
 * Data shapes of the Solve tool. This file is the single source of truth for
 * what crosses the boundaries between the solve modules:
 *
 *   tools/solve.ts   drag a highlight over the question      -> actions.solveRegion(rect)
 *   solve/capture.ts render that region to a PNG + typed text -> SolveCapture
 *   solve/client.ts  send it to the Claude API                -> SolveResult (via schema.ts)
 *   solve/layout.ts  turn the result into board elements      -> WBElement[]
 *   solve/session.ts runs the three steps, owns store.solve, inserts the elements
 *
 * The result is deliberately FLAT and fully required (no optional fields, no
 * unions): it is also the JSON schema the model must follow (schema.ts), and
 * structured outputs limit optional / union parameters. "Not applicable" is
 * expressed with '' / [] / 0, never with null.
 */
import type { Rect } from '../core/types';

/** Colours the model may pick; layout.ts maps them to board colours ('ink' follows the theme). */
export type SolveColor = 'ink' | 'gray' | 'red' | 'orange' | 'green' | 'blue' | 'purple';
export const SOLVE_COLORS: readonly SolveColor[] = ['ink', 'gray', 'red', 'orange', 'green', 'blue', 'purple'];

/**
 * How `expr` (and `expr2`) of a curve are read. Expressions use the syntax of
 * solve/expr.ts.
 *  - function       y = expr(x)
 *  - function_of_y  x = expr(y)                       (e.g. a vertical line "3", or x = y^2)
 *  - parametric     x = expr(t), y = expr2(t), t in [tMin, tMax]
 *  - polar          r = expr(t), t (theta, radians) in [tMin, tMax]
 *  - implicit       an equation in x and y, "lhs = rhs" (e.g. "x^2 + y^2 = 25")
 *  - surface        z = expr(x, y); makes the graph 3D
 */
export type CurveKind = 'function' | 'function_of_y' | 'parametric' | 'polar' | 'implicit' | 'surface';
export const CURVE_KINDS: readonly CurveKind[] = ['function', 'function_of_y', 'parametric', 'polar', 'implicit', 'surface'];

export interface SolveCurve {
  readonly kind: CurveKind;
  readonly expr: string;
  /** Only used by 'parametric' (y(t)); '' otherwise. */
  readonly expr2: string;
  /** Parameter range for 'parametric' / 'polar'; ignored otherwise (0, 0). */
  readonly tMin: number;
  readonly tMax: number;
  /** Legend text, e.g. "y = x² − 4"; '' = no legend entry. */
  readonly label: string;
  readonly color: SolveColor;
  readonly dashed: boolean;
}

/** A marked point on a graph (root, vertex, intersection ...). */
export interface SolvePoint {
  readonly x: number;
  readonly y: number;
  /** e.g. "(2, 0)" or "vertex"; '' = unlabelled dot. */
  readonly label: string;
  readonly color: SolveColor;
}

/** A named constant of a graph's expressions, set with a slider. */
export interface SolveParam {
  /** Letters only, e.g. "a". */
  readonly name: string;
  readonly value: number;
  readonly min: number;
  readonly max: number;
  /** Slider step; 0 = continuous. */
  readonly step: number;
}

export interface SolveGraph {
  /** '' = no title. */
  readonly title: string;
  /** View window in graph units. xMin < xMax required; yMin >= yMax means "fit y to the curves". */
  readonly xMin: number;
  readonly xMax: number;
  readonly yMin: number;
  readonly yMax: number;
  /** Axis names, usually "x" and "y" (or "t (s)", "v (m/s)" ...); '' = unnamed. */
  readonly xLabel: string;
  readonly yLabel: string;
  readonly curves: readonly SolveCurve[];
  readonly points: readonly SolvePoint[];
  /** z range of a 3D graph; zMin >= zMax (or absent) means "fit z to the surfaces". */
  readonly zMin?: number;
  readonly zMax?: number;
  /** Slider constants; absent = none. */
  readonly params?: readonly SolveParam[];
}

/**
 * One primitive of a diagram. Coordinates are in the diagram's own units:
 * x grows right, y grows DOWN, inside [0, width] x [0, height].
 *  - rect / ellipse / diamond: box with opposite corners (x1, y1) and (x2, y2); `text` is a label inside.
 *  - line / arrow / double_arrow: from (x1, y1) to (x2, y2) (arrow: head at the end; double_arrow: both ends);
 *    `text` is a label placed beside the middle.
 *  - text: a label centred on (x1, y1); (x2, y2) ignored.
 *  - dot: a small filled dot at (x1, y1) with `text` as a label next to it; (x2, y2) ignored.
 */
export type DiagramItemKind = 'rect' | 'ellipse' | 'diamond' | 'line' | 'arrow' | 'double_arrow' | 'text' | 'dot';
export const DIAGRAM_ITEM_KINDS: readonly DiagramItemKind[] = [
  'rect', 'ellipse', 'diamond', 'line', 'arrow', 'double_arrow', 'text', 'dot',
];

export interface DiagramItem {
  readonly kind: DiagramItemKind;
  readonly x1: number;
  readonly y1: number;
  readonly x2: number;
  readonly y2: number;
  readonly text: string;
  readonly color: SolveColor;
  readonly dashed: boolean;
  /** rect / ellipse / diamond only: fill with a light tint of `color`. */
  readonly filled: boolean;
}

export interface SolveDiagram {
  /** '' = no title. */
  readonly title: string;
  /** Size of the diagram's coordinate space (> 0); only the aspect ratio matters. */
  readonly width: number;
  readonly height: number;
  readonly items: readonly DiagramItem[];
}

/**
 * One numbered step of the worked solution. Layout numbers the steps itself, so
 * the title carries no "Step 1:".
 */
export interface SolveStep {
  /** Short heading, e.g. "Isolate x"; '' = none. */
  readonly title: string;
  /** Explanation for the reader, inline maths as $…$; may hold line breaks. '' = none. */
  readonly text: string;
  /**
   * Display maths of the step as LaTeX WITHOUT dollar signs. Several lines are
   * separated by \\ and aligned at & (schema.ts wraps them in an aligned or
   * gathered environment). '' = none.
   */
  readonly math: string;
}

/** Which side of the content an annotation should go, where the picture has empty space. */
export type AnnotationSide = 'right' | 'below' | 'left' | 'above';
export const ANNOTATION_SIDES: readonly AnnotationSide[] = ['right', 'below', 'left', 'above'];

/**
 * What an annotation is. 'note': a short text on a card beside its content.
 * 'result': the value the question was left open for ("3 + 4 ="), written
 * straight after its equal sign in the size of the writing. 'correct' /
 * 'incorrect': the verdict on one graded item, drawn as a green check mark or
 * a red cross beside it (an 'incorrect' may carry the correction as its text).
 */
export type AnnotationKind = 'note' | 'result' | 'correct' | 'incorrect';
export const ANNOTATION_KINDS: readonly AnnotationKind[] = ['note', 'result', 'correct', 'incorrect'];

/**
 * A short text written onto the board next to the content it belongs to (the
 * answer beside each of several problems in a photo, a remark at a mistake).
 * The box is in PIXELS OF THE CAPTURED IMAGE as sent (capture.width x
 * capture.height, origin top-left, y down): the client converts what the model
 * gave (pixels of the image as the model saw it, vision.ts) before anything
 * else sees it.
 */
export interface SolveAnnotation {
  /**
   * A 'result' is written after the equal sign its box ends in; 'correct' and 'incorrect' are drawn
   * as a check mark or a cross beside the item in their box. Their `side` and `color` are not used.
   */
  readonly kind: AnnotationKind;
  /**
   * A result or a few words; inline maths as $…$. A 'result' is the value alone; a 'correct' has
   * none (''); an 'incorrect' has the correction, or ''.
   */
  readonly text: string;
  readonly color: SolveColor;
  /** Box around the content the text belongs to; left <= right, top <= bottom. */
  readonly left: number;
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
  /** Preferred side for the text. */
  readonly side: AnnotationSide;
}

/** Board tools a drawing primitive can become (each makes the element that tool makes). */
export type DrawingKind = 'pen' | 'highlighter' | 'rect' | 'ellipse' | 'line' | 'arrow' | 'text' | 'note';
export const DRAWING_KINDS: readonly DrawingKind[] = ['pen', 'highlighter', 'rect', 'ellipse', 'line', 'arrow', 'text', 'note'];

/**
 * Where the coordinates of a drawing are:
 *  - picture  pixels of the captured image as sent (see SolveAnnotation), to mark up the question;
 *  - figure   a sketch box FIGURE_BOX wide and high (x right, y down), shown in the answer column.
 */
export type DrawingFrame = 'picture' | 'figure';
export const DRAWING_FRAMES: readonly DrawingFrame[] = ['picture', 'figure'];

export type DrawingSize = 'small' | 'medium' | 'large';
export const DRAWING_SIZES: readonly DrawingSize[] = ['small', 'medium', 'large'];

/** The coordinate space of the 'figure' frame. */
export const FIGURE_BOX = { width: 400, height: 300 } as const;

/**
 * One drawing primitive. `points` is flat [x0, y0, x1, y1, ...] in the frame's
 * coordinates:
 *  - pen / highlighter: the stroke's points (at least 2);
 *  - rect / ellipse:    two opposite corners;
 *  - line / arrow:      start, end (arrow: head at the end);
 *  - text / note:       the top-left corner.
 * After sanitizing every point is finite and inside its frame.
 */
export interface SolveDrawing {
  readonly kind: DrawingKind;
  readonly frame: DrawingFrame;
  readonly points: readonly number[];
  /** text / note only; '' otherwise. */
  readonly text: string;
  readonly color: SolveColor;
  /** Stroke width or font size. */
  readonly size: DrawingSize;
}

/** A TikZ / pgfplots figure, compiled by the server (POST /api/latex) into a PDF that is shown as an image. */
export interface SolveFigure {
  /** '' = no title. */
  readonly title: string;
  /** A standalone body (wrapped by the server) or a whole document starting with \documentclass. */
  readonly tikz: string;
}

/** What the model returns for one highlighted region (after schema.ts sanitizing). */
export interface SolveResult {
  /** One line: the question as the model read it, e.g. "Solve 2x + 3 = 11 for x". */
  readonly problem: string;
  /** Worked solution in order, for the reader. [] = none ("show work" off). */
  readonly steps: readonly SolveStep[];
  /** The final answer, short, e.g. "x = 4"; '' when there is no single answer (a pure "graph this"). */
  readonly answer: string;
  /** Texts written on the board beside the content they belong to (only when annotating is on). */
  readonly annotations: readonly SolveAnnotation[];
  /** Marks on the picture and sketches in the answer column. */
  readonly drawings: readonly SolveDrawing[];
  readonly graphs: readonly SolveGraph[];
  readonly diagrams: readonly SolveDiagram[];
  /** LaTeX figures (only when the figures feature is on). */
  readonly figures: readonly SolveFigure[];
  /** Changes to what is already on the board (only when writing on the board is on, and only when asked for). */
  readonly edits: readonly SolveEdit[];
}

/** What an edit does to elements that are already on the board. */
export type SolveEditAction = 'delete' | 'update';
export const EDIT_ACTIONS: readonly SolveEditAction[] = ['delete', 'update'];
/** What the model may answer for an update's colour: a colour, or "keep". */
export const EDIT_COLORS: readonly string[] = [...SOLVE_COLORS, 'keep'];

/**
 * One change to what is on the board. Its target is one listed element (by its
 * handle, "e3": SolveEditable.ref) or, with `element` '', everything whose
 * middle lies in the box (how handwriting is reached: pen strokes are not
 * listed). 'delete' removes the target; 'update' gives it a new text, a new
 * colour and / or moves it. Positions are pixels of the picture, as for annotations.
 */
export interface SolveEdit {
  readonly action: SolveEditAction;
  readonly element: string;
  readonly left: number;
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
  /** update: the new text ('' keeps it). */
  readonly text: string;
  /** update: the new colour ('keep' leaves it as it is). */
  readonly color: SolveColor | 'keep';
  /** update: moved right / down by this many pixels of the picture (negative: left / up). */
  readonly dx: number;
  readonly dy: number;
}

/** An element of the question the model may name in an edit: what it is, where it is on the picture (pixels of the image as sent), and its text. */
export interface SolveEditable {
  /** "e1", "e2", … in reading order. */
  readonly ref: string;
  /** In words: "text", "sticky note", "rectangle", "arrow", "image", … */
  readonly kind: string;
  readonly left: number;
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
  /** Its text or label as entered; '' for none. */
  readonly text: string;
}

/** Hard caps applied by schema.ts (the model is told about them in the prompt). */
export const SOLVE_LIMITS = {
  graphs: 4,
  curvesPerGraph: 8,
  pointsPerGraph: 24,
  paramsPerGraph: 8,
  diagrams: 3,
  itemsPerDiagram: 80,
  problemChars: 600,
  answerChars: 1000,
  steps: 24,
  stepTitleChars: 120,
  stepTextChars: 2000,
  stepMathChars: 1500,
  annotations: 24,
  annotationChars: 400,
  edits: 40,
  editTextChars: 2000,
  /** Elements listed for editing in one request (session.ts). */
  editables: 60,
  editableTextChars: 300,
  drawings: 60,
  pointsPerDrawing: 256,
  drawingTextChars: 300,
  figures: 3,
  figureTitleChars: 120,
  /** UTF-16 units; the server allows 64 KiB of UTF-8 (protocol-ai.ts LATEX_MAX_SOURCE_BYTES). */
  figureSourceChars: 20000,
  labelChars: 120,
  exprChars: 300,
} as const;

// ------------------------------------------------------------------ request

/** The highlighted region as sent to the model. */
export interface SolveCapture {
  /** PNG of the region, base64 without the data: prefix. Always rendered on a light background. */
  readonly imageBase64: string;
  readonly mediaType: 'image/png';
  readonly width: number;
  readonly height: number;
  /**
   * Exact text of the typed elements (text, shape labels, notes) that touch the
   * region, in reading order, one entry per element. Handwriting is only in the image.
   */
  readonly typedText: readonly string[];
  /** What the user asked about the area. With imageBase64 '' there is no area: the question stands alone. */
  readonly question?: string;
  /**
   * The world rectangle the image covers exactly: pixel (u, v) of the image is
   * world (worldRect.x + u * worldRect.w / width, worldRect.y + v * worldRect.h / height).
   * This is the highlighted region grown by the capture margin, with the size the
   * rounded pixel size really covers. Absent without a picture.
   */
  readonly worldRect?: Rect;
  /**
   * The elements in the area that the model may change or delete by name
   * (edits.ts editablesOf): typed text, shapes, notes, lines, images. Pen
   * strokes are not listed (they are reached by their box). Absent or [] when
   * nothing may be changed.
   */
  readonly editable?: readonly SolveEditable[];
}

export interface SolveModel {
  readonly id: string;
  readonly label: string;
  readonly hint: string;
}

/** Models offered in the solve settings (first = default). Ids are exact Claude API model ids. */
export const SOLVE_MODELS: readonly SolveModel[] = [
  { id: 'claude-opus-5-5', label: 'Claude Opus 5.5', hint: 'Recommended' },
  { id: 'claude-fable-5-2', label: 'Claude Fable 5.2', hint: 'Most capable, slower' },
  { id: 'claude-sonnet-5-5', label: 'Claude Sonnet 5.5', hint: 'Faster' },
  { id: 'claude-haiku-5-5', label: 'Claude Haiku 5.5', hint: 'Fastest' },
];
export const DEFAULT_SOLVE_MODEL = SOLVE_MODELS[0].id;

/** How hard the model works on an answer (the API's output_config.effort). */
export type SolveEffort = 'low' | 'medium' | 'high' | 'xhigh' | 'max';

export const SOLVE_EFFORTS: readonly { readonly id: SolveEffort; readonly label: string }[] = [
  { id: 'low', label: 'Low — quickest' },
  { id: 'medium', label: 'Medium' },
  { id: 'high', label: 'High — default' },
  { id: 'xhigh', label: 'Extra high — slower' },
  { id: 'max', label: 'Maximum — slowest, most thorough' },
];
export const DEFAULT_SOLVE_EFFORT: SolveEffort = 'high';

/** Longest custom instructions that are stored and sent. */
export const INSTRUCTIONS_MAX_CHARS = 4000;
/** Longest question typed in the solve bar. */
export const QUESTION_MAX_CHARS = 2000;

/** The choices that shape an answer. */
export interface SolveOptions {
  readonly effort: SolveEffort;
  /** Off: the answer and visuals only. */
  readonly showWork: boolean;
  /** Include graphs and diagrams. */
  readonly visuals: boolean;
  /** Sent with every solve; '' = none. */
  readonly instructions: string;
  /** Stream a summary of the model's thinking into the side panel. */
  readonly showThinking: boolean;
  /** Let Solve write and draw on the highlighted area itself (AccountSettings.annotate). */
  readonly annotate: boolean;
}

export const DEFAULT_SOLVE_OPTIONS: SolveOptions = {
  effort: DEFAULT_SOLVE_EFFORT,
  showWork: true,
  visuals: true,
  instructions: '',
  showThinking: true,
  annotate: true,
};

/**
 * Stored in this browser (localStorage) or in the account, never in the board
 * file. The options are optional: absent means the default (settings.ts keeps
 * only what differs), so what was stored before they existed still reads.
 */
export interface SolveSettings extends Partial<SolveOptions> {
  /** Anthropic API key; '' = not set. */
  readonly apiKey: string;
  /** One of SOLVE_MODELS[].id. */
  readonly model: string;
  /**
   * Whose key AI requests use (AccountSettings.keySource): absent or 'own' =
   * `apiKey`; 'org:<orgId>' = that organization's shared keys, through the
   * server (solve/keysource.ts). settings.ts stores only an organization.
   */
  readonly keySource?: KeySourceSetting;
}

/** AccountSettings.keySource as Solve reads it. */
export type KeySourceSetting = 'own' | `org:${string}`;

/** The options of `settings` with the defaults filled in. */
export function solveOptions(settings: SolveSettings): SolveOptions {
  return {
    effort: settings.effort ?? DEFAULT_SOLVE_OPTIONS.effort,
    showWork: settings.showWork ?? DEFAULT_SOLVE_OPTIONS.showWork,
    visuals: settings.visuals ?? DEFAULT_SOLVE_OPTIONS.visuals,
    instructions: settings.instructions ?? DEFAULT_SOLVE_OPTIONS.instructions,
    showThinking: settings.showThinking ?? DEFAULT_SOLVE_OPTIONS.showThinking,
    annotate: settings.annotate ?? DEFAULT_SOLVE_OPTIONS.annotate,
  };
}

/**
 * What one request offers the model beyond steps, answer, graphs and diagrams
 * (session.ts decides it from the settings, the tools switched off for the
 * board and whether figures can be compiled at all).
 */
export interface SolveOffer {
  /** Annotations and drawings on the picture ('annotate' allowed, the setting on, and there is a picture). */
  readonly annotate: boolean;
  /** LaTeX figures ('figures' allowed, visuals on, and a LaTeX renderer present). */
  readonly figures: boolean;
}

/** Coarse progress reported by the client while a request streams. */
export type SolveStage = 'sending' | 'thinking' | 'writing';

export type SolveErrorKind =
  /** Missing / rejected API key (401, 403). */
  | 'auth'
  /** 429. */
  | 'rate_limit'
  /** 5xx / 529. */
  | 'overloaded'
  /** No connection, CORS, timeout. */
  | 'network'
  /** The model declined (stop_reason 'refusal'). */
  | 'refusal'
  /** Cut off at max_tokens. */
  | 'truncated'
  /** The response was not usable JSON for the schema, or contained nothing to show. */
  | 'invalid'
  /** Cancelled by the user (AbortSignal). */
  | 'aborted'
  /** An organization's shared keys have no budget left for now (402 from the server's AI proxy). */
  | 'budget'
  /** Any other API error (400, 404, 413 ...). */
  | 'api';

/** The only error type solve/client.ts and solve/capture.ts throw. `message` is user-presentable. */
export class SolveError extends Error {
  readonly kind: SolveErrorKind;
  constructor(kind: SolveErrorKind, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'SolveError';
    this.kind = kind;
  }
}
