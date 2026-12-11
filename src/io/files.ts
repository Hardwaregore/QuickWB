/**
 * Getting files onto the board, and board files in/out. Owner: io agent.
 */
import './io.css';
import type { App } from '../app';
import { insertElements, zoomToFit } from '../core/actions';
import { assetFromBlob } from '../core/assets';
import { fitRect, screenToWorld, worldRectToScreen } from '../core/camera';
import { FILE_EXTENSION } from '../core/constants';
import { contentBounds, createFile, createImage, createText, styleForTool, translateElement } from '../core/elements';
import { deserializeBoard, serializeBoard } from '../core/serialize';
import type { Store } from '../core/store';
import type { Point, Style, WBElement } from '../core/types';
import { measureImage } from '../render/images';
import { chromeFreeArea, h } from '../ui/dom';
import { decodeTextBytes } from './decode';
import { downloadBlob, pickFiles, timestampedName } from './download';
import { endExport } from './export';

/** Max size of a single imported file (bytes). Larger files are rejected with a toast. */
export const MAX_FILE_BYTES = 50 * 1024 * 1024;

const MAX_PDF_PAGES = 30;
const MAX_TEXT_CHARS = 4000;
/** Imported things are scaled down to fit this fraction of the viewport (screen px). */
const VIEWPORT_FIT = 0.6;
/** Gaps in screen px (divided by zoom). */
const ITEM_GAP_PX = 24;
const PAGE_GAP_PX = 16;
const PDF_RENDER_SCALE = 2;
const PDF_MAX_RASTER = 4000;
/** CSS px per PDF point. */
const PX_PER_PT = 4 / 3;

const IMAGE_MIME_BY_EXT: Readonly<Record<string, string>> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  svg: 'image/svg+xml',
  bmp: 'image/bmp',
  avif: 'image/avif',
};
const IMAGE_MIMES = new Set([...Object.values(IMAGE_MIME_BY_EXT), 'image/jpg', 'image/x-ms-bmp']);
const PROSE_EXT = new Set(['txt', 'text', 'md', 'markdown', 'log', '']);
const TEXT_EXT = new Set([
  ...PROSE_EXT,
  'csv', 'tsv', 'json', 'xml', 'yaml', 'yml', 'toml', 'ini', 'cfg', 'conf', 'env', 'html', 'htm', 'css',
  'js', 'mjs', 'cjs', 'ts', 'tsx', 'jsx', 'py', 'rb', 'go', 'rs', 'java', 'kt', 'c', 'h', 'cpp', 'hpp', 'cs',
  'php', 'sh', 'bash', 'zsh', 'sql', 'swift', 'lua', 'r', 'tex',
]);

/** Elements laid out relative to (0, 0) with their combined size. */
interface Block {
  readonly els: WBElement[];
  readonly w: number;
  readonly h: number;
}

interface ImportContext {
  readonly app: App;
  readonly z: number;
  /** Viewport in CSS px (may be 0 x 0 before the first layout). */
  readonly vw: number;
  readonly vh: number;
  readonly style: Style;
  readonly errors: string[];
}

function extOf(name: string): string {
  const dot = name.lastIndexOf('.');
  return dot >= 0 ? name.slice(dot + 1).toLowerCase() : '';
}

function displayName(file: File): string {
  return file.name || 'file';
}

/** Image mime for the file, or null if it is not an image we draw. */
function imageMime(file: File): string | null {
  const t = file.type.toLowerCase();
  if (IMAGE_MIMES.has(t)) return t === 'image/jpg' ? 'image/jpeg' : t === 'image/x-ms-bmp' ? 'image/bmp' : t;
  if (t && t.startsWith('image/') && !IMAGE_MIMES.has(t)) return null;
  return IMAGE_MIME_BY_EXT[extOf(file.name)] ?? null;
}

function isPdf(file: File): boolean {
  return file.type.toLowerCase() === 'application/pdf' || extOf(file.name) === 'pdf';
}

function isText(file: File): boolean {
  const t = file.type.toLowerCase();
  if (t.startsWith('text/')) return true;
  if (t === 'application/json' || t === 'application/xml') return true;
  // Extensionless files with no mime are usually binary; only trust known extensions.
  const ext = extOf(file.name);
  return ext !== '' && TEXT_EXT.has(ext) && (t === '' || t.startsWith('application/'));
}

