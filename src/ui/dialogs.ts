/**
 * Toasts, the confirm dialog and the keyboard-shortcuts dialog (which also
 * rebinds them). Owner: ui-chrome agent.
 */
import type { ToastKind } from '../app';
import { wheelMode } from '../core/appprefs';
import {
  assignBinding,
  bindingsOf,
  boundTo,
  captureBinding,
  command,
  currentOverrides,
  holdable,
  isHold,
  keymapChanged,
  onKeymapChange,
  resetBinding,
  resetKeymap,
  saveOverrides,
  setHold,
  type CommandId,
} from '../core/keymap';
import { formatKeys, h, isMac } from './dom';
import { iconButton, setTip } from './widgets';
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

/** The label on one key cap. */
function capLabel(part: string, mac: boolean): string {
  if (part === 'Mod') return mac ? '⌘' : 'Ctrl';
  if (part === 'Delete') return 'Del';
  if (mac && part === 'Shift') return '⇧';
  if (mac && part === 'Alt') return '⌥';
  if (mac && part === 'Backspace') return '⌫';
  return part;
}

/** Key caps for "Mod+Shift+Z / Mod+Y": one cap per key, alternatives separated by "/". */
function keyCaps(keys: string): HTMLElement {
  const mac = isMac();
  const wrap = h('span', { class: 'help-keys' });
  keys.split(' / ').forEach((combo, i) => {
    if (i > 0) wrap.append(h('span', { class: 'help-or', text: '/' }));
    // A trailing "+" is the plus key itself.
    const parts = combo === '+' ? ['+'] : combo.endsWith('++') ? [...combo.slice(0, -2).split('+'), '+'] : combo.split('+');
    wrap.append(h('span', { class: 'help-combo' }, ...parts.map((part) => h('kbd', { text: capLabel(part, mac) }))));
  });
  return wrap;
}

function navigationText(): string {
  const mod = formatKeys('Mod');
  const wheel = wheelMode();
  const scroll =
    wheel === 'auto' ? 'A mouse wheel zooms, a trackpad scroll pans' : wheel === 'zoom' ? 'Scrolling zooms' : 'Scrolling pans';
  return `${scroll} (Menu > Scroll wheel); over a PDF, scrolling moves through it. Middle-drag or Space-drag pans; pinch or ${mod}+scroll zooms.`;
}

interface Row {
  readonly id: CommandId;
  readonly bind: HTMLButtonElement;
  readonly reset: HTMLButtonElement;
  readonly prompt: HTMLElement;
  /** Tools only: "active while the key is held". */
  readonly hold: HTMLButtonElement | null;
}

/**
 * The shortcuts dialog's content and behaviour: every command with its current
 * keys, each changed by pressing the new ones (Escape cancels). A key in use is
 * offered for reassignment; browser keys are refused. A tool can be set to
 * "Hold": active only while its key is down (ui/holdtool.ts).
 */
