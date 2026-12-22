/**
 * What the MCP tools share (the tools themselves: mcp-tools*.ts; the
 * transport: mcp.ts): the shape of a tool, the schema pieces the definitions
 * repeat, and the helpers every tool uses to open a board as the token's
 * user, read its room, change it, read and store its files, and talk to the
 * drawing process.
 *
 * Every tool acts as the token's user, with that user's own access
 * (access.ts requireBoard: 'view' to read, 'edit' to change, 'manage' to
 * rename, delete or share; a board they cannot open is "not found"). Reads use
 * the board's live room (ctx.live.open), so a tool never works from stale
 * data (with no room open they read the stored board, after waiting for room
 * in the download budget like GET /api/boards/:id: admitRead); changes go
 * through ctx.live.apply with from = LIVE_MCP_PEER_PREFIX + the token's id, so
 * open browser tabs see them at once and the room saves them like any other
 * edit. A board made before board keys is upgraded first (access.ts
 * upgradeBoard), since rooms never hold a DEK.
 *
 * `change` is `apply` plus a note in the undo log (mcp-undo.ts) of how to
 * take the batch back.
 *
 * Failures a caller can act on are ToolError (an isError result with the
 * message); anything else is a server error.
 */
import {
  assetKey,
  assetMetas,
  keyGenOf,
  quotaFor,
  requireBoard,
  toMeta,
  upgradeBoard,
  type BoardAccess,
  type Need,
} from './access.ts';
import type { Ctx, UserPrincipal } from './context.ts';
import { HttpError } from './http.ts';
import { assetStored } from './live.ts';
import {
  aabb,
  ALIGNS,
  COLOR_NAMES,
  DASHES,
  FAMILIES,
  HEADS,
  MAX_CORNER_RADIUS,
  newElementId,
  SpecError,
  widestFactor,
  type Box,
  type El,
  type Measured,
} from './mcp-elements.ts';
import { layoutRequest } from './mcp-prepare.ts';
import { inverseOps, undoLog } from './mcp-undo.ts';
import { ID_PATTERN, type AssetMeta } from './protocol.ts';
import { LIVE_MCP_PEER_PREFIX, type LiveOp } from './protocol-live.ts';
import { BusyError } from './ratelimit.ts';
import { RenderBusy, RenderFailed, renderService, RenderTimeout, RenderUnavailable } from './render/service.ts';
import { stillValid } from './sessions.ts';

/** A failure the caller can fix or should know about: becomes an isError tool result. */
export class ToolError extends Error {}

export interface ToolContext {
  readonly ctx: Ctx;
  readonly user: UserPrincipal;
  /** The access token's id, or the OAuth connection's (operations come from LIVE_MCP_PEER_PREFIX + this). */
  readonly tokenId: string;
  /** Aborted when the client goes away. */
  readonly signal: AbortSignal;
  /** Where this server is reached from outside, for example "https://board.example.com" ('' when the request did not say). */
  readonly origin: string;
  /** The caller's address, for rate limits that count per address. */
  readonly address: string;
}

export interface ToolImage {
  readonly data: Uint8Array;
  readonly mimeType: string;
}

export interface ToolOutput {
  /** The text content: for people and for clients without structured content (a summary line, then the data as JSON). */
  readonly text: string;
  /** structuredContent; matches the tool's outputSchema. */
  readonly data: Record<string, unknown>;
  /** Pictures, sent as image content after the text. */
  readonly images?: readonly ToolImage[];
}

export type Schema = Record<string, unknown>;

export interface ToolDefinition {
  readonly name: string;
  readonly title: string;
  readonly description: string;
  readonly inputSchema: Schema;
  readonly outputSchema: Schema;
  readonly annotations: { readonly readOnlyHint: boolean; readonly destructiveHint: boolean; readonly idempotentHint: boolean; readonly openWorldHint: boolean };
  readonly run: (tc: ToolContext, args: Record<string, unknown>) => Promise<ToolOutput>;
}

