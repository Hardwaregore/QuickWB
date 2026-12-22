// Fixtures of the solve core (QuickWBTests/SolveCore*Tests.swift): every call of the pure solve modules that the web
// app's own tests make, with what it gave, then seeded random ones: hostile answers, broken JSON, layouts on boards.
// Written with the math engine loaded and the fixed measurer.
// Each file is [table, [name, args, result][]]:
//   solve-text      schemas, prompts, JSON repair, LaTeX, vision, thinking
//   solve-sanitize  sanitizeSolveResult (with isEmptyResult of what it gave)
//   solve-layout    layout, markup, edits and graphs of the tests
//   solve-random    layout and markup on random boards
//   solve-edits     edits, graphs and placing on them
import { onCall, runTests, WRAPPED } from './solverecord.mjs';
const { rng, writeFixture } = await import('./lib.mjs');
const { loadMath } = await import('../../../../src/math/engine.ts');
await loadMath();
const m = Object.assign({}, ...(await Promise.all(WRAPPED.map((name) => import(`../../../../src/solve/${name}.ts`)))));
const { createImage, createLine, createPath, createShape, createText, defaultPrefs, styleForTool } = await import('../../../../src/core/elements.ts');
const T = await import('../../../../src/solve/types.ts');
const raw = String.raw;

// ------------------------------------------------------------ encoding
/** One fixture. Paragraphs of long strings, and styles, are kept once in `table` and named by their place in it. */
class Fixture {
  table = [];
  places = new Map();
  records = [];
  seen = new Set();
  skipped = 0;

  place(v) {
    const key = JSON.stringify(v);
    if (!this.places.has(key)) this.places.set(key, this.table.push(v) - 1);
    return this.places.get(key);
  }

  text(s) {
    if (!s.isWellFormed()) throw new Error('half a surrogate pair');
    if (s.length <= 200) return s;
    // A run of one unit is written as such.
    for (let n = 1; n <= 12; n++) {
      const unit = s.slice(0, n);
      if (unit.isWellFormed() && s === unit.repeat(Math.ceil(s.length / n)).slice(0, s.length)) return { $r: [unit, s.length] };
    }
    return { $s: s.split('\n').map((line) => this.place(line)) };
  }

  enc(v) {
    if (typeof v === 'string') return this.text(v);
    if (typeof v === 'number') return Number.isFinite(v) ? v : { $n: String(v) };
    if (v === undefined || v === null || typeof v === 'boolean') return v ?? null;
    if (Array.isArray(v)) {
      const first = v.length > 400 && JSON.stringify(v[0]);
      return first && v.every((x) => JSON.stringify(x) === first) ? { $l: [this.enc(v[0]), v.length] } : v.map((x) => this.enc(x));
    }
    if (v instanceof Map) return this.enc(Object.fromEntries(v));
    if (typeof v !== 'object' || Object.getPrototypeOf(v) !== Object.prototype) throw new Error(typeof v);
    return Object.fromEntries(Object.entries(v).filter(([, x]) => x !== undefined && typeof x !== 'function').map(([k, x]) => [k, k === 'style' && x ? { $o: this.place(x) } : this.enc(x)]));
  }

  add(name, args, result) {
    let record;
    try {
      record = [name, args.map((a) => this.enc(a)), this.enc(result)];
    } catch {
      // Something JSON cannot carry: a function, a getter that throws, half a surrogate pair.
      this.skipped++;
      return;
    }
    const key = JSON.stringify(record);
    if (key.length > 60000) {
      console.log(`${name}: a record of ${key.length} left out`);
      return;
    }
    if (this.seen.has(key)) return;
    this.seen.add(key);
    this.records.push(record);
  }

  write(name) {
    const count = {};
    for (const [n] of this.records) count[n] = (count[n] ?? 0) + 1;
    console.log(name, count, `skipped ${this.skipped}`);
    writeFixture(name, [this.table, this.records]);
  }
}

/** New elements without their ids, group ids numbered in order. */
const made = (els) => {
  const groups = new Map();
  return els.map(({ id: _, ...el }) => {
    if (el.group === undefined) return el;
    if (!groups.has(el.group)) groups.set(el.group, `g${groups.size}`);
    return { ...el, group: groups.get(el.group) };
  });
};

// ------------------------------------------------------------ recording
const text = new Fixture();
const sanitize = new Fixture();
const layout = new Fixture();
const random = new Fixture();
const edits = new Fixture();

