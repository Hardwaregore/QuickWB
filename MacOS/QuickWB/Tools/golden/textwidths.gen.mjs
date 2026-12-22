// Widths real browsers measure at 100 px for the web app's three font stacks: what TextMetrics' own measurer
// (CoreText) must agree with. Chromium, and WebKit when Playwright has it.
import { createRequire } from 'node:module';
import { writeFixture } from './lib.mjs';
import { fontCss } from '../../../../src/core/text.ts';

const { chromium, webkit } = createRequire(import.meta.url)('playwright');
const texts = [
  'Hello', 'Hello, world!', 'The quick brown fox jumps over the lazy dog', 'AVAWATAY To Ty Te Wa We P. F,', 'LT LY Yo Vo Av Aw',
  'iiiiiiiiii', 'WWWWWWWWWW', 'MMMM mmmm', '0123456789', '1,234,567.89', '3.14159', '12:34:56', '$5.00 + 10% = ?', 'a', 'A', '.', '-', ' ', 'a b', 'a  b', ' lead and trail ',
  'fi fl ffi ffl office waffle', 'x² + y² = z²', 'α β γ δ π Σ Ω', 'Привет, мир', 'Ελληνικά', 'é è ê ë ñ ü ö å ç', 'e\u0301 n\u0303 u\u0308', 'Übergrößenträger', 'naïve café résumé',
  '你好，世界', '日本語のテキスト', 'カタカナ', '한국어 텍스트', 'Mixed 中文 and English', '😀', '👍🏽 ok', '👨‍👩‍👧‍👦 family', '🇫🇷🇯🇵', '→ ← ↑ ↓ ⇒', '≤ ≥ ≠ ≈ ∞ √ ∫', '“quotes” ‘single’ — dash – …', 'tab\there', 'a\nb', '{[()]} <> /\\ | @ # & *', 'UPPER lower MiXeD', 'שלום עולם', 'مرحبا بالعالم', '✓ ✗ ★ ☆ ■ ●', 'const x = () => { return 42; }',
];
const families = ['sans', 'serif', 'mono'];

async function measure(type) {
  const browser = await type.launch();
  try {
    const page = await browser.newPage();
    await page.setContent('<!doctype html><html lang="en"><body></body></html>');
    return await page.evaluate(([texts, fonts]) => {
      const ctx = document.createElement('canvas').getContext('2d');
      return fonts.map((font) => {
        ctx.font = font;
        return texts.map((t) => ctx.measureText(t).width);
      });
    }, [texts, families.map((f) => fontCss(f, 100))]);
  } finally {
    await browser.close();
  }
}

const out = { texts, families, browsers: {} };
for (const [name, type] of [['chromium', chromium], ['webkit', webkit]]) {
  try {
    out.browsers[name] = await measure(type);
  } catch (err) {
    console.warn(`${name} skipped: ${String(err).split('\n')[0]}`);
  }
}
writeFixture('textwidths', out);
