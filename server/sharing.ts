/**
 * Board sharing and share links (contract: protocol-sharing.ts):
 *
 *   GET    boards/:id/sharing                 who has the board (managers; others only `you`)
 *   POST   boards/:id/members                 invite by username
 *   PATCH  boards/:id/members/:userId         change a member's role
 *   DELETE boards/:id/members/:userId         kick (manage) or leave (yourself)
 *   POST   boards/:id/links                   a new share link
 *   DELETE boards/:id/links/:linkId           remove it, and the role it gave unless ?members=keep
 *   PUT    boards/:id/access/:userId          an organization member's access to this one board
 *   GET    share                              what the link in LINK_HEADER opens
 *   POST   share/join                         the signed-in user becomes a member through it
 *
 * PUT boards/:id/org belongs to orgs.ts: this module leaves it alone.
 *
 * Who may do what comes from access.ts. A board the caller cannot open is 404
 * before anything else; a member, link or person named in the path is looked
 * up under that board (or its organization), so an id from elsewhere is 404
 * too. People who are not active (pending, banned) look exactly like unknown
 * usernames.
 *
 * Keys: the board key (BK) is sealed to an invited member's public key, and to
 * linkKey(token) for a link; the token itself is kept sealed with BK so that
 * managers can copy the link again. A legacy board gets its key first
 * (access.ts upgradeBoard, in the owner's request). A link token never appears
 * in a log line, a URL or an error message: it travels in LINK_HEADER and in
 * reply bodies to managers only.
 *
 * When the board's organization forbids sharing outside it, new members who
 * are not active members of the organization and new links are refused (403),
 * and so is joining through a link; existing ones are kept but open nothing
 * (access.ts).
 *
 * Every change to who can open a board ends with ctx.live.revalidate({ boardId })
 * once it has committed, so open live streams are checked again at once.
 */
import {
  checkNeed,
  createLink,
  inviteeKey,
  linkToken,
  openBoard,
  orgPolicy,
  orgRole,
  putMember,
  requireBoard,
  toMeta,
  upgradeBoard,
  userNotFound,
  type BoardAccess,
  type Need,
} from './access.ts';
import type { Ctx, Methods, RouteRequest, UserPrincipal } from './context.ts';
import type { UserRow } from './db.ts';
import { clientAddress, HttpError, invalid, notFound, rateLimitKey, readJson, sendEmpty, sendJson } from './http.ts';
import { publicUser, publicUserById } from './profile.ts';
import { ID_PATTERN, USERNAME_PATTERN, type BoardRole, type PublicUser } from './protocol.ts';
import {
  MAX_BOARD_LINKS,
  MAX_BOARD_MEMBERS,
  type BoardLink,
  type BoardMember,
  type BoardSharing,
  type MemberAccess,
  type ShareInfo,
  type ShareRole,
} from './protocol-sharing.ts';
import { findLink, requireSession, requireUser, stillValid } from './sessions.ts';

const BODY_BYTES = 4 * 1024;
/** Invitations per manager and per address, per minute: like username lookups, they tell whether a name exists. */
const INVITES_PER_USER = 30;
const INVITES_PER_ADDRESS = 120;
const INVITE_WINDOW_MS = 60_000;

const RANK: Readonly<Record<BoardRole, number>> = { viewer: 1, editor: 2, owner: 3 };
const ACCESS_VALUES: ReadonlySet<unknown> = new Set(['default', 'none', 'view', 'edit']);

const outsideForbidden = (): HttpError =>
  new HttpError(403, 'forbidden', 'This organization does not allow sharing its boards with people outside it.');
const tooManyMembers = (): HttpError => new HttpError(409, 'limit', `A board can have at most ${MAX_BOARD_MEMBERS} members.`);
const tooManyLinks = (): HttpError => new HttpError(409, 'limit', `A board can have at most ${MAX_BOARD_LINKS} share links.`);

type Visible = Pick<UserRow, 'id' | 'username' | 'display_name' | 'avatar_version' | 'avatar_type'>;

const USER_FIELDS = 'u.id, u.username, u.display_name, u.avatar_version, u.avatar_type';

function readRole(value: unknown): ShareRole {
  if (value !== 'editor' && value !== 'viewer') throw invalid('The role is editor or viewer.');
  return value;
}

