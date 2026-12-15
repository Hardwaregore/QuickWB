/**
 * Repairs for the LaTeX in the solver's text. What counts as a formula is
 * decided by math/segments.ts, which also draws it. Pure string functions.
 */
import { parseMath } from '../math/segments';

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
