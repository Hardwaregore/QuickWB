/**
 * Who may open a board, as what, and with which key.
 *
 * Every board made since schema v2 has a random board key (BK) that seals its
 * name, data and files. The owner unwraps it with their DEK, a member with
 * their private key, a link with linkKey(token), an active organization member
 * with the organization key (OK, sealed to their public key) and then the
 * board's org_wrapped_key.
 *
 * A legacy board (wrapped_key NULL) is still sealed directly with its owner's
 * DEK under the old additional data. upgradeBoard gives it a key without
 * holding up the server: one transaction re-seals the name and data and sets
 * wrapped_key (ensureBoardKey), then the files are re-sealed one per
 * transaction (assets.key_gen 0 -> 1), yielding between them. Readers go by
 * each file's own marker (assetKey), so a board halfway through still opens;
 * only its owner can read the files not done yet (anyone else gets 404 and
 * tries again). Writers choose their key inside their own transaction.
 *
 * Roles follow protocol-sharing.ts. The owner: 'owner'. On an organization's
 * board an active member gets, first match wins: org owner / admin = edit +
 * manage; the board's per-member exception; their own setting; the policy
 * ('none' = nothing from the organization). A direct board membership counts
 * too, and the higher of the two wins. While the organization forbids sharing
 * outside it, links and direct members who are not active org members open
 * nothing. The roles come from the clear membership graph alone (grantFor),
 * so a live stream's access can be checked again without any key
 * (recheckAccess); the key is unwrapped only for the way that won.
 *
 * Unknown boards and boards the caller cannot open are both null (404).
 */
import { randomBytes } from 'node:crypto';
import type { Ctx, LinkPrincipal, LiveState, Principal, RouteRequest, UserPrincipal } from './context.ts';
import { linkKey, newKey, openSealed, publicKeyOf as derivePublicKey, randomId, seal, sealTo, sha256, unseal } from './crypto.ts';
import { KEY_GEN_BOARD, KEY_GEN_LEGACY, type AssetRow, type BoardRow } from './db.ts';
import { HttpError, notFound } from './http.ts';
import { publicUserById } from './profile.ts';
import { AI_TOOLS, type AiTool, type AssetMeta, type BoardData, type BoardMeta, type BoardRole, type LiveInfo } from './protocol.ts';
import type { TokenScope } from './protocol-mcp.ts';
import { DEFAULT_ORG_POLICY, type MemberAccess, type OrgPolicy, type OrgRole, type ShareRole } from './protocol-sharing.ts';
import { carriesLink, checkToken, ensureKeyPair, findLink, findUser, LINK_TOKEN_BYTES, unauthenticated } from './sessions.ts';
import { quotaOf } from './settings.ts';

export type BoardPart = 'name' | 'data' | 'asset-meta' | 'asset';

export interface BoardKey {
  readonly key: Buffer;
  /** Sealed with the owner's DEK under the v1 additional data. */
  readonly legacy: boolean;
  aad(kind: BoardPart, assetId?: string): string[];
  seal(kind: BoardPart, plaintext: Uint8Array, assetId?: string): Buffer;
  open(kind: BoardPart, sealed: Uint8Array, assetId?: string): Buffer;
}

export interface BoardAccess {
  readonly row: BoardRow;
  readonly ownerId: string;
  readonly orgId: string | null;
  readonly role: BoardRole;
  readonly manage: boolean;
  readonly via: 'owner' | 'member' | 'org' | 'link';
  readonly key: BoardKey;
  /** Anyone but the owner can open it (or the owner has a 'write' access token): it is edited live. */
  readonly shared: boolean;
  /** Who opened it. */
  readonly principal: Principal;
}

export type Need = 'view' | 'edit' | 'manage';

const RANK: Readonly<Record<BoardRole, number>> = { viewer: 1, editor: 2, owner: 3 };

export function boardKey(row: Pick<BoardRow, 'id' | 'user_id'>, key: Buffer, legacy: boolean): BoardKey {
  const aad = (kind: BoardPart, assetId?: string): string[] => {
    const ids = assetId === undefined ? [row.id] : [row.id, assetId];
    // v1 named the owner too: ['board-name', ownerId, boardId].
    return legacy ? [kindTag(kind), row.user_id, ...ids] : [kindTag(kind), ...ids];
  };
  return {
    key,
    legacy,
    aad,
    seal: (kind, plaintext, assetId) => seal(key, plaintext, aad(kind, assetId)),
    open: (kind, sealed, assetId) => unseal(key, sealed, aad(kind, assetId)),
  };
}

