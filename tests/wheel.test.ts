import { describe, expect, it } from 'vitest';
import { clampDocumentScroll, classifyWheel, WheelRouter, type WheelInput } from '../src/tools/math';

const px = (deltaY: number, wheelDeltaY?: number, deltaX = 0) => ({ deltaX, deltaY, deltaMode: 0, wheelDeltaY });

describe('classifyWheel', () => {
  it.each([
    ['Firefox mouse (lines)', { deltaX: 0, deltaY: 3, deltaMode: 1 }],
    ['page steps', { deltaX: 0, deltaY: 1, deltaMode: 2 }],
    ['Chrome Windows notch', px(100, -120)],
    ['Chrome Windows notch, one line', px(33.333, -120)],
    ['Chrome Linux notch', px(-120, 120)],
    ['Chrome macOS slow notch', px(4.000244140625, -120)],
    ['Safari macOS slow notch', px(-4.000244140625, 12)],
    ['macOS fast notches', px(12.000732421875, -360)],
    ['Safari macOS fast wheel', px(160, -480)],
    ['no wheelDelta, big step', px(100)],
  ])('%s is a mouse', (_name, sample) => {
    expect(classifyWheel(sample)).toBe('mouse');
  });

  it.each([
    ['macOS two fingers', px(3, -9)],
    ['macOS two fingers, 40 px (also a multiple of 120)', px(40, -120)],
    ['sideways', px(0, 0, 12)],
    ['diagonal', px(30, -90, -2)],
    ['Windows precision touchpad', px(7.5, -9)],
    ['no wheelDelta, small', px(2)],
    ['no wheelDelta, fraction', px(1.6)],
  ])('%s is a trackpad', (_name, sample) => {
    expect(classifyWheel(sample)).toBe('trackpad');
  });

  it('says nothing without movement', () => {
    expect(classifyWheel(px(0, 0))).toBeNull();
    expect(classifyWheel(px(NaN))).toBeNull();
  });
});

