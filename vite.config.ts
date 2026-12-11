import { defineConfig } from 'vitest/config';

// Relative base so the production build works from any path
// (GitHub Pages project sites, file servers, etc.).
export default defineConfig({
  base: './',
  build: {
    target: 'es2022',
    sourcemap: false,
  },
  test: {
    environment: 'node',
    include: ['tests/**/*.test.ts'],
  },
});
