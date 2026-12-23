/**
 * Ad blockers with a "social" list (AdGuard Social, Fanboy's Social) hide
 * elements on every site by the class names and ids share buttons use:
 * .share-list, .share-btn, .share-row, #share-links and a thousand more. In
 * December 2026 that emptied the Share dialog for people who run one. So no
 * class or id of the app may start with `share-`, `sharing-` or `social-`.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const SRC = join(import.meta.dirname, '../src');
const files = readdirSync(SRC, { recursive: true, encoding: 'utf8' }).filter((f) => /\.(ts|css)$/.test(f));
const read = (f: string): string => readFileSync(join(SRC, f), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');

const BLOCKED = /^(?:share|sharing|social)(?:[-_]|$)/i;

/** Class names and ids in a stylesheet's selectors, or in the strings of a script that name classes and ids. */
function names(file: string): string[] {
  const text = read(file);
  if (file.endsWith('.css')) return [...text.matchAll(/[.#]([a-zA-Z_][\w-]*)/g)].map((m) => m[1]!);
  const strings = [
    ...text.matchAll(/\b(?:class|className|id)\s*[:=]\s*(['"`])(.*?)\1/g),
    ...[...text.matchAll(/classList\.\w+\(([^)]*)\)/g)].flatMap((m) => [...m[1]!.matchAll(/(['"`])(.*?)\1/g)]),
  ].map((m) => m[2]!);
  return strings.flatMap((s) => s.split(/[^\w-]+/)).filter(Boolean);
}

describe('class names that ad blockers hide', () => {
  it('finds the names it looks for', () => {
    expect(names('collab/share.css')).toContain('sharedlg-list');
    expect(names('collab/share-links.ts')).toContain('sharedlg-link-row');
    expect(names('ui/menu.ts')).toContain('export-btn');
  });

  it('are not used by the app', () => {
    const found = files.flatMap((f) => names(f).filter((n) => BLOCKED.test(n)).map((n) => `${f}: ${n}`));
    expect(found).toEqual([]);
  });
});
