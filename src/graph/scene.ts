/**
 * What a graph element shows, computed from its curves, sliders and window:
 * polylines for 2D, height grids for 3D, the legend. Cached per content, so
 * moving an element or panning the board never samples again. Pure; no DOM.
 */
import { lineToTex } from './tex';
import type { Color, GraphCurve, GraphElement, GraphParam, GraphPoint, GraphWindow, Point } from '../core/types';
import { compileExpr, stripAssignment } from '../solve/expr';
import { resolveWindow, resolveXRange, sampleCurve, type PlotScope, type PlotWindow } from '../solve/plot';
import type { SolveCurve } from '../solve/types';
import { curveToLine, formatNumber, syncParams } from './model';

export interface Series {
  readonly color: Color;
  readonly dashed: boolean;
  /** Graph coordinates, clipped to the window. */
  readonly lines: readonly (readonly Point[])[];
  /** A parametric curve that does not move with t: one point. */
  readonly dot: Point | null;
}

export interface LegendEntry {
  readonly color: Color;
  readonly dashed: boolean;
  readonly text: string;
  /** The line as LaTeX for the typeset legend; null for a label or what does not read. */
  readonly tex: string | null;
}

export interface Box3D extends PlotWindow {
  readonly zMin: number;
  readonly zMax: number;
}

export interface Surface {
  readonly color: Color;
  /** (n + 1)^2 heights, row by row along y; NaN / Infinity where undefined. */
  readonly z: Float64Array;
}

interface SceneBase {
  readonly series: readonly Series[];
  readonly points: readonly GraphPoint[];
  readonly legend: readonly LegendEntry[];
  /** "a = 1, b = 2", or ''. */
  readonly paramText: string;
}

export interface Scene2D extends SceneBase {
  readonly mode: '2d';
  readonly win: PlotWindow;
}

export interface Scene3D extends SceneBase {
  readonly mode: '3d';
  readonly box: Box3D;
  /** Cells per side of the surface grids. */
  readonly n: number;
  readonly surfaces: readonly Surface[];
}

export type Scene = Scene2D | Scene3D;

export function is3D(curves: readonly GraphCurve[]): boolean {
  return curves.some((c) => c.kind === 'surface' && c.expr.trim() !== '');
}

export function scopeOf(params: readonly GraphParam[]): PlotScope {
  return Object.fromEntries(params.map((p) => [p.name, p.value]));
}

/** The plot.ts form of a 2D curve. */
function flatCurve(curve: GraphCurve): SolveCurve | null {
  return curve.kind === 'surface' ? null : (curve as unknown as SolveCurve);
}

function constantPoint(curve: GraphCurve, scope: PlotScope, win: PlotWindow): Point | null {
  if (curve.kind !== 'parametric') return null;
  try {
    const names = ['t', ...Object.keys(scope)];
    const x = compileExpr(stripAssignment(curve.expr, ['x', 'x(t)']), names);
    const y = compileExpr(stripAssignment(curve.expr2, ['y', 'y(t)']), names);
    if (x.variables.has('t') || y.variables.has('t')) return null;
    const p = { x: x.evaluate(scope), y: y.evaluate(scope) };
    return p.x >= win.xMin && p.x <= win.xMax && p.y >= win.yMin && p.y <= win.yMax ? p : null;
  } catch {
    return null;
  }
}

function seriesOf(curves: readonly GraphCurve[], scope: PlotScope, win: PlotWindow): Series[] {
  const out: Series[] = [];
  for (const curve of curves) {
    const flat = flatCurve(curve);
    if (!flat || curve.color === 'transparent') continue;
    out.push({ color: curve.color, dashed: curve.dashed, lines: sampleCurve(flat, win, scope), dot: constantPoint(curve, scope, win) });
  }
  return out;
}

/** z = f(x, y) on a grid, or null when the expression does not compile. */
function heights(curve: GraphCurve, scope: PlotScope, box: PlotWindow, n: number): Float64Array | null {
  try {
    const expr = compileExpr(stripAssignment(curve.expr, ['z', 'z(x,y)', 'f(x,y)']), ['x', 'y', ...Object.keys(scope)]);
    const vars: Record<string, number> = { ...scope, x: 0, y: 0 };
    const out = new Float64Array((n + 1) * (n + 1));
    for (let j = 0; j <= n; j++) {
      vars.y = box.yMin + ((box.yMax - box.yMin) * j) / n;
      for (let i = 0; i <= n; i++) {
        vars.x = box.xMin + ((box.xMax - box.xMin) * i) / n;
        out[j * (n + 1) + i] = expr.evaluate(vars);
      }
    }
    return out;
  } catch {
    return null;
  }
}

/** A z range for the surfaces: all of it, or the middle 96% when spikes would flatten the rest. */
function fitZ(surfaces: readonly Surface[]): [number, number] {
  const values: number[] = [];
  for (const s of surfaces) for (const v of s.z) if (Math.abs(v) <= 1e12) values.push(v);
  if (values.length === 0) return [-1, 1];
  const sorted = Float64Array.from(values).sort();
  const last = sorted.length - 1;
  let lo = sorted[Math.floor(0.02 * last)];
  let hi = sorted[Math.ceil(0.98 * last)];
  if (sorted[last] - sorted[0] <= 20 * (hi - lo)) {
    lo = sorted[0];
    hi = sorted[last];
  }
  // Flat (or flat as far as doubles can tell): give it some room.
  if (!(hi - lo > 1e-9 * Math.max(Math.abs(lo), Math.abs(hi)))) {
    const pad = lo === 0 ? 1 : Math.abs(lo) * 0.5;
    return [lo - pad, hi + pad];
  }
  const pad = (hi - lo) * 0.05;
  return [lo - pad, hi + pad];
}

