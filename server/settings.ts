/**
 * Server-wide settings, the audit log and who the admins are.
 *
 * ServerSettings (protocol-admin.ts) start as the environment's defaults
 * (config.ts); what an admin changes is stored in `server_settings` (one JSON
 * value per key) and wins from then on, over restarts.
 *
 * Admins (protocol-admin.ts): the first account made on an empty server,
 * unless QUICKWB_ADMINS is set (account.ts, inside the insert's transaction);
 * the oldest account of a v1 database, once, when it is upgraded (db.ts, which
 * records server_settings 'bootstrap.done'); and every EXISTING, active
 * account listed in QUICKWB_ADMINS when the server starts (bootstrapAdmins).
 * Registering a listed name does not make an admin at once, but it is only
 * deferred: the next start promotes that account, whoever registered it. So
 * an operator registers the listed names first (start-up warns about listed
 * names without an account while sign-up is not closed). Listed accounts
 * that are pending are activated and promoted only when the start would
 * otherwise leave no active admin at all; a banned one never.
 */
import type { Database } from './db.ts';
import type { Ctx } from './context.ts';
import type { ServerSettings } from './protocol-admin.ts';
import type { SignupMode } from './protocol.ts';

const SIGNUP_MODES: ReadonlySet<unknown> = new Set<SignupMode>(['open', 'approval', 'closed']);
/** Longest audit detail kept (characters). */
const DETAIL_MAX = 500;

export interface SettingsStore {
  get(): ServerSettings;
  /** Stores the given fields (validated: see parseSettingsPatch) and returns the result. */
  update(patch: Partial<ServerSettings>): ServerSettings;
  /** What the environment says, before anything stored. */
  readonly defaults: ServerSettings;
}

/** A valid patch, or null. Unknown fields are refused, so a typo is not silently ignored. */
export function parseSettingsPatch(value: unknown): Partial<ServerSettings> | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const patch: { -readonly [K in keyof ServerSettings]?: ServerSettings[K] } = {};
  for (const [key, field] of Object.entries(value as Record<string, unknown>)) {
    if (key === 'signup') {
      if (!SIGNUP_MODES.has(field)) return null;
      patch.signup = field as SignupMode;
    } else if (key === 'maxUsers') {
      if (typeof field !== 'number' || !Number.isSafeInteger(field) || field < 0) return null;
      patch.maxUsers = field;
    } else if (key === 'defaultQuotaBytes') {
      if (typeof field !== 'number' || !Number.isSafeInteger(field) || field < 0) return null;
      patch.defaultQuotaBytes = field;
    } else {
      return null;
    }
  }
  return patch;
}

export function createSettings(db: Database, defaults: ServerSettings): SettingsStore {
  const read = (): ServerSettings => {
    const stored: Record<string, unknown> = {};
    for (const row of db.prepare('SELECT key, value FROM server_settings').all() as { key: string; value: string }[]) {
      try {
        stored[row.key] = JSON.parse(row.value);
      } catch {
        // A damaged value falls back to the default.
      }
    }
    const valid: Partial<ServerSettings> = {};
    for (const [key, value] of Object.entries(stored)) Object.assign(valid, parseSettingsPatch({ [key]: value }) ?? {});
    return { ...defaults, ...valid };
  };
  let current = read();
  return {
    defaults,
    get: () => current,
    update(patch) {
      const checked = parseSettingsPatch(patch);
      if (!checked) throw new Error('Not a valid settings change.');
      db.transaction(() => {
        for (const [key, value] of Object.entries(checked)) {
          db.prepare(
            'INSERT INTO server_settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value',
          ).run(key, JSON.stringify(value));
        }
      });
      current = read();
      return current;
    },
  };
}

/** Quota of one user: their own, or the server default. */
export function quotaOf(ctx: Ctx, quotaBytes: number | null): number {
  return quotaBytes ?? ctx.settings.get().defaultQuotaBytes;
}

/**
 * Records one admin-relevant action. `actor` and `target` are usernames (or a
 * setting's name); never put anything sealed, a secret or a body in `detail`.
 */
export function audit(ctx: Pick<Ctx, 'db' | 'now'>, actor: string, action: string, target = '', detail = ''): void {
  ctx.db
    .prepare('INSERT INTO audit_log (at, actor, action, target, detail) VALUES (?, ?, ?, ?, ?)')
    .run(ctx.now(), actor, action, target, detail.slice(0, DETAIL_MAX));
}

/** The listed usernames, valid and lower-case. */
export function parseAdmins(list: string | undefined): string[] {
  return (list ?? '')
    .split(',')
    .map((name) => name.trim().toLowerCase())
    .filter((name) => name.length > 0);
}

function activeAdmins(ctx: Pick<Ctx, 'db'>): number {
  return (ctx.db.prepare("SELECT COUNT(*) AS n FROM users WHERE role = 'admin' AND status = 'active'").get() as { n: number }).n;
}

/**
 * At start-up: every listed username that names an existing, active account
 * becomes an admin. If the server still has no active admin after that, the
 * listed accounts that wait for approval are activated and made admin as well:
 * nobody else could ever approve them. Banned accounts are left alone, and no
 * account becomes admin for being the oldest.
 *
 * Then warns in the log about listed names nobody has registered while
 * sign-up is not closed (whoever registers one gets the role at a later
 * start), and about a server that has accounts but no active admin.
 */
export function bootstrapAdmins(ctx: Pick<Ctx, 'db' | 'now' | 'admins' | 'settings' | 'log'>): void {
  const missing: string[] = [];
  ctx.db.transaction(() => {
    const pending: { id: string; name: string }[] = [];
    for (const name of ctx.admins) {
      const user = ctx.db.userByName(name);
      if (!user) {
        missing.push(name);
        continue;
      }
      if (user.status === 'pending') pending.push({ id: user.id, name });
      if (user.status !== 'active' || user.role === 'admin') continue;
      ctx.db.setRole(user.id, 'admin');
      audit(ctx, 'server', 'admin.listed', name);
    }
    // Only when the active listed accounts made no admin: one of those could approve whoever waits.
    if (activeAdmins(ctx) > 0) return;
    for (const { id, name } of pending) {
      ctx.db.setStatus(id, 'active');
      ctx.db.setRole(id, 'admin');
      audit(ctx, 'server', 'admin.listed', name);
    }
  });
  const signup = ctx.settings.get().signup;
  if (signup !== 'closed') {
    const when = signup === 'open' ? 'at the next start' : 'at a later start, once approved or while there is no admin';
    for (const name of missing) {
      ctx.log(`[quickwb] QUICKWB_ADMINS lists "${name}", who has no account: whoever registers that name becomes an admin ${when}.`);
    }
  }
  if (activeAdmins(ctx) === 0 && ctx.db.userCount() > 0) {
    ctx.log('[quickwb] There is no active admin. Register an account, list it in QUICKWB_ADMINS and restart.');
  }
}

/** True when the user is an active admin and no other active admin exists (409 'last_admin' before they go). */
export function isLastAdmin(ctx: Pick<Ctx, 'db'>, userId: string): boolean {
  const user = ctx.db.userById(userId);
  if (!user || user.role !== 'admin' || user.status !== 'active') return false;
  return !ctx.db.prepare("SELECT 1 FROM users WHERE role = 'admin' AND status = 'active' AND id <> ? LIMIT 1").get(userId);
}
