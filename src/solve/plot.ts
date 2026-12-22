/**
 * Turns the curves of a SolveGraph into polylines in GRAPH coordinates
 * (y up), ready for layout.ts to map onto the board. Pure; no DOM.
 * Owner: solve-math agent.
 *
 * Everything here is robust against bad model output: an expression that does
 * not compile yields no polylines (never throws), non-finite windows are
 * replaced by defaults, and work is bounded (see the sample counts).
 *
 * Leniency about the curve KIND (the model sometimes mislabels):
 *  - a 'function' may be written in t instead of x ("v(t) = 3t + 2");
 *  - a 'function' / 'function_of_y' whose expression is really an equation in
 *    x and y ("x^2 + y^2 = 25", "x = 3") is drawn as an implicit curve;
 *  - an 'implicit' equation that is solved for one variable ("y = 1/x",
 *    "x = y^2") is sampled as that function, which handles poles and jumps
 *    exactly instead of at grid resolution.
 */
import type { Point } from '../core/types';
import { compileExpr, splitEquation, stripAssignment } from './expr';
import type { SolveCurve, SolveGraph } from './types';

/** A view window in graph units with xMin < xMax and yMin < yMax, all finite. */
export interface PlotWindow {
  readonly xMin: number;
  readonly xMax: number;
  readonly yMin: number;
  readonly yMax: number;
}

export const DEFAULT_WINDOW: PlotWindow = { xMin: -10, xMax: 10, yMin: -10, yMax: 10 };

const TWO_PI = Math.PI * 2;

// --------------------------------------------------------------------- ticks

/**
 * "Nice" tick positions (multiples of 1, 2 or 5 x 10^k) covering [min, max],
 * about `target` of them (never more than 2 * target + 2), ascending, each
 * inside [min, max] (with a relative epsilon), free of float noise
 * (0.30000000000000004 -> 0.3). [] when the range is not finite or empty
 * (or so narrow for its magnitude that doubles cannot tell the ticks apart).
 */
export function niceTicks(min: number, max: number, target = 6): number[] {
  if (!Number.isFinite(min) || !Number.isFinite(max) || !(max > min)) return [];
  const want = Number.isFinite(target) ? Math.min(Math.max(Math.round(target), 1), 50) : 6;
  const raw = (max - min) / want;
  if (!Number.isFinite(raw) || !(raw > 1e-300)) return [];
  const magnitude = Math.max(Math.abs(min), Math.abs(max));

  // Candidates 1, 2, 5, 10 x 10^k around the ideal step: the one whose tick count comes closest
  // to the target wins (the coarser one on a tie). Steps and ticks are built from decimal strings
  // (integer x 10^exponent), which is what keeps them free of float noise.
  const base = Math.floor(Math.log10(raw));
  let best: { mantissa: number; exponent: number; first: number; last: number } | null = null;
  let bestMiss = Infinity;
  for (const [mantissa, shift] of [[1, 0], [2, 0], [5, 0], [1, 1]] as const) {
    const exponent = base + shift;
    const step = Number(`${mantissa}e${exponent}`);
    // Too fine for doubles to tell neighbouring ticks apart.
    if (!(step > 0) || magnitude / step > 1e14) continue;
    const first = Math.ceil(min / step - 1e-9);
    const last = Math.floor(max / step + 1e-9);
    if (last < first) continue;
    const miss = Math.abs(last - first + 1 - want);
    if (miss <= bestMiss) {
      best = { mantissa, exponent, first, last };
      bestMiss = miss;
    }
  }
  if (!best) return [];

  const ticks: number[] = [];
  for (let i = best.first; i <= best.last && ticks.length < 2 * want + 2; i++) {
    ticks.push(i === 0 ? 0 : Number(`${i * best.mantissa}e${best.exponent}`));
  }
  return ticks;
}

/** Decimals needed to write multiples of `step` exactly (0.5 -> 1, 0.25 -> 2, 20 -> 0), at most 12. */
function stepDecimals(step: number): number {
  for (let d = 0; d < 12; d++) {
    const scaled = step * 10 ** d;
    if (scaled >= 0.999999 && Math.abs(scaled - Math.round(scaled)) < 1e-6 * scaled) return d;
  }
  return 12;
}

/** "1.50" -> "1.5", "2.0" -> "2"; integers are left alone. */
function trimZeros(text: string): string {
  return text.includes('.') ? text.replace(/\.?0+$/, '') : text;
}

/**
 * Tick label: as few decimals as the tick `step` needs (rounded to the step's
 * precision, trailing zeros dropped: 0.5, 1, 1.5), a real minus sign ("−"),
 * scientific notation as "1.5e6" for magnitudes >= 1e6 or < 1e-4, and "0" for
 * anything that rounds to zero at that step. A step that is not a positive
 * finite number falls back to 6 significant digits.
 */
export function formatTick(value: number, step: number): string {
  if (Number.isNaN(value)) return '';
  if (!Number.isFinite(value)) return value > 0 ? '∞' : '−∞';
  const abs = Math.abs(value);
  const hasStep = Number.isFinite(step) && step > 0;
  if (abs === 0 || (hasStep && abs < step / 2)) return '0';
  const sign = value < 0 ? '−' : '';

  if (abs >= 1e6 || abs < 1e-4) {
    const magnitude = Math.floor(Math.log10(abs));
    const digits = hasStep ? Math.min(Math.max(magnitude - Math.floor(Math.log10(step) + 1e-9), 0), 12) : 5;
    const [mantissa, exponent] = abs.toExponential(digits).split('e');
    return `${sign}${trimZeros(mantissa)}e${exponent.replace('+', '').replace('-', '−')}`;
  }

  if (hasStep) {
    const text = trimZeros(abs.toFixed(stepDecimals(step)));
    return text === '0' ? '0' : sign + text;
  }
  return sign + String(Number(abs.toPrecision(6)));
}

