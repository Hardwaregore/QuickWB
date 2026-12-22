import { describe, expect, it } from 'vitest';
import { patchElement, type RemoteChange } from '../src/core/remote';
import { Store } from '../src/core/store';
import type { ChangeKind, PathElement, ShapeElement, WBElement } from '../src/core/types';
import { ids, rect } from './helpers';

function spy(store: Store) {
  const calls: ChangeKind[][] = [];
  store.subscribe((c) => calls.push([...c].sort()));
  return calls;
}

/** A store holding `els`, committed as one step after an empty start. */
function board(...names: string[]): Store {
  const s = new Store();
  s.loadDocument({ elements: names.map((n) => rect(n)) });
  return s;
}

function x(s: Store, id: string): number | undefined {
  return s.getElement(id)?.x;
}

function moved(s: Store, id: string, to: number): WBElement {
  return { ...(s.getElement(id) as ShapeElement), x: to };
}

describe('applyRemote change kinds', () => {
  it('put adds on top, above `after`, or at the bottom', () => {
    const s = board('a', 'b', 'c');
    s.applyRemote([{ t: 'put', el: rect('top') }]);
    s.applyRemote([{ t: 'put', el: rect('above-a'), after: 'a' }]);
    s.applyRemote([{ t: 'put', el: rect('bottom'), after: null }]);
    s.applyRemote([{ t: 'put', el: rect('lost'), after: 'nope' }]);
    expect(ids(s.elements)).toEqual(['bottom', 'a', 'above-a', 'b', 'c', 'top', 'lost']);
  });

  it('puts in one batch stack in sequence', () => {
    const s = board('a', 'b');
    s.applyRemote([
      { t: 'put', el: rect('p'), after: 'a' },
      { t: 'put', el: rect('q'), after: 'a' }, // directly above a, so below p
      { t: 'put', el: rect('r'), after: 'p' },
      { t: 'put', el: rect('z1'), after: null },
      { t: 'put', el: rect('z0'), after: null },
      { t: 'put', el: rect('t1') },
      { t: 'put', el: rect('t2'), after: 't1' },
      { t: 'put', el: rect('t3') },
    ]);
    expect(ids(s.elements)).toEqual(['z0', 'z1', 'a', 'q', 'p', 'r', 'b', 't1', 't2', 't3']);
  });

  it('put replaces in place and keeps exactly the given object', () => {
    const s = board('a', 'b', 'c');
    const a = s.elements[0];
    const c = s.elements[2];
    const b2 = rect('b', 50);
    s.applyRemote([{ t: 'put', el: b2, after: null }]);
    expect(ids(s.elements)).toEqual(['a', 'b', 'c']);
    expect(s.elements[1]).toBe(b2);
    expect(s.getElement('b')).toBe(b2);
    expect(s.elements[0]).toBe(a);
    expect(s.elements[2]).toBe(c);
  });

  it('set merges shallowly, unsets fields, never touches id and skips missing elements', () => {
    const s = board('a', 'b');
    const b = s.elements[1];
    const calls = spy(s);
    s.applyRemote([
      { t: 'set', id: 'a', props: { x: 7, text: 'hi', id: 'evil' } },
      { t: 'set', id: 'gone', props: { x: 1 } },
    ]);
    const a = s.getElement('a') as ShapeElement;
    expect(a).toMatchObject({ id: 'a', x: 7, text: 'hi', y: 0 });
    expect(s.elements[1]).toBe(b);
    s.applyRemote([{ t: 'set', id: 'a', props: {}, unset: ['text', 'id'] }]);
    expect('text' in (s.getElement('a') as object)).toBe(false);
    expect(s.getElement('a')?.id).toBe('a');
    expect(calls).toEqual([['elements'], ['elements']]);
  });

  it('a set that changes nothing keeps identity and does not notify', () => {
    const s = board('a');
    const a = s.elements[0];
    const before = s.elements;
    const calls = spy(s);
    s.applyRemote([{ t: 'set', id: 'a', props: { x: 0, text: '' }, unset: ['nothere'] }]);
    expect(s.elements).toBe(before);
    expect(s.elements[0]).toBe(a);
    expect(calls).toEqual([]);
  });

  it('set ignores __proto__ keys', () => {
    const el = rect('a');
    const out = patchElement(el, JSON.parse('{"__proto__": {"polluted": 1}, "x": 3}') as Record<string, unknown>);
    expect(out.x).toBe(3);
    expect((out as unknown as Record<string, unknown>).polluted).toBeUndefined();
    expect(Object.getPrototypeOf(out)).toBe(Object.prototype);
  });

  it('del removes; unknown ids are no-ops', () => {
    const s = board('a', 'b', 'c');
    const calls = spy(s);
    s.applyRemote([{ t: 'del', id: 'nope' }]);
    expect(calls).toEqual([]);
    s.applyRemote([{ t: 'del', id: 'b' }]);
    expect(ids(s.elements)).toEqual(['a', 'c']);
    expect(s.getElement('b')).toBeUndefined();
  });

  it('order: listed ids at the bottom in that order, unknown skipped, unlisted on top in relative order', () => {
    const s = board('a', 'b', 'c', 'd', 'e');
    const before = [...s.elements];
    s.applyRemote([{ t: 'order', ids: ['d', 'zz', 'b', 'd'] }]);
    expect(ids(s.elements)).toEqual(['d', 'b', 'a', 'c', 'e']);
    for (const el of s.elements) expect(before).toContain(el);
    const calls = spy(s);
    s.applyRemote([{ t: 'order', ids: ['d', 'b', 'a', 'c', 'e'] }]);
    expect(calls).toEqual([]);
  });

  it('combines kinds in one batch in sequence', () => {
    const s = board('a', 'b');
    const n = rect('n');
    s.applyRemote([
      { t: 'put', el: n },
      { t: 'set', id: 'n', props: { x: 4 } },
      { t: 'order', ids: ['n'] },
      { t: 'del', id: 'a' },
      { t: 'put', el: rect('m'), after: 'n' },
      { t: 'del', id: 'm' },
      { t: 'put', el: rect('a', 9), after: 'n' },
    ]);
    expect(ids(s.elements)).toEqual(['n', 'a', 'b']);
    expect(x(s, 'n')).toBe(4);
    expect(x(s, 'a')).toBe(9);
  });

  it('ignores malformed changes', () => {
    const s = board('a');
    const before = s.elements;
    s.applyRemote([
      null as unknown as RemoteChange,
      { t: 'put' } as unknown as RemoteChange,
      { t: 'set', id: 'a' } as unknown as RemoteChange,
      { t: 'what', id: 'a' } as unknown as RemoteChange,
    ]);
    expect(s.elements).toBe(before);
  });
});

