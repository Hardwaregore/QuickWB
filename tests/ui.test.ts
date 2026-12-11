import { afterEach, describe, expect, it, vi } from 'vitest';
import { formatKeys, keyBelongsToControl } from '../src/ui/dom';
import { cameraFittingRect, largestFreeRect, rectsOverlap } from '../src/ui/layout';
import { worldRectToScreen } from '../src/core/camera';

// Minimal stand-ins for the DOM classes dom.ts checks with instanceof (tests run in Node).
class FakeElement {
  isContentEditable = false;
  constructor(readonly roles: readonly string[] = []) {}
  closest(selector: string): FakeElement | null {
    return this.roles.some((r) => selector.includes(`[role="${r}"]`)) ? this : null;
  }
}
class FakeInput extends FakeElement {
  constructor(readonly type: string) {
    super();
  }
}
class FakeButton extends FakeElement {}
class FakeTextArea extends FakeElement {}
class FakeSelect extends FakeElement {}

function stubDom(): void {
  vi.stubGlobal('HTMLElement', FakeElement);
  vi.stubGlobal('HTMLInputElement', FakeInput);
  vi.stubGlobal('HTMLButtonElement', FakeButton);
  vi.stubGlobal('HTMLTextAreaElement', FakeTextArea);
  vi.stubGlobal('HTMLSelectElement', FakeSelect);
}

