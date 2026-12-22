/**
 * LiveSync: keeps a shared board in step with its live room (wire contract and
 * algorithm: the header of server/protocol-live.ts; ops: server/liveops.ts).
 * DOM-free and unit-tested; the app wires it in place of account/sync.ts
 * BoardSync for live boards, with the same status surface.
 *
 * State (the pending-overlay model):
 *   shadow    the server's board (a LiveDoc of raw elements), built only from
 *             stream events, strictly in sequence order.
 *   inflight  the one batch posted and not yet seen acked on the stream.
 *   base      the element list as LiveSync last left the store: the server's
 *             board with `inflight` applied ("lastSynced"). The user's changes
 *             are exactly how the store differs from base, so remote state that
 *             LiveSync puts into the store never looks like a local change.
 * What the store shows is shadow + inflight + the unsent local changes, per
 * field (the group rule of livediff.ts). After any remote event the store is
 * brought to that through Store.applyRemote (never loadDocument), so the
 * local undo history only ever holds the user's own steps.
 *
 * Rules on top:
 * - Elements the user is busy with (being edited, or selected / being erased
 *   during an uncommitted gesture) keep their local copy; remote changes to
 *   them wait in shadow and are merged per field when the gesture ends. A
 *   remote delete wins at once, also over a busy or edited element, and its
 *   id is tombstoned so a pending edit can never bring it back.
 * - Order: the store's order is shadow's order with the local new and moved
 *   elements placed again above the element below them; local reorders are
 *   sent as the fewest 'move' ops.
 * - Sizes that change only by Store.refit ('measure') are folded into base
 *   and never sent.
 * - Undo snapshots get everything other people did, also to elements the
 *   user deleted here and has not sent yet (their edits, moves and deletes),
 *   and inserts / moves carry the whole order so a snapshot that lacks the
 *   anchor still places them as the room did: an undo only ever produces the
 *   user's own changes.
 * - A batch is retried with the same id after a lost answer (the room applies
 *   an id once). Reconnecting sends (epoch, seq) so the room replays what was
 *   missed; when it cannot (hello.resync, or a new epoch) the board is loaded
 *   again and merged three ways: base = the old shadow, theirs = the fresh
 *   board, mine = the store's difference from base (plus, in a new epoch,
 *   the part of the own batches no 'saved' event covered that the fresh
 *   board does not show: livediff.ts lostChanges).
 * - "saved" only once a 'saved' event covers the last own batch.
 * - 413: deletions and changes that do not grow the board are sent alone;
 *   growth waits for the next local change or flush().
 * - Viewers never diff or send.
 * - Files: every file the board references that this tab holds and the room
 *   lacks is uploaded before the next batch is posted (or on its own when
 *   nothing else is to be sent); LiveAck.missingAssets is the fallback. Such a
 *   file counts as unsaved until the room has it. One the owner's quota
 *   refused is tried again on flush() and when the files the board references
 *   change. Files of other people's elements are downloaded through the asset
 *   callbacks, again on 'asset', and after a passing failure with backoff and
 *   on every reconnect.
 */
import { applyOps, docFrom, type LiveDoc, type LiveElement } from '../../server/liveops';
import type { BoardRecord, BoardView } from '../../server/protocol';
import {
  LIVE_MAX_BATCH_BYTES,
  LIVE_MAX_OPS,
  LIVE_MAX_SELECTION,
  type LiveAck,
  type LiveEvent,
  type LiveOp,
  type LivePeer,
} from '../../server/protocol-live';
import { errorText, isTransient } from '../account/api';
import type { LiveClient, LiveCloseReason, LiveConnection } from '../account/api-live';
import { ApiFailure } from '../account/api-wire';
import type { SyncStatus } from '../account/sync';
import { indexById } from '../core/remote';
import { sanitizeElements } from '../core/serialize';
import type { RemoteChange, Store } from '../core/store';
import type { Asset, WBElement } from '../core/types';
import {
  buildOps,
  changedFields,
  changesOf,
  diffLists,
  emptyChanges,
  isEmpty,
  lostChanges,
  mergeChanges,
  movedIds,
  overlay,
  placeAbove,
  same,
  utf8Length,
  type LocalChanges,
} from './livediff';

/** What LiveSync needs of the server client (src/account/api.ts Api fits). */
export interface LiveSyncApi {
  readonly live: Pick<LiveClient, 'connect' | 'sendOps' | 'sendPresence'>;
  getBoard(id: string): Promise<BoardRecord>;
  putAsset(boardId: string, assetId: string, asset: { blob: Blob; name: string; mime: string }): Promise<void>;
}

/** What LiveSync needs of the store (core/store.ts Store fits). */
export type LiveStore = Pick<
  Store,
  'elements' | 'editingId' | 'hasUncommitted' | 'selection' | 'overlay' | 'camera' | 'prefs' | 'theme' | 'subscribe' | 'applyRemote'
>;

export interface LiveAssets {
  /** The file, when this browser holds it (to upload it). */
  get(id: string): Asset | undefined;
  /**
   * Fetches a file other people's elements reference into the board. Resolves
   * false when the server does not have it (yet): it is asked for again when
   * the room reports the file ('asset') and after a reconnect. Rejects on a
   * passing failure (no connection, a 5xx): asked for again with backoff.
   */
  download?(id: string): Promise<boolean>;
}

export interface LiveTimers {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export interface LiveSyncOptions {
  readonly api: LiveSyncApi;
  readonly store: LiveStore;
  readonly boardId: string;
  /** The loaded board (data, live position, assets): the store must hold its elements. */
  readonly initial: BoardRecord;
  /** False for a viewer: nothing is ever diffed or sent. */
  readonly canEdit: boolean;
  /** Turns a received element into a valid one, or null (dropped locally). Default: core/serialize.ts sanitizeElements. */
  readonly sanitise?: (raw: unknown) => WBElement | null;
  readonly assets?: LiveAssets;
  /** Saves this person's camera / prefs / theme (api.saveView); absent for link guests. */
  readonly saveView?: (view: BoardView) => Promise<void>;
  /** After a 404: true when the same user is still signed in ('gone'), else 'signedout'. */
  readonly verifyUser?: () => Promise<boolean>;
  readonly timers?: LiveTimers;
  readonly now?: () => number;
  /** 0 <= x < 1, for reconnect jitter. */
  readonly random?: () => number;
  /** Batch and peer ids (ID_PATTERN). */
  readonly newId?: () => string;
  /** This tab's peer id (kept across reconnects). */
  readonly peer?: string;
  /** Wait after a local change before diffing (ms, asked per change). */
  readonly delay?: () => number;
  /** Debounce of saveView (ms). */
  readonly viewDelay?: number;
  /** How long flush() waits for the room to store everything (ms). */
  readonly flushTimeout?: number;
  readonly onStatus?: (status: SyncStatus, message: string) => void;
}

export interface LivePeerState {
  readonly info: LivePeer;
  readonly cursor: readonly [number, number] | null;
  readonly selection: readonly string[];
}

export type LiveSyncEvent =
  | { readonly type: 'status'; readonly status: SyncStatus; readonly message: string }
  /** Somebody joined or left (see `peers`). */
  | { readonly type: 'peers' }
  | { readonly type: 'presence'; readonly peer: string }
  /** Elements other people changed, now merged into the store. */
  | { readonly type: 'remote'; readonly ids: readonly string[] }
  | { readonly type: 'meta'; readonly name: string }
  /** 'gone': access ended (status 'gone'); 'role': the role changed (load the board again to pick it up). */
  | { readonly type: 'access'; readonly change: 'role' | 'gone' }
  /** Something to tell the user (someone deleted what they were editing). */
  | { readonly type: 'notice'; readonly message: string };

export const LIVE_SEND_DELAY_MS = 60;
export const LIVE_VIEW_DELAY_MS = 1500;
export const LIVE_FLUSH_TIMEOUT_MS = 12_000;
export const LIVE_PRESENCE_SEND_MS = 66;
export const LIVE_RETRY_FIRST_MS = 1000;
export const LIVE_RETRY_MAX_MS = 30_000;
/** How long a post may hold back the next batch (see `straggler`). */
export const LIVE_STRAGGLER_MS = 3000;
/** Room for the batch envelope around the ops. */
const BATCH_HEADROOM = 64 * 1024;
const MAX_BATCH_BYTES = LIVE_MAX_BATCH_BYTES - BATCH_HEADROOM;

const DEFAULT_TIMERS: LiveTimers = {
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
};

const ID_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';

function randomId(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  let s = '';
  for (const b of bytes) s += ID_ALPHABET[b & 63];
  return s;
}

function defaultSanitise(raw: unknown): WBElement | null {
  return sanitizeElements([raw])[0] ?? null;
}

function elementsOf(data: unknown): unknown[] {
  const doc = typeof data === 'object' && data !== null ? (data as { document?: unknown }).document : undefined;
  const els = typeof doc === 'object' && doc !== null ? (doc as { elements?: unknown }).elements : undefined;
  return Array.isArray(els) ? els : [];
}

function assetOf(v: unknown): string | null {
  const id = typeof v === 'object' && v !== null ? (v as { assetId?: unknown }).assetId : undefined;
  return typeof id === 'string' && id !== '' ? id : null;
}

interface Inflight {
  readonly id: string;
  readonly epoch: string;
  readonly ops: readonly LiveOp[];
  readonly assetIds: readonly string[];
  /** Sequence number from the POST answer, once it came. */
  answered: number | null;
  /** A POST of it is out. */
  posting: boolean;
  /** Nothing was held back from it (no growth after a 413, nothing too large): its success ends 'toolarge'. */
  readonly whole: boolean;
}

/** The 'set' that turns `from` into `to` (same id), or null when they are equal. */
function patchBetween(from: WBElement, to: WBElement): RemoteChange | null {
  const props: Record<string, unknown> = {};
  const unset: string[] = [];
  const fr = from as unknown as Record<string, unknown>;
  const tr = to as unknown as Record<string, unknown>;
  for (const k of Object.keys(tr)) if (k !== 'id' && !same(fr[k], tr[k])) props[k] = tr[k];
  for (const k of Object.keys(fr)) if (!(k in tr)) unset.push(k);
  if (Object.keys(props).length === 0 && unset.length === 0) return null;
  return unset.length > 0 ? { t: 'set', id: to.id, props, unset } : { t: 'set', id: to.id, props };
}

interface ViewCache {
  raw: LiveElement;
  view: WBElement | null;
}

type Listener = (event: LiveSyncEvent) => void;
type Sequenced = Extract<LiveEvent, { type: 'ops' | 'ack' | 'saved' }>;

export class LiveSync {
  private readonly opts: LiveSyncOptions;
  private readonly store: LiveStore;
  private readonly timers: LiveTimers;
  private readonly now: () => number;
  private readonly random: () => number;
  private readonly newId: () => string;
  private readonly sanitise: (raw: unknown) => WBElement | null;
  private readonly listeners = new Set<Listener>();
  private readonly unsubscribe: () => void;

