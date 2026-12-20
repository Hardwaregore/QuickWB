/**
 * The board and asset routes. Who may do what comes from access.ts; a board
 * the caller cannot open is as unknown as a made-up id (404).
 *
 *   view    GET the board and its files (members, organization members, links)
 *   edit    save it, upload files (editors; an 'editor' link may upload)
 *   manage  rename and delete it (the owner; an organization's admins)
 *
 * Saving is optimistic: a save names the version it is based on and is refused
 * (409 'conflict') when the board has moved on. A successful save drops the
 * board's assets that are no longer referenced and reports referenced ones
 * that still have to be uploaded, and starts a new live epoch (the stored data
 * changed outside any room). A shared board, or one whose live room is open,
 * is edited live only (live.ts): a whole-board save of it is 409 'shared'. That
 * check, the version check and the write are one synchronous transaction after
 * the body has been read, so nothing can open a room in between. GET never
 * opens a room: it answers the open room's state, else the stored data with
 * the stored epoch and sequence number. Board data plus asset bytes count
 * towards the OWNER's quota, whoever uploads them.
 *
 * Every write seals inside its own transaction, with the board's key as it is
 * at that moment (access.ts: a legacy board can get its key at any time), and
 * marks files with the key they are sealed with (assets.key_gen).
 *
 * Bodies, up and down, are admitted through a byte budget (ratelimit.ts) so
 * that many at once wait instead of filling the memory. Small uploads have a
 * budget of their own: a board save must not queue behind other people's files.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  aiOff,
  assetKey,
  assetMetas,
  boardFromRequest,
  boardKey,
  checkNeed,
  keyGenOf,
  listBoards as accessibleBoards,
  openBoard,
  orgKey,
  orgPolicy,
  orgRole,
  quotaFor,
  readBoardJson,
  sealBoardKeyForOrg,
  sealBoardKeyForOwner,
  storedLive,
  toMeta,
  upgradeBoard,
  type BoardAccess,
  type Need,
} from './access.ts';
import type { Ctx, LinkPrincipal, RouteRequest, UserPrincipal } from './context.ts';
import { newKey, randomId, seal, unseal } from './crypto.ts';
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
} from './http.ts';
import {
  ASSET_MIME_HEADER,
  ASSET_NAME_HEADER,
  BOARD_NAME_MAX,
  ID_PATTERN,
  NAME_CONTROL,
  type BoardMeta,
  type BoardSaved,
  type BoardView,
  type LiveInfo,
} from './protocol.ts';
import { assetStored } from './live.ts';
import { requireUser, stillValid } from './sessions.ts';

const NAME_BYTES = 4 * 1024;
/** A download whose reader takes nothing for this long is dropped. */
const DOWNLOAD_IDLE_MS = 60_000;
/** Room in a save request around the board data: the version and the asset ids. */
const SAVE_EXTRA_BYTES = 1024 * 1024;
const ASSET_IDS_MAX = 5000;
const ASSET_NAME_MAX = 1000;
const MIME_PATTERN = /^[\x20-\x7e]{1,255}$/;
/** One person's camera, prefs and theme. */
const VIEW_BYTES = 64 * 1024;

const quotaExceeded = (): HttpError => new HttpError(413, 'quota', 'The storage of this board’s owner is full.');
const sharedBoard = (version: number): HttpError =>
  new HttpError(409, 'shared', 'This board is shared, so it is edited live. Open it again.', { version });

type Caller = UserPrincipal | LinkPrincipal;

/** Whose share of the byte budgets a request takes. */
const budgetKey = (who: Caller): string => (who.kind === 'user' ? who.userId : `link ${who.linkId}`);

/**
 * Room for `bytes` in the budget, waiting if need be; the caller releases it.
 * The wait ends when the client goes away, and the credential is checked again.
 */
async function reserve(ctx: Ctx, budget: ByteBudget, who: Caller, bytes: number, res: ServerResponse): Promise<() => void> {
  const gone = new AbortController();
  const onClose = (): void => gone.abort();
  res.once('close', onClose);
  if (res.destroyed) gone.abort();
  try {
    const release = await budget.acquire(budgetKey(who), bytes, gone.signal);
    try {
      stillValid(ctx, who);
    } catch (err) {
      release();
      throw err;
    }
    return release;
  } finally {
    res.off('close', onClose);
  }
}

const uploadRoom = (ctx: Ctx, bytes: number): ByteBudget => (bytes < ctx.smallBodyBytes ? ctx.smallUploads : ctx.uploads);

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

