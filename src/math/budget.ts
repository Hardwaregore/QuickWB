/**
 * How much work one formula may be, on the web, on the server and in the Mac app. MathJax typesets some arguments twice
 * (\pmb, \centernot, \xrightarrow) and goes through nested switches (\tiny, \color) again for each of them, so a hundred
 * letters can take it for ever. Counted in steps rather than in time: the same formula is refused on every device, or on none.
 *
 * Importing this file changes MathJax's own classes; only mathjax.ts does.
 */
import { MmlMaction } from 'mathjax-full/js/core/MmlTree/MmlNodes/maction.js';
import { MmlMrow } from 'mathjax-full/js/core/MmlTree/MmlNodes/mrow.js';
import { AbstractMmlBaseNode, AbstractMmlLayoutNode, AbstractMmlNode } from 'mathjax-full/js/core/MmlTree/MmlNode.js';
import { AbstractNodeFactory } from 'mathjax-full/js/core/Tree/NodeFactory.js';
import TexParser from 'mathjax-full/js/input/tex/TexParser.js';

/** Up to 0.05 microseconds each. The longest formulas people may write take a third of it, a full page of chemistry nearly all. */
const MOST = 4_000_000;
/**
 * A formula may take steps in proportion to its length, so that hundreds of short ones cannot take the most each. Ordinary ones need
 * up to 1000 a character, a page of bold chemistry 1800.
 */
const PER_CHARACTER = 2_000;
/** And these, for what is short but not simple. */
const ANY = 50_000;
let allowed = 0;
let left = Infinity;

/** Before each formula, of `length` characters: an endless one then ends in a RangeError. */
export function startBudget(length: number): void {
  allowed = Math.min(MOST, ANY + PER_CHARACTER * length);
  left = allowed;
}

/** The steps of the last formula; all it was allowed if it was refused. */
export function spent(): number {
  return left === Infinity ? allowed : allowed - left;
}

function spend(steps: number): void {
  left -= steps;
  if (left >= 0) return;
  // (Once only: the compiler starts afresh after it.)
  left = Infinity;
  throw new RangeError('Too many steps');
}

function count(of: { prototype: object }, names: string[], steps: number): void {
  const prototype = of.prototype as Record<string, unknown>;
  for (const name of names) {
    const known = Object.getOwnPropertyDescriptor(prototype, name);
    if (!known) continue;
    const { get, value } = known as { get?: () => unknown; value?: (...args: unknown[]) => unknown };
    Object.defineProperty(prototype, name, {
      ...known,
      ...(get
        ? { get(this: unknown) { spend(steps); return get.call(this); } }
        : { value(this: unknown, ...args: unknown[]) { spend(steps); return value!.apply(this, args); } }),
    });
  }
}

count(AbstractNodeFactory as never, ['create'], 100);
// (Node and the bundler of the Mac app hand over the module itself.)
count((TexParser as unknown as { default?: typeof TexParser }).default ?? TexParser, ['parse'], 20);
for (const node of [AbstractMmlNode, AbstractMmlLayoutNode, AbstractMmlBaseNode, MmlMrow, MmlMaction]) {
  count(node as never, ['setInheritedAttributes', 'setTeXclass'], 10);
}
// These ask what is in them, and that asks again.
for (const node of [AbstractMmlLayoutNode, AbstractMmlBaseNode, MmlMrow, MmlMaction]) {
  count(node as never, ['isEmbellished', 'isSpacelike', 'core', 'coreMO'], 1);
}

/**
 * Each operator asks its row whether it is alone there, and the row counted all it has: 2000 letters took a second. Two are enough.
 */
(MmlMrow.prototype as unknown as { nonSpaceLength(): number }).nonSpaceLength = function (this: MmlMrow) {
  let n = 0;
  for (const child of this.childNodes) if (child && !(child as { isSpacelike: boolean }).isSpacelike && ++n > 1) break;
  return n;
};
