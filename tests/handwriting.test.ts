import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AiTool } from '../server/protocol';
import type { App, ToastKind } from '../src/app';
import { contentBounds, createPath, defaultPrefs } from '../src/core/elements';
import { Store } from '../src/core/store';
import type { PathElement, Point, TextElement } from '../src/core/types';
import type { SolveClientFactory, SolveMessage, SolveParams } from '../src/solve/client';
import {
  buildLatexElement,
  captureCopies,
  cleanLatex,
  HANDWRITING_MAX_SIDE_PX,
  HANDWRITING_SCHEMA,
  HandwritingSession,
  type HandwritingCapture,
  type HandwritingDeps,
  type HandwritingRequest,
  type HandwritingResult,
  isPenStroke,
  LATEX_MAX_FONT_PX,
  LATEX_MIN_FONT_PX,
  latexToText,
  MSG,
  parseHandwritingMessage,
  replaceStrokes,
  requestHandwriting,
  strokeCaptureGeometry,
  unavailableReason,
} from '../src/solve/handwriting';
import { SolveError, type SolveSettings } from '../src/solve/types';
import { rect } from './helpers';

const KEYED: SolveSettings = { apiKey: 'sk-ant-test', model: 'claude-sonnet-5-5' };
const NO_KEY: SolveSettings = { apiKey: '', model: 'claude-opus-5-5' };
const CAPTURE: HandwritingCapture = { imageBase64: 'AAAA', mediaType: 'image/png', width: 800, height: 240 };

const pen = defaultPrefs();
function stroke(points: Point[], patch: Partial<PathElement['style']> = {}, highlighter = false): PathElement {
  return createPath(points, { ...pen, strokeWidth: 2, ...patch }, highlighter);
}

interface Deferred<T> {
  readonly promise: Promise<T>;
  resolve(value: T): void;
  reject(err: unknown): void;
}
function defer<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}
async function flush(): Promise<void> {
  for (let i = 0; i < 30; i++) await Promise.resolve();
}

/** A message the way the API returns structured output. */
const reply = (body: unknown, extra: Partial<SolveMessage> = {}): SolveMessage => ({
  stop_reason: 'end_turn',
  content: [{ type: 'text', text: JSON.stringify(body) }],
  ...extra,
});

/** A fake SolveClientFactory: records the key and params, answers with `message` (or throws `error`). */
function fakeFactory(message: SolveMessage | (() => never)) {
  const calls: { apiKey: string; params: SolveParams; signal?: AbortSignal }[] = [];
  const factory: SolveClientFactory = (apiKey) => ({
    stream: (params, options) => {
      calls.push({ apiKey, params, signal: options.signal });
      return {
        on: () => undefined,
        finalMessage: async () => (typeof message === 'function' ? message() : message),
      };
    },
  });
  return { factory, calls };
}

