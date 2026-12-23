import { afterEach, describe, expect, it, vi } from 'vitest';
import { CSRF_HEADER, LINK_HEADER } from '../server/protocol';
import { LIVE_KEY_HEADER, type LiveEvent } from '../server/protocol-live';
import { ApiFailure, createApi, errorText, isPending, type Api, type LiveCloseReason } from '../src/account/api';
import { createSseParser, toLiveEvent, type SseFrame } from '../src/account/api-live';
import { plainName } from '../src/account/api-wire';
import { boardName } from '../src/account/transfer';
import { FAKE_PDF, FakeServer } from './accounthelpers';

const PUB = { id: 'u9', username: 'bob', displayName: 'Bob', avatar: 2 };
const USER = { ...PUB, role: 'user' };
const ACCESS = { role: 'owner', manage: true, via: 'owner' };
const META = { id: 'b1', name: 'Physics', version: 3, updatedAt: 7, access: ACCESS, owner: PUB, org: null, shared: false, withOthers: false };

/** A client whose every request gets `answer` (and is recorded). */
function raw(answer: (url: string, init: RequestInit) => Response | Promise<Response>, linkToken?: string) {
  const seen: { url: string; init: RequestInit }[] = [];
  const api = createApi({
    fetch: async (url, init = {}) => {
      seen.push({ url, init });
      return answer(url, init);
    },
    base: 'http://host/sub/',
    linkToken,
  });
  return { api, seen };
}

const json = (body: unknown, status = 200) => () => Response.json(body, { status });

afterEach(() => {
  vi.useRealTimers();
});

describe('core shapes', () => {
  it('reads the full session and user, dropping what it does not know', async () => {
    const { api } = raw(
      json({ app: 'quickwb', user: { ...USER, role: 'admin', secret: 'x' }, signupAllowed: true, signup: 'approval', features: { latex: true, x: 1 } }),
    );
    await expect(api.probeSession(1000)).resolves.toEqual({
      kind: 'server',
      info: { app: 'quickwb', user: { ...USER, role: 'admin' }, signupAllowed: true, signup: 'approval', features: { latex: true } },
    });
    await expect(api.session()).resolves.toMatchObject({ signup: 'approval' });
  });

  it('reads a strange role as a plain user and a broken avatar as none', async () => {
    const { api } = raw(json({ user: { ...USER, role: 'root', avatar: -3, displayName: 5 } }));
    await expect(api.login({ username: 'bob', password: 'pw' })).resolves.toEqual({ ...USER, role: 'user', avatar: 0, displayName: '' });
  });

  it('refuses a session answer that is not a QuickWB server', async () => {
    const { api } = raw(json({ app: 'other' }));
    await expect(api.session()).rejects.toMatchObject({ code: 'bad_response' });
  });

  it('keeps only board metas that say who may do what', async () => {
    const broken = [
      { ...META, access: undefined },
      { ...META, access: { ...ACCESS, role: 'god' } },
      { ...META, access: { ...ACCESS, via: 'magic' } },
      { ...META, owner: { id: 'x' } },
      { ...META, org: { name: 'no id' } },
      { ...META, shared: 'yes' },
      { ...META, version: '3' },
    ];
    const extra = { ...META, id: 'b2', org: { id: 'o1', name: 'Lab', key: 'x' }, shared: true, access: { role: 'viewer', manage: 'yes', via: 'org' }, junk: 1 };
    const { api } = raw(json({ boards: [META, ...broken, extra] }));
    const boards = await api.listBoards();
    expect(boards).toEqual([
      META,
      { ...META, id: 'b2', org: { id: 'o1', name: 'Lab' }, shared: true, access: { role: 'viewer', manage: false, via: 'org' } },
    ]);
    await expect(api.boards()).resolves.toHaveLength(2);
  });

  it('reads a server without withOthers as: live means other people', async () => {
    const { withOthers: _, ...older } = META;
    const { api } = raw(json({ boards: [older, { ...older, id: 'b2', shared: true }, { ...META, id: 'b3', shared: true }] }));
    expect((await api.listBoards()).map((b) => [b.id, b.shared, b.withOthers])).toEqual([
      ['b1', false, false],
      ['b2', true, true],
      ['b3', true, false],
    ]);
  });

  it('shows a board name stored before such characters were refused without reordering or line breaks', async () => {
    const { api } = raw(json({ boards: [{ ...META, name: 'Grades \u202Etxt.exe\u202C\nOfficial\u2066 notice\u2069' }] }));
    expect((await api.listBoards())[0].name).toBe('Grades txt.exe Official notice');
    expect(plainName('a\u0007b\u2028c')).toBe('a b c');
    expect(plainName('Plain name')).toBe('Plain name');
    // What is sent is cleaned the same way (a local board named anything, a file's name): the server would refuse it.
    expect(boardName(' a\u202Eb\tc ')).toBe('ab c');
    expect(boardName('\u202E')).toBe('Board');
  });

    it('reads a board record with its live point, view and switched-off tools', async () => {
    const { api } = raw(
      json({
        meta: META,
        data: null,
        assets: [],
        live: { epoch: 'e1', seq: 4 },
        view: { camera: { x: 1 }, prefs: 2, theme: 'dark', other: 1 },
        aiOff: ['solve', 'nope', 'figures', 'solve'],
      }),
    );
    await expect(api.getBoard('b1')).resolves.toEqual({
      meta: META,
      data: null,
      assets: [],
      live: { epoch: 'e1', seq: 4 },
      view: { camera: { x: 1 }, prefs: 2, theme: 'dark' },
      aiOff: ['solve', 'figures'],
    });
    const plain = raw(json({ meta: META, data: null, assets: [], live: { epoch: 'e1', seq: -1 } }));
    await expect(plain.api.board('b1')).resolves.toMatchObject({ live: null, view: null, aiOff: [] });
  });

  it('reads a save answer and drops what the contract no longer has', async () => {
    const { api } = raw(json({ version: 2, updatedAt: 3, missingAssets: ['a', 5], shared: true }));
    await expect(api.saveBoard('b1', '{}')).resolves.toEqual({ version: 2, updatedAt: 3, missingAssets: ['a'] });
  });

  it('creates a board in an organization and saves a view', async () => {
    const server = new FakeServer();
    server.addOrg({ id: 'o1' });
    const meta = await server.api.createBoard('Lab notes', 'o1');
    expect(meta).toMatchObject({ name: 'Lab notes', org: { id: 'o1' }, shared: true, access: { role: 'owner' } });
    expect(server.calls.at(-1)!.body).toEqual({ name: 'Lab notes', orgId: 'o1' });
    await server.api.createBoard('Mine');
    expect(server.calls.at(-1)!.body).toEqual({ name: 'Mine' });
    await server.api.saveView(meta.id, { camera: { x: 1, y: 2, zoom: 1 }, prefs: null, theme: 'dark' });
    await expect(server.api.getBoard(meta.id)).resolves.toMatchObject({ view: { theme: 'dark' }, live: { seq: 0 } });
  });
});

