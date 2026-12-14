import { describe, expect, it } from 'vitest';
import { compileExpr, ExprError, normalizeExpr, splitEquation, stripAssignment } from '../src/solve/expr';

/** Evaluate `source` with the given variables (which are also the allowed names). */
function calc(source: string, vars: Record<string, number> = { x: 3 }): number {
  return compileExpr(source, Object.keys(vars)).evaluate(vars);
}

function errorOf(source: string, allowed?: string[]): ExprError {
  try {
    compileExpr(source, allowed);
  } catch (err) {
    if (err instanceof ExprError) return err;
    throw err;
  }
  throw new Error(`expected "${source}" not to compile`);
}

describe('numbers', () => {
  it('reads integers, decimals and exponents', () => {
    expect(calc('12')).toBe(12);
    expect(calc('1.5')).toBe(1.5);
    expect(calc('.5')).toBe(0.5);
    expect(calc('2.')).toBe(2);
    expect(calc('1e3')).toBe(1000);
    expect(calc('1e-3')).toBe(0.001);
    expect(calc('2.5E4')).toBe(25000);
    expect(calc('2e+2')).toBe(200);
  });

  it('only takes "e" as an exponent when digits follow', () => {
    expect(calc('2e')).toBe(2 * Math.E);
    expect(calc('2ex')).toBeCloseTo(2 * Math.E * 3, 12);
    expect(calc('1e-x')).toBeCloseTo(Math.E - 3, 12);
    expect(calc('1e3x')).toBe(3000);
    expect(calc('ex')).toBeCloseTo(Math.E * 3, 12);
  });
});

describe('precedence and associativity', () => {
  it('binds unary minus looser than ^ and lets it follow ^', () => {
    expect(calc('-x^2')).toBe(-9);
    expect(calc('2^-x')).toBe(0.125);
    expect(calc('-2^-2')).toBe(-0.25);
    expect(calc('--x')).toBe(3);
    expect(calc('2 - -x')).toBe(5);
    expect(calc('2*-x')).toBe(-6);
  });

  it('makes ^ right-associative and ** a synonym', () => {
    expect(calc('2^3^2')).toBe(512);
    expect(calc('2**3**2')).toBe(512);
    expect(calc('(2^3)^2')).toBe(64);
  });

  it('gives implicit multiplication the precedence of * and /, left to right', () => {
    expect(calc('1/2x')).toBe(1.5);
    expect(calc('6/2(1+2)')).toBe(9);
    expect(calc('2x^2')).toBe(18);
    expect(calc('1 + 2x')).toBe(7);
    expect(calc('x^2y', { x: 3, y: 2 })).toBe(18);
    expect(calc('2^x y', { x: 3, y: 5 })).toBe(40);
    expect(calc('8 - 2 - 1')).toBe(5);
    expect(calc('8/4/2')).toBe(1);
  });

  it('multiplies adjacent groups, variables and calls', () => {
    expect(calc('(x+1)(x-1)')).toBe(8);
    expect(calc('x(x+1)')).toBe(12);
    expect(calc('2(x+1)')).toBe(8);
    expect(calc('x y', { x: 3, y: 4 })).toBe(12);
    expect(calc('2 sin(x)')).toBeCloseTo(2 * Math.sin(3), 12);
    expect(calc('sin(x)cos(x)')).toBeCloseTo(Math.sin(3) * Math.cos(3), 12);
    expect(calc('[x+1]{x-1}')).toBe(8);
  });

  it('never takes a number as the right operand of an implicit product', () => {
    expect(errorOf('x2')).toMatchObject({ message: 'Missing operator', position: 1 });
    expect(errorOf('2 3').position).toBe(2);
    expect(errorOf('(x+1)2').position).toBe(5);
    expect(errorOf('1.5.2').position).toBe(3);
  });

  it('applies postfix ! tighter than ^', () => {
    expect(calc('3!')).toBe(6);
    expect(calc('(x)!')).toBe(6);
    expect(calc('x!^2')).toBe(36);
    expect(calc('2^3!')).toBe(64);
    expect(calc('-3!')).toBe(-6);
    expect(calc('0!')).toBe(1);
    expect(calc('3!!')).toBe(720);
    expect(calc('170!')).toBeGreaterThan(7e306);
    expect(calc('171!')).toBeNaN();
    expect(calc('2.5!')).toBeNaN();
    expect(calc('(-1)!')).toBeNaN();
  });
});

