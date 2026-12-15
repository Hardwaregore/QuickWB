/**
 * Turns MathJax's SVG output (a liteAdaptor node tree) into a flat list of
 * paths that can be drawn straight onto a canvas. Pure: no DOM, no Path2D.
 *
 * Units are MathJax's (1000 per em), y pointing down, origin at the left end
 * of the formula's baseline.
 */

/** The parts of a liteAdaptor node that are read. */
export interface SvgNode {
  readonly kind: string;
  readonly attributes?: Readonly<Record<string, unknown>>;
  readonly children?: readonly SvgNode[];
  readonly value?: string;
}

/** Canvas / SVG order: [a, b, c, d, e, f]. */
export type Matrix = readonly [number, number, number, number, number, number];

/** A rectangle, in the coordinates of `m`, that drawing is limited to. */
export interface Clip {
  readonly m: Matrix;
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
}

/** 'currentColor' = the element's ink, another CSS colour, or null for none. */
export type Paint = string | null;

export type MathOp =
  | {
      readonly type: 'path';
      readonly m: Matrix;
      readonly clips: readonly Clip[];
      readonly d: string;
      readonly fill: Paint;
      readonly stroke: Paint;
      readonly strokeWidth: number;
      readonly dash: readonly number[] | null;
      readonly cap: 'butt' | 'round' | 'square';
    }
  | {
      /** A character the TeX font does not have, drawn with a system font. */
      readonly type: 'text';
      readonly m: Matrix;
      readonly clips: readonly Clip[];
      readonly text: string;
      readonly font: string;
      readonly fill: Paint;
    };

export interface MathGraphic {
  readonly width: number;
  readonly ascent: number;
  readonly descent: number;
  readonly ops: readonly MathOp[];
}

const IDENTITY: Matrix = [1, 0, 0, 1, 0, 0];
/** A single formula never needs more (an untrusted one could try). */
const MAX_OPS = 20000;
const MAX_DEPTH = 200;
/** Longest side of a formula, in graphic units (\rule and \kern take any length). */
const MAX_SIZE = 5_000_000;
/** MathJax's style sheet values for table rules and frames. */
const RULE_WIDTH = 70;

export function multiply(p: Matrix, q: Matrix): Matrix {
  return [
    p[0] * q[0] + p[2] * q[1],
    p[1] * q[0] + p[3] * q[1],
    p[0] * q[2] + p[2] * q[3],
    p[1] * q[2] + p[3] * q[3],
    p[0] * q[4] + p[2] * q[5] + p[4],
    p[1] * q[4] + p[3] * q[5] + p[5],
  ];
}

const numbers = (s: string): number[] => (s.match(/[-+]?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?/gi) ?? []).map(Number);

/** An SVG transform list ("translate(..) scale(..)") as one matrix. */
export function parseTransform(value: string): Matrix {
  let m = IDENTITY;
  for (const [, name, args] of value.matchAll(/([a-zA-Z]+)\s*\(([^)]*)\)/g)) {
    const n = numbers(args);
    if (name === 'translate') m = multiply(m, [1, 0, 0, 1, n[0] ?? 0, n[1] ?? 0]);
    else if (name === 'scale') m = multiply(m, [n[0] ?? 1, 0, 0, n[1] ?? n[0] ?? 1, 0, 0]);
    else if (name === 'matrix' && n.length === 6) m = multiply(m, n as unknown as Matrix);
    else if (name === 'rotate') {
      const a = ((n[0] ?? 0) * Math.PI) / 180;
      const [cx, cy] = [n[1] ?? 0, n[2] ?? 0];
      m = multiply(m, [1, 0, 0, 1, cx, cy]);
      m = multiply(m, [Math.cos(a), Math.sin(a), -Math.sin(a), Math.cos(a), 0, 0]);
      m = multiply(m, [1, 0, 0, 1, -cx, -cy]);
    }
  }
  return m;
}

/** Presentation properties inherited down the tree. */
interface Pen {
  readonly fill: Paint;
  readonly stroke: Paint;
  readonly strokeWidth: number;
  readonly dash: readonly number[] | null;
  readonly cap: 'butt' | 'round' | 'square';
}

