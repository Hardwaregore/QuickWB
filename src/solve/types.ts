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

/** What the model returns for one highlighted region (after schema.ts sanitizing). */
export interface SolveResult {
  /** One line: the question as the model read it, e.g. "Solve 2x + 3 = 11 for x". */
  readonly problem: string;
  /** The final answer, short, e.g. "x = 4"; '' when there is no single answer (a pure "graph this"). */
  readonly answer: string;
  /** Worked solution for the reader: short lines separated by '\n', maths as $…$ / $$…$$ LaTeX, no Markdown. '' = none. */
  readonly solution: string;
  readonly graphs: readonly SolveGraph[];
  readonly diagrams: readonly SolveDiagram[];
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
  solutionChars: 12000,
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
}

export const DEFAULT_SOLVE_OPTIONS: SolveOptions = {
  effort: DEFAULT_SOLVE_EFFORT,
  showWork: true,
  visuals: true,
  instructions: '',
  showThinking: true,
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
}

/** The options of `settings` with the defaults filled in. */
export function solveOptions(settings: SolveSettings): SolveOptions {
  return {
    effort: settings.effort ?? DEFAULT_SOLVE_OPTIONS.effort,
    showWork: settings.showWork ?? DEFAULT_SOLVE_OPTIONS.showWork,
    visuals: settings.visuals ?? DEFAULT_SOLVE_OPTIONS.visuals,
    instructions: settings.instructions ?? DEFAULT_SOLVE_OPTIONS.instructions,
    showThinking: settings.showThinking ?? DEFAULT_SOLVE_OPTIONS.showThinking,
  };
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
