/**
 * Top left of the board, beside the menu button (below it on phones): the Home
 * button, the board's name and the save status. The status itself comes from
 * the account (signedin.ts) or from the browser's autosave (mountLocalStatus).
 */
import './home.css';
import type { App, ToastKind } from '../app';
import { mountStatus, type StatusView } from '../account/chrome';
import type { LocalSaveStatus, Persistence } from '../io/persist';
import { BOARD_NAME_MAX } from '../../server/protocol';
import { openModal } from '../ui/dialogs';
import { h } from '../ui/dom';
import { iconButton } from '../ui/widgets';

export interface TopBar {
  /** The card itself (a guest's label goes in it). */
  readonly element: HTMLElement;
  /** Where the save status goes. */
  readonly status: HTMLElement;
  setName(name: string): void;
  /** Clicking the name or the save status renames the board with `rename` (null: it cannot be renamed). */
  onRename(rename: ((name: string) => Promise<void>) | null): void;
}

export function mountTopBar(app: App, root: HTMLElement): TopBar {
  // A guest through a share link has no home page to go to.
  const home = app.linkGuest
    ? null
    : iconButton({ icon: 'boards', label: 'All boards', tipPos: 'bottom', className: 'qwb-home-btn', onClick: () => app.actions.goHome() });
  const name = h('span', { class: 'qwb-board-title', hidden: true });
  const status = h('div', { class: 'qwb-status-slot' });
  const rename = h('div', { class: 'qwb-board-status' }, name, status);
  const el = h('div', { class: 'qwb-topleft card' }, home, rename);
  let renamer: ((name: string) => Promise<void>) | null = null;
  let current = '';
  const ask = (): void => {
    const apply = renamer;
    if (!apply || document.querySelector('.qwb-rename-dialog')) return;
    const input = h('input', {
      type: 'text',
      class: 'qwb-input',
      name: 'quickwb-board-name',
      'aria-label': 'Board name',
      maxlength: String(BOARD_NAME_MAX),
      autocomplete: 'off',
      spellcheck: 'false',
    });
    input.value = current;
    const error = h('p', { class: 'qwb-error', role: 'alert', hidden: true });
    const note = status.querySelector<HTMLElement>('.qwb-status-btn')?.title ?? '';
    const close = (): void => modal.close();
    let busy = false;
    const save = h('button', { type: 'submit', class: 'btn primary', text: 'Rename' });
    const form = h(
      'form',
      { class: 'qwb-form', novalidate: true },
      h('label', { class: 'qwb-label', text: 'Board name' }, input),
      error,
      note ? h('p', { class: 'qwb-note', text: note }) : null,
      h('div', { class: 'dialog-actions' }, h('button', { type: 'button', class: 'btn', text: 'Cancel', onclick: close }), save),
    );
    form.addEventListener('submit', (e) => {
      e.preventDefault();
      const next = input.value.trim();
      if (busy) return;
      if (next === '' || next === current) return close();
      busy = true;
      save.disabled = true;
      void apply(next).then(
        () => {
          setName(next);
          close();
        },
        (err: unknown) => {
          busy = false;
          save.disabled = false;
          error.textContent = err instanceof Error && err.message ? err.message : 'Could not rename the board.';
          error.hidden = false;
        },
      );
    });
    const modal = openModal(root, {
      title: 'Rename board',
      className: 'qwb-rename-dialog',
      onCancel: close,
      build: (titleId) => [h('h2', { class: 'dialog-title', id: titleId, text: 'Rename board' }), form],
    });
    input.focus({ preventScroll: true });
    input.select();
  };
  // A click anywhere beside the Home button; a status that needs attention keeps its own action.
  rename.addEventListener('click', (e) => {
    if (!renamer) return;
    const problem = (e.target as Element).closest('.qwb-status')?.getAttribute('data-tone') === 'problem';
    if (problem) return;
    // Instead of the status button's own toast.
    e.stopPropagation();
    ask();
  }, true);
  rename.addEventListener('keydown', (e) => {
    if (e.target === name && (e.key === 'Enter' || e.key === ' ')) {
      e.preventDefault();
      ask();
    }
  });
  // After the menu button in the tab order.
  const menu = root.querySelector('.menu-wrap');
  if (menu) menu.after(el);
  else root.append(el);

  const sync = (): void => {
    el.hidden = app.store.mode === 'export';
  };
  sync();
  app.store.subscribe((changed) => {
    if (changed.has('mode')) sync();
  });

  function setName(next: string): void {
    current = next;
    name.textContent = next;
    name.title = renamer ? `${next} (click to rename)` : next;
    name.hidden = next === '';
    document.title = next ? `${next} · QuickWB` : 'QuickWB';
  }

  return {
    element: el,
    status,
    setName,
    onRename(next) {
      renamer = next;
      rename.classList.toggle('renamable', next !== null);
      if (next) {
        name.setAttribute('role', 'button');
        name.tabIndex = 0;
      } else {
        name.removeAttribute('role');
        name.removeAttribute('tabindex');
      }
      setName(current);
    },
  };
}

export function localStatusView(status: LocalSaveStatus, otherTab: boolean): StatusView {
  if (status === 'saved') return { status, tone: 'ok', text: 'Saved', message: 'Saved in this browser.' };
  if (status === 'saving') return { status, tone: 'busy', text: 'Saving…', message: 'Saving in this browser.' };
  if (status === 'failed') {
    return { status, tone: 'problem', text: 'Not saved', message: 'This browser could not store the board (is its storage full?). Save it to a file to keep it.' };
  }
  const message = otherTab
    ? 'This board is open in another tab, so changes made here are not saved.'
    : 'This browser cannot store the board. Save it to a file to keep it.';
  return { status, tone: 'problem', text: 'Not saved', message };
}

/** The status of the browser's own autosave. */
export function mountLocalStatus(
  slot: HTMLElement,
  persistence: Persistence,
  otherTab: boolean,
  toast: (message: string, kind?: ToastKind) => void,
): void {
  let view = localStatusView('off', otherTab);
  const show = mountStatus(slot, 'qwb-local', () => {
    void persistence.flush();
    toast(view.message, view.tone === 'problem' ? 'error' : 'info');
  });
  persistence.watch((status) => {
    view = localStatusView(status, otherTab);
    show(view);
  });
}