describe('requestHandwriting', () => {
  it('sends the strokes picture to the configured model with the structured-output schema', async () => {
    const { factory, calls } = fakeFactory(reply({ latex: 'x^2 + 1', confident: true }));
    const result = await requestHandwriting({ capture: CAPTURE, settings: KEYED }, factory);
    expect(result).toEqual({ latex: 'x^2 + 1', confident: true });
    expect(calls).toHaveLength(1);
    const { apiKey, params } = calls[0];
    expect(apiKey).toBe('sk-ant-test');
    expect(params.model).toBe('claude-sonnet-5-5');
    expect(params.output_config).toEqual({ effort: 'low', format: { type: 'json_schema', schema: HANDWRITING_SCHEMA } });
    expect(params.thinking).toEqual({ type: 'adaptive', display: 'omitted' });
    expect(params.betas).toEqual(['server-side-fallback-2026-07-01']);
    expect(params.fallbacks).toBe('default');
    expect(typeof params.system).toBe('string');
    expect(params.system).toContain('LaTeX');
    expect(params.messages).toHaveLength(1);
    const content = params.messages[0].content as { type: string; source?: unknown; text?: string }[];
    expect(content[0]).toEqual({ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } });
    expect(content[1].type).toBe('text');
    // Flat, every field required.
    expect(HANDWRITING_SCHEMA.required).toEqual(Object.keys(HANDWRITING_SCHEMA.properties));
    expect(HANDWRITING_SCHEMA.additionalProperties).toBe(false);
  });

  it('sends no fallback to a model without one', async () => {
    const { factory, calls } = fakeFactory(reply({ latex: 'a', confident: true }));
    await requestHandwriting({ capture: CAPTURE, settings: { ...KEYED, model: 'claude-haiku-5-5' } }, factory);
    expect(calls[0].params.betas).toBeUndefined();
    expect(calls[0].params.fallbacks).toBeUndefined();
  });

  it('refuses without a key, before any request', async () => {
    const { factory, calls } = fakeFactory(reply({ latex: 'a', confident: true }));
    await expect(requestHandwriting({ capture: CAPTURE, settings: NO_KEY }, factory)).rejects.toMatchObject({ kind: 'auth' });
    expect(calls).toHaveLength(0);
  });

  it('turns a refusal, a cut-off and unusable JSON into SolveErrors', async () => {
    const run = (message: SolveMessage) => requestHandwriting({ capture: CAPTURE, settings: KEYED }, fakeFactory(message).factory);
    await expect(run({ stop_reason: 'refusal', content: [] })).rejects.toMatchObject({ kind: 'refusal' });
    await expect(run({ stop_reason: 'max_tokens', content: [] })).rejects.toMatchObject({ kind: 'truncated' });
    await expect(run({ stop_reason: 'end_turn', content: [{ type: 'text', text: 'Here you go: x' }] })).rejects.toMatchObject({ kind: 'invalid' });
  });

  it('maps a network failure to a SolveError', async () => {
    const { factory } = fakeFactory(() => {
      throw new TypeError('fetch failed');
    });
    const err = await requestHandwriting({ capture: CAPTURE, settings: KEYED }, factory).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SolveError);
    expect((err as SolveError).message).toBe(MSG.failed);
  });
});

describe('parseHandwritingMessage / cleanLatex', () => {
  it('reads the answer after a server-side fallback', () => {
    const message: SolveMessage = {
      stop_reason: 'end_turn',
      content: [{ type: 'text', text: '{"lat' }, { type: 'fallback' }, { type: 'text', text: '{"latex":"y","confident":false}' }],
    };
    expect(parseHandwritingMessage(message)).toEqual({ latex: 'y', confident: false });
  });

  it('strips delimiters and fences, repairs eaten escapes and folds lines into one formula', () => {
    expect(cleanLatex('$$x^2$$')).toBe('x^2');
    expect(cleanLatex('\\[ a+b \\]')).toBe('a+b');
    expect(cleanLatex('```latex\nx\n```')).toBe('x');
    expect(cleanLatex('\frac{1}{2}')).toBe('\\frac{1}{2}');
    expect(cleanLatex('\text{area}')).toBe('\\text{area}');
    expect(cleanLatex('x &= 1\ny &= 2')).toBe('\\begin{aligned}x &= 1 \\\\ y &= 2\\end{aligned}');
    expect(cleanLatex('\\begin{aligned}\na &= b \\\\\nc &= d\n\\end{aligned}')).toBe('\\begin{aligned} a &= b \\\\ c &= d \\end{aligned}');
    expect(cleanLatex('costs 5$')).toBe('costs 5\\$');
    expect(cleanLatex(42)).toBe('');
  });

  it('keeps a plain-words transcription as words', () => {
    expect(latexToText('\\text{hello world}')).toBe('hello world');
    expect(latexToText('x^2')).toBe('$$x^2$$');
  });
});

