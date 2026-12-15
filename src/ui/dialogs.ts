/**
 * Toasts, the confirm dialog and the keyboard-shortcut help dialog.
 * Owner: ui-chrome agent.
 */
import type { ToastKind } from '../app';
import { formatKeys, h } from './dom';
import { iconButton } from './widgets';
import { SHORTCUTS, type ShortcutInfo } from './shortcutlist';

const MAX_TOASTS = 3;

/**
 * Returns the toast function: shows a small message bottom-centre for ~3.5 s
 * (errors ~6 s), stacking at most 3; role="status" / aria-live="polite"
 * (errors: role="alert").
 */
export function initToasts(root: HTMLElement): (message: string, kind?: ToastKind) => void {
  const stack = h('div', { class: 'toasts' });
  root.append(stack);

  return (message, kind = 'info') => {
    const text = String(message);
    const isError = kind === 'error';
    const el = h('div', {
      class: `toast${isError ? ' error' : ''}`,
      role: isError ? 'alert' : 'status',
      'aria-live': isError ? 'assertive' : 'polite',
      text,
    });
    let gone = false;
    const dismiss = (): void => {
      if (gone) return;
      gone = true;
      el.classList.add('leaving');
      window.setTimeout(() => el.remove(), 180);
    };
    el.addEventListener('click', dismiss);
    stack.append(el);
    const live = Array.from(stack.children).filter((c) => !c.classList.contains('leaving'));
    while (live.length > MAX_TOASTS) live.shift()?.remove();
    window.setTimeout(dismiss, isError ? 6000 : 3500);
  };
}

export interface ModalHandle {
  readonly backdrop: HTMLElement;
  readonly dialog: HTMLElement;
  close(): void;
}

let modalSeq = 0;

/**
 * Generic modal: backdrop + centred card with a focus trap. Escape and
 * backdrop clicks call onCancel; focus is restored on close.
 */
export function openModal(
  root: HTMLElement,
  opts: { title: string; className?: string; onCancel: () => void; build: (titleId: string) => Node[] },
): ModalHandle {
  const restore = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const titleId = `dlg-title-${++modalSeq}`;
  const dialog = h('div', {
    class: `dialog card${opts.className ? ` ${opts.className}` : ''}`,
    role: 'dialog',
    'aria-modal': 'true',
    'aria-labelledby': titleId,
    tabindex: '-1',
  });
  dialog.append(...opts.build(titleId));
  const backdrop = h('div', { class: 'modal-backdrop' }, dialog);

  let closed = false;
  const close = (): void => {
    if (closed) return;
    closed = true;
    backdrop.remove();
    if (restore && restore.isConnected) restore.focus({ preventScroll: true });
  };

  backdrop.addEventListener('pointerdown', (e) => {
    if (e.target === backdrop) {
      e.preventDefault();
      opts.onCancel();
    }
  });
  backdrop.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      opts.onCancel();
      return;
    }
    if (e.key === 'Tab') {
      const focusables = Array.from(
        dialog.querySelectorAll<HTMLElement>('button:not([disabled]), [href], input, select, textarea, [tabindex]:not([tabindex="-1"])'),
      );
      if (focusables.length === 0) {
        e.preventDefault();
        dialog.focus();
        return;
      }
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      const active = document.activeElement;
      if (e.shiftKey && (active === first || active === dialog)) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && active === last) {
        e.preventDefault();
        first.focus();
      }
    }
    // Keep keys from reaching the board while the dialog is open.
    e.stopPropagation();
  });
  // If focus ever leaves (e.g. click on a non-focusable part), pull it back.
  backdrop.addEventListener('focusout', (e) => {
    if (!closed && !(e.relatedTarget instanceof Node && backdrop.contains(e.relatedTarget))) {
      window.setTimeout(() => {
        if (!closed && !backdrop.contains(document.activeElement)) dialog.focus({ preventScroll: true });
      }, 0);
    }
  });

  root.append(backdrop);
  return { backdrop, dialog, close };
}

