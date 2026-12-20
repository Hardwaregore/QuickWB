/**
 * A small, safe maths expression compiler for graphing (no eval / Function).
 * Pure; no DOM. Owner: solve-math agent.
 *
 * SYNTAX (case-insensitive names; whitespace ignored except as a separator)
 *  - numbers: 12, 1.5, .5, 1e-3, 2.5E4 ("2e" and "2ex" are 2*e and 2*e*x: an
 *    exponent needs digits)
 *  - operators, loosest to tightest:
 *      + -            (binary, left-assoc)
 *      * / and implicit multiplication (left-assoc, same precedence)
 *      unary + -      (so -x^2 = -(x^2), 2^-x = 2^(-x))
 *      ^ (also **)    (right-assoc)
 *      postfix !      (factorial of a non-negative integer <= 170, else NaN)
 *  - grouping: ( ), [ ], { } (all equivalent, must match), and |expr| as abs
 *    where unambiguous (a leading bar opens, the next bar at the same nesting closes).
 *    A bar squeezed between two operands inside bars ("|2|x| - 3|", "|x|y|z|") is first
 *    read as opening a nested |...|; when that does not parse, the other readings are tried.
 *  - implicit multiplication: 2x, 2(x+1), (x+1)(x-1), x(x+1), 2 sin(x), x y,
 *    2pi, xy (= x*y), 3x^2 (= 3*(x^2)). A number is never the RIGHT operand of
 *    an implicit product: "x2", "2 3" and "(x+1)2" are errors (most likely a lost
 *    operator or exponent), not x*2.
 *  - names are split greedily into the longest known functions / constants /
 *    allowed variables, so "xsin(x)" = x*sin(x), "pix" = pi*x, "xy" = x*y
 *    (backing off to shorter names when the rest could not be split);
 *    a run of letters that cannot be split that way is an error.
 *  - functions (parentheses optional for a single power-level operand, with an
 *    optional sign: "sin x" = sin(x), "sin 2x" = sin(2)*x, "sin x^2" = sin(x^2),
 *    "sin -x" = sin(-x); "sin^2(x)" = (sin(x))^2 and "sin^-1(x)" = asin(x)):
 *      sin cos tan sec csc cot, asin acos atan (also arcsin arccos arctan), atan2(y, x),
 *      sinh cosh tanh, asinh acosh atanh, sqrt cbrt, root(x, n) (n-th root, real for odd n),
 *      abs, exp, ln, log (base 10; log(x, b) = base b), log2, log10,
 *      floor ceil round, sign (also sgn), min(...) max(...) (>= 1 argument),
 *      mod(a, b) (result has the sign of b), pow(a, b), hypot(...),
 *      and for completeness asec acsc acot, sech csch coth.
 *    A wrong argument count is an error. x^(1/3)-style fractional powers of a
 *    negative base follow Math.pow (NaN); cbrt / root give the real root.
 *  - constants: pi (also π), e, tau, phi, inf (also infinity, ∞).
 *  - variables: exactly the names in `allowed` (default ['x']), letters only. A
 *    variable named 'e' (or like any other constant / function) is not allowed:
 *    it is ignored and the name keeps its built-in meaning.
 *
 * normalizeExpr() is applied first, so typographic input works: × · ⋅ ∙ → *,
 * ÷ ∕ → /, − – — → -, ² ³ ⁴..⁹ ⁰ ¹ (runs of superscript digits, with ⁻ / ⁺) → ^(...),
 * √ → sqrt (√x = sqrt(x), √(x+1)), ∛ → cbrt, π → pi, θ / theta → t, ∞ → inf,
 * ½ ¼ ¾ ... → (1/2) ..., ⌊x⌋ ⌈x⌉ → floor(x) ceil(x),
 * ≤ ≥ are left alone (not supported: error), fullwidth digits / operators and
 * "，" are folded to ASCII, "\\cdot" "\\times" "\\frac{a}{b}" "\\sqrt{a}" "\\sqrt[n]{a}" "\\left" "\\right"
 * and a few other common LaTeX commands (\\pi \\theta \\sin ... , ^{...}, _{...} dropped) are translated.
 * The one subscript that is kept is the base of a logarithm: log_2 / log₂ → log2, log_10 → log10, log_e → ln.
 *
 * EVALUATION never throws: domain errors and overflow give NaN / ±Infinity as
 * in IEEE arithmetic (1/0 = Infinity, sqrt(-1) = NaN, ln(0) = -Infinity).
 * A variable missing from the `vars` argument evaluates to NaN.
 * Expressions are compiled to closures (constants folded), so evaluate() does
 * not allocate; callers may reuse and mutate one `vars` object between calls.
 */

export type Vars = Readonly<Record<string, number>>;

export interface CompiledExpr {
  /** The normalized source that was compiled. */
  readonly source: string;
  /** The allowed variables that actually occur in the expression. */
  readonly variables: ReadonlySet<string>;
  evaluate(vars: Vars): number;
}

/** Syntax error with the 0-based position in the NORMALIZED source. `message` is short and user-presentable. */
export class ExprError extends Error {
  readonly position: number;
  constructor(message: string, position: number) {
    super(message);
    this.name = 'ExprError';
    this.position = position;
  }
}

