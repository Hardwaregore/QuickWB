// Files brought onto a board by the web app itself (src/io/files.ts in Chromium), for IOImportTests: the files, what they
// became, where the camera went and what the toast said.
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PDFDocument, degrees } from 'pdf-lib';
import { chromium } from 'playwright';
import { writeFixture } from './lib.mjs';

process.env.E2E_SERVER = 'dev';
const H = await import('../../../../e2e/harness.mjs');
const dir = await mkdtemp(path.join(tmpdir(), 'qwb-import-'));
const server = await H.testServer(dir);
const browser = await chromium.launch();
const b64 = (bytes) => Buffer.from(bytes).toString('base64');
try {
  const page = await browser.newPage({ viewport: { width: 1200, height: 800 } });
  await page.addInitScript(() => localStorage.setItem('quickwb.signin-prompted', '1'));
  await page.goto(server.url + '#board');
  await H.appReady(page);

  const picture = (w, h, type = 'image/png') => page.evaluate(async ([w, h, type]) => {
    const c = new OffscreenCanvas(w, h);
    const g = c.getContext('2d');
    g.fillStyle = '#ff0000';
    g.fillRect(0, 0, w, h);
    g.fillStyle = '#0000ff';
    g.fillRect(0, h / 2, w, 4);
    const bytes = new Uint8Array(await (await c.convertToBlob({ type })).arrayBuffer());
    let s = '';
    for (const b of bytes) s += String.fromCharCode(b);
    return btoa(s);
  }, [w, h, type]);
  /** EXIF orientation 6 (turn right) after the JPEG's start marker. */
  const turned = (jpeg) => {
    const exif = Buffer.from('ffe1002245786966000049492a00080000000100120103000100000006000000000000000000', 'hex');
    exif.writeUInt16BE(exif.length - 2, 2);
    const b = Buffer.from(jpeg, 'base64');
    return b64(Buffer.concat([b.subarray(0, 2), exif, b.subarray(2)]));
  };
  const pdf = async (pages) => {
    const doc = await PDFDocument.create({ updateMetadata: false });
    for (const [w, h, turn = 0, crop] of pages) {
      const p = doc.addPage([w, h]);
      p.drawText('x', { x: 20, y: 20 });
      if (turn) p.setRotation(degrees(turn));
      if (crop) p.setCropBox(...crop);
    }
    return b64(await doc.save());
  };
  const text = (s) => b64(Buffer.from(s, 'utf8'));
  const files = {
    small: { name: 'red.png', type: 'image/png', data: await picture(64, 48) },
    large: { name: 'large.png', type: 'image/png', data: await picture(1500, 900) },
    tall: { name: 'tall.JPG', type: 'image/jpeg', data: await picture(200, 2400, 'image/jpeg') },
    turned: { name: 'turned.jpeg', type: 'image/jpeg', data: turned(await picture(300, 100, 'image/jpeg')) },
    webp: { name: 'p.webp', type: 'image/webp', data: await picture(70, 90, 'image/webp') },
    svg: { name: 'blue.svg', type: 'image/svg+xml', data: text('<svg xmlns="http://www.w3.org/2000/svg" width="80" height="40"><rect width="80" height="40" fill="#1971c2"/></svg>') },
    svgbox: { name: 'box.svg', type: 'image/svg+xml', data: text('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 30 60"><circle r="9"/></svg>') },
    badpng: { name: 'bad.png', type: 'image/png', data: text('not a picture') },
    pdf: { name: 'doc.pdf', type: 'application/pdf', data: await pdf([[612, 792], [300, 200], [612, 792, 90], [612, 792, 0, [20, 30, 200, 150]]]) },
    wide: { name: 'slides.pdf', type: 'application/pdf', data: await pdf([[960, 540], [960, 540]]) },
    badpdf: { name: 'bad.pdf', type: 'application/pdf', data: text('%PDF-1.4 nothing') },
    note: { name: 'notes.txt', type: 'text/plain', data: text('Hello from a file\r\nline two  \n\n') },
    latin: { name: 'latin.txt', type: 'text/plain', data: b64(Buffer.from('na\u00efve caf\u00e9', 'latin1')) },
    sjis: { name: 'sjis.txt', type: 'text/plain', data: b64(Buffer.from([0x93, 0xfa, 0x96, 0x7b, 0x8c, 0xea])) },
    json: { name: 'a.json', type: 'application/json', data: text('{"a": 1}') },
    md: { name: 'read.md', type: 'text/markdown', data: text('# Title\ntext') },
    code: { name: 'main.py', type: 'text/x-python-script', data: text('print(1)\n') },
    empty: { name: 'empty.txt', type: 'text/plain', data: '' },
    long: { name: 'long.txt', type: 'text/plain', data: text('word '.repeat(801)) },
    just: { name: 'just.txt', type: 'text/plain', data: text('x'.repeat(4000)) },
    bin: { name: 'data.bin', type: 'application/octet-stream', data: b64([0, 1, 2, 3, 255, 0, 7]) },
    zip: { name: 'things.zip', type: 'application/zip', data: b64([0x50, 0x4b, 3, 4]) },
  };
  const scenarios = [
    ...Object.keys(files).map((k) => ({ files: [k], camera: { x: -40, y: 25, z: 1 } })),
    { files: ['small', 'svg', 'note', 'bin'], camera: { x: 0, y: 0, z: 1 } },
    { files: ['small', 'svg', 'note', 'bin'], camera: { x: 100, y: 50, z: 2.5 }, at: { x: 300, y: 120 } },
    { files: ['large', 'large', 'large', 'tall', 'large', 'large', 'small', 'large'], camera: { x: 0, y: 0, z: 1 } },
    { files: ['pdf', 'small', 'badpng', 'badpdf'], camera: { x: 0, y: 0, z: 0.4 } },
    { files: ['pdf', 'wide'], camera: { x: 0, y: 0, z: 1 } },
    { files: ['wide'], camera: { x: 9, y: 9, z: 1 }, at: { x: -500, y: 700 } },
    { files: ['pdf'], camera: { x: 1e-6, y: 2e-6, z: 1e6 } },
    { files: ['bin', 'zip', 'badpng'], camera: { x: 1e6, y: 1e6, z: 1e-4 } },
    { files: ['small'], camera: { x: 0, y: 0, z: 1 }, at: { x: 5, y: 5 } },
    { files: ['small'], camera: { x: 0, y: 0, z: 1 }, at: { x: 5000, y: 5 }, prefs: { opacity: 0.4, strokeWidth: 8, fontFamily: 'serif', textAlign: 'center' } },
    { files: ['note', 'pdf', 'bin'], camera: { x: 0, y: 0, z: 1 }, prefs: { opacity: 0.4, fontSize: 36, fontFamily: 'serif', textAlign: 'center', stroke: '#e03131', fill: '#ffec99' } },
  ];
  const results = await page.evaluate(async ([files, scenarios]) => {
    const { importFiles } = await import('/src/io/files.ts');
    const { setTextMeasurer } = await import('/src/core/text.ts');
    const { defaultPrefs } = await import('/src/core/elements.ts');
    setTextMeasurer((text, family) => text.length * 100 * (family === 'mono' ? 0.6 : 0.55));
    const app = window.__quickwb;
    const { store } = app;
    const toasts = [];
    app.toast = (message, kind = 'info') => toasts.push([message, kind]);
    const out = [];
    for (const s of scenarios) {
      store.assets.clear();
      store.loadDocument({ elements: [] });
      store.setPrefs({ ...defaultPrefs(), ...s.prefs });
      store.setCamera(s.camera);
      await new Promise((r) => setTimeout(r, 30));
      toasts.length = 0;
      const given = s.files.map((k) => new File([Uint8Array.from(atob(files[k].data), (c) => c.charCodeAt(0))], files[k].name, { type: files[k].type }));
      await importFiles(app, given, s.at);
      // What the frame was fitted into: the bars and the style panel that the selection opened.
      const chrome = [...document.querySelectorAll('.chrome')].filter((el) => !el.hidden && !el.classList.contains('export-bar')).map((el) => {
        const r = el.getBoundingClientRect();
        return el.classList.contains('style-panel')
          ? { kind: 'panel', x: el.offsetLeft, y: el.offsetTop, w: el.offsetWidth, h: r.height }
          : { kind: 'bar', x: r.left, y: r.top, w: r.width, h: r.height };
      });
      out.push({
        ...s, elements: store.elements, selected: store.selection.size, camera: s.camera, after: store.camera, viewport: store.viewport, toasts: [...toasts], chrome,
        assets: store.assets.all().map((a) => ({ id: a.id, name: a.name, mime: a.mime, size: a.blob.size, type: a.blob.type })),
      });
    }
    return out;
  }, [files, scenarios]);
  writeFixture('ioimport', { files, scenarios: results });
} finally {
  await browser.close();
  await server.stop();
  await rm(dir, { recursive: true, force: true });
}
