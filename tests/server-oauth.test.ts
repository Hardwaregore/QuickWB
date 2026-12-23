/**
 * OAuth in front of the MCP endpoint (server/oauth.ts, protocol-oauth.ts) over
 * real HTTP: discovery from the 401 of POST /api/mcp, client registration and
 * which redirect addresses it takes, the sign-in and consent page, the
 * authorization code flow with PKCE, access tokens that open /api/mcp only,
 * refresh rotation and reuse, revocation, the list of a user's connections,
 * and what ends them. The last part checks that a token made by hand (qwb_)
 * still works exactly as before beside all this.
 */
import { createHash, randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { DB_FILE, SCHEMA_VERSION } from '../server/db.ts';
import { CLIENT_IDLE_MS, MAX_CLIENTS, MAX_CODES_PER_USER, REFRESH_GRACE_MS, REGISTER_RATE } from '../server/oauth.ts';
import { ID_PATTERN } from '../server/protocol.ts';
import { TOKEN_PREFIX, type TokenScope } from '../server/protocol-mcp.ts';
import {
  MAX_GRANTS_PER_USER,
  OAUTH_ACCESS_PREFIX,
  OAUTH_ACCESS_TTL_S,
  OAUTH_CODE_PREFIX,
  OAUTH_CODE_TTL_S,
  OAUTH_PATHS,
  OAUTH_REDIRECTS,
  OAUTH_REFRESH_PREFIX,
  OAUTH_REFRESH_TTL_S,
  scopeString,
  widestScope,
  type OAuthTokens,
} from '../server/protocol-oauth.ts';
import { Client, code, DAY, PASSWORD, signedIn, start, tokenClient, type Harness, type Reply } from './serverhelpers';
import { join } from 'node:path';

const sqlite = process.getBuiltinModule('node:sqlite');

const CLAUDE = 'https://claude.ai/api/mcp/auth_callback';
const FORM = { 'content-type': 'application/x-www-form-urlencoded' };
const PRM = `${OAUTH_PATHS.protectedResource}${OAUTH_PATHS.mcp}`;

let ids = 0;

/** A program: no cookie, no CSRF header. */
const program = (server: Harness): Client => new Client(server, { csrf: false });

function pkce(): { verifier: string; challenge: string } {
  const verifier = randomBytes(32).toString('base64url');
  return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') };
}

/** A form-encoded POST, as OAuth clients send them. */
function form(server: Harness, path: string, params: Record<string, string>): Promise<Reply> {
  return program(server).send('POST', path, new URLSearchParams(params).toString(), FORM);
}

async function registered(server: Harness, redirectUris: string[] = [CLAUDE], name = 'Claude'): Promise<string> {
  const reply = await program(server).send('POST', OAUTH_PATHS.register, { redirect_uris: redirectUris, client_name: name });
  expect(reply.status, JSON.stringify(reply.body)).toBe(201);
  return reply.body.client_id as string;
}

/** GET /api/oauth/authorize as a browser arriving from the client: no cookie, redirects not followed. */
function page(server: Harness, params: Record<string, string>, more: [string, string][] = []): Promise<Response> {
  const query = new URLSearchParams(params);
  for (const [key, value] of more) query.append(key, value);
  return fetch(`${server.base}${OAUTH_PATHS.authorize}?${query}`, { redirect: 'manual' });
}

/** The consent step, as the page's script sends it. */
function decide(user: Client, body: Record<string, unknown>): Promise<Reply> {
  return user.send('POST', OAUTH_PATHS.authorize, body);
}

interface Connection {
  readonly clientId: string;
  readonly verifier: string;
  readonly code: string;
  readonly tokens: OAuthTokens;
  /** A client that sends the access token. */
  readonly agent: Client;
}

/** The whole flow for a signed-in user: register (unless given a client), consent, exchange. */
async function connect(user: Client, access: TokenScope = 'write', options: { clientId?: string; redirectUri?: string; scope?: string } = {}): Promise<Connection> {
  const server = user.server;
  const redirectUri = options.redirectUri ?? CLAUDE;
  const clientId = options.clientId ?? (await registered(server, [redirectUri]));
  const { verifier, challenge } = pkce();
  const decided = await decide(user, {
    client_id: clientId,
    redirect_uri: redirectUri,
    code_challenge: challenge,
    state: 'xyz',
    ...(options.scope === undefined ? {} : { scope: options.scope }),
    access,
  });
  expect(decided.status, JSON.stringify(decided.body)).toBe(200);
  const back = new URL(decided.body.redirect);
  const given = back.searchParams.get('code')!;
  const exchanged = await form(server, OAUTH_PATHS.token, { grant_type: 'authorization_code', code: given, client_id: clientId, code_verifier: verifier, redirect_uri: redirectUri });
  expect(exchanged.status, JSON.stringify(exchanged.body)).toBe(200);
  const tokens = exchanged.body as OAuthTokens;
  return { clientId, verifier, code: given, tokens, agent: new Client(server, { bearer: tokens.access_token }) };
}

function mcp(client: Client, method: string, params: Record<string, unknown> = {}): Promise<Reply> {
  return client.send(
    'POST',
    '/api/mcp',
    { jsonrpc: '2.0', id: ++ids, method, params },
    { accept: 'application/json, text/event-stream', 'mcp-protocol-version': '2025-06-18' },
  );
}

const ping = async (client: Client): Promise<number> => (await mcp(client, 'ping')).status;

/** A tools/call result. */
async function tool(client: Client, name: string, args: Record<string, unknown> = {}): Promise<any> {
  const reply = await mcp(client, 'tools/call', { name, arguments: args });
  expect(reply.status, JSON.stringify(reply.body)).toBe(200);
  return reply.body.result;
}

const refreshed = (server: Harness, clientId: string, refreshToken: string, more: Record<string, string> = {}): Promise<Reply> =>
  form(server, OAUTH_PATHS.token, { grant_type: 'refresh_token', refresh_token: refreshToken, client_id: clientId, ...more });

const oauthError = (reply: Reply): [number, string] => [reply.status, reply.body?.error];

const count = (server: Harness, table: string): number => (server.ctx.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;

/** A server whose clock the test moves. */
async function clocked(options: Parameters<typeof start>[0] = {}): Promise<{ server: Harness; clock: { now: number } }> {
  const clock = { now: Date.now() };
  // Sessions outlive the longest wait here, so that the browser stays signed in.
  const server = await start({ now: () => clock.now, sessionTtlMs: 400 * DAY, ...options });
  return { server, clock };
}

// ================================================================ discovery

describe('discovery', () => {
  it('leads from the 401 of the MCP endpoint to the metadata of the resource and of the authorization server', async () => {
    const server = await start();
    const refused = await mcp(program(server), 'ping');
    expect(refused.status).toBe(401);
    const challenge = refused.headers.get('www-authenticate')!;
    const metadataUrl = /resource_metadata="([^"]+)"/.exec(challenge)![1]!;
    expect(metadataUrl).toBe(`${server.base}${PRM}`);
    // No scope in the challenge: the user chooses the access on the consent page.
    expect(challenge).not.toContain('scope=');

    const resource = await fetch(metadataUrl);
    expect(resource.status).toBe(200);
    expect(resource.headers.get('content-type')).toMatch(/^application\/json/);
    // Built from this request's own Host header, so never kept by a cache.
    expect(resource.headers.get('cache-control')).toBe('no-store');
    const prm = await resource.json();
    expect(prm).toEqual({
      resource: `${server.base}/api/mcp`,
      authorization_servers: [server.base],
      scopes_supported: ['read', 'write', 'full'],
      bearer_methods_supported: ['header'],
      resource_name: 'QuickWB',
    });
    // The same document at the root form of the address.
    expect(await (await fetch(`${server.base}${OAUTH_PATHS.protectedResource}`)).json()).toEqual(prm);

    const as = await (await fetch(`${prm.authorization_servers[0]}${OAUTH_PATHS.authorizationServer}`)).json();
    expect(as).toEqual({
      issuer: server.base,
      authorization_endpoint: `${server.base}/api/oauth/authorize`,
      token_endpoint: `${server.base}/api/oauth/token`,
      registration_endpoint: `${server.base}/api/oauth/register`,
      revocation_endpoint: `${server.base}/api/oauth/revoke`,
      scopes_supported: ['read', 'write', 'full'],
      response_types_supported: ['code'],
      response_modes_supported: ['query'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      token_endpoint_auth_methods_supported: ['none'],
      revocation_endpoint_auth_methods_supported: ['none'],
      code_challenge_methods_supported: ['S256'],
      authorization_response_iss_parameter_supported: true,
    });
  });

  it('answers HEAD, refuses other methods, and leaves other /.well-known/ paths to the app', async () => {
    const server = await start();
    expect((await fetch(`${server.base}${PRM}`, { method: 'HEAD' })).status).toBe(200);
    expect((await new Client(server).send('POST', PRM, {})).status).toBe(405);
    expect((await new Client(server).send('DELETE', OAUTH_PATHS.authorizationServer)).status).toBe(405);
    expect((await program(server).send('POST', PRM, {})).status).toBe(403);
    // 418 is the harness saying "not the API's".
    for (const path of ['/.well-known/other', `${OAUTH_PATHS.authorizationServer}/api/mcp`, `${OAUTH_PATHS.protectedResource}/api/boards`, '/.well-known/openid-configuration']) {
      expect((await fetch(`${server.base}${path}`)).status, path).toBe(418);
    }
    // A query string does not hide a document.
    expect((await fetch(`${server.base}${PRM}?x=1`)).status).toBe(200);
  });

  it('names itself by QUICKWB_PUBLIC_URL when set, else by the address the request came to (also behind a proxy)', async () => {
    const proxied = { 'x-forwarded-host': 'board.example.com', 'x-forwarded-proto': 'https' };
    const plain = await start();
    const viaProxy = await (await fetch(`${plain.base}${OAUTH_PATHS.authorizationServer}`, { headers: proxied })).json();
    expect(viaProxy.issuer).toBe('https://board.example.com');
    expect(viaProxy.token_endpoint).toBe('https://board.example.com/api/oauth/token');
    const challenged = await program(plain).send('POST', '/api/mcp', { jsonrpc: '2.0', id: 1, method: 'ping' }, proxied);
    expect(challenged.headers.get('www-authenticate')).toBe(`Bearer realm="QuickWB", resource_metadata="https://board.example.com${PRM}"`);
    // A Host that is no host name is not repeated into a header.
    const odd = await program(plain).send('POST', '/api/mcp', { jsonrpc: '2.0', id: 1, method: 'ping' }, { 'x-forwarded-host': 'evil" , x="' });
    expect(odd.status).toBe(401);
    expect(odd.headers.get('www-authenticate')).toBe('Bearer realm="QuickWB"');
    expect((await fetch(`${plain.base}${PRM}`, { headers: { 'x-forwarded-host': 'a b' } })).status).toBe(400);

    const fixed = await start({ publicUrl: 'https://quickwb.example.org' });
    for (const headers of [{}, proxied]) {
      const prm = await (await fetch(`${fixed.base}${PRM}`, { headers })).json();
      expect(prm.resource).toBe('https://quickwb.example.org/api/mcp');
      expect(prm.authorization_servers).toEqual(['https://quickwb.example.org']);
      const as = await (await fetch(`${fixed.base}${OAUTH_PATHS.authorizationServer}`, { headers })).json();
      expect(as.issuer).toBe('https://quickwb.example.org');
      expect(as.authorization_endpoint).toBe('https://quickwb.example.org/api/oauth/authorize');
      const refused = await program(fixed).send('POST', '/api/mcp', { jsonrpc: '2.0', id: 1, method: 'ping' }, headers);
      expect(refused.headers.get('www-authenticate')).toContain(`resource_metadata="https://quickwb.example.org${PRM}"`);
    }
  });
});

// ================================================================ registration

describe('client registration', () => {
  it("registers a public client for Claude's callback, without a session, a CSRF header or a secret", async () => {
    const server = await start();
    for (const callback of OAUTH_REDIRECTS) {
      const reply = await program(server).send('POST', OAUTH_PATHS.register, {
        redirect_uris: [callback],
        client_name: 'Claude',
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
        token_endpoint_auth_method: 'client_secret_post',
        scope: 'claudeai',
      });
      expect(reply.status, JSON.stringify(reply.body)).toBe(201);
      expect(reply.headers.get('cache-control')).toBe('no-store');
      expect(reply.body.client_id).toMatch(ID_PATTERN);
      expect(reply.body).toEqual({
        client_id: reply.body.client_id,
        client_id_issued_at: expect.any(Number),
        client_name: 'Claude',
        redirect_uris: [callback],
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
        // Whatever it asked for: there are no client secrets here.
        token_endpoint_auth_method: 'none',
      });
    }
    expect(OAUTH_REDIRECTS).toContain(CLAUDE);
    // What is stored about a client holds nothing secret.
    expect(Object.keys(server.ctx.db.prepare('SELECT * FROM oauth_clients').get() as object).sort()).toEqual(['created_at', 'id', 'last_used', 'name', 'redirect_uris']);
  });

  it('refuses redirect addresses a code must never go to', async () => {
    const server = await start();
    const attempt = (body: unknown): Promise<Reply> => program(server).send('POST', OAUTH_PATHS.register, body);
    for (const uri of [
      'https://evil.example/api/mcp/auth_callback',
      'https://claude.ai.evil.example/api/mcp/auth_callback',
      'https://claude.ai/api/mcp/auth_callback/', // exact match only
      'https://claude.ai/api/mcp/auth_callback?x=1',
      'https://claude.ai/api/mcp/auth_callback#frag',
      'http://claude.ai/api/mcp/auth_callback',
      'https://user:pass@claude.ai/api/mcp/auth_callback',
      'http://192.168.1.5:8080/callback',
      'http://localhost.evil.example/callback',
      'https://localhost/callback', // local means plain http on the loopback
      'javascript:alert(1)',
      'myapp://callback',
      'not a url',
      '',
    ]) {
      const reply = await attempt({ redirect_uris: [uri] });
      expect(oauthError(reply), uri).toEqual([400, 'invalid_redirect_uri']);
      expect(reply.body.error_description).toEqual(expect.any(String));
    }
    // One bad address refuses the whole registration.
    expect(oauthError(await attempt({ redirect_uris: [CLAUDE, 'https://evil.example/cb'] }))).toEqual([400, 'invalid_redirect_uri']);
    // Refused attempts count against the hourly limit too; a restart starts the count again.
    expect(count(server, 'oauth_clients')).toBe(0);
    server.restart();
    for (const uris of [undefined, [], 'https://claude.ai/api/mcp/auth_callback', [1], Array(11).fill(CLAUDE)]) {
      expect(oauthError(await attempt({ redirect_uris: uris }))).toEqual([400, 'invalid_redirect_uri']);
    }
    expect(oauthError(await attempt({ redirect_uris: [CLAUDE], grant_types: ['client_credentials'] }))).toEqual([400, 'invalid_client_metadata']);
    expect(oauthError(await attempt({ redirect_uris: [CLAUDE], grant_types: ['refresh_token'] }))).toEqual([400, 'invalid_client_metadata']);
    expect(oauthError(await attempt({ redirect_uris: [CLAUDE], response_types: ['token'] }))).toEqual([400, 'invalid_client_metadata']);
    expect(oauthError(await program(server).send('POST', OAUTH_PATHS.register, 'not json', { 'content-type': 'application/json' }))).toEqual([400, 'invalid_client_metadata']);
    expect(count(server, 'oauth_clients')).toBe(0);
  });

  it('takes addresses on the same computer (any port at authorization) and ones the administrator added', async () => {
    const server = await start({ oauthRedirects: ['https://tools.example.org/oauth/callback'] });
    const local = await registered(server, ['http://127.0.0.1:33418/callback', 'http://localhost/cb', 'http://[::1]:7/cb'], 'A local program');
    const extra = await registered(server, ['https://tools.example.org/oauth/callback']);
    const { challenge } = pkce();
    const ask = (clientId: string, redirectUri: string): Promise<Response> =>
      page(server, { response_type: 'code', client_id: clientId, redirect_uri: redirectUri, code_challenge: challenge, code_challenge_method: 'S256' });
    // A local program picks a free port each time.
    expect((await ask(local, 'http://127.0.0.1:51000/callback')).status).toBe(200);
    expect((await ask(local, 'http://localhost:8123/cb')).status).toBe(200);
    // Not another path, host or scheme.
    expect((await ask(local, 'http://127.0.0.1:51000/other')).status).toBe(400);
    expect((await ask(local, 'http://localhost:51000/callback')).status).toBe(400);
    expect((await ask(local, 'https://127.0.0.1:51000/callback')).status).toBe(400);
    expect((await ask(extra, 'https://tools.example.org/oauth/callback')).status).toBe(200);
    // Only a local address is free in its port.
    expect((await ask(extra, 'https://tools.example.org:8443/oauth/callback')).status).toBe(400);
    // Another client's address is not this client's.
    expect((await ask(extra, CLAUDE)).status).toBe(400);

    // The page says that a local program asked.
    const html = await (await ask(local, 'http://127.0.0.1:51000/callback')).text();
    expect(html).toContain('this computer (127.0.0.1:51000)');
    expect(html).toContain('any program on it could have opened this page');
  });

  it('keeps a name as plain text of a sensible length', async () => {
    const server = await start();
    const reply = await program(server).send('POST', OAUTH_PATHS.register, { redirect_uris: [CLAUDE], client_name: `  Evil\u0000\n\u202Ename ${'x'.repeat(200)}` });
    expect(reply.status).toBe(201);
    expect(reply.body.client_name).toMatch(/^Evil name x+$/);
    expect(reply.body.client_name.length).toBe(80);
    const unnamed = await program(server).send('POST', OAUTH_PATHS.register, { redirect_uris: [CLAUDE], client_name: 7 });
    expect(unnamed.status).toBe(201);
    expect(unnamed.body.client_name).toBeUndefined();
  });

  it('limits registrations per address, forgets unused clients, and makes room at the cap without touching a connected one', async () => {
    const { server, clock } = await clocked();
    for (let i = 0; i < REGISTER_RATE.max; i++) await registered(server);
    const over = await program(server).send('POST', OAUTH_PATHS.register, { redirect_uris: [CLAUDE] });
    expect(oauthError(over)).toEqual([429, 'temporarily_unavailable']);
    expect(Number(over.headers.get('retry-after'))).toBeGreaterThan(0);
    expect(count(server, 'oauth_clients')).toBe(REGISTER_RATE.max);

    // One of them is connected; the others are never used.
    const alice = await signedIn(server);
    const kept = (server.ctx.db.prepare('SELECT id FROM oauth_clients ORDER BY rowid LIMIT 1').get() as { id: string }).id;
    const { agent, tokens } = await connect(alice, 'read', { clientId: kept });
    clock.now += 60 * DAY;
    const renewed = await refreshed(server, kept, tokens.refresh_token);
    expect(renewed.status).toBe(200);
    clock.now += CLIENT_IDLE_MS - 60 * DAY + 1;
    server.restart(); // start-up forgets what has run out
    expect(server.ctx.db.prepare('SELECT id FROM oauth_clients').all()).toEqual([{ id: kept }]);
    // (The access tokens have long expired; the connection itself is still there.)
    expect(await ping(agent)).toBe(401);
    expect(count(server, 'oauth_grants')).toBe(1);
    // Once the connection has gone unused for as long, it goes, and then its client.
    clock.now += CLIENT_IDLE_MS;
    server.restart();
    expect(count(server, 'oauth_grants')).toBe(0);
    expect(count(server, 'oauth_clients')).toBe(0);
    await registered(server);
    const again = (server.ctx.db.prepare('SELECT id FROM oauth_clients').get() as { id: string }).id;
    await connect(alice, 'read', { clientId: again });

    // At the cap, the longest-unused client without a connection goes; the connected one is the oldest and stays.
    const insert = server.ctx.db.prepare('INSERT INTO oauth_clients (id, created_at, last_used, name, redirect_uris) VALUES (?, ?, 0, ?, ?)');
    server.ctx.db.transaction(() => {
      for (let i = 1; i < MAX_CLIENTS; i++) insert.run(i.toString(16).padStart(32, '0'), clock.now + i, '', JSON.stringify([CLAUDE]));
    });
    expect(count(server, 'oauth_clients')).toBe(MAX_CLIENTS);
    clock.now += MAX_CLIENTS + 1;
    const fresh = await registered(server);
    expect(count(server, 'oauth_clients')).toBe(MAX_CLIENTS);
    const left = new Set((server.ctx.db.prepare('SELECT id FROM oauth_clients').all() as { id: string }[]).map((row) => row.id));
    expect(left.has(again)).toBe(true);
    expect(left.has(fresh)).toBe(true);
    expect(left.has((1).toString(16).padStart(32, '0'))).toBe(false);
  });
});

// ================================================================ the page

describe('the sign-in and consent page', () => {
  it('is a self-contained page that nothing can frame, with the request in it as data', async () => {
    const server = await start();
    const clientId = await registered(server, [CLAUDE], '<img src=x onerror=alert(1)> & "Co"');
    const { challenge } = pkce();
    const state = '</script><script>alert(2)</script>';
    const res = await page(server, {
      response_type: 'code',
      client_id: clientId,
      redirect_uri: CLAUDE,
      code_challenge: challenge,
      code_challenge_method: 'S256',
      state,
      scope: 'claudeai',
      resource: `${server.base}/api/mcp`,
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('text/html; charset=utf-8');
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.headers.get('x-frame-options')).toBe('DENY');
    expect(res.headers.get('referrer-policy')).toBe('no-referrer');
    expect(res.headers.get('set-cookie')).toBeNull();
    const csp = res.headers.get('content-security-policy')!;
    const nonce = /script-src 'nonce-([^']+)'/.exec(csp)![1]!;
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).toContain("form-action 'none'");
    expect(csp).not.toContain('unsafe-inline');
    const html = await res.text();
    // Each response has its own nonce, and only the page's own two blocks carry it.
    expect(html.split(`nonce="${nonce}"`)).toHaveLength(3);
    expect((await page(server, { client_id: clientId, redirect_uri: CLAUDE, response_type: 'code', code_challenge: challenge, code_challenge_method: 'S256' })).headers.get('content-security-policy')).not.toContain(nonce);

    // What a stranger chose is text.
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt; &amp; &quot;Co&quot;');
    expect(html).not.toContain('<img src=x');
    expect(html).not.toContain('<script>alert(2)');
    expect(html).toContain('<dd>claude.ai</dd>');
    const data = JSON.parse(/<script type="application\/json" id="request">(.*?)<\/script>/s.exec(html)![1]!);
    expect(data.request).toEqual({ client_id: clientId, redirect_uri: CLAUDE, code_challenge: challenge, state, scope: 'claudeai', resource: `${server.base}/api/mcp` });
    const deny = new URL(data.deny);
    expect(`${deny.origin}${deny.pathname}`).toBe(CLAUDE);
    expect(Object.fromEntries(deny.searchParams)).toEqual({ error: 'access_denied', error_description: expect.any(String), state, iss: server.base });

    // A scope it does not know is ignored: all three kinds are offered, "Read and write" first chosen.
    expect([...html.matchAll(/name="access" value="(\w+)"( checked)?/g)].map((m) => [m[1], m[2] !== undefined])).toEqual([
      ['read', false],
      ['write', true],
      ['full', false],
    ]);
    // The password fields exist; nothing on the page posts a form by itself.
    expect(html).toContain('id="password" name="password" type="password" autocomplete="current-password"');
    expect(html).not.toMatch(/<form[^>]*action=/);
  });

  it('offers at most the access the client asked for', async () => {
    const server = await start();
    const clientId = await registered(server);
    const { challenge } = pkce();
    const offered = async (scope: string | undefined): Promise<string[]> => {
      const res = await page(server, {
        response_type: 'code',
        client_id: clientId,
        redirect_uri: CLAUDE,
        code_challenge: challenge,
        code_challenge_method: 'S256',
        ...(scope === undefined ? {} : { scope }),
      });
      expect(res.status).toBe(200);
      return [...(await res.text()).matchAll(/name="access" value="(\w+)"( checked)?/g)].map((m) => `${m[1]}${m[2] ? '*' : ''}`);
    };
    expect(await offered(undefined)).toEqual(['read', 'write*', 'full']);
    expect(await offered('read')).toEqual(['read*']);
    expect(await offered('read write')).toEqual(['read', 'write*']);
    expect(await offered('write')).toEqual(['read', 'write*']);
    expect(await offered('openid full offline_access')).toEqual(['read', 'write*', 'full']);
    expect(widestScope('read write')).toBe('write');
    expect(widestScope('claudeai')).toBeNull();
    expect(scopeString('write')).toBe('read write');
  });

  it('shows a page, and sends nothing anywhere, when the client or its redirect address is not known', async () => {
    const server = await start();
    const clientId = await registered(server);
    const { challenge } = pkce();
    const good = { response_type: 'code', client_id: clientId, redirect_uri: CLAUDE, code_challenge: challenge, code_challenge_method: 'S256' };
    for (const [change, more] of [
      [{ client_id: 'f'.repeat(32) }, []],
      [{ client_id: 'nonsense' }, []],
      [{ redirect_uri: 'https://evil.example/cb' }, []],
      [{ redirect_uri: `${CLAUDE}/x` }, []],
      [{}, [['redirect_uri', 'https://evil.example/cb']]], // given twice
      [{}, [['client_id', clientId]]],
    ] as [Record<string, string>, [string, string][]][]) {
      const res = await page(server, { ...good, ...change }, more);
      expect(res.status, JSON.stringify([change, more])).toBe(400);
      expect(res.headers.get('location')).toBeNull();
      const html = await res.text();
      expect(html).toContain('This connection cannot go on');
      expect(html).not.toContain('<script');
      expect(res.headers.get('content-security-policy')).toContain("default-src 'none'");
    }
    const { client_id: _c, ...noClient } = good;
    expect((await page(server, noClient)).status).toBe(400);
    const { redirect_uri: _r, ...noRedirect } = good;
    expect((await page(server, noRedirect)).status).toBe(400);
  });

  it('tells the client, at its own redirect address, about every other problem', async () => {
    const server = await start();
    const clientId = await registered(server);
    const { challenge } = pkce();
    const good = { response_type: 'code', client_id: clientId, redirect_uri: CLAUDE, code_challenge: challenge, code_challenge_method: 'S256', state: 's 1' };
    const without = (key: keyof typeof good): Record<string, string> => Object.fromEntries(Object.entries(good).filter(([k]) => k !== key));
    for (const [params, more, error] of [
      [without('code_challenge'), [], 'invalid_request'],
      [without('code_challenge_method'), [], 'invalid_request'],
      [{ ...good, code_challenge_method: 'plain' }, [], 'invalid_request'],
      [{ ...good, code_challenge: 'short' }, [], 'invalid_request'],
      [without('response_type'), [], 'unsupported_response_type'],
      [{ ...good, response_type: 'token' }, [], 'unsupported_response_type'],
      [{ ...good, resource: 'https://other.example/api/mcp' }, [], 'invalid_target'],
      [{ ...good, resource: `${server.base}/api/boards` }, [], 'invalid_target'],
      [{ ...good, scope: 'x'.repeat(501) }, [], 'invalid_scope'],
      [good, [['scope', 'read']], null], // once is fine
      [{ ...good, scope: 'read' }, [['scope', 'full']], 'invalid_request'],
    ] as [Record<string, string>, [string, string][], string | null][]) {
      const res = await page(server, params, more);
      if (error === null) {
        expect(res.status).toBe(200);
        continue;
      }
      expect(res.status, error).toBe(302);
      const back = new URL(res.headers.get('location')!);
      expect(`${back.origin}${back.pathname}`).toBe(CLAUDE);
      expect(Object.fromEntries(back.searchParams), JSON.stringify(params)).toEqual({ error, error_description: expect.any(String), state: 's 1', iss: server.base });
    }
    // The MCP endpoint itself and the server as a whole are both this server's resource.
    for (const resource of [`${server.base}/api/mcp`, `${server.base}/api/mcp/`, server.base, `${server.base}/`]) {
      expect((await page(server, { ...good, resource })).status, resource).toBe(200);
    }
    // Asking does not make a code.
    expect(count(server, 'oauth_codes')).toBe(0);
  });
});

