/**
 * Pure 2D math. No DOM, no state. Owner: core-geometry agent.
 * Remember: no absolute epsilons in world units (see types.ts).
 */
import type { Point, Rect } from './types';

const TODO = (): never => {
  throw new Error('not implemented');
};

export function rectFromPoints(a: Point, b: Point): Rect {
  return TODO();
}
/** Smallest rect containing all points; null for an empty list. */
export function boundsOfPoints(points: readonly Point[]): Rect | null {
  return TODO();
}
/** Bounds of a flat [x0,y0,x1,y1,...] list; null when empty. */
export function boundsOfFlat(points: readonly number[]): Rect | null {
  return TODO();
}
export function unionRects(a: Rect, b: Rect): Rect {
  return TODO();
}
/** Grow (or shrink, if negative) a rect on all sides. Never returns negative w/h. */
export function expandRect(r: Rect, amount: number): Rect {
  return TODO();
}
/** True when the rects overlap or touch. */
export function rectsIntersect(a: Rect, b: Rect): boolean {
  return TODO();
}
/** True when `inner` lies entirely within `outer`. */
export function rectContainsRect(outer: Rect, inner: Rect): boolean {
  return TODO();
}
export function rectContainsPoint(r: Rect, p: Point): boolean {
  return TODO();
}
export function rectCenter(r: Rect): Point {
  return TODO();
}
/** Rotate `p` around `pivot` by `angle` radians (clockwise in y-down screen space). */
export function rotatePoint(p: Point, pivot: Point, angle: number): Point {
  return TODO();
}
export function distance(a: Point, b: Point): number {
  return TODO();
}
export function distanceToSegment(p: Point, a: Point, b: Point): number {
  return TODO();
}
export function segmentsIntersect(a1: Point, a2: Point, b1: Point, b2: Point): boolean {
  return TODO();
}
/** True when segment a-b intersects or lies inside the rect. */
export function segmentIntersectsRect(a: Point, b: Point, r: Rect): boolean {
  return TODO();
}
/** Even-odd point-in-polygon test. */
export function pointInPolygon(p: Point, polygon: readonly Point[]): boolean {
  return TODO();
}
/** Ramer-Douglas-Peucker simplification. `tolerance` is in the same units as the points. */
export function simplifyPoints(points: readonly Point[], tolerance: number): Point[] {
  return TODO();
}
/** Normalize an angle to (-PI, PI]. */
export function normalizeAngle(a: number): number {
  return TODO();
}
/** Snap an angle to the nearest multiple of `step` radians. */
export function snapAngle(a: number, step: number): number {
  return TODO();
}
/** Point on the quadratic curve start -> end that passes through `mid` at t=0.5, at parameter t. */
export function curveThroughPoint(start: Point, mid: Point, end: Point, t: number): Point {
  return TODO();
}
/** Bezier control point for the curve above: 2*mid - (start+end)/2. */
export function curveControlPoint(start: Point, mid: Point, end: Point): Point {
  return TODO();
}
export function flatToPoints(flat: readonly number[]): Point[] {
  return TODO();
}
export function pointsToFlat(points: readonly Point[]): number[] {
  return TODO();
}