describe('availability', () => {
  it('needs an account, the tool switched on and a key source', () => {
    expect(unavailableReason(false, [], KEYED)).toBe(MSG.signIn);
    expect(unavailableReason(true, ['handwriting'], KEYED)).toBe(MSG.off);
    expect(unavailableReason(true, ['solve'], KEYED)).toBeNull();
    expect(unavailableReason(true, [], NO_KEY)).toBe(MSG.noKey);
    expect(unavailableReason(true, [], { ...NO_KEY, keySource: 'org:o1' } as SolveSettings)).toBeNull();
  });

  it('only pen strokes count, not highlighter marks', () => {
    expect(isPenStroke(stroke([{ x: 0, y: 0 }, { x: 1, y: 1 }]))).toBe(true);
    expect(isPenStroke(stroke([{ x: 0, y: 0 }, { x: 1, y: 1 }], {}, true))).toBe(false);
    expect(isPenStroke(rect('r'))).toBe(false);
  });
});

describe('capture geometry', () => {
  it('pads the ink, magnifies small writing and never exceeds the size cap, at any zoom depth', () => {
    for (const unit of [1e-9, 1, 1e9]) {
      const line = strokeCaptureGeometry({ x: 0, y: 0, w: 600 * unit, h: 40 * unit });
      expect(line.rect.x).toBeLessThan(0);
      expect(line.rect.y).toBeLessThan(0);
      expect(line.height).toBeGreaterThanOrEqual(240);
      expect(line.width).toBeLessThanOrEqual(HANDWRITING_MAX_SIDE_PX);
      const tiny = strokeCaptureGeometry({ x: 5 * unit, y: 5 * unit, w: 3 * unit, h: 3 * unit });
      expect(Math.max(tiny.width, tiny.height)).toBeGreaterThanOrEqual(800);
      const huge = strokeCaptureGeometry({ x: 0, y: 0, w: 5000 * unit, h: 3000 * unit });
      expect(Math.max(huge.width, huge.height)).toBeLessThanOrEqual(HANDWRITING_MAX_SIDE_PX);
    }
  });
});

describe('the strokes of the picture', () => {
  it('are ink, opaque, solid, and never thinner than the least width', () => {
    const [thin, thick] = captureCopies([stroke([{ x: 0, y: 0 }, { x: 9, y: 9 }], { stroke: '#ffff00', dash: 'dashed', opacity: 0.2 }), stroke([{ x: 0, y: 0 }], { strokeWidth: 50 })], 1);
    expect(thin.style).toMatchObject({ stroke: 'ink', dash: 'solid', opacity: 1 });
    const least = thin.style.strokeWidth;
    expect(least).toBeGreaterThanOrEqual(2);
    expect(thick.style.strokeWidth).toBe(50);
    expect('widths' in thin).toBe(false);
  });
  it('keep their varying width where it is wide enough to read', () => {
    const points = [{ x: 0, y: 0 }, { x: 9, y: 9 }, { x: 20, y: 0 }];
    const least = captureCopies([stroke(points, { strokeWidth: 0.001 })], 1)[0].style.strokeWidth;
    const widths = [0.1, 1, 3];
    const [wide] = captureCopies([{ ...stroke(points, { strokeWidth: least * 2 }), widths }], 1);
    expect(wide.style.strokeWidth).toBe(least * 2);
    expect(wide.widths).toEqual([0.5, 1, 3]);
    const [narrow] = captureCopies([{ ...stroke(points, { strokeWidth: least / 2 }), widths }], 1);
    expect(narrow.style.strokeWidth).toBe(least);
    expect(narrow.widths).toEqual([1, 1, 1.5]);
    // Dashed strokes do not show their widths, so the solid copy has none.
    expect('widths' in captureCopies([{ ...stroke(points, { dash: 'dotted' }), widths }], 1)[0]).toBe(false);
  });
});