const MAX_LENGTH = 500;
/** Raw input may be longer than MAX_LENGTH (LaTeX shrinks), but not without bound. */
const MAX_RAW_LENGTH = MAX_LENGTH * 8;
const MAX_DEPTH = 100;
/** How many alternative readings of ambiguous |bars| are tried before giving up. */
const MAX_BAR_ATTEMPTS = 16;

// ------------------------------------------------------------ normalization

/** Lookup tables are Maps: a plain object would also "contain" constructor, toString and friends. */
function table<T>(entries: Readonly<Record<string, T>>): ReadonlyMap<string, T> {
  return new Map(Object.entries(entries));
}

const OPERATOR_CHARS = table({
  '×': '*', '✕': '*', '✖': '*', '·': '*', '⋅': '*', '∙': '*', '•': '*', '∗': '*',
  '÷': '/', '∕': '/', '⁄': '/',
  '−': '-', '–': '-', '—': '-', '‒': '-', '‐': '-', '‑': '-', '﹣': '-',
  '∣': '|', '⌋': ')', '⌉': ')',
});

/** Symbols that become a name; they are kept apart from neighbouring letters and digits. */
const WORD_CHARS = table({
  'π': 'pi', 'θ': 't', 'ϑ': 't', '∞': 'inf', 'τ': 'tau', 'φ': 'phi', 'ϕ': 'phi',
  '√': 'sqrt', '∛': 'cbrt', '⌊': 'floor(', '⌈': 'ceil(',
});

const SUPERSCRIPTS = table({
  '⁰': '0', '¹': '1', '²': '2', '³': '3', '⁴': '4', '⁵': '5', '⁶': '6', '⁷': '7', '⁸': '8', '⁹': '9',
  '⁺': '+', '⁻': '-', '⁽': '(', '⁾': ')', 'ⁿ': 'n', 'ˣ': 'x', 'ʸ': 'y', 'ᵗ': 't',
});

const SUBSCRIPT_DIGITS = '₀₁₂₃₄₅₆₇₈₉';

const FRACTIONS = table({
  '½': '1/2', '⅓': '1/3', '⅔': '2/3', '¼': '1/4', '¾': '3/4', '⅕': '1/5', '⅙': '1/6', '⅛': '1/8',
});

const LATEX_COMMANDS = table({
  cdot: '*', times: '*', ast: '*', div: '/',
  infty: ' inf ', theta: ' t ', vartheta: ' t ', varphi: ' phi ',
  lvert: '|', rvert: '|', vert: '|', mid: '|',
  lfloor: ' floor(', rfloor: ')', lceil: ' ceil(', rceil: ')',
  le: '≤', leq: '≤', ge: '≥', geq: '≥', ne: '≠', neq: '≠',
});

const ALNUM = /[A-Za-z0-9.]/;
/** Unicode spaces beyond \s-style ASCII blanks: no-break, en / em / thin ... spaces, ideographic space. */
function isSpaceLike(code: number): boolean {
  return code === 0x20 || (code >= 0x09 && code <= 0x0d) || code === 0xa0 || code === 0x1680
    || (code >= 0x2000 && code <= 0x200a) || code === 0x2028 || code === 0x2029 || code === 0x202f || code === 0x205f || code === 0x3000;
}

/** Zero-width characters, the invisible "function application" sign, and the $ / ` wrappers of pasted maths. */
function isIgnorable(code: number): boolean {
  return (code >= 0x200b && code <= 0x200d) || code === 0x2060 || code === 0x2061 || code === 0xfeff || code === 0x24 || code === 0x60;
}

/** Per-character folding: fullwidth forms, typographic operators, symbols, super- and subscripts. */
function foldCharacters(source: string): string {
  let out = '';
  // True right after an inserted name ("pi", "sqrt" ...): a following letter or digit must not merge into it.
  let afterWord = false;
  const plain = (text: string): void => {
    if (afterWord && ALNUM.test(text[0])) out += ' ';
    out += text;
    afterWord = false;
  };
  const word = (text: string): void => {
    if (afterWord || (out !== '' && ALNUM.test(out[out.length - 1]))) out += ' ';
    out += text;
    afterWord = !text.endsWith('(');
  };

  for (let i = 0; i < source.length; i++) {
    let code = source.charCodeAt(i);
    if (code >= 0xff01 && code <= 0xff5e) code -= 0xfee0; // fullwidth forms
    const ch = String.fromCharCode(code);

    if (isIgnorable(code)) continue;
    if (isSpaceLike(code)) {
      out += ' ';
      afterWord = false;
    } else if (SUPERSCRIPTS.has(ch)) {
      let run = '';
      for (let mapped = SUPERSCRIPTS.get(source[i]); mapped !== undefined; mapped = SUPERSCRIPTS.get(source[++i])) run += mapped;
      i--;
      plain(`^(${run})`);
    } else if (SUBSCRIPT_DIGITS.includes(ch)) {
      let run = '';
      while (i < source.length && SUBSCRIPT_DIGITS.includes(source[i])) run += SUBSCRIPT_DIGITS.indexOf(source[i++]);
      i--;
      // Subscripts are dropped, except the base of a logarithm.
      if ((run === '2' || run === '10') && /log$/i.test(out)) out += run;
    } else if (FRACTIONS.has(ch)) {
      // After a digit it is a mixed number: 2½ = 2 + 1/2.
      const fraction = `(${FRACTIONS.get(ch)})`;
      plain(out !== '' && /[0-9]/.test(out[out.length - 1]) ? `+${fraction}` : fraction);
    } else if (WORD_CHARS.has(ch)) {
      word(WORD_CHARS.get(ch) ?? '');
    } else {
      plain(OPERATOR_CHARS.get(ch) ?? ch);
    }
  }
  return out;
}

