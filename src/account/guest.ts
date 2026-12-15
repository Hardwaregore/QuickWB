/**
 * Signed out, with a server: the boards behave as without accounts (IndexedDB,
 * key in localStorage) plus a way to sign in, offered once by itself on the
 * first visit. After signing in, offers to copy this browser's boards (except
 * those whose very content is already there) and to move its API key into the
 * account, then reloads into account mode.
 */
import type { App } from '../app';
import type { User } from '../../server/protocol';
import { AssetStore } from '../core/assets';
import { defaultPrefs } from '../core/elements';
import { sanitizeDocument, sanitizeStyle } from '../core/serialize';
import type { Style, ThemeName, WBElement } from '../core/types';
import { freeName, isRecord, loadCatalog, openDb, readSnapshot } from '../home/localboards';
import { showRoute } from '../home/route';
import type { PersistenceInit } from '../io/persist';
import { forgetBrowserSolveSettings, loadSolveSettings } from '../solve/settings';
import type { MenuEntry } from '../ui/widgets';
import { errorText, type Api } from './api';
import { mountAccountButton, mountAccountNotice } from './chrome';
import { authDialog, busyDialog, choiceDialog } from './dialogs';
import { leaveHandoff } from './handoff';
import { hashText } from './hash';
import { clearPointer, firstVisit, readCopied, readPointer, writeCopied, writePointer } from './pointers';
import type { Startup } from './startup';
import { createCapture, uploadBoard, type BoardSource } from './transfer';

export const COPIED_BOARD_NAME = 'From this browser';

export type GuestStartup = Exclude<Startup, { kind: 'none' | 'user' }>;

/** A board of this browser that could be copied into an account. */
export interface CopySource {
  /** null: never named. */
  readonly name: string | null;
  readonly elements: () => readonly WBElement[];
  load(): Promise<BoardSource>;
}

export interface GuestHost {
  /** The board on screen; null on the home page. */
  readonly current: CopySource | null;
  /** Id of that board (it is left out of the other boards). */
  readonly currentId: string | null;
  /** Save what is on screen. */
  flush(): Promise<void>;
  /** Theme and tool settings a new account takes over. */
  look(): Promise<{ theme: ThemeName; prefs: Style }>;
}

export interface Guest {
  signIn(): Promise<void>;
  /** Show the sign-in dialog if this is the first visit of this browser. */
  prompt(): void;
  /** Say why this is not the account, when somebody was signed in before. */
  mountNotice(): void;
}

/** Names for the copies: their own, unnamed ones "From this browser", "From this browser 2", ... */
export function copyNames(names: readonly (string | null)[]): string[] {
  const taken = names.flatMap((n) => n ?? []);
  return names.map((name) => {
    if (name !== null) return name;
    const free = freeName(taken, COPIED_BOARD_NAME);
    taken.push(free);
    return free;
  });
}

/** The boards in this browser's database, except `skip`. Empty when there is no storage. */
async function storedBoards(skip: string | null): Promise<CopySource[]> {
  try {
    const db = await openDb();
    const { boards } = await loadCatalog(db);
    return boards
      .filter((b) => b.id !== skip)
      .map((board) => {
        const record = isRecord(board.record) ? board.record : {};
        const doc = sanitizeDocument(record.document);
        return {
          name: board.customName,
          elements: () => doc.elements,
          async load(): Promise<BoardSource> {
            const assets = new AssetStore();
            for (const asset of (await readSnapshot(db, board.id)).assets) assets.put(asset);
            return {
              toDocument: () => doc,
              prefs: sanitizeStyle(record.prefs, defaultPrefs()),
              theme: record.theme === 'dark' ? 'dark' : 'light',
              assets,
            };
          },
        };
      });
  } catch (err) {
    console.warn('Could not read the boards of this browser', err);
    return [];
  }
}

