/**
 * Board elements for the MCP tools (mcp-tools.ts): turning a program's
 * friendly element specs into the exact values the client would have made,
 * planning partial updates under the live 'set' rules, and describing stored
 * elements compactly.
 *
 * The server cannot import the client's src/core (extensionless imports, a
 * canvas for text), so this mirrors it field by field:
 *  - src/core/types.ts: every element carries the full Style; lines and paths
 *    have a tight box and points relative to it; lines have rotation 0 and 4 or
 *    6 point numbers (start, [through,] end);
 *  - src/core/elements.ts: defaultPrefs() and styleForTool() at zoom 1 (the
 *    style a new element gets), createShape / createText / createPath /
 *    createLine / createImage, relayout() for text and notes, newId();
 *  - src/core/text.ts: text is measured with the client's own estimate when it
 *    has no canvas (0.55 of the font size per character, 0.6 for mono, in the same float arithmetic), lines
 *    are LINE_HEIGHT * fontSize apart and wrapped the same way. A browser
 *    measures real glyphs, so boxes of text from here can differ a little
 *    from what it would have measured; it re-measures labels as it draws.
 * The rules of a path's `widths` are core/widths.ts itself, which imports types
 * only. tests/server-mcp.test.ts runs everything made here through the client's
 * sanitiser and compares text and notes with the client's own factories.
 *
 * Coordinates are board (world) units, y grows downwards; with the camera at
 * zoom 1 one unit is one CSS pixel.
 */
import { randomBytes } from 'node:crypto';
import { sanitizeWidths } from '../src/core/widths.ts';

export type Color = string;
export type Dash = 'solid' | 'dashed' | 'dotted';
export type ArrowHead = 'none' | 'arrow' | 'triangle' | 'dot';
export type FontFamily = 'sans' | 'serif' | 'mono';
export type TextAlign = 'left' | 'center' | 'right';

/** core/types.ts Style (world units). */
export interface Style {
  readonly stroke: Color;
  readonly fill: Color;
  readonly strokeWidth: number;
  readonly dash: Dash;
  readonly opacity: number;
  readonly fontSize: number;
  readonly fontFamily: FontFamily;
  readonly textAlign: TextAlign;
  readonly arrowStart: ArrowHead;
  readonly arrowEnd: ArrowHead;
  /** Rect / diamond / note only: corner roundness, a share 0..0.5 (core/corners.ts). Absent = the old look. */
  readonly cornerRadius?: number;
}

/** A stored element (core/types.ts WBElement) as the room holds it. */
export type El = Readonly<Record<string, unknown>>;

export interface Point {
  readonly x: number;
  readonly y: number;
}

export interface Box {
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
}

// ---------------------------------------------------------------- constants (core/constants.ts)

const LINE_HEIGHT = 1.3;
const NOTE_DEFAULT_FILL = '#ffec99';
const HIGHLIGHTER_DEFAULT_COLOR = '#ffd43b';
/** tools/controller.ts: a note made by a click is 200 x 200. */
export const NOTE_SIZE = 200;
/** A path keeps at most this many points here (the client allows far more; a program rarely needs them). */
export const MAX_PATH_POINTS = 20_000;
/** Longest text accepted from a tool (the client keeps up to 1e6 characters). */
export const MAX_TEXT = 100_000;
/** Coordinates and sizes beyond this are refused (the client's own limit is 1e30). */
const MAX_COORD = 1e12;

export const DASHES: readonly Dash[] = ['solid', 'dashed', 'dotted'];
export const HEADS: readonly ArrowHead[] = ['none', 'arrow', 'triangle', 'dot'];
export const FAMILIES: readonly FontFamily[] = ['sans', 'serif', 'mono'];
export const ALIGNS: readonly TextAlign[] = ['left', 'center', 'right'];

/** Colour names a program may use; the light-* ones are the fill tints of the style panel. */
export const COLOR_NAMES: Readonly<Record<string, Color>> = {
  ink: 'ink',
  black: 'ink',
  default: 'ink',
  none: 'transparent',
  transparent: 'transparent',
  white: '#ffffff',
  gray: '#868e96',
  grey: '#868e96',
  red: '#e03131',
  orange: '#f08c00',
  yellow: '#ffd43b',
  green: '#2f9e44',
  blue: '#1971c2',
  purple: '#9c36b5',
  violet: '#9c36b5',
  'light-red': '#ffc9c9',
  'light-orange': '#ffd8a8',
  'light-yellow': '#ffec99',
  'light-green': '#b2f2bb',
  'light-blue': '#a5d8ff',
  'light-purple': '#d0bfff',
  'light-gray': '#e9ecef',
  'light-grey': '#e9ecef',
};

// ---------------------------------------------------------------- ids and styles

const ID_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';

/** core/elements.ts newId(): 16 URL-safe characters. Also used for group ids. */
export function newElementId(): string {
  let id = '';
  for (const b of randomBytes(16)) id += ID_ALPHABET[b & 63];
  return id;
}

/** core/elements.ts defaultPrefs() at zoom 1. */
export function defaultStyle(): Style {
  return {
    stroke: 'ink',
    fill: 'transparent',
    strokeWidth: 2,
    dash: 'solid',
    opacity: 1,
    fontSize: 24,
    fontFamily: 'sans',
    textAlign: 'left',
    arrowStart: 'none',
    arrowEnd: 'arrow',
  };
}

export type Kind = 'rect' | 'ellipse' | 'diamond' | 'note' | 'text' | 'line' | 'arrow' | 'path' | 'highlighter' | 'graph';
export const KINDS: readonly Kind[] = ['rect', 'ellipse', 'diamond', 'note', 'text', 'line', 'arrow', 'path', 'highlighter', 'graph'];

/** core/elements.ts styleForTool(defaultPrefs(), 1, tool). */
export function styleFor(kind: Kind | 'image'): Style {
  const base = defaultStyle();
  switch (kind) {
    case 'path':
    case 'text':
    case 'graph':
      return { ...base, fill: 'transparent' };
    case 'highlighter':
      return { ...base, fill: 'transparent', stroke: HIGHLIGHTER_DEFAULT_COLOR, strokeWidth: base.strokeWidth * 5 };
    case 'line':
      return { ...base, arrowStart: 'none', arrowEnd: 'none' };
    case 'arrow':
      return { ...base, arrowEnd: base.arrowEnd === 'none' ? 'arrow' : base.arrowEnd };
    case 'note':
      return { ...base, fill: base.fill === 'transparent' ? NOTE_DEFAULT_FILL : base.fill, dash: 'solid' };
    default:
      return base;
  }
}

// ---------------------------------------------------------------- text (core/text.ts without a canvas)

const isFiniteNumber = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

/** core/constants.ts REF_FONT_PX: the client measures at this size and scales (same arithmetic, same floats). */
const REF_FONT_PX = 100;

