// render-board.json: one board with every element type and style, its assets, and the views it is compared in.
// rendershots.mjs draws it with the web app, RenderBoardTests with the Mac app, renderdiff.mjs compares the two.
import { createCanvas } from '@napi-rs/canvas';
import { PDFDocument, StandardFonts, degrees, rgb } from 'pdf-lib';
import { rng, writeFixture } from './lib.mjs';

const rand = rng(77);
const els = [];
const base = {
  stroke: 'ink', fill: 'transparent', strokeWidth: 3, dash: 'solid', opacity: 1, fontSize: 20, fontFamily: 'sans', textAlign: 'left', arrowStart: 'none', arrowEnd: 'none',
};
const add = (type, x, y, w, h, style = {}, more = {}) => {
  els.push({ id: `${type}${els.length}`, type, x, y, w, h, rotation: 0, style: { ...base, ...style }, ...more });
};
const DASH = ['solid', 'dashed', 'dotted'];
const FILLS = ['transparent', '#ffc9c9', '#a5d8ff', '#b2f2bb', '#ffec99'];
const STROKES = ['ink', '#e03131', '#1971c2', '#2f9e44', '#9c36b5'];

// Shapes: kind x dash x radius, the fill going round.
let n = 0;
[['rect', [undefined, 0, 0.3]], ['diamond', [undefined, 0.25, 0.5]], ['ellipse', [undefined]]].forEach(([kind, radii], row) => {
  DASH.forEach((dash, d) => radii.forEach((cornerRadius, r) => {
    n++;
    add(kind, 40 + (d * 3 + r) * 125, 40 + row * 95, 100, 70, { dash, stroke: STROKES[n % 5], fill: FILLS[n % 5], strokeWidth: [3, 6, 1.5][r], ...(cornerRadius === undefined ? {} : { cornerRadius }) }, { text: '' });
  }));
});
// Translucent, with alpha in the colour, turned, pill, hairline, thick.
add('rect', 170, 230, 100, 70, { opacity: 0.5, fill: '#ffc9c9', strokeWidth: 12 }, { text: '' });
add('ellipse', 295, 230, 80, 70, { fill: '#1971c266', stroke: '#e0313188', strokeWidth: 9 }, { text: '' });
add('rect', 545, 230, 100, 60, { cornerRadius: 0.5, fill: '#d0bfff' }, { text: '', rotation: 0.35 });
add('diamond', 670, 230, 100, 70, { strokeWidth: 8, dash: 'dashed' }, { text: '', rotation: -0.5 });
add('ellipse', 920, 230, 100, 60, { strokeWidth: 0.4, dash: 'dashed' }, { text: '', rotation: 0.6 });
add('rect', 1040, 230, 100, 60, { strokeWidth: 1, stroke: 'transparent', fill: '#e9ecef' }, { text: '', locked: true });

// Lines: head x dash, straight and bent.
['none', 'arrow', 'triangle', 'dot'].forEach((head, i) => DASH.forEach((dash, d) => {
  const style = { arrowStart: head, arrowEnd: ['arrow', 'triangle', 'dot', 'none'][(i + d) % 4], dash, stroke: STROKES[(i + d) % 5], strokeWidth: [2, 4, 7][d] };
  add('line', 1200 + d * 190, 50 + i * 70, 150, 30, style, { points: [0, 30, 150, 0] });
  add('line', 1780 + d * 190, 50 + i * 70, 150, 50, { ...style, opacity: d === 1 ? 0.6 : 1 }, { points: [0, 20, 70, 50, 150, 0] });
}));

