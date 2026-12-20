import { describe, expect, it, vi } from 'vitest';
import { BOARD_NAME_MAX, type BoardAccessInfo, type BoardMeta, type PublicUser } from '../server/protocol';
import { ApiFailure, type Api } from '../src/account/api';
import { accountBackend, toHomeBoard } from '../src/home/backends';
import {
  cardActions,
  copyName,
  exactTime,
  groupBoards,
  groupKey,
  isMine,
  matchesSearch,
  mayManage,
  relativeTime,
  searchTerms,
  sortBoards,
  toSortOrder,
  viewOnly,
  type CardHooks,
  type HomeBoard,
  type HomePerson,
} from '../src/home/boardlist';

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

const OWNER: BoardAccessInfo = { role: 'owner', manage: true, via: 'owner' };
const EDITOR: BoardAccessInfo = { role: 'editor', manage: false, via: 'member' };
const VIEWER: BoardAccessInfo = { role: 'viewer', manage: false, via: 'member' };
const ORG_MEMBER: BoardAccessInfo = { role: 'editor', manage: false, via: 'org' };
const ORG_VIEWER: BoardAccessInfo = { role: 'viewer', manage: false, via: 'org' };
const ORG_ADMIN: BoardAccessInfo = { role: 'editor', manage: true, via: 'org' };
const BY_LINK: BoardAccessInfo = { role: 'viewer', manage: false, via: 'link' };

const dana: HomePerson = { id: 'u-dana', username: 'dana', displayName: 'Dana Kim', avatar: 0, avatarUrl: null };
const acme = { id: 'o-acme', name: 'Acme' };
const lab = { id: 'o-lab', name: 'Physics lab' };

const board = (id: string, extra: Partial<HomeBoard> = {}): HomeBoard => ({ id, name: id, updatedAt: 1, ...extra });
const ids = (boards: readonly HomeBoard[]): string[] => boards.map((b) => b.id);

/** One board of every kind of access the server reports. */
const shapes = {
  local: board('local'),
  own: board('own', { access: OWNER, shared: false }),
  ownShared: board('ownShared', { access: OWNER, shared: true }),
  editor: board('editor', { access: EDITOR, owner: dana, shared: true }),
  viewer: board('viewer', { access: VIEWER, owner: dana, shared: true }),
  byLink: board('byLink', { access: BY_LINK, owner: dana, shared: true }),
  ownInOrg: board('ownInOrg', { access: OWNER, org: acme, shared: true }),
  orgMember: board('orgMember', { access: ORG_MEMBER, owner: dana, org: acme, shared: true }),
  orgViewer: board('orgViewer', { access: ORG_VIEWER, owner: dana, org: acme, shared: true }),
  orgAdmin: board('orgAdmin', { access: ORG_ADMIN, owner: dana, org: acme, shared: true }),
  guestInOrg: board('guestInOrg', { access: EDITOR, owner: dana, org: lab, shared: true }),
} satisfies Record<string, HomeBoard>;

describe('whose board it is', () => {
  it('a board without sharing fields (this browser) is the user\u2019s own, to manage and to edit', () => {
    expect(isMine(shapes.local)).toBe(true);
    expect(mayManage(shapes.local)).toBe(true);
    expect(viewOnly(shapes.local)).toBe(false);
  });

  it('follows the access the server reports', () => {
    expect(isMine(shapes.own)).toBe(true);
    expect(isMine(shapes.editor)).toBe(false);
    expect(isMine(shapes.orgAdmin)).toBe(false);
    expect(mayManage(shapes.editor)).toBe(false);
    expect(mayManage(shapes.orgAdmin)).toBe(true);
    expect(viewOnly(shapes.viewer)).toBe(true);
    expect(viewOnly(shapes.orgViewer)).toBe(true);
    expect(viewOnly(shapes.editor)).toBe(false);
  });
});

