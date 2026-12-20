import { describe, expect, it } from 'vitest';
import * as server from '../server/mcp-elements.ts';
import { boardSvg } from '../server/mcp-svg.ts';
import { mergeProps } from '../server/liveops.ts';
import { changedFields, setOp } from '../src/collab/livediff';
import { applyStyle } from '../src/core/actions';
import {
  boxCornerRadius,
  cornerRadiusValue,
  cornerShare,
  defaultCornerShare,
  diamondFillets,
  labelInset,
  MAX_CORNER_RADIUS,
  takesCornerRadius,
} from '../src/core/corners';
import { cloneElement, createShape, defaultPrefs, relayout, resizeElements, styleForTool } from '../src/core/elements';
import { sanitizeElements, sanitizeStyle } from '../src/core/serialize';
import { Store } from '../src/core/store';
import type { ShapeElement, Style, WBElement } from '../src/core/types';
import { elementScreenOutline } from '../src/render/renderer';
import { STYLE } from './helpers';

const shape = (type: ShapeElement['type'], w: number, h: number, style: Partial<Style> = {}, text = ''): ShapeElement => ({
  id: `${type}-${w}-${h}`,
  type,
  x: 0,
  y: 0,
  w,
  h,
  rotation: 0,
  style: { ...STYLE, ...style },
  text,
});

/** Screen points of an element's outline at a camera. */
function outline(el: WBElement, z = 1, cx = 0, cy = 0): number[] {
  const p = elementScreenOutline(el, { x: cx, y: cy, z }, { w: 4000, h: 4000 }, 4000);
  return p.subs.flatMap((s) => s.pts);
}

describe('corner radius values', () => {
  it('keeps finite numbers clamped to 0..0.5 and drops everything else', () => {
    expect(cornerRadiusValue(0.25)).toBe(0.25);
    expect(cornerRadiusValue(0)).toBe(0);
    expect(cornerRadiusValue(7)).toBe(MAX_CORNER_RADIUS);
    expect(cornerRadiusValue(-3)).toBe(0);
    for (const bad of [NaN, Infinity, -Infinity, '0.2', null, undefined, {}, [0.1], true]) expect(cornerRadiusValue(bad)).toBeUndefined();
  });

  it('applies to rect, diamond and note only', () => {
    expect(['rect', 'diamond', 'note'].every(takesCornerRadius)).toBe(true);
    expect(['ellipse', 'text', 'line', 'path', 'image', 'file', 'graph', 'pen', 'select'].some(takesCornerRadius)).toBe(false);
  });

  it('without a value, rects and notes keep the radius they always had', () => {
    // The formulas the renderer used before the setting existed.
    for (const [w, h, sw] of [[200, 100, 2], [2000, 1500, 2], [50, 80, 0], [1e-9, 3e-9, 1e-11], [1e11, 2e11, 4e8]]) {
      const m = Math.min(w, h);
      expect(boxCornerRadius('rect', w, h, { strokeWidth: sw })).toBe(sw > 0 ? Math.min(m * 0.08, 12 * sw) : m * 0.08);
      expect(boxCornerRadius('note', w, h, { strokeWidth: sw })).toBe(m * 0.04);
    }
  });

  it('with a value, the radius is that share of the shorter side at any size', () => {
    for (const k of [1e-12, 1, 1e12]) {
      expect(boxCornerRadius('rect', 300 * k, 120 * k, { strokeWidth: 2 * k, cornerRadius: 0.25 })).toBeCloseTo(30 * k, 6 + Math.log10(1 / k));
      expect(boxCornerRadius('note', 300 * k, 120 * k, { strokeWidth: 2 * k, cornerRadius: 9 })).toBe(60 * k);
    }
  });

  it('shows the share an element is drawn with', () => {
    expect(cornerShare(shape('rect', 200, 100))).toBeCloseTo(0.08);
    // A large rect: the old 12 * strokeWidth cap.
    expect(cornerShare(shape('rect', 2000, 1000))).toBeCloseTo(24 / 1000);
    expect(cornerShare(shape('note', 200, 200))).toBeCloseTo(0.04);
    expect(cornerShare(shape('diamond', 200, 200))).toBe(0);
    expect(cornerShare(shape('ellipse', 200, 200, { cornerRadius: 0.3 }))).toBe(0);
    expect(cornerShare(shape('diamond', 200, 200, { cornerRadius: 0.3 }))).toBe(0.3);
    expect(cornerShare(shape('rect', 0, 0))).toBe(defaultCornerShare('rect'));
  });
});

