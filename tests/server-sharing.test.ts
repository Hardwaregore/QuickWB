/** Board sharing and share links over HTTP (server/sharing.ts, contract: protocol-sharing.ts). */
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { seal } from '../server/crypto.ts';
import { DB_FILE } from '../server/db.ts';
import { MAX_BOARD_LINKS, type BoardSharing } from '../server/protocol-sharing.ts';
import { joinedThrough, withoutLink } from '../src/collab/share-logic.ts';
import {
  addMember,
  addOrgMember,
  Client,
  code,
  createOrg,
  fakeLive,
  moveToOrg,
  signedIn,
  start,
  tokenClient,
  type Harness,
} from './serverhelpers.ts';

const sqlite = process.getBuiltinModule('node:sqlite');

async function diskBytes(dir: string): Promise<Buffer> {
  const files = await readdir(dir);
  return Buffer.concat(await Promise.all(files.map((file) => readFile(join(dir, file)))));
}

/** A board as v1 made them, in a v2 database: no board key, everything sealed with the owner's DEK. */
function legacyBoard(owner: Client, id: string, name = 'Legacy'): string {
  const { userId, dek } = owner.principal();
  owner.server.ctx.db
    .prepare('INSERT INTO boards (id, user_id, version, updated_at, data_size, live_epoch, name) VALUES (?, ?, 0, 0, 0, ?, ?)')
    .run(id, userId, 'old-epoch', seal(dek, Buffer.from(name), ['board-name', userId, id]));
  return id;
}

async function invite(owner: Client, boardId: string, username: string, role = 'editor') {
  return owner.send('POST', `/api/boards/${boardId}/members`, { username, role });
}

async function newLink(owner: Client, boardId: string, role = 'editor'): Promise<{ id: string; token: string; guest: Client }> {
  const reply = await owner.send('POST', `/api/boards/${boardId}/links`, { role });
  expect(reply.status).toBe(201);
  expect(reply.body.role).toBe(role);
  return { id: reply.body.id, token: reply.body.token, guest: new Client(owner.server, { link: reply.body.token }) };
}

async function three(server: Harness): Promise<[Client, Client, Client]> {
  return [await signedIn(server, 'alice'), await signedIn(server, 'bob'), await signedIn(server, 'carol')];
}

const FILE = Buffer.from('a file on the board');

