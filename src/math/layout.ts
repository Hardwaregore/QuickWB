/**
 * Lines of text with formulas in them. Everything is in REF units (font size
 * REF_FONT_PX); core/text.ts scales the result. A formula is never split by
 * wrapping, loaded or not. Pure apart from the engine's cache.
 */
import { LINE_HEIGHT, REF_FONT_PX } from '../core/constants';
import { fitting } from '../core/fitting';
import { typeset } from './engine';
import type { Segment } from './segments';
import type { MathGraphic } from './svg';

/** MathJax's em relative to the text's: its x-height is smaller than the system fonts'. */
export const MATH_SCALE = 1.15;

export type RowPart =
  /** Text to fill; `error` marks the source of a formula that is not valid TeX. */
  | { readonly x: number; readonly width: number; readonly text: string; readonly error: boolean }
  /** `scale` = REF units per graphic unit. */
  | { readonly x: number; readonly width: number; readonly graphic: MathGraphic; readonly scale: number; readonly tex: string };

export interface MathRow {
  /** Top of the row, from the top of the layout. */
  readonly y: number;
  readonly height: number;
  readonly width: number;
  /** Extra room above the normal text baseline, for tall inline math. */
  readonly above: number;
  /** A display formula: its baseline from the row top (the row is centred). null for a text row. */
  readonly baseline: number | null;
  readonly parts: readonly RowPart[];
}

export interface RichLayout {
  /** Source of each visual line: joined with '\n' it lays out the same way. */
  readonly lines: readonly string[];
  readonly rows: readonly MathRow[];
  readonly width: number;
  readonly height: number;
  /** Error messages of the formulas that are not valid TeX. */
  readonly errors: readonly string[];
}

/** An unsplittable stretch: some text, or one formula. */
interface Piece {
  readonly src: string;
  /** Shown as text (plain text, or a formula not typeset). */
  readonly text: string;
  readonly formula: boolean;
  readonly error: boolean;
  readonly graphic: MathGraphic | null;
  readonly tex: string;
}
type Word = readonly Piece[];

const STRUT = REF_FONT_PX * LINE_HEIGHT;
/** Room a line box has above / below its baseline before it must grow. */
const ABOVE = REF_FONT_PX * 0.98;
const BELOW = STRUT - ABOVE;
const GAP = REF_FONT_PX * 0.04;
const DISPLAY_PAD = REF_FONT_PX * 0.18;
const UNIT = (REF_FONT_PX / 1000) * MATH_SCALE;

/**
 * The steps (budget.ts) that the formulas of one text may take together, some two seconds. Two hundred (MAX_FORMULAS) may take
 * 200,000 each: twice a derivation of ten lines. Those after them stay source. As in the Mac app (MathLayout.swift).
 */
const MAX_STEPS = 40_000_000;
const TOO_MANY = { error: 'Too many formulas in one text', graphic: undefined, steps: 0 } as const;

const plain = (src: string, text = src): Piece => ({ src, text, formula: false, error: false, graphic: null, tex: '' });

interface Line {
  readonly src: string;
  readonly words: readonly Word[];
  readonly display: boolean;
}

