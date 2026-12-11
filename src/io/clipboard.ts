/**
 * Copy / cut / paste. Owner: io agent.
 *
 * Native path (keyboard): listens to document 'copy' / 'cut' / 'paste'.
 * Ignored when the event target isEditableTarget() or the app is in export
 * mode.
 *  - copy/cut: writes 'application/x-quickwb' (JSON: { elements, sourceId })
 *    and 'text/plain' (the text of selected text-bearing elements) to
 *    e.clipboardData and preventDefault. Also keeps an in-memory copy.
 *  - paste, in priority order:
 *      1. 'application/x-quickwb' data -> sanitizeElements -> fresh ids ->
 *         insert centred on the pointer (app.tools.pointerWorld()) if it is
 *         over the board, else viewport centre; repeated pastes cascade by
 *         16 px. Image/file elements whose asset is not in store.assets are
 *         dropped.
 *      2. files in clipboardData (screenshots, copied images) -> importFiles.
 *      3. 'text/plain' -> a text element (current prefs), or a URL-only /
 *         long text likewise as text (cap 20000 chars).
 * Programmatic path (menus): copySelection / cutSelection use the in-memory
 * copy and try navigator.clipboard.writeText for the plain text;
 * pasteFromMenu pastes the in-memory copy if any, else tries
 * navigator.clipboard.read()/readText() and falls back to a toast
 * ("Press Ctrl+V to paste").
 */
import type { App } from '../app';
import { deleteSelection, insertElements, viewportCenter } from '../core/actions';
import { cloneElement, createText, newId, styleForTool } from '../core/elements';
import { sanitizeElements } from '../core/serialize';
import type { Point, WBElement } from '../core/types';
import { isEditableTarget, isMac } from '../ui/dom';
import { importFiles } from './files';

export const CLIPBOARD_MIME = 'application/x-quickwb';
const MAX_PASTE_CHARS = 20000;
const CASCADE_PX = 16;

interface Clip {
  readonly elements: readonly WBElement[];
  readonly sourceId: string;
  /** What went to text/plain, to recognise our own copy when only text survives the round trip. */
  readonly plain: string;
}

let memory: Clip | null = null;
let lastPasteSource: string | null = null;
let pasteCount = 0;

function textOf(els: readonly WBElement[]): string {
  const parts: string[] = [];
  for (const el of els) {
    if ('text' in el && el.text.trim()) parts.push(el.text);
  }
  return parts.join('\n\n');
}

/** Snapshot the selection into the in-memory clipboard; null when nothing is selected. */
function captureSelection(app: App): Clip | null {
  const els = app.store.selectedElements();
  if (els.length === 0) return null;
  memory = { elements: els, sourceId: newId(), plain: textOf(els) };
  return memory;
}

function serializeClip(clip: Clip): string {
  return JSON.stringify({ elements: clip.elements, sourceId: clip.sourceId });
}

/** Pointer position if it is over the board, else undefined (= viewport centre). */
function pasteCenter(app: App): Point | undefined {
  const p = app.tools.pointerWorld();
  return p && Number.isFinite(p.x) && Number.isFinite(p.y) ? p : undefined;
}

/** Insert copies of already-sanitised elements; returns false when nothing could be pasted. */
function pasteElements(app: App, elements: readonly WBElement[], sourceId: string): boolean {
  const { store } = app;
  // Assets are not part of the clipboard payload, so foreign images/files cannot be restored.
  const usable = elements.filter((el) => (el.type !== 'image' && el.type !== 'file') || store.assets.has(el.assetId));
  if (usable.length === 0) return false;
  if (sourceId === lastPasteSource) pasteCount++;
  else {
    lastPasteSource = sourceId;
    pasteCount = 0;
  }
  const d = (CASCADE_PX * pasteCount) / store.camera.z;
  const base = pasteCenter(app) ?? viewportCenter(store);
  const clones = usable.map((el) => cloneElement(el, 0, 0));
  insertElements(store, clones, { x: base.x + d, y: base.y + d });
  return true;
}

