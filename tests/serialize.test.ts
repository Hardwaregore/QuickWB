import { describe, expect, it } from 'vitest';
import {
  MAX_TEXT_CHARS,
  assetToRecord,
  deserializeBoard,
  isValidColor,
  referencedAssetIds,
  sanitizeDocument,
  sanitizeElements,
  sanitizeAssetRecords,
  sanitizeStyle,
  serializeBoard,
} from '../src/core/serialize';
import type { Asset, ImageElement, FileElement, WBElement } from '../src/core/types';
import { decodeTextBytes } from '../src/io/decode';
import { STYLE, rect } from './helpers';

const base = { x: 1, y: 2, w: 3, h: 4, rotation: 0, style: STYLE };

describe('isValidColor', () => {
  it.each(['ink', 'transparent', '#fff', '#FFFFFF', '#aabbccdd'])('accepts %s', (c) => {
    expect(isValidColor(c)).toBe(true);
  });
  it.each(['red', '#ff', '#ggg', '#fffff', 'rgb(0,0,0)', '', 'INK', 12, null, undefined, {}, '#fff;x'])(
    'rejects %s',
    (c) => {
      expect(isValidColor(c)).toBe(false);
    },
  );
});

describe('sanitizeStyle', () => {
  it('keeps valid fields and falls back per field', () => {
    const s = sanitizeStyle(
      { stroke: '#123456', fill: 'bad', strokeWidth: -1, dash: 'dashed', opacity: 7, fontSize: NaN, fontFamily: 'x' },
      STYLE,
    );
    expect(s.stroke).toBe('#123456');
    expect(s.fill).toBe(STYLE.fill);
    expect(s.strokeWidth).toBe(STYLE.strokeWidth);
    expect(s.dash).toBe('dashed');
    expect(s.opacity).toBe(1);
    expect(s.fontSize).toBe(STYLE.fontSize);
    expect(s.fontFamily).toBe('sans');
  });
  it('clamps negative opacity', () => {
    expect(sanitizeStyle({ opacity: -5 }, STYLE).opacity).toBe(0);
  });
  it.each([null, undefined, 5, 'x', [], NaN])('survives %s', (v) => {
    expect(sanitizeStyle(v, STYLE)).toEqual(STYLE);
  });
});

