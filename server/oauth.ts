/**
 * The OAuth 2.1 authorization server of the MCP endpoint (contract:
 * protocol-oauth.ts): discovery documents, dynamic client registration, the
 * authorization code flow with PKCE, token and refresh, revocation, and the
 * list of a user's connections. The sign-in and consent page is oauth-page.ts;
 * mcp.ts accepts the access tokens (sessions.ts openGrant).
 *
 * WHO MAY BE A CLIENT. Anyone can register one, without signing in, so a
 * client is trusted with nothing: it has no secret, and its name is only shown
 * as its own claim. What stands between a stranger and a user's boards is the
 * redirect address, which must be Claude's callback, one the server was
 * configured with, or one on the user's own computer: an authorization code
 * never goes anywhere else. The consent page always asks, also when the same
 * user connected the same client before.
 *
 * KEYS. The server holds no master key (crypto.ts), so each step carries the
 * user's data key to the next the way a session does: the consent step (a
 * session or the password has the key at hand) wraps it under a key derived
 * from the authorization code, the code exchange unwraps it and wraps it under
 * the access token and under the refresh token, and each refresh does that
 * again for the new pair. The database holds only SHA-256 hashes of the three.
 *
 * STORED. oauth_clients (registered programs), oauth_codes (one per consent,
 * kept until it expires so that a second use is noticed), oauth_grants (one
 * per connection, made when its code is exchanged) and oauth_tokens (access
 * and refresh tokens of a grant). Deleting a grant ends the connection.
 *
 * A refresh token is replaced at every use. The replaced one keeps working for
 * REFRESH_GRACE_MS, for a client whose reply was lost or that refreshed twice
 * at once; used after that it means the token was copied, and the whole
 * connection ends. A code is used up only by a successful exchange.
 *
 * Errors of the token, registration and revocation endpoints are OAuth's own
 * ({ error, error_description }); the consent step, which the app's own page
 * calls, answers ApiError like the rest of the API. Nothing here logs a code,
 * a token or a password.
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { checkPassword, mayStillSignIn } from './account.ts';
import type { Ctx, Methods, RouteRequest } from './context.ts';
import { oauthKey, randomId, seal, sha256, TOKEN_BYTES, unseal } from './crypto.ts';
import { clientAddress, header, HttpError, invalid, isObject, notFound, rateLimitKey, readBody, readJson, requestOrigin, sendEmpty, sendJson } from './http.ts';
import { authorizePage, problemPage, type Page } from './oauth-page.ts';
import { ID_PATTERN, NAME_CONTROL } from './protocol.ts';
import type { TokenScope } from './protocol-mcp.ts';
import {
  MAX_GRANTS_PER_USER,
  OAUTH_ACCESS_PREFIX,
  OAUTH_ACCESS_TTL_S,
  OAUTH_CLIENT_NAME_MAX,
  OAUTH_CODE_PREFIX,
  OAUTH_CODE_TTL_S,
  OAUTH_PATHS,
  OAUTH_REFRESH_PREFIX,
  OAUTH_REFRESH_TTL_S,
  OAUTH_SCOPES,
  scopeString,
  widestScope,
  type AuthorizeDone,
  type OAuthGrant,
  type OAuthTokens,
} from './protocol-oauth.ts';
import { prefixedSecretBytes, requireSession } from './sessions.ts';

/** How long a replaced refresh token still works (a lost reply, two refreshes at once). */
export const REFRESH_GRACE_MS = 60_000;
/** A client nobody connected through is forgotten after this long without use. */
export const CLIENT_IDLE_MS = 90 * 24 * 60 * 60 * 1000;
/** Clients kept at once; beyond it the longest-unused one without a connection makes room. */
export const MAX_CLIENTS = 1000;
/** Authorization codes of one user kept at once (waiting, or used and remembered until they expire). */
export const MAX_CODES_PER_USER = 20;
export const REGISTER_RATE = { max: 20, windowMs: 60 * 60_000 } as const;
export const TOKEN_RATE = { max: 120, windowMs: 60_000 } as const;

const BODY_BYTES = 16 * 1024;
const MAX_REDIRECTS = 10;
const REDIRECT_MAX = 2000;
const STATE_MAX = 2000;
const SCOPE_MAX = 500;
const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(['localhost', '127.0.0.1', '[::1]']);

/** Paths (without /api/) that programs call without a session: api.ts skips the cross-site check there, and their cookies are not believed. */
export const PROGRAM_PATHS: ReadonlySet<string> = new Set(['oauth/register', 'oauth/token', 'oauth/revoke']);

const WELL_KNOWN: ReadonlySet<string> = new Set([
  OAUTH_PATHS.protectedResource,
  `${OAUTH_PATHS.protectedResource}${OAUTH_PATHS.mcp}`,
  OAUTH_PATHS.authorizationServer,
]);

/** True for the discovery documents, which live outside /api/ (api.ts routes them here with their whole path). */
export function isWellKnown(path: string): boolean {
  return WELL_KNOWN.has(path);
}

// ---------------------------------------------------------------- where this server is

/** This server as OAuth names it ("https://board.example.com"): the issuer, and the start of every endpoint. Null when the request names no host. */
function issuerOf(ctx: Ctx, req: IncomingMessage): string | null {
  return ctx.publicOrigin ?? (requestOrigin(req) || null);
}

