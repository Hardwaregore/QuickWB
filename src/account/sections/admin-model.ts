/**
 * The Admin section's logic, without the DOM (sections/admin*.ts draw it):
 * searching and sorting people, how much of their storage each uses, which
 * actions a person's row offers (and why some are not offered), the
 * overview's figures after a change, the sign-up form's validation, and the
 * plain sentences for refusals and for the audit log. Tested in
 * tests/adminui.test.ts.
 */
import type { SignupMode } from '../../../server/protocol';
import type { AdminOverview, AdminUser, AuditEntry, ServerSettings, ServerStats } from '../../../server/protocol-admin';
import { displayNameOf } from '../../ui/avatar';
import { formatBytes, formatDay } from '../page/format';

// ------------------------------------------------------------------ people

export type PeopleSort = 'name' | 'storage' | 'seen';

/** Lower case, without accents and surrounding space: "Zoë " finds "zoe". */
export function fold(text: string): string {
  return text.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim();
}

/** True when every word of `query` is in the person's display name or username. */
export function matchesQuery(user: Pick<AdminUser, 'username' | 'displayName'>, query: string): boolean {
  const words = fold(query).replace(/^@/, '').split(/\s+/).filter(Boolean);
  if (words.length === 0) return true;
  const hay = `${fold(user.displayName)} ${fold(user.username)}`;
  return words.every((w) => hay.includes(w));
}

const collator = typeof Intl !== 'undefined' ? new Intl.Collator(undefined, { sensitivity: 'base', numeric: true }) : null;
const byName = (a: AdminUser, b: AdminUser): number => {
  const an = displayNameOf(a);
  const bn = displayNameOf(b);
  return (collator ? collator.compare(an, bn) : an.localeCompare(bn)) || a.username.localeCompare(b.username);
};

/**
 * A sorted copy. 'storage': most first (who uses the most is the question an
 * admin comes with); 'seen': most recent first, never-seen last; 'name': A to Z.
 * Ties fall back to the name, so the order never jumps between renders.
 */
export function sortPeople(users: readonly AdminUser[], sort: PeopleSort): AdminUser[] {
  const copy = [...users];
  if (sort === 'storage') copy.sort((a, b) => b.storageBytes - a.storageBytes || byName(a, b));
  else if (sort === 'seen') copy.sort((a, b) => b.lastSeen - a.lastSeen || byName(a, b));
  else copy.sort(byName);
  return copy;
}

/** The rows the people list shows. */
export function visiblePeople(users: readonly AdminUser[], view: { readonly query: string; readonly sort: PeopleSort }): AdminUser[] {
  return sortPeople(
    users.filter((u) => matchesQuery(u, view.query)),
    view.sort,
  );
}

/** "12 people", "3 of 12 people". */
export function peopleCount(shown: number, total: number): string {
  const noun = (n: number): string => (n === 1 ? 'person' : 'people');
  return shown === total ? `${total} ${noun(total)}` : `${shown} of ${total} ${noun(total)}`;
}

// ------------------------------------------------------------------ storage

export interface StorageUse {
  readonly used: number;
  /** The limit that applies: their own, else the server default; null while the default is not known. */
  readonly limit: number | null;
  /** They have a limit of their own. */
  readonly own: boolean;
  /** 0..1 of the limit; 1 for a limit of 0 (nothing more fits). */
  readonly ratio: number;
  readonly level: 'ok' | 'near' | 'full';
  /** "182 MB of 2 GB", "182 MB" without a known limit. */
  readonly text: string;
  /** For screen readers: "182 MB of 2 GB, own limit, 9%". */
  readonly spoken: string;
}

/** How much of their limit someone uses. A limit of 0 means nothing fits (it is not "no limit"). */
export function storageUse(user: Pick<AdminUser, 'storageBytes' | 'quotaBytes'>, defaultQuota: number | null): StorageUse {
  const used = Math.max(0, user.storageBytes);
  const own = user.quotaBytes !== null;
  const limit = user.quotaBytes ?? defaultQuota;
  if (limit === null) {
    return { used, limit: null, own, ratio: 0, level: 'ok', text: formatBytes(used), spoken: `${formatBytes(used)} used` };
  }
  const ratio = limit <= 0 ? 1 : Math.min(1, used / limit);
  const level = used >= limit ? 'full' : ratio >= 0.85 ? 'near' : 'ok';
  const whole = Math.floor(ratio * 100);
  const percent = used > 0 && whole < 1 ? 'under 1%' : `${whole}%`;
  const text = `${formatBytes(used)} of ${formatBytes(limit)}`;
  return { used, limit, own, ratio, level, text, spoken: `${text}${own ? ', own limit' : ''}, ${percent}` };
}

