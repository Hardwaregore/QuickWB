/**
 * Splits element text into plain text and LaTeX formulas. Pure.
 *
 *  - $...$      inline. The opening $ is not followed by a space, the closing $
 *               is not preceded by a space nor followed by a digit, and both
 *               are on the same line, so "$5 and $10" stays text.
 *  - $$...$$    display (on its own line, centred).
 *  - \( \)      inline.        \[ \]   display.
 *  - \$         a literal dollar sign.
 *
 * Every segment keeps its source (`src`), so joining the sources gives the
 * input back.
 */

export type Segment =
  | { readonly type: 'text'; readonly src: string; /** As shown (`\$` -> `$`). */ readonly text: string }
  | { readonly type: 'math'; readonly src: string; readonly tex: string; readonly display: boolean };

/** Longer "formulas" (and unclosed openers further apart than this) stay plain text. */
export const MAX_TEX_LENGTH = 2000;
/** Formulas typeset per element; anything after that stays plain text. */
export const MAX_FORMULAS = 200;

/** Cheap test: can this text differ from plain text at all? */
export function hasMathMarkup(text: string): boolean {
  return text.includes('$') || text.includes('\\(') || text.includes('\\[');
}

const SPACE = /\s/;
const DIGIT = /[0-9]/;
const BLANK_LINE = /\n[ \t]*\n/;

/** Index of the closing delimiter of a multi-line formula starting at `from`, or -1. */
function findClose(text: string, from: number, close: string): number {
  const end = Math.min(text.length, from + MAX_TEX_LENGTH + 1);
  for (let j = from; j < end; j++) {
    if (text.startsWith(close, j)) return j;
    if (text[j] === '\\') j++; // an escaped character (\$, \\) never closes
  }
  return -1;
}

/** Index of the `$` closing inline math opened just before `from`, or -1. */
function findInlineClose(text: string, from: number): number {
  const end = Math.min(text.length, from + MAX_TEX_LENGTH + 1);
  for (let j = from; j < end; j++) {
    const c = text[j];
    if (c === '\n') return -1;
    if (c === '\\') {
      if (text[j + 1] === '\n') return -1;
      j++;
    } else if (c === '$') {
      // The first dollar sign decides: never pair across another one.
      return j > from && !SPACE.test(text[j - 1]) && !DIGIT.test(text[j + 1] ?? '') ? j : -1;
    }
  }
  return -1;
}

export function parseMath(text: string): Segment[] {
  const out: Segment[] = [];
  let plain = 0; // start of the pending plain run
  let formulas = 0;
  let i = 0;
  const flush = (to: number): void => {
    if (to > plain) {
      const s = text.slice(plain, to);
      out.push({ type: 'text', src: s, text: s });
    }
  };
  /** A formula from i to `end` with the given delimiter lengths; false when it is not one. */
  const formula = (open: number, close: number, closeAt: number, display: boolean): boolean => {
    if (closeAt < 0 || formulas >= MAX_FORMULAS) return false;
    const tex = text.slice(i + open, closeAt);
    if (tex.trim() === '' || tex.length > MAX_TEX_LENGTH || BLANK_LINE.test(tex)) return false;
    flush(i);
    out.push({ type: 'math', src: text.slice(i, closeAt + close), tex, display });
    formulas++;
    i = closeAt + close;
    plain = i;
    return true;
  };

  while (i < text.length) {
    const c = text[i];
    const next = text[i + 1];
    if (c === '\\') {
      if (next === '$') {
        flush(i);
        out.push({ type: 'text', src: '\\$', text: '$' });
        i += 2;
        plain = i;
      } else if (next === '(') {
        if (!formula(2, 2, findClose(text, i + 2, '\\)'), false)) i += 2;
      } else if (next === '[') {
        if (!formula(2, 2, findClose(text, i + 2, '\\]'), true)) i += 2;
      } else {
        i += next === '\\' ? 2 : 1;
      }
    } else if (c === '$') {
      if (next === '$') {
        if (!formula(2, 2, findClose(text, i + 2, '$$'), true)) i += 2;
      } else if (next === undefined || SPACE.test(next) || !formula(1, 1, findInlineClose(text, i + 1), false)) {
        i += 1;
      }
    } else {
      i += 1;
    }
  }
  flush(text.length);
  return out;
}
