/**
 * The decisions of a board's Share dialog (sharedialog.ts), without the DOM:
 * the words for roles and access, the sentences for the server's refusals,
 * the order people are listed in, the username field's states while a name
 * is looked up, and the dialog's copy of BoardSharing after each change (so a
 * change shows at once and a refused one is taken back exactly).
 *
 * Unit-tested in tests/sharedialog.test.ts.
 */
import { USERNAME_PATTERN, type BoardAccessInfo, type BoardRole, type OrgRef, type PublicUser } from '../../server/protocol';
import {
  MAX_BOARD_LINKS,
  MAX_BOARD_MEMBERS,
  type BoardLink,
  type BoardMember,
  type BoardSharing,
  type MemberAccess,
  type OrgDetail,
  type OrgPolicy,
  type OrgSummary,
  type ShareRole,
} from '../../server/protocol-sharing';
import { ApiFailure, errorText } from '../account/api';
import { formatAgo } from '../account/page/format';

// ------------------------------------------------------------------ words

export const ROLE_LABEL: Readonly<Record<ShareRole, string>> = { editor: 'Can edit', viewer: 'Can view' };

/** The choices of a role control, the usual one first. */
export const ROLE_OPTIONS: readonly { readonly value: ShareRole; readonly label: string }[] = [
  { value: 'editor', label: ROLE_LABEL.editor },
  { value: 'viewer', label: ROLE_LABEL.viewer },
];

export function roleLabel(role: BoardRole): string {
  return role === 'owner' ? 'Owner' : ROLE_LABEL[role];
}

/** What a share link lets anyone do, as the row's title. */
export function linkTitle(role: ShareRole): string {
  return role === 'editor' ? 'Anyone with the link can edit' : 'Anyone with the link can view';
}

/** "1 person", "3 people". */
export function people(n: number): string {
  return n === 1 ? '1 person' : `${n} people`;
}

/**
 * What is known about a link, as the line under its title: how many people with an account became members through
 * it (`joined`; nothing about none, since anyone may have opened it without joining), when it was last opened
 * and when it was made.
 */
export function linkDetail(link: Pick<BoardLink, 'createdAt' | 'openedAt'>, joined: number, now: number): string {
  const { createdAt, openedAt } = link;
  return [
    joined > 0 ? `${people(joined)} joined through it` : '',
    openedAt === null ? '' : openedAt > 0 ? `Last opened ${formatAgo(openedAt, now)}` : 'Not opened yet',
    createdAt > 0 ? `Made ${formatAgo(createdAt, now)}` : '',
  ]
    .filter(Boolean)
    .join(' · ');
}

/** What to call someone: their display name, else their username. */
export function nameOf(user: Pick<PublicUser, 'username' | 'displayName'>): string {
  return user.displayName.trim() || user.username;
}

/** "Ada's" / "your": whose storage a guest's files count against. */
export function storageOwner(owner: PublicUser, meId: string): string {
  return owner.id === meId ? 'your' : `${nameOf(owner)}’s`;
}

/** The sentence under the links: what a link means for the board, said plainly. */
export function linksNote(owner: PublicUser, meId: string): string {
  return `Anyone with an edit link can change the board without an account. Files they add count against ${storageOwner(owner, meId)} storage.`;
}

export const ACCESS_WORDS: Readonly<Record<'none' | 'view' | 'edit', string>> = { none: 'no access', view: 'can view', edit: 'can edit' };

/** The label of an organization member's access to this board; `fallback` is what 'default' comes to. */
export function accessLabel(access: MemberAccess, fallback: 'none' | 'view' | 'edit'): string {
  switch (access) {
    case 'default':
      return `Default (${ACCESS_WORDS[fallback]})`;
    case 'none':
      return 'No access';
    case 'view':
      return 'Can view';
    case 'edit':
      return 'Can edit';
  }
}

export const ACCESS_ORDER: readonly MemberAccess[] = ['default', 'none', 'view', 'edit'];

