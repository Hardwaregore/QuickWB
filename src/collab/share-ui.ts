/**
 * Small DOM parts of the Share dialog: a confirmation that opens inside the
 * dialog (so its focus trap and Escape stay with it), a section with a
 * heading, keyed lists that keep focus while rows change, copying a link,
 * and the picture of a link.
 */
import { openModal, type ModalHandle } from '../ui/dialogs';
import { h } from '../ui/dom';
import { icon, type IconName } from '../ui/icons';
import { button } from '../account/page/kit';

type Child = Node | string | null | undefined | false;

let seq = 0;
export function shareId(prefix: string): string {
  return `sharedlg-${prefix}-${++seq}`;
}

export interface AskOptions {
  readonly title: string;
  readonly message: string;
  readonly confirmLabel: string;
  readonly danger?: boolean;
  /** Between the message and the buttons (a choice). */
  readonly content?: readonly Node[];
}

/**
 * A yes / no question over the Share dialog. Opened inside `host` (the Share
 * dialog's backdrop) so Escape, Tab and focus stay within it; focus goes back
 * to where it was when it closes. Resolves true for the confirm button.
 */
export function ask(host: HTMLElement, o: AskOptions): Promise<boolean> {
  return new Promise((resolve) => {
    let modal: ModalHandle | null = null;
    const finish = (ok: boolean): void => {
      modal?.close();
      resolve(ok);
    };
    const cancel = button({ label: 'Cancel', onClick: () => finish(false) });
    const ok = button({ label: o.confirmLabel, kind: o.danger ? 'danger' : 'primary', type: 'submit' });
    const form = h('form', { class: 'sharedlg-ask-form', novalidate: true }, ...(o.content ?? []), h('div', { class: 'dialog-actions' }, cancel, ok));
    form.addEventListener('submit', (e) => {
      e.preventDefault();
      finish(true);
    });
    modal = openModal(host, {
      title: o.title,
      className: 'confirm-dialog sharedlg-ask',
      onCancel: () => finish(false),
      build: (titleId) => [h('h2', { class: 'dialog-title', id: titleId, text: o.title }), h('p', { class: 'dialog-message', text: o.message }), form],
    });
    modal.backdrop.classList.add('sharedlg-ask-backdrop');
    ok.focus({ preventScroll: true });
  });
}

/** A part of the dialog with its heading (focusable from script, so focus has somewhere to go when a row disappears). */
export function section(name: string, title: string, ...children: Child[]): { el: HTMLElement; heading: HTMLElement; body: HTMLElement } {
  const id = shareId(name);
  const heading = h('h3', { class: 'sharedlg-heading', id, tabindex: '-1', text: title });
  const body = h('div', { class: 'sharedlg-section-body' }, ...children);
  const el = h('section', { class: `sharedlg-section sharedlg-${name}`, 'aria-labelledby': id, dataset: { section: name } }, heading, body);
  return { el, heading, body };
}

/**
 * Puts the rows for `keys` into `list` in that order, making a row for a new
 * key and reusing the others, and moving a row only when it is out of place,
 * so a control in it keeps focus while the list changes around it. The
 * first `offset` children of `list` are left alone.
 */
export function syncRows<R extends { readonly el: HTMLElement }>(
  list: HTMLElement,
  rows: Map<string, R>,
  keys: readonly string[],
  make: (key: string) => R,
  update: (row: R, key: string) => void,
  /** Children of `list` before the rows that are not rows of this map (a header row). */
  offset = 0,
): void {
  const wanted = new Set(keys);
  for (const [key, row] of rows) {
    if (!wanted.has(key)) {
      row.el.remove();
      rows.delete(key);
    }
  }
  keys.forEach((key, i) => {
    let row = rows.get(key);
    if (!row) {
      row = make(key);
      rows.set(key, row);
    }
    update(row, key);
    const at = list.children[i + offset];
    if (at !== row.el) list.insertBefore(row.el, at ?? null);
  });
}

/**
 * Where focus goes when the row holding it is about to go: the same control in
 * the next row, else in the previous one, else `fallback` (the section heading).
 */
export function focusAfterRemoval(row: HTMLElement, selector: string, fallback: HTMLElement): () => void {
  const next = (row.nextElementSibling ?? row.previousElementSibling)?.querySelector<HTMLElement>(selector) ?? null;
  return () => (next && next.isConnected ? next : fallback).focus({ preventScroll: true });
}

/** Puts text on the clipboard. False when the browser has no clipboard here (plain http) or refused. */
export async function copyToClipboard(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Refused: the caller shows the text to copy by hand.
  }
  return false;
}

/** The square picture at the start of a link row: a pencil for an edit link, an eye for a view link. */
export function linkMark(kind: 'editor' | 'viewer'): HTMLElement {
  const name: IconName = kind === 'editor' ? 'pencil' : 'eye';
  return h('span', { class: 'sharedlg-mark', 'aria-hidden': 'true' }, icon(name, 18));
}

/** A paragraph of quiet text. */
export function quiet(text: string, className = ''): HTMLParagraphElement {
  return h('p', { class: `sharedlg-note${className ? ` ${className}` : ''}`, text });
}
