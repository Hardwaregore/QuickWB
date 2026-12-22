// The parts of the account page without a page: addresses and the sidebar's groups (account/page/paths.ts), cropping a
// picture (account/page/crop.ts) and the Connections section's texts and checks (account/sections/connections-model.ts).
import './serverimports.mjs';
import { rng, writeFixture } from './lib.mjs';

process.env.TZ = 'America/New_York';
const p = await import('../../../../src/account/page/paths.ts');
const c = await import('../../../../src/account/page/crop.ts');
const m = await import('../../../../src/account/sections/connections-model.ts');
const { SCOPES } = { SCOPES: ['write', 'read', 'full'] };

const rand = rng(4711);
const int = (n) => Math.floor(rand() * n);
const pick = (list) => list[int(list.length)];

const hashes = ['', '#home', '#board/abc', '#account', '#account/', '#accounts', '#account/security', '#account/profile', '#account/profile/picture',
  '#account/organizations/org_1/keys', '#account/a b', '#account/<script>', '#account/../x', '#account/a/b/c/d', '#account/a/b/c/d/e', `#account/${'x'.repeat(64)}`,
  `#account/${'x'.repeat(65)}`, '#account/é', '#account//x', '#account/x/'];
for (let i = 0; i < 150; i++) hashes.push(`#account/${Array.from({ length: 1 + int(5) }, () => Array.from({ length: int(8) }, () => pick([...'abzAZ09_-_-. %é'])).join('')).join('/')}`);
const paths = hashes.map((h) => {
  const path = p.pathOfHash(h);
  return [h, path, path && p.hashOfPath(path), path && p.hashOfPath(path, 'profile')];
});

const groups = [];
for (let i = 0; i < 40; i++) {
  const list = Array.from({ length: int(8) }, (_, k) => ({ id: `s${k}`, ...(rand() < 0.8 ? { group: pick(p.SECTION_GROUPS) } : {}), ...(rand() < 0.2 ? { unlisted: true } : {}) }));
  const ask = pick([null, 's0', 's3', 'gone']);
  const r = p.resolveSection(list, ask);
  groups.push([list, p.groupSections(list).map((g) => g.map((s) => s.id)), ask, r.section?.id ?? null, r.known]);
}

const crops = [];
for (let i = 0; i < 250; i++) {
  const w = pick([1, 2, 64, 96, 100, 500, 512, 513, 1000, 4032, 1 + int(9000)]);
  const h = pick([1, 3, 64, 96, 100, 500, 512, 768, 3024, 1 + int(9000)]);
  const crop = { zoom: pick([0, 1, 1.5, 4, 9, rand() * 5]), cx: pick([-50, 0, w / 2, w, rand() * w * 1.2]), cy: pick([-50, 0, h / 2, h, rand() * h * 1.2]) };
  const dx = (rand() - 0.5) * 400, dy = (rand() - 0.5) * 400, view = pick([240, 280, 100]), zoom = rand() * 6 - 0.5;
  crops.push([w, h, crop, c.cropSide(w, h, crop.zoom), c.clampCrop(w, h, crop), c.centredCrop(w, h), c.cropRect(w, h, crop), [dx, dy, view], c.panCrop(w, h, crop, dx, dy, view),
    zoom, c.zoomCrop(w, h, crop, zoom), c.outputSide(w, h, crop)]);
}

const words = ['abc', '', 'a;b', '$(x)', "it's", "''", 'https://a.example:8080/api/mcp', 'a b', 'é', 'a\nb', '-x', 'a@b%c+d=e', '~', '"', '\\', '*', '😀'];
const urls = ['https://quickwb.example/api/mcp', 'http://127.0.0.1:5173/api/mcp', "https://x.example/a b/it's/api/mcp", 'http://[::1]:80/wb/api/mcp', 'https://ex.org/é"\\/api/mcp'];
const secrets = [null, '', 'qwb_AbC-12_xyz', 'a"b', '$HOME', "o'clock", 'é'];

