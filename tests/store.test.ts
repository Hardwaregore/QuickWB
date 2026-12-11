import { describe, expect, it, vi } from 'vitest';
import { assetFromBlob, AssetStore } from '../src/core/assets';
import { emptyOverlay, Store } from '../src/core/store';
import type { ChangeKind } from '../src/core/types';
import { ids, rect } from './helpers';

function spy(store: Store) {
  const calls: ChangeKind[][] = [];
  store.subscribe((c) => calls.push([...c].sort()));
  return calls;
}

describe('AssetStore', () => {
  it('stores, replaces, deletes and notifies', () => {
    const a = new AssetStore();
    const seen: string[] = [];
    a.onChange = (id) => seen.push(id);
    const asset = assetFromBlob(new Blob(['x'], { type: 'image/png' }), 'x.png');
    expect(asset.mime).toBe('image/png');
    a.put(asset);
    expect(a.has(asset.id)).toBe(true);
    expect(a.get(asset.id)).toBe(asset);
    expect(a.all()).toHaveLength(1);
    a.delete('nope');
    expect(seen).toEqual([asset.id]);
    a.delete(asset.id);
    expect(a.has(asset.id)).toBe(false);
    expect(seen).toEqual([asset.id, asset.id]);
    a.put(asset);
    a.clear();
    expect(a.all()).toEqual([]);
  });

  it('assetFromBlob gives unique ids and mime fallbacks', () => {
    const b = new Blob(['x']);
    const x = assetFromBlob(b, 'a');
    const y = assetFromBlob(b, 'a', 'text/plain');
    expect(x.id).not.toBe(y.id);
    expect(x.mime).toBe('application/octet-stream');
    expect(y.mime).toBe('text/plain');
  });
});

describe('Store defaults', () => {
  it('starts empty', () => {
    const s = new Store();
    expect(s.elements).toEqual([]);
    expect(s.camera).toEqual({ x: 0, y: 0, z: 1 });
    expect(s.viewport).toEqual({ w: 0, h: 0 });
    expect(s.tool).toBe('select');
    expect(s.theme).toBe('light');
    expect(s.mode).toBe('board');
    expect(s.canUndo || s.canRedo || s.hasUncommitted).toBe(false);
    expect(s.crop).toBeNull();
    expect(s.editingId).toBeNull();
  });
});

describe('Store notifications', () => {
  it('notifies once per mutation with the kinds touched', () => {
    const s = new Store();
    const calls = spy(s);
    s.addElements([rect('a')], { select: true });
    expect(calls).toEqual([['elements', 'history', 'selection']]);
    calls.length = 0;
    s.commit();
    expect(calls).toEqual([['history']]);
  });

  it('does not notify when nothing changed', () => {
    const s = new Store();
    s.addElements([rect('a')], { select: true });
    s.commit();
    const calls = spy(s);
    s.setSelection(['a']);
    s.setCamera({ x: 0, y: 0, z: 1 });
    s.setViewport({ w: 0, h: 0 });
    s.setTool('select');
    s.setToolLocked(false);
    s.setPrefs({});
    s.setPrefs({ stroke: s.prefs.stroke });
    s.setTheme('light');
    s.setEditing(null);
    s.setOverlay({ marquee: null });
    s.setMode('board');
    s.setCrop(null);
    s.commit();
    s.rollback();
    s.redo();
    s.removeElements(['zzz']);
    s.removeElements([]);
    s.updateElements([]);
    s.updateElements([rect('unknown')]);
    s.addElements([]);
    s.setElements(s.elements);
    expect(calls).toEqual([]);
  });

  it('a throwing listener does not break others', () => {
    const s = new Store();
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    s.subscribe(() => {
      throw new Error('boom');
    });
    const ok = vi.fn();
    s.subscribe(ok);
    s.setTheme('dark');
    expect(ok).toHaveBeenCalledTimes(1);
    expect(err).toHaveBeenCalled();
    err.mockRestore();
  });

  it('unsubscribe works and listeners may re-enter', () => {
    const s = new Store();
    const fn = vi.fn();
    const off = s.subscribe(fn);
    off();
    s.setTheme('dark');
    expect(fn).not.toHaveBeenCalled();

    let first = true;
    s.subscribe((c) => {
      if (c.has('theme') && first) {
        first = false;
        s.setToolLocked(true);
      }
    });
    const calls = spy(s);
    s.setTheme('light');
    expect(s.toolLocked).toBe(true);
    expect(calls.flat().sort()).toEqual(['theme', 'tool']);
  });

  it('re-emits asset changes', () => {
    const s = new Store();
    const calls = spy(s);
    s.assets.put(assetFromBlob(new Blob(['x']), 'x'));
    expect(calls).toEqual([['assets']]);
  });
});

