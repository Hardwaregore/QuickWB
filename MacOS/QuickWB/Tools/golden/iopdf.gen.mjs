// PDFs of many kinds for PDFStampTests, as the web app gets them: written by pdf-lib with tables and with streams, and by
// hand with what other writers do.
import { PDFDocument, PDFName, PDFString, StandardFonts, degrees, rgb } from 'pdf-lib';
import { deflateSync } from 'node:zlib';
import { writeFixture } from './lib.mjs';

const b64 = (b) => Buffer.from(b).toString('base64');

async function rich(options) {
  const doc = await PDFDocument.create({ updateMetadata: false });
  doc.setTitle('Rich');
  const font = await doc.embedFont(StandardFonts.Helvetica);
  let n = 0;
  for (const [r, crop] of [[0], [90], [180], [270], [0, [20, 30, 200, 150]], [90, [20, 30, 200, 150]], [180, [20, 30, 200, 150]], [270, [20, 30, 200, 150]]]) {
    const p = doc.addPage([300, 200]);
    p.drawRectangle({ x: 30, y: 40, width: 100, height: 60, color: rgb(0.9, 0.8, 0.2) });
    p.drawText(`Page ${++n} text`, { x: 40, y: 100, size: 18, font });
    p.setRotation(degrees(r));
    if (crop) p.setCropBox(...crop);
    p.node.set(PDFName.of('Annots'), doc.context.obj([doc.context.register(doc.context.obj({
      Type: 'Annot', Subtype: 'Link', Rect: [40, 100, 120, 120], Border: [0, 0, 0], A: { Type: 'Action', S: 'URI', URI: PDFString.of(`https://example.com/${n}`) },
    }))]));
  }
  return b64(await doc.save(options));
}

/** Objects in order, with a table. `extra`: after the objects, before the table. */
function write(objects, { header = '%PDF-1.5\n%\u00e2\u00e3\u00cf\u00d3\n', trailer = '', junk = '', eol = '\n', shift = 0, table = true } = {}) {
  let out = header;
  const at = [];
  objects.forEach((body, i) => {
    if (body === null) return;
    at[i + 1] = out.length;
    out += `${i + 1} 0 obj${eol}${body}${eol}endobj${eol}`;
  });
  const start = out.length;
  if (table) {
    out += `xref${eol}0 ${objects.length + 1}${eol}0000000000 65535 f \n`;
    for (let i = 1; i <= objects.length; i++) out += at[i] === undefined ? '0000000000 00001 f \n' : `${String(at[i] + shift).padStart(10, '0')} 00000 n \n`;
  }
  out += `trailer${eol}<< /Size ${objects.length + 1} /Root 1 0 R ${trailer}>>${eol}startxref${eol}${start + shift}${eol}%%EOF${eol}`;
  return Buffer.from(junk + out, 'latin1');
}
const stream = (s, dict = '') => `<< /Length ${s.length} ${dict}>>\nstream\n${s}\nendstream`;
const square = '0.9 0.8 0.2 rg 30 40 100 60 re f';

// Boxes, resources and rotation come from the nodes above the pages; the resources are shared; the page leaves q open, and
// another one closes more than it opened.
const nested = [
  '<< /Type /Catalog /Pages 2 0 R >>',
  '<< /Type /Pages /Kids [3 0 R 7 0 R] /Count 3 /MediaBox [0 0 300 200] /Resources 8 0 R >>',
  '<< /Type /Pages /Parent 2 0 R /Kids [4 0 R 5 0 R] /Count 2 /Rotate 90 >>',
  '<< /Type /Page /Parent 3 0 R /Contents [6 0 R 9 0 R] >>',
  '<< /Type /Page /Parent 3 0 R /Rotate 0 /CropBox [220 180 20 30] /Contents 10 0 R >>',
  stream('q 0.5 0 0 0.5 10 10 cm q '),
  '<< /Type /Page /Parent 2 0 R /Contents 6 0 R >>',
  '<< /ProcSet [/PDF] /ExtGState << /Mine << /CA 0.5 >> >> >>',
  stream(square),
  stream(`q 2 0 0 2 0 0 cm Q Q Q ${square} BT (a \\) string) Tj ET`),
];

