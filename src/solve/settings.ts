/**
 * Solve settings (API key + model) -- never in the board, never in a .qwb file,
 * never autosaved to IndexedDB with the document. Owner: solve-api agent.
 *
 * Signed out they are kept in this browser's localStorage under SETTINGS_KEY.
 * Signed in (useAccountSettings) they come from the account: an in-memory copy
 * loaded at start, saving writes through to the server, and localStorage is
 * neither read nor written.
 *
 * Works without localStorage (private mode, node): then the settings live in
 * memory for the session. Reads tolerate missing / corrupt / foreign JSON.
 */
import { DEFAULT_SOLVE_MODEL, SOLVE_MODELS, type SolveSettings } from './types';

export const SETTINGS_KEY = 'quickwb.solve';

export const DEFAULT_SOLVE_SETTINGS: SolveSettings = { apiKey: '', model: DEFAULT_SOLVE_MODEL };

const MAX_KEY_CHARS = 300;

/**
 * Settings that could not be written to localStorage (none, blocked, full).
 * While set they win over whatever an older write left in storage; null means
 * storage holds the truth (so a change made in another tab is picked up).
 */
let unsaved: SolveSettings | null = null;

/** Set while signed in: the account's settings and the way to store them. */
let account: { current: SolveSettings; readonly write: (settings: SolveSettings) => void } | null = null;

/** Switch to the account's settings (`initial` is what the server has, null for none). */
export function useAccountSettings(initial: unknown, write: (settings: SolveSettings) => void): void {
  account = { current: sanitizeSolveSettings(initial), write };
}

export function solveSettingsLocation(): 'browser' | 'account' {
  return account ? 'account' : 'browser';
}

/** Remove the settings kept in this browser (the key moved into an account). */
export function forgetBrowserSolveSettings(): void {
  unsaved = null;
  try {
    storage()?.removeItem(SETTINGS_KEY);
  } catch {
    // Storage is unusable; there is nothing to remove.
  }
}

/** localStorage, or null where it does not exist or may not be touched (the getter itself can throw). */
function storage(): Storage | null {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

/**
 * Keep only the printable ASCII characters of the key -- which drops the
 * whitespace and line breaks a pasted key often carries, and anything else
 * that could not be sent in an HTTP header anyway -- and cap it at 300
 * characters; an unknown model id becomes DEFAULT_SOLVE_MODEL. Only own
 * `apiKey` / `model` properties are read. Non-object input gives
 * DEFAULT_SOLVE_SETTINGS.
 */
export function sanitizeSolveSettings(value: unknown): SolveSettings {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return DEFAULT_SOLVE_SETTINGS;
  const record = value as Record<string, unknown>;
  const rawKey = Object.hasOwn(record, 'apiKey') ? record.apiKey : '';
  const rawModel = Object.hasOwn(record, 'model') ? record.model : '';
  return {
    apiKey: typeof rawKey === 'string' ? rawKey.replace(/[^\x21-\x7E]/g, '').slice(0, MAX_KEY_CHARS) : '',
    model: SOLVE_MODELS.some((m) => m.id === rawModel) ? (rawModel as string) : DEFAULT_SOLVE_MODEL,
  };
}

/** Current settings (sanitized). Never throws. */
export function loadSolveSettings(): SolveSettings {
  if (account) return account.current;
  if (unsaved) return unsaved;
  try {
    const raw = storage()?.getItem(SETTINGS_KEY);
    return typeof raw === 'string' ? sanitizeSolveSettings(JSON.parse(raw)) : DEFAULT_SOLVE_SETTINGS;
  } catch {
    return DEFAULT_SOLVE_SETTINGS;
  }
}

/** Store sanitized settings and return them. Never throws (falls back to memory). */
export function saveSolveSettings(settings: SolveSettings): SolveSettings {
  const clean = sanitizeSolveSettings(settings);
  if (account) {
    account.current = clean;
    account.write(clean);
    return clean;
  }
  try {
    const store = storage();
    if (!store) throw new Error('no localStorage');
    store.setItem(SETTINGS_KEY, JSON.stringify(clean));
    unsaved = null;
  } catch {
    unsaved = clean;
    // Do not leave an older key behind in storage (it would come back on the
    // next visit, even after "Remove key"); removing needs no quota.
    try {
      storage()?.removeItem(SETTINGS_KEY);
    } catch {
      // Storage is unusable altogether; the in-memory copy is all there is.
    }
  }
  return clean;
}

/** "sk-ant-…1234": enough to recognise a key without showing it; '' for an empty key. */
export function maskApiKey(apiKey: string): string {
  const key = apiKey.trim();
  if (key === '') return '';
  // A short string is not a real key; never echo more than a quarter of it back.
  if (key.length < 24) return `…${key.slice(key.length - Math.min(4, Math.floor(key.length / 4)))}`;
  return `${key.slice(0, 7)}…${key.slice(-4)}`;
}
