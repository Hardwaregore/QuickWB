// Fixtures of the Solve session (QuickWBTests/SolveSession*Tests.swift):
//   solvesession-wire     what client.ts and handwriting.ts put on the wire through the real SDK, with fetch faked
//   solvesession-replies  scripted answers of the API, and what the SDK and client.ts make of them
//   solvesession-pure     settings, capture geometry, region text, handwriting
// No request leaves this process: fetch is replaced before anything else is loaded.
import './serverimports.mjs';
import './transformimports.mjs';
globalThis.fetch = () => {
  throw new Error('no network here');
};
const { rng, writeFixture } = await import('./lib.mjs');
const src = (name) => import(`../../../../src/${name}.ts`);
const { loadMath } = await src('math/engine');
await loadMath();
const { requestSolve, requestFigureRepair, sdkClientFactory } = await src('solve/client');
const HW = await src('solve/handwriting');
const S = await src('solve/settings');
const C = await src('solve/capture');
const { SolveError, SOLVE_MODELS, SOLVE_EFFORTS } = await src('solve/types');
const { createPath, createShape, createText, styleForTool, defaultPrefs, contentBounds } = await src('core/elements');
const raw = String.raw;

const PAGE = 'http://127.0.0.1:8080/sub/';
const KEY = 'sk-ant-test-key';
const OWN = { apiKey: KEY, model: 'claude-opus-5-5' };
const ORG = { apiKey: '', model: 'claude-opus-5-5', keySource: 'org:org_1' };
const capture = { imageBase64: 'iVBORw0KGgo=', mediaType: 'image/png', width: 640, height: 480, typedText: ['2x + 3 = 11'] };
const ANSWER = {
  problem: 'Solve 2x + 3 = 11', steps: [{ title: 'Subtract 3', text: '', math: '2x = 8' }], answer: 'x = 4 — done é', annotations: [], edits: [],
  drawings: [], graphs: [], diagrams: [], figures: [],
};
const ANSWER_JSON = JSON.stringify(ANSWER);

/** Runs `call(factory)` with a scripted fetch: one entry of `script` per attempt. */
async function play(script, call) {
  const calls = [];
  const fetch = async (url, init) => {
    const step = script[Math.min(calls.length, script.length - 1)];
    calls.push({ url: String(url), method: init.method, headers: Object.fromEntries(new Headers(init.headers)), body: init.body });
    if (step.fail) throw new TypeError('fetch failed', { cause: Object.assign(new Error('connect'), { code: 'ECONNREFUSED' }) });
    const bytes = new TextEncoder().encode(step.body ?? '');
    const size = step.pieces ?? (bytes.length || 1);
    let at = 0;
    const body = new ReadableStream({
      pull(c) {
        if (at < bytes.length) return c.enqueue(bytes.slice(at, (at += size)));
        if (step.cut) c.error(new TypeError('terminated', { cause: Object.assign(new Error('other side closed'), { code: 'UND_ERR_SOCKET' }) }));
        else c.close();
      },
    });
    return new Response(body, { status: step.status ?? 200, headers: { 'request-id': 'req_1', ...step.headers } });
  };
  globalThis.document = { baseURI: PAGE };
  try {
    return { calls, ...(await outcome(() => call(sdkClientFactory({ fetch })))) };
  } finally {
    delete globalThis.document;
  }
}

async function outcome(run) {
  try {
    return { result: await run() };
  } catch (err) {
    if (!(err instanceof SolveError)) throw err;
    return { error: { kind: err.kind, message: err.message } };
  }
}

