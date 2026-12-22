/**
 * The DOM-free part of the Organizations section: where in the section the
 * address points, who may do what (mirroring server/orgs.ts, so controls the
 * server would refuse are never shown), the words for roles, access and AI
 * tools, sorting and filtering members, checking a name before it is sent,
 * the sentences for the contract's errors, and the small reducers that keep
 * an OrgDetail up to date after a change. Tested in tests/orgsui.test.ts.
 */
import { AI_TOOLS, NAME_CONTROL, USERNAME_PATTERN, type AiTool, type PublicUser } from '../../../server/protocol';
import {
  ORG_NAME_MAX,
  type MemberAccess,
  type OrgDetail,
  type OrgMember,
  type OrgPolicy,
  type OrgRole,
  type OrgSummary,
} from '../../../server/protocol-sharing';
import { ApiFailure, errorText } from '../api';

// ------------------------------------------------------------------ places

/** The tabs of one organization, in the order they are shown. */
export const ORG_TABS = ['members', 'access', 'ai', 'keys', 'settings'] as const;
export type OrgTab = (typeof ORG_TABS)[number];

export const ORG_TAB_LABEL: Readonly<Record<OrgTab, string>> = {
  members: 'Members',
  access: 'Access',
  ai: 'AI tools',
  keys: 'Shared API keys',
  settings: 'Settings',
};

/** What the section shows, read from ctx.path (#account/organizations/<orgId>/<tab>[/<userId>]). */
export type OrgPlace =
  | { readonly kind: 'list' }
  | { readonly kind: 'org'; readonly orgId: string; readonly tab: OrgTab }
  | { readonly kind: 'member'; readonly orgId: string; readonly userId: string };

const PART = /^[A-Za-z0-9_-]{1,200}$/;

function isTab(value: string | undefined): value is OrgTab {
  return (ORG_TABS as readonly string[]).includes(value ?? '');
}

/** The place a path names; anything unknown falls back to the nearest place that makes sense. */
export function placeOf(path: readonly string[]): OrgPlace {
  const [orgId, tab, userId] = path;
  if (orgId === undefined || !PART.test(orgId)) return { kind: 'list' };
  if (tab === 'members' && userId !== undefined && PART.test(userId)) return { kind: 'member', orgId, userId };
  return { kind: 'org', orgId, tab: isTab(tab) ? tab : 'members' };
}

/** The path of a place. The first tab is left out, so an organization's address is #account/organizations/<id>. */
export function pathOf(place: OrgPlace): string[] {
  if (place.kind === 'list') return [];
  if (place.kind === 'member') return [place.orgId, 'members', place.userId];
  return place.tab === ORG_TABS[0] ? [place.orgId] : [place.orgId, place.tab];
}

// ------------------------------------------------------------------ words

export const ROLE_LABEL: Readonly<Record<OrgRole, string>> = { owner: 'Owner', admin: 'Admin', member: 'Member' };

/** Badge tone of a role: the owner is the one that matters most. */
export function roleTone(role: OrgRole): 'strong' | 'accent' | 'neutral' {
  return role === 'owner' ? 'strong' : role === 'admin' ? 'accent' : 'neutral';
}

/** What to call someone: their display name, else their username. */
export function nameOf(user: Pick<PublicUser, 'username' | 'displayName'>): string {
  return user.displayName.trim() || user.username;
}

export const DEFAULT_ACCESS_LABEL: Readonly<Record<OrgPolicy['defaultAccess'], string>> = {
  none: 'No access',
  view: 'Can view',
  edit: 'Can edit',
};

/** One sentence: what the organization's default access means for its members. */
export function defaultAccessConsequence(access: OrgPolicy['defaultAccess']): string {
  switch (access) {
    case 'none':
      return 'Members see only the boards they own or that are shared with them by name.';
    case 'view':
      return 'Members can open every board of the organization, but only look.';
    case 'edit':
      return 'Members can open and change every board of the organization.';
  }
}

export function createBoardsConsequence(on: boolean): string {
  return on
    ? 'Members can make new boards in the organization and move their own boards into it.'
    : 'Only admins and the owner can add boards to the organization.';
}

export function outsideSharingConsequence(on: boolean): string {
  return on
    ? 'Boards can also be shared by name or by link with people who are not members.'
    : 'Only members can open its boards. Links and people from outside stop working until this is turned back on.';
}