/** Width of one line at REF_FONT_PX: the client's estimate without a canvas. */
function measureUnit(text: string, family: FontFamily): number {
  return text === '' ? 0 : text.length * REF_FONT_PX * (family === 'mono' ? 0.6 : 0.55);
}

function breakWord(word: string, family: FontFamily, max: number): string[] {
  const out: string[] = [];
  let cur = '';
  for (const ch of Array.from(word)) {
    const cand = cur + ch;
    if (cur !== '' && measureUnit(cand, family) > max) {
      out.push(cur);
      cur = ch;
    } else {
      cur = cand;
    }
  }
  out.push(cur);
  return out;
}

function wrapParagraph(par: string, family: FontFamily, max: number): string[] {
  if (measureUnit(par, family) <= max) return [par];
  const lines: string[] = [];
  let cur: string | null = null;
  for (const word of par.split(' ')) {
    const cand: string = cur === null ? word : `${cur} ${word}`;
    if (measureUnit(cand, family) <= max) {
      cur = cand;
      continue;
    }
    if (cur !== null) lines.push(cur);
    if (measureUnit(word, family) <= max) {
      cur = word;
    } else {
      const parts = breakWord(word, family, max);
      lines.push(...parts.slice(0, -1));
      cur = parts[parts.length - 1]!;
    }
  }
  if (cur !== null) lines.push(cur);
  return lines.length > 0 ? lines : [''];
}

export interface TextLayout {
  readonly lines: readonly string[];
  readonly width: number;
  readonly height: number;
  readonly lineHeight: number;
}

/** core/text.ts layoutText (plain text; formulas are measured as their source). */
export function layoutText(text: string, style: Pick<Style, 'fontSize' | 'fontFamily'>, maxWidth: number | null): TextLayout {
  const fontSize = isFiniteNumber(style.fontSize) && style.fontSize > 0 ? style.fontSize : 0;
  const family = style.fontFamily;
  const scale = fontSize / REF_FONT_PX;
  const paragraphs = text.replace(/\r\n?/g, '\n').split('\n');
  let lines: string[];
  if (maxWidth === null || !Number.isFinite(maxWidth) || scale === 0) lines = paragraphs;
  else {
    const max = Math.max(0, maxWidth) / scale;
    lines = paragraphs.flatMap((p) => wrapParagraph(p, family, max));
  }
  if (lines.length === 0) lines = [''];
  let widest = 0;
  for (const line of lines) widest = Math.max(widest, measureUnit(line, family));
  const lineHeight = fontSize * LINE_HEIGHT;
  return { lines, width: widest * scale, height: lines.length * lineHeight, lineHeight };
}

/** core/text.ts labelPadding. */
export function labelPadding(style: Pick<Style, 'fontSize'>): number {
  return isFiniteNumber(style.fontSize) && style.fontSize > 0 ? style.fontSize * 0.5 : 0;
}

// ---------------------------------------------------------------- rounded corners (core/corners.ts)

/** core/corners.ts MAX_CORNER_RADIUS. */
export const MAX_CORNER_RADIUS = 0.5;

/** core/corners.ts takesCornerRadius. */
export function takesCornerRadius(type: unknown): boolean {
  return type === 'rect' || type === 'diamond' || type === 'note';
}

/** core/corners.ts cornerRadiusValue: finite numbers clamped to 0..0.5, anything else (null included) absent. */
export function cornerRadiusValue(v: unknown): number | undefined {
  return isFiniteNumber(v) ? Math.min(MAX_CORNER_RADIUS, Math.max(0, v)) : undefined;
}

const finiteOr0 = (n: number): number => (Number.isFinite(n) ? n : 0);

/** core/corners.ts boxCornerRadius. */
export function boxCornerRadius(type: 'rect' | 'note', w: number, h: number, style: Pick<Style, 'strokeWidth' | 'cornerRadius'>): number {
  const m = Math.min(finiteOr0(w), finiteOr0(h));
  const share = cornerRadiusValue(style.cornerRadius);
  if (share !== undefined) return share * m;
  if (type === 'note') return m * 0.04;
  const sw = finiteOr0(style.strokeWidth);
  return sw > 0 ? Math.min(m * 0.08, 12 * sw) : m * 0.08;
}

/** core/corners.ts Fillet: an arc in element-local coordinates. */
export interface Fillet {
  readonly cx: number;
  readonly cy: number;
  readonly r: number;
  readonly from: number;
  readonly to: number;
}

/** core/corners.ts diamondFillets. */
export function diamondFillets(w: number, h: number, share: number): Fillet[] | null {
  const s = cornerRadiusValue(share) ?? 0;
  if (!(s > 0) || !(w > 0) || !(h > 0)) return null;
  const vs = [
    [w / 2, 0],
    [w, h / 2],
    [w / 2, h],
    [0, h / 2],
  ] as const;
  const out: Fillet[] = [];
  for (let i = 0; i < 4; i++) {
    const [vx, vy] = vs[i]!;
    const [px, py] = vs[(i + 3) % 4]!;
    const [nx, ny] = vs[(i + 1) % 4]!;
    const e1 = Math.hypot(px - vx, py - vy);
    const e2 = Math.hypot(nx - vx, ny - vy);
    const u1x = (px - vx) / e1;
    const u1y = (py - vy) / e1;
    const u2x = (nx - vx) / e2;
    const u2y = (ny - vy) / e2;
    const d = s * Math.min(e1, e2);
    const half = Math.acos(Math.max(-1, Math.min(1, u1x * u2x + u1y * u2y))) / 2;
    const bl = Math.hypot(u1x + u2x, u1y + u2y);
    const r = d * Math.tan(half);
    const reach = d / Math.cos(half);
    const cx = vx + ((u1x + u2x) / bl) * reach;
    const cy = vy + ((u1y + u2y) / bl) * reach;
    const from = Math.atan2(vy + u1y * d - cy, vx + u1x * d - cx);
    const to = from + (Math.PI - 2 * half);
    if (![r, cx, cy, from, to].every(Number.isFinite) || !(r > 0)) return null;
    out.push({ cx, cy, r, from, to });
  }
  return out;
}

const DIAGONAL_INSET = 1 - Math.SQRT1_2;

/** core/corners.ts labelInset: extra room each side of a label for rounded corners (0 without cornerRadius). */
export function labelInset(type: unknown, w: number, h: number, style: Pick<Style, 'strokeWidth' | 'cornerRadius'>): number {
  const share = cornerRadiusValue(style.cornerRadius);
  if (share === undefined || !takesCornerRadius(type)) return 0;
  const fw = finiteOr0(w);
  const fh = finiteOr0(h);
  if (!(fw > 0) || !(fh > 0)) return 0;
  if (type === 'diamond') {
    const e = Math.hypot(fw, fh) / 2;
    const d = share * e;
    const sin = fh / (2 * e);
    const cos = fw / (2 * e);
    const inset = (d * (1 - sin)) / cos;
    return Number.isFinite(inset) && inset > 0 ? Math.min(inset, fw / 2) : 0;
  }
  const r = Math.min(boxCornerRadius(type as 'rect' | 'note', fw, fh, style), fw / 2, fh / 2);
  return r > 0 ? DIAGONAL_INSET * r : 0;
}