  /** This tab's id in the room. */
  peer: string;
  /**
   * The peer's key from the last hello (protocol-live.ts PEER KEYS): sent with
   * every post and with a reconnect, so this tab can take its own peer back.
   * In memory only; null until the first hello and after taking a new peer id.
   */
  private peerKey: string | null = null;

  // ---- the model
  private shadow: LiveDoc;
  private epoch: string;
  private seq: number;
  private inflight: Inflight | null = null;
  private base: readonly WBElement[] = [];
  private readonly views = new Map<string, ViewCache>();
  private readonly tombstones = new Set<string>();
  /** Busy ids with remote changes waiting for the gesture to end. */
  private readonly deferred = new Set<string>();
  /** Own batches acked but not yet covered by a 'saved' event. */
  private ownUnsaved: { seq: number; ops: readonly LiveOp[] }[] = [];
  private savedSeq = 0;
  private lastOwnSeq = 0;

  // ---- local bookkeeping
  private applying = false;
  /** The store's elements as of its last notification (to see what a refit changed). */
  private seen: readonly WBElement[];
  private reconcileQueued = false;
  private dirtyCache: { store: readonly WBElement[]; base: readonly WBElement[]; value: boolean } | null = null;
  /** After a 413: only deletions and shrinking changes are sent until the next local change. */
  private growthHeld = false;
  /** After a refused batch (other than 413): nothing is sent until the next local change. */
  private heldUntilChange = false;
  /** Elements too large to send, by the version that was too large. */
  private readonly oversize = new Map<string, WBElement>();

  // ---- files
  private readonly knownAssets: Set<string>;
  private readonly rejectedAssets = new Map<string, string>();
  /** The files the store's elements reference, by the element list they were read from. */
  private referencedCache: { store: readonly WBElement[]; ids: readonly string[] } | null = null;
  /** The referenced files as of the last local change (a change of them is worth another try at the quota). */
  private referencedKey = '';
  private readonly downloading = new Set<string>();
  private readonly awaitingAssets = new Set<string>();
  /** Passing download failures in a row, per file, and the retries waiting. */
  private readonly downloadFailures = new Map<string, number>();
  private readonly downloadRetries = new Map<string, unknown>();
  private uploading = false;
  /** Files being downloaded that the room reported meanwhile. */
  private readonly arrived = new Set<string>();
  /**
   * A batch seen acked on the stream while a post of it is still out: a repeated one, or one the browser sends again
   * because its connection broke. The server knows a peer's newest batch only: were another sent first, the late one
   * would be applied again, over what was changed since.
   */
  private straggler: Inflight | null = null;
  private stragglerTimer: unknown = null;

  // ---- connection
  private conn: LiveConnection | null = null;
  private connGen = 0;
  /** hello seen on the current stream, not resyncing: posts may go out. */
  private connected = false;
  private resyncing: { buffer: Sequenced[] } | null = null;
  private streamFailures = 0;
  private postFailures = 0;
  private uploadFailures = 0;
  private reconnectTimer: unknown = null;
  private sendTimer: unknown = null;
  private retryTimer: unknown = null;
  private posting: Promise<void> | null = null;

  // ---- status
  private blocked: 'signedout' | 'gone' | null = null;
  private problem: 'retrying' | 'toolarge' | 'failed' | null = null;
  private detail = '';
  private readOnly = false;
  private paused = false;
  private disposed = false;
  private lastStatus: SyncStatus = 'saved';
  private waiters: (() => void)[] = [];

  // ---- people
  private readonly peerMap = new Map<string, LivePeerState>();
  private me: LivePeer | null = null;
  private presenceWanted: { cursor: readonly [number, number] | null; selection: readonly string[] } | null = null;
  private presenceSent = '';
  private presenceAt = -Infinity;
  private presenceTimer: unknown = null;

  // ---- view
  private viewTimer: unknown = null;
  private viewDirty = false;

  constructor(options: LiveSyncOptions) {
    this.opts = options;
    this.store = options.store;
    this.timers = options.timers ?? DEFAULT_TIMERS;
    this.now = options.now ?? (() => Date.now());
    this.random = options.random ?? Math.random;
    this.newId = options.newId ?? randomId;
    this.sanitise = options.sanitise ?? defaultSanitise;
    this.peer = options.peer ?? this.newId();
    const live = options.initial.live;
    this.epoch = live?.epoch ?? '';
    this.seq = live?.seq ?? 0;
    this.shadow = docFrom(elementsOf(options.initial.data));
    this.knownAssets = new Set(options.initial.assets.map((a) => a.id));
    this.seen = this.store.elements;
    // base = the server's board, sharing the store's objects where they are equal.
    const local = indexById(this.store.elements);
    const base: WBElement[] = [];
    for (const id of this.shadow.order) {
      const i = local.get(id);
      const v = this.view(id, this.shadow.els.get(id)!, undefined, i === undefined ? undefined : this.store.elements[i]);
      if (v) base.push(v);
    }
    this.base = base;
    this.referencedKey = this.referencedFiles().join(',');
    this.unsubscribe = this.store.subscribe((kinds) => this.storeChanged(kinds));
    this.reconcile();
    this.connect();
  }

  // ================================================================ surface

  get status(): SyncStatus {
    if (this.blocked) return this.blocked;
    if (!this.canEdit) return this.problem === 'retrying' ? 'retrying' : 'saved';
    if (this.readOnly) return this.unsaved ? 'failed' : 'saved';
    return this.problem ?? (this.unsaved ? 'saving' : 'saved');
  }

