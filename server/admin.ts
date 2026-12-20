/**
 * The admin routes, /api/admin/* (contract: protocol-admin.ts).
 *
 * Every route needs a cookie session of an admin (sessions.ts requireAdmin,
 * which reads the role fresh on every request); an access token gets 403
 * 'token_not_allowed', anyone else 403 'forbidden', and an unknown user 404
 * only after that, so nobody else can probe which ids exist. A route that
 * waits for a body checks again, inside the transaction that makes the change,
 * that the caller is still signed in and still an active admin.
 *
 * Guards, in this order: 404 'not_found', 409 'last_admin' (the change would
 * leave no active admin: settings.ts isLastAdmin; checked before 'self' so
 * the only admin is told what to do first), 409 'self' (ban, delete, deny or
 * demote oneself), 409 'wrong_state' (approve / deny of a user who is not
 * pending, unban of one who is not banned).
 *
 * Every change writes one audit entry (settings.ts audit) in the same
 * transaction: the admin's username, an action code, the username or setting
 * acted on, and a short clear detail. Never anything sealed or secret: the
 * admin views show sizes, counts and timestamps only, never board names,
 * contents, file names or keys, and the per-user sizes are computed in SQL
 * from the size columns without reading any blob.
 *
 * Live streams (ctx.live.revalidate, after the change has committed):
 *   ban, sign-out, role change  -> revalidate({ userId })
 *   delete, deny                -> nothing more (account.ts removeUser does it)
 * A ban also ends every session and access token and disables the pooled API
 * keys the user shared (org_keys.enabled = 0); an unban turns none of them
 * back on (the key's organization decides that).
 */
import { statSync } from 'node:fs';
import { removeUser } from './account.ts';
import type { Ctx, Methods, RouteRequest, UserPrincipal } from './context.ts';
import type { UserRow } from './db.ts';
import { HttpError, invalid, isObject, notFound, readBody, sendEmpty, sendJson } from './http.ts';
import { publicUser } from './profile.ts';
import { ID_PATTERN, NAME_CONTROL, type UserRole } from './protocol.ts';
import {
  AUDIT_PAGE,
  BAN_REASON_MAX,
  type AdminOverview,
  type AdminUser,
  type AuditEntry,
  type ServerStats,
  type UserStatus,
} from './protocol-admin.ts';
import { requireAdmin } from './sessions.ts';
import { audit, isLastAdmin, parseSettingsPatch } from './settings.ts';

/** Every admin body is a few fields. */
const BODY_BYTES = 4 * 1024;
const CONTROL = NAME_CONTROL;

/** One user as the admin list shows them: clear columns only, sizes summed from size columns. */
const ADMIN_USER_SELECT = `
  SELECT u.id, u.username, u.display_name, u.avatar_version, u.avatar_type, u.role, u.status, u.ban_reason,
         u.created_at, u.last_seen, u.quota_bytes,
         (SELECT COUNT(*) FROM boards b WHERE b.user_id = u.id) AS boards,
         (SELECT COALESCE(SUM(b.data_size), 0) FROM boards b WHERE b.user_id = u.id) +
         (SELECT COALESCE(SUM(a.size + length(a.meta)), 0) FROM assets a JOIN boards b ON b.id = a.board_id
          WHERE b.user_id = u.id) AS storage
  FROM users u`;

interface AdminUserRow {
  readonly id: string;
  readonly username: string;
  readonly display_name: string;
  readonly avatar_version: number;
  readonly avatar_type: string | null;
  readonly role: string;
  readonly status: string;
  readonly ban_reason: string;
  readonly created_at: number;
  readonly last_seen: number;
  readonly quota_bytes: number | null;
  readonly boards: number;
  readonly storage: number;
}

function toAdminUser(row: AdminUserRow): AdminUser {
  const status: UserStatus = row.status === 'pending' || row.status === 'banned' ? row.status : 'active';
  return {
    ...publicUser(row),
    role: row.role === 'admin' ? 'admin' : 'user',
    status,
    createdAt: row.created_at,
    lastSeen: row.last_seen,
    storageBytes: row.storage,
    quotaBytes: row.quota_bytes,
    boards: row.boards,
    banReason: row.ban_reason,
  };
}