/**
 * How a build or an update measures text and makes graph content. The defaults
 * (ESTIMATE) need nothing but this file: text by the estimate above, and no
 * graphs. mcp-prepare.ts supplies the real ones, measured and checked by the
 * drawing process (the client's own layout and graph model).
 */
export interface BuildHooks {
  /** core/elements.ts relayout(). */
  readonly relayout: (el: Record<string, unknown>) => Record<string, unknown>;
  /** The content fields of a graph (title, curves, params, window, ...) for a spec, over `base` when one is being changed. Throws SpecError. */
  readonly graph: (base: El | null, spec: Record<string, unknown>, what: string) => Record<string, unknown>;
  /** Does the element's label fit inside it? undefined when not known. */
  readonly fits: (el: El) => boolean | undefined;
}

/** core/elements.ts relayout(): text gets its layout size, a note grows to fit its label. Rotation-free elements only move nothing. */
export function relayout(el: Record<string, unknown>): Record<string, unknown> {
  const style = el['style'] as Style;
  if (el['type'] === 'text') {
    const layout = layoutText(String(el['text']), style, null);
    return resizeKeepingTopLeft(el, layout.width, layout.height);
  }
  if (el['type'] === 'note') {
    if (el['text'] === '') return el;
    const pad = labelPadding(style);
    const w = el['w'] as number;
    // Rounded corners narrow the label, and growing taller can round them more (as the client).
    let cur = el;
    for (let round = 0; round < 4; round++) {
      const layout = layoutText(String(el['text']), style, Math.max(0, w - 2 * (pad + labelInset('note', w, cur['h'] as number, style))));
      const needed = layout.height + 2 * pad;
      if (!(needed > (cur['h'] as number))) break;
      cur = resizeKeepingTopLeft(cur, w, needed);
      if (style.cornerRadius === undefined) break;
    }
    return cur;
  }
  return el;
}

export const ESTIMATE: BuildHooks = {
  relayout,
  graph: () => {
    throw new SpecError('Graphs cannot be made right now: the server\u2019s drawing service is not available.');
  },
  fits: () => undefined,
};

export function resizeKeepingTopLeft(el: Record<string, unknown>, w: number, h: number): Record<string, unknown> {
  if (w === el['w'] && h === el['h']) return el;
  const rotation = (el['rotation'] as number) || 0;
  if (!rotation) return { ...el, w, h };
  const x = el['x'] as number;
  const y = el['y'] as number;
  const ow = el['w'] as number;
  const oh = el['h'] as number;
  const tl = rotate({ x, y }, { x: x + ow / 2, y: y + oh / 2 }, rotation);
  const c = rotate({ x: tl.x + w / 2, y: tl.y + h / 2 }, tl, rotation);
  return { ...el, w, h, x: c.x - w / 2, y: c.y - h / 2 };
}

export function rotate(p: Point, c: Point, angle: number): Point {
  const cos = Math.cos(angle);
  const sin = Math.sin(angle);
  const dx = p.x - c.x;
  const dy = p.y - c.y;
  return { x: c.x + dx * cos - dy * sin, y: c.y + dx * sin + dy * cos };
}

// ---------------------------------------------------------------- factories (core/elements.ts)

function packPoints(world: readonly Point[]): { box: Box; points: number[] } {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const p of world) {
    minX = Math.min(minX, p.x);
    minY = Math.min(minY, p.y);
    maxX = Math.max(maxX, p.x);
    maxY = Math.max(maxY, p.y);
  }
  const box = world.length > 0 ? { x: minX, y: minY, w: maxX - minX, h: maxY - minY } : { x: 0, y: 0, w: 0, h: 0 };
  const pts = world.length > 0 ? world : [{ x: 0, y: 0 }];
  const points: number[] = [];
  for (const p of pts) points.push(p.x - box.x, p.y - box.y);
  return { box, points };
}

export function shapeElement(type: 'rect' | 'ellipse' | 'diamond' | 'note', box: Box, style: Style, text: string, hooks: BuildHooks = ESTIMATE): El {
  const el = { id: newElementId(), type, x: box.x, y: box.y, w: Math.max(0, box.w), h: Math.max(0, box.h), rotation: 0, style, text };
  return hooks.relayout(el);
}

export function textElement(pos: Point, text: string, style: Style, hooks: BuildHooks = ESTIMATE): El {
  return hooks.relayout({ id: newElementId(), type: 'text', x: pos.x, y: pos.y, w: 0, h: 0, rotation: 0, style, text });
}

/** core/elements.ts createGraph: `content` is the graph's own fields (hooks.graph). */
export function graphElement(box: Box, content: Record<string, unknown>, style: Style): El {
  return { ...content, id: newElementId(), type: 'graph', x: box.x, y: box.y, w: Math.max(0, box.w), h: Math.max(0, box.h), rotation: 0, style };
}

export function pathElement(world: readonly Point[], style: Style, highlighter: boolean): El {
  const { box, points } = packPoints(world);
  return { id: newElementId(), type: 'path', ...box, rotation: 0, style, points, highlighter };
}

/** 2 points: straight; 3: a curve through the middle one. */
export function lineElement(world: readonly Point[], style: Style): El {
  const { box, points } = packPoints(world);
  return { id: newElementId(), type: 'line', ...box, rotation: 0, style, points };
}

/** core/elements.ts createImage + `page` (a PDF-backed image shows that page; solve/layout.ts buildFigure). */
export function imageElement(assetId: string, box: Box, style: Style, page?: number): El {
  return {
    id: newElementId(),
    type: 'image',
    x: box.x,
    y: box.y,
    w: Math.max(0, box.w),
    h: Math.max(0, box.h),
    rotation: 0,
    style,
    assetId,
    ...(page === undefined ? {} : { page }),
  };
}

// ---------------------------------------------------------------- reading stored elements

export const num = (el: El, key: string): number => {
  const v = el[key];
  return isFiniteNumber(v) ? v : 0;
};

/**
 * The element's style over the defaults. Any live editor can store any JSON
 * there, so a field of the wrong type (an object, which may even have a
 * `toString` that is not a function, a number for a colour, ...) reads as its
 * default: readers compare, add and interpolate these values freely. Strings
 * are kept as they are, known or not; a lookup by one must use Object.hasOwn.
 */
