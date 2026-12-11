/**
 * Text measurement + layout shared by element sizing, the renderer and the
 * text editor. Owner: core-geometry agent.
 *
 * All measuring happens at REF_FONT_PX and is scaled by fontSize / REF_FONT_PX
 * so that it works for any (tiny or huge) world font size.
 */
import { LINE_HEIGHT, REF_FONT_PX } from './constants';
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
    if (typeof OffscreenCanvas !== 'undefined') {
      ctx = new OffscreenCanvas(1, 1).getContext('2d');
    } else if (typeof document !== 'undefined') {
      ctx = document.createElement('canvas').getContext('2d');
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
  /** Visual lines after applying '\n' breaks and (optional) wrapping. */
  readonly lines: readonly string[];
  /** Widest line, world units. */
  readonly width: number;
  /** lines.length * lineHeight, world units. An empty string still has one line. */
  readonly height: number;
  /** World units (fontSize * LINE_HEIGHT). */
  readonly lineHeight: number;
}

/** Break a word that is wider than maxRef into chunks (at least one char each). */
function breakWord(word: string, family: FontFamily, maxRef: number): string[] {
  const out: string[] = [];
  let cur = '';
  for (const ch of Array.from(word)) {
    const cand = cur + ch;
    if (cur !== '' && measureRef(cand, family) > maxRef) {
      out.push(cur);
      cur = ch;
    } else {
      cur = cand;
    }
  }
  out.push(cur);
  return out;
}

function wrapParagraph(par: string, family: FontFamily, maxRef: number): string[] {
  if (measureRef(par, family) <= maxRef) return [par];
  const words = par.split(' ');
  const lines: string[] = [];
  let cur: string | null = null;
  for (const word of words) {
    const cand: string = cur === null ? word : `${cur} ${word}`;
    if (measureRef(cand, family) <= maxRef) {
      cur = cand;
      continue;
    }
    if (cur !== null) lines.push(cur);
    if (measureRef(word, family) <= maxRef) {
      cur = word;
    } else {
      const parts = breakWord(word, family, maxRef);
      lines.push(...parts.slice(0, -1));
      cur = parts[parts.length - 1];
    }
  }
  if (cur !== null) lines.push(cur);
  return lines.length > 0 ? lines : [''];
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
): TextLayout {
  const fontSize = Number.isFinite(style.fontSize) && style.fontSize > 0 ? style.fontSize : 0;
  const family = style.fontFamily;
  const scale = fontSize / REF_FONT_PX;
  const paragraphs = text.replace(/\r\n?/g, '\n').split('\n');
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
