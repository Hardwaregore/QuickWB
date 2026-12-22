// What the web app's IO and PDF code answers (src/io, src/home/localboards.ts, src/pdf/export.ts), for IOGoldenTests.
import './transformimports.mjs';
import { rng, writeFixture } from './lib.mjs';
import { tools, TYPES } from './elementgen.mjs';
const { Store } = await import('../../../../src/core/store.ts');
const { sanitizeElements, serializeBoard } = await import('../../../../src/core/serialize.ts');
const { decodeTextBytes } = await import('../../../../src/io/decode.ts');
const { sanitizeFilename } = await import('../../../../src/io/download.ts');
const { autoCrop, beginExport, endExport, exportBaseScale, exportPixelSize, pdfPageSize } = await import('../../../../src/io/export.ts');
const { imageToPdf, pdfString } = await import('../../../../src/io/pdf.ts');
const { freeName, orphanedAssets, recordAssetIds, withFreshAssetIds } = await import('../../../../src/home/localboards.ts');
const { partOnPage, pdfPageAt, planStamps, selectedPdfAsset } = await import('../../../../src/pdf/export.ts');

const rand = rng(20261221);
const T = tools(rand);
const b64 = (bytes) => Buffer.from(bytes).toString('base64');
/** JSON has no NaN and Infinity. */
const N = (v) => (Number.isFinite(v) ? v : String(v));

// ---------------------------------------------------------------- decode
const enc = new TextEncoder();
const utf16 = (s, le, bom = true) => {
  const out = bom ? (le ? [0xff, 0xfe] : [0xfe, 0xff]) : [];
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    out.push(...(le ? [c & 255, c >> 8] : [c >> 8, c & 255]));
  }
  return out;
};
const latin = (s) => [...s].map((c) => c.charCodeAt(0) & 255);
const samples = [
  [], enc.encode('hello\nworld\r\n'), [0xef, 0xbb, 0xbf, ...enc.encode('with a mark')], [0xef, 0xbb, 0xbf, 0xef, 0xbb, 0xbf, 0x41],
  enc.encode('naïve café 漢字 😀'), latin('na\u00efve caf\u00e9, \u00a320'), [0x93, 0x71, 0x75, 0x6f, 0x74, 0x65, 0x64, 0x94, 0x20, 0x80, 0x35],
  [0x81, 0x41, 0x42, 0x43, 0x8d, 0x8f, 0x90, 0x9d], [0x41, 0x81, 0x42].concat(latin('x'.repeat(200))),
  // Shift_JIS, GBK, cp1251: runs of high bytes.
  [0x93, 0xfa, 0x96, 0x7b, 0x8c, 0xea], [0xd6, 0xd0, 0xce, 0xc4], [0xcf, 0xf0, 0xe8, 0xe2, 0xe5, 0xf2, 0x20, 0xec, 0xe8, 0xf0],
  utf16('hi 漢 😀', true), utf16('hi 漢 😀', false), [...utf16('odd', true), 0x41], [0xff, 0xfe, 0x00, 0xd8, 0x41, 0x00], [0xff, 0xfe], [0xfe, 0xff, 0xdc, 0x00],
  utf16('no mark', true, false), [0x25, 0x50, 0x44, 0x46, 0, 1, 2, 3], enc.encode('a\u0001b'), enc.encode(`${'long '.repeat(60)}\u0001`),
  enc.encode('form\ffeed\ttab'), [0xc3, 0x28, 0x41], [0xe9], [0xe9, 0xe8, 0xe9], [0xe9, 0xe8, 0x20, 0xe9, 0xe8], [0xed, 0xa0, 0x80, 0x41], [0xf4, 0x90, 0x80, 0x80, 0x41],
];
for (let i = 0; i < 60; i++) {
  const n = 1 + Math.floor(rand() * 60);
  const share = rand() * 0.5;
  samples.push(Array.from({ length: n }, () => (rand() < share ? 128 + Math.floor(rand() * 128) : [9, 10, 32, 32, 65, 97, 101, 116, 48][Math.floor(rand() * 9)])));
}
const decode = samples.map((s) => {
  const text = decodeTextBytes(new Uint8Array(s));
  return { bytes: b64(s), text: text === null ? null : utf16(text, true, false).length ? b64(utf16(text, true, false)) : '' };
});

// ---------------------------------------------------------------- names
const names = [
  '', '.', '...', '  ', 'a.txt', '.hidden', 'a/b\\c:d*e?f"g<h>i|j', 'x\u0000\u0001y', 'trailing. . ', '\u00a0nbsp\u3000', 'n'.repeat(200), `${'n'.repeat(200)}.pdf`,
  `${'n'.repeat(130)}.${'e'.repeat(20)}`, `${'n'.repeat(110)}.${'e'.repeat(15)}`, 'é漢😀.png', '////', 'a//b', '~$doc.docx', 'CON', `.${'x'.repeat(130)}`,
].map((name) => ({ name, clean: sanitizeFilename(name) }));

