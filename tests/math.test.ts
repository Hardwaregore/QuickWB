import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { LINE_HEIGHT, REF_FONT_PX } from '../src/core/constants';
import { createShape, createText, relayout } from '../src/core/elements';
import { Store } from '../src/core/store';
import { layoutText, setTextMeasurer } from '../src/core/text';
import type { ChangeKind, ShapeElement, TextElement } from '../src/core/types';
import { elementHasMath, ensureMathReady, loadMath, mathReady } from '../src/math';
import { typeset } from '../src/math/engine';
import { equationTex, texToText, textToTex, typedTex } from '../src/math/equation';
import { MAX_TEX_LENGTH, parseMath, type Segment } from '../src/math/segments';
import { compileSvg, parseTransform } from '../src/math/svg';
import { watchMath } from '../src/math/sync';
import { STYLE } from './helpers';

const formulas = (text: string): string[] =>
  parseMath(text)
    .filter((s): s is Extract<Segment, { type: 'math' }> => s.type === 'math')
    .map((s) => `${s.display ? 'D' : 'I'}:${s.tex}`);
const shown = (text: string): string =>
  parseMath(text)
    .map((s) => (s.type === 'text' ? s.text : `<${s.tex}>`))
    .join('');

describe('parseMath', () => {
  it('finds inline and display formulas in all four notations', () => {
    expect(formulas('a $x^2$ b $$y$$ c \\(z\\) d \\[w\\]')).toEqual(['I:x^2', 'D:y', 'I:z', 'D:w']);
  });
  it('leaves prices and lone dollars alone', () => {
    for (const t of ['$5 and $10', 'it costs $5', '($5-$10)', '$ x$', 'a $x $ b', '$$', '$$$$', 'US$', '$a\nb$', '\\( open', '\\[ open']) {
      expect(formulas(t), t).toEqual([]);
      expect(shown(t), t).toBe(t);
    }
    expect(formulas('$5, so $x$')).toEqual(['I:x']);
  });
  it('reads \\$ as a literal dollar, inside and outside math', () => {
    expect(formulas('\\$x$ and \\$5')).toEqual([]);
    expect(shown('\\$x$ and \\$5')).toBe('$x$ and $5');
    expect(formulas('$\\$5 + x$')).toEqual(['I:\\$5 + x']);
  });
  it('allows display math over several lines but not across a blank one', () => {
    expect(formulas('$$\nx = 1\n$$')).toEqual(['D:\nx = 1\n']);
    expect(formulas('$$x\n\ny$$')).toEqual([]);
  });
  it('keeps the source intact and bounds the length', () => {
    const t = 'p \\$ $a$ \\\\ $$b$$ q';
    expect(parseMath(t).map((s) => s.src).join('')).toBe(t);
    expect(formulas(`$${'x'.repeat(MAX_TEX_LENGTH + 1)}$`)).toEqual([]);
  });
});

describe('svg conversion', () => {
  it('composes transform lists', () => {
    expect(parseTransform('translate(10,20) scale(2,-2)')).toEqual([2, 0, 0, -2, 10, 20]);
    const m = parseTransform('rotate(90 1 1)');
    expect(m[4]).toBeCloseTo(2);
    expect(m[5]).toBeCloseTo(0);
  });
  it('inherits paint and ignores anything that is not a plain colour', () => {
    const g = compileSvg({
      kind: 'svg',
      attributes: { viewBox: '0 -800 1000 1000' },
      children: [
        {
          kind: 'g',
          attributes: { fill: 'currentColor', stroke: 'currentColor', 'stroke-width': 0 },
          children: [
            { kind: 'path', attributes: { d: 'M0 0h1' } },
            { kind: 'g', attributes: { fill: 'url(#x)' }, children: [{ kind: 'rect', attributes: { width: 5, height: 2 } }] },
            { kind: 'g', attributes: { fill: 'red' }, children: [{ kind: 'path', attributes: { d: 'M0 0' } }] },
          ],
        },
      ],
    });
    expect([g.width, g.ascent, g.descent]).toEqual([1000, 800, 200]);
    expect(g.ops.map((op) => op.fill)).toEqual(['currentColor', 'currentColor', 'red']);
  });
});