const attr = (node: SvgNode, name: string): string | undefined => {
  const v = node.attributes?.[name];
  return typeof v === 'string' || typeof v === 'number' ? String(v) : undefined;
};
const num = (node: SvgNode, name: string, fallback = 0): number => {
  const n = parseFloat(attr(node, name) ?? '');
  return Number.isFinite(n) ? n : fallback;
};

function styleOf(node: SvgNode): Map<string, string> {
  const out = new Map<string, string>();
  for (const decl of (attr(node, 'style') ?? '').split(';')) {
    const at = decl.indexOf(':');
    if (at > 0) out.set(decl.slice(0, at).trim().toLowerCase(), decl.slice(at + 1).trim());
  }
  return out;
}

/** Only plain colour names and hex colours (\color{...} is user input). */
function paint(value: string | undefined, inherited: Paint): Paint {
  if (value === undefined) return inherited;
  if (value === 'none' || value === 'transparent') return null;
  if (value === 'currentColor') return 'currentColor';
  return /^(#[0-9a-f]{3,8}|[a-z]{3,20})$/i.test(value) ? value : inherited;
}

function dashOf(value: string | undefined, inherited: Pen['dash']): Pen['dash'] {
  if (value === undefined) return inherited;
  const n = numbers(value);
  return n.length > 0 && n.every((x) => x >= 0) && n.some((x) => x > 0) ? n : null;
}

function penFor(node: SvgNode, base: Pen): Pen {
  const style = styleOf(node);
  const get = (name: string): string | undefined => style.get(name) ?? attr(node, name);
  const width = parseFloat(get('stroke-width') ?? '');
  const cap = get('stroke-linecap');
  let pen: Pen = {
    fill: paint(get('fill'), base.fill),
    stroke: paint(get('stroke'), base.stroke),
    strokeWidth: Number.isFinite(width) && width >= 0 ? width : base.strokeWidth,
    dash: dashOf(get('stroke-dasharray'), base.dash),
    cap: cap === 'round' || cap === 'square' || cap === 'butt' ? cap : base.cap,
  };
  // Table rules and frames are styled by MathJax's style sheet, not by attributes.
  if (attr(node, 'data-line') !== undefined || attr(node, 'data-frame') !== undefined) {
    const cls = attr(node, 'class') ?? '';
    const thickness = num(node, 'stroke-thickness', RULE_WIDTH);
    const dashed = cls.includes('mjx-dashed');
    const dotted = cls.includes('mjx-dotted');
    pen = {
      fill: null,
      stroke: pen.stroke ?? 'currentColor',
      strokeWidth: thickness,
      dash: pen.dash ?? (dashed ? [2 * thickness] : dotted ? [0, 2 * thickness] : null),
      cap: dotted ? 'round' : pen.cap,
    };
  }
  return pen;
}

function rectPath(node: SvgNode): string | null {
  const x = num(node, 'x');
  const y = num(node, 'y');
  const w = num(node, 'width');
  const h = num(node, 'height');
  if (!(w > 0) || !(h > 0)) return null;
  const r = Math.max(0, Math.min(num(node, 'rx'), w / 2, h / 2));
  if (r === 0) return `M${x} ${y}h${w}v${h}h${-w}Z`;
  const arc = (dx: number, dy: number): string => `a${r} ${r} 0 0 1 ${dx} ${dy}`;
  return `M${x + r} ${y}h${w - 2 * r}${arc(r, r)}v${h - 2 * r}${arc(-r, r)}h${2 * r - w}${arc(-r, -r)}v${2 * r - h}${arc(r, -r)}Z`;
}

/** Path data of a shape element, or null when there is nothing to draw. */
function shapeData(node: SvgNode): string | null {
  switch (node.kind) {
    case 'path':
      return attr(node, 'd') || null;
    case 'rect':
      return rectPath(node);
    case 'line':
      return `M${num(node, 'x1')} ${num(node, 'y1')}L${num(node, 'x2')} ${num(node, 'y2')}`;
    case 'ellipse': {
      const [cx, cy, rx, ry] = [num(node, 'cx'), num(node, 'cy'), num(node, 'rx'), num(node, 'ry')];
      if (!(rx > 0) || !(ry > 0)) return null;
      return `M${cx - rx} ${cy}A${rx} ${ry} 0 1 0 ${cx + rx} ${cy}A${rx} ${ry} 0 1 0 ${cx - rx} ${cy}Z`;
    }
    case 'polygon': {
      const p = numbers(attr(node, 'points') ?? '');
      if (p.length < 6) return null;
      let d = `M${p[0]} ${p[1]}`;
      for (let i = 2; i + 1 < p.length; i += 2) d += `L${p[i]} ${p[i + 1]}`;
      return `${d}Z`;
    }
    default:
      return null;
  }
}

const textOf = (node: SvgNode): string => node.value ?? (node.children ?? []).map(textOf).join('');

/** The matrix and clip of a nested <svg> (MathJax uses them for stretched delimiters). */
function viewport(node: SvgNode, m: Matrix): { m: Matrix; clip: Clip | null } {
  const at = multiply(m, [1, 0, 0, 1, num(node, 'x'), num(node, 'y')]);
  const w = num(node, 'width', NaN);
  const h = num(node, 'height', NaN);
  const box = numbers(attr(node, 'viewBox') ?? '');
  const clip = w > 0 && h > 0 ? { m: at, x: 0, y: 0, w, h } : null;
  if (box.length !== 4 || !(box[2] > 0) || !(box[3] > 0) || !clip) return { m: at, clip };
  const [vx, vy, vw, vh] = box;
  const k = Math.min(w / vw, h / vh);
  const align = attr(node, 'preserveAspectRatio') ?? 'xMidYMid';
  const tx = align.startsWith('xMin') ? 0 : align.startsWith('xMax') ? w - vw * k : (w - vw * k) / 2;
  const ty = (h - vh * k) / 2;
  return { m: multiply(at, [k, 0, 0, k, tx - vx * k, ty - vy * k]), clip };
}

/** `svg` is the formula's root <svg> element. */
export function compileSvg(svg: SvgNode): MathGraphic {
  const box = numbers(attr(svg, 'viewBox') ?? '');
  if (box.length !== 4 || !box.every(Number.isFinite)) throw new Error('Formula has no size');
  const ops: MathOp[] = [];
  const walk = (node: SvgNode, m: Matrix, pen: Pen, clips: readonly Clip[], depth: number): void => {
    if (ops.length >= MAX_OPS || depth > MAX_DEPTH) throw new Error('Formula is too complex');
    const kind = node.kind;
    if (kind === '#text' || kind === '#comment' || kind === 'title' || kind === 'desc' || kind === 'defs') return;
    if (attr(node, 'data-hitbox') !== undefined) return;
    const transform = attr(node, 'transform');
    let at = transform ? multiply(m, parseTransform(transform)) : m;
    const own = penFor(node, pen);
    let inner = clips;
    if (kind === 'svg') {
      const v = viewport(node, at);
      at = v.m;
      if (v.clip) inner = [...clips, v.clip];
    }
    if (kind === 'text') {
      const variant = attr(node, 'data-variant') ?? '';
      const size = num(node, 'font-size', 884);
      const family = variant.includes('monospace') ? 'monospace' : variant.includes('sans') ? 'sans-serif' : 'serif';
      const font = `${variant.includes('italic') ? 'italic ' : ''}${variant.includes('bold') ? '700 ' : ''}${size}px ${family}`;
      const text = textOf(node);
      if (text) ops.push({ type: 'text', m: at, clips: inner, text, font, fill: own.fill });
      return;
    }
    const d = shapeData(node);
    if (d !== null) {
      const fill = kind === 'line' ? null : own.fill;
      const stroke = own.strokeWidth > 0 ? own.stroke : null;
      if (fill !== null || stroke !== null) {
        ops.push({ type: 'path', m: at, clips: inner, d, fill, stroke, strokeWidth: own.strokeWidth, dash: own.dash, cap: own.cap });
      }
      return;
    }
    for (const child of node.children ?? []) walk(child, at, own, inner, depth + 1);
  };
  const root: Pen = { fill: 'currentColor', stroke: 'currentColor', strokeWidth: 0, dash: null, cap: 'butt' };
  for (const child of svg.children ?? []) walk(child, IDENTITY, root, [], 0);
  const [, top, width, height] = box;
  if (width > MAX_SIZE || height > MAX_SIZE) throw new Error('Formula is too large');
  return { width: Math.max(0, width), ascent: -top, descent: height + top, ops };
}