describe('names', () => {
  it('splits a run of letters into the longest known names', () => {
    expect(calc('xsin(x)')).toBeCloseTo(3 * Math.sin(3), 12);
    expect(calc('pix')).toBeCloseTo(Math.PI * 3, 12);
    expect(calc('xpi')).toBeCloseTo(Math.PI * 3, 12);
    expect(calc('2pi')).toBeCloseTo(2 * Math.PI, 12);
    expect(calc('xy', { x: 3, y: 4 })).toBe(12);
    expect(calc('xyx', { x: 3, y: 4 })).toBe(36);
    expect(calc('sinxcosx')).toBeCloseTo(Math.sin(3) * Math.cos(3), 12);
  });

  it('prefers a function name to a product of its letters', () => {
    expect(calc('exp(x)')).toBeCloseTo(Math.exp(3), 12);
    expect(calc('xexp(x)')).toBeCloseTo(3 * Math.exp(3), 10);
    expect(calc('max(x, 2)')).toBe(3);
    expect(calc('tan(t)', { t: 1 })).toBeCloseTo(Math.tan(1), 12);
    expect(calc('ttan(t)', { t: 2 })).toBeCloseTo(2 * Math.tan(2), 12);
    expect(calc('tant', { t: 1 })).toBeCloseTo(Math.tan(1), 12);
    expect(calc('cost', { t: 1 })).toBeCloseTo(Math.cos(1), 12);
    // Even when every letter is a variable.
    expect(calc('min(m, i, n)', { m: 5, i: 2, n: 7 })).toBe(2);
  });

  it('backs off to shorter names when the longest leaves a rest that is no name', () => {
    // "exp" + "i" is not a split; "e" "x" "pi" is.
    expect(calc('expi')).toBeCloseTo(Math.E * 3 * Math.PI, 10);
  });

  it('is case-insensitive and reports the variables that occur', () => {
    expect(calc('SIN(X) + Pi')).toBeCloseTo(Math.sin(3) + Math.PI, 12);
    const compiled = compileExpr('X + 1', ['x', 'y']);
    expect([...compiled.variables]).toEqual(['x']);
    expect(compiled.evaluate({ x: 2, y: 100 })).toBe(3);
    expect(compileExpr('2pi', ['x']).variables.size).toBe(0);
    // The name is looked up as the caller spells it.
    expect(compileExpr('2t', ['T']).evaluate({ T: 4 })).toBe(8);
  });

  it('knows the constants, and never lets a variable shadow one', () => {
    expect(calc('e')).toBe(Math.E);
    expect(calc('tau')).toBe(2 * Math.PI);
    expect(calc('phi')).toBeCloseTo(1.618033988749895, 12);
    expect(calc('inf')).toBe(Infinity);
    expect(calc('-infinity')).toBe(-Infinity);
    const compiled = compileExpr('e + pi', ['e', 'pi']);
    expect(compiled.evaluate({ e: 100, pi: 100 })).toBe(Math.E + Math.PI);
    expect(compiled.variables.size).toBe(0);
  });

  it('rejects unknown names where they start', () => {
    expect(errorOf('foo(x)')).toMatchObject({ message: 'Unknown name "foo"', position: 0 });
    expect(errorOf('2 + xq')).toMatchObject({ message: 'Unknown name "q"', position: 5 });
    expect(errorOf('y')).toMatchObject({ message: 'Unknown name "y"', position: 0 });
    expect(errorOf('x', ['t']).position).toBe(0);
  });

  it('has no way to reach object internals', () => {
    for (const name of ['constructor', '__proto__', 'toString', 'window', 'eval']) {
      expect(() => compileExpr(name)).toThrow(ExprError);
      expect(() => compileExpr(`${name}(1)`)).toThrow(ExprError);
    }
    // An allowed variable that happens to be an inherited property is still just a missing number.
    expect(compileExpr('constructor + 1', ['constructor']).evaluate({})).toBeNaN();
    expect(compileExpr('x', ['__proto__', 'x', 'a1', '']).evaluate({ x: 2 })).toBe(2);
  });
});

