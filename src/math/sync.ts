/**
 * Keeps the board in step with the math engine: loads it soon after start, and
 * re-measures elements whose stored size was taken from the source (or on
 * another machine). That is derived geometry, so it is applied to the history
 * too (Store.refit): no undo step, and the board is not marked as edited.
 */
import { relayout } from '../core/elements';
import type { Store } from '../core/store';
import type { WBElement } from '../core/types';
import { loadMath, mathReady, onMathReady } from './engine';
import { elementHasMath } from './index';

/** Delay before fetching the engine when the board does not need it yet. */
const PRELOAD_DELAY_MS = 400;

export function remeasure(el: WBElement): WBElement {
  return elementHasMath(el) ? relayout(el) : el;
}

/** `redraw` is called once the engine is ready. Returns a dispose function. */
export function watchMath(store: Store, redraw: () => void): () => void {
  let epoch = store.documentEpoch;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const refit = (): void => {
    store.refit(remeasure);
    redraw();
  };
  const offReady = onMathReady(refit);
  const offStore = store.subscribe(() => {
    if (store.documentEpoch === epoch) return;
    epoch = store.documentEpoch;
    if (mathReady()) refit();
    else if (store.elements.some(elementHasMath)) void loadMath();
  });
  if (mathReady()) refit();
  else timer = setTimeout(() => void loadMath(), store.elements.some(elementHasMath) ? 0 : PRELOAD_DELAY_MS);
  return () => {
    offReady();
    offStore();
    if (timer !== null) clearTimeout(timer);
  };
}
