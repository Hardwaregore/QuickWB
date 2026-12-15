import { describe, expect, it } from 'vitest';
import {
  applyStyle,
  clearBoard,
  currentStyle,
  deleteSelection,
  duplicateSelection,
  insertElements,
  lockSelection,
  nudgeSelection,
  reorderSelection,
  selectAll,
  unlockElement,
  viewportCenter,
  zoomReset,
  zoomStep,
  zoomToFit,
  zoomToRect,
} from '../src/core/actions';
import { Store } from '../src/core/store';
import type { PathElement, WBElement } from '../src/core/types';
import { STYLE, ids, rect } from './helpers';

function storeWith(...els: WBElement[]): Store {
  const s = new Store();
  s.setViewport({ w: 1000, h: 800 });
  s.addElements(els);
  s.commit();
  return s;
}

describe('deleteSelection', () => {
  it('removes selected, is undoable, no-op when empty', () => {
    const s = storeWith(rect('a'), rect('b'));
    deleteSelection(s);
    expect(s.canUndo).toBe(true);
    expect(ids(s.elements)).toEqual(['a', 'b']);
    s.setSelection(['a']);
    deleteSelection(s);
    expect(ids(s.elements)).toEqual(['b']);
    expect(s.hasUncommitted).toBe(false);
    s.undo();
    expect(ids(s.elements)).toEqual(['a', 'b']);
  });
});

describe('duplicateSelection', () => {
  it('offsets by 16 screen px and selects the copies', () => {
    const s = storeWith(rect('a', 100, 100, 10, 10));
    s.setCamera({ x: 0, y: 0, z: 2 });
    s.setSelection(['a']);
    duplicateSelection(s);
    expect(s.elements).toHaveLength(2);
    const copy = s.elements[1];
    expect(copy.id).not.toBe('a');
    expect(copy.x).toBeCloseTo(108);
    expect(copy.y).toBeCloseTo(108);
    expect([...s.selection]).toEqual([copy.id]);
    expect(s.hasUncommitted).toBe(false);
  });
  it('offset scales with extreme zoom', () => {
    const s = storeWith(rect('a', 0, 0, 1e-9, 1e-9));
    s.setCamera({ x: 0, y: 0, z: 1e9 });
    s.setSelection(['a']);
    duplicateSelection(s);
    expect(s.elements[1].x / 1.6e-8).toBeCloseTo(1, 6);
  });
  it('no-op with empty selection', () => {
    const s = storeWith(rect('a'));
    duplicateSelection(s);
    expect(s.elements).toHaveLength(1);
  });
});

describe('selectAll', () => {
  it('selects everything and switches to select tool', () => {
    const s = storeWith(rect('a'), rect('b'));
    s.setTool('pen');
    selectAll(s);
    expect(s.tool).toBe('select');
    expect(s.selection.size).toBe(2);
  });
  it('works on an empty board', () => {
    const s = new Store();
    selectAll(s);
    expect(s.selection.size).toBe(0);
  });
});

describe('reorderSelection', () => {
  const mk = () => storeWith(rect('a'), rect('b'), rect('c'), rect('d'), rect('e'));
  it('front / back preserve relative order', () => {
    const s = mk();
    s.setSelection(['b', 'd']);
    reorderSelection(s, 'front');
    expect(ids(s.elements)).toEqual(['a', 'c', 'e', 'b', 'd']);
    reorderSelection(s, 'back');
    expect(ids(s.elements)).toEqual(['b', 'd', 'a', 'c', 'e']);
  });
  it('forward / backward move one step', () => {
    const s = mk();
    s.setSelection(['b', 'd']);
    reorderSelection(s, 'forward');
    expect(ids(s.elements)).toEqual(['a', 'c', 'b', 'e', 'd']);
    reorderSelection(s, 'backward');
    expect(ids(s.elements)).toEqual(['a', 'b', 'c', 'd', 'e']);
  });
  it('moves an adjacent block together', () => {
    const s = mk();
    s.setSelection(['b', 'c']);
    reorderSelection(s, 'forward');
    expect(ids(s.elements)).toEqual(['a', 'd', 'b', 'c', 'e']);
    reorderSelection(s, 'backward');
    reorderSelection(s, 'backward');
    expect(ids(s.elements)).toEqual(['b', 'c', 'a', 'd', 'e']);
  });
  it('is a no-op (no history) when already at the edge or empty', () => {
    const s = mk();
    s.undo();
    s.redo();
    s.setSelection(['e']);
    reorderSelection(s, 'front');
    reorderSelection(s, 'forward');
    s.setSelection([]);
    reorderSelection(s, 'back');
    expect(s.canRedo).toBe(false);
    expect(ids(s.elements)).toEqual(['a', 'b', 'c', 'd', 'e']);
  });
  it('every direction commits exactly one step', () => {
    const s = mk();
    s.setSelection(['a']);
    reorderSelection(s, 'front');
    s.undo();
    expect(ids(s.elements)).toEqual(['a', 'b', 'c', 'd', 'e']);
  });
});

