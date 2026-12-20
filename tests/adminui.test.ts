// The Admin section's DOM-free parts: search and sort of people, storage use,
// which actions a row offers, the overview after a change, the sign-up form's
// validation, refusals and audit sentences, and the store with a fake client.
import { describe, expect, it, vi } from 'vitest';
import type { AdminOverview, AdminUser, ServerSettings } from '../server/protocol-admin';
import type { AdminClient } from '../src/account/api-admin';
import {
  activeAdminCount,
  adjustStats,
  auditLine,
  biggestUser,
  fold,
  formatWhen,
  matchesQuery,
  parseWholeNumber,
  peopleCount,
  personActions,
  reduce,
  refusalText,
  settingsPatch,
  settingsSummary,
  sortPeople,
  storageUse,
  visiblePeople,
} from '../src/account/sections/admin-model';
import { createAdminStore, type AdminEvent } from '../src/account/sections/admin-store';

const GB = 1024 ** 3;
const MB = 1024 ** 2;

function person(id: string, over: Partial<AdminUser> = {}): AdminUser {
  return {
    id,
    username: id,
    displayName: '',
    avatar: 0,
    role: 'user',
    status: 'active',
    createdAt: 1_700_000_000_000,
    lastSeen: 0,
    storageBytes: 0,
    quotaBytes: null,
    boards: 0,
    banReason: '',
    ...over,
  };
}

const SETTINGS: ServerSettings = { signup: 'open', maxUsers: 20, defaultQuotaBytes: 2 * GB };

function overviewOf(users: readonly AdminUser[]): AdminOverview {
  return {
    settings: SETTINGS,
    stats: {
      users: users.length,
      pending: users.filter((u) => u.status === 'pending').length,
      banned: users.filter((u) => u.status === 'banned').length,
      boards: users.reduce((n, u) => n + u.boards, 0),
      orgs: 1,
      storageBytes: users.reduce((n, u) => n + u.storageBytes, 0),
      databaseBytes: 5 * MB,
      liveConnections: 2,
    },
  };
}

describe('search and sort', () => {
  const ada = person('ada', { displayName: 'Ada Lovelace', storageBytes: 3 * GB, lastSeen: 10 });
  const zoe = person('zoe', { displayName: 'Zoë Brown', storageBytes: 5 * MB, lastSeen: 30 });
  const bob = person('bob', { storageBytes: 3 * GB, lastSeen: 0 });

  it('folds case and accents', () => {
    expect(fold('  Zoë ')).toBe('zoe');
  });

  it('matches every word in the name or username, with or without @', () => {
    expect(matchesQuery(zoe, 'zoe')).toBe(true);
    expect(matchesQuery(zoe, 'BROWN zo')).toBe(true);
    expect(matchesQuery(ada, '@ada')).toBe(true);
    expect(matchesQuery(ada, 'ada smith')).toBe(false);
    expect(matchesQuery(ada, '   ')).toBe(true);
  });

  it('sorts by storage (most first, ties by name), by name, and by last seen (never last)', () => {
    expect(sortPeople([zoe, bob, ada], 'storage').map((u) => u.id)).toEqual(['ada', 'bob', 'zoe']);
    expect(sortPeople([zoe, bob, ada], 'name').map((u) => u.id)).toEqual(['ada', 'bob', 'zoe']);
    expect(sortPeople([ada, bob, zoe], 'seen').map((u) => u.id)).toEqual(['zoe', 'ada', 'bob']);
  });

  it('does not change the list it is given', () => {
    const list = [zoe, ada];
    sortPeople(list, 'name');
    expect(list.map((u) => u.id)).toEqual(['zoe', 'ada']);
  });

  it('filters then sorts, and counts', () => {
    expect(visiblePeople([zoe, bob, ada], { query: 'o', sort: 'storage' }).map((u) => u.id)).toEqual(['ada', 'bob', 'zoe']);
    expect(visiblePeople([zoe, bob, ada], { query: 'brown', sort: 'name' }).map((u) => u.id)).toEqual(['zoe']);
    expect(visiblePeople([], { query: '', sort: 'name' })).toEqual([]);
    expect(peopleCount(1, 1)).toBe('1 person');
    expect(peopleCount(3, 12)).toBe('3 of 12 people');
  });

  it('handles 200 people', () => {
    const many = Array.from({ length: 200 }, (_, i) => person(`u${i}`, { storageBytes: (i * 7919) % 1000 }));
    const sorted = sortPeople(many, 'storage');
    expect(sorted).toHaveLength(200);
    for (let i = 1; i < sorted.length; i++) expect(sorted[i - 1]!.storageBytes).toBeGreaterThanOrEqual(sorted[i]!.storageBytes);
    expect(biggestUser(many)?.storageBytes).toBe(sorted[0]!.storageBytes);
  });

  it('finds who stores the most, or nobody', () => {
    expect(biggestUser([zoe, ada])?.id).toBe('ada');
    expect(biggestUser([person('x')])).toBeNull();
  });
});

