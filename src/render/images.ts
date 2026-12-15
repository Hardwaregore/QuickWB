/**
 * Decoded-image cache for image assets. Owner: renderer agent.
 *
 * Decoding is async; `get` returns null until the image is ready and calls
 * `onReady` (set by the Board to request a re-render) when it becomes
 * available. SVG and every other image type are decoded through an
 * HTMLImageElement / createImageBitmap from a blob: URL -- never inlined into
 * the DOM -- so scripts inside SVGs can not run. SVGs are decoded from a
 * SANITISED copy (no <foreignObject>, <script> or on* attributes, also inside
 * SVGs nested as data: URLs; see sanitizeSvgDocument): browsers
 * taint a canvas that draws an SVG image with foreignObject, which would make
 * every export fail. The stored asset keeps the original bytes.
 *
 * Level of detail (rasters): each image keeps power-of-two downscaled
 * ImageBitmaps ("levels", level k = natural size / 2^k) decoded on demand;
 * `get(id, wanted)` returns the smallest level at least as large as the
 * on-screen size, so zoomed-out boards never sample full-resolution photos.
 * Total decoded bytes are bounded by an LRU budget; evicted bitmaps are
 * closed. Levels drawn in the last couple of seconds are never evicted (the
 * budget may be exceeded rather than re-decoding what is on screen).
 *
 * PDF pages (image elements with `page`) are not decoded here: they are
 * rendered on demand by pdf/pages.ts, behind getPage / pageStatus. Offscreen
 * renders (export, capture) go through renderWhenReady.
 */
import type { AssetStore } from '../core/assets';
import { MAX_EXPORT_PIXELS } from '../core/constants';
import type { Camera, ImageElement, Viewport, WBElement } from '../core/types';
import { visibleUnitRect, type UnitRect } from '../pdf/geometry';
import { PdfPageCache, type PdfCacheOptions, type PdfPageDraw } from '../pdf/pages';

export interface DecodedImage {
  readonly source: CanvasImageSource;
  /** Natural pixel size (source-rect math is done in natural px). */
  readonly width: number;
  readonly height: number;
  /** Pixel size of `source` (smaller than the natural size for a downscaled level). */
  readonly sourceWidth: number;
  readonly sourceHeight: number;
}

/** On-screen size of the whole image in DEVICE px (CSS px * pixelRatio). */
export interface WantedSize {
  readonly width: number;
  readonly height: number;
}

interface Level {
  readonly bitmap: ImageBitmap;
  readonly bytes: number;
  /** performance.now() of the last draw / pin. */
  used: number;
}

interface Entry {
  /** The blob this entry was decoded from (an asset replaced under the same id invalidates it). */
  readonly blob: Blob;
  state: 'loading' | 'ready' | 'error';
  /** Single-source images (SVG, <img> fallback). */
  image: DecodedImage | null;
  url: string | null;
  /** Raster levels by k (scale 2^-k); null for single-source images. */
  levels: Map<number, Level> | null;
  natural: { width: number; height: number } | null;
  readonly pending: Map<number, Promise<void>>;
  /** Largest on-screen size asked for while the first decode was running (null = full resolution, undefined = not asked). */
  want: WantedSize | null | undefined;
  /** The browser can not resize bitmaps: only level 0. */
  noResize: boolean;
  disposed: boolean;
  readonly done: Promise<void>;
}

/** LRU budget for decoded raster levels, bytes of RGBA (~384 MB). */
export const IMAGE_BUDGET_BYTES = 384 * 1024 * 1024;
/** Levels drawn this recently are kept even over budget. */
const RECENT_MS = 2000;
/** Smallest level side worth making, px. */
const MIN_LEVEL_PX = 8;

const now = (): number => (typeof performance !== 'undefined' ? performance.now() : Date.now());

/** Pixel size of level k of an image of natural size (w, h). */
export function levelSize(w: number, h: number, k: number): { width: number; height: number } {
  const f = Math.pow(2, k);
  return { width: Math.max(1, Math.ceil(w / f)), height: Math.max(1, Math.ceil(h / f)) };
}

/**
 * Level for an on-screen size: the largest k whose level is still at least
 * `wanted` in both axes (0 = full resolution; also when `wanted` is absent).
 */
