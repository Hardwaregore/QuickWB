import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { HIGHLIGHTER_DEFAULT_COLOR, LINE_HEIGHT, NOTE_DEFAULT_FILL, REF_FONT_PX } from '../src/core/constants';
import {
  cloneElement,
  contentBounds,
  createFile,
  createGraph,
  createImage,
  defaultGraphContent,
  createLine,
  createPath,
  createShape,
  createText,
  defaultPrefs,
  elementAABB,
  elementCenter,
  elementContainsPoint,
  elementCorners,
  elementIntersectsRect,
  elementOutline,
  elementsAABB,
  hitTest,
  hitTestAll,
  isErasable,
  lineEnds,
  moveLinePoint,
  newId,
  relayout,
  renderBounds,
  resizeElements,
  rotateElements,
  segmentHitsElement,
  styleForTool,
  toLocal,
  toWorld,
  translateElement,
  worldPoints,
} from '../src/core/elements';
import { selectionFrame } from '../src/core/handles';
import { setTextMeasurer } from '../src/core/text';
import type { HandleId, Point, ShapeElement, Style, WBElement } from '../src/core/types';

const P = (x: number, y: number): Point => ({ x, y });
const style = (over: Partial<Style> = {}): Style => ({ ...defaultPrefs(), strokeWidth: 2, fontSize: 20, ...over });
const rel = (a: number, b: number, scale = Math.max(Math.abs(a), Math.abs(b))) =>
  scale === 0 ? Math.abs(a - b) : Math.abs(a - b) / scale;
const expectPt = (a: Point, b: Point, scale: number, tol = 1e-9) => {
  expect(rel(a.x, b.x, scale)).toBeLessThan(tol);
  expect(rel(a.y, b.y, scale)).toBeLessThan(tol);
};
const finiteEl = (el: WBElement) => {
  for (const v of [el.x, el.y, el.w, el.h, el.rotation, el.style.strokeWidth, el.style.fontSize]) {
    expect(Number.isFinite(v)).toBe(true);
  }
  if (el.type === 'path' || el.type === 'line') for (const v of el.points) expect(Number.isFinite(v)).toBe(true);
};

// 10 REF units per char.
beforeEach(() => setTextMeasurer((t) => t.length * 10));
afterEach(() => setTextMeasurer(null));

describe('creation', () => {
  it('newId is url-safe and unique', () => {
    const ids = new Set(Array.from({ length: 200 }, () => newId()));
    expect(ids.size).toBe(200);
    for (const id of ids) expect(id).toMatch(/^[A-Za-z0-9_-]{16}$/);
  });
  it('styleForTool converts screen px to world units and applies tool rules', () => {
    const prefs = defaultPrefs();
    const z = 4;
    const pen = styleForTool({ ...prefs, fill: '#ffc9c9' }, z, 'pen');
    expect(pen.strokeWidth).toBe(prefs.strokeWidth / z);
    expect(pen.fontSize).toBe(prefs.fontSize / z);
    expect(pen.fill).toBe('transparent');
    const hl = styleForTool(prefs, z, 'highlighter');
    expect(hl.stroke).toBe(HIGHLIGHTER_DEFAULT_COLOR);
    expect(hl.strokeWidth).toBe((prefs.strokeWidth * 5) / z);
    expect(styleForTool({ ...prefs, stroke: '#e03131' }, z, 'highlighter').stroke).toBe('#e03131');
    const line = styleForTool(prefs, z, 'line');
    expect([line.arrowStart, line.arrowEnd]).toEqual(['none', 'none']);
    expect(styleForTool({ ...prefs, arrowEnd: 'none' }, z, 'arrow').arrowEnd).toBe('arrow');
    expect(styleForTool({ ...prefs, arrowEnd: 'dot', arrowStart: 'triangle' }, z, 'arrow').arrowStart).toBe('triangle');
    const note = styleForTool({ ...prefs, dash: 'dashed' }, z, 'note');
    expect(note.fill).toBe(NOTE_DEFAULT_FILL);
    expect(note.dash).toBe('solid');
    expect(styleForTool({ ...prefs, fill: '#a5d8ff' }, z, 'note').fill).toBe('#a5d8ff');
    expect(styleForTool({ ...prefs, fill: '#a5d8ff' }, z, 'text').fill).toBe('transparent');
    expect(styleForTool({ ...prefs, fill: '#a5d8ff' }, z, 'rect').fill).toBe('#a5d8ff');
  });
  it('createPath stores local points relative to the bounding box', () => {
    const p = createPath([P(10, 20), P(30, 10), P(20, 40)], style(), false);
    expect([p.x, p.y, p.w, p.h]).toEqual([10, 10, 20, 30]);
    expect(p.points).toEqual([0, 10, 20, 0, 10, 30]);
    expect(worldPoints(p)).toEqual([P(10, 20), P(30, 10), P(20, 40)]);
    const dot = createPath([P(5, 5)], style(), true);
    expect([dot.w, dot.h, dot.points]).toEqual([0, 0, [0, 0]]);
    expect(dot.highlighter).toBe(true);
    const bad = createPath([P(NaN, 1)], style(), false);
    finiteEl(bad);
    expect(bad.points.length).toBe(2);
  });
  it('createLine / createText / createImage / createFile', () => {
    const l = createLine(P(10, 10), P(0, 20), style());
    expect([l.x, l.y, l.w, l.h, l.rotation]).toEqual([0, 10, 10, 10, 0]);
    expect(lineEnds(l)).toEqual({ start: P(10, 10), end: P(0, 20), mid: null });
    const t = createText(P(5, 6), 'abc\nab', style({ fontSize: REF_FONT_PX }));
    expect([t.x, t.y, t.w]).toEqual([5, 6, 30]);
    expect(t.h).toBeCloseTo(2 * REF_FONT_PX * LINE_HEIGHT, 9);
    const img = createImage('a1', { x: 1, y: 2, w: 3, h: 4 }, style());
    expect([img.type, img.assetId, img.w]).toEqual(['image', 'a1', 3]);
    const f = createFile({ id: 'f', name: 'x.zip', mime: 'application/zip', size: 10 }, P(0, 0), 1e-6, style());
    expect(f.w).toBeCloseTo(240e6, 3);
    expect(f.h).toBeCloseTo(64e6, 3);
    expect(f.name).toBe('x.zip');
  });
});

