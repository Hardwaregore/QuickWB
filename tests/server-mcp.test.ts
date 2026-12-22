/**
 * Access tokens (/api/tokens) and the MCP endpoint (/api/mcp) over real HTTP
 * with bearer clients: both protocol eras (2026-07-28 stateless requests, and
 * the initialize handshake of 2025-11-25 and earlier), the transport rules,
 * every tool's success path and main failures, elements surviving the
 * client's sanitiser unchanged, MCP edits arriving on a browser's live
 * stream, and tokens dying on delete, password change and ban.
 */
import { request, type ClientRequest } from 'node:http';
import { describe, expect, it } from 'vitest';
import { findPdflatex } from '../server/context.ts';
import { configureLatex } from '../server/latex.ts';
import { LIVE_MCP_PEER_PREFIX } from '../server/protocol-live.ts';
import { MAX_TOKENS_PER_USER, MCP_FULL_TOOLS, MCP_PROTOCOL_VERSIONS, MCP_READ_TOOLS, MCP_TOOLS, TOKEN_PREFIX, mcpHowTo } from '../server/protocol-mcp.ts';
import { layoutRequest } from '../server/mcp-prepare.ts';
import { SVG_MAX_BYTES, TOOLS } from '../server/mcp-tools.ts';
import { renderService } from '../server/render/service.ts';
import { createShape, createText, relayout, styleForTool, defaultPrefs } from '../src/core/elements';
import { sanitizeElements } from '../src/core/serialize';
import type { ShapeElement } from '../src/core/types';
import { accessOf, addMember, addOrgMember, Client, code, createOrg, makeTempDir, onCleanup, PASSWORD, signedIn, start, tokenClient, type Harness, type Reply } from './serverhelpers';

const MODERN = '2026-07-28';
const META = {
  'io.modelcontextprotocol/protocolVersion': MODERN,
  'io.modelcontextprotocol/clientInfo': { name: 'vitest', version: '1.0.0' },
  'io.modelcontextprotocol/clientCapabilities': {},
};
const ACCEPT = { accept: 'application/json, text/event-stream' };

let ids = 0;

function post(client: Client, body: unknown, headers: Record<string, string> = {}): Promise<Reply> {
  return client.send('POST', '/api/mcp', body, { ...ACCEPT, ...headers });
}

function modernHeaders(method: string, name?: string): Record<string, string> {
  return { 'mcp-protocol-version': MODERN, 'mcp-method': method, ...(name === undefined ? {} : { 'mcp-name': name }) };
}

/** A 2026-07-28 request: _meta in the body and the mirrored headers. */
function modern(client: Client, method: string, params: Record<string, unknown> = {}, headers?: Record<string, string>): Promise<Reply> {
  const name = method === 'tools/call' ? String(params['name']) : undefined;
  return post(client, { jsonrpc: '2.0', id: ++ids, method, params: { ...params, _meta: META } }, headers ?? modernHeaders(method, name));
}

/** A tools/call result (isError or not). */
async function call(client: Client, name: string, args: Record<string, unknown> = {}): Promise<any> {
  const reply = await modern(client, 'tools/call', { name, arguments: args });
  expect(reply.status, JSON.stringify(reply.body)).toBe(200);
  expect(reply.body.error, JSON.stringify(reply.body)).toBeUndefined();
  const result = reply.body.result;
  expect(result.resultType).toBe('complete');
  expect(result.content[0].type).toBe('text');
  return result;
}

/** A successful tool call's structuredContent, checked against the tool's outputSchema. */
async function ok(client: Client, name: string, args: Record<string, unknown> = {}): Promise<any> {
  const result = await call(client, name, args);
  expect(result.isError, result.content[0].text).toBe(false);
  expect(schemaErrors(outputSchemas.get(name), result.structuredContent)).toEqual([]);
  return result.structuredContent;
}

/** A failing tool call's message. */
async function fails(client: Client, name: string, args: Record<string, unknown> = {}): Promise<string> {
  const result = await call(client, name, args);
  expect(result.isError).toBe(true);
  expect(result.structuredContent).toBeUndefined();
  return result.content[0].text as string;
}

/** A legacy (handshake era) request; `version` goes in MCP-Protocol-Version when given. */
function legacy(client: Client, method: string, params: Record<string, unknown> = {}, version?: string): Promise<Reply> {
  return post(client, { jsonrpc: '2.0', id: ++ids, method, params }, version ? { 'mcp-protocol-version': version } : {});
}

// ---- a small JSON Schema checker (the keywords the tools use)

const outputSchemas = new Map<string, any>();

function typeOk(type: string, v: unknown): boolean {
  switch (type) {
    case 'object':
      return typeof v === 'object' && v !== null && !Array.isArray(v);
    case 'array':
      return Array.isArray(v);
    case 'string':
      return typeof v === 'string';
    case 'number':
      return typeof v === 'number' && Number.isFinite(v);
    case 'integer':
      return Number.isInteger(v);
    case 'boolean':
      return typeof v === 'boolean';
    case 'null':
      return v === null;
    default:
      return false;
  }
}

function schemaErrors(schema: any, value: unknown, path = '$'): string[] {
  if (!schema) return [`${path}: no schema`];
  const errors: string[] = [];
  if (schema.type !== undefined) {
    const types: string[] = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!types.some((t) => typeOk(t, value))) return [`${path}: expected ${types.join('|')}`];
  }
  if (schema.enum && !schema.enum.includes(value)) errors.push(`${path}: not in enum`);
  if (typeOk('object', value)) {
    const obj = value as Record<string, unknown>;
    for (const key of schema.required ?? []) if (!(key in obj)) errors.push(`${path}.${key}: required`);
    for (const [key, sub] of Object.entries(schema.properties ?? {})) if (key in obj) errors.push(...schemaErrors(sub, obj[key], `${path}.${key}`));
    if (typeof schema.additionalProperties === 'object') {
      for (const [key, v] of Object.entries(obj)) if (!(key in (schema.properties ?? {}))) errors.push(...schemaErrors(schema.additionalProperties, v, `${path}.${key}`));
    }
  }
  if (Array.isArray(value) && schema.items) value.forEach((v, i) => errors.push(...schemaErrors(schema.items, v, `${path}[${i}]`)));
  return errors;
}

/** The element with the size the app's own layout gives it (the server's drawing process measures with real fonts). */
async function sized<T extends { w: number; h: number }>(el: T): Promise<T> {
  const reply = await renderService.prepare({ layouts: [layoutRequest(el as any)!], graphs: [] });
  return { ...el, w: reply.layouts[0]!.w, h: reply.layouts[0]!.h };
}

// ---- setup

interface World {
  readonly server: Harness;
  readonly alice: Client;
  readonly agent: Client;
  readonly tokenId: string;
}

async function world(options: Parameters<typeof start>[0] = {}): Promise<World> {
  const server = await start(options);
  const alice = await signedIn(server, 'alice');
  const { client: agent, id: tokenId } = tokenClient(alice, 'write', 'agent');
  // The tool list (and its output schemas) once per server.
  const listed = await modern(agent, 'tools/list');
  for (const tool of listed.body.result.tools) outputSchemas.set(tool.name, tool.outputSchema);
  return { server, alice, agent, tokenId };
}

/** The board's elements as an app opening it now gets them (the live room's state: saving to disk is delayed). */
async function elementsOf(client: Client, boardId: string): Promise<Record<string, unknown>[]> {
  const access = accessOf(client, boardId);
  expect(access).not.toBeNull();
  const data = client.server.ctx.live.open(access!).data as any;
  return structuredClone(data?.document?.elements ?? []);
}

// ---- a small text/event-stream reader (as tests/server-live.test.ts)

interface Stream {
  readonly status: number;
  readonly events: any[];
  next(type: string, ms?: number): Promise<any>;
  ended(): boolean;
}

function listen(client: Client, boardId: string, peer: string): Promise<Stream> {
  return new Promise((resolve, reject) => {
    const events: any[] = [];
    const wakers: (() => void)[] = [];
    let done = false;
    let cursor = 0;
    const wake = (): void => {
      for (const w of wakers.splice(0)) w();
    };
    const headers: Record<string, string> = {
      accept: 'text/event-stream',
      ...(client.cookie ? { cookie: client.cookie } : {}),
      ...(client.options.bearer ? { authorization: `Bearer ${client.options.bearer}` } : {}),
    };
    let req: ClientRequest;
    const stream = (status: number): Stream => ({
      status,
      events,
      ended: () => done,
      async next(type, ms = 3000) {
        const until = Date.now() + ms;
        for (;;) {
          for (let i = cursor; i < events.length; i++) {
            if (events[i].type === type) {
              cursor = i + 1;
              return events[i];
            }
          }
          if (done) throw new Error(`The stream ended while waiting for ${type}.`);
          const left = until - Date.now();
          if (left <= 0) throw new Error(`No ${type} within ${ms} ms; got ${JSON.stringify(events.map((e) => e.type))}.`);
          await new Promise<void>((r) => {
            const timer = setTimeout(r, left);
            wakers.push(() => {
              clearTimeout(timer);
              r();
            });
          });
        }
      },
    });
    req = request(`${client.server.base}/api/boards/${boardId}/live?peer=${peer}`, { headers }, (res) => {
      res.setEncoding('utf8');
      let buffer = '';
      res.on('data', (chunk: string) => {
        buffer += chunk;
        for (let at = buffer.indexOf('\n\n'); at >= 0; at = buffer.indexOf('\n\n')) {
          const block = buffer.slice(0, at);
          buffer = buffer.slice(at + 2);
          const data = block.split('\n').filter((l) => l.startsWith('data: ')).map((l) => l.slice(6));
          if (data.length > 0) events.push(JSON.parse(data.join('\n')));
          wake();
        }
      });
      const finish = (): void => {
        done = true;
        wake();
      };
      res.on('end', finish);
      res.on('close', finish);
      resolve(stream(res.statusCode ?? 0));
    });
    req.on('error', reject);
    onCleanup(async () => {
      req.destroy();
    });
    req.end();
  });
}

// ================================================================ protocol