/** One LaTeX argument starting at `from`: a balanced {group}, a \command or a single character. */
function readLatexArg(s: string, from: number): { text: string; end: number } | null {
  let i = from;
  while (i < s.length && s[i] === ' ') i++;
  if (i >= s.length) return null;
  if (s[i] === '{') {
    let depth = 0;
    for (let j = i; j < s.length; j++) {
      if (s[j] === '{') depth++;
      else if (s[j] === '}' && --depth === 0) return { text: s.slice(i + 1, j), end: j + 1 };
    }
    return null;
  }
  if (s[i] === '}') return null;
  const command = /\\[A-Za-z]+/y;
  command.lastIndex = i;
  const m = command.exec(s);
  return m ? { text: m[0], end: i + m[0].length } : { text: s[i], end: i + 1 };
}

/** LaTeX-ish input: \frac, \sqrt[n], \left / \right, spacing, named symbols and functions, subscripts. */
function foldLatex(input: string): string {
  if (!/[\\_]/.test(input)) return input;
  let s = input
    .replace(/\\(?:left|right)\s*\./g, ' ')
    .replace(/\\(?:left|right|bigg?|Bigg?)[lrm]?(?![A-Za-z])/g, '')
    .replace(/\\[,;:! ]|\\\\|\\q?quad(?![A-Za-z])/g, ' ')
    .replace(/\\[dtc]frac(?![A-Za-z])/g, '\\frac')
    .replace(/\\(?:operatorname\*?|mathrm|mathit|mathbf|textrm|text)\s*\{([^{}]*)\}/g, ' $1 ')
    .replace(/\\?log\s*_\s*(?:\{\s*(10|2|e)\s*\}|(10|2|e)(?![0-9]))/gi, (_m, braced: string | undefined, bare: string | undefined) => {
      const base = (braced ?? bare ?? '').toLowerCase();
      return base === 'e' ? ' ln ' : ` log${base}`;
    });

  // Innermost first: the last \frac in the string cannot contain another one.
  for (let guard = 0; guard < 64; guard++) {
    const at = s.lastIndexOf('\\frac');
    if (at < 0) break;
    const num = readLatexArg(s, at + 5);
    const den = num ? readLatexArg(s, num.end) : null;
    s = num && den
      ? `${s.slice(0, at)}((${num.text})/(${den.text}))${s.slice(den.end)}`
      : `${s.slice(0, at)} frac ${s.slice(at + 5)}`;
  }

  // \sqrt[n]{a} -> root(a, n); a plain \sqrt{a} already reads as sqrt{a}.
  for (let from = s.length, guard = 0; guard < 64; guard++) {
    const at = from > 0 ? s.lastIndexOf('\\sqrt', from - 1) : -1;
    if (at < 0) break;
    from = at;
    const index = /\s*\[([^[\]]*)\]/y;
    index.lastIndex = at + 5;
    const m = index.exec(s);
    const arg = m ? readLatexArg(s, at + 5 + m[0].length) : null;
    if (m && arg) s = `${s.slice(0, at)} root((${arg.text}),(${m[1]}))${s.slice(arg.end)}`;
  }

  return s
    .replace(/\\([A-Za-z]+)/g, (_m, name: string) => LATEX_COMMANDS.get(name) ?? ` ${name} `)
    .replace(/_\s*\{[^{}]*\}/g, '')
    .replace(/_\s*[A-Za-z0-9]/g, '');
}

/** Fold typographic / LaTeX-ish maths into the ASCII syntax above (see the file comment). Never throws. */
export function normalizeExpr(source: string): string {
  if (typeof source !== 'string') return '';
  return foldLatex(foldCharacters(source))
    .replace(/theta/gi, ' t ')
    .replace(/\s+/g, ' ')
    .trim();
}

// ------------------------------------------------------------------ closures

type Evaluator = (vars: Vars) => number;

/** A compiled sub-expression. Constant sub-trees are folded while compiling. */
interface Node {
  readonly fn: Evaluator;
  readonly constant: boolean;
  /** Only meaningful when `constant`. */
  readonly value: number;
}

function constantNode(value: number): Node {
  return { fn: () => value, constant: true, value };
}

function dynamicNode(fn: Evaluator): Node {
  return { fn, constant: false, value: NaN };
}

function variableNode(name: string): Node {
  return dynamicNode((vars) => {
    const value = vars[name];
    return typeof value === 'number' ? value : NaN;
  });
}

function unaryNode(f: (a: number) => number, a: Node): Node {
  if (a.constant) return constantNode(f(a.value));
  const inner = a.fn;
  return dynamicNode((vars) => f(inner(vars)));
}

