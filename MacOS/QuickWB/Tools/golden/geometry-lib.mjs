// Shared by the geometry, elements and handles generators: call records and compact elements
// (QuickWBTests/GeometryGolden.swift reads them back).
import { defaultPrefs } from '../../../../src/core/elements.ts';

export const BASE = { ...defaultPrefs(), stroke: '#111111' };

/** Non-finite numbers travel as strings: JSON has none. */
export const enc = (v) => {
  if (typeof v === 'number') return Number.isFinite(v) ? v : String(v);
  if (Array.isArray(v)) return v.map(enc);
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).filter(([, x]) => x !== undefined).map(([k, x]) => [k, enc(x)]));
  return v ?? null;
};

/** An element without its id, its style as the difference from BASE. */
export const pack = (el) => {
  const { id: _id, style, ...rest } = el;
  const s = {};
  for (const k of Object.keys({ ...BASE, ...style })) if (style[k] !== BASE[k]) s[k] = style[k];
  return enc({ ...rest, s });
};

export class Calls {
  /** Size of the world the next calls are about: rounding errors are judged against it. */
  scale = 1;
  list = [];
  add(f, args, r) {
    this.list.push([f, enc(args), enc(r), this.scale]);
  }
}

export const SCALES = [1, 1e-10, 1e10];
export const TAU = Math.PI * 2;

export function makers(rand) {
  const num = (lo, hi) => lo + rand() * (hi - lo);
  const pick = (list) => list[Math.floor(rand() * list.length)];
  const point = (s, spread = 100) => ({ x: num(-spread, spread) * s, y: num(-spread, spread) * s });
  const rect = (s, spread = 100) => ({ x: num(-spread, spread) * s, y: num(-spread, spread) * s, w: num(0, spread) * s, h: num(0, spread) * s });
  const angle = () => pick([0, 0, Math.PI / 4, Math.PI / 2, -Math.PI / 2, Math.PI, num(-Math.PI, Math.PI), num(-Math.PI, Math.PI)]);
  const words = ['a', 'to', 'the', 'note', 'words', 'and more', 'extraordinarily', 'x\ny', '好的', '😀', 'e\u0301te\u0301', 'end.', '  ', '$5'];
  const text = (n) => Array.from({ length: n }, () => pick(words)).join(' ');
  const style = (s, over = {}) => ({
    ...BASE,
    strokeWidth: pick([2, 4, 8, 14]) * s,
    fontSize: pick([16, 24, 36, 56]) * s,
    fontFamily: pick(['sans', 'serif', 'mono']),
    ...over,
  });
  const base = (s, over) => ({ id: 'e', ...rect(s), rotation: 0, style: style(s, over) });
  const packed = (el, pts) => {
    const xs = pts.map((p) => p.x);
    const ys = pts.map((p) => p.y);
    const x = Math.min(...xs);
    const y = Math.min(...ys);
    return { ...el, x, y, w: Math.max(...xs) - x, h: Math.max(...ys) - y, points: pts.flatMap((p) => [p.x - x, p.y - y]) };
  };
  /** One element of every kind worth telling apart. */
  const kinds = {
    rect: (s) => ({ ...base(s), type: 'rect', rotation: angle(), text: '' }),
    roundRect: (s) => ({ ...base(s, { cornerRadius: num(0, 0.6), fill: '#ffc9c9' }), type: 'rect', rotation: angle(), text: text(3) }),
    ellipse: (s) => ({ ...base(s), type: 'ellipse', rotation: angle(), text: '' }),
    filledEllipse: (s) => ({ ...base(s, { fill: '#b2f2bb' }), type: 'ellipse', rotation: angle(), text: pick(['', 'label here']) }),
    diamond: (s) => ({ ...base(s), type: 'diamond', rotation: angle(), text: '' }),
    roundDiamond: (s) => ({ ...base(s, { cornerRadius: num(0, 0.5) }), type: 'diamond', rotation: angle(), text: text(2) }),
    note: (s) => ({ ...base(s, { fill: '#ffec99', ...(rand() < 0.5 ? { cornerRadius: num(0, 0.5) } : {}) }), type: 'note', rotation: angle(), text: text(6) }),
    text: (s) => ({ ...base(s), type: 'text', rotation: angle(), text: text(3) }),
    path: (s) => ({ ...packed({ ...base(s), type: 'path', highlighter: rand() < 0.2 }, Array.from({ length: 2 + Math.floor(rand() * 8) }, () => point(s))), rotation: angle() }),
    dot: (s) => ({ ...packed({ ...base(s), type: 'path', highlighter: false }, [point(s)]), rotation: 0 }),
    pressure: (s) => {
      const el = packed({ ...base(s, { dash: pick(['solid', 'solid', 'dashed']) }), type: 'path', highlighter: rand() < 0.2 }, Array.from({ length: 2 + Math.floor(rand() * 6) }, () => point(s)));
      return { ...el, rotation: angle(), widths: Array.from({ length: el.points.length / 2 }, () => Math.round(num(0.02, pick([0.6, 4])) * 1000) / 1000) };
    },
    line: (s) => packed({ ...base(s, { arrowStart: pick(['none', 'dot']), arrowEnd: pick(['none', 'arrow']) }), type: 'line' }, [point(s), point(s)]),
    flatLine: (s) => packed({ ...base(s, { arrowEnd: 'none' }), type: 'line' }, [{ x: 0, y: 3 * s }, { x: num(1, 90) * s, y: 3 * s }]),
    curve: (s) => packed({ ...base(s), type: 'line' }, [point(s), point(s), point(s)]),
    image: (s) => ({ ...base(s), type: 'image', rotation: angle(), assetId: 'asset', ...(rand() < 0.5 ? { page: 2 } : {}) }),
    file: (s) => ({ ...base(s), type: 'file', rotation: angle(), assetId: 'asset', name: 'a.txt', mime: 'text/plain', size: 12 }),
    graph: (s) => ({ ...base(s), type: 'graph', rotation: angle(), title: '', xLabel: 'x', yLabel: 'y', curves: [], points: [], params: [], window: { xMin: -10, xMax: 10, yMin: -10, yMax: 10, zMin: 0, zMax: 0 }, yaw: 0, pitch: 0 }),
  };
  return { num, pick, point, rect, angle, text, style, kinds };
}