// ================================================================ consent

describe('consent', () => {
  it('connects a signed-in user: code, state and issuer go back, and the tokens act as that user', async () => {
    const server = await start();
    const alice = await signedIn(server, 'alice');
    const bob = await signedIn(server, 'bob');
    await bob.board("Bob's");
    const clientId = await registered(server);
    const { verifier, challenge } = pkce();
    const decided = await decide(alice, { client_id: clientId, redirect_uri: CLAUDE, code_challenge: challenge, state: 'st/ate=1', resource: `${server.base}/api/mcp`, access: 'write' });
    expect(decided.status, JSON.stringify(decided.body)).toBe(200);
    expect(decided.headers.get('cache-control')).toBe('no-store');
    const back = new URL(decided.body.redirect);
    expect(`${back.origin}${back.pathname}`).toBe(CLAUDE);
    expect([...back.searchParams.keys()].sort()).toEqual(['code', 'iss', 'state']);
    expect(back.searchParams.get('state')).toBe('st/ate=1');
    expect(back.searchParams.get('iss')).toBe(server.base);
    const given = back.searchParams.get('code')!;
    expect(given).toMatch(new RegExp(`^${OAUTH_CODE_PREFIX}[A-Za-z0-9_-]{43}$`));

    const exchanged = await form(server, OAUTH_PATHS.token, {
      grant_type: 'authorization_code',
      code: given,
      client_id: clientId,
      code_verifier: verifier,
      redirect_uri: CLAUDE,
      resource: `${server.base}/api/mcp`,
    });
    expect(exchanged.status, JSON.stringify(exchanged.body)).toBe(200);
    expect(exchanged.headers.get('cache-control')).toBe('no-store');
    expect(exchanged.headers.get('pragma')).toBe('no-cache');
    expect(exchanged.body).toEqual({
      access_token: expect.stringMatching(new RegExp(`^${OAUTH_ACCESS_PREFIX}[A-Za-z0-9_-]{43}$`)),
      token_type: 'Bearer',
      expires_in: OAUTH_ACCESS_TTL_S,
      refresh_token: expect.stringMatching(new RegExp(`^${OAUTH_REFRESH_PREFIX}[A-Za-z0-9_-]{43}$`)),
      scope: 'read write',
    });

    // The MCP tools act as alice: her boards, not bob's.
    const agent = new Client(server, { bearer: exchanged.body.access_token });
    expect(await ping(agent)).toBe(200);
    const listedTools = await mcp(agent, 'tools/list');
    expect(listedTools.body.result.tools.map((t: any) => t.name)).toContain('add_elements');
    const made = await tool(agent, 'create_board', { name: 'From Claude' });
    expect(made.isError, JSON.stringify(made)).toBe(false);
    expect(made.structuredContent).toMatchObject({ name: 'From Claude', role: 'owner', owner: 'alice' });
    expect((await tool(agent, 'list_boards')).structuredContent.boards.map((b: any) => b.name)).toEqual(['From Claude']);
    expect((await alice.get('/api/boards')).body.boards.map((b: any) => b.name)).toEqual(['From Claude']);
    expect((await bob.get('/api/boards')).body.boards.map((b: any) => b.name)).toEqual(["Bob's"]);
    // ... and what it wrote is sealed with her key like anything she makes in the app.
    const board = await alice.get(`/api/boards/${made.structuredContent.id}`);
    expect(board.body.meta.name).toBe('From Claude');

    // Nothing the database keeps is a secret that was sent.
    const dump = JSON.stringify([
      server.ctx.db.prepare('SELECT hex(code_hash) AS h FROM oauth_codes').all(),
      server.ctx.db.prepare('SELECT hex(token_hash) AS h FROM oauth_tokens').all(),
    ]);
    for (const secret of [given, exchanged.body.access_token, exchanged.body.refresh_token]) {
      const raw = Buffer.from(secret.slice(secret.indexOf('_') + 1), 'base64url');
      expect(dump).not.toContain(raw.toString('hex').toUpperCase());
      expect(dump).toContain(createHash('sha256').update(raw).digest('hex').toUpperCase());
    }
  });

  it('signs in with a username and password on the page, starting no session', async () => {
    const server = await start();
    const alice = await signedIn(server, 'alice');
    const clientId = await registered(server);
    const { verifier, challenge } = pkce();
    const request = { client_id: clientId, redirect_uri: CLAUDE, code_challenge: challenge, state: 'pw' };
    const browser = new Client(server); // arrives from claude.ai: no cookie
    expect(code(await decide(browser, { ...request, access: 'read' }))).toEqual([401, 'unauthenticated']);
    expect(code(await decide(browser, { ...request, access: 'read', username: 'alice', password: 'not the password!' }))).toEqual([401, 'bad_credentials']);
    expect(code(await decide(browser, { ...request, access: 'read', username: 'nobody', password: PASSWORD }))).toEqual([401, 'bad_credentials']);
    expect(code(await decide(browser, { ...request, access: 'read', username: 'alice' }))).toEqual([400, 'invalid']);
    expect(code(await decide(browser, { ...request, access: 'read', username: 'alice', password: 7 }))).toEqual([400, 'invalid']);
    expect(count(server, 'oauth_codes')).toBe(0);

    const decided = await decide(browser, { ...request, access: 'read', username: 'Alice', password: PASSWORD });
    expect(decided.status, JSON.stringify(decided.body)).toBe(200);
    expect(decided.headers.get('set-cookie')).toBeNull();
    expect(browser.cookie).toBe('');
    expect((await browser.get('/api/session')).body.user).toBeNull();
    const given = new URL(decided.body.redirect).searchParams.get('code')!;
    const exchanged = await form(server, OAUTH_PATHS.token, { grant_type: 'authorization_code', code: given, client_id: clientId, code_verifier: verifier });
    expect(exchanged.status).toBe(200);
    expect(exchanged.body.scope).toBe('read');
    const agent = new Client(server, { bearer: exchanged.body.access_token });
    await alice.board('Hers');
    expect((await tool(agent, 'list_boards')).structuredContent.boards.map((b: any) => b.name)).toEqual(['Hers']);
    // The password in the body wins over a session of someone else in the same browser.
    const bob = await signedIn(server, 'bob');
    const asAlice = await decide(bob, { ...request, access: 'read', username: 'alice', password: PASSWORD });
    expect(asAlice.status).toBe(200);
    const row = server.ctx.db.prepare('SELECT user_id FROM oauth_codes WHERE grant_id IS NULL').get() as { user_id: string };
    expect(row.user_id).toBe(alice.userId());
  });

  it('counts wrong passwords against the same limit as signing in', async () => {
    const server = await start({ limits: { login: { perUser: 3, perIp: 1000, windowMs: 60_000 } } });
    await signedIn(server, 'alice');
    const clientId = await registered(server);
    const request = { client_id: clientId, redirect_uri: CLAUDE, code_challenge: pkce().challenge, access: 'read', username: 'alice' };
    const browser = new Client(server);
    for (let i = 0; i < 3; i++) expect(code(await decide(browser, { ...request, password: 'wrong password!' }))).toEqual([401, 'bad_credentials']);
    expect(code(await decide(browser, { ...request, password: PASSWORD }))).toEqual([429, 'rate_limited']);
    expect(code(await browser.login('alice'))).toEqual([429, 'rate_limited']);
  });

  it('does not connect an account that may not sign in', async () => {
    const server = await start();
    const admin = await signedIn(server, 'admin');
    server.ctx.settings.update({ signup: 'approval' });
    expect((await new Client(server).register('carol')).status).toBe(202);
    server.ctx.settings.update({ signup: 'open' });
    const dave = await signedIn(server, 'dave');
    const clientId = await registered(server);
    const request = { client_id: clientId, redirect_uri: CLAUDE, code_challenge: pkce().challenge, access: 'read' };
    expect(code(await decide(new Client(server), { ...request, username: 'carol', password: PASSWORD }))).toEqual([403, 'pending_approval']);
    expect((await admin.send('POST', `/api/admin/users/${dave.userId()}/ban`, { reason: 'spam' })).status).toBe(200);
    expect(code(await decide(new Client(server), { ...request, username: 'dave', password: PASSWORD }))).toEqual([403, 'banned']);
    expect(code(await decide(dave, request))).toEqual([401, 'unauthenticated']);
    expect(count(server, 'oauth_codes')).toBe(0);
  });

  it('takes the decision only from its own page: CSRF header, same origin, a session and not a token', async () => {
    const server = await start();
    const alice = await signedIn(server);
    const clientId = await registered(server);
    const body = { client_id: clientId, redirect_uri: CLAUDE, code_challenge: pkce().challenge, access: 'read' };
    const noHeader = new Client(server, { csrf: false });
    noHeader.cookie = alice.cookie;
    expect(code(await decide(noHeader, body))).toEqual([403, 'forbidden']);
    expect(code(await alice.send('POST', OAUTH_PATHS.authorize, body, { origin: 'https://evil.example' }))).toEqual([403, 'forbidden']);
    expect(code(await alice.send('POST', OAUTH_PATHS.authorize, body, { origin: 'https://claude.ai' }))).toEqual([403, 'forbidden']);
    // A form another site could post without a preflight.
    const posted = await noHeader.send('POST', OAUTH_PATHS.authorize, new URLSearchParams({ ...body }).toString(), FORM);
    expect(posted.status).toBe(403);
    // An access token is not the person: neither kind can approve a connection.
    const { client: byHand } = tokenClient(alice, 'full');
    expect(code(await decide(byHand, body))).toEqual([403, 'token_not_allowed']);
    const { agent } = await connect(alice, 'full');
    expect(code(await decide(agent, body))).toEqual([403, 'token_not_allowed']);
    expect(count(server, 'oauth_codes')).toBe(1); // the one `connect` used

    expect((await alice.send('POST', OAUTH_PATHS.authorize, body, { origin: server.base })).status).toBe(200);
  });

  it('gives at most the access that was asked for, and checks the request again', async () => {
    const server = await start();
    const alice = await signedIn(server);
    const clientId = await registered(server);
    const { challenge } = pkce();
    const request = { client_id: clientId, redirect_uri: CLAUDE, code_challenge: challenge };
    expect(code(await decide(alice, { ...request, scope: 'read', access: 'write' }))).toEqual([400, 'invalid']);
    expect(code(await decide(alice, { ...request, scope: 'read write', access: 'full' }))).toEqual([400, 'invalid']);
    expect(code(await decide(alice, { ...request }))).toEqual([400, 'invalid']);
    expect(code(await decide(alice, { ...request, access: 'admin' }))).toEqual([400, 'invalid']);
    expect(code(await decide(alice, { ...request, access: 'read', state: 5 }))).toEqual([400, 'invalid']);
    expect(code(await decide(alice, { ...request, access: 'read', redirect_uri: 'https://evil.example/cb' }))).toEqual([400, 'invalid']);
    expect(code(await decide(alice, { ...request, access: 'read', client_id: 'e'.repeat(32) }))).toEqual([400, 'invalid']);
    expect(code(await decide(alice, { ...request, access: 'read', code_challenge: 'x' }))).toEqual([400, 'invalid']);
    expect(code(await decide(alice, { ...request, access: 'read', resource: 'https://other.example/mcp' }))).toEqual([400, 'invalid']);
    expect(count(server, 'oauth_codes')).toBe(0);
    for (const [scope, access, got] of [
      ['read', 'read', 'read'],
      ['full', 'read', 'read'],
      ['read write', 'write', 'read write'],
      ['full', 'full', 'read write full'],
    ] as const) {
      const { tokens } = await connect(alice, access, { clientId, scope });
      expect(tokens.scope).toBe(got);
    }
  });
});

