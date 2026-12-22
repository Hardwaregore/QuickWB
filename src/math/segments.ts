/**
 * Splits element text into plain text and LaTeX formulas. Pure.
 *
 *  - $...$      inline. The opening $ is not followed by a space, the closing $
 *               is not preceded by a space nor followed by a digit, and both
 *               are on the same line, so "$5 and $10" stays text.
 *  - $$...$$    display (on its own line, centred).
 *  - \( \)      inline.        \[ \]   display.
 *  - \$         a literal dollar sign.
 *  - a line that is nothing but LaTeX (a known command, no prose) needs no
 *    delimiters: `\int_0^1 x^2 dx`. So does a \begin{…} … \end{…} block.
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
  return text.includes('$') || text.includes('\\');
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

/** Commands that mark an undelimited line as a formula. */
const BARE_COMMAND = new RegExp(
  '\\\\(?:[dt]?frac|[dt]?binom|sqrt|i{0,3}nt|oint|sum|prod|lim|infty|infinity|partial|nabla|cdot|times|div|pm|mp|' +
    'leq?|geq?|neq?|approx|equiv|sim|propto|to|(?:[Ll]eft|[Rr]ight|[Ll]eftright)arrow|mapsto|in|notin|subset(?:eq)?|cup|cap|' +
    'forall|exists|vec|hat|bar|overline|underline|d?dot|tilde|math(?:bb|bf|rm|cal)|left|begin|' +
    '(?:arc)?(?:sin|cos|tan)h?|sec|csc|cot|log|ln|exp|det|gcd|max|min|' +
    'alpha|beta|[Gg]amma|[Dd]elta|(?:var)?epsilon|zeta|eta|(?:var)?[Tt]heta|iota|kappa|[Ll]ambda|mu|nu|[Xx]i|[Pp]i|rho|' +
    '[Ss]igma|tau|[Uu]psilon|(?:var)?[Pp]hi|chi|[Pp]si|[Oo]mega)(?![A-Za-z])',
);
/** Delimited math on the line (the scanner's job), or a Windows path. */
const NOT_BARE = /\$|(?<!\\)(?:\\\\)*\\[()[\]]|(?<![A-Za-z])[A-Za-z]:\\/;
const SHORT_WORDS = new Set(['be', 'do', 'if', 'in', 'is', 'it', 'my', 'of', 'or', 'so', 'to', 'we']);

/** Words outside commands and braces that are not variables or differentials. */
export function hasProse(line: string): boolean {
  const flat = line.replace(/\\(?:begin|end)\s*\{[^{}]*\}(?:\{[^{}]*\})?/g, ' ');
  // Every balanced {...} becomes a space.
  const rest: string[] = [];
  const opened: number[] = [];
  for (const part of flat.split(/([{}])/)) {
    if (part === '{') opened.push(rest.length);
    else if (part === '}' && opened.length > 0) {
      rest.length = opened.pop() ?? 0;
      rest.push(' ');
      continue;
    }
    rest.push(part);
  }
  const words = rest.join('').replace(/\\[A-Za-z]+/g, ' ').match(/\p{L}+/gu) ?? [];
  return words.some(
    (w) => SHORT_WORDS.has(w.toLowerCase()) || (w.length >= 3 && /[aeiou\u0080-\uffff]/.test(w) && !/^(?:d[a-z])+$/.test(w)),
  );
}

/** Where the last \end{name} of each name is. */
function environmentEnds(text: string): Map<string, number> {
  const out = new Map<string, number>();
  for (const m of text.matchAll(/\\end\{([A-Za-z]+\*?)\}/g)) out.set(m[1], m.index);
  return out;
}

/** End of the undelimited formula starting on the line at `from`, or -1. `ends`: environmentEnds of the text. */
function bareEnd(text: string, from: number, ends: () => Map<string, number>): number {
  const lineEnd = (at: number): number => {
    const n = text.indexOf('\n', at);
    return n < 0 ? text.length : n;
  };
  let end = lineEnd(from);
  const first = text.slice(from, end);
  if (!first.includes('\\')) return -1;
  const env = /\\begin\s*\{([A-Za-z]+\*?)\}/.exec(first)?.[1];
  if (env !== undefined) {
    if ((ends().get(env) ?? -1) >= from) {
      const close = `\\end{${env}}`;
      const at = text.slice(from, from + MAX_TEX_LENGTH + close.length).indexOf(close);
      // One further away makes the formula too long.
      if (at < 0) return -1;
      end = lineEnd(from + at);
    }
  }
  const source = text.slice(from, end);
  // Room for the \displaystyle put in front of it.
  if (source.length > MAX_TEX_LENGTH - 20 || BLANK_LINE.test(source)) return -1;
  return BARE_COMMAND.test(source) && !NOT_BARE.test(source) && !hasProse(source) ? end : -1;
}

export function parseMath(text: string): Segment[] {
  const out: Segment[] = [];
  let plain = 0; // start of the pending plain run
  let formulas = 0;
  let i = 0;
  // Looked for once: a search through all of the text from each of its lines takes a minute.
  let known: Map<string, number> | null = null;
  const ends = (): Map<string, number> => (known ??= environmentEnds(text));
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
    // Only reached outside formulas, so a line start here is really plain text.
    if ((i === 0 || text[i - 1] === '\n') && formulas < MAX_FORMULAS) {
      const end = bareEnd(text, i, ends);
      if (end >= 0) {
        flush(i);
        const src = text.slice(i, end);
        const block = src.includes('\n');
        out.push({ type: 'math', src, tex: block ? src.trim() : `\\displaystyle ${src.trim()}`, display: block });
        formulas++;
        i = end;
        plain = i;
        continue;
      }
    }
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
