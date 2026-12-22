/**
 * Loading and caching around the math engine. Until loadMath() resolves,
 * typeset() answers null and callers show the source.
 */
import { MAX_TEX_LENGTH } from './segments';
import type { MathGraphic } from './svg';

export type Typeset = ({ readonly graphic: MathGraphic; readonly error?: undefined } | { readonly error: string; readonly graphic?: undefined }) & {
  /** The work it took (budget.ts). */
  readonly steps?: number;
};

type Compiler = (tex: string, display: boolean) => Typeset;

let compiler: Compiler | null = null;
let loading: Promise<boolean> | null = null;
let generation = 0;
const listeners = new Set<() => void>();
const CACHE_LIMIT = 500;
const cache = new Map<string, Typeset>();

export function mathReady(): boolean {
  return compiler !== null;
}

/** Changes once, when the engine arrives: layouts computed before are stale. */
export function mathGeneration(): number {
  return generation;
}

/** Called once the engine is ready (not at all if it already is). Returns an unsubscribe function. */
export function onMathReady(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Fetch the engine (once). Resolves false when it cannot be loaded; a later call tries again. */
export function loadMath(): Promise<boolean> {
  loading ??= import('./mathjax')
    .then(({ createCompiler }) => {
      compiler = createCompiler();
      generation++;
      for (const listener of [...listeners]) {
        try {
          listener();
        } catch (err) {
          console.error('math listener failed', err);
        }
      }
      return true;
    })
    .catch((err: unknown) => {
      console.warn('The math engine could not be loaded', err);
      loading = null;
      return false;
    });
  return loading;
}

export function typeset(tex: string, display: boolean): Typeset | null {
  if (!compiler) return null;
  if (tex.length > MAX_TEX_LENGTH) return { error: 'Formula is too long' };
  const key = `${display ? 'D' : 'I'}${tex}`;
  const hit = cache.get(key);
  if (hit) return hit;
  const result = compiler(tex, display);
  if (cache.size >= CACHE_LIMIT) {
    const oldest = cache.keys().next();
    if (!oldest.done) cache.delete(oldest.value);
  }
  cache.set(key, result);
  return result;
}
