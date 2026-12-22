import { deserializeBoard, isValidColor, sanitizeAssetRecords, sanitizeDocument, sanitizeElements, sanitizeStyle, serializeBoard } from '../../../../src/core/serialize.ts';
import { rng, writeFixture } from './lib.mjs';
import { TYPES, tools } from './elementgen.mjs';

const t = tools(rng(20261221));
const { pick, chance, int, element } = t;

// ---- elements: valid ones, then ones with a few fields replaced by hostile values.
const HOSTILE = [
  null, true, false, 0, -1, 1, -3.5, 7, 1e30, 1.0000001e30, -1e31, 1e-300, 0.02, 4, 9007199254740991, 9007199254740992, 1.5, '', 'x', '5', 'ink',
  'red', '#12345', '#ABCDEF', 'rect', 'path', '__proto__', [], {}, [1, 2], [1, 2, 3, 4], [1, 2, 3, 4, 5, 6], [1, 'a'], [null], [[1]], [1e31, 0], { x: 1 }, 'solid', 'left',
  'x'.repeat(64), 'x'.repeat(65), 'y'.repeat(200), 'y'.repeat(201), '\u{1F600}'.repeat(32), '\u{1F600}'.repeat(33), 'dup',
];
const graphHostile = () => ({
  title: pick(['t'.repeat(121), 5, '\u{1F600}'.repeat(60) + 'ab', 'a' + '\u{1F600}'.repeat(60)]),
  curves: pick([
    Array.from({ length: 11 }, () => t.content('graph').curves[0] ?? { kind: 'polar' }),
    [null, 3, { kind: 'nope' }, { kind: 'polar', expr: 'e'.repeat(301), tMin: '1', tMax: 1e31, color: 'red', dashed: 1, label: 4 }],
    'x',
  ]),
  points: pick([Array.from({ length: 26 }, (_, i) => ({ x: i, y: null, label: i, color: '#zzz' })), {}, [[], { x: 1 }]]),
  params: pick([
    [{ name: 'a', value: 9, min: 1, max: 3, step: -2 }, { name: 'a' }, { name: 'a1' }, { name: '' }, { name: 'b', min: 5, max: 1 }, { name: 'q'.repeat(17) }],
    Array.from({ length: 10 }, (_, i) => ({ name: 'abcdefghij'[i], value: i })),
    null,
  ]),
  window: pick([null, [], 'x', { xMin: 'a', xMax: 3, zMax: 1e31 }]),
});

const groups = [];
let n = 0;
for (let i = 0; i < 90; i++) {
  const list = [];
  for (let k = 0; k < 4; k++) {
    const el = element(`e${n++}`, TYPES[(i + k) % TYPES.length]);
    if (i >= 20) {
      for (let m = 0; m < 1 + int(2); m++) {
        const key = pick([...Object.keys(el), 'locked', 'group', 'page', 'widths', 'extra']);
        if (key === 'style' && chance(0.7)) {
          el.style = { ...el.style, [pick([...Object.keys(el.style), 'cornerRadius', 'junk'])]: pick(HOSTILE) };
        } else if (key === 'widths' && Array.isArray(el.points)) {
          const c = el.points.length >> 1;
          el.widths = pick([Array(c).fill(0), Array(c).fill(9), Array(c).fill(1.23456), Array(c + 1).fill(1), Array(c).fill('1'), Array(c).fill(null), {}]);
        } else if (chance(0.2)) delete el[key];
        else el[key] = pick(HOSTILE);
      }
      if (el.type === 'graph' && chance(0.6)) Object.assign(el, graphHostile());
    }
    list.push(el);
  }
  if (i % 7 === 0) list.push(pick(HOSTILE), { ...list[0] });
  groups.push(JSON.stringify(list));
}
// JSON that only a parser can produce.
const base = '"x":1,"y":2,"w":3,"h":4';
groups.push(
  `[{"id":"a","type":"rect",${base},"x":1e999}]`,
  `[{"id":"a","type":"rect",${base},"x":5,"text":"\\ud83d"},{"id":"\\ud800","type":"rect",${base}}]`,
  `[{"id":"a","type":"rect",${base},"style":{"opacity":1e999,"strokeWidth":1e999,"fontSize":-0}}]`,
  `[{"id":"a","type":"path",${base},"points":[0,0,1e999,0]}]`,
  `[{"__proto__":{"polluted":1},"constructor":{"prototype":{"polluted":2}},"id":"a","type":"rect",${base},"style":{"__proto__":{"stroke":"#fff"}}}]`,
  `[{"id":"a","id":"b","type":"line","type":"rect",${base}}]`,
  `[{"id":"a","type":"file",${base},"assetId":"q","name":"","mime":"","size":-0.5}]`,
  '{"0":1,"length":1}', '"x"', 'null', '7', '[]',
);

