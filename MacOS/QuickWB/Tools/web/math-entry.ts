/**
 * Entry of QuickWB/Resources/mathjax-bundle.js: the web app's own math engine
 * (src/math/mathjax.ts), run in JavaScriptCore by Math/MathEngine.swift, so
 * that a formula has exactly the same size and glyphs on the web and on the Mac. Only math-budget.ts is the Mac's own.
 * Rebuild with Tools/build-web-bundles.sh after changing src/math/mathjax.ts or svg.ts.
 */
import { createCompiler } from '../../../../src/math/mathjax';
import { startBudget } from './math-budget';

const compile = createCompiler();
(globalThis as unknown as Record<string, unknown>)['quickwbTypeset'] = (tex: string, display: boolean): string => {
  startBudget();
  return JSON.stringify(compile(tex, display));
};