describe('WheelRouter', () => {
  const event = (time: number, sample: ReturnType<typeof px>, extra: Partial<WheelInput> = {}): WheelInput => ({
    ...sample,
    time,
    x: 10,
    y: 10,
    shift: false,
    zoomKey: false,
    ...extra,
  });
  const off = () => false;
  const on = () => true;
  const mouse = px(100, -120);
  const pad = px(3, -9);

  it('zooms for a mouse and pans for a trackpad when automatic', () => {
    expect(new WheelRouter().route(event(0, mouse), 'auto', off, 800)).toEqual({ kind: 'zoom', delta: 100 });
    expect(new WheelRouter().route(event(0, pad), 'auto', off, 800)).toEqual({ kind: 'pan', dx: 0, dy: 3 });
  });

  it('keeps one reading per scroll', () => {
    const r = new WheelRouter();
    r.route(event(0, pad), 'auto', off, 800);
    // A fast flick that looks like a wheel stays a trackpad scroll...
    expect(r.route(event(150, mouse), 'auto', off, 800).kind).toBe('pan');
    // ...until the fingers rest.
    expect(r.route(event(400, mouse), 'auto', off, 800).kind).toBe('zoom');
    expect(r.route(event(450, pad), 'auto', off, 800).kind).toBe('zoom');
  });

  it('corrects a misread when the scroll turns out to move both ways', () => {
    const r = new WheelRouter();
    r.route(event(0, px(100, -300)), 'auto', off, 800);
    expect(r.route(event(16, px(5, -15, 2)), 'auto', off, 800).kind).toBe('pan');
  });

  it('gives a small mouse notch a useful zoom step, but not a small trackpad scroll', () => {
    expect(new WheelRouter().route(event(0, px(-4.000244140625, 120)), 'auto', off, 800)).toEqual({ kind: 'zoom', delta: -40 });
    expect(new WheelRouter().route(event(0, pad), 'zoom', off, 800)).toEqual({ kind: 'zoom', delta: 3 });
  });

  it('obeys the setting', () => {
    expect(new WheelRouter().route(event(0, mouse), 'pan', off, 800).kind).toBe('pan');
    expect(new WheelRouter().route(event(0, pad), 'zoom', off, 800).kind).toBe('zoom');
    // Sideways scrolling still pans.
    expect(new WheelRouter().route(event(0, px(1, 0, 20)), 'zoom', off, 800).kind).toBe('pan');
  });

  it('pans sideways with Shift and zooms with Ctrl / pinch, also over a document', () => {
    expect(new WheelRouter().route(event(0, mouse, { shift: true }), 'auto', off, 800)).toEqual({ kind: 'pan', dx: 100, dy: 0 });
    for (const mode of ['auto', 'zoom', 'pan'] as const) {
      expect(new WheelRouter().route(event(0, mouse, { zoomKey: true }), mode, on, 800)).toEqual({ kind: 'zoom', delta: 100 });
    }
  });

  it('scrolls a document in every mode, to the end of the scroll', () => {
    for (const mode of ['auto', 'zoom', 'pan'] as const) {
      const r = new WheelRouter();
      expect(r.route(event(0, mouse), mode, on, 800)).toEqual({ kind: 'pan', dx: 0, dy: 100 });
      // Over the gap between two pages.
      expect(r.route(event(100, mouse), mode, off, 800).kind).toBe('pan');
    }
  });

  it('crosses a gap with slow notches while the pointer rests', () => {
    const r = new WheelRouter();
    r.route(event(0, mouse), 'auto', on, 800);
    expect(r.route(event(600, mouse), 'auto', off, 800).kind).toBe('pan');
    expect(r.route(event(1200, mouse, { x: 300 }), 'auto', off, 800).kind).toBe('zoom');
    r.route(event(3000, mouse), 'auto', on, 800);
    expect(r.route(event(4500, mouse), 'auto', off, 800).kind).toBe('zoom');
  });

  it('does not start scrolling a page that a zoom brings under the pointer', () => {
    const r = new WheelRouter();
    r.route(event(0, mouse), 'auto', off, 800);
    expect(r.route(event(100, mouse), 'auto', on, 800).kind).toBe('zoom');
  });

  it('turns lines and pages into pixels', () => {
    expect(new WheelRouter().route(event(0, { deltaX: 0, deltaY: 3, deltaMode: 1, wheelDeltaY: undefined }), 'pan', off, 800)).toEqual({
      kind: 'pan',
      dx: 0,
      dy: 48,
    });
  });
});

describe('document scroll ends', () => {
  it('stops with the pointer still over the document', () => {
    // Document from y -500 to 900 on screen, pointer at 400.
    expect(clampDocumentScroll(100, 400, -500, 900)).toBe(100);
    expect(clampDocumentScroll(2000, 400, -500, 900)).toBe(499);
    expect(clampDocumentScroll(-2000, 400, -500, 900)).toBe(-899);
  });

  it('never scrolls the other way when the pointer is already past an end', () => {
    expect(clampDocumentScroll(100, 950, -500, 900)).toBe(0);
    expect(clampDocumentScroll(-100, 0, 100, 900)).toBe(0);
    expect(clampDocumentScroll(0, 400, -500, 900)).toBe(0);
  });

  it('applies to a mouse wheel only', () => {
    const at = (time: number, sample: ReturnType<typeof px>): WheelInput => ({ ...sample, time, x: 10, y: 10, shift: false, zoomKey: false });
    const r = new WheelRouter();
    r.route(at(0, px(100, -120)), 'auto', () => true, 800);
    expect(r.wheelScrollsDocument).toBe(true);
    r.route(at(1000, px(3, -9)), 'auto', () => true, 800);
    expect(r.wheelScrollsDocument).toBe(false);
  });
});