export function levelFor(w: number, h: number, wanted?: WantedSize | null): number {
  if (!wanted) return 0;
  const ratio = Math.min(w / wanted.width, h / wanted.height);
  if (!(ratio >= 2)) return 0;
  const maxK = Math.max(0, Math.floor(Math.log2(Math.min(w, h) / MIN_LEVEL_PX)));
  let k = Math.min(maxK, Math.floor(Math.log2(ratio)));
  // ceil() in levelSize can only make a level larger, so this is safe; guard float log2 edge cases.
  while (k > 0) {
    const l = levelSize(w, h, k);
    if (l.width >= wanted.width && l.height >= wanted.height) break;
    k--;
  }
  return Math.max(0, k);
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
    if (!isSvgRoot(root)) return fallback;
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

/** Elements removed from SVGs before decoding (foreignObject taints canvases; scripts never run in images anyway). */
const SVG_STRIP = new Set(['foreignobject', 'script']);
/** How deep data: SVGs nested inside SVGs are sanitised; deeper ones are removed. */
const MAX_SVG_NESTING = 4;
const SVG_DATA_URL = /^\s*data:\s*image\/svg\+xml\s*([;,])/i;

/** The root of an SVG document, also with a namespace prefix (`<s:svg xmlns:s=...>`). */
function isSvgRoot(root: Element | null): root is Element {
  return root !== null && root.localName.toLowerCase() === 'svg';
}

/**
 * Remove <foreignObject>, <script> and event-handler attributes from a
 * parsed SVG document in place, whatever namespace prefix they use. SVGs
 * embedded as data: URLs (href / xlink:href of <image>, <feImage>, <use>, ...)
 * are sanitised the same way and re-embedded: a foreignObject inside them
 * taints the canvas just as well. A nested SVG that does not parse, or nests
 * deeper than MAX_SVG_NESTING, is removed. Returns false when the document
 * is a parse error (the caller then keeps the original bytes).
 */
export function sanitizeSvgDocument(doc: Document, depth = 0): boolean {
  if (doc.getElementsByTagName('parsererror').length > 0) return false;
  const root = doc.documentElement;
  if (!isSvgRoot(root)) return false;
  for (const el of [root, ...Array.from(root.getElementsByTagName('*'))]) {
    if (el !== root && SVG_STRIP.has(el.localName.toLowerCase())) {
      el.remove();
      continue;
    }
    for (const attr of Array.from(el.attributes)) {
      const name = attr.localName.toLowerCase();
      if (name.startsWith('on')) el.removeAttributeNode(attr);
      else if (name === 'href' && SVG_DATA_URL.test(attr.value)) {
        const clean = depth + 1 < MAX_SVG_NESTING ? sanitizeSvgDataUrl(attr.value, depth + 1) : null;
        if (clean === null) el.removeAttributeNode(attr);
        else attr.value = clean;
      }
    }
  }
  return true;
}

/** Sanitised copy of a data:image/svg+xml URL (as base64), or null when it can not be decoded or parsed. */
function sanitizeSvgDataUrl(url: string, depth: number): string | null {
  try {
    const comma = url.indexOf(',');
    if (comma < 0) return null;
    const meta = url.slice(0, comma);
    const payload = url.slice(comma + 1);
    let text: string;
    if (/;\s*base64\s*$/i.test(meta)) {
      const bin = atob(payload.replace(/\s+/g, ''));
      text = new TextDecoder().decode(Uint8Array.from(bin, (ch) => ch.charCodeAt(0)));
    } else {
      text = decodeURIComponent(payload);
    }
    const doc = new DOMParser().parseFromString(text, 'image/svg+xml');
    if (!sanitizeSvgDocument(doc, depth)) return null;
    const bytes = new TextEncoder().encode(new XMLSerializer().serializeToString(doc));
    let bin = '';
    for (let i = 0; i < bytes.length; i += 8192) bin += String.fromCharCode(...bytes.subarray(i, i + 8192));
    return `data:image/svg+xml;base64,${btoa(bin)}`;
  } catch {
    return null;
  }
}

/**
 * Decode an SVG through an <img>, from a sanitised copy (see
 * sanitizeSvgDocument). SVGs without absolute width/height get them set so
 * every browser draws them alike.
 */
async function decodeSvg(blob: Blob): Promise<{ image: DecodedImage; url: string }> {
  const size = await svgIntrinsicSize(blob);
  let source: Blob = blob;
  if (size.doc && sanitizeSvgDocument(size.doc)) {
    if (!size.explicit) {
      const root = size.doc.documentElement;
      root.setAttribute('width', String(size.width));
      root.setAttribute('height', String(size.height));
    }
    source = new Blob([new XMLSerializer().serializeToString(size.doc)], { type: 'image/svg+xml' });
  }
  const url = URL.createObjectURL(source);
  try {
    const img = await loadImageElement(url);
    return { image: { source: img, width: size.width, height: size.height, sourceWidth: size.width, sourceHeight: size.height }, url };
  } catch (err) {
    URL.revokeObjectURL(url);
    throw err;
  }
}

async function decodeRaster(blob: Blob): Promise<{ image: DecodedImage; url: string | null }> {
  if (typeof createImageBitmap === 'function') {
    try {
      const bmp = await createImageBitmap(blob);
      if (positive(bmp.width) && positive(bmp.height)) {
        return { image: { source: bmp, width: bmp.width, height: bmp.height, sourceWidth: bmp.width, sourceHeight: bmp.height }, url: null };
      }
      bmp.close();
    } catch {
      // Some formats only decode through <img>; fall through.
    }
  }
  const url = URL.createObjectURL(blob);
  try {
    const img = await loadImageElement(url);
    if (!positive(img.naturalWidth) || !positive(img.naturalHeight)) throw new Error('empty image');
    const w = img.naturalWidth;
    const h = img.naturalHeight;
    return { image: { source: img, width: w, height: h, sourceWidth: w, sourceHeight: h }, url };
  } catch (err) {
    URL.revokeObjectURL(url);
    throw err;
  }
}

export class ImageCache {
  /** Called whenever an image (or a level of it) finishes decoding (successfully or not). */
  onReady: (() => void) | null = null;

  private readonly entries = new Map<string, Entry>();
  private bytes = 0;
  private lastEvict = 0;
  private readonly pdf: PdfPageCache;
  /** Bitmaps rendered for the offscreen render in progress, by element id. */
  private prepared: ReadonlyMap<string, PdfPageDraw> | null = null;

  constructor(
    private readonly assets: AssetStore,
    /** Decoded-bytes budget for raster levels (see IMAGE_BUDGET_BYTES). */
    private readonly budget: number = IMAGE_BUDGET_BYTES,
    pdfOptions?: PdfCacheOptions,
  ) {
    this.pdf = new PdfPageCache(assets, pdfOptions);
    this.pdf.onReady = () => this.onReady?.();
  }

  /** Total bytes of decoded raster levels currently held. */
  get decodedBytes(): number {
    return this.bytes;
  }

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
      levels: null,
      natural: null,
      pending: new Map(),
      want: undefined,
      noResize: false,
      disposed: false,
      done: Promise.resolve(),
    };
    const done = (async () => {
      try {
        const svg = isSvg(mime) || (await looksLikeSvg(blob));
        const res = svg ? await decodeSvg(blob) : await decodeRaster(blob);
        const src = res.image.source;
        if (entry.disposed) {
          if (res.url) URL.revokeObjectURL(res.url);
          if (typeof ImageBitmap !== 'undefined' && src instanceof ImageBitmap) src.close();
          return;
        }
        if (typeof ImageBitmap !== 'undefined' && src instanceof ImageBitmap) {
          entry.natural = { width: res.image.width, height: res.image.height };
          entry.levels = new Map();
          // Keep the full-resolution decode only if it is what was asked for; otherwise make the wanted level from it.
          const k = levelFor(src.width, src.height, entry.want ?? null);
          this.addLevel(entry, 0, src, now());
          if (k > 0) {
            await this.makeLevel(entry, k);
            const full = entry.levels.get(0);
            if (full && entry.levels.has(k) && entry.want !== null) this.dropLevel(entry, 0, full);
          }
          this.evict();
        } else {
          entry.image = res.image;
          entry.url = res.url;
        }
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

  private addLevel(entry: Entry, k: number, bitmap: ImageBitmap, used: number): void {
    const old = entry.levels?.get(k);
    if (old) this.dropLevel(entry, k, old);
    const level: Level = { bitmap, bytes: bitmap.width * bitmap.height * 4, used };
    entry.levels?.set(k, level);
    this.bytes += level.bytes;
  }

  private dropLevel(entry: Entry, k: number, level: Level): void {
    level.bitmap.close();
    entry.levels?.delete(k);
    this.bytes -= level.bytes;
  }

  /** Decode level k (from the closest larger level held, else from the blob). Never rejects. */
  private async makeLevel(entry: Entry, k: number): Promise<void> {
    const nat = entry.natural;
    if (!nat || !entry.levels || entry.levels.has(k)) return;
    let from: ImageBitmap | Blob = entry.blob;
    for (let j = k - 1; j >= 0; j--) {
      const l = entry.levels.get(j);
      if (l) {
        from = l.bitmap;
        break;
      }
    }
    try {
      let bmp: ImageBitmap;
      if (k === 0) {
        bmp = await createImageBitmap(entry.blob);
      } else {
        const size = levelSize(nat.width, nat.height, k);
        bmp = await createImageBitmap(from, { resizeWidth: size.width, resizeHeight: size.height, resizeQuality: 'high' });
        if (bmp.width !== size.width || bmp.height !== size.height) {
          // Resize options ignored by this browser: only use full resolution from now on.
          bmp.close();
          entry.noResize = true;
          return;
        }
      }
      if (entry.disposed || !entry.levels) {
        bmp.close();
        return;
      }
      this.addLevel(entry, k, bmp, now());
    } catch {
      if (k > 0) entry.noResize = true;
    }
  }

  /** Start decoding level k unless it is held or already on its way. */
  private request(entry: Entry, k: number): Promise<void> {
    const pending = entry.pending.get(k);
    if (pending) return pending;
    const p = this.makeLevel(entry, k).then(() => {
      entry.pending.delete(k);
      if (entry.disposed) return;
      this.evict();
      this.onReady?.();
    });
    entry.pending.set(k, p);
    return p;
  }

  /** Close least recently used levels until under budget (recently drawn ones are kept). */
  private evict(): void {
    if (this.bytes <= this.budget) return;
    this.lastEvict = now();
    const all: Array<{ entry: Entry; k: number; level: Level }> = [];
    for (const entry of this.entries.values()) {
      for (const [k, level] of entry.levels ?? []) all.push({ entry, k, level });
    }
    all.sort((a, b) => a.level.used - b.level.used);
    const cutoff = now() - RECENT_MS;
    for (const { entry, k, level } of all) {
      if (this.bytes <= this.budget || level.used > cutoff) break;
      this.dropLevel(entry, k, level);
    }
  }

  private dispose(assetId: string, entry: Entry): void {
    entry.disposed = true;
    if (entry.url) URL.revokeObjectURL(entry.url);
    const src = entry.image?.source;
    if (typeof ImageBitmap !== 'undefined' && src instanceof ImageBitmap) src.close();
    for (const [k, level] of [...(entry.levels ?? [])]) this.dropLevel(entry, k, level);
    entry.image = null;
    entry.url = null;
    this.entries.delete(assetId);
  }

  /**
   * Ready image, or null while loading / when missing / when decoding failed.
   * Starts loading on first call. `wanted` = the image's on-screen size in
   * device px: the result is then the smallest decoded level at least that
   * large (decoding it in the background when needed and meanwhile
   * returning the closest level held). Without `wanted`: full resolution.
   * width / height are always the NATURAL size; sourceWidth / sourceHeight
   * the size of the returned bitmap.
   */
  get(assetId: string, wanted?: WantedSize | null): DecodedImage | null {
    const e = this.entry(assetId);
    if (!e) return null;
    if (e.state === 'loading') {
      if (!wanted) e.want = null;
      else if (e.want === undefined) e.want = wanted;
      else if (e.want) e.want = { width: Math.max(e.want.width, wanted.width), height: Math.max(e.want.height, wanted.height) };
    }
    if (e.state !== 'ready') return null;
    // Levels that stopped being drawn (e.g. full resolution pinned for an export) are released over time.
    if (this.bytes > this.budget && now() - this.lastEvict > RECENT_MS / 4) this.evict();
    const nat = e.natural;
    const k = nat && !e.noResize ? levelFor(nat.width, nat.height, wanted) : 0;
    if (!e.levels || !nat) return e.image;
    let level = e.levels.get(k);
    if (!level) {
      void this.request(e, k);
      for (let j = k - 1; j >= 0 && !level; j--) level = e.levels.get(j);
      for (let j = k + 1; j <= k + 16 && !level; j++) level = e.levels.get(j);
      if (!level) return null;
    }
    level.used = now();
    return {
      source: level.bitmap,
      width: nat.width,
      height: nat.height,
      sourceWidth: level.bitmap.width,
      sourceHeight: level.bitmap.height,
    };
  }
  /** 'missing' = no such asset; 'error' = could not decode. */
  status(assetId: string): 'ready' | 'loading' | 'error' | 'missing' {
    const e = this.entry(assetId);
    return e ? e.state : 'missing';
  }
  /**
   * Resolves when all the given assets have finished decoding (ready or
   * failed) with their FULL resolution held, so a following synchronous
   * render (export) can draw every image at any scale. Used before export.
   */
  ensure(assetIds: Iterable<string>): Promise<void> {
    const waits: Promise<void>[] = [];
    for (const id of new Set(assetIds)) {
      const e = this.entry(id);
      if (!e) continue;
      if (e.state === 'loading') e.want = null;
      waits.push(
        e.done.then(async () => {
          if (e.disposed || !e.levels) return;
          if (!e.levels.has(0)) await this.request(e, 0);
          const full = e.levels.get(0);
          if (full) full.used = now();
        }),
      );
    }
    return Promise.all(waits).then(() => undefined);
  }
  /** Drop cache entries (and revoke blob URLs, close bitmaps) for assets that no longer exist. */
  prune(): void {
    for (const [id, entry] of [...this.entries]) {
      const asset = this.assets.get(id);
      if (!asset || asset.blob !== entry.blob) this.dispose(id, entry);
    }
    this.pdf.prune();
  }

  /**
   * The bitmaps of a PDF page element, or null while there is nothing to show.
   * `wantW` x `wantH` = the whole element in device px, `visible` = the part
   * of it in view. Starts (or sharpens) the rendering as needed.
   */
  getPage(el: ImageElement, wantW: number, wantH: number, visible: UnitRect): PdfPageDraw | null {
    if (el.page === undefined) return null;
    return this.prepared?.get(el.id) ?? this.pdf.get(el.assetId, el.page, wantW, wantH, visible);
  }

  pageStatus(el: ImageElement): 'ready' | 'loading' | 'error' | 'missing' {
    return this.pdf.status(el.assetId, el.page ?? 1);
  }

  /**
   * For a render that happens once (export, capture): decode every image and
   * render every PDF page `elements` will show with this camera, at the size
   * they are shown, then call `draw`, which must do its renderScene
   * synchronously. A page that can not be rendered is left to the placeholder.
   */
  async renderWhenReady<T>(
    elements: readonly WBElement[],
    camera: Camera,
    viewport: Viewport,
    pixelRatio: number,
    draw: () => T,
  ): Promise<T> {
    const images = elements.filter((el): el is ImageElement => el.type === 'image');
    await this.ensure(images.filter((el) => el.page === undefined).map((el) => el.assetId));
    const ready = new Map<string, PdfPageDraw>();
    const release: (() => void)[] = [];
    try {
      const z = camera.z;
      for (const el of images) {
        if (el.page === undefined) continue;
        const frame = {
          cx: (el.x + el.w / 2 - camera.x) * z,
          cy: (el.y + el.h / 2 - camera.y) * z,
          cos: Math.cos(el.rotation),
          sin: Math.sin(el.rotation),
          w: el.w * z,
          h: el.h * z,
        };
        const visible = visibleUnitRect(frame, viewport);
        if (!visible) continue;
        try {
          const page = await this.pdf.renderNow(
            el.assetId,
            el.page,
            frame.w * pixelRatio,
            frame.h * pixelRatio,
            visible,
            MAX_EXPORT_PIXELS,
          );
          ready.set(el.id, page.draw);
          release.push(page.close);
        } catch (err) {
          console.warn('Could not render a PDF page', err);
        }
      }
      this.prepared = ready;
      try {
        return draw();
      } finally {
        this.prepared = null;
      }
    } finally {
      for (const close of release) close();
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
