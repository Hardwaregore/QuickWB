/**
 * The SQLite database: <dataDir>/quickwb.sqlite, readable by its owner only.
 *
 * In the clear: ids, sizes, versions, timestamps, usernames, display names,
 * avatars, roles, statuses, organization policies and who belongs where.
 * Everything that is user content arrives here already sealed (crypto.ts):
 * settings, board names, board data, asset names, types and bytes, views,
 * organization names, pooled API keys, token names. This module never sees a
 * key. OAuth (schema v3, oauth.ts) adds four tables: the clients that
 * registered themselves (their names and redirect addresses are a stranger's
 * own claims, in the clear), which user connected which client with what
 * scope, and the hashes of authorization codes and tokens, each with the
 * user's data key wrapped under a key derived from that secret. Schema v4 adds
 * board_links.opened_at: when a link was last opened, never by whom. Large blobs are the last columns of their table, so listing, session
 * and quota queries do not read through them (SQLite walks a row's overflow
 * pages to reach a later column).
 *
 * The current schema is made directly on a fresh database. A v2 database gets
 * the OAuth tables at open (v3 changes nothing else), a v2 or v3 one the column
 * of v4. A v1 database is migrated
 * at open in one transaction: the three tables that gain columns are rebuilt
 * (ADD COLUMN could only append them after the large blobs), the new tables
 * are created, every board gets a live epoch, and the oldest account becomes
 * the admin (v1 had no roles). That last rule runs only there, once, and is
 * recorded as server_settings 'bootstrap.done'; later starts never pick an
 * admin by age.
 *
 * Markers that let a board's key change without one long transaction:
 * boards.wrapped_key NULL = a legacy board (name and data sealed with the
 * owner's DEK); assets.key_gen 0 = that file is still sealed the legacy way,
 * 1 = with the board key. Readers go by the row's own marker.
 *
 * boards.live_epoch / live_seq: where the stored data stands in the board's
 * live history (protocol-live.ts). A room's save writes them; anything else
 * that rewrites the data gives the board a new epoch. boards.live_acks: the
 * room's last answer per peer (live.ts), written with them and believed only
 * while its own epoch is the stored one, so a batch retried after its room
 * closed is not applied twice (small: bounded in live.ts, NULL when there
 * are none; it goes before data, which stays the last column).
 *
 * Feature modules write their own SQL through prepare() and transaction().
 *
 * Nothing is opened at import time, and node:sqlite itself is loaded on first
 * use (vite.config.ts imports the server while it only builds).
 */
import { chmodSync, closeSync, mkdirSync, openSync } from 'node:fs';
import { join } from 'node:path';
import type { DatabaseSync, StatementSync } from 'node:sqlite';

export const DB_FILE = 'quickwb.sqlite';
export const SCHEMA_VERSION = 4;