describe('rounded diamonds', () => {
  it('stay sharp without a share, on an empty box, or with nonsense', () => {
    expect(diamondFillets(100, 60, 0)).toBeNull();
    expect(diamondFillets(0, 60, 0.3)).toBeNull();
    expect(diamondFillets(100, 0, 0.3)).toBeNull();
    expect(diamondFillets(NaN, 60, 0.3)).toBeNull();
    expect(diamondFillets(100, 60, NaN)).toBeNull();
  });

  it('round each corner with an arc tangent to both edges, inside the box', () => {
    const w = 160;
    const h = 90;
    const f = diamondFillets(w, h, 0.3)!;
    expect(f).toHaveLength(4);
    const e = Math.hypot(w, h) / 2;
    const vs = [[w / 2, 0], [w, h / 2], [w / 2, h], [0, h / 2]];
    f.forEach((c, i) => {
      const [vx, vy] = vs[i];
      // Ends of the arc lie on the edges, 0.3 of the edge from the vertex.
      for (const t of [c.from, c.to]) {
        const px = c.cx + c.r * Math.cos(t);
        const py = c.cy + c.r * Math.sin(t);
        expect(Math.hypot(px - vx, py - vy)).toBeCloseTo(0.3 * e, 6);
        expect(px).toBeGreaterThanOrEqual(-1e-9);
        expect(px).toBeLessThanOrEqual(w + 1e-9);
        expect(py).toBeGreaterThanOrEqual(-1e-9);
        expect(py).toBeLessThanOrEqual(h + 1e-9);
      }
      expect(c.to).toBeGreaterThan(c.from);
    });
    // A square diamond rounded all the way is the circle touching the edge midpoints.
    const round = diamondFillets(100, 100, 0.5)!;
    for (const c of round) {
      expect(c.cx).toBeCloseTo(50, 9);
      expect(c.cy).toBeCloseTo(50, 9);
      expect(c.r).toBeCloseTo(50 / Math.SQRT2, 9);
    }
  });

  it('scale with the diamond', () => {
    const a = diamondFillets(160, 90, 0.2)!;
    const b = diamondFillets(160e9, 90e9, 0.2)!;
    a.forEach((c, i) => {
      expect(b[i].r / c.r).toBeCloseTo(1e9, 0);
      expect(b[i].from).toBeCloseTo(c.from, 9);
    });
  });
});

describe('label room', () => {
  it('is 0 without a corner radius, so old labels keep their width', () => {
    for (const t of ['rect', 'note', 'diamond', 'ellipse'] as const) expect(labelInset(shape(t, 200, 100))).toBe(0);
  });

  it('grows with the radius and stays within half the width', () => {
    expect(labelInset(shape('rect', 200, 100, { cornerRadius: 0.5 }))).toBeCloseTo((1 - Math.SQRT1_2) * 50);
    expect(labelInset(shape('note', 200, 100, { cornerRadius: 0.1 }))).toBeCloseTo((1 - Math.SQRT1_2) * 10);
    // A square diamond rounded all the way: the side corner pulls in to the circle.
    expect(labelInset(shape('diamond', 100, 100, { cornerRadius: 0.5 }))).toBeCloseTo(50 - 50 / Math.SQRT2);
    expect(labelInset(shape('ellipse', 100, 100, { cornerRadius: 0.5 }))).toBe(0);
    for (const t of ['rect', 'note', 'diamond'] as const) {
      expect(labelInset(shape(t, 30, 1000, { cornerRadius: 0.5 }))).toBeLessThanOrEqual(15);
    }
  });
});