/** The choices for one member's access, with the organization's default spelled out. */
export function accessOptions(policy: OrgPolicy): { value: MemberAccess; label: string }[] {
  return [
    { value: 'default', label: `Organization default (${DEFAULT_ACCESS_LABEL[policy.defaultAccess].toLowerCase()})` },
    { value: 'none', label: 'No access' },
    { value: 'view', label: 'Can view' },
    { value: 'edit', label: 'Can edit' },
  ];
}

/** What a member can do with the organization's boards, all rules applied (admins and the owner manage them all). */
export function effectiveAccess(member: Pick<OrgMember, 'role' | 'access'>, policy: OrgPolicy): 'manage' | 'none' | 'view' | 'edit' {
  if (member.role !== 'member') return 'manage';
  return member.access === 'default' ? policy.defaultAccess : member.access;
}

/** A short fact for a member's row: their access to the organization's boards. */
export function accessFact(member: Pick<OrgMember, 'role' | 'access'>, policy: OrgPolicy, who: 'them' | 'you' = 'them'): string {
  const access = effectiveAccess(member, policy);
  const words = access === 'manage' ? 'Manages all boards' : access === 'none' ? 'No board access' : access === 'view' ? 'Can view boards' : 'Can edit boards';
  return member.role === 'member' && member.access !== 'default' ? `${words} (set for ${who})` : words;
}

/** One sentence under a member's access control: what the chosen value means. */
export function accessConsequence(access: MemberAccess, policy: OrgPolicy): string {
  const effective = access === 'default' ? policy.defaultAccess : access;
  const lead = access === 'default' ? 'Follows the organization’s setting. ' : '';
  const what =
    effective === 'none'
      ? 'They see only the organization’s boards that are shared with them by name.'
      : effective === 'view'
        ? 'They can open every board of the organization, but only look.'
        : 'They can open and change every board of the organization.';
  return `${lead}${what} A board’s own sharing can still give them more.`;
}

// ------------------------------------------------------------------ AI tools

export const AI_TOOL_INFO: Readonly<Record<AiTool, { readonly label: string; readonly hint: string }>> = {
  solve: { label: 'Solve', hint: 'Claude answers what is highlighted on a board.' },
  handwriting: { label: 'Turn handwriting into LaTeX', hint: 'Claude reads selected pen strokes and writes them as math.' },
  annotate: { label: 'Solve writing and drawing on the board', hint: 'Solve may put answers beside each problem and draw marks on the board.' },
  figures: { label: 'LaTeX figures', hint: 'Solve may add graphs and diagrams made with LaTeX.' },
};

/** Whether the organization has a tool on (a tool it never mentions is on). */
export function toolOn(policy: Pick<OrgPolicy, 'ai'>, tool: AiTool): boolean {
  return policy.ai[tool] !== false;
}

export type ToolState = 'default' | 'on' | 'off';

/** A member's own switch for a tool: 'default' follows the organization. */
export function memberToolState(member: Pick<OrgMember, 'ai'>, tool: AiTool): ToolState {
  const v = member.ai[tool];
  return v === undefined ? 'default' : v ? 'on' : 'off';
}

/** The member's switches with one tool changed ('default' removes it). */
export function withToolState(ai: Readonly<Partial<Record<AiTool, boolean>>>, tool: AiTool, state: ToolState): Partial<Record<AiTool, boolean>> {
  const out: Partial<Record<AiTool, boolean>> = {};
  for (const t of AI_TOOLS) {
    const v = t === tool ? (state === 'default' ? undefined : state === 'on') : ai[t];
    if (v !== undefined) out[t] = v;
  }
  return out;
}

/** The organization's AI switches with one tool changed. A tool turned on is stored as on (explicit). */
export function withPolicyTool(policy: OrgPolicy, tool: AiTool, on: boolean): OrgPolicy {
  return { ...policy, ai: { ...policy.ai, [tool]: on } };
}

/** Whether the tool is on for the member, their switch winning over the organization's. */
export function toolOnFor(member: Pick<OrgMember, 'ai'>, policy: Pick<OrgPolicy, 'ai'>, tool: AiTool): boolean {
  const own = member.ai[tool];
  return own === undefined ? toolOn(policy, tool) : own;
}

/** A short fact for a member's row when their AI tools differ from the organization's; null when they do not. */
export function aiFact(member: Pick<OrgMember, 'ai'>, policy: Pick<OrgPolicy, 'ai'>, who: 'them' | 'you' = 'them'): string | null {
  const differ = AI_TOOLS.filter((t) => member.ai[t] !== undefined && member.ai[t] !== toolOn(policy, t));
  if (differ.length === 0) return null;
  const off = differ.filter((t) => !toolOnFor(member, policy, t)).length;
  const on = differ.length - off;
  const parts = [off > 0 ? `${off} off` : '', on > 0 ? `${on} on` : ''].filter(Boolean);
  return `AI tools: ${parts.join(', ')} for ${who}`;
}