/** Pages in an object stream, found through a cross-reference stream with a PNG predictor; the table beside it (hybrid) or not. */
function packed(hybrid) {
  const inner = [[1, '<< /Type /Catalog /Pages 2 0 R >>'], [2, '<< /Type /Pages /Kids [3 0 R] /Count 1 >>'], [3, '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] /Contents 4 0 R >>']];
  const bodies = inner.map(([, b]) => b).join(' ');
  let off = 0;
  const head = inner.map(([n, b]) => { const s = `${n} ${off}`; off += b.length + 1; return s; }).join(' ') + ' ';
  const z = deflateSync(Buffer.from(head + bodies, 'latin1')).toString('latin1');
  let out = '%PDF-1.5\n%\u00e2\u00e3\u00cf\u00d3\n';
  const at4 = out.length;
  out += `4 0 obj\n${stream(square)}\nendobj\n`;
  const at5 = out.length;
  out += `5 0 obj\n<< /Type /ObjStm /N 3 /First ${head.length} /Length ${z.length} /Filter /FlateDecode >>\nstream\r\n${z}\nendstream\nendobj\n`;
  const at6 = out.length;
  const rows = [[0, 0, 255], [2, 5, 0], [2, 5, 1], [2, 5, 2], [1, at4, 0], [1, at5, 0], [1, at6, 0]].map(([k, a, b]) => [k, a >> 8, a & 255, b]);
  // PNG predictors: Up, Sub, Average, Paeth in turn.
  let above = [0, 0, 0, 0];
  const coded = [];
  rows.forEach((row, i) => {
    const f = 1 + (i % 4);
    coded.push(f);
    row.forEach((v, x) => {
      const a = x ? row[x - 1] : 0;
      const b = above[x];
      const c = x ? above[x - 1] : 0;
      const e = a + b - c;
      const paeth = Math.abs(e - a) <= Math.abs(e - b) && Math.abs(e - a) <= Math.abs(e - c) ? a : Math.abs(e - b) <= Math.abs(e - c) ? b : c;
      coded.push((v - [0, a, b, (a + b) >> 1, paeth][f]) & 255);
    });
    above = row;
  });
  const x = deflateSync(Buffer.from(coded)).toString('latin1');
  out += `6 0 obj\n<< /Type /XRef /Size 7 /Root 1 0 R /W [1 2 1] /Length ${x.length} /Filter /FlateDecode /DecodeParms << /Predictor 12 /Columns 4 >> >>\nstream\n${x}\nendstream\nendobj\n`;
  if (!hybrid) return Buffer.from(`${out}startxref\n${at6}\n%%EOF\n`, 'latin1');
  const start = out.length;
  const f = '0000000000 65535 f \n';
  const n = (o) => `${String(o).padStart(10, '0')} 00000 n \n`;
  out += `xref\n0 7\n${f}${f}${f}${f}${n(at4)}${n(at5)}${n(at6)}trailer\n<< /Size 7 /Root 1 0 R /XRefStm ${at6} >>\nstartxref\n${start}\n%%EOF\n`;
  return Buffer.from(out, 'latin1');
}

/** The first page changed by an incremental update. */
function updated() {
  const base = write(nested).toString('latin1');
  const prev = Number(base.match(/startxref\n(\d+)/)[1]);
  const at = base.length;
  const body = '4 0 obj\n<< /Type /Page /Parent 3 0 R /Rotate 180 /Contents 9 0 R >>\nendobj\n';
  return Buffer.from(`${base}${body}xref\n4 1\n${String(at).padStart(10, '0')} 00000 n \ntrailer\n<< /Size 11 /Root 1 0 R /Prev ${prev} >>\nstartxref\n${at + body.length}\n%%EOF\n`, 'latin1');
}

const files = {
  tables: await rich({ useObjectStreams: false }),
  streams: await rich({ useObjectStreams: true }),
  nested: b64(write(nested)),
  crlf: b64(write(nested, { eol: '\r\n' })),
  junk: b64(write(nested, { junk: 'HTTP/1.1 200 OK\r\n\r\n' })),
  wrongtable: b64(write(nested, { shift: 7 })),
  notable: b64(write(nested, { table: false })),
  packed: b64(packed(false)),
  hybrid: b64(packed(true)),
  updated: b64(updated()),
};
// One page under two entries of the tree cannot be drawn on alone.
const twice = [...nested];
twice[1] = twice[1].replace('[3 0 R 7 0 R]', '[3 0 R 7 0 R 7 0 R]').replace('/Count 3', '/Count 4');
files.twice = b64(write(twice));

writeFixture('iopdf', { files });
