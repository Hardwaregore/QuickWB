/**
 * Who a request is. Four kinds of credential:
 *
 *  - the session cookie: a random token held by the browser; the database
 *    holds only its SHA-256 and the user's data key wrapped under a key derived
 *    from it, so sessions survive a restart and the database alone opens none
 *    of them. A session lasts SESSION_TTL_MS after its last use (renewed at
 *    most daily);
 *  - an access token (`Authorization: Bearer qwb_...`, protocol-mcp.ts): the
 *    same scheme, for programs. It may use exactly the routes of the table in
 *    protocol-mcp.ts (tokenRouteAllowed), and a 'read' token only reads (plus
 *    POST /api/mcp). Such a request skips the cross-site check (api.ts), so
 *    its cookies are never believed;
 *  - an OAuth access token (`Authorization: Bearer qwbat_...`,
 *    protocol-oauth.ts): the same scheme again, issued by oauth.ts to a
 *    program the user connected. It expires, and only POST /api/mcp opens it
 *    (openGrant): on every other route it is no credential at all;
 *  - a share link (LINK_HEADER): opens one board, as a guest (access.ts).
 *
 * A session or token of a user who is not 'active' (pending, banned) is
 * treated as absent and deleted. On a user's first authenticated request
 * since sharing exists, their key pair is made (the DEK is at hand only then).
 * last_seen is written at most once a minute per user.
 */
import { randomBytes } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Ctx, LinkPrincipal, RouteRequest, UserPrincipal } from './context.ts';
import { generateKeyPair, linkKey, oauthKey, randomId, seal, sessionKey, sha256, TOKEN_BYTES, tokenKey, unseal } from './crypto.ts';
import type { Database, UserRole, UserStatus } from './db.ts';
import { cookieValues, header, HttpError, isSecure, notFound } from './http.ts';
import { LINK_HEADER, SESSION_COOKIE } from './protocol.ts';
import { TOKEN_PREFIX, type TokenScope } from './protocol-mcp.ts';
import { OAUTH_ACCESS_PREFIX } from './protocol-oauth.ts';
import type { ShareRole } from './protocol-sharing.ts';

export type { Auth } from './context.ts';

export const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const RENEW_AFTER_MS = 24 * 60 * 60 * 1000;
const LAST_SEEN_EVERY_MS = 60_000;
/** Raw bytes of a share-link token (base64url in LINK_HEADER and the link). */
export const LINK_TOKEN_BYTES = 32;

export const unauthenticated = (): HttpError => new HttpError(401, 'unauthenticated', 'You are not signed in.');
export const tokenNotAllowed = (): HttpError =>
  new HttpError(403, 'token_not_allowed', 'An access token cannot be used for this.');

/** The parts of a user row every credential check needs. */
interface Holder {
  readonly user_id: string;
  readonly username: string;
  readonly role: UserRole;
  readonly status: UserStatus;
  readonly last_seen: number;
  readonly needs_keys: number;
}

/** Makes the key pair of a user who has none (registered before sharing existed). */
export function ensureKeyPair(db: Database, userId: string, dek: Buffer): void {
  const pair = generateKeyPair();
  db.setUserKeys(userId, pair.publicKey, seal(dek, pair.privateKey, ['user-key', userId]));
}

export class Sessions {
  private readonly db: Database;
  private readonly now: () => number;
  private readonly ttlMs: number;

  constructor(db: Database, now: () => number, ttlMs: number) {
    this.db = db;
    this.now = now;
    this.ttlMs = ttlMs;
  }

  /** The session the request's cookie names, or null. Renews one that is in use. */
  find(req: IncomingMessage, res: ServerResponse): UserPrincipal | null {
    for (const value of cookieValues(req, SESSION_COOKIE)) {
      const found = this.open(value);
      if (!found) continue;
      const { principal, expiresAt } = found;
      const now = this.now();
      if (expiresAt - now < this.ttlMs - Math.min(RENEW_AFTER_MS, this.ttlMs / 10)) {
        this.db.extendSession(principal.tokenHash, now + this.ttlMs);
        this.setCookie(req, res, value, this.ttlMs);
      }
      return principal;
    }
    return null;
  }

