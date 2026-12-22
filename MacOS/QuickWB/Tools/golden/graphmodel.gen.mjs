// graph/model.ts, tex.ts, fromtext.ts: what typed lines mean, how curves read, sliders, LaTeX.
import { cleanParam, curveError, curveFromLine, curveToLine, formatNumber, isParamName, newCurve, newParam, parseLine, parseNumber, plainMath, syncParams } from '../../../../src/graph/model.ts';
import { lineToTex } from '../../../../src/graph/tex.ts';
import { graphFromText } from '../../../../src/graph/fromtext.ts';
import { rng, writeFixture } from './lib.mjs';
import { num } from './graphlib.mjs';

const random = rng(4242);
const pick = (list) => list[Math.floor(random() * list.length)];

const LINES = `y = sin(x)
sin(x)
f(x) = x^2
v(t) = 3t + 2
x = y^2
x = 3
x^2 + y^2 = 9
y = x + y^2
r = 1 + cos(t)
r = 2θ
r(θ) = 2 sin θ
r(t)=t
(cos t, sin t)
x = cos t, y = sin t
x(t) = cos t, y(t) = sin t
y = cos t, x = sin t
(1, 2)
(a, 2b)
z = sin(x) cos(y)
sin(x) cos(y)
f(x, y) = x y
F(X,Y) = X Y
y = sin(
y > x
y ≥ x
y != x
y = x = 2
x^2 + y^2 + z^2 = 9
2 = 2
z = t
z = z x
(1, 2, 3)
y =
= x
y = a sin(b x) + pi e + tau
amp x
A x^2
y = 1/x
y = (x+1)/(x-1)
y = sqrt(x)
y = e^(-x^2)
y = a x^2 + b
y = 2pi x
y = |x - 2|
y = ||x|-2|
y = |x|sin x
x = t
x = x^2
x = sin(x)
y = y
y = t^2
y = x t
x + y = t
x*t = 3
x^2 = y
3x = y
x = y
y = x
sin x = y
z
x y = z
x + t = z
e(x) = x
g(y) = y^2
g(y) = x
h(x) = y
k(z) = 2
f(t,x) = t
(x, t)
(t, t^2) + 1
((1,2))
(1)(2)
(1,2)(3)
[1, 2]
(t,)
(,t)
()
(
)
,
=
x,y
x=1,y
sin(max(x,2))
min(x, y)
y = max(x, 2)
hypot(x,y) = 3
atan2(y,x)
y = log_2(x)
y = log2 x
y = x!
y = x^-1
y = -x^-a
y = +x
y = --x
y = 2^x^2
y = f x
y = abs(x)
y = sqrt x
y = asin(x)+arcsin x + acos x
y = sinh x
y = root(x, 3)
y = theta
y = alpha x + beta
y = 3.5x + .5
y = 3.x
y = x × 2 ÷ 3
y = x²
y == x
y ＝ x
y === x
y <= x
x < 3
x<=3<=y
hello there
y = q r s
$y = x^2$
$$y=\\frac{1}{x}$$
$$\\left(x+6\\right)^2+\\left(y+7\\right)^2=41$$
y=\\sin\\left(x\\right)
y=\\sqrt{x}
y=\\sqrt[3]{x}
y=\\frac{x+1}{x-1}
r=1+\\cos\\left(t\\right)
\\left(\\cos\\left(t\\right),\\sin\\left(t\\right)\\right)
y=2 \\pi x
y=a x^{2}+b
y=\\left|x\\right|
y = \\int x
y = {x}
y = sqrt{x}
y = abs {x}
y = \\operatorname{abs}{ x }
\\sqrt{\\sqrt{\\sqrt{x}}}
z = \\sin x \\cos y
x_1 = y
y = a_1 x
y = x # 2
y = x $ 2
é = x
y = 😀
   y   =   x   
Y = X^2
y = A x + a
y=ab
y = xy
y=sinx
y = pi
c
a b c d f g h i j k l
y = (x
y = x)
y = 1,5
((((x))))
y = 1e5 x
y = 1e5x^2/(3 - x)*(4)(x) 2
y=x^(1/2)^2
f(x)
g(x+1)
2(x)
x(2)
sin(x)(2)
sin(x)^2
sin^2 x
exp(x)
gamma(x)
\\gamma x
mu * x
y = x^sin(x)
y = -(x)
y = x-(-2)
y = a/b/c x
y = (1,2)
|x|+|y| = 4
|x| |y| = 4
|x,y|`.split('\n');
LINES.push('x+'.repeat(150), 'x'.repeat(301), '(('.repeat(40), `${'('.repeat(60)}x${')'.repeat(60)}`, 'y = ' + 'a'.repeat(40), '');
const TOKENS = ['x', 'y', 't', 'a', 'b', 'z', 'r', 'sin', 'cos', '2', '3.5', '+', '-', '*', '/', '^', '(', ')', ',', '=', '|', ' ', 'pi', 'e', 'sqrt', 'abs', 'x', '=', '\\frac', '{', '}', '\\sin', '\\left(', '\\right)', 'log', 'θ'];
for (let i = 0; i < 260; i++) LINES.push(Array.from({ length: 2 + Math.floor(random() * 9) }, () => pick(TOKENS)).join(random() < 0.5 ? '' : ' '));
const PIECES = ['x^2', 'sin(x)', 'a x', 'cos(t)', '(x+1)', 'y', '2', 'b', 'sqrt(x)', '|x|', 'e^x', 't', 'y^2', '1/x', 'ln x'];
for (let i = 0; i < 140; i++) {
  const side = () => Array.from({ length: 1 + Math.floor(random() * 3) }, () => pick(PIECES)).join(pick([' + ', ' - ', '*', ' ', '/']));
  LINES.push(pick([() => `y = ${side()}`, () => `x = ${side()}`, () => `r = ${side()}`, () => `z = ${side()}`, () => `${side()} = ${side()}`, () => `(${side()}, ${side()})`, () => side(), () => `${pick('fghk'.split(''))}(${pick(['x', 't', 'y', 'x,y'])}) = ${side()}`])());
}

