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
 * Unknown boards / assets, including ones the caller has no access to, are 404 'not_found'.
 *
 * SCHEMA v2 additions (roles, profiles, sharing, organizations, live boards,
 * pooled AI keys, LaTeX figures, access tokens and the MCP endpoint) have their
 * own contract files next to this one:
 *   protocol-admin.ts    /api/admin/...
 *   protocol-sharing.ts  /api/boards/:id/{sharing,members,links,org,access}, /api/share, /api/orgs/...
 *   protocol-live.ts     /api/boards/:id/live...
 *   protocol-ai.ts       /api/orgs/:id/keys..., /api/ai/..., /api/latex
 *   protocol-mcp.ts      /api/tokens, /api/mcp
 *   protocol-oauth.ts    /api/oauth/..., /.well-known/oauth-... (signing a program in to /api/mcp)
 *
 * Changes to the routes above:
 *   GET    /api/session                      SessionInfo also carries `signup`, `features` and the full User
 *   POST   /api/register                     -> 201 { user } + cookie, or 202 { pending: true } (no cookie)
 *                                               when new accounts wait for an admin's approval
 *   POST   /api/login                        also 403 'pending_approval' | 'banned' (only with the right password)
 *   GET    /api/boards                       every board the user can open: their own, shared with
 *                                            them, and their organizations' (BoardMeta.access says which)
 *   POST   /api/boards     { name, orgId? }  orgId creates the board in that organization
 *   GET    /api/boards/:id                   also with LINK_HEADER instead of a session (link guests)
 *   PUT    /api/boards/:id                   409 'shared' for a shared board, which is never saved this
 *                                            way: the client reopens it live (protocol-live.ts)
 *   DELETE /api/account                      also 409 'last_admin' for the only active admin
 *   PUT    /api/boards/:id/view  BoardView   -> 204, the caller's own camera / prefs / theme of a shared board
 * needs a session (profile):
 *   GET    /api/profile                      -> Profile
 *   PATCH  /api/profile    { displayName }   -> User
 *   PUT    /api/profile/avatar               raw image bytes (Content-Type one of AVATAR_TYPES,
 *                                            at most AVATAR_MAX_BYTES) -> User
 *   DELETE /api/profile/avatar               -> User
 *   GET    /api/users/lookup?name=<username> -> PublicUser, 404 'user_not_found' (exact name; also for
 *                                            accounts that are pending or banned); rate limited
 * needs nothing:
 *   GET    /api/users/:id/avatar?v=<version> -> the image (its own Content-Type), 404 when there is none
 */

export const CSRF_HEADER = 'x-quickwb';
export const ASSET_NAME_HEADER = 'x-asset-name';
export const ASSET_MIME_HEADER = 'x-asset-mime';
export const SESSION_COOKIE = 'qwb_session';
/** Carries a share-link token (base64url) in place of a session: see protocol-sharing.ts. */
export const LINK_HEADER = 'x-quickwb-link';

/** 3-32 characters; compared case-insensitively (stored lower-case). */
export const USERNAME_PATTERN = /^[A-Za-z0-9_.-]{3,32}$/;
export const PASSWORD_MIN = 8;
export const PASSWORD_MAX = 200;
export const BOARD_NAME_MAX = 120;
/**
 * Characters no name other people see may hold (board, display, organization
 * and key names, ban reasons): C0/C1 controls (line breaks, tabs), the line and
 * paragraph separators, and the bidi embeddings, overrides and isolates that
 * reorder the text around them. 400 'invalid' where they are sent.
 */
export const NAME_CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/;
export const MAX_BOARD_BYTES = 64 * 1024 * 1024;
/** Above io/files.ts MAX_FILE_BYTES (50 MiB). */
export const MAX_ASSET_BYTES = 64 * 1024 * 1024;
/** Board and asset ids: what the server generates and what core/assets.ts makes. */
export const ID_PATTERN = /^[A-Za-z0-9_-]{1,200}$/;

export interface ApiError {
  readonly error: { readonly code: string; readonly message: string; readonly version?: number };
}

export const DISPLAY_NAME_MAX = 60;
export const AVATAR_MAX_BYTES = 256 * 1024;
/**
 * The server goes by the file's first bytes, not the Content-Type, and refuses
 * pictures larger than AVATAR_MAX_SIDE pixels a side. Never SVG.
 */
export const AVATAR_TYPES: readonly string[] = ['image/png', 'image/jpeg', 'image/webp'];
export const AVATAR_MAX_SIDE = 1024;

export type UserRole = 'user' | 'admin';