describe('storage use', () => {
  it('measures against the default unless they have their own limit', () => {
    const def = storageUse({ storageBytes: 512 * MB, quotaBytes: null }, 2 * GB);
    expect(def).toMatchObject({ limit: 2 * GB, own: false, ratio: 0.25, level: 'ok', text: '512 MB of 2 GB' });
    expect(def.spoken).toBe('512 MB of 2 GB, 25%');
    const own = storageUse({ storageBytes: 9 * GB, quotaBytes: 10 * GB }, 2 * GB);
    expect(own).toMatchObject({ limit: 10 * GB, own: true, level: 'near' });
    expect(own.spoken).toContain('own limit');
  });

  it('is full at the limit and above it, and a limit of 0 fits nothing', () => {
    expect(storageUse({ storageBytes: 3 * GB, quotaBytes: 2 * GB }, null)).toMatchObject({ ratio: 1, level: 'full' });
    expect(storageUse({ storageBytes: 0, quotaBytes: 0 }, 2 * GB)).toMatchObject({ ratio: 1, level: 'full', text: '0 bytes of 0 bytes' });
  });

  it('says "under 1%" for a little, and only the size while the default is unknown', () => {
    expect(storageUse({ storageBytes: 1000, quotaBytes: null }, 2 * GB).spoken).toContain('under 1%');
    expect(storageUse({ storageBytes: 5 * MB, quotaBytes: null }, null)).toMatchObject({ limit: null, text: '5 MB' });
  });
});

describe('row actions', () => {
  const me = 'me';
  it('offers approve and deny for someone waiting', () => {
    expect(personActions(person('p', { status: 'pending' }), me, 1).actions).toEqual(['approve', 'deny']);
  });

  it('offers the full set for an active user, and "back to default" only with an own limit', () => {
    expect(personActions(person('u'), me, 1).actions).toEqual(['make-admin', 'quota', 'signout', 'ban', 'delete']);
    expect(personActions(person('u', { quotaBytes: GB }), me, 1).actions).toContain('quota-default');
  });

  it('offers remove admin for another admin while there are others', () => {
    const other = person('a2', { role: 'admin' });
    expect(personActions(other, me, 2).actions).toEqual(['remove-admin', 'quota', 'signout', 'ban', 'delete']);
  });

  it('withholds ban, delete and demotion from the only admin and says why', () => {
    const only = person('a2', { role: 'admin' });
    const got = personActions(only, me, 1);
    expect(got.actions).not.toContain('ban');
    expect(got.actions).not.toContain('delete');
    expect(got.actions).not.toContain('remove-admin');
    expect(got.withheld).toMatch(/only admin/);
  });

  it('offers unban (not ban) for a banned person', () => {
    expect(personActions(person('b', { status: 'banned' }), me, 1).actions).toEqual(['unban', 'quota', 'delete']);
  });

  it('never offers ban, delete or demotion on the admin’s own row, and says why', () => {
    const mine = person(me, { role: 'admin' });
    const got = personActions(mine, me, 2);
    expect(got.actions).toEqual(['quota']);
    expect(got.withheld).toMatch(/This is you/);
    expect(personActions(mine, me, 1).withheld).toMatch(/only admin/);
  });

  it('counts active admins only', () => {
    expect(activeAdminCount([person('a', { role: 'admin' }), person('b', { role: 'admin', status: 'banned' }), person('c')])).toBe(1);
  });
});