// -------------------------------------------------------------------- window

/** Finite, ascending, and neither absurdly wide nor too narrow for doubles to resolve. */
function saneRange(min: number, max: number): boolean {
  if (!Number.isFinite(min) || !Number.isFinite(max) || !(min < max)) return false;
  const span = max - min;
  return span <= 1e12 && span >= 1e-9 && span >= 1e-9 * Math.max(Math.abs(min), Math.abs(max));
}

/**
 * The x-range of a graph: DEFAULT_WINDOW's when xMin / xMax are not finite or
 * not ascending or span more than 1e12 or less than 1e-9 (relative guard too).
 */
export function resolveXRange(graph: Pick<SolveGraph, 'xMin' | 'xMax'>): { xMin: number; xMax: number } {
  return saneRange(graph.xMin, graph.xMax)
    ? { xMin: graph.xMin, xMax: graph.xMax }
    : { xMin: DEFAULT_WINDOW.xMin, xMax: DEFAULT_WINDOW.xMax };
}

// ----------------------------------------------------------- curve compiling

type Fn1 = (u: number) => number;

/** Fixed values of named constants in the expressions (the sliders of a graph element). */
export type PlotScope = Readonly<Record<string, number>>;

const NO_SCOPE: PlotScope = {};

/** A curve whose expressions compiled, as plain number -> number closures. */
type Prepared =
  /** y = f(x); `constant` when f does not depend on x. */
  | { readonly kind: 'function'; readonly f: Fn1; readonly constant: boolean }
  /** x = f(y). */
  | { readonly kind: 'function_of_y'; readonly f: Fn1; readonly constant: boolean }
  /** (fx(t), fy(t)) for t in [t0, t1]. */
  | { readonly kind: 'param'; readonly fx: Fn1; readonly fy: Fn1; readonly t0: number; readonly t1: number }
  /** F(x, y) = 0. */
  | { readonly kind: 'implicit'; readonly F: (x: number, y: number) => number };

const LETTERS = 'abcdefghijklmnopqrstuvwxyz'.split('');
/** Left-hand sides that may precede a function of x ("y =", "f(x) =") or, as a fallback, of t ("v(t) ="). */
const FUNCTION_TARGETS: Readonly<Record<string, readonly string[]>> = {
  x: ['y', ...LETTERS.map((l) => `${l}(x)`)],
  t: ['y', ...LETTERS.map((l) => `${l}(t)`)],
  y: ['x', ...LETTERS.map((l) => `${l}(y)`)],
};

/** Compile "…(name)" as a closure of that one variable; null when it does not compile. */
function compileFn(source: string, name: string, targets: readonly string[], scope: PlotScope): { f: Fn1; constant: boolean } | null {
  try {
    const compiled = compileExpr(stripAssignment(source, targets), [name, ...Object.keys(scope)]);
    const vars: Record<string, number> = { ...scope, [name]: 0 };
    return {
      f: (u) => {
        vars[name] = u;
        return compiled.evaluate(vars);
      },
      constant: !compiled.variables.has(name),
    };
  } catch {
    return null;
  }
}

function prepareImplicit(source: string, scope: PlotScope): Prepared | null {
  try {
    const eq = splitEquation(source);
    const names = ['x', 'y', ...Object.keys(scope)];
    const lhs = compileExpr(eq ? eq.lhs : source, names);
    const rhs = eq ? compileExpr(eq.rhs, names) : null;

    // Solved for one variable: sample it as a function, which is exact at poles and jumps.
    if (rhs) {
      for (const [solved, other] of [[lhs, rhs], [rhs, lhs]] as const) {
        const name = solved.source.toLowerCase();
        if ((name === 'y' || name === 'x') && !other.variables.has(name)) {
          const vars: Record<string, number> = { ...scope, x: 0, y: 0 };
          const free = name === 'y' ? 'x' : 'y';
          const f: Fn1 = (u) => {
            vars[free] = u;
            return other.evaluate(vars);
          };
          return { kind: name === 'y' ? 'function' : 'function_of_y', f, constant: !other.variables.has(free) };
        }
      }
    }

    const vars = { ...scope, x: 0, y: 0 };
    const F = rhs
      ? (x: number, y: number): number => {
        vars.x = x;
        vars.y = y;
        return lhs.evaluate(vars) - rhs.evaluate(vars);
      }
      : (x: number, y: number): number => {
        vars.x = x;
        vars.y = y;
        return lhs.evaluate(vars);
      };
    return { kind: 'implicit', F };
  } catch {
    return null;
  }
}

function prepareCurve(curve: SolveCurve, scope: PlotScope = NO_SCOPE): Prepared | null {
  const expr = typeof curve.expr === 'string' ? curve.expr : '';
  switch (curve.kind) {
    // A surface is not a curve in the plane: src/graph/ draws it.
    case 'surface':
      return null;
    case 'function': {
      const fn = compileFn(expr, 'x', FUNCTION_TARGETS.x, scope) ?? compileFn(expr, 't', FUNCTION_TARGETS.t, scope);
      if (fn) return { kind: 'function', ...fn };
      return splitEquation(expr) ? prepareImplicit(expr, scope) : null;
    }
    case 'function_of_y': {
      const fn = compileFn(expr, 'y', FUNCTION_TARGETS.y, scope);
      if (fn) return { kind: 'function_of_y', ...fn };
      return splitEquation(expr) ? prepareImplicit(expr, scope) : null;
    }
    case 'parametric':
    case 'polar': {
      const finite = Number.isFinite(curve.tMin) && Number.isFinite(curve.tMax) && curve.tMin !== curve.tMax;
      const t0 = finite ? Math.min(curve.tMin, curve.tMax) : 0;
      const t1 = finite ? Math.max(curve.tMin, curve.tMax) : TWO_PI;
      if (curve.kind === 'polar') {
        const r = compileFn(expr, 't', ['r', 'r(t)'], scope);
        if (!r) return null;
        return { kind: 'param', fx: (t) => r.f(t) * Math.cos(t), fy: (t) => r.f(t) * Math.sin(t), t0, t1 };
      }
      const fx = compileFn(expr, 't', ['x', 'x(t)'], scope);
      const fy = compileFn(typeof curve.expr2 === 'string' ? curve.expr2 : '', 't', ['y', 'y(t)'], scope);
      return fx && fy ? { kind: 'param', fx: fx.f, fy: fy.f, t0, t1 } : null;
    }
    case 'implicit':
      return prepareImplicit(expr, scope);
    default:
      return null;
  }
}

