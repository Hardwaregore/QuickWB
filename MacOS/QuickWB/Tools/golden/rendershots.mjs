// The board of render-board.json as the web app paints it: <directory>/web-<view>-<theme>.png, 2 pixels per point, from
// the board's canvas on a throwaway local server. From the repo root:
//   E2E_SERVER=dev node MacOS/QuickWB/Tools/golden/rendershots.mjs <directory> [views]
// BROWSER=webkit takes them in Safari's engine: the two differ in the monospaced font, the width of emoji and (Chromium
// alone starts a dash pattern anew at the corners of a rect with cornerRadius 0) dashes; the Mac app goes with WebKit.
import { chromium, webkit } from 'playwright';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import * as H from '../../../../e2e/harness.mjs';

const out = process.argv[2] ?? '.';
const only = process.argv[3]?.split(',');
await mkdir(out, { recursive: true });
const board = JSON.parse(await readFile(path.join(H.ROOT, 'MacOS/QuickWB/QuickWBTests/Fixtures/render-board.json'), 'utf8'));
const server = await H.testServer(await mkdtemp(path.join(tmpdir(), 'qwb-render-')));
const browser = await (process.env.BROWSER === 'webkit' ? webkit : chromium).launch();
try {
  const ctx = await browser.newContext({ viewport: { width: board.viewport.w, height: board.viewport.h }, deviceScaleFactor: 2 });
  await ctx.addInitScript(() => localStorage.setItem('quickwb.signin-prompted', '1'));
  const page = await ctx.newPage();
  page.on('pageerror', (e) => console.log('page error:', e.message));
  await page.goto(server.url + '#board');
  await H.appReady(page);
  await page.evaluate((b) => {
    const { store } = window.__quickwb;
    for (const a of b.assets) store.assets.put({ id: a.id, name: a.name, mime: a.mime, blob: new Blob([Uint8Array.from(atob(a.data), (c) => c.charCodeAt(0))], { type: a.mime }) });
    store.setElements(b.elements);
  }, board);
  await page.waitForTimeout(3000);
  for (const view of board.views) {
    if (only && !only.some((s) => view.name.startsWith(s))) continue;
    for (const theme of ['light', 'dark']) {
      await page.evaluate(([v, t]) => {
        const { store } = window.__quickwb;
        store.setTheme(t);
        store.setCamera(v.camera);
      }, [view, theme]);
      // Pages and levels settle 120 ms after the last change.
      await page.waitForTimeout(theme === 'light' ? 900 : 300);
      const data = await page.evaluate(() => {
        const all = [...document.querySelectorAll('canvas')].sort((a, b) => b.width * b.height - a.width * a.height);
        return all[0].toDataURL('image/png');
      });
      await writeFile(path.join(out, `web-${view.name}-${theme}.png`), Buffer.from(data.split(',')[1], 'base64'));
    }
  }
} finally {
  await browser.close();
  await server.stop();
}
