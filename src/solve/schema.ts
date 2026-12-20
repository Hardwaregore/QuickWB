/**
 * The JSON schema the model's answer follows and the sanitizer that turns
 * whatever came back into a trusted SolveResult. Pure; no DOM. Owner: solve-api agent.
 *
 * HOW THE SCHEMA IS USED: it is written into the system prompt (prompt.ts
 * replyFormatPrompt), NOT passed as `output_config.format`. The API compiles a
 * structured-output schema into a grammar and refuses one that is too large
 * ("The compiled grammar is too large", a 400 on EVERY request); with steps,
 * annotations, drawings and figures this schema is over that limit, and the
 * limit is not published, so it cannot be checked offline. Nothing therefore
 * guarantees the shape of the reply: json.ts reads it leniently and
 * sanitizeSolveResult ENFORCES every limit and type.
 *
 * The schema still keeps to what structured outputs accept, so that a part of
 * it can be handed to the API again (as handwriting.ts and the figure repair do
 * with their two small schemas):
 *  - every object has `additionalProperties: false` and lists ALL its
 *    properties in `required` (no optional parameters),
 *  - only object / array / string / number / boolean and string `enum`,
 *  - no anyOf / oneOf / type arrays / null, no $ref, no recursion,
 *  - no minimum / maximum / minLength / maxLength / minItems / maxItems / pattern / format.
 * Do not name a property after the model's reasoning ("reasoning",
 * "thinking", "steps_of_thought"): that can trigger a refusal.
 */
import { compileExpr } from './expr';
import { displayMath, mathSafeCut, restoreLatexEscapes, restoreMathEscapes, spaceBeforeMath } from './latex';
import {
  ANNOTATION_KINDS,
  ANNOTATION_SIDES,
  CURVE_KINDS,
  DIAGRAM_ITEM_KINDS,
  DRAWING_FRAMES,
  DRAWING_KINDS,
  DRAWING_SIZES,
  EDIT_ACTIONS,
  EDIT_COLORS,
  FIGURE_BOX,
  SOLVE_COLORS,
  SOLVE_LIMITS,
  type DiagramItem,
  type DiagramItemKind,
  type DrawingFrame,
  type SolveAnnotation,
  type SolveColor,
  type SolveCurve,
  type SolveDiagram,
  type SolveDrawing,
  type SolveEdit,
  type SolveFigure,
  type SolveGraph,
  type SolveOffer,
  type SolveParam,
  type SolvePoint,
  type SolveResult,
  type SolveStep,
} from './types';

const str = (description: string) => ({ type: 'string', description }) as const;
const num = (description: string) => ({ type: 'number', description }) as const;
const bool = (description: string) => ({ type: 'boolean', description }) as const;
const color = { type: 'string', enum: [...SOLVE_COLORS], description: "Colour; 'ink' is the board's default pen colour." } as const;

function object<P extends Record<string, unknown>>(description: string, properties: P) {
  return { type: 'object', description, properties, required: Object.keys(properties), additionalProperties: false } as const;
}

const curve = object('One curve of a graph.', {
  kind: {
    type: 'string',
    enum: [...CURVE_KINDS],
    description:
      "How expr is read: 'function' y = expr(x); 'function_of_y' x = expr(y) (vertical lines, sideways parabolas); " +
      "'parametric' x = expr(t), y = expr2(t); 'polar' r = expr(t) with t the angle in radians; " +
      "'implicit' an equation in x and y such as \"x^2 + y^2 = 25\"; 'surface' z = expr(x, y), a 3D surface.",
  },
  expr: str('The expression, in the expression syntax given in the instructions, e.g. "x^2 - 4x + 3".'),
  expr2: str("y(t) for a 'parametric' curve; \"\" for every other kind."),
  tMin: num("Start of the parameter range for 'parametric' / 'polar'; 0 otherwise."),
  tMax: num("End of the parameter range for 'parametric' / 'polar'; 0 otherwise."),
  label: str('Legend text in plain Unicode, no LaTeX, such as "y = x² − 4x + 3"; "" for none.'),
  color,
  dashed: bool('Draw dashed (asymptotes, reference lines).'),
});

const point = object('A marked point on a graph (root, vertex, intercept, intersection).', {
  x: num('x coordinate in graph units.'),
  y: num('y coordinate in graph units.'),
  label: str('Short plain-text label such as "(1, 0)" or "vertex (2, −1)"; "" for an unlabelled dot.'),
  color,
});

const param = object('A named constant of the expressions, which the user changes with a slider.', {
  name: str('Letters only, usually one, e.g. "a"; not x, y, z, t, r, e, pi, theta or phi.'),
  value: num('Starting value, between min and max.'),
  min: num('Lowest value of the slider.'),
  max: num('Highest value of the slider; greater than min.'),
  step: num('Slider step, e.g. 0.1; 0 for continuous.'),
});

