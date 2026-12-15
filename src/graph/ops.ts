/**
 * Changes to what a graph element shows (pan, zoom, rotate, reset, slider
 * values) as patches of the element, and finding the point under the pointer.
 * Pure; no DOM.
 */
import type { Color, GraphElement, GraphParam, GraphWindow } from '../core/types';
import { graphScene, type Hit, nearest2D, type Scene, type Scene3D } from './scene';
import { BOX_Z, designSize, layout2D, panWindow, projector, rotateView, squareWindow, withWindow, zoomWindow } from './view';

export type GraphPatch = Partial<Pick<GraphElement, 'window' | 'yaw' | 'pitch' | 'params' | 'curves' | 'title'>>;

export interface DesignPoint {
  readonly x: number;
  readonly y: number;
}

const WINDOW_KEYS = ['xMin', 'xMax', 'yMin', 'yMax', 'zMin', 'zMax'] as const;

function sameWindow(a: GraphWindow, b: GraphWindow): boolean {
  return WINDOW_KEYS.every((k) => a[k] === b[k]);
}

const layoutOf = (el: GraphElement, scene: Scene & { mode: '2d' }) => layout2D(designSize(el), el.title !== '', scene.win);

/** The window with whatever was fitted to the curves written down (so it holds still). */
export function frozenWindow(el: GraphElement): GraphWindow {
  const scene = graphScene(el);
  const next: GraphWindow =
    scene.mode === '2d'
      ? withWindow(el.window, scene.win)
      : { ...withWindow(el.window, scene.box), zMin: scene.box.zMin, zMax: scene.box.zMax };
  return sameWindow(next, el.window) ? el.window : next;
}

/** Zoom by `factor` (> 1 shows more), keeping the graph point under `at` (2D). */
export function zoomGraph(el: GraphElement, factor: number, at?: DesignPoint): GraphPatch {
  const scene = graphScene(el);
  if (scene.mode === '2d') {
    const { plot } = layoutOf(el, scene);
    const unit = (v: number): number => Math.min(1, Math.max(0, v));
    const ax = at ? unit((at.x - plot.x) / plot.w) : 0.5;
    const ay = at ? unit(1 - (at.y - plot.y) / plot.h) : 0.5;
    return { window: withWindow(el.window, zoomWindow(scene.win, factor, ax, ay)) };
  }
  const window = withWindow(el.window, zoomWindow(scene.box, factor));
  // A z range fitted to the surface stays fitted.
  if (!(el.window.zMin < el.window.zMax)) return { window };
  const z = zoomWindow({ xMin: el.window.zMin, xMax: el.window.zMax, yMin: 0, yMax: 1 }, factor);
  return { window: { ...window, zMin: z.xMin, zMax: z.xMax } };
}

/** Drag the view by (dx, dy) design units (2D). */
export function panGraph(el: GraphElement, dx: number, dy: number): GraphPatch {
  const scene = graphScene(el);
  if (scene.mode !== '2d') return {};
  const { plot } = layoutOf(el, scene);
  return { window: withWindow(el.window, panWindow(scene.win, dx / plot.w, dy / plot.h)) };
}

/** Turn a 3D graph as if dragged by (dx, dy) screen px. */
export function rotateGraph(el: GraphElement, dx: number, dy: number): GraphPatch {
  return rotateView(el.yaw, el.pitch, dx, dy);
}

/** Equal unit lengths on both axes (2D). */
export function squareGraph(el: GraphElement): GraphPatch {
  const scene = graphScene(el);
  if (scene.mode !== '2d') return {};
  return { window: withWindow(el.window, squareWindow(scene.win, layoutOf(el, scene).plot)) };
}

export function setParams(el: GraphElement, params: readonly GraphParam[]): GraphPatch {
  // The axes hold still while a value changes.
  return { params, window: frozenWindow(el) };
}

function nearest3D(el: GraphElement, scene: Scene3D, at: DesignPoint, reach: number): Hit | null {
  const project = projector(designSize(el), el.title !== '', el.yaw, el.pitch);
  const { box, n } = scene;
  let best: Hit | null = null;
  let distance = reach;
  let depth = -Infinity;
  const consider = (i: number, j: number, z: number, color: Color): void => {
    const level = ((2 * (z - box.zMin)) / (box.zMax - box.zMin) - 1) * BOX_Z;
    if (!(Math.abs(level) <= BOX_Z)) return;
    const p = project((2 * i) / n - 1, (2 * j) / n - 1, level);
    const d = Math.hypot(p.x - at.x, p.y - at.y);
    // Of the vertices about as close, the one in front.
    if (d > distance + reach / 4 || (d > distance - reach / 4 && p.d <= depth)) return;
    distance = Math.min(distance, d);
    depth = p.d;
    const x = box.xMin + ((box.xMax - box.xMin) * i) / n;
    const y = box.yMin + ((box.yMax - box.yMin) * j) / n;
    best = { px: p.x, py: p.y, values: [x, y, z], color };
  };
  for (const surface of scene.surfaces) {
    for (let j = 0; j <= n; j++) {
      for (let i = 0; i <= n; i++) consider(i, j, surface.z[j * (n + 1) + i], surface.color);
    }
  }
  return best;
}

/** The curve or surface point under `at`, within `reach` design units. */
export function pointAt(el: GraphElement, at: DesignPoint, reach: number): Hit | null {
  const scene = graphScene(el);
  if (scene.mode === '3d') return nearest3D(el, scene, at, reach);
  const layout = layoutOf(el, scene);
  return nearest2D(scene, layout.px, layout.py, at.x, at.y, reach);
}

/** "(1.25, −3)": as many decimals as the current view can tell apart. */
export function formatPoint(el: GraphElement, values: readonly number[]): string {
  const scene = graphScene(el);
  const range = scene.mode === '2d' ? scene.win : scene.box;
  const spans = [range.xMax - range.xMin, range.yMax - range.yMin, scene.mode === '3d' ? scene.box.zMax - scene.box.zMin : 1];
  const parts = values.map((v, i) => {
    const decimals = Math.min(12, Math.max(0, 2 - Math.floor(Math.log10(spans[i] / 10))));
    const text = Math.abs(v) >= 1e9 ? v.toExponential(3) : String(Number(v.toFixed(Number.isFinite(decimals) ? decimals : 3)));
    return text.replace(/-/g, '−');
  });
  return `(${parts.join(', ')})`;
}
