// Reads what the Mac app's IO tests wrote (IO_OUT=<folder>) with the web app's code, pdf.js and pdf-lib:
//   node --experimental-strip-types --import ./server/render/register.mjs MacOS/QuickWB/Tools/golden/iocheck.mjs <folder>
// from the repo root.
import './transformimports.mjs';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { PDFDocument } from 'pdf-lib';

const { deserializeBoard } = await import('../../../../src/core/serialize.ts');
const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
const dir = process.argv[2];
const read = (name) => readFileSync(path.join(dir, name));
const PART = [0.1, 0.2, 0.4, 0.7];
const mul = (m, n) => [m[0] * n[0] + m[2] * n[1], m[1] * n[0] + m[3] * n[1], m[0] * n[2] + m[2] * n[3], m[1] * n[2] + m[3] * n[3], m[0] * n[4] + m[2] * n[5] + m[4], m[1] * n[4] + m[3] * n[5] + m[5]];
const apply = (m, x, y) => [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];

/** What pdf.js finds on each page: text, links, size, and where images are as fractions [left, top, right, bottom]. */
async function look(bytes) {
  const task = pdfjs.getDocument({ data: new Uint8Array(bytes), disableFontFace: true, verbosity: 0 });
  const doc = await task.promise;
  const pages = [];
  for (let n = 1; n <= doc.numPages; n++) {
    const p = await doc.getPage(n);
    const viewport = p.getViewport({ scale: 1 });
    const ops = await p.getOperatorList();
    let ctm = [1, 0, 0, 1, 0, 0];
    let gs = null;
    const stack = [];
    const images = [];
    ops.fnArray.forEach((fn, i) => {
      if (fn === pdfjs.OPS.save) stack.push([ctm, gs]);
      else if (fn === pdfjs.OPS.restore) [ctm, gs] = stack.pop() ?? [ctm, gs];
      else if (fn === pdfjs.OPS.transform) ctm = mul(ctm, ops.argsArray[i]);
      else if (fn === pdfjs.OPS.setGState) for (const [k, v] of ops.argsArray[i][0]) if (k === 'BM') gs = v;
      if (fn === pdfjs.OPS.paintImageXObject) {
        const m = mul(viewport.transform, ctm);
        const [a, b] = [apply(m, 0, 1), apply(m, 1, 0)];
        images.push({ at: [a[0] / viewport.width, a[1] / viewport.height, b[0] / viewport.width, b[1] / viewport.height], blend: gs });
      }
    });
    pages.push({
      text: (await p.getTextContent()).items.map((t) => t.str).join('|'), links: (await p.getAnnotations()).map((a) => a.url), view: p.view, rotate: p.rotate, images,
    });
  }
  const outline = (await doc.getMetadata()).info.Title;
  await task.destroy();
  return { pages, title: outline };
}

let checked = 0;
for (const name of readdirSync(dir)) {
  if (name.endsWith('.after.pdf')) {
    const info = JSON.parse(read(`${name}.json`));
    // pdf.js does not take objects that only the stream beside a table has (hybrid); pdf-lib does.
    const original = read(name.replace('.after.', '.before.'));
    const before = await look(original).catch(async () => look(await (await PDFDocument.load(original, { updateMetadata: false })).save()));
    const after = await look(read(name));
    assert.equal(after.pages.length, info.pages.length, name);
    assert.equal(after.title, before.title, name);
    info.pages.forEach((source, i) => {
      const [a, b] = [after.pages[i], before.pages[source - 1]];
      for (const key of ['text', 'links', 'view', 'rotate']) assert.deepEqual(a[key], b[key], `${name} page ${i + 1} ${key}`);
      const drawn = info.at ? info.at.includes(i + 1) : info.stamped.includes(i + 1);
      assert.equal(a.images.length, drawn ? 1 : 0, `${name} page ${i + 1}`);
      if (drawn) a.images[0].at.forEach((v, k) => assert.ok(Math.abs(v - PART[k]) < 1e-5, `${name} page ${i + 1}: ${a.images[0].at}`));
      if (info.multiply && i === 0) assert.equal(a.images[0].blend, 'multiply', name);
    });
    // pdf-lib, which parses every object, takes it too and can write it again.
    const doc = await PDFDocument.load(read(name), { updateMetadata: false, throwOnInvalidObject: true });
    assert.equal(doc.getPageCount(), info.pages.length, name);
    assert.equal((await look(await doc.save())).pages.length, info.pages.length, name);
    checked++;
  } else if (name.endsWith('.raster.pdf')) {
    const { pages } = await look(read(name));
    assert.equal(pages.length, JSON.parse(read(`${name}.json`)).pages);
    for (const p of pages) assert.ok(p.images.length >= 1 && p.images[0].at.every((v, k) => Math.abs(v - [0, 0, 1, 1][k]) < 1e-5), name);
    checked++;
  } else if (/^export-\d\.pdf$/.test(name)) {
    const { pages, title } = await look(read(name));
    assert.deepEqual([pages.length, pages[0].view, title], [1, [0, 0, 660, 180], 'QuickWB board'], name);
    assert.ok(pages[0].images[0].at.every((v, k) => Math.abs(v - [0, 0, 1, 1][k]) < 1e-5));
    checked++;
  } else if (/^board-\d+\.pdf$/.test(name)) {
    const { pages } = await look(read(name));
    assert.deepEqual(pages.map((p) => p.images.length), [1, 0, 0, 0, 0, 1, 0, 0], name);
    checked++;
  } else if (name === 'mac.qwb') {
    const [mac, web] = await Promise.all(['mac.qwb', 'web.qwb'].map((n) => deserializeBoard(new Blob([read(n)]))));
    assert.deepEqual(mac.doc, web.doc);
    assert.deepEqual(mac.assets.map((a) => [a.id, a.name, a.mime]), web.assets.map((a) => [a.id, a.name, a.mime]));
    for (const [i, a] of mac.assets.entries()) assert.deepEqual(await a.blob.arrayBuffer(), await web.assets[i].blob.arrayBuffer());
    checked++;
  }
}
assert.ok(checked > 0, 'nothing to check');
console.log(`${checked} files are what they should be`);