describe('nudgeSelection', () => {
  it('moves by screen px / zoom', () => {
    const s = storeWith(rect('a', 0, 0));
    s.setCamera({ x: 0, y: 0, z: 4 });
    s.setSelection(['a']);
    nudgeSelection(s, 8, -4);
    expect(s.elements[0].x).toBeCloseTo(2);
    expect(s.elements[0].y).toBeCloseTo(-1);
    expect(s.hasUncommitted).toBe(false);
  });
  it('ignores NaN, zero and empty selection', () => {
    const s = storeWith(rect('a'));
    s.setSelection(['a']);
    const before = s.elements;
    nudgeSelection(s, NaN, 1);
    nudgeSelection(s, 0, 0);
    expect(s.elements).toBe(before);
    s.setSelection([]);
    nudgeSelection(s, 5, 5);
    expect(s.elements).toBe(before);
  });
});

describe('applyStyle / currentStyle', () => {
  it('always merges prefs, even with no selection', () => {
    const s = storeWith(rect('a'));
    applyStyle(s, { stroke: '#e03131', strokeWidth: 8 });
    expect(s.prefs.stroke).toBe('#e03131');
    expect(s.prefs.strokeWidth).toBe(8);
    expect(s.elements[0].style.stroke).toBe('ink');
    expect(s.canUndo).toBe(true); // only the initial add
  });
  it('converts screen px to world units with the zoom and commits', () => {
    const s = storeWith(rect('a'), rect('b'));
    s.setCamera({ x: 0, y: 0, z: 2 });
    s.setSelection(['a']);
    applyStyle(s, { strokeWidth: 8, fill: '#ffc9c9', opacity: 0.5 });
    expect(s.getElement('a')?.style).toMatchObject({ strokeWidth: 4, fill: '#ffc9c9', opacity: 0.5 });
    expect(s.getElement('b')?.style.strokeWidth).toBe(STYLE.strokeWidth);
    expect(s.hasUncommitted).toBe(false);
    s.undo();
    expect(s.getElement('a')?.style.strokeWidth).toBe(STYLE.strokeWidth);
  });
  it('highlighter keeps its 5x factor', () => {
    const path: PathElement = { ...rect('p'), type: 'path', points: [0, 0, 5, 5], highlighter: true } as unknown as PathElement;
    const s = storeWith(path);
    s.setCamera({ x: 0, y: 0, z: 2 });
    s.setSelection(['p']);
    applyStyle(s, { strokeWidth: 4 });
    expect(s.getElement('p')?.style.strokeWidth).toBe(10);
    expect(currentStyle(s).strokeWidth).toBe(4);
  });
  it('fontSize is divided by zoom and text elements are re-laid out', () => {
    const t: WBElement = { ...rect('t', 0, 0, 10, 10, 'hello'), type: 'text' };
    const s = storeWith(t);
    s.setCamera({ x: 0, y: 0, z: 2 });
    s.setSelection(['t']);
    applyStyle(s, { fontSize: 40 });
    const out = s.getElement('t');
    expect(out?.style.fontSize).toBe(20);
    expect(out?.w).toBeGreaterThan(0); // relayout measured the text
  });
  it('currentStyle uses prefs without selection and zoom-scaled style with one', () => {
    const s = storeWith(rect('a'));
    expect(currentStyle(s)).toBe(s.prefs);
    s.setCamera({ x: 0, y: 0, z: 3 });
    s.setSelection(['a']);
    expect(currentStyle(s).strokeWidth).toBe(STYLE.strokeWidth * 3);
    expect(currentStyle(s).fontSize).toBe(STYLE.fontSize * 3);
  });
});

