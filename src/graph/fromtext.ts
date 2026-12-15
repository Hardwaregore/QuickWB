/**
 * A graph from the text of a text box: each line that reads as something to
 * plot (y = x^2, x^2 + y^2 = 9, r = 1 + cos t, (cos t, sin t) ...; typed as
 * LaTeX or plain) becomes a curve, its letters become sliders. Pure; no DOM.
 */
import { defaultGraphContent, type GraphContent } from '../core/elements';
import { GRAPH_LIMITS } from '../core/serialize';
import type { GraphCurve } from '../core/types';
import { curveFromLine, newCurve, parseLine, syncParams } from './model';

/** One line of a text box as the expression list takes it: no $ delimiters, no layout commands, MathLive's names for e and d. */
function lineOf(raw: string): string {
  return raw
    .replace(/\$/g, '')
    .replace(/\\displaystyle(?![A-Za-z])/g, '')
    .replace(/\\(?:exponentialE)(?![A-Za-z])/g, 'e')
    .replace(/\\(?:imaginaryI)(?![A-Za-z])/g, 'i')
    .replace(/\\(?:mleft|mright)(?![A-Za-z])/g, '')
    .trim();
}

/** The graph content for `text`, or null when no line of it can be plotted. */
export function graphFromText(text: string): GraphContent | null {
  const curves: GraphCurve[] = [];
  for (const raw of text.split(/\n/)) {
    const line = lineOf(raw);
    // An equation with an empty slot is not finished.
    if (line === '' || /\\placeholder|□/.test(line) || curves.length >= GRAPH_LIMITS.curves) continue;
    // Words are not formulas: "hello there" would read as a product of sliders.
    if (!/[0-9=+\-*/^()\\]/.test(line)) continue;
    const parsed = parseLine(line);
    if (!parsed.ok || parsed.body.expr === '') continue;
    curves.push(curveFromLine(newCurve(curves), line, []));
  }
  if (curves.length === 0) return null;
  const base = defaultGraphContent();
  return { ...base, curves, params: syncParams(curves, []) };
}
