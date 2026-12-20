// End-to-end suite for accounts: the real app in Chromium against a real
// server with a throwaway data directory (one server and directory per test).
// By default the production server is tested ("vite build", then
// server/main.ts), so a Content-Security-Policy violation or a wrong MIME type
// fails the test; E2E_SERVER=dev uses the Vite dev server instead. The harness
// is e2e/harness.mjs; sharing, organizations, keys, admin and the rest of the
// collaboration features are in e2e/collab.mjs.
// Part of "npm run e2e"; alone: npm run e2e:accounts [-- substring filter]
import { pathToFileURL } from 'node:url';
import assert from 'node:assert/strict';
import {
  KEY,
  PASSWORD,
  addImage,
  apart,
  assetsPresent,
  backToBoard,
  boardNames,
  browserStorage,
  cardAction,
  chooseFiles,
  choice,
  count,
  drag,
  drawRect,
  els,
  fillAuth,
  goHome,
  homeCard,
  inViewport,
  makePng,
  menu,
  nodeApi,
  newBoard,
  openAccountPage,
  accountSection,
  openCard,
  openSignIn,
  reloads,
  runSuite,
  saveApiKey,
  saved,
  signIn,
  submitAuth,
  switchBoard,
  texts,
  typeText,
  appReady,
  waitCount,
} from './harness.mjs';

const tests = [];
const test = (name, fn, opts = {}) => tests.push({ name: `accounts: ${name}`, fn, opts });

/** The remembered view names a board and a theme, nothing of the content. */
function assertViewOnly(raw) {
  const view = JSON.parse(raw);
  assert.deepEqual(Object.keys(view).filter((k) => !['view', 'id', 'theme'].includes(k)), [], `only the view is remembered: ${raw}`);
}

// ================================================================== tests
test('signed out, the board stays in this browser and nothing but the session is asked for', async (env) => {
  const page = await env.device({ ready: false });
  const calls = [];
  page.on('request', (r) => {
    const u = new URL(r.url());
    if (u.pathname.startsWith('/api/')) calls.push(`${r.method()} ${u.pathname}`);
  });
  await page.reload();
  await appReady(page);
  await page.locator('.qwb-account-btn[aria-label="Sign in"]').waitFor();
  assert.equal(await page.locator('.qwb-sync').count(), 0);
  await drawRect(page);
  await addImage(page);
  await page.waitForTimeout(800);
  await page.reload();
  await appReady(page);
  await waitCount(page, 2);
  assert.ok(await assetsPresent(page));
  assert.deepEqual([...new Set(calls)], ['GET /api/session']);
});

test('without a server there is no account UI at all', async (env) => {
  const page = await env.device({ ready: false });
  await page.route('**/api/**', (route) => route.fulfill({ status: 404, contentType: 'text/html', body: '<h1>Not found</h1>' }));
  await page.reload();
  await appReady(page);
  env.errors.length = 0; // the 404 itself
  assert.equal(await page.locator('.qwb-account-btn, .qwb-sync, .qwb-account-notice').count(), 0);
  await page.locator('.menu-btn').click();
  await page.getByRole('menuitem', { name: 'Keyboard shortcuts' }).waitFor();
  assert.equal(await page.getByRole('menuitem', { name: /Sign|My boards|Account/ }).count(), 0);
  // The home page needs no server.
  await page.getByRole('menuitem', { name: /Home/ }).waitFor();
});

test('create an account, draw, add an image, reload, sign out, sign in on another device', async (env) => {
  const a = await env.device();
  await signIn(a, 'alice', { register: true });
  await drawRect(a);
  await addImage(a);
  await typeText(a, 900, 500, 'kept on the server');
  await saved(a);
  const before = await els(a);
  await reloads(a, () => a.reload());
  assert.deepEqual(await els(a), before);
  assert.ok(await assetsPresent(a));
  let kept = await browserStorage(a);
  // The pointer, where to open the next time, and that the sign-in question was asked.
  assert.deepEqual(Object.keys(kept.local).sort(), ['quickwb.account', 'quickwb.signin-prompted', 'quickwb.view'], 'nothing else is in localStorage');
  assert.ok(!kept.local['quickwb.account'].includes(PASSWORD));
  assertViewOnly(kept.local['quickwb.view']);
  for (const value of Object.values(kept.local)) assert.ok(!value.includes('kept on the server') && !value.includes(PASSWORD), 'no content, no password');
  assert.deepEqual([kept.elements, kept.assets], [0, 0], 'nothing of the account board in IndexedDB');
  await reloads(a, () => menu(a, 'Sign out'));
  assert.equal(await count(a), 0, 'signed out: the (empty) browser board');
  assert.equal(await a.locator('.qwb-account-notice').count(), 0);
  kept = await browserStorage(a);
  assert.deepEqual(Object.keys(kept.local).sort(), ['quickwb.signin-prompted', 'quickwb.view'], 'the pointer is gone');
  assertViewOnly(kept.local['quickwb.view']);

  const b = await env.device();
  await signIn(b, 'alice');
  assert.deepEqual(await els(b), before);
  assert.ok(await assetsPresent(b), 'the image came back');
});