/** False when the board's organization forbids sharing outside it. */
function outsideSharing(ctx: Ctx, orgId: string | null): boolean {
  return orgId === null || orgPolicy(ctx, orgId)?.outsideSharing !== false;
}

function activeInOrg(ctx: Ctx, userId: string, orgId: string): boolean {
  return orgRole(ctx, userId, orgId)?.status === 'active';
}

/** The board again, inside a write's transaction: access (and the key) may have changed while the body came in. */
function recheck(ctx: Ctx, auth: UserPrincipal, boardId: string, need: Need): BoardAccess {
  stillValid(ctx, auth);
  const access = openBoard(ctx, auth, boardId);
  if (!access) throw notFound();
  checkNeed(access, need);
  return access;
}

/** The board with its key, for a manager about to add someone: a legacy board is upgraded first (owner only). */
async function keyedBoard(ctx: Ctx, auth: UserPrincipal, access: BoardAccess): Promise<void> {
  if (access.via !== 'owner') return;
  if (access.key.legacy || ctx.db.hasLegacyAssets(access.row.id)) await upgradeBoard(ctx, auth, access.row.id);
}

function memberCount(ctx: Ctx, boardId: string): number {
  return (ctx.db.prepare('SELECT COUNT(*) AS n FROM board_members WHERE board_id = ?').get(boardId) as { n: number }).n;
}

function linkCount(ctx: Ctx, boardId: string): number {
  return (ctx.db.prepare('SELECT COUNT(*) AS n FROM board_links WHERE board_id = ?').get(boardId) as { n: number }).n;
}

interface MemberRow extends Visible {
  readonly role: string;
  readonly added_at: number;
  readonly via_link: string | null;
}

const MEMBER_SELECT = `SELECT ${USER_FIELDS}, m.role, m.added_at, m.via_link FROM board_members m JOIN users u ON u.id = m.user_id`;

function toMember(row: MemberRow): BoardMember {
  return { user: publicUser(row), role: row.role === 'editor' ? 'editor' : 'viewer', addedAt: row.added_at, viaLink: row.via_link };
}

/** One member of the board (null when that user is not a member of THIS board). */
function memberOf(ctx: Ctx, boardId: string, userId: string): BoardMember | null {
  const row = ctx.db.prepare(`${MEMBER_SELECT} WHERE m.board_id = ? AND m.user_id = ?`).get(boardId, userId) as MemberRow | undefined;
  return row ? toMember(row) : null;
}

function owner(ctx: Ctx, access: BoardAccess): PublicUser {
  return publicUserById(ctx, access.ownerId) ?? { id: access.ownerId, username: '', displayName: '', avatar: 0 };
}

// ---- GET boards/:id/sharing

function getSharing(ctx: Ctx, r: RouteRequest, boardId: string): void {
  sendJson(r.res, 200, sharingOf(ctx, requireUser(ctx, r), boardId));
}

/** Who has the board (managers; others only `you`). Also used by the MCP tool share_board. */
export function sharingOf(ctx: Ctx, auth: UserPrincipal, boardId: string): BoardSharing {
  const access = requireBoard(ctx, auth, boardId, 'view');
  const base = { you: access.role, owner: owner(ctx, access), outsideSharing: outsideSharing(ctx, access.orgId) };
  if (!access.manage) return { ...base, members: [], links: [], overrides: [] };
  const members = (ctx.db.prepare(`${MEMBER_SELECT} WHERE m.board_id = ? ORDER BY m.added_at, m.user_id`).all(boardId) as unknown as MemberRow[]).map(
    toMember,
  );
  const links: BoardLink[] = [];
  if (!access.key.legacy) {
    const rows = ctx.db
      .prepare('SELECT id, role, created_at, token_sealed, opened_at FROM board_links WHERE board_id = ? ORDER BY created_at, rowid')
      .all(boardId) as unknown as { id: string; role: string; created_at: number; token_sealed: Uint8Array; opened_at: number | null }[];
    for (const row of rows) {
      links.push({
        id: row.id,
        role: row.role === 'editor' ? 'editor' : 'viewer',
        token: linkToken(access, row.id, row.token_sealed),
        createdAt: row.created_at,
        openedAt: row.opened_at,
      });
    }
  }
  const overrides: BoardSharing['overrides'] =
    access.orgId === null
      ? []
      : (
          ctx.db
            .prepare(`SELECT ${USER_FIELDS}, a.access FROM board_access a JOIN users u ON u.id = a.user_id WHERE a.board_id = ? ORDER BY u.username`)
            .all(boardId) as unknown as (Visible & { access: string })[]
        )
          .filter((row) => ACCESS_VALUES.has(row.access))
          .map((row) => ({ user: publicUser(row), access: row.access as MemberAccess }));
  return { ...base, members, links, overrides };
}