describe('cornerRadius in saved data', () => {
  it('sanitizeStyle keeps a valid value, clamps a wild one, drops an unusable one', () => {
    expect(sanitizeStyle({ ...STYLE, cornerRadius: 0.2 }, STYLE).cornerRadius).toBe(0.2);
    expect(sanitizeStyle({ ...STYLE, cornerRadius: 3 }, STYLE).cornerRadius).toBe(0.5);
    expect(sanitizeStyle({ ...STYLE, cornerRadius: -1 }, STYLE).cornerRadius).toBe(0);
    for (const bad of [NaN, null, 'round', {}, Infinity]) {
      expect('cornerRadius' in sanitizeStyle({ ...STYLE, cornerRadius: bad }, STYLE)).toBe(false);
    }
    // Absent stays absent: no key holding undefined (live diffs compare keys).
    expect(Object.keys(sanitizeStyle(STYLE, STYLE))).not.toContain('cornerRadius');
    // Prefs fall back to the previous value.
    expect(sanitizeStyle({ cornerRadius: 'x' }, { ...STYLE, cornerRadius: 0.1 }).cornerRadius).toBe(0.1);
  });

  it('old elements come through unchanged; only shapes with corners keep a radius', () => {
    const old = [shape('rect', 100, 50), shape('note', 200, 200), shape('diamond', 80, 80)].map((el, i) => ({ ...el, id: `o${i}` }));
    expect(sanitizeElements(JSON.parse(JSON.stringify(old)))).toEqual(old);
    const raw = [
      { ...shape('rect', 100, 50, { cornerRadius: 0.3 }), id: 'r' },
      { ...shape('ellipse', 100, 50, { cornerRadius: 0.3 }), id: 'e' },
      { id: 'l', type: 'line', x: 0, y: 0, w: 10, h: 0, rotation: 0, style: { ...STYLE, cornerRadius: 0.3 }, points: [0, 0, 10, 0] },
      { ...shape('note', 100, 50), id: 'n', style: { ...STYLE, cornerRadius: Number.MAX_VALUE } },
    ];
    const [r, e, l, n] = sanitizeElements(JSON.parse(JSON.stringify(raw)));
    expect(r.style.cornerRadius).toBe(0.3);
    expect('cornerRadius' in e.style).toBe(false);
    expect('cornerRadius' in l.style).toBe(false);
    expect(n.style.cornerRadius).toBe(0.5);
  });

  it('survives a .qwb / clipboard round trip, cloning and resizing', () => {
    const el = { ...createShape('diamond', { x: 0, y: 0, w: 100, h: 60 }, { ...STYLE, cornerRadius: 0.35 }) };
    const [back] = sanitizeElements(JSON.parse(JSON.stringify([el])));
    expect(back).toEqual(el);
    expect(cloneElement(el, 5, 5).style.cornerRadius).toBe(0.35);
    const { elements } = resizeElements([el], { cx: 50, cy: 30, w: 100, h: 60, rotation: 0 }, 'se', { x: 300, y: 300 }, { keepAspect: false, fromCenter: false });
    expect(elements[0].w).toBeGreaterThan(el.w);
    expect(elements[0].style.cornerRadius).toBe(0.35);
  });
});

describe('new shapes and the style panel', () => {
  const prefs = { ...defaultPrefs(), cornerRadius: 0.3 };

  it('the picked radius goes to new rects, diamonds and notes only', () => {
    for (const tool of ['rect', 'diamond', 'note'] as const) expect(styleForTool(prefs, 3, tool).cornerRadius).toBe(0.3);
    for (const tool of ['ellipse', 'pen', 'highlighter', 'line', 'arrow', 'text', 'select'] as const) {
      expect('cornerRadius' in styleForTool(prefs, 3, tool)).toBe(false);
    }
    // Nothing picked yet: new shapes keep the old look.
    expect('cornerRadius' in styleForTool(defaultPrefs(), 1, 'rect')).toBe(false);
  });

  it('a slider drag previews without history and ends as one undo step', () => {
    const s = new Store();
    s.setViewport({ w: 1000, h: 800 });
    const r = shape('rect', 100, 50);
    const el = { ...shape('ellipse', 100, 50), id: 'e' };
    const d = { ...shape('diamond', 100, 50), id: 'd' };
    s.addElements([r, el, d]);
    s.commit();
    s.setSelection([r.id, 'e', 'd']);
    const before = s.elements;
    for (const v of [0.1, 0.2, 0.33]) applyStyle(s, { cornerRadius: v }, { preview: true });
    expect(s.hasUncommitted).toBe(true);
    expect(s.getElement(r.id)!.style.cornerRadius).toBe(0.33);
    applyStyle(s, { cornerRadius: 0.4 });
    expect(s.hasUncommitted).toBe(false);
    expect(s.prefs.cornerRadius).toBe(0.4);
    expect(s.getElement(r.id)!.style.cornerRadius).toBe(0.4);
    expect(s.getElement('d')!.style.cornerRadius).toBe(0.4);
    // The ellipse of the mixed selection is left alone (same object).
    expect(s.getElement('e')).toBe(el);
    // One undo step back to before the drag.
    s.undo();
    expect(s.elements).toBe(before);
    expect('cornerRadius' in s.getElement(r.id)!.style).toBe(false);
    s.redo();
    expect(s.getElement(r.id)!.style.cornerRadius).toBe(0.4);
  });

  it('clamps what the panel sends and ignores nonsense', () => {
    const s = new Store();
    const r = shape('rect', 100, 50);
    s.addElements([r]);
    s.commit();
    s.setSelection([r.id]);
    applyStyle(s, { cornerRadius: 2 });
    expect(s.getElement(r.id)!.style.cornerRadius).toBe(0.5);
    applyStyle(s, { cornerRadius: NaN });
    expect(s.getElement(r.id)!.style.cornerRadius).toBe(0.5);
    expect(s.prefs.cornerRadius).toBe(0.5);
  });

  it('a rounded note wraps its text narrower and grows to fit; without a radius nothing changes', () => {
    const text = 'a few words that wrap over several lines in a sticky note';
    const plain = { ...shape('note', 200, 60, { fontSize: 20 }), text };
    const rounded = { ...plain, style: { ...plain.style, cornerRadius: 0.5 } };
    const a = relayout(plain);
    const b = relayout(rounded);
    expect(b.h).toBeGreaterThanOrEqual(a.h);
    // Grown far enough that the label still fits with the corners of the new height.
    const again = relayout(b);
    expect(again.h).toBe(b.h);
  });
});