/** What someone who cannot manage the board may do with it. */
export function youCanText(role: BoardRole): string {
  return role === 'owner' ? 'You own this board.' : role === 'editor' ? 'You can edit this board.' : 'You can view this board, but not change it.';
}

/** How someone who cannot manage the board got access to it. */
export function viaText(via: BoardAccessInfo['via'], org: OrgRef | null): string {
  switch (via) {
    case 'owner':
      return 'It is your board.';
    case 'member':
      return 'You were added to it, by name or through a link.';
    case 'org':
      return org ? `You have it through ${org.name}. Ask an admin of the organization to change your access.` : 'You have it through an organization.';
    case 'link':
      return 'You opened it with a link.';
  }
}

/** Only someone added to the board itself can leave it; access through an organization is the organization's to change. */
export function canLeave(via: BoardAccessInfo['via']): boolean {
  return via === 'member';
}

// ------------------------------------------------------------------ errors

export type ShareAction = 'load' | 'lookup' | 'invite' | 'role' | 'remove' | 'leave' | 'link' | 'unlink' | 'move' | 'access';

/** A sentence for the user about a refused or failed change. */
export function shareErrorText(err: unknown, action: ShareAction): string {
  if (!(err instanceof ApiFailure)) return 'Something went wrong. Try again.';
  switch (err.code) {
    case 'not_ready':
      return 'They need to sign in once before they can be invited.';
    case 'already_member':
      return action === 'invite' ? 'They already have access to this board.' : errorText(err);
    case 'user_not_found':
      return 'No one with that username.';
    case 'forbidden':
      if (action === 'invite' || action === 'link') return 'This board’s organization does not allow sharing with people outside it.';
      if (action === 'move') return err.message || 'You cannot move this board there.';
      return 'You do not have permission to do that.';
    case 'limit':
      if (action === 'invite') return `A board can have at most ${MAX_BOARD_MEMBERS} people. Remove someone first.`;
      if (action === 'link') return `A board can have at most ${MAX_BOARD_LINKS} links. Delete one first.`;
      return err.message || 'This board has reached a limit.';
    case 'rate_limited':
      if (action === 'invite') return 'Too many invitations in a short time. Wait a minute and try again.';
      if (action === 'lookup') return 'Too many names looked up in a short time. Wait a moment and try again.';
      return 'Too many changes in a short time. Wait a moment and try again.';
    case 'not_found':
      switch (action) {
        case 'load':
          return 'This board is not available any more, or you no longer have access to it.';
        case 'lookup':
          return 'No one with that username.';
        case 'role':
        case 'remove':
          return 'They no longer have access to this board.';
        case 'unlink':
          return 'That link is already gone.';
        case 'move':
          return 'That organization is not available any more.';
        case 'access':
          return 'They are no longer in the organization.';
        default:
          return 'This board is not available any more.';
      }
    case 'network':
      return 'Cannot reach the server. Check your connection and try again.';
    default:
      return errorText(err);
  }
}

/** A refusal after which the dialog's copy of who has access is probably out of date. */
export function isStale(err: unknown): boolean {
  return err instanceof ApiFailure && (err.code === 'not_found' || err.code === 'already_member');
}

// ------------------------------------------------------------------ order

const collator = typeof Intl !== 'undefined' ? new Intl.Collator(undefined, { sensitivity: 'base' }) : null;

function compareNames(a: PublicUser, b: PublicUser): number {
  const an = nameOf(a);
  const bn = nameOf(b);
  const byName = collator ? collator.compare(an, bn) : an.toLowerCase() < bn.toLowerCase() ? -1 : an.toLowerCase() > bn.toLowerCase() ? 1 : 0;
  return byName !== 0 ? byName : a.username < b.username ? -1 : a.username > b.username ? 1 : 0;
}

/** Members by name (display name, then username), so a person is found where the eye expects them. */
export function sortMembers(members: readonly BoardMember[]): BoardMember[] {
  return [...members].sort((a, b) => compareNames(a.user, b.user));
}

