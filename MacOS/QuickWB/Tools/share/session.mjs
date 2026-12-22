// One web window (Chromium with the built web app) and one app window (QuickWBTests/ShareSessionTests.swift, no screen)
// on the same boards of a real throwaway server: each has to see the other's pointer, name, selection and edits, a
// rename, a role change, a removal, a guest through a link and a deleted link. Pictures of both sides go to --out.
//
//   node MacOS/QuickWB/Tools/share/session.mjs --out DIR [--only signedin,guest,owner]
//
// The app's side is run with Tools/lanetest.sh (--test-command: another way); it reads QUICKWB_SHARE_SESSION. The two
// sides wait for each other through files in DIR.
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import assert from 'node:assert/strict';
import path from 'node:path';
import { parseArgs } from 'node:util';

const ROOT = path.resolve(import.meta.dirname, '../../../..');
const APP = path.join(ROOT, 'MacOS/QuickWB');
const { chromium } = createRequire(path.join(ROOT, 'e2e/run.mjs'))('playwright');
const { nodeApi, PASSWORD, submitAuth, fillAuth, reloads, openSignIn } = await import(path.join(ROOT, 'e2e/harness.mjs'));

const { values: args } = parseArgs({ options: { out: { type: 'string' }, only: { type: 'string', default: '' }, 'test-command': { type: 'string' } } });
const OUT = path.resolve(args.out);
mkdirSync(OUT, { recursive: true });
const TESTS = { signedin: 'testSignedIn', guest: 'testGuest', owner: 'testOwner' };
const parts = Object.keys(TESTS).filter((k) => !args.only || args.only.split(',').includes(k));

const server = spawn(process.execPath, [path.join(APP, 'Tools/server/start.mjs'), '--users', 'olga,ben,cleo,dan'], { stdio: ['ignore', 'pipe', 'inherit'] });
const info = JSON.parse(await new Promise((r) => server.stdout.once('data', (d) => r(String(d)))));
const browser = await chromium.launch();
const errors = [];
const COMMAND =
  args['test-command'] ??
  `"${APP}/Tools/lanetest.sh" share "Core Math Net Graph Render Sync Solve UI Home IO Board PDF App Account Share" ` +
    '"SyncSupport.swift SyncFakeServer.swift ShellTestSupport.swift ShellRenderTests.swift SerializeTests.swift Share*Support.swift ShareSessionTests.swift" ShareSessionTests | grep -E "error:|Executed"';

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const begun = new Set();
/** The process of the app's side. */
let tests;
/** The other side's word that it got to `name` (with what it wrote). */
async function reached(part, name, ms = 40000) {
  // The app's side may have to be built first, and its parts run one after the other.
  if (name !== 'over' && !begun.has(part)) {
    ms = 400000;
    begun.add(part);
  }
  const file = path.join(OUT, `app-${part}-${name}`);
  for (const end = Date.now() + ms; Date.now() < end; await wait(20)) {
    const ended = tests && tests.exitCode !== null;
    if (existsSync(file)) return readFileSync(file, 'utf8');
    if (ended) throw new Error(`the app's side ended before "${part} ${name}" (it may not have been built)`);
  }
  throw new Error(`the app never got to "${part} ${name}"`);
}
/** (Renamed into place: the other side looks every few milliseconds and must not find it empty.) */
function tell(part, name, text = '') {
  const file = path.join(OUT, `web-${part}-${name}`);
  writeFileSync(`${file}.new`, text);
  renameSync(`${file}.new`, file);
}

