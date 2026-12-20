/**
 * The board view's share of the navigation: the Home button and save status at
 * the top left, leaving the board (save first, ask when something would be
 * lost) and remembering the view.
 */
import type { App } from '../app';
import type { SignedInControls } from '../account/signedin';
import { endExport } from '../io/export';
import type { PersistenceInit } from '../io/persist';
import { ACCOUNT, HOME, rememberView, setMounted, showRoute, type Route } from './route';
import { mountLocalStatus, type TopBar } from './topbar';

export interface BoardViewOptions {
  readonly app: App;
  readonly top: TopBar;
  /** Signed in. */
  readonly account: SignedInControls | null;
  /** Signed out: the browser's autosave (null when it could not start). */
  readonly persisted: PersistenceInit | null;
  /** The board that was opened. */
  readonly boardId: string | null;
}

export interface BoardView {
  /** Save and show the home page. */
  goHome(): void;
  /** Save and show the account page (at `section`, e.g. 'ai' for the Solve settings; default its first). */
  openAccount(section?: string): void;
}

export function mountBoardView({ app, top, account, persisted, boardId }: BoardViewOptions): BoardView {
  const { store } = app;
  const route: Route = { view: 'board', id: boardId };

  if (!account && persisted) {
    top.setName(persisted.name ?? '');
    const { rename } = persisted;
    if (rename) top.onRename((name) => rename(name));
    mountLocalStatus(top.status, persisted.persistence, persisted.otherTabOpen, app.toast);
    // The other tab closed: this one saves now.
    if (persisted.otherTabOpen) {
      void persisted.autosaving.then(() => {
        top.status.replaceChildren();
        mountLocalStatus(top.status, persisted.persistence, false, app.toast);
      });
    }
  }

  /** Finish what is going on, save, and ask before anything is lost. */
  const leaveBoard = async (): Promise<boolean> => {
    app.tools.cancelGesture();
    store.setEditing(null);
    if (store.mode === 'export') endExport(store);
    if (store.solve?.phase === 'working') {
      const stop = await app.confirm({
        title: 'Stop solving?',
        message: 'The answer has not arrived yet and is lost if you leave this board.',
        confirmLabel: 'Leave anyway',
        danger: true,
      });
      if (!stop) return false;
    }
    if (account) return account.leaveBoard();
    app.actions.cancelSolve();
    await persisted?.persistence.ensureSaved();
    const unsaved = persisted ? persisted.persistence.unsaved : store.canUndo;
    if (!unsaved) return true;
    return app.confirm({
      title: 'Some changes are not saved',
      message: persisted?.otherTabOpen
        ? 'This board is open in another tab, so changes made here are not saved. If you continue they are lost.'
        : 'This browser could not store them. If you continue they are lost; save the board to a file to keep them.',
      confirmLabel: 'Lose changes',
      danger: true,
    });
  };

  let going = false;
  const goTo = (next: Route): void => {
    if (going) return;
    going = true;
    void leaveBoard()
      .then((go) => {
        if (!go) return;
        showRoute(next, 'push');
        location.reload();
      })
      .catch((err: unknown) => {
        console.error('Could not leave the board', err);
        app.toast('Could not save the board.', 'error');
      })
      .finally(() => {
        going = false;
      });
  };

  setMounted(route, leaveBoard);
  document.documentElement.dataset.view = 'board';

  const remember = (): void => rememberView(route, store.theme);
  remember();
  store.subscribe((changed) => {
    if (changed.has('theme')) remember();
  });
  // Once more when the tab closes: the tab closed last decides where the site opens.
  window.addEventListener('pagehide', remember);

  return { goHome: () => goTo(HOME), openAccount: (section) => goTo(section ? { view: 'account', section } : ACCOUNT) };
}