const elements = groups.map((text) => {
  const input = JSON.parse(text);
  const out = sanitizeElements(input);
  const given = new Set(Array.isArray(input) ? input.map((e) => e?.id).filter((x) => typeof x === 'string') : []);
  const seen = new Set();
  return {
    in: text,
    // A made-up id is written as null.
    out: out.map((el) => {
      const fresh = !given.has(el.id) || seen.has(el.id);
      seen.add(el.id);
      return { ...el, id: fresh ? null : el.id };
    }),
    keys: out.map((el) => Object.keys(el).join(' ')),
  };
});

// ---- styles
const full = { ...t.style('rect'), cornerRadius: 0.3 };
const plain = t.style('ellipse');
const styles = [];
for (let i = 0; i < 160; i++) {
  const v = { ...t.style('rect') };
  for (let m = 0; m < 1 + int(4); m++) {
    const key = pick([...Object.keys(v), 'cornerRadius']);
    if (chance(0.2)) delete v[key];
    else v[key] = pick(HOSTILE);
  }
  const input = i < 6 ? [null, 5, 'x', [], {}, [1]][i] : v;
  const fallback = i % 2 ? full : plain;
  styles.push({ in: input, fallback, out: sanitizeStyle(input, fallback) });
}
const colors = [...HOSTILE, '#FFF', '#ffff', '#fffffff', '#ffffff\n', ' ink', 'INK', '#ggg', '#\u0661\u0661\u0661', 'transparent'].map((v) => [v, isValidColor(v)]);

// ---- documents
const docs = [];
for (let i = 0; i < 60; i++) {
  const camera = { x: t.num(), y: t.num(), z: pick([1, 0.01, 1e20, 1e-20, 0, -1, 2.5]) };
  if (chance(0.5)) camera[pick(['x', 'y', 'z'])] = pick(HOSTILE);
  const input = i < 4 ? [null, [], 'x', { elements: 5, camera: [] }][i] : { elements: chance(0.8) ? [element('d')] : pick(HOSTILE), ...(chance(0.8) ? { camera } : {}) };
  docs.push({ in: input, out: sanitizeDocument(input) });
}

