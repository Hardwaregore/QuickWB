/**
 * Harness for the server tests: a real API over real HTTP on a temporary data
 * directory with a cheap password cost, browser-like clients with a cookie
 * jar, access-token and link-guest clients, and direct access to the running
 * server's Ctx (so a test can insert rows a route it does not exercise would
 * make), a recording stand-in for the live hub, and requests whose body
 * arrives in two parts (to change things while a route waits for it).
 * Import it from tests/server*.test.ts; each file gets its own afterEach.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer, request, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect } from 'vitest';
import {
  createLink,
  ensureBoardKey,
  openBoard,
  putMember,
  sealBoardKeyForOrg,
  sealOrgKeyForMember,
  sealOrgName,
  userKeys,
} from '../server/access.ts';
import { createApi, type Api, type ApiOptions } from '../server/api.ts';
import type { Ctx, LiveScope, LiveState, UserPrincipal } from '../server/context.ts';
import { newKey, randomId } from '../server/crypto.ts';
import { LINK_HEADER } from '../server/protocol.ts';
import type { TokenScope } from '../server/protocol-mcp.ts';
import { DEFAULT_ORG_POLICY, type OrgPolicy, type OrgRole, type ShareRole } from '../server/protocol-sharing.ts';
import { newAccessToken } from '../server/sessions.ts';

export const FAST = { N: 1024, r: 8, p: 1 };
export const PASSWORD = 'correct horse battery';
export const WIDE = { perUser: 1000, perIp: 1000, windowMs: 60_000 };
export const DAY = 24 * 60 * 60 * 1000;

export interface Harness {
  readonly dir: string;
  readonly base: string;
  api: Api;
  readonly logs: string[];
  /** The running server's context (changes on restart). */
  readonly ctx: Ctx;
  restart(more?: Partial<ApiOptions>): void;
}

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** Runs after the test (before the data directory goes). */
export function onCleanup(cleanup: () => Promise<void>): void {
  cleanups.push(cleanup);
}

export async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'quickwb-test-'));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

