import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_SOLVE_SETTINGS, maskApiKey, sanitizeSolveSettings, SETTINGS_KEY } from '../src/solve/settings';
import { DEFAULT_SOLVE_MODEL, SOLVE_MODELS } from '../src/solve/types';

const KEY = 'sk-ant-api03-AbCdEfGhIjKlMnOpQrStUvWxYz0123456789-_AbCdEfGhIjKlMnOpQrStUvWxYz0123456789AA';
const OTHER_MODEL = SOLVE_MODELS[2].id;

/** In-memory Storage whose operations can be made to fail like a full or blocked localStorage. */
class FakeStorage implements Storage {
  readonly data = new Map<string, string>();
  failSet = false;
  failGet = false;
  failRemove = false;

  get length(): number {
    return this.data.size;
  }
  clear(): void {
    this.data.clear();
  }
  getItem(key: string): string | null {
    if (this.failGet) throw new DOMException('The operation is insecure.', 'SecurityError');
    return this.data.get(key) ?? null;
  }
  key(index: number): string | null {
    return [...this.data.keys()][index] ?? null;
  }
  removeItem(key: string): void {
    if (this.failRemove) throw new DOMException('The operation is insecure.', 'SecurityError');
    this.data.delete(key);
  }
  setItem(key: string, value: string): void {
    if (this.failSet) throw new DOMException('The quota has been exceeded.', 'QuotaExceededError');
    this.data.set(key, String(value));
  }
}

/** A fresh copy of the module, so the in-memory fallback of one test cannot leak into the next. */
async function freshSettings() {
  vi.resetModules();
  return import('../src/solve/settings');
}

function installStorage(storage = new FakeStorage()): FakeStorage {
  vi.stubGlobal('localStorage', storage);
  return storage;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('sanitizeSolveSettings', () => {
  it('keeps a clean key and a known model', () => {
    for (const model of SOLVE_MODELS) expect(sanitizeSolveSettings({ apiKey: KEY, model: model.id })).toEqual({ apiKey: KEY, model: model.id });
  });

  it('removes the whitespace and line breaks a pasted key carries', () => {
    const pasted = `  ${KEY.slice(0, 20)}\r\n${KEY.slice(20, 50)} \t${KEY.slice(50)}\n`;
    expect(sanitizeSolveSettings({ apiKey: pasted, model: DEFAULT_SOLVE_MODEL }).apiKey).toBe(KEY);
    expect(sanitizeSolveSettings({ apiKey: ' \n\t ', model: DEFAULT_SOLVE_MODEL }).apiKey).toBe('');
  });

  it('removes characters that could not be sent in a request header', () => {
    // No-break space, zero-width space, BOM, curly quotes, a control character: each would make fetch() throw.
    const invisible = String.fromCharCode(0xa0, 0x200b, 0xfeff, 0x201c, 0x201d, 0x07, 0x7f);
    const dirty = invisible + KEY.slice(0, 30) + invisible + KEY.slice(30) + invisible;
    const clean = sanitizeSolveSettings({ apiKey: dirty, model: DEFAULT_SOLVE_MODEL }).apiKey;
    expect(clean).toBe(KEY);
    expect(() => new Headers({ authorization: `Bearer ${clean}` })).not.toThrow();
  });

  it('caps the key length', () => {
    expect(sanitizeSolveSettings({ apiKey: 'k'.repeat(5000), model: DEFAULT_SOLVE_MODEL }).apiKey).toBe('k'.repeat(300));
  });

  it('falls back to the default model for anything it does not offer', () => {
    const names = ['claude-3-opus', 'CLAUDE-OPUS-5-5', ` ${DEFAULT_SOLVE_MODEL}`, '', 'toString', '__proto__'];
    for (const model of [...names, 5, null, undefined, {}, [OTHER_MODEL]]) {
      expect(sanitizeSolveSettings({ apiKey: KEY, model }), String(model)).toEqual({ apiKey: KEY, model: DEFAULT_SOLVE_MODEL });
    }
  });

  it('gives the defaults for anything that is not an object', () => {
    for (const value of [null, undefined, '', KEY, 7, true, [], [{ apiKey: KEY }], () => ({ apiKey: KEY })]) {
      expect(sanitizeSolveSettings(value), String(value)).toEqual(DEFAULT_SOLVE_SETTINGS);
    }
    expect(DEFAULT_SOLVE_SETTINGS).toEqual({ apiKey: '', model: DEFAULT_SOLVE_MODEL });
  });

  it('ignores wrong types, unknown keys and inherited values', () => {
    expect(sanitizeSolveSettings({ apiKey: 12345, model: OTHER_MODEL })).toEqual({ apiKey: '', model: OTHER_MODEL });
    expect(sanitizeSolveSettings({ apiKey: [KEY], model: OTHER_MODEL }).apiKey).toBe('');
    expect(sanitizeSolveSettings({})).toEqual(DEFAULT_SOLVE_SETTINGS);
    const stored = `{"apiKey": "${KEY}", "model": "${OTHER_MODEL}", "baseURL": "https://evil.example", "__proto__": {"x": 1}}`;
    const noisy = sanitizeSolveSettings(JSON.parse(stored));
    expect(noisy).toEqual({ apiKey: KEY, model: OTHER_MODEL });
    expect(Object.keys(noisy)).toEqual(['apiKey', 'model']);
    expect(sanitizeSolveSettings(Object.create({ apiKey: KEY, model: OTHER_MODEL }))).toEqual(DEFAULT_SOLVE_SETTINGS);
  });
});

describe('solve settings without localStorage', () => {
  // Node 25 and newer has a localStorage global of its own: take it away for this one.
  beforeEach(() => vi.stubGlobal('localStorage', undefined));
  afterEach(() => vi.unstubAllGlobals());

  it('starts from the defaults and remembers a save for the session', async () => {
    expect(typeof globalThis.localStorage).toBe('undefined');
    const settings = await freshSettings();
    expect(settings.loadSolveSettings()).toEqual(DEFAULT_SOLVE_SETTINGS);
    const saved = settings.saveSolveSettings({ apiKey: ` ${KEY}\n`, model: OTHER_MODEL });
    expect(saved).toEqual({ apiKey: KEY, model: OTHER_MODEL });
    expect(settings.loadSolveSettings()).toEqual(saved);
    expect(settings.saveSolveSettings({ apiKey: '', model: 'nope' })).toEqual(DEFAULT_SOLVE_SETTINGS);
    expect(settings.loadSolveSettings()).toEqual(DEFAULT_SOLVE_SETTINGS);
  });

  it('works when merely touching localStorage throws', async () => {
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      get() {
        throw new DOMException('Access is denied for this document.', 'SecurityError');
      },
    });
    try {
      const settings = await freshSettings();
      expect(settings.loadSolveSettings()).toEqual(DEFAULT_SOLVE_SETTINGS);
      expect(settings.saveSolveSettings({ apiKey: KEY, model: OTHER_MODEL })).toEqual({ apiKey: KEY, model: OTHER_MODEL });
      expect(settings.loadSolveSettings()).toEqual({ apiKey: KEY, model: OTHER_MODEL });
    } finally {
      delete (globalThis as { localStorage?: Storage }).localStorage;
    }
  });
});

