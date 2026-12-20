/**
 * Runs a solve from highlight to inserted answer and owns `store.solve` while
 * it is 'working'. One solve at a time. Owner: solve-session agent.
 *
 * start(region):
 *  1. Already working -> toast "Still solving the previous question." and return
 *     (the running solve and its highlight are left alone).
 *  2. normalizeRegion; unusable -> clear a 'selecting' / 'ready' highlight, return.
 *  3. Nothing in the region (elementsInRegion is empty) -> clear the highlight,
 *     toast "Nothing to solve there. Write or draw a question, then drag over it." and return.
 *  4. settings = deps.loadSettings(). No key source (keysource.ts: no own API key and no
 *     organization's shared keys) -> clear the highlight, error toast "Add your Claude API key
 *     in the Solve settings of your account." (or why the chosen organization's keys are gone)
 *     and return (the settings are on the account page; nothing is opened).
 *  5. store.setSolve({ rect, phase: 'working', message: 'Reading the board…' });
 *     remember zoom = store.camera.z (epoch = store.documentEpoch is remembered
 *     from step 4 on).
 *  6. capture = await deps.capture(app, rect); result = await deps.request({ capture,
 *     settings, offer, signal, onStage }) -- stages update the message:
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
 *  9. block = deps.layout(result, rect, store.elements, zoom, { picture, figures }). Insert as ONE undo step:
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
 *  - 'auth': error toast with the message (the solve is not retried automatically).
 *  - everything else: error toast with the message.
 * start() never rejects.
 *
 * QUESTIONS (question.ts): start() takes the question the solve tool armed. It
 * goes with the picture; with one, an empty region is not refused (step 3) and
 * the question is asked without a picture. ask() is the same run with no region
 * at all: the picture is what is in view (none when the view is blank) and the answer is laid
 * out in the middle of the view, or in the nearest free spot when something is there
 * (deps.layoutInView, at the current zoom).
 * The typed question is cleared once it is answered.
 *
 * GATING: deps.disabledTools() is read at the start of every run. 'solve' in it
 * refuses the run (toast "Solve is turned off for this board.", or offReason('solve')
 * when the caller has a better one); 'annotate' in it,
 * or the annotate setting off, or no picture, and the model is not offered the
 * picture (no annotations, no marks on it); 'figures' in it, visuals off, or no
 * deps.renderLatex, and no LaTeX figures are offered (SolveRequest.offer).
 *
 * FIGURES: after the answer arrives (before step 7) each figure is compiled with
 * deps.renderLatex (message 'Drawing the figures…'); a compile error goes back to
 * the model once (deps.repairFigure) and the repaired figure is compiled again;
 * one that still fails is dropped, and "Solved." says how many ("Solved. One
 * figure could not be drawn."). A compiled figure's PDF becomes an asset, put in
 * the store only with the answer, shown as an image of its first page.
 * Annotations and marks on the picture, the column and the figures are all
 * inserted as the same ONE undo step.
 *
 * THINKING (thinking.ts): from step 5 the log takes the streamed summary (not
 * with "show thinking" off). It stays after the run, unless nothing had arrived
 * when the run failed or was cancelled; a replaced board drops it.
 *
 * Math in the reply loads the typesetting engine before step 9, so the block is
 * measured as it will be drawn.
 *
 * cancel(): abort the running request / wait, clear the highlight, toast "Solve cancelled."
 * No-op when idle.
 *
 * OWNERSHIP: each start() that gets past step 3 is a Run object, and `this.run`
 * is the one that owns store.solve. cancel() and a board replacement disown the
 * run before anything else, so whatever a disowned run's promises do later
 * (resolve, reject, report a stage) is ignored: it never clears the highlight
 * of, or inserts for, a newer run. Every await also ends as soon as the run's
 * AbortController fires, so start() resolves promptly after cancel() even when
 * a dependency ignores the signal.
 */
