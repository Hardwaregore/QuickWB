/**
 * The SQLite database: <dataDir>/quickwb.sqlite, readable by its owner only.
 *
 * Only ids, sizes, versions, timestamps and the lower-cased username are
 * stored in the clear. Settings, board names, board data and asset names,
 * types and bytes arrive here already sealed (crypto.ts); this module never
 * sees a key. Large blobs are the last column of their table, so listing and
 * quota queries do not read them.
 *
 * Nothing is opened at import time, and node:sqlite itself is loaded on first
 * use (vite.config.ts imports the server while it only builds).
 */
import { chmodSync, closeSync, mkdirSync, openSync } from 'node:fs';
import { join } from 'node:path';
import type { DatabaseSync, StatementSync } from 'node:sqlite';

export const DB_FILE = 'quickwb.sqlite';
const SCHEMA_VERSION = 1;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  username TEXT NOT NULL UNIQUE,
  salt BLOB NOT NULL,
  scrypt_n INTEGER NOT NULL,
  scrypt_r INTEGER NOT NULL,
  scrypt_p INTEGER NOT NULL,
  verifier BLOB NOT NULL,
  wrapped_dek BLOB NOT NULL,
  created_at INTEGER NOT NULL,
  settings BLOB
) STRICT;
CREATE TABLE IF NOT EXISTS sessions (
  token_hash BLOB PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  wrapped_dek BLOB NOT NULL,
  expires_at INTEGER NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS sessions_user ON sessions(user_id);
CREATE TABLE IF NOT EXISTS boards (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  version INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  data_size INTEGER NOT NULL,
  name BLOB NOT NULL,
  data BLOB
) STRICT;
CREATE INDEX IF NOT EXISTS boards_user ON boards(user_id);
CREATE TABLE IF NOT EXISTS assets (
  board_id TEXT NOT NULL REFERENCES boards(id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  size INTEGER NOT NULL,
  meta BLOB NOT NULL,
  bytes BLOB NOT NULL,
  PRIMARY KEY (board_id, id)
) STRICT;
`;

export interface UserRow {
  readonly id: string;
  readonly username: string;
  readonly salt: Uint8Array;
  readonly scrypt_n: number;
  readonly scrypt_r: number;
  readonly scrypt_p: number;
  readonly verifier: Uint8Array;
  readonly wrapped_dek: Uint8Array;
}

export interface SessionRow {
  readonly user_id: string;
  readonly username: string;
  readonly wrapped_dek: Uint8Array;
  readonly expires_at: number;
}

export interface BoardRow {
  readonly id: string;
  readonly version: number;
  readonly updated_at: number;
  readonly data_size: number;
  readonly name: Uint8Array;
}

export interface AssetRow {
  readonly id: string;
  readonly size: number;
  readonly meta: Uint8Array;
}

export interface PasswordRecord {
  readonly salt: Uint8Array;
  readonly scrypt_n: number;
  readonly scrypt_r: number;
  readonly scrypt_p: number;
  readonly verifier: Uint8Array;
  readonly wrapped_dek: Uint8Array;
}

const BOARD_COLUMNS = 'id, version, updated_at, data_size, name';

export class Database {
  private readonly db: DatabaseSync;
  private readonly statements = new Map<string, StatementSync>();

  constructor(dataDir: string) {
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
      this.db.exec('PRAGMA foreign_keys = ON');
      this.db.exec('PRAGMA secure_delete = ON');
      const found = (this.db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version;
      if (found > SCHEMA_VERSION) throw new Error(`${file} was written by a newer version of QuickWB.`);
      this.db.exec(SCHEMA);
      this.db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
    } catch (err) {
      this.db.close();
      throw err;
    }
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

  private sql(text: string): StatementSync {
    let statement = this.statements.get(text);
    if (!statement) {
      statement = this.db.prepare(text);
      this.statements.set(text, statement);
    }
    return statement;
  }

  // ---- users

  userByName(username: string): UserRow | undefined {
    return this.sql('SELECT * FROM users WHERE username = ?').get(username) as UserRow | undefined;
  }

  userById(id: string): UserRow | undefined {
    return this.sql('SELECT * FROM users WHERE id = ?').get(id) as UserRow | undefined;
  }

  userCount(): number {
    return (this.sql('SELECT COUNT(*) AS n FROM users').get() as { n: number }).n;
  }

  insertUser(id: string, username: string, password: PasswordRecord, now: number): void {
    this.sql(
      `INSERT INTO users (id, username, salt, scrypt_n, scrypt_r, scrypt_p, verifier, wrapped_dek, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(id, username, password.salt, password.scrypt_n, password.scrypt_r, password.scrypt_p, password.verifier, password.wrapped_dek, now);
  }

  updatePassword(userId: string, password: PasswordRecord): void {
    this.sql(
      'UPDATE users SET salt = ?, scrypt_n = ?, scrypt_r = ?, scrypt_p = ?, verifier = ?, wrapped_dek = ? WHERE id = ?',
    ).run(password.salt, password.scrypt_n, password.scrypt_r, password.scrypt_p, password.verifier, password.wrapped_dek, userId);
  }

  /** Sessions, boards and assets go with the user (ON DELETE CASCADE). */
  deleteUser(userId: string): void {
    this.sql('DELETE FROM users WHERE id = ?').run(userId);
  }

  settings(userId: string): Uint8Array | null {
    const row = this.sql('SELECT settings FROM users WHERE id = ?').get(userId) as { settings: Uint8Array | null } | undefined;
    return row?.settings ?? null;
  }

  setSettings(userId: string, sealed: Uint8Array): void {
    this.sql('UPDATE users SET settings = ? WHERE id = ?').run(sealed, userId);
  }

  // ---- sessions

  insertSession(tokenHash: Uint8Array, userId: string, wrappedDek: Uint8Array, expiresAt: number): void {
    this.sql('INSERT INTO sessions (token_hash, user_id, wrapped_dek, expires_at) VALUES (?, ?, ?, ?)').run(
      tokenHash,
      userId,
      wrappedDek,
      expiresAt,
    );
  }

  session(tokenHash: Uint8Array): SessionRow | undefined {
    return this.sql(
      `SELECT s.user_id, u.username, s.wrapped_dek, s.expires_at
       FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = ?`,
    ).get(tokenHash) as SessionRow | undefined;
  }

  extendSession(tokenHash: Uint8Array, expiresAt: number): void {
    this.sql('UPDATE sessions SET expires_at = ? WHERE token_hash = ?').run(expiresAt, tokenHash);
  }

  deleteSession(tokenHash: Uint8Array): void {
    this.sql('DELETE FROM sessions WHERE token_hash = ?').run(tokenHash);
  }

  deleteUserSessions(userId: string): void {
    this.sql('DELETE FROM sessions WHERE user_id = ?').run(userId);
  }

  purgeSessions(now: number): void {
    this.sql('DELETE FROM sessions WHERE expires_at <= ?').run(now);
  }

  // ---- boards (always looked up with their owner, so another user's id is simply not there)

  boards(userId: string): BoardRow[] {
    return this.sql(`SELECT ${BOARD_COLUMNS} FROM boards WHERE user_id = ? ORDER BY updated_at DESC, rowid DESC`).all(
      userId,
    ) as unknown as BoardRow[];
  }

  board(userId: string, boardId: string): BoardRow | undefined {
    return this.sql(`SELECT ${BOARD_COLUMNS} FROM boards WHERE id = ? AND user_id = ?`).get(boardId, userId) as
      | BoardRow
      | undefined;
  }

  boardData(boardId: string): Uint8Array | null {
    const row = this.sql('SELECT data FROM boards WHERE id = ?').get(boardId) as { data: Uint8Array | null } | undefined;
    return row?.data ?? null;
  }

  boardCount(userId: string): number {
    return (this.sql('SELECT COUNT(*) AS n FROM boards WHERE user_id = ?').get(userId) as { n: number }).n;
  }

  insertBoard(id: string, userId: string, name: Uint8Array, now: number): void {
    this.sql('INSERT INTO boards (id, user_id, version, updated_at, data_size, name) VALUES (?, ?, 0, ?, 0, ?)').run(
      id,
      userId,
      now,
      name,
    );
  }

  saveBoard(boardId: string, version: number, now: number, data: Uint8Array, dataSize: number): void {
    this.sql('UPDATE boards SET version = ?, updated_at = ?, data = ?, data_size = ? WHERE id = ?').run(
      version,
      now,
      data,
      dataSize,
      boardId,
    );
  }

  renameBoard(boardId: string, name: Uint8Array): void {
    this.sql('UPDATE boards SET name = ? WHERE id = ?').run(name, boardId);
  }

  deleteBoard(boardId: string): void {
    this.sql('DELETE FROM boards WHERE id = ?').run(boardId);
  }

  // ---- assets (callers have checked the board's owner)

  assets(boardId: string): AssetRow[] {
    return this.sql('SELECT id, size, meta FROM assets WHERE board_id = ? ORDER BY rowid').all(boardId) as unknown as AssetRow[];
  }

  /** What the asset counts towards the quota (see usage()), or null. */
  assetCost(boardId: string, assetId: string): number | null {
    const row = this.sql('SELECT size + length(meta) AS n FROM assets WHERE board_id = ? AND id = ?').get(boardId, assetId) as
      | { n: number }
      | undefined;
    return row?.n ?? null;
  }

  /** The asset's plain size, or null. */
  assetSize(boardId: string, assetId: string): number | null {
    const row = this.sql('SELECT size FROM assets WHERE board_id = ? AND id = ?').get(boardId, assetId) as
      | { size: number }
      | undefined;
    return row?.size ?? null;
  }

  assetCount(boardId: string): number {
    return (this.sql('SELECT COUNT(*) AS n FROM assets WHERE board_id = ?').get(boardId) as { n: number }).n;
  }

  assetBytes(boardId: string, assetId: string): Uint8Array | null {
    const row = this.sql('SELECT bytes FROM assets WHERE board_id = ? AND id = ?').get(boardId, assetId) as
      | { bytes: Uint8Array }
      | undefined;
    return row?.bytes ?? null;
  }

  putAsset(boardId: string, assetId: string, size: number, meta: Uint8Array, bytes: Uint8Array): void {
    this.sql(
      `INSERT INTO assets (board_id, id, size, meta, bytes) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (board_id, id) DO UPDATE SET size = excluded.size, meta = excluded.meta, bytes = excluded.bytes`,
    ).run(boardId, assetId, size, meta, bytes);
  }

  deleteAsset(boardId: string, assetId: string): void {
    this.sql('DELETE FROM assets WHERE board_id = ? AND id = ?').run(boardId, assetId);
  }

  // ---- quota

  /** Bytes of board data and assets (with their names and types, so empty files count too) the user has stored. */
  usage(userId: string): number {
    const row = this.sql(
      `SELECT
         (SELECT COALESCE(SUM(data_size), 0) FROM boards WHERE user_id = ?) +
         (SELECT COALESCE(SUM(a.size + length(a.meta)), 0) FROM assets a JOIN boards b ON b.id = a.board_id WHERE b.user_id = ?) AS n`,
    ).get(userId, userId) as { n: number };
    return row.n;
  }
}