describe('applyRemote and the widths of a path', () => {
  const pen: PathElement = { ...rect('p'), type: 'path', points: [0, 0, 5, 5, 10, 10], highlighter: false, widths: [1, 2, 3] };

  it('patchElement keeps widths that fit the points and drops those that do not', () => {
    expect(patchElement(pen, { points: [0, 0, 6, 6, 12, 12] })).toMatchObject({ widths: [1, 2, 3] });
    const other = patchElement(pen, { points: [0, 0, 6, 6] });
    expect('widths' in other).toBe(false);
    expect(other).toMatchObject({ points: [0, 0, 6, 6] });
    expect(patchElement(pen, { points: [0, 0, 6, 6], widths: [1, 2] })).toMatchObject({ widths: [1, 2] });
    expect('widths' in patchElement(pen, {}, ['widths'])).toBe(false);
    expect(patchElement(pen, { widths: pen.widths })).toBe(pen);
  });

  it('an undo step holding the old widths does not bring them back onto other points', () => {
    const s = new Store();
    s.loadDocument({ elements: [pen] });
    s.updateElements([{ ...pen, x: 9 }]);
    s.commit();
    s.applyRemote([{ t: 'set', id: 'p', props: { points: [0, 0, 6, 6] } }]);
    s.undo();
    expect(s.elements[0]).toMatchObject({ x: 0, points: [0, 0, 6, 6] });
    expect('widths' in s.elements[0]).toBe(false);
  });
});

