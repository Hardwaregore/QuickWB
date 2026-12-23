// Shared harness of the account suites (accounts.mjs, collab.mjs): a real
// server with a throwaway data directory per test, browser contexts that act
// as devices, the app's common gestures, and the runner.
//
// By default the production server is tested ("vite build", then
// server/main.ts), so a Content-Security-Policy violation or a wrong MIME type
// fails the test; E2E_SERVER=dev uses the Vite dev server instead.
//
// Nothing here may reach the real Claude API: every server is started with
// QUICKWB_AI_UPSTREAM pointing at a closed local port unless a test gives it
// a fake upstream, and every browser context aborts requests to
// api.anthropic.com unless the page mocks them (page routes win over context
// routes).
import { chromium } from 'playwright';
import { build, createServer } from 'vite';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import net from 'node:net';
import assert from 'node:assert/strict';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const OUT = path.join(ROOT, 'e2e', 'out');
export const DEV = process.env.E2E_SERVER === 'dev';
export const DESKTOP = { width: 1440, height: 900 };
export const PASSWORD = 'correct horse battery';
/** A name that resolves to the server but is no secure context (only localhost and https are). */
export const LAN_HOST = 'quickwb.lan';
/** Made up: never a real key. */
export const KEY = 'sk-ant-api03-quickwb-e2e-accounts-0123456789abcdefghijklmnopqrstuvwxyz-AA';
/** Where the server's pooled-key requests go when a test gives no fake upstream: nothing listens there. */
const NO_UPSTREAM = 'http://127.0.0.1:9';

