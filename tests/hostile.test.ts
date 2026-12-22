/**
 * What a shared board may carry to hold up whoever opens it: each of these
 * once hung the tab or filled the memory. The inputs that could do so again run
 * in a process of their own, with little memory and little time.
 */
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { MmlMrow } from 'mathjax-full/js/core/MmlTree/MmlNodes/mrow.js';
import { describe, expect, it } from 'vitest';
import { fitting } from '../src/core/fitting';
import { layoutText, setTextMeasurer } from '../src/core/text';
import { createCompiler } from '../src/math/mathjax';
import { hasProse, parseMath } from '../src/math/segments';
import { type Ctx2D, drawGrid } from '../src/render/renderer';

const ROOT = new URL('../', import.meta.url);
const LIMIT_S = 20;

/**
 * Runs the body of an async function in a process with 700 MB and LIMIT_S
 * seconds. `load` imports a file under src/, `timed` runs something and gives
 * its result and how many milliseconds it took.
 */
function apart<T>(body: string): Promise<T> {
  const code = `
    const load = (file) => import(new URL('src/' + file, ${JSON.stringify(ROOT.href)}).href);
    const timed = (run) => { const from = performance.now(); const result = run(); return { result, ms: performance.now() - from }; };
    const times = (n, part, end = '') => part.repeat(n) + 'x' + end.repeat(n);
    const main = async () => { ${body} };
    process.stdout.write(JSON.stringify(await main()));`;
  const hook = new URL('server/render/register.mjs', ROOT).href;
  const args = ['--max-old-space-size=700', '--experimental-strip-types', '--no-warnings', '--import', hook, '--input-type=module', '-e', code];
  return new Promise((resolve, reject) => {
    execFile(process.execPath, args, { cwd: fileURLToPath(ROOT), timeout: LIMIT_S * 1000, killSignal: 'SIGKILL' }, (err, out, log) => {
      if (err) reject(new Error(err.killed ? `not done after ${LIMIT_S} s` : `the process ended: ${log.slice(0, 600)}`));
      else resolve(JSON.parse(out) as T);
    });
  });
}
const WAIT = (LIMIT_S + 10) * 1000;
interface Timed<T> {
  readonly result: T;
  readonly ms: number;
}

const times = (n: number, part: string, end = ''): string => `${part.repeat(n)}x${end.repeat(n)}`;

