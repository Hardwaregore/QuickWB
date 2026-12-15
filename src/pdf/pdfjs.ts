/**
 * pdf.js, loaded on demand. Owner: pdf agent. Import this module dynamically:
 * it carries the table of the decoder, font and character-map files.
 *
 * pdfjs-dist >= 6 has no eval-based font path any more (the `isEvalSupported`
 * option was removed with it), so the defaults are the hardened ones.
 */
import type { PageSource } from './pages';

type PdfJs = typeof import('pdfjs-dist');
let pdfjsPromise: Promise<PdfJs> | null = null;

function loadPdfJs(): Promise<PdfJs> {
  pdfjsPromise ??= import('pdfjs-dist').then((mod) => {
    mod.GlobalWorkerOptions.workerSrc = new URL('pdfjs-dist/build/pdf.worker.min.mjs', import.meta.url).href;
    return mod;
  });
  // Allow a retry after a failed chunk load.
  pdfjsPromise.catch(() => {
    pdfjsPromise = null;
  });
  return pdfjsPromise;
}

/**
 * Files pdf.js loads only for documents that need them (JBIG2 / JPEG 2000
 * scans, fonts a PDF does not embed, CJK character maps), served by this app:
 * the CSP allows no other host, and never a data: URL.
 */
const DATA_URLS = import.meta.glob<string>(
  [
    '/node_modules/pdfjs-dist/wasm/*.wasm',
    '/node_modules/pdfjs-dist/standard_fonts/*.{pfb,ttf}',
    '/node_modules/pdfjs-dist/cmaps/*.bcmap',
  ],
  { eager: true, query: '?url&no-inline', import: 'default' },
);

const DATA_DIRS: Readonly<Record<string, string>> = {
  wasmUrl: 'wasm',
  standardFontDataUrl: 'standard_fonts',
  cMapUrl: 'cmaps',
};

/** pdf.js's BinaryDataFactory: the build hashes file names, so there is no base URL to give it. */
class BundledData {
  async fetch({ kind, filename }: { kind: string; filename: string }): Promise<Uint8Array> {
    const url = DATA_URLS[`/node_modules/pdfjs-dist/${DATA_DIRS[kind]}/${filename}`];
    const res = url ? await fetch(url) : null;
    if (!res?.ok) throw new Error(`Unable to load ${filename}`);
    return new Uint8Array(await res.arrayBuffer());
  }
}

/** Pages whose parsed contents are kept for the next render. */
const KEPT_PAGES = 6;

/** Open a PDF. Rejects for files that are not PDFs, and with a PasswordException for locked ones. */
export async function openPdf(blob: Blob): Promise<PageSource> {
  const pdfjs = await loadPdfJs();
  const task = pdfjs.getDocument({
    data: new Uint8Array(await blob.arrayBuffer()),
    BinaryDataFactory: BundledData,
    useWorkerFetch: false,
  });
  let doc: Awaited<typeof task.promise>;
  try {
    doc = await task.promise;
  } catch (err) {
    await task.destroy();
    throw err;
  }
  const recent: number[] = [];
  const used = async (n: number): Promise<void> => {
    const i = recent.indexOf(n);
    if (i >= 0) recent.splice(i, 1);
    recent.push(n);
    if (recent.length > KEPT_PAGES) (await doc.getPage(recent.shift() as number)).cleanup();
  };
  return {
    numPages: doc.numPages,
    async size(n) {
      const page = await doc.getPage(n);
      // Honours /Rotate, the crop box and UserUnit.
      const { width, height } = page.getViewport({ scale: 1 });
      return { width, height };
    },
    async render(n, scale, x, y, width, height) {
      const page = await doc.getPage(n);
      const canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      try {
        if (canvas.width !== width || canvas.height !== height) throw new Error('canvas too large');
        await page.render({ canvas, viewport: page.getViewport({ scale, offsetX: -x, offsetY: -y }) }).promise;
      } catch (err) {
        canvas.width = 0;
        canvas.height = 0;
        throw err;
      }
      await used(n);
      return canvas;
    },
    // The document is released through the loading task.
    destroy: () => task.destroy(),
  };
}
