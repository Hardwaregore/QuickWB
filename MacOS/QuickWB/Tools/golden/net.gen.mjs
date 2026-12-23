// Every call of the web app's server client, with good answers and answers broken in one place: the request it
// sends and what it makes of the answer (NetGoldenTests.swift runs the same calls through Net/).
import { writeFixture, rng } from './lib.mjs';
import './serverimports.mjs';

const { ApiFailure, createApi, errorText, isTransient, safeMime } = await import('../../../../src/account/api.ts');
const { createSseParser, toLiveEvent } = await import('../../../../src/account/api-live.ts');
const { plainName, seg } = await import('../../../../src/account/api-wire.ts');

const random = rng(20261221);
const pick = (list) => list[Math.floor(random() * list.length)];

const PUB = { id: 'u9', username: 'bob', displayName: 'Bob', avatar: 2 };
const USER = { ...PUB, role: 'admin' };
const META = {
  id: 'b1', name: 'Physics', version: 3, updatedAt: 7.5, access: { role: 'editor', manage: true, via: 'member' }, owner: PUB,
  org: { id: 'o1', name: 'Lab' }, shared: true, withOthers: false,
};
const LIMITS = { dailyCents: 100, weeklyCents: null, monthlyCents: 2000 };
const SPENT = { day: 1, week: 2, month: 3 };
const YOU = { enabled: true, limits: LIMITS, spent: SPENT };
const KEY = { id: 'k1', label: 'Lab key', owner: PUB, mine: true, enabled: true, hint: '1234', limits: LIMITS, you: YOU, total: SPENT, createdAt: 9 };
const POOL = { orgId: 'o1', keys: 2, limits: LIMITS, spent: SPENT, available: true, tools: ['figures', 'solve', 'warp'] };
const GRANT = { ...YOU, user: PUB, custom: true };
const ORG = { id: 'o1', name: 'Lab', role: 'admin', status: 'active', members: 4, invitedBy: PUB };
const POLICY = { defaultAccess: 'view', membersCreateBoards: false, outsideSharing: false, ai: { solve: false, figures: true, warp: true } };
const ORG_MEMBER = { user: PUB, role: 'member', status: 'invited', access: 'none', ai: { annotate: false }, joinedAt: 5 };
const DETAIL = { org: ORG, policy: POLICY, members: [ORG_MEMBER], aiAllowed: ['handwriting', 'solve'], ownerBanned: true };
const MEMBER = { user: PUB, role: 'viewer', addedAt: 4, viaLink: 'l1' };
const LINK = { id: 'l1', role: 'editor', token: 'abc_-1', createdAt: 2, openedAt: 3 };
const SHARING = { you: 'owner', owner: PUB, members: [MEMBER], links: [LINK], overrides: [{ user: PUB, access: 'edit' }], outsideSharing: false };
const ADMIN_USER = { ...USER, status: 'pending', createdAt: 1, lastSeen: 2, storageBytes: 3, quotaBytes: 4, boards: 5, banReason: 'spam' };
const SETTINGS = { signup: 'approval', maxUsers: 20, defaultQuotaBytes: 5000 };
const STATS = { users: 1, pending: 2, banned: 3, boards: 4, orgs: 5, storageBytes: 6, databaseBytes: 7, liveConnections: 8 };
const TOKEN = { id: 't1', name: 'Agent', scope: 'write', createdAt: 5, lastUsed: 6 };
const OAUTH = { id: 'g1', clientName: 'Claude', sentTo: 'claude.ai', scope: 'full', createdAt: 5, lastUsed: 0 };
const SESSION = { app: 'quickwb', user: USER, signupAllowed: true, signup: 'approval', features: { latex: true } };
const RECORD = {
  meta: META, data: { document: { elements: [{ id: 'a', type: 'rect' }] }, prefs: { x: 1 }, theme: 'dark' },
  assets: [{ id: 'a1', name: 'cat.png', mime: 'image/png', size: 12 }], live: { epoch: 'e1', seq: 4 },
  view: { camera: { x: 1 }, prefs: null, theme: 'light' }, aiOff: ['annotate', 'solve'],
};
const ODD = 'a b/ü?#&😀'; // an id that must not change the route

