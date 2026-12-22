// Fixtures of Math*Tests: segments, equation text, typeset formulas, rich layouts, the preview card.
import { readFileSync, readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fixedMeasurer, rng, writeFixture } from './lib.mjs';
import { loadMath, typeset } from '../../../../src/math/engine.ts';
import { dropUnusedSlots, equationTex, texToText, textToTex, typedTex } from '../../../../src/math/equation.ts';
import { layoutMath } from '../../../../src/math/layout.ts';
import { hasProse, parseMath } from '../../../../src/math/segments.ts';

const ts = createRequire(import.meta.url)('typescript');
const root = new URL('../../../../', import.meta.url);
const raw = String.raw;

// ----- every string with LaTeX in the web app's tests and the solver's prompts
const found = new Set();
const files = [
  ...readdirSync(new URL('tests/', root)).filter((f) => f.endsWith('.ts')).map((f) => `tests/${f}`),
  ...readdirSync(new URL('src/solve/', root)).map((f) => `src/solve/${f}`),
  ...readdirSync(new URL('src/graph/', root)).filter((f) => f.endsWith('.ts')).map((f) => `src/graph/${f}`),
];
for (const file of files) {
  const source = ts.createSourceFile(file, readFileSync(new URL(file, root), 'utf8'), ts.ScriptTarget.Latest, true);
  const visit = (node) => {
    if (ts.isStringLiteralLike(node) || ts.isTemplateHead(node) || ts.isTemplateMiddleOrTemplateTail?.(node)) {
      const isRaw = (n) => n && ts.isTaggedTemplateExpression(n) && n.tag.getText() === 'String.raw';
      const s = isRaw(node.parent) || isRaw(node.parent?.parent) ? (node.rawText ?? node.text) : node.text;
      if (/[$\\]/.test(s) && !s.startsWith('data:')) found.add(s);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
}
const collected = [...found].sort();

// ----- segments
const texts = [
  '', ' ', 'plain', 'a $x^2$ b $$y$$ c \\(z\\) d \\[w\\]', '$5 and $10', 'it costs $5', '($5-$10)', '$ x$', 'a $x $ b', '$$', '$$$$', '$$$', '$$$$$', 'US$',
  '$a\nb$', '\\( open', '\\[ open', '$5, so $x$', '\\$x$ and \\$5', '\\$x$ and \\$5$', '$\\$5 + x$', '$$\nx = 1\n$$', '$$x\n\ny$$', '$$x\n \t \ny$$', '$$x\n a \ny$$',
  'p \\$ $a$ \\\\ $$b$$ q', '\\\\(x\\\\)', '\\\\\\(x\\\\\\)', '\\(a\\\\)b\\)', '$a\\$', '$a\\\\$', '$a\\\nb$', '$x$y$', '$x$1', '$x$1$', '$\u00a0x$', '$x\u3000$', '$x\ufeff$',
  '$x$$y$', '$$x$y$$', '$$ $$', '$$ x $$', '\\(\\)', '\\( \\)', '\\[\\]', '\\[x\\] \\[y', '$é漢😀$ 😀 $😀$', 'é$x$é', '\\', 'a\\', '$', '\\$', '$\\', '$x\\', '$x', '\r\n$x$\r\n', '$x\r$',
  '\\int^{\\infinity}_{0}{\\frac{1}{x^{2}}}dx', '\\pi r^2', 'E = \\frac{1}{2} m v_{max}^2', '\\sum_{n=1}^{N} a_n', '\\iint f \\, dxdy', 'x \\to \\infty', 'use \\frac for fractions',
  'here \\pi is three', 'C:\\temp\\min', 'a \\n b', 'x^2 + 1', '\\nope', '50\\% of \\$5', 'Area:\n\\pi r^2\nand $x$', '$$\n\\frac{a}{b}\n$$', 'A matrix:\n\\begin{pmatrix}\n1 & 2 \\\\\n3 & 4\n\\end{pmatrix}\ndone',
  '\\begin{align*}\nx &= 1 \\\\\ny &= 2\n\\end{align*}', '\\begin{align}\nx\n\\end{align*}', '\\begin{matrix}a\n\nb\\end{matrix}', '\\begin{a1}\\pi\\end{a1}', '\\begin {cases} a \\end{cases}', '\\begin{array}{cc} a & b \\end{array}',
  '\\begin{array}{cc} the & b \\end{array}', '\\begin{array}{the end}{two words} \\alpha \\end{array}', 'C:\\pi', 'ab:\\pi', 'a:\\pi', '1:\\pi', '\\pi \\(', '\\pi \\\\(', '\\pi \\\\\\)', '\\pi $', '\\\\pi', '\\\\ \\pi', '\\pix', '\\pi2', '\\Pi_1',
  '\\nt', '\\iiint x', '\\iiiint x', '\\int_{the area} x', '{\\pi {nested the} x}', '\\pi } the {', '} \\pi {', '\\pi is', '\\pi IS', '\\pi Is x', '\\pi xyz', '\\pi xyé', '\\pi été', '\\pi 漢字', '\\pi 漢字文', '\\pi dxdydz', '\\pi dadb', '\\pi data', '\\pi dadbe',
  '\\pi ddt', '\\pi k\u0301a', '\\pi \u{1d465}\u{1d466}', '\\sin x', '\\arcsin x', '\\sinh x', '\\arctanh x', '\\ssin x', '\\notin A', '\\not x', '\\infty', '\\text{the area} = \\pi r^2', '\\pi\\text{ is}', '\\frac{a}{b} \\begin', 'a\\begin{x}b', '\\right)', '\\left( x \\right)', '\\varTheta', '\\Epsilon', '\\Uparrow', '\\Leftrightarrow',
  '\\mathbb R', '\\mathsf R', '\\hat x\n\n\\hat y', '  \\pi  ', '\t\\pi\t', '\\pi\u2028x', '\\pi\n', '\n\\pi', '\\pi\n\\pi\n\\pi', '\\pi $x$', '$x$\n\\pi', '$x$\\pi', '\\dbinom{n}{k}', '\\tbinom{n}{k}', '\\subseteq', '\\subseteqq', '\\ddot x', '\\dddot x',
  `$${'x'.repeat(2000)}$`, `$${'x'.repeat(2001)}$`, `$$${'x'.repeat(2000)}$$`, `$$${'x'.repeat(2001)}$$`, `\\(${'x'.repeat(2001)}\\)`, `\\pi ${'x+'.repeat(988)}`, `\\pi ${'x+'.repeat(989)}`, '$x$ '.repeat(205), '\\pi\n'.repeat(203), `$$${'\\'.repeat(1999)}$$`, `$$${'\\'.repeat(2000)}$$`,
  ...collected.filter((s) => s.length < 1500),
];
const vocabulary = [
  '$', '$', '$$', '\\$', '\\(', '\\)', '\\[', '\\]', '\\\\', '\\', '\n', '\n', '\n\n', ' ', ' ', ' ', 'x', 'a', '1', '5', '^2', '{', '}', '\\pi', '\\frac{a}{b}', '\\int', '\\begin{matrix}', '\\end{matrix}', '\\begin{align*}',
  '\\end{align*}', '\\text{the}', 'the', 'is', 'dx', 'dxdy', 'max', 'C:\\', ':', ',', '\t', 'é', '漢', '😀', '\u00a0', '&', '\\nope', '=', '+', '\\left(', '\\right)', '\\begin', '\\end', '*', 'word',
];
const random = rng(1);
const pick = (list) => list[Math.floor(random() * list.length)];
for (let k = 0; k < 1500; k++) {
  let s = '';
  const n = 1 + Math.floor(random() * 14);
  for (let i = 0; i < n; i++) s += pick(vocabulary);
  texts.push(s);
}
const packed = (text) => parseMath(text).map((s) => (s.type === 'text' ? (s.src === s.text ? [s.src] : [s.src, s.text]) : [s.src, s.tex, s.display]));
writeFixture('math-segments', { cases: texts.map((t) => [t, packed(t), hasProse(t)]) });

// ----- equation mode
const p = '\\placeholder{}';
const slots = [
  '', ' ', 'x', `\\int_{${p}}^{${p}}x\\,d x`, `\\int_{0}^{${p}}${p}\\,d x`, `\\lim_{${p}\\to ${p}}x^{}`, `\\sqrt[${p}]{2}+a_{n}`, `\\frac{${p}}{${p}}`, `\\sqrt{${p}}`, `\\dfrac{${p}}{ }`, `\\frac{${p}}{${p}}x`, p, `${p}${p}`,
  '\\int_{}x', '\\int_{}^{}x', '\\sum_{}^{ }a', 'x_{}y', '\\_{}', '\\^{}', 'x_{ \\to }', 'x_{\\tox}', 'x_{\\rightarrow}', 'x_{\\rightarrowx}', `x_${p}`, `x^\\placeholder[a]{ }y`, '\\placeholder{a}', '\\placeholder[b]{}', '\\sqrt[]{x}', '\\sqrt[ ]{x}', '\\sqrt[3]{x}',
  '\\infinity', '\\infinityx', '\\infinity x', 'x^{\\infinity}', '\\sqrtx', '\\fracx{}{}', '{}', '{ }', '\\frac{}{}', '\\tfrac{}{}', '\\sfrac{}{}', '\u00a0x\u00a0', 'x_{\ufeff}', '\\alpha_{}', '\\alpha^{}\\beta', 'a\\\\_{}b', '\\displaystyle x', '\\displaystylex', 'x \\displaystyle y',
  'int', 'iint', 'oint', 'sum', 'prod', 'lim', 'sqrt', 'nthroot', 'infinity', 'print', 'int int', '1int', 'x^2+\\int', 'integral', 'intsum', 'sumint', 'éint', 'int2lim', 'x+sqrt+nthroot', 'infinityinfinity', '\\sqrt', '_int', 'INT',
  '$$\\frac12$$', '\\pi r^2', 'see $x$', 'x^2+1', 'total cost: 5%', 'two\nlines', '$x$', '\\(x\\)', '\\[ x \\]', '$x$$y$', '\\$5', 'a_b the ^~\\{}$&#', '$5', ' \\pi ', '$$\\displaystyle x$$', '$\\displaystylex$', 'the', 'x~y the', 'été ^', 'x\r\ny', '漢字文',
  ...collected.filter((s) => s.length < 200),
];
const slotWords = [p, '_', '^', '{', '}', '_{', '^{', ' ', '\\to', '\\int', '\\sqrt[', ']', '\\sqrt', 'x', '\\placeholder[a]{', '\\frac', '\\rightarrow', '\\infinity', '\\', 'int', 'lim', '$', '%', 'the'];
for (let k = 0; k < 800; k++) {
  let s = '';
  const n = 1 + Math.floor(random() * 9);
  for (let i = 0; i < n; i++) s += pick(slotWords);
  slots.push(s);
}
writeFixture('math-equation', { cases: slots.map((s) => [s, typedTex(s), dropUnusedSlots(s), equationTex(s), textToTex(s), texToText(s)]) });

// ----- layouts (once without the engine, once with it)
const layoutTexts = [
  '', '$x$', 'aa $b + c$ dd', 'costs \\$5', '$$\\frac{a}{b}$$', 'see $\\nope$', 'a $x$ b', 'a $\\dfrac{\\dfrac{1}{2}}{3}$ b', 'before $$x$$ after\n$$y$$\nlast', 'xx $a+b+c+d+e+f+g+h$ yy', '$a+b+c+d+e+f+g+h$', '$$\\sum_{i=0}^{n} \\frac{1}{i}$$',
  '\n$$x$$\n', '\n\n$$x$$\n\n', ' $$x$$ ', '$$x$$$$y$$', '$$x$$ $$y$$', 'a\n$$x$$\nb', '$$\n\\bad\n  x\n$$', '\\$\\$\\$', 'a\\$b c\\$d', 'longwordwithoutspaces$x$andmore\\$text 😀😀😀😀 é', 'a  b   $x$  ', '   ', '$x$ $y$ $z$ $x$ $y$ $z$', '$x$,$y$.', 'e\u0301e\u0301 $x$ \u0301a', '\\pi r^2\ntext\n\\hat x', '$\\rule{1em}{5em}$ and $\\rule[-3em]{1em}{1em}$',
  '$$\\begin{matrix}a\\\\b\\\\c\\end{matrix}$$ $q$', '$\\kern-3em x$ w', '$$\\bad$$ $\\worse$', '$~$', '$\\phantom{x}$', 'a $\\sqrt{x}$ b $\\int_0^1 x^2\\,dx$ c $\\frac{1}{2}$', ...collected.filter((s) => s.length < 260 && s.length > 3 && /\$.*\$|\\\\/.test(s)).slice(0, 120),
];
const pieces = ['word', 'a', 'longerword', '$x$', '$x^2$', '$\\frac{a}{b}$', '$$y$$', '$$\\int_0^1 f$$', '\\$', '\n', '\n', ' ', ' ', ' ', ' ', '  ', ',', '$\\nope$', '😀', '\\pi r', '\\(z\\)', '\\[w\\]', '$a+b+c+d+e$', 'é'];
for (let k = 0; k < 220; k++) {
  let s = '';
  const n = 2 + Math.floor(random() * 16);
  for (let i = 0; i < n; i++) s += pick(pieces);
  layoutTexts.push(s);
}
const layoutCases = () =>
  layoutTexts.flatMap((text, k) => {
    const widths = k < 34 ? [null, 0, 40, 100, 333, 1000] : [[null, 250, 600][k % 3], 150 + (k % 7) * 90];
    return widths.map((max, i) => {
      const shrink = (k + i) % 2 === 1;
      const l = layoutMath(parseMath(text), (t) => fixedMeasurer(t, 'sans'), max, shrink);
      return [
        text, max, shrink, l.lines, l.width, l.height, l.errors,
        l.rows.map((r) => [r.y, r.height, r.width, r.above, r.baseline, r.parts.map((q) => ('graphic' in q ? [q.x, q.width, q.scale, q.tex] : [q.x, q.width, q.text, q.error]))]),
      ];
    });
  });
const unloaded = layoutCases().filter((_, i) => i % 3 === 0);
await loadMath();
writeFixture('math-layout', { unloaded, loaded: layoutCases() });

// ----- typeset
const formulas = new Map();
const add = (tex, display) => formulas.set(`${display ? 'D' : 'I'}${tex}`, [tex, display]);
for (const s of collected) {
  for (const seg of parseMath(s)) if (seg.type === 'math') add(seg.tex, seg.display);
  // A step's "math", which the solver puts in an aligned block.
  if (s.includes('\\') && !s.includes('$') && s.length < 400) {
    add(s, true);
    add(`\\begin{aligned}${s}\\end{aligned}`, true);
  }
}
for (const tex of [
  'x', 'x^2', 'x_i^2', '', ' ', 'a+b=c', '\\alpha\\beta\\Gamma', raw`\frac{a}{b}`, raw`\dfrac{\dfrac{1}{2}}{3}`, raw`\sqrt{2}`, raw`\sqrt[3]{x+y}`, raw`\sum_{i=0}^{n} \frac{1}{i}`, raw`\int_0^{\infty} e^{-x^2}\,dx`, raw`\int_0^{\infinity} x\,dx`,
  raw`\iint\limits_D f\,dA`, raw`\oint_C`, raw`\prod_{k=1}^n k`, raw`\lim_{x \to 0} \frac{\sin x}{x}`, raw`\left( \frac{a}{b} \right)`, raw`\left\{ \begin{matrix} a \\ b \\ c \\ d \end{matrix} \right.`, raw`\left[\begin{array}{c|cc} 1 & 2 & 3 \\ \hline 4 & 5 & 6 \end{array}\right]`,
  raw`\begin{array}{|c:c|} \hline a & b \\ \hdashline c & d \\ \hline \end{array}`, raw`\begin{pmatrix} 1 & 2 \\ 3 & 4 \end{pmatrix}`, raw`\begin{vmatrix} a & b \\ c & d \end{vmatrix}`, raw`\begin{cases} x & x > 0 \\ -x & x \le 0 \end{cases}`, raw`\begin{aligned} 2x + 3 &= 11 \\ 2x &= 8 \\ x &= 4 \end{aligned}`,
  raw`\begin{align} a &= b \tag{1} \\ c &= d \nonumber \end{align}`, raw`x = 1 \tag*{(A)}`, raw`x \label{eq:1} = 2`, raw`\begin{CD} A @>f>> B \\ @VVV @VVgV \\ C @>>h> D \end{CD}`, raw`\overline{AB}`, raw`\underline{x}`, raw`\overbrace{a+b}^{n}`, raw`\underbrace{a+b}_{n}`, raw`\widehat{abc}`, raw`\vec{v}`, raw`\overrightarrow{AB}`,
  raw`\hat{x}\bar{x}\dot{x}\ddot{x}\tilde{x}`, raw`\mathbb{R}\mathcal{L}\mathfrak{g}\mathbf{v}\mathrm{d}\mathsf{T}\mathtt{t}`, raw`\boldsymbol{\alpha}+\boldsymbol{x}`, raw`\cancel{x}+\bcancel{y}+\xcancel{z}+\cancelto{0}{w}`, raw`\enclose{circle}{x}\enclose{roundedbox}{y}\enclose{longdiv}{12}\enclose{updiagonalstrike,downdiagonalstrike}{z}\enclose{box}{q}\enclose{actuarial}{n}\enclose{radical}{r}`,
  raw`\boxed{x = 4}`, raw`\fbox{text}`, raw`\color{red}{x}+\color{#00ff00}{y}`, raw`\color{Apricot}{x}`, raw`\textcolor{blue}{x}`, raw`\colorbox{yellow}{x}`, raw`\fcolorbox{red}{yellow}{x}`, raw`\color{url(#a)}{x}`, raw`\color{rgb(1,2,3)}{x}`, raw`\color[rgb]{1,0.5,0}{x}`, raw`\ce{H2O}`, raw`\ce{2H2 + O2 -> 2H2O}`, raw`\ce{^{227}_{90}Th+}`, raw`\ce{A <=>[a][b] B}`,
  raw`\ce{SO4^2- + Ba^2+ -> BaSO4 v}`, raw`\pu{123 kJ//mol}`, raw`\braket{\psi|\phi}`, raw`\Bra{\frac{a}{b}}`, raw`\Set{x | x > 0}`, raw`\centernot\implies`, raw`\not=`, raw`\degree\celsius\ohm\micro`, raw`\text{area of } A \text{ is $x$}`, raw`\text{caf\'e 漢字 😀}`, '漢字', raw`\text{été}`, 'é', '😀', raw`\text{\textbf{bold} \textit{it} \texttt{mono} \textsf{sans}}`,
  raw`\mathrm{漢}`, raw`\mathsf{漢}`, raw`\mathtt{漢}`, raw`\mathbf{漢}`, raw`\mathit{漢}`, raw`\upalpha\upbeta\Upgamma`, raw`\textdegree\texteuro`, raw`\operatorname{lcm}(a,b)`, raw`\operatorname*{argmax}_x`, raw`\sin\cos\tan\log\ln\exp`, raw`\binom{n}{k}`, raw`\genfrac[]{0pt}{0}{a}{b}`, raw`\cfrac{1}{1+\cfrac{1}{1+x}}`, raw`\substack{a \\ b}`,
  raw`\xrightarrow[\text{under}]{\text{over}}`, raw`\xleftrightarrow{abc}`, raw`\overset{!}{=}`, raw`\underset{x}{\max}`, raw`\stackrel{a}{b}`, raw`\big(\Big(\bigg(\Bigg(`, raw`\left|\frac{a}{b}\right|`, raw`\left\lfloor x \right\rfloor \left\lceil x \right\rceil`, raw`\left\langle \begin{matrix}a\\b\\c\\d\\e\end{matrix} \right\rangle`, raw`\left\uparrow \begin{matrix}a\\b\\c\\d\\e\end{matrix} \right\Downarrow`,
  raw`\rule{1em}{2em}`, raw`\rule[-1em]{1em}{2em}`, raw`a\kern2em b`, raw`a\kern-2em b`, raw`\phantom{x}y`, raw`\smash{\frac{a}{b}}`, raw`\raise1em x\lower1em y`, raw`\mathchoice{a}{b}{c}{d}`, raw`f'''(x)`, raw`f^{\prime\prime}`, raw`x\,y\;z\quad w\qquad v\!u`, raw`\ldots\cdots\vdots\ddots`, raw`\placeholder{}+\placeholder[a]{b}`, raw`\differentialD x \exponentialE^{\imaginaryI \pi}`, raw`\mleft(x\mright)`,
  raw`\rightleftharpoons\leftrightharpoons\hookrightarrow\mapsto\leadsto`, raw`\triangle\square\blacksquare\bigstar`, raw`\aleph\hbar\ell\Re\Im\wp\partial\nabla`, raw`\iiint\iiiint\idotsint`, raw`\varnothing\emptyset\complement`, raw`\therefore\because`, raw`\begin{gather} a \\ b+c \end{gather}`, raw`\begin{multline} a \\ b \\ c \end{multline}`, raw`\begin{smallmatrix} a & b \\ c & d \end{smallmatrix}`, raw`\begin{split} a &= b \\ &= c \end{split}`,
  raw`\begin{subarray}{l} a \\ b \end{subarray}`, raw`\displaystyle x`, raw`\textstyle\sum_a^b`, raw`\scriptstyle x`, raw`\large x`, raw`\Huge x \tiny y`, raw`\bf x`, raw`a \over b`, raw`a \atop b`, raw`a \choose b`, raw`\nope`, '{', '}', raw`\def\a{\a}\a`, raw`\href{https://example.com}{x}`, raw`\require{html}`, raw`\DeclareMathOperator{\a}{a}`, raw`\newcommand{\a}{a}`, raw`\left(`, raw`\right)`, '&', '%', '#', 'x^2^3', 'x_', raw`\frac{a}`, raw`\begin{matrix}`, raw`\begin{nope}x\end{nope}`, raw`\end{matrix}`,
  raw`\rule{100000em}{1em}`, raw`a\kern100000000em b`, raw`\sqrt{\sqrt{\sqrt{\sqrt{x}}}}`, 'x^{y^{z^{w}}}', raw`\hline`, raw`\unicode{x41}`, raw`\bbox[red]{x}`, raw`\verb|a|`, raw`\char65`, "a \\\\ b", raw`\\`, raw`\$5`, raw`5\%`, '$', raw`\text{a $x$ b}`, raw`\hbox{a}\mbox{b $c$}`, raw`\skew7\hat A`, raw`\underleftarrow{ab}\overleftrightarrow{ab}`, raw`\sideset{_a^b}{_c^d}\sum`, raw`\varinjlim\projlim`, raw`\mathring{A}`, raw`\acute a\grave a\check a\breve a`, raw`\dddot x\ddddot x`,
  `${'{'.repeat(60)}x${'}'.repeat(60)}`, `${'{'.repeat(900)}x${'}'.repeat(900)}`, `${'\\sqrt{'.repeat(60)}x${'}'.repeat(60)}`, 'x'.repeat(2001), 'x+'.repeat(300), raw`\left(\frac{1}{`.repeat(10) + 'x' + raw`}\right)`.repeat(10),
]) {
  add(tex, false);
  add(tex, true);
}
// Path data once; the numbers of every step of ordinary formulas, sums for the long ones.
const outlines = new Map();
const outline = (d) => {
  if (!outlines.has(d)) outlines.set(d, outlines.size);
  return outlines.get(d);
};
const opsOf = (g) =>
  g.ops.map((op) => [
    op.m, op.clips.map((c) => [...c.m, c.x, c.y, c.w, c.h]), op.fill,
    ...(op.type === 'text' ? [op.text, op.font] : [outline(op.d), op.stroke, op.strokeWidth, op.dash, op.cap]),
  ]);
const sumsOf = (g) => {
  const m = [0, 0, 0, 0, 0, 0];
  for (const op of g.ops) op.m.forEach((v, i) => (m[i] += v));
  return m;
};
const cases = [...formulas.values()].map(([tex, display]) => {
  const r = typeset(tex, display);
  if (r.graphic === undefined) return [tex, display, r.error];
  const g = r.graphic;
  return [tex, display, g.width, g.ascent, g.descent, g.ops.length, g.ops.length <= 24 ? opsOf(g) : sumsOf(g)];
});
writeFixture('math-typeset', { outlines: [...outlines.keys()], cases });
console.log(`${texts.length} texts, ${slots.length} equation texts, ${cases.length} formulas (${cases.filter((c) => c.length === 3).length} invalid), ${outlines.size} outlines`);

// ----- preview card, on a bare-bones DOM: the size of the drawing and the place of the card
class Node {
  style = {};
  hidden = false;
  children = [];
  setAttribute() {}
  append(...c) {
    this.children.push(...c);
  }
  replaceChildren(...c) {
    this.children = c;
  }
  getContext() {
    return null;
  }
}
globalThis.document = { createElement: () => new Node() };
globalThis.window = { devicePixelRatio: 2 };
const { createMathPreview } = await import('../../../../src/math/preview.ts');
const cards = [];
const style = { stroke: 'ink', fill: 'transparent', strokeWidth: 2, dash: 'solid', opacity: 0.5, fontSize: 40, fontFamily: 'sans', textAlign: 'center', arrowStart: 'none', arrowEnd: 'none' };
for (const text of ['plain', '$5', 'a $x$', 'a $x$  \n ', '$$\\sum_{i=0}^{n} \\frac{1}{i}$$', `$${'a+b+'.repeat(40)}c$`, 'see $\\nope$ $\\worse$ $\\bad$', 'word '.repeat(60) + '$x$', '$x$\n'.repeat(20), '\\$', '\\$ $x$', '\\pi r^2'])
  for (const type of ['text', 'note', 'rect'])
    for (const layer of [{ w: 1200, h: 800 }, { w: 300, h: 200 }, { w: 60, h: 90 }])
      for (const anchor of [{ left: 100, top: 100, bottom: 140 }, { left: -50, top: 700, bottom: 760 }, { left: 1190, top: 5, bottom: 795 }]) {
        const preview = createMathPreview();
        const [canvas, errors] = preview.element.children;
        // The card is its drawing plus a frame, and a line per error.
        Object.defineProperty(preview.element, 'offsetWidth', { get: () => parseFloat(canvas.style.width) + 22 });
        Object.defineProperty(preview.element, 'offsetHeight', { get: () => parseFloat(canvas.style.height) + 22 + 15 * errors.children.length });
        preview.update({ element: { id: 'e', type, x: 0, y: 0, w: 10, h: 10, rotation: 0, style, text }, value: text, anchor, layer, theme: 'light', images: null });
        cards.push([
          text, type, layer.w, layer.h, anchor.left, anchor.top, anchor.bottom,
          preview.element.hidden ? null : [parseFloat(canvas.style.width), parseFloat(canvas.style.height), errors.children.length, parseFloat(preview.element.style.left), parseFloat(preview.element.style.top)],
        ]);
      }
writeFixture('math-preview', { cards });
