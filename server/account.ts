/**
 * The account routes: session info, register, login, logout, password change,
 * account deletion and the encrypted settings.
 *
 * Login answers a wrong password and an unknown username alike, and runs the
 * same derivation for both, so neither the reply nor its timing says which
 * names exist. Every password check is rate limited by address, by address +
 * username and by username alone (failures only), before it costs anything.
 * The last does not apply to an address that recently signed in as that name,
 * so that guessing at a name cannot lock its user out.
 *
 * A password change ends every session of the account, the caller's included
 * (a copied cookie must not outlive it), and gives the caller a new one.
 * Registration stops at `maxUsers` accounts, which bounds the disk they fill.
 */
import { randomBytes, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { derivePasswordKeys, KEY_BYTES, randomId, SALT_BYTES, seal, unseal, type ScryptCost } from './crypto.ts';
import type { Database, PasswordRecord, UserRow } from './db.ts';
import { clientAddress, HttpError, invalid, rateLimitKey, isObject, readJson, sendEmpty, sendJson } from './http.ts';
import {
  INSTRUCTIONS_MAX,
  PASSWORD_MAX,
  PASSWORD_MIN,
  USERNAME_PATTERN,
  type AccountSettings,
  type SessionInfo,
  type User,
} from './protocol.ts';
import type { AttemptLimits, Gate, KnownAddresses, Limits, RateLimiter } from './ratelimit.ts';
import type { Auth, Sessions } from './sessions.ts';

const CREDENTIALS_BYTES = 4 * 1024;
/** Room for INSTRUCTIONS_MAX characters at their longest in JSON, plus the rest. */
const SETTINGS_BYTES = 32 * 1024;
const API_KEY_MAX = 1000;
const MODEL_MAX = 200;
const EFFORTS: ReadonlySet<unknown> = new Set(['low', 'medium', 'high', 'xhigh', 'max']);

export interface AccountContext {
  readonly db: Database;
  readonly sessions: Sessions;
  readonly limiter: RateLimiter;
  readonly known: KnownAddresses;
  readonly gate: Gate;
  readonly limits: Limits;
  readonly scrypt: ScryptCost;
  readonly allowSignup: boolean;
  readonly maxUsers: number;
  readonly now: () => number;
}

const badCredentials = (status: number): HttpError => new HttpError(status, 'bad_credentials', 'Wrong username or password.');

interface Taken {
  /** This address's counter for the name: cleared by a success. */
  readonly userKey: string;
  /** The name's counter over all addresses (null when not counted): a success gives its attempt back. */
  readonly nameKey: string | null;
}

function limit(ctx: AccountContext, req: IncomingMessage, route: string, rule: AttemptLimits, username: string): Taken {
  const address = rateLimitKey(clientAddress(req));
  const userKey = `${route} ${address} ${username}`;
  const nameKey =
    rule.perName === undefined || ctx.known.has(address, username) ? null : `${route} * ${username}`;
  // The per-address count first, so a flood of names does not fill the table,
  // and the name's own last, so one address cannot use it up.
  const wait =
    ctx.limiter.take(`${route} ${address}`, rule.perIp, rule.windowMs) ||
    ctx.limiter.take(userKey, rule.perUser, rule.windowMs) ||
    (nameKey === null ? 0 : ctx.limiter.take(nameKey, rule.perName!, rule.windowMs));
  if (wait > 0) {
    throw new HttpError(429, 'rate_limited', 'Too many attempts. Try again later.', { retryAfterS: Math.ceil(wait / 1000) });
  }
  return { userKey, nameKey };
}

/** This request just gave the password of `name`. */
function remember(ctx: AccountContext, req: IncomingMessage, name: string): void {
  ctx.known.add(rateLimitKey(clientAddress(req)), name);
}

async function newPasswordRecord(ctx: AccountContext, password: string, userId: string, dek: Buffer): Promise<PasswordRecord> {
  const salt = randomBytes(SALT_BYTES);
  const keys = await ctx.gate.run(() => derivePasswordKeys(password, salt, ctx.scrypt));
  return {
    salt,
    scrypt_n: ctx.scrypt.N,
    scrypt_r: ctx.scrypt.r,
    scrypt_p: ctx.scrypt.p,
    verifier: keys.verifier,
    wrapped_dek: seal(keys.kek, dek, ['dek', userId]),
  };
}

/** The user's data key when the password is right, else null. An unknown user costs the same derivation. */
async function openWithPassword(ctx: AccountContext, user: UserRow | undefined, password: string): Promise<Buffer | null> {
  const salt = user?.salt ?? Buffer.alloc(SALT_BYTES);
  const cost = user ? { N: user.scrypt_n, r: user.scrypt_r, p: user.scrypt_p } : ctx.scrypt;
  const keys = await ctx.gate.run(() => derivePasswordKeys(password, salt, cost));
  const matches = timingSafeEqual(keys.verifier, user?.verifier ?? randomBytes(KEY_BYTES));
  if (!user || !matches) return null;
  return unseal(keys.kek, user.wrapped_dek, ['dek', user.id]);
}

/** True while the user's password is still the one `checked` was read with. */
function unchanged(ctx: AccountContext, checked: UserRow): boolean {
  const current = ctx.db.userById(checked.id);
  return current !== undefined && Buffer.compare(current.salt, checked.salt) === 0;
}

const signupOpen = (ctx: AccountContext): boolean => ctx.allowSignup && ctx.db.userCount() < ctx.maxUsers;

const signupClosed = (ctx: AccountContext): HttpError =>
  new HttpError(
    403,
    'signup_disabled',
    ctx.allowSignup ? 'This server does not take any more accounts.' : 'New accounts are turned off on this server.',
  );

export function sessionInfo(ctx: AccountContext, req: IncomingMessage, res: ServerResponse): void {
  const auth = ctx.sessions.find(req, res);
  const info: SessionInfo = {
    app: 'quickwb',
    user: auth ? { id: auth.userId, username: auth.username } : null,
    signupAllowed: signupOpen(ctx),
  };
  sendJson(res, 200, info);
}

export async function register(ctx: AccountContext, req: IncomingMessage, res: ServerResponse): Promise<void> {
  if (!signupOpen(ctx)) throw signupClosed(ctx);
  const body = await readJson(req, CREDENTIALS_BYTES);
  const { username, password } = body;
  if (typeof username !== 'string' || !USERNAME_PATTERN.test(username)) {
    throw invalid('Usernames are 3 to 32 letters, digits, dots, dashes or underscores.');
  }
  if (typeof password !== 'string' || password.length < PASSWORD_MIN || password.length > PASSWORD_MAX) {
    throw invalid(`Passwords are ${PASSWORD_MIN} to ${PASSWORD_MAX} characters.`);
  }
  const name = username.toLowerCase();
  limit(ctx, req, 'register', ctx.limits.register, name);

  const taken = new HttpError(409, 'username_taken', 'That username is taken.');
  if (ctx.db.userByName(name)) throw taken;
  const user: User = { id: randomId(), username: name };
  const dek = randomBytes(KEY_BYTES);
  const record = await newPasswordRecord(ctx, password, user.id, dek);
  ctx.db.transaction(() => {
    if (ctx.db.userByName(name)) throw taken; // registered while we were deriving
    if (!signupOpen(ctx)) throw signupClosed(ctx);
    ctx.sessions.end(req);
    ctx.db.insertUser(user.id, name, record, ctx.now());
    ctx.sessions.start(req, res, user.id, dek);
  });
  remember(ctx, req, name);
  sendJson(res, 201, { user });
}

export async function login(ctx: AccountContext, req: IncomingMessage, res: ServerResponse): Promise<void> {
  const body = await readJson(req, CREDENTIALS_BYTES);
  const { username, password } = body;
  if (typeof username !== 'string' || typeof password !== 'string') throw invalid();
  // Nothing outside these shapes can have been registered.
  if (!USERNAME_PATTERN.test(username) || password.length < PASSWORD_MIN || password.length > PASSWORD_MAX) {
    throw badCredentials(401);
  }
  const name = username.toLowerCase();
  const attempt = limit(ctx, req, 'login', ctx.limits.login, name);

  const found = ctx.db.userByName(name);
  const dek = await openWithPassword(ctx, found, password);
  if (!found || !dek) throw badCredentials(401);
  ctx.db.transaction(() => {
    if (!unchanged(ctx, found)) throw badCredentials(401); // password changed or account deleted meanwhile
    ctx.sessions.end(req);
    ctx.sessions.start(req, res, found.id, dek);
  });
  ctx.limiter.reset(attempt.userKey);
  if (attempt.nameKey !== null) ctx.limiter.refund(attempt.nameKey);
  remember(ctx, req, name);
  sendJson(res, 200, { user: { id: found.id, username: found.username } satisfies User });
}

export function logout(ctx: AccountContext, req: IncomingMessage, res: ServerResponse): void {
  ctx.sessions.end(req);
  ctx.sessions.clearCookie(req, res);
  sendEmpty(res);
}

export async function changePassword(ctx: AccountContext, auth: Auth, req: IncomingMessage, res: ServerResponse): Promise<void> {
  const body = await readJson(req, CREDENTIALS_BYTES);
  const { currentPassword, newPassword } = body;
  if (typeof currentPassword !== 'string' || typeof newPassword !== 'string') throw invalid();
  if (newPassword.length < PASSWORD_MIN || newPassword.length > PASSWORD_MAX) {
    throw invalid(`Passwords are ${PASSWORD_MIN} to ${PASSWORD_MAX} characters.`);
  }
  const attempt = limit(ctx, req, 'password', ctx.limits.password, auth.username);
  const user = ctx.db.userById(auth.userId);
  if (!user || currentPassword.length > PASSWORD_MAX || !(await openWithPassword(ctx, user, currentPassword))) {
    throw badCredentials(403);
  }
  const record = await newPasswordRecord(ctx, newPassword, auth.userId, auth.dek);
  ctx.db.transaction(() => {
    ctx.sessions.stillValid(auth);
    if (!unchanged(ctx, user)) throw badCredentials(403);
    ctx.db.updatePassword(auth.userId, record);
    ctx.db.deleteUserSessions(auth.userId);
    ctx.sessions.start(req, res, auth.userId, auth.dek);
  });
  if (attempt.nameKey !== null) ctx.limiter.refund(attempt.nameKey);
  ctx.known.forget(auth.username);
  remember(ctx, req, auth.username);
  sendEmpty(res);
}

export async function deleteAccount(ctx: AccountContext, auth: Auth, req: IncomingMessage, res: ServerResponse): Promise<void> {
  const body = await readJson(req, CREDENTIALS_BYTES);
  const { password } = body;
  if (typeof password !== 'string') throw invalid();
  limit(ctx, req, 'password', ctx.limits.password, auth.username);
  const user = ctx.db.userById(auth.userId);
  if (!user || password.length > PASSWORD_MAX || !(await openWithPassword(ctx, user, password))) throw badCredentials(403);
  ctx.db.transaction(() => {
    ctx.sessions.stillValid(auth);
    if (!unchanged(ctx, user)) throw badCredentials(403);
    ctx.db.deleteUser(auth.userId);
  });
  ctx.known.forget(auth.username);
  ctx.sessions.clearCookie(req, res);
  sendEmpty(res);
}

function parseSettings(value: unknown): AccountSettings | null {
  if (!isObject(value)) return null;
  const { apiKey, model } = value;
  if (typeof apiKey !== 'string' || apiKey.length > API_KEY_MAX) return null;
  if (typeof model !== 'string' || model.length > MODEL_MAX) return null;
  const { effort, showWork, visuals, instructions, showThinking } = value;
  if (effort !== undefined && !EFFORTS.has(effort)) return null;
  if (instructions !== undefined && (typeof instructions !== 'string' || instructions.length > INSTRUCTIONS_MAX)) return null;
  for (const flag of [showWork, visuals, showThinking]) if (flag !== undefined && typeof flag !== 'boolean') return null;
  // Only what was sent is stored: absent means the default.
  const options = Object.fromEntries(
    Object.entries({ effort, showWork, visuals, instructions, showThinking }).filter(([, v]) => v !== undefined),
  );
  return { apiKey, model, ...options };
}

export function getSettings(ctx: AccountContext, auth: Auth, res: ServerResponse): void {
  const sealed = ctx.db.settings(auth.userId);
  let settings: AccountSettings | null = null;
  if (sealed) {
    const json = unseal(auth.dek, sealed, ['settings', auth.userId]).toString('utf8');
    settings = parseSettings(JSON.parse(json));
  }
  sendJson(res, 200, { settings });
}

export async function putSettings(ctx: AccountContext, auth: Auth, req: IncomingMessage, res: ServerResponse): Promise<void> {
  const settings = parseSettings(await readJson(req, SETTINGS_BYTES));
  if (!settings) throw invalid();
  ctx.sessions.stillValid(auth);
  ctx.db.setSettings(auth.userId, seal(auth.dek, Buffer.from(JSON.stringify(settings), 'utf8'), ['settings', auth.userId]));
  sendEmpty(res);
}
