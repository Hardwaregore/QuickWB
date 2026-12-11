/**
 * Draws elements onto ANY 2D canvas context. Used by the on-screen Board and
 * by export. Owner: renderer agent.
 *
 * PRECISION RULE (infinite zoom): do NOT put world coordinates or the camera
 * into the canvas transform. Canvas matrices and path coordinates are float32
 * and Skia uses absolute tolerances, which breaks at extreme zooms. Instead:
 *  - Convert geometry to SCREEN px in JS (float64) and draw with the base
 *    transform (pixelRatio scale only).
 *  - Line widths, dash patterns, arrowheads, corner radii = world * camera.z.
 *  - Cull elements whose renderBounds do not intersect the visible rect.
 *  - Clip very large geometry in JS before handing it to the canvas: when a
 *    polyline / polygon has coordinates beyond +-1e5 px, clip it against the
 *    viewport expanded by a margin (Liang-Barsky per segment for open
 *    strokes, Sutherland-Hodgman for filled polygons). Ellipses/curves: adapt
 *    the flattening so the visible part stays smooth (subdivide only segments
 *    whose bounds intersect the viewport until the chord error is < 0.25 px).
 *  - Cap screen line widths at 1e5 px.
 *  - Text and images: use ctx.setTransform with the element's screen-space
 *    matrix (scale = fontSize * z / REF_FONT_PX for text, drawn at
 *    REF_FONT_PX). Skip text smaller than ~1.5 screen px tall (draw nothing or
 *    a faint bar per line). For images zoomed far in, draw only the visible
 *    source sub-rectangle when the element is unrotated.
 */
import { visibleWorldRect } from '../core/camera';
import { NOTE_TEXT_COLOR, REF_FONT_PX, THEMES } from '../core/constants';
import { lineEnds, renderBounds } from '../core/elements';
import { rectsIntersect } from '../core/geometry';
import { fontCss, fontStack, labelPadding, layoutText, type TextLayout } from '../core/text';
import type {
  Camera,
  Color,
  FileElement,
  FontFamily,
  ImageElement,
  LineElement,
  PathElement,
  Rect,
  ShapeElement,
  TextAlign,
  TextElement,
  ThemeName,
  Viewport,
  WBElement,
} from '../core/types';
import { type Box, CLIP_LIMIT, boxIntersects } from './clip';
import type { ImageCache } from './images';
import { PathBuilder, fillPath, strokePath, viewBox } from './path';

export type Ctx2D = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;

export interface RenderOptions {
  readonly theme: ThemeName;
  /** Device px per CSS px. The context must NOT be pre-scaled; the renderer applies it. */
  readonly pixelRatio: number;
  readonly images: ImageCache;
  /** Id of the element whose label is being edited (its text is not drawn), or null. */
  readonly editingId?: string | null;
  /** Ids drawn at reduced opacity (eraser preview). */
  readonly faded?: ReadonlySet<string>;
}

/** Theme tokens for chrome-like board content (file cards, placeholders); mirror styles.css. */
const CARD = {
  light: { surface: '#ffffff', border: '#e3e4e8', ink2: '#5c5f66', tint: '#f3f4f6', placeholder: '#f1f2f4', icon: '#a3a6af' },
  dark: { surface: '#232328', border: '#36363d', ink2: '#a3a6af', tint: '#2e2e35', placeholder: '#26262b', icon: '#6b6e77' },
} as const;

const MAX_LINE_WIDTH = 1e5;
/** Text below this many screen px (font size) is drawn as faint bars. */
const MIN_TEXT_PX = 1.5;
const HEX = /^#(?:[0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i;

const finite = (n: number, fallback = 0): number => (Number.isFinite(n) ? n : fallback);
const clamp01 = (n: number): number => (Number.isFinite(n) ? Math.min(1, Math.max(0, n)) : 1);

/** Resolve a Color to a CSS colour string for the theme ('ink' -> theme ink). 'transparent' -> 'transparent'. */
export function resolveColor(color: Color, theme: ThemeName): string {
  const t = THEMES[theme] ?? THEMES.light;
  if (color === 'transparent') return 'transparent';
  if (color === 'ink') return t.ink;
  // Untrusted data: anything that is not a plain hex colour falls back to ink.
  return typeof color === 'string' && HEX.test(color) ? color : t.ink;
}

/** Perceived lightness 0..1 of a '#rrggbb[aa]' colour (alpha ignored). */
function lightness(hex: string): number {
  const m = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})/i.exec(hex);
  if (!m) return 0;
  return (0.299 * parseInt(m[1], 16) + 0.587 * parseInt(m[2], 16) + 0.114 * parseInt(m[3], 16)) / 255;
}

/**
 * Colour of an element's text. Notes are always dark; 'ink' text on a light
 * shape fill (the pastel presets) stays dark in the dark theme so it remains
 * readable; a transparent stroke falls back to ink.
 */
export function textColor(el: WBElement, theme: ThemeName): string {
  if (el.type === 'note') return NOTE_TEXT_COLOR;
  const ink = (THEMES[theme] ?? THEMES.light).ink;
  const color = resolveColor(el.style.stroke, theme);
  if (color === 'transparent') return ink;
  if (el.style.stroke === 'ink' && el.type !== 'text') {
    const fill = resolveColor(el.style.fill, theme);
    if (fill !== 'transparent' && Math.abs(lightness(fill) - lightness(ink)) < 0.4) {
      return lightness(fill) > 0.5 ? NOTE_TEXT_COLOR : THEMES.dark.ink;
    }
  }
  return color;
}

// ------------------------------------------------------------ element frame

/**
 * Screen-space frame of an element: the screen position of its box centre
 * and the screen vectors of its local x / y axes (rotation * zoom). A local
 * point (lx, ly) relative to the box top-left maps to
 *   c + u * (lx - w/2) + v * (ly - h/2)
 * computed in float64.
 */
