/**
 * Client of live boards (wire contract: server/protocol-live.ts): `api.live`
 * of createApi(). DOM-free: the event stream is read with fetch, not
 * EventSource, because link guests have to send LINK_HEADER and EventSource
 * cannot send headers. That also lets a fake fetch drive it in tests.
 *
 * The reader parses text/event-stream frames as they arrive (a frame or a
 * line may be split anywhere between chunks, comment lines keep the
 * connection alive, a frame may have several data lines), checks every event
 * against the contract and reports exactly one close per connection.
 *
 * A frame of a known type that does not match the contract ends the stream as
 * failed rather than being skipped: a dropped 'ops' frame would leave the
 * client silently out of step, while reconnecting with (epoch, seq) replays
 * what it missed. Frames of types this client does not know are ignored.
 */
import { ID_PATTERN } from '../../server/protocol';
import {
  LIVE_KEY_HEADER,
  LIVE_KEY_PATTERN,
  LIVE_MAX_BATCH_BYTES,
  LIVE_MAX_SELECTION,
  LIVE_PING_MS,
  type LiveAck,
  type LiveBatch,
  type LiveEvent,
  type LiveOp,
  type LivePeer,
  type LivePresence,
} from '../../server/protocol-live';
import { parseOp, parseOps } from '../../server/liveops';
import { ApiFailure, badResponse, isRec, networkFailure, num, plainName, SAVE_TIMEOUT_MS, seg, str, strings, type Wire } from './api-wire';

export interface LiveConnectOptions {
  /** This client's made-up id (ID_PATTERN), also sent with its posts. */
  readonly peer: string;
  /** Where the client stands: BoardRecord.live at first, then the last hello / ops seen. */
  readonly epoch: string;
  readonly seq: number;
  /**
   * The key the last hello of this peer gave (hello.key), if any: it lets this
   * connect take the peer back while the server still holds its old stream.
   * Kept in memory only; sent in a header, never in the URL.
   */
  readonly key?: string;
  onEvent(event: LiveEvent): void;
  /** Called once, when the stream is over for whatever reason. */
  onClose(reason: LiveCloseReason): void;
  /** Aborting it ends the stream (reported as 'aborted'). */
  readonly signal?: AbortSignal;
  /** The stream counts as dead after this long without a byte (default: a little over two pings). */
  readonly idleMs?: number;
}

export type LiveCloseReason =
  /** The server ended the stream (after 'bye' or 'access', or a restart): connect again unless told otherwise. */
  | { readonly kind: 'ended' }
  /** The caller ended it. */
  | { readonly kind: 'aborted' }
  /**
   * It could not start (error.status: 403, 404, ...), broke off, went quiet
   * (status 0, code 'network') or sent something that does not match the
   * contract (code 'bad_response').
   */
  | { readonly kind: 'failed'; readonly error: ApiFailure };

export interface LiveConnection {
  /** Ends the stream (the same as aborting the signal). */
  close(): void;
  /** Settles with the reason onClose got. */
  readonly closed: Promise<LiveCloseReason>;
}

export interface LiveClient {
  connect(boardId: string, options: LiveConnectOptions): LiveConnection;
  /** `key`: hello.key of the peer's stream (409 'peer_taken' without the right one). */
  sendOps(boardId: string, batch: LiveBatch, key: string): Promise<LiveAck>;
  sendPresence(boardId: string, presence: LivePresence, key: string): Promise<void>;
}

export interface SseFrame {
  /** The `event:` field, 'message' when there is none. */
  readonly event: string;
  readonly data: string;
}

export interface SseParser {
  /** Feeds decoded text; calls onFrame for every completed frame. Throws on an oversized frame. */
  push(text: string): void;
  /** The stream ended: an unfinished frame is dropped (as the format says). */
  end(): void;
}

export const LIVE_IDLE_MS = Math.round(LIVE_PING_MS * 2.5);
/** A relayed batch is at most LIVE_MAX_BATCH_BYTES of JSON; allow some framing on top. */
const MAX_FRAME_CHARS = LIVE_MAX_BATCH_BYTES + 64 * 1024;

/** Incremental text/event-stream parser (the WHATWG format; `id` and `retry` are ignored). */
export function createSseParser(onFrame: (frame: SseFrame) => void): SseParser {
  let line = '';
  let event = '';
  let data: string[] = [];
  let size = 0;
  let started = false;
  /** The last chunk ended in CR: a LF that starts the next one belongs to it. */
  let afterCR = false;

  const tooLarge = (): never => {
    throw badResponse(200);
  };

  const take = (text: string): void => {
    if (text === '') {
      if (data.length > 0) {
        const frame = { event: event || 'message', data: data.join('\n') };
        event = '';
        data = [];
        size = 0;
        onFrame(frame);
      }
      event = '';
      return;
    }
    if (text.charCodeAt(0) === 58 /* : */) return; // comment
    const colon = text.indexOf(':');
    const field = colon < 0 ? text : text.slice(0, colon);
    let value = colon < 0 ? '' : text.slice(colon + 1);
    if (value.charCodeAt(0) === 32) value = value.slice(1);
    if (field === 'data') {
      size += value.length + 1;
      if (size > MAX_FRAME_CHARS) tooLarge();
      data.push(value);
    } else if (field === 'event') {
      event = value;
    }
  };

  return {
    push(text) {
      if (!started && text !== '') {
        started = true;
        if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
      }
      let start = 0;
      for (let i = 0; i < text.length; i++) {
        const c = text.charCodeAt(i);
        if (afterCR) {
          afterCR = false;
          if (c === 10) {
            start = i + 1;
            continue;
          }
        }
        if (c !== 10 && c !== 13) continue;
        const whole = line + text.slice(start, i);
        line = '';
        start = i + 1;
        if (c === 13) afterCR = true;
        take(whole);
      }
      line += text.slice(start);
      if (line.length > MAX_FRAME_CHARS) tooLarge();
    },
    end() {
      line = '';
      event = '';
      data = [];
      size = 0;
    },
  };
}