describe('queries', () => {
  it('local/world conversions respect rotation', () => {
    const r = { ...createShape('rect', { x: 0, y: 0, w: 10, h: 4 }, style()), rotation: Math.PI / 2 };
    // Centre (5, 2); local nw (0,0) is centre + (-5,-2) rotated cw 90deg = centre + (2,-5).
    const nw = toWorld(r, P(0, 0));
    expect(nw.x).toBeCloseTo(7, 12);
    expect(nw.y).toBeCloseTo(-3, 12);
    const back = toLocal(r, nw);
    expect(back.x).toBeCloseTo(0, 12);
    expect(back.y).toBeCloseTo(0, 12);
    const c = elementCorners(r);
    expect(c[0].x).toBeCloseTo(7, 12);
    const aabb = elementAABB(r);
    expect(aabb.x).toBeCloseTo(3, 12);
    expect(aabb.w).toBeCloseTo(4, 12);
    expect(aabb.h).toBeCloseTo(10, 12);
    expect(elementCenter(r)).toEqual(P(5, 2));
  });
  it('elementsAABB / contentBounds', () => {
    expect(elementsAABB([])).toBeNull();
    expect(contentBounds([])).toBeNull();
    const a = createShape('rect', { x: 0, y: 0, w: 1, h: 1 }, style({ strokeWidth: 0.2 }));
    const b = createShape('rect', { x: 5, y: 5, w: 1, h: 1 }, style({ strokeWidth: 0.2 }));
    expect(elementsAABB([a, b])).toEqual({ x: 0, y: 0, w: 6, h: 6 });
    const cb = contentBounds([a, b]);
    expect(cb?.x).toBeCloseTo(-0.1, 12);
    expect(cb?.w).toBeCloseTo(6.2, 12);
  });
  it('renderBounds covers arrowheads and curve bulge', () => {
    const arrow = createLine(P(0, 0), P(100, 0), style({ strokeWidth: 2, arrowEnd: 'arrow' }));
    const rb = renderBounds(arrow);
    expect(rb.x + rb.w).toBeGreaterThanOrEqual(100 + 4 * 2);
    expect(rb.y).toBeLessThanOrEqual(-4 * 2);
    const curved = moveLinePoint(createLine(P(0, 0), P(100, 0), style({ strokeWidth: 1, arrowEnd: 'none' })), 'mid', P(50, 50), 1);
    const cb = renderBounds(curved);
    const outline = elementOutline(curved).points;
    for (const p of outline) {
      expect(p.y).toBeLessThanOrEqual(cb.y + cb.h);
      expect(p.x).toBeGreaterThanOrEqual(cb.x);
    }
    const note = createShape('note', { x: 0, y: 0, w: 100, h: 100 }, style());
    const nb = renderBounds(note);
    expect(nb.w).toBeGreaterThan(100);
  });
  it('outlines', () => {
    const d = createShape('diamond', { x: 0, y: 0, w: 10, h: 20 }, style());
    expect(elementOutline(d)).toEqual({ points: [P(5, 0), P(10, 10), P(5, 20), P(0, 10)], closed: true });
    const e = createShape('ellipse', { x: 0, y: 0, w: 10, h: 20 }, style());
    expect(elementOutline(e, 16).points).toHaveLength(16);
    const l = moveLinePoint(createLine(P(0, 0), P(10, 0), style()), 'mid', P(5, 5), 0.01);
    const lo = elementOutline(l, 8);
    expect(lo.closed).toBe(false);
    expect(lo.points).toHaveLength(9);
    expect(lo.points[4].x).toBeCloseTo(5, 12);
    expect(lo.points[4].y).toBeCloseTo(5, 12);
  });
});