const KNOWN = [[], ['amp', 'A'], ['a', 'b', 'x', 'sin']];
const lines = [...new Set(LINES)].map((s, i) => {
  const known = KNOWN[i % 3];
  const old = { kind: pick(['parametric', 'polar', 'function']), expr: 'x', expr2: '', tMin: 1, tMax: pick([1, 4]), color: '#123456', dashed: true, label: 'L' };
  const curve = curveFromLine(old, s, known);
  const p = parseLine(s, known);
  return {
    s, k: i % 3, p: p.ok ? [p.body.kind, p.body.expr, p.body.expr2, [...p.names]] : p.error, plain: plainMath(s), tex: lineToTex(s), old: [old.kind, old.tMin, old.tMax],
    c: [curve.kind, curve.expr, curve.expr2, curve.tMin, curve.tMax, curve.label], line: curveToLine(curve), ltex: lineToTex(curveToLine(curve)), err: curveError(curve, []),
  };
});

const stored = [];
for (const kind of ['function', 'function_of_y', 'parametric', 'polar', 'implicit', 'surface']) {
  for (const [expr, expr2] of [['x^2', ''], ['x^2 + y^2 - 9', ''], ['x^2 + y^2 = 25', ''], ['cos t', 'sin t'], ['r = 2', ''], ['x = cos t', 'y(t) = sin(t)'], ['', ''], ['  ', 'x'], ['y =', ''], ['z = x y', ''], ['y^2', ''], ['$$\\left(x+6\\right)^2+y^2=41$$', ''], ['((', ''], ['a t', 'b t']]) {
    const c = { kind, expr, expr2, tMin: 0, tMax: 0, color: 'ink', dashed: false, label: '' };
    const line = curveToLine(c);
    stored.push({ kind, expr, expr2, line, tex: lineToTex(line), err: curveError(c, [newParam('a')]) });
  }
}