export function styleOf(el: El): Style {
  const s = el['style'];
  const base = defaultStyle();
  if (typeof s !== 'object' || s === null) return base;
  const raw = s as Record<string, unknown>;
  const out: Record<string, unknown> = { ...base, ...raw };
  // Optional, numeric: a usable value (clamped) or absent (a live 'set' removes it by sending null).
  const corners = cornerRadiusValue(raw['cornerRadius']);
  if (corners === undefined) delete out['cornerRadius'];
  else out['cornerRadius'] = corners;
  for (const key of STYLE_KEYS) {
    if (key === 'cornerRadius') continue;
    const fallback = base[key];
    const v = raw[key];
    const fits = typeof fallback === 'number' ? isFiniteNumber(v) : typeof v === 'string';
    if (!fits) out[key] = fallback;
  }
  return out as unknown as Style;
}

export function pointsOf(el: El): number[] {
  const pts = el['points'];
  return Array.isArray(pts) ? pts.map((v) => (isFiniteNumber(v) ? v : 0)) : [];
}

/** A path's widths (pen pressure and tilt, one factor of strokeWidth per point), or undefined when it has none that fit its points. */
export function widthsOf(el: El): number[] | undefined {
  const pts = el['points'];
  return el['type'] === 'path' && Array.isArray(pts) ? sanitizeWidths(el['widths'], pts.length / 2) : undefined;
}

/** The widths a path is drawn with: only solid pen strokes show them (core/widths.ts shownWidths). */
export function shownWidths(el: El): number[] | undefined {
  return el['highlighter'] !== true && styleOf(el).dash === 'solid' ? widthsOf(el) : undefined;
}

/** The largest factor a path is drawn with; 1 for anything of even width. */
export function widestFactor(el: El): number {
  let max = 0;
  for (const v of shownWidths(el) ?? []) if (v > max) max = v;
  return max > 0 ? max : 1;
}

/** World points of a line or path (rotation applied). */
export function worldPoints(el: El): Point[] {
  const pts = pointsOf(el);
  const x = num(el, 'x');
  const y = num(el, 'y');
  const rot = num(el, 'rotation');
  const c = { x: x + num(el, 'w') / 2, y: y + num(el, 'h') / 2 };
  const out: Point[] = [];
  for (let i = 0; i + 1 < pts.length; i += 2) {
    const p = { x: x + pts[i]!, y: y + pts[i + 1]! };
    out.push(rot ? rotate(p, c, rot) : p);
  }
  return out;
}

/** Axis-aligned bounds of the (rotated) box. */
export function aabb(el: El): Box {
  const x = num(el, 'x');
  const y = num(el, 'y');
  const w = num(el, 'w');
  const h = num(el, 'h');
  const rot = num(el, 'rotation');
  if (!rot) return { x, y, w, h };
  const c = { x: x + w / 2, y: y + h / 2 };
  const corners = [rotate({ x, y }, c, rot), rotate({ x: x + w, y }, c, rot), rotate({ x: x + w, y: y + h }, c, rot), rotate({ x, y: y + h }, c, rot)];
  return packPoints(corners).box;
}

export function unionBoxes(boxes: readonly Box[]): Box | null {
  if (boxes.length === 0) return null;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const b of boxes) {
    minX = Math.min(minX, b.x);
    minY = Math.min(minY, b.y);
    maxX = Math.max(maxX, b.x + b.w);
    maxY = Math.max(maxY, b.y + b.h);
  }
  return { x: minX, y: minY, w: maxX - minX, h: maxY - minY };
}

/** Rounded for reading: 2 decimals. */
const r2 = (v: number): number => Math.round(v * 100) / 100;
export const roundBox = (b: Box): { x: number; y: number; width: number; height: number } => ({
  x: r2(b.x),
  y: r2(b.y),
  width: r2(b.w),
  height: r2(b.h),
});

const TEXT_SHOWN = 500;

/** What the drawing process found out about an element (render/protocol.ts Inspected). */
export interface Measured {
  readonly w?: number;
  readonly h?: number;
  readonly fits?: boolean;
  readonly equations?: readonly string[];
  readonly problems?: readonly string[];
}

export interface DescribeOptions {
  readonly withPoints?: boolean;
  /** The whole text, however long. */
  readonly fullText?: boolean;
  /** The element's place in the drawing order (0 = bottom). */
  readonly z?: number;
  readonly measured?: Measured;
}

/** Degrees clockwise, as tools give and read a rotation. */
export const toDegrees = (rad: number): number => r2((rad * 180) / Math.PI);

/** One element as get_board lists it. */
export function describe(el: El, options: DescribeOptions | boolean = {}): Record<string, unknown> {
  const opts: DescribeOptions = typeof options === 'boolean' ? { withPoints: options } : options;
  const withPoints = opts.withPoints === true;
  const measured = opts.measured;
  const type = String(el['type']);
  const style = styleOf(el);
  // Text and notes: the size the app gives them now (a stored size may come from another machine's fonts, or from an estimate).
  const sized = measured?.w !== undefined && measured.h !== undefined ? resizeKeepingTopLeft({ ...el }, measured.w, measured.h) : el;
  const out: Record<string, unknown> = { id: el['id'], type, ...roundBox({ x: num(sized, 'x'), y: num(sized, 'y'), w: num(sized, 'w'), h: num(sized, 'h') }) };
  if (opts.z !== undefined) out['z'] = opts.z;
  const rot = num(el, 'rotation');
  if (rot) out['rotation'] = toDegrees(rot);
  if (typeof el['text'] === 'string' && el['text'] !== '') {
    const text = el['text'];
    const cut = opts.fullText !== true && text.length > TEXT_SHOWN;
    out['text'] = cut ? `${text.slice(0, TEXT_SHOWN)}…` : text;
    if (cut) out['textLength'] = text.length;
    if (measured?.fits === false) out['textFits'] = false;
  }
  out['stroke'] = style.stroke;
  if (style.fill !== 'transparent' || type === 'rect' || type === 'ellipse' || type === 'diamond' || type === 'note') out['fill'] = style.fill;
  if (type !== 'text' && type !== 'note' && type !== 'image') out['strokeWidth'] = r2(style.strokeWidth);
  if (style.dash !== 'solid') out['dash'] = style.dash;
  if (style.opacity !== 1) out['opacity'] = style.opacity;
  if (style.cornerRadius !== undefined && takesCornerRadius(type)) out['cornerRadius'] = Math.round(style.cornerRadius * 1000) / 1000;
  if (typeof el['text'] === 'string' || type === 'text') {
    out['fontSize'] = r2(style.fontSize);
    if (style.fontFamily !== 'sans') out['fontFamily'] = style.fontFamily;
    if (type === 'text' || type === 'note') out['textAlign'] = style.textAlign;
  }
  if (type === 'line') {
    const pts = worldPoints(el);
    const start = pts[0] ?? { x: 0, y: 0 };
    const end = pts[pts.length - 1] ?? start;
    out['start'] = [r2(start.x), r2(start.y)];
    out['end'] = [r2(end.x), r2(end.y)];
    if (pts.length >= 3) out['through'] = [r2(pts[1]!.x), r2(pts[1]!.y)];
    out['arrowStart'] = style.arrowStart;
    out['arrowEnd'] = style.arrowEnd;
  }
  if (type === 'path') {
    const pts = worldPoints(el);
    out['pointCount'] = pts.length;
    if (el['highlighter'] === true) out['highlighter'] = true;
    if (withPoints) {
      out['points'] = pts.map((p) => [r2(p.x), r2(p.y)]);
      const widths = widthsOf(el);
      if (widths) out['widths'] = widths.map((v) => Math.round(v * 1000) / 1000);
    }
  }
  if (type === 'image') {
    out['assetId'] = el['assetId'];
    if (typeof el['page'] === 'number') out['page'] = el['page'];
  }
  if (type === 'file') {
    out['assetId'] = el['assetId'];
    out['name'] = el['name'];
    out['mime'] = el['mime'];
    if (isFiniteNumber(el['size'])) out['size'] = el['size'];
  }
  if (type === 'graph') {
    for (const key of ['title', 'xLabel', 'yLabel']) if (typeof el[key] === 'string' && el[key] !== '') out[key] = el[key];
    if (measured?.equations) out['equations'] = measured.equations;
    else if (Array.isArray(el['curves'])) out['curveCount'] = el['curves'].length;
    if (measured?.problems) out['equationProblems'] = measured.problems;
    if (Array.isArray(el['params']) && el['params'].length > 0) out['sliders'] = el['params'];
    if (Array.isArray(el['points']) && el['points'].length > 0) out['points'] = el['points'];
    if (isRecord(el['window'])) out['window'] = el['window'];
  }
  if (typeof el['group'] === 'string') out['group'] = el['group'];
  if (el['locked'] === true) out['locked'] = true;
  return out;
}

