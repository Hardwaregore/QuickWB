/** The admin routes, /api/admin/* (server/admin.ts, contract server/protocol-admin.ts). */
import { describe, expect, it } from 'vitest';
import { randomId } from '../server/crypto.ts';
import { AUDIT_PAGE, BAN_REASON_MAX } from '../server/protocol-admin.ts';
import {
  addMember,
  Client,
  code,
  createOrg,
  fakeLive,
  signedIn,
  slowRequest,
  start,
  tokenClient,
  type Harness,
} from './serverhelpers.ts';

const SECRET_NAME = 'Plans for the surprise party';

/** A server whose first account (`admin`) is its admin, plus one ordinary user. */
async function setup(options: Parameters<typeof start>[0] = {}): Promise<{ server: Harness; admin: Client; bob: Client }> {
  const server = await start(options);
  const admin = await signedIn(server, 'admin');
  const bob = await signedIn(server, 'bob');
  return { server, admin, bob };
}

const idOf = (server: Harness, username: string): string => server.ctx.db.userByName(username)!.id;

const userPath = (id: string, action?: string): string => `/api/admin/users/${id}${action === undefined ? '' : `/${action}`}`;

function auditRows(server: Harness): { actor: string; action: string; target: string; detail: string }[] {
  return server.ctx.db.prepare('SELECT actor, action, target, detail FROM audit_log ORDER BY id').all() as never;
}

function countOf(server: Harness, sql: string, ...params: string[]): number {
  return (server.ctx.db.prepare(sql).get(...params) as { n: number }).n;
}

/** A pooled key of `owner` in a fresh organization, written directly (aipool.ts is not needed). */
function pooledKey(owner: Client): string {
  const ctx = owner.server.ctx;
  const org = createOrg(owner);
  const id = randomId();
  ctx.db
    .prepare(
      `INSERT INTO org_keys (id, org_id, owner_id, hint, enabled, limits, created_at, label, api_key)
       VALUES (?, ?, ?, 'abcd', 1, '{}', ?, ?, ?)`,
    )
    .run(id, org.id, owner.userId(), ctx.now(), Buffer.from('sealed label'), Buffer.from('sealed key'));
  return id;
}