test('the browser board and the API key move into a new account', async (env) => {
  const page = await env.device();
  await drawRect(page);
  await addImage(page);
  await page.evaluate((v) => localStorage.setItem('quickwb.solve', JSON.stringify({ apiKey: v, model: 'claude-opus-5-5' })), KEY);
  await page.waitForTimeout(800);
  const before = await els(page);
  await openSignIn(page);
  await fillAuth(page, 'bob', PASSWORD, true);
  await reloads(page, async () => {
    await submitAuth(page);
    await choice(page, 'yes').click(); // Copy to account
    await page.locator('.qwb-choice-dialog', { hasText: 'API key' }).locator('[data-choice="yes"]').click();
  });
  await saved(page);
  assert.deepEqual(await els(page), before);
  assert.ok(await assetsPresent(page));
  let kept = await browserStorage(page);
  assert.ok(!JSON.stringify(kept.local).includes(KEY), 'the key left localStorage');
  assert.deepEqual(await boardNames(page), ['From this browser']);
  // The key is in the account's Solve settings, on the account page (Solve settings… opens its AI section).
  await reloads(page, () => menu(page, 'Solve settings…'));
  await page.locator('.qwb-account-page').waitFor();
  assert.equal(await page.evaluate(() => location.hash), '#account/ai');
  assert.equal(await page.getByLabel('Claude API key').inputValue(), KEY);
  await page.getByText('Saved in your account: sk-ant-…z-AA').waitFor();
  await backToBoard(page);
  await reloads(page, () => menu(page, 'Sign out'));
  await waitCount(page, 2); // the browser's own board is still there
  kept = await browserStorage(page);
  assert.ok(!JSON.stringify(kept.local).includes(KEY), 'no key in the browser after signing out');
  // The same content is already in the account: signing in again does not ask.
  await signIn(page, 'bob');
  assert.deepEqual(await boardNames(page), ['From this browser']);
});

test('an API key that cannot be moved is said before the page reloads', async (env) => {
  env.allow(/status of 500/);
  const page = await env.device();
  await page.evaluate((v) => localStorage.setItem('quickwb.solve', JSON.stringify({ apiKey: v, model: 'claude-opus-5-5' })), KEY);
  await page.route('**/api/settings', (route) =>
    route.request().method() === 'PUT' ? route.fulfill({ status: 500, body: '' }) : route.continue(),
  );
  await openSignIn(page);
  await fillAuth(page, 'kim', PASSWORD, true);
  await submitAuth(page);
  await choice(page, 'yes').click(); // Move to account
  const failed = page.locator('.qwb-choice-dialog', { hasText: 'Could not move your API key' });
  await failed.waitFor();
  await reloads(page, () => failed.locator('[data-choice="skip"]').click());
  assert.ok((await browserStorage(page)).local['quickwb.solve'].includes(KEY), 'the key is still here');
});

test('a new account takes over the look of this browser, and nothing changes while signing out', async (env) => {
  const page = await env.device();
  await menu(page, 'Dark theme');
  await page.waitForTimeout(600);
  await signIn(page, 'lee', { register: true });
  assert.equal(await page.evaluate(() => window.__quickwb.store.theme), 'dark');
  await saved(page);
  await reloads(page, () => page.reload());
  assert.equal(await page.evaluate(() => window.__quickwb.store.theme), 'dark');

  let release;
  const held = new Promise((resolve) => (release = resolve));
  await page.route('**/api/logout', async (route) => {
    await held;
    await route.continue();
  });
  await reloads(page, async () => {
    await menu(page, 'Sign out');
    await page.locator('.qwb-busy-dialog').waitFor();
    // The board is out of reach: a key press or a click adds nothing that would be lost.
    await page.keyboard.press('r');
    await drag(page, 500, 300, 700, 400);
    assert.equal(await count(page), 0);
    release();
  });
});

