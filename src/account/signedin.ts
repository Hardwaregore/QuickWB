/**
 * Signed in: autosave of the open board to the server (sync.ts), the save
 * status at the top left, and everything in the account menu. The board and the API key never
 * reach IndexedDB or localStorage.
 *
 * Signing out and switching boards save first and then reload the page, so no
 * state of one board or account survives into the next. A board that moved on
 * elsewhere while only the view changed here is reloaded without asking, once a
 * running Solve is over (its request is paid for, and a reload would lose it).
 */
import type { App } from '../app';
import type { BoardMeta, User } from '../../server/protocol';
import { referencedAssetIds } from '../core/serialize';
import { showRoute } from '../home/route';
import type { TopBar } from '../home/topbar';
import type { ChangeKind } from '../core/types';
import { openMenu, type MenuEntry, type MenuHandle } from '../ui/widgets';
import { ApiFailure, errorText, type Api } from './api';
import { boardsDialog, type BoardsHost } from './boardsdialog';
import { mountAccountButton, mountSyncIndicator } from './chrome';
import { busyDialog, choiceDialog, reauthDialog } from './dialogs';
import { leaveHandoff } from './handoff';
import { downloadAsset, type LoadedBoard } from './load';
import { clearPointer, writePointer } from './pointers';
import { profileDialog } from './profiledialog';
import type { SettingsWriter } from './settingswriter';
import { BoardSync, SAVE_DELAY_MS, type SyncStatus } from './sync';
import { boardName, createCapture, uploadBoard } from './transfer';

export interface AccountSession {
  readonly api: Api;
  readonly user: User;
  readonly board: LoadedBoard;
  readonly settings: SettingsWriter;
  /** False when the account's settings could not be read at start. */
  readonly settingsLoaded: boolean;
  /** Something to tell the user once the board is up. */
  readonly notice?: string;
  /** True when the signed-in user is still this one; throws when the server cannot be asked. */
  readonly verifyUser: () => Promise<boolean>;
  /** Where the settings writer's errors go once the UI is up. */
  onSettingsError: (error: unknown) => void;
}

const WATCHED: readonly ChangeKind[] = ['elements', 'camera', 'prefs', 'theme', 'assets'];
const BIG_DOCUMENT_ELEMENTS = 2000;
const BIG_SAVE_DELAY_MS = 2000;
const IDLE_POLL_MS = 400;

export interface SignedInControls {
  /**
   * Save and stop saving, ahead of leaving this board's page (which the caller
   * then does). Resolves false to stay.
   */
  leaveBoard(): Promise<boolean>;
}

