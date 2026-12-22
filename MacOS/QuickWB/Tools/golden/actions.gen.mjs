// Random editing commands (core/actions.ts) on boards with every kind of element. Ids the app makes up are
// replaced by "new<n>" in the order they are met (elements bottom to top, id before group).
import './transformimports.mjs';
import { rng, writeFixture } from './lib.mjs';
import { TYPES, tools } from './elementgen.mjs';

const actions = await import('../../../../src/core/actions.ts');
const { Store } = await import('../../../../src/core/store.ts');

const sequences = [];
const styleNumbers = new Map();
const styleNo = (style) => {
  const key = JSON.stringify(style);
  if (!styleNumbers.has(key)) styleNumbers.set(key, styleNumbers.size);
  return styleNumbers.get(key);
};
const pack = (els) => els.map((el) => ({ ...el, style: styleNo(el.style) }));
const styles = (({ style }) => Array.from({ length: 12 }, () => style('ellipse')))(tools(rng(1)));
for (let n = 0; n < 30; n++) {
  const t = tools(rng(9000 + n), styles);
  const { rand, int, pick, chance, num } = t;
  const store = new Store();
  const names = new Map();
  const nameOf = (id, given) => {
    if (id === undefined || id === null) return id;
    if (!names.has(id)) names.set(id, given ? id : `new${names.size}`);
    return names.get(id);
  };
  let seen = [];
  const canon = (els) => els.map((el) => ({ ...el, id: nameOf(el.id), ...(el.group === undefined ? {} : { group: nameOf(el.group) }) }));
  const make = (k) => Array.from({ length: k }, (_, i) => {
    const el = t.element(`e${n}-${names.size}-${i}`, pick(TYPES));
    nameOf(el.id, true);
    nameOf(el.group, true);
    return el;
  });
  const start = make(4 + int(5));
  const viewport = pick([{ w: 1000, h: 800 }, { w: 600, h: 900 }, { w: 1440, h: 900 }]);
  store.loadDocument({ elements: start, camera: { x: num(), y: num(), z: pick([1, 0.25, 3, 1e-6, 1e6]) } });
  store.setViewport(viewport);
  const camera = store.camera;

  const patch = () => {
    const p = {};
    const s = t.style('rect');
    for (let k = 0; k < 1 + int(3); k++) {
      const key = pick(Object.keys(s));
      p[key] = s[key];
    }
    if (chance(0.25)) p.cornerRadius = pick([0.2, 0.9, -1]);
    return p;
  };
  const rect = () => ({ x: num(), y: num(), w: t.size(1200), h: t.size(900) });
  const area = () => ({ x: int(300), y: int(80), w: pick([0, 100, 700]), h: pick([200, 600]) });
  const anyId = () => (store.elements.length > 0 ? pick(store.elements).id : 'none');

  const commands = [
    [10, () => { const ids = store.elements.filter(() => chance(0.4)).map((e) => e.id); store.setSelection(ids); return ['select', ids.map((id) => names.get(id))]; }],
    [1, () => (actions.deleteSelection(store), ['deleteSelection'])],
    [3, () => (actions.duplicateSelection(store), ['duplicateSelection'])],
    [4, () => (actions.groupSelection(store), ['groupSelection'])],
    [2, () => (actions.ungroupSelection(store), ['ungroupSelection'])],
    [2, () => (actions.selectAll(store), ['selectAll'])],
    [6, () => { const d = pick(['front', 'back', 'forward', 'backward']); actions.reorderSelection(store, d); return ['reorderSelection', d]; }],
    [3, () => { const d = [pick([0, 1, -10]), pick([0, 10])]; actions.nudgeSelection(store, ...d); return ['nudgeSelection', ...d]; }],
    [9, () => { const p = patch(); const preview = chance(0.3); actions.applyStyle(store, p, { preview }); return ['applyStyle', p, preview]; }],
    [2, () => {
      const els = make(1 + int(3));
      const c = chance(0.5) ? null : { x: num(), y: num() };
      actions.insertElements(store, els, c ?? undefined);
      return ['insertElements', pack(els), c];
    }],
    [1, () => {
      const free = area();
      const content = chance(0.5) ? null : t.content('graph');
      content ? actions.insertGraph(store, free, content) : actions.insertGraph(store, free);
      return ['insertGraph', free, content];
    }],
    [2, () => (actions.lockSelection(store), ['lockSelection'])],
    [1, () => { const id = anyId(); actions.unlockElement(store, id); return ['unlockElement', names.get(id) ?? id]; }],
    [1, () => (actions.unlockAll(store), ['unlockAll'])],
    [0.2, () => (actions.clearBoard(store), ['clearBoard'])],
    [2, () => { const d = pick([1, -1]); actions.zoomStep(store, d); return ['zoomStep', d]; }],
    [1, () => (actions.zoomReset(store), ['zoomReset'])],
    [3, () => { const a = chance(0.5) ? null : area(); actions.zoomToFit(store, a ?? undefined); return ['zoomToFit', a]; }],
    [1, () => { const r = rect(); actions.zoomToRect(store, r, 40); return ['zoomToRect', r, 40]; }],
    [2, () => { const c = { x: num(), y: num(), z: pick([1, 0.5, 2, 1e-9, 1e9]) }; store.setCamera(c); return ['setCamera', c]; }],
    [2, () => { const id = chance(0.6) ? null : anyId(); store.setEditing(id); return ['setEditing', id === null ? null : (names.get(id) ?? id)]; }],
    [1, () => { const tool = pick(['select', 'pen', 'rect']); store.setTool(tool); return ['setTool', tool]; }],
    [3, () => (store.undo(), ['undo'])],
    [2, () => (store.redo(), ['redo'])],
    [1, () => (store.commit(), ['commit'])],
    [1, () => (store.rollback(), ['rollback'])],
  ];
  const total = commands.reduce((s, [w]) => s + w, 0);
  const steps = [];
  for (let k = 0; k < 45; k++) {
    let r = rand() * total;
    const [, run] = commands.find(([w]) => (r -= w) < 0) ?? commands[0];
    const before = store.elements;
    const cmd = run();
    const c = store.camera;
    // Only the elements that are other objects than after the step before; `order` says which are there.
    const els = canon(store.elements);
    const changed = els.filter((_, i) => !seen.includes(store.elements[i]));
    seen = [...store.elements];
    steps.push({
      cmd,
      order: els.map((e) => e.id),
      changed: pack(changed),
      ...(before === store.elements ? { same: true } : {}),
      sel: [...store.selection].map((id) => names.get(id)).sort(),
      flags: [store.canUndo, store.canRedo, store.hasUncommitted].map(Number).join(''),
      tool: store.tool,
      camera: [c.x, c.y, c.z],
      style: chance(0.3) ? actions.currentStyle(store) : null,
      prefs: chance(0.1) ? store.prefs : null,
      center: Object.values(actions.viewportCenter(store)),
    });
  }
  sequences.push({ start: pack(start), viewport, camera, steps });
}
writeFixture('actions', { styles: [...styleNumbers.keys()].map((k) => JSON.parse(k)), sequences });
