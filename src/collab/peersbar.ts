/**
 * The row of people on a shared board, for the top bar: overlapping pictures
 * of everyone else in the room (ringed in their presence colour), "+N" past
 * the limit, hidden while nobody else is there. Clicking it lists everyone
 * with their role and takes the camera to a person's pointer (or to what they
 * have selected). Comings and goings are announced politely to screen readers.
 *
 * Someone with several tabs open is one person here. The pure pieces
 * (grouping, the stack, labels, announcements) are exported for tests.
 */
import './presence.css';
import type { LivePeer } from '../../server/protocol-live';
import type { App } from '../app';
import { fitRect } from '../core/camera';
import { elementsAABB } from '../core/elements';
import type { Point, WBElement } from '../core/types';
import { avatar } from '../ui/avatar';
import { h } from '../ui/dom';
import { openMenu, type MenuEntry, type MenuHandle } from '../ui/widgets';
import { cursorPoint, peerColor, peerName, type PresencePeer, type PresenceSource } from './presence';

// ------------------------------------------------------------------ pure helpers

/** One person in the room (all their tabs). */
export interface Person {
  /** 'user:<id>' or, for a link guest, 'peer:<peer id>'. */
  readonly key: string;
  readonly name: string;
  /** Their first tab: colour, picture. */
  readonly info: LivePeer;
  /** Every tab of theirs, in the room's order. */
  readonly peers: readonly PresencePeer[];
  readonly canEdit: boolean;
}

export function personKey(info: Pick<LivePeer, 'userId' | 'peer'>): string {
  return info.userId ? `user:${info.userId}` : `peer:${info.peer}`;
}

/** Everyone else in the room, one entry per person, in the order they came; this user's other tabs are left out. */
export function peopleOf(peers: Iterable<PresencePeer>, you: Pick<LivePeer, 'userId' | 'peer'> | null): Person[] {
  const byKey = new Map<string, { info: LivePeer; peers: PresencePeer[]; canEdit: boolean }>();
  const mine = you ? personKey(you) : null;
  for (const p of peers) {
    if (you && p.info.peer === you.peer) continue;
    const key = personKey(p.info);
    if (key === mine) continue;
    const entry = byKey.get(key);
    if (entry) {
      entry.peers.push(p);
      entry.canEdit ||= p.info.canEdit;
    } else byKey.set(key, { info: p.info, peers: [p], canEdit: p.info.canEdit });
  }
  return [...byKey].map(([key, e]) => ({ key, name: peerName(e.info), info: e.info, peers: e.peers, canEdit: e.canEdit }));
}

/** The pictures to show and the count behind "+N" (which takes one of the `max` places). */
export function stackOf<T>(people: readonly T[], max: number): { readonly shown: readonly T[]; readonly more: number } {
  const m = Math.max(1, Math.floor(Number.isFinite(max) ? max : 1));
  if (people.length <= m) return { shown: people, more: 0 };
  const shown = people.slice(0, m - 1);
  return { shown, more: people.length - shown.length };
}