/** True when the curve's expression(s) compile for its kind (used to tell the user about skipped curves). */
export function curveIsValid(curve: SolveCurve, scope?: PlotScope): boolean {
  return prepareCurve(curve, scope) !== null;
}

// ------------------------------------------------------------------ clipping

/**
 * Clip a polyline to the window (Liang-Barsky per segment), splitting it where
 * it leaves the window. Points with a non-finite coordinate also split. Pieces
 * with fewer than 2 points are dropped (consecutive duplicates do not count,
 * and a segment that only touches the window in one point is not a piece).
 */
export function clipPolyline(points: readonly Point[], win: PlotWindow): Point[][] {
  const out: Point[][] = [];
  let piece: Point[] = [];
  const flush = (): void => {
    if (piece.length >= 2) out.push(piece);
    piece = [];
  };
  const add = (p: Point): void => {
    const last = piece[piece.length - 1];
    if (!last || last.x !== p.x || last.y !== p.y) piece.push(p);
  };
  const clamp = (v: number, lo: number, hi: number): number => (v < lo ? lo : v > hi ? hi : v);
  const inside = (p: Point): boolean => p.x >= win.xMin && p.x <= win.xMax && p.y >= win.yMin && p.y <= win.yMax;

  let prev: Point | null = null;
  for (const p of points) {
    if (!Number.isFinite(p.x) || !Number.isFinite(p.y)) {
      flush();
      prev = null;
      continue;
    }
    if (prev === null) {
      prev = p;
      if (inside(p)) add(p);
      continue;
    }
    const a: Point = prev;
    prev = p;
    const dx = p.x - a.x;
    const dy = p.y - a.y;
    let t0 = 0;
    let t1 = 1;
    let visible = Number.isFinite(dx) && Number.isFinite(dy);
    // Liang-Barsky: the segment a + t * d against the four half-planes.
    const edges = [-dx, a.x - win.xMin, dx, win.xMax - a.x, -dy, a.y - win.yMin, dy, win.yMax - a.y];
    for (let k = 0; k < 8 && visible; k += 2) {
      const pk = edges[k];
      const qk = edges[k + 1];
      if (pk === 0) {
        if (qk < 0) visible = false;
        continue;
      }
      const r = qk / pk;
      if (pk < 0) {
        if (r > t1) visible = false;
        else if (r > t0) t0 = r;
      } else if (r < t0) visible = false;
      else if (r < t1) t1 = r;
    }
    if (!visible || (t1 - t0 <= 1e-12 && (dx !== 0 || dy !== 0))) {
      flush();
      continue;
    }
    if (t0 > 0) {
      flush();
      add({ x: clamp(a.x + t0 * dx, win.xMin, win.xMax), y: clamp(a.y + t0 * dy, win.yMin, win.yMax) });
    } else {
      add(a);
    }
    if (t1 < 1) {
      add({ x: clamp(a.x + t1 * dx, win.xMin, win.xMax), y: clamp(a.y + t1 * dy, win.yMin, win.yMax) });
      flush();
    } else {
      add(p);
    }
  }
  flush();
  return out;
}

// ------------------------------------------------------- adaptive curve trace

/** Budget of curve evaluations for the sampling and refinement of one curve. */
const MAX_EVALS = 4000;
/** Extra evaluations that only discontinuity checks may use, so poles are still found when refinement used the budget. */
const CHECK_RESERVE = 800;
/** Refinement levels below the base grid. */
const MAX_DEPTH = 8;
/** Flatness tolerance in window units (1 = the window's width / height): about a third of a pixel. */
const FLAT_TOL = 0.001;
/** A step longer than this (window units) is always refined, whatever its midpoint says. */
const STEEP = 0.125;
/** At the finest level, steps longer than this are checked for a jump / pole before being drawn. */
const JUMP_TOL = 4 * FLAT_TOL;
const EDGE_ITERATIONS = 24;
const JUMP_ITERATIONS = 16;
/** A prime stride for visiting a refinement level out of order. */
const SCATTER = 7919;

/**
 * Trace (fx(t), fy(t)) for t in [t0, t1] into polylines (graph coordinates, not yet clipped).
 *
 * `base` uniform intervals are refined level by level (so a busy curve is
 * refined evenly until the budget runs out) wherever the midpoint is off the
 * chord or the step is long, but only where the curve can be visible. A step
 * that stays long at the finest level is bisected further: a continuous curve
 * shrinks with the interval, a jump (floor) keeps its size and a pole (tan)
 * grows, and in the last two cases the polyline is broken there. Where the
 * curve leaves its domain (sqrt at 0, ln at 0) the edge is located by bisection
 * so the curve reaches it.
 */