/** The one who stores the most, or null when nobody stores anything. */
export function biggestUser(users: readonly AdminUser[]): AdminUser | null {
  let top: AdminUser | null = null;
  for (const u of users) if (u.storageBytes > 0 && (!top || u.storageBytes > top.storageBytes)) top = u;
  return top;
}

// ------------------------------------------------------------------ actions

export type PersonAction = 'approve' | 'deny' | 'make-admin' | 'remove-admin' | 'quota' | 'quota-default' | 'signout' | 'ban' | 'unban' | 'delete';

export interface PersonActions {
  /** In menu order. */
  readonly actions: readonly PersonAction[];
  /** Why the usual destructive actions are missing (the admin's own row), or ''. */
  readonly withheld: string;
}

/**
 * What a person's row offers, from their state and the contract's guards: no
 * ban, delete or demotion of oneself ('self'), none that would leave the
 * server without an active admin ('last_admin'), approve / deny only while
 * pending and unban only while banned ('wrong_state').
 */
export function personActions(user: AdminUser, me: string, activeAdmins: number): PersonActions {
  const self = user.id === me;
  if (user.status === 'pending') return { actions: self ? [] : ['approve', 'deny'], withheld: '' };
  const quota: PersonAction[] = user.quotaBytes === null ? ['quota'] : ['quota', 'quota-default'];
  if (self) {
    return {
      actions: quota,
      withheld:
        user.role === 'admin' && activeAdmins <= 1
          ? 'This is you, the only admin. Another admin would have to ban, delete or demote this account; make someone else an admin first.'
          : 'This is you. Another admin has to ban, delete or demote this account.',
    };
  }
  const lastAdmin = user.role === 'admin' && user.status === 'active' && activeAdmins <= 1;
  if (user.status === 'banned') return { actions: ['unban', ...quota, 'delete'], withheld: '' };
  const role: PersonAction[] = user.role === 'admin' ? (lastAdmin ? [] : ['remove-admin']) : ['make-admin'];
  return {
    actions: [...role, ...quota, 'signout', ...(lastAdmin ? [] : (['ban', 'delete'] as const))],
    withheld: lastAdmin ? 'The only admin cannot be banned, deleted or demoted. Make someone else an admin first.' : '',
  };
}

export function activeAdminCount(users: readonly AdminUser[]): number {
  return users.filter((u) => u.role === 'admin' && u.status === 'active').length;
}

/** The server's refusal of an action on `name`, in plain words; null when the code is not one of the admin guards. */
export function refusalText(code: string, action: PersonAction, name: string): string | null {
  switch (code) {
    case 'self':
      if (action === 'delete') return 'You cannot delete your own account here. Use Danger zone in your own account.';
      if (action === 'ban') return 'You cannot ban your own account.';
      if (action === 'remove-admin') return 'You cannot remove your own admin role.';
      return 'You cannot do that to your own account.';
    case 'last_admin':
      return `${name} is the only admin of this server. Make someone else an admin first.`;
    case 'wrong_state':
      if (action === 'approve' || action === 'deny') return `${name} is no longer waiting for approval. The list has been brought up to date.`;
      if (action === 'unban') return `${name} is not banned any more. The list has been brought up to date.`;
      return `${name}’s account changed meanwhile. The list has been brought up to date.`;
    case 'not_found':
      return `${name}’s account no longer exists.`;
    case 'forbidden':
      return 'You are no longer an admin of this server.';
    default:
      return null;
  }
}

// ------------------------------------------------------------------ overview after a change

/**
 * The overview's figures right after `before` became `after` (null: the
 * account is gone), until the server's own figures arrive.
 */
export function adjustStats(stats: ServerStats, before: AdminUser, after: AdminUser | null): ServerStats {
  const n = (u: AdminUser | null, status: AdminUser['status']): number => (u?.status === status ? 1 : 0);
  return {
    ...stats,
    users: Math.max(0, stats.users - (after ? 0 : 1)),
    pending: Math.max(0, stats.pending - n(before, 'pending') + n(after, 'pending')),
    banned: Math.max(0, stats.banned - n(before, 'banned') + n(after, 'banned')),
    boards: Math.max(0, stats.boards - before.boards + (after?.boards ?? 0)),
    storageBytes: Math.max(0, stats.storageBytes - before.storageBytes + (after?.storageBytes ?? 0)),
  };
}