describe('sanitizeElements', () => {
  it('accepts every element type', () => {
    const input = [
      { ...base, id: 'a', type: 'rect', text: 'hi' },
      { ...base, id: 'b', type: 'ellipse', text: '' },
      { ...base, id: 'c', type: 'diamond', text: '' },
      { ...base, id: 'd', type: 'note', text: 'n' },
      { ...base, id: 'e', type: 'text', text: 'free' },
      { ...base, id: 'f', type: 'path', points: [0, 0, 1, 1], highlighter: true },
      { ...base, id: 'g', type: 'line', points: [0, 0, 1, 1] },
      { ...base, id: 'h', type: 'line', points: [0, 0, 1, 1, 2, 0] },
      { ...base, id: 'i', type: 'image', assetId: 'as1' },
      { ...base, id: 'j', type: 'file', assetId: 'as2', name: 'f.pdf', mime: 'application/pdf', size: 12 },
    ];
    const out = sanitizeElements(input);
    expect(out).toEqual(input);
  });

  it('keeps the widths of a path when there is a number per point, clamped, else drops only them', () => {
    const p = { ...base, id: 'p', type: 'path', points: [0, 0, 1, 1, 2, 0], highlighter: false };
    const read = (extra: Record<string, unknown>) => sanitizeElements([{ ...p, ...extra }])[0];
    expect(read({ widths: [0.5, 1, 2] })).toEqual({ ...p, widths: [0.5, 1, 2] });
    expect(read({ widths: [0, 1, 99] })).toEqual({ ...p, widths: [0.02, 1, 4] });
    for (const widths of [[1, 1], [1, 1, 1, 1], [1, 1, null], [1, 1, '1'], [1, 1, NaN], 'abc', 1, null, undefined, {}]) {
      const out = read({ widths });
      expect(out).toEqual(p);
      expect('widths' in out).toBe(false);
    }
    // Kept (not shown) by highlighters and dashed strokes; no other type has them.
    expect(read({ widths: [1, 2, 3], highlighter: true })).toMatchObject({ widths: [1, 2, 3], highlighter: true });
    expect('widths' in sanitizeElements([{ ...base, id: 'l', type: 'line', points: [0, 0, 1, 1], widths: [1, 1] }])[0]).toBe(false);
  });

  it('round-trips a hand-built element', () => {
    const r = rect('r', 5, 6, 7, 8, 'txt');
    expect(sanitizeElements([r])).toEqual([r]);
  });

  it('drops unknown types and non-objects', () => {
    const out = sanitizeElements([
      null,
      5,
      'x',
      [],
      undefined,
      { ...base, id: 'a', type: 'star' },
      { ...base, id: 'b' },
      { ...base, id: 'c', type: 7 },
      { ...base, id: 'ok', type: 'rect', text: '' },
    ]);
    expect(out.map((e) => e.id)).toEqual(['ok']);
  });

  it('returns [] for non-arrays', () => {
    for (const v of [null, undefined, 1, 'a', {}, { length: 3 }]) expect(sanitizeElements(v)).toEqual([]);
  });

  it('drops elements with non-finite or non-number geometry', () => {
    const bad = [NaN, Infinity, -Infinity, '5', null, undefined, {}, 1e31];
    for (const key of ['x', 'y', 'w', 'h']) {
      for (const v of bad) {
        const el = { ...base, id: 'a', type: 'rect', text: '', [key]: v };
        expect(sanitizeElements([el])).toEqual([]);
      }
    }
  });

  it('normalises negative w/h, bad rotation, line rotation', () => {
    const [r, l, n] = sanitizeElements([
      { ...base, id: 'a', type: 'rect', w: -3, h: -4, rotation: NaN, text: '' },
      { ...base, id: 'b', type: 'line', rotation: 1.5, points: [0, 0, 1, 1] },
      { ...base, id: 'c', type: 'rect', text: '', rotation: 2 },
    ]);
    expect(r).toMatchObject({ w: 3, h: 4, rotation: 0 });
    expect(l.rotation).toBe(0);
    expect(n.rotation).toBe(2);
  });

  it('keeps extreme-but-sane coordinates (deep zoom)', () => {
    const [e] = sanitizeElements([{ ...base, id: 'a', type: 'rect', x: 1e15, w: 1e-15, h: 1e-20, text: '' }]);
    expect(e).toMatchObject({ x: 1e15, w: 1e-15, h: 1e-20 });
  });

  it('validates point lists', () => {
    const mk = (type: string, points: unknown) => sanitizeElements([{ ...base, id: 'a', type, points }]);
    expect(mk('path', [])).toEqual([]);
    expect(mk('path', [1])).toEqual([]);
    expect(mk('path', [1, 2, 3])).toEqual([]);
    expect(mk('path', [1, NaN])).toEqual([]);
    expect(mk('path', [1, Infinity])).toEqual([]);
    expect(mk('path', 'abc')).toEqual([]);
    expect(mk('path', { length: 2, 0: 1, 1: 2 })).toEqual([]);
    expect(mk('path', [1, '2'])).toEqual([]);
    expect(mk('line', [1, 2])).toEqual([]);
    expect(mk('line', [1, 2, 3, 4, 5])).toEqual([]);
    expect(mk('line', [1, 2, 3, 4, 5, 6, 7, 8])).toEqual([]);
    expect(mk('line', [1, 2, 3, NaN])).toEqual([]);
    expect(mk('path', [0, 0])).toHaveLength(1);
  });

  it('rejects absurd point counts and strings', () => {
    const huge = new Array<number>(4_000_002).fill(0);
    expect(sanitizeElements([{ ...base, id: 'a', type: 'path', points: huge }])).toEqual([]);
    const text = 'x'.repeat(1_000_001);
    expect(sanitizeElements([{ ...base, id: 'a', type: 'image', assetId: text }])).toEqual([]);
    expect(sanitizeElements([{ ...base, id: 'a', type: 'file', assetId: 'x', name: text, mime: 'a', size: 1 }])).toEqual(
      [],
    );
    const ok = sanitizeElements([{ ...base, id: 'a', type: 'text', text: 'x'.repeat(1_000_000) }]);
    expect(ok).toHaveLength(1);
  });

  it('truncates over-long element text instead of dropping the element', () => {
    const long = 'Log: ' + '2026-01-01 12:00:00 INFO request handled ok\n'.repeat(25000);
    expect(long.length).toBeGreaterThan(MAX_TEXT_CHARS);
    for (const type of ['text', 'rect', 'note'] as const) {
      const out = sanitizeElements([{ ...base, id: 'a', type, text: long }]);
      expect(out).toHaveLength(1);
      const el = out[0];
      expect('text' in el && el.text).toBe(long.slice(0, MAX_TEXT_CHARS));
    }
    // Never leaves half a surrogate pair at the cut.
    const emoji = 'x'.repeat(MAX_TEXT_CHARS - 1) + '\u{1F600}tail';
    const [cut] = sanitizeElements([{ ...base, id: 'a', type: 'text', text: emoji }]);
    expect(cut && 'text' in cut && cut.text).toBe('x'.repeat(MAX_TEXT_CHARS - 1));
  });

  it('round-trips over-long text through a saved board', async () => {
    const el = { ...base, id: 't', type: 'text', text: 'y'.repeat(1_100_000) };
    const blob = new Blob([JSON.stringify({ app: 'quickwb', version: 1, document: { elements: [el] }, assets: [] })]);
    const { doc } = await deserializeBoard(blob);
    expect(doc.elements).toHaveLength(1);
    // A board saved from the truncated document loads unchanged.
    const again = await deserializeBoard(await serializeBoard(doc, []));
    expect(again.doc.elements).toEqual(doc.elements);
  });

  it('keeps locked only when it is literally true', () => {
    const [a, b, c, d] = sanitizeElements([
      { ...base, id: 'a', type: 'rect', locked: true },
      { ...base, id: 'b', type: 'rect', locked: false },
      { ...base, id: 'c', type: 'rect', locked: 'true' },
      { ...base, id: 'd', type: 'image', assetId: 'x', locked: 1 },
    ]);
    expect(a.locked).toBe(true);
    expect('locked' in b).toBe(false);
    expect('locked' in c).toBe(false);
    expect('locked' in d).toBe(false);
    const sanitizedDoc = sanitizeDocument({ elements: [{ ...base, id: 'l', type: 'line', points: [0, 0, 1, 1], locked: true }] });
    expect(sanitizedDoc.elements[0].locked).toBe(true);
  });

  it('handles wrong-typed fields everywhere', () => {
    const out = sanitizeElements([
      { ...base, id: 'a', type: 'rect', text: 5, style: 'x' },
      { ...base, id: 'b', type: 'text', text: {} },
      { ...base, id: 'c', type: 'image', assetId: 5 },
      { ...base, id: 'd', type: 'image', assetId: '' },
      { ...base, id: 'e', type: 'file', assetId: 'a', name: 1, mime: 'x', size: 1 },
      { ...base, id: 'f', type: 'file', assetId: 'a', name: 'n', mime: 'x', size: -4 },
      { ...base, id: 'g', type: 'path', points: [0, 0], highlighter: 'yes' },
    ]);
    expect(out.map((e) => e.id)).toEqual(['f', 'g']);
    expect((out[0] as FileElement).size).toBe(0);
    expect(out[1]).toMatchObject({ highlighter: false });
  });

  it('missing text defaults to empty; missing style falls back', () => {
    const [r] = sanitizeElements([{ id: 'a', type: 'rect', x: 0, y: 0, w: 1, h: 1 }]);
    expect(r).toMatchObject({ text: '', rotation: 0 });
    expect(r.style.stroke).toBe('ink');
  });

  it('re-ids duplicate and invalid ids', () => {
    const out = sanitizeElements([
      { ...base, id: 'dup', type: 'rect', text: '' },
      { ...base, id: 'dup', type: 'rect', text: '' },
      { ...base, id: 5, type: 'rect', text: '' },
      { ...base, id: '', type: 'rect', text: '' },
      { ...base, type: 'rect', text: '' },
      { ...base, id: 'x'.repeat(500), type: 'rect', text: '' },
    ]);
    expect(out).toHaveLength(6);
    expect(new Set(out.map((e) => e.id)).size).toBe(6);
    expect(out[0].id).toBe('dup');
    for (const e of out) expect(typeof e.id).toBe('string');
  });

  it('is immune to prototype pollution', () => {
    const json =
      '[{"__proto__":{"polluted":1},"constructor":{"prototype":{"polluted":2}},"id":"a","type":"rect","x":0,"y":0,"w":1,"h":1,' +
      '"text":"","style":{"__proto__":{"polluted":3},"stroke":"#fff"}}]';
    const out = sanitizeElements(JSON.parse(json));
    expect(out).toHaveLength(1);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(Object.keys(out[0]).sort()).toEqual(['h', 'id', 'rotation', 'style', 'text', 'type', 'w', 'x', 'y']);
    expect(Object.getPrototypeOf(out[0])).toBe(Object.prototype);
    expect(Object.keys(out[0].style)).not.toContain('__proto__');
  });

  it('does not read inherited properties', () => {
    const proto = { x: 1, y: 1, w: 1, h: 1, id: 'a', type: 'rect', text: '' };
    expect(sanitizeElements([Object.create(proto)])).toEqual([]);
  });

  it('never throws on hostile objects', () => {
    const evil = {
      get x(): number {
        throw new Error('getter');
      },
    };
    expect(() => sanitizeElements([evil, { ...base, id: 'a', type: 'rect', text: '' }])).not.toThrow();
  });

  it('strips unknown extra fields', () => {
    const [e] = sanitizeElements([{ ...base, id: 'a', type: 'rect', text: '', evil: '<script>' }]);
    expect('evil' in e).toBe(false);
  });
});