describe('functions', () => {
  it('evaluates the documented set', () => {
    const x = 0.4;
    const cases: Array<[string, number]> = [
      ['sin(x)', Math.sin(x)], ['cos(x)', Math.cos(x)], ['tan(x)', Math.tan(x)],
      ['sec(x)', 1 / Math.cos(x)], ['csc(x)', 1 / Math.sin(x)], ['cot(x)', 1 / Math.tan(x)],
      ['asin(x)', Math.asin(x)], ['arccos(x)', Math.acos(x)], ['arctan(x)', Math.atan(x)],
      ['atan2(x, 2)', Math.atan2(x, 2)],
      ['sinh(x)', Math.sinh(x)], ['cosh(x)', Math.cosh(x)], ['tanh(x)', Math.tanh(x)],
      ['asinh(x)', Math.asinh(x)], ['acosh(x + 1)', Math.acosh(1.4)], ['atanh(x)', Math.atanh(x)],
      ['sqrt(x)', Math.sqrt(x)], ['cbrt(x)', Math.cbrt(x)], ['abs(-x)', x], ['exp(x)', Math.exp(x)],
      ['ln(x)', Math.log(x)], ['log(x)', Math.log10(x)], ['log(8, 2)', 3], ['log2(8)', 3], ['log10(1000)', 3],
      ['floor(-x)', -1], ['ceil(x)', 1], ['round(x)', 0], ['round(2.5)', 3], ['sign(-x)', -1], ['sgn(x)', 1],
      ['min(3, x, 2)', x], ['max(3, x, 2)', 3], ['min(x)', x], ['pow(2, 10)', 1024],
      ['hypot(3, 4)', 5], ['hypot(1, 2, 2)', 3], ['hypot(-x)', x],
    ];
    for (const [source, expected] of cases) expect(calc(source, { x }), source).toBeCloseTo(expected, 12);
  });

  it('gives real odd roots and a modulo with the sign of the divisor', () => {
    expect(calc('root(-8, 3)')).toBeCloseTo(-2, 12);
    expect(calc('root(16, 4)')).toBeCloseTo(2, 12);
    expect(calc('root(-16, 4)')).toBeNaN();
    expect(calc('root(2, 0)')).toBeNaN();
    expect(calc('cbrt(-27)')).toBeCloseTo(-3, 12);
    expect(calc('(-8)^(1/3)')).toBeNaN();
    expect(calc('mod(-1, 3)')).toBe(2);
    expect(calc('mod(1, -3)')).toBe(-2);
    expect(calc('mod(7, 3)')).toBe(1);
    expect(calc('mod(1, 0)')).toBeNaN();
  });

  it('takes one bare operand at power level', () => {
    expect(calc('sin x')).toBeCloseTo(Math.sin(3), 12);
    expect(calc('sin 2x')).toBeCloseTo(Math.sin(2) * 3, 12);
    expect(calc('sin x^2')).toBeCloseTo(Math.sin(9), 12);
    expect(calc('sin -x')).toBeCloseTo(Math.sin(-3), 12);
    expect(calc('sin x - 1')).toBeCloseTo(Math.sin(3) - 1, 12);
    expect(calc('sin x cos x')).toBeCloseTo(Math.sin(3) * Math.cos(3), 12);
    expect(calc('ln ln x')).toBeCloseTo(Math.log(Math.log(3)), 12);
    expect(calc('sqrt 2x')).toBeCloseTo(Math.SQRT2 * 3, 12);
    // With parentheses the call ends at the closing one.
    expect(calc('sin(x)^2')).toBeCloseTo(Math.sin(3) ** 2, 12);
    expect(calc('sin(x)x')).toBeCloseTo(Math.sin(3) * 3, 12);
  });

  it('reads a power on the function name', () => {
    expect(calc('sin^2(x)')).toBeCloseTo(Math.sin(3) ** 2, 12);
    expect(calc('sin^2 x')).toBeCloseTo(Math.sin(3) ** 2, 12);
    expect(calc('sin^2(x) + cos^2(x)')).toBeCloseTo(1, 12);
    expect(calc('sin^-1(x)', { x: 0.5 })).toBeCloseTo(Math.asin(0.5), 12);
    expect(calc('tan^(-1) x', { x: 0.5 })).toBeCloseTo(Math.atan(0.5), 12);
    expect(calc('ln^2(x)')).toBeCloseTo(Math.log(3) ** 2, 12);
  });

  it('tells log2 / log10 / atan2 from log of a number', () => {
    expect(calc('log2(8)')).toBe(3);
    expect(calc('log2x', { x: 8 })).toBe(3);
    expect(calc('log2 8')).toBe(3);
    expect(calc('log10x', { x: 100 })).toBe(2);
    expect(calc('xlog2(x)', { x: 8 })).toBe(24);
    expect(calc('log2')).toBeCloseTo(Math.log10(2), 12);
    expect(calc('log 2x')).toBeCloseTo(Math.log10(2) * 3, 12);
    expect(calc('log25')).toBeCloseTo(Math.log10(25), 12);
    expect(calc('log2.5')).toBeCloseTo(Math.log10(2.5), 12);
    expect(calc('log100')).toBe(2);
    expect(calc('atan2(1, 1)')).toBeCloseTo(Math.PI / 4, 12);
    expect(calc('atan 2')).toBeCloseTo(Math.atan(2), 12);
  });

  it('rejects a wrong number of arguments at the function name', () => {
    expect(errorOf('1 + sin(x, 2)')).toMatchObject({ message: 'sin() takes 1 argument', position: 4 });
    expect(errorOf('atan2(x)').message).toBe('atan2() takes 2 arguments');
    expect(errorOf('log(1, 2, 3)').message).toBe('log() takes 1 or 2 arguments');
    expect(errorOf('mod x').message).toBe('mod() takes 2 arguments');
    expect(errorOf('min()')).toMatchObject({ message: 'min() needs an argument', position: 4 });
    expect(errorOf('2 + sin')).toMatchObject({ message: 'sin() needs an argument', position: 7 });
    expect(errorOf('sin * 2').position).toBe(4);
  });
});

