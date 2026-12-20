/**
 * The drawing process (started by service.ts, messages: protocol.ts). It runs
 * the CLIENT's own modules, so what it measures and draws is what the app
 * measures and draws:
 *  - src/core/text.ts + src/math: text layout, formulas typeset by MathJax
 *    (their size does not depend on any font);
 *  - src/core/serialize.ts: the sanitiser every client applies;
 *  - src/graph/model.ts: the lines of a graph's expression list;
 *  - src/render/renderer.ts: the canvas renderer, here on a Skia canvas
 *    (@napi-rs/canvas), with pdf.js for PDF pages.
 *
 * FONTS. The app draws with the device's system fonts, which a server does
 * not have. Three bundled fonts are registered under the first name of each
 * of the app's font stacks (core/text.ts), so the stacks resolve to them:
 * Inter for sans, Gelasio (the metrics of Georgia) for serif, Roboto Mono
 * (the advance of Menlo) for mono. Prose is therefore measured close to, not
 * exactly as, each device measures it; formulas are exact. Other scripts fall
 * back to whatever fonts the machine has.
 *
 * This file is read by Node's type stripping (no build): erasable syntax only,
 * explicit .ts extensions, and the client's extensionless imports are resolved
 * by hook.mjs. The process gets no environment, holds no keys and no
 * database, and exits when the server goes away.
 */
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { parseColor, SpecError } from '../mcp-elements.ts';
import type {
  Answer,
  AssetBytes,
  AssetReply,
  Envelope,
  GraphRequest,
  GraphResult,
  Inspected,
  InspectReply,
  LayoutRequest,
  LayoutResult,
  PrepareReply,
  ReadyMessage,
  RenderReply,
  RenderRequest,
  WireElement,
} from './protocol.ts';
import type { GraphCurve, GraphElement, GraphParam, GraphPoint, ImageElement, ShapeElement, Style, TextElement, WBElement } from '../../src/core/types.ts';

const require = createRequire(import.meta.url);

type CanvasLib = typeof import('@napi-rs/canvas');
type SkCanvas = import('@napi-rs/canvas').Canvas;
type SkImage = import('@napi-rs/canvas').Image;

let canvasLib: CanvasLib | null = null;
try {
  canvasLib = require('@napi-rs/canvas') as CanvasLib;
} catch {
  canvasLib = null;
}

/** [package file, the family name it answers to, the stack it leads]. */
const FONTS: readonly (readonly [string, string])[] = [
  ['@fontsource/inter/files/inter-all-400-normal.woff', 'system-ui'],
  ['@fontsource/inter/files/inter-all-600-normal.woff', 'system-ui'],
  ['@fontsource/inter/files/inter-all-700-normal.woff', 'system-ui'],
  ['@fontsource/gelasio/files/gelasio-all-400-normal.woff', 'Georgia'],
  ['@fontsource/gelasio/files/gelasio-all-700-normal.woff', 'Georgia'],
  ['@fontsource/roboto-mono/files/roboto-mono-all-400-normal.woff', 'ui-monospace'],
  ['@fontsource/roboto-mono/files/roboto-mono-all-700-normal.woff', 'ui-monospace'],
];

if (canvasLib) {
  const lib = canvasLib;
  const scope = globalThis as Record<string, unknown>;
  // What the client's code expects of a browser: paths for formulas, and a canvas to measure text with (core/text.ts).
  scope['Path2D'] = lib.Path2D;
  scope['OffscreenCanvas'] = function OffscreenCanvas(width: number, height: number): SkCanvas {
    return lib.createCanvas(width, height);
  };
  for (const [file, family] of FONTS) {
    try {
      lib.GlobalFonts.registerFromPath(require.resolve(file), family);
    } catch {
      // Without it the stack falls through to a system font.
    }
  }
}

const text = await import('../../src/core/text.ts');
const elementsLib = await import('../../src/core/elements.ts');
const corners = await import('../../src/core/corners.ts');
const serialize = await import('../../src/core/serialize.ts');
const constants = await import('../../src/core/constants.ts');
const math = await import('../../src/math/index.ts');
const model = await import('../../src/graph/model.ts');
const renderer = await import('../../src/render/renderer.ts');
await math.loadMath();

// ---------------------------------------------------------------- layout

const finite = (v: unknown, fallback = 0): number => (typeof v === 'number' && Number.isFinite(v) ? v : fallback);

