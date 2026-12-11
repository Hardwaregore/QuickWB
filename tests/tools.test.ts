import { describe, expect, it } from 'vitest';
import { Store } from '../src/core/store';
import { finishCreation } from '../src/tools/gesture';
import { constrainAxis, dragRect, snapToAngle, wheelPixels, wheelZoomFactor } from '../src/tools/math';
import { rect } from './helpers';

describe('dragRect', () => {
  it('normalises any drag direction', () => {
    expect(dragRect({ x: 10, y: 10 }, { x: 0, y: 4 }, false, false)).toEqual({ x: 0, y: 4, w: 10, h: 6 });
  });
  it('square keeps the drag quadrant', () => {
    expect(dragRect({ x: 0, y: 0 }, { x: -2, y: 5 }, true, false)).toEqual({ x: -5, y: 0, w: 5, h: 5 });
  });
  it('from centre', () => {
    expect(dragRect({ x: 0, y: 0 }, { x: 2, y: 1 }, false, true)).toEqual({ x: -2, y: -1, w: 4, h: 2 });
  });
  it('works at extreme scales', () => {
    const r = dragRect({ x: 1e-9, y: 1e-9 }, { x: 3e-9, y: 2e-9 }, false, false);
    expect(r.w).toBeCloseTo(2e-9, 20);
    expect(r.h).toBeCloseTo(1e-9, 20);
  });
});

describe('snapToAngle', () => {
  it('snaps to 15 degree steps and keeps the length', () => {
    const p = snapToAngle({ x: 0, y: 0 }, { x: 10, y: 1 });
    expect(p.y).toBeCloseTo(0);
    expect(p.x).toBeCloseTo(Math.hypot(10, 1));
  });
  it('is scale independent', () => {
    const p = snapToAngle({ x: 0, y: 0 }, { x: 1e-10, y: 0.95e-10 });
    expect(p.x).toBeCloseTo(p.y, 20);
  });
  it('returns the point for a zero length', () => {
    expect(snapToAngle({ x: 1, y: 1 }, { x: 1, y: 1 })).toEqual({ x: 1, y: 1 });
  });
});

describe('constrainAxis', () => {
  it('keeps the dominant axis', () => {
    expect(constrainAxis(5, -2)).toEqual([5, 0]);
    expect(constrainAxis(1, -2)).toEqual([0, -2]);
  });
});

describe('wheel', () => {
  it('normalises delta modes and NaN', () => {
    expect(wheelPixels(1, 2, 1, 800)).toEqual([16, 32]);
    expect(wheelPixels(0, 1, 2, 800)).toEqual([0, 800]);
    expect(wheelPixels(NaN, 3, 0, 800)).toEqual([0, 3]);
  });
  it('one mouse notch zooms ~15-20%', () => {
    const f = wheelZoomFactor(-100);
    expect(f).toBeGreaterThan(1.15);
    expect(f).toBeLessThan(1.2);
    expect(wheelZoomFactor(100)).toBeCloseTo(1 / f);
  });
  it('small pinch deltas are continuous and absurd deltas are clamped', () => {
    expect(wheelZoomFactor(-2)).toBeCloseTo(Math.exp(0.02));
    expect(wheelZoomFactor(-1e9)).toBeCloseTo(wheelZoomFactor(-120), 4);
    expect(wheelZoomFactor(-1e9)).toBeLessThan(1.2);
    expect(wheelZoomFactor(NaN)).toBe(1);
  });
  it('is monotonic: a bigger delta never zooms less', () => {
    let prev = Infinity;
    for (let d = -200; d <= 200; d += 0.5) {
      const f = wheelZoomFactor(d);
      expect(f).toBeLessThanOrEqual(prev);
      prev = f;
    }
    // e.g. 29 px vs 31 px used to jump from 25 % to 5 %.
    expect(wheelZoomFactor(31)).toBeLessThanOrEqual(wheelZoomFactor(29));
    // A Firefox 3-line notch (48 px) is a full-size step.
    expect(1 - wheelZoomFactor(48)).toBeGreaterThan(0.14);
  });
});

describe('finishCreation', () => {
  it('records the new element as selected in its history step', () => {
    const s = new Store();
    s.setTool('rect');
    finishCreation(s, rect('a'));
    expect(s.tool).toBe('select');
    expect([...s.selection]).toEqual(['a']);
    // Undoing a later edit restores the selection; redoing the creation selects it.
    s.updateElements([rect('a', 50)]);
    s.commit();
    s.undo();
    expect([...s.selection]).toEqual(['a']);
    s.undo();
    expect(s.elements).toHaveLength(0);
    s.redo();
    expect([...s.selection]).toEqual(['a']);
  });
  it('with a locked tool: stays in the tool and selects nothing', () => {
    const s = new Store();
    s.setTool('rect');
    s.setToolLocked(true);
    finishCreation(s, rect('a'));
    expect(s.tool).toBe('rect');
    expect(s.selection.size).toBe(0);
    expect(s.hasUncommitted).toBe(false);
  });
  it('edit: enters text editing (the edited element is selected even in a locked tool)', () => {
    const s = new Store();
    s.setTool('note');
    s.setToolLocked(true);
    finishCreation(s, rect('n'), true);
    expect(s.editingId).toBe('n');
    expect([...s.selection]).toEqual(['n']);
    s.setEditing(null);
    expect(s.selection.size).toBe(0);
  });
});

describe('short selected line (r2-int-3)', async () => {
  const { createLine, defaultPrefs } = await import('../src/core/elements');
  const { lineHandles, lineHandleRadius, SMALL_LINE_PX, HANDLE_HIT_RADIUS } = await import('../src/core/handles');
  const { selectCursor } = await import('../src/tools/select');
  const setup = (len: number, z: number) => {
    const s = new Store();
    const l = createLine({ x: 0, y: 0 }, { x: len, y: 0 }, defaultPrefs());
    s.addElements([l]);
    s.setTool('select');
    s.setSelection([l.id]);
    s.setCamera({ x: 0, y: -10 / z, z });
    return { s, l };
  };
  it('has no bend handle and small end handles when short on screen, at any zoom', () => {
    for (const z of [1e-9, 1, 1e9]) {
      const { l, s } = setup(18 / z, z);
      expect(lineHandles(l, s.camera).map((h) => h.id)).toEqual(['start', 'end']);
      expect(lineHandleRadius(l, s.camera)).toBeCloseTo(4.5, 6);
      // Middle of the line drags it; the end points still grab their handle.
      expect(selectCursor(s, { x: 7, y: 10 }, { x: 7 / z, y: 0 }).cursor).toBe('move');
      expect(selectCursor(s, { x: 9, y: 10 }, { x: 9 / z, y: 0 }).cursor).toBe('move');
      expect(selectCursor(s, { x: 0, y: 10 }, { x: 0, y: 0 }).cursor).toBe('crosshair');
      expect(selectCursor(s, { x: 18, y: 10 }, { x: 18 / z, y: 0 }).cursor).toBe('crosshair');
    }
  });
  it('a long line keeps all three handles at the full radius', () => {
    const { l, s } = setup(SMALL_LINE_PX + 2, 1);
    expect(lineHandles(l, s.camera).map((h) => h.id)).toEqual(['start', 'end', 'mid']);
    expect(lineHandleRadius(l, s.camera)).toBe(HANDLE_HIT_RADIUS);
    expect(selectCursor(s, { x: (SMALL_LINE_PX + 2) / 2, y: 10 }, { x: (SMALL_LINE_PX + 2) / 2, y: 0 }).cursor).toBe('pointer');
  });
});
