// Import this first, then load web app modules with `await import(...)`: lets files in src/ import server/protocol*
// and server/liveops without an extension (the drawing process's own hook only covers src/).
import { register } from 'node:module';

const hook = `
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
export async function resolve(specifier, context, next) {
  if (/^\\.\\.?\\//.test(specifier) && !/\\.(?:[cm]?[jt]s|json)$/.test(specifier) && context.parentURL?.startsWith('file:')) {
    const url = new URL(specifier + '.ts', context.parentURL);
    if (url.pathname.includes('/server/') && existsSync(fileURLToPath(url))) return { url: url.href, shortCircuit: true };
  }
  return next(specifier, context);
}`;
register(`data:text/javascript,${encodeURIComponent(hook)}`);