describe('refusals', () => {
  it('puts the guards in plain words', () => {
    expect(refusalText('self', 'ban', 'Ada')).toBe('You cannot ban your own account.');
    expect(refusalText('self', 'delete', 'Ada')).toMatch(/Danger zone/);
    expect(refusalText('last_admin', 'remove-admin', 'Ada')).toBe('Ada is the only admin of this server. Make someone else an admin first.');
    expect(refusalText('wrong_state', 'approve', 'Ada')).toMatch(/no longer waiting/);
    expect(refusalText('wrong_state', 'unban', 'Ada')).toMatch(/not banned/);
    expect(refusalText('not_found', 'ban', 'Ada')).toMatch(/no longer exists/);
    expect(refusalText('network', 'ban', 'Ada')).toBeNull();
  });
});

describe('the overview after a change', () => {
  const users = [person('p', { status: 'pending' }), person('u', { boards: 3, storageBytes: 100 }), person('b', { status: 'banned', boards: 1, storageBytes: 50 })];
  const ov = overviewOf(users);

  it('moves the counts when someone is approved, banned, unbanned or deleted', () => {
    expect(adjustStats(ov.stats, users[0]!, { ...users[0]!, status: 'active' })).toMatchObject({ users: 3, pending: 0 });
    expect(adjustStats(ov.stats, users[1]!, { ...users[1]!, status: 'banned' })).toMatchObject({ banned: 2 });
    expect(adjustStats(ov.stats, users[2]!, { ...users[2]!, status: 'active' })).toMatchObject({ banned: 0 });
    expect(adjustStats(ov.stats, users[1]!, null)).toMatchObject({ users: 2, boards: 1, storageBytes: 50 });
  });

  it('reduces changes into the state', () => {
    let state = reduce({ users: null, overview: null }, { kind: 'users', users });
    state = reduce(state, { kind: 'overview', overview: ov });
    state = reduce(state, { kind: 'user', user: { ...users[0]!, status: 'active' } });
    expect(state.users?.find((u) => u.id === 'p')?.status).toBe('active');
    expect(state.overview?.stats.pending).toBe(0);
    state = reduce(state, { kind: 'removed', userId: 'u' });
    expect(state.users?.map((u) => u.id)).toEqual(['p', 'b']);
    expect(state.overview?.stats.users).toBe(2);
    // Removing someone unknown changes nothing.
    expect(reduce(state, { kind: 'removed', userId: 'nobody' })).toBe(state);
    state = reduce(state, { kind: 'settings', settings: { ...SETTINGS, maxUsers: 3 } });
    expect(state.overview?.settings.maxUsers).toBe(3);
  });
});

describe('sign-up settings', () => {
  it('reads a whole number of accounts', () => {
    expect(parseWholeNumber(' 30 ')).toEqual({ kind: 'value', value: 30 });
    expect(parseWholeNumber('1,000')).toEqual({ kind: 'value', value: 1000 });
    expect(parseWholeNumber('0')).toEqual({ kind: 'value', value: 0 });
    expect(parseWholeNumber('')).toMatchObject({ kind: 'invalid' });
    expect(parseWholeNumber('-3')).toMatchObject({ kind: 'invalid' });
    expect(parseWholeNumber('2e3')).toMatchObject({ kind: 'invalid' });
    expect(parseWholeNumber('99999999999999999999')).toMatchObject({ kind: 'invalid', reason: 'That number is too large.' });
  });

  it('sends only what changed', () => {
    expect(settingsPatch(SETTINGS, SETTINGS)).toBeNull();
    expect(settingsPatch(SETTINGS, { ...SETTINGS, signup: 'approval', maxUsers: 30 })).toEqual({ signup: 'approval', maxUsers: 30 });
  });

  it('says the stored settings in one line', () => {
    expect(settingsSummary({ signup: 'approval', maxUsers: 30, defaultQuotaBytes: 5 * GB })).toBe('Requires approval, up to 30 accounts, 5 GB each.');
    expect(settingsSummary({ signup: 'closed', maxUsers: 1, defaultQuotaBytes: 0 })).toBe('Closed, up to 1 account, 0 bytes each.');
  });
});

