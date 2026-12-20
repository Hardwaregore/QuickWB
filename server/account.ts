/**
 * The account routes: session info, register, login, logout, password change,
 * account deletion and the encrypted settings.
 *
 * Login answers a wrong password and an unknown username alike, and runs the
 * same derivation for both, so neither the reply nor its timing says which
 * names exist. Only with the right password does it say that an account waits
 * for approval or is banned. Every password check is rate limited by address,
 * by address + username and by username alone (failures only), before it costs
 * anything. The last does not apply to an address that recently signed in as
 * that name, so that guessing at a name cannot lock its user out.
 *
 * Registration follows ServerSettings.signup: 'open', 'approval' (the account
 * is made 'pending' and gets no session until an admin approves it) or
 * 'closed', and stops at maxUsers accounts, which bounds the disk they fill.
 * The first account on an empty server is an active admin at once, decided
 * inside the transaction that inserts it (two racing registrations cannot both
 * be first), unless QUICKWB_ADMINS is set: then nobody becomes admin by
 * registering, and a listed name is promoted only at the next start
 * (settings.ts bootstrapAdmins). Every new account gets its key pair.
 *
 * A password change ends every session and access token of the account, the
 * caller's session included (a copied cookie must not outlive it), gives the
 * caller a new one, and ends the account's live streams. Logging out, and
 * signing in over an old session, end the live streams of the session that
 * ended. The only active admin cannot delete their own account (409
 * 'last_admin').
 */