  /** Why the status is not 'saved' / 'saving' ('' when there is nothing to say). */
  get message(): string {
    if (this.readOnly && this.canEdit && !this.blocked) return this.unsaved ? 'You can only view this board now. Your latest changes are not saved.' : '';
    return this.detail;
  }

  /** True while there are changes the room has not stored. */
  get unsaved(): boolean {
    if (!this.canEdit) return false;
    return this.dirty || this.inflight !== null || this.lastOwnSeq > this.savedSeq || this.heldFiles().length > 0;
  }

  /** True when nothing of the user's would be lost by throwing this tab away (the camera is per person). */
  get onlyViewChanged(): boolean {
    return !this.unsaved;
  }

  get canEdit(): boolean {
    return this.opts.canEdit;
  }

  /** False after the server said this person may only look (a 403, or a role change). */
  get mayEdit(): boolean {
    return this.canEdit && !this.readOnly;
  }

  /** Everyone else in the room, by peer id. */
  get peers(): ReadonlyMap<string, LivePeerState> {
    return this.peerMap;
  }

  /** This tab as the room sees it (after the first hello). */
  get you(): LivePeer | null {
    return this.me;
  }

  /** Where the room's stream stands (for tests and diagnostics). */
  get position(): { readonly epoch: string; readonly seq: number; readonly saved: number } {
    return { epoch: this.epoch, seq: this.seq, saved: this.savedSeq };
  }

  /** True while the stream is up and synchronised. */
  get live(): boolean {
    return this.connected;
  }

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** The user changed something (LiveSync also watches the store itself). */
  markDirty(): void {
    this.localChange();
  }

  /** Send now. Resolves true once the room has stored everything this tab changed. */
  async flush(): Promise<boolean> {
    this.saveViewNow();
    if (!this.canEdit || this.disposed) return !this.unsaved;
    // An explicit save is worth another try at what a full quota refused.
    this.growthHeld = false;
    this.forgetQuota();
    if (this.problem === 'toolarge' && this.oversize.size === 0 && !this.fileRefused()) this.problem = null;
    this.clearTimer('sendTimer');
    this.run();
    const deadline = this.now() + (this.opts.flushTimeout ?? LIVE_FLUSH_TIMEOUT_MS);
    for (;;) {
      if (!this.unsaved) return true;
      if (this.blocked || this.paused || this.readOnly || this.problem === 'toolarge' || this.problem === 'failed') return false;
      const left = deadline - this.now();
      if (left <= 0) return false;
      await this.nextChange(left);
      if (this.disposed) return !this.unsaved;
      if (!this.inflight && this.sendTimer === null) this.run();
    }
  }

  /** Stop sending. Resolves when the post in flight (if any) is over. */
  pause(): Promise<void> {
    this.paused = true;
    this.clearTimer('sendTimer');
    return this.posting ?? Promise.resolve();
  }

  /** After pause(), or after signing in again. */
  resume(): void {
    if (this.disposed) return;
    this.paused = false;
    if (this.blocked === 'signedout') {
      this.blocked = null;
      this.detail = '';
    }
    if (this.problem === 'retrying') this.problem = null;
    this.streamFailures = 0;
    this.postFailures = 0;
    this.emitStatus();
    if (!this.conn && !this.blocked) {
      this.clearTimer('reconnectTimer');
      this.connect();
    } else if (this.connected) {
      this.kick();
    }
  }

  /** The session ended (noticed by another request). */
  signedOut(): void {
    if (this.blocked || this.disposed) return;
    this.blocked = 'signedout';
    this.detail = 'Your session has ended. Sign in again.';
    this.closeStream();
    this.clearTimer('sendTimer');
    this.clearTimer('retryTimer');
    this.emitStatus();
  }

  /** Where this person's pointer is (world coordinates, null when it left the board) and what they selected. */
  setPresence(cursor: readonly [number, number] | null, selection: readonly string[]): void {
    this.presenceWanted = { cursor, selection: selection.slice(0, LIVE_MAX_SELECTION) };
    this.schedulePresence();
  }

  /**
   * This file came from the server (a download outside the engine, such as
   * liveboard.ts's retry of the files a page could not get when it opened):
   * the room has it, so it is not this tab's to upload. Without it a file
   * another person added (which comes with no 'asset' event when it was stored
   * before the batch naming it) counts as unsaved and is sent back.
   */
  serverHas(assetId: string): void {
    if (this.disposed || this.knownAssets.has(assetId)) return;
    this.knownAssets.add(assetId);
    this.emitStatus();
  }

  /** Ends the stream and every timer; the object is unusable afterwards. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.unsubscribe();
    this.closeStream();
    for (const t of ['sendTimer', 'retryTimer', 'stragglerTimer', 'reconnectTimer', 'presenceTimer', 'viewTimer'] as const) this.clearTimer(t);
    for (const t of this.downloadRetries.values()) this.timers.clearTimeout(t);
    this.downloadRetries.clear();
    this.wake();
  }

  // ================================================================ store side

  private storeChanged(kinds: ReadonlySet<string>): void {
    if (this.applying || this.disposed) return;
    if (kinds.has('measure')) this.absorbMeasure();
    this.seen = this.store.elements;
    if (kinds.has('elements')) this.localChange();
    if (this.deferred.size > 0) {
      const busy = this.busyIds();
      for (const id of this.deferred) {
        if (!busy.has(id)) {
          this.queueReconcile();
          break;
        }
      }
    }
    if (kinds.has('camera') || kinds.has('prefs') || kinds.has('theme')) this.viewChanged();
  }

  private localChange(): void {
    if (!this.canEdit || this.disposed) return;
    this.growthHeld = false;
    const key = this.referencedFiles().join(',');
    if (key !== this.referencedKey) {
      // Other files now (one deleted makes room, one added is new): another try at what the quota refused.
      this.referencedKey = key;
      this.forgetQuota();
    }
    if (this.heldUntilChange) {
      this.heldUntilChange = false;
      if (this.problem === 'failed') this.problem = null;
    }
    this.schedule(this.opts.delay?.() ?? LIVE_SEND_DELAY_MS);
    this.emitStatus();
  }

  /** A refit changed derived sizes: fold them into base, so they are never sent. */
  private absorbMeasure(): void {
    const prev = this.seen;
    const cur = this.store.elements;
    if (prev === cur) return;
    const pairs: [WBElement, WBElement][] = [];
    if (prev.length === cur.length) {
      for (let i = 0; i < cur.length; i++) if (prev[i] !== cur[i] && prev[i].id === cur[i].id) pairs.push([prev[i], cur[i]]);
    } else {
      const before = indexById(prev);
      for (const c of cur) {
        const i = before.get(c.id);
        if (i !== undefined && prev[i] !== c) pairs.push([prev[i], c]);
      }
    }
    if (pairs.length === 0) return;
    const at = indexById(this.base);
    let next: WBElement[] | null = null;
    for (const [p, c] of pairs) {
      const i = at.get(c.id);
      if (i === undefined) continue;
      const b = this.base[i];
      let nb: WBElement;
      if (b === p) nb = c;
      else {
        const f = changedFields(p, c, false);
        if (f === null || f === 'type') continue;
        nb = overlay(b, c, f);
      }
      if (nb === b) continue;
      (next ??= this.base.slice())[i] = nb;
      const v = this.views.get(c.id);
      if (v && v.view === b) v.view = nb;
    }
    if (next) this.base = next;
  }

  private busyIds(): Set<string> {
    const s = new Set<string>();
    const store = this.store;
    if (store.editingId !== null) s.add(store.editingId);
    if (store.hasUncommitted) {
      for (const id of store.selection) s.add(id);
      for (const id of store.overlay.erasing) s.add(id);
    }
    return s;
  }

  private get dirty(): boolean {
    if (!this.canEdit) return false;
    const els = this.store.elements;
    const c = this.dirtyCache;
    if (c && c.store === els && c.base === this.base) return c.value;
    let value: boolean;
    if (els.length === this.base.length && els.every((el, i) => el === this.base[i])) value = false;
    else value = !isEmpty(diffLists(this.base, els));
    this.dirtyCache = { store: els, base: this.base, value };
    return value;
  }

