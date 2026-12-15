/**
 * Autosave to IndexedDB so the board survives reloads. Owner: store agent.
 *
 * Database 'quickwb', version 1:
 *   objectStore 'kv'     : key 'board' -> { document: DocumentData, prefs, theme, savedAt }
 *   objectStore 'assets' : key = asset id -> { id, blob, mime, name, storedAt }
 *
 * Every failure (private mode, quota, blocked, an open that never answers)
 * must be swallowed: the app keeps working without persistence.
 *
 * Several tabs: there is one saved board, so only one tab may write it. The
 * tab holding the exclusive Web Lock 'quickwb-board' (held for the tab's
 * lifetime) is the only one that autosaves and garbage-collects orphan
 * assets. Other tabs load the saved board but do not autosave; they queue a
 * lock request and take over when it is granted (the owning tab closed).
 * Without navigator.locks every tab behaves as the single tab, except that
 * orphan assets stored less than ORPHAN_GRACE_MS ago are never deleted (they
 * may belong to another tab's session).
 */
import './io.css';
import { defaultPrefs } from '../core/elements';
import { referencedAssetIds, sanitizeDocument, sanitizeStyle } from '../core/serialize';
import type { Store } from '../core/store';
import type { Asset, ChangeKind, ThemeName } from '../core/types';
import { h } from '../ui/dom';
import { icon } from '../ui/icons';

export interface Persistence {
  /** Write any pending changes right now (the transaction starts synchronously). */
  flush(): Promise<void>;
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
}

const DB_NAME = 'quickwb';
const BOARD_KEY = 'board';
const LOCK_NAME = 'quickwb-board';
/** Debounce for small boards / for big ones (cloning a big document on every change is costly). */
const SAVE_DELAY_MS = 150;
const SAVE_DELAY_BIG_MS = 400;
const BIG_DOCUMENT_ELEMENTS = 2000;
/** Give up on IndexedDB (and keep going in memory) when opening + reading takes longer than this. */
export const OPEN_TIMEOUT_MS = 2500;
/** Without Web Locks, orphan assets stored more recently than this are kept. */
const ORPHAN_GRACE_MS = 24 * 60 * 60 * 1000;
const WATCHED: readonly ChangeKind[] = ['elements', 'camera', 'prefs', 'theme', 'assets'];

function wrap<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function done(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains('kv')) db.createObjectStore('kv');
      if (!db.objectStoreNames.contains('assets')) db.createObjectStore('assets', { keyPath: 'id' });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
    req.onblocked = () => reject(new Error('indexedDB blocked'));
  });
}

interface Snapshot {
  readonly saved: unknown;
  readonly storedAssets: unknown[];
}

function readSnapshot(db: IDBDatabase): Promise<Snapshot> {
  const tx = db.transaction(['kv', 'assets'], 'readonly');
  return Promise.all([
    wrap<unknown>(tx.objectStore('kv').get(BOARD_KEY)),
    wrap<unknown[]>(tx.objectStore('assets').getAll()),
  ]).then(([saved, storedAssets]) => ({ saved, storedAssets }));
}

/**
 * Open the database and read the saved board, or reject after `ms`. A
 * connection that arrives after the deadline is closed and never used.
 */
