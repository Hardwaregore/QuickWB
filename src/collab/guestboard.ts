/**
 * A board opened through a share link without an account (collab/shareopen.ts
 * loaded it): the same live board as members get (liveboard.ts), with the
 * link's role, and around it only what a guest needs:
 *  - top left, where the Home button would be: a "Guest" label, then the
 *    board's name (not renamable) and the live status pill;
 *  - top right, before Export: the people on the board and "Sign in". After
 *    signing in (or creating an account) the page reloads at the same link,
 *    which then joins the board and opens it as an account board;
 *  - no home page, no account menu, no board list. This browser's own boards
 *    are neither read nor changed, and nothing is remembered for the next
 *    visit (home/route.ts never stores a share route);
 *  - the guest's camera, tool settings and theme stay in this page's memory.
 *
 * Losing access: a deleted link, a changed role and a deleted board reach a
 * guest as they reach members (the room's 'access' event), and so does a
 * link deleted while the guest was away: the server answers a dead link 404
 * on every route (protocol-sharing.ts), which the engine reads as 'gone'. A
 * guest is told the link no longer works, whatever ended it.
 *
 * Files a guest adds count against the board owner's storage; nothing is said
 * about that unless the owner's storage is full (the engine's 'toolarge').
 */
import './guestboard.css';
import type { BoardRecord } from '../../server/protocol';
import type { ShareRole } from '../../server/protocol-sharing';
import type { Visit } from '../account/account';
import { mountStatus, type StatusView } from '../account/chrome';
import { authDialog, busyDialog, choiceDialog, lostEditsDialog } from '../account/dialogs';
import type { SyncStatus } from '../account/sync';
import type { App } from '../app';
import type { Store } from '../core/store';
import type { BoardView } from '../home/board';
import { HOME, recall, setMounted, showRoute } from '../home/route';
import type { TopBar } from '../home/topbar';
import { osTheme } from '../io/persist';
import { h } from '../ui/dom';
import { icon } from '../ui/icons';
import { setTip, type MenuEntry } from '../ui/widgets';
import { openLiveBoard, type LiveBoard } from './liveboard';
import { mergeStart, VIEW_ONLY_MESSAGE } from './livestatus';
import { DEAD_LINK_MESSAGE, guestLabel, guestSignInNote, guestStatusView } from './sharelink';
import type { GuestVisit } from './shareopen';

const IDLE_POLL_MS = 400;

/** Put the guest's board into the store (before anything renders), in this person's own theme. */
export function showGuestBoard(store: Store, guest: GuestVisit): void {
  const { board } = guest;
  for (const asset of board.assets) store.assets.put(asset);
  store.loadDocument(board.doc);
  store.setPrefs(board.prefs);
  // This person's theme: the one this browser showed last, else the system's; never the owner's.
  store.setTheme(recall().theme ?? osTheme());
}

export interface GuestBoardOptions {
  readonly app: App;
  readonly root: HTMLElement;
  readonly top: TopBar;
  /** The page's own client (no link token): signing in and creating an account. */
  readonly visit: Visit;
  readonly guest: GuestVisit;
  /** Every fresh read of the board's record (main.ts rebuilds the AI state from it). */
  onRecord?(record: BoardRecord): void;
}