function traceCurve(fx: Fn1, fy: Fn1, t0: number, t1: number, base: number, win: PlotWindow): Point[][] {
  const w = win.xMax - win.xMin;
  const h = win.yMax - win.yMin;
  const ts: number[] = [];
  const xs: number[] = [];
  const ys: number[] = [];
  /** 1 = no line from this sample to the next one (in t order). */
  const breakAfter: number[] = [];
  let evals = 0;

  const sample = (t: number): number => {
    evals++;
    ts.push(t);
    xs.push(fx(t));
    ys.push(fy(t));
    breakAfter.push(0);
    return ts.length - 1;
  };
  const finite = (i: number): boolean => Number.isFinite(xs[i]) && Number.isFinite(ys[i]);
  /** Distance between two samples in window units. */
  const dist = (i: number, j: number): number => Math.hypot((xs[j] - xs[i]) / w, (ys[j] - ys[i]) / h);

  /** Left end of the bracket isJump() narrowed the discontinuity down to. */
  let jumpA = 0;
  /** Bisect [a, b] towards its longer half; true when the step does not shrink (a jump or a pole). */
  const isJump = (ia: number, ib: number): boolean => {
    const start = dist(ia, ib);
    let a = ia;
    let b = ib;
    let d = start;
    for (let k = 0; k < JUMP_ITERATIONS; k++) {
      const tm = (ts[a] + ts[b]) / 2;
      if (tm === ts[a] || tm === ts[b]) break;
      const m = sample(tm);
      if (!finite(m)) break; // a pole hit exactly: the non-finite sample splits the polyline by itself
      const da = dist(a, m);
      const db = dist(m, b);
      if (da >= db) {
        b = m;
        d = da;
      } else {
        a = m;
        d = db;
      }
      // A smooth curve halves the step every time; no need to go on once that is clear.
      if (k >= 3 && d < 0.2 * start) return false;
    }
    jumpA = a;
    return d > 0.5 * start;
  };

  // Queue of (sample a, sample b, depth), a before b in t.
  const queue: number[] = [];
  let last = sample(t0);
  for (let i = 1; i <= base; i++) {
    const next = sample(i === base ? t1 : t0 + ((t1 - t0) * i) / base);
    queue.push(last, next, 0);
    last = next;
  }

  const refine = (head: number): void => {
    const ia = queue[head];
    const ib = queue[head + 1];
    const depth = queue[head + 2];
    const fa = finite(ia);
    const fb = finite(ib);
    if (!fa && !fb) return;

    if (fa !== fb) {
      // Domain edge (or a pole hit exactly): walk the finite end towards it.
      if (evals + EDGE_ITERATIONS > MAX_EVALS) return;
      let good = fa ? ia : ib;
      let badT = fa ? ts[ib] : ts[ia];
      const start = good;
      for (let k = 0; k < EDGE_ITERATIONS; k++) {
        const tm = (ts[good] + badT) / 2;
        if (tm === ts[good] || tm === badT) break;
        const m = sample(tm);
        if (finite(m)) good = m;
        else badT = tm;
      }
      if (good !== start && depth < MAX_DEPTH) {
        if (fa) queue.push(start, good, depth + 1);
        else queue.push(good, start, depth + 1);
      }
      return;
    }

    const ua = (xs[ia] - win.xMin) / w;
    const ub = (xs[ib] - win.xMin) / w;
    const va = (ys[ia] - win.yMin) / h;
    const vb = (ys[ib] - win.yMin) / h;
    // Both ends beyond the same edge of the window: nothing of this step can be seen.
    if ((ua < 0 && ub < 0) || (ua > 1 && ub > 1) || (va < 0 && vb < 0) || (va > 1 && vb > 1)) return;
    const length = Math.hypot(ub - ua, vb - va);
    const tm = (ts[ia] + ts[ib]) / 2;

    if (depth >= MAX_DEPTH || evals >= MAX_EVALS || tm === ts[ia] || tm === ts[ib]) {
      if (length <= JUMP_TOL) return;
      if (evals + JUMP_ITERATIONS <= MAX_EVALS + CHECK_RESERVE) {
        if (isJump(ia, ib)) breakAfter[jumpA] = 1;
      } else if ((va < 0 && vb > 1) || (va > 1 && vb < 0) || (ua < 0 && ub > 1) || (ua > 1 && ub < 0)) {
        // Out of budget: at least never draw a line right across the window.
        breakAfter[ia] = 1;
      }
      return;
    }

    const im = sample(tm);
    if (finite(im)) {
      const um = (xs[im] - win.xMin) / w;
      const vm = (ys[im] - win.yMin) / h;
      const off = Math.hypot(um - (ua + ub) / 2, vm - (va + vb) / 2);
      if (off <= FLAT_TOL && length <= STEEP) return;
    }
    queue.push(ia, im, depth + 1, im, ib, depth + 1);
  };

  // One refinement level at a time, each in a scattered order: when the budget runs out in the
  // middle of a level, the detail it bought is spread over the whole curve instead of its start.
  for (let levelStart = 0; levelStart < queue.length;) {
    const levelEnd = queue.length;
    const count = (levelEnd - levelStart) / 3;
    const stride = count % SCATTER === 0 ? 1 : SCATTER;
    for (let k = 0; k < count; k++) refine(levelStart + 3 * ((k * stride) % count));
    levelStart = levelEnd;
  }

  const order = ts.map((_, i) => i).sort((i, j) => ts[i] - ts[j]);
  const pieces: Point[][] = [];
  let piece: Point[] = [];
  const flush = (): void => {
    if (piece.length >= 2) pieces.push(piece);
    piece = [];
  };
  for (const i of order) {
    if (!finite(i)) {
      flush();
      continue;
    }
    piece.push({ x: xs[i], y: ys[i] });
    if (breakAfter[i] === 1) flush();
  }
  flush();
  return pieces;
}

const identity: Fn1 = (u) => u;

function clipAll(pieces: readonly Point[][], win: PlotWindow): Point[][] {
  const out: Point[][] = [];
  for (const piece of pieces) out.push(...clipPolyline(piece, win));
  return out;
}

// ------------------------------------------------------------ implicit curves

