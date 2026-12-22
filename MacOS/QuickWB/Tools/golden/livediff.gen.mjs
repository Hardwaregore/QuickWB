// Two versions of random boards through src/collab/livediff.ts: the difference, the operations made of it, overlays,
// lost changes and placing.
import './serverimports.mjs';
import { rng, writeFixture } from './lib.mjs';
import { TYPES, interner, objectTable, tools } from './elementgen.mjs';

const D = await import('../../../../src/collab/livediff.ts');
const { applyOps, docFrom, docElements } = await import('../../../../server/liveops.ts');

const table = objectTable();
const intern = interner();
const styles = (({ style }) => Array.from({ length: 10 }, () => style('ellipse')))(tools(rng(2)));
const packed = (c) => ({
  dels: [...c.dels],
  news: [...c.news],
  fields: [...c.fields].map(([id, f]) => [id, [...f].sort()]),
  replace: [...c.replace],
  moved: [...c.moved],
});
const wireOp = (op) => (op.t === 'put' ? { ...op, el: table.of(op.el) } : op.unset ? { ...op, unset: [...op.unset].sort() } : op);

/** One edit of an element, as the app makes them. */
function edit(t, el) {
  const r = t.rand();
  const change = {};
  if (r < 0.2) Object.assign(change, { x: t.num(), y: t.num() });
  else if (r < 0.3) Object.assign(change, { w: t.size() });
  else if (r < 0.5) change.style = { ...el.style, ...t.pick([{ stroke: '#123456' }, { opacity: 0.4, dash: 'dotted' }, ['rect', 'diamond', 'note'].includes(el.type) ? { cornerRadius: 0.4 } : { fontSize: 40 }]) };
  else if (r < 0.6) change.style = Object.fromEntries(Object.entries(el.style).filter(([k]) => k !== 'cornerRadius'));
  else if (r < 0.7) change.locked = true;
  else if (r < 0.78) change.group = t.pick(['g1', 'g9']);
  else if (el.text !== undefined) Object.assign(change, { text: t.text(), ...(t.chance(0.5) ? { w: t.size(), h: t.size() } : {}), ...(t.chance(0.2) ? { x: t.num() } : {}) });
  else if (el.points && !el.curves) {
    const content = t.content(el.type);
    const next = { ...el, points: content.points };
    delete next.widths;
    if (content.widths) next.widths = content.widths;
    return intern(next);
  } else if (el.type === 'image') change.page = 7;
  else if (el.type === 'graph') Object.assign(change, { title: 'other', yaw: t.num(3) });
  const next = { ...el, ...change };
  if (t.chance(0.1)) delete next.group;
  if (t.chance(0.1)) delete next.locked;
  return intern(next);
}

const cases = [];
for (let n = 0; n < 260; n++) {
  const t = tools(rng(3000 + n), styles);
  const { int, pick, chance } = t;
  const typeOf = (i) => TYPES[(i * 7 + n) % TYPES.length];
  const base = Array.from({ length: n % 13 === 0 ? int(2) : 2 + int(14) }, (_, i) => intern(t.element(`e${i}`, typeOf(i))));
  let local = base.slice();
  let made = 0;
  for (let k = 0; k < int(9); k++) {
    const r = t.rand();
    if (r < 0.4 && local.length) {
      const i = int(local.length);
      local[i] = edit(t, local[i]);
    } else if (r < 0.55 && local.length) local.splice(int(local.length), 1 + int(2));
    else if (r < 0.75) local.splice(chance(0.5) ? local.length : int(local.length + 1), 0, intern(t.element(`n${made++}`)));
    else if (r < 0.95 && local.length > 1) local.splice(int(local.length), 0, ...local.splice(int(local.length), 1 + int(3)));
    else if (local.length) {
      const i = int(local.length);
      local[i] = intern(t.element(local[i].id));
    }
  }
  const prefer = new Set(local.filter(() => chance(0.3)).map((e) => e.id));
  const known = new Set(base.filter(() => chance(0.92)).map((e) => e.id));
  const skip = new Set(local.filter(() => chance(0.08)).map((e) => e.id));
  const changes = D.diffLists(base, local, (id) => prefer.has(id));
  const ops = D.buildOps(changes, local, (id) => known.has(id));
  const skipped = D.buildOps(changes, local, (id) => known.has(id), (id) => skip.has(id));
  cases.push({
    base: base.map(table.of),
    local: local.map(table.of),
    prefer: [...prefer],
    known: [...known],
    skip: [...skip],
    changes: packed(changes),
    ops: ops.map(wireOp),
    skipped: skipped.map(wireOp),
    back: packed(D.changesOf(ops, (id) => known.has(id))),
  });
}

