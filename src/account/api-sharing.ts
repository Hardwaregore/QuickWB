/**
 * Client of board sharing, share links and organizations (wire contract:
 * server/protocol-sharing.ts): `api.sharing` and `api.orgs` of createApi().
 * Every answer is validated like the rest of the client (api-wire.ts).
 */
import { AI_TOOLS, LINK_HEADER, type AiTool, type BoardMeta } from '../../server/protocol';
import {
  DEFAULT_ORG_POLICY,
  LINK_URL_PREFIX,
  type BoardLink,
  type BoardMember,
  type BoardSharing,
  type MemberAccess,
  type OrgDetail,
  type OrgMember,
  type OrgMemberChange,
  type OrgPolicy,
  type OrgRole,
  type OrgSummary,
  type ShareInfo,
  type ShareRole,
} from '../../server/protocol-sharing';
import { expect, id, isRec, list, num, oneOf, plainName, record, seg, str, toBoardRole, toMeta, toPublicUser, type Wire } from './api-wire';

export interface SharingClient {
  /** Who has the board. Someone who cannot manage it gets only `you` (the lists come back empty). */
  get(boardId: string): Promise<BoardSharing>;
  invite(boardId: string, username: string, role: ShareRole): Promise<BoardMember>;
  setRole(boardId: string, userId: string, role: ShareRole): Promise<BoardMember>;
  /** Kicks a member; with the caller's own id, leaves the board. */
  remove(boardId: string, userId: string): Promise<void>;
  createLink(boardId: string, role: ShareRole): Promise<BoardLink>;
  /** Deletes a link; the people who became members through it are removed too unless keepMembers. */
  deleteLink(boardId: string, linkId: string, options?: { keepMembers?: boolean }): Promise<void>;
  /** Moves the board into an organization, or (null) out of it. */
  setOrg(boardId: string, orgId: string | null): Promise<BoardMeta>;
  /** An organization member's access to this one board ('default' removes the exception). */
  setAccess(boardId: string, userId: string, access: MemberAccess): Promise<void>;
  /** What a share link opens (works without an account). 404 'not_found' for a dead link. */
  linkInfo(token: string): Promise<ShareInfo>;
  /** The signed-in user becomes a member with the link's role; answers the board. */
  join(token: string): Promise<BoardMeta>;
  /** The address to hand out for a link token: the app's page with LINK_URL_PREFIX + token. */
  linkUrl(token: string): string;
}

export interface OrgsClient {
  /** Memberships and invitations. */
  list(): Promise<OrgSummary[]>;
  create(name: string): Promise<OrgSummary>;
  get(orgId: string): Promise<OrgDetail>;
  update(orgId: string, change: { readonly name?: string; readonly policy?: OrgPolicy }): Promise<OrgDetail>;
  remove(orgId: string): Promise<void>;
  invite(orgId: string, username: string, role: 'admin' | 'member'): Promise<OrgMember>;
  accept(orgId: string): Promise<OrgSummary>;
  decline(orgId: string): Promise<void>;
  updateMember(orgId: string, userId: string, change: OrgMemberChange): Promise<OrgMember>;
  /** Kicks a member; with the caller's own id, leaves the organization. */
  removeMember(orgId: string, userId: string): Promise<void>;
}

const SHARE_ROLES: readonly ShareRole[] = ['editor', 'viewer'];
const ACCESSES: readonly MemberAccess[] = ['default', 'none', 'view', 'edit'];
const ORG_ROLES: readonly OrgRole[] = ['owner', 'admin', 'member'];
const ORG_STATUSES: readonly OrgSummary['status'][] = ['invited', 'active'];
const DEFAULT_ACCESSES: readonly OrgPolicy['defaultAccess'][] = ['none', 'view', 'edit'];
const TOKEN_RE = /^[A-Za-z0-9_-]{1,200}$/;

/** On/off switches of known AI tools; anything else is dropped. */
export function toAiSwitches(v: unknown): Partial<Record<AiTool, boolean>> {
  const out: Partial<Record<AiTool, boolean>> = {};
  if (!isRec(v)) return out;
  for (const tool of AI_TOOLS) if (typeof v[tool] === 'boolean') out[tool] = v[tool];
  return out;
}