describe('sanitizeDocument', () => {
  it('returns empty for garbage', () => {
    for (const v of [null, undefined, 1, 'x', [], NaN]) expect(sanitizeDocument(v)).toEqual({ elements: [] });
  });
  it('keeps a valid camera and clamps zoom', () => {
    expect(sanitizeDocument({ elements: [], camera: { x: 1, y: 2, z: 3 } }).camera).toEqual({ x: 1, y: 2, z: 3 });
    expect(sanitizeDocument({ elements: [], camera: { x: 1, y: 2, z: 1e20 } }).camera?.z).toBe(1e12);
    expect(sanitizeDocument({ elements: [], camera: { x: 1, y: 2, z: 1e-20 } }).camera?.z).toBe(1e-12);
  });
  it('drops bad cameras', () => {
    for (const camera of [{ x: NaN, y: 0, z: 1 }, { x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: -1 }, { x: 0, y: 0 }, 'x', null]) {
      expect(sanitizeDocument({ elements: [], camera }).camera).toBeUndefined();
    }
  });
  it('filters elements', () => {
    const doc = sanitizeDocument({ elements: [rect('a'), { nope: 1 }] });
    expect(doc.elements.map((e) => e.id)).toEqual(['a']);
  });
});

function img(id: string, assetId: string): ImageElement {
  return { ...base, id, type: 'image', assetId };
}

