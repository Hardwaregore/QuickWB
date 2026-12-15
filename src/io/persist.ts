/**
 * Autosave to IndexedDB so the board survives reloads. Owner: store agent.
 *
 * The database layout (several boards, shared assets), the lock names and the
 * cleanup of unused assets are described in home/localboards.ts.
 *
 * Every failure (private mode, quota, blocked, an open that never answers)
 * must be swallowed: the app keeps working without persistence.
 *
 * Several tabs: only one tab may write a board. The tab holding that board's
 * exclusive Web Lock (held for the tab's lifetime) is the only one that
 * autosaves it. Other tabs load the saved board but do not autosave; they queue
 * a lock request and take over when it is granted (the owning tab closed).
 * Unused assets are removed on load, only while no tab has any board open.
 * Without navigator.locks every tab behaves as the single tab, except that
 * orphan assets stored less than ORPHAN_GRACE_MS ago are never deleted (they
 * may belong to another tab's session).
 */
import './io.css';
import { defaultPrefs } from '../core/elements';
import { referencedAssetIds, sanitizeDocument, sanitizeStyle } from '../core/serialize';
import type { Store } from '../core/store';
import type { Asset, ChangeKind, ThemeName } from '../core/types';
import {
  assetRecord,
  createLocalBoard,
  done,
  FIRST_ID,
  isRecord,
  loadCatalog,
  lockManager,
  lockName,
  openDb,
  pickBoard,
  readSnapshot,
  recordKey,
  removeOrphans,
  renameLocalBoard,
  tryLock,
  UNTITLED_NAME,
  withCleanupLock,
  type Snapshot,
} from '../home/localboards';
import { h } from '../ui/dom';
import { icon } from '../ui/icons';

/** 'off': this tab does not save (another tab owns the board, or there is no storage). */
export type LocalSaveStatus = 'saved' | 'saving' | 'failed' | 'off';

export interface Persistence {
  /** Write any pending changes right now (the transaction starts synchronously). */
  flush(): Promise<void>;
  /** flush(), and store the board even when nothing changed yet and it was never saved. */
  ensureSaved(): Promise<void>;
  /** True when leaving the page now could lose something. */
  readonly unsaved: boolean;
  /** Called with the status now and on every change. */
  watch(listener: (status: LocalSaveStatus) => void): void;
  /** Stop autosaving. */
  dispose(): void;
}

export interface PersistenceInit {
  /** True when a saved board was loaded. */
  readonly restored: boolean;
  readonly persistence: Persistence;
  /**
   * True when another tab owns the saved board: this tab does not autosave
   * until `autosaving` resolves.
   */
  readonly otherTabOpen: boolean;
  /** Resolves once this tab autosaves (right away for the owning tab; never without persistence). */
  readonly autosaving: Promise<void>;
  /** The board that was opened. */
  readonly boardId: string;
  /** Its name; null when it was never given one. */
  readonly name: string | null;
  /** The board asked for does not exist: nothing was loaded and nothing is saved. */
  readonly missing: boolean;
  /** Give the board a name; null when there is no storage to keep it in. */
  readonly rename: ((name: string) => Promise<void>) | null;
}

export interface PersistenceOptions {
  /** The board to open, or null / absent: `remembered`, else the newest (see pickBoard). */
  readonly boardId?: string | null;
  readonly remembered?: string | null;
}

/** Debounce for small boards / for big ones (cloning a big document on every change is costly). */
const SAVE_DELAY_MS = 150;
const SAVE_DELAY_BIG_MS = 400;
const BIG_DOCUMENT_ELEMENTS = 2000;
/** Give up on IndexedDB (and keep going in memory) when opening + reading takes longer than this. */
export const OPEN_TIMEOUT_MS = 2500;
/** Once it has answered: reading and cleaning up many big boards may take a while. */
const READ_TIMEOUT_MS = 30_000;
const WATCHED: readonly ChangeKind[] = ['elements', 'camera', 'prefs', 'theme', 'assets'];

