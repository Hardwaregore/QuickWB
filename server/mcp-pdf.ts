/**
 * The size of a PDF's first page, for render_latex (mcp-tools.ts): the image
 * element of a compiled figure gets its aspect ratio from it, as the client's
 * figures get theirs from pdf.js (solve/session.ts measurePdf).
 *
 * pdflatex writes the page dictionaries either plainly or, with object
 * compression on (TeX Live's default), inside a Flate-compressed object
 * stream; both are searched. Only our own compiler's output is read, so this
 * is a small scanner rather than a PDF parser.
 */
import { constants, inflateSync } from 'node:zlib';

/** Points (1/72 inch). */
export interface PageSize {
  readonly width: number;
  readonly height: number;
}

const BOX = /\/MediaBox\s*\[\s*(-?[\d.]+)\s+(-?[\d.]+)\s+(-?[\d.]+)\s+(-?[\d.]+)\s*\]/;
/** Inflating stops here: a figure's page dictionary is tiny. */
const MAX_INFLATED = 4 * 1024 * 1024;

function boxIn(text: string): PageSize | null {
  const m = BOX.exec(text);
  if (!m) return null;
  const [x0, y0, x1, y1] = [m[1], m[2], m[3], m[4]].map(Number) as [number, number, number, number];
  const width = Math.abs(x1 - x0);
  const height = Math.abs(y1 - y0);
  return width > 0 && height > 0 && Number.isFinite(width) && Number.isFinite(height) ? { width, height } : null;
}

/** The first MediaBox found, plain or in a compressed stream; null when there is none. */
export function pdfPageSize(pdf: Buffer): PageSize | null {
  const raw = pdf.toString('latin1');
  const plain = boxIn(raw);
  if (plain) return plain;
  const re = /stream\r?\n/g;
  for (let m = re.exec(raw); m; m = re.exec(raw)) {
    const from = m.index + m[0].length;
    const to = raw.indexOf('endstream', from);
    if (to < 0) break;
    let inflated: Buffer;
    try {
      inflated = inflateSync(pdf.subarray(from, to), { finishFlush: constants.Z_SYNC_FLUSH, maxOutputLength: MAX_INFLATED });
    } catch {
      continue;
    }
    const found = boxIn(inflated.toString('latin1'));
    if (found) return found;
    re.lastIndex = to;
  }
  return null;
}