/** Links: edit links first (they matter more), then the oldest first. */
export function sortLinks(links: readonly BoardLink[]): BoardLink[] {
  return [...links].sort((a, b) => (a.role === b.role ? a.createdAt - b.createdAt : a.role === 'editor' ? -1 : 1));
}

// ------------------------------------------------------------------ the dialog's copy of BoardSharing

export function withMember(s: BoardSharing, member: BoardMember): BoardSharing {
  const others = s.members.filter((m) => m.user.id !== member.user.id);
  return { ...s, members: [...others, member] };
}

export function withRole(s: BoardSharing, userId: string, role: ShareRole): BoardSharing {
  return { ...s, members: s.members.map((m) => (m.user.id === userId ? { ...m, role } : m)) };
}

export function withoutMember(s: BoardSharing, userId: string): BoardSharing {
  return { ...s, members: s.members.filter((m) => m.user.id !== userId) };
}

export function withLink(s: BoardSharing, link: BoardLink): BoardSharing {
  return { ...s, links: [...s.links.filter((l) => l.id !== link.id), link] };
}

/** A deleted link takes the people who joined through it along, unless they keep their access. */
export function withoutLink(s: BoardSharing, linkId: string, keepMembers: boolean): BoardSharing {
  return {
    ...s,
    links: s.links.filter((l) => l.id !== linkId),
    members: keepMembers ? s.members : s.members.filter((m) => m.viaLink !== linkId),
  };
}

export function withOverride(s: BoardSharing, user: PublicUser, access: MemberAccess): BoardSharing {
  const others = s.overrides.filter((o) => o.user.id !== user.id);
  return { ...s, overrides: access === 'default' ? others : [...others, { user, access }] };
}

export function overrideOf(s: BoardSharing, userId: string): MemberAccess {
  return s.overrides.find((o) => o.user.id === userId)?.access ?? 'default';
}

/** How many members joined through the link (and would go with it). */
export function joinedThrough(s: BoardSharing, linkId: string): number {
  return s.members.filter((m) => m.viaLink === linkId).length;
}

/** Whether anyone but the owner can open the board (the server's rule, apart from access tokens). */
export function isShared(s: BoardSharing, org: OrgRef | null): boolean {
  return s.members.length > 0 || s.links.length > 0 || org !== null;
}

/** True once a private board got its first member, link or organization: say once that it now saves live. */
export function becameShared(wasShared: boolean, s: BoardSharing, org: OrgRef | null): boolean {
  return !wasShared && isShared(s, org);
}

export const LIVE_NOTICE = 'This board is shared now, so it saves live for everyone on it.';

// ------------------------------------------------------------------ the username field

/** Wait this long after the last key before looking a name up. */
export const LOOKUP_DELAY_MS = 350;

export interface InviteContext {
  readonly meId: string;
  readonly ownerId: string;
  readonly members: readonly BoardMember[];
}

export type InviteState =
  | { readonly kind: 'empty' }
  /** Allowed characters but too short to be a username yet: say nothing. */
  | { readonly kind: 'typing'; readonly name: string }
  | { readonly kind: 'invalid'; readonly name: string }
  /** Waiting for the pause after typing, or for the server's answer. */
  | { readonly kind: 'pending'; readonly name: string }
  | { readonly kind: 'found'; readonly name: string; readonly user: PublicUser }
  | { readonly kind: 'self'; readonly name: string; readonly user: PublicUser }
  | { readonly kind: 'owner'; readonly name: string; readonly user: PublicUser }
  | { readonly kind: 'member'; readonly name: string; readonly user: PublicUser; readonly role: ShareRole }
  | { readonly kind: 'missing'; readonly name: string }
  | { readonly kind: 'failed'; readonly name: string; readonly message: string };

export const INVITE_EMPTY: InviteState = { kind: 'empty' };

const NAME_CHARS = /^[A-Za-z0-9_.-]*$/;

