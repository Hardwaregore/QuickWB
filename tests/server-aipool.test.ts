/**
 * Pooled API keys and the AI proxy (server/aipool.ts, protocol-ai.ts, spec
 * 7.4): the key routes and who may use them, every refusal of the proxy, the
 * relay of streaming and JSON replies, what each request is booked at,
 * spending limits over the three windows, admission under concurrency, and
 * that reservations never leak and keys never show.
 *
 * Nothing here reaches the real API: the upstream is a fake fetch
 * (ApiOptions.fetch) and the keys are obviously fake ('sk-ant-test-...').
 */
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { checkRequest, priceOf, STALE_RESERVATION_MS, UPSTREAM_LIMITS, usageCost, worstCase } from '../server/aipool.ts';
import {
  AI_BOARD_HEADER,
  AI_MAX_PARALLEL,
  AI_MAX_TOKENS,
  AI_MODELS,
  AI_ORG_HEADER,
  AI_TOOL_HEADER,
  MAX_KEYS_PER_ORG,
  type SpendLimits,
} from '../server/protocol-ai.ts';
import {
  addOrgMember,
  Client,
  code,
  createOrg,
  DAY,
  moveToOrg,
  signedIn,
  start,
  tokenClient,
  type Harness,
  type Reply,
  type TestOrg,
} from './serverhelpers.ts';

const UPSTREAM = 'http://upstream.test';
const KEY_A = 'sk-ant-test-aaaaaaaaaaaaaaaaaaaa1111';
const KEY_B = 'sk-ant-test-bbbbbbbbbbbbbbbbbbbb2222';
const WIDE_LIMITS: SpendLimits = { dailyCents: 100_000, weeklyCents: 100_000, monthlyCents: 100_000 };
const MICROS_PER_CENT = 10_000;

// ---- the fake upstream

interface Call {
  readonly url: string;
  readonly headers: Record<string, string>;
  readonly body: any;
  readonly raw: string;
  readonly signal: AbortSignal;
}

type Answer = (call: Call) => Response | Promise<Response>;

/** Records every upstream request and answers it with the next queued answer (else `fallback`). */
class FakeUpstream {
  readonly calls: Call[] = [];
  readonly queue: Answer[] = [];
  fallback: Answer = () => jsonReply(usage(100, 50));

  readonly fetch = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const raw = typeof init?.body === 'string' ? init.body : '';
    const call: Call = {
      url: String(input),
      headers: { ...(init?.headers as Record<string, string>) },
      body: raw ? JSON.parse(raw) : null,
      raw,
      signal: init!.signal!,
    };
    this.calls.push(call);
    if (call.signal.aborted) throw new DOMException('aborted', 'AbortError');
    return (this.queue.shift() ?? this.fallback)(call);
  }) as typeof fetch;
}

function usage(input: number, output: number, more: Record<string, unknown> = {}): Record<string, unknown> {
  return { input_tokens: input, output_tokens: output, ...more };
}

function jsonReply(use: Record<string, unknown>, model = 'claude-opus-5-5', status = 200): Response {
  const body = { id: 'msg_test', type: 'message', role: 'assistant', model, content: [{ type: 'text', text: 'Hi' }], usage: use };
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', 'request-id': 'req_test' } });
}

