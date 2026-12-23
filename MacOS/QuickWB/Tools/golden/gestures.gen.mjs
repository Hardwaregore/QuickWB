// QuickWBTests/Fixtures/gestures.json: the web app's ToolController (src/tools/*) driven with scripted pointer and key
// events on a stub canvas, and what the store looks like after every step. BoardGestureTests.swift plays the same steps.
//
// A sequence: { start, camera, viewport, setup, steps: [{ do, d }] }. `d` holds what changed since the step before.
import './transformimports.mjs';

// ---- a browser with nothing in it
class Target {
  constructor() { this.listeners = new Map(); }
  addEventListener(type, fn) { (this.listeners.get(type) ?? this.listeners.set(type, new Set()).get(type)).add(fn); }
  removeEventListener(type, fn) { this.listeners.get(type)?.delete(fn); }
  fire(type, e) { for (const fn of [...(this.listeners.get(type) ?? [])]) fn({ preventDefault() {}, type, target: null, ...e }); }
}
globalThis.Element = class Element {};
globalThis.HTMLElement = class HTMLElement extends globalThis.Element {};
globalThis.Node = class Node {};
globalThis.window = new Target();
globalThis.document = Object.assign(new Target(), { activeElement: null, body: {} });
let clock = 1000;
Object.defineProperty(globalThis, 'performance', { value: { now: () => clock }, configurable: true });
let frames = new Map();
let frameId = 0;
globalThis.requestAnimationFrame = (fn) => (frames.set(++frameId, fn), frameId);
globalThis.cancelAnimationFrame = (id) => frames.delete(id);

const { rng, writeFixture } = await import('./lib.mjs');
const { tools } = await import('./elementgen.mjs');
const src = (name) => import(`../../../../src/${name}.ts`);
const { Store } = await src('core/store');
const { ToolController } = await src('tools/controller');
const { frameHandles, lineHandles, cropHandles, selectionFrame } = await src('core/handles');
const { worldToScreen } = await src('core/camera');
const { elementAABB } = await src('core/elements');
const { setQuestionDraft, setPendingSelection, pendingSelection } = await src('solve/question');
const { onGraphInteractRequest } = await src('graph/bus');

const VIEW = { w: 1000, h: 700 };
const MODS = [0, 0, 0, 0, 1, 1, 2, 3];
const round = (v) => {
  if (typeof v === 'number') return Math.round(v * 1e5) / 1e5 || 0;
  if (Array.isArray(v)) return v.map(round);
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).filter(([, x]) => x !== undefined).map(([k, x]) => [k, round(x)]));
  return v;
};

class Board {
  constructor(start, camera, setup) {
    clock = 1000;
    frames = new Map();
    this.canvas = Object.assign(new Target(), {
      style: {}, getBoundingClientRect: () => ({ left: 0, top: 0, width: VIEW.w, height: VIEW.h }), setPointerCapture() {}, releasePointerCapture() {}, hasPointerCapture: () => false,
    });
    const store = (this.store = new Store());
    this.calls = [];
    const say = (...c) => this.calls.push(c);
    setQuestionDraft(setup.question ?? '');
    setPendingSelection(null);
    onGraphInteractRequest((id) => say('graph', this.name(id)));
    store.loadDocument({ elements: start, camera });
    store.setViewport(VIEW);
    if (setup.locked) store.setToolLocked(true);
    if (setup.tool) store.setTool(setup.tool);
    if (setup.select) store.setSelection(setup.select);
    if (setup.view) store.setAccess('view');
    if (setup.crop) { store.setMode('export'); store.setCrop(setup.crop); }
    this.names = new Map(start.flatMap((el) => [[el.id, el.id], ...(el.group ? [[el.group, el.group]] : [])]));
    const app = { store, toast: (m) => say('toast', m), actions: { downloadFile: (id) => say('download', this.name(id)), solveRegion: (r) => say('solve', round(r)) } };
    this.tools = new ToolController(this.canvas, app);
    app.tools = this.tools;
    this.mods = 0;
    this.last = {};
    this.lastEls = new Map();
    this.delta(); // the state at the start is not recorded
  }

