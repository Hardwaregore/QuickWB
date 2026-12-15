/**
 * "My boards": list, open, new, rename, delete. What the actions do (saving the
 * open board first, reloading) is the host's business.
 */
import { BOARD_NAME_MAX, type BoardMeta } from '../../server/protocol';
import { openModal, type ModalHandle } from '../ui/dialogs';
import { h } from '../ui/dom';
import { iconButton } from '../ui/widgets';
import { errorText } from './api';
import { errorLine, textInput } from './dialogs';

export interface BoardsHost {
  readonly currentId: string;
  list(): Promise<BoardMeta[]>;
  open(id: string): Promise<void>;
  create(name: string): Promise<void>;
  rename(id: string, name: string): Promise<void>;
  /** Asks for confirmation; resolves false when nothing was deleted. */
  remove(board: BoardMeta): Promise<boolean>;
  /** Called with every failed request; true when it was dealt with (the dialog closes). */
  failed(error: unknown): boolean;
}

function when(ms: number): string {
  try {
    return ms > 0 ? new Date(ms).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' }) : '';
  } catch {
    return '';
  }
}

export function boardsDialog(root: HTMLElement, host: BoardsHost): void {
  let modal: ModalHandle | null = null;
  const close = (): void => modal?.close();
  const error = errorLine();
  const list = h('ul', { class: 'qwb-board-list' });
  const status = h('p', { class: 'qwb-note', text: 'Loading…' });

  const fail = (err: unknown): void => {
    if (host.failed(err)) return close();
    status.hidden = true;
    error.set(errorText(err));
  };

  /** One action at a time: the dialog is inert while it runs. */
  let busy = false;
  const run = (work: () => Promise<unknown>): void => {
    if (busy) return;
    busy = true;
    error.set('');
    void work()
      .catch(fail)
      .finally(() => {
        busy = false;
      });
  };

  const refresh = async (): Promise<void> => {
    const boards = await host.list();
    status.hidden = boards.length > 0;
    status.textContent = 'No boards yet.';
    list.replaceChildren(...boards.map(row));
  };

  const row = (board: BoardMeta): HTMLElement => {
    const current = board.id === host.currentId;
    const item = h('li', { class: `qwb-board${current ? ' current' : ''}`, dataset: { boardId: board.id } });
    const openBtn = h(
      'button',
      {
        type: 'button',
        class: 'qwb-board-open',
        'aria-current': current ? 'true' : undefined,
        onclick: () => (current ? close() : run(() => host.open(board.id))),
      },
      h('span', { class: 'qwb-board-name', text: board.name }),
      h('span', { class: 'qwb-board-time', text: current ? 'Open now' : when(board.updatedAt) }),
    );
    const renameBtn = iconButton({ icon: 'pen', label: `Rename ${board.name}`, className: 'qwb-board-rename', onClick: () => rename(board, item) });
    const deleteBtn = iconButton({
      icon: 'trash',
      label: `Delete ${board.name}`,
      className: 'qwb-board-delete danger',
      onClick: () =>
        run(async () => {
          if (await host.remove(board)) await refresh();
        }),
    });
    item.append(openBtn, renameBtn, deleteBtn);
    return item;
  };

  const rename = (board: BoardMeta, item: HTMLElement): void => {
    const input = textInput({ type: 'text', class: 'qwb-input', 'aria-label': 'Board name', maxlength: String(BOARD_NAME_MAX) });
    input.value = board.name;
    const cancel = (): void => {
      const next = row(board);
      item.replaceWith(next);
      next.querySelector<HTMLElement>('.qwb-board-rename')?.focus({ preventScroll: true });
    };
    const form = h(
      'form',
      { class: 'qwb-board-renaming' },
      input,
      h('button', { type: 'submit', class: 'btn primary', text: 'Save' }),
      h('button', { type: 'button', class: 'btn', text: 'Cancel', onclick: cancel }),
    );
    form.addEventListener('submit', (e) => {
      e.preventDefault();
      const name = input.value.trim();
      if (!name || name === board.name) return cancel();
      run(async () => {
        await host.rename(board.id, name);
        await refresh();
      });
    });
    form.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape') return;
      // Only the renaming ends, not the whole dialog.
      e.preventDefault();
      e.stopPropagation();
      cancel();
    });
    item.replaceChildren(form);
    input.focus({ preventScroll: true });
    input.select();
  };

  const newName = textInput({ type: 'text', class: 'qwb-input', 'aria-label': 'New board name', placeholder: 'New board name', maxlength: String(BOARD_NAME_MAX) });
  const newForm = h('form', { class: 'qwb-board-new' }, newName, h('button', { type: 'submit', class: 'btn primary', text: 'New board' }));
  newForm.addEventListener('submit', (e) => {
    e.preventDefault();
    run(() => host.create(newName.value.trim() || 'Untitled board'));
  });

  modal = openModal(root, {
    title: 'My boards',
    className: 'qwb-account-dialog qwb-boards-dialog',
    onCancel: close,
    build: (titleId) => [
      h(
        'div',
        { class: 'dialog-head' },
        h('h2', { class: 'dialog-title', id: titleId, text: 'My boards' }),
        iconButton({ icon: 'close', label: 'Close', tipPos: 'left', className: 'dialog-close', onClick: close }),
      ),
      newForm,
      error.el,
      status,
      list,
    ],
  });
  modal.dialog.focus({ preventScroll: true });
  run(refresh);
}