function adminUser(ctx: Ctx, userId: string): AdminUser {
  const row = ctx.db.prepare(`${ADMIN_USER_SELECT} WHERE u.id = ?`).get(userId) as AdminUserRow | undefined;
  if (!row) throw notFound();
  return toAdminUser(row);
}

/** Pending first (they wait for someone), then newest first. */
function listUsers(ctx: Ctx): AdminUser[] {
  const rows = ctx.db
    .prepare(`${ADMIN_USER_SELECT} ORDER BY CASE u.status WHEN 'pending' THEN 0 ELSE 1 END, u.created_at DESC, u.rowid DESC`)
    .all() as unknown as AdminUserRow[];
  return rows.map(toAdminUser);
}

/** Size of the database file and its write-ahead log (0 for one that is not there). */
function databaseBytes(ctx: Ctx): number {
  const main = (ctx.db.prepare('PRAGMA database_list').all() as { name: string; file: string }[]).find((d) => d.name === 'main');
  if (!main?.file) return 0;
  let total = 0;
  for (const file of [main.file, `${main.file}-wal`]) {
    try {
      total += statSync(file).size;
    } catch {
      // No WAL right after a checkpoint.
    }
  }
  return total;
}

function overview(ctx: Ctx): AdminOverview {
  const counts = ctx.db
    .prepare(
      `SELECT
         (SELECT COUNT(*) FROM users) AS users,
         (SELECT COUNT(*) FROM users WHERE status = 'pending') AS pending,
         (SELECT COUNT(*) FROM users WHERE status = 'banned') AS banned,
         (SELECT COUNT(*) FROM boards) AS boards,
         (SELECT COUNT(*) FROM orgs) AS orgs,
         (SELECT COALESCE(SUM(data_size), 0) FROM boards) +
         (SELECT COALESCE(SUM(size + length(meta)), 0) FROM assets) AS storage`,
    )
    .get() as { users: number; pending: number; banned: number; boards: number; orgs: number; storage: number };
  const stats: ServerStats = {
    users: counts.users,
    pending: counts.pending,
    banned: counts.banned,
    boards: counts.boards,
    orgs: counts.orgs,
    storageBytes: counts.storage,
    databaseBytes: databaseBytes(ctx),
    liveConnections: ctx.live.connections(),
  };
  return { settings: ctx.settings.get(), stats };
}

function auditEntries(ctx: Ctx): AuditEntry[] {
  return ctx.db
    .prepare('SELECT at, actor, action, target, detail FROM audit_log ORDER BY id DESC LIMIT ?')
    .all(AUDIT_PAGE) as unknown as AuditEntry[];
}

// ---- guards

const conflict = (code: string, message: string): HttpError => new HttpError(409, code, message);
const forbidden = (): HttpError => new HttpError(403, 'forbidden', 'Only an admin can do this.');

/** Inside the change's transaction: the caller still holds the session and is still an active admin. */
function stillAdmin(ctx: Ctx, auth: UserPrincipal): void {
  ctx.sessions.stillValid(auth);
  const me = ctx.db.userById(auth.userId);
  if (!me || me.role !== 'admin' || me.status !== 'active') throw forbidden();
}

/** The target user, read inside the transaction; 404 when there is none. */
function target(ctx: Ctx, userId: string): UserRow {
  const user = ctx.db.userById(userId);
  if (!user) throw notFound();
  return user;
}

/** Before a ban, delete or demotion: the change must leave an active admin, and not be the caller's own. */
function notLastAdminNorSelf(ctx: Ctx, auth: UserPrincipal, user: UserRow, what: string): void {
  if (isLastAdmin(ctx, user.id)) {
    throw conflict('last_admin', 'This is the only admin of this server. Make someone else an admin first.');
  }
  if (user.id === auth.userId) throw conflict('self', `You cannot ${what} your own account.`);
}