// Text: family x alignment.
const words = 'Quick brown fox\njumps over: 0123 (AVATAR) fi\n\u00c4\u00f6\u00fc \u00e9\u00e8 \u20ac \u2192 \u4e2d\u6587 \u{1F600}';
['sans', 'serif', 'mono'].forEach((fontFamily, i) => ['left', 'center', 'right'].forEach((textAlign, j) => {
  add('text', 40 + j * 390, 350 + i * 100, 330, 78, { fontFamily, textAlign, stroke: STROKES[(i + j) % 5], fontSize: 20 }, { text: words });
}));
add('text', 1200, 350, 400, 62, { fontSize: 48 }, { text: 'Large title' });
add('text', 1200, 430, 300, 10, { fontSize: 7 }, { text: 'Tiny print is still readable when you come closer.\nSecond line.' });
add('text', 1200, 470, 220, 26, { fontSize: 20 }, { text: 'Turned text', rotation: 0.4 });
add('text', 1400, 470, 220, 26, { fontSize: 20, opacity: 0.5 }, { text: 'Upside down', rotation: Math.PI });
add('text', 1200, 540, 220, 26, { fontSize: 20 }, { text: 'Quarter turn', rotation: Math.PI / 2 });

// Labels and notes.
const label = 'A label that wraps inside its shape';
add('rect', 1680, 350, 170, 90, { fill: '#a5d8ff', textAlign: 'left' }, { text: label });
add('ellipse', 1870, 350, 190, 110, { fill: '#ffec99', fontFamily: 'serif' }, { text: 'Oval label' });
add('diamond', 2080, 350, 220, 140, { cornerRadius: 0.3 }, { text: 'Diamond' });
add('rect', 1680, 460, 170, 90, { cornerRadius: 0.5, dash: 'dotted', stroke: '#e03131' }, { text: 'Pill label with text', rotation: 0.2 });
add('note', 1680, 580, 160, 160, { fill: '#ffec99' }, { text: 'Note\nwith two lines and wrapping words' });
add('note', 1880, 580, 160, 160, { fill: '#b2f2bb', textAlign: 'center', cornerRadius: 0.2 }, { text: 'Centred note' });
add('note', 2090, 580, 150, 150, { fill: '#ffc9c9', textAlign: 'right', cornerRadius: 0 }, { text: 'Turned right', rotation: -0.25 });
add('note', 2270, 580, 40, 40, { fill: '#d0bfff', fontSize: 8 }, { text: 'Small' });

// Math.
add('text', 1200, 680, 420, 26, { fontSize: 20 }, { text: 'Euler: $e^{i\\pi} + 1 = 0$ inline and $\\frac{a}{b}$ too' });
add('text', 1200, 740, 320, 80, { fontSize: 20, stroke: '#1971c2' }, { text: '$$\\int_0^\\infty e^{-x^2}\\,dx = \\frac{\\sqrt{\\pi}}{2}$$' });
add('rect', 1200, 850, 200, 80, { fill: '#b2f2bb' }, { text: 'Area $\\pi r^2$' });
add('text', 1430, 860, 200, 26, { fontSize: 20 }, { text: 'Broken: $\\frac{a$ here' });

// Pen strokes.
const wave = (count, w, h, turns) => {
  const pts = [];
  for (let i = 0; i < count; i++) pts.push((w * i) / (count - 1), h / 2 - (h / 2) * Math.sin((turns * 2 * Math.PI * i) / (count - 1)));
  return pts;
};
DASH.forEach((dash, i) => add('path', 40 + i * 250, 680, 220, 60, { dash, stroke: STROKES[i], strokeWidth: 4 + i * 2 }, { points: wave(30, 220, 60, 2), highlighter: false }));
const press = (count) => Array.from({ length: count }, (_, i) => Math.round((0.15 + 1.6 * Math.sin((Math.PI * i) / (count - 1)) ** 2 + 0.2 * rand()) * 1000) / 1000);
add('path', 40, 780, 260, 70, { strokeWidth: 8 }, { points: wave(36, 260, 70, 2), highlighter: false, widths: press(36) });
add('path', 330, 780, 260, 70, { strokeWidth: 14, stroke: '#1971c2', opacity: 0.5 }, { points: wave(20, 260, 70, 1.5), highlighter: false, widths: press(20), rotation: 0.3 });
add('path', 640, 780, 100, 60, { strokeWidth: 3, stroke: '#e03131' }, { points: [0, 0, 100, 0, 0, 5, 100, 60, 50, 60], highlighter: false });
add('path', 780, 700, 0.01, 0.01, { strokeWidth: 18 }, { points: [0, 0], highlighter: false });
add('path', 820, 700, 0.01, 0.01, { strokeWidth: 10, stroke: '#e03131' }, { points: [0, 0], highlighter: false, widths: [2.2] });
// A long scribble with close points.
{
  const pts = [];
  for (let i = 0; i < 400; i++) pts.push(120 + (110 - i * 0.2) * Math.cos(i * 0.13), 45 + 42 * Math.sin(i * 0.17));
  add('path', 860, 670, 240, 90, { strokeWidth: 1.6 }, { points: pts, highlighter: false });
}