describe('registering and signing in', () => {
  it('tells an account from one waiting for approval', async () => {
    const server = new FakeServer();
    server.user = null;
    const made = await server.api.register({ username: 'carol', password: 'password1' });
    expect(isPending(made)).toBe(false);
    expect(made).toMatchObject({ username: 'carol', role: 'user' });

    server.user = null;
    server.serverSettings = { ...server.serverSettings, signup: 'approval' };
    const waiting = await server.api.register({ username: 'dave', password: 'password1' });
    expect(waiting).toEqual({ pending: true });
    expect(isPending(waiting)).toBe(true);
    expect(server.user).toBeNull();
    const refused = await server.api.login({ username: 'dave', password: 'password1' }).catch((e: unknown) => e);
    expect(refused).toMatchObject({ status: 403, code: 'pending_approval' });
    expect(errorText(refused)).toBe('Your account is waiting for an admin to approve it.');
  });

  it('refuses a 202 that is not a pending note', async () => {
    const { api } = raw(json({ user: USER }, 202));
    await expect(api.register({ username: 'bob', password: 'pw' })).rejects.toMatchObject({ code: 'bad_response' });
  });

  it('reports a banned account', async () => {
    const server = new FakeServer();
    server.addUser({ username: 'eve', status: 'banned' });
    await expect(server.api.login({ username: 'eve', password: 'password' })).rejects.toMatchObject({ code: 'banned' });
  });
});

describe('requests', () => {
  it('sends the link token on every request of a guest client, and CSRF on every non-GET', async () => {
    const { api, seen } = raw(() => new Response(null, { status: 204 }), 'tok_1');
    await api.deleteBoard('b1');
    await api.getAsset('b1', 'a1').catch(() => undefined);
    await api.live.sendPresence('b1', { peer: 'p1', cursor: null, selection: [] }, '0123456789abcdef0123456789abcdef');
    for (const { init } of seen) expect((init.headers as Record<string, string>)[LINK_HEADER]).toBe('tok_1');
    expect(seen.map(({ init }) => (init.headers as Record<string, string>)[CSRF_HEADER])).toEqual(['1', undefined, '1']);
    expect(api.linkToken).toBe('tok_1');
    const plain = raw(() => new Response(null, { status: 204 }));
    await plain.api.deleteBoard('b1');
    expect((plain.seen[0].init.headers as Record<string, string>)[LINK_HEADER]).toBeUndefined();
    expect(plain.api.linkToken).toBeNull();
  });

  it('lets a link guest open only the link’s board', async () => {
    const server = new FakeServer();
    server.addBoard({ id: 'b1', name: 'Shared' });
    server.addBoard({ id: 'b2' });
    const token = server.addLink('b1', 'viewer');
    server.user = null;
    const guest = server.client({ linkToken: token });
    await expect(guest.sharing.linkInfo(token)).resolves.toMatchObject({ boardId: 'b1', boardName: 'Shared', role: 'viewer', owner: { username: 'alice' } });
    await expect(guest.getBoard('b1')).resolves.toMatchObject({ meta: { access: { role: 'viewer', via: 'link' }, shared: true } });
    await expect(guest.getBoard('b2')).rejects.toMatchObject({ status: 404 });
    await expect(guest.listBoards()).rejects.toMatchObject({ status: 401 });
  });

  it('gives every new error code its own sentence', () => {
    const codes = [
      'pending_approval', 'banned', 'forbidden', 'read_only', 'not_ready', 'user_not_found', 'already_member',
      'last_admin', 'self', 'wrong_state', 'token_not_allowed', 'latex_unavailable', 'latex_error',
      'latex_timeout', 'stale_epoch', 'unknown_peer', 'owner', 'bad_response', 'shared', 'peer_taken', 'limit', 'too_many',
    ];
    for (const code of codes) {
      const text = errorText(new ApiFailure(400, code, 'raw server text'));
      expect(text, code).not.toBe('raw server text');
      if (code !== 'latex_error') expect(text, code).toMatch(/^[A-Z].*\.$/);
    }
    expect(errorText(new ApiFailure(422, 'latex_error', 'Undefined control sequence.'))).toContain('Undefined control sequence.');
  });

  it('words the limits that sharing and organizations refuse with, with the numbers of the contract', () => {
    expect(errorText(new ApiFailure(409, 'limit', 'A board can have at most 20 share links.'))).toBe(
      'A board can have at most 100 people and 20 share links. Remove one first.',
    );
    expect(errorText(new ApiFailure(409, 'too_many', ''))).toBe(
      'That would go over a limit: an organization can have at most 500 members and invitations and 50 shared keys, and a person can be in at most 20 organizations. Remove one first.',
    );
  });
});

