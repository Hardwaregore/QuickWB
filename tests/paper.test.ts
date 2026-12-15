import { describe, expect, it } from 'vitest';
import { createImage, createPath, createText, defaultPrefs } from '../src/core/elements';
import type { ImageElement } from '../src/core/types';
import { isPaper, paperUnder, themeOnPaper } from '../src/render/paper';

const style = { ...defaultPrefs(), strokeWidth: 2 };
const page: ImageElement = { ...createImage('pdf', { x: 0, y: 0, w: 100, h: 200 }, style), page: 1 };
const photo = createImage('img', { x: 0, y: 0, w: 100, h: 200 }, style);
const line = (x0: number, y0: number, x1: number, y1: number) => createPath([{ x: x0, y: y0 }, { x: x1, y: y1 }], style, false);

describe('ink over PDF pages', () => {
  it('knows a page from a picture', () => {
    expect(isPaper(page)).toBe(true);
    expect(isPaper(photo)).toBe(false);
  });

  it('tells whether an element is on, across or off the pages under it', () => {
    expect(paperUnder(line(20, 20, 60, 60), [page])).toBe('whole');
    expect(paperUnder(line(20, 20, 160, 60), [page])).toEqual([page]);
    expect(paperUnder(line(150, 20, 160, 60), [page])).toBeNull();
    expect(paperUnder(line(20, 20, 60, 60), [])).toBeNull();
    expect(paperUnder(page, [page])).toBeNull();
  });

  it('follows a turned page', () => {
    const turned: ImageElement = { ...page, rotation: Math.PI / 2 };
    // Turned a quarter, the page covers x -50..150, y 50..150.
    expect(paperUnder(line(-30, 90, -10, 100), [turned])).toBe('whole');
    expect(paperUnder(line(20, 10, 60, 20), [turned])).toBeNull();
  });

  it('gives the text editor light colours only for text above a page, in the dark theme', () => {
    const text = createText({ x: 10, y: 10 }, 'hi', style);
    expect(themeOnPaper(text, [page, text], 'dark')).toBe('light');
    expect(themeOnPaper(text, [text, page], 'dark')).toBe('dark');
    expect(themeOnPaper({ ...text, x: 500 }, [page, text], 'dark')).toBe('dark');
    expect(themeOnPaper(text, [photo, text], 'dark')).toBe('dark');
    expect(themeOnPaper(text, [page, text], 'light')).toBe('light');
  });
});
