/**
 * Wire contract of the OAuth 2.1 authorization server in front of the MCP
 * endpoint (see protocol.ts for the conventions, protocol-mcp.ts for the
 * endpoint itself and for the access tokens a user makes by hand).
 *
 * WHY. Some MCP clients cannot send a fixed `Authorization` header: they
 * connect only through OAuth, as the MCP authorization specification says
 * (Claude's custom connectors, for one). This server is its own authorization
 * server for them. An access token made by hand (`qwb_...`) keeps working
 * exactly as before; the two live side by side.
 *
 * DISCOVERY (GET, public, JSON; outside /api/):
 *   /.well-known/oauth-protected-resource/api/mcp   RFC 9728: the MCP endpoint and its authorization server
 *   /.well-known/oauth-protected-resource           the same document
 *   /.well-known/oauth-authorization-server         RFC 8414: the endpoints below, S256, the scopes
 * POST /api/mcp without a valid token answers 401 with
 *   WWW-Authenticate: Bearer realm="QuickWB", resource_metadata="<the first address>"
 *
 * THE FLOW (authorization code with PKCE, public clients only):
 *   POST /api/oauth/register    RFC 7591, JSON { redirect_uris, client_name? } -> 201 { client_id, ... }
 *                               400 { error: 'invalid_redirect_uri' | 'invalid_client_metadata' }.
 *                               A redirect address must be one of OAUTH_REDIRECTS, one the server was
 *                               configured with (QUICKWB_OAUTH_REDIRECTS), or on this computer
 *                               (localhost, 127.0.0.1, [::1]: any port). No client secret is issued:
 *                               token_endpoint_auth_method is always 'none'.
 *   GET  /api/oauth/authorize   ?response_type=code&client_id&redirect_uri&code_challenge
 *                               &code_challenge_method=S256[&state][&scope][&resource]
 *                               -> the sign-in and consent page (HTML). An unknown client or a redirect
 *                               address that is not the client's own is an error page; every other
 *                               problem goes back to the client as ?error=...&state=...&iss=...
 *   POST /api/oauth/authorize   AuthorizeDecision (from that page: CSRF_HEADER, same origin)
 *                               -> AuthorizeDone. The user is the session's, or the one whose
 *                               username and password the body carries (checked like POST /api/login,
 *                               with the same limits; no session is started).
 *                               401 'unauthenticated' | 'bad_credentials', 403 'pending_approval' | 'banned'
 *   POST /api/oauth/token       form-encoded, grant_type=authorization_code (code, client_id,
 *                               code_verifier[, redirect_uri][, resource]) or refresh_token
 *                               (refresh_token, client_id) -> OAuthTokens
 *                               400 { error: 'invalid_grant' | 'invalid_request' | 'invalid_client' |
 *                               'invalid_target' | 'invalid_scope' | 'unsupported_grant_type' }
 *   POST /api/oauth/revoke      RFC 7009, form-encoded { token } -> 200 always; ends the whole connection
 *
 * A code works once, for OAUTH_CODE_TTL_S; using it again ends the connection
 * it made. An access token lasts OAUTH_ACCESS_TTL_S and opens POST /api/mcp
 * only (never the other routes a hand-made token may use). A refresh token is
 * replaced every time it is used and lasts OAUTH_REFRESH_TTL_S after that;
 * using a replaced one again, later than a short grace for lost replies, ends
 * the connection. Like every other credential here, each of the three wraps
 * the user's data key under a key derived from its secret: the server stores
 * only hashes.
 *
 * SCOPES are the three kinds of access token (protocol-mcp.ts TokenScope):
 * 'read', 'write' (includes read) and 'full' (includes both). The client asks
 * for some; the user chooses on the consent page, at most the widest one asked
 * for (any of the three when the request named none this server knows).
 *
 * CONNECTIONS, for the account page (session only):
 *   GET    /api/oauth/grants        -> { grants: OAuthGrant[] }  oldest first
 *   DELETE /api/oauth/grants/:id    -> 204, 404 for one that is not the caller's
 * Changing the password, being banned and "sign out everywhere" end them all,
 * as they end access tokens.
 */
import type { TokenScope } from './protocol-mcp.ts';

/** Narrowest first: each includes the ones before it. */
export const OAUTH_SCOPES: readonly TokenScope[] = ['read', 'write', 'full'];

export const OAUTH_CODE_PREFIX = 'qwbac_';
export const OAUTH_ACCESS_PREFIX = 'qwbat_';
export const OAUTH_REFRESH_PREFIX = 'qwbrt_';

export const OAUTH_CODE_TTL_S = 5 * 60;
export const OAUTH_ACCESS_TTL_S = 60 * 60;
export const OAUTH_REFRESH_TTL_S = 90 * 24 * 60 * 60;

/** Where Claude's connectors receive the authorization code (claude.com is where Anthropic says it may move). */
export const OAUTH_REDIRECTS: readonly string[] = ['https://claude.ai/api/mcp/auth_callback', 'https://claude.com/api/mcp/auth_callback'];

export const OAUTH_CLIENT_NAME_MAX = 80;
export const MAX_GRANTS_PER_USER = 20;

export const OAUTH_PATHS = {
  protectedResource: '/.well-known/oauth-protected-resource',
  authorizationServer: '/.well-known/oauth-authorization-server',
  mcp: '/api/mcp',
  register: '/api/oauth/register',
  authorize: '/api/oauth/authorize',
  token: '/api/oauth/token',
  revoke: '/api/oauth/revoke',
} as const;

/** The scopes a connection of this kind holds, as OAuth writes them ('read write'). */
export function scopeString(scope: TokenScope): string {
  return OAUTH_SCOPES.slice(0, OAUTH_SCOPES.indexOf(scope) + 1).join(' ');
}

/** The widest scope a space-separated list names, or null when it names none of OAUTH_SCOPES. */
export function widestScope(list: string): TokenScope | null {
  let widest = -1;
  for (const word of list.split(' ')) widest = Math.max(widest, OAUTH_SCOPES.indexOf(word as TokenScope));
  return widest < 0 ? null : OAUTH_SCOPES[widest]!;
}

/** What POST /api/oauth/authorize takes: the request the page was opened with, and what the user chose. */
export interface AuthorizeDecision {
  readonly client_id: string;
  readonly redirect_uri: string;
  readonly code_challenge: string;
  readonly state?: string;
  readonly scope?: string;
  readonly resource?: string;
  /** At most the widest scope the request asked for. */
  readonly access: TokenScope;
  /** Both, to sign in with a password; neither, to use the browser's session. */
  readonly username?: string;
  readonly password?: string;
}

export interface AuthorizeDone {
  /** Where the browser goes next: the client's redirect address with ?code=...&state=...&iss=... */
  readonly redirect: string;
}

/** RFC 6749 section 5.1. */
export interface OAuthTokens {
  readonly access_token: string;
  readonly token_type: 'Bearer';
  /** Seconds. */
  readonly expires_in: number;
  readonly refresh_token: string;
  readonly scope: string;
}

/** A program the user connected through OAuth. */
export interface OAuthGrant {
  readonly id: string;
  /** What the program called itself when it registered: its own claim, checked by nobody. */
  readonly clientName: string;
  /** The host its authorization codes go to ('claude.ai'), or 'this computer' for a local program. */
  readonly sentTo: string;
  readonly scope: TokenScope;
  /** ms since the epoch; lastUsed is 0 for "never". */
  readonly createdAt: number;
  readonly lastUsed: number;
}