test('first visit: signing in from the question shows the account on the home page; the site resumes the last board', async (env) => {
  const page = await env.device({ firstVisit: true });
  const dlg = page.locator('.qwb-auth-dialog');
  await dlg.getByRole('button', { name: 'Continue without signing in' }).waitFor();
  await fillAuth(page, 'gina', PASSWORD, true);
  await reloads(page, () => submitAuth(page));
  await page.getByText('Saved in your account (gina).').waitFor();
  assert.equal(await page.evaluate(() => document.documentElement.dataset.view), 'home', 'still the home page, now of the account');
  assert.equal(await dlg.count(), 0);

  const card = (name) => page.locator('.qwb-home-card', { has: page.getByText(name, { exact: true }) });
  const view = (name) =>
    page.waitForFunction((v) => !window.__beforeReload && document.documentElement.dataset.view === v && document.documentElement.dataset.ready === 'true', name, { timeout: 30000 });
  const go = async (action, name) => {
    await page.evaluate(() => (window.__beforeReload = true));
    await action();
    await view(name);
    if (name === 'board') await appReady(page);
  };

  // Two boards of the account, each with its own content.
  await go(() => page.locator('.qwb-home-new').click(), 'board');
  await typeText(page, 500, 300, 'alpha');
  await saved(page);
  await go(() => page.getByRole('button', { name: 'All boards' }).click(), 'home');
  await go(() => page.locator('.qwb-home-new').click(), 'board');
  assert.equal(await count(page), 0);
  await typeText(page, 500, 300, 'beta');
  // Leaving saves first: no wait here.
  await go(() => page.getByRole('button', { name: 'All boards' }).click(), 'home');
  await page.locator('.qwb-home-card').first().waitFor();
  const names = await page.locator('.qwb-home-name').allTextContents();
  assert.ok(names.length >= 2 && new Set(names).size === names.length, `boards: ${names}`);
  const [newest, older] = names;
  await page.locator('.qwb-home-thumb[data-state="ready"]').first().waitFor();

  await cardAction(page, older, 'Rename…');
  await page.locator('.qwb-rename-dialog').getByLabel('Board name', { exact: true }).fill('Alpha board');
  await page.locator('.qwb-rename-dialog').getByRole('button', { name: 'Rename', exact: true }).click();
  await card('Alpha board').waitFor();

  await go(() => card('Alpha board').locator('.qwb-home-open').click(), 'board');
  assert.deepEqual(await texts(page), ['alpha']);
  // The site, opened again without an address, comes back to that board.
  const again = await page.context().newPage();
  await again.goto(env.server.url);
  await appReady(again);
  assert.deepEqual(await texts(again), ['alpha']);
  await again.close();

  await go(() => page.getByRole('button', { name: 'All boards' }).click(), 'home');
  await cardAction(page, newest, 'Delete…');
  await page.getByRole('button', { name: 'Delete board' }).click();
  await card(newest).waitFor({ state: 'detached' });
  await page.reload();
  await view('home');
  await card('Alpha board').waitFor();
  assert.equal(await card(newest).count(), 0, 'deleted on the server');
});

test('several boards: new, rename, switch, delete another and the open one', async (env) => {
  const page = await env.device();
  await signIn(page, 'carol', { register: true });
  await typeText(page, 500, 300, 'first');
  await newBoard(page, 'Second');
  assert.equal(await count(page), 0);
  await typeText(page, 500, 300, 'second');
  await newBoard(page, 'Third'); // saves "Second" on the way out
  await typeText(page, 500, 300, 'third');
  await switchBoard(page, 'My board');
  assert.deepEqual(await texts(page), ['first']);
  await goHome(page);
  await cardAction(page, 'Second', 'Rename…');
  const dlg = page.locator('.qwb-rename-dialog');
  await dlg.getByLabel('Board name', { exact: true }).fill('Renamed');
  await dlg.getByRole('button', { name: 'Rename' }).click();
  await homeCard(page, 'Renamed').waitFor();
  await cardAction(page, 'Third', 'Delete…');
  await page.getByRole('button', { name: 'Delete board' }).click();
  await homeCard(page, 'Third').waitFor({ state: 'detached' });
  await openCard(page, 'Renamed');
  assert.deepEqual(await texts(page), ['second']);
  await goHome(page);
  await cardAction(page, 'Renamed', 'Delete…');
  await page.getByRole('button', { name: 'Delete board' }).click();
  await homeCard(page, 'Renamed').waitFor({ state: 'detached' });
  await openCard(page, 'My board');
  assert.deepEqual(await texts(page), ['first'], 'the remaining board opens');
  assert.deepEqual(await boardNames(page), ['My board']);
});

