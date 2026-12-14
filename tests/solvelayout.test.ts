import { afterEach, describe, expect, it } from 'vitest';
import { FILL_COLORS, LINE_HEIGHT, REF_FONT_PX, STROKE_COLORS } from '../src/core/constants';
import { contentBounds, createShape, lineEnds, renderBounds, worldPoints } from '../src/core/elements';
import { rectContainsRect, rectsIntersect } from '../src/core/geometry';
import { sanitizeElements } from '../src/core/serialize';
import { layoutText, setTextMeasurer } from '../src/core/text';
import type { LineElement, PathElement, Point, Rect, ShapeElement, TextElement, WBElement } from '../src/core/types';
import {
  AXIS_OVERHANG_PX,
  buildSolveBlock,
  chooseOrigin,
  COLUMN_PX,
  DIAGRAM_MAX_H_PX,
  DIAGRAM_MAX_W_PX,
  GRAPH_H_PX,
  GRAPH_W_PX,
  layoutSolveResult,
  REGION_GAP_PX,
  SECTION_GAP_PX,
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
} from '../src/solve/types';
import { STYLE } from './helpers';

const GRAY = '#868e96';
const RED = '#e03131';
const GREEN = '#2f9e44';
const BLUE = '#1971c2';
const ZOOMS = [1, 1e-9, 1e9];
const ORIGIN: Point = { x: 0, y: 0 };

function result(extra: Partial<SolveResult> = {}): SolveResult {
  return { problem: '', answer: '', solution: '', graphs: [], diagrams: [], ...extra };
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
const paths = (els: readonly WBElement[]): PathElement[] => els.filter((e): e is PathElement => e.type === 'path');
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

/** The plot area and axes of the (only) graph among `els`. */
function frame(els: readonly WBElement[]) {
  const axes = lines(els).filter((l) => l.style.arrowEnd === 'arrow');
  expect(axes).toHaveLength(2);
  const xAxis = must(axes.find((l) => l.h === 0));
  const yAxis = must(axes.find((l) => l.w === 0));
  const x = lineEnds(xAxis);
  const y = lineEnds(yAxis);
  const plot: Rect = { x: x.start.x, y: y.end.y + AXIS_OVERHANG_PX, w: GRAPH_W_PX, h: GRAPH_H_PX };
  return { plot, xAxis, yAxis, x, y, ax: y.start.x, ay: x.start.y };
}
const tickLabels = (els: readonly WBElement[]): TextElement[] => texts(els).filter((t) => t.style.fontSize === 11);
const tickMarks = (els: readonly WBElement[]): LineElement[] => lines(els).filter((l) => l.style.strokeWidth === 1);
/** The tick labels of the x axis: they all hang 6 px under it. */
const xTickLabels = (els: readonly WBElement[], ay: number): TextElement[] =>
  tickLabels(els).filter((l) => Math.abs(l.y - (ay + 6)) < 1e-6);
const dots = (els: readonly WBElement[]): ShapeElement[] => shapes(els).filter((s) => s.type === 'ellipse' && s.w === 6 && s.h === 6);

afterEach(() => setTextMeasurer(null));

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
  it('stacks problem, answer and solution, left-aligned, with the section gap between them', () => {
    const { elements, skipped } = build(result({ problem: 'Solve 2x + 3 = 11 for x', answer: 'x = 4', solution: '2x = 8\nx = 4' }));
    expect(skipped).toEqual([]);
    expect(elements.map((e) => e.type)).toEqual(['text', 'text', 'text']);
    const [problem, answer, solution] = texts(elements);
    expect(problem.text).toBe('Solve 2x + 3 = 11 for x');
    expect(problem.style).toMatchObject({ stroke: GRAY, fontSize: 13, fill: 'transparent', fontFamily: 'sans', textAlign: 'left' });
    expect(answer.text).toBe('Answer: x = 4');
    expect(answer.style).toMatchObject({ stroke: GREEN, fontSize: 22, fill: 'transparent', fontFamily: 'sans', textAlign: 'left' });
    expect(solution.text).toBe('2x = 8\nx = 4');
    expect(solution.style).toMatchObject({ stroke: 'ink', fontSize: 16, fill: 'transparent', fontFamily: 'sans', textAlign: 'left' });

    expect(answer.x).toBe(problem.x);
    expect(solution.x).toBe(problem.x);
    const [a, b, c] = [problem, answer, solution].map(renderBounds);
    expect(b.y - (a.y + a.h)).toBeCloseTo(SECTION_GAP_PX, 9);
    expect(c.y - (b.y + b.h)).toBeCloseTo(SECTION_GAP_PX, 9);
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
    expect(written(result({ problem: 'Why?', solution: 'Because.' }))).toEqual(['Why?', 'Because.']);
    expect(build(result({ problem: '  \n ', answer: '\t', solution: ' ' })).elements).toEqual([]);
  });

  it('wraps to the column and keeps the line breaks of the source', () => {
    const long = Array.from({ length: 40 }, (_, i) => `word${i}`).join(' ');
    const { elements } = build(result({ problem: long, answer: long, solution: `Step 1: short\r\n${long}\n\nx = 4` }));
    for (const el of texts(elements)) {
      expect(el.w).toBeLessThanOrEqual(COLUMN_PX);
      for (const line of el.text.split('\n')) expect(layoutText(line, el.style, null).width).toBeLessThanOrEqual(COLUMN_PX);
      expect(el.text.split('\n').length).toBeGreaterThan(3);
    }
    const [problem, answer, solution] = texts(elements);
    expect(problem.text.replace(/\n/g, ' ')).toBe(long);
    expect(answer.text.replace(/\n/g, ' ')).toBe(`Answer: ${long}`);
    const rows = solution.text.split('\n');
    expect(rows[0]).toBe('Step 1: short');
    expect(rows.slice(-2)).toEqual(['', 'x = 4']);
    expect(rows.slice(1, -2).join(' ')).toBe(long);
  });

  it('gives no elements and a zero-size bounds at the origin for an empty result', () => {
    expect(buildSolveBlock(result(), { x: 5, y: -3 }, 2)).toEqual({ elements: [], bounds: { x: 5, y: -3, w: 0, h: 0 }, skipped: [] });
  });
});

