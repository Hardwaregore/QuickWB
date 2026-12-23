// Random command sequences through the web's Store. After every command: the elements (numbered objects, so
// identity is checked too), the selection, the flags and the notifications.
import './transformimports.mjs';
import { rng, writeFixture } from './lib.mjs';
import { TYPES, interner, objectTable, tools } from './elementgen.mjs';

const { Store } = await import('../../../../src/core/store.ts');

const TOOLS = ['select', 'hand', 'pen', 'pencil', 'highlighter', 'eraser', 'rect', 'ellipse', 'diamond', 'line', 'arrow', 'text', 'note', 'solve'];
const table = objectTable();
const intern = interner();
const styles = (({ style }) => Array.from({ length: 12 }, () => style('ellipse')))(tools(rng(1)));
const sequences = [];

for (let n = 0; n < 36; n++) {
  const t = tools(rng(5000 + n), styles);
  const { rand, int, pick, chance } = t;
  const typeOf = (id) => TYPES[(id.charCodeAt(0) + id.charCodeAt(id.length - 1) * 3) % TYPES.length];
  const make = (id) => intern(t.element(id, typeOf(id)));
  const store = new Store();
  const lists = objectTable();
  let kinds = [];
  let refused = 0;
  store.onRefused = () => refused++;
  store.subscribe((c) => kinds.push([...c].sort().join(' ')));

  let next = 0;
  const known = () => (store.elements.length > 0 ? pick(store.elements).id : 'none');
  const anyId = () => (chance(0.85) ? known() : pick(['none', `n${int(40)}`]));
  const some = (max) => Array.from({ length: 1 + int(max) }, anyId);
  const change = (el) => intern({ ...el, ...pick([{ x: t.num() }, { y: t.num() }, { style: t.style(el.type) }, { group: pick(['g1', 'g2']) }, { locked: true }]) });

  const remote = () => {
    const changes = [];
    const wire = [];
    const after = () => (chance(0.2) ? {} : { after: chance(0.15) ? null : anyId() });
    const order = store.elements.map((e) => e.id).sort(() => rand() - 0.5);
    for (let k = 0; k < 1 + int(4); k++) {
      const r = rand();
      if (r < 0.4) {
        const el = make(chance(0.6) ? `r${next++}` : anyId());
        const c = { t: 'put', el, ...after(), ...(chance(0.4) ? { order: [...order, el.id] } : {}) };
        changes.push(c);
        wire.push({ ...c, el: table.of(el) });
      } else if (r < 0.7) {
        const id = anyId();
        const from = make(id);
        const fields = ['x', 'y', 'w', 'h', 'rotation', 'style', 'group'].filter((f) => f in from && chance(0.4));
        const unset = ['group', 'locked'].filter((f) => !(f in from) && chance(0.4));
        changes.push({ t: 'set', id, props: Object.fromEntries(fields.map((f) => [f, from[f]])), unset });
        wire.push({ t: 'set', id, fields: [...fields, ...unset], from: table.of(from) });
      } else if (r < 0.85) {
        changes.push({ t: 'del', id: anyId() });
        wire.push(changes.at(-1));
      } else if (r < 0.95) {
        changes.push({ t: 'move', id: anyId(), ...after() });
        wire.push(changes.at(-1));
      } else {
        changes.push({ t: 'order', ids: some(6) });
        wire.push(changes.at(-1));
      }
    }
    store.applyRemote(changes);
    return ['remote', wire];
  };

  const commands = [
    [6, () => {
      const els = Array.from({ length: 1 + int(3) }, () => make(chance(0.9) ? `n${next++}` : anyId()));
      const select = chance(0.4);
      store.addElements(els, { select });
      return ['add', els.map(table.of), select];
    }],
    [7, () => {
      const els = store.elements.filter(() => chance(0.3)).map((e) => (chance(0.85) ? change(e) : e));
      if (chance(0.1)) els.push(make('none'));
      store.updateElements(els);
      return ['update', els.map(table.of)];
    }],
    [3, () => { const ids = some(3); store.removeElements(ids); return ['remove', ids]; }],
    [2, () => {
      const list = store.elements.filter(() => chance(0.9)).sort(() => (chance(0.2) ? 1 : 0));
      if (chance(0.2)) list.push(make(`n${next++}`));
      store.setElements(list);
      return ['set', list.map(table.of)];
    }],
    [8, () => (store.commit(), ['commit'])],
    [2, () => (store.rollback(), ['rollback'])],
    [6, () => (store.undo(), ['undo'])],
    [5, () => (store.redo(), ['redo'])],
    [6, () => { const ids = chance(0.2) ? [] : some(3); store.setSelection(ids); return ['select', ids]; }],
    [3, () => { const id = chance(0.3) ? null : anyId(); store.setEditing(id); return ['edit', id]; }],
    [3, () => { const tool = chance(0.6) ? 'select' : pick(TOOLS); store.setTool(tool); return ['tool', tool]; }],
    [8, remote],
    [1, () => { const a = pick(['edit', 'live', 'view']); store.setAccess(a); return ['access', a]; }],
    [1, () => {
      // Every third element gets another size, whatever its version.
      const w = 1 + int(50);
      store.refit((el) => (el.id.charCodeAt(el.id.length - 1) % 3 === 0 ? intern({ ...el, w }) : el));
      return ['refit', w];
    }],
    [1, () => {
      const patch = { hoverId: chance(0.4) ? null : anyId(), erasing: new Set(chance(0.4) ? [] : some(3)) };
      // (A new set always counts as a change on the web.)
      if (patch.erasing.size === 0 && store.overlay.erasing.size === 0) patch.erasing = store.overlay.erasing;
      else if ([...patch.erasing].sort().join() === [...store.overlay.erasing].sort().join()) patch.erasing = store.overlay.erasing;
      store.setOverlay(patch);
      return ['overlay', patch.hoverId, [...patch.erasing]];
    }],
    [1, () => { const m = pick(['board', 'export']); store.setMode(m); return ['mode', m]; }],
    [1, () => { const c = chance(0.3) ? null : { x: int(3), y: 0, w: 5, h: 5 }; store.setCrop(c); return ['crop', c]; }],
    [1, () => {
      const c = { x: int(3), y: int(3), z: pick([1, 2, 1e20, 1e-20, 0, -1]) };
      store.setCamera(c);
      return ['camera', c];
    }],
    [1, () => { const p = pick([{ stroke: '#e03131' }, { strokeWidth: 8, dash: 'dashed' }, { cornerRadius: 0.25 }, {}]); store.setPrefs(p); return ['prefs', p]; }],
    [0.3, () => {
      const els = Array.from({ length: int(6) }, () => make(`n${next++}`));
      const camera = pick([undefined, { x: int(3), y: 1, z: 2 }]);
      store.loadDocument({ elements: els, camera });
      return ['load', els.map(table.of), camera ?? null];
    }],
  ];
  const total = commands.reduce((s, [w]) => s + w, 0);

  const steps = [];
  for (let k = 0; k < 90; k++) {
    let r = rand() * total;
    const [, run] = commands.find(([w]) => (r -= w) < 0) ?? commands[0];
    kinds = [];
    refused = 0;
    const cmd = run();
    // A board that is view only for long teaches little.
    const flags = [store.canUndo, store.canRedo, store.hasUncommitted, store.readOnly].map(Number).join('');
    steps.push({
      cmd,
      list: lists.of(store.elements),
      kept: lists.of(store.committedElements),
      els: store.elements.map(table.of),
      sel: [...store.selection].sort(),
      flags,
      tool: store.tool,
      ...(store.editingId === null ? {} : { editing: store.editingId }),
      ...(store.overlay.hoverId === null && store.overlay.erasing.size === 0 ? {} : { overlay: [store.overlay.hoverId, [...store.overlay.erasing].sort()] }),
      camera: [store.camera.x, store.camera.y, store.camera.z],
      kinds,
      refused,
    });
    if (store.readOnly && chance(0.3)) (kinds = []), store.setAccess('live'), steps.push({ cmd: ['live'] });
  }
  // All the way back and forth again: every snapshot.
  kinds = [];
  const walk = [];
  while (store.canUndo && !store.readOnly) (store.undo(), walk.push(store.elements.map(table.of)));
  while (store.canRedo && !store.readOnly) (store.redo(), walk.push(store.elements.map(table.of)));
  sequences.push({ steps, walk });
}

writeFixture('store', { ...table.packed(), sequences });