function styleFor(req: LayoutRequest): Style {
  const base = elementsLib.defaultPrefs();
  const family = req.fontFamily === 'serif' || req.fontFamily === 'mono' ? req.fontFamily : 'sans';
  return {
    ...base,
    fontSize: finite(req.fontSize, base.fontSize),
    fontFamily: family,
    strokeWidth: finite(req.strokeWidth, base.strokeWidth),
    ...(typeof req.cornerRadius === 'number' ? { cornerRadius: req.cornerRadius } : {}),
  };
}

/** Does the label of a shape fit inside it, as the renderer lays it out (renderer.ts elementLayout)? */
function labelFits(el: ShapeElement): boolean {
  if (el.text === '') return true;
  const inner = Math.max(0, el.w - 2 * (text.labelPadding(el.style) + corners.labelInset(el)));
  const layout = text.layoutText(el.text, el.style, inner, { shrink: true });
  const slack = 0.5;
  if (layout.width > inner + slack) return false;
  // A note's label starts one padding below its top; the others centre theirs.
  const room = el.type === 'note' ? el.h - 2 * text.labelPadding(el.style) : el.h;
  return layout.height <= room + slack;
}

function layoutOne(req: LayoutRequest): LayoutResult {
  const style = styleFor(req);
  const box = { id: 'layout', x: 0, y: 0, w: Math.max(0, finite(req.w)), h: Math.max(0, finite(req.h)), rotation: 0, style, text: String(req.text) };
  if (req.type === 'text') {
    const el = elementsLib.relayout({ ...box, type: 'text' } as TextElement);
    return { w: el.w, h: el.h, fits: true };
  }
  const type = req.type === 'note' || req.type === 'ellipse' || req.type === 'diamond' ? req.type : 'rect';
  const el = elementsLib.relayout({ ...box, type } as ShapeElement);
  return { w: el.w, h: el.h, fits: labelFits(el) };
}

// ---------------------------------------------------------------- graphs

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

class GraphError extends Error {}

function graphNumber(v: unknown, what: string): number {
  if (typeof v !== 'number' || !Number.isFinite(v) || Math.abs(v) > 1e12) throw new GraphError(`${what} must be a number.`);
  return v;
}

function graphColor(v: unknown, what: string): string {
  try {
    return parseColor(v, what);
  } catch (err) {
    throw new GraphError(err instanceof SpecError ? err.message : `${what} is not a colour.`);
  }
}

function graphText(v: unknown, what: string, max: number): string {
  if (typeof v !== 'string') throw new GraphError(`${what} must be a string.`);
  if (v.length > max) throw new GraphError(`${what} is longer than ${max} characters.`);
  return v;
}

const DEG = Math.PI / 180;
const GRAPH_SPEC_KEYS = ['title', 'xLabel', 'yLabel', 'equations', 'points', 'sliders', 'window', 'yawDeg', 'pitchDeg'];