function binaryNode(f: (a: number, b: number) => number, a: Node, b: Node): Node {
  if (a.constant && b.constant) return constantNode(f(a.value, b.value));
  const left = a.fn;
  const right = b.fn;
  return dynamicNode((vars) => f(left(vars), right(vars)));
}

type ArithOp = '+' | '-' | '*' | '/' | '^';

// e^x is by far the most common power with a constant base; Math.exp is the accurate form.
const power = (a: number, b: number): number => (a === Math.E ? Math.exp(b) : Math.pow(a, b));

/** Arithmetic gets one closure shape per operator so the hot path has no indirect operator call. */
function arithNode(op: ArithOp, a: Node, b: Node): Node {
  if (a.constant && b.constant) {
    const x = a.value;
    const y = b.value;
    return constantNode(op === '+' ? x + y : op === '-' ? x - y : op === '*' ? x * y : op === '/' ? x / y : power(x, y));
  }
  const left = a.fn;
  const right = b.fn;
  switch (op) {
    case '+':
      return dynamicNode((vars) => left(vars) + right(vars));
    case '-':
      return dynamicNode((vars) => left(vars) - right(vars));
    case '*':
      return dynamicNode((vars) => left(vars) * right(vars));
    case '/':
      return dynamicNode((vars) => left(vars) / right(vars));
    default: {
      if (b.constant && b.value === 2) {
        return dynamicNode((vars) => {
          const x = left(vars);
          return x * x;
        });
      }
      if (a.constant && a.value === Math.E) return dynamicNode((vars) => Math.exp(right(vars)));
      return dynamicNode((vars) => Math.pow(left(vars), right(vars)));
    }
  }
}

function negateNode(a: Node): Node {
  if (a.constant) return constantNode(-a.value);
  const inner = a.fn;
  return dynamicNode((vars) => -inner(vars));
}

/** f(first) folded with step over the remaining arguments (min, max, hypot). */
function foldNode(first: (a: number) => number, step: (acc: number, b: number) => number, args: readonly Node[]): Node {
  if (args.length === 1) return unaryNode(first, args[0]);
  if (args.length === 2) return binaryNode((a, b) => step(first(a), b), args[0], args[1]);
  if (args.every((a) => a.constant)) return constantNode(args.slice(1).reduce((acc, a) => step(acc, a.value), first(args[0].value)));
  const fns = args.map((a) => a.fn);
  return dynamicNode((vars) => {
    let acc = first(fns[0](vars));
    for (let i = 1; i < fns.length; i++) acc = step(acc, fns[i](vars));
    return acc;
  });
}

// ----------------------------------------------------------------- built-ins

const FACTORIALS: readonly number[] = (() => {
  const table = [1];
  for (let n = 1; n <= 170; n++) table.push(table[n - 1] * n);
  return table;
})();

function factorial(n: number): number {
  return Number.isInteger(n) && n >= 0 && n <= 170 ? FACTORIALS[n] : NaN;
}

function nthRoot(x: number, n: number): number {
  if (n === 0 || Number.isNaN(n)) return NaN;
  // An odd root of a negative number is real; Math.pow would give NaN.
  if (x < 0 && Number.isInteger(n) && Math.abs(n % 2) === 1) return -Math.pow(-x, 1 / n);
  return Math.pow(x, 1 / n);
}

function modulo(a: number, b: number): number {
  return b === 0 ? NaN : a - b * Math.floor(a / b);
}

interface FuncDef {
  readonly min: number;
  readonly max: number;
  build(args: readonly Node[]): Node;
}

const fn1 = (f: (a: number) => number): FuncDef => ({ min: 1, max: 1, build: (args) => unaryNode(f, args[0]) });
const fn2 = (f: (a: number, b: number) => number): FuncDef => ({ min: 2, max: 2, build: (args) => binaryNode(f, args[0], args[1]) });
const fnN = (first: (a: number) => number, step: (acc: number, b: number) => number): FuncDef => ({
  min: 1,
  max: Infinity,
  build: (args) => foldNode(first, step, args),
});
const identity = (a: number): number => a;

