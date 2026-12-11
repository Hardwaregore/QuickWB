import { describe, expect, it } from 'vitest';
import { worldToScreen } from '../src/core/camera';
import { createLine, createShape, defaultPrefs, moveLinePoint } from '../src/core/elements';
import {
  cropHandles,
  frameAABB,
  frameCorners,
  frameHandles,
  hitHandle,
  isSmallFrame,
  lineHandles,
  resizeCrop,
  ROTATE_HANDLE_OFFSET,
  selectionFrame,
} from '../src/core/handles';
import type { Handle, HandleId, SelectionFrame } from '../src/core/types';

const P = (x: number, y: number) => ({ x, y });
const style = defaultPrefs();
const byId = (hs: Handle[], id: HandleId) => {
  const h = hs.find((x) => x.id === id);
  if (!h) throw new Error(`missing ${id}`);
  return h;
};

describe('selectionFrame', () => {
  it('none / single / multi', () => {
    expect(selectionFrame([])).toBeNull();
    const r = { ...createShape('rect', { x: 0, y: 0, w: 10, h: 20 }, style), rotation: 0.5 };
    expect(selectionFrame([r])).toEqual({ cx: 5, cy: 10, w: 10, h: 20, rotation: 0.5 });
    const a = createShape('rect', { x: 0, y: 0, w: 10, h: 10 }, style);
    const b = createShape('rect', { x: 20, y: 30, w: 10, h: 10 }, style);
    expect(selectionFrame([a, b])).toEqual({ cx: 15, cy: 20, w: 30, h: 40, rotation: 0 });
    // Multi uses rotated AABBs.
    const m = selectionFrame([a, { ...b, rotation: Math.PI / 4 }]);
    expect(m?.rotation).toBe(0);
    expect(m && m.cx + m.w / 2).toBeCloseTo(25 + 5 * Math.SQRT2, 9);
  });
  it('frameCorners / frameAABB', () => {
    const f: SelectionFrame = { cx: 0, cy: 0, w: 4, h: 2, rotation: Math.PI / 2 };
    const c = frameCorners(f);
    // nw (-2,-1) rotated cw 90deg -> (1,-2)
    expect(c[0].x).toBeCloseTo(1, 12);
    expect(c[0].y).toBeCloseTo(-2, 12);
    const bb = frameAABB(f);
    expect(bb.w).toBeCloseTo(2, 12);
    expect(bb.h).toBeCloseTo(4, 12);
  });
});

describe('frameHandles', () => {
  const cam = { x: 0, y: 0, z: 1 };
  it('places handles in screen space with a rotate handle above the top edge', () => {
    const f: SelectionFrame = { cx: 100, cy: 100, w: 100, h: 60, rotation: 0 };
    const hs = frameHandles(f, cam);
    expect(hs.map((h) => h.id).sort()).toEqual(['e', 'n', 'ne', 'nw', 'rotate', 's', 'se', 'sw', 'w']);
    expect(byId(hs, 'nw')).toMatchObject({ x: 50, y: 70, cursor: 'nwse-resize' });
    expect(byId(hs, 'ne').cursor).toBe('nesw-resize');
    expect(byId(hs, 'n')).toMatchObject({ x: 100, y: 70, cursor: 'ns-resize' });
    expect(byId(hs, 'e').cursor).toBe('ew-resize');
    expect(byId(hs, 'rotate')).toMatchObject({ x: 100, y: 70 - ROTATE_HANDLE_OFFSET, cursor: 'grab' });
  });
  it('cursors and rotate handle follow the rotation', () => {
    const f: SelectionFrame = { cx: 0, cy: 0, w: 100, h: 100, rotation: Math.PI / 2 };
    const hs = frameHandles(f, cam);
    expect(byId(hs, 'n').cursor).toBe('ew-resize');
    expect(byId(hs, 'e').cursor).toBe('ns-resize');
    expect(byId(hs, 'nw').cursor).toBe('nesw-resize');
    const rot = byId(hs, 'rotate');
    expect(rot.x).toBeCloseTo(50 + ROTATE_HANDLE_OFFSET, 9);
    expect(rot.y).toBeCloseTo(0, 9);
    const f45 = frameHandles({ ...f, rotation: Math.PI / 4 }, cam);
    expect(byId(f45, 'n').cursor).toBe('nesw-resize');
    expect(byId(f45, 'nw').cursor).toBe('ns-resize');
  });
  it('omits edge handles on a small axis (screen px, at any zoom)', () => {
    for (const z of [1e-10, 1, 1e10]) {
      const camZ = { x: 0, y: 0, z };
      const narrow: SelectionFrame = { cx: 0, cy: 0, w: 30 / z, h: 100 / z, rotation: 0 };
      const ids = frameHandles(narrow, camZ).map((h) => h.id);
      expect(ids).not.toContain('n');
      expect(ids).not.toContain('s');
      expect(ids).toContain('e');
      expect(ids).toContain('w');
      expect(ids).toContain('nw');
      const se = byId(frameHandles(narrow, camZ), 'se');
      expect(se.x).toBeCloseTo(15, 6);
      expect(se.y).toBeCloseTo(50, 6);
      const flat: SelectionFrame = { cx: 0, cy: 0, w: 100 / z, h: 0, rotation: 0 };
      const fids = frameHandles(flat, camZ).map((h) => h.id);
      // 'n' / 's' would only resize the zero height: omitted.
      expect(fids).toContain('nw');
      expect(fids).not.toContain('n');
      expect(fids).not.toContain('e');
    }
  });
  it('a frame under HANDLE_HIT_RADIUS px (pen dot) has no resize handles, only rotate', () => {
    for (const z of [1e-10, 1, 1e10]) {
      const camZ = { x: 0, y: 0, z };
      expect(frameHandles({ cx: 5, cy: 5, w: 0, h: 0, rotation: 0 }, camZ).map((h) => h.id)).toEqual(['rotate']);
      expect(frameHandles({ cx: 5, cy: 5, w: 6 / z, h: 3 / z, rotation: 0 }, camZ).map((h) => h.id)).toEqual(['rotate']);
      expect(frameHandles({ cx: 5, cy: 5, w: 12 / z, h: 12 / z, rotation: 0 }, camZ)).toHaveLength(5);
    }
  });
  it('omits edge handles that would only resize a zero extent', () => {
    const flat = frameHandles({ cx: 0, cy: 0, w: 200, h: 0, rotation: 0 }, cam).map((h) => h.id);
    expect(flat.sort()).toEqual(['ne', 'nw', 'rotate', 'se', 'sw']);
    const tall = frameHandles({ cx: 0, cy: 0, w: 0, h: 200, rotation: 0 }, cam).map((h) => h.id);
    expect(tall.sort()).toEqual(['ne', 'nw', 'rotate', 'se', 'sw']);
  });
});

