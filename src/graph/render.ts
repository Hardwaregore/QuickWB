/**
 * Paints graph elements on a 2D canvas (the board and export use the same
 * path). Everything is drawn in design units (view.ts) on a card in the theme's
 * colours.
 */
import { THEMES } from '../core/constants';
import type { Color, GraphElement, ThemeName } from '../core/types';
import { drawGraphic } from '../math/draw';
import { loadMath, typeset } from '../math/engine';
import type { MathGraphic } from '../math/svg';
import { formatTick, niceTicks } from '../solve/plot';
import { graphScene, type Scene, type Scene2D, type Scene3D } from './scene';
import { BOX_Z, designSize, layout2D, projector, type Projected, type Size } from './view';

type Ctx = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;

/** Past this many px per design unit only the card is painted. */
const MAX_SCALE = 400;
/** Text smaller than this many px on screen is left out. */
const MIN_TEXT_PX = 3;
const FONT = 'system-ui, -apple-system, "Segoe UI", Roboto, sans-serif';

interface Palette {
  readonly surface: string;
  readonly border: string;
  readonly ink: string;
  readonly ink2: string;
  readonly grid: string;
  readonly axis: string;
}

const PALETTES: Record<ThemeName, Palette> = {
  light: { surface: '#ffffff', border: '#d9dbe0', ink: THEMES.light.ink, ink2: '#5c5f66', grid: '#e9ebef', axis: '#7d8089' },
  dark: { surface: '#1f1f24', border: '#3d3d45', ink: THEMES.dark.ink, ink2: '#a3a6af', grid: '#313139', axis: '#8b8e97' },
};

const HEX = /^#(?:[0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i;

function css(color: Color, theme: ThemeName): string {
  return color !== 'ink' && HEX.test(color) ? color : PALETTES[theme].ink;
}

type Rgb = readonly [number, number, number];

function rgb(hex: string): Rgb {
  const h = hex.length < 7 ? hex.slice(1, 4).replace(/./g, '$&$&') : hex.slice(1, 7);
  const n = parseInt(h, 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

const mix = (a: Rgb, b: Rgb, t: number): Rgb => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];

const rgbCss = (c: Rgb, k = 1): string => `rgb(${Math.round(c[0] * k)},${Math.round(c[1] * k)},${Math.round(c[2] * k)})`;

function cardPath(ctx: Ctx, w: number, h: number, r: number): void {
  const k = Math.max(0, Math.min(r, w / 2, h / 2));
  ctx.beginPath();
  ctx.moveTo(k, 0);
  ctx.arcTo(w, 0, w, h, k);
  ctx.arcTo(w, h, 0, h, k);
  ctx.arcTo(0, h, 0, 0, k);
  ctx.arcTo(0, 0, w, 0, k);
  ctx.closePath();
}

/** At extreme zoom: a flat card over the part of the box that is on the canvas. */
function fillVisible(ctx: Ctx, width: number, height: number, color: string): void {
  let x0 = 0;
  let y0 = 0;
  let x1 = width;
  let y1 = height;
  const m = typeof ctx.getTransform === 'function' ? ctx.getTransform() : null;
  if (m && ctx.canvas && m.b === 0 && m.c === 0 && m.a > 0 && m.d > 0) {
    x0 = Math.max(x0, -m.e / m.a);
    y0 = Math.max(y0, -m.f / m.d);
    x1 = Math.min(x1, (ctx.canvas.width - m.e) / m.a);
    y1 = Math.min(y1, (ctx.canvas.height - m.f) / m.d);
  }
  if (!(x1 > x0 && y1 > y0)) return;
  ctx.fillStyle = color;
  ctx.fillRect(x0, y0, x1 - x0, y1 - y0);
}

function font(ctx: Ctx, size: number, weight = 400): void {
  ctx.font = `${weight} ${size}px ${FONT}`;
}

/** `text` cut to `max` design units with an ellipsis. */
function fitText(ctx: Ctx, text: string, max: number): string {
  if (ctx.measureText(text).width <= max) return text;
  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (ctx.measureText(`${text.slice(0, mid)}…`).width <= max) lo = mid;
    else hi = mid - 1;
  }
  return `${text.slice(0, lo)}…`;
}

