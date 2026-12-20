/**
 * Organizations: /api/orgs/* (not the pooled keys, which aipool.ts answers)
 * and PUT /api/boards/:id/org (contract: protocol-sharing.ts).
 *
 * An organization has a random key (OK). Its name is sealed with it, and each
 * member (also an invited one) holds it sealed to their own public key; every
 * board in the organization has its board key sealed under it
 * (org_wrapped_key). Policies, roles and the membership graph are in the clear.
 * Who may open which board is computed in access.ts from these rows: this
 * module only decides who may change them, and writes them.
 *
 * Rights, beyond protocol-sharing.ts:
 *   - Only active members see an organization (404 otherwise, also for one
 *     that is only an invitation, except accept / decline); a member without
 *     the right gets 403 'forbidden'.
 *   - Only the owner changes roles, invites admins, removes admins or touches
 *     the owner's own settings; admins change plain members' access and AI
 *     switches (and their own) and invite and remove plain members.
 *   - Role 'owner' hands the organization over: the old owner becomes an
 *     admin. While the owner's account is banned any admin may take it
 *     (PATCH .../members/<self> { role: 'owner' }).
 *   - The owner cannot leave or be removed (409 'owner'), nor step down
 *     except by handing over.
 *   - MAX_ORGS_PER_USER bounds the organizations a user is an active member
 *     of (create, accept) and, separately, the invitations waiting for them,
 *     so nobody can be flooded with them. MAX_ORG_MEMBERS counts members and
 *     invitations together.
 *
 * Every write re-checks the caller's rights inside its own transaction, after
 * the body has arrived (the membership may have changed meanwhile).
 *
 * A board leaving an organization (moved out, its owner leaving or removed,
 * the organization deleted) loses its org_wrapped_key and its per-member
 * exceptions (board_access): they belonged to that organization. A member who
 * leaves or is removed also takes their pooled keys in it (grants and usage
 * go with them through the foreign keys) and loses their exceptions on its
 * boards. Key grants given to them that a key's owner switched off or limited
 * are kept (they apply to active members only), so that an admin's removing
 * and inviting them again cannot lift what only the key's owner may lift.
 *
 * Live streams (ctx.live.revalidate, after the change has committed):
 *   PUT /api/boards/:id/org (in or out)            -> revalidate({ boardId })
 *   member removed / left / role or access changed -> revalidate({ userId }) and,
 *                                                     for the boards that left with them, revalidate({ boardId })
 *   PATCH policy                                   -> revalidate({ orgId })
 *   DELETE the organization                        -> revalidate({ orgId }) and revalidate({ boardId }) for each
 *                                                     board it had (they are personal boards by then)
 */
import {
  aiAllowed,
  openBoard,
  openOrgName,
  orgKey,
  orgPolicy,
  orgRole,
  inviteeKey,
  parseAiSwitches,
  parsePolicy,
  sealBoardKeyForOrg,
  sealOrgKeyForMember,
  sealOrgName,
  toMeta,
  upgradeBoard,
  userKeys,
  userNotFound,
  type OrgMembership,
} from './access.ts';
import type { Ctx, Methods, RouteRequest, UserPrincipal } from './context.ts';
import { newKey, openSealed, randomId } from './crypto.ts';
import { HttpError, invalid, isObject, notFound, readJson, sendEmpty, sendJson } from './http.ts';
import { publicUser, publicUserById } from './profile.ts';
import { AI_TOOLS, ID_PATTERN, NAME_CONTROL, USERNAME_PATTERN, type AiTool } from './protocol.ts';
import {
  DEFAULT_ORG_POLICY,
  MAX_ORG_MEMBERS,
  MAX_ORGS_PER_USER,
  ORG_NAME_MAX,
  type MemberAccess,
  type OrgDetail,
  type OrgMember,
  type OrgMemberChange,
  type OrgPolicy,
  type OrgRole,
  type OrgSummary,
} from './protocol-sharing.ts';
import { requireSession, stillValid } from './sessions.ts';