// ------------------------------------------------------------ events
const sse = (events, nl = '\n') => events.map((e) => (typeof e === 'string' ? e : `event: ${e.type}${nl}data: ${JSON.stringify(e)}${nl}${nl}`)).join('');
const start = { type: 'message_start', message: { id: 'msg_1', type: 'message', role: 'assistant', model: 'claude-opus-5-5', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 9, output_tokens: 1 } } };
const block = (index, type, extra = {}) => ({ type: 'content_block_start', index, content_block: { type, ...extra } });
const textDelta = (index, text) => ({ type: 'content_block_delta', index, delta: { type: 'text_delta', text } });
const thinkDelta = (index, thinking) => ({ type: 'content_block_delta', index, delta: { type: 'thinking_delta', thinking } });
const stopBlock = (index) => ({ type: 'content_block_stop', index });
const end = (stop_reason = 'end_turn') => [{ type: 'message_delta', delta: { stop_reason, stop_sequence: null }, usage: { output_tokens: 6 } }, { type: 'message_stop' }];
const thinkingBlock = (i, ...parts) => [block(i, 'thinking', { thinking: '', signature: '' }), ...parts.map((p) => thinkDelta(i, p)), { type: 'content_block_delta', index: i, delta: { type: 'signature_delta', signature: 's' } }, stopBlock(i)];
const textBlock = (i, text) => [block(i, 'text', { text: '' }), textDelta(i, text.slice(0, 40)), textDelta(i, text.slice(40)), stopBlock(i)];
const reply = (text = ANSWER_JSON, reason) => [start, ...thinkingBlock(0, 'First ', 'thought.'), ...textBlock(1, text), ...end(reason)];
const errorBody = (type, message) => JSON.stringify({ type: 'error', error: { type, message }, request_id: 'req_body' });
const errorEvent = (type, message) => ({ type: 'error', error: { type, message } });
const soon = { 'retry-after-ms': '1' };

// ------------------------------------------------------------ the wire
const strings = [];
/** The body as text, its system prompt replaced by the place of that text in `strings`. */
function short(body) {
  const system = JSON.stringify(JSON.parse(body).system);
  let at = strings.indexOf(system);
  if (at < 0) at = strings.push(system) - 1;
  return body.replace(`"system":${system}`, () => `"system":§${at}§`);
}
const wire = [];
const ok = [{ body: sse(reply()) }];
async function record(kind, input, call) {
  const { calls } = await play(ok, call);
  const { url, method, headers, body } = calls[0];
  wire.push({ kind, input, url, method, headers, body: short(body) });
}
const solves = [
  ...SOLVE_MODELS.map((m) => ({ settings: { ...OWN, model: m.id } })),
  ...SOLVE_EFFORTS.map((e) => ({ settings: { ...OWN, effort: e.id ?? e } })),
  { settings: { ...OWN, showWork: false, visuals: false, annotate: false, showThinking: false } },
  { settings: { ...OWN, instructions: 'Use SI units.\n"Quotes" \\ and 😀.' }, offer: { annotate: true, figures: true } },
  { settings: { ...OWN, visuals: false }, offer: { annotate: true, figures: true } },
  { settings: OWN, offer: { annotate: false, figures: true }, boardId: 'board_1' },
  { settings: ORG, boardId: 'board_1' },
  { settings: { ...ORG, apiKey: KEY } },
  { settings: OWN, capture: { imageBase64: '', mediaType: 'image/png', width: 0, height: 0, typedText: [], question: 'What is 2 + 2?' }, offer: { annotate: true, figures: true } },
  {
    settings: OWN,
    capture: {
      ...capture, question: 'Fix the\u0001 "sign" / <b>', typedText: ['a\nb\u2028c\u0001', ''], worldRect: { x: 1, y: 2, w: 3, h: 4 },
      editable: [{ ref: 'e1', kind: 'text', left: 1.4, top: 2, right: 30.6, bottom: 40, text: 'x^2' }],
    },
  },
];
for (const s of solves) await record('solve', { capture, ...s }, (f) => requestSolve({ capture, ...s }, f));
for (const settings of [OWN, { ...ORG, model: 'claude-haiku-5-5' }]) {
  for (const error of ['! Undefined control sequence.', '', 'é'.repeat(2500)]) {
    const input = { source: raw`\draw (0,0) -- (1,1);`, error, settings, boardId: 'b 2' };
    await record('repair', input, (f) => requestFigureRepair(input, f));
  }
}
for (const settings of [OWN, ORG, { ...OWN, model: 'claude-haiku-5-5' }]) {
  const input = { capture: { imageBase64: 'AAAA', mediaType: 'image/png', width: 10, height: 20 }, settings, boardId: 'board_1' };
  await record('handwriting', input, (f) => HW.requestHandwriting(input, f));
}
writeFixture('solvesession-wire', { page: PAGE, strings, wire });

