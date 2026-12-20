import { describe, expect, it } from 'vitest';
import { FILL_COLORS, LINE_HEIGHT, STROKE_COLORS } from '../src/core/constants';
import { contentBounds, createShape, DEFAULT_GRAPH_PITCH, DEFAULT_GRAPH_YAW, lineEnds, renderBounds } from '../src/core/elements';
import { rectContainsRect, rectsIntersect, unionRects } from '../src/core/geometry';
import { sanitizeElements } from '../src/core/serialize';
import { layoutText } from '../src/core/text';
import type { GraphElement, LineElement, Point, Rect, ShapeElement, TextElement, WBElement } from '../src/core/types';
import {
  buildSolveBlock,
  chooseOrigin,
  questionBounds,
  COLUMN_PX,
  DIAGRAM_MAX_H_PX,
  DIAGRAM_MAX_W_PX,
  GRAPH_3D_H_PX,
  GRAPH_H_PX,
  GRAPH_W_PX,
  layoutNote,
  layoutSolveResult,
  layoutSolveResultInView,
  ANSWER_PAD_PX,
  REGION_GAP_PX,
  SECTION_GAP_PX,
  STEP_GAP_PX,
  STEP_GUTTER_PX,
  STEP_INNER_GAP_PX,
  solveFillColor,
  solveStrokeColor,
} from '../src/solve/layout';
import { SOLVE_COLORS } from '../src/solve/types';
import type {
  CurveKind,
  DiagramItem,
  DiagramItemKind,
  SolveCurve,
  SolveDiagram,
  SolveGraph,
  SolvePoint,
  SolveResult,
  SolveStep,
} from '../src/solve/types';
import { STYLE } from './helpers';

const GRAY = '#868e96';
const RED = '#e03131';
const GREEN = '#2f9e44';
const BLUE = '#1971c2';
const ZOOMS = [1, 1e-9, 1e9];
const ORIGIN: Point = { x: 0, y: 0 };

function result(extra: Partial<SolveResult> = {}): SolveResult {
  return { problem: '', steps: [], answer: '', annotations: [], drawings: [], graphs: [], diagrams: [], figures: [], edits: [], ...extra };
}
function curve(kind: CurveKind, expr: string, extra: Partial<SolveCurve> = {}): SolveCurve {
  return { kind, expr, expr2: '', tMin: 0, tMax: 0, label: '', color: 'blue', dashed: false, ...extra };
}
function mark(x: number, y: number, label = '', color: SolvePoint['color'] = 'red'): SolvePoint {
  return { x, y, label, color };
}
/** A graph of the window [-5, 5] x [-5, 5]: 42 px per unit across, 30 px per unit up. */
function graph(extra: Partial<SolveGraph> = {}): SolveGraph {
  return { title: '', xMin: -5, xMax: 5, yMin: -5, yMax: 5, xLabel: '', yLabel: '', curves: [], points: [], ...extra };
}
function item(kind: DiagramItemKind, x1: number, y1: number, x2: number, y2: number, extra: Partial<DiagramItem> = {}): DiagramItem {
  return { kind, x1, y1, x2, y2, text: '', color: 'ink', dashed: false, filled: false, ...extra };
}
/** A 10 x 5 diagram: 42 px per unit. */
function diagram(items: DiagramItem[], extra: Partial<SolveDiagram> = {}): SolveDiagram {
  return { title: '', width: 10, height: 5, items, ...extra };
}

/** The block at the origin and zoom 1, where world units are screen px. */
const build = (r: SolveResult) => buildSolveBlock(r, ORIGIN, 1);

const texts = (els: readonly WBElement[]): TextElement[] => els.filter((e): e is TextElement => e.type === 'text');
const lines = (els: readonly WBElement[]): LineElement[] => els.filter((e): e is LineElement => e.type === 'line');
const graphs = (els: readonly WBElement[]): GraphElement[] => els.filter((e): e is GraphElement => e.type === 'graph');
const shapes = (els: readonly WBElement[]): ShapeElement[] =>
  els.filter((e): e is ShapeElement => e.type === 'rect' || e.type === 'ellipse' || e.type === 'diamond');
const textOf = (els: readonly WBElement[], text: string): TextElement => must(texts(els).find((t) => t.text === text));

function must<T>(value: T | undefined | null): T {
  if (value === undefined || value === null) throw new Error('expected a value');
  return value;
}
const boxOf = (el: WBElement): Rect => ({ x: el.x, y: el.y, w: el.w, h: el.h });
const centre = (el: WBElement): Point => ({ x: el.x + el.w / 2, y: el.y + el.h / 2 });
/** Overlap by more than a shared edge. */
const overlap = (a: Rect, b: Rect): boolean => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;

const dots = (els: readonly WBElement[]): ShapeElement[] => shapes(els).filter((s) => s.type === 'ellipse' && s.w === 6 && s.h === 6);

describe('colours', () => {
  it('maps every solve colour onto the board palette', () => {
    for (const c of SOLVE_COLORS) {
      expect(STROKE_COLORS).toContain(solveStrokeColor(c));
      expect(FILL_COLORS).toContain(solveFillColor(c));
      expect(solveFillColor(c)).not.toBe('transparent');
    }
    expect(solveStrokeColor('ink')).toBe('ink');
    expect(solveStrokeColor('red')).toBe(RED);
    // Not a colour the schema allows: still a valid board colour.
    expect(solveStrokeColor('teal' as never)).toBe('ink');
    expect(solveStrokeColor('constructor' as never)).toBe('ink');
  });
});

