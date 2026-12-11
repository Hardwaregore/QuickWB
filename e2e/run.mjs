// End-to-end suite: starts the Vite dev server, drives the app with Playwright
// through real input (clicks, drags, keys, wheel, file chooser, downloads) and
// prints one PASS/FAIL line per test. Exits non-zero on any failure.
// Usage: npm run e2e  [-- <substring filter>]
import { chromium } from 'playwright';
import { createServer } from 'vite';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import net from 'node:net';
import assert from 'node:assert/strict';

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

/** Fresh browser context (= empty IndexedDB) with the app booted. */
async function open(opts = {}) {
  const ctx = await browser.newContext({
    viewport: opts.viewport ?? (opts.mobile ? MOBILE : DESKTOP),
    hasTouch: !!opts.mobile,
    isMobile: !!opts.mobile,
    acceptDownloads: true,
    deviceScaleFactor: 1,
  });
  const page = await ctx.newPage();
  page.__choosers = [];
  page.on('filechooser', (fc) => {
    const next = page.__choosers.shift();
    if (next) next(fc);
    else void fc.setFiles([]);
  });
  const errors = [];
  watchErrors(page, errors);
  await page.goto(baseUrl);
  await ready(page);
  return { ctx, page, errors };
}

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

async function startExport(page) {
  await page.locator('.export-btn').click();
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
  ['pen', 'p', 'Pen'],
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
  await key(page, 'Control+d');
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
  await key(page, 'Control+c');
  await key(page, 'Control+v');
  await waitCount(page, 2);
  const pasted = (await els(page))[1];
  assert.notEqual(pasted.id, r.id);
  approx(pasted.w, r.w, 0.01, 'pasted size');
  // Pasted centred on the pointer.
  approx(pasted.x + pasted.w / 2, 1000, 2, 'pasted at pointer x');
  approx(pasted.y + pasted.h / 2, 600, 2, 'pasted at pointer y');
  assert.deepEqual(await selection(page), [pasted.id]);
  await key(page, 'Control+x');
  await waitCount(page, 1);
  await key(page, 'Control+v');
  await waitCount(page, 2);
});

test('undo / redo step counts', async ({ page }) => {
  await drawRect(page, 500, 300, 600, 400);
  await drawRect(page, 650, 300, 750, 400);
  await drawRect(page, 800, 300, 900, 400);
  await drag(page, 820, 300, 820, 500); // move the last one: 4th step
  const moved = (await els(page))[2];
  approx(moved.y, 500, 1, 'moved');
  await key(page, 'Control+z');
  approx((await els(page))[2].y, 300, 0.5, 'move undone');
  await key(page, 'Control+z');
  await key(page, 'Control+z');
  await waitCount(page, 1);
  await key(page, 'Control+z');
  await waitCount(page, 0);
  assert.equal(await page.locator('button[aria-label="Undo"]').isDisabled(), true);
  await key(page, 'Control+Shift+z');
  await waitCount(page, 1);
  await key(page, 'Control+y');
  await waitCount(page, 2);
  await page.locator('button[aria-label="Redo"]').click();
  await waitCount(page, 3);
  await page.locator('button[aria-label="Redo"]').click();
  approx((await els(page))[2].y, 500, 0.5, 'move redone');
  assert.equal(await page.locator('button[aria-label="Redo"]').isDisabled(), true);
  await page.locator('button[aria-label="Undo"]').click();
  approx((await els(page))[2].y, 300, 0.5, 'undo button');
  // Undo in the middle of a drag cancels only the drag.
  await drag(page, 820, 300, 820, 450, { after: () => key(page, 'Control+z') });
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
  await key(page, 'Control+z');
  await waitCount(page, 0);
  await key(page, 'Control+Shift+z');
  await waitCount(page, 1);
  // Re-edit with a double-click.
  t = (await els(page))[0];
  await page.mouse.dblclick(t.x + 10, t.y + 10);
  await waitEditing(page);
  await key(page, 'Control+a');
  await page.keyboard.type('Edited');
  await key(page, 'Control+Enter');
  await waitNotEditing(page);
  assert.equal((await els(page))[0].text, 'Edited');
  // Enter on a selection edits it too; clearing the text removes the element.
  await page.mouse.click(t.x + 10, t.y + 10);
  await key(page, 'Enter');
  await waitEditing(page);
  await key(page, 'Control+a');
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
  await key(page, 'Control+z');
  await waitCount(page, 3);
});