  /** The session of one cookie value (base64url token), without renewing it. */
  open(value: string): { principal: UserPrincipal; expiresAt: number } | null {
    const token = Buffer.from(value, 'base64url');
    if (token.length !== TOKEN_BYTES) return null;
    const tokenHash = sha256(token);
    const row = this.db.session(tokenHash);
    if (!row) return null;
    if (row.expires_at <= this.now() || row.status !== 'active') {
      this.db.deleteSession(tokenHash);
      return null;
    }
    let dek: Buffer;
    try {
      dek = unseal(sessionKey(token), row.wrapped_dek, ['session', row.user_id]);
    } catch {
      this.db.deleteSession(tokenHash);
      return null;
    }
    this.touch(row, dek);
    return { principal: principal(row, dek, 'session', 'write', tokenHash), expiresAt: row.expires_at };
  }

  /** The access token a Bearer secret names, or null. */
  openToken(secret: string): UserPrincipal | null {
    const raw = tokenSecretBytes(secret);
    if (!raw) return null;
    const tokenHash = sha256(raw);
    const row = this.db.token(tokenHash);
    if (!row) return null;
    if (row.status !== 'active') {
      this.db.deleteToken(tokenHash);
      return null;
    }
    let dek: Buffer;
    try {
      dek = unseal(tokenKey(raw), row.wrapped_dek, ['api-token', row.user_id, row.id]);
    } catch {
      return null;
    }
    const now = this.now();
    if (now - row.last_used >= LAST_SEEN_EVERY_MS) this.db.setTokenUsed(tokenHash, now);
    this.touch(row, dek);
    const scope: TokenScope = row.scope === 'write' || row.scope === 'full' ? row.scope : 'read';
    return principal(row, dek, 'token', scope, tokenHash);
  }

  /**
   * The user an OAuth access token acts as, or null (unknown, expired, or its
   * user is not active). For POST /api/mcp only: that endpoint is what such a
   * token was issued for.
   */
  openGrant(secret: string): UserPrincipal | null {
    const raw = prefixedSecretBytes(OAUTH_ACCESS_PREFIX, secret);
    if (!raw) return null;
    const tokenHash = sha256(raw);
    const row = this.db.oauthAccess(tokenHash);
    if (!row) return null;
    const now = this.now();
    if (row.expires_at <= now) {
      this.db.deleteOAuthToken(tokenHash);
      return null;
    }
    if (row.status !== 'active') {
      this.db.deleteOAuthGrant(row.grant_id);
      return null;
    }
    let dek: Buffer;
    try {
      dek = unseal(oauthKey('access', raw), row.wrapped_dek, ['oauth-access', row.user_id, row.grant_id]);
    } catch {
      return null;
    }
    if (now - row.last_used >= LAST_SEEN_EVERY_MS) this.db.setOAuthGrantUsed(row.grant_id, now);
    this.touch(row, dek);
    const scope: TokenScope = row.scope === 'write' || row.scope === 'full' ? row.scope : 'read';
    return { ...principal(row, dek, 'token', scope, tokenHash), grantId: row.grant_id };
  }

  /** Call after waiting for a body: the session or token may have been ended meanwhile. */
  stillValid(auth: UserPrincipal): void {
    let there: boolean;
    if (auth.via === 'session') there = this.db.session(auth.tokenHash) !== undefined;
    else if (auth.grantId !== undefined) there = this.db.oauthAccessAlive(auth.tokenHash, this.now());
    else there = this.db.tokenExists(auth.tokenHash);
    if (!there) throw unauthenticated();
  }

  /** Stores a session and sets its cookie. */
  start(req: IncomingMessage, res: ServerResponse, userId: string, dek: Buffer): void {
    const token = randomBytes(TOKEN_BYTES);
    this.db.insertSession(sha256(token), userId, seal(sessionKey(token), dek, ['session', userId]), this.now() + this.ttlMs);
    this.setCookie(req, res, token.toString('base64url'), this.ttlMs);
  }

  /**
   * Forgets the session(s) the request carries. Returns their hashes, for
   * ctx.live.revalidate({ tokenHash }) once the change has committed.
   */
  end(req: IncomingMessage): Buffer[] {
    const ended: Buffer[] = [];
    for (const value of cookieValues(req, SESSION_COOKIE)) {
      const token = Buffer.from(value, 'base64url');
      if (token.length !== TOKEN_BYTES) continue;
      const tokenHash = sha256(token);
      this.db.deleteSession(tokenHash);
      ended.push(tokenHash);
    }
    return ended;
  }