async function readName(req: IncomingMessage): Promise<{ name: string; body: Record<string, unknown> }> {
  const body = await readJson(req, NAME_BYTES);
  return { name: boardName(body['name']), body };
}

/** A board name as it is stored: trimmed, 1 to BOARD_NAME_MAX characters, on one line. 400 otherwise. */
export function boardName(value: unknown): string {
  const trimmed = typeof value === 'string' ? value.trim() : '';
  if (trimmed.length === 0 || trimmed.length > BOARD_NAME_MAX) {
    throw invalid(`A board name is 1 to ${BOARD_NAME_MAX} characters.`);
  }
  // Other people see it (sharing): no line breaks or text-reordering characters, as for every such name.
  if (NAME_CONTROL.test(trimmed)) throw invalid('The board name has characters that cannot be used.');
  return trimmed;
}

/**
 * The board again, inside a write's transaction after a wait: access may have
 * changed, and so may its key (seal with the result's key, never an earlier one).
 */
function recheck(ctx: Ctx, before: BoardAccess, need: Need): BoardAccess {
  const now = openBoard(ctx, before.principal, before.row.id);
  if (!now) throw notFound();
  checkNeed(now, need);
  return now;
}

/**
 * Opens the board for a request. When its owner opens a legacy board that
 * counts as shared, or one whose upgrade did not finish, the upgrade runs
 * first (access.ts upgradeBoard).
 */
async function open(ctx: Ctx, r: RouteRequest, boardId: string, need: Need, links = true): Promise<BoardAccess> {
  const access = boardFromRequest(ctx, r, boardId, need, links);
  if (access.via !== 'owner' || access.principal.kind !== 'user') return access;
  const unfinished = access.key.legacy ? access.shared : ctx.db.hasLegacyAssets(boardId);
  if (!unfinished) return access;
  await upgradeBoard(ctx, access.principal, boardId);
  // Again from the request: the upgrade yielded, and anything may have changed meanwhile.
  return boardFromRequest(ctx, r, boardId, need, links);
}

export function listBoards(ctx: Ctx, r: RouteRequest): void {
  const auth = requireUser(ctx, r);
  sendJson(r.res, 200, { boards: accessibleBoards(ctx, auth).map((access) => toMeta(ctx, access)) });
}

export async function createBoard(ctx: Ctx, r: RouteRequest): Promise<void> {
  const auth = requireUser(ctx, r);
  const { name, body } = await readName(r.req);
  const orgId = body['orgId'];
  if (orgId !== undefined && orgId !== null && (typeof orgId !== 'string' || !ID_PATTERN.test(orgId))) throw invalid();
  sendJson(r.res, 201, toMeta(ctx, newBoard(ctx, auth, name, typeof orgId === 'string' ? orgId : null), name));
}

/**
 * A new, empty board of `auth`, in the organization `orgId` when given (404
 * unless they are an active member of it, 403 when its policy keeps members
 * from adding boards). Also used by the MCP tool create_board.
 */
export function newBoard(ctx: Ctx, auth: UserPrincipal, name: string, orgId: string | null): BoardAccess {
  const id = randomId();
  return ctx.db.transaction((): BoardAccess => {
    ctx.sessions.stillValid(auth);
    if (ctx.db.boardCount(auth.userId) >= ctx.maxBoards) {
      throw new HttpError(413, 'quota', `You already have ${ctx.maxBoards} boards, the most this server keeps.`);
    }
    const bk = newKey();
    let org: { id: string; wrappedKey: Buffer } | null = null;
    if (typeof orgId === 'string') {
      const member = orgRole(ctx, auth.userId, orgId);
      const policy = orgPolicy(ctx, orgId);
      if (!member || member.status !== 'active' || !policy) throw notFound();
      if (member.role === 'member' && !policy.membersCreateBoards) {
        throw new HttpError(403, 'forbidden', 'Only the organization’s admins can add boards to it.');
      }
      const ok = orgKey(ctx, auth, orgId);
      if (!ok) throw notFound();
      org = { id: orgId, wrappedKey: sealBoardKeyForOrg(ok, bk, id, orgId) };
    }
    const now = ctx.now();
    const key = boardKey({ id, user_id: auth.userId }, bk, false);
    ctx.db.insertBoard(id, auth.userId, key.seal('name', Buffer.from(name, 'utf8')), now, sealBoardKeyForOwner(auth.dek, bk, id, auth.userId), org);
    const access = openBoard(ctx, auth, id);
    if (!access) throw new Error('The new board cannot be opened.');
    return access;
  });
}