/** name, arguments (as JSON), the call, a good answer (undefined = 204), its status. */
const OPS = [
  ['session', [], (a) => a.session(), SESSION],
  ['register', [], (a) => a.register({ username: 'bob', password: 'pä"ss' }), { user: USER }, 201],
  ['registerPending', [], (a) => a.register({ username: 'bob', password: 'pw' }), { pending: true }, 202],
  ['login', [], (a) => a.login({ username: 'bob', password: 'pw' }), { user: USER }],
  ['logout', [], (a) => a.logout()],
  ['changePassword', [], (a) => a.changePassword({ currentPassword: 'old', newPassword: 'new' })],
  ['deleteAccount', [], (a) => a.deleteAccount('pw')],
  ['getSettings', [], (a) => a.getSettings(), { settings: { apiKey: 'k', model: 'm', effort: 'high', showWork: false, visuals: true, instructions: 'x', showThinking: true, keySource: 'org:o1', annotate: false } }],
  ['putSettings', [], (a) => a.putSettings({ apiKey: 'k', model: 'm', effort: 'low', annotate: false, keySource: 'own' })],
  ['listBoards', [], (a) => a.listBoards(), { boards: [META] }],
  ['createBoard', ['New'], (a) => a.createBoard('New'), META, 201],
  ['createBoard', ['New', 'o1'], (a) => a.createBoard('New', 'o1'), META, 201],
  ['getBoard', [ODD], (a) => a.getBoard(ODD), RECORD],
  ['saveBoard', ['b1'], (a) => a.saveBoard('b1', '{"version":3}'), { version: 4, updatedAt: 8, missingAssets: ['x', 'y'] }],
  ['renameBoard', ['b1', 'Neu "x"\n'], (a) => a.renameBoard('b1', 'Neu "x"\n'), META],
  ['deleteBoard', ['b1'], (a) => a.deleteBoard('b1')],
  ['saveView', ['b1'], (a) => a.saveView('b1', { camera: { x: 1 }, prefs: null, theme: 'dark' })],
  ['putAsset', ['b1', 'a1', 'Bild 1 (ü).png', 'image/png'], (a) => a.putAsset('b1', 'a1', { blob: new Blob(['bytes']), name: 'Bild 1 (ü).png', mime: 'image/png' })],
  ['putAsset', ['b1', 'a1', 'x'.repeat(199) + '😀tail', 'evil\r\nx: 1'], (a) => a.putAsset('b1', 'a1', { blob: new Blob(['bytes']), name: 'x'.repeat(199) + '😀tail', mime: 'evil\r\nx: 1' })],
  ['profileGet', [], (a) => a.profile.get(), { user: USER, createdAt: 1, storageBytes: 2, quotaBytes: 3, boards: 4 }],
  ['profileUpdate', ['Bobby'], (a) => a.profile.update({ displayName: 'Bobby' }), USER],
  ['setAvatar', ['image/webp'], (a) => a.profile.setAvatar(new Blob(['png'], { type: 'image/webp' })), USER],
  ['removeAvatar', [], (a) => a.profile.removeAvatar(), USER],
  ['lookupUser', ['b & c'], (a) => a.lookupUser('b & c'), PUB],
  ['adminOverview', [], (a) => a.admin.overview(), { settings: SETTINGS, stats: STATS }],
  ['adminUpdateSettings', [], (a) => a.admin.updateSettings({ signup: 'closed', maxUsers: 7 }), SETTINGS],
  ['adminUsers', [], (a) => a.admin.users(), { users: [ADMIN_USER] }],
  ['adminApprove', ['u1'], (a) => a.admin.approve('u1'), ADMIN_USER],
  ['adminDeny', ['u1'], (a) => a.admin.deny('u1')],
  ['adminBan', ['u1'], (a) => a.admin.ban('u1'), ADMIN_USER],
  ['adminBan', ['u1', 'spam'], (a) => a.admin.ban('u1', 'spam'), ADMIN_USER],
  ['adminUnban', ['u1'], (a) => a.admin.unban('u1'), ADMIN_USER],
  ['adminSetRole', ['u1', 'admin'], (a) => a.admin.setRole('u1', 'admin'), ADMIN_USER],
  ['adminSetQuota', ['u1', 5000], (a) => a.admin.setQuota('u1', 5000), ADMIN_USER],
  ['adminSetQuota', ['u1', null], (a) => a.admin.setQuota('u1', null), ADMIN_USER],
  ['adminSignOut', ['u1'], (a) => a.admin.signOut('u1')],
  ['adminDeleteUser', ['u1'], (a) => a.admin.deleteUser('u1')],
  ['adminAudit', [], (a) => a.admin.audit(), { entries: [{ at: 1, actor: 'alice', action: 'user.ban', target: 'bob', detail: 'x' }] }],
  ['sharingGet', ['b1'], (a) => a.sharing.get('b1'), SHARING],
  ['sharingInvite', ['b1', 'bob', 'viewer'], (a) => a.sharing.invite('b1', 'bob', 'viewer'), MEMBER],
  ['sharingSetRole', ['b1', 'u/2', 'editor'], (a) => a.sharing.setRole('b1', 'u/2', 'editor'), MEMBER],
  ['sharingRemove', ['b1', 'u2'], (a) => a.sharing.remove('b1', 'u2')],
  ['sharingCreateLink', ['b1', 'editor'], (a) => a.sharing.createLink('b1', 'editor'), LINK, 201],
  ['sharingDeleteLink', ['b1', 'l1', false], (a) => a.sharing.deleteLink('b1', 'l1')],
  ['sharingDeleteLink', ['b1', 'l1', true], (a) => a.sharing.deleteLink('b1', 'l1', { keepMembers: true })],
  ['sharingSetOrg', ['b1', 'o1'], (a) => a.sharing.setOrg('b1', 'o1'), META],
  ['sharingSetOrg', ['b1', null], (a) => a.sharing.setOrg('b1', null), META],
  ['sharingSetAccess', ['b1', 'u2', 'none'], (a) => a.sharing.setAccess('b1', 'u2', 'none')],
  ['sharingLinkInfo', ['tok_2'], (a) => a.sharing.linkInfo('tok_2'), { boardId: 'b1', boardName: 'Physics', role: 'viewer', owner: PUB }],
  ['sharingJoin', ['tok_2'], (a) => a.sharing.join('tok_2'), META],
  ['orgsList', [], (a) => a.orgs.list(), { orgs: [ORG] }],
  ['orgsCreate', ['Lab'], (a) => a.orgs.create('Lab'), ORG, 201],
  ['orgsGet', ['o1'], (a) => a.orgs.get('o1'), DETAIL],
  ['orgsUpdateName', ['o1', 'New'], (a) => a.orgs.update('o1', { name: 'New' }), DETAIL],
  ['orgsUpdatePolicy', ['o1'], (a) => a.orgs.update('o1', { policy: { defaultAccess: 'none', membersCreateBoards: true, outsideSharing: false, ai: { solve: false } } }), DETAIL],
  ['orgsRemove', ['o1'], (a) => a.orgs.remove('o1')],
  ['orgsInvite', ['o1', 'bob', 'admin'], (a) => a.orgs.invite('o1', 'bob', 'admin'), ORG_MEMBER],
  ['orgsAccept', ['o1'], (a) => a.orgs.accept('o1'), ORG],
  ['orgsDecline', ['o1'], (a) => a.orgs.decline('o1')],
  ['orgsUpdateMember', ['o1', 'u2'], (a) => a.orgs.updateMember('o1', 'u2', { access: 'none', ai: { figures: false } }), ORG_MEMBER],
  ['orgsRemoveMember', ['o1', 'u2'], (a) => a.orgs.removeMember('o1', 'u2')],
  ['keysList', ['o1'], (a) => a.keys.list('o1'), { keys: [KEY], pool: POOL }],
  ['keysAdd', ['o1'], (a) => a.keys.add('o1', { label: 'Lab', apiKey: 'sk', limits: { dailyCents: 1, weeklyCents: 2, monthlyCents: null } }), KEY, 201],
  ['keysUpdate', ['o1', 'k1'], (a) => a.keys.update('o1', 'k1', { enabled: false, label: 'x' }), KEY],
  ['keysRemove', ['o1', 'k1'], (a) => a.keys.remove('o1', 'k1')],
  ['keysGrants', ['o1', 'k1'], (a) => a.keys.grants('o1', 'k1'), { grants: [GRANT] }],
  ['keysSetGrant', ['o1', 'k1', 'u2'], (a) => a.keys.setGrant('o1', 'k1', 'u2', { enabled: false, limits: null }), GRANT],
  ['keysPool', ['o1'], (a) => a.keys.pool('o1'), POOL],
  ['tokensList', [], (a) => a.tokens.list(), { tokens: [TOKEN] }],
  ['tokensCreate', ['Agent', 'read'], (a) => a.tokens.create('Agent', 'read'), { token: TOKEN, secret: 'qwb_x' }, 201],
  ['tokensRemove', ['t1'], (a) => a.tokens.remove('t1')],
  ['appsList', [], (a) => a.connectedApps.list(), { grants: [OAUTH] }],
  ['appsRemove', ['g1'], (a) => a.connectedApps.remove('g1')],
  [
    'sendOps', ['b1'],
    (a) => a.live.sendOps('b1', { id: 'x1', peer: 'p1', epoch: 'e', ops: [
      { t: 'put', el: { id: 'a', type: 'rect', x: 1.5 }, after: null }, { t: 'put', el: { id: 'b', type: 'new', foo: [1, null] }, after: 'a' },
      { t: 'put', el: { id: 'c', type: 'rect' } }, { t: 'set', id: 'a', props: { x: 2, style: { fill: 'ink' } }, unset: ['widths'] },
      { t: 'set', id: 'a', props: {} }, { t: 'del', id: 'b' }, { t: 'move', id: 'a', after: 'c' }, { t: 'move', id: 'a', after: null }, { t: 'move', id: 'c' },
    ], assetIds: ['i1'] }, '0123456789abcdef0123456789abcdef'),
    { seq: 5, missingAssets: ['i1', 'bad id!'], ignored: ['b'] },
  ],
  [
    'sendPresence', ['b1'],
    (a) => a.live.sendPresence('b1', { peer: 'p1', cursor: [1.5, -2], selection: Array.from({ length: 205 }, (_, i) => `e${i}`) }, '0123456789abcdef0123456789abcdef'),
  ],
];