const graph = object('An interactive graph: 2D on x / y axes, or 3D when its curves are surfaces.', {
  title: str('Short title in plain text; "" for none.'),
  xMin: num('Left edge of the view window.'),
  xMax: num('Right edge of the view window; must be greater than xMin.'),
  yMin: num('Bottom edge of the view window. Set yMin = yMax = 0 to fit the y range to the curves automatically.'),
  yMax: num('Top edge of the view window.'),
  zMin: num('Bottom of the z range of a 3D graph; zMin = zMax = 0 fits it to the surfaces (and for every 2D graph).'),
  zMax: num('Top of the z range of a 3D graph.'),
  xLabel: str('Name of the horizontal axis, usually "x" (or e.g. "t (s)").'),
  yLabel: str('Name of the vertical axis, usually "y" (or e.g. "v (m/s)").'),
  curves: { type: 'array', description: 'The curves to plot (at most 8).', items: curve },
  points: { type: 'array', description: 'Points worth marking (at most 24); [] for none.', items: point },
  params: { type: 'array', description: 'Slider constants used by the expressions (at most 8); [] for none.', items: param },
});

const diagramItem = object('One primitive of a diagram.', {
  kind: {
    type: 'string',
    enum: [...DIAGRAM_ITEM_KINDS],
    description:
      "rect / ellipse / diamond: a box with opposite corners (x1, y1) and (x2, y2), text = label inside. " +
      "line / arrow / double_arrow: from (x1, y1) to (x2, y2) (arrow head at the end, or at both ends), text = label beside the middle. " +
      "text: a label centred on (x1, y1). dot: a small filled dot at (x1, y1), text = label next to it.",
  },
  x1: num('In diagram units; x grows to the right.'),
  y1: num('In diagram units; y grows DOWNWARD (0 is the top).'),
  x2: num('Second corner / end point; repeat x1 for text and dot.'),
  y2: num('Second corner / end point; repeat y1 for text and dot.'),
  text: str('Label in plain Unicode, no LaTeX; "" for none.'),
  color,
  dashed: bool('Draw the outline / line dashed.'),
  filled: bool('rect / ellipse / diamond only: fill with a light tint of the colour; false otherwise.'),
});

const diagram = object('A simple labelled diagram built from shapes, lines, arrows and text (free-body diagram, circuit sketch, geometry figure, number line ...).', {
  title: str('Short title in plain text; "" for none.'),
  width: num('Width of the diagram coordinate space, e.g. 100.'),
  height: num('Height of the diagram coordinate space, e.g. 70.'),
  items: { type: 'array', description: 'The primitives, drawn in order (at most 80).', items: diagramItem },
});

const step = object('One numbered step of the worked solution (numbers are added by the board).', {
  title: str('Short heading of the step in a few words, e.g. "Isolate x" or "Problem 2"; no "Step 1:". "" for none.'),
  text: str('What is done and why, in one or two short sentences; inline maths between $…$. "" for none.'),
  math: str(
    'The display maths of the step in LaTeX WITHOUT dollar signs, e.g. "2x = 11 - 3 = 8". Several lines are separated by \\\\ ' +
      'and aligned with & before the relation sign, e.g. "2x + 3 &= 11 \\\\ 2x &= 8". "" for none.',
  ),
});

const edit = object('One change to something that is already on the board. Only when the user asks for it.', {
  action: {
    type: 'string',
    enum: [...EDIT_ACTIONS],
    description: '"delete": remove the target from the board. "update": give it the new text and / or colour below, and / or move it.',
  },
  element: str('The handle of one listed element, e.g. "e3". "" to target by the box instead: everything whose middle lies in it (the way to reach handwriting, which is not listed).'),
  left: num('With element "": left edge of the box, in pixels of the picture. Otherwise 0.'),
  top: num('With element "": top edge of the box. Otherwise 0.'),
  right: num('With element "": right edge of the box. Otherwise 0.'),
  bottom: num('With element "": bottom edge of the box. Otherwise 0.'),
  text: str('For "update": the complete new text of the element, in the form its current text has (inline maths between $…$); "" to keep its text. Always "" for "delete".'),
  color: { type: 'string', enum: [...EDIT_COLORS], description: 'For "update": the new colour; "keep" to leave it as it is.' },
  dx: num('For "update": move the target right by this many pixels of the picture (negative: left); 0 to leave it in place.'),
  dy: num('For "update": move it down by this many pixels (negative: up); 0 to leave it in place.'),
});

const annotation = object('A short text written on the board beside the part of the picture it belongs to.', {
  kind: {
    type: 'string',
    enum: [...ANNOTATION_KINDS],
    description:
      '"note": a text on a small card beside the box. "result": the value of an expression that was left open, written straight after its equal sign; ' +
      'the box is then that expression as written, from its first symbol to its final equal sign. ' +
      '"correct" / "incorrect": the verdict on one item of work being graded, drawn as a green check mark or a red cross beside it; the box is then that item as written.',
  },
  text: str(
    'A result or a few words, e.g. "$x = 4$" or "units missing"; inline maths between $…$. For kind "result" the value alone, e.g. "$7$" or "$\\frac{x^3}{3} + C$": no words and no equal sign. ' +
      'For kind "correct" always "". For kind "incorrect" the correction in a few words, e.g. "should be $0$", or "".',
  ),
  color,
  left: num('Left edge, in pixels of the picture, of the box around the content this text belongs to.'),
  top: num('Top edge of that box, in pixels from the top of the picture.'),
  right: num('Right edge of that box, in pixels.'),
  bottom: num('Bottom edge of that box, in pixels.'),
  side: {
    type: 'string',
    enum: [...ANNOTATION_SIDES],
    description: 'The side of the box with empty space for the text.',
  },
});

