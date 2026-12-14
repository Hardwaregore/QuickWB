import { afterEach, describe, expect, it, vi } from 'vitest';
import type { App, ToastKind } from '../src/app';
import { screenToWorld, worldRectToScreen } from '../src/core/camera';
import { Store } from '../src/core/store';
import type { Point, Rect, WBElement } from '../src/core/types';
import type { SolveRequest } from '../src/solve/client';
import type { SolveBlock } from '../src/solve/layout';
import { REVEAL_MIN_ZOOM_SHARE, SOLVE_IDLE_POLL_MS, SolveSession } from '../src/solve/session';
import type { SolveDeps } from '../src/solve/session';
import { SolveError } from '../src/solve/types';
import type { SolveCapture, SolveErrorKind, SolveResult, SolveSettings } from '../src/solve/types';
import type { PointerSample, ToolContext } from '../src/tools/gesture';
import { SOLVE_MIN_PX, solveGesture } from '../src/tools/solve';
import { ids, rect } from './helpers';

const KEYED: SolveSettings = { apiKey: 'sk-ant-test', model: 'claude-opus-5-5' };
const NO_KEY: SolveSettings = { apiKey: '', model: 'claude-opus-5-5' };
const CAPTURE: SolveCapture = { imageBase64: 'AAAA', mediaType: 'image/png', width: 10, height: 10, typedText: ['2x + 3 = 11'] };
const RESULT: SolveResult = { problem: 'Solve 2x + 3 = 11', answer: 'x = 4', solution: '2x = 8\nx = 4', graphs: [], diagrams: [] };
/** The highlighted region used throughout: it covers the question element 'q'. */
const REGION: Rect = { x: 0, y: 0, w: 200, h: 100 };

const MSG = {
  busy: 'Still solving the previous question.',
  nothing: 'Nothing to solve there. Write or draw a question, then drag over it.',
  cancelled: 'Solve cancelled.',
  boardChanged: 'The board changed, so the answer was dropped.',
  solved: 'Solved.',
  tap: 'Drag over a question to solve it.',
};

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

/** Let every pending promise continuation run (works with fake timers: no timers involved). */
async function flush(): Promise<void> {
  for (let i = 0; i < 30; i++) await Promise.resolve();
}

type Toast = [message: string, kind?: ToastKind];

interface Harness {
  readonly store: Store;
  readonly app: App;
  readonly session: SolveSession;
  readonly toasts: Toast[];
  /** What app.tools.isBusy() reports. */
  readonly pointer: { busy: boolean };
  readonly captures: Deferred<SolveCapture>[];
  readonly requests: { req: SolveRequest; done: Deferred<SolveResult> }[];
  readonly dialogs: Deferred<SolveSettings | null>[];
  readonly layout: ReturnType<typeof vi.fn<SolveDeps['layout']>>;
  readonly loadSettings: ReturnType<typeof vi.fn<SolveDeps['loadSettings']>>;
  /** start() + run until the request is out (the capture resolves at once). */
  toRequest(region?: Rect): Promise<{ started: Promise<void>; req: SolveRequest; done: Deferred<SolveResult> }>;
}

let answerSeq = 0;

/** A stand-in for layoutSolveResult: two small boxes just below the region, sized in screen px. */
function fakeLayout(skipped: string[] = [], count = 2): SolveDeps['layout'] {
  return (result, region, _existing, zoom): SolveBlock => {
    const run = ++answerSeq;
    const size = 20 / zoom;
    const y = region.y + region.h + 30 / zoom;
    const elements = Array.from({ length: count }, (_, i) => rect(`ans${run}-${i}`, region.x + i * 2 * size, y, size, size, result.answer));
    return { elements, bounds: { x: region.x, y, w: Math.max(0, count * 2 - 1) * size, h: count > 0 ? size : 0 }, skipped };
  };
}