export interface AdminState {
  readonly users: readonly AdminUser[] | null;
  readonly overview: AdminOverview | null;
}

export type AdminChange =
  | { readonly kind: 'users'; readonly users: readonly AdminUser[] }
  | { readonly kind: 'overview'; readonly overview: AdminOverview }
  | { readonly kind: 'settings'; readonly settings: ServerSettings }
  | { readonly kind: 'user'; readonly user: AdminUser }
  | { readonly kind: 'removed'; readonly userId: string };

/** The state after one change. A changed or removed person also moves the overview's figures. */
export function reduce(state: AdminState, change: AdminChange): AdminState {
  switch (change.kind) {
    case 'users':
      return { ...state, users: change.users };
    case 'overview':
      return { ...state, overview: change.overview };
    case 'settings':
      return { ...state, overview: state.overview ? { ...state.overview, settings: change.settings } : null };
    case 'user': {
      const before = state.users?.find((u) => u.id === change.user.id) ?? null;
      const users = state.users ? (before ? state.users.map((u) => (u.id === change.user.id ? change.user : u)) : [change.user, ...state.users]) : null;
      const overview = state.overview && before ? { ...state.overview, stats: adjustStats(state.overview.stats, before, change.user) } : state.overview;
      return { users, overview };
    }
    case 'removed': {
      const before = state.users?.find((u) => u.id === change.userId) ?? null;
      if (!before) return state;
      return {
        users: state.users!.filter((u) => u.id !== change.userId),
        overview: state.overview ? { ...state.overview, stats: adjustStats(state.overview.stats, before, null) } : null,
      };
    }
  }
}

// ------------------------------------------------------------------ sign-up settings

export const SIGNUP_LABELS: Readonly<Record<SignupMode, string>> = {
  open: 'Open',
  approval: 'Requires approval',
  closed: 'Closed',
};

export const SIGNUP_HINTS: Readonly<Record<SignupMode, string>> = {
  open: 'Anyone who can reach this server can create an account and use it at once.',
  approval: 'Anyone can ask for an account, and it works once an admin approves it.',
  closed: 'Nobody can create an account. The accounts that exist keep working.',
};

export type WholeNumber = { readonly kind: 'value'; readonly value: number } | { readonly kind: 'invalid'; readonly reason: string };

