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

export async function imageToPdf(image: PdfImage, opts: PdfOptions): Promise<Blob> {
  void image;
  void opts;
  throw new Error('not implemented');
}