describe('serializeBoard / deserializeBoard', () => {
  const png: Asset = {
    id: 'a1',
    name: 'p.png',
    mime: 'image/png',
    blob: new Blob([new Uint8Array([137, 80, 78, 71, 0, 255, 1])], { type: 'image/png' }),
  };
  const unused: Asset = { id: 'u', name: 'u', mime: 'image/png', blob: new Blob(['zz']) };

  async function bytes(b: Blob): Promise<number[]> {
    return [...new Uint8Array(await b.arrayBuffer())];
  }

  it('round-trips elements, camera and referenced assets only', async () => {
    const pen: WBElement = { ...base, id: 'p', type: 'path', points: [0, 0, 3, 4], highlighter: false, widths: [0.25, 1.375] };
    const els: WBElement[] = [rect('r'), img('i', 'a1'), pen];
    const blob = await serializeBoard({ elements: els, camera: { x: 1, y: 2, z: 3 } }, [png, unused]);
    const { doc, assets } = await deserializeBoard(blob);
    expect(doc.elements).toEqual(els);
    expect(doc.camera).toEqual({ x: 1, y: 2, z: 3 });
    expect(assets).toHaveLength(1);
    expect(assets[0]).toMatchObject({ id: 'a1', name: 'p.png', mime: 'image/png' });
    expect(await bytes(assets[0].blob)).toEqual(await bytes(png.blob));
  });

  it('handles empty boards and no assets', async () => {
    const { doc, assets } = await deserializeBoard(await serializeBoard({ elements: [] }, []));
    expect(doc.elements).toEqual([]);
    expect(assets).toEqual([]);
  });

  it('round-trips a large asset (chunked base64)', async () => {
    const data = new Uint8Array(1_000_003);
    for (let i = 0; i < data.length; i++) data[i] = (i * 31 + 7) & 255;
    const big: Asset = { id: 'big', name: 'big.bin', mime: 'image/png', blob: new Blob([data]) };
    const blob = await serializeBoard({ elements: [img('i', 'big')] }, [big]);
    const { assets } = await deserializeBoard(blob);
    const out = new Uint8Array(await assets[0].blob.arrayBuffer());
    expect(out.length).toBe(data.length);
    expect(out.every((v, i) => v === data[i])).toBe(true);
  });

  it('round-trips byte lengths around chunk boundaries', async () => {
    for (const n of [0, 1, 2, 3, 32765, 32766, 32767, 65532, 65533]) {
      const d = new Uint8Array(n).map((_, i) => (i * 7) & 255);
      const a: Asset = { id: 'x', name: 'x', mime: 'image/png', blob: new Blob([d]) };
      const { assets } = await deserializeBoard(await serializeBoard({ elements: [img('i', 'x')] }, [a]));
      expect(await bytes(assets[0].blob)).toEqual([...d]);
    }
  });

  it('restricts non-image mime types to octet-stream and keeps safe image types', async () => {
    const file: FileElement = { ...base, id: 'f', type: 'file', assetId: 'p', name: 'a.pdf', mime: 'application/pdf', size: 1 };
    const assets: Asset[] = [
      { id: 'p', name: 'a.pdf', mime: 'application/pdf', blob: new Blob(['%PDF']) },
      { id: 's', name: 's.svg', mime: 'image/svg+xml', blob: new Blob(['<svg/>']) },
      { id: 'h', name: 'h.html', mime: 'text/html', blob: new Blob(['<script>']) },
    ];
    const els = [file, img('i1', 's'), img('i2', 'h')];
    const out = await deserializeBoard(await serializeBoard({ elements: els }, assets));
    const byId = new Map(out.assets.map((a) => [a.id, a]));
    expect(byId.get('p')?.mime).toBe('application/octet-stream');
    expect(byId.get('s')?.mime).toBe('image/svg+xml');
    expect(byId.get('h')?.mime).toBe('application/octet-stream');
  });

  const file = (obj: unknown) => new Blob([typeof obj === 'string' ? obj : JSON.stringify(obj)]);

  it('rejects non-JSON and non-QuickWB files with a message', async () => {
    for (const f of ['not json', '', '[]', 'null', '42', '{}', '{"app":"other","version":1,"document":{}}',
      '{"app":"quickwb","version":1}', '{"app":"quickwb","version":"1","document":{}}',
      '{"app":"quickwb","version":0,"document":{}}', '{"app":"quickwb","version":1,"document":[]}']) {
      await expect(deserializeBoard(file(f))).rejects.toThrow(/QuickWB/);
    }
  });

  it('rejects newer versions', async () => {
    await expect(deserializeBoard(file({ app: 'quickwb', version: 99, document: {} }))).rejects.toThrow(/newer/);
  });

  it('sanitises hostile content inside a valid wrapper', async () => {
    const hostile = {
      app: 'quickwb',
      version: 1,
      document: {
        elements: [
          { ...base, id: 'i', type: 'image', assetId: 'a' },
          { ...base, id: 'i', type: 'rect', text: '', x: NaN },
          { ...base, id: 'i', type: 'rect', text: '', x: 0 },
        ],
        camera: { x: 'a', y: 0, z: 1 },
      },
      assets: [
        { id: 'a', name: 5, mime: 'text/html', data: 'AAEC' },
        { id: 'a', name: 'dup', mime: 'image/png', data: 'AAEC' },
        { id: 'b', name: 'unreferenced', mime: 'image/png', data: 'AAEC' },
        { id: 'c', mime: 'image/png', data: '!!!notbase64' },
        { id: 7, data: 'AAEC' },
        null,
        'x',
        { id: '__proto__', data: 'AAEC' },
      ],
    };
    const { doc, assets } = await deserializeBoard(file(hostile));
    expect(doc.camera).toBeUndefined();
    expect(doc.elements).toHaveLength(2);
    expect(new Set(doc.elements.map((e) => e.id)).size).toBe(2);
    expect(assets).toHaveLength(1);
    expect(assets[0]).toMatchObject({ id: 'a', name: 'file', mime: 'application/octet-stream' });
    expect(await bytes(assets[0].blob)).toEqual([0, 1, 2]);
    expect(({} as Record<string, unknown>).data).toBeUndefined();
  });

  it('survives __proto__ keys in the raw JSON', async () => {
    const raw =
      '{"__proto__":{"x":1},"app":"quickwb","version":1,"document":{"__proto__":{"elements":[1]},"elements":[]},"assets":"nope"}';
    const { doc, assets } = await deserializeBoard(file(raw));
    expect(doc.elements).toEqual([]);
    expect(assets).toEqual([]);
  });

  it('referencedAssetIds', () => {
    const f: FileElement = { ...base, id: 'f', type: 'file', assetId: 'p', name: 'n', mime: 'm', size: 1 };
    expect([...referencedAssetIds([rect('r'), img('i', 'a'), f])].sort()).toEqual(['a', 'p']);
  });
});

