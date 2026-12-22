// Compares <directory>/web-*.png with <directory>/mac-*.png pixel by pixel and writes diff-*.png (the difference, four
// times as strong; magenta where it is more than antialiasing). From the repo root:
//   node MacOS/QuickWB/Tools/golden/renderdiff.mjs <directory> [views]
// Per picture: the mean difference (0...255), the share of pixels off by more than 32, and the share that is "real": a
// pixel outside the range of the other picture's 3 x 3 neighbourhood by more than 40, so neither antialiasing nor a shift
// of a fraction of a pixel.
import { createCanvas, loadImage } from '@napi-rs/canvas';
import { readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

const dir = process.argv[2] ?? '.';
const only = process.argv[3]?.split(',');
const pixels = async (file) => {
  const img = await loadImage(path.join(dir, file));
  const c = createCanvas(img.width, img.height).getContext('2d');
  c.drawImage(img, 0, 0);
  return { w: img.width, h: img.height, d: c.getImageData(0, 0, img.width, img.height).data };
};
/** How far the pixel at i of `a` is outside the range around it in `b`. */
const outside = (a, b, x, y) => {
  let worst = 0;
  for (let k = 0; k < 3; k++) {
    let lo = 255;
    let hi = 0;
    for (let v = Math.max(0, y - 1); v <= Math.min(b.h - 1, y + 1); v++) {
      for (let u = Math.max(0, x - 1); u <= Math.min(b.w - 1, x + 1); u++) {
        const p = b.d[(v * b.w + u) * 4 + k];
        if (p < lo) lo = p;
        if (p > hi) hi = p;
      }
    }
    const p = a.d[(y * a.w + x) * 4 + k];
    worst = Math.max(worst, lo - p, p - hi);
  }
  return worst;
};
const rows = [];
for (const file of (await readdir(dir)).filter((f) => f.startsWith('web-')).sort()) {
  const name = file.slice(4, -4);
  if (only && !only.some((s) => name.startsWith(s))) continue;
  let mac;
  try {
    mac = await pixels(`mac-${name}.png`);
  } catch {
    console.log(`${name}: no mac picture`);
    continue;
  }
  const web = await pixels(file);
  if (web.w !== mac.w || web.h !== mac.h) {
    console.log(`${name}: ${web.w}x${web.h} against ${mac.w}x${mac.h}`);
    continue;
  }
  const canvas = createCanvas(web.w, web.h);
  const c = canvas.getContext('2d');
  const out = c.createImageData(web.w, web.h);
  let sum = 0;
  let off = 0;
  let real = 0;
  for (let i = 0; i < web.d.length; i += 4) {
    const e = Math.max(Math.abs(web.d[i] - mac.d[i]), Math.abs(web.d[i + 1] - mac.d[i + 1]), Math.abs(web.d[i + 2] - mac.d[i + 2]));
    sum += e;
    out.data[i] = out.data[i + 1] = out.data[i + 2] = Math.min(255, e * 4);
    out.data[i + 3] = 255;
    if (e <= 32) continue;
    off++;
    const x = (i / 4) % web.w;
    const y = Math.floor(i / 4 / web.w);
    if (e > 40 && Math.max(outside(web, mac, x, y), outside(mac, web, x, y)) > 40) {
      real++;
      out.data[i] = 255;
      out.data[i + 1] = 0;
      out.data[i + 2] = 255;
    }
  }
  c.putImageData(out, 0, 0);
  await writeFile(path.join(dir, `diff-${name}.png`), canvas.toBuffer('image/png'));
  const n = web.w * web.h;
  rows.push([name, sum / n, (100 * off) / n, real]);
}
rows.sort((a, b) => b[3] - a[3]);
for (const [name, mean, off, real] of rows) console.log(`${name.padEnd(24)} mean ${mean.toFixed(3)}  >32: ${off.toFixed(3)}%  real: ${real} px`);