describe('board members', () => {
  it('invite, open, role change, kick and leave', async () => {
    const server = await start();
    const live = fakeLive(server);
    const [alice, bob, carol] = await three(server);
    const id = await alice.board('Shared board');
    expect((await alice.save(id, 0, { document: { elements: [] }, prefs: {}, theme: 'light' }, ['f1'])).status).toBe(200);
    expect((await alice.upload(id, 'f1', FILE)).status).toBe(204);

    // Not shared: bob sees nothing, and a non-manager cannot invite.
    expect((await bob.get(`/api/boards/${id}`)).status).toBe(404);
    expect(code(await invite(bob, id, 'carol'))).toEqual([404, 'not_found']);

    const added = await invite(alice, id, 'BOB ', 'editor');
    expect(added.status).toBe(200);
    expect(added.body).toMatchObject({ user: { id: bob.userId(), username: 'bob' }, role: 'editor', viaLink: null });
    expect(live.scopes).toContainEqual({ boardId: id });
    expect(code(await invite(alice, id, 'bob'))).toEqual([409, 'already_member']);
    expect(code(await invite(alice, id, 'alice'))).toEqual([409, 'already_member']);
    expect(code(await invite(alice, id, 'nobody-here'))).toEqual([404, 'user_not_found']);
    expect(code(await alice.send('POST', `/api/boards/${id}/members`, { username: 'carol', role: 'owner' }))).toEqual([400, 'invalid']);

    // Bob lists it, opens it and its file, and may edit (uploads; saves of a shared board are live only).
    const list = await bob.get('/api/boards');
    const meta = list.body.boards.find((b: { id: string }) => b.id === id);
    expect(meta).toMatchObject({ name: 'Shared board', access: { role: 'editor', manage: false, via: 'member' }, shared: true });
    const record = await bob.get(`/api/boards/${id}`);
    expect(record.status).toBe(200);
    expect(record.body.assets.map((a: { id: string }) => a.id)).toEqual(['f1']);
    expect((await bob.get(`/api/boards/${id}/assets/f1`)).bytes.equals(FILE)).toBe(true);
    expect((await bob.upload(id, 'f2', FILE)).status).toBe(204);

    // A member sees only their own role; the manager sees everyone.
    const mine = await bob.get(`/api/boards/${id}/sharing`);
    expect(mine.body).toEqual({
      you: 'editor',
      owner: expect.objectContaining({ username: 'alice' }),
      members: [],
      links: [],
      overrides: [],
      outsideSharing: true,
    });
    const all = await alice.get(`/api/boards/${id}/sharing`);
    expect(all.body.you).toBe('owner');
    expect(all.body.members.map((m: { user: { username: string } }) => m.user.username)).toEqual(['bob']);
    // Bob cannot manage: no invitations, role changes, kicks or links.
    expect(code(await invite(bob, id, 'carol'))).toEqual([403, 'forbidden']);
    expect(code(await bob.send('POST', `/api/boards/${id}/links`, { role: 'viewer' }))).toEqual([403, 'forbidden']);

    // Viewer: may look, may not save or upload.
    expect((await invite(alice, id, 'carol', 'viewer')).status).toBe(200);
    expect((await carol.get(`/api/boards/${id}/assets/f1`)).status).toBe(200);
    expect(code(await carol.save(id, 1))).toEqual([403, 'read_only']);
    expect(code(await carol.upload(id, 'f3', FILE))).toEqual([403, 'read_only']);
    expect(code(await carol.send('DELETE', `/api/boards/${id}/members/${bob.userId()}`))).toEqual([403, 'read_only']);

    // Role change.
    live.scopes.length = 0;
    const changed = await alice.send('PATCH', `/api/boards/${id}/members/${bob.userId()}`, { role: 'viewer' });
    expect(changed.body).toMatchObject({ role: 'viewer', user: { username: 'bob' } });
    expect(live.scopes).toEqual([{ boardId: id }]);
    expect(code(await bob.upload(id, 'f4', FILE))).toEqual([403, 'read_only']);
    expect(code(await alice.send('PATCH', `/api/boards/${id}/members/${alice.userId()}`, { role: 'viewer' }))).toEqual([404, 'not_found']);

    // Kick: 404 at once.
    live.scopes.length = 0;
    expect((await alice.send('DELETE', `/api/boards/${id}/members/${bob.userId()}`)).status).toBe(204);
    expect(live.scopes).toEqual([{ boardId: id }]);
    expect((await bob.get(`/api/boards/${id}`)).status).toBe(404);
    expect((await bob.get(`/api/boards/${id}/assets/f1`)).status).toBe(404);
    expect((await bob.get('/api/boards')).body.boards).toEqual([]);
    // Leaving a board you cannot open is 404 too.
    expect(code(await bob.send('DELETE', `/api/boards/${id}/members/${bob.userId()}`))).toEqual([404, 'not_found']);

    // Leave.
    expect((await carol.send('DELETE', `/api/boards/${id}/members/${carol.userId()}`)).status).toBe(204);
    expect((await carol.get(`/api/boards/${id}`)).status).toBe(404);
    // The owner has no membership to leave.
    expect(code(await alice.send('DELETE', `/api/boards/${id}/members/${alice.userId()}`))).toEqual([404, 'not_found']);
    expect((await alice.get(`/api/boards/${id}/sharing`)).body.members).toEqual([]);
  });

  it('pending, banned and unknown users all look the same', async () => {
    const server = await start();
    const [alice, bob, carol] = await three(server);
    const id = await alice.board();
    server.ctx.db.setStatus(bob.userId(), 'pending');
    server.ctx.db.setStatus(carol.userId(), 'banned', 'spam');
    const replies = [await invite(alice, id, 'bob'), await invite(alice, id, 'carol'), await invite(alice, id, 'nobody')];
    for (const reply of replies) expect([reply.status, reply.body]).toEqual([404, replies[2]!.body]);
    expect(replies[0]!.body.error.code).toBe('user_not_found');
    expect(server.ctx.db.prepare('SELECT COUNT(*) AS n FROM board_members').get()).toEqual({ n: 0 });
  });

  it('access tokens cannot share', async () => {
    const server = await start();
    const [alice] = await three(server);
    const id = await alice.board();
    const { client } = tokenClient(alice, 'write');
    expect(code(await client.get(`/api/boards/${id}/sharing`))).toEqual([403, 'token_not_allowed']);
    expect(code(await invite(client, id, 'bob'))).toEqual([403, 'token_not_allowed']);
    expect(code(await client.send('POST', `/api/boards/${id}/links`, { role: 'viewer' }))).toEqual([403, 'token_not_allowed']);
  });
});

