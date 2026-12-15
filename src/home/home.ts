/**
 * The home page: every board as a card with a thumbnail, its name and when it
 * was last changed; open, new, rename, delete, import a .qwb file. Where the
 * boards are (this browser, the account) is the backend's business.
 *
 * A card is a link to #board/<id>, so opening works by keyboard, by middle
 * click and with the back button. F2 renames and Delete deletes the focused one.
 */
import './home.css';
import { BOARD_NAME_MAX } from '../../server/protocol';
import { FILE_EXTENSION } from '../core/constants';
import { deserializeBoard } from '../core/serialize';
import type { Asset, DocumentData } from '../core/types';
import { pickFiles } from '../io/download';
import { h } from '../ui/dom';
import { icon } from '../ui/icons';
import { iconButton } from '../ui/widgets';
import { freeName } from './localboards';
import { hashFor } from './route';
import { drawThumbnail, THUMB_H, THUMB_W, type ThumbnailData } from './thumbnail';

export interface HomeBoard {
  readonly id: string;
  readonly name: string;
  /** ms since the epoch; 0 when unknown. */
  readonly updatedAt: number;
}

export interface HomeBackend {
  /** Newest first. */
  list(): Promise<HomeBoard[]>;
  thumbnail(id: string): Promise<ThumbnailData>;
  /** Resolves with the new board's id. */
  create(name: string): Promise<string>;
  rename(id: string, name: string): Promise<void>;
  /** 'open': a tab has the board open, nothing was deleted. 'kept': it was not deleted. */
  remove(id: string): Promise<'deleted' | 'open' | 'kept'>;
  importBoard(name: string, doc: DocumentData, assets: readonly Asset[]): Promise<string>;
  /** Called with every failure; true when it was dealt with (the page is reloading). */
  failed(error: unknown): boolean;
  errorText(error: unknown): string;
}

export interface HomeOptions {
  /** null: this browser has no storage for boards. */
  readonly backend: HomeBackend | null;
  /** One line under the title, saying where the boards are. */
  readonly where: string;
  /** Extra header buttons (sign in, account). */
  readonly buttons?: readonly HTMLElement[];
  readonly toast: (message: string, kind?: 'info' | 'error') => void;
  readonly confirm: (opts: { title: string; message: string; confirmLabel: string; danger?: boolean }) => Promise<boolean>;
  readonly open: (id: string) => void;
}

function when(ms: number): string {
  try {
    return ms > 0 ? `Edited ${new Date(ms).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })}` : 'Not edited yet';
  } catch {
    return '';
  }
}

/** A board name from the name of an imported file. */
export function importName(fileName: string): string {
  const base = fileName.toLowerCase().endsWith(FILE_EXTENSION) ? fileName.slice(0, -FILE_EXTENSION.length) : fileName;
  return base.trim().slice(0, BOARD_NAME_MAX) || 'Imported board';
}