describe('text sections', () => {
  const step = (title: string, text = '', math = ''): SolveStep => ({ title, text, math });

  it('stacks problem, numbered steps and the boxed answer, with the section gap between them', () => {
    const { elements, skipped } = build(
      result({
        problem: 'Solve 2x + 3 = 11 for x',
        steps: [step('Subtract 3', 'Take 3 from both sides.', '2x = 8'), step('Halve', '', 'x = 4')],
        answer: 'x = 4',
      }),
    );
    expect(skipped).toEqual([]);
    const [problem, one, title1, text1, math1, two, title2, math2, answer] = texts(elements);
    expect(problem.text).toBe('Solve 2x + 3 = 11 for x');
    expect(problem.style).toMatchObject({ stroke: GRAY, fontSize: 13, fill: 'transparent', fontFamily: 'sans', textAlign: 'left' });
    expect([one.text, two.text]).toEqual(['1.', '2.']);
    expect([title1.text, text1.text, math1.text, title2.text, math2.text]).toEqual(['Subtract 3', 'Take 3 from both sides.', '$$2x = 8$$', 'Halve', '$$x = 4$$']);
    expect(title1.style).toMatchObject({ stroke: BLUE, fontSize: 16 });
    expect(one.style).toMatchObject({ stroke: BLUE, fontSize: 16 });
    expect(text1.style).toMatchObject({ stroke: 'ink', fontSize: 15 });
    expect(math1.style).toMatchObject({ stroke: 'ink', fontSize: 16 });
    expect(answer.text).toBe('Answer: x = 4');
    expect(answer.style).toMatchObject({ stroke: GREEN, fontSize: 20, fill: 'transparent', fontFamily: 'sans', textAlign: 'left' });

    // Numbers in the gutter on the first line of their step, everything else of the step indented.
    expect(one.x).toBe(problem.x);
    expect(one.y).toBe(title1.y);
    for (const el of [title1, text1, math1, title2, math2]) expect(el.x).toBe(problem.x + STEP_GUTTER_PX);
    // In reading order, without overlaps, a step apart from the next.
    const order = [problem, title1, text1, math1, title2, math2, answer];
    for (let i = 1; i < order.length; i++) expect(order[i].y).toBeGreaterThan(order[i - 1].y + order[i - 1].h - 1e-9);
    expect(title1.y - (problem.y + problem.h)).toBeGreaterThan(SECTION_GAP_PX - 1);
    expect(text1.y - (title1.y + title1.h)).toBeCloseTo(STEP_INNER_GAP_PX, 9);
    expect(title2.y - (math1.y + math1.h)).toBeCloseTo(STEP_GAP_PX, 9);
  });

  it('boxes the answer: a light green rect around its text, the two grouped, after the steps', () => {
    const { elements } = build(result({ steps: [step('', 'Because.')], answer: 'x = 4' }));
    const box = must(shapes(elements).find((e) => e.type === 'rect'));
    const answer = textOf(elements, 'Answer: x = 4');
    expect(box.style).toMatchObject({ stroke: GREEN, fill: '#ebfbee', strokeWidth: 1.5 });
    expect(answer.x - box.x).toBeCloseTo(ANSWER_PAD_PX, 9);
    expect(answer.y - box.y).toBeCloseTo(ANSWER_PAD_PX, 9);
    expect(box.x + box.w - (answer.x + answer.w)).toBeCloseTo(ANSWER_PAD_PX, 9);
    expect(box.group).toBeDefined();
    expect(answer.group).toBe(box.group);
    // The box is under its text, and below the steps.
    expect(elements.indexOf(box)).toBeLessThan(elements.indexOf(answer));
    expect(box.y).toBeGreaterThan(textOf(elements, 'Because.').y);
  });

  it('does not number or indent a single step', () => {
    const { elements } = build(result({ steps: [step('Why', 'Because.')] }));
    expect(texts(elements).map((t) => t.text)).toEqual(['Why', 'Because.']);
    const [title, text] = texts(elements);
    expect(text.x).toBe(title.x);
    expect(title.x).toBeLessThan(STEP_GUTTER_PX / 2);
  });

  it('prefixes the answer unless it already starts with the word', () => {
    const answerOf = (answer: string): string => texts(build(result({ answer })).elements)[0].text;
    expect(answerOf('x = 4')).toBe('Answer: x = 4');
    expect(answerOf('Answer: x = 4')).toBe('Answer: x = 4');
    expect(answerOf('ANSWER - 12 m/s')).toBe('ANSWER - 12 m/s');
    expect(answerOf('  answer: 7  ')).toBe('answer: 7');
    // Another word that merely begins the same way.
    expect(answerOf('Answers vary')).toBe('Answer: Answers vary');
  });

  it('skips empty parts', () => {
    const written = (r: SolveResult): string[] => texts(build(r).elements).map((t) => t.text);
    expect(written(result({ answer: '42' }))).toEqual(['Answer: 42']);
    expect(written(result({ problem: 'Why?', steps: [step('', 'Because.')] }))).toEqual(['Why?', 'Because.']);
    expect(written(result({ steps: [step(' ', '', ''), step('Only', '', '')] }))).toEqual(['2.', 'Only']);
    expect(build(result({ problem: '  \n ', answer: '\t', steps: [step(' ', ' ', ' ')] })).elements).toEqual([]);
  });

  it('wraps to the column and keeps the line breaks of the source', () => {
    const long = Array.from({ length: 40 }, (_, i) => `word${i}`).join(' ');
    const { elements } = build(result({ problem: long, answer: long, steps: [step('', `Short\r\n${long}\n\nx = 4`), step('Next')] }));
    for (const el of texts(elements)) {
      expect(el.x + el.w).toBeLessThanOrEqual(COLUMN_PX);
      for (const line of el.text.split('\n')) expect(layoutText(line, el.style, null).width).toBeLessThanOrEqual(COLUMN_PX);
    }
    const problem = texts(elements)[0];
    expect(problem.text.replace(/\n/g, ' ')).toBe(long);
    expect(must(texts(elements).find((t) => t.text.startsWith('Answer'))).text.replace(/\n/g, ' ')).toBe(`Answer: ${long}`);
    const body = must(texts(elements).find((t) => t.text.startsWith('Short')));
    expect(body.x + body.w).toBeLessThanOrEqual(COLUMN_PX);
    const rows = body.text.split('\n');
    expect(rows[0]).toBe('Short');
    expect(rows.slice(-2)).toEqual(['', 'x = 4']);
    expect(rows.slice(1, -2).join(' ')).toBe(long);
  });

  it('never wraps inside a formula, and keeps the answer’s formula on the line of its prefix', () => {
    const formula = '$a^{2} + b^{2} = c^{2}$';
    const long = Array.from({ length: 12 }, (_, i) => `step ${i} gives ${formula},`).join(' ');
    const { elements } = build(result({ answer: '$$x = 4$$', steps: [step('', long)] }));
    const body = texts(elements)[0];
    expect(textOf(elements, 'Answer: $x = 4$')).toBeDefined();
    const rows = body.text.split('\n');
    expect(rows.length).toBeGreaterThan(2);
    for (const row of rows) expect((row.match(/\$/g) ?? []).length % 2).toBe(0);
    expect(rows.join(' ')).toBe(long);
  });

  it('sets aligned maths as one display formula', () => {
    const math = '\\begin{aligned}2x + 3 &= 11 \\\\ 2x &= 8\\end{aligned}';
    const { elements } = build(result({ steps: [step('', '', math)] }));
    expect(texts(elements).map((t) => t.text)).toEqual([`$$${math}$$`]);
  });

  it('gives no elements and a zero-size bounds at the origin for an empty result', () => {
    expect(buildSolveBlock(result(), { x: 5, y: -3 }, 2)).toEqual({ elements: [], bounds: { x: 5, y: -3, w: 0, h: 0 }, skipped: [] });
  });
});