// Highlighter over text and pictures.
add('text', 800, 800, 330, 26, { fontSize: 24 }, { text: 'Highlighted words here' });
add('path', 800, 816, 240, 4, { strokeWidth: 26, stroke: '#ffd43b' }, { points: [0, 0, 120, 4, 240, 0], highlighter: true });
add('path', 860, 822, 60, 30, { strokeWidth: 20, stroke: '#2f9e44', opacity: 0.6 }, { points: [0, 0, 60, 30], highlighter: true });

// Pictures.
add('image', 40, 900, 240, 180, {}, { assetId: 'photo' });
add('image', 310, 900, 120, 90, { opacity: 0.6 }, { assetId: 'photo', rotation: 0.3 });
add('image', 460, 900, 96, 96, {}, { assetId: 'pixels' });
add('image', 590, 900, 96, 96, {}, { assetId: 'pixels', rotation: 0.4 });
add('image', 720, 900, 200, 150, {}, { assetId: 'svg' });
add('image', 940, 900, 100, 75, { opacity: 0.5 }, { assetId: 'svg', rotation: -0.3 });
add('image', 310, 1020, 90, 120, {}, { assetId: 'sideways' });
add('image', 430, 1030, 60, 60, {}, { assetId: 'gif' });
add('image', 520, 1030, 150, 90, {}, { assetId: 'gone' });
add('image', 700, 1070, 90, 90, {}, { assetId: 'broken', rotation: 0.2 });
add('path', 60, 960, 200, 20, { strokeWidth: 30, stroke: '#ffd43b' }, { points: [0, 0, 200, 20], highlighter: true });

// Files.
add('file', 820, 1080, 240, 64, {}, { assetId: 'photo', name: 'report.pdf', mime: 'application/pdf', size: 123456 });
add('file', 1080, 1080, 240, 64, {}, { assetId: 'photo', name: 'A very long file name that has to be cut.jpeg', mime: 'image/jpeg', size: 5.2e6 });
add('file', 1340, 1080, 240, 64, { opacity: 0.7 }, { assetId: 'photo', name: 'README', mime: '', size: 12, rotation: 0.1 });

// PDF pages with things on, across and beside them.
add('image', 1680, 800, 300, 400, {}, { assetId: 'pdf', page: 1 });
add('image', 2030, 800, 400, 300, {}, { assetId: 'pdf', page: 2 });
add('text', 1710, 1000, 200, 26, { fontSize: 20 }, { text: 'Ink on paper' });
add('rect', 1920, 960, 160, 80, { strokeWidth: 4 }, { text: 'Across' });
add('path', 1640, 1100, 460, 60, { strokeWidth: 5 }, { points: wave(40, 460, 60, 3), highlighter: false, widths: press(40) });
add('path', 1700, 880, 200, 4, { strokeWidth: 24, stroke: '#ffd43b' }, { points: [0, 0, 200, 4], highlighter: true });
add('image', 2130, 1130, 150, 200, { opacity: 0.8 }, { assetId: 'pdf', page: 1, rotation: 0.2 });