const inLayout = (fixture) => (name, args, r) => {
  switch (name) {
    case 'buildSolveBlock':
    case 'layoutSolveResult':
    case 'layoutSolveResultInView':
    case 'layoutNote':
      return fixture.add(name, args, { ...r, elements: made(r.elements) });
    case 'markUpPicture':
      return fixture.add(name, args, { ...r, elements: made(r.elements) });
    case 'afterEdits':
      return fixture.add(name, args, r.map((el) => el.id));
    case 'graphContentOf': {
      const own = m.graphContentOf(args[0], m.solveStrokeColor);
      return fixture.add(name, [args[0]], own);
    }
    default:
      return fixture.add(name, args, r);
  }
};
const LAYOUT = new Set(['buildSolveBlock', 'layoutSolveResult', 'layoutSolveResultInView', 'layoutNote', 'markUpPicture', 'chooseOrigin', 'questionBounds', 'annotationSource', 'annotationFontPx', 'solveStrokeColor', 'solveFillColor', 'editablesOf', 'applyEdits', 'afterEdits', 'graphContentOf']);
const keep = (layouts) => (name, args, r) => {
  if (LAYOUT.has(name)) return inLayout(layouts === random && !/^(layout|build|mark)/.test(name) ? edits : layouts)(name, args, r);
  if (name === 'sanitizeSolveResult') return sanitize.add(name, args, [r, m.isEmptyResult(r)]);
  if (name === 'isEmptyResult') return undefined;
  // Schemas are compared as text: the order of their members counts. (replyFormatPrompt: below, for every offer.)
  if (name === 'buildSolveSchema') return text.add(name, args, JSON.stringify(r));
  if (name === 'replyFormatPrompt') return undefined;
  // Halves of a surrogate pair are dropped while reading here, by the sanitiser there.
  if (name === 'parseModelJson') return text.add(name, args, r === undefined ? 'no JSON' : JSON.parse(JSON.stringify(r).replace(/(?<!\\)((?:\\\\)*)\\u[dD][89a-fA-F][0-9a-fA-F]{2}/g, '$1')));
  return text.add(name, args, r);
};
onCall(keep(layout));
for (const name of ['solvejson', 'solveschema', 'solvelayout', 'solvemarkup', 'solveedits', 'solvefigures', 'solveoptions', 'solveclient']) await runTests(name);
onCall(() => {});
const call = (name, ...args) => {
  const r = m[name](...args);
  keep(random)(name, args, r);
  return r;
};

// ------------------------------------------------------------ schemas and prompts
for (const annotate of [false, true])
  for (const figures of [false, true])
    for (const visuals of [false, true]) {
      call('buildSolveSchema', { annotate, figures }, visuals);
      text.add('replyFormatPrompt', [{ annotate, figures }, visuals], m.replyFormatPrompt(m.buildSolveSchema({ annotate, figures }, visuals)));
      for (const showWork of [false, true])
        for (const instructions of ['', '  Answer in French.\n Always. ', 'x'.repeat(5000)])
          call('buildSystemPrompt', { ...T.DEFAULT_SOLVE_OPTIONS, showWork, visuals, instructions }, { annotate, figures });
    }
for (const name of ['SOLVE_SYSTEM_PROMPT', 'ANNOTATE_PROMPT', 'EDIT_PROMPT', 'SKETCH_PROMPT', 'DRAWING_POINTS_PROMPT', 'FIGURES_PROMPT', 'REPLY_SCHEMA_HEADING', 'TYPED_TEXT_MAX_ENTRIES', 'TYPED_TEXT_MAX_CHARS'])
  if (m[name] !== undefined) text.add('constant', [name], m[name]);
for (const name of ['FIGURE_BOX', 'SOLVE_MODELS', 'DEFAULT_SOLVE_MODEL', 'SOLVE_LIMITS', 'INSTRUCTIONS_MAX_CHARS', 'QUESTION_MAX_CHARS', 'DEFAULT_SOLVE_OPTIONS', 'SOLVE_EFFORTS'])
  text.add('constant', [name], T[name]);

// ------------------------------------------------------------ texts
const rand = rng(20261221);
const num = (lo, hi) => lo + rand() * (hi - lo);
const int = (lo, hi) => Math.floor(num(lo, hi + 1));
const pick = (list) => list[Math.floor(rand() * list.length)];
const chance = (p) => rand() < p;
const many = (lo, hi, f) => Array.from({ length: int(lo, hi) }, f);

