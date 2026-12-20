/** The shared operation code of live boards (server/liveops.ts), run by the rooms and by LiveSync alike. */
import { describe, expect, it } from 'vitest';
import {
  applyOp,
  applyOps,
  docElements,
  docFrom,
  emptyDoc,
  isLiveElement,
  mergeProps,
  parseOp,
  parseOps,
  type LiveDoc,
} from '../server/liveops.ts';
import type { LiveOp } from '../server/protocol-live.ts';

const el = (id: string, extra: Record<string, unknown> = {}): Record<string, unknown> => ({ id, type: 'rect', x: 0, y: 0, ...extra });

function doc(...ids: string[]): LiveDoc {
  return docFrom(ids.map((id) => el(id)));
}

const order = (d: LiveDoc): string[] => docElements(d).map((e) => e['id'] as string);

describe('documents', () => {
  it('builds from stored elements, skipping invalid ones and repeated ids', () => {
    const d = docFrom([el('a'), { id: 'b' }, { type: 'rect' }, 'x', null, el('a', { x: 9 }), el('c'), { id: 'bad id', type: 'rect' }, [el('z')]]);
    expect(order(d)).toEqual(['a', 'c']);
    expect(d.els.get('a')).toEqual(el('a'));
    expect(docElements(emptyDoc())).toEqual([]);
    expect(docFrom([])).toEqual({ els: new Map(), order: [] });
  });

  it('accepts as an element only an object with a valid id and a type', () => {
    expect(isLiveElement(el('a'))).toBe(true);
    expect(isLiveElement({ id: 'a', type: 'anything' })).toBe(true);
    expect(isLiveElement({ id: 'a' })).toBe(false);
    expect(isLiveElement({ id: 'a', type: 3 })).toBe(false);
    expect(isLiveElement({ id: '', type: 'rect' })).toBe(false);
    expect(isLiveElement({ id: 'x'.repeat(201), type: 'rect' })).toBe(false);
    expect(isLiveElement({ id: 'a/b', type: 'rect' })).toBe(false);
    expect(isLiveElement([])).toBe(false);
    expect(isLiveElement(null)).toBe(false);
  });
});

describe('put', () => {
  it('adds on top when `after` is absent or unknown, at the bottom for null, directly above `after` otherwise', () => {
    const d = doc('a', 'b');
    expect(applyOp(d, { t: 'put', el: el('top') })).toBe('applied');
    expect(applyOp(d, { t: 'put', el: el('bottom'), after: null })).toBe('applied');
    expect(applyOp(d, { t: 'put', el: el('mid'), after: 'a' })).toBe('applied');
    expect(applyOp(d, { t: 'put', el: el('lost'), after: 'nowhere' })).toBe('applied');
    expect(order(d)).toEqual(['bottom', 'a', 'mid', 'b', 'top', 'lost']);
  });

  it('puts two inserts above the same element in arrival order: the later one directly above it', () => {
    const d = doc('e', 'x');
    applyOps(d, [
      { t: 'put', el: el('p1'), after: 'e' },
      { t: 'put', el: el('p2'), after: 'e' },
    ]);
    expect(order(d)).toEqual(['e', 'p2', 'p1', 'x']);
  });

  it('replaces an element with the same id in its place, whatever `after` says', () => {
    const d = doc('a', 'b', 'c');
    expect(applyOp(d, { t: 'put', el: el('b', { x: 7 }), after: null })).toBe('applied');
    expect(order(d)).toEqual(['a', 'b', 'c']);
    expect(d.els.get('b')).toEqual(el('b', { x: 7 }));
  });

  it('can stack an element above one put earlier in the same batch', () => {
    const d = doc('a');
    applyOps(d, [
      { t: 'put', el: el('n1'), after: null },
      { t: 'put', el: el('n2'), after: 'n1' },
    ]);
    expect(order(d)).toEqual(['n1', 'n2', 'a']);
  });

  it('ignores a malformed element', () => {
    const d = doc('a');
    expect(applyOp(d, { t: 'put', el: { id: 'x' } })).toBe('ignored');
    expect(order(d)).toEqual(['a']);
  });
});