function stubPlatform(mac: boolean): void {
  vi.stubGlobal('navigator', {
    platform: mac ? 'MacIntel' : 'Win32',
    userAgent: mac ? 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)' : 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)',
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('formatKeys', () => {
  it('uses Ctrl and + elsewhere', () => {
    stubPlatform(false);
    expect(formatKeys('Mod+Shift+Z / Mod+Y')).toBe('Ctrl+Shift+Z / Ctrl+Y');
    expect(formatKeys('Space+Drag / Scroll')).toBe('Space+Drag / Scroll');
    expect(formatKeys('Mod+=')).toBe('Ctrl+=');
  });

  it('runs mac symbols together but separates word parts', () => {
    stubPlatform(true);
    expect(formatKeys('Mod+Shift+Z / Mod+Y')).toBe('⌘⇧Z / ⌘Y');
    expect(formatKeys('Mod+Shift+L')).toBe('⌘⇧L');
    expect(formatKeys('Shift+]')).toBe('⇧]');
    expect(formatKeys('Mod+Enter')).toBe('⌘↩');
    expect(formatKeys('Space+Drag / Scroll')).toBe('Space Drag / Scroll');
    expect(formatKeys('Mod+Scroll / Pinch')).toBe('⌘ Scroll / Pinch');
    expect(formatKeys('Arrow keys')).toBe('Arrow keys');
  });
});

describe('keyBelongsToControl', () => {
  it('gives arrows, Page keys, Space and Backspace to the opacity slider and colour input', () => {
    stubDom();
    for (const type of ['range', 'color']) {
      const input = new FakeInput(type) as unknown as EventTarget;
      for (const key of ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End', 'PageUp', 'PageDown', ' ', 'Backspace', 'Delete']) {
        expect(keyBelongsToControl(input, key)).toBe(true);
      }
      expect(keyBelongsToControl(input, 'Escape')).toBe(false);
      expect(keyBelongsToControl(input, 'p')).toBe(false);
    }
  });

  it('gives arrows and Space to radios and buttons but keeps letters and Delete for the board', () => {
    stubDom();
    const radio = new FakeButton(['radio', 'radiogroup']) as unknown as EventTarget;
    expect(keyBelongsToControl(radio, 'ArrowRight')).toBe(true);
    expect(keyBelongsToControl(radio, ' ')).toBe(true);
    expect(keyBelongsToControl(radio, 'r')).toBe(false);
    expect(keyBelongsToControl(radio, 'Delete')).toBe(false);
    const toolButton = new FakeButton() as unknown as EventTarget;
    expect(keyBelongsToControl(toolButton, 'Home')).toBe(true);
    expect(keyBelongsToControl(toolButton, 'v')).toBe(false);
  });

  it('gives every key to text fields and nothing to the canvas', () => {
    stubDom();
    expect(keyBelongsToControl(new FakeInput('text') as unknown as EventTarget, 'v')).toBe(true);
    expect(keyBelongsToControl(new FakeTextArea() as unknown as EventTarget, 'Backspace')).toBe(true);
    const canvas = new FakeElement() as unknown as EventTarget;
    expect(keyBelongsToControl(canvas, 'ArrowLeft')).toBe(false);
    expect(keyBelongsToControl(canvas, 'Backspace')).toBe(false);
    expect(keyBelongsToControl(null, 'ArrowLeft')).toBe(false);
  });
});

describe('layout helpers', () => {
  const vp = { w: 844, h: 390 };

  it('rectsOverlap ignores touching edges', () => {
    expect(rectsOverlap({ x: 0, y: 0, w: 10, h: 10 }, { x: 5, y: 5, w: 10, h: 10 })).toBe(true);
    expect(rectsOverlap({ x: 0, y: 0, w: 10, h: 10 }, { x: 10, y: 0, w: 10, h: 10 })).toBe(false);
  });

  it('largestFreeRect picks the biggest strip beside the obstacle', () => {
    // A column docked on the right (phone landscape) leaves the left part.
    expect(largestFreeRect(vp, { x: 596, y: 12, w: 236, h: 256 }, 16)).toEqual({ x: 0, y: 0, w: 580, h: 390 });
    // A bar docked at the bottom (phone portrait) leaves the part above it.
    expect(largestFreeRect({ w: 390, h: 844 }, { x: 12, y: 640, w: 366, h: 192 }, 16)).toEqual({ x: 0, y: 0, w: 390, h: 624 });
    // A top bar leaves the part below it.
    expect(largestFreeRect({ w: 1024, h: 700 }, { x: 266, y: 12, w: 492, h: 124 }, 16)).toEqual({ x: 0, y: 152, w: 1024, h: 548 });
    expect(largestFreeRect(vp, null)).toEqual({ x: 0, y: 0, w: 844, h: 390 });
    expect(largestFreeRect(vp, { x: 900, y: 0, w: 10, h: 10 })).toEqual({ x: 0, y: 0, w: 844, h: 390 });
  });

  it('cameraFittingRect centres the rect inside the area at any zoom depth', () => {
    const area = { x: 0, y: 152, w: 1024, h: 548 };
    for (const scale of [1e-9, 1, 1e9]) {
      const rect = { x: 5 * scale, y: -3 * scale, w: 40 * scale, h: 20 * scale };
      const cam = cameraFittingRect(rect, area, 40);
      const s = worldRectToScreen(cam, rect);
      expect(s.y).toBeGreaterThanOrEqual(area.y + 40 - 1e-6);
      expect(s.y + s.h).toBeLessThanOrEqual(area.y + area.h - 40 + 1e-6);
      expect(s.x + s.w / 2).toBeCloseTo(area.x + area.w / 2, 6);
      expect(s.y + s.h / 2).toBeCloseTo(area.y + area.h / 2, 6);
    }
  });
});

describe('FocusOrigin (r2-int-1, r2-int-2)', async () => {
  const { FocusOrigin } = await import('../src/ui/focusorigin');
  it('marks focus that follows a click as pointer-focused, even after pointerup', () => {
    const o = new FocusOrigin();
    const swatch = {};
    o.pointerDown();
    o.focusIn(swatch, false);
    expect(o.isPointerFocused(swatch)).toBe(true);
    // Rebuild refocus / menu returnFocus run after pointerup: still pointer modality.
    const rebuilt = {};
    o.focusIn(rebuilt, true);
    expect(o.isPointerFocused(rebuilt)).toBe(true);
  });
  it('Space and modifiers keep the modality; Tab and other keys switch to keyboard', () => {
    const o = new FocusOrigin();
    o.pointerDown();
    o.keyDown(' ');
    o.keyDown('Shift');
    const a = {};
    o.focusIn(a, false);
    expect(o.isPointerFocused(a)).toBe(true);
    o.keyDown('Tab');
    const b = {};
    o.focusIn(b, false);
    expect(o.isPointerFocused(b)).toBe(false);
    expect(o.isPointerFocused(a)).toBe(false);
  });
  it('a rebuild caused by a key keeps the clicked control pointer-focused; keyboard focus never inherits', () => {
    const o = new FocusOrigin();
    o.pointerDown();
    const swatch = {};
    o.focusIn(swatch, false);
    o.keyDown('r'); // tool shortcut rebuilds the panel
    const again = {};
    o.focusIn(again, true);
    expect(o.isPointerFocused(again)).toBe(true);
    // Focus moved elsewhere by keyboard while the old element still exists: keyboard focus.
    const other = {};
    o.focusIn(other, false);
    expect(o.isPointerFocused(other)).toBe(false);
    const next = {};
    o.focusIn(next, true);
    expect(o.isPointerFocused(next)).toBe(false);
  });
});
