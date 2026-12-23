import { describe, expect, it } from 'vitest';
import type { App } from '../src/app';
import { defaultPrefs, styleForTool } from '../src/core/elements';
import { Store } from '../src/core/store';
import type { PathElement, Point, ToolId } from '../src/core/types';
import { MAX_WIDTH_FACTOR, MIN_WIDTH_FACTOR } from '../src/core/widths';
import { creationGesture } from '../src/tools/draw';
import type { PointerPoint, PointerSample } from '../src/tools/gesture';
import { APPLE_PENCIL_MODEL, PenStroke, TABLET_MODEL, penReading, pressureFactor, simplifyStroke, tiltFactor } from '../src/tools/penstroke';

const upright = { lean: 0.5, azimuth: 0.7 };

/** A stroke as a stylus reports it: 200 times a second. */
function line(n: number, at: (t: number) => Point, pressure: (t: number) => number, pen: { lean: number; azimuth: number } = upright): PointerPoint[] {
  return Array.from({ length: n + 1 }, (_, i) => ({ ...at(i / n), time: 1 + i * 0.005, pen: { pressure: pressure(i / n), ...pen } }));
}

const sample = (points: readonly PointerPoint[]): PointerSample => {
  const screen = points[points.length - 1];
  return { screen: { x: screen.x, y: screen.y }, world: { x: screen.x, y: screen.y }, shift: false, alt: false, coalesced: points };
};

function draw(store: Store, tool: ToolId, points: readonly PointerPoint[]): PathElement {
  const g = creationGesture({ app: {} as App, store }, sample([points[0]]), tool);
  if (!g) throw new Error('no gesture');
  for (let i = 1; i < points.length; i += 3) g.move(sample(points.slice(i, i + 3)));
  g.up(sample([points[points.length - 1]]));
  const el = store.elements[store.elements.length - 1];
  if (el.type !== 'path') throw new Error(el.type);
  return el;
}

const across = (t: number): Point => ({ x: 100 + 300 * t, y: 200 + 20 * Math.sin(8 * t) });
const middle = (w: readonly number[] | undefined): number => (w ? w[w.length >> 1] : NaN);

describe('the pencil tool', () => {
  it('follows the pressure of a stylus', () => {
    const store = new Store();
    const light = draw(store, 'pencil', line(120, across, () => 0.1));
    const normal = draw(store, 'pencil', line(120, across, () => TABLET_MODEL.mid));
    const firm = draw(store, 'pencil', line(120, across, () => 1));
    expect(middle(light.widths)).toBeLessThan(0.7);
    expect(middle(normal.widths)).toBeCloseTo(1, 1);
    expect(middle(firm.widths)).toBeCloseTo(TABLET_MODEL.maxFactor, 1);
    for (const el of [light, normal, firm]) {
      expect(el.widths!.length * 2).toBe(el.points.length);
      expect(el.points.length / 2).toBeLessThan(60); // simplified
      for (const w of el.widths!) {
        expect(w).toBeGreaterThanOrEqual(MIN_WIDTH_FACTOR);
        expect(w).toBeLessThanOrEqual(MAX_WIDTH_FACTOR);
      }
      expect(el.x).toBeCloseTo(100, 1);
      expect(el.w).toBeCloseTo(300, 1);
    }
    expect(store.overlay.draft).toBeNull();
    expect(store.canUndo).toBe(true);
  });

  it('draws broad strokes with the pen on its side', () => {
    const store = new Store();
    const flat = { lean: (62 * Math.PI) / 180, azimuth: Math.PI / 2 };
    const crosswise = draw(store, 'pencil', line(120, (t) => ({ x: 300 * t, y: 0 }), () => 0.42, flat));
    const along = draw(store, 'pencil', line(120, (t) => ({ x: 0, y: 300 * t }), () => 0.42, flat));
    expect(middle(crosswise.widths)).toBeGreaterThan(2);
    expect(middle(along.widths)).toBeCloseTo(1, 1);
  });

  it('is even for the pen tool, the highlighter, a mouse and a stylus that reports nothing', () => {
    const store = new Store();
    const points = line(60, across, (t) => t);
    expect(draw(store, 'pen', points).widths).toBeUndefined();
    expect(draw(store, 'highlighter', points).widths).toBeUndefined();
    expect(draw(store, 'pencil', points.map(({ x, y }) => ({ x, y }))).widths).toBeUndefined();
    expect(draw(store, 'pencil', line(60, across, () => 0, { lean: 0, azimuth: 0 })).widths).toBeUndefined();
  });

  it('leaves a dot for a tap', () => {
    const store = new Store();
    const el = draw(store, 'pencil', line(1, () => ({ x: 5, y: 5 }), () => 0.05));
    expect(el.points).toEqual([0, 0]);
    expect(el.widths).toEqual([1]);
  });

  it('always draws a solid line', () => {
    const prefs = { ...defaultPrefs(), dash: 'dashed' as const, fill: '#ffc9c9' };
    expect(styleForTool(prefs, 2, 'pencil')).toMatchObject({ dash: 'solid', fill: 'transparent', strokeWidth: prefs.strokeWidth / 2 });
  });

  it('shows the running stroke as it will be', () => {
    const store = new Store();
    const points = line(80, across, () => 0.8);
    const g = creationGesture({ app: {} as App, store }, sample([points[0]]), 'pencil')!;
    for (const p of points.slice(1)) {
      g.move(sample([p]));
      const draft = store.overlay.draft as PathElement;
      expect(draft.widths!.length * 2).toBe(draft.points.length);
    }
    g.cancel();
    expect(store.overlay.draft).toBeNull();
    expect(store.elements).toHaveLength(0);
  });
});

