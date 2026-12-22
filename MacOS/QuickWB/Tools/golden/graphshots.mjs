// How the web app paints graphs, for GraphRenderTests: graphrender.json (the elements) and graph-<id>-<theme>.png, at
// 2 pixels per point, taken from a board of a throwaway local server. From the repo root:
//   node MacOS/QuickWB/Tools/golden/graphshots.mjs [directory]     (every picture, for looking at)
//   node MacOS/QuickWB/Tools/golden/graphshots.mjs --fixtures      (the few that are kept)
//   node MacOS/QuickWB/Tools/golden/graphshots.mjs directory zooms (web-<id>-<zoom>-<theme>.png at 0.05,0.1,...: then
//     GRAPH_OUT=directory GRAPH_ZOOMS=... GraphRenderTests/testWritePictures and renderdiff.mjs compare them with the app's)
import { chromium } from 'playwright';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import * as H from '../../../../e2e/harness.mjs';

const KEPT = ['full-light', 'solids-dark', 'small-light'];
const KEPT_FAR = ['full-0.08-light'];
const fixtures = process.argv[2] === '--fixtures';
const zooms = fixtures ? [0.08] : (process.argv[3]?.split(',').map(Number) ?? []);
const out = fixtures ? path.join(H.ROOT, 'MacOS/QuickWB/QuickWBTests/Fixtures') : (process.argv[2] ?? '.');
const server = await H.testServer(await mkdtemp(path.join(tmpdir(), 'qwb-graphs-')));
const browser = await chromium.launch();
const COLORS = ['#1c7ed6', '#e03131', '#2f9e44', '#9c36b5', '#f08c00'];
const c = (kind, expr, i, more = {}) => ({ kind, expr, expr2: '', tMin: 0, tMax: 0, color: COLORS[i], dashed: false, label: '', ...more });
const D = { xMin: -10, xMax: 10, yMin: -10, yMax: 10, zMin: 0, zMax: 0 };
const g = (id, w, h, curves, more = {}) => ({
  id, type: 'graph', x: 0, y: 0, w, h, rotation: 0, title: '', xLabel: 'x', yLabel: 'y', curves, points: [], params: [], window: D, yaw: -0.6, pitch: 0.5,
  style: { stroke: 'ink', fill: 'transparent', strokeWidth: 3, dash: 'solid', opacity: 1, fontSize: 24, fontFamily: 'sans', textAlign: 'left', arrowStart: 'none', arrowEnd: 'arrow' }, ...more,
});
const P = (name, value) => ({ name, value, min: -5, max: 5, step: 0.1 });
const elements = [
  g('plain', 420, 300, [c('function', 'sin(x)', 0), c('function', 'x/2', 1, { dashed: true })]),
  g('full', 640, 460, [c('function', 'a sin(b x)', 0), c('polar', '3 + 2cos(5t)', 1), c('implicit', 'x^2/49 + y^2/16 = 1', 2, { dashed: true }), c('parametric', 'a', 3, { expr2: '-6' }), c('function', 'tan(x)/2', 4, { label: 'tangent' })], {
    title: 'Curves & points: Ünïcode Δ', xLabel: 'time (s)', yLabel: 'amplitude (m/s²)', params: [P('a', 2.5), P('b', 1)],
    points: [{ x: 4, y: 7, label: 'Peak (4, 7)', color: '#e03131' }, { x: 8, y: -3, label: 'right side', color: 'ink' }, { x: -7, y: 0, label: '', color: '#2f9e44' }], window: { ...D, xMin: -9.5, xMax: 9.5, yMin: -9, yMax: 9 } }),
  g('solid', 560, 460, [c('surface', 'a sin(x) cos(y)', 0)], { title: 'Waves', params: [P('a', 2)], window: { ...D, xMin: -4, xMax: 4, yMin: -4, yMax: 4 } }),
  g('solids', 520, 420, [c('surface', 'x y / 4', 1), c('surface', 'x/2 - 1', 2), c('implicit', 'x^2 + y^2 = 9', 3), c('parametric', '1', 4, { expr2: '2' })], { yaw: 0.9, pitch: 0.35, window: { ...D, xMin: -5, xMax: 5, yMin: -5, yMax: 5 }, points: [{ x: -2, y: -3, label: 'p', color: 'ink' }] }),
  g('under', 300, 300, [c('surface', '1/(x^2+y^2)', 2, { color: '#fa0' })], { yaw: 2.4, pitch: -0.7, window: { ...D, xMin: -2, xMax: 2, yMin: -2, yMax: 2 } }),
  g('top', 300, 260, [c('surface', 'x^2 - y^2', 3)], { yaw: 0, pitch: 1.5707963267948966 }),
  g('scaled', 700, 500, [c('function', 'e^x', 0), c('function', 'ln(x)', 1), c('function', 'x', 2, { dashed: true })], { title: 'Scaled', style: { ...g('', 1, 1, []).style, fontSize: 48 } }),
  g('small', 150, 110, [c('function', 'x^2', 0)], { title: 'A long title that does not fit' }),
  g('big', 420, 300, [c('function', '1000x^2', 0), c('function', 'floor(x)', 1)], { window: { ...D, xMin: 1e6, xMax: 1e6 + 5, yMin: 0, yMax: 0 }, xLabel: '', yLabel: 'a very long axis name that must be cut short' }),
  g('empty', 420, 300, []),
  g('bad', 420, 300, [c('function', 'x +', 0), c('function', 'q x', 1), c('surface', '', 2)]),
];
try {
  const ctx = await browser.newContext({ viewport: { width: 760, height: 620 }, deviceScaleFactor: 2 });
  await ctx.addInitScript(() => localStorage.setItem('quickwb.signin-prompted', '1'));
  const page = await ctx.newPage();
  await page.goto(server.url + '#board');
  await H.appReady(page);
  await page.addStyleTag({ content: 'body > *:not(:has(canvas)), [class*="qwb-"]:not(:has(canvas)):not(canvas) { visibility: hidden !important; }' });
  await page.evaluate(([e]) => window.__quickwb.store.setElements([e]), [elements[1]]);
  // The math engine loads with the first formula.
  await page.waitForTimeout(2500);
  for (const theme of zooms.length > 0 && !fixtures ? [] : ['light', 'dark']) {
    for (const el of elements) {
      const name = `${el.id}-${theme}`;
      if (fixtures && !KEPT.includes(name)) continue;
      await page.evaluate(([e, t]) => {
        const { store } = window.__quickwb;
        store.setTheme(t);
        store.setElements([e]);
        store.setCamera({ ...store.camera, x: -20, y: -80, z: 1 });
      }, [el, theme]);
      await page.waitForTimeout(400);
      await page.screenshot({ path: path.join(out, `graph-${name}.png`), clip: { x: 20, y: 80, width: el.w, height: el.h } });
    }
  }
  for (const theme of ['light', 'dark']) {
    for (const el of elements) {
      for (const z of zooms) {
        const name = `${el.id}-${z}-${theme}`;
        const [w, h] = [Math.floor(el.w * z), Math.floor(el.h * z)];
        if (w < 8 || h < 8 || (fixtures && !KEPT_FAR.includes(name))) continue;
        const png = await page.evaluate(async ([e, t, z, w, h]) => {
          const { store } = window.__quickwb;
          store.setTheme(t);
          store.setElements([e]);
          store.setCamera({ ...store.camera, x: -20 / z, y: -80 / z, z });
          await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
          const board = [...document.querySelectorAll('canvas')].sort((a, b) => b.width * b.height - a.width * a.height)[0];
          const cut = Object.assign(document.createElement('canvas'), { width: w * 2, height: h * 2 });
          cut.getContext('2d').drawImage(board, 40, 160, w * 2, h * 2, 0, 0, w * 2, h * 2);
          return cut.toDataURL('image/png');
        }, [el, theme, z, w, h]);
        await writeFile(path.join(out, `${fixtures ? 'graph' : 'web'}-${name}.png`), Buffer.from(png.split(',')[1], 'base64'));
      }
    }
  }
  if (zooms.length === 0 || fixtures) await writeFile(path.join(out, 'graphrender.json'), JSON.stringify(elements));
} finally {
  await browser.close();
  await server.stop();
}