describe('hitTest', () => {
  const tol = 1;
  it('unfilled shapes only hit near the outline', () => {
    const r = createShape('rect', { x: 0, y: 0, w: 100, h: 100 }, style({ strokeWidth: 2 }));
    expect(hitTest(r, P(50, 50), tol)).toBe(false);
    expect(hitTest(r, P(1.9, 50), tol)).toBe(true);
    expect(hitTest(r, P(-1.9, 50), tol)).toBe(true);
    expect(hitTest(r, P(-2.5, 50), tol)).toBe(false);
  });
  it('filled shapes, labelled shapes, notes, images, files and text hit inside', () => {
    const base = { x: 0, y: 0, w: 100, h: 100 };
    const filled = createShape('rect', base, style({ fill: '#ffc9c9' }));
    const labelled: ShapeElement = { ...createShape('ellipse', base, style()), text: 'hi' };
    const note = createShape('note', base, style());
    const img = createImage('a', base, style());
    const file = createFile({ id: 'f', name: 'n', mime: 'm', size: 1 }, P(0, 0), 1, style());
    const text = createText(P(0, 0), 'hello', style({ fontSize: REF_FONT_PX }));
    for (const el of [filled, labelled, note, img, file, text]) expect(hitTest(el, P(20, 30), tol)).toBe(true);
    expect(hitTest(filled, P(150, 50), tol)).toBe(false);
  });
  it('ellipse and diamond use their real outline', () => {
    const e = createShape('ellipse', { x: 0, y: 0, w: 100, h: 100 }, style({ fill: '#ffc9c9' }));
    expect(hitTest(e, P(5, 5), tol)).toBe(false); // corner of the box, outside the ellipse
    const d = createShape('diamond', { x: 0, y: 0, w: 100, h: 100 }, style({ fill: '#ffc9c9' }));
    expect(hitTest(d, P(10, 10), tol)).toBe(false);
    expect(hitTest(d, P(50, 10), tol)).toBe(true);
  });
  it('respects rotation', () => {
    const r = { ...createShape('rect', { x: 0, y: 0, w: 100, h: 10 }, style({ fill: '#ffc9c9' })), rotation: Math.PI / 2 };
    expect(hitTest(r, P(50, 40), 0)).toBe(true);
    expect(hitTest(r, P(10, 5), 0)).toBe(false);
  });
  it('paths and lines hit within tolerance + half stroke', () => {
    const p = createPath([P(0, 0), P(100, 0), P(100, 100)], style({ strokeWidth: 4 }), false);
    expect(hitTest(p, P(50, 2.9), 1)).toBe(true);
    expect(hitTest(p, P(50, 3.1), 1)).toBe(false);
    expect(hitTest(p, P(50, 50), 1)).toBe(false);
    const dot = createPath([P(10, 10)], style({ strokeWidth: 2 }), false);
    expect(hitTest(dot, P(11.5, 10), 1)).toBe(true);
    expect(hitTest(dot, P(12.5, 10), 1)).toBe(false);
    const curve = moveLinePoint(createLine(P(0, 0), P(100, 0), style({ strokeWidth: 2 })), 'mid', P(50, 50), 1);
    expect(hitTest(curve, P(50, 50), 0.5)).toBe(true);
    expect(hitTest(curve, P(50, 0), 0.5)).toBe(false);
  });
  it('works at extreme scales with px/zoom tolerances', () => {
    for (const s of [1e-9, 1e9]) {
      const r = createShape('rect', { x: 3 * s, y: 3 * s, w: 100 * s, h: 100 * s }, style({ strokeWidth: 2 * s }));
      expect(hitTest(r, P(3 * s + 1.5 * s, 50 * s), 1 * s)).toBe(true);
      expect(hitTest(r, P(53 * s, 53 * s), 1 * s)).toBe(false);
      const l = createLine(P(0, 0), P(100 * s, 100 * s), style({ strokeWidth: 2 * s }));
      expect(hitTest(l, P(50 * s, 51 * s), 1 * s)).toBe(true);
      expect(hitTest(l, P(50 * s, 55 * s), 1 * s)).toBe(false);
    }
  });
  it('NaN never hits; hitTestAll returns the topmost', () => {
    const a = createShape('rect', { x: 0, y: 0, w: 10, h: 10 }, style({ fill: '#ffc9c9' }));
    const b = createShape('rect', { x: 5, y: 5, w: 10, h: 10 }, style({ fill: '#ffc9c9' }));
    expect(hitTest(a, P(NaN, 1), 1)).toBe(false);
    expect(hitTestAll([a, b], P(7, 7), 0)).toBe(b);
    expect(hitTestAll([a, b], P(2, 2), 0)).toBe(a);
    expect(hitTestAll([a, b], P(50, 50), 0)).toBeNull();
    const zero = createShape('rect', { x: 1, y: 1, w: 0, h: 0 }, style({ strokeWidth: 0 }));
    expect(hitTest(zero, P(1, 1), 0.1)).toBe(true);
  });
});

describe('elementIntersectsRect', () => {
  it('closed shapes: edge crossing, contained, rect inside solid shape', () => {
    const filled = createShape('rect', { x: 0, y: 0, w: 100, h: 100 }, style({ fill: '#ffc9c9' }));
    const hollow = createShape('rect', { x: 0, y: 0, w: 100, h: 100 }, style());
    expect(elementIntersectsRect(hollow, { x: -10, y: 40, w: 20, h: 20 })).toBe(true);
    expect(elementIntersectsRect(hollow, { x: -10, y: -10, w: 200, h: 200 })).toBe(true);
    expect(elementIntersectsRect(hollow, { x: 40, y: 40, w: 20, h: 20 })).toBe(false);
    expect(elementIntersectsRect(filled, { x: 40, y: 40, w: 20, h: 20 })).toBe(true);
    expect(elementIntersectsRect(filled, { x: 200, y: 200, w: 20, h: 20 })).toBe(false);
  });
  it('respects rotation and real outlines', () => {
    const d = createShape('diamond', { x: 0, y: 0, w: 100, h: 100 }, style({ fill: '#ffc9c9' }));
    expect(elementIntersectsRect(d, { x: 0, y: 0, w: 10, h: 10 })).toBe(false);
    const r = { ...createShape('rect', { x: 0, y: 45, w: 100, h: 10 }, style()), rotation: Math.PI / 2 };
    expect(elementIntersectsRect(r, { x: 0, y: 40, w: 10, h: 20 })).toBe(false);
    expect(elementIntersectsRect(r, { x: 40, y: 0, w: 20, h: 5 })).toBe(true);
  });
  it('paths and lines', () => {
    const l = createLine(P(0, 0), P(100, 100), style());
    expect(elementIntersectsRect(l, { x: 0, y: 90, w: 10, h: 10 })).toBe(false);
    expect(elementIntersectsRect(l, { x: 45, y: 45, w: 10, h: 10 })).toBe(true);
    const dot = createPath([P(5, 5)], style(), false);
    expect(elementIntersectsRect(dot, { x: 0, y: 0, w: 10, h: 10 })).toBe(true);
    expect(elementIntersectsRect(dot, { x: 6, y: 0, w: 10, h: 10 })).toBe(false);
  });
});