describe('profile', () => {
  it('reads and changes the profile and the picture', async () => {
    const server = new FakeServer();
    await expect(server.api.profile.get()).resolves.toMatchObject({ user: { username: 'alice' }, boards: 0, quotaBytes: 1024 ** 3 });
    await expect(server.api.profile.update({ displayName: ' Alice ' })).resolves.toMatchObject({ displayName: 'Alice' });
    const withPicture = await server.api.profile.setAvatar(new Blob(['png'], { type: 'image/png' }));
    expect(withPicture.avatar).toBe(1);
    expect(server.calls.at(-1)!.headers['content-type']).toBe('image/png');
    expect(server.api.avatarUrl(withPicture)).toBe('http://host/sub/api/users/u1/avatar?v=1');
    const without = await server.api.profile.removeAvatar();
    expect(server.api.avatarUrl(without)).toBeNull();
  });

  it('looks people up by username', async () => {
    const server = new FakeServer();
    server.addUser({ id: 'u2', username: 'Bob', displayName: 'Bobby' });
    await expect(server.api.lookupUser('bob')).resolves.toEqual({ id: 'u2', username: 'Bob', displayName: 'Bobby', avatar: 0 });
    expect(server.calls.at(-1)!.query).toEqual({ name: 'bob' });
    await expect(server.api.lookupUser('nobody')).rejects.toMatchObject({ code: 'user_not_found' });
  });
});

describe('admin', () => {
  it('lists, approves, bans and audits', async () => {
    const server = new FakeServer();
    const pending = server.addUser({ username: 'carol', status: 'pending' });
    const overview = await server.api.admin.overview();
    expect(overview.settings).toEqual(server.serverSettings);
    expect(overview.stats).toMatchObject({ users: 2, pending: 1 });
    const users = await server.api.admin.users();
    expect(users.map((u) => [u.username, u.status])).toEqual([['carol', 'pending'], ['alice', 'active']]);
    await expect(server.api.admin.approve(pending.id)).resolves.toMatchObject({ status: 'active' });
    await expect(server.api.admin.approve(pending.id)).rejects.toMatchObject({ code: 'wrong_state' });
    await expect(server.api.admin.ban(pending.id, 'spam')).resolves.toMatchObject({ status: 'banned', banReason: 'spam' });
    await expect(server.api.admin.ban('u1')).rejects.toMatchObject({ code: 'self' });
    await expect(server.api.admin.setQuota(pending.id, 5000)).resolves.toMatchObject({ quotaBytes: 5000 });
    await expect(server.api.admin.setQuota(pending.id, null)).resolves.toMatchObject({ quotaBytes: null });
    await expect(server.api.admin.updateSettings({ signup: 'closed' })).resolves.toMatchObject({ signup: 'closed' });
    const audit = await server.api.admin.audit();
    expect(audit[0]).toMatchObject({ action: 'settings.update', actor: 'alice' });
    await server.api.admin.deleteUser(pending.id);
    expect(server.users.has(pending.id)).toBe(false);
  });

  it('is forbidden to a plain user, and refuses a broken user row', async () => {
    const server = new FakeServer();
    server.user = { id: 'u2', username: 'bob', role: 'user' };
    await expect(server.api.admin.users()).rejects.toMatchObject({ status: 403, code: 'forbidden' });
    const { api } = raw(json({ ...USER, status: 'frozen' }));
    await expect(api.admin.unban('u9')).rejects.toMatchObject({ code: 'bad_response' });
  });
});

