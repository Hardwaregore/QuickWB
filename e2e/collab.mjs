// End-to-end suite for what accounts share: profiles, the admin screens,
// shared boards, share links, organizations, shared API keys, access tokens
// with the MCP endpoint, and LaTeX figures. Real app in Chromium against the
// real server (harness.mjs: a throwaway data directory per test, the
// production build unless E2E_SERVER=dev). Every person is a browser context
// of its own.
//
// Nothing reaches the real Claude API: the shared-key test starts its own
// stand-in for the Messages API on localhost and points the server at it with
// QUICKWB_AI_UPSTREAM; browser-side requests to api.anthropic.com are mocked
// per page (or aborted by the harness). Keys are made up.
//
// Part of "npm run e2e"; alone: npm run e2e:collab [-- substring filter]
import { pathToFileURL } from 'node:url';
import { readFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import http from 'node:http';
import { createHash, randomBytes } from 'node:crypto';
import assert from 'node:assert/strict';
import {
  apart,
  KEY,
  PASSWORD,
  accountSection,
  addImage,
  appReady,
  assetsPresent,
  chooseFiles,
  backToBoard,
  boardNames,
  cardAction,
  count,
  drag,
  drawRect,
  els,
  fillAuth,
  goHome,
  goesTo,
  groupNames,
  homeCard,
  makePng,
  menu,
  newBoard,
  nodeApi,
  openAccountPage,
  openCard,
  openSignIn,
  reloads,
  renameBoard,
  runSuite,
  saveApiKey,
  saved,
  signIn,
  signedIn,
  submitAuth,
  texts,
  typeText,
  until,
  viewIs,
  waitCount,
  waitText,
  watch,
} from './harness.mjs';

const tests = [];
const test = (name, fn, opts = {}) => tests.push({ name: `collab: ${name}`, fn, opts });

// ------------------------------------------------------------------ helpers
/** The id of a user, asked by `page` (signed in) through the lookup route. */
const userId = (page, username) => page.evaluate(async (u) => (await (await fetch(`api/users/lookup?name=${encodeURIComponent(u)}`)).json()).id, username);

/** The open board's id, from the address. */
const boardIdOf = (page) => page.evaluate(() => location.hash.replace(/^#board\//, ''));

/** The Share dialog of the open board, loaded. */
async function openShare(page) {
  await page.locator('.qwb-share-btn').click();
  const dlg = page.locator('.sharedlg-dialog');
  await dlg.locator('.sharedlg-body[aria-busy="false"]').waitFor();
  return dlg;
}

async function closeShare(page) {
  await page.locator('.sharedlg-dialog .sharedlg-done').click();
  await page.locator('.sharedlg-dialog').waitFor({ state: 'detached' });
}

/** Invite `username` as 'editor' or 'viewer' from an open Share dialog. */
async function invite(dlg, username, role) {
  await dlg.locator('.sharedlg-invite-input').fill(username);
  await dlg.locator('.sharedlg-invite[data-state="found"]').waitFor();
  await dlg.locator('.sharedlg-invite-controls select').selectOption(role);
  await dlg.locator('.sharedlg-invite-send').click();
  await dlg.locator('.sharedlg-status', { hasText: `${role === 'editor' ? 'can edit' : 'can view'} now.` }).waitFor();
  await dlg.locator('.sharedlg-member-row', { hasText: username }).waitFor();
}

/** A confirmation asked from inside the Share dialog: press `label`. */
const confirmShare = (page, label) => page.locator('.sharedlg-ask').getByRole('button', { name: label, exact: true }).click();

/** Create a share link ('editor' or 'viewer') and return its address, as the Copy button gives it. */
async function createLink(page, dlg, role) {
  const before = await dlg.locator('.sharedlg-link-row').count();
  await dlg.locator('.sharedlg-links .sharedlg-create select').selectOption(role);
  await dlg.locator('.sharedlg-create-link').click();
  await dlg.locator('.sharedlg-status', { hasText: 'Link created. Copy it to share it.' }).waitFor();
  await until(async () => (await dlg.locator('.sharedlg-link-row').count()) === before + 1, 10000, 'the new link row');
  const row = dlg.locator('.sharedlg-link-row').nth(before);
  await row.locator('.sharedlg-copy').click();
  const manual = row.locator('.sharedlg-manual:not([hidden]) input');
  await Promise.race([row.locator('.sharedlg-copy.done').waitFor(), manual.waitFor()]);
  const url = (await manual.count()) > 0 ? await manual.inputValue() : await page.evaluate(() => navigator.clipboard.readText());
  assert.match(url, /^http:\/\/127\.0\.0\.1:\d+\/#s\/[A-Za-z0-9_-]+$/, `a share link: ${url}`);
  return { url, row, id: await row.getAttribute('data-link-id') };
}

/** A browser that never signed in, opening a share link: the guest board. */
async function guest(env, url) {
  const page = await env.device({ url, ready: false, firstVisit: true });
  await page.waitForFunction(() => document.documentElement.dataset.guest === 'true' && document.documentElement.dataset.ready === 'true' && window.__quickwb, null, {
    timeout: 30000,
  });
  return page;
}

const access = (page) => page.evaluate(() => ({ access: window.__quickwb.store.access, readOnly: window.__quickwb.store.readOnly }));

/** Try to draw a rectangle on a view-only board: nothing may be added. */
async function cannotDraw(page) {
  const n = await count(page);
  await page.keyboard.press('r');
  await drag(page, 600, 420, 760, 520);
  await page.waitForTimeout(400);
  assert.equal(await count(page), n, 'a viewer adds nothing');
}

/** The account page section of organizations, at the list. */
async function orgsPage(page) {
  await openAccountPage(page, 'organizations');
}

/** Open a tab of the organization page ('Members', 'Access', 'AI tools', 'Shared API keys', 'Settings'). */
async function orgTab(page, name) {
  await page.getByRole('tab', { name }).click();
  await page.getByRole('tab', { name, selected: true }).waitFor();
}

/** The organization ids the user of `page` belongs to, by name. */
const orgIdOf = (page, name) =>
  page.evaluate(async (n) => (await (await fetch('api/orgs')).json()).orgs.find((o) => o.name === n)?.id ?? null, name);

/** The home page of a user, read again from the server (reloads the page). */
async function homeAgain(page) {
  await page.reload();
  await viewIs(page, 'home');
  await page.locator('.qwb-home-status').waitFor({ state: 'attached' });
  await page.waitForFunction(() => !document.querySelector('.qwb-home-preview[data-state="loading"]') || document.querySelector('.qwb-home-card'));
}

// ================================================================== profile
test('profile: the display name and the picture show in the account header and on the home page', async (env) => {
  const page = await signedIn(env, 'dana');
  await openAccountPage(page);
  assert.equal(await page.evaluate(() => location.hash), '#account');
  await page.getByLabel('Display name').fill('Dana Scully');
  await page.locator('.acct-name-preview').getByText('Dana Scully').waitFor();
  await page.getByRole('button', { name: 'Save name' }).click();
  await page.locator('.acct-me-name', { hasText: 'Dana Scully' }).waitFor();
  assert.equal(await page.locator('.acct-me .qwb-avatar-img').count(), 0, 'no picture yet: the initial');

  // A picture: chosen, framed, saved; then it is the avatar everywhere.
  const png = await makePng(page, 240, 180, '#1971c2');
  await page.locator('.acct-pic-card input[type="file"]').setInputFiles({ name: 'me.png', mimeType: 'image/png', buffer: png });
  await page.getByRole('button', { name: 'Save picture' }).click();
  await page.locator('.acct-pic-card').getByText('Picture saved').waitFor();
  const headerImg = page.locator('.acct-me .qwb-avatar-img');
  await headerImg.waitFor();
  await page.waitForFunction(() => document.querySelector('.acct-me .qwb-avatar-img')?.naturalWidth > 0);
  // The picture is the uploaded one: mostly that blue.
  const pixel = await headerImg.evaluate((img) => {
    const c = document.createElement('canvas');
    c.width = img.naturalWidth;
    c.height = img.naturalHeight;
    const g = c.getContext('2d');
    g.drawImage(img, 0, 0);
    return [...g.getImageData(c.width >> 1, c.height >> 1, 1, 1).data];
  });
  assert.ok(Math.abs(pixel[0] - 0x19) < 30 && Math.abs(pixel[1] - 0x71) < 30 && Math.abs(pixel[2] - 0xc2) < 30, `the picture's colour: ${pixel}`);

  // Kept over a reload, and on the home page.
  await reloads(page, () => page.reload());
  await page.locator('.acct-me-name', { hasText: 'Dana Scully' }).waitFor();
  await page.locator('.acct-me-user', { hasText: '@dana' }).waitFor();
  await backToBoard(page);
  await goHome(page);
  const account = page.locator('button.qwb-home-account');
  assert.equal(await account.getAttribute('aria-label'), 'Account: Dana Scully');
  await page.waitForFunction(() => document.querySelector('.qwb-home-account .qwb-avatar-img')?.naturalWidth > 0);
  // Others see it too.
  const other = nodeApi(env.server.url);
  await other.register('mulder');
  const seen = await other.get('/api/users/lookup?name=dana');
  assert.equal(seen.displayName, 'Dana Scully');
  assert.ok(seen.avatar > 0, 'a picture version');
  const picture = await other.call('GET', `/api/users/${seen.id}/avatar?v=${seen.avatar}`);
  assert.equal(picture.status, 200);
  assert.match(picture.headers.get('content-type'), /^image\//);
});

// ================================================================== admin
test('admin: the first account is the admin; sign-up open, by approval and closed; storage; ban and unban; delete', async (env) => {
  // 401 / 403: the banned session and the refused sign-ins; 409: the only admin's own deletion.
  env.allow(/status of 40[139]/);
  const root = await signedIn(env, 'root');
  await openAccountPage(root);
  await root.locator('.acct-nav-link[data-section="admin"]').waitFor();
  const amy = await signedIn(env, 'amy');
  await openAccountPage(amy);
  assert.equal(await amy.locator('.acct-nav-link[data-section="admin"]').count(), 0, 'a second account is no admin');
  await backToBoard(amy);
  await drawRect(amy);
  await addImage(amy);
  await saved(amy);

  // Storage figures: the overview and amy's row.
  await accountSection(root, 'admin');
  const figure = (label) => root.locator('.qwb-admin-overview .acct-stat', { has: root.locator('.acct-stat-label', { hasText: label }) }).locator('.acct-stat-value');
  await figure('Accounts').waitFor();
  assert.equal(await figure('Accounts').textContent(), '2');
  const used = await figure('Storage used').textContent();
  assert.ok(/[1-9]/.test(used) && !/^0 /.test(used), `storage used: ${used}`);
  const amyId = await userId(root, 'amy');
  const amyRow = root.locator(`li.acct-admin-row[data-user-id="${amyId}"]`);
  await amyRow.waitFor();
  assert.match(await amyRow.textContent(), /of 2 GB/, 'amy uses the server default');

  /** Pick `item` from amy's (or someone's) actions menu. */
  const act = async (name, item) => {
    await root.getByRole('button', { name: `Actions for ${name}` }).click();
    await root.getByRole('menuitem', { name: item }).click();
  };

  // Storage limit.
  await act('amy', 'Set storage limit…');
  const quota = root.getByRole('dialog', { name: 'Storage limit for amy' });
  await quota.getByLabel('Storage limit', { exact: true }).fill('1');
  await quota.getByLabel('Storage limit unit').selectOption({ label: 'MB' });
  await quota.getByRole('button', { name: 'Save limit' }).click();
  await quota.waitFor({ state: 'detached' });
  await until(async () => /of 1 MB/.test(await amyRow.textContent()), 10000, 'the new limit in the row');
  const profile = await amy.evaluate(async () => (await fetch('api/profile')).json());
  assert.equal(profile.quotaBytes, 1024 * 1024, 'the server keeps it');

  // Sign-up by approval.
  await root.getByRole('tab', { name: 'Settings' }).click();
  const settings = root.locator('.qwb-admin-settings');
  await settings.getByRole('radio', { name: 'Requires approval' }).check();
  await settings.getByRole('button', { name: 'Save settings' }).click();
  await settings.getByText(/^Saved\. /).waitFor();
  const pat = await env.device();
  await openSignIn(pat);
  await fillAuth(pat, 'pat', PASSWORD, true);
  await submitAuth(pat);
  await pat.locator('.qwb-auth-dialog .qwb-error', { hasText: 'An admin has to approve it before you can sign in.' }).waitFor();
  await pat.keyboard.press('Escape');
  await reloads(root, () => root.reload());
  const queue = root.locator('.acct-admin-queue');
  await queue.waitFor();
  await queue.getByRole('button', { name: 'Approve pat' }).click();
  await queue.waitFor({ state: 'hidden' });
  await signIn(pat, 'pat');
  await saved(pat);

  // Sign-up closed: no way to make an account.
  await root.getByRole('tab', { name: 'Settings' }).click();
  await settings.getByRole('radio', { name: 'Closed' }).check();
  await settings.getByRole('button', { name: 'Save settings' }).click();
  await settings.getByText(/^Saved\. /).waitFor();
  const late = await env.device();
  await openSignIn(late);
  assert.equal(await late.locator('.qwb-auth-dialog').getByRole('button', { name: 'Create an account' }).count(), 0, 'no sign-up offered');
  const refused = await nodeApi(env.server.url).call('POST', '/api/register', { username: 'late', password: PASSWORD });
  assert.equal(refused.status, 403);

  // Ban: amy's open board stops working at once; she cannot sign in again.
  await root.getByRole('tab', { name: 'People' }).click();
  await act('amy', 'Ban…');
  const ban = root.getByRole('dialog', { name: 'Ban amy?' });
  await ban.getByLabel('Reason').fill('Too many boards about cats');
  await ban.getByRole('button', { name: 'Ban account' }).click();
  await ban.waitFor({ state: 'detached' });
  await amyRow.getByText('Reason: Too many boards about cats').waitFor();
  await drawRect(amy, 800, 500);
  const again = amy.locator('.qwb-reauth-dialog');
  await again.waitFor();
  await again.getByLabel('Password').fill(PASSWORD);
  await again.getByRole('button', { name: 'Sign in' }).click();
  await again.locator('.qwb-error', { hasText: 'This account has been suspended.' }).waitFor();
  const banned = await nodeApi(env.server.url).call('POST', '/api/login', { username: 'amy', password: PASSWORD });
  assert.equal(banned.status, 403);
  assert.equal(banned.data.error.code, 'banned');

  // Unban: she signs in again on the open page and nothing she drew is lost.
  await act('amy', 'Unban…');
  await root.getByRole('dialog').getByRole('button', { name: 'Unban', exact: true }).click();
  await until(async () => !/Reason: /.test(await amyRow.textContent()), 10000, 'the ban to go');
  await again.getByRole('button', { name: 'Sign in' }).click();
  await again.waitFor({ state: 'detached' });
  await saved(amy);
  assert.equal(await count(amy), 3);

  // Delete the account: typed confirmation; it is gone from the list and cannot sign in.
  await act('amy', 'Delete account…');
  const del = root.getByRole('dialog');
  await del.getByLabel('Type amy to confirm').fill('amy');
  await del.getByRole('button', { name: 'Delete account' }).click();
  await amyRow.waitFor({ state: 'detached' });
  const gone = await nodeApi(env.server.url).call('POST', '/api/login', { username: 'amy', password: PASSWORD });
  assert.equal(gone.status, 401);
  await reloads(root, () => root.reload());
  await figure('Accounts').waitFor();
  assert.equal(await figure('Accounts').textContent(), '2', 'root and pat');

  // The only admin cannot delete their own account.
  await accountSection(root, 'danger');
  const form = root.locator('.qwb-delete-form');
  await form.getByLabel('Password').fill(PASSWORD);
  await form.getByRole('button', { name: 'Delete account' }).click();
  await root.getByRole('button', { name: 'Delete account' }).last().click();
  await form.locator('.qwb-error', { hasText: 'The server needs at least one active admin.' }).waitFor();
});

// ================================================================== sharing
test('sharing: invite by username, live editing both ways, a viewer cannot change it, remove a member, leave', async (env) => {
  env.allow(/status of 40[34]/);
  const olivia = await signedIn(env, 'olivia');
  await typeText(olivia, 500, 300, 'shared plan');
  await renameBoard(olivia, 'Plan');
  await saved(olivia);
  const eve = await signedIn(env, 'eve');
  const vic = await signedIn(env, 'vic');

  let dlg = await openShare(olivia);
  await invite(dlg, 'eve', 'editor');
  await invite(dlg, 'vic', 'viewer');
  await dlg.locator('.sharedlg-live').waitFor();
  await closeShare(olivia);
  const id = await boardIdOf(olivia);
  // The open tab is live now, without a reload.
  await olivia.locator('.qwb-sync[data-status="saved"]').waitFor();

  // Eve finds it under "Shared with me" and opens it.
  await goHome(eve);
  await homeAgain(eve);
  assert.deepEqual(await groupNames(eve, 'shared'), ['Plan']);
  await openCard(eve, 'Plan');
  assert.equal(await boardIdOf(eve), id);
  assert.deepEqual(await texts(eve), ['shared plan']);
  assert.equal((await access(eve)).access, 'live');

  // Each sees the other's changes as they happen.
  await drawRect(olivia, 520, 420);
  await waitCount(eve, 2, 10000);
  await typeText(eve, 900, 300, 'from eve');
  await waitText(olivia, 'from eve', 10000);
  await olivia.locator('.qwb-live-peers').waitFor();

  // A file one of them adds reaches the other, who neither counts it as unsaved nor sends it back.
  const evePuts = [];
  eve.on('request', (r) => {
    if (r.method() === 'PUT' && r.url().includes('/assets/')) evePuts.push(r.url());
  });
  await addImage(olivia);
  await waitCount(eve, 3, 10000);
  await until(() => assetsPresent(eve), 15000, 'eve to get the file');
  await saved(eve);
  assert.deepEqual(evePuts, [], 'eve uploads nothing back');

  // Vic can look but not change anything.
  await goHome(vic);
  await homeAgain(vic);
  await openCard(vic, 'Plan');
  await vic.locator('.qwb-sync[data-status="readonly"]', { hasText: 'View only' }).waitFor();
  assert.deepEqual(await access(vic), { access: 'view', readOnly: true });
  await waitCount(vic, 4);
  await cannotDraw(vic);
  await vic.keyboard.press('Escape');
  await drawRect(olivia, 520, 600);
  await waitCount(vic, 5, 10000);

  // Olivia removes eve: eve's page says so and the board leaves her list.
  dlg = await openShare(olivia);
  await dlg.locator('.sharedlg-member-row', { hasText: 'eve' }).locator('.sharedlg-remove').click();
  await confirmShare(olivia, 'Remove');
  await dlg.locator('.sharedlg-status', { hasText: 'eve no longer has access.' }).waitFor();
  await closeShare(olivia);
  const gone = eve.locator('.qwb-gone-dialog');
  await gone.waitFor({ timeout: 15000 });
  await goesTo(eve, () => gone.locator('[data-choice="home"]').click(), 'home');
  await homeAgain(eve);
  assert.equal(await eve.locator('.qwb-home-group[data-group="shared"]').count(), 0, 'nothing shared with eve any more');

  // Vic leaves by himself.
  dlg = await openShare(vic);
  await dlg.locator('.sharedlg-leave').click();
  await goesTo(vic, () => confirmShare(vic, 'Leave board'), 'home');
  await homeAgain(vic);
  assert.equal(await vic.locator('.qwb-home-group[data-group="shared"]').count(), 0);
  dlg = await openShare(olivia);
  assert.equal(await dlg.locator('.sharedlg-member-row').count(), 0, 'nobody left but the owner');
  await closeShare(olivia);
  assert.deepEqual((await texts(olivia)).sort(), ['from eve', 'shared plan']);
});

/** Open board `id` on a signed-in page (the address, then a reload). */
async function openBoardById(page, id) {
  await reloads(page, () =>
    page.evaluate((b) => {
      location.hash = `#board/${b}`;
      location.reload();
    }, id),
  );
  await viewIs(page, 'board');
  await page.waitForFunction((b) => location.hash === `#board/${b}` && window.__quickwb, id);
}

/** Owner `ann` (from Node) shares a new board with `username` as `role`; returns ann's API, the board id and the member's id. */
async function shareFromNode(env, username, role) {
  const ann = nodeApi(env.server.url);
  await ann.register('ann');
  const board = await ann.post('/api/boards', { name: 'Shared' });
  const member = await ann.post(`/api/boards/${board.id}/members`, { username, role });
  return { ann, boardId: board.id, memberId: member.user.id };
}

test('sharing: an editor made a viewer while offline is offered the unsaved changes as a file before the board reverts', async (env) => {
  env.allow(/ERR_INTERNET_DISCONNECTED|status of 403/);
  const bob = await signedIn(env, 'bob');
  const { ann, boardId, memberId } = await shareFromNode(env, 'bob', 'editor');
  await openBoardById(bob, boardId);
  await drawRect(bob, 400, 300);
  await saved(bob);

  // Offline, two more shapes; meanwhile the owner makes bob a viewer.
  await bob.context().setOffline(true);
  await drawRect(bob, 600, 300);
  await drawRect(bob, 800, 300);
  await bob.locator('.qwb-sync[data-status="retrying"]').waitFor({ timeout: 15000 });
  await ann.patch(`/api/boards/${boardId}/members/${memberId}`, { role: 'viewer' });
  await bob.context().setOffline(false);
  await bob.evaluate(() => window.dispatchEvent(new Event('online')));

  // Back online: the work stays on screen, view only, and he is asked about it.
  const dlg = bob.locator('.qwb-lost-dialog');
  await dlg.waitFor({ timeout: 30000 });
  assert.match(await dlg.textContent(), /You can only view this board now\. Your latest changes could not be saved/);
  assert.equal(await count(bob), 3, 'nothing is taken away while he is asked');
  assert.deepEqual(await access(bob), { access: 'view', readOnly: true });
  assert.equal((await ann.get(`/api/boards/${boardId}`)).data.document.elements.length, 1, 'the server never got them');
  const [download] = await Promise.all([bob.waitForEvent('download'), dlg.locator('[data-choice="file"]').click()]);
  const file = JSON.parse(await readFile(await download.path(), 'utf8'));
  assert.equal(file.app, 'quickwb');
  assert.equal(file.document.elements.length, 3, 'the file holds the offline shapes');
  // Then the board shows what everyone else sees.
  await waitCount(bob, 1, 15000);
  await bob.locator('.qwb-sync[data-status="readonly"]', { hasText: 'View only' }).waitFor();
  await cannotDraw(bob);
});

test('sharing: a file the owner’s full storage refused is sent once there is room, and the pill says Saved only then', async (env) => {
  env.allow(/status of 413/);
  const ann = nodeApi(env.server.url);
  await ann.register('ann'); // the first account: the admin
  const annId = (await ann.get('/api/session')).user.id;
  const bob = await signedIn(env, 'bob');
  const board = await ann.post('/api/boards', { name: 'Shared' });
  await ann.post(`/api/boards/${board.id}/members`, { username: 'bob', role: 'editor' });
  await ann.post(`/api/admin/users/${annId}/quota`, { quotaBytes: 4000 });
  await openBoardById(bob, board.id);

  // A noisy picture of some 40 kB: more than the owner has room for.
  const buffer = Buffer.from(
    await bob.evaluate(() => {
      const c = document.createElement('canvas');
      c.width = c.height = 120;
      const g = c.getContext('2d');
      const img = g.createImageData(120, 120);
      for (let i = 0; i < img.data.length; i++) img.data[i] = (Math.random() * 256) | 0;
      g.putImageData(img, 0, 0);
      return c.toDataURL('image/png').split(',')[1];
    }),
    'base64',
  );
  await chooseFiles(bob, () => bob.locator('.toolbar button[aria-label="Insert image or file"]').click(), [{ name: 'noise.png', mimeType: 'image/png', buffer }]);
  await waitCount(bob, 1);
  const pill = bob.locator('.qwb-sync');
  await bob.locator('.qwb-sync[data-status="toolarge"]').waitFor({ timeout: 15000 });
  const assetId = (await els(bob))[0].assetId;
  const fileOnServer = async () => (await ann.call('GET', `/api/boards/${board.id}/assets/${assetId}`)).status;
  // Pressing the pill while the storage is still full does not pretend it saved.
  await pill.click();
  await bob.waitForTimeout(1500);
  assert.equal(await pill.getAttribute('data-status'), 'toolarge');
  assert.equal(await fileOnServer(), 404);
  assert.ok(await bob.evaluate(() => {
    const e = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(e);
    return e.defaultPrevented;
  }), 'leaving would lose the file: the page asks first');

  // The admin lifts the limit; the pill (a flush) sends the file.
  await ann.post(`/api/admin/users/${annId}/quota`, { quotaBytes: null });
  await pill.click();
  await saved(bob);
  assert.equal(await fileOnServer(), 200);
  const annPage = await env.device();
  await signIn(annPage, 'ann');
  await openBoardById(annPage, board.id);
  await until(() => assetsPresent(annPage), 15000, 'the owner to get the file');
});

// ================================================================== share links
test('share links: an edit link and a view link without an account, a signed-in user joining, deleting a link', async (env) => {
  env.allow(/status of 40[134]/);
  const olivia = await signedIn(env, 'olivia');
  await typeText(olivia, 500, 300, 'linked');
  await renameBoard(olivia, 'Linked');
  await saved(olivia);
  const dlg = await openShare(olivia);
  const edit = await createLink(olivia, dlg, 'editor');
  const view = await createLink(olivia, dlg, 'viewer');
  assert.equal(await edit.row.locator('.sharedlg-row-sub').innerText(), 'Not opened yet · Made today');
  await closeShare(olivia);
  const id = await boardIdOf(olivia);

  // A guest with the edit link draws; the owner sees it.
  const g = await guest(env, edit.url);
  await g.locator('.qwb-guest-badge-text', { hasText: 'Guest' }).waitFor();
  assert.equal(await g.locator('.qwb-home-btn, .qwb-account-btn').count(), 0, 'a guest has only this board');
  assert.deepEqual(await access(g), { access: 'live', readOnly: false });
  await waitText(g, 'linked');
  await drawRect(g, 520, 420);
  await waitCount(olivia, 2, 10000);
  // Nothing of the link is kept in the guest's browser.
  const kept = await g.evaluate(() => JSON.stringify({ ...localStorage }) + JSON.stringify({ ...sessionStorage }));
  assert.ok(!kept.includes(edit.url.split('#s/')[1]), 'the token is not stored');

  // A guest with the view link only looks.
  const v = await guest(env, view.url);
  assert.deepEqual(await access(v), { access: 'view', readOnly: true });
  await waitCount(v, 2);
  await cannotDraw(v);

  // A signed-in user who opens the edit link becomes a member and lands on the board.
  const sam = await signedIn(env, 'sam');
  await sam.goto(edit.url);
  await sam.waitForFunction((b) => location.hash === `#board/${b}` && window.__quickwb && document.documentElement.dataset.ready === 'true', id, { timeout: 30000 });
  await waitCount(sam, 2);
  assert.equal((await access(sam)).access, 'live');
  await goHome(sam);
  assert.deepEqual(await groupNames(sam, 'shared'), ['Linked']);

  // The owner deletes the edit link (keeping sam): the edit guest is shown the door; sam and the view guest stay.
  const d2 = await openShare(olivia);
  // Guests count as well as people who joined.
  const detail = (link) => d2.locator(`.sharedlg-link-row[data-link-id="${link.id}"] .sharedlg-row-sub`).innerText();
  assert.equal(await detail(edit), '1 person joined through it · Last opened today · Made today');
  assert.equal(await detail(view), 'Last opened today · Made today');
  await d2.locator(`.sharedlg-link-row[data-link-id="${edit.id}"] .sharedlg-delete-link`).click();
  await olivia.locator('.sharedlg-ask input[value="keep"]').check();
  await confirmShare(olivia, 'Delete link');
  await d2.locator('.sharedlg-status', { hasText: 'Link deleted.' }).waitFor();
  await closeShare(olivia);
  await g.locator('.qwb-gone-dialog').waitFor({ timeout: 15000 });
  // The dead link says so.
  const late = await env.device({ url: edit.url, ready: false, firstVisit: true });
  await late.locator('.qwb-share-card[data-problem="dead"]').getByText('This link no longer works.').waitFor({ timeout: 30000 });
  await homeAgain(sam);
  assert.deepEqual(await groupNames(sam, 'shared'), ['Linked'], 'sam kept his access');
  await drawRect(olivia, 520, 600);
  await waitCount(v, 3, 10000);
});

// An ad blocker with a "social" filter list hides everything with a class name that share buttons use, on every site.
test('share dialog with an ad blocker: the people and the links are all there', async (env) => {
  const olivia = await signedIn(env, 'olivia');
  await signedIn(env, 'eve');
  await typeText(olivia, 500, 300, 'not an ad');
  await saved(olivia);
  // Rules of AdGuard's Social filter and Fanboy's Social list (December 2026) that matched this app once.
  const rules = ['btn', 'list', 'row', 'body', 'head', 'heading', 'title', 'section', 'menu'].map((n) => `.share-${n}`);
  await olivia.addStyleTag({ content: `${rules.join(', ')} { display: none !important; }` });
  const dlg = await openShare(olivia);
  await dlg.getByRole('list', { name: 'People with access' }).getByText('Owner').waitFor();
  await invite(dlg, 'eve', 'viewer');
  const { row } = await createLink(olivia, dlg, 'viewer');
  assert.ok(await row.getByRole('button', { name: /^Copy link/ }).isVisible(), 'the link can be copied');
  assert.ok(await row.getByRole('button', { name: /^Delete link/ }).isVisible(), 'the link can be deleted');
  await closeShare(olivia);
});

// ================================================================== organizations
test('organizations: create, invite, accept on the home page, move a board in, access rules, AI tools, remove a member', async (env) => {
  env.allow(/status of 40[34]/);
  const owen = await signedIn(env, 'owen');
  await typeText(owen, 500, 300, 'lab notes');
  await renameBoard(owen, 'Lab notes');
  await saved(owen);
  const mia = await signedIn(env, 'mia');

  // Owen makes the organization and invites mia.
  await orgsPage(owen);
  await owen.getByRole('button', { name: 'New organization' }).first().click();
  const create = owen.locator('.qwb-org-create');
  await create.getByLabel('Name').fill('Physics lab');
  await create.getByRole('button', { name: 'Create organization' }).click();
  await owen.locator('[data-acct-title]', { hasText: 'Physics lab' }).waitFor();
  const orgId = await orgIdOf(owen, 'Physics lab');
  assert.ok(orgId);
  const inviteCard = owen.locator('.qwb-org-invite');
  await inviteCard.getByLabel('Username').fill('mia');
  await inviteCard.getByRole('button', { name: 'Find' }).click();
  await owen.locator('.qwb-org-send-invite').click();
  await owen.locator('.qwb-org-invited-status', { hasText: 'Invited mia.' }).waitFor();

  // Mia accepts from the notice on her home page.
  await goHome(mia);
  await homeAgain(mia);
  const notice = mia.locator('.qwb-home-notice', { hasText: 'Physics lab' });
  await notice.waitFor();
  await notice.getByRole('button', { name: 'Accept' }).click();
  await notice.waitFor({ state: 'detached' });

  // Owen moves his board into the organization.
  await backToBoard(owen);
  const dlg = await openShare(owen);
  await dlg.locator('.sharedlg-move', { hasText: 'Physics lab' }).click();
  await dlg.locator('.sharedlg-status', { hasText: 'Moved to Physics lab.' }).waitFor();
  await closeShare(owen);

  // Mia sees it in the organization's group and opens it (members can edit by default).
  await homeAgain(mia);
  assert.deepEqual(await groupNames(mia, `org:${orgId}`), ['Lab notes']);
  await openCard(mia, 'Lab notes');
  assert.deepEqual(await texts(mia), ['lab notes']);
  assert.equal((await access(mia)).access, 'live');
  await drawRect(mia, 520, 420);
  await waitCount(owen, 2, 10000);

  // Access rules: no access, view, edit.
  await openAccountPage(owen, 'organizations');
  await owen.locator('.qwb-org-list').getByText('Physics lab').click();
  await owen.locator('[data-acct-title]', { hasText: 'Physics lab' }).waitFor();
  await orgTab(owen, 'Access');
  const rules = owen.locator('.qwb-org-access');
  const setAccess = async (label) => {
    await rules.getByRole('radio', { name: label }).click();
    await owen.locator('.qwb-org-policy-status', { hasText: 'Saved' }).waitFor();
  };
  await setAccess('No access');
  await mia.locator('.qwb-gone-dialog').waitFor({ timeout: 15000 });
  await goesTo(mia, () => mia.locator('.qwb-gone-dialog [data-choice="home"]').click(), 'home');
  await homeAgain(mia);
  assert.equal(await mia.locator(`.qwb-home-group[data-group="org:${orgId}"] .qwb-home-card`).count(), 0, 'no access: not listed');
  await setAccess('Can view');
  await homeAgain(mia);
  await openCard(mia, 'Lab notes');
  assert.deepEqual(await access(mia), { access: 'view', readOnly: true });
  await cannotDraw(mia);
  await setAccess('Can edit');
  await mia.locator('.toast', { hasText: 'You can edit this board now.' }).waitFor({ timeout: 15000 });
  assert.equal((await access(mia)).readOnly, false);

  // AI tools: Solve off for the organization's boards.
  await saveApiKey(mia, KEY);
  await orgTab(owen, 'AI tools');
  const solve = owen.locator('.qwb-org-ai [data-tool="solve"] [role="switch"]');
  assert.equal(await solve.getAttribute('aria-checked'), 'true');
  await solve.click();
  await owen.locator('.qwb-org-ai-status', { hasText: 'Saved' }).waitFor();
  assert.equal(await solve.getAttribute('aria-checked'), 'false');
  await reloads(mia, () => mia.reload());
  // The toolbar's Solve button looks unavailable before it is pressed, and its tooltip says why.
  const solveBtn = mia.locator('.toolbar [data-command="tool.solve"]');
  await mia.waitForFunction(() => document.querySelector('.toolbar [data-command="tool.solve"]')?.getAttribute('aria-disabled') === 'true');
  assert.equal(await solveBtn.getAttribute('data-tip'), 'Solve is turned off for this board.');
  await mia.keyboard.press('s');
  await mia.locator('.toast', { hasText: 'Solve is turned off for this board.' }).waitFor();
  assert.notEqual(await mia.evaluate(() => window.__quickwb.store.tool), 'solve');

  // Remove mia: typed confirmation; the board goes away for her.
  await orgTab(owen, 'Members');
  const miaId = await userId(owen, 'mia');
  await owen.locator(`.qwb-org-members [data-user-id="${miaId}"]`).click();
  await owen.locator('.qwb-org-member').waitFor();
  await owen.locator('.qwb-org-remove').click();
  const confirm = owen.getByRole('dialog');
  await confirm.getByRole('textbox').fill('mia');
  await confirm.getByRole('button', { name: 'Remove member' }).click();
  await mia.locator('.qwb-gone-dialog').waitFor({ timeout: 15000 });
  await goesTo(mia, () => mia.locator('.qwb-gone-dialog [data-choice="home"]').click(), 'home');
  await homeAgain(mia);
  assert.equal(await mia.locator(`.qwb-home-group[data-group="org:${orgId}"]`).count(), 0, 'the organization is gone from her home page');
  assert.equal(await orgIdOf(mia, 'Physics lab'), null);
});

test('organizations: an invitation taken back while it is shown on the home page goes away with a plain sentence; Decline asks first', async (env) => {
  env.allow(/status of 404/);
  const owner = nodeApi(env.server.url);
  await owner.register('owner');
  const ivy = await signedIn(env, 'ivy');
  const acme = await owner.post('/api/orgs', { name: 'Acme' });
  const lab = await owner.post('/api/orgs', { name: 'Lab' });
  const invited = await owner.post(`/api/orgs/${acme.id}/members`, { username: 'ivy', role: 'member' });
  await owner.post(`/api/orgs/${lab.id}/members`, { username: 'ivy', role: 'member' });
  await goHome(ivy);
  await homeAgain(ivy);
  const acmeNotice = ivy.locator('.qwb-home-notice', { hasText: 'Acme' });
  await acmeNotice.waitFor();

  // The owner takes it back; ivy presses Accept on what she still sees.
  await owner.del(`/api/orgs/${acme.id}/members/${invited.user.id}`);
  await acmeNotice.getByRole('button', { name: 'Accept' }).click();
  await ivy.locator('.toast', { hasText: 'This invitation is no longer there. It may have been taken back.' }).waitFor();
  await acmeNotice.waitFor({ state: 'detached' });

  // Decline cannot be undone without a new invitation: it asks first.
  const labNotice = ivy.locator('.qwb-home-notice', { hasText: 'Lab' });
  await labNotice.getByRole('button', { name: 'Decline' }).click();
  const ask = ivy.getByRole('dialog', { name: 'Decline the invitation to Lab?' });
  await ask.waitFor();
  await ask.getByRole('button', { name: 'Cancel' }).click();
  await ask.waitFor({ state: 'detached' });
  assert.equal(await labNotice.count(), 1, 'still invited');
  await labNotice.getByRole('button', { name: 'Decline' }).click();
  await ask.getByRole('button', { name: 'Decline invitation' }).click();
  await labNotice.waitFor({ state: 'detached' });
  assert.deepEqual((await owner.get(`/api/orgs/${lab.id}`)).members.map((m) => m.user.username), ['owner']);
});

test('organizations: Share offers a plain member no move into an organization that lets only admins add boards', async (env) => {
  const owner = nodeApi(env.server.url);
  await owner.register('owner');
  const max = await signedIn(env, 'max');
  const org = await owner.post('/api/orgs', { name: 'Acme' });
  await owner.post(`/api/orgs/${org.id}/members`, { username: 'max', role: 'member' });
  await max.evaluate(async (id) => (await fetch(`api/orgs/${id}/accept`, { method: 'POST', headers: { 'x-quickwb': '1', 'content-type': 'application/json' }, body: '{}' })).status, org.id);
  const move = async (open) => {
    const dlg = await openShare(max);
    // Wait for the organizations and their rules to be read.
    await max.waitForTimeout(800);
    const shown = await dlg.locator('.sharedlg-move').isVisible();
    const label = shown ? await dlg.locator('.sharedlg-move').innerText() : '';
    await closeShare(max);
    assert.equal(shown, open, `the move offered: ${label}`);
    if (open) assert.equal(label, 'Move to Acme');
  };
  await move(true);
  await owner.patch(`/api/orgs/${org.id}`, { policy: { membersCreateBoards: false } });
  await move(false);
});

// ================================================================== shared API keys
/** A stand-in for the Claude Messages API: answers every POST /v1/messages with `result` as structured output, with this usage. */
async function fakeMessagesApi(result, usage = { input: 100_000, output: 5_000 }) {
  const calls = [];
  const server = http.createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    let body = {};
    try {
      body = JSON.parse(raw || '{}');
    } catch {
      // Recorded as is.
    }
    calls.push({ method: req.method, url: req.url, headers: req.headers, body });
    if (req.method !== 'POST' || !req.url.startsWith('/v1/messages')) {
      res.writeHead(404, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ type: 'error', error: { type: 'not_found_error', message: 'no' } }));
    }
    const text = JSON.stringify(result);
    const message = { id: 'msg_fake', type: 'message', role: 'assistant', model: body.model, stop_reason: null, stop_sequence: null };
    if (!body.stream) {
      res.writeHead(200, { 'content-type': 'application/json', 'request-id': 'req_fake' });
      return res.end(
        JSON.stringify({ ...message, content: [{ type: 'text', text }], stop_reason: 'end_turn', usage: { input_tokens: usage.input, output_tokens: usage.output } }),
      );
    }
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', 'request-id': 'req_fake' });
    const send = (data) => res.write(`event: ${data.type}\ndata: ${JSON.stringify(data)}\n\n`);
    send({ type: 'message_start', message: { ...message, content: [], usage: { input_tokens: usage.input, output_tokens: 1 } } });
    send({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } });
    send({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } });
    send({ type: 'content_block_stop', index: 0 });
    send({ type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: usage.output } });
    send({ type: 'message_stop' });
    res.end();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { url: `http://127.0.0.1:${server.address().port}`, calls, close: () => new Promise((r) => server.close(r)) };
}

