// solve/expr.ts: values, variables, normalized source and errors of many expressions.
import { compileExpr, ExprError, normalizeExpr, splitEquation, stripAssignment } from '../../../../src/solve/expr.ts';
import { rng, writeFixture } from './lib.mjs';
import { num, nums } from './graphlib.mjs';

const random = rng(20261221);
const pick = (list) => list[Math.floor(random() * list.length)];

const FIXED = `12|1.5|.5|2.|1e3|1e-3|2.5E4|2e+2|2e|2ex|1e-x|1e3x|ex|1e999|1e-400|0.1+0.2|123456789012345678901234567890
-x^2|2^-x|-2^-2|--x|2 - -x|2*-x|2^3^2|2**3**2|(2^3)^2|1/2x|6/2(1+2)|2x^2|1 + 2x|x^2y|2^x y|8 - 2 - 1|8/4/2|(x+1)(x-1)|x(x+1)|2(x+1)|x y|2 sin(x)
sin(x)cos(x)|[x+1]{x-1}|x2|2 3|(x+1)2|1.5.2|3!|(x)!|x!^2|2^3!|-3!|0!|3!!|170!|171!|2.5!|(-1)!|x!|y!|xsin(x)|pix|xpi|2pi|xy|xyx|sinxcosx|exp(x)|xexp(x)|max(x, 2)
tan(t)|ttan(t)|tant|cost|expi|SIN(X) + Pi|X + 1|2t|e|tau|phi|inf|-infinity|e + pi|foo(x)|2 + xq|q|constructor|__proto__|toString|window|eval|constructor(1)
sec(x)|csc(x)|cot(x)|asin(x)|arccos(x)|arctan(x)|atan2(x, 2)|arctan2(y, x)|atan2(y,x)|sinh(x)|cosh(x)|tanh(x)|sech x|csch x|coth x|asinh(x)|arcsinh x|acosh(x + 1)|arccosh x|atanh(x)|arctanh(x)|asec x|acsc x|acot x
sqrt(x)|cbrt(x)|abs(-x)|ln(x)|log(x)|log(8, 2)|log(x, y)|log2(8)|log2 x|log10(1000)|log10 x|floor(-x)|ceil(x)|round(x)|round(2.5)|round(-2.5)|round(0.49999999999999994)|round(-0.2)|sign(-x)|sgn(x)
min(3, x, 2)|max(3, x, 2)|min(x)|min(x,y,t,a)|max(x,y,t,a)|min(sin x, cos x)|max(0,-0)|min(0/0,1)|pow(2, 10)|pow(x,y)|pow(e,x)|hypot(3, 4)|hypot(1, 2, 2)|hypot(-x)|hypot(x,y,t)|hypot(-x,y)
root(-8, 3)|root(16, 4)|root(-16, 4)|root(2, 0)|root(x,3)|root(x,-3)|root(x,2.5)|root(x,inf)|cbrt(-27)|(-8)^(1/3)|mod(-1, 3)|mod(1, -3)|mod(7, 3)|mod(1, 0)|mod(x,2)|mod(x,y)|mod(inf,2)
sin x|sin 2x|sin x^2|sin -x|sin +x|sin x - 1|sin x cos x|ln ln x|sqrt 2x|sin(x)^2|sin(x)x|sin^2(x)|sin^2 x|sin^2(x) + cos^2(x)|sin^-1(x)|tan^(-1) x|sin^[-1] x|sin^(-1](x)|ln^2(x)|ln^-1(x)|sin^-2(x)|sinh^-1 x|cot^-1 x|sin^x(y)
log2(8)|log2x|log2 8|log10x|xlog2(x)|log2|log 2x|log25|log2.5|log100|log2 .5|log2.|log10 (x)|log22|log 10|atan2(1, 1)|atan 2|atan2|arctan2 (1,2)
1 + sin(x, 2)|atan2(x)|log(1, 2, 3)|mod x|min()|2 + sin|sin * 2|hypot()|root(x)|pow(1,2,3)
|x - 5||-x|`.split('\n').slice(0, -1).flatMap((l) => l.split('|'));

