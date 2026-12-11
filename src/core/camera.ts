/**
 * Camera math. Pure. Owner: core-geometry agent.
 * screen = (world - camera.xy) * camera.z
 */
import { MAX_ZOOM, MIN_ZOOM } from './constants';
import type { Camera, Point, Rect, Viewport } from './types';

/** Clamp to [MIN_ZOOM, MAX_ZOOM]; non-finite / non-positive input returns 1. */
export function clampZoom(z: number): number {
  if (!Number.isFinite(z) || z <= 0) return 1;
  return Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, z));
}

export function worldToScreen(camera: Camera, p: Point): Point {
  return { x: (p.x - camera.x) * camera.z, y: (p.y - camera.y) * camera.z };
}

export function screenToWorld(camera: Camera, p: Point): Point {
  return { x: p.x / camera.z + camera.x, y: p.y / camera.z + camera.y };
}

export function worldRectToScreen(camera: Camera, r: Rect): Rect {
  return { x: (r.x - camera.x) * camera.z, y: (r.y - camera.y) * camera.z, w: r.w * camera.z, h: r.h * camera.z };
}

/** World rect currently visible in the viewport. */
export function visibleWorldRect(camera: Camera, viewport: Viewport): Rect {
  return { x: camera.x, y: camera.y, w: viewport.w / camera.z, h: viewport.h / camera.z };
}

/** Pan by a screen-space delta (dx > 0 moves the content right). */
export function panBy(camera: Camera, dxScreen: number, dyScreen: number): Camera {
  const dx = Number.isFinite(dxScreen) ? dxScreen : 0;
  const dy = Number.isFinite(dyScreen) ? dyScreen : 0;
  return { x: camera.x - dx / camera.z, y: camera.y - dy / camera.z, z: camera.z };
}

/** Set zoom to `zoom` (clamped) keeping the world point under `screenAnchor` fixed on screen. */
export function zoomAt(camera: Camera, screenAnchor: Point, zoom: number): Camera {
  const z = clampZoom(zoom);
  if (!Number.isFinite(screenAnchor.x) || !Number.isFinite(screenAnchor.y)) return { ...camera, z };
  const world = screenToWorld(camera, screenAnchor);
  return { x: world.x - screenAnchor.x / z, y: world.y - screenAnchor.y / z, z };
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
  const pad = Number.isFinite(paddingPx) ? Math.max(0, paddingPx) : 0;
  // Never let padding eat the whole viewport.
  const availW = Math.max(1, viewport.w - 2 * pad);
  const availH = Math.max(1, viewport.h - 2 * pad);
  const w = Number.isFinite(rect.w) ? Math.max(0, rect.w) : 0;
  const h = Number.isFinite(rect.h) ? Math.max(0, rect.h) : 0;
  let z: number;
  if (w > 0 && h > 0) z = Math.min(availW / w, availH / h);
  else if (w > 0) z = availW / w;
  else if (h > 0) z = availH / h;
  else z = clampZoom(opts?.fallbackZoom ?? 1);
  const maxZ = Math.min(MAX_ZOOM, opts?.maxZoom !== undefined && opts.maxZoom > 0 ? opts.maxZoom : MAX_ZOOM);
  z = Math.min(maxZ, Math.max(MIN_ZOOM, clampZoom(z)));
  const cx = rect.x + w / 2;
  const cy = rect.y + h / 2;
  return { x: cx - viewport.w / (2 * z), y: cy - viewport.h / (2 * z), z };
}

const ZOOM_STEP = 1.25;
const LOG_STEP = Math.log(ZOOM_STEP);

/**
 * Next "nice" zoom step when pressing +/- : multiplies/divides by ~1.25 and
 * snaps to exactly 1 when crossing or landing close to 100%.
 */
export function stepZoom(z: number, direction: 1 | -1): number {
  const cur = clampZoom(z);
  // Zoom levels form the grid 1.25^k, which contains exactly 1 (k = 0): stepping is
  // then monotonic, reversible, and lands on 100% when crossing it. Off-grid zooms
  // go to the next grid level in the requested direction.
  const k = Math.log(cur) / LOG_STEP;
  const nearest = Math.round(k);
  const onGrid = Math.abs(k - nearest) < 1e-6;
  const next = direction > 0 ? (onGrid ? nearest + 1 : Math.ceil(k)) : onGrid ? nearest - 1 : Math.floor(k);
  if (next === 0) return 1;
  return clampZoom(Math.pow(ZOOM_STEP, next));
}

function trimExp(s: string): string {
  // "1.0e-7" -> "1e-7", "1.5e+15" -> "1.5e15"
  return s.replace(/\.0+e/, 'e').replace('e+', 'e');
}

/**
 * Human label for a zoom level: '100%', '25%', '1,250%'; beyond 6 digits (or
 * below 1%) use a compact form such as '3.2M%', '0.004%', '1.5e-7%'.
 */
export function formatZoom(z: number): string {
  if (!Number.isFinite(z) || z <= 0) return '100%';
  const pct = z * 100;
  if (pct >= 1 && Math.round(pct) < 1e6) {
    return `${Math.round(pct).toLocaleString('en-US')}%`;
  }
  if (pct >= 1e6) {
    const units: Array<[number, string]> = [
      [1e6, 'M'],
      [1e9, 'B'],
      [1e12, 'T'],
    ];
    for (const [v, suffix] of units) {
      const n = Number((pct / v).toPrecision(2));
      if (n < 1000) return `${n.toString()}${suffix}%`;
    }
    return `${trimExp(pct.toExponential(1))}%`;
  }
  if (pct >= 1e-3) return `${Number(pct.toPrecision(2)).toString()}%`;
  return `${trimExp(pct.toExponential(1))}%`;
}