/** `%` is replaced by the table's name (the v1 migration builds `<name>_v2` first). */
const TABLES: readonly (readonly [string, string])[] = [
  [
    'users',
    `CREATE TABLE % (
  id TEXT PRIMARY KEY,
  username TEXT NOT NULL UNIQUE,
  salt BLOB NOT NULL,
  scrypt_n INTEGER NOT NULL,
  scrypt_r INTEGER NOT NULL,
  scrypt_p INTEGER NOT NULL,
  verifier BLOB NOT NULL,
  wrapped_dek BLOB NOT NULL,
  created_at INTEGER NOT NULL,
  role TEXT NOT NULL DEFAULT 'user',
  status TEXT NOT NULL DEFAULT 'active',
  ban_reason TEXT NOT NULL DEFAULT '',
  display_name TEXT NOT NULL DEFAULT '',
  avatar_version INTEGER NOT NULL DEFAULT 0,
  avatar_type TEXT,
  quota_bytes INTEGER,
  last_seen INTEGER NOT NULL DEFAULT 0,
  public_key BLOB,
  private_key BLOB,
  settings BLOB,
  avatar BLOB
) STRICT`,
  ],
  [
    'sessions',
    `CREATE TABLE % (
  token_hash BLOB PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  wrapped_dek BLOB NOT NULL,
  expires_at INTEGER NOT NULL
) STRICT`,
  ],
  [
    'orgs',
    `CREATE TABLE % (
  id TEXT PRIMARY KEY,
  policy TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  name BLOB NOT NULL
) STRICT`,
  ],
  [
    'boards',
    `CREATE TABLE % (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  version INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  data_size INTEGER NOT NULL,
  org_id TEXT REFERENCES orgs(id) ON DELETE SET NULL,
  live_epoch TEXT,
  live_seq INTEGER NOT NULL DEFAULT 0,
  name BLOB NOT NULL,
  wrapped_key BLOB,
  org_wrapped_key BLOB,
  live_acks TEXT,
  data BLOB
) STRICT`,
  ],
  [
    'assets',
    `CREATE TABLE % (
  board_id TEXT NOT NULL REFERENCES boards(id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  size INTEGER NOT NULL,
  created_at INTEGER NOT NULL DEFAULT 0,
  key_gen INTEGER NOT NULL DEFAULT 0,
  meta BLOB NOT NULL,
  bytes BLOB NOT NULL,
  PRIMARY KEY (board_id, id)
) STRICT`,
  ],
  ['server_settings', 'CREATE TABLE % (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT'],
  [
    'audit_log',
    `CREATE TABLE % (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at INTEGER NOT NULL,
  actor TEXT NOT NULL,
  action TEXT NOT NULL,
  target TEXT NOT NULL,
  detail TEXT NOT NULL
) STRICT`,
  ],
  [
    'board_members',
    `CREATE TABLE % (
  board_id TEXT NOT NULL REFERENCES boards(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role TEXT NOT NULL,
  added_at INTEGER NOT NULL,
  via_link TEXT,
  wrapped_key BLOB NOT NULL,
  PRIMARY KEY (board_id, user_id)
) STRICT`,
  ],
  [
    'board_links',
    `CREATE TABLE % (
  id TEXT PRIMARY KEY,
  board_id TEXT NOT NULL REFERENCES boards(id) ON DELETE CASCADE,
  token_hash BLOB NOT NULL UNIQUE,
  role TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  wrapped_key BLOB NOT NULL,
  token_sealed BLOB NOT NULL,
  opened_at INTEGER
) STRICT`,
  ],
  [
    'board_access',
    `CREATE TABLE % (
  board_id TEXT NOT NULL REFERENCES boards(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  access TEXT NOT NULL,
  PRIMARY KEY (board_id, user_id)
) STRICT`,
  ],
  [
    'board_views',
    `CREATE TABLE % (
  board_id TEXT NOT NULL REFERENCES boards(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  view BLOB NOT NULL,
  PRIMARY KEY (board_id, user_id)
) STRICT`,
  ],
  [
    'org_members',
    `CREATE TABLE % (
  org_id TEXT NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role TEXT NOT NULL,
  status TEXT NOT NULL,
  access TEXT NOT NULL DEFAULT 'default',
  ai TEXT NOT NULL DEFAULT '{}',
  invited_by TEXT,
  joined_at INTEGER NOT NULL,
  wrapped_key BLOB NOT NULL,
  PRIMARY KEY (org_id, user_id)
) STRICT`,
  ],
  [
    'org_keys',
    `CREATE TABLE % (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  hint TEXT NOT NULL,
  enabled INTEGER NOT NULL,
  limits TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  label BLOB NOT NULL,
  api_key BLOB NOT NULL
) STRICT`,
  ],
  [
    'org_key_grants',
    `CREATE TABLE % (
  key_id TEXT NOT NULL REFERENCES org_keys(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  enabled INTEGER NOT NULL,
  limits TEXT,
  PRIMARY KEY (key_id, user_id)
) STRICT`,
  ],
  [
    'ai_usage',
    `CREATE TABLE % (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  key_id TEXT NOT NULL REFERENCES org_keys(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL,
  at INTEGER NOT NULL,
  micros INTEGER NOT NULL,
  model TEXT NOT NULL,
  tool TEXT NOT NULL,
  pending INTEGER NOT NULL DEFAULT 0
) STRICT`,
  ],
  [
    'api_tokens',
    `CREATE TABLE % (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash BLOB NOT NULL UNIQUE,
  scope TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  last_used INTEGER NOT NULL DEFAULT 0,
  wrapped_dek BLOB NOT NULL,
  name BLOB NOT NULL
) STRICT`,
  ],
  [
    'oauth_clients',
    `CREATE TABLE % (
  id TEXT PRIMARY KEY,
  created_at INTEGER NOT NULL,
  last_used INTEGER NOT NULL DEFAULT 0,
  name TEXT NOT NULL,
  redirect_uris TEXT NOT NULL
) STRICT`,
  ],
  [
    'oauth_grants',
    `CREATE TABLE % (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  client_id TEXT NOT NULL REFERENCES oauth_clients(id) ON DELETE CASCADE,
  scope TEXT NOT NULL,
  redirect_uri TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  last_used INTEGER NOT NULL DEFAULT 0
) STRICT`,
  ],
  [
    'oauth_codes',
    `CREATE TABLE % (
  code_hash BLOB PRIMARY KEY,
  client_id TEXT NOT NULL REFERENCES oauth_clients(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  scope TEXT NOT NULL,
  redirect_uri TEXT NOT NULL,
  challenge TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  grant_id TEXT,
  wrapped_dek BLOB NOT NULL
) STRICT`,
  ],
  [
    'oauth_tokens',
    `CREATE TABLE % (
  token_hash BLOB PRIMARY KEY,
  grant_id TEXT NOT NULL REFERENCES oauth_grants(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  rotated_at INTEGER NOT NULL DEFAULT 0,
  wrapped_dek BLOB NOT NULL
) STRICT`,
  ],
];

/** The tables schema v3 added to v2. */
const V3_TABLES: readonly string[] = ['oauth_clients', 'oauth_grants', 'oauth_codes', 'oauth_tokens'];