  name(id) {
    if (!this.names.has(id)) this.names.set(id, `new${this.names.size}`);
    return this.names.get(id);
  }

  packed(el) {
    return round({ ...el, id: this.name(el.id), ...(el.group ? { group: this.name(el.group) } : {}) });
  }

  state() {
    const s = this.store, o = s.overlay;
    const draft = o.draft ? round({ ...o.draft, id: 'draft' }) : null;
    return {
      order: s.elements.map((e) => this.name(e.id)),
      sel: s.elements.filter((e) => s.selection.has(e.id)).map((e) => this.name(e.id)),
      tool: s.tool, edit: s.editingId && this.name(s.editingId), camera: round(s.camera), crop: round(s.crop), solve: round(s.solve),
      hover: o.hoverId && this.name(o.hoverId), draft, marquee: round(o.marquee), erasing: [...(o.erasing ?? [])].map((id) => this.name(id)).sort(),
      trail: o.eraserTrail?.length ?? 0, undo: s.canUndo, redo: s.canRedo, dirty: s.hasUncommitted, held: round(pendingSelection()),
      cursor: this.canvas.style.cursor.startsWith('url') ? 'eraser' : this.canvas.style.cursor, busy: this.tools.isBusy(), calls: this.calls.splice(0),
    };
  }

  /** What is new since the last call. */
  delta() {
    const now = this.state();
    const d = {};
    for (const [k, v] of Object.entries(now)) {
      const json = JSON.stringify(v);
      if (k === 'calls' ? v.length > 0 : this.last[k] !== json) d[k] = v;
      this.last[k] = json;
    }
    const els = [];
    const seen = new Map();
    for (const el of this.store.elements) {
      seen.set(el.id, el);
      if (this.lastEls.get(el.id) !== el) els.push(this.packed(el));
    }
    this.lastEls = seen;
    if (els.length) d.els = els;
    return d;
  }

  pointer(type, x, y, mods, extra = {}) {
    this.mods = mods;
    this.canvas.fire(type, { pointerId: 1, pointerType: 'mouse', button: 0, buttons: 0, clientX: x, clientY: y, shiftKey: !!(mods & 1), altKey: !!(mods & 2), ...extra });
  }

  run([kind, ...a]) {
    const s = this.store;
    switch (kind) {
      case 'down': return this.pointer('pointerdown', a[0], a[1], a[2], { button: a[3] ?? 0, buttons: 1 });
      // [x, y, mods, points in between, pressed]
      case 'move': {
        const all = [...(a[3] ?? []), [a[0], a[1]]].map(([clientX, clientY]) => ({ clientX, clientY }));
        return this.pointer('pointermove', a[0], a[1], a[2], { buttons: a[4] ? 1 : 0, getCoalescedEvents: () => all });
      }
      case 'up': return this.pointer('pointerup', a[0], a[1], a[2]);
      case 'lost': return this.canvas.fire('lostpointercapture', { pointerId: 1 });
      case 'leave': return this.canvas.fire('pointerleave', { pointerId: 1, pointerType: 'mouse' });
      case 'mods': {
        const changed = this.mods ^ a[0];
        this.mods = a[0];
        return window.fire(changed & a[0] ? 'keydown' : 'keyup', { key: changed & 1 ? 'Shift' : 'Alt', shiftKey: !!(a[0] & 1), altKey: !!(a[0] & 2) });
      }
      case 'space': return window.fire(a[0] ? 'keydown' : 'keyup', { key: ' ', code: 'Space' });
      case 'cancel': return this.tools.cancelGesture();
      case 'wait': return void (clock += a[0]);
      case 'frame': {
        clock += 16;
        const due = [...frames.values()];
        frames.clear();
        for (const fn of due) fn(clock);
        return;
      }
      case 'tool': return s.setTool(a[0]);
      case 'lock': return s.setToolLocked(a[0]);
      case 'select': return s.setSelection(a[0]);
      case 'camera': return s.setCamera(a[0]);
      case 'export': return s.setMode('export'), s.setCrop(a[0]);
      case 'board': return s.setMode('board');
      case 'question': return setQuestionDraft(a[0]);
      case 'solve': return s.setSolve(a[0]);
      case 'undo': return s.undo();
      case 'redo': return s.redo();
      case 'done': return s.editingId !== null && s.setEditing(null), s.commit();
      default: throw new Error(kind);
    }
  }
}

