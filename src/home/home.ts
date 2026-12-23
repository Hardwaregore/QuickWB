/**
 * The home page: every board the user can open, as cards with a thumbnail, the
 * name, when it was last changed and, for boards that are shared, whose they
 * are and what the user may do with them. Boards are grouped: the user's own,
 * the ones shared with them, and one group per organization. Search, sort, new,
 * rename, share, duplicate, leave, delete, import a .qwb file. Where the boards
 * are (this browser, the account) is the backend's business; the grouping,
 * order, search and "which actions" rules are in boardlist.ts.
 *
 * A card is a link to #board/<id>, so opening works by keyboard, by middle
 * click and with the back button. On a focused card F2 renames, Delete deletes
 * and the arrow keys move to the neighbouring cards; "/" goes to the search.
 *
 * Built for a few hundred boards: a card is made once and then only updated,
 * searching hides cards instead of rebuilding them, and thumbnails are drawn
 * one at a time as their cards come near the visible part of the page.
 */
import './home.css';
import { BOARD_NAME_MAX } from '../../server/protocol';
import { FILE_EXTENSION } from '../core/constants';
import { deserializeBoard } from '../core/serialize';
import type { Asset, DocumentData } from '../core/types';
import { pickFiles } from '../io/download';
import { avatar, displayNameOf } from '../ui/avatar';
import { openModal } from '../ui/dialogs';
import { h, isEditableTarget, isMac } from '../ui/dom';
import { icon, type IconName } from '../ui/icons';
import { openMenu, type MenuEntry, type MenuHandle } from '../ui/widgets';
import {
  cardActions,
  copyName,
  exactTime,
  groupBoards,
  isMine,
  matchesSearch,
  MINE_KEY,
  MINE_TITLE,
  relativeTime,
  searchTerms,
  toSortOrder,
  viewOnly,
  type BoardGroup,
  type CardAction,
  type CardHooks,
  type HomeBoard,
  type SortOrder,
} from './boardlist';
import { freeName } from './localboards';
import { hashFor } from './route';
import { drawThumbnail, THUMB_H, THUMB_W, type ThumbnailData } from './thumbnail';

export type { HomeBoard, HomePerson } from './boardlist';

/** Where a new board can be made: the user's own boards (id null) or an organization. */
export interface HomeDestination {
  readonly id: string | null;
  readonly name: string;
}

/** Something to tell the user above the list, with what they can do about it (an invitation: Accept, Decline). */
export interface HomeNotice {
  readonly id: string;
  readonly text: string;
  /** After `run` settles (or fails) the notices and the boards are read again. */
  readonly actions: readonly {
    readonly label: string;
    run(): void | Promise<void>;
    /** Asked before `run`. */
    readonly confirm?: { readonly title: string; readonly message: string; readonly confirmLabel: string };
    /** How a failure of `run` is said; default the backend's errorText. */
    errorText?(err: unknown): string;
  }[];
}

export interface HomeBackend {
  /** In any order: the page sorts. */
  list(): Promise<HomeBoard[]>;
  thumbnail(id: string): Promise<ThumbnailData>;
  /** Resolves with the new board's id. `where` is an id from destinations(); null or absent = the user's own boards. */
  create(name: string, where?: string | null): Promise<string>;
  rename(id: string, name: string): Promise<void>;
  /** 'open': a tab has the board open, nothing was deleted. 'kept': it was not deleted. */
  remove(id: string): Promise<'deleted' | 'open' | 'kept'>;
  importBoard(name: string, doc: DocumentData, assets: readonly Asset[]): Promise<string>;
  /** Called with every failure; true when it was dealt with (the page is reloading). */
  failed(error: unknown): boolean;
  errorText(error: unknown): string;

  // Optional: what is absent is not offered.
  /** True when the failure means the boards could not be reached (no network, the server is down). */
  offline?(error: unknown): boolean;
  /** Open the sharing settings of a board the user may manage; resolve when they are closed (the list is read again). */
  share?(id: string): void | Promise<void>;
  /** Give up the user's own access to a board somebody shared with them. */
  leave?(id: string): Promise<void>;
  /** Copy a board into the user's own boards; resolves with the copy's id. */
  duplicate?(id: string, name: string): Promise<string>;
  /** Where a new board can go. With two or more, "New board" asks; otherwise it is one click. */
  destinations?(): Promise<HomeDestination[]>;
  /** Shown as banners above the list. */
  notices?(): Promise<HomeNotice[]>;
}

export interface HomeOptions {
  /** null: this browser has no storage for boards. */
  readonly backend: HomeBackend | null;
  /** One line under the app's name, saying where the boards are. */
  readonly where: string;
  /** What goes at the right of the header (sign in, the account). */
  readonly buttons?: readonly HTMLElement[];
  readonly toast: (message: string, kind?: 'info' | 'error') => void;
  readonly confirm: (opts: { title: string; message: string; confirmLabel: string; danger?: boolean }) => Promise<boolean>;
  readonly open: (id: string) => void;
}

/** A board name from the name of an imported file. */
export function importName(fileName: string): string {
  const base = fileName.toLowerCase().endsWith(FILE_EXTENSION) ? fileName.slice(0, -FILE_EXTENSION.length) : fileName;
  return base.trim().slice(0, BOARD_NAME_MAX) || 'Imported board';
}