/** The JSON object of the body; an empty body is {}. */
async function readObject(ctx: Ctx, r: RouteRequest): Promise<Record<string, unknown>> {
  const body = await readBody(r.req, BODY_BYTES, ctx.bodyPace);
  if (body.length === 0) return {};
  let value: unknown;
  try {
    value = JSON.parse(body.toString('utf8'));
  } catch {
    throw invalid('The request is not valid JSON.');
  }
  if (!isObject(value)) throw invalid();
  return value;
}

// ---- routes

async function updateSettings(ctx: Ctx, r: RouteRequest): Promise<void> {
  const auth = requireAdmin(ctx, r);
  const patch = parseSettingsPatch(await readObject(ctx, r));
  if (!patch) throw invalid('Signup is open, approval or closed; the numbers are whole and not negative.');
  // One synchronous block (no other request runs in between). The store
  // writes in its own transaction, which cannot be nested in another, so the
  // audit entries follow in theirs.
  stillAdmin(ctx, auth);
  const before = ctx.settings.get();
  const after = ctx.settings.update(patch);
  const changed = (Object.keys(patch) as (keyof typeof patch)[]).filter((key) => before[key] !== after[key]);
  ctx.db.transaction(() => {
    for (const key of changed) audit(ctx, auth.username, 'settings.update', key, `${before[key]} -> ${after[key]}`);
  });
  sendJson(r.res, 200, after);
}

function approve(ctx: Ctx, auth: UserPrincipal, r: RouteRequest, userId: string): void {
  ctx.db.transaction(() => {
    const user = target(ctx, userId);
    if (user.status !== 'pending') throw conflict('wrong_state', 'This account is not waiting for approval.');
    ctx.db.setStatus(user.id, 'active');
    audit(ctx, auth.username, 'user.approve', user.username);
  });
  sendJson(r.res, 200, adminUser(ctx, userId));
}

function deny(ctx: Ctx, auth: UserPrincipal, r: RouteRequest, userId: string): void {
  removeUser(ctx, target(ctx, userId).id, () => {
    const user = target(ctx, userId);
    if (user.id === auth.userId) throw conflict('self', 'You cannot deny your own account.');
    if (user.status !== 'pending') throw conflict('wrong_state', 'This account is not waiting for approval.');
    audit(ctx, auth.username, 'user.deny', user.username);
  });
  sendEmpty(r.res);
}

async function ban(ctx: Ctx, auth: UserPrincipal, r: RouteRequest, userId: string): Promise<void> {
  target(ctx, userId); // 404 before reading the body
  const { reason = '' } = await readObject(ctx, r);
  if (typeof reason !== 'string') throw invalid();
  const text = reason.trim();
  if (text.length > BAN_REASON_MAX || CONTROL.test(text)) {
    throw invalid(`A reason is at most ${BAN_REASON_MAX} characters on one line.`);
  }
  ctx.db.transaction(() => {
    stillAdmin(ctx, auth);
    const user = target(ctx, userId);
    notLastAdminNorSelf(ctx, auth, user, 'ban');
    ctx.db.setStatus(user.id, 'banned', text);
    ctx.db.deleteUserSessions(user.id);
    ctx.db.deleteUserTokens(user.id);
    ctx.db.prepare('UPDATE org_keys SET enabled = 0 WHERE owner_id = ?').run(user.id);
    audit(ctx, auth.username, 'user.ban', user.username, text);
  });
  ctx.live.revalidate({ userId });
  sendJson(r.res, 200, adminUser(ctx, userId));
}

function unban(ctx: Ctx, auth: UserPrincipal, r: RouteRequest, userId: string): void {
  ctx.db.transaction(() => {
    const user = target(ctx, userId);
    if (user.status !== 'banned') throw conflict('wrong_state', 'This account is not banned.');
    ctx.db.setStatus(user.id, 'active');
    audit(ctx, auth.username, 'user.unban', user.username);
  });
  sendJson(r.res, 200, adminUser(ctx, userId));
}