// ---------------------------------------------------------------- export
const scale = () => 10 ** ((rand() - 0.5) * 24);
const sizes = [];
for (let i = 0; i < 300; i++) {
  const s = i % 3 ? 1 : scale();
  const crop = { x: 0, y: 0, w: rand() * 9000 * s, h: rand() * 9000 * s };
  if (i % 40 === 0) crop.w = 0;
  if (i % 41 === 0) crop.h = 0;
  const z = i % 3 ? [1, 2, 4, 0.5, 0.013][i % 5] : (rand() * 4) / s;
  sizes.push({ w: crop.w, h: crop.h, z, px: exportPixelSize(crop, z), pt: pdfPageSize(crop, z) });
}
for (const [w, h, z] of [[1e300, 1e300, 1e12], [1e9, 0, 1], [NaN, 10, 1], [10, 10, NaN], [Infinity, 1, 1], [8000, 8000, 1], [8001, 8000, 1], [16384, 1, 1], [16385, 1, 1], [0.5, 0.5, 1]]) {
  const crop = { x: 0, y: 0, w, h };
  sizes.push({ w: N(w), h: N(h), z: N(z), px: exportPixelSize(crop, z), pt: pdfPageSize(crop, Number.isFinite(z) ? z : 1) });
}

const sessions = [];
for (let i = 0; i < 40; i++) {
  const s = new Store();
  if (i % 8) s.setViewport({ w: 300 + Math.floor(rand() * 1500), h: 200 + Math.floor(rand() * 900) });
  const elements = i % 5 ? sanitizeElements(Array.from({ length: 1 + Math.floor(rand() * 4) }, (_, k) => T.element(`e${k}`, TYPES[Math.floor(rand() * TYPES.length)]))) : [];
  s.loadDocument({ elements });
  s.setCamera({ x: (rand() - 0.5) * 1000, y: (rand() - 0.5) * 1000, z: 10 ** ((rand() - 0.5) * (i % 4 ? 1 : 8)) });
  const camera = s.camera;
  beginExport(s);
  const during = s.camera;
  const crop = s.crop;
  const base = exportBaseScale();
  endExport(s);
  sessions.push({ viewport: s.viewport, elements, camera, during, crop, base, auto: autoCrop(elements), after: s.camera });
}

// ---------------------------------------------------------------- image pdf
const pdfs = [];
for (const [width, height, opts] of [
  [3, 2, { widthPt: 300, heightPt: 170.25, title: 'My (board) \\ x' }], [7, 5, { widthPt: 1e9, heightPt: NaN, background: [10, 200, 30] }],
  [16, 9, { widthPt: 123.45678, heightPt: 77.00004, title: 'Tableau ✓', background: [300, -5, 1.6] }], [1, 1, { widthPt: 3.10005, heightPt: 14399.99996 }],
]) {
  const rgba = Uint8Array.from({ length: width * height * 4 }, (_, i) => (i % 4 === 3 ? [0, 128, 255, 77][(i >> 2) % 4] : (i * 37) & 255));
  const bytes = new Uint8Array(await (await imageToPdf({ rgba, width, height }, opts)).arrayBuffer());
  pdfs.push({ width, height, rgba: b64(rgba), widthPt: N(opts.widthPt), heightPt: N(opts.heightPt), title: opts.title ?? '', background: (opts.background ?? [255, 255, 255]).map(Math.round), pdf: b64(bytes) });
}
const strings = ['a(b)', 'é', '', '\\', 'tab\there', '😀'].map((s) => ({ s, pdf: pdfString(s) }));

