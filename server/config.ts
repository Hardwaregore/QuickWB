/**
 * The API's environment variables, read the same way by main.ts and by the
 * Vite plugin. A value that cannot be meant is an error, not a silent default.
 * Signup, account limit and quota are only defaults: what an admin sets in the
 * app (protocol-admin.ts) wins.
 *
 *   QUICKWB_DATA_DIR      where the database lives (default <repo>/data)
 *   QUICKWB_QUOTA_MB      storage per user in MiB (default 2048)
 *   QUICKWB_SIGNUP        open | approval | closed (default open)
 *   QUICKWB_ALLOW_SIGNUP  "false" turns registration off (when QUICKWB_SIGNUP is not set)
 *   QUICKWB_MAX_ACCOUNTS  registration stops at this many accounts (default 20)
 *   QUICKWB_ADMINS        usernames that are always admins, comma separated
 *   QUICKWB_PDFLATEX      the pdflatex to run for LaTeX figures (default: PATH,
 *                         /Library/TeX/texbin, /usr/bin); "off" turns them off
 *   QUICKWB_LATEX_USER    whom pdflatex runs as when the server runs as root
 *                         (default nobody); LaTeX is off when it does not exist
 *   QUICKWB_AI_UPSTREAM   where pooled-key AI requests go (default https://api.anthropic.com)
 *   QUICKWB_PUBLIC_URL    where the server is reached from outside, for OAuth
 *                         (https://board.example.com); unset = each request's Host header says
 *   QUICKWB_OAUTH_REDIRECTS  more redirect addresses an OAuth client may register,
 *                         comma separated (Claude's and localhost are always allowed)
 */
import { isAbsolute, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_AI_UPSTREAM, DEFAULT_LATEX_USER, DEFAULT_MAX_USERS, DEFAULT_QUOTA_BYTES, type ApiOptions } from './api.ts';
import { USERNAME_PATTERN, type SignupMode } from './protocol.ts';
import { parseAdmins } from './settings.ts';

export const REPO_ROOT = fileURLToPath(new URL('../', import.meta.url));

const SIGNUP_MODES: readonly SignupMode[] = ['open', 'approval', 'closed'];
/** A POSIX user name (the same rule latex.ts looks it up by). */
const LATEX_USER_PATTERN = /^[A-Za-z_][A-Za-z0-9._-]{0,31}$/;

export function optionsFromEnv(env: Readonly<Record<string, string | undefined>>): ApiOptions {
  const quota = env['QUICKWB_QUOTA_MB']?.trim();
  const quotaBytes = quota ? Number(quota) * 1024 * 1024 : DEFAULT_QUOTA_BYTES;
  if (!Number.isFinite(quotaBytes) || quotaBytes < 0) {
    throw new Error(`QUICKWB_QUOTA_MB must be a number of megabytes, not "${quota}".`);
  }
  const accounts = env['QUICKWB_MAX_ACCOUNTS']?.trim();
  const maxUsers = accounts ? Number(accounts) : DEFAULT_MAX_USERS;
  if (!Number.isInteger(maxUsers) || maxUsers < 0) {
    throw new Error(`QUICKWB_MAX_ACCOUNTS must be a whole number, not "${accounts}".`);
  }
  const allowSignup = !/^(false|0|no|off)$/i.test(env['QUICKWB_ALLOW_SIGNUP']?.trim() ?? '');
  const mode = env['QUICKWB_SIGNUP']?.trim().toLowerCase();
  if (mode && !SIGNUP_MODES.includes(mode as SignupMode)) {
    throw new Error(`QUICKWB_SIGNUP must be open, approval or closed, not "${mode}".`);
  }
  const signup: SignupMode = mode ? (mode as SignupMode) : allowSignup ? 'open' : 'closed';
  const admins = parseAdmins(env['QUICKWB_ADMINS']);
  const badAdmin = admins.find((name) => !USERNAME_PATTERN.test(name));
  if (badAdmin !== undefined) throw new Error(`QUICKWB_ADMINS lists "${badAdmin}", which is not a valid username.`);
  const tex = env['QUICKWB_PDFLATEX']?.trim();
  if (tex && !/^(off|false|0|no)$/i.test(tex) && !isAbsolute(tex)) {
    throw new Error(`QUICKWB_PDFLATEX must be an absolute path or "off", not "${tex}".`);
  }
  const latexUser = env['QUICKWB_LATEX_USER']?.trim() || DEFAULT_LATEX_USER;
  if (!LATEX_USER_PATTERN.test(latexUser)) {
    throw new Error(`QUICKWB_LATEX_USER must be a user name, not "${latexUser.slice(0, 40)}".`);
  }
  const upstream = env['QUICKWB_AI_UPSTREAM']?.trim() || DEFAULT_AI_UPSTREAM;
  let parsed: URL | null = null;
  try {
    parsed = new URL(upstream);
  } catch {
    // Reported below.
  }
  if (!parsed || (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') || parsed.search || parsed.hash) {
    throw new Error(`QUICKWB_AI_UPSTREAM must be an http(s) address, not "${upstream}".`);
  }
  const publicUrl = env['QUICKWB_PUBLIC_URL']?.trim();
  let origin: URL | null = null;
  try {
    origin = publicUrl ? new URL(publicUrl) : null;
  } catch {
    // Reported below.
  }
  const bare = origin !== null && origin.pathname === '/' && !origin.search && !origin.hash && !origin.username && !origin.password;
  if (publicUrl && (!origin || !bare || (origin.protocol !== 'https:' && origin.protocol !== 'http:'))) {
    throw new Error(`QUICKWB_PUBLIC_URL must be the server's address without a path, such as https://board.example.com, not "${publicUrl}".`);
  }
  const oauthRedirects = (env['QUICKWB_OAUTH_REDIRECTS'] ?? '')
    .split(',')
    .map((uri) => uri.trim())
    .filter((uri) => uri !== '');
  for (const uri of oauthRedirects) {
    let redirect: URL | null = null;
    try {
      redirect = new URL(uri);
    } catch {
      // Reported below.
    }
    if (!redirect || redirect.protocol !== 'https:' || redirect.hash || uri.includes('#') || redirect.username || redirect.password) {
      throw new Error(`QUICKWB_OAUTH_REDIRECTS lists "${uri}", which is not an https address (without a fragment).`);
    }
  }
  return {
    ...(origin ? { publicUrl: origin.origin } : {}),
    ...(oauthRedirects.length > 0 ? { oauthRedirects } : {}),
    dataDir: env['QUICKWB_DATA_DIR'] ? resolve(env['QUICKWB_DATA_DIR']) : resolve(REPO_ROOT, 'data'),
    quotaBytes,
    allowSignup: signup !== 'closed',
    signup,
    maxUsers,
    admins,
    latexUser,
    aiUpstream: upstream.replace(/\/+$/, ''),
    ...(tex ? { pdflatex: /^(off|false|0|no)$/i.test(tex) ? (false as const) : tex } : {}),
  };
}