/** The known AI tools in a list, without repeats. */
export function toAiTools(v: unknown): AiTool[] {
  return Array.isArray(v) ? AI_TOOLS.filter((tool) => v.includes(tool)) : [];
}

function toMember(v: unknown): BoardMember | null {
  if (!isRec(v)) return null;
  const user = toPublicUser(v.user);
  const role = oneOf(v.role, SHARE_ROLES);
  if (!user || !role) return null;
  // A broken link id reads as "invited by name": the safe reading (nothing is removed with a link).
  const viaLink = v.viaLink === null || v.viaLink === undefined ? null : id(v.viaLink);
  return { user, role, addedAt: num(v.addedAt), viaLink };
}

function toLink(v: unknown): BoardLink | null {
  if (!isRec(v)) return null;
  const linkId = id(v.id);
  const role = oneOf(v.role, SHARE_ROLES);
  if (linkId === null || role === null || typeof v.token !== 'string' || !TOKEN_RE.test(v.token)) return null;
  // Anything but a time (a server that does not record it) reads as "not known".
  const openedAt = typeof v.openedAt === 'number' && Number.isFinite(v.openedAt) && v.openedAt >= 0 ? v.openedAt : null;
  return { id: linkId, role, token: v.token, createdAt: num(v.createdAt), openedAt };
}

function toOverride(v: unknown): BoardSharing['overrides'][number] | null {
  if (!isRec(v)) return null;
  const user = toPublicUser(v.user);
  const access = oneOf(v.access, ACCESSES);
  return user && access ? { user, access } : null;
}

export function toSharing(v: unknown): BoardSharing | null {
  if (!isRec(v)) return null;
  const you = toBoardRole(v.you);
  const owner = toPublicUser(v.owner);
  if (you === null || owner === null) return null;
  return {
    you,
    owner,
    members: list(v.members, toMember) ?? [],
    links: list(v.links, toLink) ?? [],
    overrides: list(v.overrides, toOverride) ?? [],
    outsideSharing: v.outsideSharing !== false,
  };
}

function toShareInfo(v: unknown): ShareInfo | null {
  if (!isRec(v)) return null;
  const boardId = id(v.boardId);
  const role = oneOf(v.role, SHARE_ROLES);
  const owner = toPublicUser(v.owner);
  if (boardId === null || role === null || owner === null) return null;
  return { boardId, boardName: plainName(str(v.boardName, 'Board')), role, owner };
}

export function toPolicy(v: unknown): OrgPolicy {
  const p = isRec(v) ? v : {};
  const d = DEFAULT_ORG_POLICY;
  return {
    defaultAccess: oneOf(p.defaultAccess, DEFAULT_ACCESSES) ?? d.defaultAccess,
    membersCreateBoards: typeof p.membersCreateBoards === 'boolean' ? p.membersCreateBoards : d.membersCreateBoards,
    outsideSharing: typeof p.outsideSharing === 'boolean' ? p.outsideSharing : d.outsideSharing,
    ai: toAiSwitches(p.ai),
  };
}

export function toOrgSummary(v: unknown): OrgSummary | null {
  if (!isRec(v)) return null;
  const orgId = id(v.id);
  const role = oneOf(v.role, ORG_ROLES);
  const status = oneOf(v.status, ORG_STATUSES);
  if (orgId === null || role === null || status === null) return null;
  return {
    id: orgId,
    name: str(v.name, 'Organization'),
    role,
    status,
    members: num(v.members),
    invitedBy: toPublicUser(v.invitedBy),
  };
}

function toOrgMember(v: unknown): OrgMember | null {
  if (!isRec(v)) return null;
  const user = toPublicUser(v.user);
  const role = oneOf(v.role, ORG_ROLES);
  const status = oneOf(v.status, ORG_STATUSES);
  if (!user || role === null || status === null) return null;
  return { user, role, status, access: oneOf(v.access, ACCESSES) ?? 'default', ai: toAiSwitches(v.ai), joinedAt: num(v.joinedAt) };
}