export const ADD_MAX = 1000;
export const DELETE_MAX = 2000;
export const GET_DEFAULT_LIMIT = 200;
export const GET_MAX_LIMIT = 1000;
/** CSS px per PDF point: a figure's natural size on the board (as solve/layout.ts). */
export const PX_PER_PT = 96 / 72;

// ---------------------------------------------------------------- schema pieces

export const boardId = { type: 'string', description: 'The board id, from list_boards or create_board.' };
export const pointSchema = { type: 'array', items: { type: 'number' }, minItems: 2, maxItems: 2, description: '[x, y] in board units.' };
export const styleProps: Schema = {
  stroke: {
    type: 'string',
    description: `Outline, line and text colour: a hex colour ("#1971c2") or a name: ${Object.keys(COLOR_NAMES).join(', ')}. "ink" (the default) is near-black on light boards and near-white on dark ones.`,
  },
  fill: { type: 'string', description: 'Fill colour of rect, ellipse, diamond and note, same forms as stroke. The light-* names are the soft fill tints of the app. Default "transparent" (notes: light-yellow).' },
  strokeWidth: { type: 'number', exclusiveMinimum: 0, description: 'Line width in board units. Default 2 (highlighter 10).' },
  dash: { type: 'string', enum: DASHES, description: 'Default "solid".' },
  opacity: { type: 'number', minimum: 0, maximum: 1, description: 'Default 1.' },
  fontSize: { type: 'number', exclusiveMinimum: 0, description: 'Text size in board units. Default 24.' },
  fontFamily: { type: 'string', enum: FAMILIES, description: 'Default "sans".' },
  textAlign: { type: 'string', enum: ALIGNS, description: 'For text and notes (shape labels are always centred). Default "left".' },
  arrowStart: { type: 'string', enum: HEADS, description: 'Head at the start of a line. Default "none".' },
  arrowEnd: { type: 'string', enum: HEADS, description: 'Head at the end of a line. Default "none" for line, "arrow" for arrow.' },
  cornerRadius: {
    type: 'number',
    minimum: 0,
    maximum: MAX_CORNER_RADIUS,
    description:
      'rect, diamond and note only: how round the corners are, as a share of the shorter side (0 sharp, 0.5 fully round ends; a diamond\'s rounding reaches that share along each edge). ' +
      'It scales with the shape. Absent: rects slightly rounded, notes a little, diamonds sharp.',
  },
};

export const boxOut = {
  x: { type: 'number' },
  y: { type: 'number' },
  width: { type: 'number' },
  height: { type: 'number' },
};
export const boxSchema = { type: 'object', properties: boxOut, required: ['x', 'y', 'width', 'height'] };
export const boundsOut = { type: ['object', 'null'], properties: boxOut, description: 'Bounding box of everything on the board, null when it is empty.' };
export const boardOut = {
  type: 'object',
  properties: {
    id: { type: 'string' },
    name: { type: 'string' },
    role: { type: 'string', enum: ['owner', 'editor', 'viewer'] },
    canEdit: { type: 'boolean', description: 'False for a viewer, or with a read-only token.' },
    owner: { type: 'string', description: 'Username of the owner.' },
    organization: { type: ['string', 'null'] },
    shared: { type: 'boolean' },
    updatedAt: { type: 'string', description: 'ISO 8601.' },
  },
  required: ['id', 'name', 'role', 'canEdit', 'owner', 'organization', 'shared', 'updatedAt'],
};
export const createdOut = {
  type: 'object',
  properties: {
    id: { type: 'string' },
    ref: { type: 'string' },
    type: { type: 'string' },
    ...boxOut,
    textFits: { type: 'boolean', description: 'Present (false) only when the label is too big for its shape: make the shape larger or the text smaller.' },
  },
  required: ['id', 'type', 'x', 'y', 'width', 'height'],
};
/** An area of the board, as a tool argument. */
export const areaIn = {
  type: 'object',
  properties: { x: { type: 'number' }, y: { type: 'number' }, width: { type: 'number', exclusiveMinimum: 0 }, height: { type: 'number', exclusiveMinimum: 0 } },
  required: ['x', 'y', 'width', 'height'],
  additionalProperties: false,
};
/** Which elements a tool is about: ids, a group, or both. */
export const selectionIn = {
  ids: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: DELETE_MAX, description: 'Element ids (from get_board or add_elements).' },
  group: { type: 'string', description: 'A group id (get_board shows it as an element\'s group): every element of that group.' },
};

