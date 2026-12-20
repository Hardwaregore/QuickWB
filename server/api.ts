/**
 * The account API (contract: protocol*.ts) as a request handler that the
 * production server (main.ts) and Vite's dev and preview servers
 * (vite.config.ts) all mount.
 *
 * `handle` returns false for paths outside /api/, except OAuth's discovery
 * documents under /.well-known/ (oauth.ts), which must be at the root of the
 * host. For the rest it always answers: a failing route gives an ApiError, an unexpected failure a bare 500
 * with one log line. Bodies, passwords, tokens and keys are never logged.
 *
 * Order for every request: the cross-site check (anything but GET / HEAD,
 * except a request with a Bearer access token, POST /api/mcp and the OAuth
 * endpoints that programs call, whose cookies are then not believed), then
 * the route, then the caller, and only then the body.
 *
 * Routes: the core ones here (account, profile, boards and assets), then each
 * feature module's `routes()` in a fixed order; the first that knows the path
 * answers it. Feature modules never edit this file.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import * as account from './account.ts';
import { storedState } from './access.ts';
import * as admin from './admin.ts';
import * as aipool from './aipool.ts';
import * as boards from './boards.ts';
import { findPdflatex, noLiveHub, type Ctx, type Methods, type RouteModule, type RouteRequest } from './context.ts';
import { DEFAULT_SCRYPT, type ScryptCost } from './crypto.ts';
import { Database } from './db.ts';
import { BODY_PACE, checkSameSite, HttpError, notFound, sendError, type BodyPace } from './http.ts';
import * as latex from './latex.ts';
import * as live from './live.ts';
import * as mcp from './mcp.ts';
import * as oauth from './oauth.ts';
import * as orgs from './orgs.ts';
import * as profile from './profile.ts';
import { ID_PATTERN, MAX_ASSET_BYTES, MAX_BOARD_BYTES, type SignupMode } from './protocol.ts';
import { OAUTH_REDIRECTS } from './protocol-oauth.ts';
import { BusyError, ByteBudget, DEFAULT_LIMITS, Gate, KnownAddresses, RateLimiter, type Limits } from './ratelimit.ts';
import { bearerSecret, requireSession, SESSION_TTL_MS, Sessions } from './sessions.ts';
import { bootstrapAdmins, createSettings } from './settings.ts';
import * as sharing from './sharing.ts';
import * as tokens from './tokens.ts';

export interface ApiOptions {
  readonly dataDir: string;
  /** Per user unless an admin sets theirs (ServerSettings.defaultQuotaBytes); board data plus asset bytes. */
  readonly quotaBytes?: number;
  /** false = signup 'closed' unless `signup` says otherwise. */
  readonly allowSignup?: boolean;
  /** The default signup mode (an admin can change it; that wins). */
  readonly signup?: SignupMode;
  /** Usernames that are always admins. */
  readonly admins?: readonly string[];
  /**
   * Where the server is reached from outside ("https://board.example.com"):
   * OAuth names itself and its endpoints with it. Absent = each request's own
   * Host header says.
   */
  readonly publicUrl?: string;
  /** Redirect addresses an OAuth client may register, besides Claude's and ones on the user's own computer. */
  readonly oauthRedirects?: readonly string[];
  readonly maxBoards?: number;
  /** Registration stops at this many accounts (default; an admin can change it). */
  readonly maxUsers?: number;
  /** The pdflatex to use; false turns LaTeX figures off; absent = look for one (context.ts findPdflatex). */
  readonly pdflatex?: string | false;
  /** Whom pdflatex runs as when the server runs as root (default 'nobody'). */
  readonly latexUser?: string;
  /** Where the AI proxy forwards to (default https://api.anthropic.com). */
  readonly aiUpstream?: string;
  /** The upstream fetch of the AI proxy (tests fake it). */
  readonly fetch?: typeof fetch;
  /** The rest exist so that tests can run quickly and reach the limits. */
  readonly scrypt?: ScryptCost;
  readonly limits?: Partial<Limits>;
  readonly maxBoardBytes?: number;
  readonly maxAssetBytes?: number;
  readonly sessionTtlMs?: number;
  /** Bytes of request / response bodies held at once, over all users and per user. */
  readonly uploadBudget?: Budget;
  /** The same for uploads below smallBodyBytes, kept apart from the large ones. */
  readonly smallUploadBudget?: Budget;
  readonly smallBodyBytes?: number;
  readonly downloadBudget?: Budget;
  readonly bodyPace?: Partial<BodyPace>;
  readonly now?: () => number;
  readonly log?: (message: string) => void;
}

export interface Budget {
  readonly total: number;
  readonly perUser: number;
}

export interface Api {
  handle(req: IncomingMessage, res: ServerResponse): boolean | Promise<boolean>;
  /**
   * Stops: live rooms are saved and their streams ended at once, new requests
   * get 503, and the database closes when the running ones are done.
   */
  close(): void;
  /** For tests and the feature modules' own start-up: everything the routes use. */
  readonly ctx: Ctx;
}