function rebinder(done: () => void) {
  const rows: Row[] = [];
  let capturing: Row | null = null;
  let prompted: Row | null = null;
  const status = h('p', { class: 'help-status', role: 'status', 'aria-live': 'polite' });
  const say = (text: string): void => {
    status.textContent = text;
  };
  const label = (id: CommandId): string => command(id).label.replace(/ \(.*\)$/, '');
  // formatKeys('') is '+': say nothing for a command without a shortcut.
  const shown = (id: CommandId): string => (bindingsOf(id).length > 0 ? formatKeys(bindingsOf(id).join(' / ')) : '');

  const paint = (row: Row): void => {
    const keys = bindingsOf(row.id).join(' / ');
    const waiting = capturing === row;
    row.bind.classList.toggle('capturing', waiting);
    row.bind.replaceChildren(
      waiting
        ? h('span', { class: 'help-wait', text: 'Press keys…' })
        : keys
          ? keyCaps(keys)
          : h('span', { class: 'help-unset', text: 'Not set' }),
    );
    row.bind.setAttribute(
      'aria-label',
      waiting
        ? `Press the new shortcut for ${label(row.id)}. Escape cancels.`
        : `Change shortcut for ${label(row.id)}, now ${shown(row.id) || 'not set'}`,
    );
    row.reset.hidden = currentOverrides()[row.id] === undefined;
    if (row.hold) {
      const on = isHold(row.id);
      row.hold.setAttribute('aria-pressed', String(on));
      row.hold.classList.toggle('on', on);
    }
  };

  const resetAll = h('button', {
    type: 'button',
    class: 'btn help-reset-all',
    text: 'Reset all',
    onclick: () => {
      stop();
      dismiss();
      resetKeymap();
      say('All shortcuts are back to their defaults.');
      doneBtn.focus({ preventScroll: true });
    },
  });
  const doneBtn = h('button', { type: 'button', class: 'btn primary', text: 'Done', onclick: done });

  const paintAll = (): void => {
    for (const row of rows) paint(row);
    resetAll.disabled = !keymapChanged();
  };

  function stop(): void {
    const row = capturing;
    if (!row) return;
    capturing = null;
    paint(row);
  }

  function dismiss(): void {
    if (!prompted) return;
    prompted.prompt.hidden = true;
    prompted.prompt.replaceChildren();
    prompted = null;
  }

  const start = (row: Row): void => {
    stop();
    dismiss();
    capturing = row;
    paint(row);
    // Safari does not focus a clicked button, and the keys must come here.
    row.bind.focus({ preventScroll: true });
    say(`Press the new shortcut for ${label(row.id)}. Escape cancels.`);
  };

  const assign = (row: Row, binding: string): void => {
    const other = boundTo(binding, row.id);
    saveOverrides(assignBinding(currentOverrides(), row.id, binding));
    const left = other ? ` ${label(other)} ${shown(other) ? `keeps ${shown(other)}` : 'now has no shortcut'}.` : '';
    say(`${label(row.id)} is now ${formatKeys(binding)}.${left}`);
  };

  const offer = (row: Row, binding: string, other: CommandId): void => {
    const back = (): void => {
      dismiss();
      row.bind.focus({ preventScroll: true });
    };
    const yes = h('button', {
      type: 'button',
      class: 'btn primary',
      text: 'Reassign',
      onclick: () => {
        back();
        assign(row, binding);
      },
    });
    const no = h('button', {
      type: 'button',
      class: 'btn',
      text: 'Cancel',
      onclick: () => {
        back();
        say('Nothing changed.');
      },
    });
    const text = `${formatKeys(binding)} is used by ${label(other)}.`;
    row.prompt.replaceChildren(h('span', { text }), yes, no);
    row.prompt.hidden = false;
    prompted = row;
    say(`${text} Reassign it to ${label(row.id)}?`);
    yes.focus({ preventScroll: true });
  };

  /** Runs before the modal's own key handling (capture phase on the backdrop). */
  const onKey = (e: KeyboardEvent): void => {
    const swallow = (): void => {
      e.preventDefault();
      e.stopPropagation();
    };
    if (prompted && e.key === 'Escape') {
      swallow();
      const row = prompted;
      dismiss();
      row.bind.focus({ preventScroll: true });
      say('Nothing changed.');
      return;
    }
    const row = capturing;
    if (!row || e.isComposing) return;
    // Tab is never a shortcut: give up and let the focus move.
    if (e.key === 'Tab') return stop();
    swallow();
    if (e.key === 'Escape') {
      stop();
      say('Nothing changed.');
      return;
    }
    if (e.repeat) return;
    const got = captureBinding(e, isMac());
    if (!got) return;
    if ('refused' in got) {
      say(`${got.refused} Press other keys, or Escape to cancel.`);
      return;
    }
    stop();
    const other = boundTo(got.binding, row.id);
    if (other) offer(row, got.binding, other);
    else assign(row, got.binding);
  };

  const commandRow = (info: ShortcutInfo, id: CommandId): HTMLElement => {
    const bind = h('button', { type: 'button', class: 'help-bind' });
    const reset = iconButton({ icon: 'undo', label: `Reset ${label(id)} to default`, tipPos: 'left', className: 'help-reset' });
    const prompt = h('dd', { class: 'help-conflict', hidden: true });
    const hold = holdable(id) ? h('button', { type: 'button', class: 'help-hold', text: 'Hold' }) : null;
    if (hold) {
      setTip(hold, `Use ${label(id)} only while its key is held`, undefined, 'left');
      hold.addEventListener('click', () => {
        stop();
        dismiss();
        const on = !isHold(id);
        setHold(id, on);
        say(
          on
            ? `${label(id)} is active while its key is held. The tool from before returns on release.`
            : `${label(id)} stays active after its key is pressed.`,
        );
      });
    }
    const row: Row = { id, bind, reset, prompt, hold };
    rows.push(row);
    bind.addEventListener('click', () => (capturing === row ? stop() : start(row)));
    bind.addEventListener('blur', () => {
      if (capturing === row) stop();
    });
    // Space would otherwise "click" the button on release.
    bind.addEventListener('keyup', (e) => {
      if (capturing === row && e.key === ' ') e.preventDefault();
    });
    reset.addEventListener('click', () => {
      stop();
      dismiss();
      // Focus first: the reset button hides itself.
      bind.focus({ preventScroll: true });
      const result = resetBinding(currentOverrides(), id);
      saveOverrides(result.overrides);
      const lost = result.lost.length > 0 ? ` Taken back from ${result.lost.map(label).join(', ')}.` : '';
      say(`${label(id)} is back to ${shown(id) || 'no shortcut'}.${lost}`);
    });
    return h('div', { class: 'help-row', dataset: { id } }, h('dt', { text: info.label }), h('dd', null, hold, bind, reset), prompt);
  };

  const group = (name: ShortcutInfo['group']): HTMLElement =>
    h(
      'section',
      { class: 'help-group' },
      h('h3', { class: 'help-group-title', text: name }),
      h(
        'dl',
        { class: 'help-list' },
        ...SHORTCUTS.filter((s) => s.group === name).map((s) =>
          s.command
            ? commandRow(s, s.command)
            : h('div', { class: 'help-row fixed' }, h('dt', { text: s.label }), h('dd', null, keyCaps(s.keys))),
        ),
      ),
    );

  const body = h(
    'div',
    { class: 'help-body' },
    h('div', { class: 'help-col' }, group('Tools'), group('View')),
    h('div', { class: 'help-col' }, group('Edit'), group('File')),
  );
  const foot = h('div', { class: 'help-foot' }, status, resetAll, doneBtn);
  paintAll();
  const unsubscribe = onKeymapChange(paintAll);
  return {
    nodes: [body, foot],
    listen: (backdrop: HTMLElement) => backdrop.addEventListener('keydown', onKey, true),
    destroy: unsubscribe,
  };
}

