/**
 * Opens a board of the signed-in user. DOM-free (unit-tested). Everything from
 * the server goes through the sanitisers of core/serialize.ts.
 *
 * A board that cannot be read (request failed, data that is not a board) throws:
 * the caller must then not save over it. An asset that cannot be downloaded does
 * not fail the load; its id is reported in `held`, which keeps it listed (and so
 * stored) on every save; one the server never received is also in `missing`.
 *
 * A shared board (the record has `live`) is opened live (collab/liveboard.ts):
 * its camera, preferences and theme are this person's own (BoardRecord.view),
 * falling back to the stored board's.
 */
import type { AiTool, BoardMeta, BoardRecord } from '../../server/protocol';
import { defaultPrefs } from '../core/elements';
import { referencedAssetIds, sanitizeDocument, sanitizeStyle } from '../core/serialize';
import type { Asset, DocumentData, Style, ThemeName } from '../core/types';
import { ApiFailure, isTransient, type Api } from './api';

export const FIRST_BOARD_NAME = 'My board';
const DOWNLOADS_AT_ONCE = 4;

export interface LoadedBoard {
  readonly meta: BoardMeta;
  readonly doc: DocumentData;
  readonly prefs: Style;
  /** null: the board has no saved theme. */
  readonly theme: ThemeName | null;
  readonly assets: readonly Asset[];
  /** Asset ids the server has. */
  readonly known: readonly string[];
  /** Referenced assets this browser could not get. */
  readonly held: readonly string[];
  /** Those of `held` the server does not have either (their upload never worked). */
  readonly missing: readonly string[];
  /** Elements the sanitiser had to drop. */
  readonly dropped: number;
  /** Never saved yet. */
  readonly fresh: boolean;
  /** AI tools the board's organization turned off for this user here (BoardRecord.aiOff; [] for a personal board). Solve wiring. */
  readonly aiOff: readonly AiTool[];
  /** The record as the server sent it (a live board's engine starts from it). */
  readonly record: BoardRecord;
}

export class BoardLoadError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BoardLoadError';
  }
}

/**
 * The last-opened board, else the user's own newest one (not somebody else's
 * that happened to change last), else the newest they can open, else a new
 * "My board".
 */
export async function chooseBoard(api: Api, lastId: string | undefined): Promise<BoardMeta> {
  const boards = await api.listBoards();
  const byAge = [...boards].sort((a, b) => b.updatedAt - a.updatedAt);
  const newest = byAge.find((b) => b.access.role === 'owner') ?? byAge[0];
  return boards.find((b) => b.id === lastId) ?? newest ?? (await api.createBoard(FIRST_BOARD_NAME));
}

/** A live board's own view for this person (BoardRecord.view) over the stored board's. */
export function withOwnView(
  record: Pick<BoardRecord, 'live' | 'view'>,
  read: Pick<LoadedBoard, 'doc' | 'prefs' | 'theme'>,
): Pick<LoadedBoard, 'doc' | 'prefs' | 'theme'> {
  const view = record.live ? record.view : null;
  if (!view) return read;
  const camera = sanitizeDocument({ elements: [], camera: view.camera }).camera ?? read.doc.camera;
  const doc: DocumentData = camera ? { elements: read.doc.elements, camera } : { elements: read.doc.elements };
  const theme = view.theme === 'light' || view.theme === 'dark' ? view.theme : read.theme;
  return { doc, prefs: sanitizeStyle(view.prefs, read.prefs), theme };
}

function isRec(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** The document, preferences and theme of a record; throws BoardLoadError for anything that is not a board. */
export function readBoardData(record: BoardRecord): Pick<LoadedBoard, 'doc' | 'prefs' | 'theme' | 'dropped' | 'fresh'> {
  const data: unknown = record.data;
  if (data === null) return { doc: { elements: [] }, prefs: defaultPrefs(), theme: null, dropped: 0, fresh: true };
  if (!isRec(data) || !isRec(data.document) || !Array.isArray(data.document.elements)) {
    throw new BoardLoadError('The saved board is damaged and cannot be read.');
  }
  const stored = data.document.elements.length;
  const doc = sanitizeDocument(data.document);
  if (stored > 0 && doc.elements.length === 0) throw new BoardLoadError('Nothing on the saved board can be read.');
  return {
    doc,
    prefs: sanitizeStyle(data.prefs, defaultPrefs()),
    theme: data.theme === 'light' || data.theme === 'dark' ? data.theme : null,
    dropped: stored - doc.elements.length,
    fresh: false,
  };
}

/** Download one asset, trying again once after a passing failure. null when it cannot be had. */
export async function downloadAsset(api: Api, boardId: string, meta: { id: string; name: string; mime: string }): Promise<Asset | null> {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const bytes = await api.getAsset(boardId, meta.id);
      return { id: meta.id, name: meta.name, mime: meta.mime, blob: new Blob([bytes], { type: meta.mime }) };
    } catch (err) {
      // An ended session is not a missing file: the whole load has to be redone.
      if (err instanceof ApiFailure && err.status === 401) throw err;
      if (!isTransient(err)) break;
    }
  }
  return null;
}

export async function loadBoard(api: Api, id: string, progress?: (done: number, total: number) => void): Promise<LoadedBoard> {
  const record = await api.getBoard(id);
  const stored = readBoardData(record);
  const read = { ...stored, ...withOwnView(record, stored) };
  const files = new Map(record.assets.map((a) => [a.id, a] as const));
  const needed = [...referencedAssetIds(read.doc.elements)];
  const assets: Asset[] = [];
  const held: string[] = [];
  const missing: string[] = [];
  let next = 0;
  let done = 0;
  const worker = async (): Promise<void> => {
    while (next < needed.length) {
      const assetId = needed[next++];
      const meta = files.get(assetId);
      const asset = meta ? await downloadAsset(api, id, meta) : null;
      if (asset) assets.push(asset);
      else {
        held.push(assetId);
        if (!meta) missing.push(assetId);
      }
      progress?.(++done, needed.length);
    }
  };
  await Promise.all(Array.from({ length: Math.min(DOWNLOADS_AT_ONCE, needed.length) }, worker));
  return { meta: record.meta, ...read, assets, known: [...files.keys()], held, missing, aiOff: record.aiOff, record };
}