/** What was typed, as a username: without spaces around it or a leading "@". */
export function cleanUsername(text: string): string {
  return text.trim().replace(/^@/, '');
}

/** The state right after the text changed. */
export function inviteTyped(text: string): InviteState {
  const name = cleanUsername(text);
  if (name === '') return INVITE_EMPTY;
  if (USERNAME_PATTERN.test(name)) return { kind: 'pending', name };
  if (NAME_CHARS.test(name) && name.length < 3) return { kind: 'typing', name };
  return { kind: 'invalid', name };
}

function classify(name: string, user: PublicUser, ctx: InviteContext): InviteState {
  if (user.id === ctx.meId) return { kind: 'self', name, user };
  if (user.id === ctx.ownerId) return { kind: 'owner', name, user };
  const member = ctx.members.find((m) => m.user.id === user.id);
  if (member) return { kind: 'member', name, user, role: member.role };
  return { kind: 'found', name, user };
}

/**
 * The lookup of `name` answered. An answer for a name that is no longer in the
 * field (the user kept typing) changes nothing.
 */
export function inviteAnswered(
  state: InviteState,
  name: string,
  answer: { readonly user: PublicUser } | { readonly error: unknown },
  ctx: InviteContext,
): InviteState {
  if (state.kind !== 'pending' || state.name.toLowerCase() !== name.toLowerCase()) return state;
  if ('user' in answer) return classify(state.name, answer.user, ctx);
  const err = answer.error;
  if (err instanceof ApiFailure && (err.code === 'user_not_found' || err.code === 'not_found')) return { kind: 'missing', name: state.name };
  return { kind: 'failed', name: state.name, message: shareErrorText(err, 'lookup') };
}

/** After the members changed (someone was invited or removed): the person in the field may have moved between found and member. */
export function inviteRecheck(state: InviteState, ctx: InviteContext): InviteState {
  switch (state.kind) {
    case 'found':
    case 'member':
    case 'self':
    case 'owner':
      return classify(state.name, state.user, ctx);
    default:
      return state;
  }
}

/** The field needs a lookup (after the pause). */
export function needsLookup(state: InviteState): state is { readonly kind: 'pending'; readonly name: string } {
  return state.kind === 'pending';
}

/** Invite can be pressed: a person was found, or the name is still being looked up (the server decides). */
export function canInvite(state: InviteState): boolean {
  return state.kind === 'found' || state.kind === 'pending' || state.kind === 'failed';
}

export type InviteNote =
  | { readonly tone: 'quiet' | 'problem'; readonly text: string }
  | { readonly tone: 'person'; readonly user: PublicUser; readonly text: string };

/** What the line under the username field says, or null for nothing. */
export function inviteNote(state: InviteState): InviteNote | null {
  switch (state.kind) {
    case 'empty':
    case 'typing':
      return null;
    case 'invalid':
      return { tone: 'problem', text: 'Usernames have 3 to 32 letters, digits, dots, dashes or underscores.' };
    case 'pending':
      return { tone: 'quiet', text: 'Looking for them…' };
    case 'found':
      return { tone: 'person', user: state.user, text: `@${state.user.username}` };
    case 'self':
      return { tone: 'person', user: state.user, text: 'That is you.' };
    case 'owner':
      return { tone: 'person', user: state.user, text: 'They own this board.' };
    case 'member':
      return { tone: 'person', user: state.user, text: `Already ${state.role === 'editor' ? 'can edit' : 'can view'}.` };
    case 'missing':
      return { tone: 'problem', text: 'No one with that username.' };
    case 'failed':
      return { tone: 'problem', text: state.message };
  }
}

// ------------------------------------------------------------------ organizations

/**
 * Organizations the board could be moved into: active memberships, by name.
 * Where the caller is a plain member, only those whose rules let members add
 * boards (as server/orgs.ts mayAddBoards); one whose rules are not known yet
 * (`policyOf` null) is left out until they are.
 */