export function createGuest(root: HTMLElement, api: Api, startup: GuestStartup, host: GuestHost): Guest {
  const signupAllowed = startup.kind === 'offline' || startup.signupAllowed;
  const username = startup.kind === 'guest' ? undefined : startup.username;
  let open = false;

  /** Copy one board; undefined when the user gave up on it. */
  const copyOne = async (source: CopySource, name: string, print: string, title: string): Promise<{ id: string; skipped: number } | undefined> => {
    for (;;) {
      const busy = busyDialog(root, title);
      try {
        const { meta, skipped } = await uploadBoard(api, name, createCapture(await source.load())());
        busy.close();
        if (skipped === 0) writeCopied({ print, boardId: meta.id });
        return { id: meta.id, skipped };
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

  /** Offer to copy this browser's boards; returns the copy of the board on screen. */
  const copyBoards = async (user: User): Promise<string | undefined> => {
    const all = [...(host.current ? [host.current] : []), ...(await storedBoards(host.currentId))].filter(
      (b) => b.elements().length > 0,
    );
    if (all.length === 0) return undefined;
    // Sanitised, so that the same content reads the same after a reload.
    const prints = all.map((b) => hashText(`${user.id}\n${JSON.stringify(sanitizeDocument({ elements: b.elements() }).elements)}`));
    const before = readCopied();
    // Copied already, and the copy is still there: nothing to ask.
    const there = new Set(before.length > 0 ? (await api.listBoards().catch(() => [])).map((b) => b.id) : []);
    const names = copyNames(all.map((b) => b.name));
    const pending = all
      .map((source, i) => ({ source, name: names[i], print: prints[i] }))
      .filter((p) => !before.some((c) => c.print === p.print && there.has(c.boardId)));
    if (pending.length === 0) return undefined;
    const one = pending.length === 1;
    const answer = await choiceDialog(root, {
      title: one ? 'Copy this board to your account?' : `Copy ${pending.length} boards to your account?`,
      message: one
        ? 'This browser has a board of its own. Copy it, with its files, into your account as a new board? The copy here stays.'
        : 'This browser has boards of its own. Copy them, with their files, into your account as new boards? The copies here stay.',
      choices: [
        { value: 'no', label: 'Not now' },
        { value: 'yes', label: 'Copy to account', kind: 'primary' },
      ],
      dismiss: 'no',
    });
    if (answer === 'no') return undefined;
    let opened: string | undefined;
    let skipped = 0;
    for (const [i, p] of pending.entries()) {
      const title = one ? 'Copying your board…' : `Copying your boards… (${i + 1} of ${pending.length})`;
      const copy = await copyOne(p.source, p.name, p.print, title);
      if (!copy) continue;
      skipped += copy.skipped;
      if (p.source === host.current) opened = copy.id;
    }
    if (skipped > 0) {
      await choiceDialog(root, {
        title: 'Not everything was copied',
        message: `${skipped} file(s) could not be copied. They are still in this browser.`,
        choices: [{ value: 'ok', label: 'OK', kind: 'primary' }],
        dismiss: 'ok',
      });
    }
    return opened;
  };

  const moveKey = async (): Promise<void> => {
    const local = loadSolveSettings();
    if (!local.apiKey) return;
    let agreed = false;
    // Failures are asked about here: a toast would be gone with the reload that follows.
    for (;;) {
      try {
        const kept = await api.getSettings();
        if (kept?.apiKey) return;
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
        // The account's own choices (model, instructions, …) stay; only the key moves in.
        await api.putSettings(kept ? { ...kept, apiKey: local.apiKey } : local);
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

  const signIn = async (first = false): Promise<void> => {
    if (open) return;
    open = true;
    try {
      const user: User | null = await authDialog(root, api, {
        signupAllowed,
        username,
        ...(first
          ? {
              intro: 'Sign in to keep your boards on this server and open them on your other devices.',
              cancelLabel: 'Continue without signing in',
            }
          : {}),
      });
      if (!user) return;
      await host.flush();
      const pointer = readPointer();
      let boardId = pointer?.username === user.username ? pointer.boardId : undefined;
      // Signed in from here on: even a reload in the middle lands in the account.
      writePointer({ username: user.username, boardId });
      boardId = (await copyBoards(user)) ?? boardId;
      await moveKey();
      writePointer({ username: user.username, boardId });
      // A board that is new in the account takes on this one's look.
      leaveHandoff({ username: user.username, look: await host.look() });
      // The address names a board of this browser: the account chooses its own.
      if (host.current) showRoute({ view: 'board', id: null }, 'replace');
      location.reload();
    } finally {
      open = false;
    }
  };

  return {
    signIn: () => signIn(),
    prompt() {
      // Somebody who was signed in before knows where to sign in.
      if (firstVisit() && startup.kind === 'guest') void signIn(true);
    },
    mountNotice() {
      const what = host.current ? 'This is this browser’s own board' : 'These are this browser’s own boards';
      if (startup.kind === 'expired') {
        mountAccountNotice(root, {
          text: `Your session expired. ${what}, not your account.`,
          action: { label: 'Sign in', run: () => void signIn() },
          onDismiss: clearPointer,
        });
      } else if (startup.kind === 'offline') {
        mountAccountNotice(root, {
          text: `The server cannot be reached. ${what}, not your account.`,
          action: { label: 'Retry', run: () => location.reload() },
          // With no server here any more there is nothing left to remind of.
          onDismiss: () => {
            if (startup.serverGone) clearPointer();
          },
        });
      }
    },
  };
}

export function mountGuest(
  app: App,
  root: HTMLElement,
  api: Api,
  startup: GuestStartup,
  persisted: PersistenceInit | null,
): void {
  const { store } = app;
  const guest = createGuest(root, api, startup, {
    current: {
      name: persisted?.name ?? null,
      elements: () => store.elements,
      load: async () => store,
    },
    currentId: persisted?.boardId ?? null,
    flush: async () => persisted?.persistence.flush(),
    look: async () => ({ theme: store.theme, prefs: store.prefs }),
  });

  const entries: readonly MenuEntry[] = [{ label: 'Sign in…', icon: 'user', onSelect: () => void guest.signIn() }];
  app.accountMenu = () => entries;
  mountAccountButton(root, 'Sign in', () => void guest.signIn());
  guest.mountNotice();
  guest.prompt();
}