interface Frame {
  readonly cx: number;
  readonly cy: number;
  readonly ux: number;
  readonly uy: number;
  readonly vx: number;
  readonly vy: number;
  readonly hw: number;
  readonly hh: number;
  readonly cos: number;
  readonly sin: number;
  readonly z: number;
}

function frameOf(el: WBElement, cam: Camera): Frame {
  const z = cam.z;
  const r = finite(el.rotation);
  const cos = Math.cos(r);
  const sin = Math.sin(r);
  const w = finite(el.w);
  const h = finite(el.h);
  return {
    cx: (el.x + w / 2 - cam.x) * z,
    cy: (el.y + h / 2 - cam.y) * z,
    ux: cos * z,
    uy: sin * z,
    vx: -sin * z,
    vy: cos * z,
    hw: w / 2,
    hh: h / 2,
    cos,
    sin,
    z,
  };
}

/** Local (top-left relative) -> screen x / y. */
const sx = (f: Frame, lx: number, ly: number): number => f.cx + f.ux * (lx - f.hw) + f.vx * (ly - f.hh);
const sy = (f: Frame, lx: number, ly: number): number => f.cy + f.uy * (lx - f.hw) + f.vy * (ly - f.hh);

function lineWidthPx(el: WBElement, z: number): number {
  const sw = finite(el.style.strokeWidth);
  return sw > 0 ? Math.min(sw * z, MAX_LINE_WIDTH) : 0;
}

function setStroke(ctx: Ctx2D, color: string, lw: number, dash: WBElement['style']['dash']): boolean {
  ctx.strokeStyle = color;
  ctx.lineWidth = lw;
  ctx.lineJoin = 'round';
  ctx.lineCap = 'round';
  // Sub-pixel dash patterns are invisible and very slow to rasterise.
  if (dash === 'dashed' && lw >= 0.25) {
    ctx.setLineDash([4 * lw, 3 * lw]);
    return true;
  }
  if (dash === 'dotted' && lw >= 0.25) {
    ctx.setLineDash([0.1 * lw, 2.2 * lw]);
    return true;
  }
  ctx.setLineDash([]);
  return false;
}

/** Rounded rectangle in element-local coordinates (box x0..x1, y0..y1) with corner radius r. */
function roundRect(p: PathBuilder, f: Frame, x0: number, y0: number, x1: number, y1: number, r: number): void {
  const rr = Math.max(0, Math.min(r, (x1 - x0) / 2, (y1 - y0) / 2));
  const ax = f.ux * rr;
  const ay = f.uy * rr;
  const bx = f.vx * rr;
  const by = f.vy * rr;
  const corner = (lx: number, ly: number, t0: number): void => {
    p.arc(sx(f, lx, ly), sy(f, lx, ly), ax, ay, bx, by, t0, t0 + Math.PI / 2);
  };
  p.moveTo(sx(f, x0 + rr, y0), sy(f, x0 + rr, y0));
  corner(x1 - rr, y0 + rr, -Math.PI / 2);
  corner(x1 - rr, y1 - rr, 0);
  corner(x0 + rr, y1 - rr, Math.PI / 2);
  corner(x0 + rr, y0 + rr, Math.PI);
  p.close();
}

/** Outline geometry of a closed shape in screen space. */
function shapePath(el: ShapeElement, f: Frame, view: Box): PathBuilder {
  const p = new PathBuilder(view);
  const w = finite(el.w);
  const h = finite(el.h);
  const m = Math.min(w, h);
  switch (el.type) {
    case 'rect': {
      const sw = finite(el.style.strokeWidth);
      const r = sw > 0 ? Math.min(m * 0.08, 12 * sw) : m * 0.08;
      roundRect(p, f, 0, 0, w, h, r);
      break;
    }
    case 'note':
      roundRect(p, f, 0, 0, w, h, m * 0.04);
      break;
    case 'ellipse':
      p.arc(f.cx, f.cy, f.ux * f.hw, f.uy * f.hw, f.vx * f.hh, f.vy * f.hh, 0, Math.PI * 2).close();
      break;
    case 'diamond':
      p.polygon([
        sx(f, w / 2, 0), sy(f, w / 2, 0),
        sx(f, w, h / 2), sy(f, w, h / 2),
        sx(f, w / 2, h), sy(f, w / 2, h),
        sx(f, 0, h / 2), sy(f, 0, h / 2),
      ]);
      break;
  }
  return p;
}

/** Element box as a screen polygon. */
function boxPath(el: WBElement, f: Frame, view: Box): PathBuilder {
  const w = finite(el.w);
  const h = finite(el.h);
  return new PathBuilder(view).polygon([
    sx(f, 0, 0), sy(f, 0, 0), sx(f, w, 0), sy(f, w, 0), sx(f, w, h), sy(f, w, h), sx(f, 0, h), sy(f, 0, h),
  ]);
}

// ------------------------------------------------------------------- text

interface FontMetrics {
  readonly ascent: number;
  readonly descent: number;
}
const metricsCache = new Map<string, FontMetrics>();

/** Font ascent/descent at REF_FONT_PX: used to centre the content area in the line box exactly like CSS. */
function fontMetrics(ctx: Ctx2D, font: string): FontMetrics {
  const hit = metricsCache.get(font);
  if (hit) return hit;
  ctx.font = font;
  const m = ctx.measureText('Hg');
  let ascent = m.fontBoundingBoxAscent;
  let descent = m.fontBoundingBoxDescent;
  if (!(ascent > 0) || !(descent >= 0)) {
    ascent = REF_FONT_PX * 0.92;
    descent = REF_FONT_PX * 0.24;
  }
  const res = { ascent, descent };
  metricsCache.set(font, res);
  return res;
}