  /** The canonical local view of a raw server element (cached per id and raw object). */
  private view(id: string, raw: LiveElement, base?: WBElement, local?: WBElement): WBElement | null {
    const c = this.views.get(id);
    if (c && c.raw === raw) return c.view;
    let v = this.sanitise(raw);
    if (v && v.id !== id) v = null;
    if (v) {
      if (c?.view && same(v, c.view)) v = c.view;
      else if (base && same(v, base)) v = base;
      else if (local && same(v, local)) v = local;
    }
    this.views.set(id, { raw, view: v });
    return v;
  }

  /** shadow with the batch in flight applied. */
  private optimistic(): LiveDoc {
    if (!this.inflight) return this.shadow;
    const doc: LiveDoc = { els: new Map(this.shadow.els), order: this.shadow.order.slice() };
    applyOps(doc, this.inflight.ops);
    return doc;
  }

  private queueReconcile(): void {
    if (this.reconcileQueued) return;
    this.reconcileQueued = true;
    queueMicrotask(() => {
      if (!this.reconcileQueued || this.disposed) return;
      this.reconcile();
      this.afterRemote();
    });
  }

  /**
   * Brings the store to shadow + inflight + the unsent local changes, and
   * base to shadow + inflight. `forced` adds changes that count as the user's
   * even though base already has them (a refused batch, own work a new epoch
   * may have lost). `sent` are busy ids whose current values just went out.
   */
  private reconcile(forced?: LocalChanges, sent?: ReadonlySet<string>): void {
    this.reconcileQueued = false;
    const store = this.store;
    const S = store.elements;
    const oldBase = this.base;
    const oldAt = indexById(oldBase);
    const U = this.canEdit ? diffLists(oldBase, S, (id) => store.selection.has(id)) : emptyChanges();
    if (forced) mergeChanges(U, forced);
    const O = this.optimistic();
    const busy = this.busyIds();
    const sAt = indexById(S);
    const target = new Map<string, WBElement>();
    const next = new Map<string, WBElement>();
    const gone: string[] = [];
    /** Changes only undo snapshots see (elements the user deleted and has not sent yet). */
    const history: RemoteChange[] = [];
    this.deferred.clear();

    for (const id of O.order) {
      const raw = O.els.get(id);
      if (!raw) continue;
      const li = oldAt.get(id);
      const l = li === undefined ? undefined : oldBase[li];
      const si = sAt.get(id);
      const s = si === undefined ? undefined : S[si];
      const o = this.view(id, raw, l, s);
      if (!o) continue;
      if (U.dels.has(id)) {
        // Deleted here, not sent yet: undoing that must bring back the server's version.
        if (l && o !== l) {
          const c = patchBetween(l, o);
          if (c) history.push(c);
        }
        next.set(id, o);
        continue;
      }
      if (!s) {
        target.set(id, o);
        next.set(id, o);
        continue;
      }
      if (busy.has(id) && !U.news.has(id)) {
        target.set(id, s);
        let keep = sent?.has(id) ? s : (l ?? o);
        const f = forced?.fields.get(id);
        if (f && keep !== o) keep = overlay(keep, o, f);
        next.set(id, keep);
        if (o !== keep) this.deferred.add(id);
        continue;
      }
      if (U.replace.has(id) || U.news.has(id)) {
        target.set(id, s);
        next.set(id, o);
        continue;
      }
      const f = U.fields.get(id);
      if (f) {
        target.set(id, overlay(o, s, f));
        next.set(id, o);
        continue;
      }
      if (o === l) {
        // Unchanged on the server: whatever the store holds stays (a refit, say).
        target.set(id, s);
        next.set(id, s);
        continue;
      }
      target.set(id, o);
      next.set(id, o);
    }
    for (const s of S) {
      const id = s.id;
      if (target.has(id) || next.has(id)) continue;
      if (U.news.has(id) && !this.tombstones.has(id)) {
        target.set(id, s);
        continue;
      }
      // In the store but not on the server: deleted by someone else (delete wins), or unreadable there.
      if (oldAt.has(id)) gone.push(id);
    }
    // Deleted by someone else after this tab deleted it too: also out of every undo snapshot
    // (not when it is this tab's own deletion that just went out).
    const sending = new Set<string>();
    for (const op of this.inflight?.ops ?? []) if (op.t === 'del') sending.add(op.id);
    for (const id of U.dels) {
      if (O.els.has(id) || !oldAt.has(id) || sending.has(id)) continue;
      history.push({ t: 'del', id });
      gone.push(id);
    }
    for (const id of [...this.views.keys()]) if (!O.els.has(id)) this.views.delete(id);

    // Order: the server's, with the local new and moved elements placed again.
    const order: string[] = [];
    for (const id of O.order) if (target.has(id)) order.push(id);
    const lift: string[] = [];
    const lifted = new Set<string>();
    for (const s of S) {
      const id = s.id;
      if (lifted.has(id) || !target.has(id) || !(U.news.has(id) || U.moved.has(id))) continue;
      lifted.add(id);
      lift.push(id);
    }
    const anchorOf = (id: string): string | null => {
      for (let j = (sAt.get(id) ?? 0) - 1; j >= 0; j--) {
        const below = S[j].id;
        if (below !== id && target.has(below)) return below;
      }
      return null;
    };
    const finalOrder = placeAbove(order, lift, anchorOf);
    // The same with the elements deleted here but not yet on the server in their places: undo
    // snapshots still hold those, and what the others add next to them must land where it is there.
    const pending: string[] = [];
    for (const id of O.order) if (U.dels.has(id) && !target.has(id)) pending.push(id);
    let fullOrder = finalOrder;
    const isPending = new Set(pending);
    if (pending.length > 0) {
      const oAt = new Map<string, number>();
      O.order.forEach((id, i) => oAt.set(id, i));
      fullOrder = placeAbove(finalOrder, pending, (id) => {
        for (let j = (oAt.get(id) ?? 0) - 1; j >= 0; j--) {
          const below = O.order[j];
          if (target.has(below) || isPending.has(below)) return below;
        }
        return null;
      });
    }

    // Where those stood before (above the element below them in the old base), to see what the server moved.
    const pendingBelow = (id: string, has: (id: string) => boolean): string | null => {
      for (let j = (oldAt.get(id) ?? 0) - 1; j >= 0; j--) {
        const below = oldBase[j].id;
        if (below !== id && has(below)) return below;
      }
      return null;
    };
    const remoteIds = this.applyTarget(S, target, fullOrder, pending, pendingBelow, history);

    // The store's own objects where base meant "the same as the store".
    const S2 = store.elements;
    const at2 = indexById(S2);
    for (const [id, v] of next) {
      if (target.get(id) !== v) continue;
      const i = at2.get(id);
      const real = i === undefined ? undefined : S2[i];
      if (!real || real === v) continue;
      next.set(id, real);
      const c = this.views.get(id);
      if (c && c.view === v) c.view = real;
    }
    const base: WBElement[] = [];
    for (const id of O.order) {
      const v = next.get(id);
      if (v) base.push(v);
    }
    this.base = base;
    this.seen = store.elements;

    if (gone.length > 0) {
      for (const id of gone) this.tombstones.add(id);
      if (gone.some((id) => busy.has(id))) this.emit({ type: 'notice', message: 'Someone else deleted something you were working on.' });
    }
    if (remoteIds.length > 0) {
      this.downloadReferenced(remoteIds);
      this.emit({ type: 'remote', ids: remoteIds });
    }
  }

