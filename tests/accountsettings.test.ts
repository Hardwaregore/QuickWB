import { afterEach, describe, expect, it, vi } from 'vitest';
import { createSettingsWriter } from '../src/account/settingswriter';
import { DEFAULT_SOLVE_MODEL, SOLVE_MODELS } from '../src/solve/types';
import { FakeServer } from './accounthelpers';

const KEY = 'sk-ant-account-key-0123456789';
const BROWSER_KEY = 'sk-ant-browser-key-0123456789';
const MODEL = SOLVE_MODELS[1].id;

/** A fresh module and a localStorage that records every access. */
async function fresh(stored?: string) {
  vi.resetModules();
  const data = new Map<string, string>(stored ? [['quickwb.solve', stored]] : []);
  const touched: string[] = [];
  vi.stubGlobal('localStorage', {
    getItem: (k: string) => (touched.push(`get ${k}`), data.get(k) ?? null),
    setItem: (k: string, v: string) => (touched.push(`set ${k}`), data.set(k, v)),
    removeItem: (k: string) => (touched.push(`remove ${k}`), data.delete(k)),
  });
  return { settings: await import('../src/solve/settings'), data, touched };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('solve settings of an account', () => {
  it('reads the loaded copy and writes through, never touching localStorage', async () => {
    const { settings, touched } = await fresh(JSON.stringify({ apiKey: BROWSER_KEY, model: MODEL }));
    const written: unknown[] = [];
    settings.useAccountSettings({ apiKey: KEY, model: MODEL }, (s) => written.push(s));
    expect(settings.solveSettingsLocation()).toBe('account');
    expect(settings.loadSolveSettings()).toEqual({ apiKey: KEY, model: MODEL });
    const saved = settings.saveSolveSettings({ apiKey: ` ${KEY}x\n`, model: 'nope' });
    expect(saved).toEqual({ apiKey: `${KEY}x`, model: DEFAULT_SOLVE_MODEL });
    expect(written).toEqual([saved]);
    expect(settings.loadSolveSettings()).toEqual(saved);
    expect(touched).toEqual([]);
  });

  it('starts empty when the account has none, not with the browser’s key', async () => {
    const { settings } = await fresh(JSON.stringify({ apiKey: BROWSER_KEY, model: MODEL }));
    settings.useAccountSettings(null, () => undefined);
    expect(settings.loadSolveSettings()).toEqual(settings.DEFAULT_SOLVE_SETTINGS);
  });

  it('can forget the browser’s key once it moved', async () => {
    const { settings, data } = await fresh(JSON.stringify({ apiKey: BROWSER_KEY, model: MODEL }));
    expect(settings.solveSettingsLocation()).toBe('browser');
    settings.forgetBrowserSolveSettings();
    expect(data.size).toBe(0);
    expect(settings.loadSolveSettings().apiKey).toBe('');
  });
});

describe('settings writer', () => {
  function setup() {
    const server = new FakeServer();
    const errors: unknown[] = [];
    let sameUser = true;
    const writer = createSettingsWriter({
      put: (s) => server.api.putSettings(s),
      verifyUser: async () => sameUser,
      onError: (e) => errors.push(e),
    });
    return { server, writer, errors, setSameUser: (v: boolean) => (sameUser = v) };
  }

  it('writes one at a time, the latest value last', async () => {
    const t = setup();
    const release = t.server.hold('PUT settings');
    t.writer.write({ apiKey: 'one', model: MODEL });
    t.writer.write({ apiKey: 'two', model: MODEL });
    expect(t.writer.pending).toBe(true);
    release();
    await t.writer.idle();
    expect(t.server.settings).toEqual({ apiKey: 'two', model: MODEL });
    expect(t.server.maxInFlight).toBe(1);
    expect(t.writer.pending).toBe(false);
  });

  it('keeps a failed write pending until retried', async () => {
    const t = setup();
    t.server.fail('PUT settings', 'network');
    t.writer.write({ apiKey: KEY, model: MODEL });
    await t.writer.idle();
    expect(t.errors).toHaveLength(1);
    expect(t.writer.pending).toBe(true);
    t.writer.retry();
    await t.writer.idle();
    expect(t.server.settings?.apiKey).toBe(KEY);
    expect(t.writer.pending).toBe(false);
  });

  it('keeps a stored key it could not read, until a key is written here', async () => {
    const server = new FakeServer();
    server.settings = { apiKey: KEY, model: MODEL };
    const writer = createSettingsWriter({
      put: (s) => server.api.putSettings(s),
      verifyUser: async () => true,
      onError: () => undefined,
      stored: () => server.api.getSettings(),
    });
    // The defaults the dialog showed mean "not known".
    writer.write({ apiKey: '', model: DEFAULT_SOLVE_MODEL });
    await writer.idle();
    expect(server.settings).toEqual({ apiKey: KEY, model: MODEL });
    // A new key, then "Remove key": the removal reaches the server.
    writer.write({ apiKey: `${KEY}-new`, model: MODEL });
    writer.write({ apiKey: '', model: MODEL });
    await writer.idle();
    expect(server.settings).toEqual({ apiKey: '', model: MODEL });
  });

  it('keeps stored options it could not read, unless they were set here', async () => {
    const server = new FakeServer();
    const kept = { apiKey: KEY, model: 'claude-fable-5-2', effort: 'low', showWork: false, instructions: 'In French' };
    server.settings = { ...kept };
    const writer = createSettingsWriter({
      put: (s) => server.api.putSettings(s),
      verifyUser: async () => true,
      onError: () => undefined,
      stored: () => server.api.getSettings(),
    });
    // The dialog showed the defaults; only the diagrams were switched off.
    writer.write({ apiKey: '', model: DEFAULT_SOLVE_MODEL, visuals: false });
    await writer.idle();
    expect(server.settings).toEqual({ ...kept, visuals: false });
    // Switched on again (the default is an absent option): that reaches the server too.
    writer.write({ apiKey: '', model: DEFAULT_SOLVE_MODEL, instructions: 'Short' });
    await writer.idle();
    expect(server.settings).toEqual({ ...kept, instructions: 'Short' });
  });

  it('never writes into another user’s account', async () => {
    const t = setup();
    t.setSameUser(false);
    t.writer.write({ apiKey: KEY, model: MODEL });
    await t.writer.idle();
    expect(t.server.log()).toEqual([]);
    expect(t.errors[0]).toMatchObject({ status: 401 });
  });
});