const SOLVED = { problem: 'Solve 2x = 8', steps: [{ title: '', text: '', math: 'x = 8 / 2' }], answer: 'x = 4', graphs: [], diagrams: [] };
/** A shared key that is obviously not real. */
const POOLED_KEY = 'sk-ant-test-quickwb-e2e-pooled-0123456789';

test(
  'shared API keys: share a key with limits, a member sees what is left, Solve through the proxy, the spending shows',
  async (env) => {
    const owen = await signedIn(env, 'owen');
    const mia = await signedIn(env, 'mia');
    const owenApi = nodeApi(env.server.url);
    await owenApi.login('owen');
    const org = await owenApi.post('/api/orgs', { name: 'Maths club' });
    await owenApi.post(`/api/orgs/${org.id}/members`, { username: 'mia', role: 'member' });
    const miaApi = nodeApi(env.server.url);
    await miaApi.login('mia');
    await miaApi.post(`/api/orgs/${org.id}/accept`);

    // Owen shares a key on the organization's Shared API keys tab.
    await openAccountPage(owen, 'organizations');
    await owen.locator('.qwb-org-list').getByText('Maths club').click();
    await orgTab(owen, 'Shared API keys');
    const keys = owen.locator('.qwb-org-keys');
    await keys.getByRole('button', { name: 'Share a key' }).first().click();
    const form = owen.locator('.qwb-share-key-form');
    await form.getByLabel('Name').fill('Club key');
    await form.getByLabel('Claude API key').fill(POOLED_KEY);
    await form.getByLabel('Per day').fill('20');
    await form.getByLabel('Per week').fill('50');
    await form.getByLabel('Per month').fill('100');
    await form.getByRole('button', { name: 'Share key' }).click();
    await owen.locator('.qwb-keys-status', { hasText: '“Club key” is shared. The key cannot be shown again.' }).waitFor();
    await owen.locator('.acct-keys-row', { hasText: 'Club key' }).first().waitFor();
    // The long status wraps under the button; it does not press the heading into a column of single words.
    const head = owen.locator('.qwb-keys-list .acct-card-head');
    const [row, heading, said, share] = await Promise.all(
      [head, head.locator('.acct-card-heading'), head.locator('.acct-status-text'), head.getByRole('button', { name: 'Share a key' })].map((l) => l.boundingBox()),
    );
    assert.ok(heading.width > row.width * 0.4, `the heading keeps its room: ${heading.width} of ${row.width}`);
    assert.ok(row.height < 200, `the header stays low: ${row.height}`);
    assert.ok(apart(heading, said) && apart(said, share) && apart(heading, share), 'nothing in the header overlaps');
    assert.ok(!(await owen.content()).includes(POOLED_KEY), 'the key is not on the page any more');

    // Mia's pool: what is left to spend, then she chooses the organization's keys for AI.
    await openAccountPage(mia, 'organizations');
    await mia.locator('.qwb-org-list').getByText('Maths club').click();
    await orgTab(mia, 'Shared API keys');
    const pool = mia.locator('.qwb-keys-pool');
    await pool.getByText('$0.00 of $20.00 spent').waitFor();
    await accountSection(mia, 'ai');
    await mia.getByLabel('Key used for AI').selectOption({ label: 'Maths club (shared keys)' });
    await mia.getByText('$20.00 left today.').waitFor();
    await backToBoard(mia);

    // One Solve through the proxy: the stand-in answers, the server books it.
    await typeText(mia, 500, 300, '2x = 8');
    await mia.keyboard.press('s');
    await mia.waitForFunction(() => window.__quickwb.store.tool === 'solve');
    await drag(mia, 440, 260, 760, 370);
    await mia.waitForFunction(() => window.__quickwb.store.solve?.phase === 'ready');
    await mia.locator('textarea.solve-question').first().press('Enter');
    await mia.locator('.toast', { hasText: 'Solved.' }).waitFor({ timeout: 20000 });
    await waitText(mia, 'Answer: x = 4');
    assert.equal(env.upstream.calls.length, 1, 'one request went upstream');
    const call = env.upstream.calls[0];
    assert.equal(call.headers['x-api-key'], POOLED_KEY, 'the pooled key goes upstream, from the server');
    assert.equal(call.body.model, 'claude-opus-5-5');

    // The spending: $0.40 in + $0.10 out, in mia's pool and in the key's total for owen.
    const status = await miaApi.get(`/api/ai/pool?org=${org.id}`);
    assert.equal(status.spent.day, 500_000, `micros spent: ${JSON.stringify(status.spent)}`);
    await openAccountPage(mia, 'organizations');
    await mia.locator('.qwb-org-list').getByText('Maths club').click();
    await orgTab(mia, 'Shared API keys');
    await mia.locator('.qwb-keys-pool').getByText('$0.50 of $20.00 spent').waitFor();
    const listed = await owenApi.get(`/api/orgs/${org.id}/keys`);
    assert.equal(listed.keys[0].total.day, 500_000);
  },
  {
    before: async (env) => {
      const upstream = await fakeMessagesApi(SOLVED);
      env.cleanup(() => upstream.close());
      return { upstream, serverEnv: { QUICKWB_AI_UPSTREAM: upstream.url } };
    },
  },
);