describe('graph', () => {
  const only = (g: SolveGraph, zoom = 1): { el: GraphElement; skipped: string[] } => {
    const block = buildSolveBlock(result({ graphs: [g] }), ORIGIN, zoom);
    expect(block.elements).toHaveLength(1);
    return { el: graphs(block.elements)[0], skipped: block.skipped };
  };

  it('becomes one interactive graph element with the model’s curves and points', () => {
    const { el, skipped } = only(
      graph({
        title: 'Curves',
        xLabel: 't (s)',
        curves: [curve('function', 'x^2 - 4', { label: 'y = x² − 4' }), curve('implicit', 'x^2 + y^2 = 9', { color: 'green', dashed: true })],
        points: [mark(2, 0, '(2, 0)')],
      }),
    );
    expect(skipped).toEqual([]);
    expect(el).toMatchObject({ w: GRAPH_W_PX, h: GRAPH_H_PX, title: 'Curves', xLabel: 't (s)', yLabel: 'y', params: [] });
    expect(el.style).toMatchObject({ stroke: 'ink', fill: 'transparent', fontSize: 13 });
    expect(el.curves).toEqual([
      { kind: 'function', expr: 'x^2 - 4', expr2: '', tMin: 0, tMax: 0, color: BLUE, dashed: false, label: 'y = x² − 4' },
      { kind: 'implicit', expr: 'x^2 + y^2 = 9', expr2: '', tMin: 0, tMax: 0, color: GREEN, dashed: true, label: '' },
    ]);
    expect(el.points).toEqual([{ x: 2, y: 0, label: '(2, 0)', color: RED }]);
    expect(el.window).toEqual({ xMin: -5, xMax: 5, yMin: -5, yMax: 5, zMin: 0, zMax: 0 });
    expect([el.yaw, el.pitch]).toEqual([DEFAULT_GRAPH_YAW, DEFAULT_GRAPH_PITCH]);
  });

  it('leaves the height to be fitted and repairs an unusable x range', () => {
    const { el } = only(graph({ xMin: 3, xMax: 3, yMin: 0, yMax: 0, curves: [curve('function', 'x')] }));
    expect(el.window.xMin).toBeLessThan(el.window.xMax);
    expect([el.window.yMin, el.window.yMax]).toEqual([0, 0]);
  });

  it('accepts every kind of 2D curve', () => {
    const curves = [
      curve('function', 'y = x'),
      curve('function_of_y', 'y^2'),
      curve('parametric', 'cos(t)', { expr2: 'sin(t)', tMax: 6 }),
      curve('polar', '1 + cos(t)', { tMax: 6 }),
      curve('implicit', 'x^2 - y^2 = 1'),
      // Mislabelled, but the sampler reads it as the equation it is.
      curve('function', 'x^2 + y^2 = 4'),
    ];
    const { el, skipped } = only(graph({ curves }));
    expect(skipped).toEqual([]);
    expect(el.curves).toHaveLength(curves.length);
  });

  it('draws surfaces in a 3D graph, over a square domain unless told otherwise', () => {
    const curves = [curve('surface', 'x^2 + y^2'), curve('surface', 'z = sin(x)*cos(y)')];
    const { el, skipped } = only(graph({ xMin: -3, xMax: 3, yMin: 0, yMax: 0, curves, points: [mark(1, 1, 'P')] }));
    expect(skipped).toEqual([]);
    expect(el).toMatchObject({ w: GRAPH_W_PX, h: GRAPH_3D_H_PX, points: [] });
    expect(el.curves.map((c) => c.kind)).toEqual(['surface', 'surface']);
    expect(el.window).toEqual({ xMin: -3, xMax: 3, yMin: -3, yMax: 3, zMin: 0, zMax: 0 });
    const given = only(graph({ curves: [curve('surface', 'x*y')], zMin: -2, zMax: 8 })).el;
    expect([given.window.zMin, given.window.zMax]).toEqual([-2, 8]);
  });

  it('keeps the sliders that are used and refuses letters nobody declared', () => {
    const slider = (name: string) => ({ name, value: 2, min: -4, max: 4, step: 0.5 });
    const curves = [curve('function', 'a*x^2 + b'), curve('function', 'k*x'), curve('function', 'foo(x)', { label: 'y = foo(x)' })];
    const { el, skipped } = only(graph({ curves, params: [slider('a'), slider('b'), slider('unused')] }));
    expect(el.curves.map((c) => c.expr)).toEqual(['a*x^2 + b']);
    expect(el.params).toEqual([slider('a'), slider('b')]);
    expect(skipped).toEqual(['Could not graph "k*x"', 'Could not graph "y = foo(x)"']);
  });

  it('reports a curve that does not compile, and still adds the graph', () => {
    const curves = [
      curve('function', 'foo(x) +'),
      curve('parametric', 'cos(t)', { expr2: ')', label: 'broken circle' }),
      curve('surface', 'x + q', { label: 'broken sheet' }),
    ];
    const { el, skipped } = only(graph({ curves }));
    expect(skipped).toEqual(['Could not graph "foo(x) +"', 'Could not graph "broken circle"', 'Could not graph "broken sheet"']);
    expect(el.curves).toEqual([]);
    expect(el.h).toBe(GRAPH_H_PX);
  });

  it('is sized and lettered for the zoom it was asked at', () => {
    const { el } = only(graph({ curves: [curve('function', 'x')] }), 1e6);
    expect(el.w).toBeCloseTo(GRAPH_W_PX / 1e6, 12);
    expect(el.style.fontSize).toBeCloseTo(13 / 1e6, 12);
  });
});