const pieces = [
  'x', ' ', '\n', '\r\n', '\r', '\t', '  ', 'the value', 'is$x$', '$', '$$', raw`\$`, raw`\(`, raw`\)`, raw`\[`, raw`\]`, '\\', '\\\\', raw`\frac{1}{2}`, '\frac{1}{2}', '\beta', '\times 3',
  '\right)', '\neq', '\nabla', '\nu', 'nu', raw`\begin{aligned}a &= b \\ c &= d\end{aligned}`, raw`\begin{cases}`, raw`\end{cases}`, '&', raw`\&`, '=', '= 7', '3 + 4 =', raw`\n`, raw`\n\n`, raw`\nx`, '**bold**', '# Title ', '## ',
  '\u00e9', 'e\u0301', '漢字', '😀', '👨‍👩‍👧', '\u00a0', '\u2028', '\ufeff', '\u0000', '\u0007', '\u0085', '$x^2$', '$$y = 3$$', raw`$\text{a $b$ c}$`, 'Step 1: ', 'step 2) ', 'Answer: ', 'incorrect: ', 'wrong — ', 'Correct!', '✓', '1. ', '10-', '"', "'", '{', '}', '%', '5', 'cost $5 and $6', '^2', '_1', raw`\\`, ',', ';',
];
const words = (n) => many(1, n, () => pick(pieces)).join('');
for (let i = 0; i < 380; i++) {
  const s = words(9);
  for (const f of ['restoreLatexEscapes', 'inlineMath', 'spaceBeforeMath', 'restoreMathEscapes', 'displayMath']) call(f, s);
  call('mathSafeCut', s, int(0, s.length + 2));
  if (i < 200) for (const f of ['plainThinking', 'stripMarkdown']) call(f, s.replaceAll('**', chance(0.5) ? '**' : '*'));
}
call('plainThinking', `${'ab '.repeat(2665)}abcd 😀 x`);
call('plainThinking', `${'a'.repeat(7999)}😀`);

