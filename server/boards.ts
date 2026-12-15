/**
 * The board and asset routes. A board is looked up together with its owner, so
 * another user's ids are as unknown as made-up ones.
 *
 * Saving is optimistic: a save names the version it is based on and is refused
 * (409) when the board has moved on. A successful save drops the board's
 * assets that are no longer referenced and reports referenced ones that still
 * have to be uploaded. Board data plus asset bytes count towards a per-user
 * quota.
 *
 * Bodies, up and down, are admitted through a byte budget (ratelimit.ts) so
 * that many at once wait instead of filling the memory. Small uploads have a
 * budget of their own: a board save must not queue behind other people's files.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { randomId, seal, unseal } from './crypto.ts';
import type { BoardRow, Database } from './db.ts';
import type { ByteBudget } from './ratelimit.ts';
import {
  header,
  HttpError,
  invalid,
  isObject,
  notFound,
  readBody,
  readJson,
  sendBytes,
  sendEmpty,
  sendJson,
  sendRawJson,
  type BodyPace,
} from './http.ts';
import {
  ASSET_MIME_HEADER,
  ASSET_NAME_HEADER,
  BOARD_NAME_MAX,
  ID_PATTERN,
  type AssetMeta,
  type BoardMeta,
  type BoardSaved,
} from './protocol.ts';
import type { Auth, Sessions } from './sessions.ts';

const NAME_BYTES = 4 * 1024;
/** A download whose reader takes nothing for this long is dropped. */
const DOWNLOAD_IDLE_MS = 60_000;
/** Room in a save request around the board data: the version and the asset ids. */
const SAVE_EXTRA_BYTES = 1024 * 1024;
const ASSET_IDS_MAX = 5000;
const ASSET_NAME_MAX = 1000;
const MIME_PATTERN = /^[\x20-\x7e]{1,255}$/;

export interface BoardContext {
  readonly db: Database;
  readonly sessions: Sessions;
  readonly quotaBytes: number;
  readonly maxBoards: number;
  readonly maxBoardBytes: number;
  readonly maxAssetBytes: number;
  readonly uploads: ByteBudget;
  /** For uploads that declare less than smallBodyBytes. */
  readonly smallUploads: ByteBudget;
  readonly smallBodyBytes: number;
  readonly downloads: ByteBudget;
  readonly bodyPace: BodyPace;
  readonly now: () => number;
}

const quotaExceeded = (): HttpError => new HttpError(413, 'quota', 'Your storage on this server is full.');

/**
 * Room for `bytes` in the budget, waiting if need be; the caller releases it.
 * The wait ends when the client goes away, and the session is checked again.
 */
async function reserve(ctx: BoardContext, budget: ByteBudget, auth: Auth, bytes: number, res: ServerResponse): Promise<() => void> {
  const gone = new AbortController();
  const onClose = (): void => gone.abort();
  res.once('close', onClose);
  if (res.destroyed) gone.abort();
  try {
    const release = await budget.acquire(auth.userId, bytes, gone.signal);
    try {
      ctx.sessions.stillValid(auth);
    } catch (err) {
      release();
      throw err;
    }
    return release;
  } finally {
    res.off('close', onClose);
  }
}

const uploadRoom = (ctx: BoardContext, bytes: number): ByteBudget =>
  bytes < ctx.smallBodyBytes ? ctx.smallUploads : ctx.uploads;

/** The declared length of the request body, or `otherwise` when it does not say. */
function declaredLength(req: IncomingMessage, otherwise: number): number {
  const declared = Number(header(req, 'content-length') ?? Number.NaN);
  return Number.isFinite(declared) && declared >= 0 ? declared : otherwise;
}

/** The reply's bytes stay reserved until it has left (or the connection is gone). */
function holdUntilSent(res: ServerResponse, release: () => void): void {
  if (res.destroyed) return release();
  res.once('close', release);
  res.setTimeout(DOWNLOAD_IDLE_MS, () => res.destroy());
}

function sealName(auth: Auth, boardId: string, name: string): Buffer {
  return seal(auth.dek, Buffer.from(name, 'utf8'), ['board-name', auth.userId, boardId]);
}

function meta(auth: Auth, row: BoardRow): BoardMeta {
  const name = unseal(auth.dek, row.name, ['board-name', auth.userId, row.id]).toString('utf8');
  return { id: row.id, name, updatedAt: row.updated_at, version: row.version };
}