import { randomBytes, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import type { Ctx, RouteRequest, UserPrincipal } from './context.ts';
import { derivePasswordKeys, generateKeyPair, KEY_BYTES, randomId, SALT_BYTES, seal, unseal } from './crypto.ts';
import type { PasswordRecord, UserRow, UserStatus } from './db.ts';
import { clientAddress, HttpError, invalid, isObject, rateLimitKey, readJson, sendEmpty, sendJson } from './http.ts';
import { currentUser, userOf } from './profile.ts';
import {
  INSTRUCTIONS_MAX,
  PASSWORD_MAX,
  PASSWORD_MIN,
  USERNAME_PATTERN,
  type AccountSettings,
  type RegisterPending,
  type SessionInfo,
  type User,
} from './protocol.ts';
import type { AttemptLimits } from './ratelimit.ts';
import { ensureKeyPair, requireSession } from './sessions.ts';
import { audit, isLastAdmin } from './settings.ts';

const CREDENTIALS_BYTES = 4 * 1024;
/** Room for INSTRUCTIONS_MAX characters at their longest in JSON, plus the rest. */
const SETTINGS_BYTES = 32 * 1024;
const API_KEY_MAX = 1000;
const MODEL_MAX = 200;
const KEY_SOURCE_MAX = 250;
const EFFORTS: ReadonlySet<unknown> = new Set(['low', 'medium', 'high', 'xhigh', 'max']);

const badCredentials = (status: number): HttpError => new HttpError(status, 'bad_credentials', 'Wrong username or password.');

interface Taken {
  /** This address's counter for the name: cleared by a success. */
  readonly userKey: string;
  /** The name's counter over all addresses (null when not counted): a success gives its attempt back. */
  readonly nameKey: string | null;
}

function limit(ctx: Ctx, req: IncomingMessage, route: string, rule: AttemptLimits, username: string): Taken {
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
function remember(ctx: Ctx, req: IncomingMessage, name: string): void {
  ctx.known.add(rateLimitKey(clientAddress(req)), name);
}

async function newPasswordRecord(ctx: Ctx, password: string, userId: string, dek: Buffer): Promise<PasswordRecord> {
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
async function openWithPassword(ctx: Ctx, user: UserRow | undefined, password: string): Promise<Buffer | null> {
  const salt = user?.salt ?? Buffer.alloc(SALT_BYTES);
  const cost = user ? { N: user.scrypt_n, r: user.scrypt_r, p: user.scrypt_p } : ctx.scrypt;
  const keys = await ctx.gate.run(() => derivePasswordKeys(password, salt, cost));
  const matches = timingSafeEqual(keys.verifier, user?.verifier ?? randomBytes(KEY_BYTES));
  if (!user || !matches) return null;
  return unseal(keys.kek, user.wrapped_dek, ['dek', user.id]);
}

/** True while the user's password is still the one `checked` was read with. */
function unchanged(ctx: Ctx, checked: UserRow): boolean {
  const current = ctx.db.userById(checked.id);
  return current !== undefined && Buffer.compare(current.salt, checked.salt) === 0;
}

/** Registering is possible right now. */
function signupOpen(ctx: Ctx): boolean {
  const settings = ctx.settings.get();
  return settings.signup !== 'closed' && ctx.db.userCount() < settings.maxUsers;
}

const signupClosed = (ctx: Ctx): HttpError =>
  new HttpError(
    403,
    'signup_disabled',
    ctx.settings.get().signup === 'closed' ? 'New accounts are turned off on this server.' : 'This server does not take any more accounts.',
  );

export function sessionInfo(ctx: Ctx, r: RouteRequest): void {
  // The cookie only: this tells the app who is signed in, not what a token is.
  const auth = r.cookiesTrusted ? ctx.sessions.find(r.req, r.res) : null;
  const info: SessionInfo = {
    app: 'quickwb',
    user: auth ? currentUser(ctx, auth) : null,
    signupAllowed: signupOpen(ctx),
    signup: ctx.settings.get().signup,
    features: { latex: ctx.features.latex },
  };
  sendJson(r.res, 200, info);
}

export async function register(ctx: Ctx, r: RouteRequest): Promise<void> {
  const { req, res } = r;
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
  const id = randomId();
  const dek = randomBytes(KEY_BYTES);
  const record = await newPasswordRecord(ctx, password, id, dek);
  const pair = generateKeyPair();
  let ended: Buffer[] = [];
  const created = ctx.db.transaction((): { role: User['role']; status: UserStatus } => {
    if (ctx.db.userByName(name)) throw taken; // registered while we were deriving
    if (!signupOpen(ctx)) throw signupClosed(ctx);
    // Decided here, inside the insert's transaction; QUICKWB_ADMINS turns the rule off.
    const first = ctx.admins.size === 0 && ctx.db.userCount() === 0;
    const status: UserStatus = first || ctx.settings.get().signup === 'open' ? 'active' : 'pending';
    const role = first ? 'admin' : 'user';
    ctx.db.insertUser(id, name, record, ctx.now(), {
      role,
      status,
      publicKey: pair.publicKey,
      privateKey: seal(dek, pair.privateKey, ['user-key', id]),
    });
    if (first) audit(ctx, name, 'admin.first', name);
    if (status === 'pending') audit(ctx, name, 'user.register_pending', name);
    if (status === 'active') {
      ended = ctx.sessions.end(req);
      ctx.sessions.start(req, res, id, dek);
    }
    return { role, status };
  });
  revalidateSessions(ctx, ended);
  remember(ctx, req, name);
  if (created.status === 'pending') {
    sendJson(res, 202, { pending: true } satisfies RegisterPending);
    return;
  }
  sendJson(res, 201, { user: { id, username: name, displayName: '', avatar: 0, role: created.role } satisfies User });
}

/**
 * Checks a username and a password exactly as signing in does: the same
 * shapes, limits, derivation and timing. Starts nothing. The caller then calls
 * mayStillSignIn inside the transaction that acts on it. For oauth.ts too.
 */
export async function checkPassword(ctx: Ctx, req: IncomingMessage, username: unknown, password: unknown): Promise<{ found: UserRow; dek: Buffer }> {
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
  // The password was right: from here on the reply may say what is wrong with the account.
  ctx.limiter.reset(attempt.userKey);
  if (attempt.nameKey !== null) ctx.limiter.refund(attempt.nameKey);
  remember(ctx, req, name);
  return { found, dek };
}

/**
 * Inside a transaction, after checkPassword: the account as it is now, when
 * it may sign in (and its key pair, made if it has none).
 */
export function mayStillSignIn(ctx: Ctx, found: UserRow, dek: Buffer): UserRow {
  const current = ctx.db.userById(found.id);
  if (!current || !unchanged(ctx, found)) throw badCredentials(401); // password changed or account deleted meanwhile
  if (current.status === 'pending') {
    throw new HttpError(403, 'pending_approval', 'Your account is waiting for an admin to approve it.');
  }
  if (current.status === 'banned') {
    const reason = current.ban_reason ? ` Reason: ${current.ban_reason}` : '';
    throw new HttpError(403, 'banned', `This account has been banned.${reason}`);
  }
  if (current.public_key === null) ensureKeyPair(ctx.db, current.id, dek);
  return current;
}

export async function login(ctx: Ctx, r: RouteRequest): Promise<void> {
  const { req, res } = r;
  const body = await readJson(req, CREDENTIALS_BYTES);
  const { found, dek } = await checkPassword(ctx, req, body['username'], body['password']);
  let ended: Buffer[] = [];
  const user = ctx.db.transaction((): UserRow => {
    const current = mayStillSignIn(ctx, found, dek);
    ended = ctx.sessions.end(req);
    ctx.sessions.start(req, res, found.id, dek);
    return current;
  });
  revalidateSessions(ctx, ended);
  sendJson(res, 200, { user: userOf(user) });
}

/** Streams opened with sessions that just ended (after the change has committed). */
function revalidateSessions(ctx: Ctx, ended: readonly Buffer[]): void {
  for (const tokenHash of ended) ctx.live.revalidate({ tokenHash });
}

export function logout(ctx: Ctx, r: RouteRequest): void {
  revalidateSessions(ctx, ctx.sessions.end(r.req));
  ctx.sessions.clearCookie(r.req, r.res);
  sendEmpty(r.res);
}

export async function changePassword(ctx: Ctx, r: RouteRequest): Promise<void> {
  const auth = requireSession(ctx, r);
  const { req, res } = r;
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
    ctx.db.deleteUserTokens(auth.userId);
    ctx.sessions.start(req, res, auth.userId, auth.dek);
  });
  // Streams opened with the sessions and tokens that just ended.
  ctx.live.revalidate({ userId: auth.userId });
  if (attempt.nameKey !== null) ctx.limiter.refund(attempt.nameKey);
  ctx.known.forget(auth.username);
  remember(ctx, req, auth.username);
  sendEmpty(res);
}

/**
 * Deletes a user and everything they own. An organization they own goes to
 * its oldest active admin, else its oldest active member, counting only
 * accounts that are active (not banned); without either it is deleted (its
 * boards go back to their owners). Afterwards the live streams
 * are checked again: theirs, those on their boards (whose rooms close without
 * saving) and those on the boards of an organization that went with them.
 * `check` runs first inside the transaction (and may throw to call it off).
 * For admin.ts too.
 */
export function removeUser(ctx: Ctx, userId: string, check: () => void = () => {}): void {
  const touched = new Set<string>();
  ctx.db.transaction(() => {
    check();
    for (const row of ctx.db.ownedBoards(userId)) touched.add(row.id);
    const orgs = ctx.db.prepare("SELECT org_id FROM org_members WHERE user_id = ? AND role = 'owner'").all(userId) as { org_id: string }[];
    for (const { org_id: orgId } of orgs) {
      const heir = ctx.db
        .prepare(
          `SELECT m.user_id FROM org_members m JOIN users u ON u.id = m.user_id AND u.status = 'active'
           WHERE m.org_id = ? AND m.user_id <> ? AND m.status = 'active'
           ORDER BY CASE m.role WHEN 'admin' THEN 0 ELSE 1 END, m.joined_at, m.rowid LIMIT 1`,
        )
        .get(orgId, userId) as { user_id: string } | undefined;
      if (heir) {
        ctx.db.prepare("UPDATE org_members SET role = 'owner' WHERE org_id = ? AND user_id = ?").run(orgId, heir.user_id);
      } else {
        // Its boards stay with their owners, as personal boards.
        for (const { id } of ctx.db.prepare('SELECT id FROM boards WHERE org_id = ?').all(orgId) as { id: string }[]) touched.add(id);
        ctx.db.prepare('UPDATE boards SET org_id = NULL, org_wrapped_key = NULL WHERE org_id = ?').run(orgId);
        ctx.db.prepare('DELETE FROM orgs WHERE id = ?').run(orgId);
      }
    }
    ctx.db.deleteUser(userId);
  });
  ctx.live.revalidate({ userId });
  for (const boardId of touched) ctx.live.revalidate({ boardId });
}

export async function deleteAccount(ctx: Ctx, r: RouteRequest): Promise<void> {
  const auth = requireSession(ctx, r);
  const { req, res } = r;
  const body = await readJson(req, CREDENTIALS_BYTES);
  const { password } = body;
  if (typeof password !== 'string') throw invalid();
  limit(ctx, req, 'password', ctx.limits.password, auth.username);
  const user = ctx.db.userById(auth.userId);
  if (!user || password.length > PASSWORD_MAX || !(await openWithPassword(ctx, user, password))) throw badCredentials(403);
  removeUser(ctx, auth.userId, () => {
    ctx.sessions.stillValid(auth);
    if (!unchanged(ctx, user)) throw badCredentials(403);
    if (isLastAdmin(ctx, auth.userId)) {
      throw new HttpError(409, 'last_admin', 'You are the only admin of this server. Make someone else an admin first.');
    }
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
  const { effort, showWork, visuals, instructions, showThinking, keySource, annotate } = value;
  if (effort !== undefined && !EFFORTS.has(effort)) return null;
  if (instructions !== undefined && (typeof instructions !== 'string' || instructions.length > INSTRUCTIONS_MAX)) return null;
  for (const flag of [showWork, visuals, showThinking, annotate]) if (flag !== undefined && typeof flag !== 'boolean') return null;
  if (keySource !== undefined && (typeof keySource !== 'string' || !/^(own|org:[A-Za-z0-9_-]{1,200})$/.test(keySource))) return null;
  if (typeof keySource === 'string' && keySource.length > KEY_SOURCE_MAX) return null;
  // Only what was sent is stored: absent means the default.
  const options = Object.fromEntries(
    Object.entries({ effort, showWork, visuals, instructions, showThinking, keySource, annotate }).filter(([, v]) => v !== undefined),
  );
  return { apiKey, model, ...options };
}

export function getSettings(ctx: Ctx, auth: UserPrincipal, r: RouteRequest): void {
  const sealed = ctx.db.settings(auth.userId);
  let settings: AccountSettings | null = null;
  if (sealed) {
    const json = unseal(auth.dek, sealed, ['settings', auth.userId]).toString('utf8');
    settings = parseSettings(JSON.parse(json));
  }
  sendJson(r.res, 200, { settings });
}

export async function putSettings(ctx: Ctx, auth: UserPrincipal, r: RouteRequest): Promise<void> {
  const settings = parseSettings(await readJson(r.req, SETTINGS_BYTES));
  if (!settings) throw invalid();
  ctx.sessions.stillValid(auth);
  ctx.db.setSettings(auth.userId, seal(auth.dek, Buffer.from(JSON.stringify(settings), 'utf8'), ['settings', auth.userId]));
  sendEmpty(r.res);
}