const BARS = [
  '|x - 5|', '|-x|', '-|x|', '|x| + |x - 5|', '2|x - 5|', '|x - 5|x', '|x - 5|^2', '|(x - 5)|', '(|x - 5| + 1)|x - 4|', 'sin|x|', '|sin x|',
  '||x| - 5|', '|1 - |x - 5||', '||x - 5| - |x||', '|2|x| - 9|', '|x + 1', '(|x)|', '|x|y|z|', '|x|y|t|', '|x|2|y|', '|x|y|', '||', '|||', '||||', '|x||y|',
  '|x|y|t|a|x|', '2|x|3', '|x y|x|y|', '|2|x|y - |t||', '|a|x|+|y|t|', '|'.repeat(9), '|x'.repeat(20), `${'|x'.repeat(40)}|`, `|${'x|y|'.repeat(18)}`,
];
const ERRORS = [
  '', '   ', '(x + 1', 'x + 1)', '(x + 1]', '()', 'x +', '2 * / 3', 'x ^', '(1, 2)', 'x = 3', 'x ≤ 3', 'x # 3', 'x²x +', '.', '..', '1..2', 'x,y', ',', '!', '*x', '/x', '^2', 'x^^2', '((x)',
  '[x)', '{x', 'sin(', 'sin(x', 'sin(x,', 'sin(x,)', 'max(,x)', 'x!!', '!x', 'x<2', 'x>2', 'x & y', 'x 😀', '😀', 'é', 'x\\', '1'.repeat(501), '1'.repeat(100000), `${'x+'.repeat(249)}x`,
  `${'x+'.repeat(250)}x`, `${'('.repeat(100)}x${')'.repeat(100)}`, `${'('.repeat(101)}x${')'.repeat(101)}`, `${'-'.repeat(99)}x`, `${'-'.repeat(300)}x`, `${'2^'.repeat(200)}x`, `${'sin '.repeat(120)}x`,
  `${'x*'.repeat(200)}1`, 'x'.repeat(500), 'xy'.repeat(100), 'sin^', 'sin^2', 'sin^(', 'sin^-', 'log_', 'log2(', 'foo', 'sinq', 'qsin', 'xqx', 'piq', 'exq', 'inft', 'infinit', 'sqrtx', 'sqrt', 'abs', 'x sin',
];
const TYPOGRAPHIC = [
  '2×x', '2·x ⋅ 3 ∙ 4', '6÷x ∕ 2', '5−x – 1 — 2', '2π', 'πx', 'xπ', '-∞', 'x²', 'x⁻¹', 'x¹⁰', '2x³ − x² + 1', 'x²y³', 'e⁻ˣ', 'sin²x + cos²x', 'sin⁻¹(x)', '√x', '√(x+1)', '2√x', 'x√x', '√2', '∛x', 'θ', '2cos(theta)', '2θ',
  'sinθ', 'cos(3Theta)', '\\theta^2', '２＋ｘ', 'ｍａｘ（ｘ，５）＊２', '  x\u00a0+\u20091\u200b  ', '$x^2$', '`x + 1`', 'x   +\n\t1', '½x', '2½', 'x½', '2 ½', '⌊x⌋ + ⌈x⌉', 'log₂ x', 'log₁₀(x)', 'LOG₂x', 'x₁ + x_2 + x_{12}', 'log₃ x', 'xₙ',
  '\\frac{1}{x}', '\\frac{x+1}{x-1}', '\\frac{\\frac{1}{2}}{x}', '\\dfrac12 x', '1 + \\frac{1}{1 + \\frac{1}{x}}', '\\sqrt{x+1}', '\\sqrt[3]{x}', '\\sqrt [ 3 ] {x}', '\\sqrt[3]x', '\\sqrt[3]', '\\sqrt[\\frac12]{x}', '\\sqrt[3]{\\sqrt[4]{x}}',
  '2 \\cdot x \\times 3 \\div 2', '\\left(x+1\\right)^{2}', '\\left|x - 5\\right|', 'x^{2}', 'e^{-x}', '\\sin x', '\\sin^2 x + \\cos^2 x', '2\\pi x', '\\ln(x) \\, + \\quad \\operatorname{sgn}(x)', 'x\\,\\;\\:\\!\\ ',
  '\\log_2 x', '\\log_{10}(x)', '\\log_e x', '\\log_{ e } x', '\\log_25', 'log_2(x)', 'LOG_10 x', '\\lfloor x \\rfloor', '\\lceil x\\rceil', '\\infty', '\\int x', 'x \\le 2', '\\bigl(x\\bigr)', '\\Bigg|x\\Bigg|', '\\left.x\\right|', '\\leftarrow x',
  '\\mathrm{sin}(x)', '\\text{ cos }x', '\\operatorname*{max}(x,y)', '\\tfrac{x}{2}', '\\cfrac{x}{2}', '\\frac', '\\frac{1}', '\\frac{1}{', '\\sqrt[3', '{{{', '\\', '_', '^', '\\left', '⁽', '√', '₂', '\\frac'.repeat(200), '\\frac12\\frac34', '\\frac\\pi2',
  '\\frac x y', '\\frac{x}y^2', 'x_{a}_{b}y', 'x_ay', '_x', 'x__2', '\\qquad x', '\\quadx', 'a\\\\b', '\\varphi x', '\\vartheta', '\\lvert x\\rvert', 'thetatheta', 'xthetax', 'THETA+1', '⁾⁽', 'x⁺²', 'xⁿ', 'xʸ', '√√x', '√π', 'π2', '2π2', 'ππ', '∞∞', '⌊x⌋²',
  'x∣y∣', '2‑x', 'x⁄y', 'x•y', 'x∗y', '¼+¾', '1½½', '１．５ｘ', 'x\u2061(2)', 'sin\u2061x', '\uff5bx\uff5d', '\ufeffx', 'x\u3000y', 'x\u2028+1', '\u00adx',
];