function drawingSchema(frames: readonly DrawingFrame[]) {
  return object('One mark made with the board\'s own tools.', {
    kind: {
      type: 'string',
      enum: [...DRAWING_KINDS],
      description:
        'pen: a freehand stroke; highlighter: a wide see-through stroke over content; rect / ellipse: an outline (circle a mistake); ' +
        'line / arrow: a straight line (arrow: head at the end); text: a short text; note: a sticky note with text.',
    },
    frame: {
      type: 'string',
      enum: [...frames],
      description:
        frames.length > 1
          ? "'picture': the points are pixels of the picture, to mark it up; 'figure': the points are in a sketch box " +
            `${FIGURE_BOX.width} wide and ${FIGURE_BOX.height} high (x right, y down) shown with the answer.`
          : frames[0] === 'picture'
            ? "'picture': the points are pixels of the picture."
            : `'figure': the points are in a sketch box ${FIGURE_BOX.width} wide and ${FIGURE_BOX.height} high (x right, y down) shown with the answer.`,
    },
    points: {
      type: 'array',
      description:
        `Flat list x0, y0, x1, y1, ...: pen / highlighter the points along the stroke (at most ${SOLVE_LIMITS.pointsPerDrawing}); ` +
        'rect / ellipse two opposite corners; line / arrow the start, then the end; text / note the top-left corner.',
      items: { type: 'number', description: 'A coordinate.' },
    },
    text: str('The text of a text or note mark, inline maths between $…$; "" for every other kind.'),
    color,
    size: { type: 'string', enum: [...DRAWING_SIZES], description: 'Line width or text size.' },
  });
}

const figure = object('A figure drawn with LaTeX (TikZ, pgfplots, circuitikz) and compiled with pdflatex.', {
  title: str('Short title in plain text; "" for none.'),
  tikz: str(
    'The LaTeX: the body of a standalone document (for example one tikzpicture environment), or a complete document ' +
      'starting with \\documentclass{standalone} when other packages or TikZ libraries are needed.',
  ),
});

/**
 * The schema of one request. Fields the request does not offer are left out
 * altogether, so the model is never asked for them: `annotations` and the
 * 'picture' frame need `offer.annotate`, `figures` needs `offer.figures`, and
 * `drawings` is there when it has a frame to offer ('figure' needs `visuals`).
 */
export function buildSolveSchema(offer: SolveOffer, visuals = true) {
  const frames: DrawingFrame[] = [];
  if (offer.annotate) frames.push('picture');
  if (visuals) frames.push('figure');
  return object('The solution to the question highlighted on the whiteboard.', {
    problem: str('One line stating the question as you read it, e.g. "Solve $2x + 3 = 11$ for $x$".'),
    steps: { type: 'array', description: `The worked solution, one step per entry, in order (at most ${SOLVE_LIMITS.steps}); [] when nothing needs explaining.`, items: step },
    answer: str('The final answer, short, e.g. "$x = 4$" or "$v \\approx 14.0$ m/s"; "" when there is no single answer (for example a pure "graph this").'),
    ...(offer.annotate
      ? { annotations: { type: 'array', description: `Texts written beside parts of the picture (at most ${SOLVE_LIMITS.annotations}); [] for none.`, items: annotation } }
      : {}),
    ...(offer.annotate
      ? { edits: { type: 'array', description: `Changes to what is already on the board (at most ${SOLVE_LIMITS.edits}); [] unless the user asks for something on the board to be changed, moved or removed.`, items: edit } }
      : {}),
    ...(frames.length > 0
      ? { drawings: { type: 'array', description: `Marks drawn with the board's tools (at most ${SOLVE_LIMITS.drawings}); [] for none.`, items: drawingSchema(frames) } }
      : {}),
    graphs: { type: 'array', description: 'Graphs to draw (at most 4); [] when a graph would not help.', items: graph },
    diagrams: { type: 'array', description: 'Diagrams to draw (at most 3); [] when a diagram would not help.', items: diagram },
    ...(offer.figures
      ? { figures: { type: 'array', description: `LaTeX figures (at most ${SOLVE_LIMITS.figures}); [] when graphs or diagrams do the job.`, items: figure } }
      : {}),
  });
}

/** Everything offered: the largest schema a request can send (for tests and reference). */
export const SOLVE_RESULT_SCHEMA = buildSolveSchema({ annotate: true, figures: true });

type Json = Record<string, unknown>;

