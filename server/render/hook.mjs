/**
 * Module resolution for the drawing process (worker.ts): the client's code
 * under src/ imports its own files without an extension ("./text"), which a
 * bundler resolves and Node does not. Inside src/ such an import resolves to
 * "<path>.ts" or "<path>/index.ts"; everything else is left to Node.
 */
import { statSync } from 'node:fs';
import { dirname, resolve as resolvePath, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SRC = resolvePath(dirname(fileURLToPath(import.meta.url)), '..', '..', 'src') + sep;

const isFile = (path) => {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
};

export async function resolve(specifier, context, next) {
  const parent = context.parentURL;
  if ((specifier.startsWith('./') || specifier.startsWith('../')) && typeof parent === 'string' && parent.startsWith('file:')) {
    const from = fileURLToPath(parent);
    if (from.startsWith(SRC) && !/\.(?:[cm]?[jt]s|json)$/.test(specifier)) {
      const base = resolvePath(dirname(from), specifier);
      for (const candidate of [`${base}.ts`, resolvePath(base, 'index.ts')]) {
        if (candidate.startsWith(SRC) && isFile(candidate)) return { url: pathToFileURL(candidate).href, shortCircuit: true };
      }
    }
  }
  return next(specifier, context);
}
