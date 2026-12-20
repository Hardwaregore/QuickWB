import { describe, expect, it } from 'vitest';
import { parseSolveMessage } from '../src/solve/client';
import { parseModelJson, repairJsonStrings } from '../src/solve/json';

describe('parseModelJson', () => {
  it('reads plain JSON', () => {
    expect(parseModelJson('{"a": [1, "x"]}')).toEqual({ a: [1, 'x'] });
    expect(parseModelJson('  {"a": 1}\n')).toEqual({ a: 1 });
  });

  it('reads an object inside a code fence or a sentence', () => {
    expect(parseModelJson('```json\n{"a": 1}\n```')).toEqual({ a: 1 });
    expect(parseModelJson('Here is the answer:\n{"a": {"b": 2}}\nDone.')).toEqual({ a: { b: 2 } });
  });

  it('keeps a LaTeX backslash that was not doubled', () => {
    // \s, \l, \c, \p, \( are no JSON escapes: JSON.parse would refuse the whole reply.
    // (\r, \t, \f, \b and \n before a letter ARE escapes; latex.ts restoreLatexEscapes puts those back.)
    expect(parseModelJson(String.raw`{"m": "\sqrt{2} \le \pi \cdot \left( x \)"}`)).toEqual({ m: String.raw`\sqrt{2} \le \pi \cdot \left( x \)` });
    // \u without four hex digits (\underline, \usepackage) is not one either.
    expect(parseModelJson(String.raw`{"m": "\underline{x} \usepackage{tikz}"}`)).toEqual({ m: String.raw`\underline{x} \usepackage{tikz}` });
  });

  it('leaves valid escapes alone', () => {
    expect(parseModelJson(String.raw`{"m": "a\\\\b \"q\" \u00e9 \n \/"}`)).toEqual({ m: 'a\\\\b "q" é \n /' });
    expect(parseModelJson(String.raw`{"m": "\\frac{1}{2}"}`)).toEqual({ m: String.raw`\frac{1}{2}` });
    // A doubled backslash before a letter that is not an escape stays one backslash.
    expect(parseModelJson(String.raw`{"m": "\\sqrt{2}"}`)).toEqual({ m: String.raw`\sqrt{2}` });
  });

  it('escapes raw line breaks and tabs inside strings, and drops other control characters', () => {
    expect(parseModelJson('{"m": "line one\nline two\tend\u0001"}')).toEqual({ m: 'line one\nline two\tend' });
  });

  it('gives undefined when there is no JSON', () => {
    expect(parseModelJson('')).toBeUndefined();
    expect(parseModelJson('I cannot read this.')).toBeUndefined();
    expect(parseModelJson('{"a": ')).toBeUndefined();
    expect(parseModelJson('{"a": "unterminated}')).toBeUndefined();
  });

  it('reads JSON values that are not objects as they are', () => {
    expect(parseModelJson('null')).toBeNull();
    expect(parseModelJson('[1]')).toEqual([1]);
  });
});

describe('repairJsonStrings', () => {
  it('does not touch text outside strings', () => {
    const source = '{\n\t"a": 1,\n\t"b": [true, null]\n}';
    expect(repairJsonStrings(source)).toBe(source);
  });

  it('is the identity on valid JSON', () => {
    const source = JSON.stringify({ a: 'x\\y "z"\n\t\u00e9', b: [1, { c: '\\frac{1}{2}' }] });
    expect(repairJsonStrings(source)).toBe(source);
  });
});

describe('parseSolveMessage without a schema held by the API', () => {
  const message = (text: string) => ({ stop_reason: 'end_turn', content: [{ type: 'text', text }] });

  it('reads a fenced reply with undoubled LaTeX', () => {
    const reply = '```json\n' + String.raw`{"problem": "Solve $x^2 = 2$", "steps": [{"title": "Root", "text": "Take the root.", "math": "x = \pm\sqrt{2}"}], "answer": "$x = \pm\sqrt{2}$", "graphs": [], "diagrams": []}` + '\n```';
    const result = parseSolveMessage(message(reply));
    expect(result.problem).toBe('Solve $x^2 = 2$');
    expect(result.steps).toHaveLength(1);
    expect(result.steps[0].math).toBe(String.raw`x = \pm\sqrt{2}`);
    expect(result.answer).toBe(String.raw`$x = \pm\sqrt{2}$`);
  });

  it('shows a reply in plain words as one step', () => {
    const result = parseSolveMessage(message('There is no question in this area.'));
    expect(result.steps.map((s) => s.text)).toEqual(['There is no question in this area.']);
  });

  it('refuses broken JSON rather than showing it', () => {
    expect(() => parseSolveMessage(message('{"problem": "x", "steps": ['))).toThrow('did not return a usable answer');
  });
});