function line(ctx: Ctx, x0: number, y0: number, x1: number, y1: number): void {
  ctx.moveTo(x0, y0);
  ctx.lineTo(x1, y1);
}

/** Em size of the typeset legend lines, px. */
const LEGEND_EM = 12;

function legend(ctx: Ctx, scene: Scene, theme: ThemeName, right: number, top: number, width: number, height: number): void {
  const palette = PALETTES[theme];
  const minRow = 16;
  const maxRows = Math.floor((height - 8) / minRow);
  const rows = Math.min(scene.legend.length + (scene.paramText ? 1 : 0), maxRows);
  if (rows <= 0 || width < 90) return;
  font(ctx, 11);
  const max = Math.min(width * 0.6, 260);
  const curves = scene.legend.slice(0, scene.paramText ? rows - 1 : rows);
  // Formulas as LaTeX once the engine is here (it loads soon after start and the board repaints then); the plain line until.
  const formulas = curves.map((e): { graphic: MathGraphic; scale: number } | null => {
    if (e.tex === null) return null;
    const result = typeset(e.tex, false);
    if (result === null) {
      void loadMath();
      return null;
    }
    const graphic = result.graphic;
    if (!graphic || graphic.width <= 0) return null;
    const scale = Math.min(LEGEND_EM / 1000, (max - 22) / graphic.width);
    return { graphic, scale };
  });
  const texts = curves.map((e, i) => (formulas[i] ? '' : fitText(ctx, e.text, max - 22)));
  const heights = curves.map((_, i) => {
    const f = formulas[i];
    return f ? Math.max(minRow, Math.ceil((f.graphic.ascent + f.graphic.descent) * f.scale) + 6) : minRow;
  });
  const params = scene.paramText ? fitText(ctx, scene.paramText, max - 4) : '';
  let w = params ? ctx.measureText(params).width : 0;
  curves.forEach((_, i) => {
    const f = formulas[i];
    w = Math.max(w, (f ? f.graphic.width * f.scale : ctx.measureText(texts[i]).width) + 18);
  });
  w += 12;
  const h = heights.reduce((a, b) => a + b, 0) + (params ? minRow : 0) + 6;
  const x = right - w - 6;
  const y = top + 6;
  ctx.save();
  ctx.translate(x, y);
  cardPath(ctx, w, h, 5);
  ctx.save();
  ctx.globalAlpha *= 0.86;
  ctx.fillStyle = palette.surface;
  ctx.fill();
  ctx.restore();
  ctx.strokeStyle = palette.border;
  ctx.lineWidth = 1;
  ctx.stroke();
  ctx.restore();
  ctx.textAlign = 'left';
  ctx.textBaseline = 'middle';
  let top0 = y + 3;
  curves.forEach((entry, i) => {
    const cy = top0 + heights[i] / 2;
    top0 += heights[i];
    ctx.beginPath();
    ctx.setLineDash(entry.dashed ? [4, 3] : []);
    ctx.strokeStyle = css(entry.color, theme);
    ctx.lineWidth = 2.5;
    line(ctx, x + 6, cy, x + 18, cy);
    ctx.stroke();
    ctx.setLineDash([]);
    const f = formulas[i];
    if (f) {
      const { graphic, scale } = f;
      ctx.save();
      // The middle of the formula's box on the row's middle.
      ctx.translate(x + 24, cy + ((graphic.ascent - graphic.descent) * scale) / 2);
      ctx.scale(scale, scale);
      drawGraphic(ctx, graphic, palette.ink);
      ctx.restore();
    } else {
      ctx.fillStyle = palette.ink;
      ctx.fillText(texts[i], x + 24, cy);
    }
  });
  if (params) {
    ctx.fillStyle = palette.ink2;
    ctx.fillText(params, x + 6, top0 + minRow / 2);
  }
}