// ================================================================== connections (access tokens + MCP)
/** One JSON-RPC call to /api/mcp with a Bearer token. */
async function mcp(url, token, method, params, id = 1) {
  const r = await fetch(new URL('api/mcp', url), {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...(method === 'initialize' ? {} : { 'mcp-protocol-version': '2025-06-18' }),
    },
    body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
  });
  return { status: r.status, body: r.status === 200 ? await r.json() : await r.text() };
}

test('connections: make an access token, an agent draws through MCP into an open tab, revoke it', async (env) => {
  env.allow(/status of 40[134]/);
  const page = await signedIn(env, 'ada');
  await openAccountPage(page, 'connections');
  await page.getByText('No access tokens').waitFor();
  await page.getByRole('button', { name: 'New token' }).filter({ visible: true }).first().click();
  const form = page.locator('form.qwb-token-form');
  await form.getByLabel('Name').fill('Claude Code');
  await form.getByRole('radio', { name: 'Read and write' }).check();
  await form.getByRole('button', { name: 'Make token' }).click();
  const secretCard = page.locator('.qwb-token-secret');
  await secretCard.getByText('Copy it now. You will not see this token again.').waitFor();
  const token = await secretCard.getByLabel('Access token').inputValue();
  assert.match(token, /^qwb_[A-Za-z0-9_-]+$/);
  // The settings file (often committed with a project) never holds the token: it reads QUICKWB_TOKEN.
  const blocks = await secretCard.locator('pre.acct-code-text').allTextContents();
  assert.equal(blocks.length, 2);
  assert.ok(blocks[0].includes(token), 'the Claude Code command carries it');
  assert.ok(!blocks[1].includes(token), 'the settings file does not');
  assert.ok(blocks[1].includes('"Authorization": "Bearer ${QUICKWB_TOKEN}"'), blocks[1]);
  // Leaving before copying it asks first (copying the settings file, which has no token, is not copying it); staying keeps it.
  await secretCard.getByRole('button', { name: 'Copy' }).last().click();
  await page.locator('.acct-nav-link[data-section="profile"]').filter({ visible: true }).first().click();
  const ask = page.getByRole('dialog', { name: 'Close without copying?' });
  await ask.waitFor();
  await ask.getByRole('button', { name: 'Keep it open' }).click();
  await ask.waitFor({ state: 'detached' });
  assert.equal(await page.evaluate(() => location.hash), '#account/connections');
  assert.equal(await secretCard.getByLabel('Access token').inputValue(), token);
  await secretCard.getByRole('button', { name: 'Copy' }).first().click();
  await secretCard.getByRole('button', { name: 'Done' }).click();
  await page.locator('.qwb-tokens').getByText('Claude Code').waitFor();

  // An agent: initialize, list the tools, make a board.
  const init = await mcp(env.server.url, token, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'e2e', version: '1' } });
  assert.equal(init.status, 200);
  assert.equal(init.body.result.protocolVersion, '2025-06-18');
  const listed = await mcp(env.server.url, token, 'tools/list', {});
  const names = listed.body.result.tools.map((t) => t.name);
  for (const n of ['list_boards', 'create_board', 'get_board', 'add_elements', 'update_elements', 'delete_elements']) assert.ok(names.includes(n), `${n} is offered`);
  const made = await mcp(env.server.url, token, 'tools/call', { name: 'create_board', arguments: { name: 'Agent sketch' } });
  assert.equal(made.body.result.isError ?? false, false, JSON.stringify(made.body));
  const boardId = made.body.result.structuredContent.id;

  // The board is open in a tab while the agent draws: what it adds appears there.
  await backToBoard(page);
  // A typed address: the app follows it.
  await goesTo(page, () => page.evaluate((id) => (location.hash = `#board/${id}`), boardId), 'board');
  assert.equal(await page.locator('.qwb-board-title').textContent(), 'Agent sketch');
  assert.equal(await count(page), 0);
  await page.locator('.qwb-sync[data-status="saved"]').waitFor();
  const added = await mcp(env.server.url, token, 'tools/call', {
    name: 'add_elements',
    arguments: {
      board_id: boardId,
      elements: [
        { type: 'rect', id: 'a', x: 100, y: 100, width: 160, height: 90, text: 'Client' },
        { type: 'rect', id: 'b', x: 400, y: 100, width: 160, height: 90, text: 'Server' },
        { type: 'arrow', connect: { from: 'a', to: 'b' } },
      ],
    },
  });
  assert.equal(added.body.result.isError ?? false, false, JSON.stringify(added.body));
  await waitCount(page, 3, 10000);
  const types = (await els(page)).map((e) => e.type).sort();
  assert.deepEqual(types, ['line', 'rect', 'rect']);
  assert.deepEqual((await els(page)).filter((e) => e.type === 'rect').map((e) => e.text).sort(), ['Client', 'Server']);

  // Revoked: the agent is cut off at once.
  await openAccountPage(page, 'connections');
  await page.getByRole('button', { name: 'Revoke Claude Code' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Revoke token' }).click();
  await page.getByText('Revoked Claude Code').waitFor();
  const after = await mcp(env.server.url, token, 'tools/list', {});
  assert.equal(after.status, 401);
});