describe('set', () => {
  it('merges props shallowly, removes `unset`, and never changes id or type', () => {
    const d = docFrom([el('a', { x: 1, y: 2, text: 'hi', locked: true })]);
    expect(applyOp(d, { t: 'set', id: 'a', props: { x: 5, id: 'other', type: 'ellipse', text: 'there' }, unset: ['locked', 'id', 'type'] })).toBe(
      'applied',
    );
    expect(d.els.get('a')).toEqual({ id: 'a', type: 'rect', x: 5, y: 2, text: 'there' });
    expect(order(d)).toEqual(['a']);
  });

  it('merges style field by field, and replaces it whole when either side is not an object', () => {
    const base = el('a', { style: { stroke: '#000000', fill: 'transparent', dash: 'solid' } });
    expect(mergeProps(base, { style: { stroke: '#ff0000' } })['style']).toEqual({ stroke: '#ff0000', fill: 'transparent', dash: 'solid' });
    // Two people changing different style fields both win.
    const d = docFrom([base]);
    applyOps(d, [
      { t: 'set', id: 'a', props: { style: { stroke: '#ff0000' } } },
      { t: 'set', id: 'a', props: { style: { dash: 'dashed' } } },
    ]);
    expect(d.els.get('a')!['style']).toEqual({ stroke: '#ff0000', fill: 'transparent', dash: 'dashed' });
    expect(mergeProps(el('b', { style: 'odd' }), { style: { stroke: '#ff0000' } })['style']).toEqual({ stroke: '#ff0000' });
    expect(mergeProps(base, { style: null })['style']).toBeNull();
    // Only `style` is merged: other objects are replaced.
    expect(mergeProps(el('c', { curves: { a: 1, b: 2 } }), { curves: { a: 3 } })['curves']).toEqual({ a: 3 });
  });

  it('skips forbidden and undefined keys and leaves the original object alone', () => {
    const original = el('a', { x: 1 });
    const props = JSON.parse('{"__proto__": {"polluted": true}, "constructor": 1, "prototype": 2, "x": 2, "y": 3}') as Record<string, unknown>;
    const merged = mergeProps(original, { ...props, w: undefined });
    expect(merged).toEqual({ id: 'a', type: 'rect', x: 2, y: 3 });
    expect(Object.getPrototypeOf(merged)).toBe(Object.prototype);
    expect(({} as Record<string, unknown>)['polluted']).toBeUndefined();
    expect(Object.hasOwn(merged, 'constructor')).toBe(false);
    expect(original).toEqual(el('a', { x: 1 }));
    expect(merged).not.toBe(original);
    expect(mergeProps(original, {}, ['__proto__', 'constructor'])).toEqual(original);
  });

  it('is ignored for an element that is gone', () => {
    const d = doc('a');
    expect(applyOp(d, { t: 'set', id: 'gone', props: { x: 1 } })).toBe('ignored');
    expect(d.els.has('gone')).toBe(false);
    expect(order(d)).toEqual(['a']);
  });
});

describe('del and move', () => {
  it('deletes, and ignores a delete of something not there', () => {
    const d = doc('a', 'b', 'c');
    expect(applyOp(d, { t: 'del', id: 'b' })).toBe('applied');
    expect(applyOp(d, { t: 'del', id: 'b' })).toBe('ignored');
    expect(order(d)).toEqual(['a', 'c']);
    expect(d.els.has('b')).toBe(false);
  });

  it('moves above `after`, to the bottom for null, to the top when absent or unknown', () => {
    const d = doc('a', 'b', 'c', 'd');
    applyOp(d, { t: 'move', id: 'd', after: 'a' });
    expect(order(d)).toEqual(['a', 'd', 'b', 'c']);
    applyOp(d, { t: 'move', id: 'c', after: null });
    expect(order(d)).toEqual(['c', 'a', 'd', 'b']);
    applyOp(d, { t: 'move', id: 'c' });
    expect(order(d)).toEqual(['a', 'd', 'b', 'c']);
    applyOp(d, { t: 'move', id: 'a', after: 'unknown' });
    expect(order(d)).toEqual(['d', 'b', 'c', 'a']);
  });

  it('ignores a move of an element that is gone, or above itself', () => {
    const d = doc('a', 'b');
    expect(applyOp(d, { t: 'move', id: 'zz', after: null })).toBe('ignored');
    expect(applyOp(d, { t: 'move', id: 'a', after: 'a' })).toBe('ignored');
    expect(order(d)).toEqual(['a', 'b']);
  });

  it('makes delete win: sets and moves after it are ignored and reported, a later put brings it back on purpose', () => {
    const d = doc('a', 'b');
    const ignored = applyOps(d, [
      { t: 'del', id: 'a' },
      { t: 'set', id: 'a', props: { x: 1 } },
      { t: 'move', id: 'a', after: null },
      { t: 'del', id: 'a' },
      { t: 'set', id: 'b', props: { x: 2 } },
    ]);
    expect(ignored).toEqual(['a', 'a']);
    expect(order(d)).toEqual(['b']);
    applyOp(d, { t: 'put', el: el('a') });
    expect(order(d)).toEqual(['b', 'a']);
  });

  it('gives the same result to everyone who applies the same operations in the same order', () => {
    const ops: LiveOp[] = [
      { t: 'put', el: el('x'), after: null },
      { t: 'move', id: 'b', after: 'x' },
      { t: 'set', id: 'x', props: { style: { stroke: '#123456' } } },
      { t: 'del', id: 'c' },
      { t: 'put', el: el('y'), after: 'b' },
    ];
    const one = doc('a', 'b', 'c');
    const two = doc('a', 'b', 'c');
    applyOps(one, ops);
    for (const op of ops) applyOp(two, op);
    expect(docElements(one)).toEqual(docElements(two));
    expect(order(one)).toEqual(['x', 'b', 'y', 'a']);
  });
});

