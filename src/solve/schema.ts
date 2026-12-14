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
import { CURVE_KINDS, DIAGRAM_ITEM_KINDS, SOLVE_COLORS, type SolveResult } from './types';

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
      "'implicit' an equation in x and y such as \"x^2 + y^2 = 25\".",
  },
  expr: str('The expression, in the expression syntax given in the instructions, e.g. "x^2 - 4x + 3".'),
  expr2: str("y(t) for a 'parametric' curve; \"\" for every other kind."),
  tMin: num("Start of the parameter range for 'parametric' / 'polar'; 0 otherwise."),
  tMax: num("End of the parameter range for 'parametric' / 'polar'; 0 otherwise."),
  label: str('Legend text such as "y = x² − 4x + 3"; "" for none.'),
  color,
  dashed: bool('Draw dashed (asymptotes, reference lines).'),
});

const point = object('A marked point on a graph (root, vertex, intercept, intersection).', {
  x: num('x coordinate in graph units.'),
  y: num('y coordinate in graph units.'),
  label: str('Short label such as "(1, 0)" or "vertex (2, −1)"; "" for an unlabelled dot.'),
  color,
});

const graph = object('A 2D graph on x / y axes.', {
  title: str('Short title; "" for none.'),
  xMin: num('Left edge of the view window.'),
  xMax: num('Right edge of the view window; must be greater than xMin.'),
  yMin: num('Bottom edge of the view window. Set yMin = yMax = 0 to fit the y range to the curves automatically.'),
  yMax: num('Top edge of the view window.'),
  xLabel: str('Name of the horizontal axis, usually "x" (or e.g. "t (s)").'),
  yLabel: str('Name of the vertical axis, usually "y" (or e.g. "v (m/s)").'),
  curves: { type: 'array', description: 'The curves to plot (at most 8).', items: curve },
  points: { type: 'array', description: 'Points worth marking (at most 24); [] for none.', items: point },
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
  text: str('Label; "" for none.'),
  color,
  dashed: bool('Draw the outline / line dashed.'),
  filled: bool('rect / ellipse / diamond only: fill with a light tint of the colour; false otherwise.'),
});

const diagram = object('A simple labelled diagram built from shapes, lines, arrows and text (free-body diagram, circuit sketch, geometry figure, number line ...).', {
  title: str('Short title; "" for none.'),
  width: num('Width of the diagram coordinate space, e.g. 100.'),
  height: num('Height of the diagram coordinate space, e.g. 70.'),
  items: { type: 'array', description: 'The primitives, drawn in order (at most 80).', items: diagramItem },
});

/** Passed as `output_config.format.schema`. */
export const SOLVE_RESULT_SCHEMA = object('The solution to the question highlighted on the whiteboard.', {
  problem: str('One line stating the question as you read it from the board, e.g. "Solve 2x + 3 = 11 for x".'),
  answer: str('The final answer, short, e.g. "x = 4" or "v ≈ 14.0 m/s"; "" when there is no single answer (for example a pure "graph this").'),
  solution: str(
    'The worked solution, written for the person at the board: plain text, one short step per line, lines separated by "\\n". ' +
      'Unicode maths (x², √, ·, ÷, ≈, ≤, π, θ, →, ⇒), no LaTeX and no Markdown. "" when nothing needs explaining.',
  ),
  graphs: { type: 'array', description: 'Graphs to draw (at most 4); [] when a graph would not help.', items: graph },
  diagrams: { type: 'array', description: 'Diagrams to draw (at most 3); [] when a diagram would not help.', items: diagram },
});

/**
 * Coerce untrusted JSON (the model's parsed output) into a SolveResult.
 * Never throws; for anything that is not an object returns the empty result.
 *  - strings: non-strings become ''; control characters other than '\n' and
 *    '\t' are removed, '\r\n' / '\r' become '\n'; trimmed; cut to the
 *    SOLVE_LIMITS length for that field (problem / answer / label / title /
 *    axis names are single-line: '\n' becomes ' ').
 *  - numbers: non-finite or non-number becomes 0.
 *  - enums (kind, color): compared case-insensitively; an unknown colour
 *    becomes 'ink'; a curve or diagram item with an unknown kind is dropped.
 *  - booleans: only `true` is true.
 *  - arrays: non-arrays become []; cut to the SOLVE_LIMITS counts; entries that
 *    are not objects are dropped.
 *  - curves with an empty expr are dropped ('parametric' also needs expr2);
 *    graphs with neither curves nor points are dropped.
 *  - diagrams with no items or a non-positive / non-finite width or height
 *    are dropped.
 */
export function sanitizeSolveResult(value: unknown): SolveResult {
  throw new Error(`not implemented: sanitizeSolveResult(${typeof value})`);
}

export const EMPTY_SOLVE_RESULT: SolveResult = { problem: '', answer: '', solution: '', graphs: [], diagrams: [] };

/** True when there is nothing to put on the board (no answer, no solution, no graphs, no diagrams). */
export function isEmptyResult(result: SolveResult): boolean {
  return result.answer === '' && result.solution === '' && result.graphs.length === 0 && result.diagrams.length === 0;
}