describe('diagram', () => {
  const S = DIAGRAM_MAX_W_PX / 10;
  const items = [
    item('rect', 1, 1, 3, 2, { text: 'box', color: 'blue', filled: true }),
    item('ellipse', 3, 4, 1, 3, { color: 'red', dashed: true }),
    item('diamond', 4, 1, 6, 3, { text: 'ok?', filled: true }),
    item('line', 0, 5, 10, 5, { text: 'ground', color: 'gray' }),
    item('arrow', 7, 4, 7, 2, { text: 'F', color: 'green' }),
    item('double_arrow', 8, 1, 9.5, 1),
    item('text', 5, 2.5, 99, 99, { text: 'centre' }),
    item('dot', 2, 4.5, 0, 0, { text: 'A', color: 'red' }),
    item('dot', 9.9, 4, 0, 0, { text: 'edge label' }),
    item('dot', 4, 4.5, 0, 0),
    // Degenerate: nothing is drawn for these.
    item('rect', 1, 1, 1, 3, { text: 'flat' }),
    item('ellipse', 2, 2, 4, 2),
    item('line', 2, 2, 2, 2, { text: 'no length' }),
    item('text', 3, 3, 0, 0, { text: '' }),
    item('text', 3, 3, 0, 0, { text: '   ' }),
    item('arrow', NaN, 0, 5, 5, { text: 'nowhere' }),
    item('rect', 0, 0, Infinity, 5),
  ];

  it('draws every kind of item and skips the degenerate ones', () => {
    const { elements, skipped } = build(result({ diagrams: [diagram(items)] }));
    expect(skipped).toEqual([]);
    expect(elements.map((e) => e.type)).toEqual([
      'rect', 'ellipse', 'diamond', 'line', 'line', 'line', 'ellipse', 'ellipse', 'ellipse',
      // All text on top, so a filled shape cannot hide a label.
      'text', 'text', 'text', 'text', 'text',
    ]);
    expect(texts(elements).map((t) => t.text)).toEqual(['ground', 'F', 'centre', 'A', 'edge label']);

    const [rect, ellipse, diamond] = shapes(elements);
    // The diagram's own (0, 0) on the board.
    const o = { x: rect.x - S, y: rect.y - S };
    const at = (x: number, y: number): Point => ({ x: o.x + x * S, y: o.y + y * S });
    const expectAt = (p: Point, x: number, y: number): void => {
      expect(p.x).toBeCloseTo(at(x, y).x, 9);
      expect(p.y).toBeCloseTo(at(x, y).y, 9);
    };

    expect(rect).toMatchObject({ w: 2 * S, h: S, text: 'box' });
    expect(rect.style).toMatchObject({ stroke: BLUE, fill: '#a5d8ff', dash: 'solid', strokeWidth: 2, fontSize: 14 });
    // Corners given in any order.
    expectAt(ellipse, 1, 3);
    expect(ellipse).toMatchObject({ type: 'ellipse', text: '' });
    expect(ellipse.w).toBeCloseTo(2 * S, 9);
    expect(ellipse.h).toBeCloseTo(S, 9);
    expect(ellipse.style).toMatchObject({ stroke: RED, fill: 'transparent', dash: 'dashed' });
    expectAt(diamond, 4, 1);
    expect(diamond).toMatchObject({ type: 'diamond', text: 'ok?' });
    expect(diamond.style).toMatchObject({ stroke: 'ink', fill: '#e9ecef' });

    const [ground, force, span] = lines(elements);
    expect(ground.style).toMatchObject({ stroke: GRAY, arrowStart: 'none', arrowEnd: 'none', strokeWidth: 2 });
    expectAt(lineEnds(ground).start, 0, 5);
    expectAt(lineEnds(ground).end, 10, 5);
    // An arrow points from (x1, y1) to (x2, y2).
    expect(force.style).toMatchObject({ stroke: GREEN, arrowStart: 'none', arrowEnd: 'arrow' });
    expectAt(lineEnds(force).start, 7, 4);
    expectAt(lineEnds(force).end, 7, 2);
    expect(span.style).toMatchObject({ arrowStart: 'arrow', arrowEnd: 'arrow' });

    const [a, edge, bare] = dots(elements);
    expectAt(centre(a), 2, 4.5);
    expect(a.style).toMatchObject({ stroke: RED, fill: RED });
    expectAt(centre(edge), 9.9, 4);
    expectAt(centre(bare), 4, 4.5);
  });

  it('places labels beside what they belong to', () => {
    const { elements } = build(result({ diagrams: [diagram(items)] }));
    const rect = shapes(elements)[0];
    const o = { x: rect.x - S, y: rect.y - S };
    const [ground, force] = lines(elements);
    const [a, edge] = dots(elements);

    // Above the middle of a horizontal line, clear of its stroke.
    const groundLabel = textOf(elements, 'ground');
    expect(groundLabel.style).toMatchObject({ stroke: GRAY, fontSize: 13 });
    expect(centre(groundLabel).x).toBeCloseTo(o.x + 5 * S, 9);
    expect(groundLabel.y + groundLabel.h).toBeLessThan(ground.y - 1);
    expect(ground.y - (groundLabel.y + groundLabel.h)).toBeLessThan(10);
    // Right of the middle of a vertical line.
    const forceLabel = textOf(elements, 'F');
    expect(forceLabel.style.stroke).toBe(GREEN);
    expect(centre(forceLabel).y).toBeCloseTo(o.y + 3 * S, 9);
    expect(forceLabel.x).toBeGreaterThan(force.x + 1);
    expect(forceLabel.x - force.x).toBeLessThan(10);
    // Free text is centred on its point.
    const free = textOf(elements, 'centre');
    expect(free.style).toMatchObject({ fontSize: 14, textAlign: 'center' });
    expect(centre(free).x).toBeCloseTo(o.x + 5 * S, 9);
    expect(centre(free).y).toBeCloseTo(o.y + 2.5 * S, 9);
    // Right of its dot; left of it when the label would leave the diagram on the right.
    const aLabel = textOf(elements, 'A');
    expect(aLabel.x).toBeGreaterThan(a.x + a.w);
    expect(centre(aLabel).y).toBeCloseTo(centre(a).y, 9);
    const edgeLabel = textOf(elements, 'edge label');
    expect(edgeLabel.x + edgeLabel.w).toBeLessThan(edge.x);
    expect(centre(edgeLabel).y).toBeCloseTo(centre(edge).y, 9);
  });

  it('keeps a slanted line clear of its label', () => {
    const { elements } = build(result({ diagrams: [diagram([item('arrow', 1, 4, 5, 1, { text: 'push' })])] }));
    const [arrow] = lines(elements);
    const label = textOf(elements, 'push');
    const { start, end } = lineEnds(arrow);
    // Every corner of the label is on the upper side of the line, at least the stroke away.
    const d = { x: end.x - start.x, y: end.y - start.y };
    const side = (p: Point): number => (d.x * (p.y - start.y) - d.y * (p.x - start.x)) / Math.hypot(d.x, d.y);
    const corners = [
      { x: label.x, y: label.y },
      { x: label.x + label.w, y: label.y },
      { x: label.x, y: label.y + label.h },
      { x: label.x + label.w, y: label.y + label.h },
    ];
    const sides = corners.map(side);
    expect(sides.every((s) => s > 1) || sides.every((s) => s < -1)).toBe(true);
    expect(Math.min(...sides.map(Math.abs))).toBeLessThan(10);
    expect(centre(label).y).toBeLessThan((start.y + end.y) / 2);
  });

  it('writes a label across a shape that is too small to hold it', () => {
    const tiny = [
      item('ellipse', 1, 1, 1.5, 1.5, { text: 'pulley', color: 'orange' }),
      item('rect', 3, 1, 6, 1.2, { text: 'a thin beam', filled: true }),
      item('rect', 3, 3, 6, 4, { text: 'roomy', filled: true }),
    ];
    const { elements } = build(result({ diagrams: [diagram(tiny)] }));
    const [pulley, beam, roomy] = shapes(elements);
    // As shape labels these would be wrapped letter by letter, or stick out above and below.
    expect([pulley.text, beam.text, roomy.text]).toEqual(['', '', 'roomy']);
    expect(texts(elements).map((t) => t.text)).toEqual(['pulley', 'a thin beam']);
    const pulleyLabel = textOf(elements, 'pulley');
    expect(pulleyLabel.style).toMatchObject({ stroke: '#f08c00', fontSize: 14, textAlign: 'center' });
    expect(centre(pulleyLabel).x).toBeCloseTo(centre(pulley).x, 9);
    expect(centre(pulleyLabel).y).toBeCloseTo(centre(pulley).y, 9);
    expect(centre(textOf(elements, 'a thin beam')).x).toBeCloseTo(centre(beam).x, 9);
    // Ink on a tint would vanish on the dark theme (the tint stays light): the label stays dark.
    expect(textOf(elements, 'a thin beam').style.stroke).toBe('#1b1b1f');
  });

  it('scales uniformly into the maximum box and puts the title above', () => {
    const wide = build(result({ diagrams: [diagram([item('rect', 0, 0, 10, 5)], { title: 'Wide' })] }));
    const [w] = shapes(wide.elements);
    expect(w.w).toBeCloseTo(DIAGRAM_MAX_W_PX, 9);
    expect(w.h).toBeCloseTo(DIAGRAM_MAX_W_PX / 2, 9);
    const title = textOf(wide.elements, 'Wide');
    expect(title.style).toMatchObject({ stroke: 'ink', textAlign: 'center' });
    expect(title.y + title.h).toBeLessThan(w.y);
    expect(centre(title).x).toBeCloseTo(centre(w).x, 9);

    const tall = build(result({ diagrams: [diagram([item('rect', 0, 0, 4, 8), item('rect', 1, 1, 2, 2)], { width: 4, height: 8 })] }));
    const [t, unit] = shapes(tall.elements);
    expect(t.h).toBeCloseTo(DIAGRAM_MAX_H_PX, 9);
    expect(t.w).toBeCloseTo(DIAGRAM_MAX_H_PX / 2, 9);
    expect(unit.w).toBeCloseTo(unit.h, 9);
  });

  it('copes with a missing coordinate space and with coordinates far outside it', () => {
    const noSize = build(result({ diagrams: [diagram([item('rect', 0, 0, 20, 10)], { width: 0, height: NaN })] }));
    expect(shapes(noSize.elements)[0]).toMatchObject({ w: DIAGRAM_MAX_W_PX, h: DIAGRAM_MAX_W_PX / 2 });

    const stray = build(result({ diagrams: [diagram([item('rect', 0, 0, 10, 5), item('line', -1e9, 2, 1e9, 2)])] }));
    const [line] = lines(stray.elements);
    expect(line.w).toBeCloseTo(2 * DIAGRAM_MAX_W_PX, 9);
    expect(stray.bounds.w).toBeLessThan(2.1 * DIAGRAM_MAX_W_PX);
  });

  it('leaves out a diagram with nothing to draw', () => {
    const none = build(result({ diagrams: [diagram([], { title: 'Empty' })] }));
    expect(none).toMatchObject({ elements: [], skipped: [] });
    const diagrams = [diagram([item('line', 1, 1, 1, 1)], { title: 'Sketch' }), diagram([item('text', 1, 1, 0, 0)])];
    const broken = build(result({ diagrams }));
    expect(broken.elements).toEqual([]);
    expect(broken.skipped).toEqual(['Could not draw the diagram "Sketch"', 'Could not draw a diagram']);
  });
});

