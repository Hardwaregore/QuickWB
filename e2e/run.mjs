// End-to-end suite: starts the Vite dev server, drives the app with Playwright
// through real input (clicks, drags, keys, wheel, file chooser, downloads) and
// prints one PASS/FAIL line per test. Exits non-zero on any failure.
// The account server it mounts gets a throwaway data directory (never ./data).
// The account suites (accounts.mjs, collab.mjs) run afterwards, with the same filter.
// Usage: npm run e2e  [-- <substring filter>]
// E2E_ONLY=local runs only this file's tests, E2E_ONLY=accounts only the account suites.
import { chromium } from 'playwright';
import { createServer } from 'vite';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import net from 'node:net';
import assert from 'node:assert/strict';
import { runAccountTests } from './accounts.mjs';
import { runCollabTests } from './collab.mjs';
import { startExport as openExport } from './harness.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = path.join(ROOT, 'e2e', 'out');
const DESKTOP = { width: 1440, height: 900 };
const MOBILE = { width: 390, height: 844 };
const filter = process.argv[2] ?? '';

// ------------------------------------------------------------------ harness
const tests = [];
const test = (name, fn, opts = {}) => tests.push({ name, fn, opts });

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

let browser;
let baseUrl;

/** The board view: without a hash a first visit shows the home page. */
const boardUrl = () => `${baseUrl}#board`;

/**
 * Fresh browser context (= empty IndexedDB) with the app booted on a board.
 * The first-visit sign-in question is marked as already asked. `firstVisit`
 * leaves the context as a browser that never saw the app, at the plain address.
 */
async function open(opts = {}) {
  const ctx = await browser.newContext({
    viewport: opts.viewport ?? (opts.mobile ? MOBILE : DESKTOP),
    hasTouch: !!opts.mobile,
    isMobile: !!opts.mobile,
    acceptDownloads: true,
    deviceScaleFactor: 1,
  });
  if (!opts.firstVisit) await ctx.addInitScript(skipSignInQuestion);
  const page = await ctx.newPage();
  page.__choosers = [];
  page.on('filechooser', (fc) => {
    const next = page.__choosers.shift();
    if (next) next(fc);
    else void fc.setFiles([]);
  });
  const errors = [];
  watchErrors(page, errors);
  await page.goto(opts.firstVisit ? baseUrl : boardUrl());
  if (opts.firstVisit) await appReady(page);
  else await ready(page);
  return { ctx, page, errors };
}

/** Init script (runs before every page load of a context). */
function skipSignInQuestion() {
  try {
    localStorage.setItem('quickwb.signin-prompted', '1');
  } catch {
    // about:blank has no storage.
  }
}

/** The home page or a board is up. */
const appReady = (page) => page.waitForFunction(() => document.documentElement.dataset.ready === 'true');

/** Collect console errors and uncaught exceptions of `page` into `errors`. */
function watchErrors(page, errors) {
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(`console: ${m.text()}`);
  });
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
}

async function ready(page) {
  await page.waitForFunction(() => document.documentElement.dataset.ready === 'true' && window.__quickwb);
}

/** Reload the page in the same context (keeps IndexedDB). */
async function reload(page) {
  await page.reload();
  await ready(page);
}

// ------------------------------------------------------------------ helpers
const els = (page) => page.evaluate(() => window.__quickwb.store.elements);
const cam = (page) => page.evaluate(() => window.__quickwb.store.camera);
const tool = (page) => page.evaluate(() => window.__quickwb.store.tool);
const selection = (page) => page.evaluate(() => [...window.__quickwb.store.selection]);
const count = async (page) => (await els(page)).length;
const waitCount = (page, n) => page.waitForFunction((k) => window.__quickwb.store.elements.length === k, n);

/** Screen position (page px) of a world point. The canvas fills the page. */
async function toScreen(page, wx, wy) {
  const c = await cam(page);
  return { x: (wx - c.x) * c.z, y: (wy - c.y) * c.z };
}

async function drag(page, x1, y1, x2, y2, { steps = 10, before, after } = {}) {
  await page.mouse.move(x1, y1);
  await page.mouse.down();
  if (before) await before();
  for (let i = 1; i <= steps; i++) await page.mouse.move(x1 + ((x2 - x1) * i) / steps, y1 + ((y2 - y1) * i) / steps);
  if (after) await after();
  await page.mouse.up();
}

/** Draw a polyline with the mouse. */
async function stroke(page, pts) {
  await page.mouse.move(pts[0][0], pts[0][1]);
  await page.mouse.down();
  for (const [x, y] of pts.slice(1)) await page.mouse.move(x, y);
  await page.mouse.up();
}

const wave = (x0, y0, len = 300, amp = 30) => Array.from({ length: 31 }, (_, i) => [x0 + (i * len) / 30, y0 + Math.sin(i / 3) * amp]);

/** Poll an async predicate (for checks that need awaiting inside the page). */
async function until(fn, timeout = 5000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    if (await fn()) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`condition not met within ${timeout} ms: ${fn}`);
}

async function key(page, k) {
  await page.keyboard.press(k);
}

/** Press a shortcut and wait for the tool to switch. */
async function useTool(page, k, id) {
  await key(page, k);
  await page.waitForFunction((t) => window.__quickwb.store.tool === t, id);
}

async function drawRect(page, x1, y1, x2, y2, k = 'r', id = 'rect') {
  const n = await count(page);
  await useTool(page, k, id);
  await drag(page, x1, y1, x2, y2);
  await waitCount(page, n + 1);
  return (await els(page)).at(-1);
}

/** Wait until the store is not editing text. */
const waitNotEditing = (page) => page.waitForFunction(() => window.__quickwb.store.editingId === null);
const waitEditing = (page) =>
  page.waitForFunction(() => window.__quickwb.store.editingId !== null && document.activeElement?.tagName === 'TEXTAREA');

async function clickToolbar(page, label) {
  await page.locator(`.toolbar button[aria-label="${label}"]`).click();
}

async function menu(page, item) {
  await page.locator('.menu-btn').click();
  await page.getByRole('menuitem', { name: item }).click();
}

const approx = (a, b, tol, msg) => assert.ok(Math.abs(a - b) <= tol, `${msg ?? 'value'}: expected ${b} +/- ${tol}, got ${a}`);
/** Finite box of any element (a graph's style has no stroke width of its own to check). */
const finiteBox = (e) => [e.x, e.y, e.w, e.h, e.rotation, e.style.fontSize].every(Number.isFinite);
const finiteEl = (e) => [e.x, e.y, e.w, e.h, e.rotation, e.style.strokeWidth, e.style.fontSize, ...(e.points ?? [])].every(Number.isFinite);

/** Selection handles (screen px) computed by the app's own module. */
async function handles(page) {
  return page.evaluate(async () => {
    const mod = await import('/src/tools/select.ts');
    return mod.selectionHandles(window.__quickwb.store).map((h) => ({ id: h.id, x: h.x, y: h.y }));
  });
}
async function handle(page, id) {
  const h = (await handles(page)).find((x) => x.id === id);
  assert.ok(h, `handle ${id} exists`);
  return h;
}

/** Wait for a download triggered by `action`; returns { name, bytes }. */
async function download(page, action) {
  const [dl] = await Promise.all([page.waitForEvent('download'), action()]);
  const file = await dl.path();
  return { name: dl.suggestedFilename(), bytes: new Uint8Array(await readFile(file)) };
}

/**
 * Choose files through the real file chooser opened by `action`. The chooser
 * listener is installed when the page opens (see open()): Playwright enables
 * chooser interception asynchronously, so subscribing only right before the
 * click can miss a chooser that opens immediately.
 */
async function chooseFiles(page, action, files) {
  const chooser = new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('no file chooser opened')), 10000);
    page.__choosers.push((fc) => {
      clearTimeout(t);
      resolve(fc);
    });
  });
  await action();
  await (await chooser).setFiles(files);
}

/** Generate a PNG in the page (red square with a blue stripe). */
async function makePng(page, w = 64, h = 48) {
  const b64 = await page.evaluate(
    async ([w, h]) => {
      const c = new OffscreenCanvas(w, h);
      const g = c.getContext('2d');
      g.fillStyle = '#ff0000';
      g.fillRect(0, 0, w, h);
      g.fillStyle = '#0000ff';
      g.fillRect(0, h / 2, w, 4);
      const blob = await c.convertToBlob({ type: 'image/png' });
      const bytes = new Uint8Array(await blob.arrayBuffer());
      let s = '';
      for (const b of bytes) s += String.fromCharCode(b);
      return btoa(s);
    },
    [w, h],
  );
  return Buffer.from(b64, 'base64');
}

/** Small PDF produced by the app's own writer. */
async function makePdf(page) {
  const b64 = await page.evaluate(async () => {
    const { imageToPdf } = await import('/src/io/pdf.ts');
    const w = 40;
    const h = 30;
    const rgba = new Uint8Array(w * h * 4);
    for (let i = 0; i < w * h; i++) rgba.set([20, 160, 60, 255], i * 4);
    const blob = await imageToPdf({ width: w, height: h, rgba }, { widthPt: 120, heightPt: 90, background: '#ffffff' });
    const bytes = new Uint8Array(await blob.arrayBuffer());
    let s = '';
    for (const b of bytes) s += String.fromCharCode(b);
    return btoa(s);
  });
  return Buffer.from(b64, 'base64');
}

/** Decode a PNG in the page: { width, height, px(x, y) -> [r,g,b,a] } data. */
async function decodePng(page, bytes) {
  const b64 = Buffer.from(bytes).toString('base64');
  const r = await page.evaluate(async (b64) => {
    const bin = atob(b64);
    const u8 = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
    const bmp = await createImageBitmap(new Blob([u8], { type: 'image/png' }), { premultiplyAlpha: 'none', colorSpaceConversion: 'none' });
    const c = new OffscreenCanvas(bmp.width, bmp.height);
    const g = c.getContext('2d');
    g.drawImage(bmp, 0, 0);
    const d = g.getImageData(0, 0, bmp.width, bmp.height).data;
    let s = '';
    for (let i = 0; i < d.length; i += 8192) s += String.fromCharCode(...d.subarray(i, i + 8192));
    return { width: bmp.width, height: bmp.height, data: btoa(s) };
  }, b64);
  const data = Buffer.from(r.data, 'base64');
  return {
    width: r.width,
    height: r.height,
    px: (x, y) => {
      const i = (Math.round(y) * r.width + Math.round(x)) * 4;
      return [data[i], data[i + 1], data[i + 2], data[i + 3]];
    },
  };
}

const isPng = (b) => b.length > 8 && [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a].every((v, i) => b[i] === v);
const dark = (p) => p[3] > 200 && p[0] + p[1] + p[2] < 300;
const nearColor = (p, rgb, tol = 6) => p[3] > 250 && rgb.every((v, i) => Math.abs(p[i] - v) <= tol);

async function exportSize(page) {
  const t = await page.locator('.eb-size-text').textContent();
  const m = /([\d,]+)\s*×\s*([\d,]+)/.exec(t ?? '');
  assert.ok(m, `size readout: ${t}`);
  return { w: Number(m[1].replace(/,/g, '')), h: Number(m[2].replace(/,/g, '')) };
}

/** The answer schema a solve request gives the model: the last part of its system prompt. */
function promptSchema(body) {
  return JSON.parse(body.system.split('JSON Schema of the reply:\n')[1]);
}

async function startExport(page, options) {
  await openExport(page, options);
  await page.waitForFunction(() => window.__quickwb.store.mode === 'export' && window.__quickwb.store.crop);
  await page.locator('.export-bar').waitFor({ state: 'visible' });
}

async function exportNow(page) {
  return download(page, () => page.locator('.eb-export').click());
}

/** A small board used by several tests: rect, ellipse, arrow, pen stroke. */
async function sampleBoard(page) {
  await drawRect(page, 500, 250, 700, 400);
  await drawRect(page, 800, 250, 950, 400, 'o', 'ellipse');
  const n = await count(page);
  await useTool(page, 'a', 'arrow');
  await drag(page, 500, 500, 900, 560);
  await waitCount(page, n + 1);
  await useTool(page, 'p', 'pen');
  await stroke(page, wave(500, 650));
  await waitCount(page, n + 2);
  await key(page, 'Escape');
  await useTool(page, 'v', 'select');
}

// ==================================================================== tests

test('app boots without console errors and shows the chrome', async ({ page }) => {
  for (const sel of ['.toolbar', '.menu-btn', '.export-btn', '.zoom-cluster', '#board']) {
    await page.locator(sel).first().waitFor({ state: 'visible' });
  }
  const c = await cam(page);
  assert.deepEqual(c, { x: 0, y: 0, z: 1 });
  assert.equal(await count(page), 0);
});

const TOOLS = [
  ['select', 'v', 'Select'],
  ['hand', 'h', 'Pan'],
  ['pen', 'p', 'Pen', 'Pens'],
  ['pencil', 'Shift+P', 'Pencil', 'Pens'],
  ['highlighter', 'm', 'Highlighter'],
  ['eraser', 'e', 'Eraser'],
  ['rect', 'r', 'Rectangle', 'Shapes'],
  ['ellipse', 'o', 'Ellipse', 'Shapes'],
  ['diamond', 'd', 'Diamond', 'Shapes'],
  ['arrow', 'a', 'Arrow', 'Lines'],
  ['line', 'l', 'Line', 'Lines'],
  ['text', 't', 'Text'],
  ['note', 'n', 'Sticky note'],
];

test('every tool activates by toolbar click and by shortcut', async ({ page }) => {
  for (const [id, , label, group] of TOOLS) {
    await useTool(page, 'v', 'select');
    if (group) {
      await page.locator(`.toolbar button[aria-label^="${group}"]`).click();
      await page.locator(`.flyout button[aria-label="${label}"]`).click();
    } else {
      await clickToolbar(page, label);
    }
    assert.equal(await tool(page), id, `click ${label}`);
    assert.equal(await page.locator(`.toolbar [aria-pressed="true"]:not(.lock-btn)`).count(), 1, 'one active button');
  }
  for (const [id, k] of TOOLS) {
    await key(page, 'Escape');
    await useTool(page, k, id);
  }
  // Tool lock: Q toggles, the button reflects it.
  await key(page, 'q');
  await page.waitForFunction(() => window.__quickwb.store.toolLocked);
  assert.equal(await page.locator('.lock-btn').getAttribute('aria-pressed'), 'true');
  await clickToolbar(page, 'Tool stays active');
  await page.waitForFunction(() => !window.__quickwb.store.toolLocked);
});

test('draw pen, highlighter, shapes, lines, note and text', async ({ page }) => {
  await useTool(page, 'p', 'pen');
  await stroke(page, wave(400, 150));
  await waitCount(page, 1);
  await useTool(page, 'm', 'highlighter');
  await drag(page, 400, 250, 700, 250);
  await waitCount(page, 2);
  const rect = await drawRect(page, 400, 320, 600, 440);
  const ell = await drawRect(page, 650, 320, 850, 440, 'o', 'ellipse');
  const dia = await drawRect(page, 900, 320, 1050, 450, 'd', 'diamond');
  await useTool(page, 'a', 'arrow');
  await drag(page, 400, 500, 700, 560);
  await waitCount(page, 6);
  await useTool(page, 'l', 'line');
  await drag(page, 750, 500, 1000, 500);
  await waitCount(page, 7);
  await useTool(page, 'n', 'note');
  await page.mouse.click(1150, 650);
  await waitEditing(page);
  await page.keyboard.type('note text');
  await key(page, 'Escape');
  await waitNotEditing(page);
  await useTool(page, 't', 'text');
  await page.mouse.click(400, 700);
  await waitEditing(page);
  await page.keyboard.type('Hello');
  await key(page, 'Escape');
  await waitNotEditing(page);

  const list = await els(page);
  assert.deepEqual(
    list.map((e) => e.type),
    ['path', 'path', 'rect', 'ellipse', 'diamond', 'line', 'line', 'note', 'text'],
  );
  const [pen, hl, , , , arrow, line, note, text] = list;
  assert.equal(pen.highlighter, false);
  approx(pen.x, 400, 3, 'pen x');
  approx(pen.w, 300, 6, 'pen w');
  assert.ok(pen.points.length >= 8, 'pen has points');
  assert.equal(hl.highlighter, true);
  approx(hl.w, 300, 3, 'highlighter w');
  for (const [e, x, y, w, h] of [[rect, 400, 320, 200, 120], [ell, 650, 320, 200, 120], [dia, 900, 320, 150, 130]]) {
    approx(e.x, x, 1, `${e.type} x`);
    approx(e.y, y, 1, `${e.type} y`);
    approx(e.w, w, 1, `${e.type} w`);
    approx(e.h, h, 1, `${e.type} h`);
  }
  assert.equal(arrow.style.arrowEnd, 'arrow');
  approx(arrow.x + arrow.points[2], 700, 1, 'arrow end x');
  approx(arrow.y + arrow.points[3], 560, 1, 'arrow end y');
  assert.equal(line.style.arrowEnd, 'none');
  approx(line.w, 250, 1, 'line w');
  assert.equal(note.text, 'note text');
  approx(note.x + note.w / 2, 1150, 1, 'note centre x');
  approx(note.w, 200, 1, 'note w');
  assert.equal(text.text, 'Hello');
  approx(text.x, 400, 2, 'text x');
  // Creating switches back to select (not locked), and the last shape got selected.
  assert.equal(await tool(page), 'select');
});

test('tool lock keeps the tool; a tiny drag creates nothing', async ({ page }) => {
  await useTool(page, 'r', 'rect');
  await key(page, 'q');
  await drag(page, 400, 300, 500, 400);
  await drag(page, 600, 300, 700, 400);
  await waitCount(page, 2);
  assert.equal(await tool(page), 'rect');
  await drag(page, 800, 300, 802, 301, { steps: 2 });
  assert.equal(await count(page), 2);
});

test('select, move, resize (opposite corner fixed), rotate', async ({ page }) => {
  const r0 = await drawRect(page, 600, 300, 800, 450);
  assert.deepEqual(await selection(page), [r0.id]);
  // Move by dragging the outline.
  await drag(page, 650, 300, 710, 340);
  let r = (await els(page))[0];
  approx(r.x, 660, 1, 'moved x');
  approx(r.y, 340, 1, 'moved y');
  // Resize from the SE handle: NW stays put.
  const se = await handle(page, 'se');
  await drag(page, se.x, se.y, se.x + 100, se.y + 50);
  r = (await els(page))[0];
  approx(r.x, 660, 0.5, 'nw x fixed');
  approx(r.y, 340, 0.5, 'nw y fixed');
  approx(r.w, 300, 1, 'resized w');
  approx(r.h, 200, 1, 'resized h');
  // Resize from NW: SE stays put.
  const nw = await handle(page, 'nw');
  await drag(page, nw.x, nw.y, nw.x + 50, nw.y + 20);
  r = (await els(page))[0];
  approx(r.x + r.w, 960, 0.5, 'se x fixed');
  approx(r.y + r.h, 540, 0.5, 'se y fixed');
  // Rotate 90 degrees clockwise around the centre.
  const cx = r.x + r.w / 2;
  const cy = r.y + r.h / 2;
  const rot = await handle(page, 'rotate');
  const c = await toScreen(page, cx, cy);
  const rad = Math.hypot(rot.x - c.x, rot.y - c.y);
  await drag(page, rot.x, rot.y, c.x + rad, c.y, { steps: 12 });
  r = (await els(page))[0];
  approx(r.rotation, Math.PI / 2, 0.05, 'rotation');
  approx(r.x + r.w / 2, cx, 0.5, 'centre x kept');
  approx(r.y + r.h / 2, cy, 0.5, 'centre y kept');
});

test('marquee multi-select, duplicate, delete, z-order', async ({ page }) => {
  const a = await drawRect(page, 500, 300, 600, 400);
  const b = await drawRect(page, 650, 300, 750, 400, 'o', 'ellipse');
  await key(page, 'Escape');
  await drag(page, 450, 250, 800, 450);
  assert.deepEqual((await selection(page)).sort(), [a.id, b.id].sort());
  // Duplicate: copies selected, offset, originals untouched.
  await key(page, 'ControlOrMeta+d');
  await waitCount(page, 4);
  const list = await els(page);
  const sel = await selection(page);
  assert.equal(sel.length, 2);
  assert.ok(!sel.includes(a.id) && !sel.includes(b.id), 'copies selected');
  approx(list[2].x - list[0].x, 16, 0.5, 'duplicate offset');
  await key(page, 'Delete');
  await waitCount(page, 2);
  // Z-order: select the rect (bottom) and bring it to front, then back.
  await page.mouse.click(500, 350);
  assert.deepEqual(await selection(page), [a.id]);
  await key(page, 'Shift+BracketRight');
  assert.equal((await els(page)).at(-1).id, a.id, 'to front');
  await key(page, 'BracketLeft');
  assert.equal((await els(page))[0].id, a.id, 'backward');
  await key(page, 'BracketRight');
  assert.equal((await els(page))[1].id, a.id, 'forward');
  await key(page, 'Shift+BracketLeft');
  assert.equal((await els(page))[0].id, a.id, 'to back');
});

test('copy / paste and cut with the keyboard', async ({ page }) => {
  const r = await drawRect(page, 600, 300, 750, 400);
  await page.mouse.move(1000, 600);
  await key(page, 'ControlOrMeta+c');
  await key(page, 'ControlOrMeta+v');
  await waitCount(page, 2);
  const pasted = (await els(page))[1];
  assert.notEqual(pasted.id, r.id);
  approx(pasted.w, r.w, 0.01, 'pasted size');
  // Pasted centred on the pointer.
  approx(pasted.x + pasted.w / 2, 1000, 2, 'pasted at pointer x');
  approx(pasted.y + pasted.h / 2, 600, 2, 'pasted at pointer y');
  assert.deepEqual(await selection(page), [pasted.id]);
  await key(page, 'ControlOrMeta+x');
  await waitCount(page, 1);
  await key(page, 'ControlOrMeta+v');
  await waitCount(page, 2);
});

test('undo / redo step counts', async ({ page }) => {
  await drawRect(page, 500, 300, 600, 400);
  await drawRect(page, 650, 300, 750, 400);
  await drawRect(page, 800, 300, 900, 400);
  await drag(page, 820, 300, 820, 500); // move the last one: 4th step
  const moved = (await els(page))[2];
  approx(moved.y, 500, 1, 'moved');
  await key(page, 'ControlOrMeta+z');
  approx((await els(page))[2].y, 300, 0.5, 'move undone');
  await key(page, 'ControlOrMeta+z');
  await key(page, 'ControlOrMeta+z');
  await waitCount(page, 1);
  await key(page, 'ControlOrMeta+z');
  await waitCount(page, 0);
  assert.equal(await page.locator('button[aria-label="Undo"]').isDisabled(), true);
  await key(page, 'ControlOrMeta+Shift+z');
  await waitCount(page, 1);
  await key(page, 'ControlOrMeta+y');
  await waitCount(page, 2);
  await page.locator('button[aria-label="Redo"]').click();
  await waitCount(page, 3);
  await page.locator('button[aria-label="Redo"]').click();
  approx((await els(page))[2].y, 500, 0.5, 'move redone');
  assert.equal(await page.locator('button[aria-label="Redo"]').isDisabled(), true);
  await page.locator('button[aria-label="Undo"]').click();
  approx((await els(page))[2].y, 300, 0.5, 'undo button');
  // Undo in the middle of a drag cancels only the drag.
  await drag(page, 820, 300, 820, 450, { after: () => key(page, 'ControlOrMeta+z') });
  const after = await els(page);
  assert.equal(after.length, 3);
  approx(after[2].y, 300, 0.5, 'drag cancelled by undo');
});

test('text editing: type, commit, re-edit, label a shape, empty text removed', async ({ page }) => {
  await useTool(page, 't', 'text');
  await page.mouse.click(600, 300);
  await waitEditing(page);
  await page.keyboard.type('First line');
  await key(page, 'Enter');
  await page.keyboard.type('second');
  await key(page, 'Escape');
  await waitNotEditing(page);
  let [t] = await els(page);
  assert.equal(t.text, 'First line\nsecond');
  assert.ok(t.h > t.style.fontSize * 2, 'two lines tall');
  // One undo step removes the whole text.
  await key(page, 'ControlOrMeta+z');
  await waitCount(page, 0);
  await key(page, 'ControlOrMeta+Shift+z');
  await waitCount(page, 1);
  // Re-edit with a double-click.
  t = (await els(page))[0];
  await page.mouse.dblclick(t.x + 10, t.y + 10);
  await waitEditing(page);
  await key(page, 'ControlOrMeta+a');
  await page.keyboard.type('Edited');
  await key(page, 'ControlOrMeta+Enter');
  await waitNotEditing(page);
  assert.equal((await els(page))[0].text, 'Edited');
  // Enter on a selection edits it too; clearing the text removes the element.
  await page.mouse.click(t.x + 10, t.y + 10);
  await key(page, 'Enter');
  await waitEditing(page);
  await key(page, 'ControlOrMeta+a');
  await key(page, 'Backspace');
  await key(page, 'Escape');
  await waitCount(page, 0);
  // Empty new text is removed without leaving history.
  await useTool(page, 't', 'text');
  await page.mouse.click(700, 500);
  await waitEditing(page);
  await key(page, 'Escape');
  await waitCount(page, 0);
  // Double-click inside an unfilled rectangle edits its label.
  const r = await drawRect(page, 500, 400, 750, 550);
  await page.mouse.dblclick(625, 475);
  await waitEditing(page);
  await page.keyboard.type('Label');
  await page.mouse.click(1100, 750); // clicking the board commits
  await waitNotEditing(page);
  const list = await els(page);
  assert.equal(list.length, 1);
  assert.equal(list[0].id, r.id);
  assert.equal(list[0].text, 'Label');
});

test('text editor overlays the rendered text exactly', async ({ page }) => {
  await useTool(page, 'n', 'note');
  await page.mouse.click(700, 400);
  await waitEditing(page);
  await page.keyboard.type('Sticky note with text that wraps onto lines');
  const ta = await page.locator('textarea.text-editor-input').boundingBox();
  const note = (await els(page))[0];
  assert.ok(ta.x >= note.x - 1 && ta.y >= note.y - 1, 'editor inside the note (top-left)');
  assert.ok(ta.x + ta.width <= note.x + note.w + 1, 'editor inside the note (right)');
  // Canvas text hidden while editing (the textarea shows it): compare the editor screenshot with
  // the committed render of the same area.
  const clip = { x: note.x + 4, y: note.y + 4, width: note.w - 8, height: 120 };
  const editing = await page.screenshot({ clip });
  await key(page, 'Escape');
  await waitNotEditing(page);
  await page.mouse.click(1200, 800); // deselect so no selection frame is drawn
  await page.waitForFunction(() => window.__quickwb.store.selection.size === 0);
  await page.mouse.move(1300, 850);
  const committed = await page.screenshot({ clip });
  const a = await decodePng(page, editing);
  const b = await decodePng(page, committed);
  // Find the pixel shift that best aligns the two renders: it must be (almost) zero.
  const lum = (p) => p[0] + p[1] + p[2];
  let ink = 0;
  for (let y = 0; y < b.height; y++) for (let x = 0; x < b.width; x++) if (lum(b.px(x, y)) < 300) ink++;
  let best = { diff: Infinity, dx: 0, dy: 0 };
  for (let dy = -3; dy <= 3; dy++) {
    for (let dx = -3; dx <= 3; dx++) {
      let diff = 0;
      for (let y = 3; y < a.height - 3; y++) {
        for (let x = 3; x < a.width - 3; x++) diff += Math.abs(lum(a.px(x + dx, y + dy)) - lum(b.px(x, y))) > 150 ? 1 : 0;
      }
      if (diff < best.diff) best = { diff, dx, dy };
    }
  }
  assert.ok(ink > 200, `rendered text visible (${ink})`);
  assert.ok(Math.abs(best.dx) <= 1 && Math.abs(best.dy) <= 1, `editor text offset from canvas text by ${best.dx},${best.dy} px`);
  // Glyph anti-aliasing differs between DOM and canvas text, so only gross mismatches count.
  assert.ok(best.diff < ink * 0.4, `editor and canvas text line up (diff ${best.diff} vs ink ${ink}, shift ${best.dx},${best.dy})`);
});

/** What the open text editor looks like: focus, caret / selection and applied style. */
const editorState = (page) =>
  page.evaluate(() => {
    const ta = document.querySelector('textarea.text-editor-input');
    return {
      editing: window.__quickwb.store.editingId,
      focused: !!ta && document.activeElement === ta,
      value: ta?.value,
      sel: ta && [ta.selectionStart, ta.selectionEnd],
      color: ta?.style.color,
      font: ta?.style.font,
      align: ta?.style.textAlign,
      opacity: ta?.style.opacity,
    };
  });
const panelButton = (page, label) => page.locator(`.style-panel button[aria-label="${label}"]`);
const panelGroups = (page) =>
  page.evaluate(() => [...document.querySelectorAll('.style-panel .style-section > .style-label-row > .style-label')].map((e) => e.textContent));
/** Stand in for the native colour picker: what it dispatches while picking / on closing. */
const pickColor = (page, label, value, types = ['input', 'change']) =>
  page.evaluate(
    ([label, value, types]) => {
      const input = document.querySelector(`.style-panel input[aria-label="${label}"]`);
      input.value = value;
      for (const t of types) input.dispatchEvent(new Event(t, { bubbles: true }));
    },
    [label, value, types],
  );

test('style panel while typing: restyles the text live, keeps caret and selection, one undo step', async ({ page }) => {
  await useTool(page, 't', 'text');
  await page.mouse.click(600, 300);
  await waitEditing(page);
  await page.keyboard.type('Hello world');
  for (let i = 0; i < 5; i++) await key(page, 'ArrowLeft');
  await page.keyboard.press('Shift+ArrowRight');
  await page.keyboard.press('Shift+ArrowRight');
  await page.locator('.style-panel').waitFor({ state: 'visible' });
  assert.deepEqual(await panelGroups(page), ['Stroke', 'Text', 'Opacity']);
  const id = (await editorState(page)).editing;
  const same = async (what) => {
    const s = await editorState(page);
    assert.equal(s.editing, id, `${what}: still editing`);
    assert.ok(s.focused, `${what}: the textarea keeps the focus`);
    assert.deepEqual(s.sel, [6, 8], `${what}: selection kept`);
    return s;
  };

  await panelButton(page, 'Red').click();
  assert.equal((await same('swatch')).color, 'rgb(224, 49, 49)');
  await panelButton(page, 'Font size extra large').click();
  assert.match((await same('size')).font, /56px/);
  await panelButton(page, 'Monospace').click();
  assert.match((await same('font')).font, /mono/i);
  await panelButton(page, 'Align center').click();
  assert.equal((await same('align')).align, 'center');

  // Opacity: a real mouse drag of the slider applies while the button is still down.
  const range = page.locator('.style-panel input[aria-label="Opacity"]');
  const box = await range.boundingBox();
  await page.mouse.move(box.x + box.width - 3, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width * 0.5, box.y + box.height / 2, { steps: 5 });
  await page.waitForFunction(() => Math.abs(window.__quickwb.store.elements[0].style.opacity - 0.5) < 0.11);
  await page.mouse.move(box.x + box.width * 0.3, box.y + box.height / 2, { steps: 5 });
  await page.waitForFunction(() => window.__quickwb.store.elements[0].style.opacity < 0.42);
  await page.mouse.up();
  await page.waitForFunction(() => document.activeElement?.tagName === 'TEXTAREA');
  const opacity = (await els(page))[0].style.opacity;
  assert.equal(Number((await same('slider')).opacity), opacity);

  // Custom colour: a click on the chip leaves the caret alone; the picker previews live.
  await page.locator('.style-panel input[aria-label="Custom stroke colour"]').click();
  await same('custom chip');
  await pickColor(page, 'Custom stroke colour', '#123456', ['input']);
  assert.equal((await same('picker input')).color, 'rgb(18, 52, 86)');
  await pickColor(page, 'Custom stroke colour', '#654321');
  assert.equal((await same('picker change')).color, 'rgb(101, 67, 33)');

  await page.keyboard.type('big ');
  assert.equal((await editorState(page)).value, 'Hello big rld');
  await key(page, 'Escape');
  await waitNotEditing(page);
  const [t] = await els(page);
  assert.equal(t.text, 'Hello big rld');
  assert.deepEqual(
    [t.style.stroke, t.style.fontSize, t.style.fontFamily, t.style.textAlign, t.style.opacity],
    ['#654321', 56, 'mono', 'center', opacity],
  );
  // The whole session is one undo step.
  await key(page, 'ControlOrMeta+z');
  await waitCount(page, 0);
  assert.equal(await page.locator('button[aria-label="Undo"]').isDisabled(), true, 'no second step');
  await key(page, 'ControlOrMeta+Shift+z');
  await waitCount(page, 1);
  assert.equal((await els(page))[0].style.stroke, '#654321');
});