const styles = [
  { stroke: 'ink', fill: 'transparent', strokeWidth: 2, dash: 'solid', opacity: 1, fontSize: 24, fontFamily: 'sans', textAlign: 'left', arrowStart: 'none', arrowEnd: 'none' },
  { stroke: '#e03131', fill: '#ffec99', strokeWidth: 4, dash: 'dashed', opacity: 0.5, fontSize: 16, fontFamily: 'mono', textAlign: 'center', arrowStart: 'none', arrowEnd: 'arrow' },
];
const TOOLS = ['select', 'hand', 'pen', 'pencil', 'highlighter', 'eraser', 'text', 'note', 'rect', 'ellipse', 'diamond', 'line', 'arrow', 'solve'];

const out = [];
function record(name, start, camera, setup, script) {
  const b = new Board(start, camera, setup);
  const steps = [];
  const go = (...cmd) => {
    b.run(cmd);
    steps.push({ do: round(cmd), d: b.delta() });
  };
  script(go, b);
  b.tools.destroy();
  out.push({ name, start: round(start), camera, setup, steps });
}

/** An element with nothing random about it. */
const el = (id, type, x, y, w, h, more = {}) => ({
  id, x, y, w, h, rotation: 0, style: styles[0], type,
  ...(type === 'path' ? { points: [0, 0, w / 2, h, w, 0], highlighter: false } : type === 'line' ? { points: [0, 0, w, h] } : type === 'image' ? { assetId: 'as1' }
    : type === 'file' ? { assetId: 'as2', name: 'a.txt', mime: 'text/plain', size: 5 }
    : type === 'graph' ? { title: '', xLabel: 'x', yLabel: 'y', curves: [], points: [], params: [], window: { xMin: -10, xMax: 10, yMin: -10, yMax: 10, zMin: 0, zMax: 0 }, yaw: 0, pitch: 0 }
    : { text: type === 'text' ? 'hello' : '' }), ...more,
});
const CAM = { x: 0, y: 0, z: 1 };
const drag = (go, points, mods = 0) => {
  const [first, ...rest] = points;
  go('down', first[0], first[1], mods);
  for (const p of rest) go('move', p[0], p[1], mods, null, true);
  const end = points[points.length - 1];
  go('up', end[0], end[1], mods);
};
const doubleClick = (go, x, y) => {
  for (let i = 0; i < 2; i++) { go('down', x, y, 0); go('wait', 60); go('up', x, y, 0); go('wait', 60); }
};