describe('sharing and organizations', () => {
  it('shares a board with a person and a link', async () => {
    const server = new FakeServer();
    server.addBoard({ id: 'b1' });
    server.addUser({ id: 'u2', username: 'bob' });
    server.addUser({ id: 'u3', username: 'newbie', notReady: true });
    const member = await server.api.sharing.invite('b1', 'bob', 'viewer');
    expect(member).toMatchObject({ user: { id: 'u2' }, role: 'viewer' });
    await expect(server.api.sharing.invite('b1', 'bob', 'editor')).rejects.toMatchObject({ code: 'already_member' });
    await expect(server.api.sharing.invite('b1', 'newbie', 'editor')).rejects.toMatchObject({ code: 'not_ready' });
    await expect(server.api.sharing.invite('b1', 'ghost', 'editor')).rejects.toMatchObject({ code: 'user_not_found' });
    await expect(server.api.sharing.setRole('b1', 'u2', 'editor')).resolves.toMatchObject({ role: 'editor' });
    const link = await server.api.sharing.createLink('b1', 'viewer');
    expect(server.api.sharing.linkUrl(link.token)).toBe(`http://host/sub/#s/${link.token}`);
    const sharing = await server.api.sharing.get('b1');
    expect(sharing).toMatchObject({ you: 'owner', owner: { id: 'u1' }, outsideSharing: true });
    expect(sharing.members).toHaveLength(1);
    expect(sharing.links).toEqual([link]);
    await server.api.sharing.deleteLink('b1', link.id);
    await server.api.sharing.remove('b1', 'u2');
    await expect(server.api.sharing.get('b1')).resolves.toMatchObject({ members: [], links: [] });
  });

  it('joins through a link and keeps the higher role', async () => {
    const server = new FakeServer();
    server.addBoard({ id: 'b1' });
    const token = server.addLink('b1', 'editor');
    server.user = { id: 'u2', username: 'bob' };
    const meta = await server.api.sharing.join(token);
    expect(meta).toMatchObject({ id: 'b1', access: { role: 'editor', via: 'member' }, shared: true });
    expect(server.calls.at(-1)!.headers[LINK_HEADER]).toBe(token);
    await expect(server.api.listBoards()).resolves.toHaveLength(1);
    await expect(server.api.sharing.get('b1')).resolves.toMatchObject({ you: 'editor', members: [] });
    // Deleting the link removes the people who came through it, unless they are kept.
    server.signInAs('u1');
    const [linkId] = server.boards.get('b1')!.links.keys();
    await expect(server.api.sharing.get('b1')).resolves.toMatchObject({ members: [{ user: { id: 'u2' }, viaLink: linkId }] });
    const second = await server.api.sharing.createLink('b1', 'viewer');
    server.boards.get('b1')!.members.set('u3', { role: 'viewer', addedAt: 1, viaLink: second.id });
    server.addUser({ id: 'u3', username: 'carol' });
    await server.api.sharing.deleteLink('b1', second.id, { keepMembers: true });
    expect(server.calls.at(-1)!.query).toEqual({ members: 'keep' });
    await server.api.sharing.deleteLink('b1', linkId);
    expect(server.calls.at(-1)!.query).toEqual({});
    expect([...server.boards.get('b1')!.members.keys()]).toEqual(['u3']);
  });

  it('drops broken members, links and overrides from the sharing answer', async () => {
    const { api } = raw(
      json({
        you: 'owner',
        owner: PUB,
        members: [{ user: PUB, role: 'editor', addedAt: 1, viaLink: 'l1' }, { user: PUB, role: 'owner' }, { user: PUB, role: 'viewer', viaLink: 5 }],
        links: [
          { id: 'l1', role: 'viewer', token: 'abc_-1', createdAt: 2, openedAt: 3 },
          { id: 'l2', role: 'viewer', token: 'bad token' },
          { id: 'l3', role: 'viewer', token: 'new', createdAt: 2, openedAt: 0 },
          { id: 'l4', role: 'viewer', token: 'old', createdAt: 2 },
          { id: 'l5', role: 'viewer', token: 'odd', createdAt: 2, openedAt: 'today' },
        ],
        overrides: [{ user: PUB, access: 'view' }, { user: PUB, access: 'all' }],
        outsideSharing: false,
      }),
    );
    const s = await api.sharing.get('b1');
    expect([s.members.length, s.links.length, s.overrides.length, s.outsideSharing]).toEqual([2, 4, 1, false]);
    // 0 = not opened yet; without a time (an older server) it is not known, which is something else.
    expect(s.links.map((l) => l.openedAt)).toEqual([3, 0, null, null]);
    expect(s.members.map((m) => m.viaLink)).toEqual(['l1', null]);
  });

  it('runs an organization: invite, accept, policy, members, boards', async () => {
    const server = new FakeServer();
    server.addUser({ id: 'u2', username: 'bob' });
    const org = await server.api.orgs.create('Lab');
    expect(org).toMatchObject({ name: 'Lab', role: 'owner', status: 'active', members: 1, invitedBy: null });
    await expect(server.api.orgs.invite(org.id, 'bob', 'member')).resolves.toMatchObject({ status: 'invited' });
    server.signInAs('u2');
    await expect(server.api.orgs.list()).resolves.toMatchObject([{ id: org.id, status: 'invited', invitedBy: { username: 'alice' } }]);
    await expect(server.api.orgs.get(org.id)).rejects.toMatchObject({ status: 404 });
    await expect(server.api.orgs.accept(org.id)).resolves.toMatchObject({ status: 'active', members: 2 });
    await expect(server.api.orgs.update(org.id, { name: 'Mine' })).rejects.toMatchObject({ code: 'forbidden' });
    server.signInAs('u1');
    const policy = { defaultAccess: 'view', membersCreateBoards: false, outsideSharing: false, ai: { solve: false } } as const;
    const detail = await server.api.orgs.update(org.id, { policy });
    expect(detail.policy).toEqual(policy);
    expect(detail.aiAllowed).toEqual(['handwriting', 'annotate', 'figures']);
    await expect(server.api.orgs.updateMember(org.id, 'u2', { access: 'edit', ai: { figures: false } })).resolves.toMatchObject({
      access: 'edit',
      ai: { figures: false },
    });
    await expect(server.api.orgs.removeMember(org.id, 'u1')).rejects.toMatchObject({ code: 'owner' });
    const board = await server.api.createBoard('Shared', org.id);
    await server.api.sharing.setAccess(board.id, 'u2', 'none');
    server.signInAs('u2');
    await expect(server.api.listBoards()).resolves.toEqual([]);
    server.signInAs('u1');
    await expect(server.api.sharing.setOrg(board.id, null)).resolves.toMatchObject({ org: null });
    await server.api.orgs.removeMember(org.id, 'u2');
    await server.api.orgs.remove(org.id);
    await expect(server.api.orgs.list()).resolves.toEqual([]);
  });

  it('fills a broken policy with the defaults and drops unknown AI tools', async () => {
    const { api } = raw(
      json({
        org: { id: 'o1', name: 'Lab', role: 'member', status: 'active', members: 2, invitedBy: null },
        policy: { defaultAccess: 'all', ai: { solve: false, teleport: false, figures: 'no' } },
        members: [{ user: PUB, role: 'member', status: 'active', access: 'weird', ai: {}, joinedAt: 1 }, { user: PUB, role: 'king' }],
        aiAllowed: ['solve', 'teleport'],
      }),
    );
    const d = await api.orgs.get('o1');
    expect(d.policy).toEqual({ defaultAccess: 'edit', membersCreateBoards: true, outsideSharing: true, ai: { solve: false } });
    expect(d.members).toEqual([{ user: PUB, role: 'member', status: 'active', access: 'default', ai: {}, joinedAt: 1 }]);
    expect(d.aiAllowed).toEqual(['solve']);
  });
});

