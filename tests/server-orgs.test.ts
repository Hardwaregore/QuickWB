/** Organizations over HTTP: /api/orgs/* and PUT /api/boards/:id/org (server/orgs.ts). */
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { seal } from '../server/crypto.ts';
import { accessOf, Client, code, fakeLive, signedIn, start, type Harness } from './serverhelpers.ts';

interface Org {
  readonly id: string;
}

async function createOrg(owner: Client, name = 'Acme'): Promise<Org> {
  const reply = await owner.send('POST', '/api/orgs', { name });
  expect(reply.status).toBe(201);
  return { id: reply.body.id as string };
}

/** Invites `who` and has them accept. */
async function enroll(admin: Client, org: Org, who: Client, username: string, role: 'admin' | 'member' = 'member'): Promise<void> {
  expect((await admin.send('POST', `/api/orgs/${org.id}/members`, { username, role })).status).toBe(200);
  expect((await who.send('POST', `/api/orgs/${org.id}/accept`, {})).status).toBe(200);
}

const boardIds = async (who: Client): Promise<string[]> =>
  (await who.get('/api/boards')).body.boards.map((board: { id: string }) => board.id);

const policy = (owner: Client, org: Org, patch: object) => owner.send('PATCH', `/api/orgs/${org.id}`, { policy: patch });
const member = (admin: Client, org: Org, userId: string, change: object) =>
  admin.send('PATCH', `/api/orgs/${org.id}/members/${userId}`, change);

async function people(server: Harness, ...names: string[]): Promise<Client[]> {
  const out: Client[] = [];
  for (const name of names) out.push(await signedIn(server, name));
  return out;
}

async function diskBytes(dir: string): Promise<Buffer> {
  const files = await readdir(dir);
  return Buffer.concat(await Promise.all(files.map((file) => readFile(join(dir, file)))));
}

