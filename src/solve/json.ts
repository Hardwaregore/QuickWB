/**
 * Reads the JSON object a model wrote as plain text. Pure; no DOM.
 *
 * The solve answer is NOT held to its schema by the API (see schema.ts for
 * why), so the text may be JSON with small faults: a code fence or a sentence
 * around it, a LaTeX backslash that was not doubled ("\sqrt" is no JSON
 * escape), a raw line break inside a string. Those are repaired here; what
 * the values are worth is decided by the sanitizers afterwards.
 */

/** Escapes JSON knows after a backslash (besides \uXXXX). */
const JSON_ESCAPES = '"\\/bfnrt';

/**
 * `source` with every string literal made valid JSON: a backslash that starts
 * no JSON escape is doubled (so "\sqrt" reads as \sqrt), raw line breaks and
 * tabs are escaped, other control characters are dropped. Text outside strings
 * is left alone.
 */
export function repairJsonStrings(source: string): string {
  const out: string[] = [];
  let inString = false;
  let from = 0;
  const flush = (to: number, add: string): void => {
    out.push(source.slice(from, to), add);
  };
  for (let i = 0; i < source.length; i++) {
    const c = source[i];
    if (c === '"') {
      inString = !inString;
      continue;
    }
    if (!inString) continue;
    if (c === '\\') {
      const next = source[i + 1];
      if (next !== undefined && JSON_ESCAPES.includes(next)) {
        i++;
        continue;
      }
      if (next === 'u' && /^[0-9a-fA-F]{4}$/.test(source.slice(i + 2, i + 6))) {
        i += 5;
        continue;
      }
      flush(i, '\\\\');
      from = i + 1;
      continue;
    }
    if (c < ' ') {
      flush(i, c === '\n' ? '\\n' : c === '\t' ? '\\t' : '');
      from = i + 1;
    }
  }
  out.push(source.slice(from));
  return out.join('');
}

/**
 * The value of the JSON in `text`, or undefined when there is none: the text
 * as it is, else what lies between its first "{" and its last "}" (a code
 * fence or a sentence around the object), each also tried repaired.
 */
export function parseModelJson(text: string): unknown {
  const whole = text.trim();
  const start = whole.indexOf('{');
  const end = whole.lastIndexOf('}');
  const candidates = [whole];
  if (start >= 0 && end > start && (start > 0 || end < whole.length - 1)) candidates.push(whole.slice(start, end + 1));
  for (const candidate of candidates) {
    if (candidate === '') continue;
    for (const attempt of [candidate, repairJsonStrings(candidate)]) {
      try {
        return JSON.parse(attempt) as unknown;
      } catch {
        // Try the next reading.
      }
    }
  }
  return undefined;
}