describe('when and audit sentences', () => {
  it('says today, yesterday or the day, with the time', () => {
    const now = new Date(2026, 2, 12, 18, 0).getTime();
    expect(formatWhen(new Date(2026, 2, 12, 14, 5).getTime(), now, 'en-GB')).toBe('Today at 14:05');
    expect(formatWhen(new Date(2026, 2, 11, 9, 12).getTime(), now, 'en-GB')).toBe('Yesterday at 9:12');
    expect(formatWhen(new Date(2026, 0, 2, 9, 12).getTime(), now, 'en-GB')).toBe('2 January 2026 at 9:12');
    expect(formatWhen(0, now)).toBe('');
  });

  const names = (u: string): string => ({ ada: 'Ada', bob: 'Bob' })[u] ?? u;
  const line = (action: string, target = 'bob', detail = '', actor = 'ada'): string => auditLine({ at: 1, actor, action, target, detail }, names).text;

  it('writes who did what to whom', () => {
    expect(line('user.approve')).toBe('Ada approved Bob’s account.');
    expect(line('user.deny')).toBe('Ada turned down Bob’s request for an account.');
    expect(line('user.ban', 'bob', 'spam')).toBe('Ada banned Bob. Reason: “spam”');
    expect(line('user.ban')).toBe('Ada banned Bob.');
    expect(line('user.unban')).toBe('Ada unbanned Bob.');
    expect(line('user.role', 'bob', 'admin')).toBe('Ada made Bob an admin.');
    expect(line('user.role', 'bob', 'user')).toBe('Ada removed Bob as an admin.');
    expect(line('user.quota', 'bob', String(5 * GB))).toBe('Ada set Bob’s storage limit to 5 GB.');
    expect(line('user.quota', 'bob', 'default')).toBe('Ada set Bob’s storage limit back to the server default.');
    expect(line('user.signout')).toBe('Ada signed Bob out everywhere.');
    expect(line('user.delete', 'carl')).toBe('Ada deleted carl’s account.');
    expect(line('user.register_pending', 'carl', '', 'carl')).toBe('carl asked for an account.');
    expect(line('admin.first', 'ada', '', 'ada')).toBe('Ada made the first account on this server and became its admin.');
    expect(line('admin.listed', 'bob', '', 'server')).toMatch(/^Bob became an admin/);
  });

  it('writes setting changes with the old and new value', () => {
    expect(line('settings.update', 'signup', 'open -> approval')).toBe('Ada set sign-up to requires approval (it was open).');
    expect(line('settings.update', 'maxUsers', '20 -> 30')).toBe('Ada set the account limit to 30 (it was 20).');
    expect(line('settings.update', 'defaultQuotaBytes', `${2 * GB} -> ${5 * GB}`)).toBe('Ada set the default storage per person to 5 GB (it was 2 GB).');
  });

  it('falls back to the code for an action it does not know', () => {
    expect(auditLine({ at: 1, actor: 'ada', action: 'org.delete', target: '', detail: '' }, names)).toEqual({ kind: 'other', text: 'Ada: org.delete.' });
  });
});

// ------------------------------------------------------------------ the store

class Failure extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message = '',
  ) {
    super(message);
  }
}

