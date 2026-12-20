/**
 * export_svg (mcp-tools.ts): an SVG picture of a board, drawn here without a
 * browser. It follows the client's canvas renderer (src/render/renderer.ts)
 * in the light theme: rounded rectangles (radius min(8% of the shorter side,
 * 12 x stroke width)), notes as filled cards with dark text, labels wrapped
 * and centred in their shapes, lines as quadratic curves with the same
 * arrowheads, freehand paths smoothed through their segment midpoints,
 * highlighters translucent, dashes as [4w, 3w] and dots as [0.1w, 2.2w].
 * Text uses the system font stacks and the client's line height; formulas
 * appear as their source. Images, PDF pages, files and graphs are drawn as
 * labelled placeholders (their bytes stay on the server).
 *
 * The frame is the content's bounds grown by 4% of its longer side, like the
 * app's automatic export crop (src/io/export.ts autoCrop).
 */
import {
  aabb,
  boxCornerRadius,
  diamondFillets,
  labelInset,
  labelPadding,
  layoutText,
  num,
  pointsOf,
  styleOf,
  unionBoxes,
  worldPoints,
  type Box,
  type El,
  type Fillet,
  type Style,
} from './mcp-elements.ts';

const INK = '#1b1b1f';
const BACKGROUND = '#ffffff';
const NOTE_TEXT = '#1b1b1f';
const DARK_INK = '#ececf1';
const PLACEHOLDER = '#868e96';
const FONTS: Readonly<Record<string, string>> = {
  sans: 'system-ui, -apple-system, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif',
  serif: 'Georgia, "Times New Roman", Times, serif',
  mono: 'ui-monospace, SFMono-Regular, Menlo, Consolas, "Liberation Mono", monospace',
};
/** The font stack of a stored fontFamily: any string may be stored, and 'toString' is no family. */
const fontStack = (family: string): string => (Object.hasOwn(FONTS, family) ? FONTS[family]! : FONTS['sans']!);
const PADDING = 0.04;
const HEX = /^#(?:[0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i;

const esc = (s: string): string =>
  // Characters XML 1.0 cannot hold at all are dropped.
  s
    .replace(/[^\t\n\r\u0020-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/gu, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');

/** Numbers short and plain (no exponents in attributes). */
function n(v: number): string {
  if (!Number.isFinite(v)) return '0';
  const r = Math.round(v * 100) / 100;
  return Math.abs(r) < 1e-9 ? '0' : String(r);
}

function color(c: unknown): string {
  if (typeof c !== 'string') return INK;
  if (c === 'transparent') return 'none';
  if (c === 'ink') return INK;
  return HEX.test(c) ? c : INK;
}

function lightness(hex: string): number {
  const m = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})/i.exec(hex);
  if (!m) return 0;
  return (0.299 * parseInt(m[1]!, 16) + 0.587 * parseInt(m[2]!, 16) + 0.114 * parseInt(m[3]!, 16)) / 255;
}

/** renderer.ts textColor() in the light theme. */
function textColor(el: El, style: Style): string {
  if (el['type'] === 'note') return NOTE_TEXT;
  const c = color(style.stroke);
  if (c === 'none') return INK;
  if (style.stroke === 'ink' && el['type'] !== 'text') {
    const fill = color(style.fill);
    if (fill !== 'none' && Math.abs(lightness(fill) - lightness(INK)) < 0.4) return lightness(fill) > 0.5 ? NOTE_TEXT : DARK_INK;
  }
  return c;
}

function dashArray(style: Style, lw: number): string {
  if (style.dash === 'dashed') return ` stroke-dasharray="${n(4 * lw)} ${n(3 * lw)}"`;
  if (style.dash === 'dotted') return ` stroke-dasharray="${n(0.1 * lw)} ${n(2.2 * lw)}"`;
  return '';
}

function strokeAttrs(style: Style, solid = false): string {
  const c = color(style.stroke);
  const lw = style.strokeWidth > 0 ? style.strokeWidth : 0;
  if (c === 'none' || lw <= 0) return ' stroke="none"';
  return ` stroke="${c}" stroke-width="${n(lw)}" stroke-linecap="round" stroke-linejoin="round"${solid ? '' : dashArray(style, lw)}`;
}

