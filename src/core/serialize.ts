/**
 * Validation + (de)serialization of boards. Owner: store agent.
 *
 * Everything read from disk / IndexedDB / the clipboard is UNTRUSTED: it must
 * go through sanitizeDocument / sanitizeElements, which drop anything
 * malformed instead of throwing (non-finite numbers, unknown types, missing
 * fields, wrong point counts, absurd string lengths > 1e6 chars, more than
 * 2e6 path points, invalid colours, ...) and normalise the rest (clamp
 * opacity to 0..1, cornerRadius to 0..0.5 and only on rect / diamond / note,
 * negative w/h -> abs, rotation of lines -> 0, duplicate ids -> re-id'd,
 * `locked` kept only when literally true, a path's `widths` clamped and kept
 * only when there is one per point).
 * Element text is the exception to the string limit: text longer than
 * MAX_TEXT_CHARS (1e6) is TRUNCATED and the element kept, so nothing the
 * editor can produce is ever dropped on reload.
 */
import { FILE_FORMAT_VERSION, MAX_ZOOM, MIN_ZOOM } from './constants';
import { cornerRadiusValue, takesCornerRadius } from './corners';
import { sanitizeWidths } from './widths';
import type {
  ArrowHead,
  Asset,
  Camera,
  Color,
  Dash,
  DocumentData,
  FontFamily,
  GraphCurve,
  GraphCurveKind,
  GraphElement,
  GraphParam,
  GraphPoint,
  GraphWindow,
  Style,
  TextAlign,
  WBElement,
} from './types';

const MAX_STRING = 1e6;
/** Longest element text kept by the sanitiser; longer text is cut to this length. */
export const MAX_TEXT_CHARS = 1e6;
const MAX_PATH_POINTS = 2e6;
/** Far beyond any sane coordinate (zoom reaches 1e12), but safe from overflow in later maths. */
const MAX_COORD = 1e30;
const MAX_ID = 200;

const DASHES: readonly Dash[] = ['solid', 'dashed', 'dotted'];
const HEADS: readonly ArrowHead[] = ['none', 'arrow', 'triangle', 'dot'];
const FAMILIES: readonly FontFamily[] = ['sans', 'serif', 'mono'];
const ALIGNS: readonly TextAlign[] = ['left', 'center', 'right'];
const SAFE_IMAGE_MIMES = new Set([
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
  'image/svg+xml',
  'image/bmp',
  'image/avif',
]);

/** Used only when a stored element has no usable style fields at all. */
const FALLBACK_STYLE: Style = {
  stroke: 'ink',
  fill: 'transparent',
  strokeWidth: 2,
  dash: 'solid',
  opacity: 1,
  fontSize: 24,
  fontFamily: 'sans',
  textAlign: 'left',
  arrowStart: 'none',
  arrowEnd: 'none',
};

type Rec = Record<string, unknown>;

function isRec(v: unknown): v is Rec {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}
/** Own-property read only, so inherited names (constructor, __proto__) are never picked up. */
function get(o: Rec, key: string): unknown {
  return Object.prototype.hasOwnProperty.call(o, key) ? o[key] : undefined;
}
function coord(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) && Math.abs(v) <= MAX_COORD ? v : null;
}
function positive(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) && v > 0 && v <= MAX_COORD ? v : null;
}
function oneOf<T extends string>(v: unknown, list: readonly T[]): T | null {
  return typeof v === 'string' && (list as readonly string[]).includes(v) ? (v as T) : null;
}
function randomId(): string {
  const bytes = new Uint8Array(12);
  crypto.getRandomValues(bytes);
  let s = '';
  for (const b of bytes) s += b.toString(16).padStart(2, '0');
  return s;
}

const COLOR_RE = /^#(?:[0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/i;

/** True for 'ink', 'transparent', '#rgb', '#rrggbb', '#rrggbbaa' (case-insensitive). */
export function isValidColor(value: unknown): value is Color {
  return typeof value === 'string' && (value === 'ink' || value === 'transparent' || COLOR_RE.test(value));
}