describe('organizations', () => {
  it('create, invite, accept: the member sees the organization and its boards', async () => {
    const server = await start();
    const [alice, bob] = await people(server, 'alice', 'bob');
    const created = await alice.send('POST', '/api/orgs', { name: '  Acme   Inc ' });
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({ name: 'Acme Inc', role: 'owner', status: 'active', members: 1, invitedBy: null });
    const org: Org = { id: created.body.id };

    const invited = await alice.send('POST', `/api/orgs/${org.id}/members`, { username: 'Bob', role: 'member' });
    expect(invited.status).toBe(200);
    expect(invited.body).toMatchObject({ user: { username: 'bob' }, role: 'member', status: 'invited', access: 'default', ai: {} });

    // The invitation is listed with the name and who sent it; nothing else is visible yet.
    const listed = (await bob.get('/api/orgs')).body.orgs;
    expect(listed).toEqual([
      expect.objectContaining({ id: org.id, name: 'Acme Inc', status: 'invited', role: 'member', members: 1, invitedBy: expect.objectContaining({ username: 'alice' }) }),
    ]);
    expect(code(await bob.get(`/api/orgs/${org.id}`))).toEqual([404, 'not_found']);

    const accepted = await bob.send('POST', `/api/orgs/${org.id}/accept`, {});
    expect(accepted.body).toMatchObject({ id: org.id, name: 'Acme Inc', status: 'active', members: 2, invitedBy: null });
    const detail = (await bob.get(`/api/orgs/${org.id}`)).body;
    expect(detail.org.name).toBe('Acme Inc');
    expect(detail.policy).toEqual({ defaultAccess: 'edit', membersCreateBoards: true, outsideSharing: true, ai: {} });
    expect(detail.members.map((m: { user: { username: string }; role: string }) => [m.user.username, m.role])).toEqual([
      ['alice', 'owner'],
      ['bob', 'member'],
    ]);
    expect(detail.aiAllowed).toEqual(['solve', 'handwriting', 'annotate', 'figures']);
    expect(code(await alice.send('POST', `/api/orgs/${org.id}/accept`, {}))).toEqual([404, 'not_found']);

    // A personal board moved in is shared with the organization.
    const live = fakeLive(server);
    const id = await alice.board('Plans');
    expect(await boardIds(bob)).toEqual([]);
    const moved = await alice.send('PUT', `/api/boards/${id}/org`, { orgId: org.id });
    expect(moved.status).toBe(200);
    expect(moved.body).toMatchObject({ id, org: { id: org.id, name: 'Acme Inc' }, shared: true });
    expect(live.scopes).toContainEqual({ boardId: id });
    expect(await boardIds(bob)).toEqual([id]);
    const record = (await bob.get(`/api/boards/${id}`)).body;
    expect(record.meta).toMatchObject({ name: 'Plans', org: { id: org.id, name: 'Acme Inc' }, access: { role: 'editor', manage: false, via: 'org' } });
    // Moving it again is a no-op; taking it out makes it personal.
    expect((await alice.send('PUT', `/api/boards/${id}/org`, { orgId: org.id })).status).toBe(200);
    const out = await alice.send('PUT', `/api/boards/${id}/org`, { orgId: null });
    expect(out.body).toMatchObject({ org: null, shared: false });
    expect(code(await bob.get(`/api/boards/${id}`))).toEqual([404, 'not_found']);
    expect(server.ctx.db.board(id)!.org_wrapped_key).toBeNull();
  });

  it('gives members the access the policy, their own setting and admin rights say', async () => {
    const server = await start();
    const [alice, bob, carol, dave] = await people(server, 'alice', 'bob', 'carol', 'dave');
    const org = await createOrg(alice);
    await enroll(alice, org, bob, 'bob');
    await enroll(alice, org, carol, 'carol', 'admin');
    const id = await alice.board('Alice board');
    expect((await alice.send('PUT', `/api/boards/${id}/org`, { orgId: org.id })).status).toBe(200);
    const bobs = await bob.board('Bob board', org.id);
    const role = async (who: Client, board = id) => {
      const reply = await who.get(`/api/boards/${board}`);
      return reply.status === 200 ? reply.body.meta.access : reply.status;
    };

    const live = fakeLive(server);
    expect(await role(bob)).toEqual({ role: 'editor', manage: false, via: 'org' });
    expect((await policy(alice, org, { defaultAccess: 'view' })).body.policy.defaultAccess).toBe('view');
    expect(live.scopes).toContainEqual({ orgId: org.id });
    expect(await role(bob)).toEqual({ role: 'viewer', manage: false, via: 'org' });
    expect(code(await bob.save(id, 0))).toEqual([403, 'read_only']);
    expect((await policy(alice, org, { defaultAccess: 'none' })).status).toBe(200);
    expect(await role(bob)).toBe(404);
    expect(await boardIds(bob)).toEqual([bobs]);

    // The member's own setting wins over the policy.
    const changed = await member(alice, org, bob.userId(), { access: 'edit' });
    expect(changed.body).toMatchObject({ access: 'edit', role: 'member' });
    expect(live.scopes).toContainEqual({ userId: bob.userId() });
    expect(await role(bob)).toEqual({ role: 'editor', manage: false, via: 'org' });
    expect((await member(alice, org, bob.userId(), { access: 'none' })).status).toBe(200);
    expect(await role(bob)).toBe(404);
    expect(await boardIds(bob)).toEqual([bobs]);
    expect((await member(alice, org, bob.userId(), { access: 'view' })).status).toBe(200);
    expect(await role(bob)).toEqual({ role: 'viewer', manage: false, via: 'org' });

    // Org admins manage every board of the organization, whatever the policy.
    expect(await role(carol)).toEqual({ role: 'editor', manage: true, via: 'org' });
    expect(await role(carol, bobs)).toEqual({ role: 'editor', manage: true, via: 'org' });
    expect(await role(alice, bobs)).toEqual({ role: 'editor', manage: true, via: 'org' });
    expect((await carol.send('PATCH', `/api/boards/${bobs}`, { name: 'Renamed by an admin' })).status).toBe(200);
    // An outsider sees nothing.
    expect(await role(dave)).toBe(404);
    expect(await boardIds(dave)).toEqual([]);

    // Plain members cannot change settings or the policy; admins can change plain members.
    expect(code(await member(bob, org, bob.userId(), { access: 'edit' }))).toEqual([403, 'forbidden']);
    expect(code(await policy(bob, org, { defaultAccess: 'edit' }))).toEqual([403, 'forbidden']);
    expect((await member(carol, org, bob.userId(), { access: 'default' })).body.access).toBe('default');
    expect(code(await member(carol, org, alice.userId(), { access: 'none' }))).toEqual([403, 'forbidden']);
    expect(code(await member(carol, org, bob.userId(), { role: 'admin' }))).toEqual([403, 'forbidden']);

    // Bad values are 400.
    expect(code(await policy(alice, org, { defaultAccess: 'all' }))).toEqual([400, 'invalid']);
    expect(code(await policy(alice, org, { ai: { solve: 'no' } }))).toEqual([400, 'invalid']);
    expect(code(await member(alice, org, bob.userId(), { access: 'maybe' }))).toEqual([400, 'invalid']);
    expect(code(await alice.send('PATCH', `/api/orgs/${org.id}`, { name: '' }))).toEqual([400, 'invalid']);
    expect(code(await alice.send('PATCH', `/api/orgs/${org.id}`, { name: 'x'.repeat(81) }))).toEqual([400, 'invalid']);
    const renamed = await alice.send('PATCH', `/api/orgs/${org.id}`, { name: 'Acme 2' });
    expect(renamed.body.org.name).toBe('Acme 2');
    expect((await carol.get(`/api/boards/${id}`)).body.meta.org.name).toBe('Acme 2');
  });

  it('reflects the AI policy and member overrides in aiAllowed and aiOff', async () => {
    const server = await start();
    const [alice, bob] = await people(server, 'alice', 'bob');
    const org = await createOrg(alice);
    await enroll(alice, org, bob, 'bob');
    const id = await bob.board('Bob board', org.id);
    const updated = await policy(alice, org, { ai: { solve: false, figures: false } });
    expect(updated.body.policy.ai).toEqual({ solve: false, figures: false });
    expect(updated.body.aiAllowed).toEqual(['handwriting', 'annotate']);
    expect((await bob.get(`/api/orgs/${org.id}`)).body.aiAllowed).toEqual(['handwriting', 'annotate']);
    expect((await bob.get(`/api/boards/${id}`)).body.aiOff).toEqual(['solve', 'figures']);

    const changed = await member(alice, org, bob.userId(), { ai: { solve: true, handwriting: false } });
    expect(changed.body.ai).toEqual({ solve: true, handwriting: false });
    expect((await bob.get(`/api/orgs/${org.id}`)).body.aiAllowed).toEqual(['solve', 'annotate']);
    expect((await bob.get(`/api/boards/${id}`)).body.aiOff).toEqual(['handwriting', 'figures']);
    expect((await alice.get(`/api/boards/${id}`)).body.aiOff).toEqual(['solve', 'figures']);

    // Out of the organization: nothing is turned off.
    expect((await bob.send('PUT', `/api/boards/${id}/org`, { orgId: null })).status).toBe(200);
    expect((await bob.get(`/api/boards/${id}`)).body.aiOff).toEqual([]);
  });

  it('a removed member takes their boards and pooled keys out with them', async () => {
    const server = await start();
    const [alice, bob, carol] = await people(server, 'alice', 'bob', 'carol');
    const org = await createOrg(alice);
    await enroll(alice, org, bob, 'bob');
    await enroll(alice, org, carol, 'carol');
    const bobs = await bob.board('Bob board', org.id);
    const alices = await alice.board('Alice board', org.id);
    const db = server.ctx.db;
    // Rows other modules would make: a pooled key of Bob's, a grant to Bob on Alice's key, Bob's exception.
    const insertKey = db.prepare(
      "INSERT INTO org_keys (id, org_id, owner_id, hint, enabled, limits, created_at, label, api_key) VALUES (?, ?, ?, 'h', 1, '{}', 0, x'00', x'00')",
    );
    insertKey.run('bobkey', org.id, bob.userId());
    insertKey.run('alicekey', org.id, alice.userId());
    insertKey.run('alicekey2', org.id, alice.userId());
    db.prepare("INSERT INTO org_key_grants (key_id, user_id, enabled, limits) VALUES ('alicekey', ?, 1, NULL)").run(bob.userId());
    db.prepare("INSERT INTO org_key_grants (key_id, user_id, enabled, limits) VALUES ('alicekey2', ?, 0, NULL)").run(bob.userId());
    db.prepare("INSERT INTO org_key_grants (key_id, user_id, enabled, limits) VALUES ('alicekey', ?, 1, NULL)").run(carol.userId());
    db.prepare("INSERT INTO ai_usage (key_id, user_id, at, micros, model, tool) VALUES ('bobkey', ?, 0, 5, 'm', 'solve')").run(bob.userId());
    db.prepare("INSERT INTO board_access (board_id, user_id, access) VALUES (?, ?, 'view')").run(alices, bob.userId());
    db.prepare("INSERT INTO board_access (board_id, user_id, access) VALUES (?, ?, 'view')").run(bobs, carol.userId());
    expect(accessOf(carol, bobs)!.role).toBe('viewer');

    // A plain member cannot kick; the owner cannot be kicked or leave.
    expect(code(await carol.send('DELETE', `/api/orgs/${org.id}/members/${bob.userId()}`))).toEqual([403, 'forbidden']);
    expect(code(await alice.send('DELETE', `/api/orgs/${org.id}/members/${alice.userId()}`))).toEqual([409, 'owner']);

    const live = fakeLive(server);
    expect((await alice.send('DELETE', `/api/orgs/${org.id}/members/${bob.userId()}`)).status).toBe(204);
    expect(live.scopes).toContainEqual({ userId: bob.userId() });
    expect(live.scopes).toContainEqual({ boardId: bobs });
    // Bob's board is his personal board again; nobody in the organization opens it, its exceptions went.
    expect((await bob.get(`/api/boards/${bobs}`)).body.meta).toMatchObject({ name: 'Bob board', org: null, shared: false });
    expect(db.board(bobs)!.org_wrapped_key).toBeNull();
    expect(code(await carol.get(`/api/boards/${bobs}`))).toEqual([404, 'not_found']);
    expect(code(await alice.get(`/api/boards/${bobs}`))).toEqual([404, 'not_found']);
    expect(db.prepare('SELECT board_id FROM board_access').all()).toEqual([]);
    // Bob opens nothing of the organization any more.
    expect(code(await bob.get(`/api/boards/${alices}`))).toEqual([404, 'not_found']);
    expect(code(await bob.get(`/api/orgs/${org.id}`))).toEqual([404, 'not_found']);
    expect((await bob.get('/api/orgs')).body.orgs).toEqual([]);
    expect(await boardIds(bob)).toEqual([bobs]);
    // His pooled key (with its usage) and the grant to him at the defaults are gone; others' are
    // kept, and so is the key owner's off switch for him (only the key's owner may lift it).
    expect(db.prepare('SELECT id FROM org_keys ORDER BY id').all()).toEqual([{ id: 'alicekey' }, { id: 'alicekey2' }]);
    expect(db.prepare('SELECT key_id, user_id, enabled FROM org_key_grants ORDER BY key_id').all()).toEqual([
      { key_id: 'alicekey', user_id: carol.userId(), enabled: 1 },
      { key_id: 'alicekey2', user_id: bob.userId(), enabled: 0 },
    ]);
    expect(db.prepare('SELECT COUNT(*) AS n FROM ai_usage').get()).toEqual({ n: 0 });
    expect(code(await alice.send('DELETE', `/api/orgs/${org.id}/members/${bob.userId()}`))).toEqual([404, 'not_found']);

    // Leaving works the same way.
    const carols = await carol.board('Carol board', org.id);
    expect((await carol.send('DELETE', `/api/orgs/${org.id}/members/${carol.userId()}`)).status).toBe(204);
    expect((await carol.get(`/api/boards/${carols}`)).body.meta.org).toBeNull();
    expect(code(await alice.get(`/api/boards/${carols}`))).toEqual([404, 'not_found']);
    expect((await alice.get(`/api/orgs/${org.id}`)).body.members.map((m: { user: { username: string } }) => m.user.username)).toEqual(['alice']);
  });

  it('hands the organization over, and lets an admin take it while the owner is banned', async () => {
    const server = await start();
    const [alice, bob, carol, dave] = await people(server, 'alice', 'bob', 'carol', 'dave');
    const org = await createOrg(alice);
    await enroll(alice, org, bob, 'bob', 'admin');
    await enroll(alice, org, carol, 'carol');
    expect((await alice.send('POST', `/api/orgs/${org.id}/members`, { username: 'dave', role: 'member' })).status).toBe(200);
    const roles = async () =>
      Object.fromEntries(
        (await alice.get(`/api/orgs/${org.id}`)).body.members.map((m: { user: { username: string }; role: string }) => [m.user.username, m.role]),
      );

    // Only the owner changes roles; an admin cannot take over while the owner is fine.
    expect(code(await member(bob, org, carol.userId(), { role: 'admin' }))).toEqual([403, 'forbidden']);
    expect(code(await member(bob, org, bob.userId(), { role: 'owner' }))).toEqual([403, 'forbidden']);
    expect(code(await member(alice, org, alice.userId(), { role: 'admin' }))).toEqual([409, 'owner']);
    expect(code(await member(alice, org, dave.userId(), { role: 'owner' }))).toEqual([409, 'wrong_state']);
    expect((await member(alice, org, carol.userId(), { role: 'admin' })).body.role).toBe('admin');
    expect((await member(alice, org, carol.userId(), { role: 'member' })).body.role).toBe('member');

    const live = fakeLive(server);
    const handed = await member(alice, org, carol.userId(), { role: 'owner' });
    expect(handed.body.role).toBe('owner');
    expect(await roles()).toEqual({ alice: 'admin', bob: 'admin', carol: 'owner', dave: 'member' });
    expect(live.scopes).toContainEqual({ userId: alice.userId() });
    expect(live.scopes).toContainEqual({ userId: carol.userId() });
    expect(code(await alice.send('DELETE', `/api/orgs/${org.id}`))).toEqual([403, 'forbidden']);
    expect((await alice.send('DELETE', `/api/orgs/${org.id}/members/${alice.userId()}`)).status).toBe(204);

    // The owner is banned: an admin may make themselves owner.
    const carolId = carol.userId();
    server.ctx.db.prepare("UPDATE users SET status = 'banned' WHERE id = ?").run(carolId);
    expect(code(await member(bob, org, dave.userId(), { role: 'owner' }))).toEqual([403, 'forbidden']);
    const taken = await member(bob, org, bob.userId(), { role: 'owner' });
    expect(taken.status).toBe(200);
    expect(taken.body.role).toBe('owner');
    const after = server.ctx.db.prepare('SELECT user_id, role FROM org_members WHERE org_id = ? ORDER BY role').all(org.id);
    expect(after).toEqual(
      expect.arrayContaining([
        { user_id: bob.userId(), role: 'owner' },
        { user_id: carolId, role: 'admin' },
      ]),
    );
  });

  it('demoting an admin clears the access and AI switches set while they were an admin', async () => {
    const server = await start();
    const [alice, bob, carol] = await people(server, 'alice', 'bob', 'carol');
    const org = await createOrg(alice);
    await enroll(alice, org, bob, 'bob', 'admin');
    await enroll(alice, org, carol, 'carol');
    const id = await alice.board('Org plan', org.id);
    expect((await policy(alice, org, { defaultAccess: 'none', ai: { solve: false } })).status).toBe(200);
    // While an admin, bob sets his own switches (they give an admin nothing more).
    const self = await member(bob, org, bob.userId(), { access: 'edit', ai: { solve: true } });
    expect(self.status).toBe(200);
    // The owner makes him a plain member: he is restricted like one.
    const demoted = await member(alice, org, bob.userId(), { role: 'member' });
    expect(demoted.body).toMatchObject({ role: 'member', access: 'default', ai: {} });
    expect(await boardIds(bob)).not.toContain(id);
    expect((await bob.get(`/api/orgs/${org.id}`)).body.aiAllowed).not.toContain('solve');
    expect((await bob.get(`/api/orgs/${org.id}`)).body.aiAllowed).toEqual((await carol.get(`/api/orgs/${org.id}`)).body.aiAllowed);
    // Unless the owner gives him settings in the same request.
    expect((await member(alice, org, bob.userId(), { role: 'admin' })).status).toBe(200);
    const kept = await member(alice, org, bob.userId(), { role: 'member', access: 'view', ai: { solve: true } });
    expect(kept.body).toMatchObject({ role: 'member', access: 'view', ai: { solve: true } });
  });

  it('a plain member does not see other members’ access or AI switches; admins do', async () => {
    const server = await start();
    const [alice, bob, carol] = await people(server, 'alice', 'bob', 'carol');
    const org = await createOrg(alice);
    await enroll(alice, org, bob, 'bob');
    await enroll(alice, org, carol, 'carol');
    await member(alice, org, carol.userId(), { access: 'none', ai: { solve: false } });
    await member(alice, org, bob.userId(), { access: 'view', ai: { figures: false } });
    const rows = async (who: Client) =>
      Object.fromEntries(
        (await who.get(`/api/orgs/${org.id}`)).body.members.map((m: { user: { username: string }; access: string; ai: object }) => [m.user.username, [m.access, m.ai]]),
      );
    expect(await rows(bob)).toEqual({ alice: ['default', {}], bob: ['view', { figures: false }], carol: ['default', {}] });
    expect(await rows(alice)).toEqual({ alice: ['default', {}], bob: ['view', { figures: false }], carol: ['none', { solve: false }] });
  });

  it('tells admins, and only them, that the owner is banned', async () => {
    const server = await start();
    const [alice, bob, carol] = await people(server, 'alice', 'bob', 'carol');
    const org = await createOrg(alice);
    await enroll(alice, org, bob, 'bob', 'admin');
    await enroll(alice, org, carol, 'carol');
    expect((await bob.get(`/api/orgs/${org.id}`)).body.ownerBanned).toBe(false);
    server.ctx.db.prepare("UPDATE users SET status = 'banned' WHERE id = ?").run(alice.userId());
    expect((await bob.get(`/api/orgs/${org.id}`)).body.ownerBanned).toBe(true);
    expect((await carol.get(`/api/orgs/${org.id}`)).body.ownerBanned).toBe(false);
  });

  it('deleting an organization gives its boards back to their owners', async () => {
    const server = await start();
    const [alice, bob] = await people(server, 'alice', 'bob');
    const org = await createOrg(alice);
    await enroll(alice, org, bob, 'bob', 'admin');
    const bobs = await bob.board('Bob board', org.id);
    const alices = await alice.board('Alice board', org.id);
    expect((await bob.save(bobs, 0)).status).toBe(409); // shared: edited live only
    server.ctx.db
      .prepare("INSERT INTO org_keys (id, org_id, owner_id, hint, enabled, limits, created_at, label, api_key) VALUES ('k', ?, ?, 'h', 1, '{}', 0, x'00', x'00')")
      .run(org.id, bob.userId());
    server.ctx.db.prepare("INSERT INTO board_access (board_id, user_id, access) VALUES (?, ?, 'none')").run(alices, bob.userId());

    expect(code(await bob.send('DELETE', `/api/orgs/${org.id}`))).toEqual([403, 'forbidden']);
    const live = fakeLive(server);
    expect((await alice.send('DELETE', `/api/orgs/${org.id}`)).status).toBe(204);
    expect(live.scopes).toEqual(expect.arrayContaining([{ orgId: org.id }, { boardId: bobs }, { boardId: alices }]));
    expect((await bob.get(`/api/boards/${bobs}`)).body.meta).toMatchObject({ name: 'Bob board', org: null, shared: false });
    expect((await alice.get(`/api/boards/${alices}`)).body.meta).toMatchObject({ name: 'Alice board', org: null, shared: false });
    expect(code(await alice.get(`/api/boards/${bobs}`))).toEqual([404, 'not_found']);
    expect((await bob.save(bobs, 0)).status).toBe(200);
    const db = server.ctx.db;
    expect(db.prepare('SELECT COUNT(*) AS n FROM boards WHERE org_id IS NOT NULL OR org_wrapped_key IS NOT NULL').get()).toEqual({ n: 0 });
    for (const table of ['orgs', 'org_members', 'org_keys', 'board_access']) {
      expect(db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get()).toEqual({ n: 0 });
    }
    expect(code(await alice.get(`/api/orgs/${org.id}`))).toEqual([404, 'not_found']);
    expect((await bob.get('/api/orgs')).body.orgs).toEqual([]);
  });

  it('follows membersCreateBoards for moving and creating boards', async () => {
    const server = await start();
    const [alice, bob, carol] = await people(server, 'alice', 'bob', 'carol');
    const org = await createOrg(alice);
    await enroll(alice, org, bob, 'bob');
    await enroll(alice, org, carol, 'carol', 'admin');
    const created = await bob.send('POST', '/api/boards', { name: 'Made inside', orgId: org.id });
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({ org: { id: org.id, name: 'Acme' }, access: { via: 'owner' }, shared: true });
    expect(await boardIds(carol)).toContain(created.body.id);

    expect((await policy(alice, org, { membersCreateBoards: false })).status).toBe(200);
    const id = await bob.board('Personal');
    expect(code(await bob.send('PUT', `/api/boards/${id}/org`, { orgId: org.id }))).toEqual([403, 'forbidden']);
    expect(code(await bob.send('POST', '/api/boards', { name: 'x', orgId: org.id }))).toEqual([403, 'forbidden']);
    // Taking one's own board out is still allowed.
    expect((await bob.send('PUT', `/api/boards/${created.body.id}/org`, { orgId: null })).status).toBe(200);
    const carols = await carol.board('Admin board');
    expect((await carol.send('PUT', `/api/boards/${carols}/org`, { orgId: org.id })).status).toBe(200);
    expect((await carol.send('POST', '/api/boards', { name: 'y', orgId: org.id })).status).toBe(201);

    // Only the board's owner moves it, even an org admin cannot.
    expect(code(await carol.send('PUT', `/api/boards/${id}/org`, { orgId: org.id }))).toEqual([404, 'not_found']);
    const bobsInside = await bob.send('PUT', `/api/boards/${carols}/org`, { orgId: null });
    expect(code(bobsInside)).toEqual([403, 'forbidden']);
    expect(code(await alice.send('PUT', `/api/boards/${carols}/org`, { orgId: null }))).toEqual([403, 'forbidden']);
    expect(code(await carol.send('PUT', `/api/boards/${carols}/org`, { orgId: 'nope' }))).toEqual([404, 'not_found']);
    expect(code(await carol.send('PUT', `/api/boards/${carols}/org`, { orgId: 5 }))).toEqual([400, 'invalid']);
  });

  it('invitations: errors, declining, and invited users see nothing', async () => {
    const server = await start();
    const [alice, bob, carol, dave] = await people(server, 'alice', 'bob', 'carol', 'dave');
    const org = await createOrg(alice);
    const id = await alice.board('Inside', org.id);
    const invite = (who: Client, username: string, role = 'member') => who.send('POST', `/api/orgs/${org.id}/members`, { username, role });
    expect(code(await invite(alice, 'nobody'))).toEqual([404, 'user_not_found']);
    expect(code(await invite(alice, 'x/'))).toEqual([404, 'user_not_found']);
    expect(code(await invite(alice, 'bob', 'owner'))).toEqual([400, 'invalid']);
    expect(code(await invite(alice, 'alice'))).toEqual([409, 'already_member']);
    const daveId = dave.userId();
    server.ctx.db.prepare("UPDATE users SET status = 'banned' WHERE id = ?").run(daveId);
    expect(code(await invite(alice, 'dave'))).toEqual([404, 'user_not_found']);
    server.ctx.db.prepare('UPDATE users SET public_key = NULL, private_key = NULL WHERE id = ?').run(carol.userId());
    expect(code(await invite(alice, 'carol'))).toEqual([409, 'not_ready']);
    // An outsider cannot invite into it (404), a plain member may not (403).
    expect(code(await invite(bob, 'bob'))).toEqual([404, 'not_found']);

    expect((await invite(alice, 'bob')).status).toBe(200);
    expect(code(await invite(alice, 'bob'))).toEqual([409, 'already_member']);
    // Invited only: no detail, no boards, no board, no changes.
    expect(code(await bob.get(`/api/orgs/${org.id}`))).toEqual([404, 'not_found']);
    expect(await boardIds(bob)).toEqual([]);
    expect(code(await bob.get(`/api/boards/${id}`))).toEqual([404, 'not_found']);
    expect(code(await bob.send('POST', '/api/boards', { name: 'x', orgId: org.id }))).toEqual([404, 'not_found']);
    expect(code(await bob.send('DELETE', `/api/orgs/${org.id}/members/${bob.userId()}`))).toEqual([404, 'not_found']);
    // Admins see the invitation.
    const admin = (await alice.get(`/api/orgs/${org.id}`)).body;
    expect(admin.members.map((m: { status: string }) => m.status)).toEqual(['active', 'invited']);
    expect(admin.org.members).toBe(1);

    expect((await bob.send('POST', `/api/orgs/${org.id}/decline`, {})).status).toBe(204);
    expect((await bob.get('/api/orgs')).body.orgs).toEqual([]);
    expect(code(await bob.send('POST', `/api/orgs/${org.id}/accept`, {}))).toEqual([404, 'not_found']);
    expect(code(await bob.send('POST', `/api/orgs/${org.id}/decline`, {}))).toEqual([404, 'not_found']);

    // Invited again and accepted: now a member; a plain member cannot invite.
    await enroll(alice, org, bob, 'bob');
    expect(code(await invite(bob, 'carol'))).toEqual([403, 'forbidden']);
    expect((await bob.get(`/api/orgs/${org.id}`)).body.members.length).toBe(2);
    // An admin may invite members but not admins; the owner may revoke an invitation.
    expect((await member(alice, org, bob.userId(), { role: 'admin' })).body.role).toBe('admin');
    server.ctx.db.prepare("UPDATE users SET status = 'active' WHERE id = ?").run(daveId);
    expect((await dave.login('dave')).status).toBe(200);
    expect(code(await invite(bob, 'dave', 'admin'))).toEqual([403, 'forbidden']);
    expect((await invite(bob, 'dave')).status).toBe(200);
    expect((await alice.send('DELETE', `/api/orgs/${org.id}/members/${dave.userId()}`)).status).toBe(204);
    expect((await dave.get('/api/orgs')).body.orgs).toEqual([]);
  });

  it('keeps two organizations apart', async () => {
    const server = await start();
    const [alice, bob, mallory, eve] = await people(server, 'alice', 'bob', 'mallory', 'eve');
    const acme = await createOrg(alice, 'Acme');
    const evil = await createOrg(mallory, 'Evil');
    await enroll(alice, acme, bob, 'bob');
    await enroll(mallory, evil, eve, 'eve');
    const acmeBoard = await alice.board('Acme board', acme.id);
    const malloryBoard = await mallory.board('Mallory board');

    // Mallory, owner of another organization, can reach nothing of Acme's.
    expect(code(await mallory.get(`/api/orgs/${acme.id}`))).toEqual([404, 'not_found']);
    expect(code(await mallory.send('PATCH', `/api/orgs/${acme.id}`, { name: 'Mine' }))).toEqual([404, 'not_found']);
    expect(code(await mallory.send('DELETE', `/api/orgs/${acme.id}`))).toEqual([404, 'not_found']);
    expect(code(await mallory.send('POST', `/api/orgs/${acme.id}/members`, { username: 'eve', role: 'member' }))).toEqual([404, 'not_found']);
    expect(code(await member(mallory, acme, bob.userId(), { access: 'none' }))).toEqual([404, 'not_found']);
    expect(code(await mallory.send('DELETE', `/api/orgs/${acme.id}/members/${bob.userId()}`))).toEqual([404, 'not_found']);
    // Acme's member ids under Evil's path are unknown there.
    expect(code(await member(mallory, evil, bob.userId(), { access: 'none' }))).toEqual([404, 'not_found']);
    expect(code(await mallory.send('DELETE', `/api/orgs/${evil.id}/members/${bob.userId()}`))).toEqual([404, 'not_found']);
    // Boards: neither moving into Acme nor touching Acme's board.
    expect(code(await mallory.send('PUT', `/api/boards/${malloryBoard}/org`, { orgId: acme.id }))).toEqual([404, 'not_found']);
    expect(code(await mallory.send('PUT', `/api/boards/${acmeBoard}/org`, { orgId: evil.id }))).toEqual([404, 'not_found']);
    expect(code(await mallory.send('POST', '/api/boards', { name: 'x', orgId: acme.id }))).toEqual([404, 'not_found']);
    expect(code(await mallory.get(`/api/boards/${acmeBoard}`))).toEqual([404, 'not_found']);
    expect(code(await eve.get(`/api/boards/${acmeBoard}`))).toEqual([404, 'not_found']);
    expect(server.ctx.db.board(acmeBoard)!.org_id).toBe(acme.id);
    expect(server.ctx.db.board(malloryBoard)!.org_id).toBeNull();
    expect((await mallory.get('/api/orgs')).body.orgs.map((o: { name: string }) => o.name)).toEqual(['Evil']);

    // A board of someone in both moves from one to the other, and the first loses it.
    await enroll(mallory, evil, alice, 'alice');
    expect((await alice.send('PUT', `/api/boards/${acmeBoard}/org`, { orgId: evil.id })).body.org).toEqual({ id: evil.id, name: 'Evil' });
    expect(code(await bob.get(`/api/boards/${acmeBoard}`))).toEqual([404, 'not_found']);
    expect((await eve.get(`/api/boards/${acmeBoard}`)).status).toBe(200);
  });

  it('gives a legacy board its key when it moves in', async () => {
    const server = await start();
    const [alice, bob] = await people(server, 'alice', 'bob');
    const org = await createOrg(alice);
    await enroll(alice, org, bob, 'bob');
    const { userId, dek } = alice.principal();
    const id = 'legacy1';
    server.ctx.db
      .prepare('INSERT INTO boards (id, user_id, version, updated_at, data_size, live_epoch, name) VALUES (?, ?, 0, 0, 0, ?, ?)')
      .run(id, userId, 'old-epoch', seal(dek, Buffer.from('Old board'), ['board-name', userId, id]));
    const moved = await alice.send('PUT', `/api/boards/${id}/org`, { orgId: org.id });
    expect(moved.body).toMatchObject({ name: 'Old board', org: { id: org.id } });
    expect(server.ctx.db.board(id)!.wrapped_key).not.toBeNull();
    expect((await bob.get(`/api/boards/${id}`)).body.meta).toMatchObject({ name: 'Old board', access: { via: 'org' } });
  });

  it('applies the limits and needs a session', async () => {
    const server = await start();
    const [alice] = await people(server, 'alice');
    for (let i = 0; i < 20; i++) await createOrg(alice, `Org ${i}`);
    expect(code(await alice.send('POST', '/api/orgs', { name: 'One too many' }))).toEqual([409, 'too_many']);
    expect(code(await alice.send('POST', '/api/orgs', {}))).toEqual([400, 'invalid']);
    expect(code(await new Client(server).get('/api/orgs'))).toEqual([401, 'unauthenticated']);
    expect(code(await alice.send('POST', '/api/orgs', { name: 'x' }, { 'x-quickwb': '' }))).toEqual([403, 'forbidden']);
  });

  it('keeps organization names off the disk', async () => {
    const server = await start();
    const [alice, bob] = await people(server, 'alice', 'bob');
    const org = await createOrg(alice, 'Zanzibar Secret Society');
    await enroll(alice, org, bob, 'bob');
    expect((await alice.send('PATCH', `/api/orgs/${org.id}`, { name: 'Quokka Hidden Guild' })).status).toBe(200);
    await alice.board('Board', org.id);
    const bytes = await diskBytes(server.dir);
    for (const secret of ['Zanzibar', 'Quokka']) {
      expect(bytes.includes(Buffer.from(secret, 'utf8'))).toBe(false);
      expect(bytes.includes(Buffer.from(secret, 'utf16le'))).toBe(false);
    }
  });
});
