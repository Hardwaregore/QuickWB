// The home page's logic: groups, order, search, times, names and actions (home/boardlist.ts, home.ts importName), the
// camera of a thumbnail (home/fit.ts, thumbnail.ts), the names of copied boards (account/guest.ts) and the sentence of an
// invitation (account/orgnotices.ts).
import { registerHooks } from 'node:module';
import './serverimports.mjs';
import { rng, writeFixture } from './lib.mjs';

registerHooks({ load: (url, ctx, next) => (url.endsWith('.css') ? { format: 'module', source: '', shortCircuit: true } : next(url, ctx)) });
process.env.TZ = 'Europe/Berlin';

const b = await import('../../../../src/home/boardlist.ts');
const { thumbnailCamera } = await import('../../../../src/home/fit.ts');
const { invitationText } = await import('../../../../src/account/orgnotices.ts');
const { makePath, makeShape, makeText, makeImage } = await import('../../../../src/core/elements.ts').then((m) => m);
const { sanitizeDocument, referencedAssetIds } = await import('../../../../src/core/serialize.ts');

const rand = rng(4242);
const int = (n) => Math.floor(rand() * n);
const pick = (list) => list[int(list.length)];

// ---- boards
const NAMES = [
  'Lecture 1', 'Lecture 2', 'Lecture 10', 'lecture 2', 'Résumé', 'resume', 'Zebra', 'apple', 'Äpfel', 'Untitled board', 'Untitled board 2', 'Übung 3', 'Physics',
  'ﬁnal ½ exam', 'Ｆｕｌｌ width', '数学 I', 'Straße', '  spaced  out ', 'Physics copy', 'a-b', 'a b', 'x²', 'İstanbul', 'É',
];
const ORGS = [{ id: 'o1', name: 'Maths club' }, { id: 'o2', name: 'acme 10' }, { id: 'o3', name: 'Acme 2' }, { id: 'o4', name: '  ' }, { id: 'o5', name: ' Zoo ' }];
const board = (i) => {
  const kind = pick(['local', 'mine', 'mine', 'member', 'org', 'org-owner', 'org-member']);
  const out = { id: `b${String((i * 7919) % 1000).padStart(3, '0')}`, name: pick(NAMES), updatedAt: 1.7e12 + int(12) * 3.6e6 };
  if (kind === 'local') return out;
  const mine = kind === 'mine' || kind === 'org-owner';
  const role = mine ? 'owner' : pick(['editor', 'viewer']);
  const via = mine ? 'owner' : kind === 'org' ? 'org' : 'member';
  out.access = { role, manage: mine || (kind === 'org' && rand() < 0.5), via };
  out.shared = rand() < 0.5;
  if (!mine) out.owner = { id: 'u1', username: 'ada', displayName: pick(['', 'Ada Lovelace']), avatar: 0, avatarUrl: null };
  if (kind.startsWith('org')) out.org = pick(ORGS);
  return out;
};
const lists = [];
for (let n = 0; n < 40; n++) {
  const boards = Array.from({ length: pick([0, 1, 3, 12, 30]) }, (_, i) => board(i));
  const groups = (order) => b.groupBoards(boards, order).map((g) => [g.key, g.kind, g.title, g.boards.map((x) => x.id)]);
  lists.push({ boards, recent: groups('recent'), name: groups('name') });
}

// ---- search
const queries = ['', ' ', 'resume', 'RÉSUMÉ', 'lecture 1', '1 lecture', 'fi', 'full', '1/2', '1⁄2', 'strasse', 'straße', '数', 'x2', 'istanbul', 'e', 'zz', 'ä', 'a-', ' b  a ', '\u00a0phys'];
const searches = queries.map((q) => [q, b.searchTerms(q), NAMES.filter((name) => b.matchesSearch({ name }, b.searchTerms(q)))]);