// ------------------------------------------------------------ answers, good and hostile
const strings = ['', ' ', 'x', 'null', 'NaN', '12', '1e3', ' 0x10 ', '-3.5', 'keep', 'Infinity'];
const junk = () => pick([null, true, false, 0, -1, 1e300, -1e300, 1e-300, NaN, Infinity, 5, 2.5, '', 'x', [], {}, [1, 2], { x: 1 }, [[1, 2]], () => pick(strings)].map((v) => (typeof v === 'function' ? v() : v)));
/** `f()`, or now and then something else. */
let evil = 0;
const maybe = (f) => (chance(evil) ? junk() : f());
const obj = (fields) => {
  const o = {};
  for (const [k, f] of Object.entries(fields)) if (!chance(evil / 3)) o[k] = maybe(f);
  return o;
};
const enumOf = (list) => () => {
  const v = pick(list);
  return chance(evil * 2) ? pick([v.toUpperCase(), ` ${v} `, v.replace('_', ' '), v.replace('_', '-'), `${v}s`, 'grey', 'black', 'violet', 'teal', '']) : v;
};
const colorName = enumOf(T.SOLVE_COLORS);
const prose = () => (chance(evil) ? words(12) : pick(['', 'Isolate x', 'Subtract 3 from both sides of $2x + 3 = 11$', 'Divide', 'so the slope is $\\frac{3}{2}$ at this point and stays there for every larger value of the variable', '漢字 ok 😀', 'two\nlines']));
const mathy = () => (chance(evil) ? words(12) : pick(['', 'x = 4', '2x &= 8 \\\\ x &= 4', '\\frac{1}{2}', '$$x$$', '\\begin{aligned}a &= b\\end{aligned}', '\\int_0^1 x^2\\,dx']));
const exprs = ['x^2', 'a*x + b', 'sin(x)', '2x+', 'x^2 + y^2 = 9', 'x = 3', 'y = 3x - 1', 'z = x*y', 'k', '3cos(t)', 'foo(x)', 'tan(x)/a', 'e^(-x^2)', 'r = 1 + cos(theta)', ''];
const finite = (lo, hi) => () => Math.round(num(lo, hi) * 1000) / 1000;
const curve = () => obj({
  kind: enumOf(T.CURVE_KINDS), expr: () => (chance(evil) ? words(5) : pick(exprs)), expr2: () => pick(['', '', '3sin(t)', 't^2']), tMin: finite(-7, 0), tMax: finite(-1, 7), label: prose, color: colorName, dashed: () => chance(0.3),
});
const graph = () => obj({
  title: prose, xMin: finite(-10, 1), xMax: finite(0, 10), yMin: finite(-10, 1), yMax: finite(0, 10), zMin: finite(-5, 1), zMax: finite(0, 5), xLabel: () => pick(['', 'x', 't (s)']), yLabel: () => pick(['', 'y']), curves: () => many(0, 3, curve),
  points: () => many(0, 3, () => obj({ x: finite(-9, 9), y: finite(-9, 9), label: prose, color: colorName })),
  params: () => many(0, 3, () => obj({ name: () => pick(['a', 'b', 'k', 'x', 'e', 'pi', 'ab', '', 'a_1', 'theta']), value: finite(-6, 6), min: finite(-5, 1), max: finite(-1, 5), step: finite(-0.1, 1) })),
});
const item = (w, h) => () => obj({
  kind: enumOf(T.DIAGRAM_ITEM_KINDS), x1: finite(-0.1 * w, w), y1: finite(0, 1.1 * h), x2: finite(0, w), y2: finite(0, h), text: () => pick(['', 'A', 'B', '5 cm', 'a long label that has to wrap somewhere', 'hypotenuse', '$\\alpha$', chance(evil) ? words(6) : '']), color: colorName, dashed: () => chance(0.3), filled: () => chance(0.4),
});
const diagram = () => {
  const [w, h] = pick([[100, 60], [400, 300], [10, 40], [3, 3]]);
  return obj({ title: prose, width: () => w, height: () => h, items: () => many(0, 7, item(w, h)) });
};
const boxOf = (w, h) => {
  const [l, t] = [num(0, w * 0.9), num(0, h * 0.9)];
  return { left: () => l, top: () => t, right: () => l + num(5, w * 0.4), bottom: () => t + num(5, h * 0.3) };
};
const annotation = (w, h, boxes) => () => {
  const b = boxes?.length && chance(0.7) ? Object.fromEntries(Object.entries(pick(boxes)).map(([k, v]) => [k, () => v])) : boxOf(w, h);
  return obj({ kind: enumOf(T.ANNOTATION_KINDS), text: () => (chance(evil) ? words(6) : pick(['7', '$x = 4$', '= 12', 'the sign flips here', 'use the chain rule', 'incorrect: 14', 'Correct', 'a longer remark about this line that wraps to some rows', ''])), color: colorName, ...b, side: enumOf(T.ANNOTATION_SIDES) });
};
const drawing = (w, h) => () => {
  const frame = pick(T.DRAWING_FRAMES);
  const [fw, fh] = frame === 'figure' ? [T.FIGURE_BOX.width, T.FIGURE_BOX.height] : [w, h];
  const pairs = () => many(1, 6, () => [Math.round(num(-0.05, 1.05) * fw), Math.round(num(-0.05, 1.05) * fh)]);
  return obj({ kind: enumOf(T.DRAWING_KINDS), frame: () => frame, points: () => (chance(evil) ? pairs().concat([[1], ['3', '4'], 7, null]) : pairs()), text: prose, color: colorName, size: enumOf(T.DRAWING_SIZES) });
};
const edit = (w, h, refs) => () => obj({
  action: enumOf(T.EDIT_ACTIONS), element: () => pick(['', '', ...(refs ?? ['e1', 'E2', '"e3"', 'e99', 'element e1'])]), ...boxOf(w, h), text: prose, color: enumOf([...T.EDIT_COLORS, 'keep', 'keep']), dx: () => pick([0, 0, num(-50, 50)]), dy: () => pick([0, 0, num(-50, 50)]),
});
const answer = (w = 800, h = 600, more = {}) => obj({
  problem: prose, steps: () => many(0, 4, () => obj({ title: () => (chance(evil) ? pick(['Step 1: Add', 'step 3', '2) Divide', words(4)]) : prose()), text: prose, math: mathy })), answer: () => pick(['', '$x = 4$', '$$x = 4$$', 'Answer: 12', 'answers vary', '14 cm', chance(evil) ? words(8) : '']),
  annotations: () => many(0, 5, annotation(w, h, more.boxes)), drawings: () => many(0, 4, drawing(w, h)), graphs: () => (chance(0.4) ? many(1, 2, graph) : []), diagrams: () => (chance(0.5) ? many(1, 2, diagram) : []),
  figures: () => many(0, 2, () => obj({ title: prose, tikz: () => pick(['', '\\begin{tikzpicture}\\draw (0,0) -- (1,1);\\end{tikzpicture}', '```latex\n\\begin{tikzpicture}\n\node at (0,0) {a};\\end{tikzpicture}\n```', chance(evil) ? words(9) : 'x']) })), edits: () => many(0, 3, edit(w, h, more.refs)),
});
for (let i = 0; i < 200; i++) {
  evil = pick([0, 0.05, 0.15, 0.4]);
  const value = answer();
  if (chance(0.05)) value.solution = words(30);
  call('sanitizeSolveResult', value);
}
for (const v of [null, 5, 'x', [], [1], {}, { answer: 5 }, { answer: { toString: 1 } }]) call('sanitizeSolveResult', v);
for (const dx of ['12', ' -3.5 ', '+4', '1e2', '1e999', '0x10', '0X1f', '0b101', '0o17', '0x', '0xg', '-0x10', '0b2', '.5', '5.', '.', '1_0', '1 2', 'Infinity', '-Infinity', 'infinity', 'nan', 'inf', '0x1p3', '', '  ', '\u00a07\ufeff', '١', '1,5', `0x${'f'.repeat(400)}`, '00012', '1e', 'e5', '--1'])
  call('sanitizeSolveResult', { edits: [{ action: 'update', element: 'e1', dx, dy: 1 }] });