  /** Applies the difference between the store and the target as remote changes; returns the ids it touched. */
  private applyTarget(
    S: readonly WBElement[],
    target: ReadonlyMap<string, WBElement>,
    fullOrder: readonly string[],
    pending: readonly string[],
    pendingBelow: (id: string, has: (id: string) => boolean) => string | null,
    history: readonly RemoteChange[],
  ): string[] {
    const changes: RemoteChange[] = [...history];
    const touched: string[] = [];
    const sAt = indexById(S);
    const seen = new Set<string>();
    for (const s of S) {
      if (seen.has(s.id)) continue;
      seen.add(s.id);
      if (!target.has(s.id)) {
        changes.push({ t: 'del', id: s.id });
        touched.push(s.id);
      }
    }
    for (const [id, t] of target) {
      const i = sAt.get(id);
      if (i === undefined) continue;
      const s = S[i];
      if (s === t) continue;
      if (s.type !== t.type) changes.push({ t: 'put', el: t });
      else {
        const c = patchBetween(s, t);
        if (c) changes.push(c);
      }
      touched.push(id);
    }
    const current: string[] = [];
    const inCurrent = new Set<string>();
    for (const s of S) {
      if (!target.has(s.id) || inCurrent.has(s.id)) continue;
      inCurrent.add(s.id);
      current.push(s.id);
    }
    // The elements deleted here but not sent yet count too, where they stood: the undo
    // snapshots that hold them must see what the server moved around them.
    const isPending = new Set(pending);
    const inFull = (id: string): boolean => inCurrent.has(id) || isPending.has(id);
    const currentFull = pending.length > 0 ? placeAbove(current, pending, (id) => pendingBelow(id, inFull)) : current;
    const moved = movedIds(
      currentFull,
      fullOrder.filter(inFull),
    );
    // Anchors come from fullOrder (the final order plus those elements); with `order`, a list
    // that lacks the anchor uses the nearest element below it that it has.
    for (let i = 0; i < fullOrder.length; i++) {
      const id = fullOrder[i];
      const after = i > 0 ? fullOrder[i - 1] : null;
      if (!target.has(id)) {
        if (isPending.has(id) && moved.has(id)) changes.push({ t: 'move', id, after, order: fullOrder });
        continue;
      }
      if (!inCurrent.has(id)) {
        changes.push({ t: 'put', el: target.get(id)!, after, order: fullOrder });
        touched.push(id);
      } else if (moved.has(id)) changes.push({ t: 'move', id, after, order: fullOrder });
    }
    if (changes.length === 0) return [];
    this.applying = true;
    try {
      this.store.applyRemote(changes);
      // A safety net: the store's order must be exactly the target's.
      const els = this.store.elements;
      const finalOrder = fullOrder.filter((id) => target.has(id));
      let ok = els.length === finalOrder.length;
      for (let i = 0; ok && i < els.length; i++) ok = els[i].id === finalOrder[i];
      if (!ok) this.store.applyRemote([{ t: 'order', ids: finalOrder }]);
    } finally {
      this.applying = false;
    }
    this.dirtyCache = null;
    return touched;
  }

  // ================================================================ sending

  private canSend(): boolean {
    return (
      this.canEdit &&
      !this.readOnly &&
      !this.blocked &&
      !this.paused &&
      !this.disposed &&
      !this.heldUntilChange &&
      this.connected &&
      this.inflight === null &&
      this.straggler === null &&
      !this.uploading
    );
  }

  private schedule(delay: number): void {
    if (this.sendTimer !== null || !this.canEdit || this.disposed) return;
    this.sendTimer = this.timers.setTimeout(() => {
      this.sendTimer = null;
      this.run();
    }, delay);
  }

  /** Sends now if there is something to send and nothing in the way. */
  private kick(): void {
    if (this.sendTimer !== null) return;
    this.schedule(0);
  }

  /** One step of the send loop: diff, upload files, post one batch. */
  private run(): void {
    if (!this.canSend()) return;
    if (this.reconcileQueued) this.reconcile();
    const S = this.store.elements;
    const U = diffLists(this.base, S, (id) => this.store.selection.has(id));
    // Files the room lacks, also of elements it has (refused before, or a board that was saved whole until now).
    const unsent = this.unsentFiles();
    if (isEmpty(U)) {
      if (unsent.length > 0) void this.uploadThenRun(unsent);
      else this.emitStatus();
      return;
    }
    const known = (id: string): boolean => this.shadow.els.has(id);
    const skip = (id: string): boolean => {
      const big = this.oversize.get(id);
      if (big !== undefined) {
        const i = indexById(S).get(id);
        if (i !== undefined && S[i] === big) return true;
        this.oversize.delete(id);
      }
      return U.news.has(id) && this.tombstones.has(id);
    };
    let ops = buildOps(U, S, known, skip);
    // Elements too large for any batch stay on this device.
    let tooBig = false;
    for (const op of ops) {
      const size = utf8Length(JSON.stringify(op));
      if (size <= MAX_BATCH_BYTES) continue;
      const id = op.t === 'put' ? (op.el['id'] as string) : op.id;
      const i = indexById(S).get(id);
      if (i !== undefined) this.oversize.set(id, S[i]);
      tooBig = true;
    }
    if (tooBig) {
      ops = buildOps(U, S, known, skip);
      this.problem = 'toolarge';
      this.detail = 'Something on this board is too large to share. It stays on this device.';
    }
    if (this.growthHeld) ops = ops.filter((op) => !this.grows(op));
    if (ops.length === 0) {
      this.emitStatus();
      return;
    }
    // At most LIVE_MAX_OPS and the byte limit per batch; the rest goes in the next one.
    let bytes = 0;
    let cut = 0;
    while (cut < ops.length && cut < LIVE_MAX_OPS) {
      const size = utf8Length(JSON.stringify(ops[cut])) + 1;
      if (cut > 0 && bytes + size > MAX_BATCH_BYTES) break;
      bytes += size;
      cut++;
    }
    ops = ops.slice(0, cut);
    const assetIds = new Set<string>();
    for (const op of ops) {
      const a = op.t === 'put' ? assetOf(op.el) : op.t === 'set' ? assetOf(op.props) : null;
      if (a) assetIds.add(a);
    }
    const upload = [...new Set([...unsent, ...[...assetIds].filter((a) => !this.knownAssets.has(a) && !this.rejectedAssets.has(a) && this.opts.assets?.get(a))])];
    if (upload.length > 0) {
      void this.uploadThenRun(upload);
      return;
    }
    const batch: Inflight = {
      id: this.newId(),
      epoch: this.epoch,
      ops,
      assetIds: [...assetIds],
      answered: null,
      posting: false,
      whole: !this.growthHeld && !tooBig,
    };
    this.inflight = batch;
    const sent = new Set<string>();
    const busy = this.busyIds();
    for (const op of ops) {
      const id = op.t === 'put' ? (op.el['id'] as string) : op.id;
      if (busy.has(id)) sent.add(id);
    }
    this.reconcile(undefined, sent);
    this.post(batch);
    this.emitStatus();
  }

  /** True when the op makes the board bigger (what a full quota refuses). */
  private grows(op: LiveOp): boolean {
    if (op.t === 'del' || op.t === 'move') return false;
    if (op.t === 'put') {
      const old = this.shadow.els.get(op.el['id'] as string);
      return !old || utf8Length(JSON.stringify(op.el)) > utf8Length(JSON.stringify(old));
    }
    const old = this.shadow.els.get(op.id) as Record<string, unknown> | undefined;
    if (!old) return false;
    const before: Record<string, unknown> = {};
    for (const k of Object.keys(op.props)) if (k in old) before[k] = old[k];
    let removed = 0;
    for (const k of op.unset ?? []) if (k in old) removed += utf8Length(JSON.stringify(old[k] ?? null)) + k.length;
    return utf8Length(JSON.stringify(op.props)) - removed > utf8Length(JSON.stringify(before));
  }

  private async uploadThenRun(ids: readonly string[]): Promise<void> {
    this.uploading = true;
    let retry = false;
    try {
      for (const id of ids) {
        if (this.disposed || this.paused) break;
        const asset = this.opts.assets?.get(id);
        if (!asset) continue;
        try {
          await this.opts.api.putAsset(this.opts.boardId, id, asset);
          this.knownAssets.add(id);
          this.uploadFailures = 0;
          this.recovered();
        } catch (err) {
          if (err instanceof ApiFailure && err.status === 413) {
            this.rejectedAssets.set(id, err.code);
            this.problem = 'toolarge';
            this.detail = err.code === 'quota' ? 'The board owner’s storage is full: a file on this board is not shared.' : 'A file on this board is too large to share.';
          } else if (isTransient(err)) {
            retry = true;
            this.retryLater(err, ++this.uploadFailures);
            break;
          } else {
            // (Signed out: nothing is sent until they are back, and then the file is as welcome as before.)
            if (!(err instanceof ApiFailure && err.status === 401)) this.rejectedAssets.set(id, err instanceof ApiFailure ? err.code : 'error');
            await this.failed(err);
            break;
          }
        }
      }
    } finally {
      this.uploading = false;
    }
    if (!retry && !this.disposed) this.run();
    this.emitStatus();
  }

  /** The room lacks files it was thought to have: like any other file not sent yet, but at once. */
  private uploadMissing(ids: readonly string[]): void {
    for (const id of ids) this.knownAssets.delete(id);
    const wanted = ids.filter((id) => !this.rejectedAssets.has(id) && this.opts.assets?.get(id));
    // (An upload under way is followed by a run, which takes them along.)
    if (wanted.length > 0 && !this.uploading) void this.uploadThenRun(wanted);
  }