/** Returns a valid Style built from `value`, falling back to `fallback` field by field. */
export function sanitizeStyle(value: unknown, fallback: Style): Style {
  const o: Rec = isRec(value) ? value : {};
  const opacity = get(o, 'opacity');
  // Optional: kept (clamped) when usable, else the fallback's, else absent (never a key holding undefined).
  const cornerRadius = cornerRadiusValue(get(o, 'cornerRadius')) ?? cornerRadiusValue(fallback.cornerRadius);
  return {
    stroke: isValidColor(get(o, 'stroke')) ? (get(o, 'stroke') as Color) : fallback.stroke,
    fill: isValidColor(get(o, 'fill')) ? (get(o, 'fill') as Color) : fallback.fill,
    strokeWidth: positive(get(o, 'strokeWidth')) ?? fallback.strokeWidth,
    dash: oneOf(get(o, 'dash'), DASHES) ?? fallback.dash,
    opacity:
      typeof opacity === 'number' && Number.isFinite(opacity) ? Math.min(1, Math.max(0, opacity)) : fallback.opacity,
    fontSize: positive(get(o, 'fontSize')) ?? fallback.fontSize,
    fontFamily: oneOf(get(o, 'fontFamily'), FAMILIES) ?? fallback.fontFamily,
    textAlign: oneOf(get(o, 'textAlign'), ALIGNS) ?? fallback.textAlign,
    arrowStart: oneOf(get(o, 'arrowStart'), HEADS) ?? fallback.arrowStart,
    arrowEnd: oneOf(get(o, 'arrowEnd'), HEADS) ?? fallback.arrowEnd,
    ...(cornerRadius === undefined ? {} : { cornerRadius }),
  };
}

function str(v: unknown): string | null {
  return typeof v === 'string' && v.length <= MAX_STRING ? v : null;
}

/** Element text: '' when absent, cut to MAX_TEXT_CHARS (never splitting a surrogate pair), null when not a string. */
function elementText(v: unknown): string | null {
  if (v === undefined) return '';
  if (typeof v !== 'string') return null;
  if (v.length <= MAX_TEXT_CHARS) return v;
  const last = v.charCodeAt(MAX_TEXT_CHARS - 1);
  const end = last >= 0xd800 && last <= 0xdbff ? MAX_TEXT_CHARS - 1 : MAX_TEXT_CHARS;
  return v.slice(0, end);
}

function flatPoints(v: unknown, allowed: (n: number) => boolean): number[] | null {
  if (!Array.isArray(v) || v.length > MAX_PATH_POINTS * 2 || !allowed(v.length)) return null;
  const out: number[] = new Array<number>(v.length);
  for (let i = 0; i < v.length; i++) {
    const n = coord(v[i]);
    if (n === null) return null;
    out[i] = n;
  }
  return out;
}

/** Caps of a graph element; the graph editor and the solver stay within them. */
export const GRAPH_LIMITS = { curves: 8, points: 24, params: 8, exprChars: 300, labelChars: 120 } as const;
const GRAPH_KINDS: readonly GraphCurveKind[] = ['function', 'function_of_y', 'parametric', 'polar', 'implicit', 'surface'];
/** A group id kept as it is when it is a short string (see BaseElement.group). */
function groupField(v: unknown): { group?: string } {
  return typeof v === 'string' && v !== '' && v.length <= 64 ? { group: v } : {};
}
const PARAM_NAME_RE = /^[A-Za-z]{1,16}$/;

function shortText(v: unknown, max: number): string {
  return typeof v === 'string' ? v.slice(0, max) : '';
}

function records(v: unknown, max: number): Rec[] {
  return Array.isArray(v) ? v.slice(0, max).filter(isRec) : [];
}