function isBoardFile(file: File): boolean {
  return file.name.toLowerCase().endsWith(FILE_EXTENSION);
}

/** Uniform factor (<= 1) so a w x h screen-px box fits within 60% of the viewport. */
function fitFactor(ctx: ImportContext, wPx: number, hPx: number): number {
  if (!(ctx.vw > 0 && ctx.vh > 0) || !(wPx > 0) || !(hPx > 0)) return 1;
  return Math.min(1, (ctx.vw * VIEWPORT_FIT) / wPx, (ctx.vh * VIEWPORT_FIT) / hPx);
}

function fileCard(ctx: ImportContext, file: File, mime?: string): Block {
  const asset = assetFromBlob(file, displayName(file), mime || file.type || 'application/octet-stream');
  ctx.app.store.assets.put(asset);
  const el = createFile(
    { id: asset.id, name: asset.name, mime: asset.mime, size: file.size },
    { x: 0, y: 0 },
    ctx.z,
    { ...ctx.style, fontSize: 14 / ctx.z },
  );
  return { els: [el], w: el.w, h: el.h };
}

async function imageBlock(ctx: ImportContext, file: File, mime: string): Promise<Block> {
  // Re-wrap so the blob carries the detected mime even when the browser gave none (an SVG served as '' will not decode).
  const blob = file.type === mime ? file : new Blob([file], { type: mime });
  let size: { width: number; height: number };
  try {
    size = await measureImage(blob);
  } catch {
    ctx.errors.push(`Could not read the image ${displayName(file)}; added it as a file.`);
    return fileCard(ctx, file);
  }
  const k = fitFactor(ctx, size.width, size.height);
  const w = (size.width * k) / ctx.z;
  const h = (size.height * k) / ctx.z;
  const asset = assetFromBlob(blob, displayName(file), mime);
  ctx.app.store.assets.put(asset);
  const el = createImage(asset.id, { x: 0, y: 0, w, h }, ctx.style);
  return { els: [el], w, h };
}

async function textBlock(ctx: ImportContext, file: File): Promise<Block> {
  // UTF-8 uses at most 4 bytes per char, so anything bigger is certainly too long.
  if (file.size > MAX_TEXT_CHARS * 4) return fileCard(ctx, file);
  let decoded: string | null;
  try {
    decoded = decodeTextBytes(new Uint8Array(await file.arrayBuffer()));
  } catch {
    ctx.errors.push(`Could not read ${displayName(file)}.`);
    return fileCard(ctx, file);
  }
  // Not text after all: keep the original bytes as a file card.
  if (decoded === null) return fileCard(ctx, file, 'application/octet-stream');
  const text = decoded.replace(/\r\n?/g, '\n').replace(/^\uFEFF/, '').replace(/\s+$/, '');
  if (text.length === 0 || text.length > MAX_TEXT_CHARS) return fileCard(ctx, file);
  const mono = !PROSE_EXT.has(extOf(file.name)) || (file.type !== '' && !/^text\/(plain|markdown)/.test(file.type));
  const style = styleForTool({ ...ctx.app.store.prefs, ...(mono ? { fontFamily: 'mono' as const } : {}) }, ctx.z, 'text');
  const el = createText({ x: 0, y: 0 }, text, style);
  return { els: [el], w: el.w, h: el.h };
}

type PdfJs = typeof import('pdfjs-dist');
let pdfjsPromise: Promise<PdfJs> | null = null;

function loadPdfJs(): Promise<PdfJs> {
  pdfjsPromise ??= import('pdfjs-dist').then((mod) => {
    mod.GlobalWorkerOptions.workerSrc = new URL('pdfjs-dist/build/pdf.worker.min.mjs', import.meta.url).href;
    return mod;
  });
  // Allow a retry after a failed chunk load.
  pdfjsPromise.catch(() => {
    pdfjsPromise = null;
  });
  return pdfjsPromise;
}

function canvasToPng(canvas: HTMLCanvasElement): Promise<Blob> {
  return new Promise((resolve, reject) =>
    canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('toBlob failed'))), 'image/png'),
  );
}

