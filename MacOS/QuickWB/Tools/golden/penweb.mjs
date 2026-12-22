// The pen strokes that BoardPenWritingTests keeps (Tools/testall.sh --only pictures -o <folder>), in the web app next to
// the Mac app's pictures of them: writes web-<name>.png and prints how many pixels differ. From the repo root:
//   E2E_SERVER=dev node MacOS/QuickWB/Tools/golden/penweb.mjs <folder>/pictures <directory for the web's pictures>
import { chromium, webkit } from 'playwright';
import { mkdir, mkdtemp, readFile, readdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import * as H from '../../../../e2e/harness.mjs';

const [from, out] = process.argv.slice(2);
await mkdir(out, { recursive: true });
const names = (await readdir(from)).filter((f) => /^(writing|strokes).*\.json$/.test(f)).map((f) => f.slice(0, -5));
if (!names.length) throw new Error(`no strokes in ${from}`);
const server = await H.testServer(await mkdtemp(path.join(tmpdir(), 'qwb-pen-')));
let worst = 0;
try {
  for (const [engine, type] of Object.entries({ chromium, webkit })) {
    const browser = await type.launch();
    for (const name of names) {
      const b = JSON.parse(await readFile(path.join(from, `${name}.json`), 'utf8'));
      const viewport = { width: Math.ceil(b.viewport.w), height: Math.ceil(b.viewport.h) };
      const ctx = await browser.newContext({ viewport: { width: Math.max(900, viewport.width), height: Math.max(600, viewport.height) }, deviceScaleFactor: 2 });
      await ctx.addInitScript(() => localStorage.setItem('quickwb.signin-prompted', '1'));
      const page = await ctx.newPage();
      page.on('pageerror', (e) => console.log('page error:', e.message));
      await page.goto(server.url + '#board');
      await H.appReady(page);
      const kept = await page.evaluate((b) => {
        const { store } = window.__quickwb;
        store.setTheme('light');
        store.setElements(b.elements);
        store.setCamera(b.camera);
        return store.elements.filter((e) => e.widths).length;
      }, b);
      if (kept !== b.elements.filter((e) => e.widths).length) throw new Error('the web dropped widths');
      await page.waitForTimeout(700);
      const mac = `data:image/png;base64,${(await readFile(path.join(from, `${name}-2x.png`))).toString('base64')}`;
      const r = await page.evaluate(async (mac) => {
        const image = new Image();
        image.src = mac;
        await image.decode();
        const all = [...document.querySelectorAll('canvas')].sort((a, b) => b.width * b.height - a.width * a.height);
        const pixels = (source) => {
          const c = document.createElement('canvas');
          c.width = image.width;
          c.height = image.height;
          const g = c.getContext('2d');
          g.fillStyle = '#fff';
          g.fillRect(0, 0, c.width, c.height);
          g.drawImage(source, 0, 0);
          return { c, data: g.getImageData(0, 0, c.width, c.height).data };
        };
        const web = pixels(all[0]), app = pixels(image);
        let ink = 0, differ = 0, most = 0;
        for (let i = 0; i < web.data.length; i += 4) {
          const d = Math.abs(web.data[i + 1] - app.data[i + 1]);
          if (app.data[i + 1] < 128) ink++;
          if (d > 64) differ++;
          most = Math.max(most, d);
        }
        return { ink, differ, most, url: web.c.toDataURL('image/png') };
      }, mac);
      worst = Math.max(worst, r.differ / r.ink);
      console.log(`${engine.padEnd(9)}${name.padEnd(26)}ink ${r.ink}  pixels that differ by a quarter or more ${r.differ}  most ${r.most}`);
      await writeFile(path.join(out, `web-${engine}-${name}.png`), Buffer.from(r.url.split(',')[1], 'base64'));
      await ctx.close();
    }
    await browser.close();
  }
} finally {
  await server.stop();
}
if (worst > 0.005) throw new Error('the web draws them differently');
