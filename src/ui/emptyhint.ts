/**
 * Empty-board hint. Owner: ui-chrome agent.
 *
 * While the board has no elements (and no draft is being drawn, nothing is
 * being edited, and not in export mode) one quiet centred line says "Pick a
 * tool to draw, or drop files here". pointer-events: none, so it never gets
 * in the way; it is DOM chrome, so it never appears in an export. It goes
 * away as soon as there is any element or a draft.
 */
import type { App } from '../app';
import { h } from './dom';

export const EMPTY_HINT_TEXT = 'Pick a tool to draw, or drop files here';

export function mountEmptyHint(app: App, root: HTMLElement): void {
  const { store } = app;
  const hint = h('div', { class: 'empty-hint', text: EMPTY_HINT_TEXT });
  root.append(hint);
  const sync = (): void => {
    hint.hidden = store.elements.length > 0 || store.overlay.draft !== null || store.editingId !== null || store.mode === 'export';
  };
  sync();
  store.subscribe((changed) => {
    if (changed.has('elements') || changed.has('overlay') || changed.has('editing') || changed.has('mode')) sync();
  });
}
