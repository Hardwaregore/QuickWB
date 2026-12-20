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
import { MAX_TOKENS_PER_USER, MCP_PROTOCOL_VERSIONS, MCP_READ_TOOLS, MCP_TOOLS, TOKEN_PREFIX, mcpHowTo } from '../server/protocol-mcp.ts';
import { TOOLS } from '../server/mcp-tools.ts';
import { createShape, createText, relayout, styleForTool, defaultPrefs } from '../src/core/elements';
import { sanitizeElements } from '../src/core/serialize';
import type { ShapeElement } from '../src/core/types';
import { accessOf, addMember, Client, code, makeTempDir, onCleanup, PASSWORD, signedIn, start, tokenClient, type Harness, type Reply } from './serverhelpers';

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
    expect(none.headers.get('www-authenticate')).toBe('Bearer realm="QuickWB"');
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
    expect(result._meta['io.modelcontextprotocol/serverInfo']).toMatchObject({ name: 'quickwb' });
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
    expect(readOnly).toEqual(['list_boards', 'get_board', 'export_svg']);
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
    expect(withData.body.result.structuredContent).toEqual({ boards: [] });
    const without = await legacy(agent, 'tools/call', { name: 'list_boards', arguments: {} });
    expect(without.body.result.structuredContent).toBeUndefined();
    expect(JSON.parse(without.body.result.content[0].text.split('\n').slice(1).join('\n'))).toEqual({ boards: [] });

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
    expect(await ok(agent, 'list_boards')).toEqual({ boards: [] });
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
    const note = relayout({ ...createShape('note', { x: 300, y: 300, w: 200, h: 200 }, styleForTool(style, 1, 'note')), text: byRef(3).text } as ShapeElement);
    expect(byRef(3)).toEqual({ ...note, id: byRef(3).id });
    expect(byRef(3).h).toBeGreaterThan(200);
    const textStyle = { ...styleForTool(style, 1, 'text'), fontSize: 32, fontFamily: 'serif' as const, textAlign: 'center' as const, stroke: '#2f9e44' };
    expect(byRef(4)).toEqual({ ...createText({ x: 0, y: 600 }, 'Hello\nworld', textStyle), id: byRef(4).id });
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
    expect(after[1]).toEqual({ ...createText({ x: 0, y: 100 }, 'Hello there', textStyle), id: text });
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
    ];
    for (const [name, args] of writes) expect(await fails(reader, name, args)).toMatch(/can only read/);
    // Those are exactly the tools outside MCP_READ_TOOLS, the list the account page describes tokens from,
    // and the tools' own annotations agree.
    expect(writes.map(([name]) => name).sort()).toEqual(MCP_TOOLS.filter((name) => !MCP_READ_TOOLS.includes(name)).sort());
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
