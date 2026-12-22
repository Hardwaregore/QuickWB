// Import this first, then load web app modules with `await import(...)`: core/remote.ts (and what imports it, such
// as the store) uses constructor parameter properties, which node's plain type stripping refuses.
import { register } from 'node:module';

const hook = `
import { readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { fileURLToPath } from 'node:url';
export async function load(url, context, next) {
  if (!/\\/src\\/.*\\.ts$/.test(url)) return next(url, context);
  return { format: 'module', shortCircuit: true, source: stripTypeScriptTypes(readFileSync(fileURLToPath(url), 'utf8'), { mode: 'transform' }) };
}`;
register(`data:text/javascript,${encodeURIComponent(hook)}`);