describe('applyStyle while text is being edited', () => {
  it('applies to the edited element only, without committing: the editing session stays one step', () => {
    const s = storeWith(rect('a'), rect('b'));
    s.setEditing('a');
    applyStyle(s, { fill: '#ffc9c9' });
    applyStyle(s, { opacity: 0.5 });
    expect(s.getElement('a')?.style).toMatchObject({ fill: '#ffc9c9', opacity: 0.5 });
    expect(s.getElement('b')?.style.fill).toBe(STYLE.fill);
    expect(s.prefs.fill).toBe('#ffc9c9');
    expect(s.hasUncommitted).toBe(true);
    s.commit(); // what finishing the editor does
    s.undo();
    expect(s.getElement('a')?.style).toMatchObject({ fill: STYLE.fill, opacity: 1 });
    s.undo(); // the next step is the one before the session
    expect(s.elements).toHaveLength(0);
  });
  it('leaves no history for a new text element that is rolled back, in a creation tool too', () => {
    const s = storeWith();
    s.setTool('text');
    s.addElements([{ ...rect('t'), type: 'text' } as WBElement]);
    s.setEditing('t');
    applyStyle(s, { fontSize: 36 });
    expect(s.getElement('t')?.style.fontSize).toBe(36);
    s.rollback();
    expect(s.elements).toHaveLength(0);
    expect(s.canUndo).toBe(false);
  });
});

describe('insertElements', () => {
  it('centres on the viewport centre by default and selects', () => {
    const s = new Store();
    s.setViewport({ w: 1000, h: 800 });
    s.setCamera({ x: 100, y: 50, z: 2 });
    s.setTool('pen');
    insertElements(s, [rect('a', 0, 0, 20, 10)]);
    expect(s.tool).toBe('select');
    expect([...s.selection]).toEqual(['a']);
    const c = viewportCenter(s);
    const e = s.elements[0];
    expect(e.x + e.w / 2).toBeCloseTo(c.x);
    expect(e.y + e.h / 2).toBeCloseTo(c.y);
    expect(s.hasUncommitted).toBe(false);
  });
  it('centres on a given point', () => {
    const s = new Store();
    insertElements(s, [rect('a', 0, 0, 10, 10), rect('b', 10, 0, 10, 10)], { x: 1000, y: 1000 });
    const [a, b] = s.elements;
    expect((a.x + b.x + b.w) / 2).toBeCloseTo(1000);
    expect(s.selection.size).toBe(2);
  });
  it('ignores empty input and NaN centres', () => {
    const s = new Store();
    insertElements(s, []);
    insertElements(s, [rect('a')], { x: NaN, y: 0 });
    expect(s.elements).toEqual([]);
  });
});

describe('clearBoard', () => {
  it('removes all, undoable', () => {
    const s = storeWith(rect('a'), rect('b'));
    s.setSelection(['a']);
    clearBoard(s);
    expect(s.elements).toEqual([]);
    expect(s.selection.size).toBe(0);
    s.undo();
    expect(s.elements).toHaveLength(2);
  });
  it('is a no-op on an empty board', () => {
    const s = new Store();
    clearBoard(s);
    expect(s.canUndo).toBe(false);
  });
});