function kindTag(kind: BoardPart): string {
  return kind === 'name' ? 'board-name' : kind === 'data' ? 'board-data' : kind;
}

// ---- key wrapping (the one place these additional data are written down)

export const sealBoardKeyForOwner = (dek: Buffer, bk: Buffer, boardId: string, ownerId: string): Buffer =>
  seal(dek, bk, ['board-key', boardId, ownerId]);
export const sealBoardKeyForMember = (publicKey: Uint8Array, bk: Buffer, boardId: string, userId: string): Buffer =>
  sealTo(publicKey, bk, ['board-member', boardId, userId]);
export const sealBoardKeyForLink = (token: Uint8Array, bk: Buffer, boardId: string, linkId: string): Buffer =>
  seal(linkKey(token), bk, ['board-link', boardId, linkId]);
export const sealBoardKeyForOrg = (ok: Buffer, bk: Buffer, boardId: string, orgId: string): Buffer =>
  seal(ok, bk, ['board-org-key', boardId, orgId]);
export const sealOrgKeyForMember = (publicKey: Uint8Array, ok: Buffer, orgId: string, userId: string): Buffer =>
  sealTo(publicKey, ok, ['org-member-key', orgId, userId]);
export const sealOrgName = (ok: Buffer, orgId: string, name: string): Buffer =>
  seal(ok, Buffer.from(name, 'utf8'), ['org-name', orgId]);
export const openOrgName = (ok: Buffer, orgId: string, sealed: Uint8Array): string =>
  unseal(ok, sealed, ['org-name', orgId]).toString('utf8');

// ---- users and organizations

/**
 * The caller's key pair, made first when they have none. The stored public key
 * is in the clear, so it is checked against the sealed private key every time:
 * one that was replaced on disk (to have later invitations sealed to someone
 * else) is refused with a log line and 500.
 */
export function userKeys(ctx: Ctx, auth: UserPrincipal): { publicKey: Buffer; privateKey: Buffer } {
  for (let attempt = 0; attempt < 2; attempt++) {
    const row = ctx.db.prepare('SELECT public_key, private_key FROM users WHERE id = ?').get(auth.userId) as
      | { public_key: Uint8Array | null; private_key: Uint8Array | null }
      | undefined;
    if (!row) throw unauthenticated();
    if (row.public_key && row.private_key) {
      const privateKey = unseal(auth.dek, row.private_key, ['user-key', auth.userId]);
      const publicKey = Buffer.from(row.public_key);
      if (!derivePublicKey(privateKey).equals(publicKey)) {
        ctx.log(`[quickwb] the stored public key of user ${auth.userId} does not match their private key; refusing to use it`);
        throw new HttpError(500, 'server_error', 'Something went wrong on the server.');
      }
      return { publicKey, privateKey };
    }
    ensureKeyPair(ctx.db, auth.userId, auth.dek);
  }
  throw new Error('The key pair could not be made.');
}

/** A user's public key, or null when they have none yet (409 'not_ready' for whoever wants to share with them). */
export function publicKeyOf(ctx: Ctx, userId: string): Buffer | null {
  const row = ctx.db.prepare('SELECT public_key FROM users WHERE id = ?').get(userId) as { public_key: Uint8Array | null } | undefined;
  return row?.public_key ? Buffer.from(row.public_key) : null;
}

export const userNotFound = (): HttpError => new HttpError(404, 'user_not_found', 'There is nobody with that username.');

/**
 * The public key to seal a board or organization key to when inviting
 * `userId`: 404 'user_not_found' for an unknown account or one that is not
 * active (pending, banned: they look the same as unknown), 409 'not_ready'
 * for an active one without a key pair yet.
 */
export function inviteeKey(ctx: Ctx, userId: string): Buffer {
  const row = ctx.db.prepare('SELECT status, public_key FROM users WHERE id = ?').get(userId) as
    | { status: string; public_key: Uint8Array | null }
    | undefined;
  if (!row || row.status !== 'active') throw userNotFound();
  if (!row.public_key) {
    throw new HttpError(409, 'not_ready', 'That person has not signed in since sharing was added. Ask them to sign in once.');
  }
  return Buffer.from(row.public_key);
}