/**
 * Returns a function that opens the shortcuts dialog: a two-column list of
 * every keyboard shortcut (tools, editing, view, files) using the platform's
 * modifier symbol, each rebindable, plus a paragraph on navigation. Same modal
 * behaviour as confirmDialog.
 */
export function initHelp(root: HTMLElement): () => void {
  let modal: ModalHandle | null = null;

  return () => {
    if (modal) return;
    let binder: ReturnType<typeof rebinder> | null = null;
    const close = (): void => {
      binder?.destroy();
      modal?.close();
      modal = null;
    };
    const closeBtn = iconButton({ icon: 'close', label: 'Close', tipPos: 'left', className: 'dialog-close', onClick: close });
    modal = openModal(root, {
      title: 'Keyboard shortcuts',
      className: 'help-dialog',
      onCancel: close,
      build: (titleId) => {
        binder = rebinder(close);
        return [
          h('div', { class: 'dialog-head' }, h('h2', { class: 'dialog-title', id: titleId, text: 'Keyboard shortcuts' }), closeBtn),
          h('p', { class: 'help-nav', text: navigationText() }),
          h('p', { class: 'help-hint', text: 'Select a shortcut to change it, then press the new keys. Turn on Hold to use a tool only while its key is down, such as an eraser on the side button of a pen.' }),
          ...binder.nodes,
        ];
      },
    });
    (binder as ReturnType<typeof rebinder> | null)?.listen(modal.backdrop);
    // Not the close button: opened from the keyboard, its tooltip would cover the text.
    modal.dialog.focus({ preventScroll: true });
  };
}