function dot(ctx: Ctx, x: number, y: number, color: string, ring: string): void {
  ctx.beginPath();
  ctx.arc(x, y, 4, 0, Math.PI * 2);
  ctx.fillStyle = color;
  ctx.fill();
  ctx.lineWidth = 1.5;
  ctx.strokeStyle = ring;
  ctx.stroke();
}

function draw2D(ctx: Ctx, el: GraphElement, scene: Scene2D, size: Size, theme: ThemeName, text: boolean): void {
  const palette = PALETTES[theme];
  const layout = layout2D(size, el.title !== '', scene.win);
  const { plot, px, py } = layout;
  const right = plot.x + plot.w;
  const bottom = plot.y + plot.h;
  const { xMin, xMax, yMin, yMax } = scene.win;

  ctx.save();
  ctx.beginPath();
  ctx.rect(plot.x, plot.y, plot.w, plot.h);
  ctx.clip();

  ctx.beginPath();
  for (const t of layout.xTicks) line(ctx, px(t), plot.y, px(t), bottom);
  for (const t of layout.yTicks) line(ctx, plot.x, py(t), right, py(t));
  ctx.strokeStyle = palette.grid;
  ctx.lineWidth = 1;
  ctx.stroke();

  ctx.beginPath();
  if (xMin <= 0 && xMax >= 0) line(ctx, px(0), plot.y, px(0), bottom);
  if (yMin <= 0 && yMax >= 0) line(ctx, plot.x, py(0), right, py(0));
  ctx.strokeStyle = palette.axis;
  ctx.lineWidth = 1.25;
  ctx.stroke();

  ctx.lineJoin = 'round';
  ctx.lineCap = 'round';
  for (const s of scene.series) {
    ctx.beginPath();
    for (const points of s.lines) {
      for (let i = 0; i < points.length; i++) {
        if (i === 0) ctx.moveTo(px(points[i].x), py(points[i].y));
        else ctx.lineTo(px(points[i].x), py(points[i].y));
      }
    }
    ctx.setLineDash(s.dashed ? [7, 5] : []);
    ctx.strokeStyle = css(s.color, theme);
    ctx.lineWidth = 2;
    ctx.stroke();
  }
  ctx.setLineDash([]);

  font(ctx, 11);
  ctx.textBaseline = 'bottom';
  for (const s of scene.series) if (s.dot) dot(ctx, px(s.dot.x), py(s.dot.y), css(s.color, theme), palette.surface);
  for (const p of scene.points) {
    if (!(p.x >= xMin && p.x <= xMax && p.y >= yMin && p.y <= yMax)) continue;
    const x = px(p.x);
    const y = py(p.y);
    dot(ctx, x, y, css(p.color, theme), palette.surface);
    if (!text || p.label === '') continue;
    const onRight = x < plot.x + plot.w * 0.7;
    ctx.textAlign = onRight ? 'left' : 'right';
    ctx.fillStyle = palette.ink;
    ctx.fillText(p.label, x + (onRight ? 6 : -6), y - 4);
  }
  ctx.restore();

  ctx.strokeStyle = palette.border;
  ctx.lineWidth = 1;
  ctx.strokeRect(plot.x, plot.y, plot.w, plot.h);
  if (!text) return;

  font(ctx, 11);
  ctx.fillStyle = palette.ink2;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'top';
  for (const t of layout.xTicks) ctx.fillText(formatTick(t, layout.xStep), px(t), bottom + 5);
  ctx.textAlign = 'right';
  ctx.textBaseline = 'middle';
  for (const t of layout.yTicks) ctx.fillText(formatTick(t, layout.yStep), plot.x - 5, py(t));

  // Axis names inside the plot: bottom right for x, top left for y.
  font(ctx, 12, 600);
  ctx.fillStyle = palette.ink;
  ctx.textAlign = 'right';
  ctx.textBaseline = 'bottom';
  if (el.xLabel) ctx.fillText(fitText(ctx, el.xLabel, plot.w / 2), right - 5, bottom - 3);
  ctx.textAlign = 'left';
  ctx.textBaseline = 'top';
  if (el.yLabel) ctx.fillText(fitText(ctx, el.yLabel, plot.w / 3), plot.x + 5, plot.y + 4);

  legend(ctx, scene, theme, right, plot.y, plot.w, plot.h);
}

