// The logic of the Organizations and Admin sections of the account page: account/sections/org-logic.ts,
// org-keys-model.ts and admin-model.ts, over every case that matters and seeded random ones.
import { registerHooks } from 'node:module';
import './serverimports.mjs';
import { rng, writeFixture } from './lib.mjs';

registerHooks({ load: (url, ctx, next) => (url.endsWith('.css') ? { format: 'module', source: '', shortCircuit: true } : next(url, ctx)) });
process.env.TZ = 'Europe/Berlin';

const o = await import('../../../../src/account/sections/org-logic.ts');
const k = await import('../../../../src/account/sections/org-keys-model.ts');
const a = await import('../../../../src/account/sections/admin-model.ts');
const { ApiFailure } = await import('../../../../src/account/api.ts');

const rand = rng(1234);
const int = (n) => Math.floor(rand() * n);
const pick = (list) => list[int(list.length)];
const chance = (p) => rand() < p;
const some = (n, make) => Array.from({ length: n }, (_, i) => make(i));

const ROLES = ['owner', 'admin', 'member'];
const ACCESS = ['default', 'none', 'view', 'edit'];
const DEFAULTS = ['none', 'view', 'edit'];
const TOOLS = ['solve', 'handwriting', 'annotate', 'figures'];
const NAMES = ['', '  ', 'Ada Lovelace', 'ada lovelace', 'Ádám', 'Adam', 'Zoë Brown', 'zoe', 'José Núñez', 'Émile', 'emile', 'Åsa', 'Ångström', 'Æther', 'Øyvind', 'ß-Ton', 'Team 2', 'Team 10', 'team 1',
  '李雷', '김각', '가나', 'O’Neil', "O'Neil", 'van der Berg', 'Van', ' Bob ', 'Bob', 'bob', 'BOB', 'Наташа', 'Łukasz', 'ﬁnn', 'x\u0301y', '\ufeffZed'];
const switches = () => Object.fromEntries(TOOLS.filter(() => chance(0.4)).map((t) => [t, chance(0.5)]));
const policyOf = () => ({ defaultAccess: pick(DEFAULTS), membersCreateBoards: chance(0.5), outsideSharing: chance(0.5), ai: switches() });
const user = (i) => ({ id: `u${i}`, username: `${pick(['ada', 'Bob', 'c.d', 'zed', 'eve_', 'x-1'])}${i}`, displayName: pick(NAMES), avatar: 0 });
const member = (i) => ({ user: user(i), role: pick(ROLES), status: chance(0.75) ? 'active' : 'invited', access: pick(ACCESS), ai: switches(), joinedAt: int(5) });

// ------------------------------------------------------------------ org-logic

const PARTS = ['o1', 'members', 'access', 'ai', 'keys', 'settings', 'nonsense', 'bad id', '', 'é', 'u2', 'a'.repeat(200), 'a'.repeat(201), 'Members', 'x_-9'];
const places = [[], ...some(150, () => some(1 + int(4), () => pick(PARTS)))].map((path) => {
  const place = o.placeOf(path);
  return [path, place, o.pathOf(place)];
});

