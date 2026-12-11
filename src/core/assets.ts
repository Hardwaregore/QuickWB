/**
 * In-memory registry of binary assets (image / file payloads).
 * Persistence (IndexedDB) lives in io/persist.ts. Owner: store agent.
 */
import type { Asset } from './types';

export class AssetStore {
  /** Called with the asset id whenever an asset is added or removed. */
  onChange: ((id: string) => void) | null = null;

  private readonly map = new Map<string, Asset>();

  get(id: string): Asset | undefined {
    return this.map.get(id);
  }
  has(id: string): boolean {
    return this.map.has(id);
  }
  /** Add (or replace) an asset. */
  put(asset: Asset): void {
    this.map.set(asset.id, asset);
    this.onChange?.(asset.id);
  }
  delete(id: string): void {
    if (this.map.delete(id)) this.onChange?.(id);
  }
  all(): Asset[] {
    return [...this.map.values()];
  }
  clear(): void {
    const ids = [...this.map.keys()];
    this.map.clear();
    for (const id of ids) this.onChange?.(id);
  }
}

function freshId(): string {
  const bytes = new Uint8Array(12);
  crypto.getRandomValues(bytes);
  let s = '';
  for (const b of bytes) s += b.toString(16).padStart(2, '0');
  return s;
}

/** Create an Asset with a fresh id from a Blob/File. */
export function assetFromBlob(blob: Blob, name: string, mime?: string): Asset {
  return {
    id: freshId(),
    blob,
    mime: mime || blob.type || 'application/octet-stream',
    name,
  };
}