function readView(ctx: Ctx, access: BoardAccess): BoardView | null {
  if (access.principal.kind !== 'user') return null;
  const { userId, dek } = access.principal;
  const sealed = ctx.db.view(access.row.id, userId);
  if (!sealed) return null;
  const value = JSON.parse(unseal(dek, sealed, ['board-view', access.row.id, userId]).toString('utf8')) as Record<string, unknown>;
  return { camera: value['camera'] ?? null, prefs: value['prefs'] ?? null, theme: value['theme'] ?? null };
}

export async function getBoard(ctx: Ctx, r: RouteRequest, boardId: string): Promise<void> {
  const first = await open(ctx, r, boardId, 'view');
  const release = await reserve(ctx, ctx.downloads, first.principal, first.row.data_size, r.res);
  try {
    // From here on synchronous: the room's state, or the stored data with its live point, read as one.
    const access = await open(ctx, r, boardId, 'view');
    let data: string;
    let live: LiveInfo | null = null;
    const room = ctx.live.state(boardId);
    if (room) {
      data = JSON.stringify(room.data);
      live = { epoch: room.epoch, seq: room.seq };
    } else {
      // The stored data is already JSON: splice it in rather than parse and re-encode megabytes.
      data = readBoardJson(ctx, access) ?? 'null';
      if (access.shared) live = storedLive(ctx, boardId);
    }
    // The row as it is now: the room's saves move the version on.
    const meta = toMeta(ctx, { ...access, row: ctx.db.board(boardId) ?? access.row });
    holdUntilSent(r.res, release);
    sendRawJson(
      r.res,
      200,
      `{"meta":${JSON.stringify(meta)},"data":${data},"assets":${JSON.stringify(assetMetas(ctx, access))},` +
        `"live":${JSON.stringify(live)},"view":${JSON.stringify(readView(ctx, access))},"aiOff":${JSON.stringify(aiOff(ctx, access))}}`,
    );
  } catch (err) {
    release();
    throw err;
  }
}

export async function saveBoard(ctx: Ctx, r: RouteRequest, boardId: string): Promise<void> {
  const { req, res } = r;
  const access = await open(ctx, r, boardId, 'edit', false); // before reading what may be many megabytes
  if (access.shared || ctx.live.isOpen(boardId)) throw sharedBoard(access.row.version);
  const limit = ctx.maxBoardBytes + SAVE_EXTRA_BYTES;
  const declared = declaredLength(req, limit);
  if (declared > limit) throw new HttpError(413, 'too_large', 'The request is too large.');
  const release = await reserve(ctx, uploadRoom(ctx, declared), access.principal, declared, res);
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

    const saved = ctx.db.transaction((): BoardSaved => {
      stillValid(ctx, access.principal);
      const current = recheck(ctx, access, 'edit');
      const row = current.row;
      // Shared now (or a room opened while the body came in): live only.
      if (current.shared || ctx.live.isOpen(boardId)) throw sharedBoard(row.version);
      if (row.version !== version) {
        throw new HttpError(409, 'conflict', 'The board was saved somewhere else.', { version: row.version });
      }
      const before = ctx.db.usage(row.user_id);
      const stored = new Set<string>();
      for (const asset of ctx.db.assets(boardId)) {
        if (wanted.has(asset.id)) stored.add(asset.id);
        else ctx.db.deleteAsset(boardId, asset.id);
      }
      const updatedAt = ctx.now();
      ctx.db.saveBoard(boardId, version + 1, updatedAt, current.key.seal('data', json), json.length);
      const after = ctx.db.usage(row.user_id);
      // A save that frees space is allowed even over the quota (it may have been lowered). What the
      // owner's open rooms accepted and have not saved yet counts too (this board has no room).
      if (after + ctx.live.unsavedBytes(row.user_id) > quotaFor(ctx, row.user_id) && after > before) throw quotaExceeded();
      return { version: version + 1, updatedAt, missingAssets: [...wanted].filter((id) => !stored.has(id)) };
    });
    sendJson(res, 200, saved);
  } finally {
    release();
  }
}

export async function renameBoard(ctx: Ctx, r: RouteRequest, boardId: string): Promise<void> {
  const access = await open(ctx, r, boardId, 'manage', false);
  const { name } = await readName(r.req);
  sendJson(r.res, 200, renameTo(ctx, access, name));
}

/** Renames the board `access` opened ('manage' is checked again); people on it live hear of it. */
export function renameTo(ctx: Ctx, access: BoardAccess, name: string): BoardMeta {
  const boardId = access.row.id;
  const renamed = ctx.db.transaction((): BoardMeta => {
    stillValid(ctx, access.principal);
    const current = recheck(ctx, access, 'manage');
    ctx.db.renameBoard(boardId, current.key.seal('name', Buffer.from(name, 'utf8')));
    return toMeta(ctx, current, name);
  });
  ctx.live.renamed(boardId, name);
  return renamed;
}