describe('assetToRecord / sanitizeAssetRecords', () => {
  it('round-trips wanted assets and sanitises the rest', async () => {
    const png: Asset = { id: 'p', name: 'a.png', mime: 'image/png', blob: new Blob([new Uint8Array([1, 2, 3, 250])]) };
    const html: Asset = { id: 'h', name: 'x.html', mime: 'text/html', blob: new Blob(['<b>x</b>']) };
    const recs = [await assetToRecord(png), await assetToRecord(html), await assetToRecord(png)];
    const out = sanitizeAssetRecords(
      [...recs, { id: 'bad', data: '!!!' }, { id: 'unwanted', data: 'AAAA' }, null, 'x'],
      new Set(['p', 'h', 'bad']),
    );
    expect(out.map((a) => [a.id, a.mime, a.name])).toEqual([
      ['p', 'image/png', 'a.png'],
      ['h', 'application/octet-stream', 'x.html'],
    ]);
    expect(Array.from(new Uint8Array(await out[0].blob.arrayBuffer()))).toEqual([1, 2, 3, 250]);
    expect(sanitizeAssetRecords('nope', new Set(['p']))).toEqual([]);
  });
});

describe('decodeTextBytes (imported text files)', () => {
  const bytes = (...b: number[]): Uint8Array => new Uint8Array(b);
  const utf8 = (s: string): Uint8Array => new TextEncoder().encode(s);

  it('decodes UTF-8 and drops the BOM', () => {
    expect(decodeTextBytes(utf8('café ✓'))).toBe('café ✓');
    expect(decodeTextBytes(bytes(0xef, 0xbb, 0xbf, 0x68, 0x69))).toBe('hi');
  });

  it('falls back to windows-1252 for Latin-1 bytes instead of U+FFFD', () => {
    // 'café naïve' in latin-1, and a windows-1252 curly quote / euro sign.
    expect(decodeTextBytes(bytes(0x63, 0x61, 0x66, 0xe9, 0x20, 0x6e, 0x61, 0xef, 0x76, 0x65))).toBe('café naïve');
    expect(decodeTextBytes(bytes(0x93, 0x68, 0x69, 0x94, 0x20, 0x80))).toBe('“hi” €');
  });

  it('returns null for non-Latin legacy encodings (no mojibake; kept as a file card)', () => {
    // Shift_JIS '日本語のテキスト', GBK '中文文本测试', cp1251 'Привет мир'.
    expect(decodeTextBytes(bytes(147, 250, 150, 123, 140, 234, 130, 204, 131, 101, 131, 76, 131, 88, 131, 103))).toBeNull();
    expect(decodeTextBytes(bytes(214, 208, 206, 196, 206, 196, 177, 190, 178, 226, 202, 212))).toBeNull();
    expect(decodeTextBytes(bytes(207, 240, 232, 226, 229, 242, 32, 236, 232, 240))).toBeNull();
    // Latin text with accents in a longer sentence still decodes.
    const fr = Array.from('Le garçon a mangé une crème brûlée à Noël.', (c) => c.charCodeAt(0));
    expect(decodeTextBytes(bytes(...fr))).toBe('Le garçon a mangé une crème brûlée à Noël.');
  });

  it('decodes UTF-16 with a byte-order mark', () => {
    expect(decodeTextBytes(bytes(0xff, 0xfe, 0x68, 0x00, 0xe9, 0x00))).toBe('hé');
    expect(decodeTextBytes(bytes(0xfe, 0xff, 0x00, 0x68, 0x00, 0xe9))).toBe('hé');
  });

  it('returns null for binary-looking bytes (kept as a file card)', () => {
    expect(decodeTextBytes(bytes(0x68, 0x00, 0x69))).toBeNull();
    const noise = new Uint8Array(256);
    for (let i = 0; i < 256; i++) noise[i] = (i * 37) & 255;
    expect(decodeTextBytes(noise)).toBeNull();
    expect(decodeTextBytes(utf8('line\ttab\r\nnext\f'))).toBe('line\ttab\r\nnext\f');
  });
});
