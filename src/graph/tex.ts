/**
 * A line of the expression list ("y = x^2", "r = 1 + cos(t)", "(cos t, sin t)") as LaTeX, for
 * the typeset legend and the math field of the list. Null for what it cannot read: the plain
 * text is shown instead. Pure; no DOM.
 */

const FUNCTIONS: ReadonlySet<string> = new Set([
  'sin', 'cos', 'tan', 'sec', 'csc', 'cot', 'sinh', 'cosh', 'tanh', 'ln', 'log', 'exp', 'arcsin', 'arccos', 'arctan',
]);
const ALIASES: Readonly<Record<string, string>> = { asin: 'arcsin', acos: 'arccos', atan: 'arctan' };
const GREEK: ReadonlySet<string> = new Set(['pi', 'theta', 'phi', 'alpha', 'beta', 'gamma', 'delta', 'lambda', 'mu', 'omega', 'sigma', 'tau', 'rho', 'epsilon']);

type Token = { readonly t: 'num' | 'id' | 'op'; readonly v: string };

class Unreadable extends Error {}

function tokens(source: string): Token[] {
  const out: Token[] = [];
  const re = /\s*(?:(\d+\.?\d*|\.\d+)|([A-Za-z]+)|(<=|>=|[-+*/^=(),|<>≤≥]))/y;
  let at = 0;
  while (at < source.length) {
    re.lastIndex = at;
    const m = re.exec(source);
    if (!m) {
      if (source.slice(at).trim() === '') break;
      throw new Unreadable();
    }
    at = re.lastIndex;
    if (m[1] !== undefined) out.push({ t: 'num', v: m[1] });
    else if (m[2] !== undefined) out.push({ t: 'id', v: m[2] });
    else out.push({ t: 'op', v: m[3] });
  }
  return out;
}

const RELATIONS: Readonly<Record<string, string>> = { '=': '=', '<': '<', '>': '>', '<=': '\\le ', '>=': '\\ge ', '≤': '\\le ', '≥': '\\ge ' };

function parse(list: readonly Token[]): string {
  let i = 0;
  const peek = (): Token | undefined => list[i];
  const isOp = (v: string): boolean => peek()?.t === 'op' && peek()?.v === v;
  const need = (v: string): void => {
    if (!isOp(v)) throw new Unreadable();
    i++;
  };

  /** A word: a function, a Greek letter, or its letters one by one (a product of variables). */
  const word = (name: string): { tex: string; fn: boolean } => {
    const lower = ALIASES[name.toLowerCase()] ?? name.toLowerCase();
    if (FUNCTIONS.has(lower)) return { tex: `\\${lower}`, fn: true };
    if (GREEK.has(lower)) return { tex: `\\${lower}`, fn: false };
    if (lower === 'sqrt' || lower === 'abs') return { tex: lower, fn: true };
    if (name.length === 1) return { tex: name, fn: false };
    // Letters side by side are separate variables ("ab").
    return { tex: name.split('').join(' '), fn: false };
  };

  const atom = (): string => {
    const tok = list[i++];
    if (!tok) throw new Unreadable();
    if (tok.t === 'num') return tok.v;
    if (tok.t === 'op') {
      if (tok.v === '(') {
        const first = expr();
        if (isOp(',')) {
          const parts = [first];
          while (isOp(',')) {
            i++;
            parts.push(expr());
          }
          need(')');
          return `\\left(${parts.join(',')}\\right)`;
        }
        need(')');
        return `\\left(${first}\\right)`;
      }
      if (tok.v === '|') {
        const inner = expr();
        need('|');
        return `\\left|${inner}\\right|`;
      }
      throw new Unreadable();
    }
    const w = word(tok.v);
    if (w.tex === 'sqrt' || w.tex === 'abs') {
      need('(');
      const inner = expr();
      need(')');
      return w.tex === 'sqrt' ? `\\sqrt{${inner}}` : `\\left|${inner}\\right|`;
    }
    if (isOp('(') && (w.fn || tok.v.length === 1)) {
      // sin(x), f(x): the call.
      i++;
      const inner = expr();
      need(')');
      return `${w.tex}\\left(${inner}\\right)`;
    }
    if (w.fn) {
      // "sin x": the next factor is the argument.
      return `${w.tex}\\left(${power()}\\right)`;
    }
    return w.tex;
  };

  /** Inside braces: a parenthesised group loses its brackets. */
  const bare = (tex: string): string => (tex.startsWith('\\left(') && tex.endsWith('\\right)') && !tex.includes(',') ? tex.slice(6, -7) : tex);

  const power = (): string => {
    if (isOp('-')) {
      i++;
      return `-${power()}`;
    }
    if (isOp('+')) {
      i++;
      return power();
    }
    const base = atom();
    if (!isOp('^')) return base;
    i++;
    let exponent: string;
    if (isOp('-')) {
      i++;
      exponent = `-${atom()}`;
    } else {
      exponent = atom();
    }
    return `${base}^{${bare(exponent)}}`;
  };

  const startsFactor = (): boolean => {
    const tok = peek();
    return tok !== undefined && (tok.t === 'num' || tok.t === 'id' || (tok.t === 'op' && (tok.v === '(' || tok.v === '|')));
  };

  const term = (): string => {
    let out = power();
    for (;;) {
      if (isOp('*')) {
        i++;
        out += `\\cdot ${power()}`;
      } else if (isOp('/')) {
        i++;
        const bottom = power();
        out = `\\frac{${bare(out)}}{${bare(bottom)}}`;
      } else if (startsFactor()) {
        out += ` ${power()}`;
      } else {
        return out;
      }
    }
  };

  function expr(): string {
    let out = term();
    while (isOp('+') || isOp('-')) {
      out += list[i++].v;
      out += term();
    }
    return out;
  }

  const all: string[] = [expr()];
  while (i < list.length) {
    const tok = list[i++];
    if (tok.t === 'op' && tok.v in RELATIONS) all.push(RELATIONS[tok.v]);
    else if (tok.t === 'op' && tok.v === ',') all.push(',');
    else throw new Unreadable();
    all.push(expr());
  }
  return all.join('');
}

/** The line as LaTeX, or null when it is not something this reads. */
export function lineToTex(line: string): string | null {
  const text = line.trim();
  if (text === '' || text.length > 300) return null;
  try {
    return parse(tokens(text));
  } catch {
    return null;
  }
}