export function mountHome(root: HTMLElement, opts: HomeOptions): void {
  const { backend, toast } = opts;
  const grid = h('ul', { class: 'qwb-home-grid' });
  const status = h('p', { class: 'qwb-home-status', role: 'status', text: 'Loading your boards…' });
  let boards: HomeBoard[] = [];
  let busy = false;

  /** Drawn thumbnails, kept while the board has not changed. In memory only. */
  const thumbs = new Map<string, { updatedAt: number; canvas: HTMLCanvasElement }>();
  /** One thumbnail at a time. */
  let queue: Promise<void> = Promise.resolve();
  const draw = (id: string, canvas: HTMLCanvasElement): void => {
    queue = queue.then(async () => {
      if (!backend || !canvas.isConnected) return;
      try {
        await drawThumbnail(canvas, await backend.thumbnail(id));
        canvas.dataset.state = 'ready';
      } catch (err) {
        console.warn('Could not draw a thumbnail', err);
        canvas.dataset.state = 'error';
        backend.failed(err);
      }
    });
  };
  const inView =
    typeof IntersectionObserver === 'undefined'
      ? null
      : new IntersectionObserver((entries) => {
          for (const entry of entries) {
            if (!entry.isIntersecting) continue;
            const canvas = entry.target as HTMLCanvasElement;
            inView?.unobserve(canvas);
            draw(canvas.dataset.boardId ?? '', canvas);
          }
        });

  const thumbnail = (board: HomeBoard): HTMLCanvasElement => {
    const kept = thumbs.get(board.id);
    if (kept && kept.updatedAt === board.updatedAt && kept.canvas.dataset.state === 'ready') return kept.canvas;
    const canvas = h('canvas', {
      class: 'qwb-home-thumb',
      width: String(THUMB_W),
      height: String(THUMB_H),
      'aria-hidden': 'true',
      dataset: { boardId: board.id },
    });
    thumbs.set(board.id, { updatedAt: board.updatedAt, canvas });
    return canvas;
  };

  const fail = (err: unknown): void => {
    if (!backend || backend.failed(err)) return;
    console.warn(err);
    toast(backend.errorText(err), 'error');
  };
  /** One action at a time. */
  const run = (work: () => Promise<void>): void => {
    if (busy) return;
    busy = true;
    void work()
      .catch(fail)
      .finally(() => {
        busy = false;
      });
  };

  const newButton = h(
    'button',
    { type: 'button', class: 'btn primary qwb-home-new', disabled: !backend, onclick: () => create() },
    icon('plus', 18),
    h('span', { text: 'New board' }),
  );
  const importButton = h(
    'button',
    { type: 'button', class: 'btn qwb-home-import', disabled: !backend, onclick: () => void pickImport() },
    icon('open', 18),
    h('span', { text: 'Import…' }),
  );
  importButton.title = `Add a ${FILE_EXTENSION} file as a new board`;

  const create = (): void =>
    run(async () => {
      if (!backend) return;
      const id = await backend.create(freeName(boards.map((b) => b.name)));
      opts.open(id);
    });

  /** True when the file became a board. */
  const importFile = async (file: File): Promise<boolean> => {
    if (!backend) return false;
    let read: Awaited<ReturnType<typeof deserializeBoard>>;
    try {
      read = await deserializeBoard(file);
    } catch (err) {
      toast(err instanceof Error && err.message ? err.message : 'Could not open that file.', 'error');
      return false;
    }
    try {
      await backend.importBoard(importName(file.name), read.doc, read.assets);
    } catch (err) {
      fail(err);
      return false;
    }
    return true;
  };
  const importFiles = (files: readonly File[]): void =>
    run(async () => {
      let added = 0;
      for (const file of files) if (await importFile(file)) added++;
      // Also after a failure: part of a board may have arrived.
      await refresh();
      if (added > 0) toast(added === 1 ? 'Board imported' : `${added} boards imported`);
    });
  const pickImport = async (): Promise<void> => {
    const files = await pickFiles({ accept: `${FILE_EXTENSION},application/json`, multiple: true });
    if (files.length > 0) importFiles(files);
  };

  const card = (board: HomeBoard): HTMLLIElement => {
    const item = h('li', { class: 'qwb-home-card card', dataset: { boardId: board.id } });
    const link = h(
      'a',
      { class: 'qwb-home-open', href: hashFor({ view: 'board', id: board.id }) },
      thumbnail(board),
      h('span', { class: 'qwb-home-name', text: board.name }),
      h('span', { class: 'qwb-home-time', text: when(board.updatedAt) }),
    );
    link.addEventListener('keydown', (e) => {
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      if (e.key === 'F2') rename(board, item);
      else if (e.key === 'Delete' || e.key === 'Backspace') remove(board);
      else return;
      e.preventDefault();
    });
    const actions = h(
      'div',
      { class: 'qwb-home-card-actions' },
      iconButton({ icon: 'pen', label: `Rename ${board.name}`, className: 'qwb-home-rename', onClick: () => rename(board, item) }),
      iconButton({ icon: 'trash', label: `Delete ${board.name}`, className: 'qwb-home-delete danger', onClick: () => remove(board) }),
    );
    item.append(link, actions);
    return item;
  };

  const focusCard = (id: string, selector = '.qwb-home-open'): void => {
    for (const item of grid.children) {
      if ((item as HTMLElement).dataset.boardId === id) item.querySelector<HTMLElement>(selector)?.focus({ preventScroll: false });
    }
  };

  const rename = (board: HomeBoard, item: HTMLLIElement): void => {
    if (busy || item.querySelector('form')) return;
    const input = h('input', {
      type: 'text',
      class: 'qwb-home-input',
      'aria-label': 'Board name',
      maxlength: String(BOARD_NAME_MAX),
      autocomplete: 'off',
      spellcheck: 'false',
    });
    input.value = board.name;
    const actions = item.querySelector('.qwb-home-card-actions') as HTMLElement;
    const cancel = (): void => {
      form.remove();
      actions.hidden = false;
      actions.querySelector<HTMLElement>('.qwb-home-rename')?.focus({ preventScroll: true });
    };
    const form = h(
      'form',
      { class: 'qwb-home-renaming' },
      input,
      h('button', { type: 'submit', class: 'btn primary', text: 'Save' }),
      h('button', { type: 'button', class: 'btn', text: 'Cancel', onclick: cancel }),
    );
    form.addEventListener('submit', (e) => {
      e.preventDefault();
      const name = input.value.trim();
      if (!name || name === board.name) return cancel();
      run(async () => {
        await backend?.rename(board.id, name);
        await refresh();
        focusCard(board.id, '.qwb-home-rename');
      });
    });
    form.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      cancel();
    });
    actions.hidden = true;
    item.append(form);
    input.focus();
    input.select();
  };

  const remove = (board: HomeBoard): void =>
    run(async () => {
      if (!backend) return;
      const sure = await opts.confirm({
        title: 'Delete this board?',
        message: `“${board.name}” and its files are removed for good. This cannot be undone.`,
        confirmLabel: 'Delete board',
        danger: true,
      });
      if (!sure) return;
      const at = boards.findIndex((b) => b.id === board.id);
      const result = await backend.remove(board.id);
      if (result === 'kept') return;
      if (result === 'open') {
        toast(`“${board.name}” is open in another tab. Close it there first.`, 'error');
        return;
      }
      thumbs.delete(board.id);
      await refresh();
      const next = boards[Math.min(Math.max(at, 0), boards.length - 1)];
      if (next) focusCard(next.id);
      else newButton.focus();
    });

  let shown = '';
  const refresh = async (): Promise<void> => {
    if (!backend) return;
    const next = await backend.list();
    // Unchanged: leave the cards (and the focus) alone.
    const print = JSON.stringify(next);
    if (print === shown) return;
    shown = print;
    boards = next;
    inView?.disconnect();
    grid.replaceChildren(...boards.map(card));
    for (const canvas of grid.querySelectorAll('canvas')) {
      if (canvas.dataset.state === 'ready') continue;
      if (inView) inView.observe(canvas);
      else draw(canvas.dataset.boardId ?? '', canvas);
    }
    status.hidden = boards.length > 0;
    status.textContent = 'No boards yet. Start one with “New board”.';
  };

  const page = h(
    'main',
    { class: 'qwb-home', 'aria-labelledby': 'qwb-home-title' },
    h(
      'div',
      { class: 'qwb-home-inner' },
      h(
        'header',
        { class: 'qwb-home-head' },
        h(
          'div',
          { class: 'qwb-home-titles' },
          h('h1', { class: 'qwb-home-title', id: 'qwb-home-title', text: 'Your boards' }),
          h('p', { class: 'qwb-home-where', text: opts.where }),
        ),
        h('div', { class: 'qwb-home-buttons' }, ...(opts.buttons ?? []), importButton, newButton),
      ),
      status,
      grid,
    ),
  );
  root.prepend(page);

  // A dropped file must never navigate the page away; .qwb files are imported.
  const hasFiles = (e: DragEvent): boolean => Array.from(e.dataTransfer?.types ?? []).includes('Files');
  window.addEventListener('dragover', (e) => {
    if (hasFiles(e)) e.preventDefault();
  });
  window.addEventListener('drop', (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    if (document.querySelector('[aria-modal="true"]')) return;
    const files = Array.from(e.dataTransfer?.files ?? []).filter((f) => f.name.toLowerCase().endsWith(FILE_EXTENSION));
    if (files.length > 0) importFiles(files);
    else toast(`Only ${FILE_EXTENSION} board files can be added here. Open a board to add other files to it.`, 'error');
  });
  // Coming back to the tab: a board may have changed in another one.
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && !busy && !grid.querySelector('form')) void refresh().catch(fail);
  });

  if (!backend) {
    status.replaceChildren(
      'This browser cannot store boards (private mode?). ',
      h('a', { class: 'qwb-home-link', href: '#board', text: 'Draw on a board without saving' }),
    );
    return;
  }
  void refresh().catch((err: unknown) => {
    status.textContent = 'Could not load your boards.';
    status.append(' ', h('button', { type: 'button', class: 'btn', text: 'Retry', onclick: () => location.reload() }));
    fail(err);
  });
}