describe('segmentHitsElement', () => {
  it('detects fast swipes across strokes and shapes', () => {
    const l = createLine(P(0, 0), P(100, 0), style({ strokeWidth: 2 }));
    expect(segmentHitsElement(l, P(50, -50), P(50, 50), 0)).toBe(true);
    expect(segmentHitsElement(l, P(50, -50), P(50, -10), 1)).toBe(false);
    const hollow = createShape('rect', { x: 0, y: 0, w: 100, h: 100 }, style());
    expect(segmentHitsElement(hollow, P(40, 40), P(60, 60), 1)).toBe(false);
    expect(segmentHitsElement(hollow, P(-50, 50), P(150, 50), 1)).toBe(true);
    const filled = createShape('ellipse', { x: 0, y: 0, w: 100, h: 100 }, style({ fill: '#ffc9c9' }));
    expect(segmentHitsElement(filled, P(40, 40), P(60, 60), 0)).toBe(true);
    expect(segmentHitsElement(filled, P(0, 0), P(0, 0), 0)).toBe(false);
    expect(segmentHitsElement(filled, P(NaN, 0), P(0, 0), 0)).toBe(false);
  });
});

describe('transforms', () => {
  it('translateElement and cloneElement', () => {
    const p = createPath([P(0, 0), P(10, 10)], style(), false);
    const t = translateElement(p, 5, -5);
    expect([t.x, t.y]).toEqual([5, -5]);
    expect(t.points).toBe(p.points);
    expect(translateElement(p, 0, 0)).toBe(p);
    const c = cloneElement(p, 1, 1);
    expect(c.id).not.toBe(p.id);
    expect(c.points).toEqual(p.points);
    expect(c.points).not.toBe(p.points);
    expect([c.x, c.y]).toEqual([1, 1]);
  });
  it('rotateElements: boxes move their centre and gain rotation; lines rotate points', () => {
    const r = createShape('rect', { x: 10, y: -1, w: 2, h: 2 }, style());
    const l = createLine(P(10, 0), P(20, 0), style());
    const [r2, l2] = rotateElements([r, l], P(0, 0), Math.PI / 2);
    const c = elementCenter(r2);
    expect(c.x).toBeCloseTo(0, 12);
    expect(c.y).toBeCloseTo(11, 12);
    expect(r2.rotation).toBeCloseTo(Math.PI / 2, 12);
    expect(l2.rotation).toBe(0);
    const ends = lineEnds(l2 as typeof l);
    expect(ends.start.x).toBeCloseTo(0, 12);
    expect(ends.start.y).toBeCloseTo(10, 12);
    expect(ends.end.y).toBeCloseTo(20, 12);
    expect(l2.w).toBeCloseTo(0, 12);
    expect(l2.h).toBeCloseTo(10, 12);
    expect(rotateElements([r], P(0, 0), NaN)[0]).toBe(r);
  });
  it('moveLinePoint: ends, bend and straighten', () => {
    const l = createLine(P(0, 0), P(100, 0), style());
    const e = moveLinePoint(l, 'end', P(100, 50), 1);
    expect(lineEnds(e).end).toEqual(P(100, 50));
    expect([e.x, e.y, e.w, e.h]).toEqual([0, 0, 100, 50]);
    const bent = moveLinePoint(l, 'mid', P(50, 30), 1);
    expect(bent.points).toHaveLength(6);
    expect(lineEnds(bent).mid).toEqual(P(50, 30));
    const s = moveLinePoint(bent, 'start', P(-10, 0), 1);
    expect(lineEnds(s).mid).toEqual(P(50, 30));
    expect(lineEnds(s).start).toEqual(P(-10, 0));
    const straight = moveLinePoint(bent, 'mid', P(50, 0.5), 1);
    expect(straight.points).toHaveLength(4);
    expect(lineEnds(straight)).toEqual({ start: P(0, 0), end: P(100, 0), mid: null });
    expect(moveLinePoint(l, 'end', P(NaN, 0), 1)).toBe(l);
  });
  it('relayout: text re-measures, notes grow but never shrink', () => {
    const t = createText(P(0, 0), 'ab', style({ fontSize: REF_FONT_PX }));
    const t2 = relayout({ ...t, text: 'abcd\nx' });
    expect([t2.x, t2.y, t2.w]).toEqual([0, 0, 40]);
    expect(t2.h).toBeCloseTo(2 * REF_FONT_PX * LINE_HEIGHT, 9);
    // Rotated text keeps its world top-left corner.
    const rt = { ...t, rotation: 0.7 };
    const rt2 = relayout({ ...rt, text: 'abcdefgh' });
    expectPt(toWorld(rt2, P(0, 0)), toWorld(rt, P(0, 0)), 100);
    const note = { ...createShape('note', { x: 0, y: 0, w: 200, h: 50 }, style({ fontSize: REF_FONT_PX })), text: 'aaaa aaaa aaaa' };
    const n2 = relayout(note);
    // Inner width 100 (200 - 2 * 50 padding): 'aaaa aaaa' (90) fits, so 2 lines + 2 * 50 padding.
    expect(n2.h).toBeCloseTo(2 * 130 + 100, 9);
    const big = { ...note, h: 1000 };
    expect(relayout(big).h).toBe(1000);
    const rect = { ...createShape('rect', { x: 0, y: 0, w: 10, h: 10 }, style()), text: 'long label text' };
    expect(relayout(rect)).toBe(rect);
  });
});