describe('applyRemote and history', () => {
  it('makes no undo step and keeps the store committed', () => {
    const s = board('a');
    const calls = spy(s);
    s.applyRemote([{ t: 'put', el: rect('r') }, { t: 'set', id: 'a', props: { x: 3 } }]);
    expect(s.canUndo).toBe(false);
    expect(s.canRedo).toBe(false);
    expect(s.hasUncommitted).toBe(false);
    expect(s.committedElements).toBe(s.elements);
    expect(calls).toEqual([['elements']]);
    s.undo();
    expect(ids(s.elements)).toEqual(['a', 'r']);
  });

  it('undo does not delete remotely added elements; redo keeps them', () => {
    const s = board('a');
    s.addElements([rect('l')]);
    s.commit();
    s.applyRemote([{ t: 'put', el: rect('r'), after: 'a' }]);
    expect(ids(s.elements)).toEqual(['a', 'r', 'l']);
    s.undo();
    expect(ids(s.elements)).toEqual(['a', 'r']);
    s.redo();
    expect(ids(s.elements)).toEqual(['a', 'r', 'l']);
  });

  it('a remotely added element is placed above `after` in older snapshots, on top where `after` is missing', () => {
    const s = board('a', 'b');
    s.addElements([rect('l')]);
    s.commit();
    s.applyRemote([{ t: 'put', el: rect('r'), after: 'l' }, { t: 'put', el: rect('q'), after: 'a' }]);
    expect(ids(s.elements)).toEqual(['a', 'q', 'b', 'l', 'r']);
    s.undo();
    expect(ids(s.elements)).toEqual(['a', 'q', 'b', 'r']);
  });

  it('undo and redo never resurrect remotely deleted elements', () => {
    const s = board('a', 'b');
    s.updateElements([moved(s, 'a', 5)]);
    s.commit();
    s.updateElements([moved(s, 'a', 10)]);
    s.commit();
    s.undo(); // a at 5, a step to redo
    s.applyRemote([{ t: 'del', id: 'a' }]);
    expect(ids(s.elements)).toEqual(['b']);
    s.redo();
    expect(ids(s.elements)).toEqual(['b']);
    s.undo();
    s.undo();
    expect(ids(s.elements)).toEqual(['b']);
    expect(s.canUndo).toBe(false);
  });

  it('a remote set patches each snapshot while older local versions keep their own other fields', () => {
    const s = board('a');
    s.updateElements([moved(s, 'a', 5)]);
    s.commit();
    s.applyRemote([{ t: 'set', id: 'a', props: { text: 'remote' } }]);
    expect(s.getElement('a')).toMatchObject({ x: 5, text: 'remote' });
    s.undo();
    expect(s.getElement('a')).toMatchObject({ x: 0, text: 'remote' });
    s.redo();
    expect(s.getElement('a')).toMatchObject({ x: 5, text: 'remote' });
  });

  it('a remote set of a field the local user changed wins in every snapshot', () => {
    const s = board('a');
    s.updateElements([moved(s, 'a', 5)]);
    s.commit();
    s.applyRemote([{ t: 'set', id: 'a', props: { x: 100 } }]);
    s.undo();
    expect(x(s, 'a')).toBe(100);
  });

  it('a remote set reaches snapshots where the element was deleted locally', () => {
    const s = board('a', 'b');
    s.removeElements(['a']);
    s.commit();
    s.applyRemote([{ t: 'set', id: 'a', props: { text: 'remote' } }]);
    expect(ids(s.elements)).toEqual(['b']);
    s.undo();
    expect(s.getElement('a')).toMatchObject({ text: 'remote' });
  });

  it('a remote put of a locally created element still lets undo remove it', () => {
    const s = board('a');
    s.addElements([rect('l')]);
    s.commit();
    const l2 = rect('l', 40);
    s.applyRemote([{ t: 'put', el: l2 }]);
    expect(s.getElement('l')).toBe(l2);
    s.undo();
    expect(ids(s.elements)).toEqual(['a']);
    s.redo();
    expect(s.getElement('l')).toBe(l2);
  });

  it('a remote put of an element deleted locally adds it everywhere', () => {
    const s = board('a', 'b');
    s.removeElements(['a']);
    s.commit();
    const a2 = rect('a', 40);
    s.applyRemote([{ t: 'put', el: a2, after: null }]);
    expect(ids(s.elements)).toEqual(['a', 'b']);
    s.undo();
    expect(ids(s.elements)).toEqual(['a', 'b']);
    expect(s.getElement('a')).toBe(a2);
  });

  it('a remote order applies to every snapshot', () => {
    const s = board('a', 'b', 'c');
    s.addElements([rect('l')]);
    s.commit();
    s.applyRemote([{ t: 'order', ids: ['c', 'b', 'a'] }]);
    expect(ids(s.elements)).toEqual(['c', 'b', 'a', 'l']);
    s.undo();
    expect(ids(s.elements)).toEqual(['c', 'b', 'a']);
  });

  it('only notifies elements when just a snapshot changed', () => {
    const s = board('a');
    s.removeElements(['a']);
    s.commit();
    const before = s.elements;
    const calls = spy(s);
    s.applyRemote([{ t: 'set', id: 'a', props: { x: 1 } }]);
    expect(s.elements).toBe(before);
    expect(calls).toEqual([]);
  });
});