export const readOnly = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;
export const additive = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false } as const;
export const changing = { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false } as const;

// ---------------------------------------------------------------- arguments

export function argsOnly(args: Record<string, unknown>, allowed: readonly string[]): void {
  const extra = Object.keys(args).filter((k) => !allowed.includes(k));
  if (extra.length > 0) throw new ToolError(`Unknown argument${extra.length === 1 ? '' : 's'}: ${extra.join(', ')}. This tool takes: ${allowed.join(', ')}.`);
}

export function boardIdOf(args: Record<string, unknown>): string {
  const id = args['board_id'];
  if (typeof id !== 'string' || id === '') throw new ToolError('board_id is required: the id of a board from list_boards.');
  if (!ID_PATTERN.test(id)) throw new ToolError(`There is no board "${id.slice(0, 80)}" that you can open. list_boards shows the boards you have.`);
  return id;
}

export function list<T>(value: unknown, what: string, max: number): T[] {
  if (!Array.isArray(value) || value.length === 0) throw new ToolError(`${what} must be a non-empty list.`);
  if (value.length > max) throw new ToolError(`${what} has ${value.length} entries; at most ${max} per call.`);
  return value as T[];
}

export function flag(value: unknown, what: string, otherwise: boolean): boolean {
  if (value === undefined) return otherwise;
  if (typeof value !== 'boolean') throw new ToolError(`${what} must be true or false.`);
  return value;
}

export function numberArg(value: unknown, what: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || Math.abs(value) > 1e12) throw new ToolError(`${what} must be a number.`);
  return value;
}

/** An area argument ({ x, y, width, height }) as a box. */
export function areaOf(value: unknown, what: string): Box {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new ToolError(`${what} must be { "x": .., "y": .., "width": .., "height": .. } in board units.`);
  const v = value as Record<string, unknown>;
  const extra = Object.keys(v).filter((k) => !['x', 'y', 'width', 'height'].includes(k));
  if (extra.length > 0) throw new ToolError(`${what} does not take ${extra.join(', ')}.`);
  const w = numberArg(v['width'], `${what}.width`);
  const h = numberArg(v['height'], `${what}.height`);
  if (!(w > 0) || !(h > 0)) throw new ToolError(`${what}.width and ${what}.height must be above 0.`);
  return { x: numberArg(v['x'], `${what}.x`), y: numberArg(v['y'], `${what}.y`), w, h };
}

export const boxesMeet = (a: Box, b: Box): boolean => a.x <= b.x + b.w && a.x + a.w >= b.x && a.y <= b.y + b.h && a.y + a.h >= b.y;

/** Runs code that reports bad arguments as SpecError (mcp-elements.ts), as tool errors. */
export function spec<T>(fn: () => T): T {
  try {
    return fn();
  } catch (err) {
    if (err instanceof SpecError) throw new ToolError(err.message);
    throw err;
  }
}

/**
 * The elements `args.ids` and / or `args.group` name, bottom to top. Ids that
 * are not on the board come back in `missing`; a group nobody is in is an
 * error, and so is naming nothing.
 */