describe('formulas', () => {
  it.concurrent.each([
    ['\\pmb', String.raw`times(20, '\\pmb{', '}')`],
    ['\\centernot', String.raw`times(30, '\\centernot{', '}')`],
    ['\\xrightarrow', String.raw`times(30, '\\xrightarrow{', '}')`],
  ])('refuses endlessly nested %s, and typesets the next one', async (_name, tex) => {
    const [hostile, next] = await apart<[Timed<string>, string | null]>(`
      const compile = (await load('math/mathjax.ts')).createCompiler();
      return [timed(() => compile(${tex}, false).error ?? 'typeset'), compile('\\\\frac{a}{b}', false).error ?? null];`);
    expect(hostile.result).toBe('Formula is too complex');
    expect(hostile.ms).toBeLessThan(4000);
    expect(next).toBeNull();
  }, WAIT);

  it('hundreds of short ones do not take the most each', async () => {
    const { result, ms } = await apart<Timed<string[]>>(`
      const compile = (await load('math/mathjax.ts')).createCompiler();
      return timed(() => Array.from({ length: 100 }, (_, i) => compile(times(20, '\\\\pmb{', '_{' + i + '}}'), false).error ?? 'typeset'));`);
    expect(new Set(result)).toEqual(new Set(['Formula is too complex']));
    expect(ms).toBeLessThan(5000);
  }, WAIT);

  it('what a formula may take grows with its length', () => {
    const compile = createCompiler();
    // Some 3,000,000 steps for 67 characters; the same steps are fine for a page of chemistry.
    expect(compile(times(11, '\\pmb{', '}'), false).error).toBe('Formula is too complex');
    expect(compile(`\\pmb{${'\\ce{^{227}_{90}Th+} '.repeat(99)}}`, false).error).toBeUndefined();
    // Short, and as much for each character as ordinary ones ever need.
    for (const tex of [
      'x',
      '\\ce{^0_{-1}n^{-}}',
      '\\pmb{\\ce{^0_{-1}n^{-}}}',
      '\\pmb{\\pmb{\\pmb{x}}}',
      '\\xrightarrow{\\xrightarrow{\\xrightarrow{a}}}',
      '\\LaTeX',
      '\\pmb{\\frac{a}{b}}\\centernot\\implies',
      '\\begin{CD}A@>a>>B\\\\@VVbV@VVcV\\\\C@>d>>D\\end{CD}',
      '\\begin{pmatrix}1&2&3\\\\4&5&6\\\\7&8&9\\end{pmatrix}',
      '\\ce{Zn^2+ <=>[+ 2OH-][+ 2H+] $\\underset{\\text{amphoteres Hydroxid}}{\\ce{Zn(OH)2 v}}$}',
    ]) {
      expect(compile(tex, true).error, tex).toBeUndefined();
    }
  });

  it('all formulas of one text share a limit', async () => {
    const { result, ms } = await apart<Timed<string[]>>(`
      const { layoutText } = await load('core/text.ts');
      await (await load('math/engine.ts')).loadMath();
      // Two hundred of 1,700 characters, each as slow as its length allows.
      const text = Array.from({ length: 200 }, (_, i) => '$' + ('\\\\pmb{'.repeat(9) + i + '}'.repeat(9)).repeat(29) + '$').join(' ');
      return timed(() => layoutText(text, { fontSize: 20, fontFamily: 'sans' }, null).errors);`);
    expect(result).toHaveLength(200);
    expect(result[0]).toBe('Formula is too complex');
    expect(result[199]).toBe('Too many formulas in one text');
    expect(ms).toBeLessThan(8000);
  }, WAIT);

  it('as many ordinary formulas as a text can have are typeset', async () => {
    const errors = await apart<string[]>(`
      const { layoutText } = await load('core/text.ts');
      await (await load('math/engine.ts')).loadMath();
      const texts = [
        (i) => 'x_{' + i + '}',
        (i) => '\\\\ce{' + i + 'H2O + CO2 -> H2CO3}',
        (i) => '\\\\begin{aligned}' + Array(10).fill('\\\\int_0^{\\\\infty} e^{-x^2}\\\\,dx&=\\\\frac{\\\\sqrt{\\\\pi}}{2}+' + i).join('\\\\\\\\') + '\\\\end{aligned}',
      ].map((f) => Array.from({ length: 200 }, (_, i) => '$' + f(i) + '$').join(' '));
      return texts.flatMap((text) => layoutText(text, { fontSize: 20, fontFamily: 'sans' }, null).errors);`);
    expect(errors).toEqual([]);
  }, WAIT);

  it('refuses no formula for its length', () => {
    const compile = createCompiler();
    for (const tex of [
      `\\ce{${times(85, 'H2O + CO2 -> H2CO3 + ')}}`,
      `\\ce{${'SO4^2- + Ba^2+ -> BaSO4 v '.repeat(70)}}`,
      times(990, 'a+'),
      times(1990, '('),
      times(390, '(a+b)'),
      times(95, '\\color{red}{\\alpha}+'),
      times(64, '\\displaystyle\\sum_{i=1}^{n}x_i+'),
      times(60, '{', '}'),
      `\\begin{matrix}${times(150, '\\small x\\\\')}\\end{matrix}`,
      '\\pmb{\\pmb{x}}\\centernot\\to\\xrightarrow[a]{b}',
    ]) {
      expect(compile(tex, true).error, tex).toBeUndefined();
    }
  });

  it('an operator does not count all of its row to see if it is alone', () => {
    let asked = 0;
    const row = (n: number, space: boolean) => ({
      childNodes: Array.from({ length: n }, () => ({
        get isSpacelike() {
          asked++;
          return space;
        },
      })),
    });
    const count = (of: object): number => (MmlMrow.prototype as unknown as { nonSpaceLength(): number }).nonSpaceLength.call(of);
    expect(count(row(5, true))).toBe(0);
    expect(count(row(1, false))).toBe(1);
    asked = 0;
    expect(count(row(2000, false))).toBeGreaterThan(1);
    expect(asked).toBeLessThan(10);
  });
});

