// Random batches over a working copy and "snapshots" that differ from it, through the web's RemoteRebase. Objects
// and lists are numbered, so that the Swift test can check identity as well as content.
import './transformimports.mjs';
import { rng, writeFixture } from './lib.mjs';
import { TYPES, interner, objectTable, tools } from './elementgen.mjs';

const { RemoteRebase } = await import('../../../../src/core/remote.ts');

const cases = [];
const table = objectTable();
const intern = interner();
const styles = (({ style }) => Array.from({ length: 12 }, () => style('ellipse')))(tools(rng(1)));

for (let n = 0; n < 240; n++) {
  const t = tools(rng(1000 + n), styles);
  const { int, pick, chance } = t;
  // The type goes with the id, so that a 'set' never puts a field on an element that cannot have it.
  const typeOf = (id) => TYPES[(id.charCodeAt(0) + id.charCodeAt(id.length - 1) * 3) % TYPES.length];
  const make = (id) => intern(t.element(id, typeOf(id)));
  const count = n % 10 === 0 ? int(3) : 3 + int(12);
  const names = Array.from({ length: count }, (_, i) => `e${i}`);
  let list = names.map(make);

  // Snapshots: walk back from the working copy with a few edits each time.
  const lists = [list];
  for (let k = 0; k < 1 + int(6); k++) {
    let next = list.slice();
    for (let m = 0; m < int(4); m++) {
      const r = t.rand();
      if (r < 0.35 && next.length > 0) next.splice(int(next.length), 1);
      else if (r < 0.6) {
        const id = `s${int(6)}`;
        if (!next.some((e) => e.id === id)) next.splice(int(next.length + 1), 0, make(id));
      } else if (r < 0.85 && next.length > 0) {
        const i = int(next.length);
        next[i] = intern({ ...next[i], x: t.num(), ...(chance(0.3) ? { style: t.style(next[i].type) } : {}) });
      } else if (next.length > 1) next.push(...next.splice(int(next.length), 1));
    }
    // Sometimes the very same list again, sometimes one with a repeated id.
    if (chance(0.1) && next.length > 0) next = [...next, make(next[0].id)];
    lists.push(chance(0.1) ? list : next);
    list = lists.at(-1);
  }

  const anyId = () => pick([...names, 'e0', `s${int(6)}`, `r${int(5)}`, 'nope']);
  const after = () => (chance(0.2) ? {} : { after: chance(0.15) ? null : anyId() });
  // Usually one shared order for the whole batch, as LiveSync sends it.
  const order = [...new Set([...names, ...Array.from({ length: 8 }, anyId)])].sort(() => t.rand() - 0.5);
  const withOrder = () => (chance(0.5) ? { order: chance(0.8) ? order : [...order].reverse() } : {});

  const changes = [];
  const wire = [];
  for (let k = 0; k < 1 + int(10); k++) {
    const r = t.rand();
    if (r < 0.35) {
      const c = { t: 'put', el: make(anyId()), ...after(), ...withOrder() };
      changes.push(c);
      wire.push({ ...c, el: table.of(c.el) });
    } else if (r < 0.6) {
      const id = anyId();
      const from = make(id);
      const fields = Object.keys(from).filter((k) => k !== 'type' && k !== 'widths' && chance(0.3));
      if (chance(0.3) && !fields.includes('id')) fields.push('id');
      const unset = ['group', 'locked', 'page'].filter((k) => !(k in from) && chance(0.4));
      // Points and widths go together, as LiveSync sends them.
      if (fields.includes('points') && typeOf(id) === 'path') (from.widths ? fields : unset).push('widths');
      const props = Object.fromEntries(fields.map((k) => [k, from[k]]));
      changes.push({ t: 'set', id, props, unset });
      wire.push({ t: 'set', id, fields: [...fields, ...unset], from: table.of(from) });
    } else if (r < 0.75) {
      changes.push({ t: 'del', id: anyId() });
      wire.push(changes.at(-1));
    } else if (r < 0.92) {
      const c = { t: 'move', id: anyId(), ...after(), ...withOrder() };
      changes.push(c);
      wire.push(c);
    } else {
      changes.push({ t: 'order', ids: Array.from({ length: int(8) }, anyId) });
      wire.push(changes.at(-1));
    }
  }

  const rebase = new RemoteRebase(changes);
  const out = lists.map((l, i) => rebase.list(l, i === 0));
  const listNo = objectTable();
  cases.push({
    lists: lists.map((l) => ({ list: listNo.of(l), els: l.map((e) => table.of(e)) })),
    changes: wire,
    out: out.map((l) => ({ list: listNo.of(l), els: l.map((e) => table.of(e)) })),
  });
}

writeFixture('remote', { ...table.packed(), cases });