/** A server on 127.0.0.1:<free port>. LaTeX is off unless `options.pdflatex` says otherwise. */
export async function start(options: Partial<ApiOptions> = {}): Promise<Harness> {
  const dir = await mkdtemp(join(tmpdir(), 'quickwb-test-'));
  const logs: string[] = [];
  const all: ApiOptions = {
    dataDir: join(dir, 'data'),
    scrypt: FAST,
    limits: { login: WIDE, register: WIDE, password: WIDE },
    log: (message) => logs.push(message),
    pdflatex: false,
    ...options,
  };
  const harness: Harness = {
    dir: all.dataDir,
    base: '',
    api: createApi(all),
    logs,
    get ctx() {
      return harness.api.ctx;
    },
    restart(more: Partial<ApiOptions> = {}): void {
      harness.api.close();
      harness.api = createApi({ ...all, ...more });
    },
  };
  const server: Server = createServer((req, res) => {
    if (harness.api.handle(req, res) === false) res.writeHead(418).end();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  (harness as { base: string }).base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  cleanups.push(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    harness.api.close();
    await rm(dir, { recursive: true, force: true });
  });
  return harness;
}

export interface Reply {
  readonly status: number;
  // Test code: the shape is what each assertion expects.
  readonly body: any;
  readonly bytes: Buffer;
  readonly headers: Headers;
}

export interface ClientOptions {
  /** Authorization: Bearer <secret>; such a client sends no CSRF header and keeps no cookie. */
  readonly bearer?: string;
  /** Sent in LINK_HEADER with every request (a link guest). */
  readonly link?: string;
  /** Send CSRF_HEADER on non-GET requests (default: true unless `bearer`). */
  readonly csrf?: boolean;
}

/** One browser (or program): keeps its cookie and sends the CSRF header. */
export class Client {
  cookie = '';
  readonly server: Harness;
  readonly options: ClientOptions;

  constructor(server: Harness, options: ClientOptions = {}) {
    this.server = server;
    this.options = options;
  }

  async send(method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<Reply> {
    const raw = body instanceof Uint8Array;
    const csrf = this.options.csrf ?? this.options.bearer === undefined;
    const res = await fetch(`${this.server.base}${path}`, {
      method,
      headers: {
        ...(method === 'GET' || method === 'HEAD' || !csrf ? {} : { 'x-quickwb': '1' }),
        ...(this.cookie ? { cookie: this.cookie } : {}),
        ...(this.options.bearer ? { authorization: `Bearer ${this.options.bearer}` } : {}),
        ...(this.options.link ? { [LINK_HEADER]: this.options.link } : {}),
        ...(body === undefined || raw ? {} : { 'content-type': 'application/json' }),
        ...headers,
      },
      body: body === undefined ? undefined : raw ? (body as Uint8Array<ArrayBuffer>) : typeof body === 'string' ? body : JSON.stringify(body),
    });
    const set = res.headers.get('set-cookie');
    if (set && this.options.bearer === undefined) {
      const pair = set.split(';')[0]!;
      this.cookie = pair.endsWith('=') ? '' : pair;
    }
    const bytes = Buffer.from(await res.arrayBuffer());
    const json = res.headers.get('content-type')?.startsWith('application/json') && bytes.length > 0;
    return { status: res.status, body: json ? JSON.parse(bytes.toString('utf8')) : null, bytes, headers: res.headers };
  }

  get = (path: string): Promise<Reply> => this.send('GET', path);

  register(username: string, password = PASSWORD): Promise<Reply> {
    return this.send('POST', '/api/register', { username, password });
  }

  login(username: string, password = PASSWORD): Promise<Reply> {
    return this.send('POST', '/api/login', { username, password });
  }

  async board(name = 'Board', orgId?: string): Promise<string> {
    const reply = await this.send('POST', '/api/boards', orgId === undefined ? { name } : { name, orgId });
    expect(reply.status).toBe(201);
    return reply.body.id as string;
  }

  save(id: string, version: number, data: unknown = { document: {}, prefs: {}, theme: 'light' }, assetIds: string[] = []): Promise<Reply> {
    return this.send('PUT', `/api/boards/${id}`, { version, data, assetIds });
  }

  upload(boardId: string, assetId: string, bytes: Uint8Array, name = 'a.bin', mime = 'application/octet-stream'): Promise<Reply> {
    return this.send('PUT', `/api/boards/${boardId}/assets/${assetId}`, bytes, {
      'x-asset-name': encodeURIComponent(name),
      'x-asset-mime': mime,
    });
  }

  /** The server-side principal of this client's session (for helpers that need the user's keys). */
  principal(): UserPrincipal {
    const value = this.cookie.split('=')[1] ?? '';
    const found = this.server.ctx.sessions.open(value);
    if (!found) throw new Error('This client is not signed in.');
    return found.principal;
  }

  /** The signed-in user's id. */
  userId(): string {
    return this.principal().userId;
  }
}

/** A new client with a fresh account (201 asserted). */
export async function signedIn(server: Harness, username = 'alice'): Promise<Client> {
  const client = new Client(server);
  expect((await client.register(username)).status).toBe(201);
  return client;
}

export const code = (reply: Reply): [number, string] => [reply.status, reply.body?.error?.code];

/** An access token of the signed-in `owner`, and a client that uses only it. */
export function tokenClient(owner: Client, scope: TokenScope = 'write', name = 'test token'): { client: Client; secret: string; id: string } {
  const created = newAccessToken(owner.server.ctx, owner.principal(), name, scope);
  return { client: new Client(owner.server, { bearer: created.secret }), secret: created.secret, id: created.id };
}

/** A share link of `owner`'s board (given its board key first), and a guest client that uses it. */
export function linkClient(owner: Client, boardId: string, role: ShareRole = 'editor'): { client: Client; token: string; linkId: string } {
  const ctx = owner.server.ctx;
  const access = ensureBoardKey(ctx, owner.principal(), boardId);
  const link = createLink(ctx, access, role);
  return { client: new Client(owner.server, { link: link.token }), token: link.token, linkId: link.id };
}

/** Makes `member` a member of `owner`'s board directly (sharing.ts is not needed). */
export function addMember(owner: Client, boardId: string, member: Client, role: ShareRole = 'editor'): void {
  const ctx = owner.server.ctx;
  const access = ensureBoardKey(ctx, owner.principal(), boardId);
  putMember(ctx, access, member.userId(), role);
}

export interface TestOrg {
  readonly id: string;
  readonly key: Buffer;
}

/** An organization owned by `owner`, written directly (orgs.ts is not needed). */
export function createOrg(owner: Client, name = 'Org', policy: Partial<OrgPolicy> = {}): TestOrg {
  const ctx = owner.server.ctx;
  const id = randomId();
  const key = newKey();
  ctx.db
    .prepare('INSERT INTO orgs (id, policy, created_at, name) VALUES (?, ?, ?, ?)')
    .run(id, JSON.stringify({ ...DEFAULT_ORG_POLICY, ...policy }), ctx.now(), sealOrgName(key, id, name));
  addOrgMember(owner, { id, key }, owner, 'owner');
  return { id, key };
}

/** Adds `who` to the organization with a role (and status 'active' unless said otherwise). */
export function addOrgMember(
  anyone: Client,
  org: TestOrg,
  who: Client,
  role: OrgRole = 'member',
  extra: { status?: 'active' | 'invited'; access?: string; ai?: object } = {},
): void {
  const ctx = anyone.server.ctx;
  const principal = who.principal();
  const { publicKey } = userKeys(ctx, principal);
  ctx.db
    .prepare(
      `INSERT INTO org_members (org_id, user_id, role, status, access, ai, invited_by, joined_at, wrapped_key)
       VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?)`,
    )
    .run(
      org.id,
      principal.userId,
      role,
      extra.status ?? 'active',
      extra.access ?? 'default',
      JSON.stringify(extra.ai ?? {}),
      ctx.now(),
      sealOrgKeyForMember(publicKey, org.key, org.id, principal.userId),
    );
}

/** Moves `owner`'s board into the organization directly. */
export function moveToOrg(owner: Client, boardId: string, org: TestOrg): void {
  const ctx = owner.server.ctx;
  const access = ensureBoardKey(ctx, owner.principal(), boardId);
  ctx.db.setBoardOrg(boardId, { id: org.id, wrappedKey: sealBoardKeyForOrg(org.key, access.key.key, boardId, org.id) });
}

/** What the client may do with a board, straight from access.ts (null = 404). */
export function accessOf(client: Client, boardId: string): ReturnType<typeof openBoard> {
  return openBoard(client.server.ctx, client.principal(), boardId);
}

/** Announces `length` bytes and writes them `size` at a time, one every `everyMs`, until it is answered. */
export function drip(server: Harness, path: string, cookie: string, length: number, size: number, everyMs: number): Promise<number> {
  return new Promise((resolve, reject) => {
    let sent = 0;
    const headers = { 'x-quickwb': '1', cookie, 'content-length': String(length) };
    const req = request(`${server.base}${path}`, { method: 'PUT', headers }, (res) => {
      clearInterval(timer);
      res.resume();
      resolve(res.statusCode ?? 0);
      req.destroy();
    });
    req.on('error', (err) => {
      clearInterval(timer);
      reject(err);
    });
    const timer = setInterval(() => {
      const n = Math.min(size, length - sent);
      if (n > 0) req.write(Buffer.alloc(n));
      sent += n;
    }, everyMs);
  });
}

/** Sends a request by hand, for headers fetch will not set and bodies it cannot leave unfinished. */
export function raw(server: Harness, method: string, path: string, headers: Record<string, string>, body = ''): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = request(`${server.base}${path}`, { method, headers }, (res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
      req.destroy();
    });
    req.on('error', reject);
    req.write(body);
    if (!headers['content-length']) req.end();
  });
}

