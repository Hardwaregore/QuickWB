/**
 * Runs a solve from highlight to inserted answer and owns `store.solve` while
 * it is 'working'. One solve at a time. Owner: solve-session agent.
 *
 * start(region):
 *  1. Already working -> toast "Still solving the previous question." and return
 *     (the running solve and its highlight are left alone). A solve that is still
 *     waiting for its settings dialog (step 4) also keeps its place: the new call
 *     is dropped without a toast (the dialog is in front of the user).
 *  2. normalizeRegion; unusable -> clear a 'selecting' highlight, return.
 *  3. Nothing in the region (elementsInRegion is empty) -> clear the highlight,
 *     toast "Nothing to solve there. Write or draw a question, then drag over it." and return.
 *  4. settings = deps.loadSettings(). No API key -> keep the highlight
 *     (phase 'selecting') and await opts.openSettings(); null (dismissed) ->
 *     clear the highlight and return; saved without a key -> clear the highlight,
 *     error toast "Add your Claude API key in Solve settings." and return (the dialog
 *     is not reopened); otherwise continue with the saved settings (after
 *     repeating check 3: the board may have changed behind the dialog).
 *  5. store.setSolve({ rect, phase: 'working', message: 'Reading the board…' });
 *     remember zoom = store.camera.z (epoch = store.documentEpoch is remembered
 *     from step 4 on).
 *  6. capture = await deps.capture(app, rect); result = await deps.request({ capture,
 *     settings, signal, onStage }) -- stages update the message:
 *     sending 'Sending…', thinking 'Thinking…', writing 'Writing the answer…'.
 *  7. Wait until the board can take the answer: no pointer gesture running
 *     (app.tools.isBusy()) and no text being edited (store.editingId === null),
 *     polling every 100 ms (message 'Answer ready. Finish what you are doing…');
 *     cancel() also ends this wait. When the board is free already, the answer
 *     is inserted in the same tick as the result arrives.
 *  8. If store.documentEpoch changed (another board was opened) -> toast
 *     "The board changed, so the answer was dropped." and stop. This is noticed
 *     the moment the board is replaced (the request is aborted, the highlight
 *     cleared), not only when the answer arrives; while still at step 4 the
 *     solve is dropped without a toast (there is no answer yet).
 *  9. block = deps.layout(result, rect, store.elements, zoom). Insert as ONE undo step:
 *     - if store.mode === 'board' and the tool is 'solve' or 'select': setTool('select'),
 *       addElements(block.elements, { select: true }), commit(), then reveal the block
 *       (if it is not fully inside chromeFreeArea of the viewport: fitRect on the union of
 *       region and block with 48 px padding and maxZoom = current zoom, i.e. pan or zoom
 *       OUT only, like io/files.ts frameImported -- but an answer has to stay readable, so
 *       the zoom never drops below REVEAL_MIN_ZOOM_SHARE of the current one for that: when
 *       the two do not fit together the answer alone is shown, and when even that is too
 *       long its width is fitted and the view starts at its top, question included when
 *       that is right above it);
 *     - but a LOCKED solve tool ("keep tool active") stays: the answer is added without
 *       being selected (only the select tool holds a selection) and is still revealed, so
 *       the next question can be highlighted straight away;
 *     - otherwise (the user moved on to drawing with another tool, or is exporting):
 *       addElements(block.elements) without selecting or touching tool / camera, commit().
 *     Toast "Solved." -- or, when block.skipped is not empty, an error toast with the first
 *     note (" (+N more)" when several). A block without elements inserts nothing and
 *     gives the error toast "There was nothing to draw for that." (or the first note).
 * 10. Always: store.setSolve(null) when this run still owns the highlight.
 *
 * Failures (SolveError from capture / request; anything else is wrapped as kind 'api').
 * A SolveError is an expected outcome that the toast reports (a rejected key, a busy API,
 * a refusal ...): it is logged with console.warn for whoever wants the cause; only
 * something that is not a SolveError is a bug and goes to console.error.
 *  - 'aborted': no toast unless the user cancelled (cancel() toasts "Solve cancelled.").
 *  - 'auth': error toast with the message, then opts.openSettings() so the key can be fixed
 *    (the solve is not retried automatically, and start() does not wait for the dialog).
 *  - everything else: error toast with the message.
 * start() never rejects.
 *
 * QUESTIONS (question.ts): start() takes the question the solve tool armed. It
 * goes with the picture; with one, an empty region is not refused (step 3) and
 * the question is asked without a picture. ask() is the same run with no region
 * at all: the answer is laid out in the middle of the view, or in the nearest
 * free spot when something is there (deps.layoutInView, at the current zoom).
 * The typed question is cleared once it is answered.
 *
 * THINKING (thinking.ts): from step 5 the log takes the streamed summary (not
 * with "show thinking" off). It stays after the run, unless nothing had arrived
 * when the run failed or was cancelled; a replaced board drops it.
 *
 * Math in the reply loads the typesetting engine before step 9, so the block is
 * measured as it will be drawn.
 *
 * cancel(): abort the running request / wait, clear the highlight, toast "Solve cancelled."
 * No-op when idle. A solve waiting for its settings dialog counts as running: it is
 * dropped the same way and does not continue when the dialog is saved later.
 *
 * OWNERSHIP: each start() that gets past step 3 is a Run object, and `this.run`
 * is the one that owns store.solve. cancel() and a board replacement disown the
 * run before anything else, so whatever a disowned run's promises do later
 * (resolve, reject, report a stage) is ignored: it never clears the highlight
 * of, or inserts for, a newer run. Every await also ends as soon as the run's
 * AbortController fires, so start() resolves promptly after cancel() even when
 * a dependency ignores the signal.
 */