describe('who may use the admin routes', () => {
  it('refuses non-admins, signed-out callers and access tokens', async () => {
    const { server, admin, bob } = await setup();
    const target = idOf(server, 'bob');
    const routes: [string, string, unknown?][] = [
      ['GET', '/api/admin/overview'],
      ['PATCH', '/api/admin/settings', { signup: 'closed' }],
      ['GET', '/api/admin/users'],
      ['GET', '/api/admin/audit'],
      ['POST', userPath(target, 'approve'), {}],
      ['POST', userPath(target, 'deny'), {}],
      ['POST', userPath(target, 'ban'), {}],
      ['POST', userPath(target, 'unban'), {}],
      ['POST', userPath(target, 'role'), { role: 'admin' }],
      ['POST', userPath(target, 'quota'), { quotaBytes: 1 }],
      ['POST', userPath(target, 'signout'), {}],
      ['DELETE', userPath(target)],
    ];
    const anonymous = new Client(server);
    const adminToken = tokenClient(admin).client;
    const bobToken = tokenClient(bob).client;
    for (const [method, path, body] of routes) {
      expect(code(await bob.send(method, path, body)), `${method} ${path}`).toEqual([403, 'forbidden']);
      expect(code(await anonymous.send(method, path, body))).toEqual([401, 'unauthenticated']);
      expect(code(await adminToken.send(method, path, body))).toEqual([403, 'token_not_allowed']);
      expect(code(await bobToken.send(method, path, body))).toEqual([403, 'token_not_allowed']);
    }
    // Nothing changed, and a non-admin cannot tell a real id from an unknown one.
    expect(code(await bob.send('DELETE', userPath('nobody-here')))).toEqual([403, 'forbidden']);
    expect(server.ctx.db.userByName('bob')).toMatchObject({ status: 'active', role: 'user' });
    expect(server.ctx.settings.get().signup).toBe('open');
    expect(auditRows(server).filter((row) => row.action !== 'admin.first')).toEqual([]);
    // Unknown admin paths and methods.
    expect(code(await admin.get('/api/admin/nothing'))).toEqual([404, 'not_found']);
    expect(code(await admin.send('POST', userPath(target, 'promote'), {}))).toEqual([404, 'not_found']);
    expect(code(await admin.send('POST', '/api/admin/overview', {}))).toEqual([405, 'method_not_allowed']);
    // A change without the cross-site header is refused before anything else.
    const noCsrf = new Client(server, { csrf: false });
    noCsrf.cookie = admin.cookie;
    expect(code(await noCsrf.send('POST', userPath(target, 'ban'), {}))).toEqual([403, 'forbidden']);
    expect(server.ctx.db.userByName('bob')!.status).toBe('active');
  });

  it('reads the role on every request', async () => {
    const { server, admin, bob } = await setup();
    expect((await admin.get('/api/admin/users')).status).toBe(200);
    server.ctx.db.setRole(idOf(server, 'bob'), 'admin');
    expect((await bob.get('/api/admin/users')).status).toBe(200);
    server.ctx.db.setRole(idOf(server, 'bob'), 'user');
    expect(code(await bob.get('/api/admin/users'))).toEqual([403, 'forbidden']);
  });

  it('refuses a change when the caller stopped being an admin while sending it', async () => {
    const { server, admin } = await setup();
    const carol = await signedIn(server, 'carol');
    server.ctx.db.setRole(idOf(server, 'carol'), 'admin');
    const body = Buffer.from(JSON.stringify({ role: 'user' }));
    const slow = slowRequest(server, 'POST', userPath(idOf(server, 'admin'), 'role'), { 'x-quickwb': '1', cookie: carol.cookie, 'content-type': 'application/json' }, body, 4);
    await slow.started;
    expect((await admin.send('POST', userPath(idOf(server, 'carol'), 'role'), { role: 'user' })).status).toBe(200);
    const reply = await slow.finish();
    expect([reply.status, reply.body.error.code]).toEqual([403, 'forbidden']);
    expect(server.ctx.db.userByName('admin')!.role).toBe('admin');
  });
});