describe('graph', () => {
  const parabola = curve('function', 'x^2 - 4', { label: 'y = x² − 4' });
  const circle = curve('parametric', 'cos(t)', { expr2: 'sin(t)', tMax: 2 * Math.PI, color: 'red', dashed: true, label: 'unit circle' });
  const ring = curve('implicit', 'x^2 + y^2 = 9', { color: 'green' });
  const full = graph({
    title: 'Curves',
    xLabel: 'x',
    yLabel: 'y',
    curves: [parabola, circle, ring],
    points: [mark(2, 0, '(2, 0)'), mark(-2, 0), mark(1, 3, 'P', 'purple')],
  });

  it('draws both axes through the origin with an arrow head at the positive end', () => {
    const { elements, skipped } = build(result({ graphs: [full] }));
    expect(skipped).toEqual([]);
    const f = frame(elements);
    for (const axis of [f.xAxis, f.yAxis]) {
      expect(axis.style).toMatchObject({ stroke: 'ink', strokeWidth: 1.5, dash: 'solid', arrowStart: 'none', arrowEnd: 'arrow' });
    }
    // x axis: left to right along y = 0; y axis: bottom to top along x = 0.
    expect(f.x.start).toEqual({ x: f.plot.x, y: f.ay });
    expect(f.x.end.x).toBeCloseTo(f.plot.x + GRAPH_W_PX + AXIS_OVERHANG_PX, 9);
    expect(f.y.start.y).toBeCloseTo(f.plot.y + GRAPH_H_PX, 9);
    expect(f.y.end.y).toBeLessThan(f.y.start.y);
    expect(f.ax - f.plot.x).toBeCloseTo(GRAPH_W_PX / 2, 9);
    expect(f.ay - f.plot.y).toBeCloseTo(GRAPH_H_PX / 2, 9);
    // A graph stays light.
    expect(elements.length).toBeGreaterThanOrEqual(20);
    expect(elements.length).toBeLessThanOrEqual(45);
  });

  it('keeps every curve inside the plot rectangle, in its colour and dash', () => {
    const { elements } = build(result({ graphs: [full] }));
    const { plot } = frame(elements);
    const drawn = paths(elements);
    expect(drawn.length).toBeGreaterThanOrEqual(3);
    for (const path of drawn) {
      expect(path.highlighter).toBe(false);
      expect(path.style).toMatchObject({ strokeWidth: 2.5, fill: 'transparent' });
      for (const p of worldPoints(path)) {
        expect(p.x).toBeGreaterThanOrEqual(plot.x - 1e-9);
        expect(p.x).toBeLessThanOrEqual(plot.x + plot.w + 1e-9);
        expect(p.y).toBeGreaterThanOrEqual(plot.y - 1e-9);
        expect(p.y).toBeLessThanOrEqual(plot.y + plot.h + 1e-9);
      }
    }
    const cx = plot.x + plot.w / 2;
    const cy = plot.y + plot.h / 2;
    const onEllipse = (path: PathElement, rx: number, ry: number): void => {
      for (const p of worldPoints(path)) expect(Math.hypot((p.x - cx) / rx, (p.y - cy) / ry)).toBeCloseTo(1, 1);
    };
    // The unit circle (parametric): 42 px per unit across, 30 px per unit up.
    const red = drawn.filter((p) => p.style.stroke === RED);
    expect(red).toHaveLength(1);
    expect(red[0].style.dash).toBe('dashed');
    onEllipse(red[0], 42, 30);
    expect(red[0].w).toBeCloseTo(84, 0);
    // x² + y² = 9 (implicit).
    const green = drawn.filter((p) => p.style.stroke === GREEN);
    expect(green.length).toBeGreaterThanOrEqual(1);
    for (const piece of green) {
      expect(piece.style.dash).toBe('solid');
      onEllipse(piece, 126, 90);
    }
    // The parabola: its vertex (0, -4) is its LOWEST point on the board, 9 units below the top of the window.
    const blue = drawn.filter((p) => p.style.stroke === BLUE);
    expect(blue).toHaveLength(1);
    const lowest = worldPoints(blue[0]).reduce((a, b) => (b.y > a.y ? b : a));
    expect(lowest.x).toBeCloseTo(cx, 0);
    expect(lowest.y).toBeCloseTo(plot.y + 9 * 30, 0);
    // Simplified: far fewer points than were sampled.
    expect(blue[0].points.length / 2).toBeLessThan(120);
  });

  it('flips y: a larger graph-y is a smaller board-y', () => {
    const g = graph({ curves: [curve('function', 'x')], points: [mark(0, 3), mark(0, -3), mark(2, 1)] });
    const { elements } = build(result({ graphs: [g] }));
    const { plot } = frame(elements);
    const [up, down, other] = dots(elements).map(centre);
    expect(up.y).toBeLessThan(down.y);
    expect(up.x).toBeCloseTo(plot.x + 210, 9);
    expect(up.y).toBeCloseTo(plot.y + 60, 9);
    expect(down.y).toBeCloseTo(plot.y + 240, 9);
    expect(other.x).toBeCloseTo(plot.x + 7 * 42, 9);
    expect(other.y).toBeCloseTo(plot.y + 4 * 30, 9);
    // y = x rises to the right, which on the board is towards the top.
    const pts = worldPoints(paths(elements)[0]);
    const left = pts.reduce((a, b) => (b.x < a.x ? b : a));
    const right = pts.reduce((a, b) => (b.x > a.x ? b : a));
    expect(left).toEqual({ x: plot.x, y: plot.y + plot.h });
    expect(right.x).toBeCloseTo(plot.x + plot.w, 9);
    expect(right.y).toBeCloseTo(plot.y, 9);
  });

  it('labels the ticks: x under the axis and centred, y left of the axis and right-aligned, "0" once', () => {
    const { elements } = build(result({ graphs: [full] }));
    const f = frame(elements);
    const labels = tickLabels(elements);
    for (const l of labels) expect(l.style).toMatchObject({ stroke: GRAY, fill: 'transparent', fontFamily: 'sans' });
    expect(labels.map((l) => l.text).sort()).toEqual(['0', '2', '2', '4', '4', '−2', '−2', '−4', '−4']);

    const marks = tickMarks(elements);
    // No mark on the crossing itself.
    expect(marks).toHaveLength(8);
    for (const m of marks) expect(Math.max(m.w, m.h)).toBe(5);
    const xMarks = marks.filter((m) => m.w === 0).map((m) => m.x);
    const yMarks = marks.filter((m) => m.h === 0).map((m) => m.y);
    const rounded = (values: number[]): number[] => values.map((v) => Math.round(v * 1e6) / 1e6).sort((a, b) => a - b);
    expect(rounded(xMarks.map((x) => (x - f.plot.x) / 42 - 5))).toEqual([-4, -2, 2, 4]);
    expect(rounded(yMarks.map((y) => 5 - (y - f.plot.y) / 30))).toEqual([-4, -2, 2, 4]);

    const under = xTickLabels(elements, f.ay);
    const beside = labels.filter((l) => !under.includes(l));
    expect(under.map((l) => l.text).sort()).toEqual(['0', '2', '4', '−2', '−4']);
    for (const l of under) {
      if (l.text === '0') {
        // Tucked below-left of the crossing instead of sitting on the y axis.
        expect(l.x + l.w).toBeCloseTo(f.ax - 6, 9);
      } else {
        expect(xMarks.some((x) => Math.abs(x - centre(l).x) < 1e-9)).toBe(true);
      }
    }
    for (const l of beside) {
      expect(l.x + l.w).toBeCloseTo(f.ax - 6, 9);
      expect(yMarks.some((y) => Math.abs(y - centre(l).y) < 1e-9)).toBe(true);
    }
    // A label says what its tick is worth.
    const two = must(under.find((l) => l.text === '2'));
    expect(centre(two).x).toBeCloseTo(f.plot.x + 7 * 42, 9);
    const minusFour = must(beside.find((l) => l.text === '−4'));
    expect(centre(minusFour).y).toBeCloseTo(f.plot.y + 9 * 30, 9);

    // Nothing collides: not with another label, not with an axis.
    const axisBoxes = [f.xAxis, f.yAxis].map((a) => renderBounds({ ...a, style: { ...a.style, arrowEnd: 'none' } }));
    labels.forEach((l, i) => {
      for (const other of labels.slice(i + 1)) expect(overlap(boxOf(l), boxOf(other))).toBe(false);
      for (const axis of axisBoxes) expect(overlap(boxOf(l), axis)).toBe(false);
    });
  });

  it('thins the tick labels until they fit', () => {
    // Glyphs 44 px wide: "−4" and "−2", 84 px apart, would run into each other.
    setTextMeasurer((text) => text.length * REF_FONT_PX * 4);
    const { elements } = build(result({ graphs: [graph()] }));
    const f = frame(elements);
    const under = xTickLabels(elements, f.ay).sort((a, b) => a.x - b.x);
    // Every 2nd tick, counted from 0 (so 0 keeps its label); the marks all stay.
    expect(under.map((l) => l.text)).toEqual(['−4', '0', '4']);
    expect(tickMarks(elements).filter((m) => m.w === 0)).toHaveLength(4);
    under.forEach((l, i) => {
      if (i > 0) expect(l.x - (under[i - 1].x + under[i - 1].w)).toBeGreaterThanOrEqual(5);
    });
    // The y labels are only one line high: they all still fit.
    expect(tickLabels(elements).filter((l) => !under.includes(l)).map((l) => l.text).sort()).toEqual(['2', '4', '−2', '−4']);
  });

  it('names the axes, titles the graph and lists the labelled curves below the plot', () => {
    const { elements } = build(result({ graphs: [full] }));
    const f = frame(elements);
    const xName = textOf(elements, 'x');
    expect(xName.x).toBeGreaterThan(f.x.end.x);
    expect(centre(xName).y).toBeCloseTo(f.ay, 9);
    const yName = textOf(elements, 'y');
    expect(yName.y + yName.h).toBeLessThan(f.y.end.y);
    expect(centre(yName).x).toBeCloseTo(f.ax, 9);
    const title = textOf(elements, 'Curves');
    expect(title.style.textAlign).toBe('center');
    expect(centre(title).x).toBeCloseTo(f.plot.x + f.plot.w / 2, 9);
    expect(title.y + title.h).toBeLessThan(yName.y);

    const legend = texts(elements).filter((t) => t.text.includes('y = x² − 4') || t.text.includes('unit circle'));
    expect(legend.map((t) => [t.text, t.style.stroke])).toEqual([['— y = x² − 4', BLUE], ['- - unit circle', RED]]);
    const lowest = Math.max(...elements.filter((e) => !legend.includes(e as TextElement)).map((e) => e.y + e.h));
    expect(legend[0].y).toBeGreaterThan(Math.max(lowest, f.plot.y + f.plot.h));
    expect(legend[1].y).toBeGreaterThanOrEqual(legend[0].y + legend[0].h);
    expect(legend[0].x).toBe(f.plot.x);
  });

  it('puts a long x-axis name under the right end of the axis', () => {
    const { elements } = build(result({ graphs: [graph({ xLabel: 'time since launch (seconds)' })] }));
    const f = frame(elements);
    const name = textOf(elements, 'time since launch (seconds)');
    expect(name.x + name.w).toBeCloseTo(f.x.end.x, 9);
    expect(name.y).toBeGreaterThan(f.ay);
    for (const l of tickLabels(elements)) expect(overlap(boxOf(l), boxOf(name))).toBe(false);
  });

  it('marks points with a filled dot and a label that keeps clear of it and inside the plot', () => {
    const points = [
      mark(2, 1, 'P'),
      mark(-2, -1),
      mark(4.9, -2, 'close to the right edge', 'blue'),
      mark(-3, 4.9, 'top'),
      mark(20, 20, 'outside the window'),
      mark(NaN, 0, 'not a number'),
    ];
    const { elements, skipped } = build(result({ graphs: [graph({ points })] }));
    expect(skipped).toEqual([]);
    const { plot } = frame(elements);
    const all = dots(elements);
    expect(all).toHaveLength(4);
    for (const d of all) expect(d.style).toMatchObject({ fill: d.style.stroke, strokeWidth: 1, dash: 'solid' });
    expect(all.map((d) => d.style.stroke)).toEqual([RED, RED, BLUE, RED]);
    expect(texts(elements).some((t) => t.text === 'outside the window' || t.text === 'not a number')).toBe(false);

    const labelled: Array<[string, ShapeElement]> = [['P', all[0]], ['close to the right edge', all[2]], ['top', all[3]]];
    for (const [text, dot] of labelled) {
      const label = textOf(elements, text);
      expect(label.style).toMatchObject({ stroke: dot.style.stroke, fontSize: 12 });
      expect(overlap(boxOf(label), renderBounds(dot))).toBe(false);
      expect(rectContainsRect(plot, boxOf(label))).toBe(true);
      // Next to its dot, not somewhere else.
      expect(Math.abs(centre(label).y - centre(dot).y)).toBeLessThan(20);
    }
    // Above-right by default; to the left near the right edge; below near the top.
    const p = textOf(elements, 'P');
    expect(p.x).toBeGreaterThan(centre(all[0]).x);
    expect(p.y + p.h).toBeLessThan(centre(all[0]).y);
    const edge = textOf(elements, 'close to the right edge');
    expect(edge.x + edge.w).toBeLessThan(centre(all[2]).x);
    const top = textOf(elements, 'top');
    expect(top.y).toBeGreaterThan(centre(all[3]).y);
  });

  it('moves a point label off the curve it would cross', () => {
    // y = 4x - 8 climbs steeply through (2, 0): the label goes to the upper left instead of the upper right.
    const { elements } = build(result({ graphs: [graph({ curves: [curve('function', '4x - 8')], points: [mark(2, 0, '(2, 0)')] })] }));
    const label = textOf(elements, '(2, 0)');
    const dot = dots(elements)[0];
    expect(label.x + label.w).toBeLessThan(centre(dot).x);
    expect(label.y + label.h).toBeLessThan(centre(dot).y);
  });

  it('keeps real corners sharp by storing the corner vertex twice', () => {
    const { elements } = build(result({ graphs: [graph({ curves: [curve('function', 'abs(x)')] })] }));
    const { plot } = frame(elements);
    const pts = worldPoints(paths(elements)[0]);
    const corner = pts.filter((p) => Math.abs(p.x - (plot.x + 210)) < 1e-6 && Math.abs(p.y - (plot.y + 150)) < 1e-6);
    expect(corner).toHaveLength(2);
    expect(pts.indexOf(corner[1]) - pts.indexOf(corner[0])).toBe(1);
    // A smooth curve gets no doubled vertices.
    const smooth = worldPoints(paths(build(result({ graphs: [graph({ curves: [curve('function', 'sin(x)')] })] })).elements)[0]);
    expect(smooth.some((p, i) => i > 0 && p.x === smooth[i - 1].x && p.y === smooth[i - 1].y)).toBe(false);
  });

  it('reports a curve that does not compile, and still draws the axes', () => {
    const curves = [
      curve('function', 'foo(x) +'),
      curve('parametric', 'cos(t)', { expr2: ')', label: 'broken circle' }),
      curve('function', 'x^2 + 100', { label: 'way up' }),
    ];
    const { elements, skipped } = build(result({ graphs: [graph({ curves })] }));
    expect(skipped).toEqual([
      'Could not graph "foo(x) +"',
      'Could not graph "broken circle"',
      '"way up" is outside the graph\'s window',
    ]);
    frame(elements);
    expect(paths(elements)).toEqual([]);
    expect(tickLabels(elements).length).toBeGreaterThan(4);
    // No legend entry for something that is not there.
    expect(texts(elements).some((t) => t.text.includes('way up') || t.text.includes('broken circle'))).toBe(false);
  });

  it('pins an axis to the nearer edge when 0 is outside the window, with the labels inside the block', () => {
    // 0 lies left of and below the window: y axis on the left edge, x axis on the bottom edge.
    const low = build(result({ graphs: [graph({ xMin: 2, xMax: 10, yMin: 10, yMax: 50 })] }));
    const f = frame(low.elements);
    expect(f.ax).toBe(f.plot.x);
    expect(f.ay).toBeCloseTo(f.plot.y + GRAPH_H_PX, 9);
    const labels = tickLabels(low.elements);
    expect(labels.map((l) => l.text)).not.toContain('0');
    expect(labels.map((l) => l.text).sort()).toEqual(['10', '10', '2', '20', '30', '4', '40', '50', '6', '8']);
    const beside = labels.filter((l) => l.x + l.w < f.plot.x);
    expect(beside.map((l) => l.text).sort()).toEqual(['10', '20', '30', '40', '50']);
    const under = labels.filter((l) => l.y > f.plot.y + GRAPH_H_PX);
    expect(under.map((l) => l.text).sort()).toEqual(['10', '2', '4', '6', '8']);
    for (const l of labels) {
      expect(rectContainsRect(low.bounds, renderBounds(l))).toBe(true);
      expect(l.x).toBeGreaterThanOrEqual(0);
    }
    // The labels left of the plot are what the block's left edge is made of: the plot moved right for them.
    expect(f.plot.x).toBeGreaterThan(Math.min(...beside.map((l) => l.x)));

    // 0 lies right of and above the window: y axis on the right edge, x axis on the top edge.
    const high = build(result({ graphs: [graph({ xMin: -8, xMax: -2, yMin: -8, yMax: -2 })] }));
    const g = frame(high.elements);
    expect(g.ax).toBeCloseTo(g.plot.x + GRAPH_W_PX, 9);
    expect(g.ay).toBe(g.plot.y);
    const axes = [g.xAxis, g.yAxis].map((a) => renderBounds({ ...a, style: { ...a.style, arrowEnd: 'none' } }));
    for (const l of tickLabels(high.elements)) {
      expect(l.text).not.toBe('0');
      for (const axis of axes) expect(overlap(boxOf(l), axis)).toBe(false);
    }
  });

  it('writes "0" once in a first-quadrant graph, under the corner', () => {
    const { elements } = build(result({ graphs: [graph({ xMin: 0, xMax: 10, yMin: 0, yMax: 50 })] }));
    const f = frame(elements);
    expect([f.ax, f.ay]).toEqual([f.plot.x, f.plot.y + GRAPH_H_PX]);
    const zeros = tickLabels(elements).filter((l) => l.text === '0');
    expect(zeros).toHaveLength(1);
    expect(centre(zeros[0]).x).toBeCloseTo(f.ax, 9);
    expect(zeros[0].y).toBeCloseTo(f.ay + 6, 9);
    expect(tickLabels(elements).map((l) => l.text)).toEqual(expect.arrayContaining(['10', '50']));
  });

  it('drops a tick label that would lie on the other axis', () => {
    // The x axis is pinned to the bottom edge (y = 10) and crosses the y axis there: no room for the y label "10".
    const { elements } = build(result({ graphs: [graph({ yMin: 10, yMax: 50 })] }));
    const f = frame(elements);
    const beside = tickLabels(elements).filter((l) => !xTickLabels(elements, f.ay).includes(l));
    expect(beside.map((l) => l.text).sort()).toEqual(['20', '30', '40', '50']);
    expect(tickMarks(elements).filter((m) => m.h === 0)).toHaveLength(4);
    // The x label at the crossing has room below the plot, where the y axis ends.
    const zero = must(xTickLabels(elements, f.ay).find((l) => l.text === '0'));
    expect(centre(zero).x).toBeCloseTo(f.ax, 9);
  });

  it('keeps the labels of the two axes apart where they meet in a corner', () => {
    // Both axes are pinned, and "100" under the corner is wide enough to reach the "100" beside it.
    const { elements } = build(result({ graphs: [graph({ xMin: 100, xMax: 500, yMin: 100, yMax: 500 })] }));
    const f = frame(elements);
    const labels = tickLabels(elements);
    labels.forEach((l, i) => {
      for (const other of labels.slice(i + 1)) expect(overlap(boxOf(l), boxOf(other))).toBe(false);
    });
    expect(xTickLabels(elements, f.ay).map((l) => l.text)).toContain('100');
    expect(labels.filter((l) => l.text === '100')).toHaveLength(1);
    expect(labels.filter((l) => l.text === '200')).toHaveLength(2);
  });

  it('fits the window to the curves when no y-range is given', () => {
    const g = graph({ xMin: 0, xMax: 4, yMin: 0, yMax: 0, curves: [curve('function', '100x')] });
    const { elements, skipped } = build(result({ graphs: [g] }));
    expect(skipped).toEqual([]);
    const { plot } = frame(elements);
    const pts = worldPoints(paths(elements)[0]);
    // The line fills most of the height.
    expect(Math.max(...pts.map((p) => p.y)) - Math.min(...pts.map((p) => p.y))).toBeGreaterThan(0.8 * plot.h);
    expect(tickLabels(elements).map((l) => l.text)).toContain('400');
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
    solution: 'h(t) = 20t − 4.9t²\nh′(t) = 20 − 9.8t = 0 ⇒ t ≈ 2.04 s\nh(2.04) ≈ 20.4 m\nIt lands when h(t) = 0.',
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
      solution: 'See below.',
      graphs: [graph({ title: 'G1' }), graph({ title: 'G2', curves: [curve('function', 'x')] })],
      diagrams: [diagram([item('rect', 0, 0, 10, 5)], { title: 'D1' }), diagram([item('ellipse', 0, 0, 10, 5)], { title: 'D2' })],
    });
    const { elements } = build(r);
    // Each section starts with (or, for a graph or diagram, is topped by) one of these.
    const heads = ['See below.', 'G1', 'G2', 'D1', 'D2'].map((t) => textOf(elements, t));
    const starts = heads.map((h) => elements.indexOf(h));
    const sectionOf = (i: number): WBElement[] => {
      // Titles come last within their own section.
      if (i === 0) return [elements[0]];
      return elements.slice(starts[i - 1] + 1, starts[i] + 1);
    };
    const bounds = heads.map((_, i) => must(contentBounds(sectionOf(i))));
    for (let i = 1; i < bounds.length; i++) {
      expect(bounds[i].y - (bounds[i - 1].y + bounds[i - 1].h)).toBeCloseTo(SECTION_GAP_PX, 6);
    }
  });

  it('only emits plain, unlocked, unrotated elements with unique ids', () => {
    const { elements, skipped } = build(everything());
    expect(skipped).toEqual(['Could not graph "broken"']);
    expect(new Set(elements.map((e) => e.type))).toEqual(new Set(['text', 'line', 'path', 'rect', 'ellipse', 'diamond']));
    expect(new Set(elements.map((e) => e.id)).size).toBe(elements.length);
    for (const el of elements) {
      expect(el.rotation).toBe(0);
      expect(el.style.opacity).toBe(1);
      expect('locked' in el).toBe(false);
      if (el.type === 'text') expect(el.style).toMatchObject({ fill: 'transparent', fontFamily: 'sans' });
      if (el.type === 'path') expect(el.highlighter).toBe(false);
    }
  });

  it.each(ZOOMS)('survives sanitizeElements unchanged at zoom %s', (zoom) => {
    const { elements } = buildSolveBlock(everything(), { x: 1234.5 / zoom, y: -987 / zoom }, zoom);
    expect(elements.length).toBeGreaterThan(60);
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

    // Below is taken: to the right of the region, one gap away, top edges aligned.
    expect(block.bounds.x).toBeCloseTo(region.x + region.w + REGION_GAP_PX / zoom, 9);
    expect(block.bounds.y).toBeCloseTo(region.y, 9);
    const origin = chooseOrigin(region, { w: block.bounds.w, h: block.bounds.h }, existing, zoom);
    expect(origin.x).toBeCloseTo(block.bounds.x, 9);
    expect(origin.y).toBeCloseTo(block.bounds.y, 9);
    for (const el of existing) expect(rectsIntersect(block.bounds, renderBounds(el))).toBe(false);

    // The same block buildSolveBlock makes there, only moved.
    const direct = buildSolveBlock(everything(), origin, zoom);
    const anonymous = (els: readonly WBElement[]): WBElement[] => els.map((el) => ({ ...el, id: '' }));
    expect(anonymous(block.elements)).toEqual(anonymous(direct.elements));
    expect(block.bounds).toEqual(direct.bounds);
  });

  it('goes straight below the region on an otherwise empty board', () => {
    const block = layoutSolveResult(result({ answer: 'x = 4' }), region, [question], 1);
    expect(block.elements).toHaveLength(1);
    expect(block.bounds.x).toBeCloseTo(region.x, 9);
    expect(block.bounds.y).toBeCloseTo(region.y + region.h + REGION_GAP_PX, 9);
  });

  it('returns an empty block for an empty result', () => {
    const block = layoutSolveResult(result(), region, [question, blocker], 4);
    expect(block.elements).toEqual([]);
    expect(block.skipped).toEqual([]);
    expect(block.bounds).toMatchObject({ w: 0, h: 0 });
    expect(Number.isFinite(block.bounds.x) && Number.isFinite(block.bounds.y)).toBe(true);
  });
});
