/**
 * Wire contract of live boards (see protocol.ts for the conventions).
 *
 * A shared board (BoardMeta.shared) is edited through a "room" the server
 * keeps in memory while anyone is connected. The room holds the board's
 * elements, applies operations in the order they arrive (liveops.ts, the same
 * code the client runs), gives each batch a sequence number, relays it to
 * everyone and saves the board (encrypted like any other) shortly after it
 * changes. Cameras, selections and undo history stay with each person.
 *
 * All three routes accept a session, an access token or LINK_HEADER.
 *
 *   GET  /api/boards/:id/live?peer=<PeerId>&epoch=<epoch>&seq=<n>
 *        -> text/event-stream. `peer` is an id the client makes up (ID_PATTERN)
 *        and keeps across reconnects. Each event is `event: <LiveEvent['type']>`
 *        and `data: <the event as JSON>`. The first event is always 'hello'.
 *        When epoch + seq name a point the room can replay from, the events
 *        after it follow (the client's own batches as 'ack'); otherwise
 *        hello.resync is true and the client loads the board again
 *        (GET /api/boards/:id) and merges (see RESYNC). A comment line
 *        (": ping") arrives at least every LIVE_PING_MS.
 *        409 'peer_taken' when the peer id has a stream that is not the
 *        caller's: another principal's, or one whose LIVE_KEY_HEADER the
 *        request does not carry (see PEER KEYS). The holder connecting again
 *        with its key replaces its old stream, which gets 'bye' when it is
 *        reading (one with a backlog is cut off without it).
 *        429 'rate_limited' above LIVE_MAX_STREAMS_PER_PRINCIPAL / LIVE_MAX_PEERS.
 *   POST /api/boards/:id/live/ops       LiveBatch    -> LiveAck
 *        403 'read_only' for a viewer, 409 'stale_epoch' (reconnect),
 *        409 'unknown_peer' (no stream of `peer` belonging to the caller: reconnect),
 *        409 'peer_taken' (the stream of `peer` has another key: take a new peer id),
 *        413 'quota' | 'too_large' (the whole batch is refused; a batch that does
 *        not make the board bigger is never refused for size; 'too_large' also
 *        when the owner's open rooms together would hold more than their share
 *        of the server's room budget), 429 'rate_limited'
 *   POST /api/boards/:id/live/presence  LivePresence -> 204 (lossy: the server
 *        keeps the newest per peer and relays at most every LIVE_PRESENCE_MS);
 *        409 'unknown_peer' / 'peer_taken' as for ops
 *
 * A peer id belongs to the principal (user, link or token) that opened its
 * stream; whether a post may edit is decided from the post's own principal.
 *
 * PEER KEYS. Everyone on one share link is the same principal, so the
 * principal alone cannot tell two guests apart. hello.key is a random secret
 * of the peer's stream: posts for that peer (ops and presence) and a connect
 * that replaces its stream carry it in LIVE_KEY_HEADER, for every principal.
 * A wrong or missing key is 409 'peer_taken'. A connect for a peer id that has
 * no stream may present the key it had and keeps it (so a client whose stream
 * dropped takes its own peer back, and posts still on the way stay valid);
 * otherwise it gets a new one. While the room stays open, a peer id whose
 * stream ended is kept for its holder: a connect for it by another principal,
 * or without its key, is 409 'peer_taken' too (once the room has closed, or
 * after a restart, the id is free again). The key is only ever in hello to its own
 * stream and in that client's request headers: never relayed, never in a URL,
 * never logged. A client keeps it in memory only.
 *
 * ORDER. The stream is the only authority on order. Every accepted batch gets
 * the next sequence number and is sent to everyone in that order: as 'ops' to
 * the others and as 'ack' (no ops) to its sender. A client applies its own
 * batch to its copy of the server state when the 'ack' arrives on the stream,
 * never when the POST returns. LiveAck exists to report errors, missing files
 * and the sequence number for information.
 *
 * RETRIES. A batch carries an id. Posting the same id again (after a lost
 * answer) is answered with the first LiveAck and applied only once, also after
 * the room closed and opened again or the server restarted, as long as the
 * epoch is the same. Two exceptions: a room keeps the answer of each peer's
 * last batch for a bounded number of peers (the 256 most recent, at most
 * 512 KiB of answers), so a retry from a peer pushed out of those is applied
 * again; and a retry after the epoch was renewed is refused 'stale_epoch'.
 *
 * CONFLICTS. Last writer wins per field ('set'), with one rule on top: DELETE
 * WINS. A 'set' or 'move' for an element that is gone is ignored (LiveAck.ignored),
 * and a client never re-creates an element somebody else deleted because of
 * an edit it had pending.
 *
 * A client keeps `shadow` (the server state, built only from stream events in
 * order), `inflight` (the one batch it has posted and not yet seen acked) and
 * its unsent local changes. What it shows is shadow + inflight + local, per
 * field. Local changes are found by comparing the board with what it last
 * showed for the server (never by comparing with shadow directly).
 *
 * RESYNC (hello.resync, or a new epoch). Three-way merge, never a reload that
 * drops local work: base = the old shadow, theirs = the freshly loaded board,
 * mine = what is on screen. Their changes since base are applied locally, my
 * changes since base are sent again as a new batch on top of theirs; an
 * element they deleted stays deleted.
 *
 * SAVED. The room saves a moment after changes and then sends 'saved' with the
 * last sequence number on disk. A client reports "saved" to its user only once
 * that covers its own last batch. The epoch and sequence number are stored
 * with the board, so a room that reopens (or a restarted server) continues
 * them and reconnecting clients need no resync unless something was lost.
 */