import type { AiTool } from '../../server/protocol';
import type { App } from '../app';
import { assetFromBlob } from '../core/assets';
import { clampZoom, fitRect, screenToWorld, worldRectToScreen } from '../core/camera';
import { unionRects } from '../core/geometry';
import type { Store } from '../core/store';
import type { Asset, Camera, Rect, WBElement } from '../core/types';
import { loadMath, mathReady } from '../math/engine';
import { hasMathMarkup } from '../math/segments';
import { chromeFreeArea } from '../ui/dom';
import { captureRegion, elementsInRegion, normalizeRegion } from './capture';
import type { FigureRepairRequest, SolveRequest } from './client';
import { layoutSolveResult, layoutSolveResultInView } from './layout';
import type { SolveBlock, SolveFigureImage, SolveLayoutContext } from './layout';
import { registerAsker, settleQuestion, takeArmedQuestion } from './question';
import { keySourceOf, keySourceProblem } from './keysource';
import { loadSolveSettings } from './settings';
import { thinkingLog, type ThinkingLog } from './thinking';
import { afterEdits, applyEdits, editablesOf, NO_EDITS, type EditOutcome } from './edits';
import type { SolveCapture, SolveFigure, SolveOffer, SolveResult, SolveSettings, SolveStage } from './types';
import { SOLVE_LIMITS, SolveError, solveOptions } from './types';
import { solvePicture } from './vision';

export interface SolveDeps {
  capture(app: App, region: Rect): Promise<SolveCapture>;
  /** Default: lazily `import('./client')` and call requestSolve. */
  request(req: SolveRequest): Promise<SolveResult>;
  loadSettings(): SolveSettings;
  /** Default: layoutSolveResult. `context` carries the picture (for writing on it) and the compiled figures. */
  layout(result: SolveResult, region: Rect, existing: readonly WBElement[], zoom: number, context?: SolveLayoutContext): SolveBlock;
  /** For a question without a region. Default: layoutSolveResultInView. */
  layoutInView(result: SolveResult, view: Rect, zoom: number, existing: readonly WBElement[], context?: SolveLayoutContext): SolveBlock;
  /**
   * AI tools switched off where the solve runs (the board's aiOff, the
   * organization's policy), read at the start of every run. Default: none.
   * 'solve' refuses the run, 'annotate' keeps the model off the picture,
   * 'figures' offers no LaTeX figures.
   */
  disabledTools(): readonly AiTool[];
  /**
   * Compiles a LaTeX figure (LatexRequest.source) to a PDF (POST /api/latex).
   * Absent: no figures are offered. A compile error should reject with an error
   * whose `code` is 'latex_error' (or that has no code) and whose message is
   * pdflatex's error: that figure is then sent back to the model once for repair.
   * Other failures (code 'latex_unavailable', 'rate_limited', 'network' ...) drop the figure.
   */
  renderLatex?: (source: string) => Promise<Blob>;
  /** Asks the model once for a corrected figure. Default: lazily `import('./client')` and call requestFigureRepair. */
  repairFigure(req: FigureRepairRequest): Promise<string>;
  /** Size of a PDF's first page in points. Default: pdf.js (lazily loaded). */
  measurePdf(pdf: Blob): Promise<{ width: number; height: number }>;
}

export interface SolveSessionOptions {
  /** Where the thinking summary goes. Default: the app's thinkingLog. */
  readonly thinking?: ThinkingLog;
  /** The board being solved on (told to the AI proxy with an organization's keys). Default: none. */
  readonly boardId?: () => string | null;
  /**
   * Why a disabled tool is off, when "Solve is turned off for this board." is
   * not the reason (keysource.ts boardAi: off for an organization's keys).
   * null = the default wording.
   */
  readonly offReason?: (tool: AiTool) => string | null;
  /** Overrides for tests. */
  readonly deps?: Partial<SolveDeps>;
}

/** How often step 7 looks whether the board is free again. */
export const SOLVE_IDLE_POLL_MS = 100;
/** Screen px kept around the answer when the camera has to move to show it. */
const REVEAL_PADDING_PX = 48;
/** Revealing an answer never zooms out below this share of the current zoom just to show more of it: it must stay readable. */
export const REVEAL_MIN_ZOOM_SHARE = 0.7;

/** Said when 'solve' is off for the board (deps.disabledTools) and the caller has no other reason. */
export const SOLVE_OFF_NOTE = 'Solve is turned off for this board.';