// The engine is a module-wide singleton: everything about the unloaded state runs first.
describe('layout with math', () => {
  const style = { fontSize: REF_FONT_PX, fontFamily: 'sans' as const };
  beforeAll(() => setTextMeasurer((t) => t.length * 10));
  afterAll(() => setTextMeasurer(null));

  const store = new Store();
  let text: TextElement;
  const kinds: ChangeKind[] = [];

  it('shows the source, unsplit, until the engine is loaded', () => {
    expect(mathReady()).toBe(false);
    const l = layoutText('aa $b + c$ dd', style, 40);
    expect(l.lines).toEqual(['aa', '$b + c$', 'dd']);
    expect(l.rows?.[1].parts[0]).toMatchObject({ text: '$b + c$', error: false });
    text = createText({ x: 0, y: 0 }, '$$\\frac{a}{b}$$', { ...STYLE, fontSize: REF_FONT_PX });
    expect(text.w).toBe('$$\\frac{a}{b}$$'.length * 10);
    store.addElements([text]);
    store.commit();
    store.addElements([createShape('rect', { x: 0, y: 0, w: 10, h: 10 }, STYLE)]);
    store.commit();
  });

  it('plain text is laid out exactly as before', () => {
    const l = layoutText('$5 and $10', style, null);
    expect(l.rows).toBeUndefined();
    expect(l.width).toBe(100);
    expect(layoutText('costs \\$5', style, null).rows?.[0].parts[0]).toMatchObject({ text: 'costs $5' });
    expect(layoutText('costs \\$5', style, null).lines).toEqual(['costs \\$5']);
  });

  it('re-measures the board once loaded, in every undo step, without adding one', async () => {
    store.subscribe((c) => kinds.push(...c));
    const stop = watchMath(store, () => undefined);
    await loadMath();
    expect(mathReady()).toBe(true);
    const sized = store.getElement(text.id) as TextElement;
    expect(sized.w).not.toBe(text.w);
    expect(sized.h).toBeGreaterThan(REF_FONT_PX * LINE_HEIGHT);
    expect(kinds).toEqual(['measure']);
    expect(store.hasUncommitted).toBe(false);
    store.undo();
    expect(store.elements).toHaveLength(1);
    expect((store.elements[0] as TextElement).h).toBe(sized.h);
    store.redo();
    expect(store.canRedo).toBe(false);
    stop();
  });

  it('typesets formulas and reports invalid ones', () => {
    expect(typeset('x^2', false)?.graphic?.ops.length).toBeGreaterThan(0);
    for (const bad of ['\\nope', '{', '\\def\\a{\\a}\\a', '\\href{https://example.com}{x}', '\\require{html}', '\\DeclareMathOperator{\\a}{a}']) {
      expect(typeset(bad, false)?.error, bad).toBeTruthy();
    }
    // Deep nesting fails cleanly and the engine keeps working.
    typeset(`${'{'.repeat(900)}x${'}'.repeat(900)}`, false);
    expect(typeset('y', false)?.graphic).toBeDefined();
    // So does a formula of absurd size.
    for (const huge of ['\\rule{100000em}{1em}', 'a\\kern100000000em b']) expect(typeset(huge, false)?.error, huge).toBe('Formula is too large');
    const l =layoutText('see $\\nope$', style, null);
    expect(l.errors?.[0]).toContain('nope');
    expect(l.rows?.[0].parts[1]).toMatchObject({ text: '$\\nope$', error: true });
  });

  it('makes tall lines taller and gives display math its own line', () => {
    const lh = REF_FONT_PX * LINE_HEIGHT;
    expect(layoutText('a $x$ b', style, null).height).toBeCloseTo(lh);
    expect(layoutText('a $\\dfrac{\\dfrac{1}{2}}{3}$ b', style, null).height).toBeGreaterThan(lh * 1.5);
    const l = layoutText('before $$x$$ after\n$$y$$\nlast', style, null);
    expect(l.lines).toEqual(['before', '$$x$$', 'after', '$$y$$', 'last']);
    expect(layoutText(l.lines.join('\n'), style, null).lines).toEqual(l.lines);
    expect(l.rows?.map((r) => r.baseline !== null)).toEqual([false, true, false, true, false]);
  });

  it('wraps around formulas and can shrink one that is too wide', () => {
    const wide = '$a+b+c+d+e+f+g+h$';
    const l = layoutText(`xx ${wide} yy`, style, 100);
    expect(l.lines).toEqual(['xx', wide, 'yy']);
    expect(l.width).toBeGreaterThan(100);
    expect(layoutText(wide, style, 100, { shrink: true }).width).toBeCloseTo(100);
    // Scale invariant.
    const tiny = layoutText(wide, { ...style, fontSize: 1e-9 }, 1e-9, { shrink: true });
    expect(tiny.width / 1e-9).toBeCloseTo(1);
  });

  it('grows notes to fit, and knows which elements have math', async () => {
    const note = createShape('note', { x: 0, y: 0, w: 2000, h: 10 }, { ...STYLE, fontSize: REF_FONT_PX });
    const tall = relayout<ShapeElement>({ ...note, text: '$$\\sum_{i=0}^{n} \\frac{1}{i}$$' });
    expect(tall.h).toBeGreaterThan(REF_FONT_PX * 2);
    expect(elementHasMath(tall)).toBe(true);
    expect(elementHasMath({ ...note, text: '$5' })).toBe(false);
    await ensureMathReady([tall]);
  });
});

