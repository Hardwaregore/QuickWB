// core/elements.ts: queries (elements-queries.json) and transforms (elements-transforms.json).
import { rng, writeFixture } from './lib.mjs';
import { BASE, Calls, SCALES, enc, makers, pack } from './geometry-lib.mjs';
import * as E from '../../../../src/core/elements.ts';

const rand = rng(2);
const m = makers(rand);
const HANDLES = ['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w'];

// ----- queries: [element, scale, geometry, hits, rects, sweeps]
const queries = [];
function query(el, s) {
  const { points, closed } = E.elementOutline(el, 8);
  const reach = el.style.strokeWidth / 2;
  const near = () => {
    const p = m.pick(points);
    const d = m.num(0, 3) * reach;
    const a = m.num(0, 7);
    return { x: p.x + d * Math.cos(a), y: p.y + d * Math.sin(a) };
  };
  const c = E.elementCenter(el);
  const hits = [c, ...Array.from({ length: 5 }, near), ...Array.from({ length: 4 }, () => m.point(s, 160))].map((p) => {
    const tol = m.pick([0, 0, 4, 10]) * s;
    return [p, tol, E.hitTest(el, p, tol), E.elementContainsPoint(el, p)];
  });
  const rects = Array.from({ length: 6 }, (_, i) => {
    const r = i < 3 ? { ...near(), w: m.num(0, 20) * s, h: m.num(0, 20) * s } : m.rect(s, i === 5 ? 400 : 150);
    return [r, E.elementIntersectsRect(el, r)];
  });
  rects.push(...[E.renderBounds(el)].map((r) => [r, E.elementIntersectsRect(el, r)]));
  const sweeps = Array.from({ length: 6 }, (_, i) => {
    const a = i < 3 ? near() : m.point(s, 160);
    const b = i === 0 ? a : i < 4 ? near() : m.point(s, 160);
    const tol = m.pick([0, 6]) * s;
    return [a, b, tol, E.segmentHitsElement(el, a, b, tol)];
  });
  const p = m.point(s);
  const linear = el.type === 'path' || el.type === 'line';
  queries.push([
    pack(el), s,
    enc({
      center: c, aabb: E.elementAABB(el), bounds: E.renderBounds(el), corners: E.elementCorners(el), outline: points, closed,
      p, local: E.toLocal(el, p), world: E.toWorld(el, p), erasable: E.isErasable(el),
      ...(linear ? { points: E.worldPoints(el) } : {}), ...(el.type === 'line' ? { ends: E.lineEnds(el) } : {}),
    }),
    enc(hits), enc(rects), enc(sweeps),
  ]);
}
for (const s of SCALES) for (let i = 0; i < 5; i++) for (const make of Object.values(m.kinds)) query(make(s), s);
// Degenerate boxes, no stroke, locked.
for (const [w, h] of [[0, 0], [40, 0], [0, 40]]) {
  for (const type of ['rect', 'ellipse', 'diamond', 'note', 'text']) {
    const el = { id: 'e', type, x: 5, y: 6, w, h, rotation: m.angle(), style: { ...BASE, fill: m.pick(['transparent', '#ffffff']) }, text: '' };
    query(el, 1);
    query({ ...el, rotation: 0, locked: true, style: { ...el.style, strokeWidth: 0 } }, 1);
  }
}
writeFixture('elements-queries', queries);

// ----- transforms
const calls = new Calls();
const packAll = (list) => list.map(pack);
const frameOf = (els) => {
  if (els.length === 1) {
    const c = E.elementCenter(els[0]);
    return { cx: c.x, cy: c.y, w: els[0].w, h: els[0].h, rotation: els[0].rotation };
  }
  const r = E.elementsAABB(els);
  return { cx: r.x + r.w / 2, cy: r.y + r.h / 2, w: r.w, h: r.h, rotation: 0 };
};
function resize(els, handle, pointer, opts) {
  const frame = frameOf(els);
  const out = E.resizeElements(els, frame, handle, pointer, opts);
  calls.add('resize', [packAll(els), frame, handle, pointer, opts.keepAspect, opts.fromCenter], [packAll(out.elements), out.frame]);
}
const OPTS = [[false, false], [true, false], [false, true], [true, true]].map(([keepAspect, fromCenter]) => ({ keepAspect, fromCenter }));
let turn = 0;
for (const make of Object.values(m.kinds)) {
  for (const handle of HANDLES) {
    for (const opts of OPTS) {
      const s = (calls.scale = SCALES[turn++ % 3]);
      resize([make(s)], handle, m.point(s, 200), opts);
    }
  }
}
for (let g = 0; g < 2; g++) {
  for (const handle of HANDLES) {
    for (const opts of OPTS) {
      const s = (calls.scale = SCALES[turn++ % 3]);
      const kinds = Object.values(m.kinds);
      const els = Array.from({ length: g === 0 ? 2 : 4 }, () => m.pick(kinds)(s));
      resize(els, handle, m.point(s, 300), opts);
    }
  }
}
calls.scale = 1;
// Every kind mirrored in a group, in a turned frame too (a caller may pass one).
for (const make of Object.values(m.kinds)) {
  const els = [make(1), m.kinds.path(1)];
  resize(els, 'e', { x: -900, y: 10 }, OPTS[0]);
  resize(els, 'se', { x: -900, y: -900 }, OPTS[0]);
  const frame = { ...frameOf(els), rotation: 0.4 };
  const out = E.resizeElements(els, frame, 's', { x: 20, y: -700 }, OPTS[0]);
  calls.add('resize', [packAll(els), frame, 's', { x: 20, y: -700 }, false, false], [packAll(out.elements), out.frame]);
}
resize([m.kinds.rect(1)], 'rotate', { x: 1, y: 1 }, OPTS[0]);
resize([m.kinds.rect(1)], 'mid', { x: 1, y: 1 }, OPTS[0]);
resize([m.kinds.rect(1)], 'se', { x: NaN, y: 1 }, OPTS[0]);
for (const h of HANDLES) resize([m.kinds.dot(1)], h, { x: 30, y: -20 }, OPTS[turn++ % 4]);