export function layoutMath(
  segments: readonly Segment[],
  measure: (text: string) => number,
  maxRef: number | null,
  shrink: boolean,
): RichLayout {
  const errors: string[] = [];
  let steps = 0;

  const formulaPiece = (seg: Extract<Segment, { type: 'math' }>): Piece => {
    const result = steps < MAX_STEPS ? typeset(seg.tex, seg.display) : TOO_MANY;
    steps += result?.steps ?? 0;
    if (result?.graphic) return { src: seg.src, text: '', formula: true, error: false, graphic: result.graphic, tex: seg.tex };
    if (result?.error !== undefined) errors.push(result.error);
    return { src: seg.src, text: seg.src.replace(/\s*\n\s*/g, ' '), formula: true, error: result !== null, graphic: null, tex: seg.tex };
  };

  /** Width of one formula before any shrinking. */
  const naturalWidth = (p: Piece): number => (p.graphic ? p.graphic.width * UNIT : measure(p.text));
  /** 1, or less when a label's formula alone is wider than the line. */
  const fit = (p: Piece): number => {
    if (!shrink || maxRef === null || !p.formula) return 1;
    const w = naturalWidth(p);
    return w > maxRef && w > 0 ? Math.max(0.05, maxRef / w) : 1;
  };

  /** The words of one line as positioned parts: neighbouring text is filled in one go. */
  const partsOf = (words: readonly Word[]): { parts: RowPart[]; width: number } => {
    const parts: RowPart[] = [];
    let x = 0;
    let run = '';
    const flush = (): void => {
      if (run === '') return;
      const width = measure(run);
      parts.push({ x, width, text: run, error: false });
      x += width;
      run = '';
    };
    words.forEach((word, i) => {
      if (i > 0) run += ' ';
      for (const p of word) {
        if (!p.formula) {
          run += p.text;
          continue;
        }
        flush();
        const k = fit(p);
        const width = naturalWidth(p) * k;
        if (p.graphic) parts.push({ x, width, graphic: p.graphic, scale: UNIT * k, tex: p.tex });
        else parts.push({ x, width, text: p.text, error: p.error });
        x += width;
      }
    });
    flush();
    return { parts, width: x };
  };

  const widthOf = (words: readonly Word[]): number => partsOf(words).width;
  const sourceOf = (words: readonly Word[]): string => words.map((w) => w.map((p) => p.src).join('')).join(' ');
  const textLine = (words: readonly Word[]): Line => ({ src: sourceOf(words), words, display: false });

  /** Break a word wider than the line between characters; formulas stay whole. */
  const breakWord = (word: Word, max: number): Word[] => {
    const atoms = word.flatMap((p) => (p.formula || p.src !== p.text ? [p] : Array.from(p.text, (c) => plain(c))));
    const out: Word[] = [];
    let from = 0;
    do {
      const more = fitting(atoms.length - from - 1, (k) => !(widthOf([atoms.slice(from, from + 1 + k)]) > max));
      out.push(atoms.slice(from, from + 1 + more));
      from += 1 + more;
    } while (from < atoms.length);
    return out;
  };

  const wrap = (words: readonly Word[]): Line[] => {
    if (maxRef === null || widthOf(words) <= maxRef) return [textLine(words)];
    const lines: Line[] = [];
    let cur: Word[] = [];
    for (let i = 0; i < words.length; i++) {
      if (cur.length > 0) {
        const line = cur;
        const more = fitting(words.length - i, (k) => widthOf([...line, ...words.slice(i, i + k)]) <= maxRef);
        cur = [...line, ...words.slice(i, i + more)];
        i += more;
        if (i === words.length) break;
        lines.push(textLine(cur));
      }
      const word = words[i];
      if (widthOf([word]) <= maxRef) {
        cur = [word];
      } else {
        const chunks = breakWord(word, maxRef);
        for (const chunk of chunks.slice(0, -1)) lines.push(textLine([chunk]));
        cur = [chunks[chunks.length - 1]];
      }
    }
    if (cur.length > 0) lines.push(textLine(cur));
    return lines;
  };

  // ----- paragraphs ('\n' in plain text) of words (' '), display formulas on lines of their own
  const lines: Line[] = [];
  let words: Piece[][] = [[]];
  let afterDisplay = false;
  const isBlank = (w: Word): boolean => w.every((p) => !p.formula && p.text.trim() === '');
  const endText = (beforeDisplay: boolean): void => {
    let from = 0;
    let to = words.length;
    // White space next to a display formula is not a line of its own.
    if (afterDisplay) while (from < to && isBlank(words[from])) from++;
    if (beforeDisplay) while (from < to && isBlank(words[to - 1])) to--;
    if (from < to) for (const line of wrap(words.slice(from, to))) lines.push(line);
    else if (!beforeDisplay && !afterDisplay) lines.push(textLine([[]]));
    words = [[]];
  };
  for (const seg of segments) {
    if (seg.type === 'math') {
      const piece = formulaPiece(seg);
      if (seg.display) {
        endText(true);
        lines.push({ src: seg.src, words: [[piece]], display: true });
        afterDisplay = true;
      } else {
        words[words.length - 1].push(piece);
      }
      continue;
    }
    if (seg.src !== seg.text) {
      words[words.length - 1].push(plain(seg.src, seg.text));
      continue;
    }
    seg.text.split('\n').forEach((paragraph, i) => {
      if (i > 0) {
        endText(false);
        afterDisplay = false;
      }
      paragraph.split(' ').forEach((word, j) => {
        if (j > 0) words.push([]);
        if (word !== '') words[words.length - 1].push(plain(word));
      });
    });
  }
  endText(false);
  if (lines.length === 0) lines.push(textLine([[]]));

  // ----- rows
  const rows: MathRow[] = [];
  let y = 0;
  let widest = 0;
  for (const line of lines) {
    const { parts, width } = partsOf(line.words);
    let ascent = 0;
    let descent = 0;
    let hasGraphic = false;
    for (const part of parts) {
      if (!('graphic' in part)) continue;
      hasGraphic = true;
      ascent = Math.max(ascent, part.graphic.ascent * part.scale);
      descent = Math.max(descent, part.graphic.descent * part.scale);
    }
    let height = STRUT;
    let above = 0;
    let baseline: number | null = null;
    if (line.display && hasGraphic) {
      height = Math.max(STRUT, ascent + descent + 2 * DISPLAY_PAD);
      baseline = (height - ascent - descent) / 2 + ascent;
    } else {
      if (hasGraphic) {
        above = Math.max(0, ascent + GAP - ABOVE);
        height += above + Math.max(0, descent + GAP - BELOW);
      }
      // A display formula still showing its source is centred like the typeset one.
      if (line.display) baseline = ABOVE;
    }
    rows.push({ y, height, width, above, baseline, parts });
    y += height;
    widest = Math.max(widest, width);
  }
  return { lines: lines.map((l) => l.src), rows, width: widest, height: y, errors };
}