describe('parsing untrusted operations', () => {
  it('keeps well-formed operations as they are', () => {
    expect(parseOp({ t: 'put', el: el('a') })).toEqual({ t: 'put', el: el('a') });
    expect(parseOp({ t: 'put', el: el('a'), after: null })).toEqual({ t: 'put', el: el('a'), after: null });
    expect(parseOp({ t: 'put', el: el('a'), after: 'b' })).toEqual({ t: 'put', el: el('a'), after: 'b' });
    expect(parseOp({ t: 'set', id: 'a', props: { x: 1 } })).toEqual({ t: 'set', id: 'a', props: { x: 1 } });
    expect(parseOp({ t: 'set', id: 'a', props: {}, unset: ['locked'] })).toEqual({ t: 'set', id: 'a', props: {}, unset: ['locked'] });
    expect(parseOp({ t: 'del', id: 'a', extra: 1 })).toEqual({ t: 'del', id: 'a' });
    expect(parseOp({ t: 'move', id: 'a' })).toEqual({ t: 'move', id: 'a' });
    expect(parseOp({ t: 'move', id: 'a', after: null })).toEqual({ t: 'move', id: 'a', after: null });
    expect(parseOp({ t: 'move', id: 'a', after: 'b' })).toEqual({ t: 'move', id: 'a', after: 'b' });
  });

  it('refuses malformed operations', () => {
    const bad: unknown[] = [
      null,
      'put',
      [],
      { t: 'order', ids: [] },
      { t: 'put' },
      { t: 'put', el: { id: 'a' } },
      { t: 'put', el: el('a'), after: 3 },
      { t: 'put', el: el('a'), after: 'not an id' },
      { t: 'set', id: 'a' },
      { t: 'set', id: 'a', props: [] },
      { t: 'set', id: 'a', props: null },
      { t: 'set', id: 3, props: {} },
      { t: 'set', id: 'a', props: {}, unset: 'locked' },
      { t: 'set', id: 'a', props: {}, unset: [1] },
      { t: 'set', id: 'a', props: {}, unset: ['k'.repeat(65)] },
      { t: 'del' },
      { t: 'del', id: '' },
      { t: 'move', id: 'a', after: {} },
      { t: 'move', id: 'bad id' },
    ];
    for (const value of bad) expect(parseOp(value), JSON.stringify(value)).toBeNull();
  });

  it('parses a list whole or not at all, up to a maximum', () => {
    const ops = [{ t: 'put', el: el('a') }, { t: 'del', id: 'a' }];
    expect(parseOps(ops, 2)).toEqual(ops);
    expect(parseOps(ops, 1)).toBeNull();
    expect(parseOps([...ops, { t: 'bad' }], 10)).toBeNull();
    expect(parseOps([], 0)).toEqual([]);
    expect(parseOps({ length: 1, 0: ops[0] }, 10)).toBeNull();
    expect(parseOps(null, 10)).toBeNull();
  });

  it('parses JSON with forbidden keys without letting them through when applied', () => {
    const op = parseOp(JSON.parse('{"t":"set","id":"a","props":{"__proto__":{"x":1},"type":"ellipse","y":4}}'));
    expect(op).not.toBeNull();
    const d = docFrom([el('a')]);
    applyOp(d, op!);
    expect(d.els.get('a')).toEqual({ id: 'a', type: 'rect', x: 0, y: 4 });
    expect(Object.getPrototypeOf(d.els.get('a'))).toBe(Object.prototype);
  });
});