function setup(opts: { settings?: SolveSettings; layout?: SolveDeps['layout']; autoCapture?: boolean } = {}): Harness {
  const store = new Store();
  store.setViewport({ w: 1000, h: 800 });
  store.addElements([rect('q', 20, 20, 120, 40, '2x + 3 = 11')]);
  store.commit();

  const toasts: Toast[] = [];
  const pointer = { busy: false };
  const captures: Deferred<SolveCapture>[] = [];
  const requests: Harness['requests'] = [];
  const dialogs: Deferred<SolveSettings | null>[] = [];
  const layout = vi.fn(opts.layout ?? fakeLayout());
  const loadSettings = vi.fn(() => opts.settings ?? KEYED);

  const app = {
    store,
    tools: { isBusy: () => pointer.busy, cancelGesture: () => false, pointerWorld: () => null },
    toast: (message: string, kind?: ToastKind) => {
      toasts.push(kind === undefined ? [message] : [message, kind]);
    },
    actions: {},
  } as unknown as App;

  const session = new SolveSession(app, {
    openSettings: () => {
      const d = defer<SolveSettings | null>();
      dialogs.push(d);
      return d.promise;
    },
    deps: {
      capture: () => {
        const d = defer<SolveCapture>();
        captures.push(d);
        if (opts.autoCapture !== false) d.resolve(CAPTURE);
        return d.promise;
      },
      request: (req) => {
        const done = defer<SolveResult>();
        requests.push({ req, done });
        return done.promise;
      },
      loadSettings,
      layout,
    },
  });

  const toRequest: Harness['toRequest'] = async (region = REGION) => {
    const before = requests.length;
    const started = session.start(region);
    await flush();
    expect(requests.length).toBe(before + 1);
    return { started, ...requests[before] };
  };
  return { store, app, session, toasts, pointer, captures, requests, dialogs, layout, loadSettings, toRequest };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/** Failing solves are logged; keep the test output readable and let tests assert on it. */
function quietErrors(): ReturnType<typeof vi.spyOn> {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  return vi.spyOn(console, 'error').mockImplementation(() => {});
}

describe('SolveSession: the happy path', () => {
  it('captures, asks, and inserts the answer selected as one undo step', async () => {
    const h = setup();
    const { store, session } = h;
    const before = store.elements;
    store.setCamera({ x: -50, y: -50, z: 2 });

    const started = session.start(REGION);
    expect(session.busy).toBe(true);
    expect(store.solve).toEqual({ rect: REGION, phase: 'working', message: 'Reading the board…' });
    expect(h.captures).toHaveLength(1);
    await flush();

    const { req, done } = h.requests[0];
    expect(req.capture).toBe(CAPTURE);
    expect(req.settings).toBe(KEYED);
    expect(req.signal?.aborted).toBe(false);
    req.onStage?.('sending');
    expect(store.solve?.message).toBe('Sending…');
    req.onStage?.('thinking');
    expect(store.solve?.message).toBe('Thinking…');
    req.onStage?.('writing');
    expect(store.solve).toEqual({ rect: REGION, phase: 'working', message: 'Writing the answer…' });
    expect(store.elements).toBe(before);

    done.resolve(RESULT);
    await started;

    expect(h.layout).toHaveBeenCalledTimes(1);
    expect(h.layout).toHaveBeenCalledWith(RESULT, REGION, before, 2);
    const answer = store.elements.slice(1);
    expect(ids(store.elements)).toEqual(['q', ...ids(answer)]);
    expect(answer).toHaveLength(2);
    expect([...store.selection]).toEqual(ids(answer));
    expect(store.tool).toBe('select');
    expect(store.hasUncommitted).toBe(false);
    expect(store.solve).toBeNull();
    expect(session.busy).toBe(false);
    expect(h.toasts).toEqual([[MSG.solved]]);

    store.undo();
    expect(store.elements).toBe(before);
    expect(store.canUndo).toBe(true); // the step that added the question is still there
    store.redo();
    expect(ids(store.elements)).toEqual(['q', ...ids(answer)]);
    expect([...store.selection]).toEqual(ids(answer));
    expect(store.canRedo).toBe(false);
  });

  it('switches from the solve tool to select', async () => {
    const h = setup();
    h.store.setTool('solve');
    const { started, done } = await h.toRequest();
    done.resolve(RESULT);
    await started;
    expect(h.store.tool).toBe('select');
    expect(h.store.selection.size).toBe(2);
  });

  it('a locked solve tool stays: the answer is added unselected, as one undo step, and still revealed', async () => {
    const h = setup();
    const { store } = h;
    store.setToolLocked(true);
    store.setTool('solve');
    // The spot below the region is off screen: the reveal has to move the camera.
    store.setCamera({ x: 0, y: -720, z: 1 });
    const before = store.elements;
    const { started, done } = await h.toRequest();
    done.resolve(RESULT);
    await started;
    expect(store.tool).toBe('solve');
    expect(store.selection.size).toBe(0);
    expect(store.elements).toHaveLength(before.length + 2);
    expect(store.solve).toBeNull();
    expect(h.toasts).toEqual([[MSG.solved]]);
    expect(store.camera).not.toEqual({ x: 0, y: -720, z: 1 });
    expect(store.camera.z).toBeLessThanOrEqual(1);
    store.undo();
    expect(store.elements).toBe(before);
  });

  it('lays the answer out for the zoom the solve was started at', async () => {
    const h = setup();
    h.store.setCamera({ x: 0, y: 0, z: 2 });
    const { started, done } = await h.toRequest();
    h.store.setCamera({ x: 0, y: 0, z: 8 });
    done.resolve(RESULT);
    await started;
    expect(h.layout.mock.calls[0][3]).toBe(2);
  });

  it('normalises the region before using it', async () => {
    const h = setup();
    const { started, done } = await h.toRequest({ x: 200, y: 100, w: -200, h: -100 });
    expect(h.store.solve?.rect).toEqual(REGION);
    done.resolve(RESULT);
    await started;
    expect(h.layout.mock.calls[0][1]).toEqual(REGION);
  });

  it('ignores a stage reported after the request has settled', async () => {
    const h = setup();
    h.pointer.busy = true;
    vi.useFakeTimers();
    const { started, req, done } = await h.toRequest();
    done.resolve(RESULT);
    await flush();
    const waiting = h.store.solve?.message;
    req.onStage?.('thinking');
    expect(h.store.solve?.message).toBe(waiting);
    h.pointer.busy = false;
    await vi.advanceTimersByTimeAsync(SOLVE_IDLE_POLL_MS);
    await started;
    req.onStage?.('writing');
    expect(h.store.solve).toBeNull();
  });
});

describe('SolveSession: bringing the answer into view', () => {
  const onScreen = (store: Store, r: Rect): boolean => {
    const s = worldRectToScreen(store.camera, r);
    return s.x >= 0 && s.y >= 0 && s.x + s.w <= store.viewport.w && s.y + s.h <= store.viewport.h;
  };
  const far: SolveDeps['layout'] = (result, region) => ({
    elements: [rect('far', region.x, region.y + 5000, 300, 200, result.answer)],
    bounds: { x: region.x, y: region.y + 5000, w: 300, h: 200 },
    skipped: [],
  });

  it('leaves the camera alone when the answer is already visible', async () => {
    const h = setup();
    const camera = h.store.camera;
    const { started, done } = await h.toRequest();
    done.resolve(RESULT);
    await started;
    expect(h.store.camera).toBe(camera);
  });

  /** An answer `w` x `h` whose top is `dy` below the region's top. */
  const answerAt = (dy: number, w: number, h: number): SolveDeps['layout'] => (result, region) => ({
    elements: [rect('block', region.x, region.y + dy, w, h, result.answer)],
    bounds: { x: region.x, y: region.y + dy, w, h },
    skipped: [],
  });
  const solveWith = async (layout: SolveDeps['layout']): Promise<Harness> => {
    const h = setup({ layout });
    h.store.setCamera({ x: -10, y: -10, z: 1 });
    const { started, done } = await h.toRequest();
    done.resolve(RESULT);
    await started;
    return h;
  };

  it('zooms out a little (never in) to show the question and a longer answer together', async () => {
    // Question and answer are 900 px tall together; the view is 800 px.
    const h = await solveWith(answerAt(100, 300, 800));
    const cam = h.store.camera;
    expect(cam.z).toBeLessThan(1);
    expect(cam.z).toBeGreaterThanOrEqual(REVEAL_MIN_ZOOM_SHARE);
    expect(onScreen(h.store, REGION)).toBe(true);
    expect(onScreen(h.store, { x: REGION.x, y: REGION.y + 100, w: 300, h: 800 })).toBe(true);
  });

  it('goes to an answer that had to be placed far away, without shrinking the view to show both', async () => {
    const h = await solveWith(far);
    expect(h.store.camera.z).toBe(1);
    expect(onScreen(h.store, { x: REGION.x, y: REGION.y + 5000, w: 300, h: 200 })).toBe(true);
  });

  it('keeps a very long answer readable: its width fits, and the view starts at the question above it', async () => {
    const h = await solveWith(answerAt(100, 300, 4000));
    const { store } = h;
    expect(store.camera.z).toBeCloseTo(REVEAL_MIN_ZOOM_SHARE, 10);
    expect(onScreen(store, REGION)).toBe(true);
    const top = worldRectToScreen(store.camera, { x: REGION.x, y: REGION.y + 100, w: 300, h: 4000 });
    expect(top.x).toBeGreaterThanOrEqual(0);
    expect(top.x + top.w).toBeLessThanOrEqual(store.viewport.w);
    expect(top.y).toBeGreaterThan(0);
    expect(top.y).toBeLessThan(store.viewport.h / 2);
  });

  it('a very long answer far from its question: the view starts at the top of the answer', async () => {
    const h = await solveWith(answerAt(3000, 300, 4000));
    const { store } = h;
    expect(store.camera.z).toBeCloseTo(REVEAL_MIN_ZOOM_SHARE, 10);
    const top = worldRectToScreen(store.camera, { x: REGION.x, y: REGION.y + 3000, w: 300, h: 4000 });
    expect(top.y).toBeGreaterThan(0);
    expect(top.y).toBeLessThan(100);
  });

  it('an answer wider than the view is zoomed out as far as its width needs', async () => {
    const h = await solveWith(answerAt(100, 4000, 3000));
    const { store } = h;
    expect(store.camera.z).toBeLessThan(0.3);
    const s = worldRectToScreen(store.camera, { x: REGION.x, y: REGION.y + 100, w: 4000, h: 3000 });
    expect(s.x).toBeGreaterThanOrEqual(0);
    expect(s.x + s.w).toBeLessThanOrEqual(store.viewport.w);
  });

  it('only pans when both fit at the current zoom', async () => {
    const h = setup();
    // The answer lands just below the region; look somewhere else entirely.
    h.store.setCamera({ x: 40000, y: 40000, z: 1 });
    const { started, done } = await h.toRequest();
    done.resolve(RESULT);
    await started;
    expect(h.store.camera.z).toBe(1);
    expect(onScreen(h.store, REGION)).toBe(true);
    expect(onScreen(h.store, h.layout.mock.results[0].value.bounds)).toBe(true);
  });

  it('keeps the zoom depth when revealing at an extreme zoom', async () => {
    const z = 1e9;
    const h = setup();
    const tiny: Rect = { x: 20, y: 20, w: 200 / z, h: 100 / z };
    h.store.setCamera({ x: 20 + 9000 / z, y: 20 + 9000 / z, z });
    const { started, done } = await h.toRequest(tiny);
    done.resolve(RESULT);
    await started;
    expect(h.store.camera.z).toBe(z);
    expect(onScreen(h.store, h.layout.mock.results[0].value.bounds)).toBe(true);
  });
});

describe('SolveSession: early exits', () => {
  it('a second start while working only toasts; the first solve carries on', async () => {
    const h = setup();
    const first = await h.toRequest();
    const working = h.store.solve;

    await h.session.start({ x: 500, y: 500, w: 50, h: 50 });
    expect(h.toasts).toEqual([[MSG.busy]]);
    expect(h.store.solve).toBe(working);
    expect(h.requests).toHaveLength(1);
    expect(h.session.busy).toBe(true);

    first.done.resolve(RESULT);
    await first.started;
    expect(h.store.elements).toHaveLength(3);
    expect(h.toasts).toEqual([[MSG.busy], [MSG.solved]]);
  });

  it('an unusable region clears the dragged highlight without a word', async () => {
    const h = setup();
    for (const bad of [{ x: 0, y: 0, w: 0, h: 50 }, { x: NaN, y: 0, w: 10, h: 10 }, { x: 0, y: 0, w: Infinity, h: 10 }]) {
      h.store.setSolve({ rect: REGION, phase: 'selecting' });
      await h.session.start(bad);
      expect(h.store.solve).toBeNull();
    }
    expect(h.toasts).toEqual([]);
    expect(h.loadSettings).not.toHaveBeenCalled();
    expect(h.captures).toHaveLength(0);
    expect(h.session.busy).toBe(false);
  });

  it('an empty region clears the highlight and says what to do', async () => {
    const h = setup();
    const empty: Rect = { x: 600, y: 600, w: 100, h: 100 };
    h.store.setSolve({ rect: empty, phase: 'selecting' });
    await h.session.start(empty);
    expect(h.store.solve).toBeNull();
    expect(h.toasts).toEqual([[MSG.nothing]]);
    expect(h.loadSettings).not.toHaveBeenCalled();
    expect(h.dialogs).toHaveLength(0);
    expect(h.captures).toHaveLength(0);
  });

  it('a locked element is a question too', async () => {
    const h = setup();
    h.store.setElements([{ ...rect('sheet', 20, 20, 120, 40, 'worksheet'), locked: true }]);
    h.store.commit();
    const { started, done } = await h.toRequest();
    done.resolve(RESULT);
    await started;
    expect(h.toasts).toEqual([[MSG.solved]]);
  });

  it('without a key: keeps the highlight while the settings are open, and drops it when they are dismissed', async () => {
    const h = setup({ settings: NO_KEY });
    const started = h.session.start(REGION);
    await flush();
    expect(h.dialogs).toHaveLength(1);
    expect(h.store.solve).toEqual({ rect: REGION, phase: 'selecting' });
    expect(h.session.busy).toBe(false);
    expect(h.captures).toHaveLength(0);

    h.dialogs[0].resolve(null);
    await started;
    expect(h.store.solve).toBeNull();
    expect(h.toasts).toEqual([]);
    expect(h.captures).toHaveLength(0);
    expect(h.session.busy).toBe(false);
  });

  it('without a key: continues with the settings saved in the dialog', async () => {
    const h = setup({ settings: NO_KEY });
    const started = h.session.start(REGION);
    await flush();
    const saved: SolveSettings = { apiKey: 'sk-ant-new', model: 'claude-haiku-5-5' };
    h.dialogs[0].resolve(saved);
    await flush();
    expect(h.session.busy).toBe(true);
    expect(h.store.solve?.phase).toBe('working');
    expect(h.requests[0].req.settings).toBe(saved);
    h.requests[0].done.resolve(RESULT);
    await started;
    expect(h.store.elements).toHaveLength(3);
    expect(h.dialogs).toHaveLength(1);
  });

  it('without a key: settings saved without one end the solve instead of looping through the dialog', async () => {
    const h = setup({ settings: NO_KEY });
    const started = h.session.start(REGION);
    await flush();
    h.dialogs[0].resolve({ apiKey: '   ', model: 'claude-opus-5-5' });
    await started;
    expect(h.store.solve).toBeNull();
    expect(h.toasts).toEqual([['Add your Claude API key in Solve settings.', 'error']]);
    expect(h.captures).toHaveLength(0);
    expect(h.dialogs).toHaveLength(1);
  });

  it('without a key: the question was removed behind the dialog', async () => {
    const h = setup({ settings: NO_KEY });
    const started = h.session.start(REGION);
    await flush();
    h.store.removeElements(['q']);
    h.store.commit();
    h.dialogs[0].resolve(KEYED);
    await started;
    expect(h.toasts).toEqual([[MSG.nothing]]);
    expect(h.store.solve).toBeNull();
    expect(h.captures).toHaveLength(0);
  });

  it('a second start while the settings are open does not open them twice or steal the highlight', async () => {
    const h = setup({ settings: NO_KEY });
    const first = h.session.start(REGION);
    await flush();
    const other: Rect = { x: 10, y: 10, w: 150, h: 60 };
    h.store.setSolve({ rect: other, phase: 'selecting' });
    await h.session.start(other);
    expect(h.dialogs).toHaveLength(1);
    expect(h.toasts).toEqual([]);
    expect(h.store.solve).toEqual({ rect: REGION, phase: 'selecting' });
    h.dialogs[0].resolve(null);
    await first;
    expect(h.store.solve).toBeNull();
  });
});

describe('SolveSession: cancel', () => {
  it('is a no-op when idle', () => {
    const h = setup();
    h.session.cancel();
    expect(h.toasts).toEqual([]);
  });

  it('while the settings are open: the solve does not continue when they are saved later', async () => {
    const h = setup({ settings: NO_KEY });
    const started = h.session.start(REGION);
    await flush();
    h.session.cancel();
    expect(h.store.solve).toBeNull();
    expect(h.toasts).toEqual([[MSG.cancelled]]);
    await started; // resolves although the dialog is still open

    h.dialogs[0].resolve(KEYED);
    await flush();
    expect(h.captures).toHaveLength(0);
    expect(h.store.solve).toBeNull();
    expect(h.session.busy).toBe(false);
    expect(h.toasts).toEqual([[MSG.cancelled]]);
  });

  it('during the capture: nothing is sent', async () => {
    const h = setup({ autoCapture: false });
    const started = h.session.start(REGION);
    await flush();
    expect(h.session.busy).toBe(true);
    h.session.cancel();
    expect(h.store.solve).toBeNull();
    expect(h.session.busy).toBe(false);
    await started;

    h.captures[0].resolve(CAPTURE);
    await flush();
    expect(h.requests).toHaveLength(0);
    expect(h.toasts).toEqual([[MSG.cancelled]]);
  });

  it('during the request: aborts it and ends at once, even if the request never settles', async () => {
    const h = setup();
    const { started, req, done } = await h.toRequest();
    h.session.cancel();
    expect(req.signal?.aborted).toBe(true);
    expect(h.store.solve).toBeNull();
    expect(h.session.busy).toBe(false);
    await started;

    // A request that ignored the signal and answers anyway changes nothing.
    done.resolve(RESULT);
    await flush();
    expect(ids(h.store.elements)).toEqual(['q']);
    expect(h.layout).not.toHaveBeenCalled();
    expect(h.toasts).toEqual([[MSG.cancelled]]);
  });

  it('during the request: the abort error of the request adds no second toast', async () => {
    const h = setup();
    const { started, req, done } = await h.toRequest();
    req.signal?.addEventListener('abort', () => done.reject(new SolveError('aborted', 'Solve cancelled.')));
    h.session.cancel();
    await started;
    await flush();
    expect(h.toasts).toEqual([[MSG.cancelled]]);
  });

  it('while waiting for the board to be free: stops polling and inserts nothing', async () => {
    vi.useFakeTimers();
    const h = setup();
    h.pointer.busy = true;
    const { started, done } = await h.toRequest();
    done.resolve(RESULT);
    await flush();
    expect(h.session.busy).toBe(true);
    expect(vi.getTimerCount()).toBe(1);

    h.session.cancel();
    await started;
    expect(vi.getTimerCount()).toBe(0);
    h.pointer.busy = false;
    await vi.advanceTimersByTimeAsync(10 * SOLVE_IDLE_POLL_MS);
    expect(ids(h.store.elements)).toEqual(['q']);
    expect(h.toasts).toEqual([[MSG.cancelled]]);
  });

  it('a cancelled run that completes late neither clears nor inserts for the next run', async () => {
    const h = setup();
    const a = await h.toRequest();
    h.session.cancel();
    await a.started;

    const b = await h.toRequest();
    expect(b.req.signal).not.toBe(a.req.signal);
    expect(b.req.signal?.aborted).toBe(false);
    const working = h.store.solve;
    expect(working?.phase).toBe('working');

    a.req.onStage?.('writing');
    a.done.resolve(RESULT);
    await flush();
    expect(h.store.solve).toBe(working);
    expect(h.session.busy).toBe(true);
    expect(ids(h.store.elements)).toEqual(['q']);

    // ... and a late failure of the old run does not end the new one either.
    const c = setup();
    const c1 = await c.toRequest();
    c.session.cancel();
    const c2 = await c.toRequest();
    c1.done.reject(new SolveError('network', 'offline'));
    await flush();
    expect(c.session.busy).toBe(true);
    expect(c.store.solve?.phase).toBe('working');
    expect(c.toasts).toEqual([[MSG.cancelled]]);
    c2.done.resolve(RESULT);
    await c2.started;

    b.done.resolve(RESULT);
    await b.started;
    expect(h.store.elements).toHaveLength(3);
    expect(h.layout).toHaveBeenCalledTimes(1);
    expect(h.toasts).toEqual([[MSG.cancelled], [MSG.solved]]);
  });

  it('a new solve can start right after a cancel', async () => {
    const h = setup();
    await h.toRequest();
    h.session.cancel();
    const next = await h.toRequest();
    next.done.resolve(RESULT);
    await next.started;
    expect(h.toasts).toEqual([[MSG.cancelled], [MSG.solved]]);
  });
});

describe('SolveSession: the board changes meanwhile', () => {
  it('another board was opened: the answer is dropped and the request aborted right away', async () => {
    const h = setup();
    const { started, req, done } = await h.toRequest();
    const epoch = h.store.documentEpoch;
    h.store.loadDocument({ elements: [rect('other', 0, 0, 50, 50, 'other board')] });
    expect(h.store.documentEpoch).toBe(epoch + 1);

    // Not left hanging over the new board until the model answers.
    expect(h.store.solve).toBeNull();
    expect(req.signal?.aborted).toBe(true);
    expect(h.session.busy).toBe(false);
    expect(h.toasts).toEqual([[MSG.boardChanged]]);

    done.resolve(RESULT);
    await started;
    await flush();
    expect(ids(h.store.elements)).toEqual(['other']);
    expect(h.store.canUndo).toBe(false);
    expect(h.layout).not.toHaveBeenCalled();
    expect(h.toasts).toEqual([[MSG.boardChanged]]);
  });

  it('another board was opened behind the settings dialog: dropped silently', async () => {
    const h = setup({ settings: NO_KEY });
    const started = h.session.start(REGION);
    await flush();
    h.store.loadDocument({ elements: [rect('other', 0, 0, 50, 50, 'other board')] });
    expect(h.store.solve).toBeNull();
    await started;
    h.dialogs[0].resolve(KEYED);
    await flush();
    expect(h.toasts).toEqual([]);
    expect(h.captures).toHaveLength(0);
  });

  it('ordinary edits during the request do not disturb the solve', async () => {
    const h = setup();
    const { started, done } = await h.toRequest();
    h.store.addElements([rect('later', 600, 600)]);
    h.store.commit();
    done.resolve(RESULT);
    await started;
    expect(ids(h.store.elements).slice(0, 2)).toEqual(['q', 'later']);
    expect(h.store.elements).toHaveLength(4);
    expect(h.layout.mock.calls[0][2]).toHaveLength(2);
    h.store.undo();
    expect(ids(h.store.elements)).toEqual(['q', 'later']);
  });

  it('the user moved on to the pen: the answer is added without selection, tool or camera changes', async () => {
    const far: SolveDeps['layout'] = (result, region) => ({
      elements: [rect('far', region.x, region.y + 5000, 300, 200, result.answer)],
      bounds: { x: region.x, y: region.y + 5000, w: 300, h: 200 },
      skipped: [],
    });
    const h = setup({ layout: far });
    const { started, done } = await h.toRequest();
    h.store.setTool('pen');
    const camera = h.store.camera;
    const before = h.store.elements;
    done.resolve(RESULT);
    await started;

    expect(ids(h.store.elements)).toEqual(['q', 'far']);
    expect(h.store.tool).toBe('pen');
    expect(h.store.selection.size).toBe(0);
    expect(h.store.camera).toBe(camera);
    expect(h.store.hasUncommitted).toBe(false);
    expect(h.store.solve).toBeNull();
    expect(h.toasts).toEqual([[MSG.solved]]);
    h.store.undo();
    expect(h.store.elements).toBe(before);
  });

  it('export mode: the answer is added quietly, the select tool keeps no selection', async () => {
    const h = setup();
    const { started, done } = await h.toRequest();
    h.store.setMode('export');
    const camera = h.store.camera;
    done.resolve(RESULT);
    await started;
    expect(h.store.elements).toHaveLength(3);
    expect(h.store.selection.size).toBe(0);
    expect(h.store.mode).toBe('export');
    expect(h.store.camera).toBe(camera);
  });
});

describe('SolveSession: waiting for the board to be free', () => {
  it('inserts in the same tick as the result when nothing is going on', async () => {
    vi.useFakeTimers();
    const h = setup();
    const { started, done } = await h.toRequest();
    done.resolve(RESULT);
    await started;
    expect(h.store.elements).toHaveLength(3);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('holds the answer back while a pointer gesture runs', async () => {
    vi.useFakeTimers();
    const h = setup();
    const { started, done } = await h.toRequest();
    h.pointer.busy = true;
    done.resolve(RESULT);
    await flush();
    expect(ids(h.store.elements)).toEqual(['q']);
    expect(h.store.solve).toMatchObject({ rect: REGION, phase: 'working' });
    expect(h.store.solve?.message).not.toBe('Reading the board…');
    expect(h.session.busy).toBe(true);

    await vi.advanceTimersByTimeAsync(5 * SOLVE_IDLE_POLL_MS);
    expect(ids(h.store.elements)).toEqual(['q']);
    expect(h.layout).not.toHaveBeenCalled();

    h.pointer.busy = false;
    await vi.advanceTimersByTimeAsync(SOLVE_IDLE_POLL_MS);
    await started;
    expect(h.store.elements).toHaveLength(3);
    expect(h.store.solve).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
    expect(h.toasts).toEqual([[MSG.solved]]);
  });

  it('holds the answer back while text is being edited, so the edit keeps its own undo step', async () => {
    vi.useFakeTimers();
    const h = setup();
    const { store } = h;
    const { started, done } = await h.toRequest();
    store.setEditing('q');
    done.resolve(RESULT);
    await flush();
    await vi.advanceTimersByTimeAsync(3 * SOLVE_IDLE_POLL_MS);
    expect(store.elements).toHaveLength(1);

    // The text editor commits its change, then leaves editing.
    store.updateElements([rect('q', 20, 20, 120, 40, '2x + 3 = 13')]);
    store.commit();
    store.setEditing(null);
    const edited = store.elements;
    expect(store.elements).toHaveLength(1); // not from inside the store notification
    await vi.advanceTimersByTimeAsync(SOLVE_IDLE_POLL_MS);
    await started;

    expect(store.elements).toHaveLength(3);
    // The layout sees the board as it is now.
    expect(h.layout.mock.calls[0][2]).toBe(edited);
    store.undo();
    expect(store.elements).toBe(edited);
  });

  it('checks the board again after the wait: a board opened meanwhile gets nothing', async () => {
    vi.useFakeTimers();
    const h = setup();
    h.pointer.busy = true;
    const { started, done } = await h.toRequest();
    done.resolve(RESULT);
    await flush();
    h.store.loadDocument({ elements: [] });
    h.pointer.busy = false;
    await vi.advanceTimersByTimeAsync(2 * SOLVE_IDLE_POLL_MS);
    await started;
    expect(h.store.elements).toEqual([]);
    expect(h.toasts).toEqual([[MSG.boardChanged]]);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('SolveSession: failures', () => {
  const kinds: SolveErrorKind[] = ['rate_limit', 'overloaded', 'network', 'refusal', 'truncated', 'invalid', 'api'];
  for (const kind of kinds) {
    it(`${kind}: shows the error's message and gives the highlight back`, async () => {
      quietErrors();
      const h = setup();
      const { started, done } = await h.toRequest();
      done.reject(new SolveError(kind, `message for ${kind}`));
      await started;
      expect(h.toasts).toEqual([[`message for ${kind}`, 'error']]);
      expect(h.store.solve).toBeNull();
      expect(h.session.busy).toBe(false);
      expect(h.dialogs).toHaveLength(0);
      expect(ids(h.store.elements)).toEqual(['q']);
      expect(h.store.canRedo).toBe(false);
    });
  }

  it('auth: shows the message, then opens the settings; nothing is retried', async () => {
    quietErrors();
    const h = setup();
    const { started, done } = await h.toRequest();
    done.reject(new SolveError('auth', 'That API key was not accepted.'));
    await started;
    expect(h.toasts).toEqual([['That API key was not accepted.', 'error']]);
    expect(h.dialogs).toHaveLength(1);
    expect(h.store.solve).toBeNull();
    expect(h.session.busy).toBe(false);

    h.dialogs[0].resolve(KEYED);
    await flush();
    expect(h.requests).toHaveLength(1);
    expect(h.captures).toHaveLength(1);
  });

  it('a failure the toast explains is logged as a warning, not as an error', async () => {
    const errors = quietErrors();
    const warnings = vi.mocked(console.warn);
    const h = setup();
    const { started, done } = await h.toRequest();
    const rejected = new SolveError('auth', 'That API key was not accepted.');
    done.reject(rejected);
    await started;
    expect(warnings).toHaveBeenCalledWith('Solve failed', rejected);
    expect(errors).not.toHaveBeenCalled();
  });

  it('aborted without a cancel: ends quietly', async () => {
    const h = setup();
    const { started, done } = await h.toRequest();
    done.reject(new SolveError('aborted', 'Solve cancelled.'));
    await started;
    expect(h.toasts).toEqual([]);
    expect(h.store.solve).toBeNull();
    expect(h.session.busy).toBe(false);
  });

  it('a capture failure is reported and nothing is sent', async () => {
    quietErrors();
    const h = setup({ autoCapture: false });
    const started = h.session.start(REGION);
    await flush();
    h.captures[0].reject(new SolveError('invalid', 'Could not read that part of the board.'));
    await started;
    expect(h.toasts).toEqual([['Could not read that part of the board.', 'error']]);
    expect(h.requests).toHaveLength(0);
    expect(h.store.solve).toBeNull();
  });

  it('anything unexpected becomes a generic error; start() never rejects', async () => {
    const logged = quietErrors();
    const h = setup();
    const { started, done } = await h.toRequest();
    const boom = new TypeError('x is undefined');
    done.reject(boom);
    await expect(started).resolves.toBeUndefined();
    expect(h.toasts).toEqual([['Something went wrong while solving.', 'error']]);
    expect(logged).toHaveBeenCalledWith('Solve failed', boom);
    expect(h.store.solve).toBeNull();
    expect(h.session.busy).toBe(false);
  });

  it('dependencies that throw synchronously are failures like any other', async () => {
    quietErrors();
    const store = new Store();
    store.addElements([rect('q', 20, 20, 120, 40, 'q')]);
    store.commit();
    const toasts: Toast[] = [];
    const app = {
      store,
      tools: { isBusy: () => false, cancelGesture: () => false, pointerWorld: () => null },
      toast: (message: string, kind?: ToastKind) => void toasts.push(kind === undefined ? [message] : [message, kind]),
    } as unknown as App;

    const throwingCapture = new SolveSession(app, {
      openSettings: () => Promise.resolve(null),
      deps: {
        loadSettings: () => KEYED,
        capture: () => {
          throw new Error('not implemented');
        },
      },
    });
    await expect(throwingCapture.start(REGION)).resolves.toBeUndefined();
    expect(store.solve).toBeNull();
    expect(throwingCapture.busy).toBe(false);

    const throwingDialog = new SolveSession(app, {
      openSettings: () => {
        throw new Error('not implemented');
      },
      deps: { loadSettings: () => NO_KEY },
    });
    await expect(throwingDialog.start(REGION)).resolves.toBeUndefined();
    expect(store.solve).toBeNull();
    expect(toasts).toEqual([
      ['Something went wrong while solving.', 'error'],
      ['Something went wrong while solving.', 'error'],
    ]);
  });

  it('a layout that throws leaves the board untouched', async () => {
    quietErrors();
    const h = setup({
      layout: () => {
        throw new RangeError('bad layout');
      },
    });
    const before = h.store.elements;
    const { started, done } = await h.toRequest();
    done.resolve(RESULT);
    await started;
    expect(h.store.elements).toBe(before);
    expect(h.store.hasUncommitted).toBe(false);
    expect(h.toasts).toEqual([['Something went wrong while solving.', 'error']]);
    expect(h.store.solve).toBeNull();
  });

  it('the next solve works after a failure', async () => {
    quietErrors();
    const h = setup();
    const first = await h.toRequest();
    first.done.reject(new SolveError('network', 'offline'));
    await first.started;
    const second = await h.toRequest();
    expect(second.req.signal?.aborted).toBe(false);
    second.done.resolve(RESULT);
    await second.started;
    expect(h.store.elements).toHaveLength(3);
  });
});

describe('SolveSession: what could not be drawn', () => {
  it('one note: an error toast with it, the rest is still inserted', async () => {
    const h = setup({ layout: fakeLayout(['Could not graph "y = foo(x)"']) });
    const { started, done } = await h.toRequest();
    done.resolve(RESULT);
    await started;
    expect(h.store.elements).toHaveLength(3);
    expect(h.toasts).toEqual([['Could not graph "y = foo(x)"', 'error']]);
  });

  it('several notes: the first one and a count', async () => {
    const h = setup({ layout: fakeLayout(['first', 'second', 'third']) });
    const { started, done } = await h.toRequest();
    done.resolve(RESULT);
    await started;
    expect(h.toasts).toEqual([['first (+2 more)', 'error']]);
  });

  it('nothing at all to draw: no undo step, no claim of success', async () => {
    const h = setup({ layout: fakeLayout([], 0) });
    const before = h.store.elements;
    h.store.setTool('solve');
    const camera = h.store.camera;
    const { started, done } = await h.toRequest();
    done.resolve(RESULT);
    await started;
    expect(h.store.elements).toBe(before);
    expect(h.store.canRedo).toBe(false);
    expect(h.store.tool).toBe('solve');
    expect(h.store.camera).toBe(camera);
    expect(h.store.solve).toBeNull();
    expect(h.toasts).toHaveLength(1);
    expect(h.toasts[0][1]).toBe('error');
  });
});

// ------------------------------------------------------------------ gesture
describe('solveGesture', () => {
  interface GestureHarness {
    readonly store: Store;
    readonly ctx: ToolContext;
    readonly toasts: Toast[];
    readonly solveRegion: ReturnType<typeof vi.fn<(region: Rect) => void>>;
    at(x: number, y: number): PointerSample;
  }
  function gestureSetup(): GestureHarness {
    const store = new Store();
    store.setViewport({ w: 1000, h: 800 });
    store.setCamera({ x: 100, y: -50, z: 2 });
    store.setTool('solve');
    const toasts: Toast[] = [];
    const solveRegion = vi.fn<(region: Rect) => void>();
    const app = {
      store,
      actions: { solveRegion },
      toast: (message: string, kind?: ToastKind) => void toasts.push(kind === undefined ? [message] : [message, kind]),
    } as unknown as App;
    const at = (x: number, y: number): PointerSample => {
      const screen: Point = { x, y };
      return { screen, world: screenToWorld(store.camera, screen), shift: false, alt: false, coalesced: [screen] };
    };
    return { store, ctx: { app, store }, toasts, solveRegion, at };
  }

  it('draws the highlight in world units once the drag is long enough', () => {
    const g = gestureSetup();
    const gesture = solveGesture(g.ctx, g.at(100, 100));
    expect(gesture).not.toBeNull();
    expect(g.store.solve).toBeNull();
    gesture?.move(g.at(100 + SOLVE_MIN_PX - 3, 100 + 2));
    expect(g.store.solve).toBeNull();
    gesture?.move(g.at(300, 200));
    // screen (100,100)-(300,200) at camera (100,-50) x2
    expect(g.store.solve).toEqual({ rect: { x: 150, y: 0, w: 100, h: 50 }, phase: 'selecting' });
    // Dragging back past the start keeps a normalised rect.
    gesture?.move(g.at(60, 40));
    expect(g.store.solve?.rect).toEqual({ x: 130, y: -30, w: 20, h: 30 });
    expect(g.solveRegion).not.toHaveBeenCalled();
    expect(gesture?.cursor?.()).toBe('crosshair');
  });

  it('release: switches to select first, then hands the region over and leaves the highlight to the session', () => {
    const g = gestureSetup();
    const seen: { tool: string; phase: string | undefined }[] = [];
    g.solveRegion.mockImplementation(() => {
      seen.push({ tool: g.store.tool, phase: g.store.solve?.phase });
    });
    const gesture = solveGesture(g.ctx, g.at(100, 100));
    gesture?.move(g.at(200, 180));
    gesture?.up(g.at(300, 200));

    expect(g.solveRegion).toHaveBeenCalledTimes(1);
    expect(g.solveRegion).toHaveBeenCalledWith({ x: 150, y: 0, w: 100, h: 50 });
    expect(seen).toEqual([{ tool: 'select', phase: 'selecting' }]);
    expect(g.store.tool).toBe('select');
    expect(g.toasts).toEqual([]);

    // A cancel arriving after the release (the tool change) must not clear what the session now owns.
    gesture?.cancel();
    expect(g.store.solve).toEqual({ rect: { x: 150, y: 0, w: 100, h: 50 }, phase: 'selecting' });
  });

  it('release with a locked tool: stays in the solve tool', () => {
    const g = gestureSetup();
    g.store.setToolLocked(true);
    const gesture = solveGesture(g.ctx, g.at(100, 100));
    gesture?.up(g.at(300, 200));
    expect(g.store.tool).toBe('solve');
    expect(g.solveRegion).toHaveBeenCalledWith({ x: 150, y: 0, w: 100, h: 50 });
  });

  it('a tap asks for a drag instead of solving', () => {
    const g = gestureSetup();
    const gesture = solveGesture(g.ctx, g.at(100, 100));
    gesture?.up(g.at(101, 100));
    expect(g.solveRegion).not.toHaveBeenCalled();
    expect(g.store.solve).toBeNull();
    expect(g.store.tool).toBe('solve');
    expect(g.toasts).toEqual([[MSG.tap]]);
  });

  it('a highlight under the minimum on either side is dropped', () => {
    for (const [dx, dy] of [[300, SOLVE_MIN_PX - 1], [SOLVE_MIN_PX - 1, 300]]) {
      const g = gestureSetup();
      const gesture = solveGesture(g.ctx, g.at(100, 100));
      gesture?.move(g.at(100 + dx, 100 + dy));
      expect(g.store.solve?.phase).toBe('selecting');
      gesture?.up(g.at(100 + dx, 100 + dy));
      expect(g.store.solve).toBeNull();
      expect(g.solveRegion).not.toHaveBeenCalled();
      expect(g.store.tool).toBe('solve');
      expect(g.toasts).toEqual([[MSG.tap]]);
    }
    // Exactly the minimum is enough.
    const g = gestureSetup();
    const gesture = solveGesture(g.ctx, g.at(100, 100));
    gesture?.up(g.at(100 + SOLVE_MIN_PX, 100 + SOLVE_MIN_PX));
    expect(g.solveRegion).toHaveBeenCalledTimes(1);
  });

  it('measures the highlight on screen at any zoom depth', () => {
    for (const z of [1e-9, 1e9]) {
      const g = gestureSetup();
      g.store.setCamera({ x: 5, y: 5, z });
      const gesture = solveGesture(g.ctx, g.at(100, 100));
      gesture?.up(g.at(300, 200));
      expect(g.solveRegion).toHaveBeenCalledTimes(1);
      const r = g.solveRegion.mock.calls[0][0];
      expect(r.w * z).toBeCloseTo(200, 3);
      expect(r.h * z).toBeCloseTo(100, 3);
    }
  });

  it('cancel clears the highlight being dragged and sends nothing', () => {
    const g = gestureSetup();
    const gesture = solveGesture(g.ctx, g.at(100, 100));
    gesture?.move(g.at(300, 200));
    gesture?.cancel();
    expect(g.store.solve).toBeNull();
    expect(g.solveRegion).not.toHaveBeenCalled();
    expect(g.toasts).toEqual([]);
    expect(g.store.tool).toBe('solve');
  });

  it('there is no gesture while a solve is working, and its highlight is not touched', () => {
    const g = gestureSetup();
    g.store.setSolve({ rect: REGION, phase: 'working', message: 'Thinking…' });
    const working = g.store.solve;
    expect(solveGesture(g.ctx, g.at(100, 100))).toBeNull();
    expect(g.toasts).toEqual([[MSG.busy]]);
    expect(g.store.solve).toBe(working);
  });

  it('a solve that starts working mid-drag keeps its highlight', () => {
    const g = gestureSetup();
    const gesture = solveGesture(g.ctx, g.at(100, 100));
    gesture?.move(g.at(200, 200));
    g.store.setSolve({ rect: REGION, phase: 'working', message: 'Thinking…' });
    const working = g.store.solve;
    gesture?.move(g.at(300, 300));
    expect(g.store.solve).toBe(working);
    gesture?.cancel();
    expect(g.store.solve).toBe(working);

    const again = solveGesture(g.ctx, g.at(100, 100));
    expect(again).toBeNull();
  });

  it('end to end with a session: the released highlight becomes the working one and survives the late cancel', async () => {
    const h = setup();
    h.store.setTool('solve');
    const toasts = h.toasts;
    (h.app as { actions: unknown }).actions = { solveRegion: (region: Rect) => void h.session.start(region) };
    const at = (x: number, y: number): PointerSample => {
      const screen: Point = { x, y };
      return { screen, world: screenToWorld(h.store.camera, screen), shift: false, alt: false, coalesced: [screen] };
    };
    const gesture = solveGesture({ app: h.app, store: h.store }, at(0, 0));
    gesture?.move(at(100, 50));
    gesture?.up(at(200, 100));

    expect(h.store.tool).toBe('select');
    expect(h.store.solve).toEqual({ rect: REGION, phase: 'working', message: 'Reading the board…' });
    gesture?.cancel();
    expect(h.store.solve?.phase).toBe('working');

    await flush();
    h.requests[0].done.resolve(RESULT);
    await flush();
    expect(h.store.elements).toHaveLength(3);
    expect(h.store.selection.size).toBe(2);
    expect(h.store.solve).toBeNull();
    expect(toasts).toEqual([[MSG.solved]]);
  });
});
