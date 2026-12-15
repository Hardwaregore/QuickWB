/**
 * Bitmaps of PDF pages, rendered on demand at the size they are shown.
 * Owner: pdf agent. Used through render/images.ts ImageCache.
 *
 * `get` never blocks: it hands out what is held (possibly coarser than wanted)
 * and renders something sharper in the background, then calls `onReady`. Each
 * page has a whole-page bitmap, and, once magnified beyond a sensible size for
 * that, a second one of just the visible region at full resolution.
 *
 * Only pages asked for in the latest frame are rendered. Once a page has
 * something to show, a new bitmap waits until its size and position have held
 * still for a moment (zooming would otherwise render at every step). Held
 * bitmaps are bounded by a byte budget, least recently shown closed first;
 * what the latest frame shows is kept even over budget.
 */
import type { AssetStore } from '../core/assets';
import {
  type PageSize,
  type UnitRect,
  covers,
  planPage,
  planRegion,
  scaleIsGood,
  unionUnit,
  wantedScale,
} from './geometry';

/** An opened document (see pdfjs.ts). */
export interface PageSource {
  readonly numPages: number;
  /** Size of a page (1-based) in points, as displayed. */
  size(page: number): Promise<PageSize>;
  /** A new canvas showing the pixel rect (x, y, width, height) of the page at `scale` px per point. */
  render(page: number, scale: number, x: number, y: number, width: number, height: number): Promise<HTMLCanvasElement>;
  destroy(): Promise<void>;
}

/** One bitmap and the part of the page it shows. */
export interface PdfLayer extends UnitRect {
  readonly source: CanvasImageSource;
  readonly width: number;
  readonly height: number;
}

/** What to draw for a page: the whole page, then the sharp region over it. */
export interface PdfPageDraw {
  readonly base: PdfLayer | null;
  readonly detail: PdfLayer | null;
}

export interface PdfCacheOptions {
  readonly open?: (blob: Blob) => Promise<PageSource>;
  /** Turns a rendered canvas into something cheaper to keep. */
  readonly snapshot?: (canvas: HTMLCanvasElement) => Promise<{ source: CanvasImageSource; close(): void }>;
  /** Bytes of RGBA held. */
  readonly budget?: number;
  readonly settleMs?: number;
}

export const PDF_BUDGET_BYTES = 256 * 1024 * 1024;
const SETTLE_MS = 120;
/** Renders running at once. */
const CONCURRENCY = 2;
/** Documents kept open while idle. */
const OPEN_DOCS = 3;

interface Held extends PdfLayer {
  readonly scale: number;
  readonly bytes: number;
  used: number;
  close(): void;
}

interface State {
  readonly assetId: string;
  readonly page: number;
  readonly blob: Blob;
  size: PageSize | null;
  base: Held | null;
  detail: Held | null;
  /** Latest wanted size (device px of the whole page) and visible part; the union over one frame. */
  wantW: number;
  wantH: number;
  visible: UnitRect;
  /** The frame it was last asked for in. */
  asked: number;
  /** What the last frame wanted, to notice changes. */
  seen: { w: number; h: number; visible: UnitRect } | null;
  changed: number;
  busy: boolean;
  error: boolean;
  disposed: boolean;
}

interface Doc {
  readonly blob: Blob;
  readonly source: Promise<PageSource>;
  users: number;
  used: number;
}

const now = (): number => (typeof performance !== 'undefined' ? performance.now() : Date.now());

const defaultOpen = async (blob: Blob): Promise<PageSource> => (await import('./pdfjs')).openPdf(blob);

function releaseCanvas(canvas: HTMLCanvasElement): void {
  canvas.width = 0;
  canvas.height = 0;
}

async function defaultSnapshot(canvas: HTMLCanvasElement): Promise<{ source: CanvasImageSource; close(): void }> {
  if (typeof createImageBitmap !== 'function') return { source: canvas, close: () => releaseCanvas(canvas) };
  const bitmap = await createImageBitmap(canvas);
  releaseCanvas(canvas);
  return { source: bitmap, close: () => bitmap.close() };
}

const close = (a: number, b: number): boolean => Math.abs(a - b) <= Math.max(Math.abs(a), Math.abs(b)) * 0.005;

export class PdfPageCache {
  /** Called when a page has something new to show (or failed). */
  onReady: (() => void) | null = null;

