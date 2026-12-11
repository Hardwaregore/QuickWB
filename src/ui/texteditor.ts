/**
 * In-place text editing overlay. Owner: ui-editing agent.
 *
 * Watches store.editingId. While an element is being edited, a borderless,
 * transparent <textarea> is positioned exactly over the element's text
 * (same font via fontCss/fontStack, size = fontSize * z px, LINE_HEIGHT,
 * colour, alignment, rotation via CSS transform about the element centre) so
 * that what you type lines up with what the renderer will draw. The renderer
 * does not draw the edited element's text meanwhile.
 *  - text elements: no wrapping (white-space: pre), textarea grows with content.
 *  - rect / ellipse / diamond: wraps to w - 2 * labelPadding, centred, vertically centred.
 *  - note: wraps to w - 2 * labelPadding, starts top-left (respect textAlign).
 *  - On start: focus, caret at end (select all for an existing element is NOT wanted).
 *    If the text would be unreadably small (< 10 px) or absurdly large on
 *    screen (> viewport height / 2), first zoom the camera so the element is
 *    comfortably visible (zoomToRect).
 *  - On every input: update the element transiently
 *    (store.updateElements([relayout({...el, text})])) so boxes/notes resize live.
 *  - Follows camera changes (pan/zoom while editing keeps it aligned).
 *  - Finish when: Escape, Mod+Enter, blur, or store.editingId changes to
 *    something else. On finish: trim trailing whitespace; if the element is a
 *    'text' element and now empty -> remove it; if nothing changed since the
 *    edit started -> store.rollback(); otherwise store.commit(). Then
 *    store.setEditing(null) (if still pointing at it).
 *  - Key events inside the textarea must not reach global shortcuts
 *    (stopPropagation), Tab inserts nothing special (let it blur/finish).
 *  - Mobile: font-size below 16 px triggers iOS zoom -- avoid by scaling with
 *    a CSS transform instead of tiny font sizes when needed.
 */
import type { App } from '../app';

export function initTextEditor(app: App, root: HTMLElement): void {
  void app;
  void root;
  console.warn('texteditor: not implemented yet');
}