// ---- times
const times = [];
for (let i = 0; i < 400; i++) {
  const now = Date.UTC(2026, int(12), 1 + int(28), int(24), int(60), int(60));
  const then = pick([0, NaN, -5, now + 5e6, now, now - int(120) * 1000, now - int(180) * 60_000, now - int(60) * 3.6e6, now - int(12) * 8.64e7, now - int(500) * 8.64e7]);
  times.push([Number.isNaN(then) ? null : then, now, b.relativeTime(then, now)]);
}

// ---- actions
const actions = [];
for (const role of [null, 'owner', 'editor', 'viewer']) {
  for (const manage of [false, true]) {
    for (const via of ['owner', 'member', 'org', 'link']) {
      for (let bits = 0; bits < 8; bits++) {
        const hooks = { share: !!(bits & 1), duplicate: !!(bits & 2), leave: !!(bits & 4) };
        const card = { id: 'x', name: 'x', updatedAt: 0, ...(role ? { access: { role, manage, via } } : {}) };
        actions.push([role, manage, via, hooks, b.cardActions(card, hooks), b.isMine(card), b.mayManage(card), b.viewOnly(card)]);
      }
    }
  }
}

// ---- names
const long = 'x'.repeat(130);
const copies = [['Physics', []], ['Physics', ['Physics copy']], [' Physics ', ['Physics copy', 'Physics copy 2']], [long, []], [long, [`${'x'.repeat(115)} copy`]], ['', []], [`${'a'.repeat(114)}😀b`, []]].map(
  ([name, taken]) => [name, taken, b.copyName(name, taken)],
);

// ---- thumbnails
const base = { rotation: 0, locked: false, group: null };
const style = (strokeWidth) => ({ stroke: 'ink', fill: 'transparent', strokeWidth, dash: 'solid', opacity: 1, fontSize: 24, fontFamily: 'sans', textAlign: 'left', arrowStart: 'none', arrowEnd: 'none' });
const el = (i) => {
  const scale = 10 ** (int(9) - 4);
  const at = { id: `e${i}`, x: (rand() - 0.5) * 1000 * scale, y: (rand() - 0.5) * 1000 * scale, ...base, style: style(rand() < 0.1 ? 0 : (1 + int(14)) * scale) };
  const kind = pick(['rect', 'path', 'image', 'file', 'dot']);
  const size = { w: rand() * 400 * scale, h: rand() * 300 * scale };
  if (kind === 'rect') return { ...at, type: 'rect', ...size, label: '' };
  if (kind === 'image') return { ...at, type: 'image', ...size, assetId: `a${i}` };
  if (kind === 'file') return { ...at, type: 'file', ...size, assetId: `f${i}`, name: 'x.zip', mime: 'application/zip', size: 3 };
  if (kind === 'dot') return { ...at, type: 'path', points: [[0, 0, 0.5]], w: 0, h: 0 };
  return { ...at, type: 'path', points: [[0, 0, 0.5], [size.w, size.h, 0.5]], w: size.w, h: size.h };
};
const cameras = [];
for (let i = 0; i < 80; i++) {
  const { elements } = sanitizeDocument({ elements: Array.from({ length: pick([0, 1, 1, 2, 6]) }, (_, k) => el(k)) });
  const size = pick([{ w: 320, h: 200 }, { w: 100, h: 300 }]);
  cameras.push({ elements, size, camera: thumbnailCamera(elements, size), images: [...referencedAssetIds(elements.filter((e) => e.type === 'image'))].sort() });
}

// ---- invitations
const invitations = [];
for (const invitedBy of [null, { id: 'u', username: 'ada', displayName: '', avatar: 0 }, { id: 'u', username: 'ada', displayName: ' Ada Lovelace ', avatar: 0 }])
  for (const role of ['member', 'admin', 'owner']) invitations.push([invitedBy, role, invitationText({ name: 'Maths club', invitedBy, role })]);

writeFixture('home', { lists, names: NAMES, searches, times, actions, copies, cameras, invitations });