describe('drawing', () => {
  it('draws a rect without cornerRadius exactly as with the share it always had', () => {
    const plain = shape('rect', 240, 100);
    const share = 0.08;
    expect(outline(plain)).toEqual(outline({ ...plain, style: { ...plain.style, cornerRadius: share } }));
  });

  it('a rounded diamond stays inside its box and keeps its shape at any zoom', () => {
    const sharp = shape('diamond', 160, 90);
    expect(outline(sharp)).toHaveLength(8);
    const round = { ...sharp, style: { ...sharp.style, cornerRadius: 0.4 } };
    const pts = outline(round);
    expect(pts.length).toBeGreaterThan(16);
    for (let i = 0; i < pts.length; i += 2) {
      expect(pts[i]).toBeGreaterThanOrEqual(-1e-6);
      expect(pts[i]).toBeLessThanOrEqual(160 + 1e-6);
      expect(pts[i + 1]).toBeGreaterThanOrEqual(-1e-6);
      expect(pts[i + 1]).toBeLessThanOrEqual(90 + 1e-6);
    }
    // The side corner pulls in by labelInset.
    const right = Math.max(...pts.filter((_, i) => i % 2 === 0));
    expect(160 - right).toBeCloseTo(labelInset(round), 1);
    // Deep zoom: a microscopic diamond on screen looks like the normal one.
    const tiny = { ...round, w: 160e-9, h: 90e-9 };
    const deep = outline(tiny, 1e9);
    expect(Math.max(...deep.filter((_, i) => i % 2 === 0))).toBeCloseTo(right, 3);
  });
});

describe('live boards', () => {
  it('a corner radius removed by undo is sent as null, which reads as absent', () => {
    const base = shape('rect', 100, 50, { cornerRadius: 0.3 });
    const { cornerRadius: _gone, ...style } = base.style;
    const local: ShapeElement = { ...base, style };
    const fields = changedFields(base, local);
    expect(fields).toEqual(new Set(['style.cornerRadius']));
    const op = setOp(local, fields as Set<string>);
    expect(op).toEqual({ t: 'set', id: base.id, props: { style: { cornerRadius: null } } });
    // The server merges it; every client sanitises what it receives.
    const merged = mergeProps(base as unknown as Record<string, unknown>, (op as { props: Record<string, unknown> }).props);
    const [seen] = sanitizeElements([merged]);
    expect(seen).toEqual(local);
    // And a new value travels as itself.
    expect(setOp(base, new Set(['style.cornerRadius']))).toEqual({ t: 'set', id: base.id, props: { style: { cornerRadius: 0.3 } } });
  });
});

