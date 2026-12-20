/**
 * Solve settings (API key, whose key, model and answer options) -- never in the board, never in a .qwb file,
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
import {
  DEFAULT_SOLVE_MODEL,
  DEFAULT_SOLVE_OPTIONS,
  INSTRUCTIONS_MAX_CHARS,
  SOLVE_EFFORTS,
  SOLVE_MODELS,
  type KeySourceSetting,
  type SolveEffort,
  type SolveOptions,
  type SolveSettings,
} from './types';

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

/**
 * Fired on window when whether Solve can be used may have changed: the
 * account's settings were attached or saved (the key source decides which
 * tools an organization's keys allow), or the board's AI tools were read again.
 */
export const SOLVE_AVAILABILITY_EVENT = 'quickwb:solve-availability';

/** Switch to the account's settings (`initial` is what the server has, null for none). */
export function useAccountSettings(initial: unknown, write: (settings: SolveSettings) => void): void {
  account = { current: sanitizeSolveSettings(initial), write };
  if (typeof window !== 'undefined') window.dispatchEvent(new Event(SOLVE_AVAILABILITY_EVENT));
}

export function solveSettingsLocation(): 'browser' | 'account' {
  return account ? 'account' : 'browser';
}

export const SOLVE_SIGN_IN_NOTE = 'Solve needs an account: sign in to use it.';

/** Solve needs an account: its key and settings live there. */
export function solveAvailable(): boolean {
  return account !== null;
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

/** Custom instructions as they are stored and sent: unified newlines, no control characters, trimmed, capped. */
export function cleanInstructions(value: unknown): string {
  if (typeof value !== 'string') return '';
  return value
    .replace(/\r\n?|[\u2028\u2029]/g, '\n')
    .replace(/[\u0000-\u0008\u000B-\u001F\u007F-\u009F]/g, '')
    .replace(/\p{Cs}/gu, '')
    .trim()
    .slice(0, INSTRUCTIONS_MAX_CHARS)
    .replace(/\p{Cs}$/u, '');
}

/** Organization ids as the server accepts them in AccountSettings.keySource (server/account.ts). */
const ORG_ID = /^[A-Za-z0-9_-]{1,200}$/;

/**
 * An organization key source ('org:<id>') as stored; undefined for 'own',
 * absent or anything malformed (which all mean the user's own key).
 */
export function sanitizeKeySource(value: unknown): Exclude<KeySourceSetting, 'own'> | undefined {
  if (typeof value !== 'string' || !value.startsWith('org:')) return undefined;
  return ORG_ID.test(value.slice(4)) ? (value as `org:${string}`) : undefined;
}

/**
 * Keep only the printable ASCII characters of the key -- which drops the
 * whitespace and line breaks a pasted key often carries, and anything else
 * that could not be sent in an HTTP header anyway -- and cap it at 300
 * characters; an unknown model id becomes DEFAULT_SOLVE_MODEL. The options
 * (effort, showWork, visuals, instructions, showThinking, annotate) are kept only when
 * they are valid and differ from the default, and so is keySource (only an
 * organization, see sanitizeKeySource). Only own properties are read.
 * Non-object input gives DEFAULT_SOLVE_SETTINGS.
 */
export function sanitizeSolveSettings(value: unknown): SolveSettings {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return DEFAULT_SOLVE_SETTINGS;
  const record = value as Record<string, unknown>;
  const own = (key: string): unknown => (Object.hasOwn(record, key) ? record[key] : undefined);
  const rawKey = own('apiKey');
  const rawModel = own('model');

  const options: { -readonly [K in keyof SolveOptions]?: SolveOptions[K] } = {};
  const effort = own('effort');
  if (effort !== DEFAULT_SOLVE_OPTIONS.effort && SOLVE_EFFORTS.some((e) => e.id === effort)) options.effort = effort as SolveEffort;
  if (own('showWork') === false) options.showWork = false;
  if (own('visuals') === false) options.visuals = false;
  const instructions = cleanInstructions(own('instructions'));
  if (instructions !== '') options.instructions = instructions;
  if (own('showThinking') === false) options.showThinking = false;
  if (own('annotate') === false) options.annotate = false;
  const keySource = sanitizeKeySource(own('keySource'));

  return {
    apiKey: typeof rawKey === 'string' ? rawKey.replace(/[^\x21-\x7E]/g, '').slice(0, MAX_KEY_CHARS) : '',
    model: SOLVE_MODELS.some((m) => m.id === rawModel) ? (rawModel as string) : DEFAULT_SOLVE_MODEL,
    ...options,
    ...(keySource ? { keySource } : {}),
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
    if (typeof window !== 'undefined') window.dispatchEvent(new Event(SOLVE_AVAILABILITY_EVENT));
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