describe('pooled keys, tokens and LaTeX', () => {
  it('shares a key, sets grants and reads the pool', async () => {
    const server = new FakeServer();
    server.addUser({ id: 'u2', username: 'bob' });
    const org = server.addOrg({ id: 'o1' });
    org.members.set('u2', { role: 'member', status: 'active', access: 'default', ai: {}, invitedBy: 'u1', joinedAt: 1 });
    const limits = { dailyCents: 100, weeklyCents: null, monthlyCents: 2000 };
    const key = await server.api.keys.add('o1', { label: 'Lab key', apiKey: 'sk-ant-xyz-1234', limits });
    expect(key).toMatchObject({ label: 'Lab key', hint: '1234', mine: true, enabled: true, limits, you: { enabled: true, limits }, total: { day: 0 } });
    expect(JSON.stringify(key)).not.toContain('sk-ant');
    const grants = await server.api.keys.grants('o1', key.id);
    expect(grants.map((g) => [g.user.id, g.custom])).toEqual([['u1', false], ['u2', false]]);
    const own = { dailyCents: 5, weeklyCents: 10, monthlyCents: 20 };
    await expect(server.api.keys.setGrant('o1', key.id, 'u2', { enabled: true, limits: own })).resolves.toMatchObject({ custom: true, limits: own });
    await expect(server.api.keys.update('o1', key.id, { enabled: false })).resolves.toMatchObject({ enabled: false });
    await server.api.keys.update('o1', key.id, { enabled: true });
    server.signInAs('u2');
    const { keys, pool } = await server.api.keys.list('o1');
    expect(keys[0]).toMatchObject({ mine: false, total: null, you: { limits: own } });
    expect(pool).toMatchObject({ orgId: 'o1', keys: 1, limits: own, available: true });
    await expect(server.api.keys.pool('o1')).resolves.toEqual(pool);
    expect(server.calls.at(-1)!.query).toEqual({ org: 'o1' });
    await expect(server.api.keys.update('o1', key.id, { label: 'x' })).rejects.toMatchObject({ code: 'forbidden' });
  });

  it('never reads a broken limit as "no limit"', async () => {
    const pool = { orgId: 'o1', keys: 1, limits: { dailyCents: 'lots', weeklyCents: null, monthlyCents: null }, spent: {}, available: true, tools: [] };
    const { api } = raw(json(pool));
    await expect(api.keys.pool('o1')).rejects.toMatchObject({ code: 'bad_response' });
  });

  it('makes, lists and deletes access tokens', async () => {
    const server = new FakeServer();
    const made = await server.api.tokens.create('Claude desktop', 'write');
    expect(made.secret).toMatch(/^qwb_/);
    expect(made.token).toMatchObject({ name: 'Claude desktop', scope: 'write', lastUsed: 0 });
    await expect(server.api.tokens.list()).resolves.toEqual([made.token]);
    await server.api.tokens.remove(made.token.id);
    await expect(server.api.tokens.list()).resolves.toEqual([]);
    const { api } = raw(json({ token: made.token, secret: 'not-a-token' }));
    await expect(api.tokens.create('x', 'read')).rejects.toMatchObject({ code: 'bad_response' });
  });

  it('lists and disconnects apps that signed in', async () => {
    const grant = { id: 'a'.repeat(32), clientName: 'Claude', sentTo: 'claude.ai', scope: 'write', createdAt: 5, lastUsed: 0 };
    const { api, seen } = raw((_url, init) => (init.method === 'DELETE' ? new Response(null, { status: 204 }) : Response.json({ grants: [{ ...grant, extra: 1 }] })));
    await expect(api.connectedApps.list()).resolves.toEqual([grant]);
    await api.connectedApps.remove(grant.id);
    expect(seen.map((call) => [call.init.method, call.url])).toEqual([
      ['GET', 'http://host/sub/api/oauth/grants'],
      ['DELETE', `http://host/sub/api/oauth/grants/${grant.id}`],
    ]);
    // As with every list: an entry that is not what the contract says is left out.
    await expect(raw(json({ grants: [{ ...grant, scope: 'admin' }, grant] })).api.connectedApps.list()).resolves.toEqual([grant]);
    await expect(raw(json({})).api.connectedApps.list()).rejects.toMatchObject({ code: 'bad_response' });
  });

  it('compiles LaTeX to a PDF blob and reports TeX errors', async () => {
    const server = new FakeServer();
    const pdf = await server.api.latex('\\begin{tikzpicture}\\end{tikzpicture}');
    expect(pdf.type).toBe('application/pdf');
    expect(await pdf.text()).toBe(FAKE_PDF);
    const failed = await server.api.latex('\\fail').catch((e: unknown) => e);
    expect(failed).toMatchObject({ status: 422, code: 'latex_error' });
    expect(errorText(failed)).toBe('The figure did not compile: Undefined control sequence.');
    server.features.latex = false;
    await expect(server.api.latex('x')).rejects.toMatchObject({ code: 'latex_unavailable' });
    const { api } = raw(() => new Response('<html>'));
    await expect(api.latex('x')).rejects.toMatchObject({ code: 'bad_response' });
  });
});