// ------------------------------------------------------------ replies
const replies = [];
async function scenario(name, script, { settings = OWN, tool = 'solve' } = {}) {
  const stages = [];
  let thinking = [];
  const call = {
    solve: (f) => requestSolve({ capture, settings, onStage: (s) => stages.push(s), onThinking: (t) => thinking.push(t) }, f),
    repair: (f) => requestFigureRepair({ source: 'x', error: 'y', settings }, f),
    handwriting: (f) => HW.requestHandwriting({ capture: { imageBase64: 'AAAA', mediaType: 'image/png', width: 1, height: 1 }, settings }, f),
  }[tool];
  const { calls, result, error } = await play(script, call);
  replies.push({ name, script, settings, tool, attempts: calls.length, counts: calls.map((c) => c.headers['x-stainless-retry-count']), stages, thinking, result, error });
}
const one = (body, more = {}) => [{ body, ...more }];
await scenario('ok', ok);
for (const pieces of [1, 7, 64]) await scenario(`pieces of ${pieces}`, one(sse(reply()), { pieces }));
await scenario('crlf', one(sse(reply(), '\r\n'), { pieces: 5 }));
await scenario('cr', one(sse(reply(), '\r'), { pieces: 5 }));
await scenario('bom, comments, pings, unknown events and fields', one('\uFEFF' + sse([': hello\n\n', { type: 'ping' }, start, 'id: 3\nretry: 5\nevent: nonsense\ndata: {"type":"nonsense"}\n\n', ...reply().slice(1)])));
await scenario('no space after the colon, data in two lines', one(sse(reply()).replaceAll(': {', ':{').replace('"type":"message_stop"', '\ndata:"type":"message_stop"')));
await scenario('an event without a name', one(sse(reply().slice(0, -1)) + 'data: {"type":"message_stop"}\n\n'));
await scenario('an event with empty data', one(sse([start, 'event: content_block_stop\n\n', 'event: x\ndata:\n\n', ...reply().slice(1)])));
await scenario('the last frame has no empty line', one(sse(reply()).slice(0, -1)));
await scenario('the last line has no end', one(sse(reply()).slice(0, -2)));
await scenario('it stops before message_stop', one(sse(reply().slice(0, -1))));
await scenario('an empty body', one(''));
await scenario('JSON where a stream belongs', one('{"type":"message","content":[]}', { headers: { 'content-type': 'application/json' } }));
await scenario('events before the message', one(sse([textDelta(0, 'x'), ...thinkingBlock(0, 'lost'), ...reply()])));
await scenario('two messages', one(sse([start, ...reply()])));
await scenario('a message after the end', one(sse([...reply(), start])));
await scenario('message_delta without usage', one(sse([...reply().slice(0, -2), { type: 'message_delta', delta: { stop_reason: 'end_turn' } }, { type: 'message_stop' }])));
await scenario('a delta for no block', one(sse([start, textDelta(4, 'x'), ...reply().slice(1)])));
await scenario('an event that is not JSON', one(sse([start, 'event: content_block_start\ndata: {nope\n\n'])));
await scenario('cut', one(sse(reply().slice(0, 8)), { cut: true, pieces: 50 }));
await scenario('cut before anything', one('', { cut: true }));
await scenario('refusal', one(sse(reply('', 'refusal'))));
await scenario('max_tokens', one(sse(reply(ANSWER_JSON.slice(0, 50), 'max_tokens'))));
await scenario('prose', one(sse(reply('There is no question here, only a doodle.'))));
await scenario('nothing usable', one(sse(reply('{"nope": 1}'))));
await scenario('an empty answer', one(sse(reply(''))));
await scenario('in a fence, with bad escapes', one(sse(reply('```json\n{"answer": "$\\frac{1}{2}$", "steps": []}\n```'))));
await scenario('fallback in the middle', one(sse([
  start, ...thinkingBlock(0, 'One.'), ...textBlock(1, '{"answer": "wro'), block(2, 'fallback', { from: {}, to: {} }), stopBlock(2), ...thinkingBlock(3, 'Two', ' three.'), ...textBlock(4, ANSWER_JSON), ...end()])));