describe('MCP transport', () => {
  it('needs a Bearer access token: 401 with WWW-Authenticate otherwise, cookies are not believed', async () => {
    const { server, alice } = await world();
    const anonymous = new Client(server, { csrf: false });
    const none = await post(anonymous, { jsonrpc: '2.0', id: 1, method: 'ping' });
    expect(none.status).toBe(401);
    // Where an OAuth client finds out how to get a token (tests/server-oauth.test.ts).
    expect(none.headers.get('www-authenticate')).toBe(`Bearer realm="QuickWB", resource_metadata="${server.base}/.well-known/oauth-protected-resource/api/mcp"`);
    expect(none.body.error.code).toBe(-32600);
    expect(none.body.id).toBeUndefined();

    const bad = await post(new Client(server, { bearer: `${TOKEN_PREFIX}${'A'.repeat(43)}` }), { jsonrpc: '2.0', id: 1, method: 'ping' });
    expect(bad.status).toBe(401);
    expect(bad.headers.get('www-authenticate')).toMatch(/^Bearer realm="QuickWB", error="invalid_token"/);

    // The signed-in browser's cookie (and CSRF header) do not open the endpoint.
    expect((await post(alice, { jsonrpc: '2.0', id: 1, method: 'ping' })).status).toBe(401);
  });

  it('answers GET and DELETE with 405 and validates Origin (none is fine; another site is 403)', async () => {
    const { server, agent } = await world();
    const get = await fetch(`${server.base}/api/mcp`, { headers: { authorization: `Bearer ${agent.options.bearer}`, accept: 'text/event-stream' } });
    expect(get.status).toBe(405);
    expect(get.headers.get('allow')).toBe('POST');
    expect((await agent.send('DELETE', '/api/mcp')).status).toBe(405);

    const evil = await post(agent, { jsonrpc: '2.0', id: 1, method: 'ping' }, { origin: 'https://evil.example' });
    expect(evil.status).toBe(403);
    expect(evil.body.error.code).toBe(-32600);
    expect(evil.body.id).toBeUndefined();
    expect((await post(agent, { jsonrpc: '2.0', id: 1, method: 'ping' }, { origin: 'null' })).status).toBe(403);
    expect((await post(agent, { jsonrpc: '2.0', id: 1, method: 'ping' }, { origin: server.base })).status).toBe(200);
    expect((await post(agent, { jsonrpc: '2.0', id: 1, method: 'ping' })).status).toBe(200);
  });

  it('reports malformed JSON-RPC', async () => {
    const { agent } = await world();
    const parse = await post(agent, '{not json');
    expect(parse.status).toBe(400);
    expect(parse.body.error.code).toBe(-32700);
    expect((await post(agent, { jsonrpc: '1.0', id: 1, method: 'ping' })).body.error.code).toBe(-32600);
    expect((await post(agent, { jsonrpc: '2.0', id: null, method: 'ping' })).body.error.code).toBe(-32600);
    expect((await post(agent, { jsonrpc: '2.0', id: 1, method: 'ping', params: [1] })).body.error.code).toBe(-32600);
    expect((await post(agent, 42)).body.error.code).toBe(-32600);
  });

  it('accepts notifications and responses with 202 and no body', async () => {
    const { agent } = await world();
    const note = await post(agent, { jsonrpc: '2.0', method: 'notifications/initialized' });
    expect(note.status).toBe(202);
    expect(note.bytes.length).toBe(0);
    expect((await post(agent, { jsonrpc: '2.0', id: 5, result: {} })).status).toBe(202);
  });
});

describe('MCP 2026-07-28 (stateless requests)', () => {
  it('answers server/discover with the versions, capabilities, identity and instructions', async () => {
    const { agent } = await world();
    const reply = await modern(agent, 'server/discover');
    expect(reply.status).toBe(200);
    const result = reply.body.result;
    expect(reply.body.id).toBe(ids);
    expect(result.resultType).toBe('complete');
    expect(result.supportedVersions).toEqual(MCP_PROTOCOL_VERSIONS);
    expect(result.capabilities).toEqual({ tools: {} });
    // With the app's website and icons, at this server's own address.
    expect(result._meta['io.modelcontextprotocol/serverInfo']).toEqual({
      name: 'quickwb',
      title: 'QuickWB',
      version: expect.any(String),
      websiteUrl: `${agent.server.base}/`,
      icons: [
        { src: `${agent.server.base}/icon.svg`, mimeType: 'image/svg+xml', sizes: ['any'] },
        { src: `${agent.server.base}/icon-48.png`, mimeType: 'image/png', sizes: ['48x48'] },
        { src: `${agent.server.base}/icon-192.png`, mimeType: 'image/png', sizes: ['192x192'] },
        { src: `${agent.server.base}/icon-512.png`, mimeType: 'image/png', sizes: ['512x512'] },
      ],
    });
    expect(result.instructions).toMatch(/y grows DOWNWARDS/);
    expect(result.ttlMs).toBeGreaterThan(0);
    expect(result.cacheScope).toBe('private');
    expect(reply.headers.get('mcp-session-id')).toBeNull();
  });

  it('checks the mirrored headers against the body (HeaderMismatch)', async () => {
    const { agent } = await world();
    const mismatch = async (headers: Record<string, string>, method = 'tools/list', params: Record<string, unknown> = {}) => {
      const reply = await modern(agent, method, params, headers);
      expect(reply.status).toBe(400);
      expect(reply.body.error.code).toBe(-32020);
      return reply.body.error.message as string;
    };
    expect(await mismatch({ 'mcp-method': 'tools/list' })).toMatch(/MCP-Protocol-Version/);
    expect(await mismatch({ 'mcp-protocol-version': '2025-11-25', 'mcp-method': 'tools/list' })).toMatch(/does not match/);
    expect(await mismatch({ 'mcp-protocol-version': MODERN })).toMatch(/Mcp-Method/);
    expect(await mismatch({ 'mcp-protocol-version': MODERN, 'mcp-method': 'server/discover' })).toMatch(/does not match/);
    const params = { name: 'list_boards', arguments: {} };
    expect(await mismatch({ 'mcp-protocol-version': MODERN, 'mcp-method': 'tools/call' }, 'tools/call', params)).toMatch(/Mcp-Name/);
    expect(await mismatch(modernHeaders('tools/call', 'get_board'), 'tools/call', params)).toMatch(/does not match/);
    // The Base64 sentinel form of Mcp-Name is decoded before comparing.
    const encoded = `=?base64?${Buffer.from('list_boards').toString('base64')}?=`;
    const reply = await modern(agent, 'tools/call', params, modernHeaders('tools/call', encoded));
    expect(reply.body.result.isError).toBe(false);
  });

  it('refuses unsupported versions with the supported list, and requests without the required _meta', async () => {
    const { agent } = await world();
    const reply = await post(
      agent,
      { jsonrpc: '2.0', id: 7, method: 'tools/list', params: { _meta: { ...META, 'io.modelcontextprotocol/protocolVersion': '1900-01-01' } } },
      { 'mcp-protocol-version': '1900-01-01', 'mcp-method': 'tools/list' },
    );
    expect(reply.status).toBe(400);
    expect(reply.body).toEqual({
      jsonrpc: '2.0',
      id: 7,
      error: { code: -32022, message: 'Unsupported protocol version', data: { supported: MCP_PROTOCOL_VERSIONS, requested: '1900-01-01' } },
    });
    const noCaps = await post(
      agent,
      { jsonrpc: '2.0', id: 8, method: 'tools/list', params: { _meta: { 'io.modelcontextprotocol/protocolVersion': MODERN } } },
      modernHeaders('tools/list'),
    );
    expect(noCaps.status).toBe(400);
    expect(noCaps.body.error.code).toBe(-32602);
    // The modern header without any _meta.
    const bare = await post(agent, { jsonrpc: '2.0', id: 9, method: 'tools/list' }, modernHeaders('tools/list'));
    expect(bare.status).toBe(400);
    expect(bare.body.error.code).toBe(-32602);
  });

  it('answers unknown methods (ping and initialize included) with 404 and -32601, unknown tools with -32602', async () => {
    const { agent } = await world();
    for (const method of ['resources/list', 'ping', 'initialize']) {
      const reply = await modern(agent, method);
      expect(reply.status).toBe(404);
      expect(reply.body.error.code).toBe(-32601);
    }
    const unknown = await modern(agent, 'tools/call', { name: 'draw_unicorn', arguments: {} });
    expect(unknown.status).toBe(200);
    expect(unknown.body.error.code).toBe(-32602);
    const badArgs = await modern(agent, 'tools/call', { name: 'list_boards', arguments: [1] });
    expect(badArgs.body.error.code).toBe(-32602);
  });

  it('lists the tools with sound schemas', async () => {
    const { agent } = await world();
    const reply = await modern(agent, 'tools/list');
    const result = reply.body.result;
    expect(result.resultType).toBe('complete');
    expect(result.ttlMs).toBeGreaterThan(0);
    expect(result.tools.map((t: any) => t.name)).toEqual(MCP_TOOLS);
    for (const tool of result.tools) {
      expect(tool.name).toMatch(/^[a-z_]{1,128}$/);
      expect(tool.title.length).toBeGreaterThan(3);
      expect(tool.description.length).toBeGreaterThan(40);
      expect(tool.inputSchema.type).toBe('object');
      expect(tool.inputSchema.additionalProperties).toBe(false);
      for (const key of tool.inputSchema.required ?? []) expect(tool.inputSchema.properties).toHaveProperty(key);
      for (const [key, prop] of Object.entries<any>(tool.inputSchema.properties)) {
        expect(prop.type ?? prop.enum, `${tool.name}.${key}`).toBeDefined();
      }
      expect(tool.outputSchema.type).toBe('object');
      expect(tool.annotations).toMatchObject({ readOnlyHint: expect.any(Boolean), destructiveHint: expect.any(Boolean) });
      // Serialisable and small enough to sit in a model's context.
      expect(JSON.stringify(tool).length).toBeLessThan(12_000);
    }
    const readOnly = result.tools.filter((t: any) => t.annotations.readOnlyHint).map((t: any) => t.name);
    expect(readOnly).toEqual(['list_boards', 'get_board', 'render_board', 'export_svg', 'view_asset']);
  });
});

describe('MCP handshake revisions (2025-11-25 and earlier)', () => {
  it('negotiates the version in initialize, makes no session, answers ping', async () => {
    const { agent } = await world();
    const init = await legacy(agent, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'old', version: '1' } });
    expect(init.status).toBe(200);
    expect(init.body.result).toEqual({
      protocolVersion: '2025-06-18',
      capabilities: { tools: {} },
      serverInfo: { name: 'quickwb', title: 'QuickWB', version: expect.any(String) },
      instructions: expect.stringContaining('get_board'),
    });
    expect(init.headers.get('mcp-session-id')).toBeNull();
    // Icons belong to 2025-11-25: a client of that revision gets them, an older one does not.
    const newer = await legacy(agent, 'initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'new', version: '1' } });
    expect(newer.body.result.serverInfo.icons).toHaveLength(4);
    expect(newer.body.result.serverInfo.websiteUrl).toBe(`${agent.server.base}/`);
    expect((await post(agent, { jsonrpc: '2.0', method: 'notifications/initialized' }, { 'mcp-protocol-version': '2025-06-18' })).status).toBe(202);
    const ping = await legacy(agent, 'ping', {}, '2025-06-18');
    expect(ping.body.result).toEqual({});

    for (const version of ['2025-11-25', '2025-03-26', '2024-11-05']) {
      expect((await legacy(agent, 'initialize', { protocolVersion: version, capabilities: {} })).body.result.protocolVersion).toBe(version);
    }
    const future = await legacy(agent, 'initialize', { protocolVersion: '2099-01-01', capabilities: {} });
    expect(future.body.result.protocolVersion).toBe('2025-11-25');
    const old = await legacy(agent, 'initialize', { protocolVersion: '2025-03-26', capabilities: {} });
    expect(old.body.result.serverInfo.title).toBeUndefined();
  });

  it('follows MCP-Protocol-Version: structured output from 2025-06-18, 2025-03-26 when absent, 400 when unsupported', async () => {
    const { agent } = await world();
    const recent = await legacy(agent, 'tools/list', {}, '2025-11-25');
    expect(recent.body.result.resultType).toBeUndefined();
    expect(recent.body.result.tools[0].outputSchema).toBeDefined();
    const unnamed = await legacy(agent, 'tools/list');
    expect(unnamed.body.result.tools[0].outputSchema).toBeUndefined();
    expect(unnamed.body.result.tools[0].annotations).toBeDefined();
    const oldest = await legacy(agent, 'tools/list', {}, '2024-11-05');
    expect(oldest.body.result.tools[0].annotations).toBeUndefined();

    const withData = await legacy(agent, 'tools/call', { name: 'list_boards', arguments: {} }, '2025-06-18');
    expect(withData.body.result.structuredContent).toEqual({ boards: [], organizations: [] });
    const without = await legacy(agent, 'tools/call', { name: 'list_boards', arguments: {} });
    expect(without.body.result.structuredContent).toBeUndefined();
    expect(JSON.parse(without.body.result.content[0].text.split('\n').slice(1).join('\n'))).toEqual({ boards: [], organizations: [] });

    const unsupported = await legacy(agent, 'tools/list', {}, '1999-01-01');
    expect(unsupported.status).toBe(400);
    expect(unsupported.body.error.code).toBe(-32022);
    const unknown = await legacy(agent, 'resources/list', {}, '2025-06-18');
    expect(unknown.status).toBe(200);
    expect(unknown.body.error.code).toBe(-32601);
  });

  it('takes JSON-RPC batches only where the revision has them', async () => {
    const { agent } = await world();
    const messages = [
      { jsonrpc: '2.0', id: 'a', method: 'ping' },
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      { jsonrpc: '2.0', id: 'b', method: 'nope' },
    ];
    const batch = await post(agent, messages);
    expect(batch.status).toBe(200);
    expect(batch.body).toEqual([
      { jsonrpc: '2.0', id: 'a', result: {} },
      { jsonrpc: '2.0', id: 'b', error: { code: -32601, message: 'Method not found: nope' } },
    ]);
    expect((await post(agent, messages, { 'mcp-protocol-version': '2025-03-26' })).status).toBe(200);
    expect((await post(agent, [{ jsonrpc: '2.0', method: 'notifications/initialized' }])).status).toBe(202);
    const refused = await post(agent, messages, { 'mcp-protocol-version': '2025-06-18' });
    expect(refused.status).toBe(400);
    expect(refused.body.error.code).toBe(-32600);
    expect((await post(agent, [])).status).toBe(400);
    const init = await post(agent, [{ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } }]);
    expect(init.body[0].error.code).toBe(-32600);
  });
});