/** Cells per axis of the marching-squares grid. */
const GRID = 160;
/** Iterations that pin a pole / jump down once a sign change turned out not to be a root. */
const PIN_ITERATIONS = 30;
/** How many of the poles / jumps found in one grid column (or row) are pinned down, and in total. */
const PINS_PER_LINE = 6;
const MAX_PINS = 600;
/** At most this many singular lines per axis get extra grid lines (more: the grid is left alone). */
const MAX_SINGULAR_LINES = 12;

/**
 * Grid coordinates along one axis: slightly more than [min, max] and
 * deliberately not aligned with it, so grid lines do not sit on round
 * coordinates (where equations tend to be exactly zero or undefined).
 */
function gridAxis(min: number, max: number, offset: number): Float64Array {
  const h = (max - min) / GRID;
  const axis = new Float64Array(GRID + 2);
  for (let i = 0; i < axis.length; i++) axis[i] = min + (i - offset) * h;
  return axis;
}

/**
 * Where sign changes that are no roots line up: the positions (along one axis)
 * of poles / jumps that run parallel to the other axis, like x = 0 for 1/x.
 * Positions shared by a few grid lines only (a slanted pole) do not count.
 */
function singularLines(positions: number[], h: number): number[] {
  positions.sort((a, b) => a - b);
  const lines: number[] = [];
  for (let start = 0; start < positions.length;) {
    let end = start + 1;
    while (end < positions.length && positions[end] - positions[end - 1] <= h / 32) end++;
    if (end - start >= 4) lines.push(positions[(start + end) >> 1]);
    start = end;
  }
  return lines.length <= MAX_SINGULAR_LINES ? lines : [];
}

/** The axis with extra grid lines closing in on each singular line from both sides. */
function refineAxis(axis: Float64Array, lines: readonly number[], h: number): Float64Array {
  if (lines.length === 0) return axis;
  const values = Array.from(axis);
  for (const line of lines) {
    // h / 4 to h / 256. Counted: in a window so small that h / 256 rounds to 0,
    // d >= h / 256 would stay true until the list fills the memory.
    let d = h / 4;
    for (let step = 0; step < 4; step++, d /= 4) values.push(line - d, line + d);
  }
  values.sort((a, b) => a - b);
  const first = axis[0];
  const last = axis[axis.length - 1];
  // Keep lines apart by more than rounding noise, and inside the original extent.
  const minGap = h / 4096;
  const out: number[] = [];
  for (const v of values) {
    if (v >= first && v <= last && (out.length === 0 || v - out[out.length - 1] > minGap)) out.push(v);
  }
  return Float64Array.from(out);
}

/**
 * Marching squares for F(x, y) = 0 on the rectilinear grid gx x gy, chained
 * into polylines (a closed curve repeats its first point at the end).
 *
 * Each sign change along a grid edge is refined by bisection, which both
 * places the crossing accurately and tells a root (the step in F across the
 * bracket shrinks) from a pole or jump (it does not): those are not crossings.
 * Their positions are reported through `singular` (x of the ones found along
 * horizontal edges, y along vertical edges).
 */