describe('very long text', () => {
  it.concurrent.each([
    ['beginnings without ends', String.raw`() => segments.parseMath('\\begin{a}the\n'.repeat(80_000)).length`, 1],
    ['braces in every environment', String.raw`() => segments.parseMath(('\\begin{a}\n'.repeat(80) + times(550, '{', '}') + ' the\n\\end{a}\n').repeat(120)).length`, 1],
    ['a word of a million letters', `() => text.layoutText('x'.repeat(1e6), style, 100_000).lines.length`, 111],
    ['a million short words', `() => text.layoutText('x '.repeat(5e5), style, 1e6).lines.length`, 11],
    ['a word beside a formula', `() => text.layoutText('$x$ ' + 'x'.repeat(2e5), style, 100_000).lines.length`, 24],
    ['words beside a formula', `() => text.layoutText('$x$ ' + 'x '.repeat(2e5), style, 100_000).lines.length`, 45],
    ['spaces after a formula', `() => text.layoutText('$$x$$' + ' '.repeat(4e5), style, null).lines.length`, 1],
    ['a line for each letter', `() => text.layoutText('x'.repeat(1e6), style, 1).lines.length`, 1e6],
    ['a line for each letter after a formula', `() => text.layoutText('$x$ ' + 'x'.repeat(3e5), style, 1).lines.length`, 300_001],
  ])('%s', async (_name, run, length) => {
    const { result, ms } = await apart<Timed<number>>(`
      const [segments, text] = [await load('math/segments.ts'), await load('core/text.ts')];
      const style = { fontSize: 20, fontFamily: 'sans' };
      return timed(${run});`);
    expect(result).toBe(length);
    expect(ms).toBeLessThan(2500);
  }, WAIT);

  it('breaks long lines where trying every length would', () => {
    // Letters of 1 to 7 units, all of them multiples of the text's scale.
    setTextMeasurer((t) => Array.from(t).reduce((sum, c) => sum + 1 + ((c.codePointAt(0) ?? 0) % 7), 0));
    try {
      const style = { fontSize: 100, fontFamily: 'sans' } as const;
      const letters = Array.from({ length: 3000 }, (_, i) => String.fromCharCode(97 + ((i * i) % 26))).join('');
      const words = letters.replace(/j|q/g, ' ');
      const width = (line: string): number => layoutText(line, style, null).width;
      for (const most of [30, 700, 2500]) {
        for (const text of [letters, words, `${words} ${letters} ${words}`]) {
          const lines = layoutText(text, style, most).lines;
          expect(lines.join('').replaceAll(' ', '')).toBe(text.replaceAll(' ', ''));
          lines.forEach((line, i) => {
            expect(width(line)).toBeLessThanOrEqual(most);
            // The next letter, or the next word, had no room.
            const next = lines[i + 1];
            if (next !== undefined) expect(width(text.includes(`${line}${next}`) ? line + next[0] : `${line} ${next.split(' ')[0]}`)).toBeGreaterThan(most);
          });
        }
      }
    } finally {
      setTextMeasurer(null);
    }
  });

  it('fitting finds the last length that fits', () => {
    for (const n of [0, 1, 99, 100, 101, 1000]) {
      for (const most of [0, 1, 50, 99, 100, 101, 163, 700, 999, 1000, 5000]) {
        let tried = 0;
        const found = fitting(n, (k) => {
          expect(k).toBeGreaterThan(0);
          expect(k).toBeLessThanOrEqual(n);
          tried++;
          return k <= most;
        });
        expect(found).toBe(Math.min(n, most));
        expect(tried).toBeLessThan(125);
      }
    }
  });

  it('environments and braces are read as ever', () => {
    expect(parseMath('a\n\\begin{matrix}1\\end{matrix}\n\\begin{matrix}2\\end{matrix}\nb')).toHaveLength(5);
    expect(parseMath('\\begin{matrix}\n1\\\\2\n\\end{matrix}\n\\end{matrix}').map((s) => s.type)).toEqual(['math', 'text']);
    // Its end is too far away.
    expect(parseMath(`\\begin{matrix}\\alpha\n${'1&2\\\\\n'.repeat(400)}\\end{matrix}`).map((s) => s.type)).toEqual(['text']);
    expect(hasProse('\\text{the {cat} sat} x')).toBe(false);
    expect(hasProse('{a}} the {b')).toBe(true);
    expect(hasProse('{ the {b}')).toBe(true);
  });
});