const NAMES = ['x', 'y', 't', 'T', 'sin', 'e', 'E', 'pi', 'k', 'amp', 'Amp', 'a1', '', 'toolongnameforaslider', 'sixteenlettersab', 'log', 'constructor', 'é', 'inf', 'theta', 'thetas', 'ab', 'xx'];
const params = (names) => names.map((n, i) => ({ ...newParam(n), value: i + 0.5 }));
const f = (expr, kind = 'function') => ({ ...newCurve([]), kind, expr });
const syncs = [
  [[f('a x + b')], params(['a', 'c'])], [[f('a x + (')], params(['a', 'q'])], [[f('a b c d f g h i j k')], []], [[f('a b c d f g h i j k')], params(['k', 'z'])], [[f('amp x + a')], params(['amp'])], [[f('Ax + ax')], params(['A', 'a'])], [[], params(['a'])],
  [[f('b x'), f('a x'), f('b a c')], []], [[f('a x')], params(['a', 'a', 'x', 'sin'])], [[f('a x'), f('((')], params(['A', 'a', 'x', 'q'])], [[f('a x y = 1', 'implicit'), f('c x y', 'surface')], []], [[f('')], params(['a'])],
].map(([c, p]) => ({ c: c.map((x) => [x.kind, x.expr]), p: p.map((x) => [x.name, x.value]), r: syncParams(c, p).map((x) => [x.name, x.value, x.min, x.max, x.step]), err: c.map((x) => curveError(x, syncParams(c, p))) }));

const cleans = [[20, 5, -5, -1], [0, 0, 0, 0], [NaN, NaN, NaN, NaN], [1e12, -1e12, 5, 0.1], [3, 1, 5, 10], [3, 1, 5, 4], [3, 3, 3, 1], [-7, -5, 5, 0.1], [Infinity, 0, 1, Infinity], [1, -5, 5, 0.1]].map(([value, min, max, step]) => {
  const r = cleanParam({ name: 'a', value, min, max, step });
  return { p: [value, min, max, step].map(num), r: [r.value, r.min, r.max, r.step] };
});
const numbers = ['3', '-2.5', '2pi', '1/3', 'x', '1/0', '', 'e^2', '1e9', '1e9+1', '-1e10', '√2', '½', 'a', '0', '-0', '3 4', '1e-300'].map((s) => [s, parseNumber(s) === null ? null : num(parseNumber(s))]);
const formats = [0, -0, 1, 0.1 + 0.2, 1 / 3, -2.5, 1e6, 1234567, 1e21, 1.5e-7, 123456.5, NaN, Infinity, 5e-7, 0.000012345678].map((v) => [num(v), formatNumber(v)]);

const TEXTS = ['$$y=x^2$$', 'y = x^{2}', '$$y=\\frac{1}{x}$$', '$$y=\\frac12$$', '$$x^2+y^2=9$$', '$$r=1+\\cos t$$', '$$y=\\sqrt{x}$$', '$$f(x)=3x^2$$', '$$3x^2+1$$', '$$y=\\exponentialE^{x}$$', '$$y=ax^2+b$$', 'y = x\ny = 2x\nhello there', '', '$$\\int \\placeholder{}\\,d\\placeholder{}$$', '$$y=\\placeholder{}$$', 'x < 3',
  'y = □', 'hello', 'hello = there', '\\displaystyle y = x\r\n  z = x y  ', '\\displaystylex', 'y=\\mleft(x\\mright)', 'y = \\imaginaryI x', Array.from({ length: 12 }, (_, i) => `y = ${i + 1}x + a`).join('\n'), 'x\n\n5\ny=(', '(cos t, sin t)\nr = 2'].map((s) => {
  const g = graphFromText(s);
  return { s, r: g && { c: g.curves.map((c) => [c.kind, c.expr, c.expr2, c.tMin, c.tMax, c.color]), p: g.params.map((p) => p.name), w: g.window, t: g.title, yaw: g.yaw } };
});

writeFixture('graphmodel', { known: KNOWN, lines, stored, names: NAMES.map((n) => [n, isParamName(n)]), syncs, cleans, numbers, formats, texts: TEXTS, colors: Array.from({ length: 12 }, (_, i) => newCurve(Array.from({ length: i }, (_, k) => ({ color: ['#1c7ed6', '#e03131', '#2f9e44', '#9c36b5', '#f08c00', '#0c8599', '#d6336c', 'ink'][k % 8] }))).color) });