export function selected(els: readonly El[], args: Record<string, unknown>, max = DELETE_MAX): { chosen: El[]; missing: string[] } {
  const want = new Set<string>();
  const missing: string[] = [];
  if (args['ids'] === undefined && args['group'] === undefined) throw new ToolError('Say which elements: ids (a list of element ids), group (a group id), or both.');
  if (args['ids'] !== undefined) {
    const ids = list<unknown>(args['ids'], 'ids', max);
    if (!ids.every((v): v is string => typeof v === 'string')) throw new ToolError('ids must be a list of element ids.');
    const onBoard = new Set(els.map((el) => el['id'] as string));
    for (const id of new Set(ids)) {
      if (onBoard.has(id)) want.add(id);
      else missing.push(id);
    }
  }
  if (args['group'] !== undefined) {
    const group = args['group'];
    if (typeof group !== 'string' || group === '') throw new ToolError('group must be a group id.');
    const members = els.filter((el) => el['group'] === group);
    if (members.length === 0) throw new ToolError(`There is no group "${group.slice(0, 64)}" on this board. get_board shows each element's group.`);
    for (const el of members) want.add(el['id'] as string);
  }
  const chosen = els.filter((el) => want.has(el['id'] as string));
  if (chosen.length > max) throw new ToolError(`That is ${chosen.length} elements; at most ${max} per call.`);
  return { chosen, missing };
}

export const output = (summary: string, data: Record<string, unknown>, images?: readonly ToolImage[]): ToolOutput => ({
  text: `${summary}\n${JSON.stringify(data)}`,
  data,
  ...(images ? { images } : {}),
});

export const plural = (n: number, word: string): string => `${n} ${word}${n === 1 ? '' : 's'}`;

// ---------------------------------------------------------------- boards

export function mayWrite(user: UserPrincipal): void {
  if (user.scope === 'read') {
    throw new ToolError(
      user.grantId !== undefined
        ? 'This connection was allowed to read only. To change boards, the person has to connect it to QuickWB again and choose "Read and write" when asked.'
        : 'This access token can only read. Make a token with write access in QuickWB (Account, Connections) to change boards.',
    );
  }
}

export function mayManage(user: UserPrincipal): void {
  if (user.scope !== 'full') {
    throw new ToolError(
      user.grantId !== undefined
        ? 'This connection cannot delete or share boards. Only one that was allowed "Full access" can: the person whose boards these are chooses that when connecting it to QuickWB.'
        : 'This access token cannot delete or share boards. Only a token made with full access in QuickWB (Account, Connections) can; ask the person whose boards these are.',
    );
  }
}

/** An HttpError from the server's own checks, as a tool error. */
export function asToolError(err: unknown, boardIdValue?: string): never {
  if (err instanceof HttpError) {
    if (err.status === 404 && err.code !== 'user_not_found') {
      throw new ToolError(boardIdValue ? `There is no board "${boardIdValue}" that you can open. list_boards shows the boards you have.` : 'Not found.');
    }
    if (err.code === 'read_only') throw new ToolError('You can only view this board: its owner gave you view access.');
    if (err.status === 401) throw new ToolError('The access token is no longer valid.');
    throw new ToolError(err.message);
  }
  throw err;
}

/** The board for `need`; for a change, a board made before board keys gets its key first. */
export async function openFor(tc: ToolContext, id: string, need: Need): Promise<BoardAccess> {
  let access: BoardAccess;
  try {
    access = requireBoard(tc.ctx, tc.user, id, need);
    if (need !== 'view' && access.key.legacy) {
      await upgradeBoard(tc.ctx, tc.user, id);
      access = requireBoard(tc.ctx, tc.user, id, need);
    }
  } catch (err) {
    asToolError(err, id);
  }
  return access;
}