export function toOrgDetail(v: unknown): OrgDetail | null {
  if (!isRec(v)) return null;
  const org = toOrgSummary(v.org);
  if (!org) return null;
  return { org, policy: toPolicy(v.policy), members: list(v.members, toOrgMember) ?? [], aiAllowed: toAiTools(v.aiAllowed), ownerBanned: v.ownerBanned === true };
}

export function sharingClient(wire: Wire): SharingClient {
  const board = (boardId: string, rest: string): string => `boards/${seg(boardId)}/${rest}`;
  const member = async (method: string, path: string, body: unknown): Promise<BoardMember> => {
    const a = await wire.json(method, path, body);
    return expect(a, toMember(a.body));
  };
  return {
    async get(boardId) {
      const a = await wire.json('GET', board(boardId, 'sharing'));
      return expect(a, toSharing(a.body));
    },
    invite: (boardId, username, role) => member('POST', board(boardId, 'members'), { username, role }),
    setRole: (boardId, userId, role) => member('PATCH', board(boardId, `members/${seg(userId)}`), { role }),
    async remove(boardId, userId) {
      await wire.json('DELETE', board(boardId, `members/${seg(userId)}`));
    },
    async createLink(boardId, role) {
      const a = await wire.json('POST', board(boardId, 'links'), { role });
      return expect(a, toLink(a.body));
    },
    async deleteLink(boardId, linkId, options) {
      const keep = options?.keepMembers ? '?members=keep' : '';
      await wire.json('DELETE', board(boardId, `links/${seg(linkId)}${keep}`));
    },
    async setOrg(boardId, orgId) {
      const a = await wire.json('PUT', board(boardId, 'org'), { orgId });
      return expect(a, toMeta(a.body));
    },
    async setAccess(boardId, userId, access) {
      await wire.json('PUT', board(boardId, `access/${seg(userId)}`), { access });
    },
    async linkInfo(token) {
      const a = await wire.json('GET', 'share', undefined, undefined, { [LINK_HEADER]: token });
      return expect(a, toShareInfo(a.body));
    },
    async join(token) {
      const a = await wire.json('POST', 'share/join', {}, undefined, { [LINK_HEADER]: token });
      return expect(a, toMeta(a.body));
    },
    linkUrl(token) {
      const page = new URL(wire.url(''));
      // wire.url('') is <app>/api/: the app's page is one level up.
      const app = new URL('..', page);
      app.hash = LINK_URL_PREFIX.slice(1) + token;
      return app.href;
    },
  };
}

export function orgsClient(wire: Wire): OrgsClient {
  const org = (orgId: string, rest = ''): string => `orgs/${seg(orgId)}${rest ? `/${rest}` : ''}`;
  const detail = async (method: string, path: string, body?: unknown): Promise<OrgDetail> => {
    const a = await wire.json(method, path, body);
    return expect(a, toOrgDetail(a.body));
  };
  const orgMember = async (method: string, path: string, body: unknown): Promise<OrgMember> => {
    const a = await wire.json(method, path, body);
    return expect(a, toOrgMember(a.body));
  };
  const summary = async (method: string, path: string, body: unknown): Promise<OrgSummary> => {
    const a = await wire.json(method, path, body);
    return expect(a, toOrgSummary(a.body));
  };
  return {
    async list() {
      const a = await wire.json('GET', 'orgs');
      return expect(a, list(record(a).orgs, toOrgSummary));
    },
    create: (name) => summary('POST', 'orgs', { name }),
    get: (orgId) => detail('GET', org(orgId)),
    update: (orgId, change) => detail('PATCH', org(orgId), change),
    async remove(orgId) {
      await wire.json('DELETE', org(orgId));
    },
    invite: (orgId, username, role) => orgMember('POST', org(orgId, 'members'), { username, role }),
    accept: (orgId) => summary('POST', org(orgId, 'accept'), {}),
    async decline(orgId) {
      await wire.json('POST', org(orgId, 'decline'), {});
    },
    updateMember: (orgId, userId, change) => orgMember('PATCH', org(orgId, `members/${seg(userId)}`), change),
    async removeMember(orgId, userId) {
      await wire.json('DELETE', org(orgId, `members/${seg(userId)}`));
    },
  };
}