const MSG = {
  busy: 'Still solving the previous question.',
  nothing: 'Nothing to solve there. Write or draw a question, then drag over it.',
  noKey: 'Add your Claude API key in the Solve settings of your account.',
  cancelled: 'Solve cancelled.',
  boardChanged: 'The board changed, so the answer was dropped.',
  solved: 'Solved.',
  empty: 'There was nothing to draw for that.',
  failed: 'Something went wrong while solving.',
  offline: 'Could not load the solver. Check your connection and try again.',
  solveOff: SOLVE_OFF_NOTE,
} as const;

/** What a reply that only changed the board did, for the toast. */
function changedNote(changes: EditOutcome): string {
  const parts: string[] = [];
  const count = (n: number) => `${n} element${n === 1 ? '' : 's'}`;
  if (changes.updated.length > 0) parts.push(`changed ${count(changes.updated.length)}`);
  if (changes.removed.length > 0) parts.push(`removed ${count(changes.removed.length)}`);
  const text = parts.join(' and ');
  return `${text.charAt(0).toUpperCase()}${text.slice(1)}.`;
}

const PROGRESS = {
  reading: 'Reading the board…',
  figures: 'Drawing the figures…',
  waiting: 'Answer ready. Finish what you are doing…',
} as const;

/** Said after "Solved." when figures had to be left out. */
function figureNote(dropped: number): string {
  return dropped === 1 ? 'One figure could not be drawn.' : `${dropped} figures could not be drawn.`;
}

/** Longest LaTeX error text kept for the repair request. */
const LATEX_ERROR_MAX_CHARS = 2000;

/**
 * Is a renderLatex failure a compile error, worth one repair? A failure that
 * says so ('latex_error', 422), or one that says nothing (a plain Error). Not:
 * no LaTeX on the server, a rate limit, a time-out, no connection.
 */
function isCompileError(err: unknown): boolean {
  if (typeof err !== 'object' || err === null) return true;
  const { code, status } = err as { code?: unknown; status?: unknown };
  if (typeof code === 'string') return code === 'latex_error';
  if (typeof status === 'number') return status === 422;
  return true;
}

function errorText(err: unknown): string {
  const text = err instanceof Error ? err.message : typeof err === 'string' ? err : '';
  return text.slice(0, LATEX_ERROR_MAX_CHARS);
}

/** Every string of a result that is drawn as text, to see whether the math engine is needed. */
function textsOf(result: SolveResult): string[] {
  return [
    result.problem,
    result.answer,
    ...result.steps.flatMap((step) => [step.title, step.text, step.math === '' ? '' : `$$${step.math}$$`]),
    ...result.annotations.map((a) => a.text),
    ...result.drawings.map((d) => d.text),
  ];
}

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
  disabledTools: () => [],
  repairFigure: async (req) => {
    let client: typeof import('./client');
    try {
      client = await import('./client');
    } catch (err) {
      throw new SolveError('network', MSG.offline, { cause: err });
    }
    return client.requestFigureRepair(req);
  },
  measurePdf: async (pdf) => {
    const { openPdf } = await import('../pdf/pdfjs');
    const source = await openPdf(pdf);
    try {
      return await source.size(1);
    } finally {
      await source.destroy();
    }
  },
};

/** A figure compiled and ready for layout; the asset goes into the store only with the answer. */
interface CompiledFigure {
  readonly asset: Asset;
  readonly image: SolveFigureImage;
}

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