test('two devices: the later save asks, keeps a copy or loads the latest, and never overwrites', async (env) => {
  env.allow(/status of 409/);
  const a = await env.device();
  await signIn(a, 'dora', { register: true });
  await typeText(a, 500, 300, 'start');
  await saved(a);
  const b = await env.device();
  await signIn(b, 'dora');
  assert.deepEqual(await texts(b), ['start']);
  await typeText(a, 500, 400, 'from A');
  await saved(a);
  await typeText(b, 500, 500, 'from B');
  await b.locator('.qwb-choice-dialog', { hasText: 'changed elsewhere' }).waitFor();
  await reloads(b, () => choice(b, 'copy').click());
  assert.deepEqual(await texts(b), ['start', 'from B']);
  assert.deepEqual((await boardNames(b)).sort(), ['My board', 'My board (copy)']);
  await reloads(a, () => a.reload());
  assert.deepEqual(await texts(a), ['start', 'from A'], 'A was not overwritten');

  await switchBoard(b, 'My board');
  await typeText(a, 500, 600, 'A again');
  await saved(a);
  await typeText(b, 800, 300, 'B loses this');
  await b.locator('.qwb-choice-dialog', { hasText: 'changed elsewhere' }).waitFor();
  await reloads(b, () => choice(b, 'discard').click());
  assert.deepEqual(await texts(b), ['start', 'from A', 'A again']);
});

test('scrolling a tab that is behind loads the newer board without asking', async (env) => {
  env.allow(/status of 409/);
  const a = await env.device();
  await signIn(a, 'mia', { register: true });
  await typeText(a, 500, 300, 'start');
  await saved(a);
  const b = await env.device();
  await signIn(b, 'mia');
  await typeText(a, 500, 400, 'from A');
  await saved(a);
  await reloads(b, async () => {
    await b.mouse.move(700, 500);
    await b.mouse.wheel(40, 60);
  });
  await b.locator('.toast', { hasText: 'updated on another device' }).waitFor();
  assert.deepEqual(await texts(b), ['start', 'from A']);
  const view = await b.evaluate(() => window.__quickwb.store.camera);
  assert.deepEqual([view.x, view.y], [40, 60], 'the view stays where it was');
  assert.equal(await b.locator('.qwb-choice-dialog').count(), 0);
  assert.deepEqual(await boardNames(b), ['My board'], 'no copy was made');
});

test('a device that only scrolls never makes the one that draws ask', async (env) => {
  env.allow(/status of 409/);
  const a = await env.device();
  await signIn(a, 'noa', { register: true });
  await typeText(a, 500, 300, 'start');
  await saved(a);
  const b = await env.device();
  await signIn(b, 'noa');
  const viewSaved = b.waitForResponse((r) => r.request().method() === 'PUT' && /\/api\/boards\/[^/]+$/.test(r.url()));
  await b.mouse.move(700, 500);
  await b.mouse.wheel(40, 60);
  assert.equal((await viewSaved).status(), 200);
  await typeText(a, 500, 400, 'from A');
  await saved(a);
  assert.equal(await a.locator('.qwb-choice-dialog').count(), 0);
  await reloads(a, () => a.reload());
  assert.deepEqual(await texts(a), ['start', 'from A']);
});