describe('groups', () => {
  it('puts a board with its organization when the user is there as owner or through the organization', () => {
    expect(groupKey(shapes.local)).toBe('mine');
    expect(groupKey(shapes.own)).toBe('mine');
    expect(groupKey(shapes.ownShared)).toBe('mine');
    expect(groupKey(shapes.editor)).toBe('shared');
    expect(groupKey(shapes.viewer)).toBe('shared');
    expect(groupKey(shapes.byLink)).toBe('shared');
    expect(groupKey(shapes.ownInOrg)).toBe('org:o-acme');
    expect(groupKey(shapes.orgMember)).toBe('org:o-acme');
    expect(groupKey(shapes.orgAdmin)).toBe('org:o-acme');
    // Invited by name to one board of an organization they are not in.
    expect(groupKey(shapes.guestInOrg)).toBe('shared');
  });

  it('lists the user\u2019s own first, then shared, then organizations by name', () => {
    const zeta = board('z', { access: ORG_MEMBER, owner: dana, org: { id: 'o-1', name: 'Zeta' }, shared: true });
    const groups = groupBoards([zeta, ...Object.values(shapes)], 'recent');
    expect(groups.map((g) => [g.key, g.kind, g.title])).toEqual([
      ['mine', 'mine', 'My boards'],
      ['shared', 'shared', 'Shared with me'],
      ['org:o-acme', 'org', 'Acme'],
      ['org:o-1', 'org', 'Zeta'],
    ]);
    expect(ids(groups[0].boards).sort()).toEqual(['local', 'own', 'ownShared']);
    expect(ids(groups[1].boards).sort()).toEqual(['byLink', 'editor', 'guestInOrg', 'viewer']);
    expect(ids(groups[2].boards).sort()).toEqual(['orgAdmin', 'orgMember', 'orgViewer', 'ownInOrg']);
    expect(ids(groups[3].boards)).toEqual(['z']);
  });

  it('keeps "My boards" when it is empty and leaves the other empty groups out', () => {
    expect(groupBoards([], 'recent')).toEqual([{ key: 'mine', kind: 'mine', title: 'My boards', boards: [] }]);
    const groups = groupBoards([shapes.orgMember], 'recent');
    expect(groups.map((g) => g.key)).toEqual(['mine', 'org:o-acme']);
    expect(groups[0].boards).toEqual([]);
  });

  it('sorts inside every group and names an organization without a name', () => {
    const a = board('a', { name: 'Beta', updatedAt: 10, access: ORG_MEMBER, owner: dana, org: { id: 'o-x', name: '  ' } });
    const b = board('b', { name: 'Alpha', updatedAt: 5, access: ORG_MEMBER, owner: dana, org: { id: 'o-x', name: '  ' } });
    expect(ids(groupBoards([b, a], 'recent')[1].boards)).toEqual(['a', 'b']);
    expect(ids(groupBoards([a, b], 'name')[1].boards)).toEqual(['b', 'a']);
    expect(groupBoards([a], 'name')[1].title).toBe('Organization');
  });

  it('two organizations of one name stay apart, in a fixed order', () => {
    const one = board('one', { access: ORG_MEMBER, owner: dana, org: { id: 'o-b', name: 'Lab' } });
    const two = board('two', { access: ORG_MEMBER, owner: dana, org: { id: 'o-a', name: 'Lab' } });
    expect(groupBoards([one, two], 'recent').map((g) => g.key)).toEqual(['mine', 'org:o-a', 'org:o-b']);
    expect(groupBoards([two, one], 'recent').map((g) => g.key)).toEqual(['mine', 'org:o-a', 'org:o-b']);
  });
});

describe('sorting', () => {
  const list = [
    board('1', { name: 'Lecture 10', updatedAt: 300 }),
    board('2', { name: 'lecture 2', updatedAt: 100 }),
    board('3', { name: 'Algebra', updatedAt: 200 }),
    board('4', { name: 'Zoo', updatedAt: 0 }),
  ];

  it('recent: newest first, a board never edited last', () => {
    expect(ids(sortBoards(list, 'recent'))).toEqual(['1', '3', '2', '4']);
  });

  it('name: without regard to case, numbers by value', () => {
    expect(ids(sortBoards(list, 'name'))).toEqual(['3', '2', '1', '4']);
  });

  it('breaks ties by the other order, then the id, and leaves its input alone', () => {
    const same = [board('b', { name: 'Same', updatedAt: 5 }), board('a', { name: 'Same', updatedAt: 5 }), board('c', { name: 'Same', updatedAt: 9 })];
    const before = ids(same);
    expect(ids(sortBoards(same, 'name'))).toEqual(['c', 'a', 'b']);
    expect(ids(sortBoards(same, 'recent'))).toEqual(['c', 'a', 'b']);
    const timed = [board('x', { name: 'Beta', updatedAt: 5 }), board('y', { name: 'Alpha', updatedAt: 5 })];
    expect(ids(sortBoards(timed, 'recent'))).toEqual(['y', 'x']);
    expect(ids(same)).toEqual(before);
  });

  it('reads a stored order, falling back to recent', () => {
    expect(toSortOrder('name')).toBe('name');
    expect(toSortOrder('recent')).toBe('recent');
    expect(toSortOrder(null)).toBe('recent');
    expect(toSortOrder('size')).toBe('recent');
  });
});