// ================================================================ tools

describe('MCP tools', () => {
  it('lists and creates boards', async () => {
    const { alice, agent } = await world();
    expect(await ok(agent, 'list_boards')).toEqual({ boards: [], organizations: [] });
    const made = await ok(agent, 'create_board', { name: '  Plans  ' });
    expect(made).toMatchObject({ name: 'Plans', role: 'owner', canEdit: true, owner: 'alice', organization: null });
    const listed = await ok(agent, 'list_boards');
    expect(listed.boards.map((b: any) => b.id)).toEqual([made.id]);
    // The app sees it too.
    const boards = await alice.get('/api/boards');
    expect(boards.body.boards.map((b: any) => b.name)).toEqual(['Plans']);
    expect(await fails(agent, 'create_board', { name: '' })).toMatch(/1 to 120/);
    expect(await fails(agent, 'create_board', { name: 'a\u202Eb' })).toMatch(/cannot be used/);
    expect(await fails(agent, 'create_board', { name: 'a\nb' })).toMatch(/cannot be used/);
    expect(await fails(agent, 'create_board', { name: 'x', colour: 'red' })).toMatch(/Unknown argument: colour/);
  });

  it('adds every kind of element exactly as the client makes them, and they survive the sanitiser unchanged', async () => {
    const { alice, agent } = await world();
    const boardId = await alice.board('Diagram');
    const added = await ok(agent, 'add_elements', {
      board_id: boardId,
      elements: [
        { type: 'rect', id: 'a', x: 0, y: 0, width: 200, height: 100, text: 'Start', fill: 'light-blue', group: 'g' },
        { type: 'ellipse', id: 'b', x: 400, y: 0, width: 160, height: 100, stroke: 'red', dash: 'dashed', group: 'g' },
        { type: 'diamond', x: 0, y: 300, width: 120, height: 120, strokeWidth: 4, opacity: 0.5 },
        { type: 'note', x: 300, y: 300, text: 'A note that is long enough to wrap onto several lines and grow the note to fit it all' },
        { type: 'text', x: 0, y: 600, text: 'Hello\nworld', fontSize: 32, fontFamily: 'serif', textAlign: 'center', stroke: '#2F9E44' },
        { type: 'arrow', connect: { from: 'a', to: 'b' } },
        { type: 'line', points: [[0, 800], [300, 900]], bend: 40, arrowStart: 'dot' },
        { type: 'arrow', points: [[0, 1000], [100, 950], [200, 1000]], arrowEnd: 'triangle' },
        { type: 'path', points: [[10, 1100], [20, 1120], [40, 1105]] },
        { type: 'highlighter', points: [[0, 1200], [300, 1200]] },
        { type: 'path', points: [[500, 500]] },
      ],
    });
    expect(added.created).toHaveLength(11);
    expect(added.created[0]).toMatchObject({ ref: 'a', type: 'rect', x: 0, y: 0, width: 200, height: 100 });
    expect(added.created[5].type).toBe('line');

    const els = await elementsOf(alice, boardId);
    expect(els.map((e) => e['id'])).toEqual(added.created.map((c: any) => c.id));
    // Nothing dropped, nothing changed by the app's own sanitiser.
    expect(sanitizeElements(els)).toEqual(els);

    const byRef = (i: number) => els[i] as any;
    const style = defaultPrefs();
    expect(byRef(0)).toEqual({ ...createShape('rect', { x: 0, y: 0, w: 200, h: 100 }, { ...style, fill: '#a5d8ff' }), id: byRef(0).id, text: 'Start', group: byRef(0).group });
    expect(byRef(0).group).toBe(byRef(1).group);
    expect(byRef(0).group).toMatch(/^[A-Za-z0-9_-]{16}$/);
    expect(byRef(1).style).toEqual({ ...style, stroke: '#e03131', dash: 'dashed' });
    // The note grew as the client's relayout makes it grow; the text measures as the client measures it.
    const note = await sized({ ...createShape('note', { x: 300, y: 300, w: 200, h: 200 }, styleForTool(style, 1, 'note')), text: byRef(3).text } as ShapeElement);
    expect(byRef(3)).toEqual({ ...note, id: byRef(3).id });
    expect(byRef(3).h).toBeGreaterThan(200);
    const textStyle = { ...styleForTool(style, 1, 'text'), fontSize: 32, fontFamily: 'serif' as const, textAlign: 'center' as const, stroke: '#2f9e44' };
    expect(byRef(4)).toEqual({ ...(await sized(createText({ x: 0, y: 600 }, 'Hello\nworld', textStyle))), id: byRef(4).id });
    // Lines: tight box, local points, rotation 0, arrows per tool.
    const arrow = byRef(5);
    expect(arrow.style.arrowEnd).toBe('arrow');
    expect(arrow.points).toHaveLength(4);
    expect(arrow.x).toBeCloseTo(204, 5); // the rect's right edge plus a gap of 2 x stroke width
    expect(arrow.x + arrow.points[2]).toBeCloseTo(396, 5);
    const bent = byRef(6);
    expect(bent.points).toHaveLength(6);
    expect(bent.style).toMatchObject({ arrowStart: 'dot', arrowEnd: 'none' });
    expect(Math.min(...bent.points.filter((_: number, i: number) => i % 2 === 0))).toBe(0);
    expect(byRef(7).points).toEqual([0, 50, 100, 0, 200, 50]);
    expect(byRef(7)).toMatchObject({ x: 0, y: 950, w: 200, h: 50, style: { arrowEnd: 'triangle' } });
    expect(byRef(8)).toMatchObject({ type: 'path', x: 10, y: 1100, w: 30, h: 20, points: [0, 0, 10, 20, 30, 5], highlighter: false });
    expect(byRef(9)).toMatchObject({ highlighter: true, style: { stroke: '#ffd43b', strokeWidth: 10 } });
    expect(byRef(10)).toMatchObject({ w: 0, h: 0, points: [0, 0] });
  });

  it('reads a board compactly, with bounds and pages', async () => {
    const { alice, agent } = await world();
    const boardId = await alice.board('Big');
    const elements = Array.from({ length: 30 }, (_, i) => ({ type: 'rect', x: i * 10, y: 0, width: 5, height: 5, text: `r${i}` }));
    await ok(agent, 'add_elements', { board_id: boardId, elements: [...elements, { type: 'path', points: [[0, 100], [50, 150]] }] });
    const first = await ok(agent, 'get_board', { board_id: boardId, limit: 20 });
    expect(first.board).toMatchObject({ id: boardId, name: 'Big', role: 'owner' });
    expect(first.elementCount).toBe(31);
    expect(first.counts).toEqual({ rect: 30, path: 1 });
    expect(first.bounds).toEqual({ x: 0, y: 0, width: 295, height: 150 });
    expect(first.elements).toHaveLength(20);
    expect(first.nextOffset).toBe(20);
    expect(first.elements[0]).toMatchObject({ type: 'rect', x: 0, y: 0, width: 5, height: 5, text: 'r0', stroke: 'ink', fill: 'transparent' });
    const rest = await ok(agent, 'get_board', { board_id: boardId, offset: 20, include_points: true });
    expect(rest.elements).toHaveLength(11);
    expect(rest.nextOffset).toBeNull();
    expect(rest.elements[10]).toMatchObject({ type: 'path', pointCount: 2, points: [[0, 100], [50, 150]] });
    expect(await fails(agent, 'get_board', { board_id: boardId, limit: 0 })).toMatch(/limit/);
    expect(await fails(agent, 'get_board', {})).toMatch(/board_id is required/);
  });

  it('changes only the named fields', async () => {
    const { alice, agent } = await world();
    const boardId = await alice.board();
    const { created } = await ok(agent, 'add_elements', {
      board_id: boardId,
      elements: [
        { type: 'rect', x: 0, y: 0, width: 100, height: 50, stroke: 'blue', group: 'g' },
        { type: 'text', x: 0, y: 100, text: 'Hi' },
        { type: 'line', points: [[0, 200], [100, 300]] },
        { type: 'path', points: [[0, 400], [10, 410]] },
      ],
    });
    const [rect, text, line, path] = created.map((c: any) => c.id);
    const before = await elementsOf(alice, boardId);
    const changed = await ok(agent, 'update_elements', {
      board_id: boardId,
      elements: [
        { id: rect, x: 20, fill: 'yellow', group: null },
        { id: text, text: 'Hello there', fontSize: 48 },
        { id: line, points: [[50, 50], [60, 70], [80, 90]] },
        { id: path, width: 20, height: 40 },
      ],
    });
    expect(changed.updated.map((u: any) => u.id)).toEqual([rect, text, line, path]);
    const after = await elementsOf(alice, boardId);
    expect(sanitizeElements(after)).toEqual(after);
    expect(after[0]).toEqual({ ...before[0], x: 20, style: { ...(before[0]!['style'] as object), fill: '#ffd43b' }, group: undefined });
    expect('group' in after[0]!).toBe(false);
    expect(after[0]!['style']).toMatchObject({ stroke: '#1971c2' });
    const textStyle = { ...styleForTool(defaultPrefs(), 1, 'text'), fontSize: 48 };
    expect(after[1]).toEqual({ ...(await sized(createText({ x: 0, y: 100 }, 'Hello there', textStyle))), id: text });
    expect(after[2]).toMatchObject({ x: 50, y: 50, w: 30, h: 40, points: [0, 0, 10, 20, 30, 40], rotation: 0 });
    expect(after[3]).toMatchObject({ x: 0, y: 400, w: 20, h: 40, points: [0, 0, 20, 40] });

    expect(await fails(agent, 'update_elements', { board_id: boardId, elements: [{ id: 'nope', x: 1 }] })).toMatch(/no element "nope"/);
    expect(await fails(agent, 'update_elements', { board_id: boardId, elements: [{ id: rect }] })).toMatch(/nothing to change/);
    expect(await fails(agent, 'update_elements', { board_id: boardId, elements: [{ id: text, width: 5 }] })).toMatch(/fontSize/);
    expect(await fails(agent, 'update_elements', { board_id: boardId, elements: [{ id: rect, points: [[0, 0], [1, 1]] }] })).toMatch(/no points/);
    expect(await fails(agent, 'update_elements', { board_id: boardId, elements: [{ id: rect, stroke: 'chartreuse-ish' }] })).toMatch(/not a colour/);
    // Nothing of a refused call was applied.
    expect(await elementsOf(alice, boardId)).toEqual(after);
  });

  it('deletes elements and reports ids it did not find', async () => {
    const { alice, agent } = await world();
    const boardId = await alice.board();
    const { created } = await ok(agent, 'add_elements', { board_id: boardId, elements: [{ type: 'text', x: 0, y: 0, text: 'a' }, { type: 'text', x: 0, y: 50, text: 'b' }] });
    const result = await ok(agent, 'delete_elements', { board_id: boardId, ids: [created[0].id, 'ghost', created[0].id] });
    expect(result).toEqual({ deleted: [created[0].id], missing: ['ghost'] });
    expect((await elementsOf(alice, boardId)).map((e) => e['id'])).toEqual([created[1].id]);
  });

  it('refuses bad element specs with a message that says what to fix', async () => {
    const { alice, agent } = await world();
    const boardId = await alice.board();
    const bad = async (spec: Record<string, unknown>) => fails(agent, 'add_elements', { board_id: boardId, elements: [spec] });
    expect(await bad({ type: 'star', x: 0, y: 0 })).toMatch(/type must be one of/);
    expect(await bad({ type: 'rect', x: 0, y: 0 })).toMatch(/needs width and height/);
    expect(await bad({ type: 'rect', x: 0, y: 0, width: 1, height: 1, points: [[0, 0]] })).toMatch(/does not take points/);
    expect(await bad({ type: 'line', points: [[0, 0]] })).toMatch(/2 to 3 points/);
    expect(await bad({ type: 'arrow', connect: { from: 'x', to: 'y' } })).toMatch(/no element "x"/);
    expect(await bad({ type: 'text', x: 0, y: 0, text: 'a', colour: 'red' })).toMatch(/does not know: colour/);
    expect(await bad({ type: 'text', x: 0, y: 'top', text: 'a' })).toMatch(/y must be a number/);
    expect(await fails(agent, 'add_elements', { board_id: boardId, elements: [] })).toMatch(/non-empty/);
    expect(await elementsOf(alice, boardId)).toEqual([]);
  });

  it('connects arrows to elements already on the board', async () => {
    const { alice, agent } = await world();
    const boardId = await alice.board();
    const { created } = await ok(agent, 'add_elements', { board_id: boardId, elements: [{ type: 'ellipse', x: 0, y: 0, width: 100, height: 100 }, { type: 'diamond', x: 0, y: 300, width: 100, height: 100 }] });
    await ok(agent, 'add_elements', { board_id: boardId, elements: [{ type: 'arrow', connect: { from: created[0].id, to: created[1].id } }] });
    const arrow = (await elementsOf(alice, boardId))[2] as any;
    // Straight down from the ellipse's bottom to the diamond's top, 4 units off each.
    expect(arrow.x).toBeCloseTo(50, 5);
    expect(arrow.y).toBeCloseTo(104, 5);
    expect(arrow.y + arrow.points[3]).toBeCloseTo(296, 5);
  });

  it('exports an SVG of the board', async () => {
    const { alice, agent } = await world();
    const boardId = await alice.board('Pic & <Co>');
    await ok(agent, 'add_elements', {
      board_id: boardId,
      elements: [
        { type: 'rect', x: 0, y: 0, width: 100, height: 60, text: 'Box <1>', fill: 'light-green' },
        { type: 'arrow', points: [[120, 30], [220, 30]] },
        { type: 'text', x: 0, y: 100, text: 'Caption' },
        { type: 'path', points: [[0, 150], [10, 160], [20, 150]], dash: 'dotted' },
      ],
    });
    const out = await ok(agent, 'export_svg', { board_id: boardId });
    expect(out.elementCount).toBe(4);
    expect(out.svg).toMatch(/^<svg xmlns="http:\/\/www.w3.org\/2000\/svg" viewBox="/);
    expect(out.svg).toContain('<title>Pic &amp; &lt;Co&gt;</title>');
    expect(out.svg).toContain('fill="#b2f2bb"');
    expect(out.svg).toContain('>&lt;1&gt;</tspan>');
    expect(out.svg).toContain('>Caption</tspan>');
    expect(out.svg).toMatch(/stroke-dasharray="0.2 4.4"/);
    expect(out.svg.trim().endsWith('</svg>')).toBe(true);
    expect(out.frame.width).toBeGreaterThan(220);
    const empty = await ok(agent, 'export_svg', { board_id: await alice.board('Empty') });
    expect(empty.elementCount).toBe(0);
  });

  it('strokes of varying width (pen pressure): read, exported, moved, scaled and copied with their widths', async () => {
    const { server, alice, agent } = await world();
    const boardId = await alice.board('Pressure');
    const { openBoard } = await import('../server/access.ts');
    const access = openBoard(server.ctx, alice.principal(), boardId)!;
    const style = { ...styleForTool(defaultPrefs(), 1, 'pen'), strokeWidth: 4 };
    const pen = { id: 'pen1', type: 'path', x: 0, y: 0, w: 20, h: 10, rotation: 0, style, points: [0, 0, 10, 10, 20, 0], highlighter: false, widths: [0.5, 1.23456, 3] };
    server.ctx.live.apply(
      access,
      [
        { t: 'put', el: pen },
        // What an old client leaves behind when it gave the path other points: nothing shows them.
        { t: 'put', el: { ...pen, id: 'pen2', y: 100, points: [0, 0, 20, 10] } },
      ],
      'test-peer',
    );
    const stored = async (id: string) => ((await elementsOf(alice, boardId)) as any[]).find((e) => e.id === id);

    const plain = (await ok(agent, 'get_board', { board_id: boardId })).elements;
    expect(plain[0]).not.toHaveProperty('widths');
    const read = (await ok(agent, 'get_board', { board_id: boardId, include_points: true })).elements;
    expect(read[0].widths).toEqual([0.5, 1.235, 3]);
    expect(read[1]).not.toHaveProperty('widths');

    const svg: string = (await ok(agent, 'export_svg', { board_id: boardId })).svg;
    // One is an outline that is filled, the other an even stroke.
    expect(svg.match(/<path d="M[^"]*Z" fill="#1b1b1f"\/>/g)).toHaveLength(1);
    expect(svg.match(/stroke-width="4"/g)).toHaveLength(1);
    expect(svg).not.toMatch(/NaN|Infinity|undefined/);

    await ok(agent, 'move_elements', { board_id: boardId, ids: ['pen1'], dx: 5, dy: 0 });
    expect(await stored('pen1')).toMatchObject({ x: 5, points: pen.points, widths: pen.widths });
    await ok(agent, 'update_elements', { board_id: boardId, elements: [{ id: 'pen1', width: 40 }, { id: 'pen2', width: 40 }] });
    expect(await stored('pen1')).toMatchObject({ w: 40, points: [0, 0, 20, 10, 40, 0], widths: pen.widths });
    expect(await stored('pen2')).toMatchObject({ w: 40, points: [0, 0, 40, 10] });
    expect(await stored('pen2')).not.toHaveProperty('widths');
    const copy = await ok(agent, 'duplicate_elements', { board_id: boardId, ids: ['pen1'], dx: 0, dy: 50 });
    expect(await stored(copy.created[0].id)).toMatchObject({ y: 50, widths: pen.widths });

    // A turned path is turned once: its points in the picture are world points already.
    const { boardSvg } = await import('../server/mcp-svg.ts');
    const flat = { ...pen, h: 0, points: [0, 0, 10, 0, 20, 0], rotation: Math.PI / 2 };
    const { widths: _widths, ...even } = flat;
    expect(boardSvg([even], 't').svg).toContain('<path d="M10 -10');
    for (const el of [flat, even]) expect(boardSvg([el], 't').svg).not.toContain('rotate(');
  });

  it('export_svg bounds what strokes of varying width may take: huge ones, and too many, are drawn with an even width', async () => {
    const { boardSvg } = await import('../server/mcp-svg.ts');
    const style = { stroke: 'ink', fill: 'transparent', strokeWidth: 4, dash: 'solid', opacity: 1, fontSize: 24, fontFamily: 'sans', textAlign: 'left' };
    const stroke = (id: string, x: number, points: number[]) => ({
      id, type: 'path', x, y: 0, w: 100, h: 100, rotation: 0, style, points, highlighter: false,
      widths: Array.from({ length: points.length / 2 }, (_, i) => (i % 2 ? 0.5 : 1.5)),
    });
    // Without a limit each of these makes over 100 MB: the size of the curve decides, not the number of points.
    for (const size of [1e8, 1e12, 1e300]) {
      const zigzag = Array.from({ length: 40 }, (_, i) => (i % 2 ? (i % 3) * size / 2 : Math.floor(i / 2) % 2 ? size : 0));
      const { svg } = boardSvg([stroke('a', 0, zigzag)], 't');
      expect(svg.length).toBeLessThan(10_000);
      expect(svg).toContain('stroke-width="4"'); // the mean of 0.5 and 1.5, times 4
    }
    // A page full of handwriting: as many as there is room for, the rest even, and small enough to be sent.
    const loop = Array.from({ length: 120 }, (_, i) => (i % 2 ? 30 * Math.sin(i / 7) : 30 * Math.cos(i / 9) + i / 4));
    const page = Array.from({ length: 1000 }, (_, i) => stroke(`s${i}`, i * 60, loop));
    const { svg } = boardSvg(page, 't');
    const filled = svg.split(' fill="#1b1b1f"/>').length - 1;
    const even = svg.split('stroke-width="4"').length - 1;
    expect(filled).toBeGreaterThan(100);
    expect(even).toBeGreaterThan(100);
    expect(filled + even).toBe(1000);
    expect(svg.length).toBeLessThan(SVG_MAX_BYTES);
  });

  it('export_svg gives pages of pen strokes that only fit without their widths, instead of refusing them', async () => {
    const { server, alice, agent } = await world();
    const boardId = await alice.board('Lecture');
    const { openBoard } = await import('../server/access.ts');
    const { boardSvg } = await import('../server/mcp-svg.ts');
    const style = { stroke: 'ink', fill: 'transparent', strokeWidth: 3, dash: 'solid', opacity: 1, fontSize: 24, fontFamily: 'sans', textAlign: 'left' };
    const letter = Array.from({ length: 25 }, (_, i) => [Math.round((i + 6 * Math.cos(i / 3)) * 100) / 100, Math.round(12 * Math.sin(i / 4) * 100) / 100]).flat();
    const els = Array.from({ length: 4200 }, (_, i) => ({
      id: `s${i}`, type: 'path', x: (i % 60) * 31.37, y: Math.floor(i / 60) * 41.13, w: 30, h: 24, rotation: 0, style, points: letter, highlighter: false,
      widths: Array.from({ length: 25 }, (_, k) => 0.6 + Math.round(400 * Math.sin((i + k) / 5) ** 2) / 1000),
    }));
    // What this is about: too large with outlines, small enough without.
    expect(boardSvg(els, 'Lecture').svg.length).toBeGreaterThan(SVG_MAX_BYTES);
    const access = openBoard(server.ctx, alice.principal(), boardId)!;
    for (let i = 0; i < els.length; i += 300) server.ctx.live.apply(access, els.slice(i, i + 300).map((el) => ({ t: 'put' as const, el })), 'test-peer');
    const out = await ok(agent, 'export_svg', { board_id: boardId });
    expect(out.elementCount).toBe(4200);
    expect(out.svg.length).toBeLessThan(SVG_MAX_BYTES);
    expect(out.svg.split('<path ').length - 1).toBe(4200);
  });

  it('export_svg falls back to the sans font for a fontFamily such as toString, and to defaults for other odd style values', async () => {
    const { server, alice, agent } = await world();
    const boardId = await alice.board('Odd styles');
    const made = await ok(agent, 'add_elements', {
      board_id: boardId,
      elements: [
        { type: 'text', x: 0, y: 0, text: 'Hello' },
        { type: 'rect', x: 0, y: 50, width: 100, height: 60, text: 'Box' },
        { type: 'note', x: 200, y: 0, text: 'Note' },
      ],
    });
    const [text, rect, note] = made.created.map((c: { id: string }) => c.id);
    const { openBoard } = await import('../server/access.ts');
    const access = openBoard(server.ctx, alice.principal(), boardId)!;
    // What any live editor may send: the server and the client keep such values (the client draws them as defaults).
    server.ctx.live.apply(
      access,
      [
        { t: 'set', id: text, props: { style: { fontFamily: 'toString' } } },
        { t: 'set', id: rect, props: { style: { fontFamily: 'constructor', stroke: { toString: 1 }, strokeWidth: { valueOf: 1 } } } },
        { t: 'set', id: note, props: { style: { fontFamily: '__proto__', fill: ['#ff0000'], opacity: '0.5' } } },
      ],
      'test-peer',
    );
    const out = await ok(agent, 'export_svg', { board_id: boardId });
    expect(out.elementCount).toBe(3);
    const sans = 'font-family="system-ui, -apple-system';
    expect(out.svg.split(sans)).toHaveLength(4);
    expect(out.svg).toContain('>Hello</tspan>');
    expect(out.svg).toContain('>Box</tspan>');
    expect(out.svg).toContain('stroke="#1b1b1f" stroke-width="2"');
    expect(out.svg).not.toContain('function');
    expect(out.svg).not.toContain('[object');
    // get_board reads the same elements without failing.
    expect((await ok(agent, 'get_board', { board_id: boardId })).elements).toHaveLength(3);
  });

  it('keeps to the caller\'s access: other people\'s boards are not found, viewers and read tokens cannot change', async () => {
    const { server, alice, agent } = await world();
    const bob = await signedIn(server, 'bob');
    const bobsBoard = await bob.board('Secret');
    for (const name of ['get_board', 'export_svg']) expect(await fails(agent, name, { board_id: bobsBoard })).toMatch(/no board/);
    expect(await fails(agent, 'add_elements', { board_id: bobsBoard, elements: [{ type: 'text', x: 0, y: 0, text: 'x' }] })).toMatch(/no board/);
    expect(await fails(agent, 'get_board', { board_id: '../../etc' })).toMatch(/no board/);

    // A board Bob shares with Alice as a viewer: readable, not changeable.
    const shared = await bob.board('Shared');
    addMember(bob, shared, alice, 'viewer');
    const read = await ok(agent, 'get_board', { board_id: shared });
    expect(read.board).toMatchObject({ role: 'viewer', canEdit: false, owner: 'bob' });
    expect(await fails(agent, 'add_elements', { board_id: shared, elements: [{ type: 'text', x: 0, y: 0, text: 'x' }] })).toMatch(/only view/);

    // A read-only token reads everything and changes nothing.
    const own = await alice.board('Mine');
    const { client: reader } = tokenClient(alice, 'read', 'reader');
    expect((await ok(reader, 'list_boards')).boards.every((b: any) => b.canEdit === false)).toBe(true);
    await ok(reader, 'get_board', { board_id: own });
    await ok(reader, 'export_svg', { board_id: own });
    const writes: [string, Record<string, unknown>][] = [
      ['create_board', { name: 'x' }],
      ['add_elements', { board_id: own, elements: [{ type: 'text', x: 0, y: 0, text: 'x' }] }],
      ['update_elements', { board_id: own, elements: [{ id: 'a', x: 1 }] }],
      ['delete_elements', { board_id: own, ids: ['a'] }],
      ['render_latex', { board_id: own, source: 'x', x: 0, y: 0 }],
      ['rename_board', { board_id: own, name: 'x' }],
      ['move_elements', { board_id: own, ids: ['a'], dx: 1, dy: 1 }],
      ['duplicate_elements', { board_id: own, ids: ['a'], dx: 1, dy: 1 }],
      ['reorder_elements', { board_id: own, ids: ['a'], to: 'front' }],
      ['undo', { board_id: own }],
      ['add_image', { board_id: own, svg: '<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>', x: 0, y: 0 }],
    ];
    for (const [name, args] of writes) expect(await fails(reader, name, args)).toMatch(/can only read/);
    // Deleting a board and sharing it are closed to read and to write tokens alike.
    const full: [string, Record<string, unknown>][] = [
      ['delete_board', { board_id: own, confirm_name: 'Mine' }],
      ['share_board', { board_id: own, action: 'show' }],
    ];
    for (const who of [reader, agent]) for (const [name, args] of full) expect(await fails(who, name, args)).toMatch(/full access/);
    expect(full.map(([name]) => name)).toEqual(MCP_FULL_TOOLS);
    // Those are exactly the tools outside MCP_READ_TOOLS, the list the account page describes tokens from,
    // and the tools' own annotations agree.
    expect([...writes, ...full].map(([name]) => name).sort()).toEqual(MCP_TOOLS.filter((name) => !MCP_READ_TOOLS.includes(name)).sort());
    for (const tool of TOOLS) expect([tool.name, tool.annotations.readOnlyHint]).toEqual([tool.name, MCP_READ_TOOLS.includes(tool.name)]);
    expect((await alice.get('/api/boards')).body.boards.map((b: any) => b.name).sort()).toEqual(['Mine', 'Shared']);
  });

  it('sends changes to the board\'s live stream at once, from the token', async () => {
    const { alice, agent, tokenId } = await world();
    const boardId = await alice.board('Live');
    const stream = await listen(alice, boardId, 'browser1');
    expect(stream.status).toBe(200);
    await stream.next('hello');
    const { created } = await ok(agent, 'add_elements', { board_id: boardId, elements: [{ type: 'rect', x: 1, y: 2, width: 3, height: 4 }] });
    const ops = await stream.next('ops');
    expect(ops.from).toBe(LIVE_MCP_PEER_PREFIX + tokenId);
    expect(ops.ops).toEqual([{ t: 'put', el: expect.objectContaining({ id: created[0].id, type: 'rect', x: 1, y: 2, w: 3, h: 4 }) }]);
    await ok(agent, 'update_elements', { board_id: boardId, elements: [{ id: created[0].id, stroke: 'red' }] });
    expect((await stream.next('ops')).ops).toEqual([{ t: 'set', id: created[0].id, props: { style: { stroke: '#e03131' } } }]);
    await ok(agent, 'delete_elements', { board_id: boardId, ids: [created[0].id] });
    expect((await stream.next('ops')).ops).toEqual([{ t: 'del', id: created[0].id }]);
  });

  it('render_latex is a tool error when the server has no LaTeX', async () => {
    const { alice, agent } = await world();
    const boardId = await alice.board();
    expect(await fails(agent, 'render_latex', { board_id: boardId, source: '\\begin{tikzpicture}\\draw (0,0)--(1,1);\\end{tikzpicture}', x: 0, y: 0 })).toMatch(
      /cannot compile LaTeX/,
    );
    expect(await fails(agent, 'render_latex', { board_id: boardId, source: 'x', y: 0 })).toMatch(/x must be a number/);
  });
});

const PDFLATEX = findPdflatex();

describe.skipIf(PDFLATEX === null)('render_latex with pdflatex', { timeout: 60_000 }, () => {
  it('compiles a figure, stores the PDF sealed on the board and places it as a PDF page image', async () => {
    const tmpRoot = await makeTempDir();
    const { server, alice, agent } = await world({ pdflatex: PDFLATEX! });
    configureLatex(server.ctx, { tmpRoot });
    if (!server.ctx.features.latex) return; // pdflatex is here but cannot run safely on this machine
    const boardId = await alice.board('Figures');
    const placed = await ok(agent, 'render_latex', {
      board_id: boardId,
      source: '\\begin{tikzpicture}\n\\draw[->] (0,0) -- (3,1) node[right] {$x^2$};\n\\end{tikzpicture}',
      x: 100,
      y: 50,
    });
    expect(placed).toMatchObject({ type: 'image', x: 100, y: 50 });
    expect(placed.pageWidthPt).toBeGreaterThan(80);
    expect(placed.width).toBeCloseTo((placed.pageWidthPt * 96) / 72, 1);
    expect(placed.height / placed.width).toBeCloseTo(placed.pageHeightPt / placed.pageWidthPt, 2);
    const els = await elementsOf(alice, boardId);
    expect(sanitizeElements(els)).toEqual(els);
    expect(els[0]).toMatchObject({ type: 'image', assetId: placed.assetId, page: 1, rotation: 0, style: { ...defaultPrefs(), opacity: 1 } });
    const board = await alice.get(`/api/boards/${boardId}`);
    expect(board.body.assets).toEqual([{ id: placed.assetId, name: 'LaTeX figure.pdf', mime: 'application/pdf', size: expect.any(Number) }]);
    const pdf = await alice.get(`/api/boards/${boardId}/assets/${placed.assetId}`);
    expect(pdf.bytes.subarray(0, 5).toString()).toBe('%PDF-');

    const sized = await ok(agent, 'render_latex', { board_id: boardId, source: '\\begin{tikzpicture}\\draw (0,0) circle (1);\\end{tikzpicture}', x: 0, y: 0, width: 300 });
    expect(sized.width).toBe(300);
    expect(sized.height / sized.width).toBeCloseTo(sized.pageHeightPt / sized.pageWidthPt, 3);
    // A circle's page is square: no blank space beside the figure.
    expect(sized.pageHeightPt).toBeCloseTo(sized.pageWidthPt, 1);

    expect(await fails(agent, 'render_latex', { board_id: boardId, source: '\\begin{tikzpicture}\\undefinedthing\\end{tikzpicture}', x: 0, y: 0 })).toMatch(
      /did not compile: .*Undefined control sequence/,
    );
    expect(await fails(agent, 'render_latex', { board_id: boardId, source: '\\input{/etc/passwd}', x: 0, y: 0 })).toMatch(/input/);
  });
});

// ================================================================ tokens

// ================================================================ seeing, measuring, undoing, arranging, managing

const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47];
const TINY_PDF = Buffer.from(
  '%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj\n' +
    '3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 100]/Contents 4 0 R>>endobj\n' +
    '4 0 obj<</Length 27>>stream\n1 0 0 rg 10 10 100 50 re f\nendstream endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n',
  'latin1',
);

/** A successful call that answers with a picture: [structuredContent, the PNG]. */
async function picture(client: Client, name: string, args: Record<string, unknown>): Promise<[any, Buffer]> {
  const result = await call(client, name, args);
  expect(result.isError, result.content[0].text).toBe(false);
  expect(schemaErrors(outputSchemas.get(name), result.structuredContent)).toEqual([]);
  expect(result.content[1]).toMatchObject({ type: 'image', mimeType: 'image/png' });
  const png = Buffer.from(result.content[1].data, 'base64');
  expect([...png.subarray(0, 4)]).toEqual(PNG_MAGIC);
  // IHDR: the size the result names.
  expect([png.readUInt32BE(16), png.readUInt32BE(20)]).toEqual([result.structuredContent.width, result.structuredContent.height]);
  return [result.structuredContent, png];
}

describe('MCP tools: real sizes and pictures', { timeout: 30_000 }, () => {
  it('returns the size the app lays text and formulas out at, and says when a label does not fit', async () => {
    const { alice, agent } = await world();
    const boardId = await alice.board('Sizes');
    const formula = '$\\frac{a^2 + b^2}{\\sqrt{c}}$';
    const added = await ok(agent, 'add_elements', {
      board_id: boardId,
      elements: [
        { type: 'text', x: 0, y: 0, text: formula },
        { type: 'text', x: 0, y: 200, text: 'Plain words' },
        { type: 'rect', x: 0, y: 400, width: 40, height: 30, text: 'A label far too long for this little box' },
        { type: 'rect', x: 0, y: 600, width: 300, height: 100, text: 'Fits' },
      ],
    });
    const [math, plain, tight, roomy] = added.created;
    // A formula is as wide as it is typeset, not as its LaTeX source is long.
    expect(math.width).toBeGreaterThan(20);
    expect(math.width).toBeLessThan(140);
    expect(math.height).toBeGreaterThan(30);
    expect(plain.width).toBeGreaterThan(90);
    expect(plain.width).toBeLessThan(170);
    expect(tight.textFits).toBe(false);
    expect('textFits' in roomy).toBe(false);
    // What is stored is what was returned, and get_board reports the same.
    const els = await elementsOf(alice, boardId);
    expect(els[0]).toMatchObject({ w: expect.closeTo(math.width, 1), h: expect.closeTo(math.height, 1) });
    const read = await ok(agent, 'get_board', { board_id: boardId });
    expect(read.elements[0]).toMatchObject({ width: math.width, height: math.height, z: 0 });
    expect(read.elements[2]).toMatchObject({ textFits: false, z: 2 });
    // A new text is measured again.
    const changed = await ok(agent, 'update_elements', { board_id: boardId, elements: [{ id: math.id, text: '$x$' }] });
    expect(changed.updated[0].width).toBeLessThan(math.width / 2);
  });

  it('get_board reads part of a board: by area, text, types, group and ids', async () => {
    const { alice, agent } = await world();
    const boardId = await alice.board('Filters');
    const added = await ok(agent, 'add_elements', {
      board_id: boardId,
      elements: [
        { type: 'rect', x: 0, y: 0, width: 100, height: 100, text: 'Alpha', group: 'g' },
        { type: 'ellipse', x: 200, y: 0, width: 100, height: 100, group: 'g' },
        { type: 'text', x: 0, y: 1000, text: 'Far away alpha' },
        { type: 'arrow', points: [[0, 2000], [100, 2000]] },
        { type: 'line', points: [[0, 2100], [100, 2100]] },
        { type: 'highlighter', points: [[0, 2200], [100, 2200]] },
      ],
    });
    const idOf = (i: number): string => added.created[i].id;
    const pick = async (filter: Record<string, unknown>) => {
      const out = await ok(agent, 'get_board', { board_id: boardId, ...filter });
      expect(out.elementCount).toBe(6);
      expect(out.matched).toBe(out.elements.length);
      return out;
    };
    expect((await pick({ area: { x: -10, y: -10, width: 150, height: 150 } })).elements.map((e: any) => e.id)).toEqual([idOf(0)]);
    expect((await pick({ text: 'ALPHA' })).elements.map((e: any) => e.id)).toEqual([idOf(0), idOf(2)]);
    expect((await pick({ types: ['arrow'] })).elements.map((e: any) => e.id)).toEqual([idOf(3)]);
    expect((await pick({ types: ['line'] })).elements.map((e: any) => e.id)).toEqual([idOf(3), idOf(4)]);
    expect((await pick({ types: ['highlighter', 'ellipse'] })).elements.map((e: any) => e.z)).toEqual([1, 5]);
    const group = (await elementsOf(alice, boardId))[0]!['group'] as string;
    const grouped = await pick({ group });
    expect(grouped.elements.map((e: any) => e.id)).toEqual([idOf(0), idOf(1)]);
    expect(grouped.matchedBounds).toEqual({ x: 0, y: 0, width: 300, height: 100 });
    expect((await pick({ ids: [idOf(4), 'nope'], text: 'alpha' })).elements).toEqual([]);
    expect((await pick({ text: 'alpha', area: { x: 0, y: 900, width: 500, height: 500 } })).elements.map((e: any) => e.id)).toEqual([idOf(2)]);
    const paged = await ok(agent, 'get_board', { board_id: boardId, types: ['line'], limit: 1 });
    expect([paged.matched, paged.elements.length, paged.nextOffset]).toEqual([2, 1, 1]);
    expect(await fails(agent, 'get_board', { board_id: boardId, types: ['circle'] })).toMatch(/types takes/);
    expect(await fails(agent, 'get_board', { board_id: boardId, area: { x: 0, y: 0, width: 0, height: 5 } })).toMatch(/above 0/);
  });

  it('render_board draws the board as a PNG: everything, an area, or framed on elements', async () => {
    const { alice, agent } = await world();
    const boardId = await alice.board('Picture');
    const added = await ok(agent, 'add_elements', {
      board_id: boardId,
      elements: [
        { type: 'rect', x: 0, y: 0, width: 400, height: 200, fill: 'light-blue', text: 'Energy $E = mc^2$' },
        { type: 'ellipse', x: 1000, y: 1000, width: 100, height: 100, fill: 'red' },
        { type: 'graph', x: 0, y: 400, equations: ['y = sin(x)'] },
      ],
    });
    const [whole, wholePng] = await picture(agent, 'render_board', { board_id: boardId });
    expect(whole.elementCount).toBe(3);
    expect(whole.boardElementCount).toBe(3);
    expect(Math.max(whole.width, whole.height)).toBe(1200);
    expect(whole.frame.x).toBeLessThan(0);
    expect(wholePng.length).toBeGreaterThan(2000);

    const [part] = await picture(agent, 'render_board', { board_id: boardId, area: { x: 0, y: 0, width: 400, height: 200 }, max_size: 400 });
    expect(part).toMatchObject({ frame: { x: 0, y: 0, width: 400, height: 200 }, width: 400, height: 200, scale: 1, elementCount: 1 });

    const [framed] = await picture(agent, 'render_board', { board_id: boardId, ids: [added.created[1].id, 'gone'], margin: 0, theme: 'dark', background: false });
    expect(framed.missing).toEqual(['gone']);
    expect(framed.elementCount).toBe(1);
    // A small area is enlarged, but only so far.
    expect(framed.scale).toBe(4);

    // A read-only token may look too.
    const { client: reader } = tokenClient(alice, 'read', 'reader');
    await picture(reader, 'render_board', { board_id: boardId, max_size: 200 });
    expect(await fails(agent, 'render_board', { board_id: boardId, area: { x: 0, y: 0, width: 1, height: 1 }, ids: ['a'] })).toMatch(/not both/);
    expect(await fails(agent, 'render_board', { board_id: boardId, max_size: 99999 })).toMatch(/max_size/);
    // An empty board still gives a picture.
    const [empty] = await picture(agent, 'render_board', { board_id: await alice.board('Empty') });
    expect(empty.elementCount).toBe(0);
  });

  it('adds pictures (SVG text, PNG, PDF) and opens the files on a board', async () => {
    const { alice, agent } = await world();
    const boardId = await alice.board('Files');
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="120" height="60"><script>alert(1)</script><rect width="120" height="60" fill="#e03131"/></svg>';
    const placed = await ok(agent, 'add_image', { board_id: boardId, svg, x: 10, y: 20, name: 'red.svg' });
    expect(placed).toMatchObject({ type: 'image', x: 10, y: 20, width: 120, height: 60, mime: 'image/svg+xml', naturalWidth: 120, naturalHeight: 60 });
    const wide = await ok(agent, 'add_image', { board_id: boardId, svg, x: 0, y: 200, width: 240, rotation: 90 });
    expect(wide).toMatchObject({ width: 240, height: 120 });
    const els = await elementsOf(alice, boardId);
    expect(sanitizeElements(els)).toEqual(els);
    expect(els[0]).toMatchObject({ type: 'image', assetId: placed.assetId, w: 120, h: 60 });
    expect(els[1]!['rotation']).toBeCloseTo(Math.PI / 2, 6);
    // The app can fetch the file.
    const fetched = await alice.send('GET', `/api/boards/${boardId}/assets/${placed.assetId}`);
    expect(fetched.status).toBe(200);

    // view_asset shows it as a PNG at the size asked for; render_board draws it in place.
    const [seen] = await picture(agent, 'view_asset', { board_id: boardId, element_id: placed.id, max_size: 240 });
    expect(seen).toMatchObject({ kind: 'image', name: 'red.svg', naturalWidth: 120, naturalHeight: 60, width: 120, height: 60 });
    const [drawn, png] = await picture(agent, 'render_board', { board_id: boardId, ids: [placed.id], margin: 0, max_size: 120 });
    expect(drawn.notShown).toEqual([]);
    // The middle pixel row of a red picture is not blank: the PNG is far from the size of an empty one.
    const [, blank] = await picture(agent, 'render_board', { board_id: boardId, area: { x: 5000, y: 5000, width: 120, height: 60 }, max_size: 120 });
    expect(png.equals(blank)).toBe(false);

    // A PDF: placed at its page size (1 pt = 4/3 units), viewable by page.
    const pdf = await ok(agent, 'add_image', { board_id: boardId, data: TINY_PDF.toString('base64'), x: 0, y: 600 });
    expect(pdf).toMatchObject({ mime: 'application/pdf', pages: 1 });
    expect(pdf.width).toBeCloseTo(200 * (4 / 3), 1);
    expect(pdf.height).toBeCloseTo(100 * (4 / 3), 1);
    expect((await elementsOf(alice, boardId))[2]).toMatchObject({ type: 'image', page: 1 });
    const [page] = await picture(agent, 'view_asset', { board_id: boardId, asset_id: pdf.assetId, max_size: 400 });
    expect(page).toMatchObject({ kind: 'pdf', page: 1, pages: 1, naturalWidth: 200, naturalHeight: 100, width: 400, height: 200 });
    expect(await fails(agent, 'view_asset', { board_id: boardId, asset_id: pdf.assetId, page: 3 })).toMatch(/no page 3/);
    const [withPdf] = await picture(agent, 'render_board', { board_id: boardId, ids: [pdf.id] });
    expect(withPdf.notShown).toEqual([]);

    // A text file comes back as text, in pieces.
    const text = `first line\n${'x'.repeat(25_000)}`;
    const put = await alice.send('PUT', `/api/boards/${boardId}/assets/notes1`, Buffer.from(text), { 'x-asset-name': 'notes.md', 'x-asset-mime': 'text/markdown' });
    expect(put.status).toBe(204);
    const first = await ok(agent, 'view_asset', { board_id: boardId, asset_id: 'notes1' });
    expect(first).toMatchObject({ kind: 'text', name: 'notes.md', textLength: text.length, nextOffset: 20_000 });
    expect(first.text.startsWith('first line\nxxx')).toBe(true);
    const rest = await ok(agent, 'view_asset', { board_id: boardId, asset_id: 'notes1', offset: first.nextOffset });
    expect([rest.text.length, rest.nextOffset]).toEqual([text.length - 20_000, null]);
    // Anything else: what it is, not what is in it.
    await alice.send('PUT', `/api/boards/${boardId}/assets/blob1`, Buffer.from([0, 1, 2, 3, 0, 255]), { 'x-asset-name': 'data.bin', 'x-asset-mime': 'application/octet-stream' });
    expect(await ok(agent, 'view_asset', { board_id: boardId, asset_id: 'blob1' })).toMatchObject({ kind: 'other', name: 'data.bin', size: 6 });

    expect(await fails(agent, 'view_asset', { board_id: boardId, asset_id: 'none' })).toMatch(/no file/);
    expect(await fails(agent, 'view_asset', { board_id: boardId })).toMatch(/element_id or asset_id/);
    expect(await fails(agent, 'add_image', { board_id: boardId, x: 0, y: 0 })).toMatch(/svg .* or as data/);
    expect(await fails(agent, 'add_image', { board_id: boardId, data: Buffer.from('hello').toString('base64'), x: 0, y: 0 })).toMatch(/not a picture/);
    expect(await fails(agent, 'add_image', { board_id: boardId, svg: 'just words', x: 0, y: 0 })).toMatch(/no <svg>/);
  });
});

describe('MCP tools: graphs, arranging and undo', { timeout: 30_000 }, () => {
  it('makes and changes the app\'s function graphs', async () => {
    const { alice, agent } = await world();
    const boardId = await alice.board('Graphs');
    const added = await ok(agent, 'add_elements', {
      board_id: boardId,
      elements: [
        {
          type: 'graph',
          x: 0,
          y: 0,
          title: 'Waves',
          equations: ['y = a*sin(x)', { equation: 'x^2 + y^2 = 9', color: 'red', dashed: true, label: 'circle' }],
          sliders: [{ name: 'a', value: 2, min: 0, max: 4 }],
          points: [{ x: 0, y: 0, label: 'O' }],
          window: { xMin: -5, xMax: 5, yMin: -4, yMax: 4 },
        },
      ],
    });
    expect(added.created[0]).toMatchObject({ type: 'graph', width: 420, height: 320 });
    const [stored] = (await elementsOf(alice, boardId)) as any[];
    expect(sanitizeElements([stored])).toEqual([stored]);
    expect(stored).toMatchObject({ type: 'graph', title: 'Waves', window: { xMin: -5, xMax: 5, yMin: -4, yMax: 4 } });
    expect(stored.curves.map((c: any) => c.kind)).toEqual(['function', 'implicit']);
    expect(stored.curves[1]).toMatchObject({ color: '#e03131', dashed: true, label: 'circle' });
    expect(stored.params).toEqual([{ name: 'a', value: 2, min: 0, max: 4, step: 0.1 }]);
    expect(stored.points).toHaveLength(1);

    const read = (await ok(agent, 'get_board', { board_id: boardId })).elements[0];
    expect(read.title).toBe('Waves');
    expect(read.equations).toHaveLength(2);
    expect(read.equations[0]).toMatch(/sin/);
    expect(read.sliders[0]).toMatchObject({ name: 'a', value: 2 });
    expect((await ok(agent, 'get_board', { board_id: boardId, text: 'sin(' })).matched).toBe(1);

    await ok(agent, 'update_elements', { board_id: boardId, elements: [{ id: stored.id, equations: ['y = x^2'], title: 'Parabola', width: 500 }] });
    const [changed] = (await elementsOf(alice, boardId)) as any[];
    expect(changed).toMatchObject({ title: 'Parabola', w: 500 });
    expect(changed.curves).toHaveLength(1);
    expect(changed.params).toEqual([]);
    // The window the call did not name stays.
    expect(changed.window).toEqual(stored.window);

    expect(await fails(agent, 'add_elements', { board_id: boardId, elements: [{ type: 'graph', x: 0, y: 0, equations: ['y = sin(x'] }] })).toMatch(/equations\[0\]/);
    expect(await fails(agent, 'add_elements', { board_id: boardId, elements: [{ type: 'rect', x: 0, y: 0, width: 5, height: 5, equations: ['y = x'] }] })).toMatch(/equations/);
    expect(await elementsOf(alice, boardId)).toHaveLength(1);
  });

  it('rotates, moves, copies and reorders elements and groups', async () => {
    const { alice, agent } = await world();
    const boardId = await alice.board('Arrange');
    const added = await ok(agent, 'add_elements', {
      board_id: boardId,
      elements: [
        { type: 'rect', id: 'a', x: 0, y: 0, width: 100, height: 50, rotation: 90, group: 'g' },
        { type: 'arrow', points: [[0, 100], [100, 100]], group: 'g' },
        { type: 'ellipse', x: 500, y: 500, width: 50, height: 50 },
        { type: 'text', x: 700, y: 700, text: 'top' },
      ],
    });
    const ids: string[] = added.created.map((c: any) => c.id);
    let els = (await elementsOf(alice, boardId)) as any[];
    expect(els[0].rotation).toBeCloseTo(Math.PI / 2, 6);
    expect((await ok(agent, 'get_board', { board_id: boardId })).elements[0].rotation).toBe(90);
    await ok(agent, 'update_elements', { board_id: boardId, elements: [{ id: ids[0], rotation: 0 }] });
    expect(((await elementsOf(alice, boardId)) as any[])[0].rotation).toBe(0);

    // The whole group moves as one, shapes and line points alike.
    const group = els[0].group as string;
    const moved = await ok(agent, 'move_elements', { board_id: boardId, group, dx: 1000, dy: -10 });
    expect(moved.moved.map((m: any) => [m.id, m.x, m.y])).toEqual([[ids[0], 1000, -10], [ids[1], 1000, 90]]);
    els = (await elementsOf(alice, boardId)) as any[];
    expect(els[1]).toMatchObject({ x: 1000, y: 90, points: [0, 0, 100, 0] });
    expect(els[2]).toMatchObject({ x: 500, y: 500 });

    // A copy of the group is a group of its own, on top, in the same order.
    const copied = await ok(agent, 'duplicate_elements', { board_id: boardId, group, dx: 0, dy: 300 });
    expect(copied.created.map((c: any) => [c.from, c.type, c.y])).toEqual([[ids[0], 'rect', 290], [ids[1], 'line', 390]]);
    els = (await elementsOf(alice, boardId)) as any[];
    expect(els).toHaveLength(6);
    expect(sanitizeElements(els)).toEqual(els);
    expect(els[4].group).toBe(els[5].group);
    expect(els[4].group).not.toBe(group);
    expect(new Set(els.map((e) => e.id)).size).toBe(6);

    // Order: front, back, one step, and next to another element.
    const order = async (): Promise<string[]> => ((await elementsOf(alice, boardId)) as any[]).map((e) => e.id).filter((id) => ids.includes(id));
    expect(await order()).toEqual([ids[0], ids[1], ids[2], ids[3]]);
    const back = await ok(agent, 'reorder_elements', { board_id: boardId, ids: [ids[3]], to: 'back' });
    expect(back.moved).toEqual([{ id: ids[3], z: 0 }]);
    expect(await order()).toEqual([ids[3], ids[0], ids[1], ids[2]]);
    await ok(agent, 'reorder_elements', { board_id: boardId, ids: [ids[3]], to: 'forward' });
    expect(await order()).toEqual([ids[0], ids[3], ids[1], ids[2]]);
    await ok(agent, 'reorder_elements', { board_id: boardId, ids: [ids[2]], to: 'backward' });
    expect(await order()).toEqual([ids[0], ids[3], ids[2], ids[1]]);
    await ok(agent, 'reorder_elements', { board_id: boardId, group, to: 'above', relative_to: ids[2] });
    expect(await order()).toEqual([ids[3], ids[2], ids[0], ids[1]]);
    await ok(agent, 'reorder_elements', { board_id: boardId, ids: [ids[1]], to: 'below', relative_to: ids[3] });
    expect(await order()).toEqual([ids[1], ids[3], ids[2], ids[0]]);
    const front = await ok(agent, 'reorder_elements', { board_id: boardId, ids: [ids[1], ids[3]], to: 'front' });
    expect(front.moved).toEqual([{ id: ids[1], z: 4 }, { id: ids[3], z: 5 }]);
    expect(await fails(agent, 'reorder_elements', { board_id: boardId, ids: [ids[0]], to: 'above' })).toMatch(/relative_to is required/);
    expect(await fails(agent, 'reorder_elements', { board_id: boardId, ids: [ids[0]], to: 'above', relative_to: ids[0] })).toMatch(/must not be one of/);
    expect(await fails(agent, 'move_elements', { board_id: boardId, dx: 1, dy: 1 })).toMatch(/Say which elements/);
    expect(await fails(agent, 'move_elements', { board_id: boardId, group: 'nope', dx: 1, dy: 1 })).toMatch(/no group/);
  });

  it('undo takes back the token\'s own changes, newest first', async () => {
    const { alice, agent } = await world();
    const boardId = await alice.board('Undo');
    const added = await ok(agent, 'add_elements', {
      board_id: boardId,
      elements: [
        { type: 'rect', x: 0, y: 0, width: 100, height: 100, text: 'one', group: 'g' },
        { type: 'ellipse', x: 200, y: 0, width: 100, height: 100, group: 'g' },
        { type: 'text', x: 0, y: 300, text: 'three' },
      ],
    });
    const original = await elementsOf(alice, boardId);
    const ids: string[] = added.created.map((c: any) => c.id);

    // A deletion comes back whole and in its place in the order.
    const group = original[0]!['group'] as string;
    expect((await ok(agent, 'delete_elements', { board_id: boardId, group })).deleted).toEqual([ids[0], ids[1]]);
    expect(await elementsOf(alice, boardId)).toHaveLength(1);
    const undone = await ok(agent, 'undo', { board_id: boardId });
    expect(undone.undone.map((u: any) => u.tool)).toEqual(['delete_elements']);
    expect(undone.available.map((u: any) => u.tool)).toEqual(['add_elements']);
    expect(await elementsOf(alice, boardId)).toEqual(original);

    // Changes, moves and reorders return to how things were; several steps at once.
    await ok(agent, 'update_elements', { board_id: boardId, elements: [{ id: ids[0], fill: 'red', text: 'changed', group: null }] });
    await ok(agent, 'move_elements', { board_id: boardId, ids: [ids[1], ids[2]], dx: 50, dy: 50 });
    await ok(agent, 'reorder_elements', { board_id: boardId, ids: [ids[2]], to: 'back' });
    await ok(agent, 'duplicate_elements', { board_id: boardId, ids: [ids[0]], dx: 10, dy: 10 });
    expect(await elementsOf(alice, boardId)).not.toEqual(original);
    const listed = await ok(agent, 'undo', { board_id: boardId, list: true });
    expect(listed.undone).toEqual([]);
    expect(listed.available.map((u: any) => u.tool)).toEqual(['duplicate_elements', 'reorder_elements', 'move_elements', 'update_elements', 'add_elements']);
    const back = await ok(agent, 'undo', { board_id: boardId, steps: 4 });
    expect(back.undone).toHaveLength(4);
    expect(await elementsOf(alice, boardId)).toEqual(original);

    // Another token's log is its own; what a person changed meanwhile is left alone.
    const { client: other } = tokenClient(alice, 'write', 'other');
    expect(await fails(other, 'undo', { board_id: boardId })).toMatch(/nothing to undo/);
    // The first change of all goes too, and then there is nothing left.
    expect((await ok(agent, 'undo', { board_id: boardId })).available).toEqual([]);
    expect(await elementsOf(alice, boardId)).toEqual([]);
    expect(await fails(agent, 'undo', { board_id: boardId })).toMatch(/nothing to undo/);
    expect(await fails(agent, 'undo', { board_id: boardId, steps: 0 })).toMatch(/steps/);
  });
});

describe('MCP tools: managing boards', () => {
  it('creates boards in an organization, by id or name', async () => {
    const { server, alice, agent } = await world();
    const org = createOrg(alice, 'Maths Dept');
    const listed = await ok(agent, 'list_boards');
    expect(listed.organizations).toEqual([{ id: org.id, name: 'Maths Dept', role: 'owner', canAddBoards: true }]);
    const byName = await ok(agent, 'create_board', { name: 'Shared plans', organization: 'maths dept' });
    expect(byName).toMatchObject({ name: 'Shared plans', organization: 'Maths Dept', role: 'owner' });
    const byId = await ok(agent, 'create_board', { name: 'More', organization: org.id });
    expect(byId.organization).toBe('Maths Dept');
    expect(accessOf(alice, byName.id)!.orgId).toBe(org.id);
    expect(await fails(agent, 'create_board', { name: 'x', organization: 'Physics' })).toMatch(/no organization "Physics".*Maths Dept/);

    // A plain member of an organization whose policy keeps boards to admins cannot add one.
    const bob = await signedIn(server, 'bob');
    const closed = createOrg(alice, 'Closed', { membersCreateBoards: false });
    addOrgMember(alice, closed, bob, 'member');
    const { client: bobAgent } = tokenClient(bob, 'write', 'bob agent');
    expect((await ok(bobAgent, 'list_boards')).organizations).toEqual([{ id: closed.id, name: 'Closed', role: 'member', canAddBoards: false }]);
    expect(await fails(bobAgent, 'create_board', { name: 'x', organization: 'Closed' })).toMatch(/admins/);
  });

  it('renames a board the caller manages', async () => {
    const { server, alice, agent } = await world();
    const boardId = await alice.board('Old name');
    const renamed = await ok(agent, 'rename_board', { board_id: boardId, name: '  New name ' });
    expect(renamed).toMatchObject({ id: boardId, name: 'New name' });
    expect((await alice.get('/api/boards')).body.boards[0].name).toBe('New name');
    expect(await fails(agent, 'rename_board', { board_id: boardId, name: '' })).toMatch(/1 to 120/);
    // An editor of someone else's board cannot.
    const bob = await signedIn(server, 'bob');
    const bobs = await bob.board('Bobs');
    addMember(bob, bobs, alice, 'editor');
    expect(await fails(agent, 'rename_board', { board_id: bobs, name: 'Mine now' })).toMatch(/owner/);
  });

  it('deletes a board only with a full token and the exact name', async () => {
    const { alice, agent } = await world();
    const { client: full } = tokenClient(alice, 'full', 'full');
    const boardId = await alice.board('Doomed');
    const keep = await alice.board('Keep');
    expect(await fails(agent, 'delete_board', { board_id: boardId, confirm_name: 'Doomed' })).toMatch(/full access/);
    expect(await fails(full, 'delete_board', { board_id: boardId, confirm_name: 'doomed' })).toMatch(/does not match.*"Doomed".*nothing was deleted/);
    expect(await fails(full, 'delete_board', { board_id: boardId })).toMatch(/does not match/);
    expect((await alice.get('/api/boards')).body.boards).toHaveLength(2);
    expect(await ok(full, 'delete_board', { board_id: boardId, confirm_name: 'Doomed' })).toEqual({ deleted: boardId, name: 'Doomed' });
    expect((await alice.get('/api/boards')).body.boards.map((b: any) => b.id)).toEqual([keep]);
    expect(await fails(full, 'get_board', { board_id: boardId })).toMatch(/no board/);
    // A full token still draws like a write token.
    await ok(full, 'add_elements', { board_id: keep, elements: [{ type: 'text', x: 0, y: 0, text: 'hi' }] });
    expect((await ok(full, 'list_boards')).boards[0].canEdit).toBe(true);
  });

  it('shares a board: members by username, links, and their removal', async () => {
    const { server, alice } = await world();
    const { client: full } = tokenClient(alice, 'full', 'full');
    const bob = await signedIn(server, 'bob');
    const boardId = await alice.board('Team');
    const start = await ok(full, 'share_board', { board_id: boardId, action: 'show' });
    expect(start).toMatchObject({ board: boardId, owner: 'alice', outsideSharing: true, members: [], links: [] });

    const invited = await ok(full, 'share_board', { board_id: boardId, action: 'invite', username: '@Bob', role: 'viewer' });
    expect(invited.members).toEqual([{ username: 'bob', role: 'viewer' }]);
    expect(accessOf(bob, boardId)!.role).toBe('viewer');
    expect((await ok(full, 'share_board', { board_id: boardId, action: 'set_role', username: 'bob', role: 'editor' })).members[0].role).toBe('editor');
    expect(accessOf(bob, boardId)!.role).toBe('editor');

    const linked = await ok(full, 'share_board', { board_id: boardId, action: 'create_link', role: 'viewer' });
    expect(linked.links).toHaveLength(1);
    expect(linked.link).toMatchObject({ id: linked.links[0].id, role: 'viewer' });
    // The link opens the board on this server.
    expect(linked.link.url.startsWith(`${server.base}/#s/`)).toBe(true);
    const guest = new Client(server, { link: linked.link.url.split('#s/')[1] });
    expect((await guest.get(`/api/boards/${boardId}`)).status).toBe(200);

    expect((await ok(full, 'share_board', { board_id: boardId, action: 'remove_link', link_id: linked.link.id })).links).toEqual([]);
    expect((await guest.get(`/api/boards/${boardId}`)).status).not.toBe(200);
    expect((await ok(full, 'share_board', { board_id: boardId, action: 'remove_member', username: 'bob' })).members).toEqual([]);
    expect(accessOf(bob, boardId)).toBeNull();

    expect(await fails(full, 'share_board', { board_id: boardId, action: 'invite', username: 'nobody', role: 'viewer' })).toMatch(/nobody with that username/);
    expect(await fails(full, 'share_board', { board_id: boardId, action: 'invite', username: 'bob' })).toMatch(/needs role/);
    expect(await fails(full, 'share_board', { board_id: boardId, action: 'remove_member', username: 'bob' })).toMatch(/not a member/);
    expect(await fails(full, 'share_board', { board_id: boardId, action: 'show', role: 'viewer' })).toMatch(/does not take role/);
    expect(await fails(full, 'share_board', { board_id: boardId, action: 'remove_link', link_id: 'nope' })).toMatch(/no link/);
    // Somebody else's board, even one they may edit, is not theirs to share.
    const bobs = await bob.board('Bobs');
    addMember(bob, bobs, alice, 'editor');
    expect(await fails(full, 'share_board', { board_id: bobs, action: 'create_link', role: 'viewer' })).toMatch(/owner/);
  });
});

describe('/api/tokens', () => {
  it('makes, lists and deletes tokens; the secret is shown once; a deleted token stops working', async () => {
    const server = await start();
    const alice = await signedIn(server);
    const made = await alice.send('POST', '/api/tokens', { name: ' Claude Code ', scope: 'write' });
    expect(made.status).toBe(201);
    expect(made.body.secret).toMatch(new RegExp(`^${TOKEN_PREFIX}[A-Za-z0-9_-]{43}$`));
    expect(made.body.token).toEqual({ id: expect.any(String), name: 'Claude Code', scope: 'write', createdAt: expect.any(Number), lastUsed: 0 });
    const agent = new Client(server, { bearer: made.body.secret });
    expect((await legacy(agent, 'ping')).status).toBe(200);

    const listed = await alice.get('/api/tokens');
    expect(listed.body.tokens).toHaveLength(1);
    expect(listed.body.tokens[0]).toMatchObject({ id: made.body.token.id, name: 'Claude Code', scope: 'write' });
    expect(listed.body.tokens[0].lastUsed).toBeGreaterThan(0);
    expect(JSON.stringify(listed.body)).not.toContain(made.body.secret);

    // A live stream opened with the token ends when the token is deleted.
    const boardId = await alice.board();
    const stream = await listen(agent, boardId, 'agentpeer');
    expect(stream.status).toBe(200);
    await stream.next('hello');

    expect(code(await agent.get('/api/tokens'))).toEqual([403, 'token_not_allowed']);
    expect(code(await agent.send('DELETE', `/api/tokens/${made.body.token.id}`))).toEqual([403, 'token_not_allowed']);
    expect(code(await alice.send('DELETE', '/api/tokens/nonexistent'))).toEqual([404, 'not_found']);
    const bob = await signedIn(server, 'bob');
    expect(code(await bob.send('DELETE', `/api/tokens/${made.body.token.id}`))).toEqual([404, 'not_found']);

    expect((await alice.send('DELETE', `/api/tokens/${made.body.token.id}`)).status).toBe(204);
    expect(await stream.next('access')).toEqual({ type: 'access', change: 'gone' });
    expect((await legacy(agent, 'ping')).status).toBe(401);
    expect((await alice.get('/api/tokens')).body.tokens).toEqual([]);
  });

  it('checks names, scopes and how many a user has, and needs the CSRF header', async () => {
    const server = await start();
    const alice = await signedIn(server);
    expect(code(await alice.send('POST', '/api/tokens', { name: '', scope: 'read' }))).toEqual([400, 'invalid']);
    expect(code(await alice.send('POST', '/api/tokens', { name: 'x'.repeat(61), scope: 'read' }))).toEqual([400, 'invalid']);
    expect(code(await alice.send('POST', '/api/tokens', { name: 'two\nlines', scope: 'read' }))).toEqual([400, 'invalid']);
    expect(code(await alice.send('POST', '/api/tokens', { name: 'x', scope: 'admin' }))).toEqual([400, 'invalid']);
    const noCsrf = new Client(server, { csrf: false });
    noCsrf.cookie = alice.cookie;
    expect((await noCsrf.send('POST', '/api/tokens', { name: 'x', scope: 'read' })).status).toBe(403);
    expect(code(await new Client(server).get('/api/tokens'))).toEqual([401, 'unauthenticated']);
    for (let i = 0; i < MAX_TOKENS_PER_USER; i++) expect((await alice.send('POST', '/api/tokens', { name: `t${i}`, scope: 'read' })).status).toBe(201);
    expect(code(await alice.send('POST', '/api/tokens', { name: 'one more', scope: 'read' }))).toEqual([413, 'quota']);
    const names = (await alice.get('/api/tokens')).body.tokens.map((t: any) => t.name);
    expect(names).toEqual(Array.from({ length: MAX_TOKENS_PER_USER }, (_, i) => `t${i}`));
  });

  it('makes full-access tokens: outside /api/mcp they reach what a write token reaches, no more', async () => {
    const server = await start();
    const alice = await signedIn(server);
    const made = await alice.send('POST', '/api/tokens', { name: 'trusted', scope: 'full' });
    expect(made.status).toBe(201);
    expect(made.body.token.scope).toBe('full');
    expect((await alice.get('/api/tokens')).body.tokens.map((t: any) => t.scope)).toEqual(['full']);
    const agent = new Client(server, { bearer: made.body.secret });
    const boardId = await alice.board('Kept');
    expect((await agent.send('PATCH', `/api/boards/${boardId}`, { name: 'Renamed' })).status).toBe(200);
    // Deleting and sharing stay inside the MCP tools, where they ask for the board's name and say what they did.
    expect(code(await agent.send('DELETE', `/api/boards/${boardId}`))).toEqual([403, 'token_not_allowed']);
    expect(code(await agent.get(`/api/boards/${boardId}/sharing`))).toEqual([403, 'token_not_allowed']);
    expect(code(await agent.send('POST', '/api/tokens', { name: 'more', scope: 'full' }))).toEqual([403, 'token_not_allowed']);
  });

  it('end with a password change and with a ban', async () => {
    const server = await start();
    const admin = await signedIn(server, 'admin');
    const alice = await signedIn(server, 'alice');
    const { client: agent } = tokenClient(alice);
    expect((await legacy(agent, 'ping')).status).toBe(200);
    expect((await alice.send('POST', '/api/password', { currentPassword: PASSWORD, newPassword: 'another long password' })).status).toBe(204);
    expect((await legacy(agent, 'ping')).status).toBe(401);

    const bob = await signedIn(server, 'bob');
    const { client: bobAgent } = tokenClient(bob);
    expect((await legacy(bobAgent, 'ping')).status).toBe(200);
    const ban = await admin.send('POST', `/api/admin/users/${bob.userId()}/ban`, { reason: 'test' });
    expect(ban.status, JSON.stringify(ban.body)).toBe(200);
    expect((await legacy(bobAgent, 'ping')).status).toBe(401);
  });
});

describe('the how-to', () => {
  it('names the endpoint, the header and a claude mcp add command with a placeholder token', () => {
    const text = mcpHowTo('https://board.example.com/api/mcp');
    expect(text).toContain('Authorization: Bearer <your token>');
    expect(text).toContain('claude mcp add --transport http quickwb https://board.example.com/api/mcp --header "Authorization: Bearer <your token>"');
  });
});