describe('resizeElements: single element', () => {
  const noOpts = { keepAspect: false, fromCenter: false };
  const handles: HandleId[] = ['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w'];
  const opposite: Record<string, number> = { nw: 2, ne: 3, se: 0, sw: 1 };

  it('resizes an axis-aligned rect from the se handle', () => {
    const r = createShape('rect', { x: 0, y: 0, w: 100, h: 50 }, style());
    const frame = selectionFrame([r]);
    if (!frame) throw new Error('frame');
    const { elements, frame: f2 } = resizeElements([r], frame, 'se', P(200, 75), noOpts);
    expect(elements[0]).toMatchObject({ x: 0, y: 0, w: 200, h: 75 });
    expect(f2).toMatchObject({ cx: 100, cy: 37.5, w: 200, h: 75 });
    const { elements: e2 } = resizeElements([r], frame, 'e', P(150, 999), noOpts);
    expect(e2[0]).toMatchObject({ x: 0, y: 0, w: 150, h: 50 });
  });

  it('keeps the opposite corner fixed for rotated elements at any scale', () => {
    for (const s of [1e-9, 1, 1e9]) {
      for (const rotation of [0.3, -2.2, Math.PI / 2]) {
        const r = { ...createShape('rect', { x: 7 * s, y: -3 * s, w: 100 * s, h: 40 * s }, style()), rotation };
        const frame = selectionFrame([r]);
        if (!frame) throw new Error('frame');
        for (const h of ['nw', 'ne', 'se', 'sw'] as const) {
          const anchorBefore = elementCorners(r)[opposite[h]];
          const pointer = toWorld(r, P(130 * s, 77 * s));
          const out = resizeElements([r], frame, h, pointer, noOpts).elements[0];
          finiteEl(out);
          expect(out.rotation).toBe(rotation);
          // Compare against the same world point: the corner whose local position maps onto the anchor.
          const near = elementCorners(out).reduce((best, c) =>
            Math.hypot(c.x - anchorBefore.x, c.y - anchorBefore.y) < Math.hypot(best.x - anchorBefore.x, best.y - anchorBefore.y) ? c : best,
          );
          expectPt(near, anchorBefore, 100 * s);
        }
      }
    }
  });

  it('dragged corner ends at the pointer (no keepAspect) for a rotated rect', () => {
    const r = { ...createShape('rect', { x: 0, y: 0, w: 100, h: 40 }, style()), rotation: 0.8 };
    const frame = selectionFrame([r]);
    if (!frame) throw new Error('frame');
    const pointer = P(150, 120);
    const out = resizeElements([r], frame, 'se', pointer, noOpts).elements[0];
    expectPt(elementCorners(out)[2], pointer, 100);
    expectPt(elementCorners(out)[0], elementCorners(r)[0], 100);
  });

  it('keepAspect: corners scale uniformly by the dominant axis; edges scale about the centre', () => {
    const r = createShape('rect', { x: 0, y: 0, w: 100, h: 50 }, style());
    const frame = selectionFrame([r]);
    if (!frame) throw new Error('frame');
    const ka = { keepAspect: true, fromCenter: false };
    const a = resizeElements([r], frame, 'se', P(300, 60), ka).elements[0];
    expect(a).toMatchObject({ x: 0, y: 0, w: 300, h: 150 });
    const b = resizeElements([r], frame, 'e', P(200, 0), ka).elements[0];
    expect(b).toMatchObject({ x: 0, w: 200, h: 100, y: -25 });
  });

  it('fromCenter keeps the centre fixed', () => {
    const r = { ...createShape('ellipse', { x: 0, y: 0, w: 100, h: 50 }, style()), rotation: 1 };
    const frame = selectionFrame([r]);
    if (!frame) throw new Error('frame');
    const out = resizeElements([r], frame, 'ne', toWorld(r, P(150, -20)), { keepAspect: false, fromCenter: true }).elements[0];
    expectPt(elementCenter(out), elementCenter(r), 100);
    expect(out.w).toBeCloseTo(200, 9);
    expect(out.h).toBeCloseTo(90, 9);
  });

  it('dragging past the anchor flips paths (points mirrored)', () => {
    const p = createPath([P(0, 0), P(100, 0), P(100, 50)], style(), false);
    const frame = selectionFrame([p]);
    if (!frame) throw new Error('frame');
    const out = resizeElements([p], frame, 'e', P(-100, 0), noOpts).elements[0];
    expect(out).toMatchObject({ x: -100, y: 0, w: 100, h: 50 });
    if (out.type !== 'path') throw new Error('type');
    expect(worldPoints(out)).toEqual([P(0, 0), P(-100, 0), P(-100, 50)]);
  });

  it('scales line points with its bounding box', () => {
    const l = moveLinePoint(createLine(P(0, 0), P(100, 100), style()), 'mid', P(80, 20), 0.1);
    const frame = selectionFrame([l]);
    if (!frame) throw new Error('frame');
    const out = resizeElements([l], frame, 'se', P(200, 50), noOpts).elements[0];
    if (out.type !== 'line') throw new Error('type');
    expect(out.rotation).toBe(0);
    const ends = lineEnds(out);
    expectPt(ends.start, P(0, 0), 100);
    expectPt(ends.end, P(200, 50), 100);
    expectPt(ends.mid ?? P(NaN, NaN), P(160, 10), 100);
  });

  it('zero-extent paths and dots never produce NaN', () => {
    const horiz = createLine(P(0, 5), P(100, 5), style());
    const dot = createPath([P(3, 3)], style(), false);
    for (const el of [horiz, dot]) {
      const frame = selectionFrame([el]);
      if (!frame) throw new Error('frame');
      for (const h of handles) {
        for (const opts of [noOpts, { keepAspect: true, fromCenter: false }, { keepAspect: true, fromCenter: true }]) {
          const r = resizeElements([el], frame, h, P(50, 50), opts);
          finiteEl(r.elements[0]);
          for (const v of [r.frame.cx, r.frame.cy, r.frame.w, r.frame.h]) expect(Number.isFinite(v)).toBe(true);
        }
      }
    }
    // Horizontal line still scales along x.
    const frame = selectionFrame([horiz]);
    if (!frame) throw new Error('frame');
    const out = resizeElements([horiz], frame, 'e', P(200, 80), noOpts).elements[0];
    expect(out).toMatchObject({ x: 0, y: 5, w: 200, h: 0 });
  });

  it('text: uniform scale, fontSize scales, anchor corner stays', () => {
    const t = { ...createText(P(10, 10), 'abcd', style({ fontSize: REF_FONT_PX })), rotation: 0.5 };
    const frame = selectionFrame([t]);
    if (!frame) throw new Error('frame');
    const anchor = elementCorners(t)[0];
    const out = resizeElements([t], frame, 'se', toWorld(t, P(80, 1000)), noOpts).elements[0];
    if (out.type !== 'text') throw new Error('type');
    // Dominant axis is y: (1000 / 130).
    const m = 1000 / (REF_FONT_PX * LINE_HEIGHT);
    expect(out.style.fontSize).toBeCloseTo(REF_FONT_PX * m, 9);
    expect(out.w).toBeCloseTo(40 * m, 9);
    expectPt(elementCorners(out)[0], anchor, 1000);
    expect(out.rotation).toBe(0.5);
  });

  it('ignores non-resize handles and bad pointers', () => {
    const r = createShape('rect', { x: 0, y: 0, w: 10, h: 10 }, style());
    const frame = selectionFrame([r]);
    if (!frame) throw new Error('frame');
    expect(resizeElements([r], frame, 'rotate', P(5, 5), noOpts).elements[0]).toBe(r);
    expect(resizeElements([r], frame, 'se', P(NaN, 5), noOpts).elements[0]).toBe(r);
    expect(resizeElements([], frame, 'se', P(5, 5), noOpts).elements).toEqual([]);
  });
});

