/** The account API over real HTTP, on a temporary data directory with a cheap password cost. */
import { mkdtemp, readdir, readFile, rm, stat } from 'node:fs/promises';
import { createServer, request, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createApi, type Api, type ApiOptions } from '../server/api.ts';
import { optionsFromEnv } from '../server/config.ts';
import { DB_FILE } from '../server/db.ts';
import { rateLimitKey } from '../server/http.ts';
import { BusyError, ByteBudget, DEFAULT_LIMITS, Gate } from '../server/ratelimit.ts';

const FAST = { N: 1024, r: 8, p: 1 };
const PASSWORD = 'correct horse battery';
const WIDE = { perUser: 1000, perIp: 1000, windowMs: 60_000 };
const DAY = 24 * 60 * 60 * 1000;

interface Harness {
  readonly dir: string;
  readonly base: string;
  api: Api;
  readonly logs: string[];
  restart(more?: Partial<ApiOptions>): void;
}

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function start(options: Partial<ApiOptions> = {}): Promise<Harness> {
  const dir = await mkdtemp(join(tmpdir(), 'quickwb-test-'));
  const logs: string[] = [];
  const all: ApiOptions = {
    dataDir: join(dir, 'data'),
    scrypt: FAST,
    limits: { login: WIDE, register: WIDE, password: WIDE },
    log: (message) => logs.push(message),
    ...options,
  };
  const harness = {
    dir: all.dataDir,
    base: '',
    api: createApi(all),
    logs,
    restart(more: Partial<ApiOptions> = {}): void {
      harness.api.close();
      harness.api = createApi({ ...all, ...more });
    },
  };
  const server: Server = createServer((req, res) => {
    if (harness.api.handle(req, res) === false) res.writeHead(418).end();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  harness.base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  cleanups.push(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    harness.api.close();
    await rm(dir, { recursive: true, force: true });
  });
  return harness;
}

interface Reply {
  readonly status: number;
  // Test code: the shape is what each assertion expects.
  readonly body: any;
  readonly bytes: Buffer;
  readonly headers: Headers;
}

/** One browser: keeps its cookie and sends the CSRF header. */
class Client {
  cookie = '';
  private readonly server: Harness;

  constructor(server: Harness) {
    this.server = server;
  }

  async send(method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<Reply> {
    const raw = body instanceof Uint8Array;
    const res = await fetch(`${this.server.base}${path}`, {
      method,
      headers: {
        ...(method === 'GET' || method === 'HEAD' ? {} : { 'x-quickwb': '1' }),
        ...(this.cookie ? { cookie: this.cookie } : {}),
        ...(body === undefined || raw ? {} : { 'content-type': 'application/json' }),
        ...headers,
      },
      body: body === undefined ? undefined : raw ? (body as Uint8Array<ArrayBuffer>) : typeof body === 'string' ? body : JSON.stringify(body),
    });
    const set = res.headers.get('set-cookie');
    if (set) {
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

  async board(name = 'Board'): Promise<string> {
    const reply = await this.send('POST', '/api/boards', { name });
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
}

async function signedIn(server: Harness, username = 'alice'): Promise<Client> {
  const client = new Client(server);
  expect((await client.register(username)).status).toBe(201);
  return client;
}

const code = (reply: Reply): [number, string] => [reply.status, reply.body?.error?.code];

/** Announces `length` bytes and writes them `size` at a time, one every `everyMs`, until it is answered. */
function drip(server: Harness, path: string, cookie: string, length: number, size: number, everyMs: number): Promise<number> {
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
function raw(server: Harness, method: string, path: string, headers: Record<string, string>, body = ''): Promise<number> {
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

describe('accounts and sessions', () => {
  it('leaves other paths to the caller', async () => {
    const server = await start();
    expect((await fetch(`${server.base}/index.html`)).status).toBe(418);
    expect((await fetch(`${server.base}/api`)).status).toBe(418);
    expect((await fetch(`${server.base}/api/nothing`)).status).toBe(404);
  });

  it('registers, reports, logs out and logs in, with a private cookie', async () => {
    const server = await start();
    const client = new Client(server);
    expect((await client.get('/api/session')).body).toEqual({ app: 'quickwb', user: null, signupAllowed: true });

    const registered = await client.register('Alice');
    expect(registered.status).toBe(201);
    expect(registered.body.user.username).toBe('alice');
    const cookie = registered.headers.get('set-cookie')!;
    expect(cookie).toMatch(/^qwb_session=[A-Za-z0-9_-]{43}; Path=\/; HttpOnly; SameSite=Strict; Max-Age=2592000$/);
    expect((await client.get('/api/session')).body.user).toEqual(registered.body.user);
    expect(registered.headers.get('cache-control')).toBe('no-store');
    expect(registered.headers.get('x-content-type-options')).toBe('nosniff');

    const old = client.cookie;
    expect((await client.send('POST', '/api/logout')).status).toBe(204);
    expect(client.cookie).toBe('');
    client.cookie = old;
    expect(code(await client.get('/api/boards'))).toEqual([401, 'unauthenticated']);
    expect((await client.send('POST', '/api/logout')).status).toBe(204);

    const back = await client.login('ALICE');
    expect(back.status).toBe(200);
    expect(back.body.user).toEqual(registered.body.user);
    expect((await client.get('/api/boards')).status).toBe(200);
  });

  it('marks the cookie Secure behind TLS', async () => {
    const server = await start();
    const reply = await new Client(server).send(
      'POST',
      '/api/register',
      { username: 'alice', password: PASSWORD },
      { 'x-forwarded-proto': 'https' },
    );
    expect(reply.headers.get('set-cookie')).toContain('; Secure');
  });

  it('refuses bad names, bad passwords, taken names and wrong credentials', async () => {
    const server = await start();
    await signedIn(server);
    const client = new Client(server);
    expect(code(await client.register('al'))).toEqual([400, 'invalid']);
    expect(code(await client.register('a b c'))).toEqual([400, 'invalid']);
    expect(code(await client.register('bob', 'short'))).toEqual([400, 'invalid']);
    expect(code(await client.register('bob', 'x'.repeat(201)))).toEqual([400, 'invalid']);
    expect(code(await client.register('ALICE'))).toEqual([409, 'username_taken']);
    const wrong = await client.login('alice', 'not the password');
    const unknown = await client.login('nobody', 'not the password');
    expect(code(wrong)).toEqual([401, 'bad_credentials']);
    expect(unknown.body).toEqual(wrong.body);
    expect(code(await client.send('POST', '/api/login', '{"username":'))).toEqual([400, 'invalid']);
    expect(code(await client.send('POST', '/api/login', '[1]'))).toEqual([400, 'invalid']);
    expect(client.cookie).toBe('');
  });

  it('can have registration turned off', async () => {
    const server = await start({ allowSignup: false });
    const client = new Client(server);
    expect((await client.get('/api/session')).body.signupAllowed).toBe(false);
    expect(code(await client.register('alice'))).toEqual([403, 'signup_disabled']);
  });

  it('keeps sessions over a restart, renews them and expires them', async () => {
    let now = 1_000_000;
    const server = await start({ now: () => now });
    const client = await signedIn(server);
    await client.send('PUT', '/api/settings', { apiKey: 'sk-1', model: 'm' });
    server.restart();
    expect((await client.get('/api/settings')).body.settings).toEqual({ apiKey: 'sk-1', model: 'm' });

    now += 20 * DAY;
    const renewed = await client.get('/api/session');
    expect(renewed.body.user.username).toBe('alice');
    expect(renewed.headers.get('set-cookie')).toContain('Max-Age=2592000');
    now += 29 * DAY;
    expect((await client.get('/api/boards')).status).toBe(200);
    now += 31 * DAY;
    expect(code(await client.get('/api/boards'))).toEqual([401, 'unauthenticated']);
    expect((await client.get('/api/session')).body.user).toBeNull();
  });

  it('changes the password, ends every old session and keeps the data', async () => {
    const server = await start();
    const first = await signedIn(server);
    await first.send('PUT', '/api/settings', { apiKey: 'sk-kept', model: 'm' });
    const second = new Client(server);
    await second.login('alice');

    const change = (currentPassword: string, newPassword: string): Promise<Reply> =>
      first.send('POST', '/api/password', { currentPassword, newPassword });
    expect(code(await change('wrong password', 'a new password'))).toEqual([403, 'bad_credentials']);
    expect(code(await change(PASSWORD, 'short'))).toEqual([400, 'invalid']);
    const stolen = first.cookie;
    const changed = await change(PASSWORD, 'a new password');
    expect(changed.status).toBe(204);
    // The caller gets a new cookie; a copy of the old one is worthless.
    expect(changed.headers.get('set-cookie')).toContain('Max-Age=2592000');
    expect(first.cookie).not.toBe(stolen);
    const thief = new Client(server);
    thief.cookie = stolen;
    expect(code(await thief.get('/api/settings'))).toEqual([401, 'unauthenticated']);
    expect((await thief.get('/api/session')).body.user).toBeNull();

    expect((await first.get('/api/settings')).body.settings.apiKey).toBe('sk-kept');
    expect(code(await second.get('/api/settings'))).toEqual([401, 'unauthenticated']);
    expect(code(await second.login('alice'))).toEqual([401, 'bad_credentials']);
    expect((await second.login('alice', 'a new password')).status).toBe(200);
    expect((await second.get('/api/settings')).body.settings.apiKey).toBe('sk-kept');
  });

  it('deletes an account with all its data, only with the password', async () => {
    const server = await start();
    const client = await signedIn(server);
    const id = await client.board();
    await client.upload(id, 'a1', Buffer.from('bytes'));
    const other = new Client(server);
    await other.login('alice');

    expect(code(await client.send('DELETE', '/api/account', { password: 'wrong password' }))).toEqual([403, 'bad_credentials']);
    expect((await client.send('DELETE', '/api/account', { password: PASSWORD })).status).toBe(204);
    expect(client.cookie).toBe('');
    expect((await other.get('/api/boards')).status).toBe(401);
    expect(code(await client.login('alice'))).toEqual([401, 'bad_credentials']);
    // The name is free again, and nothing of the old account comes with it.
    const again = await signedIn(server);
    expect((await again.get('/api/boards')).body.boards).toEqual([]);
    expect((await again.get(`/api/boards/${id}`)).status).toBe(404);
  });
});

describe('settings, boards and assets', () => {
  it('stores the settings', async () => {
    const server = await start();
    const client = await signedIn(server);
    expect((await client.get('/api/settings')).body).toEqual({ settings: null });
    expect((await client.send('PUT', '/api/settings', { apiKey: 'sk-ant-1', model: 'claude', extra: 1 })).status).toBe(204);
    expect((await client.get('/api/settings')).body).toEqual({ settings: { apiKey: 'sk-ant-1', model: 'claude' } });
    expect(code(await client.send('PUT', '/api/settings', { apiKey: 5, model: 'm' }))).toEqual([400, 'invalid']);
    const options = { apiKey: 'sk-ant-1', model: 'claude', effort: 'max', showWork: false, visuals: true, showThinking: false, instructions: 'x'.repeat(4000) };
    expect((await client.send('PUT', '/api/settings', options)).status).toBe(204);
    expect((await client.get('/api/settings')).body).toEqual({ settings: options });
    for (const bad of [{ effort: 'huge' }, { showWork: 1 }, { visuals: 'yes' }, { showThinking: null }, { instructions: 'x'.repeat(4001) }]) {
      expect(code(await client.send('PUT', '/api/settings', { apiKey: 'k', model: 'm', ...bad })), Object.keys(bad)[0]).toEqual([400, 'invalid']);
    }
    expect(code(await client.send('PUT', '/api/settings', { apiKey: 'x'.repeat(40_000), model: 'm' }))).toEqual([413, 'too_large']);
  });

  it('creates, saves, lists, renames and deletes boards', async () => {
    let now = 5000;
    const server = await start({ now: () => now });
    const client = await signedIn(server);
    const first = await client.board('  First  ');
    now += 10;
    const second = await client.board('Second');
    expect((await client.get(`/api/boards/${first}`)).body).toEqual({
      meta: { id: first, name: 'First', updatedAt: 5000, version: 0 },
      data: null,
      assets: [],
    });

    now += 10;
    const data = { document: { elements: [{ text: 'héllo ✓' }] }, prefs: { a: 1 }, theme: 'dark' };
    expect((await client.save(first, 0, data)).body).toEqual({ version: 1, updatedAt: 5020, missingAssets: [] });
    expect((await client.get(`/api/boards/${first}`)).body.data).toEqual(data);
    expect((await client.get('/api/boards')).body.boards.map((b: { id: string }) => b.id)).toEqual([first, second]);

    const renamed = await client.send('PATCH', `/api/boards/${second}`, { name: 'Renamed' });
    expect(renamed.body).toEqual({ id: second, name: 'Renamed', updatedAt: 5010, version: 0 });
    expect((await client.get('/api/boards')).body.boards[1].name).toBe('Renamed');
    expect(code(await client.send('PATCH', `/api/boards/${second}`, { name: '   ' }))).toEqual([400, 'invalid']);
    expect(code(await client.send('POST', '/api/boards', { name: 'x'.repeat(121) }))).toEqual([400, 'invalid']);

    expect((await client.send('DELETE', `/api/boards/${second}`)).status).toBe(204);
    expect((await client.send('DELETE', `/api/boards/${second}`)).status).toBe(404);
    expect((await client.get('/api/boards')).body.boards).toHaveLength(1);
    expect(code(await client.send('PATCH', '/api/boards', { name: 'x' }))).toEqual([405, 'method_not_allowed']);
    expect((await client.get('/api/boards/..%2f..')).status).toBe(404);
    expect(server.logs).toEqual([]);
  });

  it('refuses a save based on an old version', async () => {
    const server = await start();
    const client = await signedIn(server);
    const id = await client.board();
    await client.upload(id, 'keep', Buffer.from('k'));
    expect((await client.save(id, 0, { n: 1 }, ['keep'])).body.version).toBe(1);
    const stale = await client.save(id, 0, { n: 2 }, []);
    expect(code(stale)).toEqual([409, 'conflict']);
    expect(stale.body.error.version).toBe(1);
    // Nothing of the refused save happened, the clean-up included.
    const board = (await client.get(`/api/boards/${id}`)).body;
    expect(board.data).toEqual({ n: 1 });
    expect(board.assets).toHaveLength(1);
    expect(code(await client.save(id, -1))).toEqual([400, 'invalid']);
    expect(code(await client.send('PUT', `/api/boards/${id}`, { version: 1, data: [], assetIds: [] }))).toEqual([400, 'invalid']);
    expect(code(await client.send('PUT', `/api/boards/${id}`, { version: 1, data: {}, assetIds: ['a/b'] }))).toEqual([400, 'invalid']);
  });

  it('round-trips assets, reports missing ones and drops unreferenced ones', async () => {
    const server = await start();
    const client = await signedIn(server);
    const id = await client.board();
    const bytes = Uint8Array.from({ length: 70_000 }, (_, i) => i % 251);
    expect((await client.upload(id, 'img', bytes, 'Zoë — photo.png', 'image/png')).status).toBe(204);
    expect((await client.upload(id, 'old', Buffer.from('old'))).status).toBe(204);
    expect((await client.upload(id, 'empty', new Uint8Array(0), 'e.txt', 'text/plain')).status).toBe(204);

    const saved = await client.save(id, 0, { n: 1 }, ['img', 'empty', 'later', 'later']);
    expect(saved.body.missingAssets).toEqual(['later']);
    const board = (await client.get(`/api/boards/${id}`)).body;
    expect(board.assets).toEqual([
      { id: 'img', name: 'Zoë — photo.png', mime: 'image/png', size: 70_000 },
      { id: 'empty', name: 'e.txt', mime: 'text/plain', size: 0 },
    ]);
    const image = await client.get(`/api/boards/${id}/assets/img`);
    expect(image.headers.get('content-type')).toBe('application/octet-stream');
    expect(image.bytes.equals(Buffer.from(bytes))).toBe(true);
    expect((await client.get(`/api/boards/${id}/assets/empty`)).bytes).toHaveLength(0);
    expect(code(await client.get(`/api/boards/${id}/assets/old`))).toEqual([404, 'not_found']);

    await client.upload(id, 'img', Buffer.from('replaced'));
    expect((await client.get(`/api/boards/${id}/assets/img`)).bytes.toString()).toBe('replaced');
    expect((await client.upload(id, 'img', bytes, 'x', 'not\ta mime')).status).toBe(204);
    expect((await client.get(`/api/boards/${id}`)).body.assets.find((a: { id: string }) => a.id === 'img').mime).toBe(
      'application/octet-stream',
    );
    expect(
      code(await client.send('PUT', `/api/boards/${id}/assets/bad`, Buffer.from('x'), { 'x-asset-name': '%E0%' })),
    ).toEqual([400, 'invalid']);
  });
});

describe('protection', () => {
  it("treats another user's ids as unknown", async () => {
    const server = await start();
    const alice = await signedIn(server, 'alice');
    const bob = await signedIn(server, 'bob');
    const id = await alice.board('Private');
    await alice.upload(id, 'a1', Buffer.from('secret'));
    await alice.save(id, 0, { n: 1 }, ['a1']);

    const attempts = [
      bob.get(`/api/boards/${id}`),
      bob.save(id, 1),
      bob.send('PATCH', `/api/boards/${id}`, { name: 'mine' }),
      bob.send('DELETE', `/api/boards/${id}`),
      bob.get(`/api/boards/${id}/assets/a1`),
      bob.upload(id, 'a2', Buffer.from('x')),
    ];
    for (const reply of await Promise.all(attempts)) expect(code(reply)).toEqual([404, 'not_found']);
    expect((await bob.get('/api/boards')).body.boards).toEqual([]);
    expect((await bob.get('/api/settings')).body.settings).toBeNull();
    expect((await alice.get(`/api/boards/${id}`)).body.meta).toMatchObject({ name: 'Private', version: 1 });
  });

  it('answers 401 on every route that needs a session', async () => {
    const server = await start();
    const client = new Client(server);
    client.cookie = 'qwb_session=garbage';
    const routes: [string, string][] = [
      ['POST', '/api/password'],
      ['DELETE', '/api/account'],
      ['GET', '/api/settings'],
      ['PUT', '/api/settings'],
      ['GET', '/api/boards'],
      ['POST', '/api/boards'],
      ['GET', '/api/boards/x'],
      ['PUT', '/api/boards/x'],
      ['PATCH', '/api/boards/x'],
      ['DELETE', '/api/boards/x'],
      ['GET', '/api/boards/x/assets/y'],
      ['PUT', '/api/boards/x/assets/y'],
    ];
    for (const [method, path] of routes) {
      expect(code(await client.send(method, path)), `${method} ${path}`).toEqual([401, 'unauthenticated']);
    }
  });

  it('refuses cross-site requests', async () => {
    const server = await start();
    const client = await signedIn(server);
    const post = (headers: Record<string, string>): Promise<Reply> => client.send('POST', '/api/boards', { name: 'b' }, headers);
    expect(code(await post({ 'x-quickwb': '' }))).toEqual([403, 'forbidden']);
    expect(code(await post({ origin: 'http://evil.example' }))).toEqual([403, 'forbidden']);
    expect(code(await post({ origin: 'null' }))).toEqual([403, 'forbidden']);
    expect(code(await post({ origin: 'http://127.0.0.1:1' }))).toEqual([403, 'forbidden']);
    expect((await post({ origin: server.base })).status).toBe(201);
    expect((await post({ origin: 'https://board.example', 'x-forwarded-host': 'board.example:443' })).status).toBe(201);
    // Logging out and signing in are covered too.
    expect((await client.send('POST', '/api/logout', undefined, { origin: 'http://evil.example' })).status).toBe(403);
    expect((await client.send('POST', '/api/login', {}, { 'x-quickwb': '0' })).status).toBe(403);
    expect((await client.get('/api/boards')).body.boards).toHaveLength(2);
  });

  it('rate limits sign-in attempts by address and name', async () => {
    let now = 0;
    const server = await start({
      now: () => now,
      limits: {
        login: { perUser: 3, perIp: 6, windowMs: 1000 },
        register: { perUser: 10, perIp: 2, windowMs: 1000 },
        password: { perUser: 2, perIp: 10, windowMs: 1000 },
      },
    });
    const client = await signedIn(server);
    for (let i = 0; i < 3; i++) expect((await client.login('alice', 'wrong password')).status).toBe(401);
    const limited = await client.login('alice');
    expect(code(limited)).toEqual([429, 'rate_limited']);
    expect(limited.headers.get('retry-after')).toBe('1');
    for (let i = 0; i < 2; i++) expect((await client.login(`user${i}`, 'wrong password')).status).toBe(401);
    expect((await client.login('someone', 'wrong password')).status).toBe(429);
    // Another address behind a local proxy has its own counters.
    const elsewhere = await client.send('POST', '/api/login', { username: 'alice', password: PASSWORD }, { 'x-forwarded-for': '10.0.0.9' });
    expect(elsewhere.status).toBe(200);
    now += 1001;
    expect((await client.login('alice')).status).toBe(200);

    expect((await new Client(server).register('bob')).status).toBe(201);
    expect((await new Client(server).register('carol')).status).toBe(201);
    expect((await new Client(server).register('dave')).status).toBe(429);

    const change = (): Promise<Reply> => client.send('POST', '/api/password', { currentPassword: 'nope nope', newPassword: 'a new password' });
    expect((await change()).status).toBe(403);
    expect((await change()).status).toBe(403);
    expect((await change()).status).toBe(429);
    expect((await client.send('DELETE', '/api/account', { password: PASSWORD })).status).toBe(429);
  });

  it('limits guesses at one name however many addresses they come from', async () => {
    let now = 0;
    const server = await start({
      now: () => now,
      limits: {
        login: { perUser: 3, perIp: 6, perName: 5, windowMs: 1000 },
        register: WIDE,
        password: { perUser: 100, perIp: 100, perName: 2, windowMs: 1000 },
      },
    });
    const owner = await signedIn(server);
    await signedIn(server, 'bob');
    const from = (address: string, password: string, username = 'alice'): Promise<Reply> =>
      new Client(server).send('POST', '/api/login', { username, password }, { 'x-forwarded-for': address });

    // Successful sign-ins do not use the name's budget up.
    for (let i = 0; i < 8; i++) expect((await from(`10.0.1.${i}`, PASSWORD)).status).toBe(200);
    for (let i = 0; i < 5; i++) expect((await from(`10.0.0.${i}`, 'wrong password')).status).toBe(401);
    expect(code(await from('10.0.0.99', 'wrong password'))).toEqual([429, 'rate_limited']);
    expect(code(await from('10.0.0.98', PASSWORD))).toEqual([429, 'rate_limited']);
    expect((await from('10.0.0.99', PASSWORD, 'bob')).status).toBe(200);
    now += 1001;
    expect((await from('10.0.0.99', PASSWORD)).status).toBe(200);

    // The same for password changes with a stolen session.
    const change = (address: string): Promise<Reply> =>
      owner.send('POST', '/api/password', { currentPassword: 'nope nope', newPassword: 'a new password' }, { 'x-forwarded-for': address });
    expect((await change('10.1.0.1')).status).toBe(403);
    expect((await change('10.1.0.2')).status).toBe(403);
    expect((await change('10.1.0.3')).status).toBe(429);
    expect(DEFAULT_LIMITS.login.perName).toBeGreaterThan(DEFAULT_LIMITS.login.perUser);
  });

  it('does not let guesses from elsewhere lock a user out of the addresses they use', async () => {
    let now = 0;
    const server = await start({
      now: () => now,
      limits: { login: { perUser: 3, perIp: 100, perName: 5, windowMs: 1000 }, register: WIDE, password: WIDE },
    });
    const from = (address: string, password = PASSWORD, client = new Client(server)): Promise<Reply> =>
      client.send('POST', '/api/login', { username: 'alice', password }, { 'x-forwarded-for': address });
    let attacker = 0;
    const attack = async (): Promise<void> => {
      for (let i = 0; i < 5; i++) await from(`10.9.0.${attacker++}`, 'wrong password');
      expect((await from(`10.9.0.${attacker++}`, 'wrong password')).status).toBe(429);
    };
    await signedIn(server); // registering counts: this is from the loopback address
    expect((await from('10.0.2.1')).status).toBe(200);
    now += 1001;

    await attack();
    expect((await from('10.0.3.3')).status).toBe(429); // never signed in from there
    expect((await new Client(server).login('alice')).status).toBe(200);
    expect((await from('10.0.2.1')).status).toBe(200);
    // A known address keeps its own limit.
    for (let i = 0; i < 3; i++) expect((await from('10.0.2.1', 'wrong password')).status).toBe(401);
    expect((await from('10.0.2.1')).status).toBe(429);

    // A password change forgets every address but the one it came from.
    now += 1001;
    const owner = new Client(server);
    expect((await from('10.0.4.1', PASSWORD, owner)).status).toBe(200);
    const changed = await owner.send(
      'POST',
      '/api/password',
      { currentPassword: PASSWORD, newPassword: 'a new password' },
      { 'x-forwarded-for': '10.0.4.1' },
    );
    expect(changed.status).toBe(204);
    await attack();
    expect((await from('10.0.2.1', 'a new password')).status).toBe(429);
    expect((await from('10.0.4.1', 'a new password')).status).toBe(200);

    // And addresses are forgotten after 30 days.
    now += 31 * DAY;
    await attack();
    expect((await from('10.0.4.1', 'a new password')).status).toBe(429);
  });

  it('counts an IPv6 machine by its /64', () => {
    expect(rateLimitKey('192.168.1.7')).toBe('192.168.1.7');
    expect(rateLimitKey('::ffff:192.168.1.7')).toBe('192.168.1.7');
    expect(rateLimitKey('2001:db8:1:2:aaaa:bbbb:cccc:dddd')).toBe('2001:db8:1:2::/64');
    expect(rateLimitKey('2001:0DB8:1:2::1')).toBe('2001:db8:1:2::/64');
    expect(rateLimitKey('2001:db8::1')).toBe('2001:db8:0:0::/64');
    expect(rateLimitKey('fe80::1%en0')).toBe('fe80:0:0:0::/64');
  });

  it('stops registering at the account limit', async () => {
    const server = await start({ maxUsers: 2 });
    await signedIn(server, 'alice');
    expect((await new Client(server).get('/api/session')).body.signupAllowed).toBe(true);
    await signedIn(server, 'bob');
    expect((await new Client(server).get('/api/session')).body.signupAllowed).toBe(false);
    expect(code(await new Client(server).register('carol'))).toEqual([403, 'signup_disabled']);
    // The accounts that exist are not affected.
    expect((await new Client(server).login('bob')).status).toBe(200);
  });

  it('gives room for large bodies in turn, per user and overall', async () => {
    const budget = new ByteBudget(100, 60, 2);
    const order: string[] = [];
    const take = (who: string, bytes: number): Promise<() => void> =>
      budget.acquire(who, bytes).then((release) => (order.push(`${who}${bytes}`), release));
    const settle = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

    const a = await take('a', 50);
    const a2 = take('a', 20); // over a's own share: waits
    const b = await take('b', 40); // not held up by that
    const c = take('c', 30); // no room overall
    const d = take('d', 5); // would fit, but not ahead of c
    await settle();
    expect(order).toEqual(['a50', 'b40']);
    b();
    b(); // twice is harmless
    await settle();
    expect(order).toEqual(['a50', 'b40', 'c30', 'd5']);
    a();
    (await a2)();
    (await c)();
    (await d)();
    // More than a whole limit is let through on its own.
    (await take('a', 5000))();

    const held = await take('e', 60);
    const gone = new AbortController();
    const waiting = budget.acquire('e', 1, gone.signal);
    const other = budget.acquire('e', 1);
    await expect(budget.acquire('e', 1)).rejects.toBeInstanceOf(BusyError);
    gone.abort();
    await expect(waiting).rejects.toBeInstanceOf(BusyError);
    held();
    (await other)();
  });

  it('holds back an upload while others fill the budget, and drops a stalled one', async () => {
    const server = await start({ uploadBudget: { total: 1000, perUser: 1000 }, smallBodyBytes: 100, bodyPace: { idleMs: 300 } });
    const client = await signedIn(server);
    const id = await client.board();
    // Announces 900 bytes, sends a few and stops.
    let answered = 0;
    const stalled = raw(
      server,
      'PUT',
      `/api/boards/${id}/assets/slow`,
      { 'x-quickwb': '1', cookie: client.cookie, 'content-length': '900' },
      'xxxx',
    ).then((status) => (answered = status));
    await new Promise((resolve) => setTimeout(resolve, 60));
    const started = Date.now();
    // 500 more bytes do not fit beside it: the answer comes once it was given up.
    expect((await client.upload(id, 'next', new Uint8Array(500))).status).toBe(204);
    expect(Date.now() - started).toBeGreaterThan(150);
    await stalled;
    expect(answered).toBe(408);
    // Nothing stays reserved.
    expect((await client.upload(id, 'again', new Uint8Array(300))).status).toBe(204);
    expect((await client.get(`/api/boards/${id}/assets/next`)).bytes).toHaveLength(500);
    expect(server.logs).toEqual([]);
  });

  it('does not make small saves wait behind large uploads that stall', async () => {
    const server = await start();
    const stalled: ReturnType<typeof request>[] = [];
    // Two accounts fill the whole budget for large bodies, with one byte sent.
    for (const name of ['eve', 'mallory']) {
      const client = await signedIn(server, name);
      const id = await client.board();
      for (let i = 0; i < 6; i++) {
        const headers = { 'x-quickwb': '1', cookie: client.cookie, 'content-length': String(64 * 1024 * 1024) };
        const req = request(`${server.base}/api/boards/${id}/assets/a${i}`, { method: 'PUT', headers });
        req.on('error', () => {});
        req.write('x');
        stalled.push(req);
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
    try {
      const client = await signedIn(server);
      const id = await client.board();
      expect((await client.save(id, 0)).status).toBe(200);
      expect((await client.upload(id, 'small', new Uint8Array(100_000))).status).toBe(204);
    } finally {
      for (const req of stalled) req.destroy();
    }
  });

  it('gives up a body that trickles in, however often something arrives', async () => {
    const server = await start({ bodyPace: { idleMs: 5000, graceMs: 500, minBytesPerS: 1000 } });
    const client = await signedIn(server);
    const id = await client.board();
    const put = (asset: string, length: number, size: number): Promise<number> =>
      drip(server, `/api/boards/${id}/assets/${asset}`, client.cookie, length, size, 50);
    // 20 bytes a second: never idle, far too slow.
    expect(await put('trickle', 900, 1)).toBe(408);
    // Slow, but above the minimum: takes longer than the grace time and is kept.
    const started = Date.now();
    expect(await put('slow', 3000, 200)).toBe(204);
    expect(Date.now() - started).toBeGreaterThan(500);
    expect(server.logs).toEqual([]);
  });

  it('serves downloads through a budget smaller than what is asked for at once', async () => {
    const server = await start({ downloadBudget: { total: 100_000, perUser: 100_000 } });
    const client = await signedIn(server);
    const id = await client.board();
    for (const name of ['a', 'b', 'c', 'd']) await client.upload(id, name, new Uint8Array(70_000));
    await client.save(id, 0, { n: 1 }, ['a', 'b', 'c', 'd']);
    const replies = await Promise.all(['a', 'b', 'c', 'd'].map((name) => client.get(`/api/boards/${id}/assets/${name}`)));
    expect(replies.map((r) => r.bytes.length)).toEqual([70_000, 70_000, 70_000, 70_000]);
    expect((await client.get(`/api/boards/${id}`)).status).toBe(200);
  });

  it('counts file names and types towards the quota', async () => {
    const server = await start({ quotaBytes: 2000 });
    const client = await signedIn(server);
    const id = await client.board();
    const name = 'n'.repeat(600);
    expect((await client.upload(id, 'e1', new Uint8Array(0), name)).status).toBe(204);
    expect((await client.upload(id, 'e2', new Uint8Array(0), name)).status).toBe(204);
    expect(code(await client.upload(id, 'e3', new Uint8Array(0), name))).toEqual([413, 'quota']);
    expect((await client.upload(id, 'e1', new Uint8Array(0), name)).status).toBe(204);
  });

  it('bounds how many password checks run and wait', async () => {
    const gate = new Gate(1, 1);
    let release!: () => void;
    const first = gate.run(() => new Promise<void>((resolve) => (release = resolve)));
    const second = gate.run(async () => 2);
    await expect(gate.run(async () => 3)).rejects.toBeInstanceOf(BusyError);
    release();
    await first;
    await expect(second).resolves.toBe(2);
    await expect(gate.run(async () => 4)).resolves.toBe(4);
  });

  it('enforces the storage quota and the board cap', async () => {
    const server = await start({ quotaBytes: 1000, maxBoards: 2 });
    const client = await signedIn(server);
    const id = await client.board();
    expect((await client.upload(id, 'a', new Uint8Array(600))).status).toBe(204);
    expect(code(await client.upload(id, 'b', new Uint8Array(600)))).toEqual([413, 'quota']);
    expect((await client.upload(id, 'a', new Uint8Array(900))).status).toBe(204);
    expect(code(await client.save(id, 0, { text: 'x'.repeat(200) }, ['a']))).toEqual([413, 'quota']);
    expect((await client.get(`/api/boards/${id}`)).body.meta.version).toBe(0);
    // Dropping the file in the same save makes room.
    expect((await client.save(id, 0, { text: 'x'.repeat(200) }, [])).status).toBe(200);
    expect((await client.upload(id, 'b', new Uint8Array(600))).status).toBe(204);
    // Over a lowered quota, a save that shrinks the board still works.
    server.restart({ quotaBytes: 100 });
    expect((await client.save(id, 1, { text: 'x' }, ['b'])).status).toBe(200);
    expect(code(await client.save(id, 2, { text: 'x'.repeat(50) }, ['b']))).toEqual([413, 'quota']);

    await client.board();
    expect(code(await client.send('POST', '/api/boards', { name: 'third' }))).toEqual([413, 'quota']);
  });

  it('limits request sizes, declared or not, and checks the session first', async () => {
    const server = await start({ maxBoardBytes: 2000, maxAssetBytes: 3000 });
    const client = await signedIn(server);
    const id = await client.board();
    expect(code(await client.save(id, 0, { text: 'x'.repeat(5000) }))).toEqual([413, 'too_large']);
    expect(code(await client.save(id, 0, { text: 'x'.repeat(2 * 1024 * 1024) }))).toEqual([413, 'too_large']);
    expect(code(await client.upload(id, 'big', new Uint8Array(3001)))).toEqual([413, 'too_large']);
    expect((await client.upload(id, 'fits', new Uint8Array(3000))).status).toBe(204);
    expect(code(await client.send('POST', '/api/login', 'x'.repeat(100_000)))).toEqual([413, 'too_large']);

    // Chunked: no Content-Length to go by.
    const chunked = { 'x-quickwb': '1', cookie: client.cookie, 'transfer-encoding': 'chunked' };
    expect(await raw(server, 'PUT', `/api/boards/${id}/assets/big`, chunked, 'x'.repeat(10_000))).toBe(413);
    // Announced but never sent: the answer must not wait for the body.
    const announced = { 'x-quickwb': '1', 'content-length': String(50_000_000) };
    expect(await raw(server, 'PUT', `/api/boards/${id}`, announced)).toBe(401);
    expect(await raw(server, 'PUT', `/api/boards/nope`, { ...announced, cookie: client.cookie })).toBe(404);
    expect(await raw(server, 'PUT', `/api/boards/${id}`, { ...announced, cookie: client.cookie })).toBe(413);
    expect((await client.get('/api/session')).status).toBe(200);
    expect(server.logs).toEqual([]);
  });

  it('answers 500 without details and keeps running', async () => {
    const server = await start();
    const client = await signedIn(server);
    const id = await client.board();
    const sqlite = process.getBuiltinModule('node:sqlite');
    const db = new sqlite.DatabaseSync(join(server.dir, DB_FILE));
    db.prepare("UPDATE boards SET name = x'0102' WHERE id = ?").run(id);
    db.close();
    const reply = await client.get('/api/boards');
    expect(code(reply)).toEqual([500, 'server_error']);
    expect(reply.body.error.message).not.toContain('cipher');
    expect(server.logs).toHaveLength(1);
    expect((await client.get('/api/session')).status).toBe(200);
  });
});

describe('encryption at rest', () => {
  async function diskBytes(dir: string): Promise<Buffer> {
    const files = await readdir(dir);
    return Buffer.concat(await Promise.all(files.map((file) => readFile(join(dir, file)))));
  }

  it('writes no plaintext, password or token to disk, in a private directory', async () => {
    const server = await start();
    const client = await signedIn(server);
    const secrets = {
      password: 'PlaintextPassword-7f3a',
      apiKey: 'sk-ant-PLAINTEXT-APIKEY-91c2',
      name: 'PLAINTEXT-BOARD-NAME-44d0',
      renamed: 'PLAINTEXT-RENAMED-55e1',
      text: 'PLAINTEXT-BOARD-TEXT-8b12',
      bytes: 'PLAINTEXT-ASSET-BYTES-02aa',
      file: 'PLAINTEXT-FILE-NAME-cc31.pdf',
      mime: 'application/x-plaintext-mime',
    };
    expect(
      (await client.send('POST', '/api/password', { currentPassword: PASSWORD, newPassword: secrets.password })).status,
    ).toBe(204);
    await client.send('PUT', '/api/settings', { apiKey: secrets.apiKey, model: 'm' });
    const id = await client.board(secrets.name);
    await client.send('PATCH', `/api/boards/${id}`, { name: secrets.renamed });
    await client.upload(id, 'a1', Buffer.from(secrets.bytes.repeat(500)), secrets.file, secrets.mime);
    await client.save(id, 0, { document: { text: secrets.text.repeat(500) }, prefs: {}, theme: 'x' }, ['a1']);
    const token = client.cookie.split('=')[1]!;

    const check = async (): Promise<void> => {
      const disk = await diskBytes(server.dir);
      expect(disk.includes('alice')).toBe(true); // the search does see what is stored in the clear
      for (const [what, value] of Object.entries(secrets)) expect(disk.includes(value), what).toBe(false);
      expect(disk.includes(token), 'token text').toBe(false);
      expect(disk.includes(Buffer.from(token, 'base64url')), 'token bytes').toBe(false);
    };
    await check(); // with the write-ahead log
    expect((await stat(server.dir)).mode & 0o777).toBe(0o700);
    for (const file of await readdir(server.dir)) expect((await stat(join(server.dir, file))).mode & 0o777, file).toBe(0o600);
    server.api.close();
    await check(); // and after it is folded into the database
  });

  it('will not open a ciphertext moved to another record', async () => {
    const server = await start();
    const client = await signedIn(server);
    const one = await client.board('one');
    const two = await client.board('two');
    const sqlite = process.getBuiltinModule('node:sqlite');
    const db = new sqlite.DatabaseSync(join(server.dir, DB_FILE));
    db.prepare('UPDATE boards SET name = (SELECT name FROM boards WHERE id = ?) WHERE id = ?').run(one, two);
    db.close();
    expect((await client.get(`/api/boards/${two}`)).status).toBe(500);
    expect((await client.get(`/api/boards/${one}`)).status).toBe(200);
  });
});

describe('environment', () => {
  it('reads the settings and rejects nonsense', () => {
    expect(optionsFromEnv({})).toMatchObject({ allowSignup: true, maxUsers: 20, quotaBytes: 2048 * 1024 * 1024 });
    expect(optionsFromEnv({}).dataDir).toBe(join(import.meta.dirname, '..', 'data'));
    expect(optionsFromEnv({ QUICKWB_DATA_DIR: '/srv/q', QUICKWB_QUOTA_MB: '1', QUICKWB_ALLOW_SIGNUP: 'false' })).toEqual({
      dataDir: '/srv/q',
      quotaBytes: 1024 * 1024,
      allowSignup: false,
      maxUsers: 20,
    });
    expect(optionsFromEnv({ QUICKWB_MAX_ACCOUNTS: '3' })).toMatchObject({ maxUsers: 3 });
    expect(() => optionsFromEnv({ QUICKWB_QUOTA_MB: 'lots' })).toThrow(/QUICKWB_QUOTA_MB/);
    expect(() => optionsFromEnv({ QUICKWB_MAX_ACCOUNTS: '-1' })).toThrow(/QUICKWB_MAX_ACCOUNTS/);
  });
});