describe('applyRemote during a gesture', () => {
  function dragging() {
    const s = board('a', 'b', 'c');
    s.updateElements([moved(s, 'a', 50)]); // a drag in progress
    expect(s.hasUncommitted).toBe(true);
    return s;
  }

  it('keeps the gesture and merges the remote change; commit makes one local step', () => {
    const s = dragging();
    const calls = spy(s);
    s.applyRemote([{ t: 'set', id: 'b', props: { x: 9 } }, { t: 'put', el: rect('r') }]);
    expect(calls).toEqual([['elements']]);
    expect(s.hasUncommitted).toBe(true);
    expect(s.canUndo).toBe(true);
    expect(x(s, 'a')).toBe(50);
    expect(x(s, 'b')).toBe(9);
    expect(ids(s.committedElements)).toEqual(['a', 'b', 'c', 'r']);
    expect(s.committedElements.find((e) => e.id === 'b')?.x).toBe(9);
    s.commit();
    expect(s.hasUncommitted).toBe(false);
    s.undo();
    expect(x(s, 'a')).toBe(0);
    expect(x(s, 'b')).toBe(9);
    expect(ids(s.elements)).toEqual(['a', 'b', 'c', 'r']);
    expect(s.canUndo).toBe(false);
  });

  it('rollback returns to the committed state, which includes the remote change', () => {
    const s = dragging();
    s.applyRemote([{ t: 'set', id: 'b', props: { x: 9 } }, { t: 'put', el: rect('r') }, { t: 'del', id: 'c' }]);
    s.rollback();
    expect(s.hasUncommitted).toBe(false);
    expect(x(s, 'a')).toBe(0);
    expect(x(s, 'b')).toBe(9);
    expect(ids(s.elements)).toEqual(['a', 'b', 'r']);
  });

  it('a remote change to the dragged element lands in both copies', () => {
    const s = dragging();
    s.applyRemote([{ t: 'set', id: 'a', props: { text: 'r' } }]);
    expect(s.getElement('a')).toMatchObject({ x: 50, text: 'r' });
    s.rollback();
    expect(s.getElement('a')).toMatchObject({ x: 0, text: 'r' });
  });

  it('stays uncommitted even when the remote change overwrites the whole gesture', () => {
    const s = dragging();
    const a = rect('a', 3);
    s.applyRemote([{ t: 'put', el: a }]);
    expect(s.getElement('a')).toBe(a);
    expect(s.hasUncommitted).toBe(true);
    s.rollback();
    expect(s.getElement('a')).toBe(a);
  });

  it('a remote delete of the dragged element removes it; the gesture ends empty', () => {
    const s = dragging();
    s.applyRemote([{ t: 'del', id: 'a' }]);
    expect(ids(s.elements)).toEqual(['b', 'c']);
    s.updateElements([rect('a', 70)]); // the drag's next move: ignored, a is gone
    s.commit();
    expect(ids(s.elements)).toEqual(['b', 'c']);
    s.undo();
    expect(ids(s.elements)).toEqual(['b', 'c']);
  });
});