describe('resizeElements: multiple elements', () => {
  it('scales uniformly about the anchor, including stroke and font sizes', () => {
    const a = createShape('rect', { x: 0, y: 0, w: 10, h: 10 }, style({ strokeWidth: 1 }));
    const b = { ...createShape('rect', { x: 90, y: 40, w: 10, h: 10 }, style({ strokeWidth: 1 })), rotation: 0.4 };
    const t = createText(P(40, 20), 'ab', style({ fontSize: 10 }));
    const frame = selectionFrame([a, b, t]);
    if (!frame) throw new Error('frame');
    const anchor = P(frame.cx - frame.w / 2, frame.cy - frame.h / 2);
    const pointer = P(anchor.x + frame.w * 2, anchor.y + frame.h * 1.2);
    const { elements, frame: f2 } = resizeElements([a, b, t], frame, 'se', pointer, { keepAspect: false, fromCenter: false });
    expect(f2.w).toBeCloseTo(frame.w * 2, 9);
    expect(f2.h).toBeCloseTo(frame.h * 2, 9);
    expectPt(P(f2.cx - f2.w / 2, f2.cy - f2.h / 2), anchor, 100);
    const [a2, b2, t2] = elements;
    expect(a2.w).toBeCloseTo(20, 9);
    expect(a2.style.strokeWidth).toBeCloseTo(2, 12);
    expect(b2.rotation).toBe(0.4);
    const bc = elementCenter(b);
    const bc2 = elementCenter(b2);
    expect(bc2.x).toBeCloseTo(anchor.x + (bc.x - anchor.x) * 2, 9);
    expect(bc2.y).toBeCloseTo(anchor.y + (bc.y - anchor.y) * 2, 9);
    if (t2.type !== 'text') throw new Error('type');
    expect(t2.style.fontSize).toBeCloseTo(20, 9);
    // 'ab' = 20 REF units at fontSize 10 -> 2 world units, doubled.
    expect(t2.w).toBeCloseTo(4, 9);
  });

  it('flips a group (mirror) without NaN and keeps it inside the new frame', () => {
    const p = { ...createPath([P(0, 0), P(10, 0), P(10, 5)], style(), false), rotation: 0.3 };
    const l = createLine(P(20, 20), P(40, 30), style());
    const frame = selectionFrame([p, l]);
    if (!frame) throw new Error('frame');
    const left = frame.cx - frame.w / 2;
    // Drag the east handle to the far left: horizontal flip about the west edge.
    const out = resizeElements([p, l], frame, 'e', P(left - frame.w, frame.cy), { keepAspect: false, fromCenter: false });
    for (const el of out.elements) finiteEl(el);
    // Path world points are the mirror image about x = left.
    const before = worldPoints(p);
    const after = worldPoints(out.elements[0] as typeof p);
    before.forEach((q, i) => {
      expect(after[i].x).toBeCloseTo(2 * left - q.x, 9);
      expect(after[i].y).toBeCloseTo(frame.cy + (q.y - frame.cy), 9);
    });
    const le = lineEnds(out.elements[1] as typeof l);
    expect(le.start.x).toBeCloseTo(2 * left - 20, 9);
  });

  it('a one-axis group flip reflects rotations; a double flip keeps them', () => {
    const a = { ...createShape('rect', { x: 0, y: 0, w: 10, h: 4 }, style()), rotation: 0.3 };
    const b = createShape('rect', { x: 30, y: 30, w: 10, h: 10 }, style());
    const frame = selectionFrame([a, b]);
    if (!frame) throw new Error('frame');
    const left = frame.cx - frame.w / 2;
    const top = frame.cy - frame.h / 2;
    const one = resizeElements([a, b], frame, 'e', P(left - frame.w, frame.cy), { keepAspect: false, fromCenter: false });
    expect(one.elements[0].rotation).toBeCloseTo(-0.3, 12);
    // Mirrored corners: every corner of the result is the reflection of some original corner.
    for (const c of elementCorners(one.elements[0])) {
      const match = elementCorners(a).some((o) => Math.hypot(2 * left - o.x - c.x, o.y - c.y) < 1e-9);
      expect(match).toBe(true);
    }
    const both = resizeElements([a, b], frame, 'se', P(left - frame.w, top - frame.h), { keepAspect: true, fromCenter: false });
    expect(both.elements[0].rotation).toBe(0.3);
    const c2 = elementCenter(both.elements[0]);
    const c0 = elementCenter(a);
    expect(c2.x).toBeCloseTo(2 * left - c0.x, 9);
    expect(c2.y).toBeCloseTo(2 * top - c0.y, 9);
  });

  it('works at extreme scales', () => {
    for (const s of [1e-9, 1e9]) {
      const a = createShape('rect', { x: 0, y: 0, w: 10 * s, h: 10 * s }, style({ strokeWidth: s }));
      const b = createShape('rect', { x: 20 * s, y: 20 * s, w: 10 * s, h: 10 * s }, style({ strokeWidth: s }));
      const frame = selectionFrame([a, b]);
      if (!frame) throw new Error('frame');
      const out = resizeElements([a, b], frame, 'nw', P(-30 * s, -30 * s), { keepAspect: true, fromCenter: false });
      expect(rel(out.elements[1].x + out.elements[1].w, 30 * s, 30 * s)).toBeLessThan(1e-9);
      expect(rel(out.elements[0].w, 20 * s, 20 * s)).toBeLessThan(1e-9);
      expect(rel(out.elements[0].style.strokeWidth, 2 * s, s)).toBeLessThan(1e-9);
    }
  });
});