async function setRole(ctx: Ctx, auth: UserPrincipal, r: RouteRequest, userId: string): Promise<void> {
  target(ctx, userId);
  const { role } = await readObject(ctx, r);
  if (role !== 'user' && role !== 'admin') throw invalid('The role is user or admin.');
  const changed = ctx.db.transaction(() => {
    stillAdmin(ctx, auth);
    const user = target(ctx, userId);
    if (user.role === role) return false;
    if (role === 'user') notLastAdminNorSelf(ctx, auth, user, 'demote');
    ctx.db.setRole(user.id, role satisfies UserRole);
    audit(ctx, auth.username, 'user.role', user.username, role);
    return true;
  });
  if (changed) ctx.live.revalidate({ userId });
  sendJson(r.res, 200, adminUser(ctx, userId));
}

async function setQuota(ctx: Ctx, auth: UserPrincipal, r: RouteRequest, userId: string): Promise<void> {
  target(ctx, userId);
  const { quotaBytes } = await readObject(ctx, r);
  if (quotaBytes !== null && (typeof quotaBytes !== 'number' || !Number.isSafeInteger(quotaBytes) || quotaBytes < 0)) {
    throw invalid('The quota is a whole number of bytes, or null for the server default.');
  }
  ctx.db.transaction(() => {
    stillAdmin(ctx, auth);
    const user = target(ctx, userId);
    ctx.db.prepare('UPDATE users SET quota_bytes = ? WHERE id = ?').run(quotaBytes, user.id);
    audit(ctx, auth.username, 'user.quota', user.username, quotaBytes === null ? 'default' : String(quotaBytes));
  });
  sendJson(r.res, 200, adminUser(ctx, userId));
}

function signOut(ctx: Ctx, auth: UserPrincipal, r: RouteRequest, userId: string): void {
  ctx.db.transaction(() => {
    const user = target(ctx, userId);
    ctx.db.deleteUserSessions(user.id);
    ctx.db.deleteUserTokens(user.id);
    audit(ctx, auth.username, 'user.signout', user.username);
  });
  ctx.live.revalidate({ userId });
  sendEmpty(r.res);
}

function deleteUser(ctx: Ctx, auth: UserPrincipal, r: RouteRequest, userId: string): void {
  removeUser(ctx, target(ctx, userId).id, () => {
    const user = target(ctx, userId);
    notLastAdminNorSelf(ctx, auth, user, 'delete');
    audit(ctx, auth.username, 'user.delete', user.username);
  });
  sendEmpty(r.res);
}

type UserAction = (ctx: Ctx, auth: UserPrincipal, r: RouteRequest, userId: string) => void | Promise<void>;

const USER_ACTIONS: Readonly<Record<string, UserAction>> = {
  approve,
  deny,
  ban,
  unban,
  role: setRole,
  quota: setQuota,
  signout: signOut,
};

/** The methods of a path this module answers, or null (api.ts then asks the next module). */
export function routes(ctx: Ctx, r: RouteRequest): Methods | null {
  const [first, second, userId, action, ...rest] = r.segments;
  if (first !== 'admin' || rest.length > 0) return null;
  if (userId === undefined) {
    switch (second) {
      case 'overview':
        return {
          GET: () => {
            requireAdmin(ctx, r);
            sendJson(r.res, 200, overview(ctx));
          },
        };
      case 'settings':
        return { PATCH: () => updateSettings(ctx, r) };
      case 'users':
        return {
          GET: () => {
            requireAdmin(ctx, r);
            sendJson(r.res, 200, { users: listUsers(ctx) });
          },
        };
      case 'audit':
        return {
          GET: () => {
            requireAdmin(ctx, r);
            sendJson(r.res, 200, { entries: auditEntries(ctx) });
          },
        };
    }
    return null;
  }
  if (second !== 'users' || !ID_PATTERN.test(userId)) return null;
  if (action === undefined) return { DELETE: () => deleteUser(ctx, requireAdmin(ctx, r), r, userId) };
  const run = Object.hasOwn(USER_ACTIONS, action) ? USER_ACTIONS[action] : undefined;
  if (!run) return null;
  return { POST: () => run(ctx, requireAdmin(ctx, r), r, userId) };
}
