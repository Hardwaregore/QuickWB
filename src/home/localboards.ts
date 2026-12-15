/**
 * The boards kept in this browser (signed out): the IndexedDB layout, the
 * per-board locks and the cleanup of unused files.
 *
 * Database 'quickwb', version 1:
 *   objectStore 'kv'     : 'board'      -> the FIRST board (the only one of older versions)
 *                          'board:<id>' -> every further board
 *                            { document: DocumentData, prefs, theme, savedAt }
 *                          'meta:<id>'  -> { name?, deleted? }, apart from the board
 *                            so that autosave never touches it
 *   objectStore 'assets' : key = asset id -> { id, blob, mime, name, storedAt }
 *
 * Assets are shared: one is removed only when NO board record mentions it, and
 * only while no tab has a board open (such a tab may still undo a deletion).
 * Where the browser cannot tell (no navigator.locks), only assets older than
 * ORPHAN_GRACE_MS go.
 *
 * A deleted board stays marked as deleted: a tab that still has it open (only
 * possible without locks) can then not bring it back.
 */
import { referencedAssetIds, sanitizeDocument } from '../core/serialize';
import type { Asset } from '../core/types';

export const DB_NAME = 'quickwb';
export const FIRST_ID = 'first';
export const FIRST_NAME = 'My board';
export const UNTITLED_NAME = 'Untitled board';
/** Without Web Locks, orphan assets stored more recently than this are kept. */
export const ORPHAN_GRACE_MS = 24 * 60 * 60 * 1000;
export const NAME_MAX = 120;

const GC_LOCK = 'quickwb-gc';
/** The first board keeps the lock name of older versions: an old tab and a new one never both write it. */
const BOARD_LOCK = 'quickwb-board';

export const recordKey = (id: string): string => (id === FIRST_ID ? 'board' : `board:${id}`);
export const metaKey = (id: string): string => `meta:${id}`;
export const lockName = (id: string): string => (id === FIRST_ID ? BOARD_LOCK : `${BOARD_LOCK}:${id}`);

export function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function idOfRecordKey(key: string): string | null {
  if (key === 'board') return FIRST_ID;
  return key.startsWith('board:') && key.length > 6 ? key.slice(6) : null;
}

// ------------------------------------------------------------------- catalog

export interface LocalBoard {
  readonly id: string;
  /** null: never named. */
  readonly customName: string | null;
  readonly name: string;
  /** ms since the epoch; 0 when unknown. */
  readonly updatedAt: number;
  readonly record: unknown;
}

export interface Catalog {
  /** Newest first. */
  readonly boards: readonly LocalBoard[];
  /** Ids that have ever been used, deleted ones included. */
  readonly used: ReadonlySet<string>;
  readonly deleted: ReadonlySet<string>;
}

/** What the 'kv' store holds, from its [key, value] pairs. */
export function readCatalog(entries: Iterable<readonly [string, unknown]>): Catalog {
  const records = new Map<string, unknown>();
  const metas = new Map<string, Record<string, unknown>>();
  for (const [key, value] of entries) {
    const id = idOfRecordKey(key);
    if (id !== null) records.set(id, value);
    else if (key.startsWith('meta:') && isRecord(value)) metas.set(key.slice(5), value);
  }
  const deleted = new Set([...metas].filter(([, m]) => m.deleted === true).map(([id]) => id));
  const boards: LocalBoard[] = [];
  for (const [id, record] of records) {
    if (deleted.has(id)) continue;
    const name = metas.get(id)?.name;
    const customName = typeof name === 'string' && name.trim() ? name.trim().slice(0, NAME_MAX) : null;
    const savedAt = isRecord(record) ? record.savedAt : 0;
    boards.push({
      id,
      customName,
      name: customName ?? (id === FIRST_ID ? FIRST_NAME : UNTITLED_NAME),
      updatedAt: typeof savedAt === 'number' && Number.isFinite(savedAt) && savedAt > 0 ? savedAt : 0,
      record,
    });
  }
  boards.sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id));
  return { boards, used: new Set([...records.keys(), ...metas.keys()]), deleted };
}

/**
 * The board to open. `wanted` (from the address) is taken or nothing: null when
 * there is no such board. Without it: the one remembered, else the newest, else
 * the first board while it was never used; null when a new one has to be made.
 */
export function pickBoard(catalog: Catalog, wanted: string | null, remembered: string | null): string | null {
  const exists = (id: string): boolean =>
    catalog.boards.some((b) => b.id === id) || (id === FIRST_ID && !catalog.used.has(FIRST_ID));
  if (wanted !== null) return exists(wanted) ? wanted : null;
  if (remembered !== null && exists(remembered)) return remembered;
  return catalog.boards[0]?.id ?? (catalog.used.has(FIRST_ID) ? null : FIRST_ID);
}