describe('overview and settings', () => {
  it('reports settings and counts, and never anything sealed', async () => {
    const { server, admin, bob } = await setup({ quotaBytes: 10_000_000, maxUsers: 7 });
    const live = fakeLive(server);
    server.ctx.live = { ...server.ctx.live, connections: () => 3 };
    const boardId = await bob.board(SECRET_NAME);
    expect((await bob.upload(boardId, 'file1', new Uint8Array(1000), 'secret-file-name.png', 'image/png')).status).toBe(204);
    await admin.board('Admin board');
    server.ctx.settings.update({ signup: 'approval' });
    expect((await new Client(server).register('carol')).status).toBe(202);
    server.ctx.settings.update({ signup: 'open' });
    const dave = await signedIn(server, 'dave');
    server.ctx.db.setStatus(dave.userId(), 'banned', 'spam');
    createOrg(admin);

    const reply = await admin.get('/api/admin/overview');
    expect(reply.status).toBe(200);
    const storage = server.ctx.db.usage(idOf(server, 'admin')) + server.ctx.db.usage(idOf(server, 'bob'));
    expect(reply.body.settings).toEqual({ signup: 'open', maxUsers: 7, defaultQuotaBytes: 10_000_000 });
    expect(reply.body.stats).toMatchObject({ users: 4, pending: 1, banned: 1, boards: 2, orgs: 1, storageBytes: storage, liveConnections: 3 });
    expect(reply.body.stats.storageBytes).toBeGreaterThan(1000);
    expect(reply.body.stats.databaseBytes).toBeGreaterThan(4096);

    const users = await admin.get('/api/admin/users');
    const text = JSON.stringify([reply.body, users.body, (await admin.get('/api/admin/audit')).body]);
    for (const secret of [SECRET_NAME, 'secret-file-name', 'Admin board', 'sealed']) expect(text).not.toContain(secret);
    expect(live.scopes).toEqual([]);
  });

  it('validates, stores and audits a settings change, which takes effect at once', async () => {
    const { server, admin } = await setup();
    for (const bad of [{ signup: 'maybe' }, { maxUsers: -1 }, { maxUsers: 1.5 }, { defaultQuotaBytes: '1' }, { unknown: 1 }, [1]]) {
      expect(code(await admin.send('PATCH', '/api/admin/settings', bad))).toEqual([400, 'invalid']);
    }
    const newcomer = new Client(server);
    // closed: no new accounts
    let reply = await admin.send('PATCH', '/api/admin/settings', { signup: 'closed', defaultQuotaBytes: 5000 });
    expect(reply.status).toBe(200);
    expect(reply.body).toMatchObject({ signup: 'closed', defaultQuotaBytes: 5000 });
    expect((await newcomer.get('/api/session')).body).toMatchObject({ signup: 'closed', signupAllowed: false });
    expect(code(await newcomer.register('carol'))).toEqual([403, 'signup_disabled']);
    // approval: the account waits
    expect((await admin.send('PATCH', '/api/admin/settings', { signup: 'approval' })).body.signup).toBe('approval');
    expect((await newcomer.get('/api/session')).body).toMatchObject({ signup: 'approval', signupAllowed: true });
    expect((await newcomer.register('carol')).status).toBe(202);
    // open: straight in
    expect((await admin.send('PATCH', '/api/admin/settings', { signup: 'open' })).status).toBe(200);
    expect((await new Client(server).register('dave')).status).toBe(201);
    // maxUsers: 4 accounts exist now
    expect((await admin.send('PATCH', '/api/admin/settings', { maxUsers: 4 })).status).toBe(200);
    expect((await newcomer.get('/api/session')).body.signupAllowed).toBe(false);
    expect(code(await new Client(server).register('erin'))).toEqual([403, 'signup_disabled']);

    // Kept over a restart.
    server.restart();
    expect(server.ctx.settings.get()).toMatchObject({ signup: 'open', maxUsers: 4, defaultQuotaBytes: 5000 });
    const changes = auditRows(server).filter((row) => row.action === 'settings.update');
    expect(changes.map((row) => [row.actor, row.target])).toEqual([
      ['admin', 'signup'],
      ['admin', 'defaultQuotaBytes'],
      ['admin', 'signup'],
      ['admin', 'signup'],
      ['admin', 'maxUsers'],
    ]);
    expect(changes[0]!.detail).toBe('open -> closed');
    // A patch that changes nothing writes no entry.
    expect((await admin.send('PATCH', '/api/admin/settings', {})).status).toBe(200);
    expect(auditRows(server).filter((row) => row.action === 'settings.update')).toHaveLength(5);
  });
});

