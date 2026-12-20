/**
 * Wire contract of the admin routes (see protocol.ts for the conventions).
 * Every route needs a session of a user whose role is 'admin'; anyone else
 * gets 403 'forbidden'.
 *
 * Who is an admin: the first account made on an empty server (unless
 * QUICKWB_ADMINS is set); the oldest account of a database made before roles
 * existed (decided once, when it is upgraded); every EXISTING, active account
 * whose username is listed in QUICKWB_ADMINS (comma separated) when the server
 * starts (a listed name that registers later is an ordinary user until the
 * next start, whoever registered it; when that start would leave no active admin
 * at all, listed accounts waiting for approval are activated and promoted too); and
 * whoever an admin promotes.
 *
 *   GET    /api/admin/overview                -> AdminOverview
 *   PATCH  /api/admin/settings  Partial<ServerSettings> -> ServerSettings
 *   GET    /api/admin/users                   -> { users: AdminUser[] } pending first, then newest first
 *   POST   /api/admin/users/:id/approve       -> AdminUser   (pending -> active)
 *   POST   /api/admin/users/:id/deny          -> 204         (deletes a pending account)
 *   POST   /api/admin/users/:id/ban   { reason? } -> AdminUser (ends every session, access token and
 *                                             live connection; disables the pooled API keys they shared)
 *   POST   /api/admin/users/:id/unban         -> AdminUser
 *   POST   /api/admin/users/:id/role  { role: UserRole } -> AdminUser
 *   POST   /api/admin/users/:id/quota { quotaBytes: number | null } -> AdminUser (null = the server default)
 *   POST   /api/admin/users/:id/signout       -> 204         (ends every session and access token)
 *   DELETE /api/admin/users/:id               -> 204         (the user and everything they own)
 *   GET    /api/admin/audit                   -> { entries: AuditEntry[] } newest first, at most AUDIT_PAGE
 *
 * 404 'not_found' for an unknown user. 409 'self' when an admin would ban,
 * delete, deny or demote themselves; 409 'last_admin' when the change would
 * leave no active admin; 409 'wrong_state' (approve / deny of a user who is
 * not pending, unban of one who is not banned).
 *
 * An admin never sees anything encrypted: no board names, no contents, no keys.
 */
import type { PublicUser, SignupMode, UserRole } from './protocol.ts';

export const AUDIT_PAGE = 200;
export const BAN_REASON_MAX = 200;

export type UserStatus = 'active' | 'pending' | 'banned';

export interface ServerSettings {
  readonly signup: SignupMode;
  /** Registration stops at this many accounts. */
  readonly maxUsers: number;
  /** Storage per user (bytes) unless the user has their own. */
  readonly defaultQuotaBytes: number;
}

export interface AdminUser extends PublicUser {
  readonly role: UserRole;
  readonly status: UserStatus;
  /** ms since the epoch; lastSeen is 0 for "never". */
  readonly createdAt: number;
  readonly lastSeen: number;
  /** Bytes of board data and files the boards they own take. */
  readonly storageBytes: number;
  /** Their own quota, or null for the server default. */
  readonly quotaBytes: number | null;
  readonly boards: number;
  readonly banReason: string;
}

export interface ServerStats {
  readonly users: number;
  readonly pending: number;
  readonly banned: number;
  readonly boards: number;
  readonly orgs: number;
  /** Sum of every user's storageBytes. */
  readonly storageBytes: number;
  /** Size of the database file and its write-ahead log on disk. */
  readonly databaseBytes: number;
  /** People connected to live boards right now. */
  readonly liveConnections: number;
}

export interface AdminOverview {
  readonly settings: ServerSettings;
  readonly stats: ServerStats;
}

/** One admin action. `action` is a short code such as 'user.ban' or 'settings.update'. */
export interface AuditEntry {
  readonly at: number;
  readonly actor: string;
  readonly action: string;
  /** The username (or setting) acted on, '' when there is none. */
  readonly target: string;
  readonly detail: string;
}