describe('ellipses are hit-tested exactly (not as a polygon)', () => {
  // The case from the review: a large ellipse whose 64-gon chords strayed 2.4 world units
  // from the drawn outline while the reach at z = 10 is only 0.6 + 1.
  const big = (fill = 'transparent', rotation = 0): ShapeElement => ({
    ...createShape('ellipse', { x: 0, y: 0, w: 4000, h: 2000 }, style({ fill })),
    rotation,
  });
  const t = Math.PI / 64;
  const onOutline = P(2000 + 2000 * Math.cos(t), 1000 + 1000 * Math.sin(t));
  // Midpoint of the 64-gon chord between parameters 0 and pi/32: inside the outline by ~2.4.
  const chordMid = P(2000 + 2000 * ((1 + Math.cos(2 * t)) / 2), 1000 + 1000 * (Math.sin(2 * t) / 2));
  const tol = 6 / 10;

  it('hits the true outline and misses the old chord', () => {
    expect(hitTest(big(), onOutline, tol)).toBe(true);
    expect(hitTest(big(), chordMid, tol)).toBe(false);
    expect(hitTest(big(), P(2000, 1000), tol)).toBe(false);
    // Just outside the reach (tolerance + half stroke) along the normal at (4000, 1000).
    expect(hitTest(big(), P(4000 + tol + 1 + 0.05, 1000), tol)).toBe(false);
    expect(hitTest(big(), P(4000 + tol + 1 - 0.05, 1000), tol)).toBe(true);
  });
  it('filled: the whole inside counts, exactly up to the outline', () => {
    expect(hitTest(big('#ff0000'), P(2000, 1000), 0)).toBe(true);
    expect(hitTest(big('#ff0000'), chordMid, 0)).toBe(true);
  });
  it('works when rotated and at extreme scales', () => {
    const r = big('transparent', Math.PI / 2);
    // Rotated 90 deg about (2000, 1000): the right end (4000, 1000) moves to (2000, 3000).
    expect(hitTest(r, P(2000, 3000), tol)).toBe(true);
    expect(hitTest(r, P(4000, 1000), tol)).toBe(false);
    for (const k of [1e-9, 1e9]) {
      const e = createShape('ellipse', { x: 0, y: 0, w: 4000 * k, h: 2000 * k }, style({ strokeWidth: 2 * k }));
      expect(hitTest(e, P(onOutline.x * k, onOutline.y * k), tol * k)).toBe(true);
      expect(hitTest(e, P(chordMid.x * k, chordMid.y * k), tol * k)).toBe(false);
    }
  });
  it('eraser sweep: crossing, inside and outside segments', () => {
    const e = big();
    // Crosses the outline.
    expect(segmentHitsElement(e, P(3990, 1000), P(4010, 1000), tol)).toBe(true);
    // Entirely inside an unfilled ellipse, passing through the old chord gap.
    expect(segmentHitsElement(e, chordMid, P(chordMid.x - 50, chordMid.y), tol)).toBe(false);
    expect(segmentHitsElement(big('#00ff00'), chordMid, P(chordMid.x - 50, chordMid.y), tol)).toBe(true);
    // Outside, passing within reach of the outline at its closest point.
    expect(segmentHitsElement(e, P(4001.2, 900), P(4001.2, 1100), tol)).toBe(true);
    expect(segmentHitsElement(e, P(4002, 900), P(4002, 1100), tol)).toBe(false);
    // Both ends outside, the segment cuts through.
    expect(segmentHitsElement(e, P(-10, 1000), P(4010, 1000), tol)).toBe(true);
  });
  it('marquee: touching the outline, enclosing, and inside', () => {
    const e = big();
    expect(elementIntersectsRect(e, { x: 3990, y: 990, w: 20, h: 20 })).toBe(true);
    expect(elementIntersectsRect(e, { x: -10, y: -10, w: 4020, h: 2020 })).toBe(true);
    // Fully inside an unfilled ellipse: does not touch it; a filled one does.
    expect(elementIntersectsRect(e, { x: 1900, y: 900, w: 200, h: 200 })).toBe(false);
    expect(elementIntersectsRect(big('#00ff00'), { x: 1900, y: 900, w: 200, h: 200 })).toBe(true);
    // Inside the old chord gap, outside the true outline's reach: not touching.
    expect(elementIntersectsRect(e, { x: chordMid.x - 1, y: chordMid.y - 0.5, w: 0.5, h: 0.5 })).toBe(false);
    // Outside near the corner of the box.
    expect(elementIntersectsRect(e, { x: 3900, y: 1900, w: 50, h: 50 })).toBe(false);
  });
  it('elementContainsPoint is exact for ellipses, ignores fill', () => {
    expect(elementContainsPoint(big(), chordMid)).toBe(true);
    expect(elementContainsPoint(big(), P(3999, 1950))).toBe(false);
    expect(elementContainsPoint(createShape('rect', { x: 0, y: 0, w: 10, h: 10 }, style()), P(5, 5))).toBe(true);
    expect(elementContainsPoint(createPath([P(0, 0), P(10, 10)], style(), false), P(5, 5))).toBe(false);
  });
  it('degenerate ellipses still hit as a segment', () => {
    const flat = createShape('ellipse', { x: 0, y: 0, w: 100, h: 0 }, style());
    expect(hitTest(flat, P(50, 0.5), 1)).toBe(true);
    expect(hitTest(flat, P(50, 5), 1)).toBe(false);
  });
});