// ------------------------------------------------------------------ server
export function freePort() {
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

/**
 * A server over `dataDir` that can be stopped and started again on the same
 * port. `extraEnv` is added to its environment (QUICKWB_SIGNUP, a fake
 * QUICKWB_AI_UPSTREAM, ...).
 */
export async function testServer(dataDir, extraEnv = {}) {
  const port = await freePort();
  const env = { QUICKWB_AI_UPSTREAM: NO_UPSTREAM, ...extraEnv, QUICKWB_DATA_DIR: dataDir };
  let child = null;
  let vite = null;
  let log = '';
  let saved = null;
  const start = async () => {
    if (DEV) {
      // The plugin reads process.env when the first /api/ request comes.
      saved = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
      Object.assign(process.env, env);
      vite = await createServer({
        root: ROOT,
        logLevel: 'error',
        server: { port, strictPort: true, host: '127.0.0.1', hmr: false, watch: null, allowedHosts: [LAN_HOST] },
      });
      await vite.listen();
      return;
    }
    child = spawn(process.execPath, ['--experimental-strip-types', 'server/main.ts'], {
      cwd: ROOT,
      env: { ...process.env, ...env, PORT: String(port), HOST: '127.0.0.1' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    await new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error(`the server did not start:\n${log}`)), 20000);
      const read = (b) => {
        log += b;
        if (log.includes('listening on')) {
          clearTimeout(t);
          resolve();
        }
      };
      log = '';
      child.stdout.on('data', read);
      child.stderr.on('data', read);
      child.once('exit', (code) => reject(new Error(`the server exited with ${code}:\n${log}`)));
    });
  };
  const stop = async () => {
    if (vite) {
      await vite.close();
      vite = null;
      for (const [k, v] of Object.entries(saved ?? {})) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
    if (child && child.exitCode === null) {
      const gone = new Promise((r) => child.once('exit', r));
      child.kill('SIGTERM');
      await gone;
    }
    child = null;
  };
  await start();
  return { port, url: `http://127.0.0.1:${port}/`, lanUrl: `http://${LAN_HOST}:${port}/`, start, stop, log: () => log };
}

/**
 * The account API from Node, with its own cookie jar: for setting up what a
 * test is not about and for checking what the server holds. `auth` is an
 * access token for Bearer requests.
 */
export function nodeApi(base, { auth } = {}) {
  let cookie = '';
  const call = async (method, p, body, headers = {}) => {
    const raw = body instanceof Uint8Array || Buffer.isBuffer(body);
    const r = await fetch(new URL(p.replace(/^\//, ''), base), {
      method,
      headers: {
        ...(auth ? { authorization: `Bearer ${auth}` } : { 'x-quickwb': '1' }),
        ...(cookie && !auth ? { cookie } : {}),
        ...(body !== undefined && !raw ? { 'content-type': 'application/json' } : {}),
        ...headers,
      },
      body: body === undefined ? undefined : raw ? body : JSON.stringify(body),
    });
    const set = r.headers.getSetCookie?.() ?? [];
    if (set.length > 0) cookie = set.map((c) => c.split(';')[0]).join('; ');
    const type = r.headers.get('content-type') ?? '';
    const data = type.includes('json') ? await r.json() : type.startsWith('text/') ? await r.text() : Buffer.from(await r.arrayBuffer());
    return { status: r.status, data, headers: r.headers };
  };
  /** As `call`, but anything but a 2xx throws. */
  const ok = async (method, p, body, headers) => {
    const r = await call(method, p, body, headers);
    if (r.status < 200 || r.status > 299) throw new Error(`${method} ${p} answered ${r.status}: ${JSON.stringify(r.data).slice(0, 300)}`);
    return r.data;
  };
  return {
    call,
    ok,
    get: (p) => ok('GET', p),
    post: (p, body) => ok('POST', p, body),
    put: (p, body) => ok('PUT', p, body),
    patch: (p, body) => ok('PATCH', p, body),
    del: (p) => ok('DELETE', p),
    register: (username, password = PASSWORD) => ok('POST', '/api/register', { username, password }),
    login: (username, password = PASSWORD) => ok('POST', '/api/login', { username, password }),
    get cookie() {
      return cookie;
    },
  };
}

// ------------------------------------------------------------------ pages
/**
 * A fresh browser context (= another device) with the app booted on its board
 * (`#board`; without a hash a first visit shows the home page). The first-visit
 * sign-in question is marked as already asked, unless `firstVisit`: then the
 * context is a browser that never saw the app, at the plain address. Console
 * errors, uncaught exceptions and CSP violations are collected; `allow` lists
 * the errors a test provokes on purpose. `hash` opens another address than
 * #board (and waits for any view).
 */
export async function device(env, { viewport = DESKTOP, mobile = false, url = env.server.url, ready = true, firstVisit = false, hash = null } = {}) {
  const ctx = await env.browser.newContext({
    viewport,
    hasTouch: mobile,
    isMobile: mobile,
    acceptDownloads: true,
    deviceScaleFactor: 1,
  });
  env.contexts.push(ctx);
  // The real API is never reached: a page that means to talk to it mocks it.
  await ctx.route('https://api.anthropic.com/**', (route) => {
    env.errors.push(`unmocked request to ${route.request().url()}`);
    return route.abort();
  });
  await ctx.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: new URL(url).origin }).catch(() => {});
  await ctx.addInitScript(() => {
    document.addEventListener('securitypolicyviolation', (e) => {
      console.error(`CSP violation: ${e.violatedDirective} ${e.blockedURI}`);
    });
  });
  if (!firstVisit) {
    await ctx.addInitScript(() => {
      try {
        localStorage.setItem('quickwb.signin-prompted', '1');
      } catch {
        // about:blank has no storage.
      }
    });
  }
  const page = await ctx.newPage();
  watch(env, page);
  await page.goto(firstVisit ? url : `${url}${hash ?? '#board'}`);
  if (ready) await (firstVisit || hash ? anyViewReady(page) : appReady(page));
  return page;
}