function pasteJson(app: App, json: string): boolean {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    return false;
  }
  if (typeof parsed !== 'object' || parsed === null) return false;
  const rec = parsed as Record<string, unknown>;
  const elements = sanitizeElements(rec.elements);
  const sourceId = typeof rec.sourceId === 'string' ? rec.sourceId.slice(0, 64) : json.slice(0, 64);
  return pasteElements(app, elements, sourceId);
}

function pasteText(app: App, raw: string): boolean {
  const text = raw.replace(/\r\n?/g, '\n').replace(/\s+$/, '').replace(/^\s*\n/, '').slice(0, MAX_PASTE_CHARS);
  if (!text.trim()) return false;
  const { store } = app;
  const el = createText({ x: 0, y: 0 }, text, styleForTool(store.prefs, store.camera.z, 'text'));
  insertElements(store, [el], pasteCenter(app));
  return true;
}

function pasteMemory(app: App): boolean {
  return memory !== null && pasteElements(app, memory.elements, memory.sourceId);
}

function ignored(app: App, e: Event): boolean {
  return app.store.mode === 'export' || isEditableTarget(e.target) || app.store.editingId !== null;
}

function onCopy(app: App, e: ClipboardEvent, cut: boolean): void {
  if (ignored(app, e) || !e.clipboardData) return;
  const clip = captureSelection(app);
  if (!clip) return;
  e.preventDefault();
  e.clipboardData.setData(CLIPBOARD_MIME, serializeClip(clip));
  e.clipboardData.setData('text/plain', clip.plain);
  if (cut) deleteSelection(app.store);
}

function onPaste(app: App, e: ClipboardEvent): void {
  if (ignored(app, e)) return;
  const data = e.clipboardData;
  if (!data) return;
  e.preventDefault();
  const json = data.getData(CLIPBOARD_MIME);
  if (json && pasteJson(app, json)) return;
  const files = Array.from(data.files);
  if (files.length > 0) {
    void importFiles(app, files, pasteCenter(app));
    return;
  }
  const text = data.getData('text/plain');
  // Our own menu copy only puts text on the system clipboard: recognise it and paste the real elements.
  if (memory && text === memory.plain && pasteMemory(app)) return;
  pasteText(app, text);
}

export function initClipboard(app: App): void {
  document.addEventListener('copy', (e) => onCopy(app, e, false));
  document.addEventListener('cut', (e) => onCopy(app, e, true));
  document.addEventListener('paste', (e) => onPaste(app, e));
}

function writePlainText(text: string): void {
  try {
    void navigator.clipboard?.writeText(text).catch(() => undefined);
  } catch {
    // Clipboard API unavailable (insecure context); the in-memory copy still works.
  }
}

export function copySelection(app: App): void {
  const clip = captureSelection(app);
  if (clip) writePlainText(clip.plain);
}

export function cutSelection(app: App): void {
  if (!captureSelection(app) || !memory) return;
  writePlainText(memory.plain);
  deleteSelection(app.store);
}

async function pasteFromSystem(app: App): Promise<boolean> {
  const clip = navigator.clipboard;
  if (!clip) return false;
  try {
    if (typeof clip.read === 'function') {
      const items = await clip.read();
      const files: File[] = [];
      for (const item of items) {
        const type = item.types.find((t) => t.startsWith('image/'));
        if (type) {
          const blob = await item.getType(type);
          files.push(new File([blob], `image.${type.slice(6).replace(/\W.*$/, '') || 'png'}`, { type }));
        }
      }
      if (files.length > 0) {
        await importFiles(app, files, pasteCenter(app));
        return true;
      }
      for (const item of items) {
        if (item.types.includes('text/plain')) {
          return pasteText(app, await (await item.getType('text/plain')).text());
        }
      }
      return false;
    }
  } catch {
    // Permission denied or unsupported: try readText below.
  }
  try {
    return pasteText(app, await clip.readText());
  } catch {
    return false;
  }
}

export function pasteFromMenu(app: App): void {
  if (app.store.mode === 'export') return;
  if (pasteMemory(app)) return;
  void pasteFromSystem(app).then((ok) => {
    if (!ok) app.toast(`Press ${isMac() ? '⌘' : 'Ctrl'}+V to paste`);
  });
}