// ---- members

async function invite(ctx: Ctx, r: RouteRequest, boardId: string): Promise<void> {
  const auth = requireUser(ctx, r);
  requireBoard(ctx, auth, boardId, 'manage');
  const address = clientAddress(r.req);
  inviteAllowed(ctx, auth, address);
  const body = await readJson(r.req, BODY_BYTES);
  sendJson(r.res, 200, await inviteMember(ctx, auth, boardId, body['username'], body['role'], null));
}

/** Invitations are rate limited per manager and per address: like username lookups, they tell whether a name exists. */
function inviteAllowed(ctx: Ctx, auth: UserPrincipal, address: string): void {
  const wait =
    ctx.limiter.take(`invite ${rateLimitKey(address)}`, INVITES_PER_ADDRESS, INVITE_WINDOW_MS) ||
    ctx.limiter.take(`invite user ${auth.userId}`, INVITES_PER_USER, INVITE_WINDOW_MS);
  if (wait > 0) {
    throw new HttpError(429, 'rate_limited', 'Too many invitations. Try again in a moment.', { retryAfterS: Math.ceil(wait / 1000) });
  }
}

/**
 * Makes `username` a member with `role`. `address` not null: the rate limits
 * are taken here (the MCP tool share_board; the route takes them before it
 * reads its body).
 */
export async function inviteMember(ctx: Ctx, auth: UserPrincipal, boardId: string, username: unknown, roleValue: unknown, address: string | null): Promise<BoardMember> {
  const first = requireBoard(ctx, auth, boardId, 'manage');
  if (address !== null) inviteAllowed(ctx, auth, address);
  const role = readRole(roleValue);
  const name = typeof username === 'string' ? username.trim().toLowerCase() : '';
  if (!USERNAME_PATTERN.test(name)) throw userNotFound();
  stillValid(ctx, auth);

  /** Everything that can refuse, checked once now (before an upgrade) and again inside the transaction. */
  const target = (access: BoardAccess): string => {
    const user = ctx.db.userByName(name);
    if (!user || user.status !== 'active') throw userNotFound();
    if (user.id === access.ownerId || user.id === auth.userId || memberOf(ctx, boardId, user.id)) {
      throw new HttpError(409, 'already_member', 'That person is already a member.');
    }
    if (!outsideSharing(ctx, access.orgId) && !(access.orgId !== null && activeInOrg(ctx, user.id, access.orgId))) throw outsideForbidden();
    if (memberCount(ctx, boardId) >= MAX_BOARD_MEMBERS) throw tooManyMembers();
    inviteeKey(ctx, user.id); // 409 'not_ready' before any work
    return user.id;
  };
  target(first);
  await keyedBoard(ctx, auth, first);

  const member = ctx.db.transaction((): BoardMember => {
    const access = recheck(ctx, auth, boardId, 'manage');
    const userId = target(access);
    putMember(ctx, access, userId, role);
    const added = memberOf(ctx, boardId, userId);
    if (!added) throw new Error('The new member is missing.');
    return added;
  });
  ctx.live.revalidate({ boardId });
  return member;
}

async function changeRole(ctx: Ctx, r: RouteRequest, boardId: string, userId: string): Promise<void> {
  const auth = requireUser(ctx, r);
  requireBoard(ctx, auth, boardId, 'manage');
  if (!memberOf(ctx, boardId, userId)) throw notFound();
  const body = await readJson(r.req, BODY_BYTES);
  sendJson(r.res, 200, setMemberRole(ctx, auth, boardId, userId, body['role']));
}

export function setMemberRole(ctx: Ctx, auth: UserPrincipal, boardId: string, userId: string, roleValue: unknown): BoardMember {
  requireBoard(ctx, auth, boardId, 'manage');
  if (!memberOf(ctx, boardId, userId)) throw notFound();
  const role = readRole(roleValue);
  const member = ctx.db.transaction((): BoardMember => {
    recheck(ctx, auth, boardId, 'manage');
    if (!memberOf(ctx, boardId, userId)) throw notFound();
    // via_link stays: someone whose role came from a link still goes with it (as the Share dialog's copy shows).
    ctx.db.prepare('UPDATE board_members SET role = ? WHERE board_id = ? AND user_id = ?').run(role, boardId, userId);
    return memberOf(ctx, boardId, userId)!;
  });
  ctx.live.revalidate({ boardId });
  return member;
}