function graphContent(o: Rec): Omit<GraphElement, 'id' | 'type' | 'x' | 'y' | 'w' | 'h' | 'rotation' | 'style' | 'locked'> {
  const num = (r: Rec, key: string): number => coord(get(r, key)) ?? 0;
  const color = (v: unknown): Color => (isValidColor(v) ? v : 'ink');
  const curves: GraphCurve[] = [];
  for (const c of records(get(o, 'curves'), GRAPH_LIMITS.curves)) {
    const kind = oneOf(get(c, 'kind'), GRAPH_KINDS);
    if (!kind) continue;
    curves.push({
      kind,
      expr: shortText(get(c, 'expr'), GRAPH_LIMITS.exprChars),
      expr2: shortText(get(c, 'expr2'), GRAPH_LIMITS.exprChars),
      tMin: num(c, 'tMin'),
      tMax: num(c, 'tMax'),
      color: color(get(c, 'color')),
      dashed: get(c, 'dashed') === true,
      label: shortText(get(c, 'label'), GRAPH_LIMITS.labelChars),
    });
  }
  const points: GraphPoint[] = records(get(o, 'points'), GRAPH_LIMITS.points).map((p) => ({
    x: num(p, 'x'),
    y: num(p, 'y'),
    label: shortText(get(p, 'label'), GRAPH_LIMITS.labelChars),
    color: color(get(p, 'color')),
  }));
  const params: GraphParam[] = [];
  for (const p of records(get(o, 'params'), GRAPH_LIMITS.params)) {
    const name = get(p, 'name');
    if (typeof name !== 'string' || !PARAM_NAME_RE.test(name) || params.some((q) => q.name === name)) continue;
    const min = num(p, 'min');
    const max = Math.max(min, num(p, 'max'));
    params.push({ name, value: Math.min(max, Math.max(min, num(p, 'value'))), min, max, step: Math.abs(num(p, 'step')) });
  }
  const w: Rec = isRec(get(o, 'window')) ? (get(o, 'window') as Rec) : {};
  const window: GraphWindow = {
    xMin: num(w, 'xMin'),
    xMax: num(w, 'xMax'),
    yMin: num(w, 'yMin'),
    yMax: num(w, 'yMax'),
    zMin: num(w, 'zMin'),
    zMax: num(w, 'zMax'),
  };
  return {
    title: shortText(get(o, 'title'), GRAPH_LIMITS.labelChars),
    xLabel: shortText(get(o, 'xLabel'), GRAPH_LIMITS.labelChars),
    yLabel: shortText(get(o, 'yLabel'), GRAPH_LIMITS.labelChars),
    curves,
    points,
    params,
    window,
    yaw: num(o, 'yaw'),
    pitch: num(o, 'pitch'),
  };
}

function sanitizeElement(value: unknown, usedIds: Set<string>): WBElement | null {
  if (!isRec(value)) return null;
  const x = coord(get(value, 'x'));
  const y = coord(get(value, 'y'));
  const w = coord(get(value, 'w'));
  const h = coord(get(value, 'h'));
  if (x === null || y === null || w === null || h === null) return null;

  let id = get(value, 'id');
  if (typeof id !== 'string' || id.length === 0 || id.length > MAX_ID || usedIds.has(id)) {
    do id = randomId();
    while (usedIds.has(id as string));
  }
  const rot = coord(get(value, 'rotation'));
  const base = {
    id: id as string,
    x,
    y,
    w: Math.abs(w),
    h: Math.abs(h),
    rotation: rot ?? 0,
    style: sanitizeStyle(get(value, 'style'), FALLBACK_STYLE),
    ...(get(value, 'locked') === true ? { locked: true as const } : {}),
    ...groupField(get(value, 'group')),
  };

  let el: WBElement | null = null;
  switch (get(value, 'type')) {
    case 'rect':
    case 'ellipse':
    case 'diamond':
    case 'note': {
      const text = elementText(get(value, 'text'));
      if (text === null) return null;
      el = { ...base, type: get(value, 'type') as 'rect' | 'ellipse' | 'diamond' | 'note', text };
      break;
    }
    case 'text': {
      const text = elementText(get(value, 'text'));
      if (text === null) return null;
      el = { ...base, type: 'text', text };
      break;
    }
    case 'path': {
      const points = flatPoints(get(value, 'points'), (n) => n >= 2 && n % 2 === 0);
      if (!points) return null;
      const widths = sanitizeWidths(get(value, 'widths'), points.length / 2);
      el = { ...base, type: 'path', points, highlighter: get(value, 'highlighter') === true, ...(widths ? { widths } : {}) };
      break;
    }
    case 'line': {
      const points = flatPoints(get(value, 'points'), (n) => n === 4 || n === 6);
      if (!points) return null;
      el = { ...base, rotation: 0, type: 'line', points };
      break;
    }
    case 'image': {
      const assetId = str(get(value, 'assetId'));
      if (!assetId || assetId.length > MAX_ID) return null;
      const page = get(value, 'page');
      el = {
        ...base,
        type: 'image',
        assetId,
        ...(typeof page === 'number' && Number.isSafeInteger(page) && page >= 1 ? { page } : {}),
      };
      break;
    }
    case 'file': {
      const assetId = str(get(value, 'assetId'));
      const name = str(get(value, 'name'));
      const mime = str(get(value, 'mime'));
      const size = get(value, 'size');
      if (!assetId || assetId.length > MAX_ID || name === null || mime === null) return null;
      el = {
        ...base,
        type: 'file',
        assetId,
        name,
        mime,
        size: typeof size === 'number' && Number.isFinite(size) && size >= 0 ? size : 0,
      };
      break;
    }
    case 'graph':
      el = { ...base, type: 'graph', ...graphContent(value) };
      break;
    default:
      return null;
  }
  // Only shapes with corners carry a corner radius (types.ts Style.cornerRadius).
  if (el.style.cornerRadius !== undefined && !takesCornerRadius(el.type)) {
    const { cornerRadius: _dropped, ...style } = el.style;
    el = { ...el, style } as WBElement;
  }
  usedIds.add(el.id);
  return el;
}

