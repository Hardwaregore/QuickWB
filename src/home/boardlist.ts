/**
 * What the home page shows, worked out without the DOM (unit-tested): which
 * group a board goes in, the order inside a group, the search, "2 hours ago",
 * and what may be done with a board given the caller's access to it.
 *
 * A board of this browser (signed out) carries none of the sharing fields: it
 * is the user's own, private, and theirs to rename and delete.
 */
import { BOARD_NAME_MAX, type BoardAccessInfo, type OrgRef } from '../../server/protocol';
import { calendarDays } from '../account/page/format';

/** Somebody else, as the home page shows them (a PublicUser plus where their picture is). */
export interface HomePerson {
  readonly id: string;
  readonly username: string;
  /** '' = none set: the username is shown. */
  readonly displayName: string;
  /** Version of the profile picture; 0 = none. */
  readonly avatar: number;
  /** Where the picture is (api.avatarUrl); null = show the initial. */
  readonly avatarUrl: string | null;
}

export interface HomeBoard {
  readonly id: string;
  readonly name: string;
  /** ms since the epoch; 0 when unknown. */
  readonly updatedAt: number;
  /** What the caller may do with it. Absent: the user's own board (everything). */
  readonly access?: BoardAccessInfo;
  /** Whose board it is. Absent: the user's own. */
  readonly owner?: HomePerson;
  /** The organization it belongs to; absent or null for a personal board. */
  readonly org?: OrgRef | null;
  /** True when anyone but the owner can open it. Absent: false. */
  readonly shared?: boolean;
}

export type SortOrder = 'recent' | 'name';

export function toSortOrder(value: unknown): SortOrder {
  return value === 'name' ? 'name' : 'recent';
}

/** The user's own board (they are its owner). */
export function isMine(board: HomeBoard): boolean {
  return !board.access || board.access.role === 'owner';
}

export function mayManage(board: HomeBoard): boolean {
  return !board.access || board.access.manage;
}

export function viewOnly(board: HomeBoard): boolean {
  return board.access?.role === 'viewer';
}

// ------------------------------------------------------------------ groups

export type GroupKind = 'mine' | 'shared' | 'org';

export interface BoardGroup {
  /** 'mine', 'shared' or 'org:<id>'. */
  readonly key: string;
  readonly kind: GroupKind;
  readonly title: string;
  readonly boards: readonly HomeBoard[];
}

export const MINE_KEY = 'mine';
export const SHARED_KEY = 'shared';
export const MINE_TITLE = 'My boards';
export const SHARED_TITLE = 'Shared with me';

/**
 * Where a board is listed. An organization's boards are together, the user's
 * own ones included, when the user is there as the owner or through the
 * organization. Somebody invited by name to one board of an organization they
 * are not part of sees it under "Shared with me".
 */
export function groupKey(board: HomeBoard): string {
  const via = board.access?.via ?? 'owner';
  if (board.org && (via === 'org' || via === 'owner')) return `org:${board.org.id}`;
  return isMine(board) ? MINE_KEY : SHARED_KEY;
}

const byName = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

/** A new array: newest first, or by name ("Lecture 2" before "Lecture 10"). Ties fall back to the other order, then the id. */
export function sortBoards(boards: readonly HomeBoard[], order: SortOrder): HomeBoard[] {
  const recent = (a: HomeBoard, b: HomeBoard): number => b.updatedAt - a.updatedAt;
  const name = (a: HomeBoard, b: HomeBoard): number => byName.compare(a.name, b.name);
  const id = (a: HomeBoard, b: HomeBoard): number => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  const [first, second] = order === 'name' ? [name, recent] : [recent, name];
  return [...boards].sort((a, b) => first(a, b) || second(a, b) || id(a, b));
}

/**
 * The groups in the order they are shown: the user's own boards (always, also
 * when there are none: that is where a first board is offered), the ones shared
 * with them, then one per organization by name. Groups other than the first
 * are left out when empty.
 */