const words = DEFAULTS.map((d) => ({
  access: d,
  label: o.DEFAULT_ACCESS_LABEL[d],
  consequence: o.defaultAccessConsequence(d),
  options: o.accessOptions({ ...policyOf(), defaultAccess: d }),
  each: ACCESS.map((x) => [x, o.accessConsequence(x, { ...policyOf(), defaultAccess: d }), ROLES.map((role) => [role, o.effectiveAccess({ role, access: x }, { ...policyOf(), defaultAccess: d }),
    o.accessFact({ role, access: x }, { ...policyOf(), defaultAccess: d }), o.accessFact({ role, access: x }, { ...policyOf(), defaultAccess: d }, 'you')])]),
}));
const fixed = {
  tabs: o.ORG_TABS.map((t) => [t, o.ORG_TAB_LABEL[t]]),
  roles: ROLES.map((r) => [r, o.ROLE_LABEL[r], o.roleTone(r), o.orgRights(r)]),
  create: [true, false].map(o.createBoardsConsequence),
  outside: [true, false].map(o.outsideSharingConsequence),
  tools: TOOLS.map((t) => [t, o.AI_TOOL_INFO[t].label, o.AI_TOOL_INFO[t].hint, k.TOOL_LABELS[t]]),
  aiScope: [o.aiScope(), o.aiScope('you')],
  filterFrom: [o.FILTER_FROM, k.FILTER_FROM],
  windows: k.WINDOWS.map((w) => [w, k.WINDOW_LABELS[w], k.LIMIT_LABELS[w]]),
  signup: ['open', 'approval', 'closed'].map((m) => [m, a.SIGNUP_LABELS[m], a.SIGNUP_HINTS[m]]),
};

const tools = some(200, () => {
  const policy = policyOf();
  const ai = switches();
  const tool = pick(TOOLS);
  const state = pick(['default', 'on', 'off']);
  return { policy, ai, tool, state, stateOf: o.memberToolState({ ai }, tool), next: o.withToolState(ai, tool, state), on: o.toolOn(policy, tool), onFor: o.toolOnFor({ ai }, policy, tool),
    them: o.aiFact({ ai }, policy), you: o.aiFact({ ai }, policy, 'you'), policyNext: o.withPolicyTool(policy, tool, state === 'on').ai };
});

const rights = [];
for (const me of ROLES) for (const role of ROLES) for (const status of ['active', 'invited']) for (const self of [true, false]) for (const ownerBanned of [true, false]) {
  const target = { user: { id: self ? 'me' : 'x', username: 'x', displayName: '', avatar: 0 }, role, status };
  rights.push([me, role, status, self, ownerBanned, o.memberRights({ userId: 'me', role: me, ownerBanned }, target)]);
}

const groups = some(40, (n) => {
  const members = some(n === 0 ? 0 : int(25), member);
  const g = o.groupMembers(members);
  const query = pick(['', ' ', 'ada', '@ada', 'ADÁ', 'zoe', 'nunez', 'é', '1', '각', '가', 'o’', 'finn', '@', 'love ']);
  return { members, active: g.active.map((m) => m.user.id), invited: g.invited.map((m) => m.user.id), query, found: o.filterMembers(members, query).map((m) => m.user.id) };
});
const orgs = some(25, () => {
  const list = some(int(12), (i) => ({ id: `o${int(9)}${i}`, name: pick(NAMES), role: pick(ROLES), status: chance(0.6) ? 'active' : 'invited', members: int(40), invitedBy: null }));
  const s = o.splitOrgs(list);
  return { list, invitations: s.invitations.map((x) => x.id), memberships: s.memberships.map((x) => x.id) };
});

const typedNames = ['', '  ', ' Maths   club ', 'a\nb', 'a\u2028b', 'a\u0085b', '\u0085a', 'a\u202eb', 'a\u2066b', 'e\u0301', '\ufeffx\u3000y', 'x'.repeat(80), 'x'.repeat(81), '👩‍👩‍👧'.repeat(10), '👩‍👩‍👧'.repeat(9) + 'ab', '\u0000', 'a\tb', 'a\u200bb', '\u007f', 'ok\u0301 ok'];
const typedUsers = [' @Ada ', '', '@', '@@ada', 'a b', 'ab', 'abc', 'A.B-C_9', 'x'.repeat(32), 'x'.repeat(33), 'zoë', '\ufeffada', '\u0085ada', 'İda', 'KELVIN\u212a'];