import type { App } from '../app';
import { clampZoom, fitRect, screenToWorld, worldRectToScreen } from '../core/camera';
import { unionRects } from '../core/geometry';
import type { Store } from '../core/store';
import type { Camera, Rect, WBElement } from '../core/types';
import { loadMath, mathReady } from '../math/engine';
import { hasMathMarkup } from '../math/segments';
import { chromeFreeArea } from '../ui/dom';
import { captureRegion, elementsInRegion, normalizeRegion } from './capture';
import type { SolveRequest } from './client';
import { layoutSolveResult, layoutSolveResultInView } from './layout';
import type { SolveBlock } from './layout';
import { registerAsker, settleQuestion, takeArmedQuestion } from './question';
import { loadSolveSettings } from './settings';
import { thinkingLog, type ThinkingLog } from './thinking';
import type { SolveCapture, SolveResult, SolveSettings, SolveStage } from './types';
import { SolveError, solveOptions } from './types';

export interface SolveDeps {
  capture(app: App, region: Rect): Promise<SolveCapture>;
  /** Default: lazily `import('./client')` and call requestSolve. */
  request(req: SolveRequest): Promise<SolveResult>;
  loadSettings(): SolveSettings;
  /** Default: layoutSolveResult. */
  layout(result: SolveResult, region: Rect, existing: readonly WBElement[], zoom: number): SolveBlock;
  /** For a question without a region. Default: layoutSolveResultInView. */
  layoutInView(result: SolveResult, view: Rect, zoom: number, existing: readonly WBElement[]): SolveBlock;
}

export interface SolveSessionOptions {
  /** Open the settings dialog; resolves with the saved settings, or null when dismissed. */
  openSettings(): Promise<SolveSettings | null>;
  /** Where the thinking summary goes. Default: the app's thinkingLog. */
  readonly thinking?: ThinkingLog;
  /** Overrides for tests. */
  readonly deps?: Partial<SolveDeps>;
}