/** A result that produces every kind of element the layout can emit. */
function everything(): SolveResult {
  return result({
    problem: 'A ball is thrown upward at 20 m/s. How high does it go, and when does it land?',
    answer: 'About 20.4 m, landing after 4.08 s',
    steps: [
      { title: 'Height', text: 'Upward speed minus gravity.', math: 'h(t) = 20t - 4.9t^2' },
      { title: 'Top', text: 'The speed is zero at the top.', math: "h'(t) &= 20 - 9.8t = 0 \\\\ t &\\approx 2.04" },
      { title: '', text: 'It lands when h(t) = 0.', math: '' },
    ],
    graphs: [
      graph({
        title: 'Height over time',
        xMin: 0,
        xMax: 4.5,
        yMin: 0,
        yMax: 0,
        xLabel: 't (s)',
        yLabel: 'h (m)',
        curves: [
          curve('function', '20x - 4.9x^2', { label: 'h(t) = 20t − 4.9t²' }),
          curve('function_of_y', '2.04', { color: 'gray', dashed: true, label: 't = 2.04' }),
          curve('function', 'tan(x)', { color: 'orange' }),
          curve('function', 'nope((', { label: 'broken' }),
        ],
        points: [mark(2.04, 20.4, 'max ≈ 20.4 m'), mark(4.08, 0, '(4.08, 0)', 'ink')],
      }),
      graph({
        curves: [
          curve('polar', '3 + 2cos(t)', { tMax: 2 * Math.PI, color: 'purple', label: 'r = 3 + 2cos θ' }),
          curve('implicit', 'x^2 - y^2 = 1', { color: 'green' }),
          curve('parametric', '4cos(t)', { expr2: '2sin(t)', tMax: 2 * Math.PI, color: 'red' }),
        ],
      }),
      graph({ curves: [curve('surface', 'a*(x^2 - y^2)')], params: [{ name: 'a', value: 1, min: -3, max: 3, step: 0.1 }] }),
    ],
    diagrams: [
      diagram(
        [
          item('rect', 3, 2, 7, 4, { text: '5 kg', color: 'blue', filled: true }),
          item('ellipse', 0.5, 0.5, 2, 1.5, { text: 'pulley', color: 'orange' }),
          item('diamond', 8, 0.5, 9.5, 2, { color: 'purple', dashed: true, filled: true }),
          item('line', 0, 4, 10, 4, { text: 'table', color: 'gray' }),
          item('arrow', 5, 2, 5, 0.2, { text: 'N', color: 'green' }),
          item('double_arrow', 3, 4.6, 7, 4.6, { text: '2 m', dashed: true }),
          item('text', 8.5, 3, 0, 0, { text: 'μ = 0.2' }),
          item('dot', 5, 3, 0, 0, { text: 'centre of mass', color: 'red' }),
        ],
        { title: 'Free-body diagram' },
      ),
    ],
  });
}

