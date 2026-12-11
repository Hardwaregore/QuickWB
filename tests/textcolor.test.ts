import { describe, expect, it } from 'vitest';
import { NOTE_TEXT_COLOR, THEMES } from '../src/core/constants';
import { createShape, createText, defaultPrefs } from '../src/core/elements';
import { textColor } from '../src/render/renderer';

const style = (patch: Partial<ReturnType<typeof defaultPrefs>>) => ({ ...defaultPrefs(), ...patch });
const rect = (fill: string, stroke = 'ink') => createShape('rect', { x: 0, y: 0, w: 10, h: 10 }, style({ fill, stroke }));

describe('textColor', () => {
  it('uses the theme ink for unfilled shapes and text', () => {
    expect(textColor(rect('transparent'), 'dark')).toBe(THEMES.dark.ink);
    expect(textColor(createText({ x: 0, y: 0 }, 'a', style({})), 'light')).toBe(THEMES.light.ink);
  });
  it('keeps ink labels readable on pastel fills in the dark theme', () => {
    expect(textColor(rect('#a5d8ff'), 'dark')).toBe(NOTE_TEXT_COLOR);
    expect(textColor(rect('#a5d8ff'), 'light')).toBe(THEMES.light.ink);
  });
  it('uses light text on a dark fill in the light theme', () => {
    expect(textColor(rect('#1971c2'), 'light')).toBe(THEMES.dark.ink);
  });
  it('respects explicit colours and never returns transparent', () => {
    expect(textColor(rect('#a5d8ff', '#e03131'), 'dark')).toBe('#e03131');
    expect(textColor(rect('transparent', 'transparent'), 'light')).toBe(THEMES.light.ink);
    expect(textColor(createShape('note', { x: 0, y: 0, w: 10, h: 10 }, style({})), 'dark')).toBe(NOTE_TEXT_COLOR);
  });
});