// Random well-formed expressions, printed in various styles.
const FN1 = ['sin', 'cos', 'tan', 'exp', 'ln', 'sqrt', 'cbrt', 'abs', 'floor', 'ceil', 'round', 'sinh', 'cosh', 'tanh', 'atan', 'asin', 'acos', 'log', 'log2', 'log10', 'sign', 'asinh', 'sech', 'acot', 'atanh', 'acosh'];
const FN2 = ['atan2', 'mod', 'pow', 'root', 'min', 'max', 'hypot', 'log'];
function tree(depth) {
  const r = random();
  if (depth <= 0 || r < 0.22) return random() < 0.55 ? pick(['x', 'y', 't', 'a', 'x', 'X']) : pick(['2', '3', '0.5', '1.25', '10', 'pi', 'e', '7', '.1', '1e-2', 'tau']);
  if (r < 0.62) return `${tree(depth - 1)}${pick(['+', '-', '*', '/', ' + ', ' - ', ' * ', '^', '^', '**', ' '])}${tree(depth - 1)}`;
  if (r < 0.74) return `(${tree(depth - 1)})`;
  if (r < 0.88) return `${pick(FN1)}${random() < 0.7 ? `(${tree(depth - 1)})` : ` ${tree(0)}`}`;
  if (r < 0.93) return `${pick(FN2)}(${tree(depth - 1)}, ${tree(depth - 2)})`;
  if (r < 0.96) return `|${tree(depth - 1)}|`;
  if (r < 0.98) return `-${tree(depth - 1)}`;
  return `${tree(depth - 1)}!`;
}
const randoms = Array.from({ length: 420 }, () => tree(4)).filter((s) => s.length < 130);
// ... and damaged ones, for the errors.
const damaged = Array.from({ length: 260 }, () => {
  const s = tree(3);
  const at = Math.floor(random() * (s.length + 1));
  const r = random();
  if (r < 0.4) return s.slice(0, at) + s.slice(at + 1);
  return s.slice(0, at) + pick(['(', ')', '|', ',', '=', '#', 'q', '^', '!', ' ', '2', '[', ']', '*', '_', '²', '\\', 'sin', 'b']) + s.slice(at + (r < 0.7 ? 1 : 0));
}).filter((s) => s.length < 130);

