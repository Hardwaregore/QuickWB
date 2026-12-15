/**
 * The text side of a graph: what a line typed in the expression list means
 * (curve kind, expressions, slider names), how a stored curve reads as a line,
 * and which sliders a graph has. Pure; no DOM.
 *
 * Accepted lines: "y = sin(x)", "sin(x)", "x = y^2", "x^2 + y^2 = 9",
 * "r = 1 + cos(t)", "(cos t, sin t)" (parametric; without t it is a movable
 * point) and, for 3D, "z = sin(x) cos(y)" or any expression of x and y.
 * Every letter other than x, y, t (and names with a meaning: e, pi, sin ...)
 * is a slider.
 */
import { GRAPH_LIMITS } from '../core/serialize';
import type { GraphCurve, GraphParam } from '../core/types';
import { compileExpr, normalizeExpr, stripAssignment } from '../solve/expr';

export type CurveBody = Pick<GraphCurve, 'kind' | 'expr' | 'expr2'>;

export type ParsedLine =
  | { readonly ok: true; readonly body: CurveBody; readonly names: readonly string[] }
  | { readonly ok: false; readonly error: string };

/** Colours new curves take, in order; 'ink' follows the theme. */
export const CURVE_COLORS = ['#1c7ed6', '#e03131', '#2f9e44', '#9c36b5', '#f08c00', '#0c8599', '#d6336c', 'ink'] as const;

export const TWO_PI = Math.PI * 2;

const AXIS_NAMES: ReadonlySet<string> = new Set(['x', 'y', 't']);
const LETTERS = 'abcdefghijklmnopqrstuvwxyz'.split('');

/** A name a slider may have: compileExpr treats it as a variable and it is not an axis. */
export function isParamName(name: string): boolean {
  if (!/^[A-Za-z]{1,16}$/.test(name) || AXIS_NAMES.has(name.toLowerCase())) return false;
  try {
    return compileExpr(name, [name]).variables.has(name);
  } catch {
    return false;
  }
}

/** Variables of an expression (axis names included, lower case). Throws ExprError. */
function variablesOf(source: string, known: readonly string[]): ReadonlySet<string> {
  // Known sliders first: their spelling wins over the single letter ("A" stays "A").
  return compileExpr(source, [...known.filter(isParamName), ...LETTERS]).variables;
}

class LineError extends Error {}

function fail(message: string): never {
  throw new LineError(message);
}

interface Side {
  readonly text: string;
  readonly vars: ReadonlySet<string>;
}

/** Split at a separator that is not inside brackets or |bars|. */
function splitTop(source: string, separator: ',' | '='): string[] {
  const out: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < source.length; i++) {
    const ch = source[i];
    if (ch === '(' || ch === '[' || ch === '{') depth++;
    else if (ch === ')' || ch === ']' || ch === '}') depth = Math.max(0, depth - 1);
    else if (ch === separator && depth === 0) {
      out.push(source.slice(start, i));
      start = i + 1;
    }
  }
  out.push(source.slice(start));
  return out.map((s) => s.trim());
}

/** "(a, b)" -> [a, b]; null when the text is not one bracketed list. */
function tupleParts(source: string): string[] | null {
  if (!source.startsWith('(') || !source.endsWith(')')) return null;
  let depth = 0;
  for (let i = 0; i < source.length - 1; i++) {
    if (source[i] === '(') depth++;
    else if (source[i] === ')' && --depth === 0) return null; // "(a)(b)"
  }
  const parts = splitTop(source.slice(1, -1), ',');
  return parts.length > 1 ? parts : null;
}

/** A line pasted as LaTeX ("$$\\left(x+6\\right)^2 ... $$") as plain maths: the form the list and the legend show. */
export function plainMath(text: string): string {
  return /[\\$]/.test(text) ? tidy(normalizeExpr(text.replace(/\$/g, ''))) : text;
}

