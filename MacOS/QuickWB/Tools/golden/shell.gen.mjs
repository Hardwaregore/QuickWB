// The shell's pure helpers: how sizes, money, dates and typed numbers read (account/page/format.ts), routes and
// share tokens (home/route.ts), the text fingerprint (account/hash.ts) and the colour of an avatar (ui/avatar.ts).
import { registerHooks } from 'node:module';
import './serverimports.mjs';
import { rng, writeFixture } from './lib.mjs';

// avatar.ts imports its style sheet.
registerHooks({ load: (url, ctx, next) => (url.endsWith('.css') ? { format: 'module', source: '', shortCircuit: true } : next(url, ctx)) });

const f = await import('../../../../src/account/page/format.ts');
const { hashText } = await import('../../../../src/account/hash.ts');
const { parseHash, hashFor, parseMemory, shareToken } = await import('../../../../src/home/route.ts');
const { avatarHue, initialOf } = await import('../../../../src/ui/avatar.ts');

const rand = rng(77);
const int = (n) => Math.floor(rand() * n);
const pick = (list) => list[int(list.length)];

const sizes = [0, 1, 2, 0.4, 0.5, 1023, 1023.5, 1024, 1536, 1023.95 * 1024, 1024 ** 3 - 1, 1023.96 * 1024 ** 2, 3 * 1024 ** 4, 5000 * 1024 ** 4, -5];
for (let i = 0; i < 400; i++) sizes.push(rand() * 1024 ** (rand() * 5));
for (let i = 0; i < 100; i++) sizes.push(int(4096) * 1024 ** int(4) * pick([0.25, 0.5, 1, 0.05, 0.15]));

const usages = [];
for (let i = 0; i < 200; i++) {
  const quota = pick([0, -1, 1, 100, 2 * 1024 ** 3, Math.floor(rand() * 1e9)]);
  const used = pick([0, 1, quota, quota * 0.85, quota * rand(), quota * 1.4]);
  usages.push([used, quota, f.usage(used, quota)]);
}

const cents = [0, 5, 99, 100, 250, 1200, 125050, 99999999, 123456789012, -3, 0.5, 1.49];
for (let i = 0; i < 200; i++) cents.push(Math.floor(rand() * 10 ** int(12)));

const UNITS = { storage: f.STORAGE_UNITS, dollars: f.DOLLARS };
const shown = [];
for (let i = 0; i < 300; i++) {
  const kind = pick(['storage', 'dollars']);
  const base = kind === 'dollars' ? int(500000) : int(5000) * pick([1, 1024 ** 2, 1024 ** 3, 1024 ** 3 / 4, 1024 ** 2 * 1.5]);
  const unit = f.pickUnit(base, UNITS[kind]);
  shown.push([kind, base, unit.id, UNITS[kind].map((u) => f.unitText(base, u))]);
}
const typed = [];
const texts = ['', '   ', '5', ' 1.5 ', '1,5', '.5', ',5', '5.', '.', '2.50', '0.105', '1 000', '1\u00a0000', '0', 'abc', '1.2.3', '-1', '+1', '1e3', '$5', '5 GB', '1,000.50', '9'.repeat(30), '٣', '0x10', '007', '1.005', '4.35', '\t8\n'];
for (let i = 0; i < 200; i++) texts.push(`${int(10 ** int(8))}${pick(['', '.', ','])}${pick(['', String(int(1000)), '05'])}`);
for (const text of texts) {
  const kind = pick(['storage', 'dollars']);
  const u = int(UNITS[kind].length);
  const limits = pick([{}, {}, { min: 100 }, { max: 10 * 1024 ** 3 }, { min: 1024 ** 2, max: 5 * 1024 ** 2 }]);
  typed.push([text, kind, u, limits, f.parseUnitValue(text, UNITS[kind][u], limits)]);
}

