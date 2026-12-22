// Shared by the generators: writes a fixture, and makes text measuring deterministic (the same estimate the
// Swift tests install with TextMetrics.setMeasurer(TestSupport.fixedMeasurer)).
import { writeFileSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { setTextMeasurer } from '../../../../src/core/text.ts';

const OUT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../QuickWBTests/Fixtures');
export const fixedMeasurer = (text, family) => text.length * 100 * (family === 'mono' ? 0.6 : 0.55);
setTextMeasurer(fixedMeasurer);

export function writeFixture(name, value) {
  mkdirSync(OUT, { recursive: true });
  const file = path.join(OUT, `${name}.json`);
  writeFileSync(file, JSON.stringify(value));
  console.log(`${name}.json ${(JSON.stringify(value).length / 1024).toFixed(1)} KB`);
}

/** Deterministic pseudo-random numbers in [0, 1) (mulberry32). */
export function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