describe('the replacement element', () => {
  const strokes = [
    stroke([{ x: 100, y: 200 }, { x: 160, y: 240 }], { stroke: '#e03131' }),
    stroke([{ x: 170, y: 200 }, { x: 300, y: 260 }, { x: 320, y: 200 }], { stroke: '#e03131' }),
    stroke([{ x: 330, y: 230 }, { x: 335, y: 231 }], { stroke: '#1971c2' }),
  ];
  const ink = contentBounds(strokes)!;

  it('matches the ink height, sits on its left edge, centred vertically, in the main stroke colour', () => {
    const el = buildLatexElement('$$x^2+1$$', strokes, defaultPrefs(), 1);
    expect(el.type).toBe('text');
    expect(el.text).toBe('$$x^2+1$$');
    expect(el.style.stroke).toBe('#e03131');
    expect(el.x).toBeCloseTo(ink.x);
    expect(el.h).toBeCloseTo(ink.h, 6);
    expect(el.y + el.h / 2).toBeCloseTo(ink.y + ink.h / 2, 6);
  });

  it('scales with the zoom (world units) and keeps the font size within screen-px bounds', () => {
    const z = 1e6;
    const scaled = strokes.map((s) => ({ ...s, x: s.x / z, y: s.y / z, w: s.w / z, h: s.h / z, points: s.points.map((p) => p / z), style: { ...s.style, strokeWidth: s.style.strokeWidth / z } }));
    const el = buildLatexElement('$$x$$', scaled, defaultPrefs(), z);
    expect(el.h).toBeCloseTo(contentBounds(scaled)!.h, 12);
    const giant = buildLatexElement('$$x$$', [stroke([{ x: 0, y: 0 }, { x: 10, y: 5000 }])], defaultPrefs(), 1);
    expect(giant.style.fontSize).toBe(LATEX_MAX_FONT_PX);
    const speck = buildLatexElement('$$x$$', [stroke([{ x: 0, y: 0 }, { x: 0.1, y: 0.1 }], { strokeWidth: 0.01 })], defaultPrefs(), 1);
    expect(speck.style.fontSize).toBe(LATEX_MIN_FONT_PX);
  });
});

describe('replaceStrokes', () => {
  function board() {
    const store = new Store();
    const a = stroke([{ x: 0, y: 0 }, { x: 10, y: 10 }]);
    const b = stroke([{ x: 20, y: 0 }, { x: 30, y: 10 }]);
    store.addElements([rect('under'), a, rect('between'), b, rect('over')]);
    store.commit();
    store.setSelection([a.id, b.id]);
    const el = buildLatexElement('$$x$$', [a, b], store.prefs, 1);
    return { store, a, b, el };
  }

  it('is one undo step: the text takes the topmost stroke place and is selected; undo brings the strokes back', () => {
    const { store, a, b, el } = board();
    const before = store.elements;
    expect(replaceStrokes(store, [a, b], new Set([a.id, b.id]), el)).toBe('replaced');
    expect(store.elements.map((e) => e.id)).toEqual(['under', 'between', el.id, 'over']);
    expect([...store.selection]).toEqual([el.id]);
    expect(store.hasUncommitted).toBe(false);
    store.undo();
    expect(store.elements).toBe(before);
    store.redo();
    expect(store.getElement(el.id)).toBeDefined();
  });

  it('leaves edited strokes and a changed selection alone', () => {
    const { store, a, b, el } = board();
    store.updateElements([{ ...a, x: a.x + 5 }]);
    store.commit();
    expect(replaceStrokes(store, [a, b], new Set([a.id, b.id]), el)).toBe('strokes-changed');
    expect(store.getElement(el.id)).toBeUndefined();

    const second = board();
    second.store.setSelection([second.a.id]);
    expect(replaceStrokes(second.store, [second.a, second.b], new Set([second.a.id, second.b.id]), second.el)).toBe('selection-changed');
    expect(second.store.getElement(second.b.id)).toBe(second.b);
  });
});

type Toast = [message: string, kind?: ToastKind];