function marchSquares(
  F: (x: number, y: number) => number,
  gx: Float64Array,
  gy: Float64Array,
  singular: { readonly x: number[]; readonly y: number[] } | null,
): Point[][] {
  const cols = gx.length;
  const rows = gy.length;
  const nx = cols - 1;
  const ny = rows - 1;

  const values = new Float64Array(cols * rows);
  for (let j = 0; j < rows; j++) {
    const y = gy[j];
    for (let i = 0; i < cols; i++) values[j * cols + i] = F(gx[i], y);
  }

  // Edge ids: horizontal edge (i, j)-(i+1, j) is j * nx + i; vertical edge (i, j)-(i, j+1) follows.
  const horizontal = nx * rows;
  const edges = horizontal + cols * ny;
  const crossX = new Float64Array(edges).fill(NaN);
  const crossY = new Float64Array(edges).fill(NaN);

  const changes = (a: number, b: number): boolean => Number.isFinite(a) && Number.isFinite(b) && (a < 0) !== (b < 0);
  let crossings = 0;
  for (let j = 0; j < rows; j++) {
    for (let i = 0; i < cols; i++) {
      const v = values[j * cols + i];
      if (i < nx && changes(v, values[j * cols + i + 1])) crossings++;
      if (j < ny && changes(v, values[(j + 1) * cols + i])) crossings++;
    }
  }
  if (crossings === 0) return [];
  // Keep the total work bounded for very busy equations.
  const iterations = crossings <= 4000 ? 6 : crossings <= 12000 ? 3 : 2;
  // Per grid column (horizontal edges) and row (vertical edges): poles / jumps pinned so far, and the first position.
  const pinCount = new Uint8Array(singular ? nx + ny : 0);
  const pinFirst = new Float64Array(pinCount.length);
  let pinsLeft = MAX_PINS;

  const locate = (id: number, line: number, ax: number, ay: number, fa: number, bx: number, by: number, fb: number): void => {
    // The largest step in F met on the way: towards a root the bracket's step falls well below it,
    // towards a pole or across a jump it does not.
    let scale = Math.abs(fa) + Math.abs(fb);
    let lo = 0;
    let hi = 1;
    let flo = fa;
    let fhi = fb;
    let defined = true;
    for (let k = 0; k < iterations && defined; k++) {
      const tm = (lo + hi) / 2;
      const fm = F(ax + (bx - ax) * tm, ay + (by - ay) * tm);
      if (!Number.isFinite(fm)) {
        lo = tm;
        hi = tm;
        defined = false;
      } else if ((fm < 0) === (flo < 0)) {
        lo = tm;
        flo = fm;
        scale = Math.max(scale, Math.abs(fm));
      } else {
        hi = tm;
        fhi = fm;
        scale = Math.max(scale, Math.abs(fm));
      }
    }
    const left = Math.abs(flo);
    const right = Math.abs(fhi);
    if (defined && left + right < 0.5 * scale) {
      const t = left + right > 0 ? lo + ((hi - lo) * left) / (left + right) : lo;
      crossX[id] = ax + (bx - ax) * t;
      crossY[id] = ay + (by - ay) * t;
      return;
    }
    // A pole or a jump, not a root. Follow the sign change down to where exactly it is; a few
    // per column / row are enough to tell a line parallel to the axis from one that only passes through.
    if (!singular || pinCount[line] >= PINS_PER_LINE || pinsLeft <= 0) return;
    pinsLeft--;
    for (let k = iterations; k < PIN_ITERATIONS && defined; k++) {
      const tm = (lo + hi) / 2;
      const fm = F(ax + (bx - ax) * tm, ay + (by - ay) * tm);
      if (!Number.isFinite(fm)) {
        lo = tm;
        hi = tm;
        defined = false;
      } else if ((fm < 0) === (flo < 0)) {
        lo = tm;
        flo = fm;
      } else {
        hi = tm;
      }
    }
    const t = (lo + hi) / 2;
    const at = ay === by ? ax + (bx - ax) * t : ay + (by - ay) * t;
    if (pinCount[line] === 0) pinFirst[line] = at;
    // Not the same place as in the previous row / column: it is slanted, stop looking here.
    if (Math.abs(at - pinFirst[line]) > Math.abs(ay === by ? bx - ax : by - ay) / 32) {
      pinCount[line] = PINS_PER_LINE;
      return;
    }
    pinCount[line]++;
    (ay === by ? singular.x : singular.y).push(at);
  };
  for (let j = 0; j < rows; j++) {
    for (let i = 0; i < cols; i++) {
      const v = values[j * cols + i];
      if (i < nx) {
        const right = values[j * cols + i + 1];
        if (changes(v, right)) locate(j * nx + i, i, gx[i], gy[j], v, gx[i + 1], gy[j], right);
      }
      if (j < ny) {
        const up = values[(j + 1) * cols + i];
        if (changes(v, up)) locate(horizontal + j * cols + i, nx + j, gx[i], gy[j], v, gx[i], gy[j + 1], up);
      }
    }
  }

  // Segments join the crossings of a cell; every edge is shared by two cells, so each crossing has at most two neighbours.
  const linkA = new Int32Array(edges).fill(-1);
  const linkB = new Int32Array(edges).fill(-1);
  const usedEdges: number[] = [];
  const link = (a: number, b: number): void => {
    if (Number.isNaN(crossX[a]) || Number.isNaN(crossX[b])) return;
    for (const [from, to] of [[a, b], [b, a]] as const) {
      if (linkA[from] === -1) {
        linkA[from] = to;
        usedEdges.push(from);
      } else if (linkB[from] === -1) {
        linkB[from] = to;
      }
    }
  };
  for (let j = 0; j < ny; j++) {
    for (let i = 0; i < nx; i++) {
      const c0 = values[j * cols + i];
      const c1 = values[j * cols + i + 1];
      const c2 = values[(j + 1) * cols + i + 1];
      const c3 = values[(j + 1) * cols + i];
      if (!Number.isFinite(c0) || !Number.isFinite(c1) || !Number.isFinite(c2) || !Number.isFinite(c3)) continue;
      const n0 = c0 < 0;
      const n1 = c1 < 0;
      const n2 = c2 < 0;
      const n3 = c3 < 0;
      const bottom = j * nx + i;
      const top = (j + 1) * nx + i;
      const left = horizontal + j * cols + i;
      const right = left + 1;
      const count = (n0 !== n1 ? 1 : 0) + (n1 !== n2 ? 1 : 0) + (n2 !== n3 ? 1 : 0) + (n3 !== n0 ? 1 : 0);
      if (count === 2) {
        const hit: number[] = [];
        if (n0 !== n1) hit.push(bottom);
        if (n1 !== n2) hit.push(right);
        if (n2 !== n3) hit.push(top);
        if (n3 !== n0) hit.push(left);
        link(hit[0], hit[1]);
      } else if (count === 4) {
        // Saddle: the centre decides which pair of opposite corners is cut off.
        const centre = F((gx[i] + gx[i + 1]) / 2, (gy[j] + gy[j + 1]) / 2);
        const centreNeg = Number.isFinite(centre) ? centre < 0 : (c0 + c1 + c2 + c3) / 4 < 0;
        if (centreNeg === n0) {
          link(bottom, right);
          link(top, left);
        } else {
          link(left, bottom);
          link(right, top);
        }
      }
    }
  }

  const visited = new Uint8Array(edges);
  const chains: Point[][] = [];
  const walk = (start: number, closed: boolean): void => {
    const chain: Point[] = [];
    let prev = -1;
    let at = start;
    while (at !== -1 && visited[at] === 0) {
      visited[at] = 1;
      chain.push({ x: crossX[at], y: crossY[at] });
      const next = linkA[at] !== prev && linkA[at] !== -1 ? linkA[at] : linkB[at] !== prev ? linkB[at] : -1;
      prev = at;
      at = next;
    }
    if (closed && chain.length > 2) chain.push(chain[0]);
    if (chain.length >= 2) chains.push(chain);
  };
  for (const id of usedEdges) if (visited[id] === 0 && linkB[id] === -1) walk(id, false);
  for (const id of usedEdges) if (visited[id] === 0) walk(id, true);
  return chains;
}

/**
 * Trace F(x, y) = 0 inside the window. Where F has poles or jumps along
 * vertical / horizontal lines (1/x, tan x, floor y), the curve usually runs
 * off to infinity right beside them, inside a single grid cell; a second pass
 * with grid lines closing in on those lines follows it there.
 */