interface Opened {
  readonly db: IDBDatabase;
  readonly boardId: string | null;
  readonly name: string | null;
  /** null without Web Locks or when another tab owns the board. */
  readonly release: (() => void) | null;
  readonly owner: boolean;
  readonly snapshot: Snapshot;
}

/**
 * Open the database, take the board and read it, or reject after `ms`. What
 * arrives after the deadline is released and never used.
 */
function openAndRead(ms: number, opts: PersistenceOptions): Promise<Opened> {
  return new Promise((resolve, reject) => {
    let late = false;
    let conn: IDBDatabase | null = null;
    let release: (() => void) | null = null;
    const abandon = (): void => {
      release?.();
      conn?.close();
    };
    const giveUp = (): void => {
      late = true;
      abandon();
      reject(new Error('indexedDB did not answer'));
    };
    let timer = setTimeout(giveUp, ms);
    const work = async (): Promise<Opened> => {
      const db = await openDb();
      conn = db;
      if (late) throw new Error('late');
      const locks = lockManager();
      const catalog = await loadCatalog(db);
      if (late) throw new Error('late');
      // Not hanging: opening an empty board over a slow read would look like a lost one.
      clearTimeout(timer);
      timer = setTimeout(giveUp, READ_TIMEOUT_MS);
      const wanted = opts.boardId ?? null;
      let boardId = pickBoard(catalog, wanted, opts.remembered ?? null);
      // Every board was deleted: start a new one.
      if (boardId === null && wanted === null) {
        boardId = await createLocalBoard(db, { name: UNTITLED_NAME, record: { document: { elements: [] } } });
      }
      const empty: Snapshot = { saved: undefined, assets: [], keys: new Set() };
      if (boardId === null) return { db, boardId, name: null, release: null, owner: false, snapshot: empty };
      const id = boardId;
      // Clean up and take the board in one step, so that no other tab cleans up in between.
      await withCleanupLock(locks, async () => {
        await removeOrphans(db, locks);
        if (locks && !late) release = await tryLock(locks, lockName(id));
      });
      const snapshot = await readSnapshot(db, id);
      const name = (await loadCatalog(db)).boards.find((b) => b.id === id)?.customName ?? null;
      return { db, boardId: id, name, release, owner: locks ? release !== null : true, snapshot };
    };
    work().then(
      (result) => {
        if (late) return abandon();
        clearTimeout(timer);
        resolve(result);
      },
      (err: unknown) => {
        if (late) return abandon();
        clearTimeout(timer);
        abandon();
        reject(err instanceof Error ? err : new Error('indexedDB failed'));
      },
    );
  });
}

/** The theme the operating system asks for (also used for account boards without one). */
export function osTheme(): ThemeName {
  try {
    return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  } catch {
    return 'light';
  }
}

/**
 * 1. Opens the database (giving up after OPEN_TIMEOUT_MS), removes unused
 *    assets, takes the board's lock (see file comment) and loads the saved
 *    board (if any) into the store: assets first, then
 *    store.loadDocument(sanitizeDocument(...)), prefs (sanitized) and theme.
 *    With no saved theme, uses the OS preference (prefers-color-scheme).
 * 2. The owning tab subscribes to the store and saves, debounced (~150 ms,
 *    ~400 ms for big boards), on 'elements' | 'camera' | 'prefs' | 'theme' |
 *    'assets' changes, and flushes on pagehide / beforeunload /
 *    visibilitychange(hidden). A save writes the board, every asset not yet
 *    written, and every referenced asset missing from the 'assets' store.
 * 3. A tab that could not take the lock waits for it; when granted it reloads
 *    the saved board (keeping its camera) unless it has local edits (then it
 *    keeps its own state), and starts autosaving.
 *
 * Resolves once step 1 finished.
 */