function owned(ctx: BoardContext, auth: Auth, boardId: string): BoardRow {
  const row = ctx.db.board(auth.userId, boardId);
  if (!row) throw notFound();
  return row;
}

async function readName(req: IncomingMessage): Promise<string> {
  const { name } = await readJson(req, NAME_BYTES);
  const trimmed = typeof name === 'string' ? name.trim() : '';
  if (trimmed.length === 0 || trimmed.length > BOARD_NAME_MAX) {
    throw invalid(`A board name is 1 to ${BOARD_NAME_MAX} characters.`);
  }
  return trimmed;
}

export function listBoards(ctx: BoardContext, auth: Auth, res: ServerResponse): void {
  sendJson(res, 200, { boards: ctx.db.boards(auth.userId).map((row) => meta(auth, row)) });
}

export async function createBoard(ctx: BoardContext, auth: Auth, req: IncomingMessage, res: ServerResponse): Promise<void> {
  const name = await readName(req);
  const id = randomId();
  const created = ctx.db.transaction((): BoardMeta => {
    ctx.sessions.stillValid(auth);
    if (ctx.db.boardCount(auth.userId) >= ctx.maxBoards) {
      throw new HttpError(413, 'quota', `You already have ${ctx.maxBoards} boards, the most this server keeps.`);
    }
    const now = ctx.now();
    ctx.db.insertBoard(id, auth.userId, sealName(auth, id, name), now);
    return { id, name, updatedAt: now, version: 0 };
  });
  sendJson(res, 201, created);
}

export async function getBoard(ctx: BoardContext, auth: Auth, boardId: string, res: ServerResponse): Promise<void> {
  const release = await reserve(ctx, ctx.downloads, auth, owned(ctx, auth, boardId).data_size, res);
  try {
    const row = owned(ctx, auth, boardId);
    const sealed = ctx.db.boardData(boardId);
    // The stored data is already JSON: splice it in rather than parse and re-encode megabytes.
    const data = sealed ? unseal(auth.dek, sealed, ['board-data', auth.userId, boardId]).toString('utf8') : 'null';
    const assets: AssetMeta[] = ctx.db.assets(boardId).map((asset) => {
      const info = JSON.parse(unseal(auth.dek, asset.meta, ['asset-meta', auth.userId, boardId, asset.id]).toString('utf8')) as {
        name: string;
        mime: string;
      };
      return { id: asset.id, name: info.name, mime: info.mime, size: asset.size };
    });
    holdUntilSent(res, release);
    sendRawJson(res, 200, `{"meta":${JSON.stringify(meta(auth, row))},"data":${data},"assets":${JSON.stringify(assets)}}`);
  } catch (err) {
    release();
    throw err;
  }
}

export async function saveBoard(
  ctx: BoardContext,
  auth: Auth,
  boardId: string,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  owned(ctx, auth, boardId); // before reading what may be many megabytes
  const limit = ctx.maxBoardBytes + SAVE_EXTRA_BYTES;
  const declared = declaredLength(req, limit);
  if (declared > limit) throw new HttpError(413, 'too_large', 'The request is too large.');
  const release = await reserve(ctx, uploadRoom(ctx, declared), auth, declared, res);
  try {
    const body = await readJson(req, limit, ctx.bodyPace);
    const { version, data, assetIds } = body;
    if (typeof version !== 'number' || !Number.isSafeInteger(version) || version < 0 || !isObject(data)) throw invalid();
    if (!Array.isArray(assetIds) || !assetIds.every((id): id is string => typeof id === 'string' && ID_PATTERN.test(id))) {
      throw invalid();
    }
    const wanted = new Set(assetIds);
    if (wanted.size > ASSET_IDS_MAX) throw invalid('A board cannot hold that many files.');
    const json = Buffer.from(JSON.stringify(data), 'utf8');
    if (json.length > ctx.maxBoardBytes) throw new HttpError(413, 'too_large', 'The board is too large to save.');
    const sealed = seal(auth.dek, json, ['board-data', auth.userId, boardId]);

    const saved = ctx.db.transaction((): BoardSaved => {
      ctx.sessions.stillValid(auth);
      const row = owned(ctx, auth, boardId);
      if (row.version !== version) {
        throw new HttpError(409, 'conflict', 'The board was saved somewhere else.', { version: row.version });
      }
      const before = ctx.db.usage(auth.userId);
      const stored = new Set<string>();
      for (const asset of ctx.db.assets(boardId)) {
        if (wanted.has(asset.id)) stored.add(asset.id);
        else ctx.db.deleteAsset(boardId, asset.id);
      }
      const updatedAt = ctx.now();
      ctx.db.saveBoard(boardId, version + 1, updatedAt, sealed, json.length);
      const after = ctx.db.usage(auth.userId);
      // A save that frees space is allowed even over the quota (it may have been lowered).
      if (after > ctx.quotaBytes && after > before) throw quotaExceeded();
      return { version: version + 1, updatedAt, missingAssets: [...wanted].filter((id) => !stored.has(id)) };
    });
    sendJson(res, 200, saved);
  } finally {
    release();
  }
}

