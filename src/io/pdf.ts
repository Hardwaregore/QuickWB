/**
 * Minimal single-page PDF writer (no dependencies). Owner: io agent.
 *
 * Produces a valid PDF 1.4 file whose single page shows one RGB image
 * stretched over the full page:
 *   catalog -> pages -> page (MediaBox [0 0 widthPt heightPt]) -> content
 *   stream "q W 0 0 H 0 0 cm /Im0 Do Q" + image XObject (DeviceRGB, 8 bpc).
 * Image data is alpha-flattened RGB compressed with zlib/deflate
 * (/FlateDecode) through CompressionStream('deflate') when available;
 * otherwise falls back to an uncompressed stream. Correct xref table with
 * byte offsets, /Info with Title + Producer (escaped PDF strings), and
 * %%EOF. Must work in browsers and in Node >= 18 (tests).
 */

export interface PdfImage {
  /** RGBA, row-major, 4 bytes per pixel (e.g. ImageData.data). Alpha is composited over `background`. */
  readonly rgba: Uint8ClampedArray | Uint8Array;
  readonly width: number;
  readonly height: number;
}

export interface PdfOptions {
  /** Page size in PostScript points (1/72 in). Clamped to [3, 14400]. */
  readonly widthPt: number;
  readonly heightPt: number;
  readonly title?: string;
  /** RGB background used to flatten alpha. Default white [255,255,255]. */
  readonly background?: readonly [number, number, number];
}

type Bytes = Uint8Array<ArrayBuffer>;

/** PDF user-unit limits (Acrobat implementation limits). */
export const MIN_PAGE_PT = 3;
export const MAX_PAGE_PT = 14400;

/** Pixels flattened per chunk: bounds the transient RGB memory to ~3 MB. */
const CHUNK_PIXELS = 1 << 20;

const encoder = new TextEncoder();

function clampPt(v: number): number {
  return Number.isFinite(v) ? Math.min(MAX_PAGE_PT, Math.max(MIN_PAGE_PT, v)) : MIN_PAGE_PT;
}

/** Compact decimal for PDF numbers (no exponent notation, which PDF does not allow). */
function num(v: number): string {
  const s = (Math.round(v * 1e4) / 1e4).toFixed(4);
  return s.replace(/\.?0+$/, '') || '0';
}

/** PDF text string: literal with escapes when ASCII, otherwise UTF-16BE hex with BOM. */
export function pdfString(text: string): string {
  if (/^[\x20-\x7e]*$/.test(text)) return `(${text.replace(/[\\()]/g, (c) => `\\${c}`)})`;
  let hex = 'FEFF';
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    // Control characters would be legal but are useless in a title.
    hex += (c < 0x20 ? 0x20 : c).toString(16).padStart(4, '0').toUpperCase();
  }
  return `<${hex}>`;
}

function clampByte(v: number): number {
  return Number.isFinite(v) ? Math.min(255, Math.max(0, Math.round(v))) : 255;
}

/** Alpha-composite RGBA over `bg` into RGB, yielding bounded chunks. */
function* rgbChunks(img: PdfImage, bg: readonly [number, number, number]): Generator<Bytes> {
  const total = img.width * img.height;
  const [br, bgG, bb] = bg;
  const src = img.rgba;
  for (let start = 0; start < total; start += CHUNK_PIXELS) {
    const n = Math.min(CHUNK_PIXELS, total - start);
    const out = new Uint8Array(n * 3);
    for (let i = 0, s = start * 4, o = 0; i < n; i++, s += 4, o += 3) {
      const a = src[s + 3];
      if (a === 255) {
        out[o] = src[s];
        out[o + 1] = src[s + 1];
        out[o + 2] = src[s + 2];
      } else {
        const ia = 255 - a;
        out[o] = (src[s] * a + br * ia + 127) / 255;
        out[o + 1] = (src[s + 1] * a + bgG * ia + 127) / 255;
        out[o + 2] = (src[s + 2] * a + bb * ia + 127) / 255;
      }
    }
    yield out;
  }
}

