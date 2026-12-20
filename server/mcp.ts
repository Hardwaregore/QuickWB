/**
 * The MCP endpoint: POST /api/mcp (contract: protocol-mcp.ts), the Model
 * Context Protocol over Streamable HTTP, answered statelessly with one JSON
 * reply per POST. The tools themselves are in mcp-tools.ts.
 *
 * PROTOCOL REVISIONS. This is a "dual-era" server (MCP 2026-07-28,
 * basic/versioning "Backward Compatibility"):
 *  - MODERN, 2026-07-28 (the current revision): no handshake; every request
 *    carries `_meta["io.modelcontextprotocol/protocolVersion"]` and
 *    `.../clientCapabilities`, and the HTTP headers MCP-Protocol-Version,
 *    Mcp-Method and (tools/call) Mcp-Name, which must match the body
 *    (400 + HeaderMismatch -32020 otherwise). An unknown version is
 *    400 + UnsupportedProtocolVersion -32022 listing the supported ones; a
 *    missing required _meta field 400 + -32602; an unknown method
 *    404 + -32601. Methods: server/discover, tools/list, tools/call. Results
 *    carry resultType "complete" and _meta serverInfo; discover and
 *    tools/list carry ttlMs and cacheScope.
 *  - LEGACY, 2025-11-25 / 2025-06-18 / 2025-03-26 (and 2024-11-05 in
 *    version negotiation): `initialize` negotiates the version (the client's
 *    if supported, else 2025-11-25); later requests name it in
 *    MCP-Protocol-Version (absent = 2025-03-26, as the spec allows; any other
 *    unsupported value is 400). No session is made (no Mcp-Session-Id), so
 *    nothing depends on an earlier request. Methods: initialize, ping,
 *    tools/list, tools/call. JSON-RPC batches are accepted only where the
 *    revision has them (2025-03-26 and 2024-11-05; refused from 2025-06-18).
 *    structuredContent, outputSchema and tool titles are sent from 2025-06-18
 *    on, tool annotations from 2025-03-26 on.
 *  - Notifications (and responses) are 202 with no body. GET and DELETE are
 *    405: there is no server-initiated stream and no session to end.
 *
 * TRANSPORT RULES. An Origin header that does not name this host is 403 (DNS
 * rebinding); a request without one (any non-browser client) is fine. A
 * request needs `Authorization: Bearer <token>` (cookies are never believed
 * here): an access token the user made (`qwb_...`, tokens.ts), or an OAuth
 * access token (`qwbat_...`, oauth.ts) of a program the user connected. Without
 * a valid one the answer is 401 with `WWW-Authenticate: Bearer` naming the
 * protected resource metadata (`resource_metadata`), from which an OAuth
 * client finds the authorization server (protocol-oauth.ts). Requests are
 * rate limited per user, bodies are bounded and admitted through the upload
 * budget. Transport refusals carry a JSON-RPC error without an id. Tool
 * failures are isError results, never protocol errors.
 *
 * api.ts exempts this path from the cross-site check (a Bearer token cannot be
 * added by another site without a preflight). A 'read' token reaches this
 * route too: the changing tools check the scope themselves.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Ctx, Methods, RouteRequest, UserPrincipal } from './context.ts';
import { clientAddress, header, HttpError, readBody, requestOrigin } from './http.ts';
import { SERVER_INSTRUCTIONS, ToolError, TOOLS, type ToolDefinition } from './mcp-tools.ts';
import { resourceMetadataUrl } from './oauth.ts';
import { MCP_PROTOCOL_VERSIONS } from './protocol-mcp.ts';
import { bearerSecret, findUser, stillValid } from './sessions.ts';

export const MODERN_VERSIONS: readonly string[] = ['2026-07-28'];
export const LEGACY_VERSIONS: readonly string[] = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
/** Assumed for a legacy request without MCP-Protocol-Version (streamable-http "Protocol Version Header"). */
const UNNAMED_VERSION = '2025-03-26';
/** Revisions that allow JSON-RPC batches. */
const BATCH_VERSIONS = new Set(['2025-03-26', '2024-11-05']);

