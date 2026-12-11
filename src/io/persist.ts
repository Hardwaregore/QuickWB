/**
 * Autosave to IndexedDB so the board survives reloads. Owner: store agent.
 *
 * Database 'quickwb', version 1:
 *   objectStore 'kv'     : key 'board' -> { document: DocumentData, prefs, theme, savedAt }
 *   objectStore 'assets' : key = asset id -> { id, blob, mime, name }
 *
 * Every failure (private mode, quota, blocked) must be swallowed: the app
 * keeps working without persistence.
 */
import { defaultPrefs } from '../core/elements';
import { referencedAssetIds, sanitizeDocument, sanitizeStyle } from '../core/serialize';
import type { Store } from '../core/store';
import type { Asset, ChangeKind, ThemeName } from '../core/types';

export interface Persistence {
  /** Write any pending changes right now. */
  flush(): Promise<void>;
  /** Stop autosaving. */
  dispose(): void;
}

const DB_NAME = 'quickwb';
const BOARD_KEY = 'board';
const SAVE_DELAY_MS = 400;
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

function osTheme(): ThemeName {
  try {
    return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  } catch {
    return 'light';
  }
}

const NOOP: Persistence = { flush: async () => {}, dispose: () => {} };

/**
 * 1. Loads the saved board (if any) into the store: assets first, then
 *    store.loadDocument(sanitizeDocument(...)), prefs (sanitized) and theme.
 *    With no saved theme, uses the OS preference (prefers-color-scheme).
 * 2. Deletes stored assets that the loaded document no longer references.
 * 3. Subscribes to the store and saves, debounced by ~400 ms, on
 *    'elements' | 'camera' | 'prefs' | 'theme' changes; new assets are written
 *    when they appear ('assets'). Also flushes on pagehide / visibilitychange(hidden).
 *
 * Resolves once step 1 finished (restored = true when a saved board was loaded).
 */
export async function initPersistence(store: Store): Promise<{ restored: boolean; persistence: Persistence }> {
  let db: IDBDatabase | null = null;
  let restored = false;
  /** Asset ids known to be in the database. */
  const persisted = new Set<string>();
  let savedTheme: ThemeName | null = null;

  try {
    db = await openDb();
    const tx = db.transaction(['kv', 'assets'], 'readonly');
    const [saved, storedAssets] = await Promise.all([
      wrap<unknown>(tx.objectStore('kv').get(BOARD_KEY)),
      wrap<unknown[]>(tx.objectStore('assets').getAll()),
    ]);
    if (isRecord(saved)) {
      const doc = sanitizeDocument(saved.document);
      const needed = referencedAssetIds(doc.elements);
      const orphans: string[] = [];
      for (const raw of storedAssets) {
        const asset = toAsset(raw);
        if (!asset) continue;
        if (needed.has(asset.id)) {
          store.assets.put(asset);
          persisted.add(asset.id);
        } else {
          orphans.push(asset.id);
        }
      }
      store.loadDocument(doc);
      store.setPrefs(sanitizeStyle(saved.prefs, defaultPrefs()));
      if (saved.theme === 'light' || saved.theme === 'dark') savedTheme = saved.theme;
      restored = true;
      if (orphans.length > 0) {
        try {
          const del = db.transaction('assets', 'readwrite');
          for (const id of orphans) del.objectStore('assets').delete(id);
          await done(del);
        } catch {
          // Cleanup is best effort.
        }
      }
    }
  } catch {
    // Persistence unavailable; keep going in memory.
  }
  store.setTheme(savedTheme ?? osTheme());

  const database = db;
  if (!database) return { restored, persistence: NOOP };

  let timer: ReturnType<typeof setTimeout> | null = null;
  let dirty = false;
  let queue: Promise<void> = Promise.resolve();

  const save = async (): Promise<void> => {
    if (!dirty) return;
    dirty = false;
    try {
      const fresh = store.assets.all().filter((a) => !persisted.has(a.id));
      const tx = database.transaction(['kv', 'assets'], 'readwrite');
      tx.objectStore('kv').put(
        { document: store.toDocument(), prefs: store.prefs, theme: store.theme, savedAt: Date.now() },
        BOARD_KEY,
      );
      for (const a of fresh) {
        tx.objectStore('assets').put({ id: a.id, blob: a.blob, mime: a.mime, name: a.name });
      }
      await done(tx);
      for (const a of fresh) persisted.add(a.id);
    } catch {
      dirty = true; // retry on the next change / flush
    }
  };

  const flush = (): Promise<void> => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    queue = queue.then(save);
    return queue;
  };

  const unsubscribe = store.subscribe((changed) => {
    if (!WATCHED.some((k) => changed.has(k))) return;
    dirty = true;
    if (timer === null) {
      timer = setTimeout(() => {
        timer = null;
        void flush();
      }, SAVE_DELAY_MS);
    }
  });

  const onHide = (): void => {
    if (document.visibilityState === 'hidden') void flush();
  };
  const onPageHide = (): void => {
    void flush();
  };
  document.addEventListener('visibilitychange', onHide);
  window.addEventListener('pagehide', onPageHide);

  return {
    restored,
    persistence: {
      flush,
      dispose: () => {
        unsubscribe();
        if (timer !== null) clearTimeout(timer);
        timer = null;
        document.removeEventListener('visibilitychange', onHide);
        window.removeEventListener('pagehide', onPageHide);
      },
    },
  };
}
