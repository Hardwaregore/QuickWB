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
 *  - Never stroke a clamped width: the canvas strokes widths up to 1e5 px;
 *    wider strokes are filled as their TRUE outline (quads + round cap/join
 *    discs, clipped in JS: path.fillStrokeOutline), dashes from the true width.
 *    A pen stroke with `widths` is filled as its outline at every width (widths.ts).
 *  - Text and images: use ctx.setTransform with the element's screen-space
 *    matrix (scale = fontSize * z / REF_FONT_PX for text, drawn at
 *    REF_FONT_PX). Skip text smaller than ~1.5 screen px tall (draw nothing or
 *    a faint bar per line). For images zoomed far in, draw only the visible
 *    source sub-rectangle, or the visible source pixels as float64 rects
 *    (see drawImageElement). Known limitation: a single text glyph or SVG
 *    image magnified beyond ~1e7x is positioned with float32 precision.
 */
import { visibleWorldRect } from '../core/camera';
import { NOTE_TEXT_COLOR, REF_FONT_PX, THEMES } from '../core/constants';
import { boxCornerRadius, diamondFillets, labelInset } from '../core/corners';
import { lineEnds, renderBounds } from '../core/elements';
import { rectsIntersect } from '../core/geometry';
import { shownWidths } from '../core/widths';
import { fontCss, fontStack, labelPadding, layoutText, measureLine, type TextLayout } from '../core/text';
import { drawGraphic } from '../math/draw';
import { mathGeneration } from '../math/engine';
import type { MathRow } from '../math/layout';
import type {
  Camera,
  Color,
  FileElement,
  GraphElement,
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
import { type Box, CLIP_LIMIT, boxIntersects, clipPolygon, exceedsLimit } from './clip';
import { isPaper, paperUnder } from './paper';
import type { ImageCache } from './images';
import { type UnitRect, covers, visibleUnitRect } from '../pdf/geometry';
import type { PdfLayer } from '../pdf/pages';
import { PathBuilder, fillPath, fillPolygons, fillStrokeOutline, strokePath, viewBox } from './path';
import { WIDTH_TOLERANCE, flattenWidths, widthsOutline } from './widths';
import { drawGraph } from '../graph/render';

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

/** Widest line the canvas strokes natively; wider strokes are outlined in JS. */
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

/** TRUE screen line width (never clamped); 0 when there is no stroke or it is not finite. */
function lineWidthPx(el: WBElement, z: number): number {
  const sw = finite(el.style.strokeWidth);
  const lw = sw * z;
  return sw > 0 && Number.isFinite(lw) ? lw : 0;
}

type Dash = WBElement['style']['dash'];

/** Dash pattern for a screen line width, or null for solid. Sub-pixel patterns are invisible and very slow: solid. */
function dashPattern(dash: Dash, lw: number): number[] | null {
  if (!(lw >= 0.25)) return null;
  if (dash === 'dashed') return [4 * lw, 3 * lw];
  if (dash === 'dotted') return [0.1 * lw, 2.2 * lw];
  return null;
}

function setStroke(ctx: Ctx2D, color: string, lw: number, dash: Dash): boolean {
  ctx.strokeStyle = color;
  ctx.lineWidth = lw;
  ctx.lineJoin = 'round';
  ctx.lineCap = 'round';
  const pattern = dashPattern(dash, lw);
  ctx.setLineDash(pattern ?? []);
  return pattern !== null;
}

/** True when a stroke of this screen width is too wide for the canvas and is outlined in JS. */
const outlined = (lw: number): boolean => lw > MAX_LINE_WIDTH;

/**
 * Builder for the centre line of a stroke of screen width `lw`: the viewport
 * grown by the stroke margin (+ `extra`), or, for outlined strokes, the
 * viewport with reach = lw / 2 (see PathBuilder).
 */
function strokeBuilder(vp: Viewport, lw: number, extra = 0): PathBuilder {
  return outlined(lw) ? new PathBuilder(viewBox(vp.w, vp.h, 8), lw / 2) : new PathBuilder(viewBox(vp.w, vp.h, lw * 2 + extra + 8));
}

/**
 * Stroke `path` at its TRUE screen width: a canvas stroke up to
 * MAX_LINE_WIDTH, beyond that a filled outline (the path must then come
 * from strokeBuilder with the same width). Round caps and joins.
 */
function strokeAt(ctx: Ctx2D, path: PathBuilder, color: string, lw: number, dash: Dash): void {
  if (!(lw > 0) || !Number.isFinite(lw)) return;
  if (!outlined(lw)) {
    const dashed = setStroke(ctx, color, lw, dash);
    strokePath(ctx, path, dashed);
    ctx.setLineDash([]);
    return;
  }
  ctx.fillStyle = color;
  fillStrokeOutline(ctx, path, lw, dashPattern(dash, lw));
}

/** Rounded rectangle in element-local coordinates (box x0..x1, y0..y1) with corner radius r. */
function roundRect(p: PathBuilder, f: Frame, x0: number, y0: number, x1: number, y1: number, r: number): PathBuilder {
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
  return p.close();
}

/** Outline geometry of a closed shape in screen space (`reach`: see PathBuilder). */
function shapePath(el: ShapeElement, f: Frame, view: Box, reach = 0): PathBuilder {
  const p = new PathBuilder(view, reach);
  const w = finite(el.w);
  const h = finite(el.h);
  switch (el.type) {
    case 'rect':
    case 'note':
      // core/corners.ts: style.cornerRadius, or the radius these always had.
      roundRect(p, f, 0, 0, w, h, boxCornerRadius(el.type, w, h, el.style));
      break;
    case 'ellipse':
      p.arc(f.cx, f.cy, f.ux * f.hw, f.uy * f.hw, f.vx * f.hh, f.vy * f.hh, 0, Math.PI * 2).close();
      break;
    case 'diamond': {
      const fillets = diamondFillets(w, h, el.style.cornerRadius ?? 0);
      if (fillets) {
        for (const c of fillets) p.arc(sx(f, c.cx, c.cy), sy(f, c.cx, c.cy), f.ux * c.r, f.uy * c.r, f.vx * c.r, f.vy * c.r, c.from, c.to);
        p.close();
        break;
      }
      p.polygon([
        sx(f, w / 2, 0), sy(f, w / 2, 0),
        sx(f, w, h / 2), sy(f, w, h / 2),
        sx(f, w / 2, h), sy(f, w / 2, h),
        sx(f, 0, h / 2), sy(f, 0, h / 2),
      ]);
      break;
    }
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
  return measureLine(line, family);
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
  /** Typeset lines of text with math markup, drawn instead of `lines`. */
  readonly rows?: readonly MathRow[];
}

/**
 * REF widths of a (cached, immutable) lines array, measured lazily once per
 * line (NaN = not measured yet), so drawing never re-enters the shared FIFO
 * measure cache per frame (which thrashes past its size limit).
 */
const lineWidthCache = new WeakMap<readonly string[], Float64Array>();

/**
 * Range of line indices [first, last] whose line boxes can intersect `view`:
 * the view's corners mapped into element-local space bound the visible local y.
 */
function visibleLines(f: Frame, view: Box, top: number, lh: number, n: number): [number, number] {
  let lo = Infinity;
  let hi = -Infinity;
  for (const [px, py] of [[view.x0, view.y0], [view.x1, view.y0], [view.x1, view.y1], [view.x0, view.y1]]) {
    const ly = f.hh + (-(px - f.cx) * f.sin + (py - f.cy) * f.cos) / f.z;
    lo = Math.min(lo, ly);
    hi = Math.max(hi, ly);
  }
  const first = Math.max(0, Math.floor((lo - top) / lh) - 1);
  const last = Math.min(n - 1, Math.floor((hi - top) / lh) + 1);
  return Number.isFinite(first) && Number.isFinite(last) ? [first, last] : [0, n - 1];
}

function drawTextBlock(ctx: Ctx2D, f: Frame, block: TextBlock, vp: Viewport, pr: number): void {
  if (block.color === 'transparent' || !(block.fontSize > 0)) return;
  const k = block.fontSize / REF_FONT_PX;
  const screenPx = block.fontSize * f.z;
  if (!Number.isFinite(screenPx)) return;
  const font = block.font ?? fontCss(block.family, REF_FONT_PX);
  const lh = block.lineHeight;
  if (!(lh > 0) || block.lines.length === 0) return;
  const view = viewBox(vp.w, vp.h, 2);
  if (block.rows) {
    drawMathRows(ctx, f, block, block.rows, view, pr);
    return;
  }
  let widths = block.font ? undefined : lineWidthCache.get(block.lines);
  if (!block.font && !widths) {
    widths = new Float64Array(block.lines.length).fill(NaN);
    lineWidthCache.set(block.lines, widths);
  }
  const measure = (line: string, i: number): number => {
    if (widths) {
      const hit = widths[i];
      if (!Number.isNaN(hit)) return hit;
      return (widths[i] = refWidth(line, block.family));
    }
    ctx.font = font;
    return ctx.measureText(line).width;
  };
  const [first, last] = visibleLines(f, view, block.top, lh, block.lines.length);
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
    for (let i = first; i <= last; i++) {
      const line = block.lines[i];
      if (line.trim() === '') continue;
      const wl = measure(line, i) * k;
      const x0 = xFor(wl);
      const y0 = block.top + i * lh + lh * 0.3;
      const y1 = y0 + lh * 0.4;
      if (!visible(x0, y0, x0 + wl, y1)) continue;
      bars.polygon([sx(f, x0, y0), sy(f, x0, y0), sx(f, x0 + wl, y0), sy(f, x0 + wl, y0), sx(f, x0 + wl, y1), sy(f, x0 + wl, y1), sx(f, x0, y1), sy(f, x0, y1)]);
    }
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
  for (let i = first; i <= last; i++) {
    const line = block.lines[i];
    if (line === '') continue;
    const wl = measure(line, i) * k;
    const x0 = xFor(wl);
    const top = block.top + i * lh;
    if (!visible(x0, top, x0 + wl, top + lh)) continue;
    const ax = sx(f, x0, top + baseline);
    const ay = sy(f, x0, top + baseline);
    // Float32 canvas matrix: at > ~1e7 screen px per glyph the anchor is only approximate (documented limitation).
    if (!allFinite(pr * s * f.cos, pr * s * f.sin, pr * ax, pr * ay)) continue;
    ctx.setTransform(pr * s * f.cos, pr * s * f.sin, -pr * s * f.sin, pr * s * f.cos, pr * ax, pr * ay);
    ctx.fillText(line, 0, 0);
  }
  ctx.restore();
}

/** Formula source that is not valid TeX, on light and on dark backgrounds. */
const MATH_ERROR = { light: '#c92a2a', dark: '#ff8787' } as const;

const DRAWN_WIDTH_LIMIT = 4000;
const drawnWidthCache = new Map<string, number>();

/**
 * How wide `text` comes out when this context fills it in `font` (REF units).
 * The layout's widths come from another canvas (core/text.ts); where a browser
 * gives the two different fonts for the same stack they disagree by a few
 * percent, which is enough for a long run of text to swallow the space before
 * the formula that follows it. What is drawn is therefore placed by what is drawn.
 */
function drawnWidth(ctx: Ctx2D, font: string, text: string, fallback: number): number {
  const key = `${font}\u0000${text}`;
  const hit = drawnWidthCache.get(key);
  if (hit !== undefined) return hit;
  ctx.font = font;
  const raw = ctx.measureText(text).width;
  const w = Number.isFinite(raw) && raw > 0 ? raw : fallback;
  if (drawnWidthCache.size >= DRAWN_WIDTH_LIMIT) {
    const oldest = drawnWidthCache.keys().next();
    if (!oldest.done) drawnWidthCache.delete(oldest.value);
  }
  drawnWidthCache.set(key, w);
  return w;
}

/**
 * Where each part of a row starts once every run of text takes the width it is
 * drawn at (`drawn`, per part) and not the width the layout measured: its layout
 * x plus what the parts before it grew by. `grown` is what the row grew by. Pure.
 */
export function drawnStarts(parts: readonly { readonly x: number; readonly width: number }[], drawn: readonly number[]): { starts: number[]; grown: number } {
  const starts: number[] = [];
  let grown = 0;
  parts.forEach((part, i) => {
    starts.push(part.x + grown);
    const d = drawn[i];
    if (Number.isFinite(d)) grown += d - part.width;
  });
  return { starts, grown };
}

/**
 * Text with math: runs of text are filled like plain lines, formulas as paths
 * in the same colour. Invalid TeX shows its source in red over a dashed line.
 * Each part starts where the parts before it end as drawn (drawnWidth).
 */
function drawMathRows(ctx: Ctx2D, f: Frame, block: TextBlock, rows: readonly MathRow[], view: Box, pr: number): void {
  const k = block.fontSize / REF_FONT_PX;
  const s = k * f.z;
  const screenPx = block.fontSize * f.z;
  const font = fontCss(block.family, REF_FONT_PX);
  const fm = fontMetrics(ctx, font);
  // As in the plain path: where CSS puts the baseline of a normal line, in REF units.
  const textBase = (block.lineHeight / k - (fm.ascent + fm.descent)) / 2 + fm.ascent;
  // Dark text means a light background (and the other way round), in either theme.
  const errorColor = lightness(block.color) > 0.5 ? MATH_ERROR.dark : MATH_ERROR.light;
  const anchor = (lx: number, ly: number): boolean => {
    const ax = sx(f, lx, ly);
    const ay = sy(f, lx, ly);
    if (!allFinite(pr * s * f.cos, pr * s * f.sin, pr * ax, pr * ay)) return false;
    ctx.setTransform(pr * s * f.cos, pr * s * f.sin, -pr * s * f.sin, pr * s * f.cos, pr * ax, pr * ay);
    return true;
  };
  const bars = new PathBuilder(view);
  ctx.save();
  for (const row of rows) {
    const top = block.top + row.y * k;
    const h = row.height * k;
    const align = row.baseline !== null ? 'center' : block.align;
    // Each run of text takes the width it is drawn at here, so the space before a formula is never swallowed.
    const placed = drawnStarts(
      row.parts,
      row.parts.map((part) => ('graphic' in part || screenPx < MIN_TEXT_PX ? part.width : drawnWidth(ctx, font, part.text, part.width))),
    );
    const w = (row.width + placed.grown) * k;
    const x0 = block.left + (align === 'center' ? (block.width - w) / 2 : align === 'right' ? block.width - w : 0);
    // A margin for glyphs that overhang their row.
    const m = block.fontSize * 0.2;
    const xs = [sx(f, x0 - m, top - m), sx(f, x0 + w + m, top - m), sx(f, x0 + w + m, top + h + m), sx(f, x0 - m, top + h + m)];
    const ys = [sy(f, x0 - m, top - m), sy(f, x0 + w + m, top - m), sy(f, x0 + w + m, top + h + m), sy(f, x0 - m, top + h + m)];
    if (row.parts.length === 0 || !boxIntersects(view, Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys))) continue;
    if (screenPx < MIN_TEXT_PX) {
      const y0 = top + h * 0.3;
      const y1 = top + h * 0.7;
      bars.polygon([sx(f, x0, y0), sy(f, x0, y0), sx(f, x0 + w, y0), sy(f, x0 + w, y0), sx(f, x0 + w, y1), sy(f, x0 + w, y1), sx(f, x0, y1), sy(f, x0, y1)]);
      continue;
    }
    const baseline = top + (row.baseline ?? row.above + textBase) * k;
    for (const [i, part] of row.parts.entries()) {
      if (!anchor(x0 + placed.starts[i] * k, baseline)) continue;
      if ('graphic' in part) {
        ctx.scale(part.scale, part.scale);
        drawGraphic(ctx, part.graphic, block.color);
        continue;
      }
      ctx.font = font;
      ctx.textAlign = 'left';
      ctx.textBaseline = 'alphabetic';
      ctx.fillStyle = part.error ? errorColor : block.color;
      ctx.fillText(part.text, 0, 0);
      if (part.error) {
        ctx.strokeStyle = errorColor;
        ctx.lineWidth = REF_FONT_PX * 0.05;
        ctx.setLineDash([REF_FONT_PX * 0.12, REF_FONT_PX * 0.09]);
        ctx.beginPath();
        ctx.moveTo(0, REF_FONT_PX * 0.2);
        ctx.lineTo(part.width, REF_FONT_PX * 0.2);
        ctx.stroke();
        ctx.setLineDash([]);
      }
    }
  }
  ctx.restore();
  if (screenPx < MIN_TEXT_PX && screenPx * 0.5 >= 0.05) {
    ctx.save();
    ctx.globalAlpha *= 0.3;
    ctx.fillStyle = block.color;
    fillPath(ctx, bars);
    ctx.restore();
  }
}

const layoutCache = new WeakMap<WBElement, { layout: TextLayout; generation: number }>();

/** Label / text layout, cached per (immutable) element. */
function elementLayout(el: ShapeElement | TextElement): TextLayout {
  const generation = mathGeneration();
  const hit = layoutCache.get(el);
  if (hit && hit.generation === generation) return hit.layout;
  let layout: TextLayout;
  if (el.type === 'text') {
    layout = layoutText(el.text, el.style, null);
  } else {
    const pad = labelPadding(el.style) + labelInset(el);
    layout = layoutText(el.text, el.style, Math.max(0, finite(el.w) - 2 * pad), { shrink: true });
  }
  layoutCache.set(el, { layout, generation });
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
    const sp = outlined(lw) ? shapePath(el, f, viewBox(vp.w, vp.h, 8), lw / 2) : path;
    strokeAt(ctx, sp, stroke, lw, el.style.dash);
  }

  if (el.text === '' || el.id === opts.editingId) return;
  const layout = elementLayout(el);
  const pad = labelPadding(el.style);
  // Clear of rounded corners (core/corners.ts; 0 without a cornerRadius).
  const side = pad + labelInset(el);
  const w = finite(el.w);
  const h = finite(el.h);
  drawTextBlock(
    ctx,
    f,
    {
      lines: layout.lines,
      rows: layout.rows,
      fontSize: el.style.fontSize,
      family: el.style.fontFamily,
      align: isNote ? el.style.textAlign : 'center',
      left: side,
      width: Math.max(0, w - 2 * side),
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
      rows: layout.rows,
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

interface HighlightPass {
  readonly blend: GlobalCompositeOperation;
  readonly alpha: number;
}
const HIGHLIGHT_PASSES: Readonly<Record<'light' | 'dark', readonly HighlightPass[]>> = {
  light: [
    { blend: 'multiply', alpha: 0.4 },
    // Enough to be seen over black areas of pictures, where multiply does nothing.
    { blend: 'source-over', alpha: 0.2 },
  ],
  dark: [
    { blend: 'source-over', alpha: 0.34 },
    { blend: 'screen', alpha: 0.3 },
  ],
};

function drawPathElement(ctx: Ctx2D, el: PathElement, f: Frame, vp: Viewport, opts: RenderOptions): void {
  const color = resolveColor(el.style.stroke, opts.theme);
  let lw = lineWidthPx(el, f.z);
  if (color === 'transparent' || lw <= 0) return;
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
  const widths = shownWidths(el);
  if (widths) {
    let min = Infinity;
    let max = 0;
    for (const v of widths) {
      if (v < min) min = v;
      if (v > max) max = v;
    }
    if (same) lw *= max;
    else if (!(((max - min) * lw) / 4 > WIDTH_TOLERANCE)) {
      // Too little to see (and what a board zoomed far out is full of): an even stroke of the width in between.
      lw *= (min + max) / 2;
    } else {
      const view = viewBox(vp.w, vp.h, 8);
      const half = Float64Array.from(widths, (v) => (v * lw) / 2);
      ctx.save();
      ctx.fillStyle = color;
      fillPolygons(ctx, widthsOutline(flattenWidths(xs, ys, half, view), view));
      ctx.restore();
      return;
    }
  }
  // A highlighter is painted twice: a blend that keeps what is under it readable, and a
  // faint ordinary wash so it still shows where that blend does nothing (multiply over
  // black, screen over a white PDF page).
  const passes: readonly (HighlightPass | null)[] = el.highlighter ? HIGHLIGHT_PASSES[opts.theme] : [null];
  const paint = (draw: () => void): void => {
    for (const pass of passes) {
      ctx.save();
      if (pass) {
        ctx.globalAlpha *= pass.alpha;
        ctx.globalCompositeOperation = pass.blend;
      }
      draw();
      ctx.restore();
    }
  };
  if (same) {
    // Single point: a filled dot the size of the pen.
    const r = lw / 2;
    const p = new PathBuilder(viewBox(vp.w, vp.h, 8)).arc(xs[0], ys[0], r, 0, 0, r, 0, Math.PI * 2).close();
    paint(() => {
      ctx.fillStyle = color;
      fillPath(ctx, p);
    });
    return;
  }
  // Smooth quadratic curve through the segment midpoints.
  const p = strokeBuilder(vp, lw);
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
  paint(() => strokeAt(ctx, p, color, lw, el.highlighter ? 'solid' : el.style.dash));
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
  const builder = (): PathBuilder => strokeBuilder(vp, lw, headLen);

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

  const shaft = builder();
  const s0x = quadAt(Sx, Cx, Ex, t0);
  const s0y = quadAt(Sy, Cy, Ey, t0);
  const s1x = quadAt(Sx, Cx, Ex, t1);
  const s1y = quadAt(Sy, Cy, Ey, t1);
  shaft.moveTo(t0 === 0 ? Sx : s0x, t0 === 0 ? Sy : s0y);
  if (curved) shaft.quadTo(quadBlossom(Sx, Cx, Ex, t0, t1), quadBlossom(Sy, Cy, Ey, t0, t1), t1 === 1 ? Ex : s1x, t1 === 1 ? Ey : s1y);
  else shaft.lineTo(t1 === 1 ? Ex : s1x, t1 === 1 ? Ey : s1y);

  // Heads: open V arrows share the shaft's stroke (one stroke call = no alpha overlap).
  const heads = builder();
  const filled = builder();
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

  const dashed = dashPattern(el.style.dash, lw) !== null;
  if (!dashed) shaft.subs.push(...heads.subs);
  strokeAt(ctx, shaft, color, lw, el.style.dash);
  if (dashed && heads.subs.length > 0) strokeAt(ctx, heads, color, lw, 'solid');
  if (filled.subs.length > 0) {
    ctx.fillStyle = color;
    fillPath(ctx, filled);
    // Same-width round stroke gives the triangle the soft corners of the rest of the drawing.
    strokeAt(ctx, filled, color, lw, 'solid');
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

/** True when every number is finite (canvas matrices silently misbehave otherwise). */
function allFinite(...ns: number[]): boolean {
  for (const n of ns) if (!Number.isFinite(n)) return false;
  return true;
}

/**
 * A page of a PDF: white paper until its first bitmap arrives, then the
 * whole-page bitmap and, when magnified beyond that, a sharp bitmap of the
 * visible region over it (see pdf/pages.ts).
 */
function drawPdfPage(ctx: Ctx2D, el: ImageElement, f: Frame, w: number, h: number, vp: Viewport, opts: RenderOptions): void {
  const visible = visibleUnitRect({ cx: f.cx, cy: f.cy, cos: f.cos, sin: f.sin, w: w * f.z, h: h * f.z }, vp);
  if (!visible) return;
  const pr = opts.pixelRatio;
  const page = opts.images.getPage(el, w * f.z * pr, h * f.z * pr, visible);
  if (!page) {
    const view = viewBox(vp.w, vp.h, 8);
    ctx.fillStyle = '#ffffff';
    fillPath(ctx, roundRect(new PathBuilder(view), f, 0, 0, w, h, 0));
    const size = Math.min(36, Math.min(w, h) * f.z * 0.35);
    if (size >= 6) {
      const status = opts.images.pageStatus(el);
      drawImageGlyph(ctx, f, size, CARD.light.icon, status === 'error' || status === 'missing', view);
    }
    return;
  }
  const { base, detail } = page;
  // Translucent pages must not be painted twice where the region covers everything in view.
  if (base && !(detail && ctx.globalAlpha < 1 && covers(detail, visible))) drawPdfLayer(ctx, base, f, w, h, visible, pr);
  if (detail) drawPdfLayer(ctx, detail, f, w, h, visible, pr);
}

/** The visible part of one page bitmap, in its place on the element. */
function drawPdfLayer(ctx: Ctx2D, layer: PdfLayer, f: Frame, w: number, h: number, visible: UnitRect, pr: number): void {
  const du = layer.u1 - layer.u0;
  const dv = layer.v1 - layer.v0;
  if (!(du > 0 && dv > 0 && layer.width > 0 && layer.height > 0)) return;
  // Visible part in bitmap px.
  const i0 = Math.max(0, Math.floor(((visible.u0 - layer.u0) / du) * layer.width));
  const j0 = Math.max(0, Math.floor(((visible.v0 - layer.v0) / dv) * layer.height));
  const i1 = Math.min(layer.width, Math.ceil(((visible.u1 - layer.u0) / du) * layer.width));
  const j1 = Math.min(layer.height, Math.ceil(((visible.v1 - layer.v0) / dv) * layer.height));
  if (!(i1 > i0 && j1 > j0)) return;
  // Element-local world coordinates of its corners.
  const lx0 = (layer.u0 + (du * i0) / layer.width) * w;
  const ly0 = (layer.v0 + (dv * j0) / layer.height) * h;
  const lx1 = (layer.u0 + (du * i1) / layer.width) * w;
  const ly1 = (layer.v0 + (dv * j1) / layer.height) * h;
  const x = sx(f, lx0, ly0);
  const y = sy(f, lx0, ly0);
  if (!allFinite(x, y)) return;
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  if (f.sin === 0 && f.cos > 0) {
    // Whole device pixels: text rendered at this very size stays crisp.
    const left = Math.round(x * pr);
    const top = Math.round(y * pr);
    const right = Math.round(sx(f, lx1, ly1) * pr);
    const bottom = Math.round(sy(f, lx1, ly1) * pr);
    if (!allFinite(left, top, right, bottom)) return;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.drawImage(layer.source, i0, j0, i1 - i0, j1 - j0, left, top, right - left, bottom - top);
    return;
  }
  const a = (f.ux * (lx1 - lx0)) / (i1 - i0);
  const b = (f.uy * (lx1 - lx0)) / (i1 - i0);
  const c = (f.vx * (ly1 - ly0)) / (j1 - j0);
  const d = (f.vy * (ly1 - ly0)) / (j1 - j0);
  if (!allFinite(pr * a, pr * b, pr * c, pr * d, pr * x, pr * y)) return;
  ctx.setTransform(pr * a, pr * b, pr * c, pr * d, pr * x, pr * y);
  ctx.drawImage(layer.source, i0, j0, i1 - i0, j1 - j0, 0, 0, i1 - i0, j1 - j0);
}

/**
 * Images. The bitmap comes from the cache's level of detail for the
 * on-screen size (rasters: the smallest power-of-two downscale at least as
 * large as the device px drawn). Source-rect math is in NATURAL px and scaled
 * to the returned level.
 *
 * Precision: far zoomed-in rasters (few visible source pixels, no
 * smoothing) draw each visible source pixel as a flat rectangle in the
 * element's rotated frame anchored at the viewport centre, with its edges
 * computed in float64 and clamped to the viewport, so edges stay exact at any
 * zoom and rotation. Otherwise the visible source sub-rectangle is drawn with
 * a transform anchored at its own corner. Known limitation: SVG images (and
 * text glyphs) magnified so far that a single source px / glyph spans more
 * than ~1e7 screen px are positioned with float32 canvas precision (edges
 * may move in steps of a few px); matrices are only checked to be finite.
 */
function drawImageElement(ctx: Ctx2D, el: ImageElement, f: Frame, vp: Viewport, opts: RenderOptions): void {
  const w = finite(el.w);
  const h = finite(el.h);
  if (!(w > 0) || !(h > 0)) return;
  if (el.page !== undefined) {
    drawPdfPage(ctx, el, f, w, h, vp, opts);
    return;
  }
  const pr = opts.pixelRatio;
  const wantW = w * f.z * pr;
  const wantH = h * f.z * pr;
  const img = opts.images.get(el.assetId, Number.isFinite(wantW) && Number.isFinite(wantH) ? { width: wantW, height: wantH } : null);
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
  // Source px of the returned bitmap per natural px.
  const kx = img.sourceWidth / iw;
  const ky = img.sourceHeight / ih;
  // Matrix image px -> screen: x' = a*ix + c*iy + e, y' = b*ix + d*iy + f.
  const a = (f.ux * w) / iw;
  const b = (f.uy * w) / iw;
  const c = (f.vx * h) / ih;
  const d = (f.vy * h) / ih;
  const e0 = sx(f, 0, 0);
  const f0 = sy(f, 0, 0);
  const det = a * d - b * c;
  if (!Number.isFinite(det) || det === 0 || !allFinite(e0, f0, kx, ky)) return;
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
  const fullRes = kx === 1 && ky === 1;

  if (!vector && !ctx.imageSmoothingEnabled && fullRes && (i1 - i0) * (j1 - j0) <= 4096) {
    drawSourcePixels(ctx, img.source, f, e0, f0, (f.z * w) / iw, (f.z * h) / ih, iw, ih, vp, pr);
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
  if (!allFinite(pr * a, pr * b, pr * c, pr * d, pr * tx, pr * ty)) return;
  ctx.setTransform(pr * a, pr * b, pr * c, pr * d, pr * tx, pr * ty);
  ctx.drawImage(img.source, i0 * kx, j0 * ky, (i1 - i0) * kx, (j1 - j0) * ky, 0, 0, i1 - i0, j1 - j0);
}

/**
 * Few visible source pixels, no smoothing: each is one flat colour, drawn as
 * a rectangle in the element's (rotated) frame anchored at the viewport
 * centre. Its edges are computed in float64 and clamped to the viewport's
 * extent in that frame, so every number handed to the canvas is small.
 * `pa` / `pb` = screen px per source px along the element's x / y axes.
 *
 * Neighbouring rectangles share exactly the same whole device-pixel edge
 * (pixelEdges), so nothing is anti-aliased, nothing overlaps and every device
 * pixel is painted once: the element's opacity and partly transparent source
 * pixels composite once, with no seams. Unrotated, the rectangles go straight
 * onto the canvas in device space; rotated, they are drawn axis-aligned into
 * a scratch layer in the element's frame, which is then drawn rotated (and
 * smoothed) in one drawImage at the element's opacity.
 */
function drawSourcePixels(
  ctx: Ctx2D,
  source: CanvasImageSource,
  f: Frame,
  e0: number,
  f0: number,
  pa: number,
  pb: number,
  iw: number,
  ih: number,
  vp: Viewport,
  pr: number,
): void {
  const ox = vp.w / 2;
  const oy = vp.h / 2;
  // Image top-left in the frame (axes: element x / y, origin: viewport centre).
  const X0 = (e0 - ox) * f.cos + (f0 - oy) * f.sin;
  const Y0 = -(e0 - ox) * f.sin + (f0 - oy) * f.cos;
  const R = Math.hypot(vp.w, vp.h) / 2 + 2;
  if (!allFinite(X0, Y0, pa, pb) || !(pa > 0) || !(pb > 0)) return;
  const i0 = Math.max(0, Math.floor((-R - X0) / pa));
  const i1 = Math.min(iw, Math.ceil((R - X0) / pa));
  const j0 = Math.max(0, Math.floor((-R - Y0) / pb));
  const j1 = Math.min(ih, Math.ceil((R - Y0) / pb));
  if (!(i1 > i0) || !(j1 > j0)) return;
  const clampR = (v: number): number => Math.min(R, Math.max(-R, v));
  if (f.sin === 0 && f.cos > 0) {
    // Frame axes = screen axes: device x = pr * (frame x + ox).
    const xs = pixelEdges(X0, pa, i0, i1, -R, R, pr, ox);
    const ys = pixelEdges(Y0, pb, j0, j1, -R, R, pr, oy);
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    fillSourcePixels(ctx, source, xs, ys, i0, j0);
    return;
  }
  // Rotated: an axis-aligned layer over the visible rectangles, in layer px.
  const xa = clampR(X0 + pa * i0);
  const ya = clampR(Y0 + pb * j0);
  const spanX = clampR(X0 + pa * i1) - xa;
  const spanY = clampR(Y0 + pb * j1) - ya;
  if (!(spanX > 0) || !(spanY > 0)) return;
  // Layer px per screen px: the device ratio, lowered for a huge layer.
  const k = Math.min(pr, Math.sqrt(MAX_PIXEL_LAYER_AREA / (spanX * spanY)));
  const xs = pixelEdges(X0, pa, i0, i1, -R, R, k, -xa);
  const ys = pixelEdges(Y0, pb, j0, j1, -R, R, k, -ya);
  const lw = Math.max(1, xs[xs.length - 1]);
  const lh = Math.max(1, ys[ys.length - 1]);
  const layer = pixelLayer(lw, lh);
  if (!layer) return;
  layer.ctx.setTransform(1, 0, 0, 1, 0, 0);
  layer.ctx.globalAlpha = 1;
  layer.ctx.globalCompositeOperation = 'source-over';
  layer.ctx.clearRect(0, 0, lw, lh);
  layer.ctx.imageSmoothingEnabled = false;
  fillSourcePixels(layer.ctx, source, xs, ys, i0, j0);
  ctx.setTransform(pr * f.cos, pr * f.sin, -pr * f.sin, pr * f.cos, pr * ox, pr * oy);
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(layer.canvas, 0, 0, lw, lh, xa, ya, lw / k, lh / k);
}

/** Largest scratch layer (in px) for rotated per-pixel drawing; bigger layers drop resolution. */
const MAX_PIXEL_LAYER_AREA = 16e6;

/**
 * Whole-pixel edges of source columns (or rows) i0..i1: entry n is
 * round(scale * (clamp(start + step * (i0 + n), lo, hi) + shift)). Pure and
 * computed in float64, so neighbours share one edge exactly at any zoom.
 */
export function pixelEdges(start: number, step: number, i0: number, i1: number, lo: number, hi: number, scale: number, shift: number): number[] {
  const out: number[] = [];
  for (let i = i0; i <= i1; i++) out.push(Math.round(scale * (Math.min(hi, Math.max(lo, start + step * i)) + shift)));
  return out;
}

/** One drawImage per source pixel between the given whole-pixel edges (current transform = identity in those px). */
function fillSourcePixels(ctx: Ctx2D, source: CanvasImageSource, xs: readonly number[], ys: readonly number[], i0: number, j0: number): void {
  for (let r = 0; r + 1 < ys.length; r++) {
    const h = ys[r + 1] - ys[r];
    if (!(h > 0)) continue;
    for (let q = 0; q + 1 < xs.length; q++) {
      const w = xs[q + 1] - xs[q];
      if (w > 0) ctx.drawImage(source, i0 + q, j0 + r, 1, 1, xs[q], ys[r], w, h);
    }
  }
}

let scratchLayer: { canvas: HTMLCanvasElement | OffscreenCanvas; ctx: Ctx2D } | null = null;

/** Shared scratch canvas of at least w x h px (null where no canvas is available). */
function pixelLayer(w: number, h: number): { canvas: HTMLCanvasElement | OffscreenCanvas; ctx: Ctx2D } | null {
  if (!scratchLayer) {
    if (typeof OffscreenCanvas !== 'undefined') {
      const canvas = new OffscreenCanvas(1, 1);
      const ctx = canvas.getContext('2d');
      if (ctx) scratchLayer = { canvas, ctx };
    } else if (typeof document !== 'undefined') {
      const canvas = document.createElement('canvas');
      const ctx = canvas.getContext('2d');
      if (ctx) scratchLayer = { canvas, ctx };
    }
    if (!scratchLayer) return null;
  }
  const { canvas } = scratchLayer;
  // Grow to fit; shrink back when far bigger than needed so a deep zoom does not pin memory.
  if (canvas.width < w || canvas.height < h || canvas.width * canvas.height > 4 * w * h + 4e6) {
    canvas.width = w;
    canvas.height = h;
  }
  return scratchLayer;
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
  const hair = u * f.z;
  const view = viewBox(vp.w, vp.h, hair * 2 + 8);

  const card = new PathBuilder(view);
  roundRect(card, f, 0, 0, w, h, 10 * u);
  ctx.fillStyle = theme.surface;
  fillPath(ctx, card);
  const cardLine = outlined(hair) ? roundRect(strokeBuilder(vp, hair), f, 0, 0, w, h, 10 * u) : card;
  strokeAt(ctx, cardLine, theme.border, hair, 'solid');

  // Document glyph: page with a folded corner.
  const gx = 16 * u;
  const gy = 13 * u;
  const gw = 28 * u;
  const gh = 38 * u;
  const fold = 9 * u;
  const pagePoly = (p: PathBuilder): PathBuilder =>
    p.polygon([
      sx(f, gx, gy), sy(f, gx, gy),
      sx(f, gx + gw - fold, gy), sy(f, gx + gw - fold, gy),
      sx(f, gx + gw, gy + fold), sy(f, gx + gw, gy + fold),
      sx(f, gx + gw, gy + gh), sy(f, gx + gw, gy + gh),
      sx(f, gx, gy + gh), sy(f, gx, gy + gh),
    ]);
  ctx.fillStyle = theme.tint;
  fillPath(ctx, pagePoly(new PathBuilder(view)));
  const pageLw = 1.5 * u * f.z;
  const pageLine = pagePoly(strokeBuilder(vp, pageLw))
    .moveTo(sx(f, gx + gw - fold, gy), sy(f, gx + gw - fold, gy))
    .lineTo(sx(f, gx + gw - fold, gy + fold), sy(f, gx + gw - fold, gy + fold))
    .lineTo(sx(f, gx + gw, gy + fold), sy(f, gx + gw, gy + fold));
  strokeAt(ctx, pageLine, theme.ink2, pageLw, 'solid');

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

/** Hands src/graph/render.ts a context whose origin is the element's top-left, in CSS px. */
function drawGraphElement(ctx: Ctx2D, el: GraphElement, f: Frame, opts: RenderOptions): void {
  const w = finite(el.w) * f.z;
  const h = finite(el.h) * f.z;
  const x = sx(f, 0, 0);
  const y = sy(f, 0, 0);
  const pr = opts.pixelRatio;
  if (!(w > 0 && h > 0) || !allFinite(w, h, x, y)) return;
  ctx.setTransform(pr * f.cos, pr * f.sin, -pr * f.sin, pr * f.cos, pr * x, pr * y);
  drawGraph(ctx, el, w, h, opts.theme);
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
      case 'graph':
        drawGraphElement(ctx, el, frameOf(el, camera), o);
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
 *  - style.cornerRadius, when set, replaces those radii (and rounds diamonds): core/corners.ts.
 *  - dashes: dashed = [4, 3] * strokeWidth, dotted = [0.1, 2.2] * strokeWidth with round caps.
 *  - all strokes use round joins and caps, at their true width at every zoom.
 *  - pen paths: smooth quadratic curve through segment midpoints; single point = filled dot;
 *    with `widths` (pressure, tilt) the width follows them along the curve (widths.ts).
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
  const pages: ImageElement[] = [];
  for (const el of elements) {
    const bounds = finiteBounds(el);
    if (bounds && !rectsIntersect(bounds, visible)) continue;
    drawOverPaper(ctx, el, pages, camera, viewport, opts);
    if (opts.theme === 'dark' && isPaper(el)) pages.push(el);
  }
}

/** Add the outline of a PDF page to the current path (base transform). */
function tracePage(ctx: Ctx2D, page: ImageElement, camera: Camera, view: Box): void {
  const outline = boxPath(page, frameOf(page, camera), view).subs[0];
  if (!outline) return;
  const pts = exceedsLimit(outline.pts) ? clipPolygon(outline.pts, view) : outline.pts;
  if (pts.length < 6) return;
  ctx.moveTo(pts[0], pts[1]);
  for (let i = 2; i + 1 < pts.length; i += 2) ctx.lineTo(pts[i], pts[i + 1]);
  ctx.closePath();
}

/**
 * drawElement, given the PDF pages under the element: in the dark theme the
 * part over a page is drawn in light colours (see paper.ts), the rest as usual.
 */
export function drawOverPaper(
  ctx: Ctx2D,
  el: WBElement,
  pages: readonly ImageElement[],
  camera: Camera,
  viewport: Viewport,
  opts: RenderOptions,
): void {
  const under = opts.theme === 'dark' ? paperUnder(el, pages) : null;
  if (under === null) {
    drawElement(ctx, el, camera, viewport, opts);
    return;
  }
  const onPaper: RenderOptions = { ...opts, theme: 'light' };
  if (under === 'whole') {
    drawElement(ctx, el, camera, viewport, onPaper);
    return;
  }
  const pr = opts.pixelRatio > 0 ? opts.pixelRatio : 1;
  const view = viewBox(viewport.w, viewport.h, 8);
  // Off the pages: everything outside each of them in turn.
  ctx.save();
  for (const page of under) {
    ctx.setTransform(pr, 0, 0, pr, 0, 0);
    ctx.beginPath();
    ctx.rect(view.x0, view.y0, view.x1 - view.x0, view.y1 - view.y0);
    tracePage(ctx, page, camera, view);
    ctx.clip('evenodd');
  }
  drawElement(ctx, el, camera, viewport, opts);
  ctx.restore();
  // On the pages.
  ctx.save();
  ctx.setTransform(pr, 0, 0, pr, 0, 0);
  ctx.beginPath();
  for (const page of under) tracePage(ctx, page, camera, view);
  ctx.clip();
  drawElement(ctx, el, camera, viewport, onPaper);
  ctx.restore();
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
    // Not within a step of the corner: so far out that the numbers have no digits left for dots (and the loop below may never end).
    if (!(Math.abs(ox) <= 2 * s) || !(Math.abs(oy) <= 2 * s)) return;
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