test('style panel while typing: style-only edits are kept, empty new text leaves no history, labels and notes', async ({ page }) => {
  const undo = page.locator('button[aria-label="Undo"]');
  // A new text element that stays empty vanishes, whatever was picked meanwhile.
  await useTool(page, 't', 'text');
  await page.mouse.click(600, 250);
  await waitEditing(page);
  await panelButton(page, 'Blue').click();
  await panelButton(page, 'Font size large').click();
  await key(page, 'Escape');
  await waitCount(page, 0);
  assert.equal(await undo.isDisabled(), true, 'no history entry');

  // Shape label (still empty): every shape control and the text ones, no layer / delete row.
  await drawRect(page, 500, 400, 750, 550);
  await page.mouse.dblclick(625, 475);
  await waitEditing(page);
  await page.locator('.style-panel .seg[aria-label="Font size"]').waitFor();
  assert.deepEqual(await panelGroups(page), ['Stroke', 'Fill', 'Stroke width', 'Stroke style', 'Corner radius', 'Text', 'Opacity']);
  // A style change without any typing survives finishing, as its own single step.
  await panelButton(page, 'Light blue').click();
  await panelButton(page, 'Dashed').click();
  await key(page, 'Escape');
  await waitNotEditing(page);
  let [r] = await els(page);
  assert.deepEqual([r.style.fill, r.style.dash, r.text], ['#a5d8ff', 'dashed', '']);
  await key(page, 'ControlOrMeta+z');
  [r] = await els(page);
  assert.deepEqual([r.style.fill, r.style.dash], ['transparent', 'solid'], 'one undo reverts both');
  await key(page, 'ControlOrMeta+z');
  await waitCount(page, 0);

  // Sticky note: fill and text controls, applied while typing.
  await useTool(page, 'n', 'note');
  await page.mouse.click(900, 400);
  await waitEditing(page);
  const initialFill = (await els(page))[0].style.fill; // the fill last picked
  await page.keyboard.type('Note');
  await page.locator('.style-panel .swatches[aria-label="Fill colour"]').waitFor();
  assert.deepEqual(await panelGroups(page), ['Fill', 'Corner radius', 'Text', 'Opacity']);
  await panelButton(page, 'Light green').click();
  await panelButton(page, 'Align right').click();
  await page.keyboard.type('!');
  await page.mouse.click(1200, 800);
  await waitNotEditing(page);
  const [n] = await els(page);
  assert.deepEqual([n.text, n.style.fill, n.style.textAlign], ['Note!', '#b2f2bb', 'right']);
  // Creating the note is one step, the editing session (text and style together) the next.
  await key(page, 'ControlOrMeta+z');
  const [empty] = await els(page);
  assert.deepEqual([empty.text, empty.style.fill, empty.style.textAlign], ['', initialFill, 'left']);
  await key(page, 'ControlOrMeta+z');
  await waitCount(page, 0);
});

test('style panel while typing: keyboard users tab in and Escape back; anything else ends editing', async ({ page }) => {
  const focused = () => page.evaluate(() => document.activeElement?.getAttribute('aria-label'));
  const start = async (x, y, text) => {
    await useTool(page, 't', 'text');
    await page.mouse.click(x, y);
    await waitEditing(page);
    await page.keyboard.type(text);
  };
  await start(600, 300, 'abc');
  await key(page, 'ArrowLeft');
  await key(page, 'Tab');
  assert.equal(await focused(), 'Custom stroke colour', 'Tab enters the panel');
  await key(page, 'Tab');
  assert.equal(await focused(), 'Ink');
  await key(page, 'ArrowRight');
  await page.waitForFunction(() => window.__quickwb.store.elements[0].style.stroke !== 'ink');
  await page.waitForFunction(() => document.activeElement?.getAttribute('aria-checked') === 'true');
  assert.ok((await editorState(page)).editing !== null, 'arrows rove without ending the edit');
  // Pasting with the focus in the panel adds nothing to the board.
  await page.evaluate(() => {
    const data = new DataTransfer();
    data.setData('text/plain', 'pasted');
    document.activeElement.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: data }));
  });
  assert.equal(await count(page), 1);
  await key(page, 'Escape');
  let s = await editorState(page);
  assert.ok(s.focused && s.editing !== null, 'Escape returns to the text');
  assert.deepEqual(s.sel, [2, 2]);
  // Shift+Tab reaches the last control; Tab from there comes back round.
  await key(page, 'Shift+Tab');
  assert.equal(await focused(), 'Opacity');
  await key(page, 'ArrowLeft');
  await page.waitForFunction(() => window.__quickwb.store.elements[0].style.opacity === 0.95);
  await key(page, 'Tab');
  assert.ok((await editorState(page)).focused);
  // Typing while a panel button has the focus goes back into the text.
  await key(page, 'Tab');
  await page.keyboard.type('XY');
  s = await editorState(page);
  assert.equal(s.value, 'abXYc');
  assert.ok(s.focused);
  // Mod+Enter from the panel finishes.
  await key(page, 'Tab');
  await key(page, 'ControlOrMeta+Enter');
  await waitNotEditing(page);

  // With the focus in the panel no blur is coming: a press elsewhere still finishes.
  const leave = async (x, y, how, removed = 0) => {
    await start(x, y, 'more');
    await key(page, 'Tab');
    assert.ok((await editorState(page)).editing !== null);
    const n = await count(page);
    await how();
    await waitNotEditing(page);
    assert.equal(await count(page), n - removed, 'the press finishes, and does nothing else on the board');
    if (!removed) assert.equal((await els(page)).at(-1).text, 'more');
  };
  await leave(900, 300, () => page.mouse.click(1100, 700)); // canvas
  // Undo: the session is committed first, so it is what gets undone.
  await leave(900, 450, () => page.locator('button[aria-label="Undo"]').click(), 1);
  await leave(900, 450, () => page.locator('.menu-btn').click());
  await key(page, 'Escape');
  await leave(900, 600, () => clickToolbar(page, 'Select'));
  // The same when the focus is still in the text.
  await start(600, 600, 'last');
  await clickToolbar(page, 'Select');
  await waitNotEditing(page);
});

test('phone: the style sheet works while typing and stays clear of the keyboard and the text', async ({ page }) => {
  await useTool(page, 't', 'text');
  await page.touchscreen.tap(150, 330);
  await waitEditing(page);
  await page.keyboard.type('Phone text');
  const toggle = page.locator('.style-toggle-btn');
  const panel = page.locator('.style-panel');
  const ta = page.locator('textarea.text-editor-input');
  await toggle.waitFor();
  const stillTyping = async (what) => {
    const s = await editorState(page);
    assert.ok(s.editing !== null && s.focused, `${what}: still typing`);
    assert.deepEqual(s.sel, [10, 10], `${what}: caret kept`);
  };
  await toggle.tap();
  await panel.waitFor();
  await stillTyping('toggle');
  await panelButton(page, 'Green').tap();
  await stillTyping('swatch');
  await panelButton(page, 'Font size large').tap();
  await stillTyping('size');
  assert.equal((await els(page))[0].style.stroke, '#2f9e44');
  const range = panel.locator('input[aria-label="Opacity"]');
  await range.scrollIntoViewIfNeeded();
  const rb = await range.boundingBox();
  await page.touchscreen.tap(rb.x + rb.width * 0.5, rb.y + rb.height / 2);
  await page.waitForFunction(() => window.__quickwb.store.elements[0].style.opacity < 0.7);
  await stillTyping('slider');

  // An on-screen keyboard shrinks only the visual viewport.
  const keyboard = (height) =>
    page.evaluate((height) => {
      Object.defineProperty(window.visualViewport, 'height', { configurable: true, get: () => height });
      window.visualViewport.dispatchEvent(new Event('resize'));
    }, height);
  const overlaps = (a, b) => a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;
  const settle = () => page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(r, 200)))));
  const check = async (what, visible) => {
    await settle();
    const [p, t, b] = [await panel.boundingBox(), await ta.boundingBox(), await toggle.boundingBox()];
    assert.ok(b.y >= 0 && b.y + b.height <= visible, `${what}: toggle above the keyboard (${b.y + b.height} <= ${visible})`);
    assert.ok(p.y >= 0 && p.y + p.height <= visible, `${what}: sheet above the keyboard (${p.y}..${p.y + p.height} <= ${visible})`);
    assert.ok(p.height >= 110, `${what}: sheet usable (${p.height})`);
    assert.ok(!overlaps(p, t), `${what}: sheet clear of the text (sheet ${p.y}..${p.y + p.height}, text ${t.y}..${t.y + t.height})`);
  };
  await keyboard(500);
  await check('text in the upper half', 500);
  // Text low in the visible part: the sheet goes above it.
  await page.evaluate(() => {
    const { store } = window.__quickwb;
    store.setCamera({ ...store.camera, y: store.camera.y - 90 });
  });
  await check('text just above the keyboard', 500);
  assert.ok((await panel.boundingBox()).y < (await ta.boundingBox()).y, 'docked above the text');
  await panelButton(page, 'Red').tap();
  await stillTyping('swatch with the keyboard up');

  await keyboard(844);
  await page.keyboard.type(' ok');
  await page.touchscreen.tap(60, 650); // the board, below the text and the sheet: finish
  await waitNotEditing(page);
  const [t] = await els(page);
  assert.deepEqual([t.text, t.style.stroke], ['Phone text ok', '#e03131']);
  await settle();
  assert.equal(await panel.evaluate((e) => e.style.top + e.style.bottom + e.style.maxHeight), '', 'back to the stylesheet');
}, { mobile: true });

const boxesOverlap = (a, b) => a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;
/** An on-screen keyboard shrinks only the visual viewport. */
const fakeKeyboard = (page, height) =>
  page.evaluate((height) => {
    Object.defineProperty(window.visualViewport, 'height', { configurable: true, get: () => height });
    window.visualViewport.dispatchEvent(new Event('resize'));
  }, height);
const settled = (page) => page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(r, 200)))));

test('style panel while typing: the card moves out of the way of the text', async ({ page }) => {
  const panel = page.locator('.style-panel');
  const ta = page.locator('textarea.text-editor-input');
  const clear = async (what) => {
    await settled(page);
    const [p, t] = [await panel.boundingBox(), await ta.boundingBox()];
    assert.ok(!boxesOverlap(p, t), `${what}: panel ${JSON.stringify(p)} clear of the text ${JSON.stringify(t)}`);
    assert.ok(p.x >= 0 && p.x + p.width <= DESKTOP.width && p.y >= 0 && p.y + p.height <= DESKTOP.height, `${what}: panel on screen`);
    assert.ok(await page.evaluate(([x, y]) => document.elementFromPoint(x, y)?.tagName === 'TEXTAREA', [t.x + 3, t.y + t.height / 2]), `${what}: text visible`);
    return p;
  };
  // Where the card usually is: it goes to the other side.
  await page.mouse.dblclick(120, 300);
  await waitEditing(page);
  await page.keyboard.type('Under the panel');
  await panel.waitFor({ state: 'visible' });
  assert.ok((await clear('new text at the left')).x > DESKTOP.width / 2, 'docked right');
  await panelButton(page, 'Red').click();
  await clear('after a swatch');
  assert.ok((await editorState(page)).focused, 'still typing');
  await key(page, 'Escape');
  await waitNotEditing(page);
  await key(page, 'Escape');
  await settled(page); // the card is placed on the next frame
  assert.equal(await panel.evaluate((e) => e.style.left + e.style.right + e.style.top), '', 'back to the stylesheet');

  // Elsewhere it stays on the left.
  await page.mouse.dblclick(700, 500);
  await waitEditing(page);
  await page.keyboard.type('Out in the open');
  assert.ok((await clear('text in the middle')).x < 100, 'stays left');
  await key(page, 'Escape');
  await waitNotEditing(page);
  await key(page, 'Escape');

  // A line across both sides: the card goes under it.
  await page.mouse.dblclick(120, 180);
  await waitEditing(page);
  await page.keyboard.type('wide '.repeat(60));
  await clear('text across the window');
});

for (const [width, height, visible, at, textStaysClear] of [
  [568, 320, 160, [200, 120], false],
  // x = 76: just right of the Home / save-status card (x 12..66, y 72..154).
  [568, 320, 160, [76, 120], true],
  [320, 568, 270, [60, 250], true],
]) {
  test(`phone ${width}x${height} with a keyboard, text at x=${at[0]}: the style sheet stays usable`, async ({ page }) => {
    await useTool(page, 't', 'text');
    await page.touchscreen.tap(at[0], at[1]);
    await waitEditing(page);
    await page.keyboard.type('Low room');
    await fakeKeyboard(page, visible);
    await page.locator('.style-toggle-btn').tap();
    const panel = page.locator('.style-panel');
    await panel.waitFor();
    await settled(page);
    const [p, b] = [await panel.boundingBox(), await page.locator('.style-toggle-btn').boundingBox()];
    assert.ok(p.height >= 110, `sheet usable (${JSON.stringify(p)})`);
    assert.ok(p.y >= 0 && p.y + p.height <= visible, `sheet above the keyboard (${p.y}..${p.y + p.height})`);
    assert.ok(p.x >= 0 && p.x + p.width <= width && p.width >= 200, `sheet on screen (${JSON.stringify(p)})`);
    assert.ok(!boxesOverlap(p, b), 'sheet clear of its button');
    const t = await page.locator('textarea.text-editor-input').boundingBox();
    if (textStaysClear) assert.ok(!boxesOverlap(p, t), `sheet ${JSON.stringify(p)} clear of the text ${JSON.stringify(t)}`);
    assert.ok(b.y >= 0 && b.y + b.height <= visible, 'button above the keyboard');
    await panelButton(page, 'Red').tap();
    assert.equal((await els(page))[0].style.stroke, '#e03131');
    assert.ok((await editorState(page)).focused, 'still typing');
  }, { mobile: true, viewport: { width, height } });
}

test('phone: a tapped sticky note, and a double-tapped one, keep the editor open', async ({ page }) => {
  const typing = async (what) => {
    await waitEditing(page);
    await page.waitForTimeout(400);
    const s = await editorState(page);
    assert.ok(s.editing !== null && s.focused, `${what}: still editing (${JSON.stringify(s)})`);
  };
  await useTool(page, 'n', 'note');
  await page.touchscreen.tap(200, 400);
  await typing('new note');
  await page.keyboard.type('Tapped');
  await page.touchscreen.tap(60, 700);
  await waitNotEditing(page);
  assert.equal((await els(page))[0].text, 'Tapped');
  await useTool(page, 'v', 'select');
  await page.waitForTimeout(400);
  const [n] = await els(page);
  const p = await toScreen(page, n.x + n.w / 2, n.y + n.h / 2);
  await page.touchscreen.tap(p.x, p.y);
  await page.touchscreen.tap(p.x, p.y);
  await typing('double tap');
  await page.keyboard.type(' twice');
  assert.equal((await els(page))[0].text, 'Tapped twice');
}, { mobile: true });

test('style panel applies to the selection and to new elements', async ({ page }) => {
  const r = await drawRect(page, 600, 300, 800, 450);
  const panel = page.locator('.style-panel');
  await panel.waitFor({ state: 'visible' });
  await panel.locator('button[aria-label="Red"]').click();
  await panel.locator('.swatches[aria-label="Fill colour"] button[aria-label="Light blue"]').click();
  await panel.locator('button[aria-label="Bold"]').click();
  await panel.locator('button[aria-label="Dashed"]').click();
  let e = (await els(page))[0];
  assert.equal(e.style.stroke, '#e03131');
  assert.equal(e.style.fill, '#a5d8ff');
  approx(e.style.strokeWidth, 8, 0.01, 'stroke width');
  assert.equal(e.style.dash, 'dashed');
  // Opacity slider.
  await panel.locator('input[aria-label="Opacity"]').fill('50');
  e = (await els(page))[0];
  approx(e.style.opacity, 0.5, 0.02, 'opacity');
  assert.equal(e.id, r.id);
  // New elements: pick the arrow tool, choose green + triangle end, draw.
  await key(page, 'Escape');
  await useTool(page, 'a', 'arrow');
  await panel.locator('button[aria-label="Green"]').click();
  await panel.locator('button[aria-label="End: Triangle"]').click();
  await drag(page, 600, 600, 900, 650);
  await waitCount(page, 2);
  const arrow = (await els(page))[1];
  assert.equal(arrow.style.stroke, '#2f9e44');
  assert.equal(arrow.style.arrowEnd, 'triangle');
  // Font size on a text element.
  await useTool(page, 't', 'text');
  await page.mouse.click(1000, 300);
  await waitEditing(page);
  await page.keyboard.type('Big');
  await key(page, 'Escape');
  await waitNotEditing(page);
  const t = (await els(page))[2];
  await page.mouse.click(t.x + 5, t.y + 5);
  await panel.locator('button[aria-label="Font size extra large"]').click();
  const t2 = (await els(page))[2];
  approx(t2.style.fontSize, 56, 0.01, 'font size');
  assert.ok(t2.h > t.h * 1.5, 'text grew');
});

test('corner radius slider: live drag is one undo step, keyboard, drawn round, default for new shapes', async ({ page }) => {
  const panel = page.locator('.style-panel');
  const slider = panel.locator('input[aria-label="Corner radius"]');
  /** The panel rebuilds on the next frame after a change. */
  const shows = (v) => page.waitForFunction((v) => document.querySelector('.style-panel input[aria-label="Corner radius"]')?.value === v, v);
  const radius = () => page.evaluate(() => window.__quickwb.store.elements[0].style.cornerRadius);
  // Ellipses have no corners: no slider.
  await drawRect(page, 1000, 600, 1150, 700, 'o', 'ellipse');
  await panel.waitFor({ state: 'visible' });
  assert.equal(await slider.count(), 0, 'no slider for an ellipse');
  await page.locator('button[aria-label="Undo"]').click();
  await waitCount(page, 0);

  const r = await drawRect(page, 600, 300, 900, 500);
  await panel.locator('.swatches[aria-label="Fill colour"] button[aria-label="Light blue"]').click();
  // A rect without the setting shows the small radius it has always had.
  await shows('8');
  assert.equal(await radius(), undefined);
  assert.ok((await panelGroups(page)).includes('Corner radius'));

  // A real mouse drag to the far end previews while the button is down, then lands as one step.
  const box = await slider.boundingBox();
  const y = box.y + box.height / 2;
  await page.mouse.move(box.x + 7 + (box.width - 14) * (8 / 50), y);
  await page.mouse.down();
  for (let i = 1; i <= 8; i++) await page.mouse.move(box.x + 7 + (box.width - 14) * ((8 + (42 * i) / 8) / 50), y);
  await page.mouse.move(box.x + box.width + 20, y);
  await page.waitForFunction(() => window.__quickwb.store.elements[0].style.cornerRadius > 0.3);
  assert.equal(await page.evaluate(() => window.__quickwb.store.hasUncommitted), true, 'previewing, not committed');
  await page.mouse.up();
  await page.waitForFunction(() => !window.__quickwb.store.hasUncommitted);
  assert.equal(await radius(), 0.5);
  await shows('50');

  // Drawn round: a point near the corner is outside the fill now, the middle is still filled.
  await key(page, 'Escape');
  await page.mouse.move(1400, 880);
  const shot = async () => decodePng(page, await page.screenshot({ clip: { x: 600, y: 300, width: 300, height: 200 } }));
  let px = await shot();
  assert.ok(nearColor(px.px(150, 100), [0xa5, 0xd8, 0xff], 12), `middle filled: ${px.px(150, 100)}`);
  assert.ok(!nearColor(px.px(10, 10), [0xa5, 0xd8, 0xff], 40), `corner cut away: ${px.px(10, 10)}`);

  // One undo brings back the old corner (absent again), redo the round one.
  await page.locator('button[aria-label="Undo"]').click();
  await page.waitForFunction(() => !('cornerRadius' in window.__quickwb.store.elements[0].style));
  px = await shot();
  assert.ok(nearColor(px.px(10, 10), [0xa5, 0xd8, 0xff], 12), `old corner filled: ${px.px(10, 10)}`);
  await page.locator('button[aria-label="Redo"]').click();
  await page.waitForFunction(() => window.__quickwb.store.elements[0].style.cornerRadius === 0.5);

  // Keyboard: arrows step by 1 %.
  await page.mouse.click(r.x + r.w / 2, r.y + r.h / 2);
  await shows('50');
  await slider.focus();
  await key(page, 'ArrowLeft');
  await key(page, 'ArrowLeft');
  await page.waitForFunction(() => window.__quickwb.store.elements[0].style.cornerRadius === 0.48);
  await shows('48');
  assert.equal(await count(page), 1, 'arrow keys on the slider did not nudge or delete');

  // The value picked is the default for the next rect, and the note tool shows it.
  await page.locator('canvas').first().focus();
  await key(page, 'Escape');
  const r2 = await drawRect(page, 600, 600, 760, 700);
  assert.equal(r2.style.cornerRadius, 0.48);
  await useTool(page, 'n', 'note');
  await shows('48');
  const d = await drawRect(page, 1000, 300, 1200, 450, 'd', 'diamond');
  assert.equal(d.style.cornerRadius, 0.48);
  // Survives a reload (autosave and sanitising).
  await page.waitForTimeout(800);
  await reload(page);
  const after = await els(page);
  assert.deepEqual(after.map((e) => e.style.cornerRadius), [0.48, 0.48, 0.48]);
});

test('eraser removes what it touches', async ({ page }) => {
  await useTool(page, 'p', 'pen');
  await stroke(page, wave(500, 300));
  await waitCount(page, 1);
  await drawRect(page, 500, 450, 700, 550);
  await drawRect(page, 900, 450, 1000, 550);
  await useTool(page, 'e', 'eraser');
  await drag(page, 600, 200, 600, 470, { steps: 20 });
  await waitCount(page, 1);
  assert.equal((await els(page))[0].x, 900);
  await key(page, 'ControlOrMeta+z');
  await waitCount(page, 3);
});

/**
 * A two-finger trackpad scroll: small steps with the slight sideways (or up and
 * down) drift of two fingers, which adds up to nothing. Playwright's wheel
 * events carry no device and look like mouse notches when they move along one
 * axis only, so the two axes are what the app goes by (tools/math.ts).
 */
async function trackpadScroll(page, dx, dy) {
  // A gap: the next event starts a new scroll (WHEEL_STREAM_MS).
  await page.waitForTimeout(250);
  const steps = 2 * Math.max(1, Math.ceil(Math.max(Math.abs(dx), Math.abs(dy)) / 40));
  for (let i = 0; i < steps; i++) {
    const drift = i % 2 ? -1 : 1;
    await page.mouse.wheel(dx / steps || drift, dy / steps || drift);
  }
}

test('pan with trackpad scroll, space-drag, hand tool and middle drag', async ({ page }) => {
  await page.mouse.move(700, 450);
  await trackpadScroll(page, 0, 100);
  await page.waitForFunction(() => window.__quickwb.store.camera.y > 99);
  let c = await cam(page);
  approx(c.y, 100, 1, 'trackpad pan y');
  assert.equal(c.z, 1);
  await trackpadScroll(page, 80, 0);
  await page.waitForFunction(() => window.__quickwb.store.camera.x > 79);
  approx((await cam(page)).x, 80, 1, 'trackpad pan x');
  c = await cam(page);
  await page.keyboard.down('Space');
  await drag(page, 700, 450, 600, 350);
  await page.keyboard.up('Space');
  let c2 = await cam(page);
  approx(c2.x - c.x, 100, 1, 'space pan x');
  approx(c2.y - c.y, 100, 1, 'space pan y');
  assert.equal(await count(page), 0, 'space-drag did not draw');
  await useTool(page, 'h', 'hand');
  await drag(page, 600, 350, 700, 450);
  const c3 = await cam(page);
  approx(c3.x, c.x, 1, 'hand pan x');
  // Middle-button drag pans too.
  await useTool(page, 'v', 'select');
  await page.mouse.move(700, 450);
  await page.mouse.down({ button: 'middle' });
  await page.mouse.move(650, 400, { steps: 5 });
  await page.mouse.up({ button: 'middle' });
  c2 = await cam(page);
  approx(c2.x - c3.x, 50, 1, 'middle pan');
});

test('zoom: ctrl+wheel keeps the point under the cursor; buttons, fit, reset', async ({ page }) => {
  await drawRect(page, 900, 600, 1000, 700);
  await key(page, 'Escape');
  const at = { x: 1000, y: 300 };
  const c0 = await cam(page);
  const w0 = { x: c0.x + at.x / c0.z, y: c0.y + at.y / c0.z };
  await page.mouse.move(at.x, at.y);
  await page.keyboard.down('Control');
  await page.mouse.wheel(0, -100);
  await page.keyboard.up('Control');
  await page.waitForFunction(() => window.__quickwb.store.camera.z > 1);
  const c1 = await cam(page);
  assert.ok(c1.z > 1.1 && c1.z < 1.4, `one notch ~15-20% (${c1.z})`);
  approx(c1.x + at.x / c1.z, w0.x, 1e-6, 'anchor x');
  approx(c1.y + at.y / c1.z, w0.y, 1e-6, 'anchor y');
  // Buttons.
  await page.locator('button[aria-label="Zoom in"]').click();
  const c2 = await cam(page);
  assert.ok(c2.z > c1.z, 'zoom in button');
  await page.locator('button[aria-label="Zoom out"]').click();
  await page.locator('button[aria-label="Zoom out"]').click();
  assert.ok((await cam(page)).z < c2.z, 'zoom out button');
  // Label shows the zoom and resets to 100%.
  await page.locator('.zoom-label').click();
  assert.equal((await cam(page)).z, 1);
  assert.equal((await page.locator('.zoom-label').textContent()).trim(), '100%');
  // Fit: the rect ends up centred in the viewport.
  await page.locator('button[aria-label="Zoom to fit"]').click();
  const r = (await els(page))[0];
  const s = await toScreen(page, r.x + r.w / 2, r.y + r.h / 2);
  approx(s.x, DESKTOP.width / 2, 30, 'fit centre x');
  approx(s.y, DESKTOP.height / 2, 30, 'fit centre y');
  // Keyboard: Mod+0 resets, Mod+= zooms in.
  await key(page, 'ControlOrMeta+0');
  assert.equal((await cam(page)).z, 1);
  await key(page, 'ControlOrMeta+Equal');
  assert.ok((await cam(page)).z > 1);
  await key(page, 'Shift+Digit1');
  const s2 = await toScreen(page, r.x + r.w / 2, r.y + r.h / 2);
  approx(s2.x, DESKTOP.width / 2, 30, 'Shift+1 fit');
});

async function wheelZoomUntil(page, at, dir, pred) {
  await page.mouse.move(at.x, at.y);
  await page.keyboard.down('Control');
  for (let i = 0; i < 400; i++) {
    const z = (await cam(page)).z;
    if (pred(z)) break;
    for (let k = 0; k < 10; k++) await page.mouse.wheel(0, dir * -100);
  }
  await page.keyboard.up('Control');
  assert.ok(pred((await cam(page)).z), `zoom reached (${(await cam(page)).z})`);
}

test('deep zoom: draw at z >= 1e9 and z <= 1e-6, then fit', async ({ page }) => {
  await drawRect(page, 650, 350, 800, 450);
  await key(page, 'Escape');
  const at = { x: 720, y: 400 };
  await wheelZoomUntil(page, at, 1, (z) => z >= 1e9);
  // The anchored world point is still where it was.
  let c = await cam(page);
  approx(c.x + at.x / c.z, 720, 1e-3, 'anchor after deep zoom in');
  const tiny = await drawRect(page, 500, 300, 600, 380);
  assert.ok(tiny.w > 1e-8 && tiny.w < 1e-5, `tiny rect w ${tiny.w}`);
  approx(tiny.w * c.z, 100, 1, 'tiny rect is 100 px on screen');
  approx(tiny.style.strokeWidth * c.z, 2, 0.01, 'stroke width is 2 px on screen');
  await useTool(page, 'p', 'pen');
  await stroke(page, wave(700, 500, 200, 40));
  await waitCount(page, 3);
  const tinyPen = (await els(page))[2];
  approx(tinyPen.w * c.z, 200, 4, 'tiny pen stroke on-screen width');
  await key(page, 'Escape');
  await useTool(page, 'v', 'select');
  // Hit testing works at this zoom: click the tiny rect's outline.
  await page.mouse.click(500, 340);
  assert.deepEqual(await selection(page), [tiny.id]);
  await key(page, 'Escape');
  // Render check: ink where the rect outline is.
  const shot = await decodePng(page, await page.screenshot({ clip: { x: 490, y: 290, width: 120, height: 100 } }));
  assert.ok(dark(shot.px(10, 30)), 'tiny rect outline rendered');

  await wheelZoomUntil(page, at, -1, (z) => z <= 1e-6);
  c = await cam(page);
  const huge = await drawRect(page, 500, 300, 600, 380, 'o', 'ellipse');
  approx(huge.w * c.z, 100, 1, 'huge ellipse 100 px on screen');
  assert.ok(huge.w > 1e7, `huge w ${huge.w}`);
  await useTool(page, 'p', 'pen');
  await stroke(page, wave(700, 500, 200, 40));
  await waitCount(page, 5);
  await key(page, 'Escape');
  await key(page, 'Shift+Digit1');
  const list = await els(page);
  assert.equal(list.length, 5);
  assert.ok(list.every(finiteEl), 'finite geometry');
  assert.ok(list.every((e) => e.w >= 0 && e.h >= 0));
  c = await cam(page);
  assert.ok(Number.isFinite(c.z) && c.z > 0 && Number.isFinite(c.x) && Number.isFinite(c.y), 'finite camera');
  // Undo history still intact at the end.
  await key(page, 'ControlOrMeta+z');
  await waitCount(page, 4);
});