describe('the user list', () => {
  it('lists pending users first, then newest, with sizes and board counts', async () => {
    let now = 1_000_000;
    const server = await start({ now: () => now, signup: 'approval' });
    const admin = await signedIn(server, 'admin'); // the first account does not wait
    now += 500;
    expect((await new Client(server).register('bob')).status).toBe(202);
    now += 500;
    server.ctx.settings.update({ signup: 'open' });
    const carol = await signedIn(server, 'carol');
    now += 1000;
    server.ctx.settings.update({ signup: 'approval' });
    expect((await new Client(server).register('dave')).status).toBe(202);
    now += 1000;
    server.ctx.settings.update({ signup: 'open' });
    await signedIn(server, 'erin');
    const boardId = await carol.board('One');
    await carol.board('Two');
    expect((await carol.upload(boardId, 'file1', new Uint8Array(500))).status).toBe(204);
    server.ctx.db.prepare('UPDATE users SET quota_bytes = 1234 WHERE username = ?').run('carol');

    const reply = await admin.get('/api/admin/users');
    expect(reply.status).toBe(200);
    const users = reply.body.users as Record<string, unknown>[];
    expect(users.map((user) => user.username)).toEqual(['dave', 'bob', 'erin', 'carol', 'admin']);
    const carolRow = users.find((user) => user.username === 'carol')!;
    expect(carolRow).toEqual({
      id: carol.userId(),
      username: 'carol',
      displayName: '',
      avatar: 0,
      role: 'user',
      status: 'active',
      createdAt: 1_001_000,
      lastSeen: expect.any(Number),
      storageBytes: server.ctx.db.usage(carol.userId()),
      quotaBytes: 1234,
      boards: 2,
      banReason: '',
    });
    expect(carolRow.storageBytes).toBeGreaterThan(500);
    expect(users.find((user) => user.username === 'dave')).toMatchObject({ status: 'pending', boards: 0, storageBytes: 0, quotaBytes: null, lastSeen: 0 });
    expect(users.find((user) => user.username === 'admin')).toMatchObject({ role: 'admin', status: 'active' });
  });
});

describe('approval', () => {
  it('lets a waiting account in once approved, end to end', async () => {
    const server = await start({ signup: 'approval' });
    const admin = await signedIn(server, 'admin');
    const carol = new Client(server);
    expect((await carol.register('carol')).status).toBe(202);
    expect(code(await carol.login('carol'))).toEqual([403, 'pending_approval']);
    const id = idOf(server, 'carol');
    expect(code(await admin.send('POST', userPath(id, 'unban'), {}))).toEqual([409, 'wrong_state']);
    const approved = await admin.send('POST', userPath(id, 'approve'), {});
    expect(approved.status).toBe(200);
    expect(approved.body).toMatchObject({ id, username: 'carol', status: 'active', role: 'user' });
    expect((await carol.login('carol')).status).toBe(200);
    expect((await carol.get('/api/session')).body.user.username).toBe('carol');
    expect(code(await admin.send('POST', userPath(id, 'approve'), {}))).toEqual([409, 'wrong_state']);
    expect(code(await admin.send('POST', userPath(id, 'deny'), {}))).toEqual([409, 'wrong_state']);
    expect(code(await admin.send('POST', userPath('unknown', 'approve'), {}))).toEqual([404, 'not_found']);
    expect(auditRows(server).find((row) => row.action === 'user.approve')).toEqual({ actor: 'admin', action: 'user.approve', target: 'carol', detail: '' });
  });

  it('deletes a denied account', async () => {
    const server = await start({ signup: 'approval' });
    const admin = await signedIn(server, 'admin');
    const carol = new Client(server);
    expect((await carol.register('carol')).status).toBe(202);
    const id = idOf(server, 'carol');
    expect((await admin.send('POST', userPath(id, 'deny'), {})).status).toBe(204);
    expect(server.ctx.db.userById(id)).toBeUndefined();
    expect(code(await carol.login('carol'))).toEqual([401, 'bad_credentials']);
    expect(code(await admin.send('POST', userPath(id, 'deny'), {}))).toEqual([404, 'not_found']);
    // The name is free again.
    expect((await new Client(server).register('carol')).status).toBe(202);
    expect(auditRows(server).find((row) => row.action === 'user.deny')).toMatchObject({ actor: 'admin', target: 'carol' });
    // An active account cannot be denied (it is deleted with DELETE instead).
    expect(code(await admin.send('POST', userPath(idOf(server, 'admin'), 'deny'), {}))).toEqual([409, 'self']);
  });
});