/**
 * Modal confirm dialog (focus trap, Escape = cancel, Enter = confirm,
 * backdrop click = cancel, restores focus). Resolves true on confirm.
 */
export function confirmDialog(
  root: HTMLElement,
  opts: { title: string; message: string; confirmLabel: string; danger?: boolean },
): Promise<boolean> {
  return new Promise((resolve) => {
    let modal: ModalHandle | null = null;
    const finish = (ok: boolean): void => {
      modal?.close();
      resolve(ok);
    };
    const cancelBtn = h('button', { type: 'button', class: 'btn', text: 'Cancel', onclick: () => finish(false) });
    const okBtn = h('button', {
      type: 'button',
      class: `btn ${opts.danger ? 'danger' : 'primary'}`,
      text: String(opts.confirmLabel),
      onclick: () => finish(true),
    });
    modal = openModal(root, {
      title: opts.title,
      className: 'confirm-dialog',
      onCancel: () => finish(false),
      build: (titleId) => [
        h('h2', { class: 'dialog-title', id: titleId, text: String(opts.title) }),
        h('p', { class: 'dialog-message', text: String(opts.message) }),
        h('div', { class: 'dialog-actions' }, cancelBtn, okBtn),
      ],
    });
    modal.dialog.addEventListener('keydown', (e) => {
      // Enter confirms unless the user deliberately focused Cancel.
      if (e.key === 'Enter' && document.activeElement !== cancelBtn) {
        e.preventDefault();
        finish(true);
      }
    });
    okBtn.focus({ preventScroll: true });
  });
}

/**
 * Returns a function that opens the help dialog: a compact two-column list of
 * every keyboard shortcut (tools, editing, view, files) using the platform's
 * modifier symbol, plus one line on navigation (scroll = pan, pinch /
 * Ctrl+scroll = zoom, Space-drag = pan). Same modal behaviour as confirmDialog.
 */
export function initHelp(root: HTMLElement): () => void {
  let modal: ModalHandle | null = null;

  const keysNode = (keys: string): HTMLElement => {
    const wrap = h('span', { class: 'help-keys' });
    formatKeys(keys)
      .split(' / ')
      .forEach((k, i) => {
        if (i > 0) wrap.append(h('span', { class: 'help-or', text: '/' }));
        wrap.append(h('kbd', { text: k }));
      });
    return wrap;
  };

  const groupNode = (group: ShortcutInfo['group'], title: string): HTMLElement =>
    h(
      'section',
      { class: 'help-group' },
      h('h3', { class: 'help-group-title', text: title }),
      h(
        'dl',
        { class: 'help-list' },
        ...SHORTCUTS.filter((s) => s.group === group).map((s) =>
          h('div', { class: 'help-row' }, h('dt', { text: s.label }), h('dd', null, keysNode(s.keys))),
        ),
      ),
    );

  return () => {
    if (modal) return;
    const mod = formatKeys('Mod');
    const closeBtn = iconButton({ icon: 'close', label: 'Close', tipPos: 'left', className: 'dialog-close', onClick: () => modal?.close() });
    modal = openModal(root, {
      title: 'Keyboard shortcuts',
      className: 'help-dialog',
      onCancel: () => modal?.close(),
      build: (titleId) => [
        h('div', { class: 'dialog-head' }, h('h2', { class: 'dialog-title', id: titleId, text: 'Keyboard shortcuts' }), closeBtn),
        h(
          'p',
          { class: 'help-nav' },
          `Scroll or Space-drag to pan. Pinch or ${mod}+scroll to zoom. Drop or paste images and files onto the board.`,
        ),
        h(
          'div',
          { class: 'help-body' },
          h('div', { class: 'help-col' }, groupNode('Tools', 'Tools'), groupNode('View', 'View')),
          h('div', { class: 'help-col' }, groupNode('Edit', 'Edit'), groupNode('File', 'File')),
        ),
      ],
    });
    const m = modal;
    const origClose = m.close;
    modal = {
      ...m,
      close: () => {
        origClose();
        modal = null;
      },
    };
    closeBtn.focus({ preventScroll: true });
  };
}
