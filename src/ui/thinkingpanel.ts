/**
 * The side panel with the solver's thinking summary (solve/thinking.ts), mounted
 * by mountSolveBar. A right-hand panel on desktop, a bottom sheet on phones; it
 * is not a dialog, the board stays usable.
 *
 *  - Opens by itself when a solve starts streaming a summary, on screens at
 *    least 640 px wide, and closes again when that solve ends -- unless the user
 *    opened, closed or touched it meanwhile. The solve bar's "Show thinking"
 *    button opens it until the next solve, or until it is dismissed there.
 *  - The text is only ever written as text. It follows the stream while the
 *    reader is at the end of it.
 *  - Keys that scroll it, and copying from it, do not reach the board.
 *  - "Add to board" copies the summary next to its answer (thinkingboard.ts).
 */
import type { App } from '../app';
import type { ThinkingLog, ThinkingStatus } from '../solve/thinking';
import { addThinkingToBoard, stripMarkdown } from '../solve/thinkingboard';
import { h } from './dom';
import { iconButton } from './widgets';

export const THINKING_WAITING = 'Waiting for the model’s thinking…';
export const THINKING_EMPTY = 'The model returned no thinking summary.';

/** Below this width the panel covers much of the board, so it only opens on request. */
const AUTO_OPEN_MIN_WIDTH = 640;
/** Keys that scroll the panel or press its buttons, and must not nudge the selection. */
const OWN_KEYS: ReadonlySet<string> = new Set(['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End', 'PageUp', 'PageDown', ' ']);

export interface ThinkingPanel {
  readonly id: string;
  readonly isOpen: boolean;
  /** The user opens or closes it. */
  toggle(): void;
}

let idSeq = 0;

export function mountThinkingPanel(
  app: App,
  root: HTMLElement,
  log: ThinkingLog,
  opts: {
    onChange(): void;
    focusToggle(): void;
    /** The user closed it (its ×, Escape, or "Add to board"). */
    onDismiss(): void;
  },
): ThinkingPanel {
  const id = `solve-thinking-${++idSeq}`;
  const content = document.createTextNode('');
  const body = h('div', { class: 'solve-thinking-body', tabindex: '0', role: 'region', 'aria-label': 'Thinking summary' }, content);
  const note = h('p', { class: 'solve-thinking-note', hidden: true });
  const addBtn = h('button', { type: 'button', class: 'btn solve-thinking-add', text: 'Add to board' });
  const closeBtn = iconButton({ icon: 'close', label: 'Close thinking', className: 'solve-thinking-close' });
  const panel = h(
    'aside',
    { id, class: 'solve-thinking card', 'aria-label': 'Solver thinking', hidden: true },
    h('div', { class: 'solve-thinking-head' }, h('h2', { class: 'solve-thinking-title', text: 'Thinking' }), addBtn, closeBtn),
    note,
    body,
  );
  root.append(panel);

  let open = false;
  /** The user has had a say since this solve started: leave the panel as it is. */
  let held = false;
  let last: ThinkingStatus = 'none';
  let epoch = app.store.documentEpoch;

  const atEnd = (): boolean => body.scrollHeight - body.scrollTop - body.clientHeight < 24;

  function render(): void {
    const { status } = log;
    panel.hidden = !open;
    if (!open) return;
    const text = stripMarkdown(log.text);
    const follow = status === 'live' && atEnd();
    if (text !== content.data) {
      if (content.data !== '' && text.startsWith(content.data)) content.appendData(text.slice(content.data.length));
      else content.data = text;
    }
    body.hidden = text === '';
    note.hidden = text !== '';
    note.textContent = status === 'live' ? THINKING_WAITING : THINKING_EMPTY;
    addBtn.disabled = status !== 'done' || text === '';
    if (follow) body.scrollTop = body.scrollHeight;
  }

  function setOpen(next: boolean): void {
    if (open === next) return;
    open = next;
    render();
    // A finished summary is read from its start, a running one from its end.
    if (open) body.scrollTop = log.status === 'live' ? body.scrollHeight : 0;
    opts.onChange();
  }

  function sync(): void {
    const { status, text } = log;
    const previous = last;
    last = status;
    if (status === 'none') {
      held = false;
      setOpen(false);
    } else if (status === 'live') {
      // A new solve: what the user decided was about the previous one.
      if (previous !== 'live') held = false;
      if (!held) setOpen(text !== '' && window.innerWidth >= AUTO_OPEN_MIN_WIDTH);
    } else if (previous === 'live' && !held) {
      setOpen(false);
    }
    render();
    opts.onChange();
  }

  const close = (): void => {
    held = true;
    const focused = panel.contains(document.activeElement);
    setOpen(false);
    if (focused) opts.focusToggle();
    opts.onDismiss();
  };
  closeBtn.addEventListener('click', close);
  addBtn.addEventListener('click', () => {
    if (addThinkingToBoard(app, log)) close();
  });
  const hold = (): void => {
    held = true;
  };
  panel.addEventListener('pointerdown', hold);
  panel.addEventListener('focusin', hold);
  panel.addEventListener('wheel', hold, { passive: true });
  panel.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      close();
    } else if (OWN_KEYS.has(e.key)) {
      e.stopPropagation();
    }
  });
  // The board's clipboard handlers listen on the document: here the selected text is what is copied.
  panel.addEventListener('copy', (e) => e.stopPropagation());
  panel.addEventListener('cut', (e) => e.stopPropagation());

  log.subscribe(sync);
  app.store.subscribe((changed) => {
    if (app.store.documentEpoch !== epoch) {
      epoch = app.store.documentEpoch;
      // Another board: the summary was about the old one.
      log.clear();
    }
    if (changed.has('mode')) panel.classList.toggle('exporting', app.store.mode === 'export');
  });
  // Not sync(): the caller has no panel to ask about until this returns.
  last = log.status;
  render();

  return {
    id,
    get isOpen() {
      return open;
    },
    toggle() {
      held = true;
      setOpen(!open);
    },
  };
}
