import { afterEach, describe, expect, it } from 'vitest';
import { LINE_HEIGHT, REF_FONT_PX } from '../src/core/constants';
import { fontCss, fontStack, labelPadding, layoutText, setTextMeasurer } from '../src/core/text';

// 1 REF unit per char => a char is fontSize / REF_FONT_PX * 10 world wide with this measurer.
const fixed = (text: string) => text.length * 10;

afterEach(() => setTextMeasurer(null));

describe('fonts', () => {
  it('builds CSS', () => {
    expect(fontStack('mono')).toContain('monospace');
    expect(fontStack('serif')).toContain('serif');
    expect(fontCss('sans', 100)).toMatch(/^400 100px /);
  });
});

describe('default measurer in node', () => {
  it('uses the documented estimate', () => {
    const l = layoutText('abcd', { fontSize: REF_FONT_PX, fontFamily: 'sans' }, null);
    expect(l.width).toBeCloseTo(4 * 0.55 * REF_FONT_PX, 9);
    const m = layoutText('abcd', { fontSize: REF_FONT_PX, fontFamily: 'mono' }, null);
    expect(m.width).toBeCloseTo(4 * 0.6 * REF_FONT_PX, 9);
  });
});

describe('layoutText', () => {
  it('handles empty text and newlines', () => {
    setTextMeasurer(fixed);
    const e = layoutText('', { fontSize: 20, fontFamily: 'sans' }, null);
    expect(e.lines).toEqual(['']);
    expect(e.width).toBe(0);
    expect(e.height).toBeCloseTo(20 * LINE_HEIGHT, 12);
    const l = layoutText('ab\nabcd\n', { fontSize: 100, fontFamily: 'sans' }, null);
    expect(l.lines).toEqual(['ab', 'abcd', '']);
    expect(l.width).toBe(40);
    expect(l.height).toBeCloseTo(3 * 130, 9);
    expect(l.lineHeight).toBeCloseTo(130, 9);
  });
  it('wraps on spaces and breaks long words', () => {
    setTextMeasurer(fixed);
    const st = { fontSize: 100, fontFamily: 'sans' as const };
    expect(layoutText('aa bb cc', st, 50).lines).toEqual(['aa bb', 'cc']);
    expect(layoutText('abcdefghij', st, 30).lines).toEqual(['abc', 'def', 'ghi', 'j']);
    expect(layoutText('x abcdefg y', st, 30).lines).toEqual(['x', 'abc', 'def', 'g y']);
    expect(layoutText('one\ntwo three', st, 50).lines).toEqual(['one', 'two', 'three']);
    // Zero width still makes progress, one char per line, never zero lines.
    expect(layoutText('abc', st, 0).lines).toEqual(['a', 'b', 'c']);
    expect(layoutText('', st, 0).lines).toEqual(['']);
  });
  it('is scale invariant (tiny and huge font sizes)', () => {
    setTextMeasurer(fixed);
    for (const fs of [1e-9, 1, 1e9]) {
      const s = fs / REF_FONT_PX;
      const l = layoutText('aa bb cc', { fontSize: fs, fontFamily: 'sans' }, 50 * s);
      expect(l.lines).toEqual(['aa bb', 'cc']);
      expect(Math.abs(l.width - 50 * s) / (50 * s)).toBeLessThan(1e-12);
      expect(Math.abs(l.height - 2 * fs * LINE_HEIGHT) / (fs * LINE_HEIGHT)).toBeLessThan(1e-12);
    }
  });
  it('caches measurements per family + text', () => {
    let calls = 0;
    setTextMeasurer((t) => {
      calls++;
      return t.length;
    });
    layoutText('hello', { fontSize: 10, fontFamily: 'sans' }, null);
    layoutText('hello', { fontSize: 99, fontFamily: 'sans' }, null);
    expect(calls).toBe(1);
    layoutText('hello', { fontSize: 10, fontFamily: 'serif' }, null);
    expect(calls).toBe(2);
  });
  it('survives bad input', () => {
    setTextMeasurer(() => NaN);
    const l = layoutText('abc', { fontSize: NaN, fontFamily: 'sans' }, 10);
    expect(l.lines.length).toBeGreaterThan(0);
    expect(Number.isFinite(l.width)).toBe(true);
    expect(Number.isFinite(l.height)).toBe(true);
  });
  it('labelPadding', () => {
    expect(labelPadding({ fontSize: 24 })).toBe(12);
  });
});