export async function initPersistence(store: Store, options: PersistenceOptions = {}): Promise<PersistenceInit> {
  const never = new Promise<void>(() => {});
  const edited = (): boolean => store.canUndo || store.hasUncommitted;
  let opened: Opened;
  try {
    opened = await openAndRead(OPEN_TIMEOUT_MS, options);
  } catch {
    // Persistence unavailable; keep going in memory.
    store.setTheme(osTheme());
    const persistence: Persistence = {
      flush: async () => {},
      ensureSaved: async () => {},
      get unsaved() {
        return edited();
      },
      watch: (listener) => listener('off'),
      dispose: () => {},
    };
    const boardId = options.boardId ?? FIRST_ID;
    return { restored: false, persistence, otherTabOpen: false, autosaving: never, boardId, name: null, missing: false, rename: null };
  }
  const { db, owner } = opened;
  const locks = lockManager();

  /** Asset ids written to the database by this tab or found there at load. */
  const persisted = new Set<string>();

  /** Load a snapshot into the store; returns true when a saved board was found. */
  const apply = (snapshot: Snapshot, keepCamera: boolean): boolean => {
    const { saved, assets, keys } = snapshot;
    for (const id of keys) persisted.add(id);
    if (!isRecord(saved)) return false;
    const doc = sanitizeDocument(saved.document);
    const needed = referencedAssetIds(doc.elements);
    for (const asset of assets) if (needed.has(asset.id)) store.assets.put(asset);
    store.loadDocument(keepCamera ? { elements: doc.elements } : doc);
    store.setPrefs(sanitizeStyle(saved.prefs, defaultPrefs()));
    store.setTheme(saved.theme === 'light' || saved.theme === 'dark' ? saved.theme : osTheme());
    return true;
  };

  if (opened.boardId === null) {
    db.close();
    const persistence: Persistence = { flush: async () => {}, ensureSaved: async () => {}, unsaved: false, watch: (l) => l('off'), dispose: () => {} };
    const boardId = options.boardId ?? FIRST_ID;
    return { restored: false, persistence, otherTabOpen: false, autosaving: never, boardId, name: null, missing: true, rename: null };
  }
  const boardId = opened.boardId;

  let restored = false;
  try {
    restored = apply(opened.snapshot, false);
  } catch {
    // A broken saved board must not stop the app.
  }
  if (!restored) store.setTheme(osTheme());

  let timer: ReturnType<typeof setTimeout> | null = null;
  let dirty = false;
  let active = false;
  let disposed = false;
  let stored = opened.snapshot.saved !== undefined;
  let failed = false;
  /** Settles when every write started so far is over. */
  let writing: Promise<unknown> = Promise.resolve();
  const listeners: ((status: LocalSaveStatus) => void)[] = [];
  let status: LocalSaveStatus = 'off';

  const report = (next: LocalSaveStatus): void => {
    if (next === status) return;
    status = next;
    for (const listener of listeners) listener(next);
  };

  /**
   * Starts the transaction synchronously, so it also works from unload
   * handlers. When `leaving`, every request is issued up front and the
   * transaction is committed right away (the page is about to go away).
   */
  const save = (leaving: boolean): Promise<void> => {
    if (!dirty || !active) return Promise.resolve();
    dirty = false;
    try {
      const doc = store.toDocument();
      const now = Date.now();
      const tx = db.transaction(['kv', 'assets'], 'readwrite');
      const kv = tx.objectStore('kv');
      const assets = tx.objectStore('assets');
      kv.put({ document: doc, prefs: store.prefs, theme: store.theme, savedAt: now }, recordKey(boardId));
      const written: string[] = [];
      for (const a of store.assets.all()) {
        if (persisted.has(a.id)) continue;
        assets.put(assetRecord(a, now));
        written.push(a.id);
      }
      if (leaving) {
        tx.commit();
      } else {
        // Never trust `persisted` blindly: put every referenced asset whose key is missing from the store.
        const keys = assets.getAllKeys();
        keys.onsuccess = () => {
          const have = new Set(keys.result.map(String));
          for (const id of referencedAssetIds(doc.elements)) {
            const a = have.has(id) ? undefined : store.assets.get(id);
            if (!a) continue;
            assets.put(assetRecord(a, now));
            written.push(a.id);
          }
        };
      }
      const result = done(tx).then(
        () => {
          for (const id of written) persisted.add(id);
          stored = true;
          failed = false;
          if (!dirty) report('saved');
        },
        () => {
          dirty = true; // retry on the next change / flush
          failed = true;
          report('failed');
        },
      );
      writing = Promise.all([writing, result]);
      return result;
    } catch {
      dirty = true;
      failed = true;
      report('failed');
      return Promise.resolve();
    }
  };

  const flush = (leaving = false): Promise<void> => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    return save(leaving);
  };

  const schedule = (): void => {
    dirty = true;
    if (!active) return;
    report(failed ? 'failed' : 'saving');
    if (timer !== null) return;
    const delay = store.elements.length > BIG_DOCUMENT_ELEMENTS ? SAVE_DELAY_BIG_MS : SAVE_DELAY_MS;
    timer = setTimeout(() => {
      timer = null;
      void flush();
    }, delay);
  };

  const unsubscribe = store.subscribe((changed) => {
    if (WATCHED.some((k) => changed.has(k))) schedule();
  });

  const onHide = (): void => {
    if (document.visibilityState === 'hidden') void flush(true);
  };
  const onLeave = (): void => {
    void flush(true);
  };

  let startAutosave: () => void = () => {};
  const autosaving = new Promise<void>((resolve) => {
    startAutosave = () => {
      if (active || disposed) return;
      active = true;
      document.addEventListener('visibilitychange', onHide);
      window.addEventListener('pagehide', onLeave);
      window.addEventListener('beforeunload', onLeave);
      report('saved');
      if (dirty) schedule();
      resolve();
    };
  });

  dirty = false; // loading the snapshot is not an edit
  if (owner) startAutosave();
  else if (locks) {
    locks
      .request(lockName(boardId), async () => {
        if (disposed) return;
        // The owning tab closed: take over.
        const changed = edited();
        try {
          if (!changed) {
            const snapshot = await readSnapshot(db, boardId);
            stored = snapshot.saved !== undefined;
            apply(snapshot, true);
          }
        } catch {
          // Keep the state we have.
        }
        dirty = changed;
        startAutosave();
        return new Promise<void>(() => {}); // held for the tab's lifetime
      })
      .catch(() => undefined);
  }

  return {
    restored,
    otherTabOpen: !owner,
    autosaving,
    boardId,
    name: opened.name,
    missing: false,
    rename: (name) => renameLocalBoard(db, boardId, name),
    persistence: {
      flush: () => flush(),
      ensureSaved: async () => {
        if (active && !stored) dirty = true;
        await flush();
        await writing;
        // A change made (or a failure) while that was being written.
        await flush();
      },
      get unsaved() {
        return active ? dirty : edited();
      },
      watch: (listener) => {
        listeners.push(listener);
        listener(status);
      },
      dispose: () => {
        disposed = true;
        active = false;
        unsubscribe();
        if (timer !== null) clearTimeout(timer);
        timer = null;
        document.removeEventListener('visibilitychange', onHide);
        window.removeEventListener('pagehide', onLeave);
        window.removeEventListener('beforeunload', onLeave);
      },
    },
  };
}

export const OTHER_TAB_NOTICE = 'This board is open in another tab. Changes here are not saved automatically.';

/**
 * Persistent, unobtrusive notice for a tab that does not own the saved board
 * (PersistenceInit.otherTabOpen): a small pill at the bottom centre, above
 * the bottom bars and BELOW every other piece of chrome (io.css), so it never
 * covers a control or a flyout. Its close button ("Dismiss", reachable with
 * Tab) removes it; it is also removed once the tab starts autosaving.
 */
export function mountOtherTabNotice(root: HTMLElement, autosaving: Promise<void>): void {
  const close = h('button', { type: 'button', class: 'qwb-tab-notice-close', 'aria-label': 'Dismiss', title: 'Dismiss' }, icon('close', 14));
  const el = h('div', { class: 'qwb-tab-notice', role: 'status' }, h('span', { text: OTHER_TAB_NOTICE }), close);
  const remove = (): void => el.remove();
  close.addEventListener('click', remove);
  root.append(el);
  void autosaving.then(remove);
}