// ---- the rules of controller.ts, one by one
const trio = () => [el('a', 'rect', 100, 100, 200, 120, { style: styles[1] }), el('b', 'ellipse', 400, 100, 160, 160), el('c', 'text', 120, 400, 90, 30)];
record('select: click, shift toggles, empty clears', trio(), CAM, {}, (go) => {
  go('move', 200, 160, 0); go('down', 200, 160, 0); go('up', 200, 160, 0);
  go('down', 402, 180, 1); go('up', 402, 180, 1); go('down', 200, 160, 1); go('up', 200, 160, 1);
  go('down', 480, 180, 0); go('up', 480, 180, 0); go('down', 700, 500, 1); go('up', 700, 500, 1); go('down', 700, 500, 0); go('up', 700, 500, 0); go('leave');
});
record('select: move, axis, duplicate, inside the frame', trio(), CAM, { select: ['a'] }, (go) => {
  drag(go, [[200, 160], [201, 161], [230, 190], [260, 200]]); drag(go, [[260, 200], [300, 210]], 1);
  go('down', 300, 200, 0); go('move', 340, 260, 0, null, true); go('mods', 2); go('mods', 3); go('mods', 1); go('mods', 0); go('up', 340, 260, 0);
  drag(go, [[340, 260], [400, 300]], 2); go('undo'); go('undo'); go('redo');
});
record('select: resize every handle', [el('a', 'rect', 300, 200, 200, 120, { style: styles[1] })], CAM, { select: ['a'] }, (go, b) => {
  const at = () => frameHandles(selectionFrame(b.store.selectedElements()), b.store.camera);
  for (const h of at()) {
    const now = at().find((k) => k.id === h.id);
    if (!now) continue;
    go('move', now.x, now.y, 0); go('down', now.x + 1, now.y - 1, 0); go('move', now.x + 30, now.y + 22, 0, null, true); go('mods', 1); go('mods', 3); go('mods', 2); go('up', now.x + 30, now.y + 22, 2);
  }
});
record('select: past itself, turned, text and image keep their aspect', [
  el('r', 'rect', 100, 100, 150, 90, { rotation: 0.5 }), el('t', 'text', 400, 100, 60, 30), el('i', 'image', 100, 400, 200, 100), el('p', 'path', 500, 400, 120, 80),
], CAM, {}, (go, b) => {
  for (const id of ['r', 't', 'i', 'p']) {
    go('select', [id]);
    const hs = frameHandles(selectionFrame(b.store.selectedElements()), b.store.camera);
    for (const which of ['se', 'w']) {
      const h = hs.find((k) => k.id === which);
      if (!h) continue;
      go('down', h.x, h.y, 0); go('move', h.x + 40, h.y + 10, 0, null, true); go('mods', 1); go('move', h.x - 300, h.y - 200, 1, null, true); go('mods', 0); go('up', h.x + 25, h.y + 15, 0);
    }
  }
  go('select', ['r', 'i']);
  const h = frameHandles(selectionFrame(b.store.selectedElements()), b.store.camera).find((k) => k.id === 'rotate');
  go('down', h.x, h.y, 0); go('move', h.x + 80, h.y + 30, 0, null, true); go('mods', 1); go('move', h.x + 140, h.y + 60, 1, null, true); go('up', h.x + 140, h.y + 60, 1);
});
record('select: line ends and bend', [el('l', 'line', 100, 100, 300, 100), el('k', 'line', 100, 400, 12, 8, { style: styles[1] })], CAM, { select: ['l'] }, (go, b) => {
  for (const id of ['start', 'end', 'mid']) {
    const h = lineHandles(b.store.getElement('l'), b.store.camera).find((k) => k.id === id);
    go('move', h.x, h.y, 0); go('down', h.x, h.y, 0); go('move', h.x + 13, h.y - 41, 0, null, true); go('mods', 1); go('up', h.x + 13, h.y - 41, 1);
  }
  go('down', 106, 404, 0); go('up', 106, 404, 0); go('move', 106, 404, 0); go('move', 100, 400, 0); drag(go, [[106, 404], [150, 440]]);
});
record('select: small things', [el('s', 'rect', 100, 100, 12, 10), el('n', 'rect', 200, 100, 200, 6), el('d', 'path', 300, 300, 0, 0, { points: [0, 0] })], CAM, {}, (go) => {
  for (const [id, x, y] of [['s', 106, 105], ['n', 300, 103], ['d', 300, 300]]) {
    go('select', [id]); go('move', x, y, 0); drag(go, [[x, y], [x + 20, y + 10]]);
  }
});
record('select: marquee', trio(), CAM, { select: ['c'] }, (go) => {
  drag(go, [[60, 60], [150, 150], [700, 300], [380, 90]]); go('down', 60, 380, 1); go('move', 300, 500, 1, null, true); go('cancel');
  go('down', 60, 380, 1); go('move', 300, 500, 1, null, true); go('up', 300, 500, 1);
});
record('select: double clicks', [
  ...trio(), el('d', 'file', 600, 100, 200, 80), el('g', 'graph', 600, 300, 300, 200), el('u', 'diamond', 100, 500, 160, 120), el('q', 'line', 400, 500, 100, 60), el('x', 'rect', 700, 550, 80, 60, { locked: true, text: 'no' }),
], CAM, {}, (go) => {
  for (const [x, y] of [[200, 160], [480, 180], [140, 415], [700, 140], [750, 400], [180, 560], [450, 530], [740, 580], [320, 650]]) {
    doubleClick(go, x, y); go('wait', 500); go('done');
  }
  go('down', 320, 20, 0); go('up', 320, 20, 0); go('wait', 100); go('down', 327, 20, 0); go('up', 327, 20, 0); go('wait', 400); go('down', 327, 20, 0); go('up', 327, 20, 0);
});
record('a press while text is edited ends the editing', trio(), CAM, {}, (go) => {
  doubleClick(go, 200, 160); go('down', 480, 180, 0); go('move', 500, 200, 0, null, true); go('up', 500, 200, 0); go('down', 480, 180, 0); go('up', 480, 180, 0);
});
record('pen and highlighter', [], { x: -50, y: 20, z: 2 }, { tool: 'pen' }, (go) => {
  go('move', 100, 100, 0); go('down', 100, 100, 0); go('move', 110, 108, 0, [[102, 101], [102.3, 101.2], [105, 104]], true);
  go('move', 180, 140, 0, [[120, 120], [140, 131], [160, 137]], true); go('move', 180.2, 140.1, 0, null, true); go('up', 181, 140, 0);
  go('down', 300, 300, 0); go('up', 300, 300, 0); go('tool', 'highlighter'); drag(go, [[200, 200], [260, 210], [300, 190]]);
  go('down', 400, 300, 0); go('move', 430, 320, 0, null, true); go('cancel'); go('move', 440, 330, 0, null, true); go('up', 440, 330, 0);
  go('down', 400, 300, 0); go('move', 430, 320, 0, null, true); go('tool', 'pen'); go('up', 440, 330, 0); go('down', 500, 300, 0); go('move', 530, 320, 0, null, true); go('lost');
});
record('eraser', [
  el('a', 'rect', 100, 100, 100, 100), el('b', 'path', 300, 100, 100, 60), el('i', 'image', 250, 90, 200, 120), el('l', 'path', 300, 260, 100, 60, { locked: true }), el('f', 'rect', 500, 100, 80, 80, { style: styles[1] }), el('g', 'line', 500, 300, 90, 90, { group: 'g1' }), el('h', 'line', 700, 300, 90, 90, { group: 'g1' }),
], CAM, { tool: 'eraser' }, (go) => {
  go('move', 90, 150, 0); go('down', 90, 150, 0); go('frame'); go('move', 130, 150, 0, null, true); go('frame'); go('move', 340, 130, 0, null, true); go('move', 350, 320, 0, null, true); go('up', 350, 320, 0);
  for (let i = 0; i < 22; i++) go('frame');
  go('undo'); go('down', 540, 140, 0); go('cancel'); drag(go, [[480, 350], [560, 340]]); go('frame');
});
record('shapes and the note', [], { x: 10, y: 10, z: 0.5 }, { tool: 'rect' }, (go) => {
  go('down', 100, 100, 0); go('move', 101, 102, 0, null, true); go('move', 180, 140, 0, null, true); go('mods', 1); go('mods', 3); go('mods', 2); go('mods', 0); go('up', 180, 140, 0);
  go('tool', 'ellipse'); drag(go, [[300, 100], [240, 60]], 1); go('tool', 'diamond'); drag(go, [[300, 300], [302, 301]]); go('lock', true); drag(go, [[300, 300], [380, 350]], 2); drag(go, [[500, 300], [580, 350]]);
  go('tool', 'note'); go('down', 600, 200, 0); go('up', 601, 200, 0); go('done'); go('lock', false); go('tool', 'note'); drag(go, [[700, 400], [760, 500]]); go('done');
  go('tool', 'rect'); go('down', 100, 500, 0); go('move', 200, 600, 0, null, true); go('cancel'); go('up', 200, 600, 0);
});
record('lines and arrows', [], CAM, { tool: 'line' }, (go) => {
  drag(go, [[100, 100], [101, 101], [200, 130]]); go('tool', 'arrow'); go('down', 300, 300, 0); go('move', 380, 310, 0, null, true); go('mods', 1); go('up', 380, 340, 1); go('tool', 'arrow'); drag(go, [[500, 500], [502, 502]]);
});
record('text', [el('a', 'rect', 100, 100, 200, 120), el('s', 'ellipse', 400, 100, 200, 120, { style: styles[1], text: 'x' }), el('i', 'image', 650, 100, 200, 120)], { x: 0, y: 0, z: 1 }, { tool: 'text' }, (go) => {
  go('move', 500, 160, 0);
  for (const [x, y] of [[180, 160], [402, 160], [750, 160], [300, 500]]) { go('tool', 'text'); go('down', x, y, 0); go('move', x + 2, y, 0, null, true); go('up', x + 2, y, 0); go('done'); }
  go('tool', 'text'); go('lock', true); go('down', 500, 600, 0); go('up', 500, 600, 0); go('down', 520, 400, 0); go('up', 520, 400, 0); go('down', 520, 400, 0); go('move', 600, 420, 0, null, true); go('up', 600, 420, 0);
});
record('solve', trio(), { x: 0, y: 0, z: 1.5 }, { tool: 'solve' }, (go) => {
  drag(go, [[100, 100], [104, 103]]); drag(go, [[100, 100], [104, 103], [300, 260]]); go('down', 400, 300, 0); go('move', 500, 400, 0, null, true); go('cancel'); go('down', 400, 300, 0); go('move', 500, 302, 0, null, true); go('up', 500, 302, 0);
  go('question', ' why? '); drag(go, [[500, 400], [350, 200]]); go('tool', 'solve'); go('lock', true); drag(go, [[500, 400], [350, 200]]); go('solve', { rect: { x: 1, y: 2, w: 3, h: 4 }, phase: 'working' }); drag(go, [[500, 400], [350, 200]]);
});
record('export', trio(), { x: -20, y: 5, z: 0.8 }, { crop: { x: 50, y: 40, w: 500, h: 400 }, tool: 'pen' }, (go, b) => {
  for (const h of cropHandles(b.store.crop, b.store.camera).slice(0, 5)) { go('move', h.x, h.y, 0); go('down', h.x, h.y, 0); go('move', h.x + 20, h.y - 15, 0, null, true); go('up', h.x + 20, h.y - 15, 0); }
  go('move', 200, 200, 0); drag(go, [[200, 200], [240, 260]]); go('move', 900, 650, 0); drag(go, [[900, 650], [700, 500]]); drag(go, [[100, 600], [103, 604]]); go('down', 200, 200, 0); go('move', 300, 300, 0, null, true); go('cancel');
  go('space', true); drag(go, [[500, 500], [450, 480]]); go('space', false); go('board'); go('move', 200, 200, 0);
});
record('pan', trio(), { x: 0, y: 0, z: 2 }, { tool: 'hand' }, (go) => {
  go('move', 300, 300, 0); drag(go, [[300, 300], [350, 280], [360, 270]]); go('tool', 'rect'); go('space', true); drag(go, [[300, 300], [250, 290]]); go('space', false);
  go('down', 300, 300, 0, 1); go('move', 320, 340, 0, null, true); go('up', 320, 340, 0); go('down', 300, 300, 0); go('move', 340, 340, 0, null, true); go('space', true); go('up', 340, 340, 0); go('space', false);
});
record('view only', trio(), CAM, { view: true, select: ['a'] }, (go) => {
  go('move', 200, 160, 0); go('move', 300, 220, 0); drag(go, [[200, 160], [240, 200]]); doubleClick(go, 200, 160); go('tool', 'pen'); drag(go, [[300, 300], [340, 320]]); go('tool', 'eraser'); drag(go, [[90, 150], [340, 150]]);
  go('tool', 'rect'); drag(go, [[300, 300], [340, 320]]); go('tool', 'text'); go('down', 200, 160, 0); go('up', 200, 160, 0); go('down', 700, 600, 0); go('up', 700, 600, 0);
});

