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

export interface DecodedImage {
  readonly source: CanvasImageSource;
  /** Natural pixel size. */
  readonly width: number;
  readonly height: number;
}

interface Entry {
  /** The blob this entry was decoded from (an asset replaced under the same id invalidates it). */
  readonly blob: Blob;
  state: 'loading' | 'ready' | 'error';
  image: DecodedImage | null;
  url: string | null;
  disposed: boolean;
  readonly done: Promise<void>;
}

const SVG_FALLBACK = { width: 300, height: 150 };

function isSvg(mime: string): boolean {
  return mime.toLowerCase().startsWith('image/svg');
}

/** Sniff SVG content for blobs without a usable type. */
async function looksLikeSvg(blob: Blob): Promise<boolean> {
  if (isSvg(blob.type)) return true;
  if (blob.type !== '' && blob.type !== 'text/xml' && blob.type !== 'application/xml') return false;
  try {
    const head = await blob.slice(0, 1024).text();
    return /<svg[\s>]/i.test(head);
  } catch {
    return false;
  }
}

function loadImageElement(url: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.decoding = 'async';
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('image decode failed'));
    img.src = url;
  });
}

const positive = (n: number): boolean => Number.isFinite(n) && n > 0;

/**
 * Intrinsic size of an SVG document from its root width/height or viewBox.
 * Parsed with DOMParser (an inert document: nothing in it runs). `explicit`
 * is true when the root has absolute width AND height (browsers agree on
 * those; everything else is browser-dependent, so we pin it ourselves).
 */
async function svgIntrinsicSize(blob: Blob): Promise<{ width: number; height: number; explicit: boolean; doc: Document | null }> {
  const fallback = { ...SVG_FALLBACK, explicit: false, doc: null };
  try {
    const doc = new DOMParser().parseFromString(await blob.text(), 'image/svg+xml');
    const root = doc.documentElement;
    if (root.nodeName.toLowerCase() !== 'svg') return fallback;
    // Only plain/px lengths are intrinsic ("100%", "10em" are not).
    const length = (name: string): number => {
      const v = root.getAttribute(name);
      return v !== null && /^\s*[\d.]+(px)?\s*$/.test(v) ? parseFloat(v) : NaN;
    };
    const w = length('width');
    const h = length('height');
    const vb = (root.getAttribute('viewBox') ?? '').trim().split(/[\s,]+/).map(Number);
    const vbW = vb.length === 4 ? vb[2] : NaN;
    const vbH = vb.length === 4 ? vb[3] : NaN;
    const ratio = positive(vbW) && positive(vbH) ? vbW / vbH : null;
    if (positive(w) && positive(h)) return { width: w, height: h, explicit: true, doc };
    if (positive(w) && ratio) return { width: w, height: w / ratio, explicit: false, doc };
    if (positive(h) && ratio) return { width: h * ratio, height: h, explicit: false, doc };
    if (ratio) return { width: vbW, height: vbH, explicit: false, doc };
    return { ...SVG_FALLBACK, explicit: false, doc };
  } catch {
    return fallback;
  }
}

/** Decode an SVG through an <img>. SVGs without absolute width/height get them set so every browser draws them alike. */
async function decodeSvg(blob: Blob): Promise<{ image: DecodedImage; url: string }> {
  const size = await svgIntrinsicSize(blob);
  let source: Blob = blob;
  if (!size.explicit && size.doc) {
    const root = size.doc.documentElement;
    root.setAttribute('width', String(size.width));
    root.setAttribute('height', String(size.height));
    source = new Blob([new XMLSerializer().serializeToString(size.doc)], { type: 'image/svg+xml' });
  }
  const url = URL.createObjectURL(source);
  try {
    const img = await loadImageElement(url);
    return { image: { source: img, width: size.width, height: size.height }, url };
  } catch (err) {
    URL.revokeObjectURL(url);
    throw err;
  }
}

