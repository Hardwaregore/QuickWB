/**
 * Accounts, as main.ts sees them:
 *  1. detectAccount(): is there a QuickWB server, and is somebody signed in?
 *  2. signed in, showing a board: openAccountBoard() loads it and the settings from the
 *     server into the store (instead of io/persist.ts). Until that worked the
 *     app is not mounted, so nothing can be saved over an unread board.
 *  3. mountAccount(): the account UI for the kind of visit (none without a server).
 *     The home page has its own (home/start.ts).
 */
import './account.css';
import type { App } from '../app';
import type { BoardMeta, SignupMode } from '../../server/protocol';
import { sanitizeStyle } from '../core/serialize';
import type { Store } from '../core/store';
import type { TopBar } from '../home/topbar';
import { osTheme, type PersistenceInit } from '../io/persist';
import { useAccountSettings } from '../solve/settings';
import { h } from '../ui/dom';
import { ApiFailure, createApi, errorText, type Api } from './api';
import { mountGuest } from './guest';
import { takeHandoff } from './handoff';
import { chooseBoard, loadBoard, type LoadedBoard } from './load';
import { clearPointer, firstVisit, readPointer, writePointer } from './pointers';
import { createSettingsWriter } from './settingswriter';
import { mountSignedIn, type AccountSession, type SignedInControls } from './signedin';
import { decideStartup, type Startup } from './startup';

/** A static host answers quickly; a server that hangs must not hold up the board for long. */
const DETECT_TIMEOUT_MS = 4000;

export interface Visit {
  readonly api: Api;
  readonly startup: Startup;
  /** How new accounts are made here (SessionInfo.signup); undefined when the server did not say. */
  readonly signup?: SignupMode;
}

/** Never throws. */
export async function detectAccount(): Promise<Visit> {
  const api = createApi({ fetch: (url, init) => fetch(url, init), base: document.baseURI });
  const probe = await api.probeSession(DETECT_TIMEOUT_MS);
  const signup = probe.kind === 'server' ? probe.info.signup : undefined;
  return { api, startup: decideStartup(probe, readPointer()), ...(signup ? { signup } : {}) };
}

/**
 * Load the signed-in user's board into the store, with a loading card. A failure
 * stays on screen (Retry, another board, sign out) until a board was loaded.
 */
export async function openAccountBoard(
  root: HTMLElement,
  visit: Visit,
  store: Store,
  /** The board the address names; without one, the one opened last. */
  boardId: string | null = null,
): Promise<AccountSession | null> {
  const { api, startup } = visit;
  if (startup.kind !== 'user') return null;
  const { user } = startup;
  const pointer = readPointer();
  let wanted = boardId ?? (pointer?.username === user.username ? pointer.boardId : undefined);
  writePointer({ username: user.username, boardId: wanted });

  const card = h('div', { class: 'qwb-boot-card card' });
  const overlay = h('div', { class: 'qwb-boot' }, card);
  root.append(overlay);
  const loading = h('p', { class: 'qwb-boot-text', role: 'status' });

  const signOut = async (): Promise<void> => {
    await api.logout();
    clearPointer();
    location.reload();
  };

  let board: LoadedBoard;
  let stored: { loaded: boolean; settings: unknown };
  for (;;) {
    loading.textContent = 'Opening your board…';
    card.replaceChildren(loading);
    card.classList.remove('qwb-boot-error');
    try {
      const meta = await chooseBoard(api, wanted);
      wanted = meta.id;
      [board, stored] = await Promise.all([
        loadBoard(api, meta.id, (done, total) => {
          loading.textContent = `Opening your board… file ${done} of ${total}`;
        }),
        api.getSettings().then(
          (settings) => ({ loaded: true, settings }),
          () => ({ loaded: false, settings: null }),
        ),
      ]);
      break;
    } catch (err) {
      console.warn('Could not open the board', err);
      wanted = await failure(card, api, err, wanted, signOut);
    }
  }

  for (const asset of board.assets) store.assets.put(asset);
  store.loadDocument(board.doc);
  // What the page before this one had to say (a reload of our own, or signing in).
  const note = takeHandoff(user.username);
  const look = board.fresh ? note?.look : undefined;
  store.setPrefs(look ? sanitizeStyle(look.prefs, board.prefs) : board.prefs);
  store.setTheme(board.theme ?? look?.theme ?? osTheme());
  if (note?.view?.boardId === board.meta.id) store.setCamera(note.view.camera);
  writePointer({ username: user.username, boardId: board.meta.id });
  overlay.remove();

  const verifyUser = async (): Promise<boolean> => {
    const probe = await api.probeSession(8000);
    if (probe.kind !== 'server') throw new ApiFailure(0, 'network', 'Cannot reach the server.');
    return probe.info.user?.id === user.id;
  };
  let session: AccountSession | null = null;
  const settingsLoaded = stored.loaded;
  const writer = createSettingsWriter({
    put: (s) => api.putSettings(s),
    stored: settingsLoaded ? undefined : () => api.getSettings(),
    verifyUser,
    onError: (err) => session?.onSettingsError(err),
  });
  useAccountSettings(stored.settings, (s) => writer.write(s));
  session = { api, user, board, settings: writer, settingsLoaded, verifyUser, notice: note?.notice, onSettingsError: () => undefined };
  return session;
}

