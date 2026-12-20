/**
 * The solve session's new paths, with fake dependencies (no network, no
 * pdf.js, no LaTeX): tool gating, LaTeX figures (compiled, repaired once, or
 * dropped), writing on the picture as one undo step, and the figure repair
 * request of client.ts with a fake SDK client.
 */
import type { BetaRawMessageStreamEvent } from '@anthropic-ai/sdk/resources/beta/messages';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AiTool } from '../server/protocol';
import type { App, ToastKind } from '../src/app';
import { Store } from '../src/core/store';
import type { ImageElement, Rect } from '../src/core/types';
import {
  buildRepairParams,
  REPAIR_ERROR_MAX_CHARS,
  REPAIR_SCHEMA,
  requestFigureRepair,
  type FigureRepairRequest,
  type SolveClientFactory,
  type SolveMessage,
  type SolveRequest,
} from '../src/solve/client';
import { SolveSession, type SolveDeps } from '../src/solve/session';
import { ThinkingLog } from '../src/solve/thinking';
import { SolveError, type SolveCapture, type SolveResult, type SolveSettings } from '../src/solve/types';
import { rect } from './helpers';

const KEYED: SolveSettings = { apiKey: 'sk-ant-test', model: 'claude-opus-5-5' };
const REGION: Rect = { x: 0, y: 0, w: 200, h: 100 };
/** A 400 x 200 px picture of the region grown a little: 2 px per world unit. */
const CAPTURE: SolveCapture = {
  imageBase64: 'AAAA',
  mediaType: 'image/png',
  width: 416,
  height: 216,
  typedText: ['2x + 3 = 11'],
  worldRect: { x: -4, y: -4, w: 208, h: 108 },
};
const TIKZ = '\\begin{tikzpicture}\\draw (0,0) -- (1,1);\\end{tikzpicture}';
const FIXED = '\\begin{tikzpicture}\\draw (0,0) -- (2,1);\\end{tikzpicture}';

function result(extra: Partial<SolveResult> = {}): SolveResult {
  return {
    problem: 'Solve 2x + 3 = 11',
    steps: [{ title: 'Subtract 3', text: '', math: '2x = 8' }],
    answer: 'x = 4',
    annotations: [],
    edits: [],
    drawings: [],
    graphs: [],
    diagrams: [],
    figures: [],
    ...extra,
  };
}

async function flush(): Promise<void> {
  for (let i = 0; i < 40; i++) await Promise.resolve();
}

const pdf = (): Blob => new Blob(['%PDF-1.5 fake'], { type: 'application/pdf' });

/** What renderLatex rejects with when pdflatex fails (as the account API's ApiFailure: a code and the TeX error). */
function latexError(message: string, code = 'latex_error'): Error {
  return Object.assign(new Error(message), { code, status: code === 'latex_error' ? 422 : 503 });
}

interface Harness {
  readonly store: Store;
  readonly session: SolveSession;
  readonly toasts: [string, ToastKind?][];
  readonly requests: SolveRequest[];
  readonly messages: string[];
}

function setup(opts: {
  answer?: SolveResult;
  settings?: SolveSettings;
  disabled?: readonly AiTool[];
  deps?: Partial<SolveDeps>;
  thinking?: ThinkingLog;
} = {}): Harness {
  const store = new Store();
  store.setViewport({ w: 1000, h: 800 });
  store.addElements([rect('q', 20, 20, 120, 40, '2x + 3 = 11')]);
  store.commit();
  const toasts: Harness['toasts'] = [];
  const requests: SolveRequest[] = [];
  const messages: string[] = [];
  store.subscribe(() => {
    const m = store.solve?.message;
    if (m && messages[messages.length - 1] !== m) messages.push(m);
  });
  const app = {
    store,
    tools: { isBusy: () => false, cancelGesture: () => false, pointerWorld: () => null },
    toast: (message: string, kind?: ToastKind) => {
      toasts.push(kind === undefined ? [message] : [message, kind]);
    },
    actions: {},
  } as unknown as App;
  const session = new SolveSession(app, {
    thinking: opts.thinking ?? new ThinkingLog(),
    deps: {
      capture: async () => CAPTURE,
      request: async (req) => {
        requests.push(req);
        return opts.answer ?? result();
      },
      loadSettings: () => opts.settings ?? KEYED,
      disabledTools: () => opts.disabled ?? [],
      measurePdf: async () => ({ width: 144, height: 108 }),
      repairFigure: async () => {
        throw new Error('no repair expected');
      },
      ...opts.deps,
    },
  });
  return { store, session, toasts, requests, messages };
}