const isSeq = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
const isId = (v: unknown): v is string => typeof v === 'string' && ID_PATTERN.test(v);
const COLOR_RE = /^#[0-9a-fA-F]{6}$/;

/** Fields a remote 'set' may never carry (liveops.ts ignores them too; dropped here so nothing downstream sees them). */
const FIXED = new Set(['id', 'type', '__proto__', 'constructor', 'prototype']);

/** One operation, checked by the same parser the server uses (server/liveops.ts), or null. */
export function toLiveOp(v: unknown): LiveOp | null {
  const op = parseOp(v);
  if (!op || op.t !== 'set') return op;
  const props: Record<string, unknown> = {};
  for (const key of Object.keys(op.props)) if (!FIXED.has(key)) props[key] = op.props[key];
  if (op.unset === undefined) return { t: 'set', id: op.id, props };
  return { t: 'set', id: op.id, props, unset: op.unset.filter((k) => !FIXED.has(k)) };
}

/** Every op valid, or null: a batch is applied whole or not at all. */
function toOps(v: unknown): LiveOp[] | null {
  const parsed = parseOps(v, Number.MAX_SAFE_INTEGER);
  return parsed && parsed.map((op) => toLiveOp(op) as LiveOp);
}

export function toLivePeer(v: unknown): LivePeer | null {
  if (!isRec(v) || !isId(v.peer)) return null;
  const avatar = num(v.avatar);
  return {
    peer: v.peer,
    userId: str(v.userId),
    name: str(v.name, 'Guest').slice(0, 200) || 'Guest',
    avatar: Number.isInteger(avatar) && avatar > 0 ? avatar : 0,
    color: typeof v.color === 'string' && COLOR_RE.test(v.color) ? v.color : '#888888',
    canEdit: v.canEdit === true,
  };
}

function toCursor(v: unknown): readonly [number, number] | null | undefined {
  if (v === null) return null;
  if (Array.isArray(v) && v.length === 2 && v.every((n) => typeof n === 'number' && Number.isFinite(n))) return [v[0] as number, v[1] as number];
  return undefined;
}

const LIVE_TYPES = new Set(['hello', 'ops', 'ack', 'saved', 'asset', 'join', 'leave', 'presence', 'meta', 'access', 'bye']);

/**
 * One frame as a LiveEvent: null when it is a known type that breaks the
 * contract, 'skip' for a frame this client does not know (or an empty one).
 */
export function toLiveEvent(frame: SseFrame): LiveEvent | null | 'skip' {
  if (frame.data === '') return 'skip';
  let v: unknown;
  try {
    v = JSON.parse(frame.data);
  } catch {
    return LIVE_TYPES.has(frame.event) ? null : 'skip';
  }
  if (!isRec(v)) return LIVE_TYPES.has(frame.event) ? null : 'skip';
  const type = typeof v.type === 'string' ? v.type : frame.event;
  if (!LIVE_TYPES.has(type)) return 'skip';
  switch (type) {
    case 'hello': {
      const you = toLivePeer(v.you);
      const peers = Array.isArray(v.peers) ? v.peers.flatMap((p) => toLivePeer(p) ?? []) : null;
      if (typeof v.epoch !== 'string' || v.epoch === '' || !isSeq(v.seq) || typeof v.resync !== 'boolean' || !isSeq(v.saved) || !you || !peers) {
        return null;
      }
      if (typeof v.key !== 'string' || !LIVE_KEY_PATTERN.test(v.key)) return null;
      return { type, epoch: v.epoch, seq: v.seq, resync: v.resync, saved: v.saved, key: v.key, you, peers };
    }
    case 'ops': {
      const ops = toOps(v.ops);
      if (!isSeq(v.seq) || typeof v.from !== 'string' || !ops) return null;
      return { type, seq: v.seq, from: v.from, ops };
    }
    case 'ack': {
      if (!isSeq(v.seq) || !isId(v.batch) || !Array.isArray(v.ignored)) return null;
      return { type, seq: v.seq, batch: v.batch, ignored: strings(v.ignored, (s) => ID_PATTERN.test(s)) };
    }
    case 'saved':
      return isSeq(v.seq) ? { type, seq: v.seq } : null;
    case 'asset':
      return isId(v.id) ? { type, id: v.id } : null;
    case 'join': {
      const peer = toLivePeer(v.peer);
      return peer ? { type, peer } : null;
    }
    case 'leave':
      return isId(v.peer) ? { type, peer: v.peer } : null;
    case 'presence': {
      const cursor = toCursor(v.cursor);
      if (!isId(v.peer) || cursor === undefined) return null;
      return { type, peer: v.peer, cursor, selection: strings(v.selection, (s) => ID_PATTERN.test(s)).slice(0, LIVE_MAX_SELECTION) };
    }
    case 'meta':
      return typeof v.name === 'string' ? { type, name: plainName(v.name) } : null;
    case 'access':
      return v.change === 'role' || v.change === 'gone' ? { type, change: v.change } : null;
    default:
      return { type: 'bye' };
  }
}