async function pdfBlock(ctx: ImportContext, file: File): Promise<Block> {
  const pages: { blob: Blob; wPx: number; hPx: number }[] = [];
  let total = 0;
  try {
    const pdfjs = await loadPdfJs();
    // pdfjs-dist >= 6 has no eval-based font path any more (the `isEvalSupported` option was removed with it),
    // so the defaults are the hardened ones. The document is released through the loading task (task.destroy()).
    const task = pdfjs.getDocument({ data: new Uint8Array(await file.arrayBuffer()) });
    try {
      const doc = await task.promise;
      total = doc.numPages;
      for (let i = 1; i <= Math.min(total, MAX_PDF_PAGES); i++) {
        const page = await doc.getPage(i);
        const base = page.getViewport({ scale: 1 });
        const scale = Math.min(PDF_RENDER_SCALE, PDF_MAX_RASTER / Math.max(base.width, base.height, 1));
        const viewport = page.getViewport({ scale });
        const canvas = document.createElement('canvas');
        canvas.width = Math.max(1, Math.ceil(viewport.width));
        canvas.height = Math.max(1, Math.ceil(viewport.height));
        await page.render({ canvas, viewport }).promise;
        const blob = await canvasToPng(canvas);
        canvas.width = 0;
        canvas.height = 0;
        page.cleanup();
        pages.push({ blob, wPx: base.width * PX_PER_PT, hPx: base.height * PX_PER_PT });
      }
    } finally {
      await task.destroy();
    }
  } catch (err) {
    const locked = err instanceof Error && err.name === 'PasswordException';
    ctx.errors.push(
      locked
        ? `${displayName(file)} is password-protected; added it as a file.`
        : `Could not render ${displayName(file)}; added it as a file.`,
    );
    return fileCard(ctx, file, 'application/pdf');
  }
  if (pages.length === 0) return fileCard(ctx, file, 'application/pdf');
  if (total > MAX_PDF_PAGES) ctx.errors.push(`Only the first ${MAX_PDF_PAGES} of ${total} pages of ${displayName(file)} were added.`);

  // One factor for all pages so they keep their relative sizes.
  const k = Math.min(...pages.map((p) => fitFactor(ctx, p.wPx, p.hPx)));
  const gap = PAGE_GAP_PX / ctx.z;
  const els: WBElement[] = [];
  let y = 0;
  let maxW = 0;
  const name = displayName(file).replace(/\.pdf$/i, '');
  pages.forEach((p, i) => {
    const w = (p.wPx * k) / ctx.z;
    const h = (p.hPx * k) / ctx.z;
    const asset = assetFromBlob(p.blob, `${name}-page-${i + 1}.png`, 'image/png');
    ctx.app.store.assets.put(asset);
    els.push(createImage(asset.id, { x: 0, y, w, h }, ctx.style));
    y += h + gap;
    maxW = Math.max(maxW, w);
  });
  // Centre narrower pages under the widest one.
  const centred = els.map((el) => translateElement(el, (maxW - el.w) / 2, 0));
  return { els: centred, w: maxW, h: y - gap };
}

async function blockFor(ctx: ImportContext, file: File): Promise<Block | null> {
  if (file.size > MAX_FILE_BYTES) {
    ctx.errors.push(`${displayName(file)} is too large (max ${MAX_FILE_BYTES / 1024 / 1024} MB).`);
    return null;
  }
  const mime = imageMime(file);
  if (mime) return imageBlock(ctx, file, mime);
  if (isPdf(file)) return pdfBlock(ctx, file);
  if (isText(file)) return textBlock(ctx, file);
  return fileCard(ctx, file);
}

/** Row layout with wrapping; returns the translated elements. */
function layoutBlocks(ctx: ImportContext, blocks: readonly Block[]): WBElement[] {
  const gap = ITEM_GAP_PX / ctx.z;
  const maxRow = ((ctx.vw > 0 ? ctx.vw : 1000) * 3) / ctx.z;
  const out: WBElement[] = [];
  let x = 0;
  let y = 0;
  let rowH = 0;
  for (const b of blocks) {
    if (x > 0 && x + b.w > maxRow) {
      x = 0;
      y += rowH + gap;
      rowH = 0;
    }
    for (const el of b.els) out.push(translateElement(el, x, y));
    x += b.w + gap;
    rowH = Math.max(rowH, b.h);
  }
  return out;
}

