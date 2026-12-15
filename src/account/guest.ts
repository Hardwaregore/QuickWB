/**
 * Signed out, with a server: the board behaves as without accounts (IndexedDB,
 * key in localStorage) plus a way to sign in. After signing in, offers to copy
 * this browser's board (unless that very content is already there) and to move
 * its API key into the account, then reloads into account mode.
 */
import type { App } from '../app';
import type { User } from '../../server/protocol';
import { sanitizeDocument } from '../core/serialize';
import type { PersistenceInit } from '../io/persist';
import { forgetBrowserSolveSettings, loadSolveSettings } from '../solve/settings';
import type { MenuEntry } from '../ui/widgets';
import { errorText, type Api } from './api';
import { mountAccountButton, mountAccountNotice } from './chrome';
import { authDialog, busyDialog, choiceDialog } from './dialogs';
import { leaveHandoff } from './handoff';
import { hashText } from './hash';
import { clearPointer, readCopied, readPointer, writeCopied, writePointer } from './pointers';
import type { Startup } from './startup';
import { createCapture, uploadBoard } from './transfer';

export const COPIED_BOARD_NAME = 'From this browser';

export function mountGuest(
  app: App,
  root: HTMLElement,
  api: Api,
  startup: Exclude<Startup, { kind: 'none' | 'user' }>,
  persisted: PersistenceInit | null,
): void {
  const signupAllowed = startup.kind === 'offline' || startup.signupAllowed;
  const username = startup.kind === 'guest' ? undefined : startup.username;
  let open = false;

  /** Copy the board on screen into the account; returns the new board's id. */
  const copyBoard = async (user: User): Promise<string | undefined> => {
    if (app.store.elements.length === 0) return undefined;
    // Sanitised, so that the same content reads the same after a reload.
    const print = hashText(`${user.id}\n${JSON.stringify(sanitizeDocument(app.store.toDocument()).elements)}`);
    const before = readCopied();
    if (before?.print === print) {
      // Copied already, and the copy is still there: nothing to ask.
      const boards = await api.listBoards().catch(() => []);
      if (boards.some((b) => b.id === before.boardId)) return undefined;
    }
    const answer = await choiceDialog(root, {
      title: 'Copy this board to your account?',
      message: 'This browser has a board of its own. Copy it, with its files, into your account as a new board? The copy here stays.',
      choices: [
        { value: 'no', label: 'Not now' },
        { value: 'yes', label: 'Copy to account', kind: 'primary' },
      ],
      dismiss: 'no',
    });
    if (answer === 'no') return undefined;
    for (;;) {
      const busy = busyDialog(root, 'Copying your board…');
      try {
        const { meta, skipped } = await uploadBoard(api, COPIED_BOARD_NAME, createCapture(app.store)());
        busy.close();
        if (skipped === 0) writeCopied({ print, boardId: meta.id });
        if (skipped > 0) {
          await choiceDialog(root, {
            title: 'Not everything was copied',
            message: `${skipped} file(s) could not be copied. They are still in this browser’s board.`,
            choices: [{ value: 'ok', label: 'OK', kind: 'primary' }],
            dismiss: 'ok',
          });
        }
        return meta.id;
      } catch (err) {
        busy.close();
        const retry = await choiceDialog(root, {
          title: 'Could not copy the board',
          message: `${errorText(err)} The board is still in this browser.`,
          choices: [
            { value: 'skip', label: 'Skip' },
            { value: 'retry', label: 'Try again', kind: 'primary' },
          ],
          dismiss: 'skip',
        });
        if (retry === 'skip') return undefined;
      }
    }
  };

  const moveKey = async (): Promise<void> => {
    const local = loadSolveSettings();
    if (!local.apiKey) return;
    let agreed = false;
    // Failures are asked about here: a toast would be gone with the reload that follows.
    for (;;) {
      try {
        if ((await api.getSettings())?.apiKey) return;
        if (!agreed) {
          const answer = await choiceDialog(root, {
            title: 'Move your API key to your account?',
            message: 'It is stored encrypted on the server and removed from this browser.',
            choices: [
              { value: 'no', label: 'Keep it here' },
              { value: 'yes', label: 'Move to account', kind: 'primary' },
            ],
            dismiss: 'no',
          });
          if (answer === 'no') return;
          agreed = true;
        }
        await api.putSettings({ apiKey: local.apiKey, model: local.model });
        forgetBrowserSolveSettings();
        return;
      } catch (err) {
        const retry = await choiceDialog(root, {
          title: 'Could not move your API key',
          message: `${errorText(err)} The key is still stored in this browser, not in your account.`,
          choices: [
            { value: 'skip', label: 'Leave it here' },
            { value: 'retry', label: 'Try again', kind: 'primary' },
          ],
          dismiss: 'skip',
        });
        if (retry === 'skip') return;
      }
    }
  };

  const signIn = async (): Promise<void> => {
    if (open) return;
    open = true;
    try {
      const user: User | null = await authDialog(root, api, { signupAllowed, username });
      if (!user) return;
      await persisted?.persistence.flush();
      const pointer = readPointer();
      let boardId = pointer?.username === user.username ? pointer.boardId : undefined;
      // Signed in from here on: even a reload in the middle lands in the account.
      writePointer({ username: user.username, boardId });
      boardId = (await copyBoard(user)) ?? boardId;
      await moveKey();
      writePointer({ username: user.username, boardId });
      // A board that is new in the account takes on this one's look.
      leaveHandoff({ username: user.username, look: { theme: app.store.theme, prefs: app.store.prefs } });
      location.reload();
    } finally {
      open = false;
    }
  };

  const entries: readonly MenuEntry[] = [{ label: 'Sign in…', icon: 'user', onSelect: () => void signIn() }];
  app.accountMenu = () => entries;
  mountAccountButton(root, 'Sign in', () => void signIn());

  if (startup.kind === 'expired') {
    mountAccountNotice(root, {
      text: 'Your session expired. This is this browser’s own board, not your account.',
      action: { label: 'Sign in', run: () => void signIn() },
      onDismiss: clearPointer,
    });
  } else if (startup.kind === 'offline') {
    mountAccountNotice(root, {
      text: 'The server cannot be reached. This is this browser’s own board, not your account.',
      action: { label: 'Retry', run: () => location.reload() },
      // With no server here any more there is nothing left to remind of.
      onDismiss: () => {
        if (startup.serverGone) clearPointer();
      },
    });
  }
}