const images = (store: Store): ImageElement[] => store.elements.filter((e): e is ImageElement => e.type === 'image');

afterEach(() => {
  vi.restoreAllMocks();
});

describe('gating', () => {
  it('refuses with a short explanation when Solve is turned off, before reading the board', async () => {
    const capture = vi.fn(async () => CAPTURE);
    const h = setup({ disabled: ['solve'], deps: { capture } });
    h.store.setSolve({ rect: REGION, phase: 'selecting' });
    await h.session.start(REGION);
    expect(h.toasts).toEqual([['Solve is turned off for this board.']]);
    expect(capture).not.toHaveBeenCalled();
    expect(h.requests).toEqual([]);
    expect(h.store.solve).toBeNull();
    await h.session.ask('What is 2 + 2?');
    expect(h.requests).toEqual([]);
  });

  it('offers the picture only with annotating on and allowed, and figures only with a renderer that is allowed', async () => {
    const render = async () => pdf();
    const offerOf = async (o: Parameters<typeof setup>[0]) => {
      const h = setup(o);
      await h.session.start(REGION);
      return h.requests[0].offer;
    };
    expect(await offerOf({})).toEqual({ annotate: true, figures: false });
    expect(await offerOf({ deps: { renderLatex: render } })).toEqual({ annotate: true, figures: true });
    expect(await offerOf({ disabled: ['annotate'], deps: { renderLatex: render } })).toEqual({ annotate: false, figures: true });
    expect(await offerOf({ settings: { ...KEYED, annotate: false } })).toEqual({ annotate: false, figures: false });
    expect(await offerOf({ disabled: ['figures'], deps: { renderLatex: render } })).toEqual({ annotate: true, figures: false });
    expect(await offerOf({ settings: { ...KEYED, visuals: false }, deps: { renderLatex: render } })).toEqual({ annotate: true, figures: false });
    // 'handwriting' is another tool's business.
    expect(await offerOf({ disabled: ['handwriting'] })).toEqual({ annotate: true, figures: false });
  });

  it('survives a disabledTools that throws', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const h = setup({
      deps: {
        disabledTools: () => {
          throw new Error('boom');
        },
      },
    });
    await h.session.start(REGION);
    expect(h.requests).toHaveLength(1);
    expect(error).toHaveBeenCalled();
  });
});

describe('writing on the picture', () => {
  it('inserts the marks on the picture and the column as one undo step', async () => {
    const answer = result({
      annotations: [{ kind: 'note', text: '$x = 4$', color: 'green', left: 40, top: 40, right: 260, bottom: 100, side: 'right' }],
      drawings: [{ kind: 'ellipse', frame: 'picture', points: [30, 30, 270, 110], text: '', color: 'red', size: 'medium' }],
    });
    const h = setup({ answer });
    const before = h.store.elements;
    await h.session.start(REGION);
    const added = h.store.elements.slice(before.length);
    expect(added.map((e) => e.type)).toEqual(expect.arrayContaining(['ellipse', 'rect', 'text']));
    // The ellipse sits on the picture, where its pixels are: 2 px per world unit from (-4, -4).
    const ring = added.find((e) => e.type === 'ellipse');
    expect(ring).toMatchObject({ x: 11, y: 11, w: 120, h: 40 });
    expect(h.toasts).toEqual([['Solved.']]);
    h.store.undo();
    expect(h.store.elements).toBe(before);
    h.store.redo();
    expect(h.store.elements).toHaveLength(before.length + added.length);
  });

  it('streams the thinking summary as before and anchors it around everything that was added', async () => {
    const thinking = new ThinkingLog();
    const h = setup({
      thinking,
      deps: {
        request: async (req) => {
          req.onThinking?.('Reading the picture.');
          return result({ annotations: [{ kind: 'note', text: 'here', color: 'blue', left: 0, top: 0, right: 10, bottom: 10, side: 'right' }] });
        },
      },
    });
    await h.session.start(REGION);
    expect(thinking.status).toBe('done');
    expect(thinking.text).toBe('Reading the picture.');
    const anchor = thinking.anchor as Rect;
    for (const el of h.store.elements.slice(1)) {
      expect(el.x).toBeGreaterThanOrEqual(anchor.x - 1e-9);
      expect(el.x + el.w).toBeLessThanOrEqual(anchor.x + anchor.w + 1e-9);
    }
  });
});

