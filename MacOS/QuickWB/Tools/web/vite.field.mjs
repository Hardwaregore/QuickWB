import { createHash } from 'node:crypto';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { defineConfig } from 'vite';

const here = path.dirname(fileURLToPath(import.meta.url));
const out = path.join(tmpdir(), `quickwb-field-${process.pid}`);

/** One page with the script, the styles and the fonts in it, which can load nothing else. */
const onePage = {
  name: 'one-page',
  closeBundle() {
    const js = readFileSync(path.join(out, 'field.js'), 'utf8').replaceAll('</script', '<\\/script').replaceAll('<!--', '<\\!--');
    const css = readFileSync(path.join(out, 'field.css'), 'utf8').replaceAll('</style', '<\\/style');
    const hash = createHash('sha256').update(js).digest('base64');
    const policy = `default-src 'none'; script-src 'sha256-${hash}'; style-src 'unsafe-inline'; font-src data:; img-src data:`;
    const page = `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${policy}">
<style>${css}</style></head><body><script>${js}</script></body></html>
`;
    writeFileSync(path.resolve(here, '../../QuickWB/Resources/mathfield.html'), page);
    rmSync(out, { recursive: true, force: true });
  },
};

export default defineConfig({
  root: here,
  publicDir: false,
  logLevel: 'warn',
  plugins: [onePage],
  define: { 'process.env.NODE_ENV': '"production"' },
  build: {
    outDir: out,
    emptyOutDir: true,
    target: 'es2022',
    assetsInlineLimit: 1e9,
    cssCodeSplit: false,
    lib: { entry: path.join(here, 'field-entry.ts'), formats: ['iife'], name: 'QuickWBField', fileName: () => 'field.js', cssFileName: 'field' },
  },
});