const SERVER_INFO = { name: 'quickwb', version: '3.0.0' };
const SERVER_TITLE = 'QuickWB';
/** The app's mark, served with the build (public/): what a client shows beside the server's name. */
const SERVER_ICONS: readonly (readonly [string, string, string])[] = [
  ['icon.svg', 'image/svg+xml', 'any'],
  ['icon-48.png', 'image/png', '48x48'],
  ['icon-192.png', 'image/png', '192x192'],
  ['icon-512.png', 'image/png', '512x512'],
];

/** SERVER_INFO with its title, and, when this server's address is known, its website and icons (MCP 2025-11-25). */
function fullServerInfo(s: Session): Json {
  const origin = s.ctx.publicOrigin ?? requestOrigin(s.req);
  if (origin === '') return { ...SERVER_INFO, title: SERVER_TITLE };
  return {
    ...SERVER_INFO,
    title: SERVER_TITLE,
    websiteUrl: `${origin}/`,
    icons: SERVER_ICONS.map(([file, mimeType, size]) => ({ src: `${origin}/${file}`, mimeType, sizes: [size] })),
  };
}
const META_VERSION = 'io.modelcontextprotocol/protocolVersion';
const META_CAPABILITIES = 'io.modelcontextprotocol/clientCapabilities';
const META_SERVER = 'io.modelcontextprotocol/serverInfo';
/** How long a client may keep the tool list and the discovery answer. */
const CACHE_TTL_MS = 60 * 60 * 1000;

/** Largest request body: an add_image call with a picture of mcp-tools-draw.ts IMAGE_MAX_BYTES in base64 fits. */
export const MCP_MAX_BODY = 16 * 1024 * 1024;
/** Requests per user per minute. */
export const MCP_RATE = { max: 300, windowMs: 60_000 } as const;
const BATCH_MAX = 50;

// JSON-RPC and MCP error codes.
const PARSE_ERROR = -32700;
const INVALID_REQUEST = -32600;
const METHOD_NOT_FOUND = -32601;
const INVALID_PARAMS = -32602;
const INTERNAL_ERROR = -32603;
const HEADER_MISMATCH = -32020;
const UNSUPPORTED_VERSION = -32022;

if (MCP_PROTOCOL_VERSIONS.join() !== [...MODERN_VERSIONS, ...LEGACY_VERSIONS].join()) {
  throw new Error('protocol-mcp.ts MCP_PROTOCOL_VERSIONS and mcp.ts disagree.');
}

type Id = string | number;
type Json = Record<string, unknown>;

interface Reply {
  readonly status: number;
  /** null = 202 Accepted without a body (notifications, responses). */
  readonly body: Json | Json[] | null;
}

const isRecord = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);

function rpcError(id: Id | undefined, code: number, message: string, data?: unknown): Json {
  return { jsonrpc: '2.0', ...(id === undefined ? {} : { id }), error: { code, message, ...(data === undefined ? {} : { data }) } };
}