/** Width of a line at REF_FONT_PX using the shared (cached) layout measurer. */
function refWidth(line: string, family: FontFamily): number {
  return layoutText(line, { fontSize: REF_FONT_PX, fontFamily: family }, null).width;
}

interface TextBlock {
  readonly lines: readonly string[];
  /** World font size. */
  readonly fontSize: number;
  readonly family: FontFamily;
  /** Overrides the canvas font (weight) at REF_FONT_PX; widths are then measured with the canvas. */
  readonly font?: string;
  readonly align: TextAlign;
  /** Element-local x of the alignment area and its width. */
  readonly left: number;
  readonly width: number;
  /** Element-local y of the first line box top. */
  readonly top: number;
  readonly lineHeight: number;
  readonly color: string;
}

function drawTextBlock(ctx: Ctx2D, f: Frame, block: TextBlock, vp: Viewport, pr: number): void {
  if (block.color === 'transparent' || !(block.fontSize > 0)) return;
  const k = block.fontSize / REF_FONT_PX;
  const screenPx = block.fontSize * f.z;
  if (!Number.isFinite(screenPx)) return;
  const font = block.font ?? fontCss(block.family, REF_FONT_PX);
  const lh = block.lineHeight;
  const view = viewBox(vp.w, vp.h, 2);
  const measure = (line: string): number => {
    if (!block.font) return refWidth(line, block.family);
    ctx.font = font;
    return ctx.measureText(line).width;
  };
  const xFor = (wl: number): number => {
    if (block.align === 'center') return block.left + (block.width - wl) / 2;
    if (block.align === 'right') return block.left + block.width - wl;
    return block.left;
  };
  const visible = (x0: number, y0: number, x1: number, y1: number): boolean => {
    const xs = [sx(f, x0, y0), sx(f, x1, y0), sx(f, x1, y1), sx(f, x0, y1)];
    const ys = [sy(f, x0, y0), sy(f, x1, y0), sy(f, x1, y1), sy(f, x0, y1)];
    return boxIntersects(view, Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys));
  };

  if (screenPx < MIN_TEXT_PX) {
    // Too small to read: a faint bar per line keeps the texture of the content.
    if (lh * f.z * 0.4 < 0.05) return;
    const bars = new PathBuilder(view);
    block.lines.forEach((line, i) => {
      if (line.trim() === '') return;
      const wl = measure(line) * k;
      const x0 = xFor(wl);
      const y0 = block.top + i * lh + lh * 0.3;
      const y1 = y0 + lh * 0.4;
      if (!visible(x0, y0, x0 + wl, y1)) return;
      bars.polygon([sx(f, x0, y0), sy(f, x0, y0), sx(f, x0 + wl, y0), sy(f, x0 + wl, y0), sx(f, x0 + wl, y1), sy(f, x0 + wl, y1), sx(f, x0, y1), sy(f, x0, y1)]);
    });
    ctx.save();
    ctx.globalAlpha *= 0.3;
    ctx.fillStyle = block.color;
    fillPath(ctx, bars);
    ctx.restore();
    return;
  }

  const fm = fontMetrics(ctx, font);
  // CSS centres the font's content area (ascent + descent) in the line box.
  const baseline = (lh - (fm.ascent + fm.descent) * k) / 2 + fm.ascent * k;
  const s = k * f.z;
  ctx.save();
  ctx.font = font;
  ctx.fillStyle = block.color;
  ctx.textAlign = 'left';
  ctx.textBaseline = 'alphabetic';
  block.lines.forEach((line, i) => {
    if (line === '') return;
    const wl = measure(line) * k;
    const x0 = xFor(wl);
    const top = block.top + i * lh;
    if (!visible(x0, top, x0 + wl, top + lh)) return;
    const ax = sx(f, x0, top + baseline);
    const ay = sy(f, x0, top + baseline);
    ctx.setTransform(pr * s * f.cos, pr * s * f.sin, -pr * s * f.sin, pr * s * f.cos, pr * ax, pr * ay);
    ctx.fillText(line, 0, 0);
  });
  ctx.restore();
}

const layoutCache = new WeakMap<WBElement, TextLayout>();

/** Label / text layout, cached per (immutable) element. */
function elementLayout(el: ShapeElement | TextElement): TextLayout {
  const hit = layoutCache.get(el);
  if (hit) return hit;
  let layout: TextLayout;
  if (el.type === 'text') {
    layout = layoutText(el.text, el.style, null);
  } else {
    const pad = labelPadding(el.style);
    layout = layoutText(el.text, el.style, Math.max(0, finite(el.w) - 2 * pad));
  }
  layoutCache.set(el, layout);
  return layout;
}

// --------------------------------------------------------------- elements

function drawShape(ctx: Ctx2D, el: ShapeElement, f: Frame, vp: Viewport, opts: RenderOptions): void {
  const lw = lineWidthPx(el, f.z);
  const isNote = el.type === 'note';
  const fill = resolveColor(el.style.fill, opts.theme);
  const stroke = resolveColor(el.style.stroke, opts.theme);
  const m = Math.min(finite(el.w), finite(el.h)) * f.z;
  // Note shadow: proportional to the card, capped so huge notes stay cheap.
  const blur = isNote ? Math.min(m * 0.06, 40) : 0;
  const offY = isNote ? Math.min(m * 0.025, 16) : 0;
  const view = viewBox(vp.w, vp.h, lw * 2 + blur * 2 + offY + 8);
  const path = shapePath(el, f, view);

  if (fill !== 'transparent') {
    ctx.save();
    ctx.fillStyle = fill;
    if (isNote && blur >= 0.5) {
      const pr = opts.pixelRatio;
      // Shadow parameters are not affected by the transform: device px.
      ctx.shadowColor = opts.theme === 'dark' ? 'rgba(0,0,0,0.5)' : 'rgba(15,17,23,0.16)';
      ctx.shadowBlur = blur * pr;
      ctx.shadowOffsetY = offY * pr;
    }
    fillPath(ctx, path);
    ctx.restore();
  }
  if (!isNote && stroke !== 'transparent' && lw > 0) {
    const dashed = setStroke(ctx, stroke, lw, el.style.dash);
    strokePath(ctx, path, dashed);
    ctx.setLineDash([]);
  }

  if (el.text === '' || el.id === opts.editingId) return;
  const layout = elementLayout(el);
  const pad = labelPadding(el.style);
  const w = finite(el.w);
  const h = finite(el.h);
  drawTextBlock(
    ctx,
    f,
    {
      lines: layout.lines,
      fontSize: el.style.fontSize,
      family: el.style.fontFamily,
      align: isNote ? el.style.textAlign : 'center',
      left: pad,
      width: Math.max(0, w - 2 * pad),
      top: isNote ? pad : (h - layout.height) / 2,
      lineHeight: layout.lineHeight,
      color: textColor(el, opts.theme),
    },
    vp,
    opts.pixelRatio,
  );
}

