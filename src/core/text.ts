/**
 * Text measurement + layout shared by element sizing, the renderer and the
 * text editor. Owner: core-geometry agent.
 *
 * All measuring happens at REF_FONT_PX and is scaled by fontSize / REF_FONT_PX
 * so that it works for any (tiny or huge) world font size.
 *
 * Text with math markup ($...$, see math/segments.ts) also gets `rows`: the
 * typeset lines the renderer draws.
 */
import { mathGeneration } from '../math/engine';
import { layoutMath, type MathRow, type RichLayout } from '../math/layout';
import { hasMathMarkup, parseMath } from '../math/segments';
import { LINE_HEIGHT, REF_FONT_PX } from './constants';
import { fitting } from './fitting';
import type { FontFamily, Style } from './types';

const STACKS: Record<FontFamily, string> = {
  sans: 'system-ui, -apple-system, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif',
  serif: 'Georgia, "Times New Roman", Times, serif',
  mono: 'ui-monospace, SFMono-Regular, Menlo, Consolas, "Liberation Mono", monospace',
};

/** CSS font-family stack for a FontFamily (system fonts only, no web fonts). */
export function fontStack(family: FontFamily): string {
  return STACKS[family] ?? STACKS.sans;
}
/** CSS `font` shorthand at `px` size, e.g. "400 100px system-ui, ...". */
export function fontCss(family: FontFamily, px: number): string {
  return `400 ${px}px ${fontStack(family)}`;
}

/** Measures the advance width of a single line at REF_FONT_PX. */
export type TextMeasurer = (text: string, family: FontFamily) => number;

type Ctx = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;

// undefined = not tried yet, null = no canvas available (node).
let ctx: Ctx | null | undefined;

function getContext(): Ctx | null {
  if (ctx !== undefined) return ctx;
  ctx = null;
  try {
    // A canvas of the page first: it resolves `system-ui` exactly as the board's canvas does. An
    // OffscreenCanvas can fall through to a later font of the stack in some browsers, and its
    // narrower widths then let the text of a line run into the formula after it.
    if (typeof document !== 'undefined') {
      ctx = document.createElement('canvas').getContext('2d');
    }
    if (!ctx && typeof OffscreenCanvas !== 'undefined') {
      ctx = new OffscreenCanvas(1, 1).getContext('2d');
    }
  } catch {
    ctx = null;
  }
  return ctx;
}

const defaultMeasurer: TextMeasurer = (text, family) => {
  const c = getContext();
  if (!c) return text.length * REF_FONT_PX * (family === 'mono' ? 0.6 : 0.55);
  c.font = fontCss(family, REF_FONT_PX);
  return c.measureText(text).width;
};

let measurer: TextMeasurer = defaultMeasurer;
const CACHE_LIMIT = 5000;
const cache = new Map<string, number>();

/**
 * Replace the measurer (tests, or null to restore the default). The default
 * uses a shared offscreen 2D canvas context; when no canvas is available
 * (node) it falls back to a deterministic estimate of 0.55 * REF_FONT_PX per
 * character (0.6 for 'mono').
 */
export function setTextMeasurer(m: TextMeasurer | null): void {
  measurer = m ?? defaultMeasurer;
  cache.clear();
  richCache.clear();
}

/** Width of one line at REF_FONT_PX, cached. */
function measureRef(text: string, family: FontFamily): number {
  if (text === '') return 0;
  const key = `${family}\u0000${text}`;
  const hit = cache.get(key);
  if (hit !== undefined) return hit;
  const raw = measurer(text, family);
  const w = Number.isFinite(raw) && raw > 0 ? raw : 0;
  // Simple bound: drop the oldest entry (Map keeps insertion order).
  if (cache.size >= CACHE_LIMIT) {
    const oldest = cache.keys().next();
    if (!oldest.done) cache.delete(oldest.value);
  }
  cache.set(key, w);
  return w;
}

export interface TextLayout {
  /**
   * Visual lines after applying '\n' breaks and (optional) wrapping, as
   * source text: a formula is never split, so joining them with '\n' gives
   * text that lays out the same way.
   */
  readonly lines: readonly string[];
  /** Widest line, world units. */
  readonly width: number;
  /** lines.length * lineHeight (more with tall math), world units. An empty string still has one line. */
  readonly height: number;
  /** World units (fontSize * LINE_HEIGHT). */
  readonly lineHeight: number;
  /** Set when there is math markup: what to draw, in REF units (x fontSize / REF_FONT_PX). */
  readonly rows?: readonly MathRow[];
  /** Messages for the formulas that are not valid TeX. */
  readonly errors?: readonly string[];
}

export interface LayoutOptions {
  /** Labels: scale down a formula that is wider than `maxWidth` on its own. */
  readonly shrink?: boolean;
}

/** Width of one line at REF_FONT_PX taken literally (no math): file names, plain runs. */
export function measureLine(text: string, family: FontFamily): number {
  return measureRef(text, family);
}

// Typesetting is cheap to reuse and dear to redo: renderBounds lays labels out every frame.
const RICH_LIMIT = 500;
const richCache = new Map<string, RichLayout | null>();