export const DEFAULT_QUOTA_BYTES = 2048 * 1024 * 1024;
export const DEFAULT_MAX_BOARDS = 500;
export const DEFAULT_MAX_USERS = 20;
export const DEFAULT_AI_UPSTREAM = 'https://api.anthropic.com';
export const DEFAULT_LATEX_USER = 'nobody';

/** Large uploads and board saves: room for two of the largest per user. */
const UPLOAD_BUDGET: Budget = { total: 256 * 1024 * 1024, perUser: 140 * 1024 * 1024 };
/** Smaller ones (most board saves) never wait for a large one. */
const SMALL_BODY_BYTES = 4 * 1024 * 1024;
const SMALL_UPLOAD_BUDGET: Budget = { total: 64 * 1024 * 1024, perUser: 8 * 1024 * 1024 };
/** Downloads: the client fetches four files at once. */
const DOWNLOAD_BUDGET: Budget = { total: 512 * 1024 * 1024, perUser: 272 * 1024 * 1024 };

/** scrypt runs on libuv's four threads; leave two for file reads. */
const SCRYPT_CONCURRENCY = 2;
const SCRYPT_QUEUE = 16;
const PURGE_EVERY_MS = 60 * 60 * 1000;

/** After the core routes, in this order. */
const FEATURES: readonly RouteModule[] = [
  profile.routes,
  admin.routes,
  sharing.routes,
  orgs.routes,
  live.routes,
  aipool.routes,
  latex.routes,
  tokens.routes,
  oauth.routes,
  mcp.routes,
];

/** Does the API answer this request URL? Everything under /api/, and OAuth's discovery documents. */
export function isApiUrl(url: string): boolean {
  return url.startsWith('/api/') || oauth.isWellKnown(pathOf(url));
}

function pathOf(url: string): string {
  const queryAt = url.indexOf('?');
  return queryAt < 0 ? url : url.slice(0, queryAt);
}