/** Lines of a text block at (left, top) of the element's box, aligned in `width`. */
function textBlock(
  lines: readonly string[],
  style: Style,
  left: number,
  top: number,
  width: number,
  lineHeight: number,
  align: string,
  fill: string,
): string {
  const anchor = align === 'center' ? 'middle' : align === 'right' ? 'end' : 'start';
  const x = align === 'center' ? left + width / 2 : align === 'right' ? left + width : left;
  const tspans = lines
    .map((line, i) => (line === '' ? '' : `<tspan x="${n(x)}" y="${n(top + lineHeight * (i + 0.5))}">${esc(line)}</tspan>`))
    .join('');
  if (tspans === '') return '';
  return (
    `<text font-family="${esc(fontStack(style.fontFamily))}" font-size="${n(style.fontSize)}" fill="${fill}"` +
    ` text-anchor="${anchor}" dominant-baseline="central" xml:space="preserve">${tspans}</text>`
  );
}

function roundRect(x: number, y: number, w: number, h: number, r: number): string {
  const rr = Math.max(0, Math.min(r, w / 2, h / 2));
  return `x="${n(x)}" y="${n(y)}" width="${n(w)}" height="${n(h)}"${rr > 0 ? ` rx="${n(rr)}"` : ''}`;
}

/** A diamond with rounded corners (box at x, y) as SVG path data: each corner an arc, straight edges between. */
function roundedDiamond(x: number, y: number, fillets: readonly Fillet[]): string {
  const at = (c: Fillet, t: number): string => `${n(x + c.cx + c.r * Math.cos(t))} ${n(y + c.cy + c.r * Math.sin(t))}`;
  let d = '';
  for (const c of fillets) {
    d += `${d === '' ? 'M' : ' L'} ${at(c, c.from)} A ${n(c.r)} ${n(c.r)} 0 0 1 ${at(c, c.to)}`;
  }
  return `${d} Z`;
}

function shape(el: El, style: Style): string {
  const type = el['type'];
  const x = num(el, 'x');
  const y = num(el, 'y');
  const w = num(el, 'w');
  const h = num(el, 'h');
  const fill = color(style.fill);
  const stroke = type === 'note' ? ' stroke="none"' : strokeAttrs(style);
  let out: string;
  switch (type) {
    case 'rect':
    case 'note':
      out = `<rect ${roundRect(x, y, w, h, boxCornerRadius(type, w, h, style))} fill="${fill}"${stroke}/>`;
      break;
    case 'ellipse':
      out = `<ellipse cx="${n(x + w / 2)}" cy="${n(y + h / 2)}" rx="${n(w / 2)}" ry="${n(h / 2)}" fill="${fill}"${stroke}/>`;
      break;
    default: {
      const fillets = diamondFillets(w, h, style.cornerRadius ?? 0);
      out = fillets
        ? `<path d="${roundedDiamond(x, y, fillets)}" fill="${fill}"${stroke}/>`
        : `<polygon points="${n(x + w / 2)},${n(y)} ${n(x + w)},${n(y + h / 2)} ${n(x + w / 2)},${n(y + h)} ${n(x)},${n(y + h / 2)}" fill="${fill}"${stroke}/>`;
    }
  }
  const label = typeof el['text'] === 'string' ? el['text'] : '';
  if (label === '') return out;
  const pad = labelPadding(style);
  // Clear of rounded corners (0 without cornerRadius), as the client's renderer.
  const side = pad + labelInset(type, w, h, style);
  const inner = Math.max(0, w - 2 * side);
  const layout = layoutText(label, style, inner);
  const isNote = type === 'note';
  const top = y + (isNote ? pad : (h - layout.height) / 2);
  return out + textBlock(layout.lines, style, x + side, top, inner, layout.lineHeight, isNote ? style.textAlign : 'center', textColor(el, style));
}

function textElement(el: El, style: Style): string {
  const layout = layoutText(typeof el['text'] === 'string' ? el['text'] : '', style, null);
  return textBlock(layout.lines, style, num(el, 'x'), num(el, 'y'), Math.max(num(el, 'w'), layout.width), layout.lineHeight, style.textAlign, textColor(el, style));
}

