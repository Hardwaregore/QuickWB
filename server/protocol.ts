/**
 * Wire contract between the browser (src/account/) and the server (server/).
 * Imported by both: types and constants only, no Node or DOM APIs.
 *
 * All paths are under /api/ and are requested RELATIVE to document.baseURI.
 * Requests and responses are JSON unless stated. Errors are any non-2xx status
 * with an ApiError body.
 *
 * Every request that is not GET/HEAD must carry CSRF_HEADER: '1'. The server
 * also rejects a mutating request whose Origin header names another host.
 *
 * Session: cookie SESSION_COOKIE (HttpOnly, SameSite=Strict, Path=/, Secure
 * when the request arrived over TLS). 401 'unauthenticated' on every route
 * below "needs a session" when it is missing or expired.
 *
 *   GET    /api/session                      -> SessionInfo
 *   POST   /api/register   Credentials       -> 201 { user }   + cookie
 *                                               403 'signup_disabled', 409 'username_taken', 400 'invalid'
 *   POST   /api/login      Credentials       -> { user }       + cookie
 *                                               401 'bad_credentials', 429 'rate_limited'
 *   POST   /api/logout                       -> 204 (also without a session)
 * needs a session:
 *   POST   /api/password   PasswordChange    -> 204 + cookie: every session ends,
 *                                               the caller gets a new one
 *                                               403 'bad_credentials'
 *   DELETE /api/account    { password }      -> 204, user and all data deleted
 *                                               403 'bad_credentials'
 *   GET    /api/settings                     -> { settings: AccountSettings | null }
 *   PUT    /api/settings   AccountSettings   -> 204
 *   GET    /api/boards                       -> { boards: BoardMeta[] } newest first
 *   POST   /api/boards     { name }          -> 201 BoardMeta (version 0, no data)
 *   GET    /api/boards/:id                   -> BoardRecord
 *   PUT    /api/boards/:id BoardSave         -> BoardSaved
 *                                               409 'conflict' (error.version = stored version)
 *                                               413 'quota'
 *   PATCH  /api/boards/:id { name }          -> BoardMeta
 *   DELETE /api/boards/:id                   -> 204
 *   PUT    /api/boards/:id/assets/:assetId   raw bytes; headers ASSET_NAME_HEADER
 *                                            (encodeURIComponent), ASSET_MIME_HEADER
 *                                            -> 204, 413 'too_large' | 'quota'
 *   GET    /api/boards/:id/assets/:assetId   -> raw bytes, always served as
 *                                            application/octet-stream (the real
 *                                            type is BoardRecord.assets[].mime)
 * Unknown boards / assets, including another user's, are 404 'not_found'.
 */

export const CSRF_HEADER = 'x-quickwb';
export const ASSET_NAME_HEADER = 'x-asset-name';
export const ASSET_MIME_HEADER = 'x-asset-mime';
export const SESSION_COOKIE = 'qwb_session';

/** 3-32 characters; compared case-insensitively (stored lower-case). */
export const USERNAME_PATTERN = /^[A-Za-z0-9_.-]{3,32}$/;
export const PASSWORD_MIN = 8;
export const PASSWORD_MAX = 200;
export const BOARD_NAME_MAX = 120;
export const MAX_BOARD_BYTES = 64 * 1024 * 1024;
/** Above io/files.ts MAX_FILE_BYTES (50 MiB). */
export const MAX_ASSET_BYTES = 64 * 1024 * 1024;
/** Board and asset ids: what the server generates and what core/assets.ts makes. */
export const ID_PATTERN = /^[A-Za-z0-9_-]{1,200}$/;

export interface ApiError {
  readonly error: { readonly code: string; readonly message: string; readonly version?: number };
}

export interface User {
  readonly id: string;
  readonly username: string;
}

export interface SessionInfo {
  /** Tells a real QuickWB server from a static host answering /api/session with a page. */
  readonly app: 'quickwb';
  readonly user: User | null;
  readonly signupAllowed: boolean;
}

export interface Credentials {
  readonly username: string;
  readonly password: string;
}

export interface PasswordChange {
  readonly currentPassword: string;
  readonly newPassword: string;
}

/** The Solve tool's settings (src/solve/types.ts SolveSettings). An absent option means its default. */
export interface AccountSettings {
  readonly apiKey: string;
  readonly model: string;
  readonly effort?: string;
  readonly showWork?: boolean;
  readonly visuals?: boolean;
  readonly instructions?: string;
  readonly showThinking?: boolean;
}

/** Longest custom instructions of AccountSettings (UTF-16 units). */
export const INSTRUCTIONS_MAX = 4000;

export interface BoardMeta {
  readonly id: string;
  readonly name: string;
  /** ms since the epoch */
  readonly updatedAt: number;
  /** Starts at 0, +1 on every successful save. */
  readonly version: number;
}

/**
 * The saved board. The server stores it as an opaque JSON object; the client
 * runs everything it gets back through the sanitisers in src/core/serialize.ts.
 */
export interface BoardData {
  readonly document: unknown;
  readonly prefs: unknown;
  readonly theme: unknown;
}

export interface AssetMeta {
  readonly id: string;
  readonly name: string;
  readonly mime: string;
  readonly size: number;
}

export interface BoardRecord {
  readonly meta: BoardMeta;
  /** null for a board that was never saved. */
  readonly data: BoardData | null;
  readonly assets: readonly AssetMeta[];
}

export interface BoardSave {
  /** The version this save is based on (conflict detection). */
  readonly version: number;
  readonly data: BoardData;
  /**
   * Every asset the board references. The server deletes this board's other
   * stored assets and reports the listed ones it does not have.
   */
  readonly assetIds: readonly string[];
}

export interface BoardSaved {
  readonly version: number;
  readonly updatedAt: number;
  /** Referenced but not stored: upload these (no new save needed). */
  readonly missingAssets: readonly string[];
}
