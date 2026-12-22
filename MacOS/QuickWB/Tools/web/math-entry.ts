/**
 * Entry of QuickWB/Resources/mathjax-bundle.js: the web app's own math engine
 * (src/math/mathjax.ts), run in JavaScriptCore by Math/MathEngine.swift, so
 * that a formula has exactly the same size and glyphs on the web and on the Mac.
 * Rebuild with Tools/build-web-bundles.sh after changing src/math/mathjax.ts, budget.ts or svg.ts.
 */
import { createCompiler } from '../../../../src/math/mathjax';

const compile = createCompiler();
(globalThis as unknown as Record<string, unknown>)['quickwbTypeset'] = (tex: string, display: boolean): string => JSON.stringify(compile(tex, display));
