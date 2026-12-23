// The Share dialog's and share links' decisions (src/collab/share-logic.ts, sharelink.ts) for QuickWBTests/ShareGoldenTests.swift.
import './transformimports.mjs';
import './serverimports.mjs';
import { writeFixture } from './lib.mjs';
const { ApiFailure } = await import('../../../../src/account/api.ts');
const { BoardLoadError } = await import('../../../../src/account/load.ts');
const S = await import('../../../../src/collab/share-logic.ts');
const L = await import('../../../../src/collab/sharelink.ts');

const user = (id, username, displayName = '') => ({ id, username, displayName, avatar: 0 });
const people = [
  user('u-ada', 'ada', 'Ada Lovelace'), user('u-bob', 'bob'), user('u-cy', 'cyr', 'Cyrus'), user('u-dee', 'dee', 'deirdre'),
  user('u-zoe', 'zoe.k', 'Zoë Müller'), user('u-sam1', 'zed', 'Sam'), user('u-sam2', 'amy', 'sam'), user('u-sp', 'plain', '   '), user('u-ang', 'angstrom', 'Ångström'),
];
const member = (u, role = 'editor', viaLink = null) => ({ user: u, role, addedAt: 1, viaLink });
const link = (id, role, createdAt, openedAt = null) => ({ id, role, token: `tok${id}`, createdAt, openedAt });
const [ada, bob, cy, dee, zoe, zed, amy, plain, ang] = people;
const sharing = (patch = {}) => ({ you: 'owner', owner: ada, members: [], links: [], overrides: [], outsideSharing: true, ...patch });
const roles = ['owner', 'editor', 'viewer'];
const orgA = { id: 'o-a', name: 'Physics lab' };
const orgB = { id: 'o-b', name: 'Æon club' };
const policy = (defaultAccess, outsideSharing = true, membersCreateBoards = true) => ({ defaultAccess, outsideSharing, membersCreateBoards, ai: {} });

const DAY = 86_400_000;
const NOW = Date.UTC(2026, 11, 22, 12);
const words = {
  roles: roles.map((r) => [r, S.roleLabel(r), S.youCanText(r)]),
  options: S.ROLE_OPTIONS,
  links: ['editor', 'viewer'].map((r) => [r, S.linkTitle(r), L.guestLabel(r)]),
  counts: [0, 1, 2, 20].map((n) => [n, S.people(n)]),
  // Times under 30 days ago only: from then on the text is a date of the place and its time zone.
  linkDetails: [0, 1, 3].flatMap((joined) =>
    [null, 0, NOW, NOW - DAY, NOW - 9 * DAY].flatMap((openedAt) => [0, NOW - 10 * DAY].map((at) => [joined, openedAt, at, S.linkDetail(link('l', 'viewer', at, openedAt), joined, NOW)])),
  ),
  now: NOW,
  names: people.map((p) => [p, S.nameOf(p), S.storageOwner(p, 'u-ada'), S.linksNote(p, 'u-ada')]),
  access: S.ACCESS_ORDER.flatMap((a) => ['none', 'view', 'edit'].map((f) => [a, f, S.accessLabel(a, f)])),
  via: ['owner', 'member', 'org', 'link'].flatMap((v) => [null, orgA].map((o) => [v, o, S.viaText(v, o), S.canLeave(v)])),
  live: S.LIVE_NOTICE,
  delay: S.LOOKUP_DELAY_MS,
  filterFrom: S.EXCEPTION_FILTER_FROM,
};

const actions = ['load', 'lookup', 'invite', 'role', 'remove', 'leave', 'link', 'unlink', 'move', 'access'];
const codes = [
  [409, 'not_ready'], [409, 'already_member'], [404, 'user_not_found'], [403, 'forbidden'], [409, 'limit'], [429, 'rate_limited'], [404, 'not_found'],
  [0, 'network'], [500, 'error'], [401, 'unauthenticated'], [409, 'too_many'], [200, 'bad_response'],
];
const errors = codes.flatMap(([status, code]) =>
  ['', 'The server says so.'].map((message) => {
    const err = new ApiFailure(status, code, message);
    return { status, code, message, stale: S.isStale(err), texts: actions.map((a) => S.shareErrorText(err, a)), problem: L.shareProblem(err), guest: L.joinFallsBack(err) };
  }),
);
const other = {
  plain: actions.map((a) => S.shareErrorText(new Error('boom'), a)),
  noToken: L.shareProblem(L.NO_TOKEN),
  nothing: L.shareProblem(undefined),
  load: L.shareProblem(new BoardLoadError('The saved board is damaged and cannot be read.')),
};

const some = [member(cy), member(zoe, 'viewer', 'l1'), member(bob), member(zed), member(dee, 'viewer', 'l2'), member(amy), member(plain), member(ang, 'editor', 'l1')];
const links = [link('l1', 'viewer', 5), link('l2', 'editor', 9), link('l3', 'editor', 2), link('l4', 'viewer', 5), link('l5', 'viewer', 1)];
const full = sharing({ members: some, links, overrides: [{ user: bob, access: 'none' }, { user: cy, access: 'edit' }] });
const orders = { members: S.sortMembers(some).map((m) => m.user.id), links: S.sortLinks(links).map((l) => l.id) };
const changes = {
  from: full,
  withMember: S.withMember(full, member(bob, 'viewer')),
  withNew: S.withMember(sharing(), member(bob, 'viewer')),
  withRole: S.withRole(full, bob.id, 'viewer'),
  withRoleOfNobody: S.withRole(full, 'nobody', 'viewer'),
  withoutMember: S.withoutMember(full, bob.id),
  withLink: S.withLink(full, link('l2', 'editor', 40)),
  withoutLink: S.withoutLink(full, 'l1', false),
  withoutLinkKept: S.withoutLink(full, 'l1', true),
  withOverride: S.withOverride(full, bob, 'view'),
  withNewOverride: S.withOverride(full, zoe, 'edit'),
  withoutOverride: S.withOverride(full, cy, 'default'),
  joined: links.map((l) => S.joinedThrough(full, l.id)),
  overrides: people.map((p) => S.overrideOf(full, p.id)),
  shared: [full, sharing(), sharing({ members: [member(bob)] }), sharing({ links: [links[0]] })].flatMap((s) =>
    [null, orgA].map((o) => [S.isShared(s, o), S.becameShared(false, s, o), S.becameShared(true, s, o)]),
  ),
};