describe('search', () => {
  it('splits a query into folded words', () => {
    expect(searchTerms('')).toEqual([]);
    expect(searchTerms('   ')).toEqual([]);
    expect(searchTerms('  Fourier   SERIES ')).toEqual(['fourier', 'series']);
    expect(searchTerms('R\u00e9sum\u00e9')).toEqual(['resume']);
  });

  it('matches every word, anywhere in the name, in any order', () => {
    const b = { name: 'Lecture 12: Fourier series' };
    expect(matchesSearch(b, [])).toBe(true);
    expect(matchesSearch(b, searchTerms('fourier'))).toBe(true);
    expect(matchesSearch(b, searchTerms('SERIES lect'))).toBe(true);
    expect(matchesSearch(b, searchTerms('12'))).toBe(true);
    expect(matchesSearch(b, searchTerms('fourier laplace'))).toBe(false);
    expect(matchesSearch(b, searchTerms('lecture13'))).toBe(false);
  });

  it('ignores case and accents on both sides', () => {
    expect(matchesSearch({ name: 'R\u00e9sum\u00e9 d\u2019alg\u00e8bre' }, searchTerms('resume ALGEBRE'))).toBe(true);
    expect(matchesSearch({ name: 'Resume' }, searchTerms('r\u00e9sum\u00e9'))).toBe(true);
    expect(matchesSearch({ name: '\u30ce\u30fc\u30c8 3' }, searchTerms('\u30ce\u30fc\u30c8'))).toBe(true);
  });
});