const SETTING_TYPES = { apiKey: 'string', model: 'string', effort: 'string', showWork: 'boolean', visuals: 'boolean', instructions: 'string', showThinking: 'boolean', keySource: 'string', annotate: 'boolean' };
/** The app reads the options by type (a wrong one is absent); the web app leaves that to solve/settings.ts. */
const typedSettings = (s) => s && Object.fromEntries(Object.entries(s).filter(([k, v]) => typeof v === SETTING_TYPES[k]));

async function run(call, answer, name) {
  let seen = null;
  const api = createApi({
    base: 'http://host/sub/',
    linkToken: 'tok_1',
    fetch: async (url, init) => {
      seen = { method: init.method, url, headers: init.headers, body: init.body === undefined ? null : typeof init.body === 'string' ? init.body : await init.body.text() };
      if (answer === 'offline') throw new TypeError('offline');
      return new Response(answer.text ?? null, { status: answer.status });
    },
  });
  let result;
  try {
    let value = await call(api);
    if (name === 'getSettings') value = typedSettings(value);
    result = { ok: value ?? null };
  } catch (err) {
    if (!(err instanceof ApiFailure)) throw err;
    result = { fail: { status: err.status, code: err.code, message: err.message, version: err.version ?? null, text: errorText(err), transient: isTransient(err) } };
  }
  return { seen, result };
}

