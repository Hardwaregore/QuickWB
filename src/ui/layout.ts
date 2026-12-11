/**
 * Pure screen-layout helpers for floating chrome (no DOM access, unit-tested).
 * Owner: ui-chrome agent. All values are screen px; nothing here depends on
 * the camera zoom except cameraFittingRect, which works at any camera.z.
 */
import { fitRect } from '../core/camera';
import type { Camera, Rect, Viewport } from '../core/types';

/** True when two screen rects overlap (touching edges do not count). */
export function rectsOverlap(a: Rect, b: Rect): boolean {
  return a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
}

/**
 * The largest of the four viewport strips left free by `obstacle` (above,
 * below, left of, right of it), each kept `margin` px away from the obstacle.
 * With no obstacle inside the viewport, the whole viewport.
 */
export function largestFreeRect(viewport: Viewport, obstacle: Rect | null, margin = 0): Rect {
  const full: Rect = { x: 0, y: 0, w: viewport.w, h: viewport.h };
  if (!obstacle || !rectsOverlap(full, obstacle)) return full;
  const top = obstacle.y - margin;
  const bottom = obstacle.y + obstacle.h + margin;
  const left = obstacle.x - margin;
  const right = obstacle.x + obstacle.w + margin;
  const strips: Rect[] = [
    { x: 0, y: 0, w: viewport.w, h: top },
    { x: 0, y: bottom, w: viewport.w, h: viewport.h - bottom },
    { x: 0, y: 0, w: left, h: viewport.h },
    { x: right, y: 0, w: viewport.w - right, h: viewport.h },
  ];
  let best = strips[0];
  for (const s of strips) if (Math.max(0, s.w) * Math.max(0, s.h) > Math.max(0, best.w) * Math.max(0, best.h)) best = s;
  return { x: best.x, y: best.y, w: Math.max(0, best.w), h: Math.max(0, best.h) };
}

/**
 * Camera that shows the world rect `rect` centred inside the screen area
 * `area` (a part of the viewport) with `paddingPx` of room around it.
 */
export function cameraFittingRect(rect: Rect, area: Rect, paddingPx: number): Camera {
  const cam = fitRect(rect, { w: Math.max(1, area.w), h: Math.max(1, area.h) }, paddingPx);
  return { x: cam.x - area.x / cam.z, y: cam.y - area.y / cam.z, z: cam.z };
}
