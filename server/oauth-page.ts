/**
 * The sign-in and consent page of the OAuth flow (GET /api/oauth/authorize,
 * oauth.ts), and the page shown instead when a request cannot safely go back
 * to its client. One self-contained document each: its style and its script
 * are inline and run only by the nonce of its own Content-Security-Policy.
 *
 * The page arrives by a link from another site, so the browser does not send
 * the session cookie with it (SameSite=Strict). Its script therefore asks
 * GET /api/session itself (that request is same-site) and shows either "Signed
 * in as ..." or the username and password fields. The decision goes to
 * POST /api/oauth/authorize with CSRF_HEADER like every request of the app,
 * and the browser then leaves for the address the answer names.
 *
 * Everything a stranger chose (the client's name, the state) reaches the page
 * as text: escaped in the markup, and as JSON data the script reads.
 */
import { randomBytes } from 'node:crypto';
import { CSRF_HEADER } from './protocol.ts';
import type { TokenScope } from './protocol-mcp.ts';

export interface AuthorizeView {
  /** What the client called itself ('' when it gave no name). */
  readonly clientName: string;
  /** Where the browser goes afterwards: a host ('claude.ai'), or 'localhost:1234' for a program on this computer. */
  readonly sentTo: string;
  /** The redirect address is on the user's own computer. */
  readonly local: boolean;
  /** The kinds of access the user may choose from, narrowest first, and the one chosen to begin with. */
  readonly levels: readonly TokenScope[];
  readonly chosen: TokenScope;
  /** The request, as POST /api/oauth/authorize takes it back (protocol-oauth.ts AuthorizeDecision without the choice). */
  readonly request: Readonly<Record<string, string>>;
  /** Where "Cancel" goes: the client's redirect address with error=access_denied. */
  readonly deny: string;
}

export interface Page {
  readonly html: string;
  /** The Content-Security-Policy that goes with it. */
  readonly csp: string;
}

const LEVEL_TEXT: Readonly<Record<TokenScope, readonly [string, string]>> = {
  read: ['Read only', 'It can look at your boards but cannot change anything.'],
  write: ['Read and write', 'It can read your boards, make new ones and change what is on them. It cannot delete whole boards or share them.'],
  full: ['Full access', 'Everything read and write allows, and it can also delete whole boards for good and share them. Only for an app you trust with that.'],
};

