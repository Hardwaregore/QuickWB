/**
 * Where the home page's boards are: IndexedDB (signed out) or the account.
 * Account boards, their files and thumbnails stay in memory: nothing of them is
 * written to browser storage.
 */
import type { BoardMeta, PublicUser, User } from '../../server/protocol';
import { errorText as apiErrorText, ApiFailure, type Api } from '../account/api';
import { orgInvitationNotices } from '../account/orgnotices';
import { openShareDialog } from '../collab/sharedialog';
import { downloadAsset, loadBoard, readBoardData } from '../account/load';
import { boardName, createCapture, uploadBoard } from '../account/transfer';
import { AssetStore } from '../core/assets';
import { defaultPrefs } from '../core/elements';
import { sanitizeDocument } from '../core/serialize';
import type { Asset, ThemeName } from '../core/types';
import { MINE_TITLE, type HomeBoard } from './boardlist';
import type { HomeBackend, HomeDestination } from './home';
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
    // As it was saved last; the copy's files get ids of their own.
    async duplicate(id, name) {
      const { saved, assets } = await readSnapshot(db, id);
      const record = isRecord(saved) ? saved : { document: { elements: [] }, prefs: defaultPrefs(), theme: theme() };
      return createLocalBoard(db, { name, record, assets });
    },
    failed: () => false,
    errorText: () => 'This browser could not do that (is its storage full?).',
  };
}

export interface AccountHomeOptions {
  readonly api: Api;
  /** The signed-in user, whose boards these are. */
  readonly user: PublicUser;
  readonly theme: () => ThemeName;
  /** True when the signed-in user is still the one whose boards are shown. */
  readonly sameUser: () => Promise<boolean>;
  /** The signed-in user in full: with it, boards the user may manage can be shared from the list (the Share dialog). */
  readonly me?: User;
}

/** A board of the account as the home page shows it. The owner is only named when it is somebody else. */
export function toHomeBoard(meta: BoardMeta, avatarUrl: (user: PublicUser) => string | null): HomeBoard {
  // "Shared" on the card means other people, not that an agent's token makes the board live.
  const { id, name, updatedAt, access, owner, org, withOthers } = meta;
  const board = { id, name, updatedAt, access: { role: access.role, manage: access.manage, via: access.via }, shared: withOthers };
  return {
    ...board,
    ...(access.role === 'owner'
      ? {}
      : { owner: { id: owner.id, username: owner.username, displayName: owner.displayName, avatar: owner.avatar, avatarUrl: avatarUrl(owner) } }),
    ...(org ? { org: { id: org.id, name: org.name } } : {}),
  };
}

export function accountBackend({ api, user, theme, sameUser, me }: AccountHomeOptions): HomeBackend {
  /** The names of the boards listed last (the Share dialog's title). */
  const names = new Map<string, string>();
  /** Another account (or none) took over this browser: show that one instead. */
  const ensureUser = async (): Promise<boolean> => {
    if (await sameUser()) return true;
    location.reload();
    return false;
  };
  const signedOut = (): ApiFailure => new ApiFailure(401, 'unauthenticated', '');
  const themeOf = (value: unknown): ThemeName | null => (value === 'light' || value === 'dark' ? value : null);

  return {
    async list() {
      if (!(await ensureUser())) return [];
      const boards = await api.listBoards();
      names.clear();
      for (const b of boards) names.set(b.id, b.name);
      return boards.map((meta) => toHomeBoard(meta, (owner) => api.avatarUrl(owner)));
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
      // A shared board looks the way this user last had it.
      return { doc: read.doc, theme: themeOf(record.view?.theme) ?? read.theme ?? theme(), assets };
    },
    async create(name, where) {
      if (!(await ensureUser())) throw signedOut();
      const meta = await api.createBoard(boardName(name), where ?? undefined);
      // Carry the theme over; a board without it is fine too. A shared board is never saved whole.
      if (!meta.shared) {
        const data = { document: { elements: [] }, prefs: defaultPrefs(), theme: theme() };
        await api.saveBoard(meta.id, JSON.stringify({ version: meta.version, data, assetIds: [] })).catch(() => undefined);
      }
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
      if (!(await ensureUser())) throw signedOut();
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
    offline: (err) => err instanceof ApiFailure && err.status === 0,

    /** A copy of anything the user can open, as a board of their own (downloaded and uploaded again). */
    async duplicate(id, name) {
      if (!(await ensureUser())) throw signedOut();
      const board = await loadBoard(api, id);
      const assets = new AssetStore();
      for (const a of board.assets) assets.put(a);
      const source = { toDocument: () => board.doc, prefs: board.prefs, theme: board.theme ?? theme(), assets };
      const { meta, skipped } = await uploadBoard(api, name, createCapture(source)());
      if (skipped > 0) throw new ApiFailure(413, 'error', `The board was copied, but ${skipped} file(s) could not be copied.`);
      return meta.id;
    },
    /** The Share dialog of a board; resolves when it is closed (the page then reads the list again). */
    ...(me
      ? {
          async share(id: string) {
            if (!(await ensureUser())) return;
            await openShareDialog({ api, boardId: id, boardName: names.get(id) ?? '', me });
          },
        }
      : {}),
    /** Invitations to organizations, with Accept and Decline. A server that cannot say has none to show. */
    async notices() {
      try {
        return await orgInvitationNotices(api);
      } catch {
        return [];
      }
    },
    /** Somebody invited to a board takes themselves off it. Already gone counts as done. */
    async leave(id) {
      if (!(await ensureUser())) throw signedOut();
      await api.sharing.remove(id, user.id).catch((err: unknown) => {
        if (!(err instanceof ApiFailure) || err.status !== 404) throw err;
      });
    },
    /**
     * The user's own boards, and the organizations they may make boards in: their
     * admins, and plain members where the organization lets members do so. A
     * server that cannot say (or has no organizations) means no choice is offered.
     */
    async destinations() {
      const personal: HomeDestination = { id: null, name: MINE_TITLE };
      try {
        const orgs = (await api.orgs.list()).filter((org) => org.status === 'active');
        const open = await Promise.all(
          orgs.map(async (org) => {
            if (org.role !== 'member') return true;
            try {
              return (await api.orgs.get(org.id)).policy.membersCreateBoards;
            } catch {
              return false;
            }
          }),
        );
        return [personal, ...orgs.filter((_, i) => open[i]).map((org) => ({ id: org.id, name: org.name }))];
      } catch {
        return [personal];
      }
    },
  };
}