/** Entries looked at per array: bounds the work on a huge array of junk. */
const MAX_SCAN = 10_000;
/** Numbers are clamped to this magnitude so that later arithmetic on them (spans, scaling) cannot overflow. */
const MAX_MAGNITUDE = 1e100;

function isRecord(value: unknown): value is Json {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Own properties only: nothing is ever read off a prototype, polluted or not. */
function own(o: Json, key: string): unknown {
  return Object.hasOwn(o, key) ? o[key] : undefined;
}

/**
 * Newlines unified; control characters (C0 except '\n' and '\t', DEL, C1) and
 * unpaired surrogates (what a "\ud83d"-style escape leaves behind) removed.
 */
function cleanText(value: unknown): string {
  if (typeof value !== 'string') return '';
  return value
    .replace(/\r\n?|[\u2028\u2029]/g, '\n')
    .replace(/[\u0000-\u0008\u000B-\u001F\u007F-\u009F]/g, '')
    .replace(/\p{Cs}/gu, '');
}

function shape(s: string, max: number, multiline: boolean, cutAt: (s: string, max: number) => number): string {
  const shaped = (multiline ? s.replace(/\n{3,}/g, '\n\n') : s.replace(/[\n\t]+/g, ' ')).trim();
  if (shaped.length <= max) return shaped;
  // The cut may land inside a surrogate pair: drop the half that is left.
  return `${shaped.slice(0, cutAt(shaped, max - 1)).replace(/\p{Cs}$/u, '').trimEnd()}…`;
}

function text(value: unknown, max: number, multiline = false): string {
  return shape(cleanText(value), max, multiline, (_, at) => at);
}

/** Text with LaTeX in it: backslashes are kept (and restored), and a cut does not split a formula. */
function mathText(value: unknown, max: number, multiline = false): string {
  if (typeof value !== 'string') return '';
  // Bounded first: the repairs below are not for a megabyte of junk.
  const raw = value.length > 4 * max ? value.slice(0, 4 * max) : value;
  return shape(spaceBeforeMath(cleanText(restoreLatexEscapes(raw))), max, multiline, mathSafeCut);
}

/**
 * A curve expression. Never cut: a truncated expression could still compile
 * and plot the WRONG curve, so one over the limit counts as missing.
 */
function expression(value: unknown): string {
  const s = cleanText(value).replace(/[\n\t]+/g, ' ').trim();
  return s.length > SOLVE_LIMITS.exprChars ? '' : s;
}

function label(value: unknown): string {
  return text(value, SOLVE_LIMITS.labelChars);
}

function finite(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value === 0) return 0;
  return Math.max(-MAX_MAGNITUDE, Math.min(MAX_MAGNITUDE, value));
}

function oneOf<T extends string>(value: unknown, allowed: readonly T[]): T | null {
  if (typeof value !== 'string') return null;
  const wanted = value.trim().toLowerCase().replace(/[\s-]+/g, '_');
  return allowed.find((a) => a === wanted) ?? null;
}

const COLOR_NAMES = [...SOLVE_COLORS, 'grey'] as const;

function colorOf(value: unknown): SolveColor {
  const named = oneOf(value, COLOR_NAMES);
  return named === 'grey' ? 'gray' : (named ?? 'ink');
}

/** The first `max` entries that are objects and that `item` accepts. */
function list<T>(value: unknown, max: number, item: (entry: Json) => T | null): T[] {
  const out: T[] = [];
  if (!Array.isArray(value)) return out;
  const end = Math.min(value.length, MAX_SCAN);
  for (let i = 0; i < end && out.length < max; i++) {
    const entry: unknown = value[i];
    if (!isRecord(entry)) continue;
    const clean = item(entry);
    if (clean) out.push(clean);
  }
  return out;
}

function sanitizeCurve(o: Json): SolveCurve | null {
  const kind = oneOf(own(o, 'kind'), CURVE_KINDS);
  if (!kind) return null;
  const expr = expression(own(o, 'expr'));
  const expr2 = kind === 'parametric' ? expression(own(o, 'expr2')) : '';
  if (expr === '' || (kind === 'parametric' && expr2 === '')) return null;
  const hasParameter = kind === 'parametric' || kind === 'polar';
  return {
    kind,
    expr,
    expr2,
    tMin: hasParameter ? finite(own(o, 'tMin')) : 0,
    tMax: hasParameter ? finite(own(o, 'tMax')) : 0,
    label: label(own(o, 'label')),
    color: colorOf(own(o, 'color')),
    dashed: own(o, 'dashed') === true,
  };
}

function sanitizePoint(o: Json): SolvePoint {
  return { x: finite(own(o, 'x')), y: finite(own(o, 'y')), label: label(own(o, 'label')), color: colorOf(own(o, 'color')) };
}

/** Names a slider cannot have: the variables of the expressions. */
const VARIABLE_NAMES: ReadonlySet<string> = new Set(['x', 'y', 'z', 't', 'r', 'theta']);

