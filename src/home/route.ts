/**
 * Which view a page shows: the home page with every board, or one board.
 *
 * The URL hash says it (#home, #board, #board/<id>), so reload and the back
 * button work. Without a hash (the site was just opened) the last view is used:
 * sessionStorage (this tab), else localStorage (the tab closed last), else the
 * home page. Switching views always reloads the page, after saving, so that no
 * state of one board survives into another.
 *
 * Only the view, a board id and the theme are stored: no names, no content.
 */
import type { ThemeName } from '../core/types';

export type Route = { readonly view: 'home' } | { readonly view: 'account' } | { readonly view: 'board'; readonly id: string | null };

export const VIEW_KEY = 'quickwb.view';
export const HOME: Route = { view: 'home' };
export const ACCOUNT: Route = { view: 'account' };

const BOARD_ID = /^[A-Za-z0-9_-]{1,200}$/;

export function parseHash(hash: string): Route | null {
  if (hash === '#home') return HOME;
  if (hash === '#account') return ACCOUNT;
  if (hash === '#board') return { view: 'board', id: null };
  const id = hash.startsWith('#board/') ? hash.slice('#board/'.length) : '';
  return BOARD_ID.test(id) ? { view: 'board', id } : null;
}

export function hashFor(route: Route): string {
  if (route.view === 'home') return '#home';
  if (route.view === 'account') return '#account';
  return route.id !== null && BOARD_ID.test(route.id) ? `#board/${route.id}` : '#board';
}

export interface ViewMemory {
  readonly route: Route | null;
  readonly theme: ThemeName | null;
}

/** What rememberView() stored; anything else reads as nothing. */
export function parseMemory(raw: string | null | undefined): ViewMemory {
  try {
    const v = JSON.parse(raw ?? 'null') as { view?: unknown; id?: unknown; theme?: unknown } | null;
    const theme = v?.theme === 'light' || v?.theme === 'dark' ? v.theme : null;
    if (v?.view === 'home') return { route: HOME, theme };
    if (v?.view !== 'board') return { route: null, theme };
    return { route: { view: 'board', id: typeof v.id === 'string' && BOARD_ID.test(v.id) ? v.id : null }, theme };
  } catch {
    return { route: null, theme: null };
  }
}

/**
 * The local board to open: the one the address names (nothing else will do),
 * else the one remembered. With `lost` (a session that ended or a server that
 * does not answer) the address may still name a board of the account: it is then
 * only preferred, and another board is opened when this browser has no such one.
 */
export function localTarget(
  named: Route | null,
  remembered: Route | null,
  lost: boolean,
): { boardId: string | null; remembered: string | null } {
  const namedId = named?.view === 'board' ? named.id : null;
  const rememberedId = remembered?.view === 'board' ? remembered.id : null;
  return lost
    ? { boardId: null, remembered: namedId ?? rememberedId }
    : { boardId: namedId, remembered: rememberedId };
}

export function startRoute(hash: string, session: string | null | undefined, local: string | null | undefined): Route {
  return parseHash(hash) ?? parseMemory(session).route ?? parseMemory(local).route ?? HOME;
}

function read(storage: () => Storage | undefined): string | null {
  try {
    return storage()?.getItem(VIEW_KEY) ?? null;
  } catch {
    return null;
  }
}

/** The stored view of this tab, else of the tab closed last. */
export function recall(): ViewMemory {
  const session = parseMemory(read(() => globalThis.sessionStorage));
  const local = parseMemory(read(() => globalThis.localStorage));
  return { route: session.route ?? local.route, theme: session.theme ?? local.theme };
}

export function currentStartRoute(): Route {
  return startRoute(
    globalThis.location?.hash ?? '',
    read(() => globalThis.sessionStorage),
    read(() => globalThis.localStorage),
  );
}

export function rememberView(route: Route, theme: ThemeName): void {
  // The account page is not a place to come back to by itself: the site then opens on the home page.
  const text = JSON.stringify(route.view === 'board' ? { view: 'board', id: route.id ?? undefined, theme } : { view: 'home', theme });
  for (const storage of [() => globalThis.sessionStorage, () => globalThis.localStorage]) {
    try {
      storage()?.setItem(VIEW_KEY, text);
    } catch {
      // Only a convenience: the next visit starts on the home page.
    }
  }
}

/** Put `route` into the address bar (no navigation, no event). */
export function showRoute(route: Route, how: 'push' | 'replace'): void {
  const hash = hashFor(route);
  if (location.hash === hash) return;
  history[how === 'push' ? 'pushState' : 'replaceState'](null, '', hash);
}

/** Leave for another view: a new history entry and a fresh page. */
export function openRoute(route: Route): void {
  showRoute(route, 'push');
  location.reload();
}

/**
 * The view this page was built for, and what to do when the address moves away
 * from it (a link, the back button). `leave` saves and resolves false to stay.
 */
let mounted: Route | null = null;
let leave: ((next: Route) => Promise<boolean>) | null = null;
let busy = false;

export function setMounted(route: Route, onLeave: ((next: Route) => Promise<boolean>) | null = null): void {
  mounted = route;
  leave = onLeave;
  showRoute(route, 'replace');
}

export function watchRoute(): void {
  const moved = (): void => {
    const next = parseHash(location.hash);
    // Not mounted yet (still loading a board): start over with the new address.
    if (!mounted) {
      if (next) location.reload();
      return;
    }
    if (busy || !next || hashFor(next) === hashFor(mounted)) return;
    if (!leave) return location.reload();
    busy = true;
    const here = mounted;
    void leave(next).then(
      (go) => {
        if (go) {
          showRoute(next, 'replace');
          location.reload();
        } else {
          busy = false;
          showRoute(here, 'push');
        }
      },
      (err: unknown) => {
        console.error('Could not leave the board', err);
        busy = false;
        showRoute(here, 'push');
      },
    );
  };
  window.addEventListener('hashchange', moved);
  window.addEventListener('popstate', moved);
}
