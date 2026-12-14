/**
 * A small, safe maths expression compiler for graphing (no eval / Function).
 * Pure; no DOM. Owner: solve-math agent.
 *
 * SYNTAX (case-insensitive names; whitespace ignored except as a separator)
 *  - numbers: 12, 1.5, .5, 1e-3, 2.5E4
 *  - operators, loosest to tightest:
 *      + -            (binary, left-assoc)
 *      * / and implicit multiplication (left-assoc, same precedence)
 *      unary + -      (so -x^2 = -(x^2), 2^-x = 2^(-x))
 *      ^ (also **)    (right-assoc)
 *      postfix !      (factorial of a non-negative integer <= 170, else NaN)
 *  - grouping: ( ), [ ], { } (all equivalent, must match), and |expr| as abs
 *    where unambiguous (a leading bar opens, the next bar at the same nesting closes).
 *  - implicit multiplication: 2x, 2(x+1), (x+1)(x-1), x(x+1), 2 sin(x), x y,
 *    2pi, xy (= x*y), 3x^2 (= 3*(x^2)).
 *  - names are split greedily into the longest known functions / constants /
 *    allowed variables, so "xsin(x)" = x*sin(x), "pix" = pi*x, "xy" = x*y;
 *    a run of letters that cannot be split that way is an error.
 *  - functions (parentheses optional for a single power-level operand:
 *    "sin x" = sin(x), "sin 2x" = sin(2)*x, "sin x^2" = sin(x^2); "sin^2(x)" = (sin(x))^2):
 *      sin cos tan sec csc cot, asin acos atan (also arcsin arccos arctan), atan2(y, x),
 *      sinh cosh tanh, asinh acosh atanh, sqrt cbrt, root(x, n) (n-th root, real for odd n),
 *      abs, exp, ln, log (base 10; log(x, b) = base b), log2, log10,
 *      floor ceil round, sign (also sgn), min(...) max(...) (>= 1 argument),
 *      mod(a, b) (result has the sign of b), pow(a, b), hypot(...).
 *    A wrong argument count is an error. x^(1/3)-style fractional powers of a
 *    negative base follow Math.pow (NaN); cbrt / root give the real root.
 *  - constants: pi (also π), e, tau, phi, inf (also infinity, ∞).
 *  - variables: exactly the names in `allowed` (default ['x']). A variable
 *    named 'e' is not allowed (it is the constant).
 *
 * normalizeExpr() is applied first, so typographic input works: × · ⋅ ∙ → *,
 * ÷ ∕ → /, − – — → -, ² ³ ⁴..⁹ ⁰ ¹ (runs of superscript digits, with ⁻ / ⁺) → ^(...),
 * √ → sqrt (√x = sqrt(x), √(x+1)), ∛ → cbrt, π → pi, θ / theta → t, ∞ → inf,
 * ≤ ≥ are left alone (not supported: error), fullwidth digits / operators and
 * "，" are folded to ASCII, "\\cdot" "\\times" "\\frac{a}{b}" "\\sqrt{a}" "\\left" "\\right"
 * and a few other common LaTeX commands (\\pi \\theta \\sin ... , ^{...}, _{...} dropped) are translated.
 *
 * EVALUATION never throws: domain errors and overflow give NaN / ±Infinity as
 * in IEEE arithmetic (1/0 = Infinity, sqrt(-1) = NaN, ln(0) = -Infinity).
 * A variable missing from the `vars` argument evaluates to NaN.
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

/** Fold typographic / LaTeX-ish maths into the ASCII syntax above (see the file comment). Never throws. */
export function normalizeExpr(source: string): string {
  throw new Error(`not implemented: normalizeExpr(${source})`);
}

/**
 * Compile `source` (after normalizeExpr). Throws ExprError on a syntax error,
 * an unknown name, a wrong argument count, an empty expression or one longer
 * than 500 characters / nested deeper than 100 levels.
 */
export function compileExpr(source: string, allowed: readonly string[] = ['x']): CompiledExpr {
  throw new Error(`not implemented: compileExpr(${source}, ${allowed.join()})`);
}

/**
 * Split "lhs = rhs" at its single top-level '=' (after normalizeExpr; "==" counts
 * as one). Returns null when there is no '=' or more than one, or a side is empty.
 */
export function splitEquation(source: string): { lhs: string; rhs: string } | null {
  throw new Error(`not implemented: splitEquation(${source})`);
}

/**
 * Lenient form used for curve expressions: strips one leading "name =" /
 * "name(args) =" prefix whose name is one of `targets` (e.g. "y = x^2" with
 * targets ['y', 'f(x)'] -> "x^2", "f(x) = 2x" -> "2x", "r = 2cos(t)" with ['r'] -> "2cos(t)").
 * Anything else is returned normalized but otherwise unchanged.
 */
export function stripAssignment(source: string, targets: readonly string[]): string {
  throw new Error(`not implemented: stripAssignment(${source}, ${targets.join()})`);
}