/** How often step 7 looks whether the board is free again. */
export const SOLVE_IDLE_POLL_MS = 100;
/** Screen px kept around the answer when the camera has to move to show it. */
const REVEAL_PADDING_PX = 48;
/** Revealing an answer never zooms out below this share of the current zoom just to show more of it: it must stay readable. */
export const REVEAL_MIN_ZOOM_SHARE = 0.7;

const MSG = {
  busy: 'Still solving the previous question.',
  nothing: 'Nothing to solve there. Write or draw a question, then drag over it.',
  noKey: 'Add your Claude API key in Solve settings.',
  cancelled: 'Solve cancelled.',
  boardChanged: 'The board changed, so the answer was dropped.',
  solved: 'Solved.',
  empty: 'There was nothing to draw for that.',
  failed: 'Something went wrong while solving.',
  offline: 'Could not load the solver. Check your connection and try again.',
} as const;

const PROGRESS = {
  reading: 'Reading the board…',
  waiting: 'Answer ready. Finish what you are doing…',
} as const;

const STAGE_MESSAGES: Readonly<Record<SolveStage, string>> = {
  sending: 'Sending…',
  thinking: 'Thinking…',
  writing: 'Writing the answer…',
};

const DEFAULT_DEPS: SolveDeps = {
  capture: captureRegion,
  request: async (req) => {
    // Loaded on first use so the SDK stays out of the main bundle.
    let client: typeof import('./client');
    try {
      client = await import('./client');
    } catch (err) {
      throw new SolveError('network', MSG.offline, { cause: err });
    }
    return client.requestSolve(req);
  },
  loadSettings: loadSolveSettings,
  layout: layoutSolveResult,
  layoutInView: layoutSolveResultInView,
};

/** The part of the board that no chrome covers, world units. */
export function visibleArea(store: Store): Rect {
  const vp = store.viewport;
  // No DOM (unit tests): nothing floats over the board.
  const area = typeof document === 'undefined' ? { x: 0, y: 0, w: vp.w, h: vp.h } : chromeFreeArea(vp.w, vp.h);
  const origin = screenToWorld(store.camera, area);
  return { x: origin.x, y: origin.y, w: area.w / store.camera.z, h: area.h / store.camera.z };
}

/**
 * Pan (or zoom out a little, never in) so a new block is in view, with what it
 * answers (`region`) when both fit at a readable size; unless the block already
 * is in view.
 */
export function revealBlock(store: Store, region: Rect, bounds: Rect): void {
  const vp = store.viewport;
  if (!(vp.w > 0 && vp.h > 0) || store.mode !== 'board') return;
  if (![bounds.x, bounds.y, bounds.w, bounds.h].every(Number.isFinite)) return;
  // No DOM (unit tests): nothing floats over the board.
  const area = typeof document === 'undefined' ? { x: 0, y: 0, w: vp.w, h: vp.h } : chromeFreeArea(vp.w, vp.h);
  const s = worldRectToScreen(store.camera, bounds);
  if (s.x >= area.x && s.y >= area.y && s.x + s.w <= area.x + area.w && s.y + s.h <= area.y + area.h) return;
  const pad = Math.min(REVEAL_PADDING_PX, area.w / 8, area.h / 8);
  const view = { w: area.w, h: area.h };
  /** `camera` frames something in a viewport the size of the free area; shift it to where that area is. */
  const show = (camera: Camera): void => store.setCamera({ x: camera.x - area.x / camera.z, y: camera.y - area.y / camera.z, z: camera.z });
  const zoom = store.camera.z;
  const readable = zoom * REVEAL_MIN_ZOOM_SHARE;

  const both = fitRect(unionRects(region, bounds), view, pad, { maxZoom: zoom });
  if (both.z >= readable) return show(both);
  // Too far apart, or too much, to show together at a readable size: the answer comes first.
  const answer = fitRect(bounds, view, pad, { maxZoom: zoom });
  if (answer.z >= readable) return show(answer);
  // Even the answer alone is too long. Fit its width and start reading at the top, from the question when that is right above.
  const side = Math.min(pad, area.w / 16);
  const z = clampZoom(Math.max(answer.z, Math.min(readable, (area.w - 2 * side) / bounds.w)));
  const lead = bounds.y - region.y;
  const top = lead > 0 && lead * z <= area.h / 3 ? region.y : bounds.y;
  show({ x: bounds.x + bounds.w / 2 - area.w / (2 * z), y: top - pad / z, z });
}