const CODES = ['not_ready', 'already_member', 'user_not_found', 'forbidden', 'owner', 'wrong_state', 'not_found', 'conflict', 'too_many', 'network', 'unauthenticated', 'last_admin', 'made_up', 'rate_limited'];
const ACTIONS = ['load', 'create', 'invite', 'lookup', 'answer', 'change', 'remove', 'leave', 'rename', 'policy', 'delete'];
const errors = CODES.flatMap((code) => ACTIONS.map((action) => [code, action, o.orgErrorText(new ApiFailure(409, code, 'server words'), action), o.orgGone(new ApiFailure(409, code, ''))]));

const details = some(40, () => {
  const members = some(1 + int(6), member);
  const detail = { ownerBanned: false, org: { id: 'o', name: 'O', role: 'owner', status: 'active', members: int(9), invitedBy: null }, policy: policyOf(), members, aiAllowed: [] };
  const one = member(int(8));
  const out = `u${int(8)}`;
  const count = (d) => [d.members.map((m) => [m.user.id, m.role, m.status]), d.org.members];
  return { detail, one, with: count(o.withMember(detail, one)), out, without: count(o.withoutMember(detail, out)), found: o.findMember(detail, out)?.user.id ?? null };
});

// ------------------------------------------------------------------ org-keys-model

const cents = () => pick([null, 0, 1, 5, 100, 250, 500, 2000, 123456, 100_000_000, int(100000)]);
const limits = () => ({ dailyCents: cents(), weeklyCents: cents(), monthlyCents: cents() });
const spend = () => ({ day: pick([0, 49, 3500, 400000, int(1e9)]), week: int(1e9), month: pick([0, 9990, int(1e10)]) });
const money = [0, -3, 0.4, 0.5, 1, 49, 50, 99, 100, 149, 150, 999, 1000, 3500, 5000, 9949, 9950, 9990, 9999, 10000, 14999, 15000, 19999, 999995, 1234567, 9999995, 1234567890, 1e15, ...some(400, () => int(10 ** (1 + int(11)))), ...some(100, () => rand() * 10 ** int(9))];
const amounts = ['', '   ', '5', '2.5', '0.29', '.5', '5.', '$12', '$', '$$5', '5$', ' 1 000 ', '0', '007', '000', '0,5', '2,50', '1,000', '1,250.75', '1,25,000', '1,000,000', '1,000,000.01', ',5', ',50', ',500', '5,', '1,,000', '12,34', '1234,5', '1234,567', '1,000.', '1,000.5.0',
  'abc', '-5', '1e3', '.', '..', '1.2.3', '1.005', '1.500', '1.50000', '1000000', '1000000.00', '1000000.01', '999999999', '1000000000', '0000000000000005', '9'.repeat(30), '٣', '$ 5', '\ufeff5', '1.2,3', '1,2.3',
  ...some(300, () => some(1 + int(8), () => pick([...'0123456789012345,.$ '])).join(''))];
const texts = () => ({ day: pick(amounts), week: pick(['', '20', '1.5']), month: pick(['', '50', '7,5', 'x']) });
const key = (i, over = {}) => ({ id: `k${i}`, label: pick(['Zeta', 'alpha', 'Alpha', 'Énergie', 'club 2', 'club 10', 'Club key']), owner: user(i), mine: chance(0.3), enabled: chance(0.7), hint: pick(['WXYZ', '']), limits: limits(),
  you: { enabled: chance(0.8), limits: limits(), spent: spend() }, total: chance(0.5) ? spend() : null, createdAt: int(6), ...over });
const grant = (i) => ({ user: user(i), enabled: chance(0.8), limits: limits(), spent: spend(), custom: chance(0.5) });