/** True when expr.ts reads `name` as a variable of that name (not a constant or a function). */
function usableName(name: string): boolean {
  if (!/^[A-Za-z]{1,16}$/.test(name) || VARIABLE_NAMES.has(name.toLowerCase())) return false;
  try {
    return compileExpr(name, [name]).variables.has(name);
  } catch {
    return false;
  }
}

/** Half the slider range given to a parameter that came without one. */
const DEFAULT_PARAM_REACH = 5;

function sanitizeParams(value: unknown): SolveParam[] {
  const seen = new Set<string>();
  return list(value, SOLVE_LIMITS.paramsPerGraph, (o) => {
    const raw = own(o, 'name');
    const name = typeof raw === 'string' ? raw.trim() : '';
    // Names are case-insensitive in expressions.
    if (!usableName(name) || seen.has(name.toLowerCase())) return null;
    seen.add(name.toLowerCase());
    const start = finite(own(o, 'value'));
    let min = finite(own(o, 'min'));
    let max = finite(own(o, 'max'));
    if (!(max > min)) {
      min = start - DEFAULT_PARAM_REACH;
      max = start + DEFAULT_PARAM_REACH;
    }
    return { name, value: Math.min(max, Math.max(min, start)), min, max, step: Math.abs(finite(own(o, 'step'))) };
  });
}

function sanitizeGraph(o: Json): SolveGraph | null {
  const curves = list(own(o, 'curves'), SOLVE_LIMITS.curvesPerGraph, sanitizeCurve);
  const points = list(own(o, 'points'), SOLVE_LIMITS.pointsPerGraph, sanitizePoint);
  if (curves.length === 0 && points.length === 0) return null;
  return {
    title: label(own(o, 'title')),
    xMin: finite(own(o, 'xMin')),
    xMax: finite(own(o, 'xMax')),
    yMin: finite(own(o, 'yMin')),
    yMax: finite(own(o, 'yMax')),
    zMin: finite(own(o, 'zMin')),
    zMax: finite(own(o, 'zMax')),
    xLabel: label(own(o, 'xLabel')),
    yLabel: label(own(o, 'yLabel')),
    curves,
    points,
    params: sanitizeParams(own(o, 'params')),
  };
}

const BOX_KINDS: readonly DiagramItemKind[] = ['rect', 'ellipse', 'diamond'];
const POINT_KINDS: readonly DiagramItemKind[] = ['text', 'dot'];

function sanitizeItem(o: Json, width: number, height: number): DiagramItem | null {
  const kind = oneOf(own(o, 'kind'), DIAGRAM_ITEM_KINDS);
  if (!kind) return null;
  const inX = (v: unknown) => Math.max(0, Math.min(width, finite(v)));
  const inY = (v: unknown) => Math.max(0, Math.min(height, finite(v)));
  const atPoint = POINT_KINDS.includes(kind);
  const isBox = BOX_KINDS.includes(kind);
  const x1 = inX(own(o, 'x1'));
  const y1 = inY(own(o, 'y1'));
  const x2 = atPoint ? x1 : inX(own(o, 'x2'));
  const y2 = atPoint ? y1 : inY(own(o, 'y2'));
  const itemText = text(own(o, 'text'), SOLVE_LIMITS.labelChars, true);
  // Nothing to draw: a label without text, a box without area, a line without length.
  if (kind === 'text' && itemText === '') return null;
  if (isBox && (x1 === x2 || y1 === y2)) return null;
  if (!isBox && !atPoint && x1 === x2 && y1 === y2) return null;
  return {
    kind,
    x1,
    y1,
    x2,
    y2,
    text: itemText,
    color: colorOf(own(o, 'color')),
    dashed: own(o, 'dashed') === true,
    filled: isBox && own(o, 'filled') === true,
  };
}

function sanitizeDiagram(o: Json): SolveDiagram | null {
  const width = finite(own(o, 'width'));
  const height = finite(own(o, 'height'));
  if (!(width > 0) || !(height > 0)) return null;
  const items = list(own(o, 'items'), SOLVE_LIMITS.itemsPerDiagram, (item) => sanitizeItem(item, width, height));
  if (items.length === 0) return null;
  return { title: label(own(o, 'title')), width, height, items };
}

/** Markdown emphasis means nothing on the board (the prompt asks for none; some slips through). */
function noMarkdown(s: string): string {
  return s.replace(/\*\*([^*\n]+)\*\*/g, '$1');
}

/** "Step 2: Isolate x" -> "Isolate x": layout numbers the steps. */
function stepTitle(value: unknown): string {
  const title = noMarkdown(mathText(value, SOLVE_LIMITS.stepTitleChars));
  return title.replace(/^(?:step\s*)?\d+\s*[.):-]\s*/i, '').replace(/^step\s*\d+$/i, '').trim();
}

/** A step's display maths: escapes repaired, delimiters dropped, lines set in one environment (latex.ts displayMath). Over the limit it is left out, never cut. */
function stepMath(value: unknown): string {
  if (typeof value !== 'string') return '';
  if (value.length > 4 * SOLVE_LIMITS.stepMathChars) return '';
  const tex = displayMath(cleanText(restoreMathEscapes(value)).replace(/\t/g, ' '));
  return tex.length > SOLVE_LIMITS.stepMathChars ? '' : tex;
}