for (const outcome of ['answer', 'cancel']) {
  test(`a tab that is behind is not reloaded under a running Solve (${outcome})`, async (env) => {
    env.allow(/status of 409/);
    const a = await env.device();
    await signIn(a, 'sol', { register: true });
    await typeText(a, 500, 300, '2x = 8');
    await saved(a);
    const b = await env.device();
    let release;
    const keys = await mockClaude(b, new Promise((resolve) => (release = resolve)));
    await signIn(b, 'sol');
    await saveApiKey(b, KEY);
    await typeText(a, 500, 500, 'from A');
    await saved(a);

    await b.keyboard.press('s');
    await b.waitForFunction(() => window.__quickwb.store.tool === 'solve');
    await drag(b, 440, 260, 760, 370);
    // The area waits for its question; Enter asks about it as it is.
    await b.waitForFunction(() => window.__quickwb.store.solve?.phase === 'ready');
    await b.locator('textarea.solve-question').press('Enter');
    await b.waitForFunction(() => window.__quickwb.store.solve?.phase === 'working');
    while (keys.length === 0) await b.waitForTimeout(50);
    await b.evaluate(() => (window.__samePage = true));
    await b.mouse.move(700, 500);
    await b.mouse.wheel(40, 60);
    await b.locator('.qwb-sync[data-status="conflict"]').waitFor();
    await b.waitForTimeout(1500);
    assert.deepEqual(await b.evaluate(() => [window.__samePage, window.__quickwb.store.solve?.phase]), [true, 'working']);

    if (outcome === 'answer') {
      release();
      // The answer is on the board, so there is now something to lose: it asks.
      await b.locator('.qwb-choice-dialog', { hasText: 'changed elsewhere' }).waitFor();
      assert.ok((await texts(b)).some((t) => t.includes('x = 4')), 'the answer is there');
    } else {
      await reloads(b, () => b.evaluate(() => window.__quickwb.actions.cancelSolve()));
      release();
      await b.locator('.toast', { hasText: 'updated on another device' }).waitFor();
      assert.deepEqual(await texts(b), ['2x = 8', 'from A']);
    }
  });
}

test('the server goes away while editing and comes back: nothing is lost', async (env) => {
  env.allow(/ERR_CONNECTION_REFUSED|ERR_CONNECTION_RESET|ERR_EMPTY_RESPONSE|ERR_SOCKET_NOT_CONNECTED/);
  const page = await env.device();
  await signIn(page, 'erin', { register: true });
  await drawRect(page);
  await saved(page);
  await env.server.stop();
  await addImage(page);
  await typeText(page, 900, 500, 'while offline');
  await page.locator('.qwb-sync[data-status="retrying"]').waitFor();
  await env.server.start();
  await saved(page);
  await reloads(page, () => page.reload());
  assert.equal(await count(page), 3);
  assert.ok(await assetsPresent(page));
});

test('a changed password signs other devices out; signing in again keeps their changes', async (env) => {
  env.allow(/status of 40[13]/);
  const a = await env.device();
  await signIn(a, 'finn', { register: true });
  await saved(a);
  const b = await env.device();
  await signIn(b, 'finn');
  await openAccountPage(a, 'security');
  const form = a.locator('.qwb-password-form');
  await form.getByLabel('Current password').fill('not the password');
  await form.getByLabel('New password', { exact: true }).fill('a brand new password');
  await form.getByLabel('Repeat new password').fill('a brand new password');
  await form.getByRole('button', { name: 'Change password' }).click();
  await form.locator('.qwb-error', { hasText: 'wrong' }).waitFor();
  await form.getByLabel('Current password').fill(PASSWORD);
  await form.getByRole('button', { name: 'Change password' }).click();
  await form.locator('.qwb-changed').waitFor();
  await backToBoard(a);
  await drawRect(a); // the device that changed it stays signed in
  await saved(a);
  await reloads(a, () => menu(a, 'Sign out'));

  await typeText(b, 500, 300, 'made while signed out');
  const again = b.locator('.qwb-reauth-dialog');
  await again.waitFor();
  await again.getByLabel('Password').fill(PASSWORD);
  await again.getByRole('button', { name: 'Sign in' }).click();
  await again.locator('.qwb-error', { hasText: 'Wrong username or password' }).waitFor();
  await again.getByLabel('Password').fill('a brand new password');
  await again.getByRole('button', { name: 'Sign in' }).click();
  await again.waitFor({ state: 'detached' });
  // A saved in between, so this device's copy is behind: it must say so, not overwrite.
  await b.locator('.qwb-choice-dialog', { hasText: 'changed elsewhere' }).waitFor();
  env.allow(/status of 409/);
  await reloads(b, () => choice(b, 'copy').click());
  assert.deepEqual(await texts(b), ['made while signed out']);
});