function pathElement(el: El, style: Style): string {
  const c = color(style.stroke);
  const lw = style.strokeWidth;
  if (c === 'none' || !(lw > 0)) return '';
  const pts = worldPoints(el);
  if (pts.length === 0) return '';
  const highlight = el['highlighter'] === true ? ' opacity="0.5" style="mix-blend-mode:multiply"' : '';
  const same = pts.every((p) => p.x === pts[0]!.x && p.y === pts[0]!.y);
  if (same) return `<circle cx="${n(pts[0]!.x)}" cy="${n(pts[0]!.y)}" r="${n(lw / 2)}" fill="${c}"${highlight}/>`;
  let d = `M${n(pts[0]!.x)} ${n(pts[0]!.y)}`;
  if (pts.length === 2) d += `L${n(pts[1]!.x)} ${n(pts[1]!.y)}`;
  else {
    d += `L${n((pts[0]!.x + pts[1]!.x) / 2)} ${n((pts[0]!.y + pts[1]!.y) / 2)}`;
    for (let i = 1; i < pts.length - 1; i++) {
      d += `Q${n(pts[i]!.x)} ${n(pts[i]!.y)} ${n((pts[i]!.x + pts[i + 1]!.x) / 2)} ${n((pts[i]!.y + pts[i + 1]!.y) / 2)}`;
    }
    d += `L${n(pts[pts.length - 1]!.x)} ${n(pts[pts.length - 1]!.y)}`;
  }
  const solid = el['highlighter'] === true;
  return `<path d="${d}" fill="none"${strokeAttrs(style, solid)}${highlight}/>`;
}

/** renderer.ts drawLineElement at zoom 1. */
function lineElement(el: El, style: Style): string {
  const c = color(style.stroke);
  const lw = style.strokeWidth;
  if (c === 'none' || !(lw > 0)) return '';
  const pts = worldPoints(el);
  if (pts.length < 2) return '';
  const s = pts[0]!;
  const e = pts[pts.length - 1]!;
  const mid = pts.length >= 3 ? pts[1]! : null;
  let cx = (s.x + e.x) / 2;
  let cy = (s.y + e.y) / 2;
  if (mid) {
    cx = 2 * mid.x - cx;
    cy = 2 * mid.y - cy;
  }
  const chord = Math.hypot(e.x - s.x, e.y - s.y);
  const headLen = Math.min(5.5 * lw, Math.max(0.5 * chord, 2 * lw));
  const dir = (ax: number, ay: number, bx: number, by: number, fx: number, fy: number): [number, number] | null => {
    let dx = ax - bx;
    let dy = ay - by;
    let len = Math.hypot(dx, dy);
    if (!(len > 0)) {
      dx = ax - fx;
      dy = ay - fy;
      len = Math.hypot(dx, dy);
    }
    return len > 0 ? [dx / len, dy / len] : null;
  };
  const shaft = mid ? `M${n(s.x)} ${n(s.y)}Q${n(cx)} ${n(cy)} ${n(e.x)} ${n(e.y)}` : `M${n(s.x)} ${n(s.y)}L${n(e.x)} ${n(e.y)}`;
  let open = '';
  let filled = '';
  const head = (kind: string, tx: number, ty: number, d: [number, number] | null): void => {
    if (kind === 'none' || !d) return;
    const [dx, dy] = d;
    if (kind === 'dot') {
      const r = Math.max(headLen * 0.38, lw * 0.9);
      filled += `<circle cx="${n(tx)}" cy="${n(ty)}" r="${n(r)}" fill="${c}"/>`;
      return;
    }
    const angle = kind === 'triangle' ? 0.42 : 0.5;
    const ca = Math.cos(angle);
    const sa = Math.sin(angle);
    const w1x = tx - headLen * (dx * ca - dy * sa);
    const w1y = ty - headLen * (dy * ca + dx * sa);
    const w2x = tx - headLen * (dx * ca + dy * sa);
    const w2y = ty - headLen * (dy * ca - dx * sa);
    if (kind === 'triangle') {
      filled += `<polygon points="${n(tx)},${n(ty)} ${n(w1x)},${n(w1y)} ${n(w2x)},${n(w2y)}" fill="${c}"${strokeAttrs(style, true)}/>`;
    } else open += `M${n(w1x)} ${n(w1y)}L${n(tx)} ${n(ty)}L${n(w2x)} ${n(w2y)}`;
  };
  head(style.arrowStart, s.x, s.y, dir(s.x, s.y, cx, cy, e.x, e.y));
  head(style.arrowEnd, e.x, e.y, dir(e.x, e.y, cx, cy, s.x, s.y));
  let out = `<path d="${shaft}" fill="none"${strokeAttrs(style)}/>`;
  if (open) out += `<path d="${open}" fill="none"${strokeAttrs(style, true)}/>`;
  return out + filled;
}