/** The content of a graph element from a tool's spec, over the stored graph when one is being changed. */
function graphContent(req: GraphRequest): Record<string, unknown> {
  const limits = serialize.GRAPH_LIMITS;
  const stored = req.base ? serialize.sanitizeElements([req.base])[0] : undefined;
  if (req.base && (!stored || stored.type !== 'graph')) throw new GraphError('The stored graph cannot be read.');
  const base = stored && stored.type === 'graph' ? stored : null;
  const start = elementsLib.defaultGraphContent();
  const spec = req.spec;
  const unknown = Object.keys(spec).filter((k) => !GRAPH_SPEC_KEYS.includes(k));
  if (unknown.length > 0) throw new GraphError(`a graph does not take ${unknown.join(', ')}.`);

  const label = (key: 'title' | 'xLabel' | 'yLabel'): string =>
    spec[key] === undefined ? (base ? base[key] : start[key]) : graphText(spec[key], key, limits.labelChars);

  let params: readonly GraphParam[] = base ? base.params : [];
  if (spec['sliders'] !== undefined) {
    const raw = spec['sliders'];
    if (!Array.isArray(raw) || raw.length > limits.params) throw new GraphError(`sliders must be a list of at most ${limits.params}.`);
    const given: GraphParam[] = [];
    raw.forEach((entry, i) => {
      const what = `sliders[${i}]`;
      if (!isRecord(entry)) throw new GraphError(`${what} must be an object.`);
      const name = entry['name'];
      if (typeof name !== 'string' || !model.isParamName(name)) {
        throw new GraphError(`${what}.name must be a letter or a short word that is not a variable (x, y, t, ...) or a function name.`);
      }
      if (given.some((p) => p.name === name)) throw new GraphError(`${what}.name "${name}" is used twice.`);
      const fresh = model.newParam(name);
      const value = entry['value'] === undefined ? fresh.value : graphNumber(entry['value'], `${what}.value`);
      const min = entry['min'] === undefined ? Math.min(fresh.min, value) : graphNumber(entry['min'], `${what}.min`);
      const max = entry['max'] === undefined ? Math.max(fresh.max, value) : graphNumber(entry['max'], `${what}.max`);
      const step = entry['step'] === undefined ? fresh.step : graphNumber(entry['step'], `${what}.step`);
      given.push(model.cleanParam({ name, value, min, max, step }));
    });
    params = given;
  }

  let curves: readonly GraphCurve[] = base ? base.curves : [];
  if (spec['equations'] !== undefined) {
    const raw = spec['equations'];
    if (!Array.isArray(raw) || raw.length > limits.curves) throw new GraphError(`equations must be a list of at most ${limits.curves}.`);
    const known = params.map((p) => p.name);
    const made: GraphCurve[] = [];
    raw.forEach((entry, i) => {
      const what = `equations[${i}]`;
      const options = isRecord(entry) ? entry : {};
      const line = typeof entry === 'string' ? entry : options['equation'];
      if (typeof line !== 'string' || line.trim() === '') throw new GraphError(`${what} must be an equation like "y = sin(x)", or { "equation": "..." } with options.`);
      const extra = Object.keys(options).filter((k) => !['equation', 'color', 'dashed', 'label', 'tMin', 'tMax'].includes(k));
      if (extra.length > 0) throw new GraphError(`${what} does not take ${extra.join(', ')}.`);
      const parsed = model.parseLine(line, known);
      if (!parsed.ok) throw new GraphError(`${what} ("${line.slice(0, 80)}"): ${parsed.error}.`);
      if (parsed.body.expr === '') throw new GraphError(`${what} is empty.`);
      let curve = model.curveFromLine(model.newCurve(made), line, known);
      if (options['color'] !== undefined) curve = { ...curve, color: graphColor(options['color'], `${what}.color`) };
      if (options['dashed'] !== undefined) {
        if (typeof options['dashed'] !== 'boolean') throw new GraphError(`${what}.dashed must be true or false.`);
        curve = { ...curve, dashed: options['dashed'] };
      }
      if (options['label'] !== undefined) curve = { ...curve, label: graphText(options['label'], `${what}.label`, limits.labelChars) };
      if (options['tMin'] !== undefined || options['tMax'] !== undefined) {
        if (curve.kind !== 'parametric' && curve.kind !== 'polar') throw new GraphError(`${what}: only parametric and polar curves take tMin / tMax.`);
        const tMin = graphNumber(options['tMin'] ?? curve.tMin, `${what}.tMin`);
        const tMax = graphNumber(options['tMax'] ?? curve.tMax, `${what}.tMax`);
        if (!(tMin < tMax)) throw new GraphError(`${what}: tMin must be below tMax.`);
        curve = { ...curve, tMin, tMax };
      }
      made.push(curve);
    });
    curves = made;
  }
  // One slider per letter the curves use; given ones keep their settings.
  params = model.syncParams(curves, params);
  curves.forEach((curve, i) => {
    const problem = model.curveError(curve, params);
    if (problem !== null) throw new GraphError(`equations[${i}] ("${model.curveToLine(curve).slice(0, 80)}"): ${problem}.`);
  });

  let points: readonly GraphPoint[] = base ? base.points : [];
  if (spec['points'] !== undefined) {
    const raw = spec['points'];
    if (!Array.isArray(raw) || raw.length > limits.points) throw new GraphError(`points must be a list of at most ${limits.points}.`);
    points = raw.map((entry, i): GraphPoint => {
      const what = `points[${i}]`;
      if (!isRecord(entry)) throw new GraphError(`${what} must be { "x": .., "y": .. }.`);
      return {
        x: graphNumber(entry['x'], `${what}.x`),
        y: graphNumber(entry['y'], `${what}.y`),
        label: entry['label'] === undefined ? '' : graphText(entry['label'], `${what}.label`, limits.labelChars),
        color: entry['color'] === undefined ? 'ink' : graphColor(entry['color'], `${what}.color`),
      };
    });
  }

  let window = base ? base.window : start.window;
  if (spec['window'] !== undefined) {
    const raw = spec['window'];
    if (!isRecord(raw)) throw new GraphError('window must be { "xMin": .., "xMax": .., "yMin": .., "yMax": .. }.');
    const extra = Object.keys(raw).filter((k) => !['xMin', 'xMax', 'yMin', 'yMax', 'zMin', 'zMax'].includes(k));
    if (extra.length > 0) throw new GraphError(`window does not take ${extra.join(', ')}.`);
    const pair = (lo: 'xMin' | 'yMin' | 'zMin', hi: 'xMax' | 'yMax' | 'zMax', needed: boolean): [number, number] => {
      if (raw[lo] === undefined && raw[hi] === undefined) {
        if (needed) throw new GraphError(`window needs ${lo} and ${hi}.`);
        // Equal bounds: fitted to the curves (types.ts GraphWindow).
        return [0, 0];
      }
      const a = graphNumber(raw[lo], `window.${lo}`);
      const b = graphNumber(raw[hi], `window.${hi}`);
      if (!(a < b)) throw new GraphError(`window.${lo} must be below window.${hi}.`);
      return [a, b];
    };
    const [xMin, xMax] = pair('xMin', 'xMax', true);
    const [yMin, yMax] = pair('yMin', 'yMax', false);
    const [zMin, zMax] = pair('zMin', 'zMax', false);
    window = { xMin, xMax, yMin, yMax, zMin, zMax };
  }

  const angle = (key: 'yawDeg' | 'pitchDeg', now: number): number => (spec[key] === undefined ? now : graphNumber(spec[key], key) * DEG);
  const yaw = angle('yawDeg', base ? base.yaw : start.yaw);
  const pitch = Math.max(-Math.PI / 2, Math.min(Math.PI / 2, angle('pitchDeg', base ? base.pitch : start.pitch)));

  return { title: label('title'), xLabel: label('xLabel'), yLabel: label('yLabel'), curves, points, params, window, yaw, pitch };
}

