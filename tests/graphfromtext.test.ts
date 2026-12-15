import { describe, expect, it } from 'vitest';
import { graphFromText } from '../src/graph/fromtext';

const kinds = (text: string): string[] | null => graphFromText(text)?.curves.map((c) => `${c.kind}:${c.expr}`) ?? null;

describe('graph from the text of a text box', () => {
  it('plots equations typed as LaTeX or plain', () => {
    expect(graphFromText('$$y=x^2$$')?.curves[0].kind).toBe('function');
    expect(graphFromText('y = x^{2}')?.curves[0].kind).toBe('function');
    expect(graphFromText('$$y=\\frac{1}{x}$$')?.curves[0].kind).toBe('function');
    expect(graphFromText('$$y=\\frac12$$')?.curves[0].kind).toBe('function');
    expect(graphFromText('$$x^2+y^2=9$$')?.curves[0].kind).toBe('implicit');
    expect(graphFromText('$$r=1+\\cos t$$')?.curves[0].kind).toBe('polar');
    expect(graphFromText('$$y=\\sqrt{x}$$')?.curves[0].kind).toBe('function');
    expect(graphFromText('$$f(x)=3x^2$$')?.curves[0].kind).toBe('function');
    expect(graphFromText('$$3x^2+1$$')?.curves[0].kind).toBe('function');
    expect(graphFromText('$$y=\\exponentialE^{x}$$')?.curves[0].kind).toBe('function');
  });

  it('makes sliders of the other letters', () => {
    expect(graphFromText('$$y=ax^2+b$$')?.params.map((p) => p.name).sort()).toEqual(['a', 'b']);
  });

  it('takes every plottable line, one curve each', () => {
    expect(kinds('y = x\ny = 2x\nhello there')?.length).toBe(2);
    expect(new Set(graphFromText('y = x\ny = 2x')?.curves.map((c) => c.color)).size).toBe(2);
  });

  it('gives null for what cannot be plotted', () => {
    expect(graphFromText('')).toBeNull();
    expect(graphFromText('$$\\int \\placeholder{}\\,d\\placeholder{}$$')).toBeNull();
    expect(graphFromText('$$y=\\placeholder{}$$')).toBeNull();
    expect(graphFromText('x < 3')).toBeNull();
  });
});

describe('LaTeX in the expression list', () => {
  it('shows pasted LaTeX as plain maths', async () => {
    const { curveToLine, parseLine, plainMath } = await import('../src/graph/model');
    expect(plainMath('$$\\left(x+6\\right)^2+\\left(y+7\\right)^2=41$$')).toBe('(x+6)^2+(y+7)^2=41');
    const parsed = parseLine('$$\\left(x+6\\right)^2+\\left(y+7\\right)^2=41$$');
    expect(parsed.ok && parsed.body.kind).toBe('implicit');
    expect(parsed.ok && parsed.body.expr).toBe('(x+6)^2+(y+7)^2=41');
    expect(curveToLine({ kind: 'implicit', expr: '$$\\left(x+6\\right)^2+y^2=41$$', expr2: '', tMin: 0, tMax: 0, color: 'ink', dashed: false, label: '' })).toBe('(x+6)^2+y^2=41');
  });
});

describe('a line as LaTeX', () => {
  it('reads the usual lines', async () => {
    const { lineToTex } = await import('../src/graph/tex');
    expect(lineToTex('y = x^2')).toBe('y=x^{2}');
    expect(lineToTex('y = 1/x')).toBe('y=\\frac{1}{x}');
    expect(lineToTex('y = (x+1)/(x-1)')).toBe('y=\\frac{x+1}{x-1}');
    expect(lineToTex('y = sin(x)')).toBe('y=\\sin\\left(x\\right)');
    expect(lineToTex('y = sqrt(x)')).toBe('y=\\sqrt{x}');
    expect(lineToTex('y = e^(-x^2)')).toBe('y=e^{-x^{2}}');
    expect(lineToTex('y = a x^2 + b')).toBe('y=a x^{2}+b');
    expect(lineToTex('r = 1 + cos(t)')).toBe('r=1+\\cos\\left(t\\right)');
    expect(lineToTex('(cos(t), sin(t))')).toBe('\\left(\\cos\\left(t\\right),\\sin\\left(t\\right)\\right)');
    expect(lineToTex('x^2 + y^2 = 9')).toBe('x^{2}+y^{2}=9');
    expect(lineToTex('y = 2pi x')).toBe('y=2 \\pi x');
  });

  it('gives null for what it cannot read', async () => {
    const { lineToTex } = await import('../src/graph/tex');
    expect(lineToTex('')).toBeNull();
    expect(lineToTex('y = (x')).toBeNull();
    expect(lineToTex('y = x $ 2')).toBeNull();
  });

  it('round-trips through the plain form the graph reads', async () => {
    const { lineToTex } = await import('../src/graph/tex');
    const { parseLine, plainMath } = await import('../src/graph/model');
    for (const line of ['y = x^2', 'y = (x+1)/(x-1)', 'y = sqrt(x)', 'x^2 + y^2 = 9', 'r = 1 + cos(t)', 'y = a x^2 + b', 'y = e^(-x^2)']) {
      const tex = lineToTex(line) ?? '';
      const back = parseLine(plainMath(tex));
      const direct = parseLine(line);
      expect(back.ok, line).toBe(true);
      expect(back.ok && direct.ok && back.body.kind).toBe(direct.ok && direct.body.kind);
    }
  });
});
