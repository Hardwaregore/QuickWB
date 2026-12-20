import { describe, expect, it } from 'vitest';
import { GRAPH_H_PX, GRAPH_W_PX } from '../src/solve/layout';
import { buildSystemPrompt, buildUserContent, SOLVE_SYSTEM_PROMPT, TYPED_TEXT_MAX_CHARS, TYPED_TEXT_MAX_ENTRIES } from '../src/solve/prompt';
import { EMPTY_SOLVE_RESULT, isEmptyResult, sanitizeSolveResult, SOLVE_RESULT_SCHEMA } from '../src/solve/schema';
import { CURVE_KINDS, DEFAULT_SOLVE_OPTIONS, DIAGRAM_ITEM_KINDS, SOLVE_COLORS, SOLVE_LIMITS, type SolveCapture } from '../src/solve/types';

type Json = Record<string, unknown>;

const curve = (over: Json = {}): Json => ({
  kind: 'function',
  expr: 'x^2 - 4',
  expr2: '',
  tMin: 0,
  tMax: 0,
  label: 'y = x² − 4',
  color: 'blue',
  dashed: false,
  ...over,
});

const point = (over: Json = {}): Json => ({ x: 2, y: 0, label: '(2, 0)', color: 'red', ...over });

const graph = (over: Json = {}): Json => ({
  title: 'Parabola',
  xMin: -5,
  xMax: 5,
  yMin: 0,
  yMax: 0,
  xLabel: 'x',
  yLabel: 'y',
  curves: [curve()],
  points: [point()],
  params: [],
  zMin: 0,
  zMax: 0,
  ...over,
});

const item = (over: Json = {}): Json => ({
  kind: 'rect',
  x1: 10,
  y1: 10,
  x2: 60,
  y2: 40,
  text: 'm = 2 kg',
  color: 'ink',
  dashed: false,
  filled: true,
  ...over,
});

const diagram = (over: Json = {}): Json => ({ title: 'Free body', width: 100, height: 70, items: [item()], ...over });

const steps = (text: string, extra: Json = {}): Json[] => [{ title: '', text, math: '', ...extra }];

const full = (over: Json = {}): Json => ({
  problem: 'Solve x² − 4 = 0',
  steps: [
    { title: 'Isolate the square', text: 'Add 4 to both sides.', math: 'x^2 = 4' },
    { title: 'Take roots', text: '', math: 'x = \\pm\\sqrt{4} = \\pm 2' },
  ],
  answer: 'x = ±2',
  annotations: [{ kind: 'note', text: '$x = \\pm 2$', color: 'green', left: 10, top: 20, right: 200, bottom: 60, side: 'right' }],
  drawings: [{ kind: 'pen', frame: 'picture', points: [10, 70, 200, 70], text: '', color: 'red', size: 'medium' }],
  graphs: [graph()],
  diagrams: [diagram()],
  figures: [{ title: 'Parabola', tikz: '\\begin{tikzpicture}\\draw (0,0) -- (1,1);\\end{tikzpicture}' }],
  edits: [
    { action: 'delete', element: 'e2', left: 0, top: 0, right: 0, bottom: 0, text: '', color: 'keep', dx: 0, dy: 0 },
    { action: 'update', element: '', left: 10, top: 20, right: 110, bottom: 60, text: '$x = 2$', color: 'green', dx: -8, dy: 4 },
  ],
  ...over,
});

/** The sanitized first curve / item of a result built around one raw curve / item. */
const cleanCurves = (...curves: unknown[]) => sanitizeSolveResult(full({ graphs: [graph({ curves, points: [] })] })).graphs[0]?.curves ?? [];
const cleanItems = (...items: unknown[]) => sanitizeSolveResult(full({ diagrams: [diagram({ items })] })).diagrams[0]?.items ?? [];

const chars = (...codes: number[]) => String.fromCharCode(...codes);