// ================================================================ the token endpoint

describe('exchanging a code', () => {
  it('needs the PKCE verifier; a failed attempt does not use the code up', async () => {
    const server = await start();
    const alice = await signedIn(server);
    const clientId = await registered(server);
    const { verifier, challenge } = pkce();
    const decided = await decide(alice, { client_id: clientId, redirect_uri: CLAUDE, code_challenge: challenge, access: 'read' });
    const given = new URL(decided.body.redirect).searchParams.get('code')!;
    const base = { grant_type: 'authorization_code', code: given, client_id: clientId };
    const attempt = (params: Record<string, string>): Promise<Reply> => form(server, OAUTH_PATHS.token, params);

    expect(oauthError(await attempt(base))).toEqual([400, 'invalid_request']);
    expect(oauthError(await attempt({ ...base, code_verifier: pkce().verifier }))).toEqual([400, 'invalid_grant']);
    expect(oauthError(await attempt({ ...base, code_verifier: challenge }))).toEqual([400, 'invalid_grant']); // the challenge is not the verifier
    expect(oauthError(await attempt({ ...base, code_verifier: 'short' }))).toEqual([400, 'invalid_grant']);
    expect(oauthError(await attempt({ ...base, code_verifier: verifier, redirect_uri: 'https://claude.com/api/mcp/auth_callback' }))).toEqual([400, 'invalid_grant']);
    expect(oauthError(await attempt({ ...base, code_verifier: verifier, resource: 'https://other.example/api/mcp' }))).toEqual([400, 'invalid_target']);
    const other = await registered(server);
    expect(oauthError(await attempt({ ...base, code_verifier: verifier, client_id: other }))).toEqual([400, 'invalid_grant']);
    expect(oauthError(await attempt({ ...base, code_verifier: verifier, client_id: 'd'.repeat(32) }))).toEqual([400, 'invalid_client']);
    expect(oauthError(await attempt({ grant_type: 'authorization_code', code: given, code_verifier: verifier }))).toEqual([400, 'invalid_request']);
    expect(oauthError(await attempt({ ...base, code: `${OAUTH_CODE_PREFIX}${'A'.repeat(43)}`, code_verifier: verifier }))).toEqual([400, 'invalid_grant']);
    expect(oauthError(await attempt({ ...base, code: 'nonsense', code_verifier: verifier }))).toEqual([400, 'invalid_grant']);
    expect(oauthError(await attempt({ ...base, grant_type: 'password', code_verifier: verifier }))).toEqual([400, 'unsupported_grant_type']);
    expect(oauthError(await attempt({ code: given, client_id: clientId, code_verifier: verifier }))).toEqual([400, 'invalid_request']);
    // A parameter given twice.
    const twice = await program(server).send('POST', OAUTH_PATHS.token, `${new URLSearchParams({ ...base, code_verifier: verifier })}&client_id=${other}`, FORM);
    expect(oauthError(twice)).toEqual([400, 'invalid_request']);
    expect((await program(server).send('GET', OAUTH_PATHS.token)).status).toBe(405);
    expect(count(server, 'oauth_grants')).toBe(0);

    // After all that, the right request still works (JSON is taken too).
    const exchanged = await program(server).send('POST', OAUTH_PATHS.token, { ...base, code_verifier: verifier });
    expect(exchanged.status, JSON.stringify(exchanged.body)).toBe(200);
    expect(await ping(new Client(server, { bearer: exchanged.body.access_token }))).toBe(200);
  });

  it('keeps only so many codes of one user waiting: the oldest give way', async () => {
    const server = await start();
    const alice = await signedIn(server);
    const bob = await signedIn(server, 'bob');
    const clientId = await registered(server);
    const waiting: { given: string; verifier: string }[] = [];
    const ask = async (user: Client): Promise<{ given: string; verifier: string }> => {
      const { verifier, challenge } = pkce();
      const decided = await decide(user, { client_id: clientId, redirect_uri: CLAUDE, code_challenge: challenge, access: 'read' });
      expect(decided.status).toBe(200);
      return { given: new URL(decided.body.redirect).searchParams.get('code')!, verifier };
    };
    const bobs = await ask(bob);
    for (let i = 0; i < MAX_CODES_PER_USER + 3; i++) waiting.push(await ask(alice));
    expect(count(server, 'oauth_codes')).toBe(MAX_CODES_PER_USER + 1);
    const exchange = ({ given, verifier }: { given: string; verifier: string }): Promise<Reply> =>
      form(server, OAUTH_PATHS.token, { grant_type: 'authorization_code', code: given, client_id: clientId, code_verifier: verifier });
    expect(oauthError(await exchange(waiting[0]!))).toEqual([400, 'invalid_grant']);
    expect(oauthError(await exchange(waiting[2]!))).toEqual([400, 'invalid_grant']);
    expect((await exchange(waiting[3]!)).status).toBe(200);
    expect((await exchange(waiting.at(-1)!)).status).toBe(200);
    // Someone else's are not counted with them.
    expect((await exchange(bobs)).status).toBe(200);
  });

  it('works once: a second use ends the connection the first one made', async () => {
    const server = await start();
    const alice = await signedIn(server);
    const { clientId, verifier, code: given, tokens, agent } = await connect(alice);
    expect(await ping(agent)).toBe(200);
    const again = await form(server, OAUTH_PATHS.token, { grant_type: 'authorization_code', code: given, client_id: clientId, code_verifier: verifier });
    expect(oauthError(again)).toEqual([400, 'invalid_grant']);
    expect(again.body.error_description).toMatch(/already used/);
    expect(await ping(agent)).toBe(401);
    expect(oauthError(await refreshed(server, clientId, tokens.refresh_token))).toEqual([400, 'invalid_grant']);
    expect((await alice.get('/api/oauth/grants')).body.grants).toEqual([]);
  });

  it('expires after five minutes, and with the account', async () => {
    const { server, clock } = await clocked();
    const admin = await signedIn(server, 'admin');
    const alice = await signedIn(server, 'alice');
    const clientId = await registered(server);
    const fresh = async (): Promise<{ given: string; verifier: string }> => {
      const { verifier, challenge } = pkce();
      const decided = await decide(alice, { client_id: clientId, redirect_uri: CLAUDE, code_challenge: challenge, access: 'read' });
      expect(decided.status, JSON.stringify(decided.body)).toBe(200);
      return { given: new URL(decided.body.redirect).searchParams.get('code')!, verifier };
    };
    const exchange = ({ given, verifier }: { given: string; verifier: string }): Promise<Reply> =>
      form(server, OAUTH_PATHS.token, { grant_type: 'authorization_code', code: given, client_id: clientId, code_verifier: verifier });

    const late = await fresh();
    clock.now += OAUTH_CODE_TTL_S * 1000;
    const reply = await exchange(late);
    expect(oauthError(reply)).toEqual([400, 'invalid_grant']);
    expect(reply.body.error_description).toMatch(/expired/);
    const inTime = await fresh();
    clock.now += OAUTH_CODE_TTL_S * 1000 - 1;
    expect((await exchange(inTime)).status).toBe(200);

    // A code waiting when the password changes, or when the account is banned, is worth nothing.
    const waiting = await fresh();
    expect((await alice.send('POST', '/api/password', { currentPassword: PASSWORD, newPassword: 'another long password' })).status).toBe(204);
    expect(oauthError(await exchange(waiting))).toEqual([400, 'invalid_grant']);
    const doomed = await fresh();
    expect((await admin.send('POST', `/api/admin/users/${alice.userId()}/ban`, { reason: 'test' })).status).toBe(200);
    expect(oauthError(await exchange(doomed))).toEqual([400, 'invalid_grant']);
  });
});

