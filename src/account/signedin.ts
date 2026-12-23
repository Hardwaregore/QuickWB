/**
 * Signed in: keeping the open board on the server, the save status at the top
 * left, the Share button and everything in the account menu. The board and the
 * API key never reach IndexedDB or localStorage.
 *
 * Two engines keep the board on the server:
 *  - a board only its owner can open is saved whole (sync.ts BoardSync);
 *  - a shared one (its record has `live`) is edited live with everyone on it
 *    (collab/liveboard.ts, collab/livesync.ts); camera, prefs and theme are
 *    then this person's own.
 * A private board that becomes shared while it is open (shared from this tab,
 * or a save answered 409 'shared' because it was shared elsewhere) switches to
 * the live engine in place: the engine starts from the last state the server
 * confirmed and merges what was changed here since, so nothing is lost. A
 * board that stops being shared keeps its live engine until it is opened again.
 *
 * Signing out and switching boards save first and then reload the page, so no
 * state of one board or account survives into the next. A board that moved on
 * elsewhere while only the view changed here is reloaded without asking, once a
 * running Solve is over (its request is paid for, and a reload would lose it).
 */
import type { App } from '../app';
import type { BoardAccessInfo, BoardRecord, User } from '../../server/protocol';
import { openLiveBoard, type LiveBoard } from '../collab/liveboard';
import { engineFor, liveStatusView, mergeStart, VIEW_ONLY_MESSAGE } from '../collab/livestatus';
import { openShareDialog } from '../collab/sharedialog';
import { referencedAssetIds } from '../core/serialize';
import { HOME, showRoute } from '../home/route';
import type { TopBar } from '../home/topbar';
import type { ChangeKind } from '../core/types';
import { h } from '../ui/dom';
import { icon } from '../ui/icons';
import { openMenu, setTip, type MenuEntry, type MenuHandle } from '../ui/widgets';
import { ApiFailure, errorText, type Api } from './api';
import { mountAccountButton, mountStatus, syncStatusView, type StatusView } from './chrome';
import { busyDialog, choiceDialog, lostEditsDialog, reauthDialog } from './dialogs';
import { leaveHandoff } from './handoff';
import { downloadAsset, type LoadedBoard } from './load';
import { clearPointer, writePointer } from './pointers';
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
  /** Told with every fresh read of the board's record (after sharing, a role change): main.ts rebuilds the AI state from it. */
  onRecord?: (record: BoardRecord) => void;
}

/** What the page needs of either engine (BoardSync and LiveBoard both fit). */
interface Saver {
  readonly status: SyncStatus;
  readonly message: string;
  readonly unsaved: boolean;
  readonly onlyViewChanged: boolean;
  markDirty(): void;
  flush(): Promise<boolean>;
  pause(): Promise<void>;
  resume(): void;
  signedOut(): void;
}