/** Every path into a JSON value. */
function paths(v, at = []) {
  if (typeof v !== 'object' || v === null) return [at];
  return [at, ...Object.keys(v).flatMap((k) => paths(v[k], [...at, Array.isArray(v) ? Number(k) : k]))];
}
/** `value` undefined removes the member. */
function patched(v, path, value) {
  if (path.length === 0) return value;
  const [k, ...rest] = path;
  const next = Array.isArray(v) ? [...v] : { ...v };
  if (rest.length === 0 && value === undefined) {
    if (Array.isArray(next)) next.splice(k, 1);
    else delete next[k];
  } else next[k] = patched(v[k], rest, value);
  return next;
}
const LONG = 'é'.repeat(250);
const WRONG = [undefined, null, 5, -3, 0, true, false, '', 'x', 'none', 'admin', 'line\nbreak\u202Etxt', LONG, [], ['solve'], {}, { id: 'x' }];

const FAILURES = [
  [400, '{"error":{"code":"invalid","message":"The request is not valid."}}'], [401, ''], [404, '<html>'], [409, '{"error":{"code":"conflict","message":"Newer.","version":9}}'],
  [413, '{"error":{"code":"quota","message":""}}'], [429, '{"error":{"code":"rate_limited","message":"x"}}'], [500, '{"error":"no"}'], [502, 'Bad gateway'],
  [400, `{"error":{"code":5,"message":"${LONG}${LONG}"}}`], [422, '{"error":{"code":"latex_error","message":"Undefined."}}'], [204, null], [200, ''], [200, '[]'], [200, '{'], [200, 'null'],
];