describe('Store elements', () => {
  it('add/update/remove and z-order', () => {
    const s = new Store();
    s.addElements([rect('a'), rect('b')]);
    s.addElements([rect('a', 5)]); // duplicate id ignored
    expect(ids(s.elements)).toEqual(['a', 'b']);
    const b2 = rect('b', 7);
    s.updateElements([b2, rect('ghost')]);
    expect(s.getElement('b')).toBe(b2);
    expect(s.getElement('ghost')).toBeUndefined();
    s.removeElements(new Set(['a']));
    expect(ids(s.elements)).toEqual(['b']);
  });

  it('addElements select:true selects exactly the new ones', () => {
    const s = new Store();
    s.addElements([rect('a')], { select: true });
    s.addElements([rect('b'), rect('c')], { select: true });
    expect([...s.selection].sort()).toEqual(['b', 'c']);
    expect(ids(s.selectedElements())).toEqual(['b', 'c']);
  });

  it('prunes selection and editingId of vanished ids', () => {
    const s = new Store();
    s.addElements([rect('a'), rect('b')]);
    s.setSelection(['a', 'b']);
    s.setEditing('a');
    expect([...s.selection]).toEqual(['a']);
    const calls = spy(s);
    s.removeElements(['a']);
    expect(s.selection.size).toBe(0);
    expect(s.editingId).toBeNull();
    expect(calls[0]).toEqual(['editing', 'elements', 'selection']);
    s.setSelection(['b']);
    s.setElements([]);
    expect(s.selection.size).toBe(0);
  });

  it('setEditing selects only that element; unknown ids are ignored', () => {
    const s = new Store();
    s.addElements([rect('a'), rect('b')]);
    s.setSelection(['a', 'b']);
    s.setEditing('b');
    expect([...s.selection]).toEqual(['b']);
    expect(s.editingId).toBe('b');
    s.setEditing('nope');
    expect(s.editingId).toBe('b');
  });
});