  clearCookie(req: IncomingMessage, res: ServerResponse): void {
    this.setCookie(req, res, '', 0);
  }

  private touch(row: Holder, dek: Buffer): void {
    if (row.needs_keys) ensureKeyPair(this.db, row.user_id, dek);
    const now = this.now();
    if (now - row.last_seen >= LAST_SEEN_EVERY_MS) this.db.setLastSeen(row.user_id, now);
  }

  private setCookie(req: IncomingMessage, res: ServerResponse, value: string, maxAgeMs: number): void {
    const secure = isSecure(req) ? '; Secure' : '';
    res.setHeader(
      'Set-Cookie',
      `${SESSION_COOKIE}=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${Math.floor(maxAgeMs / 1000)}${secure}`,
    );
  }
}

function principal(row: Holder, dek: Buffer, via: 'session' | 'token', scope: TokenScope, tokenHash: Buffer): UserPrincipal {
  return { kind: 'user', userId: row.user_id, username: row.username, dek, role: row.role, via, scope, tokenHash };
}

// ---- access tokens

/** The 32 random bytes of a well-formed secret (TOKEN_PREFIX + base64url), else null. */
export function tokenSecretBytes(secret: string): Buffer | null {
  return prefixedSecretBytes(TOKEN_PREFIX, secret);
}

/** The 32 random bytes of a secret written as `prefix` + base64url, else null. */
export function prefixedSecretBytes(prefix: string, secret: string): Buffer | null {
  if (!secret.startsWith(prefix)) return null;
  const encoded = secret.slice(prefix.length);
  if (!/^[A-Za-z0-9_-]{43}$/.test(encoded)) return null;
  const raw = Buffer.from(encoded, 'base64url');
  return raw.length === TOKEN_BYTES ? raw : null;
}

/** The Bearer secret of the request, or null. */
export function bearerSecret(req: IncomingMessage): string | null {
  const value = header(req, 'authorization');
  const match = value === undefined ? null : /^Bearer[ ]+(\S+)\s*$/i.exec(value);
  return match ? match[1]! : null;
}

export interface NewAccessToken {
  readonly id: string;
  /** Shown to the user once; never stored. */
  readonly secret: string;
  readonly createdAt: number;
}

/**
 * Stores an access token for the signed-in user: SHA-256 of the secret, the
 * DEK wrapped under tokenKey(secret), the name sealed with the DEK. The caller
 * checks the name, the scope and how many tokens the user has.
 */
export function newAccessToken(ctx: Ctx, auth: UserPrincipal, name: string, scope: TokenScope): NewAccessToken {
  const raw = randomBytes(TOKEN_BYTES);
  const id = randomId();
  const createdAt = ctx.now();
  ctx.db.insertToken(
    id,
    auth.userId,
    sha256(raw),
    scope,
    createdAt,
    seal(tokenKey(raw), auth.dek, ['api-token', auth.userId, id]),
    seal(auth.dek, Buffer.from(name, 'utf8'), ['api-token-name', auth.userId, id]),
  );
  return { id, secret: TOKEN_PREFIX + raw.toString('base64url'), createdAt };
}

/** The routes an access token may use, by method: the table in protocol-mcp.ts, nothing more. */
const TOKEN_ROUTES: readonly (readonly [RegExp, readonly string[]])[] = [
  [/^boards$/, ['GET', 'POST']],
  [/^boards\/[^/]+$/, ['GET', 'PUT', 'PATCH']],
  [/^boards\/[^/]+\/assets\/[^/]+$/, ['GET', 'PUT']],
  [/^boards\/[^/]+\/live(\/ops|\/presence)?$/, ['GET', 'POST']],
  [/^latex$/, ['POST']],
  [/^mcp$/, ['POST']],
];

/**
 * May an access token use this route? Exactly the table in protocol-mcp.ts:
 * no sharing, links, organizations, AI proxy, profile, views, board deletion
 * or token routes. A 'read' token only GETs, plus POST /api/mcp (whose
 * changing tools answer a tool error). A 'full' token uses the same routes as
 * a 'write' one: what it adds are MCP tools (protocol-mcp.ts MCP_FULL_TOOLS).
 */
export function tokenRouteAllowed(r: Pick<RouteRequest, 'segments' | 'method'>, scope: TokenScope): boolean {
  const path = r.segments.join('/');
  const methods = TOKEN_ROUTES.find(([pattern]) => pattern.test(path))?.[1];
  if (!methods || !methods.includes(r.method)) return false;
  return scope !== 'read' || r.method === 'GET' || path === 'mcp';
}