const NOW = Date.UTC(2026, 11, 19, 17, 5);
const DAY = 86_400_000;
const times = [];
for (const now of [NOW, Date.UTC(2026, 2, 9, 4, 30), Date.UTC(2026, 10, 2, 5, 10)]) {
  for (const ago of [0, -5000, 1, 59_999, 60_000, 119_999, 120_000, 45 * 60_000, 3_599_999, 3_600_000, 5 * 3_600_000, 11 * 3_600_000, 23 * 3_600_000, DAY, 30 * 3_600_000, 2 * DAY, 29 * DAY, 30 * DAY, 31 * DAY, 400 * DAY]) times.push([now - ago, now]);
  for (let i = 0; i < 60; i++) times.push([now - Math.floor(rand() * pick([1, 2, 40, 500]) * DAY), now]);
}
times.push([0, NOW], [-1, NOW], [1, NOW]);
const locales = ['en-US', 'en-GB', 'de-DE'];

const tok = (id, name, createdAt = 1000, scope = 'write', lastUsed = 0) => ({ id, name, scope, createdAt, lastUsed });
const names = ['Claude Code', 'claude code', 'CLAUDE  CODE', 'Laptop', '  laptop ', 'My   desktop', '', '   ', '\t', 'x'.repeat(60), 'x'.repeat(61), '😀'.repeat(30), '😀'.repeat(31), ' \u00a0a\u2003b\u3000 ', 'a\u200bb', 'Éa', 'éa', 'İx', 'ß', 'line\nbreak', '\ufeffbom'];
const checks = [];
for (const name of names) for (const have of [[], ['Claude Code', 'Laptop'], ['ÉA ', 'x']]) checks.push([name, have, m.checkTokenName(name, have.map((n, i) => tok(`t${i}`, n)))]);
const suggestions = [[], ['Laptop'], ['claude code'], ['Claude Code', 'Claude Code 2'], ['Claude Code', ' claude code 3 '], ['Claude Code 2'], Array.from({ length: 20 }, (_, i) => (i ? `Claude Code ${i + 1}` : 'Claude Code'))]
  .map((have) => [have, m.suggestName(have.map((n, i) => tok(`t${i}`, n)))]);

const lists = [];
for (let i = 0; i < 40; i++) {
  const tokens = Array.from({ length: int(9) }, (_, k) => tok(`${pick(['a', 'b', 'c'])}${k}`, pick(['Work', 'home', 'Home', 'agent 2', 'agent 10', 'Zed', 'élan']), int(4) * 1000));
  const grants = tokens.map((t) => ({ id: t.id, clientName: t.name, sentTo: '', scope: 'read', createdAt: t.createdAt, lastUsed: 0 }));
  lists.push([tokens, m.sortTokens(tokens).map((t) => t.id), m.sortApps(grants).map((g) => g.id)]);
}

const apps = [];
for (let i = 0; i < 40; i++) {
  const grant = { id: `g${i}`, clientName: pick(['Claude', '  ', '', ' Inspector ']), sentTo: pick(['claude.ai', 'this computer', '', 'example.org']), scope: 'write', createdAt: pick([0, NOW - 3 * DAY, NOW - 300 * DAY]), lastUsed: pick([0, NOW - 60_000, NOW - 90 * DAY]) };
  apps.push([grant, m.appName(grant), m.appFacts(grant, NOW, 'en-GB')]);
}

writeFixture('account', {
  paths, groups, crops,
  constants: [c.MAX_ZOOM, c.AVATAR_SIDE, m.SECRET_PLACEHOLDER, m.MCP_SERVER_NAME, m.TOKEN_ENV],
  steps: [96, 100, 128, 129, 256, 300, 384, 500, 512].map((s) => [s, c.encodeSteps(s)]),
  words: words.map((w) => [w, m.shellWord(w)]),
  commands: urls.flatMap((u) => secrets.map((s) => [u, s, m.claudeCommand(u, s)])),
  json: urls.map((u) => [u, m.mcpJson(u)]),
  scopes: SCOPES.map((s) => [s, m.scopeLabel(s), m.scopeHint(s)]),
  times: times.map(([then, now], i) => [then, now, locales[i % 3], m.lastUsedText(then, now, locales[i % 3]), m.createdText(then, locales[i % 3])]),
  checks, suggestions, lists, apps,
  rooms: [0, 1, 16, 17, 18, 19, 20, 25].map((n) => [n, m.tokenRoom(n)]),
  tools: m.toolTexts(),
  oddTools: [['list_boards', 'move_board', 'x', '__', 'share_board', 'get-it-now'], m.toolTexts(['list_boards', 'move_board', 'x', '__', 'share_board', 'get-it-now'])],
});