describe('LaTeX without delimiters', () => {
  const tex = (t: string): string[] =>
    parseMath(t).flatMap((s) => (s.type === 'math' ? [s.tex] : []));

  it('takes a line that is nothing but LaTeX', () => {
    const typed = '\\int^{\\infinity}_{0}{\\frac{1}{x^{2}}}dx';
    expect(tex(typed)).toEqual([`\\displaystyle ${typed}`]);
    for (const t of ['\\pi r^2', 'E = \\frac{1}{2} m v_{max}^2', '\\sum_{n=1}^{N} a_n', '\\iint f \\, dxdy', 'x \\to \\infty']) {
      expect(tex(t), t).toHaveLength(1);
    }
    const block = '\\begin{pmatrix}\n1 & 2 \\\\\n3 & 4\n\\end{pmatrix}';
    expect(tex(`A matrix:\n${block}\ndone`)).toEqual([block]);
  });

  it('keeps every other line as text and the source intact', () => {
    for (const t of ['use \\frac for fractions', 'here \\pi is three', 'C:\\temp\\min', 'a \\n b', 'x^2 + 1', '\\nope', '50\\% of \\$5']) {
      expect(tex(t), t).toEqual([]);
    }
    const mixed = 'Area:\n\\pi r^2\nand $x$';
    expect(tex(mixed)).toEqual(['\\displaystyle \\pi r^2', 'x']);
    expect(parseMath(mixed).map((s) => s.src).join('')).toBe(mixed);
    expect(tex('$$\n\\frac{a}{b}\n$$')).toEqual(['\n\\frac{a}{b}\n']);
  });

  it('accepts \\infinity', async () => {
    await loadMath();
    expect(typeset('\\int_0^{\\infinity} x\\,dx', true)?.error).toBeUndefined();
  });
});

describe('equation mode', () => {
  it('drops the optional slots left empty and keeps the required ones', () => {
    const p = '\\placeholder{}';
    expect(texToText(`\\int_{${p}}^{${p}}x\\,d x`)).toBe('$$\\int x\\,d x$$');
    expect(texToText(`\\int_{0}^{${p}}${p}\\,d x`)).toBe(`$$\\int_{0}${p}\\,d x$$`);
    expect(texToText(`\\lim_{${p}\\to ${p}}x^{}`)).toBe('$$\\lim x$$');
    expect(texToText(`\\sqrt[${p}]{2}+a_{n}`)).toBe('$$\\sqrt{2}+a_{n}$$');
    expect(texToText(`\\frac{${p}}{${p}}`)).toBe('');
  });

  it('fills the templates into what was typed before the field was ready', () => {
    expect(typedTex('int')).toContain('\\int_{\\placeholder{}}^{\\placeholder{}}');
    expect(typedTex('x^2+\\int')).toBe('x^2+\\int');
    expect(typedTex('print')).toBe('print');
  });

  it('reads a text back as one formula', () => {
    expect(equationTex('$$\\frac12$$')).toBe('\\frac12');
    expect(equationTex('\\pi r^2')).toBe('\\pi r^2');
    expect(equationTex('')).toBe('');
    expect(equationTex('see $x$')).toBeNull();
    expect(textToTex('x^2+1')).toBe('x^2+1');
    expect(textToTex('total cost: 5%')).toBe('\\text{total cost: 5\\%}');
    expect(textToTex('two\nlines')).toBeNull();
  });
});