describe('applyRemote identity', () => {
  it('unchanged elements and untouched snapshots keep their identity', () => {
    const s = board('a', 'b', 'c');
    s.updateElements([moved(s, 'c', 5)]);
    s.commit();
    const old = s.elements;
    s.applyRemote([{ t: 'set', id: 'b', props: { x: 2 } }]);
    expect(s.elements).not.toBe(old);
    expect(s.elements[0]).toBe(old[0]);
    expect(s.elements[2]).toBe(old[2]);
    s.undo();
    // The older snapshot shared b's object with the newer one, and still does after the patch.
    const bNew = s.getElement('b');
    s.redo();
    expect(s.getElement('b')).toBe(bNew);
  });

  it('a set on an element not in any snapshot leaves every array alone', () => {
    const s = board('a');
    s.addElements([rect('b')]);
    s.commit();
    const now = s.elements;
    s.applyRemote([{ t: 'set', id: 'zz', props: { x: 2 } }, { t: 'del', id: 'zz' }]);
    expect(s.elements).toBe(now);
  });
});

describe('applyRemote selection, overlay and editing', () => {
  it('drops removed ids from the selection', () => {
    const s = board('a', 'b');
    s.setSelection(['a', 'b']);
    const calls = spy(s);
    s.applyRemote([{ t: 'del', id: 'a' }]);
    expect([...s.selection]).toEqual(['b']);
    expect(calls).toEqual([['elements', 'selection']]);
  });

  it('keeps the selection when a selected element is replaced', () => {
    const s = board('a');
    s.setSelection(['a']);
    const calls = spy(s);
    s.applyRemote([{ t: 'put', el: rect('a', 4) }]);
    expect([...s.selection]).toEqual(['a']);
    expect(calls).toEqual([['elements']]);
  });

  it('stops editing a removed element, keeps editing a replaced one', () => {
    const s = board('a', 'b');
    s.setEditing('a');
    s.updateElements([{ ...(s.getElement('a') as ShapeElement), text: 'typing' }]);
    const calls = spy(s);
    s.applyRemote([{ t: 'put', el: rect('a', 0, 0, 10, 10, 'theirs') }]);
    expect(s.editingId).toBe('a');
    expect(calls).toEqual([['elements']]);
    // The editor's next write wins.
    s.updateElements([{ ...(s.getElement('a') as ShapeElement), text: 'mine' }]);
    s.commit();
    expect((s.getElement('a') as ShapeElement).text).toBe('mine');
    s.applyRemote([{ t: 'del', id: 'a' }]);
    expect(s.editingId).toBeNull();
    expect(calls.at(-1)).toEqual(['editing', 'elements', 'selection']);
  });

  it('clears hover and eraser ids of removed elements', () => {
    const s = board('a', 'b');
    s.setOverlay({ hoverId: 'a', erasing: new Set(['a', 'b']) });
    const calls = spy(s);
    s.applyRemote([{ t: 'del', id: 'b' }]);
    expect(s.overlay.hoverId).toBe('a');
    expect([...s.overlay.erasing]).toEqual(['a']);
    expect(calls).toEqual([['elements', 'overlay']]);
    s.applyRemote([{ t: 'del', id: 'a' }]);
    expect(s.overlay.hoverId).toBeNull();
    expect(s.overlay.erasing.size).toBe(0);
  });

  it('listeners may call back into the store', () => {
    const s = board('a');
    const seen: string[][] = [];
    let once = true;
    s.subscribe((kinds) => {
      seen.push(ids(s.elements));
      if (kinds.has('elements') && once) {
        once = false;
        s.applyRemote([{ t: 'put', el: rect('nested') }]);
        s.addElements([rect('local')]);
        s.commit();
      }
    });
    s.applyRemote([{ t: 'put', el: rect('r') }]);
    expect(ids(s.elements)).toEqual(['a', 'r', 'nested', 'local']);
    expect(seen[0]).toEqual(['a', 'r']);
    s.undo();
    expect(ids(s.elements)).toEqual(['a', 'r', 'nested']);
  });
});

