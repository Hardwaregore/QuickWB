import { describe, expect, it } from 'vitest';
import { createGraph, defaultGraphContent, type GraphContent, translateElement } from '../src/core/elements';
import type { GraphCurve, GraphElement, ThemeName } from '../src/core/types';
import { cleanParam, curveError, curveFromLine, curveToLine, isParamName, newCurve, newParam, parseLine, parseNumber, syncParams } from '../src/graph/model';
import { formatPoint, frozenWindow, panGraph, pointAt, rotateGraph, setParams, squareGraph, zoomGraph } from '../src/graph/ops';
import { drawGraph } from '../src/graph/render';
import { graphScene, type Scene2D, type Scene3D } from '../src/graph/scene';
import { designSize, layout2D, panWindow, projector, rotateView, zoomWindow } from '../src/graph/view';
import { STYLE } from './helpers';

const curve = (expr: string, kind: GraphCurve['kind'] = 'function', extra: Partial<GraphCurve> = {}): GraphCurve => ({
  ...newCurve([]),
  kind,
  expr,
  ...extra,
});

const graph = (content: Partial<GraphContent> = {}, w = 480, h = 360): GraphElement =>
  createGraph({ x: 0, y: 0, w, h }, { ...defaultGraphContent(), curves: [curve('a x^2')], params: [newParam('a')], ...content }, { ...STYLE, fontSize: 13 });

describe('a new graph', () => {
  it('starts without an expression', () => {
    const fresh = defaultGraphContent();
    expect([fresh.curves, fresh.params]).toEqual([[], []]);
  });
});

const kindOf = (line: string): string => {
  const parsed = parseLine(line);
  return parsed.ok ? parsed.body.kind : `error: ${parsed.error}`;
};

describe('parseLine', () => {
  it.each([
    ['y = sin(x)', 'function'],
    ['sin(x)', 'function'],
    ['f(x) = x^2', 'function'],
    ['v(t) = 3t + 2', 'function'],
    ['x = y^2', 'function_of_y'],
    ['x = 3', 'function_of_y'],
    ['x^2 + y^2 = 9', 'implicit'],
    ['y = x + y^2', 'implicit'],
    ['r = 1 + cos(t)', 'polar'],
    ['r = 2θ', 'polar'],
    ['(cos t, sin t)', 'parametric'],
    ['x = cos t, y = sin t', 'parametric'],
    ['(1, 2)', 'parametric'],
    ['z = sin(x) cos(y)', 'surface'],
    ['sin(x) cos(y)', 'surface'],
    ['f(x, y) = x y', 'surface'],
  ])('%s is %s', (line, kind) => {
    expect(kindOf(line)).toBe(kind);
  });

  it.each(['y = sin(', 'y > x', 'y = x = 2', 'x^2 + y^2 + z^2 = 9', '2 = 2', 'z = t', '(1, 2, 3)', 'y ='])('rejects %s', (line) => {
    expect(parseLine(line).ok).toBe(false);
  });

  it('finds slider names, but not axes, constants or functions', () => {
    const parsed = parseLine('y = a sin(b x) + pi e + tau');
    expect(parsed.ok && parsed.names).toEqual(['a', 'b']);
    const known = parseLine('amp x', ['amp']);
    expect(known.ok && known.names).toEqual(['amp']);
    expect(isParamName('x')).toBe(false);
    expect(isParamName('sin')).toBe(false);
    expect(isParamName('e')).toBe(false);
    expect(isParamName('k')).toBe(true);
  });

  it('round-trips stored curves', () => {
    for (const line of ['y = a x^2', 'x^2 + y^2 = 9', 'r = 1 + cos(t)', '(cos t, sin t)', 'z = sin(x) cos(y)', 'x = y^2']) {
      const made = curveFromLine(newCurve([]), line, []);
      expect(curveToLine(made)).toBe(line);
    }
    expect(curveToLine(curve('x^2 + y^2 - 9', 'implicit'))).toBe('x^2 + y^2 - 9 = 0');
    expect(curveToLine(curve('x^2 + y^2 = 25'))).toBe('x^2 + y^2 = 25');
  });

  it('keeps unreadable text as typed and reports it', () => {
    const made = curveFromLine(newCurve([]), 'y = sin(', []);
    expect(curveToLine(made)).toBe('y = sin(');
    expect(curveError(made, [])).toBeTruthy();
    expect(curveError(curve(''), [])).toBeNull();
  });
});