export async function renameBoard(
  ctx: BoardContext,
  auth: Auth,
  boardId: string,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  owned(ctx, auth, boardId);
  const name = await readName(req);
  const renamed = ctx.db.transaction((): BoardMeta => {
    ctx.sessions.stillValid(auth);
    const row = owned(ctx, auth, boardId);
    ctx.db.renameBoard(boardId, sealName(auth, boardId, name));
    return { id: boardId, name, updatedAt: row.updated_at, version: row.version };
  });
  sendJson(res, 200, renamed);
}

export function deleteBoard(ctx: BoardContext, auth: Auth, boardId: string, res: ServerResponse): void {
  owned(ctx, auth, boardId);
  ctx.db.deleteBoard(boardId);
  sendEmpty(res);
}

/** Throws unless an asset costing `cost` bytes fits under this id (replacing what is there). */
function checkAssetRoom(ctx: BoardContext, auth: Auth, boardId: string, assetId: string, cost: number): void {
  const old = ctx.db.assetCost(boardId, assetId);
  if (old === null && ctx.db.assetCount(boardId) >= ASSET_IDS_MAX) throw quotaExceeded();
  if (cost > (old ?? 0) && ctx.db.usage(auth.userId) - (old ?? 0) + cost > ctx.quotaBytes) throw quotaExceeded();
}

export async function putAsset(
  ctx: BoardContext,
  auth: Auth,
  boardId: string,
  assetId: string,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  owned(ctx, auth, boardId);
  let name: string;
  try {
    name = decodeURIComponent(header(req, ASSET_NAME_HEADER) ?? '').slice(0, ASSET_NAME_MAX);
  } catch {
    throw invalid('The file name is not valid.');
  }
  const given = header(req, ASSET_MIME_HEADER) ?? '';
  const mime = MIME_PATTERN.test(given) ? given : 'application/octet-stream';

  // Refuse from the declared length, before the upload is read.
  const declared = declaredLength(req, ctx.maxAssetBytes);
  if (declared > ctx.maxAssetBytes) throw new HttpError(413, 'too_large', 'The file is too large.');
  if (header(req, 'content-length') !== undefined && declared > 0) checkAssetRoom(ctx, auth, boardId, assetId, declared);

  const release = await reserve(ctx, uploadRoom(ctx, declared), auth, declared, res);
  try {
    const bytes = await readBody(req, ctx.maxAssetBytes, ctx.bodyPace);
    const info = seal(auth.dek, Buffer.from(JSON.stringify({ name, mime }), 'utf8'), ['asset-meta', auth.userId, boardId, assetId]);
    const sealed = seal(auth.dek, bytes, ['asset', auth.userId, boardId, assetId]);
    ctx.db.transaction(() => {
      ctx.sessions.stillValid(auth);
      owned(ctx, auth, boardId);
      checkAssetRoom(ctx, auth, boardId, assetId, bytes.length + info.length);
      ctx.db.putAsset(boardId, assetId, bytes.length, info, sealed);
    });
    sendEmpty(res);
  } finally {
    release();
  }
}

export async function getAsset(ctx: BoardContext, auth: Auth, boardId: string, assetId: string, res: ServerResponse): Promise<void> {
  owned(ctx, auth, boardId);
  const size = ctx.db.assetSize(boardId, assetId);
  if (size === null) throw notFound();
  const release = await reserve(ctx, ctx.downloads, auth, size, res);
  try {
    owned(ctx, auth, boardId);
    const sealed = ctx.db.assetBytes(boardId, assetId);
    if (!sealed) throw notFound();
    holdUntilSent(res, release);
    sendBytes(res, unseal(auth.dek, sealed, ['asset', auth.userId, boardId, assetId]));
  } catch (err) {
    release();
    throw err;
  }
}