function send(res: ServerResponse, status: number, body: Json | Json[] | null, headers: Record<string, string> = {}): void {
  if (res.headersSent || res.destroyed) return;
  const common = { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', ...headers };
  if (body === null) {
    res.writeHead(status, common);
    res.end();
    return;
  }
  const bytes = Buffer.from(JSON.stringify(body), 'utf8');
  res.writeHead(status, { ...common, 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': bytes.length });
  res.end(bytes);
}

/** Lets an unread body flow away. */
function drain(req: IncomingMessage): void {
  if (!req.complete && !req.destroyed) req.resume();
}

/** The methods of a path this module answers, or null (api.ts then asks the next module). */
export function routes(ctx: Ctx, r: RouteRequest): Methods | null {
  if (r.path !== 'mcp') return null;
  const notAllowed = (): void => {
    drain(r.req);
    send(r.res, 405, rpcError(undefined, INVALID_REQUEST, 'This endpoint takes POST only (no event stream, no sessions).'), { Allow: 'POST' });
  };
  return { POST: () => post(ctx, r), GET: notAllowed, DELETE: notAllowed };
}

/** Streamable HTTP "Security": an Origin, when sent, must name this host. */
function originAllowed(req: IncomingMessage): boolean {
  const origin = header(req, 'origin');
  if (origin === undefined) return true;
  let from: URL;
  try {
    from = new URL(origin);
  } catch {
    return false; // "null" and anything unreadable
  }
  const hosts = [header(req, 'host'), header(req, ':authority'), header(req, 'x-forwarded-host')?.split(',')[0]?.trim()];
  return hosts.some((host) => {
    if (!host) return false;
    try {
      return new URL(`${from.protocol}//${host}`).host === from.host;
    } catch {
      return false;
    }
  });
}

/**
 * 401, with the challenge an OAuth client starts from (RFC 9728 section 5.1).
 * No `scope`: the client then asks for every scope the metadata lists, and the
 * user chooses on the consent page.
 */
function unauthorized(ctx: Ctx, r: RouteRequest, tokenGiven: boolean): void {
  drain(r.req);
  const metadata = resourceMetadataUrl(ctx, r.req);
  const challenge = [
    'realm="QuickWB"',
    ...(tokenGiven ? ['error="invalid_token"', 'error_description="The access token is not valid any more."'] : []),
    ...(metadata === null ? [] : [`resource_metadata="${metadata}"`]),
  ];
  send(
    r.res,
    401,
    rpcError(undefined, INVALID_REQUEST, tokenGiven ? 'The access token is not valid any more.' : 'An access token is required: send Authorization: Bearer <token>.'),
    { 'WWW-Authenticate': `Bearer ${challenge.join(', ')}` },
  );
}

async function post(ctx: Ctx, r: RouteRequest): Promise<void> {
  const { req, res } = r;
  if (!originAllowed(req)) {
    drain(req);
    send(res, 403, rpcError(undefined, INVALID_REQUEST, 'Cross-origin request refused.'));
    return;
  }
  const secret = bearerSecret(req);
  const given = secret !== null;
  // An access token the user made, else an OAuth access token (which only this endpoint opens).
  const user = given ? (findUser(ctx, r) ?? ctx.sessions.openGrant(secret)) : null;
  if (!user || user.via !== 'token') return unauthorized(ctx, r, given);
  // What the undo log and the live room know this caller by: the token, or the OAuth connection (its access tokens come and go).
  const tokenId =
    user.grantId ?? (ctx.db.prepare('SELECT id FROM api_tokens WHERE token_hash = ?').get(user.tokenHash) as { id: string } | undefined)?.id;
  if (tokenId === undefined) return unauthorized(ctx, r, true);
  const wait = ctx.limiter.take(`mcp:${user.userId}`, MCP_RATE.max, MCP_RATE.windowMs);
  if (wait > 0) {
    drain(req);
    send(res, 429, rpcError(undefined, INVALID_REQUEST, 'Too many requests. Try again in a moment.'), { 'Retry-After': String(Math.ceil(wait / 1000)) });
    return;
  }

  const declared = Number(header(req, 'content-length') ?? Number.NaN);
  if (Number.isFinite(declared) && declared > MCP_MAX_BODY) {
    drain(req);
    send(res, 413, rpcError(undefined, INVALID_REQUEST, 'The request is too large.'), { Connection: 'close' });
    return;
  }
  const want = Number.isFinite(declared) && declared >= 0 ? declared : MCP_MAX_BODY;
  const gone = new AbortController();
  const onClose = (): void => {
    if (!res.writableFinished) gone.abort();
  };
  res.on('close', onClose);
  let release: (() => void) | null = null;
  try {
    release = await (want < ctx.smallBodyBytes ? ctx.smallUploads : ctx.uploads).acquire(user.userId, want, gone.signal);
    let body: Buffer;
    try {
      body = await readBody(req, MCP_MAX_BODY, ctx.bodyPace);
    } catch (err) {
      if (!(err instanceof HttpError)) throw err;
      send(res, err.status, rpcError(undefined, INVALID_REQUEST, err.message), err.status === 408 ? { Connection: 'close' } : {});
      return;
    }
    try {
      stillValid(ctx, user);
    } catch {
      return unauthorized(ctx, r, true);
    }
    let message: unknown;
    try {
      message = JSON.parse(body.toString('utf8'));
    } catch {
      send(res, 400, rpcError(undefined, PARSE_ERROR, 'Parse error: the body is not JSON.'));
      return;
    }
    const session: Session = { ctx, req, user, tokenId, signal: gone.signal };
    const reply = Array.isArray(message) ? await batch(session, message) : await single(session, message, null);
    send(res, reply.body === null ? 202 : reply.status, reply.body);
  } catch (err) {
    if (gone.signal.aborted) return;
    ctx.log(`[quickwb] POST /api/mcp failed: ${describeError(err)}`);
    send(res, 500, rpcError(undefined, INTERNAL_ERROR, 'Something went wrong on the server.'));
  } finally {
    res.off('close', onClose);
    release?.();
  }
}

/** One request's context (not a protocol session: nothing outlives the POST). */
interface Session {
  readonly ctx: Ctx;
  readonly req: IncomingMessage;
  readonly user: UserPrincipal;
  readonly tokenId: string;
  readonly signal: AbortSignal;
}

async function batch(s: Session, messages: unknown[]): Promise<Reply> {
  const named = header(s.req, 'mcp-protocol-version');
  if (named !== undefined && !BATCH_VERSIONS.has(named)) {
    return { status: 400, body: rpcError(undefined, INVALID_REQUEST, `Protocol version ${named.slice(0, 40)} does not allow JSON-RPC batches: send one message per POST.`) };
  }
  if (messages.length === 0) return { status: 400, body: rpcError(undefined, INVALID_REQUEST, 'An empty batch is not a valid request.') };
  if (messages.length > BATCH_MAX) return { status: 400, body: rpcError(undefined, INVALID_REQUEST, `At most ${BATCH_MAX} messages per batch.`) };
  const out: Json[] = [];
  for (const message of messages) {
    const reply = await single(s, message, named ?? UNNAMED_VERSION);
    if (reply.body !== null && !Array.isArray(reply.body)) out.push(reply.body);
  }
  return out.length === 0 ? { status: 202, body: null } : { status: 200, body: out };
}

/**
 * One JSON-RPC message. `batchVersion` is set inside a batch (legacy only;
 * the batch's version, and no initialize).
 */
async function single(s: Session, message: unknown, batchVersion: string | null): Promise<Reply> {
  if (!isRecord(message)) return { status: 400, body: rpcError(undefined, INVALID_REQUEST, 'Invalid request: expected a JSON-RPC message object.') };
  const rawId = message['id'];
  const hasId = Object.hasOwn(message, 'id');
  const idOk = typeof rawId === 'string' || (typeof rawId === 'number' && Number.isSafeInteger(rawId));
  const id = idOk ? (rawId as Id) : undefined;
  if (message['jsonrpc'] !== '2.0') return { status: 400, body: rpcError(id, INVALID_REQUEST, 'Invalid request: jsonrpc must be "2.0".') };
  const method = message['method'];
  if (method === undefined) {
    // A response to a request of ours (we send none): accepted and ignored.
    if (hasId && (Object.hasOwn(message, 'result') || Object.hasOwn(message, 'error'))) return { status: 202, body: null };
    return { status: 400, body: rpcError(id, INVALID_REQUEST, 'Invalid request: method is missing.') };
  }
  if (typeof method !== 'string') return { status: 400, body: rpcError(id, INVALID_REQUEST, 'Invalid request: method must be a string.') };
  const params = message['params'];
  if (params !== undefined && !isRecord(params)) return { status: 400, body: rpcError(id, INVALID_REQUEST, 'Invalid request: params must be an object.') };
  // A notification: nothing to answer (notifications/initialized, notifications/cancelled, ...).
  if (!hasId) return { status: 202, body: null };
  if (!idOk) return { status: 400, body: rpcError(undefined, INVALID_REQUEST, 'Invalid request: id must be a string or an integer.') };
  const p: Json = params ?? {};
  const meta = isRecord(p['_meta']) ? p['_meta'] : null;
  const metaVersion = meta?.[META_VERSION];

  if (metaVersion !== undefined && batchVersion === null) {
    if (typeof metaVersion !== 'string') return { status: 400, body: rpcError(id, INVALID_PARAMS, `_meta["${META_VERSION}"] must be a string.`) };
    if (MODERN_VERSIONS.includes(metaVersion)) return modern(s, id!, method, p, meta!, metaVersion);
    if (!LEGACY_VERSIONS.includes(metaVersion)) return unsupported(id!, metaVersion);
    return legacy(s, id!, method, p, metaVersion);
  }
  if (method === 'initialize') {
    if (batchVersion !== null) return { status: 200, body: rpcError(id, INVALID_REQUEST, 'initialize must not be part of a batch.') };
    return legacy(s, id!, method, p, null);
  }
  let version = batchVersion;
  if (version === null) {
    const named = header(s.req, 'mcp-protocol-version');
    if (named === undefined) version = UNNAMED_VERSION;
    else if (LEGACY_VERSIONS.includes(named)) version = named;
    else if (MODERN_VERSIONS.includes(named)) {
      return { status: 400, body: rpcError(id, INVALID_PARAMS, `Protocol version ${named} needs _meta["${META_VERSION}"] and _meta["${META_CAPABILITIES}"] on every request.`) };
    } else return unsupported(id!, named);
  }
  return legacy(s, id!, method, p, version);
}

function unsupported(id: Id, requested: string): Reply {
  return {
    status: 400,
    body: rpcError(id, UNSUPPORTED_VERSION, 'Unsupported protocol version', { supported: [...MODERN_VERSIONS, ...LEGACY_VERSIONS], requested: requested.slice(0, 64) }),
  };
}

/** Streamable HTTP "Value Encoding": a header value, Base64 sentinel decoded; null when malformed. */
function headerValue(raw: string): string | null {
  const m = /^=\?base64\?([A-Za-z0-9+/]*={0,2})\?=$/.exec(raw);
  if (!m) return raw;
  const decoded = Buffer.from(m[1]!, 'base64');
  const text = decoded.toString('utf8');
  return Buffer.from(text, 'utf8').equals(decoded) ? text : null;
}

// ---------------------------------------------------------------- modern (2026-07-28)

async function modern(s: Session, id: Id, method: string, p: Json, meta: Json, version: string): Promise<Reply> {
  const mismatch = (message: string): Reply => ({ status: 400, body: rpcError(id, HEADER_MISMATCH, `Header mismatch: ${message}`) });
  const named = header(s.req, 'mcp-protocol-version');
  if (named === undefined) return mismatch('the MCP-Protocol-Version header is missing.');
  if (named !== version) return mismatch(`MCP-Protocol-Version header value '${named.slice(0, 40)}' does not match body value '${version}'.`);
  if (!isRecord(meta[META_CAPABILITIES])) {
    return { status: 400, body: rpcError(id, INVALID_PARAMS, `Invalid params: _meta["${META_CAPABILITIES}"] is required.`) };
  }
  const mcpMethod = header(s.req, 'mcp-method');
  if (mcpMethod === undefined) return mismatch('the Mcp-Method header is missing.');
  if (mcpMethod !== method) return mismatch(`Mcp-Method header value '${mcpMethod.slice(0, 64)}' does not match body value '${method.slice(0, 64)}'.`);
  if (method === 'tools/call') {
    const rawName = header(s.req, 'mcp-name');
    if (rawName === undefined) return mismatch('the Mcp-Name header is missing.');
    const name = headerValue(rawName);
    if (name === null) return mismatch('the Mcp-Name header is not valid.');
    if (name !== p['name']) return mismatch(`Mcp-Name header value '${name.slice(0, 64)}' does not match body value '${String(p['name']).slice(0, 64)}'.`);
  }
  const done = (result: Json): Reply => ({ status: 200, body: { jsonrpc: '2.0', id, result: { resultType: 'complete', ...result, _meta: { [META_SERVER]: fullServerInfo(s) } } } });
  switch (method) {
    case 'server/discover':
      return done({
        supportedVersions: [...MODERN_VERSIONS, ...LEGACY_VERSIONS],
        capabilities: { tools: {} },
        instructions: SERVER_INSTRUCTIONS,
        ttlMs: CACHE_TTL_MS,
        cacheScope: 'private',
      });
    case 'tools/list': {
      if (p['cursor'] !== undefined) return { status: 200, body: rpcError(id, INVALID_PARAMS, 'Invalid params: unknown cursor (the tool list has one page).') };
      return done({ tools: TOOLS.map((tool) => toolEntry(tool, version)), ttlMs: CACHE_TTL_MS, cacheScope: 'private' });
    }
    case 'tools/call': {
      const called = await callTool(s, p, version);
      return 'error' in called ? { status: 200, body: rpcError(id, called.error.code, called.error.message) } : done(called.result);
    }
    default:
      return { status: 404, body: rpcError(id, METHOD_NOT_FOUND, `Method not found: ${method.slice(0, 80)}`) };
  }
}

// ---------------------------------------------------------------- legacy (2025-11-25 and earlier)

async function legacy(s: Session, id: Id, method: string, p: Json, version: string | null): Promise<Reply> {
  const done = (result: Json): Reply => ({ status: 200, body: { jsonrpc: '2.0', id, result } });
  switch (method) {
    case 'initialize': {
      const asked = p['protocolVersion'];
      const chosen = typeof asked === 'string' && LEGACY_VERSIONS.includes(asked) ? asked : LEGACY_VERSIONS[0]!;
      return done({
        protocolVersion: chosen,
        capabilities: { tools: {} },
        serverInfo: chosen >= '2025-11-25' ? fullServerInfo(s) : chosen >= '2025-06-18' ? { ...SERVER_INFO, title: SERVER_TITLE } : SERVER_INFO,
        instructions: SERVER_INSTRUCTIONS,
      });
    }
    case 'ping':
      return done({});
    case 'tools/list':
      if (p['cursor'] !== undefined) return { status: 200, body: rpcError(id, INVALID_PARAMS, 'Invalid params: unknown cursor (the tool list has one page).') };
      return done({ tools: TOOLS.map((tool) => toolEntry(tool, version ?? UNNAMED_VERSION)) });
    case 'tools/call': {
      const called = await callTool(s, p, version ?? UNNAMED_VERSION);
      return 'error' in called ? { status: 200, body: rpcError(id, called.error.code, called.error.message) } : done(called.result);
    }
    default:
      return { status: 200, body: rpcError(id, METHOD_NOT_FOUND, `Method not found: ${method.slice(0, 80)}`) };
  }
}

// ---------------------------------------------------------------- tools

/** structuredContent, outputSchema and Tool.title exist from 2025-06-18 on. */
const hasStructured = (version: string): boolean => version >= '2025-06-18';
/** Tool annotations exist from 2025-03-26 on. */
const hasAnnotations = (version: string): boolean => version >= '2025-03-26';

function toolEntry(tool: ToolDefinition, version: string): Json {
  return {
    name: tool.name,
    ...(hasStructured(version) ? { title: tool.title } : {}),
    description: tool.description,
    inputSchema: tool.inputSchema,
    ...(hasStructured(version) ? { outputSchema: tool.outputSchema } : {}),
    ...(hasAnnotations(version) ? { annotations: { title: tool.title, ...tool.annotations } } : {}),
  };
}

async function callTool(s: Session, p: Json, version: string): Promise<{ result: Json } | { error: { code: number; message: string } }> {
  const name = p['name'];
  if (typeof name !== 'string') return { error: { code: INVALID_PARAMS, message: 'Invalid params: name (the tool) is required.' } };
  const tool = TOOLS.find((t) => t.name === name);
  if (!tool) return { error: { code: INVALID_PARAMS, message: `Unknown tool: ${name.slice(0, 80)}` } };
  const args = p['arguments'] ?? {};
  if (!isRecord(args)) return { error: { code: INVALID_PARAMS, message: 'Invalid params: arguments must be an object.' } };
  try {
    const out = await tool.run({ ctx: s.ctx, user: s.user, tokenId: s.tokenId, signal: s.signal, origin: requestOrigin(s.req), address: clientAddress(s.req) }, args);
    return {
      result: {
        content: [
          { type: 'text', text: out.text },
          ...(out.images ?? []).map((image) => ({ type: 'image', data: Buffer.from(image.data).toString('base64'), mimeType: image.mimeType })),
        ],
        ...(hasStructured(version) ? { structuredContent: out.data } : {}),
        isError: false,
      },
    };
  } catch (err) {
    if (err instanceof ToolError) return { result: { content: [{ type: 'text', text: err.message }], isError: true } };
    if (s.signal.aborted) throw err;
    s.ctx.log(`[quickwb] mcp tool ${tool.name} failed: ${describeError(err)}`);
    return { result: { content: [{ type: 'text', text: 'Something went wrong on the server while running this tool.' }], isError: true } };
  }
}

function describeError(err: unknown): string {
  return err instanceof Error ? (err.stack ?? `${err.name}: ${err.message}`) : String(err);
}