test('import via file chooser: PNG, SVG, PDF, text and binary', async ({ page }) => {
  const png = await makePng(page, 64, 48);
  const pdf = await makePdf(page);
  const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="80" height="40"><rect width="80" height="40" fill="#1971c2"/></svg>');
  await chooseFiles(page, () => clickToolbar(page, 'Insert image or file'), [
    { name: 'red.png', mimeType: 'image/png', buffer: png },
    { name: 'blue.svg', mimeType: 'image/svg+xml', buffer: svg },
    { name: 'doc.pdf', mimeType: 'application/pdf', buffer: pdf },
    { name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from('Hello from a file\nline two') },
    { name: 'data.bin', mimeType: 'application/octet-stream', buffer: Buffer.from([0, 1, 2, 3, 255, 0, 7]) },
  ]);
  await waitCount(page, 5);
  const list = await els(page);
  assert.deepEqual(list.map((e) => e.type), ['image', 'image', 'image', 'text', 'file']);
  approx(list[0].w, 64, 0.5, 'png natural width');
  approx(list[0].h, 48, 0.5, 'png natural height');
  approx(list[1].w / list[1].h, 2, 0.01, 'svg aspect');
  approx(list[2].w / list[2].h, 4 / 3, 0.02, 'pdf page aspect');
  assert.equal(list[3].text, 'Hello from a file\nline two');
  assert.equal(list[4].name, 'data.bin');
  assert.equal(list[4].size, 7);
  assert.equal((await selection(page)).length, 5, 'imported items selected');
  // The images actually draw: red pixels where the PNG is.
  await page.locator('.style-panel').waitFor({ state: 'visible' });
  await key(page, 'Escape');
  await page.mouse.move(1400, 880);
  const p = await toScreen(page, list[0].x + list[0].w / 2, list[0].y + 5);
  const shot = await decodePng(page, await page.screenshot({ clip: { x: p.x - 2, y: p.y - 2, width: 4, height: 4 } }));
  assert.ok(nearColor(shot.px(2, 2), [255, 0, 0], 10), `png pixels drawn: ${shot.px(2, 2)}`);
  // Keyboard shortcut I opens the chooser too.
  await chooseFiles(page, () => key(page, 'i'), [{ name: 'again.png', mimeType: 'image/png', buffer: png }]);
  await waitCount(page, 6);
  // The file card downloads its payload on double-click.
  const f = list[4];
  const fc = await toScreen(page, f.x + f.w / 2, f.y + f.h / 2);
  const dl = await download(page, () => page.mouse.dblclick(fc.x, fc.y));
  assert.equal(dl.name, 'data.bin');
  assert.deepEqual([...dl.bytes], [0, 1, 2, 3, 255, 0, 7]);
});

test('import via drag and drop at the drop point', async ({ page }) => {
  const png = await makePng(page, 40, 40);
  const dt = await page.evaluateHandle((b64) => {
    const bin = atob(b64);
    const u8 = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
    const d = new DataTransfer();
    d.items.add(new File([u8], 'drop.png', { type: 'image/png' }));
    return d;
  }, png.toString('base64'));
  await page.dispatchEvent('#board', 'dragenter', { dataTransfer: dt });
  await page.waitForFunction(() => document.querySelector('.qwb-drop-hint')?.classList.contains('is-visible'));
  await page.dispatchEvent('#board', 'dragover', { dataTransfer: dt, clientX: 300, clientY: 600 });
  await page.dispatchEvent('#board', 'drop', { dataTransfer: dt, clientX: 300, clientY: 600 });
  await waitCount(page, 1);
  const [img] = await els(page);
  assert.equal(img.type, 'image');
  approx(img.x + img.w / 2, 300, 1, 'dropped at x');
  approx(img.y + img.h / 2, 600, 1, 'dropped at y');
  assert.equal(await page.locator('.qwb-drop-hint.is-visible').count(), 0, 'hint hidden after drop');
});

test('persistence across reload: elements, image asset, theme, camera', async ({ page }) => {
  await drawRect(page, 500, 300, 700, 400);
  await chooseFiles(page, () => clickToolbar(page, 'Insert image or file'), [
    { name: 'red.png', mimeType: 'image/png', buffer: await makePng(page, 50, 50) },
  ]);
  await waitCount(page, 2);
  await menu(page, 'Dark theme');
  await page.waitForFunction(() => document.documentElement.dataset.theme === 'dark');
  await page.mouse.move(700, 450);
  await trackpadScroll(page, 0, 120);
  await page.waitForFunction(() => window.__quickwb.store.camera.y > 0);
  const before = await els(page);
  const c = await cam(page);
  // Wait until the debounced autosave has written the current state to IndexedDB.
  await until(() =>
    page.evaluate(async (n) => {
      const db = await new Promise((res, rej) => {
        const r = indexedDB.open('quickwb', 1);
        r.onsuccess = () => res(r.result);
        r.onerror = () => rej(r.error);
      });
      const rec = await new Promise((res) => {
        const r = db.transaction('kv').objectStore('kv').get('board');
        r.onsuccess = () => res(r.result);
        r.onerror = () => res(null);
      });
      db.close();
      return !!rec && rec.theme === 'dark' && rec.document.elements.length === n && rec.document.camera?.y > 0;
    }, before.length),
  );
  await reload(page);
  const after = await els(page);
  assert.deepEqual(after, before);
  assert.equal(await page.evaluate(() => document.documentElement.dataset.theme), 'dark');
  const c2 = await cam(page);
  approx(c2.y, c.y, 1e-6, 'camera restored');
  const ok = await page.evaluate((id) => window.__quickwb.store.assets.get(id)?.blob.size > 0, after[1].assetId);
  assert.ok(ok, 'image asset restored');
  // Pixels: dark background, red image.
  const img = after[1];
  const p = await toScreen(page, img.x + img.w / 2, img.y + img.h / 4);
  await page.mouse.move(1400, 880);
  await page.waitForFunction(() => window.__quickwb.images.isReady?.() ?? true);
  const shot = await decodePng(page, await page.screenshot({ clip: { x: Math.round(p.x) - 1, y: Math.round(p.y) - 1, width: 3, height: 3 } }));
  assert.ok(nearColor(shot.px(1, 1), [255, 0, 0], 10), `image drawn after reload: ${shot.px(1, 1)}`);
});

test('save .qwb, clear, open .qwb round trip', async ({ page }) => {
  await sampleBoard(page);
  await chooseFiles(page, () => key(page, 'i'), [{ name: 'pic.png', mimeType: 'image/png', buffer: await makePng(page, 30, 20) }]);
  await waitCount(page, 5);
  const before = await els(page);
  const saved = await download(page, () => menu(page, 'Save to file'));
  assert.match(saved.name, /\.qwb$/);
  // Clear (confirm dialog).
  await menu(page, 'Clear board');
  await page.getByRole('dialog').getByRole('button', { name: 'Clear board' }).click();
  await waitCount(page, 0);
  // Open via Mod+O and the file chooser.
  const file = path.join(OUT, 'roundtrip.qwb');
  await writeFile(file, saved.bytes);
  await chooseFiles(page, () => key(page, 'ControlOrMeta+o'), [file]);
  await waitCount(page, before.length);
  assert.deepEqual(await els(page), before);
  const img = (await els(page)).find((e) => e.type === 'image');
  assert.ok(await page.evaluate((id) => window.__quickwb.store.assets.get(id)?.blob.size > 0, img.assetId), 'asset restored');
  // Opening over a non-empty board asks first; cancelling keeps the board.
  await chooseFiles(page, () => key(page, 'ControlOrMeta+o'), [file]);
  const dlg = page.getByRole('dialog');
  await dlg.waitFor();
  await dlg.getByRole('button', { name: 'Cancel' }).click();
  await dlg.waitFor({ state: 'detached' });
  assert.equal(await count(page), before.length);
  // A broken file shows an error toast and changes nothing.
  const bad = path.join(OUT, 'broken.qwb');
  await writeFile(bad, 'not a board');
  await chooseFiles(page, () => key(page, 'ControlOrMeta+o'), [bad]);
  await page.locator('.toast').first().waitFor();
  assert.equal(await count(page), before.length);
});

/** Pen strokes with a width per point, as a pressure-sensitive pen in the Mac app records them (the web app itself has none to record). */
function pressureStrokes(style) {
  const make = (id, n, at, extra = {}) => {
    const pts = Array.from({ length: n }, (_, i) => at(i / (n - 1)));
    const x = Math.min(...pts.map((p) => p[0]));
    const y = Math.min(...pts.map((p) => p[1]));
    return {
      id,
      type: 'path',
      x,
      y,
      w: Math.max(...pts.map((p) => p[0])) - x,
      h: Math.max(...pts.map((p) => p[1])) - y,
      rotation: 0,
      points: pts.flatMap((p) => [p[0] - x, p[1] - y]),
      widths: pts.map((p) => p[2]),
      highlighter: false,
      ...extra,
      style: { ...style, stroke: 'ink', strokeWidth: 8, ...extra.style },
    };
  };
  const turn = 2 * Math.PI;
  return [
    // A straight line pressed harder and harder: 1.6 to 24 wide.
    make('taper', 41, (t) => [300 + 500 * t, 180, 0.2 + 2.8 * t]),
    // Handwriting-like loops, heavy on the way down and light on the way up.
    make('loops', 160, (t) => [330 + 460 * t + 38 * Math.sin(turn * 6 * t), 330 - 60 * Math.cos(turn * 6 * t), 0.9 + 0.75 * Math.sin(turn * 6 * t)]),
    // See-through, crossing itself, few points with sharp corners.
    make('zigzag', 7, (t) => [300 + 500 * t, 460 + (Math.round(t * 6) % 2) * 90, [0.3, 2.5, 0.3, 2.5, 0.3, 2.5, 0.3][Math.round(t * 6)]], { style: { stroke: '#e03131', opacity: 0.5 } }),
    make('spiral', 120, (t) => [1040 + 130 * t * Math.cos(turn * 3 * t), 300 + 130 * t * Math.sin(turn * 3 * t), 0.2 + 2 * t], { style: { stroke: '#1971c2' } }),
    make('dot', 1, () => [900, 500, 3]),
    // Kept but not shown.
    make('mark', 20, (t) => [950 + 250 * t, 520, 0.2 + 3 * t], { highlighter: true, style: { stroke: '#ffd43b', strokeWidth: 24 } }),
  ];
}

test('strokes of varying width: drawn, picked, erased, resized, copied, exported, saved', async ({ page }) => {
  await page.evaluate((list) => {
    const { store } = window.__quickwb;
    store.addElements(list);
    store.commit();
  }, pressureStrokes(await page.evaluate(() => window.__quickwb.store.prefs)));
  await page.mouse.move(1430, 890);
  const board = { x: 260, y: 120, width: 960, height: 480 };
  const shoot = async (name) => {
    const png = await page.screenshot({ clip: board, path: path.join(OUT, `widths-${name}.png`) });
    return decodePng(page, png);
  };
  /** Rows of dark (light on the dark theme) pixels around (x, y). */
  const thick = (img, x, y, lit = false) => {
    let n = 0;
    for (let d = -30; d <= 30; d++) {
      const p = img.px(x - board.x, y + d - board.y);
      const sum = p[0] + p[1] + p[2];
      if (lit ? sum > 450 : sum < 380) n++;
    }
    return n;
  };
  const light = await shoot('light');
  for (const [x, w] of [[310, 2], [420, 7], [550, 12.8], [675, 18.4], [790, 23.6]]) approx(thick(light, x, 180), w, 1.5, `the line at ${x}`);
  // One coat of the see-through ink, joints and thick parts alike.
  const coat = light.px(383 - board.x, 550 - board.y);
  for (let x = 380; x <= 388; x += 2) assert.ok(nearColor(light.px(x - board.x, 548 - board.y), coat.slice(0, 3), 4), `even coat at ${x}`);
  await page.evaluate(() => window.__quickwb.store.setTheme('dark'));
  const night = await shoot('dark');
  approx(thick(night, 790, 180, true), 23.6, 1.5, 'dark theme');
  await page.evaluate(() => window.__quickwb.store.setTheme('light'));

  // Magnified, the outline stays smooth and the right size.
  await page.evaluate(() => window.__quickwb.store.setCamera({ x: 470, y: 255, z: 8 }));
  await page.screenshot({ path: path.join(OUT, 'widths-zoomed.png') });
  await page.evaluate(() => window.__quickwb.store.setCamera({ x: 0, y: 0, z: 1 }));

  // Picked at the edge of the thick end (12 from the points), not further off.
  await key(page, 'v');
  await page.mouse.click(780, 215);
  assert.deepEqual(await selection(page), []);
  await page.mouse.click(780, 191);
  assert.deepEqual(await selection(page), ['taper']);

  // Resized with a handle, copied, undone: the widths stay with the points.
  await page.mouse.click(330, 270);
  assert.deepEqual(await selection(page), ['loops']);
  const { widths, w } = (await els(page))[1];
  const h = await handle(page, 'e');
  await drag(page, h.x, h.y, h.x + 60, h.y);
  const loops = (await els(page))[1];
  approx(loops.w, w + 60, 2, 'wider');
  assert.deepEqual(loops.widths, widths);
  await key(page, 'ControlOrMeta+c');
  await page.mouse.move(700, 680);
  await key(page, 'ControlOrMeta+v');
  await waitCount(page, 7);
  assert.deepEqual((await els(page)).at(-1).widths, widths);
  await key(page, 'ControlOrMeta+z');
  await key(page, 'ControlOrMeta+z');
  await waitCount(page, 6);
  approx((await els(page))[1].w, w, 0.01, 'resize undone');
  await key(page, 'Escape');

  // PNG export: the crop holds all of the ink, and the picture shows it.
  const before = await els(page);
  await startExport(page);
  const crop = await page.evaluate(() => window.__quickwb.store.crop);
  assert.ok(crop.y < 168 && crop.x < 300, 'crop holds the line');
  const { bytes } = await exportNow(page);
  await writeFile(path.join(OUT, 'widths-export.png'), bytes);
  const out = await decodePng(page, bytes);
  const k = out.width / crop.w;
  let rows = 0;
  for (let y = 150; y < 210; y += 1 / k) if (dark(out.px((790 - crop.x) * k, (y - crop.y) * k))) rows++;
  approx(rows / k, 23.6, 1.5, 'exported thickness');
  await page.waitForFunction(() => window.__quickwb.store.mode === 'board');

  // A saved board and a reload bring them back as they were.
  const saved = await download(page, () => menu(page, 'Save to file'));
  const file = path.join(OUT, 'widths.qwb');
  await writeFile(file, saved.bytes);
  await menu(page, 'Clear board');
  await page.getByRole('dialog').getByRole('button', { name: 'Clear board' }).click();
  await waitCount(page, 0);
  await chooseFiles(page, () => key(page, 'ControlOrMeta+o'), [file]);
  await waitCount(page, before.length);
  assert.deepEqual(await els(page), before);

  // The eraser takes the line at the edge of its thick end too.
  await key(page, 'Escape');
  await page.evaluate(() => window.__quickwb.store.setCamera({ x: 0, y: 0, z: 1 }));
  await useTool(page, 'e', 'eraser');
  await drag(page, 770, 160, 790, 170);
  await waitCount(page, before.length - 1);
  assert.ok(!(await els(page)).some((e) => e.id === 'taper'), 'the line erased');
});

test('export: auto crop, PNG content cropped, crop editing, auto crop restores', async ({ page }) => {
  await sampleBoard(page);
  const list = await els(page);
  await startExport(page);
  // Toolbar and menu are hidden; the crop frame covers all content.
  assert.equal(await page.locator('.toolbar').isVisible(), false);
  const crop = await page.evaluate(() => window.__quickwb.store.crop);
  for (const e of list) {
    assert.ok(e.x >= crop.x && e.y >= crop.y && e.x + e.w <= crop.x + crop.w && e.y + e.h <= crop.y + crop.h, `${e.type} inside crop`);
  }
  const size = await exportSize(page);
  approx(size.w, Math.round(crop.w), 1, 'readout w');
  const { name, bytes } = await exportNow(page);
  assert.match(name, /\.png$/);
  assert.ok(isPng(bytes), 'valid PNG signature');
  const img = await decodePng(page, bytes);
  assert.equal(img.width, size.w);
  assert.equal(img.height, size.h);
  // Corners are background; the rect's left edge has ink.
  for (const [x, y] of [[1, 1], [img.width - 2, 1], [1, img.height - 2], [img.width - 2, img.height - 2]]) {
    assert.ok(nearColor(img.px(x, y), [255, 255, 255], 2), `corner ${x},${y} is background: ${img.px(x, y)}`);
  }
  const rect = list[0];
  const k = img.width / crop.w;
  assert.ok(dark(img.px((rect.x - crop.x) * k, (rect.y + rect.h / 2 - crop.y) * k)), 'ink on the rect edge');
  // Cropped to the content: padding is 4% of the content's longer side (plus stroke / arrowhead reach).
  const content = {
    x0: Math.min(...list.map((e) => e.x)),
    y0: Math.min(...list.map((e) => e.y)),
    x1: Math.max(...list.map((e) => e.x + e.w)),
    y1: Math.max(...list.map((e) => e.y + e.h)),
  };
  const pad = Math.max(content.x1 - content.x0, content.y1 - content.y0) * 0.04;
  for (const [gap, label] of [
    [content.x0 - crop.x, 'left'],
    [content.y0 - crop.y, 'top'],
    [crop.x + crop.w - content.x1, 'right'],
    [crop.y + crop.h - content.y1, 'bottom'],
  ]) {
    assert.ok(gap >= pad - 1 && gap <= pad + 14, `${label} padding ${gap} (expected about ${pad})`);
  }
  // A successful export leaves export mode.
  await page.waitForFunction(() => window.__quickwb.store.mode === 'board');
  assert.equal(await page.locator('.export-bar').isVisible(), false);
  await page.locator('.toast').filter({ hasText: 'Exported PNG' }).waitFor();

  // Drag the SE crop handle inwards: the size follows.
  await startExport(page);
  const se = await page.evaluate(async () => {
    const { cropHandles } = await import('/src/core/handles.ts');
    const s = window.__quickwb.store;
    return cropHandles(s.crop, s.camera).find((h) => h.id === 'se');
  });
  const c0 = await cam(page);
  await drag(page, se.x, se.y, se.x - 100, se.y - 50);
  const s2 = await exportSize(page);
  approx(s2.w, size.w - 100 / c0.z, 2, 'readout after handle drag w');
  approx(s2.h, size.h - 50 / c0.z, 2, 'readout after handle drag h');
  // Draw a brand-new crop by dragging outside the current one.
  const crop2 = await page.evaluate(() => window.__quickwb.store.crop);
  const tl = await toScreen(page, crop2.x, crop2.y);
  const start = { x: Math.max(5, tl.x - 40), y: tl.y + 10 };
  await drag(page, start.x, start.y, start.x + 300, start.y + 200);
  const s3 = await exportSize(page);
  const c1 = await cam(page);
  approx(s3.w, Math.round(300 / c1.z), 2, 'new crop w');
  approx(s3.h, Math.round(200 / c1.z), 2, 'new crop h');
  // Scale 2x doubles the pixel size.
  await page.locator('.export-bar button[aria-label="2x scale"]').click();
  const s4 = await exportSize(page);
  approx(s4.w, s3.w * 2, 1, '2x');
  await page.locator('.export-bar button[aria-label="1x scale"]').click();
  // Moving the crop by dragging inside keeps its size.
  const crop3 = await page.evaluate(() => window.__quickwb.store.crop);
  const mid = await toScreen(page, crop3.x + crop3.w / 2, crop3.y + crop3.h / 2);
  await drag(page, mid.x, mid.y, mid.x + 40, mid.y + 30);
  const crop4 = await page.evaluate(() => window.__quickwb.store.crop);
  approx(crop4.x - crop3.x, 40 / c1.z, 0.5, 'crop moved');
  assert.deepEqual(await exportSize(page), s3);
  const small = await exportNow(page);
  const smallImg = await decodePng(page, small.bytes);
  assert.equal(smallImg.width, s3.w);
  assert.equal(smallImg.height, s3.h);
  await page.waitForFunction(() => window.__quickwb.store.mode === 'board');
  await startExport(page);
  await page.locator('.export-bar button[aria-label="1x scale"]').click();
  // Shrink the crop, then Auto crop restores the content crop.
  const se2 = await page.evaluate(async () => {
    const { cropHandles } = await import('/src/core/handles.ts');
    const s = window.__quickwb.store;
    return cropHandles(s.crop, s.camera).find((h) => h.id === 'se');
  });
  await drag(page, se2.x, se2.y, se2.x - 120, se2.y - 80);
  // Auto crop restores the original crop.
  await page.locator('.eb-auto').click();
  const back = await page.evaluate(() => window.__quickwb.store.crop);
  for (const k2 of ['x', 'y', 'w', 'h']) approx(back[k2], crop[k2], 1e-6, `auto crop ${k2}`);
  assert.deepEqual(await exportSize(page), size);
  // Cancel leaves export mode; the board is untouched.
  await page.locator('.eb-cancel').click();
  await page.waitForFunction(() => window.__quickwb.store.mode === 'board');
  assert.equal(await page.locator('.toolbar').isVisible(), true);
  assert.deepEqual(await els(page), list);
});

test('export PDF: one page with the crop size', async ({ page }) => {
  await sampleBoard(page);
  await startExport(page);
  await page.locator('.export-bar button[aria-label="PDF format"]').click();
  const size = await exportSize(page);
  const { name, bytes } = await exportNow(page);
  assert.match(name, /\.pdf$/);
  assert.equal(new TextDecoder('latin1').decode(bytes.subarray(0, 5)), '%PDF-');
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const task = pdfjs.getDocument({ data: bytes, isEvalSupported: false, disableFontFace: true, verbosity: 0 });
  const doc = await task.promise;
  assert.equal(doc.numPages, 1);
  const pg = await doc.getPage(1);
  const [, , wPt, hPt] = pg.view;
  approx(wPt, size.w * 0.75, 1, 'page width in pt');
  approx(hPt, size.h * 0.75, 1, 'page height in pt');
  await task.destroy(); // pdfjs-dist 6: the loading task owns the document's lifetime
  // Escape leaves export mode.
  await key(page, 'Escape');
  await page.waitForFunction(() => window.__quickwb.store.mode === 'board');
});

test('export: transparent background and dark theme', async ({ page }) => {
  await sampleBoard(page);
  await startExport(page);
  await page.locator('.eb-switch').click();
  assert.equal(await page.locator('.eb-switch').getAttribute('aria-checked'), 'false');
  const clear = await decodePng(page, (await exportNow(page)).bytes);
  assert.equal(clear.px(1, 1)[3], 0, 'transparent corner');
  await page.waitForFunction(() => window.__quickwb.store.mode === 'board');
  await menu(page, 'Dark theme');
  await page.waitForFunction(() => document.documentElement.dataset.theme === 'dark');
  await key(page, 'ControlOrMeta+e');
  await page.waitForFunction(() => window.__quickwb.store.mode === 'export');
  // Background setting is remembered for the session: switch it back on.
  assert.equal(await page.locator('.eb-switch').getAttribute('aria-checked'), 'false', 'background choice remembered');
  await page.locator('.eb-switch').click();
  const crop = await page.evaluate(() => window.__quickwb.store.crop);
  const img = await decodePng(page, (await exportNow(page)).bytes);
  assert.ok(nearColor(img.px(1, 1), [0x17, 0x17, 0x1a], 2), `dark background: ${img.px(1, 1)}`);
  // Ink is light in dark mode: the rect edge is bright.
  const rect = (await els(page))[0];
  const k = img.width / crop.w;
  const p = img.px((rect.x - crop.x) * k, (rect.y + rect.h / 2 - crop.y) * k);
  assert.ok(p[0] + p[1] + p[2] > 500, `light ink in dark export: ${p}`);
});

test('mobile 390x844 with touch: toolbar, draw, pinch-zoom', async ({ page }) => {
  const bar = await page.locator('.toolbar').boundingBox();
  assert.ok(bar.x >= 0 && bar.x + bar.width <= MOBILE.width, 'toolbar fits horizontally');
  assert.ok(bar.y + bar.height <= MOBILE.height && bar.y > MOBILE.height / 2, 'toolbar at the bottom');
  await page.locator('.toolbar button[aria-label^="Pens"]').tap();
  assert.equal(await tool(page), 'pen');
  const cdp = await page.context().newCDPSession(page);
  const touch = async (type, points) =>
    cdp.send('Input.dispatchTouchEvent', { type, touchPoints: points.map(([x, y], id) => ({ x, y, id })) });
  await touch('touchStart', [[100, 300]]);
  for (let i = 1; i <= 10; i++) await touch('touchMove', [[100 + i * 15, 300 + Math.sin(i / 2) * 30]]);
  await touch('touchEnd', []);
  await waitCount(page, 1);
  const [p] = await els(page);
  assert.equal(p.type, 'path');
  approx(p.w, 150, 4, 'touch stroke width');
  // The style panel must not cover the toolbar.
  const panel = page.locator('.style-panel');
  if (await panel.isVisible()) {
    const pb = await panel.boundingBox();
    assert.ok(pb.y + pb.height <= bar.y + 1, 'style panel above the toolbar');
  }
  // Pinch out: z grows, no element drawn.
  const z0 = (await cam(page)).z;
  await touch('touchStart', [[150, 500], [250, 500]]);
  for (let i = 1; i <= 10; i++) await touch('touchMove', [[150 - i * 10, 500], [250 + i * 10, 500]]);
  await touch('touchEnd', []);
  const z1 = (await cam(page)).z;
  approx(z1 / z0, 3, 0.2, 'pinch zoom factor');
  assert.equal(await count(page), 1, 'pinch drew nothing');
  // Export bar fits on the phone.
  await startExport(page, { tap: true });
  await page.waitForFunction(() => window.__quickwb.store.mode === 'export');
  const eb = await page.locator('.export-bar').boundingBox();
  assert.ok(eb.x >= 0 && eb.x + eb.width <= MOBILE.width && eb.y + eb.height <= MOBILE.height, 'export bar fits');
}, { mobile: true });

test('context menu, help dialog and menu work', async ({ page }) => {
  await drawRect(page, 600, 300, 800, 450);
  await page.mouse.click(600, 375, { button: 'right' });
  const cm = page.getByRole('menu');
  await cm.waitFor();
  await cm.getByRole('menuitem', { name: /Duplicate/ }).click();
  await waitCount(page, 2);
  await key(page, '?');
  const help = page.getByRole('dialog');
  await help.waitFor();
  assert.ok((await help.textContent()).includes('Keyboard shortcuts'));
  await key(page, 'Escape');
  await help.waitFor({ state: 'detached' });
  await menu(page, 'Select all');
  assert.equal((await selection(page)).length, 2);
});

// ============================================================ regression tests

/** The board record autosaved in IndexedDB (null when none). */
function savedBoard(page) {
  return page.evaluate(async () => {
    const db = await new Promise((res, rej) => {
      const r = indexedDB.open('quickwb', 1);
      r.onsuccess = () => res(r.result);
      r.onerror = () => rej(r.error);
    });
    const rec = await new Promise((res) => {
      const r = db.transaction('kv').objectStore('kv').get('board');
      r.onsuccess = () => res(r.result ?? null);
      r.onerror = () => res(null);
    });
    db.close();
    return rec;
  });
}

/** Screen rect of the current selection's bounds. */
async function selectionScreenBox(page) {
  return page.evaluate(async () => {
    const { contentBounds } = await import('/src/core/elements.ts');
    const { worldRectToScreen } = await import('/src/core/camera.ts');
    const s = window.__quickwb.store;
    return worldRectToScreen(s.camera, contentBounds(s.selectedElements()));
  });
}

test('a tiny selected element and a pen dot move instead of resizing', async ({ page }) => {
  await useTool(page, 'r', 'rect');
  await drag(page, 300, 300, 312, 312, { steps: 4 });
  await waitCount(page, 1);
  const [r] = await els(page);
  assert.deepEqual(await selection(page), [r.id], 'new rect selected');
  await page.waitForTimeout(400);
  await drag(page, 306, 306, 500, 500);
  const [r2] = await els(page);
  approx(r2.x - r.x, 194, 1, 'tiny rect moved x');
  approx(r2.y - r.y, 194, 1, 'tiny rect moved y');
  approx(r2.w, r.w, 1e-9, 'tiny rect keeps its width');
  approx(r2.h, r.h, 1e-9, 'tiny rect keeps its height');
  // A pen dot (click without moving) can be selected and dragged.
  await useTool(page, 'p', 'pen');
  await page.mouse.click(700, 300);
  await waitCount(page, 2);
  const dot = (await els(page))[1];
  assert.equal(dot.type, 'path');
  await useTool(page, 'v', 'select');
  await page.mouse.click(700, 300);
  assert.deepEqual(await selection(page), [dot.id], 'dot selected');
  await page.waitForTimeout(400);
  await drag(page, 700, 300, 800, 400);
  const dot2 = (await els(page))[1];
  approx(dot2.x - dot.x, 100, 1, 'dot moved x');
  approx(dot2.y - dot.y, 100, 1, 'dot moved y');
  approx(dot2.w, dot.w, 1e-9, 'dot keeps its size');
});

test('undo in a creation tool leaves no selection', async ({ page }) => {
  const r = await drawRect(page, 300, 300, 500, 400);
  assert.deepEqual(await selection(page), [r.id]);
  const w = await handle(page, 'w');
  await drag(page, w.x, w.y, w.x + 50, w.y);
  approx((await els(page))[0].x, 350, 1, 'resized');
  await useTool(page, 'p', 'pen');
  await stroke(page, wave(600, 600, 100, 20));
  await waitCount(page, 2);
  await key(page, 'ControlOrMeta+z');
  await waitCount(page, 1);
  assert.equal(await tool(page), 'pen');
  assert.deepEqual(await selection(page), [], 'no selection in the pen tool after undo');
  await key(page, 'ControlOrMeta+z');
  await page.waitForFunction(() => window.__quickwb.store.elements[0].x === 300);
  assert.deepEqual(await selection(page), [], 'still no selection');
  // Backspace in the pen tool deletes nothing.
  await key(page, 'Backspace');
  assert.equal(await count(page), 1);
  // Selection handles are not drawn: the canvas just right of the old w handle is plain background.
  assert.equal(await page.evaluate(() => window.__quickwb.store.selection.size), 0);
});

test('export restores the camera exactly (also from a deep zoom); 1x size is stable', async ({ page }) => {
  await sampleBoard(page);
  const c0 = await cam(page);
  await startExport(page);
  const size1 = await exportSize(page);
  await page.locator('.eb-cancel').click();
  await page.waitForFunction(() => window.__quickwb.store.mode === 'board');
  assert.deepEqual(await cam(page), c0, 'cancel restores the camera');
  await startExport(page);
  assert.deepEqual(await exportSize(page), size1, '1x size is the same in the next session');
  await key(page, 'Escape');
  await page.waitForFunction(() => window.__quickwb.store.mode === 'board');
  assert.deepEqual(await cam(page), c0, 'Escape restores the camera');
  await startExport(page);
  assert.deepEqual(await exportSize(page), size1, '1x size is stable after Escape');
  const { name } = await exportNow(page);
  assert.match(name, /\.png$/);
  await page.waitForFunction(() => window.__quickwb.store.mode === 'board');
  assert.deepEqual(await cam(page), c0, 'a finished export restores the camera');
  // Deep zoom (z > 1e5) into the pen stroke, then export and cancel.
  await page.mouse.move(600, 650);
  for (let i = 0; i < 150 && (await cam(page)).z < 2e5; i++) {
    await page.keyboard.down('Control');
    await page.mouse.wheel(0, -1000);
    await page.keyboard.up('Control');
  }
  const deep = await cam(page);
  assert.ok(deep.z >= 2e5, `deep zoom reached: ${deep.z}`);
  await startExport(page);
  await page.locator('.eb-cancel').click();
  await page.waitForFunction(() => window.__quickwb.store.mode === 'board');
  assert.deepEqual(await cam(page), deep, 'deep camera restored exactly');
});