const NAMES = ['x', 'y', 't', 'a', 'b'];
const INPUTS = [
  [-3.7, 2, 0.5, 1.5, 1], [-1, -1, 1, 0, 1], [0, 0, 0, 0, 0], [0.3, 0.7, -0.2, 2, -1], [1, 3, 3.14159, -2, 2], [2.5, -0.5, 100, 4, 3], [12345.678, 1e-9, -7, 0.1, 9],
  [Infinity, 1, 1, 1, 1], [NaN, 2, 2, 2, 2],
];
const cases = [...new Set([...FIXED, ...BARS, ...ERRORS, ...TYPOGRAPHIC, ...randoms, ...damaged])].map((s) => {
  const out = { s, norm: normalizeExpr(s) };
  if (out.norm.length > 1000) out.norm = null;
  try {
    const c = compileExpr(s, NAMES);
    out.vars = [...c.variables];
    out.v = INPUTS.map((row) => num(c.evaluate(Object.fromEntries(NAMES.map((n, i) => [n, row[i]])))));
    out.missing = num(c.evaluate({ x: 1.5 }));
  } catch (err) {
    if (!(err instanceof ExprError)) throw err;
    out.error = err.message;
    out.at = err.position;
  }
  return out;
});

const EQUATIONS = ['x^2 + y^2 = 25', 'y==2x', 'x² ＝ y', 'x + y', 'a = b = c', '= 2', 'y =', '', 'y <= 2x', 'y >= 2x', 'y != 2x', 'f(x = 1)', 'y=x', ' y = (x=1) ', '\\frac{y}{2} = x', ')=1', 'a===b', 'x_1 = 2'];
const TARGETS = [['y', 'f(x)'], ['r', 'r(θ)'], ['x', 'x(t)'], [], ['z', 'z(x,y)', 'f(x,y)']];
const ASSIGN = ['y = x^2', 'f(x) = 2x', 'F ( X )=2x', 'r = 2cos(t)', 'r(θ) = 2', 'y = y = x', 'x²', 'x^2 + y = 3', 'g(x) = 2x', 'y =', 'y <= x', 'y = x', 'x(t) = 3', 'z(x, y) = x y', 'f(x,y)=1', '=', 'y==3', '\\left(y\\right)=2'];

writeFixture('graphexpr', {
  names: NAMES,
  inputs: INPUTS.map(nums),
  cases,
  split: EQUATIONS.map((s) => ({ s, r: splitEquation(s) })),
  strip: ASSIGN.flatMap((s) => TARGETS.map((t) => ({ s, t, r: stripAssignment(s, t) }))),
  allowed: [
    ['2t', ['T']], ['e + pi', ['e', 'pi']], ['min(m, i, n)', ['m', 'i', 'n']], ['amp x', ['amp', 'x']], ['ampx', ['a', 'm', 'p', 'x']], ['x', ['__proto__', 'x', 'a1', '']], ['Aa', ['A', 'a']], ['aA', ['a', 'A']], ['constructor+1', ['constructor']], ['x', []],
  ].map(([s, a]) => {
    try {
      const c = compileExpr(s, a);
      return { s, a, vars: [...c.variables], v: num(c.evaluate(Object.fromEntries(a.map((n, i) => [n, i + 2])))) };
    } catch (err) {
      return { s, a, error: err.message, at: err.position };
    }
  }),
});