describe('SOLVE_RESULT_SCHEMA', () => {
  interface Node {
    type?: unknown;
    description?: unknown;
    properties?: Record<string, Node>;
    required?: unknown;
    additionalProperties?: unknown;
    items?: Node;
    enum?: unknown;
  }

  const nodes: { path: string; node: Node }[] = [];
  const walk = (node: Node, path: string) => {
    nodes.push({ path, node });
    for (const [key, child] of Object.entries(node.properties ?? {})) walk(child, `${path}.${key}`);
    if (node.items) walk(node.items, `${path}[]`);
  };
  walk(SOLVE_RESULT_SCHEMA as Node, '$');

  it('stays inside the JSON Schema subset that structured outputs accept', () => {
    const allowedKeys = new Set(['type', 'description', 'properties', 'required', 'additionalProperties', 'items', 'enum']);
    const allowedTypes = new Set(['object', 'array', 'string', 'number', 'boolean']);
    expect(nodes.length).toBeGreaterThan(40);
    for (const { path, node } of nodes) {
      expect(Object.keys(node).filter((k) => !allowedKeys.has(k)), path).toEqual([]);
      expect(allowedTypes.has(node.type as string), `${path}: type ${String(node.type)}`).toBe(true);
      if (node.type === 'object') {
        expect(node.additionalProperties, path).toBe(false);
        expect(node.required, path).toEqual(Object.keys(node.properties ?? {}));
        expect(Object.keys(node.properties ?? {}).length, path).toBeGreaterThan(0);
      } else {
        expect(node.properties, path).toBeUndefined();
      }
      expect(node.type === 'array' ? typeof node.items : 'object', path).toBe('object');
      if (node.enum !== undefined) expect(node.type, path).toBe('string');
    }
    // Plain data: survives the trip into the request body unchanged.
    expect(JSON.parse(JSON.stringify(SOLVE_RESULT_SCHEMA))).toEqual(SOLVE_RESULT_SCHEMA);
  });

  it('names no property after the model’s reasoning', () => {
    const names = nodes.flatMap(({ node }) => Object.keys(node.properties ?? {}));
    expect(names.filter((n) => /reason|think|thought|scratch|chain/i.test(n))).toEqual([]);
  });

  it('offers exactly the kinds and colours of types.ts', () => {
    const enumAt = (path: string) => nodes.find((n) => n.path === path)?.node.enum;
    expect(enumAt('$.graphs[].curves[].kind')).toEqual([...CURVE_KINDS]);
    expect(enumAt('$.diagrams[].items[].kind')).toEqual([...DIAGRAM_ITEM_KINDS]);
    for (const path of ['$.graphs[].curves[].color', '$.graphs[].points[].color', '$.diagrams[].items[].color']) {
      expect(enumAt(path), path).toEqual([...SOLVE_COLORS]);
    }
  });

  it('describes the same fields the sanitizer produces', () => {
    // A value generated from the schema must come out of the sanitizer with the same keys at every level.
    const sample = (node: Node, key = ''): unknown => {
      if (node.type === 'object') return Object.fromEntries(Object.entries(node.properties ?? {}).map(([k, child]) => [k, sample(child, k)]));
      // A drawing's points: two different points (enough for every kind).
      if (node.type === 'array' && key === 'points' && (node.items as Node).type === 'number') return [1, 2, 4, 5];
      if (node.type === 'array') return [sample(node.items as Node)];
      // Second corners differ from first ones, so no generated shape is degenerate.
      if (node.type === 'number') return key === 'x2' || key === 'y2' ? 4 : key === 'x1' || key === 'y1' ? 1 : 5;
      if (node.type === 'boolean') return true;
      // A slider may not be called like a variable.
      return Array.isArray(node.enum) ? node.enum[0] : key === 'name' ? 'a' : 'x';
    };
    const shape = (value: unknown): unknown => {
      if (Array.isArray(value)) return value.map(shape);
      if (typeof value === 'object' && value !== null) return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, shape(v)]));
      return typeof value;
    };
    const generated = sample(SOLVE_RESULT_SCHEMA as Node);
    expect(shape(sanitizeSolveResult(generated))).toEqual(shape(generated));
  });

  it('states the limits that the sanitizer enforces', () => {
    const description = (path: string) => String(nodes.find((n) => n.path === path)?.node.description);
    expect(description('$.graphs')).toContain(`at most ${SOLVE_LIMITS.graphs}`);
    expect(description('$.graphs[].curves')).toContain(`at most ${SOLVE_LIMITS.curvesPerGraph}`);
    expect(description('$.graphs[].points')).toContain(`at most ${SOLVE_LIMITS.pointsPerGraph}`);
    expect(description('$.diagrams')).toContain(`at most ${SOLVE_LIMITS.diagrams}`);
    expect(description('$.diagrams[].items')).toContain(`at most ${SOLVE_LIMITS.itemsPerDiagram}`);
    expect(description('$.steps')).toContain(`at most ${SOLVE_LIMITS.steps}`);
    expect(description('$.annotations')).toContain(`at most ${SOLVE_LIMITS.annotations}`);
    expect(description('$.drawings')).toContain(`at most ${SOLVE_LIMITS.drawings}`);
    expect(description('$.drawings[].points')).toContain(`at most ${SOLVE_LIMITS.pointsPerDrawing}`);
    expect(description('$.figures')).toContain(`at most ${SOLVE_LIMITS.figures}`);
  });
});