/** A key to pay with: the user's own, or an organization's shared keys (keysource.ts). */
function hasKey(settings: SolveSettings): boolean {
  return keySourceOf(settings) !== null;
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
  private readonly boardId: () => string | null;
  private readonly offReason: (tool: AiTool) => string | null;

  constructor(
    private readonly app: App,
    opts: SolveSessionOptions = {},
  ) {
    const overrides: Partial<SolveDeps> = opts.deps ?? {};
    // Only what is given replaces a default (an explicit undefined does not).
    const given = Object.fromEntries(Object.entries(overrides).filter(([, value]) => value !== undefined)) as Partial<SolveDeps>;
    this.deps = { ...DEFAULT_DEPS, ...given };
    this.thinking = opts.thinking ?? thinkingLog;
    this.boardId = opts.boardId ?? (() => null);
    this.offReason = opts.offReason ?? (() => null);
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
    const { app, deps } = this;
    const { store } = app;

    const live = this.run;
    if (live) {
      if (live.working) app.toast(MSG.busy);
      // A caller may have painted its own highlight over the one of the solve still waiting for its settings.
      else store.setSolve({ rect: live.rect, phase: 'selecting' });
      return;
    }
    const disabled = this.disabledTools();
    if (disabled.includes('solve')) {
      this.clearSelecting();
      app.toast(this.reasonOff('solve') ?? MSG.solveOff);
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
      const settings = deps.loadSettings();
      if (!hasKey(settings)) {
        this.release(run);
        app.toast(keySourceProblem(settings) ?? MSG.noKey, 'error');
        return;
      }

      run.working = true;
      const zoom = store.camera.z;
      this.setMessage(run, PROGRESS.reading);

      const showThinking = solveOptions(settings).showThinking;
      if (showThinking) this.thinking.begin();
      else this.thinking.clear();

      // Without a region the picture is what is in view. A question over blank board is sent without a picture.
      const seeing = view ?? rect;
      const blank = question !== '' && elementsInRegion(store.elements, seeing).length === 0;
      const seen: SolveCapture = blank
        ? { imageBase64: '', mediaType: 'image/png', width: 0, height: 0, typedText: [] }
        : await untilAborted(signal, deps.capture(app, seeing));
      if (this.run !== run) return;
      const options = solveOptions(settings);
      const offer: SolveOffer = {
        annotate: options.annotate && !disabled.includes('annotate') && seen.imageBase64 !== '',
        figures: options.visuals && !disabled.includes('figures') && typeof deps.renderLatex === 'function',
      };
      // What the model may change or remove by name (edits.ts); only when it may write on the board at all.
      const picture = offer.annotate ? solvePicture(seen.width, seen.height, seen.worldRect) : null;
      const targets = editablesOf(store.elements, picture);
      const capture: SolveCapture =
        question === '' && targets.listed.length === 0
          ? seen
          : { ...seen, ...(question === '' ? {} : { question }), ...(targets.listed.length > 0 ? { editable: targets.listed } : {}) };

      let streaming = true;
      const result = await untilAborted(
        signal,
        deps.request({
          capture,
          settings,
          offer,
          signal,
          boardId: this.currentBoard(),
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

      if (!mathReady() && textsOf(result).some(hasMathMarkup)) {
        await untilAborted(signal, loadMath());
        if (this.run !== run) return;
      }
      const figures = offer.figures ? await this.compileFigures(run, result.figures, settings, signal) : { compiled: [], dropped: 0 };
      if (this.run !== run) return;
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

      const context: SolveLayoutContext = {
        picture,
        figures: figures.compiled.map((f) => f.image),
      };
      // The changes to the board come first: the answer is laid out around what is left.
      const changes = applyEdits(result.edits, store.elements, picture, targets);
      const board = afterEdits(store.elements, changes);
      const block = region
        ? deps.layout(result, rect, board, zoom, context)
        : deps.layoutInView(result, visibleArea(store), store.camera.z, board, context);
      const reveal = this.insert(block, figures.compiled, changes);
      const edited = changes.updated.length + changes.removed.length;
      const answered = block.elements.length > 0 || edited > 0;
      const drawn = block.elements.length > 0;
      const around = !drawn ? rect : region ? unionRects(rect, block.bounds) : block.bounds;
      if (showThinking) this.thinking.finish(around);
      if (answered) settleQuestion(question);
      // The highlight goes in the same tick as the answer appears.
      this.release(run);
      const notes = block.skipped;
      if (notes.length > 0) app.toast(notes[0] + (notes.length > 1 ? ` (+${notes.length - 1} more)` : ''), 'error');
      else if (!answered) app.toast(MSG.empty, 'error');
      else if (block.elements.length === 0) app.toast(changedNote(changes));
      else app.toast(figures.dropped > 0 ? `${MSG.solved} ${figureNote(figures.dropped)}` : MSG.solved);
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
    } finally {
      stopWatching();
      this.release(run);
    }
  }

  /**
   * Step 9. Returns true when the user is waiting for this answer, so it should be brought into view.
   * The figures' PDFs the block shows are stored first (assets are not part of the
   * history); the elements, picture marks and all, are ONE undo step, together with
   * what the model changed or removed on the board (`changes`).
   */
  private insert(block: SolveBlock, figures: readonly CompiledFigure[] = [], changes: EditOutcome = NO_EDITS): boolean {
    const { store } = this.app;
    const edited = changes.updated.length + changes.removed.length > 0;
    if (block.elements.length === 0 && !edited) return false;
    if (edited) {
      // Transient until the commit below: the changes and the answer undo together.
      store.updateElements(changes.updated);
      store.removeElements(changes.removed);
    }
    if (block.elements.length === 0) {
      store.commit();
      return false;
    }
    const shown = new Set(block.elements.flatMap((el) => (el.type === 'image' ? [el.assetId] : [])));
    for (const { asset } of figures) if (shown.has(asset.id)) store.assets.put(asset);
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

  /** The caller's reason for `tool` being off, or null (never throws). */
  private reasonOff(tool: AiTool): string | null {
    try {
      return this.offReason(tool);
    } catch {
      return null;
    }
  }

  private currentBoard(): string | null {
    try {
      return this.boardId();
    } catch {
      return null;
    }
  }

  private disabledTools(): readonly AiTool[] {
    try {
      const tools = this.deps.disabledTools();
      return Array.isArray(tools) ? tools : [];
    } catch (err) {
      console.error('Solve: could not read the tools switched off', err);
      return [];
    }
  }

  // ------------------------------------------------------------ figures
  /**
   * Compile the figures (at most SOLVE_LIMITS.figures, side by side). One that
   * fails to compile is sent back to the model once with pdflatex's error; one
   * that still fails, or cannot be measured, is dropped and counted. Rejects only
   * when the run is aborted.
   */
  private async compileFigures(
    run: Run,
    figures: readonly SolveFigure[],
    settings: SolveSettings,
    signal: AbortSignal,
  ): Promise<{ compiled: CompiledFigure[]; dropped: number }> {
    const render = this.deps.renderLatex;
    const wanted = figures.slice(0, SOLVE_LIMITS.figures);
    if (!render || wanted.length === 0) return { compiled: [], dropped: 0 };
    this.setMessage(run, PROGRESS.figures);
    const outcomes = await Promise.all(wanted.map((figure) => this.compileFigure(figure, render, settings, signal)));
    const compiled = outcomes.filter((f): f is CompiledFigure => f !== null);
    return { compiled, dropped: outcomes.length - compiled.length };
  }

  private async compileFigure(
    figure: SolveFigure,
    render: (source: string) => Promise<Blob>,
    settings: SolveSettings,
    signal: AbortSignal,
  ): Promise<CompiledFigure | null> {
    const { deps } = this;
    /** The outcome of `promise`, null for a failure; an abort always rejects. */
    const attempt = async <T>(promise: () => Promise<T>): Promise<{ ok: true; value: T } | { ok: false; error: unknown }> => {
      try {
        return { ok: true, value: await untilAborted(signal, Promise.resolve().then(promise)) };
      } catch (error) {
        if (signal.aborted) throw error;
        return { ok: false, error };
      }
    };
    let pdf = await attempt(() => render(figure.tikz));
    if (!pdf.ok) {
      const failure = pdf.error;
      if (!isCompileError(failure)) {
        console.warn('Solve: a figure could not be compiled', failure);
        return null;
      }
      const fixed = await attempt(() => deps.repairFigure({ source: figure.tikz, error: errorText(failure), settings, signal, boardId: this.currentBoard() }));
      if (!fixed.ok || fixed.value.trim() === '') return null;
      pdf = await attempt(() => render(fixed.value));
      if (!pdf.ok) {
        console.warn('Solve: a repaired figure still did not compile', pdf.error);
        return null;
      }
    }
    const blob = pdf.value;
    if (!(blob instanceof Blob) || blob.size === 0) return null;
    const pdfBlob = blob.type === 'application/pdf' ? blob : new Blob([blob], { type: 'application/pdf' });
    const size = await attempt(() => deps.measurePdf(pdfBlob));
    if (!size.ok || !(size.value.width > 0 && size.value.height > 0)) return null;
    const asset = assetFromBlob(pdfBlob, `${figure.title || 'Figure'}.pdf`, 'application/pdf');
    return { asset, image: { assetId: asset.id, title: figure.title, width: size.value.width, height: size.value.height } };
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
    if (store.solve?.phase === 'selecting' || store.solve?.phase === 'ready') store.setSolve(null);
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