function drawTextElement(ctx: Ctx2D, el: TextElement, f: Frame, vp: Viewport, opts: RenderOptions): void {
  if (el.id === opts.editingId) return;
  const layout = elementLayout(el);
  drawTextBlock(
    ctx,
    f,
    {
      lines: layout.lines,
      fontSize: el.style.fontSize,
      family: el.style.fontFamily,
      align: el.style.textAlign,
      left: 0,
      width: Math.max(finite(el.w), layout.width),
      top: 0,
      lineHeight: layout.lineHeight,
      color: textColor(el, opts.theme),
    },
    vp,
    opts.pixelRatio,
  );
}

function drawPathElement(ctx: Ctx2D, el: PathElement, f: Frame, vp: Viewport, opts: RenderOptions): void {
  const color = resolveColor(el.style.stroke, opts.theme);
  const lw = lineWidthPx(el, f.z);
  if (color === 'transparent' || lw <= 0) return;
  const view = viewBox(vp.w, vp.h, lw * 2 + 8);
  const pts = el.points;
  const n = Math.floor(pts.length / 2);
  if (n === 0) return;
  const xs = new Float64Array(n);
  const ys = new Float64Array(n);
  let same = true;
  for (let i = 0; i < n; i++) {
    xs[i] = sx(f, finite(pts[2 * i]), finite(pts[2 * i + 1]));
    ys[i] = sy(f, finite(pts[2 * i]), finite(pts[2 * i + 1]));
    if (xs[i] !== xs[0] || ys[i] !== ys[0]) same = false;
  }
  ctx.save();
  if (el.highlighter) {
    // 'screen' on dark needs more alpha than 'multiply' on light to read as a highlight.
    ctx.globalAlpha *= opts.theme === 'dark' ? 0.6 : 0.4;
    ctx.globalCompositeOperation = opts.theme === 'dark' ? 'screen' : 'multiply';
  }
  const p = new PathBuilder(view);
  if (same) {
    // Single point: a filled dot the size of the pen.
    const r = lw / 2;
    p.arc(xs[0], ys[0], r, 0, 0, r, 0, Math.PI * 2).close();
    ctx.fillStyle = color;
    fillPath(ctx, p);
    ctx.restore();
    return;
  }
  // Smooth quadratic curve through the segment midpoints.
  p.moveTo(xs[0], ys[0]);
  if (n === 2) {
    p.lineTo(xs[1], ys[1]);
  } else {
    p.lineTo((xs[0] + xs[1]) / 2, (ys[0] + ys[1]) / 2);
    for (let i = 1; i < n - 1; i++) {
      p.quadTo(xs[i], ys[i], (xs[i] + xs[i + 1]) / 2, (ys[i] + ys[i + 1]) / 2);
    }
    p.lineTo(xs[n - 1], ys[n - 1]);
  }
  const dashed = setStroke(ctx, color, lw, el.highlighter ? 'solid' : el.style.dash);
  strokePath(ctx, p, dashed);
  ctx.restore();
}

/** Point on the quadratic s-c-e at t, and the sub-curve [t0, t1] control point (blossom). */
function quadAt(s: number, c: number, e: number, t: number): number {
  const u = 1 - t;
  return u * u * s + 2 * u * t * c + t * t * e;
}
function quadBlossom(s: number, c: number, e: number, a: number, b: number): number {
  return (1 - a) * (1 - b) * s + ((1 - a) * b + a * (1 - b)) * c + a * b * e;
}