describe('LaTeX figures', () => {
  const withFigure = result({ figures: [{ title: 'Line', tikz: TIKZ }] });

  it('compiles a figure, stores the PDF and shows its first page, all in the one undo step', async () => {
    const renderLatex = vi.fn(async () => pdf());
    const measurePdf = vi.fn(async () => ({ width: 144, height: 108 }));
    const h = setup({ answer: withFigure, deps: { renderLatex, measurePdf } });
    const before = h.store.elements;
    await h.session.start(REGION);
    expect(renderLatex).toHaveBeenCalledWith(TIKZ);
    expect(h.messages).toContain('Drawing the figures…');
    const [image] = images(h.store);
    expect(image.page).toBe(1);
    // 144 x 108 pt is 192 x 144 px, enlarged by 1.5 (zoom 1).
    expect(image.w).toBeCloseTo(288, 6);
    expect(image.h).toBeCloseTo(216, 6);
    const asset = h.store.assets.get(image.assetId);
    expect(asset).toMatchObject({ mime: 'application/pdf', name: 'Line.pdf' });
    expect(measurePdf).toHaveBeenCalledWith(asset?.blob);
    expect(h.toasts).toEqual([['Solved.']]);
    h.store.undo();
    expect(h.store.elements).toBe(before);
  });

  it('sends a figure that did not compile back to the model once, with the error, and shows the repaired one', async () => {
    const renderLatex = vi.fn(async (source: string) => {
      if (source === TIKZ) throw latexError('! Undefined control sequence.\nl.3 \\drw');
      return pdf();
    });
    const repairFigure = vi.fn(async (_req: FigureRepairRequest) => FIXED);
    const h = setup({ answer: withFigure, deps: { renderLatex, repairFigure } });
    await h.session.start(REGION);
    expect(repairFigure).toHaveBeenCalledTimes(1);
    expect(repairFigure.mock.calls[0][0]).toMatchObject({ source: TIKZ, error: '! Undefined control sequence.\nl.3 \\drw', settings: KEYED });
    expect(renderLatex.mock.calls.map(([s]) => s)).toEqual([TIKZ, FIXED]);
    expect(images(h.store)).toHaveLength(1);
    expect(h.toasts).toEqual([['Solved.']]);
  });

  it('drops a figure that still fails after the repair, quietly, and inserts the rest', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const renderLatex = vi.fn(async () => {
      throw latexError('! Missing $ inserted.');
    });
    const repairFigure = vi.fn(async () => FIXED);
    const two = result({ figures: [{ title: 'A', tikz: TIKZ }, { title: 'B', tikz: 'other' }] });
    const h = setup({ answer: two, deps: { renderLatex, repairFigure } });
    await h.session.start(REGION);
    // Each figure is repaired once, and no more.
    expect(repairFigure).toHaveBeenCalledTimes(2);
    expect(renderLatex).toHaveBeenCalledTimes(4);
    expect(images(h.store)).toEqual([]);
    expect(h.store.assets.all()).toEqual([]);
    expect(h.store.elements.some((e) => e.type === 'text' && e.text === 'Answer: x = 4')).toBe(true);
    expect(h.toasts).toEqual([['Solved. 2 figures could not be drawn.']]);
  });

  it('does not ask for a repair when the server cannot compile at all', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const renderLatex = vi.fn(async () => {
      throw latexError('LaTeX is not available on this server.', 'latex_unavailable');
    });
    const repairFigure = vi.fn(async () => FIXED);
    const h = setup({ answer: withFigure, deps: { renderLatex, repairFigure } });
    await h.session.start(REGION);
    expect(repairFigure).not.toHaveBeenCalled();
    expect(h.toasts).toEqual([['Solved. One figure could not be drawn.']]);
  });

  it('drops a figure whose repair fails, or that cannot be measured', async () => {
    const failingRepair = setup({
      answer: withFigure,
      deps: {
        renderLatex: async (s) => (s === TIKZ ? Promise.reject(new Error('! Emergency stop.')) : pdf()),
        repairFigure: async () => {
          throw new SolveError('invalid', 'The model did not return a usable answer. Try again.');
        },
      },
    });
    await failingRepair.session.start(REGION);
    expect(images(failingRepair.store)).toEqual([]);
    expect(failingRepair.toasts).toEqual([['Solved. One figure could not be drawn.']]);

    const unmeasurable = setup({
      answer: withFigure,
      deps: { renderLatex: async () => pdf(), measurePdf: async () => Promise.reject(new Error('not a PDF')) },
    });
    await unmeasurable.session.start(REGION);
    expect(images(unmeasurable.store)).toEqual([]);
    expect(unmeasurable.toasts).toEqual([['Solved. One figure could not be drawn.']]);
  });

  it('ignores figures when no renderer is there, and compiles at most three', async () => {
    const none = setup({ answer: withFigure });
    await none.session.start(REGION);
    expect(images(none.store)).toEqual([]);
    expect(none.toasts).toEqual([['Solved.']]);

    const renderLatex = vi.fn(async () => pdf());
    const many = setup({ answer: result({ figures: Array.from({ length: 5 }, (_, i) => ({ title: `${i}`, tikz: `t${i}` })) }), deps: { renderLatex } });
    await many.session.start(REGION);
    expect(renderLatex).toHaveBeenCalledTimes(3);
    expect(images(many.store)).toHaveLength(3);
  });

  it('a cancel while figures compile inserts nothing and stores nothing', async () => {
    let finish: (blob: Blob) => void = () => {};
    const renderLatex = vi.fn(() => new Promise<Blob>((resolve) => (finish = resolve)));
    const h = setup({ answer: withFigure, deps: { renderLatex } });
    const before = h.store.elements;
    const started = h.session.start(REGION);
    await flush();
    expect(renderLatex).toHaveBeenCalled();
    h.session.cancel();
    finish(pdf());
    await started;
    expect(h.store.elements).toBe(before);
    expect(h.store.assets.all()).toEqual([]);
    expect(h.toasts).toEqual([['Solve cancelled.']]);
  });
});