/**
 * The error card. Resolves with the board to try next (undefined: the newest)
 * when the user asks for one.
 */
function failure(
  card: HTMLElement,
  api: Api,
  err: unknown,
  wanted: string | undefined,
  signOut: () => Promise<void>,
): Promise<string | undefined> {
  return new Promise((resolve) => {
    const expired = err instanceof ApiFailure && err.status === 401;
    const message = err instanceof Error && err.name !== 'ApiFailure' ? err.message : errorText(err);
    const note = h('p', { class: 'qwb-error', role: 'alert', hidden: true });
    const retry = h('button', {
      type: 'button',
      class: 'btn primary qwb-retry',
      text: expired ? 'Reload' : 'Retry',
      onclick: () => (expired ? location.reload() : resolve(wanted)),
    });
    const out = h('button', {
      type: 'button',
      class: 'btn',
      text: 'Sign out',
      onclick: () =>
        void signOut().catch((e: unknown) => {
          note.textContent = errorText(e);
          note.hidden = false;
        }),
    });
    const others = h('div', { class: 'qwb-boot-boards' });
    card.classList.add('qwb-boot-error');
    card.replaceChildren(
      h('h2', { class: 'dialog-title', text: 'Could not open your board' }),
      h('p', { class: 'dialog-message', text: `${message} Nothing was changed.` }),
      note,
      others,
      h('a', { class: 'qwb-link', href: '#home', text: 'All boards' }),
      h('div', { class: 'dialog-actions' }, out, retry),
    );
    retry.focus({ preventScroll: true });
    // One unreadable board must not lock the user out of the others.
    if (expired || !wanted) return;
    void api.listBoards().then(
      (boards: BoardMeta[]) => {
        others.replaceChildren(
          ...boards
            .filter((b) => b.id !== wanted)
            .map((b) => h('button', { type: 'button', class: 'qwb-link', text: `Open “${b.name}” instead`, onclick: () => resolve(b.id) })),
          h('button', {
            type: 'button',
            class: 'qwb-link',
            text: 'Start a new board instead',
            onclick: () =>
              void api.createBoard('New board').then(
                (b) => resolve(b.id),
                (e: unknown) => {
                  note.textContent = errorText(e);
                  note.hidden = false;
                },
              ),
          }),
        );
      },
      () => undefined,
    );
  });
}

/** The account UI of a board. Resolves what leaving it takes when signed in, else null. */
export function mountAccount(
  app: App,
  root: HTMLElement,
  visit: Visit,
  session: AccountSession | null,
  persisted: PersistenceInit | null,
  top: TopBar,
): SignedInControls | null {
  const { api, startup } = visit;
  if (session) {
    // Signed in already: the first-visit question is never needed here.
    firstVisit();
    return mountSignedIn(app, root, session, top);
  }
  if (startup.kind !== 'none' && startup.kind !== 'user') mountGuest(app, root, api, startup, persisted);
  return null;
}