interface Face {
  readonly d: number;
  readonly points: readonly Projected[];
  readonly fill: string;
  readonly stroke: string;
  readonly width: number;
}

/** Light from over the viewer's left shoulder (screen x right, y up, towards the viewer). */
const LIGHT: Rgb = [-0.4, 0.55, 0.73];

function draw3D(ctx: Ctx, el: GraphElement, scene: Scene3D, size: Size, theme: ThemeName, text: boolean): void {
  const palette = PALETTES[theme];
  const project = projector(size, el.title !== '', el.yaw, el.pitch);
  const { box, n } = scene;
  const bx = (x: number): number => (2 * (x - box.xMin)) / (box.xMax - box.xMin) - 1;
  const by = (y: number): number => (2 * (y - box.yMin)) / (box.yMax - box.yMin) - 1;
  const bz = (z: number): number => ((2 * (z - box.zMin)) / (box.zMax - box.zMin) - 1) * BOX_Z;
  const xTicks = niceTicks(box.xMin, box.xMax, 4);
  const yTicks = niceTicks(box.yMin, box.yMax, 4);
  const zTicks = niceTicks(box.zMin, box.zMax, 4);
  const step = (ticks: number[]): number => (ticks.length > 1 ? ticks[1] - ticks[0] : 1);
  const segment = (a: Projected, b: Projected): void => line(ctx, a.x, a.y, b.x, b.y);
  ctx.lineJoin = 'round';
  ctx.lineCap = 'round';

  // Floor grid and the box.
  ctx.beginPath();
  for (const t of xTicks) segment(project(bx(t), -1, -BOX_Z), project(bx(t), 1, -BOX_Z));
  for (const t of yTicks) segment(project(-1, by(t), -BOX_Z), project(1, by(t), -BOX_Z));
  ctx.strokeStyle = palette.grid;
  ctx.lineWidth = 1;
  ctx.stroke();
  ctx.beginPath();
  for (const a of [-1, 1]) {
    for (const b of [-1, 1]) {
      segment(project(-1, a, b * BOX_Z), project(1, a, b * BOX_Z));
      segment(project(a, -1, b * BOX_Z), project(a, 1, b * BOX_Z));
      segment(project(a, b, -BOX_Z), project(a, b, BOX_Z));
    }
  }
  ctx.strokeStyle = palette.border;
  ctx.stroke();

  // Surfaces, far faces first (painter's algorithm), coloured by height and lit.
  const faces: Face[] = [];
  const origin = project(0, 0, 0);
  const unit = Math.hypot(project(1, 0, 0).x - origin.x, project(0, 1, 0).x - origin.x) || 1;
  for (const surface of scene.surfaces) {
    const base = rgb(surface.color === 'ink' || !HEX.test(surface.color) ? '#868e96' : surface.color);
    const low = mix(base, [20, 10, 60], 0.6);
    const high = mix(base, [255, 244, 150], 0.7);
    const side = n + 1;
    const vertices: (Projected | null)[] = new Array<Projected | null>(side * side);
    const levels = new Float64Array(side * side);
    for (let j = 0; j < side; j++) {
      for (let i = 0; i < side; i++) {
        const k = j * side + i;
        const z = surface.z[k];
        if (!Number.isFinite(z)) {
          vertices[k] = null;
          continue;
        }
        const level = bz(z);
        levels[k] = level;
        vertices[k] = project((2 * i) / n - 1, (2 * j) / n - 1, Math.max(-BOX_Z, Math.min(BOX_Z, level)));
      }
    }
    for (let j = 0; j < n; j++) {
      for (let i = 0; i < n; i++) {
        const k = j * side + i;
        const corners = [k, k + 1, k + side + 1, k + side];
        const [a, b, c, d] = corners.map((q) => vertices[q]);
        if (!a || !b || !c || !d) continue;
        // Wholly above or below the box: not part of the picture.
        if (corners.every((q) => levels[q] > BOX_Z) || corners.every((q) => levels[q] < -BOX_Z)) continue;
        let height = 0;
        for (const q of corners) height += Math.max(-BOX_Z, Math.min(BOX_Z, levels[q]));
        const t = height / 4 / BOX_Z / 2 + 0.5;
        const color = t < 0.5 ? mix(low, base, t * 2) : mix(base, high, t * 2 - 1);
        // Normal from the two diagonals, in view space.
        const ux = (c.x - a.x) / unit;
        const uy = (a.y - c.y) / unit;
        const uz = c.d - a.d;
        const vx = (d.x - b.x) / unit;
        const vy = (b.y - d.y) / unit;
        const vz = d.d - b.d;
        const nx = uy * vz - uz * vy;
        const ny = uz * vx - ux * vz;
        const nz = ux * vy - uy * vx;
        const length = Math.hypot(nx, ny, nz);
        // Both sides are lit: turn the normal towards the viewer.
        const facing = length > 0 ? ((nz < 0 ? -1 : 1) * (nx * LIGHT[0] + ny * LIGHT[1] + nz * LIGHT[2])) / length : 1;
        const shade = 0.62 + 0.38 * Math.max(0, facing);
        faces.push({
          d: (a.d + b.d + c.d + d.d) / 4,
          points: [a, b, c, d],
          fill: rgbCss(color, shade),
          stroke: rgbCss(color, shade * 0.72),
          width: 0.6,
        });
      }
    }
  }
  // 2D curves lie on the z = 0 plane (the floor when 0 is out of range).
  const zero = box.zMin <= 0 && box.zMax >= 0 ? bz(0) : -BOX_Z;
  for (const s of scene.series) {
    const color = css(s.color, theme);
    for (const points of s.lines) {
      for (let i = 0; i + 1 < points.length; i++) {
        const a = project(bx(points[i].x), by(points[i].y), zero);
        const b = project(bx(points[i + 1].x), by(points[i + 1].y), zero);
        faces.push({ d: (a.d + b.d) / 2 + 0.01, points: [a, b], fill: '', stroke: color, width: 2 });
      }
    }
  }
  faces.sort((a, b) => a.d - b.d);
  for (const face of faces) {
    ctx.beginPath();
    ctx.moveTo(face.points[0].x, face.points[0].y);
    for (let i = 1; i < face.points.length; i++) ctx.lineTo(face.points[i].x, face.points[i].y);
    if (face.fill) {
      ctx.closePath();
      ctx.fillStyle = face.fill;
      ctx.fill();
    }
    ctx.strokeStyle = face.stroke;
    ctx.lineWidth = face.width;
    ctx.stroke();
  }

  for (const s of scene.series) {
    if (!s.dot) continue;
    const p = project(bx(s.dot.x), by(s.dot.y), zero);
    dot(ctx, p.x, p.y, css(s.color, theme), palette.surface);
  }
  for (const point of scene.points) {
    if (!(point.x >= box.xMin && point.x <= box.xMax && point.y >= box.yMin && point.y <= box.yMax)) continue;
    const p = project(bx(point.x), by(point.y), zero);
    dot(ctx, p.x, p.y, css(point.color, theme), palette.surface);
  }

  // Axes: the bottom edges nearest to the viewer for x and y, the leftmost upright for z.
  const nearY = project(0, -1, -BOX_Z).d > project(0, 1, -BOX_Z).d ? -1 : 1;
  const nearX = project(-1, 0, -BOX_Z).d > project(1, 0, -BOX_Z).d ? -1 : 1;
  let zx = -1;
  let zy = -1;
  for (const a of [-1, 1]) {
    for (const b of [-1, 1]) {
      if (project(a, b, 0).x < project(zx, zy, 0).x - 1e-9) {
        zx = a;
        zy = b;
      }
    }
  }
  const zLength = Math.abs(project(zx, zy, BOX_Z).y - project(zx, zy, -BOX_Z).y);
  ctx.beginPath();
  segment(project(-1, nearY, -BOX_Z), project(1, nearY, -BOX_Z));
  segment(project(nearX, -1, -BOX_Z), project(nearX, 1, -BOX_Z));
  if (zLength > 1) segment(project(zx, zy, -BOX_Z), project(zx, zy, BOX_Z));
  ctx.strokeStyle = palette.axis;
  ctx.lineWidth = 1.25;
  ctx.stroke();
  if (!text) return;

  /** Text `offset` design units outwards (away from the box's axis) from a point on an edge. */
  const label = (s: string, at: Projected, from: Projected, offset: number): void => {
    let dx = at.x - from.x;
    let dy = at.y - from.y;
    const length = Math.hypot(dx, dy);
    if (length > 0.5) {
      dx /= length;
      dy /= length;
    } else {
      dx = 0;
      dy = 1;
    }
    ctx.fillText(s, at.x + dx * offset, at.y + dy * offset);
  };
  font(ctx, 11);
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillStyle = palette.ink2;
  const floor = project(0, 0, -BOX_Z);
  for (const t of xTicks) label(formatTick(t, step(xTicks)), project(bx(t), nearY, -BOX_Z), project(bx(t), 0, -BOX_Z), 12);
  for (const t of yTicks) label(formatTick(t, step(yTicks)), project(nearX, by(t), -BOX_Z), project(0, by(t), -BOX_Z), 12);
  if (zLength > 30) {
    for (const t of zTicks) label(formatTick(t, step(zTicks)), project(zx, zy, bz(t)), project(0, 0, bz(t)), 16);
  }
  font(ctx, 12, 600);
  ctx.fillStyle = palette.ink;
  label(el.xLabel || 'x', project(0, nearY, -BOX_Z), floor, 30);
  label(el.yLabel || 'y', project(nearX, 0, -BOX_Z), floor, 30);
  if (zLength > 30) label('z', project(zx, zy, BOX_Z), project(zx, zy, -BOX_Z), 12);

  legend(ctx, scene, theme, size.w - 4, el.title === '' ? 2 : 26, size.w - 16, size.h * 0.5);
}

