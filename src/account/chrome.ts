/**
 * The account's floating chrome: the button beside Export (wide screens), the
 * quiet save status beside the Home button (home/topbar.ts, also used for the
 * browser's own boards) and the notice saying that the board on screen is this
 * browser's, not the account's.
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

/** 'busy' = work in progress; 'problem' = the user should know (announced, marked "!"). */
export type StatusTone = 'ok' | 'busy' | 'problem';

export interface StatusView {
  readonly status: string;
  readonly tone: StatusTone;
  readonly text: string;
  /** More about it (tooltip and accessible name); may be ''. */
  readonly message: string;
}

/**
 * A mark and a few words; `kind` prefixes the class names. On narrow screens
 * only the mark shows (home.css), the button's name still says it all.
 */
export function mountStatus(slot: HTMLElement, kind: 'qwb-sync' | 'qwb-local', onClick: () => void): (view: StatusView) => void {
  const text = h('span', { class: `qwb-status-text ${kind}-text` });
  const button = h(
    'button',
    { type: 'button', class: `qwb-status-btn ${kind}-btn`, onclick: onClick },
    h('span', { class: `qwb-status-dot ${kind}-dot`, 'aria-hidden': 'true' }),
    text,
  );
  // Only problems are announced; "Saving… / Saved" on every stroke would be noise.
  const live = h('span', { class: 'qwb-sr', role: 'status', 'aria-live': 'polite' });
  const el = h('div', { class: `qwb-status ${kind === 'qwb-local' ? 'qwb-local-status' : kind}` }, button, live);
  slot.append(el);
  return (view) => {
    el.dataset.status = view.status;
    el.dataset.tone = view.tone;
    text.textContent = view.text;
    button.title = view.message || view.text;
    button.setAttribute('aria-label', view.message ? `${view.text}. ${view.message}` : view.text);
    const problem = view.tone === 'problem' ? view.text : '';
    if (live.textContent !== problem) live.textContent = problem;
  };
}

/** The pill for the whole-board saver (sync.ts BoardSync) of a board only its owner edits. */
export function syncStatusView(status: SyncStatus, message: string): StatusView {
  const tone = status === 'saved' ? 'ok' : status === 'saving' ? 'busy' : 'problem';
  return { status, tone, text: STATUS_TEXT[status], message };
}

export function mountSyncIndicator(slot: HTMLElement, onClick: () => void): (status: SyncStatus, message: string) => void {
  const show = mountStatus(slot, 'qwb-sync', onClick);
  const set = (status: SyncStatus, message: string): void => show(syncStatusView(status, message));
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