process.env.TZ = 'Europe/Berlin';
const days = [];
for (let i = 0; i < 300; i++) {
  const now = Date.UTC(2026, int(12), 1 + int(28), int(24), int(60));
  const then = now - Math.floor(rand() * pick([1, 3, 40, 400]) * 86400000) + (rand() < 0.1 ? 90000000 : 0);
  days.push([then, now, f.calendarDays(then, now), f.formatAgo(then, now, 'never', 'en-GB'), f.formatDay(then, 'en-US'), f.formatDay(then, 'de-DE')]);
}

const words = ['', 'a', 'Hello', 'é', '中文字', '👩‍👩‍👧 family', 'x'.repeat(5000)];
for (let i = 0; i < 200; i++) words.push(Array.from({ length: int(40) }, () => String.fromCharCode(pick([32 + int(95), 0x400 + int(200), 0x4e00 + int(5000)]))).join(''));

const T43 = 'Zm9vYmFyYmF6cXV4cXV1eGNvcmdlZ3JhdWx0Z2FycGx5'.slice(0, 43);
const hashes = ['', '#', '#home', '#home/', '#Home', '#account', '#account/', '#account/security', '#account/organizations/ab12/members', '#account/a/b/c/d', '#account/a/b/c/d/e',
  '#account/a//b', '#account/../x', `#account/${'a'.repeat(64)}`, `#account/${'a'.repeat(65)}`, '#board', '#board/', '#board/a b', '#board/../x', '#board/ab_1-2', '#board/é',
  `#board/${'a'.repeat(64)}`, `#board/${'a'.repeat(65)}`, `#board/${'a'.repeat(100)}`, `#board/${'a'.repeat(200)}`, '#other', `#s${T43}`, `#S/${T43}`, '#s/', '#s/abc', '#s/%E0%A4%A', `#s/${'a'.repeat(200)}`,
  `#s/${'a'.repeat(201)}`, `#s/.${T43}`, `#s/${T43}\u0301`, `#s/%20${T43}`];
for (const tail of ['.', ',', ')', '%29', '"', '>', ' ', '%20and more', '/', '%', '?x=1', '#']) hashes.push(`#s/${T43}${tail}`);
for (let i = 0; i < 300; i++) {
  const part = () => Array.from({ length: int(20) }, () => pick([...'abcXYZ019_-_-/ .%2é'])).join('');
  hashes.push(pick(['#s/', '#board/', '#account/', '#']) + part() + pick(['', part(), T43]));
}
const memories = ['null', '{', '"x"', '[]', '{}', '{"view":"home"}', '{"view":"home","theme":"dark"}', '{"view":"board","id":"a/b","theme":"pink"}', '{"view":"board","id":"abc","theme":"light"}',
  '{"view":"board"}', '{"view":"board","id":5}', '{"view":"account","theme":"dark"}', `{"view":"share","token":"${T43}"}`, '{"view":"elsewhere"}'];

const ids = ['', 'u', 'u-ada', 'u-grace', 'u-linus', 'é中'];
for (let i = 0; i < 200; i++) ids.push(Array.from({ length: 1 + int(24) }, () => pick([...'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_-'])).join(''));

writeFixture('shell', {
  bytes: sizes.map((s) => [s, f.formatBytes(s)]),
  usages,
  cents: cents.map((c) => [c, f.formatCents(c)]),
  shown,
  typed,
  days,
  hashText: words.map((w) => [w, hashText(w)]),
  routes: hashes.map((h) => {
    const route = parseHash(h);
    return [h, route, route && hashFor(route)];
  }),
  tokens: hashes.map((h) => [h.slice(3), shareToken(h.slice(3))]),
  memories: memories.map((m) => [m, parseMemory(m)]),
  avatars: ids.map((id) => [id, avatarHue(id)]),
  initials: ['ada', ' élan', '', '  ', 'ß', '7up', '中文', '👩 x'].map((n) => [n, initialOf(n)]),
});