async function open(username, hash) {
  const ctx = await browser.newContext({ viewport: { width: 1200, height: 800 }, deviceScaleFactor: 2 });
  await ctx.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: new URL(info.url).origin });
  if (username) await ctx.addInitScript(() => localStorage.setItem('quickwb.signin-prompted', '1'));
  const page = await ctx.newPage();
  page.on('pageerror', (e) => errors.push(e.message));
  const ready = () => page.waitForFunction(() => document.documentElement.dataset.ready === 'true' && window.__quickwb, null, { timeout: 30000 });
  if (username) {
    await page.goto(`${info.url}#board`);
    await ready();
    await openSignIn(page);
    await fillAuth(page, username, PASSWORD, false);
    await reloads(page, () => submitAuth(page));
  }
  await page.goto(`${info.url}${hash}`);
  await page.reload();
  await ready();
  await page.waitForFunction(() => window.__quickwb.store.access !== 'edit');
  return page;
}
const rect = (id, x, y, w = 160, h = 90, text = '') => ({
  id, type: 'rect', x, y, w, h, rotation: 0, text,
  style: { stroke: 'ink', fill: 'transparent', strokeWidth: 2, dash: 'solid', opacity: 1, fontSize: 24, fontFamily: 'sans', textAlign: 'center', arrowStart: 'none', arrowEnd: 'arrow' },
});
async function board(owner, name, elements) {
  const meta = await owner.post('/api/boards', { name });
  await owner.put(`/api/boards/${meta.id}`, { version: meta.version, data: { document: { elements, camera: { x: 0, y: 0, z: 1 } }, prefs: {}, theme: 'light' }, assetIds: [] });
  return meta.id;
}
const signIn = async (name) => {
  const api = nodeApi(info.url);
  await api.login(name);
  return api;
};
const idOf = (name) => info.users.find((u) => u.username === name).id;
/** The pointer of `name` as the web shows it: where, and whether its tag shows. */
const cursorOf = (page, name) =>
  page.evaluate((n) => {
    const el = [...document.querySelectorAll('.qwb-cursor')].find((c) => c.querySelector('.qwb-cursor-name')?.textContent === n);
    if (!el || getComputedStyle(el).opacity === '0') return null;
    const r = el.querySelector('.qwb-cursor-arrow').getBoundingClientRect();
    const canvas = document.querySelector('canvas').getBoundingClientRect();
    return { x: Math.round(r.x + 2 - canvas.x), y: Math.round(r.y + 2 - canvas.y) };
  }, name);
async function until(what, test, ms = 20000) {
  for (const end = Date.now() + ms; Date.now() < end; await wait(30)) if (await test()) return;
  throw new Error(`never: ${what}`);
}
const near = (p, x, y) => p && Math.abs(p.x - x) <= 1.5 && Math.abs(p.y - y) <= 1.5;
const ids = (page) => page.evaluate(() => window.__quickwb.store.elements.map((e) => e.id));

// ------------------------------------------------------------------ the app user is an editor of a web user's board
async function signedin(run) {
  const olga = await signIn('olga');
  const id = await board(olga, 'Chemistry', [rect('r1', 200, 200, 160, 90, 'Mine'), rect('r2', 600, 420, 200, 110, 'Yours')]);
  await olga.post(`/api/boards/${id}/members`, { username: 'ben', role: 'editor' });
  const page = await open('olga', `#board/${id}`);
  const app = run({ url: info.url, boardId: id, user: 'ben', password: PASSWORD });
  await reached('signedin', 'pointing');
  await until('the app user’s pointer', async () => near(await cursorOf(page, 'ben'), 300, 160));
  await until('the row of people', () => page.locator('.qwb-peers-btn').isVisible());
  // An outline and its label, once the pointer is off the board.
  await page.screenshot({ path: path.join(OUT, 'web-sees-app-pointer.png') });
  tell('signedin', 'saw-pointer');
  await reached('signedin', 'left');
  await until('the label of the selection', () => page.locator('.qwb-presence-label.on, .qwb-presence-label').evaluateAll((els) => els.some((e) => e.textContent === 'ben' && getComputedStyle(e).opacity !== '0')));
  await wait(300);
  await page.screenshot({ path: path.join(OUT, 'web-sees-app-selection.png') });
  // Now the web user points at r2 and selects it.
  await page.keyboard.press('v');
  await page.mouse.click(602, 470);
  await page.mouse.move(640, 380, { steps: 5 });
  tell('signedin', 'pointing');
  await reached('signedin', 'saw-pointer');
  await page.mouse.move(1199, 799);
  // Edits both ways.
  await reached('signedin', 'drew');
  await until('what the app drew', async () => (await ids(page)).includes('from-app'));
  await page.keyboard.press('r');
  await page.mouse.move(200, 500);
  await page.mouse.down();
  await page.mouse.move(330, 600, { steps: 4 });
  await page.mouse.up();
  await until('the web’s rectangle', async () => (await ids(page)).length === 4);
  await page.locator('.qwb-sync[data-status="saved"]').waitFor();
  tell('signedin', 'drew', (await ids(page)).join(','));
  await reached('signedin', 'has-drawing');
  await olga.patch(`/api/boards/${id}`, { name: 'Physics' });
  await reached('signedin', 'renamed');
  await olga.patch(`/api/boards/${id}/members/${idOf('ben')}`, { role: 'viewer' });
  await reached('signedin', 'viewer');
  await olga.patch(`/api/boards/${id}/members/${idOf('ben')}`, { role: 'editor' });
  await reached('signedin', 'editor');
  await olga.del(`/api/boards/${id}/members/${idOf('ben')}`);
  await reached('signedin', 'gone');
  await until('nobody else here', () => page.locator('.qwb-peers').isHidden());
  await app;
}

