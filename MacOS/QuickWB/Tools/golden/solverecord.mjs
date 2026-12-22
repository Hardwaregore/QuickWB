// Runs web app test files with a stand-in for vitest and records what they call in src/solve: the arguments and the
// real function's results become golden data (solve.gen.mjs). Import this before any module of the web app.
import { existsSync, readFileSync } from 'node:fs';
import { register } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
export const WRAPPED = ['layout', 'schema', 'prompt', 'json', 'latex', 'vision', 'graphspec', 'edits', 'thinkingboard'];

const hook = `
import { existsSync, readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { fileURLToPath } from 'node:url';
const WRAPPED = ${JSON.stringify(WRAPPED)};
const wrapped = new RegExp('/src/solve/(' + WRAPPED.join('|') + ')\\\\.ts$');
export async function resolve(specifier, context, next) {
  const parent = context.parentURL ?? '';
  if (specifier === 'vitest') return { url: 'golden:vitest', shortCircuit: true };
  if (/^\\.\\.?\\//.test(specifier) && /\\/(src|tests|server)\\/.*\\.ts(\\?record)?$/.test(parent) && !/\\.(?:[cm]?[jt]s|json)$/.test(specifier)) {
    const records = /\\/tests\\/|\\/src\\/solve\\/(session|client)\\.ts$/.test(parent);
    for (const end of ['.ts', '/index.ts']) {
      const url = new URL(specifier + end, parent).href;
      if (existsSync(fileURLToPath(url))) return { url: records && wrapped.test(url) ? url + '?record' : url, shortCircuit: true };
    }
  }
  return next(specifier, context);
}
export async function load(url, context, next) {
  if (url === 'golden:vitest') {
    return { format: 'module', shortCircuit: true, source: 'const v = globalThis.__vitest; export const { describe, it, test, expect, vi, beforeEach, afterEach, beforeAll, afterAll } = v;' };
  }
  if (url.endsWith('?record')) {
    const real = url.slice(0, -7);
    const names = [...readFileSync(fileURLToPath(real), 'utf8').matchAll(/^export function (\\w+)/gm)].map((m) => m[1]);
    const source = ['import * as real from ' + JSON.stringify(real) + ';', 'export * from ' + JSON.stringify(real) + ';',
      ...names.map((n) => 'export const ' + n + ' = globalThis.__record(' + JSON.stringify(n) + ', real.' + n + ');')].join('\\n');
    return { format: 'module', shortCircuit: true, source };
  }
  if (/\\/(src|tests|server)\\/.*\\.ts$/.test(url)) {
    return { format: 'module', shortCircuit: true, source: stripTypeScriptTypes(readFileSync(fileURLToPath(url), 'utf8'), { mode: 'transform' }) };
  }
  return next(url, context);
}`;
register(`data:text/javascript,${encodeURIComponent(hook)}`);

let sink = () => {};
/** `f(name, args, result)` is told of every call from here on. */
export const onCall = (f) => void (sink = f);
globalThis.__record = (name, fn) => (...args) => {
  const result = fn(...args);
  sink(name, args, result);
  return result;
};

// ------------------------------------------------------------ a stand-in for vitest

/** Accepts every matcher and checks nothing. */
const anything = new Proxy(function () {}, {
  get: (_, key) => (key === 'then' ? undefined : key === Symbol.toPrimitive ? () => 'x' : anything),
  apply: () => anything,
});
const expect = Object.assign(
  (value) => {
    if (typeof value === 'function' && !value.mock) {
      try {
        value();
      } catch {
        // A test of what throws.
      }
    } else if (value instanceof Promise) value.catch(() => {});
    return anything;
  },
  Object.fromEntries(['any', 'anything', 'objectContaining', 'arrayContaining', 'stringContaining', 'stringMatching', 'closeTo', 'soft', 'assertions'].map((k) => [k, () => anything])),
);

let tests = [];
let after = [];
const it = (name, fn) => void tests.push({ name, fn });
it.each = (table) => (name, fn) => {
  for (const row of table) tests.push({ name, fn: () => fn(...(Array.isArray(row) ? row : [row])) });
};
it.skip = () => {};
const describe = (_, fn) => fn();
describe.each = (table) => (_, fn) => {
  for (const row of table) fn(...(Array.isArray(row) ? row : [row]));
};
const spy = (impl) => {
  const mock = { calls: [], results: [] };
  let body = impl;
  const f = (...args) => {
    mock.calls.push(args);
    const value = body?.(...args);
    mock.results.push({ type: 'return', value });
    return value;
  };
  const set = (next) => {
    body = next;
    return f;
  };
  return Object.assign(f, {
    mock, mockImplementation: set, mockReturnValue: (v) => set(() => v), mockResolvedValue: (v) => set(async () => v),
    mockRejectedValue: (e) => set(async () => { throw e; }), mockClear: () => f, mockReset: () => f,
  });
};
let restore = [];
const vi = {
  fn: spy,
  waitFor: async (check) => {
    await new Promise((done) => setTimeout(done, 100));
    return check();
  },
  spyOn: (object, key) => {
    const old = object[key];
    restore.push(() => (object[key] = old));
    return (object[key] = spy(typeof old === 'function' ? old.bind(object) : undefined));
  },
  restoreAllMocks: () => {
    for (const undo of restore.splice(0)) undo();
  },
};
globalThis.__vitest = {
  describe, it, test: it, expect, vi, beforeEach: () => {}, beforeAll: () => {}, afterAll: () => {}, afterEach: (fn) => void after.push(fn),
};

/** Runs tests/<name>.test.ts and returns how many tests ran to their end. */
export async function runTests(name) {
  tests = [];
  after = [];
  const file = path.join(ROOT, 'tests', `${name}.test.ts`);
  if (!existsSync(file) || readFileSync(file, 'utf8') === '') throw new Error(`no ${file}`);
  await import(pathToFileURL(file).href);
  let ok = 0;
  const warn = console.warn;
  console.warn = () => {};
  for (const t of tests) {
    let timer;
    try {
      await Promise.race([t.fn(), new Promise((_, no) => (timer = setTimeout(() => no(new Error('timeout')), 3000)))]);
      ok++;
    } catch (err) {
      console.log(`  ${name}: "${t.name}" stopped: ${String(err?.message ?? err).slice(0, 120)}`);
    }
    clearTimeout(timer);
    for (const fn of after) await fn();
  }
  console.warn = warn;
  console.log(`${name}: ${ok} of ${tests.length} tests`);
  return ok;
}