const INDEXES = `
CREATE INDEX IF NOT EXISTS sessions_user ON sessions(user_id);
CREATE INDEX IF NOT EXISTS boards_user ON boards(user_id);
CREATE INDEX IF NOT EXISTS boards_org ON boards(org_id);
CREATE INDEX IF NOT EXISTS board_members_user ON board_members(user_id);
CREATE INDEX IF NOT EXISTS board_links_board ON board_links(board_id);
CREATE INDEX IF NOT EXISTS board_access_user ON board_access(user_id);
CREATE INDEX IF NOT EXISTS board_views_user ON board_views(user_id);
CREATE INDEX IF NOT EXISTS org_members_user ON org_members(user_id);
CREATE INDEX IF NOT EXISTS org_keys_org ON org_keys(org_id);
CREATE INDEX IF NOT EXISTS org_key_grants_user ON org_key_grants(user_id);
CREATE INDEX IF NOT EXISTS ai_usage_key_user_at ON ai_usage(key_id, user_id, at);
CREATE INDEX IF NOT EXISTS api_tokens_user ON api_tokens(user_id);
CREATE INDEX IF NOT EXISTS oauth_grants_user ON oauth_grants(user_id);
CREATE INDEX IF NOT EXISTS oauth_grants_client ON oauth_grants(client_id);
CREATE INDEX IF NOT EXISTS oauth_codes_user ON oauth_codes(user_id);
CREATE INDEX IF NOT EXISTS oauth_tokens_grant ON oauth_tokens(grant_id);
-- Only the files a board-key upgrade has not reached: owners' requests ask for them.
CREATE INDEX IF NOT EXISTS assets_legacy ON assets(board_id) WHERE key_gen = 0;
`;

/** v1 tables that v2 rebuilds, with the columns they keep. */
const REBUILT: Readonly<Record<string, string>> = {
  users: 'id, username, salt, scrypt_n, scrypt_r, scrypt_p, verifier, wrapped_dek, created_at, settings',
  boards: 'id, user_id, version, updated_at, data_size, name, data',
  assets: 'board_id, id, size, meta, bytes',
};

const table = (name: string, as = name): string => TABLES.find(([n]) => n === name)![1].replace('%', as);

/** SQL for a fresh live epoch (the same form as crypto.ts randomId). */
const NEW_EPOCH = 'lower(hex(randomblob(16)))';

/** server_settings key that says the admin bootstrap of an upgraded database has run. */
export const BOOTSTRAP_DONE = 'bootstrap.done';

export type UserRole = 'user' | 'admin';
export type UserStatus = 'active' | 'pending' | 'banned';

/** A user without the large columns (settings, avatar). */
export interface UserRow {
  readonly id: string;
  readonly username: string;
  readonly salt: Uint8Array;
  readonly scrypt_n: number;
  readonly scrypt_r: number;
  readonly scrypt_p: number;
  readonly verifier: Uint8Array;
  readonly wrapped_dek: Uint8Array;
  readonly created_at: number;
  readonly role: UserRole;
  readonly status: UserStatus;
  readonly ban_reason: string;
  readonly display_name: string;
  /** The last avatar's version; it is the current one only while avatar_type is set. */
  readonly avatar_version: number;
  readonly avatar_type: string | null;
  readonly quota_bytes: number | null;
  readonly last_seen: number;
  readonly public_key: Uint8Array | null;
  readonly private_key: Uint8Array | null;
}

export const USER_COLUMNS =
  'id, username, salt, scrypt_n, scrypt_r, scrypt_p, verifier, wrapped_dek, created_at, role, status, ban_reason, ' +
  'display_name, avatar_version, avatar_type, quota_bytes, last_seen, public_key, private_key';

export interface SessionRow {
  readonly user_id: string;
  readonly username: string;
  readonly role: UserRole;
  readonly status: UserStatus;
  readonly last_seen: number;
  /** 1 when the user has no key pair yet. */
  readonly needs_keys: number;
  readonly wrapped_dek: Uint8Array;
  readonly expires_at: number;
}

export interface TokenRow {
  readonly id: string;
  readonly user_id: string;
  readonly username: string;
  readonly role: UserRole;
  readonly status: UserStatus;
  readonly last_seen: number;
  readonly needs_keys: number;
  readonly scope: string;
  readonly last_used: number;
  readonly wrapped_dek: Uint8Array;
}

/** An OAuth access token with the grant it belongs to and that grant's user. */
export interface OAuthAccessRow {
  readonly grant_id: string;
  readonly expires_at: number;
  readonly scope: string;
  /** The grant's. */
  readonly last_used: number;
  readonly user_id: string;
  readonly username: string;
  readonly role: UserRole;
  readonly status: UserStatus;
  readonly last_seen: number;
  readonly needs_keys: number;
  readonly wrapped_dek: Uint8Array;
}

export interface BoardRow {
  /** SQLite's rowid: the order boards were made in. */
  readonly seq: number;
  readonly id: string;
  /** The owner: the board counts against their storage. */
  readonly user_id: string;
  readonly version: number;
  readonly updated_at: number;
  readonly data_size: number;
  readonly org_id: string | null;
  /** The live epoch the stored data belongs to (null only for a row nothing has given one yet). */
  readonly live_epoch: string | null;
  /** The last live operation the stored data includes. */
  readonly live_seq: number;
  readonly name: Uint8Array;
  /** The board key sealed with the owner's DEK; null for a legacy board. */
  readonly wrapped_key: Uint8Array | null;
  readonly org_wrapped_key: Uint8Array | null;
}

export const BOARD_COLUMNS =
  'rowid AS seq, id, user_id, version, updated_at, data_size, org_id, live_epoch, live_seq, name, wrapped_key, org_wrapped_key';

