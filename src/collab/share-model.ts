/**
 * What the Share dialog knows about one board while it is open, and the
 * things every part of it needs: the API, the caller, where nested dialogs go,
 * the status line, and "something changed" (which tells the app and, the first
 * time a private board becomes shared, the user).
 *
 * The parts (share-people.ts, share-links.ts, share-org.ts) read `state`,
 * change it with set(), and repaint in on() listeners.
 */
import type { BoardAccessInfo, OrgRef, PublicUser, User } from '../../server/protocol';
import type { BoardSharing, OrgDetail, OrgSummary } from '../../server/protocol-sharing';
import type { Api } from '../account/api';
import { becameShared, isShared } from './share-logic';

export type Loadable<T> =
  | { readonly kind: 'idle' }
  | { readonly kind: 'loading' }
  | { readonly kind: 'ready'; readonly value: T }
  | { readonly kind: 'failed'; readonly message: string };

export interface ShareState {
  readonly sharing: BoardSharing;
  /** The caller's access (BoardMeta.access): `manage` decides which dialog they get. */
  readonly access: BoardAccessInfo;
  readonly owner: PublicUser;
  /** The board's organization. */
  readonly org: OrgRef | null;
  /** Whether the board counted as shared (live) when last known. */
  readonly shared: boolean;
  /** The caller's organizations (only loaded for the board's owner). */
  readonly orgs: Loadable<readonly OrgSummary[]>;
  /** The board's organization in detail (members, policy), for its exceptions. */
  readonly orgDetail: Loadable<OrgDetail>;
}

export type StatusTone = 'info' | 'ok' | 'problem';

export interface ShareModel {
  readonly api: Api;
  readonly boardId: string;
  readonly boardName: string;
  readonly me: User;
  /** Nested dialogs (confirmations) are put in here, inside the Share dialog's own focus trap. */
  readonly host: HTMLElement;
  readonly state: ShareState;
  set(patch: Partial<ShareState>): void;
  /** Called after every set(). */
  on(listener: (state: ShareState) => void): void;
  /** The status line at the foot of the dialog. */
  say(text: string, tone?: StatusTone): void;
  /** After a change of who can open the board: tells the app, and once the user that the board saves live now. */
  changed(): void;
  /** Fetch who has access again (after a refusal that says the dialog is out of date). */
  reload(): Promise<void>;
  readonly isOwner: boolean;
}

export interface ModelHooks {
  readonly api: Api;
  readonly boardId: string;
  readonly boardName: string;
  readonly me: User;
  readonly host: HTMLElement;
  readonly initial: ShareState;
  say(text: string, tone?: StatusTone): void;
  /** The board has just become shared: say so once. */
  nowLive(): void;
  onChanged?(): void;
}

export function createModel(o: ModelHooks): ShareModel {
  let state = o.initial;
  const listeners: ((s: ShareState) => void)[] = [];
  let told = false;
  const model: ShareModel = {
    api: o.api,
    boardId: o.boardId,
    boardName: o.boardName,
    me: o.me,
    host: o.host,
    get state() {
      return state;
    },
    set(patch) {
      state = { ...state, ...patch };
      for (const fn of listeners) fn(state);
    },
    on(listener) {
      listeners.push(listener);
    },
    say: o.say,
    changed() {
      if (!told && becameShared(state.shared, state.sharing, state.org)) {
        told = true;
        o.nowLive();
      }
      // A board that became shared stays live until it is opened again; never "private" from here.
      if (!state.shared && isShared(state.sharing, state.org)) model.set({ shared: true });
      o.onChanged?.();
    },
    async reload() {
      try {
        const sharing = await o.api.sharing.get(o.boardId);
        model.set({ sharing });
      } catch {
        // The change itself already said what went wrong.
      }
    },
    get isOwner() {
      return state.owner.id === o.me.id;
    },
  };
  return model;
}