// ================================================================ access tokens

describe('an OAuth access token', () => {
  it('opens POST /api/mcp and nothing else', async () => {
    const server = await start();
    const alice = await signedIn(server);
    const boardId = await alice.board('Mine');
    const { agent, tokens } = await connect(alice, 'full');
    expect(await ping(agent)).toBe(200);
    // Routes a token made by hand may use.
    expect(code(await agent.get('/api/boards'))).toEqual([401, 'unauthenticated']);
    expect(code(await agent.get(`/api/boards/${boardId}`))).toEqual([401, 'unauthenticated']);
    expect(code(await agent.send('PATCH', `/api/boards/${boardId}`, { name: 'Renamed' }))).toEqual([401, 'unauthenticated']);
    expect(code(await agent.get('/api/session'))).toEqual([200, undefined]);
    expect((await agent.get('/api/session')).body.user).toBeNull();
    expect((await agent.get(`/api/boards/${boardId}/live?peer=${'a'.repeat(32)}`)).status).toBe(401);
    // Session-only routes.
    expect((await agent.get('/api/tokens')).status).toBeGreaterThanOrEqual(401);
    expect((await agent.get('/api/oauth/grants')).status).toBe(403);
    expect((await alice.get('/api/boards')).body.boards[0].name).toBe('Mine');

    // The other two secrets of the flow are not access tokens, and an access token is not one made by hand.
    const raw = tokens.access_token.slice(OAUTH_ACCESS_PREFIX.length);
    for (const bearer of [tokens.refresh_token, `${OAUTH_REFRESH_PREFIX}${raw}`, `${OAUTH_CODE_PREFIX}${raw}`, `${TOKEN_PREFIX}${raw}`, raw, `${OAUTH_ACCESS_PREFIX}${'A'.repeat(43)}`]) {
      const reply = await mcp(new Client(server, { bearer }), 'ping');
      expect(reply.status, bearer.slice(0, 6)).toBe(401);
      expect(reply.headers.get('www-authenticate')).toBe(
        `Bearer realm="QuickWB", error="invalid_token", error_description="The access token is not valid any more.", resource_metadata="${server.base}${PRM}"`,
      );
    }
    // Not in the address either.
    expect((await program(server).send('POST', `/api/mcp?access_token=${tokens.access_token}`, { jsonrpc: '2.0', id: 1, method: 'ping' })).status).toBe(401);
  });

  it('can do what the user chose: read, read and write, or everything', async () => {
    const server = await start();
    const alice = await signedIn(server);
    const boardId = await alice.board('Doomed');
    const clientId = await registered(server);
    const reader = (await connect(alice, 'read', { clientId })).agent;
    const writer = (await connect(alice, 'write', { clientId })).agent;
    const full = (await connect(alice, 'full', { clientId })).agent;

    expect((await tool(reader, 'get_board', { board_id: boardId })).isError).toBe(false);
    const refused = await tool(reader, 'create_board', { name: 'No' });
    expect(refused.isError).toBe(true);
    expect(refused.content[0].text).toMatch(/allowed to read only.*connect it to QuickWB again/);
    expect((await tool(writer, 'rename_board', { board_id: boardId, name: 'Still doomed' })).isError).toBe(false);
    const noDelete = await tool(writer, 'delete_board', { board_id: boardId, confirm_name: 'Still doomed' });
    expect(noDelete.isError).toBe(true);
    expect(noDelete.content[0].text).toMatch(/Full access/);
    expect((await tool(full, 'delete_board', { board_id: boardId, confirm_name: 'Still doomed' })).structuredContent).toEqual({ deleted: boardId, name: 'Still doomed' });
    expect((await alice.get('/api/boards')).body.boards).toEqual([]);

    // A connection that can write makes the user's boards live-edited, as a write token does.
    const bob = await signedIn(server, 'bob');
    expect(server.ctx.db.hasWriteToken(bob.userId())).toBe(false);
    await connect(bob, 'read');
    expect(server.ctx.db.hasWriteToken(bob.userId())).toBe(false);
    await connect(bob, 'write');
    expect(server.ctx.db.hasWriteToken(bob.userId())).toBe(true);
  });

  it('lasts an hour; the refresh token gets a new pair and is replaced each time', async () => {
    const { server, clock } = await clocked();
    const alice = await signedIn(server);
    const { clientId, tokens, agent } = await connect(alice);
    clock.now += OAUTH_ACCESS_TTL_S * 1000 - 1;
    expect(await ping(agent)).toBe(200);
    clock.now += 1;
    const expired = await mcp(agent, 'ping');
    expect(expired.status).toBe(401);
    expect(expired.headers.get('www-authenticate')).toContain('error="invalid_token"');
    expect(expired.headers.get('www-authenticate')).toContain(`resource_metadata="${server.base}${PRM}"`);

    const second = await refreshed(server, clientId, tokens.refresh_token, { resource: `${server.base}/api/mcp` });
    expect(second.status, JSON.stringify(second.body)).toBe(200);
    expect(second.headers.get('cache-control')).toBe('no-store');
    expect(second.body).toEqual({
      access_token: expect.stringMatching(new RegExp(`^${OAUTH_ACCESS_PREFIX}`)),
      token_type: 'Bearer',
      expires_in: OAUTH_ACCESS_TTL_S,
      refresh_token: expect.stringMatching(new RegExp(`^${OAUTH_REFRESH_PREFIX}`)),
      scope: 'read write',
    });
    expect(second.body.access_token).not.toBe(tokens.access_token);
    expect(second.body.refresh_token).not.toBe(tokens.refresh_token);
    const agent2 = new Client(server, { bearer: second.body.access_token });
    expect(await ping(agent2)).toBe(200);
    expect(await ping(agent)).toBe(401);
    // Still alice, still with her key: it reads what she wrote.
    await alice.board('Later');
    expect((await tool(agent2, 'list_boards')).structuredContent.boards.map((b: any) => b.name)).toEqual(['Later']);

    // A reply that got lost: the replaced token works again for a moment.
    clock.now += REFRESH_GRACE_MS;
    const retried = await refreshed(server, clientId, tokens.refresh_token);
    expect(retried.status).toBe(200);
    expect(await ping(new Client(server, { bearer: retried.body.access_token }))).toBe(200);

    // Later it means the token was copied: the whole connection ends, the newest tokens too.
    clock.now += 1;
    const reused = await refreshed(server, clientId, tokens.refresh_token);
    expect(oauthError(reused)).toEqual([400, 'invalid_grant']);
    expect(reused.body.error_description).toMatch(/already used/);
    expect(await ping(agent2)).toBe(401);
    expect(await ping(new Client(server, { bearer: retried.body.access_token }))).toBe(401);
    expect(oauthError(await refreshed(server, clientId, second.body.refresh_token))).toEqual([400, 'invalid_grant']);
    expect(oauthError(await refreshed(server, clientId, retried.body.refresh_token))).toEqual([400, 'invalid_grant']);
    expect(count(server, 'oauth_grants')).toBe(0);
    expect(count(server, 'oauth_tokens')).toBe(0);
  });

  it('refreshes only for its own client, never wider, and for 90 days after its last use', async () => {
    const { server, clock } = await clocked();
    const alice = await signedIn(server);
    const { clientId, tokens } = await connect(alice, 'write');
    const other = await registered(server);
    expect(oauthError(await refreshed(server, other, tokens.refresh_token))).toEqual([400, 'invalid_grant']);
    expect(oauthError(await refreshed(server, 'c'.repeat(32), tokens.refresh_token))).toEqual([400, 'invalid_client']);
    expect(oauthError(await refreshed(server, clientId, tokens.access_token))).toEqual([400, 'invalid_grant']);
    expect(oauthError(await refreshed(server, clientId, `${OAUTH_REFRESH_PREFIX}${'A'.repeat(43)}`))).toEqual([400, 'invalid_grant']);
    expect(oauthError(await refreshed(server, clientId, tokens.refresh_token, { scope: 'read write full' }))).toEqual([400, 'invalid_scope']);
    expect(oauthError(await refreshed(server, clientId, tokens.refresh_token, { resource: 'https://other.example/' }))).toEqual([400, 'invalid_target']);
    expect(oauthError(await form(server, OAUTH_PATHS.token, { grant_type: 'refresh_token', client_id: clientId }))).toEqual([400, 'invalid_grant']);
    // None of those used it up; asking for the same or less is fine, and what was allowed stays.
    let current = await refreshed(server, clientId, tokens.refresh_token, { scope: 'read' });
    expect(current.status, JSON.stringify(current.body)).toBe(200);
    expect(current.body.scope).toBe('read write');

    // Each use starts the 90 days again.
    for (let i = 0; i < 3; i++) {
      clock.now += OAUTH_REFRESH_TTL_S * 1000 - 1;
      current = await refreshed(server, clientId, current.body.refresh_token);
      expect(current.status, `round ${i}`).toBe(200);
    }
    expect((await alice.get('/api/oauth/grants')).body.grants).toHaveLength(1);
    clock.now += OAUTH_REFRESH_TTL_S * 1000;
    const tooLate = await refreshed(server, clientId, current.body.refresh_token);
    expect(oauthError(tooLate)).toEqual([400, 'invalid_grant']);
    expect(tooLate.body.error_description).toMatch(/expired/);
    // What is left of it goes with the hourly clean-up (run at start-up too).
    server.restart();
    expect(count(server, 'oauth_tokens')).toBe(0);
    expect(count(server, 'oauth_grants')).toBe(0);
    expect(count(server, 'oauth_codes')).toBe(0);
    expect((await alice.get('/api/oauth/grants')).body.grants).toEqual([]);
  });

  it('is revoked with its whole connection at the revocation endpoint, by either token', async () => {
    const server = await start();
    const alice = await signedIn(server);
    const clientId = await registered(server);
    const first = await connect(alice, 'write', { clientId });
    const second = await connect(alice, 'write', { clientId });
    const third = await connect(alice, 'write');
    const revoke = (params: Record<string, string>): Promise<Reply> => form(server, OAUTH_PATHS.revoke, params);

    // Unknown tokens, and another client's, change nothing; the answer is the same.
    for (const params of [{ token: 'nonsense' }, {}, { token: `${OAUTH_ACCESS_PREFIX}${'A'.repeat(43)}` }, { token: third.tokens.refresh_token, client_id: clientId }] as Record<string, string>[]) {
      const reply = await revoke(params);
      expect(reply.status).toBe(200);
      expect(reply.body).toEqual({});
    }
    expect(await ping(third.agent)).toBe(200);

    expect((await revoke({ token: first.tokens.access_token, token_type_hint: 'access_token', client_id: clientId })).status).toBe(200);
    expect(await ping(first.agent)).toBe(401);
    expect(oauthError(await refreshed(server, clientId, first.tokens.refresh_token))).toEqual([400, 'invalid_grant']);
    expect(await ping(second.agent)).toBe(200);

    expect((await revoke({ token: second.tokens.refresh_token })).status).toBe(200);
    expect(await ping(second.agent)).toBe(401);
    expect(await ping(third.agent)).toBe(200);
    expect((await alice.get('/api/oauth/grants')).body.grants).toHaveLength(1);
  });
});