describe('Store history', () => {
  it('commit / undo / redo', () => {
    const s = new Store();
    s.addElements([rect('a')]);
    expect(s.hasUncommitted).toBe(true);
    expect(s.canUndo).toBe(true);
    s.commit();
    expect(s.hasUncommitted).toBe(false);
    s.addElements([rect('b')]);
    s.commit();
    s.undo();
    expect(ids(s.elements)).toEqual(['a']);
    expect(s.canRedo).toBe(true);
    s.undo();
    expect(s.elements).toEqual([]);
    expect(s.canUndo).toBe(false);
    s.undo();
    s.redo();
    s.redo();
    expect(ids(s.elements)).toEqual(['a', 'b']);
    expect(s.canRedo).toBe(false);
  });

  it('commit with no change is a no-op and a new commit clears redo', () => {
    const s = new Store();
    s.addElements([rect('a')]);
    s.commit();
    s.commit();
    s.undo();
    expect(s.canUndo).toBe(false);
    s.addElements([rect('x')]);
    s.commit();
    expect(s.canRedo).toBe(false);
    s.undo();
    expect(s.elements).toEqual([]);
  });

  it('undo commits uncommitted edits first (one notification)', () => {
    const s = new Store();
    s.addElements([rect('a')]);
    s.commit();
    s.updateElements([rect('a', 99)]);
    const calls = spy(s);
    s.undo();
    expect(calls).toHaveLength(1);
    expect(s.getElement('a')?.x).toBe(0);
    s.redo();
    expect(s.getElement('a')?.x).toBe(99);
  });

  it('rollback discards transient edits', () => {
    const s = new Store();
    s.addElements([rect('a')], { select: true });
    s.commit();
    s.updateElements([rect('a', 50)]);
    s.addElements([rect('b')], { select: true });
    s.rollback();
    expect(ids(s.elements)).toEqual(['a']);
    expect(s.getElement('a')?.x).toBe(0);
    expect([...s.selection]).toEqual([]);
    expect(s.hasUncommitted).toBe(false);
  });

  it('restores the selection of a step, existing ids only, and clears editing', () => {
    const s = new Store();
    s.addElements([rect('a'), rect('b')], { select: true });
    s.commit();
    s.removeElements(['a']);
    s.commit();
    s.setEditing('b');
    s.undo();
    expect([...s.selection].sort()).toEqual(['a', 'b']);
    expect(s.editingId).toBeNull();
    s.redo();
    expect([...s.selection]).toEqual(['b']);
    expect(ids(s.elements)).toEqual(['b']);
  });

  it('emits history when canUndo/canRedo/hasUncommitted change', () => {
    const s = new Store();
    const calls = spy(s);
    s.addElements([rect('a')]);
    s.addElements([rect('b')]); // hasUncommitted already true -> no history
    expect(calls[0]).toContain('history');
    expect(calls[1]).not.toContain('history');
  });

  it('keeps at most 200 undo steps', () => {
    const s = new Store();
    for (let i = 0; i < 250; i++) {
      s.addElements([rect(`e${i}`)]);
      s.commit();
    }
    let steps = 0;
    while (s.canUndo) {
      s.undo();
      steps++;
    }
    expect(steps).toBe(200);
    expect(s.elements).toHaveLength(50);
  });

  it('loadDocument resets history, selection, editing and applies camera', () => {
    const s = new Store();
    s.addElements([rect('a')], { select: true });
    s.commit();
    s.setEditing('a');
    s.loadDocument({ elements: [rect('z')], camera: { x: 5, y: 6, z: 2 } });
    expect(ids(s.elements)).toEqual(['z']);
    expect(s.selection.size).toBe(0);
    expect(s.editingId).toBeNull();
    expect(s.camera).toEqual({ x: 5, y: 6, z: 2 });
    expect(s.canUndo).toBe(false);
    expect(s.canRedo).toBe(false);
    expect(s.toDocument().elements).toBe(s.elements);
    s.loadDocument({ elements: [] });
    expect(s.camera).toEqual({ x: 5, y: 6, z: 2 });
  });

  it('loadDocument ignores a garbage camera', () => {
    const s = new Store();
    s.loadDocument({ elements: [], camera: { x: NaN, y: 0, z: 1 } });
    expect(s.camera).toEqual({ x: 0, y: 0, z: 1 });
  });
});