/** "Untitled board", else "Untitled board 2", ... */
export function freeName(taken: Iterable<string>, base = UNTITLED_NAME): string {
  const have = new Set(taken);
  if (!have.has(base)) return base;
  let n = 2;
  while (have.has(`${base} ${n}`)) n++;
  return `${base} ${n}`;
}

// ------------------------------------------------------------- unused assets

/** Every asset id a stored record mentions; null when the record cannot be read. */
export function recordAssetIds(record: unknown): Set<string> | null {
  if (!isRecord(record) || !isRecord(record.document) || !Array.isArray(record.document.elements)) return null;
  // Both as stored (an element this version cannot read keeps its file) and as loaded.
  const ids = referencedAssetIds(sanitizeDocument(record.document).elements);
  for (const el of record.document.elements as unknown[]) {
    if (isRecord(el) && typeof el.assetId === 'string') ids.add(el.assetId);
  }
  return ids;
}

/**
 * Ids of stored assets no board uses. Nothing at all when one board cannot be
 * read. With `minAge`, only assets stored longer ago than that.
 */
export function orphanedAssets(
  catalog: Catalog,
  stored: readonly unknown[],
  opts: { now: number; minAge?: number },
): string[] {
  const used = new Set<string>();
  for (const board of catalog.boards) {
    const ids = recordAssetIds(board.record);
    if (!ids) return [];
    for (const id of ids) used.add(id);
  }
  return stored.flatMap((raw) => {
    if (!isRecord(raw) || typeof raw.id !== 'string' || used.has(raw.id)) return [];
    const at = typeof raw.storedAt === 'number' && Number.isFinite(raw.storedAt) ? raw.storedAt : 0;
    return opts.minAge === undefined || opts.now - at > opts.minAge ? [raw.id] : [];
  });
}

// ------------------------------------------------------------------ database

export function wrap<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export function done(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}