const esc = (text: string): string =>
  text.replace(/[&<>"']/g, (c) => (c === '&' ? '&amp;' : c === '<' ? '&lt;' : c === '>' ? '&gt;' : c === '"' ? '&quot;' : '&#39;'));

/** JSON that cannot end the script element it sits in. */
const json = (value: unknown): string => JSON.stringify(value).replace(/[<>&\u2028\u2029]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);

const ICON =
  "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 32 32'%3E%3Crect width='32' height='32' rx='8' fill='%231b1b1f'/%3E%3Cpath d='M8 21c4-9 7-9 8-4s4 5 8-6' fill='none' stroke='%23fff' stroke-width='2.6' stroke-linecap='round'/%3E%3C/svg%3E";

const STYLE = `
:root {
  --bg: #f4f5f7; --surface: #ffffff; --field: #ffffff; --tint: #f3f4f6;
  --ink: #1b1b1f; --ink-2: #5c5f66; --ink-3: #8a8d96; --border: #e3e4e8;
  --accent: #2f6fed; --accent-ink: #ffffff; --danger: #c4281c; --warn: #8a5a00;
  --shadow: 0 1px 2px rgba(15, 17, 23, 0.06), 0 8px 28px rgba(15, 17, 23, 0.08);
}
@media (prefers-color-scheme: dark) {
  :root {
    --bg: #17171a; --surface: #232328; --field: #1b1b1f; --tint: #2e2e35;
    --ink: #ececf1; --ink-2: #a3a6af; --ink-3: #7d808a; --border: #36363d;
    --accent: #6b9bff; --accent-ink: #0d1220; --danger: #ff7b6f; --warn: #e2b55a;
    --shadow: 0 1px 2px rgba(0, 0, 0, 0.3), 0 8px 28px rgba(0, 0, 0, 0.35);
  }
}
* { box-sizing: border-box; }
html { height: 100%; -webkit-text-size-adjust: 100%; }
body {
  margin: 0; min-height: 100%; display: grid; place-items: center; padding: 24px 16px;
  background: var(--bg); color: var(--ink);
  font: 15px/1.5 system-ui, -apple-system, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif;
}
[hidden] { display: none !important; }
.card {
  width: 100%; max-width: 432px; padding: 28px; border: 1px solid var(--border); border-radius: 14px;
  background: var(--surface); box-shadow: var(--shadow);
}
.brand { display: flex; align-items: center; gap: 8px; margin: 0 0 22px; color: var(--ink-2); font-size: 14px; font-weight: 600; }
.brand img { display: block; width: 22px; height: 22px; }
h1 { margin: 0 0 8px; font-size: 21px; font-weight: 650; line-height: 1.25; letter-spacing: -0.01em; text-wrap: balance; overflow-wrap: anywhere; }
.lead { margin: 0 0 18px; color: var(--ink-2); }
.facts { display: grid; gap: 8px; margin: 0 0 8px; padding: 12px 14px; border: 1px solid var(--border); border-radius: 10px; font-size: 14px; }
.facts div { display: flex; justify-content: space-between; gap: 16px; }
.facts dt { flex: none; color: var(--ink-2); }
.facts dd { margin: 0; font-weight: 600; text-align: right; overflow-wrap: anywhere; }
.fine { margin: 0 0 20px; color: var(--ink-3); font-size: 12.5px; line-height: 1.45; }
.warn { color: var(--warn); }
fieldset { min-width: 0; margin: 0 0 20px; padding: 0; border: 0; }
legend { margin: 0 0 8px; padding: 0; font-size: 14px; font-weight: 600; }
.choice { display: grid; grid-template-columns: auto 1fr; gap: 1px 10px; padding: 10px 12px; border: 1px solid var(--border); border-radius: 10px; cursor: pointer; }
.choice + .choice { margin-top: 8px; }
.choice:has(input:checked) { border-color: var(--accent); background: color-mix(in srgb, var(--accent) 8%, transparent); }
.choice:has(input:focus-visible) { outline: 2px solid var(--accent); outline-offset: 2px; }
.choice input { grid-row: span 2; margin: 4px 0 0; accent-color: var(--accent); outline: none; }
.choice b { font-weight: 600; }
.choice span { grid-column: 2; color: var(--ink-2); font-size: 13px; line-height: 1.4; }
.who { margin: 0 0 4px; font-size: 14px; }
.field { display: grid; gap: 6px; margin: 0 0 12px; font-size: 14px; font-weight: 600; }
.field input {
  width: 100%; height: 42px; padding: 0 12px; border: 1px solid var(--border); border-radius: 9px;
  background: var(--field); color: var(--ink); font: inherit; font-size: 16px; font-weight: 400;
}
.field input:focus-visible { border-color: var(--accent); outline: 2px solid color-mix(in srgb, var(--accent) 35%, transparent); outline-offset: 0; }
.problem { margin: 12px 0 0; color: var(--danger); font-size: 14px; }
.actions { display: flex; justify-content: flex-end; gap: 10px; margin: 22px 0 0; }
button { font: inherit; cursor: pointer; }
.btn {
  height: 42px; padding: 0 18px; border: 1px solid var(--border); border-radius: 9px;
  background: var(--surface); color: var(--ink); font-weight: 600;
}
.btn:hover:not(:disabled) { background: var(--tint); }
.btn.primary { border-color: var(--accent); background: var(--accent); color: var(--accent-ink); }
.btn.primary:hover:not(:disabled) { background: color-mix(in srgb, var(--accent) 88%, var(--ink)); }
.btn:disabled { opacity: 0.55; cursor: default; }
.btn:focus-visible, .link:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
.link { padding: 0; border: 0; background: none; color: var(--accent); font-weight: 600; }
.link:hover { text-decoration: underline; }
@media (max-width: 440px) {
  .card { padding: 22px 18px; }
  .actions { flex-direction: column-reverse; }
  .btn { width: 100%; }
}
`;

/** Runs in the page. Plain script, no build step: keep it to what every current browser has. */
const SCRIPT = `
(() => {
  const $ = (id) => document.getElementById(id);
  const data = JSON.parse($('request').textContent);
  const form = $('form'), allow = $('allow'), cancel = $('cancel'), problem = $('problem');
  const signedIn = $('signed-in'), signIn = $('sign-in'), username = $('username'), password = $('password');
  let withPassword = true;
  let leaving = false;

  const say = (text) => { problem.textContent = text; problem.hidden = text === ''; };
  const busy = (on) => { allow.disabled = on; cancel.disabled = on; };

  function show(usePassword, name) {
    withPassword = usePassword;
    signIn.hidden = !usePassword;
    signedIn.hidden = usePassword;
    $('account').textContent = name;
    allow.textContent = usePassword ? 'Sign in and allow' : 'Allow';
    allow.disabled = false;
  }

  const local = ['localhost', '127.0.0.1', '[::1]'].includes(location.hostname);
  if (location.protocol !== 'https:' && !local) $('insecure').hidden = false;

  fetch('../session', { credentials: 'same-origin', headers: { accept: 'application/json' } })
    .then((res) => (res.ok ? res.json() : null))
    .then((info) => (info && info.user ? info.user : null), () => null)
    .then((user) => show(user === null, user === null ? '' : user.displayName || user.username));

  $('other').addEventListener('click', () => { say(''); show(true, ''); username.focus(); });
  cancel.addEventListener('click', () => { leaving = true; busy(true); location.replace(data.deny); });

  form.addEventListener('submit', (event) => {
    event.preventDefault();
    if (allow.disabled || leaving) return;
    say('');
    const body = Object.assign({}, data.request, { access: form.elements.access.value });
    if (withPassword) {
      const name = username.value.trim();
      if (name === '' || password.value === '') {
        say('Enter your username and password.');
        (name === '' ? username : password).focus();
        return;
      }
      body.username = name;
      body.password = password.value;
    }
    busy(true);
    fetch('authorize', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json', ${JSON.stringify(CSRF_HEADER)}: '1' },
      body: JSON.stringify(body),
    })
      .then((res) => res.json().then((reply) => ({ res, reply }), () => ({ res, reply: null })))
      .then(({ res, reply }) => {
        if (res.ok && reply && typeof reply.redirect === 'string') {
          leaving = true;
          allow.textContent = 'Going back…';
          location.replace(reply.redirect);
          return;
        }
        busy(false);
        const message = reply && reply.error && typeof reply.error.message === 'string' ? reply.error.message : '';
        if (res.status === 401 && !withPassword) {
          show(true, '');
          say('You are no longer signed in here. Sign in to go on.');
          username.focus();
          return;
        }
        say(message || 'Something went wrong. Try again.');
        if (withPassword && res.status === 401) { password.value = ''; password.focus(); }
      }, () => {
        busy(false);
        say('Could not reach the server. Check your connection and try again.');
      });
  });
})();
`;

function shell(title: string, body: string, script: string): Page {
  const nonce = randomBytes(18).toString('base64');
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<meta name="robots" content="noindex, nofollow">
<title>${esc(title)}</title>
<link rel="icon" href="${ICON}">
<style nonce="${nonce}">${STYLE}</style>
</head>
<body>
<main class="card">
<p class="brand"><img src="${ICON}" alt="">QuickWB</p>
${body}
</main>
${script === '' ? '' : `<script nonce="${nonce}">${script}</script>`}
</body>
</html>
`;
  const csp = [
    "default-src 'none'",
    `script-src 'nonce-${nonce}'`,
    `style-src 'nonce-${nonce}'`,
    'img-src data:',
    "connect-src 'self'",
    "form-action 'none'",
    "frame-ancestors 'none'",
    "base-uri 'none'",
  ].join('; ');
  return { html, csp };
}

export function authorizePage(view: AuthorizeView): Page {
  const name = view.clientName === '' ? 'An app' : view.clientName;
  const choices = view.levels
    .map((level) => {
      const [label, hint] = LEVEL_TEXT[level];
      return `<label class="choice"><input type="radio" name="access" value="${level}"${level === view.chosen ? ' checked' : ''}><b>${esc(label)}</b><span>${esc(hint)}</span></label>`;
    })
    .join('\n');
  const where = view.local
    ? `<p class="fine warn">This app runs on this computer, and any program on it could have opened this page. Go on only if you started connecting an app just now.</p>`
    : `<p class="fine">The name is what the app calls itself. The address is where you go next: check that it is where you started.</p>`;
  const body = `<h1>Connect ${esc(name)} to your boards?</h1>
<p class="lead">It will act as you on QuickWB: it reaches the boards you can open, with the access you choose here. It never sees your password.</p>
<dl class="facts">
<div><dt>App</dt><dd>${esc(name)}</dd></div>
<div><dt>Sends you back to</dt><dd>${esc(view.local ? `this computer (${view.sentTo})` : view.sentTo)}</dd></div>
</dl>
${where}
<form id="form" novalidate>
<fieldset>
<legend>What it may do</legend>
${choices}
</fieldset>
<p class="who" id="signed-in" hidden>Signed in as <b id="account"></b>. <button type="button" class="link" id="other">Use another account</button></p>
<div id="sign-in" hidden>
<label class="field">Username<input id="username" name="username" type="text" autocomplete="username" autocapitalize="none" autocorrect="off" spellcheck="false" maxlength="32"></label>
<label class="field">Password<input id="password" name="password" type="password" autocomplete="current-password" maxlength="200"></label>
<p class="fine warn" id="insecure" hidden>This connection is not secure: your password would travel unencrypted.</p>
</div>
<p class="problem" id="problem" role="alert" hidden></p>
<div class="actions">
<button type="button" class="btn" id="cancel">Cancel</button>
<button type="submit" class="btn primary" id="allow" disabled>Allow</button>
</div>
</form>
<noscript><p class="problem">This page needs JavaScript to sign you in.</p></noscript>
<script type="application/json" id="request">${json({ request: view.request, deny: view.deny })}</script>`;
  return shell(`Connect ${name} to QuickWB`, body, SCRIPT);
}

/** A request that cannot go on and must not be sent back to its client. */
export function problemPage(message: string): Page {
  const body = `<h1>This connection cannot go on</h1>
<p class="lead">${esc(message)}</p>
<p class="fine">Nothing was shared. You can close this tab.</p>`;
  return shell('QuickWB', body, '');
}