function traceImplicit(F: (x: number, y: number) => number, win: PlotWindow): Point[][] {
  const hx = (win.xMax - win.xMin) / GRID;
  const hy = (win.yMax - win.yMin) / GRID;
  const gx = gridAxis(win.xMin, win.xMax, 0.37);
  const gy = gridAxis(win.yMin, win.yMax, 0.41);
  const singular = { x: [] as number[], y: [] as number[] };
  let chains = marchSquares(F, gx, gy, singular);
  const linesX = singularLines(singular.x, hx);
  const linesY = singularLines(singular.y, hy);
  if (linesX.length + linesY.length > 0) {
    chains = marchSquares(F, refineAxis(gx, linesX, hx), refineAxis(gy, linesY, hy), null);
  }
  return clipAll(chains, win);
}

// ------------------------------------------------------------------ sampling

function samplePrepared(prepared: Prepared, win: PlotWindow): Point[][] {
  switch (prepared.kind) {
    case 'function':
      return clipAll(traceCurve(identity, prepared.f, win.xMin, win.xMax, 400, win), win);
    case 'function_of_y':
      return clipAll(traceCurve(prepared.f, identity, win.yMin, win.yMax, 400, win), win);
    case 'param':
      return clipAll(traceCurve(prepared.fx, prepared.fy, prepared.t0, prepared.t1, 600, win), win);
    case 'implicit':
      return traceImplicit(prepared.F, win);
  }
}

/**
 * Polylines (graph coordinates, clipped to `win`) for one curve.
 *  - function: y = f(x) sampled at >= 400 x-values across the window (more
 *    where it bends; at most ~4000 evaluations), split at discontinuities and
 *    poles (tan x, 1/x, floor x: a step that does not shrink when its interval
 *    is bisected, or non-finite values) so no vertical "connector" line is
 *    drawn across an asymptote; where the function leaves its domain (sqrt x
 *    at 0) the curve is extended to the edge of the domain.
 *  - function_of_y: the same with the roles of x and y swapped.
 *  - parametric / polar: t from tMin to tMax (when they are not finite or
 *    equal: 0 .. 2*pi; swapped if descending), >= 600 samples, refined and
 *    split like a function (non-finite points, jumps, poles).
 *  - implicit: "lhs = rhs" (an expression without '=' means "= 0") traced with
 *    marching squares on a grid of about 160 x 160 cells, crossings refined by
 *    bisection, segments chained into polylines (a closed curve repeats its
 *    first point at the end); cells with non-finite corners are skipped, and
 *    sign changes across a pole or jump (|F| does not shrink towards the
 *    crossing) are not treated as roots. Beside poles along vertical /
 *    horizontal lines the grid is refined so the curve is followed out of the window.
 * `expr` goes through stripAssignment first ("y = x^2" is accepted for a
 * function, "x = ..." for function_of_y, "r = ..." for polar); see the file
 * comment for how a mislabelled kind is handled.
 * Returns [] when an expression does not compile or nothing is visible.
 */
export function sampleCurve(curve: SolveCurve, win: PlotWindow, scope?: PlotScope): Point[][] {
  try {
    if (!saneWindow(win)) return [];
    const prepared = prepareCurve(curve, scope);
    return prepared ? samplePrepared(prepared, win) : [];
  } catch {
    return [];
  }
}

function saneWindow(win: PlotWindow): boolean {
  return Number.isFinite(win.xMin) && Number.isFinite(win.xMax) && Number.isFinite(win.yMin) && Number.isFinite(win.yMax)
    && win.xMin < win.xMax && win.yMin < win.yMax
    && Number.isFinite(win.xMax - win.xMin) && Number.isFinite(win.yMax - win.yMin);
}

// ------------------------------------------------------------------ y fitting

/** Values beyond this are treated like infinities when fitting (keeps the window arithmetic finite). */
const HUGE = 1e150;
const FIT_SAMPLES = 500;

/**
 * [lo, hi] of the samples, or their 2nd..98th percentile when the full range
 * is more than 20x that (or `trim`: the curve is known to have a pole).
 */
function robustRange(values: number[], trim: boolean): [number, number] | null {
  if (values.length === 0) return null;
  const sorted = Float64Array.from(values).sort();
  const n = sorted.length;
  const lo = sorted[Math.floor(0.02 * (n - 1))];
  const hi = sorted[Math.ceil(0.98 * (n - 1))];
  return trim || sorted[n - 1] - sorted[0] > 20 * (hi - lo) ? [lo, hi] : [sorted[0], sorted[n - 1]];
}

/** y-range of y = f(x) over the x-range. */
function fitFunction(f: Fn1, xMin: number, xMax: number): [number, number] | null {
  const xs: number[] = [];
  const ys: number[] = [];
  const values: number[] = [];
  let pole = false;
  for (let i = 0; i <= FIT_SAMPLES; i++) {
    const x = xMin + ((xMax - xMin) * i) / FIT_SAMPLES;
    const y = f(x);
    xs.push(x);
    ys.push(y);
    if (Math.abs(y) <= HUGE) values.push(y);
    else if (!Number.isNaN(y)) pole = true;
  }
  if (!pole) {
    // Samples rarely land near a pole, so look into the steepest steps: towards a pole the step keeps growing.
    const steps: number[] = [];
    for (let i = 0; i < FIT_SAMPLES; i++) if (Math.abs(ys[i]) <= HUGE && Math.abs(ys[i + 1]) <= HUGE) steps.push(i);
    steps.sort((i, j) => Math.abs(ys[j + 1] - ys[j]) - Math.abs(ys[i + 1] - ys[i]));
    for (const i of steps.slice(0, 8)) {
      let a = xs[i];
      let b = xs[i + 1];
      let ya = ys[i];
      let yb = ys[i + 1];
      const start = Math.abs(yb - ya);
      if (!(start > 0)) break;
      for (let k = 0; k < 20 && !pole; k++) {
        const m = (a + b) / 2;
        const ym = f(m);
        if (!(Math.abs(ym) <= HUGE)) {
          pole = !Number.isNaN(ym);
          break;
        }
        if (Math.abs(ym - ya) >= Math.abs(yb - ym)) {
          b = m;
          yb = ym;
        } else {
          a = m;
          ya = ym;
        }
        if (Math.abs(yb - ya) > 8 * start) pole = true;
      }
      if (pole) break;
    }
  }
  return robustRange(values, pole);
}