test('connections: an app signs in through OAuth (with the password, then in a signed-in browser), uses MCP as that user, and is disconnected', async (env) => {
  env.allow(/status of 40[134]/);
  const base = env.server.url;
  const page = await signedIn(env, 'ada');

  // What a client does first: the 401 names the metadata, the metadata names the endpoints, and it registers itself.
  const refused = await fetch(new URL('api/mcp', base), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }) });
  assert.equal(refused.status, 401);
  const metadataUrl = /resource_metadata="([^"]+)"/.exec(refused.headers.get('www-authenticate'))[1];
  const resource = await (await fetch(metadataUrl)).json();
  assert.equal(resource.resource, new URL('api/mcp', base).href);
  const as = await (await fetch(`${resource.authorization_servers[0]}/.well-known/oauth-authorization-server`)).json();
  // A local address, as a command-line client would use: the code arrives at a page this test can read.
  const redirect = new URL('api/session', base).href;
  const registered = await fetch(as.registration_endpoint, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ redirect_uris: [redirect], client_name: 'Claude' }) });
  assert.equal(registered.status, 201);
  const client = await registered.json();

  const ask = (state) => {
    const verifier = randomBytes(32).toString('base64url');
    const url = new URL(as.authorization_endpoint);
    url.search = new URLSearchParams({
      response_type: 'code',
      client_id: client.client_id,
      redirect_uri: redirect,
      code_challenge: createHash('sha256').update(verifier).digest('base64url'),
      code_challenge_method: 'S256',
      state,
      resource: resource.resource,
    }).toString();
    return { url: url.href, verifier };
  };
  /** After "Allow": the browser is back at the client with a code, which the client turns into tokens. */
  const tokensFor = async (tab, { verifier }, state) => {
    await tab.waitForURL((u) => u.pathname === '/api/session' && u.searchParams.has('code'));
    const back = new URL(tab.url());
    assert.equal(back.searchParams.get('state'), state);
    assert.equal(back.searchParams.get('iss'), as.issuer);
    const reply = await fetch(as.token_endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'authorization_code', code: back.searchParams.get('code'), client_id: client.client_id, code_verifier: verifier, redirect_uri: redirect, resource: resource.resource }),
    });
    assert.equal(reply.status, 200, await reply.clone().text());
    return reply.json();
  };

  // A browser that is not signed in (as when arriving from the app's site): the page asks for the password.
  const stranger = await env.device();
  const first = ask('one');
  await stranger.goto(first.url);
  await stranger.getByRole('heading', { name: 'Connect Claude to your boards?' }).waitFor();
  const signInAndAllow = stranger.getByRole('button', { name: 'Sign in and allow' });
  await signInAndAllow.waitFor();
  assert.equal(await stranger.getByRole('radio', { name: /^Read and write/ }).isChecked(), true);
  await signInAndAllow.click();
  await stranger.getByRole('alert').getByText('Enter your username and password.').waitFor();
  await stranger.getByLabel('Username').fill('ada');
  await stranger.getByLabel('Password').fill('not her password');
  await signInAndAllow.click();
  await stranger.getByRole('alert').getByText('Wrong username or password.').waitFor();
  await stranger.getByLabel('Password').fill(PASSWORD);
  await stranger.getByRole('radio', { name: /^Read only/ }).check();
  await signInAndAllow.click();
  const reading = await tokensFor(stranger, first, 'one');
  assert.equal(reading.scope, 'read');
  assert.match(reading.access_token, /^qwbat_/);
  // Allowing with the password signed nobody in to that browser.
  assert.equal((await (await stranger.context().request.get(new URL('api/session', base).href)).json()).user, null);

  // A browser that is signed in: the page says as whom, and asks only to allow.
  const second = ask('two');
  await page.goto(second.url);
  await page.getByText('Signed in as').waitFor();
  assert.equal(await page.locator('#account').textContent(), 'ada');
  assert.equal(await page.getByLabel('Password').isVisible(), false);
  await page.getByRole('button', { name: 'Allow', exact: true }).click();
  const writing = await tokensFor(page, second, 'two');
  assert.equal(writing.scope, 'read write');

  // Both act as ada, each with what was chosen for it.
  const made = await mcp(base, writing.access_token, 'tools/call', { name: 'create_board', arguments: { name: 'From the app' } });
  assert.equal(made.body.result.isError ?? false, false, JSON.stringify(made.body));
  assert.equal(made.body.result.structuredContent.owner, 'ada');
  const seen = await mcp(base, reading.access_token, 'tools/call', { name: 'list_boards', arguments: {} });
  assert.ok(seen.body.result.structuredContent.boards.some((b) => b.name === 'From the app'), JSON.stringify(seen.body));
  const noWrite = await mcp(base, reading.access_token, 'tools/call', { name: 'create_board', arguments: { name: 'No' } });
  assert.equal(noWrite.body.result.isError, true);
  // An access token of this kind opens the MCP endpoint and nothing else.
  assert.equal((await fetch(new URL('api/boards', base), { headers: { authorization: `Bearer ${writing.access_token}` } })).status, 401);

  // The refresh token gets a new pair.
  const renewed = await fetch(as.token_endpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: writing.refresh_token, client_id: client.client_id }),
  });
  assert.equal(renewed.status, 200);
  const renewedTokens = await renewed.json();
  assert.equal((await mcp(base, renewedTokens.access_token, 'ping', {})).status, 200);

  // The account page lists both connections; disconnecting one ends it at once and leaves the other.
  await page.goto(`${base}#board`);
  await appReady(page);
  await openAccountPage(page, 'connections');
  const apps = page.locator('.qwb-apps');
  await apps.getByText('Read only').waitFor();
  assert.equal(await apps.getByRole('button', { name: 'Disconnect Claude' }).count(), 2);
  await apps.locator('li', { hasText: 'Read and write' }).getByRole('button', { name: 'Disconnect Claude' }).click();
  const confirm = page.getByRole('dialog', { name: 'Disconnect Claude?' });
  await confirm.getByRole('button', { name: 'Disconnect' }).click();
  await apps.getByText('Disconnected Claude').waitFor();
  assert.equal(await apps.getByRole('button', { name: 'Disconnect Claude' }).count(), 1);
  assert.equal((await mcp(base, renewedTokens.access_token, 'ping', {})).status, 401);
  assert.equal((await mcp(base, reading.access_token, 'ping', {})).status, 200);

  // Cancel sends the browser back to the app with the refusal.
  await page.goto(ask('three').url);
  await page.getByRole('button', { name: 'Cancel' }).click();
  await page.waitForURL((u) => u.searchParams.get('error') === 'access_denied' && u.searchParams.get('state') === 'three');
});