test('the account page: the Solve settings are saved in the account and kept over a reload; Remove key; Back; sign out', async (env) => {
  const page = await env.device();
  await signIn(page, 'ada', { register: true });
  await openAccountPage(page);
  assert.equal(await page.evaluate(() => location.hash), '#account');
  await page.getByRole('heading', { name: 'Account', exact: true }).waitFor();
  await page.getByText('Signed in as ada').waitFor();
  await accountSection(page, 'ai');
  assert.equal(await page.evaluate(() => location.hash), '#account/ai');
  const key = page.getByLabel('Claude API key');
  assert.equal(await key.getAttribute('type'), 'password');
  await key.fill(KEY);
  await page.getByRole('button', { name: 'Show API key' }).click();
  assert.equal(await key.getAttribute('type'), 'text');
  await page.getByRole('button', { name: 'Hide API key' }).click();
  assert.equal(await key.getAttribute('type'), 'password');
  await page.getByLabel('Effort').selectOption('low');
  await page.getByLabel('Custom instructions').fill('Answer in French.');
  const stored = page.waitForResponse((r) => r.url().endsWith('/api/settings') && r.request().method() === 'PUT');
  await page.locator('.qwb-account-page').getByRole('button', { name: 'Save', exact: true }).click();
  assert.equal((await stored).status(), 204);
  await page.getByText('Saved to your account.').waitFor();
  await page.getByText('Saved in your account: sk-ant-…z-AA').waitFor();
  assert.ok(!JSON.stringify((await browserStorage(page)).local).includes(KEY), 'not in this browser');

  await reloads(page, () => page.reload());
  assert.equal(await page.getByLabel('Claude API key').inputValue(), KEY, 'kept');
  assert.equal(await page.getByLabel('Effort').inputValue(), 'low');
  assert.equal(await page.getByLabel('Custom instructions').inputValue(), 'Answer in French.');
  await page.getByRole('button', { name: 'Remove key' }).click();
  await page.getByText('Saved to your account.').waitFor();
  assert.equal(await page.getByLabel('Claude API key').inputValue(), '');
  assert.equal(await page.getByRole('button', { name: 'Remove key' }).isVisible(), false);
  assert.equal(await page.getByLabel('Effort').inputValue(), 'low', 'the other settings stay');

  // Back goes to the board, Sign out leaves the account for the home page.
  await backToBoard(page);
  await openAccountPage(page);
  await reloads(page, () => page.locator('.qwb-account-page').getByRole('button', { name: 'Sign out' }).click());
  await page.waitForFunction(() => document.documentElement.dataset.view === 'home');
  assert.equal(await page.locator('.qwb-account-page, .qwb-home-account').count(), 0, 'signed out');
});

test('deleting the account removes it', async (env) => {
  env.allow(/status of 40[13]/);
  // The first account is the server's admin, and the only admin cannot leave (collab.mjs tests that):
  // gus is the second.
  await nodeApi(env.server.url).register('root');
  const page = await env.device();
  await signIn(page, 'gus', { register: true });
  await drawRect(page);
  await saved(page);
  await openAccountPage(page, 'danger');
  const form = page.locator('.qwb-delete-form');
  await form.getByLabel('Password').fill('not the password');
  await form.getByRole('button', { name: 'Delete account' }).click();
  await page.getByRole('button', { name: 'Delete account' }).last().click();
  await form.locator('.qwb-error', { hasText: 'wrong' }).waitFor();
  await form.getByLabel('Password').fill(PASSWORD);
  await form.getByRole('button', { name: 'Delete account' }).click();
  // The page goes to the home page, signed out.
  await reloads(page, () => page.getByRole('button', { name: 'Delete account' }).last().click());
  await page.waitForFunction(() => document.documentElement.dataset.view === 'home');
  assert.equal(await page.locator('.qwb-home-account, .qwb-account-page').count(), 0, 'no account any more');
  await page.goto(`${env.server.url}#board`);
  await appReady(page);
  assert.equal(await count(page), 0);
  assert.equal(await page.locator('.qwb-sync, .qwb-account-notice').count(), 0);
  await openSignIn(page);
  await fillAuth(page, 'gus', PASSWORD, false);
  await submitAuth(page);
  await page.locator('.qwb-auth-dialog .qwb-error', { hasText: 'Wrong username or password' }).waitFor();
});