for (const s of SCALES) {
  calls.scale = s;
  for (const make of Object.values(m.kinds)) {
    const el = make(s);
    const pivot = m.point(s);
    const delta = m.num(-7, 7);
    calls.add('rotate', [[pack(el)], pivot, delta], packAll(E.rotateElements([el], pivot, delta)));
    const [dx, dy] = [m.num(-9, 9) * s, m.num(-9, 9) * s];
    calls.add('translate', [pack(el), dx, dy], pack(E.translateElement(el, dx, dy)));
    calls.add('relayout', [pack(el)], pack(E.relayout(el)));
    calls.add('clone', [pack({ ...el, locked: true }), dx, dy], pack(E.cloneElement({ ...el, locked: true }, dx, dy)));
  }
  for (const make of [m.kinds.line, m.kinds.curve, m.kinds.flatLine]) {
    for (const which of ['start', 'mid', 'end']) {
      for (const tol of [0, 5, 500]) {
        const el = make(s);
        const p = m.point(s);
        calls.add('moveLinePoint', [pack(el), which, p, tol * s], pack(E.moveLinePoint(el, which, p, tol * s)));
      }
    }
  }
}
calls.scale = 1;
const line = m.kinds.line(1);
calls.add('moveLinePoint', [pack(line), 'mid', { x: NaN, y: 0 }, 1], pack(line));
calls.add('rotate', [[pack(line)], { x: 0, y: 0 }, NaN], [pack(line)]);
calls.add('translate', [pack(line), NaN, 0], pack(line));

// ----- creation
const tools = ['select', 'hand', 'pen', 'pencil', 'highlighter', 'eraser', 'rect', 'ellipse', 'diamond', 'line', 'arrow', 'text', 'note', 'solve'];
const styleOf = (style) => pack({ id: '', style }).s;
for (const tool of tools) {
  for (const over of [{}, { stroke: 'ink', arrowEnd: 'none', arrowStart: 'dot' }, { fill: '#a5d8ff', dash: 'dotted', cornerRadius: 0.9, arrowEnd: 'dot' }]) {
    for (const zoom of [1, 1e-9, 2.5e8, 0, NaN]) {
      const prefs = { ...E.defaultPrefs(), ...over };
      calls.add('styleForTool', [styleOf(prefs), zoom, tool], styleOf(E.styleForTool(prefs, zoom, tool)));
    }
  }
}
calls.add('defaultPrefs', [], styleOf(E.defaultPrefs()));
for (const s of SCALES) {
  calls.scale = s;
  const st = m.style(s);
  const pts = Array.from({ length: 6 }, () => m.point(s));
  for (const list of [pts, pts.slice(0, 1), [], [...pts, { x: NaN, y: 1 }], [{ x: Infinity, y: 0 }]])
    for (const hl of [true, false]) calls.add('createPath', [list, styleOf(st), hl], pack(E.createPath(list, st, hl)));
  for (const [a, b] of [[pts[0], pts[1]], [pts[0], pts[0]], [pts[0], { x: NaN, y: 0 }], [{ x: NaN, y: 0 }, { x: NaN, y: 0 }]])
    calls.add('createLine', [a, b, styleOf(st)], pack(E.createLine(a, b, st)));
  for (const type of ['rect', 'ellipse', 'diamond', 'note']) {
    const r = m.rect(s);
    calls.add('createShape', [type, r, styleOf(st)], pack(E.createShape(type, r, st)));
  }
  for (const text of ['', 'one', 'one\r\ntwo\rthree\n', '好的 😀', '$5 and $10', 'tab\there'])
    calls.add('createText', [pts[2], text, styleOf(st)], pack(E.createText(pts[2], text, st)));
  calls.add('createFile', ['id', 'n', 'm', 5, pts[3], 1 / s, styleOf(st)], pack(E.createFile({ id: 'id', name: 'n', mime: 'm', size: 5 }, pts[3], 1 / s, st)));
}
calls.scale = 1;
calls.add('createShape', ['rect', { x: NaN, y: 1, w: -4, h: Infinity }, {}], pack(E.createShape('rect', { x: NaN, y: 1, w: -4, h: Infinity }, BASE)));
calls.add('createFile', ['id', 'n', 'm', -5, { x: 0, y: NaN }, 0, {}], pack(E.createFile({ id: 'id', name: 'n', mime: 'm', size: -5 }, { x: 0, y: NaN }, 0, BASE)));
writeFixture('elements-transforms', calls.list);