// ================================================================== LaTeX figures
const PDFLATEX = (() => {
  for (const p of [process.env.QUICKWB_PDFLATEX, '/Library/TeX/texbin/pdflatex', '/usr/bin/pdflatex', 'pdflatex']) {
    if (!p) continue;
    const r = spawnSync(p, ['--version'], { encoding: 'utf8' });
    if (r.status === 0) return p;
  }
  return null;
})();

/** The Claude API mocked at the network boundary for this page: every request gets `result` as a streamed structured answer. */
async function mockClaude(page, result) {
  const requests = [];
  await page.route('https://api.anthropic.com/**', async (route) => {
    const request = route.request();
    const cors = {
      'access-control-allow-origin': '*',
      'access-control-allow-methods': 'POST, OPTIONS',
      'access-control-allow-headers': request.headers()['access-control-request-headers'] ?? '*',
    };
    if (request.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: cors });
    requests.push(request.postDataJSON());
    const text = JSON.stringify(typeof result === 'function' ? result(requests.length) : result);
    const events = [
      { type: 'message_start', message: { id: 'msg_e2e', type: 'message', role: 'assistant', model: 'claude-opus-5-5', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } } },
      { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } },
      { type: 'content_block_stop', index: 0 },
      { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 1 } },
      { type: 'message_stop' },
    ];
    return route.fulfill({
      status: 200,
      headers: { ...cors, 'content-type': 'text/event-stream' },
      body: events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(''),
    });
  });
  return requests;
}