/** Screen px kept around an imported group that had to be framed. */
const FRAME_PADDING_PX = 48;

/**
 * If the just-inserted (selected) group is not fully visible in the part of
 * the viewport the chrome leaves free (see chromeFreeArea, which includes
 * the style panel the new selection opens), frame it there: a
 * zoomToRect-style fit with padding that never zooms IN beyond the current
 * zoom (it only pans, or zooms out).
 */
function frameImported(store: Store): void {
  const vp = store.viewport;
  const box = contentBounds(store.selectedElements());
  if (!box || !(vp.w > 0 && vp.h > 0)) return;
  const area = chromeFreeArea(vp.w, vp.h);
  const s = worldRectToScreen(store.camera, box);
  if (s.x >= area.x && s.y >= area.y && s.x + s.w <= area.x + area.w && s.y + s.h <= area.y + area.h) return;
  const pad = Math.min(FRAME_PADDING_PX, area.w / 8, area.h / 8);
  const fit = fitRect(box, { w: area.w, h: area.h }, pad, { maxZoom: store.camera.z });
  store.setCamera({ x: fit.x - area.x / fit.z, y: fit.y - area.y / fit.z, z: fit.z });
}

/**
 * Import arbitrary files onto the board, laid out left-to-right (wrapping
 * into rows) and centred on `at` (default: viewport centre); selects them and
 * commits once. Sizes are relative to the current zoom so new things appear
 * at a sensible on-screen size. If the whole group (e.g. stacked PDF pages)
 * is then not fully visible, the camera frames it (see frameImported).
 *  - Images (png, jpeg, gif, webp, svg, bmp, avif): image element. Natural
 *    size / zoom, scaled down to fit within 60% of the viewport.
 *  - PDF: every page (first 30; toast if truncated) rendered with pdfjs-dist
 *    (dynamic import; worker via `new URL('pdfjs-dist/build/pdf.worker.min.mjs', import.meta.url)`)
 *    at ~2x scale to PNG and added as image elements stacked vertically with
 *    a gap. If rendering fails, falls back to a file card.
 *  - Plain text (text/*, .md, .txt, .csv, .json, .log ...) up to 4000 chars: a text element
 *    (mono font for code-like types), decoded by decodeTextBytes (UTF-8, else
 *    windows-1252 when plausibly Latin). Longer ones, and bytes that do not
 *    decode as text (binary, Shift_JIS, GBK, cp1251 ...): file card.
 *  - Anything else: file card (createFile) -- the payload is kept as an asset
 *    and can be downloaded again.
 * Shows a toast for rejected / failed files, never throws.
 */
export async function importFiles(app: App, files: readonly File[], at?: Point): Promise<void> {
  try {
    const { store } = app;
    const z = store.camera.z > 0 && Number.isFinite(store.camera.z) ? store.camera.z : 1;
    const ctx: ImportContext = {
      app,
      z,
      vw: store.viewport.w,
      vh: store.viewport.h,
      style: styleForTool(store.prefs, z, 'select'),
      errors: [],
    };
    const blocks: Block[] = [];
    for (const file of files) {
      try {
        const b = await blockFor(ctx, file);
        if (b) blocks.push(b);
      } catch (err) {
        console.error('Import failed', err);
        ctx.errors.push(`Could not add ${displayName(file)}.`);
      }
    }
    const els = layoutBlocks(ctx, blocks);
    if (els.length > 0) {
      const center = at && Number.isFinite(at.x) && Number.isFinite(at.y) ? at : undefined;
      insertElements(store, els, center);
      // The style panel re-renders for the new selection in a microtask; let it
      // run first so frameImported can measure the open panel.
      await Promise.resolve();
      frameImported(store);
    }
    if (ctx.errors.length > 0) {
      const more = ctx.errors.length > 1 ? ` (+${ctx.errors.length - 1} more)` : '';
      app.toast(ctx.errors[0] + more, 'error');
    }
  } catch (err) {
    console.error('Import failed', err);
    app.toast('Could not add the files.', 'error');
  }
}

/** File picker -> importFiles. */
export async function insertFilesDialog(app: App): Promise<void> {
  const files = await pickFiles({ multiple: true });
  if (files.length > 0) await importFiles(app, files);
}

function hasFiles(e: DragEvent): boolean {
  const types = e.dataTransfer?.types;
  return !!types && Array.from(types).includes('Files');
}