test('export: an SVG with foreignObject exports to PNG and PDF', async ({ page }) => {
  const svg = Buffer.from(
    '<svg xmlns="http://www.w3.org/2000/svg" width="200" height="100"><rect width="200" height="100" fill="#ccffee"/>' +
      '<foreignObject x="10" y="10" width="180" height="80"><div xmlns="http://www.w3.org/1999/xhtml">HTML text in SVG</div></foreignObject></svg>',
  );
  await chooseFiles(page, () => clickToolbar(page, 'Insert image or file'), [{ name: 'fo.svg', mimeType: 'image/svg+xml', buffer: svg }]);
  await waitCount(page, 1);
  await key(page, 'Escape');
  await startExport(page);
  const png = await exportNow(page);
  assert.match(png.name, /\.png$/);
  assert.ok(isPng(png.bytes), 'a PNG was downloaded');
  const img = await decodePng(page, png.bytes);
  // Bottom-right part of the SVG (outside the foreignObject text) is the rect colour.
  assert.ok(nearColor(img.px(img.width * 0.9, img.height * 0.85), [0xcc, 0xff, 0xee], 12), `svg pixels: ${img.px(img.width * 0.9, img.height * 0.85)}`);
  await startExport(page);
  await page.locator('.export-bar button[aria-label="PDF format"]').click();
  const pdf = await exportNow(page);
  assert.match(pdf.name, /\.pdf$/);
  assert.equal(new TextDecoder('latin1').decode(pdf.bytes.subarray(0, 5)), '%PDF-');
  assert.equal(await page.locator('.toast.error').count(), 0, 'no error toast');
});

test('export: SVGs with foreignObject in a nested data: SVG or under a prefixed root still export', async ({ page }) => {
  const inner = '<svg xmlns="http://www.w3.org/2000/svg" width="80" height="40"><rect width="80" height="40" fill="#ff8800"/>' +
    '<foreignObject width="80" height="40"><div xmlns="http://www.w3.org/1999/xhtml">label</div></foreignObject></svg>';
  const b64 = Buffer.from(inner).toString('base64');
  const nested = Buffer.from(
    '<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="200" height="100">' +
      '<rect width="200" height="100" fill="#ccffee"/>' +
      `<image x="0" y="0" width="80" height="40" href="data:image/svg+xml;base64,${b64}"/>` +
      `<image x="100" y="0" width="80" height="40" xlink:href="data:image/svg+xml;utf8,${encodeURIComponent(inner)}"/>` +
      `<filter id="f"><feImage href="data:image/svg+xml;base64,${b64}"/></filter><rect x="0" y="60" width="10" height="10" filter="url(#f)"/></svg>`,
  );
  const prefixed = Buffer.from(
    '<s:svg xmlns:s="http://www.w3.org/2000/svg" width="200" height="50"><s:rect width="200" height="50" fill="#ccffee"/>' +
      '<s:foreignObject width="100" height="50"><div xmlns="http://www.w3.org/1999/xhtml">HTML</div></s:foreignObject></s:svg>',
  );
  await chooseFiles(page, () => clickToolbar(page, 'Insert image or file'), [
    { name: 'nested.svg', mimeType: 'image/svg+xml', buffer: nested },
    { name: 'prefixed.svg', mimeType: 'image/svg+xml', buffer: prefixed },
  ]);
  await waitCount(page, 2);
  const [a, b] = await els(page);
  approx(b.w / b.h, 4, 0.01, 'prefixed root keeps its declared 200x50 size (not the 300x150 fallback)');
  approx(a.w / a.h, 2, 0.01, 'nested svg keeps its 200x100 aspect');
  await key(page, 'Escape');
  await startExport(page);
  const png = await exportNow(page);
  assert.ok(isPng(png.bytes), 'a PNG was downloaded');
  const img = await decodePng(page, png.bytes);
  // The nested SVG icon itself still shows (orange), only its HTML label is gone.
  let orange = 0;
  for (let y = 0; y < img.height; y += 2) for (let x = 0; x < img.width; x += 2) if (nearColor(img.px(x, y), [0xff, 0x88, 0x00], 16)) orange++;
  assert.ok(orange > 50, `nested svg icon drawn: ${orange}`);
  assert.equal(await page.locator('.toast.error').count(), 0, 'no error toast');
});

test('lock / unlock via the context menu; draw on a locked image; the eraser keeps images', async ({ page }) => {
  await chooseFiles(page, () => clickToolbar(page, 'Insert image or file'), [
    { name: 'photo.png', mimeType: 'image/png', buffer: await makePng(page, 300, 200) },
  ]);
  await waitCount(page, 1);
  const [img] = await els(page);
  const c = await toScreen(page, img.x + img.w / 2, img.y + img.h / 2);
  // Lock from the context menu.
  await page.mouse.click(c.x, c.y, { button: 'right' });
  await page.getByRole('menu').getByRole('menuitem', { name: /^Lock\b/ }).click();
  await page.waitForFunction(() => window.__quickwb.store.elements[0].locked === true);
  assert.deepEqual(await selection(page), [], 'locking clears the selection');
  // A locked image cannot be selected or moved.
  await page.mouse.click(c.x, c.y);
  assert.deepEqual(await selection(page), []);
  await page.waitForTimeout(600); // not a double-click (that would start a text)
  await drag(page, c.x, c.y, c.x + 100, c.y + 50);
  assert.equal((await els(page))[0].x, img.x, 'locked image did not move');
  // Pen strokes on top of the locked image.
  await useTool(page, 'p', 'pen');
  await drag(page, c.x - 80, c.y, c.x + 80, c.y);
  await waitCount(page, 2);
  assert.equal((await els(page))[1].type, 'path');
  // The eraser removes the stroke but never the image (locked or not).
  await useTool(page, 'e', 'eraser');
  await drag(page, c.x, c.y - 40, c.x, c.y + 40, { steps: 10 });
  await waitCount(page, 1);
  assert.equal((await els(page))[0].type, 'image');
  // Unlock from the context menu: the image is unlocked and selected.
  await page.mouse.click(c.x, c.y, { button: 'right' });
  await page.getByRole('menu').getByRole('menuitem', { name: /^Unlock\b/ }).click();
  await page.waitForFunction(() => !window.__quickwb.store.elements[0].locked);
  assert.equal(await tool(page), 'select');
  assert.deepEqual(await selection(page), [img.id]);
  // Unlocked, the eraser still leaves the image alone.
  await useTool(page, 'e', 'eraser');
  await drag(page, c.x, c.y - 40, c.x, c.y + 40, { steps: 10 });
  assert.equal(await count(page), 1, 'eraser does not remove images');
  // Lock with the keyboard survives a reload.
  await useTool(page, 'v', 'select');
  await page.mouse.click(c.x, c.y);
  assert.deepEqual(await selection(page), [img.id]);
  await key(page, 'ControlOrMeta+Shift+L');
  await page.waitForFunction(() => window.__quickwb.store.elements[0].locked === true);
  await until(async () => (await savedBoard(page))?.document.elements[0]?.locked === true);
  await reload(page);
  assert.equal((await els(page))[0].locked, true, 'lock persisted');
});

test('keyboard only: lock with Mod+Shift+L, then Unlock all from Shift+F10 and from the main menu', async ({ page }) => {
  const r = await drawRect(page, 500, 300, 700, 420);
  await key(page, 'ControlOrMeta+Shift+L');
  await page.waitForFunction(() => window.__quickwb.store.elements[0].locked === true);
  const focusedItem = () => page.evaluate(() => (document.activeElement?.matches('[role^="menuitem"]') ? document.activeElement.textContent : ''));
  const pick = async (label) => {
    for (let i = 0; i < 20; i++) {
      if ((await focusedItem()).includes(label)) break;
      await key(page, 'ArrowDown');
    }
    assert.ok((await focusedItem()).includes(label), `${label} focused`);
    await key(page, 'Enter');
  };
  await key(page, 'Shift+F10');
  await page.getByRole('menu').waitFor();
  await pick('Unlock all');
  await page.waitForFunction(() => !window.__quickwb.store.elements[0].locked);
  assert.deepEqual(await selection(page), [r.id], 'unlocked element is selected');
  assert.equal(await tool(page), 'select');
  // Lock again; the main menu (reached with Tab) offers Unlock all too.
  await key(page, 'ControlOrMeta+Shift+L');
  await page.waitForFunction(() => window.__quickwb.store.elements[0].locked === true);
  await page.locator('.menu-btn').focus();
  await key(page, 'ArrowDown');
  await page.getByRole('menu').waitFor();
  await pick('Unlock all');
  await page.waitForFunction(() => !window.__quickwb.store.elements[0].locked);
  assert.deepEqual(await selection(page), [r.id]);
});

test('arrow keys on the opacity slider change opacity, not the position', async ({ page }) => {
  const r = await drawRect(page, 300, 300, 500, 400);
  const slider = page.locator('.style-panel input[aria-label="Opacity"]');
  await slider.focus();
  await key(page, 'ArrowLeft');
  await key(page, 'ArrowLeft');
  await page.waitForFunction(() => window.__quickwb.store.elements[0].style.opacity < 1);
  const [r2] = await els(page);
  assert.equal(r2.x, r.x, 'not nudged');
  assert.equal(r2.y, r.y, 'not nudged');
  assert.ok(r2.style.opacity >= 0.8 && r2.style.opacity < 1, `opacity lowered by the slider: ${r2.style.opacity}`);
  await key(page, 'Backspace');
  assert.equal(await count(page), 1, 'Backspace on the slider does not delete');
});

test('a thick stroke zoomed to 1e6x still shows ink where hit-testing finds it', async ({ page }) => {
  await useTool(page, 'p', 'pen');
  await drag(page, 400, 400, 800, 400, { steps: 20 });
  await waitCount(page, 1);
  const [p] = await els(page);
  const sw = p.style.strokeWidth;
  // A point inside the stroke, 30% of the half-width off the centre line.
  const target = { x: 600, y: 400 + sw * 0.15 };
  await page.mouse.move(target.x, target.y);
  await key(page, 'Escape');
  for (let i = 0; i < 150 && (await cam(page)).z < 1e6; i++) {
    await page.keyboard.down('Control');
    await page.mouse.wheel(0, -1000);
    await page.keyboard.up('Control');
  }
  const c = await cam(page);
  assert.ok(c.z >= 1e6, `zoomed to ${c.z}`);
  const r = await page.evaluate(async ({ id, sx, sy }) => {
    const E = await import('/src/core/elements.ts');
    const { screenToWorld } = await import('/src/core/camera.ts');
    const s = window.__quickwb.store;
    const el = s.elements.find((e) => e.id === id);
    const w = screenToWorld(s.camera, { x: sx, y: sy });
    return { hit: E.hitTest(el, w, 0) };
  }, { id: p.id, sx: target.x, sy: target.y });
  assert.ok(r.hit, 'hit-testing finds the stroke under the cursor');
  await page.mouse.move(1400, 880);
  await page.waitForTimeout(100);
  const shot = await decodePng(page, await page.screenshot({ clip: { x: target.x - 1, y: target.y - 1, width: 3, height: 3 } }));
  assert.ok(dark(shot.px(1, 1)), `ink drawn at 1e6x: ${shot.px(1, 1)}`);
});

test('two tabs: the second tab does not overwrite the first tab\'s autosave', async ({ page, ctx, errors }) => {
  await drawRect(page, 300, 300, 450, 400);
  await drawRect(page, 500, 300, 650, 400);
  await until(async () => (await savedBoard(page))?.document.elements.length === 2);
  const b = await ctx.newPage();
  watchErrors(b, errors);
  await b.goto(boardUrl());
  await ready(b);
  await b.locator('.qwb-tab-notice').waitFor({ state: 'visible' });
  assert.equal(await count(b), 2, 'second tab loads the saved board');
  // The notice covers no control: the shapes flyout above it works on the first click.
  const [ell] = TOOLS.filter((t) => t[0] === 'ellipse');
  await b.locator(`.toolbar button[aria-label^="${ell[3]}"]`).click();
  await b.locator(`.flyout button[aria-label="${ell[2]}"]`).click();
  assert.equal(await tool(b), 'ellipse', 'flyout item picked through the notice area');
  assert.equal(await b.locator('.qwb-tab-notice').count(), 1, 'notice still shown');
  const covered = await b.evaluate(() =>
    [...document.querySelectorAll('button, input')].filter((el) => {
      const r = el.getBoundingClientRect();
      if (!r.width || el.closest('.qwb-tab-notice')) return false;
      return document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)?.closest('.qwb-tab-notice') != null;
    }).map((el) => el.getAttribute('aria-label')),
  );
  assert.deepEqual(covered, [], 'no control under the notice');
  await drawRect(b, 300, 500, 450, 600, 'o', 'ellipse');
  await b.waitForTimeout(800);
  const saved = await savedBoard(b);
  assert.deepEqual(saved.document.elements.map((e) => e.type), ['rect', 'rect'], 'first tab still owns the save');
  // The first tab keeps saving.
  await drawRect(page, 700, 300, 850, 400);
  await until(async () => (await savedBoard(b))?.document.elements.length === 3);
  // Closing the first tab hands autosave to the second one.
  await page.close();
  await until(async () => {
    const rec = await savedBoard(b);
    return rec?.document.elements.map((e) => e.type).join() === 'rect,rect,ellipse';
  }, 8000);
  // Reload right after an edit keeps the edit.
  await drawRect(b, 500, 500, 650, 600);
  await reload(b);
  assert.equal(await count(b), 4, 'edit made just before reload survives');
});

test('two tabs: the other-tab notice is dismissed from the keyboard', async ({ page, ctx, errors }) => {
  const b = await ctx.newPage();
  watchErrors(b, errors);
  await b.goto(boardUrl());
  await ready(b);
  const notice = b.locator('.qwb-tab-notice');
  await notice.waitFor({ state: 'visible' });
  let reached = false;
  for (let i = 0; i < 60 && !reached; i++) {
    await key(b, 'Tab');
    reached = await b.evaluate(() => document.activeElement?.getAttribute('aria-label') === 'Dismiss');
  }
  assert.ok(reached, 'Tab reaches the Dismiss button');
  await key(b, 'Enter');
  await notice.waitFor({ state: 'detached' });
});

test('phone: the round style button shows the colour the panel edits (note fill, not ink)', async ({ page }) => {
  const dotColor = () => page.evaluate(() => getComputedStyle(document.querySelector('.style-toggle-dot')).backgroundColor);
  await useTool(page, 'n', 'note');
  const toggle = page.locator('.style-toggle-btn');
  await toggle.tap();
  await page.locator('.style-panel .swatches[aria-label="Fill colour"] button[aria-label="Light blue"]').tap();
  await toggle.tap();
  assert.equal(await dotColor(), 'rgb(165, 216, 255)', 'note tool: the dot shows the note fill');
  await useTool(page, 'p', 'pen');
  assert.notEqual(await dotColor(), 'rgb(165, 216, 255)', 'pen: the dot shows the stroke again');
}, { mobile: true });

test('the keep-tool-active button does not use the element-lock padlock', async ({ page }) => {
  await drawRect(page, 500, 300, 700, 420);
  const svg = (sel) => page.evaluate((s) => new XMLSerializer().serializeToString(document.querySelector(s).querySelector('svg')), sel);
  const toolPin = await svg('.toolbar .lock-btn');
  const elementLock = await svg('.style-panel button[aria-label^="Lock"]');
  assert.notEqual(toolPin, elementLock, 'different glyphs');
  await page.locator('.toolbar .lock-btn').click();
  assert.equal(await svg('.toolbar .lock-btn'), toolPin, 'same glyph when on');
  assert.equal(await page.evaluate(() => window.__quickwb.store.toolLocked), true);
});

test('phone 320x568: every export-bar control is inside the viewport', async ({ page }) => {
  const vw = 320;
  const vh = 568;
  await useTool(page, 'r', 'rect');
  await drag(page, 80, 180, 220, 300);
  await waitCount(page, 1);
  await startExport(page, { tap: true });
  await page.waitForFunction(() => window.__quickwb.store.mode === 'export');
  await page.locator('.export-bar').waitFor({ state: 'visible' });
  const boxes = await page.evaluate(() =>
    [...document.querySelectorAll('.export-bar button, .export-bar [role="switch"], .export-bar [role="radio"], .export-bar .eb-size')]
      .filter((el) => el.getClientRects().length > 0)
      .map((el) => {
        const r = el.getBoundingClientRect();
        return { label: el.getAttribute('aria-label') ?? el.textContent, x: r.left, y: r.top, r: r.right, b: r.bottom };
      }),
  );
  assert.ok(boxes.length >= 8, `export controls found: ${boxes.length}`);
  for (const bx of boxes) {
    assert.ok(bx.x >= 0 && bx.y >= 0 && bx.r <= vw + 0.5 && bx.b <= vh + 0.5, `${bx.label} inside the viewport: ${JSON.stringify(bx)}`);
  }
  await page.locator('.eb-cancel').tap();
  await page.waitForFunction(() => window.__quickwb.store.mode === 'board');
}, { mobile: true, viewport: { width: 320, height: 568 } });

test('empty-board hint appears and disappears', async ({ page }) => {
  const hint = page.locator('.empty-hint');
  await hint.waitFor({ state: 'visible' });
  // WCAG AA contrast for 14 px text against the board background, in both themes.
  const contrast = () => page.evaluate(() => {
    const rgb = (s) => s.match(/[\d.]+/g).slice(0, 3).map(Number);
    const lum = (c) => {
      const [r, g, b] = c.map((v) => (v /= 255) <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
      return 0.2126 * r + 0.7152 * g + 0.0722 * b;
    };
    const fg = lum(rgb(getComputedStyle(document.querySelector('.empty-hint')).color));
    const bg = lum(rgb(getComputedStyle(document.body).backgroundColor));
    return (Math.max(fg, bg) + 0.05) / (Math.min(fg, bg) + 0.05);
  });
  assert.ok((await contrast()) >= 4.5, `light contrast ${await contrast()}`);
  await menu(page, 'Dark theme');
  await page.waitForTimeout(250);
  assert.ok((await contrast()) >= 4.5, `dark contrast ${await contrast()}`);
  await menu(page, 'Light theme');
  await drawRect(page, 500, 300, 700, 400);
  await hint.waitFor({ state: 'hidden' });
  await key(page, 'ControlOrMeta+z');
  await waitCount(page, 0);
  await hint.waitFor({ state: 'visible' });
  await startExport(page);
  await hint.waitFor({ state: 'hidden' });
  await key(page, 'Escape');
  await hint.waitFor({ state: 'visible' });
});

test('space-drag pans after clicking a toolbar or zoom button with the mouse', async ({ page }) => {
  for (const sel of ['.toolbar button[aria-label^="Pens"]', '.toolbar button[aria-label="Select"]', '.zoom-cluster button[aria-label="Zoom in"]']) {
    await page.locator(sel).click();
    const c = await cam(page);
    const n = await count(page);
    await page.mouse.move(600, 500);
    await page.keyboard.down('Space');
    await drag(page, 600, 500, 700, 550);
    await page.keyboard.up('Space');
    const c2 = await cam(page);
    approx((c.x - c2.x) * c.z, 100, 1, `${sel}: space pan x`);
    approx((c.y - c2.y) * c.z, 50, 1, `${sel}: space pan y`);
    assert.equal(await count(page), n, `${sel}: nothing drawn`);
  }
  // Space on a button focused from the keyboard still presses it.
  await useTool(page, 'v', 'select');
  await page.locator('.toolbar button[aria-label^="Pens"]').focus();
  await key(page, 'Space');
  await page.waitForFunction(() => window.__quickwb.store.tool === 'pen');
});

test('space-drag pans and arrows nudge after clicking a style swatch or a menu item', async ({ page }) => {
  const spacePan = async (label) => {
    const c = await cam(page);
    const n = await count(page);
    await page.mouse.move(600, 500);
    await page.keyboard.down('Space');
    await drag(page, 600, 500, 700, 550);
    await page.keyboard.up('Space');
    const c2 = await cam(page);
    approx((c.x - c2.x) * c.z, 100, 1, `${label}: space pan x`);
    approx((c.y - c2.y) * c.z, 50, 1, `${label}: space pan y`);
    assert.equal(await count(page), n, `${label}: nothing drawn`);
  };
  // Pen + a swatch click (the panel rebuilds and refocuses the new swatch).
  await useTool(page, 'p', 'pen');
  await page.locator('.style-panel [role="radio"][aria-label="Red"]').first().click();
  await spacePan('swatch');
  // A menu item click returns focus to the Menu button.
  await menu(page, /theme/i);
  await spacePan('menu item');
  // A selected rect: clicking a swatch / width then arrows nudge, without restyling.
  const r = await drawRect(page, 500, 300, 650, 420);
  await page.locator('.style-panel [role="radio"][aria-label="Blue"]').first().click();
  await page.waitForFunction(() => window.__quickwb.store.elements[0].style.stroke === '#1971c2');
  await key(page, 'ArrowRight');
  await key(page, 'ArrowRight');
  await page.locator('.style-panel [role="radio"][aria-label="Bold"]').first().click();
  const sw = (await els(page))[0].style.strokeWidth;
  await key(page, 'ArrowDown');
  const [r2] = await els(page);
  assert.equal(r2.x, r.x + 2, 'arrows nudged after a swatch click');
  assert.equal(r2.y, r.y + 1, 'arrows nudged after a width click');
  assert.equal(r2.style.stroke, '#1971c2', 'stroke unchanged by the arrows');
  assert.equal(r2.style.strokeWidth, sw, 'width unchanged by the arrows');
  await spacePan('selected rect + width click');
  assert.deepEqual(await selection(page), [r.id], 'space-drag kept the selection');
  // Reached with the keyboard, the group still roves with the arrows.
  const bold = page.locator('.style-panel [role="radio"][aria-label="Bold"]').first();
  await bold.click();
  await key(page, 'Shift+Tab');
  await key(page, 'Tab');
  assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('aria-label')), 'Bold');
  await key(page, 'ArrowRight');
  await page.waitForFunction((w) => window.__quickwb.store.elements[0].style.strokeWidth > w, sw);
  assert.equal((await els(page))[0].x, r.x + 2, 'roving does not nudge');
});

test('a short selected line drags from its middle; its ends still move the end points', async ({ page }) => {
  await useTool(page, 'l', 'line');
  await drag(page, 500, 300, 518, 300);
  await waitCount(page, 1);
  const [l] = await els(page);
  assert.equal(await tool(page), 'select');
  await drag(page, 509, 300, 509, 400);
  const [l2] = await els(page);
  assert.deepEqual(l2.points, l.points, 'not bent');
  approx(l2.y - l.y, 100 / (await cam(page)).z, 0.5, 'moved down');
  // Pressing exactly on the end point still moves that end.
  await drag(page, 518, 400, 560, 400);
  const [l3] = await els(page);
  assert.ok(l3.w > l2.w + 30, `end point dragged: ${l3.w}`);
});

test('a magnified half-transparent raster has no seams between its pixels (screen and export)', async ({ page }) => {
  const b64 = await page.evaluate(async () => {
    const c = new OffscreenCanvas(32, 32);
    const g = c.getContext('2d');
    g.fillStyle = '#2050c0';
    g.fillRect(0, 0, 32, 32);
    const bytes = new Uint8Array(await (await c.convertToBlob({ type: 'image/png' })).arrayBuffer());
    let s = '';
    for (const b of bytes) s += String.fromCharCode(b);
    return btoa(s);
  });
  await chooseFiles(page, () => clickToolbar(page, 'Insert image or file'), [{ name: 'flat.png', mimeType: 'image/png', buffer: Buffer.from(b64, 'base64') }]);
  await waitCount(page, 1);
  // Opacity 50 % from the slider with the keyboard.
  await page.locator('.style-panel input[type=range]').focus();
  for (let i = 0; i < 10; i++) await key(page, 'ArrowLeft');
  await page.waitForFunction(() => Math.abs(window.__quickwb.store.elements[0].style.opacity - 0.5) < 1e-9);
  await page.locator('canvas').first().focus();
  await key(page, 'Escape');
  const [img] = await els(page);
  const distinct = async (label) => {
    const c = await toScreen(page, img.x + img.w / 2, img.y + img.h / 2);
    await page.mouse.move(1400, 880);
    await page.waitForTimeout(100);
    const shot = await decodePng(page, await page.screenshot({ clip: { x: Math.round(c.x) - 150, y: Math.round(c.y) - 150, width: 300, height: 300 } }));
    const px = [];
    for (let y = 0; y < 300; y += 1) for (let x = 0; x < 300; x += 1) px.push(shot.px(x, y));
    assertFlat(px, label);
  };
  // A seam (pixel edge painted twice at 50 %) is ~55 levels darker; the board's grid dots behind the image are ~16.
  const assertFlat = (px, label) => {
    const ref = px[Math.floor(px.length / 2)];
    const bad = px.filter((p) => p.slice(0, 3).some((v, i) => Math.abs(v - ref[i]) > 30));
    assert.equal(bad.length, 0, `${label}: ${bad.length} seam pixels, e.g. ${bad.slice(0, 3).map((p) => p.join()).join(' | ')} vs ${ref.join()}`);
  };
  // Zoom in on the image centre to >= 20x (each source pixel is drawn as its own rectangle).
  for (let i = 0; i < 80 && (await cam(page)).z < 20; i++) {
    const c = await toScreen(page, img.x + img.w / 2, img.y + img.h / 2);
    await page.mouse.move(c.x, c.y);
    await page.keyboard.down('Control');
    await page.mouse.wheel(0, -300);
    await page.keyboard.up('Control');
  }
  assert.ok((await cam(page)).z >= 20);
  await distinct('unrotated');
  await page.evaluate(() => {
    const s = window.__quickwb.store;
    s.updateElements([{ ...s.elements[0], rotation: 0.3 }]);
    s.commit();
  });
  await distinct('rotated');
  // The export of that view (crop = the visible part of the image) is flat too.
  await page.evaluate(() => {
    const s = window.__quickwb.store;
    s.updateElements([{ ...s.elements[0], rotation: 0 }]);
    s.commit();
  });
  await startExport(page);
  const png = await exportNow(page);
  const out = await decodePng(page, png.bytes);
  const px = [];
  for (let y = out.height * 0.3; y < out.height * 0.7; y += 1) for (let x = out.width * 0.3; x < out.width * 0.7; x += 1) px.push(out.px(x, y));
  assertFlat(px, 'export');
});

test('dashes on a zoomed-in ellipse move exactly with the pan (no sliding along the curve)', async ({ page }) => {
  const r = await drawRect(page, 300, 200, 700, 500, 'o', 'ellipse');
  await page.locator('.style-panel [role="radio"][aria-label="Dashed"]').click();
  await page.locator('.style-panel [role="radio"][aria-label="Thin"]').click();
  await key(page, 'Escape');
  const z = 8;
  await page.evaluate(({ r, z }) => window.__quickwb.store.setCamera({ x: r.x + r.w * 0.25 - 720 / z, y: r.y - 50, z }), { r, z });
  const clip = { x: 200, y: 150, width: 1000, height: 600 };
  let worst = 0;
  for (let step = 0; step < 5; step++) {
    await page.mouse.move(1400, 880);
    await page.waitForTimeout(80);
    const a = await decodePng(page, await page.screenshot({ clip }));
    const x0 = (await cam(page)).x;
    await page.mouse.move(700, 450);
    await page.mouse.wheel(100, 0);
    await page.waitForFunction((x) => window.__quickwb.store.camera.x !== x, x0);
    await page.mouse.move(1400, 880);
    await page.waitForTimeout(80);
    const b = await decodePng(page, await page.screenshot({ clip }));
    let ink = 0;
    let diff = 0;
    for (let y = 0; y < clip.height; y += 1) {
      for (let x = 0; x + 100 < clip.width; x += 1) {
        const pa = a.px(x + 100, y);
        if (pa[0] < 128) ink++;
        if (Math.abs(pa[0] - b.px(x, y)[0]) > 80) diff++;
      }
    }
    assert.ok(ink > 200, `dashes in view: ${ink}`);
    worst = Math.max(worst, diff);
  }
  assert.ok(worst < 20, `dashes moved with the pan; ${worst} pixels differ`);
});

test('import frames the group clear of the toolbar and the style panel', async ({ page }) => {
  const png = await makePng(page, 900, 700);
  const pdf = await makePdf(page);
  await chooseFiles(page, () => clickToolbar(page, 'Insert image or file'), [
    { name: 'a.png', mimeType: 'image/png', buffer: png },
    { name: 'b.png', mimeType: 'image/png', buffer: png },
    { name: 'doc.pdf', mimeType: 'application/pdf', buffer: pdf },
    { name: 'c.png', mimeType: 'image/png', buffer: png },
  ]);
  await waitCount(page, 4);
  await page.locator('.style-panel').waitFor({ state: 'visible' });
  const box = await selectionScreenBox(page);
  const bar = await page.locator('.toolbar').boundingBox();
  const panel = await page.locator('.style-panel').boundingBox();
  const zoom = await page.locator('.zoom-cluster').boundingBox();
  assert.ok(box.y >= bar.y + bar.height, `below the toolbar: ${box.y} vs ${bar.y + bar.height}`);
  assert.ok(box.x >= panel.x + panel.width, `right of the style panel: ${box.x} vs ${panel.x + panel.width}`);
  assert.ok(box.y + box.h <= zoom.y, `above the zoom bar: ${box.y + box.h} vs ${zoom.y}`);
  assert.ok(box.x + box.w <= DESKTOP.width, 'inside the viewport');
  // Zoom to fit also keeps the content clear of the style panel.
  await key(page, 'Shift+1');
  const fit = await selectionScreenBox(page);
  const panel2 = await page.locator('.style-panel').boundingBox();
  assert.ok(fit.x >= panel2.x + panel2.width, `fit right of the style panel: ${fit.x}`);
  assert.ok(fit.y >= bar.y + bar.height, `fit below the toolbar: ${fit.y}`);
});

// ================================================================ solve tool
//
// The Claude API is mocked at the network boundary (page.route), so the app's
// real path runs: capture -> the official SDK in the browser -> a streamed
// reply -> layout -> elements on the board.

const CLAUDE_API = 'https://api.anthropic.com/';
const SOLVE_KEY = 'sk-ant-api03-quickwb-e2e-0123456789abcdefghijklmnopqrstuvwxyz-AA';
const SOLVE_NEEDS_ACCOUNT = 'Solve needs an account: sign in to use it.';
/** The Solve bar and its chip (the handwriting-to-LaTeX bar uses the same classes). */
const SOLVE_BAR = '.solve-bar:not(.handwriting-bar)';
const SOLVE_CHIP = `${SOLVE_BAR} .solve-chip`;

const curve = (kind, expr, over = {}) => ({ kind, expr, expr2: '', tMin: 0, tMax: 0, label: '', color: 'blue', dashed: false, ...over });
const item = (kind, x1, y1, x2, y2, over = {}) => ({ kind, x1, y1, x2, y2, text: '', color: 'ink', dashed: false, filled: false, ...over });

/** A plain worked answer in two numbered steps, then the answer in its box (LINEAR_TYPES / LINEAR_TEXTS). */
const LINEAR_ANSWER = {
  problem: 'Solve 2x + 3 = 11 for x',
  steps: [
    { title: 'Subtract 3', text: 'Take 3 from both sides.', math: '2x = 8' },
    { title: 'Divide by 2', text: '', math: 'x = 4' },
  ],
  answer: 'x = 4',
  graphs: [],
  diagrams: [],
};
/** What LINEAR_ANSWER becomes on the board, in order: the problem, each step (number, title, text, maths), the answer box and its text. */
const LINEAR_TYPES = ['text', 'text', 'text', 'text', 'text', 'text', 'text', 'text', 'rect', 'text'];
const LINEAR_TEXTS = ['Solve 2x + 3 = 11 for x', '1.', 'Subtract 3', 'Take 3 from both sides.', '$$2x = 8$$', '2.', 'Divide by 2', '$$x = 4$$', '', 'Answer: x = 4'];
const LINEAR_N = LINEAR_TYPES.length;