// ================================================================ connections

describe("a user's connections", () => {
  it('are listed for the account page and end when removed', async () => {
    const { server, clock } = await clocked();
    const alice = await signedIn(server, 'alice');
    const bob = await signedIn(server, 'bob');
    expect((await alice.get('/api/oauth/grants')).body).toEqual({ grants: [] });
    const made = clock.now;
    const claude = await connect(alice, 'write');
    clock.now += 1000;
    const local = await connect(alice, 'read', { clientId: await registered(server, ['http://127.0.0.1:9000/cb'], 'CLI'), redirectUri: 'http://127.0.0.1:4321/cb' });
    const bobs = await connect(bob, 'full');

    const listed = (await alice.get('/api/oauth/grants')).body.grants;
    expect(listed).toEqual([
      { id: expect.stringMatching(ID_PATTERN), clientName: 'Claude', sentTo: 'claude.ai', scope: 'write', createdAt: made, lastUsed: 0 },
      { id: expect.stringMatching(ID_PATTERN), clientName: 'CLI', sentTo: 'this computer', scope: 'read', createdAt: made + 1000, lastUsed: 0 },
    ]);
    clock.now += 5 * 60_000;
    expect(await ping(claude.agent)).toBe(200);
    expect((await alice.get('/api/oauth/grants')).body.grants.map((g: any) => g.lastUsed)).toEqual([clock.now, 0]);

    // Only with a session, and only one's own.
    expect(code(await new Client(server).get('/api/oauth/grants'))).toEqual([401, 'unauthenticated']);
    expect(code(await tokenClient(alice, 'full').client.get('/api/oauth/grants'))).toEqual([403, 'token_not_allowed']);
    const bobsId = (await bob.get('/api/oauth/grants')).body.grants[0].id;
    expect(code(await alice.send('DELETE', `/api/oauth/grants/${bobsId}`))).toEqual([404, 'not_found']);
    expect(code(await alice.send('DELETE', '/api/oauth/grants/nonsense'))).toEqual([404, 'not_found']);
    const noHeader = new Client(server, { csrf: false });
    noHeader.cookie = alice.cookie;
    expect((await noHeader.send('DELETE', `/api/oauth/grants/${listed[0].id}`)).status).toBe(403);
    expect(await ping(bobs.agent)).toBe(200);

    expect((await alice.send('DELETE', `/api/oauth/grants/${listed[0].id}`)).status).toBe(204);
    expect(await ping(claude.agent)).toBe(401);
    expect(oauthError(await refreshed(server, claude.clientId, claude.tokens.refresh_token))).toEqual([400, 'invalid_grant']);
    expect(await ping(local.agent)).toBe(200);
    expect((await alice.get('/api/oauth/grants')).body.grants.map((g: any) => g.clientName)).toEqual(['CLI']);
    expect(code(await alice.send('DELETE', `/api/oauth/grants/${listed[0].id}`))).toEqual([404, 'not_found']);
  });

  it('end with a password change, a ban and the account, like access tokens', async () => {
    const server = await start();
    const admin = await signedIn(server, 'admin');
    const alice = await signedIn(server, 'alice');
    const a = await connect(alice);
    expect(await ping(a.agent)).toBe(200);
    expect((await alice.send('POST', '/api/password', { currentPassword: PASSWORD, newPassword: 'another long password' })).status).toBe(204);
    expect(await ping(a.agent)).toBe(401);
    expect(oauthError(await refreshed(server, a.clientId, a.tokens.refresh_token))).toEqual([400, 'invalid_grant']);
    expect((await alice.get('/api/oauth/grants')).body.grants).toEqual([]);

    const bob = await signedIn(server, 'bob');
    const b = await connect(bob);
    expect(await ping(b.agent)).toBe(200);
    expect((await admin.send('POST', `/api/admin/users/${bob.userId()}/ban`, { reason: 'test' })).status).toBe(200);
    expect(await ping(b.agent)).toBe(401);
    expect(oauthError(await refreshed(server, b.clientId, b.tokens.refresh_token))).toEqual([400, 'invalid_grant']);

    const carol = await signedIn(server, 'carol');
    const c = await connect(carol);
    expect((await carol.send('DELETE', '/api/account', { password: PASSWORD })).status).toBe(204);
    expect(await ping(c.agent)).toBe(401);
    expect(count(server, 'oauth_grants')).toBe(0);
    expect(count(server, 'oauth_tokens')).toBe(0);
    // The clients themselves are nobody's, and stay until they have gone unused.
    expect(count(server, 'oauth_clients')).toBe(3);
  });

  it('are at most twenty per user: the one unused longest makes room', async () => {
    const { server, clock } = await clocked();
    const alice = await signedIn(server);
    const clientId = await registered(server);
    const connections: Connection[] = [];
    for (let i = 0; i < MAX_GRANTS_PER_USER; i++) {
      clock.now += 1000;
      connections.push(await connect(alice, 'read', { clientId }));
    }
    // The oldest is used again, so the second oldest is now the one unused longest.
    clock.now += 120_000;
    expect(await ping(connections[0]!.agent)).toBe(200);
    clock.now += 1000;
    const extra = await connect(alice, 'read', { clientId });
    expect(count(server, 'oauth_grants')).toBe(MAX_GRANTS_PER_USER);
    expect(await ping(connections[0]!.agent)).toBe(200);
    expect(await ping(connections[1]!.agent)).toBe(401);
    expect(await ping(connections[2]!.agent)).toBe(200);
    expect(await ping(extra.agent)).toBe(200);
  });
});