describe('event stream parser', () => {
  const parse = (chunks: string[]): SseFrame[] => {
    const frames: SseFrame[] = [];
    const parser = createSseParser((f) => frames.push(f));
    for (const c of chunks) parser.push(c);
    parser.end();
    return frames;
  };
  const text = '\uFEFFevent: ops\ndata: {"a":1}\n\n: ping\n\ndata:no-space\ndata: two\r\n\r\nevent: x\rdata: y\r\rid: 5\nretry: 10\ndata\n\ndata: unfinished';
  const expected: SseFrame[] = [
    { event: 'ops', data: '{"a":1}' },
    { event: 'message', data: 'no-space\ntwo' },
    { event: 'x', data: 'y' },
    { event: 'message', data: '' },
  ];

  it('parses frames, comments, multi-line data and every line ending', () => {
    expect(parse([text])).toEqual(expected);
  });

  it('gives the same frames however the text is split', () => {
    expect(parse([...text])).toEqual(expected);
    for (let i = 1; i < text.length; i++) expect(parse([text.slice(0, i), text.slice(i)]), `split at ${i}`).toEqual(expected);
  });

  it('keeps a CR LF split across chunks as one line end', () => {
    expect(parse(['data: a\r', '\n\r', '\ndata: b\n\n'])).toEqual([{ event: 'message', data: 'a' }, { event: 'message', data: 'b' }]);
  });

  it('checks events against the contract', () => {
    const frame = (event: unknown, name = 'message'): SseFrame => ({ event: name, data: JSON.stringify(event) });
    const peer = { peer: 'p1', userId: 'u1', name: 'Alice', avatar: 0, color: '#123abc', canEdit: true };
    const key = '0123456789abcdef0123456789abcdef';
    expect(toLiveEvent(frame({ type: 'hello', epoch: 'e', seq: 0, resync: false, saved: 0, key, you: peer, peers: [peer, { peer: '' }] }))).toEqual({
      type: 'hello',
      epoch: 'e',
      seq: 0,
      resync: false,
      saved: 0,
      key,
      you: peer,
      peers: [peer],
    });
    expect(toLiveEvent(frame({ type: 'hello', epoch: 'e', seq: 0, resync: false, key, you: peer, peers: [] }))).toBeNull();
    // A hello without a peer key that could be one breaks the contract.
    expect(toLiveEvent(frame({ type: 'hello', epoch: 'e', seq: 0, resync: false, saved: 0, you: peer, peers: [] }))).toBeNull();
    expect(toLiveEvent(frame({ type: 'hello', epoch: 'e', seq: 0, resync: false, saved: 0, key: 'short', you: peer, peers: [] }))).toBeNull();
    const ops = [
      { t: 'put', el: { id: 'a', type: 'rect', x: 1 }, after: null },
      { t: 'put', el: { id: 'b', type: 'rect' } },
      { t: 'set', id: 'a', props: { x: 2, id: 'evil', type: 'text' }, unset: ['note', 'id'] },
      { t: 'del', id: 'b' },
      { t: 'move', id: 'a', after: 'b' },
      { t: 'move', id: 'b', after: null },
      { t: 'move', id: 'b' },
    ];
    const read = toLiveEvent(frame({ type: 'ops', seq: 3, from: 'p2', ops }));
    expect(read).toEqual({
      type: 'ops',
      seq: 3,
      from: 'p2',
      ops: [
        { t: 'put', el: { id: 'a', type: 'rect', x: 1 }, after: null },
        { t: 'put', el: { id: 'b', type: 'rect' } },
        { t: 'set', id: 'a', props: { x: 2 }, unset: ['note'] },
        { t: 'del', id: 'b' },
        { t: 'move', id: 'a', after: 'b' },
        { t: 'move', id: 'b', after: null },
        { t: 'move', id: 'b' },
      ],
    });
    expect(read && read !== 'skip' && read.type === 'ops' && 'after' in read.ops[1]).toBe(false);
    // One bad op spoils the batch: it is never applied in part.
    expect(toLiveEvent(frame({ type: 'ops', seq: 3, from: 'p2', ops: [...ops, { t: 'put', el: { id: 'bad id!', type: 'x' } }] }))).toBeNull();
    expect(toLiveEvent(frame({ type: 'ops', seq: 3, from: 'p2', ops: [{ t: 'order', ids: ['a'] }] }))).toBeNull();
    expect(toLiveEvent(frame({ type: 'ops', seq: 3, from: 'p2', ops: [{ t: 'set', id: 'a', props: {}, unset: [3] }] }))).toBeNull();
    expect(toLiveEvent(frame({ type: 'ack', seq: 4, batch: 'b1', ignored: ['x', 7, 'bad id!'] }))).toEqual({ type: 'ack', seq: 4, batch: 'b1', ignored: ['x'] });
    expect(toLiveEvent(frame({ type: 'ack', seq: 4, batch: 'bad id!', ignored: [] }))).toBeNull();
    expect(toLiveEvent(frame({ type: 'ack', seq: 4, batch: 'b1' }))).toBeNull();
    expect(toLiveEvent(frame({ type: 'saved', seq: 9 }))).toEqual({ type: 'saved', seq: 9 });
    expect(toLiveEvent(frame({ type: 'saved', seq: 1.5 }))).toBeNull();
    expect(toLiveEvent(frame({ type: 'asset', id: 'img1' }))).toEqual({ type: 'asset', id: 'img1' });
    expect(toLiveEvent(frame({ type: 'asset', id: '../x' }))).toBeNull();
    expect(toLiveEvent(frame({ type: 'ops', seq: -1, from: 'p2', ops: [] }))).toBeNull();
    expect(toLiveEvent(frame({ type: 'presence', peer: 'p1', cursor: [1, 2], selection: ['a', 5] }))).toEqual({
      type: 'presence',
      peer: 'p1',
      cursor: [1, 2],
      selection: ['a'],
    });
    expect(toLiveEvent(frame({ type: 'presence', peer: 'p1', cursor: [1, 'x'], selection: [] }))).toBeNull();
    expect(toLiveEvent(frame({ type: 'access', change: 'gone' }))).toEqual({ type: 'access', change: 'gone' });
    expect(toLiveEvent(frame({ type: 'access', change: 'other' }))).toBeNull();
    expect(toLiveEvent(frame({ seq: 1 }, 'bye'))).toEqual({ type: 'bye' });
    expect(toLiveEvent(frame({ type: 'cursor-v2' }))).toBe('skip');
    expect(toLiveEvent({ event: 'ops', data: '{broken' })).toBeNull();
    expect(toLiveEvent({ event: 'future', data: '{broken' })).toBe('skip');
  });
});