export function openDb(): Promise<IDBDatabase> {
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

export async function loadCatalog(db: IDBDatabase): Promise<Catalog> {
  const kv = db.transaction('kv', 'readonly').objectStore('kv');
  const [keys, values] = await Promise.all([wrap(kv.getAllKeys()), wrap<unknown[]>(kv.getAll())]);
  return readCatalog(keys.map((key, i) => [String(key), values[i]] as const));
}

export function toAsset(v: unknown): Asset | null {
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

export const assetRecord = (a: Asset, now: number) => ({ id: a.id, blob: a.blob, mime: a.mime, name: a.name, storedAt: now });

export interface Snapshot {
  /** The board's record (undefined when never saved). */
  readonly saved: unknown;
  /** The assets that record mentions. */
  readonly assets: Asset[];
  /** Ids of every stored asset. */
  readonly keys: ReadonlySet<string>;
}

export async function readSnapshot(db: IDBDatabase, id: string): Promise<Snapshot> {
  const tx = db.transaction(['kv', 'assets'], 'readonly');
  const store = tx.objectStore('assets');
  const [saved, keys] = await Promise.all([
    wrap<unknown>(tx.objectStore('kv').get(recordKey(id))),
    wrap(store.getAllKeys()),
  ]);
  const needed = recordAssetIds(saved) ?? new Set<string>();
  const raw = await Promise.all([...needed].map((assetId) => wrap<unknown>(store.get(assetId))));
  return { saved, assets: raw.flatMap((v) => toAsset(v) ?? []), keys: new Set(keys.map(String)) };
}

// --------------------------------------------------------------------- locks

export function lockManager(): LockManager | null {
  try {
    return 'locks' in navigator && navigator.locks ? navigator.locks : null;
  } catch {
    return null;
  }
}

/**
 * Take the lock if it is free right now: resolves with its release function, or
 * null when another tab holds it (or locks fail). Never released = held for the
 * tab's lifetime.
 */
export function tryLock(locks: LockManager, name: string): Promise<(() => void) | null> {
  return new Promise((resolve) => {
    locks
      .request(name, { ifAvailable: true }, (lock) => {
        if (!lock) {
          resolve(null);
          return undefined;
        }
        return new Promise<void>((release) => resolve(() => release()));
      })
      .catch(() => resolve(null));
  });
}

/** One tab at a time cleans up, or takes a board while nobody cleans up. */
export function withCleanupLock<T>(locks: LockManager | null, work: () => Promise<T>): Promise<T> {
  return locks ? (locks.request(GC_LOCK, work) as Promise<T>) : work();
}

/**
 * Remove the assets no board uses (best effort). Call inside withCleanupLock,
 * before taking a board lock: with any board open anywhere nothing is removed.
 */
export async function removeOrphans(db: IDBDatabase, locks: LockManager | null): Promise<void> {
  try {
    let minAge: number | undefined = ORPHAN_GRACE_MS;
    if (locks && typeof locks.query === 'function') {
      const { held } = await locks.query();
      if (held?.some((l) => l.name === BOARD_LOCK || l.name?.startsWith(`${BOARD_LOCK}:`))) return;
      minAge = undefined;
    }
    // One transaction: no board can be saved between reading the boards and deleting.
    const tx = db.transaction(['kv', 'assets'], 'readwrite');
    const kv = tx.objectStore('kv');
    const assets = tx.objectStore('assets');
    const [keys, values, stored] = await Promise.all([
      wrap(kv.getAllKeys()),
      wrap<unknown[]>(kv.getAll()),
      wrap<unknown[]>(assets.getAll()),
    ]);
    const catalog = readCatalog(keys.map((key, i) => [String(key), values[i]] as const));
    for (const id of orphanedAssets(catalog, stored, { now: Date.now(), minAge })) assets.delete(id);
    // What a tab without locks wrote into a deleted board.
    if (minAge === undefined) for (const id of catalog.deleted) kv.delete(recordKey(id));
    await done(tx);
  } catch {
    // Cleanup is best effort.
  }
}

// ------------------------------------------------------------------- changes

function randomId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(12));
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

export interface NewLocalBoard {
  readonly name: string;
  /** { document, prefs, theme } */
  readonly record: Record<string, unknown>;
  readonly assets?: readonly Asset[];
}

/**
 * Files to be stored for a new board, and its record: an id another file of
 * this browser already has gets a new one (an imported file is untrusted and
 * must not replace another board's files).
 */
export function withFreshAssetIds(
  record: Record<string, unknown>,
  assets: readonly Asset[],
  taken: ReadonlySet<string>,
  makeId: () => string,
): { record: Record<string, unknown>; assets: Asset[] } {
  const renamed = new Map<string, string>();
  const out = assets.map((a) => {
    if (!taken.has(a.id)) return a;
    const id = makeId();
    renamed.set(a.id, id);
    return { ...a, id };
  });
  const doc = record.document;
  if (renamed.size === 0 || !isRecord(doc) || !Array.isArray(doc.elements)) return { record, assets: out };
  const elements = (doc.elements as unknown[]).map((el) => {
    const id = isRecord(el) && typeof el.assetId === 'string' ? renamed.get(el.assetId) : undefined;
    return id === undefined ? el : { ...(el as Record<string, unknown>), assetId: id };
  });
  return { record: { ...record, document: { ...doc, elements } }, assets: out };
}

/** Store a new board with its files; resolves with its id. */
export async function createLocalBoard(db: IDBDatabase, board: NewLocalBoard): Promise<string> {
  const locks = lockManager();
  const catalog = await loadCatalog(db);
  let id = randomId();
  let release: (() => void) | null = null;
  if (!catalog.used.has(FIRST_ID)) {
    // Not while a tab has the (still unsaved) first board open: its autosave would take this one over.
    release = locks ? await tryLock(locks, lockName(FIRST_ID)) : null;
    if (!locks || release) id = FIRST_ID;
  }
  try {
    const now = Date.now();
    const taken = await wrap(db.transaction('assets', 'readonly').objectStore('assets').getAllKeys());
    const { record, assets } = withFreshAssetIds(board.record, board.assets ?? [], new Set(taken.map(String)), randomId);
    const tx = db.transaction(['kv', 'assets'], 'readwrite');
    tx.objectStore('kv').put({ ...record, savedAt: now }, recordKey(id));
    tx.objectStore('kv').put({ name: board.name.slice(0, NAME_MAX) }, metaKey(id));
    for (const asset of assets) tx.objectStore('assets').put(assetRecord(asset, now));
    await done(tx);
    return id;
  } finally {
    release?.();
  }
}

export async function renameLocalBoard(db: IDBDatabase, id: string, name: string): Promise<void> {
  const tx = db.transaction('kv', 'readwrite');
  tx.objectStore('kv').put({ name: name.slice(0, NAME_MAX) }, metaKey(id));
  await done(tx);
}

/** 'open': a tab has the board open (its autosave would be lost), nothing was deleted. */
export async function deleteLocalBoard(db: IDBDatabase, id: string): Promise<'deleted' | 'open'> {
  const locks = lockManager();
  let release: (() => void) | null = null;
  if (locks) {
    release = await tryLock(locks, lockName(id));
    if (!release) return 'open';
  }
  try {
    const tx = db.transaction('kv', 'readwrite');
    tx.objectStore('kv').put({ deleted: true }, metaKey(id));
    tx.objectStore('kv').delete(recordKey(id));
    await done(tx);
  } finally {
    release?.();
  }
  await withCleanupLock(locks, () => removeOrphans(db, locks));
  return 'deleted';
}