const keyWords = some(150, (i) => {
  const x = key(i);
  return { key: x, state: k.keyState(x), summary: k.grantSummary(x), spent: k.spentSummary(x.you.spent), everyone: x.total ? k.spentSummary(x.total, 'Everyone') : null, hint: k.hintText(x.hint), limits: k.describeLimits(x.limits), nothing: k.grantsNothing(x.limits) };
});
const pools = some(100, () => {
  const p = { orgId: 'o', keys: int(3), limits: limits(), spent: spend(), available: chance(0.5), tools: chance(0.2) ? [] : ['solve'] };
  return { pool: p, state: k.poolState(p), windows: k.poolWindows(p) };
});
const keyLists = some(30, () => {
  const list = some(int(9), (i) => key(i));
  return { list, sorted: k.sortKeys(list).map((x) => x.id) };
});
const grantLists = some(30, () => {
  const list = some(int(20), grant);
  const query = pick(['', 'ada', '@bob', 'jose nunez', 'nunez JOSE', 'zoë', '각', 'x 1', '  ']);
  return { list, me: `u${int(6)}`, query, sorted: null, found: k.filterGrants(list, query).map((g) => g.user.id) };
}).map((c) => ({ ...c, sorted: k.sortGrants(c.list, c.me).map((g) => g.user.id) }));
const drafts = some(250, (i) => {
  const g = grant(i);
  const defaults = limits();
  let d = k.draftOf(g);
  const steps = some(int(5), () => pick([
    () => ({ type: 'mode', mode: pick(['default', 'own']), defaults }),
    () => ({ type: 'text', window: pick(['day', 'week', 'month']), text: pick(amounts) }),
    () => ({ type: 'enabled', enabled: chance(0.5) }),
  ])());
  for (const s of steps) d = k.updateDraft(d, s);
  return { grant: g, steps, draft: d, read: k.readDraft(d), changed: k.draftChanged(d, g) };
});
const labels = ['Club', '   ', '', 'x'.repeat(60), 'x'.repeat(61), '👩'.repeat(60), '👩'.repeat(61), 'a\u0007b', 'a\u007fb', '\u0085', 'a\nb', ' ok '];
const secrets = ['sk-ant-test-0123456789', ' sk-ant-test-0123456789 ', '', 'sk-ant test', 'short', '12345678', '1234567', 'sk-ant-é-0123456789', 'x'.repeat(300), 'x'.repeat(301), 'sk-ant\u00a0key-123', 'sk-ant-\u0007-0123'];

// ------------------------------------------------------------------ admin-model