function graphOne(req: GraphRequest): GraphResult {
  try {
    return { content: graphContent(req) };
  } catch (err) {
    if (err instanceof GraphError) return { error: err.message };
    throw err;
  }
}

// ---------------------------------------------------------------- inspect

function inspectOne(el: WBElement): Inspected | null {
  if (el.type === 'text') {
    const laid = elementsLib.relayout(el);
    return { w: laid.w, h: laid.h };
  }
  if (el.type === 'note') {
    if (el.text === '') return null;
    const laid = elementsLib.relayout(el);
    return { w: laid.w, h: laid.h, fits: labelFits(laid) };
  }
  if (el.type === 'rect' || el.type === 'ellipse' || el.type === 'diamond') {
    return el.text === '' ? null : { fits: labelFits(el) };
  }
  if (el.type === 'graph') {
    const problems = el.curves.map((curve) => model.curveError(curve, el.params) ?? '');
    return {
      equations: el.curves.map((curve) => model.curveToLine(curve)),
      ...(problems.some((p) => p !== '') ? { problems } : {}),
    };
  }
  return null;
}

function inspect(elements: readonly WireElement[]): InspectReply {
  const byId: Record<string, Inspected> = {};
  for (const el of serialize.sanitizeElements(elements)) {
    const found = inspectOne(el);
    if (found) byId[el.id] = found;
  }
  return { byId };
}

// ---------------------------------------------------------------- images and PDFs

const RASTER = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif', 'image/avif', 'image/bmp', 'image/x-icon', 'image/vnd.microsoft.icon']);
const SVG_MAX_BYTES = 4 * 1024 * 1024;
/** Longest side and most pixels of one rendered PDF page (src/pdf/geometry.ts MAX_PAGE_SIDE / MAX_PAGE_PIXELS). */
const PAGE_MAX_SIDE = 4096;
const PAGE_MAX_PIXELS = 8_000_000;

function needCanvas(): CanvasLib {
  if (!canvasLib) throw new Error('The drawing library (@napi-rs/canvas) could not be loaded on this server.');
  return canvasLib;
}