function sanitizeStep(o: Json): SolveStep | null {
  const step = {
    title: stepTitle(own(o, 'title')),
    text: noMarkdown(mathText(own(o, 'text'), SOLVE_LIMITS.stepTextChars, true)),
    math: stepMath(own(o, 'math')),
  };
  return step.title === '' && step.text === '' && step.math === '' ? null : step;
}

/** What a model following the old schema sent: one text block. */
const LEGACY_SOLUTION_CHARS = 12000;

function sanitizeSteps(value: Json): SolveStep[] {
  const steps = own(value, 'steps');
  if (Array.isArray(steps)) return list(steps, SOLVE_LIMITS.steps, sanitizeStep);
  const legacy = noMarkdown(mathText(own(value, 'solution'), LEGACY_SOLUTION_CHARS, true));
  return legacy === '' ? [] : [{ title: '', text: legacy, math: '' }];
}

/** Largest picture coordinate taken (pixels): far beyond any capture, so clamping to the picture happens later (vision.ts). */
const MAX_PIXEL = 100_000;

function pixel(value: unknown): number {
  return Math.max(0, Math.min(MAX_PIXEL, finite(value)));
}

/** The value of a 'result' annotation: it goes after an equal sign, so one it starts with is dropped ("= 7", "$= 7$"). */
function resultValue(s: string): string {
  return s.replace(/^(\$?)\s*=\s*/, '$1').trim();
}

function sanitizeAnnotation(o: Json): SolveAnnotation | null {
  let kind = oneOf(own(o, 'kind'), ANNOTATION_KINDS) ?? 'note';
  const written = noMarkdown(mathText(own(o, 'text'), SOLVE_LIMITS.annotationChars, true));
  // A note that only says "correct" is the verdict in words: it is drawn as the mark.
  if (kind === 'note' && /^(?:correct|right|✓|✔)[.!]?$/i.test(written)) kind = 'correct';
  else if (kind === 'note' && /^(?:incorrect|wrong|✗|✘)[.!]?$/i.test(written)) kind = 'incorrect';
  // "incorrect: should be $0$" is the verdict and its correction.
  else if (kind === 'note' && /^(?:incorrect|wrong)\s*[:;,–—-]\s*\S/i.test(written)) kind = 'incorrect';
  // A verdict is drawn as a mark: a 'correct' needs no words, and an 'incorrect' keeps only its correction.
  const said = kind === 'result' ? resultValue(written) : kind === 'correct' ? '' : kind === 'incorrect' ? written.replace(/^(?:incorrect|wrong)\b[\s:;,.–—-]*/i, '') : written;
  const body = said === '$$' ? '' : said;
  if ((kind === 'note' || kind === 'result') && body === '') return null;
  const x1 = pixel(own(o, 'left'));
  const x2 = pixel(own(o, 'right'));
  const y1 = pixel(own(o, 'top'));
  const y2 = pixel(own(o, 'bottom'));
  return {
    kind,
    text: body,
    color: colorOf(own(o, 'color')),
    left: Math.min(x1, x2),
    top: Math.min(y1, y2),
    right: Math.max(x1, x2),
    bottom: Math.max(y1, y2),
    side: oneOf(own(o, 'side'), ANNOTATION_SIDES) ?? 'right',
  };
}

/** Pairs of finite numbers (a pair with a bad half is dropped), evenly thinned to at most `max` points with the ends kept. */
function pointPairs(value: unknown, max: number): number[] {
  if (!Array.isArray(value)) return [];
  const pts: number[] = [];
  const end = Math.min(value.length - (value.length % 2), MAX_SCAN * 2);
  for (let i = 0; i < end; i += 2) {
    const x: unknown = value[i];
    const y: unknown = value[i + 1];
    if (typeof x === 'number' && typeof y === 'number' && Number.isFinite(x) && Number.isFinite(y)) pts.push(x, y);
  }
  const n = pts.length / 2;
  if (n <= max) return pts;
  const out: number[] = [];
  for (let k = 0; k < max; k++) {
    const i = Math.round((k * (n - 1)) / (max - 1));
    out.push(pts[2 * i], pts[2 * i + 1]);
  }
  return out;
}