describe('ban and unban', () => {
  it('ends every session, token and stream, and disables the pooled keys they shared', async () => {
    const { server, admin, bob } = await setup();
    const live = fakeLive(server);
    const token = tokenClient(bob).client;
    const keyId = pooledKey(bob);
    const id = bob.userId();
    expect((await token.get('/api/boards')).status).toBe(200);

    expect(code(await admin.send('POST', userPath(id, 'ban'), { reason: 7 }))).toEqual([400, 'invalid']);
    expect(code(await admin.send('POST', userPath(id, 'ban'), { reason: 'x'.repeat(BAN_REASON_MAX + 1) }))).toEqual([400, 'invalid']);
    expect(code(await admin.send('POST', userPath(id, 'ban'), { reason: 'two\nlines' }))).toEqual([400, 'invalid']);
    expect(code(await admin.send('POST', userPath('unknown', 'ban'), {}))).toEqual([404, 'not_found']);
    expect(live.scopes).toEqual([]);

    const reply = await admin.send('POST', userPath(id, 'ban'), { reason: '  Spam  ' });
    expect(reply.status).toBe(200);
    expect(reply.body).toMatchObject({ id, status: 'banned', banReason: 'Spam' });
    // Ended in the database at once, not only on their next request.
    expect(countOf(server, 'SELECT COUNT(*) AS n FROM sessions WHERE user_id = ?', id)).toBe(0);
    expect(countOf(server, 'SELECT COUNT(*) AS n FROM api_tokens WHERE user_id = ?', id)).toBe(0);
    expect(countOf(server, 'SELECT enabled AS n FROM org_keys WHERE id = ?', keyId)).toBe(0);
    expect(live.scopes).toEqual([{ userId: id }]);
    expect(code(await bob.get('/api/boards'))).toEqual([401, 'unauthenticated']);
    expect(code(await token.get('/api/boards'))).toEqual([401, 'unauthenticated']);
    const login = await bob.login('bob');
    expect(code(login)).toEqual([403, 'banned']);
    expect(login.body.error.message).toContain('Spam');
    expect(auditRows(server).find((row) => row.action === 'user.ban')).toEqual({ actor: 'admin', action: 'user.ban', target: 'bob', detail: 'Spam' });

    // Unban: the account works again; the pooled key stays off until its organization turns it on.
    const unbanned = await admin.send('POST', userPath(id, 'unban'), {});
    expect(unbanned.body).toMatchObject({ status: 'active', banReason: '' });
    expect((await bob.login('bob')).status).toBe(200);
    expect(countOf(server, 'SELECT enabled AS n FROM org_keys WHERE id = ?', keyId)).toBe(0);
    expect(code(await admin.send('POST', userPath(id, 'unban'), {}))).toEqual([409, 'wrong_state']);
    expect(auditRows(server).find((row) => row.action === 'user.unban')).toMatchObject({ target: 'bob' });
  });

  it('bans without a reason, with an empty body too', async () => {
    const { server, admin, bob } = await setup();
    const reply = await admin.send('POST', userPath(bob.userId(), 'ban'));
    expect(reply.body).toMatchObject({ status: 'banned', banReason: '' });
    expect(code(await bob.login('bob'))).toEqual([403, 'banned']);
    expect(server.ctx.db.userByName('bob')!.status).toBe('banned');
  });
});