  private post(b: Inflight): void {
    if (b.posting || this.inflight !== b) return;
    b.posting = true;
    const done: Promise<void> = (async () => {
      try {
        const ack: LiveAck = await this.opts.api.live.sendOps(
          this.opts.boardId,
          {
            id: b.id,
            peer: this.peer,
            epoch: b.epoch,
            ops: b.ops,
            ...(b.assetIds.length > 0 ? { assetIds: b.assetIds } : {}),
          },
          this.peerKey ?? '',
        );
        b.posting = false;
        this.postFailures = 0;
        this.recovered();
        this.uploadMissing(ack.missingAssets);
        if (this.inflight !== b) return;
        b.answered = ack.seq;
        // Already in shadow (it came with a reloaded board): nothing more will arrive for it.
        if (ack.seq <= this.seq && !this.resyncing) this.included(b);
      } catch (err) {
        b.posting = false;
        if (this.inflight !== b || this.disposed) return;
        await this.postFailed(b, err);
      } finally {
        if (this.straggler === b) this.stragglerOver();
        this.emitStatus();
      }
    })().finally(() => {
      // (A newer post may be out by now, see LIVE_STRAGGLER_MS.)
      if (this.posting === done) this.posting = null;
    });
    this.posting = done;
  }

  /** The batch is part of shadow already (seen in a reloaded board). */
  private included(b: Inflight): void {
    if (this.inflight !== b) return;
    this.inflight = null;
    if (b.answered !== null) this.ownBatch(b.answered, b);
    this.reconcile();
    this.afterRemote();
  }

  private stragglerOver(): void {
    this.straggler = null;
    this.clearTimer('stragglerTimer');
    this.kick();
  }

  private ownBatch(seq: number, b: Inflight): void {
    if (b.posting) {
      this.straggler = b;
      this.clearTimer('stragglerTimer');
      this.stragglerTimer = this.timers.setTimeout(() => {
        this.stragglerTimer = null;
        this.stragglerOver();
      }, LIVE_STRAGGLER_MS);
    }
    this.lastOwnSeq = Math.max(this.lastOwnSeq, seq);
    if (seq > this.savedSeq) this.ownUnsaved.push({ seq, ops: b.ops });
    if (b.whole && this.problem === 'toolarge' && this.oversize.size === 0 && !this.fileRefused()) {
      // Everything got through again (the user made room): the board fits.
      this.problem = null;
      this.detail = '';
    }
    // A repeated answer may have named files that were sent since: they are asked for again now that nothing is in flight.
    if (this.unsentFiles().length > 0) this.kick();
  }

  /** A file the store still references was refused for its size or the quota. */
  private fileRefused(): boolean {
    if (this.rejectedAssets.size === 0) return false;
    return this.referencedFiles().some((a) => this.rejectedAssets.has(a));
  }

  /** The files the store's elements reference, in order, once each. */
  private referencedFiles(): readonly string[] {
    const els = this.store.elements;
    if (this.referencedCache?.store === els) return this.referencedCache.ids;
    const ids = new Set<string>();
    for (const el of els) {
      const a = assetOf(el);
      if (a !== null) ids.add(a);
    }
    this.referencedCache = { store: els, ids: [...ids] };
    return this.referencedCache.ids;
  }

  /** Referenced files this tab holds and the room does not have (yet): leaving would lose them. */
  private heldFiles(): string[] {
    const assets = this.opts.assets;
    if (!assets) return [];
    return this.referencedFiles().filter((a) => !this.knownAssets.has(a) && assets.get(a) !== undefined);
  }

  /** The held files worth sending now (not refused). */
  private unsentFiles(): string[] {
    return this.heldFiles().filter((a) => !this.rejectedAssets.has(a));
  }

  /** Forget the files a full quota refused (the owner may have made room). */
  private forgetQuota(): void {
    for (const [id, code] of this.rejectedAssets) if (code === 'quota') this.rejectedAssets.delete(id);
  }

  /** Takes a refused batch back: its changes count as unsent again. */
  private takeBack(b: Inflight): void {
    if (this.inflight !== b) return;
    this.inflight = null;
    this.reconcile(changesOf(b.ops, (id) => this.shadow.els.has(id)));
  }

  private async postFailed(b: Inflight, err: unknown): Promise<void> {
    const status = err instanceof ApiFailure ? err.status : -1;
    const code = err instanceof ApiFailure ? err.code : '';
    if (status === 409 && (code === 'stale_epoch' || code === 'unknown_peer' || code === 'peer_taken')) {
      // The stream is not where the room is: connect again, then post it again (or merge it, in a new epoch).
      // 'peer_taken': another holder of the same link (or credential) has this peer id now: take a new one.
      if (code === 'peer_taken') this.takeNewPeer();
      this.postFailures++;
      if (this.postFailures > 3) this.retryLater(err);
      else this.restartStream();
      return;
    }
    if (status === 413) {
      this.takeBack(b);
      this.growthHeld = true;
      this.problem = 'toolarge';
      this.detail =
        code === 'quota' ? 'The board owner’s storage is full. Remove something to keep saving.' : 'The board is too large to save. Remove some content.';
      this.kick();
      return;
    }
    if (status === 403) {
      this.takeBack(b);
      this.becomeReadOnly();
      return;
    }
    if (status === 401) {
      this.blocked = 'signedout';
      this.detail = errorText(err);
      this.closeStream();
      return;
    }
    if (status === 404) {
      await this.notFound();
      return;
    }
    if (isTransient(err)) {
      this.postFailures++;
      this.retryLater(err);
      return;
    }
    console.error('Sending live changes failed', err);
    this.takeBack(b);
    this.problem = 'failed';
    this.detail = errorText(err);
    this.heldUntilChange = true;
  }

  /** A request got through: a 'retrying' left by a failed post or upload is over (while the stream is up). */
  private recovered(): void {
    if (this.problem === 'retrying' && this.connected) {
      this.problem = null;
      this.detail = '';
    }
  }

  private retryLater(err: unknown, failures = this.postFailures): void {
    this.problem = 'retrying';
    this.detail = errorText(err);
    const delay = this.backoff(failures);
    this.clearTimer('retryTimer');
    this.retryTimer = this.timers.setTimeout(() => {
      this.retryTimer = null;
      if (this.inflight && !this.inflight.posting && this.connected && !this.blocked && !this.paused) this.post(this.inflight);
      else {
        // What failed got through meanwhile (its ack came on the stream): nothing is left to retry.
        if (!this.inflight) this.recovered();
        this.kick();
        this.emitStatus();
      }
    }, delay);
  }

  private backoff(n: number): number {
    return Math.min(LIVE_RETRY_MAX_MS, LIVE_RETRY_FIRST_MS * 2 ** Math.max(0, n - 1)) * (0.75 + this.random() * 0.5);
  }

  private becomeReadOnly(): void {
    if (this.readOnly) return;
    this.readOnly = true;
    this.clearTimer('sendTimer');
    this.emit({ type: 'access', change: 'role' });
  }

  private async notFound(): Promise<void> {
    let same = true;
    if (this.opts.verifyUser) {
      try {
        same = await this.opts.verifyUser();
      } catch (err) {
        this.retryLater(err);
        return;
      }
    }
    this.closeStream();
    if (same) {
      this.blocked = 'gone';
      this.detail = 'This board no longer exists on the server, or you no longer have access to it.';
      this.emit({ type: 'access', change: 'gone' });
    } else {
      this.blocked = 'signedout';
      this.detail = 'You are no longer signed in to this account.';
    }
    this.emitStatus();
  }

  /** After the stream's 'access gone': gone when the same user is still signed in, else signed out. */
  private async accessEnded(): Promise<void> {
    let same = true;
    if (this.opts.verifyUser) {
      try {
        same = await this.opts.verifyUser();
      } catch (err) {
        // Cannot ask now: connecting again tells (401 signed out, 403 or 404 gone).
        if (!this.disposed && !this.blocked) {
          this.onClose({ kind: 'failed', error: err instanceof ApiFailure ? err : new ApiFailure(0, 'network', 'Cannot reach the server.') });
        }
        return;
      }
    }
    if (this.disposed || this.blocked) return;
    if (same) {
      this.blocked = 'gone';
      this.detail = 'You no longer have access to this board.';
      this.emit({ type: 'access', change: 'gone' });
    } else {
      this.blocked = 'signedout';
      this.detail = 'You are no longer signed in to this account.';
    }
    this.emitStatus();
  }