/** "Ana", "Ana and Ben", "Ana, Ben and Cleo", "Ana, Ben, Cleo and 4 others". */
export function listNames(names: readonly string[], limit = 3): string {
  if (names.length === 0) return '';
  if (names.length === 1) return names[0];
  if (names.length <= limit) return `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
  const rest = names.length - limit;
  return `${names.slice(0, limit).join(', ')} and ${rest} ${rest === 1 ? 'other' : 'others'}`;
}

/** The accessible name of the bar. */
export function barLabel(people: readonly Pick<Person, 'name'>[]): string {
  return `People on this board: ${listNames(people.map((p) => p.name))}`;
}

export function roleLabel(canEdit: boolean): 'Editor' | 'Viewer' {
  return canEdit ? 'Editor' : 'Viewer';
}

/** What to announce when the room changed from `before` to `after` (key -> name), or ''. */
export function changeNotice(before: ReadonlyMap<string, string>, after: ReadonlyMap<string, string>): string {
  const joined = [...after].filter(([k]) => !before.has(k)).map(([, n]) => n);
  const left = [...before].filter(([k]) => !after.has(k)).map(([, n]) => n);
  const part = (names: string[], verb: string): string =>
    names.length === 0 ? '' : names.length <= 3 ? `${listNames(names)} ${verb}.` : `${names.length} people ${verb}.`;
  return [part(joined, 'joined'), part(left, 'left')].filter(Boolean).join(' ');
}

/** Where "go to" takes the camera for a person: their newest pointer, else null. */
export function cursorOf(person: Pick<Person, 'peers'>): Point | null {
  for (const p of person.peers) {
    const c = cursorPoint(p.cursor);
    if (c) return c;
  }
  return null;
}

/** Everything a person has selected (over their tabs), without repeats. */
export function selectionOf(person: Pick<Person, 'peers'>): string[] {
  const out = new Set<string>();
  for (const p of person.peers) for (const id of p.selection) out.add(id);
  return [...out];
}

// ------------------------------------------------------------------ the bar

export interface PeersBarOptions {
  /** Pictures before "+N" (default 4; at most 2 on phones). */
  readonly max?: number;
  /** The board: "Go to their cursor" moves its camera. Without it, the list only shows people. */
  readonly app?: { readonly store: Pick<App['store'], 'camera' | 'viewport' | 'setCamera' | 'getElement'> };
  /** A person's picture (api.avatarUrl); absent = initials only. */
  readonly avatarUrl?: (peer: LivePeer) => string | null;
  /** Where the list opens (default #ui, else body). */
  readonly menuRoot?: HTMLElement;
  /** Override prefers-reduced-motion for the camera move. */
  readonly reducedMotion?: boolean;
}

const PHONE = '(max-width: 639.98px)';
const GLIDE_MS = 260;

/** The row of people on the board, for the top bar. */
export function createPeersBar(sync: PresenceSource, options: PeersBarOptions = {}): { readonly element: HTMLElement; dispose(): void } {
  const stack = h('span', { class: 'qwb-peers-stack' });
  const button = h('button', {
    type: 'button',
    class: 'qwb-peers-btn',
    'aria-haspopup': 'menu',
    'aria-expanded': 'false',
    dataset: { tipPos: 'bottom' },
  }, stack);
  const live = h('span', { class: 'qwb-peers-sr', role: 'status', 'aria-live': 'polite' });
  const element = h('div', { class: 'qwb-peers', hidden: true }, button, live);

  const phone = typeof matchMedia === 'function' ? matchMedia(PHONE) : null;
  const motion = typeof matchMedia === 'function' ? matchMedia('(prefers-reduced-motion: reduce)') : null;
  let people: Person[] = [];
  let menu: MenuHandle | null = null;
  let known: Map<string, string> | null = null;
  let noticeTimer: ReturnType<typeof setTimeout> | null = null;
  let noticeFrom: Map<string, string> | null = null;
  let glide = 0;
  let disposed = false;

  const maxShown = (): number => {
    const max = options.max ?? 4;
    return phone?.matches ? Math.min(max, 2) : max;
  };

  const pictureOf = (p: Person, size: number, decorative: boolean): HTMLElement => {
    const info = p.info;
    const url = info.userId && info.avatar > 0 ? (options.avatarUrl?.(info) ?? null) : null;
    const el = avatar(
      { id: info.userId || info.peer, username: p.name, displayName: p.name, avatar: info.userId ? info.avatar : 0 },
      { size, url, ring: peerColor(info), decorative },
    );
    // The shared tooltip instead of the native one.
    el.removeAttribute('title');
    return el;
  };

  const render = (): void => {
    people = peopleOf(sync.peers.values(), sync.you);
    element.hidden = people.length === 0;
    if (people.length === 0) {
      menu?.close(false);
      stack.replaceChildren();
      return;
    }
    const { shown, more } = stackOf(people, maxShown());
    const nodes: HTMLElement[] = shown.map((p) => {
      const el = pictureOf(p, 26, false);
      el.dataset.tip = p.canEdit ? p.name : `${p.name} (viewer)`;
      el.dataset.tipPos = 'bottom';
      el.dataset.person = p.key;
      return el;
    });
    if (more > 0) {
      const rest = people.slice(shown.length).map((p) => p.name);
      nodes.push(
        h('span', {
          class: 'qwb-peers-more',
          role: 'img',
          'aria-label': `${more} more`,
          text: `+${more}`,
          dataset: { tip: listNames(rest, 5), tipPos: 'bottom' },
        }),
      );
    }
    stack.replaceChildren(...nodes);
    button.setAttribute('aria-label', barLabel(people));
  };

  const announce = (): void => {
    const now = new Map(people.map((p) => [p.key, p.name] as const));
    if (known === null) {
      known = now;
      return;
    }
    // Several changes close together make one sentence.
    noticeFrom ??= known;
    known = now;
    if (noticeTimer !== null) return;
    noticeTimer = setTimeout(() => {
      noticeTimer = null;
      const from = noticeFrom;
      noticeFrom = null;
      if (!from || disposed || !known) return;
      const text = changeNotice(from, known);
      if (text) live.textContent = text;
    }, 1000);
  };

  // ---------------------------------------------------------------- go to

  const reduced = (): boolean => options.reducedMotion ?? motion?.matches ?? false;

  const moveCamera = (target: { x: number; y: number; z: number }): void => {
    const store = options.app?.store;
    if (!store) return;
    cancelAnimationFrame(glide);
    glide = 0;
    if (reduced()) {
      store.setCamera(target);
      return;
    }
    const from = store.camera;
    const start = performance.now();
    // Zoom glides in log space so it feels even.
    const lz0 = Math.log(from.z);
    const lz1 = Math.log(target.z);
    const step = (): void => {
      if (disposed) return;
      const k = Math.min(1, (performance.now() - start) / GLIDE_MS);
      const e = 1 - (1 - k) ** 3;
      const z = Math.exp(lz0 + (lz1 - lz0) * e);
      // The view centre glides; the corner follows from it at the current zoom.
      const vp = store.viewport;
      const c0 = { x: from.x + vp.w / (2 * from.z), y: from.y + vp.h / (2 * from.z) };
      const c1 = { x: target.x + vp.w / (2 * target.z), y: target.y + vp.h / (2 * target.z) };
      const cx = c0.x + (c1.x - c0.x) * e;
      const cy = c0.y + (c1.y - c0.y) * e;
      store.setCamera({ x: cx - vp.w / (2 * z), y: cy - vp.h / (2 * z), z });
      glide = k < 1 ? requestAnimationFrame(step) : 0;
    };
    glide = requestAnimationFrame(step);
  };

  const goToPoint = (p: Point): void => {
    const store = options.app?.store;
    if (!store) return;
    const cam = store.camera;
    const vp = store.viewport;
    moveCamera({ x: p.x - vp.w / (2 * cam.z), y: p.y - vp.h / (2 * cam.z), z: cam.z });
  };

  const selectionBounds = (person: Person) => {
    const store = options.app?.store;
    if (!store) return null;
    const els = selectionOf(person)
      .map((id) => store.getElement(id))
      .filter((el): el is WBElement => el !== undefined);
    return elementsAABB(els);
  };

  const goTo = (key: string): void => {
    // The newest state, not the one the list was built from.
    const person = peopleOf(sync.peers.values(), sync.you).find((p) => p.key === key);
    const store = options.app?.store;
    if (!person || !store) return;
    const c = cursorOf(person);
    if (c) return goToPoint(c);
    const r = selectionBounds(person);
    if (r) moveCamera(fitRect(r, store.viewport, 96, { maxZoom: store.camera.z, fallbackZoom: store.camera.z }));
  };

  // ---------------------------------------------------------------- the list

  const row = (item: HTMLElement, p: Person, hint: string): void => {
    const role = h('span', { class: `qwb-peers-role${p.canEdit ? '' : ' viewer'}`, text: roleLabel(p.canEdit) });
    const text = h(
      'span',
      { class: 'qwb-peers-row-text' },
      h('span', { class: 'qwb-peers-row-name', text: p.name }),
      hint ? h('span', { class: 'qwb-peers-row-hint', text: hint }) : null,
    );
    item.replaceChildren(pictureOf(p, 28, true), text, role);
    item.dataset.person = p.key;
  };

  const openList = (focusKey?: string): void => {
    // Pointers and selections move without a 'peers' event: read them now.
    render();
    if (people.length === 0) return;
    const store = options.app?.store;
    const entries: MenuEntry[] = [{ text: people.length === 1 ? '1 other person here' : `${people.length} other people here`, kind: 'heading' }];
    const rows: { person: Person; hint: string; action: boolean }[] = [];
    for (const p of people) {
      const hasCursor = cursorOf(p) !== null;
      const hasSelection = !hasCursor && selectionBounds(p) !== null;
      const hint = !store ? '' : hasCursor ? 'Go to their cursor' : hasSelection ? 'Go to what they selected' : '';
      rows.push({ person: p, hint, action: hint !== '' });
      entries.push({ label: p.name, onSelect: () => (hint ? goTo(p.key) : undefined) });
    }
    const you = sync.you;
    if (you) {
      entries.push('separator');
      entries.push({ label: 'You', onSelect: () => undefined });
    }
    const r = button.getBoundingClientRect();
    menu = openMenu({
      root: options.menuRoot ?? document.getElementById('ui') ?? document.body,
      entries,
      label: 'People on this board',
      x: r.right - 288,
      y: r.bottom + 6,
      ignoreOutside: [button],
      returnFocus: button,
      className: 'qwb-peers-menu',
      onClose: () => {
        menu = null;
        button.setAttribute('aria-expanded', 'false');
      },
    });
    button.setAttribute('aria-expanded', 'true');
    const items = [...menu.el.querySelectorAll<HTMLButtonElement>('.menu-item')];
    rows.forEach((info, i) => {
      const item = items[i];
      if (!item) return;
      row(item, info.person, info.hint);
      const role = roleLabel(info.person.canEdit).toLowerCase();
      item.setAttribute('aria-label', info.action ? `${info.person.name}, ${role}. ${info.hint}` : `${info.person.name}, ${role}`);
      if (!info.action) item.setAttribute('aria-disabled', 'true');
    });
    const mine = you ? items[rows.length] : undefined;
    if (you && mine) {
      const self: Person = { key: personKey(you), name: peerName(you), info: you, peers: [], canEdit: you.canEdit };
      row(mine, self, '');
      (mine.querySelector('.qwb-peers-row-name') as HTMLElement).textContent = `${self.name} (you)`;
      mine.setAttribute('aria-label', `${self.name} (you), ${roleLabel(you.canEdit).toLowerCase()}`);
      mine.setAttribute('aria-disabled', 'true');
    }
    // Rows with nothing to go to stay readable (focusable) but do nothing, and keep the list open.
    menu.el.addEventListener(
      'click',
      (e) => {
        const item = (e.target as Element | null)?.closest?.('.menu-item');
        if (item?.getAttribute('aria-disabled') === 'true') {
          e.stopPropagation();
          e.preventDefault();
        }
      },
      true,
    );
    const focus = (focusKey && items.find((it) => it.dataset.person === focusKey)) || items[0];
    focus?.focus({ preventScroll: true });
  };

  button.addEventListener('click', () => {
    if (menu) {
      menu.close(false);
      return;
    }
    openList();
  });

  const onPeers = (): void => {
    if (disposed) return;
    render();
    announce();
    // Keep an open list in step, with the focus on the same person.
    if (menu && people.length > 0) {
      const focused = (document.activeElement as HTMLElement | null)?.closest?.<HTMLElement>('.menu-item')?.dataset.person;
      menu.close(false);
      openList(focused);
    }
  };
  const unsubscribe = sync.subscribe((e) => {
    if (e.type === 'peers') onPeers();
  });
  const onPhone = (): void => {
    if (!disposed) render();
  };
  phone?.addEventListener('change', onPhone);

  render();
  announce();

  return {
    element,
    dispose(): void {
      if (disposed) return;
      disposed = true;
      unsubscribe();
      phone?.removeEventListener('change', onPhone);
      if (noticeTimer !== null) clearTimeout(noticeTimer);
      cancelAnimationFrame(glide);
      menu?.close(false);
      element.remove();
    },
  };
}