function setup(opts: { settings?: SolveSettings; signedIn?: boolean; disabled?: readonly AiTool[] } = {}) {
  const store = new Store();
  store.setViewport({ w: 1000, h: 800 });
  const a = stroke([{ x: 100, y: 100 }, { x: 140, y: 130 }]);
  const b = stroke([{ x: 150, y: 100 }, { x: 190, y: 140 }]);
  const marker = stroke([{ x: 0, y: 0 }, { x: 50, y: 0 }], {}, true);
  store.addElements([a, b, marker, rect('box', 300, 300)]);
  store.commit();
  store.setSelection([a.id, b.id, marker.id]);

  const toasts: Toast[] = [];
  const statuses: (string | null)[] = [];
  const pointer = { busy: false };
  const captured: (readonly PathElement[])[] = [];
  const requests: { req: HandwritingRequest; done: Deferred<HandwritingResult> }[] = [];
  const app = {
    store,
    tools: { isBusy: () => pointer.busy, cancelGesture: () => false, pointerWorld: () => null },
    toast: (message: string, kind?: ToastKind) => toasts.push(kind === undefined ? [message] : [message, kind]),
    actions: {},
  } as unknown as App;
  const deps: HandwritingDeps = {
    loadSettings: () => opts.settings ?? KEYED,
    signedIn: () => opts.signedIn ?? true,
    capture: async (_app, strokes) => {
      captured.push(strokes);
      return CAPTURE;
    },
    request: (req) => {
      const done = defer<HandwritingResult>();
      requests.push({ req, done });
      return done.promise;
    },
    prepareMath: async () => undefined,
  };
  const session = new HandwritingSession(app, {
    deps,
    disabledTools: () => opts.disabled ?? [],
    boardId: () => 'board-1',
    onStatus: (s) => statuses.push(s?.message ?? null),
  });
  return { store, app, session, toasts, statuses, pointer, captured, requests, a, b, marker };
}