/** Collect the errors of another page of a context (and let file choosers be answered). */
export function watch(env, page) {
  page.__choosers = [];
  page.on('filechooser', (fc) => {
    const next = page.__choosers.shift();
    if (next) next(fc);
    else void fc.setFiles([]);
  });
  page.on('console', (m) => {
    if (m.type() === 'error' || /Content Security Policy/i.test(m.text())) env.errors.push(`console: ${m.text()}`);
  });
  page.on('pageerror', (e) => env.errors.push(`pageerror: ${e.message}`));
  return page;
}

/** A board is up. */
export const appReady = (page) =>
  page.waitForFunction(() => document.documentElement.dataset.ready === 'true' && window.__quickwb, null, { timeout: 30000 });

/** The home page or a board is up. */
export const anyViewReady = (page) => page.waitForFunction(() => document.documentElement.dataset.ready === 'true', null, { timeout: 30000 });

/** The page shows `view` ('home', 'board', 'account'). */
export const viewIs = (page, view) =>
  page.waitForFunction(
    (v) => !window.__beforeReload && document.documentElement.dataset.ready === 'true' && document.documentElement.dataset.view === v,
    view,
    { timeout: 30000 },
  );

/** Run `action`, which makes the app reload itself, and wait for the new page. */
export async function reloads(page, action) {
  await page.evaluate(() => (window.__beforeReload = true));
  await action();
  await page.waitForFunction(() => !window.__beforeReload && document.documentElement.dataset.ready === 'true', null, {
    timeout: 30000,
  });
}

/** Run `action`, which leads to another view (with a reload), and wait for `view`. */
export async function goesTo(page, action, view) {
  await page.evaluate(() => (window.__beforeReload = true));
  await action();
  await viewIs(page, view);
  if (view === 'board') await appReady(page);
}

export const els = (page) => page.evaluate(() => window.__quickwb.store.elements);
export const count = async (page) => (await els(page)).length;
export const waitCount = (page, n, timeout = 30000) => page.waitForFunction((k) => window.__quickwb.store.elements.length === k, n, { timeout });
export const texts = async (page) => (await els(page)).filter((e) => e.type === 'text').map((e) => e.text);
/** Waits until the board holds a text element with exactly `text`. */
export const waitText = (page, text, timeout = 30000) =>
  page.waitForFunction((t) => window.__quickwb.store.elements.some((e) => e.type === 'text' && e.text === t), text, { timeout });

export async function drag(page, x1, y1, x2, y2) {
  await page.mouse.move(x1, y1);
  await page.mouse.down();
  for (let i = 1; i <= 8; i++) await page.mouse.move(x1 + ((x2 - x1) * i) / 8, y1 + ((y2 - y1) * i) / 8);
  await page.mouse.up();
}

export async function drawRect(page, x = 500, y = 300) {
  const n = await count(page);
  await page.keyboard.press('r');
  await page.waitForFunction(() => window.__quickwb.store.tool === 'rect');
  await drag(page, x, y, x + 160, y + 100);
  await waitCount(page, n + 1);
}

export async function typeText(page, x, y, text) {
  const n = await count(page);
  await page.keyboard.press('t');
  await page.waitForFunction(() => window.__quickwb.store.tool === 'text');
  await page.mouse.click(x, y);
  await page.waitForFunction(() => document.activeElement?.tagName === 'TEXTAREA');
  await page.keyboard.type(text);
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => window.__quickwb.store.editingId === null);
  await waitCount(page, n + 1);
  await page.keyboard.press('Escape');
}

export async function menu(page, item) {
  await page.locator('.menu-btn').click();
  await page.getByRole('menuitem', { name: item }).click();
}