describe('absolute value bars', () => {
  it('opens on a leading bar and closes on the next one at the same nesting', () => {
    expect(calc('|x - 5|')).toBe(2);
    expect(calc('|-x|')).toBe(3);
    expect(calc('-|x|')).toBe(-3);
    expect(calc('|x| + |x - 5|')).toBe(5);
    expect(calc('2|x - 5|')).toBe(4);
    expect(calc('|x - 5|x')).toBe(6);
    expect(calc('|x - 5|^2')).toBe(4);
    expect(calc('|(x - 5)|')).toBe(2);
    expect(calc('(|x - 5| + 1)|x - 4|')).toBe(3);
    expect(calc('sin|x|', { x: -1 })).toBeCloseTo(Math.sin(1), 12);
    expect(calc('|sin x|', { x: -1 })).toBeCloseTo(Math.sin(1), 12);
  });

  it('handles nested bars', () => {
    expect(calc('||x| - 5|')).toBe(2);
    expect(calc('|1 - |x - 5||')).toBe(1);
    expect(calc('||x - 5| - |x||')).toBe(1);
    // Only parses when the second bar opens an inner |x|.
    expect(calc('|2|x| - 9|')).toBe(3);
  });

  it('reports an unclosed bar', () => {
    expect(errorOf('|x + 1')).toMatchObject({ message: 'Missing closing "|"', position: 6 });
    expect(() => compileExpr('(|x)|')).toThrow(ExprError);
  });
});