/** Its room (if open) is closed without saving and every stream on it ends ('gone'). */
export async function deleteBoard(ctx: Ctx, r: RouteRequest, boardId: string): Promise<void> {
  removeBoard(ctx, boardFromRequest(ctx, r, boardId, 'manage', false));
  sendEmpty(r.res);
}

/** Deletes the board `access` opened ('manage' is checked again), with its files; its room closes unsaved. */
export function removeBoard(ctx: Ctx, access: BoardAccess): void {
  const boardId = access.row.id;
  ctx.db.transaction(() => {
    recheck(ctx, access, 'manage');
    ctx.db.deleteBoard(boardId);
  });
  ctx.live.revalidate({ boardId });
}

/** Throws unless an asset costing `cost` bytes fits under this id (replacing what is there). */
function checkAssetRoom(ctx: Ctx, access: BoardAccess, assetId: string, cost: number): void {
  const boardId = access.row.id;
  const owner = access.ownerId;
  const old = ctx.db.assetCost(boardId, assetId);
  if (old === null && ctx.db.assetCount(boardId) >= ASSET_IDS_MAX) throw quotaExceeded();
  if (cost > (old ?? 0) && ctx.db.usage(owner) + ctx.live.unsavedBytes(owner) - (old ?? 0) + cost > quotaFor(ctx, owner)) throw quotaExceeded();
}

export async function putAsset(ctx: Ctx, r: RouteRequest, boardId: string, assetId: string): Promise<void> {
  const { req, res } = r;
  const access = await open(ctx, r, boardId, 'edit');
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
  if (header(req, 'content-length') !== undefined && declared > 0) checkAssetRoom(ctx, access, assetId, declared);

  const release = await reserve(ctx, uploadRoom(ctx, declared), access.principal, declared, res);
  try {
    const bytes = await readBody(req, ctx.maxAssetBytes, ctx.bodyPace);
    const plainInfo = Buffer.from(JSON.stringify({ name, mime }), 'utf8');
    ctx.db.transaction(() => {
      stillValid(ctx, access.principal);
      const current = recheck(ctx, access, 'edit');
      // Sealed here, with the key the board has now.
      const info = current.key.seal('asset-meta', plainInfo, assetId);
      checkAssetRoom(ctx, current, assetId, bytes.length + info.length);
      ctx.db.putAsset(boardId, assetId, bytes.length, info, current.key.seal('asset', bytes, assetId), ctx.now(), keyGenOf(current.key));
    });
    // People on the board live hear that the file a batch named is there now.
    assetStored(ctx, boardId, assetId);
    sendEmpty(res);
  } finally {
    release();
  }
}

export async function getAsset(ctx: Ctx, r: RouteRequest, boardId: string, assetId: string): Promise<void> {
  const first = await open(ctx, r, boardId, 'view');
  const size = ctx.db.assetSize(boardId, assetId);
  if (size === null) throw notFound();
  const release = await reserve(ctx, ctx.downloads, first.principal, size, r.res);
  try {
    const access = await open(ctx, r, boardId, 'view');
    const blob = ctx.db.assetBlob(boardId, assetId);
    // A file the board-key upgrade has not reached yet opens only for the owner: others try again.
    const key = blob ? assetKey(access, blob.key_gen) : null;
    if (!blob || !key) throw notFound();
    holdUntilSent(r.res, release);
    sendBytes(r.res, key.open('asset', blob.bytes, assetId));
  } catch (err) {
    release();
    throw err;
  }
}

/** PUT /api/boards/:id/view: the caller's own camera, prefs and theme, sealed with their own key. */
export async function putView(ctx: Ctx, r: RouteRequest, boardId: string): Promise<void> {
  const access = await open(ctx, r, boardId, 'view', false);
  const auth = access.principal as UserPrincipal;
  const body = await readJson(r.req, VIEW_BYTES);
  const view: BoardView = { camera: body['camera'] ?? null, prefs: body['prefs'] ?? null, theme: body['theme'] ?? null };
  ctx.db.transaction(() => {
    stillValid(ctx, auth);
    recheck(ctx, access, 'view');
    ctx.db.setView(boardId, auth.userId, seal(auth.dek, Buffer.from(JSON.stringify(view), 'utf8'), ['board-view', boardId, auth.userId]));
  });
  sendEmpty(r.res);
}
