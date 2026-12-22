// render-clip.json, render-path.json, render-pure.json: src/render/{clip,path,widths,renderer,paper,images}.ts and
// src/pdf/geometry.ts on random input, small and astronomically large.
import './transformimports.mjs';
import * as clip from '../../../../src/render/clip.ts';
import * as W from '../../../../src/render/widths.ts';
import * as P from '../../../../src/render/paper.ts';
import * as pdf from '../../../../src/pdf/geometry.ts';
import { viewBox } from '../../../../src/render/path.ts';
import { drawnStarts, elementScreenOutline, ellipsize, formatBytes, pixelEdges, resolveColor, textColor } from '../../../../src/render/renderer.ts';
import { renderBounds } from '../../../../src/core/elements.ts';
import { fixedMeasurer, rng, writeFixture } from './lib.mjs';
import { TYPES, tools } from './elementgen.mjs';

const { levelFor, levelSize } = await import('../../../../src/render/images.ts');

const cases = (seed, n, make) => {
  const rand = rng(seed);
  return Array.from({ length: n }, (_, i) => make(rand, i));
};
const flat = (box) => [box.x0, box.y0, box.x1, box.y1];
const VIEW = { x0: -10, y0: -10, x1: 1010, y1: 760 };
/** Coordinates around the view, over a span from it to 1e13. */
const SPANS = [600, 3000, 1e5, 1e7, 1e10, 1e13];
const near = (r, span) => (r() - 0.5) * span + 400;

{
  const quads = cases(1, 90, (r, i) => {
    const span = SPANS[i % 6];
    const a = Array.from({ length: 6 }, () => near(r, span));
    const reach = i % 4 === 0 ? span * 0.1 : 0;
    const out = [];
    const lens = [];
    clip.flattenQuad(out, ...a, VIEW, 0.25, reach, lens);
    return { a, reach, out, lens };
  });
  const arcs = cases(2, 90, (r, i) => {
    const span = SPANS[i % 6];
    const [rx, ry, turn] = [r() * span, r() * span, r() * 6.3];
    // Large ones pass near the view, as they do on a board.
    const at = r() * 6.3;
    const [ax, ay, bx, by] = [rx * Math.cos(turn), rx * Math.sin(turn), -ry * Math.sin(turn), ry * Math.cos(turn)];
    const cx = near(r, 900) - ax * Math.cos(at) - bx * Math.sin(at);
    const cy = near(r, 900) - ay * Math.cos(at) - by * Math.sin(at);
    const t0 = r() * 6 - 3;
    const t1 = i % 3 === 0 ? t0 + 2 * Math.PI : t0 + (r() - 0.3) * 6;
    const reach = i % 5 === 0 ? span * 0.05 : 0;
    const a = [cx, cy, ax, ay, bx, by, t0, t1];
    const out = [];
    const lens = [];
    clip.flattenArc(out, ...a, VIEW, 0.25, reach, lens);
    return { a, reach, out, lens };
  });
  const lengths = cases(3, 40, (r, i) => {
    const q = Array.from({ length: 6 }, () => near(r, SPANS[i % 4]));
    const e = [r() * 100, r() * 100, r() * 100, r() * 100, r() * 6 - 3, r() * 12 - 3];
    return { q, quad: clip.quadLength(...q), e, arc: clip.arcLength(...e) };
  });
  const segments = cases(4, 80, (r, i) => {
    const a = Array.from({ length: 4 }, () => near(r, SPANS[i % 6]));
    return { a, out: clip.clipSegment(...a, VIEW) };
  });
  const polylines = cases(5, 60, (r, i) => {
    const n = 2 + Math.floor(r() * 7);
    const pts = Array.from({ length: 2 * n }, () => near(r, SPANS[i % 5]));
    const closed = i % 2 === 1;
    const lens = i % 3 === 0 ? Array.from({ length: closed ? n : n - 1 }, () => r() * 1000) : null;
    return { pts, closed, lens, pieces: clip.clipPolyline(pts, closed, VIEW, lens ?? undefined), polygon: clip.clipPolygon(pts, VIEW) };
  });
  const outlines = cases(6, 45, (r, i) => {
    const lines = Array.from({ length: 1 + (i % 2) }, () => {
      const n = 1 + Math.floor(r() * 5);
      const pts = Array.from({ length: 2 * n }, () => near(r, SPANS[i % 5]));
      if (i % 7 === 0) pts.push(pts[pts.length - 2], pts[pts.length - 1]);
      return { pts, closed: r() < 0.3, lens: null };
    });
    const radius = [20, 300, 5e4, 1e6][i % 4] * (0.2 + r());
    const dash = i % 3 === 0 ? [4 * radius, 3 * radius] : i % 3 === 1 ? null : [0.2 * radius, 4.4 * radius];
    return { lines, r: radius, dash, out: clip.strokeOutline(lines.map(({ pts, closed }) => ({ pts, closed })), radius, dash, VIEW) };
  });
  writeFixture('render-clip', { view: flat(VIEW), quads, arcs, lengths, segments, polylines, outlines });
}