describe('camera actions', () => {
  it('zoomStep keeps the viewport centre fixed', () => {
    const s = new Store();
    s.setViewport({ w: 1000, h: 800 });
    const c0 = viewportCenter(s);
    zoomStep(s, 1);
    expect(s.camera.z).toBeGreaterThan(1);
    expect(viewportCenter(s).x).toBeCloseTo(c0.x);
    expect(viewportCenter(s).y).toBeCloseTo(c0.y);
    zoomStep(s, -1);
    zoomStep(s, -1);
    expect(s.camera.z).toBeLessThan(1);
  });
  it('zoomReset returns to exactly 100%', () => {
    const s = new Store();
    s.setViewport({ w: 1000, h: 800 });
    s.setCamera({ x: 10, y: 10, z: 7.3 });
    const c0 = viewportCenter(s);
    zoomReset(s);
    expect(s.camera.z).toBe(1);
    expect(viewportCenter(s).x).toBeCloseTo(c0.x);
  });
  it('zoom steps survive extreme zoom', () => {
    const s = new Store();
    s.setViewport({ w: 1000, h: 800 });
    s.setCamera({ x: 0, y: 0, z: 1e12 });
    for (let i = 0; i < 5; i++) zoomStep(s, 1);
    expect(s.camera.z).toBe(1e12);
    s.setCamera({ x: 0, y: 0, z: 1e-12 });
    for (let i = 0; i < 5; i++) zoomStep(s, -1);
    expect(s.camera.z).toBe(1e-12);
  });

  it('zoomToFit on an empty board centres the origin at 100%', () => {
    const s = new Store();
    s.setViewport({ w: 1000, h: 800 });
    s.setCamera({ x: 99, y: 99, z: 5 });
    zoomToFit(s);
    expect(s.camera).toEqual({ x: -500, y: -400, z: 1 });
  });
  it('zoomToFit zooms out for large content with 64px padding', () => {
    const s = storeWith(rect('a', 0, 0, 10000, 8000));
    zoomToFit(s);
    expect(s.camera.z).toBeLessThan(1);
    const a = s.elements[0];
    const left = (a.x - s.camera.x) * s.camera.z;
    expect(left).toBeGreaterThanOrEqual(64 - 1e-6 - 20); // render bounds may grow by stroke
    expect(left).toBeLessThan(200);
  });
  it('zoomToFit fits into a given screen area (part of the viewport left free by chrome)', () => {
    const s = storeWith(rect('a', 0, 0, 10000, 8000));
    zoomToFit(s, { x: 260, y: 70, w: 740, h: 600 });
    const b = { x: (0 - s.camera.x) * s.camera.z, y: (0 - s.camera.y) * s.camera.z, w: 10000 * s.camera.z, h: 8000 * s.camera.z };
    expect(b.x).toBeGreaterThanOrEqual(260);
    expect(b.y).toBeGreaterThanOrEqual(70);
    expect(b.x + b.w).toBeLessThanOrEqual(1000);
    expect(b.y + b.h).toBeLessThanOrEqual(670);
  });
  it('zoomToFit never zooms in past 100% for small content', () => {
    const s = storeWith(rect('a', 0, 0, 100, 100));
    zoomToFit(s);
    expect(s.camera.z).toBe(1);
  });
  it('zoomToFit fully fits deep-zoom content', () => {
    // Stroke width is in world units too, so shrink it along with the shape.
    const tiny = { ...rect('a', 0, 0, 1e-6, 1e-6), style: { ...STYLE, strokeWidth: 1e-8 } };
    const s = storeWith(tiny);
    zoomToFit(s);
    expect(s.camera.z).toBeGreaterThan(1e6);
    expect(Number.isFinite(s.camera.x)).toBe(true);
    const s2 = storeWith({ ...rect('a', 1e9, 1e9, 1e9, 1e9), style: { ...STYLE, strokeWidth: 1e6 } });
    zoomToFit(s2);
    expect(s2.camera.z).toBeLessThan(1e-6);
  });
  it('zoomToFit handles zero-size viewport', () => {
    const s = new Store();
    s.addElements([rect('a')]);
    zoomToFit(s);
    expect(Number.isFinite(s.camera.z)).toBe(true);
  });
  it('zoomToRect fits a rect', () => {
    const s = new Store();
    s.setViewport({ w: 1000, h: 500 });
    zoomToRect(s, { x: 0, y: 0, w: 100, h: 100 }, 50);
    expect(s.camera.z).toBeCloseTo(4);
    zoomToRect(s, { x: 0, y: 0, w: 1e-9, h: 1e-9 }, 10);
    expect(s.camera.z).toBeGreaterThan(1e9);
    const before = s.camera;
    zoomToRect(s, { x: NaN, y: 0, w: 1, h: 1 }, 10);
    expect(s.camera).toBe(before);
  });
  it('viewportCenter is a world point', () => {
    const s = new Store();
    s.setViewport({ w: 200, h: 100 });
    s.setCamera({ x: 10, y: 20, z: 2 });
    expect(viewportCenter(s)).toEqual({ x: 60, y: 45 });
  });
});