export async function chooseFiles(page, action, files) {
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

/** A PNG of one colour made in the page. */
export async function makePng(page, w = 64, h = 48, color = '#ff0000') {
  const b64 = await page.evaluate(
    ([w, h, color]) => {
      const c = document.createElement('canvas');
      c.width = w;
      c.height = h;
      const g = c.getContext('2d');
      g.fillStyle = color;
      g.fillRect(0, 0, w, h);
      return c.toDataURL('image/png').split(',')[1];
    },
    [w, h, color],
  );
  return Buffer.from(b64, 'base64');
}

export async function addImage(page) {
  const n = await count(page);
  const buffer = await makePng(page);
  await chooseFiles(page, () => page.locator('.toolbar button[aria-label="Insert image or file"]').click(), [
    { name: 'red.png', mimeType: 'image/png', buffer },
  ]);
  await waitCount(page, n + 1);
}

/** Every image and file element of the board has its bytes in this browser. */
export const assetsPresent = (page) =>
  page.evaluate(() => {
    const { store } = window.__quickwb;
    return store.elements.filter((e) => 'assetId' in e).every((e) => (store.assets.get(e.assetId)?.blob.size ?? 0) > 0);
  });

/** The server has everything on screen. */
export const saved = (page) => page.locator('.qwb-sync[data-status="saved"]').waitFor({ timeout: 30000 });

export const choice = (page, value) => page.locator(`.qwb-choice-dialog [data-choice="${value}"]`);

/** Open the sign-in dialog, the button beside Export on wide screens, else the menu. */
export async function openSignIn(page) {
  if (await page.locator('.qwb-account-btn').isVisible()) await page.locator('.qwb-account-btn').click();
  else await menu(page, 'Sign in…');
  await page.locator('.qwb-auth-dialog').waitFor();
}

export async function fillAuth(page, username, password, register) {
  const dlg = page.locator('.qwb-auth-dialog');
  if (register) await dlg.getByRole('button', { name: 'Create an account' }).click();
  await dlg.getByLabel('Username').fill(username);
  await dlg.getByLabel('Password', { exact: true }).fill(password);
  if (register) await dlg.getByLabel('Repeat password').fill(password);
}

export const submitAuth = (page) => page.locator('.qwb-auth-dialog button[type="submit"]').click();

/** Sign in (or create the account) from a guest board with nothing to copy. */
export async function signIn(page, username, { password = PASSWORD, register = false } = {}) {
  await openSignIn(page);
  await fillAuth(page, username, password, register);
  await reloads(page, () => submitAuth(page));
  await page.locator('.qwb-sync').waitFor();
}

/** A new device signed in as `username` (registered first when `register`), on its board. */
export async function signedIn(env, username, { register = true, ...opts } = {}) {
  const page = await env.device(opts);
  await signIn(page, username, { register });
  return page;
}

// ------------------------------------------------------------------ home page
export const homeCard = (page, name) => page.locator('.qwb-home-card', { has: page.locator('.qwb-home-name').getByText(name, { exact: true }) });
export const homeNames = (page) => page.locator('.qwb-home-card .qwb-home-name').allTextContents();
/** Names of the cards in one group of the home page ('mine', 'shared', 'org:<id>'). */
export const groupNames = (page, key) => page.locator(`.qwb-home-group[data-group="${key}"] .qwb-home-card .qwb-home-name`).allTextContents();

/** From a board, by the top bar's Home button. */
export async function goHome(page) {
  await goesTo(page, () => page.getByRole('button', { name: 'All boards' }).click(), 'home');
  await page.locator('.qwb-home-status').waitFor({ state: 'attached' });
}

/** Pick `item` ("Rename…", "Share…", "Delete…", ...) from the "More actions" menu of a home card. */
export async function cardAction(page, name, item) {
  await page.getByRole('button', { name: `More actions for ${name}`, exact: true }).click();
  // The row's name ends with its shortcut, if it has one ("Rename… F2").
  const row = new RegExp(`^${item.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`);
  await page.locator('.qwb-home-menu').getByRole('menuitem', { name: row }).click();
}

export const openCard = (page, name) => goesTo(page, () => homeCard(page, name).locator('.qwb-home-open').click(), 'board');

/** Rename the open board from its title in the top bar. */
export async function renameBoard(page, name) {
  await page.locator('.qwb-board-title').click();
  const dlg = page.locator('.qwb-rename-dialog');
  await dlg.getByLabel('Board name').fill(name);
  await dlg.getByRole('button', { name: 'Rename' }).click();
  await dlg.waitFor({ state: 'detached' });
  await page.locator('.qwb-board-title', { hasText: name }).waitFor();
}

/** From a board: a new board of the user's own (by the home page), named `name`. */
export async function newBoard(page, name) {
  await goHome(page);
  await goesTo(page, () => page.locator('.qwb-home-new').click(), 'board');
  if (name) await renameBoard(page, name);
}

/** From a board: open another one by its name on the home page. */
export async function switchBoard(page, name) {
  await goHome(page);
  await homeCard(page, name).waitFor();
  await openCard(page, name);
}

/** What the server lists for the signed-in user of `page`, newest first. */
export const boardNames = (page) => page.evaluate(async () => (await (await fetch('api/boards')).json()).boards.map((b) => b.name));

// ------------------------------------------------------------------ account page
/** The account page (#account, or one of its sections), opened from the board's menu: the page reloads into it. */
export async function openAccountPage(page, section = null) {
  await reloads(page, () => menu(page, 'Account…'));
  await page.locator('.qwb-account-page').waitFor();
  if (section) await accountSection(page, section);
}

/** Go to a section of the account page ('ai', 'security', 'organizations', ...) by its navigation link. */
export async function accountSection(page, id) {
  await page.locator(`.qwb-account-page .acct-nav-link[data-section="${id}"]`).click();
  await page.locator(`.qwb-account-page .acct-nav-link[data-section="${id}"][aria-current="page"]`).waitFor({ state: 'attached' });
}

/** Back from the account page to the board it was opened from. */
export async function backToBoard(page) {
  await page.locator('.qwb-account-page .qwb-back').click();
  await appReady(page);
}

/** Put the API key into the Solve settings of the account (the AI section, which Solve settings… opens) and come back to the board. */
export async function saveApiKey(page, key) {
  await reloads(page, () => menu(page, 'Solve settings…'));
  await page.locator('.qwb-account-page').waitFor();
  assert.equal(await page.evaluate(() => location.hash), '#account/ai', 'Solve settings opens the AI section');
  await page.getByLabel('Claude API key').fill(key);
  const stored = page.waitForResponse((r) => r.url().endsWith('/api/settings') && r.request().method() === 'PUT');
  await page.locator('.qwb-account-page').getByRole('button', { name: 'Save', exact: true }).click();
  assert.equal((await stored).status(), 204);
  await page.locator('.qwb-account-page .qwb-saved', { hasText: 'Saved to your account.' }).waitFor();
  await backToBoard(page);
}

/** What this browser keeps: localStorage, and the IndexedDB board and files. */
export const browserStorage = (page) =>
  page.evaluate(async () => {
    const local = { ...localStorage };
    const db = await new Promise((res, rej) => {
      const r = indexedDB.open('quickwb');
      r.onsuccess = () => res(r.result);
      r.onerror = () => rej(r.error);
    });
    const all = (store) =>
      new Promise((res) => {
        if (!db.objectStoreNames.contains(store)) return res([]);
        const r = db.transaction(store).objectStore(store).getAll();
        r.onsuccess = () => res(r.result);
      });
    const boards = await all('kv');
    const assets = await all('assets');
    db.close();
    return { local, elements: boards.reduce((n, b) => n + (b.document?.elements.length ?? 0), 0), assets: assets.length };
  });

export const inViewport = async (page, locator, what) => {
  const b = await locator.boundingBox();
  const v = page.viewportSize();
  assert.ok(b && b.x >= -0.5 && b.y >= -0.5 && b.x + b.width <= v.width + 0.5 && b.y + b.height <= v.height + 0.5, `${what} inside the viewport: ${JSON.stringify(b)}`);
  return b;
};
export const apart = (a, b) => a.x + a.width <= b.x || b.x + b.width <= a.x || a.y + a.height <= b.y || b.y + b.height <= a.y;

/** Poll an async predicate. */
export async function until(fn, timeout = 10000, what = 'the condition') {
  const end = Date.now() + timeout;
  for (;;) {
    if (await fn()) return;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

// ------------------------------------------------------------------ runner
let built = false;

/**
 * Runs the tests whose name contains `filter`; resolves with { passed, failed }.
 * A test is { name, fn(env), opts: { env?: server environment } }.
 */
export async function runSuite(tests, filter = '') {
  const selected = tests.filter((t) => t.name.includes(filter));
  let passed = 0;
  let failed = 0;
  if (selected.length === 0) return { passed, failed };
  await mkdir(OUT, { recursive: true });
  const dataEnv = process.env.QUICKWB_DATA_DIR;
  if (!DEV && !built) {
    await build({ root: ROOT, logLevel: 'error' });
    built = true;
  }
  const browser = await chromium.launch({ args: [`--host-resolver-rules=MAP ${LAN_HOST} 127.0.0.1`] });
  try {
    for (const t of selected) {
      const started = Date.now();
      const dataDir = await mkdtemp(path.join(tmpdir(), 'quickwb-e2e-'));
      const allowed = [];
      const cleanups = [];
      const env = { browser, contexts: [], errors: [], allow: (re) => allowed.push(re), cleanup: (fn) => cleanups.push(fn) };
      try {
        if (t.opts?.before) Object.assign(env, await t.opts.before(env));
        env.server = await testServer(dataDir, { ...(t.opts?.env ?? {}), ...(env.serverEnv ?? {}) });
        env.device = (opts) => device(env, opts);
        await t.fn(env);
        const errors = env.errors.filter((e) => !allowed.some((re) => re.test(e)));
        if (errors.length > 0) throw new Error(`console errors:\n  ${errors.join('\n  ')}`);
        passed++;
        console.log(`PASS  ${t.name}  (${Date.now() - started} ms)`);
      } catch (err) {
        failed++;
        console.log(`FAIL  ${t.name}\n      ${String(err?.stack ?? err).split('\n').slice(0, 10).join('\n      ')}`);
        if (env.errors.length > 0) console.log(`      console: ${env.errors.slice(0, 5).join(' | ')}`);
        let i = 0;
        for (const ctx of env.contexts) {
          for (const p of ctx.pages()) {
            const file = path.join(OUT, `${t.name.replace(/[^a-z0-9]+/gi, '-').toLowerCase()}-${i++}.png`);
            await p.screenshot({ path: file }).catch(() => {});
            console.log(`      screenshot: ${path.relative(ROOT, file)}`);
          }
        }
      } finally {
        for (const ctx of env.contexts) await ctx.close().catch(() => {});
        await env.server?.stop();
        for (const fn of cleanups.reverse()) await Promise.resolve(fn()).catch(() => {});
        await rm(dataDir, { recursive: true, force: true });
      }
    }
  } finally {
    await browser.close();
    if (dataEnv === undefined) delete process.env.QUICKWB_DATA_DIR;
    else process.env.QUICKWB_DATA_DIR = dataEnv;
  }
  return { passed, failed };
}

/**
 * Enter export mode the way a user does: Export is inside Share. On an account board the Share
 * button opens the Share dialog, whose foot has the Export button; on any other board it opens a
 * small menu. `tap` for a touch page.
 */
export async function startExport(page, { tap = false } = {}) {
  const press = (locator) => (tap ? locator.tap() : locator.click());
  const dialog = page.locator('.qwb-share-btn');
  if (await dialog.isVisible()) {
    await press(dialog);
    await press(page.locator('.sharedlg-dialog .sharedlg-export'));
  } else {
    await press(page.locator('.export-btn'));
    await press(page.locator('.export-menu .menu-item', { hasText: 'Export PNG / PDF' }));
  }
  await page.locator('.export-bar').waitFor();
}