function drawLineElement(ctx: Ctx2D, el: LineElement, cam: Camera, vp: Viewport, opts: RenderOptions): void {
  const color = resolveColor(el.style.stroke, opts.theme);
  const z = cam.z;
  const lw = lineWidthPx(el, z);
  if (color === 'transparent' || lw <= 0) return;
  const { start, end, mid } = lineEnds(el);
  const Sx = (start.x - cam.x) * z;
  const Sy = (start.y - cam.y) * z;
  const Ex = (end.x - cam.x) * z;
  const Ey = (end.y - cam.y) * z;
  // Straight lines are treated as a quadratic with the control at the midpoint.
  let Cx = (Sx + Ex) / 2;
  let Cy = (Sy + Ey) / 2;
  if (mid) {
    Cx = 2 * (mid.x - cam.x) * z - Cx;
    Cy = 2 * (mid.y - cam.y) * z - Cy;
  }
  const curved = mid !== null;
  const chord = Math.hypot(Ex - Sx, Ey - Sy);
  const swz = finite(el.style.strokeWidth) * z;
  // Wings reach at most ~0.48 * headLen + lw / 2 sideways: stays inside renderBounds (5 * strokeWidth).
  const headLen = Math.min(5.5 * swz, Math.max(0.5 * chord, 2 * swz));
  const view = viewBox(vp.w, vp.h, lw * 2 + headLen + 8);

  // Tangent directions at the ends (pointing outwards).
  const dir = (ax: number, ay: number, bx: number, by: number, fx: number, fy: number): [number, number] | null => {
    let dx = ax - bx;
    let dy = ay - by;
    let len = Math.hypot(dx, dy);
    if (!(len > 0)) {
      dx = ax - fx;
      dy = ay - fy;
      len = Math.hypot(dx, dy);
    }
    return len > 0 && Number.isFinite(len) ? [dx / len, dy / len] : null;
  };
  const endDir = dir(Ex, Ey, Cx, Cy, Sx, Sy);
  const startDir = dir(Sx, Sy, Cx, Cy, Ex, Ey);
  const headStart = startDir ? el.style.arrowStart : 'none';
  const headEnd = endDir ? el.style.arrowEnd : 'none';

  // Trim the shaft under filled heads (triangle / dot) so it does not poke out.
  const trimFor = (head: string): number => (head === 'triangle' ? headLen * 0.75 : head === 'dot' ? headLen * 0.2 : 0);
  const speedStart = 2 * Math.hypot(Cx - Sx, Cy - Sy) || chord;
  const speedEnd = 2 * Math.hypot(Ex - Cx, Ey - Cy) || chord;
  const t0 = speedStart > 0 ? Math.min(0.45, trimFor(headStart) / speedStart) : 0;
  const t1 = speedEnd > 0 ? 1 - Math.min(0.45, trimFor(headEnd) / speedEnd) : 1;

  const shaft = new PathBuilder(view);
  const s0x = quadAt(Sx, Cx, Ex, t0);
  const s0y = quadAt(Sy, Cy, Ey, t0);
  const s1x = quadAt(Sx, Cx, Ex, t1);
  const s1y = quadAt(Sy, Cy, Ey, t1);
  shaft.moveTo(t0 === 0 ? Sx : s0x, t0 === 0 ? Sy : s0y);
  if (curved) shaft.quadTo(quadBlossom(Sx, Cx, Ex, t0, t1), quadBlossom(Sy, Cy, Ey, t0, t1), t1 === 1 ? Ex : s1x, t1 === 1 ? Ey : s1y);
  else shaft.lineTo(t1 === 1 ? Ex : s1x, t1 === 1 ? Ey : s1y);

  // Heads: open V arrows share the shaft's stroke (one stroke call = no alpha overlap).
  const heads = new PathBuilder(view);
  const filled = new PathBuilder(view);
  const addHead = (head: string, tx: number, ty: number, d: [number, number] | null): void => {
    if (head === 'none' || !d) return;
    const [dx, dy] = d;
    if (head === 'dot') {
      const r = Math.max(headLen * 0.38, lw * 0.9);
      filled.arc(tx, ty, r, 0, 0, r, 0, Math.PI * 2).close();
      return;
    }
    const angle = head === 'triangle' ? 0.42 : 0.5;
    const ca = Math.cos(angle);
    const sa = Math.sin(angle);
    const w1x = tx - headLen * (dx * ca - dy * sa);
    const w1y = ty - headLen * (dy * ca + dx * sa);
    const w2x = tx - headLen * (dx * ca + dy * sa);
    const w2y = ty - headLen * (dy * ca - dx * sa);
    if (head === 'triangle') filled.polygon([tx, ty, w1x, w1y, w2x, w2y]);
    else heads.moveTo(w1x, w1y).lineTo(tx, ty).lineTo(w2x, w2y);
  };
  addHead(headStart, Sx, Sy, startDir);
  addHead(headEnd, Ex, Ey, endDir);

  const dashed = setStroke(ctx, color, lw, el.style.dash);
  if (!dashed) shaft.subs.push(...heads.subs);
  strokePath(ctx, shaft, dashed);
  ctx.setLineDash([]);
  if (dashed && heads.subs.length > 0) strokePath(ctx, heads, false);
  if (filled.subs.length > 0) {
    ctx.fillStyle = color;
    fillPath(ctx, filled);
    // Same-width round stroke gives the triangle the soft corners of the rest of the drawing.
    strokePath(ctx, filled, false);
  }
}

/** Small picture glyph (frame, mountain, sun) centred on the element; slashed when the image is unavailable. */
function drawImageGlyph(ctx: Ctx2D, f: Frame, sizePx: number, color: string, broken: boolean, view: Box): void {
  // Unit vectors of the element axes (frame vectors carry the zoom).
  const ux = f.cos;
  const uy = f.sin;
  const vx = -f.sin;
  const vy = f.cos;
  const k = sizePx / 2;
  const px = (x: number, y: number): number => f.cx + (ux * x + vx * y) * k;
  const py = (x: number, y: number): number => f.cy + (uy * x + vy * y) * k;
  const p = new PathBuilder(view);
  p.polygon([px(-1, -0.8), py(-1, -0.8), px(1, -0.8), py(1, -0.8), px(1, 0.8), py(1, 0.8), px(-1, 0.8), py(-1, 0.8)]);
  p.moveTo(px(-0.75, 0.55), py(-0.75, 0.55)).lineTo(px(-0.2, -0.1), py(-0.2, -0.1)).lineTo(px(0.15, 0.25), py(0.15, 0.25));
  p.lineTo(px(0.4, 0.05), py(0.4, 0.05)).lineTo(px(0.75, 0.55), py(0.75, 0.55));
  const r = 0.16 * k;
  p.arc(px(0.4, -0.38), py(0.4, -0.38), ux * r, uy * r, vx * r, vy * r, 0, Math.PI * 2).close();
  if (broken) p.moveTo(px(-1.1, 1.0), py(-1.1, 1.0)).lineTo(px(1.1, -1.0), py(1.1, -1.0));
  setStroke(ctx, color, Math.max(1, sizePx / 18), 'solid');
  strokePath(ctx, p, false);
}

