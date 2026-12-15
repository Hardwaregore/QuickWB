/**
 * The text side of equation mode: what a text element holds (`$$tex$$`) and the
 * LaTeX the math field edits. Pure.
 */
import { hasProse, parseMath } from './segments';

/** Typed words that insert a template, in MathLive's syntax (`#?` is a slot). */
export const EQUATION_SHORTCUTS: Readonly<Record<string, string>> = {
  int: '\\int_{#?}^{#?}#?\\,d#?',
  iint: '\\iint_{#?}#?\\,dA',
  oint: '\\oint_{#?}#?\\,d#?',
  sum: '\\sum_{#?}^{#?}#?',
  prod: '\\prod_{#?}^{#?}#?',
  lim: '\\lim_{#?\\to#?}#?',
  sqrt: '\\sqrt{#?}',
  nthroot: '\\sqrt[#?]{#?}',
  infinity: '\\infty',
};

const PLACEHOLDER = String.raw`\\placeholder(?:\[[^\]]*\])?\{\s*\}`;
/** Nothing typed: slots, spaces and the arrow of a limit. */
const UNUSED = String.raw`(?:${PLACEHOLDER}|\\to(?![A-Za-z])|\\rightarrow(?![A-Za-z])|\s)*`;
const EMPTY_SCRIPT = new RegExp(String.raw`(?<!\\)[_^](?:\{${UNUSED}\}|${PLACEHOLDER})`, 'g');
const EMPTY_ROOT_INDEX = new RegExp(String.raw`\\sqrt\[${UNUSED}\]`, 'g');

/**
 * LaTeX for what was typed before the field could take it: the field's own
 * typing is not replayed, so its templates are filled in here.
 */
export function typedTex(typed: string): string {
  const words = Object.keys(EQUATION_SHORTCUTS).sort((a, b) => b.length - a.length);
  return typed.replace(new RegExp(`(?<![\\\\A-Za-z])(?:${words.join('|')})`, 'g'), (w) => EQUATION_SHORTCUTS[w].replaceAll('#?', '\\placeholder{}'));
}

/** Drop the optional slots (limits, powers, indices) that were left empty. */
export function dropUnusedSlots(tex: string): string {
  const out = tex
    // Typed or pasted as LaTeX: the field itself does not know it.
    .replace(/\\infinity(?![A-Za-z])/g, '\\infty')
    // A space where a command would otherwise run into the next letter (\int_{}x).
    .replace(EMPTY_SCRIPT, (_match, at: number, all: string) => (/\\[A-Za-z]+$/.test(all.slice(0, at)) ? ' ' : ''))
    .replace(EMPTY_ROOT_INDEX, '\\sqrt')
    .trim();
  // Nothing but boxes (an empty fraction or root) is no equation.
  const content = out.replace(new RegExp(PLACEHOLDER, 'g'), '').replace(/\\(?:[dt]?frac|sqrt)(?![A-Za-z])|[{}\s]/g, '');
  return content === '' ? '' : out;
}

/** The field's LaTeX for a text that is one formula, '' for no text, null for anything else. */
export function equationTex(text: string): string | null {
  const t = text.trim();
  if (t === '') return '';
  const segments = parseMath(t);
  const only = segments.length === 1 ? segments[0] : undefined;
  return only?.type === 'math' ? only.tex.replace(/^\\displaystyle(?![A-Za-z])/, '').trim() : null;
}

/** For text being typed when equation mode is switched on; null when it cannot become one equation. */
export function textToTex(text: string): string | null {
  const formula = equationTex(text);
  if (formula !== null) return formula;
  const t = text.trim();
  if (t.includes('\n')) return null;
  if (!hasProse(t) && !t.includes('$')) return t;
  const escaped = t.replace(/[\\{}$&#%_^~]/g, (c) =>
    c === '\\' ? '\\textbackslash{}' : c === '^' ? '\\textasciicircum{}' : c === '~' ? '\\textasciitilde{}' : `\\${c}`,
  );
  return `\\text{${escaped}}`;
}

/** What the element holds for the field's LaTeX. */
export function texToText(tex: string): string {
  const out = dropUnusedSlots(tex);
  return out === '' ? '' : `$$${out}$$`;
}