function openAndRead(ms: number): Promise<{ db: IDBDatabase; snapshot: Snapshot }> {
  return new Promise((resolve, reject) => {
    let late = false;
    let conn: IDBDatabase | null = null;
    const timer = setTimeout(() => {
      late = true;
      conn?.close();
      reject(new Error('indexedDB did not answer'));
    }, ms);
    openDb()
      .then((db) => {
        conn = db;
        if (late) {
          db.close();
          return;
        }
        return readSnapshot(db).then((snapshot) => {
          if (late) return;
          clearTimeout(timer);
          resolve({ db, snapshot });
        });
      })
      .catch((err: unknown) => {
        if (late) return;
        clearTimeout(timer);
        conn?.close();
        reject(err instanceof Error ? err : new Error('indexedDB failed'));
      });
  });
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function toAsset(v: unknown): Asset | null {
  if (!isRecord(v)) return null;
  const { id, blob, mime, name } = v;
  if (typeof id !== 'string' || !(blob instanceof Blob)) return null;
  return {
    id,
    blob,
    mime: typeof mime === 'string' ? mime : blob.type || 'application/octet-stream',
    name: typeof name === 'string' ? name : 'file',
  };
}

function storedAt(v: unknown): number {
  return isRecord(v) && typeof v.storedAt === 'number' && Number.isFinite(v.storedAt) ? v.storedAt : 0;
}

/** The theme the operating system asks for (also used for account boards without one). */
export function osTheme(): ThemeName {
  try {
    return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  } catch {
    return 'light';
  }
}

function lockManager(): LockManager | null {
  try {
    return 'locks' in navigator && navigator.locks ? navigator.locks : null;
  } catch {
    return null;
  }
}

/** Never settles: returned from a lock callback, it keeps the lock for the tab's lifetime. */
const forever = (): Promise<void> => new Promise<void>(() => {});

/** Take the board lock if it is free right now; false when another tab holds it (or locks fail). */
function tryLock(locks: LockManager): Promise<boolean> {
  return new Promise((resolve) => {
    locks
      .request(LOCK_NAME, { ifAvailable: true }, (lock) => {
        resolve(lock !== null);
        return lock ? forever() : undefined;
      })
      .catch(() => resolve(false));
  });
}

type GcPolicy = 'all' | 'old' | 'none';

const NOOP: Persistence = { flush: async () => {}, dispose: () => {} };

/**
 * 1. Opens the database (giving up after OPEN_TIMEOUT_MS) and loads the saved
 *    board (if any) into the store: assets first, then
 *    store.loadDocument(sanitizeDocument(...)), prefs (sanitized) and theme.
 *    With no saved theme, uses the OS preference (prefers-color-scheme).
 * 2. Takes the board lock (see file comment). The owning tab deletes stored
 *    assets that the loaded document no longer references.
 * 3. The owning tab subscribes to the store and saves, debounced (~150 ms,
 *    ~400 ms for big boards), on 'elements' | 'camera' | 'prefs' | 'theme' |
 *    'assets' changes, and flushes on pagehide / beforeunload /
 *    visibilitychange(hidden). A save writes the board, every asset not yet
 *    written, and every referenced asset missing from the 'assets' store.
 * 4. A tab that could not take the lock waits for it; when granted it reloads
 *    the saved board (keeping its camera) unless it has local edits (then it
 *    keeps its own state), and starts autosaving.
 *
 * Resolves once step 1 finished.
 */
export async function initPersistence(store: Store): Promise<PersistenceInit> {
  const never = new Promise<void>(() => {});
  let opened: { db: IDBDatabase; snapshot: Snapshot };
  try {
    opened = await openAndRead(OPEN_TIMEOUT_MS);
  } catch {
    // Persistence unavailable; keep going in memory.
    store.setTheme(osTheme());
    return { restored: false, persistence: NOOP, otherTabOpen: false, autosaving: never };
  }
  const { db } = opened;
  const locks = lockManager();
  const owner = locks ? await tryLock(locks) : true;

  /** Asset ids written to the database by this tab or found there at load. */
  const persisted = new Set<string>();

  /** Load a snapshot into the store; returns true when a saved board was found. */
  const apply = (snapshot: Snapshot, gc: GcPolicy, keepCamera: boolean): boolean => {
    const { saved, storedAssets } = snapshot;
    if (!isRecord(saved)) return false;
    const doc = sanitizeDocument(saved.document);
    const needed = referencedAssetIds(doc.elements);
    const orphans: string[] = [];
    const now = Date.now();
    for (const raw of storedAssets) {
      const asset = toAsset(raw);
      if (!asset) continue;
      persisted.add(asset.id);
      if (needed.has(asset.id)) store.assets.put(asset);
      else if (gc === 'all' || (gc === 'old' && now - storedAt(raw) > ORPHAN_GRACE_MS)) orphans.push(asset.id);
    }
    store.loadDocument(keepCamera ? { elements: doc.elements } : doc);
    store.setPrefs(sanitizeStyle(saved.prefs, defaultPrefs()));
    if (saved.theme === 'light' || saved.theme === 'dark') store.setTheme(saved.theme);
    if (orphans.length > 0) {
      try {
        const del = db.transaction('assets', 'readwrite');
        for (const id of orphans) {
          del.objectStore('assets').delete(id);
          persisted.delete(id);
        }
        done(del).catch(() => undefined); // best effort
      } catch {
        // Cleanup is best effort.
      }
    }
    return true;
  };

  let restored = false;
  try {
    restored = apply(opened.snapshot, !owner ? 'none' : locks ? 'all' : 'old', false);
  } catch {
    // A broken saved board must not stop the app.
  }
  if (!restored) store.setTheme(osTheme());

  let timer: ReturnType<typeof setTimeout> | null = null;
  let dirty = false;
  let active = false;
  let disposed = false;

  const record = (a: Asset, now: number) => ({ id: a.id, blob: a.blob, mime: a.mime, name: a.name, storedAt: now });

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
      kv.put({ document: doc, prefs: store.prefs, theme: store.theme, savedAt: now }, BOARD_KEY);
      const written: string[] = [];
      for (const a of store.assets.all()) {
        if (persisted.has(a.id)) continue;
        assets.put(record(a, now));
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
            assets.put(record(a, now));
            written.push(a.id);
          }
        };
      }
      return done(tx).then(
        () => {
          for (const id of written) persisted.add(id);
        },
        () => {
          dirty = true; // retry on the next change / flush
        },
      );
    } catch {
      dirty = true;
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
    if (timer !== null || !active) return;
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
      if (dirty) schedule();
      resolve();
    };
  });

  dirty = false; // loading the snapshot is not an edit
  if (owner) startAutosave();
  else if (locks) {
    locks
      .request(LOCK_NAME, async () => {
        if (disposed) return;
        // The owning tab closed: take over.
        const edited = store.canUndo || store.hasUncommitted;
        try {
          if (!edited) apply(await readSnapshot(db), 'all', true);
        } catch {
          // Keep the state we have.
        }
        dirty = edited;
        startAutosave();
        return forever();
      })
      .catch(() => undefined);
  }

  return {
    restored,
    otherTabOpen: !owner,
    autosaving,
    persistence: {
      flush: () => flush(),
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