function richLayout(text: string, family: FontFamily, maxRef: number | null, shrink: boolean): RichLayout | null {
  const key = `${mathGeneration()}\u0000${family}\u0000${maxRef}\u0000${shrink}\u0000${text}`;
  const hit = richCache.get(key);
  if (hit !== undefined) return hit;
  const segments = parseMath(text);
  // Nothing but plain text after all ("$5 and $10"): the plain path handles it.
  // Remembered too: unclosed delimiters make parsing the expensive part.
  const literal = segments.every((s) => s.type === 'text' && s.src === s.text);
  const rich = literal ? null : layoutMath(segments, (t) => measureRef(t, family), maxRef, shrink);
  if (richCache.size >= RICH_LIMIT) {
    const oldest = richCache.keys().next();
    if (!oldest.done) richCache.delete(oldest.value);
  }
  richCache.set(key, rich);
  return rich;
}

/** Break a word that is wider than maxRef into chunks (at least one char each). */
function breakWord(word: string, family: FontFamily, maxRef: number): string[] {
  // Where each character starts, and the end.
  const at = [0];
  for (const ch of word) at.push(at[at.length - 1] + ch.length);
  const n = at.length - 1;
  const out: string[] = [];
  let from = 0;
  do {
    const part = (k: number): string => word.slice(at[from], at[from + k]);
    const k = Math.min(n - from, 1 + fitting(n - from - 1, (more) => measureRef(part(1 + more), family) <= maxRef));
    out.push(part(k));
    from += k;
  } while (from < n);
  return out;
}

function wrapParagraph(par: string, family: FontFamily, maxRef: number): string[] {
  if (measureRef(par, family) <= maxRef) return [par];
  const fits = (from: number, to: number): boolean => measureRef(par.slice(from, to), family) <= maxRef;
  // Where each word ends (the next one starts after a space).
  const ends: number[] = [];
  for (let at = par.indexOf(' '); at >= 0; at = par.indexOf(' ', at + 1)) ends.push(at);
  ends.push(par.length);
  const lines: string[] = [];
  /** Start of the line being filled, which ends before word i. */
  let from = 0;
  let i = 0;
  while (i < ends.length) {
    const start = i === 0 ? 0 : ends[i - 1] + 1;
    const n = fitting(ends.length - i, (k) => fits(from, ends[i + k - 1]));
    if (n > 0) {
      i += n;
      continue;
    }
    // Word i starts a new line.
    if (from < start) lines.push(par.slice(from, start - 1));
    from = start;
    if (!fits(start, ends[i])) {
      const parts = breakWord(par.slice(start, ends[i]), family, maxRef);
      for (const part of parts.slice(0, -1)) lines.push(part);
      from = ends[i] - parts[parts.length - 1].length;
    }
    i++;
  }
  lines.push(par.slice(from));
  return lines;
}

/**
 * Lay out `text` for a style (uses fontSize + fontFamily; world units in and
 * out). When `maxWidth` is a number, lines are word-wrapped to it (words
 * longer than the width are broken by character); null means no wrapping.
 */
export function layoutText(
  text: string,
  style: Pick<Style, 'fontSize' | 'fontFamily'>,
  maxWidth: number | null,
  options: LayoutOptions = {},
): TextLayout {
  const fontSize = Number.isFinite(style.fontSize) && style.fontSize > 0 ? style.fontSize : 0;
  const family = style.fontFamily;
  const scale = fontSize / REF_FONT_PX;
  const source = text.replace(/\r\n?/g, '\n');
  if (hasMathMarkup(source)) {
    const maxRef = maxWidth === null || !Number.isFinite(maxWidth) || scale === 0 ? null : Math.max(0, maxWidth) / scale;
    const rich = richLayout(source, family, maxRef, options.shrink === true);
    if (rich) {
      return {
        lines: rich.lines,
        width: rich.width * scale,
        height: rich.height * scale,
        lineHeight: fontSize * LINE_HEIGHT,
        rows: rich.rows,
        errors: rich.errors,
      };
    }
  }
  const paragraphs = source.split('\n');
  let lines: string[];
  if (maxWidth === null || !Number.isFinite(maxWidth) || scale === 0) {
    lines = paragraphs;
  } else {
    // Compare in REF units so wrapping is identical at any world scale.
    const maxRef = Math.max(0, maxWidth) / scale;
    lines = paragraphs.flatMap((p) => wrapParagraph(p, family, maxRef));
  }
  if (lines.length === 0) lines = [''];
  let widest = 0;
  for (const line of lines) widest = Math.max(widest, measureRef(line, family));
  const lineHeight = fontSize * LINE_HEIGHT;
  return { lines, width: widest * scale, height: lines.length * lineHeight, lineHeight };
}

/** Inner padding between a shape/note edge and its label, world units (0.5 * fontSize). */
export function labelPadding(style: Pick<Style, 'fontSize'>): number {
  return Number.isFinite(style.fontSize) && style.fontSize > 0 ? style.fontSize * 0.5 : 0;
}
