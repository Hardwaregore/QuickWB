/**
 * Live boards: the LiveHub (context.ts) and /api/boards/:id/live*
 * (contract: protocol-live.ts, whose header is the algorithm; room rules in
 * the build spec 7.1).
 *
 * A ROOM holds one board while anyone edits it: its elements as a LiveDoc
 * (liveops.ts, the same code the clients run), the stored data's other fields
 * (prefs, theme, camera: kept exactly as stored), the board key (never a DEK),
 * the epoch and the sequence number of the last accepted batch, a bounded log
 * of recent batches (for replay on reconnect) and the answer to each peer's
 * last batch (for retries). Every accepted batch gets the next sequence number
 * and goes to every stream in that order: 'ack' to its sender, 'ops' to the
 * rest. A room opens for a stream or a server-side edit (MCP apply), never for
 * a read.
 *
 * SAVING. About saveDelayMs after a change, at most saveMaxDelayMs after the
 * first unsaved one, the data is sealed with the board key and written over
 * the version the room loaded or last wrote (db.saveRoom), with the epoch and
 * sequence number and the answers (boards.live_acks); then every stream gets
 * 'saved'. A mismatch means the board moved on without the room: the room
 * ends (streams get 'bye'). A save that throws is retried; a room whose final
 * save threw stays open. Size and quota are checked when a batch is ACCEPTED
 * (one that does not grow the board always passes), never when accepted state
 * is saved. The quota counts what the owner has stored plus what their other
 * open rooms accepted and have not saved yet (unsavedBytes; boards.ts adds the
 * same for files).
 *
 * EPOCHS. A room continues the stored (epoch, seq). It can vouch for them only
 * if the room that last held the board closed cleanly, so before a room
 * accepts its first batch it marks the stored epoch (`<epoch>~open`), and only
 * its final save writes it back unmarked. A room that finds the mark (the
 * server stopped without saving) starts a new epoch, and so does one that meets
 * an editor who has seen more than the room has (operations were lost; at most
 * once a minute per room): every client then resyncs instead of trusting
 * sequence numbers that were reused. A viewer making that claim only resyncs
 * itself. The answers a room keeps belong to its epoch: the next room of the
 * same epoch loads them, so a batch retried after its room closed (or the
 * server restarted) is still answered with its first LiveAck, not applied again.
 *
 * STREAMS. A peer id belongs to the principal (session user, access token or
 * link) that opened its stream and to the key its hello carried (everyone on a
 * link is one principal, so only the key tells two guests apart); posts and a
 * replacing connect are checked against both, and their right to edit comes
 * from their own principal. Presence is lossy: the newest per
 * peer, relayed at most every presenceMs, held back (never queued) for a
 * stream that is behind. Only an ops backlog ends a slow stream: more than
 * maxBacklogBytes on it, or any while all streams together hold more than
 * maxBacklogTotalBytes. A reconnect that would replay more than
 * maxReplayBytes gets hello.resync instead, and a stream that ends with more
 * than presenceHoldBytes unread (replaced, too far behind) is cut off at once,
 * without 'bye', so no backlog outlives its stream. Streams are bounded per
 * room, per principal and in all, and rooms by the sum of their data sizes,
 * of which one owner's rooms may hold a quarter: a room beyond it does not
 * open (429), and a batch that would grow them beyond it is refused (413
 * 'too_large'). An owner's only room is held to the overall bound and
 * maxBoardBytes alone. revalidate() re-runs the access check of open streams
 * from the membership graph (access.ts recheckAccess) and ends those whose
 * access is gone or changed; a room whose board was deleted is closed without
 * saving.
 *
 * FILES. A batch lists the files its elements reference; those the board does
 * not have yet are reported (LiveAck.missingAssets) and 'asset' is sent when
 * one arrives: boards.ts calls assetStored() after storing a file. Files that
 * no element references are deleted only by a room's final save with nobody
 * connected, and only when older than a day (they may still be in someone's
 * undo history).
 *
 * A legacy board (sealed with its owner's DEK) never gets a room: its owner's
 * stream upgrades it first (access.ts upgradeBoard); MCP does the same before
 * apply().
 */
import { randomBytes, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  boardFromRequest,
  checkNeed,
  openBoard,
  quotaFor,
  readBoardData,
  recheckAccess,
  storedLive,
  storedState,
  upgradeBoard,
  type BoardAccess,
  type BoardKey,
  type StreamHolder,
} from './access.ts';
import type { Ctx, LinkPrincipal, LiveHub, LiveScope, LiveState, Methods, Principal, RouteRequest, UserPrincipal } from './context.ts';
import { header, HttpError, invalid, isObject, notFound, readJson, sendEmpty, sendJson } from './http.ts';
import { applyOp, docElements, docFrom, parseOps, type LiveDoc, type LiveElement } from './liveops.ts';
import { publicUserById } from './profile.ts';
import { ID_PATTERN, type BoardData, type BoardRole } from './protocol.ts';
import {
  LIVE_KEY_HEADER,
  LIVE_KEY_PATTERN,
  LIVE_MAX_BATCH_BYTES,
  LIVE_MAX_OPS,
  LIVE_MAX_PEERS,
  LIVE_MAX_SELECTION,
  LIVE_MAX_STREAMS_PER_PRINCIPAL,
  LIVE_MCP_PEER_PREFIX,
  LIVE_PING_MS,
  LIVE_PRESENCE_MS,
  type LiveAck,
  type LiveEvent,
  type LiveOp,
  type LivePeer,
} from './protocol-live.ts';
import type { ByteBudget } from './ratelimit.ts';
import { stillValid } from './sessions.ts';

/** Timings and bounds of the hub. Tests make them small; the defaults are the production values. */
export interface LiveTuning {
  readonly saveDelayMs: number;
  readonly saveMaxDelayMs: number;
  /** After a save that threw. */
  readonly saveRetryMs: number;
  /** A room without streams closes after this long. */
  readonly idleMs: number;
  readonly pingMs: number;
  readonly presenceMs: number;
  /** Streams over all rooms. */
  readonly maxStreams: number;
  readonly maxPeers: number;
  readonly maxStreamsPerPrincipal: number;
  /** Sum of the open rooms' data sizes; the rooms of one owner may take a quarter of it. */
  readonly roomBytes: number;
  readonly logMaxEntries: number;
  readonly logMaxBytes: number;
  /** A reconnect that would replay more than this many bytes of operations gets hello.resync instead. */
  readonly maxReplayBytes: number;
  /** Peers whose last answer a room keeps (and saves), for retries. */
  readonly maxAckPeers: number;
  /** Bytes of operations waiting to be written to one stream before it is ended. */
  readonly maxBacklogBytes: number;
  /** Bytes waiting to be written over all streams; past it, a stream that is behind is ended. */
  readonly maxBacklogTotalBytes: number;
  /** Presence is held back for a stream with more than this waiting. */
  readonly presenceHoldBytes: number;
  /** Ops posts per peer per second. */
  readonly opsPerSecond: number;
  /** Presence posts per peer per second. */
  readonly presencePerSecond: number;
}