test('LaTeX figures: a figure in a Solve answer is compiled by the server and lands on the board; bad sources are refused', async (env) => {
  if (!PDFLATEX) {
    console.log('      (skipped: no pdflatex on this machine, so the server has LaTeX figures off)');
    return;
  }
  env.allow(/status of 4\d\d/);
  const page = await env.device();
  const tikz = '\\begin{tikzpicture}\\draw[thick] (0,0) -- (2,1) node[right] {$y = x/2$};\\end{tikzpicture}';
  const requests = await mockClaude(page, { ...SOLVED, figures: [{ title: 'The line', tikz }] });
  await signIn(page, 'tex', { register: true });
  assert.equal((await page.evaluate(async () => (await fetch('api/session')).json())).features.latex, true, 'the server has LaTeX figures');
  await saveApiKey(page, KEY);
  await typeText(page, 500, 300, '2x = 8');
  const compiled = page.waitForResponse((r) => r.url().endsWith('/api/latex') && r.request().method() === 'POST', { timeout: 30000 });
  await page.keyboard.press('s');
  await page.waitForFunction(() => window.__quickwb.store.tool === 'solve');
  await drag(page, 440, 260, 760, 370);
  await page.waitForFunction(() => window.__quickwb.store.solve?.phase === 'ready');
  await page.locator('textarea.solve-question').first().press('Enter');
  const res = await compiled;
  assert.equal(res.status(), 200);
  assert.equal(res.headers()['content-type'], 'application/pdf');
  await page.locator('.toast', { hasText: 'Solved.' }).waitFor({ timeout: 30000 });
  const offered = JSON.parse(requests[0].system.split('JSON Schema of the reply:\n')[1]);
  assert.ok(offered.properties.figures, 'figures are offered to the model');
  const image = (await els(page)).find((e) => e.type === 'image');
  assert.ok(image, 'the figure is an image on the board');
  assert.ok(await page.evaluate((id) => (window.__quickwb.store.assets.get(id)?.blob.size ?? 0) > 0, image.assetId), 'with its file');
  await saved(page);

  // Directly with the session: an error names the line; forbidden commands never reach TeX.
  const post = (source) =>
    page.evaluate(async (s) => {
      const r = await fetch('api/latex', { method: 'POST', headers: { 'content-type': 'application/json', 'x-quickwb': '1' }, body: JSON.stringify({ source: s }) });
      return { status: r.status, body: r.headers.get('content-type')?.includes('json') ? await r.json() : null };
    }, source);
  const broken = await post('\\begin{tikzpicture}\\draw (0,0) -- (1,1)\\end{tikzpicture}\n\\undefinedcommand');
  assert.equal(broken.status, 422);
  assert.equal(broken.body.error.code, 'latex_error');
  assert.ok(broken.body.error.message.length <= 400 && /Error/.test(broken.body.error.message), broken.body.error.message);
  const evil = await post('\\input{/etc/passwd}');
  assert.equal(evil.status, 400);
});

// ================================================================== runner
/** Runs the tests whose name contains `filter`; resolves with { passed, failed }. */
export const runCollabTests = (filter = '') => runSuite(tests, filter);

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const { passed, failed } = await runCollabTests(process.argv[2] ?? '');
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
}