function toAck(v: unknown): LiveAck | null {
  if (!isRec(v) || !isSeq(v.seq)) return null;
  return {
    seq: v.seq,
    missingAssets: strings(v.missingAssets, (s) => ID_PATTERN.test(s)),
    ignored: strings(v.ignored, (s) => ID_PATTERN.test(s)),
  };
}

export function liveClient(wire: Wire): LiveClient {
  const path = (boardId: string, rest = ''): string => `boards/${seg(boardId)}/live${rest}`;

  return {
    connect(boardId, o) {
      const controller = new AbortController();
      let quiet = false;
      let idleTimer: ReturnType<typeof setTimeout> | undefined;
      const idleMs = o.idleMs ?? LIVE_IDLE_MS;
      const touch = (): void => {
        clearTimeout(idleTimer);
        idleTimer = setTimeout(() => {
          quiet = true;
          controller.abort();
        }, idleMs);
      };
      const stop = (): void => controller.abort();
      if (o.signal?.aborted) controller.abort();
      else o.signal?.addEventListener('abort', stop, { once: true });

      const deliver = (event: LiveEvent): void => {
        try {
          o.onEvent(event);
        } catch (err) {
          // A bug in the listener: surface it, but keep the stream (and the room's order) going.
          setTimeout(() => {
            throw err;
          });
        }
      };

      const run = async (): Promise<LiveCloseReason> => {
        if (controller.signal.aborted) return { kind: 'aborted' };
        touch();
        const query = new URLSearchParams({ peer: o.peer, epoch: o.epoch, seq: String(o.seq) });
        const headers: Record<string, string> = { accept: 'text/event-stream' };
        if (o.key !== undefined && LIVE_KEY_PATTERN.test(o.key)) headers[LIVE_KEY_HEADER] = o.key;
        const res = await wire.open('GET', `${path(boardId)}?${query}`, { headers }, controller.signal);
        const type = res.headers.get('content-type') ?? '';
        if (!type.toLowerCase().startsWith('text/event-stream') || !res.body) throw badResponse(res.status);
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        const parser = createSseParser((frame) => {
          const event = toLiveEvent(frame);
          if (event === 'skip') return;
          if (event === null) throw badResponse(res.status);
          deliver(event);
        });
        try {
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            touch();
            parser.push(decoder.decode(value, { stream: true }));
          }
          parser.push(decoder.decode());
          parser.end();
        } finally {
          // Lets go of the source when the reader stopped on its own (a bad frame); a no-op once it is done.
          reader.cancel().catch(() => undefined);
        }
        return { kind: 'ended' };
      };

      const closed = run()
        .catch((err: unknown): LiveCloseReason => {
          if (quiet) return { kind: 'failed', error: new ApiFailure(0, 'network', 'The live connection went quiet.') };
          if (controller.signal.aborted) return { kind: 'aborted' };
          return { kind: 'failed', error: err instanceof ApiFailure ? err : networkFailure() };
        })
        .then((reason) => {
          clearTimeout(idleTimer);
          o.signal?.removeEventListener('abort', stop);
          controller.abort();
          try {
            o.onClose(reason);
          } catch (err) {
            setTimeout(() => {
              throw err;
            });
          }
          return reason;
        });

      return { close: stop, closed };
    },

    async sendOps(boardId, batch, key) {
      const body: LiveBatch = {
        id: batch.id,
        peer: batch.peer,
        epoch: batch.epoch,
        ops: batch.ops,
        ...(batch.assetIds ? { assetIds: batch.assetIds } : {}),
      };
      const a = await wire.json('POST', path(boardId, '/ops'), body, SAVE_TIMEOUT_MS, { [LIVE_KEY_HEADER]: key });
      const ack = toAck(a.body);
      if (!ack) throw badResponse(a.status);
      return ack;
    },

    async sendPresence(boardId, presence, key) {
      await wire.json(
        'POST',
        path(boardId, '/presence'),
        { peer: presence.peer, cursor: presence.cursor, selection: presence.selection.slice(0, LIVE_MAX_SELECTION) },
        undefined,
        { [LIVE_KEY_HEADER]: key },
      );
    },
  };
}
