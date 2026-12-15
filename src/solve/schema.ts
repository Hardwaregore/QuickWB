/**
 * The JSON schema the model's answer must follow (Claude structured outputs,
 * `output_config.format`) and the sanitizer that turns whatever came back into
 * a trusted SolveResult. Pure; no DOM. Owner: solve-api agent.
 *
 * SCHEMA RULES (structured outputs support a subset of JSON Schema; breaking
 * one makes EVERY request fail with a 400, and it cannot be tested offline):
 *  - every object has `additionalProperties: false` and lists ALL its
 *    properties in `required` (no optional parameters),
 *  - only object / array / string / number / boolean and string `enum`,
 *  - no anyOf / oneOf / type arrays / null, no $ref, no recursion,
 *  - no minimum / maximum / minLength / maxLength / minItems / maxItems / pattern / format.
 * Limits therefore live in the descriptions and are ENFORCED by
 * sanitizeSolveResult. Do not name a property after the model's reasoning
 * ("reasoning", "thinking", "steps_of_thought"): that can trigger a refusal.
 */
import { compileExpr } from './expr';
import { mathSafeCut, restoreLatexEscapes } from './latex';
import {
  CURVE_KINDS,
  DIAGRAM_ITEM_KINDS,
  SOLVE_COLORS,
  SOLVE_LIMITS,
  type DiagramItem,
  type DiagramItemKind,
  type SolveColor,
  type SolveCurve,
  type SolveDiagram,
  type SolveGraph,
  type SolveParam,
  type SolvePoint,
  type SolveResult,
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

/** Passed as `output_config.format.schema`. */
export const SOLVE_RESULT_SCHEMA = object('The solution to the question highlighted on the whiteboard.', {
  problem: str('One line stating the question as you read it, e.g. "Solve $2x + 3 = 11$ for $x$".'),
  answer: str('The final answer, short, e.g. "$x = 4$" or "$v \\approx 14.0$ m/s"; "" when there is no single answer (for example a pure "graph this").'),
  solution: str(
    'The worked solution, written for the person at the board: one short step per line, lines separated by "\\n". ' +
      'Maths in LaTeX between $…$ or $$…$$, no Markdown. "" when nothing needs explaining.',
  ),
  graphs: { type: 'array', description: 'Graphs to draw (at most 4); [] when a graph would not help.', items: graph },
  diagrams: { type: 'array', description: 'Diagrams to draw (at most 3); [] when a diagram would not help.', items: diagram },
});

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
  return shape(cleanText(restoreLatexEscapes(raw)), max, multiline, mathSafeCut);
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

function emptyResult(): SolveResult {
  return { problem: '', answer: '', solution: '', graphs: [], diagrams: [] };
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
 *    single-line: '\n' and '\t' become ' '; the solution and the text of a
 *    diagram item keep their lines, with runs of blank lines collapsed to one).
 *  - expressions (expr / expr2): single-line like the above, but one longer
 *    than SOLVE_LIMITS.exprChars counts as EMPTY instead of being cut (a cut
 *    expression could plot the wrong curve).
 *  - problem / answer / solution may hold LaTeX: escapes eaten by the JSON are
 *    restored and a cut does not fall inside a formula (latex.ts).
 *  - params: letters only, not a variable / constant / function name, no
 *    duplicates; a range without max > min is widened around the value, which
 *    is kept inside it.
 *  - numbers: non-finite or non-number becomes 0; clamped to +-1e100.
 *  - enums (kind, color): compared case-insensitively (surrounding space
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
      answer: mathText(own(value, 'answer'), SOLVE_LIMITS.answerChars),
      solution: mathText(own(value, 'solution'), SOLVE_LIMITS.solutionChars, true),
      graphs: list(own(value, 'graphs'), SOLVE_LIMITS.graphs, sanitizeGraph),
      diagrams: list(own(value, 'diagrams'), SOLVE_LIMITS.diagrams, sanitizeDiagram),
    };
  } catch {
    // Only reachable with exotic input (a throwing getter or proxy), never with JSON.parse output.
    return emptyResult();
  }
}

export const EMPTY_SOLVE_RESULT: SolveResult = { problem: '', answer: '', solution: '', graphs: [], diagrams: [] };

/** True when there is nothing to put on the board (no answer, no solution, no graphs, no diagrams). */
export function isEmptyResult(result: SolveResult): boolean {
  return result.answer === '' && result.solution === '' && result.graphs.length === 0 && result.diagrams.length === 0;
}