/** One start() call from step 4 on. Identity is the ownership token (see the file comment). */
interface Run {
  readonly rect: Rect;
  readonly epoch: number;
  readonly controller: AbortController;
  /** False while waiting for the settings dialog (step 4), true from step 5. */
  working: boolean;
}

function hasKey(settings: SolveSettings): boolean {
  return typeof settings.apiKey === 'string' && settings.apiKey.trim() !== '';
}

function toSolveError(err: unknown): SolveError {
  return err instanceof SolveError ? err : new SolveError('api', MSG.failed, { cause: err });
}

/** `promise`, or a rejection with SolveError('aborted') as soon as the signal fires, whichever comes first. */
function untilAborted<T>(signal: AbortSignal, promise: Promise<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(new SolveError('aborted', MSG.cancelled));
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
    // Both outcomes are handled here, so a late rejection of an abandoned promise is never "unhandled".
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (err: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      },
    );
  });
}

export class SolveSession {
  private readonly deps: SolveDeps;
  /** The run that owns store.solve, or null when idle. */
  private run: Run | null = null;
  private readonly thinking: ThinkingLog;

  constructor(
    private readonly app: App,
    private readonly opts: SolveSessionOptions,
  ) {
    const deps: SolveDeps = { ...DEFAULT_DEPS };
    const overrides: Partial<SolveDeps> = opts.deps ?? {};
    if (overrides.capture) deps.capture = overrides.capture;
    if (overrides.request) deps.request = overrides.request;
    if (overrides.loadSettings) deps.loadSettings = overrides.loadSettings;
    if (overrides.layout) deps.layout = overrides.layout;
    if (overrides.layoutInView) deps.layoutInView = overrides.layoutInView;
    this.deps = deps;
    this.thinking = opts.thinking ?? thinkingLog;
    registerAsker(app, (question) => void this.ask(question));
  }

  /** True from step 5 until the run ends. */
  get busy(): boolean {
    return this.run !== null && this.run.working;
  }

  start(region: Rect): Promise<void> {
    // Taken even when this call is dropped: it belongs to this region only.
    return this.guarded(region, takeArmedQuestion());
  }

  /** A typed question on its own, with no region. */
  ask(question: string): Promise<void> {
    const trimmed = question.trim();
    return trimmed === '' ? Promise.resolve() : this.guarded(null, trimmed);
  }

  cancel(): void {
    const run = this.run;
    if (!run) return;
    const hadStarted = run.working;
    this.disown(run);
    if (hadStarted) this.endThinking(run.rect);
    this.app.toast(MSG.cancelled);
  }

  private guarded(region: Rect | null, question: string): Promise<void> {
    return this.execute(region, question).catch((err: unknown) => {
      // execute() reports its own failures; this only keeps the "never rejects" promise if reporting itself fails.
      console.error('Solve failed', err);
    });
  }

  /** A run that failed or was cancelled keeps what had been streamed, to be read. */
  private endThinking(rect: Rect): void {
    if (this.thinking.status !== 'live') return;
    if (this.thinking.text === '') this.thinking.clear();
    else this.thinking.finish(rect);
  }

