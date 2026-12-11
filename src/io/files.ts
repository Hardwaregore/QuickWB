/**
 * Getting files onto the board, and board files in/out. Owner: io agent.
 */
import type { App } from '../app';
import type { Point } from '../core/types';

const TODO = (): never => {
  throw new Error('not implemented');
};

/** Max size of a single imported file (bytes). Larger files are rejected with a toast. */
export const MAX_FILE_BYTES = 50 * 1024 * 1024;

/**
 * Import arbitrary files onto the board, laid out left-to-right (wrapping
 * into rows) and centred on `at` (default: viewport centre); selects them and
 * commits once. Sizes are relative to the current zoom so new things appear
 * at a sensible on-screen size.
 *  - Images (png, jpeg, gif, webp, svg, bmp, avif): image element. Natural
 *    size / zoom, scaled down to fit within 60% of the viewport.
 *  - PDF: every page (first 30; toast if truncated) rendered with pdfjs-dist
 *    (dynamic import; worker via `new URL('pdfjs-dist/build/pdf.worker.min.mjs', import.meta.url)`)
 *    at ~2x scale to PNG and added as image elements stacked vertically with
 *    a gap. If rendering fails, falls back to a file card.
 *  - Plain text (text/*, .md, .txt, .csv, .json, .log ...) up to 4000 chars: a text element
 *    (mono font for code-like types). Longer ones: file card.
 *  - Anything else: file card (createFile) -- the payload is kept as an asset
 *    and can be downloaded again.
 * Shows a toast for rejected / failed files, never throws.
 */
export async function importFiles(app: App, files: readonly File[], at?: Point): Promise<void> {
  void app;
  void files;
  void at;
  return TODO();
}

/** File picker -> importFiles. */
export async function insertFilesDialog(app: App): Promise<void> {
  void app;
  return TODO();
}

/**
 * Drag & drop onto the window: show a full-window "Drop files to add them"
 * hint while dragging files over, import at the drop point. A dropped .qwb
 * file opens as a board (same confirmation as openBoardDialog).
 * Must preventDefault so the browser never navigates to the dropped file.
 */
export function initDragAndDrop(app: App, root: HTMLElement): void {
  void app;
  void root;
  console.warn('initDragAndDrop: not implemented yet');
}

/** Download the current board as "<timestamped>.qwb" (serializeBoard). */
export async function saveBoardFile(app: App): Promise<void> {
  void app;
  return TODO();
}

/**
 * Pick a .qwb file and load it (deserializeBoard -> assets -> store.loadDocument).
 * If the current board is not empty, ask first (app.confirm): opening
 * replaces it. Errors -> toast.
 */
export async function openBoardDialog(app: App): Promise<void> {
  void app;
  return TODO();
}

/** Download the asset behind a 'file' element under its original name (as application/octet-stream). */
export function downloadFileElement(app: App, elementId: string): void {
  void app;
  void elementId;
  TODO();
}
