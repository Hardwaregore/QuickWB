/**
 * The account API (contract: protocol.ts) as a request handler that the
 * production server (main.ts) and Vite's dev and preview servers
 * (vite.config.ts) all mount.
 *
 * `handle` returns false for paths outside /api/. For the rest it always
 * answers: a failing route gives an ApiError, an unexpected failure a bare 500
 * with one log line. Bodies, passwords, tokens and keys are never logged.
 *
 * Order for every request: the cross-site check (anything but GET / HEAD),
 * then the route, then the session, and only then the body.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import * as account from './account.ts';
import * as boards from './boards.ts';
import { DEFAULT_SCRYPT, type ScryptCost } from './crypto.ts';
import { Database } from './db.ts';
import { BODY_PACE, checkSameSite, HttpError, notFound, sendError, type BodyPace } from './http.ts';
import { ID_PATTERN, MAX_ASSET_BYTES, MAX_BOARD_BYTES } from './protocol.ts';
import { BusyError, ByteBudget, DEFAULT_LIMITS, Gate, KnownAddresses, RateLimiter, type Limits } from './ratelimit.ts';
import { SESSION_TTL_MS, Sessions, type Auth } from './sessions.ts';

export interface ApiOptions {
  readonly dataDir: string;
  /** Per user; board data plus asset bytes. */
  readonly quotaBytes?: number;
  readonly allowSignup?: boolean;
  readonly maxBoards?: number;
  /** Registration stops at this many accounts. */
  readonly maxUsers?: number;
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
  close(): void;
}

export const DEFAULT_QUOTA_BYTES = 2048 * 1024 * 1024;
export const DEFAULT_MAX_BOARDS = 500;
export const DEFAULT_MAX_USERS = 20;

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

type Handler = () => void | Promise<void>;

/** Opens the database at once, so a bad data directory fails at start-up. */
export function createApi(options: ApiOptions): Api {
  const db = new Database(options.dataDir);
  const now = options.now ?? Date.now;
  const log = options.log ?? ((message: string) => console.error(message));
  const sessions = new Sessions(db, now, options.sessionTtlMs ?? SESSION_TTL_MS);
  const ctx: account.AccountContext & boards.BoardContext = {
    db,
    sessions,
    now,
    limiter: new RateLimiter(now),
    known: new KnownAddresses(now),
    gate: new Gate(SCRYPT_CONCURRENCY, SCRYPT_QUEUE),
    limits: { ...DEFAULT_LIMITS, ...options.limits },
    scrypt: options.scrypt ?? DEFAULT_SCRYPT,
    allowSignup: options.allowSignup ?? true,
    maxUsers: options.maxUsers ?? DEFAULT_MAX_USERS,
    uploads: budget(options.uploadBudget ?? UPLOAD_BUDGET),
    smallUploads: budget(options.smallUploadBudget ?? SMALL_UPLOAD_BUDGET),
    smallBodyBytes: options.smallBodyBytes ?? SMALL_BODY_BYTES,
    downloads: budget(options.downloadBudget ?? DOWNLOAD_BUDGET),
    bodyPace: { ...BODY_PACE, ...options.bodyPace },
    quotaBytes: options.quotaBytes ?? DEFAULT_QUOTA_BYTES,
    maxBoards: options.maxBoards ?? DEFAULT_MAX_BOARDS,
    maxBoardBytes: options.maxBoardBytes ?? MAX_BOARD_BYTES,
    maxAssetBytes: options.maxAssetBytes ?? MAX_ASSET_BYTES,
  };

  db.purgeSessions(now());
  const purge = setInterval(() => {
    try {
      db.purgeSessions(now());
    } catch (err) {
      log(`[quickwb] purging sessions failed: ${describe(err)}`);
    }
  }, PURGE_EVERY_MS);
  purge.unref();
  let closed = false;

  /** The methods of a path under /api/, or null for an unknown path. */
  function route(path: string, req: IncomingMessage, res: ServerResponse): Record<string, Handler> | null {
    const signedIn = (run: (auth: Auth) => void | Promise<void>): Handler => () => run(sessions.require(req, res));
    switch (path) {
      case 'session':
        return { GET: () => account.sessionInfo(ctx, req, res) };
      case 'register':
        return { POST: () => account.register(ctx, req, res) };
      case 'login':
        return { POST: () => account.login(ctx, req, res) };
      case 'logout':
        return { POST: () => account.logout(ctx, req, res) };
      case 'password':
        return { POST: signedIn((auth) => account.changePassword(ctx, auth, req, res)) };
      case 'account':
        return { DELETE: signedIn((auth) => account.deleteAccount(ctx, auth, req, res)) };
      case 'settings':
        return {
          GET: signedIn((auth) => account.getSettings(ctx, auth, res)),
          PUT: signedIn((auth) => account.putSettings(ctx, auth, req, res)),
        };
      case 'boards':
        return {
          GET: signedIn((auth) => boards.listBoards(ctx, auth, res)),
          POST: signedIn((auth) => boards.createBoard(ctx, auth, req, res)),
        };
    }
    const [collection, boardId = '', sub, assetId = '', ...rest] = path.split('/');
    if (collection !== 'boards' || !ID_PATTERN.test(boardId) || rest.length > 0) return null;
    if (sub === undefined) {
      return {
        GET: signedIn((auth) => boards.getBoard(ctx, auth, boardId, res)),
        PUT: signedIn((auth) => boards.saveBoard(ctx, auth, boardId, req, res)),
        PATCH: signedIn((auth) => boards.renameBoard(ctx, auth, boardId, req, res)),
        DELETE: signedIn((auth) => boards.deleteBoard(ctx, auth, boardId, res)),
      };
    }
    if (sub !== 'assets' || !ID_PATTERN.test(assetId)) return null;
    return {
      GET: signedIn((auth) => boards.getAsset(ctx, auth, boardId, assetId, res)),
      PUT: signedIn((auth) => boards.putAsset(ctx, auth, boardId, assetId, req, res)),
    };
  }

  async function serve(path: string, req: IncomingMessage, res: ServerResponse): Promise<void> {
    // A client that goes away mid-reply must not take the process with it.
    res.on('error', () => {});
    req.on('error', () => {});
    try {
      if (closed) throw new HttpError(503, 'unavailable', 'The server is shutting down.');
      const method = req.method === 'HEAD' ? 'GET' : (req.method ?? 'GET');
      if (method !== 'GET') checkSameSite(req);
      const methods = route(path, req, res);
      if (!methods) throw notFound();
      if (!Object.hasOwn(methods, method)) throw new HttpError(405, 'method_not_allowed', 'Method not allowed.');
      await methods[method]!();
    } catch (err) {
      let error: HttpError;
      if (err instanceof HttpError) error = err;
      else if (err instanceof BusyError) {
        error = new HttpError(429, 'rate_limited', 'The server is busy. Try again in a moment.', { retryAfterS: 5 });
      } else {
        log(`[quickwb] ${req.method} /api/${path} failed: ${describe(err)}`);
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

  return {
    handle(req, res) {
      const url = req.url ?? '';
      const query = url.indexOf('?');
      const path = query < 0 ? url : url.slice(0, query);
      if (!path.startsWith('/api/')) return false;
      return serve(path.slice('/api/'.length), req, res).then(() => true);
    },
    close() {
      if (closed) return;
      closed = true;
      clearInterval(purge);
      db.close();
    },
  };
}

function budget({ total, perUser }: Budget): ByteBudget {
  return new ByteBudget(total, perUser);
}

function describe(err: unknown): string {
  return err instanceof Error ? (err.stack ?? `${err.name}: ${err.message}`) : String(err);
}