describe('errors', () => {
  it('gives a position in the normalized source', () => {
    expect(errorOf('')).toMatchObject({ message: 'Empty expression', position: 0 });
    expect(errorOf('   ').message).toBe('Empty expression');
    expect(errorOf('(x + 1')).toMatchObject({ message: 'Missing closing ")"', position: 6 });
    expect(errorOf('x + 1)')).toMatchObject({ message: 'Unexpected ")"', position: 5 });
    expect(errorOf('(x + 1]')).toMatchObject({ message: 'Expected ")" but found "]"', position: 6 });
    expect(errorOf('()').position).toBe(1);
    expect(errorOf('x +')).toMatchObject({ message: 'Unexpected end of expression', position: 3 });
    expect(errorOf('2 * / 3').position).toBe(4);
    expect(errorOf('x ^').position).toBe(3);
    expect(errorOf('(1, 2)').position).toBe(2);
    expect(errorOf('x = 3')).toMatchObject({ message: 'Unexpected "="', position: 2 });
    expect(errorOf('x ≤ 3').position).toBe(2);
    expect(errorOf('x # 3').message).toBe('Unexpected character "#"');
    expect(errorOf('x²x +')).toMatchObject({ position: 'x^(2)x +'.length });
    expect(errorOf('.').position).toBe(0);
  });

  it('is an Error named ExprError', () => {
    const err = errorOf('x +');
    expect(err).toBeInstanceOf(Error);
    expect(err.name).toBe('ExprError');
  });

  it('bounds length and nesting', () => {
    expect(calc(`${'x+'.repeat(249)}x`)).toBe(750);
    expect(errorOf(`${'x+'.repeat(250)}x`)).toMatchObject({ message: 'Expression is too long', position: 500 });
    expect(errorOf('1'.repeat(100000)).message).toBe('Expression is too long');

    const nested = (n: number): string => `${'('.repeat(n)}x${')'.repeat(n)}`;
    expect(calc(nested(100))).toBe(3);
    expect(errorOf(nested(101)).message).toBe('Expression is nested too deeply');
    expect(errorOf(`${'-'.repeat(300)}x`).message).toBe('Expression is nested too deeply');
    expect(errorOf(`${'2^'.repeat(200)}x`).message).toBe('Expression is nested too deeply');
    expect(errorOf(`${'sin '.repeat(120)}x`).message).toBe('Expression is nested too deeply');
    // Long but flat is fine.
    expect(calc(`${'x*'.repeat(200)}1`, { x: 1 })).toBe(1);
  });
});

describe('evaluation', () => {
  it('never throws: IEEE results for domain errors and overflow', () => {
    expect(calc('1/0')).toBe(Infinity);
    expect(calc('-1/0')).toBe(-Infinity);
    expect(calc('0/0')).toBeNaN();
    expect(calc('sqrt(-1)')).toBeNaN();
    expect(calc('ln(0)')).toBe(-Infinity);
    expect(calc('ln(-1)')).toBeNaN();
    expect(calc('asin(2)')).toBeNaN();
    expect(calc('10^400')).toBe(Infinity);
    expect(calc('1/x', { x: 0 })).toBe(Infinity);
    expect(calc('tan(pi/2)')).toBeGreaterThan(1e15);
    expect(calc('inf - inf')).toBeNaN();
  });

  it('gives NaN for a missing or non-numeric variable', () => {
    const compiled = compileExpr('x + 1');
    expect(compiled.evaluate({})).toBeNaN();
    expect(compiled.evaluate({ y: 1 })).toBeNaN();
    expect(compiled.evaluate({ x: '2' } as unknown as Record<string, number>)).toBeNaN();
    expect(compiled.evaluate(undefined as unknown as Record<string, number>)).toBeNaN();
    expect(compileExpr('2 + 3').evaluate(undefined as unknown as Record<string, number>)).toBe(5);
  });

  it('can be re-evaluated with a reused vars object', () => {
    const compiled = compileExpr('x^2 - 2x + e^x');
    const vars = { x: 0 };
    for (let i = -5; i <= 5; i++) {
      vars.x = i;
      expect(compiled.evaluate(vars)).toBeCloseTo(i * i - 2 * i + Math.exp(i), 9);
    }
  });

  it('uses the accurate forms for e^x and x^2', () => {
    expect(calc('e^x', { x: 1.25 })).toBe(Math.exp(1.25));
    expect(calc('e^-x^2', { x: 1.5 })).toBe(Math.exp(-2.25));
    expect(calc('x^2', { x: 0.1 })).toBe(0.1 * 0.1);
  });
});