  private async failed(err: unknown): Promise<void> {
    const status = err instanceof ApiFailure ? err.status : -1;
    if (status === 401) {
      this.blocked = 'signedout';
      this.detail = errorText(err);
      this.closeStream();
    } else if (status === 404) {
      await this.notFound();
    } else if (status === 403) {
      this.becomeReadOnly();
    } else {
      this.problem = 'failed';
      this.detail = errorText(err);
    }
  }

  // ================================================================ stream

  private connect(): void {
    if (this.conn || this.disposed || this.blocked) return;
    this.clearTimer('reconnectTimer');
    const gen = ++this.connGen;
    this.connected = false;
    this.resyncing = null;
    this.conn = this.opts.api.live.connect(this.opts.boardId, {
      peer: this.peer,
      epoch: this.epoch,
      seq: this.seq,
      ...(this.peerKey !== null ? { key: this.peerKey } : {}),
      onEvent: (e) => {
        if (gen === this.connGen && !this.disposed) this.onEvent(e);
      },
      onClose: (r) => {
        if (gen === this.connGen && !this.disposed) this.onClose(r);
      },
    });
  }

  private closeStream(): void {
    this.connGen++;
    this.connected = false;
    this.resyncing = null;
    const c = this.conn;
    this.conn = null;
    c?.close();
    this.clearTimer('reconnectTimer');
  }

  /** Ends the stream and connects again at once (with where shadow stands). */
  private restartStream(): void {
    if (this.disposed || this.blocked) return;
    this.closeStream();
    this.connect();
  }

  private onClose(reason: LiveCloseReason): void {
    this.conn = null;
    this.connected = false;
    this.resyncing = null;
    if (this.blocked || reason.kind === 'aborted') return;
    let delay: number;
    if (reason.kind === 'ended') {
      // 'bye' (a restart, a replaced stream): back at once, then slower if it keeps happening.
      delay = this.streamFailures === 0 ? 50 + this.random() * 250 : this.backoff(this.streamFailures);
      if (this.streamFailures > 0) this.setRetrying('The live connection was lost. Reconnecting.');
    } else {
      const err = reason.error;
      if (err.status === 401) {
        this.blocked = 'signedout';
        this.detail = errorText(err);
        this.emitStatus();
        return;
      }
      if (err.status === 404) {
        void this.notFound();
        return;
      }
      if (err.status === 403) {
        this.blocked = 'gone';
        this.detail = 'You no longer have access to this board.';
        this.emit({ type: 'access', change: 'gone' });
        this.emitStatus();
        return;
      }
      if (err.status === 409 && err.code === 'peer_taken') this.takeNewPeer();
      delay = this.backoff(this.streamFailures + 1);
      this.setRetrying(errorText(err));
    }
    this.streamFailures++;
    this.clearTimer('reconnectTimer');
    this.reconnectTimer = this.timers.setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, delay);
  }

  private setRetrying(message: string): void {
    if (this.problem !== 'toolarge' && this.problem !== 'failed') {
      this.problem = 'retrying';
      this.detail = message;
    }
    this.emitStatus();
  }

  private onEvent(e: LiveEvent): void {
    switch (e.type) {
      case 'hello':
        this.onHello(e);
        return;
      case 'ops':
      case 'ack':
      case 'saved':
        if (this.resyncing) this.resyncing.buffer.push(e);
        else if (this.ordered(e)) this.queueReconcile();
        return;
      case 'asset':
        this.knownAssets.add(e.id);
        // (A download under way may have asked too early.)
        if (this.downloading.has(e.id)) this.arrived.add(e.id);
        if (this.awaitingAssets.delete(e.id) || this.referenced(e.id)) this.download(e.id);
        return;
      case 'join':
        if (e.peer.peer !== this.peer) {
          this.peerMap.set(e.peer.peer, { info: e.peer, cursor: null, selection: [] });
          this.emit({ type: 'peers' });
        }
        return;
      case 'leave':
        if (this.peerMap.delete(e.peer)) this.emit({ type: 'peers' });
        return;
      case 'presence': {
        const p = this.peerMap.get(e.peer);
        if (!p) return;
        this.peerMap.set(e.peer, { info: p.info, cursor: e.cursor, selection: e.selection });
        this.emit({ type: 'presence', peer: e.peer });
        return;
      }
      case 'meta':
        this.emit({ type: 'meta', name: e.name });
        return;
      case 'access':
        if (e.change === 'gone') {
          // The server says so as well when this person's session ended (signed out in another tab):
          // that is not the board gone, and signing in again goes on with it.
          this.closeStream();
          void this.accessEnded();
        } else {
          // The stream ends next; the hello of the next one says what this person may do now.
          this.emit({ type: 'access', change: 'role' });
        }
        return;
      case 'bye':
        return;
    }
  }

  /** The peer id is someone else's now: a new id, and no key until its hello. */
  private takeNewPeer(): void {
    this.peer = this.newId();
    this.peerKey = null;
  }

  private onHello(e: Extract<LiveEvent, { type: 'hello' }>): void {
    this.peerKey = e.key;
    this.me = e.you;
    this.peerMap.clear();
    for (const p of e.peers) if (p.peer !== this.peer) this.peerMap.set(p.peer, { info: p, cursor: null, selection: [] });
    this.emit({ type: 'peers' });
    if (this.canEdit) {
      if (!e.you.canEdit) this.becomeReadOnly();
      else if (this.readOnly) {
        this.readOnly = false;
        // Files refused to the viewer are the editor's to upload (those too large, or over the quota, still are).
        for (const [id, code] of this.rejectedAssets) if (code === 'read_only') this.rejectedAssets.delete(id);
        this.emit({ type: 'access', change: 'role' });
      }
    } else if (e.you.canEdit) {
      // Made an editor while the stream was down: no 'access' event told of it.
      this.emit({ type: 'access', change: 'role' });
    }
    if (e.epoch === this.epoch && !e.resync) {
      this.savedSeq = Math.max(this.savedSeq, e.saved);
      this.pruneOwn();
      this.streamUp();
      return;
    }
    void this.resync(e);
  }

  /** The stream is in step: posts may go out. */
  private streamUp(): void {
    this.connected = true;
    this.streamFailures = 0;
    if (this.problem === 'retrying') {
      this.problem = null;
      this.detail = '';
    }
    this.presenceSent = '';
    this.schedulePresence();
    // Files that could not be had before, or that the engine of the former role was still after: the room may have them now.
    const used = this.referencedFiles();
    for (const id of [...this.awaitingAssets]) if (!used.includes(id)) this.awaitingAssets.delete(id);
    if (this.opts.assets) for (const id of used) if (!this.opts.assets.get(id)) this.download(id);
    const b = this.inflight;
    if (b && !b.posting && !this.blocked && !this.paused) this.post(b);
    else this.kick();
    this.emitStatus();
  }

  /**
   * One sequenced event, in order. Returns false when it does not follow on
   * (the stream is restarted to replay from where shadow stands).
   */
  private ordered(e: Sequenced): boolean {
    if (e.type === 'saved') {
      this.savedSeq = Math.max(this.savedSeq, e.seq);
      this.pruneOwn();
      this.emitStatus();
      return true;
    }
    if (e.seq <= this.seq) {
      // Already in shadow (a replay, or a reloaded board): our own batch among them is done.
      if (e.type === 'ack' && this.inflight?.id === e.batch) {
        this.inflight.answered = e.seq;
        const b = this.inflight;
        this.inflight = null;
        this.ownBatch(e.seq, b);
        this.recovered();
      }
      return true;
    }
    if (e.seq !== this.seq + 1) {
      this.restartStream();
      return false;
    }
    if (e.type === 'ops') {
      applyOps(this.shadow, e.ops);
      this.seq = e.seq;
      return true;
    }
    const b = this.inflight;
    if (!b || b.id !== e.batch) {
      // A batch of ours this tab no longer knows: shadow cannot follow, load the board again.
      void this.resync({ epoch: this.epoch, saved: this.savedSeq });
      return false;
    }
    applyOps(this.shadow, b.ops);
    this.seq = e.seq;
    this.inflight = null;
    this.ownBatch(e.seq, b);
    this.postFailures = 0;
    this.recovered();
    return true;
  }