/** A comment line is sent at least this often, so a dead connection shows. */
export const LIVE_PING_MS = 20_000;
export const LIVE_MAX_OPS = 2_000;
/** Largest request body of POST .../live/ops (bytes). */
export const LIVE_MAX_BATCH_BYTES = 8 * 1024 * 1024;
export const LIVE_MAX_PEERS = 50;
export const LIVE_MAX_SELECTION = 200;
/** Open streams per user (sessions and tokens together), over all boards. A link may hold three quarters of LIVE_MAX_PEERS. */
export const LIVE_MAX_STREAMS_PER_PRINCIPAL = 12;
/** Presence is relayed at most this often per peer. */
export const LIVE_PRESENCE_MS = 80;
/** `from` of operations made by the server itself for an access token (MCP): this prefix + the token's id. */
export const LIVE_MCP_PEER_PREFIX = 'mcp-';
/** Carries hello.key on posts and on a connect that takes its own peer back (see PEER KEYS). */
export const LIVE_KEY_HEADER = 'x-quickwb-live-key';
/** What a peer key looks like (32 lowercase hex characters); anything else counts as no key. */
export const LIVE_KEY_PATTERN = /^[0-9a-f]{32}$/;

/**
 * One change to the board. Elements are core/types.ts WBElement values; the
 * server checks only that each is an object with a string `id` (ID_PATTERN)
 * and a string `type`, and every client sanitises what it receives (an
 * element that does not survive sanitising is treated as absent, locally).
 * liveops.ts applies them, identically on both sides:
 *
 *   put    add the element, or replace the one with its id (keeping its place).
 *          A new element goes directly above the element `after`, at the bottom
 *          for null, on top when `after` is absent or unknown.
 *   set    shallow-merge `props` into the element; `unset` lists fields to
 *          remove. `id` and `type` cannot be set. `props.style` is merged into
 *          the element's style field by field. Ignored when the element is gone.
 *          A sender that changes any of x, y, w, h, rotation, points, widths sends all
 *          of those the element has; one that changes `text` sends w and h too.
 *   del    remove the element.
 *   move   put the element directly above `after` (null = bottom, absent or
 *          unknown = top). Ignored when the element is gone.
 */
export type LiveOp =
  | { readonly t: 'put'; readonly el: Readonly<Record<string, unknown>>; readonly after?: string | null }
  | { readonly t: 'set'; readonly id: string; readonly props: Readonly<Record<string, unknown>>; readonly unset?: readonly string[] }
  | { readonly t: 'del'; readonly id: string }
  | { readonly t: 'move'; readonly id: string; readonly after?: string | null };

export interface LiveBatch {
  /** Made up by the client (ID_PATTERN), new for every batch, the same when a post is retried. */
  readonly id: string;
  readonly peer: string;
  readonly epoch: string;
  readonly ops: readonly LiveOp[];
  /** Every asset the new / changed elements reference. Upload them BEFORE posting; the server reports the ones it lacks. */
  readonly assetIds?: readonly string[];
}

export interface LiveAck {
  readonly seq: number;
  /** Referenced but not stored: upload them (PUT /api/boards/:id/assets/:assetId). */
  readonly missingAssets: readonly string[];
  /** Ids whose 'set' / 'move' did nothing because the element is gone. */
  readonly ignored: readonly string[];
}

export interface LivePresence {
  readonly peer: string;
  /** World coordinates of the pointer, or null when it left the board. */
  readonly cursor: readonly [number, number] | null;
  readonly selection: readonly string[];
}

export interface LivePeer {
  readonly peer: string;
  /** '' for a link guest. */
  readonly userId: string;
  /** Display name, username, or 'Guest'. */
  readonly name: string;
  /** Avatar version of userId (0 = none). */
  readonly avatar: number;
  /** A colour the server picks per connection (#rrggbb). */
  readonly color: string;
  readonly canEdit: boolean;
}

export type LiveEvent =
  | {
      readonly type: 'hello';
      readonly epoch: string;
      readonly seq: number;
      readonly resync: boolean;
      /** The last sequence number saved to disk. */
      readonly saved: number;
      /** This stream's peer key (LIVE_KEY_PATTERN): send it in LIVE_KEY_HEADER. Only in hello, only to this stream. */
      readonly key: string;
      readonly you: LivePeer;
      readonly peers: readonly LivePeer[];
    }
  /** `from` is a peer id, or LIVE_MCP_PEER_PREFIX + a token id (not in the peer list). */
  | { readonly type: 'ops'; readonly seq: number; readonly from: string; readonly ops: readonly LiveOp[] }
  /** The caller's own batch took this place in the order. */
  | { readonly type: 'ack'; readonly seq: number; readonly batch: string; readonly ignored: readonly string[] }
  | { readonly type: 'saved'; readonly seq: number }
  /** A file that elements reference has arrived: fetch it if it was missing. */
  | { readonly type: 'asset'; readonly id: string }
  | { readonly type: 'join'; readonly peer: LivePeer }
  | { readonly type: 'leave'; readonly peer: string }
  | { readonly type: 'presence'; readonly peer: string; readonly cursor: readonly [number, number] | null; readonly selection: readonly string[] }
  /** The board was renamed. */
  | { readonly type: 'meta'; readonly name: string }
  /** The caller's access changed: 'role' = load the board again, 'gone' = it was removed, kicked or deleted. */
  | { readonly type: 'access'; readonly change: 'role' | 'gone' }
  /**
   * The stream ends (server restart, room closed, replaced, too far behind):
   * connect again. A stream that is not reading what it is sent (more than a
   * small backlog waiting: too far behind, or replaced while stalled) is cut
   * off without 'bye'; a client sees a dropped stream and reconnects the same way.
   */
  | { readonly type: 'bye' };
