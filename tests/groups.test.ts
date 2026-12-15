import { describe, expect, it } from 'vitest';
import { cloneElements } from '../src/core/elements';
import { duplicateSelection, groupSelection, ungroupSelection } from '../src/core/actions';
import { sanitizeElements } from '../src/core/serialize';
import { Store } from '../src/core/store';
import { ids, rect } from './helpers';

function board(): Store {
  const store = new Store();
  store.setViewport({ w: 1000, h: 800 });
  store.setElements([rect('a', 0, 0), rect('b', 50, 0), rect('c', 100, 0)]);
  store.commit();
  store.setTool('select');
  return store;
}

describe('groups', () => {
  it('group needs two elements, then selecting one selects them all', () => {
    const store = board();
    store.setSelection(['a']);
    groupSelection(store);
    expect(store.elements.every((e) => e.group === undefined)).toBe(true);

    store.setSelection(['a', 'b']);
    groupSelection(store);
    const group = store.elements[0].group;
    expect(group).toBeTruthy();
    expect(store.elements[1].group).toBe(group);
    expect(store.elements[2].group).toBeUndefined();

    store.setSelection([]);
    store.setSelection(['b']);
    expect(ids(store.selectedElements()).sort()).toEqual(['a', 'b']);
  });

  it('is one undo step, and ungroup dissolves it', () => {
    const store = board();
    store.setSelection(['a', 'b', 'c']);
    groupSelection(store);
    expect(store.elements.every((e) => e.group !== undefined)).toBe(true);
    store.undo();
    expect(store.elements.every((e) => e.group === undefined)).toBe(true);
    store.redo();
    store.setSelection(['a']);
    ungroupSelection(store);
    expect(store.elements.every((e) => e.group === undefined)).toBe(true);
  });

  it('a copy is a new group', () => {
    const copies = cloneElements([{ ...rect('a'), group: 'g' }, { ...rect('b'), group: 'g' }, rect('c')], 5, 5);
    expect(copies[0].group).toBeTruthy();
    expect(copies[0].group).not.toBe('g');
    expect(copies[1].group).toBe(copies[0].group);
    expect(copies[2].group).toBeUndefined();

    const store = board();
    store.setSelection(['a', 'b']);
    groupSelection(store);
    duplicateSelection(store);
    expect(new Set(store.elements.map((e) => e.group).filter(Boolean)).size).toBe(2);
    // Only the copies are selected, not the originals.
    expect(store.selection.size).toBe(2);
  });

  it('survives saving and loading, and ignores nonsense', () => {
    const loaded = sanitizeElements([{ ...rect('a'), group: 'g1' }, { ...rect('b'), group: 7 }, { ...rect('c'), group: 'x'.repeat(200) }]);
    expect(loaded.map((e) => e.group)).toEqual(['g1', undefined, undefined]);
  });
});