/** What a member's AI switches apply to, on their own page or on yours. */
export function aiScope(who: 'them' | 'you' = 'them'): string {
  const own = who === 'you' ? 'Your own key on your' : 'Their own key on their';
  return `For ${who} on the organization’s boards and with its shared API keys. ${own} personal boards is not affected.`;
}

// ------------------------------------------------------------------ rights

export interface OrgRights {
  readonly rename: boolean;
  readonly policy: boolean;
  readonly invite: boolean;
  /** Invite admins (not only members). */
  readonly inviteAdmins: boolean;
  readonly leave: boolean;
  /** Why leaving is not offered, or '' when it is. */
  readonly leaveReason: string;
}

export function orgRights(role: OrgRole): OrgRights {
  const admin = role === 'owner' || role === 'admin';
  return {
    rename: admin,
    policy: admin,
    invite: admin,
    inviteAdmins: role === 'owner',
    leave: role !== 'owner',
    leaveReason:
      role === 'owner' ? 'You own this organization, so you cannot leave it. Make another member the owner first, or delete the organization.' : '',
  };
}

export interface MemberRights {
  /** Switch between member and admin. */
  readonly role: boolean;
  /** Hand the organization over to them. */
  readonly makeOwner: boolean;
  /** Make themselves the owner: an admin on their own page while the owner's account is banned. */
  readonly takeOver: boolean;
  /** Their access to the boards (only matters for plain members: admins manage every board). */
  readonly access: boolean;
  readonly ai: boolean;
  /** Remove them, or take back their invitation. */
  readonly remove: boolean;
  readonly leave: boolean;
  /** Whether their page has anything to change: the row opens it. */
  readonly any: boolean;
}

/** What `me` may do to `target` in an organization; the same rules as server/orgs.ts. */
export function memberRights(
  me: { readonly userId: string; readonly role: OrgRole; readonly ownerBanned?: boolean },
  target: Pick<OrgMember, 'user' | 'role' | 'status'>,
): MemberRights {
  const self = target.user.id === me.userId;
  const owner = me.role === 'owner';
  const admin = owner || me.role === 'admin';
  const settings = admin && (owner || self || target.role === 'member');
  const r = {
    role: owner && target.role !== 'owner',
    makeOwner: owner && target.role !== 'owner' && target.status === 'active',
    access: settings && target.role === 'member' && target.status === 'active',
    ai: settings && target.status === 'active',
    remove: !self && target.role !== 'owner' && admin && (target.role === 'member' || owner),
    leave: self && target.role !== 'owner',
    takeOver: self && me.role === 'admin' && me.ownerBanned === true && target.status === 'active',
  };
  return { ...r, any: r.role || r.makeOwner || r.takeOver || r.access || r.ai || r.remove };
}

// ------------------------------------------------------------------ lists

const ROLE_RANK: Readonly<Record<OrgRole, number>> = { owner: 0, admin: 1, member: 2 };

function byName(a: Pick<PublicUser, 'username' | 'displayName'>, b: Pick<PublicUser, 'username' | 'displayName'>): number {
  return nameOf(a).localeCompare(nameOf(b), undefined, { sensitivity: 'base' }) || a.username.localeCompare(b.username);
}

/** Active members (owner, admins, members; by name inside a role) and invitations (newest first). */
export function groupMembers(members: readonly OrgMember[]): { active: OrgMember[]; invited: OrgMember[] } {
  const active = members.filter((m) => m.status === 'active').sort((a, b) => ROLE_RANK[a.role] - ROLE_RANK[b.role] || byName(a.user, b.user));
  const invited = members.filter((m) => m.status === 'invited').sort((a, b) => b.joinedAt - a.joinedAt || byName(a.user, b.user));
  return { active, invited };
}

/** Members whose name or username contains the query (case and accents ignored). */
export function filterMembers<T extends Pick<OrgMember, 'user'>>(members: readonly T[], query: string): T[] {
  const fold = (s: string): string => s.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
  const q = fold(query.trim().replace(/^@/, ''));
  if (q === '') return [...members];
  return members.filter((m) => fold(m.user.username).includes(q) || fold(m.user.displayName).includes(q));
}

/** From this many members on, the list gets a filter field. */
export const FILTER_FROM = 9;