const sse = (type: string, data: unknown): string => `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;

/** A reply whose body the test writes piece by piece; it errors like a real one when the request is aborted. */
function heldStream(call: Call, type = 'text/event-stream; charset=utf-8'): {
  response: Response;
  send(text: string): void;
  sendBytes(bytes: Uint8Array): void;
  close(): void;
  cancelled: () => boolean;
} {
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  let cancelled = false;
  const stream = new ReadableStream<Uint8Array>({
    start(c) {
      controller = c;
    },
    cancel() {
      cancelled = true;
    },
  });
  call.signal.addEventListener('abort', () => {
    try {
      controller.error(new DOMException('aborted', 'AbortError'));
    } catch {
      // Already closed.
    }
  });
  return {
    response: new Response(stream, { status: 200, headers: { 'content-type': type } }),
    send: (text) => controller.enqueue(new TextEncoder().encode(text)),
    sendBytes: (bytes) => controller.enqueue(new Uint8Array(bytes)),
    close: () => controller.close(),
    cancelled: () => cancelled,
  };
}

/** A streamed reply that is held open until the test ends it. */
function holdNext(upstream: FakeUpstream, type?: string): Promise<ReturnType<typeof heldStream> & { call: Call }> {
  return new Promise((resolve) => {
    upstream.queue.push((call) => {
      const held = heldStream(call, type);
      resolve({ ...held, call });
      return held.response;
    });
  });
}

/** A 1 x 1 GIF: a real image, but one whose size the proxy does not read. */
const GIF = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64').toString('base64');

/** A JPEG whose frame is 8000 x 8000 but whose bytes 12..23 read as a PNG IHDR of 1 x 1. */
const FAKE_PNG_JPEG = (() => {
  const app0 = Buffer.alloc(24);
  app0.writeUInt16BE(0xffe0, 0);
  app0.writeUInt16BE(22, 2);
  const sof = Buffer.from([0xff, 0xc0, 0x00, 0x11, 0x08, 0x1f, 0x40, 0x1f, 0x40, 0x03, 1, 0x11, 0, 2, 0x11, 1, 3, 0x11, 1]);
  const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8]), app0, sof, Buffer.from([0xff, 0xd9])]);
  jpeg.write('IHDR', 12, 'latin1');
  jpeg.writeUInt32BE(1, 16);
  jpeg.writeUInt32BE(1, 20);
  return jpeg.toString('base64');
})();

const MESSAGE_START = (model: string, use: Record<string, unknown>) => ({
  type: 'message_start',
  message: { id: 'msg_test', type: 'message', role: 'assistant', model, content: [], usage: use },
});

// ---- setup

interface World {
  readonly server: Harness;
  readonly upstream: FakeUpstream;
  readonly clock: { now: number };
  readonly alice: Client; // org owner, shares KEY_A
  readonly bob: Client; // member
  readonly carol: Client; // org admin
  readonly dave: Client; // not a member
  readonly org: TestOrg;
}

async function world(): Promise<World> {
  const clock = { now: Date.UTC(2026, 0, 1) };
  const upstream = new FakeUpstream();
  const server = await start({ fetch: upstream.fetch, aiUpstream: UPSTREAM, now: () => clock.now, sessionTtlMs: 400 * DAY });
  const alice = await signedIn(server, 'alice');
  const bob = await signedIn(server, 'bob');
  const carol = await signedIn(server, 'carol');
  const dave = await signedIn(server, 'dave');
  const org = createOrg(alice, 'Acme');
  addOrgMember(alice, org, bob, 'member');
  addOrgMember(alice, org, carol, 'admin');
  return { server, upstream, clock, alice, bob, carol, dave, org };
}

async function addKey(client: Client, org: TestOrg, apiKey = KEY_A, limits: SpendLimits = WIDE_LIMITS, label = 'Shared key'): Promise<string> {
  const reply = await client.send('POST', `/api/orgs/${org.id}/keys`, { label, apiKey, limits });
  expect(reply.status).toBe(201);
  return reply.body.id as string;
}

const REQUEST = {
  model: 'claude-opus-5-5',
  max_tokens: 100,
  messages: [{ role: 'user', content: 'Hello' }],
};

function ask(client: Client, org: TestOrg, body: unknown = REQUEST, headers: Record<string, string> = {}): Promise<Reply> {
  return client.send('POST', '/api/ai/v1/messages', body, { [AI_ORG_HEADER]: org.id, [AI_TOOL_HEADER]: 'solve', ...headers });
}

/** The proxy's own refusal: status and Anthropic error type. */
const refusal = (reply: Reply): [number, string] => [reply.status, reply.body?.type === 'error' ? reply.body.error?.type : `not anthropic: ${JSON.stringify(reply.body)}`];

interface UsageRow {
  key_id: string;
  user_id: string;
  at: number;
  micros: number;
  model: string;
  tool: string;
  pending: number;
}

const rows = (server: Harness): UsageRow[] => server.ctx.db.prepare('SELECT key_id, user_id, at, micros, model, tool, pending FROM ai_usage ORDER BY id').all() as unknown as UsageRow[];

async function until(test: () => boolean, ms = 3000): Promise<void> {
  const end = Date.now() + ms;
  while (!test()) {
    if (Date.now() > end) throw new Error('Timed out waiting.');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

/** The worst case the proxy reserves for this body. */
function worstOf(body: unknown): number {
  return worstCase(checkRequest(Buffer.from(JSON.stringify(body), 'utf8')));
}

// ---- tests

describe('pooled keys', () => {
  it('adds, lists, updates and deletes keys with the right people only', async () => {
    const { server, alice, bob, carol, dave, org } = await world();
    // Default limits must all be numbers.
    for (const limits of [{ dailyCents: null, weeklyCents: 1, monthlyCents: 1 }, { dailyCents: 1, weeklyCents: 1 }, { dailyCents: -1, weeklyCents: 1, monthlyCents: 1 }, null]) {
      expect(code(await alice.send('POST', `/api/orgs/${org.id}/keys`, { label: 'x', apiKey: KEY_A, limits }))).toEqual([400, 'invalid']);
    }
    expect(code(await alice.send('POST', `/api/orgs/${org.id}/keys`, { label: '', apiKey: KEY_A, limits: WIDE_LIMITS }))).toEqual([400, 'invalid']);
    expect(code(await alice.send('POST', `/api/orgs/${org.id}/keys`, { label: 'x', apiKey: 'bad key with spaces', limits: WIDE_LIMITS }))).toEqual([400, 'invalid']);
    expect(code(await dave.send('POST', `/api/orgs/${org.id}/keys`, { label: 'x', apiKey: KEY_A, limits: WIDE_LIMITS }))).toEqual([404, 'not_found']);

    const limits = { dailyCents: 100, weeklyCents: 500, monthlyCents: 1000 };
    const added = await alice.send('POST', `/api/orgs/${org.id}/keys`, { label: 'Alice key', apiKey: KEY_A, limits });
    expect(added.status).toBe(201);
    expect(added.body).toMatchObject({
      label: 'Alice key',
      mine: true,
      enabled: true,
      hint: '1111',
      limits,
      you: { enabled: true, limits, spent: { day: 0, week: 0, month: 0 } },
      total: { day: 0, week: 0, month: 0 },
      owner: { id: alice.userId(), username: 'alice' },
    });
    const keyId = added.body.id as string;
    const bobKey = await addKey(bob, org, KEY_B, limits, 'Bob key');

    // A member sees the keys granted to them, but not the totals of others' keys.
    const seen = await bob.get(`/api/orgs/${org.id}/keys`);
    expect(seen.status).toBe(200);
    expect(seen.body.keys.map((k: { id: string }) => k.id)).toEqual([keyId, bobKey]);
    expect(seen.body.keys[0]).toMatchObject({ mine: false, total: null });
    expect(seen.body.keys[1]).toMatchObject({ mine: true, total: { day: 0 } });
    expect(seen.body.pool).toMatchObject({
      orgId: org.id,
      keys: 2,
      limits: { dailyCents: 200, weeklyCents: 1000, monthlyCents: 2000 },
      available: true,
      tools: ['solve', 'handwriting', 'annotate', 'figures'],
    });
    // A key whose grant is off is not listed for that member (an admin still sees it).
    expect((await alice.send('PUT', `/api/orgs/${org.id}/keys/${keyId}/grants/${bob.userId()}`, { enabled: false, limits: null })).status).toBe(200);
    expect((await bob.get(`/api/orgs/${org.id}/keys`)).body.keys.map((k: { id: string }) => k.id)).toEqual([bobKey]);
    expect((await carol.get(`/api/orgs/${org.id}/keys`)).body.keys).toHaveLength(2);
    expect(code(await dave.get(`/api/orgs/${org.id}/keys`))).toEqual([404, 'not_found']);

    // Only the owner changes a key.
    expect(code(await bob.send('PATCH', `/api/orgs/${org.id}/keys/${keyId}`, { enabled: false }))).toEqual([403, 'forbidden']);
    expect(code(await carol.send('PATCH', `/api/orgs/${org.id}/keys/${keyId}`, { enabled: false }))).toEqual([403, 'forbidden']);
    expect(code(await alice.send('PATCH', `/api/orgs/${org.id}/keys/${keyId}`, { limits: { ...limits, monthlyCents: null } }))).toEqual([400, 'invalid']);
    const patched = await alice.send('PATCH', `/api/orgs/${org.id}/keys/${keyId}`, {
      label: 'Renamed',
      apiKey: 'sk-ant-test-replaced-key-9999',
      limits: { dailyCents: 1, weeklyCents: 2, monthlyCents: 3 },
      enabled: false,
    });
    expect(patched.status).toBe(200);
    expect(patched.body).toMatchObject({ label: 'Renamed', hint: '9999', enabled: false, limits: { dailyCents: 1, weeklyCents: 2, monthlyCents: 3 } });

    // Deleting: the owner or an org admin; a plain member cannot.
    expect(code(await bob.send('DELETE', `/api/orgs/${org.id}/keys/${keyId}`))).toEqual([403, 'forbidden']);
    expect((await carol.send('DELETE', `/api/orgs/${org.id}/keys/${keyId}`)).status).toBe(204);
    expect((await bob.send('DELETE', `/api/orgs/${org.id}/keys/${bobKey}`)).status).toBe(204);
    expect(code(await alice.send('DELETE', `/api/orgs/${org.id}/keys/${keyId}`))).toEqual([404, 'not_found']);
    expect(server.ctx.db.prepare('SELECT COUNT(*) AS n FROM org_keys').get()).toEqual({ n: 0 });
  });

  it('keeps every id under its organization (no IDOR) and refuses access tokens', async () => {
    const { server, alice, bob, dave, org } = await world();
    const keyId = await addKey(alice, org);
    // dave runs an organization of his own.
    const other = createOrg(dave, 'Other');
    const daveKey = await addKey(dave, other, KEY_B);
    expect(code(await dave.send('DELETE', `/api/orgs/${other.id}/keys/${keyId}`))).toEqual([404, 'not_found']);
    expect(code(await dave.send('PATCH', `/api/orgs/${other.id}/keys/${keyId}`, { enabled: false }))).toEqual([404, 'not_found']);
    expect(code(await dave.get(`/api/orgs/${other.id}/keys/${keyId}/grants`))).toEqual([404, 'not_found']);
    expect(code(await dave.send('PUT', `/api/orgs/${other.id}/keys/${keyId}/grants/${dave.userId()}`, { enabled: true, limits: null }))).toEqual([
      404,
      'not_found',
    ]);
    expect(code(await alice.send('DELETE', `/api/orgs/${org.id}/keys/${daveKey}`))).toEqual([404, 'not_found']);
    // Grants name active members of the key's organization only.
    expect(code(await alice.send('PUT', `/api/orgs/${org.id}/keys/${keyId}/grants/${dave.userId()}`, { enabled: true, limits: null }))).toEqual([
      404,
      'user_not_found',
    ]);
    const erin = await signedIn(server, 'erin');
    addOrgMember(alice, org, erin, 'member', { status: 'invited' });
    expect(code(await alice.send('PUT', `/api/orgs/${org.id}/keys/${keyId}/grants/${erin.userId()}`, { enabled: true, limits: null }))).toEqual([
      404,
      'user_not_found',
    ]);
    expect(server.ctx.db.prepare('SELECT COUNT(*) AS n FROM org_key_grants').get()).toEqual({ n: 0 });
    // Grants: the key's owner only.
    expect(code(await bob.get(`/api/orgs/${org.id}/keys/${keyId}/grants`))).toEqual([403, 'forbidden']);
    expect(code(await bob.send('PUT', `/api/orgs/${org.id}/keys/${keyId}/grants/${bob.userId()}`, { enabled: true, limits: WIDE_LIMITS }))).toEqual([
      403,
      'forbidden',
    ]);
    // No access tokens on any of these routes.
    const token = tokenClient(alice).client;
    expect(code(await token.get(`/api/orgs/${org.id}/keys`))).toEqual([403, 'token_not_allowed']);
    expect(code(await token.get(`/api/ai/pool?org=${org.id}`))).toEqual([403, 'token_not_allowed']);
    expect(code(await token.send('DELETE', `/api/orgs/${org.id}/keys/${keyId}`))).toEqual([403, 'token_not_allowed']);
  });

  it('lists one grant per active member and sets them', async () => {
    const { alice, bob, carol, org } = await world();
    const keyId = await addKey(alice, org, KEY_A, { dailyCents: 10, weeklyCents: 20, monthlyCents: 30 });
    const custom = { dailyCents: 500, weeklyCents: null, monthlyCents: 9000 };
    expect(code(await alice.send('PUT', `/api/orgs/${org.id}/keys/${keyId}/grants/${bob.userId()}`, { enabled: true }))).toEqual([400, 'invalid']);
    const set = await alice.send('PUT', `/api/orgs/${org.id}/keys/${keyId}/grants/${bob.userId()}`, { enabled: true, limits: custom });
    expect(set.status).toBe(200);
    expect(set.body).toMatchObject({ user: { id: bob.userId() }, enabled: true, custom: true, limits: custom, spent: { day: 0, week: 0, month: 0 } });
    await alice.send('PUT', `/api/orgs/${org.id}/keys/${keyId}/grants/${carol.userId()}`, { enabled: false, limits: null });
    const list = await alice.get(`/api/orgs/${org.id}/keys/${keyId}/grants`);
    expect(list.status).toBe(200);
    const byUser = new Map(list.body.grants.map((g: { user: { id: string } }) => [g.user.id, g]));
    expect(list.body.grants).toHaveLength(3);
    expect(byUser.get(alice.userId())).toMatchObject({ enabled: true, custom: false, limits: { dailyCents: 10, weeklyCents: 20, monthlyCents: 30 } });
    expect(byUser.get(bob.userId())).toMatchObject({ enabled: true, custom: true, limits: custom });
    expect(byUser.get(carol.userId())).toMatchObject({ enabled: false, custom: false });
    // Back to the defaults.
    const reset = await alice.send('PUT', `/api/orgs/${org.id}/keys/${keyId}/grants/${bob.userId()}`, { enabled: true, limits: null });
    expect(reset.body).toMatchObject({ custom: false, limits: { dailyCents: 10 } });
    // Bob's pool shows what this key grants him.
    const pool = await bob.get(`/api/ai/pool?org=${org.id}`);
    expect(pool.body).toMatchObject({ keys: 1, limits: { dailyCents: 10, weeklyCents: 20, monthlyCents: 30 }, available: true });
    expect(code(await bob.get('/api/ai/pool'))).toEqual([400, 'invalid']);
  });

  it('caps the keys of one organization', async () => {
    const { server, alice, org } = await world();
    for (let i = 0; i < MAX_KEYS_PER_ORG; i++) {
      server.ctx.db
        .prepare("INSERT INTO org_keys (id, org_id, owner_id, hint, enabled, limits, created_at, label, api_key) VALUES (?, ?, ?, 'x', 1, '{}', 0, x'00', x'00')")
        .run(`k${i}`, org.id, alice.userId());
    }
    expect(code(await alice.send('POST', `/api/orgs/${org.id}/keys`, { label: 'one more', apiKey: KEY_A, limits: WIDE_LIMITS }))).toEqual([409, 'too_many']);
  });

  it('never shows a key or its label again, and never stores them readable', async () => {
    const { server, alice, bob, carol, org } = await world();
    const label = 'Label-ZQX-secret';
    const keyId = await addKey(alice, org, KEY_A, WIDE_LIMITS, label);
    await ask(bob, org);
    const replies = [
      await alice.get(`/api/orgs/${org.id}/keys`),
      await bob.get(`/api/orgs/${org.id}/keys`),
      await carol.get(`/api/orgs/${org.id}/keys`),
      await alice.get(`/api/orgs/${org.id}/keys/${keyId}/grants`),
      await alice.send('PATCH', `/api/orgs/${org.id}/keys/${keyId}`, { enabled: true }),
      await bob.get(`/api/ai/pool?org=${org.id}`),
    ];
    for (const reply of replies) expect(reply.bytes.toString('utf8')).not.toContain('aaaaaaaaaaaaaaaaaaaa');
    server.ctx.db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get();
    for (const file of await readdir(server.dir)) {
      const bytes = await readFile(join(server.dir, file));
      expect(bytes.includes(Buffer.from(KEY_A)), file).toBe(false);
      expect(bytes.includes(Buffer.from('aaaaaaaaaaaaaaaaaaaa')), file).toBe(false);
      expect(bytes.includes(Buffer.from(label)), file).toBe(false);
    }
  });
});

describe('the proxy refuses', () => {
  it('requests that are not allowed, before anything goes upstream', async () => {
    const { upstream, alice, bob, org } = await world();
    await addKey(alice, org);
    const bad = (body: unknown): Promise<Reply> => ask(bob, org, body);
    const cases: unknown[] = [
      { ...REQUEST, mcp_servers: [{ type: 'url', url: 'https://example.test' }] },
      { ...REQUEST, container: 'c' },
      { ...REQUEST, service_tier: 'priority' },
      { ...REQUEST, speed: 'fast' },
      { ...REQUEST, inference_geo: 'us' },
      { ...REQUEST, temperature: 0.5 },
      { ...REQUEST, model: 'claude-opus-4-8' },
      { ...REQUEST, model: 'toString' },
      { ...REQUEST, max_tokens: AI_MAX_TOKENS + 1 },
      { ...REQUEST, max_tokens: 0 },
      { model: REQUEST.model, messages: REQUEST.messages },
      { ...REQUEST, messages: [] },
      { ...REQUEST, tools: [{ type: 'web_search_20250305', name: 'web_search' }] },
      { ...REQUEST, tools: [{ type: 'code_execution_20250825', name: 'code_execution' }] },
      { ...REQUEST, tools: [{ name: 'x', input_schema: { type: 'object' }, defer_loading: true }] },
      { ...REQUEST, tools: [{ name: 'x' }] },
      { ...REQUEST, messages: [{ role: 'user', content: [{ type: 'image', source: { type: 'url', url: 'https://example.test/a.png' } }] }] },
      { ...REQUEST, messages: [{ role: 'user', content: [{ type: 'image', source: { type: 'file', file_id: 'file_1' } }] }] },
      { ...REQUEST, messages: [{ role: 'user', content: [{ type: 'document', source: { type: 'file', file_id: 'file_1' } }] }] },
      { ...REQUEST, messages: [{ role: 'user', content: [{ type: 'document', source: { type: 'url', url: 'https://example.test/a.pdf' } }] }] },
      { ...REQUEST, messages: [{ role: 'user', content: [{ type: 'container_upload', file_id: 'file_1' }] }] },
      { ...REQUEST, messages: [{ role: 'assistant', content: [{ type: 'server_tool_use', id: 'x', name: 'web_search', input: {} }] }] },
      {
        ...REQUEST,
        messages: [{ role: 'user', content: [{ type: 'tool_result', tool_use_id: 't', content: [{ type: 'image', source: { type: 'url', url: 'x' } }] }] }],
      },
      { ...REQUEST, system: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: '' } }] },
      { ...REQUEST, output_config: { effort: 'low', extra: 1 } },
      { ...REQUEST, metadata: { user_id: 'u', other: 1 } },
      { ...REQUEST, fallbacks: [{ model: 'claude-opus-4-8' }] },
      { ...REQUEST, fallbacks: [{ model: 'claude-sonnet-5-5', speed: 'fast' }] },
      { ...REQUEST, fallbacks: [{ model: 'claude-sonnet-5-5', max_tokens: AI_MAX_TOKENS + 1 }] },
      { ...REQUEST, fallbacks: 'everything' },
      [REQUEST],
      // Content whose cost cannot be bounded from the body: a PDF (pages are billed as images and
      // text, far more tokens than bytes), and images whose size the header does not give.
      { ...REQUEST, messages: [{ role: 'user', content: [{ type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: 'JVBERi0xLjQK' } }] }] },
      { ...REQUEST, messages: [{ role: 'user', content: [{ type: 'image', source: { type: 'base64', media_type: 'image/gif', data: GIF } }] }] },
      { ...REQUEST, messages: [{ role: 'user', content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: GIF } }] }] },
      { ...REQUEST, messages: [{ role: 'user', content: [{ type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: 'AAAA' } }] }] },
      {
        ...REQUEST,
        messages: [{ role: 'user', content: [{ type: 'tool_result', tool_use_id: 't', content: [{ type: 'image', source: { type: 'base64', media_type: 'image/webp', data: GIF } }] }] }],
      },
      // Bytes that are not the type named: a JPEG of 8000 x 8000 whose APP0 segment holds a
      // PNG-looking "IHDR" of 1 x 1 at offset 12, labelled image/png.
      { ...REQUEST, messages: [{ role: 'user', content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: FAKE_PNG_JPEG } }] }] },
    ];
    for (const body of cases) expect(refusal(await bad(body)), JSON.stringify(body).slice(0, 120)).toEqual([400, 'invalid_request_error']);
    expect(refusal(await bad('{"model": "claude-opus-5-5",'))).toEqual([400, 'invalid_request_error']);
    // A duplicate key cannot smuggle another model past the check: the last one is checked and sent.
    const dup = '{"model":"claude-haiku-5-5","model":"claude-fable-5-2","max_tokens":10,"messages":[{"role":"user","content":"x"}]}';
    expect((await bad(dup)).status).toBe(200);
    expect(upstream.calls).toHaveLength(1);
    expect(upstream.calls[0]!.raw).toBe(JSON.stringify(JSON.parse(dup)));
    expect(upstream.calls[0]!.body.model).toBe('claude-fable-5-2');
  });

  it('callers without the right, with Anthropic-shaped errors', async () => {
    const { server, upstream, alice, bob, dave, org } = await world();
    await addKey(alice, org);
    expect(refusal(await ask(bob, org, REQUEST, { [AI_TOOL_HEADER]: 'paint' }))).toEqual([400, 'invalid_request_error']);
    expect(refusal(await ask(bob, org, REQUEST, { [AI_ORG_HEADER]: '' }))).toEqual([400, 'invalid_request_error']);
    // Not a member, only invited, an unknown organization.
    expect(refusal(await ask(dave, org))).toEqual([403, 'permission_error']);
    const erin = await signedIn(server, 'erin');
    addOrgMember(alice, org, erin, 'member', { status: 'invited' });
    expect(refusal(await ask(erin, org))).toEqual([403, 'permission_error']);
    expect(refusal(await ask(bob, { id: 'nope', key: Buffer.alloc(32) }))).toEqual([403, 'permission_error']);
    // Signed out, or an access token.
    expect(refusal(await ask(new Client(server), org))).toEqual([401, 'authentication_error']);
    expect(refusal(await ask(tokenClient(bob).client, org))).toEqual([403, 'permission_error']);
    // The tool off by policy, and a member's own switch over the policy (both ways).
    server.ctx.db.prepare('UPDATE orgs SET policy = ? WHERE id = ?').run(JSON.stringify({ ai: { solve: false } }), org.id);
    expect(refusal(await ask(bob, org))).toEqual([403, 'permission_error']);
    expect((await ask(bob, org, REQUEST, { [AI_TOOL_HEADER]: 'figures' })).status).toBe(200);
    server.ctx.db.prepare('UPDATE org_members SET ai = ? WHERE user_id = ?').run(JSON.stringify({ solve: true }), bob.userId());
    expect((await ask(bob, org)).status).toBe(200);
    server.ctx.db.prepare('UPDATE orgs SET policy = ? WHERE id = ?').run(JSON.stringify({}), org.id);
    server.ctx.db.prepare('UPDATE org_members SET ai = ? WHERE user_id = ?').run(JSON.stringify({ figures: false }), bob.userId());
    expect(refusal(await ask(bob, org, REQUEST, { [AI_TOOL_HEADER]: 'figures' }))).toEqual([403, 'permission_error']);
    expect(upstream.calls).toHaveLength(2);
  });

  it('boards the caller cannot open, or where the tool is off', async () => {
    const { upstream, alice, bob, dave, org } = await world();
    await addKey(alice, org);
    const own = await bob.board('Mine');
    const foreign = await dave.board('Not yours');
    expect((await ask(bob, org, REQUEST, { [AI_BOARD_HEADER]: own })).status).toBe(200);
    expect(refusal(await ask(bob, org, REQUEST, { [AI_BOARD_HEADER]: foreign }))).toEqual([403, 'permission_error']);
    expect(refusal(await ask(bob, org, REQUEST, { [AI_BOARD_HEADER]: 'missing' }))).toEqual([403, 'permission_error']);
    expect(refusal(await ask(bob, org, REQUEST, { [AI_BOARD_HEADER]: 'a/b' }))).toEqual([403, 'permission_error']);
    // A board of another organization that turns the tool off.
    const strict = createOrg(dave, 'Strict', { ai: { solve: false } });
    addOrgMember(dave, strict, bob, 'member');
    moveToOrg(dave, foreign, strict);
    expect(refusal(await ask(bob, org, REQUEST, { [AI_BOARD_HEADER]: foreign }))).toEqual([403, 'permission_error']);
    expect((await ask(bob, org, REQUEST, { [AI_BOARD_HEADER]: foreign, [AI_TOOL_HEADER]: 'handwriting' })).status).toBe(200);
    expect(upstream.calls).toHaveLength(2);
  });

  it('a body above the limit', async () => {
    const { upstream, alice, bob, org } = await world();
    await addKey(alice, org);
    const big = { ...REQUEST, messages: [{ role: 'user', content: 'x'.repeat(24 * 1024 * 1024) }] };
    expect(refusal(await ask(bob, org, big))).toEqual([400, 'invalid_request_error']);
    expect(upstream.calls).toHaveLength(0);
  });
});

describe('the proxy relays', () => {
  it('a streaming reply byte for byte and books it', async () => {
    const { server, upstream, alice, bob, org } = await world();
    const keyId = await addKey(alice, org);
    const parts = [
      sse('message_start', MESSAGE_START('claude-opus-5-5', usage(1000, 1, { cache_read_input_tokens: 2000, cache_creation_input_tokens: 400 }))),
      sse('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }),
      sse('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Hello ünïcode' } }),
      'event: ping\ndata: {"type": "ping"}\n\n',
      sse('content_block_stop', { type: 'content_block_stop', index: 0 }),
      sse('message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 500 } }),
      sse('message_stop', { type: 'message_stop' }),
    ];
    upstream.queue.push((call) => {
      const held = heldStream(call);
      // Split mid-line and mid-character, as a network would.
      const all = Buffer.from(parts.join(''), 'utf8');
      setTimeout(() => {
        for (let at = 0; at < all.length; at += 7) held.sendBytes(all.subarray(at, at + 7));
        held.close();
      }, 0);
      return held.response;
    });
    const body = { ...REQUEST, stream: true };
    const reply = await ask(bob, org, body, { 'anthropic-beta': 'files-api-2025-04-14, server-side-fallback-2026-07-01,mcp-client-2025-11-20', 'anthropic-version': '2023-06-01' });
    expect(reply.status).toBe(200);
    expect(reply.headers.get('content-type')).toBe('text/event-stream; charset=utf-8');
    expect(reply.bytes.equals(Buffer.from(parts.join(''), 'utf8'))).toBe(true);
    // What went upstream: the server's own serialization, the key, the filtered betas, nothing of the browser's.
    const call = upstream.calls[0]!;
    expect(call.url).toBe(`${UPSTREAM}/v1/messages`);
    expect(call.raw).toBe(JSON.stringify(body));
    expect(call.headers).toEqual({
      'content-type': 'application/json',
      'x-api-key': KEY_A,
      'anthropic-version': '2023-06-01',
      'anthropic-beta': 'server-side-fallback-2026-07-01',
    });
    const p = AI_MODELS['claude-opus-5-5']!;
    expect(rows(server)).toEqual([
      {
        key_id: keyId,
        user_id: bob.userId(),
        at: expect.any(Number),
        micros: 1000 * p.input + 500 * p.output + 2000 * p.cacheRead + 400 * p.cacheWrite,
        model: 'claude-opus-5-5',
        tool: 'solve',
        pending: 0,
      },
    ]);
  });

  it('a JSON reply, and passes ?beta=true on', async () => {
    const { server, upstream, alice, bob, org } = await world();
    await addKey(alice, org);
    upstream.queue.push(() => jsonReply(usage(10, 20), 'claude-sonnet-5-5'));
    const reply = await bob.send('POST', '/api/ai/v1/messages?beta=true', { ...REQUEST, model: 'claude-sonnet-5-5' }, { [AI_ORG_HEADER]: org.id, [AI_TOOL_HEADER]: 'handwriting' });
    expect(reply.status).toBe(200);
    expect(reply.body).toMatchObject({ type: 'message', usage: { input_tokens: 10, output_tokens: 20 } });
    expect(reply.headers.get('request-id')).toBe('req_test');
    expect(upstream.calls[0]!.url).toBe(`${UPSTREAM}/v1/messages?beta=true`);
    expect(upstream.calls[0]!.headers['anthropic-beta']).toBeUndefined();
    expect(rows(server)).toMatchObject([{ micros: 10 * 2 + 20 * 10, model: 'claude-sonnet-5-5', tool: 'handwriting', pending: 0 }]);
  });

  it('upstream errors as they are, booking nothing', async () => {
    const { server, upstream, alice, bob, org } = await world();
    await addKey(alice, org);
    const error = { type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } };
    upstream.queue.push(() => new Response(JSON.stringify(error), { status: 529, headers: { 'content-type': 'application/json', 'retry-after': '3' } }));
    const reply = await ask(bob, org);
    expect(reply.status).toBe(529);
    expect(reply.body).toEqual(error);
    expect(reply.headers.get('retry-after')).toBe('3');
    upstream.queue.push(() => {
      throw new TypeError('fetch failed');
    });
    expect(refusal(await ask(bob, org))).toEqual([502, 'api_error']);
    expect(rows(server)).toEqual([]);
    // An error that does carry usage is booked.
    upstream.queue.push(() => new Response(JSON.stringify({ ...error, usage: usage(100, 0) }), { status: 500, headers: { 'content-type': 'application/json' } }));
    expect((await ask(bob, org)).status).toBe(500);
    expect(rows(server)).toMatchObject([{ micros: 100 * 4, pending: 0 }]);
    expect(server.logs.join('\n')).not.toContain('sk-ant');
  });

  it('a browser that leaves mid-stream: upstream is read to the end unseen and its final usage booked', async () => {
    const { server, upstream, alice, bob, org } = await world();
    await addKey(alice, org);
    const held = holdNext(upstream);
    const gone = new AbortController();
    const res = await fetch(`${server.base}/api/ai/v1/messages`, {
      method: 'POST',
      signal: gone.signal,
      headers: { 'x-quickwb': '1', cookie: bob.cookie, 'content-type': 'application/json', [AI_ORG_HEADER]: org.id, [AI_TOOL_HEADER]: 'solve' },
      body: JSON.stringify({ ...REQUEST, stream: true }),
    });
    const stream = await held;
    stream.send(sse('message_start', MESSAGE_START('claude-opus-5-5', usage(100, 1))));
    stream.send(sse('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'twelve bytes' } }));
    const reader = res.body!.getReader();
    let got = '';
    while (!got.includes('twelve bytes')) got += new TextDecoder().decode((await reader.read()).value);
    expect(rows(server)).toMatchObject([{ pending: 1 }]);
    gone.abort();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(stream.call.signal.aborted).toBe(false);
    expect(rows(server)).toMatchObject([{ pending: 1 }]);
    stream.send(sse('message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 90 } }));
    stream.send(sse('message_stop', { type: 'message_stop' }));
    stream.close();
    await until(() => rows(server)[0]?.pending === 0);
    expect(rows(server)).toMatchObject([{ micros: 100 * 4 + 90 * 20, pending: 0 }]);
  });

  it('a browser that leaves an omitted-thinking stream: the final usage is booked, never the deltas', async () => {
    const { server, upstream, alice, bob, org } = await world();
    await addKey(alice, org);
    const body = {
      ...REQUEST,
      model: 'claude-fable-5-2',
      max_tokens: AI_MAX_TOKENS,
      stream: true,
      thinking: { type: 'adaptive', display: 'omitted' },
      output_config: { effort: 'max' },
    };
    const held = holdNext(upstream);
    const gone = new AbortController();
    const res = await fetch(`${server.base}/api/ai/v1/messages`, {
      method: 'POST',
      signal: gone.signal,
      headers: { 'x-quickwb': '1', cookie: bob.cookie, 'content-type': 'application/json', [AI_ORG_HEADER]: org.id, [AI_TOOL_HEADER]: 'solve' },
      body: JSON.stringify(body),
    });
    const stream = await held;
    // The model thinks: no deltas, only pings.
    stream.send(sse('message_start', MESSAGE_START('claude-fable-5-2', usage(40, 1))));
    stream.send(sse('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } }));
    stream.send('event: ping\ndata: {"type": "ping"}\n\n');
    const reader = res.body!.getReader();
    let got = '';
    while (!got.includes('ping')) got += new TextDecoder().decode((await reader.read()).value);
    gone.abort();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(stream.call.signal.aborted).toBe(false);
    stream.send('event: ping\ndata: {"type": "ping"}\n\n');
    stream.send(sse('content_block_stop', { type: 'content_block_stop', index: 0 }));
    stream.send(sse('message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 100_000 } }));
    stream.send(sse('message_stop', { type: 'message_stop' }));
    stream.close();
    await until(() => rows(server)[0]?.pending === 0);
    expect(rows(server)).toMatchObject([{ micros: 40 * 8 + 100_000 * 40, model: 'claude-fable-5-2', pending: 0 }]);
  });

  it('a browser that leaves a JSON reply: it is read to the end unseen and its real usage booked', async () => {
    const { server, upstream, alice, bob, org } = await world();
    await addKey(alice, org);
    const held = holdNext(upstream, 'application/json');
    const gone = new AbortController();
    const res = await fetch(`${server.base}/api/ai/v1/messages`, {
      method: 'POST',
      signal: gone.signal,
      headers: { 'x-quickwb': '1', cookie: bob.cookie, 'content-type': 'application/json', [AI_ORG_HEADER]: org.id, [AI_TOOL_HEADER]: 'solve' },
      body: JSON.stringify(REQUEST),
    });
    const stream = await held;
    const text = JSON.stringify({ type: 'message', model: 'claude-opus-5-5', content: [], usage: usage(300, 700) });
    stream.send(text.slice(0, 20));
    await res.body!.getReader().read();
    gone.abort();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(stream.call.signal.aborted).toBe(false);
    stream.send(text.slice(20));
    stream.close();
    await until(() => rows(server)[0]?.pending === 0);
    expect(rows(server)).toMatchObject([{ micros: 300 * 4 + 700 * 20 }]);
  });

  it('a browser that leaves before upstream answers: the request goes on and its usage is booked', async () => {
    const { server, upstream, alice, bob, org } = await world();
    await addKey(alice, org);
    let answer!: (response: Response) => void;
    let signal!: AbortSignal;
    upstream.queue.push((call) => {
      signal = call.signal;
      return new Promise<Response>((resolve) => (answer = resolve));
    });
    const gone = new AbortController();
    const sent = fetch(`${server.base}/api/ai/v1/messages`, {
      method: 'POST',
      signal: gone.signal,
      headers: { 'x-quickwb': '1', cookie: bob.cookie, 'content-type': 'application/json', [AI_ORG_HEADER]: org.id, [AI_TOOL_HEADER]: 'solve' },
      body: JSON.stringify(REQUEST),
    }).catch(() => null);
    await until(() => upstream.calls.length === 1);
    gone.abort();
    await sent;
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(signal.aborted).toBe(false);
    answer(jsonReply(usage(300, 700)));
    await until(() => rows(server)[0]?.pending === 0);
    expect(rows(server)).toMatchObject([{ micros: 300 * 4 + 700 * 20 }]);
  });

  it('a stream that ends without its final usage: the reservation, or what was seen if that is more', async () => {
    const { server, upstream, alice, bob, org } = await world();
    await addKey(alice, org);
    const body = { ...REQUEST, stream: true };
    // Upstream breaks off after message_start (the browser is still there).
    const first = holdNext(upstream);
    const one = ask(bob, org, body);
    const s1 = await first;
    s1.send(sse('message_start', MESSAGE_START('claude-opus-5-5', usage(100, 1))));
    s1.close();
    expect((await one).status).toBe(200);
    expect(rows(server)).toMatchObject([{ micros: worstOf(body), pending: 0 }]);
    // A browser that left before any usage, and a stream that then just ends.
    const held = holdNext(upstream);
    const gone = new AbortController();
    const sent = fetch(`${server.base}/api/ai/v1/messages`, {
      method: 'POST',
      signal: gone.signal,
      headers: { 'x-quickwb': '1', cookie: bob.cookie, 'content-type': 'application/json', [AI_ORG_HEADER]: org.id, [AI_TOOL_HEADER]: 'solve' },
      body: JSON.stringify(body),
    }).catch(() => null);
    const stream = await held;
    await sent;
    gone.abort();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(stream.call.signal.aborted).toBe(false);
    stream.close();
    await until(() => rows(server)[1]?.pending === 0);
    expect(rows(server)[1]).toMatchObject({ micros: worstOf(body), pending: 0 });
    // More seen than reserved (a reply that names a dearer model than any known): what was seen.
    upstream.queue.push(() => new Response(sse('message_start', MESSAGE_START('claude-unknown-9', usage(10_000, 1))), { headers: { 'content-type': 'text/event-stream' } }));
    expect((await ask(bob, org, body)).status).toBe(200);
    expect(rows(server)[2]).toMatchObject({ micros: Math.max(worstOf(body), 10_000 * 8 + 40), pending: 0 });
    expect(10_000 * 8 + 40).toBeGreaterThan(worstOf(body));
  });

  it('requests the browser left do not hold up new ones, up to a few at a time', async () => {
    const { server, upstream, alice, bob, org } = await world();
    await addKey(alice, org);
    const saved = UPSTREAM_LIMITS.unseenPerUser;
    UPSTREAM_LIMITS.unseenPerUser = 2;
    try {
      const body = { ...REQUEST, stream: true };
      /** A streamed request the browser then leaves; resolves with the held upstream once it has. */
      const leave = async () => {
        const held = holdNext(upstream);
        const gone = new AbortController();
        const res = await fetch(`${server.base}/api/ai/v1/messages`, {
          method: 'POST',
          signal: gone.signal,
          headers: { 'x-quickwb': '1', cookie: bob.cookie, 'content-type': 'application/json', [AI_ORG_HEADER]: org.id, [AI_TOOL_HEADER]: 'solve' },
          body: JSON.stringify(body),
        });
        const stream = await held;
        stream.send(sse('message_start', MESSAGE_START('claude-opus-5-5', usage(100, 1))));
        await res.body!.getReader().read();
        gone.abort();
        await new Promise((resolve) => setTimeout(resolve, 50));
        return stream;
      };
      // Cancelled twice, and asked again: the two still running unseen take no slot.
      const left = [await leave(), await leave()];
      expect(left.map((s) => s.call.signal.aborted)).toEqual([false, false]);
      expect((await ask(bob, org)).status).toBe(200);
      // A third one left while two are read unseen is stopped (and booked at its reservation).
      const third = await leave();
      await until(() => third.call.signal.aborted);
      await until(() => rows(server).filter((r) => r.pending === 0).length === 2);
      expect(rows(server)[3]).toMatchObject({ micros: worstOf(body), pending: 0 });
      for (const stream of left) {
        stream.send(sse('message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 10 } }));
        stream.send(sse('message_stop', { type: 'message_stop' }));
        stream.close();
      }
      await until(() => rows(server).every((r) => r.pending === 0));
      expect(rows(server).map((r) => r.micros)).toEqual([100 * 4 + 10 * 20, 100 * 4 + 10 * 20, 1400, worstOf(body)]);
    } finally {
      UPSTREAM_LIMITS.unseenPerUser = saved;
    }
  });

  it('an upstream that never answers is given up, booking the reservation (it may have worked on it)', async () => {
    const { server, upstream, alice, bob, org } = await world();
    await addKey(alice, org);
    const saved = UPSTREAM_LIMITS.idleMs;
    UPSTREAM_LIMITS.idleMs = 100;
    try {
      upstream.queue.push(
        (call) =>
          new Promise<Response>((_resolve, reject) => call.signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')))),
      );
      expect(refusal(await ask(bob, org))).toEqual([504, 'api_error']);
      expect(rows(server)).toMatchObject([{ micros: worstOf(REQUEST), pending: 0 }]);
    } finally {
      UPSTREAM_LIMITS.idleMs = saved;
    }
  });

  it('a reply read unseen is given up after a while, booking the reservation', async () => {
    const { server, upstream, alice, bob, org } = await world();
    await addKey(alice, org);
    const saved = UPSTREAM_LIMITS.unseenMs;
    UPSTREAM_LIMITS.unseenMs = 200;
    try {
      const body = { ...REQUEST, stream: true };
      const held = holdNext(upstream);
      const gone = new AbortController();
      const res = await fetch(`${server.base}/api/ai/v1/messages`, {
        method: 'POST',
        signal: gone.signal,
        headers: { 'x-quickwb': '1', cookie: bob.cookie, 'content-type': 'application/json', [AI_ORG_HEADER]: org.id, [AI_TOOL_HEADER]: 'solve' },
        body: JSON.stringify(body),
      });
      const stream = await held;
      stream.send(sse('message_start', MESSAGE_START('claude-opus-5-5', usage(100, 1))));
      await res.body!.getReader().read();
      gone.abort();
      // Pings forever keep the idle guard quiet; the cap still ends it.
      const pings = setInterval(() => {
        try {
          stream.send('event: ping\ndata: {"type": "ping"}\n\n');
        } catch {
          clearInterval(pings);
        }
      }, 20);
      try {
        await until(() => stream.call.signal.aborted);
      } finally {
        clearInterval(pings);
      }
      await until(() => rows(server)[0]?.pending === 0);
      expect(rows(server)).toMatchObject([{ micros: worstOf(body), pending: 0 }]);
    } finally {
      UPSTREAM_LIMITS.unseenMs = saved;
    }
  });

  it('a successful reply without usage: the reservation is booked', async () => {
    const { server, upstream, alice, bob, org } = await world();
    await addKey(alice, org);
    upstream.queue.push(() => new Response('{"type":"message","content":[]}', { status: 200, headers: { 'content-type': 'application/json' } }));
    expect((await ask(bob, org)).status).toBe(200);
    expect(rows(server)).toMatchObject([{ micros: worstOf(REQUEST), pending: 0 }]);
  });
});

describe('booking', () => {
  it('prices every model, with cache reads and writes', () => {
    const use = usage(1000, 500, { cache_read_input_tokens: 2000, cache_creation_input_tokens: 400 });
    const expected: Record<string, number> = {
      'claude-fable-5-2': 1000 * 8 + 500 * 40 + 2000 * 0.2 + 400 * 10,
      'claude-opus-5-5': 1000 * 4 + 500 * 20 + 2000 * 0.2 + 400 * 5,
      'claude-sonnet-5-5': 1000 * 2 + 500 * 10 + 2000 * 0.1 + 400 * 2.5,
      'claude-haiku-5-5': 1000 * 0.1 + 500 * 0.5 + 2000 * 0.01 + 400 * 0.125,
    };
    expect(Object.keys(expected).sort()).toEqual(Object.keys(AI_MODELS).sort());
    for (const [model, micros] of Object.entries(expected)) expect(usageCost(use, model, model)).toBeCloseTo(micros, 6);
    expect(expected['claude-fable-5-2']).toBe(32_400);
    expect(expected['claude-haiku-5-5']).toBe(420);
    // Haiku above 100,000 prompt tokens (input, cache reads and writes together): the long-prompt prices.
    const haiku = 'claude-haiku-5-5';
    expect(usageCost(usage(80_000, 1000, { cache_read_input_tokens: 20_000 }), haiku, haiku)).toBeCloseTo(80_000 * 0.1 + 1000 * 0.5 + 20_000 * 0.01, 6);
    expect(usageCost(usage(80_000, 1000, { cache_read_input_tokens: 20_000, cache_creation_input_tokens: 1 }), haiku, haiku)).toBeCloseTo(
      80_000 * 0.5 + 1000 * 2.5 + 20_000 * 0.05 + 0.625,
      6,
    );
    // Each attempt of a fallback by its own prompt.
    const tiers = usage(0, 0, {
      iterations: [
        { type: 'message', model: haiku, input_tokens: 150_000, output_tokens: 10 },
        { type: 'fallback_message', model: haiku, input_tokens: 1000, output_tokens: 10 },
      ],
    });
    expect(usageCost(tiers, haiku, haiku)).toBeCloseTo(150_000 * 0.5 + 10 * 2.5 + 1000 * 0.1 + 10 * 0.5, 6);
    // One-hour cache writes cost twice the input price.
    const split = usage(0, 0, { cache_creation_input_tokens: 400, cache_creation: { ephemeral_5m_input_tokens: 100, ephemeral_1h_input_tokens: 300 } });
    expect(usageCost(split, 'claude-opus-5-5', 'claude-opus-5-5')).toBe(100 * 5 + 300 * 8);
    // The model the reply names, never below the requested one; an unknown one at the dearest prices.
    expect(usageCost(usage(1000, 0), 'claude-opus-5-5', 'claude-haiku-5-5')).toBe(4000);
    expect(usageCost(usage(1000, 0), 'claude-haiku-5-5', 'claude-opus-5-5')).toBe(4000);
    expect(usageCost(usage(1000, 0), 'claude-unknown-9', 'claude-haiku-5-5')).toBe(8000);
    expect(priceOf(null, 'claude-haiku-5-5')).toEqual({ input: 8, output: 40, cacheRead: 0.2, cacheWrite: 10 });
    // Server-side fallback: every attempt at its own model (not below the requested one).
    const fell = usage(412, 264, {
      iterations: [
        { type: 'message', model: 'claude-fable-5-2', input_tokens: 535, output_tokens: 0 },
        { type: 'fallback_message', model: 'claude-opus-5-5', input_tokens: 412, output_tokens: 264 },
      ],
    });
    expect(usageCost(fell, 'claude-opus-5-5', 'claude-sonnet-5-5')).toBe(535 * 8 + 412 * 4 + 264 * 20);
  });

  it('books each model through the proxy, by the model the reply names', async () => {
    const { server, upstream, alice, bob, org } = await world();
    await addKey(alice, org);
    const use = usage(1000, 500, { cache_read_input_tokens: 2000, cache_creation_input_tokens: 400 });
    for (const model of Object.keys(AI_MODELS)) {
      upstream.queue.push(() => jsonReply(use, model));
      expect((await ask(bob, org, { ...REQUEST, model })).status).toBe(200);
    }
    // Asked for Haiku, answered by Opus (server-side fallback): Opus prices.
    upstream.queue.push(() => jsonReply(usage(1000, 0), 'claude-opus-5-5'));
    await ask(bob, org, { ...REQUEST, model: 'claude-haiku-5-5', fallbacks: 'default' }, { 'anthropic-beta': 'server-side-fallback-2026-07-01' });
    expect(rows(server).map((r) => [r.model, r.micros])).toEqual([
      ['claude-fable-5-2', 32_400],
      ['claude-opus-5-5', 16_400],
      ['claude-sonnet-5-5', 8_200],
      ['claude-haiku-5-5', 420],
      ['claude-opus-5-5', 4_000],
    ]);
  });

  it('reserves the worst case: input at its dearest, all of max_tokens, every fallback attempt', () => {
    const body = (extra: object): Buffer => Buffer.from(JSON.stringify({ ...REQUEST, ...extra }));
    const plain = body({});
    expect(worstCase(checkRequest(plain))).toBe(plain.length * 5 + 100 * 20);
    const twice = body({ fallbacks: [{ model: 'claude-sonnet-5-5', max_tokens: 50 }] });
    expect(worstCase(checkRequest(twice))).toBe(twice.length * 5 + 100 * 20 + twice.length * 5 + 50 * 20);
    const unknown = body({ fallbacks: 'default' });
    expect(worstCase(checkRequest(unknown))).toBe(unknown.length * 5 + 100 * 20 + unknown.length * 10 + 100 * 40);
    const long = body({ system: [{ type: 'text', text: 'x', cache_control: { type: 'ephemeral', ttl: '1h' } }] });
    expect(worstCase(checkRequest(long))).toBe(long.length * 8 + 100 * 20);
    // Haiku at its long-prompt prices, whatever the size.
    const haiku = body({ model: 'claude-haiku-5-5' });
    expect(worstCase(checkRequest(haiku))).toBe(Math.ceil(haiku.length * 0.625 + 100 * 2.5));
    // An image counts by its pixels, not its base64 size.
    const png = Buffer.alloc(30_000);
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]).copy(png);
    png.write('IHDR', 12, 'latin1');
    png.writeUInt32BE(750, 16);
    png.writeUInt32BE(100, 20);
    const data = png.toString('base64');
    const image = body({ messages: [{ role: 'user', content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data } }] }] });
    expect(worstCase(checkRequest(image))).toBe((image.length - data.length + 100 + 100) * 5 + 100 * 20);
    // What counts is the body sent upstream: invalid UTF-8 becomes three bytes of U+FFFD each.
    const junk = Buffer.concat([Buffer.from('{"model":"claude-opus-5-5","max_tokens":100,"messages":[{"role":"user","content":"'), Buffer.alloc(1000, 0xff), Buffer.from('"}]}')]);
    const sent = checkRequest(junk);
    expect(Buffer.byteLength(sent.body)).toBe(junk.length + 2000);
    expect(sent.body).toBe(JSON.stringify(sent.value));
    expect(worstCase(sent)).toBe((junk.length + 2000) * 5 + 100 * 20);
  });
});

describe('limits', () => {
  /** Requests answered until the first refusal; the refusal's status. */
  async function spendUntilRefused(client: Client, org: TestOrg, max = 50): Promise<{ accepted: number; status: number }> {
    for (let i = 0; i < max; i++) {
      const reply = await ask(client, org);
      if (reply.status !== 200) return { accepted: i, status: reply.status };
    }
    return { accepted: max, status: 200 };
  }

  const COST = 100 * 4 + 50 * 20; // the fake upstream's default reply on Opus
  /** How many requests fit in `cents` when each reserves `worst` and costs COST. */
  const fits = (cents: number, worst: number): number => {
    let n = 0;
    while (n * COST + worst <= cents * MICROS_PER_CENT) n++;
    return n;
  };

  for (const [window, days, limits] of [
    ['daily', 1, { dailyCents: 1, weeklyCents: 1000, monthlyCents: 1000 }],
    ['weekly', 7, { dailyCents: 1000, weeklyCents: 1, monthlyCents: 1000 }],
    ['monthly', 30, { dailyCents: 1000, weeklyCents: 1000, monthlyCents: 1 }],
  ] as const) {
    it(`stops requests at the ${window} limit, and lets them through once the window has passed`, async () => {
      const { server, clock, alice, bob, org } = await world();
      await addKey(alice, org, KEY_A, limits);
      const worst = worstOf(REQUEST);
      const run = await spendUntilRefused(bob, org);
      expect(run).toEqual({ accepted: fits(1, worst), status: 402 });
      expect(refusal(await ask(bob, org))).toEqual([402, 'billing_error']);
      expect((await bob.get(`/api/ai/pool?org=${org.id}`)).body.available).toBe(true); // a little is left, not enough for this one
      // Still refused just before the window has passed, accepted after.
      clock.now += days * DAY - 60_000;
      expect((await ask(bob, org)).status).toBe(402);
      clock.now += 120_000;
      expect((await ask(bob, org)).status).toBe(200);
      expect(rows(server).every((r) => r.pending === 0)).toBe(true);
    });
  }

  it('a member grant overrides the defaults; disabled grants and keys are skipped; two keys pool', async () => {
    const { server, alice, bob, carol, org } = await world();
    const tight = { dailyCents: 0, weeklyCents: 0, monthlyCents: 0 };
    const keyA = await addKey(alice, org, KEY_A, tight);
    expect(refusal(await ask(bob, org))).toEqual([402, 'billing_error']);
    expect((await bob.get(`/api/ai/pool?org=${org.id}`)).body).toMatchObject({ keys: 0, available: false });
    // Bob's own grant: no limits at all.
    await alice.send('PUT', `/api/orgs/${org.id}/keys/${keyA}/grants/${bob.userId()}`, { enabled: true, limits: { dailyCents: null, weeklyCents: null, monthlyCents: null } });
    expect((await ask(bob, org)).status).toBe(200);
    expect((await bob.get(`/api/ai/pool?org=${org.id}`)).body.limits).toEqual({ dailyCents: null, weeklyCents: null, monthlyCents: null });
    expect(refusal(await ask(carol, org))).toEqual([402, 'billing_error']);
    // Carol shares a second key; a disabled grant on it sends Bob nowhere else.
    const keyC = await addKey(carol, org, KEY_B, WIDE_LIMITS);
    expect((await ask(carol, org)).status).toBe(200);
    await alice.send('PUT', `/api/orgs/${org.id}/keys/${keyA}/grants/${bob.userId()}`, { enabled: false, limits: null });
    expect((await ask(bob, org)).status).toBe(200);
    expect(rows(server).at(-1)).toMatchObject({ key_id: keyC, user_id: bob.userId() });
    await carol.send('PUT', `/api/orgs/${org.id}/keys/${keyC}/grants/${bob.userId()}`, { enabled: false, limits: null });
    expect(refusal(await ask(bob, org))).toEqual([402, 'billing_error']);
    // A disabled key is skipped; a banned owner's key pays for nothing.
    await carol.send('PUT', `/api/orgs/${org.id}/keys/${keyC}/grants/${bob.userId()}`, { enabled: true, limits: null });
    await carol.send('PATCH', `/api/orgs/${org.id}/keys/${keyC}`, { enabled: false });
    expect(refusal(await ask(bob, org))).toEqual([402, 'billing_error']);
    await carol.send('PATCH', `/api/orgs/${org.id}/keys/${keyC}`, { enabled: true });
    expect((await ask(bob, org)).status).toBe(200);
    server.ctx.db.prepare("UPDATE users SET status = 'banned' WHERE id = ?").run(carol.userId());
    expect(refusal(await ask(bob, org))).toEqual([402, 'billing_error']);
  });

  it('a member removed and invited again keeps the key owner’s off switch and custom limits', async () => {
    const { server, alice, bob, carol, org } = await world();
    const erin = await signedIn(server, 'erin');
    addOrgMember(alice, org, erin, 'member');
    const keyId = await addKey(alice, org);
    const tight = { dailyCents: 0, weeklyCents: 0, monthlyCents: 0 };
    expect((await alice.send('PUT', `/api/orgs/${org.id}/keys/${keyId}/grants/${bob.userId()}`, { enabled: false, limits: null })).status).toBe(200);
    expect((await alice.send('PUT', `/api/orgs/${org.id}/keys/${keyId}/grants/${erin.userId()}`, { enabled: true, limits: tight })).status).toBe(200);
    expect(refusal(await ask(bob, org))).toEqual([402, 'billing_error']);
    expect(refusal(await ask(erin, org))).toEqual([402, 'billing_error']);
    // Carol, an admin with no say over Alice's key, removes both and invites them back.
    for (const [who, name] of [
      [bob, 'bob'],
      [erin, 'erin'],
    ] as const) {
      expect((await carol.send('DELETE', `/api/orgs/${org.id}/members/${who.userId()}`)).status).toBe(204);
      expect((await carol.send('POST', `/api/orgs/${org.id}/members`, { username: name, role: 'member' })).status).toBe(200);
      expect((await who.send('POST', `/api/orgs/${org.id}/accept`, {})).status).toBe(200);
    }
    expect(refusal(await ask(bob, org))).toEqual([402, 'billing_error']);
    expect(refusal(await ask(erin, org))).toEqual([402, 'billing_error']);
    const grants = (await alice.get(`/api/orgs/${org.id}/keys/${keyId}/grants`)).body.grants as { user: { id: string } }[];
    expect(grants.find((g) => g.user.id === bob.userId())).toMatchObject({ enabled: false });
    expect(grants.find((g) => g.user.id === erin.userId())).toMatchObject({ enabled: true, custom: true, limits: tight });
    expect(rows(server)).toEqual([]);
  });

  it('two keys pool: each pays until it is used up', async () => {
    const { server, alice, bob, carol, org } = await world();
    const worst = worstOf(REQUEST);
    const keyA = await addKey(alice, org, KEY_A, { dailyCents: 1, weeklyCents: 1, monthlyCents: 1 });
    const keyC = await addKey(carol, org, KEY_B, { dailyCents: 1, weeklyCents: 1, monthlyCents: 1 });
    let accepted = 0;
    while ((await ask(bob, org)).status === 200) accepted++;
    const perKey = (() => {
      let n = 0;
      while (n * (100 * 4 + 50 * 20) + worst <= MICROS_PER_CENT) n++;
      return n;
    })();
    expect(accepted).toBe(2 * perKey);
    const byKey = rows(server).reduce<Record<string, number>>((acc, r) => ({ ...acc, [r.key_id]: (acc[r.key_id] ?? 0) + 1 }), {});
    expect(byKey).toEqual({ [keyA]: perKey, [keyC]: perKey });
    const pool = (await bob.get(`/api/ai/pool?org=${org.id}`)).body;
    expect(pool).toMatchObject({ keys: 2, limits: { dailyCents: 2, weeklyCents: 2, monthlyCents: 2 }, spent: { day: accepted * 1400 } });
  });

  it('parallel requests cannot overspend', async () => {
    const { server, upstream, alice, org } = await world();
    // Room for exactly one worst case per window.
    const body = { ...REQUEST, max_tokens: 400 };
    const worst = worstOf(body);
    expect(worst * 2).toBeGreaterThan(MICROS_PER_CENT);
    await addKey(alice, org, KEY_A, { dailyCents: 1, weeklyCents: 1, monthlyCents: 1 });
    const members: Client[] = [];
    for (const name of ['member1', 'member2', 'member3', 'member4', 'member5']) {
      const member = await signedIn(server, name);
      addOrgMember(alice, org, member);
      members.push(member);
    }
    // Each member has their own one-request budget; fire everyone twice at once, upstream held.
    const holds: Promise<{ close(): void; send(text: string): void }>[] = [];
    for (let i = 0; i < 10; i++) holds.push(holdNext(upstream));
    const replies = Promise.all(members.flatMap((m) => [ask(m, org, { ...body, stream: true }), ask(m, org, { ...body, stream: true })]));
    await until(() => upstream.calls.length === 5);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(upstream.calls).toHaveLength(5);
    for (const member of members) {
      const reserved = rows(server).filter((r) => r.user_id === member.userId());
      expect(reserved).toHaveLength(1);
      expect(reserved[0]!.micros).toBeLessThanOrEqual(MICROS_PER_CENT);
    }
    for (let i = 0; i < 5; i++) {
      const held = await holds[i]!;
      held.send(sse('message_start', MESSAGE_START('claude-opus-5-5', usage(10, 10))));
      held.send(sse('message_stop', { type: 'message_stop' }));
      held.close();
    }
    const statuses = (await replies).map((r) => r.status).sort();
    expect(statuses).toEqual([200, 200, 200, 200, 200, 402, 402, 402, 402, 402]);
    expect(rows(server).every((r) => r.pending === 0 && r.micros === 10 * 4 + 10 * 20)).toBe(true);
  });

  it(`runs at most ${AI_MAX_PARALLEL} requests per user at once`, async () => {
    const { server, upstream, alice, bob, org } = await world();
    await addKey(alice, org);
    const held = [holdNext(upstream), holdNext(upstream)];
    const running = [ask(bob, org, { ...REQUEST, stream: true }), ask(bob, org, { ...REQUEST, stream: true })];
    await until(() => upstream.calls.length === 2);
    expect(refusal(await ask(bob, org))).toEqual([429, 'rate_limit_error']);
    expect((await ask(alice, org)).status).toBe(200); // somebody else is not held up
    for (const h of held) (await h).close();
    await Promise.all(running);
    expect((await ask(bob, org)).status).toBe(200);
    expect(rows(server).every((r) => r.pending === 0)).toBe(true);
    // Nothing reserved stays behind for a refused request.
    expect(rows(server)).toHaveLength(4);
  });
});

describe('reservations', () => {
  it('never leak: after success, failure, abort and refusal', async () => {
    const { server, upstream, alice, bob, org } = await world();
    await addKey(alice, org);
    expect((await ask(bob, org)).status).toBe(200);
    upstream.queue.push(() => new Response('{"type":"error","error":{"type":"api_error","message":"x"}}', { status: 500, headers: { 'content-type': 'application/json' } }));
    expect((await ask(bob, org)).status).toBe(500);
    upstream.queue.push(() => {
      throw new TypeError('fetch failed');
    });
    expect((await ask(bob, org)).status).toBe(502);
    expect((await ask(bob, org, { ...REQUEST, model: 'nope' })).status).toBe(400);
    expect(rows(server).filter((r) => r.pending === 1)).toEqual([]);
    expect(rows(server)).toHaveLength(1);
  });

  it('left by a server that stopped are swept by booking them at what they reserved, never at 0', async () => {
    const { server, clock, alice, bob, org } = await world();
    const keyId = await addKey(alice, org, KEY_A, { dailyCents: 1, weeklyCents: 1, monthlyCents: 1 });
    // A crash left a reservation that uses up the whole budget; its reply may well have been billed.
    server.ctx.db
      .prepare("INSERT INTO ai_usage (key_id, user_id, at, micros, model, tool, pending) VALUES (?, ?, ?, ?, 'claude-opus-5-5', 'solve', 1)")
      .run(keyId, bob.userId(), clock.now, MICROS_PER_CENT);
    expect(refusal(await ask(bob, org))).toEqual([402, 'billing_error']);
    clock.now += STALE_RESERVATION_MS - 1000;
    expect(refusal(await ask(bob, org))).toEqual([402, 'billing_error']);
    clock.now += 2 * 60_000;
    // Swept now: booked at its reservation (conservative), so the budget stays used up.
    expect(refusal(await ask(bob, org))).toEqual([402, 'billing_error']);
    expect(rows(server).map((r) => [r.pending, r.micros])).toEqual([[0, MICROS_PER_CENT]]);
    expect((await bob.get(`/api/ai/pool?org=${org.id}`)).status).toBe(200);
    expect(rows(server).map((r) => [r.pending, r.micros])).toEqual([[0, MICROS_PER_CENT]]);
  });

  it('of a request still running in this process are never swept, however long it runs', async () => {
    const { server, upstream, clock, alice, bob, org } = await world();
    await addKey(alice, org);
    const held = holdNext(upstream);
    const running = ask(bob, org, { ...REQUEST, stream: true });
    const stream = await held;
    const reserved = rows(server);
    expect(reserved.map((r) => r.pending)).toEqual([1]);
    for (let i = 0; i < 3; i++) {
      clock.now += 2 * STALE_RESERVATION_MS;
      // Both sweep: the pool's page, and another request's admission.
      expect((await bob.get(`/api/ai/pool?org=${org.id}`)).status).toBe(200);
      expect(rows(server).filter((r) => r.pending === 1).map((r) => r.micros)).toEqual([reserved[0]!.micros]);
    }
    expect((await ask(alice, org)).status).toBe(200);
    expect(rows(server).filter((r) => r.pending === 1).map((r) => r.micros)).toEqual([reserved[0]!.micros]);
    stream.send(sse('message_start', MESSAGE_START('claude-opus-5-5', usage(10, 10))));
    stream.send(sse('message_stop', { type: 'message_stop' }));
    stream.close();
    expect((await running).status).toBe(200);
    // Booked once, at what it cost (not at its reservation).
    expect(rows(server).map((r) => [r.pending, r.micros])).toEqual([
      [0, 240],
      [0, 1400],
    ]);
  });
});