/** The room's elements, bottom to top (each an object with an id and a type). */
export function roomElements(tc: ToolContext, access: BoardAccess): El[] {
  let data: unknown;
  try {
    data = tc.ctx.live.open(access).data;
  } catch (err) {
    asToolError(err, access.row.id);
  }
  const doc = typeof data === 'object' && data !== null ? (data as Record<string, unknown>)['document'] : null;
  const els = typeof doc === 'object' && doc !== null ? (doc as Record<string, unknown>)['elements'] : null;
  if (!Array.isArray(els)) return [];
  return els.filter((el): el is El => typeof el === 'object' && el !== null && typeof (el as El)['id'] === 'string' && typeof (el as El)['type'] === 'string');
}

/**
 * A reading tool on a board with no open room decrypts and parses the stored
 * board: it waits for room in the download budget first (ctx.downloads, as
 * GET /api/boards/:id), so many calls at once cannot hold unbounded
 * plaintext. Hold the returned release until the tool's answer is made;
 * the access is checked again after the wait. An open room needs no room.
 */
export async function admitRead(tc: ToolContext, id: string, access: BoardAccess): Promise<{ access: BoardAccess; release: () => void }> {
  if (tc.ctx.live.isOpen(id)) return { access, release: () => undefined };
  let release: () => void;
  try {
    release = await tc.ctx.downloads.acquire(tc.user.userId, access.row.data_size, tc.signal);
  } catch (err) {
    if (err instanceof BusyError) throw new ToolError('The server is busy. Try again in a moment.');
    throw err;
  }
  try {
    stillValid(tc.ctx, tc.user);
    return { access: await openFor(tc, id, 'view'), release };
  } catch (err) {
    release();
    if (err instanceof HttpError) asToolError(err, id);
    throw err;
  }
}

/** Applies operations to the board's room as this token (no undo note: `change` adds one). */
export function apply(tc: ToolContext, access: BoardAccess, ops: readonly LiveOp[]): number {
  try {
    return tc.ctx.live.apply(access, ops, LIVE_MCP_PEER_PREFIX + tc.tokenId);
  } catch (err) {
    asToolError(err, access.row.id);
  }
}

/**
 * Applies a tool's operations and notes how to take them back (undo). Call it
 * right after reading the room, with nothing awaited in between: the inverse
 * is worked out against the elements as they are now. Returns false when the
 * change was too large to keep for undo.
 */
export function change(tc: ToolContext, access: BoardAccess, ops: readonly LiveOp[], tool: string, summary: string): boolean {
  if (ops.length === 0) return true;
  const inverse = inverseOps(roomElements(tc, access), ops);
  apply(tc, access, ops);
  return undoLog(tc.ctx).push(access.row.id, tc.tokenId, { at: tc.ctx.now(), tool, summary, ops: inverse });
}

export function boardInfo(tc: ToolContext, access: BoardAccess): Record<string, unknown> {
  const meta = toMeta(tc.ctx, access);
  return {
    id: meta.id,
    name: meta.name,
    role: meta.access.role,
    canEdit: meta.access.role !== 'viewer' && tc.user.scope !== 'read',
    owner: meta.owner.username,
    organization: meta.org ? meta.org.name || meta.org.id : null,
    shared: meta.shared,
    updatedAt: new Date(meta.updatedAt).toISOString(),
  };
}

// ---------------------------------------------------------------- files

/** The board's files this caller can open, by id. */
export function assetIndex(tc: ToolContext, access: BoardAccess): Map<string, AssetMeta> {
  return new Map(assetMetas(tc.ctx, access).map((meta) => [meta.id, meta]));
}

/** The bytes of one file of the board, or null when it is not stored (or not readable with this access yet). */
export function assetBytes(tc: ToolContext, access: BoardAccess, assetId: string): Buffer | null {
  const blob = tc.ctx.db.assetBlob(access.row.id, assetId);
  const key = blob ? assetKey(access, blob.key_gen) : null;
  return blob && key ? key.open('asset', blob.bytes, assetId) : null;
}

