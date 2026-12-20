/**
 * Where on the account page the address points: `#account/<section>/<more...>`.
 * The first part names the section (sections/index.ts); what follows belongs to
 * that section (an organization's id, a tab). The first section needs no name:
 * it is plain `#account`. DOM-free.
 *
 * Moving between sections adds history entries, so the browser's back button
 * walks back through them. Each entry remembers how many section moves lie
 * between it and the entry the page was opened from (DEPTH_KEY in
 * history.state): the page's own Back then leaves in one step. An entry the
 * browser made by itself (an address typed by hand, a plain link) carries no
 * such mark until the page gives it one.
 */
import { hashFor, parseHash } from '../../home/route';

export interface AccountPath {
  /** The section's id; null = the first section. */
  readonly section: string | null;
  /** What is below the section; [] for the section itself. */
  readonly rest: readonly string[];
}

export const ROOT_PATH: AccountPath = { section: null, rest: [] };

/** The path a hash names, or null when the hash is not the account page's. */
export function pathOfHash(hash: string): AccountPath | null {
  const route = parseHash(hash);
  if (route?.view !== 'account') return null;
  const [section, ...rest] = (route.section ?? '').split('/').filter((part) => part !== '');
  return section === undefined ? ROOT_PATH : { section, rest };
}

/**
 * The hash of a path. `first` is the id of the first section: it is left out
 * when nothing follows it, so the page's plain address stays `#account`.
 */
export function hashOfPath(path: AccountPath, first: string | null = null): string {
  const parts = path.section === null || (path.section === first && path.rest.length === 0) ? [] : [path.section, ...path.rest];
  return hashFor(parts.length === 0 ? { view: 'account' } : { view: 'account', section: parts.join('/') });
}

export function samePath(a: AccountPath, b: AccountPath): boolean {
  return a.section === b.section && a.rest.length === b.rest.length && a.rest.every((part, i) => part === b.rest[i]);
}

export const DEPTH_KEY = 'qwbAccountDepth';

function markOf(state: unknown): unknown {
  return typeof state === 'object' && state !== null ? (state as Record<string, unknown>)[DEPTH_KEY] : undefined;
}

/** Whether a history entry carries the page's mark (false for one the browser made by itself). */
export function isMarked(state: unknown): boolean {
  const depth = markOf(state);
  return typeof depth === 'number' && Number.isSafeInteger(depth) && depth >= 0 && depth < 10_000;
}

/** How many section moves a history entry is away from the one the page was opened from; 0 without a mark. */
export function depthOf(state: unknown): number {
  return isMarked(state) ? (markOf(state) as number) : 0;
}

/** The history.state of an entry `depth` section moves from the one the page was opened from. */
export function markAt(depth: number): Record<string, number> {
  return { [DEPTH_KEY]: Number.isSafeInteger(depth) && depth > 0 && depth < 10_000 ? depth : 0 };
}

/**
 * The depth of the entry the browser has just arrived at. `from` is the depth
 * of the entry it was on: an entry without a mark is new (nothing but the page
 * itself goes back or forward without one), so it lies one move further on.
 */
export function arrivedDepth(state: unknown, from: number): number {
  return isMarked(state) ? depthOf(state) : depthOf(markAt(from + 1));
}

/** The groups of the navigation, in the order they are shown. A section without a group goes with 'you'. */
export const SECTION_GROUPS = ['you', 'sharing', 'server', 'danger'] as const;
export type SectionGroup = (typeof SECTION_GROUPS)[number];

/** Sections as the navigation lists them: group by group, in registry order inside a group; no empty groups. */
export function groupSections<T extends { readonly group?: SectionGroup }>(sections: readonly T[]): T[][] {
  return SECTION_GROUPS.map((group) => sections.filter((s) => (s.group ?? 'you') === group)).filter((g) => g.length > 0);
}

/**
 * The section a path opens: the one it names, else the first one the
 * navigation lists. `known` is false when the path names a section that is
 * not there (not for this user, or mistyped): the address is then corrected to
 * the first section's. An unlisted section opens only by its name.
 */
export function resolveSection<T extends { readonly id: string; readonly unlisted?: boolean }>(
  sections: readonly T[],
  id: string | null,
): { readonly section: T | null; readonly known: boolean } {
  const named = id === null ? undefined : sections.find((s) => s.id === id);
  return { section: named ?? sections.find((s) => !s.unlisted) ?? null, known: id === null || named !== undefined };
}