describe('HandwritingSession', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('captures only the pen strokes, then replaces them with one selected text element', async () => {
    const h = setup();
    const started = h.session.start();
    await flush();
    expect(h.captured).toEqual([[h.a, h.b]]);
    expect(h.requests).toHaveLength(1);
    expect(h.requests[0].req.settings).toBe(KEYED);
    expect(h.requests[0].req.boardId).toBe('board-1');
    expect(h.session.busy).toBe(true);
    expect(h.statuses.at(-1)).not.toBeNull();
    h.requests[0].done.resolve({ latex: 'x^2', confident: true });
    await started;
    const texts = h.store.elements.filter((e): e is TextElement => e.type === 'text');
    expect(texts).toHaveLength(1);
    expect(texts[0].text).toBe('$$x^2$$');
    expect(h.store.getElement(h.a.id)).toBeUndefined();
    expect(h.store.getElement(h.marker.id)).toBe(h.marker);
    expect(new Set(h.store.selection)).toEqual(new Set([h.marker.id, texts[0].id]));
    expect(h.toasts).toEqual([[MSG.done]]);
    expect(h.statuses.at(-1)).toBeNull();
    expect(h.session.busy).toBe(false);
    h.store.undo();
    expect(h.store.getElement(h.a.id)).toBe(h.a);
    expect(h.store.getElement(texts[0].id)).toBeUndefined();
  });

  it('says when unsure but still replaces', async () => {
    const h = setup();
    const started = h.session.start();
    await flush();
    h.requests[0].done.resolve({ latex: 'x', confident: false });
    await started;
    expect(h.toasts).toEqual([[MSG.unsure]]);
    expect(h.store.getElement(h.a.id)).toBeUndefined();
  });

  it('is unavailable with a reason, and needs a pen stroke selected', async () => {
    for (const [opts, reason] of [
      [{ settings: NO_KEY }, MSG.noKey],
      [{ signedIn: false }, MSG.signIn],
      [{ disabled: ['handwriting'] }, MSG.off],
    ] as const) {
      const h = setup(opts);
      expect(h.session.unavailableReason()).toBe(reason);
      await h.session.start();
      expect(h.toasts).toEqual([[reason, 'error']]);
      expect(h.requests).toHaveLength(0);
    }
    const h = setup();
    expect(h.session.unavailableReason()).toBeNull();
    h.store.setSelection([h.marker.id]);
    await h.session.start();
    expect(h.toasts).toEqual([[MSG.noStrokes]]);
    expect(h.captured).toHaveLength(0);
  });

  it('leaves the board unchanged on refusal, network failure and an empty reading', async () => {
    const failures: [unknown, string][] = [
      [new SolveError('refusal', 'The model declined to read this handwriting.'), 'The model declined to read this handwriting.'],
      [new SolveError('network', 'Could not reach the Claude API. Check your connection.'), 'Could not reach the Claude API. Check your connection.'],
      [new Error('boom'), MSG.failed],
    ];
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    for (const [err, message] of failures) {
      const h = setup();
      const before = h.store.elements;
      const started = h.session.start();
      await flush();
      h.requests[0].done.reject(err);
      await started;
      expect(h.store.elements).toBe(before);
      expect(h.toasts).toEqual([[message, 'error']]);
      expect(h.session.busy).toBe(false);
    }
    for (const result of [{ latex: '', confident: false }, { latex: '', confident: true }]) {
      const h = setup();
      const before = h.store.elements;
      const started = h.session.start();
      await flush();
      h.requests[0].done.resolve(result);
      await started;
      expect(h.store.elements).toBe(before);
      expect(h.toasts).toEqual([[MSG.unreadable, 'error']]);
    }
    warn.mockRestore();
    error.mockRestore();
  });

  it('does not clobber strokes edited or a selection changed while the request ran', async () => {
    const edited = setup();
    let started = edited.session.start();
    await flush();
    edited.store.updateElements([{ ...edited.a, x: edited.a.x + 10 }]);
    edited.store.commit();
    edited.requests[0].done.resolve({ latex: 'x', confident: true });
    await started;
    expect(edited.toasts).toEqual([[MSG.strokesChanged, 'error']]);
    expect(edited.store.elements.some((e) => e.type === 'text')).toBe(false);

    const reselected = setup();
    started = reselected.session.start();
    await flush();
    reselected.store.setSelection(['box']);
    reselected.requests[0].done.resolve({ latex: 'x', confident: true });
    await started;
    expect(reselected.toasts).toEqual([[MSG.selectionChanged, 'error']]);
    expect(reselected.store.getElement(reselected.a.id)).toBe(reselected.a);
  });

  it('waits for a running gesture before replacing', async () => {
    vi.useFakeTimers();
    const h = setup();
    h.pointer.busy = true;
    const started = h.session.start();
    await flush();
    h.requests[0].done.resolve({ latex: 'x', confident: true });
    await flush();
    expect(h.store.getElement(h.a.id)).toBe(h.a);
    h.pointer.busy = false;
    await vi.advanceTimersByTimeAsync(150);
    await started;
    expect(h.store.getElement(h.a.id)).toBeUndefined();
  });

  it('cancel stops the run and changes nothing; one run at a time', async () => {
    const h = setup();
    const started = h.session.start();
    await flush();
    await h.session.start();
    expect(h.toasts).toEqual([[MSG.busy]]);
    h.session.cancel();
    expect(h.requests[0].req.signal?.aborted).toBe(true);
    await started;
    h.requests[0].done.resolve({ latex: 'x', confident: true });
    await flush();
    expect(h.toasts).toEqual([[MSG.busy], [MSG.cancelled]]);
    expect(h.store.getElement(h.a.id)).toBe(h.a);
    expect(h.session.busy).toBe(false);
    expect(h.statuses.at(-1)).toBeNull();
  });

  it('drops the run when the board is replaced', async () => {
    const h = setup();
    const started = h.session.start();
    await flush();
    h.store.loadDocument({ elements: [] });
    await started;
    expect(h.toasts).toEqual([[MSG.boardChanged]]);
    expect(h.requests[0].req.signal?.aborted).toBe(true);
  });
});