/** Waits for room to hold `bytes` of files in memory (the download budget); release when done. */
export async function admitBytes(tc: ToolContext, bytes: number): Promise<() => void> {
  try {
    return await tc.ctx.downloads.acquire(tc.user.userId, bytes, tc.signal);
  } catch (err) {
    if (err instanceof BusyError) throw new ToolError('The server is busy. Try again in a moment.');
    throw err;
  }
}

/**
 * Stores a file on the board under a new id (sealed with the board's key,
 * counted against its owner's storage) and returns the id. Everything is
 * checked again inside the transaction: the caller may have waited.
 */
export function storeAsset(tc: ToolContext, id: string, bytes: Buffer, name: string, mime: string): string {
  const { ctx, user } = tc;
  if (bytes.length > ctx.maxAssetBytes) throw new ToolError('The file is too large for this server.');
  const assetId = newElementId();
  const plainInfo = Buffer.from(JSON.stringify({ name, mime }), 'utf8');
  try {
    ctx.db.transaction(() => {
      stillValid(ctx, user);
      const current = requireBoard(ctx, user, id, 'edit');
      if (current.key.legacy) throw new HttpError(409, 'conflict', 'The board changed meanwhile. Try again.');
      const info = current.key.seal('asset-meta', plainInfo, assetId);
      const owner = current.ownerId;
      // Stored usage misses what the owner's open rooms (this board's too) accepted and have not saved yet.
      if (ctx.db.usage(owner) + ctx.live.unsavedBytes(owner) + bytes.length + info.length > quotaFor(ctx, owner)) {
        throw new HttpError(413, 'quota', 'The storage of this board’s owner is full.');
      }
      ctx.db.putAsset(id, assetId, bytes.length, info, current.key.seal('asset', bytes, assetId), ctx.now(), keyGenOf(current.key));
    });
  } catch (err) {
    asToolError(err, id);
  }
  assetStored(ctx, id, assetId);
  return assetId;
}

// ---------------------------------------------------------------- the drawing process

/** A failure of the drawing process, as a tool error. */
export function drawError(err: unknown): never {
  if (err instanceof RenderBusy) throw new ToolError('The server is busy drawing. Try again in a moment.');
  if (err instanceof RenderTimeout) throw new ToolError('Drawing took too long and was stopped. Try a smaller area or a smaller picture.');
  if (err instanceof RenderUnavailable) throw new ToolError('This server cannot draw boards right now (its drawing service is not available).');
  if (err instanceof RenderFailed) throw new ToolError(err.message);
  throw err;
}

/**
 * What the drawing process says about elements: the real size of text and
 * notes, whether labels fit, the equations of graphs. Elements it has nothing
 * to say about are absent; when it cannot be asked, the map is empty.
 */
export async function inspect(tc: ToolContext, els: readonly El[]): Promise<Map<string, Measured>> {
  const wanted = els.filter((el) => el['type'] === 'graph' || layoutRequest(el) !== null);
  if (wanted.length === 0) return new Map();
  try {
    const reply = await renderService.inspect({ elements: wanted }, tc.signal);
    return new Map(Object.entries(reply.byId));
  } catch {
    return new Map();
  }
}

/** How far strokes and arrowheads reach past an element's box (mcp-svg.ts reach). */
export function reachOf(el: El): number {
  const style = el['style'];
  const sw = typeof style === 'object' && style !== null ? (style as Record<string, unknown>)['strokeWidth'] : 0;
  const lw = typeof sw === 'number' && Number.isFinite(sw) && sw > 0 ? sw : 0;
  return el['type'] === 'line' ? lw * 5 : lw * Math.max(1, widestFactor(el) / 2);
}

/** The element's box as drawn: rotated, and grown by its strokes. */
export function drawnBox(el: El): Box {
  const b = aabb(el);
  const r = reachOf(el);
  return { x: b.x - r, y: b.y - r, w: b.w + 2 * r, h: b.h + 2 * r };
}
