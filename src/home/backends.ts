/**
 * Where the home page's boards are: IndexedDB (signed out) or the account.
 * Account boards, their files and thumbnails stay in memory: nothing of them is
 * written to browser storage.
 */
import { errorText as apiErrorText, ApiFailure, type Api } from '../account/api';
import { downloadAsset, readBoardData } from '../account/load';
import { boardName, createCapture, uploadBoard } from '../account/transfer';
import { AssetStore } from '../core/assets';
import { defaultPrefs } from '../core/elements';
import { sanitizeDocument } from '../core/serialize';
import type { Asset, ThemeName } from '../core/types';
import type { HomeBackend } from './home';
import {
  createLocalBoard,
  deleteLocalBoard,
  isRecord,
  loadCatalog,
  lockManager,
  openDb,
  readSnapshot,
  removeOrphans,
  renameLocalBoard,
  withCleanupLock,
} from './localboards';
import { thumbnailAssetIds } from './thumbnail';

const OPEN_TIMEOUT_MS = 2500;

/** null when this browser has no usable storage. */
export async function localBackend(theme: () => ThemeName): Promise<HomeBackend | null> {
  let db: IDBDatabase;
  try {
    db = await new Promise<IDBDatabase>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('indexedDB did not answer')), OPEN_TIMEOUT_MS);
      openDb().then(
        (opened) => {
          clearTimeout(timer);
          resolve(opened);
        },
        (err: unknown) => {
          clearTimeout(timer);
          reject(err);
        },
      );
    });
    const locks = lockManager();
    // Files left over from boards that were changed since.
    await withCleanupLock(locks, () => removeOrphans(db, locks));
  } catch (err) {
    console.warn('Persistence unavailable', err);
    return null;
  }

  return {
    async list() {
      return (await loadCatalog(db)).boards.map(({ id, name, updatedAt }) => ({ id, name, updatedAt }));
    },
    async thumbnail(id) {
      const { saved, assets } = await readSnapshot(db, id);
      const record = isRecord(saved) ? saved : {};
      return {
        doc: sanitizeDocument(record.document),
        theme: record.theme === 'light' || record.theme === 'dark' ? record.theme : theme(),
        assets,
      };
    },
    create: (name) => createLocalBoard(db, { name, record: { document: { elements: [] }, prefs: defaultPrefs(), theme: theme() } }),
    rename: (id, name) => renameLocalBoard(db, id, name),
    remove: (id) => deleteLocalBoard(db, id),
    importBoard: (name, doc, assets) =>
      createLocalBoard(db, { name, record: { document: doc, prefs: defaultPrefs(), theme: theme() }, assets }),
    failed: () => false,
    errorText: () => 'This browser could not do that (is its storage full?).',
  };
}

export interface AccountHomeOptions {
  readonly api: Api;
  readonly theme: () => ThemeName;
  /** True when the signed-in user is still the one whose boards are shown. */
  readonly sameUser: () => Promise<boolean>;
}

export function accountBackend({ api, theme, sameUser }: AccountHomeOptions): HomeBackend {
  /** Another account (or none) took over this browser: show that one instead. */
  const ensureUser = async (): Promise<boolean> => {
    if (await sameUser()) return true;
    location.reload();
    return false;
  };

  return {
    async list() {
      if (!(await ensureUser())) return [];
      const boards = await api.listBoards();
      return boards
        .sort((a, b) => b.updatedAt - a.updatedAt)
        .map(({ id, name, updatedAt }) => ({ id, name, updatedAt }));
    },
    async thumbnail(id) {
      const record = await api.getBoard(id);
      const read = readBoardData(record);
      const needed = thumbnailAssetIds(read.doc.elements);
      const assets: Asset[] = [];
      for (const meta of record.assets) {
        if (!needed.has(meta.id)) continue;
        const asset = await downloadAsset(api, id, meta);
        if (asset) assets.push(asset);
      }
      return { doc: read.doc, theme: read.theme ?? theme(), assets };
    },
    async create(name) {
      if (!(await ensureUser())) throw new ApiFailure(401, 'unauthenticated', '');
      const meta = await api.createBoard(boardName(name));
      // Carry the theme over; a board without it is fine too.
      const data = { document: { elements: [] }, prefs: defaultPrefs(), theme: theme() };
      await api.saveBoard(meta.id, JSON.stringify({ version: meta.version, data, assetIds: [] })).catch(() => undefined);
      return meta.id;
    },
    async rename(id, name) {
      await api.renameBoard(id, boardName(name));
    },
    async remove(id) {
      if (!(await ensureUser())) return 'kept';
      await api.deleteBoard(id).catch((err: unknown) => {
        if (!(err instanceof ApiFailure) || err.status !== 404) throw err;
      });
      return 'deleted';
    },
    async importBoard(name, doc, files) {
      if (!(await ensureUser())) throw new ApiFailure(401, 'unauthenticated', '');
      const assets = new AssetStore();
      for (const a of files) assets.put(a);
      const source = { toDocument: () => doc, prefs: defaultPrefs(), theme: theme(), assets };
      const { meta, skipped } = await uploadBoard(api, name, createCapture(source)());
      if (skipped > 0) throw new ApiFailure(413, 'error', `The board was imported, but ${skipped} file(s) could not be uploaded.`);
      return meta.id;
    },
    failed(err) {
      if (!(err instanceof ApiFailure) || err.status !== 401) return false;
      location.reload(); // The page that comes says what happened.
      return true;
    },
    errorText: apiErrorText,
  };
}