function sniff(bytes: Uint8Array): string {
  const b = bytes;
  if (b.length >= 5 && b[0] === 0x25 && b[1] === 0x50 && b[2] === 0x44 && b[3] === 0x46) return 'application/pdf';
  if (b.length >= 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return 'image/png';
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (b.length >= 6 && b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x38) return 'image/gif';
  if (b.length >= 12 && b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 && b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50) return 'image/webp';
  return '';
}

/** What kind of picture the bytes are: the stored type when it is one this process reads, else what the bytes say. */
function kindOf(mime: string, bytes: Uint8Array): 'raster' | 'svg' | 'pdf' | null {
  const said = mime.toLowerCase().split(';')[0]!.trim();
  const found = sniff(bytes);
  if (found === 'application/pdf') return 'pdf';
  if (found !== '') return 'raster';
  if (said === 'image/svg+xml') return 'svg';
  if (RASTER.has(said)) return 'raster';
  return null;
}

/**
 * An SVG made safe to hand to the rasteriser: nothing that reaches outside the
 * file (scripts, foreign content, entities, external references), like the
 * client's own sanitiser (render/images.ts sanitizeSvgDocument). Embedded
 * raster images (data: URLs) stay.
 */
function safeSvg(bytes: Uint8Array): Buffer | null {
  if (bytes.length > SVG_MAX_BYTES) return null;
  let source = Buffer.from(bytes).toString('utf8');
  if (!/<svg[\s>]/i.test(source)) return null;
  source = source
    .replace(/<!DOCTYPE[^>[]*(?:\[[^\]]*\])?[^>]*>/gi, '')
    .replace(/<!ENTITY[^>]*>/gi, '')
    .replace(/<\?xml-stylesheet[^>]*\?>/gi, '')
    .replace(/<script\b[\s\S]*?(?:<\/script\s*>|\/>)/gi, '')
    .replace(/<foreignObject\b[\s\S]*?(?:<\/foreignObject\s*>|\/>)/gi, '')
    .replace(/\s(?:xlink:)?href\s*=\s*(?:"(?!#|data:image\/(?:png|jpeg|gif|webp);base64,)[^"]*"|'(?!#|data:image\/(?:png|jpeg|gif|webp);base64,)[^']*')/gi, '')
    .replace(/url\(\s*(?!['"]?#)[^)]*\)/gi, 'none')
    .replace(/@import[^;]*;?/gi, '');
  if (/<script|<foreignObject|<!ENTITY/i.test(source)) return null;
  return Buffer.from(source, 'utf8');
}

async function decodeImage(mime: string, bytes: Uint8Array): Promise<SkImage | null> {
  const lib = needCanvas();
  const kind = kindOf(mime, bytes);
  if (kind !== 'raster' && kind !== 'svg') return null;
  const data = kind === 'svg' ? safeSvg(bytes) : Buffer.from(bytes);
  if (!data) return null;
  try {
    const image = await lib.loadImage(data);
    return image.width > 0 && image.height > 0 ? image : null;
  } catch {
    return null;
  }
}

type PdfJs = typeof import('pdfjs-dist');
let pdfjsPromise: Promise<PdfJs> | null = null;

function pdfjs(): Promise<PdfJs> {
  pdfjsPromise ??= import('pdfjs-dist/legacy/build/pdf.mjs') as unknown as Promise<PdfJs>;
  return pdfjsPromise;
}

const PDFJS_DIR = dirname(require.resolve('pdfjs-dist/package.json'));
const dataDir = (name: string): string => `${join(PDFJS_DIR, name)}/`;

interface OpenPdf {
  readonly pages: number;
  size(page: number): Promise<{ width: number; height: number }>;
  /** The page as a canvas about wantW x wantH pixels (within the page limits). */
  draw(page: number, wantW: number, wantH: number): Promise<SkCanvas>;
  close(): Promise<void>;
}

async function openPdf(bytes: Uint8Array): Promise<OpenPdf> {
  const lib = needCanvas();
  const pdf = await pdfjs();
  const task = pdf.getDocument({
    // pdf.js takes the buffer over: a copy keeps the caller's bytes.
    data: new Uint8Array(bytes),
    standardFontDataUrl: dataDir('standard_fonts'),
    cMapUrl: dataDir('cmaps'),
    cMapPacked: true,
    wasmUrl: dataDir('wasm'),
    iccUrl: dataDir('iccs'),
    // Glyphs as paths (no font loading in this process), nothing fetched, no OffscreenCanvas shim.
    disableFontFace: true,
    isEvalSupported: false,
    useSystemFonts: false,
    useWorkerFetch: false,
    isOffscreenCanvasSupported: false,
    verbosity: 0,
  } as Parameters<PdfJs['getDocument']>[0]);
  const doc = await task.promise;
  const pageOf = async (n: number) => doc.getPage(Math.min(doc.numPages, Math.max(1, Math.floor(n))));
  return {
    pages: doc.numPages,
    async size(n) {
      const view = (await pageOf(n)).getViewport({ scale: 1 });
      return { width: view.width, height: view.height };
    },
    async draw(n, wantW, wantH) {
      const page = await pageOf(n);
      const unit = page.getViewport({ scale: 1 });
      let scale = Math.max(wantW / unit.width, wantH / unit.height);
      if (!(scale > 0) || !Number.isFinite(scale)) scale = 1;
      scale = Math.min(scale, PAGE_MAX_SIDE / Math.max(unit.width, unit.height), Math.sqrt(PAGE_MAX_PIXELS / (unit.width * unit.height)));
      const view = page.getViewport({ scale });
      const canvas = lib.createCanvas(Math.max(1, Math.round(view.width)), Math.max(1, Math.round(view.height)));
      const ctx = canvas.getContext('2d');
      await page.render({ canvas: canvas as unknown as HTMLCanvasElement, canvasContext: ctx as unknown as CanvasRenderingContext2D, viewport: view }).promise;
      page.cleanup();
      return canvas;
    },
    async close() {
      await task.destroy();
    },
  };
}

// ---------------------------------------------------------------- render

const WHOLE = { u0: 0, v0: 0, u1: 1, v1: 1 };

async function render(req: Extract<RenderRequest, { op: 'render' }>): Promise<RenderReply> {
  const lib = needCanvas();
  const scale = req.scale;
  const width = Math.max(1, Math.round(req.frame.w * scale));
  const height = Math.max(1, Math.round(req.frame.h * scale));
  // As the app once its math engine is there (math/sync.ts remeasure): sizes taken elsewhere are measured again.
  const elements = serialize.sanitizeElements(req.elements).map((el) => (math.elementHasMath(el) ? elementsLib.relayout(el) : el));
  const assets = new Map<string, AssetBytes>(req.assets.map((a) => [a.id, a]));

  const decoded = new Map<string, { source: SkImage; width: number; height: number; sourceWidth: number; sourceHeight: number }>();
  const pages = new Map<string, { base: { source: SkCanvas; width: number; height: number; u0: number; v0: number; u1: number; v1: number }; detail: null }>();
  const failed = new Set<string>();
  const pdfs = new Map<string, OpenPdf | null>();
  try {
    for (const el of elements) {
      if (el.type !== 'image') continue;
      const asset = assets.get(el.assetId);
      if (!asset) continue;
      if (el.page !== undefined) {
        let pdf = pdfs.get(el.assetId);
        if (pdf === undefined) {
          try {
            pdf = kindOf(asset.mime, asset.bytes) === 'pdf' ? await openPdf(asset.bytes) : null;
          } catch {
            pdf = null;
          }
          pdfs.set(el.assetId, pdf);
        }
        if (!pdf) {
          failed.add(el.assetId);
          continue;
        }
        try {
          const canvas = await pdf.draw(el.page, el.w * scale, el.h * scale);
          pages.set(el.id, { base: { source: canvas, width: canvas.width, height: canvas.height, ...WHOLE }, detail: null });
        } catch {
          failed.add(el.assetId);
        }
      } else if (!decoded.has(el.assetId) && !failed.has(el.assetId)) {
        const image = await decodeImage(asset.mime, asset.bytes);
        if (image) decoded.set(el.assetId, { source: image, width: image.width, height: image.height, sourceWidth: image.width, sourceHeight: image.height });
        else failed.add(el.assetId);
      }
    }

    // The part of renderer.ts RenderOptions.images the renderer reads (render/images.ts ImageCache).
    const images = {
      get: (assetId: string) => decoded.get(assetId) ?? null,
      status: (assetId: string) => (decoded.has(assetId) ? 'ready' : failed.has(assetId) ? 'error' : 'missing'),
      getPage: (el: ImageElement) => pages.get(el.id) ?? null,
      pageStatus: (el: ImageElement) => (pages.has(el.id) ? 'ready' : failed.has(el.assetId) ? 'error' : 'missing'),
    };
    const canvas = lib.createCanvas(width, height);
    const ctx = canvas.getContext('2d');
    if (req.background) {
      ctx.fillStyle = constants.THEMES[req.theme].background;
      ctx.fillRect(0, 0, width, height);
    }
    const camera = { x: req.frame.x, y: req.frame.y, z: scale };
    const viewport = { w: width, h: height };
    renderer.renderScene(ctx as unknown as CanvasRenderingContext2D, elements, camera, viewport, {
      theme: req.theme,
      pixelRatio: 1,
      images: images as unknown as import('../../src/render/images.ts').ImageCache,
      editingId: null,
    });
    const visible = { x: req.frame.x, y: req.frame.y, w: req.frame.w, h: req.frame.h };
    const drawn = elements.filter((el) => {
      const b = elementsLib.renderBounds(el);
      return b.x <= visible.x + visible.w && b.x + b.w >= visible.x && b.y <= visible.y + visible.h && b.y + b.h >= visible.y;
    }).length;
    return { png: canvas.toBuffer('image/png'), width, height, drawn, failed: [...failed] };
  } finally {
    for (const pdf of pdfs.values()) await pdf?.close().catch(() => undefined);
  }
}

async function asset(req: Extract<RenderRequest, { op: 'asset' }>): Promise<AssetReply> {
  const lib = needCanvas();
  const kind = kindOf(req.mime, req.bytes);
  if (kind === null) throw new Error('This file is not a picture or a PDF.');
  const fit = (w: number, h: number): { w: number; h: number } => {
    const k = Math.min(1, req.maxSide / Math.max(w, h));
    return { w: Math.max(1, Math.round(w * k)), h: Math.max(1, Math.round(h * k)) };
  };
  if (kind === 'pdf') {
    const pdf = await openPdf(req.bytes);
    try {
      const page = req.page ?? 1;
      if (!Number.isSafeInteger(page) || page < 1 || page > pdf.pages) throw new Error(`The PDF has ${pdf.pages} page${pdf.pages === 1 ? '' : 's'}; there is no page ${page}.`);
      const size = await pdf.size(page);
      if (!(req.maxSide > 0)) return { kind: 'pdf', width: size.width, height: size.height, pages: pdf.pages };
      // A page is vector: it is drawn at the size asked for, up or down.
      const k = req.maxSide / Math.max(size.width, size.height);
      const canvas = await pdf.draw(page, size.width * k, size.height * k);
      return { kind: 'pdf', width: size.width, height: size.height, pages: pdf.pages, png: canvas.toBuffer('image/png'), pngWidth: canvas.width, pngHeight: canvas.height };
    } finally {
      await pdf.close().catch(() => undefined);
    }
  }
  const image = await decodeImage(req.mime, req.bytes);
  if (!image) throw new Error('The picture cannot be read.');
  if (!(req.maxSide > 0)) return { kind: 'image', width: image.width, height: image.height };
  const size = fit(image.width, image.height);
  const canvas = lib.createCanvas(size.w, size.h);
  const ctx = canvas.getContext('2d');
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(image, 0, 0, size.w, size.h);
  return { kind: 'image', width: image.width, height: image.height, png: canvas.toBuffer('image/png'), pngWidth: size.w, pngHeight: size.h };
}

// ---------------------------------------------------------------- messages

async function handle(request: RenderRequest): Promise<unknown> {
  switch (request.op) {
    case 'prepare': {
      const reply: PrepareReply = { layouts: request.layouts.map(layoutOne), graphs: request.graphs.map(graphOne) };
      return reply;
    }
    case 'inspect':
      return inspect(request.elements);
    case 'render':
      return render(request);
    case 'asset':
      return asset(request);
    default:
      throw new Error('Unknown request.');
  }
}

const send = (message: Answer | ReadyMessage): void => {
  process.send?.(message);
};

process.on('message', (message: Envelope) => {
  void handle(message.request).then(
    (result) => send({ id: message.id, ok: true, result }),
    (err: unknown) => send({ id: message.id, ok: false, error: err instanceof Error ? err.message : String(err) }),
  );
});
// The server is gone: so is this process.
process.on('disconnect', () => process.exit(0));

send({ ready: true, canvas: canvasLib !== null });