const ctx = { meId: ada.id, ownerId: dee.id, members: [member(bob), member(cy, 'viewer')] };
const describe = (s) => ({ state: s, note: S.inviteNote(s), can: S.canInvite(s), looks: S.needsLookup(s) });
const typed = ['', '  ', '@', '@@', 'a', 'ab', 'abc', '@abc', ' @a.b-c_d ', 'a b', 'é', 'ab!', 'x'.repeat(32), 'x'.repeat(33), '-_.', 'ada\n', '\u00a0bob\ufeff', 'abé'].map((t) => [t, describe(S.inviteTyped(t))]);
const answers = [ada, bob, cy, dee, zoe].map((u) => ({ user: u }));
answers.push({ error: [404, 'user_not_found'] }, { error: [404, 'not_found'] }, { error: [429, 'rate_limited'] }, { error: [0, 'network'] });
const answered = ['Bob', 'bobby', ''].flatMap((text) =>
  ['bob', 'BOB'].flatMap((name) =>
    answers.map((a) => {
      const got = S.inviteAnswered(S.inviteTyped(text), name, a.error ? { error: new ApiFailure(a.error[0], a.error[1], '') } : a, ctx);
      return [text, name, a, describe(got), describe(S.inviteRecheck(got, { ...ctx, members: [member(zoe, 'viewer')] }))];
    }),
  ),
);

const org = (id, name, role = 'owner', status = 'active') => ({ id, name, role, status, members: 2, invitedBy: null });
const orgs = [org('o-b', 'Æon club'), org('o-a', 'Physics lab'), org('o-c', 'chess', 'member'), org('o-d', 'Biology', 'member'), org('o-e', 'Drama', 'member'), org('o-f', 'aaa', 'admin', 'invited'), org('o-g', 'zebra', 'admin'), org('o-h', 'Écoles')];
const policies = { 'o-c': policy('edit'), 'o-d': policy('edit', true, false) };
const moves = {
  orgs,
  policies,
  targets: [null, orgA, orgB].map((c) => [c, S.moveTargets(orgs, c, (id) => policies[id] ?? null).map((o) => o.id)]),
  labels: [null, orgA, orgB].flatMap((t) => [null, orgA].map((c) => [t, c, S.moveLabel(t, c)])),
  sentences: [null, orgB].flatMap((t) =>
    [null, orgA].flatMap((c) =>
      [null, policy('edit'), policy('view', false), policy('none', false)].flatMap((p) => [false, true].map((outside) => [t, c, p, outside, S.moveSentence(t, c, p, outside)])),
    ),
  ),
};
const orgMember = (u, role = 'member', status = 'active', access = 'default') => ({ user: u, role, status, access, ai: {}, joinedAt: 1 });
const detail = (role, p) => ({
  org: org('o-a', 'Physics lab', role), policy: p, aiAllowed: [], ownerBanned: false,
  members: [orgMember(ada, 'owner'), orgMember(zoe), orgMember(cy, 'member', 'active', 'none'), orgMember(bob, 'member', 'active', 'view'), orgMember(dee, 'admin'), orgMember(zed, 'member', 'invited'), orgMember(ang), orgMember(amy)],
});
const exceptions = [];
for (const d of [detail('owner', policy('edit')), detail('member', policy('none', false)), detail('admin', policy('view'))]) {
  for (const s of [full, { ...full, outsideSharing: false }]) {
    const rows = S.exceptionRows(d, s, 'u-ang');
    exceptions.push({
      detail: d, outside: s.outsideSharing, rows,
      filters: ['', '@', ' @zo', 'ZOE', 'muller', 'll', 'amy', 'x'].map((q) => [q, S.filterRows(rows, q).map((r) => r.user.id)]),
      may: [ada.id, 'u-ang'].map((me) => S.mayEditExceptions(d, me, 'u-ang')),
      paused: [...S.pausedMembers(s, d)],
    });
  }
}

const states = ['saved', 'saving', 'retrying', 'signedout', 'conflict', 'gone', 'toolarge', 'failed'];
const guests = {
  notes: [true, false].flatMap((a) => ['open', 'approval', 'closed', undefined].map((m) => [a, m ?? null, L.guestSignInNote(a, m)])),
  status: states.flatMap((status) =>
    ['', 'Cannot reach the server.'].flatMap((message) =>
      [true, false].flatMap((mayEdit) => [true, false].map((unsaved) => [{ status, message, mayEdit, unsaved }, L.guestStatusView({ status, message, mayEdit, unsaved })])),
    ),
  ),
};

writeFixture('share', { words, actions, errors, other, orders, changes, typed, ctx, answered, moves, exceptions, guests });