  private afterRemote(): void {
    this.emitStatus();
    if (this.canEdit && this.dirty) this.kick();
  }

  private pruneOwn(): void {
    if (this.ownUnsaved.length > 0) this.ownUnsaved = this.ownUnsaved.filter((o) => o.seq > this.savedSeq);
  }

  /**
   * The room cannot replay from where shadow stands: load the board and merge
   * (see RESYNC in protocol-live.ts). Stream events meanwhile are buffered.
   */
  private async resync(hello: { epoch: string; saved: number }): Promise<void> {
    const gen = this.connGen;
    this.connected = false;
    this.resyncing = { buffer: [] };
    let record: BoardRecord;
    try {
      record = await this.opts.api.getBoard(this.opts.boardId);
    } catch (err) {
      if (gen !== this.connGen || this.disposed) return;
      this.resyncing = null;
      const status = err instanceof ApiFailure ? err.status : -1;
      if (status === 404 || status === 401 || status === 403) {
        await this.failed(err);
        if (!this.blocked) this.closeStream();
        this.emitStatus();
        return;
      }
      // Try the whole thing again a little later.
      this.closeStream();
      this.onClose({ kind: 'failed', error: err instanceof ApiFailure ? err : new ApiFailure(0, 'network', 'Cannot reach the server.') });
      return;
    }
    if (gen !== this.connGen || this.disposed || !this.resyncing) return;
    const buffer = this.resyncing.buffer;
    this.resyncing = null;
    const live = record.live;
    if (!live) {
      this.closeStream();
      this.problem = 'failed';
      this.detail = 'This board is no longer shared.';
      this.emit({ type: 'access', change: 'role' });
      this.emitStatus();
      return;
    }
    if (live.epoch !== hello.epoch) {
      // The room started again meanwhile: begin anew with a fresh stream.
      this.restartStream();
      return;
    }
    if (this.canEdit && record.meta.access.role === 'viewer') this.becomeReadOnly();
    const fresh = docFrom(elementsOf(record.data));
    let forced: LocalChanges | undefined;
    if (live.epoch !== this.epoch) {
      // A new epoch: sequence numbers start over, and own work no 'saved' covered may be lost.
      const ops = [...this.ownUnsaved.flatMap((o) => o.ops), ...(this.inflight?.ops ?? [])];
      const known = this.optimistic();
      forced = lostChanges(
        ops,
        (id) => fresh.els.get(id),
        (id) => known.els.get(id),
      );
      this.inflight = null;
      this.ownUnsaved = [];
      this.lastOwnSeq = 0;
      this.savedSeq = hello.saved;
    } else {
      this.savedSeq = Math.max(this.savedSeq, hello.saved);
      this.pruneOwn();
      const b = this.inflight;
      if (b && b.answered !== null && b.answered <= live.seq) {
        this.inflight = null;
        this.ownBatch(b.answered, b);
      }
    }
    for (const a of record.assets) this.knownAssets.add(a.id);
    this.epoch = live.epoch;
    this.shadow = fresh;
    this.seq = live.seq;
    for (const e of buffer) {
      if (!this.ordered(e)) {
        // A gap: restartStream() connects again from here; the merge still holds.
        this.reconcile(forced);
        this.afterRemote();
        return;
      }
    }
    this.reconcile(forced);
    this.streamUp();
    this.afterRemote();
  }

  // ================================================================ files

  private referenced(assetId: string): boolean {
    return this.store.elements.some((el) => assetOf(el) === assetId);
  }

  private downloadReferenced(ids: readonly string[]): void {
    if (!this.opts.assets?.download) return;
    const at = indexById(this.store.elements);
    for (const id of ids) {
      const i = at.get(id);
      if (i === undefined) continue;
      const a = assetOf(this.store.elements[i]);
      if (a && !this.opts.assets.get(a)) this.download(a);
    }
  }

  private download(assetId: string): void {
    const assets = this.opts.assets;
    if (!assets?.download || this.disposed || assets.get(assetId) || this.downloading.has(assetId)) return;
    const waiting = this.downloadRetries.get(assetId);
    if (waiting !== undefined) {
      this.timers.clearTimeout(waiting);
      this.downloadRetries.delete(assetId);
    }
    this.downloading.add(assetId);
    this.awaitingAssets.delete(assetId);
    assets.download(assetId).then(
      (ok) => {
        this.downloading.delete(assetId);
        this.downloadFailures.delete(assetId);
        const again = this.arrived.delete(assetId);
        if (ok) this.serverHas(assetId);
        else {
          this.awaitingAssets.add(assetId);
          if (again && this.referenced(assetId)) this.download(assetId);
        }
      },
      () => {
        // A passing failure: again a little later, slower each time, while the board still shows the file.
        this.downloading.delete(assetId);
        this.arrived.delete(assetId);
        this.awaitingAssets.add(assetId);
        if (this.disposed) return;
        const n = (this.downloadFailures.get(assetId) ?? 0) + 1;
        this.downloadFailures.set(assetId, n);
        this.downloadRetries.set(
          assetId,
          this.timers.setTimeout(() => {
            this.downloadRetries.delete(assetId);
            if (this.referenced(assetId)) this.download(assetId);
            else this.awaitingAssets.delete(assetId);
          }, this.backoff(n)),
        );
      },
    );
  }

  // ================================================================ presence and view

  private schedulePresence(): void {
    if (!this.presenceWanted || !this.connected || this.presenceTimer !== null || this.disposed) return;
    const wait = Math.max(0, this.presenceAt + LIVE_PRESENCE_SEND_MS - this.now());
    this.presenceTimer = this.timers.setTimeout(() => {
      this.presenceTimer = null;
      this.sendPresence();
    }, wait);
  }

  private sendPresence(): void {
    const p = this.presenceWanted;
    if (!p || !this.connected || this.disposed) return;
    const key = JSON.stringify(p);
    if (key === this.presenceSent) return;
    this.presenceSent = key;
    this.presenceAt = this.now();
    this.opts.api.live.sendPresence(this.opts.boardId, { peer: this.peer, cursor: p.cursor, selection: p.selection }, this.peerKey ?? '').catch(() => {
      // Lossy by design; a later change sends it again.
      if (this.presenceSent === key) this.presenceSent = '';
    });
  }

  private viewChanged(): void {
    if (!this.opts.saveView || this.disposed) return;
    this.viewDirty = true;
    if (this.viewTimer !== null) return;
    this.viewTimer = this.timers.setTimeout(() => {
      this.viewTimer = null;
      this.saveViewNow();
    }, this.opts.viewDelay ?? LIVE_VIEW_DELAY_MS);
  }

  private saveViewNow(): void {
    if (!this.viewDirty || !this.opts.saveView) return;
    this.viewDirty = false;
    this.clearTimer('viewTimer');
    const s = this.store;
    this.opts.saveView({ camera: s.camera, prefs: s.prefs, theme: s.theme }).catch(() => {
      this.viewDirty = true;
    });
  }

  // ================================================================ plumbing

  private clearTimer(name: 'sendTimer' | 'retryTimer' | 'stragglerTimer' | 'reconnectTimer' | 'presenceTimer' | 'viewTimer'): void {
    const t = this[name];
    if (t !== null) this.timers.clearTimeout(t);
    this[name] = null;
  }

  private emit(event: LiveSyncEvent): void {
    for (const l of [...this.listeners]) {
      try {
        l(event);
      } catch (err) {
        console.error('live sync listener failed', err);
      }
    }
  }

  private emitStatus(): void {
    const status = this.status;
    this.wake();
    if (status === this.lastStatus) return;
    this.lastStatus = status;
    const message = this.message;
    this.opts.onStatus?.(status, message);
    this.emit({ type: 'status', status, message });
  }

  private wake(): void {
    const w = this.waiters;
    this.waiters = [];
    for (const f of w) f();
  }

  /** Resolves at the next state change, or after `ms`. */
  private nextChange(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const timer = this.timers.setTimeout(resolve, ms);
      this.waiters.push(() => {
        this.timers.clearTimeout(timer);
        resolve();
      });
    });
  }
}

