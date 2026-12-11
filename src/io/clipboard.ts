/**
 * Copy / cut / paste. Owner: io agent.
 *
 * Native path (keyboard): listens to document 'copy' / 'cut' / 'paste'.
 * Ignored when the event target isEditableTarget() or the app is in export
 * mode.
 *  - copy/cut: writes 'application/x-quickwb' (JSON: { elements, sourceId })
 *    and 'text/plain' (the text of selected text-bearing elements) to
 *    e.clipboardData and preventDefault. Also keeps an in-memory copy.
 *  - paste, in priority order:
 *      1. 'application/x-quickwb' data -> sanitizeElements -> fresh ids ->
 *         insert centred on the pointer (app.tools.pointerWorld()) if it is
 *         over the board, else viewport centre; repeated pastes cascade by
 *         16 px. Image/file elements whose asset is not in store.assets are
 *         dropped.
 *      2. files in clipboardData (screenshots, copied images) -> importFiles.
 *      3. 'text/plain' -> a text element (current prefs), or a URL-only /
 *         long text likewise as text (cap 20000 chars).
 * Programmatic path (menus): copySelection / cutSelection use the in-memory
 * copy and try navigator.clipboard.writeText for the plain text;
 * pasteFromMenu pastes the in-memory copy if any, else tries
 * navigator.clipboard.read()/readText() and falls back to a toast
 * ("Press Ctrl+V to paste").
 */
import type { App } from '../app';

const TODO = (): never => {
  throw new Error('not implemented');
};

export function initClipboard(app: App): void {
  void app;
  console.warn('initClipboard: not implemented yet');
}
export function copySelection(app: App): void {
  void app;
  TODO();
}
export function cutSelection(app: App): void {
  void app;
  TODO();
}
export function pasteFromMenu(app: App): void {
  void app;
  TODO();
}