// ================================================================ beside the old tokens

describe('access tokens made by hand', () => {
  it('work exactly as before, beside OAuth and untouched by it', async () => {
    const server = await start();
    const alice = await signedIn(server);
    const boardId = await alice.board('Mine');
    const made = await alice.send('POST', '/api/tokens', { name: 'Claude Code', scope: 'write' });
    expect(made.status).toBe(201);
    expect(made.body.secret).toMatch(new RegExp(`^${TOKEN_PREFIX}[A-Za-z0-9_-]{43}$`));
    const byHand = new Client(server, { bearer: made.body.secret });

    // The header alone opens the MCP endpoint: no discovery, no registration, no page.
    expect(await ping(byHand)).toBe(200);
    expect((await tool(byHand, 'list_boards')).structuredContent.boards.map((b: any) => b.name)).toEqual(['Mine']);
    expect((await tool(byHand, 'create_board', { name: 'By hand' })).isError).toBe(false);
    const refused = await tool(byHand, 'delete_board', { board_id: boardId, confirm_name: 'Mine' });
    expect(refused.content[0].text).toMatch(/This access token cannot delete or share boards/);
    const reader = tokenClient(alice, 'read').client;
    expect((await tool(reader, 'create_board', { name: 'No' })).content[0].text).toMatch(/This access token can only read/);
    // ... and the routes outside it that such a token always could use.
    expect((await byHand.get('/api/boards')).body.boards.map((b: any) => b.name).sort()).toEqual(['By hand', 'Mine']);
    expect((await byHand.get(`/api/boards/${boardId}`)).status).toBe(200);

    // It is not an OAuth token: the token endpoint does not know it, and revoking there does nothing to it.
    const clientId = await registered(server);
    expect(oauthError(await refreshed(server, clientId, made.body.secret))).toEqual([400, 'invalid_grant']);
    expect((await form(server, OAUTH_PATHS.revoke, { token: made.body.secret })).status).toBe(200);
    expect(await ping(byHand)).toBe(200);

    // Connections come and go without touching it, and the other way round.
    const oauth = await connect(alice, 'write', { clientId });
    const grantId = (await alice.get('/api/oauth/grants')).body.grants[0].id;
    expect((await alice.get('/api/tokens')).body.tokens.map((t: any) => t.name)).toEqual(['Claude Code', 'test token']);
    expect((await alice.send('DELETE', `/api/oauth/grants/${grantId}`)).status).toBe(204);
    expect(await ping(oauth.agent)).toBe(401);
    expect(await ping(byHand)).toBe(200);
    const again = await connect(alice, 'write', { clientId });
    expect((await alice.send('DELETE', `/api/tokens/${made.body.token.id}`)).status).toBe(204);
    expect(await ping(byHand)).toBe(401);
    expect(await ping(again.agent)).toBe(200);

    // A token that is not valid gets the same refusal as ever, now with the pointer for OAuth clients after it.
    const dead = await mcp(byHand, 'ping');
    expect(dead.headers.get('www-authenticate')).toMatch(/^Bearer realm="QuickWB", error="invalid_token", error_description="[^"]+", resource_metadata="/);
    expect(dead.body.error.code).toBe(-32600);
  });
});