const ops = [];
const cases = [];
for (const [name, args, call, good, status = good === undefined ? 204 : 200] of OPS) {
  const index = ops.length;
  const text = good === undefined ? null : JSON.stringify(good);
  const base = await run(call, { status, text }, name);
  ops.push({ name, args, status, answer: good ?? null, request: base.seen, result: base.result });
  const seen = new Set();
  const add = async (entry, answer) => {
    const { result } = await run(call, answer, name);
    if (JSON.stringify(result) === JSON.stringify(base.result)) cases.push({ op: index, ...entry, same: true });
    else cases.push({ op: index, ...entry, result });
  };
  const some = [...FAILURES].sort(() => random() - 0.5).slice(0, 4);
  for (const [s, t] of some) await add({ status: s, text: t }, { status: s, text: t });
  if (good === undefined) continue;
  const all = paths(good);
  // Every path once or twice with something wrong; small shapes get more.
  const rounds = all.length < 12 ? 4 : all.length < 30 ? 3 : 2;
  for (let round = 0; round < rounds; round++) {
    for (const path of all) {
      if (path.length === 0) continue;
      const value = pick(WRONG);
      const id = JSON.stringify([path, value === undefined ? 'gone' : value]);
      if (seen.has(id)) continue;
      seen.add(id);
      await add({ path, ...(value === undefined ? { gone: true } : { value }) }, { status, text: JSON.stringify(patched(good, path, value)) });
    }
  }
}
const offline = await run((a) => a.session(), 'offline');

// ---- live events
const PEER = { peer: 'p1', userId: 'u1', name: 'Alice', avatar: 3, color: '#12aBc0', canEdit: true };
const EVENTS = [
  { type: 'hello', epoch: 'e', seq: 0, resync: false, saved: 0, key: '0123456789abcdef0123456789abcdef', you: PEER, peers: [PEER, { ...PEER, peer: 'p2' }] },
  { type: 'ops', seq: 3, from: 'p2', ops: [
    { t: 'put', el: { id: 'a', type: 'rect', x: 1 }, after: null }, { t: 'put', el: { id: 'b', type: 'future', deep: { x: [1] } } },
    { t: 'set', id: 'a', props: { x: 2, id: 'evil', type: 'text', constructor: 1 }, unset: ['note', 'id'] }, { t: 'del', id: 'b' }, { t: 'move', id: 'a', after: 'b' }, { t: 'move', id: 'b' },
  ] },
  { type: 'ack', seq: 4, batch: 'b1', ignored: ['x', 'bad id!'] },
  { type: 'saved', seq: 9 },
  { type: 'asset', id: 'img1' },
  { type: 'join', peer: PEER },
  { type: 'leave', peer: 'p1' },
  { type: 'presence', peer: 'p1', cursor: [1.5, -2], selection: ['a', 'b'] },
  { type: 'meta', name: 'New\nname' },
  { type: 'access', change: 'role' },
  { type: 'bye' },
  { type: 'cursor-v2' },
];
const EVENT_WRONG = [...WRONG, 1.5, 9007199254740992, 'bad id!', 'a'.repeat(65), [1, 'x'], [1], [1, 2, 3], ['__proto__'], '#fff'];
const events = [];
const event = (f) => {
  const r = toLiveEvent(f);
  events.push({ event: f.event, data: f.data, out: r === null ? 'broken' : r === 'skip' ? 'skip' : { ...r, ...(r.type === 'ops' ? { ops: r.ops } : {}) } });
};
for (const good of EVENTS) {
  event({ event: good.type, data: JSON.stringify(good) });
  event({ event: good.type, data: '{broken' });
  event({ event: good.type, data: '' });
  event({ event: good.type, data: '[1]' });
  const { type, ...rest } = good;
  event({ event: type, data: JSON.stringify(rest) });
  for (let round = 0; round < 6; round++) for (const path of paths(good)) if (path.length > 0) event({ event: 'message', data: JSON.stringify(patched(good, path, pick(EVENT_WRONG))) });
}

