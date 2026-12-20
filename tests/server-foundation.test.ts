/** Schema v2, key pairs, admins, approval, profiles, access resolution and access tokens (server foundation). */
import { randomBytes } from 'node:crypto';
import { mkdir, readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  assetKey,
  assetMetas,
  boardShared,
  createLink,
  ensureBoardKey,
  openBoard,
  putMember,
  readBoardData,
  recheckAccess,
  resealAssets,
  userKeys,
} from '../server/access.ts';
import {
  derivePasswordKeys,
  generateKeyPair,
  linkKey,
  openSealed,
  publicKeyOf,
  seal,
  sealTo,
  sessionKey,
  sha256,
  tokenKey,
  unseal,
} from '../server/crypto.ts';
import { DB_FILE, SCHEMA_VERSION } from '../server/db.ts';
import { imageSize } from '../server/profile.ts';
import { tokenRouteAllowed } from '../server/sessions.ts';
import {
  accessOf,
  addMember,
  addOrgMember,
  Client,
  code,
  createOrg,
  FAST,
  fakeLive,
  linkClient,
  makeTempDir,
  moveToOrg,
  PASSWORD,
  signedIn,
  slowRequest,
  start,
  tokenClient,
} from './serverhelpers.ts';

const sqlite = process.getBuiltinModule('node:sqlite');