describe('penReading', () => {
  const deg = Math.PI / 180;
  it('turns the tilt of a pointer event into lean and direction', () => {
    expect(penReading({ pressure: 0.3, tiltX: 0, tiltY: 0 })).toEqual({ pressure: 0.3, lean: 0, azimuth: 0 });
    const right = penReading({ pressure: 1, tiltX: 40, tiltY: 0 });
    expect(right.lean).toBeCloseTo(40 * deg);
    expect(right.azimuth).toBeCloseTo(0);
    const towards = penReading({ pressure: 1, tiltX: 0, tiltY: 30 });
    expect(towards.lean).toBeCloseTo(30 * deg);
    expect(towards.azimuth).toBeCloseTo(Math.PI / 2);
  });
  it('survives anything', () => {
    for (const e of [{ pressure: NaN }, { pressure: 7, tiltX: 90, tiltY: -90 }, { pressure: -1, tiltX: Infinity, tiltY: NaN }]) {
      const r = penReading(e);
      expect(r.pressure).toBeGreaterThanOrEqual(0);
      expect(r.pressure).toBeLessThanOrEqual(1);
      expect(Number.isFinite(r.lean) && Number.isFinite(r.azimuth)).toBe(true);
    }
  });
});

describe('the model', () => {
  it('gives the chosen width at the usual pressure, less below and more above', () => {
    for (const m of [TABLET_MODEL, APPLE_PENCIL_MODEL]) {
      expect(pressureFactor(m, m.mid)).toBeCloseTo(1);
      expect(pressureFactor(m, 0)).toBeCloseTo(m.minFactor);
      expect(pressureFactor(m, 1)).toBeCloseTo(m.maxFactor);
      for (let p = 0; p < 1; p += 0.05) expect(pressureFactor(m, p + 0.05)).toBeGreaterThan(pressureFactor(m, p));
    }
    expect(pressureFactor(TABLET_MODEL, NaN)).toBeCloseTo(0.3);
  });
  it('ignores the way a hand usually holds a pen', () => {
    expect(tiltFactor(TABLET_MODEL, 0.7, 1, 2)).toBe(1);
    expect(tiltFactor(TABLET_MODEL, NaN, 1, 2)).toBe(1);
  });
});

describe('PenStroke', () => {
  it('hides noise in the pressure', () => {
    const s = new PenStroke(TABLET_MODEL, 4);
    for (let i = 0; i < 200; i++) s.add({ x: i, y: 0 }, { pressure: 0.42 + (i % 2 ? 0.15 : -0.15), ...upright }, 1 + i * 0.005);
    const w = s.finished().slice(60, 140);
    expect(Math.max(...w) - Math.min(...w)).toBeLessThan(0.08);
  });
  it('tapers the ends of a quick stroke', () => {
    const s = new PenStroke(TABLET_MODEL, 4);
    for (let i = 0; i <= 40; i++) s.add({ x: i * 10, y: 0 }, { pressure: 0.42, ...upright }, 1 + i * 0.005);
    const w = s.finished();
    expect(w[0]).toBeLessThan(0.6);
    expect(w[w.length - 1]).toBeLessThan(0.6);
    expect(w[20]).toBeCloseTo(1, 1);
  });
  it('takes times that stand still or run backwards', () => {
    const s = new PenStroke(TABLET_MODEL, 4);
    for (let i = 0; i < 50; i++) s.add({ x: i * 2, y: i % 3 }, { pressure: NaN, lean: Infinity, azimuth: NaN }, i % 2 ? 3 : NaN);
    expect(s.finished().every(Number.isFinite)).toBe(true);
  });
});

describe('simplifyStroke', () => {
  it('keeps a point where only the width changes', () => {
    const points = [0, 10, 20, 30, 40].map((x) => ({ x, y: 0 }));
    const kept = simplifyStroke(points, [1, 1, 2, 1, 1], 0.2, 4);
    expect(kept.points.map((p) => p.x)).toContain(20);
    expect(kept.points).toHaveLength(kept.widths.length);
    expect(simplifyStroke(points, [1, 1, 1, 1, 1], 0.2, 4).points).toHaveLength(2);
  });
});