const sane = (min: number, max: number): boolean => {
  const span = max - min;
  return Number.isFinite(span) && span >= 1e-9 && span <= 1e12 && span >= 1e-9 * Math.max(Math.abs(min), Math.abs(max));
};

function build(curves: readonly GraphCurve[], stored: readonly GraphParam[], window: GraphWindow, points: readonly GraphPoint[]): Scene {
  const params = syncParams(curves, stored);
  const scope = scopeOf(params);
  const legend = curves
    .filter((c) => c.color !== 'transparent')
    .map((c) => ({ color: c.color, dashed: c.dashed, text: c.label || curveToLine(c), tex: c.label ? null : lineToTex(curveToLine(c)) }))
    .filter((e) => e.text !== '');
  const paramText = params.map((p) => `${p.name} = ${formatNumber(p.value)}`).join(',  ');
  const base = { points, legend, paramText };

  if (!is3D(curves)) {
    const win = resolveWindow(
      {
        title: '',
        xLabel: '',
        yLabel: '',
        xMin: window.xMin,
        xMax: window.xMax,
        yMin: window.yMin,
        yMax: window.yMax,
        curves: curves.map(flatCurve).filter((c): c is SolveCurve => c !== null),
        points: points as never,
      },
      scope,
    );
    return { mode: '2d', win, series: seriesOf(curves, scope, win), ...base };
  }

  const x = resolveXRange(window);
  const y = resolveXRange({ xMin: window.yMin, xMax: window.yMax });
  const flat: PlotWindow = { xMin: x.xMin, xMax: x.xMax, yMin: y.xMin, yMax: y.xMax };
  const wanted = curves.filter((c) => c.kind === 'surface' && c.color !== 'transparent');
  const n = wanted.length > 2 ? 28 : 44;
  const surfaces: Surface[] = [];
  for (const curve of wanted) {
    const z = heights(curve, scope, flat, n);
    if (z) surfaces.push({ color: curve.color, z });
  }
  const [zMin, zMax] = sane(window.zMin, window.zMax) ? [window.zMin, window.zMax] : fitZ(surfaces);
  return { mode: '3d', box: { ...flat, zMin, zMax }, n, surfaces, series: seriesOf(curves, scope, flat), ...base };
}

interface Entry {
  readonly params: readonly GraphParam[];
  readonly window: GraphWindow;
  readonly points: readonly GraphPoint[];
  readonly scene: Scene;
}

/** Keyed by the curves array, which moving / resizing an element keeps. */
const cache = new WeakMap<readonly GraphCurve[], Entry[]>();
/** Copies of a graph share their curves but may differ in the rest. */
const PER_CURVES = 4;

export function graphScene(el: GraphElement): Scene {
  let entries = cache.get(el.curves);
  if (!entries) cache.set(el.curves, (entries = []));
  const hit = entries.find((e) => e.params === el.params && e.window === el.window && e.points === el.points);
  if (hit) return hit.scene;
  const scene = build(el.curves, el.params, el.window, el.points);
  entries.unshift({ params: el.params, window: el.window, points: el.points, scene });
  if (entries.length > PER_CURVES) entries.pop();
  return scene;
}

export interface Hit {
  /** Where to mark it, design units. */
  readonly px: number;
  readonly py: number;
  /** Graph coordinates. */
  readonly values: readonly number[];
  readonly color: Color;
}

/** The point of a curve (or marked point) nearest to (x, y) design units, within `reach`. */
export function nearest2D(scene: Scene2D, px: (x: number) => number, py: (y: number) => number, x: number, y: number, reach: number): Hit | null {
  let best: Hit | null = null;
  let distance = reach;
  const consider = (gx: number, gy: number, color: Color, bias = 0): void => {
    const hx = px(gx);
    const hy = py(gy);
    const d = Math.hypot(hx - x, hy - y) - bias;
    if (d <= distance) {
      distance = d;
      best = { px: hx, py: hy, values: [gx, gy], color };
    }
  };
  for (const s of scene.series) {
    for (const line of s.lines) {
      for (let i = 0; i + 1 < line.length; i++) {
        const a = line[i];
        const b = line[i + 1];
        const ax = px(a.x);
        const ay = py(a.y);
        const dx = px(b.x) - ax;
        const dy = py(b.y) - ay;
        const length = dx * dx + dy * dy;
        const t = length > 0 ? Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / length)) : 0;
        consider(a.x + (b.x - a.x) * t, a.y + (b.y - a.y) * t, s.color);
      }
    }
    if (s.dot) consider(s.dot.x, s.dot.y, s.color, reach / 2);
  }
  // Marked points win over the curve they sit on.
  for (const p of scene.points) consider(p.x, p.y, p.color, reach / 2);
  return best;
}