const WATCHED: readonly ChangeKind[] = ['elements', 'camera', 'prefs', 'theme', 'assets'];
const BIG_DOCUMENT_ELEMENTS = 2000;
const BIG_SAVE_DELAY_MS = 2000;
const IDLE_POLL_MS = 400;
const SWITCH_RETRY_MS = 3000;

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
  const boardId = board.meta.id;
  let name = board.meta.name;
  let access: BoardAccessInfo = board.meta.access;
  /** Set for reloads of our own, which must not ask "leave page?". */
  let leaving = false;
  const reload = (): void => {
    leaving = true;
    location.reload();
  };
  /** The board the next page opens. */
  const remember = (id?: string): void => {
    writePointer({ username: user.username, boardId: id });
    showRoute({ view: 'board', id: id ?? null }, 'replace');
  };
  /** After the account is left: this browser's own board. */
  const forgetAccount = (): void => {
    clearPointer();
    showRoute({ view: 'board', id: null }, 'replace');
  };
  /** The home page at once, without saving (there is nothing this person may save any more). */
  const goHomeNow = (): void => {
    leaving = true;
    showRoute(HOME, 'push');
    location.reload();
  };
  const setName = (next: string): void => {
    name = next;
    top.setName(name);
  };
  top.setName(name);

  /** Run `fn` once no gesture, text edit or dialog would be interrupted by it (and `ready` agrees). */
  const whenIdle = (fn: () => void, ready: () => boolean = () => true): void => {
    if (ready() && !app.tools.isBusy() && store.editingId === null && !document.querySelector('[aria-modal="true"]')) fn();
    else setTimeout(() => whenIdle(fn, ready), IDLE_POLL_MS);
  };
  const noSolveRunning = (): boolean => store.solve?.phase !== 'working';

  // ------------------------------------------------------------ the engines
  let whole: BoardSync | null = null;
  let live: LiveBoard | null = null;
  let sync: Saver;

  let announced = '';
  /** The reactions to a status (the pill itself is present()). */
  const onStatus = (status: SyncStatus, message: string): void => {
    present();
    if (status === 'signedout') whenIdle(() => void (sync.status === 'signedout' && signInAgain()));
    else if (!live && (status === 'conflict' || status === 'gone')) whenIdle(() => void resolveConflict());
    else if ((status === 'toolarge' || status === 'failed') && message && message !== announced) {
      announced = message;
      app.toast(message, 'error');
    }
  };

  let view: StatusView = syncStatusView('saved', '');
  const indicator = mountStatus(top.status, 'qwb-sync', () => {
    const status = sync.status;
    if (status === 'signedout') void signInAgain();
    else if (live && status === 'gone') void showGone(live.message);
    else if (!live && (status === 'conflict' || status === 'gone')) void resolveConflict();
    else if (view.tone !== 'problem') app.toast(view.message || view.text);
    else {
      if (sync.message) app.toast(sync.message, 'error');
      void sync.flush();
    }
  });
  function present(): void {
    view = live
      ? liveStatusView({ status: live.status, message: live.message, mayEdit: live.mayEdit, unsaved: live.unsaved })
      : syncStatusView(sync.status, sync.message);
    indicator(view);
  }

  // The Share button and, on a live board, the people in it (top right). It takes the place of the
  // plain Share menu of ui/menu.ts: its dialog has the same Export button.
  root.querySelector('.export-wrap > .export-btn')?.remove();
  const peersSlot = h('div', { class: 'qwb-live-peers' });
  const shareBtn = h(
    'button',
    { type: 'button', class: 'btn primary qwb-share-btn', 'aria-haspopup': 'dialog' },
    icon('people', 18),
    h('span', { class: 'btn-label', text: 'Share' }),
  );
  setTip(shareBtn, 'Share or export this board', undefined, 'bottom');
  shareBtn.addEventListener('click', () => void share());
  const collab = h('div', { class: 'qwb-live-bar' }, peersSlot, shareBtn);
  (root.querySelector('.export-wrap') ?? root).prepend(collab);

  const openLive = (start: BoardRecord, record: BoardRecord, held: readonly string[]): LiveBoard =>
    openLiveBoard({
      app,
      root,
      api,
      boardId,
      start,
      record,
      held,
      verifyUser,
      peersSlot,
      onChange: present,
      onStatus,
      onName: setName,
      onRecord: (r) => applyRecord(r),
      onGone: (message) => whenIdle(() => void showGone(message)),
      onLostEdits: (message) => new Promise<void>((done) => whenIdle(() => void lostEditsDialog(root, message, () => app.actions.saveBoard()).finally(done))),
    });

  if (engineFor(board.record) === 'live') {
    live = openLive(board.record, board.record, board.held);
    sync = live;
  } else {
    whole = new BoardSync({
      api,
      boardId,
      version: board.meta.version,
      known: board.known,
      capture: createCapture(store, board.held),
      verifyUser,
      delay: () => (store.elements.length > BIG_DOCUMENT_ELEMENTS ? BIG_SAVE_DELAY_MS : SAVE_DELAY_MS),
      onStatus,
      onShared: () => void switchToLive(null, 'This board was shared elsewhere, so it saves live for everyone on it now.'),
      clean: !board.fresh,
    });
    sync = whole;
    store.setAccess('edit');
  }
  present();

  /**
   * The board is shared now: carry on with the live engine. It starts from what
   * the server last confirmed and merges what changed here since (livestatus.ts
   * mergeStart), so nothing on screen is lost.
   */
  let switching = false;
  async function switchToLive(fresh: BoardRecord | null, notice: string): Promise<void> {
    if (live || switching || !whole) return;
    switching = true;
    const old = whole;
    await old.pause();
    let record = fresh;
    while (!record) {
      try {
        record = await api.getBoard(boardId);
      } catch (err) {
        if (err instanceof ApiFailure && (err.status === 401 || err.status === 404)) {
          // Signed out or gone: the old engine says so (and is asked again after signing in).
          switching = false;
          old.resume();
          if (err.status === 401) promptSignIn();
          return;
        }
        await new Promise((r) => setTimeout(r, SWITCH_RETRY_MS));
      }
    }
    if (!record.live) {
      // Not shared after all (it was un-shared meanwhile): keep saving it whole.
      switching = false;
      old.resume();
      return;
    }
    const base = old.savedData;
    const held = board.held.filter((id) => !store.assets.has(id));
    live = openLive(mergeStart(record, base), record, held);
    whole = null;
    sync = live;
    switching = false;
    applyRecord(record);
    present();
    if (notice) app.toast(notice);
  }

  /** A fresh read of the record: name, who may manage, the AI tools, and whether it is live now. */
  function applyRecord(record: BoardRecord): void {
    session.onRecord?.(record);
    if (record.meta.name !== name) setName(record.meta.name);
    if (record.meta.access.manage !== access.manage) top.onRename(record.meta.access.manage ? renameBoard : null);
    access = record.meta.access;
    if (!live && record.live) void switchToLive(record, '');
  }

  /** Read the record again and act on it (after the share dialog). */
  async function reread(): Promise<void> {
    if (live) {
      await live.refresh();
      return;
    }
    try {
      applyRecord(await api.getBoard(boardId));
    } catch (err) {
      sessionEnded(err);
    }
  }

  // ------------------------------------------------------------ sharing
  let sharing = false;
  async function share(): Promise<void> {
    if (sharing) return;
    sharing = true;
    try {
      if (!(await ensureUser())) return;
      if (whole) {
        // Save first: what goes live is what is on screen.
        const busy = busyDialog(root, 'Saving…');
        let saved: boolean;
        try {
          saved = await whole.flush();
        } finally {
          busy.close();
        }
        if (!saved && whole && !whole.shared) {
          app.toast(`The board has to be saved before it can be shared. ${whole.message || 'The server does not have the latest changes.'}`, 'error');
          return;
        }
      }
      // The dialog itself says when the board starts saving live (share-logic.ts LIVE_NOTICE).
      await openShareDialog({
        api,
        boardId,
        boardName: name,
        me: user,
        onChanged: () => void reread(),
        onLeft: goHomeNow,
        onExport: () => app.actions.startExport(),
      });
      if (leaving) return;
      await reread();
    } finally {
      sharing = false;
    }
  }

  // ------------------------------------------------------------ access ended
  let goneShown = false;
  async function showGone(message: string): Promise<void> {
    if (goneShown) return;
    goneShown = true;
    const unsaved = sync.unsaved;
    const answer = await choiceDialog(root, {
      title: 'This board is not available any more',
      message: `${message} ${unsaved ? 'Your latest changes could not be saved: save a copy to a file to keep them.' : 'You can save a copy to a file before you go.'}`,
      choices: [
        { value: 'file', label: 'Save to a file' },
        { value: 'home', label: 'All boards', kind: 'primary' },
      ],
      dismiss: 'home',
      className: 'qwb-gone-dialog',
    });
    if (answer === 'file') {
      app.actions.saveBoard();
      // The download starts before the page goes.
      await new Promise((r) => setTimeout(r, 1500));
    }
    goHomeNow();
  }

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
        present();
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

  // ------------------------------------------------------------ conflicts (a board saved whole)
  let resolving = false;
  /** A newer board exists and nothing here would be lost: show it, from the same view. */
  async function loadNewer(): Promise<void> {
    if (settings.pending) settings.retry();
    await settings.idle();
    whenIdle(() => {
      resolving = false;
      // Something was changed while waiting (an answer, say): now there is a question to ask.
      if (!sync.onlyViewChanged) return void resolveConflict();
      remember(boardId);
      leaveHandoff({
        username: user.username,
        view: { boardId, camera: store.camera },
        notice: 'This board was updated on another device.',
      });
      reload();
    }, noSolveRunning);
  }

  async function resolveConflict(): Promise<void> {
    const status = sync.status;
    if (live || resolving || (status !== 'conflict' && status !== 'gone')) return;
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
        remember(gone ? undefined : boardId);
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
    const record = await api.getBoard(boardId).catch(() => null);
    for (const meta of record?.assets ?? []) {
      if (!missing.includes(meta.id)) continue;
      const asset = await downloadAsset(api, boardId, meta);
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

  // ------------------------------------------------------------ renaming
  async function renameBoard(newName: string): Promise<void> {
    if (!(await ensureUser())) throw new Error('Sign in again to rename the board.');
    try {
      const meta = await api.renameBoard(boardId, boardName(newName));
      setName(meta.name);
    } catch (err) {
      if (sessionEnded(err)) throw new Error('Sign in again to rename the board.');
      throw new Error(errorText(err));
    }
  }
  // Only who may manage the board renames it (the owner; an organization's admins).
  top.onRename(access.manage ? renameBoard : null);

  // ------------------------------------------------------------ the account menu
  // The boards themselves are on the home page (Home in the main menu, the button at the top left).
  const entries: readonly MenuEntry[] = [
    { label: 'Account…', icon: 'user', onSelect: () => app.actions.openAccount() },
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

  // The live engine watches the store itself (and keeps the view out of the shared board).
  store.subscribe((changed) => {
    if (whole && WATCHED.some((k) => changed.has(k))) whole.markDirty();
    if (changed.has('access')) present();
  });
  // A board that was never saved gets its theme and settings stored now.
  if (board.fresh && whole) whole.markDirty();

  const flush = (): void => {
    void sync.flush();
    if (settings.pending) settings.retry();
  };
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') flush();
  });
  window.addEventListener('pagehide', flush);
  window.addEventListener('online', () => {
    // Back online: the live engine reconnects now rather than at its next retry.
    if (live && sync.status === 'retrying') live.resume();
    flush();
  });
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
  // Through the store's note (main.ts), so that a first refused change does not say it a second time.
  if (live && !live.mayEdit) (store.onRefused ?? (() => app.toast(VIEW_ONLY_MESSAGE)))();

  return { leaveBoard: () => settle(async () => {}) };
}