describe('sanitizeSolveResult', () => {
  it('passes a well-formed result through unchanged', () => {
    expect(sanitizeSolveResult(full())).toEqual(full());
  });

  it('builds new objects instead of handing the input back', () => {
    const input = full();
    const result = sanitizeSolveResult(input);
    expect(result).not.toBe(input);
    expect(result.graphs).not.toBe(input.graphs);
    expect(result.graphs[0].curves[0]).not.toBe((input.graphs as Json[])[0].curves);
    (input.graphs as Json[]).length = 0;
    expect(result.graphs).toHaveLength(1);
  });

  it('gives the empty result for anything that is not an object', () => {
    const inputs: unknown[] = [null, undefined, 'x = 4', '', 42, NaN, true, [], [full()], () => full(), Symbol('s'), 10n];
    for (const input of inputs) {
      const result = sanitizeSolveResult(input);
      expect(result).toEqual(EMPTY_SOLVE_RESULT);
      expect(isEmptyResult(result)).toBe(true);
    }
  });

  it('gives a fresh empty result each time', () => {
    const a = sanitizeSolveResult(null);
    expect(a).not.toBe(EMPTY_SOLVE_RESULT);
    expect(a.graphs).not.toBe(sanitizeSolveResult(null).graphs);
  });

  it('survives wrong types in every position', () => {
    const wrongTypes = {
      problem: 5,
      answer: { text: 'x' },
      steps: 'none',
      solution: ['a', 'b'],
      annotations: [7, 'x', [], { text: 3 }],
      drawings: { 0: { kind: 'pen' } },
      graphs: 'none',
      diagrams: { length: 2, 0: diagram() },
      figures: [{ tikz: 5 }, null],
    };
    expect(sanitizeSolveResult(wrongTypes)).toEqual(EMPTY_SOLVE_RESULT);
    const junk: unknown[] = [null, undefined, 7, 'x', true, [], [[]], {}, { kind: 'function' }, { curves: 'x', points: 3 }];
    expect(sanitizeSolveResult({ graphs: junk, diagrams: junk })).toEqual(EMPTY_SOLVE_RESULT);
    expect(sanitizeSolveResult({ graphs: [graph({ curves: junk, points: 'no' })], diagrams: [diagram({ items: junk })] })).toEqual(EMPTY_SOLVE_RESULT);

    const result = sanitizeSolveResult(
      full({
        graphs: [
          graph({
            title: 7,
            xMin: '−5',
            xMax: null,
            xLabel: {},
            yLabel: [],
            curves: [curve({ label: 3, color: 9, dashed: 'yes', tMin: 'a' })],
            points: [point({ x: '2', y: [], label: null, color: {} })],
          }),
        ],
        diagrams: [diagram({ title: false, items: [item({ text: 12, color: null, dashed: 1, filled: 'true' })] })],
      }),
    );
    expect(result.graphs[0]).toEqual({
      title: '',
      xMin: 0,
      xMax: 0,
      yMin: 0,
      yMax: 0,
      xLabel: '',
      yLabel: '',
      curves: [{ kind: 'function', expr: 'x^2 - 4', expr2: '', tMin: 0, tMax: 0, label: '', color: 'ink', dashed: false }],
      points: [{ x: 0, y: 0, label: '', color: 'ink' }],
      params: [],
      zMin: 0,
      zMax: 0,
    });
    expect(result.diagrams[0]).toEqual({
      title: '',
      width: 100,
      height: 70,
      items: [{ kind: 'rect', x1: 10, y1: 10, x2: 60, y2: 40, text: '', color: 'ink', dashed: false, filled: false }],
    });
  });

  it('never throws, even on input no JSON parser would produce', () => {
    const throwing = {
      get problem(): string {
        throw new Error('boom');
      },
    };
    expect(sanitizeSolveResult(throwing)).toEqual(EMPTY_SOLVE_RESULT);
    const hostile = new Proxy(
      {},
      {
        getOwnPropertyDescriptor() {
          throw new Error('boom');
        },
      },
    );
    expect(sanitizeSolveResult(hostile)).toEqual(EMPTY_SOLVE_RESULT);
    const nested = {
      get curves(): unknown[] {
        throw new Error('boom');
      },
    };
    expect(sanitizeSolveResult(full({ graphs: [nested] }))).toEqual(EMPTY_SOLVE_RESULT);
  });

  it('is idempotent', () => {
    const messy = full({
      problem: `  ${'p'.repeat(1000)}`,
      steps: steps(`a\r\n\r\n\r\n\r\nb${chars(0, 7)}`, { title: ' Step 2: **Go** ', math: '$$x &= 1 \\\\ y &= 2$$' }),
      drawings: [{ kind: 'Pen', frame: 'figure', points: [-5, 2, 900, 900, 3, 'x'], text: 'drop', color: 'Grey', size: 'huge' }],
      graphs: [graph({ xMin: -1e300, curves: [curve({ kind: 'POLAR', expr: ' 2cos(t) ', expr2: 'junk', tMax: Infinity, color: 'Grey' })] })],
      diagrams: [diagram({ items: [item({ kind: 'DOT', x1: 500, y1: -3, x2: 9, filled: true })] })],
    });
    const once = sanitizeSolveResult(messy);
    expect(sanitizeSolveResult(once)).toEqual(once);
    expect(sanitizeSolveResult(JSON.parse(JSON.stringify(once)))).toEqual(once);
  });

  describe('strings', () => {
    it('removes control characters but keeps newlines and tabs in the solution', () => {
      const dirty = `x = 1${chars(0, 1, 8, 11, 12, 27, 127, 0x85, 0x9f)}\n\ty = 2`;
      expect(sanitizeSolveResult(full({ steps: steps(dirty) })).steps[0].text).toBe('x = 1\n\ty = 2');
    });

    it('unifies line endings', () => {
      const result = sanitizeSolveResult(full({ steps: steps(`a\r\nb\rc\nd${chars(0x2028)}e${chars(0x2029)}f`) }));
      expect(result.steps[0].text).toBe('a\nb\nc\nd\ne\nf');
    });

    it('collapses runs of blank lines and trims', () => {
      expect(sanitizeSolveResult(full({ steps: steps('\n\n  a\n\n\n\n\n\nb\n\nc  \n\n') })).steps[0].text).toBe('a\n\nb\n\nc');
    });

    it('folds the single-line fields onto one line', () => {
      const result = sanitizeSolveResult(
        full({
          problem: ' Solve\nthis\r\nnow\t! ',
          answer: 'x = 1\n\ny = 2',
          graphs: [
            graph({ title: 'a\nb', xLabel: 't\n(s)', yLabel: 'v\t(m/s)', curves: [curve({ label: 'y =\nx' })], points: [point({ label: '(1,\n2)' })] }),
          ],
          diagrams: [diagram({ title: 'c\nd' })],
        }),
      );
      expect(result.problem).toBe('Solve this now !');
      expect(result.answer).toBe('x = 1 y = 2');
      expect(result.graphs[0]).toMatchObject({ title: 'a b', xLabel: 't (s)', yLabel: 'v (m/s)' });
      expect(result.graphs[0].curves[0].label).toBe('y = x');
      expect(result.graphs[0].points[0].label).toBe('(1, 2)');
      expect(result.diagrams[0].title).toBe('c d');
    });

    it('lets a diagram label keep its lines', () => {
      expect(cleanItems(item({ text: ' Block\r\nm = 2 kg ' }))[0].text).toBe('Block\nm = 2 kg');
    });

    it('cuts every field to its limit and marks the cut', () => {
      const long = 'é'.repeat(20_000);
      const result = sanitizeSolveResult(
        full({
          problem: long,
          answer: long,
          steps: steps(long, { title: long }),
          annotations: [{ text: long, left: 0, top: 0, right: 1, bottom: 1 }],
          graphs: [graph({ title: long, xLabel: long, yLabel: long, curves: [curve({ label: long })], points: [point({ label: long })] })],
          diagrams: [diagram({ title: long, items: [item({ text: long })] })],
        }),
      );
      const cut = (n: number) => `${'é'.repeat(n - 1)}…`;
      expect(result.problem).toBe(cut(SOLVE_LIMITS.problemChars));
      expect(result.answer).toBe(cut(SOLVE_LIMITS.answerChars));
      expect(result.steps[0]).toEqual({ title: cut(SOLVE_LIMITS.stepTitleChars), text: cut(SOLVE_LIMITS.stepTextChars), math: '' });
      expect(result.annotations[0].text).toBe(cut(SOLVE_LIMITS.annotationChars));
      const label = cut(SOLVE_LIMITS.labelChars);
      expect(result.graphs[0]).toMatchObject({ title: label, xLabel: label, yLabel: label });
      expect(result.graphs[0].curves[0].label).toBe(label);
      expect(result.graphs[0].points[0].label).toBe(label);
      expect(result.diagrams[0].title).toBe(label);
      expect(result.diagrams[0].items[0].text).toBe(label);
    });

    it('leaves a string of exactly the limit alone', () => {
      const exact = 'a'.repeat(SOLVE_LIMITS.problemChars);
      expect(sanitizeSolveResult(full({ problem: exact })).problem).toBe(exact);
    });

    it('never leaves half a surrogate pair behind', () => {
      const high = chars(0xd83d);
      const low = chars(0xde00);
      // Unpaired halves, as a "\ud83d" escape in the model's JSON would produce.
      expect(sanitizeSolveResult(full({ answer: `a${high}b${low}c` })).answer).toBe('abc');
      expect(sanitizeSolveResult(full({ answer: `ok ${high}${low}` })).answer).toBe(`ok ${high}${low}`);
      // A cut that lands in the middle of a pair drops the whole character.
      const emoji = `${high}${low}`.repeat(SOLVE_LIMITS.labelChars);
      const label = sanitizeSolveResult(full({ diagrams: [diagram({ title: emoji })] })).diagrams[0].title;
      expect(label.length).toBeLessThanOrEqual(SOLVE_LIMITS.labelChars);
      expect(label.endsWith('…')).toBe(true);
      expect(/\p{Cs}/u.test(label)).toBe(false);
    });
  });

  describe('numbers', () => {
    it('turns everything that is not a finite number into 0', () => {
      const bad: unknown[] = [NaN, Infinity, -Infinity, '3', null, undefined, true, [4], { valueOf: () => 4 }, 5n];
      for (const value of bad) {
        const g = sanitizeSolveResult(full({ graphs: [graph({ xMin: value, yMax: value, points: [point({ x: value, y: value })] })] })).graphs[0];
        expect([g.xMin, g.yMax, g.points[0].x, g.points[0].y], String(value)).toEqual([0, 0, 0, 0]);
      }
    });

    it('keeps ordinary values, including tiny and negative ones', () => {
      const g = sanitizeSolveResult(full({ graphs: [graph({ xMin: -2.5, xMax: 6.02e23, yMin: 1e-34, yMax: 3 })] })).graphs[0];
      expect([g.xMin, g.xMax, g.yMin, g.yMax]).toEqual([-2.5, 6.02e23, 1e-34, 3]);
    });

    it('normalizes -0 and clamps magnitudes that would overflow later arithmetic', () => {
      const g = sanitizeSolveResult(full({ graphs: [graph({ xMin: -1.7e308, xMax: 1.7e308, yMin: -0, yMax: 0 })] })).graphs[0];
      expect(Object.is(g.yMin, 0)).toBe(true);
      expect(Number.isFinite(g.xMax - g.xMin)).toBe(true);
      expect(g.xMin).toBe(-g.xMax);
    });
  });

  describe('enums and booleans', () => {
    it('reads kinds case-insensitively and tolerates separators', () => {
      const kinds = cleanCurves(
        curve({ kind: 'FUNCTION' }),
        curve({ kind: ' Polar ' }),
        curve({ kind: 'function-of-y' }),
        curve({ kind: 'Function Of Y' }),
      ).map((c) => c.kind);
      expect(kinds).toEqual(['function', 'polar', 'function_of_y', 'function_of_y']);
      expect(cleanItems(item({ kind: 'Double-Arrow', x2: 30 }), item({ kind: 'ELLIPSE' })).map((i) => i.kind)).toEqual(['double_arrow', 'ellipse']);
    });

    it('drops curves and items of an unknown kind', () => {
      const names = ['spiral', '', 'functions', 'toString', '__proto__', 'constructor'];
      const unknown: unknown[] = [...names, 3, null, undefined, ['function'], { kind: 'function' }];
      for (const kind of unknown) {
        expect(cleanCurves(curve({ kind })), String(kind)).toEqual([]);
        expect(cleanItems(item({ kind })), String(kind)).toEqual([]);
      }
      const noKind = curve();
      delete noKind.kind;
      expect(cleanCurves(noKind)).toEqual([]);
    });

    it('accepts every kind and colour the schema offers', () => {
      for (const kind of CURVE_KINDS) expect(cleanCurves(curve({ kind, expr: 'x^2 + y^2 = t', expr2: 't' }))[0].kind).toBe(kind);
      for (const kind of DIAGRAM_ITEM_KINDS) expect(cleanItems(item({ kind }))[0].kind).toBe(kind);
      for (const color of SOLVE_COLORS) expect(cleanCurves(curve({ color }))[0].color).toBe(color);
    });

    it('reads colours case-insensitively and falls back to ink', () => {
      const colorOf = (color: unknown) => cleanCurves(curve({ color }))[0].color;
      expect(colorOf('RED')).toBe('red');
      expect(colorOf(' Purple ')).toBe('purple');
      expect(colorOf('grey')).toBe('gray');
      expect(colorOf('Grey')).toBe('gray');
      for (const color of ['chartreuse', '#ff0000', 'url(javascript:alert(1))', '', 3, null, undefined, ['red'], 'constructor']) {
        expect(colorOf(color), String(color)).toBe('ink');
      }
    });

    it('treats only the boolean true as true', () => {
      for (const value of ['true', 1, 'yes', {}, [], null, undefined, false]) {
        expect(cleanCurves(curve({ dashed: value }))[0].dashed, String(value)).toBe(false);
        expect(cleanItems(item({ dashed: value, filled: value }))[0]).toMatchObject({ dashed: false, filled: false });
      }
      expect(cleanCurves(curve({ dashed: true }))[0].dashed).toBe(true);
      expect(cleanItems(item({ dashed: true, filled: true }))[0]).toMatchObject({ dashed: true, filled: true });
    });
  });

  describe('arrays', () => {
    it('cuts every list to its limit, keeping the first entries', () => {
      const many = <T>(n: number, make: (i: number) => T) => Array.from({ length: n }, (_, i) => make(i));
      const result = sanitizeSolveResult(
        full({
          graphs: many(50, (i) =>
            graph({ title: `g${i}`, curves: many(100, (j) => curve({ label: `c${j}` })), points: many(500, (j) => point({ label: `p${j}` })) }),
          ),
          diagrams: many(50, (i) => diagram({ title: `d${i}`, items: many(1000, (j) => item({ text: `i${j}` })) })),
        }),
      );
      expect(result.graphs.map((g) => g.title)).toEqual(['g0', 'g1', 'g2', 'g3']);
      expect(result.diagrams.map((d) => d.title)).toEqual(['d0', 'd1', 'd2']);
      for (const g of result.graphs) {
        expect(g.curves).toHaveLength(SOLVE_LIMITS.curvesPerGraph);
        expect(g.points).toHaveLength(SOLVE_LIMITS.pointsPerGraph);
        expect(g.curves[7].label).toBe('c7');
        expect(g.points[23].label).toBe('p23');
      }
      for (const d of result.diagrams) {
        expect(d.items).toHaveLength(SOLVE_LIMITS.itemsPerDiagram);
        expect(d.items[79].text).toBe('i79');
      }
    });

    it('does not let rejected entries use up the limit', () => {
      const curves = [null, 'x', curve({ kind: 'nope' }), curve({ expr: '' }), ...Array.from({ length: 8 }, (_, i) => curve({ label: `ok${i}` }))];
      expect(cleanCurves(...curves).map((c) => c.label)).toEqual(['ok0', 'ok1', 'ok2', 'ok3', 'ok4', 'ok5', 'ok6', 'ok7']);
    });

    it('copes with enormous arrays of junk quickly', () => {
      const junk: unknown[] = new Array(2_000_000).fill(0);
      const started = performance.now();
      expect(sanitizeSolveResult({ answer: 'x', graphs: junk, diagrams: [diagram({ items: junk })] })).toEqual({ ...EMPTY_SOLVE_RESULT, answer: 'x' });
      // A sparse array claims a huge length without holding anything; the scan must not walk all of it.
      expect(sanitizeSolveResult(full({ graphs: new Array(200_000_000) })).graphs).toEqual([]);
      expect(performance.now() - started).toBeLessThan(1000);
    });

    it('treats array-likes and nested arrays as not-a-list / not-an-entry', () => {
      expect(sanitizeSolveResult(full({ graphs: { 0: graph(), length: 1 } })).graphs).toEqual([]);
      expect(sanitizeSolveResult(full({ graphs: [[graph()]] })).graphs).toEqual([]);
    });
  });

  describe('graphs', () => {
    it('drops curves without an expression', () => {
      expect(cleanCurves(curve({ expr: '' }), curve({ expr: '   \n ' }), curve({ expr: 5 }), curve({ expr: null }))).toEqual([]);
    });

    it('needs both expressions for a parametric curve, and only then keeps expr2', () => {
      expect(cleanCurves(curve({ kind: 'parametric', expr: 'cos(t)', expr2: '' }))).toEqual([]);
      expect(cleanCurves(curve({ kind: 'parametric', expr: '', expr2: 'sin(t)' }))).toEqual([]);
      const [parametric, plain] = cleanCurves(
        curve({ kind: 'parametric', expr: ' cos(t) ', expr2: ' sin(t)\n', tMin: 0, tMax: 6.28 }),
        curve({ kind: 'function', expr2: 'leftover', tMin: 3, tMax: 9 }),
      );
      expect(parametric).toMatchObject({ expr: 'cos(t)', expr2: 'sin(t)', tMin: 0, tMax: 6.28 });
      expect(plain).toMatchObject({ expr: 'x^2 - 4', expr2: '', tMin: 0, tMax: 0 });
      expect(cleanCurves(curve({ kind: 'polar', expr: '2cos(t)', expr2: 'x', tMin: -1, tMax: 4 }))[0]).toMatchObject({ expr2: '', tMin: -1, tMax: 4 });
    });

    it('drops an over-long expression rather than plotting a truncated one', () => {
      const atLimit = '1+'.repeat(SOLVE_LIMITS.exprChars / 2 - 1) + 'x1';
      expect(atLimit).toHaveLength(SOLVE_LIMITS.exprChars);
      expect(cleanCurves(curve({ expr: atLimit }))[0].expr).toBe(atLimit);
      expect(cleanCurves(curve({ expr: `${atLimit}0` }))).toEqual([]);
      expect(cleanCurves(curve({ kind: 'parametric', expr: 't', expr2: `${atLimit}0` }))).toEqual([]);
    });

    it('strips control characters and line breaks from expressions', () => {
      expect(cleanCurves(curve({ expr: `x^2${chars(0)}\n+ 1\t- x${chars(27)}` }))[0].expr).toBe('x^2 + 1 - x');
    });

    it('drops a graph with nothing on it but keeps one that only marks points', () => {
      expect(sanitizeSolveResult(full({ graphs: [graph({ curves: [], points: [] })] })).graphs).toEqual([]);
      expect(sanitizeSolveResult(full({ graphs: [graph({ curves: [curve({ kind: 'x' })], points: 'none' })] })).graphs).toEqual([]);
      const onlyPoints = sanitizeSolveResult(full({ graphs: [graph({ curves: [] })] })).graphs;
      expect(onlyPoints).toHaveLength(1);
      expect(onlyPoints[0].points).toEqual([point()]);
    });

    it('leaves judging the view window to the plotter', () => {
      const g = sanitizeSolveResult(full({ graphs: [graph({ xMin: 5, xMax: -5, yMin: 2, yMax: 2 })] })).graphs[0];
      expect([g.xMin, g.xMax, g.yMin, g.yMax]).toEqual([5, -5, 2, 2]);
    });
  });

  describe('diagrams', () => {
    it('drops a diagram without a usable size', () => {
      for (const size of [0, -100, NaN, Infinity, -Infinity, '100', null, undefined]) {
        expect(sanitizeSolveResult(full({ diagrams: [diagram({ width: size })] })).diagrams, `width ${String(size)}`).toEqual([]);
        expect(sanitizeSolveResult(full({ diagrams: [diagram({ height: size })] })).diagrams, `height ${String(size)}`).toEqual([]);
      }
    });

    it('drops a diagram with no drawable item', () => {
      expect(sanitizeSolveResult(full({ diagrams: [diagram({ items: [] })] })).diagrams).toEqual([]);
      const undrawable = [item({ kind: 'blob' }), item({ kind: 'text', text: '' })];
      expect(sanitizeSolveResult(full({ diagrams: [diagram({ items: undrawable })] })).diagrams).toEqual([]);
      const noItems = diagram();
      delete noItems.items;
      expect(sanitizeSolveResult(full({ diagrams: [noItems] })).diagrams).toEqual([]);
    });

    it('keeps every coordinate inside the diagram box', () => {
      const [line] = cleanItems(item({ kind: 'arrow', x1: -50, y1: 1e99, x2: 1e300, y2: -Infinity }));
      expect(line).toMatchObject({ x1: 0, y1: 70, x2: 100, y2: 0 });
      const [box] = cleanItems(item({ x1: 90, y1: 60, x2: 130, y2: 95 }));
      expect(box).toMatchObject({ x1: 90, y1: 60, x2: 100, y2: 70 });
    });

    it('pins text and dots to their single point', () => {
      const [label, dot] = cleanItems(
        item({ kind: 'text', x1: 5, y1: 6, x2: 80, y2: 90 }),
        item({ kind: 'dot', x1: 7, y1: 8, x2: NaN, y2: 'x', text: '' }),
      );
      expect(label).toMatchObject({ kind: 'text', x1: 5, y1: 6, x2: 5, y2: 6 });
      expect(dot).toMatchObject({ kind: 'dot', x1: 7, y1: 8, x2: 7, y2: 8, text: '' });
    });

    it('fills only the closed shapes', () => {
      const filled = Object.fromEntries(DIAGRAM_ITEM_KINDS.map((kind) => [kind, cleanItems(item({ kind, filled: true }))[0].filled]));
      expect(filled).toEqual({ rect: true, ellipse: true, diamond: true, line: false, arrow: false, double_arrow: false, text: false, dot: false });
    });

    it('drops items with nothing to draw', () => {
      const degenerate = [
        item({ kind: 'text', text: '  \n ' }),
        item({ kind: 'rect', x2: 10 }),
        item({ kind: 'ellipse', y2: 10 }),
        item({ kind: 'diamond', x1: 200, x2: 300 }),
        item({ kind: 'line', x2: 10, y2: 10 }),
        item({ kind: 'arrow', x1: -5, y1: -5, x2: -1, y2: -9 }),
      ];
      expect(cleanItems(...degenerate)).toEqual([]);
      // A flat line and an unlabelled dot are still something to draw.
      expect(cleanItems(item({ kind: 'line', y2: 10 }), item({ kind: 'dot', text: '' }))).toHaveLength(2);
    });
  });

  describe('prototype-pollution-shaped input', () => {
    it('ignores __proto__ / constructor keys and copies no unknown key', () => {
      const parsed: unknown = JSON.parse(
        `{"__proto__": {"answer": "pwned", "polluted": true}, "constructor": {"prototype": {"polluted": true}}, "prototype": {"polluted": true},
          "answer": "x = 4", "extra": "nope",
          "graphs": [{"__proto__": {"polluted": true}, "extra": 1,
            "curves": [{"kind": "function", "expr": "x", "__proto__": {"polluted": true}, "onclick": "alert(1)"}],
            "points": [{"x": 1, "y": 2, "__proto__": {"label": "pwned"}}]}],
          "diagrams": [{"width": 10, "height": 10, "items": [{"kind": "dot", "x1": 1, "y1": 1, "constructor": {"prototype": {"polluted": true}}}]}]}`,
      );
      const result = sanitizeSolveResult(parsed);
      expect(({} as Json).polluted).toBeUndefined();
      expect(result.answer).toBe('x = 4');
      expect(Object.keys(result)).toEqual(['problem', 'steps', 'answer', 'annotations', 'drawings', 'graphs', 'diagrams', 'figures', 'edits']);
      expect(Object.keys(result.graphs[0])).toEqual(['title', 'xMin', 'xMax', 'yMin', 'yMax', 'zMin', 'zMax', 'xLabel', 'yLabel', 'curves', 'points', 'params']);
      expect(Object.keys(result.graphs[0].curves[0])).toEqual(['kind', 'expr', 'expr2', 'tMin', 'tMax', 'label', 'color', 'dashed']);
      expect(result.graphs[0].points[0]).toEqual({ x: 1, y: 2, label: '', color: 'ink' });
      expect(Object.keys(result.diagrams[0].items[0])).toEqual(['kind', 'x1', 'y1', 'x2', 'y2', 'text', 'color', 'dashed', 'filled']);
      const [g] = result.graphs;
      const [d] = result.diagrams;
      const everything: object[] = [result, g, g.curves[0], g.points[0], d, d.items[0]];
      for (const o of everything) {
        expect(Object.getPrototypeOf(o)).toBe(Object.prototype);
        expect(Object.hasOwn(o, '__proto__')).toBe(false);
      }
    });

    it('reads own properties only, never inherited ones', () => {
      const inherited: unknown = Object.create(full());
      expect(sanitizeSolveResult(inherited)).toEqual(EMPTY_SOLVE_RESULT);
      const viaProto: unknown = JSON.parse('{"__proto__": {"kind": "function", "expr": "x"}}');
      expect(cleanCurves(viaProto, Object.create(curve()))).toEqual([]);
      // With a polluted Object.prototype in the page, missing fields still come out as defaults.
      const proto = Object.prototype as Json;
      proto.answer = 'pwned';
      proto.expr2 = 'pwned';
      try {
        const result = sanitizeSolveResult({ solution: 'ok', graphs: [{ curves: [{ kind: 'parametric', expr: 't' }], points: [{}] }] });
        expect(result.answer).toBe('');
        expect(result.graphs[0].curves).toEqual([]);
      } finally {
        delete proto.answer;
        delete proto.expr2;
      }
    });
  });
});