const FUNCTIONS: ReadonlyMap<string, FuncDef> = (() => {
  const asin = fn1(Math.asin);
  const acos = fn1(Math.acos);
  const atan = fn1(Math.atan);
  const atan2 = fn2(Math.atan2);
  const asinh = fn1(Math.asinh);
  const acosh = fn1(Math.acosh);
  const atanh = fn1(Math.atanh);
  const sign = fn1(Math.sign);
  const entries: Array<[string, FuncDef]> = [
    ['sin', fn1(Math.sin)],
    ['cos', fn1(Math.cos)],
    ['tan', fn1(Math.tan)],
    ['sec', fn1((x) => 1 / Math.cos(x))],
    ['csc', fn1((x) => 1 / Math.sin(x))],
    ['cot', fn1((x) => Math.cos(x) / Math.sin(x))],
    ['asin', asin], ['arcsin', asin],
    ['acos', acos], ['arccos', acos],
    ['atan', atan], ['arctan', atan],
    ['asec', fn1((x) => Math.acos(1 / x))],
    ['acsc', fn1((x) => Math.asin(1 / x))],
    ['acot', fn1((x) => Math.atan(1 / x))],
    ['atan2', atan2], ['arctan2', atan2],
    ['sinh', fn1(Math.sinh)],
    ['cosh', fn1(Math.cosh)],
    ['tanh', fn1(Math.tanh)],
    ['sech', fn1((x) => 1 / Math.cosh(x))],
    ['csch', fn1((x) => 1 / Math.sinh(x))],
    ['coth', fn1((x) => 1 / Math.tanh(x))],
    ['asinh', asinh], ['arcsinh', asinh],
    ['acosh', acosh], ['arccosh', acosh],
    ['atanh', atanh], ['arctanh', atanh],
    ['sqrt', fn1(Math.sqrt)],
    ['cbrt', fn1(Math.cbrt)],
    ['root', fn2(nthRoot)],
    ['abs', fn1(Math.abs)],
    ['exp', fn1(Math.exp)],
    ['ln', fn1(Math.log)],
    ['log', {
      min: 1,
      max: 2,
      build: (args) => (args.length === 1
        ? unaryNode(Math.log10, args[0])
        : binaryNode((x, base) => Math.log(x) / Math.log(base), args[0], args[1])),
    }],
    ['log2', fn1(Math.log2)],
    ['log10', fn1(Math.log10)],
    ['floor', fn1(Math.floor)],
    ['ceil', fn1(Math.ceil)],
    ['round', fn1(Math.round)],
    ['sign', sign], ['sgn', sign],
    ['min', fnN(identity, Math.min)],
    ['max', fnN(identity, Math.max)],
    ['mod', fn2(modulo)],
    ['pow', fn2(power)],
    ['hypot', fnN(Math.abs, Math.hypot)],
  ];
  return new Map(entries);
})();

/** "sin^-1" style inverses. */
const INVERSES = table({
  sin: 'asin', cos: 'acos', tan: 'atan', sec: 'asec', csc: 'acsc', cot: 'acot',
  sinh: 'asinh', cosh: 'acosh', tanh: 'atanh',
});

const CONSTANTS: ReadonlyMap<string, number> = new Map([
  ['pi', Math.PI],
  ['e', Math.E],
  ['tau', Math.PI * 2],
  ['phi', (1 + Math.sqrt(5)) / 2],
  ['inf', Infinity],
  ['infinity', Infinity],
]);

/** Function names that end in digits, by their letter part: tried when those digits follow the letters. */
const DIGIT_SUFFIXES = table<readonly string[]>({ log: ['10', '2'], atan: ['2'], arctan: ['2'] });

/** The letters-only names a run of letters may be split into (function names with digits are handled separately). */
const BUILTIN_WORDS: readonly string[] = [...FUNCTIONS.keys(), ...CONSTANTS.keys()].filter((name) => /^[a-z]+$/.test(name));

// --------------------------------------------------------------------- lexer

type TokenType = 'num' | 'var' | 'const' | 'func' | 'op' | 'open' | 'close' | 'bar' | 'end';

interface Token {
  readonly type: TokenType;
  readonly pos: number;
  /** Operator / bracket character, lower-case function name, or the variable's name as given in `allowed`. */
  readonly text: string;
  /** Numbers and constants. */
  readonly value: number;
}