describe('normalizeExpr', () => {
  it('folds typographic operators and symbols', () => {
    expect(normalizeExpr('2×x')).toBe('2*x');
    expect(normalizeExpr('2·x ⋅ 3 ∙ 4')).toBe('2*x * 3 * 4');
    expect(normalizeExpr('6÷x ∕ 2')).toBe('6/x / 2');
    expect(normalizeExpr('5−x – 1 — 2')).toBe('5-x - 1 - 2');
    expect(calc('2π')).toBe(2 * Math.PI);
    expect(calc('πx')).toBeCloseTo(3 * Math.PI, 12);
    expect(calc('xπ')).toBeCloseTo(3 * Math.PI, 12);
    expect(calc('-∞')).toBe(-Infinity);
    expect(normalizeExpr('x ≤ 2')).toBe('x ≤ 2');
  });

  it('turns superscripts into powers', () => {
    expect(normalizeExpr('x²')).toBe('x^(2)');
    expect(calc('x²')).toBe(9);
    expect(calc('x⁻¹', { x: 4 })).toBe(0.25);
    expect(calc('x¹⁰', { x: 2 })).toBe(1024);
    expect(calc('2x³ − x² + 1')).toBe(46);
    expect(calc('x²y³', { x: 3, y: 2 })).toBe(72);
    expect(calc('e⁻ˣ', { x: 2 })).toBe(Math.exp(-2));
    expect(calc('sin²x + cos²x')).toBeCloseTo(1, 12);
    expect(calc('sin⁻¹(x)', { x: 0.5 })).toBeCloseTo(Math.asin(0.5), 12);
  });

  it('reads the radical signs', () => {
    expect(calc('√x', { x: 9 })).toBe(3);
    expect(calc('√(x+1)', { x: 8 })).toBe(3);
    expect(calc('2√x', { x: 9 })).toBe(6);
    expect(calc('x√x', { x: 9 })).toBe(27);
    expect(calc('√2')).toBe(Math.SQRT2);
    expect(calc('∛x', { x: -8 })).toBeCloseTo(-2, 12);
  });

  it('maps theta to t', () => {
    expect(normalizeExpr('θ')).toBe('t');
    expect(normalizeExpr('2cos(theta)')).toBe('2cos( t )');
    expect(calc('2θ', { t: 4 })).toBe(8);
    expect(calc('sinθ', { t: 1 })).toBeCloseTo(Math.sin(1), 12);
    expect(calc('cos(3Theta)', { t: 1 })).toBeCloseTo(Math.cos(3), 12);
    expect(calc('\\theta^2', { t: 3 })).toBe(9);
  });

  it('folds fullwidth forms, odd spaces and wrappers', () => {
    expect(normalizeExpr('２＋ｘ')).toBe('2+x');
    expect(calc('ｍａｘ（ｘ，５）＊２')).toBe(10);
    const nbsp = String.fromCharCode(0xa0);
    const thin = String.fromCharCode(0x2009);
    const zeroWidth = String.fromCharCode(0x200b);
    expect(normalizeExpr(`  x${nbsp}+${thin}1${zeroWidth}  `)).toBe('x + 1');
    expect(normalizeExpr('$x^2$')).toBe('x^2');
    expect(normalizeExpr('`x + 1`')).toBe('x + 1');
    expect(normalizeExpr('x   +\n\t1')).toBe('x + 1');
  });

  it('reads fractions, floor / ceiling brackets and logarithm subscripts', () => {
    expect(calc('½x', { x: 4 })).toBe(2);
    expect(calc('2½')).toBe(2.5);
    expect(calc('⌊x⌋ + ⌈x⌉', { x: 2.5 })).toBe(5);
    expect(calc('log₂ x', { x: 8 })).toBe(3);
    expect(calc('log₁₀(x)', { x: 100 })).toBe(2);
    // Any other subscript is dropped.
    expect(normalizeExpr('x₁ + x_2 + x_{12}')).toBe('x + x + x');
  });

  it('translates common LaTeX', () => {
    expect(calc('\\frac{1}{x}', { x: 4 })).toBe(0.25);
    expect(calc('\\frac{x+1}{x-1}')).toBe(2);
    expect(calc('\\frac{\\frac{1}{2}}{x}', { x: 2 })).toBe(0.25);
    expect(calc('\\dfrac12 x', { x: 4 })).toBe(2);
    expect(calc('1 + \\frac{1}{1 + \\frac{1}{x}}', { x: 1 })).toBe(1.5);
    expect(calc('\\sqrt{x+1}', { x: 8 })).toBe(3);
    expect(calc('\\sqrt[3]{x}', { x: -8 })).toBeCloseTo(-2, 12);
    expect(calc('2 \\cdot x \\times 3 \\div 2')).toBe(9);
    expect(calc('\\left(x+1\\right)^{2}')).toBe(16);
    expect(calc('\\left|x - 5\\right|')).toBe(2);
    expect(calc('x^{2}')).toBe(9);
    expect(calc('e^{-x}')).toBe(Math.exp(-3));
    expect(calc('\\sin x')).toBeCloseTo(Math.sin(3), 12);
    expect(calc('\\sin^2 x + \\cos^2 x')).toBeCloseTo(1, 12);
    expect(calc('2\\pi x')).toBeCloseTo(6 * Math.PI, 12);
    expect(calc('\\ln(x) \\, + \\quad \\operatorname{sgn}(x)')).toBeCloseTo(Math.log(3) + 1, 12);
    expect(normalizeExpr(['x', ',', ';', ':', '!', ' '].join('\\'))).toBe('x');
    expect(calc('\\log_2 x', { x: 8 })).toBe(3);
    expect(calc('\\log_{10}(x)', { x: 100 })).toBe(2);
    expect(calc('\\lfloor x \\rfloor', { x: 2.7 })).toBe(2);
    expect(calc('\\infty')).toBe(Infinity);
  });

  it('leaves unknown commands as errors and never throws itself', () => {
    expect(() => compileExpr('\\int x')).toThrow(ExprError);
    expect(() => compileExpr('x \\le 2')).toThrow(ExprError);
    for (const odd of ['\\frac', '\\frac{1}', '\\frac{1}{', '\\sqrt[3', '{{{', '\\', '_', '^', '\\left', '⁽', '√', '₂', '\\frac'.repeat(200)]) {
      expect(() => normalizeExpr(odd), odd).not.toThrow();
      expect(() => compileExpr(odd), odd).toThrow(ExprError);
    }
    expect(normalizeExpr(undefined as unknown as string)).toBe('');
    expect(() => compileExpr(null as unknown as string)).toThrow(ExprError);
  });

  it('is what compileExpr reports as its source', () => {
    expect(compileExpr('  x²  +  2·x ').source).toBe('x^(2) + 2*x');
  });
});