/** Every curve kind, marked points and every diagram item kind. */
const GRAPH_ANSWER = {
  problem: 'Graph y = x² − 4 and the circle x² + y² = 9',
  answer: '',
  steps: [{ title: '', text: 'The parabola meets the x axis at x = ±2.\nThe circle has radius 3.', math: '' }],
  graphs: [
    {
      title: 'Parabola and circle',
      xMin: -7,
      xMax: 7,
      yMin: -5,
      yMax: 5,
      xLabel: 'x',
      yLabel: 'y',
      curves: [
        curve('function', 'x^2 - 4', { label: 'y = x² − 4' }),
        curve('implicit', 'x^2 + y^2 = 9', { label: 'x² + y² = 9', color: 'red' }),
        curve('parametric', '2cos(t)', { expr2: 'sin(t)', tMax: 6.2832, color: 'green' }),
        curve('polar', '1 + cos(t)', { tMax: 6.2832, color: 'purple' }),
        curve('function_of_y', '5', { color: 'gray', dashed: true }),
        curve('function', 'tan(x)', { color: 'orange' }),
      ],
      points: [
        { x: -2, y: 0, label: '(−2, 0)', color: 'red' },
        { x: 2, y: 0, label: '(2, 0)', color: 'red' },
        { x: 0, y: -4, label: 'vertex (0, −4)', color: 'blue' },
      ],
    },
  ],
  diagrams: [
    {
      title: 'Block on a table',
      width: 100,
      height: 70,
      items: [
        item('line', 5, 46, 95, 46),
        item('rect', 35, 26, 65, 46, { text: 'm', color: 'blue', filled: true }),
        item('arrow', 50, 46, 50, 66, { text: 'mg', color: 'red' }),
        item('arrow', 50, 26, 50, 6, { text: 'N', color: 'green' }),
        item('double_arrow', 35, 54, 65, 54, { text: '2 m', color: 'gray', dashed: true }),
        item('ellipse', 78, 8, 94, 24),
        item('diamond', 6, 8, 22, 24, { color: 'purple' }),
        item('dot', 50, 36, 50, 36, { text: 'centre' }),
        item('text', 86, 34, 86, 34, { text: 'μ = 0.2' }),
      ],
    },
  ],
};

/**
 * The body of a streamed Messages API reply (server-sent events): a thinking
 * block, then `text` as one text block split over a few deltas.
 */
function sseMessage(text, stopReason = 'end_turn') {
  const events = [];
  const send = (data) => events.push(`event: ${data.type}\ndata: ${JSON.stringify(data)}\n\n`);
  send({
    type: 'message_start',
    message: {
      id: 'msg_test',
      type: 'message',
      role: 'assistant',
      model: 'claude-opus-5-5',
      content: [],
      stop_reason: null,
      stop_sequence: null,
      usage: { input_tokens: 10, output_tokens: 1 },
    },
  });
  send({ type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '', signature: '' } });
  send({ type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'Reading the board.' } });
  send({ type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'c2lnbmF0dXJl' } });
  send({ type: 'content_block_stop', index: 0 });
  send({ type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } });
  const size = Math.max(1, Math.ceil(text.length / 4));
  for (let i = 0; i < text.length; i += size) {
    send({ type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: text.slice(i, i + size) } });
  }
  send({ type: 'content_block_stop', index: 1 });
  send({ type: 'message_delta', delta: { stop_reason: stopReason, stop_sequence: null }, usage: { output_tokens: 50 } });
  send({ type: 'message_stop' });
  return events.join('');
}

/**
 * Stand in for the Claude API. `api.reply` decides what the next
 * POST /v1/messages gets:
 *   { result }                           the answer, streamed
 *   { text }                             this text streamed as the answer (for broken JSON)
 *   { ..., stopReason }                  with that stop_reason instead of 'end_turn'
 *   { status, type, message, headers }   an API error response
 *   a function                           called with the request body, returns one of the above
 * `api.requests` records what the app sent, `api.failed` the requests the page
 * gave up on (a cancelled solve), and `api.hold()` makes replies wait until
 * the function it returns is called.
 */
async function mockClaude(page, reply = { result: LINEAR_ANSWER }) {
  const api = { reply, requests: [], failed: [] };
  let gate = null;
  api.hold = () => {
    let open;
    gate = new Promise((resolve) => (open = resolve));
    return () => {
      gate = null;
      open();
    };
  };
  page.on('requestfailed', (r) => {
    if (r.url().startsWith(CLAUDE_API) && r.method() === 'POST') api.failed.push(r.failure()?.errorText ?? '');
  });
  await page.route(`${CLAUDE_API}**`, async (route) => {
    const request = route.request();
    const cors = {
      'access-control-allow-origin': '*',
      'access-control-allow-methods': 'POST, OPTIONS',
      'access-control-allow-headers': request.headers()['access-control-request-headers'] ?? '*',
      'access-control-expose-headers': 'request-id, retry-after, retry-after-ms, x-should-retry',
      'access-control-max-age': '600',
    };
    if (request.method() === 'OPTIONS') {
      await route.fulfill({ status: 204, headers: cors });
      return;
    }
    const body = request.postDataJSON();
    api.requests.push({ url: request.url(), method: request.method(), headers: request.headers(), body });
    if (gate) await gate;
    const r = typeof api.reply === 'function' ? api.reply(body) : api.reply;
    const response = r.status
      ? {
          status: r.status,
          headers: { ...cors, 'content-type': 'application/json', 'request-id': 'req_e2e', ...r.headers },
          body: JSON.stringify({ type: 'error', error: { type: r.type, message: r.message }, request_id: 'req_e2e' }),
        }
      : {
          status: 200,
          headers: { ...cors, 'content-type': 'text/event-stream', 'cache-control': 'no-cache', 'request-id': 'req_e2e' },
          body: sseMessage(r.text ?? JSON.stringify(r.result), r.stopReason),
        };
    // A cancelled solve has aborted its request: nobody is left to answer.
    await route.fulfill(response).catch(() => {});
  });
  return api;
}

/** The API key a request carried, whichever of the API's two auth headers the SDK used. */
const sentKey = (req) => req.headers['x-api-key'] ?? (req.headers.authorization ?? '').replace(/^Bearer /, '');

/**
 * Stand in for an account: Solve is only available once the account's settings were attached, and
 * the key then lives in memory (and with the writer) only. Writes are recorded in window.__solveWrites.
 * Needed again after every reload of the page.
 */
const giveKey = (page, apiKey = SOLVE_KEY, extra = {}) =>
  page.evaluate(
    async ([key, extra]) => {
      const m = await import('/src/solve/settings.ts');
      window.__solveWrites = [];
      m.useAccountSettings({ apiKey: key, model: 'claude-opus-5-5', ...extra }, (s) => window.__solveWrites.push(s));
    },
    [apiKey, extra],
  );

const solveState = (page) => page.evaluate(() => window.__quickwb.store.solve);
const waitSolveIdle = (page) => page.waitForFunction(() => window.__quickwb.store.solve === null);
const waitSolveWorking = (page) => page.waitForFunction(() => window.__quickwb.store.solve?.phase === 'working');
const toast = (page, text) => page.locator('.toast', { hasText: text }).first().waitFor();
const quickSettings = (page) => page.getByRole('dialog', { name: 'Quick settings' });
const solveQuestion = (page) => page.locator(`${SOLVE_CHIP} textarea.solve-question`);

/** Type a text element with the text tool; returns it. */
async function typeText(page, x, y, text) {
  const n = await count(page);
  await useTool(page, 't', 'text');
  await page.mouse.click(x, y);
  await waitEditing(page);
  await page.keyboard.type(text);
  await key(page, 'Escape');
  await waitNotEditing(page);
  await waitCount(page, n + 1);
  await key(page, 'Escape');
  return (await els(page)).at(-1);
}

/** World bounds of the given elements (strokes included), by the app's own module. */
async function boundsOf(page, ids) {
  return page.evaluate(async (ids) => {
    const { contentBounds } = await import('/src/core/elements.ts');
    const wanted = new Set(ids);
    return contentBounds(window.__quickwb.store.elements.filter((e) => wanted.has(e.id)));
  }, ids);
}

const rectsTouch = (a, b) => a.x <= b.x + b.w && b.x <= a.x + a.w && a.y <= b.y + b.h && b.y <= a.y + a.h;

/**
 * Pick the solve tool and drag a highlight around the given elements (`pad` screen px of air). With the
 * question field empty the area is only held as the selection: `send` (default) then presses Enter in the
 * field to ask about it. Returns the highlight in world units.
 */
async function solveOver(page, ids, pad = 14, { send = true } = {}) {
  const b = await boundsOf(page, ids);
  const c = await cam(page);
  const a = await toScreen(page, b.x, b.y);
  const z = await toScreen(page, b.x + b.w, b.y + b.h);
  // A field that still has the focus would take the S.
  await page.evaluate(() => document.activeElement instanceof HTMLElement && document.activeElement.blur());
  await useTool(page, 's', 'solve');
  await drag(page, a.x - pad, a.y - pad, z.x + pad, z.y + pad);
  if (send) await sendSelection(page);
  return { x: b.x - pad / c.z, y: b.y - pad / c.z, w: b.w + (2 * pad) / c.z, h: b.h + (2 * pad) / c.z };
}

/** The dragged area is held as the selection ('ready'), the field has the focus; Enter asks. */
async function sendSelection(page) {
  await page.waitForFunction(() => window.__quickwb.store.solve?.phase === 'ready');
  await solveQuestion(page).press('Enter');
}

/** The screen px sizes the layout draws a graph with. */
const graphSizes = (page) =>
  page.evaluate(async () => {
    const m = await import('/src/solve/layout.ts');
    return { GRAPH_W_PX: m.GRAPH_W_PX, GRAPH_H_PX: m.GRAPH_H_PX };
  });

/** Width and height from a PNG's IHDR chunk. */
const pngSize = (bytes) => ({ width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) });

/** The picture a recorded request carried, as bytes. */
function sentImage(req) {
  const block = req.body.messages[0].content[0];
  assert.equal(block.type, 'image');
  assert.deepEqual({ type: block.source.type, media_type: block.source.media_type }, { type: 'base64', media_type: 'image/png' });
  const bytes = Buffer.from(block.source.data, 'base64');
  assert.ok(isPng(bytes), 'the picture is a PNG');
  return bytes;
}

/**
 * The browser itself logs every failed HTTP response as a console error.
 * Take exactly the expected ones out of `errors`, so that anything else that
 * was logged still fails the test.
 */
function expectHttpErrors(errors, statuses) {
  for (const status of statuses) {
    const i = errors.findIndex((e) => e.includes('Failed to load resource') && e.includes(`status of ${status}`));
    assert.ok(i >= 0, `the browser reported the ${status} response; logged: ${JSON.stringify(errors)}`);
    errors.splice(i, 1);
  }
}

test('solve needs an account: signed out the button is disabled, S and the menu say so, and the tool stays', async ({ page }) => {
  const api = await mockClaude(page);
  const button = page.locator('.toolbar button[aria-label="Solve"]');
  assert.equal(await button.getAttribute('aria-disabled'), 'true', 'the toolbar button is disabled');
  // Playwright does not click what is aria-disabled: force it, as a finger would.
  await button.click({ force: true });
  await toast(page, SOLVE_NEEDS_ACCOUNT);
  assert.equal(await page.locator('.toast.error', { hasText: SOLVE_NEEDS_ACCOUNT }).count(), 1, 'an error toast');
  assert.equal(await tool(page), 'select');
  await page.evaluate(() => document.querySelectorAll('.toast').forEach((t) => t.remove()));
  await key(page, 's');
  await toast(page, SOLVE_NEEDS_ACCOUNT);
  assert.equal(await tool(page), 'select');
  assert.equal(await page.locator(SOLVE_BAR).isVisible(), false, 'no solve chip');
  await page.evaluate(() => document.querySelectorAll('.toast').forEach((t) => t.remove()));
  await menu(page, 'Solve settings');
  await toast(page, SOLVE_NEEDS_ACCOUNT);
  assert.ok((await page.evaluate(() => location.hash)).startsWith('#board'), 'the menu stays on the board');
  assert.equal(await page.evaluate(() => localStorage.getItem('quickwb.solve')), null, 'nothing is kept in this browser');

  // With an account's settings the same button is live.
  await giveKey(page);
  await page.waitForFunction(() => !document.querySelector('.toolbar button[aria-label="Solve"]').hasAttribute('aria-disabled'));
  await key(page, 's');
  await page.waitForFunction(() => window.__quickwb.store.tool === 'solve');
  assert.equal(api.requests.length, 0);
});

test('solve tool: the toolbar button and S activate it, the question chip shows, Escape returns to select', async ({ page }) => {
  const api = await mockClaude(page);
  await giveKey(page);
  const bar = page.locator(SOLVE_BAR);
  const chip = page.locator(SOLVE_CHIP);
  assert.equal(await bar.isVisible(), false, 'no chip with the select tool');

  await clickToolbar(page, 'Solve');
  assert.equal(await tool(page), 'solve');
  assert.equal(await page.locator('.toolbar button[aria-label="Solve"]').getAttribute('aria-pressed'), 'true');
  assert.equal(await page.locator('.toolbar [aria-pressed="true"]:not(.lock-btn)').count(), 1, 'one active button');
  await chip.waitFor({ state: 'visible' });
  // No hint text: the field, the selection button, the quick settings and Send.
  assert.equal(await chip.locator('.solve-text').isVisible(), false, 'the progress text is for working only');
  const field = solveQuestion(page);
  assert.equal(await field.getAttribute('placeholder'), 'Ask a question');
  assert.equal(await chip.locator('button.solve-selection').textContent(), 'Add selection');
  assert.ok(await chip.getByRole('button', { name: 'Quick settings' }).isVisible());
  assert.ok(await chip.getByRole('button', { name: 'Send' }).isVisible());
  assert.equal(await chip.getByRole('button', { name: 'Ask', exact: true }).count(), 0, 'no Ask button any more');
  assert.equal(await chip.getByRole('button', { name: 'Cancel' }).isVisible(), false, 'nothing to cancel');
  // Below the toolbar, inside the window.
  const cb = await chip.boundingBox();
  const tb = await page.locator('.toolbar').boundingBox();
  assert.ok(cb.y >= tb.y + tb.height, `chip below the toolbar: ${cb.y} vs ${tb.y + tb.height}`);
  assert.ok(cb.x >= 0 && cb.x + cb.width <= DESKTOP.width, 'chip inside the window');

  await key(page, 'Escape');
  await page.waitForFunction(() => window.__quickwb.store.tool === 'select');
  await bar.waitFor({ state: 'hidden' });

  await useTool(page, 's', 'solve');
  await chip.waitFor({ state: 'visible' });
  // Enter and Send with nothing typed and nothing selected say what is missing.
  await field.click();
  await field.press('Enter');
  await toast(page, 'Type a question, or drag over the board to add a selection.');
  await page.evaluate(() => document.querySelectorAll('.toast').forEach((t) => t.remove()));
  await chip.getByRole('button', { name: 'Send' }).click();
  await toast(page, 'Type a question, or drag over the board to add a selection.');
  // Shift+Enter is a new line, not a question.
  await field.click();
  await field.type('first');
  await field.press('Shift+Enter');
  await field.type('second');
  assert.equal(await field.inputValue(), 'first\nsecond');
  assert.equal(api.requests.length, 0, 'nothing asked yet');
  await field.fill('');
  await field.blur();
  // The chip's button opens the quick settings: only the three switches; Escape there closes the dialog, not the tool.
  await chip.getByRole('button', { name: 'Quick settings' }).click();
  const dlg = quickSettings(page);
  await dlg.waitFor();
  for (const name of ['Show work', 'Include graphs and diagrams', 'Show thinking']) assert.ok(await dlg.getByLabel(name).isChecked(), `${name} is on`);
  assert.equal(await dlg.getByLabel('Claude API key').count(), 0, 'the key is on the account page');
  assert.equal(await dlg.getByLabel('Effort').count(), 0);
  await dlg.getByRole('button', { name: 'Solve settings of your account' }).waitFor();
  // (The dialog does not take the focus by itself, so Escape needs it moved in first.)
  await dlg.focus();
  await key(page, 'Escape');
  await dlg.waitFor({ state: 'detached' });
  assert.equal(await tool(page), 'solve');
  // A tap is not a selection.
  await page.mouse.click(700, 500);
  await toast(page, 'Drag over the board to select an area.');
  assert.equal(await solveState(page), null);
  assert.equal(await tool(page), 'solve');
  // The shortcut is in the help dialog.
  await key(page, '?');
  const help = page.getByRole('dialog');
  await help.waitFor();
  assert.match(await help.textContent(), /Solve/);
  await key(page, 'Escape');
  await help.waitFor({ state: 'detached' });
  await key(page, 'Escape');
  await page.waitForFunction(() => window.__quickwb.store.tool === 'select');
  assert.equal(api.requests.length, 0);
});

test('solve selection: dragging over the board with an empty question keeps the area for Enter; Escape and the x drop it', async ({ page }) => {
  const api = await mockClaude(page);
  await giveKey(page);
  const q = await typeText(page, 520, 320, '2x + 3 = 11');
  const region = await solveOver(page, [q.id], 14, { send: false });
  // Held, not sent: the tool stays, the field has the focus.
  await page.waitForFunction(() => window.__quickwb.store.solve?.phase === 'ready');
  const s = await solveState(page);
  approx(s.rect.x, region.x, 1, 'selection x');
  approx(s.rect.w, region.w, 2, 'selection w');
  assert.equal(await tool(page), 'solve');
  await page.waitForFunction(() => document.activeElement?.classList.contains('solve-question'));
  const chip = page.locator(SOLVE_CHIP);
  assert.equal(await chip.locator('button.solve-selection').textContent(), 'Selection', 'the held selection is shown');
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(api.requests.length, 0, 'nothing is sent by the drag');
  // Escape drops the selection (the field is empty), the x does the same.
  await key(page, 'Escape');
  await waitSolveIdle(page);
  assert.equal(await tool(page), 'solve', 'the tool stays');
  assert.equal(await chip.locator('button.solve-selection').textContent(), 'Add selection');
  await solveOver(page, [q.id], 14, { send: false });
  await page.waitForFunction(() => window.__quickwb.store.solve?.phase === 'ready');
  await chip.locator('button.solve-selection').click();
  await waitSolveIdle(page);
  assert.equal(await chip.locator('button.solve-selection').textContent(), 'Add selection');

  // Enter asks about the selection, a question typed with it goes along.
  await solveOver(page, [q.id], 14, { send: false });
  await page.waitForFunction(() => window.__quickwb.store.solve?.phase === 'ready');
  await solveQuestion(page).fill('what is x?');
  await solveQuestion(page).press('Enter');
  await toast(page, 'Solved.');
  await waitSolveIdle(page);
  assert.equal(api.requests.length, 1);
  const { content } = api.requests[0].body.messages[0];
  assert.equal(content[0].type, 'image', 'the selection is pictured');
  assert.ok(content.at(-1).text.includes('what is x?'), 'the question goes along');
  assert.equal(await tool(page), 'select');

  // Typed first, then dragged: released, it is asked at once.
  await useTool(page, 's', 'solve');
  await solveQuestion(page).fill('and now?');
  const b = await boundsOf(page, [q.id]);
  const from = await toScreen(page, b.x, b.y);
  const to = await toScreen(page, b.x + b.w, b.y + b.h);
  await drag(page, from.x - 14, from.y - 14, to.x + 14, to.y + 14);
  await until(() => api.requests.length === 2);
  assert.ok(api.requests[1].body.messages[0].content.at(-1).text.includes('and now?'));
  await toast(page, 'Solved.');
  await waitSolveIdle(page);
  assert.equal(await tool(page), 'select', 'handed back as before');
});

test('solve without a key: the toast points to the account settings, no dialog, the highlight is cleared and nothing is sent', async ({ page }) => {
  const api = await mockClaude(page);
  await giveKey(page, '');
  const q = await typeText(page, 520, 320, '2x + 3 = 11');
  const noKey = 'Add your Claude API key in the Solve settings of your account.';

  // A selection sent with Enter.
  const region = await solveOver(page, [q.id], 14, { send: false });
  await page.waitForFunction(() => window.__quickwb.store.solve?.phase === 'ready');
  const s = await solveState(page);
  approx(s.rect.x, region.x, 1, 'highlight x');
  await sendSelection(page);
  await page.locator('.toast.error', { hasText: noKey }).waitFor();
  await waitSolveIdle(page);
  assert.equal(await page.getByRole('dialog').count(), 0, 'no dialog asks for the key');

  // A typed question with the dragged area (sent on release).
  await page.evaluate(() => document.querySelectorAll('.toast').forEach((t) => t.remove()));
  await useTool(page, 's', 'solve');
  await solveQuestion(page).fill('what is x?');
  const b = await boundsOf(page, [q.id]);
  const from = await toScreen(page, b.x, b.y);
  const to = await toScreen(page, b.x + b.w, b.y + b.h);
  await drag(page, from.x - 14, from.y - 14, to.x + 14, to.y + 14);
  await page.locator('.toast.error', { hasText: noKey }).waitFor();
  await waitSolveIdle(page);

  // A question about the view.
  await page.evaluate(() => document.querySelectorAll('.toast').forEach((t) => t.remove()));
  await useTool(page, 's', 'solve');
  await solveQuestion(page).fill('what is on the board?');
  await solveQuestion(page).press('Enter');
  await page.locator('.toast.error', { hasText: noKey }).waitFor();
  await waitSolveIdle(page);
  assert.equal(await page.getByRole('dialog').count(), 0, 'still no dialog');

  assert.equal(api.requests.length, 0, 'nothing was sent');
  assert.deepEqual(await els(page), [q], 'the board is untouched');
  assert.equal(await page.evaluate(() => window.__quickwb.store.canRedo), false);
});

test('solve happy path: one request, the answer lands beside the question as one undo step, the key stays out of the board and the browser', async ({ page }) => {
  const api = await mockClaude(page);
  await giveKey(page);
  const q = await typeText(page, 520, 320, '2x + 3 = 11');
  await useTool(page, 'p', 'pen');
  await stroke(page, wave(520, 380, 180, 8));
  await waitCount(page, 2);
  await key(page, 'Escape');
  const question = await els(page);
  const ids = question.map((e) => e.id);

  const region = await solveOver(page, ids);
  await toast(page, 'Solved.');
  await waitSolveIdle(page);

  // ---- what was sent
  assert.equal(api.requests.length, 1, 'exactly one request');
  const [req] = api.requests;
  const url = new URL(req.url);
  assert.equal(req.method, 'POST');
  assert.equal(url.origin + url.pathname, 'https://api.anthropic.com/v1/messages');
  assert.equal(sentKey(req), SOLVE_KEY, 'the account key authenticates the request');
  assert.ok(req.headers['anthropic-version'], 'anthropic-version header');
  assert.ok(req.headers['anthropic-beta'].includes('server-side-fallback-2026-07-01'), `beta header: ${req.headers['anthropic-beta']}`);
  assert.equal(req.headers['anthropic-dangerous-direct-browser-access'], 'true');
  const body = req.body;
  assert.equal(body.model, 'claude-opus-5-5');
  assert.equal(body.stream, true);
  assert.equal(body.fallbacks, 'default');
  assert.ok(body.max_tokens >= 4096, `max_tokens ${body.max_tokens}`);
  assert.ok(typeof body.system === 'string' && body.system.includes('QuickWB') && body.system.length > 500, 'system prompt');
  assert.equal(body.output_config.effort, 'high');
  assert.ok(!('format' in body.output_config), 'no structured-output format: the schema is in the prompt');
  const schema = promptSchema(body);
  assert.equal(schema.type, 'object');
  assert.equal(schema.additionalProperties, false);
  assert.deepEqual(schema.required, ['problem', 'steps', 'answer', 'annotations', 'edits', 'drawings', 'graphs', 'diagrams']);
  assert.deepEqual(Object.keys(schema.properties), schema.required);
  assert.deepEqual(body.thinking, { type: 'adaptive', display: 'summarized' }, 'adaptive thinking, summarized for the side panel');
  for (const absent of ['temperature', 'top_p', 'top_k', 'tools', 'tool_choice']) {
    assert.ok(!(absent in body), `no ${absent} in the request`);
  }
  assert.equal(body.messages.length, 1);
  assert.equal(body.messages[0].role, 'user');
  assert.equal(body.messages[0].content.length, 2);
  const textBlock = body.messages[0].content[1];
  assert.equal(textBlock.type, 'text');
  assert.ok(textBlock.text.includes('2x + 3 = 11'), `typed text is repeated: ${textBlock.text}`);
  // The picture: the highlighted area (plus a small margin), light background, the ink in it.
  const png = sentImage(req);
  const size = pngSize(png);
  assert.ok(size.width >= 200 && size.width <= 1568 && size.height >= 64 && size.height <= 1568, `picture size ${size.width} x ${size.height}`);
  approx(size.width / size.height, (region.w * 1.08) / (region.h + region.w * 0.08), 0.1, 'picture aspect ratio');
  const pic = await decodePng(page, png);
  assert.ok(nearColor(pic.px(2, 2), [255, 255, 255], 8), `light background: ${pic.px(2, 2)}`);
  let ink = 0;
  for (let y = 4; y < pic.height; y += 4) for (let x = 4; x < pic.width; x += 4) if (dark(pic.px(x, y))) ink++;
  assert.ok(ink > 20, `the question is in the picture (${ink} dark samples)`);

  // ---- what came back
  const after = await els(page);
  const answer = after.slice(question.length);
  assert.deepEqual(after.slice(0, question.length), question, 'the question is untouched');
  assert.deepEqual(answer.map((e) => e.type), LINEAR_TYPES);
  assert.deepEqual(answer.map((e) => e.text ?? ''), LINEAR_TEXTS);
  // The answer and its box are one group.
  const [box, final] = answer.slice(-2);
  assert.ok(box.group && box.group === final.group, 'the answer box and its text are grouped');
  assert.ok(answer.every(finiteEl), 'finite geometry');
  assert.deepEqual((await selection(page)).sort(), answer.map((e) => e.id).sort(), 'the answer is selected');
  assert.equal(await tool(page), 'select');
  assert.equal(await solveState(page), null, 'highlight gone');
  // The highlight's chip is gone; all that stays is the way to read this solve's thinking.
  await page.locator(SOLVE_CHIP).getByRole('button', { name: 'Show thinking' }).waitFor();
  assert.equal(await page.locator(`${SOLVE_CHIP} .solve-text`).isVisible(), false, 'no progress text');
  assert.equal(await page.locator(SOLVE_CHIP).getByRole('button', { name: 'Cancel' }).isVisible(), false);
  const block = await boundsOf(page, answer.map((e) => e.id));
  const asked = await boundsOf(page, ids);
  assert.ok(!rectsTouch(block, asked), 'the answer does not cover the question');
  // Under the writing and in line with it, not with the looser rectangle that was dragged around it.
  assert.ok(region.x < asked.x - 5, 'the drag was looser than the writing');
  approx(block.x, asked.x, 2, 'left edges aligned');
  const gap = block.y - (asked.y + asked.h);
  assert.ok(gap > 10 && gap < 60, `just below the writing: ${gap}`);
  const onScreen = await selectionScreenBox(page);
  assert.ok(onScreen.y >= 0 && onScreen.y + onScreen.h <= DESKTOP.height && onScreen.x >= 0, 'the answer is in view');

  // ---- one undo step
  assert.equal(await page.evaluate(() => window.__quickwb.store.hasUncommitted), false);
  await key(page, 'ControlOrMeta+z');
  await waitCount(page, question.length);
  assert.deepEqual(await els(page), question, 'undo removes the whole answer and nothing else');
  await key(page, 'ControlOrMeta+Shift+z');
  await waitCount(page, after.length);
  assert.deepEqual(await els(page), after, 'redo restores it');

  // ---- the key lives in the account's settings (memory) only
  assert.equal(await page.evaluate(() => localStorage.getItem('quickwb.solve')), null, 'the key is not written to this browser');
  assert.deepEqual(await page.evaluate(() => window.__solveWrites), [], 'and nothing was written to the account either');
  await until(async () => (await savedBoard(page))?.document.elements.length === after.length);
  assert.ok(!JSON.stringify(await savedBoard(page)).includes(SOLVE_KEY), 'the key is not in the autosaved board');
  const saved = await download(page, () => menu(page, 'Save to file'));
  const fileText = Buffer.from(saved.bytes).toString('utf8');
  assert.ok(fileText.includes('"app":"quickwb"') && fileText.includes('Answer: x = 4'), 'the .qwb holds the board');
  assert.ok(!fileText.includes(SOLVE_KEY) && !fileText.includes('sk-ant'), 'the key is not in the .qwb file');

  // A page that is not in an account has no key, and no Solve: nothing outlives the reload.
  await reload(page);
  assert.equal(await page.evaluate(() => localStorage.getItem('quickwb.solve')), null);
  assert.equal(await page.locator('.toolbar button[aria-label="Solve"]').getAttribute('aria-disabled'), 'true');
  assert.deepEqual(await els(page), after);
  // With the account's settings again the next solve goes straight out.
  await giveKey(page);
  await solveOver(page, ids);
  await until(() => api.requests.length === 2);
  await toast(page, 'Solved.');
  assert.equal(await page.getByRole('dialog').count(), 0, 'no dialog this time');
  assert.equal(sentKey(api.requests[1]), SOLVE_KEY);
  assert.equal(await count(page), after.length + LINEAR_N);
});

