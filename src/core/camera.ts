/**
 * Camera math. Pure. Owner: core-geometry agent.
 * screen = (world - camera.xy) * camera.z
 */
import type { Camera, Point, Rect, Viewport } from './types';

const TODO = (): never => {
  throw new Error('not implemented');
};

/** Clamp to [MIN_ZOOM, MAX_ZOOM]; non-finite / non-positive input returns 1. */
export function clampZoom(z: number): number {
  return TODO();
}
export function worldToScreen(camera: Camera, p: Point): Point {
  return TODO();
}
export function screenToWorld(camera: Camera, p: Point): Point {
  return TODO();
}
export function worldRectToScreen(camera: Camera, r: Rect): Rect {
  return TODO();
}
/** World rect currently visible in the viewport. */
export function visibleWorldRect(camera: Camera, viewport: Viewport): Rect {
  return TODO();
}
/** Pan by a screen-space delta (dx > 0 moves the content right). */
export function panBy(camera: Camera, dxScreen: number, dyScreen: number): Camera {
  return TODO();
}
/** Set zoom to `zoom` (clamped) keeping the world point under `screenAnchor` fixed on screen. */
export function zoomAt(camera: Camera, screenAnchor: Point, zoom: number): Camera {
  return TODO();
}
/**
 * Camera that centres `rect` in the viewport with `paddingPx` screen px of
 * margin on every side. Zoom is clamped to [MIN_ZOOM, min(MAX_ZOOM, maxZoom)].
 * Degenerate rects (w = h = 0) keep `fallbackZoom` (default 1) and are centred.
 */
export function fitRect(
  rect: Rect,
  viewport: Viewport,
  paddingPx: number,
  opts?: { maxZoom?: number; fallbackZoom?: number },
): Camera {
  return TODO();
}
/**
 * Next "nice" zoom step when pressing +/- : multiplies/divides by ~1.25 and
 * snaps to exactly 1 when crossing or landing close to 100%.
 */
export function stepZoom(z: number, direction: 1 | -1): number {
  return TODO();
}
/**
 * Human label for a zoom level: '100%', '25%', '1,250%'; beyond 6 digits (or
 * below 1%) use a compact form such as '3.2M%', '0.004%', '1.5e-7%'.
 */
export function formatZoom(z: number): string {
  return TODO();
}
