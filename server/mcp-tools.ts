/**
 * The MCP tools (names: protocol-mcp.ts MCP_TOOLS): their definitions (JSON
 * Schemas a coding agent reads cold) and what they do. The transport is
 * mcp.ts.
 *
 * Every tool acts as the token's user, with that user's own access
 * (access.ts requireBoard: 'view' to read, 'edit' to change; a board they
 * cannot open is "not found"). Reads use the board's live room
 * (ctx.live.open), so a tool never works from stale data (with no room open
 * they read the stored board, after waiting for room in the download budget
 * like GET /api/boards/:id: admitRead); changes go through
 * ctx.live.apply with from = LIVE_MCP_PEER_PREFIX + the token's id, so open
 * browser tabs see them at once and the room saves them like any other edit:
 * add_elements is one 'put' per element, update_elements one 'set' per
 * element with only the fields named (plus the geometry the live rules
 * require alongside), delete_elements one 'del' per element. A 'read' token
 * gets a tool error from every tool outside MCP_READ_TOOLS (render_latex
 * included: it stores a figure and places it). A board made before
 * board keys is upgraded first (access.ts upgradeBoard), since rooms never
 * hold a DEK.
 *
 * Failures a caller can act on are ToolError (an isError result with the
 * message); anything else is a server error.
 */
import {
  keyGenOf,
  listBoards,
  quotaFor,
  requireBoard,
  boardKey,
  openBoard,
  sealBoardKeyForOwner,
  toMeta,
  upgradeBoard,
  type BoardAccess,
  type Need,
} from './access.ts';
import type { Ctx, UserPrincipal } from './context.ts';
import { newKey, randomId } from './crypto.ts';
import { HttpError } from './http.ts';
import { renderLatex } from './latex.ts';
import { assetStored } from './live.ts';
import {
  ALIGNS,
  buildElements,
  COLOR_NAMES,
  coordinate,
  DASHES,
  defaultStyle,
  describe,
  FAMILIES,
  HEADS,
  imageElement,
  KINDS,
  MAX_CORNER_RADIUS,
  MAX_PATH_POINTS,
  newElementId,
  planUpdate,
  aabb,
  roundBox,
  SpecError,
  unionBoxes,
  type El,
  type Planned,
} from './mcp-elements.ts';
import { pdfPageSize } from './mcp-pdf.ts';
import { boardSvg } from './mcp-svg.ts';
import { BOARD_NAME_MAX, ID_PATTERN, NAME_CONTROL } from './protocol.ts';
import { LATEX_MAX_SOURCE_BYTES } from './protocol-ai.ts';
import { LIVE_MCP_PEER_PREFIX, type LiveOp } from './protocol-live.ts';
import { MCP_READ_TOOLS } from './protocol-mcp.ts';
import { BusyError } from './ratelimit.ts';
import { stillValid } from './sessions.ts';

/** A failure the caller can fix or should know about: becomes an isError tool result. */
export class ToolError extends Error {}

export interface ToolContext {
  readonly ctx: Ctx;
  readonly user: UserPrincipal;
  /** The access token's id (operations come from LIVE_MCP_PEER_PREFIX + this). */
  readonly tokenId: string;
  /** Aborted when the client goes away. */
  readonly signal: AbortSignal;
}

export interface ToolOutput {
  /** The text content: for people and for clients without structured content (a summary line, then the data as JSON). */
  readonly text: string;
  /** structuredContent; matches the tool's outputSchema. */
  readonly data: Record<string, unknown>;
}

type Schema = Record<string, unknown>;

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
/** The largest SVG export_svg answers with. */
export const SVG_MAX_BYTES = 4 * 1024 * 1024;
/** CSS px per PDF point: a figure's natural size on the board (as solve/layout.ts). */
const PX_PER_PT = 96 / 72;

// ---------------------------------------------------------------- schema pieces