// ---- the event stream, as bytes (base64), whole
const streams = [];
const PARTS = ['data', 'event', 'id', 'retry', 'data:', 'data: ', 'event: ', 'event:ops', ': ping', ':', ' ', '\n', '\n', '\n\n', '\r', '\r\n', '\r\r', '\r\n\r\n', '{"a":1}', 'é', '😀', '日本', '\u0085', '\u2028', '\u0000', 'x'];
for (let n = 0; n < 220; n++) {
  const bytes = [];
  if (random() < 0.2) bytes.push(0xef, 0xbb, 0xbf);
  bytes.push(...new TextEncoder().encode(pick(['data: ', '\n', 'event: a\n', 'x'])));
  const length = 5 + Math.floor(random() * 40);
  for (let i = 0; i < length; i++) {
    if (random() < 0.03) bytes.push(Math.floor(random() * 256)); // broken UTF-8
    else if (random() < 0.02) bytes.push(0xef, 0xbb, 0xbf);
    else bytes.push(...new TextEncoder().encode(pick(PARTS)));
  }
  const frames = [];
  const parser = createSseParser((f) => frames.push([f.event, f.data]));
  const decoder = new TextDecoder();
  const all = Uint8Array.from(bytes);
  for (let i = 0; i < all.length; i += 7) parser.push(decoder.decode(all.slice(i, i + 7), { stream: true }));
  parser.push(decoder.decode());
  parser.end();
  streams.push({ bytes: Buffer.from(all).toString('base64'), frames });
}

// ---- small pure functions
const TEXTS = ['', 'plain', ' a b ', 'Grades \u202Etxt.exe\u202C\nOfficial\u2066 notice\u2069', 'a\u0007b\u2028c\u0085d\u007f', '😀/ü?#&=+%', "-_.!~*'()", 'a/b', 'image/png', 'image/svg+xml', 'x/y/z', '/', 'a/', 'text/plain; charset=utf-8', `${'a'.repeat(101)}/b`, 'im\u00e4ge/png'];
const pure = TEXTS.map((text) => ({ text, plain: plainName(text), seg: seg(text), mime: safeMime(text) }));

const codes = ['network', 'bad_response', 'bad_credentials', 'rate_limited', 'username_taken', 'signup_disabled', 'unauthenticated', 'pending_approval', 'banned', 'forbidden', 'read_only', 'not_ready', 'user_not_found', 'already_member', 'last_admin', 'self', 'wrong_state', 'owner', 'token_not_allowed', 'latex_unavailable', 'latex_error', 'latex_timeout', 'stale_epoch', 'unknown_peer', 'shared', 'peer_taken', 'limit', 'too_many', 'quota', 'whatever'];
const texts = codes.flatMap((code) => ['', 'Raw server text.'].map((message) => [code, message, errorText(new ApiFailure(400, code, message))]));

writeFixture('net-api', { ops, cases, offline: offline.result, pure, texts });
writeFixture('net-live', { events, streams });