  // ------------------------------------------------------------ the run
  private async execute(region: Rect | null, question: string): Promise<void> {
    const { app, opts, deps } = this;
    const { store } = app;

    const live = this.run;
    if (live) {
      if (live.working) app.toast(MSG.busy);
      // A caller may have painted its own highlight over the one of the solve still waiting for its settings.
      else store.setSolve({ rect: live.rect, phase: 'selecting' });
      return;
    }
    // Without a region the question sits at the centre of the view.
    const view = region ? null : visibleArea(store);
    const rect = view ? { x: view.x + view.w / 2, y: view.y + view.h / 2, w: 0, h: 0 } : normalizeRegion(region);
    if (!rect) {
      this.clearSelecting();
      return;
    }
    /** A typed question needs nothing on the board; otherwise the region is the question. */
    const nothingThere = (): boolean => question === '' && elementsInRegion(store.elements, rect).length === 0;
    if (nothingThere()) {
      this.clearSelecting();
      app.toast(MSG.nothing);
      return;
    }

    const run: Run = { rect, epoch: store.documentEpoch, controller: new AbortController(), working: false };
    const { signal } = run.controller;
    this.run = run;
    // Another board was opened: the region means nothing there. Stop now instead of
    // leaving the highlight on the new board until the answer arrives.
    const stopWatching = store.subscribe(() => {
      if (this.run !== run || store.documentEpoch === run.epoch) return;
      const hadStarted = run.working;
      this.disown(run);
      if (hadStarted) {
        this.thinking.clear();
        app.toast(MSG.boardChanged);
      }
    });

    try {
      let settings = deps.loadSettings();
      if (!hasKey(settings)) {
        store.setSolve({ rect, phase: 'selecting' });
        const saved = await untilAborted(signal, opts.openSettings());
        if (this.run !== run || !saved) return;
        if (!hasKey(saved)) {
          app.toast(MSG.noKey, 'error');
          return;
        }
        settings = saved;
        if (nothingThere()) {
          app.toast(MSG.nothing);
          return;
        }
      }

      run.working = true;
      const zoom = store.camera.z;
      this.setMessage(run, PROGRESS.reading);

      const showThinking = solveOptions(settings).showThinking;
      if (showThinking) this.thinking.begin();
      else this.thinking.clear();

      // A question over blank board (or over none) is sent without a picture.
      const blank = question !== '' && (region === null || elementsInRegion(store.elements, rect).length === 0);
      const seen: SolveCapture = blank
        ? { imageBase64: '', mediaType: 'image/png', width: 0, height: 0, typedText: [] }
        : await untilAborted(signal, deps.capture(app, rect));
      if (this.run !== run) return;
      const capture = question === '' ? seen : { ...seen, question };

      let streaming = true;
      const result = await untilAborted(
        signal,
        deps.request({
          capture,
          settings,
          signal,
          onStage: (stage) => {
            if (streaming) this.setMessage(run, STAGE_MESSAGES[stage]);
          },
          onThinking: (delta) => {
            if (streaming && this.run === run && showThinking) this.thinking.append(delta);
          },
        }),
      ).finally(() => {
        streaming = false;
      });
      if (this.run !== run) return;

      if (!mathReady() && [result.problem, result.answer, result.solution].some(hasMathMarkup)) {
        await untilAborted(signal, loadMath());
        if (this.run !== run) return;
      }
      if (!this.boardIsFree()) {
        this.setMessage(run, PROGRESS.waiting);
        await this.untilBoardIsFree(signal);
        if (this.run !== run) return;
      }
      if (store.documentEpoch !== run.epoch) {
        this.thinking.clear();
        app.toast(MSG.boardChanged);
        return;
      }

      const block = region ? deps.layout(result, rect, store.elements, zoom) : deps.layoutInView(result, visibleArea(store), store.camera.z, store.elements);
      const reveal = this.insert(block);
      const answered = block.elements.length > 0;
      const around = !answered ? rect : region ? unionRects(rect, block.bounds) : block.bounds;
      if (showThinking) this.thinking.finish(around);
      if (answered) settleQuestion(question);
      // The highlight goes in the same tick as the answer appears.
      this.release(run);
      const notes = block.skipped;
      if (notes.length > 0) app.toast(notes[0] + (notes.length > 1 ? ` (+${notes.length - 1} more)` : ''), 'error');
      else if (block.elements.length === 0) app.toast(MSG.empty, 'error');
      else app.toast(MSG.solved);
      if (reveal) {
        // The style panel re-renders for the new selection in a microtask; let it
        // run first so the free area is measured with the panel open (as in io/files.ts).
        await Promise.resolve();
        revealBlock(store, region ? rect : block.bounds, block.bounds);
      }
    } catch (err) {
      // Cancelled, or the board was replaced: already reported by whoever disowned the run.
      if (this.run !== run) return;
      this.release(run);
      if (run.working) this.endThinking(rect);
      const failure = toSolveError(err);
      if (failure.kind === 'aborted') return;
      if (err instanceof SolveError) console.warn('Solve failed', err);
      else console.error('Solve failed', err);
      app.toast(failure.message || MSG.failed, 'error');
      if (failure.kind === 'auth') this.offerSettings();
    } finally {
      stopWatching();
      this.release(run);
    }
  }