// ================================================================ the database

describe('schema v3', () => {
  it('adds the OAuth tables to a v2 database and leaves the rest as it was', async () => {
    const server = await start();
    const alice = await signedIn(server);
    const boardId = await alice.board('Kept');
    const { agent: byHand } = { agent: tokenClient(alice, 'write').client };
    await connect(alice);

    // Back to what a v2 server left behind.
    server.api.close();
    const file = join(server.dir, DB_FILE);
    const db = new sqlite.DatabaseSync(file);
    for (const table of ['oauth_tokens', 'oauth_codes', 'oauth_grants', 'oauth_clients']) db.exec(`DROP TABLE ${table}`);
    db.exec('ALTER TABLE board_links DROP COLUMN opened_at');
    db.exec('PRAGMA user_version = 2');
    // (board_links gets a column with v4: tests/server-sharing.test.ts.)
    const before = db.prepare("SELECT name, sql FROM sqlite_master WHERE tbl_name NOT LIKE 'oauth_%' AND name <> 'board_links' ORDER BY name").all();
    const rows = (table: string): unknown => db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get();
    const counts = ['users', 'boards', 'sessions', 'api_tokens'].map(rows);
    db.close();

    server.restart();
    const after = new sqlite.DatabaseSync(file);
    expect((after.prepare('PRAGMA user_version').get() as { user_version: number }).user_version).toBe(SCHEMA_VERSION);
    expect(SCHEMA_VERSION).toBe(4);
    expect(after.prepare("SELECT name, sql FROM sqlite_master WHERE tbl_name NOT LIKE 'oauth_%' AND name <> 'board_links' ORDER BY name").all()).toEqual(before);
    expect(['users', 'boards', 'sessions', 'api_tokens'].map((table) => after.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get())).toEqual(counts);
    expect((after.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'oauth_%' ORDER BY name").all() as { name: string }[]).map((t) => t.name)).toEqual([
      'oauth_clients',
      'oauth_codes',
      'oauth_grants',
      'oauth_tokens',
    ]);
    expect(after.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    after.close();
    expect(server.logs.filter((line) => /fail|error/i.test(line))).toEqual([]);

    // The session, the board and the token made by hand are as they were; OAuth works from here.
    expect((await alice.get(`/api/boards/${boardId}`)).body.meta.name).toBe('Kept');
    expect(await ping(byHand)).toBe(200);
    expect((await alice.get('/api/oauth/grants')).body.grants).toEqual([]);
    const { agent } = await connect(alice);
    expect((await tool(agent, 'list_boards')).structuredContent.boards.map((b: any) => b.name)).toEqual(['Kept']);
    // Opening it again changes nothing.
    server.restart();
    expect(await ping(agent)).toBe(200);
  });
});
