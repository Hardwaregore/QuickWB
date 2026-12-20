/**
 * A shared board on the page: the live engine (livesync.ts) wired to the app.
 * account/signedin.ts opens one in place of the whole-board saver (BoardSync)
 * when the board's record has `live`, or switches to one when the board
 * becomes shared while it is open.
 *
 * What it does around the engine:
 *  - the store's access mode (store.ts 'live' / 'view') follows the person's
 *    role; a role change ('access' event) reads the record again, says what
 *    changed and starts a fresh engine for the new role (merging, so nothing
 *    on screen is lost or undone). An editor made a viewer while holding work
 *    the room has not stored keeps it on screen until they have been offered
 *    to save it to a file (onLostEdits): the viewer engine then shows the
 *    room's board;
 *  - files: those other people's elements reference are downloaded two at a
 *    time (they share the six connections per host with the stream), again
 *    when the room reports them; those this page holds are uploaded by the
 *    engine before the batch that names them;
 *  - the per-person view (camera, prefs, theme) goes to api.saveView, never
 *    into the shared document (the engine debounces it);
 *  - presence (other people's pointers and selections) and the people bar.
 *
 * The decisions without the DOM are in livestatus.ts (unit-tested).
 */
import './liveboard.css';
import type { BoardRecord } from '../../server/protocol';
import type { LivePeer } from '../../server/protocol-live';
import { ApiFailure, isTransient, type Api } from '../account/api';
import type { SyncStatus } from '../account/sync';
import type { App } from '../app';
import { referencedAssetIds } from '../core/serialize';
import type { Asset } from '../core/types';
import { LiveSync, type LiveSyncEvent } from './livesync';
import { accessMode, canEditRole, dataOf, mergeStart, recordChange, roleChangeText, sniffMime } from './livestatus';
import { createPeersBar } from './peersbar';
import { mountPresence } from './presence';

/** Downloads at once while the stream holds one of the browser's connections. */
const DOWNLOADS_AT_ONCE = 2;
/** First retry of the files the page could not get when it opened. */
const HELD_RETRY_MS = 3000;

export interface LiveBoardOptions {
  readonly app: App;
  readonly root: HTMLElement;
  readonly api: Api;
  readonly boardId: string;
  /** What the engine starts from: the store holds its elements (or see livestatus.ts mergeStart). */
  readonly start: BoardRecord;
  /** The board's record as last read (name, access, AI tools); default `start`. */
  readonly record?: BoardRecord;
  /** Files the page could not download when it opened. */
  readonly held?: readonly string[];
  readonly verifyUser: () => Promise<boolean>;
  /**
   * False for a link guest (collab/guestboard.ts): their camera, prefs and
   * theme stay in this page's memory and never go to api.saveView. Default true.
   */
  readonly saveViews?: boolean;
  /** Where the people bar goes. */
  readonly peersSlot: HTMLElement | null;
  /** The engine's state changed (status, role): show it. */
  onChange(): void;
  /** The status changed (for the reactions: sign in again, a toast). */
  onStatus(status: SyncStatus, message: string): void;
  onName(name: string): void;
  /** Every fresh read of the record (the role, the AI tools, who may manage). */
  onRecord(record: BoardRecord): void;
  /** Access ended: removed, the link deleted, the board deleted. */
  onGone(message: string): void;
  /**
   * This person may only view the board now, and the page holds changes the
   * room never stored: offer them as a file. The board stays as it is on
   * screen (view only) until the promise settles; then it shows the room's
   * board. Without it the room's board shows at once.
   */
  onLostEdits?(message: string): Promise<void>;
}

/** What onLostEdits is told. */
export const LOST_EDITS_MESSAGE = 'You can only view this board now. Your latest changes could not be saved: save a copy to a file to keep them.';

export interface LiveBoard {
  readonly status: SyncStatus;
  readonly message: string;
  readonly unsaved: boolean;
  readonly onlyViewChanged: boolean;
  /** False for a viewer. */
  readonly mayEdit: boolean;
  /** The engine of the moment (a role change replaces it). */
  readonly engine: LiveSync;
  markDirty(): void;
  flush(): Promise<boolean>;
  pause(): Promise<void>;
  resume(): void;
  signedOut(): void;
  /** Read the record again (after the share dialog, a role change). */
  refresh(): Promise<BoardRecord | null>;
  dispose(): void;
}

