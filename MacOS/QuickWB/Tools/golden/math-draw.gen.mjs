// Fixture of MathDrawTests: formulas drawn by the web app's draw.ts on Skia, as the mean colour of 8 x 8 px cells.
// MATH_PNG=<dir> also writes the pictures there (the Swift test does the same), to look at them side by side.
import { createCanvas, Path2D } from '@napi-rs/canvas';
import { writeFileSync } from 'node:fs';
import { writeFixture } from './lib.mjs';
import { drawGraphic } from '../../../../src/math/draw.ts';
import { loadMath, typeset } from '../../../../src/math/engine.ts';

globalThis.Path2D = Path2D;
await loadMath();
const raw = String.raw;
const SCALE = 0.064;
const CELL = 8;
const PAD = 16;
const cases = [];
[
  raw`x = \frac{-b \pm \sqrt{b^2 - 4ac}}{2a}`,
  raw`\int_0^{\infty} e^{-x^2}\,dx = \frac{\sqrt{\pi}}{2}`,
  raw`\left\{ \begin{matrix} a \\ b \\ c \\ d \end{matrix} \right. \left( \begin{matrix} a \\ b \\ c \\ d \\ e \end{matrix} \right)`,
  raw`\begin{array}{|c:c|} \hline a & b \\ \hdashline c & d \\ \hline \end{array}`,
  raw`\begin{array}{|c|} \hline a \end{array} \begin{array}{:c:} b \\ c \end{array}`,
  raw`\enclose{circle}{x}\enclose{roundedbox}{y}\enclose{updiagonalstrike,downdiagonalstrike}{z}\enclose{longdiv}{12}\cancelto{0}{w}`,
  raw`\color{red}{x}+\color{#00ff00}{y}+\fcolorbox{red}{yellow}{z}+\color{nosuchcolour}{q}`,
  raw`\boxed{\sum_{i=0}^{n} \overbrace{a+b}^{n}} \xrightarrow{abc} \widehat{abc}`,
  raw`\ce{2H2 + O2 ->[\Delta] 2H2O ^}`,
  raw`\text{漢字 é} \mathbf{漢} \text{ on the line } x`,
].forEach((tex, k) => {
  const g = typeset(tex, true).graphic;
  const w = Math.ceil((g.width * SCALE + 2 * PAD) / CELL) * CELL;
  const h = Math.ceil(((g.ascent + g.descent) * SCALE + 2 * PAD) / CELL) * CELL;
  const canvas = createCanvas(w, h);
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, w, h);
  ctx.translate(PAD, PAD + g.ascent * SCALE);
  ctx.scale(SCALE, SCALE);
  drawGraphic(ctx, g, '#1b3b9f');
  if (process.env.MATH_PNG) writeFileSync(`${process.env.MATH_PNG}/web-${k}.png`, canvas.toBuffer('image/png'));
  // The characters MathJax has no outline for depend on the fonts of the machine.
  if (g.ops.some((op) => op.type === 'text')) return void cases.push([tex, w, h, null]);
  const { data } = ctx.getImageData(0, 0, w, h);
  const cells = [];
  for (let y = 0; y < h; y += CELL)
    for (let x = 0; x < w; x += CELL)
      for (let c = 0; c < 3; c++) {
        let sum = 0;
        for (let i = 0; i < CELL; i++) for (let j = 0; j < CELL; j++) sum += data[((y + i) * w + x + j) * 4 + c];
        cells.push(Math.round(sum / (CELL * CELL)));
      }
  cases.push([tex, w, h, cells]);
});
writeFixture('math-draw', { scale: SCALE, cell: CELL, pad: PAD, color: '#1b3b9f', cases });