describe('relative time', () => {
  const now = new Date(2026, 5, 15, 12, 0, 0).getTime();
  const ago = (ms: number): string => relativeTime(now - ms, now);

  it('says how long ago in the words people use', () => {
    expect(ago(0)).toBe('Just now');
    expect(ago(59_000)).toBe('Just now');
    expect(ago(MIN)).toBe('1 minute ago');
    expect(ago(2 * MIN + 30_000)).toBe('2 minutes ago');
    expect(ago(59 * MIN + 59_000)).toBe('59 minutes ago');
    expect(ago(HOUR)).toBe('1 hour ago');
    expect(ago(2 * HOUR + 59 * MIN)).toBe('2 hours ago');
    expect(ago(11 * HOUR + 59 * MIN)).toBe('11 hours ago');
    // Noon now: 23 hours ago was yesterday.
    expect(ago(23 * HOUR + 59 * MIN)).toBe('Yesterday');
    expect(ago(DAY)).toBe('Yesterday');
    expect(ago(DAY + 11 * HOUR)).toBe('Yesterday');
    expect(ago(2 * DAY)).toBe('2 days ago');
    expect(ago(6 * DAY + 11 * HOUR)).toBe('6 days ago');
  });

  it('counts calendar days, as the dates elsewhere do', () => {
    const at = (d: number, h: number, m = 0) => new Date(2026, 11, d, h, m).getTime();
    // Monday 23:00 on Wednesday 08:00: two days ago, not yesterday.
    expect(relativeTime(at(14, 23), at(16, 8))).toBe('2 days ago');
    // Yesterday evening, early this morning: yesterday, not "10 hours ago".
    expect(relativeTime(at(15, 21), at(16, 7))).toBe('Yesterday');
    // Under an hour reads in minutes, even over midnight.
    expect(relativeTime(at(15, 23, 50), at(16, 0, 10))).toBe('20 minutes ago');
    expect(relativeTime(at(16, 1), at(16, 23))).toBe('22 hours ago');
  });

  it('gives the date from a week on, with the year when it is another one', () => {
    const lastWeek = now - 7 * DAY;
    expect(relativeTime(lastWeek, now)).toBe(new Date(lastWeek).toLocaleDateString(undefined, { month: 'short', day: 'numeric' }));
    const lastYear = new Date(2025, 10, 13, 9, 0, 0).getTime();
    const text = relativeTime(lastYear, now);
    expect(text).toBe(new Date(lastYear).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' }));
    expect(text).toContain('2025');
  });

  it('treats an unknown time and a time in the future calmly', () => {
    expect(relativeTime(0, now)).toBe('Not edited yet');
    expect(relativeTime(Number.NaN, now)).toBe('Not edited yet');
    expect(relativeTime(-5, now)).toBe('Not edited yet');
    expect(relativeTime(now + 5 * MIN, now)).toBe('Just now');
  });

  it('moves on as the clock does', () => {
    const then = now - 59 * MIN - 40_000;
    expect(relativeTime(then, now)).toBe('59 minutes ago');
    expect(relativeTime(then, now + 30_000)).toBe('1 hour ago');
  });

  it('has an exact time for the tooltip, or none', () => {
    expect(exactTime(0)).toBe('');
    expect(exactTime(now)).not.toBe('');
  });
});

describe('what a card offers', () => {
  const all: CardHooks = { share: true, duplicate: true, leave: true };
  const none: CardHooks = { share: false, duplicate: false, leave: false };

  it('a board of this browser: open, rename, delete, and a copy when the backend makes copies', () => {
    expect(cardActions(shapes.local, none)).toEqual(['open', 'rename', 'delete']);
    expect(cardActions(shapes.local, { ...none, duplicate: true })).toEqual(['open', 'rename', 'duplicate', 'delete']);
  });

  it('the owner manages the board and cannot leave it', () => {
    expect(cardActions(shapes.own, all)).toEqual(['open', 'rename', 'share', 'duplicate', 'delete']);
    expect(cardActions(shapes.ownShared, all)).toEqual(['open', 'rename', 'share', 'duplicate', 'delete']);
    expect(cardActions(shapes.ownInOrg, all)).toEqual(['open', 'rename', 'share', 'duplicate', 'delete']);
  });

  it('somebody invited to the board may leave it, and nothing more than open and copy', () => {
    expect(cardActions(shapes.editor, all)).toEqual(['open', 'duplicate', 'leave']);
    expect(cardActions(shapes.viewer, all)).toEqual(['open', 'duplicate', 'leave']);
    expect(cardActions(shapes.guestInOrg, all)).toEqual(['open', 'duplicate', 'leave']);
  });

  it('access through an organization or a link is not left board by board', () => {
    expect(cardActions(shapes.orgMember, all)).toEqual(['open', 'duplicate']);
    expect(cardActions(shapes.orgViewer, all)).toEqual(['open', 'duplicate']);
    expect(cardActions(shapes.byLink, all)).toEqual(['open', 'duplicate']);
  });

  it('an organization\u2019s admin manages a board that is not theirs', () => {
    expect(cardActions(shapes.orgAdmin, all)).toEqual(['open', 'rename', 'share', 'duplicate', 'delete']);
  });

  it('offers nothing the backend has no hook for', () => {
    expect(cardActions(shapes.own, none)).toEqual(['open', 'rename', 'delete']);
    expect(cardActions(shapes.orgAdmin, none)).toEqual(['open', 'rename', 'delete']);
    expect(cardActions(shapes.editor, none)).toEqual(['open']);
    expect(cardActions(shapes.editor, { ...none, leave: true })).toEqual(['open', 'leave']);
    expect(cardActions(shapes.own, { ...none, share: true })).toEqual(['open', 'rename', 'share', 'delete']);
    // A hook alone gives no right: sharing needs "manage".
    expect(cardActions(shapes.viewer, { ...none, share: true })).toEqual(['open']);
  });

  it('always starts with open', () => {
    for (const shape of Object.values(shapes)) {
      expect(cardActions(shape, all)[0]).toBe('open');
      expect(cardActions(shape, none)[0]).toBe('open');
    }
  });
});

describe('the name of a copy', () => {
  it('adds "copy", then a number, until the name is free', () => {
    expect(copyName('Physics', ['Physics'])).toBe('Physics copy');
    expect(copyName('Physics', ['Physics', 'Physics copy'])).toBe('Physics copy 2');
    expect(copyName('Physics', ['Physics copy', 'Physics copy 2'])).toBe('Physics copy 3');
    expect(copyName('  Physics  ', [])).toBe('Physics copy');
  });

  it('stays within the length a board name may have', () => {
    const long = 'x'.repeat(BOARD_NAME_MAX);
    const first = copyName(long, []);
    expect(first).toHaveLength(BOARD_NAME_MAX);
    expect(first.endsWith(' copy')).toBe(true);
    const second = copyName(long, [first]);
    expect(second).toHaveLength(BOARD_NAME_MAX);
    expect(second.endsWith(' copy 2')).toBe(true);
  });
});

// ------------------------------------------------------------------ the account's boards

const me: PublicUser = { id: 'u-me', username: 'alice', displayName: 'Alice', avatar: 0 };
const danaUser: PublicUser = { id: 'u-dana', username: 'dana', displayName: 'Dana Kim', avatar: 3 };
/** `withOthers` follows `shared` unless the test says otherwise (a board that is only live for an agent's token). */
const meta = (id: string, extra: Partial<BoardMeta> = {}): BoardMeta => {
  const base = { id, name: id, updatedAt: 5, version: 1, access: OWNER, owner: me, org: null, shared: false, ...extra };
  return { ...base, withOthers: extra.withOthers ?? base.shared };
};

describe('a board of the account, as the home page shows it', () => {
  const url = (user: PublicUser): string | null => (user.avatar > 0 ? `/avatars/${user.id}?v=${user.avatar}` : null);

  it('names the owner only when it is somebody else', () => {
    expect(toHomeBoard(meta('a'), url)).toEqual({ id: 'a', name: 'a', updatedAt: 5, access: OWNER, shared: false });
    // Live only because the owner has a write access token: nobody else can open it, so the card does not say Shared.
    expect(toHomeBoard(meta('agent', { shared: true, withOthers: false }), url)).toMatchObject({ id: 'agent', shared: false });
    expect(toHomeBoard(meta('b', { access: VIEWER, owner: danaUser, shared: true }), url)).toEqual({
      id: 'b',
      name: 'b',
      updatedAt: 5,
      access: VIEWER,
      shared: true,
      owner: { id: 'u-dana', username: 'dana', displayName: 'Dana Kim', avatar: 3, avatarUrl: '/avatars/u-dana?v=3' },
    });
  });

  it('carries the organization, and ends up in the right group with the right actions', () => {
    const mine = toHomeBoard(meta('mine', { org: acme, shared: true }), url);
    const theirs = toHomeBoard(meta('theirs', { access: ORG_ADMIN, owner: danaUser, org: acme, shared: true }), url);
    const invited = toHomeBoard(meta('invited', { access: EDITOR, owner: danaUser, shared: true }), url);
    expect(mine.org).toEqual(acme);
    expect(mine.owner).toBeUndefined();
    expect(groupBoards([mine, theirs, invited], 'name').map((g) => [g.key, ids(g.boards)])).toEqual([
      ['mine', []],
      ['shared', ['invited']],
      ['org:o-acme', ['mine', 'theirs']],
    ]);
    const hooks: CardHooks = { share: true, duplicate: true, leave: true };
    expect(cardActions(theirs, hooks)).toEqual(['open', 'rename', 'share', 'duplicate', 'delete']);
    expect(cardActions(invited, hooks)).toEqual(['open', 'duplicate', 'leave']);
  });
});

describe('the account backend of the home page', () => {
  const fake = (over: Record<string, unknown> = {}) => {
    const api = {
      listBoards: vi.fn(async () => [meta('a'), meta('b', { access: EDITOR, owner: danaUser, shared: true })]),
      avatarUrl: vi.fn((user: PublicUser) => (user.avatar > 0 ? `/pic/${user.id}` : null)),
      createBoard: vi.fn(async (name: string, orgId?: string) => meta('new', { name, org: orgId ? acme : null, shared: !!orgId })),
      saveBoard: vi.fn(async () => ({ version: 2 })),
      sharing: { remove: vi.fn(async () => undefined) },
      orgs: { list: vi.fn(async () => []), get: vi.fn() },
      ...over,
    };
    const backend = accountBackend({ api: api as unknown as Api, user: me, theme: () => 'dark', sameUser: async () => true });
    return { api, backend };
  };

  it('lists the boards with what the server says about them', async () => {
    const { backend } = fake();
    const boards = await backend.list();
    expect(boards.map((b) => [b.id, b.access?.role, b.owner?.avatarUrl])).toEqual([
      ['a', 'owner', undefined],
      ['b', 'editor', '/pic/u-dana'],
    ]);
  });

  it('makes a board where it is asked to; a shared one is not saved whole', async () => {
    const { api, backend } = fake();
    expect(await backend.create('Plan')).toBe('new');
    expect(api.createBoard).toHaveBeenLastCalledWith('Plan', undefined);
    expect(api.saveBoard).toHaveBeenCalledTimes(1);
    await backend.create('Plan', null);
    expect(api.createBoard).toHaveBeenLastCalledWith('Plan', undefined);
    expect(api.saveBoard).toHaveBeenCalledTimes(2);
    await backend.create('Plan', 'o-acme');
    expect(api.createBoard).toHaveBeenLastCalledWith('Plan', 'o-acme');
    expect(api.saveBoard).toHaveBeenCalledTimes(2);
  });

  it('leaves a board by removing the user from it; already gone is fine', async () => {
    const { api, backend } = fake();
    await backend.leave?.('b');
    expect(api.sharing.remove).toHaveBeenCalledWith('b', 'u-me');
    const gone = fake({ sharing: { remove: vi.fn(async () => Promise.reject(new ApiFailure(404, 'not_found', 'gone'))) } });
    await expect(gone.backend.leave?.('b')).resolves.toBeUndefined();
    const refused = fake({ sharing: { remove: vi.fn(async () => Promise.reject(new ApiFailure(403, 'forbidden', 'no'))) } });
    await expect(refused.backend.leave?.('b')).rejects.toBeInstanceOf(ApiFailure);
  });

  it('offers the organizations the user may make boards in', async () => {
    const org = (id: string, role: string, status = 'active') => ({ id, name: id.toUpperCase(), role, status, members: 3, invitedBy: null });
    const get = vi.fn(async (id: string) => {
      if (id === 'closed') return { policy: { membersCreateBoards: false } };
      if (id === 'broken') throw new ApiFailure(500, 'error', 'no');
      return { policy: { membersCreateBoards: true } };
    });
    const list = vi.fn(async () => [
      org('owned', 'owner'),
      org('admin', 'admin'),
      org('open', 'member'),
      org('closed', 'member'),
      org('broken', 'member'),
      org('invited', 'admin', 'invited'),
    ]);
    const { backend } = fake({ orgs: { list, get } });
    expect(await backend.destinations?.()).toEqual([
      { id: null, name: 'My boards' },
      { id: 'owned', name: 'OWNED' },
      { id: 'admin', name: 'ADMIN' },
      { id: 'open', name: 'OPEN' },
    ]);
    // Only plain members need the organization's rules looked up.
    expect(get.mock.calls.map((c) => c[0]).sort()).toEqual(['broken', 'closed', 'open']);
  });

  it('offers no choice when there are no organizations or they cannot be read', async () => {
    expect(await fake().backend.destinations?.()).toEqual([{ id: null, name: 'My boards' }]);
    const failing = fake({ orgs: { list: vi.fn(async () => Promise.reject(new ApiFailure(0, 'network', 'offline'))), get: vi.fn() } });
    expect(await failing.backend.destinations?.()).toEqual([{ id: null, name: 'My boards' }]);
  });

  it('tells "could not be reached" from other failures', () => {
    const { backend } = fake();
    expect(backend.offline?.(new ApiFailure(0, 'network', ''))).toBe(true);
    expect(backend.offline?.(new ApiFailure(500, 'error', ''))).toBe(false);
    expect(backend.offline?.(new Error('x'))).toBe(false);
  });
});