describe('role, quota and sign-out', () => {
  it('promotes and demotes, ending the streams of the user', async () => {
    const { server, admin, bob } = await setup();
    const live = fakeLive(server);
    const id = bob.userId();
    expect(code(await admin.send('POST', userPath(id, 'role'), { role: 'owner' }))).toEqual([400, 'invalid']);
    const promoted = await admin.send('POST', userPath(id, 'role'), { role: 'admin' });
    expect(promoted.body).toMatchObject({ role: 'admin' });
    expect((await bob.get('/api/session')).body.user.role).toBe('admin');
    expect((await bob.get('/api/admin/users')).status).toBe(200);
    // Unchanged: no entry, no revalidation.
    expect((await admin.send('POST', userPath(id, 'role'), { role: 'admin' })).status).toBe(200);
    expect(live.scopes).toEqual([{ userId: id }]);
    expect((await admin.send('POST', userPath(id, 'role'), { role: 'user' })).body.role).toBe('user');
    expect(code(await bob.get('/api/admin/users'))).toEqual([403, 'forbidden']);
    expect(live.scopes).toEqual([{ userId: id }, { userId: id }]);
    expect(auditRows(server).filter((row) => row.action === 'user.role').map((row) => row.detail)).toEqual(['admin', 'user']);
  });

  it('enforces a quota change on the next upload, and null goes back to the default', async () => {
    const { server, admin, bob } = await setup({ quotaBytes: 1_000_000 });
    const boardId = await bob.board();
    expect((await bob.upload(boardId, 'file1', new Uint8Array(1000))).status).toBe(204);
    for (const bad of [{ quotaBytes: -1 }, { quotaBytes: 1.5 }, { quotaBytes: '100' }, {}]) {
      expect(code(await admin.send('POST', userPath(bob.userId(), 'quota'), bad))).toEqual([400, 'invalid']);
    }
    const set = await admin.send('POST', userPath(bob.userId(), 'quota'), { quotaBytes: 2000 });
    expect(set.body).toMatchObject({ quotaBytes: 2000 });
    expect(code(await bob.upload(boardId, 'file2', new Uint8Array(1500)))).toEqual([413, 'quota']);
    expect((await bob.get('/api/profile')).body.quotaBytes).toBe(2000);
    const reset = await admin.send('POST', userPath(bob.userId(), 'quota'), { quotaBytes: null });
    expect(reset.body.quotaBytes).toBeNull();
    expect((await bob.upload(boardId, 'file2', new Uint8Array(1500))).status).toBe(204);
    expect(auditRows(server).filter((row) => row.action === 'user.quota').map((row) => row.detail)).toEqual(['2000', 'default']);
  });

  it('signs a user out everywhere', async () => {
    const { server, admin, bob } = await setup();
    const live = fakeLive(server);
    const token = tokenClient(bob).client;
    const id = bob.userId();
    expect((await admin.send('POST', userPath(id, 'signout'), {})).status).toBe(204);
    expect(countOf(server, 'SELECT COUNT(*) AS n FROM sessions WHERE user_id = ?', id)).toBe(0);
    expect(countOf(server, 'SELECT COUNT(*) AS n FROM api_tokens WHERE user_id = ?', id)).toBe(0);
    expect(live.scopes).toEqual([{ userId: id }]);
    expect(code(await bob.get('/api/boards'))).toEqual([401, 'unauthenticated']);
    expect(code(await token.get('/api/boards'))).toEqual([401, 'unauthenticated']);
    // They may sign in again.
    expect((await bob.login('bob')).status).toBe(200);
    expect(code(await admin.send('POST', userPath('unknown', 'signout'), {}))).toEqual([404, 'not_found']);
    expect(auditRows(server).find((row) => row.action === 'user.signout')).toMatchObject({ actor: 'admin', target: 'bob' });
  });
});

describe('delete', () => {
  it('deletes the user and everything they own', async () => {
    const { server, admin, bob } = await setup();
    const live = fakeLive(server);
    const carol = await signedIn(server, 'carol');
    const own = await bob.board('Mine');
    expect((await bob.upload(own, 'file1', new Uint8Array(100))).status).toBe(204);
    const shared = await carol.board('Carol’s');
    addMember(carol, shared, bob);
    const id = bob.userId();
    expect((await admin.send('DELETE', userPath(id))).status).toBe(204);
    expect(server.ctx.db.userById(id)).toBeUndefined();
    expect(server.ctx.db.board(own)).toBeUndefined();
    expect(countOf(server, 'SELECT COUNT(*) AS n FROM assets WHERE board_id = ?', own)).toBe(0);
    expect(countOf(server, 'SELECT COUNT(*) AS n FROM board_members WHERE user_id = ?', id)).toBe(0);
    expect(server.ctx.db.board(shared)).toBeDefined();
    expect(live.scopes).toContainEqual({ userId: id });
    expect(live.scopes).toContainEqual({ boardId: own });
    expect(code(await bob.get('/api/boards'))).toEqual([401, 'unauthenticated']);
    expect(code(await admin.send('DELETE', userPath(id)))).toEqual([404, 'not_found']);
    expect(auditRows(server).find((row) => row.action === 'user.delete')).toEqual({ actor: 'admin', action: 'user.delete', target: 'bob', detail: '' });
  });
});

