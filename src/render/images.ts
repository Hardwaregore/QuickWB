/**
 * Decoded-image cache for image assets. Owner: renderer agent.
 *
 * Decoding is async; `get` returns null until the image is ready and calls
 * `onReady` (set by the Board to request a re-render) when it becomes
 * available. SVG and every other image type are decoded through an
 * HTMLImageElement / createImageBitmap from a blob: URL -- never inlined into
 * the DOM -- so scripts inside SVGs can not run.
 */
import type { AssetStore } from '../core/assets';

const TODO = (): never => {
  throw new Error('not implemented');
};

export interface DecodedImage {
  readonly source: CanvasImageSource;
  /** Natural pixel size. */
  readonly width: number;
  readonly height: number;
}

export class ImageCache {
  /** Called whenever an image finishes decoding (successfully or not). */
  onReady: (() => void) | null = null;

  constructor(assets: AssetStore) {
    void assets;
  }

  /** Ready image, or null while loading / when missing / when decoding failed. Starts loading on first call. */
  get(assetId: string): DecodedImage | null {
    return TODO();
  }
  /** 'missing' = no such asset; 'error' = could not decode. */
  status(assetId: string): 'ready' | 'loading' | 'error' | 'missing' {
    return TODO();
  }
  /** Resolves when all the given assets have finished decoding (ready or failed). Used before export. */
  ensure(assetIds: Iterable<string>): Promise<void> {
    return TODO();
  }
  /** Drop cache entries (and revoke blob URLs) for assets that no longer exist. */
  prune(): void {
    TODO();
  }
}

/**
 * Decode a blob to learn its natural size (used when importing an image).
 * Rejects when the blob is not a decodable image. SVGs without intrinsic
 * size fall back to their viewBox or 300 x 150.
 */
export function measureImage(blob: Blob): Promise<{ width: number; height: number }> {
  return TODO();
}