test('solve result with a graph and a diagram becomes an interactive graph element and diagram shapes', async ({ page }) => {
  const api = await mockClaude(page, { result: GRAPH_ANSWER });
  await giveKey(page);
  const q = await typeText(page, 420, 130, 'graph y = x^2 - 4 and x^2 + y^2 = 9');
  await solveOver(page, [q.id]);
  await toast(page, 'Solved.');
  await waitSolveIdle(page);
  const answer = (await els(page)).slice(1);
  assert.ok(answer.every(finiteBox), 'finite geometry');
  assert.ok(answer.every((e) => e.rotation === 0 && e.w >= 0 && e.h >= 0));
  const types = new Set(answer.map((e) => e.type));
  for (const t of ['graph', 'line', 'rect', 'ellipse', 'diamond', 'text']) assert.ok(types.has(t), `${t} elements were created`);

  const graphs = answer.filter((e) => e.type === 'graph');
  assert.equal(graphs.length, 1, 'one graph element for the graph');
  const [graph] = graphs;
  const { GRAPH_W_PX, GRAPH_H_PX } = await graphSizes(page);
  approx(graph.w, GRAPH_W_PX, 0.5, 'graph width');
  approx(graph.h, GRAPH_H_PX, 0.5, 'graph height');
  assert.equal(graph.title, 'Parabola and circle');
  assert.deepEqual([graph.xLabel, graph.yLabel], ['x', 'y']);
  assert.deepEqual([graph.window.xMin, graph.window.xMax, graph.window.yMin, graph.window.yMax], [-7, 7, -5, 5]);
  assert.deepEqual(
    graph.curves.map((c) => [c.kind, c.expr, c.color, c.dashed]),
    [
      ['function', 'x^2 - 4', '#1971c2', false],
      ['implicit', 'x^2 + y^2 = 9', '#e03131', false],
      ['parametric', '2cos(t)', '#2f9e44', false],
      ['polar', '1 + cos(t)', '#9c36b5', false],
      ['function_of_y', '5', '#868e96', true],
      ['function', 'tan(x)', '#f08c00', false],
    ],
  );
  assert.deepEqual(graph.points.map((p) => [p.x, p.y, p.label]), [[-2, 0, '(−2, 0)'], [2, 0, '(2, 0)'], [0, -4, 'vertex (0, −4)']]);

  // What the graph draws, by the app's own modules: polylines in graph units, and the plot area.
  const drawn = await page.evaluate(async (id) => {
    const { graphScene } = await import('/src/graph/scene.ts');
    const { designSize, layout2D } = await import('/src/graph/view.ts');
    const el = window.__quickwb.store.elements.find((e) => e.id === id);
    const scene = graphScene(el);
    const size = designSize(el);
    const { plot } = layout2D(size, el.title !== '', scene.win);
    return { mode: scene.mode, series: scene.series.map((s) => ({ color: s.color, lines: s.lines })), plot: { w: plot.w, h: plot.h }, size };
  }, graph.id);
  assert.equal(drawn.mode, '2d');
  assert.equal(drawn.series.length, 6, 'every curve is drawn');
  const bounds = (color) => {
    const pts = drawn.series.find((s) => s.color === color).lines.flat();
    assert.ok(pts.length >= 2 && pts.every((p) => Number.isFinite(p.x) && Number.isFinite(p.y)), `curve points (${color})`);
    assert.ok(pts.every((p) => p.x >= -7.001 && p.x <= 7.001 && p.y >= -5.001 && p.y <= 5.001), `curve inside the window (${color})`);
    const xs = pts.map((p) => p.x);
    const ys = pts.map((p) => p.y);
    return { x0: Math.min(...xs), x1: Math.max(...xs), y0: Math.min(...ys), y1: Math.max(...ys) };
  };
  // y = x² − 4 on this window: from the top edge down to the vertex at (0, −4).
  const parabola = bounds('#1971c2');
  approx(parabola.y1, 5, 0.05, 'parabola reaches the top of the window');
  approx(parabola.y0, -4, 0.02, 'parabola vertex at y = -4');
  approx((parabola.x0 + parabola.x1) / 2, 0, 0.05, 'parabola is centred on the y axis');
  // The circle of radius 3, drawn to scale: a unit is about as long on both axes.
  const circle = bounds('#e03131');
  approx(circle.x1 - circle.x0, 6, 0.1, 'circle width');
  approx(circle.y1 - circle.y0, 6, 0.1, 'circle height');
  approx(drawn.plot.w / 14 / (drawn.plot.h / 10), 1, 0.12, 'the circle is round on screen');
  const vertical = bounds('#868e96');
  approx(vertical.x0, 5, 1e-6, 'x = 5');
  approx(vertical.x1, 5, 1e-6, 'x = 5');
  assert.ok(drawn.series.find((s) => s.color === '#f08c00').lines.length >= 4, 'tan x is split at its asymptotes');

  // The diagram's dot, and its texts.
  const dots = answer.filter((e) => e.type === 'ellipse' && e.w < 10 && e.style.fill !== 'transparent');
  assert.equal(dots.length, 1, 'the dot of the diagram');
  const texts = answer.filter((e) => e.type === 'text').map((e) => e.text);
  for (const label of ['Block on a table', 'mg', 'N', '2 m', 'centre', 'μ = 0.2']) {
    assert.ok(texts.includes(label), `label "${label}"; got ${JSON.stringify(texts)}`);
  }
  // The diagram: a tinted block, arrows with heads, a dashed double arrow.
  const blockShape = answer.find((e) => e.type === 'rect');
  assert.equal(blockShape.style.fill, '#a5d8ff');
  assert.ok(blockShape.text === 'm' || texts.includes('m'), 'the block is labelled');
  const doubleArrow = answer.find((e) => e.type === 'line' && e.style.arrowStart === 'arrow' && e.style.arrowEnd === 'arrow');
  assert.equal(doubleArrow.style.dash, 'dashed');
  assert.ok(answer.filter((e) => e.type === 'line' && e.style.arrowEnd === 'arrow' && e.style.strokeWidth === 2).length >= 3, 'diagram arrows');

  // The whole block was brought into view, clear of the chrome.
  const box = await selectionScreenBox(page);
  const tb = await page.locator('.toolbar').boundingBox();
  assert.ok(box.y >= tb.y + tb.height && box.y + box.h <= DESKTOP.height && box.x >= 0 && box.x + box.w <= DESKTOP.width, `answer in view: ${JSON.stringify(box)}`);
  assert.ok((await cam(page)).z >= 0.69, 'and is still readable: the view is not zoomed far out to fit it');
  await key(page, 'Escape');
  await page.mouse.move(1400, 880);
  await page.screenshot({ path: path.join(OUT, 'solve-graph-diagram.png') });

  // And it is really painted: the colour of the parabola and of the circle shows inside the element.
  const corner = await toScreen(page, graph.x, graph.y);
  const z = (await cam(page)).z;
  const shot = await decodePng(page, await page.screenshot({ clip: { x: Math.round(corner.x), y: Math.round(corner.y), width: Math.floor(graph.w * z), height: Math.floor(graph.h * z) } }));
  let blue = 0;
  let red = 0;
  for (let y = 0; y < shot.height; y++) {
    for (let x = 0; x < shot.width; x++) {
      if (nearColor(shot.px(x, y), [0x19, 0x71, 0xc2], 40)) blue++;
      if (nearColor(shot.px(x, y), [0xe0, 0x31, 0x31], 40)) red++;
    }
  }
  assert.ok(blue > 50 && red > 50, `the curves are painted (${blue} blue, ${red} red pixels)`);


  // A curve that cannot be drawn is named in a toast; the rest of the answer still arrives.
  const n = await count(page);
  api.reply = {
    result: { ...GRAPH_ANSWER, diagrams: [], graphs: [{ ...GRAPH_ANSWER.graphs[0], curves: [curve('function', 'x^2 - 4'), curve('function', 'foo(x) +', { label: 'y = foo(x)' })] }] },
  };
  // The first answer scrolled the question under the chip: bring it down, where a drag can start.
  await page.evaluate((id) => {
    const { store } = window.__quickwb;
    const e = store.elements.find((x) => x.id === id);
    const { z } = store.camera;
    store.setCamera({ x: e.x - 300 / z, y: e.y - 450 / z, z });
  }, q.id);
  await solveOver(page, [q.id]);
  await toast(page, 'Could not graph "y = foo(x)"');
  await waitSolveIdle(page);
  const second = (await els(page)).slice(n);
  assert.ok(second.length >= 3 && second.every(finiteBox), 'the answer was still drawn');
  const [redrawn] = second.filter((e) => e.type === 'graph');
  assert.deepEqual(redrawn.curves.map((c) => c.expr), ['x^2 - 4'], 'the good curve');
});

test('solve working state: progress chip with Cancel; cancelling aborts; drawing meanwhile still works', async ({ page }) => {
  const api = await mockClaude(page);
  await giveKey(page);
  const q = await typeText(page, 520, 320, '2x + 3 = 11');
  const chip = page.locator(SOLVE_CHIP);
  const cancel = chip.getByRole('button', { name: 'Cancel' });

  let release = api.hold();
  const region = await solveOver(page, [q.id]);
  await waitSolveWorking(page);
  await until(() => api.requests.length === 1);
  assert.equal(await tool(page), 'select', 'the tool is handed back on release');
  await chip.waitFor({ state: 'visible' });
  await page.locator('.solve-text', { hasText: 'Sending…' }).waitFor();
  assert.ok(await cancel.isVisible(), 'Cancel is offered');
  assert.ok(await chip.locator('.solve-spinner').isVisible(), 'spinner');
  assert.equal(await chip.getByRole('button', { name: 'Quick settings' }).isVisible(), false, 'no question field while solving');
  assert.equal(await solveQuestion(page).isVisible(), false);
  assert.equal(await page.locator('.solve-live[id^="solve-status-"]').textContent(), 'Sending…', 'announced to screen readers');
  // The highlight stays on the board while the answer is worked out: a yellow wash over the region.
  const s = await solveState(page);
  approx(s.rect.x, region.x, 1, 'highlight x');
  approx(s.rect.h, region.h, 2, 'highlight h');
  const corner = await toScreen(page, region.x + 4, region.y + 4);
  await page.mouse.move(1400, 880);
  const wash = (await decodePng(page, await page.screenshot({ clip: { x: Math.round(corner.x), y: Math.round(corner.y), width: 3, height: 3 } }))).px(1, 1);
  assert.ok(wash[2] < wash[0] - 20 && wash[0] > 200, `highlighter wash: ${wash}`);
  // One solve at a time.
  await useTool(page, 's', 'solve');
  await drag(page, 900, 500, 1100, 600);
  await toast(page, 'Still solving the previous question.');
  assert.equal(api.requests.length, 1);
  approx((await solveState(page)).rect.x, region.x, 1, 'the running highlight is left alone');

  await cancel.click();
  await toast(page, 'Solve cancelled.');
  await waitSolveIdle(page);
  await until(() => api.failed.length === 1);
  assert.match(api.failed[0], /ABORTED/i, 'the request was aborted');
  // Back to the question field (the solve tool is still active).
  assert.ok(await solveQuestion(page).isVisible());
  assert.equal(await chip.locator('.solve-text').isVisible(), false);
  assert.equal(await cancel.isVisible(), false);
  release();
  await new Promise((r) => setTimeout(r, 300));
  assert.deepEqual(await els(page), [q], 'a cancelled solve adds nothing');
  assert.equal(await page.locator('.toast', { hasText: 'Solved.' }).count(), 0);

  // ---- keep drawing while the answer is on its way
  release = api.hold();
  await solveOver(page, [q.id]);
  await until(() => api.requests.length === 2);
  await useTool(page, 'p', 'pen');
  await stroke(page, wave(520, 560, 200, 20));
  await waitCount(page, 2);
  assert.equal((await solveState(page)).phase, 'working', 'still solving');
  // The answer arrives in the middle of a stroke: it waits for the pen to lift.
  await page.mouse.move(520, 680);
  await page.mouse.down();
  await page.mouse.move(560, 700);
  release();
  await page.locator('.solve-text', { hasText: 'Answer ready' }).waitFor();
  await page.mouse.move(640, 680);
  await page.mouse.move(720, 700);
  await page.mouse.up();
  await toast(page, 'Solved.');
  await waitSolveIdle(page);
  const list = await els(page);
  assert.deepEqual(list.map((e) => e.type), ['text', 'path', 'path', ...LINEAR_TYPES]);
  assert.equal(await tool(page), 'pen', 'the pen stays');
  assert.deepEqual(await selection(page), [], 'nothing gets selected under the pen');
  // Nothing left of the solve but the way to read (or dismiss) its thinking.
  await chip.getByRole('button', { name: 'Show thinking' }).waitFor();
  assert.equal(await chip.locator('.solve-text').isVisible(), false);
  assert.equal(await cancel.isVisible(), false);
  await chip.getByRole('button', { name: 'Dismiss thinking' }).click();
  await chip.waitFor({ state: 'hidden' });
  approx(list[2].w, 200, 6, 'the stroke drawn across the arrival is whole');
  // The answer is its own undo step, after the stroke.
  await key(page, 'ControlOrMeta+z');
  await waitCount(page, 3);
  assert.deepEqual((await els(page)).map((e) => e.type), ['text', 'path', 'path']);
  await key(page, 'ControlOrMeta+z');
  await waitCount(page, 2);

  // ---- a tool kept active (Q) stays for the next question: the answer arrives unselected
  await key(page, 'q');
  await page.waitForFunction(() => window.__quickwb.store.toolLocked);
  await solveOver(page, [q.id]);
  await toast(page, 'Solved.');
  await waitSolveIdle(page);
  await waitCount(page, 2 + LINEAR_N);
  assert.equal(await tool(page), 'solve', 'the kept solve tool stays');
  assert.deepEqual(await selection(page), []);
  assert.ok(await solveQuestion(page).isVisible(), 'ready for the next question');
  assert.equal(await chip.locator('.solve-text').isVisible(), false);
});

test('solve errors: a rejected key only gives its toast; rate limit, server error, refusal and unusable answers give an error toast', async ({ page, errors }) => {
  const api = await mockClaude(page);
  await giveKey(page);
  const q = await typeText(page, 520, 320, '2x + 3 = 11');
  /** Solve with the mock answering `reply`; expects `message` as an error toast and an untouched board. Returns the number of requests made. */
  const attempt = async (reply, message) => {
    await page.evaluate(() => document.querySelectorAll('.toast').forEach((t) => t.remove()));
    const sent = api.requests.length;
    api.reply = reply;
    await solveOver(page, [q.id]);
    await page.locator('.toast.error', { hasText: message }).waitFor();
    await waitSolveIdle(page);
    assert.deepEqual(await els(page), [q], `nothing is added: ${message}`);
    assert.equal(await page.evaluate(() => window.__quickwb.store.canRedo || window.__quickwb.store.hasUncommitted), false);
    assert.equal(await page.locator(SOLVE_CHIP).getByRole('button', { name: 'Cancel' }).isVisible(), false);
    assert.equal(await tool(page), 'select');
    return api.requests.length - sent;
  };

  // 401: told, nothing opens (the key is kept in the account settings).
  assert.equal(
    await attempt({ status: 401, type: 'authentication_error', message: 'invalid x-api-key' }, 'The API key was rejected. Check it in Solve settings.'),
    1,
  );
  assert.equal(await page.getByRole('dialog').count(), 0, 'a rejected key reopens no dialog');
  assert.equal(api.requests.length, 1, 'the solve is not retried by itself');

  // 429: the SDK retries twice before giving up.
  assert.equal(
    await attempt(
      { status: 429, type: 'rate_limit_error', message: 'slow down', headers: { 'retry-after-ms': '1' } },
      'Rate limit reached. Wait a moment and try again.',
    ),
    3,
  );
  // 500 that says not to retry.
  assert.equal(
    await attempt(
      { status: 500, type: 'api_error', message: 'boom', headers: { 'x-should-retry': 'false' } },
      'The Claude API is busy right now. Try again shortly.',
    ),
    1,
  );
  // Any other API error is shown with the API's own words.
  assert.equal(
    await attempt(
      { status: 400, type: 'invalid_request_error', message: 'max_tokens: must be at most 1000' },
      'The Claude API returned an error (400): max_tokens: must be at most 1000',
    ),
    1,
  );
  assert.equal(await page.getByRole('dialog').count(), 0, 'no error opens a dialog');

  assert.equal(await attempt({ text: '', stopReason: 'refusal' }, 'The model declined to answer this one.'), 1);
  assert.equal(await attempt({ text: '{"problem": "Solve 2x + 3', stopReason: 'max_tokens' }, 'The answer was too long and got cut off.'), 1);
  assert.equal(await attempt({ text: '{"problem": "Solve 2x + 3 = 11", "answer": ' }, 'The model did not return a usable answer. Try again.'), 1);
  // Valid JSON with nothing in it to show.
  assert.equal(
    await attempt({ result: { problem: '', steps: [], answer: '', graphs: [], diagrams: [] } }, 'The model did not return a usable answer. Try again.'),
    1,
  );

  // And after all that a good answer still goes through.
  api.reply = { result: LINEAR_ANSWER };
  await solveOver(page, [q.id]);
  await toast(page, 'Solved.');
  await waitCount(page, 1 + LINEAR_N);

  expectHttpErrors(errors, [401, 429, 429, 429, 500, 400]);
});

test('solve over an empty area: the "Nothing to solve there" toast and no request', async ({ page }) => {
  const api = await mockClaude(page);
  await giveKey(page);
  const q = await typeText(page, 520, 320, '2x + 3 = 11');
  await useTool(page, 's', 'solve');
  await drag(page, 800, 500, 1100, 700);
  // Held as the selection until asked about.
  await page.waitForFunction(() => window.__quickwb.store.solve?.phase === 'ready');
  await sendSelection(page);
  await toast(page, 'Nothing to solve there. Write or draw a question, then drag over it.');
  await waitSolveIdle(page);
  assert.equal(api.requests.length, 0, 'nothing was sent');
  assert.deepEqual(await els(page), [q]);
  assert.equal(await page.getByRole('dialog').count(), 0);
  // Without a key the answer is the same: there is nothing to ask the key for.
  await giveKey(page, '');
  await page.evaluate(() => document.querySelectorAll('.toast').forEach((t) => t.remove()));
  await useTool(page, 's', 'solve');
  await drag(page, 800, 500, 1100, 700);
  await page.waitForFunction(() => window.__quickwb.store.solve?.phase === 'ready');
  await sendSelection(page);
  await toast(page, 'Nothing to solve there.');
  await waitSolveIdle(page);
  assert.equal(await page.locator('.toast.error').count(), 0, 'no key error for an empty highlight');
  assert.equal(api.requests.length, 0);
});

test('solve selection from the context menu holds the bounds of the selection; Enter sends them', async ({ page }) => {
  const api = await mockClaude(page);
  await giveKey(page);
  await typeText(page, 560, 300, 'area of this rectangle?');
  const rect = await drawRect(page, 540, 360, 840, 480);
  await typeText(page, 1050, 700, 'not part of the question');
  // Select the first two (the text and the rectangle), not the third.
  await useTool(page, 'v', 'select');
  await drag(page, 500, 260, 900, 520);
  const picked = await selection(page);
  assert.equal(picked.length, 2);
  const box = await boundsOf(page, picked);

  const release = api.hold();
  await page.mouse.click(540, 420, { button: 'right' });
  const cm = page.getByRole('menu');
  await cm.waitFor();
  await cm.getByRole('menuitem', { name: 'Solve selection' }).click();
  // The solve tool holds the selection, nothing is sent until Enter / Send.
  await page.waitForFunction(() => window.__quickwb.store.solve?.phase === 'ready');
  assert.equal(await tool(page), 'solve');
  await page.waitForFunction(() => document.activeElement?.classList.contains('solve-question'));
  assert.equal(await page.locator(`${SOLVE_CHIP} button.solve-selection`).textContent(), 'Selection');
  // The highlight is the selection's box with a little air (4 % of its longer side).
  const pad = Math.max(box.w, box.h) * 0.04;
  const held = await solveState(page);
  approx(held.rect.x, box.x - pad, 0.5, 'region x');
  approx(held.rect.y, box.y - pad, 0.5, 'region y');
  approx(held.rect.w, box.w + 2 * pad, 0.5, 'region w');
  approx(held.rect.h, box.h + 2 * pad, 0.5, 'region h');
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(api.requests.length, 0, 'not sent by choosing the entry');
  await page.locator(SOLVE_CHIP).getByRole('button', { name: 'Send' }).click();
  await waitSolveWorking(page);
  const s = await solveState(page);
  approx(s.rect.x, held.rect.x, 0.01, 'the same region is sent');
  approx(s.rect.h, held.rect.h, 0.01, 'the same region is sent');
  await until(() => api.requests.length === 1);
  const [req] = api.requests;
  const size = pngSize(sentImage(req));
  const margin = Math.max(s.rect.w, s.rect.h) * 0.04;
  approx(size.width / size.height, (s.rect.w + 2 * margin) / (s.rect.h + 2 * margin), 0.05, 'the picture has the shape of the selection');
  const text = req.body.messages[0].content[1].text;
  assert.ok(text.includes('area of this rectangle?'), 'selected text is sent');
  assert.ok(!text.includes('not part of the question'), 'text outside the selection is not');
  release();
  await toast(page, 'Solved.');
  await waitSolveIdle(page);
  const answer = (await els(page)).slice(3);
  assert.equal(answer.length, LINEAR_N);
  const block = await boundsOf(page, answer.map((e) => e.id));
  assert.ok(!rectsTouch(block, s.rect), 'the answer is beside the selection');
  assert.ok(!rectsTouch(block, await boundsOf(page, [rect.id])));
  // Nothing selected: no such entry.
  await key(page, 'Escape');
  await page.mouse.click(300, 700, { button: 'right' });
  await cm.waitFor();
  assert.equal(await cm.getByRole('menuitem', { name: 'Solve selection' }).count(), 0);
  await key(page, 'Escape');
});

test('solve on a phone: the tool is reachable, the chip and the dialog fit, the answer is brought into view', async ({ page }) => {
  const api = await mockClaude(page);
  await giveKey(page);
  const inViewport = (b) => b.x >= 0 && b.y >= 0 && b.x + b.width <= MOBILE.width + 0.5 && b.y + b.height <= MOBILE.height + 0.5;
  const apart = (a, b) => a.x + a.width <= b.x || b.x + b.width <= a.x || a.y + a.height <= b.y || b.y + b.height <= a.y;
  const toolbar = page.locator('.toolbar');
  const bar = await toolbar.boundingBox();
  // Every tool button, Solve included, is on screen without scrolling the toolbar.
  const buttons = toolbar.locator('.toolbar-scroll > .icon-btn:visible');
  // 11 as before, and Insert graph.
  assert.equal(await buttons.count(), 12);
  for (const b of await buttons.all()) {
    const bb = await b.boundingBox();
    assert.ok(bb.x >= bar.x - 0.5 && bb.x + bb.width <= bar.x + bar.width + 0.5, `${await b.getAttribute('aria-label')} inside the toolbar`);
    assert.ok(bb.width >= 28, `${await b.getAttribute('aria-label')} is wide enough to tap: ${bb.width}`);
  }

  const cdp = await page.context().newCDPSession(page);
  const touch = async (type, points) =>
    cdp.send('Input.dispatchTouchEvent', { type, touchPoints: points.map(([x, y], id) => ({ x, y, id })) });
  const swipe = async (x1, y1, x2, y2) => {
    await touch('touchStart', [[x1, y1]]);
    for (let i = 1; i <= 10; i++) await touch('touchMove', [[x1 + ((x2 - x1) * i) / 10, y1 + ((y2 - y1) * i) / 10]]);
    await touch('touchEnd', []);
  };
  // Write something with a finger.
  await page.locator('.toolbar button[aria-label^="Pens"]').tap();
  await touch('touchStart', [[90, 200]]);
  for (let i = 1; i <= 12; i++) await touch('touchMove', [[90 + i * 15, 200 + Math.sin(i / 2) * 25]]);
  await touch('touchEnd', []);
  await waitCount(page, 1);

  // Chrome swallows a tap that follows a fast touch stroke too closely (it only stops the fling), so tap until it takes.
  await until(async () => {
    await page.locator('.toolbar button[aria-label="Solve"]').tap();
    return (await tool(page)) === 'solve';
  });
  const chip = page.locator(SOLVE_CHIP);
  await chip.waitFor({ state: 'visible' });
  const hint = await chip.boundingBox();
  assert.ok(inViewport(hint), `question chip inside the viewport: ${JSON.stringify(hint)}`);
  assert.ok(hint.y + hint.height <= bar.y, 'question chip above the toolbar');
  for (const sel of ['.style-toggle', '.zoom-cluster', '.menu-btn', '.export-btn']) {
    const other = page.locator(sel).first();
    if (await other.isVisible()) assert.ok(apart(hint, await other.boundingBox()), `question chip clear of ${sel}`);
  }
  for (const sel of ['textarea.solve-question', 'button.solve-selection', '.solve-settings-btn', 'button.solve-send']) {
    assert.ok(inViewport(await chip.locator(sel).boundingBox()), `${sel} is on screen`);
  }
  // The quick settings fit the phone.
  await chip.getByRole('button', { name: 'Quick settings' }).tap();
  const dlg = quickSettings(page);
  await dlg.waitFor();
  const db = await dlg.boundingBox();
  assert.ok(inViewport(db), `dialog inside the viewport: ${JSON.stringify(db)}`);
  for (const name of ['Solve settings of your account', 'Done']) assert.ok(inViewport(await dlg.getByRole('button', { name }).boundingBox()), `${name} is on screen`);
  await until(async () => {
    await dlg.getByRole('button', { name: 'Done' }).tap({ timeout: 1000 }).catch(() => {});
    return (await dlg.count()) === 0;
  });

  const release = api.hold();
  // From right of the Home / save-status card, which covers the left edge up there. The area waits for Send.
  await swipe(80, 170, 310, 260);
  await page.waitForFunction(() => window.__quickwb.store.solve?.phase === 'ready');
  assert.equal(api.requests.length, 0, 'the swipe only selects');
  assert.ok(inViewport(await chip.boundingBox()), 'the chip with a selection is inside the viewport');
  await until(async () => {
    await chip.getByRole('button', { name: 'Send' }).tap({ timeout: 1000 }).catch(() => {});
    return (await solveState(page))?.phase !== 'ready';
  });

  await waitSolveWorking(page);
  await until(() => api.requests.length === 1);
  await page.locator('.solve-text', { hasText: 'Sending…' }).waitFor();
  const working = await chip.boundingBox();
  assert.ok(inViewport(working), `working chip inside the viewport: ${JSON.stringify(working)}`);
  assert.ok(working.y + working.height <= bar.y, 'working chip above the toolbar');
  assert.ok(inViewport(await chip.getByRole('button', { name: 'Cancel' }).boundingBox()), 'Cancel is on screen');
  release();
  await toast(page, 'Solved.');
  await waitSolveIdle(page);
  assert.equal(await count(page), 1 + LINEAR_N);
  assert.equal(await tool(page), 'select');
  assert.equal(sentKey(api.requests[0]), SOLVE_KEY);
  // The answer is selected and on screen, above the toolbar.
  const box = await selectionScreenBox(page);
  assert.ok(box.x >= 0 && box.x + box.w <= MOBILE.width && box.y >= 0 && box.y + box.h <= bar.y, `answer in view: ${JSON.stringify(box)}`);
}, { mobile: true });

test('solve at extreme zoom (1e-6 and 1e6): the answer keeps its on-screen size and nothing is NaN', async ({ page }) => {
  const api = await mockClaude(page, {
    result: {
      ...LINEAR_ANSWER,
      graphs: [{ title: '', xMin: -2, xMax: 6, yMin: -2, yMax: 14, xLabel: 'x', yLabel: 'y', curves: [curve('function', '2x + 3', { label: 'y = 2x + 3' }), curve('function', '11', { color: 'gray', dashed: true })], points: [{ x: 4, y: 11, label: '(4, 11)', color: 'red' }] }],
    },
  });
  await giveKey(page);
  const { GRAPH_W_PX, GRAPH_H_PX } = await graphSizes(page);
  for (const z of [1e-6, 1e6]) {
    await key(page, 'ControlOrMeta+a');
    await key(page, 'Delete');
    await waitCount(page, 0);
    await page.evaluate((z) => window.__quickwb.store.setCamera({ x: 12345 / z, y: -6789 / z, z }), z);
    const q = await typeText(page, 480, 200, '2x + 3 = 11');
    approx(q.w * z, 90, 60, `question width on screen at ${z}`);
    await useTool(page, 'p', 'pen');
    await stroke(page, wave(480, 250, 160, 8));
    await waitCount(page, 2);
    await key(page, 'Escape');
    const ids = (await els(page)).map((e) => e.id);
    const sent = api.requests.length;
    const region = await solveOver(page, ids);
    await toast(page, 'Solved.');
    await waitSolveIdle(page);
    await page.evaluate(() => document.querySelectorAll('.toast').forEach((t) => t.remove()));

    // The picture does not depend on the zoom depth.
    assert.equal(api.requests.length, sent + 1);
    const png = sentImage(api.requests[sent]);
    const size = pngSize(png);
    assert.ok(size.width >= 300 && size.width <= 1568 && size.height >= 64 && size.height <= 1568, `picture ${size.width} x ${size.height} at ${z}`);
    const pic = await decodePng(page, png);
    let ink = 0;
    for (let y = 4; y < pic.height; y += 4) for (let x = 4; x < pic.width; x += 4) if (dark(pic.px(x, y))) ink++;
    assert.ok(ink > 20, `the question is in the picture at ${z} (${ink} dark samples)`);
    assert.ok(api.requests[sent].body.messages[0].content[1].text.includes('2x + 3 = 11'));

    const answer = (await els(page)).slice(2);
    assert.deepEqual(answer.map((e) => e.type), [...LINEAR_TYPES, 'graph'], `answer elements at ${z}`);
    assert.ok(answer.every(finiteBox), `finite geometry at ${z}`);
    assert.ok(answer.every((e) => e.w >= 0 && e.h >= 0));
    const c = await cam(page);
    assert.ok([c.x, c.y, c.z].every(Number.isFinite) && c.z > 0, 'finite camera');
    // Sizes on screen, at the zoom the solve was started at.
    const block = await boundsOf(page, answer.map((e) => e.id));
    assert.ok(block.w * z > 300 && block.w * z < 700, `block width on screen at ${z}: ${block.w * z}`);
    assert.ok(block.h * z > 300 && block.h * z < 900, `block height on screen at ${z}: ${block.h * z}`);
    approx(answer.find((e) => e.text === 'Answer: x = 4').style.fontSize * z, 20, 0.01, `answer font size at ${z}`);
    const graph = answer.find((e) => e.type === 'graph');
    approx(graph.w * z, GRAPH_W_PX, 0.5, `graph width at ${z}`);
    approx(graph.h * z, GRAPH_H_PX, 0.5, `graph height at ${z}`);
    approx(graph.style.fontSize * z, 13, 0.001, `graph text size at ${z}`);
    assert.deepEqual(graph.curves.map((c) => c.expr), ['2x + 3', '11'], `curves at ${z}`);
    // The curve is painted at its size whatever the zoom: its blue shows over much of the plot.
    await key(page, 'Escape');
    await page.mouse.move(1400, 880);
    await page.waitForTimeout(150);
    const at = await toScreen(page, graph.x, graph.y);
    const size2 = (await cam(page)).z;
    const plot = await decodePng(page, await page.screenshot({ clip: { x: Math.round(at.x), y: Math.round(at.y), width: Math.floor(graph.w * size2), height: Math.floor(graph.h * size2) } }));
    const blue = [];
    for (let y = 0; y < plot.height; y++) for (let x = 0; x < plot.width; x++) if (nearColor(plot.px(x, y), [0x19, 0x71, 0xc2], 40)) blue.push([x, y]);
    const span = (i) => Math.max(...blue.map((p) => p[i])) - Math.min(...blue.map((p) => p[i]));
    assert.ok(blue.length > 50 && span(0) > 100 && span(1) > 100, `the curve has its size at ${z}: ${blue.length} px`);
    const gap = (block.y - (region.y + region.h)) * z;
    assert.ok(gap > 10 && gap < 60, `gap below the highlight at ${z}: ${gap}`);
    // And it is drawn: ink under the answer text.
    const a = answer.find((e) => e.text === 'Answer: x = 4');
    const p = await toScreen(page, a.x, a.y);
    const zNow = (await cam(page)).z;
    await key(page, 'Escape');
    await page.mouse.move(1400, 880);
    const clip = { x: Math.round(p.x), y: Math.round(p.y), width: Math.ceil(a.w * zNow), height: Math.ceil(a.h * zNow) };
    const shot = await decodePng(page, await page.screenshot({ clip }));
    let painted = 0;
    for (let y = 0; y < shot.height; y++) for (let x = 0; x < shot.width; x++) if (shot.px(x, y)[1] > shot.px(x, y)[0] + 40) painted++;
    assert.ok(painted > 20, `the green answer is rendered at ${z} (${painted} px)`);
  }
});

// ==================================================================== runner
// ------------------------------------------------ home, boards, wheel, PDF, math, graphs, keys, asking