/** The schema QuickWB v1 wrote, verbatim. */
const V1_SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  username TEXT NOT NULL UNIQUE,
  salt BLOB NOT NULL,
  scrypt_n INTEGER NOT NULL,
  scrypt_r INTEGER NOT NULL,
  scrypt_p INTEGER NOT NULL,
  verifier BLOB NOT NULL,
  wrapped_dek BLOB NOT NULL,
  created_at INTEGER NOT NULL,
  settings BLOB
) STRICT;
CREATE TABLE IF NOT EXISTS sessions (
  token_hash BLOB PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  wrapped_dek BLOB NOT NULL,
  expires_at INTEGER NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS sessions_user ON sessions(user_id);
CREATE TABLE IF NOT EXISTS boards (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  version INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  data_size INTEGER NOT NULL,
  name BLOB NOT NULL,
  data BLOB
) STRICT;
CREATE INDEX IF NOT EXISTS boards_user ON boards(user_id);
CREATE TABLE IF NOT EXISTS assets (
  board_id TEXT NOT NULL REFERENCES boards(id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  size INTEGER NOT NULL,
  meta BLOB NOT NULL,
  bytes BLOB NOT NULL,
  PRIMARY KEY (board_id, id)
) STRICT;
`;

interface V1User {
  readonly id: string;
  readonly name: string;
  readonly dek: Buffer;
  /** Cookie value of a live v1 session. */
  readonly cookie: string;
}

/** Writes a v1 database the way v1 did: legacy additional data, DEK-sealed everything. */
async function writeV1(dataDir: string, files = 1): Promise<{ users: V1User[]; boardId: string; data: unknown; asset: Buffer; assets: Buffer[] }> {
  await mkdir(dataDir, { recursive: true, mode: 0o700 });
  const db = new sqlite.DatabaseSync(join(dataDir, DB_FILE));
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA foreign_keys = ON');
  db.exec(V1_SCHEMA);
  db.exec('PRAGMA user_version = 1');
  const users: V1User[] = [];
  for (const [i, name] of ['oldest', 'second'].entries()) {
    const id = `u${i}`;
    const dek = randomBytes(32);
    const salt = randomBytes(16);
    const keys = await derivePasswordKeys(PASSWORD, salt, FAST);
    db.prepare(
      'INSERT INTO users (id, username, salt, scrypt_n, scrypt_r, scrypt_p, verifier, wrapped_dek, created_at, settings) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(
      id,
      name,
      salt,
      FAST.N,
      FAST.r,
      FAST.p,
      keys.verifier,
      seal(keys.kek, dek, ['dek', id]),
      1000 + i,
      seal(dek, Buffer.from(JSON.stringify({ apiKey: `sk-${name}`, model: 'm' })), ['settings', id]),
    );
    const token = randomBytes(32);
    db.prepare('INSERT INTO sessions (token_hash, user_id, wrapped_dek, expires_at) VALUES (?, ?, ?, ?)').run(
      sha256(token),
      id,
      seal(sessionKey(token), dek, ['session', id]),
      Date.now() + 1e9,
    );
    users.push({ id, name, dek, cookie: `qwb_session=${token.toString('base64url')}` });
  }
  const owner = users[0]!;
  const boardId = 'b1';
  const data = { document: { elements: [{ id: 'e1', type: 'text', text: 'old text' }] }, prefs: {}, theme: 'light' };
  const json = Buffer.from(JSON.stringify(data));
  db.prepare('INSERT INTO boards (id, user_id, version, updated_at, data_size, name, data) VALUES (?, ?, 3, 5000, ?, ?, ?)').run(
    boardId,
    owner.id,
    json.length,
    seal(owner.dek, Buffer.from('Old board'), ['board-name', owner.id, boardId]),
    seal(owner.dek, json, ['board-data', owner.id, boardId]),
  );
  const assets: Buffer[] = [];
  for (let n = 1; n <= files; n++) {
    const asset = randomBytes(5000);
    const id = `a${n}`;
    const meta = Buffer.from(JSON.stringify({ name: n === 1 ? 'photo.png' : `file${n}.png`, mime: 'image/png' }));
    db.prepare('INSERT INTO assets (board_id, id, size, meta, bytes) VALUES (?, ?, ?, ?, ?)').run(
      boardId,
      id,
      asset.length,
      seal(owner.dek, meta, ['asset-meta', owner.id, boardId, id]),
      seal(owner.dek, asset, ['asset', owner.id, boardId, id]),
    );
    assets.push(asset);
  }
  db.close();
  return { users, boardId, data, asset: assets[0]!, assets };
}

function columns(dataDir: string, table: string): string[] {
  const db = new sqlite.DatabaseSync(join(dataDir, DB_FILE));
  try {
    return (db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((c) => c.name);
  } finally {
    db.close();
  }
}

async function diskBytes(dir: string): Promise<Buffer> {
  const files = await readdir(dir);
  return Buffer.concat(await Promise.all(files.map((file) => readFile(join(dir, file)))));
}

/** The first bytes of a PNG of that size: signature and IHDR. */
function png(width: number, height: number): Buffer {
  const ihdr = Buffer.alloc(25);
  ihdr.writeUInt32BE(13, 0);
  ihdr.write('IHDR', 4, 'latin1');
  ihdr.writeUInt32BE(width, 8);
  ihdr.writeUInt32BE(height, 12);
  ihdr.set([8, 6, 0, 0, 0], 16);
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), ihdr, Buffer.from('rest of a png')]);
}

/** SOI, an APP0 segment, then a SOF (`sof` = its marker) of that size. */
function jpeg(width: number, height: number, sof = 0xc0): Buffer {
  const app0 = Buffer.concat([Buffer.from([0xff, 0xe0, 0x00, 0x10]), Buffer.from('JFIF\0'), Buffer.alloc(9)]);
  const frame = Buffer.from([0xff, sof, 0x00, 0x11, 0x08, height >> 8, height & 255, width >> 8, width & 255, 0x03, ...Array(9).fill(0)]);
  return Buffer.concat([Buffer.from([0xff, 0xd8]), app0, Buffer.from([0xff, 0xff]), frame, Buffer.from([0xff, 0xda, 0, 2])]);
}

/** A WebP of that size in one of its three formats. */
function webp(width: number, height: number, kind: 'VP8 ' | 'VP8L' | 'VP8X' = 'VP8 '): Buffer {
  const body = Buffer.alloc(20);
  if (kind === 'VP8 ') {
    body.set([0x30, 0x01, 0x00, 0x9d, 0x01, 0x2a], 0);
    body.writeUInt16LE(width, 6);
    body.writeUInt16LE(height, 8);
  } else if (kind === 'VP8L') {
    body[0] = 0x2f;
    body.writeUInt32LE(((width - 1) & 0x3fff) | (((height - 1) & 0x3fff) << 14), 1);
  } else {
    body.writeUIntLE(width - 1, 4, 3);
    body.writeUIntLE(height - 1, 7, 3);
  }
  const chunk = Buffer.concat([Buffer.from(kind, 'latin1'), Buffer.from([body.length, 0, 0, 0]), body]);
  return Buffer.concat([Buffer.from('RIFF'), Buffer.from([chunk.length + 4, 0, 0, 0]), Buffer.from('WEBP'), chunk]);
}

const PNG = png(64, 48);
const JPEG = jpeg(100, 80);
const WEBP = webp(32, 32);

describe('schema v2', () => {
  it('migrates a v1 database without losing anything, and upgrades a legacy board to a board key', async () => {
    const dir = await makeTempDir();
    const dataDir = join(dir, 'data');
    const v1 = await writeV1(dataDir);
    const server = await start({ dataDir });
    const [oldest, second] = v1.users as [V1User, V1User];

    // Large blobs stay last; new columns are there; the version is 2.
    expect(columns(dataDir, 'users').at(-1)).toBe('avatar');
    expect(columns(dataDir, 'users')).toContain('public_key');
    expect(columns(dataDir, 'boards').at(-1)).toBe('data');
    expect(columns(dataDir, 'boards')).toContain('wrapped_key');
    expect(columns(dataDir, 'assets').slice(-3)).toEqual(['key_gen', 'meta', 'bytes']);
    expect(columns(dataDir, 'boards')).toEqual(expect.arrayContaining(['live_epoch', 'live_seq']));
    expect(columns(dataDir, 'board_members')).toContain('via_link');
    expect(columns(dataDir, 'ai_usage')).toContain('pending');
    const db = new sqlite.DatabaseSync(join(dataDir, DB_FILE));
    expect((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version).toBe(SCHEMA_VERSION);
    expect((db.prepare('PRAGMA foreign_key_list(assets)').all() as { table: string }[]).map((f) => f.table)).toEqual(['boards']);
    // v1 files are marked legacy; every board has a live epoch; the admin bootstrap is recorded.
    expect(db.prepare('SELECT key_gen FROM assets').all()).toEqual([{ key_gen: 0 }]);
    expect((db.prepare('SELECT live_epoch, live_seq FROM boards').get() as { live_epoch: string }).live_epoch).toMatch(/^[0-9a-f]{32}$/);
    expect(db.prepare("SELECT key FROM server_settings WHERE key = 'bootstrap.done'").all()).toHaveLength(1);
    expect(db.prepare('SELECT actor, action, target FROM audit_log').all()).toEqual([{ actor: 'server', action: 'admin.oldest', target: 'oldest' }]);
    db.close();

    // The v1 session still works, and with no admin the oldest account became one.
    const owner = new Client(server);
    owner.cookie = oldest.cookie;
    const session = (await owner.get('/api/session')).body;
    expect(session.user).toEqual({ id: oldest.id, username: 'oldest', displayName: '', avatar: 0, role: 'admin' });
    const other = new Client(server);
    expect((await other.login('second')).body.user.role).toBe('user');
    expect(second.id).toBe(other.userId());

    // Its first authenticated request made the key pair.
    const row = server.ctx.db.userById(oldest.id)!;
    expect(row.public_key).toHaveLength(32);
    const keys = userKeys(server.ctx, owner.principal());
    expect(publicKeyOf(keys.privateKey).equals(Buffer.from(row.public_key!))).toBe(true);

    // Everything reads as before: settings, the board, its data and file.
    expect((await owner.get('/api/settings')).body.settings).toEqual({ apiKey: 'sk-oldest', model: 'm' });
    const listed = (await owner.get('/api/boards')).body.boards;
    expect(listed).toHaveLength(1);
    expect(listed[0]).toMatchObject({ id: v1.boardId, name: 'Old board', version: 3, updatedAt: 5000, shared: false });
    const board = (await owner.get(`/api/boards/${v1.boardId}`)).body;
    expect(board.data).toEqual(v1.data);
    expect(board.assets).toEqual([{ id: 'a1', name: 'photo.png', mime: 'image/png', size: 5000 }]);
    expect((await owner.get(`/api/boards/${v1.boardId}/assets/a1`)).bytes.equals(v1.asset)).toBe(true);
    expect(server.ctx.db.board(v1.boardId)!.wrapped_key).toBeNull();
    const usage = server.ctx.db.usage(oldest.id);

    // Sharing it gives it a board key: name, data and file re-sealed, still readable by everyone with access.
    const guest = linkClient(owner, v1.boardId, 'viewer').client;
    const upgraded = server.ctx.db.board(v1.boardId)!;
    expect(upgraded.wrapped_key).not.toBeNull();
    expect(() => unseal(oldest.dek, upgraded.name, ['board-name', oldest.id, v1.boardId])).toThrow();
    expect(server.ctx.db.usage(oldest.id)).toBe(usage);
    for (const who of [owner, guest]) {
      const record = (await who.get(`/api/boards/${v1.boardId}`)).body;
      expect(record.meta).toMatchObject({ name: 'Old board', version: 3, shared: true });
      expect(record.data).toEqual(v1.data);
      expect(record.assets).toEqual(board.assets);
      expect((await who.get(`/api/boards/${v1.boardId}/assets/a1`)).bytes.equals(v1.asset)).toBe(true);
    }
    // Upgrading again changes nothing.
    ensureBoardKey(server.ctx, owner.principal(), v1.boardId);
    expect(Buffer.from(server.ctx.db.board(v1.boardId)!.wrapped_key!).equals(Buffer.from(upgraded.wrapped_key!))).toBe(true);

    expect(server.ctx.db.prepare('SELECT key_gen FROM assets').all()).toEqual([{ key_gen: 1 }]);

    // A restart opens the v2 database as it is, and picks no admin by age again.
    server.ctx.db.setRole(oldest.id, 'user');
    server.restart();
    expect((await owner.get(`/api/boards/${v1.boardId}`)).body.meta.name).toBe('Old board');
    expect((await owner.get('/api/session')).body.user.role).toBe('user');
    expect(server.ctx.db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'admin.oldest'").get()).toEqual({ n: 1 });
    // Only the start-up warning that the server now has no admin (settings.ts bootstrapAdmins).
    expect(server.logs).toEqual([expect.stringContaining('no active admin')]);
  });

  it('refuses a database from a newer version', async () => {
    const dir = await makeTempDir();
    await mkdir(join(dir, 'data'), { recursive: true });
    const db = new sqlite.DatabaseSync(join(dir, 'data', DB_FILE));
    db.exec(`PRAGMA user_version = ${SCHEMA_VERSION + 1}`);
    db.close();
    await expect(start({ dataDir: join(dir, 'data') })).rejects.toThrow(/newer version/);
  });
});

describe('admins and signup', () => {
  it('makes the first account an admin, and listed accounts only when they exist at start-up', async () => {
    const server = await start();
    const alice = await signedIn(server, 'alice');
    expect((await alice.get('/api/session')).body.user.role).toBe('admin');
    const bob = await signedIn(server, 'bob');
    const erin = await signedIn(server, 'erin');
    const erinId = erin.userId();
    server.ctx.db.setStatus(erinId, 'banned', 'spam');
    expect((await bob.get('/api/session')).body.user.role).toBe('user');

    // Listed: bob exists and is active, so the next start makes him an admin. Carol registers
    // only afterwards and stays an ordinary user until a later start; banned erin is neither promoted nor let back in.
    server.restart({ admins: ['bob', 'carol', 'erin'] });
    expect((await bob.get('/api/session')).body.user.role).toBe('admin');
    const carol = await signedIn(server, 'carol');
    expect((await carol.get('/api/session')).body.user.role).toBe('user');
    expect(server.ctx.db.userById(erinId)).toMatchObject({ role: 'user', status: 'banned' });
    server.restart({ admins: ['bob', 'carol', 'erin'] });
    expect((await carol.get('/api/session')).body.user.role).toBe('admin');

    // A start with users but no active admin does not pick one.
    for (const who of [alice, bob, carol]) server.ctx.db.setRole(who.userId(), 'user');
    server.restart({ admins: [] });
    expect(server.ctx.db.prepare("SELECT COUNT(*) AS n FROM users WHERE role = 'admin'").get()).toEqual({ n: 0 });

    const actions = server.ctx.db.prepare('SELECT action, target FROM audit_log ORDER BY id').all();
    expect(actions).toEqual([
      { action: 'admin.first', target: 'alice' },
      { action: 'admin.listed', target: 'bob' },
      { action: 'admin.listed', target: 'carol' },
    ]);
  });

  it('decides the first account inside the insert, and not at all while QUICKWB_ADMINS is set', async () => {
    const server = await start();
    const names = ['one', 'two', 'three', 'four'];
    const replies = await Promise.all(names.map((name) => new Client(server).register(name)));
    expect(replies.map((reply) => reply.status)).toEqual([201, 201, 201, 201]);
    expect(replies.filter((reply) => reply.body.user.role === 'admin')).toHaveLength(1);

    const listed = await start({ admins: ['root'] });
    expect((await (await signedIn(listed, 'first')).get('/api/session')).body.user.role).toBe('user');
    // Not even the listed name gets it by registering: only a later start promotes it.
    expect((await (await signedIn(listed, 'root')).get('/api/session')).body.user.role).toBe('user');
    expect(listed.ctx.db.prepare('SELECT COUNT(*) AS n FROM audit_log').get()).toEqual({ n: 0 });
  });

  it('with QUICKWB_ADMINS and approval sign-up, activates a listed pending account at the next start while there is no admin', async () => {
    const server = await start({ admins: ['alice', 'bob'], signup: 'approval' });
    const alice = new Client(server);
    expect((await alice.register('alice')).status).toBe(202);
    server.restart({ admins: ['alice', 'bob'], signup: 'approval' });
    expect(server.ctx.db.userByName('alice')).toMatchObject({ role: 'admin', status: 'active' });
    expect((await alice.login('alice')).body.user).toMatchObject({ username: 'alice', role: 'admin' });
    // Once there is an admin, a listed name that waits is theirs to decide on.
    const bob = new Client(server);
    expect((await bob.register('bob')).status).toBe(202);
    server.restart({ admins: ['alice', 'bob'], signup: 'approval' });
    expect(server.ctx.db.userByName('bob')).toMatchObject({ role: 'user', status: 'pending' });
    // Banned listed accounts are never let back in.
    const aliceId = server.ctx.db.userByName('alice')!.id;
    server.ctx.db.setRole(aliceId, 'user');
    server.ctx.db.setStatus(aliceId, 'banned', 'spam');
    server.restart({ admins: ['alice', 'bob'], signup: 'approval' });
    expect(server.ctx.db.userByName('alice')).toMatchObject({ role: 'user', status: 'banned' });
    expect(server.ctx.db.userByName('bob')).toMatchObject({ role: 'admin', status: 'active' });
    expect(server.ctx.db.prepare("SELECT action, target FROM audit_log WHERE action LIKE 'admin.%' ORDER BY id").all()).toEqual([
      { action: 'admin.listed', target: 'alice' },
      { action: 'admin.listed', target: 'bob' },
    ]);
  });

  it('warns at start-up about listed names that have no account yet, and about a server with no admin', async () => {
    const server = await start({ admins: ['root'] });
    const warnings = () => server.logs.filter((line) => line.includes('QUICKWB_ADMINS') || line.includes('no active admin'));
    expect(warnings()).toEqual([expect.stringContaining('"root"')]);
    expect(warnings()[0]).toContain('whoever registers');
    server.logs.length = 0;
    server.restart({ admins: ['root'], allowSignup: false });
    expect(warnings()).toEqual([]); // nobody can register it
    server.restart({ admins: ['root'] });
    await signedIn(server, 'first'); // not an admin: the first-account rule is off while QUICKWB_ADMINS is set
    server.logs.length = 0;
    server.restart({ admins: [] });
    expect(warnings()).toEqual([expect.stringContaining('no active admin')]);
    server.logs.length = 0;
    server.restart({ admins: ['first'] });
    expect(warnings()).toEqual([]);
  });

  it('keeps new accounts waiting for approval, and tells them only with the right password', async () => {
    const server = await start({ signup: 'approval' });
    const admin = await signedIn(server, 'admin'); // the first account does not wait
    expect((await admin.get('/api/session')).body).toMatchObject({ signup: 'approval', signupAllowed: true });
    const bob = new Client(server);
    const registered = await bob.register('bob');
    expect(registered.status).toBe(202);
    expect(registered.body).toEqual({ pending: true });
    expect(registered.headers.get('set-cookie')).toBeNull();
    expect(code(await bob.login('bob', 'wrong password'))).toEqual([401, 'bad_credentials']);
    expect(code(await bob.login('bob'))).toEqual([403, 'pending_approval']);
    expect(bob.cookie).toBe('');
    server.ctx.db.setStatus(server.ctx.db.userByName('bob')!.id, 'active');
    expect((await bob.login('bob')).body.user).toMatchObject({ username: 'bob', role: 'user' });
  });

  it('turns banned users away and ends what they had', async () => {
    const server = await start();
    await signedIn(server, 'admin');
    const bob = await signedIn(server, 'bob');
    const token = tokenClient(bob).client;
    expect((await token.get('/api/boards')).status).toBe(200);
    const id = bob.userId();
    server.ctx.db.setStatus(id, 'banned', 'spam');
    expect(code(await bob.get('/api/boards'))).toEqual([401, 'unauthenticated']);
    expect(code(await token.get('/api/boards'))).toEqual([401, 'unauthenticated']);
    expect(server.ctx.db.prepare('SELECT COUNT(*) AS n FROM sessions WHERE user_id = ?').get(id)).toEqual({ n: 0 });
    expect(server.ctx.db.prepare('SELECT COUNT(*) AS n FROM api_tokens WHERE user_id = ?').get(id)).toEqual({ n: 0 });
    expect(code(await bob.login('bob', 'wrong password'))).toEqual([401, 'bad_credentials']);
    const banned = await bob.login('bob');
    expect(code(banned)).toEqual([403, 'banned']);
    expect(banned.body.error.message).toContain('spam');
  });

  it('stores server settings over the environment defaults', async () => {
    const server = await start({ allowSignup: false });
    expect((await new Client(server).get('/api/session')).body).toMatchObject({ signup: 'closed', signupAllowed: false });
    server.ctx.settings.update({ signup: 'open', maxUsers: 1 });
    server.restart();
    expect((await new Client(server).get('/api/session')).body).toMatchObject({ signup: 'open', signupAllowed: true });
    await signedIn(server);
    expect(code(await new Client(server).register('bob'))).toEqual([403, 'signup_disabled']);
    expect(() => server.ctx.settings.update({ signup: 'maybe' as never })).toThrow();
  });
});

describe('profiles', () => {
  it('shows and changes the profile', async () => {
    const server = await start({ now: () => 7000, quotaBytes: 10_000 });
    const alice = await signedIn(server);
    const id = await alice.board();
    await alice.save(id, 0, { n: 'x'.repeat(100) });
    const profile = (await alice.get('/api/profile')).body;
    expect(profile).toMatchObject({ createdAt: 7000, quotaBytes: 10_000, boards: 1 });
    expect(profile.storageBytes).toBeGreaterThan(100);
    expect(profile.user).toEqual({ id: alice.userId(), username: 'alice', displayName: '', avatar: 0, role: 'admin' });

    expect((await alice.send('PATCH', '/api/profile', { displayName: '  Alice   Liddell ' })).body.displayName).toBe('Alice Liddell');
    expect((await alice.get('/api/session')).body.user.displayName).toBe('Alice Liddell');
    expect(code(await alice.send('PATCH', '/api/profile', { displayName: 'x'.repeat(61) }))).toEqual([400, 'invalid']);
    expect(code(await alice.send('PATCH', '/api/profile', { displayName: 'a\u0007b' }))).toEqual([400, 'invalid']);
    expect(code(await alice.send('PATCH', '/api/profile', { displayName: 3 }))).toEqual([400, 'invalid']);
    expect((await alice.send('PATCH', '/api/profile', { displayName: '' })).body.displayName).toBe('');
  });

  it('takes only real PNG, JPEG and WebP pictures and serves them safely', async () => {
    const server = await start();
    const alice = await signedIn(server);
    const put = (bytes: Uint8Array, type: string) => alice.send('PUT', '/api/profile/avatar', bytes, { 'content-type': type });
    expect(code(await put(PNG, 'image/gif'))).toEqual([400, 'invalid']);
    expect(code(await put(JPEG, 'image/png'))).toEqual([400, 'invalid']);
    expect(code(await put(Buffer.from('<svg onload=alert(1)>'), 'image/png'))).toEqual([400, 'invalid']);
    expect(code(await put(Buffer.concat([PNG, Buffer.alloc(256 * 1024)]), 'image/png'))).toEqual([413, 'too_large']);
    // Small files that would unpack into huge pictures, and headers that say no size.
    expect(code(await put(png(1025, 10), 'image/png'))).toEqual([400, 'invalid']);
    expect(code(await put(jpeg(10, 30_000), 'image/jpeg'))).toEqual([400, 'invalid']);
    expect(code(await put(webp(2000, 2000, 'VP8X'), 'image/webp'))).toEqual([400, 'invalid']);
    expect(code(await put(png(0, 10), 'image/png'))).toEqual([400, 'invalid']);
    expect(code(await put(Buffer.from([0xff, 0xd8, 0xff, 0xda, 0, 2]), 'image/jpeg'))).toEqual([400, 'invalid']);
    expect((await put(JPEG, 'image/jpeg')).body.avatar).toBe(1);
    expect((await put(WEBP, 'image/webp')).body.avatar).toBe(2);
    const user = (await put(PNG, 'image/png; charset=binary')).body;
    expect(user.avatar).toBe(3);

    const anyone = new Client(server);
    const image = await anyone.get(`/api/users/${user.id}/avatar?v=3`);
    expect(image.status).toBe(200);
    expect(image.bytes.equals(PNG)).toBe(true);
    expect(image.headers.get('content-type')).toBe('image/png');
    expect(image.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');
    expect(image.headers.get('x-content-type-options')).toBe('nosniff');
    expect(image.headers.get('content-security-policy')).toContain('sandbox');
    expect((await anyone.get(`/api/users/${user.id}/avatar?v=2`)).headers.get('cache-control')).toBe('no-cache');

    expect((await alice.send('DELETE', '/api/profile/avatar')).body.avatar).toBe(0);
    expect((await anyone.get(`/api/users/${user.id}/avatar?v=3`)).status).toBe(404);
    // A new picture never reuses a version an old one was cached under.
    expect((await put(PNG, 'image/png')).body.avatar).toBe(4);
    expect((await anyone.get('/api/users/nobody/avatar')).status).toBe(404);
  });

  it('reads picture sizes from PNG, JPEG and WebP headers', () => {
    expect(imageSize(png(64, 48), 'image/png')).toEqual({ width: 64, height: 48 });
    expect(imageSize(jpeg(100, 80), 'image/jpeg')).toEqual({ width: 100, height: 80 });
    expect(imageSize(jpeg(1024, 7, 0xc2), 'image/jpeg')).toEqual({ width: 1024, height: 7 });
    // A DHT segment (0xc4) is not a frame header, even though it sits among the SOF markers.
    expect(imageSize(jpeg(5, 5, 0xc4), 'image/jpeg')).toBeNull();
    expect(imageSize(webp(320, 200), 'image/webp')).toEqual({ width: 320, height: 200 });
    expect(imageSize(webp(1000, 3, 'VP8L'), 'image/webp')).toEqual({ width: 1000, height: 3 });
    expect(imageSize(webp(16_000, 9_000, 'VP8X'), 'image/webp')).toEqual({ width: 16_000, height: 9_000 });
    expect(imageSize(png(64, 48).subarray(0, 20), 'image/png')).toBeNull();
    expect(imageSize(webp(1, 1).subarray(0, 24), 'image/webp')).toBeNull();
    expect(imageSize(png(64, 48), 'image/jpeg')).toBeNull();
  });

  it('looks people up by name, signed in only and rate limited', async () => {
    const server = await start({ signup: 'approval' });
    const alice = await signedIn(server);
    await new Client(server).register('pending1');
    const bob = await approvedClient(server);
    const lookup = (who: Client, name: string) => who.get(`/api/users/lookup?name=${encodeURIComponent(name)}`);
    expect((await lookup(alice, 'BOB')).body).toEqual({ id: bob.userId(), username: 'bob', displayName: '', avatar: 0 });
    expect(code(await lookup(alice, 'nobody'))).toEqual([404, 'user_not_found']);
    expect(code(await lookup(alice, 'pending1'))).toEqual([404, 'user_not_found']);
    expect(code(await lookup(alice, '../x'))).toEqual([404, 'user_not_found']);
    expect(code(await lookup(new Client(server), 'bob'))).toEqual([401, 'unauthenticated']);
    let limited = 0;
    for (let i = 0; i < 40; i++) if ((await lookup(alice, 'bob')).status === 429) limited++;
    expect(limited).toBeGreaterThan(0);
  });
});

/** Approval mode makes the second account wait: activate it directly. */
async function approvedClient(server: Awaited<ReturnType<typeof start>>, name = 'bob'): Promise<Client> {
  const client = new Client(server);
  await client.register(name);
  server.ctx.db.setStatus(server.ctx.db.userByName(name)!.id, 'active');
  expect((await client.login(name)).status).toBe(200);
  return client;
}

describe('sealed to a public key', () => {
  it('opens with the right private key and additional data only', () => {
    const alice = generateKeyPair();
    const bob = generateKeyPair();
    expect(alice.publicKey).toHaveLength(32);
    expect(alice.privateKey).toHaveLength(32);
    expect(publicKeyOf(alice.privateKey).equals(alice.publicKey)).toBe(true);
    const secret = randomBytes(32);
    const sealed = sealTo(alice.publicKey, secret, ['board-member', 'b', 'u']);
    expect(openSealed(alice.privateKey, sealed, ['board-member', 'b', 'u']).equals(secret)).toBe(true);
    // Two seals of the same value differ (fresh ephemeral key).
    expect(sealTo(alice.publicKey, secret, ['x']).equals(sealTo(alice.publicKey, secret, ['x']))).toBe(false);

    expect(() => openSealed(bob.privateKey, sealed, ['board-member', 'b', 'u'])).toThrow();
    expect(() => openSealed(alice.privateKey, sealed, ['board-member', 'b', 'other'])).toThrow();
    for (const at of [0, 31, 32, 40, sealed.length - 1]) {
      const tampered = Buffer.from(sealed);
      tampered[at]! ^= 1;
      expect(() => openSealed(alice.privateKey, tampered, ['board-member', 'b', 'u']), `byte ${at}`).toThrow();
    }
    expect(() => openSealed(alice.privateKey, sealed.subarray(0, 40), ['board-member', 'b', 'u'])).toThrow();
    // A low-order point as the "ephemeral" key is refused, not turned into an all-zero key.
    const zero = Buffer.concat([Buffer.alloc(32), sealed.subarray(32)]);
    expect(() => openSealed(alice.privateKey, zero, ['board-member', 'b', 'u'])).toThrow();
    expect(() => sealTo(Buffer.alloc(31), secret, [])).toThrow();
  });

  it('derives separate keys for links, tokens and sessions', () => {
    const token = randomBytes(32);
    const keys = [linkKey(token), tokenKey(token), sessionKey(token)];
    expect(new Set(keys.map((k) => k.toString('hex'))).size).toBe(3);
    expect(linkKey(token).equals(linkKey(Buffer.from(token)))).toBe(true);
  });

  it('gives every new account a key pair, its private half sealed', async () => {
    const server = await start();
    const alice = await signedIn(server);
    const row = server.ctx.db.userById(alice.userId())!;
    expect(row.public_key).toHaveLength(32);
    const { privateKey } = userKeys(server.ctx, alice.principal());
    expect(Buffer.from(row.private_key!).includes(privateKey)).toBe(false);
    expect(publicKeyOf(privateKey).equals(Buffer.from(row.public_key!))).toBe(true);
  });
});

describe('who may open a board', () => {
  it('lets members in by their role', async () => {
    const server = await start();
    const alice = await signedIn(server, 'alice');
    const bob = await signedIn(server, 'bob');
    const carol = await signedIn(server, 'carol');
    const id = await alice.board('Shared');
    await alice.upload(id, 'f', Buffer.from('file'));
    expect((await alice.save(id, 0, { n: 1 }, ['f'])).body).toEqual({ version: 1, updatedAt: expect.any(Number), missingAssets: [] });
    addMember(alice, id, bob, 'viewer');
    addMember(alice, id, carol, 'editor');

    const forBob = (await bob.get(`/api/boards/${id}`)).body;
    expect(forBob.meta).toMatchObject({ name: 'Shared', shared: true, access: { role: 'viewer', manage: false, via: 'member' } });
    expect(forBob.meta.owner.username).toBe('alice');
    expect(forBob.data).toEqual({ n: 1 });
    // No room is open: the stored data, and the stored point of its live history.
    expect(forBob.live).toEqual({ epoch: server.ctx.db.board(id)!.live_epoch, seq: 0 });
    expect((await bob.get(`/api/boards/${id}/assets/f`)).bytes.toString()).toBe('file');
    expect((await bob.get('/api/boards')).body.boards.map((b: { id: string }) => b.id)).toEqual([id]);
    expect(code(await bob.save(id, 1))).toEqual([403, 'read_only']);
    expect(code(await bob.upload(id, 'g', Buffer.from('x')))).toEqual([403, 'read_only']);
    expect(code(await bob.send('PATCH', `/api/boards/${id}`, { name: 'mine' }))).toEqual([403, 'read_only']);

    // A shared board is never saved whole: it is edited live.
    expect(code(await carol.save(id, 1, { n: 2 }, ['f']))).toEqual([409, 'shared']);
    expect(code(await alice.save(id, 1, { n: 2 }, ['f']))).toEqual([409, 'shared']);
    expect(server.ctx.db.board(id)!.version).toBe(1);
    expect((await carol.upload(id, 'g', Buffer.from('from carol'))).status).toBe(204);
    expect(code(await carol.send('PATCH', `/api/boards/${id}`, { name: 'mine' }))).toEqual([403, 'forbidden']);
    expect(code(await carol.send('DELETE', `/api/boards/${id}`))).toEqual([403, 'forbidden']);
    // Files count against the owner.
    expect(server.ctx.db.usage(carol.userId())).toBe(0);
    expect(server.ctx.db.usage(alice.userId())).toBeGreaterThan(10);

    // Each person keeps their own view.
    expect((await bob.send('PUT', `/api/boards/${id}/view`, { camera: { x: 1 }, prefs: null, theme: 'dark' })).status).toBe(204);
    expect((await bob.get(`/api/boards/${id}`)).body.view).toEqual({ camera: { x: 1 }, prefs: null, theme: 'dark' });
    expect((await alice.get(`/api/boards/${id}`)).body.view).toBeNull();
  });

  it('lets a link in to its own board only, as a guest', async () => {
    const server = await start();
    const alice = await signedIn(server, 'alice');
    const id = await alice.board('Linked');
    const other = await alice.board('Other');
    const viewer = linkClient(alice, id, 'viewer').client;
    const editor = linkClient(alice, id, 'editor');

    expect((await viewer.get(`/api/boards/${id}`)).body.meta).toMatchObject({ name: 'Linked', access: { role: 'viewer', via: 'link' } });
    expect(code(await viewer.get(`/api/boards/${other}`))).toEqual([404, 'not_found']);
    expect(code(await viewer.upload(id, 'x', Buffer.from('x')))).toEqual([403, 'read_only']);
    expect(code(await viewer.get('/api/boards'))).toEqual([401, 'unauthenticated']);
    expect(code(await viewer.save(id, 0))).toEqual([401, 'unauthenticated']);
    expect(code(await viewer.send('PUT', `/api/boards/${id}/view`, {}))).toEqual([401, 'unauthenticated']);
    expect((await editor.client.upload(id, 'x', Buffer.from('guest file'))).status).toBe(204);
    expect((await editor.client.get(`/api/boards/${id}/assets/x`)).bytes.toString()).toBe('guest file');
    // A link that does not exist (any more) is gone, as GET /api/share says: 404, not "signed out".
    expect(code(await new Client(server, { link: 'A'.repeat(43) }).get(`/api/boards/${id}`))).toEqual([404, 'not_found']);

    // A signed-in user who cannot open the board still gets in with the link; one who can keeps their own access.
    const bob = await signedIn(server, 'bob');
    const bobWithLink = new Client(server, { link: editor.token });
    bobWithLink.cookie = bob.cookie;
    expect((await bobWithLink.get(`/api/boards/${id}`)).body.meta.access.via).toBe('link');
    const aliceWithLink = new Client(server, { link: editor.token });
    aliceWithLink.cookie = alice.cookie;
    expect((await aliceWithLink.get(`/api/boards/${id}`)).body.meta.access.via).toBe('owner');

    // A deleted link opens nothing: the board is gone for its guests (404).
    server.ctx.db.prepare('DELETE FROM board_links WHERE id = ?').run(editor.linkId);
    expect(code(await editor.client.get(`/api/boards/${id}`))).toEqual([404, 'not_found']);
  });

  it('follows the organization rules', async () => {
    const server = await start();
    const alice = await signedIn(server, 'alice'); // org owner
    const bob = await signedIn(server, 'bob'); // org admin
    const carol = await signedIn(server, 'carol'); // member
    const dave = await signedIn(server, 'dave'); // invited only
    const erin = await signedIn(server, 'erin'); // outsider
    const org = createOrg(alice, 'Acme', { ai: { solve: false } });
    addOrgMember(alice, org, bob, 'admin');
    addOrgMember(alice, org, carol, 'member');
    addOrgMember(alice, org, dave, 'member', { status: 'invited' });
    const id = await carol.board('Carol board', org.id);
    expect(openBoard(server.ctx, carol.principal(), id)!.orgId).toBe(org.id);

    const meta = (who: Client) => who.get(`/api/boards/${id}`).then((reply) => reply.body.meta);
    expect(await meta(carol)).toMatchObject({ org: { id: org.id, name: 'Acme' }, shared: true, access: { via: 'owner' } });
    expect((await meta(alice)).access).toEqual({ role: 'editor', manage: true, via: 'org' });
    expect((await meta(bob)).access).toEqual({ role: 'editor', manage: true, via: 'org' });
    expect(accessOf(dave, id)).toBeNull();
    expect(accessOf(erin, id)).toBeNull();
    expect((await alice.get('/api/boards')).body.boards.map((b: { id: string }) => b.id)).toEqual([id]);
    expect((await bob.send('PATCH', `/api/boards/${id}`, { name: 'Renamed by admin' })).status).toBe(200);

    // A plain member's access: exception, own setting, then the policy.
    const frank = await signedIn(server, 'frank');
    addOrgMember(alice, org, frank, 'member');
    expect(accessOf(frank, id)).toMatchObject({ role: 'editor', manage: false, via: 'org' });
    server.ctx.db.prepare("UPDATE org_members SET access = 'view' WHERE user_id = ?").run(frank.userId());
    expect(accessOf(frank, id)!.role).toBe('viewer');
    server.ctx.db.prepare("INSERT INTO board_access (board_id, user_id, access) VALUES (?, ?, 'none')").run(id, frank.userId());
    expect(accessOf(frank, id)).toBeNull();
    expect(code(await frank.get(`/api/boards/${id}`))).toEqual([404, 'not_found']);
    server.ctx.db.prepare("UPDATE board_access SET access = 'edit' WHERE user_id = ?").run(frank.userId());
    expect(accessOf(frank, id)!.role).toBe('editor');
    server.ctx.db.prepare('DELETE FROM board_access').run();
    server.ctx.db.prepare("UPDATE org_members SET access = 'default' WHERE user_id = ?").run(frank.userId());
    server.ctx.db.prepare('UPDATE orgs SET policy = ? WHERE id = ?').run(JSON.stringify({ defaultAccess: 'none', ai: { solve: false } }), org.id);
    expect(accessOf(frank, id)).toBeNull();
    expect(accessOf(alice, id)!.manage).toBe(true);

    // AI tools: the policy, and a member's own switch over it.
    expect((await carol.get(`/api/boards/${id}`)).body.aiOff).toEqual(['solve']);
    server.ctx.db.prepare('UPDATE org_members SET ai = ? WHERE user_id = ?').run(JSON.stringify({ solve: true, figures: false }), carol.userId());
    expect((await carol.get(`/api/boards/${id}`)).body.aiOff).toEqual(['figures']);

    // No sharing outside: links and outside members stop working; org members keep theirs.
    const link = linkClient(carol, id, 'viewer').client;
    addMember(carol, id, erin, 'viewer');
    expect((await link.get(`/api/boards/${id}`)).status).toBe(200);
    expect(accessOf(erin, id)!.via).toBe('member');
    server.ctx.db.prepare('UPDATE orgs SET policy = ? WHERE id = ?').run(JSON.stringify({ outsideSharing: false }), org.id);
    expect(code(await link.get(`/api/boards/${id}`))).toEqual([404, 'not_found']);
    expect(accessOf(erin, id)).toBeNull();
    expect(accessOf(frank, id)!.role).toBe('editor');

    // Creating in an organization follows its policy.
    expect(code(await erin.send('POST', '/api/boards', { name: 'x', orgId: org.id }))).toEqual([404, 'not_found']);
    expect(code(await dave.send('POST', '/api/boards', { name: 'x', orgId: org.id }))).toEqual([404, 'not_found']);
    server.ctx.db.prepare('UPDATE orgs SET policy = ? WHERE id = ?').run(JSON.stringify({ membersCreateBoards: false }), org.id);
    expect(code(await frank.send('POST', '/api/boards', { name: 'x', orgId: org.id }))).toEqual([403, 'forbidden']);
    expect((await bob.send('POST', '/api/boards', { name: 'x', orgId: org.id })).status).toBe(201);
    expect(code(await bob.send('POST', '/api/boards', { name: 'x', orgId: 'a/b' }))).toEqual([400, 'invalid']);
  });

  it('moves a personal board into an organization, and hands an organization on when its owner goes', async () => {
    const server = await start();
    const alice = await signedIn(server, 'alice');
    const bob = await signedIn(server, 'bob');
    const carol = await signedIn(server, 'carol');
    const org = createOrg(alice, 'Acme');
    addOrgMember(alice, org, carol, 'member');
    addOrgMember(alice, org, bob, 'admin');
    const lonely = createOrg(alice, 'Lonely');
    const id = await bob.board('Bob board');
    moveToOrg(bob, id, org);
    const kept = await carol.board('Carol board');
    moveToOrg(carol, kept, lonely);
    expect(accessOf(alice, id)!.via).toBe('org');

    // Alice is the only admin of the server: she cannot go until there is another.
    expect(code(await alice.send('DELETE', '/api/account', { password: PASSWORD }))).toEqual([409, 'last_admin']);
    server.ctx.db.setRole(bob.userId(), 'admin');
    expect((await alice.send('DELETE', '/api/account', { password: PASSWORD })).status).toBe(204);
    const owners = server.ctx.db.prepare("SELECT org_id, user_id FROM org_members WHERE role = 'owner'").all();
    expect(owners).toEqual([{ org_id: org.id, user_id: bob.userId() }]);
    expect(server.ctx.db.prepare('SELECT id FROM orgs').all()).toEqual([{ id: org.id }]);
    // The board of the organization that went is a personal board again, still readable.
    expect((await carol.get(`/api/boards/${kept}`)).body.meta).toMatchObject({ name: 'Carol board', org: null, shared: false });
    expect(boardShared(server.ctx, server.ctx.db.board(kept)!)).toBe(false);
  });
});

describe('access tokens', () => {
  it('act as the user on the allowed routes, within their scope', async () => {
    const server = await start();
    const alice = await signedIn(server);
    const id = await alice.board('Mine');
    expect((await alice.save(id, 0, { n: 1 })).body.version).toBe(1);
    const write = tokenClient(alice, 'write');
    const read = tokenClient(alice, 'read');

    // A write token makes its user's boards live: they are no longer saved whole.
    expect((await write.client.get('/api/boards')).body.boards[0]).toMatchObject({ id, name: 'Mine', shared: true });
    const made = await write.client.send('POST', '/api/boards', { name: 'By token' }); // no CSRF header
    expect(made.status).toBe(201);
    expect(code(await write.client.save(id, 1, { n: 2 }))).toEqual([409, 'shared']);
    expect((await write.client.upload(id, 'f', Buffer.from('f'))).status).toBe(204);
    expect((await write.client.send('PATCH', `/api/boards/${made.body.id}`, { name: 'Renamed by token' })).status).toBe(200);
    for (const [method, path] of [
      ['GET', '/api/settings'],
      ['GET', '/api/profile'],
      ['POST', '/api/password'],
      ['DELETE', '/api/account'],
      ['DELETE', `/api/boards/${made.body.id}`],
      ['PUT', `/api/boards/${id}/view`],
      ['GET', '/api/users/lookup?name=alice'],
    ] as const) {
      const reply = await write.client.send(method, path, method === 'GET' ? undefined : {});
      expect(code(reply), `${method} ${path}`).toEqual([403, 'token_not_allowed']);
    }
    // The session info is about cookies, never about tokens.
    expect((await write.client.get('/api/session')).body.user).toBeNull();

    expect((await read.client.get(`/api/boards/${id}`)).body.data).toEqual({ n: 1 });
    expect((await read.client.get(`/api/boards/${id}/assets/f`)).bytes.toString()).toBe('f');
    expect(code(await read.client.save(id, 1))).toEqual([403, 'token_not_allowed']);
    expect(code(await read.client.send('POST', '/api/boards', { name: 'x' }))).toEqual([403, 'token_not_allowed']);
    expect(code(await read.client.send('PATCH', `/api/boards/${id}`, { name: 'x' }))).toEqual([403, 'token_not_allowed']);

    // last_used is written.
    const used = server.ctx.db.prepare('SELECT last_used FROM api_tokens WHERE id = ?').get(read.id) as { last_used: number };
    expect(used.last_used).toBeGreaterThan(0);

    // A wrong or malformed token is no one, and cookies do not ride along on a token request.
    const forged = new Client(server, { bearer: `qwb_${'A'.repeat(43)}` });
    forged.cookie = alice.cookie;
    expect(code(await forged.get('/api/boards'))).toEqual([401, 'unauthenticated']);
    expect(code(await forged.send('POST', '/api/boards', { name: 'x' }))).toEqual([401, 'unauthenticated']);
    expect(code(await new Client(server, { bearer: 'nonsense' }).get('/api/boards'))).toEqual([401, 'unauthenticated']);

    // /api/mcp is reachable without the cross-site header, and cookies alone are not believed there.
    const cookieOnly = new Client(server, { csrf: false });
    cookieOnly.cookie = alice.cookie;
    expect((await cookieOnly.send('POST', '/api/mcp', {})).status).not.toBe(403);
    expect((await write.client.send('POST', '/api/mcp', {})).status).not.toBe(403);
    // Elsewhere a cookie request still needs it.
    expect(code(await cookieOnly.send('POST', '/api/boards', { name: 'x' }))).toEqual([403, 'forbidden']);

    // A password change ends every token.
    expect((await alice.send('POST', '/api/password', { currentPassword: PASSWORD, newPassword: 'another password' })).status).toBe(204);
    expect(code(await write.client.get('/api/boards'))).toEqual([401, 'unauthenticated']);
  });

  it('knows which routes a token may use', () => {
    const allowed = (path: string, method: string, scope: 'read' | 'write' = 'write') =>
      tokenRouteAllowed({ segments: path.split('/'), method }, scope);
    // Exactly the table in protocol-mcp.ts.
    const write: [string, string][] = [
      ['boards', 'GET'],
      ['boards', 'POST'],
      ['boards/b', 'GET'],
      ['boards/b', 'PUT'],
      ['boards/b', 'PATCH'],
      ['boards/b/assets/a', 'GET'],
      ['boards/b/assets/a', 'PUT'],
      ['boards/b/live', 'GET'],
      ['boards/b/live/ops', 'POST'],
      ['boards/b/live/presence', 'POST'],
      ['latex', 'POST'],
      ['mcp', 'POST'],
    ];
    for (const [path, method] of write) expect(allowed(path, method), `${method} ${path}`).toBe(true);
    for (const [path, method] of [
      ['boards/b', 'DELETE'],
      ['boards/b/assets/a', 'DELETE'],
      ['boards/b/view', 'PUT'],
      ['boards/b/sharing', 'GET'],
      ['boards/b/members', 'POST'],
      ['boards/b/members/u', 'DELETE'],
      ['boards/b/links', 'POST'],
      ['boards/b/links/l', 'DELETE'],
      ['boards/b/org', 'PUT'],
      ['boards/b/access/u', 'PUT'],
      ['boards/b/live/other', 'POST'],
      ['boards/b/assets/a/x', 'GET'],
      ['boards/', 'GET'],
      ['share', 'GET'],
      ['share/join', 'POST'],
      ['orgs', 'GET'],
      ['orgs/o/keys', 'POST'],
      ['ai/pool', 'GET'],
      ['ai/v1/messages', 'POST'],
      ['profile', 'GET'],
      ['users/lookup', 'GET'],
      ['tokens', 'POST'],
      ['tokens/t', 'DELETE'],
      ['admin/users', 'GET'],
      ['settings', 'GET'],
      ['latex', 'GET'],
      ['mcp', 'GET'],
    ]) {
      expect(allowed(path!, method!), `${method} ${path}`).toBe(false);
    }
    // Read tokens: GET, and POST /api/mcp only.
    for (const [path, method] of write) {
      expect(allowed(path, method, 'read'), `read ${method} ${path}`).toBe(method === 'GET' || path === 'mcp');
    }
  });
});

describe('encryption at rest, v2', () => {
  it('writes none of the new sealed values to disk', async () => {
    const server = await start();
    const alice = await signedIn(server);
    const bob = await signedIn(server, 'bob');
    const secrets = {
      tokenName: 'PLAINTEXT-TOKEN-NAME-7a1c',
      orgName: 'PLAINTEXT-ORG-NAME-c0d3',
      view: 'PLAINTEXT-BOARD-VIEW-91aa',
      boardName: 'PLAINTEXT-ORG-BOARD-NAME-5e5e',
    };
    await alice.send('PATCH', '/api/profile', { displayName: 'Clear Display Name' });
    const id = await alice.board(secrets.boardName);
    const token = tokenClient(alice, 'write', secrets.tokenName);
    const link = linkClient(alice, id, 'viewer');
    addMember(alice, id, bob, 'viewer');
    const org = createOrg(alice, secrets.orgName);
    moveToOrg(alice, id, org);
    await alice.send('PUT', `/api/boards/${id}/view`, { camera: { note: secrets.view }, prefs: {}, theme: 'light' });
    const boardKey = openBoard(server.ctx, alice.principal(), id)!.key.key;
    const privateKey = userKeys(server.ctx, alice.principal()).privateKey;
    const raws = {
      tokenSecret: Buffer.from(token.secret),
      tokenBytes: Buffer.from(token.secret.slice(4), 'base64url'),
      linkToken: Buffer.from(link.token),
      linkBytes: Buffer.from(link.token, 'base64url'),
      boardKey,
      orgKey: org.key,
      privateKey,
    };
    const check = async (): Promise<void> => {
      const disk = await diskBytes(server.dir);
      expect(disk.includes('Clear Display Name')).toBe(true); // stored in the clear, as designed
      for (const [what, value] of Object.entries(secrets)) expect(disk.includes(value), what).toBe(false);
      for (const [what, value] of Object.entries(raws)) expect(disk.includes(value), what).toBe(false);
    };
    await check();
    server.api.close();
    await check();
  });
});

/** A board as v1 made them, in a v2 database: no board key, everything sealed with the owner's DEK. */
function legacyBoard(owner: Client, id: string, name = 'Legacy'): string {
  const { userId, dek } = owner.principal();
  owner.server.ctx.db
    .prepare('INSERT INTO boards (id, user_id, version, updated_at, data_size, live_epoch, name) VALUES (?, ?, 0, 0, 0, ?, ?)')
    .run(id, userId, 'old-epoch', seal(dek, Buffer.from(name), ['board-name', userId, id]));
  return id;
}

/** What the server would send in a 409 or 404, from a slowRequest reply. */
const slowCode = (reply: { status: number; body: any }): [number, string] => [reply.status, reply.body?.error?.code];

describe('the legacy to board key upgrade', () => {
  it('re-seals files one at a time; an interrupted upgrade still opens and a second run finishes it', async () => {
    const dir = await makeTempDir();
    const dataDir = join(dir, 'data');
    const v1 = await writeV1(dataDir, 4);
    const server = await start({ dataDir });
    const [oldest] = v1.users as [V1User, V1User];
    const owner = new Client(server);
    owner.cookie = oldest.cookie;
    expect((await owner.get('/api/session')).status).toBe(200); // makes the key pair
    const bob = new Client(server);
    expect((await bob.login('second')).status).toBe(200);
    const id = v1.boardId;
    const gens = () => server.ctx.db.prepare('SELECT id, key_gen FROM assets WHERE board_id = ? ORDER BY id').all(id);

    // Name, data and key in one step; then a single file, and the server stops.
    expect(ensureBoardKey(server.ctx, owner.principal(), id).key.legacy).toBe(false);
    expect(await resealAssets(server.ctx, owner.principal(), id, 1)).toBe(1);
    addMember(owner, id, bob, 'editor');
    server.restart();
    expect(gens()).toEqual([
      { id: 'a1', key_gen: 1 },
      { id: 'a2', key_gen: 0 },
      { id: 'a3', key_gen: 0 },
      { id: 'a4', key_gen: 0 },
    ]);

    // The owner opens every file, each by its own marker.
    const mine = openBoard(server.ctx, owner.principal(), id)!;
    expect(assetMetas(server.ctx, mine).map((asset) => asset.id)).toEqual(['a1', 'a2', 'a3', 'a4']);
    for (const [n, bytes] of v1.assets.entries()) {
      const blob = server.ctx.db.assetBlob(id, `a${n + 1}`)!;
      expect(assetKey(mine, blob.key_gen)!.open('asset', blob.bytes, `a${n + 1}`).equals(bytes)).toBe(true);
    }
    // A member opens the board and the files done so far; the others are 404 until the upgrade reaches them.
    const forBob = (await bob.get(`/api/boards/${id}`)).body;
    expect(forBob.meta.name).toBe('Old board');
    expect(forBob.data).toEqual(v1.data);
    expect(forBob.assets.map((asset: { id: string }) => asset.id)).toEqual(['a1']);
    expect((await bob.get(`/api/boards/${id}/assets/a1`)).bytes.equals(v1.assets[0]!)).toBe(true);
    expect((await bob.get(`/api/boards/${id}/assets/a2`)).status).toBe(404);
    // A file written meanwhile is sealed with the board key at once (and the upgrade leaves it alone).
    expect((await bob.upload(id, 'a3', Buffer.from('replaced by bob'), 'new.txt', 'text/plain')).status).toBe(204);
    expect(gens()).toContainEqual({ id: 'a3', key_gen: 1 });

    // The second run does the rest, one file per transaction, letting other work run in between.
    const second = resealAssets(server.ctx, owner.principal(), id);
    expect(gens().filter((row) => (row as { key_gen: number }).key_gen === 0)).toHaveLength(1);
    expect(await second).toBe(2);
    expect(gens().every((row) => (row as { key_gen: number }).key_gen === 1)).toBe(true);
    expect(await resealAssets(server.ctx, owner.principal(), id)).toBe(0);

    const after = (await bob.get(`/api/boards/${id}`)).body;
    expect(after.assets.map((asset: { id: string; name: string }) => [asset.id, asset.name])).toEqual([
      ['a1', 'photo.png'],
      ['a2', 'file2.png'],
      ['a3', 'new.txt'],
      ['a4', 'file4.png'],
    ]);
    for (const n of [1, 2, 4]) expect((await bob.get(`/api/boards/${id}/assets/a${n}`)).bytes.equals(v1.assets[n - 1]!)).toBe(true);
    expect((await bob.get(`/api/boards/${id}/assets/a3`)).bytes.toString()).toBe('replaced by bob');
    expect(server.logs).toEqual([]);
  });

  it('finishes an unfinished upgrade when the owner opens the board', async () => {
    const dir = await makeTempDir();
    const dataDir = join(dir, 'data');
    const v1 = await writeV1(dataDir, 3);
    const server = await start({ dataDir });
    const owner = new Client(server);
    owner.cookie = v1.users[0]!.cookie;
    await owner.get('/api/session');
    ensureBoardKey(server.ctx, owner.principal(), v1.boardId);
    expect((await owner.get(`/api/boards/${v1.boardId}/assets/a2`)).bytes.equals(v1.assets[1]!)).toBe(true);
    expect(server.ctx.db.hasLegacyAssets(v1.boardId)).toBe(false);
  });

  it('seals every write with the key the board has when the write commits', async () => {
    const server = await start();
    const alice = await signedIn(server);
    const bob = await signedIn(server, 'bob');
    const headers = { 'x-quickwb': '1', cookie: alice.cookie, 'content-type': 'application/json' };

    // A whole-board save whose body is still arriving when the board gets its key.
    const id = legacyBoard(alice, 'old1');
    const body = Buffer.from(JSON.stringify({ version: 0, data: { n: 'sealed late' }, assetIds: [] }));
    const save = slowRequest(server, 'PUT', `/api/boards/${id}`, headers, body, 10);
    await save.started;
    ensureBoardKey(server.ctx, alice.principal(), id);
    expect((await save.finish()).status).toBe(200);
    const upgraded = openBoard(server.ctx, alice.principal(), id)!;
    expect(upgraded.key.legacy).toBe(false);
    expect(readBoardData(server.ctx, upgraded)).toEqual({ n: 'sealed late' });

    // A file the same way: marked as sealed with the board key, and readable by a member.
    const other = legacyBoard(alice, 'old2');
    const upload = slowRequest(
      server,
      'PUT',
      `/api/boards/${other}/assets/f`,
      { 'x-quickwb': '1', cookie: alice.cookie, 'x-asset-name': 'f.txt', 'x-asset-mime': 'text/plain' },
      Buffer.from('late file bytes'),
      4,
    );
    await upload.started;
    ensureBoardKey(server.ctx, alice.principal(), other);
    expect((await upload.finish()).status).toBe(204);
    expect(server.ctx.db.assetBlob(other, 'f')!.key_gen).toBe(1);
    addMember(alice, other, bob, 'viewer');
    expect((await bob.get(`/api/boards/${other}/assets/f`)).bytes.toString()).toBe('late file bytes');
    expect((await bob.get(`/api/boards/${other}`)).body.assets).toEqual([{ id: 'f', name: 'f.txt', mime: 'text/plain', size: 15 }]);

    // A legacy board's own files are marked legacy, and its rename uses the key of the moment.
    const third = legacyBoard(alice, 'old3');
    expect((await alice.upload(third, 'g', Buffer.from('legacy file'))).status).toBe(204);
    expect(server.ctx.db.assetBlob(third, 'g')!.key_gen).toBe(0);
    expect((await alice.send('PATCH', `/api/boards/${third}`, { name: 'Still legacy' })).body.name).toBe('Still legacy');
    ensureBoardKey(server.ctx, alice.principal(), third);
    expect((await alice.send('PATCH', `/api/boards/${third}`, { name: 'With a key' })).body.name).toBe('With a key');
    expect((await alice.get(`/api/boards/${third}/assets/g`)).bytes.toString()).toBe('legacy file');
    expect(server.logs).toEqual([]);
  });
});

describe('whole-board saves and the live state', () => {
  it('refuses a whole-board save of a shared board or an open room, decided after the body has arrived', async () => {
    const server = await start();
    const alice = await signedIn(server);
    const bob = await signedIn(server, 'bob');
    const live = fakeLive(server);
    const headers = { 'x-quickwb': '1', cookie: alice.cookie, 'content-type': 'application/json' };
    const body = Buffer.from(JSON.stringify({ version: 0, data: { n: 1 }, assetIds: [] }));

    // Shared while the body was on its way: not saved.
    const id = await alice.board();
    const save = slowRequest(server, 'PUT', `/api/boards/${id}`, headers, body, 10);
    await save.started;
    addMember(alice, id, bob, 'editor');
    expect(slowCode(await save.finish())).toEqual([409, 'shared']);
    expect(server.ctx.db.board(id)).toMatchObject({ version: 0, data_size: 0 });

    // A room opened meanwhile: the same.
    const other = await alice.board('Other');
    const save2 = slowRequest(server, 'PUT', `/api/boards/${other}`, headers, body, 10);
    await save2.started;
    live.rooms.set(other, { data: null, epoch: 'room-epoch', seq: 0 });
    expect(slowCode(await save2.finish())).toEqual([409, 'shared']);
    // And when the room is open from the start, before the body is read.
    expect(code(await alice.save(other, 0))).toEqual([409, 'shared']);
    live.rooms.delete(other);

    // Otherwise it saves, and the stored data starts a new live epoch.
    const epoch = server.ctx.db.board(other)!.live_epoch;
    expect(epoch).toMatch(/^[0-9a-f]{32}$/);
    expect((await alice.save(other, 0, { n: 2 })).body).toMatchObject({ version: 1, missingAssets: [] });
    expect(server.ctx.db.board(other)).toMatchObject({ version: 1, live_seq: 0 });
    expect(server.ctx.db.board(other)!.live_epoch).not.toBe(epoch);
    expect(live.calls).toEqual([]);
  });

  it('answers GET from the open room, else from the stored data and its live point, and never opens a room', async () => {
    const server = await start({ now: () => 9000 });
    const alice = await signedIn(server);
    const bob = await signedIn(server, 'bob');
    const id = await alice.board();
    expect((await alice.save(id, 0, { n: 'stored' })).status).toBe(200);
    addMember(alice, id, bob, 'viewer');
    const live = fakeLive(server);

    // What a room's save writes, over the version it loaded only.
    const access = openBoard(server.ctx, alice.principal(), id)!;
    const json = Buffer.from(JSON.stringify({ n: 'saved by a room' }));
    const sealed = access.key.seal('data', json);
    expect(server.ctx.db.saveRoom(id, 1, 9000, sealed, json.length, 'epoch-1', 41)).toBe(true);
    expect(server.ctx.db.saveRoom(id, 1, 9000, sealed, json.length, 'epoch-1', 42)).toBe(false);
    const stored = (await bob.get(`/api/boards/${id}`)).body;
    expect(stored.data).toEqual({ n: 'saved by a room' });
    expect(stored.live).toEqual({ epoch: 'epoch-1', seq: 41 });
    expect(stored.meta.version).toBe(2);

    // While a room is open, its state.
    const state = { document: { elements: [{ id: 'e', type: 'text' }] }, prefs: null, theme: null };
    live.rooms.set(id, { data: state, epoch: 'epoch-1', seq: 57 });
    const fromRoom = (await bob.get(`/api/boards/${id}`)).body;
    expect(fromRoom.data).toEqual(state);
    expect(fromRoom.live).toEqual({ epoch: 'epoch-1', seq: 57 });
    expect(live.calls).toEqual([]);

    // A board only its owner can open has no live point; one that never had an epoch gets one.
    const mine = await alice.board('Mine');
    expect((await alice.get(`/api/boards/${mine}`)).body.live).toBeNull();
    server.ctx.db.prepare('UPDATE boards SET live_epoch = NULL WHERE id = ?').run(id);
    live.rooms.clear();
    const fresh = (await bob.get(`/api/boards/${id}`)).body.live;
    expect(fresh.epoch).toMatch(/^[0-9a-f]{32}$/);
    expect(server.ctx.db.board(id)!.live_epoch).toBe(fresh.epoch);
  });

  it('checks the live streams again after deletes, password changes and account deletion', async () => {
    const server = await start();
    const alice = await signedIn(server);
    const bob = await signedIn(server, 'bob');
    const carol = await signedIn(server, 'carol');
    const live = fakeLive(server);

    const id = await alice.board();
    addMember(alice, id, bob, 'editor');
    expect((await alice.send('DELETE', `/api/boards/${id}`)).status).toBe(204);
    expect(live.scopes).toEqual([{ boardId: id }]);

    live.scopes.length = 0;
    const bobId = bob.userId();
    expect((await bob.send('POST', '/api/password', { currentPassword: PASSWORD, newPassword: 'another password' })).status).toBe(204);
    expect(live.scopes).toEqual([{ userId: bobId }]);

    // Logging out, and signing in over an old session: the streams of the session that ended.
    live.scopes.length = 0;
    const session = bob.principal().tokenHash;
    expect((await bob.send('POST', '/api/logout')).status).toBe(204);
    expect(live.scopes).toEqual([{ tokenHash: session }]);
    expect((await bob.login('bob', 'another password')).status).toBe(200);
    const next = bob.principal().tokenHash;
    live.scopes.length = 0;
    expect((await bob.login('bob', 'another password')).status).toBe(200);
    expect(live.scopes).toEqual([{ tokenHash: next }]);
    expect(server.ctx.db.session(next)).toBeUndefined();

    // Carol goes: her streams, her boards' and those of the boards of her organization, which goes with her.
    const carolId = carol.userId();
    const org = createOrg(carol, 'Solo');
    addOrgMember(carol, org, bob, 'member', { status: 'invited' });
    const own = await carol.board('Own');
    const bobs = await bob.board('In her organization');
    moveToOrg(bob, bobs, org);
    live.scopes.length = 0;
    expect((await carol.send('DELETE', '/api/account', { password: PASSWORD })).status).toBe(204);
    expect(live.scopes).toHaveLength(3);
    expect(live.scopes).toEqual(expect.arrayContaining([{ userId: carolId }, { boardId: own }, { boardId: bobs }]));
    expect((await bob.get(`/api/boards/${bobs}`)).body.meta).toMatchObject({ org: null, shared: false });
  });
});

describe('access checks without keys', () => {
  it('checks a stream again from the membership graph, user status and credential alone', async () => {
    const server = await start();
    const alice = await signedIn(server, 'alice');
    const bob = await signedIn(server, 'bob');
    const carol = await signedIn(server, 'carol');
    const ctx = server.ctx;
    const id = await alice.board();
    const bobId = bob.userId();
    const user = (who: string, extra: { tokenHash?: Buffer; tokenScope?: 'read' | 'write' } = {}) =>
      recheckAccess(ctx, { kind: 'user', userId: who, ...extra }, id);

    expect(user(alice.userId())).toEqual({ role: 'owner' });
    expect(user(bobId)).toBeNull();
    expect(recheckAccess(ctx, { kind: 'user', userId: alice.userId() }, 'nope')).toBeNull();
    addMember(alice, id, bob, 'viewer');
    expect(user(bobId)).toEqual({ role: 'viewer' });

    // A read token only views; a session that has ended holds nothing.
    const token = tokenClient(alice, 'read');
    const tokenHash = sha256(Buffer.from(token.secret.slice(4), 'base64url'));
    expect(user(alice.userId(), { tokenHash, tokenScope: 'read' })).toEqual({ role: 'viewer' });
    ctx.db.prepare('DELETE FROM api_tokens WHERE id = ?').run(token.id);
    expect(user(alice.userId(), { tokenHash, tokenScope: 'read' })).toBeNull();
    const session = bob.principal().tokenHash;
    expect(user(bobId, { tokenHash: session })).toEqual({ role: 'viewer' });
    expect((await bob.send('POST', '/api/logout')).status).toBe(204);
    expect(user(bobId, { tokenHash: session })).toBeNull();
    expect(user(bobId)).toEqual({ role: 'viewer' });
    ctx.db.setStatus(bobId, 'banned', 'spam');
    expect(user(bobId)).toBeNull();
    ctx.db.setStatus(bobId, 'active');
    expect((await bob.login('bob')).status).toBe(200);

    // Links: their own board only, while they exist.
    const link = linkClient(alice, id, 'editor');
    expect(recheckAccess(ctx, { kind: 'link', linkId: link.linkId }, id)).toEqual({ role: 'editor' });
    expect(recheckAccess(ctx, { kind: 'link', linkId: link.linkId }, await alice.board('Other'))).toBeNull();

    // An organization board: a direct membership and the organization's access, the higher of the two.
    const org = createOrg(alice, 'Acme');
    addOrgMember(alice, org, carol, 'member');
    moveToOrg(alice, id, org);
    expect(user(carol.userId())).toEqual({ role: 'editor' });
    ctx.db.prepare("INSERT INTO board_access (board_id, user_id, access) VALUES (?, ?, 'none')").run(id, carol.userId());
    expect(user(carol.userId())).toBeNull();
    addMember(alice, id, carol, 'viewer');
    expect(user(carol.userId())).toEqual({ role: 'viewer' });
    expect(accessOf(carol, id)).toMatchObject({ role: 'viewer', via: 'member' });
    ctx.db.prepare('DELETE FROM board_access').run();
    expect(user(carol.userId())).toEqual({ role: 'editor' });
    expect(accessOf(carol, id)).toMatchObject({ role: 'editor', via: 'org' });

    // No sharing outside the organization: outside members and links open nothing (and work again later).
    const setOutside = (on: boolean) =>
      ctx.db.prepare('UPDATE orgs SET policy = ? WHERE id = ?').run(JSON.stringify({ outsideSharing: on }), org.id);
    setOutside(false);
    expect(user(bobId)).toBeNull();
    expect(accessOf(bob, id)).toBeNull();
    expect(recheckAccess(ctx, { kind: 'link', linkId: link.linkId }, id)).toBeNull();
    expect(user(carol.userId())).toEqual({ role: 'editor' });
    setOutside(true);
    expect(user(bobId)).toEqual({ role: 'viewer' });
    expect(recheckAccess(ctx, { kind: 'link', linkId: link.linkId }, id)).toEqual({ role: 'editor' });
    ctx.db.prepare('DELETE FROM board_links WHERE id = ?').run(link.linkId);
    expect(recheckAccess(ctx, { kind: 'link', linkId: link.linkId }, id)).toBeNull();
  });

  it('refuses a stored public key that does not match the private key', async () => {
    const server = await start();
    const alice = await signedIn(server);
    const bob = await signedIn(server, 'bob');
    const id = await alice.board();
    addMember(alice, id, bob, 'viewer');
    expect((await bob.get(`/api/boards/${id}`)).status).toBe(200);
    // Someone who can write the database swaps the key later invitations would be sealed to.
    server.ctx.db.prepare('UPDATE users SET public_key = ? WHERE id = ?').run(generateKeyPair().publicKey, bob.userId());
    expect(code(await bob.get(`/api/boards/${id}`))).toEqual([500, 'server_error']);
    expect(server.logs.filter((line) => line.includes('does not match'))).toHaveLength(1);
    expect(() => userKeys(server.ctx, bob.principal())).toThrow();
    // Boards of their own need no private key.
    const own = await bob.board('Own');
    expect((await bob.get(`/api/boards/${own}`)).status).toBe(200);
  });

  it('adds members only for active accounts with a key pair, and remembers the link they came through', async () => {
    const server = await start();
    const alice = await signedIn(server);
    const bob = await signedIn(server, 'bob');
    const carol = await signedIn(server, 'carol');
    const ctx = server.ctx;
    const id = await alice.board();
    const access = ensureBoardKey(ctx, alice.principal(), id);
    const bobId = bob.userId();
    const carolId = carol.userId();
    const fails = (userId: string): string => {
      try {
        putMember(ctx, access, userId, 'viewer');
        return 'added';
      } catch (err) {
        return `${(err as { status: number }).status} ${(err as { code: string }).code}`;
      }
    };
    for (const status of ['banned', 'pending'] as const) {
      ctx.db.setStatus(bobId, status);
      expect(fails(bobId)).toBe('404 user_not_found');
    }
    expect(fails('nobody')).toBe('404 user_not_found');
    ctx.db.setStatus(bobId, 'active');
    ctx.db.prepare('UPDATE users SET public_key = NULL, private_key = NULL WHERE id = ?').run(bobId);
    expect(fails(bobId)).toBe('409 not_ready');

    const via = () => ctx.db.prepare('SELECT role, via_link FROM board_members WHERE user_id = ?').get(carolId);
    const first = createLink(ctx, access, 'viewer');
    const second = createLink(ctx, access, 'editor');
    putMember(ctx, access, carolId, 'viewer', first.id);
    expect(via()).toEqual({ role: 'viewer', via_link: first.id });
    // A link that raises someone who only came through links is where their role comes from now.
    putMember(ctx, access, carolId, 'editor', second.id);
    expect(via()).toEqual({ role: 'editor', via_link: second.id });
    putMember(ctx, access, carolId, 'editor');
    expect(via()).toEqual({ role: 'editor', via_link: null });
    // Raising someone invited by name makes the raising link where their role comes from too.
    putMember(ctx, access, carolId, 'viewer');
    putMember(ctx, access, carolId, 'editor', second.id);
    expect(via()).toEqual({ role: 'editor', via_link: second.id });
  });
});