function fakeAdmin(initial: AdminUser[]): AdminClient & { users: ReturnType<typeof vi.fn>; calls: string[] } {
  let users = [...initial];
  const calls: string[] = [];
  const find = (id: string): AdminUser => {
    const u = users.find((x) => x.id === id);
    if (!u) throw new Failure(404, 'not_found', 'There is no such user.');
    return u;
  };
  const change = (id: string, patch: Partial<AdminUser>): AdminUser => {
    const next = { ...find(id), ...patch };
    users = users.map((u) => (u.id === id ? next : u));
    return next;
  };
  const client = {
    calls,
    overview: vi.fn(async () => overviewOf(users)),
    updateSettings: vi.fn(async (patch: Partial<ServerSettings>) => ({ ...SETTINGS, ...patch })),
    users: vi.fn(async () => [...users]),
    approve: async (id: string) => {
      calls.push(`approve ${id}`);
      if (find(id).status !== 'pending') throw new Failure(409, 'wrong_state');
      return change(id, { status: 'active' });
    },
    deny: async (id: string) => {
      calls.push(`deny ${id}`);
      find(id);
      users = users.filter((u) => u.id !== id);
    },
    ban: async (id: string, reason?: string) => {
      calls.push(`ban ${id} ${reason ?? '-'}`);
      if (id === 'me') throw new Failure(409, 'self');
      return change(id, { status: 'banned', banReason: reason ?? '' });
    },
    unban: async (id: string) => change(id, { status: 'active', banReason: '' }),
    setRole: async (id: string, role: 'user' | 'admin') => change(id, { role }),
    setQuota: async (id: string, quotaBytes: number | null) => change(id, { quotaBytes }),
    signOut: async (id: string) => {
      calls.push(`signout ${id}`);
      find(id);
    },
    deleteUser: async (id: string) => {
      calls.push(`delete ${id}`);
      find(id);
      users = users.filter((u) => u.id !== id);
    },
    audit: async () => [],
  };
  return client as unknown as AdminClient & { users: ReturnType<typeof vi.fn>; calls: string[] };
}

const flush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