// ---- files
const image = (id, assetId) => ({ id, type: 'image', x: 0, y: 0, w: 1, h: 1, assetId });
const wrap = (o) => JSON.stringify({ app: 'quickwb', version: 1, document: { elements: [image('i', 'a'), image('j', 'b'), image('k', 'c')] }, ...o });
const b64 = (...bytes) => Buffer.from(bytes).toString('base64');
const rec = (id, data, more = {}) => ({ id, name: `${id}.png`, mime: 'image/png', data, ...more });
const files = [
  '', 'not json', '[]', 'null', '42', '{}', '{"app":"other","version":1,"document":{}}', '{"app":"quickwb","version":1}',
  '{"app":"quickwb","version":"1","document":{}}', '{"app":"quickwb","version":0,"document":{}}', '{"app":"quickwb","version":0.5,"document":{}}',
  '{"app":"quickwb","version":1,"document":[]}', '{"app":"quickwb","version":99,"document":{}}', '{"app":"quickwb","version":1.5,"document":{}}',
  '{"app":"quickwb","version":1e999,"document":{}}', '{"app":"quickwb","version":99,"document":{}', '{"app":"quickwb","version":1,"document":{}} x',
  '{"app":"quickwb","version":1,"document":{},}', '{"app":"quickwb","version":1,"document":{},"assets":[,]}', '{"app":"quickwb","version":1,"document":{},"assets":[1,]}',
  '{"app":"quickwb","version":1,"document":{},"assets":[{"id":"a","data":"AA\u0001=="}]}', '{"app":"quickwb","version":1,"document":{},"assets":[{"id":"a" "data":1}]}',
  '{"app":"quickwb","version":1,"document":{},"assets":[nul]}', '{"app":"quickwb","version":1,"document":{},"assets":[{"x":[}]}',
  ' \n{ "app" : "quickwb" , "version" : 1 , "document" : { "elements" : [ ] } , "assets" : [ ] }\t', '\ufeff{"app":"quickwb","version":1,"document":{}}',
  '{"app":"no","app":"quickwb","version":1,"document":[],"document":{"elements":[]},"assets":[{"id":"a"}],"assets":3}',
  '{"__proto__":{"x":1},"app":"quickwb","version":1,"document":{"__proto__":{"elements":[1]},"elements":[]},"assets":"nope"}',
  '{"\\u0061pp":"quickwb","version":1,"document":{}}',
  wrap({ assets: [rec('a', b64(1, 2, 3)), rec('b', b64(255)), rec('c', b64(1, 2)), rec('a', b64(9)), rec('z', b64(9))] }),
  wrap({ assets: [rec('a', ''), rec('b', 'AAA'), rec('c', 'A===')] }),
  wrap({ assets: [rec('a', '!!!!'), rec('a', b64(4), { mime: 'IMAGE/JPEG' }), rec('b', 'AA=A'), rec('c', '====')] }),
  wrap({ assets: [rec('a', b64(0, 16, 131), { mime: 'text/html', name: 5 }), rec('b', b64(7), { mime: null, name: '' }), rec('c', b64(8), { name: 'n'.repeat(1001) })] }),
  wrap({ assets: [null, 'x', 5, [], [1, { a: 1 }], { id: 7, data: 'AAEC' }, { id: 'a' }, { id: 'a', data: 5 }, { id: 'a', data: 'AAEC' }] }),
  wrap({ assets: {} }), wrap({ assets: [{}] }),
  // Escapes in the data: valid JSON, decoded the slow way.
  wrap({ assets: [] }).replace('"assets":[]', '"assets":[{"id":"a","data":"\\/\\/\\u0038=","mime":"image\\/png"},{"id":"b","data":"\\u0041A==","data":"AAE="},{"data":"AAEC","id":"\\u0063","name":"\\n"}]'),
  wrap({ version: 1, document: { elements: [image('i', 'a'), { nope: 1 }], camera: { x: 1, y: 2, z: 1e20 } }, assets: [rec('a', b64(...Array.from({ length: 200 }, (_, i) => i)))] }),
];
const fileCases = [];
for (const text of files) {
  try {
    const { doc, assets } = await deserializeBoard(new Blob([text]));
    fileCases.push({
      in: text,
      doc,
      assets: await Promise.all(assets.map(async (a) => ({ id: a.id, name: a.name, mime: a.mime, data: Buffer.from(await a.blob.arrayBuffer()).toString('base64') }))),
    });
  } catch (err) {
    fileCases.push({ in: text, error: err.message });
  }
}

// What the web app writes, for the same board and assets.
const written = [];
for (let i = 0; i < 12; i++) {
  const doc = sanitizeDocument({ elements: Array.from({ length: i }, (_, k) => element(`w${k}`)), ...(i % 2 ? { camera: { x: t.num(), y: t.num(), z: 1.5 } } : {}) });
  const assets = [1, 2, 3, 4, 5].map((k) => ({
    id: `as${k}`, name: ['a "q" \\ \u2028.png', '\u{1F600}', 'x\ny', '', '/'][k - 1], mime: ['image/png', 'text/html', 'image/svg+xml', '', 'application/pdf'][k - 1],
    blob: new Blob([Uint8Array.from({ length: i * k }, (_, b) => (b * 37 + k) & 255)], { type: 'image/png' }),
  }));
  const file = await (await serializeBoard(doc, assets)).text();
  written.push({ doc, assets: await Promise.all(assets.map(async (a) => ({ id: a.id, name: a.name, mime: a.mime, data: Buffer.from(await a.blob.arrayBuffer()).toString('base64') }))), file });
}

const records = [];
for (const v of [null, {}, 'x', [], JSON.parse(files.at(-2)).assets, JSON.parse(files.at(-1)).assets, [rec('a', 'AAEC'), rec('a', 'AAAA'), rec('b', ' AAEC'), rec('c', 'AAEC\n')]]) {
  const out = sanitizeAssetRecords(v, new Set(['a', 'c']));
  records.push({ in: v, out: await Promise.all(out.map(async (a) => ({ id: a.id, name: a.name, mime: a.mime, data: Buffer.from(await a.blob.arrayBuffer()).toString('base64') }))) });
}

writeFixture('serialize', { elements, styles, colors, docs, files: fileCases, written, records });