describe('requestFigureRepair', () => {
  const req: FigureRepairRequest = { source: TIKZ, error: '! Undefined control sequence.', settings: KEYED };
  function fakeClient(message: SolveMessage, seen: unknown[] = []): SolveClientFactory {
    return () => ({
      stream(params) {
        seen.push(params);
        return {
          on(_event: 'streamEvent', _l: (event: BetaRawMessageStreamEvent) => void) {
            return this;
          },
          finalMessage: async () => message,
        };
      },
    });
  }
  const answer = (value: unknown): SolveMessage => ({ stop_reason: 'end_turn', content: [{ type: 'text', text: JSON.stringify(value) }] });

  it('asks once, with the figure and its error, for the corrected source only', async () => {
    const seen: unknown[] = [];
    expect(await requestFigureRepair(req, fakeClient(answer({ tikz: FIXED }), seen))).toBe(FIXED);
    expect(seen).toHaveLength(1);
    const params = buildRepairParams(req);
    expect(seen[0]).toEqual(params);
    expect(params).toMatchObject({
      model: 'claude-opus-5-5',
      betas: ['server-side-fallback-2026-07-01'],
      fallbacks: 'default',
      thinking: { type: 'adaptive', display: 'omitted' },
      output_config: { effort: 'low', format: { type: 'json_schema', schema: REPAIR_SCHEMA } },
    });
    expect(params).not.toHaveProperty('tool_choice');
    expect(JSON.stringify(params.messages)).toContain('! Undefined control sequence.');
    expect(JSON.stringify(params.messages)).toContain('\\\\draw (0,0)');
    expect(REPAIR_SCHEMA.required).toEqual(Object.keys(REPAIR_SCHEMA.properties));
    // A long log is cut.
    const long = buildRepairParams({ ...req, error: 'e'.repeat(10_000) });
    expect(JSON.stringify(long.messages).length).toBeLessThan(REPAIR_ERROR_MAX_CHARS + TIKZ.length + 500);
  });

  it('rejects an answer without a usable figure, and never calls out without a key', async () => {
    for (const message of [answer({ tikz: '' }), answer({ other: 1 }), answer(7), { stop_reason: 'end_turn', content: [{ type: 'text', text: 'nope' }] }, { stop_reason: 'refusal', content: [] }]) {
      await expect(requestFigureRepair(req, fakeClient(message))).rejects.toMatchObject({ kind: 'invalid' });
    }
    const factory = vi.fn(fakeClient(answer({ tikz: FIXED })));
    await expect(requestFigureRepair({ ...req, settings: { ...KEYED, apiKey: ' ' } }, factory)).rejects.toMatchObject({ kind: 'auth' });
    expect(factory).not.toHaveBeenCalled();
  });
});