describe('isEmptyResult', () => {
  it('is true when there is nothing to draw, whatever the restated problem says', () => {
    expect(isEmptyResult(EMPTY_SOLVE_RESULT)).toBe(true);
    expect(isEmptyResult({ ...EMPTY_SOLVE_RESULT, problem: 'Solve x' })).toBe(true);
  });

  it('is false as soon as any one part has content', () => {
    const clean = sanitizeSolveResult(full());
    expect(isEmptyResult({ ...EMPTY_SOLVE_RESULT, answer: 'x = 4' })).toBe(false);
    expect(isEmptyResult({ ...EMPTY_SOLVE_RESULT, steps: clean.steps })).toBe(false);
    expect(isEmptyResult({ ...EMPTY_SOLVE_RESULT, annotations: clean.annotations })).toBe(false);
    expect(isEmptyResult({ ...EMPTY_SOLVE_RESULT, drawings: clean.drawings })).toBe(false);
    expect(isEmptyResult({ ...EMPTY_SOLVE_RESULT, figures: clean.figures })).toBe(false);
    expect(isEmptyResult({ ...EMPTY_SOLVE_RESULT, graphs: clean.graphs })).toBe(false);
    expect(isEmptyResult({ ...EMPTY_SOLVE_RESULT, diagrams: clean.diagrams })).toBe(false);
  });

  it('sees through a result whose graphs and diagrams all get dropped', () => {
    const hollow = sanitizeSolveResult({
      problem: 'p',
      graphs: [graph({ curves: [], points: [] })],
      diagrams: [diagram({ items: [item({ kind: 'text', text: '' })] })],
    });
    expect(isEmptyResult(hollow)).toBe(true);
  });
});