const STATUS = ['active', 'active', 'active', 'pending', 'banned'];
const person = (i) => ({ ...user(i), role: chance(0.25) ? 'admin' : 'user', status: pick(STATUS), createdAt: 1.7e12 + int(1e9), lastSeen: pick([0, int(5), int(1e9)]), storageBytes: pick([0, int(5) * 1000, int(5e9)]), quotaBytes: chance(0.3) ? pick([0, 1e6, int(8e9)]) : null, boards: int(5), banReason: '' });
const people = some(40, () => {
  const users = some(int(25), person);
  const query = pick(['', ' ', 'ada', '@ada', 'ADA lovelace', 'zoe br', 'finn', 'o’n', '10', '李', '가', '@', 'nobody at all']);
  const def = pick([null, 2 * 1024 ** 3]);
  return { users, query, def, sorted: Object.fromEntries(['storage', 'name', 'seen'].map((s) => [s, a.visiblePeople(users, { query, sort: s }).map((u) => u.id)])), biggest: a.biggestUser(users)?.id ?? null, admins: a.activeAdminCount(users),
    rows: users.slice(0, 6).map((u) => [u.id, a.storageUse(u, def), a.personActions(u, 'u1', a.activeAdminCount(users)), a.personActions(u, 'nobody', 2)]) };
});
const changes = some(60, () => {
  const users = some(1 + int(6), person);
  const stats = { users: int(20), pending: int(3), banned: int(3), boards: int(20), orgs: 1, storageBytes: int(5e9), databaseBytes: 5, liveConnections: 2 };
  const settings = { signup: 'open', maxUsers: 20, defaultQuotaBytes: 2 * 1024 ** 3 };
  const state = { users: chance(0.9) ? users : null, overview: chance(0.85) ? { settings, stats } : null };
  const change = pick([() => ({ kind: 'user', user: person(int(8)) }), () => ({ kind: 'removed', userId: `u${int(8)}` }), () => ({ kind: 'settings', settings: { signup: 'closed', maxUsers: 3, defaultQuotaBytes: 0 } })])();
  const next = a.reduce(state, change);
  return { state, change, users: next.users?.map((u) => [u.id, u.status]) ?? null, overview: next.overview };
});
const wholes = [' 30 ', '1,000', '0', '', '-3', '2e3', '99999999999999999999', '9007199254740991', '9007199254740992', "1'000", '1’000', '1_000.5', '٣', ',', 'x', '007'].map((t) => [t, a.parseWholeNumber(t)]);
const refusals = ['self', 'last_admin', 'wrong_state', 'not_found', 'forbidden', 'network', ''].flatMap((c) => ['approve', 'deny', 'make-admin', 'remove-admin', 'quota', 'quota-default', 'signout', 'ban', 'unban', 'delete'].map((x) => [c, x, a.refusalText(c, x, 'Ada')]));
const ACT = ['user.approve', 'user.deny', 'user.ban', 'user.unban', 'user.role', 'user.quota', 'user.signout', 'user.delete', 'user.register_pending', 'admin.first', 'admin.listed', 'settings.update', 'org.delete'];
const DETAIL = ['', 'spam', 'admin', 'user', 'default', '5368709120', '12a', 'open -> approval', '20 -> 30', '2147483648 -> 5368709120', 'a -> b -> c', ' -> ', 'closed -> nonsense'];
const audit = ACT.flatMap((action) => DETAIL.flatMap((detail) => ['bob', '', 'signup', 'maxUsers', 'defaultQuotaBytes'].map((target) => {
  const entry = { at: 1, actor: pick(['ada', 'server', '', 'carl']), action, target, detail };
  return [entry, a.auditLine(entry, (u) => ({ ada: 'Ada', bob: 'Bob' })[u] ?? u)];
})));
const summaries = some(20, () => ({ signup: pick(['open', 'approval', 'closed']), maxUsers: pick([0, 1, 2, 30]), defaultQuotaBytes: pick([0, 5 * 1024 ** 3, 1.5 * 1024 ** 3]) })).map((s, i, all) => [s, a.settingsSummary(s), a.settingsPatch(all[0], s)]);
const when = some(150, () => {
  const now = Date.UTC(2026, int(12), 1 + int(28), int(24), int(60));
  const at = now - Math.floor(rand() * pick([1, 2, 3, 60]) * 86400000) + (chance(0.1) ? 90000000 : 0);
  return [at, now, a.formatWhen(at, now, 'en-GB'), a.formatWhen(at, now, 'en-US'), a.formatWhen(at, now, 'de-DE')];
});

writeFixture('account-orgs', {
  places, words, fixed, tools, rights, groups, orgs, names: typedNames.map((t) => [t, o.checkOrgName(t)]), usernames: typedUsers.map((t) => [t, o.checkUsername(t)]), errors, details,
});
writeFixture('account-orgkeys', {
  cents: money.map((m) => [m, k.formatCentsExact(m)]),
  micros: money.map((m) => [m, k.formatMicros(m), k.formatMicros(m, { down: true })]),
  left: some(60, () => { const l = cents(); const s = int(1e7); return [l, s, k.remainingMicros(l, s)]; }),
  amounts: amounts.map((t) => [t, k.parseAmount(t)]),
  texts: some(60, cents).map((c) => [c, k.amountText(c)]),
  read: some(150, () => { const t = texts(); const r = chance(0.5); return [t, r, k.readLimits(t, r)]; }),
  keyWords, pools, keyLists, grantLists, drafts,
  labels: labels.map((l) => [l, k.labelProblem(l)]),
  secrets: secrets.map((s) => [s, k.apiKeyProblem(s)]),
});
writeFixture('account-admin', { people, changes, wholes, refusals, audit, summaries, when });
