// Random batches over random boards through server/liveops.ts, malformed operations included.
import { rng, writeFixture } from './lib.mjs';
import { applyOps, docElements, docFrom, mergeProps, parseOp } from '../../../../server/liveops.ts';

const cases = [];
for (let n = 0; n < 160; n++) {
  const rand = rng(7000 + n);
  const int = (k) => Math.floor(rand() * k);
  const pick = (list) => list[int(list.length)];
  // Every tenth board is large and gets many moves (the Swift port places those through a linked list).
  const big = n % 10 === 9;
  const size = big ? 240 : int(9);
  const names = Array.from({ length: size }, (_, i) => `e${i}`);
  const make = (id) => ({ id, type: pick(['rect', 'path']), x: int(50), ...(rand() < 0.3 ? { style: { stroke: 'ink', w: int(4) }, later: [1, { a: null }] } : {}) });
  const elements = names.map(make);
  if (n % 7 === 3) elements.push(make('e0'), { id: 'bad id', type: 'rect' }, { id: 'x' }, null, 'text');
  const anyId = () => (rand() < 0.75 && size > 0 ? pick(names) : `n${int(12)}`);
  const after = () => (rand() < 0.15 ? {} : { after: rand() < 0.2 ? null : anyId() });
  const ops = [];
  for (let k = 0; k < (big ? 60 : 1 + int(10)); k++) {
    const r = rand();
    if (r < 0.35) ops.push({ t: 'put', el: make(anyId()), ...after() });
    else if (r < 0.55) {
      const props = pick([
        { x: int(99) }, { style: { stroke: 'red' } }, { style: { w: null, dash: 'dotted' }, x: 1 }, { style: null }, { style: 'flat' },
        { id: 'other', type: 'text', y: 3 }, { constructor: 1, prototype: 2, z: { deep: [1, 2] } }, {},
      ]);
      ops.push({ t: 'set', id: anyId(), props, ...(rand() < 0.4 ? { unset: pick([['x'], ['style', 'nope'], ['id', 'type'], []]) } : {}) });
    } else if (r < 0.75) ops.push({ t: 'del', id: anyId() });
    else ops.push({ t: 'move', id: anyId(), ...after() });
  }
  const doc = docFrom(elements);
  const ignored = applyOps(doc, ops);
  cases.push({ elements, ops, ignored, after: docElements(doc) });
}

const wild = [
  null, 1, 'put', [], {}, { t: 'nope' }, { t: 'put' }, { t: 'put', el: { id: 'a' } }, { t: 'put', el: { id: 'a', type: 'rect' } },
  { t: 'put', el: { id: 'a', type: 'rect' }, after: 3 }, { t: 'put', el: { id: 'a', type: 'rect' }, after: null }, { t: 'put', el: { id: 'a b', type: 'rect' } },
  { t: 'put', el: { id: 'a', type: 'rect', extra: 1 }, after: 'b', junk: 2 }, { t: 'put', el: { id: 'a', type: 'rect' }, after: 'b c' },
  { t: 'put', el: { id: 'x'.repeat(200), type: '' } }, { t: 'put', el: { id: 'x'.repeat(201), type: 'rect' } },
  { t: 'set', id: 'a', props: {} }, { t: 'set', id: 'a' }, { t: 'set', id: 'a', props: [] }, { t: 'set', id: '', props: {} }, { t: 'set', id: 'a', props: { x: 1 }, unset: ['y'] },
  { t: 'set', id: 'a', props: {}, unset: [1] }, { t: 'set', id: 'a', props: {}, unset: 'y' }, { t: 'set', id: 'a', props: {}, unset: ['k'.repeat(65)] },
  { t: 'set', id: 'a', props: {}, unset: null }, { t: 'del', id: 'a' }, { t: 'del' }, { t: 'del', id: 7 }, { t: 'move', id: 'a' }, { t: 'move', id: 'a', after: null },
  { t: 'move', id: 'a', after: 'a' }, { t: 'move', id: 'a', after: {} }, { t: 'move', after: 'a' },
];
const merges = [
  [{ id: 'a', type: 'rect', style: { a: 1, b: 2 } }, { style: { b: 3, c: null } }, ['type', 'id', 'x']],
  [{ id: 'a', type: 'rect', style: null }, { style: { b: 3 } }, undefined],
  [{ id: 'a', type: 'rect', x: 1 }, { id: 'b', type: 'line', x: 2 }, ['x']],
].map(([el, props, unset]) => ({ el, props, unset, out: mergeProps(el, props, unset) }));

writeFixture('liveops', { cases, parse: wild.map((value) => ({ value, op: parseOp(value) })), merges });
