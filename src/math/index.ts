/** LaTeX on the board: what the rest of the app needs to know about it. */
import type { WBElement } from '../core/types';
import { loadMath, mathReady } from './engine';
import { hasMathMarkup, parseMath } from './segments';

export { loadMath, mathReady, mathGeneration, onMathReady } from './engine';
export { hasMathMarkup, parseMath } from './segments';

/** Does the element's text contain at least one formula? */
export function elementHasMath(el: WBElement): boolean {
  if (!('text' in el) || typeof el.text !== 'string' || !hasMathMarkup(el.text)) return false;
  return parseMath(el.text).some((s) => s.type === 'math');
}

/**
 * Await before measuring or rasterising `elements`: loads the engine when any
 * of them has math. Never rejects (without the engine the source is shown).
 */
export async function ensureMathReady(elements: readonly WBElement[]): Promise<void> {
  if (!mathReady() && elements.some(elementHasMath)) await loadMath();
}
