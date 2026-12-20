/**
 * What every route gets: the request context (Ctx) with the database, the
 * limits, the settings and the live hub, the shape of a routed request, and
 * the principals a request can act as. Feature modules (admin.ts, sharing.ts,
 * ...) export `routes(ctx, r)`, which answers the methods of a path it knows,
 * or null; api.ts asks each in turn.
 *
 * Callers are found with the helpers in sessions.ts (requireUser,
 * requireSession, requireAdmin, findPrincipal) and boards opened with
 * access.ts.
 */
import { accessSync, constants, statSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { delimiter, join } from 'node:path';
import type { BoardAccess } from './access.ts';
import type { ScryptCost } from './crypto.ts';
import type { Database } from './db.ts';
import type { BodyPace } from './http.ts';
import type { BoardData, UserRole } from './protocol.ts';
import type { LiveOp } from './protocol-live.ts';
import type { TokenScope } from './protocol-mcp.ts';
import type { ShareRole } from './protocol-sharing.ts';
import type { ByteBudget, Gate, KnownAddresses, Limits, RateLimiter } from './ratelimit.ts';
import type { Sessions } from './sessions.ts';
import type { SettingsStore } from './settings.ts';

/** A signed-in user, by cookie session or by access token. */
export interface UserPrincipal {
  readonly kind: 'user';
  readonly userId: string;
  readonly username: string;
  /** The user's data key: lives only as long as the request. */
  readonly dek: Buffer;
  readonly role: UserRole;
  readonly via: 'session' | 'token';
  /** 'write' for a session. */
  readonly scope: TokenScope;
  /** SHA-256 of the session cookie's or the access token's secret. */
  readonly tokenHash: Buffer;
  /**
   * Set when the token is an OAuth access token (oauth.ts): the connection it
   * belongs to. Such a principal exists only inside POST /api/mcp.
   */
  readonly grantId?: string;
}

/** Someone with a share link and no account (or whose account cannot open the board). */
export interface LinkPrincipal {
  readonly kind: 'link';
  readonly linkId: string;
  readonly boardId: string;
  readonly role: ShareRole;
  readonly boardKey: Buffer;
}

export type Principal = UserPrincipal | LinkPrincipal;

/** The existing name keeps working. */
export type Auth = UserPrincipal;

/** One request under /api/, after routing has split it. */
export interface RouteRequest {
  /** Without the leading /api/ and the query, not decoded ('boards/abc/assets/x'). */
  readonly path: string;
  readonly segments: readonly string[];
  readonly query: URLSearchParams;
  /** GET for HEAD. */
  readonly method: string;
  readonly req: IncomingMessage;
  readonly res: ServerResponse;
  /**
   * False when the request skipped the cross-site check (a Bearer token, or
   * /api/mcp): its cookies are then never believed.
   */
  readonly cookiesTrusted: boolean;
  /** Filled in by sessions.ts on first use: each request is authenticated once. */
  memo: { user?: UserPrincipal | null; link?: LinkPrincipal | null };
}

export type Handler = () => void | Promise<void>;

/** The handlers of one path by method ('GET' also answers HEAD). An unknown method is 405. */
export type Methods = Readonly<Record<string, Handler>>;

/** What each feature module exports. */
export type RouteModule = (ctx: Ctx, r: RouteRequest) => Methods | null;

export interface Features {
  /** POST /api/latex works. Starts as "pdflatex was found"; latex.ts may turn it off. */
  latex: boolean;
}

export interface Ctx {
  readonly db: Database;
  readonly sessions: Sessions;
  readonly settings: SettingsStore;
  /** Live rooms of shared boards (live.ts; a no-op hub until then). Set once at start. */
  live: LiveHub;
  readonly features: Features;
  /** The pdflatex executable, or null when there is none (or it was turned off). */
  readonly pdflatex: string | null;
  /**
   * Whom pdflatex runs as when the server itself runs as root
   * (QUICKWB_LATEX_USER, default 'nobody'); latex.ts resolves it.
   */
  readonly latexUser: string;
  /** Where the AI proxy sends requests (default https://api.anthropic.com), and how. */
  readonly aiUpstream: string;
  readonly fetch: typeof fetch;
  /**
   * Where this server is reached from outside ("https://board.example.com",
   * QUICKWB_PUBLIC_URL), or null: then each request's own Host says (http.ts
   * requestOrigin). OAuth names its endpoints and its issuer with it.
   */
  readonly publicOrigin: string | null;
  /** Redirect addresses an OAuth client may register, besides ones on the user's own computer. */
  readonly oauthRedirects: readonly string[];
  /** Usernames that are always admins (QUICKWB_ADMINS), lower-case. */
  readonly admins: ReadonlySet<string>;
  readonly now: () => number;
  readonly log: (message: string) => void;
  readonly limiter: RateLimiter;
  readonly known: KnownAddresses;
  /** Bounds the password derivations running and waiting. */
  readonly gate: Gate;
  readonly limits: Limits;
  readonly scrypt: ScryptCost;
  readonly maxBoards: number;
  readonly maxBoardBytes: number;
  readonly maxAssetBytes: number;
  /** Bodies held in memory at once (ratelimit.ts ByteBudget); smallUploads for those below smallBodyBytes. */
  readonly uploads: ByteBudget;
  readonly smallUploads: ByteBudget;
  readonly smallBodyBytes: number;
  readonly downloads: ByteBudget;
  readonly bodyPace: BodyPace;
}

/** Which live streams a revalidate() call is about. */
export type LiveScope =
  | { readonly boardId: string }
  | { readonly userId: string }
  | { readonly orgId: string }
  | { readonly tokenHash: Buffer }
  | 'all';

/** A room's state: the board's data as of operation `seq` of `epoch`. */
export interface LiveState {
  readonly data: BoardData | null;
  readonly epoch: string;
  readonly seq: number;
}

/**
 * The live rooms (live.ts). A room exists only for a board that has a board
 * key, and holds that key, never a DEK.
 */
export interface LiveHub {
  /**
   * The board as an editor sees it now (MCP reads): the open room's state, or
   * what is stored when no room is open. Never opens a room (an open room
   * makes whole-board saves 409 'shared'). Never used by GET /api/boards/:id.
   */
  open(access: BoardAccess): LiveState;
  /** The state of the board's room if one is open, else null; never opens one (GET /api/boards/:id). */
  state(boardId: string): LiveState | null;
  isOpen(boardId: string): boolean;
  /**
   * Bytes the owner's open rooms accepted beyond what they have stored: not in
   * db.usage yet, so quota checks add it (boards.ts files, live.ts batches).
   */
  unsavedBytes(ownerId: string): number;
  connections(boardId?: string): number;
  /** Server-side edits (MCP). Opens the room; returns the batch's seq. Persisted like any other edit. */
  apply(access: BoardAccess, ops: readonly LiveOp[], from: string): number;
  /** Save now and close the room if nobody is connected. */
  settle(boardId: string): void;
  /**
   * Runs the access check again (access.ts recheckAccess: membership graph,
   * user status, session / token still there) for every stream in `scope`:
   *   { boardId }   streams of that board
   *   { userId }    streams of that user, on any board
   *   { orgId }     streams of boards that are, or were when their room opened, in that organization
   *   { tokenHash } streams opened with that session or access token
   *   'all'         every stream
   * A stream whose access is gone gets `access: 'gone'`, one whose role changed
   * `access: 'role'`, and both end. A room whose board no longer exists is
   * closed WITHOUT saving. Call it after the change has committed.
   */
  revalidate(scope: LiveScope): void;
  renamed(boardId: string, name: string): void;
  /** Server shutdown: save everything, send 'bye', end streams. */
  close(): void;
}

/**
 * The hub before live.ts exists: no rooms, nobody connected. `load` reads the
 * stored state, so open() (MCP) still answers from what was last saved.
 */
export function noLiveHub(load: (access: BoardAccess) => LiveState): LiveHub {
  return {
    open: (access) => load(access),
    state: () => null,
    isOpen: () => false,
    unsavedBytes: () => 0,
    connections: () => 0,
    apply: () => {
      throw new Error('Live editing is not available on this server.');
    },
    settle: () => {},
    revalidate: () => {},
    renamed: () => {},
    close: () => {},
  };
}

/** Where pdflatex is looked for when QUICKWB_PDFLATEX does not say. */
const TEX_DIRS = ['/Library/TeX/texbin', '/usr/bin'];

function executable(file: string): boolean {
  try {
    accessSync(file, constants.X_OK);
    return statSync(file).isFile();
  } catch {
    return false;
  }
}

/**
 * The pdflatex to run: `configured` when it is an executable file, else the
 * first one on PATH, /Library/TeX/texbin or /usr/bin; null when there is none.
 */
export function findPdflatex(configured?: string, path = process.env['PATH'] ?? ''): string | null {
  if (configured) return executable(configured) ? configured : null;
  const dirs = [...path.split(delimiter).filter((dir) => dir.startsWith('/')), ...TEX_DIRS];
  for (const dir of dirs) {
    const file = join(dir, 'pdflatex');
    if (executable(file)) return file;
  }
  return null;
}