describe('share links', () => {
  it('guests open the board with only the header; editor uploads count against the owner; viewers cannot upload', async () => {
    const server = await start();
    const live = fakeLive(server);
    const [alice] = await three(server);
    const id = await alice.board('Linked');
    expect((await alice.upload(id, 'f1', FILE)).status).toBe(204);
    expect((await alice.save(id, 0, { document: {}, prefs: {}, theme: 'light' }, ['f1'])).status).toBe(200);

    const edit = await newLink(alice, id, 'editor');
    expect(live.scopes).toContainEqual({ boardId: id });
    expect(edit.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const view = await newLink(alice, id, 'viewer');

    const info = await edit.guest.get('/api/share');
    expect(info.body).toEqual({ boardId: id, boardName: 'Linked', role: 'editor', owner: expect.objectContaining({ username: 'alice' }) });
    expect(code(await new Client(server).get('/api/share'))).toEqual([404, 'not_found']);
    expect(code(await new Client(server, { link: 'A'.repeat(43) }).get('/api/share'))).toEqual([404, 'not_found']);

    const record = await edit.guest.get(`/api/boards/${id}`);
    expect(record.status).toBe(200);
    expect(record.body.meta).toMatchObject({ name: 'Linked', access: { role: 'editor', manage: false, via: 'link' } });
    expect((await edit.guest.get(`/api/boards/${id}/assets/f1`)).bytes.equals(FILE)).toBe(true);
    expect((await view.guest.get(`/api/boards/${id}/assets/f1`)).status).toBe(200);

    const before = (await alice.get('/api/profile')).body.storageBytes as number;
    const big = Buffer.alloc(10_000, 7);
    expect((await edit.guest.upload(id, 'g1', big)).status).toBe(204);
    expect((await alice.get('/api/profile')).body.storageBytes).toBeGreaterThanOrEqual(before + big.length);
    expect(code(await view.guest.upload(id, 'g2', big))).toEqual([403, 'read_only']);

    // A guest cannot do anything else.
    expect(code(await edit.guest.get(`/api/boards/${id}/sharing`))).toEqual([401, 'unauthenticated']);
    expect(code(await edit.guest.send('PATCH', `/api/boards/${id}`, { name: 'x' }))).toEqual([401, 'unauthenticated']);
    expect(code(await edit.guest.send('POST', '/api/share/join'))).toEqual([401, 'unauthenticated']);

    // The manager can copy the links again.
    const sharing = await alice.get(`/api/boards/${id}/sharing`);
    expect(sharing.body.links).toEqual([
      { id: edit.id, role: 'editor', token: edit.token, createdAt: expect.any(Number), openedAt: expect.any(Number) },
      { id: view.id, role: 'viewer', token: view.token, createdAt: expect.any(Number), openedAt: 0 },
    ]);
    expect(code(await alice.send('POST', `/api/boards/${id}/links`, { role: 'owner' }))).toEqual([400, 'invalid']);
  });

  it('records when a link was last opened: by a guest, a new member, a member and the owner', async () => {
    let now = 1_000_000;
    const server = await start({ now: () => now });
    const [alice, bob] = await three(server);
    const id = await alice.board('Opened');
    const made = await alice.send('POST', `/api/boards/${id}/links`, { role: 'viewer' });
    expect(made.body).toMatchObject({ createdAt: now, openedAt: 0 });
    const guest = new Client(server, { link: made.body.token });
    const other = await newLink(alice, id, 'editor');
    const openedAt = async (): Promise<(number | null)[]> => (await alice.get(`/api/boards/${id}/sharing`)).body.links.map((l: { openedAt: number | null }) => l.openedAt);
    const join = (who: Client) => who.send('POST', '/api/share/join', undefined, { 'x-quickwb-link': made.body.token });
    expect(await openedAt()).toEqual([0, 0]);

    // Without an account.
    expect((await guest.get('/api/share')).status).toBe(200);
    const first = now;
    expect(await openedAt()).toEqual([first, 0]);
    // Written once a minute at most.
    now += 59_000;
    expect((await guest.get('/api/share')).status).toBe(200);
    expect(await openedAt()).toEqual([first, 0]);
    // With an account: joining, coming back as a member, and the owner trying the link.
    for (const who of [bob, bob, alice]) {
      now += 60_000;
      expect((await join(who)).status).toBe(200);
      expect(await openedAt()).toEqual([now, 0]);
    }
    // Working on the board is not opening the link, and neither is a refused request.
    const last = now;
    now += 60_000;
    expect((await guest.get(`/api/boards/${id}`)).status).toBe(200);
    expect((await guest.send('POST', '/api/share/join')).status).toBe(401);
    expect(await openedAt()).toEqual([last, 0]);
    // Only managers see it.
    expect((await bob.get(`/api/boards/${id}/sharing`)).body.links).toEqual([]);
    expect((await other.guest.get('/api/share')).body).not.toHaveProperty('openedAt');
  });

  it('a link made before openings were recorded says so (null) until it is opened', async () => {
    const server = await start();
    const [alice] = await three(server);
    const id = await alice.board('Old links');
    const link = await newLink(alice, id, 'viewer');
    // Back to a v3 database.
    server.api.close();
    const db = new sqlite.DatabaseSync(join(server.dir, DB_FILE));
    db.exec('ALTER TABLE board_links DROP COLUMN opened_at');
    db.exec('PRAGMA user_version = 3');
    db.close();
    server.restart();
    const links = async () => (await alice.get(`/api/boards/${id}/sharing`)).body.links;
    expect(await links()).toEqual([{ id: link.id, role: 'viewer', token: link.token, createdAt: expect.any(Number), openedAt: null }]);
    expect((await link.guest.get('/api/share')).status).toBe(200);
    expect((await links())[0].openedAt).toBeGreaterThan(0);
    // Opening the database again keeps it.
    server.restart();
    expect((await links())[0].openedAt).toBeGreaterThan(0);
  });

  it('join through a link; deleting the link removes who joined through it unless members=keep', async () => {
    const server = await start();
    const live = fakeLive(server);
    const [alice, bob, carol] = await three(server);
    const id = await alice.board('Joinable');
    const first = await newLink(alice, id, 'editor');

    // Bob joins with the link; his session is used from then on.
    const joined = await bob.send('POST', '/api/share/join', undefined, { 'x-quickwb-link': first.token });
    expect(joined.status).toBe(200);
    expect(joined.body).toMatchObject({ id, name: 'Joinable', access: { role: 'editor', via: 'member' } });
    expect(live.scopes).toContainEqual({ boardId: id });
    expect((await bob.get('/api/boards')).body.boards.map((b: { id: string }) => b.id)).toEqual([id]);
    const members = (await alice.get(`/api/boards/${id}/sharing`)).body.members;
    expect(members).toEqual([expect.objectContaining({ user: expect.objectContaining({ username: 'bob' }), role: 'editor', viaLink: first.id })]);

    // A member or the owner keeps the higher role.
    expect((await invite(alice, id, 'carol', 'editor')).status).toBe(200);
    const view = await newLink(alice, id, 'viewer');
    expect((await carol.send('POST', '/api/share/join', undefined, { 'x-quickwb-link': view.token })).body.access.role).toBe('editor');
    expect((await alice.send('POST', '/api/share/join', undefined, { 'x-quickwb-link': view.token })).body.access.role).toBe('owner');
    expect((await bob.send('POST', '/api/share/join', undefined, { 'x-quickwb-link': view.token })).body.access.role).toBe('editor');
    // Without a link, or with a dead one: 404.
    expect(code(await bob.send('POST', '/api/share/join'))).toEqual([404, 'not_found']);

    // Deleting the first link removes bob (who came through it) and its guests, not carol.
    live.scopes.length = 0;
    expect((await alice.send('DELETE', `/api/boards/${id}/links/${first.id}`)).status).toBe(204);
    expect(live.scopes).toEqual([{ boardId: id }]);
    // A dead link is gone, everywhere a link works: 404 'not_found' (never 401, which would read as "signed out").
    expect(code(await first.guest.get(`/api/boards/${id}`))).toEqual([404, 'not_found']);
    expect(code(await first.guest.get(`/api/boards/${id}/assets/nofile`))).toEqual([404, 'not_found']);
    expect(code(await first.guest.send('PUT', `/api/boards/${id}/assets/nofile`, Buffer.from('x')))).toEqual([404, 'not_found']);
    expect(code(await first.guest.get(`/api/boards/${id}/live?peer=pg`))).toEqual([404, 'not_found']);
    expect(code(await first.guest.send('POST', `/api/boards/${id}/live/ops`, { id: 'b1', peer: 'pg', epoch: 'e', ops: [] }))).toEqual([404, 'not_found']);
    expect(code(await first.guest.send('POST', `/api/boards/${id}/live/presence`, { peer: 'pg', cursor: null, selection: [] }))).toEqual([404, 'not_found']);
    expect((await first.guest.get('/api/share')).status).toBe(404);
    // So is a header that names no link at all; with no credential it is still 401.
    const nobody = new Client(server, { link: 'A'.repeat(43) });
    expect(code(await nobody.get(`/api/boards/${id}`))).toEqual([404, 'not_found']);
    expect(code(await new Client(server).get(`/api/boards/${id}`))).toEqual([401, 'unauthenticated']);
    expect((await bob.get(`/api/boards/${id}`)).status).toBe(404);
    expect((await carol.get(`/api/boards/${id}`)).status).toBe(200);
    expect(code(await alice.send('DELETE', `/api/boards/${id}/links/${first.id}`))).toEqual([404, 'not_found']);

    // members=keep: who joined stays.
    const third = await newLink(alice, id, 'editor');
    expect((await bob.send('POST', '/api/share/join', undefined, { 'x-quickwb-link': third.token })).status).toBe(200);
    expect((await alice.send('DELETE', `/api/boards/${id}/links/${third.id}?members=keep`)).status).toBe(204);
    expect((await third.guest.get('/api/share')).status).toBe(404);
    expect((await bob.get(`/api/boards/${id}`)).status).toBe(200);
    expect((await view.guest.get(`/api/boards/${id}`)).status).toBe(200);
  });

  it('a role raised through a link goes with the link, as the Share dialog shows it', async () => {
    const server = await start();
    const [alice, bob, carol] = await three(server);
    const dave = await signedIn(server, 'dave');
    const erin = await signedIn(server, 'erin');
    const id = await alice.board('Raised');
    const join = (who: Client, token: string) => who.send('POST', '/api/share/join', undefined, { 'x-quickwb-link': token });
    const sharing = async (): Promise<BoardSharing> => (await alice.get(`/api/boards/${id}/sharing`)).body;
    const memberRow = async (who: Client) => (await sharing()).members.find((m) => m.user.id === who.userId());
    const view = (s: BoardSharing) => s.members.map((m) => [m.user.username, m.role, m.viaLink]).sort();
    /** Deletes the link and checks the server ends where the dialog's own copy (share-logic withoutLink) does. */
    const deleteLink = async (linkId: string, keep: boolean): Promise<void> => {
      const before = await sharing();
      expect((await alice.send('DELETE', `/api/boards/${id}/links/${linkId}${keep ? '?members=keep' : ''}`)).status).toBe(204);
      expect(view(await sharing())).toEqual(view(withoutLink(before, linkId, keep)));
    };

    // Bob, invited by name as a viewer, is raised by an editor link meant for someone else.
    expect((await invite(alice, id, 'bob', 'viewer')).status).toBe(200);
    const edit = await newLink(alice, id, 'editor');
    expect((await join(bob, edit.token)).body.access.role).toBe('editor');
    expect(await memberRow(bob)).toMatchObject({ role: 'editor', viaLink: edit.id });
    expect(joinedThrough(await sharing(), edit.id)).toBe(1);
    expect((await bob.upload(id, 'f1', FILE)).status).toBe(204);
    // Deleting that link takes the role it gave away, and bob with it: the dialog said he goes.
    await deleteLink(edit.id, false);
    expect((await bob.get(`/api/boards/${id}`)).status).toBe(404);
    expect(code(await bob.upload(id, 'f2', FILE))).toEqual([404, 'not_found']);

    // Carol only ever came through links: a viewer link, then an editor link that now carries her role.
    const viewA = await newLink(alice, id, 'viewer');
    const editB = await newLink(alice, id, 'editor');
    expect((await join(carol, viewA.token)).status).toBe(200);
    expect((await join(carol, editB.token)).body.access.role).toBe('editor');
    expect(await memberRow(carol)).toMatchObject({ role: 'editor', viaLink: editB.id });
    await deleteLink(viewA.id, false);
    expect((await carol.get(`/api/boards/${id}`)).body.meta.access.role).toBe('editor');
    await deleteLink(editB.id, false);
    expect((await carol.get(`/api/boards/${id}`)).status).toBe(404);
    expect(code(await carol.upload(id, 'f3', FILE))).toEqual([404, 'not_found']);

    // members=keep: dave keeps the editor role the link gave him.
    expect((await invite(alice, id, 'dave', 'viewer')).status).toBe(200);
    const keepLink = await newLink(alice, id, 'editor');
    expect((await join(dave, keepLink.token)).status).toBe(200);
    await deleteLink(keepLink.id, true);
    expect((await dave.get(`/api/boards/${id}`)).body.meta.access.role).toBe('editor');

    // A role changed by a manager keeps the link it came from (the dialog's copy keeps viaLink too).
    expect((await invite(alice, id, 'erin', 'viewer')).status).toBe(200);
    const later = await newLink(alice, id, 'editor');
    expect((await join(erin, later.token)).status).toBe(200);
    const changed = await alice.send('PATCH', `/api/boards/${id}/members/${erin.userId()}`, { role: 'viewer' });
    expect(changed.body).toMatchObject({ role: 'viewer', viaLink: later.id });
    await deleteLink(later.id, false);
    expect((await erin.get(`/api/boards/${id}`)).status).toBe(404);
    // Invited by name again, she holds the role for herself.
    expect((await invite(alice, id, 'erin', 'viewer')).body).toMatchObject({ role: 'viewer', viaLink: null });
  });

  it(`allows at most ${MAX_BOARD_LINKS} links per board`, async () => {
    const server = await start();
    const [alice] = await three(server);
    const id = await alice.board();
    for (let n = 0; n < MAX_BOARD_LINKS; n++) await newLink(alice, id, 'viewer');
    expect(code(await alice.send('POST', `/api/boards/${id}/links`, { role: 'viewer' }))).toEqual([409, 'limit']);
  });
});

describe('a legacy board', () => {
  it('is upgraded on first share and stays readable by its owner', async () => {
    const server = await start();
    const [alice, bob] = await three(server);
    const id = legacyBoard(alice, 'old1', 'Old name');
    expect((await alice.upload(id, 'f1', FILE)).status).toBe(204);
    expect(server.ctx.db.prepare('SELECT key_gen FROM assets WHERE board_id = ?').get(id)).toEqual({ key_gen: 0 });

    expect((await invite(alice, id, 'bob', 'viewer')).status).toBe(200);
    const row = server.ctx.db.board(id)!;
    expect(row.wrapped_key).not.toBeNull();
    expect(server.ctx.db.prepare('SELECT key_gen FROM assets WHERE board_id = ?').get(id)).toEqual({ key_gen: 1 });

    for (const who of [alice, bob]) {
      const record = await who.get(`/api/boards/${id}`);
      expect(record.status).toBe(200);
      expect(record.body.meta.name).toBe('Old name');
      expect((await who.get(`/api/boards/${id}/assets/f1`)).bytes.equals(FILE)).toBe(true);
    }

    // A link on another legacy board upgrades it too.
    const other = legacyBoard(alice, 'old2', 'Other');
    const link = await newLink(alice, other, 'viewer');
    expect((await link.guest.get('/api/share')).body.boardName).toBe('Other');
    expect((await alice.get(`/api/boards/${other}`)).body.meta.name).toBe('Other');
  });
});

describe('ids from elsewhere', () => {
  it('a link or member of another board is 404 and stays as it was', async () => {
    const server = await start();
    const [alice, bob, carol] = await three(server);
    const mine = await alice.board('Mine');
    const theirs = await bob.board('Theirs');
    const link = await newLink(bob, theirs, 'editor');
    addMember(bob, theirs, carol, 'editor');

    expect(code(await alice.send('DELETE', `/api/boards/${mine}/links/${link.id}`))).toEqual([404, 'not_found']);
    expect(code(await alice.send('PATCH', `/api/boards/${mine}/members/${carol.userId()}`, { role: 'viewer' }))).toEqual([404, 'not_found']);
    expect(code(await alice.send('DELETE', `/api/boards/${mine}/members/${carol.userId()}`))).toEqual([404, 'not_found']);
    expect(code(await alice.send('DELETE', `/api/boards/${theirs}/members/${carol.userId()}`))).toEqual([404, 'not_found']);
    expect(code(await alice.send('DELETE', `/api/boards/${theirs}/links/${link.id}`))).toEqual([404, 'not_found']);
    expect(code(await alice.get(`/api/boards/${theirs}/sharing`))).toEqual([404, 'not_found']);
    expect(code(await alice.send('PUT', `/api/boards/${theirs}/access/${carol.userId()}`, { access: 'none' }))).toEqual([404, 'not_found']);

    // The link opens only its own board.
    expect((await link.guest.get(`/api/boards/${mine}`)).status).toBe(404);
    expect((await link.guest.get(`/api/boards/${theirs}`)).status).toBe(200);
    expect((await carol.get(`/api/boards/${theirs}`)).body.meta.access.role).toBe('editor');
    expect((await bob.get(`/api/boards/${theirs}/sharing`)).body.links.map((l: { id: string }) => l.id)).toEqual([link.id]);
  });
});

describe('organization boards', () => {
  it('per-member access overrides, only for active members of the board’s organization', async () => {
    const server = await start();
    const live = fakeLive(server);
    const [alice, bob, carol] = await three(server);
    const org = createOrg(alice, 'Team');
    addOrgMember(alice, org, bob, 'member');
    addOrgMember(alice, org, carol, 'member', { status: 'invited' });
    const id = await alice.board('Team board', org.id);
    const personal = await alice.board('Personal');
    expect((await bob.get(`/api/boards/${id}`)).body.meta.access).toMatchObject({ role: 'editor', via: 'org' });

    expect((await alice.send('PUT', `/api/boards/${id}/access/${bob.userId()}`, { access: 'none' })).status).toBe(204);
    expect(live.scopes).toContainEqual({ boardId: id });
    expect((await bob.get(`/api/boards/${id}`)).status).toBe(404);
    const sharing = await alice.get(`/api/boards/${id}/sharing`);
    expect(sharing.body.overrides).toEqual([{ user: expect.objectContaining({ username: 'bob' }), access: 'none' }]);

    expect((await alice.send('PUT', `/api/boards/${id}/access/${bob.userId()}`, { access: 'view' })).status).toBe(204);
    expect((await bob.get(`/api/boards/${id}`)).body.meta.access.role).toBe('viewer');
    expect((await alice.send('PUT', `/api/boards/${id}/access/${bob.userId()}`, { access: 'default' })).status).toBe(204);
    expect(server.ctx.db.prepare('SELECT COUNT(*) AS n FROM board_access').get()).toEqual({ n: 0 });
    expect((await bob.get(`/api/boards/${id}`)).body.meta.access.role).toBe('editor');

    expect(code(await alice.send('PUT', `/api/boards/${id}/access/${bob.userId()}`, { access: 'all' }))).toEqual([400, 'invalid']);
    expect(code(await alice.send('PUT', `/api/boards/${id}/access/${carol.userId()}`, { access: 'edit' }))).toEqual([404, 'not_found']);
    expect(code(await alice.send('PUT', `/api/boards/${personal}/access/${bob.userId()}`, { access: 'edit' }))).toEqual([404, 'not_found']);
    expect(code(await bob.send('PUT', `/api/boards/${id}/access/${bob.userId()}`, { access: 'edit' }))).toEqual([403, 'forbidden']);
  });

  it('with outside sharing off: only organization members can be added, no links, no joining', async () => {
    const server = await start();
    const [alice, bob, carol] = await three(server);
    const org = createOrg(alice, 'Closed');
    addOrgMember(alice, org, bob, 'member');
    const id = await alice.board('Closed board');
    const early = await newLink(alice, id, 'viewer');
    moveToOrg(alice, id, org);
    server.ctx.db.prepare('UPDATE orgs SET policy = ? WHERE id = ?').run(JSON.stringify({ outsideSharing: false }), org.id);

    expect((await alice.get(`/api/boards/${id}/sharing`)).body.outsideSharing).toBe(false);
    expect(code(await invite(alice, id, 'carol'))).toEqual([403, 'forbidden']);
    expect((await invite(alice, id, 'bob', 'editor')).status).toBe(200);
    expect(code(await alice.send('POST', `/api/boards/${id}/links`, { role: 'viewer' }))).toEqual([403, 'forbidden']);
    expect(code(await carol.send('POST', '/api/share/join', undefined, { 'x-quickwb-link': early.token }))).toEqual([403, 'forbidden']);
    expect((await early.guest.get(`/api/boards/${id}`)).status).toBe(404);
    expect((await early.guest.get('/api/share')).status).toBe(404);
    expect((await carol.get(`/api/boards/${id}`)).status).toBe(404);
  });
});

describe('at rest', () => {
  it('keeps board names and link tokens out of the database file', async () => {
    const server = await start();
    const [alice, bob] = await three(server);
    const name = 'Quarterly secret plans';
    const id = await alice.board(name);
    expect((await invite(alice, id, 'bob')).status).toBe(200);
    const link = await newLink(alice, id, 'editor');
    expect((await bob.get(`/api/boards/${id}/sharing`)).status).toBe(200);
    const check = async (): Promise<void> => {
      const disk = await diskBytes(server.dir);
      expect(disk.includes(name)).toBe(false);
      expect(disk.includes(link.token)).toBe(false);
      expect(disk.includes(Buffer.from(link.token, 'base64url'))).toBe(false);
    };
    await check();
    server.api.close();
    await check();
    expect(server.logs.join('\n')).not.toContain(link.token);
  });
});