export function moveTargets(orgs: readonly OrgSummary[], current: OrgRef | null, policyOf: (orgId: string) => OrgPolicy | null): OrgSummary[] {
  return orgs
    .filter((o) => o.status === 'active' && o.id !== current?.id && (o.role !== 'member' || policyOf(o.id)?.membersCreateBoards === true))
    .sort((a, b) => (collator ? collator.compare(a.name, b.name) : a.name < b.name ? -1 : 1));
}

/** The button that moves the board: into `target`, or (null) out of `current`. */
export function moveLabel(target: OrgRef | null, current: OrgRef | null): string {
  if (target) return `Move to ${target.name}`;
  return current ? `Take out of ${current.name}` : 'Keep as a personal board';
}

const DEFAULT_WORDS: Readonly<Record<OrgPolicy['defaultAccess'], string>> = {
  edit: 'unless set otherwise, they can edit it',
  view: 'unless set otherwise, they can view it',
  none: 'by default that is none',
};

/**
 * One sentence (two at most) on what a move changes. `policy` is the target
 * organization's, when known; `outside` = the board has members or links.
 */
export function moveSentence(target: OrgRef | null, current: OrgRef | null, policy: OrgPolicy | null, outside: boolean): string {
  if (!target) {
    return current
      ? `Members of ${current.name} lose the access the organization gave them. People you added yourself keep theirs, and the board still belongs to you.`
      : '';
  }
  const access = policy ? ` (${DEFAULT_WORDS[policy.defaultAccess]})` : '';
  const base = `Members of ${target.name} get the access its settings give them${access}. The board still belongs to you and counts against your storage.`;
  return policy && !policy.outsideSharing && outside
    ? `${base} ${target.name} does not allow sharing outside it, so links and people outside it lose access while the board is there.`
    : base;
}

export interface ExceptionRow {
  readonly user: PublicUser;
  /** This board's exception for them ('default' = none set). */
  readonly access: MemberAccess;
  /** What 'default' comes to for them: their own organization-wide access, else the organization's default. */
  readonly fallback: 'none' | 'view' | 'edit';
}

/**
 * The organization's members whose access to this board can be set: active
 * plain members other than the board's owner (the owner and the
 * organization's admins always edit and manage it).
 */
export function exceptionRows(detail: OrgDetail, s: BoardSharing, ownerId: string): ExceptionRow[] {
  return detail.members
    .filter((m) => m.status === 'active' && m.role === 'member' && m.user.id !== ownerId)
    .map((m) => ({
      user: m.user,
      access: overrideOf(s, m.user.id),
      fallback: m.access === 'default' ? detail.policy.defaultAccess : m.access,
    }))
    .sort((a, b) => compareNames(a.user, b.user));
}

/** Show a filter above the exceptions from this many rows. */
export const EXCEPTION_FILTER_FROM = 8;

/** Rows whose name or username contains the query (case and accents ignored). */
export function filterRows<T extends { readonly user: PublicUser }>(rows: readonly T[], query: string): T[] {
  const fold = (s: string): string => s.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
  const q = fold(query.trim().replace(/^@/, ''));
  if (q === '') return [...rows];
  return rows.filter((r) => fold(nameOf(r.user)).includes(q) || fold(r.user.username).includes(q));
}

/** Whether the caller may set exceptions: the board's owner, or an admin of its organization. */
export function mayEditExceptions(detail: OrgDetail | null, meId: string, ownerId: string): boolean {
  if (!detail) return false;
  return meId === ownerId || detail.org.role === 'owner' || detail.org.role === 'admin';
}

/** Members who are kept but open nothing while the organization forbids outside sharing. */
export function pausedMembers(s: BoardSharing, detail: OrgDetail | null): ReadonlySet<string> {
  if (s.outsideSharing || !detail) return new Set();
  const inside = new Set(detail.members.filter((m) => m.status === 'active').map((m) => m.user.id));
  return new Set(s.members.filter((m) => !inside.has(m.user.id)).map((m) => m.user.id));
}