describe('the block as a whole', () => {
  it('lays the sections out top to bottom without overlap', () => {
    const r = result({
      steps: [{ title: '', text: 'See below.', math: '' }],
      graphs: [graph({ title: 'G1' }), graph({ title: 'G2', curves: [curve('function', 'x')] })],
      diagrams: [diagram([item('rect', 0, 0, 10, 5)], { title: 'D1' }), diagram([item('ellipse', 0, 0, 10, 5)], { title: 'D2' })],
    });
    const { elements } = build(r);
    expect(elements.map((e) => e.type)).toEqual(['text', 'graph', 'graph', 'rect', 'text', 'ellipse', 'text']);
    const sections = [[0, 1], [1, 2], [2, 3], [3, 5], [5, 7]].map(([from, to]) => must(contentBounds(elements.slice(from, to))));
    for (let i = 1; i < sections.length; i++) {
      expect(sections[i].y - (sections[i - 1].y + sections[i - 1].h)).toBeCloseTo(SECTION_GAP_PX, 6);
    }
  });

  it('only emits plain, unlocked, unrotated elements with unique ids', () => {
    const { elements, skipped } = build(everything());
    expect(skipped).toEqual(['Could not graph "broken"']);
    expect(new Set(elements.map((e) => e.type))).toEqual(new Set(['text', 'graph', 'line', 'rect', 'ellipse', 'diamond']));
    expect(new Set(elements.map((e) => e.id)).size).toBe(elements.length);
    for (const el of elements) {
      expect(el.rotation).toBe(0);
      expect(el.style.opacity).toBe(1);
      expect('locked' in el).toBe(false);
      if (el.type === 'text') expect(el.style).toMatchObject({ fill: 'transparent', fontFamily: 'sans' });
    }
  });

  it.each(ZOOMS)('survives sanitizeElements unchanged at zoom %s', (zoom) => {
    const { elements } = buildSolveBlock(everything(), { x: 1234.5 / zoom, y: -987 / zoom }, zoom);
    expect(elements.length).toBeGreaterThan(15);
    expect(sanitizeElements(elements)).toEqual(elements);
    // ... and through a saved file.
    expect(sanitizeElements(JSON.parse(JSON.stringify(elements)))).toEqual(elements);
  });

  it('has bounds that start at the origin and contain everything each element paints', () => {
    for (const zoom of ZOOMS) {
      const origin = { x: 300 / zoom, y: -4000 / zoom };
      const block = buildSolveBlock(everything(), origin, zoom);
      expect(block.bounds).toEqual(contentBounds(block.elements));
      for (const el of block.elements) expect(rectContainsRect(block.bounds, renderBounds(el))).toBe(true);
      expect((block.bounds.x - origin.x) * zoom).toBeCloseTo(0, 6);
      expect((block.bounds.y - origin.y) * zoom).toBeCloseTo(0, 6);
      expect(block.bounds.w * zoom).toBeGreaterThan(GRAPH_W_PX);
      expect(block.bounds.h * zoom).toBeGreaterThan(2 * GRAPH_H_PX);
    }
  });

  /** Geometry of a block in screen px relative to its origin (ids dropped). */
  function inPx(elements: readonly WBElement[], origin: Point, zoom: number): unknown[] {
    return elements.map((el) => ({
      ...el,
      id: '',
      // Group ids are fresh each time; only whether there is one matters.
      ...(el.group !== undefined ? { group: 'g' } : {}),
      x: (el.x - origin.x) * zoom,
      y: (el.y - origin.y) * zoom,
      w: el.w * zoom,
      h: el.h * zoom,
      style: { ...el.style, strokeWidth: el.style.strokeWidth * zoom, fontSize: el.style.fontSize * zoom },
      ...(el.type === 'path' || el.type === 'line' ? { points: el.points.map((v) => v * zoom) } : {}),
    }));
  }
  function expectClose(actual: unknown, expected: unknown, path = ''): void {
    if (typeof expected === 'number') {
      expect(typeof actual, path).toBe('number');
      expect(Number.isFinite(actual), path).toBe(true);
      expect(Math.abs((actual as number) - expected), path).toBeLessThanOrEqual(1e-6 + 1e-9 * Math.abs(expected));
    } else if (Array.isArray(expected)) {
      expect((actual as unknown[]).length, path).toBe(expected.length);
      expected.forEach((v, i) => expectClose((actual as unknown[])[i], v, `${path}[${i}]`));
    } else if (typeof expected === 'object' && expected !== null) {
      expect(Object.keys(actual as object).sort(), path).toEqual(Object.keys(expected).sort());
      for (const [k, v] of Object.entries(expected)) expectClose((actual as Record<string, unknown>)[k], v, `${path}.${k}`);
    } else {
      expect(actual, path).toBe(expected);
    }
  }

  it('looks the same on screen at any zoom', () => {
    const base = inPx(build(everything()).elements, ORIGIN, 1);
    for (const zoom of [1e-9, 1e9, 1e-12, 1e12, 3]) {
      const origin = { x: 2000 / zoom, y: -1000 / zoom };
      const block = buildSolveBlock(everything(), origin, zoom);
      expectClose(inPx(block.elements, origin, zoom), base);
      // Nothing collapses: text keeps a size, strokes a width.
      for (const el of block.elements) {
        expect(el.style.strokeWidth).toBeGreaterThan(0);
        expect(el.style.fontSize).toBeGreaterThan(0);
        if (el.type === 'text') {
          expect(el.w * zoom).toBeGreaterThan(1);
          expect(el.h * zoom).toBeCloseTo(el.text.split('\n').length * el.style.fontSize * zoom * LINE_HEIGHT, 6);
        }
      }
    }
  });

  it('treats an unusable zoom as 1 and an unusable origin as 0', () => {
    const base = inPx(build(everything()).elements, ORIGIN, 1);
    for (const zoom of [0, -2, NaN, Infinity]) expect(inPx(buildSolveBlock(everything(), ORIGIN, zoom).elements, ORIGIN, 1)).toEqual(base);
    expect(inPx(buildSolveBlock(everything(), { x: NaN, y: Infinity }, 1).elements, ORIGIN, 1)).toEqual(base);
  });
});

