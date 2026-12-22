/**
 * The MathJax side of the math engine. Heavy: only ever imported dynamically
 * (engine.ts), so it is a chunk of its own. Everything runs on MathJax's own
 * in-memory DOM (liteAdaptor), with glyphs as paths: no fonts, no network.
 *
 * Left out on purpose: `require` / `autoload` (load code), `html` (\href),
 * `newcommand` (definitions would leak between formulas and boards),
 * `bbox` / `unicode` (arbitrary CSS) and `physics` (redefines \div).
 */
import { liteAdaptor } from 'mathjax-full/js/adaptors/liteAdaptor.js';
import { RegisterHTMLHandler } from 'mathjax-full/js/handlers/html.js';
import { TeX } from 'mathjax-full/js/input/tex.js';
import 'mathjax-full/js/input/tex/ams/AmsConfiguration.js';
import 'mathjax-full/js/input/tex/amscd/AmsCdConfiguration.js';
import 'mathjax-full/js/input/tex/base/BaseConfiguration.js';
import 'mathjax-full/js/input/tex/boldsymbol/BoldsymbolConfiguration.js';
import 'mathjax-full/js/input/tex/braket/BraketConfiguration.js';
import 'mathjax-full/js/input/tex/cancel/CancelConfiguration.js';
import 'mathjax-full/js/input/tex/centernot/CenternotConfiguration.js';
import 'mathjax-full/js/input/tex/color/ColorConfiguration.js';
import 'mathjax-full/js/input/tex/enclose/EncloseConfiguration.js';
import 'mathjax-full/js/input/tex/gensymb/GensymbConfiguration.js';
import 'mathjax-full/js/input/tex/mhchem/MhchemConfiguration.js';
import 'mathjax-full/js/input/tex/textcomp/TextcompConfiguration.js';
import 'mathjax-full/js/input/tex/textmacros/TextMacrosConfiguration.js';
import 'mathjax-full/js/input/tex/upgreek/UpgreekConfiguration.js';
import { mathjax } from 'mathjax-full/js/mathjax.js';
import { SVG } from 'mathjax-full/js/output/svg.js';
import { spent, startBudget } from './budget';
import type { Typeset } from './engine';
import { compileSvg, type SvgNode } from './svg';

const PACKAGES = [
  'base', 'ams', 'amscd', 'boldsymbol', 'braket', 'cancel', 'centernot', 'color', 'enclose', 'gensymb', 'mhchem',
  'textcomp', 'textmacros', 'upgreek',
];

/**
 * Equation tags need a page width to sit in: show them next to the formula
 * instead. Labels are dropped (nothing can refer to them, and a repeated one
 * would be an error).
 */
function prepare(tex: string): string {
  return tex
    // What equation mode's math field writes that MathJax does not know: an unfilled slot is a box.
    .replace(/\\placeholder(?:\[[^\]]*\])?\{[^{}]*\}/g, '\\square ')
    .replace(/\\differentialD(?![A-Za-z])/g, '\\mathrm{d}')
    .replace(/\\exponentialE(?![A-Za-z])/g, '\\mathrm{e}')
    .replace(/\\imaginaryI(?![A-Za-z])/g, '\\mathrm{i}')
    .replace(/\\mleft(?![A-Za-z])/g, '\\left')
    .replace(/\\mright(?![A-Za-z])/g, '\\right')
    // A common slip for \infty.
    .replace(/\\infinity(?![A-Za-z])/g, '\\infty')
    .replace(/\\tag\*?\s*\{([^{}]*)\}/g, '\\qquad\\text{($1)}')
    .replace(/\\label\s*\{[^{}]*\}/g, '')
    .replace(/\\(?:nonumber|notag)\b/g, '');
}

function find(node: SvgNode, test: (n: SvgNode) => boolean): SvgNode | null {
  if (test(node)) return node;
  for (const child of node.children ?? []) {
    const hit = find(child, test);
    if (hit) return hit;
  }
  return null;
}

export function createCompiler(): (tex: string, display: boolean) => Typeset {
  const adaptor = liteAdaptor();
  RegisterHTMLHandler(adaptor);
  let failure: string | null = null;

  const makeDocument = () =>
    mathjax.document('', {
      InputJax: new TeX({
        packages: PACKAGES,
        // Bounds on what an untrusted formula can expand to.
        maxMacros: 500,
        maxBuffer: 5 * 1024,
        formatError: (jax: { formatError(e: Error): unknown }, err: Error) => {
          failure = err.message;
          return jax.formatError(err);
        },
      }),
      OutputJax: new SVG({ fontCache: 'none' }),
    });
  let doc = makeDocument();

  const compile = (tex: string, display: boolean): Typeset => {
    // The one definition command `ams` brings: it would outlive the formula.
    if (tex.includes('\\DeclareMathOperator')) return { error: 'Use \\operatorname{...} instead of \\DeclareMathOperator' };
    failure = null;
    try {
      const node = doc.convert(prepare(tex), { display, em: 16, ex: 8, containerWidth: 1e6 }) as unknown as SvgNode;
      if (failure !== null) return { error: failure };
      const svg = find(node, (n) => n.kind === 'svg');
      if (!svg) return { error: 'Could not typeset this formula' };
      if (find(svg, (n) => n.attributes?.['data-mml-node'] === 'merror')) return { error: 'Invalid formula' };
      return { graphic: compileSvg(svg) };
    } catch (err) {
      // Not a TeX error (braces nested too deeply, or more steps than budget.ts allows): the parser may be in any state.
      doc = makeDocument();
      return { error: err instanceof RangeError ? 'Formula is too complex' : err instanceof Error ? err.message : String(err) };
    }
  };
  return (tex, display) => {
    startBudget(tex.length);
    return { ...compile(tex, display), steps: spent() };
  };
}