describe('drawing', () => {
  it.concurrent.each([
    ['an ellipse as thick as it is wide', `{ type: 'ellipse', x: 400 - R, y: 300 - R, w: 2 * R, h: 2 * R }, 2 * R`, 1e5],
    ['a dotted one', `{ type: 'ellipse', x: 400 - R, y: 300 - R, w: 2 * R, h: 2 * R }, 2 * R, 'dotted'`, 1e5],
    ['a round rectangle', `{ type: 'rect', x: 400 - R, y: 300 - R, w: 2 * R, h: 2 * R, style: { cornerRadius: R } }, 2 * R`, 1e5],
    [
      'a scribble far beyond the window',
      `{ type: 'path', points: Array.from({ length: 2e5 }, (_, i) => (i % 2 ? ((i >> 1) % 2 ? 1e5 : -1e5) : (i >> 1) % 797)) }, 9e4`,
      5e6,
    ],
  ])('%s', async (_name, element, most) => {
    const { result, ms } = await apart<Timed<number>>(`
      const [{ sanitizeElements }, { renderScene }] = [await load('core/serialize.ts'), await load('render/renderer.ts')];
      const R = 1e12;
      const draw = ({ style, ...el }, strokeWidth, dash = 'solid') => {
        const all = { stroke: '#000000', fill: 'transparent', strokeWidth, dash, opacity: 1, fontSize: 20, fontFamily: 'sans', ...style };
        const elements = sanitizeElements([{ id: 'a', x: 0, y: 0, w: 800, h: 600, rotation: 0, ...el, style: all }]);
        let calls = 0;
        const known = { getLineDash: () => [] };
        const ctx = new Proxy({}, { get: (_, name) => known[name] ?? (() => void calls++), set: () => true });
        renderScene(ctx, elements, { x: 0, y: 0, z: 1 }, { w: 800, h: 600 }, { theme: 'light', pixelRatio: 1, images: null });
        return calls;
      };
      return timed(() => draw(${element}));`);
    expect(result).toBeGreaterThan(0);
    expect(result).toBeLessThan(most);
    expect(ms).toBeLessThan(5000);
  }, WAIT);

  it('the dot grid ends, wherever the camera is', () => {
    let dots = 0;
    const ctx = new Proxy({} as Ctx2D, {
      get: (_, name) => () => {
        if (name === 'arc' && ++dots > 50_000) throw new Error('endless dots');
      },
      set: () => true,
    });
    const at = (x: number, y: number, z: number): number => {
      dots = 0;
      drawGrid(ctx, { x, y, z }, { w: 1400, h: 900 }, 'light', 2);
      return dots;
    };
    at(-5.939833389750231e29, 0, 769082075734.8816);
    at(118332749033.0486, 0, 757501499514.0746);
    for (let i = 0; i < 4000; i++) {
      const x = (i % 2 ? 1 : -1) * 10 ** ((i * 0.618034) % 1 * 30);
      at(x, -x / 3, 10 ** (((i * 0.414214) % 1) * 24 - 12));
    }
    // As ever where there are digits enough.
    expect(at(0, 0, 1)).toBeGreaterThan(20);
    expect(at(1e9 + 0.3, -1e9, 1.7)).toBeGreaterThan(20);
    expect(at(0.1, 0.1, 1e-12)).toBeGreaterThan(20);
  });
});