function drawImageElement(ctx: Ctx2D, el: ImageElement, f: Frame, vp: Viewport, opts: RenderOptions): void {
  const w = finite(el.w);
  const h = finite(el.h);
  if (!(w > 0) || !(h > 0)) return;
  const pr = opts.pixelRatio;
  const img = opts.images.get(el.assetId);
  if (!img) {
    const theme = CARD[opts.theme] ?? CARD.light;
    const view = viewBox(vp.w, vp.h, 8);
    const box = new PathBuilder(view);
    roundRect(box, f, 0, 0, w, h, Math.min(w, h) * 0.03);
    ctx.fillStyle = theme.placeholder;
    fillPath(ctx, box);
    const size = Math.min(36, Math.min(w, h) * f.z * 0.35);
    if (size >= 6) {
      const status = opts.images.status(el.assetId);
      drawImageGlyph(ctx, f, size, theme.icon, status === 'error' || status === 'missing', view);
    }
    return;
  }
  const iw = img.width;
  const ih = img.height;
  // Matrix image px -> screen: x' = a*ix + c*iy + e, y' = b*ix + d*iy + f.
  const a = (f.ux * w) / iw;
  const b = (f.uy * w) / iw;
  const c = (f.vx * h) / ih;
  const d = (f.vy * h) / ih;
  const e0 = sx(f, 0, 0);
  const f0 = sy(f, 0, 0);
  const det = a * d - b * c;
  if (!Number.isFinite(det) || det === 0) return;
  // Visible part of the image in source pixel space.
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const [qx, qy] of [[-2, -2], [vp.w + 2, -2], [vp.w + 2, vp.h + 2], [-2, vp.h + 2]]) {
    const dx = qx - e0;
    const dy = qy - f0;
    const ix = (d * dx - c * dy) / det;
    const iy = (-b * dx + a * dy) / det;
    minX = Math.min(minX, ix);
    maxX = Math.max(maxX, ix);
    minY = Math.min(minY, iy);
    maxY = Math.max(maxY, iy);
  }
  const i0 = Math.max(0, Math.floor(minX));
  const j0 = Math.max(0, Math.floor(minY));
  const i1 = Math.min(iw, Math.ceil(maxX));
  const j1 = Math.min(ih, Math.ceil(maxY));
  if (!(i1 > i0) || !(j1 > j0)) return;

  const mag = Math.max(Math.hypot(a, b), Math.hypot(c, d));
  const vector = typeof HTMLImageElement !== 'undefined' && img.source instanceof HTMLImageElement;
  // Far zoomed-in rasters show their pixels crisply instead of a blur.
  ctx.imageSmoothingEnabled = vector || mag < 6;
  if (ctx.imageSmoothingEnabled) ctx.imageSmoothingQuality = 'high';
  const unrotated = f.sin === 0 && f.cos > 0;

  if (unrotated && !vector && !ctx.imageSmoothingEnabled && (i1 - i0) * (j1 - j0) <= 4096) {
    // Very few source pixels visible: each is one flat colour, so draw it with
    // destination edges computed in float64 and clamped to the viewport.
    ctx.setTransform(pr, 0, 0, pr, 0, 0);
    for (let j = j0; j < j1; j++) {
      const y0 = Math.max(-2, f0 + d * j);
      const y1 = Math.min(vp.h + 2, f0 + d * (j + 1));
      if (!(y1 > y0)) continue;
      for (let i = i0; i < i1; i++) {
        const x0 = Math.max(-2, e0 + a * i);
        const x1 = Math.min(vp.w + 2, e0 + a * (i + 1));
        if (x1 > x0) ctx.drawImage(img.source, i, j, 1, 1, x0, y0, x1 - x0, y1 - y0);
      }
    }
    return;
  }
  const whole = i0 === 0 && j0 === 0 && i1 === iw && j1 === ih;
  if (unrotated && whole && Math.abs(e0) < CLIP_LIMIT && Math.abs(f0) < CLIP_LIMIT) {
    // Whole image on screen: plain destination rect (lets SVGs rasterise at full resolution).
    ctx.setTransform(pr, 0, 0, pr, 0, 0);
    ctx.drawImage(img.source, e0, f0, a * iw, d * ih);
    return;
  }
  // Visible sub-rectangle with the transform anchored at its own corner so the translation stays small.
  const tx = e0 + a * i0 + c * j0;
  const ty = f0 + b * i0 + d * j0;
  ctx.setTransform(pr * a, pr * b, pr * c, pr * d, pr * tx, pr * ty);
  ctx.drawImage(img.source, i0, j0, i1 - i0, j1 - j0, 0, 0, i1 - i0, j1 - j0);
}

export function formatBytes(bytes: number): string {
  const n = Number.isFinite(bytes) && bytes > 0 ? bytes : 0;
  if (n < 1024) return `${Math.round(n)} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v < 10 ? v.toFixed(1) : Math.round(v).toString()} ${units[i]}`;
}

/** Longest prefix of `text` (+ ellipsis) whose REF width fits `maxRef`. */
export function ellipsize(text: string, maxRef: number, width: (s: string) => number): string {
  if (width(text) <= maxRef) return text;
  const chars = Array.from(text);
  let lo = 0;
  let hi = chars.length;
  while (lo < hi) {
    const midN = Math.ceil((lo + hi) / 2);
    if (width(chars.slice(0, midN).join('').trimEnd() + '…') <= maxRef) lo = midN;
    else hi = midN - 1;
  }
  return lo === 0 ? '…' : chars.slice(0, lo).join('').trimEnd() + '…';
}

const fileNameCache = new WeakMap<FileElement, string>();

