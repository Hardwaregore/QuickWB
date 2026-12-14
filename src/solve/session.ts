/**
 * Runs a solve from highlight to inserted answer and owns `store.solve` while
 * it is 'working'. One solve at a time. Owner: solve-session agent.
 *
 * start(region):
 *  1. Already working -> toast "Still solving the previous question." and return
 *     (the running solve and its highlight are left alone).
 *  2. normalizeRegion; unusable -> clear a 'selecting' highlight, return.
 *  3. Nothing in the region (elementsInRegion is empty) -> clear the highlight,
 *     toast "Nothing to solve there. Write or draw a question, then drag over it." and return.
 *  4. settings = deps.loadSettings(). No API key -> keep the highlight
 *     (phase 'selecting') and await opts.openSettings(); null (dismissed) ->
 *     clear the highlight and return; otherwise continue with the saved settings.
 *  5. store.setSolve({ rect, phase: 'working', message: 'Reading the board…' });
 *     remember zoom = store.camera.z and epoch = store.documentEpoch.
 *  6. capture = await deps.capture(app, rect); result = await deps.request({ capture,
 *     settings, signal, onStage }) -- stages update the message:
 *     sending 'Sending…', thinking 'Thinking…', writing 'Writing the answer…'.
 *  7. Wait until the board can take the answer: no pointer gesture running
 *     (app.tools.isBusy()) and no text being edited (store.editingId === null),
 *     polling every 100 ms; cancel() also ends this wait.
 *  8. If store.documentEpoch changed (another board was opened) -> toast
 *     "The board changed, so the answer was dropped." and stop.
 *  9. block = layoutSolveResult(result, rect, store.elements, zoom). Insert as ONE undo step:
 *     - if store.mode === 'board' and the tool is 'solve' or 'select': setTool('select'),
 *       addElements(block.elements, { select: true }), commit(), then reveal the block
 *       (if it is not fully inside chromeFreeArea of the viewport: fitRect on the union of
 *       region and block with 48 px padding and maxZoom = current zoom, i.e. pan or zoom
 *       OUT only, exactly like io/files.ts frameImported);
 *     - otherwise (the user moved on to drawing with another tool, or is exporting):
 *       addElements(block.elements) without selecting or touching tool / camera, commit().
 *     Toast "Solved." -- or, when block.skipped is not empty, an error toast with the first
 *     note (" (+N more)" when several).
 * 10. Always: store.setSolve(null) when this run still owns the highlight.
 *
 * Failures (SolveError from capture / request; anything else is wrapped as kind 'api'):
 *  - 'aborted': no toast unless the user cancelled (cancel() toasts "Solve cancelled.").
 *  - 'auth': error toast with the message, then opts.openSettings() so the key can be fixed
 *    (the solve is not retried automatically).
 *  - everything else: error toast with the message.
 * start() never rejects.
 *
 * cancel(): abort the running request / wait, clear the highlight, toast "Solve cancelled."
 * No-op when idle.
 */
import type { App } from '../app';
import type { Rect } from '../core/types';
import type { SolveRequest } from './client';
import type { SolveCapture, SolveResult, SolveSettings } from './types';

export interface SolveDeps {
  capture(app: App, region: Rect): Promise<SolveCapture>;
  /** Default: lazily `import('./client')` and call requestSolve. */
  request(req: SolveRequest): Promise<SolveResult>;
  loadSettings(): SolveSettings;
}

export interface SolveSessionOptions {
  /** Open the settings dialog; resolves with the saved settings, or null when dismissed. */
  openSettings(): Promise<SolveSettings | null>;
  /** Overrides for tests. */
  readonly deps?: Partial<SolveDeps>;
}

export class SolveSession {
  constructor(
    private readonly app: App,
    private readonly opts: SolveSessionOptions,
  ) {}

  /** True from step 5 until the run ends. */
  get busy(): boolean {
    throw new Error(`not implemented: busy ${String(this.app && this.opts)}`);
  }

  start(region: Rect): Promise<void> {
    throw new Error(`not implemented: start(${region.x})`);
  }

  cancel(): void {
    throw new Error('not implemented: cancel');
  }
}