describe('solve settings in localStorage', () => {
  it('stores sanitized settings under its own key, and nothing else', async () => {
    const storage = installStorage();
    const settings = await freshSettings();
    const saved = settings.saveSolveSettings({ apiKey: `${KEY.slice(0, 40)} ${KEY.slice(40)}`, model: 'unknown-model' });
    expect(saved).toEqual({ apiKey: KEY, model: DEFAULT_SOLVE_MODEL });
    expect([...storage.data.keys()]).toEqual([SETTINGS_KEY]);
    expect(SETTINGS_KEY).toBe('quickwb.solve');
    expect(JSON.parse(storage.data.get(SETTINGS_KEY) ?? '')).toEqual({ apiKey: KEY, model: DEFAULT_SOLVE_MODEL });
    expect(settings.loadSolveSettings()).toEqual(saved);
  });

  it('reads what an earlier visit (or another tab) stored', async () => {
    const storage = installStorage();
    storage.data.set(SETTINGS_KEY, JSON.stringify({ apiKey: KEY, model: OTHER_MODEL }));
    const settings = await freshSettings();
    expect(settings.loadSolveSettings()).toEqual({ apiKey: KEY, model: OTHER_MODEL });
    // Storage stays the source of truth after a successful save, so another tab's change shows up.
    settings.saveSolveSettings({ apiKey: KEY, model: DEFAULT_SOLVE_MODEL });
    storage.data.set(SETTINGS_KEY, JSON.stringify({ apiKey: 'sk-ant-from-other-tab', model: OTHER_MODEL }));
    expect(settings.loadSolveSettings()).toEqual({ apiKey: 'sk-ant-from-other-tab', model: OTHER_MODEL });
    storage.data.delete(SETTINGS_KEY);
    expect(settings.loadSolveSettings()).toEqual(DEFAULT_SOLVE_SETTINGS);
  });

  it('sanitizes stored values on the way out', async () => {
    const storage = installStorage();
    storage.data.set(SETTINGS_KEY, JSON.stringify({ apiKey: ` ${KEY}\n`, model: 'claude-retired-1', extra: 1 }));
    expect((await freshSettings()).loadSolveSettings()).toEqual({ apiKey: KEY, model: DEFAULT_SOLVE_MODEL });
  });

  it('treats corrupt or foreign stored data as "no settings"', async () => {
    const storage = installStorage();
    const settings = await freshSettings();
    const corrupt = ['', '{', '{"apiKey": "sk-ant', 'undefined'];
    const foreign = ['null', '42', 'true', '"sk-ant-key"', '[]', `[{"apiKey": "${KEY}"}]`, '{"apiKey": {"nested": true}}'];
    for (const raw of [...corrupt, ...foreign]) {
      storage.data.set(SETTINGS_KEY, raw);
      expect(settings.loadSolveSettings(), raw).toEqual(DEFAULT_SOLVE_SETTINGS);
    }
  });

  it('keeps working in memory when the storage is full', async () => {
    const storage = installStorage();
    const settings = await freshSettings();
    settings.saveSolveSettings({ apiKey: 'sk-ant-old-key', model: DEFAULT_SOLVE_MODEL });
    storage.failSet = true;
    const saved = settings.saveSolveSettings({ apiKey: KEY, model: OTHER_MODEL });
    expect(saved).toEqual({ apiKey: KEY, model: OTHER_MODEL });
    expect(settings.loadSolveSettings()).toEqual(saved);
    // Once storage accepts writes again it takes over.
    storage.failSet = false;
    settings.saveSolveSettings({ apiKey: KEY, model: DEFAULT_SOLVE_MODEL });
    expect(JSON.parse(storage.data.get(SETTINGS_KEY) ?? '')).toEqual({ apiKey: KEY, model: DEFAULT_SOLVE_MODEL });
    expect(settings.loadSolveSettings()).toEqual({ apiKey: KEY, model: DEFAULT_SOLVE_MODEL });
  });

  it('does not leave a removed key behind when the write fails', async () => {
    const storage = installStorage();
    const settings = await freshSettings();
    settings.saveSolveSettings({ apiKey: KEY, model: DEFAULT_SOLVE_MODEL });
    storage.failSet = true;
    expect(settings.saveSolveSettings({ apiKey: '', model: DEFAULT_SOLVE_MODEL }).apiKey).toBe('');
    expect(settings.loadSolveSettings().apiKey).toBe('');
    // The next visit starts from storage again: the old key must be gone from there too.
    expect(storage.data.has(SETTINGS_KEY)).toBe(false);
    expect((await freshSettings()).loadSolveSettings().apiKey).toBe('');
  });

  it('never throws, whatever the storage does', async () => {
    const storage = installStorage();
    storage.data.set(SETTINGS_KEY, JSON.stringify({ apiKey: KEY, model: OTHER_MODEL }));
    storage.failGet = true;
    storage.failSet = true;
    storage.failRemove = true;
    const settings = await freshSettings();
    expect(settings.loadSolveSettings()).toEqual(DEFAULT_SOLVE_SETTINGS);
    expect(settings.saveSolveSettings({ apiKey: KEY, model: OTHER_MODEL })).toEqual({ apiKey: KEY, model: OTHER_MODEL });
    expect(settings.loadSolveSettings()).toEqual({ apiKey: KEY, model: OTHER_MODEL });
  });
});

describe('maskApiKey', () => {
  it('is empty for no key', () => {
    expect(maskApiKey('')).toBe('');
    expect(maskApiKey('  \n')).toBe('');
  });

  it('shows the recognisable prefix and the last four characters only', () => {
    expect(maskApiKey(KEY)).toBe('sk-ant-…89AA');
    expect(maskApiKey(` ${KEY} `)).toBe('sk-ant-…89AA');
  });

  it('never gives a short string back', () => {
    for (let length = 1; length <= 40; length++) {
      const key = 'abcdefghijklmnopqrstuvwxyz0123456789ABCD'.slice(0, length);
      const mask = maskApiKey(key);
      const shown = mask.replace('…', '').length;
      expect(mask, key).toContain('…');
      expect(shown, key).toBeLessThanOrEqual(Math.max(0, length / 2));
      expect(shown, key).toBeLessThanOrEqual(11);
    }
  });
});