  /** Step 9. Returns true when the user is waiting for this answer, so it should be brought into view. */
  private insert(block: SolveBlock): boolean {
    const { store } = this.app;
    if (block.elements.length === 0) return false;
    const onBoard = store.mode === 'board';
    // "Keep tool active": the solve tool stays for the next question.
    const keepSolving = onBoard && store.tool === 'solve' && store.toolLocked;
    const takeOver = onBoard && !keepSolving && (store.tool === 'solve' || store.tool === 'select');
    // setTool first: only the select tool may hold a selection, and the history step should record it.
    if (takeOver) store.setTool('select');
    store.addElements(block.elements, { select: takeOver });
    store.commit();
    return takeOver || keepSolving;
  }

  private offerSettings(): void {
    try {
      this.opts.openSettings().catch((err: unknown) => console.error('Solve settings failed', err));
    } catch (err) {
      console.error('Solve settings failed', err);
    }
  }

  // ---------------------------------------------------------- ownership
  /** End `run` normally: give up the highlight if it is still this run's. */
  private release(run: Run): void {
    if (this.run !== run) return;
    this.run = null;
    this.app.store.setSolve(null);
  }

  /** End `run` from outside (cancel, board replaced): disown first, then stop whatever it is waiting for. */
  private disown(run: Run): void {
    this.release(run);
    run.controller.abort();
  }

  private setMessage(run: Run, message: string): void {
    if (this.run !== run || !run.working) return;
    this.app.store.setSolve({ rect: run.rect, phase: 'working', message });
  }

  /** A highlight left by the gesture for a solve that never became a run. */
  private clearSelecting(): void {
    const { store } = this.app;
    if (store.solve?.phase === 'selecting') store.setSolve(null);
  }

  // --------------------------------------------------------------- idle
  private boardIsFree(): boolean {
    return !this.app.tools.isBusy() && this.app.store.editingId === null;
  }

  /**
   * Resolves once the board is free, or the signal fires. Polls on a timer
   * (never from a store notification): by the time a timer runs, a gesture or
   * the text editor has finished its own commit / rollback.
   */
  private untilBoardIsFree(signal: AbortSignal): Promise<void> {
    return new Promise<void>((resolve) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const done = (): void => {
        clearTimeout(timer);
        signal.removeEventListener('abort', done);
        resolve();
      };
      const tick = (): void => {
        if (this.boardIsFree()) done();
        else timer = setTimeout(tick, SOLVE_IDLE_POLL_MS);
      };
      if (signal.aborted) {
        resolve();
        return;
      }
      signal.addEventListener('abort', done, { once: true });
      timer = setTimeout(tick, SOLVE_IDLE_POLL_MS);
    });
  }
}