describe('the last admin and oneself', () => {
  it('never leaves the server without an active admin', async () => {
    const { server, admin, bob } = await setup();
    const me = admin.userId();
    // The only admin: told to make someone else an admin first.
    expect(code(await admin.send('POST', userPath(me, 'role'), { role: 'user' }))).toEqual([409, 'last_admin']);
    expect(code(await admin.send('POST', userPath(me, 'ban'), {}))).toEqual([409, 'last_admin']);
    expect(code(await admin.send('DELETE', userPath(me)))).toEqual([409, 'last_admin']);
    expect(code(await admin.send('DELETE', '/api/account', { password: 'correct horse battery' }))).toEqual([409, 'last_admin']);
    // With a second admin, it is still not done to oneself.
    await admin.send('POST', userPath(bob.userId(), 'role'), { role: 'admin' });
    expect(code(await admin.send('POST', userPath(me, 'role'), { role: 'user' }))).toEqual([409, 'self']);
    expect(code(await admin.send('POST', userPath(me, 'ban'), {}))).toEqual([409, 'self']);
    expect(code(await admin.send('DELETE', userPath(me)))).toEqual([409, 'self']);
    expect(server.ctx.db.userById(me)).toMatchObject({ role: 'admin', status: 'active' });

    // Another admin may: bob demotes admin, then is the last one himself.
    expect((await bob.send('POST', userPath(me, 'role'), { role: 'user' })).status).toBe(200);
    expect(code(await admin.get('/api/admin/users'))).toEqual([403, 'forbidden']);
    expect(code(await bob.send('POST', userPath(bob.userId(), 'role'), { role: 'user' }))).toEqual([409, 'last_admin']);

    // A banned admin does not count as one.
    await bob.send('POST', userPath(me, 'role'), { role: 'admin' });
    expect((await bob.send('POST', userPath(me, 'ban'), {})).status).toBe(200);
    expect(code(await bob.send('DELETE', userPath(bob.userId())))).toEqual([409, 'last_admin']);
    expect((await bob.send('DELETE', userPath(me))).status).toBe(204);
    expect(code(await bob.send('POST', userPath(bob.userId(), 'ban'), {}))).toEqual([409, 'last_admin']);
    expect(countOf(server, "SELECT COUNT(*) AS n FROM users WHERE role = 'admin' AND status = 'active'")).toBe(1);
  });
});

describe('the audit log', () => {
  it('lists the newest entries first, at most a page', async () => {
    const { server, admin, bob } = await setup();
    for (let i = 0; i < AUDIT_PAGE + 5; i++) server.ctx.db.prepare("INSERT INTO audit_log (at, actor, action, target, detail) VALUES (?, 'x', 'test.fill', '', '')").run(i);
    await admin.send('POST', userPath(bob.userId(), 'quota'), { quotaBytes: 10 });
    const reply = await admin.get('/api/admin/audit');
    expect(reply.status).toBe(200);
    const entries = reply.body.entries as Record<string, unknown>[];
    expect(entries).toHaveLength(AUDIT_PAGE);
    expect(entries[0]).toEqual({ at: expect.any(Number), actor: 'admin', action: 'user.quota', target: 'bob', detail: '10' });
    expect(entries[1]).toMatchObject({ action: 'test.fill', at: AUDIT_PAGE + 4 });
  });
});
