/**
 * The account's floating chrome: the button beside Export (wide screens), the
 * save-status pill below Export (signed in) and the notice saying that the board
 * on screen is this browser's, not the account's.
 */
import { h } from '../ui/dom';
import { icon } from '../ui/icons';
import { setTip } from '../ui/widgets';
import type { SyncStatus } from './sync';

export function mountAccountButton(root: HTMLElement, label: string, onClick: (button: HTMLButtonElement) => void): HTMLButtonElement {
  const button = h('button', { type: 'button', class: 'qwb-account-btn card' }, icon('user', 20));
  setTip(button, label, undefined, 'left');
  button.addEventListener('click', () => onClick(button));
  // Inside the Export button's box, so it moves and hides with it.
  (root.querySelector('.export-wrap') ?? root).prepend(button);
  return button;
}

export const STATUS_TEXT: Record<SyncStatus, string> = {
  saved: 'Saved',
  saving: 'Saving…',
  retrying: 'Not saved, retrying',
  signedout: 'Signed out',
  conflict: 'Conflict',
  gone: 'Board deleted',
  toolarge: 'Too large',
  failed: 'Not saved',
};

export function mountSyncIndicator(root: HTMLElement, onClick: () => void): (status: SyncStatus, message: string) => void {
  const text = h('span', { class: 'qwb-sync-text' });
  const button = h('button', { type: 'button', class: 'qwb-sync-btn card', onclick: onClick }, h('span', { class: 'qwb-sync-dot', 'aria-hidden': 'true' }), text);
  // Only problems are announced; "Saving… / Saved" on every stroke would be noise.
  const live = h('span', { class: 'qwb-sr', role: 'status', 'aria-live': 'polite' });
  const el = h('div', { class: 'qwb-sync' }, button, live);
  root.append(el);
  const set = (status: SyncStatus, message: string): void => {
    el.dataset.status = status;
    text.textContent = STATUS_TEXT[status];
    button.title = message;
    button.setAttribute('aria-label', message ? `${STATUS_TEXT[status]}. ${message}` : STATUS_TEXT[status]);
    const problem = status === 'saved' || status === 'saving' ? '' : STATUS_TEXT[status];
    if (live.textContent !== problem) live.textContent = problem;
  };
  set('saved', '');
  return set;
}

export function mountAccountNotice(
  root: HTMLElement,
  opts: { text: string; action: { label: string; run: () => void }; onDismiss: () => void },
): void {
  const close = h('button', { type: 'button', class: 'qwb-tab-notice-close', 'aria-label': 'Dismiss', title: 'Dismiss' }, icon('close', 14));
  const el = h(
    'div',
    { class: 'qwb-account-notice', role: 'status' },
    h('span', { class: 'qwb-account-notice-text', text: opts.text }),
    h('button', { type: 'button', class: 'qwb-link qwb-account-notice-action', text: opts.action.label, onclick: opts.action.run }),
    close,
  );
  close.addEventListener('click', () => {
    el.remove();
    opts.onDismiss();
  });
  root.append(el);
}
