/**
 * Getting files onto the board, and board files in/out. Owner: io agent.
 */
import './io.css';
import type { App } from '../app';
import { insertElements, viewportCenter, zoomToFit } from '../core/actions';
import { assetFromBlob } from '../core/assets';
import { fitRect, screenToWorld, worldRectToScreen } from '../core/camera';
import { FILE_EXTENSION } from '../core/constants';
import { contentBounds, createFile, createImage, createText, elementsAABB, styleForTool, translateElement } from '../core/elements';
import { deserializeBoard, serializeBoard } from '../core/serialize';
import type { Store } from '../core/store';
import type { ImageElement, Point, Style, WBElement } from '../core/types';
import { type PageSize, stackPages } from '../pdf/geometry';
import { measureImage } from '../render/images';
import { chromeFreeArea, h } from '../ui/dom';
import { decodeTextBytes } from './decode';
import { downloadBlob, pickFiles, timestampedName } from './download';
import { endExport } from './export';

/** Max size of a single imported file (bytes). Larger files are rejected with a toast. */
export const MAX_FILE_BYTES = 50 * 1024 * 1024;

export const MAX_PDF_PAGES = 500;
const MAX_TEXT_CHARS = 4000;
/** Imported things are scaled down to fit this fraction of the viewport (screen px). */
const VIEWPORT_FIT = 0.6;
/** Gaps in screen px (divided by zoom). */
const ITEM_GAP_PX = 24;
const PAGE_GAP_PX = 16;
/** Screen px the first page of an imported PDF is wide, where the viewport allows. */
const PDF_READ_WIDTH_PX = 820;
const PDF_MARGIN_PX = 24;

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
  /** The pages of a PDF. */
  readonly pdf?: boolean;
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

/** Screen px an imported PDF's first page is shown wide in a viewport `vw` px wide. */
export function pdfReadingWidth(vw: number): number {
  return vw > 0 ? Math.min(PDF_READ_WIDTH_PX, Math.max(1, vw - 2 * PDF_MARGIN_PX)) : PDF_READ_WIDTH_PX;
}

/** Page sizes (points) of a PDF, the first MAX_PDF_PAGES of them, and its page count. */
async function pdfPageSizes(blob: Blob): Promise<{ sizes: PageSize[]; total: number }> {
  const { openPdf } = await import('../pdf/pdfjs');
  const source = await openPdf(blob);
  try {
    const n = Math.min(source.numPages, MAX_PDF_PAGES);
    const sizes: PageSize[] = [];
    for (let i = 0; i < n; i += 16) {
      const batch = Array.from({ length: Math.min(16, n - i) }, (_, k) => source.size(i + k + 1));
      sizes.push(...(await Promise.all(batch)));
    }
    return { sizes, total: source.numPages };
  } finally {
    await source.destroy();
  }
}

/**
 * The PDF itself is kept as one asset; every page is an image element that
 * names it and its page number, rendered when shown (pdf/pages.ts).
 */