export function mountGuestBoard(o: GuestBoardOptions): BoardView {
  const { app, root, top, visit, guest } = o;
  const { store } = app;
  const { info, board } = guest;
  const token = guest.api.linkToken ?? '';
  const boardId = board.meta.id;
  let leaving = false;
  document.documentElement.dataset.view = 'board';
  document.documentElement.dataset.guest = 'true';

  /** Run `fn` once no gesture, text edit or dialog would be interrupted by it. */
  const whenIdle = (fn: () => void): void => {
    if (!app.tools.isBusy() && store.editingId === null && !document.querySelector('[aria-modal="true"]')) fn();
    else setTimeout(() => whenIdle(fn), IDLE_POLL_MS);
  };

  // ------------------------------------------------------------ top left
  top.setName(board.meta.name || info.boardName);
  top.onRename(null);
  let role: ShareRole = board.meta.access.role === 'viewer' ? 'viewer' : 'editor';
  const badgeNote = h('span', { class: 'qwb-sr' });
  const badge = h(
    'span',
    { class: 'qwb-guest-badge' },
    icon('user', 14),
    h('span', { class: 'qwb-guest-badge-text', text: 'Guest' }),
    badgeNote,
  );
  const describe = (): void => {
    const text = guestLabel(role);
    badge.title = text;
    badgeNote.textContent = `. ${text}`;
  };
  describe();
  top.element.prepend(badge);

  // ------------------------------------------------------------ the status pill
  let live: LiveBoard | null = null;
  let view: StatusView = guestStatusView({ status: 'saving', message: '', mayEdit: role !== 'viewer', unsaved: false });
  const indicator = mountStatus(top.status, 'qwb-sync', () => {
    if (live?.status === 'gone') void showGone(live.message);
    else if (view.tone !== 'problem') app.toast(view.message || view.text);
    else {
      if (live?.message) app.toast(live.message, 'error');
      void live?.flush();
    }
  });
  const present = (): void => {
    if (!live) return;
    view = guestStatusView({ status: live.status, message: live.message, mayEdit: live.mayEdit, unsaved: live.unsaved });
    indicator(view);
  };

  // ------------------------------------------------------------ top right
  const peersSlot = h('div', { class: 'qwb-live-peers' });
  const signInBtn = h(
    'button',
    { type: 'button', class: 'btn qwb-guest-signin', 'aria-haspopup': 'dialog' },
    icon('user', 18),
    h('span', { class: 'btn-label', text: 'Sign in' }),
  );
  setTip(signInBtn, 'Sign in to keep this board in your account', undefined, 'bottom');
  signInBtn.addEventListener('click', () => void signIn());
  (root.querySelector('.export-wrap') ?? root).prepend(h('div', { class: 'qwb-live-bar' }, peersSlot, signInBtn));
  const entries: readonly MenuEntry[] = [{ label: 'Sign in…', icon: 'user', onSelect: () => void signIn() }];
  app.accountMenu = () => entries;

  // ------------------------------------------------------------ the engine
  let announced = '';
  const onStatus = (status: SyncStatus, message: string): void => {
    present();
    if ((status === 'toolarge' || status === 'failed') && message && message !== announced) {
      // 'toolarge' is also the owner's storage being full: the one time a guest hears about it.
      announced = message;
      app.toast(message, 'error');
    }
  };

  // A board that has a link is shared, so its record is live; should it not be, merge from what was read.
  const start = board.record.live ? board.record : mergeStart(board.record, board.record.data);
  live = openLiveBoard({
    app,
    root,
    api: guest.api,
    boardId,
    start,
    record: board.record,
    held: board.held,
    // The link is the only credential: whoever holds it is still "this person".
    verifyUser: async () => true,
    saveViews: false,
    peersSlot,
    onChange: present,
    onStatus,
    onName: (name) => top.setName(name),
    onRecord: (record) => {
      role = record.meta.access.role === 'viewer' ? 'viewer' : 'editor';
      describe();
      o.onRecord?.(record);
    },
    // For a guest, every way of losing the board (link deleted, board deleted, sharing turned off) is the link no longer working.
    onGone: () => whenIdle(() => void showGone(DEAD_LINK_MESSAGE)),
    onLostEdits: (message) => new Promise<void>((done) => whenIdle(() => void lostEditsDialog(root, message, () => app.actions.saveBoard()).finally(done))),
  });
  present();

  // ------------------------------------------------------------ access ended
  let goneShown = false;
  async function showGone(message: string): Promise<void> {
    if (goneShown || leaving) return;
    goneShown = true;
    const unsaved = live?.unsaved ?? false;
    const answer = await choiceDialog(root, {
      title: 'This board is not available any more',
      message: `${message} ${unsaved ? 'Your latest changes could not be saved: save a copy to a file to keep them.' : 'You can save a copy to a file before you go.'}`,
      choices: [
        { value: 'file', label: 'Save to a file' },
        { value: 'home', label: 'Go to the home page', kind: 'primary' },
      ],
      dismiss: 'home',
      className: 'qwb-gone-dialog',
    });
    if (answer === 'file') {
      app.actions.saveBoard();
      // The download starts before the page goes.
      await new Promise((r) => setTimeout(r, 1500));
    }
    leaving = true;
    // The dead link leaves the address (and the back button) with this board.
    showRoute(HOME, 'replace');
    location.reload();
  }

  // ------------------------------------------------------------ leaving, signing in
  /** Save what is on the board; ask before anything is lost. */
  async function saveOrConfirm(): Promise<boolean> {
    if (!live || !live.unsaved) return true;
    const busy = busyDialog(root, 'Saving…');
    let saved: boolean;
    try {
      saved = await live.flush();
    } finally {
      busy.close();
    }
    if (saved) return true;
    return app.confirm({
      title: 'Some changes are not saved',
      message: `${live.message || 'The server does not have them.'} If you continue they are lost.`,
      confirmLabel: 'Lose changes',
      danger: true,
    });
  }

  let signingIn = false;
  async function signIn(): Promise<void> {
    if (signingIn || leaving) return;
    signingIn = true;
    try {
      const user = await authDialog(root, visit.api, {
        signupAllowed: guest.signupAllowed,
        username: guest.username,
        intro: guestSignInNote(guest.signupAllowed, guest.signup),
      });
      if (!user) return;
      app.tools.cancelGesture();
      store.setEditing(null);
      if (!(await saveOrConfirm())) return;
      // The same address again: signed in now, it joins the board with the link (shareopen.ts).
      leaving = true;
      busyDialog(root, 'Opening the board in your account…');
      location.reload();
    } finally {
      signingIn = false;
    }
  }

  /** Before the address moves on (a link, the back button): save, or ask. */
  const leave = async (): Promise<boolean> => {
    app.tools.cancelGesture();
    store.setEditing(null);
    if (store.solve?.phase === 'working') app.actions.cancelSolve();
    const go = await saveOrConfirm();
    if (go) leaving = true;
    return go;
  };
  setMounted({ view: 'share', token }, leave);

  const flush = (): void => {
    void live?.flush();
  };
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') flush();
  });
  window.addEventListener('pagehide', flush);
  window.addEventListener('online', () => {
    if (live?.status === 'retrying') live.resume();
    flush();
  });
  window.addEventListener('beforeunload', (e) => {
    if (leaving || !live?.unsaved) return;
    flush();
    e.preventDefault();
    e.returnValue = '';
  });

  const unreachable = board.held.length - board.missing.length;
  if (unreachable > 0) app.toast(`${unreachable} file(s) could not be loaded. Reload to try again.`, 'error');
  if (board.dropped > 0) app.toast(`${board.dropped} item(s) on this board could not be read.`, 'error');
  // Through the store's note (main.ts), so that a first refused change does not say it a second time.
  if (!live.mayEdit) (store.onRefused ?? (() => app.toast(VIEW_ONLY_MESSAGE)))();

  return {
    // There is no home page for a guest (the Home button and menu entry are left out).
    goHome: () => undefined,
    openAccount: () => void signIn(),
  };
}