/** The user's organizations by name, and invitations (newest is not known: by name too). */
export function splitOrgs(orgs: readonly OrgSummary[]): { invitations: OrgSummary[]; memberships: OrgSummary[] } {
  const sorted = [...orgs].sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }) || a.id.localeCompare(b.id));
  return { invitations: sorted.filter((o) => o.status === 'invited'), memberships: sorted.filter((o) => o.status === 'active') };
}

// ------------------------------------------------------------------ input

const CONTROL = NAME_CONTROL;

/** An organization's name as the server will store it, or why it cannot be one. */
export function checkOrgName(value: string): { ok: true; name: string } | { ok: false; reason: string } {
  const name = value.normalize('NFC').trim().replace(/\s+/g, ' ');
  if (name === '') return { ok: false, reason: 'Give the organization a name.' };
  if (name.length > ORG_NAME_MAX) return { ok: false, reason: `Use at most ${ORG_NAME_MAX} characters.` };
  if (CONTROL.test(name)) return { ok: false, reason: 'The name has a character that cannot be used.' };
  return { ok: true, name };
}

/** A username as typed ("@Ada ") made into the one to look up, or why it cannot be one. */
export function checkUsername(value: string): { ok: true; username: string } | { ok: false; reason: string } {
  const username = value.trim().replace(/^@/, '').toLowerCase();
  if (username === '') return { ok: false, reason: 'Type the username of the person to invite.' };
  if (!USERNAME_PATTERN.test(username)) return { ok: false, reason: 'A username is 3 to 32 letters, digits, dots, dashes or underscores.' };
  return { ok: true, username };
}

// ------------------------------------------------------------------ errors

/** What was being done when something failed: the same code can mean different things. */
export type OrgAction = 'load' | 'create' | 'invite' | 'lookup' | 'answer' | 'change' | 'remove' | 'leave' | 'rename' | 'policy' | 'delete';

/** A plain sentence for a failure, worded for what the user was doing. */
export function orgErrorText(err: unknown, action: OrgAction): string {
  if (!(err instanceof ApiFailure)) return errorText(err);
  switch (err.code) {
    case 'not_ready':
      return 'They need to sign in once before they can be invited.';
    case 'already_member':
      return 'They are already in this organization, or already invited.';
    case 'user_not_found':
      return 'There is no account with that username.';
    case 'forbidden':
      return 'Your role in this organization does not allow that.';
    case 'owner':
      return action === 'leave'
        ? 'The owner cannot leave. Make another member the owner first.'
        : 'The owner cannot be removed or demoted. They can hand the organization over first.';
    case 'wrong_state':
      return 'Only someone who has accepted the invitation can become the owner.';
    case 'not_found':
      if (action === 'lookup') return 'There is no account with that username.';
      if (action === 'answer') return 'This invitation is no longer there. It may have been taken back.';
      if (action === 'change' || action === 'remove') return 'That person is no longer in the organization.';
      return 'This organization is no longer there, or you are no longer in it.';
    default:
      return errorText(err);
  }
}

/** Whether a failure means the organization is gone for the user (so its page should say so, not offer a retry). */
export function orgGone(err: unknown): boolean {
  return err instanceof ApiFailure && err.code === 'not_found';
}

// ------------------------------------------------------------------ state

/** The detail with one member replaced (or added, for a new invitation). */
export function withMember(detail: OrgDetail, member: OrgMember): OrgDetail {
  const at = detail.members.findIndex((m) => m.user.id === member.user.id);
  const members = at < 0 ? [...detail.members, member] : detail.members.map((m, i) => (i === at ? member : m));
  return recount({ ...detail, members });
}

export function withoutMember(detail: OrgDetail, userId: string): OrgDetail {
  return recount({ ...detail, members: detail.members.filter((m) => m.user.id !== userId) });
}

/** The summary's member count follows the list when the caller can see the whole list. */
function recount(detail: OrgDetail): OrgDetail {
  const active = detail.members.filter((m) => m.status === 'active').length;
  return active > 0 ? { ...detail, org: { ...detail.org, members: active } } : detail;
}

export function findMember(detail: OrgDetail, userId: string): OrgMember | null {
  return detail.members.find((m) => m.user.id === userId) ?? null;
}

/**
 * Runs writes one after another, so that two quick changes reach the server in
 * the order they were made and each one's rollback sees the state before it.
 */
export function serial(): <T>(work: () => Promise<T>) => Promise<T> {
  let tail: Promise<unknown> = Promise.resolve();
  return <T>(work: () => Promise<T>): Promise<T> => {
    const next = tail.then(work, work);
    tail = next.catch(() => undefined);
    return next;
  };
}
