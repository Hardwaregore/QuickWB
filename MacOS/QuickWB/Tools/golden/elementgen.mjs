// Random elements for the serialize / remote / store / actions generators.

const COLORS = ['ink', 'transparent', '#fff', '#FFEC99', '#aabbccdd', '#e03131', '#1971c2'];
export const TYPES = ['rect', 'ellipse', 'diamond', 'note', 'text', 'path', 'line', 'image', 'file', 'graph'];

/** With `styles`, elements choose among these instead of inventing one each (small fixtures). */
export function tools(rand, styles = null) {
  const int = (n) => Math.floor(rand() * n);
  const pick = (list) => list[int(list.length)];
  const chance = (p) => rand() < p;
  /** Numbers with few digits keep the fixtures small. */
  const num = (span = 1000) => Math.round((rand() - 0.5) * span * 8) / 8;
  const size = (span = 400) => Math.round(rand() * span * 8) / 8 + 0.125;
  const text = () => pick(['', 'hi', 'two words', 'line one\nline two', 'na\u00efve caf\u00e9', '\u{1F600} smile', '\u4e2d\u6587', 'a "quoted" \\ back']);

  const CORNERS = ['rect', 'diamond', 'note'];
  const style = (type) => (styles ? { ...pick(styles), ...(CORNERS.includes(type) && chance(0.3) ? { cornerRadius: 0.25 } : {}) } : {
    stroke: pick(COLORS),
    fill: pick(COLORS),
    strokeWidth: pick([0.5, 1, 2, 4, 8.25]),
    dash: pick(['solid', 'dashed', 'dotted']),
    opacity: pick([0, 0.25, 0.5, 1]),
    fontSize: pick([12, 16, 24, 36.5]),
    fontFamily: pick(['sans', 'serif', 'mono']),
    textAlign: pick(['left', 'center', 'right']),
    arrowStart: pick(['none', 'arrow', 'triangle', 'dot']),
    arrowEnd: pick(['none', 'arrow', 'triangle', 'dot']),
    ...(CORNERS.includes(type) && chance(0.4) ? { cornerRadius: pick([0, 0.1, 0.25, 0.5]) } : {}),
  });

  const curve = () => ({
    kind: pick(['function', 'function_of_y', 'parametric', 'polar', 'implicit', 'surface']),
    expr: pick(['x^2', 'sin(x)', 'a*x+b', '']),
    expr2: pick(['', 'cos(t)']),
    tMin: num(10),
    tMax: num(10),
    color: pick(COLORS),
    dashed: chance(0.3),
    label: pick(['', 'f', 'g(x)']),
  });

  const content = (type) => {
    switch (type) {
      case 'path': {
        const n = 1 + int(6);
        const points = Array.from({ length: n * 2 }, () => size(50));
        return {
          points,
          highlighter: chance(0.3),
          ...(chance(0.4) ? { widths: Array.from({ length: n }, () => Math.round((0.02 + rand() * 3.9) * 1000) / 1000) } : {}),
        };
      }
      case 'line':
        return { points: Array.from({ length: pick([4, 6]) }, () => size(80)) };
      case 'image':
        return { assetId: pick(['as1', 'as2', 'as3']), ...(chance(0.3) ? { page: 1 + int(5) } : {}) };
      case 'file':
        return { assetId: pick(['as1', 'as4']), name: pick(['a.pdf', 'notes.txt']), mime: 'application/pdf', size: int(5000) };
      case 'graph':
        return {
          title: pick(['', 'Plot']),
          xLabel: 'x',
          yLabel: 'y',
          curves: Array.from({ length: int(3) }, curve),
          points: Array.from({ length: int(3) }, () => ({ x: num(10), y: num(10), label: pick(['', 'P']), color: pick(COLORS) })),
          params: chance(0.5) ? [{ name: 'a', value: 1, min: 0, max: 5, step: 0.5 }] : [],
          window: { xMin: -10, xMax: 10, yMin: num(10), yMax: num(10), zMin: 0, zMax: 0 },
          yaw: num(4),
          pitch: num(2),
        };
      default:
        return { text: text() };
    }
  };

  /** In the key order of the sanitiser. */
  const element = (id, type = pick(TYPES)) => ({
    id,
    x: num(),
    y: num(),
    w: size(),
    h: size(),
    rotation: type === 'line' || chance(0.6) ? 0 : num(6),
    style: style(type),
    ...(chance(0.12) ? { locked: true } : {}),
    ...(chance(0.25) ? { group: pick(['g1', 'g2', 'g3']) } : {}),
    type,
    ...content(type),
  });

  return { rand, int, pick, chance, num, size, text, style, content, element };
}

/**
 * One shared object per value: then "the same object" and "an equal value" mean the same thing, which is how the
 * Swift port decides whether a field changed.
 */
export function interner() {
  const seen = new Map();
  const share = (v) => {
    if (typeof v !== 'object' || v === null) return v;
    const key = JSON.stringify(v);
    if (!seen.has(key)) seen.set(key, v);
    return seen.get(key);
  };
  return (el) => Object.fromEntries(Object.entries(el).map(([k, v]) => [k, share(v)]));
}

/** Numbers objects in the order they are first met and keeps the JSON of each. */
export function objectTable() {
  const numbers = new Map();
  const jsons = [];
  return {
    /** { styles, objects }: the elements, each with the number of its style. */
    packed() {
      const styles = new Map();
      const objects = jsons.map((el) => {
        const key = JSON.stringify(el.style);
        if (!styles.has(key)) styles.set(key, styles.size);
        return { ...el, style: styles.get(key) };
      });
      return { styles: [...styles.keys()].map((s) => JSON.parse(s)), objects };
    },
    of(obj) {
      if (!numbers.has(obj)) {
        numbers.set(obj, jsons.length);
        jsons.push(obj);
      }
      return numbers.get(obj);
    },
  };
}