// ------------------------------------------------------------ JSON as models write it
for (let i = 0; i < 220; i++) {
  evil = 0.05;
  let s = JSON.stringify(chance(0.3) ? answer() : { answer: words(5), steps: [{ text: words(5), math: mathy() }], n: num(-5, 5) }, null, pick([0, 0, 2]));
  s = s.replace(/\\\\/g, () => (chance(0.4) ? '\\' : '\\\\')).replace(/\\n/g, () => (chance(0.4) ? '\n' : '\\n')).replace(/\\t/g, () => (chance(0.3) ? '\t' : '\\t'));
  if (chance(0.2)) s = `\`\`\`json\n${s}\n\`\`\``;
  if (chance(0.15)) s = `Here is it: ${s} Done.`;
  if (chance(0.1)) s = s.slice(0, int(0, s.length));
  if (chance(0.1)) s = s.replace(/"/, pick(['', '""', "'", '\\"', '\\u12', '\\ud83d', '\\uD83D\\uDE00']));
  if (!s.isWellFormed()) continue;
  call('repairJsonStrings', s);
  call('parseModelJson', s);
}

// ------------------------------------------------------------ pictures
for (let i = 0; i < 200; i++) {
  const [w, h] = [pick([num(1, 300), num(300, 2000), num(1500, 9000)]), pick([num(1, 300), num(300, 2000), num(1500, 9000)])];
  const model = pick(['claude-opus-5-5', 'claude-sonnet-4-20250514', 'claude-opus-4-7', 'claude-haiku-4-6-x', 'gpt', 'claude-opus-4-7b', 'claude-fable-10', '']);
  call('visionLimits', model);
  const seen = call('modelImageSize', w, h, model);
  call('toSentPixels', { x: pick([num(-10, w), NaN, Infinity]), y: num(-10, h * 1.2) }, seen, { width: Math.round(w) || 1, height: Math.round(h) || 1 });
}

// ------------------------------------------------------------ random boards
const prefs = defaultPrefs();
/** What stands on a board around a picture `r`, at `zoom`; texts end in equal signs now and then. */
const board = (r, zoom, n) => many(0, n, () => {
  const k = 1 / zoom;
  const style = (tool) => ({ ...styleForTool({ ...prefs, stroke: pick(['ink', '#e03131']) }, zoom, tool), fontSize: pick([16, 24, 40]) * k, textAlign: pick(['left', 'center', 'right']), fontFamily: pick(['sans', 'serif', 'mono']) });
  const at = { x: r.x + num(-0.2, 1) * r.w, y: r.y + num(-0.2, 1) * r.h };
  const size = { w: num(10, 200) * k, h: num(10, 100) * k };
  const el = pick([
    () => createText(at, pick(['3 + 4 =', 'x =', '$12 \\cdot 3 =$', 'first line\n5 - 2 =', '$$\\frac{1}{2} + 1 =$$', 'a = 4', 'hello world', '1) 2+2=4', 'y = ?']), style('text')),
    () => createText(at, '7 × 8 =', style('text')),
    () => createShape(pick(['rect', 'ellipse', 'diamond', 'note']), { ...at, ...size }, style('rect')),
    () => createLine(at, { x: at.x + num(-90, 90) * k, y: at.y + num(-90, 90) * k }, style(pick(['line', 'arrow']))),
    () => createPath(many(2, 6, () => ({ x: at.x + num(0, 60) * k, y: at.y + num(0, 25) * k })), style('pen'), chance(0.2)),
    () => createImage('photo', chance(0.3) ? { ...r } : { ...at, ...size }, style('select')),
  ])();
  return { ...el, ...(chance(0.1) ? { rotation: num(-1, 1) } : {}), ...(chance(0.1) ? { locked: true } : {}) };
}).map((el, i) => ({ ...el, id: `b${i}` }));

for (let i = 0; i < 134; i++) {
  evil = pick([0, 0, 0.03]);
  const zoom = pick([1, 1, 0.37, 2.5, 1e-9, 1e9]);
  const [w, h] = pick([[800, 600], [1568, 400], [300, 900], [120, 80]]);
  const from = { x: pick([0, 0, 1000, num(-5000, 5000)]) / zoom, y: pick([0, 0, num(-5000, 5000)]) / zoom };
  const rect = { ...from, w: (w * pick([1, 0.7])) / zoom, h: (h * pick([1, 0.7])) / zoom };
  const picture = m.solvePicture(w, h, rect);
  const existing = board(rect, zoom, pick([0, 4, 12]));
  const targets = call('editablesOf', existing, picture);
  // Boxes as a model gives them: around what is there.
  const boxes = targets.listed.map((e) => ({ left: e.left - 3, top: e.top - 3, right: e.right + 4, bottom: e.bottom + 2 }));
  const result = m.sanitizeSolveResult(answer(w, h, { boxes, refs: targets.listed.slice(0, 5).map((e) => e.ref) }));
  const outcome = call('applyEdits', result.edits, existing, picture, targets);
  if (chance(0.3)) call('afterEdits', existing, outcome);
  const figures = result.figures.map((f, j) => ({ assetId: `a${j}`, title: f.title, width: pick([144, 30, 900, 0]), height: pick([108, 700, 20]) }));
  if (i % 3 === 0) call('markUpPicture', result, picture, zoom, existing);
  else if (i % 3 === 1) call('layoutSolveResult', result, rect, existing, zoom, { picture: chance(0.8) ? picture : null, figures });
  else call('layoutSolveResultInView', result, rect, zoom, existing, { picture: chance(0.6) ? picture : null, figures });
  if (chance(0.2)) call('buildSolveBlock', result, from, zoom, figures);
  if (chance(0.2)) call('layoutNote', 'Heading', prose(), rect, existing, zoom);
  if (chance(0.3)) call('questionBounds', rect, existing, existing.slice(0, 2));
  if (chance(0.3)) call('chooseOrigin', rect, { w: num(0, 900) / zoom, h: num(0, 900) / zoom }, existing, zoom);
  for (const g of result.graphs) edits.add('graphContentOf', [g], m.graphContentOf(g, m.solveStrokeColor));
}

// A graph's text is its title.
const plot = { id: 'g', type: 'graph', x: 0, y: 0, w: 200, h: 100, rotation: 0, style: prefs, ...m.graphContentOf(m.sanitizeSolveResult({ graphs: [{ curves: [{ kind: 'function', expr: 'x' }] }] }).graphs[0], m.solveStrokeColor).content };
{
  const picture = m.solvePicture(400, 300, { x: 0, y: 0, w: 400, h: 300 });
  const targets = call('editablesOf', [plot], picture);
  for (const title of ['Speed', '']) call('applyEdits', [{ action: 'update', element: 'e1', left: 0, top: 0, right: 0, bottom: 0, text: title, color: 'red', dx: 1, dy: 0 }], [plot], picture, targets);
}

text.write('solve-text');
sanitize.write('solve-sanitize');
layout.write('solve-layout');
random.write('solve-random');
edits.write('solve-edits');
process.exit(0);
