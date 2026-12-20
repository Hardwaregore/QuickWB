/**
 * What the Admin section knows, shared by its parts (overview, approval queue,
 * people, settings, activity): the people and the overview as last loaded,
 * and every action on a person. An action updates the person's row and the
 * overview's figures as soon as the server answers, then asks for the
 * server's own figures in the background, so nothing is reloaded in full.
 *
 * Also the line under each person's name while something happens to them
 * ("Banning…", "Banned", a refusal), so the queue and the list say the same.
 * DOM-free (tested in tests/adminui.test.ts with a fake client).
 */
import type { UserRole } from '../../../server/protocol';
import type { AdminOverview, AdminUser, ServerSettings } from '../../../server/protocol-admin';
import type { AdminClient } from '../api-admin';
import { displayNameOf } from '../../ui/avatar';
import { activeAdminCount, reduce, refusalText, type AdminChange, type AdminState, type PersonAction } from './admin-model';

export type AdminRequest =
  | { readonly kind: 'approve' }
  | { readonly kind: 'deny' }
  | { readonly kind: 'ban'; readonly reason: string }
  | { readonly kind: 'unban' }
  | { readonly kind: 'role'; readonly role: UserRole }
  | { readonly kind: 'quota'; readonly bytes: number | null }
  | { readonly kind: 'signout' }
  | { readonly kind: 'delete' };

export interface RowNote {
  readonly text: string;
  readonly tone: 'busy' | 'ok' | 'problem';
}

export type AdminEvent =
  | { readonly kind: 'users' }
  | { readonly kind: 'overview' }
  | { readonly kind: 'row'; readonly userId: string }
  /** Something happened to a person who is no longer listed ("Deleted Ada’s account."). */
  | { readonly kind: 'notice'; readonly text: string; readonly tone: 'ok' | 'problem' };

export type RunResult = { readonly ok: true } | { readonly ok: false; readonly message: string };

export interface AdminStore {
  readonly state: AdminState;
  /** The people (asked once; again after reload()). */
  users(): Promise<readonly AdminUser[]>;
  overview(): Promise<AdminOverview>;
  /** Ask the server again for both. */
  reload(): Promise<void>;
  /** The overview again, quietly (a failure keeps the figures there are). */
  refreshOverview(): Promise<void>;
  subscribe(listener: (event: AdminEvent) => void): () => void;
  /** The line under a person's name, or null. */
  note(userId: string): RowNote | null;
  /**
   * Does `request` to `user`. With `quiet`, a refusal is only returned (a
   * dialog shows it) instead of also being written under the person's name.
   */
  run(user: AdminUser, request: AdminRequest, o?: { readonly quiet?: boolean }): Promise<RunResult>;
  saveSettings(patch: Partial<ServerSettings>): Promise<ServerSettings>;
  /** True after a change the activity log does not show yet; cleared by auditSeen(). */
  readonly auditStale: boolean;
  auditSeen(): void;
  activeAdmins(): number;
  dispose(): void;
}

const BUSY: Readonly<Record<AdminRequest['kind'], string>> = {
  approve: 'Approving…',
  deny: 'Turning down…',
  ban: 'Banning…',
  unban: 'Unbanning…',
  role: 'Saving…',
  quota: 'Saving the storage limit…',
  signout: 'Signing out…',
  delete: 'Deleting…',
};

function doneText(request: AdminRequest, name: string): string {
  switch (request.kind) {
    case 'approve':
      return 'Approved. They can sign in now.';
    case 'deny':
      return `Turned down ${name}’s request.`;
    case 'ban':
      return 'Banned and signed out everywhere.';
    case 'unban':
      return 'Unbanned. They can sign in again.';
    case 'role':
      return request.role === 'admin' ? 'Now an admin.' : 'No longer an admin.';
    case 'quota':
      return request.bytes === null ? 'Storage limit back to the default.' : 'Storage limit saved.';
    case 'signout':
      return 'Signed out everywhere.';
    case 'delete':
      return `Deleted ${name}’s account.`;
  }
}

/** The action a request is, for refusalText(). */
function actionOf(request: AdminRequest): PersonAction {
  switch (request.kind) {
    case 'role':
      return request.role === 'admin' ? 'make-admin' : 'remove-admin';
    case 'quota':
      return request.bytes === null ? 'quota-default' : 'quota';
    default:
      return request.kind;
  }
}

/** The failure's code and the server's own sentence, whatever shape it has. */
function failureOf(err: unknown): { code: string; message: string } {
  if (typeof err === 'object' && err !== null) {
    const e = err as { code?: unknown; message?: unknown };
    return { code: typeof e.code === 'string' ? e.code : '', message: typeof e.message === 'string' ? e.message : '' };
  }
  return { code: '', message: '' };
}

export interface AdminStoreOptions {
  readonly api: AdminClient;
  /** ctx.failed: true when the session ended (do nothing more). */
  failed(err: unknown): boolean;
  /** errorText(): a sentence for any other failure. */
  describe(err: unknown): string;
  /** How long an "it worked" line stays (ms). */
  readonly okFor?: number;
}