describe('chooseOrigin', () => {
  // In screen px: the region, the block's size, and the four spots in the order they are tried.
  const REGION = { x: 100, y: 200, w: 300, h: 80 };
  const SIZE = { w: 460, h: 200 };
  const BELOW = { x: 100, y: 200 + 80 + REGION_GAP_PX };
  const RIGHT = { x: 100 + 300 + REGION_GAP_PX, y: 200 };
  const LEFT = { x: 100 - REGION_GAP_PX - 460, y: 200 };
  const ABOVE = { x: 100, y: 200 - REGION_GAP_PX - 200 };

  describe.each(ZOOMS)('at zoom %s', (zoom) => {
    const px = (n: number): number => n / zoom;
    const scaled = (r: Rect): Rect => ({ x: px(r.x), y: px(r.y), w: px(r.w), h: px(r.h) });
    /** An outlined box given in screen px (its 2 px stroke reaches 1 px outside). */
    const box = (x: number, y: number, w: number, h: number, strokeWidth = 2): WBElement =>
      createShape('rect', scaled({ x, y, w, h }), { ...STYLE, strokeWidth: px(strokeWidth), fontSize: px(20) });
    const choose = (existing: WBElement[]): Point => {
      const p = chooseOrigin(scaled(REGION), { w: px(SIZE.w), h: px(SIZE.h) }, existing, zoom);
      return { x: p.x * zoom, y: p.y * zoom };
    };
    const expectSpot = (existing: WBElement[], spot: Point): void => {
      const p = choose(existing);
      expect(p.x).toBeCloseTo(spot.x, 6);
      expect(p.y).toBeCloseTo(spot.y, 6);
    };

    const question = [box(120, 210, 200, 40), box(150, 215, 30, 60)];
    const below = box(150, 320, 50, 50);
    const right = box(600, 250, 40, 40);
    const left = box(-200, 210, 40, 40);
    const above = box(120, 50, 40, 40);

    it('goes below the region when nothing is in the way', () => {
      expectSpot([], BELOW);
      // The question itself and content elsewhere do not count.
      expectSpot([...question, box(2000, 300, 50, 50), box(100, 900, 50, 50), box(-900, 0, 50, 50)], BELOW);
    });

    it('tries right, left and above, in that order', () => {
      expectSpot([...question, below], RIGHT);
      expectSpot([...question, below, right], LEFT);
      expectSpot([...question, right, below, left], ABOVE);
      // Each blocker only blocks its own spot.
      expectSpot([right, left, above], BELOW);
      expectSpot([below, left, above], RIGHT);
    });

    it('respects an element that only starts inside the region', () => {
      // Hangs out of the region's bottom edge into the spot below.
      expectSpot([box(150, 260, 30, 60)], RIGHT);
    });

    it('counts what an element paints, not just its box', () => {
      // The spot below ends at y = 508.
      expectSpot([box(150, 509.5, 50, 50, 2)], BELOW);
      expectSpot([box(150, 509.5, 50, 50, 6)], RIGHT);
    });

    it('falls back to the first free spot further down the column', () => {
      const all = [...question, below, right, left, above];
      // Past the blocker below (its stroke included), one gap further.
      expectSpot(all, { x: 100, y: 320 + 50 + 1 + REGION_GAP_PX });
      // Something else is in the way there: past that too. What is beside the column or far below does not matter.
      const more = [...all, box(300, 500, 20, 20), box(700, 520, 50, 400), box(100, 5000, 50, 50)];
      expectSpot(more, { x: 100, y: 500 + 20 + 1 + REGION_GAP_PX });
      // A slot that is too small for the block is passed over (with the row to the right blocked for a long way).
      const crowded = [...more, box(100, 700, 400, 30), box(650, 300, 3000, 20)];
      expectSpot(crowded, { x: 100, y: 700 + 30 + 1 + REGION_GAP_PX });
      const chosen = choose(crowded);
      const block = scaled({ ...chosen, ...SIZE });
      for (const el of crowded) expect(rectsIntersect(block, renderBounds(el))).toBe(false);
    });

    it('falls back to the right along the row when that is clearly the shorter way out', () => {
      const all = [...question, below, right, left, above];
      // Down the column the first free spot is 451 px away, to the right 241 px.
      const tall = [...all, box(300, 500, 20, 20), box(100, 700, 400, 30)];
      const spot = { x: 600 + 40 + 1 + REGION_GAP_PX, y: 200 };
      expectSpot(tall, spot);
      // What is above or below the row does not matter; what is in it is passed too.
      expectSpot([...tall, box(700, 100, 50, 50), box(700, 450, 50, 50)], spot);
      const busier = [...tall, box(690, 380, 50, 50)];
      expectSpot(busier, { x: 690 + 50 + 1 + REGION_GAP_PX, y: 200 });
      const chosen = choose(busier);
      const block = scaled({ ...chosen, ...SIZE });
      for (const el of busier) expect(rectsIntersect(block, renderBounds(el))).toBe(false);
      // Not when the way right is the longer one.
      expectSpot([...tall, box(900, 380, 50, 50)], { x: 100, y: 700 + 30 + 1 + REGION_GAP_PX });
    });

    it('a question on a page that covers its surroundings is answered beside the page, on the nearer side', () => {
      // A portrait sheet around the region: 600 px of it to the right of the region's column, 900 px below.
      const page = (x: number, y: number, w: number, h: number): WBElement => box(x, y, w, h, 0);
      expectSpot([page(0, 100, 1000, 1100)], { x: 1000 + REGION_GAP_PX, y: 200 });
      // A landscape sheet: out through the bottom.
      expectSpot([page(-200, 100, 2400, 400)], { x: 100, y: 500 + REGION_GAP_PX });
    });
  });

  it('is never pushed away by the question itself, even where the gap is lost to rounding', () => {
    // A million units out and zoomed in 1e12 times, the gap (2.8e-11) is less than one float step:
    // the spot below touches the region, and so the bottom edge of the ink inside it.
    const region = { x: 0, y: 1e6, w: 1, h: 1 };
    const ink = createShape('rect', { x: 0.25, y: 1e6 + 0.5, w: 0.5, h: 0.25 }, { ...STYLE, strokeWidth: 0.5 });
    expect(renderBounds(ink)).toEqual({ x: 0, y: 1e6 + 0.25, w: 1, h: 0.75 });
    expect(chooseOrigin(region, { w: 1, h: 1 }, [ink], 1e12)).toEqual({ x: 0, y: 1e6 + 1 });
  });

  it('treats an unusable zoom as 1 and ignores elements without usable bounds', () => {
    for (const zoom of [0, -1, NaN, Infinity]) expect(chooseOrigin(REGION, SIZE, [], zoom)).toEqual(BELOW);
    const broken = createShape('rect', { x: 150, y: 320, w: 50, h: 50 }, STYLE);
    expect(chooseOrigin(REGION, SIZE, [{ ...broken, x: NaN }], 1)).toEqual(BELOW);
    expect(chooseOrigin(REGION, { w: NaN, h: -5 }, [], 1)).toEqual(BELOW);
  });
});