/** Keeps only well-formed elements (see file comment). Never throws. */
export function sanitizeElements(value: unknown): WBElement[] {
  if (!Array.isArray(value)) return [];
  const used = new Set<string>();
  const out: WBElement[] = [];
  try {
    for (const v of value) {
      const el = sanitizeElement(v, used);
      if (el) out.push(el);
    }
  } catch {
    // Hostile getters / exotic objects: keep what was validated so far.
  }
  return out;
}

function sanitizeCamera(value: unknown): Camera | undefined {
  if (!isRec(value)) return undefined;
  const x = coord(get(value, 'x'));
  const y = coord(get(value, 'y'));
  const z = positive(get(value, 'z'));
  if (x === null || y === null || z === null) return undefined;
  return { x, y, z: Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, z)) };
}

/** Never throws; returns an empty document for garbage input. */
export function sanitizeDocument(value: unknown): DocumentData {
  if (!isRec(value)) return { elements: [] };
  const elements = sanitizeElements(get(value, 'elements'));
  const camera = sanitizeCamera(get(value, 'camera'));
  return camera ? { elements, camera } : { elements };
}

// ------------------------------------------------------------ base64
const B64_CHUNK = 3 * 10922; // multiple of 3 so chunks concatenate without padding

async function toBase64(blob: Blob): Promise<string> {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  const parts: string[] = [];
  for (let i = 0; i < bytes.length; i += B64_CHUNK) {
    const chunk = bytes.subarray(i, i + B64_CHUNK);
    let bin = '';
    for (let j = 0; j < chunk.length; j++) bin += String.fromCharCode(chunk[j]);
    parts.push(btoa(bin));
  }
  return parts.join('');
}

const B64_RE = /^[A-Za-z0-9+/]*={0,2}$/;
const B64_DECODE_CHUNK = 4 * 8192;

function fromBase64(data: string): Uint8Array<ArrayBuffer> | null {
  if (data.length % 4 !== 0 || !B64_RE.test(data)) return null;
  const pad = data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0;
  const out = new Uint8Array((data.length / 4) * 3 - pad);
  let pos = 0;
  try {
    for (let i = 0; i < data.length; i += B64_DECODE_CHUNK) {
      const bin = atob(data.slice(i, i + B64_DECODE_CHUNK));
      for (let j = 0; j < bin.length; j++) out[pos++] = bin.charCodeAt(j);
    }
  } catch {
    return null;
  }
  return out;
}

/** Ids of the assets referenced by image/file elements. */
export function referencedAssetIds(elements: readonly WBElement[]): Set<string> {
  const ids = new Set<string>();
  for (const el of elements) {
    if (el.type === 'image' || el.type === 'file') ids.add(el.assetId);
  }
  return ids;
}