function fileExtension(name: string): string {
  const dot = name.lastIndexOf('.');
  const ext = dot > 0 ? name.slice(dot + 1) : '';
  return /^[a-z0-9]{1,4}$/i.test(ext) ? ext.toUpperCase() : '';
}

function drawFileElement(ctx: Ctx2D, el: FileElement, f: Frame, vp: Viewport, opts: RenderOptions): void {
  const w = finite(el.w);
  const h = finite(el.h);
  if (!(w > 0) || !(h > 0)) return;
  const theme = CARD[opts.theme] ?? CARD.light;
  const ink = THEMES[opts.theme]?.ink ?? THEMES.light.ink;
  const pr = opts.pixelRatio;
  // Card layout in "creation px": the card is 240 x 64 at creation zoom.
  const u = h / 64;
  const hair = Math.min(u * f.z, MAX_LINE_WIDTH);
  const view = viewBox(vp.w, vp.h, hair * 2 + 8);

  const card = new PathBuilder(view);
  roundRect(card, f, 0, 0, w, h, 10 * u);
  ctx.fillStyle = theme.surface;
  fillPath(ctx, card);
  setStroke(ctx, theme.border, hair, 'solid');
  strokePath(ctx, card, false);

  // Document glyph: page with a folded corner.
  const gx = 16 * u;
  const gy = 13 * u;
  const gw = 28 * u;
  const gh = 38 * u;
  const fold = 9 * u;
  const page = new PathBuilder(view).polygon([
    sx(f, gx, gy), sy(f, gx, gy),
    sx(f, gx + gw - fold, gy), sy(f, gx + gw - fold, gy),
    sx(f, gx + gw, gy + fold), sy(f, gx + gw, gy + fold),
    sx(f, gx + gw, gy + gh), sy(f, gx + gw, gy + gh),
    sx(f, gx, gy + gh), sy(f, gx, gy + gh),
  ]);
  ctx.fillStyle = theme.tint;
  fillPath(ctx, page);
  const foldPath = new PathBuilder(view)
    .moveTo(sx(f, gx + gw - fold, gy), sy(f, gx + gw - fold, gy))
    .lineTo(sx(f, gx + gw - fold, gy + fold), sy(f, gx + gw - fold, gy + fold))
    .lineTo(sx(f, gx + gw, gy + fold), sy(f, gx + gw, gy + fold));
  page.subs.push(...foldPath.subs);
  setStroke(ctx, theme.ink2, Math.min(1.5 * u * f.z, MAX_LINE_WIDTH), 'solid');
  strokePath(ctx, page, false);

  const ext = fileExtension(el.name);
  if (ext) {
    const fs = (ext.length > 3 ? 6.5 : 7.5) * u;
    drawTextBlock(
      ctx,
      f,
      {
        lines: [ext],
        fontSize: fs,
        family: 'sans',
        font: `600 ${REF_FONT_PX}px ${fontStack('sans')}`,
        align: 'center',
        left: gx,
        width: gw,
        top: gy + gh - 15 * u,
        lineHeight: fs * 1.3,
        color: theme.ink2,
      },
      vp,
      pr,
    );
  }

  const textLeft = 56 * u;
  const avail = Math.max(0, w - textLeft - 14 * u);
  const nameFs = 14 * u;
  let name = fileNameCache.get(el);
  if (name === undefined) {
    const maxRef = avail / (nameFs / REF_FONT_PX);
    name = ellipsize(el.name || 'Untitled', maxRef, (s) => refWidth(s, 'sans'));
    fileNameCache.set(el, name);
  }
  drawTextBlock(
    ctx,
    f,
    { lines: [name], fontSize: nameFs, family: 'sans', align: 'left', left: textLeft, width: avail, top: 13 * u, lineHeight: 20 * u, color: ink },
    vp,
    pr,
  );
  drawTextBlock(
    ctx,
    f,
    { lines: [formatBytes(el.size)], fontSize: 12 * u, family: 'sans', align: 'left', left: textLeft, width: avail, top: 33 * u, lineHeight: 18 * u, color: theme.ink2 },
    vp,
    pr,
  );
}

/** Draw one element (no culling). Leaves the context state as it found it. */
export function drawElement(ctx: Ctx2D, el: WBElement, camera: Camera, viewport: Viewport, opts: RenderOptions): void {
  const z = camera.z;
  if (!(z > 0) || !Number.isFinite(z)) return;
  const pr = finite(opts.pixelRatio, 1) > 0 ? opts.pixelRatio : 1;
  const o = { ...opts, pixelRatio: pr };
  ctx.save();
  try {
    ctx.setTransform(pr, 0, 0, pr, 0, 0);
    ctx.globalAlpha = clamp01(el.style.opacity) * (opts.faded?.has(el.id) ? 0.3 : 1);
    switch (el.type) {
      case 'rect':
      case 'ellipse':
      case 'diamond':
      case 'note':
        drawShape(ctx, el, frameOf(el, camera), viewport, o);
        break;
      case 'text':
        drawTextElement(ctx, el, frameOf(el, camera), viewport, o);
        break;
      case 'path':
        drawPathElement(ctx, el, frameOf(el, camera), viewport, o);
        break;
      case 'line':
        drawLineElement(ctx, el, camera, viewport, o);
        break;
      case 'image':
        drawImageElement(ctx, el, frameOf(el, camera), viewport, o);
        break;
      case 'file':
        drawFileElement(ctx, el, frameOf(el, camera), viewport, o);
        break;
    }
  } finally {
    ctx.restore();
  }
}

/**
 * Screen-space outline of an element for overlays (hover, multi-selection):
 * the real shape geometry for rect/ellipse/diamond/note, the stroke centre
 * line for paths and lines, the box otherwise. Clipped/flattened like the
 * scene so it matches at every zoom.
 */