/** Opens the database at once, so a bad data directory fails at start-up. */
export function createApi(options: ApiOptions): Api {
  const now = options.now ?? Date.now;
  const db = new Database(options.dataDir, now);
  const log = options.log ?? ((message: string) => console.error(message));
  const pdflatex = options.pdflatex === false ? null : findPdflatex(options.pdflatex);
  const settings = createSettings(db, {
    signup: options.signup ?? (options.allowSignup === false ? 'closed' : 'open'),
    maxUsers: options.maxUsers ?? DEFAULT_MAX_USERS,
    defaultQuotaBytes: options.quotaBytes ?? DEFAULT_QUOTA_BYTES,
  });
  const ctx: Ctx = {
    db,
    sessions: new Sessions(db, now, options.sessionTtlMs ?? SESSION_TTL_MS),
    settings,
    live: noLiveHub(() => ({ data: null, epoch: '', seq: 0 })),
    features: { latex: pdflatex !== null },
    pdflatex,
    latexUser: options.latexUser ?? DEFAULT_LATEX_USER,
    aiUpstream: options.aiUpstream ?? DEFAULT_AI_UPSTREAM,
    fetch: options.fetch ?? fetch,
    publicOrigin: options.publicUrl === undefined ? null : new URL(options.publicUrl).origin,
    oauthRedirects: [...OAUTH_REDIRECTS, ...(options.oauthRedirects ?? [])],
    admins: new Set((options.admins ?? []).map((name) => name.toLowerCase())),
    now,
    log,
    limiter: new RateLimiter(now),
    known: new KnownAddresses(now),
    gate: new Gate(SCRYPT_CONCURRENCY, SCRYPT_QUEUE),
    limits: { ...DEFAULT_LIMITS, ...options.limits },
    scrypt: options.scrypt ?? DEFAULT_SCRYPT,
    maxBoards: options.maxBoards ?? DEFAULT_MAX_BOARDS,
    maxBoardBytes: options.maxBoardBytes ?? MAX_BOARD_BYTES,
    maxAssetBytes: options.maxAssetBytes ?? MAX_ASSET_BYTES,
    uploads: budget(options.uploadBudget ?? UPLOAD_BUDGET),
    smallUploads: budget(options.smallUploadBudget ?? SMALL_UPLOAD_BUDGET),
    smallBodyBytes: options.smallBodyBytes ?? SMALL_BODY_BYTES,
    downloads: budget(options.downloadBudget ?? DOWNLOAD_BUDGET),
    bodyPace: { ...BODY_PACE, ...options.bodyPace },
  };
  ctx.live = noLiveHub((access) => storedState(ctx, access));
  try {
    ctx.live = live.createHub(ctx);
    // LaTeX turns itself off when it cannot run safely: decided now, so the first GET /api/session is right.
    latex.setup(ctx);
    bootstrapAdmins(ctx);
    db.purgeSessions(now());
    oauth.purge(ctx);
  } catch (err) {
    db.close();
    throw err;
  }
  const purge = setInterval(() => {
    try {
      db.purgeSessions(now());
      oauth.purge(ctx);
    } catch (err) {
      log(`[quickwb] purging sessions failed: ${describe(err)}`);
    }
  }, PURGE_EVERY_MS);
  purge.unref();
  let closed = false;
  let running = 0;

  /** The account, profile-free core: session, account, settings, boards and assets. */
  function core(r: RouteRequest): Methods | null {
    switch (r.path) {
      case 'session':
        return { GET: () => account.sessionInfo(ctx, r) };
      case 'register':
        return { POST: () => account.register(ctx, r) };
      case 'login':
        return { POST: () => account.login(ctx, r) };
      case 'logout':
        return { POST: () => account.logout(ctx, r) };
      case 'password':
        return { POST: () => account.changePassword(ctx, r) };
      case 'account':
        return { DELETE: () => account.deleteAccount(ctx, r) };
      case 'settings':
        return {
          GET: () => account.getSettings(ctx, requireSession(ctx, r), r),
          PUT: () => account.putSettings(ctx, requireSession(ctx, r), r),
        };
      case 'boards':
        return { GET: () => boards.listBoards(ctx, r), POST: () => boards.createBoard(ctx, r) };
    }
    const [collection, boardId = '', sub, assetId = '', ...rest] = r.segments;
    if (collection !== 'boards' || !ID_PATTERN.test(boardId) || rest.length > 0) return null;
    if (sub === undefined) {
      return {
        GET: () => boards.getBoard(ctx, r, boardId),
        PUT: () => boards.saveBoard(ctx, r, boardId),
        PATCH: () => boards.renameBoard(ctx, r, boardId),
        DELETE: () => boards.deleteBoard(ctx, r, boardId),
      };
    }
    if (sub === 'view' && r.segments.length === 3) return { PUT: () => boards.putView(ctx, r, boardId) };
    if (sub !== 'assets' || !ID_PATTERN.test(assetId)) return null;
    return {
      GET: () => boards.getAsset(ctx, r, boardId, assetId),
      PUT: () => boards.putAsset(ctx, r, boardId, assetId),
    };
  }

  function route(r: RouteRequest): Methods | null {
    const found = core(r);
    if (found) return found;
    for (const routes of FEATURES) {
      const methods = routes(ctx, r);
      if (methods) return methods;
    }
    return null;
  }

  async function serve(url: string, req: IncomingMessage, res: ServerResponse): Promise<void> {
    // A client that goes away mid-reply must not take the process with it.
    res.on('error', () => {});
    req.on('error', () => {});
    const queryAt = url.indexOf('?');
    const whole = pathOf(url);
    // A discovery document keeps its whole path (with the leading slash, which no path under /api/ has).
    const path = whole.startsWith('/api/') ? whole.slice('/api/'.length) : whole;
    try {
      if (closed) throw new HttpError(503, 'unavailable', 'The server is shutting down.');
      const method = req.method === 'HEAD' ? 'GET' : (req.method ?? 'GET');
      // A Bearer token cannot be added by another site without a preflight, and
      // /api/mcp takes only those: neither needs (or has) the browser's header.
      // Nor do the OAuth endpoints for programs, which act on a secret in the body alone.
      const exempt = bearerSecret(req) !== null || path === 'mcp' || oauth.PROGRAM_PATHS.has(path);
      if (method !== 'GET' && !exempt) checkSameSite(req);
      const r: RouteRequest = {
        path,
        segments: path.split('/'),
        query: new URLSearchParams(queryAt < 0 ? '' : url.slice(queryAt + 1)),
        method,
        req,
        res,
        cookiesTrusted: method === 'GET' || !exempt,
        memo: {},
      };
      const methods = route(r);
      if (!methods) throw notFound();
      if (!Object.hasOwn(methods, method)) throw new HttpError(405, 'method_not_allowed', 'Method not allowed.');
      await methods[method]!();
    } catch (err) {
      let error: HttpError;
      if (err instanceof HttpError) error = err;
      else if (err instanceof BusyError) {
        error = new HttpError(429, 'rate_limited', 'The server is busy. Try again in a moment.', { retryAfterS: 5 });
      } else {
        log(`[quickwb] ${req.method} ${whole} failed: ${describe(err)}`);
        error = new HttpError(500, 'server_error', 'Something went wrong on the server.');
      }
      try {
        sendError(req, res, error);
      } catch (sendFailure) {
        log(`[quickwb] could not send an error reply: ${describe(sendFailure)}`);
        res.destroy();
      }
    }
  }

  const finish = (): void => {
    if (closed && running === 0) db.close();
  };

  return {
    ctx,
    handle(req, res) {
      const url = req.url ?? '';
      if (!isApiUrl(url)) return false;
      running++;
      return serve(url, req, res).then(() => {
        running--;
        finish();
        return true;
      });
    },
    close() {
      if (closed) return;
      closed = true;
      clearInterval(purge);
      try {
        ctx.live.close();
      } catch (err) {
        log(`[quickwb] closing the live rooms failed: ${describe(err)}`);
      }
      finish();
    },
  };
}

function budget({ total, perUser }: Budget): ByteBudget {
  return new ByteBudget(total, perUser);
}

function describe(err: unknown): string {
  return err instanceof Error ? (err.stack ?? `${err.name}: ${err.message}`) : String(err);
}