const SORT_KEY = 'quickwb.home.sort';
const SKELETONS = 8;
/** Thumbnails are drawn for cards within this distance of the visible part of the page. */
const THUMB_MARGIN = '320px 0px';
const TIME_TICK_MS = 30_000;
/** The first list waits this long for the notices, so that they do not push the boards down a moment after these appear. */
const NOTICE_HOLD_MS = 300;
/** The page's menus (styled in home.css: rows a finger can hit). */
export const HOME_MENU_CLASS = 'qwb-home-menu';

const ACTION_ENTRY: Record<CardAction, { readonly label: string; readonly icon: IconName; readonly danger?: boolean }> = {
  open: { label: 'Open', icon: 'open' },
  rename: { label: 'Rename…', icon: 'pencil' },
  share: { label: 'Share…', icon: 'people' },
  duplicate: { label: 'Duplicate', icon: 'duplicate' },
  leave: { label: 'Leave…', icon: 'signout' },
  delete: { label: 'Delete…', icon: 'trash', danger: true },
};

function readSort(): SortOrder {
  try {
    return toSortOrder(localStorage.getItem(SORT_KEY));
  } catch {
    return 'recent';
  }
}

function writeSort(order: SortOrder): void {
  try {
    localStorage.setItem(SORT_KEY, order);
  } catch {
    // Only a convenience.
  }
}

const SVG_NS = 'http://www.w3.org/2000/svg';

/** The app's mark, as on its browser tab: a sheet with one pen stroke. */
function logo(): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 32 32');
  svg.setAttribute('width', '28');
  svg.setAttribute('height', '28');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('focusable', 'false');
  svg.classList.add('qwb-home-logo');
  const sheet = document.createElementNS(SVG_NS, 'rect');
  for (const [k, v] of Object.entries({ width: '32', height: '32', rx: '8' })) sheet.setAttribute(k, v);
  const stroke = document.createElementNS(SVG_NS, 'path');
  stroke.setAttribute('d', 'M8 21c4-9 7-9 8-4s4 5 8-6');
  svg.append(sheet, stroke);
  return svg;
}

/** One card: made once per board, then only updated. */
interface CardView {
  board: HomeBoard;
  /** What `board` looked like when the card was last filled. */
  print: string;
  readonly item: HTMLLIElement;
  readonly link: HTMLAnchorElement;
  readonly preview: HTMLElement;
  readonly note: HTMLElement;
  readonly name: HTMLElement;
  readonly meta: HTMLElement;
  readonly time: HTMLTimeElement;
  readonly badge: HTMLElement;
  readonly more: HTMLButtonElement;
  canvas: HTMLCanvasElement | null;
  /** `updatedAt` of the board when its thumbnail was drawn; null = not drawn yet. */
  drawn: number | null;
}

interface GroupView {
  readonly el: HTMLElement;
  readonly title: HTMLElement;
  readonly count: HTMLElement;
  /** " boards" after the number, for people who cannot see that it is a count. */
  readonly unit: HTMLElement;
  readonly grid: HTMLUListElement;
  group: BoardGroup;
}

