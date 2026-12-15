/**
 * Top left of the board, beside the menu button (below it on phones): the Home
 * button, the board's name and the save status. The status itself comes from
 * the account (signedin.ts) or from the browser's autosave (mountLocalStatus).
 */
import './home.css';
import type { App, ToastKind } from '../app';
import { mountStatus, type StatusView } from '../account/chrome';
import type { LocalSaveStatus, Persistence } from '../io/persist';
import { h } from '../ui/dom';
import { iconButton } from '../ui/widgets';

export interface TopBar {
  /** Where the save status goes. */
  readonly status: HTMLElement;
  setName(name: string): void;
}

export function mountTopBar(app: App, root: HTMLElement): TopBar {
  const home = iconButton({ icon: 'boards', label: 'All boards', tipPos: 'bottom', className: 'qwb-home-btn', onClick: () => app.actions.goHome() });
  const name = h('span', { class: 'qwb-board-title', hidden: true });
  const status = h('div', { class: 'qwb-status-slot' });
  const el = h('div', { class: 'qwb-topleft card' }, home, h('div', { class: 'qwb-board-status' }, name, status));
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

  return {
    status,
    setName(next) {
      name.textContent = next;
      name.title = next;
      name.hidden = next === '';
      document.title = next ? `${next} · QuickWB` : 'QuickWB';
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