describe('MCP server', () => {
  it('mirrors the client geometry', () => {
    const cases: ['rect' | 'note' | 'diamond', number, number, Partial<Style>][] = [
      ['rect', 200, 100, {}],
      ['rect', 2000, 100, { strokeWidth: 0 }],
      ['rect', 200, 100, { cornerRadius: 0.37 }],
      ['note', 200, 300, {}],
      ['note', 200, 300, { cornerRadius: 0.5 }],
      ['diamond', 160, 90, { cornerRadius: 0.2 }],
      ['diamond', 160, 90, {}],
      ['diamond', 1e-6, 3e-6, { cornerRadius: 0.5 }],
    ];
    for (const [type, w, h, st] of cases) {
      const el = shape(type, w, h, st);
      expect(server.labelInset(type, w, h, el.style)).toBe(labelInset(el));
      if (type !== 'diamond') expect(server.boxCornerRadius(type, w, h, el.style)).toBe(boxCornerRadius(type, w, h, el.style));
      else expect(server.diamondFillets(w, h, el.style.cornerRadius ?? 0)).toEqual(diamondFillets(w, h, el.style.cornerRadius ?? 0));
    }
  });

  it('grows a rounded note as the client does', () => {
    const text = 'a few words that wrap over several lines in a sticky note';
    const style = { ...styleForTool({ ...defaultPrefs(), cornerRadius: 0.5 }, 1, 'note') };
    const client = relayout({ ...createShape('note', { x: 0, y: 0, w: 200, h: 60 }, style), text });
    const [made] = server.buildElements([{ type: 'note', x: 0, y: 0, width: 200, height: 60, text, cornerRadius: 0.5 }], new Map()).elements;
    expect(made['h']).toBe(client.h);
  });

  it('takes cornerRadius for rect, diamond and note, and says what is wrong otherwise', () => {
    const { elements } = server.buildElements([{ type: 'rect', x: 0, y: 0, width: 100, height: 50, cornerRadius: 0.25 }], new Map());
    expect((elements[0]['style'] as Style).cornerRadius).toBe(0.25);
    // What the app reads back is exactly what was made.
    expect(sanitizeElements(elements)[0]).toEqual(elements[0]);
    expect(server.describe(elements[0], false)['cornerRadius']).toBe(0.25);
    expect(() => server.buildElements([{ type: 'ellipse', x: 0, y: 0, width: 100, height: 50, cornerRadius: 0.2 }], new Map())).toThrow(/does not take cornerRadius/);
    expect(() => server.buildElements([{ type: 'rect', x: 0, y: 0, width: 100, height: 50, cornerRadius: 0.9 }], new Map())).toThrow(/from 0 to 0.5/);
    expect(() => server.buildElements([{ type: 'rect', x: 0, y: 0, width: 100, height: 50, cornerRadius: 'round' }], new Map())).toThrow(/from 0 to 0.5/);
    const plan = server.planUpdate(elements[0], { id: elements[0]['id'], cornerRadius: 0 }, 'elements[0]');
    expect(plan.props).toEqual({ style: { cornerRadius: 0 } });
    expect(() => server.planUpdate({ id: 'l', type: 'line', style: STYLE }, { id: 'l', cornerRadius: 0.1 }, 'elements[0]')).toThrow(/does not take/);
  });

  it('reads a removed (null) or wild value as absent or clamped, and draws it', () => {
    expect('cornerRadius' in server.styleOf({ style: { ...STYLE, cornerRadius: null } })).toBe(false);
    expect(server.styleOf({ style: { ...STYLE, cornerRadius: 4 } }).cornerRadius).toBe(0.5);
    const el = (type: string, st: Partial<Style>): Record<string, unknown> => ({ ...shape(type as ShapeElement['type'], 100, 60, st), id: type });
    const sharp = boardSvg([el('diamond', {})], 't').svg;
    expect(sharp).toContain('<polygon');
    const round = boardSvg([el('diamond', { cornerRadius: 0.3 })], 't').svg;
    expect(round).toMatch(/<path d="M [^"]* A [^"]* Z"/);
    // A rect without the setting keeps its old rx; with it, the share of the shorter side.
    expect(boardSvg([el('rect', {})], 't').svg).toContain(`rx="${Math.min(60 * 0.08, 24)}"`);
    expect(boardSvg([el('rect', { cornerRadius: 0.5 })], 't').svg).toContain('rx="30"');
  });
});