// ---- random hands
for (let n = 0; n < 60; n++) {
  const rand = rng(7000 + n);
  const g = tools(rand, styles);
  const { pick, chance, int } = g;
  const start = Array.from({ length: 4 + int(5) }, (_, i) => {
    const e = g.element(`e${i}`);
    return { ...e, x: Math.round(rand() * 800), y: Math.round(rand() * 550), ...(e.type === 'image' && chance(0.4) ? { page: 1 } : {}) };
  });
  const camera = { x: Math.round((rand() - 0.5) * 200), y: Math.round((rand() - 0.5) * 200), z: pick([1, 1, 0.5, 1.7, 3]) };
  record(`random ${n}`, start, camera, { tool: pick(TOOLS), locked: chance(0.3), view: n % 15 === 14 }, (go, b) => {
    const s = b.store;
    const num = (v) => Math.round(v * 4) / 4;
    const anywhere = () => [num(rand() * VIEW.w), num(rand() * VIEW.h)];
    /** Mostly somewhere that means something: an element, a handle. */
    const place = () => {
      const sel = s.selectedElements();
      if (sel.length > 0 && s.tool === 'select' && chance(0.5)) {
        const frame = selectionFrame(sel);
        const hs = sel.length === 1 && sel[0].type === 'line' ? lineHandles(sel[0], s.camera) : frame ? frameHandles(frame, s.camera) : [];
        if (hs.length) { const h = pick(hs); return [num(h.x + (rand() - 0.5) * 8), num(h.y + (rand() - 0.5) * 8)]; }
      }
      if (s.elements.length > 0 && chance(0.75)) {
        const box = elementAABB(pick(s.elements));
        const p = worldToScreen(s.camera, { x: box.x + box.w * rand(), y: box.y + box.h * rand() });
        if (p.x > 0 && p.y > 0 && p.x < VIEW.w && p.y < VIEW.h) return [num(p.x), num(p.y)];
      }
      return anywhere();
    };
    for (let k = 0; k < 9; k++) {
      go('wait', chance(0.7) ? 600 : 40);
      if (chance(0.25)) go('tool', chance(0.5) ? 'select' : pick(TOOLS));
      if (chance(0.1)) go('lock', chance(0.5));
      if (chance(0.12)) go(pick(['undo', 'redo']));
      if (s.editingId !== null && chance(0.5)) go('done');
      let [x, y] = place();
      let mods = pick(MODS);
      if (chance(0.5)) go('move', x, y, mods);
      if (chance(0.15)) doubleClick(go, x, y);
      go('down', x, y, mods, chance(0.05) ? 1 : 0);
      const aim = [(rand() - 0.5) * 260, (rand() - 0.5) * 260];
      for (let m = int(5); m > 0; m--) {
        if (chance(0.15)) { mods = pick([mods ^ 1, mods ^ 2]); go('mods', mods); }
        const from = [x, y];
        x = num(x + (aim[0] * rand()) / 2);
        y = num(y + (aim[1] * rand()) / 2);
        const between = chance(0.4) ? [0.3, 0.6].map((t) => [num(from[0] + (x - from[0]) * t + rand() * 6), num(from[1] + (y - from[1]) * t)]) : null;
        go('move', x, y, mods, between, true);
        if (chance(0.04)) go('camera', { x: s.camera.x + 10, y: s.camera.y - 5, z: s.camera.z * 1.1 });
      }
      go(...pick([['up', x, y, mods], ['up', x, y, mods], ['up', x, y, mods], ['up', x, y, mods], ['up', x + 1, y, mods], ['cancel'], ['lost']]));
      go('up', x, y, mods);
    }
  });
}
writeFixture('gestures', { viewport: VIEW, styles, sequences: out.map((q) => pack(q)) });

/** Styles by number, and only the fields of an element that differ from what it was. */
function pack(q) {
  const style = (e) => {
    const i = styles.findIndex((s) => JSON.stringify(round(s)) === JSON.stringify(e.style));
    return i < 0 ? e : { ...e, style: i };
  };
  const known = new Map(q.start.map((e) => [e.id, style(e)]));
  const steps = q.steps.map(({ do: cmd, d }) => {
    if (d.draft) d.draft = style(d.draft);
    if (!d.els) return { do: cmd, d };
    const els = d.els.map((e) => {
      const now = style(e);
      const was = known.get(e.id);
      known.set(e.id, now);
      if (!was || Object.keys(was).some((k) => !(k in now))) return { ...now, whole: true };
      return Object.fromEntries(Object.entries(now).filter(([k, v]) => k === 'id' || JSON.stringify(v) !== JSON.stringify(was[k])));
    });
    return { do: cmd, d: { ...d, els } };
  });
  return { ...q, start: q.start.map(style), steps };
}