/** An asset as stored in .qwb files and clipboard payloads. */
export interface AssetRecord {
  readonly id: string;
  readonly name: string;
  readonly mime: string;
  /** base64 of the bytes */
  readonly data: string;
}

/** Encode an asset for a .qwb file / clipboard payload. */
export async function assetToRecord(a: Asset): Promise<AssetRecord> {
  return { id: a.id, name: a.name, mime: a.mime, data: await toBase64(a.blob) };
}

/**
 * Decode UNTRUSTED asset records (see AssetRecord): keeps only well-formed
 * entries whose id is in `wanted` (first one wins), with valid base64. Mime
 * types are restricted to a safe list for images; anything else becomes
 * 'application/octet-stream'. Never throws.
 */
export function sanitizeAssetRecords(value: unknown, wanted: ReadonlySet<string>): Asset[] {
  const assets: Asset[] = [];
  if (!Array.isArray(value)) return assets;
  const seen = new Set<string>();
  try {
    for (const a of value) {
      if (!isRec(a)) continue;
      const id = get(a, 'id');
      const data = get(a, 'data');
      if (typeof id !== 'string' || id.length === 0 || id.length > MAX_ID || seen.has(id)) continue;
      if (!wanted.has(id) || typeof data !== 'string') continue;
      const bytes = fromBase64(data);
      if (!bytes) continue;
      const rawMime = get(a, 'mime');
      const mime =
        typeof rawMime === 'string' && SAFE_IMAGE_MIMES.has(rawMime.toLowerCase())
          ? rawMime.toLowerCase()
          : 'application/octet-stream';
      const rawName = get(a, 'name');
      const name = typeof rawName === 'string' && rawName.length <= 1000 && rawName ? rawName : 'file';
      seen.add(id);
      assets.push({ id, name, mime, blob: new Blob([bytes], { type: mime }) });
    }
  } catch {
    // Hostile getters: keep what was decoded so far.
  }
  return assets;
}

/**
 * .qwb file format (JSON):
 * {
 *   "app": "quickwb", "version": 1,
 *   "document": { "elements": [...], "camera": {...} },
 *   "assets": [ { "id", "name", "mime", "data": "<base64>" }, ... ]   // only assets referenced by elements
 * }
 */
export async function serializeBoard(doc: DocumentData, assets: readonly Asset[]): Promise<Blob> {
  const used = referencedAssetIds(doc.elements);
  const parts: string[] = [
    `{"app":"quickwb","version":${FILE_FORMAT_VERSION},"document":${JSON.stringify({
      elements: doc.elements,
      camera: doc.camera,
    })},"assets":[`,
  ];
  let first = true;
  for (const a of assets) {
    if (!used.has(a.id)) continue;
    const head = JSON.stringify({ id: a.id, name: a.name, mime: a.mime });
    // Splice the data field in by hand so large payloads never pass through JSON.stringify.
    parts.push(`${first ? '' : ','}${head.slice(0, -1)},"data":"`, await toBase64(a.blob), '"}');
    first = false;
  }
  parts.push(']}');
  return new Blob(parts, { type: 'application/json' });
}

/**
 * Parse a .qwb file. Rejects (throws Error with a user-presentable message)
 * when the file is not JSON or not a QuickWB board; otherwise sanitises
 * (assets via sanitizeAssetRecords).
 */
export async function deserializeBoard(file: Blob): Promise<{ doc: DocumentData; assets: Asset[] }> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(await file.text());
  } catch {
    throw new Error('This file is not a QuickWB board.');
  }
  if (!isRec(parsed) || get(parsed, 'app') !== 'quickwb' || !isRec(get(parsed, 'document'))) {
    throw new Error('This file is not a QuickWB board.');
  }
  const version = get(parsed, 'version');
  if (typeof version !== 'number' || !Number.isFinite(version) || version < 1) {
    throw new Error('This file is not a QuickWB board.');
  }
  if (version > FILE_FORMAT_VERSION) {
    throw new Error('This board was saved by a newer version of QuickWB.');
  }

  const doc = sanitizeDocument(get(parsed, 'document'));
  return { doc, assets: sanitizeAssetRecords(get(parsed, 'assets'), referencedAssetIds(doc.elements)) };
}