export function mountHome(root: HTMLElement, opts: HomeOptions): void {
  const { backend, toast } = opts;
  const hooks: CardHooks = { share: !!backend?.share, duplicate: !!backend?.duplicate, leave: !!backend?.leave };

  let boards: HomeBoard[] = [];
  let order = readSort();
  let terms: string[] = [];
  let busy = false;
  /** The list has arrived at least once. */
  let loaded = false;
  /** The list as last shown, to leave the cards (and the focus) alone when nothing changed. */
  let shown = '';
  let places: Promise<HomeDestination[]> = Promise.resolve([]);
  let menu: MenuHandle | null = null;
  const cards = new Map<string, CardView>();
  const sections = new Map<string, GroupView>();

  // ---------------------------------------------------------------- frame

  /** Says what happened to people who cannot see it; the visible states are panels in the list. */
  const status = h('p', { class: 'qwb-home-status qwb-home-sr', role: 'status' });
  const say = (text: string): void => {
    if (status.textContent !== text) status.textContent = text;
  };
  const list = h('div', { class: 'qwb-home-list' });
  const notices = h('ul', { class: 'qwb-home-notices', 'aria-label': 'Notices', hidden: true });
  /** The boards on show may be out of date (the last refresh failed). */
  const stale = h('div', { class: 'qwb-home-notice qwb-home-stale', role: 'status', hidden: true });

  const search = h('input', {
    type: 'search',
    class: 'qwb-home-search-input',
    placeholder: 'Search boards',
    'aria-label': 'Search boards',
    'aria-keyshortcuts': '/',
    autocomplete: 'off',
    autocapitalize: 'off',
    spellcheck: 'false',
    enterkeyhint: 'search',
    disabled: !backend,
  });
  const clearSearch = h('button', { type: 'button', class: 'qwb-home-search-clear', 'aria-label': 'Clear search', hidden: true }, icon('close', 16));
  const searchBox = h(
    'div',
    { class: `qwb-home-search${backend ? '' : ' disabled'}`, role: 'search' },
    icon('search', 18),
    search,
    h('kbd', { class: 'qwb-home-search-key', 'aria-hidden': 'true', text: '/' }),
    clearSearch,
  );

  const sort = h(
    'select',
    { class: 'qwb-home-sort-select', 'aria-label': 'Sort boards by', disabled: !backend },
    h('option', { value: 'recent', text: 'Last edited' }),
    h('option', { value: 'name', text: 'Name' }),
  );
  sort.value = order;
  const sortBox = h('div', { class: `qwb-home-sort${backend ? '' : ' disabled'}` }, icon('sort', 18), sort, icon('chevron-down', 16));

  const newButton = h(
    'button',
    { type: 'button', class: 'btn primary qwb-home-new', disabled: !backend },
    icon('plus', 18),
    h('span', { text: 'New board' }),
  );
  const importButton = h(
    'button',
    { type: 'button', class: 'btn qwb-home-import', disabled: !backend, onclick: () => void pickImport() },
    icon('open', 18),
    h('span', { class: 'qwb-home-import-text', text: 'Import…' }),
  );
  importButton.title = `Add a ${FILE_EXTENSION} file as a new board`;

  // ---------------------------------------------------------------- work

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
  const unreachable = (err: unknown): boolean => backend?.offline?.(err) === true;

  // ---------------------------------------------------------------- thumbnails

  /** Cards near the visible part of the page that still need their drawing, oldest request first. */
  const wanted = new Set<CardView>();
  const byPreview = new WeakMap<Element, CardView>();
  let drawing = false;
  const settle = (view: CardView, state: 'ready' | 'empty' | 'error', stamp: number): void => {
    view.drawn = stamp;
    view.preview.dataset.state = state;
    view.note.textContent = state === 'empty' ? 'Empty board' : state === 'error' ? 'No preview' : '';
    nearby?.unobserve(view.preview);
  };
  /** One thumbnail at a time: each holds a board's decoded images while it is drawn. */
  const pump = async (): Promise<void> => {
    if (drawing || !backend) return;
    drawing = true;
    try {
      for (;;) {
        const view = wanted.values().next().value;
        if (!view) break;
        wanted.delete(view);
        const stamp = view.board.updatedAt;
        if (!view.item.isConnected || view.drawn === stamp) continue;
        try {
          const data = await backend.thumbnail(view.board.id);
          // Drawn aside and swapped in: the old picture stays until the new one is whole.
          const canvas = h('canvas', { class: 'qwb-home-thumb', width: String(THUMB_W), height: String(THUMB_H), 'aria-hidden': 'true' });
          await drawThumbnail(canvas, data);
          canvas.dataset.state = 'ready';
          if (!view.canvas) {
            canvas.classList.add('fresh');
            canvas.addEventListener('animationend', () => canvas.classList.remove('fresh'), { once: true });
          }
          view.canvas?.remove();
          view.canvas = canvas;
          view.preview.prepend(canvas);
          settle(view, data.doc.elements.length === 0 ? 'empty' : 'ready', stamp);
        } catch (err) {
          console.warn('Could not draw a thumbnail', err);
          // A picture that is there stays, out of date as it may be.
          if (view.canvas) {
            view.drawn = stamp;
            nearby?.unobserve(view.preview);
          } else settle(view, 'error', stamp);
          if (backend.failed(err)) return;
        }
      }
    } finally {
      drawing = false;
    }
  };

  const page = h('main', { class: 'qwb-home qwb-home-page', 'aria-labelledby': 'qwb-home-title' });
  const nearby =
    typeof IntersectionObserver === 'undefined'
      ? null
      : new IntersectionObserver(
          (entries) => {
            for (const entry of entries) {
              const view = byPreview.get(entry.target);
              if (!view) continue;
              if (entry.isIntersecting) wanted.add(view);
              else wanted.delete(view);
            }
            void pump();
          },
          { root: page, rootMargin: THUMB_MARGIN },
        );
  /** Ask for the drawing of a card (again, when its board changed). */
  const wantThumb = (view: CardView): void => {
    if (view.drawn === view.board.updatedAt) return;
    if (nearby) {
      // Observing anew reports where the card is now.
      nearby.unobserve(view.preview);
      nearby.observe(view.preview);
    } else {
      wanted.add(view);
      void pump();
    }
  };

  // ---------------------------------------------------------------- cards

  const visibleLinks = (): HTMLAnchorElement[] =>
    Array.from(list.querySelectorAll<HTMLAnchorElement>('.qwb-home-open')).filter((link) => link.offsetParent !== null);

  /** Arrow keys on a card: the next and previous one, and the nearest one in the row below or above. */
  const step = (from: HTMLAnchorElement, key: string): boolean => {
    const links = visibleLinks();
    const at = links.indexOf(from);
    if (at < 0) return false;
    let to: HTMLAnchorElement | undefined;
    if (key === 'ArrowRight') to = links[at + 1];
    else if (key === 'ArrowLeft') to = links[at - 1];
    else if (key === 'Home') to = links[0];
    else if (key === 'End') to = links[links.length - 1];
    else if (key === 'ArrowDown' || key === 'ArrowUp') {
      const down = key === 'ArrowDown';
      const here = from.getBoundingClientRect();
      const middle = here.left + here.width / 2;
      let best = Infinity;
      for (const link of down ? links.slice(at + 1) : links.slice(0, at).reverse()) {
        const r = link.getBoundingClientRect();
        const rows = down ? r.top - here.top : here.top - r.top;
        if (rows < 4) continue; // the same row
        // The nearest row first, then the card closest sideways.
        const score = rows * 10_000 + Math.abs(r.left + r.width / 2 - middle);
        if (score < best) {
          best = score;
          to = link;
        }
      }
    } else return false;
    if (to && to !== from) to.focus();
    return true;
  };

  const fill = (view: CardView, board: HomeBoard): void => {
    view.board = board;
    view.print = JSON.stringify(board);
    view.name.textContent = board.name;
    view.name.title = board.name;
    view.time.textContent = relativeTime(board.updatedAt, Date.now());
    const exact = exactTime(board.updatedAt);
    if (exact) {
      view.time.dateTime = new Date(board.updatedAt).toISOString();
      view.time.title = `Last edited ${exact}`;
    } else {
      view.time.removeAttribute('datetime');
      view.time.removeAttribute('title');
    }
    let who: HTMLElement | null = null;
    if (board.owner && !isMine(board)) {
      const person = board.owner;
      // The name is right beside it.
      const face = avatar(person, { size: 18, url: person.avatarUrl, decorative: true });
      who = h(
        'span',
        { class: 'qwb-home-owner', title: `${displayNameOf(person)} owns this board` },
        face,
        h('span', { class: 'qwb-home-sr', text: 'Owned by ' }),
        h('span', { class: 'qwb-home-owner-name', text: displayNameOf(person) }),
      );
    } else if (board.shared) {
      who = h('span', { class: 'qwb-home-shared', title: 'Other people can open this board' }, icon('people', 14), h('span', { text: 'Shared' }));
    }
    view.meta.replaceChildren(view.time, ...(who ? [who] : []));
    view.badge.hidden = !viewOnly(board);
    view.more.setAttribute('aria-label', `More actions for ${board.name}`);
  };

  const makeCard = (board: HomeBoard): CardView => {
    const note = h('span', { class: 'qwb-home-preview-note', 'aria-hidden': 'true' });
    const preview = h('span', { class: 'qwb-home-preview', dataset: { state: 'loading' } }, note);
    const name = h('span', { class: 'qwb-home-name' });
    const time = h('time', { class: 'qwb-home-time' });
    const meta = h('span', { class: 'qwb-home-meta' });
    const badge = h('span', { class: 'qwb-home-badge', hidden: true }, icon('eye', 14), h('span', { text: 'View only' }));
    const link = h(
      'a',
      { class: 'qwb-home-open', href: hashFor({ view: 'board', id: board.id }) },
      preview,
      h('span', { class: 'qwb-home-body' }, name, meta),
      badge,
    );
    const more = h(
      'button',
      { type: 'button', class: 'icon-btn qwb-home-more', 'aria-haspopup': 'menu', 'aria-expanded': 'false' },
      icon('more', 20),
    );
    const item = h('li', { class: 'qwb-home-card', dataset: { boardId: board.id } }, link, more);
    const view: CardView = { board, print: '', item, link, preview, note, name, meta, time, badge, more, canvas: null, drawn: null };
    byPreview.set(preview, view);
    link.addEventListener('keydown', (e) => {
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      const allowed = cardActions(view.board, hooks);
      if (e.key === 'F2') {
        if (allowed.includes('rename')) rename(view.board);
      } else if (e.key === 'Delete' || e.key === 'Backspace') {
        if (allowed.includes('delete')) remove(view.board);
      } else if (!step(link, e.key)) return;
      e.preventDefault();
    });
    more.addEventListener('click', () => openCardMenu(view));
    fill(view, board);
    return view;
  };

  const act = (action: CardAction, board: HomeBoard): void => {
    if (action === 'open') opts.open(board.id);
    else if (action === 'rename') rename(board);
    else if (action === 'share') share(board);
    else if (action === 'duplicate') duplicate(board);
    else if (action === 'leave') leave(board);
    else remove(board);
  };

  const openCardMenu = (view: CardView): void => {
    if (menu) {
      const mine = view.more.getAttribute('aria-expanded') === 'true';
      menu.close(false);
      if (mine) return;
    }
    const board = view.board;
    const keys: Partial<Record<CardAction, string>> = { rename: 'F2', delete: isMac() ? '⌫' : 'Del' };
    const entries: MenuEntry[] = [];
    for (const action of cardActions(board, hooks)) {
      const entry = ACTION_ENTRY[action];
      if ((action === 'leave' || action === 'delete') && entries.length > 0) entries.push('separator');
      entries.push({ label: entry.label, icon: entry.icon, danger: entry.danger, keys: keys[action], onSelect: () => act(action, board) });
    }
    const r = view.more.getBoundingClientRect();
    view.more.setAttribute('aria-expanded', 'true');
    view.item.classList.add('menu-open');
    menu = openMenu({
      root,
      className: HOME_MENU_CLASS,
      label: `Actions for ${board.name}`,
      entries,
      // Under the button, its right edge on the button's.
      x: r.right - 236,
      y: r.bottom + 4,
      ignoreOutside: [view.more],
      returnFocus: view.more,
      focusFirst: true,
      onClose: () => {
        menu = null;
        view.more.setAttribute('aria-expanded', 'false');
        view.item.classList.remove('menu-open');
      },
    });
  };

  const focusCard = (id: string): boolean => {
    const view = cards.get(id);
    if (!view || view.link.offsetParent === null) return false;
    view.link.focus();
    return true;
  };

  /** A card shows that something is being done with its board. */
  const working = async <T>(board: HomeBoard, what: string, work: () => Promise<T>): Promise<T> => {
    const item = cards.get(board.id)?.item;
    item?.setAttribute('aria-busy', 'true');
    say(what);
    try {
      return await work();
    } finally {
      item?.removeAttribute('aria-busy');
    }
  };

  // ---------------------------------------------------------------- actions

  /** The button shows that its board is being made (or that where it can go is still being read). */
  const making = (on: boolean): void => {
    if (on) newButton.setAttribute('aria-busy', 'true');
    else newButton.removeAttribute('aria-busy');
  };
  const create = (where: string | null): void =>
    run(async () => {
      if (!backend) return;
      making(true);
      try {
        const id = await backend.create(freeName(boards.map((b) => b.name)), where);
        opts.open(id);
      } finally {
        making(false);
      }
    });

  let asking = false;
  newButton.addEventListener('click', () => {
    if (menu) return menu.close(false);
    if (asking || busy) return;
    asking = true;
    making(true);
    void places.then((found) => {
      asking = false;
      making(false);
      if (found.length < 2) return create(found[0]?.id ?? null);
      const r = newButton.getBoundingClientRect();
      newButton.setAttribute('aria-expanded', 'true');
      menu = openMenu({
        root,
        className: HOME_MENU_CLASS,
        label: 'Where to make the new board',
        entries: [
          { text: 'New board in', kind: 'heading' },
          ...found.map((place): MenuEntry => ({ label: place.name, icon: place.id === null ? 'user' : 'building', onSelect: () => create(place.id) })),
        ],
        x: r.right - 236,
        y: r.bottom + 6,
        ignoreOutside: [newButton],
        returnFocus: newButton,
        focusFirst: true,
        onClose: () => {
          menu = null;
          newButton.setAttribute('aria-expanded', 'false');
        },
      });
    });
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

  const rename = (board: HomeBoard): void => {
    if (busy || !backend || document.querySelector('.qwb-rename-dialog')) return;
    const input = h('input', {
      type: 'text',
      class: 'qwb-input',
      name: 'quickwb-board-name',
      'aria-label': 'Board name',
      maxlength: String(BOARD_NAME_MAX),
      autocomplete: 'off',
      spellcheck: 'false',
    });
    input.value = board.name;
    const error = h('p', { class: 'qwb-error', role: 'alert', hidden: true });
    const save = h('button', { type: 'submit', class: 'btn primary', text: 'Rename' });
    let saving = false;
    const close = (): void => {
      modal.close();
      // Back to where it was asked for (the card, or its menu button), wherever the card is now.
      if (cards.get(board.id)?.item.contains(document.activeElement)) return;
      if (!focusCard(board.id)) newButton.focus();
    };
    const form = h(
      'form',
      { class: 'qwb-form', novalidate: true },
      h('label', { class: 'qwb-label', text: 'Board name' }, input),
      error,
      h('div', { class: 'dialog-actions' }, h('button', { type: 'button', class: 'btn', text: 'Cancel', onclick: () => close() }), save),
    );
    form.addEventListener('submit', (e) => {
      e.preventDefault();
      const name = input.value.trim();
      if (saving) return;
      if (!name || name === board.name) return close();
      saving = true;
      save.disabled = true;
      void backend
        .rename(board.id, name)
        .then(() => refresh())
        .then(close, (err: unknown) => {
          saving = false;
          save.disabled = false;
          if (backend.failed(err)) return;
          error.textContent = backend.errorText(err) || 'Could not rename the board.';
          error.hidden = false;
        });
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

  const share = (board: HomeBoard): void =>
    run(async () => {
      await backend?.share?.(board.id);
      await refresh();
    });

  const duplicate = (board: HomeBoard): void =>
    run(async () => {
      if (!backend?.duplicate) return;
      const name = copyName(board.name, boards.map((b) => b.name));
      const id = await working(board, `Duplicating ${board.name}`, () => backend.duplicate!(board.id, name));
      await refresh();
      toast(`Duplicated as “${name}”`);
      focusCard(id);
    });

  /** The focus goes to the card that takes the place of one that went away. */
  const afterGone = async (board: HomeBoard): Promise<void> => {
    const links = visibleLinks();
    const at = links.indexOf(cards.get(board.id)?.link as HTMLAnchorElement);
    const neighbour = links[at + 1] ?? links[at - 1];
    await refresh();
    if (neighbour?.isConnected) neighbour.focus();
    else newButton.focus();
  };

  const leave = (board: HomeBoard): void =>
    run(async () => {
      if (!backend?.leave) return;
      const owner = board.owner ? displayNameOf(board.owner) : 'Its owner';
      const sure = await opts.confirm({
        title: 'Leave this board?',
        message: `“${board.name}” goes from your boards and you can no longer open it. ${owner} can invite you again.`,
        confirmLabel: 'Leave board',
        danger: true,
      });
      if (!sure) return;
      await working(board, `Leaving ${board.name}`, () => backend.leave!(board.id));
      await afterGone(board);
    });

  const remove = (board: HomeBoard): void =>
    run(async () => {
      if (!backend) return;
      const whose = board.owner && !isMine(board) ? `${displayNameOf(board.owner)}’s board ` : '';
      const everyone = board.shared ? ' for everyone who can open it' : '';
      const sure = await opts.confirm({
        title: 'Delete this board?',
        message: `${whose}“${board.name}” and its files are removed for good${everyone}. This cannot be undone.`,
        confirmLabel: 'Delete board',
        danger: true,
      });
      if (!sure) return;
      const result = await working(board, `Deleting ${board.name}`, () => backend.remove(board.id));
      if (result === 'kept') return;
      if (result === 'open') {
        toast(`“${board.name}” is open in another tab. Close it there first.`, 'error');
        return;
      }
      await afterGone(board);
    });

  // ---------------------------------------------------------------- list

  const panel = (o: { kind: string; icon: IconName; title: string; text?: string | Node; actions?: readonly HTMLElement[] }): HTMLElement =>
    h(
      'div',
      { class: `qwb-home-panel ${o.kind}` },
      h('span', { class: 'qwb-home-panel-icon', 'aria-hidden': 'true' }, icon(o.icon, 22)),
      h('p', { class: 'qwb-home-panel-title', text: o.title }),
      o.text === undefined ? null : h('p', { class: 'qwb-home-panel-text' }, o.text),
      o.actions && o.actions.length > 0 ? h('div', { class: 'qwb-home-panel-actions' }, ...o.actions) : null,
    );
  const button = (label: string, onClick: () => void, name?: IconName): HTMLButtonElement =>
    h('button', { type: 'button', class: 'btn', onclick: onClick }, name ? icon(name, 18) : null, h('span', { text: label }));

  /** "No boards yet": the whole page's when there is nothing at all, a line in the group when other groups have boards. */
  const empty = h('div', { class: 'qwb-home-empty', hidden: true });
  /** "Nothing matches the search." */
  const nothing = h('div', { class: 'qwb-home-nothing', hidden: true });

  const makeSection = (group: BoardGroup): GroupView => {
    const id = `qwb-home-group-${sections.size}`;
    const title = h('span', { class: 'qwb-home-group-name' });
    // In the heading, so that it is read with it: "Shared with me 3 boards".
    const count = h('span', { class: 'qwb-home-group-count' });
    const unit = h('span', { class: 'qwb-home-sr' });
    const grid = h('ul', { class: 'qwb-home-grid' });
    const el = h(
      'section',
      { class: 'qwb-home-group', 'aria-labelledby': id, dataset: { group: group.key } },
      h('h2', { class: 'qwb-home-group-title', id }, title, count, unit),
      grid,
    );
    return { el, title, count, unit, grid, group };
  };

  /** Put `nodes` into `parent` in that order, touching nothing when they already are. */
  const place = (parent: Element, nodes: readonly Element[]): void => {
    if (parent.children.length === nodes.length && nodes.every((node, i) => parent.children[i] === node)) return;
    parent.replaceChildren(...nodes);
  };

  /** Hide what the search does not match; say how much is left. */
  const applySearch = (): void => {
    let total = 0;
    let others = 0;
    for (const view of sections.values()) {
      if (!view.el.isConnected) continue;
      let hits = 0;
      for (const board of view.group.boards) {
        const hit = matchesSearch(board, terms);
        const item = cards.get(board.id)?.item;
        if (item && item.hidden === hit) item.hidden = !hit;
        if (hit) hits++;
      }
      total += hits;
      if (view.group.key !== MINE_KEY) others += view.group.boards.length;
      const counted = hits > 0 ? String(hits) : '';
      if (view.count.textContent !== counted) {
        view.count.textContent = counted;
        view.unit.textContent = hits === 0 ? '' : hits === 1 ? ' board' : ' boards';
      }
      // The user's own group stays while nothing is searched for: that is where a first board is offered.
      view.el.hidden = terms.length > 0 ? hits === 0 : view.group.key !== MINE_KEY && hits === 0;
    }
    const mine = sections.get(MINE_KEY);
    const none = loaded && terms.length === 0 && (mine?.group.boards.length ?? 0) === 0;
    if (none !== !empty.hidden || empty.classList.contains('solo') !== (others === 0)) {
      empty.hidden = !none;
      empty.classList.toggle('solo', others === 0);
      empty.replaceChildren(
        others === 0
          ? panel({
              kind: 'first',
              icon: 'pencil',
              title: 'No boards yet',
              text: `Start with a blank board, or bring in a ${FILE_EXTENSION} file you saved earlier.`,
              actions: [button('New board', () => newButton.click(), 'plus'), button('Import…', () => void pickImport(), 'open')],
            })
          : h(
              'p',
              { class: 'qwb-home-empty-line' },
              h('span', { text: 'None of these boards are yours yet.' }),
              h('button', { type: 'button', class: 'qwb-home-textbtn', text: 'Start a board of your own', onclick: () => newButton.click() }),
            ),
      );
    }
    const missed = loaded && terms.length > 0 && total === 0;
    if (missed) {
      nothing.replaceChildren(
        panel({
          kind: 'missed',
          icon: 'search',
          title: 'No boards match',
          text: `Nothing is named like “${search.value.trim()}”. The search looks at board names.`,
          actions: [button('Clear search', () => setSearch('', true))],
        }),
      );
    }
    nothing.hidden = !missed;
    if (!loaded) return;
    if (terms.length > 0) say(total === 1 ? '1 board matches' : `${total} boards match`);
    else say(boards.length === 1 ? '1 board' : `${boards.length} boards`);
  };

  const render = (): void => {
    const focused = document.activeElement;
    const groups = groupBoards(boards, order);
    const listed = new Set(boards.map((b) => b.id));
    for (const [id, view] of cards) {
      if (listed.has(id)) continue;
      nearby?.unobserve(view.preview);
      wanted.delete(view);
      cards.delete(id);
    }
    for (const board of boards) {
      const view = cards.get(board.id);
      if (!view) cards.set(board.id, makeCard(board));
      else if (view.print !== JSON.stringify(board)) fill(view, board);
    }
    const parts: Element[] = [];
    for (const group of groups) {
      const view = sections.get(group.key) ?? makeSection(group);
      sections.set(group.key, view);
      view.group = group;
      view.el.removeAttribute('aria-busy');
      if (view.title.textContent !== group.title) view.title.textContent = group.title;
      place(view.grid, group.boards.map((b) => (cards.get(b.id) as CardView).item));
      if (group.key === MINE_KEY && empty.parentElement !== view.el) view.el.append(empty);
      parts.push(view.el);
    }
    place(list, [...parts, nothing]);
    applySearch();
    for (const view of cards.values()) wantThumb(view);
    // Moving a card takes the focus off it.
    if (focused instanceof HTMLElement && focused !== document.activeElement && focused.isConnected) focused.focus({ preventScroll: true });
  };

  /** The frame of what is coming, in the place it will take: nothing moves when the boards arrive. */
  const showLoading = (): void => {
    const group: BoardGroup = { key: MINE_KEY, kind: 'mine', title: MINE_TITLE, boards: [] };
    const view = sections.get(MINE_KEY) ?? makeSection(group);
    sections.set(MINE_KEY, view);
    view.title.textContent = MINE_TITLE;
    view.count.textContent = '';
    view.unit.textContent = '';
    view.el.hidden = false;
    view.el.setAttribute('aria-busy', 'true');
    empty.hidden = true;
    view.grid.replaceChildren(
      ...Array.from({ length: SKELETONS }, () =>
        h(
          'li',
          { class: 'qwb-home-card qwb-home-skeleton', 'aria-hidden': 'true' },
          h('span', { class: 'qwb-home-preview' }),
          h('span', { class: 'qwb-home-body' }, h('span', { class: 'qwb-home-bone name' }), h('span', { class: 'qwb-home-bone meta' })),
        ),
      ),
    );
    list.replaceChildren(view.el);
    say('Loading your boards…');
  };

  const showFailed = (err: unknown): void => {
    const retry = button('Try again', () => load());
    const offline = unreachable(err);
    list.replaceChildren(
      panel(
        offline
          ? {
              kind: 'offline',
              icon: 'offline',
              title: 'You are offline',
              text: 'Your boards are kept in your account. They show here again when this device is back online.',
              actions: [retry],
            }
          : { kind: 'failed', icon: 'warning', title: 'Could not load your boards', text: backend?.errorText(err) ?? '', actions: [retry] },
      ),
    );
    say(offline ? 'You are offline. Your boards could not be loaded.' : 'Could not load your boards.');
  };

  const setStale = (err: unknown): void => {
    if (err === null) {
      stale.hidden = true;
      return;
    }
    stale.replaceChildren(
      h('p', {
        class: 'qwb-home-notice-text',
        text: unreachable(err)
          ? 'You are offline. These are your boards as they were when this page last loaded.'
          : 'The list could not be refreshed. These are your boards as they were when this page last loaded.',
      }),
      h('div', { class: 'qwb-home-notice-actions' }, button('Try again', () => reload())),
    );
    stale.hidden = false;
  };

  /** `beside`: what should be on the page before the boards are (the notices of a first load), given a moment to get there. */
  const refresh = async (beside?: Promise<unknown>): Promise<void> => {
    if (!backend) return;
    const next = await backend.list();
    if (beside) await Promise.race([beside.catch(() => undefined), new Promise((done) => setTimeout(done, NOTICE_HOLD_MS))]);
    const print = JSON.stringify(next);
    if (loaded && print === shown) return;
    shown = print;
    boards = next;
    loaded = true;
    if (early) showNotices(early);
    early = null;
    render();
  };

  // ---------------------------------------------------------------- notices

  let noticed = '';
  /** Notices that came before the first list: they go up together with it, so that the page changes once. */
  let early: readonly HomeNotice[] | null = null;
  const showNotices = (found: readonly HomeNotice[]): void => {
    const print = JSON.stringify(found.map((n) => [n.id, n.text, n.actions.map((a) => a.label)]));
    if (print === noticed) return;
    noticed = print;
    notices.hidden = found.length === 0;
    notices.replaceChildren(
      ...found.map((notice) =>
        h(
          'li',
          { class: 'qwb-home-notice', dataset: { noticeId: notice.id } },
          h('p', { class: 'qwb-home-notice-text', text: notice.text }),
          h(
            'div',
            { class: 'qwb-home-notice-actions' },
            ...notice.actions.map((action) =>
              button(action.label, () =>
                run(async () => {
                  if (action.confirm && !(await opts.confirm({ ...action.confirm, danger: true }))) return;
                  try {
                    await action.run();
                  } catch (err) {
                    if (!backend || backend.failed(err)) return;
                    console.warn(err);
                    toast(action.errorText?.(err) ?? backend.errorText(err), 'error');
                  }
                  // Also after a failure: what failed is usually a notice that no longer applies.
                  await Promise.all([refresh(), extras()]);
                  if (!page.contains(document.activeElement)) (notices.querySelector<HTMLElement>('button') ?? newButton).focus();
                }),
              ),
            ),
          ),
        ),
      ),
    );
  };

  /** What comes beside the boards: notices, and where a new board can go. Neither may keep the list from showing. */
  const extras = async (): Promise<void> => {
    if (!backend) return;
    if (backend.destinations) {
      places = backend.destinations().catch((err: unknown) => {
        console.warn('Could not read where boards can be made', err);
        return [];
      });
      void places.then((found) => {
        if (found.length > 1) newButton.setAttribute('aria-haspopup', 'menu');
        else newButton.removeAttribute('aria-haspopup');
      });
    }
    if (backend.notices) {
      try {
        const found = await backend.notices();
        if (loaded) showNotices(found);
        else early = found;
      } catch (err) {
        console.warn('Could not read the notices', err);
        backend.failed(err);
      }
    }
  };

  /** The first load, and "Try again" after it failed. */
  function load(): void {
    showLoading();
    void refresh(extras()).then(
      () => setStale(null),
      (err: unknown) => {
        if (backend?.failed(err)) return;
        console.warn(err);
        showFailed(err);
      },
    );
  }

  /** Read everything again, keeping what is on show when that fails. */
  function reload(): void {
    if (!loaded) return load();
    void refresh().then(
      () => setStale(null),
      (err: unknown) => {
        if (backend?.failed(err)) return;
        console.warn(err);
        setStale(err);
      },
    );
    void extras();
  }

  // ---------------------------------------------------------------- search and sort

  function setSearch(value: string, focus = false): void {
    if (search.value !== value) search.value = value;
    terms = searchTerms(value);
    clearSearch.hidden = value === '';
    searchBox.classList.toggle('filled', value !== '');
    applySearch();
    if (focus) search.focus();
  }
  search.addEventListener('input', () => setSearch(search.value));
  search.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      if (search.value) setSearch('');
      else search.blur();
    } else if (e.key === 'ArrowDown' || e.key === 'Enter') {
      // On to the results.
      const first = visibleLinks()[0];
      if (!first) return;
      e.preventDefault();
      first.focus();
    }
  });
  clearSearch.addEventListener('click', () => setSearch('', true));
  // The whole box is the field.
  searchBox.addEventListener('pointerdown', (e) => {
    if (e.target === search || clearSearch.contains(e.target as Node) || search.disabled) return;
    e.preventDefault();
    search.focus();
  });

  sort.addEventListener('change', () => {
    order = toSortOrder(sort.value);
    writeSort(order);
    if (loaded) render();
  });

  // ---------------------------------------------------------------- page

  const bar = h('div', { class: 'qwb-home-bar' }, searchBox, sortBox, h('div', { class: 'qwb-home-actions' }, importButton, newButton));
  /** Scrolls out just before the bar sticks: tells when to draw the bar's edge. */
  const barMark = h('div', { class: 'qwb-home-bar-mark', 'aria-hidden': 'true' });
  page.append(
    h(
      'div',
      { class: 'qwb-home-inner' },
      h(
        'header',
        { class: 'qwb-home-head' },
        h(
          'div',
          { class: 'qwb-home-titles' },
          logo(),
          h('h1', { class: 'qwb-home-title', id: 'qwb-home-title', text: 'QuickWB' }),
          h('p', { class: 'qwb-home-where', text: opts.where }),
        ),
        h('div', { class: 'qwb-home-buttons' }, ...(opts.buttons ?? [])),
      ),
      barMark,
      bar,
      notices,
      stale,
      status,
      list,
    ),
  );
  root.prepend(page);
  if (typeof IntersectionObserver !== 'undefined') {
    new IntersectionObserver(([entry]) => bar.classList.toggle('stuck', !entry.isIntersecting), { root: page }).observe(barMark);
  }

  // "/" goes to the search, from anywhere that is not a field or a dialog.
  document.addEventListener('keydown', (e) => {
    if (e.key !== '/' || e.ctrlKey || e.metaKey || e.altKey || search.disabled) return;
    if (isEditableTarget(e.target) || document.querySelector('[aria-modal="true"], [role="menu"]')) return;
    e.preventDefault();
    search.focus();
    search.select();
  });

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

  // "2 hours ago" moves on without a reload.
  const tick = (): void => {
    const now = Date.now();
    for (const view of cards.values()) {
      const text = relativeTime(view.board.updatedAt, now);
      if (view.time.textContent !== text) view.time.textContent = text;
    }
  };
  window.setInterval(tick, TIME_TICK_MS);
  // Coming back to the tab: a board may have changed in another one.
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible') return;
    tick();
    if (!busy && !document.querySelector('[aria-modal="true"]')) reload();
  });
  window.addEventListener('online', () => {
    if (!busy) reload();
  });

  if (!backend) {
    list.replaceChildren(
      panel({
        kind: 'failed',
        icon: 'warning',
        title: 'This browser cannot store boards',
        text: h(
          'span',
          null,
          'It may be in private mode. ',
          h('a', { class: 'qwb-home-link', href: '#board', text: 'Draw on a board without saving' }),
        ),
      }),
    );
    say('This browser cannot store boards.');
    return;
  }
  load();
}