describe('getElement and committedElements', () => {
  it('finds elements after every kind of edit', () => {
    const s = board('a', 'b');
    expect(s.getElement('b')?.id).toBe('b');
    s.updateElements([moved(s, 'b', 3)]);
    expect(x(s, 'b')).toBe(3);
    expect(s.committedElements.find((e) => e.id === 'b')?.x).toBe(0);
    s.removeElements(['a']);
    expect(s.getElement('a')).toBeUndefined();
    s.addElements([rect('a', 8)]);
    expect(x(s, 'a')).toBe(8);
    s.refit((el) => (el.id === 'a' ? { ...el, w: 99 } : el));
    expect(s.getElement('a')?.w).toBe(99);
    s.rollback();
    expect(x(s, 'a')).toBe(0);
    expect(s.getElement('nope')).toBeUndefined();
  });

  it('returns the first element of a duplicated id', () => {
    const s = new Store();
    const first = rect('d', 1);
    s.setElements([first, rect('d', 2)]);
    expect(s.getElement('d')).toBe(first);
  });
});

/** Small deterministic PRNG so failures reproduce. */
function rng(seed: number) {
  let t = seed >>> 0;
  return () => {
    t = (t + 0x6d2b79f5) >>> 0;
    let r = Math.imul(t ^ (t >>> 15), 1 | t);
    r = (r + Math.imul(r ^ (r >>> 7), 61 | r)) ^ r;
    return ((r ^ (r >>> 14)) >>> 0) / 4294967296;
  };
}

describe('applyRemote convergence', () => {
  const BASE = Array.from({ length: 12 }, (_, i) => `b${i}`);

  /** Random local history: moves, local adds, deletes, commits, undos, an open gesture at the end. */
  function localHistory(s: Store, rand: () => number, tag: string): void {
    for (let step = 0; step < 30; step++) {
      const r = rand();
      const live = s.elements;
      if (r < 0.35 && live.length > 0) {
        const el = live[Math.floor(rand() * live.length)];
        s.updateElements([{ ...el, y: Math.floor(rand() * 1000) }]);
      } else if (r < 0.55) {
        s.addElements([rect(`${tag}${step}`, step)]);
      } else if (r < 0.7 && live.length > 0) {
        s.removeElements([live[Math.floor(rand() * live.length)].id]);
      } else if (r < 0.8) {
        s.undo();
      } else if (r < 0.85) {
        s.redo();
      }
      if (rand() < 0.6) s.commit();
    }
  }

  /** Remote ops on remote ids and on the shared base elements (they only ever set `text` / `rotation`). */
  function remoteBatch(rand: () => number, round: number): RemoteChange[] {
    const out: RemoteChange[] = [];
    for (let i = 0; i < 15; i++) {
      const r = rand();
      const rid = `r${Math.floor(rand() * 20)}`;
      const any = rand() < 0.5 ? rid : BASE[Math.floor(rand() * BASE.length)];
      if (r < 0.35) {
        const after = rand() < 0.3 ? null : rand() < 0.5 ? undefined : BASE[Math.floor(rand() * BASE.length)];
        out.push({ t: 'put', el: rect(rid, round, i, 5, 5, `put${round}.${i}`), after });
      } else if (r < 0.7) {
        out.push({ t: 'set', id: any, props: { text: `set${round}.${i}`, rotation: rand() } });
      } else if (r < 0.8 && rand() < 0.5) {
        out.push({ t: 'set', id: any, props: {}, unset: ['text'] });
      } else if (r < 0.9) {
        out.push({ t: 'del', id: rid });
      } else {
        out.push({ t: 'order', ids: [rid, BASE[0], `r${Math.floor(rand() * 20)}`] });
      }
    }
    return out;
  }

  /** What the remote side controls: remote ids entirely, base elements' text / rotation where both stores have them. */
  function remoteView(a: Store, b: Store): number {
    for (let i = 0; i < 20; i++) {
      const id = `r${i}`;
      expect(a.getElement(id), id).toEqual(b.getElement(id));
    }
    for (const id of BASE) {
      const ea = a.getElement(id) as ShapeElement | undefined;
      const eb = b.getElement(id) as ShapeElement | undefined;
      if (!ea || !eb) continue;
      expect(ea.text, id).toBe(eb.text);
      expect(ea.rotation, id).toBe(eb.rotation);
    }
    const order = (s: Store) => ids(s.elements).filter((id) => id.startsWith('r'));
    // Positions can differ (an `after` one store lacks puts it on top), membership cannot.
    expect(new Set(order(a))).toEqual(new Set(order(b)));
    return order(a).length;
  }

  for (const seed of [1, 2, 3, 4, 5, 6, 7, 8]) {
    it(`two stores with different histories agree on remote content (seed ${seed})`, () => {
      const rand = rng(seed);
      const a = new Store();
      const b = new Store();
      const base = BASE.map((id) => rect(id));
      a.loadDocument({ elements: base });
      b.loadDocument({ elements: base });
      localHistory(a, rng(seed * 101), 'la');
      localHistory(b, rng(seed * 977), 'lb');
      let seen = 0;
      for (let round = 0; round < 6; round++) {
        const batch = remoteBatch(rand, round);
        const undoA = a.canUndo;
        const redoA = a.canRedo;
        const pendingA = a.hasUncommitted;
        a.applyRemote(batch);
        b.applyRemote(batch);
        expect([a.canUndo, a.canRedo, a.hasUncommitted]).toEqual([undoA, redoA, pendingA]);
        remoteView(a, b);
        // Walking the local history never changes what the remote side controls.
        if (round % 2 === 0) {
          a.undo();
          a.undo();
          b.redo();
        } else {
          a.redo();
          b.undo();
          b.rollback();
        }
        seen += remoteView(a, b);
      }
      expect(seen).toBeGreaterThan(0);
    });
  }
});