const BODY_BYTES = 8 * 1024;
/** Invitations per inviting user per minute: enough to add a class, too few to probe every username. */
const INVITES_PER_USER = 30;
const INVITE_WINDOW_MS = 60_000;
const CONTROL = NAME_CONTROL;
const MEMBER_ACCESS: ReadonlySet<unknown> = new Set(['default', 'none', 'view', 'edit']);
const ROLE_RANK: Readonly<Record<OrgRole, number>> = { owner: 0, admin: 1, member: 2 };

const forbidden = (message: string): HttpError => new HttpError(403, 'forbidden', message);
const tooMany = (message: string): HttpError => new HttpError(409, 'too_many', message);
const isAdmin = (member: OrgMembership): boolean => member.role === 'owner' || member.role === 'admin';

// ---- reading

interface MemberRow {
  readonly user_id: string;
  readonly role: string;
  readonly status: string;
  readonly access: string;
  readonly ai: string;
  readonly joined_at: number;
  readonly username: string;
  readonly display_name: string;
  readonly avatar_version: number;
  readonly avatar_type: string | null;
}

const MEMBER_SELECT = `SELECT m.user_id, m.role, m.status, m.access, m.ai, m.joined_at,
  u.username, u.display_name, u.avatar_version, u.avatar_type
  FROM org_members m JOIN users u ON u.id = m.user_id`;

function roleOf(value: string): OrgRole {
  return value === 'owner' || value === 'admin' ? value : 'member';
}