function sanitizeDrawing(o: Json): SolveDrawing | null {
  const kind = oneOf(own(o, 'kind'), DRAWING_KINDS);
  if (!kind) return null;
  const frame = oneOf(own(o, 'frame'), DRAWING_FRAMES) ?? 'picture';
  const inFrame = (v: number, axis: 'x' | 'y'): number => {
    if (frame === 'picture') return Math.max(0, Math.min(MAX_PIXEL, v));
    const max = axis === 'x' ? FIGURE_BOX.width : FIGURE_BOX.height;
    return Math.max(0, Math.min(max, v));
  };
  const raw = pointPairs(own(o, 'points'), SOLVE_LIMITS.pointsPerDrawing);
  const points = raw.map((v, i) => inFrame(finite(v), i % 2 === 0 ? 'x' : 'y'));
  const n = points.length / 2;
  const hasText = kind === 'text' || kind === 'note';
  const body = hasText ? noMarkdown(mathText(own(o, 'text'), SOLVE_LIMITS.drawingTextChars, true)) : '';
  let kept: number[];
  if (kind === 'pen' || kind === 'highlighter') {
    if (n < 2) return null;
    kept = points;
    // A stroke whose points all coincide draws nothing worth a mark.
    if (kept.every((v, i) => v === kept[i % 2])) return null;
  } else if (hasText) {
    if (n < 1 || body === '') return null;
    kept = points.slice(0, 2);
  } else {
    if (n < 2) return null;
    kept = points.slice(0, 4);
    const [x1, y1, x2, y2] = kept;
    const box = kind === 'rect' || kind === 'ellipse';
    if (box ? x1 === x2 || y1 === y2 : x1 === x2 && y1 === y2) return null;
  }
  return {
    kind,
    frame,
    points: kept,
    text: body,
    color: colorOf(own(o, 'color')),
    size: oneOf(own(o, 'size'), DRAWING_SIZES) ?? 'medium',
  };
}

/**
 * The LaTeX of a figure: never cut (half a picture does not compile), so one
 * over the limit counts as missing. Escapes a JSON string ate are restored
 * where they can only be meant (\fill, \begin, \node, \newcommand).
 */
function figureSource(value: unknown): string {
  if (typeof value !== 'string' || value.length > SOLVE_LIMITS.figureSourceChars) return '';
  const repaired = value
    .replace(/\f(?=[A-Za-z])/g, '\\f')
    .replace(/[\b](?=[A-Za-z])/g, '\\b')
    .replace(/\n(?=(?:ode|ewcommand|ewline)(?![a-z]))/g, '\n\\n');
  return cleanText(repaired).trim();
}

function sanitizeFigure(o: Json): SolveFigure | null {
  const tikz = figureSource(own(o, 'tikz'));
  return tikz === '' ? null : { title: text(own(o, 'title'), SOLVE_LIMITS.figureTitleChars), tikz };
}

/** A distance in picture pixels that may point either way. */
function offset(value: unknown): number {
  const n = typeof value === 'number' ? value : typeof value === 'string' && value.trim() !== '' ? Number(value) : 0;
  return Number.isFinite(n) ? Math.max(-MAX_PIXEL, Math.min(MAX_PIXEL, n)) : 0;
}

/**
 * One edit: an unknown action drops it; a handle is kept as written (edits.ts
 * decides whether it names anything); the box is put in order; "keep" (or
 * anything that is not a colour) keeps the colour. An update that changes
 * nothing, and an edit with neither a handle nor a box, is dropped.
 */
function sanitizeEdit(o: Json): SolveEdit | null {
  const action = oneOf(own(o, 'action'), EDIT_ACTIONS);
  if (!action) return null;
  const named = own(o, 'element');
  const element = typeof named === 'string' && /^[A-Za-z]\w{0,15}$/.test(named.trim()) ? named.trim() : '';
  const x1 = pixel(own(o, 'left'));
  const x2 = pixel(own(o, 'right'));
  const y1 = pixel(own(o, 'top'));
  const y2 = pixel(own(o, 'bottom'));
  const box = { left: Math.min(x1, x2), top: Math.min(y1, y2), right: Math.max(x1, x2), bottom: Math.max(y1, y2) };
  if (element === '' && !(box.right > box.left && box.bottom > box.top)) return null;
  if (action === 'delete') return { action, element, ...box, text: '', color: 'keep', dx: 0, dy: 0 };
  const text = mathText(own(o, 'text'), SOLVE_LIMITS.editTextChars, true);
  const color = oneOf(own(o, 'color'), SOLVE_COLORS) ?? 'keep';
  const dx = offset(own(o, 'dx'));
  const dy = offset(own(o, 'dy'));
  if (text === '' && color === 'keep' && dx === 0 && dy === 0) return null;
  return { action, element, ...box, text, color, dx, dy };
}

function emptyResult(): SolveResult {
  return { problem: '', steps: [], answer: '', annotations: [], drawings: [], graphs: [], diagrams: [], figures: [], edits: [] };
}