/** The number of accounts as typed: a whole number, 0 or more. */
export function parseWholeNumber(text: string): WholeNumber {
  const clean = text.trim().replace(/[\s,._’']/g, '');
  if (clean === '') return { kind: 'invalid', reason: 'Enter a number.' };
  if (!/^\d+$/.test(clean)) return { kind: 'invalid', reason: 'Enter a whole number, such as 20.' };
  const value = Number(clean);
  if (!Number.isSafeInteger(value)) return { kind: 'invalid', reason: 'That number is too large.' };
  return { kind: 'value', value };
}

/** Only what differs from `current`; null when nothing does. */
export function settingsPatch(current: ServerSettings, draft: ServerSettings): Partial<ServerSettings> | null {
  const patch: { -readonly [K in keyof ServerSettings]?: ServerSettings[K] } = {};
  if (draft.signup !== current.signup) patch.signup = draft.signup;
  if (draft.maxUsers !== current.maxUsers) patch.maxUsers = draft.maxUsers;
  if (draft.defaultQuotaBytes !== current.defaultQuotaBytes) patch.defaultQuotaBytes = draft.defaultQuotaBytes;
  return Object.keys(patch).length > 0 ? patch : null;
}

/** The stored settings in one line, after a save: "Requires approval, up to 30 accounts, 5 GB each." */
export function settingsSummary(s: ServerSettings): string {
  const accounts = s.maxUsers === 1 ? '1 account' : `${s.maxUsers} accounts`;
  return `${SIGNUP_LABELS[s.signup]}, up to ${accounts}, ${formatBytes(s.defaultQuotaBytes)} each.`;
}

// ------------------------------------------------------------------ time

const sameDay = (a: Date, b: Date): boolean => a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();

/** "Today at 14:05", "Yesterday at 9:12", "12 March 2026 at 14:05": when something happened, to the minute. */
export function formatWhen(ms: number, now: number, locale?: string): string {
  if (!Number.isFinite(ms) || ms <= 0) return '';
  const at = new Date(ms);
  let time: string;
  try {
    time = new Intl.DateTimeFormat(locale, { hour: 'numeric', minute: '2-digit' }).format(at);
  } catch {
    time = at.toISOString().slice(11, 16);
  }
  const today = new Date(now);
  const yesterday = new Date(now);
  yesterday.setDate(yesterday.getDate() - 1);
  if (sameDay(at, today)) return `Today at ${time}`;
  if (sameDay(at, yesterday)) return `Yesterday at ${time}`;
  return `${formatDay(ms, locale)} at ${time}`;
}

// ------------------------------------------------------------------ the audit log in sentences

export type AuditKind = 'approve' | 'deny' | 'ban' | 'unban' | 'role' | 'quota' | 'signout' | 'delete' | 'settings' | 'signup' | 'admin' | 'other';

export interface AuditLine {
  readonly kind: AuditKind;
  readonly text: string;
}

const SETTING_NAMES: Readonly<Record<string, string>> = {
  signup: 'sign-up',
  maxUsers: 'the account limit',
  defaultQuotaBytes: 'the default storage per person',
};

function settingValue(key: string, value: string): string {
  if (key === 'signup') return (SIGNUP_LABELS as Record<string, string>)[value]?.toLowerCase() ?? value;
  if (key === 'defaultQuotaBytes' && /^\d+$/.test(value)) return formatBytes(Number(value));
  return value;
}

/**
 * One audit entry as a sentence: who did what to whom. `nameOf` turns a
 * username into what the page calls that person (their display name while
 * the account exists).
 */
export function auditLine(entry: AuditEntry, nameOf: (username: string) => string): AuditLine {
  const actor = entry.actor === 'server' || entry.actor === '' ? 'The server' : nameOf(entry.actor);
  const target = entry.target ? nameOf(entry.target) : 'someone';
  const whose = `${target}’s`;
  switch (entry.action) {
    case 'user.approve':
      return { kind: 'approve', text: `${actor} approved ${whose} account.` };
    case 'user.deny':
      return { kind: 'deny', text: `${actor} turned down ${whose} request for an account.` };
    case 'user.ban':
      return { kind: 'ban', text: entry.detail ? `${actor} banned ${target}. Reason: “${entry.detail}”` : `${actor} banned ${target}.` };
    case 'user.unban':
      return { kind: 'unban', text: `${actor} unbanned ${target}.` };
    case 'user.role':
      return { kind: 'role', text: entry.detail === 'admin' ? `${actor} made ${target} an admin.` : `${actor} removed ${target} as an admin.` };
    case 'user.quota':
      return {
        kind: 'quota',
        text:
          entry.detail === 'default' || entry.detail === ''
            ? `${actor} set ${whose} storage limit back to the server default.`
            : /^\d+$/.test(entry.detail)
              ? `${actor} set ${whose} storage limit to ${formatBytes(Number(entry.detail))}.`
              : `${actor} changed ${whose} storage limit.`,
      };
    case 'user.signout':
      return { kind: 'signout', text: `${actor} signed ${target} out everywhere.` };
    case 'user.delete':
      return { kind: 'delete', text: `${actor} deleted ${whose} account.` };
    case 'user.register_pending':
      return { kind: 'signup', text: `${target} asked for an account.` };
    case 'admin.first':
      return { kind: 'admin', text: `${target} made the first account on this server and became its admin.` };
    case 'admin.listed':
      return { kind: 'admin', text: `${target} became an admin because the server’s list of admins names them.` };
    case 'settings.update': {
      const name = SETTING_NAMES[entry.target] ?? entry.target;
      const [from, to] = entry.detail.split(' -> ');
      if (from !== undefined && to !== undefined) {
        return { kind: 'settings', text: `${actor} set ${name} to ${settingValue(entry.target, to)} (it was ${settingValue(entry.target, from)}).` };
      }
      return { kind: 'settings', text: `${actor} changed ${name}.` };
    }
    default:
      return { kind: 'other', text: `${actor}: ${entry.action}${entry.target ? `, ${target}` : ''}${entry.detail ? ` (${entry.detail})` : ''}.` };
  }
}