function jsonValue(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function toMember(row: MemberRow): OrgMember {
  return {
    user: publicUser({
      id: row.user_id,
      username: row.username,
      display_name: row.display_name,
      avatar_version: row.avatar_version,
      avatar_type: row.avatar_type,
    }),
    role: roleOf(row.role),
    status: row.status === 'active' ? 'active' : 'invited',
    access: MEMBER_ACCESS.has(row.access) ? (row.access as MemberAccess) : 'default',
    ai: parseAiSwitches(jsonValue(row.ai)),
    joinedAt: row.joined_at,
  };
}

function memberOf(ctx: Ctx, orgId: string, userId: string): OrgMember {
  const row = ctx.db.prepare(`${MEMBER_SELECT} WHERE m.org_id = ? AND m.user_id = ?`).get(orgId, userId) as MemberRow | undefined;
  if (!row) throw notFound();
  return toMember(row);
}

function activeCount(ctx: Ctx, orgId: string): number {
  return (ctx.db.prepare("SELECT COUNT(*) AS n FROM org_members WHERE org_id = ? AND status = 'active'").get(orgId) as { n: number }).n;
}

interface OwnRow {
  readonly org_id: string;
  readonly role: string;
  readonly status: string;
  readonly invited_by: string | null;
  readonly wrapped_key: Uint8Array;
  readonly name: Uint8Array;
}

const OWN_SELECT = `SELECT m.org_id, m.role, m.status, m.invited_by, m.wrapped_key, o.name
  FROM org_members m JOIN orgs o ON o.id = m.org_id`;

/**
 * The caller's view of one membership or invitation. The organization key is
 * unwrapped from their own row (an invitation holds it too, so its name can be
 * shown); the additional data are those of access.ts sealOrgKeyForMember.
 */
function toSummary(ctx: Ctx, auth: UserPrincipal, row: OwnRow, privateKey: Buffer): OrgSummary {
  const ok = openSealed(privateKey, row.wrapped_key, ['org-member-key', row.org_id, auth.userId]);
  const invited = row.status !== 'active';
  return {
    id: row.org_id,
    name: openOrgName(ok, row.org_id, row.name),
    role: roleOf(row.role),
    status: invited ? 'invited' : 'active',
    members: activeCount(ctx, row.org_id),
    invitedBy: invited && row.invited_by ? publicUserById(ctx, row.invited_by) : null,
  };
}

function summaryOf(ctx: Ctx, auth: UserPrincipal, orgId: string): OrgSummary {
  const row = ctx.db.prepare(`${OWN_SELECT} WHERE m.org_id = ? AND m.user_id = ?`).get(orgId, auth.userId) as OwnRow | undefined;
  if (!row) throw notFound();
  return toSummary(ctx, auth, row, userKeys(ctx, auth).privateKey);
}

function detailOf(ctx: Ctx, auth: UserPrincipal, orgId: string): OrgDetail {
  const me = activeMember(ctx, auth, orgId);
  const policy = orgPolicy(ctx, orgId) ?? DEFAULT_ORG_POLICY;
  const rows = ctx.db.prepare(`${MEMBER_SELECT} WHERE m.org_id = ? ORDER BY m.joined_at, m.rowid`).all(orgId) as unknown as MemberRow[];
  const admin = isAdmin(me);
  const members = rows
    .map(toMember)
    .filter((member) => admin || member.status === 'active')
    // A plain member sees their own switches only: who was cut off or given AI tools is the admins' business.
    .map((member) => (admin || member.user.id === auth.userId ? member : { ...member, access: 'default' as const, ai: {} }))
    .sort((a, b) => ROLE_RANK[a.role] - ROLE_RANK[b.role]);
  return {
    org: summaryOf(ctx, auth, orgId),
    policy,
    members,
    aiAllowed: aiAllowed(ctx, auth.userId, orgId),
    ownerBanned: admin && ownerBanned(ctx, orgId),
  };
}

/** The caller's membership; 404 unless they are an active member of an organization that exists. */
function activeMember(ctx: Ctx, auth: UserPrincipal, orgId: string): OrgMembership {
  const member = orgRole(ctx, auth.userId, orgId);
  if (!member || member.status !== 'active' || !orgPolicy(ctx, orgId)) throw notFound();
  return member;
}

function requireOrgAdmin(ctx: Ctx, auth: UserPrincipal, orgId: string): OrgMembership {
  const member = activeMember(ctx, auth, orgId);
  if (!isAdmin(member)) throw forbidden('Only the organization’s admins can do this.');
  return member;
}

// ---- parsing

/** Trimmed, NFC, inner whitespace collapsed, 1..ORG_NAME_MAX characters without control characters. */
function parseName(value: unknown): string {
  if (typeof value !== 'string') throw invalid();
  const name = value.normalize('NFC').trim().replace(/\s+/g, ' ');
  if (name.length === 0 || name.length > ORG_NAME_MAX || CONTROL.test(name)) {
    throw invalid(`An organization’s name is 1 to ${ORG_NAME_MAX} characters.`);
  }
  return name;
}

/** AI switches as sent: an object whose known tools are booleans (unknown keys are dropped). */
function parseSwitches(value: unknown): Partial<Record<AiTool, boolean>> {
  if (!isObject(value)) throw invalid();
  for (const tool of AI_TOOLS) {
    const on = value[tool];
    if (on !== undefined && typeof on !== 'boolean') throw invalid();
  }
  return parseAiSwitches(value);
}

/** The fields given replace the current ones (`ai` as a whole); a wrong value is 400. */
function patchPolicy(current: OrgPolicy, value: unknown): OrgPolicy {
  if (!isObject(value)) throw invalid();
  const { defaultAccess, membersCreateBoards, outsideSharing, ai } = value;
  if (defaultAccess !== undefined && defaultAccess !== 'none' && defaultAccess !== 'view' && defaultAccess !== 'edit') throw invalid();
  if (membersCreateBoards !== undefined && typeof membersCreateBoards !== 'boolean') throw invalid();
  if (outsideSharing !== undefined && typeof outsideSharing !== 'boolean') throw invalid();
  return parsePolicy({
    ...current,
    ...(defaultAccess === undefined ? {} : { defaultAccess }),
    ...(membersCreateBoards === undefined ? {} : { membersCreateBoards }),
    ...(outsideSharing === undefined ? {} : { outsideSharing }),
    ...(ai === undefined ? {} : { ai: parseSwitches(ai) }),
  });
}

function parseChange(body: Record<string, unknown>): OrgMemberChange {
  const { role, access, ai } = body;
  if (role !== undefined && role !== 'owner' && role !== 'admin' && role !== 'member') throw invalid();
  if (access !== undefined && !MEMBER_ACCESS.has(access)) throw invalid();
  return {
    ...(role === undefined ? {} : { role: role as OrgRole }),
    ...(access === undefined ? {} : { access: access as MemberAccess }),
    ...(ai === undefined ? {} : { ai: parseSwitches(ai) }),
  };
}

const samePolicy = (a: OrgPolicy, b: OrgPolicy): boolean => JSON.stringify(a) === JSON.stringify(b);

// ---- writing

/** Takes a board out of its organization: no org key, no exceptions of that organization's members. */
function leaveOrg(ctx: Ctx, boardId: string): void {
  ctx.db.setBoardOrg(boardId, null);
  ctx.db.prepare('DELETE FROM board_access WHERE board_id = ?').run(boardId);
}

function membershipCount(ctx: Ctx, userId: string, status: 'active' | 'invited'): number {
  return (ctx.db.prepare('SELECT COUNT(*) AS n FROM org_members WHERE user_id = ? AND status = ?').get(userId, status) as { n: number }).n;
}

function listOrgs(ctx: Ctx, r: RouteRequest): void {
  sendJson(r.res, 200, { orgs: orgsOf(ctx, requireSession(ctx, r)) });
}

/** The caller's organizations and invitations, oldest first. Also used by the MCP tools (mcp-tools-boards.ts). */
export function orgsOf(ctx: Ctx, auth: UserPrincipal): OrgSummary[] {
  const rows = ctx.db.prepare(`${OWN_SELECT} WHERE m.user_id = ? ORDER BY m.joined_at, m.rowid`).all(auth.userId) as unknown as OwnRow[];
  const privateKey = rows.length > 0 ? userKeys(ctx, auth).privateKey : null;
  return rows.map((row) => toSummary(ctx, auth, row, privateKey!));
}

async function createOrg(ctx: Ctx, r: RouteRequest): Promise<void> {
  const auth = requireSession(ctx, r);
  const body = await readJson(r.req, BODY_BYTES, ctx.bodyPace);
  stillValid(ctx, auth);
  const name = parseName(body['name']);
  const { publicKey } = userKeys(ctx, auth);
  const id = randomId();
  ctx.db.transaction(() => {
    if (membershipCount(ctx, auth.userId, 'active') >= MAX_ORGS_PER_USER) {
      throw tooMany(`You are already in ${MAX_ORGS_PER_USER} organizations, the most there can be.`);
    }
    const ok = newKey();
    const now = ctx.now();
    ctx.db
      .prepare('INSERT INTO orgs (id, policy, created_at, name) VALUES (?, ?, ?, ?)')
      .run(id, JSON.stringify(DEFAULT_ORG_POLICY), now, sealOrgName(ok, id, name));
    ctx.db
      .prepare(
        `INSERT INTO org_members (org_id, user_id, role, status, access, ai, invited_by, joined_at, wrapped_key)
         VALUES (?, ?, 'owner', 'active', 'default', '{}', NULL, ?, ?)`,
      )
      .run(id, auth.userId, now, sealOrgKeyForMember(publicKey, ok, id, auth.userId));
  });
  sendJson(r.res, 201, summaryOf(ctx, auth, id));
}

async function updateOrg(ctx: Ctx, r: RouteRequest, orgId: string): Promise<void> {
  const auth = requireSession(ctx, r);
  requireOrgAdmin(ctx, auth, orgId);
  const body = await readJson(r.req, BODY_BYTES, ctx.bodyPace);
  stillValid(ctx, auth);
  const name = body['name'] === undefined ? undefined : parseName(body['name']);
  const policyChanged = ctx.db.transaction((): boolean => {
    requireOrgAdmin(ctx, auth, orgId);
    const current = orgPolicy(ctx, orgId);
    if (!current) throw notFound();
    const next = body['policy'] === undefined ? current : patchPolicy(current, body['policy']);
    if (name !== undefined) {
      const ok = orgKey(ctx, auth, orgId);
      if (!ok) throw notFound();
      ctx.db.prepare('UPDATE orgs SET name = ? WHERE id = ?').run(sealOrgName(ok, orgId, name), orgId);
    }
    if (samePolicy(current, next)) return false;
    ctx.db.prepare('UPDATE orgs SET policy = ? WHERE id = ?').run(JSON.stringify(next), orgId);
    return true;
  });
  if (policyChanged) ctx.live.revalidate({ orgId });
  sendJson(r.res, 200, detailOf(ctx, auth, orgId));
}

function deleteOrg(ctx: Ctx, r: RouteRequest, orgId: string): void {
  const auth = requireSession(ctx, r);
  const boards = ctx.db.transaction((): string[] => {
    const me = activeMember(ctx, auth, orgId);
    if (me.role !== 'owner') throw forbidden('Only the organization’s owner can delete it.');
    const ids = (ctx.db.prepare('SELECT id FROM boards WHERE org_id = ?').all(orgId) as { id: string }[]).map((row) => row.id);
    // Back to their owners as personal boards (the foreign key would clear org_id only).
    for (const id of ids) leaveOrg(ctx, id);
    // Pooled keys with their grants and usage (cascade), then the members (cascade).
    ctx.db.prepare('DELETE FROM org_keys WHERE org_id = ?').run(orgId);
    ctx.db.prepare('DELETE FROM orgs WHERE id = ?').run(orgId);
    return ids;
  });
  ctx.live.revalidate({ orgId });
  for (const boardId of boards) ctx.live.revalidate({ boardId });
  sendEmpty(r.res);
}

async function invite(ctx: Ctx, r: RouteRequest, orgId: string): Promise<void> {
  const auth = requireSession(ctx, r);
  requireOrgAdmin(ctx, auth, orgId);
  const body = await readJson(r.req, BODY_BYTES, ctx.bodyPace);
  stillValid(ctx, auth);
  const { username, role } = body;
  if (typeof username !== 'string' || (role !== 'admin' && role !== 'member')) throw invalid();
  const wait = ctx.limiter.take(`org invite ${auth.userId}`, INVITES_PER_USER, INVITE_WINDOW_MS);
  if (wait > 0) {
    throw new HttpError(429, 'rate_limited', 'Too many invitations. Try again in a moment.', { retryAfterS: Math.ceil(wait / 1000) });
  }
  const name = username.trim().toLowerCase();
  const user = USERNAME_PATTERN.test(name) ? ctx.db.userByName(name) : undefined;
  if (!user || user.status !== 'active') throw userNotFound();
  const inviteeId = user.id;
  ctx.db.transaction(() => {
    const me = requireOrgAdmin(ctx, auth, orgId);
    if (role === 'admin' && me.role !== 'owner') throw forbidden('Only the organization’s owner can add admins.');
    if (orgRole(ctx, inviteeId, orgId)) throw new HttpError(409, 'already_member', 'That person is already a member.');
    const publicKey = inviteeKey(ctx, inviteeId);
    const size = (ctx.db.prepare('SELECT COUNT(*) AS n FROM org_members WHERE org_id = ?').get(orgId) as { n: number }).n;
    if (size >= MAX_ORG_MEMBERS) throw tooMany(`An organization has at most ${MAX_ORG_MEMBERS} members and invitations.`);
    if (membershipCount(ctx, inviteeId, 'invited') >= MAX_ORGS_PER_USER) {
      throw tooMany('That person has too many invitations waiting. Ask them to answer some first.');
    }
    const ok = orgKey(ctx, auth, orgId);
    if (!ok) throw notFound();
    ctx.db
      .prepare(
        `INSERT INTO org_members (org_id, user_id, role, status, access, ai, invited_by, joined_at, wrapped_key)
         VALUES (?, ?, ?, 'invited', 'default', '{}', ?, ?, ?)`,
      )
      .run(orgId, inviteeId, role, auth.userId, ctx.now(), sealOrgKeyForMember(publicKey, ok, orgId, inviteeId));
  });
  sendJson(r.res, 200, memberOf(ctx, orgId, inviteeId));
}

/** The caller's own invitation to the organization, else 404. */
function invitation(ctx: Ctx, auth: UserPrincipal, orgId: string): OrgMembership {
  const member = orgRole(ctx, auth.userId, orgId);
  if (!member || member.status !== 'invited') throw notFound();
  return member;
}

function accept(ctx: Ctx, r: RouteRequest, orgId: string): void {
  const auth = requireSession(ctx, r);
  // The key pair the invitation was sealed to must still be the caller's (userKeys checks it).
  userKeys(ctx, auth);
  ctx.db.transaction(() => {
    invitation(ctx, auth, orgId);
    if (membershipCount(ctx, auth.userId, 'active') >= MAX_ORGS_PER_USER) {
      throw tooMany(`You are already in ${MAX_ORGS_PER_USER} organizations, the most there can be. Leave one first.`);
    }
    ctx.db.prepare("UPDATE org_members SET status = 'active', joined_at = ? WHERE org_id = ? AND user_id = ?").run(ctx.now(), orgId, auth.userId);
  });
  sendJson(r.res, 200, summaryOf(ctx, auth, orgId));
}

function decline(ctx: Ctx, r: RouteRequest, orgId: string): void {
  const auth = requireSession(ctx, r);
  ctx.db.transaction(() => {
    invitation(ctx, auth, orgId);
    ctx.db.prepare("DELETE FROM org_members WHERE org_id = ? AND user_id = ? AND status = 'invited'").run(orgId, auth.userId);
  });
  sendEmpty(r.res);
}

function ownerBanned(ctx: Ctx, orgId: string): boolean {
  const row = ctx.db
    .prepare("SELECT u.status FROM org_members m JOIN users u ON u.id = m.user_id WHERE m.org_id = ? AND m.role = 'owner'")
    .get(orgId) as { status: string } | undefined;
  // No owner at all should not happen; an admin may then take it too.
  return !row || row.status === 'banned';
}

async function changeMember(ctx: Ctx, r: RouteRequest, orgId: string, targetId: string): Promise<void> {
  const auth = requireSession(ctx, r);
  activeMember(ctx, auth, orgId);
  const body = await readJson(r.req, BODY_BYTES, ctx.bodyPace);
  stillValid(ctx, auth);
  const change = parseChange(body);
  const touched = ctx.db.transaction((): string[] => {
    const me = activeMember(ctx, auth, orgId);
    const target = orgRole(ctx, targetId, orgId);
    if (!target) throw notFound();
    const self = targetId === auth.userId;
    const users = new Set<string>();
    let newOwnerFrom: string | null = null;
    if (change.role !== undefined && change.role !== target.role) {
      if (change.role === 'owner') {
        if (me.role === 'owner') {
          if (target.status !== 'active') throw new HttpError(409, 'wrong_state', 'Only an active member can own the organization.');
        } else if (!(me.role === 'admin' && self && ownerBanned(ctx, orgId))) {
          throw forbidden('Only the organization’s owner can hand it over.');
        }
        const owner = ctx.db.prepare("SELECT user_id FROM org_members WHERE org_id = ? AND role = 'owner'").get(orgId) as
          | { user_id: string }
          | undefined;
        newOwnerFrom = owner?.user_id ?? null;
      } else {
        if (me.role !== 'owner') throw forbidden('Only the organization’s owner can change roles.');
        if (target.role === 'owner') throw new HttpError(409, 'owner', 'The owner stays the owner until they hand the organization over.');
      }
    }
    if (change.access !== undefined || change.ai !== undefined) {
      if (!isAdmin(me)) throw forbidden('Only the organization’s admins can do this.');
      if (me.role !== 'owner' && !self && target.role !== 'member') throw forbidden('Only the organization’s owner can change an admin’s settings.');
    }
    // All checked: write.
    if (change.role !== undefined && change.role !== target.role) {
      if (change.role === 'owner' && newOwnerFrom !== null) {
        ctx.db.prepare("UPDATE org_members SET role = 'admin' WHERE org_id = ? AND user_id = ?").run(orgId, newOwnerFrom);
        users.add(newOwnerFrom);
      }
      ctx.db.prepare('UPDATE org_members SET role = ? WHERE org_id = ? AND user_id = ?').run(change.role, orgId, targetId);
      users.add(targetId);
      if (change.role === 'member') {
        // Made a plain member to restrict them: switches set while they were an admin (by themselves,
        // or ones that gave an admin nothing) do not outlive it, unless this request sets them.
        if (change.access === undefined) ctx.db.prepare("UPDATE org_members SET access = 'default' WHERE org_id = ? AND user_id = ?").run(orgId, targetId);
        if (change.ai === undefined) ctx.db.prepare("UPDATE org_members SET ai = '{}' WHERE org_id = ? AND user_id = ?").run(orgId, targetId);
      }
    }
    if (change.access !== undefined && change.access !== target.access) {
      ctx.db.prepare('UPDATE org_members SET access = ? WHERE org_id = ? AND user_id = ?').run(change.access, orgId, targetId);
      users.add(targetId);
    }
    if (change.ai !== undefined) {
      ctx.db.prepare('UPDATE org_members SET ai = ? WHERE org_id = ? AND user_id = ?').run(JSON.stringify(change.ai), orgId, targetId);
    }
    return [...users];
  });
  for (const userId of touched) ctx.live.revalidate({ userId });
  sendJson(r.res, 200, memberOf(ctx, orgId, targetId));
}

function removeMember(ctx: Ctx, r: RouteRequest, orgId: string, targetId: string): void {
  const auth = requireSession(ctx, r);
  const boards = ctx.db.transaction((): string[] => {
    const me = activeMember(ctx, auth, orgId);
    const target = orgRole(ctx, targetId, orgId);
    if (!target) throw notFound();
    if (target.role === 'owner') throw new HttpError(409, 'owner', 'The owner cannot leave. Hand the organization over first.');
    if (targetId !== auth.userId) {
      if (!isAdmin(me)) throw forbidden('Only the organization’s admins can remove members.');
      if (target.role === 'admin' && me.role !== 'owner') throw forbidden('Only the organization’s owner can remove an admin.');
    }
    const ids = (ctx.db.prepare('SELECT id FROM boards WHERE org_id = ? AND user_id = ?').all(orgId, targetId) as { id: string }[]).map(
      (row) => row.id,
    );
    for (const id of ids) leaveOrg(ctx, id);
    // Their pooled keys (grants and usage cascade), their exceptions on its boards. Of the grants
    // others gave them only those equal to the key's defaults go: a key owner's off switch or
    // custom limits stay (unused while they are not a member), so that being removed and invited
    // again by an admin cannot lift a restriction only the key's owner may lift.
    ctx.db.prepare('DELETE FROM org_keys WHERE org_id = ? AND owner_id = ?').run(orgId, targetId);
    ctx.db
      .prepare(
        'DELETE FROM org_key_grants WHERE user_id = ? AND enabled = 1 AND limits IS NULL AND key_id IN (SELECT id FROM org_keys WHERE org_id = ?)',
      )
      .run(targetId, orgId);
    ctx.db
      .prepare('DELETE FROM board_access WHERE user_id = ? AND board_id IN (SELECT id FROM boards WHERE org_id = ?)')
      .run(targetId, orgId);
    ctx.db.prepare('DELETE FROM org_members WHERE org_id = ? AND user_id = ?').run(orgId, targetId);
    return ids;
  });
  ctx.live.revalidate({ userId: targetId });
  for (const boardId of boards) ctx.live.revalidate({ boardId });
  sendEmpty(r.res);
}

/** May the caller put boards into the organization? 404 when they are not an active member, else 403. */
function mayAddBoards(ctx: Ctx, auth: UserPrincipal, orgId: string): void {
  const member = activeMember(ctx, auth, orgId);
  const policy = orgPolicy(ctx, orgId);
  if (!policy) throw notFound();
  if (member.role === 'member' && !policy.membersCreateBoards) throw forbidden('Only the organization’s admins can add boards to it.');
}

async function putBoardOrg(ctx: Ctx, r: RouteRequest, boardId: string): Promise<void> {
  const auth = requireSession(ctx, r);
  const ownerOnly = (): void => {
    const access = openBoard(ctx, auth, boardId);
    if (!access) throw notFound();
    if (access.via !== 'owner') throw forbidden('Only the board’s owner can move it.');
  };
  ownerOnly();
  const body = await readJson(r.req, BODY_BYTES, ctx.bodyPace);
  stillValid(ctx, auth);
  const orgId = body['orgId'];
  if (orgId !== null && (typeof orgId !== 'string' || !ID_PATTERN.test(orgId))) throw invalid();
  let moved: boolean;
  if (orgId === null) {
    moved = ctx.db.transaction((): boolean => {
      ownerOnly();
      if (ctx.db.board(boardId)?.org_id === null) return false;
      leaveOrg(ctx, boardId);
      return true;
    });
  } else {
    mayAddBoards(ctx, auth, orgId);
    // A legacy board gets its key first (this yields between files; everything is checked again below).
    await upgradeBoard(ctx, auth, boardId);
    moved = ctx.db.transaction((): boolean => {
      ownerOnly();
      mayAddBoards(ctx, auth, orgId);
      const access = openBoard(ctx, auth, boardId);
      if (!access) throw notFound();
      if (access.key.legacy) throw new HttpError(409, 'conflict', 'The board changed meanwhile. Try again.');
      if (access.row.org_id === orgId && access.row.org_wrapped_key !== null) return false;
      const ok = orgKey(ctx, auth, orgId);
      if (!ok) throw notFound();
      if (access.row.org_id !== null) leaveOrg(ctx, boardId);
      ctx.db.setBoardOrg(boardId, { id: orgId, wrappedKey: sealBoardKeyForOrg(ok, access.key.key, boardId, orgId) });
      return true;
    });
  }
  if (moved) ctx.live.revalidate({ boardId });
  const access = openBoard(ctx, auth, boardId);
  if (!access) throw notFound();
  sendJson(r.res, 200, toMeta(ctx, access));
}

/** The methods of a path this module answers, or null (api.ts then asks the next module). */
export function routes(ctx: Ctx, r: RouteRequest): Methods | null {
  const s = r.segments;
  if (s[0] === 'boards') {
    const boardId = s[1];
    if (s.length === 3 && s[2] === 'org' && boardId !== undefined && ID_PATTERN.test(boardId)) {
      return { PUT: () => putBoardOrg(ctx, r, boardId) };
    }
    return null;
  }
  if (s[0] !== 'orgs') return null;
  if (s.length === 1) return { GET: () => listOrgs(ctx, r), POST: () => createOrg(ctx, r) };
  const orgId = s[1]!;
  if (!ID_PATTERN.test(orgId)) return null;
  if (s.length === 2) {
    return {
      GET: () => sendJson(r.res, 200, detailOf(ctx, requireSession(ctx, r), orgId)),
      PATCH: () => updateOrg(ctx, r, orgId),
      DELETE: () => deleteOrg(ctx, r, orgId),
    };
  }
  if (s.length === 3) {
    if (s[2] === 'members') return { POST: () => invite(ctx, r, orgId) };
    if (s[2] === 'accept') return { POST: () => accept(ctx, r, orgId) };
    if (s[2] === 'decline') return { POST: () => decline(ctx, r, orgId) };
    // orgs/:id/keys is aipool.ts's.
    return null;
  }
  const userId = s[3]!;
  if (s.length === 4 && s[2] === 'members' && ID_PATTERN.test(userId)) {
    return { PATCH: () => changeMember(ctx, r, orgId, userId), DELETE: () => removeMember(ctx, r, orgId, userId) };
  }
  return null;
}