describe('buildUserContent', () => {
  const capture = (typedText: string[], imageBase64 = 'iVBORw0KGgo='): SolveCapture => ({
    imageBase64,
    mediaType: 'image/png',
    width: 800,
    height: 600,
    typedText,
  });
  const textOf = (typedText: string[]) => {
    const block = buildUserContent(capture(typedText))[1];
    return block.type === 'text' ? block.text : '';
  };
  const REQUEST = 'This is the area I highlighted on my whiteboard. Solve it.';
  const HEADING = 'Typed text in the area, exactly as entered:';

  it('puts the image first, then exactly one text block', () => {
    expect(buildUserContent(capture([]))).toEqual([
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'iVBORw0KGgo=' } },
      { type: 'text', text: REQUEST },
    ]);
  });

  it('sends bare base64 even if a data: URL slipped in', () => {
    const [image] = buildUserContent(capture([], 'data:image/png;base64,iVBORw0KGgo='));
    expect(image).toMatchObject({ source: { data: 'iVBORw0KGgo=' } });
  });

  it('lists typed text numbered, trimmed, with continuation lines indented', () => {
    expect(textOf(['  2x + 3 = 11 ', 'Find x.\r\nThen check it.\n\nDone'])).toBe(
      `${REQUEST}\n\n${HEADING}\n1. 2x + 3 = 11\n2. Find x.\n   Then check it.\n   \n   Done`,
    );
  });

  it('skips empty entries without leaving gaps in the numbering', () => {
    expect(textOf(['', 'a', ' \n\t ', 'b'])).toBe(`${REQUEST}\n\n${HEADING}\n1. a\n2. b`);
    expect(textOf(['', '   ', '\n'])).toBe(REQUEST);
  });

  it('stops at the entry limit and says so', () => {
    const entries = Array.from({ length: TYPED_TEXT_MAX_ENTRIES + 5 }, (_, i) => `e${i + 1}`);
    const lines = textOf(entries).split('\n');
    expect(lines.slice(-2)).toEqual([`${TYPED_TEXT_MAX_ENTRIES}. e${TYPED_TEXT_MAX_ENTRIES}`, '(more typed text omitted)']);
    expect(textOf(entries.slice(0, TYPED_TEXT_MAX_ENTRIES)).endsWith(`${TYPED_TEXT_MAX_ENTRIES}. e${TYPED_TEXT_MAX_ENTRIES}`)).toBe(true);
    // Only trailing blanks after the limit: nothing was omitted.
    expect(textOf([...entries.slice(0, TYPED_TEXT_MAX_ENTRIES), ' ', '']).endsWith(`. e${TYPED_TEXT_MAX_ENTRIES}`)).toBe(true);
  });

  it('stops at the character budget, cutting the entry that crosses it', () => {
    const text = textOf(['a'.repeat(TYPED_TEXT_MAX_CHARS - 10), 'b'.repeat(50), 'never shown']);
    expect(text.endsWith(`\n2. ${'b'.repeat(10)}…\n(more typed text omitted)`)).toBe(true);
    expect(text).not.toContain('never shown');
    // An entry that ends exactly on the budget is complete; only a further one is "omitted".
    expect(textOf(['a'.repeat(TYPED_TEXT_MAX_CHARS)]).endsWith('a')).toBe(true);
    expect(textOf(['a'.repeat(TYPED_TEXT_MAX_CHARS), 'b']).endsWith(`${'a'.repeat(20)}\n(more typed text omitted)`)).toBe(true);
  });

  it('never cuts through a surrogate pair', () => {
    const emoji = String.fromCodePoint(0x1f600);
    const text = textOf([`${'a'.repeat(TYPED_TEXT_MAX_CHARS - 1)}${emoji}${emoji}`]);
    expect(/\p{Cs}/u.test(text)).toBe(false);
    expect(text.endsWith('a…\n(more typed text omitted)')).toBe(true);
  });
});

