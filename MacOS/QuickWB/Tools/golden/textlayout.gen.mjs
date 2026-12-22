// core/text.ts layoutText with the fixed measurer. The math engine is not loaded: formulas are laid out as their source.
import { rng, writeFixture } from './lib.mjs';
import { layoutText } from '../../../../src/core/text.ts';

const rand = rng(4);
const pick = (list) => list[Math.floor(rand() * list.length)];
const words = ['a', 'to', 'the', 'note', 'words', 'incomprehensibilities', '好的世界', '😀😀', 'e\u0301te\u0301', '', '', 'tab\there', '\n', '\r\n', '\r', '\n\n', '\u00a0x', ' \u0301'];
const math = ['$x^2$', '$$\\int_0^1 x dx$$', '\\(a+b\\)', '\\$', '$5', '$10', '$a b c d e f g$', '\\frac{1}{2}', '$$'];
const out = [];
function add(text, maxRef, fontSize, fontFamily, shrink) {
  const maxWidth = maxRef === null ? null : (maxRef * fontSize) / 100;
  const l = layoutText(text, { fontSize, fontFamily }, maxWidth, { shrink });
  out.push([text, maxWidth, fontSize, fontFamily, shrink, l.lines, l.width, l.height, l.lineHeight, l.errors ?? null,
    l.rows?.map((r) => [r.y, r.height, r.width, r.above, r.baseline, r.parts.map((p) => [p.x, p.width, p.text ?? ''])]) ?? null]);
}
for (let i = 0; i < 420; i++) {
  const list = i % 3 === 0 ? [...words, ...math] : words;
  const text = Array.from({ length: Math.floor(rand() * 9) }, () => pick(list)).join(' ');
  add(text, pick([null, 0, 55, 110, 300, 600, 1500]), pick([16, 24, 1e-9, 3e9]), pick(['sans', 'serif', 'mono']), rand() < 0.5);
}
for (const text of ['', ' ', '\n', '\r\n\r\n', 'a\n\nb', '   lead', 'trail   ', 'one two  three', 'abcdefghij', 'x abcdefg y'])
  for (const w of [null, 0, 110, 165, 330]) add(text, w, 100, 'sans', false);
writeFixture('textlayout', out);