const viewIs = (page, view) => page.waitForFunction((v) => document.documentElement.dataset.ready === 'true' && document.documentElement.dataset.view === v, view);
/** The names on the home page's cards, once the list has replaced its loading frame (it comes after the page is ready). */
const cards = async (page) => {
  await page.locator('.qwb-home-skeleton').first().waitFor({ state: 'detached', timeout: 15000 });
  return page.locator('.qwb-home-card .qwb-home-name').allTextContents();
};
const card = (page, name) => page.locator('.qwb-home-card', { has: page.locator('.qwb-home-name', { hasText: name }) });
const savedHere = (page) => page.locator('.qwb-local-status[data-status="saved"]').waitFor();
/** Do what leaves the view and wait for the fresh page. */
async function navigate(page, action, view) {
  await page.evaluate(() => (window.__before = true));
  await action();
  await page.waitForFunction((v) => !window.__before && document.documentElement.dataset.ready === 'true' && document.documentElement.dataset.view === v, view, { timeout: 30000 });
  if (view === 'board') await ready(page);
}
const goHome = (page) => navigate(page, () => page.getByRole('button', { name: 'All boards' }).click(), 'home');
const openCard = (page, name) => navigate(page, () => card(page, name).locator('.qwb-home-open').click(), 'board');
/** Pick `item` ("Rename…", "Delete…", ...) from the "More actions" menu of a card. */
async function cardAction(page, name, item) {
  await page.getByRole('button', { name: `More actions for ${name}`, exact: true }).click();
  // The row's name ends with its shortcut, if it has one ("Rename… F2").
  const row = new RegExp(`^${item.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`);
  await page.locator('.qwb-home-menu').getByRole('menuitem', { name: row }).click();
}
/** Pixels of the whole thumbnail that are not the paper. */
const inked = (locator) =>
  locator.evaluate((canvas) => {
    const { data } = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height);
    let n = 0;
    for (let i = 0; i < data.length; i += 4) if (data[i + 3] > 200 && data[i] + data[i + 1] + data[i + 2] < 450) n++;
    return n;
  });

test('first visit: signing in is offered once, on the home page, and can be declined', async ({ page, ctx }) => {
  await viewIs(page, 'home');
  assert.equal(await page.locator('h1').textContent(), 'QuickWB', 'the home page is the default view');
  const dlg = page.locator('.qwb-auth-dialog');
  await dlg.waitFor();
  await dlg.getByText('Sign in to keep your boards on this server').waitFor();
  await dlg.getByRole('button', { name: 'Continue without signing in' }).click();
  await dlg.waitFor({ state: 'detached' });
  assert.equal(await page.evaluate(() => localStorage.getItem('quickwb.signin-prompted')), '1');

  await page.reload();
  await viewIs(page, 'home');
  await page.waitForTimeout(500);
  assert.equal(await dlg.count(), 0, 'not again after a reload');
  const other = await ctx.newPage();
  await other.goto(`${baseUrl}#board`);
  await ready(other);
  await other.waitForTimeout(500);
  assert.equal(await other.locator('.qwb-auth-dialog').count(), 0, 'nor in another tab, on a board');
  await other.close();

  // Signing in is still there to ask for.
  await page.locator('.qwb-home-signin').click();
  await dlg.waitFor();
  assert.equal(await dlg.getByRole('button', { name: 'Continue without signing in' }).count(), 0);
  await key(page, 'Escape');
  await dlg.waitFor({ state: 'detached' });
}, { firstVisit: true });

test('home page: every board with a thumbnail; new, open, rename, delete, import and the back button', async ({ page }) => {
  await drawRect(page, 500, 300, 800, 500);
  await savedHere(page);
  await goHome(page);
  assert.equal(await page.evaluate(() => location.hash), '#home');
  assert.deepEqual(await cards(page), ['My board']);
  assert.equal(await page.locator('.qwb-home-where').textContent(), 'Saved in this browser.');
  const thumb = card(page, 'My board').locator('.qwb-home-thumb');
  await page.locator('.qwb-home-thumb[data-state="ready"]').waitFor();
  assert.ok((await inked(thumb)) > 20, 'the thumbnail shows the rectangle');

  // A new board is empty and its own.
  await navigate(page, () => page.locator('.qwb-home-new').click(), 'board');
  assert.equal(await count(page), 0);
  assert.equal(await page.locator('.qwb-board-title').textContent(), 'Untitled board');
  await drawRect(page, 500, 300, 700, 500, 'o', 'ellipse');
  await savedHere(page);
  await navigate(page, () => menu(page, /Home/), 'home');
  assert.deepEqual(await cards(page), ['Untitled board', 'My board'], 'newest first');

  await cardAction(page, 'Untitled board', 'Rename…');
  await page.locator('.qwb-rename-dialog').getByLabel('Board name').fill('Physics');
  await key(page, 'Enter');
  await card(page, 'Physics').waitFor();
  await page.reload();
  await viewIs(page, 'home');
  await card(page, 'My board').waitFor();
  assert.deepEqual(await cards(page), ['Physics', 'My board'], 'the name is kept');

  await openCard(page, 'My board');
  assert.deepEqual((await els(page)).map((e) => e.type), ['rect']);
  await navigate(page, () => page.goBack(), 'home');
  await openCard(page, 'Physics');
  assert.deepEqual((await els(page)).map((e) => e.type), ['ellipse']);
  assert.equal(await page.locator('.qwb-board-title').textContent(), 'Physics');
  const saved = await download(page, () => menu(page, 'Save to file'));
  await goHome(page);

  // Delete: asks, Cancel keeps it.
  await cardAction(page, 'Physics', 'Delete…');
  const confirm = page.getByRole('dialog', { name: 'Delete this board?' });
  await confirm.getByRole('button', { name: 'Cancel' }).click();
  await confirm.waitFor({ state: 'detached' });
  assert.deepEqual((await cards(page)).sort(), ['My board', 'Physics']);
  await card(page, 'Physics').locator('.qwb-home-open').focus();
  await key(page, 'Delete');
  await confirm.getByRole('button', { name: 'Delete board' }).click();
  await card(page, 'Physics').waitFor({ state: 'detached' });
  assert.deepEqual(await cards(page), ['My board']);

  // A saved file comes back as a new board; the others stay.
  const file = path.join(OUT, 'Imported physics.qwb');
  await writeFile(file, saved.bytes);
  await chooseFiles(page, () => page.locator('.qwb-home-import').click(), [file]);
  await card(page, 'Imported physics').waitFor();
  assert.deepEqual(await cards(page), ['Imported physics', 'My board']);
  await openCard(page, 'Imported physics');
  assert.deepEqual((await els(page)).map((e) => e.type), ['ellipse']);
  await goHome(page);
  await openCard(page, 'My board');
  assert.deepEqual((await els(page)).map((e) => e.type), ['rect'], 'the first board is as it was');
});

test('resume: the site opens on the board that was open when the tab closed, else on the home page', async ({ page, ctx, errors }) => {
  await goHome(page);
  await navigate(page, () => page.locator('.qwb-home-new').click(), 'board');
  await drawRect(page, 500, 300, 700, 500, 'o', 'ellipse');
  await savedHere(page);
  const hash = await page.evaluate(() => location.hash);
  assert.match(hash, /^#board\/[A-Za-z0-9_-]+$/);
  await page.close();

  const again = await ctx.newPage();
  watchErrors(again, errors);
  await again.goto(baseUrl);
  await ready(again);
  assert.equal(await again.evaluate(() => location.hash), hash, 'the same board');
  assert.deepEqual((await els(again)).map((e) => e.type), ['ellipse']);
  await goHome(again);
  await again.close();

  const third = await ctx.newPage();
  watchErrors(third, errors);
  await third.goto(baseUrl);
  await viewIs(third, 'home');
  assert.equal(await third.locator('.qwb-home-card').count(), 2);
  await third.close();
});

test('wheel: a mouse wheel zooms at the pointer; Shift pans sideways; Menu > Scroll wheel can make it pan', async ({ page }) => {
  await page.mouse.move(900, 600);
  const under = async () => {
    const c = await cam(page);
    return { x: c.x + 900 / c.z, y: c.y + 600 / c.z, z: c.z };
  };
  const before = await under();
  await page.mouse.wheel(0, -100);
  await page.waitForFunction(() => window.__quickwb.store.camera.z > 1);
  const after = await under();
  approx(after.x, before.x, 0.5, 'the point under the pointer stays (x)');
  approx(after.y, before.y, 0.5, 'the point under the pointer stays (y)');
  await page.waitForTimeout(250);
  await page.mouse.wheel(0, 100);
  await page.waitForFunction(() => Math.abs(window.__quickwb.store.camera.z - 1) < 0.01);

  await page.waitForTimeout(250);
  const flat = await cam(page);
  await page.keyboard.down('Shift');
  await page.mouse.wheel(0, 100);
  await page.keyboard.up('Shift');
  await page.waitForFunction((x) => window.__quickwb.store.camera.x > x + 50, flat.x);
  assert.equal((await cam(page)).z, flat.z);

  await page.locator('.menu-btn').click();
  await page.getByRole('menuitem', { name: /Scroll wheel/ }).click();
  await page.getByRole('menuitemcheckbox', { name: 'Always pans' }).or(page.getByRole('menuitemradio', { name: 'Always pans' })).or(page.getByRole('menuitem', { name: 'Always pans' })).click();
  await page.mouse.move(900, 600);
  const panned = await cam(page);
  await page.mouse.wheel(0, 100);
  await page.waitForFunction((y) => window.__quickwb.store.camera.y > y + 50, panned.y);
  assert.equal((await cam(page)).z, panned.z, 'no zoom');
  await reload(page);
  await page.mouse.move(900, 600);
  const kept = await cam(page);
  await page.mouse.wheel(0, 100);
  await page.waitForFunction((y) => window.__quickwb.store.camera.y > y + 50, kept.y);
  assert.equal((await cam(page)).z, kept.z, 'the setting is remembered');
});

/** A PDF of `n` letter pages: "Original page k" as real text, and a black block at x 100..300 pt, 100..200 pt from the top. */
async function pagesPdf(n) {
  const { PDFDocument, StandardFonts, rgb } = await import('pdf-lib');
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  for (let k = 1; k <= n; k++) {
    const p = doc.addPage([612, 792]);
    p.drawText(`Original page ${k}`, { x: 100, y: 732, size: 24, font });
    p.drawRectangle({ x: 100, y: 592, width: 200, height: 100, color: rgb(0, 0, 0) });
  }
  return Buffer.from(await doc.save());
}

/** Import a PDF and wait until its first page is painted. */
async function importPages(page, n) {
  await chooseFiles(page, () => key(page, 'i'), [{ name: 'notes.pdf', mimeType: 'application/pdf', buffer: await pagesPdf(n) }]);
  await waitCount(page, n);
  await key(page, 'Escape');
  return els(page);
}

/** The colour on screen at a world point. */
async function pixelAt(page, x, y) {
  const p = await toScreen(page, x, y);
  const shot = await decodePng(page, await page.screenshot({ clip: { x: Math.round(p.x) - 1, y: Math.round(p.y) - 1, width: 3, height: 3 } }));
  return shot.px(1, 1);
}

test('PDF: a mouse wheel scrolls down the pages and stops at the end; off the document it zooms', async ({ page }) => {
  const pages = await importPages(page, 3);
  assert.deepEqual(pages.map((e) => [e.type, e.page]), [['image', 1], ['image', 2], ['image', 3]]);
  assert.equal(new Set(pages.map((e) => e.assetId)).size, 1, 'the original file is kept once');
  const z = (await cam(page)).z;
  const first = await toScreen(page, pages[0].x + pages[0].w / 2, pages[0].y);
  assert.ok(first.y > 0 && first.y < 300, `the first page is shown from its top: ${first.y}`);

  await page.mouse.move(720, 500);
  const start = (await cam(page)).y;
  await page.mouse.wheel(0, 100);
  await page.waitForFunction((y) => window.__quickwb.store.camera.y > y, start);
  approx(((await cam(page)).y - start) * z, 100, 1, 'scrolled by the wheel');
  assert.equal((await cam(page)).z, z, 'not zoomed');
  for (let i = 0; i < 80; i++) await page.mouse.wheel(0, 100);
  await page.waitForTimeout(150);
  const bottom = await cam(page);
  assert.equal(bottom.z, z, 'still not zoomed');
  const end = await toScreen(page, pages[2].x, pages[2].y + pages[2].h);
  assert.ok(end.y >= 500 && end.y <= 503, `stops at the end of the last page under the pointer: ${end.y}`);
  await page.mouse.wheel(0, -100);
  await page.waitForFunction((y) => window.__quickwb.store.camera.y < y, bottom.y);
  assert.equal((await cam(page)).z, z, 'and back up');

  // Beside the document the wheel zooms.
  await page.mouse.move(60, 500);
  await page.waitForTimeout(1100);
  await page.mouse.wheel(0, -100);
  await page.waitForFunction((v) => window.__quickwb.store.camera.z > v, z);
});

test('PDF: pages are sharp when magnified', async ({ page }) => {
  const [p1] = await importPages(page, 1);
  const k = p1.w / 612; // world units per point
  // Look at the right edge of the black block, magnified.
  const zoom = 12 / k;
  await page.evaluate(([x, y, z]) => window.__quickwb.store.setCamera({ x: x - 720 / z, y: y - 450 / z, z }), [p1.x + 300 * k, p1.y + 150 * k, zoom]);
  await page.mouse.move(1400, 880);
  const soft = async () => {
    const shot = await decodePng(page, await page.screenshot({ clip: { x: 690, y: 450, width: 60, height: 1 } }));
    const row = Array.from({ length: shot.width }, (_, x) => shot.px(x, 0)[0]);
    return { dark: row.filter((v) => v < 40).length, light: row.filter((v) => v > 215).length, between: row.filter((v) => v >= 40 && v <= 215).length };
  };
  let seen;
  await until(async () => {
    seen = await soft();
    return seen.dark > 20 && seen.light > 20 && seen.between <= 2;
  }).catch(() => assert.fail(`a sharp edge: ${JSON.stringify(seen)}`));
});

test('PDF: Export with a page selected downloads the original pages with the annotations on them', async ({ page }) => {
  const pages = await importPages(page, 3);
  const k = pages[0].w / 612;
  // A red rectangle on page 1, right of the black block; nothing on the other pages.
  const a = await toScreen(page, pages[0].x + 360 * k, pages[0].y + 120 * k);
  const b = await toScreen(page, pages[0].x + 460 * k, pages[0].y + 180 * k);
  await drawRect(page, a.x, a.y, b.x, b.y);
  await page.evaluate(() => {
    const s = window.__quickwb.store;
    const rect = s.elements.at(-1);
    s.updateElements([{ ...rect, style: { ...rect.style, stroke: '#e03131', fill: '#e03131', fillStyle: 'solid' } }]);
    s.commit();
  });
  // Below it a pen stroke of varying width, from (150, 550) 4 thick to (450, 550) 40 thick, in points of the page.
  await page.evaluate(
    ({ x, y, k }) => {
      const s = window.__quickwb.store;
      const style = { ...s.prefs, stroke: '#1971c2', strokeWidth: 20 * k, dash: 'solid', opacity: 1 };
      s.addElements([{ id: 'pressure', type: 'path', x: x + 150 * k, y: y + 550 * k, w: 300 * k, h: 0, rotation: 0, style, points: [0, 0, 300 * k, 0], widths: [0.2, 2], highlighter: false }]);
      s.commit();
    },
    { x: pages[0].x, y: pages[0].y, k },
  );
  await key(page, 'v');
  await key(page, 'Escape');
  const text = await toScreen(page, pages[0].x + 100 * k, pages[0].y + 400 * k);
  await page.mouse.click(text.x, text.y);
  assert.deepEqual(await selection(page), [pages[0].id], 'the page is selected');
  // Share > Export: with a PDF page selected it downloads that PDF at once (no export bar).
  const out = await download(page, async () => {
    await page.locator('.export-btn').click();
    await page.locator('.export-menu .menu-item', { hasText: 'Export PNG / PDF' }).click();
  });
  assert.match(out.name, /\.pdf$/);

  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const task = pdfjs.getDocument({ data: out.bytes.slice(), verbosity: 0 });
  const doc = await task.promise;
  assert.equal(doc.numPages, 3, 'every original page');
  const stamps = [];
  for (let n = 1; n <= 3; n++) {
    const p = await doc.getPage(n);
    assert.deepEqual(p.view, [0, 0, 612, 792], 'original page size');
    const words = (await p.getTextContent()).items.map((i) => i.str).join('');
    assert.equal(words, `Original page ${n}`, 'the original text is still text');
    stamps.push((await p.getOperatorList()).fnArray.filter((f) => f === pdfjs.OPS.paintImageXObject).length);
  }
  await task.destroy();
  assert.ok(stamps[0] >= 1 && stamps[1] === 0 && stamps[2] === 0, `annotations on page 1 only: ${stamps}`);
  // Where the annotation landed, rendered by the app's PDF renderer.
  const painted = await page.evaluate(async (b64) => {
    const { openPdf } = await import('/src/pdf/pdfjs.ts');
    const source = await openPdf(new Blob([Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))], { type: 'application/pdf' }));
    const canvas = await source.render(1, 1, 0, 0, 612, 792);
    const g = canvas.getContext('2d');
    const at = (x, y) => Array.from(g.getImageData(x, y, 1, 1).data);
    const result = { annotation: at(410, 150), block: at(200, 150), blank: at(410, 300), thick: at(445, 566), beside: at(160, 556), thin: at(160, 550) };
    await source.destroy();
    return result;
  }, Buffer.from(out.bytes).toString('base64'));
  assert.ok(nearColor(painted.annotation, [0xe0, 0x31, 0x31], 12), `red where it was drawn: ${painted.annotation}`);
  assert.ok(dark(painted.block), `the original block: ${painted.block}`);
  assert.ok(nearColor(painted.blank, [255, 255, 255], 3), `blank elsewhere: ${painted.blank}`);
  for (const at of ['thick', 'thin']) assert.ok(nearColor(painted[at], [0x19, 0x71, 0xc2], 12), `the pen stroke, ${at}: ${painted[at]}`);
  assert.ok(nearColor(painted.beside, [255, 255, 255], 3), `its thin end is thin: ${painted.beside}`);
});

test('equation mode: int becomes an integral with slots, unused limits go, and LaTeX can be typed', async ({ page }) => {
  await key(page, 't');
  const toggle = page.getByRole('button', { name: 'Equation mode' });
  await toggle.click();
  assert.equal(await toggle.getAttribute('aria-pressed'), 'true');
  const open = async (x, y) => {
    await key(page, 't');
    await page.mouse.click(x, y);
    await page.waitForFunction(() => document.activeElement?.tagName === 'MATH-FIELD');
  };
  const last = async () => (await els(page)).at(-1).text;
  const off = () => page.mouse.click(1100, 700);

  await open(500, 300);
  await page.keyboard.type('int', { delay: 40 });
  assert.equal(await last(), '$$\\int_{\\placeholder{}}^{\\placeholder{}}\\placeholder{}\\,d\\placeholder{}$$');
  await off();
  assert.equal(await last(), '$$\\int \\placeholder{}\\,d\\placeholder{}$$', 'the empty limits are gone');

  await open(500, 450);
  await page.keyboard.type('\\int_{0}^{1}{x^2}dx', { delay: 20 });
  await off();
  assert.equal(await last(), '$$\\int_0^1{x^2}dx$$');

  await open(500, 600);
  await page.keyboard.type('x^{2}+1', { delay: 20 });
  await off();
  assert.equal(await last(), '$$x^2+1$$', 'braces typed after ^ are not literal braces');

  await open(500, 700);
  await off();
  assert.equal((await els(page)).length, 3, 'a box left empty goes');
});

test('LaTeX in text: typeset on the board, the source in the editor, kept over a reload', async ({ page }) => {
  const source = '$\\frac{1111}{2222}$';
  const el = await typeText(page, 500, 300, source);
  assert.equal(el.text, source, 'the element keeps the source');
  // Typeset: not much wider than its digits (the source is far longer), and higher than a line.
  const plain = await typeText(page, 500, 600, '1111');
  await page.waitForFunction(([id, h]) => window.__quickwb.store.getElement(id).h > h * 1.05, [el.id, plain.h]);
  const typeset = (await els(page)).find((e) => e.id === el.id);
  assert.ok(typeset.w < plain.w * 1.6, `typeset width ${typeset.w} vs ${plain.w}`);
  await key(page, 'Escape');
  await page.mouse.move(1400, 880);
  /** Longest run of dark pixels in any row of the element: the fraction bar. */
  const bar = async () => {
    const at = await toScreen(page, typeset.x, typeset.y);
    const z = (await cam(page)).z;
    const shot = await decodePng(page, await page.screenshot({ clip: { x: Math.floor(at.x), y: Math.floor(at.y), width: Math.ceil(typeset.w * z), height: Math.ceil(typeset.h * z) } }));
    let best = 0;
    for (let y = 0; y < shot.height; y++) {
      let run = 0;
      for (let x = 0; x < shot.width; x++) {
        const p = shot.px(x, y);
        run = p[0] + p[1] + p[2] < 450 ? run + 1 : 0;
        best = Math.max(best, run);
      }
    }
    return { best, width: shot.width };
  };
  await until(async () => {
    const r = await bar();
    return r.best > r.width * 0.7;
  });

  const at = await toScreen(page, typeset.x + typeset.w / 2, typeset.y + typeset.h / 2);
  await page.mouse.dblclick(at.x, at.y);
  await waitEditing(page);
  assert.equal(await page.locator('textarea.text-editor-input').inputValue(), source);
  await key(page, 'Escape');
  await reload(page);
  const after = (await els(page)).find((e) => e.id === el.id);
  assert.equal(after.text, source);
  approx(after.h, typeset.h, 1, 'typeset after a reload too');
});

test('graph: G inserts an interactive graph; the slider and the expression redraw it, also in 3D', async ({ page }) => {
  await key(page, 'g');
  await waitCount(page, 1);
  const [graph] = await els(page);
  assert.equal(graph.type, 'graph');
  assert.deepEqual(await selection(page), [graph.id]);
  const panel = page.locator('#graph-panel');
  await panel.waitFor({ state: 'visible' });
  // A new graph has no expression: it is added here. It is a math field (LaTeX, as in equation mode) once the editor has loaded.
  assert.equal(await page.evaluate(() => window.__quickwb.store.elements[0].curves.length), 0, 'a new graph is empty');
  await panel.getByRole('button', { name: /Add expression/ }).click();
  const expression = panel.locator('[data-key="expr-0"]');
  await page.waitForFunction(() => document.querySelector('#graph-panel math-field[data-key="expr-0"]'));
  await page.waitForFunction(() => document.activeElement?.matches('math-field[data-key="expr-0"]'));
  await page.keyboard.type('y=a*x^2');
  await key(page, 'Enter');
  await page.waitForFunction(() => window.__quickwb.store.elements[0].curves[0]?.expr === 'a*x^2' || window.__quickwb.store.elements[0].curves[0]?.expr === 'a x^2');
  // MathLive writes a one-character exponent either way.
  assert.match(await expression.evaluate((e) => e.value), /^y=a\\cdot x\^(\{2\}|2)$/);
  const one = async () => (await els(page))[0];
  /** Mean screen height of the curve's blue, relative to the middle of the graph (positive = below). */
  const curveSide = async () => {
    const g = await one();
    const at = await toScreen(page, g.x, g.y);
    const z = (await cam(page)).z;
    const shot = await decodePng(page, await page.screenshot({ clip: { x: Math.round(at.x), y: Math.round(at.y), width: Math.floor(g.w * z), height: Math.floor(g.h * z) } }));
    let sum = 0;
    let n = 0;
    // The middle of the plot, clear of the selection handles and the legend.
    for (let y = 30; y < shot.height - 10; y++) {
      for (let x = Math.floor(shot.width * 0.4); x < shot.width * 0.6; x++) {
        if (nearColor(shot.px(x, y), [0x1c, 0x7e, 0xd6], 45)) {
          sum += y - shot.height / 2;
          n++;
        }
      }
    }
    return n > 10 ? sum / n : NaN;
  };
  const slider = panel.locator('input[type="range"][aria-label="a"]');
  assert.ok((await curveSide()) < 0, 'a x^2 with a = 1 opens upwards');
  await slider.fill('-1');
  await page.waitForFunction(() => window.__quickwb.store.elements[0].params[0].value === -1);
  await until(async () => (await curveSide()) > 0);
  await page.locator('button[aria-label="Undo"]').click();
  await page.waitForFunction(() => window.__quickwb.store.elements[0].params[0].value === 1);
  await page.locator('button[aria-label="Redo"]').click();
  await page.waitForFunction(() => window.__quickwb.store.elements[0].params[0].value === -1);

  if (!(await selection(page)).includes(graph.id)) await page.evaluate((id) => window.__quickwb.store.setSelection([id]), graph.id);
  await expression.click();
  // MathLive takes the focus a moment after the press.
  await page.waitForFunction(() => document.activeElement?.matches('math-field[data-key="expr-0"]'));
  await key(page, 'ControlOrMeta+a');
  await page.keyboard.type('z=a*x*y');
  await key(page, 'Enter');
  await page.waitForFunction(() => window.__quickwb.store.elements[0].curves[0].kind === 'surface');
  const mode = await page.evaluate(async () => {
    const { graphScene } = await import('/src/graph/scene.ts');
    return graphScene(window.__quickwb.store.elements[0]).mode;
  });
  assert.equal(mode, '3d');
  const surface = await one();
  await savedHere(page);
  await reload(page);
  const back = await one();
  assert.deepEqual([back.curves, back.params, back.window], [surface.curves, surface.params, surface.window], 'the graph is kept');
});

test('shortcuts can be rebound, with a warning for a key in use, and reset', async ({ page }) => {
  const help = page.locator('.help-dialog');
  const openHelp = async () => {
    await menu(page, /Keyboard shortcuts/);
    await help.waitFor();
  };
  const bind = (name) => help.getByRole('button', { name: new RegExp(`^Change shortcut for ${name}, now`) });
  await openHelp();
  await bind('Rectangle').click();
  await key(page, 'k');
  await help.getByRole('button', { name: 'Change shortcut for Rectangle, now K' }).waitFor();
  await help.getByRole('button', { name: 'Done' }).click();
  await help.waitFor({ state: 'detached' });
  await key(page, 'v');
  await key(page, 'r');
  assert.equal(await tool(page), 'select', 'the old key is free');
  await key(page, 'k');
  assert.equal(await tool(page), 'rect');
  await reload(page);
  await key(page, 'k');
  assert.equal(await tool(page), 'rect', 'kept over a reload');

  await openHelp();
  await bind('Ellipse').click();
  await key(page, 'k');
  await help.getByText('K is used by Rectangle.', { exact: true }).waitFor();
  await help.getByRole('button', { name: 'Cancel' }).click();
  await help.getByRole('button', { name: 'Change shortcut for Ellipse, now O' }).waitFor();
  await bind('Ellipse').click();
  await key(page, 'k');
  await help.getByRole('button', { name: 'Reassign' }).click();
  await help.getByRole('button', { name: 'Change shortcut for Ellipse, now K' }).waitFor();
  await help.getByRole('button', { name: 'Change shortcut for Rectangle, now not set' }).waitFor();
  await help.getByRole('button', { name: 'Done' }).click();
  await key(page, 'v');
  await key(page, 'k');
  assert.equal(await tool(page), 'ellipse');

  await openHelp();
  await help.getByRole('button', { name: 'Reset all' }).click();
  await help.getByRole('button', { name: 'Change shortcut for Rectangle, now R' }).waitFor();
  await help.getByRole('button', { name: 'Change shortcut for Ellipse, now O' }).waitFor();
  await help.getByRole('button', { name: 'Done' }).click();
  await key(page, 'r');
  assert.equal(await tool(page), 'rect');
});

test('a tool shortcut set to Hold is active while the key is down and gives the earlier tool back', async ({ page }) => {
  const help = page.locator('.help-dialog');
  await menu(page, /Keyboard shortcuts/);
  const hold = help.getByRole('button', { name: 'Use Eraser only while its key is held' });
  assert.equal(await hold.getAttribute('aria-pressed'), 'false');
  await hold.click();
  assert.equal(await hold.getAttribute('aria-pressed'), 'true');
  await help.getByRole('button', { name: 'Done' }).click();
  await help.waitFor({ state: 'detached' });

  await key(page, 'p');
  await drag(page, 300, 300, 500, 300);
  assert.equal((await els(page)).length, 1);
  await page.keyboard.down('e');
  assert.equal(await tool(page), 'eraser');
  // Let go in the middle of the stroke: it is finished with the eraser first.
  await drag(page, 400, 250, 400, 350, { after: () => page.keyboard.up('e') });
  assert.equal((await els(page)).length, 0, 'erased');
  assert.equal(await tool(page), 'pen');
  await page.keyboard.down('e');
  assert.equal(await tool(page), 'eraser');
  await page.keyboard.up('e');
  assert.equal(await tool(page), 'pen');

  await reload(page);
  await key(page, 'p');
  await page.keyboard.down('e');
  assert.equal(await tool(page), 'eraser', 'kept over a reload');
  await page.keyboard.up('e');
  assert.equal(await tool(page), 'pen');
  // Other tools still stay after a press.
  await key(page, 'h');
  assert.equal(await tool(page), 'hand');
});

test('solve: a typed question alone is asked without a picture; the thinking can be read and put on the board', async ({ page }) => {
  const api = await mockClaude(page, { result: { problem: 'What is $6 \\cdot 7$?', steps: [], answer: '$42$', graphs: [], diagrams: [] } });
  await giveKey(page);
  await key(page, 's');
  const question = solveQuestion(page);
  await question.fill('What is six times seven?');
  await question.press('Enter');
  await toast(page, 'Solved.');
  await waitSolveIdle(page);
  assert.equal(api.requests.length, 1);
  const { content } = api.requests[0].body.messages[0];
  assert.deepEqual(content.map((c) => c.type), ['text'], 'no picture');
  assert.ok(content[0].text.includes('What is six times seven?'), content[0].text);
  const texts = (await els(page)).map((e) => e.text);
  assert.ok(texts.some((t) => t.includes('$42$')), JSON.stringify(texts));

  const chip = page.locator(SOLVE_CHIP);
  await chip.getByRole('button', { name: 'Show thinking' }).click();
  const panel = page.getByRole('complementary', { name: 'Solver thinking' });
  await panel.waitFor();
  assert.equal((await panel.locator('.solve-thinking-body').textContent()).trim(), 'Reading the board.');
  const before = await count(page);
  await panel.getByRole('button', { name: 'Add to board' }).click();
  await waitCount(page, before + 2);
  const added = (await els(page)).slice(before).map((e) => e.text);
  assert.ok(added[0].includes('thinking') && added[1].includes('Reading the board.'), JSON.stringify(added));
  // Adding closes the panel; it can be opened and closed again.
  await panel.waitFor({ state: 'hidden' });
  await chip.getByRole('button', { name: 'Show thinking' }).click();
  await panel.waitFor();
  await chip.getByRole('button', { name: 'Hide thinking' }).click();
  await panel.waitFor({ state: 'hidden' });

  // Closing the panel with its × takes the chip's offer away shortly after.
  await chip.getByRole('button', { name: 'Show thinking' }).click();
  await panel.getByRole('button', { name: 'Close thinking' }).click();
  const offer = chip.getByRole('button', { name: 'Show thinking' });
  assert.ok(await offer.isVisible(), 'not at once');
  await offer.waitFor({ state: 'hidden', timeout: 4000 });
});

test('rename board: clicking the name or status opens the dialog; Rename changes the title and keeps it', async ({ page }) => {
  await drawRect(page, 500, 300, 700, 420);
  await savedHere(page);
  const before = await page.locator('.qwb-board-title').textContent();
  await page.locator('.qwb-board-status').click();
  const dlg = page.locator('.qwb-rename-dialog');
  await dlg.waitFor();
  assert.equal(await dlg.getByLabel('Board name').inputValue(), before, 'the dialog starts from the current name');
  // Cancel keeps the name.
  await dlg.getByLabel('Board name').fill('Not this');
  await dlg.getByRole('button', { name: 'Cancel' }).click();
  await dlg.waitFor({ state: 'detached' });
  assert.equal(await page.locator('.qwb-board-title').textContent(), before);
  // The home button is not a rename.
  await page.getByRole('button', { name: 'All boards' }).hover();
  assert.equal(await dlg.count(), 0);

  await page.locator('.qwb-board-status').click();
  await dlg.waitFor();
  await dlg.getByLabel('Board name').fill('Statics');
  await dlg.getByRole('button', { name: 'Rename' }).click();
  await dlg.waitFor({ state: 'detached' });
  assert.equal(await page.locator('.qwb-board-title').textContent(), 'Statics');
  await savedHere(page);
  await reload(page);
  assert.equal(await page.locator('.qwb-board-title').textContent(), 'Statics', 'kept over a reload');
  assert.equal(await count(page), 1);
});

