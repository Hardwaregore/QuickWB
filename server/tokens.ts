/**
 * Access tokens: /api/tokens (contract: protocol-mcp.ts). Managed from a
 * session only (requireSession: a token cannot list, make or delete tokens).
 *
 *   GET    /api/tokens       -> { tokens: AccessToken[] }  oldest first
 *   POST   /api/tokens       { name, scope } -> 201 AccessTokenCreated (the secret, once)
 *   DELETE /api/tokens/:id   -> 204, 404 for a token that is not the caller's
 *
 * sessions.ts newAccessToken stores a token: the SHA-256 of the secret, the
 * DEK wrapped under a key derived from the secret, the name sealed with the
 * DEK. At most MAX_TOKENS_PER_USER per user (413 'quota').
 *
 * Live streams: deleting a token ends the streams opened with it
 * (ctx.live.revalidate({ tokenHash }) after the row is gone). A new 'write'
 * or 'full' token makes every board of its user count as shared (access.ts
 * boardShared): nothing to call, the next open sees it.
 */
import type { Ctx, Methods, RouteRequest, UserPrincipal } from './context.ts';
import { unseal } from './crypto.ts';
import { HttpError, invalid, notFound, readJson, sendEmpty, sendJson } from './http.ts';
import { ID_PATTERN, NAME_CONTROL } from './protocol.ts';
import { MAX_TOKENS_PER_USER, TOKEN_NAME_MAX, type AccessToken, type AccessTokenCreated, type TokenScope } from './protocol-mcp.ts';
import { newAccessToken, requireSession } from './sessions.ts';

const BODY_BYTES = 4 * 1024;
/** Control characters, line breaks and bidi overrides have no place in a name shown in a list (as every other name). */
const CONTROL = NAME_CONTROL;

interface TokenListRow {
  readonly id: string;
  readonly name: Uint8Array;
  readonly scope: string;
  readonly created_at: number;
  readonly last_used: number;
}

function tokenOf(auth: UserPrincipal, row: TokenListRow): AccessToken {
  let name = '';
  try {
    name = unseal(auth.dek, row.name, ['api-token-name', auth.userId, row.id]).toString('utf8');
  } catch {
    // A name that does not open (never expected) still lets the token be listed and deleted.
  }
  return { id: row.id, name, scope: row.scope === 'write' || row.scope === 'full' ? row.scope : 'read', createdAt: row.created_at, lastUsed: row.last_used };
}

function list(ctx: Ctx, r: RouteRequest): void {
  const auth = requireSession(ctx, r);
  const rows = ctx.db
    .prepare('SELECT id, name, scope, created_at, last_used FROM api_tokens WHERE user_id = ? ORDER BY created_at, rowid')
    .all(auth.userId) as unknown as TokenListRow[];
  sendJson(r.res, 200, { tokens: rows.map((row) => tokenOf(auth, row)) });
}

async function create(ctx: Ctx, r: RouteRequest): Promise<void> {
  const auth = requireSession(ctx, r);
  const body = await readJson(r.req, BODY_BYTES);
  const name = typeof body['name'] === 'string' ? body['name'].trim() : '';
  if (name.length === 0 || name.length > TOKEN_NAME_MAX || CONTROL.test(name)) {
    throw invalid(`A token name is 1 to ${TOKEN_NAME_MAX} characters on one line.`);
  }
  const scope = body['scope'];
  if (scope !== 'read' && scope !== 'write' && scope !== 'full') throw invalid('A token can read, read and write, or have full access.');
  const created = ctx.db.transaction((): AccessTokenCreated => {
    ctx.sessions.stillValid(auth);
    const { n } = ctx.db.prepare('SELECT COUNT(*) AS n FROM api_tokens WHERE user_id = ?').get(auth.userId) as { n: number };
    if (n >= MAX_TOKENS_PER_USER) {
      throw new HttpError(413, 'quota', `You already have ${MAX_TOKENS_PER_USER} access tokens. Delete one you no longer use first.`);
    }
    const made = newAccessToken(ctx, auth, name, scope as TokenScope);
    return { token: { id: made.id, name, scope: scope as TokenScope, createdAt: made.createdAt, lastUsed: 0 }, secret: made.secret };
  });
  sendJson(r.res, 201, created);
}

function remove(ctx: Ctx, r: RouteRequest, tokenId: string): void {
  const auth = requireSession(ctx, r);
  const hash = ctx.db.transaction((): Buffer | null => {
    const row = ctx.db.prepare('SELECT token_hash FROM api_tokens WHERE id = ? AND user_id = ?').get(tokenId, auth.userId) as
      | { token_hash: Uint8Array }
      | undefined;
    if (!row) return null;
    ctx.db.prepare('DELETE FROM api_tokens WHERE id = ? AND user_id = ?').run(tokenId, auth.userId);
    return Buffer.from(row.token_hash);
  });
  if (hash === null) throw notFound();
  // After the commit: streams opened with this token end.
  ctx.live.revalidate({ tokenHash: hash });
  sendEmpty(r.res);
}

/** The methods of a path this module answers, or null (api.ts then asks the next module). */
export function routes(ctx: Ctx, r: RouteRequest): Methods | null {
  const [collection, tokenId, ...rest] = r.segments;
  if (collection !== 'tokens' || rest.length > 0) return null;
  if (tokenId === undefined) return { GET: () => list(ctx, r), POST: () => create(ctx, r) };
  if (!ID_PATTERN.test(tokenId)) return null;
  return { DELETE: () => remove(ctx, r, tokenId) };
}