// ------------------------------------------------------------------ the app is a guest through a link
async function guest(run) {
  const cleo = await signIn('cleo');
  const id = await board(cleo, 'Open house', [rect('r1', 200, 200, 160, 90, 'Hello')]);
  const link = await cleo.post(`/api/boards/${id}/links`, { role: 'editor' });
  const page = await open('cleo', `#board/${id}`);
  const app = run({ url: info.url, token: link.token });
  await reached('guest', 'pointing');
  const name = await page.waitForFunction(() => [...document.querySelectorAll('.qwb-cursor-name')].map((e) => e.textContent).find((t) => t.startsWith('Guest')) ?? null).then((h) => h.jsonValue());
  await until('the guest’s pointer', async () => near(await cursorOf(page, name), 420, 240));
  await page.screenshot({ path: path.join(OUT, 'web-sees-guest.png') });
  await until('what the guest drew', async () => (await ids(page)).includes('from-guest'));
  tell('guest', 'saw');
  await reached('guest', 'ready');
  await cleo.del(`/api/boards/${id}/links/${link.id}`);
  await reached('guest', 'gone');
  await app;
}

// ------------------------------------------------------------------ the app user owns a board and shares it
async function owner(run) {
  const dan = await signIn('dan');
  const id = await board(dan, 'My own', [rect('r1', 200, 200, 160, 90, 'Private')]);
  const app = run({ url: info.url, boardId: id, user: 'dan', password: PASSWORD });
  const url = await reached('owner', 'link');
  assert.match(url, /^http:\/\/127\.0\.0\.1:\d+\/#s\/[A-Za-z0-9_-]+$/);
  const page = await open(null, new URL(url).hash);
  await page.mouse.move(500, 300);
  await page.mouse.move(520, 310);
  await reached('owner', 'saw-guest');
  await page.keyboard.press('r');
  await page.mouse.move(600, 500);
  await page.mouse.down();
  await page.mouse.move(700, 600, { steps: 4 });
  await page.mouse.up();
  await reached('owner', 'has-drawing');
  // The link is deleted from the app: the web guest is told.
  await page.waitForFunction(() => document.body.textContent.includes('no longer works'), null, { timeout: 20000 });
  tell('owner', 'told');
  await app;
}

let failed = 0;
/** Runs all chosen app tests in one process; each part resolves when its own test is over. */
const config = {};
const started = [];
const run = (part) => (more) => {
  config[part] = more;
  started.push(part);
  if (started.length === parts.length) startTests();
  const over = reached(part, 'over', 400000).then((word) => assert.equal(word, 'ok', `${part}: the app's side failed`));
  // Looked at when the web's side is through, or not at all when that failed first.
  over.catch(() => {});
  return over;
};
function startTests() {
  tests = spawn('/bin/sh', ['-c', COMMAND], { stdio: 'inherit', env: { ...process.env, RENDER_DIR: OUT, QUICKWB_SHARE_SESSION: JSON.stringify({ out: OUT, parts: config }) } });
}
for (const f of readdirSync(OUT)) if (/^(app|web)-(signedin|guest|owner)-/.test(f)) rmSync(path.join(OUT, f));
const results = await Promise.allSettled(parts.map((part) => ({ signedin, guest, owner })[part](run(part))));
results.forEach((r, i) => {
  console.log(`${r.status === 'fulfilled' ? 'ok  ' : 'FAIL'} ${parts[i]}${r.status === 'fulfilled' ? '' : `: ${r.reason?.stack ?? r.reason}`}`);
  if (r.status !== 'fulfilled') failed++;
});
if (errors.length) console.log('errors in the web pages:', errors);
if (tests && tests.exitCode === null) await Promise.race([new Promise((r) => tests.once('exit', r)), wait(120000)]);
await browser.close();
server.kill('SIGTERM');
await Promise.race([new Promise((r) => server.once('exit', r)), wait(15000)]);
process.exit(failed || errors.length ? 1 : 0);