{
  const widths = cases(7, 60, (r, i) => {
    const n = [1, 2, 3, 8, 14][i % 5];
    const zoom = [1, 0.2, 40, 1e6][i % 4];
    let x = near(r, 300);
    let y = near(r, 300);
    const xs = [];
    const ys = [];
    const half = [];
    for (let k = 0; k < n; k++) {
      xs.push(x);
      ys.push(y);
      half.push((0.02 + r() * 4) * zoom * 2);
      if (r() > 0.1) {
        x += (r() - 0.5) * 60 * zoom;
        y += (r() - 0.5) * 60 * zoom;
      }
    }
    const line = W.flattenWidths(xs, ys, half, VIEW);
    return { xs, ys, half, pts: line.pts, out: line.half, polys: W.widthsOutline(line, VIEW) };
  });
  const t = tools(rng(8));
  const outlines = Array.from({ length: 80 }, (_, i) => {
    const el = t.element(`e${i}`, TYPES[i % TYPES.length]);
    const z = [0.3, 1, 7, 1e5, 1e9][i % 5];
    const cam = { x: el.x + el.w * (i % 3) * 0.3 - 200 / z, y: el.y - 150 / z, z };
    const p = elementScreenOutline(el, cam, { w: 1000, h: 750 }, i % 2 ? 8 : 40);
    return { el, cam, margin: i % 2 ? 8 : 40, subs: p.subs.map((s) => ({ pts: s.pts, closed: s.closed })) };
  });
  writeFixture('render-path', { view: flat(VIEW), widths, outlines });
}

{
  const t = tools(rng(9));
  const colours = ['ink', 'transparent', '#fff', '#fff8', '#FFEC99', '#1b1b1f', '#aabbccdd', '#e0313', 'red', '', '#gggggg', '#2f9e44'];
  const colors = colours.flatMap((c) => ['light', 'dark'].map((theme) => [c, theme, resolveColor(c, theme)]));
  const texts = Array.from({ length: 80 }, (_, i) => {
    const el = t.element(`t${i}`, ['rect', 'text', 'note', 'diamond', 'ellipse'][i % 5]);
    el.style.stroke = colours[(i * 5) % 12];
    el.style.fill = colours[(i * 7 + (i >> 3)) % 12];
    return { el, light: textColor(el, 'light'), dark: textColor(el, 'dark') };
  });
  const pages = cases(10, 60, (r, i) => {
    const page = (id, dx) => ({ ...t.element(id, 'image'), page: 1, x: dx, y: 0, w: 400, h: 500, rotation: i % 3 === 0 ? r() * 0.6 : 0 });
    const els = [page('p0', 0), page('p1', 420)];
    const el = { ...t.element('x', ['rect', 'path', 'line', 'text', 'image'][i % 5]), x: r() * 900 - 60, y: r() * 560 - 60 };
    delete el.page;
    if (el.type !== 'text') Object.assign(el, { w: r() * 120, h: r() * 90 });
    const under = P.paperUnder(el, els);
    const list = i % 7 === 0 ? [el, ...els] : [...els, el];
    return { els, el, bounds: renderBounds(el), under: Array.isArray(under) ? under.map((p) => p.id) : under, list: i % 7 === 0, theme: P.themeOnPaper(el, list, 'dark') };
  });
  const edges = cases(11, 30, (r, i) => {
    const step = [3.7, 160.33, 1e7][i % 3] * (0.5 + r());
    const a = [r() * 900 - 700, step, Math.floor(r() * 3), 3 + Math.floor(r() * 9), -400.5, 400.5, [1, 2, 1.7][i % 3], r() * 500];
    return { a, out: pixelEdges(...a) };
  });
  const starts = cases(12, 20, (r) => {
    let x = 0;
    const parts = Array.from({ length: 1 + Math.floor(r() * 5) }, () => {
      const width = Math.round(r() * 300);
      const p = { x, width };
      x += width + Math.round(r() * 20);
      return p;
    });
    const drawn = parts.map((p) => p.width + Math.round((r() - 0.3) * 40));
    return { parts, drawn, ...drawnStarts(parts, drawn) };
  });
  const bytes = [0, -5, 1, 512.4, 1023.6, 1024, 1100, 1177.6, 1280, 1331.2, 9900, 10188.8, 10239, 10240, 123456, 1048575, 1048576, 5.55e6, 9.96e6, 1.2e9, 3.4e12, 5e15, 1e21].map((n) => [n, formatBytes(n)]);
  const names = ['report.pdf', 'A very long file name with many words in it.pdf', 'a  b   c    d.txt', '\u{1F600}\u{1F600}\u{1F600}\u{1F600}', '', 'x'];
  const cuts = names.flatMap((s) => [0, 54, 120, 333, 900, 1500].map((m) => [s, m, ellipsize(s, m, (v) => fixedMeasurer(v, 'sans'))]));
  const levels = cases(13, 120, (r, i) => {
    const [w, h] = [Math.ceil(r() * 5000), Math.ceil(r() * (i % 5 === 0 ? 20 : 4000))];
    const f = Math.pow(2, r() * 9 - 1);
    const want = i % 10 === 0 ? null : { width: w / f, height: (h / f) * (i % 3 === 0 ? 1 + r() : 1) };
    const k = levelFor(w, h, want);
    return { w, h, want, k, size: levelSize(w, h, k) };
  });
  const boxes = [[800, 600, 8], [800, 600, 2e9], [800, 600, -4]].map((a) => [a, flat(viewBox(...a))]);
  writeFixture('render-pure', { colors, texts, pages, edges, starts, bytes, cuts, levels, boxes });
}