describe('applyRemote performance', () => {
  it('handles a 20k-element board with a long history quickly', () => {
    const N = 20_000;
    const s = new Store();
    s.loadDocument({ elements: Array.from({ length: N }, (_, i) => rect(`e${i}`, i)) });
    for (let i = 0; i < 200; i++) {
      s.updateElements([moved(s, `e${i * 7}`, -i)]);
      s.commit();
    }
    for (let i = 0; i < 20; i++) s.undo(); // a redo stack too

    const sets: RemoteChange[] = Array.from({ length: 1000 }, (_, i) => ({
      t: 'set',
      id: `e${(i * 13) % N}`,
      props: { text: `t${i}` },
    }));
    let t0 = performance.now();
    s.applyRemote(sets);
    const first = performance.now() - t0;

    t0 = performance.now();
    s.applyRemote(sets.map((c) => ({ ...c, props: { text: 'again' } }) as RemoteChange));
    const setsOnly = performance.now() - t0;

    const mixed: RemoteChange[] = [];
    for (let i = 0; i < 500; i++) mixed.push({ t: 'put', el: rect(`n${i}`), after: i % 2 ? `e${i}` : `n${i - 1}` });
    for (let i = 0; i < 500; i++) mixed.push({ t: 'del', id: `e${N - 1 - i}` });
    t0 = performance.now();
    s.applyRemote(mixed);
    const structural = performance.now() - t0;

    expect(s.elements.length).toBe(N);
    expect((s.getElement('e13') as ShapeElement).text).toBe('again');
    s.undo();
    expect(s.getElement('n499')).toBeDefined();
    expect(s.getElement(`e${N - 1}`)).toBeUndefined();
    // Generous bounds (a slow CI box); O(N*M*H) would take minutes here.
    expect(first).toBeLessThan(3000);
    expect(setsOnly).toBeLessThan(2000);
    expect(structural).toBeLessThan(3000);
    console.log(`applyRemote 20k x 200 steps: first ${first.toFixed(0)} ms, sets ${setsOnly.toFixed(0)} ms, structural ${structural.toFixed(0)} ms`);
  });
});