const CLOSERS = table({ '(': ')', '[': ']', '{': '}' });
const NUMBER = /(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/y;
const LETTERS = /[A-Za-z]+/y;
const DIGITS = /\d+/y;

/**
 * Split a lower-case run of letters into known words, longest first, backing
 * off to shorter words when the rest could not be split ("ttan" = t, tan).
 * On failure returns the index of the first letter no word starts at.
 */
function splitWords(run: string, words: ReadonlySet<string>, longest: number): string[] | number {
  const n = run.length;
  // take[i]: length of the word chosen at i when run.slice(i) can be split, else 0.
  const take = new Uint16Array(n + 1);
  const ok = new Uint8Array(n + 1);
  ok[n] = 1;
  for (let i = n - 1; i >= 0; i--) {
    for (let len = Math.min(longest, n - i); len >= 1; len--) {
      if (ok[i + len] === 1 && words.has(run.slice(i, i + len))) {
        ok[i] = 1;
        take[i] = len;
        break;
      }
    }
  }
  if (ok[0] === 1) {
    const out: string[] = [];
    for (let i = 0; i < n; i += take[i]) out.push(run.slice(i, i + take[i]));
    return out;
  }
  // Report where a plain greedy reading gets stuck: that is the part the user has to fix.
  let i = 0;
  for (;;) {
    let len = Math.min(longest, n - i);
    while (len >= 1 && !words.has(run.slice(i, i + len))) len--;
    if (len === 0 || i + len >= n) return i;
    i += len;
  }
}

function tokenize(src: string, variables: ReadonlyMap<string, string>): Token[] {
  const words = new Set<string>([...BUILTIN_WORDS, ...variables.keys()]);
  let longest = 1;
  for (const w of words) longest = Math.max(longest, w.length);

  const tokens: Token[] = [];
  const push = (type: TokenType, pos: number, text: string, value = NaN): void => {
    tokens.push({ type, pos, text, value });
  };
  const nextSolid = (from: number): string => {
    let j = from;
    while (j < src.length && src[j] === ' ') j++;
    return j < src.length ? src[j] : '';
  };

  let i = 0;
  while (i < src.length) {
    const ch = src[i];
    if (ch === ' ') {
      i++;
      continue;
    }
    if ((ch >= '0' && ch <= '9') || ch === '.') {
      NUMBER.lastIndex = i;
      const m = NUMBER.exec(src);
      if (!m) throw new ExprError('Unexpected "."', i);
      push('num', i, m[0], Number(m[0]));
      i += m[0].length;
      continue;
    }
    if ((ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z')) {
      LETTERS.lastIndex = i;
      const run = (LETTERS.exec(src) as RegExpExecArray)[0].toLowerCase();
      const parts = splitWords(run, words, longest);
      if (typeof parts === 'number') throw new ExprError(`Unknown name "${src.slice(i + parts, i + run.length)}"`, i + parts);
      let pos = i;
      i += run.length;
      parts.forEach((part, k) => {
        let name = part;
        const suffixes = k === parts.length - 1 ? DIGIT_SUFFIXES.get(part) : undefined;
        if (suffixes) {
          // "log2(x)", "log10 x", "log2 8", "atan2(y, x)": the digits belong to the name only when
          // an argument follows; "log2", "log 2", "log25" and "log2.5" stay log of a number.
          DIGITS.lastIndex = i;
          const digits = DIGITS.exec(src)?.[0] ?? '';
          const after = nextSolid(i + digits.length);
          const spaced = src[i + digits.length] === ' ';
          if (suffixes.includes(digits) && (spaced ? /[A-Za-z0-9.([{|]/ : /[A-Za-z([{|]/).test(after)) {
            name = part + digits;
            i += digits.length;
          }
        }
        const variable = variables.get(name);
        const constant = CONSTANTS.get(name);
        if (variable !== undefined) push('var', pos, variable);
        else if (constant !== undefined) push('const', pos, name, constant);
        else push('func', pos, name);
        pos += part.length;
      });
      continue;
    }
    if (ch === '*' && src[i + 1] === '*') {
      push('op', i, '^');
      i += 2;
      continue;
    }
    if ('+-*/^!,'.includes(ch)) push('op', i, ch);
    else if (CLOSERS.has(ch)) push('open', i, ch);
    else if (ch === ')' || ch === ']' || ch === '}') push('close', i, ch);
    else if (ch === '|') push('bar', i, ch);
    else if (ch === '=' || ch === '<' || ch === '>') throw new ExprError(`Unexpected "${ch}"`, i);
    else throw new ExprError(`Unexpected character "${String.fromCodePoint(src.codePointAt(i) ?? 0)}"`, i);
    i++;
  }
  push('end', src.length, '');
  return tokens;
}

// -------------------------------------------------------------------- parser

class Parser {
  private index = 0;
  private depth = 0;
  /** Open |bars| per bracket level: a bar closes only a bar opened at the same level. */
  private readonly bars: number[] = [0];
  /** Ambiguous bars met so far (the caller retries with other `barChoices` when a parse fails). */
  ambiguousBars = 0;
  readonly used = new Set<string>();

  // Fields assigned by hand (no parameter properties): the server loads this file with Node's type stripping.
  private readonly tokens: readonly Token[];
  /** Bit k set: read the k-th ambiguous bar the other way round (see parseProduct). */
  private readonly barChoices: number;

  constructor(tokens: readonly Token[], barChoices: number) {
    this.tokens = tokens;
    this.barChoices = barChoices;
  }

  parse(): Node {
    if (this.peek().type === 'end') throw new ExprError('Empty expression', 0);
    const node = this.parseSum();
    const t = this.peek();
    if (t.type !== 'end') throw new ExprError(`Unexpected "${t.text}"`, t.pos);
    return node;
  }

  private peek(): Token {
    return this.tokens[this.index];
  }

  private isOp(op: string): boolean {
    const t = this.tokens[this.index];
    return t.type === 'op' && t.text === op;
  }

  private enter(pos: number): void {
    if (this.depth++ > MAX_DEPTH) throw new ExprError('Expression is nested too deeply', pos);
  }

  private parseSum(): Node {
    let left = this.parseProduct();
    for (;;) {
      if (this.isOp('+')) {
        this.index++;
        left = arithNode('+', left, this.parseProduct());
      } else if (this.isOp('-')) {
        this.index++;
        left = arithNode('-', left, this.parseProduct());
      } else {
        return left;
      }
    }
  }

  private parseProduct(): Node {
    let left = this.parseUnary();
    for (;;) {
      const t = this.peek();
      if (this.isOp('*')) {
        this.index++;
        left = arithNode('*', left, this.parseUnary());
      } else if (this.isOp('/')) {
        this.index++;
        left = arithNode('/', left, this.parseUnary());
      } else if (t.type === 'num') {
        // "x2", "2 3", "(x+1)2": far more likely a lost operator or exponent than a product.
        throw new ExprError('Missing operator', t.pos);
      } else if (t.type === 'var' || t.type === 'const' || t.type === 'func' || t.type === 'open') {
        left = arithNode('*', left, this.parsePower());
      } else if (t.type === 'bar') {
        if (this.bars[this.bars.length - 1] > 0) {
          // Inside |...| a bar after an operand may close it or open a nested one ("|2|x| - 9|").
          // An operand right behind the bar suggests it opens; the caller retries with the other reading.
          const next = this.tokens[this.index + 1].type;
          const opens = next === 'num' || next === 'var' || next === 'const' || next === 'func' || next === 'open';
          const flip = ((this.barChoices >> this.ambiguousBars) & 1) === 1;
          this.ambiguousBars++;
          if (opens === flip) return left;
        }
        left = arithNode('*', left, this.parsePower());
      } else {
        return left;
      }
    }
  }

  private parseUnary(): Node {
    const t = this.peek();
    this.enter(t.pos);
    let node: Node;
    if (this.isOp('-')) {
      this.index++;
      node = negateNode(this.parseUnary());
    } else if (this.isOp('+')) {
      this.index++;
      node = this.parseUnary();
    } else {
      node = this.parsePower();
    }
    this.depth--;
    return node;
  }

  private parsePower(): Node {
    const base = this.parsePostfix();
    if (!this.isOp('^')) return base;
    this.index++;
    return arithNode('^', base, this.parseUnary());
  }

  private parsePostfix(): Node {
    let node = this.parsePrimary();
    while (this.isOp('!')) {
      this.index++;
      node = unaryNode(factorial, node);
    }
    return node;
  }

  private parsePrimary(): Node {
    const t = this.peek();
    switch (t.type) {
      case 'num':
      case 'const':
        this.index++;
        return constantNode(t.value);
      case 'var':
        this.index++;
        this.used.add(t.text);
        return variableNode(t.text);
      case 'func':
        this.index++;
        return this.parseCall(t);
      case 'open': {
        this.index++;
        this.bars.push(0);
        const node = this.parseSum();
        this.expectClose(t);
        this.bars.pop();
        return node;
      }
      case 'bar': {
        this.index++;
        this.bars[this.bars.length - 1]++;
        const node = this.parseSum();
        const end = this.peek();
        if (end.type !== 'bar') {
          throw new ExprError(end.type === 'end' ? 'Missing closing "|"' : `Expected "|" but found "${end.text}"`, end.pos);
        }
        this.index++;
        this.bars[this.bars.length - 1]--;
        return unaryNode(Math.abs, node);
      }
      case 'end':
        throw new ExprError('Unexpected end of expression', t.pos);
      default:
        throw new ExprError(`Unexpected "${t.text}"`, t.pos);
    }
  }

  private expectClose(open: Token): void {
    const want = CLOSERS.get(open.text) ?? ')';
    const t = this.peek();
    if (t.type === 'close' && t.text === want) {
      this.index++;
      return;
    }
    if (t.type === 'end') throw new ExprError(`Missing closing "${want}"`, t.pos);
    throw new ExprError(t.type === 'close' ? `Expected "${want}" but found "${t.text}"` : `Unexpected "${t.text}"`, t.pos);
  }

  /** True when the tokens at the cursor (just after a '^') spell -1 or (-1); consumes them if so. */
  private takeMinusOne(): boolean {
    const at = (k: number): Token => this.tokens[Math.min(this.index + k, this.tokens.length - 1)];
    const isMinusOne = (k: number): boolean => at(k).type === 'op' && at(k).text === '-' && at(k + 1).type === 'num' && at(k + 1).value === 1;
    if (isMinusOne(0)) {
      this.index += 2;
      return true;
    }
    if (at(0).type === 'open' && isMinusOne(1) && at(3).type === 'close' && at(3).text === CLOSERS.get(at(0).text)) {
      this.index += 4;
      return true;
    }
    return false;
  }

  /** A function name was just consumed: optional ^power, then (args) or one bare operand. */
  private parseCall(nameToken: Token): Node {
    let name = nameToken.text;
    let exponent: Node | null = null;
    if (this.isOp('^')) {
      this.index++;
      const inverse = INVERSES.get(name);
      if (inverse !== undefined && this.takeMinusOne()) name = inverse;
      else exponent = this.parseUnary();
    }

    const def = FUNCTIONS.get(name) as FuncDef;
    const args: Node[] = [];
    const t = this.peek();
    if (t.type === 'open') {
      this.index++;
      this.bars.push(0);
      const first = this.peek();
      if (first.type === 'close') throw new ExprError(`${name}() needs an argument`, first.pos);
      args.push(this.parseSum());
      while (this.isOp(',')) {
        this.index++;
        args.push(this.parseSum());
      }
      this.expectClose(t);
      this.bars.pop();
    } else {
      args.push(this.parseBareArgument(name));
    }

    if (args.length < def.min || args.length > def.max) {
      const count = def.max === Infinity ? `at least ${def.min}` : def.min === def.max ? `${def.min}` : `${def.min} or ${def.max}`;
      throw new ExprError(`${name}() takes ${count} argument${count === '1' ? '' : 's'}`, nameToken.pos);
    }
    const call = def.build(args);
    return exponent ? arithNode('^', call, exponent) : call;
  }

  /** "sin x", "sin -x", "sin x^2", "sin |x|": a signed power-level operand without parentheses. */
  private parseBareArgument(name: string): Node {
    const t = this.peek();
    this.enter(t.pos);
    let node: Node;
    if (this.isOp('-')) {
      this.index++;
      node = negateNode(this.parseBareArgument(name));
    } else if (this.isOp('+')) {
      this.index++;
      node = this.parseBareArgument(name);
    } else if (t.type === 'num' || t.type === 'var' || t.type === 'const' || t.type === 'func' || t.type === 'bar') {
      node = this.parsePower();
    } else {
      throw new ExprError(`${name}() needs an argument`, t.pos);
    }
    this.depth--;
    return node;
  }
}

/**
 * Compile `source` (after normalizeExpr). Throws ExprError on a syntax error,
 * an unknown name, a wrong argument count, an empty expression or one longer
 * than 500 characters / nested deeper than 100 levels.
 */
export function compileExpr(source: string, allowed: readonly string[] = ['x']): CompiledExpr {
  if (typeof source !== 'string') throw new ExprError('Empty expression', 0);
  if (source.length > MAX_RAW_LENGTH) throw new ExprError('Expression is too long', MAX_LENGTH);
  const text = normalizeExpr(source);
  if (text === '') throw new ExprError('Empty expression', 0);
  if (text.length > MAX_LENGTH) throw new ExprError('Expression is too long', MAX_LENGTH);

  // Lower-case name -> the name as the caller spells it (the key looked up in `vars`).
  const variables = new Map<string, string>();
  for (const name of allowed) {
    if (typeof name !== 'string' || !/^[A-Za-z]+$/.test(name)) continue;
    const lower = name.toLowerCase();
    if (!FUNCTIONS.has(lower) && !CONSTANTS.has(lower) && !variables.has(lower)) variables.set(lower, name);
  }

  const tokens = tokenize(text, variables);
  let firstError: ExprError | null = null;
  let ambiguous = 0;
  for (let attempt = 0; attempt < MAX_BAR_ATTEMPTS; attempt++) {
    const parser = new Parser(tokens, attempt);
    try {
      const node = parser.parse();
      const fn = node.fn;
      return { source: text, variables: parser.used, evaluate: (vars) => fn(vars ?? NO_VARS) };
    } catch (err) {
      if (!(err instanceof ExprError)) throw err;
      firstError ??= err;
      ambiguous = Math.max(ambiguous, parser.ambiguousBars);
      // Every further attempt differs only in how ambiguous bars are read.
      if (attempt + 1 >= 2 ** Math.min(ambiguous, 4)) break;
    }
  }
  throw firstError ?? new ExprError('Invalid expression', 0);
}

const NO_VARS: Vars = Object.freeze({});

// ----------------------------------------------------------------- equations

/** Positions of the top-level '=' signs ("==" is one sign); null when the text holds an inequality (<=, >=, !=). */
function topLevelEquals(s: string): Array<{ at: number; length: number }> | null {
  const found: Array<{ at: number; length: number }> = [];
  let depth = 0;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === '(' || ch === '[' || ch === '{') depth++;
    else if (ch === ')' || ch === ']' || ch === '}') depth = Math.max(0, depth - 1);
    else if (ch === '=') {
      const prev = i > 0 ? s[i - 1] : '';
      if (prev === '<' || prev === '>' || prev === '!') return null;
      const length = s[i + 1] === '=' ? 2 : 1;
      if (depth === 0) found.push({ at: i, length });
      i += length - 1;
    }
  }
  return found;
}

/**
 * Split "lhs = rhs" at its single top-level '=' (after normalizeExpr; "==" counts
 * as one). Returns null when there is no '=' or more than one, or a side is empty.
 */
export function splitEquation(source: string): { lhs: string; rhs: string } | null {
  const s = normalizeExpr(source);
  const signs = topLevelEquals(s);
  if (!signs || signs.length !== 1) return null;
  const lhs = s.slice(0, signs[0].at).trim();
  const rhs = s.slice(signs[0].at + signs[0].length).trim();
  return lhs !== '' && rhs !== '' ? { lhs, rhs } : null;
}

/**
 * Lenient form used for curve expressions: strips one leading "name =" /
 * "name(args) =" prefix whose name is one of `targets` (e.g. "y = x^2" with
 * targets ['y', 'f(x)'] -> "x^2", "f(x) = 2x" -> "2x", "r = 2cos(t)" with ['r'] -> "2cos(t)").
 * Targets are compared ignoring case and spaces (and are normalized, so 'r(θ)' is 'r(t)').
 * Anything else is returned normalized but otherwise unchanged.
 */
export function stripAssignment(source: string, targets: readonly string[]): string {
  const s = normalizeExpr(source);
  const signs = topLevelEquals(s);
  if (!signs || signs.length === 0) return s;
  const squash = (text: string): string => text.replace(/\s+/g, '').toLowerCase();
  const lhs = squash(s.slice(0, signs[0].at));
  const rhs = s.slice(signs[0].at + signs[0].length).trim();
  if (lhs === '' || rhs === '') return s;
  return targets.some((target) => squash(normalizeExpr(target)) === lhs) ? rhs : s;
}