export const DEFAULT_LIVE_TUNING: LiveTuning = {
  saveDelayMs: 1500,
  saveMaxDelayMs: 8000,
  saveRetryMs: 5000,
  idleMs: 30_000,
  pingMs: LIVE_PING_MS,
  presenceMs: LIVE_PRESENCE_MS,
  maxStreams: 500,
  maxPeers: LIVE_MAX_PEERS,
  maxStreamsPerPrincipal: LIVE_MAX_STREAMS_PER_PRINCIPAL,
  roomBytes: 512 * 1024 * 1024,
  logMaxEntries: 1000,
  logMaxBytes: 16 * 1024 * 1024,
  maxReplayBytes: 2 * 1024 * 1024,
  maxAckPeers: 256,
  maxBacklogBytes: 32 * 1024 * 1024,
  maxBacklogTotalBytes: 512 * 1024 * 1024,
  presenceHoldBytes: 64 * 1024,
  opsPerSecond: 30,
  presencePerSecond: 30,
};

/** Appended to the stored epoch while a room may hold more than is stored. */
export const OPEN_MARK = '~open';
/** Files no element references are kept at least this long. */
const ASSET_GRACE_MS = 24 * 60 * 60 * 1000;
const ASSET_IDS_MAX = 5000;
const PRESENCE_BYTES = 64 * 1024;
const EPOCH_MAX = 200;
/** A stream that was told 'bye' but does not take it is cut off after this long. */
const END_GRACE_MS = 10_000;
const ONE_SECOND = 1000;
const USAGE_EVERY_MS = 1000;
/** The rooms of one owner may hold at most this share of roomBytes (an owner's first room always opens). */
const OWNER_ROOM_SHARE = 4;
/** JSON bytes of the answers a room keeps (beyond the newest, which always stays). */
const ANSWER_BYTES = 512 * 1024;
/** A client claiming to be ahead starts a new epoch at most once per room in this time. */
const RENEW_EVERY_MS = 60_000;
/** The bytes waiting over all streams are counted again at most this often (in between, what is written to streams that are behind is added). */
const BACKLOG_EVERY_MS = 100;

/** Cursor colours, one per connection, readable on light and dark boards. */
const PALETTE: readonly string[] = [
  '#e5484d',
  '#0090ff',
  '#30a46c',
  '#f76b15',
  '#8e4ec6',
  '#12a594',
  '#d6409f',
  '#3e63dd',
  '#ad7f58',
  '#e54666',
  '#5b5bd6',
  '#978365',
];

const BYE = frame({ type: 'bye' });

interface LogEntry {
  readonly seq: number;
  readonly from: string;
  /** null for server-side batches (MCP). */
  readonly batch: string | null;
  readonly opsJson: string;
  readonly ignored: readonly string[];
}

/** The answer to a peer's last batch (a client has at most one batch in flight per peer). */
interface Answer {
  readonly batch: string;
  readonly ack: LiveAck;
  /** About its JSON size. */
  readonly bytes: number;
}

interface Room {
  readonly id: string;
  readonly ownerId: string;
  readonly key: BoardKey;
  /** The organizations the board was in while the room was open (revalidate { orgId }). */
  readonly orgIds: Set<string>;
  /** The stored data (its document's elements live in `doc`); null for a board never saved and not changed. */
  base: Record<string, unknown> | null;
  baseDoc: Record<string, unknown>;
  /** JSON bytes of the data with no elements. */
  baseBytes: number;
  readonly doc: LiveDoc;
  /** JSON bytes of each element, and their sum. */
  readonly elBytes: Map<string, number>;
  sumBytes: number;
  /** data_size as stored. */
  storedSize: number;
  /** The version the room loaded or last wrote. */
  version: number;
  /** What the owner stores besides this board (for the quota), and when that was read (Date.now(); 0 = never). */
  usageElsewhere: number;
  usageAt: number;
  epoch: string;
  seq: number;
  savedSeq: number;
  /** The stored row holds this epoch unmarked: the next accepted batch marks it first. */
  clean: boolean;
  /** Date.now() when a client claiming to be ahead last made the room start a new epoch (0 = never). */
  renewedAt: number;
  dirty: boolean;
  /** Date.now() of the first unsaved change (0 = none). */
  firstUnsaved: number;
  saveTimer: NodeJS.Timeout | undefined;
  idleTimer: NodeJS.Timeout | undefined;
  presenceTimer: NodeJS.Timeout | undefined;
  lastPresence: number;
  /** Newest presence frame per peer, not yet relayed. */
  readonly presence: Map<string, string>;
  readonly log: LogEntry[];
  logBytes: number;
  /** Replay can start after any seq from here to `seq`. */
  logFrom: number;
  /**
   * Peer -> the answer to its last batch, oldest first, bounded (maxAckPeers,
   * ANSWER_BYTES). Not trimmed with the log, and saved with the board
   * (boards.live_acks), so a retry is answered from it however late it comes
   * in this epoch, after the room closed or the server restarted too.
   */
  readonly answers: Map<string, Answer>;
  answerBytes: number;
  readonly streams: Map<string, Stream>;
  /**
   * Peer ids whose stream ended while the room stayed open, oldest first
   * (bounded by maxAckPeers): only their holder (the same owner with the same
   * key) takes one back, so that another guest on the same link cannot step
   * into a peer id between its holder's drop and reconnect.
   */
  readonly released: Map<string, { readonly owner: string; readonly key: string }>;
  /** Files reported missing, for 'asset' when they arrive. */
  readonly awaiting: Set<string>;
  ended: boolean;
}

interface Stream {
  readonly room: Room;
  readonly peer: string;
  /** Who the peer id belongs to: 'u <userId>' (a session), 't <token hash>' or 'l <linkId>'. */
  readonly owner: string;
  /** The peer key (hello.key): posts and a replacing connect must carry it. Never relayed or logged. */
  readonly key: string;
  /** What LIVE_MAX_STREAMS_PER_PRINCIPAL counts: the user (sessions and tokens together) or the link. */
  readonly counter: string;
  readonly holder: StreamHolder;
  readonly role: BoardRole;
  readonly info: LivePeer;
  readonly res: ServerResponse;
  /** Presence held back while the stream is behind, newest per peer. */
  readonly held: Map<string, string>;
  draining: boolean;
  ping: NodeJS.Timeout | undefined;
  done: boolean;
}

/** The hub's parts the routes use. */
interface Hub {
  readonly hub: LiveHub;
  connect(r: RouteRequest, boardId: string): Promise<void>;
  postOps(r: RouteRequest, boardId: string): Promise<void>;
  postPresence(r: RouteRequest, boardId: string): Promise<void>;
  assetStored(boardId: string, assetId: string): void;
}

/** The newest hub made for a context (api.ts makes one; tests may swap in a tuned one). */
const hubs = new WeakMap<Ctx, Hub>();