{
  const unit = (r) => {
    const [a, b, c, d] = [r(), r(), r(), r()];
    return { u0: Math.min(a, b), v0: Math.min(c, d), u1: Math.max(a, b), v1: Math.max(c, d) };
  };
  const plans = cases(14, 80, (r, i) => {
    const page = { width: 50 + r() * 1500, height: 50 + r() * 1500 };
    const f = Math.pow(10, r() * 9 - 2);
    const want = [page.width * f, page.height * f * (0.8 + 0.4 * r())];
    const scale = pdf.wantedScale(page, ...want);
    const visible = unit(r);
    const other = unit(r);
    return {
      page, want, scale, plan: pdf.planPage(page, scale), regionScale: pdf.regionScale(page, scale), visible, other,
      region: i % 2 ? pdf.planRegion(page, scale, visible) : pdf.planRegion(page, scale, visible, 0, 1e6),
      margin: i % 2 === 1, covers: pdf.covers(visible, other), union: pdf.unionUnit(visible, other),
    };
  });
  const good = [[1, 1], [0.97, 1], [0.98, 1], [1.3, 1], [1.31, 1]].map(([a, b]) => [a, b, pdf.scaleIsGood(a, b)]);
  const seen = cases(15, 60, (r, i) => {
    const turn = i % 2 ? r() * 6.3 : 0;
    const el = { cx: near(r, 2000), cy: near(r, 2000), cos: Math.cos(turn), sin: Math.sin(turn), w: r() * [500, 5000, 1e9][i % 3], h: r() * [500, 5000, 1e9][i % 3] };
    return { el, out: pdf.visibleUnitRect(el, { w: 1000, h: 750 }) };
  });
  const stacks = cases(16, 6, (r, i) => {
    const sizes = Array.from({ length: i }, () => ({ width: r() * 900, height: r() * 900 }));
    return { sizes, ...pdf.stackPages(sizes, 24) };
  });
  const stamps = cases(17, 40, (r, i) => {
    const box = () => ({ x: r() * 100 - 50, y: r() * 100 - 50, width: (r() - 0.2) * 700, height: (r() - 0.2) * 900 });
    const [crop, media] = [box(), box()];
    const rotation = [0, 90, 180, 270, -90, 450, 3600, 44][i % 8];
    const visible = pdf.visibleBox(crop, media);
    const part = unit(r);
    return { crop, media, visible, rotation, turn: pdf.normalizeRotation(rotation), part, stamp: pdf.stampPlacement(visible, rotation, part) };
  });
  writeFixture('render-pdf', { plans, good, seen, stacks, stamps });
}