test('pan with wheel, space-drag and hand tool', async ({ page }) => {
  await page.mouse.move(700, 450);
  await page.mouse.wheel(0, 100);
  await page.waitForFunction(() => window.__quickwb.store.camera.y > 0);
  let c = await cam(page);
  approx(c.y, 100, 1, 'wheel pan y');
  assert.equal(c.z, 1);
  await page.mouse.wheel(80, 0);
  await page.waitForFunction(() => window.__quickwb.store.camera.x > 0);
  approx((await cam(page)).x, 80, 1, 'wheel pan x');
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
  await key(page, 'Control+0');
  assert.equal((await cam(page)).z, 1);
  await key(page, 'Control+Equal');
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
  await key(page, 'Control+z');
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
  await page.mouse.wheel(0, 120);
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
  await chooseFiles(page, () => key(page, 'Control+o'), [file]);
  await waitCount(page, before.length);
  assert.deepEqual(await els(page), before);
  const img = (await els(page)).find((e) => e.type === 'image');
  assert.ok(await page.evaluate((id) => window.__quickwb.store.assets.get(id)?.blob.size > 0, img.assetId), 'asset restored');
  // Opening over a non-empty board asks first; cancelling keeps the board.
  await chooseFiles(page, () => key(page, 'Control+o'), [file]);
  const dlg = page.getByRole('dialog');
  await dlg.waitFor();
  await dlg.getByRole('button', { name: 'Cancel' }).click();
  await dlg.waitFor({ state: 'detached' });
  assert.equal(await count(page), before.length);
  // A broken file shows an error toast and changes nothing.
  const bad = path.join(OUT, 'broken.qwb');
  await writeFile(bad, 'not a board');
  await chooseFiles(page, () => key(page, 'Control+o'), [bad]);
  await page.locator('.toast').first().waitFor();
  assert.equal(await count(page), before.length);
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
  await key(page, 'Control+e');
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
  await page.locator('.toolbar button[aria-label="Pen"]').tap();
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
  await page.locator('.export-btn').tap();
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
  await key(page, 'Control+z');
  await waitCount(page, 1);
  assert.equal(await tool(page), 'pen');
  assert.deepEqual(await selection(page), [], 'no selection in the pen tool after undo');
  await key(page, 'Control+z');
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
  await key(page, 'Control+Shift+L');
  await page.waitForFunction(() => window.__quickwb.store.elements[0].locked === true);
  await until(async () => (await savedBoard(page))?.document.elements[0]?.locked === true);
  await reload(page);
  assert.equal((await els(page))[0].locked, true, 'lock persisted');
});

test('keyboard only: lock with Mod+Shift+L, then Unlock all from Shift+F10 and from the main menu', async ({ page }) => {
  const r = await drawRect(page, 500, 300, 700, 420);
  await key(page, 'Control+Shift+L');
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
  await key(page, 'Control+Shift+L');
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
  const slider = page.locator('.style-panel input[type=range]');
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
  await b.goto(baseUrl);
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
  await b.goto(baseUrl);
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
  await drag(page, 60, 150, 220, 300);
  await waitCount(page, 1);
  await page.locator('.export-btn').tap();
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
  await key(page, 'Control+z');
  await waitCount(page, 0);
  await hint.waitFor({ state: 'visible' });
  await startExport(page);
  await hint.waitFor({ state: 'hidden' });
  await key(page, 'Escape');
  await hint.waitFor({ state: 'visible' });
});

test('space-drag pans after clicking a toolbar or zoom button with the mouse', async ({ page }) => {
  for (const sel of ['.toolbar button[aria-label="Pen"]', '.toolbar button[aria-label="Select"]', '.zoom-cluster button[aria-label="Zoom in"]']) {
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
  await page.locator('.toolbar button[aria-label="Pen"]').focus();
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

// ==================================================================== runner
async function main() {
  await rm(OUT, { recursive: true, force: true });
  await mkdir(OUT, { recursive: true });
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
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
}

await main();