  private readonly states = new Map<string, State>();
  private readonly docs = new Map<string, Doc>();
  private readonly open: (blob: Blob) => Promise<PageSource>;
  private readonly snapshot: NonNullable<PdfCacheOptions['snapshot']>;
  private readonly budget: number;
  private readonly settleMs: number;
  private bytes = 0;
  private frame = 0;
  private frameOpen = false;
  private running = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private readonly assets: AssetStore,
    options: PdfCacheOptions = {},
  ) {
    this.open = options.open ?? defaultOpen;
    this.snapshot = options.snapshot ?? defaultSnapshot;
    this.budget = options.budget ?? PDF_BUDGET_BYTES;
    this.settleMs = options.settleMs ?? SETTLE_MS;
  }

  /** Bytes of bitmaps currently held. */
  get heldBytes(): number {
    return this.bytes;
  }

  /**
   * The bitmaps held for a page, or null when there is nothing to show yet.
   * `wantW` x `wantH` is the size of the whole page on screen in device px and
   * `visible` the part of it in view.
   */
  get(assetId: string, page: number, wantW: number, wantH: number, visible: UnitRect): PdfPageDraw | null {
    const state = this.state(assetId, page);
    if (!state) return null;
    if (!this.frameOpen) {
      // Everything asked for before the current task yields is one frame.
      this.frameOpen = true;
      this.frame++;
      queueMicrotask(() => this.endFrame());
    }
    if (state.asked === this.frame) {
      // Shown twice in one frame: satisfy both.
      state.wantW = Math.max(state.wantW, wantW);
      state.wantH = Math.max(state.wantH, wantH);
      state.visible = unionUnit(state.visible, visible);
    } else {
      state.asked = this.frame;
      state.wantW = wantW;
      state.wantH = wantH;
      state.visible = visible;
    }
    const { size, base } = state;
    // A region bitmap the whole page now does better is just memory.
    if (state.detail && size && !planPage(size, wantedScale(size, state.wantW, state.wantH)).capped) this.drop(state, 'detail');
    if (base) base.used = now();
    const detail = state.detail;
    if (detail) detail.used = now();
    return base || detail ? { base, detail } : null;
  }

  status(assetId: string, page: number): 'ready' | 'loading' | 'error' | 'missing' {
    if (!this.assets.has(assetId)) return 'missing';
    const state = this.states.get(key(assetId, page));
    if (state?.base || state?.detail) return 'ready';
    return state?.error ? 'error' : 'loading';
  }

  /**
   * Render now, past the cache, the visible part of a page at exactly the
   * wanted size (up to `maxPixels`), for an export or a capture. Rejects when
   * the page can not be rendered; call `close` on the result when drawn.
   */
  async renderNow(
    assetId: string,
    page: number,
    wantW: number,
    wantH: number,
    visible: UnitRect,
    maxPixels: number,
  ): Promise<{ draw: PdfPageDraw; close(): void }> {
    const asset = this.assets.get(assetId);
    if (!asset) throw new Error('missing asset');
    return this.withDoc(assetId, asset.blob, async (doc) => {
      const size = await doc.size(page);
      const plan = planRegion(size, wantedScale(size, wantW, wantH), visible, 0, maxPixels);
      const canvas = await doc.render(page, plan.scale, plan.x, plan.y, plan.width, plan.height);
      const layer: PdfLayer = { source: canvas, width: plan.width, height: plan.height, u0: plan.u0, v0: plan.v0, u1: plan.u1, v1: plan.v1 };
      return { draw: { base: layer, detail: null }, close: () => releaseCanvas(canvas) };
    });
  }

  /** Forget pages and documents whose asset is gone or was replaced. */
  prune(): void {
    for (const [k, state] of [...this.states]) {
      if (this.assets.get(state.assetId)?.blob !== state.blob) this.dispose(k, state);
    }
    for (const [id, doc] of [...this.docs]) {
      if (this.assets.get(id)?.blob !== doc.blob && doc.users === 0) this.closeDoc(id, doc);
    }
  }

  private state(assetId: string, page: number): State | null {
    const asset = this.assets.get(assetId);
    if (!asset) return null;
    const k = key(assetId, page);
    const existing = this.states.get(k);
    if (existing && existing.blob === asset.blob) return existing;
    if (existing) this.dispose(k, existing);
    const state: State = {
      assetId,
      page,
      blob: asset.blob,
      size: null,
      base: null,
      detail: null,
      wantW: 0,
      wantH: 0,
      visible: { u0: 0, v0: 0, u1: 1, v1: 1 },
      asked: 0,
      seen: null,
      changed: 0,
      busy: false,
      error: false,
      disposed: false,
    };
    this.states.set(k, state);
    return state;
  }

  private endFrame(): void {
    this.frameOpen = false;
    const t = now();
    for (const s of this.states.values()) {
      if (s.asked !== this.frame) continue;
      const seen = s.seen;
      const v = s.visible;
      const same =
        seen !== null &&
        close(seen.w, s.wantW) &&
        close(seen.h, s.wantH) &&
        covers(seen.visible, v) &&
        covers(v, seen.visible);
      if (!same) {
        s.seen = { w: s.wantW, h: s.wantH, visible: v };
        s.changed = t;
      }
    }
    this.pump();
  }

  /** What a page still needs: 0 = anything at all, 1 = a sharper page, 2 = the region, null = nothing. */
  private need(s: State): 0 | 1 | 2 | null {
    if (s.error || s.busy || s.disposed) return null;
    const size = s.size;
    if (!size || (!s.base && !s.detail)) return 0;
    const raw = wantedScale(size, s.wantW, s.wantH);
    const plan = planPage(size, raw);
    if (!s.base || !scaleIsGood(s.base.scale, plan.scale)) return 1;
    if (!plan.capped) return null;
    // Compared with what a render would actually produce (the pixel limit may lower the scale), or it would never be met.
    const { scale } = planRegion(size, raw, s.visible);
    if (scale <= plan.scale * 1.02) return null;
    return s.detail && scaleIsGood(s.detail.scale, scale) && covers(s.detail, s.visible) ? null : 2;
  }

  private pump(): void {
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
    const t = now();
    let wait = Infinity;
    const jobs: { state: State; need: 0 | 1 | 2 }[] = [];
    for (const state of this.states.values()) {
      if (state.asked !== this.frame) continue;
      const need = this.need(state);
      if (need === null) continue;
      const left = state.base || state.detail ? state.changed + this.settleMs - t : 0;
      if (left > 0) wait = Math.min(wait, left);
      else jobs.push({ state, need });
    }
    jobs.sort((a, b) => a.need - b.need || a.state.page - b.state.page);
    for (const { state, need } of jobs) {
      if (this.running >= CONCURRENCY) break;
      void this.run(state, need);
    }
    if (wait < Infinity) this.timer = setTimeout(() => this.pump(), Math.ceil(wait));
  }

  private async run(s: State, need: 0 | 1 | 2): Promise<void> {
    s.busy = true;
    this.running++;
    try {
      await this.withDoc(s.assetId, s.blob, async (doc) => {
        s.size ??= await doc.size(s.page);
        if (s.disposed) return;
        const size = s.size;
        const raw = wantedScale(size, s.wantW, s.wantH);
        const page = planPage(size, raw);
        const kind = need === 2 && page.capped ? 'detail' : 'base';
        const plan =
          kind === 'detail'
            ? planRegion(size, raw, s.visible)
            : { ...page, x: 0, y: 0, u0: 0, v0: 0, u1: 1, v1: 1 };
        const canvas = await doc.render(s.page, plan.scale, plan.x, plan.y, plan.width, plan.height);
        const bitmap = await this.snapshot(canvas);
        if (s.disposed) {
          bitmap.close();
          return;
        }
        this.drop(s, kind);
        const held: Held = {
          source: bitmap.source,
          close: bitmap.close,
          width: plan.width,
          height: plan.height,
          u0: plan.u0,
          v0: plan.v0,
          u1: plan.u1,
          v1: plan.v1,
          scale: plan.scale,
          bytes: plan.width * plan.height * 4,
          used: now(),
        };
        s[kind] = held;
        this.bytes += held.bytes;
      });
    } catch (err) {
      console.warn('Could not render a PDF page', err);
      // Not retried: the same bytes would fail the same way.
      s.error = true;
    } finally {
      s.busy = false;
      this.running--;
    }
    this.evict();
    if (!s.disposed) this.onReady?.();
    this.pump();
  }

  private drop(s: State, kind: 'base' | 'detail'): void {
    const held = s[kind];
    if (!held) return;
    held.close();
    this.bytes -= held.bytes;
    s[kind] = null;
  }

  private evict(): void {
    if (this.bytes <= this.budget) return;
    const all: { state: State; kind: 'base' | 'detail'; used: number }[] = [];
    for (const state of this.states.values()) {
      if (state.asked === this.frame) continue;
      for (const kind of ['base', 'detail'] as const) {
        const held = state[kind];
        if (held) all.push({ state, kind, used: held.used });
      }
    }
    all.sort((a, b) => a.used - b.used);
    for (const { state, kind } of all) {
      if (this.bytes <= this.budget) break;
      this.drop(state, kind);
    }
  }

  private dispose(k: string, s: State): void {
    s.disposed = true;
    this.drop(s, 'base');
    this.drop(s, 'detail');
    this.states.delete(k);
  }

  private async withDoc<T>(assetId: string, blob: Blob, use: (source: PageSource) => Promise<T>): Promise<T> {
    let doc = this.docs.get(assetId);
    if (!doc || doc.blob !== blob) {
      if (doc && doc.users === 0) this.closeDoc(assetId, doc);
      doc = { blob, source: this.open(blob), users: 0, used: 0 };
      this.docs.set(assetId, doc);
    }
    doc.users++;
    try {
      const source = await doc.source;
      return await use(source);
    } catch (err) {
      // A document that did not open is tried again next time.
      await doc.source.catch(() => {
        if (this.docs.get(assetId) === doc) this.docs.delete(assetId);
      });
      throw err;
    } finally {
      doc.users--;
      doc.used = now();
      this.closeIdleDocs();
    }
  }

  private closeDoc(assetId: string, doc: Doc): void {
    if (this.docs.get(assetId) === doc) this.docs.delete(assetId);
    void doc.source.then((s) => s.destroy()).catch(() => undefined);
  }

  private closeIdleDocs(): void {
    if (this.docs.size <= OPEN_DOCS) return;
    const idle = [...this.docs].filter(([, d]) => d.users === 0).sort((a, b) => a[1].used - b[1].used);
    for (const [id, doc] of idle) {
      if (this.docs.size <= OPEN_DOCS) break;
      this.closeDoc(id, doc);
    }
  }
}

const key = (assetId: string, page: number): string => `${assetId}#${page}`;