const boardId = { type: 'string', description: 'The board id, from list_boards or create_board.' };
const pointSchema = { type: 'array', items: { type: 'number' }, minItems: 2, maxItems: 2, description: '[x, y] in board units.' };
const styleProps: Schema = {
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

const boxOut = {
  x: { type: 'number' },
  y: { type: 'number' },
  width: { type: 'number' },
  height: { type: 'number' },
};
const boundsOut = { type: ['object', 'null'], properties: boxOut, description: 'Bounding box of everything on the board, null when it is empty.' };
const boardOut = {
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
const createdOut = {
  type: 'object',
  properties: { id: { type: 'string' }, ref: { type: 'string' }, type: { type: 'string' }, ...boxOut },
  required: ['id', 'type', 'x', 'y', 'width', 'height'],
};

const readOnly = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;

// ---------------------------------------------------------------- helpers

function argsOnly(args: Record<string, unknown>, allowed: readonly string[]): void {
  const extra = Object.keys(args).filter((k) => !allowed.includes(k));
  if (extra.length > 0) throw new ToolError(`Unknown argument${extra.length === 1 ? '' : 's'}: ${extra.join(', ')}. This tool takes: ${allowed.join(', ')}.`);
}

function mayWrite(user: UserPrincipal): void {
  if (user.scope !== 'write') {
    throw new ToolError('This access token can only read. Make a token with write access in QuickWB (Account, Connections) to change boards.');
  }
}

/** An HttpError from the server's own checks, as a tool error. */
function asToolError(err: unknown, boardIdValue?: string): never {
  if (err instanceof HttpError) {
    if (err.status === 404) {
      throw new ToolError(boardIdValue ? `There is no board "${boardIdValue}" that you can open. list_boards shows the boards you have.` : 'Not found.');
    }
    if (err.code === 'read_only') throw new ToolError('You can only view this board: its owner gave you view access.');
    if (err.status === 401) throw new ToolError('The access token is no longer valid.');
    throw new ToolError(err.message);
  }
  throw err;
}

function boardIdOf(args: Record<string, unknown>): string {
  const id = args['board_id'];
  if (typeof id !== 'string' || id === '') throw new ToolError('board_id is required: the id of a board from list_boards.');
  if (!ID_PATTERN.test(id)) throw new ToolError(`There is no board "${id.slice(0, 80)}" that you can open. list_boards shows the boards you have.`);
  return id;
}

/** The board for `need`; for a change, a board made before board keys gets its key first. */
async function openFor(tc: ToolContext, id: string, need: Need): Promise<BoardAccess> {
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
function roomElements(tc: ToolContext, access: BoardAccess): El[] {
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
async function admitRead(tc: ToolContext, id: string, access: BoardAccess): Promise<{ access: BoardAccess; release: () => void }> {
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

function apply(tc: ToolContext, access: BoardAccess, ops: readonly LiveOp[]): number {
  try {
    return tc.ctx.live.apply(access, ops, LIVE_MCP_PEER_PREFIX + tc.tokenId);
  } catch (err) {
    asToolError(err, access.row.id);
  }
}

function boardInfo(tc: ToolContext, access: BoardAccess): Record<string, unknown> {
  const meta = toMeta(tc.ctx, access);
  return {
    id: meta.id,
    name: meta.name,
    role: meta.access.role,
    canEdit: meta.access.role !== 'viewer' && tc.user.scope === 'write',
    owner: meta.owner.username,
    organization: meta.org ? meta.org.name || meta.org.id : null,
    shared: meta.shared,
    updatedAt: new Date(meta.updatedAt).toISOString(),
  };
}

function list<T>(value: unknown, what: string, max: number): T[] {
  if (!Array.isArray(value) || value.length === 0) throw new ToolError(`${what} must be a non-empty list.`);
  if (value.length > max) throw new ToolError(`${what} has ${value.length} entries; at most ${max} per call.`);
  return value as T[];
}

const output = (summary: string, data: Record<string, unknown>): ToolOutput => ({ text: `${summary}\n${JSON.stringify(data)}`, data });

// ---------------------------------------------------------------- the tools

const listBoardsTool: ToolDefinition = {
  name: 'list_boards',
  title: 'List boards',
  description:
    'Lists every QuickWB board you can open: your own, boards shared with you and your organizations\' boards, most recently changed first. ' +
    'Use the id of a board with the other tools.',
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  outputSchema: { type: 'object', properties: { boards: { type: 'array', items: boardOut } }, required: ['boards'] },
  annotations: readOnly,
  async run(tc, args) {
    argsOnly(args, []);
    const boards = listBoards(tc.ctx, tc.user).map((access) => boardInfo(tc, access));
    const summary = boards.length === 0 ? 'No boards yet. create_board makes one.' : `${boards.length} board${boards.length === 1 ? '' : 's'}.`;
    return output(summary, { boards });
  },
};

const createBoardTool: ToolDefinition = {
  name: 'create_board',
  title: 'Create a board',
  description: 'Makes a new, empty personal board and returns its id. Needs a token with write access.',
  inputSchema: {
    type: 'object',
    properties: { name: { type: 'string', minLength: 1, maxLength: BOARD_NAME_MAX, description: 'The board\'s name as people will see it.' } },
    required: ['name'],
    additionalProperties: false,
  },
  outputSchema: boardOut,
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  async run(tc, args) {
    argsOnly(args, ['name']);
    const raw = args['name'];
    const name = typeof raw === 'string' ? raw.trim() : '';
    if (name.length === 0 || name.length > BOARD_NAME_MAX) throw new ToolError(`name must be 1 to ${BOARD_NAME_MAX} characters.`);
    if (NAME_CONTROL.test(name)) throw new ToolError('name has characters that cannot be used (line breaks, control or text-direction characters).');
    const { ctx, user } = tc;
    const id = randomId();
    const access = ctx.db.transaction((): BoardAccess => {
      stillValid(ctx, user);
      if (ctx.db.boardCount(user.userId) >= ctx.maxBoards) throw new ToolError(`You already have ${ctx.maxBoards} boards, the most this server keeps.`);
      const bk = newKey();
      const key = boardKey({ id, user_id: user.userId }, bk, false);
      ctx.db.insertBoard(id, user.userId, key.seal('name', Buffer.from(name, 'utf8')), ctx.now(), sealBoardKeyForOwner(user.dek, bk, id, user.userId));
      const opened = openBoard(ctx, user, id);
      if (!opened) throw new Error('The new board cannot be opened.');
      return opened;
    });
    const info = boardInfo(tc, access);
    return output(`Created board "${name}" (${id}).`, info);
  },
};

const getBoardTool: ToolDefinition = {
  name: 'get_board',
  title: 'Read a board',
  description:
    'Reads a board as it is right now: its name, how many elements it has, the bounding box of everything on it, and its elements bottom to top ' +
    '(later ones are drawn over earlier ones) as a compact list: id, type, box (x, y, width, height in board units, y grows downwards), text, ' +
    'colours and the style fields that matter for the type; lines also give start / end (and through, for curves) and arrowheads; paths give ' +
    'their point count (set include_points for the points). Large boards come in pages: pass offset (and limit) to read on; nextOffset is null on the last page.',
  inputSchema: {
    type: 'object',
    properties: {
      board_id: boardId,
      offset: { type: 'integer', minimum: 0, description: 'Index of the first element to list. Default 0.' },
      limit: { type: 'integer', minimum: 1, maximum: GET_MAX_LIMIT, description: `How many elements to list. Default ${GET_DEFAULT_LIMIT}.` },
      include_points: { type: 'boolean', description: 'Also list the points of freehand paths (can be long). Default false.' },
    },
    required: ['board_id'],
    additionalProperties: false,
  },
  outputSchema: {
    type: 'object',
    properties: {
      board: boardOut,
      elementCount: { type: 'integer' },
      bytes: { type: 'integer', description: 'Stored size of the board data.' },
      bounds: boundsOut,
      counts: { type: 'object', additionalProperties: { type: 'integer' }, description: 'Elements by type.' },
      offset: { type: 'integer' },
      nextOffset: { type: ['integer', 'null'] },
      elements: { type: 'array', items: { type: 'object', properties: { id: { type: 'string' }, type: { type: 'string' }, ...boxOut }, required: ['id', 'type', 'x', 'y', 'width', 'height'] } },
    },
    required: ['board', 'elementCount', 'bytes', 'bounds', 'counts', 'offset', 'nextOffset', 'elements'],
  },
  annotations: readOnly,
  async run(tc, args) {
    argsOnly(args, ['board_id', 'offset', 'limit', 'include_points']);
    const id = boardIdOf(args);
    const offset = args['offset'] ?? 0;
    const limit = args['limit'] ?? GET_DEFAULT_LIMIT;
    if (!Number.isSafeInteger(offset) || (offset as number) < 0) throw new ToolError('offset must be a whole number of at least 0.');
    if (!Number.isSafeInteger(limit) || (limit as number) < 1 || (limit as number) > GET_MAX_LIMIT) throw new ToolError(`limit must be a whole number from 1 to ${GET_MAX_LIMIT}.`);
    const withPoints = args['include_points'] ?? false;
    if (typeof withPoints !== 'boolean') throw new ToolError('include_points must be true or false.');
    const admitted = await admitRead(tc, id, await openFor(tc, id, 'view'));
    try {
      const access = admitted.access;
      const els = roomElements(tc, access);
      const counts: Record<string, number> = {};
      for (const el of els) counts[el['type'] as string] = (counts[el['type'] as string] ?? 0) + 1;
      const bounds = unionBoxes(els.map(aabb));
      const from = offset as number;
      const page = els.slice(from, from + (limit as number));
      const next = from + page.length < els.length ? from + page.length : null;
      const board = boardInfo(tc, { ...access, row: tc.ctx.db.board(id) ?? access.row });
      const data = {
        board,
        elementCount: els.length,
        bytes: (tc.ctx.db.board(id) ?? access.row).data_size,
        bounds: bounds ? roundBox(bounds) : null,
        counts,
        offset: from,
        nextOffset: next,
        elements: page.map((el) => describe(el, withPoints)),
      };
      const shown = page.length === els.length ? `all ${els.length}` : `${page.length} of ${els.length} from ${from}`;
      return output(`Board "${board['name'] as string}": ${els.length} element${els.length === 1 ? '' : 's'}, listing ${shown}.`, data);
    } finally {
      admitted.release();
    }
  },
};

const elementSpec: Schema = {
  type: 'object',
  properties: {
    type: {
      type: 'string',
      enum: KINDS,
      description:
        'rect / ellipse / diamond: a shape (x, y, width, height; optional text label, centred). note: a sticky note (x, y; width and height default 200; ' +
        'it grows to fit its text). text: free text whose top-left is x, y (its size follows from the text and fontSize; \\n breaks lines). ' +
        'line / arrow: two points, or three for a curve through the middle one, or connect two elements. path: a freehand stroke through points. ' +
        'highlighter: a translucent wide path.',
    },
    id: { type: 'string', description: 'Your own name for this element, so that a later element in the same call can connect to it. The element gets a real id, returned as id (with this as ref).' },
    x: { type: 'number', description: 'Left edge (shapes, notes) or left of the first line (text).' },
    y: { type: 'number', description: 'Top edge.' },
    width: { type: 'number', minimum: 0 },
    height: { type: 'number', minimum: 0 },
    text: { type: 'string', description: 'Label of a shape or note, or the text of a text element. $...$ is typeset as a formula by the app.' },
    points: { type: 'array', items: pointSchema, minItems: 1, maxItems: MAX_PATH_POINTS, description: 'line / arrow: [start, end] or [start, through, end]; path / highlighter: the points in order. Each is [x, y].' },
    bend: { type: 'number', description: 'line / arrow: curve it so its middle passes this far from the straight line; positive bends to the right of the direction of travel (as seen on screen).' },
    through: { ...pointSchema, description: 'line / arrow: a point the curve passes through, instead of bend.' },
    connect: {
      type: 'object',
      properties: {
        from: { type: 'string', description: 'An element: the id you gave it earlier in this call, or the id of an element already on the board.' },
        to: { type: 'string' },
      },
      required: ['from', 'to'],
      additionalProperties: false,
      description: 'line / arrow: run from the edge of one element to the edge of another (instead of points).',
    },
    group: { type: 'string', description: 'Elements given the same group name in this call become one group (they select and move together). The id of a group already on the board joins it.' },
    highlighter: { type: 'boolean', description: 'path: draw it as a highlighter.' },
    ...styleProps,
  },
  required: ['type'],
  additionalProperties: false,
};

const addElementsTool: ToolDefinition = {
  name: 'add_elements',
  title: 'Add elements',
  description:
    'Adds shapes, notes, text, lines / arrows and freehand paths to a board, on top of what is there, in the order given. People who have the board open see them appear. ' +
    'Coordinates are board units (y grows downwards; at 100% zoom one unit is one screen pixel); get_board\'s bounds tell you where the existing content is. ' +
    `Returns each new element's id and box. At most ${ADD_MAX} elements per call.`,
  inputSchema: {
    type: 'object',
    properties: { board_id: boardId, elements: { type: 'array', items: elementSpec, minItems: 1, maxItems: ADD_MAX } },
    required: ['board_id', 'elements'],
    additionalProperties: false,
  },
  outputSchema: { type: 'object', properties: { created: { type: 'array', items: createdOut } }, required: ['created'] },
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  async run(tc, args) {
    argsOnly(args, ['board_id', 'elements']);
    const id = boardIdOf(args);
    const specs = list<unknown>(args['elements'], 'elements', ADD_MAX);
    const access = await openFor(tc, id, 'edit');
    // From here on synchronous: built against the room's state, applied right after.
    const board = new Map(roomElements(tc, access).map((el) => [el['id'] as string, el]));
    let built: ReturnType<typeof buildElements>;
    try {
      built = buildElements(specs, board);
    } catch (err) {
      if (err instanceof SpecError) throw new ToolError(err.message);
      throw err;
    }
    apply(tc, access, built.elements.map((el): LiveOp => ({ t: 'put', el })));
    return output(`Added ${built.created.length} element${built.created.length === 1 ? '' : 's'}.`, { created: built.created });
  },
};

const updateSpec: Schema = {
  type: 'object',
  properties: {
    id: { type: 'string', description: 'The element\'s id (from get_board or add_elements).' },
    x: { type: 'number', description: 'Move the left edge here.' },
    y: { type: 'number', description: 'Move the top edge here.' },
    width: { type: 'number', minimum: 0, description: 'Resize (not for text: change fontSize). A line or path is scaled.' },
    height: { type: 'number', minimum: 0 },
    text: { type: 'string', description: 'New label (shapes, notes) or text (text elements).' },
    points: { type: 'array', items: pointSchema, minItems: 1, maxItems: MAX_PATH_POINTS, description: 'New points of a line (2 or 3) or path, in board units.' },
    group: { type: ['string', 'null'], description: 'Put the element into this group (a group id, or a new name), or null to take it out of its group.' },
    locked: { type: 'boolean', description: 'Locked elements cannot be selected or moved by people until they unlock them.' },
    ...styleProps,
  },
  required: ['id'],
  additionalProperties: false,
};

const updateElementsTool: ToolDefinition = {
  name: 'update_elements',
  title: 'Change elements',
  description:
    'Changes existing elements: only the fields you name change (move with x / y, resize with width / height, new text, new points, colours and other style fields, group). ' +
    'Text and notes re-fit their size to new text. All changes of one call are applied together, or none when any is invalid.',
  inputSchema: {
    type: 'object',
    properties: { board_id: boardId, elements: { type: 'array', items: updateSpec, minItems: 1, maxItems: ADD_MAX } },
    required: ['board_id', 'elements'],
    additionalProperties: false,
  },
  outputSchema: { type: 'object', properties: { updated: { type: 'array', items: createdOut } }, required: ['updated'] },
  annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  async run(tc, args) {
    argsOnly(args, ['board_id', 'elements']);
    const id = boardIdOf(args);
    const changes = list<unknown>(args['elements'], 'elements', ADD_MAX);
    const access = await openFor(tc, id, 'edit');
    const board = new Map(roomElements(tc, access).map((el) => [el['id'] as string, el]));
    const plans: Planned[] = [];
    const seen = new Set<string>();
    changes.forEach((raw, i) => {
      const what = `elements[${i}]`;
      if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new ToolError(`${what} must be an object.`);
      const change = raw as Record<string, unknown>;
      const elId = change['id'];
      if (typeof elId !== 'string') throw new ToolError(`${what}.id is required.`);
      if (seen.has(elId)) throw new ToolError(`${what}: element "${elId.slice(0, 64)}" is named twice; put all its changes in one entry.`);
      seen.add(elId);
      const el = board.get(elId);
      if (!el) throw new ToolError(`${what}: there is no element "${elId.slice(0, 64)}" on this board.`);
      try {
        plans.push(planUpdate(el, change, what));
      } catch (err) {
        if (err instanceof SpecError) throw new ToolError(err.message);
        throw err;
      }
    });
    apply(
      tc,
      access,
      plans.map((p): LiveOp => (p.unset.length > 0 ? { t: 'set', id: p.id, props: p.props, unset: p.unset } : { t: 'set', id: p.id, props: p.props })),
    );
    const updated = plans.map((p) => ({ id: p.id, type: String(p.after['type']), ...roundBox(aabbOfAfter(p.after)) }));
    return output(`Changed ${updated.length} element${updated.length === 1 ? '' : 's'}.`, { updated });
  },
};

const aabbOfAfter = (el: El) => ({ x: num0(el['x']), y: num0(el['y']), w: num0(el['w']), h: num0(el['h']) });
const num0 = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);

const deleteElementsTool: ToolDefinition = {
  name: 'delete_elements',
  title: 'Delete elements',
  description: `Removes elements from a board by id. Ids that are not on the board are reported in missing. At most ${DELETE_MAX} per call.`,
  inputSchema: {
    type: 'object',
    properties: { board_id: boardId, ids: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: DELETE_MAX } },
    required: ['board_id', 'ids'],
    additionalProperties: false,
  },
  outputSchema: {
    type: 'object',
    properties: { deleted: { type: 'array', items: { type: 'string' } }, missing: { type: 'array', items: { type: 'string' } } },
    required: ['deleted', 'missing'],
  },
  annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  async run(tc, args) {
    argsOnly(args, ['board_id', 'ids']);
    const id = boardIdOf(args);
    const ids = list<unknown>(args['ids'], 'ids', DELETE_MAX);
    if (!ids.every((v): v is string => typeof v === 'string')) throw new ToolError('ids must be a list of element ids.');
    const access = await openFor(tc, id, 'edit');
    const board = new Set(roomElements(tc, access).map((el) => el['id'] as string));
    const unique = [...new Set(ids)];
    const deleted = unique.filter((v) => board.has(v));
    const missing = unique.filter((v) => !board.has(v));
    if (deleted.length > 0) apply(tc, access, deleted.map((v): LiveOp => ({ t: 'del', id: v })));
    const summary = `Deleted ${deleted.length} element${deleted.length === 1 ? '' : 's'}${missing.length > 0 ? `; ${missing.length} not found` : ''}.`;
    return output(summary, { deleted, missing });
  },
};

const renderLatexTool: ToolDefinition = {
  name: 'render_latex',
  title: 'Draw a LaTeX figure',
  description:
    'Compiles a TikZ / pgfplots figure with the server\'s pdflatex and places it on the board as an image, its top-left at x, y. ' +
    'source is the BODY of a document only (for example \\begin{tikzpicture} ... \\end{tikzpicture}); the preamble is fixed and already loads amsmath, amssymb, tikz and pgfplots ' +
    '(compat 1.18); \\usetikzlibrary{...} and \\usepgfplotslibrary{...} lines may load common libraries. Plain ASCII only; file, shell and catcode commands are refused. ' +
    'Without width the figure keeps its natural size (1 pt = 4/3 board units); the height always follows the figure\'s aspect ratio. ' +
    'A compile error comes back as a tool error with TeX\'s message.',
  inputSchema: {
    type: 'object',
    properties: {
      board_id: boardId,
      source: { type: 'string', minLength: 1, maxLength: LATEX_MAX_SOURCE_BYTES, description: 'The figure: a document body.' },
      x: { type: 'number', description: 'Left edge on the board.' },
      y: { type: 'number', description: 'Top edge on the board.' },
      width: { type: 'number', exclusiveMinimum: 0, description: 'Width on the board in board units (optional).' },
    },
    required: ['board_id', 'source', 'x', 'y'],
    additionalProperties: false,
  },
  outputSchema: {
    type: 'object',
    properties: { ...createdOut.properties, assetId: { type: 'string' }, pageWidthPt: { type: 'number' }, pageHeightPt: { type: 'number' } },
    required: ['id', 'type', 'x', 'y', 'width', 'height', 'assetId', 'pageWidthPt', 'pageHeightPt'],
  },
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  async run(tc, args) {
    argsOnly(args, ['board_id', 'source', 'x', 'y', 'width']);
    const id = boardIdOf(args);
    const source = args['source'];
    if (typeof source !== 'string' || source.trim() === '') throw new ToolError('source is required: the body of a LaTeX document.');
    let x: number;
    let y: number;
    let width: number | null = null;
    try {
      x = coordinate(args['x'], 'x');
      y = coordinate(args['y'], 'y');
      if (args['width'] !== undefined) {
        width = coordinate(args['width'], 'width');
        if (!(width > 0)) throw new SpecError('width must be a number above 0.');
      }
    } catch (err) {
      if (err instanceof SpecError) throw new ToolError(err.message);
      throw err;
    }
    const { ctx, user } = tc;
    await openFor(tc, id, 'edit');
    if (!ctx.features.latex) throw new ToolError('This server cannot compile LaTeX figures (pdflatex is not available).');
    let pdf: Buffer;
    try {
      // The route \input's the body from a file whose last line break TeX reads as a space beside the
      // figure (a few points of blank on the right): a closing comment swallows it.
      const body = source.trimEnd();
      pdf = await renderLatex(ctx, user.userId, body.endsWith('\\') ? body : `${body}%`, tc.signal);
    } catch (err) {
      if (err instanceof HttpError && err.code === 'latex_error') throw new ToolError(`The figure did not compile: ${err.message}`);
      asToolError(err, id);
    }
    const page = pdfPageSize(pdf);
    if (!page) throw new ToolError('The compiled figure has no page.');
    // The compile took a while: everything is checked again.
    const access = await openFor(tc, id, 'edit');
    const assetId = newElementId();
    const plainInfo = Buffer.from(JSON.stringify({ name: 'LaTeX figure.pdf', mime: 'application/pdf' }), 'utf8');
    try {
      ctx.db.transaction(() => {
        stillValid(ctx, user);
        const current = requireBoard(ctx, user, id, 'edit');
        if (current.key.legacy) throw new HttpError(409, 'conflict', 'The board changed meanwhile. Try again.');
        const info = current.key.seal('asset-meta', plainInfo, assetId);
        const owner = current.ownerId;
        // Stored usage misses what the owner's open rooms (this board's too) accepted and have not saved yet.
        if (ctx.db.usage(owner) + ctx.live.unsavedBytes(owner) + pdf.length + info.length > quotaFor(ctx, owner)) {
          throw new HttpError(413, 'quota', 'The storage of this board’s owner is full.');
        }
        ctx.db.putAsset(id, assetId, pdf.length, info, current.key.seal('asset', pdf, assetId), ctx.now(), keyGenOf(current.key));
      });
    } catch (err) {
      asToolError(err, id);
    }
    assetStored(ctx, id, assetId);
    const w = width ?? page.width * PX_PER_PT;
    const h = (w * page.height) / page.width;
    // Paper: opaque whatever the drawing opacity is (solve/layout.ts buildFigure).
    const el = imageElement(assetId, { x, y, w, h }, { ...defaultStyle(), opacity: 1 }, 1);
    apply(tc, access, [{ t: 'put', el }]);
    const data = { id: el['id'] as string, type: 'image', ...roundBox({ x, y, w, h }), assetId, pageWidthPt: page.width, pageHeightPt: page.height };
    return output(`Placed the figure (${Math.round(w)} x ${Math.round(h)}) at ${Math.round(x)}, ${Math.round(y)}.`, data);
  },
};

const exportSvgTool: ToolDefinition = {
  name: 'export_svg',
  title: 'Export as SVG',
  description:
    'Draws the board as an SVG picture (light theme) of its shapes, notes, text, lines and paths; images, PDF pages, files and graphs appear as labelled placeholders. ' +
    'The SVG\'s coordinates are board units; frame is the area shown (the content plus a small margin).',
  inputSchema: { type: 'object', properties: { board_id: boardId }, required: ['board_id'], additionalProperties: false },
  outputSchema: {
    type: 'object',
    properties: { svg: { type: 'string' }, frame: { type: 'object', properties: boxOut, required: ['x', 'y', 'width', 'height'] }, elementCount: { type: 'integer' } },
    required: ['svg', 'frame', 'elementCount'],
  },
  annotations: readOnly,
  async run(tc, args) {
    argsOnly(args, ['board_id']);
    const id = boardIdOf(args);
    const { access, release } = await admitRead(tc, id, await openFor(tc, id, 'view'));
    try {
      const els = roomElements(tc, access);
      const name = toMeta(tc.ctx, access).name;
      const { svg, frame } = boardSvg(els, name);
      if (Buffer.byteLength(svg, 'utf8') > SVG_MAX_BYTES) throw new ToolError(`The SVG of this board is larger than ${SVG_MAX_BYTES / 1024 / 1024} MiB.`);
      // The picture itself is the text: clients without structured content get it too.
      return { text: svg, data: { svg, frame: roundBox(frame), elementCount: els.length } };
    } finally {
      release();
    }
  },
};

/** A tool not in MCP_READ_TOOLS (the one list of what a 'read' token may use) refuses a read token before anything else. */
function guarded(tool: ToolDefinition): ToolDefinition {
  if (MCP_READ_TOOLS.includes(tool.name)) return tool;
  return {
    ...tool,
    run: (tc, args) => {
      mayWrite(tc.user);
      return tool.run(tc, args);
    },
  };
}

export const TOOLS: readonly ToolDefinition[] = [
  listBoardsTool,
  createBoardTool,
  getBoardTool,
  addElementsTool,
  updateElementsTool,
  deleteElementsTool,
  renderLatexTool,
  exportSvgTool,
].map(guarded);

export const SERVER_INSTRUCTIONS = [
  'QuickWB is an infinite whiteboard. These tools read and draw on the boards of the user whose access token you use; people who have a board open see your changes appear live.',
  'Coordinates: board units, x grows to the right and y grows DOWNWARDS; an element\'s box is its top-left corner (x, y) plus width and height. At 100% zoom one unit is one screen pixel, and default text is 24 units tall, so a readable diagram uses boxes of roughly 120-300 units with 40-80 units between them.',
  'Typical flow: list_boards (or create_board) -> get_board to see what is there and where (bounds) -> add_elements, placing new content beside the existing bounds rather than on top of it, giving elements your own ids so arrows can connect them in the same call -> update_elements / delete_elements by the ids returned -> export_svg to check the result visually.',
  'Elements are drawn in order: later ones on top. render_latex places a compiled TikZ / pgfplots figure as an image. A token made read-only can use the reading tools only.',
].join('\n\n');