await scenario('redacted thinking', one(sse([start, block(0, 'redacted_thinking', { data: 'x' }), stopBlock(0), ...textBlock(1, ANSWER_JSON), ...end()])));
await scenario('thinking off', ok, { settings: { ...OWN, showThinking: false } });
await scenario('no work', ok, { settings: { ...OWN, showWork: false } });
for (const settings of [OWN, ORG]) {
  const who = settings === OWN ? 'own' : 'pooled';
  for (const type of ['overloaded_error', 'api_error', 'rate_limit_error', 'timeout_error', 'authentication_error', 'permission_error', 'not_found_error', 'billing_error', 'invalid_request_error', 'new_error']) {
    await scenario(`${who}: ${type} in the stream`, one(sse([...reply().slice(0, 5), errorEvent(type, 'It says why.\nMore.')])), { settings });
  }
  for (const [status, type] of [[400, 'invalid_request_error'], [401, 'authentication_error'], [402, 'billing_error'], [403, 'permission_error'], [404, 'not_found_error'], [408, 'timeout_error'], [409, 'conflict'], [413, 'request_too_large'], [422, 'x'], [429, 'rate_limit_error'], [500, 'api_error'], [503, 'x'], [529, 'overloaded_error']]) {
    await scenario(`${who}: ${status}`, one(errorBody(type, `The reason for ${status}.`), { status, headers: soon }), { settings });
  }
  await scenario(`${who}: no connection`, [{ fail: true }], { settings });
}
for (const [name, body] of [
  ['an error event that is not JSON', 'event: error\ndata: it broke\n\n'], ['an error event of another shape', 'event: error\ndata: {"message":"outer"}\n\n'],
  ['an error event with nothing', 'event: error\ndata: {}\n\n'], ['an error event without data', 'event: error\n\n'],
]) await scenario(name, one(sse([start]) + body));
for (const [name, body] of [
  ['long', errorBody('invalid_request_error', `  ${'word '.repeat(60)}`)], ['two lines', errorBody('invalid_request_error', 'first \n second')],
  ['html', '<html>\n<body>Bad gateway</body></html>'], ['empty', ''], ['outer message', '{"message": "outer"}'], ['no message', '{ "error": {"type": "x_error", "n": [1, "a b"] } }'],
  ['a string', '"just text"'], ['error is a string', '{"error": "flat"}'], ['message is empty', '{"error": {"message": "", "type": "t"}}'],
  ['null', 'null'], ['details', '{"type":"error","error":{"type":"t","message":"With details.","details":{"error_code":"c1","extra":2}}}'],
]) await scenario(`400 ${name}`, one(body, { status: 400 }));
await scenario('busy, then fine', [{ status: 529, headers: soon, body: errorBody('overloaded_error', 'x') }, ...ok]);
await scenario('busy twice, then fine', [{ status: 503, headers: soon }, { status: 429, headers: { 'retry-after': '0.001' } }, ...ok]);
await scenario('no connection, then fine', [{ fail: true }, ...ok]);
await scenario('told not to try again', [{ status: 529, headers: { ...soon, 'x-should-retry': 'false' } }, ...ok]);
await scenario('told to try again', [{ status: 400, headers: { ...soon, 'x-should-retry': 'true' } }, ...ok]);
await scenario('repair', one(sse(reply(raw`{"tikz": "\\draw (0,0) -- (2,2);"}`))), { tool: 'repair' });
await scenario('repair: refusal', one(sse(reply('', 'refusal'))), { tool: 'repair' });
await scenario('repair: nothing', one(sse(reply('{"tikz": "  "}'))), { tool: 'repair' });
await scenario('repair: busy', one('', { status: 529, headers: soon }), { tool: 'repair' });
await scenario('handwriting', one(sse(reply(raw`{"latex": "x^2 + \\frac{1}{2}", "confident": true}`))), { tool: 'handwriting' });
for (const [name, text, reason] of [['refusal', '', 'refusal'], ['max_tokens', '{"la', 'max_tokens'], ['invalid', '{"latex": 3}'], ['prose', 'x^2'], ['too long', JSON.stringify({ latex: 'x+'.repeat(2500), confident: true })], ['unsure', '{"latex": "", "confident": "yes"}']]) {
  await scenario(`handwriting: ${name}`, one(sse(reply(text, reason))), { tool: 'handwriting' });
}
await scenario('handwriting: broken', one(sse([start])), { tool: 'handwriting' });
await scenario('handwriting: fallback', one(sse([start, ...textBlock(0, '{"latex": "wr'), block(1, 'fallback', { from: {}, to: {} }), stopBlock(1), ...textBlock(2, '{"latex": "y", "confident": false}'), ...end()])), { tool: 'handwriting' });
await scenario('handwriting: pooled 403', one(errorBody('forbidden', 'x'), { status: 403 }), { tool: 'handwriting', settings: ORG });
writeFixture('solvesession-replies', { page: PAGE, replies });