export function createAdminStore(o: AdminStoreOptions): AdminStore {
  let state: AdminState = { users: null, overview: null };
  let usersAsked: Promise<readonly AdminUser[]> | null = null;
  let overviewAsked: Promise<AdminOverview> | null = null;
  let overviewRun = 0;
  let auditStale = false;
  let disposed = false;
  const listeners = new Set<(event: AdminEvent) => void>();
  const notes = new Map<string, RowNote>();
  const timers = new Map<string, ReturnType<typeof setTimeout>>();

  const emit = (event: AdminEvent): void => {
    if (disposed) return;
    for (const l of [...listeners]) l(event);
  };
  const apply = (change: AdminChange): void => {
    const before = state;
    state = reduce(state, change);
    if (state.users !== before.users) emit({ kind: 'users' });
    if (state.overview !== before.overview) emit({ kind: 'overview' });
  };
  const setNote = (userId: string, note: RowNote | null): void => {
    const timer = timers.get(userId);
    if (timer !== undefined) clearTimeout(timer);
    timers.delete(userId);
    if (note) notes.set(userId, note);
    else notes.delete(userId);
    if (note?.tone === 'ok') {
      timers.set(
        userId,
        setTimeout(() => {
          timers.delete(userId);
          if (notes.get(userId) === note) {
            notes.delete(userId);
            emit({ kind: 'row', userId });
          }
        }, o.okFor ?? 4000),
      );
    }
    emit({ kind: 'row', userId });
  };

  const loadUsers = (): Promise<readonly AdminUser[]> => {
    const asked = o.api.users().then((users) => {
      if (usersAsked === asked) apply({ kind: 'users', users });
      return users;
    });
    usersAsked = asked;
    // A failed load can be tried again.
    asked.catch(() => {
      if (usersAsked === asked) usersAsked = null;
    });
    return asked;
  };
  const loadOverview = (): Promise<AdminOverview> => {
    const mine = ++overviewRun;
    const asked = o.api.overview().then((overview) => {
      if (mine === overviewRun) apply({ kind: 'overview', overview });
      return overview;
    });
    overviewAsked = asked;
    asked.catch(() => {
      if (overviewAsked === asked) overviewAsked = null;
    });
    return asked;
  };

  const store: AdminStore = {
    get state() {
      return state;
    },
    users: () => usersAsked ?? loadUsers(),
    overview: () => overviewAsked ?? loadOverview(),
    async reload() {
      await Promise.all([loadUsers(), loadOverview()]);
    },
    async refreshOverview() {
      try {
        await loadOverview();
      } catch {
        // The figures there are stay; the next change asks again.
      }
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    note: (userId) => notes.get(userId) ?? null,
    async run(user, request, opts = {}) {
      const name = displayNameOf(user);
      setNote(user.id, { text: BUSY[request.kind], tone: 'busy' });
      try {
        const api = o.api;
        let answer: AdminUser | null = null;
        switch (request.kind) {
          case 'approve':
            answer = await api.approve(user.id);
            break;
          case 'deny':
            await api.deny(user.id);
            break;
          case 'ban':
            answer = await api.ban(user.id, request.reason === '' ? undefined : request.reason);
            break;
          case 'unban':
            answer = await api.unban(user.id);
            break;
          case 'role':
            answer = await api.setRole(user.id, request.role);
            break;
          case 'quota':
            answer = await api.setQuota(user.id, request.bytes);
            break;
          case 'signout':
            await api.signOut(user.id);
            break;
          case 'delete':
            await api.deleteUser(user.id);
            break;
        }
        auditStale = true;
        if (request.kind === 'deny' || request.kind === 'delete') {
          setNote(user.id, null);
          apply({ kind: 'removed', userId: user.id });
          emit({ kind: 'notice', text: doneText(request, name), tone: 'ok' });
        } else {
          if (answer) apply({ kind: 'user', user: answer });
          setNote(user.id, { text: doneText(request, name), tone: 'ok' });
        }
        void store.refreshOverview();
        return { ok: true };
      } catch (err) {
        if (o.failed(err)) {
          setNote(user.id, null);
          return { ok: false, message: '' };
        }
        const { code } = failureOf(err);
        const message = refusalText(code, actionOf(request), name) ?? o.describe(err);
        if (code === 'not_found') {
          setNote(user.id, null);
          apply({ kind: 'removed', userId: user.id });
          emit({ kind: 'notice', text: message, tone: 'problem' });
          void store.refreshOverview();
        } else {
          setNote(user.id, opts.quiet ? null : { text: message, tone: 'problem' });
          // The list was out of date: bring it up to date (the note stays: it is keyed by id).
          if (code === 'wrong_state' || code === 'last_admin') void loadUsers().catch(() => undefined);
        }
        return { ok: false, message };
      }
    },
    async saveSettings(patch) {
      const settings = await o.api.updateSettings(patch);
      auditStale = true;
      apply({ kind: 'settings', settings });
      // The rows' limits follow the default.
      emit({ kind: 'users' });
      return settings;
    },
    get auditStale() {
      return auditStale;
    },
    auditSeen() {
      auditStale = false;
    },
    activeAdmins: () => activeAdminCount(state.users ?? []),
    dispose() {
      disposed = true;
      listeners.clear();
      for (const t of timers.values()) clearTimeout(t);
      timers.clear();
    },
  };
  return store;
}
