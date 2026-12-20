/**
 * From the store to the server: the capture that sync.ts saves, and the upload
 * of a whole board as a new one (copying this browser's board into an account,
 * "Keep mine as a copy"). DOM-free.
 *
 * The server only takes asset ids matching ID_PATTERN, while an opened .qwb file
 * may carry any string: such ids are replaced in what is sent (not in the store).
 */
import { BOARD_NAME_MAX, ID_PATTERN, MAX_ASSET_BYTES, type BoardMeta } from '../../server/protocol';
import { assetFromBlob } from '../core/assets';
import { referencedAssetIds } from '../core/serialize';
import type { Asset, DocumentData, Style, ThemeName } from '../core/types';
import { ApiFailure, type Api } from './api';
import { plainName } from './api-wire';
import type { Capture } from './sync';

export interface BoardSource {
  toDocument(): DocumentData;
  readonly prefs: Style;
  readonly theme: ThemeName;
  readonly assets: { get(id: string): Asset | undefined };
}

/**
 * `held` ids (failed downloads) stay listed even when nothing references them
 * any more, so that an undo cannot find its file deleted on the server.
 */
export function createCapture(source: BoardSource, held: Iterable<string> = []): () => Capture {
  const kept = new Set(held);
  /** original id -> id sent to the server, and back */
  const sent = new Map<string, string>();
  const original = new Map<string, string>();
  const rename = (id: string): string => {
    if (ID_PATTERN.test(id)) return id;
    let safe = sent.get(id);
    if (safe === undefined) {
      safe = assetFromBlob(new Blob(), '').id;
      sent.set(id, safe);
      original.set(safe, id);
    }
    return safe;
  };
  return () => {
    const doc = source.toDocument();
    const elements = doc.elements.map((el) => {
      if (el.type !== 'image' && el.type !== 'file') return el;
      const assetId = rename(el.assetId);
      return assetId === el.assetId ? el : { ...el, assetId };
    });
    return {
      data: { document: { elements, camera: doc.camera }, prefs: source.prefs, theme: source.theme },
      assetIds: [...new Set([...referencedAssetIds(elements), ...[...kept].map(rename)])],
      asset: (id) => {
        const asset = source.assets.get(original.get(id) ?? id);
        return asset && asset.id !== id ? { ...asset, id } : asset;
      },
    };
  };
}

/** A name the server takes: trimmed, without the characters it refuses (protocol.ts NAME_CONTROL), within the limit. */
export function boardName(name: string, suffix = ''): string {
  const base = plainName(name).trim() || 'Board';
  return `${base.slice(0, BOARD_NAME_MAX - suffix.length)}${suffix}`;
}

export interface Uploaded {
  readonly meta: BoardMeta;
  /** Files that are not in the new board (too large, or never downloaded). */
  readonly skipped: number;
}

/** Create a board holding `capture`. On failure the half-made board is removed again (best effort). */
export async function uploadBoard(api: Api, name: string, capture: Capture): Promise<Uploaded> {
  const meta = await api.createBoard(boardName(name));
  try {
    const sent = new Set<string>();
    const tooLarge = new Set<string>();
    const upload = async (id: string): Promise<void> => {
      const asset = capture.asset(id);
      if (!asset || tooLarge.has(id)) return;
      if (asset.blob.size > MAX_ASSET_BYTES) {
        tooLarge.add(id);
        return;
      }
      try {
        await api.putAsset(meta.id, id, asset);
        sent.add(id);
      } catch (err) {
        if (!(err instanceof ApiFailure) || err.code !== 'too_large') throw err;
        tooLarge.add(id);
      }
    };
    for (const id of capture.assetIds) await upload(id);
    const saved = await api.saveBoard(meta.id, JSON.stringify({ version: meta.version, data: capture.data, assetIds: capture.assetIds }));
    for (const id of saved.missingAssets) await upload(id);
    return { meta: { ...meta, version: saved.version }, skipped: capture.assetIds.filter((id) => !sent.has(id)).length };
  } catch (err) {
    await api.deleteBoard(meta.id).catch(() => undefined);
    throw err;
  }
}