// ---------------------------------------------------------------- pdf stamps
const PDF_TYPES = ['rect', 'path', 'path', 'text', 'line', 'note', 'path', 'ellipse'];
const boards = [];
for (let i = 0; i < 40; i++) {
  const list = [];
  const n = 4 + Math.floor(rand() * 26);
  for (let k = 0; k < n; k++) {
    const isPage = k === 0 || rand() < 0.2;
    const el = T.element(`e${k}`, isPage ? 'image' : PDF_TYPES[Math.floor(rand() * PDF_TYPES.length)]);
    if (isPage) Object.assign(el, { assetId: rand() < 0.8 ? 'as1' : 'as2', page: 1 + Math.floor(rand() * 3), w: 300, h: 400, rotation: rand() < 0.3 ? rand() * 6 : 0 });
    Object.assign(el, { x: rand() * 500 - 100, y: rand() * 600 - 100 });
    list.push(el);
  }
  const elements = sanitizeElements(list);
  const plan = planStamps(elements, 'as1').map((s) => ({
    page: s.page, copy: s.copy, element: s.element.id, overlays: s.overlays.map((o) => ({ highlighter: o.highlighter, ids: o.elements.map((e) => e.id), part: o.part })),
  }));
  const selections = Array.from({ length: 4 }, () => elements.filter(() => rand() < 0.3).map((e) => e.id));
  boards.push({
    elements, plan,
    selected: selections.map((ids) => ({
      ids,
      asset: selectedPdfAsset({ selectedElements: () => elements.filter((e) => ids.includes(e.id)), assets: { has: (id) => id !== 'as2' || i % 2 === 0 } }),
    })),
    at: Array.from({ length: 6 }, () => {
      const p = { x: rand() * 700 - 100, y: rand() * 900 - 100 };
      return { ...p, id: pdfPageAt(elements, p, 4)?.id ?? null };
    }),
  });
}
const parts = [];
for (let i = 0; i < 60; i++) {
  const k = 10 ** Math.floor((rand() - 0.5) * 24);
  const page = { ...boards[0].elements.find((e) => e.type === 'image'), x: rand() * 100 * k, y: rand() * 100 * k, w: (20 + rand() * 100) * k, h: (20 + rand() * 100) * k, rotation: i % 3 ? rand() * 7 : 0 };
  const bounds = { x: rand() * 200 * k, y: rand() * 200 * k, w: rand() * 80 * k, h: rand() * 80 * k };
  parts.push({ page, bounds, part: partOnPage(page, bounds) });
}

// ---------------------------------------------------------------- local boards
const records = [
  null, {}, { document: null }, { document: { elements: 'x' } }, { document: { elements: [] } },
  ...Array.from({ length: 12 }, () => ({
    document: { elements: Array.from({ length: Math.floor(rand() * 8) }, (_, k) => (rand() < 0.15 ? { type: 'hologram', assetId: `odd${k}` } : rand() < 0.1 ? null : T.element(`e${k}`, ['image', 'file', 'rect'][Math.floor(rand() * 3)]))) },
  })),
].map((record) => ({ record, ids: ((s) => s && [...s].sort())(recordAssetIds(record)) }));
const orphans = Array.from({ length: 20 }, () => {
  const picks = Array.from({ length: Math.floor(rand() * 4) }, () => records[4 + Math.floor(rand() * (records.length - 4))].record);
  const stored = Array.from({ length: 6 }, (_, k) => ({ id: `as${k}`, storedAt: Math.floor(rand() * 1000) }));
  return { records: picks, stored, all: orphanedAssets({ boards: picks.map((record) => ({ record })) }, stored, { now: 1000 }), old: orphanedAssets({ boards: picks.map((record) => ({ record })) }, stored, { now: 1000, minAge: 400 }) };
});
const fresh = Array.from({ length: 8 }, () => {
  const board = { name: 'n', record: { document: { elements: Array.from({ length: 5 }, (_, k) => T.element(`e${k}`, ['image', 'file', 'rect'][Math.floor(rand() * 3)])) }, prefs: 1 } };
  const ids = ['as1', 'as2', 'as3', 'as4'].filter(() => rand() < 0.7);
  const taken = ids.filter(() => rand() < 0.5);
  let n = 0;
  const out = withFreshAssetIds(board.record, ids.map((id) => ({ id })), new Set(taken), () => `new${n++}`);
  return { record: board.record, ids, taken, out: { record: out.record, ids: out.assets.map((a) => a.id) } };
});
const free = [[], ['Untitled board'], ['Untitled board', 'Untitled board 3'], ['Untitled board 2'], ['Untitled board', 'Untitled board 2']].map((taken) => ({ taken, name: freeName(taken) }));

// ---------------------------------------------------------------- a file written by the web app
const boardElements = sanitizeElements([
  ...Array.from({ length: 30 }, (_, k) => T.element(`q${k}`)), { ...T.element('pic', 'image'), assetId: 'pic1' }, { ...T.element('doc', 'file'), assetId: 'doc1' },
]);
const boardDoc = { elements: boardElements, camera: { x: -12.5, y: 1e-7, z: 3.25 } };
const boardAssets = [
  { id: 'pic1', name: 'é "quoted".png', mime: 'image/png', blob: new Blob([Uint8Array.from({ length: 300 }, (_, i) => i & 255)], { type: 'image/png' }) },
  { id: 'doc1', name: 'x.pdf', mime: 'application/octet-stream', blob: new Blob([new Uint8Array(1)]) },
  { id: 'unused', name: 'u', mime: 'image/png', blob: new Blob(['u'], { type: 'image/png' }) },
];
const qwb = { elements: boardElements, camera: boardDoc.camera, file: b64(new Uint8Array(await (await serializeBoard(boardDoc, boardAssets)).arrayBuffer())) };

writeFixture('io', { qwb, decode, names, sizes, sessions, pdfs, strings, boards, parts, records, orphans, fresh, free });
