import { describe, expect, it } from 'vitest';
import { imageToPdf, pdfString } from '../src/io/pdf';

// The project has no @types/node, so node:zlib is loaded untyped through a non-literal specifier.
const ZLIB = 'node:zlib';
const { inflateSync } = (await import(/* @vite-ignore */ ZLIB)) as { inflateSync: (b: Uint8Array) => Uint8Array };

const latin1 = (b: Uint8Array): string => new TextDecoder('latin1').decode(b);
const sameBytes = (a: Uint8Array, b: Uint8Array): boolean => a.length === b.length && a.every((v, i) => v === b[i]);

function makeImage(width: number, height: number): Uint8Array {
  const rgba = new Uint8Array(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    rgba[i * 4] = (i * 7) & 255;
    rgba[i * 4 + 1] = (i * 13) & 255;
    rgba[i * 4 + 2] = (i * 29) & 255;
    rgba[i * 4 + 3] = i % 3 === 0 ? 0 : i % 3 === 1 ? 128 : 255;
  }
  return rgba;
}

/** The RGB the writer should produce (same rounding as the implementation). */
function expectedRgb(rgba: Uint8Array, bg: [number, number, number]): Uint8Array {
  const n = rgba.length / 4;
  const out = new Uint8Array(n * 3);
  for (let i = 0; i < n; i++) {
    const a = rgba[i * 4 + 3];
    for (let c = 0; c < 3; c++) {
      out[i * 3 + c] = Math.floor((rgba[i * 4 + c] * a + bg[c] * (255 - a) + 127) / 255);
    }
  }
  return out;
}

interface Parsed {
  bytes: Uint8Array;
  text: string;
}

async function build(width: number, height: number, opts: Parameters<typeof imageToPdf>[1]) {
  const rgba = makeImage(width, height);
  const blob = await imageToPdf({ rgba, width, height }, opts);
  const bytes = new Uint8Array(await blob.arrayBuffer());
  return { rgba, blob, parsed: { bytes, text: latin1(bytes) } as Parsed };
}

function streamOf(p: Parsed, objNum: number): { dict: string; data: Uint8Array } {
  const start = p.text.indexOf(`\n${objNum} 0 obj\n`) + 1;
  expect(start).toBeGreaterThan(0);
  const streamKw = p.text.indexOf('stream\n', start);
  const dict = p.text.slice(start, streamKw);
  const length = Number(/\/Length (\d+)/.exec(dict)?.[1]);
  const dataStart = streamKw + 'stream\n'.length;
  const data = p.bytes.slice(dataStart, dataStart + length);
  // /Length must be exact: endstream follows right after the data.
  expect(p.text.slice(dataStart + length, dataStart + length + 11)).toBe('\nendstream\n');
  return { dict, data };
}

describe('imageToPdf', () => {
  it('writes a structurally valid PDF', async () => {
    const { blob, parsed } = await build(37, 21, { widthPt: 300, heightPt: 170.25, title: 'My (board) \\ x' });
    expect(blob.type).toBe('application/pdf');
    const { text } = parsed;
    expect(text.startsWith('%PDF-1.4\n')).toBe(true);
    expect(text.endsWith('%%EOF\n')).toBe(true);

    const startxref = Number(/startxref\n(\d+)\n%%EOF\n$/.exec(text)?.[1]);
    expect(text.slice(startxref, startxref + 5)).toBe('xref\n');
    const xref = text.slice(startxref);
    const head = /^xref\n0 (\d+)\n/.exec(xref);
    const count = Number(head?.[1]);
    expect(count).toBe(7);
    const entriesStart = startxref + (head?.[0].length ?? 0);
    for (let n = 0; n < count; n++) {
      const entry = text.slice(entriesStart + n * 20, entriesStart + (n + 1) * 20);
      expect(entry).toMatch(/^\d{10} \d{5} [nf] \n$/);
      if (n === 0) continue;
      const off = Number(entry.slice(0, 10));
      expect(text.slice(off, off + `${n} 0 obj`.length)).toBe(`${n} 0 obj`);
    }
    expect(text).toContain(`/Size ${count} /Root 1 0 R /Info 6 0 R`);
    expect(text).toContain('/MediaBox [0 0 300 170.25]');
    expect(text).toContain('/Title (My \\(board\\) \\\\ x)');

    const content = streamOf(parsed, 4);
    expect(latin1(content.data)).toBe('q 300 0 0 170.25 0 0 cm /Im0 Do Q\n');
  });

  it('stores alpha-flattened RGB that inflates to the expected bytes', async () => {
    const bg: [number, number, number] = [10, 200, 30];
    const { rgba, parsed } = await build(64, 33, { widthPt: 48, heightPt: 24.75, background: bg });
    const img = streamOf(parsed, 5);
    expect(img.dict).toContain('/Width 64 /Height 33');
    expect(img.dict).toContain('/ColorSpace /DeviceRGB /BitsPerComponent 8');
    const raw = img.dict.includes('/FlateDecode') ? inflateSync(img.data) : img.data;
    expect(sameBytes(raw, expectedRgb(rgba, bg))).toBe(true);
  });

  it('handles images larger than one flatten chunk', async () => {
    const { rgba, parsed } = await build(1200, 1000, { widthPt: 900, heightPt: 750 });
    const img = streamOf(parsed, 5);
    const raw = inflateSync(img.data);
    expect(raw.length).toBe(1200 * 1000 * 3);
    expect(sameBytes(raw, expectedRgb(rgba, [255, 255, 255]))).toBe(true);
  });

  it('clamps the page size and rejects bad input', async () => {
    const { parsed } = await build(2, 2, { widthPt: 1e9, heightPt: Number.NaN });
    expect(parsed.text).toContain('/MediaBox [0 0 14400 3]');
    await expect(imageToPdf({ rgba: new Uint8Array(4), width: 0, height: 1 }, { widthPt: 10, heightPt: 10 })).rejects.toThrow();
    await expect(imageToPdf({ rgba: new Uint8Array(4), width: 2, height: 2 }, { widthPt: 10, heightPt: 10 })).rejects.toThrow();
  });

  it('encodes non-ASCII titles as UTF-16BE', () => {
    expect(pdfString('a(b)')).toBe('(a\\(b\\))');
    expect(pdfString('é')).toBe('<FEFF00E9>');
  });

  it('opens in pdf.js with one page of the right size', async () => {
    const { parsed } = await build(40, 30, { widthPt: 123.5, heightPt: 77, title: 'Tableau ✓' });
    const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
    const task = pdfjs.getDocument({ data: parsed.bytes.slice(), verbosity: 0 });
    try {
      const doc = await task.promise;
      expect(doc.numPages).toBe(1);
      const page = await doc.getPage(1);
      expect(page.view).toEqual([0, 0, 123.5, 77]);
      const { info } = await doc.getMetadata();
      expect((info as { Title?: string }).Title).toBe('Tableau ✓');
      const ops = await page.getOperatorList();
      expect(ops.fnArray).toContain(pdfjs.OPS.paintImageXObject);
    } finally {
      await task.destroy();
    }
  });
});