test('groups: Ctrl+G groups, one click selects the group and it moves as one; Ctrl+Shift+G, the menu and undo', async ({ page }) => {
  const a = await drawRect(page, 300, 300, 420, 380);
  const b = await drawRect(page, 600, 300, 720, 380);
  const c = await drawRect(page, 900, 300, 1020, 380);
  await useTool(page, 'v', 'select');
  await drag(page, 250, 250, 780, 450);
  assert.deepEqual((await selection(page)).sort(), [a.id, b.id].sort());
  await key(page, 'ControlOrMeta+g');
  await page.waitForFunction(() => new Set(window.__quickwb.store.elements.map((e) => e.group).filter(Boolean)).size === 1);
  const grouped = await els(page);
  assert.equal(grouped[0].group, grouped[1].group);
  assert.equal(grouped[2].group, undefined, 'the third stays alone');
  // Selecting one selects both.
  await key(page, 'Escape');
  await page.mouse.click(330, 300);
  assert.deepEqual((await selection(page)).sort(), [a.id, b.id].sort(), 'a click on one takes the whole group');
  // And they move together.
  await drag(page, 390, 300, 390, 500); // not where it was clicked: that would be a double click
  const moved = await els(page);
  approx(moved[0].y - a.y, 200, 1, 'first moved');
  approx(moved[1].y - b.y, 200, 1, 'second moved with it');
  approx(moved[2].y, c.y, 0.01, 'the third stays');
  // The context menu offers Ungroup for it, and Group for a selection of several.
  await page.mouse.click(390, 500, { button: 'right' });
  const cm = page.getByRole('menu');
  await cm.waitFor();
  assert.equal(await cm.getByRole('menuitem', { name: /^Group/ }).count(), 1);
  await cm.getByRole('menuitem', { name: 'Ungroup' }).click();
  await page.waitForFunction(() => window.__quickwb.store.elements.every((e) => e.group === undefined));
  await key(page, 'Escape');
  await page.mouse.click(330, 500);
  assert.deepEqual(await selection(page), [a.id], 'ungrouped: one at a time');
  // Group again with the shortcut, ungroup with Ctrl+Shift+G, undo and redo.
  await key(page, 'ControlOrMeta+a');
  await key(page, 'ControlOrMeta+g');
  await page.waitForFunction(() => window.__quickwb.store.elements.every((e) => e.group !== undefined));
  await key(page, 'ControlOrMeta+Shift+g');
  await page.waitForFunction(() => window.__quickwb.store.elements.every((e) => e.group === undefined));
  await key(page, 'ControlOrMeta+z');
  await page.waitForFunction(() => window.__quickwb.store.elements.every((e) => e.group !== undefined));
  await key(page, 'ControlOrMeta+Shift+z');
  await page.waitForFunction(() => window.__quickwb.store.elements.every((e) => e.group === undefined));
});

test('solve: a typed question with nothing selected is pictured from what is in view, and the answer is laid out in view', async ({ page }) => {
  const api = await mockClaude(page, { result: { problem: 'Solve 2x + 3 = 11 for x', steps: [], answer: 'x = 4', graphs: [], diagrams: [] } });
  await giveKey(page);
  const q = await typeText(page, 520, 320, '2x + 3 = 11');
  await key(page, 's');
  const question = solveQuestion(page);
  await question.fill('Is this right?');
  await question.press('Enter');
  await toast(page, 'Solved.');
  await waitSolveIdle(page);
  assert.equal(api.requests.length, 1);
  const { content } = api.requests[0].body.messages[0];
  assert.deepEqual(content.map((c) => c.type), ['image', 'text'], 'a picture of the visible board goes along');
  const size = pngSize(sentImage(api.requests[0]));
  assert.ok(size.width > 100 && size.height > 50, `picture ${size.width} x ${size.height}`);
  assert.ok(content[1].text.includes('Is this right?'), content[1].text);
  const list = await els(page);
  assert.deepEqual(list[0], q, 'the question is untouched');
  assert.ok(list.length > 1 && list.every(finiteEl), 'the answer was added');
  // Laid out in view, not beside a highlight.
  const box = await boundsOf(page, list.slice(1).map((e) => e.id));
  const c = await cam(page);
  const a = await toScreen(page, box.x, box.y);
  assert.ok(a.x >= 0 && a.y >= 0 && a.x + box.w * c.z <= DESKTOP.width && a.y + box.h * c.z <= DESKTOP.height, 'the answer is in view');
  assert.equal(await tool(page), 'select');
});

test('solve settings: the quick switches save as flipped; effort, show work, graphs, thinking and custom instructions shape the request and the answer', async ({ page }) => {
  const api = await mockClaude(page, { result: { ...GRAPH_ANSWER, answer: 'Two roots' } });
  // Effort and instructions are set on the account page; they are in the account's settings here.
  await giveKey(page, SOLVE_KEY, { effort: 'low', instructions: 'Answer in French, please.' });
  await key(page, 's');
  await page.locator('.solve-settings-btn').click();
  const dlg = quickSettings(page);
  await dlg.waitFor();
  await dlg.getByLabel('Show work').uncheck();
  await dlg.getByLabel('Include graphs and diagrams').uncheck();
  await dlg.getByLabel('Show thinking').uncheck();
  // Each switch is written as it is flipped, with the rest of the settings kept.
  const writes = await page.evaluate(() => window.__solveWrites);
  assert.equal(writes.length, 3);
  assert.deepEqual(writes.at(-1), { apiKey: SOLVE_KEY, model: 'claude-opus-5-5', effort: 'low', instructions: 'Answer in French, please.', showWork: false, visuals: false, showThinking: false });
  await dlg.getByRole('button', { name: 'Done' }).click();
  await dlg.waitFor({ state: 'detached' });
  const question = solveQuestion(page);
  await question.fill('Graph y = x^2 - 4');
  await question.press('Enter');
  await toast(page, 'Solved.');
  await waitSolveIdle(page);
  const { body } = api.requests[0];
  assert.equal(body.output_config.effort, 'low');
  assert.equal(body.thinking.display, 'omitted');
  const system = JSON.stringify(body.system);
  assert.ok(system.includes('Answer in French, please.'), 'the instructions are sent');
  assert.ok(system.includes('turned graphs and diagrams off'), 'told to leave the graphs out');
  const answer = await els(page);
  // Text only (and the answer's box), whatever the model sent: no graph, no diagram shapes.
  assert.ok(answer.length > 0 && answer.every((e) => e.type === 'text' || (e.type === 'rect' && e.group)), `text only, whatever the model sent: ${answer.map((e) => e.type)}`);
  assert.equal(answer.filter((e) => e.type === 'rect').length, 1, 'one box, around the answer');
  assert.ok(answer.some((e) => e.text.includes('Two roots')), 'the answer');
  assert.ok(!answer.some((e) => e.text.includes('parabola meets')), 'no working');
});

test('solve writes on the picture: an annotation card beside the part it belongs to and a mark around it, one undo step', async ({ page }) => {
  // Positions are pixels of the picture the app sent: the mock reads its size from the request.
  const api = await mockClaude(page, (body) => {
    const { width: W, height: H } = pngSize(Buffer.from(body.messages[0].content.find((c) => c.type === 'image').source.data, 'base64'));
    return {
      result: {
        ...LINEAR_ANSWER,
        annotations: [{ text: 'x = 4 here', color: 'green', left: W * 0.3, top: H * 0.3, right: W * 0.7, bottom: H * 0.7, side: 'right' }],
        drawings: [{ kind: 'ellipse', frame: 'picture', points: [W * 0.1, H * 0.1, W * 0.9, H * 0.9], text: '', color: 'red', size: 'm' }],
      },
    };
  });
  await giveKey(page);
  const q = await typeText(page, 520, 320, '2x + 3 = 11');
  const region = await solveOver(page, [q.id], 40);
  await toast(page, 'Solved.');
  await waitSolveIdle(page);
  const schema = promptSchema(api.requests[0].body);
  assert.ok(schema.properties.annotations && schema.properties.drawings, 'writing on the picture is offered');
  const added = (await els(page)).slice(1);
  // The mark: an ellipse inside the highlighted picture, in the answer's red.
  const mark = added.find((e) => e.type === 'ellipse');
  assert.ok(mark, `an ellipse on the picture: ${added.map((e) => e.type)}`);
  const m = await boundsOf(page, [mark.id]);
  const inside = (b, r, tol) => b.x >= r.x - tol && b.y >= r.y - tol && b.x + b.w <= r.x + r.w + tol && b.y + b.h <= r.y + r.h + tol;
  assert.ok(inside(m, region, 4), `the mark is on the picture: ${JSON.stringify(m)} in ${JSON.stringify(region)}`);
  assert.ok(m.w > region.w * 0.6 && m.h > region.h * 0.6, 'and as large as asked');
  // The annotation: a grouped card (rect) and its text, near the question, not in the answer column.
  const label = added.find((e) => e.type === 'text' && e.text === 'x = 4 here');
  assert.ok(label?.group, 'the annotation text is grouped');
  const card = added.filter((e) => e.group === label.group);
  assert.deepEqual(card.map((e) => e.type).sort(), ['rect', 'text']);
  const a = await boundsOf(page, card.map((e) => e.id));
  const grown = { x: region.x - region.w, y: region.y - region.h, w: region.w * 3, h: region.h * 3 };
  assert.ok(rectsTouch(a, grown), `the card sits by the picture: ${JSON.stringify(a)} near ${JSON.stringify(region)}`);
  // The column is there as well.
  assert.ok(added.some((e) => e.type === 'text' && e.text === 'Answer: x = 4'));
  // One undo step takes all of it away.
  await key(page, 'ControlOrMeta+z');
  await waitCount(page, 1);
  assert.deepEqual((await els(page))[0], q);
});

test('solve finishes a line that ends in an equal sign: the value is written right after it in the size of the writing, and boxed below', async ({ page }) => {
  const api = await mockClaude(page, (body) => {
    const { width: W, height: H } = pngSize(Buffer.from(body.messages[0].content.find((c) => c.type === 'image').source.data, 'base64'));
    return {
      result: {
        problem: 'Work out 3 + 4',
        steps: [{ title: 'Add', text: 'The sum is$7$.', math: '3 + 4 = 7' }],
        answer: '$7$',
        // The model's box is rough, and it repeats the equal sign: the typed line decides where the value goes.
        annotations: [{ kind: 'result', text: '$= 7$', color: 'ink', left: W * 0.15, top: H * 0.2, right: W * 0.8, bottom: H * 0.8, side: 'right' }],
        drawings: [],
        graphs: [],
        diagrams: [],
      },
    };
  });
  await giveKey(page);
  const q = await typeText(page, 520, 320, '3 + 4 =');
  await solveOver(page, [q.id], 40);
  await toast(page, 'Solved.');
  await waitSolveIdle(page);
  const kind = promptSchema(api.requests[0].body).properties.annotations.items.properties.kind;
  assert.deepEqual(kind.enum, ['note', 'result', 'correct', 'incorrect'], 'the reply format offers a result after an equal sign');
  const added = (await els(page)).slice(1);
  const written = added.find((e) => e.type === 'text' && e.text === '$7$' && !e.group);
  assert.ok(written, `the value alone, as text of its own: ${JSON.stringify(added.filter((e) => e.type === 'text').map((e) => e.text))}`);
  assert.equal(written.style.fontSize, q.style.fontSize, 'in the size of the typed line');
  const gap = written.x - (q.x + q.w);
  assert.ok(gap > 0 && gap < q.style.fontSize, `straight after the equal sign: ${gap}`);
  assert.ok(Math.abs(written.y + written.h / 2 - (q.y + q.h / 2)) < 1, 'on the same line');
  assert.ok(!added.some((e) => e.type === 'rect' && e.group && e.group === written.group), 'not on a card');
  // The boxed answer is still under the work, and a word written against a formula got its space back.
  assert.ok(added.some((e) => e.type === 'text' && e.text === 'Answer: $7$'));
  assert.ok(added.some((e) => e.type === 'text' && e.text === 'The sum is $7$.'));
  // One undo step takes all of it away.
  await key(page, 'ControlOrMeta+z');
  await waitCount(page, 1);
  assert.deepEqual((await els(page))[0], q);
});

test('solve grades like a marked paper: a green check or a red cross right after each item, all one size, and the correction beside the cross', async ({ page }) => {
  /** The typed statements, set once they are on the board. */
  let items = [];
  let area = null;
  const api = await mockClaude(page, (body) => {
    const { width: W, height: H } = pngSize(Buffer.from(body.messages[0].content.find((c) => c.type === 'image').source.data, 'base64'));
    // Each item's box in picture pixels, a little loose (as a model's estimate is).
    const box = (e) => ({
      left: ((e.x - area.x) / area.w) * W - 6,
      top: ((e.y - area.y) / area.h) * H - 4,
      right: ((e.x + e.w - area.x) / area.w) * W + 6,
      bottom: ((e.y + e.h - area.y) / area.h) * H + 4,
    });
    return {
      result: {
        problem: 'Grade the four statements.',
        steps: [{ title: 'The mistake', text: 'A constant has derivative$0$.', math: '' }],
        answer: '3 of 4 correct',
        annotations: [
          { kind: 'correct', text: '', color: 'green', side: 'left', ...box(items[0]) },
          // A verdict said in words, as older replies did: it is still drawn as the mark.
          { kind: 'note', text: 'correct', color: 'green', side: 'bottom', ...box(items[1]) },
          { kind: 'incorrect', text: 'Incorrect: should be $0$', color: 'red', side: 'top', ...box(items[2]) },
          { kind: 'correct', text: 'correct', color: 'green', side: 'right', ...box(items[3]) },
        ],
        drawings: [],
        graphs: [],
        diagrams: [],
      },
    };
  });
  await giveKey(page);
  items = [await typeText(page, 420, 260, '2 + 2 = 4'), await typeText(page, 420, 330, '3 + 3 = 6'), await typeText(page, 660, 260, '5 - 5 = 5'), await typeText(page, 660, 330, '4 + 1 = 5')];
  area = await solveOver(page, items.map((e) => e.id), 40);
  await toast(page, 'Solved.');
  await waitSolveIdle(page);
  assert.match(JSON.stringify(api.requests[0].body.system), /give every graded item exactly one annotation of kind/, 'the model is told how to grade');
  const added = (await els(page)).slice(items.length);
  const strokes = added.filter((e) => e.type === 'line' && e.group);
  const groups = [...new Set(strokes.map((e) => e.group))].map((g) => strokes.filter((e) => e.group === g));
  assert.equal(groups.length, 4, `one mark per item: ${JSON.stringify(added.map((e) => e.type))}`);
  const marks = groups.map((g) => {
    assert.equal(g.length, 2, 'a mark is two strokes');
    const x = Math.min(...g.map((e) => e.x));
    const y = Math.min(...g.map((e) => e.y));
    return { x, y, w: Math.max(...g.map((e) => e.x + e.w)) - x, h: Math.max(...g.map((e) => e.y + e.h)) - y, color: g[0].style.stroke };
  });
  assert.deepEqual(marks.map((m) => m.color), ['#2f9e44', '#2f9e44', '#e03131', '#2f9e44'], 'green checks, one red cross');
  for (const [i, m] of marks.entries()) {
    const it = items[i];
    assert.ok(m.x > it.x + it.w && m.x - (it.x + it.w) < 60, `mark ${i} stands right after its item: ${m.x - (it.x + it.w)}`);
    assert.ok(Math.abs(m.y + m.h / 2 - (it.y + it.h / 2)) < it.h / 2, `mark ${i} is level with its item`);
    assert.ok(Math.abs(m.h - marks[0].h) < 6, 'one size for every mark');
    for (const other of items) assert.ok(m.x >= other.x + other.w || m.x + m.w <= other.x || m.y >= other.y + other.h || m.y + m.h <= other.y, `mark ${i} is clear of the writing`);
  }
  // The marks of a column stand in one line.
  const mid = marks.map((m) => m.x + m.w / 2);
  assert.ok(Math.abs(mid[0] - mid[1]) < 1.5 && Math.abs(mid[2] - mid[3]) < 1.5, `columns: ${mid.map(Math.round)}`);
  // The correction is plain red text after the cross: no card, and no "Incorrect:" in front.
  const fix = added.find((e) => e.type === 'text' && e.text === 'should be $0$');
  assert.ok(fix, `the correction: ${JSON.stringify(added.filter((e) => e.type === 'text').map((e) => e.text))}`);
  assert.equal(fix.style.stroke, '#e03131');
  assert.ok(!fix.group && fix.x > marks[2].x + marks[2].w, 'after the cross, not on a card');
  assert.ok(!added.some((e) => e.type === 'text' && /^(in)?correct$/i.test(e.text)), 'no verdict is written in words');
  assert.ok(added.some((e) => e.type === 'text' && e.text === 'Answer: 3 of 4 correct'));
  // One undo step takes all of it away.
  await key(page, 'ControlOrMeta+z');
  await waitCount(page, items.length);
});

test('a right-click between the strokes of selected handwriting keeps the selection; outside its frame it clears it', async ({ page }) => {
  await useTool(page, 'p', 'pen');
  await drag(page, 420, 340, 480, 400);
  await drag(page, 620, 340, 680, 400);
  await waitCount(page, 2);
  await useTool(page, 'v', 'select');
  await drag(page, 380, 300, 720, 440);
  assert.equal((await selection(page)).length, 2);
  // Between the two strokes: on neither of them, but inside the frame drawn around both.
  await page.mouse.click(550, 370, { button: 'right' });
  const cm = page.getByRole('menu');
  await cm.waitFor();
  assert.equal((await selection(page)).length, 2, 'the selection is kept');
  assert.equal(await cm.getByRole('menuitem', { name: /Copy/ }).count(), 1, 'the menu is about the selection');
  assert.equal(await cm.getByRole('menuitem', { name: /Turn handwriting into LaTeX/ }).count(), 1);
  await key(page, 'Escape');
  await cm.waitFor({ state: 'detached' });
  assert.equal((await selection(page)).length, 2, 'closing the menu leaves it alone');
  // Outside the frame, on empty board: the selection goes.
  await page.mouse.click(900, 600, { button: 'right' });
  await page.getByRole('menu').waitFor();
  assert.equal((await selection(page)).length, 0);
  assert.equal(await page.getByRole('menu').getByRole('menuitem', { name: /Copy/ }).count(), 0);
});

test('solve changes and removes what is on the board when asked: a typed line by its handle, handwriting by its box; one undo step', async ({ page }) => {
  let ink = null;
  let area = null;
  const api = await mockClaude(page, (body) => {
    const content = body.messages[0].content;
    const { width: W, height: H } = pngSize(Buffer.from(content.find((c) => c.type === 'image').source.data, 'base64'));
    const told = content.find((c) => c.type === 'text').text;
    const handleOf = (text) => told.split('\n').find((line) => line.endsWith(JSON.stringify(text))).split(' ')[0];
    return {
      result: {
        problem: '',
        steps: [],
        answer: '',
        annotations: [],
        edits: [
          { action: 'update', element: handleOf('2 + 2 = 5'), left: 0, top: 0, right: 0, bottom: 0, text: '2 + 2 = 4', color: 'green', dx: 0, dy: 0 },
          { action: 'delete', element: handleOf('scratch'), left: 0, top: 0, right: 0, bottom: 0, text: '', color: 'keep', dx: 0, dy: 0 },
          // Handwriting has no handle: a box around it, in pixels of the picture.
          {
            action: 'delete',
            element: '',
            left: ((ink.x - area.x) / area.w) * W - 6,
            top: ((ink.y - area.y) / area.h) * H - 6,
            right: ((ink.x + ink.w - area.x) / area.w) * W + 6,
            bottom: ((ink.y + ink.h - area.y) / area.h) * H + 6,
            text: '',
            color: 'keep',
            dx: 0,
            dy: 0,
          },
        ],
        drawings: [],
        graphs: [],
        diagrams: [],
      },
    };
  });
  await giveKey(page);
  const sum = await typeText(page, 420, 260, '2 + 2 = 5');
  const scratch = await typeText(page, 420, 330, 'scratch');
  await useTool(page, 'p', 'pen');
  await drag(page, 640, 280, 700, 320);
  await waitCount(page, 3);
  const pen = (await els(page)).at(-1);
  ink = await boundsOf(page, [pen.id]);
  area = await solveOver(page, [sum.id, scratch.id, pen.id], 40);
  await toast(page, 'Changed 1 element and removed 2 elements.');
  await waitSolveIdle(page);

  const { system, messages } = api.requests[0].body;
  assert.match(JSON.stringify(system), /Changing the board/, 'the model is told it may change the board');
  const told = messages[0].content.find((c) => c.type === 'text').text;
  assert.match(told, /Elements in the picture that "edits" can name/);
  assert.match(told, /e\d+ text \[\d+, \d+, \d+, \d+\] "scratch"/, told);
  assert.ok(!/pen stroke/.test(told), 'handwriting is not listed');

  const after = await els(page);
  assert.deepEqual(after.map((e) => e.id), [sum.id], 'the scratch line and the stroke are gone, and nothing was added');
  assert.equal(after[0].text, '2 + 2 = 4');
  assert.equal(after[0].style.stroke, '#2f9e44');
  // All of it is one undo step.
  await key(page, 'ControlOrMeta+z');
  await waitCount(page, 3);
  const back = await els(page);
  assert.equal(back.find((e) => e.id === sum.id).text, '2 + 2 = 5');
  assert.equal(back.find((e) => e.id === sum.id).style.stroke, sum.style.stroke);
});

test('handwriting to LaTeX: pen strokes are read by the (mocked) model and replaced by one formula; undo brings the strokes back', async ({ page }) => {
  const api = await mockClaude(page, { result: { latex: 'x^2 + 1', confident: true } });
  await giveKey(page);
  await useTool(page, 'p', 'pen');
  await drag(page, 500, 400, 560, 340);
  await drag(page, 500, 340, 560, 400);
  await drag(page, 600, 380, 640, 380);
  await waitCount(page, 3);
  const strokes = await els(page);
  assert.ok(strokes.every((e) => e.type === 'path'));
  const ink = await boundsOf(page, strokes.map((e) => e.id));
  await useTool(page, 'v', 'select');
  await drag(page, 460, 300, 700, 440);
  assert.equal((await selection(page)).length, 3);
  // The user gave the entry a key of their own (it has none by default).
  await page.evaluate(() => {
    localStorage.setItem('quickwb.keymap', JSON.stringify({ bindings: { handwritingToLatex: ['Alt+Shift+1'] } }));
    window.dispatchEvent(new StorageEvent('storage', { key: 'quickwb.keymap' }));
  });
  await page.mouse.click(530, 370, { button: 'right' });
  const cm = page.getByRole('menu');
  await cm.waitFor();
  // Every label of the context menu is shown whole, the longest one beside a shortcut of the user's own too.
  assert.ok((await cm.getByRole('menuitem', { name: 'Turn handwriting into LaTeX' }).locator('.menu-kbd').count()) === 1, 'the entry shows its shortcut');
  const cut = await cm.locator('.menu-label').evaluateAll((labels) => labels.filter((l) => l.scrollWidth > l.clientWidth + 1).map((l) => l.textContent));
  assert.deepEqual(cut, [], 'no label of the context menu is cut off');
  await cm.getByRole('menuitem', { name: 'Turn handwriting into LaTeX' }).click();
  await toast(page, 'Turned into LaTeX.');
  await waitCount(page, 1);
  // One request: the strokes alone as a picture, structured output { latex, confident }.
  assert.equal(api.requests.length, 1);
  const { body } = api.requests[0];
  assert.deepEqual(Object.keys(body.output_config.format.schema.properties).sort(), ['confident', 'latex']);
  assert.equal(body.messages[0].content.filter((c) => c.type === 'image').length, 1);
  assert.equal(sentKey(api.requests[0]), SOLVE_KEY);
  const [formula] = await els(page);
  assert.equal(formula.type, 'text');
  assert.match(formula.text, /x\^2 \+ 1/);
  assert.equal(formula.stroke, strokes[0].stroke, 'in the ink colour');
  approx(formula.x, ink.x, 1, 'left edge on the ink');
  assert.deepEqual(await selection(page), [formula.id], 'the formula is selected');
  // One undo step: the strokes come back as they were.
  await key(page, 'ControlOrMeta+z');
  await waitCount(page, 3);
  assert.deepEqual(await els(page), strokes);
});

test('the style panel turns handwriting into LaTeX where Lock is otherwise; Lock is back when it cannot', async ({ page }) => {
  const api = await mockClaude(page, { result: { latex: 'x^2 + 1', confident: true } });
  const panel = page.locator('#style-panel');
  const latex = panel.getByRole('button', { name: 'Turn handwriting into LaTeX' });
  const lock = panel.getByRole('button', { name: 'Lock' });
  const shows = async (one, other, what) => {
    await one.waitFor();
    assert.equal(await other.count(), 0, what);
  };
  await drawRect(page, 800, 300, 900, 360);
  await useTool(page, 'p', 'pen');
  await drag(page, 500, 400, 560, 340);
  await useTool(page, 'v', 'select');
  await drag(page, 460, 300, 700, 440);
  assert.equal((await selection(page)).length, 1);
  await shows(lock, latex, 'no key yet');
  await giveKey(page);
  await shows(latex, lock, 'writing is selected');
  await key(page, 'ControlOrMeta+a');
  assert.equal((await selection(page)).length, 2);
  await shows(latex, lock, 'writing and a shape');
  assert.equal(await panel.getByRole('button', { name: 'Group' }).count(), 1, 'two elements of one style can be grouped');
  await page.mouse.click(800, 330);
  await shows(lock, latex, 'a shape alone');
  await drag(page, 460, 300, 700, 440);
  await latex.click();
  await toast(page, 'Turned into LaTeX.');
  assert.equal(api.requests.length, 1);
  await shows(lock, latex, 'a formula is no handwriting');
});

/** What a stylus sends to the board: points [x, y, pressure], tilt in degrees. */
async function stylus(page, points, { button = 0, buttons = 1, tiltX = 0, tiltY = 0 } = {}) {
  await page.evaluate(
    ({ points, button, buttons, tiltX, tiltY }) => {
      const board = document.querySelector('#board');
      const send = (type, [x, y, pressure], more) =>
        board.dispatchEvent(new PointerEvent(type, { bubbles: true, cancelable: true, isPrimary: true, pointerId: 77, pointerType: 'pen', clientX: x, clientY: y, pressure, tiltX, tiltY, ...more }));
      send('pointermove', [points[0][0], points[0][1], 0], { button: -1, buttons: 0 });
      send('pointerdown', points[0], { button, buttons });
      for (const p of points.slice(1)) send('pointermove', p, { button: -1, buttons });
      send('pointerup', [...points[points.length - 1].slice(0, 2), 0], { button, buttons: 0 });
    },
    { points, button, buttons, tiltX, tiltY },
  );
}

test('a stylus: the pencil follows its pressure, the pen does not; its eraser end erases, or pans when that is a held button', async ({ page }) => {
  const stroke = (y, pressure) => Array.from({ length: 41 }, (_, i) => [300 + i * 10, y + 10 * Math.sin(i / 4), pressure]);
  await page.locator('.toolbar button[aria-label^="Pens"]').click();
  await page.locator('.flyout button[aria-label="Pencil"]').click();
  assert.equal(await tool(page), 'pencil');
  assert.equal(await page.locator('#board').evaluate((c) => c.style.cursor), 'crosshair');
  await stylus(page, stroke(300, 0.1));
  await stylus(page, stroke(400, 1));
  await useTool(page, 'p', 'pen');
  await stylus(page, stroke(500, 1));
  await waitCount(page, 3);
  const middles = await page.evaluate(() => window.__quickwb.store.elements.map((e) => (e.widths ? e.widths[e.widths.length >> 1] : null)));
  assert.ok(middles[0] < 0.7 && middles[1] > 1.5, `the widths follow the pressure: ${middles}`);
  assert.equal(middles[2], null, 'the pen draws an even line');

  // Turned around: the eraser, whatever the tool.
  const eraser = { button: 5, buttons: 32 };
  await stylus(page, [[500, 440, 0.5], [500, 560, 0.5]], eraser);
  await waitCount(page, 2);
  assert.equal(await tool(page), 'pen');
  // A pen whose button sent Space: held before it comes near, it looks like the eraser and pans.
  await page.evaluate(() =>
    document.querySelector('#board').dispatchEvent(new PointerEvent('pointermove', { bubbles: true, pointerId: 77, pointerType: 'pen', clientX: 600, clientY: 600, button: -1, buttons: 0 })),
  );
  await key(page, 'Space');
  const before = await cam(page);
  await stylus(page, [[500, 340, 0.5], [500, 300, 0.5], [540, 300, 0.5]], eraser);
  const after = await cam(page);
  approx(before.x - after.x, 40, 0.01, 'panned sideways');
  approx(after.y - before.y, 40, 0.01, 'panned up');
  assert.equal(await count(page), 2, 'nothing erased or drawn');
});

async function main() {
  await rm(OUT, { recursive: true, force: true });
  await mkdir(OUT, { recursive: true });
  // Every page load asks the account server for the session, which opens its database.
  const dataDir = await mkdtemp(path.join(tmpdir(), 'quickwb-e2e-'));
  process.env.QUICKWB_DATA_DIR = dataDir;
  const port = await freePort();
  const server = await createServer({
    root: ROOT,
    logLevel: 'error',
    // No HMR or file watching: edits to the sources while the suite runs must not reload pages mid-test.
    server: { port, strictPort: true, host: '127.0.0.1', hmr: false, watch: null },
  });
  await server.listen();
  baseUrl = `http://127.0.0.1:${port}/`;
  browser = await chromium.launch();
  let passed = 0;
  let failed = 0;
  try {
    for (const t of tests) {
      if (filter && !t.name.includes(filter)) continue;
      if (process.env.E2E_ONLY === 'accounts') continue;
      const started = Date.now();
      let env = null;
      try {
        env = await open(t.opts);
        await t.fn(env);
        if (env.errors.length > 0) throw new Error(`console errors:\n  ${env.errors.join('\n  ')}`);
        passed++;
        console.log(`PASS  ${t.name}  (${Date.now() - started} ms)`);
      } catch (err) {
        failed++;
        console.log(`FAIL  ${t.name}\n      ${String(err?.stack ?? err).split('\n').slice(0, 6).join('\n      ')}`);
        if (env) {
          const file = path.join(OUT, `${t.name.replace(/[^a-z0-9]+/gi, '-').toLowerCase()}.png`);
          await env.page.screenshot({ path: file }).catch(() => {});
          console.log(`      screenshot: ${path.relative(ROOT, file)}`);
        }
      } finally {
        await env?.ctx.close().catch(() => {});
      }
    }
  } finally {
    await browser.close();
    await server.close();
    await rm(dataDir, { recursive: true, force: true });
  }
  if (process.env.E2E_ONLY !== 'local') {
    for (const suite of [runAccountTests, runCollabTests]) {
      const result = await suite(filter);
      passed += result.passed;
      failed += result.failed;
    }
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
}

await main();