describe('isSmallFrame', () => {
  it('compares the shorter screen side with SMALL_FRAME_PX at any zoom', () => {
    for (const z of [1e-10, 1, 1e10]) {
      const camZ = { x: 0, y: 0, z };
      const f = (w: number, h: number): SelectionFrame => ({ cx: 0, cy: 0, w: w / z, h: h / z, rotation: 0 });
      expect(isSmallFrame(f(12, 12), camZ)).toBe(true);
      expect(isSmallFrame(f(0, 0), camZ)).toBe(true);
      expect(isSmallFrame(f(200, 5), camZ)).toBe(true);
      expect(isSmallFrame(f(200, 100), camZ)).toBe(false);
    }
    // A big element zoomed far out is small on screen.
    expect(isSmallFrame({ cx: 0, cy: 0, w: 1000, h: 1000, rotation: 0 }, { x: 0, y: 0, z: 0.01 })).toBe(true);
  });
});

describe('lineHandles / hitHandle', () => {
  it('returns start, end and the bend point', () => {
    const cam = { x: 10, y: 0, z: 2 };
    const l = createLine(P(10, 0), P(30, 20), style);
    const hs = lineHandles(l, cam);
    expect(byId(hs, 'start')).toMatchObject({ x: 0, y: 0 });
    expect(byId(hs, 'end')).toMatchObject({ x: 40, y: 40 });
    expect(byId(hs, 'mid')).toMatchObject({ x: 20, y: 20 });
    const curved = moveLinePoint(l, 'mid', P(30, 0), 0.1);
    expect(byId(lineHandles(curved, cam), 'mid')).toMatchObject(worldToScreen(cam, P(30, 0)));
  });
  it('hitHandle picks the closest within radius', () => {
    const hs: Handle[] = [
      { id: 'nw', x: 0, y: 0, cursor: '' },
      { id: 'n', x: 8, y: 0, cursor: '' },
    ];
    expect(hitHandle(hs, P(5, 0))?.id).toBe('n');
    expect(hitHandle(hs, P(-3, 0))?.id).toBe('nw');
    expect(hitHandle(hs, P(30, 30))).toBeNull();
    expect(hitHandle(hs, P(30, 0), 25)?.id).toBe('n');
    expect(hitHandle([], P(0, 0))).toBeNull();
  });
});

describe('crop', () => {
  it('cropHandles never omits edges', () => {
    const hs = cropHandles({ x: 0, y: 0, w: 1, h: 1 }, { x: 0, y: 0, z: 1 });
    expect(hs).toHaveLength(8);
    expect(byId(hs, 'se')).toMatchObject({ x: 1, y: 1, cursor: 'nwse-resize' });
    expect(byId(hs, 'n')).toMatchObject({ x: 0.5, y: 0, cursor: 'ns-resize' });
  });
  it('resizeCrop moves the dragged sides and normalises flips', () => {
    const c = { x: 0, y: 0, w: 100, h: 50 };
    expect(resizeCrop(c, 'se', P(120, 70))).toEqual({ x: 0, y: 0, w: 120, h: 70 });
    expect(resizeCrop(c, 'n', P(999, 10))).toEqual({ x: 0, y: 10, w: 100, h: 40 });
    expect(resizeCrop(c, 'w', P(150, 0))).toEqual({ x: 100, y: 0, w: 50, h: 50 });
    expect(resizeCrop(c, 'nw', P(-1e-9, -1e-9))).toEqual({ x: -1e-9, y: -1e-9, w: 100 + 1e-9, h: 50 + 1e-9 });
    expect(resizeCrop(c, 'rotate', P(5, 5))).toBe(c);
    expect(resizeCrop(c, 'e', P(NaN, 5))).toBe(c);
  });
});