/** assets.key_gen: how a file is sealed. */
export const KEY_GEN_LEGACY = 0;
export const KEY_GEN_BOARD = 1;

export interface AssetRow {
  readonly id: string;
  readonly size: number;
  readonly created_at: number;
  /** KEY_GEN_LEGACY (the owner's DEK, v1 additional data) or KEY_GEN_BOARD. */
  readonly key_gen: number;
  readonly meta: Uint8Array;
}

/** A file's sealed bytes and how they are sealed. */
export interface AssetBlob {
  readonly key_gen: number;
  readonly bytes: Uint8Array;
}

/** A file still sealed the legacy way, as the upgrade reads it. */
export interface LegacyAsset {
  readonly id: string;
  readonly meta: Uint8Array;
  readonly bytes: Uint8Array;
}

export interface PasswordRecord {
  readonly salt: Uint8Array;
  readonly scrypt_n: number;
  readonly scrypt_r: number;
  readonly scrypt_p: number;
  readonly verifier: Uint8Array;
  readonly wrapped_dek: Uint8Array;
}

export interface NewUser {
  readonly role: UserRole;
  readonly status: UserStatus;
  readonly publicKey: Uint8Array;
  /** Sealed with the DEK. */
  readonly privateKey: Uint8Array;
}

export interface Avatar {
  readonly type: string;
  readonly version: number;
  readonly bytes: Uint8Array;
}

/** A sealed board, re-sealed as a whole (the legacy -> board key upgrade). */
export interface Reseal {
  readonly wrappedKey: Uint8Array;
  readonly name: Uint8Array;
  readonly data: Uint8Array | null;
}

export class Database {
  private readonly db: DatabaseSync;
  private readonly statements = new Map<string, StatementSync>();
  private readonly now: () => number;

  /** `now` only dates the audit entry of the v1 upgrade. */
  constructor(dataDir: string, now: () => number = Date.now) {
    this.now = now;
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    const file = join(dataDir, DB_FILE);
    // Create the file private before SQLite does (its WAL files copy the mode).
    closeSync(openSync(file, 'a', 0o600));
    chmodSync(file, 0o600);
    const sqlite = process.getBuiltinModule('node:sqlite');
    this.db = new sqlite.DatabaseSync(file);
    try {
      this.db.exec('PRAGMA busy_timeout = 5000');
      this.db.exec('PRAGMA journal_mode = WAL');
      this.db.exec('PRAGMA secure_delete = ON');
      this.upgrade(file);
      this.db.exec('PRAGMA foreign_keys = ON');
    } catch (err) {
      this.db.close();
      throw err;
    }
  }

  /** Brings the schema to SCHEMA_VERSION. Runs with foreign keys off (a rebuilt table is dropped and renamed). */
  private upgrade(file: string): void {
    this.db.exec('PRAGMA foreign_keys = OFF');
    let found = (this.db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version;
    if (found > SCHEMA_VERSION) throw new Error(`${file} was written by a newer version of QuickWB.`);
    if (found === SCHEMA_VERSION) {
      this.db.exec(INDEXES);
      return;
    }
    // Version 1 wrote its tables before user_version: a crash in between left them at 0.
    if (found === 0 && this.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'users'").get()) found = 1;
    this.transaction(() => {
      if (found === 0) {
        for (const [name] of TABLES) this.db.exec(table(name));
      } else if (found === 1) {
        for (const [name] of TABLES) {
          const columns = REBUILT[name];
          if (columns !== undefined) {
            this.db.exec(table(name, `${name}_v2`));
            this.db.exec(`INSERT INTO ${name}_v2 (rowid, ${columns}) SELECT rowid, ${columns} FROM ${name}`);
            this.db.exec(`DROP TABLE ${name}`);
            this.db.exec(`ALTER TABLE ${name}_v2 RENAME TO ${name}`);
          } else if (name !== 'sessions') {
            this.db.exec(table(name));
          }
        }
        // v1 files keep key_gen 0 (legacy), as the column's default says.
        this.db.exec(`UPDATE boards SET live_epoch = ${NEW_EPOCH}`);
        this.bootstrapOldest();
      } else {
        if (found === 2) {
          // v2 -> v3: only new tables, so nothing that is stored is read or rewritten.
          // A v2 database made before boards.live_acks existed: ADD COLUMN can only append it,
          // after data, unlike TABLES, which reads the same.
          const columns = this.db.prepare('PRAGMA table_info(boards)').all() as { name: string }[];
          if (!columns.some((c) => c.name === 'live_acks')) this.db.exec('ALTER TABLE boards ADD COLUMN live_acks TEXT');
          for (const name of V3_TABLES) this.db.exec(table(name));
        }
        // v3 -> v4. NULL in the links that are there: whether they were opened was not recorded.
        this.db.exec('ALTER TABLE board_links ADD COLUMN opened_at INTEGER');
      }
      this.db.exec(INDEXES);
      // Only where tables were rebuilt: new, empty tables point nowhere.
      if (found === 1 && this.db.prepare('PRAGMA foreign_key_check').all().length > 0) {
        throw new Error(`${file} has records that point nowhere; it was not changed.`);
      }
      this.db
        .prepare('INSERT OR IGNORE INTO server_settings (key, value) VALUES (?, ?)')
        .run(BOOTSTRAP_DONE, JSON.stringify({ at: this.now() }));
      this.db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
    });
  }

  /** The v1 upgrade only: v1 had no roles, so its oldest account becomes the admin. */
  private bootstrapOldest(): void {
    if (this.db.prepare("SELECT 1 FROM users WHERE role = 'admin' AND status = 'active'").get()) return;
    const oldest = this.db.prepare("SELECT id, username FROM users WHERE status = 'active' ORDER BY created_at, rowid LIMIT 1").get() as
      | { id: string; username: string }
      | undefined;
    if (!oldest) return;
    this.db.prepare("UPDATE users SET role = 'admin' WHERE id = ?").run(oldest.id);
    this.db
      .prepare('INSERT INTO audit_log (at, actor, action, target, detail) VALUES (?, ?, ?, ?, ?)')
      .run(this.now(), 'server', 'admin.oldest', oldest.username, '');
  }

  close(): void {
    this.statements.clear();
    this.db.close();
  }

  /** All or nothing. `work` must be synchronous, so no other request can run inside it. */
  transaction<T>(work: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = work();
      this.db.exec('COMMIT');
      return result;
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // SQLite had already rolled back (disk full and the like).
      }
      throw err;
    }
  }