describe('locked elements', () => {
  const a = createShape('rect', { x: 0, y: 0, w: 10, h: 10 }, style({ fill: '#ff0000' }));
  const b: ShapeElement = { ...createShape('rect', { x: 0, y: 0, w: 10, h: 10 }, style({ fill: '#ff0000' })), locked: true };

  it('hitTestAll skips them unless includeLocked', () => {
    expect(hitTestAll([a, b], P(5, 5), 1)).toBe(a);
    expect(hitTestAll([b], P(5, 5), 1)).toBeNull();
    expect(hitTestAll([a, b], P(5, 5), 1, { includeLocked: true })).toBe(b);
    expect(hitTestAll([a, b], P(5, 5), 1, { includeLocked: false })).toBe(a);
  });
  it('cloneElement never produces a locked copy', () => {
    const c = cloneElement(b, 1, 1);
    expect('locked' in c).toBe(false);
    expect(c.x).toBe(1);
    expect(b.locked).toBe(true);
  });
});

describe('isErasable', () => {
  it('only drawn, unlocked content', () => {
    const img = createImage('a', { x: 0, y: 0, w: 10, h: 10 }, style());
    const file = createFile({ id: 'f', name: 'n', mime: 'x/y', size: 1 }, P(0, 0), 1, style());
    const path = createPath([P(0, 0), P(10, 0)], style(), false);
    expect(isErasable(img)).toBe(false);
    expect(isErasable(file)).toBe(false);
    // Erasing an annotation on a graph must not take the graph with it.
    expect(isErasable(createGraph({ x: 0, y: 0, w: 10, h: 10 }, defaultGraphContent(), style()))).toBe(false);
    expect(isErasable(path)).toBe(true);
    expect(isErasable({ ...path, locked: true })).toBe(false);
    expect(isErasable(createShape('note', { x: 0, y: 0, w: 10, h: 10 }, style()))).toBe(true);
  });
});

describe('strokes of varying width (PathElement.widths)', () => {
  const widths = [0.5, 3, 1];
  const pen = (over: Partial<Style> = {}, w: readonly number[] = widths, highlighter = false) => ({
    ...createPath([P(0, 0), P(100, 0), P(100, 100)], style({ strokeWidth: 4, ...over }), highlighter),
    widths: w,
  });

  it('createPath makes a stroke of even width', () => {
    expect('widths' in createPath([P(0, 0), P(1, 1)], style(), false)).toBe(false);
  });

  it('the box stays that of the points; the ink bounds reach half the widest width, never less than half the stroke width', () => {
    const p = pen();
    expect(elementAABB(p)).toEqual({ x: 0, y: 0, w: 100, h: 100 });
    expect(renderBounds(p)).toEqual({ x: -6, y: -6, w: 112, h: 112 });
    expect(renderBounds(pen({}, [0.1, 0.2, 0.1]))).toEqual({ x: -2, y: -2, w: 104, h: 104 });
    // Not shown: an even stroke.
    for (const el of [pen({ dash: 'dashed' }), pen({}, widths, true), pen({}, [1, 3])]) {
      expect(renderBounds(el)).toEqual({ x: -2, y: -2, w: 104, h: 104 });
    }
  });

  it('is hit within tolerance + half the widest width', () => {
    expect(hitTest(pen(), P(50, 6.9), 1)).toBe(true);
    expect(hitTest(pen(), P(50, 7.1), 1)).toBe(false);
    expect(hitTest(pen({}, [0.5, 0.25, 0.5]), P(50, 1.9), 1)).toBe(true);
    expect(hitTest(pen({}, [0.5, 0.25, 0.5]), P(50, 2.1), 1)).toBe(false);
    expect(hitTest(pen({ dash: 'dotted' }), P(50, 3.1), 1)).toBe(false);
    expect(segmentHitsElement(pen(), P(20, 6.9), P(80, 6.9), 1)).toBe(true);
    expect(segmentHitsElement(pen(), P(20, 7.1), P(80, 7.1), 1)).toBe(false);
    expect(segmentHitsElement(createPath([P(0, 0), P(100, 0)], style({ strokeWidth: 4 }), false), P(20, 3.1), P(80, 3.1), 1)).toBe(false);
  });

  it('moving, copying, turning and resizing keep them', () => {
    const p = pen();
    const kept = (el: WBElement) => expect(el.type === 'path' && el.widths).toEqual(widths);
    kept(translateElement(p, 5, 5));
    kept(cloneElement(p, 5, 5));
    kept(rotateElements([p], P(0, 0), 1)[0]);
    const frame = selectionFrame([p]);
    if (!frame) throw new Error('frame');
    const one = resizeElements([p], frame, 'se', P(200, 300), { keepAspect: false, fromCenter: false }).elements[0];
    expect(one).toMatchObject({ w: 200, h: 300, style: { strokeWidth: 4 }, widths });
    const other = createShape('rect', { x: 0, y: 0, w: 100, h: 100 }, style());
    const both = selectionFrame([p, other]);
    if (!both) throw new Error('frame');
    const many = resizeElements([p, other], both, 'se', P(200, 200), { keepAspect: true, fromCenter: false }).elements[0];
    expect(many).toMatchObject({ w: 200, h: 200, style: { strokeWidth: 8 }, widths });
  });
});