export function mountSignedIn(app: App, root: HTMLElement, session: AccountSession, top: TopBar): SignedInControls {
  const { api, user, board, settings, verifyUser } = session;
  const { store } = app;
  let name = board.meta.name;
  /** Set for reloads of our own, which must not ask "leave page?". */
  let leaving = false;
  const reload = (): void => {
    leaving = true;
    location.reload();
  };
  /** The board the next page opens. */
  const remember = (boardId?: string): void => {
    writePointer({ username: user.username, boardId });
    showRoute({ view: 'board', id: boardId ?? null }, 'replace');
  };
  /** The same for another board, keeping this one in the history (back button). */
  const switchTo = (boardId: string): void => {
    showRoute({ view: 'board', id: boardId }, 'push');
    remember(boardId);
  };
  /** After the account is left: this browser's own board. */
  const forgetAccount = (): void => {
    clearPointer();
    showRoute({ view: 'board', id: null }, 'replace');
  };
  top.setName(name);

  /** Run `fn` once no gesture, text edit or dialog would be interrupted by it (and `ready` agrees). */
  const whenIdle = (fn: () => void, ready: () => boolean = () => true): void => {
    if (ready() && !app.tools.isBusy() && store.editingId === null && !document.querySelector('[aria-modal="true"]')) fn();
    else setTimeout(() => whenIdle(fn, ready), IDLE_POLL_MS);
  };
  const noSolveRunning = (): boolean => store.solve?.phase !== 'working';

  let announced = '';
  const onStatus = (status: SyncStatus, message: string): void => {
    show(status, message);
    if (status === 'signedout') whenIdle(() => void (sync.status === 'signedout' && signInAgain()));
    else if (status === 'conflict' || status === 'gone') whenIdle(() => void resolveConflict());
    else if ((status === 'toolarge' || status === 'failed') && message !== announced) {
      announced = message;
      app.toast(message, 'error');
    }
  };

  const sync = new BoardSync({
    api,
    boardId: board.meta.id,
    version: board.meta.version,
    known: board.known,
    capture: createCapture(store, board.held),
    verifyUser,
    delay: () => (store.elements.length > BIG_DOCUMENT_ELEMENTS ? BIG_SAVE_DELAY_MS : SAVE_DELAY_MS),
    onStatus,
    clean: !board.fresh,
  });

  const show = mountSyncIndicator(top.status, () => {
    const status = sync.status;
    if (status === 'signedout') void signInAgain();
    else if (status === 'conflict' || status === 'gone') void resolveConflict();
    else if (status === 'saved' || status === 'saving') void openBoards();
    else {
      if (sync.message) app.toast(sync.message, 'error');
      void sync.flush();
    }
  });

  // ------------------------------------------------------------ signing in again
  let asking = false;
  async function signInAgain(): Promise<void> {
    if (asking) return;
    asking = true;
    try {
      const probe = await api.probeSession(8000);
      const current = probe.kind === 'server' ? probe.info.user : null;
      const resume = (): void => {
        sync.resume();
        settings.retry();
      };
      // Already signed in again (in another tab).
      if (current?.id === user.id) return resume();
      const result = await reauthDialog(root, {
        username: user.username,
        message: current
          ? `This browser is now signed in as ${current.username}. Sign in as ${user.username} to keep saving this board; nothing of it goes to ${current.username}.`
          : 'Your session has ended. Sign in to keep saving; your changes are still here.',
        signIn: async (password) => {
          const signedIn = await api.login({ username: user.username, password });
          if (signedIn.id === user.id) return;
          await api.logout().catch(() => undefined);
          throw new Error('That is a different account from the one this board belongs to.');
        },
        saveToFile: () => app.actions.saveBoard(),
      });
      if (result === 'signedin') resume();
      else if (result === 'discard') {
        const sure = await app.confirm({
          title: 'Discard the unsaved changes?',
          message: 'Changes made since the last save are lost. Save the board to a file first to keep them.',
          confirmLabel: 'Discard',
          danger: true,
        });
        if (!sure) return;
        clearPointer();
        reload();
      }
    } finally {
      asking = false;
    }
  }

  /**
   * A request showed that the session is gone. Marking the sync signed out asks
   * once (onStatus); when it was already marked, or is stopped by a conflict,
   * ask from here.
   */
  function promptSignIn(): void {
    const before = sync.status;
    sync.signedOut();
    // Read again: signedOut() changes the status (not when a conflict stopped the sync).
    const after: SyncStatus = sync.status;
    if (before === 'signedout' || after !== 'signedout') void signInAgain();
  }

  /** Before anything that acts on "the account": is it still ours? */
  async function ensureUser(): Promise<boolean> {
    try {
      if (await verifyUser()) return true;
    } catch (err) {
      app.toast(errorText(err), 'error');
      return false;
    }
    promptSignIn();
    return false;
  }

  /** Common handling of a failed account request; true when it was the session. */
  function sessionEnded(err: unknown): boolean {
    if (!(err instanceof ApiFailure) || err.status !== 401) return false;
    promptSignIn();
    return true;
  }

  // ------------------------------------------------------------ conflicts
  let resolving = false;
  /** A newer board exists and nothing here would be lost: show it, from the same view. */
  async function loadNewer(): Promise<void> {
    if (settings.pending) settings.retry();
    await settings.idle();
    whenIdle(() => {
      resolving = false;
      // Something was changed while waiting (an answer, say): now there is a question to ask.
      if (!sync.onlyViewChanged) return void resolveConflict();
      remember(board.meta.id);
      leaveHandoff({
        username: user.username,
        view: { boardId: board.meta.id, camera: store.camera },
        notice: 'This board was updated on another device.',
      });
      reload();
    }, noSolveRunning);
  }

  async function resolveConflict(): Promise<void> {
    const status = sync.status;
    if (resolving || (status !== 'conflict' && status !== 'gone')) return;
    resolving = true;
    if (status === 'conflict' && sync.onlyViewChanged) return loadNewer();
    try {
      const gone = status === 'gone';
      const answer = await choiceDialog(root, {
        title: gone ? 'This board was deleted' : 'This board was changed elsewhere',
        message: gone
          ? 'It was deleted on another device or tab. Keep what you see as a new board, or discard it.'
          : 'It was saved from another device or tab, so your changes were not saved over it. Keep your version as a separate board, or load the latest one and discard what you changed here since the last save.',
        choices: [
          { value: 'later', label: 'Not now' },
          { value: 'discard', label: gone ? 'Discard' : 'Load the latest' },
          { value: 'copy', label: gone ? 'Keep as a new board' : 'Keep mine as a copy', kind: 'primary' },
        ],
        dismiss: 'later',
      });
      if (answer === 'discard') {
        remember(gone ? undefined : board.meta.id);
        reload();
      } else if (answer === 'copy') await keepCopy();
    } finally {
      resolving = false;
    }
  }

  /** Another try at the files that did not download, so that a copy can include them. */
  async function fetchHeld(): Promise<void> {
    const referenced = referencedAssetIds(store.elements);
    const missing = board.held.filter((id) => referenced.has(id) && !store.assets.has(id));
    if (missing.length === 0) return;
    const record = await api.getBoard(board.meta.id).catch(() => null);
    for (const meta of record?.assets ?? []) {
      if (!missing.includes(meta.id)) continue;
      const asset = await downloadAsset(api, board.meta.id, meta);
      if (asset) store.assets.put(asset);
    }
  }

  async function keepCopy(): Promise<void> {
    if (!(await ensureUser())) return;
    const busy = busyDialog(root, 'Saving a copy…');
    try {
      await sync.pause();
      await fetchHeld();
      const { meta, skipped } = await uploadBoard(api, boardName(name, ' (copy)'), createCapture(store)());
      busy.close();
      if (skipped > 0) {
        await choiceDialog(root, {
          title: 'Not everything was copied',
          message: `${skipped} file(s) could not be copied.`,
          choices: [{ value: 'ok', label: 'OK', kind: 'primary' }],
          dismiss: 'ok',
        });
      }
      remember(meta.id);
      reload();
    } catch (err) {
      busy.close();
      sync.resume();
      if (!sessionEnded(err)) app.toast(`Could not save a copy. ${errorText(err)}`, 'error');
    }
  }

  // ------------------------------------------------------------ leaving the board
  /** Save everything; if that fails, ask whether to lose it. */
  async function saveOrConfirm(): Promise<boolean> {
    const busy = busyDialog(root, 'Saving…');
    let saved: boolean;
    try {
      if (settings.pending) settings.retry();
      saved = await sync.flush();
      await settings.idle();
    } finally {
      busy.close();
    }
    if (saved && !settings.pending) return true;
    return app.confirm({
      title: 'Some changes are not saved',
      message: `${sync.message || 'The server does not have them.'} If you continue they are lost.`,
      confirmLabel: 'Lose changes',
      danger: true,
    });
  }

  /**
   * Flush, stop saving, run `work`. Resolves false when the user chose to stay.
   * A failure of `work` resumes saving and is thrown.
   */
  async function settle(work: () => Promise<void>): Promise<boolean> {
    if (!(await saveOrConfirm())) return false;
    // Nothing may change on the board from here on: it would never be saved.
    // The dialog stays up until the page is gone.
    const busy = busyDialog(root, 'One moment…');
    app.actions.cancelSolve();
    try {
      await sync.pause();
      await work();
    } catch (err) {
      busy.close();
      sync.resume();
      throw err;
    }
    leaving = true;
    return true;
  }

  /** settle(), then reload into what `work` chose. */
  async function leave(work: () => Promise<void>): Promise<void> {
    if (await settle(work)) reload();
  }

  async function signOut(): Promise<void> {
    try {
      await leave(async () => {
        await api.logout();
        forgetAccount();
      });
    } catch (err) {
      app.toast(`Could not sign out. ${errorText(err)}`, 'error');
    }
  }

  // ------------------------------------------------------------ dialogs
  const boardsHost: BoardsHost = {
    currentId: board.meta.id,
    list: () => api.listBoards(),
    open: (id) => leave(async () => switchTo(id)),
    create: (newName) =>
      leave(async () => {
        const meta = await api.createBoard(boardName(newName));
        switchTo(meta.id);
        // Carry theme and tool settings over; a board without them is fine too.
        const data = { document: { elements: [] }, prefs: store.prefs, theme: store.theme };
        await api.saveBoard(meta.id, JSON.stringify({ version: meta.version, data, assetIds: [] })).catch(() => undefined);
      }),
    async rename(id, newName) {
      const meta = await api.renameBoard(id, boardName(newName));
      if (id !== board.meta.id) return;
      name = meta.name;
      top.setName(name);
    },
    async remove(target: BoardMeta) {
      const current = target.id === board.meta.id;
      const sure = await app.confirm({
        title: 'Delete this board?',
        message: `“${target.name}” and its files are removed from your account. This cannot be undone.`,
        confirmLabel: 'Delete board',
        danger: true,
      });
      if (!sure || !(await ensureUser())) return false;
      // Nothing may be saved to the board while (or after) it is deleted.
      if (current) await sync.pause();
      try {
        await api.deleteBoard(target.id).catch((err: unknown) => {
          if (!(err instanceof ApiFailure) || err.status !== 404) throw err;
        });
      } catch (err) {
        if (current) sync.resume();
        throw err;
      }
      if (current) {
        remember(undefined);
        reload();
      }
      return true;
    },
    failed: sessionEnded,
  };

  async function openBoards(): Promise<void> {
    if (await ensureUser()) boardsDialog(root, boardsHost);
  }

  async function openProfile(): Promise<void> {
    if (!(await ensureUser())) return;
    profileDialog(root, {
      username: user.username,
      async changePassword(currentPassword, newPassword) {
        // The server replaces this session: nothing else should be on the wire meanwhile.
        await sync.pause();
        await settings.idle();
        try {
          await api.changePassword({ currentPassword, newPassword });
        } finally {
          sync.resume();
        }
      },
      signOut: () => void signOut(),
      async deleteAccount(password) {
        const sure = await app.confirm({
          title: 'Delete your account?',
          message: 'All boards, files and settings of this account are removed from the server. This cannot be undone.',
          confirmLabel: 'Delete account',
          danger: true,
        });
        if (!sure || !(await ensureUser())) return false;
        await sync.pause();
        try {
          await api.deleteAccount(password);
        } catch (err) {
          sync.resume();
          throw err;
        }
        forgetAccount();
        reload();
        return true;
      },
      failed: sessionEnded,
    });
  }

  const entries: readonly MenuEntry[] = [
    { label: 'My boards…', icon: 'boards', onSelect: () => void openBoards() },
    { label: `Account (${user.username})…`, icon: 'user', onSelect: () => void openProfile() },
    { label: 'Sign out', icon: 'signout', onSelect: () => void signOut() },
  ];
  app.accountMenu = () => entries;
  let menu: MenuHandle | null = null;
  mountAccountButton(root, `Account: ${user.username}`, (button) => {
    if (menu) return menu.close(false);
    const r = button.getBoundingClientRect();
    menu = openMenu({
      root,
      entries,
      label: 'Account',
      x: r.right - 220,
      y: r.bottom + 8,
      ignoreOutside: [button],
      returnFocus: button,
      focusFirst: true,
      className: 'qwb-account-menu',
      onClose: () => {
        menu = null;
      },
    });
  });

  // ------------------------------------------------------------ saving
  session.onSettingsError = (err) => {
    if (sessionEnded(err)) app.toast('Your Solve settings are not saved yet: sign in again.', 'error');
    else app.toast(`Could not save your Solve settings to your account. ${errorText(err)}`, 'error');
  };

  store.subscribe((changed) => {
    if (WATCHED.some((k) => changed.has(k))) sync.markDirty();
  });
  // A board that was never saved gets its theme and settings stored now.
  if (board.fresh) sync.markDirty();

  const flush = (): void => {
    void sync.flush();
    if (settings.pending) settings.retry();
  };
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') flush();
  });
  window.addEventListener('pagehide', flush);
  window.addEventListener('online', flush);
  window.addEventListener('beforeunload', (e) => {
    if (leaving || (!sync.unsaved && !settings.pending)) return;
    flush();
    e.preventDefault();
    e.returnValue = '';
  });

  if (!session.settingsLoaded) app.toast('Could not load your Solve settings.', 'error');
  const unreachable = board.held.length - board.missing.length;
  if (unreachable > 0) {
    app.toast(`${unreachable} file(s) could not be loaded. They are kept on the server; reload to try again.`, 'error');
  }
  if (board.missing.length > 0) app.toast(`${board.missing.length} file(s) on this board were never saved to the server.`, 'error');
  if (session.notice) app.toast(session.notice);
  if (board.dropped > 0) app.toast(`${board.dropped} item(s) on this board could not be read.`, 'error');

  return { leaveBoard: () => settle(async () => {}) };
}