export function elementScreenOutline(el: WBElement, camera: Camera, viewport: Viewport, margin = 8): PathBuilder {
  const view = viewBox(viewport.w, viewport.h, margin);
  const z = camera.z;
  switch (el.type) {
    case 'rect':
    case 'ellipse':
    case 'diamond':
    case 'note':
      return shapePath(el, frameOf(el, camera), view);
    case 'line': {
      const { start, end, mid } = lineEnds(el);
      const p = new PathBuilder(view).moveTo((start.x - camera.x) * z, (start.y - camera.y) * z);
      if (mid) {
        const cx = 2 * (mid.x - camera.x) * z - ((start.x - camera.x) * z + (end.x - camera.x) * z) / 2;
        const cy = 2 * (mid.y - camera.y) * z - ((start.y - camera.y) * z + (end.y - camera.y) * z) / 2;
        p.quadTo(cx, cy, (end.x - camera.x) * z, (end.y - camera.y) * z);
      } else {
        p.lineTo((end.x - camera.x) * z, (end.y - camera.y) * z);
      }
      return p;
    }
    case 'path': {
      const f = frameOf(el, camera);
      const p = new PathBuilder(view);
      for (let i = 0; i + 1 < el.points.length; i += 2) p.lineTo(sx(f, el.points[i], el.points[i + 1]), sy(f, el.points[i], el.points[i + 1]));
      return p;
    }
    default:
      return boxPath(el, frameOf(el, camera), view);
  }
}

/**
 * Draw all visible elements in z-order. Does not clear or paint a background
 * (the caller does). Highlighter paths use `multiply` blending on light
 * theme and `screen` on dark, at 0.4 alpha.
 *
 * Rendering details:
 *  - rect: rounded corners with radius min(w, h) * 0.08 capped at 12 * strokeWidth... keep it subtle.
 *  - note: rounded card (radius 0.04 * min(w,h)), soft drop shadow, text in NOTE_TEXT_COLOR.
 *  - dashes: dashed = [4, 3] * strokeWidth, dotted = [0.1, 2.2] * strokeWidth with round caps.
 *  - all strokes use round joins and caps.
 *  - pen paths: smooth quadratic curve through segment midpoints; single point = filled dot.
 *  - arrowheads: size ~ max(4 * strokeWidth, small minimum relative to strokeWidth), oriented along
 *    the curve tangent at the end; 'arrow' = open V, 'triangle' = filled, 'dot' = filled circle.
 *  - image: the bitmap; placeholder (subtle grey box + icon) while loading or missing.
 *  - file: rounded card with a document glyph, file name (ellipsised) and human size.
 *  - text / note text: fill in the stroke colour (notes: NOTE_TEXT_COLOR), respecting
 *    textAlign and rotation; rect / ellipse / diamond labels are always centred.
 */
export function renderScene(
  ctx: Ctx2D,
  elements: readonly WBElement[],
  camera: Camera,
  viewport: Viewport,
  opts: RenderOptions,
): void {
  if (!(camera.z > 0) || !Number.isFinite(camera.z) || !(viewport.w > 0) || !(viewport.h > 0)) return;
  const visible = visibleWorldRect(camera, viewport);
  for (const el of elements) {
    const bounds = finiteBounds(el);
    if (bounds && !rectsIntersect(bounds, visible)) continue;
    drawElement(ctx, el, camera, viewport, opts);
  }
}

/** renderBounds, or null when it is not finite ("unknown": draw it and let clipping handle it). */
function finiteBounds(el: WBElement): Rect | null {
  const r = renderBounds(el);
  return Number.isFinite(r.x) && Number.isFinite(r.y) && Number.isFinite(r.w) && Number.isFinite(r.h) ? r : null;
}

/**
 * Adaptive dot grid for the board background: dots every 10^k world units
 * such that spacing on screen stays in ~[16, 160) px, plus the next coarser
 * level; each level fades in/out smoothly as the zoom changes so the grid
 * conveys depth at any zoom.
 */
export function drawGrid(ctx: Ctx2D, camera: Camera, viewport: Viewport, theme: ThemeName, pixelRatio: number): void {
  const z = camera.z;
  if (!(z > 0) || !Number.isFinite(z) || !(viewport.w > 0) || !(viewport.h > 0)) return;
  const pr = pixelRatio > 0 && Number.isFinite(pixelRatio) ? pixelRatio : 1;
  const kExp = Math.ceil(Math.log10(16 / z));
  const step = Math.pow(10, kExp);
  const spacing = step * z;
  if (!(spacing > 0) || !Number.isFinite(spacing)) return;
  // 0 when the fine level has just appeared (16 px), 1 when it is about to become the coarse level.
  const t = Math.min(1, Math.max(0, Math.log10(spacing / 16)));
  ctx.save();
  ctx.setTransform(pr, 0, 0, pr, 0, 0);
  ctx.fillStyle = THEMES[theme]?.grid ?? THEMES.light.grid;
  const level = (worldStep: number, alpha: number, radius: number): void => {
    const s = worldStep * z;
    if (alpha < 0.02 || !(s >= 4)) return;
    const firstX = Math.ceil(camera.x / worldStep);
    const firstY = Math.ceil(camera.y / worldStep);
    const ox = (firstX * worldStep - camera.x) * z;
    const oy = (firstY * worldStep - camera.y) * z;
    if (!Number.isFinite(ox) || !Number.isFinite(oy)) return;
    ctx.globalAlpha = alpha;
    ctx.beginPath();
    for (let y = oy; y <= viewport.h + radius; y += s) {
      for (let x = ox; x <= viewport.w + radius; x += s) {
        ctx.moveTo(x + radius, y);
        ctx.arc(x, y, radius, 0, Math.PI * 2);
      }
    }
    ctx.fill();
  };
  const ease = t * t * (3 - 2 * t);
  level(step, ease, 0.6 + 0.4 * ease);
  level(step * 10, 1, 1);
  ctx.restore();
}