// ------------------------------------------------------------ pure
const rand = rng(20260);
const num = (span) => Math.round((rand() - 0.5) * span * 8) / 8;
const settings = [
  null, 3, 'x', [], {}, { apiKey: ' sk-ant-a b\nc\té😀 ', model: 'claude-sonnet-5-5' }, { apiKey: 'k'.repeat(400), model: 'claude-2' }, { apiKey: 5, model: null, effort: 'high' },
  { effort: 'max', showWork: false, visuals: false, showThinking: false, annotate: false, instructions: '  a\r\nb\u2028c\u0007\u0085d  ', keySource: 'org:abc-1_X' },
  { effort: 'extreme', showWork: true, visuals: 0, instructions: 'x'.repeat(4100), keySource: 'org:' }, { keySource: 'own' }, { keySource: 'org:a b' }, { keySource: `org:${'a'.repeat(201)}` }, { keySource: 'org:abc\n' },
  { instructions: '\t \n' }, { instructions: `${'x'.repeat(3999)}😀` },
].map((v) => [v, S.sanitizeSolveSettings(v)]);
const masks = ['', '  ', 'abc', 'abcd', 'sk-ant-12345678901', 'sk-ant-REDACTED', ' sk-ant-api03-abcdefghijkl-WXYZ '].map((k) => [k, S.maskApiKey(k)]);