describe('splitEquation', () => {
  it('splits at the single top-level equals sign', () => {
    expect(splitEquation('x^2 + y^2 = 25')).toEqual({ lhs: 'x^2 + y^2', rhs: '25' });
    expect(splitEquation('y==2x')).toEqual({ lhs: 'y', rhs: '2x' });
    expect(splitEquation('x² ＝ y')).toEqual({ lhs: 'x^(2)', rhs: 'y' });
  });

  it('returns null without exactly one, or with an empty side', () => {
    expect(splitEquation('x + y')).toBeNull();
    expect(splitEquation('a = b = c')).toBeNull();
    expect(splitEquation('= 2')).toBeNull();
    expect(splitEquation('y =')).toBeNull();
    expect(splitEquation('')).toBeNull();
  });

  it('does not take an inequality or a nested sign for an equation', () => {
    expect(splitEquation('y <= 2x')).toBeNull();
    expect(splitEquation('y >= 2x')).toBeNull();
    expect(splitEquation('y != 2x')).toBeNull();
    expect(splitEquation('f(x = 1)')).toBeNull();
  });
});

describe('stripAssignment', () => {
  it('strips one leading target', () => {
    expect(stripAssignment('y = x^2', ['y', 'f(x)'])).toBe('x^2');
    expect(stripAssignment('f(x) = 2x', ['y', 'f(x)'])).toBe('2x');
    expect(stripAssignment('F ( X )=2x', ['y', 'f(x)'])).toBe('2x');
    expect(stripAssignment('r = 2cos(t)', ['r'])).toBe('2cos(t)');
    expect(stripAssignment('r(θ) = 2', ['r(t)'])).toBe('2');
    expect(stripAssignment('y = y = x', ['y'])).toBe('y = x');
  });

  it('returns anything else normalized but unchanged', () => {
    expect(stripAssignment('x²', ['y'])).toBe('x^(2)');
    expect(stripAssignment('x^2 + y = 3', ['y'])).toBe('x^2 + y = 3');
    expect(stripAssignment('g(x) = 2x', ['y', 'f(x)'])).toBe('g(x) = 2x');
    expect(stripAssignment('y =', ['y'])).toBe('y =');
    expect(stripAssignment('y <= x', ['y'])).toBe('y <= x');
    expect(stripAssignment('y = x', [])).toBe('y = x');
  });
});