/** Kick (a manager) or leave (the member themselves). */
function removeMember(ctx: Ctx, r: RouteRequest, boardId: string, userId: string): void {
  dropMember(ctx, requireUser(ctx, r), boardId, userId);
  sendEmpty(r.res);
}

export function dropMember(ctx: Ctx, auth: UserPrincipal, boardId: string, userId: string): void {
  ctx.db.transaction(() => {
    const access = recheck(ctx, auth, boardId, 'view');
    if (userId !== auth.userId) checkNeed(access, 'manage');
    const gone = ctx.db.prepare('DELETE FROM board_members WHERE board_id = ? AND user_id = ?').run(boardId, userId);
    if (Number(gone.changes) === 0) throw notFound();
  });
  ctx.live.revalidate({ boardId });
}

// ---- links

async function addLink(ctx: Ctx, r: RouteRequest, boardId: string): Promise<void> {
  const auth = requireUser(ctx, r);
  requireBoard(ctx, auth, boardId, 'manage');
  const body = await readJson(r.req, BODY_BYTES);
  sendJson(r.res, 201, await newLink(ctx, auth, boardId, body['role']));
}

export async function newLink(ctx: Ctx, auth: UserPrincipal, boardId: string, roleValue: unknown): Promise<BoardLink> {
  const first = requireBoard(ctx, auth, boardId, 'manage');
  const role = readRole(roleValue);
  stillValid(ctx, auth);
  const allowed = (access: BoardAccess): void => {
    if (!outsideSharing(ctx, access.orgId)) throw outsideForbidden();
    if (linkCount(ctx, boardId) >= MAX_BOARD_LINKS) throw tooManyLinks();
  };
  allowed(first);
  await keyedBoard(ctx, auth, first);
  const link = ctx.db.transaction((): BoardLink => {
    const access = recheck(ctx, auth, boardId, 'manage');
    allowed(access);
    if (access.key.legacy) throw new HttpError(409, 'conflict', 'The board is being prepared for sharing. Try again.');
    const made = createLink(ctx, access, role);
    return { id: made.id, role, token: made.token, createdAt: made.createdAt, openedAt: 0 };
  });
  ctx.live.revalidate({ boardId });
  return link;
}

/**
 * The link and, unless ?members=keep, the members whose role it gave, in one
 * transaction: whoever joined through it, and whoever it raised (access.ts
 * putMember records the raising link), is removed.
 */
function removeLink(ctx: Ctx, r: RouteRequest, boardId: string, linkId: string): void {
  dropLink(ctx, requireUser(ctx, r), boardId, linkId, r.query.get('members') === 'keep');
  sendEmpty(r.res);
}

export function dropLink(ctx: Ctx, auth: UserPrincipal, boardId: string, linkId: string, keep: boolean): void {
  ctx.db.transaction(() => {
    recheck(ctx, auth, boardId, 'manage');
    const gone = ctx.db.prepare('DELETE FROM board_links WHERE id = ? AND board_id = ?').run(linkId, boardId);
    if (Number(gone.changes) === 0) throw notFound();
    if (keep) return;
    ctx.db.prepare('DELETE FROM board_members WHERE board_id = ? AND via_link = ?').run(boardId, linkId);
  });
  ctx.live.revalidate({ boardId });
}

// ---- PUT boards/:id/access/:userId

async function setAccess(ctx: Ctx, r: RouteRequest, boardId: string, userId: string): Promise<void> {
  const auth = requireUser(ctx, r);
  const first = requireBoard(ctx, auth, boardId, 'manage');
  /** Only an active member of the board's own organization has an access setting here. */
  const check = (access: BoardAccess): void => {
    if (access.orgId === null || !activeInOrg(ctx, userId, access.orgId)) throw notFound();
  };
  check(first);
  const body = await readJson(r.req, BODY_BYTES);
  const value = body['access'];
  if (!ACCESS_VALUES.has(value)) throw invalid('The access is default, none, view or edit.');
  ctx.db.transaction(() => {
    check(recheck(ctx, auth, boardId, 'manage'));
    if (value === 'default') {
      ctx.db.prepare('DELETE FROM board_access WHERE board_id = ? AND user_id = ?').run(boardId, userId);
    } else {
      ctx.db
        .prepare('INSERT INTO board_access (board_id, user_id, access) VALUES (?, ?, ?) ON CONFLICT (board_id, user_id) DO UPDATE SET access = excluded.access')
        .run(boardId, userId, value as string);
    }
  });
  ctx.live.revalidate({ boardId });
  sendEmpty(r.res);
}