/** y-values where F(x, y) = 0 on a set of vertical lines, found by scanning y and bisecting sign changes. */
function fitImplicit(F: (x: number, y: number) => number, xMin: number, xMax: number): [number, number] | null {
  const columns = 96;
  const rows = 240;
  // The curve may lie anywhere; look in a band a few times taller than the x-range is wide.
  const reach = 4 * Math.max(Math.abs(xMin), Math.abs(xMax), xMax - xMin);
  const values: number[] = [];
  for (let i = 0; i < columns; i++) {
    const x = xMin + ((xMax - xMin) * (i + 0.5)) / columns;
    let y1 = -reach;
    let f1 = F(x, y1);
    for (let j = 1; j <= rows; j++) {
      const y0 = y1;
      const f0 = f1;
      y1 = -reach + (2 * reach * j) / rows;
      f1 = F(x, y1);
      if (!Number.isFinite(f0) || !Number.isFinite(f1) || (f0 < 0) === (f1 < 0)) continue;
      let lo = y0;
      let hi = y1;
      let flo = f0;
      let fhi = f1;
      let scale = Math.abs(f0) + Math.abs(f1);
      for (let k = 0; k < 12; k++) {
        const m = (lo + hi) / 2;
        const fm = F(x, m);
        if (!Number.isFinite(fm)) break;
        scale = Math.max(scale, Math.abs(fm));
        if ((fm < 0) === (flo < 0)) {
          lo = m;
          flo = fm;
        } else {
          hi = m;
          fhi = fm;
        }
      }
      if (Math.abs(flo) + Math.abs(fhi) < 0.5 * scale) values.push((lo + hi) / 2);
    }
  }
  return robustRange(values, false);
}

function fitCurve(prepared: Prepared, xMin: number, xMax: number): [number, number] | null {
  switch (prepared.kind) {
    case 'function':
      return fitFunction(prepared.f, xMin, xMax);
    case 'function_of_y': {
      // A vertical line says nothing about y. Otherwise: the y for which the curve is inside the x-range.
      if (prepared.constant) return null;
      const reach = Math.max(Math.abs(xMin), Math.abs(xMax), xMax - xMin);
      const values: number[] = [];
      for (let i = 0; i <= FIT_SAMPLES; i++) {
        const y = -reach + (2 * reach * i) / FIT_SAMPLES;
        const x = prepared.f(y);
        if (x >= xMin && x <= xMax) values.push(y);
      }
      return robustRange(values, false);
    }
    case 'param': {
      const values: number[] = [];
      const n = FIT_SAMPLES * 2;
      for (let i = 0; i <= n; i++) {
        const t = prepared.t0 + ((prepared.t1 - prepared.t0) * i) / n;
        const x = prepared.fx(t);
        const y = prepared.fy(t);
        if (x >= xMin && x <= xMax && Math.abs(y) <= HUGE) values.push(y);
      }
      return robustRange(values, false);
    }
    case 'implicit':
      return fitImplicit(prepared.F, xMin, xMax);
  }
}

/**
 * The full window for a graph.
 *  - x: resolveXRange.
 *  - y: the given yMin / yMax when finite, ascending and of sane span;
 *    otherwise fitted to the data: evaluate every curve over the x-range
 *    (parametric / polar over their t-range, counting the points inside the
 *    x-range; x = f(y) curves by the y for which they are inside the x-range;
 *    implicit curves by their roots along vertical lines; curves that do not
 *    compile contribute nothing), ignore non-finite values and trim outliers
 *    robustly per curve (so y = 1/x or tan x do not blow the range up: use the
 *    2nd..98th percentile of the samples when the full range is more than ~20x
 *    that, or when the curve has a pole), include the marked points, then pad
 *    by 8% and make a zero-height range non-empty. With no usable data:
 *    DEFAULT_WINDOW's y-range.
 */
export function resolveWindow(graph: SolveGraph, scope?: PlotScope): PlotWindow {
  const { xMin, xMax } = resolveXRange(graph);
  if (saneRange(graph.yMin, graph.yMax)) return { xMin, xMax, yMin: graph.yMin, yMax: graph.yMax };

  let lo = Infinity;
  let hi = -Infinity;
  const include = (a: number, b: number): void => {
    lo = Math.min(lo, a);
    hi = Math.max(hi, b);
  };
  try {
    for (const curve of Array.isArray(graph.curves) ? graph.curves : []) {
      const prepared = prepareCurve(curve, scope);
      const range = prepared ? fitCurve(prepared, xMin, xMax) : null;
      if (range) include(range[0], range[1]);
    }
    for (const p of Array.isArray(graph.points) ? graph.points : []) {
      if (p.x >= xMin && p.x <= xMax && Math.abs(p.y) <= HUGE) include(p.y, p.y);
    }
  } catch {
    // Fall through with whatever was collected.
  }
  if (!(lo <= hi)) return { xMin, xMax, yMin: DEFAULT_WINDOW.yMin, yMax: DEFAULT_WINDOW.yMax };

  let pad = (hi - lo) * 0.08;
  // Flat data (a constant, a single point), or flat as far as doubles can tell.
  if (!(hi - lo > 1e-9 * Math.max(Math.abs(lo), Math.abs(hi), 1e-300))) pad = lo === 0 ? 1 : Math.abs(lo) * 0.5;
  return { xMin, xMax, yMin: lo - pad, yMax: hi + pad };
}