export interface OrgMembership {
  readonly role: OrgRole;
  readonly status: 'invited' | 'active';
  readonly access: MemberAccess;
  readonly ai: Readonly<Partial<Record<AiTool, boolean>>>;
}

const MEMBER_ACCESS: ReadonlySet<unknown> = new Set(['default', 'none', 'view', 'edit']);

/** An AI switch map: only known tools with boolean values survive. */
export function parseAiSwitches(value: unknown): Partial<Record<AiTool, boolean>> {
  const out: Partial<Record<AiTool, boolean>> = {};
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return out;
  for (const tool of AI_TOOLS) {
    const on = (value as Record<string, unknown>)[tool];
    if (typeof on === 'boolean') out[tool] = on;
  }
  return out;
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

export function orgRole(ctx: Ctx, userId: string, orgId: string): OrgMembership | null {
  const row = ctx.db.prepare('SELECT role, status, access, ai FROM org_members WHERE org_id = ? AND user_id = ?').get(orgId, userId) as
    | { role: string; status: string; access: string; ai: string }
    | undefined;
  if (!row) return null;
  const role: OrgRole = row.role === 'owner' || row.role === 'admin' ? row.role : 'member';
  return {
    role,
    status: row.status === 'active' ? 'active' : 'invited',
    access: MEMBER_ACCESS.has(row.access) ? (row.access as MemberAccess) : 'default',
    ai: parseAiSwitches(parseJson(row.ai)),
  };
}

/** The organization's policy (defaults for anything missing), or null for an unknown organization. */
export function orgPolicy(ctx: Ctx, orgId: string): OrgPolicy | null {
  const row = ctx.db.prepare('SELECT policy FROM orgs WHERE id = ?').get(orgId) as { policy: string } | undefined;
  if (!row) return null;
  return parsePolicy(parseJson(row.policy));
}

export function parsePolicy(value: unknown): OrgPolicy {
  const v = (typeof value === 'object' && value !== null ? value : {}) as Record<string, unknown>;
  const access = v['defaultAccess'];
  return {
    defaultAccess: access === 'none' || access === 'view' || access === 'edit' ? access : DEFAULT_ORG_POLICY.defaultAccess,
    membersCreateBoards: typeof v['membersCreateBoards'] === 'boolean' ? v['membersCreateBoards'] : DEFAULT_ORG_POLICY.membersCreateBoards,
    outsideSharing: typeof v['outsideSharing'] === 'boolean' ? v['outsideSharing'] : DEFAULT_ORG_POLICY.outsideSharing,
    ai: parseAiSwitches(v['ai']),
  };
}

/** The organization key, for an ACTIVE member; else null. */
export function orgKey(ctx: Ctx, auth: UserPrincipal, orgId: string): Buffer | null {
  const row = ctx.db
    .prepare("SELECT wrapped_key FROM org_members WHERE org_id = ? AND user_id = ? AND status = 'active'")
    .get(orgId, auth.userId) as { wrapped_key: Uint8Array } | undefined;
  if (!row) return null;
  return openSealed(userKeys(ctx, auth).privateKey, row.wrapped_key, ['org-member-key', orgId, auth.userId]);
}

/** The AI tools that are on for an active member of the organization: their own switches win over the policy. */
export function aiAllowed(ctx: Ctx, userId: string, orgId: string): AiTool[] {
  const member = orgRole(ctx, userId, orgId);
  const policy = orgPolicy(ctx, orgId);
  if (!member || member.status !== 'active' || !policy) return [];
  return AI_TOOLS.filter((tool) => member.ai[tool] ?? policy.ai[tool] ?? true);
}

/** The tools the board's organization turns off for this caller ([] for a personal board). */
export function aiOff(ctx: Ctx, access: BoardAccess): AiTool[] {
  if (!access.orgId) return [];
  const policy = orgPolicy(ctx, access.orgId);
  if (!policy) return [];
  if (access.principal.kind === 'user' && orgRole(ctx, access.principal.userId, access.orgId)?.status === 'active') {
    const on = new Set(aiAllowed(ctx, access.principal.userId, access.orgId));
    return AI_TOOLS.filter((tool) => !on.has(tool));
  }
  return AI_TOOLS.filter((tool) => policy.ai[tool] === false);
}

/** Bytes a user may store with the boards they own. */
export function quotaFor(ctx: Ctx, ownerId: string): number {
  const row = ctx.db.prepare('SELECT quota_bytes FROM users WHERE id = ?').get(ownerId) as { quota_bytes: number | null } | undefined;
  return quotaOf(ctx, row?.quota_bytes ?? null);
}

// ---- boards

/** Anyone but the owner can open it: members, links or an organization. */
export function boardWithOthers(ctx: Ctx, row: Pick<BoardRow, 'id' | 'org_id'>): boolean {
  if (row.org_id !== null) return true;
  if (ctx.db.prepare('SELECT 1 FROM board_members WHERE board_id = ? LIMIT 1').get(row.id)) return true;
  return Boolean(ctx.db.prepare('SELECT 1 FROM board_links WHERE board_id = ? LIMIT 1').get(row.id));
}

/** Edited live: other people can open it, or the owner has a 'write' access token. */
export function boardShared(ctx: Ctx, row: Pick<BoardRow, 'id' | 'user_id' | 'org_id'>): boolean {
  return boardWithOthers(ctx, row) || ctx.db.hasWriteToken(row.user_id);
}

/** How a user reaches a board, from the clear membership graph alone. */
export interface Grant {
  readonly role: BoardRole;
  readonly manage: boolean;
  readonly via: 'owner' | 'member' | 'org';
}

/** Caches one user's organization roles and policies over several boards. */
class Graph {
  private readonly roles = new Map<string, OrgMembership | null>();
  private readonly policies = new Map<string, OrgPolicy | null>();
  private readonly ctx: Ctx;
  readonly userId: string;

  constructor(ctx: Ctx, userId: string) {
    this.ctx = ctx;
    this.userId = userId;
  }

  role(orgId: string): OrgMembership | null {
    if (!this.roles.has(orgId)) this.roles.set(orgId, orgRole(this.ctx, this.userId, orgId));
    return this.roles.get(orgId)!;
  }

  policy(orgId: string): OrgPolicy | null {
    if (!this.policies.has(orgId)) this.policies.set(orgId, orgPolicy(this.ctx, orgId));
    return this.policies.get(orgId)!;
  }
}

/** The best of: owner; direct membership; the organization's access rules (protocol-sharing.ts). Null = nothing. */
function grantFor(ctx: Ctx, graph: Graph, row: BoardRow): Grant | null {
  const userId = graph.userId;
  if (row.user_id === userId) return { role: 'owner', manage: true, via: 'owner' };
  const found: Grant[] = [];
  const org = row.org_id;
  const membership = org ? graph.role(org) : null;
  const activeInOrg = membership?.status === 'active';
  const policy = org ? graph.policy(org) : null;
  const outsideAllowed = !org || policy?.outsideSharing !== false || activeInOrg;

  const member = ctx.db.prepare('SELECT role FROM board_members WHERE board_id = ? AND user_id = ?').get(row.id, userId) as
    | { role: string }
    | undefined;
  if (member && outsideAllowed) found.push({ role: member.role === 'editor' ? 'editor' : 'viewer', manage: false, via: 'member' });

  if (org && membership && activeInOrg && policy && row.org_wrapped_key) {
    if (membership.role === 'owner' || membership.role === 'admin') {
      found.push({ role: 'editor', manage: true, via: 'org' });
    } else {
      const exception = ctx.db.prepare('SELECT access FROM board_access WHERE board_id = ? AND user_id = ?').get(row.id, userId) as
        | { access: string }
        | undefined;
      const chosen =
        exception && MEMBER_ACCESS.has(exception.access) && exception.access !== 'default'
          ? exception.access
          : membership.access !== 'default'
            ? membership.access
            : policy.defaultAccess;
      if (chosen === 'edit') found.push({ role: 'editor', manage: false, via: 'org' });
      else if (chosen === 'view') found.push({ role: 'viewer', manage: false, via: 'org' });
    }
  }
  return found.reduce<Grant | null>((a, b) => {
    if (!a) return b;
    if (RANK[b.role] !== RANK[a.role]) return RANK[b.role] > RANK[a.role] ? b : a;
    return b.manage && !a.manage ? b : a;
  }, null);
}

/** Opens boards for one caller: the membership graph decides, then the key of the way that won is unwrapped. */
class Resolver {
  private privateKey: Buffer | null = null;
  private readonly orgKeys = new Map<string, Buffer | null>();
  private readonly graph: Graph;
  private readonly ctx: Ctx;
  readonly auth: UserPrincipal;

  constructor(ctx: Ctx, auth: UserPrincipal) {
    this.ctx = ctx;
    this.auth = auth;
    this.graph = new Graph(ctx, auth.userId);
  }

  private ownPrivateKey(): Buffer {
    this.privateKey ??= userKeys(this.ctx, this.auth).privateKey;
    return this.privateKey;
  }

  private orgKey(orgId: string): Buffer | null {
    if (!this.orgKeys.has(orgId)) this.orgKeys.set(orgId, orgKey(this.ctx, this.auth, orgId));
    return this.orgKeys.get(orgId)!;
  }

  private key(row: BoardRow, via: Grant['via']): Buffer {
    const { ctx, auth } = this;
    if (via === 'owner') return row.wrapped_key ? unseal(auth.dek, row.wrapped_key, ['board-key', row.id, row.user_id]) : auth.dek;
    if (via === 'member') {
      const member = ctx.db.prepare('SELECT wrapped_key FROM board_members WHERE board_id = ? AND user_id = ?').get(row.id, auth.userId) as
        | { wrapped_key: Uint8Array }
        | undefined;
      if (!member) throw new Error('The membership is gone.');
      return openSealed(this.ownPrivateKey(), member.wrapped_key, ['board-member', row.id, auth.userId]);
    }
    const ok = row.org_id ? this.orgKey(row.org_id) : null;
    if (!ok || !row.org_wrapped_key) throw new Error('The organization key is missing.');
    return unseal(ok, row.org_wrapped_key, ['board-org-key', row.id, row.org_id!]);
  }

  open(row: BoardRow): BoardAccess | null {
    const grant = grantFor(this.ctx, this.graph, row);
    if (!grant) return null;
    const legacy = grant.via === 'owner' && row.wrapped_key === null;
    return {
      row,
      ownerId: row.user_id,
      orgId: row.org_id,
      role: grant.role,
      manage: grant.manage,
      via: grant.via,
      key: boardKey(row, this.key(row, grant.via), legacy),
      shared: boardShared(this.ctx, row),
      principal: this.auth,
    };
  }
}

/** Links count only while the board has a key and its organization (if any) allows sharing outside it. */
function linkOpens(ctx: Ctx, row: BoardRow): boolean {
  if (row.wrapped_key === null) return false;
  return !row.org_id || orgPolicy(ctx, row.org_id)?.outsideSharing !== false;
}

function openForLink(ctx: Ctx, link: LinkPrincipal, row: BoardRow): BoardAccess | null {
  if (link.boardId !== row.id || !linkOpens(ctx, row)) return null;
  return {
    row,
    ownerId: row.user_id,
    orgId: row.org_id,
    role: link.role,
    manage: false,
    via: 'link',
    key: boardKey(row, link.boardKey, false),
    shared: true,
    principal: link,
  };
}

/** What the principal may do with the board, or null (404). */
export function openBoard(ctx: Ctx, principal: Principal, boardId: string): BoardAccess | null {
  const row = ctx.db.board(boardId);
  if (!row) return null;
  return principal.kind === 'link' ? openForLink(ctx, principal, row) : new Resolver(ctx, principal).open(row);
}

/** Who holds a live stream, as the stream remembers them (no keys). */
export type StreamHolder =
  | {
      readonly kind: 'user';
      readonly userId: string;
      /** A 'read' access token only ever views. */
      readonly tokenScope?: TokenScope;
      /** SHA-256 of the session or token the stream was opened with: when given, it must still exist (and a session be unexpired). */
      readonly tokenHash?: Buffer;
    }
  | { readonly kind: 'link'; readonly linkId: string };

/**
 * The access check again, for an open live stream: from the clear membership
 * graph and the user's status only, so no DEK is needed. Null = the stream must
 * end ('gone'); a different role than the stream had = 'role'.
 */
export function recheckAccess(ctx: Ctx, who: StreamHolder, boardId: string): { role: BoardRole } | null {
  const row = ctx.db.board(boardId);
  if (!row) return null;
  if (who.kind === 'link') {
    const link = ctx.db.prepare('SELECT role FROM board_links WHERE id = ? AND board_id = ?').get(who.linkId, boardId) as
      | { role: string }
      | undefined;
    if (!link || !linkOpens(ctx, row)) return null;
    return { role: link.role === 'editor' ? 'editor' : 'viewer' };
  }
  const user = ctx.db.prepare('SELECT status FROM users WHERE id = ?').get(who.userId) as { status: string } | undefined;
  if (!user || user.status !== 'active') return null;
  if (who.tokenHash !== undefined) {
    const alive =
      ctx.db.prepare('SELECT 1 FROM sessions WHERE token_hash = ? AND user_id = ? AND expires_at > ?').get(who.tokenHash, who.userId, ctx.now()) ??
      ctx.db.prepare('SELECT 1 FROM api_tokens WHERE token_hash = ? AND user_id = ?').get(who.tokenHash, who.userId);
    if (!alive) return null;
  }
  const grant = grantFor(ctx, new Graph(ctx, who.userId), row);
  if (!grant) return null;
  return { role: who.tokenScope === 'read' ? 'viewer' : grant.role };
}

/** Throws 403 when `access` does not reach `need`: 'read_only' for a viewer who would edit, else 'forbidden'. */
export function checkNeed(access: BoardAccess, need: Need): void {
  if (need === 'edit' && access.role === 'viewer') throw new HttpError(403, 'read_only', 'You can only look at this board.');
  if (need === 'manage' && !access.manage) {
    throw access.role === 'viewer'
      ? new HttpError(403, 'read_only', 'You can only look at this board.')
      : new HttpError(403, 'forbidden', 'Only the board’s owner can do this.');
  }
}

/** 404 without access; 403 'read_only' / 'forbidden' below `need`. */
export function requireBoard(ctx: Ctx, principal: Principal, boardId: string, need: Need): BoardAccess {
  const access = openBoard(ctx, principal, boardId);
  if (!access) throw notFound();
  checkNeed(access, need);
  return access;
}

/**
 * The board as the request may open it: its user (session or token, within
 * the token rules) when they can, else its share link. 401 when the request
 * carries neither, 404 when neither opens the board.
 */
export function boardFromRequest(ctx: Ctx, r: RouteRequest, boardId: string, need: Need, links = true): BoardAccess {
  const user = findUser(ctx, r);
  if (user) checkToken(r, user);
  const link = links ? findLink(ctx, r) : null;
  // A link that no longer exists is gone (404 as GET /api/share says), not a sign-in that is missing:
  // the link is its holder's only credential (protocol-sharing.ts).
  if (!user && !link) throw links && carriesLink(r) ? notFound() : unauthenticated();
  const access = (user ? openBoard(ctx, user, boardId) : null) ?? (link ? openBoard(ctx, link, boardId) : null);
  if (!access) throw notFound();
  checkNeed(access, need);
  return access;
}

// ---- the legacy -> board key upgrade

/**
 * The key a stored file was sealed with, by its own marker; null when this
 * caller cannot open it yet (a legacy file that only the owner's DEK opens:
 * 404, and the upgrade will reach it).
 */
export function assetKey(access: BoardAccess, keyGen: number): BoardKey | null {
  if (keyGen !== KEY_GEN_LEGACY) return access.key.legacy ? null : access.key;
  if (access.key.legacy) return access.key;
  const who = access.principal;
  if (access.via !== 'owner' || who.kind !== 'user') return null;
  return boardKey(access.row, who.dek, true);
}

/** What to write in assets.key_gen for a file sealed with `access.key`. */
export const keyGenOf = (key: BoardKey): number => (key.legacy ? KEY_GEN_LEGACY : KEY_GEN_BOARD);

/** The board's files as BoardRecord lists them: those this caller can open now. */
export function assetMetas(ctx: Ctx, access: BoardAccess): AssetMeta[] {
  const out: AssetMeta[] = [];
  for (const asset of ctx.db.assets(access.row.id)) {
    const meta = openAssetMeta(access, asset);
    if (meta) out.push({ id: asset.id, name: meta.name, mime: meta.mime, size: asset.size });
  }
  return out;
}

function openAssetMeta(access: BoardAccess, asset: AssetRow): { name: string; mime: string } | null {
  const key = assetKey(access, asset.key_gen);
  if (!key) return null;
  return JSON.parse(key.open('asset-meta', asset.meta, asset.id).toString('utf8')) as { name: string; mime: string };
}

/**
 * Step one of giving a legacy board its board key (owner only): its name and
 * data are re-sealed and wrapped_key is set, in one short transaction. The
 * files keep their legacy seal (key_gen 0) until resealAssets reaches them;
 * use upgradeBoard to do both. A board that has a key is returned as it is.
 */
export function ensureBoardKey(ctx: Ctx, auth: UserPrincipal, boardId: string): BoardAccess {
  const access = openBoard(ctx, auth, boardId);
  if (!access) throw notFound();
  if (!access.key.legacy) return access;
  ctx.db.transaction(() => {
    const row = ctx.db.board(boardId);
    if (!row || row.user_id !== auth.userId || row.wrapped_key !== null) return;
    const old = boardKey(row, auth.dek, true);
    const bk = newKey();
    const fresh = boardKey(row, bk, false);
    const data = ctx.db.boardData(boardId);
    ctx.db.resealBoard(boardId, {
      wrappedKey: sealBoardKeyForOwner(auth.dek, bk, boardId, auth.userId),
      name: fresh.seal('name', old.open('name', row.name)),
      data: data === null ? null : fresh.seal('data', old.open('data', data)),
    });
  });
  const upgraded = openBoard(ctx, auth, boardId);
  if (!upgraded) throw notFound();
  return upgraded;
}

/** Lets other requests run between two files of an upgrade. */
const yieldNow = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

/**
 * Step two: re-seals the owner's legacy files with the board key, one per
 * transaction, yielding to the event loop between them, at most `max` of them.
 * Returns how many it did. Safe to interrupt and to run again: each file is
 * done once (`WHERE key_gen = 0`), and one replaced meanwhile is skipped.
 */
export async function resealAssets(ctx: Ctx, auth: UserPrincipal, boardId: string, max = Number.POSITIVE_INFINITY): Promise<number> {
  let done = 0;
  while (done < max) {
    const more = ctx.db.transaction((): boolean => {
      const row = ctx.db.board(boardId);
      if (!row || row.user_id !== auth.userId || row.wrapped_key === null) return false;
      const asset = ctx.db.legacyAsset(boardId);
      if (!asset) return false;
      const old = boardKey(row, auth.dek, true);
      const fresh = boardKey(row, unseal(auth.dek, row.wrapped_key, ['board-key', boardId, auth.userId]), false);
      ctx.db.resealAsset(
        boardId,
        asset.id,
        fresh.seal('asset-meta', old.open('asset-meta', asset.meta, asset.id), asset.id),
        fresh.seal('asset', old.open('asset', asset.bytes, asset.id), asset.id),
      );
      return true;
    });
    if (!more) break;
    done++;
    await yieldNow();
  }
  return done;
}

/**
 * The whole upgrade, inside the owner's request: call before a board is
 * shared, moved into an organization or opened live, and whenever its owner
 * opens one an earlier upgrade did not finish. Returns the board as it is now.
 */
export async function upgradeBoard(ctx: Ctx, auth: UserPrincipal, boardId: string): Promise<BoardAccess> {
  const access = ensureBoardKey(ctx, auth, boardId);
  if (access.via !== 'owner' || !ctx.db.hasLegacyAssets(boardId)) return access;
  await resealAssets(ctx, auth, boardId);
  const now = openBoard(ctx, auth, boardId);
  if (!now) throw notFound();
  return now;
}

/** Every board the user can open: their own, shared with them, their organizations'. Best role each, once. */
export function listBoards(ctx: Ctx, auth: UserPrincipal): BoardAccess[] {
  const resolver = new Resolver(ctx, auth);
  const out: BoardAccess[] = [];
  for (const row of ctx.db.ownedBoards(auth.userId)) {
    const access = resolver.open(row);
    if (access) out.push(access);
  }
  for (const id of ctx.db.reachableBoardIds(auth.userId)) {
    const row = ctx.db.board(id);
    const access = row ? resolver.open(row) : null;
    if (access) out.push(access);
  }
  return out.sort((a, b) => b.row.updated_at - a.row.updated_at || b.row.seq - a.row.seq);
}

/** The board's BoardMeta (unseals its name, and the organization's name when the caller can). */
export function toMeta(ctx: Ctx, access: BoardAccess, name?: string): BoardMeta {
  const { row } = access;
  let org: BoardMeta['org'] = null;
  if (row.org_id) {
    let orgName = '';
    if (access.principal.kind === 'user') {
      const ok = orgKey(ctx, access.principal, row.org_id);
      const sealed = ok ? (ctx.db.prepare('SELECT name FROM orgs WHERE id = ?').get(row.org_id) as { name: Uint8Array } | undefined) : undefined;
      if (ok && sealed) orgName = openOrgName(ok, row.org_id, sealed.name);
    }
    org = { id: row.org_id, name: orgName };
  }
  return {
    id: row.id,
    name: name ?? access.key.open('name', row.name).toString('utf8'),
    updatedAt: row.updated_at,
    version: row.version,
    access: { role: access.role, manage: access.manage, via: access.via },
    owner: publicUserById(ctx, row.user_id) ?? { id: row.user_id, username: '', displayName: '', avatar: 0 },
    org,
    shared: access.shared,
    withOthers: boardWithOthers(ctx, row),
  };
}

/** The stored board data as its JSON text, or null for a board never saved. */
export function readBoardJson(ctx: Ctx, access: BoardAccess): string | null {
  const sealed = ctx.db.boardData(access.row.id);
  return sealed ? access.key.open('data', sealed).toString('utf8') : null;
}

export function readBoardData(ctx: Ctx, access: BoardAccess): BoardData | null {
  const json = readBoardJson(ctx, access);
  return json === null ? null : (JSON.parse(json) as BoardData);
}

/** Where the stored data stands in the board's live history (an epoch is made for a row that has none). */
export function storedLive(ctx: Ctx, boardId: string): LiveInfo {
  let row = ctx.db.board(boardId);
  if (row && row.live_epoch === null) {
    ctx.db.ensureLiveEpoch(boardId);
    row = ctx.db.board(boardId);
  }
  if (!row || row.live_epoch === null) throw notFound();
  return { epoch: row.live_epoch, seq: row.live_seq };
}

/** The stored data and its live point: what a room starts from, and what the no-op hub answers. */
export function storedState(ctx: Ctx, access: BoardAccess): LiveState {
  return { data: readBoardData(ctx, access), ...storedLive(ctx, access.row.id) };
}

// ---- sharing primitives (sharing.ts decides who may; these only write the rows)

export interface NewLink {
  readonly id: string;
  /** base64url; goes after LINK_URL_PREFIX. */
  readonly token: string;
  readonly createdAt: number;
}

/** Stores a share link for a board that has a board key. */
export function createLink(ctx: Ctx, access: BoardAccess, role: ShareRole): NewLink {
  if (access.key.legacy) throw new Error('Give the board its key first (upgradeBoard).');
  const raw = randomBytes(LINK_TOKEN_BYTES);
  const id = randomId();
  const createdAt = ctx.now();
  const boardId = access.row.id;
  const token = raw.toString('base64url');
  ctx.db
    .prepare(
      'INSERT INTO board_links (id, board_id, token_hash, role, created_at, wrapped_key, token_sealed, opened_at) VALUES (?, ?, ?, ?, ?, ?, ?, 0)',
    )
    .run(
      id,
      boardId,
      sha256(raw),
      role,
      createdAt,
      sealBoardKeyForLink(raw, access.key.key, boardId, id),
      seal(access.key.key, Buffer.from(token, 'utf8'), ['link-token', boardId, id]),
    );
  return { id, token, createdAt };
}

/** The token of a link, for a manager to copy again. */
export function linkToken(access: BoardAccess, linkId: string, sealed: Uint8Array): string {
  return unseal(access.key.key, sealed, ['link-token', access.row.id, linkId]).toString('utf8');
}

/**
 * Adds (or changes) a board member. `viaLink` = the id of the link that gives
 * them `role`, stored as board_members.via_link (BoardMember.viaLink); null for
 * an invitation by name, which also forgets any link: they now hold the role
 * for themselves. A link that raises an existing member, whether invited by name
 * or who came through another link, becomes where their role comes from, so
 * deleting that link (sharing.ts removeLink, without members=keep) removes them,
 * as the Share dialog (src/collab/share-logic.ts withoutLink) shows it.
 * 404 'user_not_found' for an account that is not active, 409 'not_ready' when
 * it has no public key yet.
 */
export function putMember(ctx: Ctx, access: BoardAccess, userId: string, role: ShareRole, viaLink: string | null = null): void {
  if (access.key.legacy) throw new Error('Give the board its key first (upgradeBoard).');
  const publicKey = inviteeKey(ctx, userId);
  ctx.db
    .prepare(
      `INSERT INTO board_members (board_id, user_id, role, added_at, via_link, wrapped_key) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (board_id, user_id) DO UPDATE SET role = excluded.role, via_link = excluded.via_link`,
    )
    .run(access.row.id, userId, role, ctx.now(), viaLink, sealBoardKeyForMember(publicKey, access.key.key, access.row.id, userId));
}
