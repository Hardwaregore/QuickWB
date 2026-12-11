import { describe, expect, it } from 'vitest';
import {
  boundsOfFlat,
  boundsOfPoints,
  curveControlPoint,
  curveThroughPoint,
  distance,
  distanceToEllipse,
  distanceToSegment,
  ellipseLevel,
  expandRect,
  flatToPoints,
  normalizeAngle,
  pointInPolygon,
  pointsToFlat,
  rectCenter,
  rectContainsPoint,
  rectContainsRect,
  rectFromPoints,
  rectsIntersect,
  rotatePoint,
  segmentEllipseDistance,
  segmentIntersectsRect,
  segmentsIntersect,
  simplifyPoints,
  snapAngle,
  unionRects,
} from '../src/core/geometry';

const P = (x: number, y: number) => ({ x, y });

describe('rects', () => {
  it('rectFromPoints normalises', () => {
    expect(rectFromPoints(P(5, 1), P(1, 7))).toEqual({ x: 1, y: 1, w: 4, h: 6 });
  });
  it('bounds', () => {
    expect(boundsOfPoints([])).toBeNull();
    expect(boundsOfFlat([])).toBeNull();
    expect(boundsOfPoints([P(1, 2), P(-3, 5), P(0, 0)])).toEqual({ x: -3, y: 0, w: 4, h: 5 });
    expect(boundsOfFlat([1, 2, -3, 5, 0, 0])).toEqual({ x: -3, y: 0, w: 4, h: 5 });
    expect(boundsOfFlat([4, 4])).toEqual({ x: 4, y: 4, w: 0, h: 0 });
  });
  it('union / expand / intersect / contain', () => {
    expect(unionRects({ x: 0, y: 0, w: 1, h: 1 }, { x: 2, y: -1, w: 1, h: 1 })).toEqual({ x: 0, y: -1, w: 3, h: 2 });
    expect(expandRect({ x: 0, y: 0, w: 2, h: 2 }, 1)).toEqual({ x: -1, y: -1, w: 4, h: 4 });
    const shrunk = expandRect({ x: 0, y: 0, w: 2, h: 4 }, -1.5);
    expect(shrunk.w).toBe(0);
    expect(shrunk.h).toBe(1);
    expect(shrunk.x).toBe(1);
    expect(rectsIntersect({ x: 0, y: 0, w: 1, h: 1 }, { x: 1, y: 1, w: 1, h: 1 })).toBe(true);
    expect(rectsIntersect({ x: 0, y: 0, w: 1, h: 1 }, { x: 1.01, y: 0, w: 1, h: 1 })).toBe(false);
    expect(rectContainsRect({ x: 0, y: 0, w: 10, h: 10 }, { x: 1, y: 1, w: 2, h: 2 })).toBe(true);
    expect(rectContainsRect({ x: 0, y: 0, w: 10, h: 10 }, { x: 9, y: 1, w: 2, h: 2 })).toBe(false);
    expect(rectContainsPoint({ x: 0, y: 0, w: 1, h: 1 }, P(1, 1))).toBe(true);
    expect(rectCenter({ x: 2, y: 2, w: 2, h: 4 })).toEqual(P(3, 4));
  });
  it('works at extreme scales', () => {
    const tiny = { x: 1e-9, y: 1e-9, w: 1e-12, h: 1e-12 };
    expect(rectsIntersect(tiny, { x: 1e-9 + 5e-13, y: 1e-9, w: 1e-12, h: 1e-12 })).toBe(true);
    expect(rectsIntersect(tiny, { x: 1e-9 + 2e-12, y: 1e-9, w: 1e-12, h: 1e-12 })).toBe(false);
    const huge = { x: 1e15, y: 1e15, w: 1e12, h: 1e12 };
    expect(rectContainsPoint(huge, P(1e15 + 5e11, 1e15 + 5e11))).toBe(true);
  });
});

describe('rotation and distances', () => {
  it('rotatePoint is clockwise on screen (y-down)', () => {
    const r = rotatePoint(P(1, 0), P(0, 0), Math.PI / 2);
    expect(r.x).toBeCloseTo(0, 12);
    expect(r.y).toBeCloseTo(1, 12);
    const a = 0.3;
    const q = rotatePoint(P(1, 0), P(0, 0), a);
    expect(q.x).toBeCloseTo(Math.cos(a), 12);
    expect(q.y).toBeCloseTo(Math.sin(a), 12);
    const back = rotatePoint(rotatePoint(P(3, 4), P(1, 1), 1.1), P(1, 1), -1.1);
    expect(back.x).toBeCloseTo(3, 12);
    expect(back.y).toBeCloseTo(4, 12);
  });
  it('distance helpers', () => {
    expect(distance(P(0, 0), P(3, 4))).toBe(5);
    expect(distanceToSegment(P(5, 5), P(0, 0), P(10, 0))).toBe(5);
    expect(distanceToSegment(P(-3, 4), P(0, 0), P(10, 0))).toBe(5);
    expect(distanceToSegment(P(3, 4), P(0, 0), P(0, 0))).toBe(5);
    // Tiny segment far from the origin: still exact (relative).
    expect(distanceToSegment(P(1e-12, 1e-12), P(0, 0), P(2e-12, 0)) / 1e-12).toBeCloseTo(1, 9);
    expect(distanceToSegment(P(1e12, 1e12), P(0, 0), P(2e12, 0)) / 1e12).toBeCloseTo(1, 9);
  });
});