describe('live connection', () => {
  const PEER = 'peer-a';

  /** Connects and collects what arrives; `wait(n)` resolves once n events came. */
  function connect(api: Api, boardId: string, options: { epoch?: string; seq?: number; idleMs?: number; signal?: AbortSignal; peer?: string } = {}) {
    const events: LiveEvent[] = [];
    let waiting: { n: number; resolve: () => void } | null = null;
    const closes: LiveCloseReason[] = [];
    const conn = api.live.connect(boardId, {
      peer: options.peer ?? PEER,
      epoch: options.epoch ?? 'e-b1',
      seq: options.seq ?? 0,
      idleMs: options.idleMs,
      signal: options.signal,
      onEvent: (e) => {
        events.push(e);
        if (waiting && events.length >= waiting.n) waiting.resolve();
      },
      onClose: (r) => closes.push(r),
    });
    const wait = (n: number) =>
      new Promise<void>((resolve) => {
        if (events.length >= n) resolve();
        else waiting = { n, resolve };
      });
    return { conn, events, closes, wait };
  }

  it('says hello, relays other people’s ops and acknowledges its own on the stream', async () => {
    const server = new FakeServer();
    server.addBoard({ id: 'b1', shared: true, data: { document: { elements: [] }, prefs: {}, theme: 'light' } });
    const c = connect(server.api, 'b1');
    await c.wait(1);
    expect(c.events[0]).toMatchObject({ type: 'hello', epoch: 'e-b1', seq: 0, resync: false, saved: 0, you: { peer: PEER, name: 'alice', canEdit: true } });
    expect(server.calls.at(-1)!.query).toEqual({ peer: PEER, epoch: 'e-b1', seq: '0' });

    const batch = { id: 'batch1', peer: PEER, epoch: 'e-b1', ops: [{ t: 'put' as const, el: { id: 'r1', type: 'rect' } }], assetIds: ['img'] };
    const key = (c.events[0] as Extract<LiveEvent, { type: 'hello' }>).key;
    const ack = await server.api.live.sendOps('b1', batch, key);
    expect(ack).toEqual({ seq: 1, missingAssets: ['img'], ignored: [] });
    expect(server.calls.at(-1)!.body).toEqual(batch);
    // The key goes in a header, never in the body or the address.
    expect(server.calls.at(-1)!.headers[LIVE_KEY_HEADER]).toBe(key);
    expect(JSON.stringify(server.calls.map((call) => [call.path, call.query, call.body]))).not.toContain(key);
    // The same batch again (its answer got lost) is answered the same and applied once.
    await expect(server.api.live.sendOps('b1', batch, key)).resolves.toEqual(ack);
    const seq = server.remoteOps('b1', [{ t: 'set', id: 'r1', props: { x: 5 } }, { t: 'set', id: 'gone', props: { x: 1 } }]);
    await c.wait(5);
    expect(c.events.slice(1)).toEqual([
      { type: 'ack', seq: 1, batch: 'batch1', ignored: [] },
      { type: 'saved', seq: 1 },
      { type: 'ops', seq, from: 'other-peer', ops: [{ t: 'set', id: 'r1', props: { x: 5 } }, { t: 'set', id: 'gone', props: { x: 1 } }] },
      { type: 'saved', seq },
    ]);
    expect((server.boards.get('b1')!.data as { document: { elements: unknown[] } }).document.elements).toEqual([{ id: 'r1', type: 'rect', x: 5 }]);

    server.open('b1')[0].end();
    await expect(c.conn.closed).resolves.toEqual({ kind: 'ended' });
    expect(c.closes).toEqual([{ kind: 'ended' }]);
  });

  it('replays what a reconnecting client missed, or asks it to load again', async () => {
    const server = new FakeServer();
    server.addBoard({ id: 'b1', shared: true });
    server.remoteOps('b1', [{ t: 'put', el: { id: 'a', type: 'rect' } }]);
    server.remoteOps('b1', [{ t: 'put', el: { id: 'b', type: 'rect' } }]);
    const back = connect(server.api, 'b1', { seq: 1 });
    await back.wait(2);
    expect(back.events.map((e) => [e.type, 'seq' in e ? e.seq : null])).toEqual([['hello', 2], ['ops', 2]]);
    // Its own batches come back as 'ack'.
    const key = (back.events[0] as Extract<LiveEvent, { type: 'hello' }>).key;
    await server.api.live.sendOps('b1', { id: 'mine', peer: PEER, epoch: 'e-b1', ops: [] }, key);
    back.conn.close();
    await back.conn.closed;
    const again = connect(server.api, 'b1', { seq: 2 });
    await again.wait(2);
    expect(again.events[1]).toEqual({ type: 'ack', seq: 3, batch: 'mine', ignored: [] });
    again.conn.close();
    back.conn.close();
    await expect(back.conn.closed).resolves.toEqual({ kind: 'aborted' });
    const stale = connect(server.api, 'b1', { epoch: 'old' });
    await stale.wait(1);
    expect(stale.events[0]).toMatchObject({ type: 'hello', resync: true });
    stale.conn.close();
  });

  it('refuses posts of viewers, stale epochs and unknown peers', async () => {
    const server = new FakeServer();
    server.addBoard({ id: 'b1', shared: true });
    const batch = { id: 'x1', peer: PEER, epoch: 'e-b1', ops: [] };
    await expect(server.api.live.sendOps('b1', batch, '')).rejects.toMatchObject({ status: 409, code: 'unknown_peer' });
    const c = connect(server.api, 'b1');
    await c.wait(1);
    const key = (c.events[0] as Extract<LiveEvent, { type: 'hello' }>).key;
    await expect(server.api.live.sendOps('b1', { ...batch, epoch: 'old' }, key)).rejects.toMatchObject({ code: 'stale_epoch' });
    // The holder's own principal without the stream's key: someone else has the peer.
    await expect(server.api.live.sendOps('b1', batch, '')).rejects.toMatchObject({ status: 409, code: 'peer_taken' });
    const token = server.addLink('b1', 'viewer');
    server.user = null;
    const guest = server.client({ linkToken: token });
    // Another principal may not take a peer id that is in use.
    const thief = connect(guest, 'b1');
    await expect(thief.conn.closed).resolves.toMatchObject({ kind: 'failed', error: { status: 409, code: 'peer_taken' } });
    const g = connect(guest, 'b1', { peer: 'peer-g' });
    await g.wait(1);
    expect(g.events[0]).toMatchObject({ type: 'hello', you: { name: 'Guest', userId: '', canEdit: false } });
    const gkey = (g.events[0] as Extract<LiveEvent, { type: 'hello' }>).key;
    await expect(guest.live.sendOps('b1', { ...batch, peer: 'peer-g' }, gkey)).rejects.toMatchObject({ status: 403, code: 'read_only' });
    await guest.live.sendPresence('b1', { peer: 'peer-g', cursor: [1, 2], selection: ['a'] }, gkey);
    expect(server.presence).toHaveLength(1);
    c.conn.close();
    g.conn.close();
  });

  it('ends with the access change when the person is removed', async () => {
    const server = new FakeServer();
    server.addBoard({ id: 'b1' });
    server.addUser({ id: 'u2', username: 'bob' });
    await server.api.sharing.invite('b1', 'bob', 'editor');
    server.signInAs('u2');
    const c = connect(server.api, 'b1');
    await c.wait(1);
    server.drop('b1', { userId: 'u2' }, 'gone');
    await expect(c.conn.closed).resolves.toEqual({ kind: 'ended' });
    expect(c.events.at(-1)).toEqual({ type: 'access', change: 'gone' });
  });

  it('fails on a frame that breaks the contract, and ignores unknown ones', async () => {
    const server = new FakeServer();
    server.addBoard({ id: 'b1', shared: true });
    const c = connect(server.api, 'b1');
    await c.wait(1);
    const stream = server.open('b1')[0];
    stream.raw('event: future\ndata: {"type":"future"}\n\n');
    stream.comment();
    stream.raw('event: ops\ndata: {"type":"ops","seq":"x"}\n\n');
    const reason = await c.conn.closed;
    expect(reason).toMatchObject({ kind: 'failed', error: { code: 'bad_response' } });
    expect(c.events).toHaveLength(1);
    expect(stream.closed).toBe(true);
  });

  it('reports a refused connection and an answer that is no event stream', async () => {
    const server = new FakeServer();
    const c = connect(server.api, 'nope');
    await expect(c.conn.closed).resolves.toMatchObject({ kind: 'failed', error: { status: 404, code: 'not_found' } });
    const { api } = raw(json({ hello: 1 }));
    await expect(connect(api, 'b1').conn.closed).resolves.toMatchObject({ kind: 'failed', error: { code: 'bad_response' } });
    const offline = raw(() => {
      throw new TypeError('offline');
    });
    await expect(connect(offline.api, 'b1').conn.closed).resolves.toMatchObject({ kind: 'failed', error: { status: 0, code: 'network' } });
  });

  it('reads bytes split anywhere, even inside a character', async () => {
    const hello = { type: 'hello', epoch: 'é', seq: 0, resync: false, saved: 0, key: '0123456789abcdef0123456789abcdef', you: { peer: 'p', userId: '', name: 'Zoë', avatar: 0, color: '#000000', canEdit: false }, peers: [] };
    const bytes = new TextEncoder().encode(`: hi\n\nevent: hello\ndata: ${JSON.stringify(hello)}\n\nevent: meta\ndata: {"type":"meta",\ndata: "name":"Ünïcode"}\n\n`);
    const { api } = raw(
      () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              for (let i = 0; i < bytes.length; i += 3) controller.enqueue(bytes.slice(i, i + 3));
              controller.close();
            },
          }),
          { headers: { 'content-type': 'text/event-stream' } },
        ),
    );
    const c = connect(api, 'b1');
    await expect(c.conn.closed).resolves.toEqual({ kind: 'ended' });
    expect(c.events).toEqual([hello, { type: 'meta', name: 'Ünïcode' }]);
  });

  it('gives up on a stream that goes quiet', async () => {
    const server = new FakeServer();
    server.addBoard({ id: 'b1', shared: true });
    server.liveHello = false;
    const c = connect(server.api, 'b1', { idleMs: 30 });
    await expect(c.conn.closed).resolves.toMatchObject({ kind: 'failed', error: { status: 0, code: 'network' } });
    expect(server.open('b1')).toEqual([]);
  });

  it('stops when the signal aborts, also before it started', async () => {
    const server = new FakeServer();
    server.addBoard({ id: 'b1', shared: true });
    const controller = new AbortController();
    const c = connect(server.api, 'b1', { signal: controller.signal });
    await c.wait(1);
    controller.abort();
    await expect(c.conn.closed).resolves.toEqual({ kind: 'aborted' });
    expect(c.closes).toHaveLength(1);
    const early = connect(server.api, 'b1', { signal: controller.signal });
    await expect(early.conn.closed).resolves.toEqual({ kind: 'aborted' });
    expect(server.open('b1')).toEqual([]);
  });

  it('refuses PUT of a board while people have it open live', async () => {
    const server = new FakeServer();
    server.addBoard({ id: 'b1', shared: true });
    const c = connect(server.api, 'b1');
    await c.wait(1);
    await expect(server.api.saveBoard('b1', JSON.stringify({ version: 0, data: {}, assetIds: [] }))).rejects.toMatchObject({ status: 409, code: 'shared' });
    c.conn.close();
    await c.conn.closed;
    // Shared: never saved whole, connections or not.
    await expect(server.api.saveBoard('b1', JSON.stringify({ version: 0, data: {}, assetIds: [] }))).rejects.toMatchObject({ status: 409, code: 'shared' });
    server.addBoard({ id: 'mine' });
    await expect(server.api.saveBoard('mine', JSON.stringify({ version: 0, data: {}, assetIds: [] }))).resolves.toMatchObject({ version: 1 });
  });
});