export function openLiveBoard(o: LiveBoardOptions): LiveBoard {
  const { app, api, boardId } = o;
  const { store } = app;
  let record = o.record ?? o.start;
  let canEdit = canEditRole(record.meta.access.role);
  let disposed = false;
  let gone = false;
  /** Waiting for onLostEdits: the old engine is gone, the store still shows the unsaved work. */
  let holding = false;

  // ------------------------------------------------------------ files
  const names = new Map<string, { name: string; mime: string }>();
  const learn = (r: BoardRecord): void => {
    for (const a of r.assets) names.set(a.id, { name: a.name, mime: a.mime });
  };
  learn(o.start);
  learn(record);
  const queue: { id: string; resolve: (ok: boolean) => void; reject: (err: unknown) => void }[] = [];
  let running = 0;

  /** The file's name and type: the record's, the file element's, or read from its bytes. */
  const describe = async (id: string, blob: Blob): Promise<{ name: string; mime: string }> => {
    const known = names.get(id);
    if (known) return known;
    const el = store.elements.find((e) => (e.type === 'image' || e.type === 'file') && e.assetId === id);
    if (el?.type === 'file') return { name: el.name, mime: el.mime };
    const head = new Uint8Array(await blob.slice(0, 256).arrayBuffer());
    return { name: el?.type === 'image' ? 'image' : 'file', mime: sniffMime(head) };
  };

  /** True: stored. False: the server does not have it (the room says when it arrives). Rejects on a passing failure (the engine tries again later). */
  const fetchOne = async (id: string): Promise<boolean> => {
    try {
      const bytes = await api.getAsset(boardId, id);
      const { name, mime } = await describe(id, bytes);
      if (disposed) return false;
      const asset: Asset = { id, name, mime, blob: new Blob([bytes], { type: mime }) };
      store.assets.put(asset);
      return true;
    } catch (err) {
      if (isTransient(err) && !(err instanceof ApiFailure && err.status === 404)) throw err;
      return false;
    }
  };

  const pump = (): void => {
    while (running < DOWNLOADS_AT_ONCE && queue.length > 0) {
      const job = queue.shift()!;
      if (store.assets.has(job.id)) {
        job.resolve(true);
        continue;
      }
      running++;
      fetchOne(job.id).then(
        (ok) => job.resolve(ok),
        (err: unknown) => job.reject(err),
      ).finally(() => {
        running--;
        pump();
      });
    }
  };
  const download = (id: string): Promise<boolean> =>
    new Promise((resolve, reject) => {
      queue.push({ id, resolve, reject });
      pump();
    });

  // ------------------------------------------------------------ the engine
  let engine: LiveSync;
  let stopPresence: () => void = () => {};
  let peers: { element: HTMLElement; dispose(): void } | null = null;

  const avatarUrl = (peer: LivePeer): string | null =>
    peer.userId ? api.avatarUrl({ id: peer.userId, username: '', displayName: '', avatar: peer.avatar }) : null;

  const onEvent = (e: LiveSyncEvent): void => {
    if (disposed) return;
    switch (e.type) {
      case 'meta':
        o.onName(e.name);
        return;
      case 'notice':
        app.toast(e.message);
        return;
      case 'access':
        if (e.change === 'gone') return void becomeGone();
        o.onChange();
        void refresh();
        return;
    }
  };

  const start = (from: BoardRecord): void => {
    engine = new LiveSync({
      api,
      store,
      boardId,
      initial: from,
      canEdit,
      assets: { get: (id) => store.assets.get(id), download },
      ...(o.saveViews === false ? {} : { saveView: (view: Parameters<Api['saveView']>[1]) => api.saveView(boardId, view) }),
      verifyUser: o.verifyUser,
      onStatus: (status, message) => {
        if (disposed) return;
        o.onChange();
        o.onStatus(status, message);
        if (status === 'gone') becomeGone();
      },
    });
    engine.subscribe(onEvent);
    stopPresence = mountPresence(app, engine);
    if (o.peersSlot) {
      peers = createPeersBar(engine, { app, avatarUrl, menuRoot: o.root });
      o.peersSlot.replaceChildren(peers.element);
    }
  };

  const stop = (): void => {
    stopPresence();
    stopPresence = () => {};
    peers?.dispose();
    peers?.element.remove();
    peers = null;
    engine.dispose();
  };

  function becomeGone(): void {
    if (gone || disposed) return;
    gone = true;
    // Nothing more can be saved: the board stays on screen, unchangeable, until the user leaves.
    app.tools.cancelGesture();
    store.setAccess('view');
    o.onChange();
    o.onGone(engine.message || 'You no longer have access to this board.');
  }

  /** Would a restart for `fresh` throw away work the room has not stored? */
  const losesEdits = (fresh: BoardRecord): boolean =>
    !holding && o.onLostEdits !== undefined && engine.canEdit && engine.unsaved && !canEditRole(fresh.meta.access.role);

  /** The role changed: a fresh engine for the new role, merging from what is on screen. */
  function restart(fresh: BoardRecord): void {
    const lost = losesEdits(fresh);
    if (!holding) stop();
    canEdit = canEditRole(fresh.meta.access.role);
    if (!canEdit) app.tools.cancelGesture();
    store.setAccess(accessMode('live', fresh.meta.access.role));
    if (holding) return; // The engine starts for the latest record once the user has chosen.
    if (lost && o.onLostEdits) {
      // The viewer engine would show the room's board and drop the unsaved work: offer it first.
      holding = true;
      o.onChange();
      void o
        .onLostEdits(LOST_EDITS_MESSAGE)
        .catch((err: unknown) => console.error('Offering the unsaved changes failed', err))
        .finally(() => {
          holding = false;
          if (disposed) return;
          canEdit = canEditRole(record.meta.access.role);
          store.setAccess(accessMode('live', record.meta.access.role));
          start(mergeStart(record, dataOf(store.elements)));
          o.onChange();
        });
      return;
    }
    start(mergeStart(fresh, dataOf(store.elements)));
    o.onChange();
  }

  let reading: Promise<BoardRecord | null> | null = null;
  let again = false;
  async function refresh(): Promise<BoardRecord | null> {
    if (reading) {
      again = true;
      return reading;
    }
    reading = (async () => {
      let fresh: BoardRecord | null = null;
      do {
        again = false;
        try {
          fresh = await api.getBoard(boardId);
        } catch (err) {
          // The engine reports a lost board or session itself.
          if (!(err instanceof ApiFailure) || ![401, 403, 404].includes(err.status)) console.warn('Could not read the board again', err);
          return null;
        }
      } while (again && !disposed);
      if (disposed || gone) return fresh;
      const change = recordChange({ engine: 'live', canEdit, name: record.meta.name, aiOff: record.aiOff }, fresh);
      record = fresh;
      learn(fresh);
      o.onRecord(fresh);
      if (change.name !== null) o.onName(change.name);
      if (change.role !== null) {
        // Unsaved work lost by the change: the question about it says what changed.
        if (!losesEdits(fresh) && !holding) app.toast(roleChangeText(change.role));
        restart(fresh);
      }
      return fresh;
    })();
    try {
      return await reading;
    } finally {
      reading = null;
    }
  }

  store.setAccess(accessMode('live', record.meta.access.role));
  start(o.start);

  // Files that could not be had when the page opened: once more, a moment later.
  const held = o.held ?? [];
  if (held.length > 0) {
    setTimeout(() => {
      if (disposed) return;
      const referenced = referencedAssetIds(store.elements);
      for (const id of held) {
        if (!referenced.has(id) || store.assets.has(id)) continue;
        download(id).then(
          (ok) => {
            if (ok && !disposed) engine.serverHas(id);
          },
          () => undefined,
        );
      }
    }, HELD_RETRY_MS);
  }

  return {
    get status() {
      return holding ? 'failed' : engine.status;
    },
    get message() {
      return holding ? LOST_EDITS_MESSAGE : engine.message;
    },
    get unsaved() {
      return holding || engine.unsaved;
    },
    get onlyViewChanged() {
      return !holding && engine.onlyViewChanged;
    },
    get mayEdit() {
      return !gone && !holding && engine.mayEdit;
    },
    get engine() {
      return engine;
    },
    markDirty: () => engine.markDirty(),
    // Known to be offline: say so at once rather than after the engine's wait for the room.
    flush: () => (holding ? Promise.resolve(false) : engine.unsaved && typeof navigator !== 'undefined' && navigator.onLine === false ? Promise.resolve(false) : engine.flush()),
    pause: () => engine.pause(),
    resume: () => engine.resume(),
    signedOut: () => engine.signedOut(),
    refresh,
    dispose() {
      if (disposed) return;
      disposed = true;
      stop();
    },
  };
}