describe('sliders', () => {
  it('adds new names, keeps settings and drops unused ones', () => {
    const a = { ...newParam('a'), value: 3 };
    const out = syncParams([curve('a x + b')], [a, newParam('c')]);
    expect(out.map((p) => p.name)).toEqual(['a', 'b']);
    expect(out[0]).toBe(a);
  });

  it('keeps every slider while a curve does not read, and caps their number', () => {
    expect(syncParams([curve('a x + (')], [newParam('a')]).map((p) => p.name)).toEqual(['a']);
    const many = syncParams([curve('a b c d f g h i j k')], []);
    expect(many).toHaveLength(8);
    expect(curveError(curve('a b c d f g h i j k'), many)).toContain('Too many sliders');
  });

  it('repairs silly ranges', () => {
    expect(cleanParam({ name: 'a', value: 20, min: 5, max: -5, step: -1 })).toEqual({ name: 'a', value: 20, min: -5, max: 20, step: 0 });
    expect(cleanParam({ name: 'a', value: 0, min: 0, max: 0, step: 0 })).toEqual({ name: 'a', value: 0, min: -5, max: 5, step: 0 });
    expect(parseNumber('2pi')).toBeCloseTo(2 * Math.PI);
    expect(parseNumber('x')).toBeNull();
    expect(parseNumber('1/0')).toBeNull();
  });
});

describe('scene', () => {
  it('samples curves with their slider values and fits y', () => {
    const el = graph({
      curves: [curve('a x')],
      params: [{ ...newParam('a'), value: 2 }],
      window: { xMin: -1, xMax: 1, yMin: 0, yMax: 0, zMin: 0, zMax: 0 },
    });
    const scene = graphScene(el) as Scene2D;
    expect(scene.mode).toBe('2d');
    expect(scene.win.yMax).toBeGreaterThan(1.9);
    expect(scene.win.yMax).toBeLessThan(2.5);
    const last = scene.series[0].lines[0].at(-1)!;
    expect(last.y).toBeCloseTo(2 * last.x);
    expect(scene.paramText).toBe('a = 2');
  });

  it('is cached across moves but not across slider changes', () => {
    const el = graph();
    const scene = graphScene(el);
    expect(graphScene(translateElement(el, 5, 5))).toBe(scene);
    expect(graphScene({ ...el, params: [{ ...el.params[0], value: 2 }] })).not.toBe(scene);
  });

  it('makes height grids for surfaces and a point for a constant pair', () => {
    const three = graphScene(graph({ curves: [curve('x + y', 'surface')], params: [] })) as Scene3D;
    expect(three.mode).toBe('3d');
    expect(three.surfaces[0].z).toHaveLength((three.n + 1) ** 2);
    expect(three.box.zMin).toBeLessThan(-19);
    expect(three.box.zMax).toBeGreaterThan(19);
    const dot = graphScene(graph({ curves: [curve('a', 'parametric', { expr2: '2' })] })) as Scene2D;
    expect(dot.series[0].dot).toEqual({ x: 1, y: 2 });
  });

  it('copes with empty and silly content', () => {
    const silly = { xMin: 5, xMax: 5, yMin: 1e300, yMax: -1e300, zMin: 3, zMax: 3 };
    for (const curves of [[], [curve('')], [curve('(((', 'surface')], [curve('1/0', 'surface')]]) {
      const scene = graphScene(graph({ curves, window: silly, params: [] }));
      const range = scene.mode === '2d' ? scene.win : scene.box;
      expect(range.xMin).toBeLessThan(range.xMax);
      expect(range.yMin).toBeLessThan(range.yMax);
    }
  });
});

describe('view', () => {
  it('pans and zooms about a point', () => {
    const win = { xMin: -10, xMax: 10, yMin: -10, yMax: 10 };
    expect(panWindow(win, 0.1, 0.1)).toEqual({ xMin: -12, xMax: 8, yMin: -8, yMax: 12 });
    expect(zoomWindow(win, 0.5, 0, 0)).toEqual({ xMin: -10, xMax: 0, yMin: -10, yMax: 0 });
    let w = win;
    for (let i = 0; i < 500; i++) w = zoomWindow(w, 0.5);
    expect(w.xMax).toBeGreaterThan(w.xMin);
    for (let i = 0; i < 500; i++) w = zoomWindow(w, 2);
    expect(Number.isFinite(w.xMax - w.xMin)).toBe(true);
  });

  it('clamps the pitch and projects the box', () => {
    expect(rotateView(0, 0, 0, 1e6).pitch).toBe(Math.PI / 2);
    const top = projector({ w: 400, h: 400 }, false, 0, Math.PI / 2);
    // Looking straight down, +y is up on screen and height is depth.
    expect(top(0, 1, 0).y).toBeLessThan(top(0, -1, 0).y);
    expect(top(0, 0, 0.5).d).toBeGreaterThan(top(0, 0, 0).d);
  });

  it('sizes the drawing from the font size', () => {
    expect(designSize(graph({}, 960, 720))).toEqual({ w: 960, h: 720 });
    expect(designSize({ w: 4.8e-10, h: 3.6e-10, style: { ...STYLE, fontSize: 13e-12 } }).w).toBeCloseTo(480);
    expect(designSize({ w: 0, h: 0, style: STYLE }).w).toBe(480);
  });
});