/**
 * Call after a file of the board was stored (boards.ts putAsset, once its
 * transaction has committed): streams of an open room that wait for it get
 * 'asset'.
 */
export function assetStored(ctx: Ctx, boardId: string, assetId: string): void {
  hubs.get(ctx)?.assetStored(boardId, assetId);
}

function frame(event: LiveEvent): string {
  return `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
}

const newEpoch = (): string => randomBytes(16).toString('hex');
const newKey = (): string => randomBytes(16).toString('hex');

/** The peer key a request carries (LIVE_KEY_HEADER), or null when it carries none that could be one. */
function keyOf(r: RouteRequest): string | null {
  const key = header(r.req, LIVE_KEY_HEADER);
  return key !== undefined && LIVE_KEY_PATTERN.test(key) ? key : null;
}

/** In constant time: both are LIVE_KEY_PATTERN strings when they could match. */
const sameKey = (held: string, given: string | null): boolean =>
  given !== null && given.length === held.length && timingSafeEqual(Buffer.from(held), Buffer.from(given));

const busy = (): HttpError => new HttpError(429, 'rate_limited', 'The server is busy. Try again in a moment.', { retryAfterS: 5 });
const tooFast = (): HttpError => new HttpError(429, 'rate_limited', 'Too many changes at once. Try again in a moment.', { retryAfterS: 1 });
const unknownPeer = (): HttpError => new HttpError(409, 'unknown_peer', 'This connection to the board has ended. Connect again.');
const peerTaken = (): HttpError => new HttpError(409, 'peer_taken', 'That connection id is in use by someone else. Connect again.');
const staleEpoch = (): HttpError => new HttpError(409, 'stale_epoch', 'The board was reloaded on the server. Connect again.');
const readOnly = (): HttpError => new HttpError(403, 'read_only', 'You can only look at this board.');
const unavailable = (): HttpError => new HttpError(503, 'unavailable', 'The server is shutting down.');

function ownerKey(principal: Principal): string {
  if (principal.kind === 'link') return `l ${principal.linkId}`;
  return principal.via === 'token' ? `t ${principal.tokenHash.toString('hex')}` : `u ${principal.userId}`;
}

const counterKey = (principal: Principal): string => (principal.kind === 'link' ? `l ${principal.linkId}` : `u ${principal.userId}`);

const canEditAs = (principal: Principal, role: BoardRole): BoardRole =>
  principal.kind === 'user' && principal.scope === 'read' ? 'viewer' : role;

function holderOf(principal: Principal): StreamHolder {
  if (principal.kind === 'link') return { kind: 'link', linkId: principal.linkId };
  return principal.via === 'token'
    ? { kind: 'user', userId: principal.userId, tokenScope: principal.scope, tokenHash: principal.tokenHash }
    : { kind: 'user', userId: principal.userId, tokenHash: principal.tokenHash };
}

const bytesOf = (value: unknown): number => Buffer.byteLength(JSON.stringify(value), 'utf8');

/** The file ids elements reference (image and file elements, as core/serialize.ts referencedAssetIds). */
function referencedAssets(doc: LiveDoc): Set<string> {
  const ids = new Set<string>();
  for (const el of doc.els.values()) {
    if ((el['type'] === 'image' || el['type'] === 'file') && typeof el['assetId'] === 'string') ids.add(el['assetId']);
  }
  return ids;
}

/** The declared length of the request body, or `otherwise` when it does not say. */
function declaredLength(req: IncomingMessage, otherwise: number): number {
  const declared = Number(header(req, 'content-length') ?? Number.NaN);
  return Number.isFinite(declared) && declared >= 0 ? declared : otherwise;
}

/** Room for a body in the byte budget (as boards.ts): the wait ends with the client, and the credential is checked again. */
async function reserve(ctx: Ctx, budget: ByteBudget, who: UserPrincipal | LinkPrincipal, bytes: number, res: ServerResponse): Promise<() => void> {
  const gone = new AbortController();
  const onClose = (): void => gone.abort();
  res.once('close', onClose);
  if (res.destroyed) gone.abort();
  try {
    const release = await budget.acquire(who.kind === 'user' ? who.userId : `link ${who.linkId}`, bytes, gone.signal);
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

interface ParsedBatch {
  readonly id: string;
  readonly peer: string;
  readonly epoch: string;
  readonly ops: LiveOp[];
  readonly assetIds: readonly string[];
}

const isId = (value: unknown): value is string => typeof value === 'string' && ID_PATTERN.test(value);

function parseBatch(body: Record<string, unknown>): ParsedBatch {
  const { id, peer, epoch, assetIds } = body;
  if (!isId(id) || !isId(peer) || typeof epoch !== 'string' || epoch.length > EPOCH_MAX) throw invalid();
  const ops = parseOps(body['ops'], LIVE_MAX_OPS);
  if (!ops) throw invalid('The changes are not valid.');
  if (assetIds !== undefined && (!Array.isArray(assetIds) || assetIds.length > ASSET_IDS_MAX || !assetIds.every(isId))) throw invalid();
  return { id, peer, epoch, ops, assetIds: assetIds === undefined ? [] : [...new Set(assetIds as string[])] };
}

function parsePresence(body: Record<string, unknown>): { peer: string; cursor: [number, number] | null; selection: string[] } {
  const { peer, cursor, selection } = body;
  if (!isId(peer)) throw invalid();
  let at: [number, number] | null = null;
  if (cursor !== null) {
    if (!Array.isArray(cursor) || cursor.length !== 2 || !cursor.every((n) => typeof n === 'number' && Number.isFinite(n))) throw invalid();
    at = [cursor[0] as number, cursor[1] as number];
  }
  if (!Array.isArray(selection) || !selection.every(isId)) throw invalid();
  return { peer, cursor: at, selection: (selection as string[]).slice(0, LIVE_MAX_SELECTION) };
}

/** Made once at start-up (api.ts); ctx.live is this from then on. `tuning` is for tests. */
export function createHub(ctx: Ctx, tuning: Partial<LiveTuning> = {}): LiveHub {
  const t: LiveTuning = { ...DEFAULT_LIVE_TUNING, ...tuning };
  const rooms = new Map<string, Room>();
  const all = new Set<Stream>();
  let closed = false;

  const describe = (err: unknown): string => (err instanceof Error ? `${err.name}: ${err.message}` : 'unknown error');

  /** A timer that does not keep the process alive and logs (without content) what it throws. */
  const later = (ms: number, work: () => void): NodeJS.Timeout => {
    const timer = setTimeout(() => {
      try {
        work();
      } catch (err) {
        ctx.log(`[quickwb] a live room task failed: ${describe(err)}`);
      }
    }, ms);
    timer.unref();
    return timer;
  };

  // ---- rooms

  const sizeOf = (room: Room): number =>
    room.base === null ? 0 : room.baseBytes + room.sumBytes + Math.max(0, room.doc.order.length - 1);

  /** What the owner's open rooms (but `except`) accepted beyond what they stored: not in db.usage yet. */
  function unsavedBytes(ownerId: string, except?: string): number {
    let bytes = 0;
    for (const room of rooms.values()) {
      if (room.ownerId === ownerId && room.id !== except) bytes += Math.max(0, sizeOf(room) - room.storedSize);
    }
    return bytes;
  }

  /** How many rooms the owner has open besides `except`, and the sum of their sizes (for their share of roomBytes). */
  function ownerRooms(ownerId: string, except?: string): { count: number; bytes: number } {
    let count = 0;
    let bytes = 0;
    for (const room of rooms.values()) {
      if (room.ownerId !== ownerId || room.id === except) continue;
      count++;
      bytes += sizeOf(room);
    }
    return { count, bytes };
  }

  /** The owner's stored usage changed: their rooms read it again before the next batch that grows a board. */
  function usageChanged(ownerId: string): void {
    for (const room of rooms.values()) if (room.ownerId === ownerId) room.usageAt = 0;
  }

  function measureBase(room: Room): void {
    room.baseBytes = room.base === null ? 0 : bytesOf({ ...room.base, document: { ...room.baseDoc, elements: [] } });
  }

  function dataOf(room: Room): BoardData | null {
    if (room.base === null) return null;
    return { ...room.base, document: { ...room.baseDoc, elements: docElements(room.doc) } } as unknown as BoardData;
  }

  const stateOf = (room: Room): LiveState => ({ data: dataOf(room), epoch: room.epoch, seq: room.seq });

  function openRoom(access: BoardAccess): Room {
    const id = access.row.id;
    const found = rooms.get(id);
    if (found) return found;
    if (closed) throw unavailable();
    if (access.key.legacy) throw new HttpError(409, 'conflict', 'This board has to be opened by its owner once first.');
    const row = ctx.db.board(id);
    if (!row) throw notFound();
    let open = 0;
    for (const room of rooms.values()) open += sizeOf(room);
    if (rooms.size > 0 && open + row.data_size > t.roomBytes) throw busy();
    // One owner's rooms (by streams, tokens or anyone they share with) must not take the budget from everyone
    // else's. Their growth is held to the same share (applyBatch): empty rooms opened first do not get round it.
    const owners = ownerRooms(row.user_id);
    if (owners.count > 0 && owners.bytes + row.data_size > t.roomBytes / OWNER_ROOM_SHARE) throw busy();
    const stored: unknown = readBoardData(ctx, { ...access, row });
    const live = storedLive(ctx, id);
    const base = isObject(stored) ? stored : null;
    const baseDoc = base !== null && isObject(base['document']) ? base['document'] : {};
    const elements = Array.isArray(baseDoc['elements']) ? (baseDoc['elements'] as unknown[]) : [];
    const doc = docFrom(elements);
    const marked = live.epoch.endsWith(OPEN_MARK);
    const room: Room = {
      id,
      ownerId: row.user_id,
      key: access.key,
      orgIds: new Set(row.org_id === null ? [] : [row.org_id]),
      base,
      baseDoc,
      baseBytes: 0,
      doc,
      elBytes: new Map(),
      sumBytes: 0,
      storedSize: row.data_size,
      version: row.version,
      usageElsewhere: 0,
      usageAt: 0,
      // A mark left behind: whatever the last room accepted after its last save is lost, so its numbers mean nothing.
      epoch: marked ? newEpoch() : live.epoch,
      seq: live.seq,
      savedSeq: live.seq,
      clean: !marked,
      renewedAt: 0,
      dirty: false,
      firstUnsaved: 0,
      saveTimer: undefined,
      idleTimer: undefined,
      presenceTimer: undefined,
      lastPresence: 0,
      presence: new Map(),
      log: [],
      logBytes: 0,
      logFrom: live.seq,
      answers: new Map(),
      answerBytes: 0,
      streams: new Map(),
      released: new Map(),
      awaiting: new Set(),
      ended: false,
    };
    measureBase(room);
    for (const [elId, el] of doc.els) {
      const n = bytesOf(el);
      room.elBytes.set(elId, n);
      room.sumBytes += n;
    }
    // The answers the last room saved hold only in the epoch they were given in.
    if (!marked) loadAnswers(room, ctx.db.liveAcks(id));
    rooms.set(id, room);
    return room;
  }

  // ---- answers (retries)

  /** Keeps `ack` as the answer to the peer's last batch; the oldest go beyond the bounds, never this one. */
  function remember(room: Room, peer: string, batch: string, ack: LiveAck): void {
    const old = room.answers.get(peer);
    if (old) {
      room.answers.delete(peer);
      room.answerBytes -= old.bytes;
    }
    const bytes = peer.length + batch.length + bytesOf(ack) + 8;
    room.answers.set(peer, { batch, ack, bytes });
    room.answerBytes += bytes;
    for (const [other, answer] of room.answers) {
      if (other === peer || (room.answers.size <= t.maxAckPeers && room.answerBytes <= ANSWER_BYTES)) break;
      room.answers.delete(other);
      room.answerBytes -= answer.bytes;
    }
  }

  /** boards.live_acks: the answers, with the epoch they belong to; null when there are none. */
  function answersJson(room: Room): string | null {
    if (room.answers.size === 0) return null;
    return JSON.stringify({ epoch: room.epoch, peers: [...room.answers].map(([peer, a]) => [peer, a.batch, a.ack]) });
  }

  const isIds = (value: unknown): value is string[] => Array.isArray(value) && value.every(isId);

  function loadAnswers(room: Room, text: string | null): void {
    if (text === null) return;
    let stored: unknown;
    try {
      stored = JSON.parse(text);
    } catch {
      return;
    }
    if (!isObject(stored) || stored['epoch'] !== room.epoch || !Array.isArray(stored['peers'])) return;
    for (const entry of stored['peers'] as unknown[]) {
      if (!Array.isArray(entry) || entry.length !== 3) continue;
      const [peer, batch, ack] = entry as unknown[];
      if (!isId(peer) || !isId(batch) || !isObject(ack)) continue;
      const { seq, missingAssets, ignored } = ack;
      if (typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq < 1 || seq > room.seq) continue;
      if (!isIds(missingAssets) || !isIds(ignored)) continue;
      remember(room, peer, batch, { seq, missingAssets, ignored });
    }
  }

  /** Closes a room nobody uses after a while (it saves first). */
  function armIdle(room: Room): void {
    if (room.ended || room.streams.size > 0 || room.idleTimer) return;
    room.idleTimer = later(t.idleMs, () => {
      room.idleTimer = undefined;
      if (room.streams.size === 0) closeRoom(room);
    });
  }

  /** Removes the room; its streams get `last` (if any) and end. Nothing is saved. */
  function remove(room: Room, last: string | null): void {
    room.ended = true;
    clearTimeout(room.saveTimer);
    clearTimeout(room.idleTimer);
    clearTimeout(room.presenceTimer);
    if (rooms.get(room.id) === room) rooms.delete(room.id);
    for (const stream of [...room.streams.values()]) endStream(stream, last);
  }

  /** Saves (final) and removes. False when the save threw: the room stays open and tries again. */
  function closeRoom(room: Room): boolean {
    if (room.ended) return true;
    const result = save(room, true);
    if (result === 'failed') return false;
    if (result === 'saved') remove(room, BYE);
    return true;
  }

  function scheduleSave(room: Room): void {
    room.dirty = true;
    const now = Date.now();
    if (room.firstUnsaved === 0) room.firstUnsaved = now;
    clearTimeout(room.saveTimer);
    const wait = Math.max(0, Math.min(t.saveDelayMs, room.firstUnsaved + t.saveMaxDelayMs - now));
    room.saveTimer = later(wait, () => {
      room.saveTimer = undefined;
      save(room, false);
    });
  }

  /** Files of the board that no element references and that are older than a day (only with nobody connected). */
  function sweepAssets(room: Room): void {
    const used = referencedAssets(room.doc);
    const before = ctx.now() - ASSET_GRACE_MS;
    for (const asset of ctx.db.assets(room.id)) {
      if (!used.has(asset.id) && asset.created_at < before) ctx.db.deleteAsset(room.id, asset.id);
    }
  }

  /**
   * Writes the room's state. `final`: the room is closing, so the epoch is
   * written unmarked (and unreferenced old files go). 'ended' = the board moved
   * on (or is gone): the room was removed. 'failed' = it threw: tried again later.
   */
  function save(room: Room, final: boolean): 'saved' | 'ended' | 'failed' {
    clearTimeout(room.saveTimer);
    room.saveTimer = undefined;
    if (room.ended) return 'ended';
    if (!room.dirty && (!final || room.clean)) return 'saved';
    const seq = room.seq;
    const epoch = final ? room.epoch : room.epoch + OPEN_MARK;
    let written: 'data' | 'epoch' | null;
    let size = room.storedSize;
    try {
      written = ctx.db.transaction((): 'data' | 'epoch' | null => {
        const data = dataOf(room);
        if (data === null) {
          // Never saved and never changed: only the epoch to write.
          const update = ctx.db.prepare('UPDATE boards SET live_epoch = ?, live_seq = ?, live_acks = ? WHERE id = ? AND version = ?');
          return update.run(epoch, seq, answersJson(room), room.id, room.version).changes > 0 ? 'epoch' : null;
        }
        const json = Buffer.from(JSON.stringify(data), 'utf8');
        size = json.length;
        const sealed = room.key.seal('data', json);
        if (!ctx.db.saveRoom(room.id, room.version, ctx.now(), sealed, json.length, epoch, seq, answersJson(room))) return null;
        if (final && room.streams.size === 0) sweepAssets(room);
        return 'data';
      });
    } catch (err) {
      ctx.log(`[quickwb] saving live board ${room.id} failed: ${describe(err)}`);
      room.saveTimer = later(t.saveRetryMs, () => {
        room.saveTimer = undefined;
        if (room.streams.size === 0) closeRoom(room);
        else save(room, false);
      });
      return 'failed';
    }
    if (written === null) {
      // Someone wrote the board without the room (or deleted it): end it; the next room starts afresh.
      remove(room, BYE);
      return 'ended';
    }
    if (written === 'data') {
      room.version++;
      // What this room held unsaved is now in the owner's stored usage: the others read it again.
      usageChanged(room.ownerId);
    }
    room.storedSize = size;
    room.savedSeq = seq;
    room.dirty = false;
    room.firstUnsaved = 0;
    room.clean = final;
    broadcast(room, frame({ type: 'saved', seq }));
    return 'saved';
  }

  /** Before the first change a room accepts: from now on the stored epoch no longer vouches for what the room holds. */
  function markOpen(room: Room): void {
    const ok =
      ctx.db.prepare('UPDATE boards SET live_epoch = ? WHERE id = ? AND version = ?').run(room.epoch + OPEN_MARK, room.id, room.version)
        .changes > 0;
    if (!ok) {
      remove(room, BYE);
      throw staleEpoch();
    }
    room.clean = false;
  }

  /** A client has seen more than the room holds: operations were lost, so the room starts a new epoch. */
  function renewEpoch(room: Room): void {
    room.epoch = newEpoch();
    room.clean = false;
    room.log.length = 0;
    room.logBytes = 0;
    room.logFrom = room.seq;
    // Batches of the old epoch are refused (stale_epoch), so their answers are of no use.
    room.answers.clear();
    room.answerBytes = 0;
    for (const stream of [...room.streams.values()]) endStream(stream, BYE);
  }

  /**
   * Applies a batch, or refuses it whole (413) when it makes the board larger
   * than allowed. Returns the ids whose 'set' / 'move' did nothing.
   */
  function applyBatch(room: Room, ops: readonly LiveOp[]): string[] {
    const before = sizeOf(room);
    const old = { base: room.base, baseDoc: room.baseDoc, baseBytes: room.baseBytes };
    if (room.base === null && ops.length > 0) {
      room.base = { document: { elements: [] }, prefs: null, theme: null };
      room.baseDoc = room.base['document'] as Record<string, unknown>;
      measureBase(room);
    }
    const prev = new Map<string, LiveElement | undefined>();
    let order: string[] | null = null;
    const ignored: string[] = [];
    for (const op of ops) {
      const id = op.t === 'put' ? (op.el['id'] as string) : op.id;
      if (!prev.has(id)) prev.set(id, room.doc.els.get(id));
      if (op.t !== 'set' && order === null) order = room.doc.order.slice();
      if (applyOp(room.doc, op) === 'ignored' && (op.t === 'set' || op.t === 'move')) ignored.push(op.id);
    }
    const fresh = new Map<string, number>();
    let sum = room.sumBytes;
    for (const [id, was] of prev) {
      const now = room.doc.els.get(id);
      const had = room.elBytes.get(id) ?? 0;
      const has = now === undefined ? 0 : now === was ? had : bytesOf(now);
      fresh.set(id, has);
      sum += has - had;
    }
    const after = room.base === null ? 0 : room.baseBytes + sum + Math.max(0, room.doc.order.length - 1);
    if (after > before) {
      let refusal: HttpError | null = null;
      if (after > ctx.maxBoardBytes) refusal = new HttpError(413, 'too_large', 'The board is too large to take this change.');
      else {
        // The owner's other boards and files change rarely: read at most once a second, not for every stroke.
        const now = Date.now();
        if (now - room.usageAt >= USAGE_EVERY_MS) {
          room.usageElsewhere = ctx.db.usage(room.ownerId) - room.storedSize;
          room.usageAt = now;
        }
        // Stored usage does not include what the owner's other open rooms accepted and have not saved yet.
        if (room.usageElsewhere + unsavedBytes(room.ownerId, room.id) + after > quotaFor(ctx, room.ownerId)) {
          refusal = new HttpError(413, 'quota', 'The storage of this board’s owner is full.');
        } else {
          // The owner's share of the room budget holds for growth too, not only when a room opens
          // (an owner's only room is held to maxBoardBytes alone, as it opens past the share).
          const others = ownerRooms(room.ownerId, room.id);
          if (others.count > 0 && others.bytes + after > t.roomBytes / OWNER_ROOM_SHARE) {
            refusal = new HttpError(413, 'too_large', 'Too many large boards of this owner are open at once. Close some and try again.');
          }
        }
      }
      if (refusal) {
        for (const [id, was] of prev) {
          if (was === undefined) room.doc.els.delete(id);
          else room.doc.els.set(id, was);
        }
        if (order !== null) room.doc.order = order;
        room.base = old.base;
        room.baseDoc = old.baseDoc;
        room.baseBytes = old.baseBytes;
        throw refusal;
      }
    }
    room.sumBytes = sum;
    for (const [id, n] of fresh) {
      if (room.doc.els.has(id)) room.elBytes.set(id, n);
      else room.elBytes.delete(id);
    }
    return ignored;
  }

  function trimLog(room: Room): void {
    while (room.log.length > 0 && (room.log.length > t.logMaxEntries || room.logBytes > t.logMaxBytes)) {
      const gone = room.log.shift()!;
      room.logBytes -= gone.opsJson.length;
      room.logFrom = gone.seq;
    }
  }

  /** Bytes of operations a replay after `seq` would write, counted up to just past `most`. */
  function replayBytes(room: Room, seq: number, most: number): number {
    let bytes = 0;
    for (let i = room.log.length - 1; i >= 0 && bytes <= most; i--) {
      const entry = room.log[i]!;
      if (entry.seq <= seq) break;
      bytes += entry.opsJson.length;
    }
    return bytes;
  }

  const opsFrame = (entry: LogEntry): string =>
    `event: ops\ndata: {"type":"ops","seq":${entry.seq},"from":${JSON.stringify(entry.from)},"ops":${entry.opsJson}}\n\n`;
  const ackFrame = (entry: LogEntry): string =>
    frame({ type: 'ack', seq: entry.seq, batch: entry.batch ?? '', ignored: entry.ignored });

  /** Gives an applied batch its place in the order, logs it and sends it to everyone. */
  function commit(room: Room, from: string, batch: string | null, ops: readonly LiveOp[], ignored: readonly string[]): number {
    const entry: LogEntry = { seq: ++room.seq, from, batch, opsJson: JSON.stringify(ops), ignored };
    room.log.push(entry);
    room.logBytes += entry.opsJson.length;
    trimLog(room);
    scheduleSave(room);
    const others = opsFrame(entry);
    for (const stream of [...room.streams.values()]) send(stream, batch !== null && stream.peer === from ? ackFrame(entry) : others);
    return entry.seq;
  }

  // ---- streams

  /** About the bytes waiting over all streams, and when they were last counted (Date.now(); 0 = never). */
  let backlog = 0;
  let backlogAt = 0;

  /**
   * Ops-carrying frames: a stream that falls too far behind is ended (cut off,
   * see endStream), and connects again. So is one that is behind at all while
   * the streams together hold more than maxBacklogTotalBytes: each may hold
   * maxBacklogBytes, but not all of them at once.
   */
  function send(stream: Stream, text: string): void {
    if (stream.done) return;
    stream.res.write(text);
    const waiting = stream.res.writableLength;
    if (waiting <= t.presenceHoldBytes) return;
    const now = Date.now();
    if (now - backlogAt >= BACKLOG_EVERY_MS) {
      backlog = 0;
      for (const other of all) backlog += other.res.writableLength;
      backlogAt = now;
    } else {
      backlog += text.length;
    }
    if (waiting > t.maxBacklogBytes || backlog > t.maxBacklogTotalBytes) {
      endStream(stream, BYE);
      backlog -= waiting;
    }
  }

  function broadcast(room: Room, text: string): void {
    for (const stream of [...room.streams.values()]) send(stream, text);
  }

  /** Presence: dropped in favour of a newer one while the stream is behind, never queued. */
  function sendPresence(stream: Stream, peer: string, text: string): void {
    if (stream.done) return;
    if (stream.res.writableLength <= t.presenceHoldBytes) {
      stream.res.write(text);
      return;
    }
    stream.held.set(peer, text);
    if (stream.draining) return;
    stream.draining = true;
    stream.res.once('drain', () => {
      stream.draining = false;
      const held = [...stream.held];
      stream.held.clear();
      for (const [from, last] of held) sendPresence(stream, from, last);
    });
  }

  function flushPresence(room: Room): void {
    room.lastPresence = Date.now();
    const pending = [...room.presence];
    room.presence.clear();
    for (const [peer, text] of pending) {
      for (const stream of room.streams.values()) if (stream.peer !== peer) sendPresence(stream, peer, text);
    }
  }

  function queuePresence(room: Room, peer: string, text: string): void {
    room.presence.set(peer, text);
    if (room.presenceTimer) return;
    const wait = room.lastPresence + t.presenceMs - Date.now();
    if (wait <= 0) {
      flushPresence(room);
      return;
    }
    room.presenceTimer = later(wait, () => {
      room.presenceTimer = undefined;
      flushPresence(room);
    });
  }

  /** Takes the stream out of its room; the others get 'leave' unless a new stream of the same peer took its place. */
  function detach(stream: Stream): void {
    if (stream.done) return;
    stream.done = true;
    clearInterval(stream.ping);
    all.delete(stream);
    const room = stream.room;
    if (room.streams.get(stream.peer) !== stream) return;
    room.streams.delete(stream.peer);
    room.presence.delete(stream.peer);
    room.released.delete(stream.peer);
    room.released.set(stream.peer, { owner: stream.owner, key: stream.key });
    for (const peer of room.released.keys()) {
      if (room.released.size <= t.maxAckPeers) break;
      room.released.delete(peer);
    }
    const leave = frame({ type: 'leave', peer: stream.peer });
    for (const other of [...room.streams.values()]) {
      other.held.delete(stream.peer);
      send(other, leave);
    }
    armIdle(room);
  }

  /**
   * Ends a stream, with a last event first. One whose client is not reading
   * (more than presenceHoldBytes waiting) is cut off at once: its backlog
   * would otherwise be held for END_GRACE_MS outside every stream bound.
   */
  function endStream(stream: Stream, last: string | null): void {
    if (stream.done) return;
    const { res } = stream;
    detach(stream);
    if (res.writableLength > t.presenceHoldBytes) {
      res.destroy();
      return;
    }
    if (last !== null && !res.destroyed) res.write(last);
    res.end();
    if (!res.destroyed) {
      const cut = setTimeout(() => res.destroy(), END_GRACE_MS);
      cut.unref();
      res.once('close', () => clearTimeout(cut));
    }
  }

  function peerInfo(principal: Principal, peer: string, role: BoardRole, color: string): LivePeer {
    if (principal.kind === 'link') return { peer, userId: '', name: 'Guest', avatar: 0, color, canEdit: role !== 'viewer' };
    const user = publicUserById(ctx, principal.userId);
    const name = user?.displayName || user?.username || 'Guest';
    return { peer, userId: principal.userId, name, avatar: user?.avatar ?? 0, color, canEdit: role !== 'viewer' };
  }

  function colorFor(room: Room, peer: string, replacing: Stream | undefined): string {
    if (replacing) return replacing.info.color;
    const used = new Set([...room.streams.values()].map((s) => s.info.color));
    const free = PALETTE.find((color) => !used.has(color));
    if (free) return free;
    let hash = 0;
    for (let i = 0; i < peer.length; i++) hash = (hash * 31 + peer.charCodeAt(i)) >>> 0;
    return PALETTE[hash % PALETTE.length]!;
  }

  /** Synchronous from the access check to the last replayed event, so nothing can slip in between. */
  function attach(access: BoardAccess, r: RouteRequest, peer: string, epoch: string, seq: number, key: string | null): void {
    const principal = access.principal;
    const owner = ownerKey(principal);
    const counter = counterKey(principal);
    const existing = rooms.get(access.row.id);
    const replacing = existing?.streams.get(peer);
    // Only the stream's holder replaces it: the same principal (guests on one link are one) AND its key.
    if (replacing && (replacing.owner !== owner || !sameKey(replacing.key, key))) throw peerTaken();
    // Likewise for a peer id whose stream ended while the room stayed open (its holder reconnecting).
    const released = replacing ? undefined : existing?.released.get(peer);
    if (released && (released.owner !== owner || !sameKey(released.key, key))) throw peerTaken();
    const without = replacing ? 1 : 0;
    if (all.size - without >= t.maxStreams) throw busy();
    let mine = 0;
    for (const stream of all) if (stream.counter === counter && stream !== replacing) mine++;
    // Everyone on a link is one principal: a class on one link needs most of a room, with places left for members.
    const most = principal.kind === 'link' ? Math.max(t.maxStreamsPerPrincipal, Math.floor((t.maxPeers * 3) / 4)) : t.maxStreamsPerPrincipal;
    if (mine >= most) {
      throw new HttpError(429, 'rate_limited', 'Too many live boards are open at once. Close some and try again.', { retryAfterS: 30 });
    }
    if (existing && existing.streams.size - without >= t.maxPeers) {
      throw new HttpError(429, 'rate_limited', 'Too many people are on this board right now.', { retryAfterS: 30 });
    }
    const room = openRoom(access);
    // Until the stream is in (a new room must not stay open if anything below fails).
    armIdle(room);
    const role = canEditAs(principal, access.role);
    const stream: Stream = {
      room,
      peer,
      owner,
      // A free peer id keeps the key its client had (posts still on the way stay valid); a taken one was proven above.
      key: replacing ? replacing.key : (key ?? newKey()),
      counter,
      holder: holderOf(principal),
      role,
      info: peerInfo(principal, peer, role, colorFor(room, peer, replacing)),
      res: r.res,
      held: new Map(),
      draining: false,
      ping: undefined,
      done: false,
    };

    let resync = true;
    if (epoch === room.epoch && seq >= 0) {
      if (seq > room.seq) {
        // Operations were lost (or the claim is false). Only an editor is believed, and at most once a
        // minute: anyone else only resyncs itself, rather than ending everyone's stream.
        // (Kept on the room, not in ctx.limiter, whose oldest counters go when a flood of keys fills it.)
        const now = Date.now();
        if (role !== 'viewer' && (room.renewedAt === 0 || now - room.renewedAt >= RENEW_EVERY_MS)) {
          room.renewedAt = now;
          renewEpoch(room);
        }
      } else if (seq >= room.logFrom && replayBytes(room, seq, t.maxReplayBytes) <= t.maxReplayBytes) {
        // A long replay is written at once, whether or not the client reads: loading the board is bounded instead.
        resync = false;
      }
    }

    r.req.socket.setNoDelay(true);
    r.req.socket.setTimeout(0);
    r.res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'X-Accel-Buffering': 'no',
    });
    const peers = [...room.streams.values()].filter((s) => s !== replacing).map((s) => s.info);
    r.res.write(frame({ type: 'hello', epoch: room.epoch, seq: room.seq, resync, saved: room.savedSeq, key: stream.key, you: stream.info, peers }));
    if (!resync) {
      for (const entry of room.log) {
        if (entry.seq <= seq) continue;
        r.res.write(entry.batch !== null && entry.from === peer ? ackFrame(entry) : opsFrame(entry));
      }
    }

    room.streams.set(peer, stream);
    room.released.delete(peer);
    all.add(stream);
    clearTimeout(room.idleTimer);
    room.idleTimer = undefined;
    if (replacing) endStream(replacing, BYE);
    const join = frame({ type: 'join', peer: stream.info });
    for (const other of [...room.streams.values()]) if (other !== stream) send(other, join);
    stream.ping = setInterval(() => {
      if (!stream.done) stream.res.write(': ping\n\n');
    }, t.pingMs);
    stream.ping.unref();
    r.res.on('close', () => detach(stream));
    if (r.res.destroyed) detach(stream);
  }

  function findStream(boardId: string, peer: string, principal: Principal, key: string | null): { room: Room; stream: Stream } {
    const room = rooms.get(boardId);
    const stream = room?.streams.get(peer);
    if (!room || !stream || stream.owner !== ownerKey(principal)) throw unknownPeer();
    // Someone else on the same link (or a stale tab of the same person) holds the peer now.
    if (!sameKey(stream.key, key)) throw peerTaken();
    return { room, stream };
  }

  function takeRate(kind: string, room: Room, peer: string, max: number): void {
    if (ctx.limiter.take(`live-${kind} ${room.id} ${peer}`, max, ONE_SECOND) > 0) throw tooFast();
  }

  function accept(access: BoardAccess, batch: ParsedBatch, key: string | null): LiveAck {
    if (canEditAs(access.principal, access.role) === 'viewer') throw readOnly();
    const { room } = findStream(access.row.id, batch.peer, access.principal, key);
    if (batch.epoch !== room.epoch) throw staleEpoch();
    const last = room.answers.get(batch.peer);
    if (last && last.batch === batch.id) return last.ack;
    takeRate('ops', room, batch.peer, t.opsPerSecond);
    if (room.clean) markOpen(room);
    const ignored = applyBatch(room, batch.ops);
    const seq = commit(room, batch.peer, batch.id, batch.ops, ignored);
    const missingAssets: string[] = [];
    for (const assetId of batch.assetIds) {
      if (ctx.db.assetSize(room.id, assetId) !== null) continue;
      missingAssets.push(assetId);
      if (room.awaiting.size < ASSET_IDS_MAX) room.awaiting.add(assetId);
    }
    const ack: LiveAck = { seq, missingAssets, ignored };
    remember(room, batch.peer, batch.id, ack);
    return ack;
  }

  // ---- routes

  async function connect(r: RouteRequest, boardId: string): Promise<void> {
    let access = boardFromRequest(ctx, r, boardId, 'view');
    const peer = r.query.get('peer') ?? '';
    if (!ID_PATTERN.test(peer) || peer.startsWith(LIVE_MCP_PEER_PREFIX)) throw invalid('The connection id is not valid.');
    const epoch = (r.query.get('epoch') ?? '').slice(0, EPOCH_MAX);
    const seqText = r.query.get('seq') ?? '';
    const seq = /^\d{1,15}$/.test(seqText) ? Number(seqText) : -1;
    if (access.key.legacy) {
      // Only its owner opens a legacy board; give it its key before a room can hold it.
      const principal = access.principal;
      if (principal.kind !== 'user' || access.via !== 'owner') throw notFound();
      await upgradeBoard(ctx, principal, boardId);
      stillValid(ctx, principal);
      access = boardFromRequest(ctx, r, boardId, 'view');
      if (access.key.legacy) throw new HttpError(409, 'conflict', 'The board could not be prepared for live editing. Try again.');
    }
    if (r.res.destroyed) return;
    attach(access, r, peer, epoch, seq, keyOf(r));
  }

  async function postOps(r: RouteRequest, boardId: string): Promise<void> {
    // Who may edit is decided before the body is read, and again after.
    const first = boardFromRequest(ctx, r, boardId, 'edit');
    if (canEditAs(first.principal, first.role) === 'viewer') throw readOnly();
    const declared = declaredLength(r.req, LIVE_MAX_BATCH_BYTES);
    if (declared > LIVE_MAX_BATCH_BYTES) throw new HttpError(413, 'too_large', 'The request is too large.');
    const budget = declared < ctx.smallBodyBytes ? ctx.smallUploads : ctx.uploads;
    const release = await reserve(ctx, budget, first.principal, declared, r.res);
    try {
      const batch = parseBatch(await readJson(r.req, LIVE_MAX_BATCH_BYTES, ctx.bodyPace));
      stillValid(ctx, first.principal);
      const access = openBoard(ctx, first.principal, boardId);
      if (!access) throw notFound();
      checkNeed(access, 'edit');
      sendJson(r.res, 200, accept(access, batch, keyOf(r)));
    } finally {
      release();
    }
  }

  async function postPresence(r: RouteRequest, boardId: string): Promise<void> {
    const access = boardFromRequest(ctx, r, boardId, 'view');
    const presence = parsePresence(await readJson(r.req, PRESENCE_BYTES));
    stillValid(ctx, access.principal);
    const { room } = findStream(boardId, presence.peer, access.principal, keyOf(r));
    takeRate('presence', room, presence.peer, t.presencePerSecond);
    queuePresence(room, presence.peer, frame({ type: 'presence', ...presence }));
    sendEmpty(r.res);
  }

  function assetArrived(boardId: string, assetId: string): void {
    const owner = rooms.get(boardId)?.ownerId ?? ctx.db.board(boardId)?.user_id;
    if (owner !== undefined) usageChanged(owner);
    const room = rooms.get(boardId);
    if (!room) return;
    if (room.awaiting.delete(assetId) || referencedAssets(room.doc).has(assetId)) broadcast(room, frame({ type: 'asset', id: assetId }));
  }

  // ---- revalidate

  function inScope(scope: LiveScope, room: Room, stream: Stream): boolean {
    if (scope === 'all') return true;
    if ('boardId' in scope) return room.id === scope.boardId;
    if ('orgId' in scope) return room.orgIds.has(scope.orgId);
    const holder = stream.holder;
    if (holder.kind !== 'user') return false;
    if ('userId' in scope) return holder.userId === scope.userId;
    return holder.tokenHash !== undefined && holder.tokenHash.equals(scope.tokenHash);
  }

  const hub: LiveHub = {
    open(access) {
      // A read never opens a room: an open room makes the owner's whole-board saves 409 'shared'
      // (a read token does not make a board shared), and rooms are bounded. What is stored is
      // all there is when no room holds the board.
      const room = access.key.legacy || closed ? undefined : rooms.get(access.row.id);
      return room ? stateOf(room) : storedState(ctx, access);
    },

    state(boardId) {
      const room = rooms.get(boardId);
      return room ? stateOf(room) : null;
    },

    isOpen: (boardId) => rooms.has(boardId),

    unsavedBytes: (ownerId) => unsavedBytes(ownerId),

    connections: (boardId) => (boardId === undefined ? all.size : (rooms.get(boardId)?.streams.size ?? 0)),

    apply(access, ops, from) {
      if (canEditAs(access.principal, access.role) === 'viewer') throw readOnly();
      const parsed = parseOps(ops, Number.MAX_SAFE_INTEGER);
      if (!parsed) throw invalid('The changes are not valid.');
      const room = openRoom(access);
      try {
        if (room.clean) markOpen(room);
        const ignored = applyBatch(room, parsed);
        return commit(room, from, null, parsed, ignored);
      } finally {
        armIdle(room);
      }
    },

    settle(boardId) {
      const room = rooms.get(boardId);
      if (!room) return;
      if (room.streams.size === 0) closeRoom(room);
      else save(room, false);
    },

    revalidate(scope) {
      for (const room of [...rooms.values()]) {
        const row = ctx.db.board(room.id);
        if (!row) {
          // Deleted: nothing to save it to, and nobody may see it any more.
          remove(room, frame({ type: 'access', change: 'gone' }));
          continue;
        }
        if (row.org_id !== null) room.orgIds.add(row.org_id);
        for (const stream of [...room.streams.values()]) {
          if (!inScope(scope, room, stream)) continue;
          const now = recheckAccess(ctx, stream.holder, room.id);
          if (now === null) endStream(stream, frame({ type: 'access', change: 'gone' }));
          else if (now.role !== stream.role) endStream(stream, frame({ type: 'access', change: 'role' }));
        }
      }
    },

    renamed(boardId, name) {
      const room = rooms.get(boardId);
      if (room) broadcast(room, frame({ type: 'meta', name }));
    },

    close() {
      if (closed) return;
      closed = true;
      for (const room of [...rooms.values()]) {
        try {
          save(room, true);
        } catch (err) {
          ctx.log(`[quickwb] saving live board ${room.id} at shutdown failed: ${describe(err)}`);
        }
        remove(room, BYE);
      }
      for (const stream of [...all]) endStream(stream, BYE);
    },
  };

  hubs.set(ctx, { hub, connect, postOps, postPresence, assetStored: assetArrived });
  return hub;
}

/** The methods of a path this module answers, or null (api.ts then asks the next module). */
export function routes(ctx: Ctx, r: RouteRequest): Methods | null {
  const [collection, boardId = '', sub, action, ...rest] = r.segments;
  if (collection !== 'boards' || sub !== 'live' || !ID_PATTERN.test(boardId) || rest.length > 0) return null;
  const hub = hubs.get(ctx);
  if (!hub) return null;
  if (action === undefined) return { GET: () => hub.connect(r, boardId) };
  if (action === 'ops') return { POST: () => hub.postOps(r, boardId) };
  if (action === 'presence') return { POST: () => hub.postPresence(r, boardId) };
  return null;
}