describe('SOLVE_SYSTEM_PROMPT', () => {
  it('tells the model the same limits the sanitizer enforces', () => {
    const { graphs, curvesPerGraph, pointsPerGraph, diagrams, itemsPerDiagram } = SOLVE_LIMITS;
    expect(SOLVE_SYSTEM_PROMPT).toContain(`at most ${graphs} graphs with ${curvesPerGraph} curves and ${pointsPerGraph} points each`);
    expect(SOLVE_SYSTEM_PROMPT).toContain(`at most ${diagrams} diagrams with ${itemsPerDiagram} items each`);
  });

  it('states the aspect ratio the graphs are really drawn at', () => {
    expect(GRAPH_W_PX / GRAPH_H_PX).toBeCloseTo(7 / 5, 10);
    expect(SOLVE_SYSTEM_PROMPT).toContain('7 wide by 5 high');
  });

  it('names every result field and every curve kind', () => {
    const everything = buildSystemPrompt(DEFAULT_SOLVE_OPTIONS, { annotate: true, figures: true });
    for (const field of Object.keys(EMPTY_SOLVE_RESULT)) expect(everything).toContain(`"${field}"`);
    for (const kind of CURVE_KINDS) expect(SOLVE_SYSTEM_PROMPT).toContain(`"${kind}"`);
  });
});