/** zlib-compress the chunks; null when CompressionStream is unavailable or fails. */
async function deflate(chunks: Iterable<Bytes>): Promise<Bytes[] | null> {
  if (typeof CompressionStream === 'undefined') return null;
  try {
    const cs = new CompressionStream('deflate');
    const writer = cs.writable.getWriter();
    const reader = cs.readable.getReader();
    const out: Bytes[] = [];
    // Read concurrently, otherwise backpressure would stall the writes.
    const reading = (async () => {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        out.push(new Uint8Array(value));
      }
    })();
    for (const c of chunks) await writer.write(c);
    await writer.close();
    await reading;
    return out;
  } catch {
    return null;
  }
}

export async function imageToPdf(image: PdfImage, opts: PdfOptions): Promise<Blob> {
  const { width, height } = image;
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1) {
    throw new Error('Invalid image size for PDF export.');
  }
  if (image.rgba.length < width * height * 4) throw new Error('Image data is too short for its size.');

  const wPt = clampPt(opts.widthPt);
  const hPt = clampPt(opts.heightPt);
  const bg = opts.background ?? [255, 255, 255];
  const background: [number, number, number] = [clampByte(bg[0]), clampByte(bg[1]), clampByte(bg[2])];

  const compressed = await deflate(rgbChunks(image, background));
  const imageData = compressed ?? [...rgbChunks(image, background)];
  const imageLength = imageData.reduce((n, c) => n + c.length, 0);

  const parts: Bytes[] = [];
  const offsets: number[] = [];
  let pos = 0;
  const push = (b: Bytes): void => {
    parts.push(b);
    pos += b.length;
  };
  const text = (s: string): void => push(encoder.encode(s));
  const beginObj = (n: number): void => {
    offsets[n] = pos;
    text(`${n} 0 obj\n`);
  };

  // Binary comment marks the file as binary for transfer tools.
  push(new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x34, 0x0a, 0x25, 0xe2, 0xe3, 0xcf, 0xd3, 0x0a]));

  beginObj(1);
  text('<< /Type /Catalog /Pages 2 0 R >>\nendobj\n');
  beginObj(2);
  text('<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n');
  beginObj(3);
  text(
    `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${num(wPt)} ${num(hPt)}] ` +
      '/Resources << /XObject << /Im0 5 0 R >> >> /Contents 4 0 R >>\nendobj\n',
  );
  const content = encoder.encode(`q ${num(wPt)} 0 0 ${num(hPt)} 0 0 cm /Im0 Do Q\n`);
  beginObj(4);
  text(`<< /Length ${content.length} >>\nstream\n`);
  push(content);
  text('\nendstream\nendobj\n');
  beginObj(5);
  text(
    `<< /Type /XObject /Subtype /Image /Width ${width} /Height ${height} ` +
      `/ColorSpace /DeviceRGB /BitsPerComponent 8${compressed ? ' /Filter /FlateDecode' : ''} ` +
      `/Length ${imageLength} >>\nstream\n`,
  );
  for (const c of imageData) push(c);
  text('\nendstream\nendobj\n');
  beginObj(6);
  const title = (opts.title ?? '').slice(0, 200);
  text(`<< ${title ? `/Title ${pdfString(title)} ` : ''}/Producer ${pdfString('QuickWB')} >>\nendobj\n`);

  const xref = pos;
  const count = offsets.length; // objects 1..6 plus the free entry 0
  let table = `xref\n0 ${count}\n0000000000 65535 f \n`;
  for (let n = 1; n < count; n++) table += `${String(offsets[n]).padStart(10, '0')} 00000 n \n`;
  text(table);
  text(`trailer\n<< /Size ${count} /Root 1 0 R /Info 6 0 R >>\nstartxref\n${xref}\n%%EOF\n`);

  return new Blob(parts, { type: 'application/pdf' });
}