// Graph.
add('graph', 40, 1180, 420, 300, {}, {
  title: 'A sine', xLabel: 'x', yLabel: 'y',
  curves: [{ kind: 'function', expr: 'a sin(x)', expr2: '', tMin: 0, tMax: 0, color: '#1c7ed6', dashed: false, label: '' }],
  points: [{ x: 2, y: 3, label: 'P', color: '#e03131' }], params: [{ name: 'a', value: 2, min: 0, max: 5, step: 0.5 }],
  window: { xMin: -8, xMax: 8, yMin: -5, yMax: 5, zMin: 0, zMax: 0 }, yaw: 0, pitch: 0,
});
add('graph', 500, 1200, 300, 220, { opacity: 0.7 }, {
  title: '', xLabel: 'x', yLabel: 'y', curves: [{ kind: 'function', expr: 'x^2', expr2: '', tMin: 0, tMax: 0, color: 'ink', dashed: true, label: 'square' }],
  points: [], params: [], window: { xMin: -3, xMax: 3, yMin: 0, yMax: 0, zMin: 0, zMax: 0 }, yaw: 0, pitch: 0, rotation: 0.12,
});

// ------------------------------------------------------------------ assets
const b64 = (b) => Buffer.from(b).toString('base64');
const photo = createCanvas(640, 480);
{
  const c = photo.getContext('2d');
  const sky = c.createLinearGradient(0, 0, 0, 480);
  sky.addColorStop(0, '#274690');
  sky.addColorStop(0.6, '#f0a868');
  sky.addColorStop(1, '#201a30');
  c.fillStyle = sky;
  c.fillRect(0, 0, 640, 480);
  c.fillStyle = '#fff2c0';
  c.beginPath();
  c.arc(460, 200, 50, 0, 7);
  c.fill();
  c.fillStyle = '#000';
  c.fillRect(60, 300, 200, 120);
  c.strokeStyle = '#ffffff';
  for (let i = 0; i < 16; i++) {
    c.beginPath();
    c.moveTo(300 + i * 20, 320);
    c.lineTo(280 + i * 24, 470);
    c.lineWidth = 1 + i / 4;
    c.stroke();
  }
}
const pixels = createCanvas(12, 12);
{
  const c = pixels.getContext('2d');
  for (let y = 0; y < 12; y++) {
    for (let x = 0; x < 12; x++) {
      if ((x - 6) ** 2 + (y - 6) ** 2 > 40) continue;
      c.fillStyle = `rgba(${x * 20},${y * 20},${(x * y) % 255},${x + y < 6 ? 0.5 : 1})`;
      c.fillRect(x, y, 1, 1);
    }
  }
}
/** A JPEG whose EXIF says "turn a quarter". */
const jpeg = () => {
  const c = createCanvas(120, 90);
  const g = c.getContext('2d');
  g.fillStyle = '#3a7d44';
  g.fillRect(0, 0, 120, 90);
  g.fillStyle = '#ffffff';
  g.fillRect(10, 10, 40, 20);
  g.fillStyle = '#e03131';
  g.fillRect(80, 60, 30, 20);
  const body = c.toBuffer('image/jpeg', 92);
  const exif = Buffer.from([0xff, 0xe1, 0, 34, 0x45, 0x78, 0x69, 0x66, 0, 0, 0x4d, 0x4d, 0, 42, 0, 0, 0, 8, 0, 1, 1, 0x12, 0, 3, 0, 0, 0, 1, 0, 6, 0, 0, 0, 0, 0, 0]);
  return Buffer.concat([body.subarray(0, 2), exif, body.subarray(2)]);
};
/** Two frames of 2 x 2 pixels: red / blue checks, then all green. */
const gif = Buffer.from([
  0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 2, 0, 2, 0, 0x91, 0, 0, 0xe0, 0x31, 0x31, 0x19, 0x71, 0xc2, 0x2f, 0x9e, 0x44, 0xff, 0xff, 0xff,
  0x21, 0xf9, 4, 0, 10, 0, 0, 0, 0x2c, 0, 0, 0, 0, 2, 0, 2, 0, 0, 2, 3, 0x44, 0x02, 0x05, 0,
  0x21, 0xf9, 4, 0, 10, 0, 0, 0, 0x2c, 0, 0, 0, 0, 2, 0, 2, 0, 0, 2, 2, 0x94, 0x55, 0, 0x3b,
]);
const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 150"><defs><linearGradient id="g" x2="1"><stop offset="0" stop-color="hsl(210,80%,60%)"/><stop offset="1" stop-color="#9c36b5"/></linearGradient>
<marker id="m" orient="auto" markerWidth="4" markerHeight="4" refX="2" refY="2"><path d="M0 0L4 2L0 4z"/></marker></defs>
<rect x="5" y="5" width="190" height="140" rx="16" fill="url(#g)"/><circle cx="60" cy="70" r="34" fill="#ffec99" stroke="#1b1b1f" stroke-width="3"/>
<path d="M110 110L170 40" stroke="#1b1b1f" stroke-width="4" marker-end="url(#m)"/><text x="100" y="132" font-family="Georgia" font-size="16" text-anchor="middle" fill="#fff">Vector <tspan font-weight="bold">text</tspan></text>
<foreignObject width="50" height="50"><body xmlns="http://www.w3.org/1999/xhtml">no</body></foreignObject><script>alert(1)</script></svg>`;
const pdf = async () => {
  const doc = await PDFDocument.create();
  doc.setCreationDate(new Date(0));
  doc.setModificationDate(new Date(0));
  const font = await doc.embedFont(StandardFonts.TimesRoman);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  const a = doc.addPage([300, 400]);
  a.drawText('Page one', { x: 24, y: 350, size: 28, font: bold });
  for (let i = 0; i < 12; i++) a.drawText('The quick brown fox jumps over the lazy dog again.', { x: 24, y: 310 - i * 20, size: 11, font });
  a.drawRectangle({ x: 24, y: 20, width: 120, height: 40, color: rgb(0.2, 0.5, 0.8), borderColor: rgb(0, 0, 0), borderWidth: 1 });
  const b = doc.addPage([300, 400]);
  b.setRotation(degrees(90));
  b.setCropBox(0, 0, 300, 400);
  b.drawText('Sideways page', { x: 200, y: 40, size: 24, font: bold, rotate: degrees(90) });
  b.drawCircle({ x: 90, y: 200, size: 50, borderColor: rgb(0.8, 0.1, 0.1), borderWidth: 4 });
  return doc.save({ useObjectStreams: false });
};
const assets = [
  { id: 'photo', mime: 'image/png', name: 'photo.png', data: b64(photo.toBuffer('image/png')) },
  { id: 'pixels', mime: 'image/png', name: 'pixels.png', data: b64(pixels.toBuffer('image/png')) },
  { id: 'sideways', mime: 'image/jpeg', name: 'sideways.jpg', data: b64(jpeg()) },
  { id: 'gif', mime: 'image/gif', name: 'two.gif', data: b64(gif) },
  { id: 'svg', mime: 'image/svg+xml', name: 'drawing.svg', data: b64(Buffer.from(svg)) },
  { id: 'broken', mime: 'image/png', name: 'broken.png', data: b64(Buffer.from('not a picture')) },
  { id: 'pdf', mime: 'application/pdf', name: 'two.pdf', data: b64(await pdf()) },
];

// ------------------------------------------------------------------- views
const viewport = { w: 1200, h: 800 };
const views = [['all', -10, -20, 0.47], ['far', -400, -300, 0.3], ['tiny', -2000, -1500, 0.05]];
for (const [i, y] of [0, 640].entries()) for (const [j, x] of [0, 1190].entries()) views.push([`one-${i}${j}`, x + 0.25, y, 1]);
views.push(['one-low', 0, 1000, 1]);
const spots = { shapes: [40, 30], diamonds: [160, 130], ovals: [560, 215], heads: [1330, 110], bends: [1900, 180], serif: [40, 440], mono: [430, 540], labels: [1690, 340], notes: [1670, 570], math: [1190, 670], formula: [1190, 830], pens: [40, 760], marks: [790, 700], photo: [40, 890], pixels: [450, 880], vector: [740, 890], cards: [1060, 1010], paper: [1690, 960], graph: [40, 1180] };
for (const [name, [x, y]] of Object.entries(spots)) views.push([`four-${name}`, x, y, 4]);
views.push(['deep-pixels', 480, 930, 60], ['deep-turned', 632, 940, 60], ['deep-edge', 139.99, 60, 9e4], ['deep-ink', 170, 790, 45]);
writeFixture('render-board', { viewport, elements: els, assets, views: views.map(([name, x, y, z]) => ({ name, camera: { x, y, z } })) });
