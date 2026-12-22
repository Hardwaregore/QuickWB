import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { defineConfig } from 'vite';

const here = path.dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  root: here,
  publicDir: false,
  logLevel: 'warn',
  build: {
    outDir: path.resolve(here, '../../QuickWB/Resources'),
    emptyOutDir: false,
    target: 'es2022',
    lib: { entry: path.join(here, 'math-entry.ts'), formats: ['iife'], name: 'QuickWBMath', fileName: () => 'mathjax-bundle.js' },
  },
});