export function groupBoards(boards: readonly HomeBoard[], order: SortOrder): BoardGroup[] {
  const mine: HomeBoard[] = [];
  const shared: HomeBoard[] = [];
  const orgs = new Map<string, { title: string; boards: HomeBoard[] }>();
  for (const board of sortBoards(boards, order)) {
    const key = groupKey(board);
    if (key === MINE_KEY) mine.push(board);
    else if (key === SHARED_KEY) shared.push(board);
    else {
      const org = orgs.get(key) ?? { title: board.org?.name.trim() || 'Organization', boards: [] };
      org.boards.push(board);
      orgs.set(key, org);
    }
  }
  const groups: BoardGroup[] = [{ key: MINE_KEY, kind: 'mine', title: MINE_TITLE, boards: mine }];
  if (shared.length > 0) groups.push({ key: SHARED_KEY, kind: 'shared', title: SHARED_TITLE, boards: shared });
  const named = [...orgs].sort(([ka, a], [kb, b]) => byName.compare(a.title, b.title) || (ka < kb ? -1 : 1));
  for (const [key, org] of named) groups.push({ key, kind: 'org', title: org.title, boards: org.boards });
  return groups;
}

// ------------------------------------------------------------------ search

/** Lower case, without accents: "Résumé" is found by "resume". */
function fold(text: string): string {
  return text.normalize('NFKD').replace(/\p{M}+/gu, '').toLowerCase();
}

/** The words of a search; [] = no search. */
export function searchTerms(query: string): string[] {
  return fold(query).split(/\s+/).filter((term) => term !== '');
}

/** True when the board's name has every word, in any order. */
export function matchesSearch(board: Pick<HomeBoard, 'name'>, terms: readonly string[]): boolean {
  if (terms.length === 0) return true;
  const name = fold(board.name);
  return terms.every((term) => name.includes(term));
}

// ------------------------------------------------------------------ time

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

const plural = (n: number, unit: string): string => `${n} ${unit}${n === 1 ? '' : 's'} ago`;

/**
 * When a board was last changed, as people say it: "Just now", "5 minutes ago",
 * "2 hours ago", "Yesterday", "3 days ago", and the date from a week on (with
 * the year when it is another one). A time in the future (a clock that is off)
 * reads as now.
 */
export function relativeTime(then: number, now: number): string {
  if (!(then > 0)) return 'Not edited yet';
  const ago = Math.max(0, now - then);
  if (ago < MINUTE) return 'Just now';
  if (ago < HOUR) return plural(Math.floor(ago / MINUTE), 'minute');
  // Hours only within the same day, then calendar days: "Yesterday" is the day before today, as dates elsewhere say.
  const days = Math.max(0, calendarDays(then, now));
  if (days === 0) return plural(Math.floor(ago / HOUR), 'hour');
  if (days === 1) return 'Yesterday';
  if (days < 7) return plural(days, 'day');
  try {
    const sameYear = new Date(then).getFullYear() === new Date(now).getFullYear();
    return new Date(then).toLocaleDateString(undefined, sameYear ? { month: 'short', day: 'numeric' } : { month: 'short', day: 'numeric', year: 'numeric' });
  } catch {
    return '';
  }
}

/** The full date and time, for the tooltip. '' when unknown. */
export function exactTime(then: number): string {
  if (!(then > 0)) return '';
  try {
    return new Date(then).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
  } catch {
    return '';
  }
}

// ------------------------------------------------------------------ actions

export type CardAction = 'open' | 'rename' | 'share' | 'duplicate' | 'leave' | 'delete';

/** What the backend can do beyond the basics (its optional hooks). */
export interface CardHooks {
  readonly share: boolean;
  readonly duplicate: boolean;
  readonly leave: boolean;
}

/**
 * The actions a card offers, in menu order. Renaming, sharing and deleting
 * need the right to manage the board (its owner; an organization's admins).
 * Leaving is for people who were invited to the board: an owner deletes it
 * instead, and access through an organization is not given up board by board.
 */
export function cardActions(board: HomeBoard, hooks: CardHooks): CardAction[] {
  const manage = mayManage(board);
  const actions: CardAction[] = ['open'];
  if (manage) actions.push('rename');
  if (manage && hooks.share) actions.push('share');
  if (hooks.duplicate) actions.push('duplicate');
  if (hooks.leave && board.access?.via === 'member' && !isMine(board)) actions.push('leave');
  if (manage) actions.push('delete');
  return actions;
}

/** "Physics copy", then "Physics copy 2", ...: a name no listed board has, within the length limit. */
export function copyName(name: string, taken: Iterable<string>): string {
  const have = new Set(taken);
  const fit = (suffix: string): string => `${name.trim().slice(0, BOARD_NAME_MAX - suffix.length)}${suffix}`;
  let candidate = fit(' copy');
  for (let n = 2; have.has(candidate); n++) candidate = fit(` copy ${n}`);
  return candidate;
}