/**
 * Drag & drop onto the window: show a full-window "Drop files to add them"
 * hint while dragging files over, import at the drop point. A dropped .qwb
 * file opens as a board (same confirmation as openBoardDialog).
 * Must preventDefault so the browser never navigates to the dropped file.
 */
export function initDragAndDrop(app: App, root: HTMLElement): void {
  const hint = h('div', { class: 'qwb-drop-hint', 'aria-hidden': 'true' }, h('div', { class: 'qwb-drop-hint-card', text: 'Drop files to add them' }));
  root.append(hint);
  // dragenter/dragleave fire for every child element; count them to avoid flicker.
  let depth = 0;
  const show = (on: boolean): void => {
    hint.classList.toggle('is-visible', on);
  };
  const reset = (): void => {
    depth = 0;
    show(false);
  };

  window.addEventListener('dragenter', (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    depth++;
    show(true);
  });
  window.addEventListener('dragover', (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
  });
  window.addEventListener('dragleave', (e) => {
    if (!hasFiles(e)) return;
    depth = Math.max(0, depth - 1);
    if (depth === 0) show(false);
  });
  window.addEventListener('dragend', reset);
  window.addEventListener('drop', (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    reset();
    const files = e.dataTransfer ? Array.from(e.dataTransfer.files) : [];
    if (files.length === 0) return;
    const board = files.find(isBoardFile);
    const rest = files.filter((f) => !isBoardFile(f));
    if (board) {
      void openBoardFile(app, board).then(() => {
        if (rest.length > 0) void importFiles(app, rest);
      });
      return;
    }
    const canvas = document.getElementById('board');
    const r = canvas ? canvas.getBoundingClientRect() : { left: 0, top: 0 };
    const at = screenToWorld(app.store.camera, { x: e.clientX - r.left, y: e.clientY - r.top });
    void importFiles(app, rest, at);
  });
}

/** Download the current board as "<timestamped>.qwb" (serializeBoard). */
export async function saveBoardFile(app: App): Promise<void> {
  try {
    const blob = await serializeBoard(app.store.toDocument(), app.store.assets.all());
    downloadBlob(blob, `${timestampedName('board')}${FILE_EXTENSION}`);
  } catch (err) {
    console.error('Save failed', err);
    app.toast('Could not save the board.', 'error');
  }
}

/** Load a .qwb file, asking first when that would replace a non-empty board. Never throws. */
export async function openBoardFile(app: App, file: Blob): Promise<boolean> {
  const { store } = app;
  try {
    const { doc, assets } = await deserializeBoard(file);
    if (store.elements.length > 0) {
      const ok = await app.confirm({
        title: 'Open this board?',
        message: 'Opening a board replaces everything on the current board.',
        confirmLabel: 'Open board',
        danger: true,
      });
      if (!ok) return false;
    }
    endExport(store);
    store.assets.clear();
    for (const a of assets) store.assets.put(a);
    store.loadDocument(doc);
    if (!doc.camera) zoomToFit(store);
    app.toast('Board opened');
    return true;
  } catch (err) {
    const message = err instanceof Error && err.name === 'Error' && err.message ? err.message : 'Could not open the board.';
    app.toast(message, 'error');
    return false;
  }
}

/**
 * Pick a .qwb file and load it (deserializeBoard -> assets -> store.loadDocument).
 * If the current board is not empty, ask first (app.confirm): opening
 * replaces it. Errors -> toast.
 */
export async function openBoardDialog(app: App): Promise<void> {
  const files = await pickFiles({ accept: `${FILE_EXTENSION},application/json` });
  const file = files[0];
  if (file) await openBoardFile(app, file);
}

/** Download the asset behind a 'file' element under its original name (as application/octet-stream). */
export function downloadFileElement(app: App, elementId: string): void {
  const el = app.store.getElement(elementId);
  if (!el || el.type !== 'file') return;
  const asset = app.store.assets.get(el.assetId);
  if (!asset) {
    app.toast('The file data is missing.', 'error');
    return;
  }
  // octet-stream so the browser saves it instead of rendering it (e.g. an HTML attachment).
  downloadBlob(new Blob([asset.blob], { type: 'application/octet-stream' }), el.name || asset.name || 'file');
}