describe('Store UI state', () => {
  it('setSelection compares by content', () => {
    const s = new Store();
    s.addElements([rect('a'), rect('b')]);
    const calls = spy(s);
    s.setSelection(['a', 'b']);
    s.setSelection(['b', 'a']);
    expect(calls).toHaveLength(1);
  });

  it('camera: clamps zoom, rejects non-finite', () => {
    const s = new Store();
    s.setCamera({ x: 1, y: 2, z: 1e20 });
    expect(s.camera.z).toBe(1e12);
    s.setCamera({ x: 1, y: 2, z: 1e-20 });
    expect(s.camera.z).toBe(1e-12);
    const before = s.camera;
    s.setCamera({ x: NaN, y: 0, z: 1 });
    s.setCamera({ x: 0, y: Infinity, z: 1 });
    s.setCamera({ x: 0, y: 0, z: NaN });
    s.setCamera({ x: 0, y: 0, z: -3 });
    expect(s.camera).toBe(before);
  });

  it('viewport rejects garbage', () => {
    const s = new Store();
    s.setViewport({ w: 100, h: 50 });
    s.setViewport({ w: NaN, h: 50 });
    s.setViewport({ w: -1, h: 50 });
    expect(s.viewport).toEqual({ w: 100, h: 50 });
  });

  it('setTool clears editingId; non-select tools clear selection', () => {
    const s = new Store();
    s.addElements([rect('a')]);
    s.setEditing('a');
    const calls = spy(s);
    s.setTool('select');
    expect(s.editingId).toBeNull();
    expect(s.selection.size).toBe(1);
    expect(calls).toEqual([['editing']]);
    s.setTool('pen');
    expect(s.tool).toBe('pen');
    expect(s.selection.size).toBe(0);
  });

  it('prefs merge and ignore unknown keys', () => {
    const s = new Store();
    s.setPrefs({ stroke: '#ff0000', strokeWidth: 8 });
    expect(s.prefs.stroke).toBe('#ff0000');
    expect(s.prefs.strokeWidth).toBe(8);
    expect(s.prefs.fill).toBe('transparent');
    const calls = spy(s);
    s.setPrefs({ bogus: 1 } as never);
    expect(calls).toEqual([]);
  });

  it('overlay merges shallowly', () => {
    const s = new Store();
    const marquee = { x: 0, y: 0, w: 1, h: 1 };
    s.setOverlay({ marquee });
    s.setOverlay({ hoverId: 'a' });
    expect(s.overlay.marquee).toBe(marquee);
    expect(s.overlay.hoverId).toBe('a');
    const calls = spy(s);
    s.setOverlay({ marquee });
    expect(calls).toEqual([]);
  });

  it('export mode clears editing + overlay; leaving clears crop', () => {
    const s = new Store();
    s.addElements([rect('a')]);
    s.setEditing('a');
    s.setOverlay({ hoverId: 'a' });
    s.setMode('export');
    expect(s.editingId).toBeNull();
    expect(s.overlay).toEqual(emptyOverlay());
    s.setCrop({ x: 1, y: 2, w: 3, h: 4 });
    expect(s.crop).toEqual({ x: 1, y: 2, w: 3, h: 4 });
    const calls = spy(s);
    s.setCrop({ x: 1, y: 2, w: 3, h: 4 });
    expect(calls).toEqual([]);
    s.setMode('board');
    expect(s.crop).toBeNull();
    expect(calls[0]).toEqual(['crop', 'mode']);
  });

  it('theme and tool lock', () => {
    const s = new Store();
    s.setTheme('dark');
    s.setToolLocked(true);
    expect(s.theme).toBe('dark');
    expect(s.toolLocked).toBe(true);
  });
});

describe('Store selection invariant (empty unless the select tool, except the edited element)', () => {
  it('undo / redo in a creation tool restore no selection', () => {
    const s = new Store();
    s.addElements([rect('a')], { select: true });
    s.commit();
    s.updateElements([rect('a', 5)]);
    s.commit(); // snapshot with 'a' selected
    s.setTool('pen');
    s.addElements([rect('p')]);
    s.commit();
    s.undo();
    expect(s.tool).toBe('pen');
    expect(s.selection.size).toBe(0);
    s.undo();
    expect(s.selection.size).toBe(0);
    s.redo();
    expect(s.selection.size).toBe(0);
    s.setTool('select');
    s.undo();
    expect([...s.selection]).toEqual(['a']);
  });
  it('setSelection / addElements({select}) select nothing outside the select tool', () => {
    const s = new Store();
    s.addElements([rect('a')]);
    s.setTool('rect');
    s.setSelection(['a']);
    expect(s.selection.size).toBe(0);
    s.addElements([rect('b')], { select: true });
    expect(s.selection.size).toBe(0);
  });
  it('the edited element stays selected while editing in a locked text tool; ending clears it', () => {
    const s = new Store();
    s.setTool('text');
    s.addElements([rect('t')]);
    s.setEditing('t');
    expect([...s.selection]).toEqual(['t']);
    s.setSelection(['t', 'x']);
    expect([...s.selection]).toEqual(['t']);
    s.commit();
    const seen: ChangeKind[][] = [];
    s.subscribe((c) => seen.push([...c]));
    s.setEditing(null);
    expect(s.selection.size).toBe(0);
    expect(seen).toEqual([expect.arrayContaining(['editing', 'selection'])]);
  });
  it('ending editing in the select tool keeps the selection', () => {
    const s = new Store();
    s.addElements([rect('t')]);
    s.setEditing('t');
    s.setEditing(null);
    expect([...s.selection]).toEqual(['t']);
  });
  it('removing the edited element outside the select tool clears the selection', () => {
    const s = new Store();
    s.setTool('note');
    s.addElements([rect('n')]);
    s.setEditing('n');
    s.removeElements(['n']);
    expect(s.editingId).toBeNull();
    expect(s.selection.size).toBe(0);
  });
});
