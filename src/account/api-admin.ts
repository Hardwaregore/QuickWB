/**
 * Client of the admin routes (wire contract: server/protocol-admin.ts), part
 * of the object createApi() returns as `api.admin`. Every answer is
 * validated like the rest of the client (api-wire.ts).
 */
import type { SignupMode, UserRole } from '../../server/protocol';
import type { AdminOverview, AdminUser, AuditEntry, ServerSettings, ServerStats, UserStatus } from '../../server/protocol-admin';
import { expect, isRec, list, num, oneOf, record, seg, str, toPublicUser, type Wire } from './api-wire';

export interface AdminClient {
  overview(): Promise<AdminOverview>;
  updateSettings(patch: Partial<ServerSettings>): Promise<ServerSettings>;
  /** Pending first, then newest first (the server's order). */
  users(): Promise<AdminUser[]>;
  approve(userId: string): Promise<AdminUser>;
  /** Deletes a pending account. */
  deny(userId: string): Promise<void>;
  ban(userId: string, reason?: string): Promise<AdminUser>;
  unban(userId: string): Promise<AdminUser>;
  setRole(userId: string, role: UserRole): Promise<AdminUser>;
  /** null = the server default. */
  setQuota(userId: string, quotaBytes: number | null): Promise<AdminUser>;
  /** Ends every session and access token of that user. */
  signOut(userId: string): Promise<void>;
  deleteUser(userId: string): Promise<void>;
  audit(): Promise<AuditEntry[]>;
}

const SIGNUP_MODES: readonly SignupMode[] = ['open', 'approval', 'closed'];
const STATUSES: readonly UserStatus[] = ['active', 'pending', 'banned'];

export function toServerSettings(v: unknown): ServerSettings | null {
  if (!isRec(v)) return null;
  const signup = oneOf(v.signup, SIGNUP_MODES);
  if (signup === null || typeof v.maxUsers !== 'number' || typeof v.defaultQuotaBytes !== 'number') return null;
  return { signup, maxUsers: num(v.maxUsers), defaultQuotaBytes: num(v.defaultQuotaBytes) };
}

function toStats(v: unknown): ServerStats {
  const s = isRec(v) ? v : {};
  return {
    users: num(s.users),
    pending: num(s.pending),
    banned: num(s.banned),
    boards: num(s.boards),
    orgs: num(s.orgs),
    storageBytes: num(s.storageBytes),
    databaseBytes: num(s.databaseBytes),
    liveConnections: num(s.liveConnections),
  };
}

export function toAdminUser(v: unknown): AdminUser | null {
  const user = toPublicUser(v);
  if (!user || !isRec(v)) return null;
  const status = oneOf(v.status, STATUSES);
  if (status === null) return null;
  return {
    ...user,
    role: v.role === 'admin' ? 'admin' : 'user',
    status,
    createdAt: num(v.createdAt),
    lastSeen: num(v.lastSeen),
    storageBytes: num(v.storageBytes),
    quotaBytes: typeof v.quotaBytes === 'number' && Number.isFinite(v.quotaBytes) ? v.quotaBytes : null,
    boards: num(v.boards),
    banReason: str(v.banReason),
  };
}

function toAuditEntry(v: unknown): AuditEntry | null {
  if (!isRec(v) || typeof v.action !== 'string') return null;
  return { at: num(v.at), actor: str(v.actor), action: v.action, target: str(v.target), detail: str(v.detail) };
}

export function adminClient(wire: Wire): AdminClient {
  const user = (userId: string, action: string): string => `admin/users/${seg(userId)}/${action}`;
  const adminUser = async (path: string, body: unknown = {}): Promise<AdminUser> => {
    const a = await wire.json('POST', path, body);
    return expect(a, toAdminUser(a.body));
  };
  return {
    async overview() {
      const a = await wire.json('GET', 'admin/overview');
      const b = record(a);
      return { settings: expect(a, toServerSettings(b.settings)), stats: toStats(b.stats) };
    },
    async updateSettings(patch) {
      const a = await wire.json('PATCH', 'admin/settings', patch);
      return expect(a, toServerSettings(a.body));
    },
    async users() {
      const a = await wire.json('GET', 'admin/users');
      return expect(a, list(record(a).users, toAdminUser));
    },
    approve: (userId) => adminUser(user(userId, 'approve')),
    async deny(userId) {
      await wire.json('POST', user(userId, 'deny'), {});
    },
    ban: (userId, reason) => adminUser(user(userId, 'ban'), reason === undefined ? {} : { reason }),
    unban: (userId) => adminUser(user(userId, 'unban')),
    setRole: (userId, role) => adminUser(user(userId, 'role'), { role }),
    setQuota: (userId, quotaBytes) => adminUser(user(userId, 'quota'), { quotaBytes }),
    async signOut(userId) {
      await wire.json('POST', user(userId, 'signout'), {});
    },
    async deleteUser(userId) {
      await wire.json('DELETE', `admin/users/${seg(userId)}`);
    },
    async audit() {
      const a = await wire.json('GET', 'admin/audit');
      return expect(a, list(record(a).entries, toAuditEntry));
    },
  };
}