/** What other people may see of a user. Stored in the clear, like the username. */
export interface PublicUser {
  readonly id: string;
  readonly username: string;
  /** '' = none set: show the username. */
  readonly displayName: string;
  /** Version of the profile picture (GET /api/users/:id/avatar?v=<this>); 0 = none. */
  readonly avatar: number;
}

/** The signed-in user. */
export interface User extends PublicUser {
  readonly role: UserRole;
}

/** 'approval': anyone may register, but an admin has to approve the account before it can sign in. */
export type SignupMode = 'open' | 'approval' | 'closed';

/** What this server can do, so the client offers only that. */
export interface ServerFeatures {
  /** POST /api/latex works (pdflatex is installed). */
  readonly latex: boolean;
}

export interface SessionInfo {
  /** Tells a real QuickWB server from a static host answering /api/session with a page. */
  readonly app: 'quickwb';
  readonly user: User | null;
  /** True when registering is possible right now (signup is not 'closed' and there is room). */
  readonly signupAllowed: boolean;
  readonly signup: SignupMode;
  readonly features: ServerFeatures;
}

/** Reply of POST /api/register when the account has to be approved first (status 202). */
export interface RegisterPending {
  readonly pending: true;
}

export interface Profile {
  readonly user: User;
  /** ms since the epoch */
  readonly createdAt: number;
  /** Bytes stored by the boards this user owns, and the most they may store. */
  readonly storageBytes: number;
  readonly quotaBytes: number;
  readonly boards: number;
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
  /**
   * Whose API key AI requests use: absent / 'own' = `apiKey`, sent straight to
   * the API from the browser; 'org:<orgId>' = that organization's pooled keys,
   * through POST /api/ai/v1/messages (protocol-ai.ts).
   */
  readonly keySource?: string;
  /** Let Solve write and draw on the highlighted area itself (absent = on). */
  readonly annotate?: boolean;
}

/** Longest custom instructions of AccountSettings (UTF-16 units). */
export const INSTRUCTIONS_MAX = 4000;

/**
 * The AI tools an organization can switch off (protocol-sharing.ts OrgPolicy):
 *   solve        the Solve tool
 *   handwriting  Turn handwriting into LaTeX
 *   annotate     Solve writing and drawing on the board itself
 *   figures      LaTeX (TikZ / pgfplots) figures compiled by POST /api/latex
 */
export type AiTool = 'solve' | 'handwriting' | 'annotate' | 'figures';
export const AI_TOOLS: readonly AiTool[] = ['solve', 'handwriting', 'annotate', 'figures'];

/** 'owner' and 'editor' may change the board, 'viewer' only look. */
export type BoardRole = 'owner' | 'editor' | 'viewer';

export interface OrgRef {
  readonly id: string;
  readonly name: string;
}

export interface BoardAccessInfo {
  readonly role: BoardRole;
  /** May rename, delete, share and set who has access (the owner; an organization's admins). */
  readonly manage: boolean;
  /** How the caller got in. 'link' = a share link without an account. */
  readonly via: 'owner' | 'member' | 'org' | 'link';
}

export interface BoardMeta {
  readonly id: string;
  readonly name: string;
  /** ms since the epoch */
  readonly updatedAt: number;
  /** Starts at 0, +1 on every successful save. */
  readonly version: number;
  readonly access: BoardAccessInfo;
  /** Whose storage the board counts against. */
  readonly owner: PublicUser;
  /** The organization the board belongs to, or null for a personal board. */
  readonly org: OrgRef | null;
  /**
   * True when the board is edited live (protocol-live.ts) and is never saved
   * with PUT /api/boards/:id by the app: anyone but the owner can open it
   * (members, a link, an organization), or the owner has a 'write' access
   * token (a coding agent may be drawing on it).
   */
  readonly shared: boolean;
  /** True when anyone but the owner can open it (members, a link, an organization): what "Shared" means to a person. */
  readonly withOthers: boolean;
}

/** One user's own view of a shared board (PUT /api/boards/:id/view). Sanitised by the client like BoardData. */
export interface BoardView {
  readonly camera: unknown;
  readonly prefs: unknown;
  readonly theme: unknown;
}

/** Where a shared board's live room stands (protocol-live.ts). Stored with the board, so it survives restarts. */
export interface LiveInfo {
  /** Changes only when operations were lost: sequence numbers of another epoch mean nothing. */
  readonly epoch: string;
  /** The last operation that `data` includes. */
  readonly seq: number;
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
  /** For a shared board: connect to the live room from here. null for a board only its owner can open. */
  readonly live: LiveInfo | null;
  /** The caller's saved view of a shared board, or null (use data's camera / prefs / theme). */
  readonly view: BoardView | null;
  /** AI tools the board's organization has turned off for the caller on this board ([] for a personal board). */
  readonly aiOff: readonly AiTool[];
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