async function decodeRaster(blob: Blob): Promise<{ image: DecodedImage; url: string | null }> {
  if (typeof createImageBitmap === 'function') {
    try {
      const bmp = await createImageBitmap(blob);
      if (positive(bmp.width) && positive(bmp.height)) return { image: { source: bmp, width: bmp.width, height: bmp.height }, url: null };
      bmp.close();
    } catch {
      // Some formats only decode through <img>; fall through.
    }
  }
  const url = URL.createObjectURL(blob);
  try {
    const img = await loadImageElement(url);
    if (!positive(img.naturalWidth) || !positive(img.naturalHeight)) throw new Error('empty image');
    return { image: { source: img, width: img.naturalWidth, height: img.naturalHeight }, url };
  } catch (err) {
    URL.revokeObjectURL(url);
    throw err;
  }
}

export class ImageCache {
  /** Called whenever an image finishes decoding (successfully or not). */
  onReady: (() => void) | null = null;

  private readonly entries = new Map<string, Entry>();

  constructor(private readonly assets: AssetStore) {}

  private entry(assetId: string): Entry | null {
    const asset = this.assets.get(assetId);
    if (!asset) return null;
    const existing = this.entries.get(assetId);
    if (existing && existing.blob === asset.blob) return existing;
    if (existing) this.dispose(assetId, existing);
    return this.load(assetId, asset.blob, asset.mime);
  }

  private load(assetId: string, blob: Blob, mime: string): Entry {
    const entry: Entry = {
      blob,
      state: 'loading',
      image: null,
      url: null,
      disposed: false,
      done: Promise.resolve(),
    };
    const done = (async () => {
      try {
        const svg = isSvg(mime) || (await looksLikeSvg(blob));
        const res = svg ? await decodeSvg(blob) : await decodeRaster(blob);
        if (entry.disposed) {
          if (res.url) URL.revokeObjectURL(res.url);
          if (typeof ImageBitmap !== 'undefined' && res.image.source instanceof ImageBitmap) res.image.source.close();
          return;
        }
        entry.image = res.image;
        entry.url = res.url;
        entry.state = 'ready';
      } catch {
        entry.state = 'error';
      }
      if (!entry.disposed) this.onReady?.();
    })();
    (entry as { done: Promise<void> }).done = done;
    this.entries.set(assetId, entry);
    return entry;
  }

  private dispose(assetId: string, entry: Entry): void {
    entry.disposed = true;
    if (entry.url) URL.revokeObjectURL(entry.url);
    const src = entry.image?.source;
    if (typeof ImageBitmap !== 'undefined' && src instanceof ImageBitmap) src.close();
    entry.image = null;
    entry.url = null;
    this.entries.delete(assetId);
  }

  /** Ready image, or null while loading / when missing / when decoding failed. Starts loading on first call. */
  get(assetId: string): DecodedImage | null {
    const e = this.entry(assetId);
    return e && e.state === 'ready' ? e.image : null;
  }
  /** 'missing' = no such asset; 'error' = could not decode. */
  status(assetId: string): 'ready' | 'loading' | 'error' | 'missing' {
    const e = this.entry(assetId);
    return e ? e.state : 'missing';
  }
  /** Resolves when all the given assets have finished decoding (ready or failed). Used before export. */
  ensure(assetIds: Iterable<string>): Promise<void> {
    const waits: Promise<void>[] = [];
    for (const id of new Set(assetIds)) {
      const e = this.entry(id);
      if (e) waits.push(e.done);
    }
    return Promise.all(waits).then(() => undefined);
  }
  /** Drop cache entries (and revoke blob URLs) for assets that no longer exist. */
  prune(): void {
    for (const [id, entry] of [...this.entries]) {
      const asset = this.assets.get(id);
      if (!asset || asset.blob !== entry.blob) this.dispose(id, entry);
    }
  }
}

/**
 * Decode a blob to learn its natural size (used when importing an image).
 * Rejects when the blob is not a decodable image. SVGs without intrinsic
 * size fall back to their viewBox or 300 x 150.
 */
export async function measureImage(blob: Blob): Promise<{ width: number; height: number }> {
  if (await looksLikeSvg(blob)) {
    const { image, url } = await decodeSvg(blob);
    URL.revokeObjectURL(url);
    return { width: image.width, height: image.height };
  }
  const { image, url } = await decodeRaster(blob);
  if (url) URL.revokeObjectURL(url);
  if (typeof ImageBitmap !== 'undefined' && image.source instanceof ImageBitmap) image.source.close();
  return { width: image.width, height: image.height };
}
