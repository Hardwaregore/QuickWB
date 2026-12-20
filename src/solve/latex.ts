/**
 * Repairs for the LaTeX in the solver's text. What counts as a formula is
 * decided by math/segments.ts, which also draws it. Pure string functions.
 */
import { hasMathMarkup, parseMath } from '../math/segments';

/**
 * Undo JSON escapes that ate the start of a LaTeX command: a model that writes
 * "\frac" with one backslash sends a form feed followed by "rac" (likewise
 * \beta, \neq, \times, \right). Form feeds and backspaces are never meant;
 * "eq", "abla" and "otin" never start a real line; tabs and carriage returns
 * are only repaired inside a formula.
 */
export function restoreLatexEscapes(source: string): string {
  const s = source
    .replace(/\f(?=[A-Za-z])/g, '\\f')
    .replace(/[\b](?=[A-Za-z])/g, '\\b')
    .replace(/\n(?=(?:eq|abla|otin)(?![A-Za-z]))/g, '\\n');
  const fixTabs = /[\t\r]/.test(s);
  if (!fixTabs && !s.includes('\\n')) return s;
  return parseMath(s)
    .map((segment) => {
      if (segment.type === 'math') {
        return fixTabs ? segment.src.replace(/\t(?=[A-Za-z])/g, '\\t').replace(/\r(?!\n)(?=[A-Za-z])/g, '\\r') : segment.src;
      }
      return segment.src.replace(LITERAL_NEWLINE, '\n');
    })
    .join('');
}

/**
 * A backslash and an n written as text between the formulas (a model that escapes its line breaks twice):
 * a line break, unless it starts a command such as \neq or \nabla.
 */
const LITERAL_NEWLINE =
  /(?<!\\)\\n(?!(?:eq|eg|e|abla|otin|otag|ot|u|i|olimits|leq|geq|less|gtr|mid|parallel|sim|cong|rightarrow|leftarrow|Rightarrow|Leftarrow|leftrightarrow|subseteq|supseteq|exists|atural|ormalsize|ewline|onumber|earrow|warrow|vdash|vDash|prec|succ|ll|gg)(?![A-Za-z]))/g;

/** `source` with its display formulas made inline (for a one-line field behind a prefix). */
export function inlineMath(source: string): string {
  return parseMath(source)
    .map((segment) => (segment.type === 'math' && segment.display ? `$${segment.tex.trim()}$` : segment.src))
    .join('');
}

/**
 * `source` with a space between a word and an inline formula written right
 * against it ("should be$0$" reads "should be0" on the board). Left alone when
 * the formula continues the word: an exponent or index (cm$^2$, H$_2$O), an
 * argument (f$(x)$), a prime.
 */
export function spaceBeforeMath(source: string): string {
  if (!hasMathMarkup(source)) return source;
  let out = '';
  let prose = false;
  for (const segment of parseMath(source)) {
    if (segment.type === 'math' && !segment.display && prose && /[\p{L}\p{N}]$/u.test(out) && /^\s*[\p{L}\p{N}\\]/u.test(segment.tex)) out += ' ';
    out += segment.src;
    prose = segment.type === 'text';
  }
  return out;
}

/**
 * Where to cut `source` so that at most `max` characters stay: before the
 * formula the cut would fall into, unless that leaves nothing.
 */
export function mathSafeCut(source: string, max: number): number {
  let at = 0;
  for (const segment of parseMath(source)) {
    const end = at + segment.src.length;
    if (end > max) return segment.type === 'math' && at > 0 ? at : max;
    at = end;
  }
  return max;
}

/**
 * restoreLatexEscapes for a field that is ALL maths (a step's display maths,
 * no dollar signs): a form feed, backspace, tab or lone carriage return before
 * letters is the start of a command the JSON ate (\frac, \beta, \times, \rho);
 * a newline before "eq" / "abla" / "otin" / "u" is \neq, \nabla, \notin, \nu.
 * A backslash-n written as text that starts no command (a model that escaped its
 * line breaks twice) is a line break. Line breaks are kept for displayMath.
 */
export function restoreMathEscapes(source: string): string {
  return source
    .replace(/\f(?=[A-Za-z])/g, '\\f')
    .replace(/[\b](?=[A-Za-z])/g, '\\b')
    .replace(/\t(?=[A-Za-z])/g, '\\t')
    .replace(/\r(?!\n)(?=[A-Za-z])/g, '\\r')
    .replace(/\n(?=(?:eq|abla|otin|u)(?![A-Za-z]))/g, '\\n')
    .replace(LITERAL_NEWLINE, '\n');
}

/** Environments that already arrange several lines themselves. */
const MULTILINE_ENV = /\\begin\{(?:aligned|gathered|alignedat|split|array|matrix|pmatrix|bmatrix|vmatrix|Vmatrix|cases)\}/;

/**
 * A step's display maths (LaTeX without delimiters) as ONE line of source for
 * a $$…$$ formula: surrounding $ / $$ / \[ \] the model added anyway are
 * dropped, line breaks become \\, and several lines are set in an `aligned`
 * environment when they have & alignment points (the relation signs line up),
 * else in `gathered` (each line centred). A single line stays as it is. '' for
 * nothing. The math engine (ams) knows both environments.
 */
export function displayMath(source: string): string {
  let tex = source.trim();
  const wrapped = /^\$\$([\s\S]*)\$\$$/.exec(tex) ?? /^\\\[([\s\S]*)\\\]$/.exec(tex) ?? /^\$([^$]*)\$$/.exec(tex);
  if (wrapped) tex = wrapped[1].trim();
  // A $ left inside would end the formula early: the field is maths only.
  tex = tex.replace(/(?<!\\)\$/g, '');
  const rows = tex
    .split(/\n|\\\\/)
    .map((row) => row.trim())
    .filter((row) => row !== '');
  if (rows.length === 0) return '';
  if (MULTILINE_ENV.test(tex)) return tex.replace(/\s*\n\s*/g, ' ');
  const aligned = rows.some((row) => /(?<!\\)&/.test(row));
  // A lone & outside an environment is an error in TeX.
  if (rows.length === 1 && !aligned) return rows[0];
  const env = aligned ? 'aligned' : 'gathered';
  return `\\begin{${env}}${rows.join(' \\\\ ')}\\end{${env}}`;
}