// ---- share links

/** The raw bytes of a link token as sent in LINK_HEADER, else null. */
export function linkTokenBytes(value: string): Buffer | null {
  if (!/^[A-Za-z0-9_-]{43}$/.test(value)) return null;
  const raw = Buffer.from(value, 'base64url');
  return raw.length === LINK_TOKEN_BYTES ? raw : null;
}

/** The link a token opens, with the board key it unwraps, or null. */
export function openLink(db: Database, token: Uint8Array): LinkPrincipal | null {
  const row = db.prepare('SELECT id, board_id, role, wrapped_key FROM board_links WHERE token_hash = ?').get(sha256(token)) as
    | { id: string; board_id: string; role: string; wrapped_key: Uint8Array }
    | undefined;
  if (!row) return null;
  let boardKey: Buffer;
  try {
    boardKey = unseal(linkKey(token), row.wrapped_key, ['board-link', row.board_id, row.id]);
  } catch {
    return null;
  }
  const role: ShareRole = row.role === 'editor' ? 'editor' : 'viewer';
  return { kind: 'link', linkId: row.id, boardId: row.board_id, role, boardKey };
}

// ---- per request

/** The signed-in user (Bearer token first, else a trusted cookie), or null. Once per request. */
export function findUser(ctx: Ctx, r: RouteRequest): UserPrincipal | null {
  if (r.memo.user !== undefined) return r.memo.user;
  const secret = bearerSecret(r.req);
  let user: UserPrincipal | null = null;
  if (secret !== null) user = ctx.sessions.openToken(secret);
  else if (r.cookiesTrusted) user = ctx.sessions.find(r.req, r.res);
  r.memo.user = user;
  return user;
}

/** The share link the request carries, or null. */
export function findLink(ctx: Ctx, r: RouteRequest): LinkPrincipal | null {
  if (r.memo.link !== undefined) return r.memo.link;
  const value = header(r.req, LINK_HEADER);
  const raw = value === undefined ? null : linkTokenBytes(value.trim());
  const link = raw ? openLink(ctx.db, raw) : null;
  r.memo.link = link;
  return link;
}

/** The request carries LINK_HEADER at all (whether or not it names a link that exists). */
export const carriesLink = (r: RouteRequest): boolean => header(r.req, LINK_HEADER) !== undefined;

/** A user, else a link guest, else null. Token rules are not applied: use requireUser for those. */
export function findPrincipal(ctx: Ctx, r: RouteRequest): UserPrincipal | LinkPrincipal | null {
  return findUser(ctx, r) ?? findLink(ctx, r);
}

/** Throws 403 'token_not_allowed' when a token principal may not use this route. */
export function checkToken(r: RouteRequest, user: UserPrincipal): void {
  if (user.via === 'token' && !tokenRouteAllowed(r, user.scope)) throw tokenNotAllowed();
}

/** A session or an access token (within the token rules); 401 without either. */
export function requireUser(ctx: Ctx, r: RouteRequest): UserPrincipal {
  const user = findUser(ctx, r);
  if (!user) throw unauthenticated();
  checkToken(r, user);
  return user;
}

/** A cookie session only: an access token gets 403 'token_not_allowed'. */
export function requireSession(ctx: Ctx, r: RouteRequest): UserPrincipal {
  if (bearerSecret(r.req) !== null) throw tokenNotAllowed();
  const user = findUser(ctx, r);
  if (!user) throw unauthenticated();
  return user;
}

/** A cookie session of an admin; anyone else signed in gets 403 'forbidden'. */
export function requireAdmin(ctx: Ctx, r: RouteRequest): UserPrincipal {
  const user = requireSession(ctx, r);
  if (user.role !== 'admin') throw new HttpError(403, 'forbidden', 'Only an admin can do this.');
  return user;
}

/** Call after waiting for a body: the credential may have been ended meanwhile. */
export function stillValid(ctx: Ctx, who: UserPrincipal | LinkPrincipal): void {
  if (who.kind === 'user') ctx.sessions.stillValid(who);
  // A link deleted meanwhile is gone (404), as a request with it would now find (access.ts boardFromRequest).
  else if (!ctx.db.prepare('SELECT 1 FROM board_links WHERE id = ?').get(who.linkId)) throw notFound();
}