const regions = [[0, 0, 100, 50], [100, 100, -40, -60], [0, 0, 0, 5], [1e300, 0, 1e300, 1], [5, 5, 1e-9, 1e-9], [0, 0, 5000, 3], [-3, 2, 1e9, 1e8], [0, 0, 0.1, 400]];
for (let i = 0; i < 40; i++) regions.push([num(1e4), num(1e4), rand() * 10 ** (rand() * 8 - 3), rand() * 10 ** (rand() * 8 - 3)]);
const captures = regions.flatMap(([x, y, w, h]) => {
  const rect = C.normalizeRegion({ x, y, w, h });
  return [1, 0.02, 40, 0, NaN].slice(0, rect ? 5 : 1).map((zoom) => {
    const g = rect && C.captureGeometry(rect, zoom);
    return { region: { x, y, w, h }, zoom: Number.isNaN(zoom) ? null : zoom, rect, g, seen: g && C.capturedRect(g.rect, g.width, g.height, g.scale) };
  });
});
const texts = [];
for (let i = 0; i < 40; i++) {
  const els = Array.from({ length: 12 }, (_, k) => {
    const style = styleForTool(defaultPrefs(), 1, 'text');
    const at = { x: num(600), y: num(200) };
    const el = k % 3 === 0 ? { ...createShape('note', { ...at, w: 60, h: 40 }, style), text: k === 0 ? '  ' : `note ${k}` } : createText(at, `t${k}`, style);
    return { ...el, id: `e${k}` };
  });
  const region = { x: num(400) - 200, y: num(100) - 60, w: 100 + rand() * 500, h: 40 + rand() * 200 };
  texts.push({ els, region, inside: C.elementsInRegion(els, region).map((e) => e.id), text: C.regionText(els, region) });
}

const latex = [
  'x^2', ' $x$ ', '$$a$$', raw`\[ b \]`, raw`\(c\)`, '$$$d$$$', '```latex\nx + 1\n```', '```\ny```', 'a\nb', 'a &= b\nc &= d', raw`a \\` + '\n' + raw`b \\`, raw`\begin{aligned}a\\b\end{aligned}`,
  raw`\begin{aligned}` + '\na &= b \\\\\nc &= d\n' + raw`\end{aligned}`, '\times 3', 'a \rho', 'x\r\ny', 'a\u2028b', 'cost $5', raw`cost \$5`, 'a    b', '\u0007x\u0000', '\frac{1}{2}', '\beta', 'a \text{if} b', raw`\& a` + '\nb', '', '   ', '$', '$$',
  raw`\text{Hello there}`, '$x$ and $y$', 'a\n\n\nb', '\\\n\\',
].map((s) => [s, HW.cleanLatex(s)]);
const words = ['x^2', raw`\text{Hello there}`, raw`\text{ }`, raw`\text{a $x$}`, raw`\text{a} + b`, raw` \text{x} `, raw`\text{a\_b}`, raw`\begin{aligned}a&=b\end{aligned}`].map((s) => [s, HW.latexToText(s)]);

const strokes = [];
for (let i = 0; i < 30; i++) {
  const zoom = [1, 0.01, 250][i % 3];
  const els = Array.from({ length: 1 + (i % 4) }, (_, k) => {
    const n = 2 + Math.floor(rand() * 5);
    const points = Array.from({ length: n }, () => ({ x: num(300) / zoom, y: num(80) / zoom }));
    const style = { ...styleForTool(defaultPrefs(), zoom, 'pen'), stroke: ['ink', '#e03131', '#1971c2'][Math.floor(rand() * 3)], strokeWidth: [1, 3, 9][Math.floor(rand() * 3)] / zoom, opacity: rand() < 0.2 ? 0.5 : 1, dash: rand() < 0.2 ? 'dashed' : 'solid' };
    const el = { ...createPath(points, style, false), id: `s${k}` };
    return rand() < 0.4 ? { ...el, widths: points.map(() => Math.round((0.2 + rand() * 1.6) * 1000) / 1000) } : el;
  });
  const ink = contentBounds(els);
  const g = HW.strokeCaptureGeometry(ink);
  const text = ['$x^2 + 1$', 'words only', raw`$\frac{a}{b}$`, 'two\nlines'][i % 4];
  const made = HW.buildLatexElement(text, els, defaultPrefs(), zoom);
  strokes.push({ els, zoom, g, copies: HW.captureCopies(els, g.scale).map((e) => ({ style: e.style, widths: e.widths ?? null })), ink: HW.dominantInk(els), text, made: { ...made, id: 'made' } });
}
writeFixture('solvesession-pure', { settings, masks, captures, texts, latex, words, strokes });