// ---- share links

/** A link's opened_at is written at most this often. */
const OPENED_EVERY_MS = 60_000;

/** Someone opens the board through the link: BoardLink.openedAt. Only when, never who. */
function linkOpened(ctx: Ctx, linkId: string): void {
  const now = ctx.now();
  ctx.db.prepare('UPDATE board_links SET opened_at = ? WHERE id = ? AND (opened_at IS NULL OR opened_at <= ?)').run(now, linkId, now - OPENED_EVERY_MS);
}

function shareInfo(ctx: Ctx, r: RouteRequest): void {
  const link = findLink(ctx, r);
  const access = link ? openBoard(ctx, link, link.boardId) : null;
  if (!link || !access) throw notFound();
  const info: ShareInfo = {
    boardId: access.row.id,
    boardName: access.key.open('name', access.row.name).toString('utf8'),
    role: link.role,
    owner: owner(ctx, access),
  };
  linkOpened(ctx, link.linkId);
  sendJson(r.res, 200, info);
}

/** The signed-in user becomes a member with the link's role; someone who already has a higher (or the same) role keeps theirs. */
function join(ctx: Ctx, r: RouteRequest): void {
  const auth = requireSession(ctx, r);
  const link = findLink(ctx, r);
  if (!link) throw notFound();
  const boardId = link.boardId;
  const meta = ctx.db.transaction(() => {
    stillValid(ctx, auth);
    const row = ctx.db.board(boardId);
    if (!row || !ctx.db.prepare('SELECT 1 FROM board_links WHERE id = ? AND board_id = ?').get(link.linkId, boardId)) throw notFound();
    if (!outsideSharing(ctx, row.org_id)) throw outsideForbidden();
    const viaLink = openBoard(ctx, link, boardId);
    if (!viaLink) throw notFound();
    const had = openBoard(ctx, auth, boardId);
    if (!had || RANK[had.role] < RANK[link.role]) {
      if (!memberOf(ctx, boardId, auth.userId) && memberCount(ctx, boardId) >= MAX_BOARD_MEMBERS) throw tooManyMembers();
      putMember(ctx, viaLink, auth.userId, link.role, link.linkId);
    }
    const now = openBoard(ctx, auth, boardId);
    if (!now) throw notFound();
    linkOpened(ctx, link.linkId);
    return toMeta(ctx, now);
  });
  ctx.live.revalidate({ boardId });
  sendJson(r.res, 200, meta);
}

/** The methods of a path this module answers, or null (api.ts then asks the next module). */
export function routes(ctx: Ctx, r: RouteRequest): Methods | null {
  const [first, second, sub, subId, ...rest] = r.segments;
  if (first === 'share') {
    if (second === undefined) return { GET: () => shareInfo(ctx, r) };
    if (second === 'join' && sub === undefined) return { POST: () => join(ctx, r) };
    return null;
  }
  if (first !== 'boards' || second === undefined || !ID_PATTERN.test(second) || rest.length > 0) return null;
  const boardId = second;
  const nested = subId !== undefined && ID_PATTERN.test(subId) ? subId : null;
  switch (sub) {
    case 'sharing':
      return subId === undefined ? { GET: () => getSharing(ctx, r, boardId) } : null;
    case 'members':
      if (subId === undefined) return { POST: () => invite(ctx, r, boardId) };
      return nested
        ? { PATCH: () => changeRole(ctx, r, boardId, nested), DELETE: () => removeMember(ctx, r, boardId, nested) }
        : null;
    case 'links':
      if (subId === undefined) return { POST: () => addLink(ctx, r, boardId) };
      return nested ? { DELETE: () => removeLink(ctx, r, boardId, nested) } : null;
    case 'access':
      return nested ? { PUT: () => setAccess(ctx, r, boardId, nested) } : null;
    default:
      return null;
  }
}