describe('graph operations', () => {
  it('zooms, pans and squares the window', () => {
    const el = graph();
    const zoomed = zoomGraph(el, 0.5).window!;
    expect([zoomed.xMin, zoomed.xMax]).toEqual([-5, 5]);
    expect(panGraph(el, 10, 0).window!.xMin).toBeLessThan(-10);
    const square = { ...el, ...squareGraph(el) };
    const scene = graphScene(square) as Scene2D;
    const { plot } = layout2D(designSize(square), false, scene.win);
    expect((scene.win.xMax - scene.win.xMin) / plot.w).toBeCloseTo((scene.win.yMax - scene.win.yMin) / plot.h);
  });

  it('holds a fitted range still when a slider changes', () => {
    const el = graph({ window: { xMin: -10, xMax: 10, yMin: 0, yMax: 0, zMin: 0, zMax: 0 } });
    const patch = setParams(el, [{ ...el.params[0], value: 3 }]);
    expect(patch.window!.yMax).toBeGreaterThan(patch.window!.yMin);
    const fixed = graph();
    expect(frozenWindow(fixed)).toBe(fixed.window);
  });

  it('turns 3D graphs and leaves z fitted', () => {
    const el = graph({ curves: [curve('x y', 'surface')], params: [] });
    expect(rotateGraph(el, 10, 0).yaw).toBeCloseTo(el.yaw + 0.1);
    const window = zoomGraph(el, 0.5).window!;
    expect([window.xMin, window.zMin, window.zMax]).toEqual([-5, 0, 0]);
    expect(panGraph(el, 5, 5)).toEqual({});
  });

  it('finds the point under the pointer', () => {
    const el = graph({ curves: [curve('x')], params: [], points: [{ x: 5, y: -5, label: 'P', color: 'ink' }] });
    const scene = graphScene(el) as Scene2D;
    const layout = layout2D(designSize(el), false, scene.win);
    const hit = pointAt(el, { x: layout.px(2), y: layout.py(2) + 4 }, 16)!;
    expect(hit.values[0]).toBeCloseTo(hit.values[1]);
    expect(hit.values[0]).toBeCloseTo(2, 0);
    expect(pointAt(el, { x: layout.px(5) + 3, y: layout.py(-5) }, 16)!.values).toEqual([5, -5]);
    expect(pointAt(el, { x: layout.px(8), y: layout.py(-8) }, 16)).toBeNull();
    expect(formatPoint(el, [1.23456, -3])).toBe('(1.23, −3)');
  });
});

/** A 2D context that records what was called and refuses non-finite coordinates. */
function recorder(): { ctx: CanvasRenderingContext2D; calls: string[] } {
  const calls: string[] = [];
  const state: Record<string, unknown> = { globalAlpha: 1 };
  const ctx = new Proxy(state, {
    get(target, key: string) {
      if (key in target) return target[key];
      if (key === 'measureText') return (s: string) => ({ width: s.length * 6 });
      if (key === 'getTransform' || key === 'canvas') return undefined;
      return (...args: unknown[]) => {
        calls.push(key);
        for (const a of args) if (typeof a === 'number') expect(Number.isFinite(a), key).toBe(true);
      };
    },
  }) as unknown as CanvasRenderingContext2D;
  return { ctx, calls };
}

describe('drawGraph', () => {
  const everything = graph({
    title: 'All 2D kinds',
    curves: [
      curve('a x'),
      curve('y^2', 'function_of_y'),
      curve('cos t', 'parametric', { expr2: 'sin t', tMax: 6 }),
      curve('1 + cos t', 'polar'),
      curve('x^2 + y^2 = 9', 'implicit', { dashed: true }),
      curve('nonsense ((('),
    ],
    points: [{ x: 1, y: 1, label: 'P', color: '#e03131' }],
  });
  const surface = graph({ curves: [curve('1/(x - y)', 'surface'), curve('sin x', 'surface', { color: 'ink' }), curve('x')], params: [] });

  it.each(['light', 'dark'] as ThemeName[])('draws 2D and 3D graphs with finite coordinates (%s)', (theme) => {
    for (const el of [everything, surface, graph({ curves: [], params: [] })]) {
      const { ctx, calls } = recorder();
      drawGraph(ctx, el, 480, 360, theme);
      expect(calls).toContain('fillText');
      expect(calls.filter((c) => c === 'save')).toHaveLength(calls.filter((c) => c === 'restore').length);
    }
  });

  it('gives up gracefully at extreme zoom', () => {
    const far = recorder();
    drawGraph(far.ctx, everything, 1e14, 7e13, 'light');
    expect(far.calls).not.toContain('fillText');
    const tiny = recorder();
    drawGraph(tiny.ctx, everything, 3, 2, 'light');
    expect(tiny.calls).not.toContain('fillText');
    const none = recorder();
    drawGraph(none.ctx, everything, 0, NaN, 'light');
    expect(none.calls).toEqual([]);
  });
});