/**
 * Coerce untrusted JSON (the model's parsed output) into a SolveResult: a
 * fresh object holding only known fields with known types. Never throws; for
 * anything that is not an object returns the empty result. Only OWN
 * properties of the input are read.
 *  - strings: non-strings become ''; control characters other than '\n' and
 *    '\t' are removed (unpaired surrogates too), '\r\n' / '\r' become '\n';
 *    trimmed; cut to the SOLVE_LIMITS length for that field, the cut marked
 *    with a final '…' (problem / answer / label / title / axis names are
 *    single-line: '\n' and '\t' become ' '; step text, annotation and drawing
 *    text and the text of a diagram item keep their lines, with runs of blank
 *    lines collapsed to one).
 *  - expressions (expr / expr2): single-line like the above, but one longer
 *    than SOLVE_LIMITS.exprChars counts as EMPTY instead of being cut (a cut
 *    expression could plot the wrong curve).
 *  - problem / answer / step title and text / annotation and drawing text may
 *    hold LaTeX: escapes eaten by the JSON are restored and a cut does not fall
 *    inside a formula (latex.ts). **bold** markers are dropped.
 *  - steps: a title loses a leading "Step 2:" (the board numbers the steps); the
 *    display maths is one line of LaTeX without delimiters (latex.ts displayMath),
 *    left out when over its limit; a step with nothing in it is dropped. A
 *    `solution` string (the old schema) becomes one step.
 *  - annotations: an empty text drops it; the box is put in order (left <= right,
 *    top <= bottom) and clamped to [0, 1e5] px; an unknown side is 'right', an
 *    unknown kind 'note'; a 'result' loses a leading equal sign. The verdicts
 *    need no text: a 'correct' never has any, an 'incorrect' keeps its
 *    correction without a leading "incorrect:".
 *  - a word written right against an inline formula ("be$0$") gets its space
 *    (latex.ts spaceBeforeMath).
 *  - drawings: an unknown kind drops it, an unknown frame is 'picture', an unknown
 *    size 'medium'; points are pairs of finite numbers (a pair with a bad half is
 *    dropped), thinned evenly to SOLVE_LIMITS.pointsPerDrawing, clamped into the
 *    frame ('figure': FIGURE_BOX; 'picture': [0, 1e5] px, the picture's own size
 *    is applied later); strokes need 2 points that are not all the same, shapes and lines
 *    their first 2 (a box without area or a line without length is dropped), text
 *    and notes their first point and some text; text is '' for the other kinds.
 *  - figures: the LaTeX is kept whole (over SOLVE_LIMITS.figureSourceChars, or
 *    empty, drops the figure).
 *  - params: letters only, not a variable / constant / function name, no
 *    duplicates; a range without max > min is widened around the value, which
 *    is kept inside it.
 *  - numbers: non-finite or non-number becomes 0; clamped to +-1e100.
 *  - enums (kind, color, side, frame, size): compared case-insensitively (surrounding space
 *    ignored, '-' / ' ' read as '_', "grey" as 'gray'); an unknown colour
 *    becomes 'ink'; a curve or diagram item with an unknown kind is dropped.
 *  - booleans: only `true` is true.
 *  - arrays: non-arrays become []; entries that are not objects are dropped;
 *    the first SOLVE_LIMITS-count entries that survive are kept.
 *  - curves with an empty expr are dropped ('parametric' also needs expr2);
 *    expr2 and tMin / tMax are reset ('' / 0) for the kinds that do not use
 *    them; graphs with neither curves nor points are dropped.
 *  - diagram items are clamped into [0, width] x [0, height]; 'text' / 'dot'
 *    get (x2, y2) = (x1, y1); `filled` is false except on rect / ellipse /
 *    diamond; items with nothing to draw (a 'text' without text, a box
 *    without area, a line without length) are dropped.
 *  - diagrams with no items or a non-positive / non-finite width or height
 *    are dropped.
 */
export function sanitizeSolveResult(value: unknown): SolveResult {
  if (!isRecord(value)) return emptyResult();
  try {
    return {
      problem: mathText(own(value, 'problem'), SOLVE_LIMITS.problemChars),
      steps: sanitizeSteps(value),
      answer: noMarkdown(mathText(own(value, 'answer'), SOLVE_LIMITS.answerChars)),
      annotations: list(own(value, 'annotations'), SOLVE_LIMITS.annotations, sanitizeAnnotation),
      drawings: list(own(value, 'drawings'), SOLVE_LIMITS.drawings, sanitizeDrawing),
      graphs: list(own(value, 'graphs'), SOLVE_LIMITS.graphs, sanitizeGraph),
      diagrams: list(own(value, 'diagrams'), SOLVE_LIMITS.diagrams, sanitizeDiagram),
      figures: list(own(value, 'figures'), SOLVE_LIMITS.figures, sanitizeFigure),
      edits: list(own(value, 'edits'), SOLVE_LIMITS.edits, sanitizeEdit),
    };
  } catch {
    // Only reachable with exotic input (a throwing getter or proxy), never with JSON.parse output.
    return emptyResult();
  }
}

export const EMPTY_SOLVE_RESULT: SolveResult = emptyResult();

/** True when there is nothing to put on the board and nothing to change on it (whatever the restated problem says). */
export function isEmptyResult(result: SolveResult): boolean {
  return (
    result.answer === '' &&
    result.steps.length === 0 &&
    result.annotations.length === 0 &&
    result.edits.length === 0 &&
    result.drawings.length === 0 &&
    result.graphs.length === 0 &&
    result.diagrams.length === 0 &&
    result.figures.length === 0
  );
}