/**
 * Paint a graph element. The context's origin is the element's top-left and one
 * unit is one CSS px; (width, height) is the element's size on screen.
 * globalAlpha is already set; leave the context state as found.
 */
export function drawGraph(ctx: Ctx, el: GraphElement, width: number, height: number, theme: ThemeName): void {
  if (!(width > 0 && height > 0) || !Number.isFinite(width) || !Number.isFinite(height)) return;
  const palette = PALETTES[theme] ?? PALETTES.light;
  const themeName: ThemeName = theme === 'dark' ? 'dark' : 'light';
  const size = designSize(el);
  const scale = width / size.w;
  ctx.save();
  try {
    if (!(scale <= MAX_SCALE)) {
      fillVisible(ctx, width, height, palette.surface);
      return;
    }
    if (width < 8 || height < 8) {
      ctx.fillStyle = palette.border;
      ctx.fillRect(0, 0, width, height);
      return;
    }
    ctx.scale(scale, scale);
    const card: Size = { w: size.w, h: height / scale };
    cardPath(ctx, card.w, card.h, 10);
    ctx.fillStyle = palette.surface;
    ctx.fill();
    ctx.strokeStyle = palette.border;
    ctx.lineWidth = 1;
    ctx.setLineDash([]);
    ctx.stroke();
    ctx.clip();

    const text = 11 * scale >= MIN_TEXT_PX;
    const scene = graphScene(el);
    if (scene.mode === '2d') draw2D(ctx, el, scene, size, themeName, text);
    else draw3D(ctx, el, scene, size, themeName, text);

    if (text && el.title !== '') {
      font(ctx, 14, 600);
      ctx.fillStyle = palette.ink;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(fitText(ctx, el.title, size.w - 24), size.w / 2, 16);
    }
  } finally {
    ctx.restore();
  }
}