describe('layoutSolveResult', () => {
  const region = { x: 1000, y: 500, w: 300, h: 80 };
  const question = createShape('rect', { x: 1010, y: 510, w: 200, h: 40 }, STYLE);
  const blocker = createShape('rect', { x: 1050, y: 620, w: 60, h: 60 }, STYLE);

  it('builds the block and moves it to the chosen spot', () => {
    const zoom = 2;
    const existing = [question, blocker];
    const block = layoutSolveResult(everything(), region, existing, zoom);
    expect(block.skipped).toEqual(['Could not graph "broken"']);
    expect(block.bounds).toEqual(contentBounds(block.elements));
    for (const el of block.elements) expect(rectContainsRect(block.bounds, renderBounds(el))).toBe(true);

    // Below is taken: to the right of the question (the writing in the region, not the looser region), one gap away, top edges aligned.
    const asked = questionBounds(region, existing);
    expect(asked).toEqual(renderBounds(question));
    expect(block.bounds.x).toBeCloseTo(asked.x + asked.w + REGION_GAP_PX / zoom, 9);
    expect(block.bounds.y).toBeCloseTo(asked.y, 9);
    const origin = chooseOrigin(asked, { w: block.bounds.w, h: block.bounds.h }, existing, zoom);
    expect(origin.x).toBeCloseTo(block.bounds.x, 9);
    expect(origin.y).toBeCloseTo(block.bounds.y, 9);
    for (const el of existing) expect(rectsIntersect(block.bounds, renderBounds(el))).toBe(false);

    // The same block buildSolveBlock makes there, only moved.
    const direct = buildSolveBlock(everything(), origin, zoom);
    const anonymous = (els: readonly WBElement[]): WBElement[] => els.map((el) => ({ ...el, id: '', ...(el.group !== undefined ? { group: 'g' } : {}) }));
    expect(anonymous(block.elements)).toEqual(anonymous(direct.elements));
    expect(block.bounds).toEqual(direct.bounds);
  });

  it('goes straight below the writing, in line with its left edge, however loosely the region was dragged', () => {
    const asked = renderBounds(question);
    for (const loose of [region, { x: 700, y: 300, w: 900, h: 600 }, { x: 1000, y: 505, w: 215, h: 50 }]) {
      const block = layoutSolveResult(result({ answer: 'x = 4' }), loose, [question], 1);
      // The answer's box and its text.
      expect(block.elements).toHaveLength(2);
      expect(block.bounds.x).toBeCloseTo(asked.x, 9);
      expect(block.bounds.y).toBeCloseTo(asked.y + asked.h + REGION_GAP_PX, 9);
    }
  });

  it('goes below the region itself when nothing is written in it', () => {
    const block = layoutSolveResult(result({ answer: 'x = 4' }), region, [], 1);
    expect(block.bounds.x).toBeCloseTo(region.x, 9);
    expect(block.bounds.y).toBeCloseTo(region.y + region.h + REGION_GAP_PX, 9);
  });

  it('questionBounds: what lies in the region by its middle, marks under it too, and not a page far larger than the region', () => {
    const cut = createShape('rect', { x: 1230, y: 520, w: 120, h: 30 }, STYLE);
    const page = createShape('rect', { x: 0, y: 0, w: 2400, h: 1200 }, STYLE);
    // An element the drag cut through still belongs to the question; the page under it does not.
    expect(questionBounds(region, [page, question, cut, blocker])).toEqual(unionRects(renderBounds(question), renderBounds(cut)));
    expect(questionBounds(region, [page, blocker])).toEqual(region);
    // Marks left of the writing do not move the left edge; marks under it move the bottom.
    const left = createShape('rect', { x: 960, y: 520, w: 20, h: 20 }, STYLE);
    const under = createShape('rect', { x: 1010, y: 570, w: 100, h: 20 }, STYLE);
    const q = renderBounds(question);
    const b = questionBounds(region, [question], [left, under]);
    expect(b.x).toBe(q.x);
    expect(b.y).toBe(q.y);
    expect(b.x + b.w).toBe(q.x + q.w);
    expect(b.y + b.h).toBe(renderBounds(under).y + renderBounds(under).h);
  });

  it('returns an empty block for an empty result', () => {
    const block = layoutSolveResult(result(), region, [question, blocker], 4);
    expect(block.elements).toEqual([]);
    expect(block.skipped).toEqual([]);
    expect(block.bounds).toMatchObject({ w: 0, h: 0 });
    expect(Number.isFinite(block.bounds.x) && Number.isFinite(block.bounds.y)).toBe(true);
  });
});

describe('layoutSolveResultInView', () => {
  const view = { x: 100, y: 50, w: 1000, h: 700 };

  it('centres the block in the view', () => {
    const block = layoutSolveResultInView(result({ answer: 'x = 4' }), view, 1);
    expect(block.bounds.x + block.bounds.w / 2).toBeCloseTo(view.x + view.w / 2, 9);
    expect(block.bounds.y + block.bounds.h / 2).toBeCloseTo(view.y + view.h / 2, 9);
  });

  it('starts a block that is taller than the view at its top', () => {
    const block = layoutSolveResultInView(result({ steps: [{ title: '', text: Array.from({ length: 60 }, () => 'line').join('\n'), math: '' }] }), view, 1);
    expect(block.bounds.h).toBeGreaterThan(view.h);
    expect(block.bounds.y).toBeCloseTo(view.y, 9);
  });

  it('keeps clear of what is already in the middle of the view', () => {
    const inTheWay = createShape('rect', { x: 500, y: 300, w: 200, h: 200 }, STYLE);
    const block = layoutSolveResultInView(result({ answer: 'x = 4' }), view, 1, [inTheWay]);
    expect(rectsIntersect(block.bounds, renderBounds(inTheWay))).toBe(false);
  });
});

describe('layoutNote', () => {
  it('puts a heading and its text beside the region', () => {
    const region = { x: 0, y: 0, w: 300, h: 80 };
    const block = layoutNote('Heading', 'First line\n\nSecond line', region, [], 2);
    expect(texts(block.elements).map((t) => t.text)).toEqual(['Heading', 'First line\n\nSecond line']);
    expect(block.bounds.y).toBeCloseTo(region.y + region.h + REGION_GAP_PX / 2, 9);
    expect(sanitizeElements(block.elements)).toEqual(block.elements);
    expect(layoutNote('Heading', '  ', region, [], 1).elements).toHaveLength(1);
  });
});