/** What normalizeExpr leaves of LaTeX, as one writes it: "sqrt (x)" and "sin ( t )" become "sqrt(x)" and "sin(t)". */
function tidy(text: string): string {
  let out = text;
  for (let i = 0; i < 6; i++) out = out.replace(/\b(sqrt|abs)\s*\{([^{}]*)\}/g, '$1($2)');
  return out
    .replace(/\b(sin|cos|tan|sec|csc|cot|sinh|cosh|tanh|ln|log|exp|arcsin|arccos|arctan|sqrt|abs|root)\s+\(/g, '$1(')
    .replace(/\(\s+/g, '(')
    .replace(/\s+\)/g, ')')
    .replace(/\s*\*\s*/g, '*')
    .replace(/([=+,])\s+/g, '$1')
    .replace(/\s+([=+])/g, '$1')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

const squash = (s: string): string => normalizeExpr(s).replace(/\s+/g, '').toLowerCase();

/** Work out what one line of the expression list draws. Never throws. */
export function parseLine(text: string, known: readonly string[] = []): ParsedLine {
  const source = plainMath(text.trim()).replace(/＝/g, '=').replace(/==/g, '=');
  if (source === '') return { ok: true, body: { kind: 'function', expr: '', expr2: '' }, names: [] };
  if (source.length > GRAPH_LIMITS.exprChars) return { ok: false, error: 'Expression is too long' };

  const used: string[] = [];
  const side = (expr: string): Side => {
    if (expr === '') fail('Something is missing');
    const vars = variablesOf(expr, known);
    for (const name of vars) if (!AXIS_NAMES.has(name.toLowerCase()) && !used.includes(name)) used.push(name);
    return { text: expr, vars };
  };
  const done = (kind: GraphCurve['kind'], expr: string, expr2 = ''): ParsedLine => ({ ok: true, body: { kind, expr, expr2 }, names: used });

  const fnOfX = (s: Side): ParsedLine => {
    if (s.vars.has('y')) fail('y cannot be on both sides here');
    if (s.vars.has('x') && s.vars.has('t')) fail('Use x or t, not both');
    return done('function', s.text);
  };
  const fnOfY = (s: Side): ParsedLine => {
    if (s.vars.has('x') || s.vars.has('t')) fail('Only y can be used here');
    return done('function_of_y', s.text);
  };
  const surface = (s: Side): ParsedLine => {
    if (s.vars.has('t')) fail('A surface uses x and y, not t');
    if (s.vars.has('z')) fail('Solve for z: z = …');
    return done('surface', s.text);
  };
  const parametric = (a: string, b: string): ParsedLine => {
    const x = side(a);
    const y = side(b);
    for (const s of [x, y]) if (s.vars.has('x') || s.vars.has('y')) fail('Only t can be used in (x(t), y(t))');
    return done('parametric', x.text, y.text);
  };
  const implicit = (lhs: string, rhs: string): ParsedLine => {
    const a = side(lhs);
    const b = side(rhs);
    const has = (name: string): boolean => a.vars.has(name) || b.vars.has(name);
    if (!has('x') && !has('y')) fail('An equation needs x or y');
    if (has('t')) fail('For a curve in t write (x(t), y(t))');
    if (has('z') && has('x') && has('y')) fail('Only z = f(x, y) surfaces are supported');
    return done('implicit', source);
  };

  try {
    if (/[<>≤≥≠]/.test(normalizeExpr(source))) fail('Inequalities are not supported');

    const tuple = tupleParts(source);
    if (tuple) {
      if (tuple.length !== 2) fail('A point or curve is (x, y)');
      return parametric(tuple[0], tuple[1]);
    }
    const list = splitTop(source, ',');
    if (list.length === 2) {
      // "x = cos t, y = sin t"
      const [a, b] = list.map((part) => splitTop(part, '='));
      if (a.length === 2 && b.length === 2 && /^x(\(t\))?$/.test(squash(a[0])) && /^y(\(t\))?$/.test(squash(b[0]))) {
        return parametric(a[1], b[1]);
      }
    }

    const sides = splitTop(source, '=');
    if (sides.length > 2) fail('Use a single “=”');
    if (sides.length === 2) {
      const [lhs, rhs] = sides;
      if (lhs === '' || rhs === '') fail('Something is missing next to “=”');
      const l = squash(lhs);
      const r = squash(rhs);
      if (l === 'z' || /^[a-z]\(x,y\)$/.test(l)) return surface(side(rhs));
      if (r === 'z') return surface(side(lhs));
      if (l === 'r' || l === 'r(t)') {
        const s = side(rhs);
        if (s.vars.has('x') || s.vars.has('y')) fail('A polar curve uses t (or θ)');
        return done('polar', s.text);
      }
      const named = /^[a-df-z]\(([xyt])\)$/.exec(l)?.[1];
      if (named === 'x' || named === 't') return fnOfX(side(rhs));
      if (named === 'y') return fnOfY(side(rhs));
      if (l === 'y') {
        const s = side(rhs);
        return s.vars.has('y') ? implicit(lhs, rhs) : fnOfX(s);
      }
      if (l === 'x') {
        const s = side(rhs);
        return s.vars.has('x') ? implicit(lhs, rhs) : fnOfY(s);
      }
      if (r === 'y') {
        const s = side(lhs);
        if (!s.vars.has('y')) return fnOfX(s);
      }
      return implicit(lhs, rhs);
    }

    const s = side(source);
    if (s.vars.has('x') && s.vars.has('y')) return surface(s);
    if (s.vars.has('y')) return fnOfY(s);
    return fnOfX(s);
  } catch (err) {
    // ExprError and LineError carry short, presentable messages.
    return { ok: false, error: err instanceof Error ? err.message : 'Invalid expression' };
  }
}

/** A stored curve as the line the expression list shows (and the legend). */
export function curveToLine(curve: GraphCurve): string {
  const expr = plainMath(curve.expr.trim());
  if (curve.kind === 'parametric') {
    return `(${stripAssignment(expr, ['x', 'x(t)'])}, ${stripAssignment(plainMath(curve.expr2), ['y', 'y(t)'])})`;
  }
  if (expr === '') return '';
  if (curve.kind === 'implicit') {
    return !expr.includes('=') && parseLine(`${expr} = 0`).ok ? `${expr} = 0` : expr;
  }
  const lhs = curve.kind === 'function' ? 'y' : curve.kind === 'function_of_y' ? 'x' : curve.kind === 'polar' ? 'r' : 'z';
  const line = `${lhs} = ${curve.kind === 'polar' ? stripAssignment(expr, ['r', 'r(t)']) : expr}`;
  // What does not read that way (an equation, something half typed) is shown as it is.
  return parseLine(line).ok ? line : expr;
}

/** The curve a typed line becomes, keeping the old curve's colour and (same kind) t-range. */
export function curveFromLine(old: GraphCurve, text: string, known: readonly string[]): GraphCurve {
  const parsed = parseLine(text, known);
  // Something that does not parse is kept as typed: it draws nothing and the list shows why.
  const body: CurveBody = parsed.ok ? parsed.body : { kind: 'function', expr: text.trim().slice(0, GRAPH_LIMITS.exprChars), expr2: '' };
  const ranged = body.kind === 'parametric' || body.kind === 'polar';
  const keep = ranged && body.kind === old.kind && old.tMin !== old.tMax;
  return {
    ...old,
    ...body,
    tMin: keep ? old.tMin : 0,
    tMax: keep ? old.tMax : ranged ? TWO_PI : 0,
    label: '',
  };
}

export function newCurve(curves: readonly GraphCurve[]): GraphCurve {
  const color = CURVE_COLORS.find((c) => !curves.some((curve) => curve.color === c)) ?? CURVE_COLORS[curves.length % CURVE_COLORS.length];
  return { kind: 'function', expr: '', expr2: '', tMin: 0, tMax: 0, color, dashed: false, label: '' };
}

export function newParam(name: string): GraphParam {
  return { name, value: 1, min: -5, max: 5, step: 0.1 };
}

/** Largest magnitude a slider value or bound may have. */
const PARAM_LIMIT = 1e9;

const bounded = (n: number, fallback: number): number => (Number.isFinite(n) ? Math.max(-PARAM_LIMIT, Math.min(PARAM_LIMIT, n)) : fallback);

/**
 * A slider with a usable range: finite, min < max, the value inside it (the
 * range widens to the value, never the other way round) and step >= 0.
 */
export function cleanParam(p: GraphParam): GraphParam {
  const value = bounded(p.value, 1);
  let min = bounded(p.min, -5);
  let max = bounded(p.max, 5);
  if (min > max) [min, max] = [max, min];
  if (min === max) {
    min -= 5;
    max += 5;
  }
  min = Math.min(min, value);
  max = Math.max(max, value);
  const step = Number.isFinite(p.step) && p.step > 0 && p.step <= max - min ? p.step : 0;
  if (value === p.value && min === p.min && max === p.max && step === p.step) return p;
  return { name: p.name, value, min, max, step };
}

/** Slider names a curve needs, or null when its expression does not read. */
export function curveNames(curve: GraphCurve, known: readonly string[]): readonly string[] | null {
  const parsed = parseLine(curveToLine(curve), known);
  return parsed.ok ? parsed.names : null;
}

/**
 * The sliders of a graph: one per name its curves use (existing settings are
 * kept), at most GRAPH_LIMITS.params. Unused ones are dropped, unless some
 * curve does not read (being fixed: its sliders must not be lost meanwhile).
 */
export function syncParams(curves: readonly GraphCurve[], params: readonly GraphParam[]): readonly GraphParam[] {
  const known = params.map((p) => p.name);
  const used = new Set<string>();
  let broken = false;
  for (const curve of curves) {
    const names = curveNames(curve, known);
    if (names === null) broken = true;
    else for (const name of names) used.add(name);
  }
  const out: GraphParam[] = [];
  const have = new Set<string>();
  for (const p of params) {
    if (have.has(p.name) || !isParamName(p.name) || !(broken || used.has(p.name))) continue;
    have.add(p.name);
    out.push(p);
  }
  for (const name of used) {
    if (!have.has(name) && out.length < GRAPH_LIMITS.params) {
      have.add(name);
      out.push(newParam(name));
    }
  }
  const same = out.length === params.length && out.every((p, i) => p === params[i]);
  return same ? params : out;
}

/** What to tell the user about one curve, or null when it is fine. */
export function curveError(curve: GraphCurve, params: readonly GraphParam[]): string | null {
  const line = curveToLine(curve);
  if (line.trim() === '') return null;
  const parsed = parseLine(line, params.map((p) => p.name));
  if (!parsed.ok) return parsed.error;
  const missing = parsed.names.find((name) => !params.some((p) => p.name === name));
  return missing === undefined ? null : `Too many sliders (at most ${GRAPH_LIMITS.params}): “${missing}” has none`;
}

/** A number typed into a field: "3", "-2.5", "2pi", "1/3". Null when it is not a finite constant. */
export function parseNumber(text: string): number | null {
  try {
    const value = compileExpr(text, []).evaluate({});
    return Number.isFinite(value) && Math.abs(value) <= PARAM_LIMIT ? value : null;
  } catch {
    return null;
  }
}

/** Short decimal form of a slider value or bound. */
export function formatNumber(value: number): string {
  if (!Number.isFinite(value)) return '';
  return String(Number(value.toPrecision(6)));
}