function placeholder(el: El, label: string): string {
  const x = num(el, 'x');
  const y = num(el, 'y');
  const w = num(el, 'w');
  const h = num(el, 'h');
  const fs = Math.max(1, Math.min(14, w / 8, h / 3));
  const box = `<rect x="${n(x)}" y="${n(y)}" width="${n(w)}" height="${n(h)}" fill="#f1f3f5" stroke="${PLACEHOLDER}" stroke-width="${n(Math.max(0.5, Math.min(w, h) / 200))}" stroke-dasharray="${n(fs / 2)} ${n(fs / 3)}"/>`;
  const text =
    `<text x="${n(x + w / 2)}" y="${n(y + h / 2)}" font-family="${esc(fontStack('sans'))}" font-size="${n(fs)}" fill="${PLACEHOLDER}"` +
    ` text-anchor="middle" dominant-baseline="central">${esc(label)}</text>`;
  return box + text;
}

function element(el: El): string {
  const style = styleOf(el);
  let body: string;
  switch (el['type']) {
    case 'rect':
    case 'ellipse':
    case 'diamond':
    case 'note':
      body = shape(el, style);
      break;
    case 'text':
      body = textElement(el, style);
      break;
    case 'path':
      body = pathElement(el, style);
      break;
    case 'line':
      body = lineElement(el, style);
      break;
    case 'image':
      body = placeholder(el, typeof el['page'] === 'number' ? `PDF page ${el['page']}` : 'Image');
      break;
    case 'file':
      body = placeholder(el, typeof el['name'] === 'string' ? el['name'].slice(0, 80) : 'File');
      break;
    case 'graph':
      body = placeholder(el, typeof el['title'] === 'string' && el['title'] !== '' ? `Graph: ${el['title'].slice(0, 80)}` : 'Graph');
      break;
    default:
      return '';
  }
  if (body === '') return '';
  const rot = el['type'] === 'line' ? 0 : num(el, 'rotation');
  const attrs: string[] = [];
  if (rot) attrs.push(`transform="rotate(${n((rot * 180) / Math.PI)} ${n(num(el, 'x') + num(el, 'w') / 2)} ${n(num(el, 'y') + num(el, 'h') / 2)})"`);
  if (style.opacity < 1) attrs.push(`opacity="${n(Math.max(0, style.opacity))}"`);
  return attrs.length > 0 ? `<g ${attrs.join(' ')}>${body}</g>` : body;
}

/** How far strokes and arrowheads reach past an element's box. */
function reach(el: El): number {
  const style = styleOf(el);
  const lw = style.strokeWidth > 0 ? style.strokeWidth : 0;
  return el['type'] === 'line' ? lw * 5 : lw;
}

export interface Svg {
  readonly svg: string;
  /** The board area shown, in board units (also the picture's size in px). */
  readonly frame: Box;
}

/** The SVG of the elements (bottom to top). An empty board gives a small blank picture. */
export function boardSvg(elements: readonly El[], title: string): Svg {
  const boxes = elements.map((el) => {
    const b = aabb(el);
    const r = reach(el);
    return { x: b.x - r, y: b.y - r, w: b.w + 2 * r, h: b.h + 2 * r };
  });
  const bounds = unionBoxes(boxes) ?? { x: 0, y: 0, w: 100, h: 100 };
  const pad = Math.max(bounds.w, bounds.h, 1) * PADDING;
  const frame = { x: bounds.x - pad, y: bounds.y - pad, w: Math.max(1, bounds.w + 2 * pad), h: Math.max(1, bounds.h + 2 * pad) };
  const parts = [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${n(frame.x)} ${n(frame.y)} ${n(frame.w)} ${n(frame.h)}" width="${n(frame.w)}" height="${n(frame.h)}">`,
    `<title>${esc(title)}</title>`,
    `<rect x="${n(frame.x)}" y="${n(frame.y)}" width="${n(frame.w)}" height="${n(frame.h)}" fill="${BACKGROUND}"/>`,
  ];
  for (const el of elements) {
    if (pointsOf(el).length === 0 && (el['type'] === 'line' || el['type'] === 'path')) continue;
    parts.push(element(el));
  }
  parts.push('</svg>');
  return { svg: parts.join('\n'), frame };
}