/** The address of the protected resource metadata, for the 401 of POST /api/mcp; null when the request names no host. */
export function resourceMetadataUrl(ctx: Ctx, req: IncomingMessage): string | null {
  const issuer = issuerOf(ctx, req);
  return issuer === null ? null : `${issuer}${OAUTH_PATHS.protectedResource}${OAUTH_PATHS.mcp}`;
}

/** Does a `resource` parameter name this server's MCP endpoint (or the server as a whole)? */
function resourceIsOurs(issuer: string, resource: string): boolean {
  if (resource.includes('#')) return false;
  let url: URL;
  try {
    url = new URL(resource);
  } catch {
    return false;
  }
  if (url.origin !== issuer || url.search !== '' || url.username !== '' || url.password !== '') return false;
  return url.pathname === '/' || url.pathname === OAUTH_PATHS.mcp || url.pathname === `${OAUTH_PATHS.mcp}/`;
}

// ---------------------------------------------------------------- replies

const NO_STORE = { 'Cache-Control': 'no-store', Pragma: 'no-cache', 'X-Content-Type-Options': 'nosniff' } as const;

function sendOAuth(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  if (res.headersSent || res.destroyed) return;
  const bytes = Buffer.from(JSON.stringify(body), 'utf8');
  res.writeHead(status, { ...NO_STORE, ...headers, 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': bytes.length });
  res.end(bytes);
}

/** An OAuth error reply (RFC 6749 section 5.2). */
function refuse(r: RouteRequest, error: string, description: string, status = 400, headers: Record<string, string> = {}): void {
  if (!r.req.complete && !r.req.destroyed) r.req.resume();
  sendOAuth(r.res, status, { error, error_description: description }, headers);
}

function sendPage(res: ServerResponse, status: number, page: Page): void {
  const bytes = Buffer.from(page.html, 'utf8');
  res.writeHead(status, {
    'Cache-Control': 'no-store',
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Length': bytes.length,
    'Content-Security-Policy': page.csp,
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer',
    'Cross-Origin-Opener-Policy': 'same-origin',
  });
  res.end(bytes);
}

/** Counts a request of this address against `rule`; answers 429 and returns false when it is over. */
function underRate(ctx: Ctx, r: RouteRequest, what: string, rule: { readonly max: number; readonly windowMs: number }): boolean {
  const wait = ctx.limiter.take(`oauth:${what} ${rateLimitKey(clientAddress(r.req))}`, rule.max, rule.windowMs);
  if (wait <= 0) return true;
  refuse(r, 'temporarily_unavailable', 'Too many requests. Try again later.', 429, { 'Retry-After': String(Math.ceil(wait / 1000)) });
  return false;
}

/**
 * The parameters of a form-encoded body (JSON is taken too: some clients send
 * it). Null when it cannot be read, after answering; a parameter given twice
 * is an error, as OAuth says.
 */
async function formBody(ctx: Ctx, r: RouteRequest): Promise<Map<string, string> | null> {
  let body: Buffer;
  try {
    body = await readBody(r.req, BODY_BYTES, ctx.bodyPace);
  } catch (err) {
    if (!(err instanceof HttpError)) throw err;
    refuse(r, 'invalid_request', err.message, err.status, err.status === 408 ? { Connection: 'close' } : {});
    return null;
  }
  const out = new Map<string, string>();
  const text = body.toString('utf8');
  if ((header(r.req, 'content-type') ?? '').toLowerCase().startsWith('application/json')) {
    let value: unknown;
    try {
      value = JSON.parse(text);
    } catch {
      value = null;
    }
    if (!isObject(value)) {
      refuse(r, 'invalid_request', 'The body is not valid.');
      return null;
    }
    for (const [key, v] of Object.entries(value)) if (typeof v === 'string') out.set(key, v);
    return out;
  }
  for (const [key, value] of new URLSearchParams(text)) {
    if (out.has(key)) {
      refuse(r, 'invalid_request', `The parameter ${key.slice(0, 40)} is given more than once.`);
      return null;
    }
    out.set(key, value);
  }
  return out;
}

// ---------------------------------------------------------------- discovery

function metadata(ctx: Ctx, r: RouteRequest, build: (issuer: string) => Record<string, unknown>): void {
  const issuer = issuerOf(ctx, r.req);
  if (issuer === null) throw invalid('The request names no host.');
  // Never cached: without QUICKWB_PUBLIC_URL the addresses in it come from this request's own Host header.
  sendOAuth(r.res, 200, build(issuer));
}

/** RFC 9728: what POST /api/mcp is, and who issues tokens for it. */
function protectedResource(issuer: string): Record<string, unknown> {
  return {
    resource: `${issuer}${OAUTH_PATHS.mcp}`,
    authorization_servers: [issuer],
    scopes_supported: OAUTH_SCOPES,
    bearer_methods_supported: ['header'],
    resource_name: 'QuickWB',
  };
}

/** RFC 8414. */
function authorizationServer(issuer: string): Record<string, unknown> {
  return {
    issuer,
    authorization_endpoint: `${issuer}${OAUTH_PATHS.authorize}`,
    token_endpoint: `${issuer}${OAUTH_PATHS.token}`,
    registration_endpoint: `${issuer}${OAUTH_PATHS.register}`,
    revocation_endpoint: `${issuer}${OAUTH_PATHS.revoke}`,
    scopes_supported: OAUTH_SCOPES,
    response_types_supported: ['code'],
    response_modes_supported: ['query'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    token_endpoint_auth_methods_supported: ['none'],
    revocation_endpoint_auth_methods_supported: ['none'],
    code_challenge_methods_supported: ['S256'],
    authorization_response_iss_parameter_supported: true,
  };
}

// ---------------------------------------------------------------- clients

interface ClientRow {
  readonly id: string;
  readonly name: string;
  readonly redirect_uris: string;
}

/** A redirect address that can be used at all: http(s), no fragment, no credentials. */
function parseRedirect(uri: string): URL | null {
  if (uri.length > REDIRECT_MAX || uri.includes('#')) return null;
  let url: URL;
  try {
    url = new URL(uri);
  } catch {
    return null;
  }
  if ((url.protocol !== 'https:' && url.protocol !== 'http:') || url.username !== '' || url.password !== '') return null;
  return url;
}

/** On the user's own computer: the code goes to a program they are running. */
const isLocal = (url: URL): boolean => url.protocol === 'http:' && LOOPBACK_HOSTS.has(url.hostname);

/** May a client register this redirect address? */
function redirectAllowed(ctx: Ctx, uri: string): boolean {
  const url = parseRedirect(uri);
  return url !== null && (ctx.oauthRedirects.includes(uri) || isLocal(url));
}

/**
 * Is `asked` one of the client's own redirect addresses? Exactly, except that
 * a local one may name any port (a program picks a free one each time, OAuth
 * 2.1 section 8.4.2).
 */
function redirectRegistered(client: ClientRow, asked: string): boolean {
  let registered: unknown;
  try {
    registered = JSON.parse(client.redirect_uris);
  } catch {
    return false;
  }
  if (!Array.isArray(registered)) return false;
  if (registered.includes(asked)) return true;
  const url = parseRedirect(asked);
  if (!url || !isLocal(url)) return false;
  return registered.some((uri) => {
    const own = typeof uri === 'string' ? parseRedirect(uri) : null;
    return own !== null && isLocal(own) && own.hostname === url.hostname && own.pathname === url.pathname && own.search === url.search;
  });
}

/** Where a redirect address leads, as the user is told: 'claude.ai', or 'localhost:1234'. */
const hostOf = (uri: string): string => parseRedirect(uri)?.host ?? '';

function findClient(ctx: Ctx, clientId: string | undefined): ClientRow | null {
  if (clientId === undefined || !ID_PATTERN.test(clientId)) return null;
  return (ctx.db.prepare('SELECT id, name, redirect_uris FROM oauth_clients WHERE id = ?').get(clientId) as ClientRow | undefined) ?? null;
}

/** RFC 7591. */
async function register(ctx: Ctx, r: RouteRequest): Promise<void> {
  if (!underRate(ctx, r, 'register', REGISTER_RATE)) return;
  let body: Record<string, unknown>;
  try {
    body = await readJson(r.req, BODY_BYTES, ctx.bodyPace);
  } catch (err) {
    if (!(err instanceof HttpError)) throw err;
    return refuse(r, 'invalid_client_metadata', err.message, err.status);
  }
  const uris = body['redirect_uris'];
  if (!Array.isArray(uris) || uris.length === 0 || uris.length > MAX_REDIRECTS || !uris.every((uri): uri is string => typeof uri === 'string')) {
    return refuse(r, 'invalid_redirect_uri', `redirect_uris must list 1 to ${MAX_REDIRECTS} addresses.`);
  }
  const refused = uris.find((uri) => !redirectAllowed(ctx, uri));
  if (refused !== undefined) {
    return refuse(
      r,
      'invalid_redirect_uri',
      `This server does not send authorization codes to ${refused.slice(0, 200)}. It allows Claude's callback, addresses its administrator added (QUICKWB_OAUTH_REDIRECTS), and http addresses on localhost.`,
    );
  }
  const grants = body['grant_types'];
  if (grants !== undefined && !(Array.isArray(grants) && grants.includes('authorization_code') && grants.every((g) => g === 'authorization_code' || g === 'refresh_token'))) {
    return refuse(r, 'invalid_client_metadata', 'grant_types must be authorization_code, with or without refresh_token.');
  }
  const responses = body['response_types'];
  if (responses !== undefined && !(Array.isArray(responses) && responses.length === 1 && responses[0] === 'code')) {
    return refuse(r, 'invalid_client_metadata', 'response_types must be code.');
  }
  const rawName = body['client_name'];
  const name = (typeof rawName === 'string' ? rawName : '').replace(new RegExp(NAME_CONTROL.source, 'g'), ' ').replace(/\s+/g, ' ').trim().slice(0, OAUTH_CLIENT_NAME_MAX);

  const id = randomId();
  const now = ctx.now();
  const stored = ctx.db.transaction((): boolean => {
    forgetIdleClients(ctx, now);
    const { n } = ctx.db.prepare('SELECT COUNT(*) AS n FROM oauth_clients').get() as { n: number };
    if (n >= MAX_CLIENTS) {
      // The one unused longest that nobody is connected through; one with a connection never goes.
      const gone = ctx.db
        .prepare(
          `DELETE FROM oauth_clients WHERE id = (
             SELECT c.id FROM oauth_clients c WHERE NOT EXISTS (SELECT 1 FROM oauth_grants g WHERE g.client_id = c.id)
             ORDER BY MAX(c.created_at, c.last_used), c.rowid LIMIT 1)`,
        )
        .run().changes;
      if (gone === 0) return false;
    }
    ctx.db.prepare('INSERT INTO oauth_clients (id, created_at, last_used, name, redirect_uris) VALUES (?, ?, 0, ?, ?)').run(id, now, name, JSON.stringify(uris));
    return true;
  });
  if (!stored) return refuse(r, 'temporarily_unavailable', 'This server cannot register more programs right now.', 503);
  sendOAuth(r.res, 201, {
    client_id: id,
    client_id_issued_at: Math.floor(now / 1000),
    ...(name === '' ? {} : { client_name: name }),
    redirect_uris: uris,
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'],
    // Whatever was asked for: there are no client secrets here, PKCE does that job.
    token_endpoint_auth_method: 'none',
  });
}

/** Clients nobody is connected through, unused for CLIENT_IDLE_MS. */
function forgetIdleClients(ctx: Ctx, now: number): void {
  ctx.db
    .prepare(
      `DELETE FROM oauth_clients WHERE MAX(created_at, last_used) <= ?
         AND NOT EXISTS (SELECT 1 FROM oauth_grants g WHERE g.client_id = oauth_clients.id)
         AND NOT EXISTS (SELECT 1 FROM oauth_codes c WHERE c.client_id = oauth_clients.id)`,
    )
    .run(now - CLIENT_IDLE_MS);
}

// ---------------------------------------------------------------- the authorization request

/** The parameters of an authorization request, as they arrived. */
interface Asked {
  readonly client_id?: string;
  readonly redirect_uri?: string;
  readonly response_type?: string;
  readonly code_challenge?: string;
  readonly code_challenge_method?: string;
  readonly state?: string;
  readonly scope?: string;
  readonly resource?: string;
}

const ASKED: readonly (keyof Asked)[] = ['client_id', 'redirect_uri', 'response_type', 'code_challenge', 'code_challenge_method', 'state', 'scope', 'resource'];

type Checked =
  /** Cannot be told to the client (no client, or not its redirect address): the user sees a page. */
  | { readonly kind: 'page'; readonly message: string }
  /** The client is told, at its redirect address. */
  | { readonly kind: 'back'; readonly redirect: string }
  | {
      readonly kind: 'ok';
      readonly client: ClientRow;
      readonly redirectUri: string;
      readonly state: string | undefined;
      readonly challenge: string;
      /** The widest access the user may give. */
      readonly widest: TokenScope;
    };

/** `uri` with the parameters added to its query. */
function withParams(uri: string, params: Readonly<Record<string, string | undefined>>): string {
  const url = new URL(uri);
  for (const [key, value] of Object.entries(params)) if (value !== undefined) url.searchParams.set(key, value);
  return url.toString();
}

function checkAsked(ctx: Ctx, issuer: string, asked: Asked, twice: readonly string[] = []): Checked {
  const client = findClient(ctx, asked.client_id);
  if (!client) {
    return { kind: 'page', message: 'The app that sent you here is not registered with this server (any more). Remove the connection in the app and add it again.' };
  }
  const redirectUri = asked.redirect_uri;
  if (redirectUri === undefined || twice.includes('client_id') || twice.includes('redirect_uri') || !redirectRegistered(client, redirectUri)) {
    return { kind: 'page', message: 'The app that sent you here asked to be answered at an address it did not register. Nothing was sent there.' };
  }
  const state = asked.state;
  const back = (error: string, description: string): Checked => ({
    kind: 'back',
    redirect: withParams(redirectUri, { error, error_description: description, state: state !== undefined && state.length <= STATE_MAX ? state : undefined, iss: issuer }),
  });
  if (twice.length > 0) return back('invalid_request', `The parameter ${twice[0]} is given more than once.`);
  if (state !== undefined && state.length > STATE_MAX) return back('invalid_request', 'state is too long.');
  if (asked.response_type !== 'code') return back('unsupported_response_type', 'response_type must be code.');
  if (asked.code_challenge_method !== 'S256') return back('invalid_request', 'code_challenge_method must be S256 (PKCE is required).');
  const challenge = asked.code_challenge ?? '';
  if (!/^[A-Za-z0-9_-]{43}$/.test(challenge)) return back('invalid_request', 'code_challenge must be the base64url SHA-256 of the code verifier.');
  if (asked.resource !== undefined && !resourceIsOurs(issuer, asked.resource)) {
    return back('invalid_target', `This server issues tokens for ${issuer}${OAUTH_PATHS.mcp} only.`);
  }
  if (asked.scope !== undefined && asked.scope.length > SCOPE_MAX) return back('invalid_scope', 'scope is too long.');
  // Scopes this server does not know are ignored; with none it knows, the user may choose any.
  return { kind: 'ok', client, redirectUri, state, challenge, widest: widestScope(asked.scope ?? '') ?? 'full' };
}

/** GET /api/oauth/authorize: the page, or the reason there is none. */
function authorize(ctx: Ctx, r: RouteRequest): void {
  const issuer = issuerOf(ctx, r.req);
  if (issuer === null) return sendPage(r.res, 400, problemPage('The request names no host.'));
  const asked: Record<string, string> = {};
  const twice: string[] = [];
  for (const name of ASKED) {
    const values = r.query.getAll(name);
    if (values.length > 1) twice.push(name);
    if (values.length > 0) asked[name] = values[0]!;
  }
  const checked = checkAsked(ctx, issuer, asked, twice);
  if (checked.kind === 'page') return sendPage(r.res, 400, problemPage(checked.message));
  if (checked.kind === 'back') {
    r.res.writeHead(302, { Location: checked.redirect, 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' });
    r.res.end();
    return;
  }
  const levels = OAUTH_SCOPES.slice(0, OAUTH_SCOPES.indexOf(checked.widest) + 1);
  const { client_id, redirect_uri, code_challenge, state, scope, resource } = asked;
  sendPage(
    r.res,
    200,
    authorizePage({
      clientName: checked.client.name,
      sentTo: hostOf(checked.redirectUri),
      local: isLocal(new URL(checked.redirectUri)),
      levels,
      chosen: levels.includes('write') ? 'write' : 'read',
      request: Object.fromEntries(Object.entries({ client_id, redirect_uri, code_challenge, state, scope, resource }).filter(([, v]) => v !== undefined)) as Record<string, string>,
      deny: withParams(checked.redirectUri, { error: 'access_denied', error_description: 'The user did not allow the connection.', state: checked.state, iss: issuer }),
    }),
  );
}

/**
 * POST /api/oauth/authorize: the user said yes on the page. api.ts has checked
 * CSRF_HEADER and the Origin, so this comes from this server's own page.
 */
async function decide(ctx: Ctx, r: RouteRequest): Promise<void> {
  const body = await readJson(r.req, BODY_BYTES, ctx.bodyPace);
  const issuer = issuerOf(ctx, r.req);
  if (issuer === null) throw invalid('The request names no host.');
  const asked: Record<string, string> = { response_type: 'code', code_challenge_method: 'S256' };
  for (const name of ['client_id', 'redirect_uri', 'code_challenge', 'state', 'scope', 'resource'] as const) {
    const value = body[name];
    if (typeof value === 'string') asked[name] = value;
    else if (value !== undefined) throw invalid();
  }
  const checked = checkAsked(ctx, issuer, asked);
  if (checked.kind !== 'ok') {
    throw invalid(checked.kind === 'page' ? checked.message : 'This request to connect is not valid any more. Start again from the app.');
  }
  const access = body['access'];
  const level = OAUTH_SCOPES.indexOf(access as TokenScope);
  if (typeof access !== 'string' || level < 0 || level > OAUTH_SCOPES.indexOf(checked.widest)) throw invalid('The app did not ask for that much access.');

  // Who allows it: the password in the body, else the browser's session. Either has the data key at hand.
  let userId: string;
  let dek: Buffer;
  let stillThere: () => void;
  if (body['username'] !== undefined || body['password'] !== undefined) {
    const signedIn = await checkPassword(ctx, r.req, body['username'], body['password']);
    userId = signedIn.found.id;
    dek = signedIn.dek;
    stillThere = () => void mayStillSignIn(ctx, signedIn.found, signedIn.dek);
  } else {
    const user = requireSession(ctx, r);
    userId = user.userId;
    dek = user.dek;
    stillThere = () => ctx.sessions.stillValid(user);
  }

  const raw = randomBytes(TOKEN_BYTES);
  const now = ctx.now();
  ctx.db.transaction(() => {
    stillThere();
    if (!findClient(ctx, checked.client.id)) throw invalid('The app is not registered with this server any more. Start again from the app.');
    ctx.db.prepare('DELETE FROM oauth_codes WHERE user_id = ? AND expires_at <= ?').run(userId, now);
    // Nobody connects this many apps within minutes: the oldest give way.
    ctx.db
      .prepare(
        `DELETE FROM oauth_codes WHERE user_id = ? AND code_hash NOT IN (
           SELECT code_hash FROM oauth_codes WHERE user_id = ? ORDER BY expires_at DESC, rowid DESC LIMIT ?)`,
      )
      .run(userId, userId, MAX_CODES_PER_USER - 1);
    ctx.db
      .prepare(
        `INSERT INTO oauth_codes (code_hash, client_id, user_id, scope, redirect_uri, challenge, expires_at, grant_id, wrapped_dek)
         VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?)`,
      )
      .run(
        sha256(raw),
        checked.client.id,
        userId,
        access,
        checked.redirectUri,
        checked.challenge,
        now + OAUTH_CODE_TTL_S * 1000,
        seal(oauthKey('code', raw), dek, ['oauth-code', userId, checked.client.id]),
      );
    ctx.db.prepare('UPDATE oauth_clients SET last_used = ? WHERE id = ?').run(now, checked.client.id);
  });
  const done: AuthorizeDone = {
    redirect: withParams(checked.redirectUri, { code: OAUTH_CODE_PREFIX + raw.toString('base64url'), state: checked.state, iss: issuer }),
  };
  sendJson(r.res, 200, done);
}

// ---------------------------------------------------------------- tokens

type Outcome = { readonly tokens: OAuthTokens } | { readonly error: string; readonly description: string };

const failed = (error: string, description: string): Outcome => ({ error, description });
const badGrant = (description: string): Outcome => failed('invalid_grant', description);

/** A new access token and refresh token for a grant, each wrapping the user's data key. Inside a transaction. */
function issue(ctx: Ctx, grant: { readonly id: string; readonly userId: string; readonly scope: TokenScope }, dek: Buffer, now: number): OAuthTokens {
  const insert = ctx.db.prepare('INSERT INTO oauth_tokens (token_hash, grant_id, kind, expires_at, rotated_at, wrapped_dek) VALUES (?, ?, ?, ?, 0, ?)');
  const access = randomBytes(TOKEN_BYTES);
  const refresh = randomBytes(TOKEN_BYTES);
  insert.run(sha256(access), grant.id, 'access', now + OAUTH_ACCESS_TTL_S * 1000, seal(oauthKey('access', access), dek, ['oauth-access', grant.userId, grant.id]));
  insert.run(sha256(refresh), grant.id, 'refresh', now + OAUTH_REFRESH_TTL_S * 1000, seal(oauthKey('refresh', refresh), dek, ['oauth-refresh', grant.userId, grant.id]));
  return {
    access_token: OAUTH_ACCESS_PREFIX + access.toString('base64url'),
    token_type: 'Bearer',
    expires_in: OAUTH_ACCESS_TTL_S,
    refresh_token: OAUTH_REFRESH_PREFIX + refresh.toString('base64url'),
    scope: scopeString(grant.scope),
  };
}

const scopeOf = (stored: string): TokenScope => (stored === 'write' || stored === 'full' ? stored : 'read');

interface CodeRow {
  readonly client_id: string;
  readonly user_id: string;
  readonly scope: string;
  readonly redirect_uri: string;
  readonly challenge: string;
  readonly expires_at: number;
  readonly grant_id: string | null;
  readonly wrapped_dek: Uint8Array;
  readonly status: string;
}

/** grant_type=authorization_code. */
function exchangeCode(ctx: Ctx, client: ClientRow, form: ReadonlyMap<string, string>): Outcome {
  const raw = prefixedSecretBytes(OAUTH_CODE_PREFIX, form.get('code') ?? '');
  const verifier = form.get('code_verifier');
  if (verifier === undefined) return failed('invalid_request', 'code_verifier is required (PKCE).');
  if (!raw) return badGrant('The authorization code is not valid.');
  const codeHash = sha256(raw);
  const now = ctx.now();
  return ctx.db.transaction((): Outcome => {
    const row = ctx.db
      .prepare(
        `SELECT c.client_id, c.user_id, c.scope, c.redirect_uri, c.challenge, c.expires_at, c.grant_id, c.wrapped_dek, u.status
         FROM oauth_codes c JOIN users u ON u.id = c.user_id WHERE c.code_hash = ?`,
      )
      .get(codeHash) as CodeRow | undefined;
    if (!row) return badGrant('The authorization code is not valid.');
    if (row.grant_id !== null) {
      // Used before: whoever holds the tokens it gave may not be the one who was meant to.
      ctx.db.deleteOAuthGrant(row.grant_id);
      return badGrant('The authorization code was already used. The connection it made has been ended.');
    }
    if (row.expires_at <= now) {
      ctx.db.prepare('DELETE FROM oauth_codes WHERE code_hash = ?').run(codeHash);
      return badGrant('The authorization code has expired.');
    }
    if (row.client_id !== client.id) return badGrant('The authorization code was issued to another client.');
    const redirectUri = form.get('redirect_uri');
    if (redirectUri !== undefined && redirectUri !== row.redirect_uri) return badGrant('redirect_uri is not the one the code was issued for.');
    const hashed = createHash('sha256').update(verifier, 'utf8').digest('base64url');
    if (!/^[A-Za-z0-9._~-]{43,128}$/.test(verifier) || !timingSafeEqual(Buffer.from(hashed), Buffer.from(row.challenge))) {
      return badGrant('code_verifier does not match the code challenge.');
    }
    if (row.status !== 'active') return badGrant('This account cannot sign in.');
    let dek: Buffer;
    try {
      dek = unseal(oauthKey('code', raw), row.wrapped_dek, ['oauth-code', row.user_id, row.client_id]);
    } catch {
      return badGrant('The authorization code is not valid.');
    }
    const { n } = ctx.db.prepare('SELECT COUNT(*) AS n FROM oauth_grants WHERE user_id = ?').get(row.user_id) as { n: number };
    if (n >= MAX_GRANTS_PER_USER) {
      // Room for the new connection: the one unused longest ends.
      ctx.db
        .prepare('DELETE FROM oauth_grants WHERE id = (SELECT id FROM oauth_grants WHERE user_id = ? ORDER BY MAX(created_at, last_used), rowid LIMIT 1)')
        .run(row.user_id);
    }
    const grant = { id: randomId(), userId: row.user_id, scope: scopeOf(row.scope) };
    ctx.db
      .prepare('INSERT INTO oauth_grants (id, user_id, client_id, scope, redirect_uri, created_at, last_used) VALUES (?, ?, ?, ?, ?, ?, 0)')
      .run(grant.id, grant.userId, client.id, grant.scope, row.redirect_uri, now);
    // Kept, without the key, until it expires: a second use is then noticed above.
    ctx.db.prepare('UPDATE oauth_codes SET grant_id = ?, wrapped_dek = zeroblob(0) WHERE code_hash = ?').run(grant.id, codeHash);
    ctx.db.prepare('UPDATE oauth_clients SET last_used = ? WHERE id = ?').run(now, client.id);
    return { tokens: issue(ctx, grant, dek, now) };
  });
}

interface RefreshRow {
  readonly grant_id: string;
  readonly expires_at: number;
  readonly rotated_at: number;
  readonly wrapped_dek: Uint8Array;
  readonly user_id: string;
  readonly client_id: string;
  readonly scope: string;
  readonly status: string;
}

/** grant_type=refresh_token. */
function refresh(ctx: Ctx, client: ClientRow, form: ReadonlyMap<string, string>): Outcome {
  const raw = prefixedSecretBytes(OAUTH_REFRESH_PREFIX, form.get('refresh_token') ?? '');
  if (!raw) return badGrant('The refresh token is not valid.');
  const tokenHash = sha256(raw);
  const now = ctx.now();
  return ctx.db.transaction((): Outcome => {
    const row = ctx.db
      .prepare(
        `SELECT t.grant_id, t.expires_at, t.rotated_at, t.wrapped_dek, g.user_id, g.client_id, g.scope, u.status
         FROM oauth_tokens t JOIN oauth_grants g ON g.id = t.grant_id JOIN users u ON u.id = g.user_id
         WHERE t.token_hash = ? AND t.kind = 'refresh'`,
      )
      .get(tokenHash) as RefreshRow | undefined;
    if (!row) return badGrant('The refresh token is not valid. Connect again.');
    if (row.client_id !== client.id) return badGrant('The refresh token was issued to another client.');
    if (row.expires_at <= now) {
      ctx.db.deleteOAuthToken(tokenHash);
      return badGrant('The refresh token has expired. Connect again.');
    }
    if (row.status !== 'active' || (row.rotated_at > 0 && now - row.rotated_at > REFRESH_GRACE_MS)) {
      // A replaced token used again, long after: it was copied. (Or the account was banned.)
      ctx.db.deleteOAuthGrant(row.grant_id);
      return badGrant('The refresh token was already used. The connection has been ended: connect again.');
    }
    const scope = scopeOf(row.scope);
    const narrower = form.get('scope');
    if (narrower !== undefined && OAUTH_SCOPES.indexOf(widestScope(narrower) ?? 'read') > OAUTH_SCOPES.indexOf(scope)) {
      return failed('invalid_scope', 'A refresh cannot widen what the user allowed.');
    }
    let dek: Buffer;
    try {
      dek = unseal(oauthKey('refresh', raw), row.wrapped_dek, ['oauth-refresh', row.user_id, row.grant_id]);
    } catch {
      return badGrant('The refresh token is not valid. Connect again.');
    }
    if (row.rotated_at === 0) ctx.db.prepare('UPDATE oauth_tokens SET rotated_at = ? WHERE token_hash = ?').run(now, tokenHash);
    ctx.db.prepare('DELETE FROM oauth_tokens WHERE grant_id = ? AND expires_at <= ?').run(row.grant_id, now);
    ctx.db.setOAuthGrantUsed(row.grant_id, now);
    return { tokens: issue(ctx, { id: row.grant_id, userId: row.user_id, scope }, dek, now) };
  });
}

/** POST /api/oauth/token. */
async function token(ctx: Ctx, r: RouteRequest): Promise<void> {
  if (!underRate(ctx, r, 'token', TOKEN_RATE)) return;
  const form = await formBody(ctx, r);
  if (!form) return;
  const issuer = issuerOf(ctx, r.req);
  const grantType = form.get('grant_type');
  if (grantType === undefined) return refuse(r, 'invalid_request', 'grant_type is required.');
  if (grantType !== 'authorization_code' && grantType !== 'refresh_token') {
    return refuse(r, 'unsupported_grant_type', 'grant_type must be authorization_code or refresh_token.');
  }
  const clientId = form.get('client_id');
  if (clientId === undefined) return refuse(r, 'invalid_request', 'client_id is required.');
  const client = findClient(ctx, clientId);
  if (!client) return refuse(r, 'invalid_client', 'This client is not registered here (any more). Register again.');
  const resource = form.get('resource');
  if (resource !== undefined && (issuer === null || !resourceIsOurs(issuer, resource))) {
    return refuse(r, 'invalid_target', 'This server issues tokens for its own MCP endpoint only.');
  }
  const outcome = grantType === 'authorization_code' ? exchangeCode(ctx, client, form) : refresh(ctx, client, form);
  if ('error' in outcome) return refuse(r, outcome.error, outcome.description);
  sendOAuth(r.res, 200, outcome.tokens);
}

/** POST /api/oauth/revoke (RFC 7009): ends the connection the token belongs to. Always 200. */
async function revoke(ctx: Ctx, r: RouteRequest): Promise<void> {
  if (!underRate(ctx, r, 'token', TOKEN_RATE)) return;
  const form = await formBody(ctx, r);
  if (!form) return;
  const given = form.get('token') ?? '';
  const raw = prefixedSecretBytes(OAUTH_ACCESS_PREFIX, given) ?? prefixedSecretBytes(OAUTH_REFRESH_PREFIX, given);
  if (raw) {
    const clientId = form.get('client_id');
    ctx.db.transaction(() => {
      const row = ctx.db
        .prepare('SELECT t.grant_id, g.client_id FROM oauth_tokens t JOIN oauth_grants g ON g.id = t.grant_id WHERE t.token_hash = ?')
        .get(sha256(raw)) as { grant_id: string; client_id: string } | undefined;
      // Another client's token is left alone, and nothing says so.
      if (row && (clientId === undefined || clientId === row.client_id)) ctx.db.deleteOAuthGrant(row.grant_id);
    });
  }
  sendOAuth(r.res, 200, {});
}

// ---------------------------------------------------------------- a user's connections

function listGrants(ctx: Ctx, r: RouteRequest): void {
  const auth = requireSession(ctx, r);
  const rows = ctx.db
    .prepare(
      `SELECT g.id, g.scope, g.redirect_uri, g.created_at, g.last_used, c.name
       FROM oauth_grants g JOIN oauth_clients c ON c.id = g.client_id WHERE g.user_id = ? ORDER BY g.created_at, g.rowid`,
    )
    .all(auth.userId) as unknown as { id: string; scope: string; redirect_uri: string; created_at: number; last_used: number; name: string }[];
  const grants: OAuthGrant[] = rows.map((row) => {
    const url = parseRedirect(row.redirect_uri);
    return {
      id: row.id,
      clientName: row.name,
      sentTo: url && isLocal(url) ? 'this computer' : (url?.host ?? ''),
      scope: scopeOf(row.scope),
      createdAt: row.created_at,
      lastUsed: row.last_used,
    };
  });
  sendJson(r.res, 200, { grants });
}

function removeGrant(ctx: Ctx, r: RouteRequest, grantId: string): void {
  const auth = requireSession(ctx, r);
  const gone = ctx.db.prepare('DELETE FROM oauth_grants WHERE id = ? AND user_id = ?').run(grantId, auth.userId).changes > 0;
  if (!gone) throw notFound();
  sendEmpty(r.res);
}

// ---------------------------------------------------------------- upkeep and routes

/**
 * Forgets what has run out: codes, tokens, the data key under a refresh token
 * that was replaced (once its grace is over), connections with no token left
 * that could still be used, and clients nobody used. Hourly, and at start-up.
 */
export function purge(ctx: Ctx): void {
  const now = ctx.now();
  ctx.db.transaction(() => {
    ctx.db.prepare('DELETE FROM oauth_codes WHERE expires_at <= ?').run(now);
    ctx.db.prepare('DELETE FROM oauth_tokens WHERE expires_at <= ?').run(now);
    ctx.db
      .prepare("UPDATE oauth_tokens SET wrapped_dek = zeroblob(0) WHERE kind = 'refresh' AND rotated_at > 0 AND rotated_at <= ? AND length(wrapped_dek) > 0")
      .run(now - REFRESH_GRACE_MS);
    ctx.db
      .prepare(
        `DELETE FROM oauth_grants WHERE NOT EXISTS (
           SELECT 1 FROM oauth_tokens t WHERE t.grant_id = oauth_grants.id AND (t.kind = 'access' OR t.rotated_at = 0 OR t.rotated_at > ?))`,
      )
      .run(now - REFRESH_GRACE_MS);
    forgetIdleClients(ctx, now);
  });
}

/** The methods of a path this module answers, or null (api.ts then asks the next module). */
export function routes(ctx: Ctx, r: RouteRequest): Methods | null {
  switch (r.path) {
    case OAUTH_PATHS.protectedResource:
    case `${OAUTH_PATHS.protectedResource}${OAUTH_PATHS.mcp}`:
      return { GET: () => metadata(ctx, r, protectedResource) };
    case OAUTH_PATHS.authorizationServer:
      return { GET: () => metadata(ctx, r, authorizationServer) };
    case 'oauth/register':
      return { POST: () => register(ctx, r) };
    case 'oauth/authorize':
      return { GET: () => authorize(ctx, r), POST: () => decide(ctx, r) };
    case 'oauth/token':
      return { POST: () => token(ctx, r) };
    case 'oauth/revoke':
      return { POST: () => revoke(ctx, r) };
    case 'oauth/grants':
      return { GET: () => listGrants(ctx, r) };
  }
  const [area, collection, grantId, ...rest] = r.segments;
  if (area !== 'oauth' || collection !== 'grants' || grantId === undefined || !ID_PATTERN.test(grantId) || rest.length > 0) return null;
  return { DELETE: () => removeGrant(ctx, r, grantId) };
}