describe('the admin store', () => {
  const people = (): AdminUser[] => [
    person('me', { role: 'admin' }),
    person('p', { status: 'pending' }),
    person('u', { displayName: 'Uma', boards: 2, storageBytes: 300 }),
  ];
  const make = (api: AdminClient, failed: (err: unknown) => boolean = () => false) =>
    createAdminStore({ api, failed, describe: (err) => (err instanceof Error ? err.message || 'Something went wrong.' : 'Something went wrong.'), okFor: 20 });

  it('asks for the people once and shares the answer', async () => {
    const api = fakeAdmin(people());
    const store = make(api);
    const [a, b] = await Promise.all([store.users(), store.users()]);
    expect(a).toBe(b);
    expect(api.users).toHaveBeenCalledTimes(1);
    expect(store.state.users).toHaveLength(3);
  });

  it('approves: updates the row and the figures at once, then the server’s figures', async () => {
    const api = fakeAdmin(people());
    const store = make(api);
    await Promise.all([store.users(), store.overview()]);
    const events: AdminEvent['kind'][] = [];
    store.subscribe((e) => events.push(e.kind));
    const result = await store.run(store.state.users!.find((u) => u.id === 'p')!, { kind: 'approve' });
    expect(result).toEqual({ ok: true });
    expect(store.state.users!.find((u) => u.id === 'p')?.status).toBe('active');
    expect(store.state.overview?.stats.pending).toBe(0);
    expect(store.note('p')).toEqual({ text: 'Approved. They can sign in now.', tone: 'ok' });
    expect(events).toContain('users');
    expect(events).toContain('row');
    expect(store.auditStale).toBe(true);
    await flush();
    expect(api.overview).toHaveBeenCalledTimes(2);
    // The "it worked" line goes away by itself.
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(store.note('p')).toBeNull();
    store.dispose();
  });

  it('removes a denied or deleted person and says so once', async () => {
    const api = fakeAdmin(people());
    const store = make(api);
    await Promise.all([store.users(), store.overview()]);
    const notices: string[] = [];
    store.subscribe((e) => {
      if (e.kind === 'notice') notices.push(e.text);
    });
    await store.run(store.state.users!.find((u) => u.id === 'u')!, { kind: 'delete' });
    expect(store.state.users!.map((u) => u.id)).toEqual(['me', 'p']);
    expect(store.state.overview?.stats).toMatchObject({ users: 2, boards: 0, storageBytes: 0 });
    expect(notices).toEqual(['Deleted Uma’s account.']);
    store.dispose();
  });

  it('shows a refusal under the name, or only returns it in a dialog', async () => {
    const api = fakeAdmin(people());
    const store = make(api);
    await store.users();
    const me = store.state.users!.find((u) => u.id === 'me')!;
    const shown = await store.run(me, { kind: 'ban', reason: '' });
    expect(shown).toEqual({ ok: false, message: 'You cannot ban your own account.' });
    expect(store.note('me')).toEqual({ text: 'You cannot ban your own account.', tone: 'problem' });
    const quiet = await store.run(me, { kind: 'ban', reason: 'x' }, { quiet: true });
    expect(quiet.ok).toBe(false);
    expect(store.note('me')).toBeNull();
    store.dispose();
  });

  it('sends a ban reason only when there is one', async () => {
    const api = fakeAdmin(people());
    const store = make(api);
    await store.users();
    const uma = store.state.users!.find((u) => u.id === 'u')!;
    await store.run(uma, { kind: 'ban', reason: '' });
    await store.run(uma, { kind: 'ban', reason: 'spam' });
    expect(api.calls).toEqual(['ban u -', 'ban u spam']);
    expect(store.state.users!.find((u) => u.id === 'u')?.banReason).toBe('spam');
    store.dispose();
  });

  it('brings the list up to date after wrong_state, and drops someone who is gone', async () => {
    const api = fakeAdmin(people());
    const store = make(api);
    await store.users();
    const uma = store.state.users!.find((u) => u.id === 'u')!;
    const refused = await store.run(uma, { kind: 'approve' });
    expect(refused).toEqual({ ok: false, message: 'Uma is no longer waiting for approval. The list has been brought up to date.' });
    await flush();
    expect(api.users).toHaveBeenCalledTimes(2);
    const ghost = person('ghost');
    const gone = await store.run(ghost, { kind: 'signout' });
    expect(gone).toEqual({ ok: false, message: 'ghost’s account no longer exists.' });
    store.dispose();
  });

  it('does nothing more when the session has ended', async () => {
    const api = fakeAdmin(people());
    const ended = new Failure(401, 'unauthenticated');
    api.approve = async () => {
      throw ended;
    };
    const store = make(api, (err) => err === ended);
    await store.users();
    const result = await store.run(store.state.users!.find((u) => u.id === 'p')!, { kind: 'approve' });
    expect(result).toEqual({ ok: false, message: '' });
    expect(store.note('p')).toBeNull();
    store.dispose();
  });

  it('saves settings into the overview and redraws the rows', async () => {
    const api = fakeAdmin(people());
    const store = make(api);
    await store.overview();
    const kinds: string[] = [];
    store.subscribe((e) => kinds.push(e.kind));
    const answer = await store.saveSettings({ defaultQuotaBytes: 5 * GB });
    expect(answer.defaultQuotaBytes).toBe(5 * GB);
    expect(store.state.overview?.settings.defaultQuotaBytes).toBe(5 * GB);
    expect(kinds).toEqual(['overview', 'users']);
    store.dispose();
  });

  it('lets a failed load be tried again', async () => {
    const api = fakeAdmin(people());
    api.users.mockRejectedValueOnce(new Failure(0, 'network'));
    const store = make(api);
    await expect(store.users()).rejects.toBeInstanceOf(Failure);
    await expect(store.users()).resolves.toHaveLength(3);
    store.dispose();
  });
});