// A field-wise merge of two edits of one element.
const overlays = [];
for (let n = 0; n < 200; n++) {
  const t = tools(rng(5000 + n), styles);
  const base = intern(t.element('a', TYPES[n % TYPES.length]));
  let server = base;
  let local = base;
  for (let k = 0; k < 1 + t.int(2); k++) server = edit(t, server);
  for (let k = 0; k < 1 + t.int(3); k++) local = edit(t, local);
  const plain = D.changedFields(base, local, false);
  const fields = D.changedFields(base, local);
  const out = fields ? D.overlay(server, local, fields) : server;
  const order = (f) => (f ? [...f].sort() : null);
  overlays.push({ base: table.of(base), server: table.of(server), local: table.of(local), plain: order(plain), fields: order(fields), isLocal: out === local, out: table.of(intern(out)) });
}

// Batches that a new epoch may have lost.
const lost = [];
for (let n = 0; n < 160; n++) {
  const rand = rng(9000 + n);
  const int = (k) => Math.floor(rand() * k);
  const pick = (list) => list[int(list.length)];
  const ids = ['a', 'b', 'c', 'd', 'n1', 'n2'];
  const el = (id) => ({ id, type: pick(['rect', 'text']), x: int(3), y: int(3), style: { stroke: pick(['ink', 'red']), ...(rand() < 0.3 ? { cornerRadius: null } : {}) } });
  const random = (count, from) =>
    Array.from({ length: count }, () => {
      const id = pick(from);
      const r = rand();
      if (r < 0.2) return { t: 'del', id };
      if (r < 0.45) return { t: 'put', el: el(id), after: pick([null, 'a', 'b']) };
      if (r < 0.85) return { t: 'set', id, props: pick([{ x: int(3) }, { style: { stroke: pick(['ink', 'red', 'blue']) } }, { style: { cornerRadius: null } }, { y: int(3), x: int(3) }]), ...(rand() < 0.2 ? { unset: ['y'] } : {}) };
      return { t: 'move', id, after: pick([null, 'a', 'c']) };
    });
  const start = ['a', 'b', 'c', 'd'].filter(() => rand() < 0.85).map(el);
  const ops = random(1 + int(6), ids);
  const known = docFrom(start);
  applyOps(known, ops);
  applyOps(known, random(int(3), ids));
  const fresh = docFrom(start);
  applyOps(fresh, ops.slice(0, int(ops.length + 1)));
  applyOps(fresh, random(int(4), ids));
  const changes = D.lostChanges(ops, (id) => fresh.els.get(id), (id) => known.els.get(id));
  lost.push({ ops, known: docElements(known), fresh: docElements(fresh), changes: packed(changes) });
}

const placing = [];
for (let n = 0; n < 120; n++) {
  const rand = rng(11000 + n);
  const int = (k) => Math.floor(rand() * k);
  const base = Array.from({ length: int(12) }, (_, i) => `e${i}`);
  const all = [...base, ...Array.from({ length: int(6) }, (_, i) => `n${i}`)].sort(() => rand() - 0.5);
  const lift = all.filter((id) => id.startsWith('n') || rand() < 0.25);
  const anchors = Object.fromEntries(lift.map((id, i) => [id, rand() < 0.08 ? 'nowhere' : rand() < 0.15 ? null : ([...lift.slice(0, i), ...base.filter((b) => !lift.includes(b))][int(i + base.length - lift.filter((x) => base.includes(x)).length)] ?? null)]));
  const prefer = all.filter(() => rand() < 0.3);
  placing.push({ base, lift, anchors, out: D.placeAbove(base, lift, (id) => anchors[id]), to: all, prefer, moved: [...D.movedIds(base, all, (id) => prefer.includes(id))] });
}

const sizes = ['', 'plain', 'na\u00efve \u{1F600} "q" \\ \n\t\u0001', { a: [1, -2.5, 1e21, 123456.789, 0], b: null, c: [true, false, {}, []], '\u4e2d': '\u4e2d' }, -0, 1e-7, 999999999999999];
writeFixture('livediff', { ...table.packed(), cases, overlays, lost, placing, sizes: sizes.map((value) => ({ value, size: D.utf8Length(JSON.stringify(value)) })) });