describe('lockSelection / unlockElement', () => {
  it('locks the selection, clears it, one undo step', () => {
    const s = storeWith(rect('a'), rect('b'));
    s.setSelection(['a']);
    lockSelection(s);
    expect(s.getElement('a')?.locked).toBe(true);
    expect(s.getElement('b')?.locked).toBeUndefined();
    expect(s.selection.size).toBe(0);
    expect(s.hasUncommitted).toBe(false);
    s.undo();
    expect(s.getElement('a')?.locked).toBeUndefined();
    s.redo();
    expect(s.getElement('a')?.locked).toBe(true);
    expect(s.selection.size).toBe(0);
  });
  it('no-op with an empty selection', () => {
    const s = storeWith(rect('a'));
    lockSelection(s);
    expect(s.canRedo).toBe(false);
    expect(s.elements[0].locked).toBeUndefined();
  });
  it('selectAll and duplicate skip / never produce locked elements', () => {
    const s = storeWith(rect('a'), { ...rect('b'), locked: true });
    selectAll(s);
    expect([...s.selection]).toEqual(['a']);
    duplicateSelection(s);
    expect(s.elements).toHaveLength(3);
    expect(s.elements[2].locked).toBeUndefined();
  });
  it('unlockElement removes the flag, selects it in the select tool, commits', () => {
    const s = storeWith(rect('a'), { ...rect('b'), locked: true });
    s.setTool('pen');
    unlockElement(s, 'b');
    const b = s.getElement('b');
    expect(b && 'locked' in b).toBe(false);
    expect(s.tool).toBe('select');
    expect([...s.selection]).toEqual(['b']);
    expect(s.hasUncommitted).toBe(false);
    s.undo();
    expect(s.getElement('b')?.locked).toBe(true);
    expect(s.selection.size).toBe(0);
    s.redo();
    expect([...s.selection]).toEqual(['b']);
  });
  it('unlockElement ignores unknown and unlocked ids', () => {
    const s = storeWith(rect('a'));
    unlockElement(s, 'a');
    unlockElement(s, 'zzz');
    expect(s.canRedo).toBe(false);
    expect(s.selection.size).toBe(0);
    expect(s.tool).toBe('select');
  });
});

describe('unlockAll (r2-ui-3)', async () => {
  const { unlockAll } = await import('../src/core/actions');
  it('unlocks every locked element, selects them in the select tool, one undo step', () => {
    const s = storeWith(rect('a'), { ...rect('b'), locked: true }, { ...rect('c'), locked: true });
    s.setTool('pen');
    unlockAll(s);
    expect(s.elements.some((e) => e.locked)).toBe(false);
    expect(s.tool).toBe('select');
    expect([...s.selection].sort()).toEqual(['b', 'c']);
    expect(s.hasUncommitted).toBe(false);
    s.undo();
    expect(s.getElement('b')?.locked).toBe(true);
    expect(s.getElement('c')?.locked).toBe(true);
    expect(s.selection.size).toBe(0);
  });
  it('no-op when nothing is locked', () => {
    const s = storeWith(rect('a'));
    const before = s.elements;
    unlockAll(s);
    expect(s.elements).toBe(before);
    expect(s.hasUncommitted).toBe(false);
    expect(s.selection.size).toBe(0);
  });
});