  /** A prepared statement, cached by its text: write SQL with ? parameters, never with values spliced in. */
  prepare(text: string): StatementSync {
    let statement = this.statements.get(text);
    if (!statement) {
      statement = this.db.prepare(text);
      this.statements.set(text, statement);
    }
    return statement;
  }

  // ---- users

  userByName(username: string): UserRow | undefined {
    return this.prepare(`SELECT ${USER_COLUMNS} FROM users WHERE username = ?`).get(username) as UserRow | undefined;
  }

  userById(id: string): UserRow | undefined {
    return this.prepare(`SELECT ${USER_COLUMNS} FROM users WHERE id = ?`).get(id) as UserRow | undefined;
  }

  userCount(): number {
    return (this.prepare('SELECT COUNT(*) AS n FROM users').get() as { n: number }).n;
  }

  insertUser(id: string, username: string, password: PasswordRecord, now: number, user: NewUser): void {
    this.prepare(
      `INSERT INTO users (id, username, salt, scrypt_n, scrypt_r, scrypt_p, verifier, wrapped_dek, created_at,
                          role, status, public_key, private_key)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      id,
      username,
      password.salt,
      password.scrypt_n,
      password.scrypt_r,
      password.scrypt_p,
      password.verifier,
      password.wrapped_dek,
      now,
      user.role,
      user.status,
      user.publicKey,
      user.privateKey,
    );
  }

  updatePassword(userId: string, password: PasswordRecord): void {
    this.prepare(
      'UPDATE users SET salt = ?, scrypt_n = ?, scrypt_r = ?, scrypt_p = ?, verifier = ?, wrapped_dek = ? WHERE id = ?',
    ).run(password.salt, password.scrypt_n, password.scrypt_r, password.scrypt_p, password.verifier, password.wrapped_dek, userId);
  }

  /** Sessions, tokens, boards, assets and memberships go with the user (ON DELETE CASCADE). */
  deleteUser(userId: string): void {
    this.prepare('DELETE FROM users WHERE id = ?').run(userId);
  }

  /** Only where none is set yet: two requests may race to make the pair. */
  setUserKeys(userId: string, publicKey: Uint8Array, sealedPrivateKey: Uint8Array): boolean {
    return (
      this.prepare('UPDATE users SET public_key = ?, private_key = ? WHERE id = ? AND public_key IS NULL').run(
        publicKey,
        sealedPrivateKey,
        userId,
      ).changes > 0
    );
  }

  setRole(userId: string, role: UserRole): void {
    this.prepare('UPDATE users SET role = ? WHERE id = ?').run(role, userId);
  }

  setStatus(userId: string, status: UserStatus, banReason = ''): void {
    this.prepare('UPDATE users SET status = ?, ban_reason = ? WHERE id = ?').run(status, banReason, userId);
  }

  setLastSeen(userId: string, now: number): void {
    this.prepare('UPDATE users SET last_seen = ? WHERE id = ?').run(now, userId);
  }

  setDisplayName(userId: string, displayName: string): void {
    this.prepare('UPDATE users SET display_name = ? WHERE id = ?').run(displayName, userId);
  }

  /** A new version every time, also after a removal, so a cached old picture is never shown for it. */
  setAvatar(userId: string, type: string, bytes: Uint8Array): void {
    this.prepare('UPDATE users SET avatar_type = ?, avatar = ?, avatar_version = avatar_version + 1 WHERE id = ?').run(
      type,
      bytes,
      userId,
    );
  }

  clearAvatar(userId: string): void {
    this.prepare('UPDATE users SET avatar_type = NULL, avatar = NULL WHERE id = ?').run(userId);
  }

  avatar(userId: string): Avatar | null {
    const row = this.prepare(
      'SELECT avatar_type, avatar_version, avatar FROM users WHERE id = ? AND avatar_type IS NOT NULL AND avatar IS NOT NULL',
    ).get(userId) as { avatar_type: string; avatar_version: number; avatar: Uint8Array } | undefined;
    return row ? { type: row.avatar_type, version: row.avatar_version, bytes: row.avatar } : null;
  }

  settings(userId: string): Uint8Array | null {
    const row = this.prepare('SELECT settings FROM users WHERE id = ?').get(userId) as { settings: Uint8Array | null } | undefined;
    return row?.settings ?? null;
  }

  setSettings(userId: string, sealed: Uint8Array): void {
    this.prepare('UPDATE users SET settings = ? WHERE id = ?').run(sealed, userId);
  }

  // ---- sessions

  insertSession(tokenHash: Uint8Array, userId: string, wrappedDek: Uint8Array, expiresAt: number): void {
    this.prepare('INSERT INTO sessions (token_hash, user_id, wrapped_dek, expires_at) VALUES (?, ?, ?, ?)').run(
      tokenHash,
      userId,
      wrappedDek,
      expiresAt,
    );
  }

  session(tokenHash: Uint8Array): SessionRow | undefined {
    return this.prepare(
      `SELECT s.user_id, u.username, u.role, u.status, u.last_seen, u.public_key IS NULL AS needs_keys, s.wrapped_dek, s.expires_at
       FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = ?`,
    ).get(tokenHash) as SessionRow | undefined;
  }

  extendSession(tokenHash: Uint8Array, expiresAt: number): void {
    this.prepare('UPDATE sessions SET expires_at = ? WHERE token_hash = ?').run(expiresAt, tokenHash);
  }

  deleteSession(tokenHash: Uint8Array): void {
    this.prepare('DELETE FROM sessions WHERE token_hash = ?').run(tokenHash);
  }

  deleteUserSessions(userId: string): void {
    this.prepare('DELETE FROM sessions WHERE user_id = ?').run(userId);
  }

  purgeSessions(now: number): void {
    this.prepare('DELETE FROM sessions WHERE expires_at <= ?').run(now);
  }

  // ---- access tokens

  insertToken(id: string, userId: string, tokenHash: Uint8Array, scope: string, now: number, wrappedDek: Uint8Array, name: Uint8Array): void {
    this.prepare(
      'INSERT INTO api_tokens (id, user_id, token_hash, scope, created_at, last_used, wrapped_dek, name) VALUES (?, ?, ?, ?, ?, 0, ?, ?)',
    ).run(id, userId, tokenHash, scope, now, wrappedDek, name);
  }

  token(tokenHash: Uint8Array): TokenRow | undefined {
    return this.prepare(
      `SELECT t.id, t.user_id, u.username, u.role, u.status, u.last_seen, u.public_key IS NULL AS needs_keys,
              t.scope, t.last_used, t.wrapped_dek
       FROM api_tokens t JOIN users u ON u.id = t.user_id WHERE t.token_hash = ?`,
    ).get(tokenHash) as TokenRow | undefined;
  }

  tokenExists(tokenHash: Uint8Array): boolean {
    return this.prepare('SELECT 1 FROM api_tokens WHERE token_hash = ?').get(tokenHash) !== undefined;
  }

  setTokenUsed(tokenHash: Uint8Array, now: number): void {
    this.prepare('UPDATE api_tokens SET last_used = ? WHERE token_hash = ?').run(now, tokenHash);
  }

  deleteToken(tokenHash: Uint8Array): void {
    this.prepare('DELETE FROM api_tokens WHERE token_hash = ?').run(tokenHash);
  }

  /** Every access token of the user, and every program they connected through OAuth. */
  deleteUserTokens(userId: string): void {
    this.prepare('DELETE FROM api_tokens WHERE user_id = ?').run(userId);
    this.prepare('DELETE FROM oauth_codes WHERE user_id = ?').run(userId);
    // Its tokens go with a grant (ON DELETE CASCADE).
    this.prepare('DELETE FROM oauth_grants WHERE user_id = ?').run(userId);
  }

  /**
   * Does the user hold a token, or an OAuth connection, that may change boards?
   * (Then their boards count as shared: edits arrive live.)
   */
  hasWriteToken(userId: string): boolean {
    return (
      this.prepare("SELECT 1 FROM api_tokens WHERE user_id = ? AND scope IN ('write', 'full')").get(userId) !== undefined ||
      this.prepare("SELECT 1 FROM oauth_grants WHERE user_id = ? AND scope IN ('write', 'full')").get(userId) !== undefined
    );
  }

  // ---- OAuth access tokens (issuing, refreshing and revoking: oauth.ts)

  /** The OAuth access token with this hash, with its grant and user; expired ones included. */
  oauthAccess(tokenHash: Uint8Array): OAuthAccessRow | undefined {
    return this.prepare(
      `SELECT t.grant_id, t.expires_at, g.scope, g.last_used, g.user_id, u.username, u.role, u.status, u.last_seen,
              u.public_key IS NULL AS needs_keys, t.wrapped_dek
       FROM oauth_tokens t JOIN oauth_grants g ON g.id = t.grant_id JOIN users u ON u.id = g.user_id
       WHERE t.token_hash = ? AND t.kind = 'access'`,
    ).get(tokenHash) as OAuthAccessRow | undefined;
  }

  oauthAccessAlive(tokenHash: Uint8Array, now: number): boolean {
    return (
      this.prepare("SELECT 1 FROM oauth_tokens WHERE token_hash = ? AND kind = 'access' AND expires_at > ?").get(tokenHash, now) !== undefined
    );
  }

  deleteOAuthToken(tokenHash: Uint8Array): void {
    this.prepare('DELETE FROM oauth_tokens WHERE token_hash = ?').run(tokenHash);
  }

  /** Ends a connection: its tokens go with it (ON DELETE CASCADE). */
  deleteOAuthGrant(grantId: string): void {
    this.prepare('DELETE FROM oauth_grants WHERE id = ?').run(grantId);
  }

  setOAuthGrantUsed(grantId: string, now: number): void {
    this.prepare('UPDATE oauth_grants SET last_used = ? WHERE id = ?').run(now, grantId);
  }

  // ---- boards (callers check access: access.ts)

  board(boardId: string): BoardRow | undefined {
    return this.prepare(`SELECT ${BOARD_COLUMNS} FROM boards WHERE id = ?`).get(boardId) as BoardRow | undefined;
  }

  ownedBoards(userId: string): BoardRow[] {
    return this.prepare(`SELECT ${BOARD_COLUMNS} FROM boards WHERE user_id = ?`).all(userId) as unknown as BoardRow[];
  }

  /** Ids of the boards a user may reach other than as owner: as a member, or through an active organization membership. */
  reachableBoardIds(userId: string): string[] {
    const rows = this.prepare(
      `SELECT board_id AS id FROM board_members WHERE user_id = ?
       UNION
       SELECT b.id FROM boards b JOIN org_members m ON m.org_id = b.org_id
       WHERE m.user_id = ? AND m.status = 'active' AND b.user_id <> ?`,
    ).all(userId, userId, userId) as { id: string }[];
    return rows.map((row) => row.id);
  }

  boardData(boardId: string): Uint8Array | null {
    const row = this.prepare('SELECT data FROM boards WHERE id = ?').get(boardId) as { data: Uint8Array | null } | undefined;
    return row?.data ?? null;
  }

  boardCount(userId: string): number {
    return (this.prepare('SELECT COUNT(*) AS n FROM boards WHERE user_id = ?').get(userId) as { n: number }).n;
  }

  insertBoard(
    id: string,
    userId: string,
    name: Uint8Array,
    now: number,
    wrappedKey: Uint8Array,
    org: { readonly id: string; readonly wrappedKey: Uint8Array } | null = null,
  ): void {
    this.prepare(
      `INSERT INTO boards (id, user_id, version, updated_at, data_size, org_id, live_epoch, live_seq, name, wrapped_key, org_wrapped_key)
       VALUES (?, ?, 0, ?, 0, ?, ${NEW_EPOCH}, 0, ?, ?, ?)`,
    ).run(id, userId, now, org?.id ?? null, name, wrappedKey, org?.wrappedKey ?? null);
  }

  /** A whole-board save outside any room: the stored data starts a new live epoch. */
  saveBoard(boardId: string, version: number, now: number, data: Uint8Array, dataSize: number): void {
    this.prepare(
      `UPDATE boards SET version = ?, updated_at = ?, data = ?, data_size = ?, live_epoch = ${NEW_EPOCH}, live_seq = 0 WHERE id = ?`,
    ).run(version, now, data, dataSize, boardId);
  }

  /**
   * A live room's save (live.ts): only over the version the room loaded or last
   * wrote, which becomes baseVersion + 1. False when the board moved on (or is
   * gone) meanwhile: the room must then end. `acks` is the room's answers
   * (boards.live_acks, JSON that names its epoch).
   */
  saveRoom(
    boardId: string,
    baseVersion: number,
    now: number,
    data: Uint8Array,
    dataSize: number,
    epoch: string,
    seq: number,
    acks: string | null = null,
  ): boolean {
    return (
      this.prepare(
        `UPDATE boards SET version = version + 1, updated_at = ?, data = ?, data_size = ?, live_epoch = ?, live_seq = ?, live_acks = ?
         WHERE id = ? AND version = ?`,
      ).run(now, data, dataSize, epoch, seq, acks, boardId, baseVersion).changes > 0
    );
  }

  /** What the board's last room wrote as its answers (saveRoom `acks`), or null. */
  liveAcks(boardId: string): string | null {
    const row = this.prepare('SELECT live_acks FROM boards WHERE id = ?').get(boardId) as { live_acks: string | null } | undefined;
    return row?.live_acks ?? null;
  }

  /** The stored epoch of a board that has none yet (made at once, so every board has one). */
  ensureLiveEpoch(boardId: string): void {
    this.prepare(`UPDATE boards SET live_epoch = ${NEW_EPOCH} WHERE id = ? AND live_epoch IS NULL`).run(boardId);
  }

  renameBoard(boardId: string, name: Uint8Array): void {
    this.prepare('UPDATE boards SET name = ? WHERE id = ?').run(name, boardId);
  }

  /** The legacy -> board key upgrade, step one: name, data and key at once (files: resealAsset). */
  resealBoard(boardId: string, reseal: Reseal): void {
    this.prepare('UPDATE boards SET wrapped_key = ?, name = ?, data = ? WHERE id = ? AND wrapped_key IS NULL').run(
      reseal.wrappedKey,
      reseal.name,
      reseal.data,
      boardId,
    );
  }

  /** Moves a board into an organization (with the board key sealed for it), or out of it (null). */
  setBoardOrg(boardId: string, org: { readonly id: string; readonly wrappedKey: Uint8Array } | null): void {
    this.prepare('UPDATE boards SET org_id = ?, org_wrapped_key = ? WHERE id = ?').run(org?.id ?? null, org?.wrappedKey ?? null, boardId);
  }

  deleteBoard(boardId: string): void {
    this.prepare('DELETE FROM boards WHERE id = ?').run(boardId);
  }

  // ---- assets (callers have checked access to the board)

  assets(boardId: string): AssetRow[] {
    return this.prepare('SELECT id, size, created_at, key_gen, meta FROM assets WHERE board_id = ? ORDER BY rowid').all(
      boardId,
    ) as unknown as AssetRow[];
  }

  /** What the asset counts towards the quota (see usage()), or null. */
  assetCost(boardId: string, assetId: string): number | null {
    const row = this.prepare('SELECT size + length(meta) AS n FROM assets WHERE board_id = ? AND id = ?').get(boardId, assetId) as
      | { n: number }
      | undefined;
    return row?.n ?? null;
  }

  /** The asset's plain size, or null. */
  assetSize(boardId: string, assetId: string): number | null {
    const row = this.prepare('SELECT size FROM assets WHERE board_id = ? AND id = ?').get(boardId, assetId) as
      | { size: number }
      | undefined;
    return row?.size ?? null;
  }

  assetCount(boardId: string): number {
    return (this.prepare('SELECT COUNT(*) AS n FROM assets WHERE board_id = ?').get(boardId) as { n: number }).n;
  }

  /** The sealed bytes and their marker, or null. */
  assetBlob(boardId: string, assetId: string): AssetBlob | null {
    const row = this.prepare('SELECT key_gen, bytes FROM assets WHERE board_id = ? AND id = ?').get(boardId, assetId) as
      | AssetBlob
      | undefined;
    return row ?? null;
  }

  /** `keyGen` says what `meta` and `bytes` are sealed with (KEY_GEN_*). */
  putAsset(boardId: string, assetId: string, size: number, meta: Uint8Array, bytes: Uint8Array, now: number, keyGen: number): void {
    this.prepare(
      `INSERT INTO assets (board_id, id, size, created_at, key_gen, meta, bytes) VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (board_id, id) DO UPDATE SET size = excluded.size, created_at = excluded.created_at,
         key_gen = excluded.key_gen, meta = excluded.meta, bytes = excluded.bytes`,
    ).run(boardId, assetId, size, now, keyGen, meta, bytes);
  }

  /** One file the board-key upgrade has not reached yet, or null when none is left. */
  legacyAsset(boardId: string): LegacyAsset | null {
    const row = this.prepare(`SELECT id, meta, bytes FROM assets WHERE board_id = ? AND key_gen = ${KEY_GEN_LEGACY} LIMIT 1`).get(boardId) as
      | LegacyAsset
      | undefined;
    return row ?? null;
  }

  hasLegacyAssets(boardId: string): boolean {
    return this.prepare(`SELECT 1 FROM assets WHERE board_id = ? AND key_gen = ${KEY_GEN_LEGACY} LIMIT 1`).get(boardId) !== undefined;
  }

  /**
   * Same plaintext, sealed with the board key now: sizes and the quota are
   * unchanged. Only while the row is still legacy (false otherwise: replaced
   * or deleted meanwhile).
   */
  resealAsset(boardId: string, assetId: string, meta: Uint8Array, bytes: Uint8Array): boolean {
    return (
      this.prepare(
        `UPDATE assets SET meta = ?, bytes = ?, key_gen = ${KEY_GEN_BOARD} WHERE board_id = ? AND id = ? AND key_gen = ${KEY_GEN_LEGACY}`,
      ).run(meta, bytes, boardId, assetId).changes > 0
    );
  }

  deleteAsset(boardId: string, assetId: string): void {
    this.prepare('DELETE FROM assets WHERE board_id = ? AND id = ?').run(boardId, assetId);
  }

  // ---- views

  view(boardId: string, userId: string): Uint8Array | null {
    const row = this.prepare('SELECT view FROM board_views WHERE board_id = ? AND user_id = ?').get(boardId, userId) as
      | { view: Uint8Array }
      | undefined;
    return row?.view ?? null;
  }

  setView(boardId: string, userId: string, sealed: Uint8Array): void {
    this.prepare(
      'INSERT INTO board_views (board_id, user_id, view) VALUES (?, ?, ?) ON CONFLICT (board_id, user_id) DO UPDATE SET view = excluded.view',
    ).run(boardId, userId, sealed);
  }

  // ---- quota

  /** Bytes of board data and assets (with their names and types, so empty files count too) of the boards the user owns. */
  usage(userId: string): number {
    const row = this.prepare(
      `SELECT
         (SELECT COALESCE(SUM(data_size), 0) FROM boards WHERE user_id = ?) +
         (SELECT COALESCE(SUM(a.size + length(a.meta)), 0) FROM assets a JOIN boards b ON b.id = a.board_id WHERE b.user_id = ?) AS n`,
    ).get(userId, userId) as { n: number };
    return row.n;
  }
}