/** The Claude API, mocked at the network boundary; records the key each request carried. */
async function mockClaude(page, answerAfter = null) {
  const keys = [];
  // One step (not numbered), then the answer in its box: four elements.
  const result = JSON.stringify({ problem: 'Solve 2x = 8', steps: [{ title: '', text: '', math: 'x = 8 / 2' }], answer: 'x = 4', graphs: [], diagrams: [] });
  const events = [
    { type: 'message_start', message: { id: 'msg_e2e', type: 'message', role: 'assistant', model: 'claude-opus-5-5', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } } },
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: result } },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 1 } },
    { type: 'message_stop' },
  ];
  await page.route('https://api.anthropic.com/**', async (route) => {
    const request = route.request();
    const cors = {
      'access-control-allow-origin': '*',
      'access-control-allow-methods': 'POST, OPTIONS',
      'access-control-allow-headers': request.headers()['access-control-request-headers'] ?? '*',
    };
    if (request.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: cors });
    keys.push(request.headers()['x-api-key'] ?? request.headers().authorization?.replace(/^Bearer /, ''));
    await answerAfter;
    return route.fulfill({
      status: 200,
      headers: { ...cors, 'content-type': 'text/event-stream' },
      body: events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(''),
    });
  });
  return keys;
}

/** A one-page PDF written by hand, so that it needs none of the app's modules. */
function tinyPdf() {
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 120 90] /Contents 4 0 R >>',
    '<< /Length 23 >>\nstream\n0 0.6 0 rg 0 0 60 45 re f\nendstream',
  ];
  let body = '%PDF-1.4\n';
  const offsets = objects.map((o, i) => {
    const at = body.length;
    body += `${i + 1} 0 obj\n${o}\nendobj\n`;
    return at;
  });
  const xref = body.length;
  body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}`;
  body += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(body, 'latin1');
}

async function exportBoard(page, format) {
  await page.locator('.export-btn').click();
  await page.locator('.export-bar').waitFor();
  await page.locator(`.export-bar button[aria-label="${format} format"]`).click();
  const [dl] = await Promise.all([page.waitForEvent('download'), page.locator('.eb-export').click()]);
  assert.match(dl.suggestedFilename(), new RegExp(`\\.${format.toLowerCase()}$`));
  await page.waitForFunction(() => window.__quickwb.store.mode === 'board').catch(async () => {
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => window.__quickwb.store.mode === 'board');
  });
}

/** Files, export and Solve in an account, then everything again after a reload. */
async function filesAndSolve(env, url) {
  const page = await env.device({ url });
  const keys = await mockClaude(page);
  await signIn(page, 'hana', { register: true });
  const svg = Buffer.from(
    '<svg xmlns="http://www.w3.org/2000/svg" width="80" height="40"><style>rect{fill:#1971c2}</style><rect width="80" height="40" style="opacity:.9"/>' +
      '<foreignObject width="80" height="40"><div xmlns="http://www.w3.org/1999/xhtml" style="color:red">hi</div></foreignObject></svg>',
  );
  await chooseFiles(page, () => page.locator('.toolbar button[aria-label="Insert image or file"]').click(), [
    { name: 'red.png', mimeType: 'image/png', buffer: await makePng(page) },
    { name: 'blue.svg', mimeType: 'image/svg+xml', buffer: svg },
    { name: 'doc.pdf', mimeType: 'application/pdf', buffer: tinyPdf() },
    { name: 'data.bin', mimeType: 'application/octet-stream', buffer: Buffer.from([0, 1, 2, 255]) },
  ]);
  await waitCount(page, 4);
  assert.deepEqual((await els(page)).map((e) => e.type), ['image', 'image', 'image', 'file']);
  await page.keyboard.press('Escape');
  await exportBoard(page, 'PNG');
  await exportBoard(page, 'PDF');

  await saveApiKey(page, KEY);
  await saved(page);
  await reloads(page, () => page.reload());
  assert.equal(await count(page), 4);
  assert.ok(await assetsPresent(page), 'files came back');
  await page.keyboard.press('s');
  await page.waitForFunction(() => window.__quickwb.store.tool === 'solve');
  await page.evaluate(() => window.__quickwb.actions.zoomToFit());
  await drag(page, 250, 180, 1200, 720);
  await page.waitForFunction(() => window.__quickwb.store.solve?.phase === 'ready');
  await page.locator('textarea.solve-question').press('Enter');
  await page.locator('.toast', { hasText: 'Solved.' }).waitFor({ timeout: 20000 });
  assert.deepEqual(keys, [KEY], 'the key from the account went to Anthropic');
  await saved(page);
  const kept = await browserStorage(page);
  assert.ok(!JSON.stringify(kept.local).includes(KEY));
  await reloads(page, () => page.reload());
  assert.equal(await count(page), 4 + 4, 'the files and the answer (problem, step, answer box and text)');
  await exportBoard(page, 'PNG');
  return page;
}

test('files, export and Solve with the account key', async (env) => {
  await filesAndSolve(env, env.server.url);
});

test('over plain http on a LAN name (no secure context) everything still works', async (env) => {
  const page = await env.device({ url: env.server.lanUrl });
  assert.equal(await page.evaluate(() => window.isSecureContext), false);
  await openSignIn(page);
  await page.locator('.qwb-auth-dialog .qwb-warning').waitFor();
  await page.keyboard.press('Escape');
  await filesAndSolve(env, env.server.lanUrl);
});

test('typing with the style panel while signed in is saved and survives a reload', async (env) => {
  const page = await env.device();
  await signIn(page, 'ivo', { register: true });
  await page.keyboard.press('t');
  await page.mouse.click(600, 300);
  await page.waitForFunction(() => document.activeElement?.tagName === 'TEXTAREA');
  await page.keyboard.type('still typing');
  await page.locator('.style-panel button[aria-label="Red"]').click();
  await saved(page); // the autosave neither ends the edit nor takes the focus
  assert.ok(await page.evaluate(() => window.__quickwb.store.editingId !== null && document.activeElement.tagName === 'TEXTAREA'));
  await page.keyboard.type(' on');
  await page.locator('.style-panel button[aria-label="Monospace"]').click();
  await page.keyboard.press('Escape');
  await saved(page);
  await reloads(page, () => page.reload());
  const [t] = await els(page);
  assert.deepEqual([t.text, t.style.stroke, t.style.fontFamily], ['still typing on', '#e03131', 'mono']);
});

for (const [width, height] of [
  [320, 568],
  [390, 844],
]) {
  test(`phone ${width}x${height}: sign in, home page and account page fit`, async (env) => {
    const page = await env.device({ viewport: { width, height }, mobile: true });
    await openSignIn(page);
    await fillAuth(page, `phone${width}`, PASSWORD, true);
    await page.locator('.qwb-auth-dialog button[type="submit"]').scrollIntoViewIfNeeded();
    await inViewport(page, page.locator('.qwb-auth-dialog'), 'auth dialog');
    await inViewport(page, page.locator('.qwb-auth-dialog button[type="submit"]'), 'submit');
    await reloads(page, () => submitAuth(page));
    await saved(page);
    const pill = await inViewport(page, page.locator('.qwb-sync-btn'), 'save status');
    for (const sel of ['.menu-btn', '.export-btn', '.toolbar', '.zoom-cluster', '.style-toggle']) {
      const other = page.locator(sel).first();
      if (await other.isVisible()) assert.ok(apart(pill, await other.boundingBox()), `save status clear of ${sel}`);
    }
    // The home page and its rename dialog fit.
    await goHome(page);
    await inViewport(page, homeCard(page, 'My board'), 'board card');
    await cardAction(page, 'My board', 'Rename…');
    const dlg = page.locator('.qwb-rename-dialog');
    await inViewport(page, dlg, 'rename dialog');
    for (const name of ['Rename', 'Cancel']) await inViewport(page, dlg.getByRole('button', { name, exact: true }), name);
    assert.ok((await dlg.getByLabel('Board name', { exact: true }).boundingBox()).width >= 180, 'room to type a name');
    await dlg.getByRole('button', { name: 'Cancel', exact: true }).click();
    await dlg.waitFor({ state: 'detached' });
    await openCard(page, 'My board');
    await openAccountPage(page);
    // The account page: every part inside the width of the phone, the last button reachable.
    const view = page.viewportSize();
    for (const part of await page.locator('.qwb-account-page .qwb-acct-section').all()) {
      const b = await part.boundingBox();
      assert.ok(b.x >= -0.5 && b.x + b.width <= view.width + 0.5, `account section inside the width: ${JSON.stringify(b)}`);
    }
    const account = page.locator('.qwb-account-page');
    await inViewport(page, account.getByRole('button', { name: 'Sign out' }), 'sign out');
    await accountSection(page, 'danger');
    await account.getByRole('button', { name: 'Delete account' }).scrollIntoViewIfNeeded();
    await inViewport(page, account.getByRole('button', { name: 'Delete account' }), 'delete button');
  });
}

// ================================================================== runner
/** Runs the tests whose name contains `filter`; resolves with { passed, failed }. */
export const runAccountTests = (filter = '') => runSuite(tests, filter);

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const { passed, failed } = await runAccountTests(process.argv[2] ?? '');
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
}