// ---------------------------------------------------------------- parsing specs

/** A problem with one tool argument, said so that the caller can fix it. */
export class SpecError extends Error {}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** '#rgb' / '#rrggbb' / '#rrggbbaa' (lower case, #rgb expanded) or a name from COLOR_NAMES. */
export function parseColor(value: unknown, what: string): Color {
  if (typeof value !== 'string') throw new SpecError(`${what} must be a colour name or a hex colour like "#1971c2".`);
  const v = value.trim().toLowerCase();
  if (/^#[0-9a-f]{3}$/.test(v)) return `#${v[1]}${v[1]}${v[2]}${v[2]}${v[3]}${v[3]}`;
  if (/^#(?:[0-9a-f]{6}|[0-9a-f]{8})$/.test(v)) return v;
  const key = v.replace(/[\s_]+/g, '-');
  // Own names only: 'constructor' is no colour.
  if (Object.hasOwn(COLOR_NAMES, key)) return COLOR_NAMES[key]!;
  throw new SpecError(`${what}: "${value.slice(0, 40)}" is not a colour. Use a hex colour or one of: ${Object.keys(COLOR_NAMES).join(', ')}.`);
}

export function coordinate(value: unknown, what: string): number {
  if (!isFiniteNumber(value) || Math.abs(value) > MAX_COORD) throw new SpecError(`${what} must be a number.`);
  return value;
}

function size(value: unknown, what: string): number {
  if (!isFiniteNumber(value) || value < 0 || value > MAX_COORD) throw new SpecError(`${what} must be a number of at least 0.`);
  return value;
}

function positive(value: unknown, what: string): number {
  if (!isFiniteNumber(value) || value <= 0 || value > MAX_COORD) throw new SpecError(`${what} must be a number above 0.`);
  return value;
}

function oneOf<T extends string>(value: unknown, list: readonly T[], what: string): T {
  if (typeof value === 'string' && (list as readonly string[]).includes(value)) return value as T;
  throw new SpecError(`${what} must be one of: ${list.join(', ')}.`);
}

/** A point as [x, y] or { x, y }. */
export function point(value: unknown, what: string): Point {
  if (Array.isArray(value) && value.length === 2) return { x: coordinate(value[0], `${what}[0]`), y: coordinate(value[1], `${what}[1]`) };
  if (isRecord(value)) return { x: coordinate(value['x'], `${what}.x`), y: coordinate(value['y'], `${what}.y`) };
  throw new SpecError(`${what} must be a point [x, y].`);
}

export function pointList(value: unknown, what: string, min: number, max: number): Point[] {
  if (!Array.isArray(value) || value.length < min || value.length > max) {
    throw new SpecError(min === max ? `${what} must be a list of ${min} points.` : `${what} must be a list of ${min} to ${max} points [x, y].`);
  }
  return value.map((p, i) => point(p, `${what}[${i}]`));
}

function text(value: unknown, what: string): string {
  if (typeof value !== 'string') throw new SpecError(`${what} must be a string.`);
  if (value.length > MAX_TEXT) throw new SpecError(`${what} is longer than ${MAX_TEXT} characters.`);
  return value;
}

/** Style fields a spec or an update may name. */
export const STYLE_KEYS = ['stroke', 'fill', 'strokeWidth', 'dash', 'opacity', 'fontSize', 'fontFamily', 'textAlign', 'arrowStart', 'arrowEnd', 'cornerRadius'] as const;

/** The style fields `raw` names, checked. */
export function styleChanges(raw: Record<string, unknown>, what: string): Partial<Record<keyof Style, unknown>> {
  const out: Partial<Record<keyof Style, unknown>> = {};
  for (const key of STYLE_KEYS) {
    const v = raw[key];
    if (v === undefined) continue;
    const name = `${what}.${key}`;
    switch (key) {
      case 'stroke':
      case 'fill':
        out[key] = parseColor(v, name);
        break;
      case 'strokeWidth':
      case 'fontSize':
        out[key] = positive(v, name);
        break;
      case 'opacity':
        if (!isFiniteNumber(v) || v < 0 || v > 1) throw new SpecError(`${name} must be a number from 0 to 1.`);
        out[key] = v;
        break;
      case 'cornerRadius':
        if (!isFiniteNumber(v) || v < 0 || v > MAX_CORNER_RADIUS) {
          throw new SpecError(`${name} must be a number from 0 to ${MAX_CORNER_RADIUS} (a share of the shorter side).`);
        }
        out[key] = v;
        break;
      case 'dash':
        out[key] = oneOf(v, DASHES, name);
        break;
      case 'fontFamily':
        out[key] = oneOf(v, FAMILIES, name);
        break;
      case 'textAlign':
        out[key] = oneOf(v, ALIGNS, name);
        break;
      case 'arrowStart':
      case 'arrowEnd':
        out[key] = oneOf(v, HEADS, name);
        break;
    }
  }
  return out;
}

const GROUP_RE = /^[A-Za-z0-9_-]{1,64}$/;
const REF_RE = /^[A-Za-z0-9_.:-]{1,64}$/;

/** The fields of a graph a tool may give (the drawing process reads them: render/worker.ts graphContent). */
export const GRAPH_KEYS = ['title', 'xLabel', 'yLabel', 'equations', 'points', 'sliders', 'window', 'yawDeg', 'pitchDeg'] as const;
/** A new graph's size when none is given. */
export const GRAPH_SIZE = { w: 420, h: 320 } as const;

const SPEC_KEYS = new Set([
  'type', 'id', 'x', 'y', 'width', 'height', 'text', 'points', 'bend', 'through', 'connect', 'group', 'highlighter', 'rotation',
  ...GRAPH_KEYS,
  ...STYLE_KEYS,
]);

/** A rotation in degrees (clockwise on screen) as radians. */
function rotationOf(value: unknown, what: string): number {
  if (!isFiniteNumber(value) || Math.abs(value) > 36_000) throw new SpecError(`${what} must be a number of degrees (clockwise).`);
  return (value * Math.PI) / 180;
}

/** The graph fields `raw` names. */
function graphSpec(raw: Record<string, unknown>): Record<string, unknown> {
  const spec: Record<string, unknown> = {};
  for (const key of GRAPH_KEYS) if (raw[key] !== undefined) spec[key] = raw[key];
  return spec;
}

/** World points turned by `angle` about the middle of their bounding box. */
function turned(world: readonly Point[], angle: number): Point[] {
  if (!angle || world.length === 0) return [...world];
  const { box } = packPoints(world);
  const c = { x: box.x + box.w / 2, y: box.y + box.h / 2 };
  return world.map((p) => rotate(p, c, angle));
}

/** What add_elements reports for each element it made. */
export interface Created {
  readonly id: string;
  readonly ref?: string;
  readonly type: string;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  /** Only when the label is known not to fit inside its shape. */
  readonly textFits?: false;
}

/**
 * Builds the elements of an add_elements call, in order (later specs may
 * `connect` to earlier ones by their `id` reference, or to elements already on
 * the board by their real id). Throws SpecError naming the first bad spec.
 */
export function buildElements(specs: readonly unknown[], board: ReadonlyMap<string, El>, hooks: BuildHooks = ESTIMATE): { elements: El[]; created: Created[] } {
  const refs = new Map<string, El>();
  const groups = new Map<string, string>();
  const boardGroups = new Set<string>();
  for (const el of board.values()) if (typeof el['group'] === 'string') boardGroups.add(el['group']);
  const elements: El[] = [];
  const created: Created[] = [];
  specs.forEach((raw, index) => {
    const what = `elements[${index}]`;
    if (!isRecord(raw)) throw new SpecError(`${what} must be an object.`);
    const unknown = Object.keys(raw).filter((k) => !SPEC_KEYS.has(k));
    if (unknown.length > 0) throw new SpecError(`${what} has fields this tool does not know: ${unknown.join(', ')}.`);
    const kind = oneOf(raw['type'], KINDS, `${what}.type`);
    const ref = raw['id'];
    if (ref !== undefined && (typeof ref !== 'string' || !REF_RE.test(ref))) {
      throw new SpecError(`${what}.id must be a short name (letters, digits, _ - . :) to refer to this element later in the call.`);
    }
    if (typeof ref === 'string' && refs.has(ref)) throw new SpecError(`${what}.id "${ref}" is used twice in this call.`);
    const allowed = (keys: readonly string[]): void => {
      const extra = ['text', 'points', 'bend', 'through', 'connect', 'highlighter', 'width', 'height', 'x', 'y', ...GRAPH_KEYS].filter(
        (k) => raw[k] !== undefined && !keys.includes(k),
      );
      if (extra.length > 0) throw new SpecError(`${what}: a ${kind} does not take ${extra.join(', ')}.`);
    };
    if (raw['cornerRadius'] !== undefined && !takesCornerRadius(kind)) throw new SpecError(`${what}: a ${kind} does not take cornerRadius (only rect, diamond and note do).`);
    const style: Style = { ...styleFor(kind), ...(styleChanges(raw, what) as Partial<Style>) };
    let el: El;
    switch (kind) {
      case 'rect':
      case 'ellipse':
      case 'diamond':
      case 'note': {
        allowed(['x', 'y', 'width', 'height', 'text']);
        const x = coordinate(raw['x'], `${what}.x`);
        const y = coordinate(raw['y'], `${what}.y`);
        const fallback = kind === 'note' ? NOTE_SIZE : undefined;
        if (fallback === undefined && (raw['width'] === undefined || raw['height'] === undefined)) {
          throw new SpecError(`${what}: a ${kind} needs width and height.`);
        }
        const w = raw['width'] === undefined ? fallback! : size(raw['width'], `${what}.width`);
        const h = raw['height'] === undefined ? fallback! : size(raw['height'], `${what}.height`);
        el = shapeElement(kind, { x, y, w, h }, style, raw['text'] === undefined ? '' : text(raw['text'], `${what}.text`), hooks);
        break;
      }
      case 'graph': {
        allowed(['x', 'y', 'width', 'height', ...GRAPH_KEYS]);
        const x = coordinate(raw['x'], `${what}.x`);
        const y = coordinate(raw['y'], `${what}.y`);
        const w = raw['width'] === undefined ? GRAPH_SIZE.w : positive(raw['width'], `${what}.width`);
        const h = raw['height'] === undefined ? GRAPH_SIZE.h : positive(raw['height'], `${what}.height`);
        el = graphElement({ x, y, w, h }, hooks.graph(null, graphSpec(raw), what), style);
        break;
      }
      case 'text': {
        allowed(['x', 'y', 'text']);
        const value = text(raw['text'], `${what}.text`);
        if (value.trim() === '') throw new SpecError(`${what}.text must not be empty.`);
        el = textElement({ x: coordinate(raw['x'], `${what}.x`), y: coordinate(raw['y'], `${what}.y`) }, value, style, hooks);
        break;
      }
      case 'path':
      case 'highlighter': {
        allowed(['points', 'highlighter']);
        if (raw['highlighter'] !== undefined && typeof raw['highlighter'] !== 'boolean') throw new SpecError(`${what}.highlighter must be true or false.`);
        const highlighter = kind === 'highlighter' || raw['highlighter'] === true;
        const pathStyle = highlighter && kind === 'path' ? { ...styleFor('highlighter'), ...(styleChanges(raw, what) as Partial<Style>) } : style;
        const finalStyle = highlighter && pathStyle.stroke === 'ink' ? { ...pathStyle, stroke: HIGHLIGHTER_DEFAULT_COLOR } : pathStyle;
        el = pathElement(pointList(raw['points'], `${what}.points`, 1, MAX_PATH_POINTS), finalStyle, highlighter);
        break;
      }
      case 'line':
      case 'arrow': {
        allowed(['points', 'bend', 'through', 'connect']);
        // A line carries no rotation of its own (core/types.ts): its points are turned.
        const angle = raw['rotation'] === undefined ? 0 : rotationOf(raw['rotation'], `${what}.rotation`);
        el = lineElement(turned(linePoints(raw, what, style, refs, board), angle), style);
        break;
      }
    }
    if (raw['rotation'] !== undefined && el['type'] !== 'line') el = { ...el, rotation: rotationOf(raw['rotation'], `${what}.rotation`) };
    const group = raw['group'];
    if (group !== undefined) {
      if (typeof group !== 'string' || !GROUP_RE.test(group)) throw new SpecError(`${what}.group must be a short name (letters, digits, _ and -).`);
      let id = boardGroups.has(group) ? group : groups.get(group);
      if (id === undefined) groups.set(group, (id = newElementId()));
      el = { ...el, group: id };
    }
    if (typeof ref === 'string') refs.set(ref, el);
    elements.push(el);
    created.push({
      id: el['id'] as string,
      ...(typeof ref === 'string' ? { ref } : {}),
      type: el['type'] as string,
      ...roundBox({ x: num(el, 'x'), y: num(el, 'y'), w: num(el, 'w'), h: num(el, 'h') }),
      ...(hooks.fits(el) === false ? { textFits: false } : {}),
    });
  });
  return { elements, created };
}

/** The world points of a line spec: given, or from the edges of two elements' boxes; then bent. */
function linePoints(raw: Record<string, unknown>, what: string, style: Style, refs: ReadonlyMap<string, El>, board: ReadonlyMap<string, El>): Point[] {
  let start: Point;
  let end: Point;
  let through: Point | null = null;
  const connect = raw['connect'];
  if (connect !== undefined) {
    if (raw['points'] !== undefined) throw new SpecError(`${what}: give either points or connect, not both.`);
    if (!isRecord(connect) || typeof connect['from'] !== 'string' || typeof connect['to'] !== 'string') {
      throw new SpecError(`${what}.connect must be { "from": <id>, "to": <id> }.`);
    }
    const find = (key: 'from' | 'to'): El => {
      const name = connect[key] as string;
      const el = refs.get(name) ?? board.get(name);
      if (!el) throw new SpecError(`${what}.connect.${key}: no element "${name.slice(0, 64)}" earlier in this call or on the board.`);
      return el;
    };
    const a = find('from');
    const b = find('to');
    if (a === b) throw new SpecError(`${what}.connect must name two different elements.`);
    const ca = centre(a);
    const cb = centre(b);
    const gap = 2 * style.strokeWidth;
    start = edgePoint(a, cb, gap);
    end = edgePoint(b, ca, gap);
  } else {
    const pts = pointList(raw['points'], `${what}.points`, 2, 3);
    start = pts[0]!;
    end = pts[pts.length - 1]!;
    if (pts.length === 3) through = pts[1]!;
  }
  if (raw['through'] !== undefined) {
    if (through !== null || raw['bend'] !== undefined) throw new SpecError(`${what}: give one of a third point, through and bend.`);
    through = point(raw['through'], `${what}.through`);
  }
  if (raw['bend'] !== undefined) {
    if (through !== null) throw new SpecError(`${what}: give one of a third point, through and bend.`);
    const bend = coordinate(raw['bend'], `${what}.bend`);
    const dx = end.x - start.x;
    const dy = end.y - start.y;
    const len = Math.hypot(dx, dy);
    if (bend !== 0 && len > 0) {
      // Positive bends to the right of the direction of travel, as seen on screen (y down).
      through = { x: (start.x + end.x) / 2 + (-dy / len) * bend, y: (start.y + end.y) / 2 + (dx / len) * bend };
    }
  }
  return through ? [start, through, end] : [start, end];
}

function centre(el: El): Point {
  return { x: num(el, 'x') + num(el, 'w') / 2, y: num(el, 'y') + num(el, 'h') / 2 };
}

/** Where the ray from the element's centre towards `toward` leaves its outline, `gap` further on. */
export function edgePoint(el: El, toward: Point, gap: number): Point {
  const c = centre(el);
  const dx = toward.x - c.x;
  const dy = toward.y - c.y;
  const len = Math.hypot(dx, dy);
  if (!(len > 0)) return c;
  const rot = num(el, 'rotation');
  // Into the element's own frame (the distance along the ray does not change).
  const lx = rot ? dx * Math.cos(-rot) - dy * Math.sin(-rot) : dx;
  const ly = rot ? dx * Math.sin(-rot) + dy * Math.cos(-rot) : dy;
  const hw = num(el, 'w') / 2;
  const hh = num(el, 'h') / 2;
  const ux = Math.abs(lx / len);
  const uy = Math.abs(ly / len);
  let t: number;
  switch (el['type']) {
    case 'ellipse':
      t = hw > 0 && hh > 0 ? 1 / Math.sqrt((ux / hw) ** 2 + (uy / hh) ** 2) : 0;
      break;
    case 'diamond':
      t = hw > 0 && hh > 0 ? 1 / (ux / hw + uy / hh) : 0;
      break;
    default:
      t = Math.min(ux > 0 ? hw / ux : Infinity, uy > 0 ? hh / uy : Infinity);
      if (!Number.isFinite(t)) t = 0;
  }
  const along = Math.min(t + gap, len / 2);
  return { x: c.x + (dx / len) * along, y: c.y + (dy / len) * along };
}

// ---------------------------------------------------------------- updates

const UPDATE_KEYS = new Set(['id', 'x', 'y', 'width', 'height', 'text', 'points', 'group', 'locked', 'rotation', ...GRAPH_KEYS, ...STYLE_KEYS]);

/** One 'set': only the named fields, plus what the live rules require alongside (protocol-live.ts 'set'). */
export interface Planned {
  readonly id: string;
  readonly props: Record<string, unknown>;
  readonly unset: string[];
  /** The element as it will be, for the reply. */
  readonly after: El;
}

/**
 * Plans the change of one stored element. Geometry: a sender that changes any
 * of x, y, w, h, rotation, points, widths sends all of those the element has;
 * one that changes text sends w and h too. Widths belong to the points: a path
 * given another number of points loses them.
 */
export function planUpdate(el: El, raw: Record<string, unknown>, what: string, hooks: BuildHooks = ESTIMATE): Planned {
  const unknown = Object.keys(raw).filter((k) => !UPDATE_KEYS.has(k));
  if (unknown.length > 0) throw new SpecError(`${what} has fields this tool does not know: ${unknown.join(', ')}.`);
  const type = String(el['type']);
  const id = el['id'] as string;
  const hasText = typeof el['text'] === 'string';
  const hasPoints = type === 'line' || type === 'path';
  const isGraph = type === 'graph';
  const graphKeys = GRAPH_KEYS.filter((k) => raw[k] !== undefined && !(k === 'points' && !isGraph));
  if (!isGraph && graphKeys.length > 0) throw new SpecError(`${what}: a ${type} does not take ${graphKeys.join(', ')} (only a graph does).`);
  const props: Record<string, unknown> = {};
  const unset: string[] = [];
  let next: Record<string, unknown> = { ...el };

  if (raw['cornerRadius'] !== undefined && !takesCornerRadius(type)) throw new SpecError(`${what}: a ${type} does not take cornerRadius (only rect, diamond and note do).`);
  const style = styleChanges(raw, what);
  if (Object.keys(style).length > 0) {
    props['style'] = style;
    next['style'] = { ...styleOf(el), ...style };
  }
  if (raw['text'] !== undefined) {
    if (!hasText) throw new SpecError(`${what}: a ${type} has no text.`);
    next['text'] = text(raw['text'], `${what}.text`);
    if (type === 'text' && String(next['text']).trim() === '') throw new SpecError(`${what}.text must not be empty (delete the element instead).`);
    props['text'] = next['text'];
  }
  const moves = ['x', 'y', 'width', 'height'].some((k) => raw[k] !== undefined);
  if (moves && type === 'text' && (raw['width'] !== undefined || raw['height'] !== undefined)) {
    throw new SpecError(`${what}: the size of text follows from its text and fontSize; change those instead.`);
  }
  if (isGraph && graphKeys.length > 0) {
    const content = hooks.graph(el, graphSpec(raw), what);
    Object.assign(props, content);
    next = { ...next, ...content };
  }
  if (raw['points'] !== undefined && !isGraph) {
    if (!hasPoints) throw new SpecError(`${what}: a ${type} has no points.`);
    if (moves) throw new SpecError(`${what}: give either points or x / y / width / height, not both.`);
    const pts = type === 'line' ? pointList(raw['points'], `${what}.points`, 2, 3) : pointList(raw['points'], `${what}.points`, 1, MAX_PATH_POINTS);
    const { box, points } = packPoints(pts);
    next = { ...next, ...box, rotation: 0, points };
  } else if (moves) {
    const x = raw['x'] === undefined ? num(el, 'x') : coordinate(raw['x'], `${what}.x`);
    const y = raw['y'] === undefined ? num(el, 'y') : coordinate(raw['y'], `${what}.y`);
    const w = raw['width'] === undefined ? num(el, 'w') : size(raw['width'], `${what}.width`);
    const h = raw['height'] === undefined ? num(el, 'h') : size(raw['height'], `${what}.height`);
    next = { ...next, x, y, w, h };
    if (hasPoints) {
      const ow = num(el, 'w');
      const oh = num(el, 'h');
      const pts = pointsOf(el);
      next['points'] = pts.map((v, i) => (i % 2 === 0 ? (ow > 0 ? (v * w) / ow : v) : oh > 0 ? (v * h) / oh : v));
    }
  }
  let turns = false;
  if (raw['rotation'] !== undefined) {
    const angle = rotationOf(raw['rotation'], `${what}.rotation`);
    turns = true;
    if (type === 'line') {
      // A line carries no rotation of its own: its points are turned by this much.
      const { box, points } = packPoints(turned(worldPoints(next), angle));
      next = { ...next, ...box, rotation: 0, points };
    } else next = { ...next, rotation: angle };
  }
  const relaid = hasText ? hooks.relayout(next) : next;
  const geometryChanged =
    moves || turns || (raw['points'] !== undefined && !isGraph) || relaid['w'] !== el['w'] || relaid['h'] !== el['h'] || relaid['x'] !== el['x'] || relaid['y'] !== el['y'];
  next = relaid;
  if (geometryChanged) {
    for (const key of ['x', 'y', 'w', 'h', 'rotation', ...(hasPoints ? ['points'] : [])]) props[key] = next[key];
    const widths = widthsOf(next);
    if (widths) props['widths'] = next['widths'] = widths;
    else if (Object.hasOwn(next, 'widths')) {
      unset.push('widths');
      delete next['widths'];
    }
  }
  if (props['text'] !== undefined) {
    props['w'] = next['w'];
    props['h'] = next['h'];
  }
  if (raw['group'] !== undefined) {
    const group = raw['group'];
    if (group === null) {
      unset.push('group');
      delete next['group'];
    } else if (typeof group === 'string' && GROUP_RE.test(group)) {
      props['group'] = group;
      next['group'] = group;
    } else throw new SpecError(`${what}.group must be a short name (letters, digits, _ and -) or null to ungroup.`);
  }
  if (raw['locked'] !== undefined) {
    if (typeof raw['locked'] !== 'boolean') throw new SpecError(`${what}.locked must be true or false.`);
    // core/types.ts: absent = not locked.
    if (raw['locked']) {
      props['locked'] = true;
      next['locked'] = true;
    } else {
      unset.push('locked');
      delete next['locked'];
    }
  }
  if (Object.keys(props).length === 0 && unset.length === 0) throw new SpecError(`${what} names nothing to change.`);
  return { id, props, unset, after: next };
}

// ---------------------------------------------------------------- moving and copying

/** The 'set' that moves an element by (dx, dy): all the geometry it has, as the live rules ask. */
export function planMove(el: El, dx: number, dy: number): Planned {
  const next: Record<string, unknown> = { ...el, x: num(el, 'x') + dx, y: num(el, 'y') + dy };
  const props: Record<string, unknown> = { x: next['x'], y: next['y'], w: num(el, 'w'), h: num(el, 'h'), rotation: num(el, 'rotation') };
  if (el['type'] === 'line' || el['type'] === 'path') props['points'] = pointsOf(el);
  const widths = widthsOf(el);
  if (widths) props['widths'] = widths;
  return { id: el['id'] as string, props, unset: [], after: next };
}

/**
 * Copies of `els` (in their order) moved by (dx, dy): new ids, and elements
 * that shared a group share a new one. Copies are never locked
 * (core/elements.ts cloneElements).
 */
export function copyElements(els: readonly El[], dx: number, dy: number): El[] {
  const groups = new Map<string, string>();
  return els.map((el) => {
    const { locked: _locked, ...rest } = el as Record<string, unknown>;
    const copy: Record<string, unknown> = { ...rest, id: newElementId(), x: num(el, 'x') + dx, y: num(el, 'y') + dy };
    if (typeof el['group'] === 'string') {
      let id = groups.get(el['group']);
      if (id === undefined) groups.set(el['group'], (id = newElementId()));
      copy['group'] = id;
    }
    return copy;
  });
}