describe('intersections', () => {
  it('segmentsIntersect', () => {
    expect(segmentsIntersect(P(0, 0), P(2, 2), P(0, 2), P(2, 0))).toBe(true);
    expect(segmentsIntersect(P(0, 0), P(1, 1), P(2, 2), P(3, 3))).toBe(false);
    expect(segmentsIntersect(P(0, 0), P(2, 2), P(1, 1), P(3, 3))).toBe(true);
    expect(segmentsIntersect(P(0, 0), P(2, 0), P(1, 0), P(1, 5))).toBe(true);
    expect(segmentsIntersect(P(0, 0), P(2e-10, 2e-10), P(0, 2e-10), P(2e-10, 0))).toBe(true);
  });
  it('segmentIntersectsRect', () => {
    const r = { x: 0, y: 0, w: 10, h: 10 };
    expect(segmentIntersectsRect(P(2, 2), P(3, 3), r)).toBe(true); // inside
    expect(segmentIntersectsRect(P(-5, 5), P(15, 5), r)).toBe(true); // crossing
    expect(segmentIntersectsRect(P(-5, -5), P(-1, 20), r)).toBe(false);
    expect(segmentIntersectsRect(P(-5, 5), P(5, -5), r)).toBe(true); // touches corner
  });
  it('pointInPolygon (even-odd)', () => {
    const sq = [P(0, 0), P(10, 0), P(10, 10), P(0, 10)];
    expect(pointInPolygon(P(5, 5), sq)).toBe(true);
    expect(pointInPolygon(P(15, 5), sq)).toBe(false);
    expect(pointInPolygon(P(5, 5), [])).toBe(false);
    const tinyTri = [P(0, 0), P(1e-9, 0), P(0, 1e-9)];
    expect(pointInPolygon(P(2e-10, 2e-10), tinyTri)).toBe(true);
  });
});

describe('misc', () => {
  it('simplifyPoints keeps corners and drops collinear points', () => {
    const pts = [P(0, 0), P(1, 0.01), P(2, 0), P(3, 0), P(3, 3)];
    expect(simplifyPoints(pts, 0.1)).toEqual([P(0, 0), P(3, 0), P(3, 3)]);
    expect(simplifyPoints(pts, 0)).toHaveLength(5);
    expect(simplifyPoints([P(0, 0)], 1)).toEqual([P(0, 0)]);
    // Scale invariance: same shape scaled by 1e-9 with tolerance scaled too.
    const s = 1e-9;
    expect(simplifyPoints(pts.map((p) => P(p.x * s, p.y * s)), 0.1 * s)).toHaveLength(3);
  });
  it('angles', () => {
    expect(normalizeAngle(3 * Math.PI)).toBeCloseTo(Math.PI, 12);
    expect(normalizeAngle(-Math.PI)).toBeCloseTo(Math.PI, 12);
    expect(normalizeAngle(-Math.PI / 2)).toBeCloseTo(-Math.PI / 2, 12);
    expect(normalizeAngle(NaN)).toBe(0);
    expect(snapAngle(0.4, Math.PI / 12)).toBeCloseTo(Math.PI / 12 * 2, 12);
    expect(snapAngle(0.4, 0)).toBe(0.4);
  });
  it('curve passes through mid at t = 0.5', () => {
    const s = P(0, 0);
    const m = P(5, 5);
    const e = P(10, 0);
    expect(curveThroughPoint(s, m, e, 0.5)).toEqual(m);
    expect(curveThroughPoint(s, m, e, 0)).toEqual(s);
    expect(curveThroughPoint(s, m, e, 1)).toEqual(e);
    expect(curveControlPoint(s, m, e)).toEqual(P(5, 10));
  });
  it('flat conversions', () => {
    expect(flatToPoints([1, 2, 3, 4, 5])).toEqual([P(1, 2), P(3, 4)]);
    expect(pointsToFlat([P(1, 2), P(3, 4)])).toEqual([1, 2, 3, 4]);
  });
});

describe('ellipse distances', () => {
  it('distanceToEllipse is exact on axes, at extreme scales, inside and outside', () => {
    expect(distanceToEllipse(P(5, 0), 3, 2)).toBeCloseTo(2);
    expect(distanceToEllipse(P(0, 0), 3, 2)).toBeCloseTo(2);
    expect(distanceToEllipse(P(0, -1), 3, 2)).toBeCloseTo(1);
    expect(distanceToEllipse(P(0, 7), 2, 3)).toBeCloseTo(4);
    // Circle: |r - |p||.
    expect(distanceToEllipse(P(3, 4), 1, 1)).toBeCloseTo(4);
    expect(distanceToEllipse(P(0.3, 0.4), 1, 1)).toBeCloseTo(0.5);
    for (const k of [1e-12, 1e12]) {
      expect(distanceToEllipse(P(3 * k, 4 * k), k, k) / k).toBeCloseTo(4);
    }
    // A point on the outline.
    const a = 0.7;
    expect(distanceToEllipse(P(1000 * Math.cos(a), 10 * Math.sin(a)), 1000, 10)).toBeLessThan(1e-9);
    expect(ellipseLevel(P(3, 0), 3, 2)).toBe(1);
  });
  it('segmentEllipseDistance', () => {
    // Crossing.
    expect(segmentEllipseDistance(P(0, 0), P(5, 0), 3, 2, false)).toBe(0);
    // Inside: distance to the outline from the closer end; filled = 0.
    expect(segmentEllipseDistance(P(-1, 0), P(1, 0), 3, 2, false)).toBeCloseTo(Math.hypot(0.8, 1.6));
    expect(segmentEllipseDistance(P(-1, 0), P(1, 0), 3, 2, true)).toBe(0);
    // Outside, the closest point is in the middle of the segment.
    expect(segmentEllipseDistance(P(-5, 3), P(5, 3), 3, 2, false)).toBeCloseTo(1);
    // Both ends outside, passing through.
    expect(segmentEllipseDistance(P(-5, 0), P(5, 0), 3, 2, false)).toBe(0);
  });
});
