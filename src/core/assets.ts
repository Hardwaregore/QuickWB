/**
 * In-memory registry of binary assets (image / file payloads).
 * Persistence (IndexedDB) lives in io/persist.ts. Owner: store agent.
 */
import type { Asset } from './types';

const TODO = (): never => {
  throw new Error('not implemented');
};

export class AssetStore {
  /** Called with the asset id whenever an asset is added or removed. */
  onChange: ((id: string) => void) | null = null;

  get(id: string): Asset | undefined {
    return TODO();
  }
  has(id: string): boolean {
    return TODO();
  }
  /** Add (or replace) an asset. */
  put(asset: Asset): void {
    TODO();
  }
  delete(id: string): void {
    TODO();
  }
  all(): Asset[] {
    return TODO();
  }
  clear(): void {
    TODO();
  }
}

/** Create an Asset with a fresh id from a Blob/File. */
export function assetFromBlob(blob: Blob, name: string, mime?: string): Asset {
  return TODO();
}