/** What the routes asked of the live hub, and the rooms it pretends are open. */
export interface FakeLive {
  /** `open <boardId>` for every LiveHub.open (GET must never call it). */
  readonly calls: string[];
  readonly scopes: LiveScope[];
  /** Boards with an open room, and the room's state. */
  readonly rooms: Map<string, LiveState>;
}

/** Replaces the running server's live hub with one that records and has the given rooms open. */
export function fakeLive(server: Harness): FakeLive {
  const calls: string[] = [];
  const scopes: LiveScope[] = [];
  const rooms = new Map<string, LiveState>();
  const base = server.ctx.live;
  server.ctx.live = {
    ...base,
    open: (access) => {
      calls.push(`open ${access.row.id}`);
      return rooms.get(access.row.id) ?? base.open(access);
    },
    state: (boardId) => rooms.get(boardId) ?? null,
    isOpen: (boardId) => rooms.has(boardId),
    revalidate: (scope) => {
      scopes.push(scope);
    },
  };
  return { calls, scopes, rooms };
}

/** A request whose body is sent in two parts: the first `firstBytes` now, the rest on finish(). */
export interface SlowRequest {
  /** Resolves once the first part has had time to reach the route (which then waits for the rest). */
  readonly started: Promise<void>;
  finish(): Promise<{ status: number; body: any }>;
}

export function slowRequest(
  server: Harness,
  method: string,
  path: string,
  headers: Record<string, string>,
  body: Buffer,
  firstBytes: number,
): SlowRequest {
  const req = request(`${server.base}${path}`, { method, headers: { ...headers, 'content-length': String(body.length) } });
  const reply = new Promise<{ status: number; body: any }>((resolve, reject) => {
    req.on('response', (res) => {
      const parts: Buffer[] = [];
      res.on('data', (part: Buffer) => parts.push(part));
      res.on('end', () => {
        const text = Buffer.concat(parts).toString('utf8');
        resolve({ status: res.statusCode ?? 0, body: text ? JSON.parse(text) : null });
      });
    });
    req.on('error', reject);
  });
  req.write(body.subarray(0, firstBytes));
  return {
    started: new Promise((resolve) => setTimeout(resolve, 150)),
    finish: () => {
      req.end(body.subarray(firstBytes));
      return reply;
    },
  };
}