async function pdfBlock(ctx: ImportContext, file: File): Promise<Block> {
  const blob = file.type === 'application/pdf' ? file : new Blob([file], { type: 'application/pdf' });
  let pages: { sizes: PageSize[]; total: number };
  try {
    pages = await pdfPageSizes(blob);
  } catch (err) {
    const locked = err instanceof Error && err.name === 'PasswordException';
    ctx.errors.push(
      locked
        ? `${displayName(file)} is password-protected; added it as a file.`
        : `Could not render ${displayName(file)}; added it as a file.`,
    );
    return fileCard(ctx, file, 'application/pdf');
  }
  const { sizes, total } = pages;
  if (sizes.length === 0) return fileCard(ctx, file, 'application/pdf');
  if (total > MAX_PDF_PAGES) ctx.errors.push(`Only the first ${MAX_PDF_PAGES} of ${total} pages of ${displayName(file)} were added.`);

  const asset = assetFromBlob(blob, displayName(file), 'application/pdf');
  ctx.app.store.assets.put(asset);
  // World units per point, one factor for all pages so they keep their relative sizes.
  const k = pdfReadingWidth(ctx.vw) / Math.max(sizes[0].width, 1) / ctx.z;
  const stack = stackPages(sizes.map((s) => ({ width: s.width * k, height: s.height * k })), PAGE_GAP_PX / ctx.z);
  // Pages are paper: opaque whatever the drawing opacity is.
  const style = { ...ctx.style, opacity: 1 };
  const els = stack.rects.map((r, i): ImageElement => ({ ...createImage(asset.id, r, style), page: i + 1 }));
  return { els, w: stack.w, h: stack.h, pdf: true };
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
 * Show the first page of a new PDF from its top, as wide as it is (zooming out
 * if the space the chrome leaves is narrower), so scrolling runs down the
 * document.
 */
function frameFirstPage(store: Store, id: string): void {
  const vp = store.viewport;
  const page = store.getElement(id);
  if (!page || !(page.w > 0) || !(vp.w > 0 && vp.h > 0)) return;
  const area = chromeFreeArea(vp.w, vp.h);
  const pad = Math.min(PDF_MARGIN_PX, area.w / 16);
  const z = Math.min(store.camera.z, (area.w - 2 * pad) / page.w);
  if (!(z > 0)) return;
  store.setCamera({ x: page.x + page.w / 2 - (area.x + area.w / 2) / z, y: page.y - (area.y + pad) / z, z });
}

/**
 * Import arbitrary files onto the board, laid out left-to-right (wrapping
 * into rows) and centred on `at` (default: viewport centre); selects them and
 * commits once. Sizes are relative to the current zoom so new things appear
 * at a sensible on-screen size. If the whole group (e.g. stacked PDF pages)
 * is then not fully visible, the camera frames it (see frameImported).
 *  - Images (png, jpeg, gif, webp, svg, bmp, avif): image element. Natural
 *    size / zoom, scaled down to fit within 60% of the viewport.
 *  - PDF: the original bytes become one asset and every page (first
 *    MAX_PDF_PAGES; toast if truncated) an image element with `page`, stacked
 *    vertically with a gap, the first one PDF_READ_WIDTH_PX wide on screen. If
 *    only PDFs were imported, the camera shows the first page from its top.
 *    A PDF that can not be opened becomes a file card.
 *  - Plain text (text/*, .md, .txt, .csv, .json, .log ...) up to 4000 chars: a text element
 *    (mono font for code-like types), decoded by decodeTextBytes (UTF-8, else
 *    windows-1252 when plausibly Latin). Longer ones, and bytes that do not
 *    decode as text (binary, Shift_JIS, GBK, cp1251 ...): file card.
 *  - Anything else: file card (createFile) -- the payload is kept as an asset
 *    and can be downloaded again.
 * Shows a toast for rejected / failed files, never throws.
 */
export async function importFiles(app: App, files: readonly File[], at?: Point): Promise<void> {
  // A view-only board takes nothing (say so before any file is read).
  if (app.store.readOnly) return void app.store.onRefused?.();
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
      let center = at && Number.isFinite(at.x) && Number.isFinite(at.y) ? at : undefined;
      // Only PDFs: it is the first page that goes where new things go, not the middle of the stack.
      const reading = blocks.every((b) => b.pdf);
      const box = reading ? elementsAABB(els) : null;
      if (box) {
        const first = els[0];
        const c = center ?? viewportCenter(store);
        center = { x: c.x + (box.x + box.w / 2) - (first.x + first.w / 2), y: c.y + (box.y + box.h / 2) - (first.y + first.h / 2) };
      }
      insertElements(store, els, center);
      // The style panel re-renders for the new selection in a microtask; let it
      // run first so the framing can measure the open panel.
      await Promise.resolve();
      if (reading) frameFirstPage(store, els[0].id);
      else frameImported(store);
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
  if (store.readOnly) {
    store.onRefused?.();
    return false;
  }
  // Opening a file replaces the board: on a shared one that would be everyone's board.
  if (store.access === 'live') {
    app.toast(SHARED_OPEN_NOTE, 'error');
    return false;
  }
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

/** Why a board file cannot be opened onto a shared board. */
export const SHARED_OPEN_NOTE = 'Opening a board file would replace this shared board for everyone. Import it as a new board on the home page instead.';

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
