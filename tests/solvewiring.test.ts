/**
 * The wiring of Solve's new capabilities (solve/keysource.ts and its callers),
 * with fakes only (a fake fetch under the real SDK, the FakeServer, fake
 * session deps): never the network, never a real key.
 *  - the shared SDK factory in its two modes (URL, headers, no key on the way to the proxy)
 *  - the key source setting: sanitized, stored in the browser and in the account, surviving a reload
 *  - availability: an organization's keys need no own key; a gone organization falls back
 *  - the proxy's errors in plain words
 *  - aiOff and an organization's switched-off tools reaching both sessions, with their reasons
 *  - api.latex as the session's renderLatex (its ApiFailure drives the one repair)
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AiTool } from '../server/protocol';
import type { PoolStatus } from '../server/protocol-ai';
import { DEFAULT_ORG_POLICY } from '../server/protocol-sharing';
import { ApiFailure } from '../src/account/api';
import { loadBoard } from '../src/account/load';
import { createSettingsWriter } from '../src/account/settingswriter';
import type { App, ToastKind } from '../src/app';
import { createPath, defaultPrefs } from '../src/core/elements';
import { Store } from '../src/core/store';
import type { ImageElement, Rect } from '../src/core/types';
import {
  buildSolveParams,
  requestFigureRepair,
  requestSolve,
  sdkClientFactory,
  type SolveClientFactory,
  type SolveMessage,
  type SolveRequest,
} from '../src/solve/client';
import { HandwritingSession, MSG as HANDWRITING_MSG, requestHandwriting, unavailableReason } from '../src/solve/handwriting';
import {
  boardAi,
  checkKeySource,
  clientOptionsFor,
  fallbackNotice,
  forgetOrgSources,
  KEY_SOURCE_MSG,
  keySourceOf,
  keySourceProblem,
  noteOrgSource,
  poolDisabledTools,
  poolLeftToday,
  PROXY_API_KEY,
  proxyBaseURL,
  type AiRoute,
} from '../src/solve/keysource';
import { SOLVE_OFF_NOTE, SolveSession, type SolveDeps } from '../src/solve/session';
import { sanitizeSolveSettings } from '../src/solve/settings';
import { ThinkingLog } from '../src/solve/thinking';
import type { SolveCapture, SolveResult, SolveSettings } from '../src/solve/types';
import { FakeServer } from './accounthelpers';
import { rect } from './helpers';

const OWN_KEY = 'sk-ant-test-own-key-0123456789';
const MODEL = 'claude-opus-5-5';
const OWN: SolveSettings = { apiKey: OWN_KEY, model: MODEL };
/** An organization's keys, and an own key that must never travel with them. */
const ORG: SolveSettings = { apiKey: OWN_KEY, model: MODEL, keySource: 'org:o1' };
const ORG_ONLY: SolveSettings = { apiKey: '', model: MODEL, keySource: 'org:o1' };
const PAGE = 'https://wb.test/app/';

const CAPTURE: SolveCapture = {
  imageBase64: 'AAAA',
  mediaType: 'image/png',
  width: 416,
  height: 216,
  typedText: ['2 + 2'],
  worldRect: { x: -4, y: -4, w: 208, h: 108 },
};
const REGION: Rect = { x: 0, y: 0, w: 200, h: 100 };
const ANSWER_JSON = JSON.stringify({ problem: '2 + 2', steps: [], answer: '4', annotations: [], edits: [], drawings: [], graphs: [], diagrams: [], figures: [] });

function pool(patch: Partial<PoolStatus> = {}): PoolStatus {
  return {
    orgId: 'o1',
    keys: 1,
    limits: { dailyCents: 500, weeklyCents: null, monthlyCents: null },
    spent: { day: 1_200_000, week: 0, month: 0 },
    available: true,
    tools: ['solve', 'handwriting', 'annotate', 'figures'],
    ...patch,
  };
}

beforeEach(() => {
  forgetOrgSources();
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  forgetOrgSources();
});

// ------------------------------------------------------------------ the SDK, faked at fetch

type StreamedEvent = { type: string } & Record<string, unknown>;
const sse = (events: StreamedEvent[]) => events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join('');

function streamedText(text: string): Response {
  const message = { id: 'msg_1', type: 'message', role: 'assistant', model: MODEL, content: [], stop_reason: null, stop_sequence: null };
  const body = sse([
    { type: 'message_start', message: { ...message, usage: { input_tokens: 10, output_tokens: 1 } } },
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 5 } },
    { type: 'message_stop' },
  ]);
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

const jsonError = (status: number, type: string, message: string) =>
  new Response(JSON.stringify({ type: 'error', error: { type, message } }), { status, headers: { 'content-type': 'application/json' } });

type FetchArgs = [input: string | URL | Request, init?: RequestInit];

function viaSdk(respond: (...args: FetchArgs) => Response | Promise<Response>) {
  const fetch = vi.fn(async (...args: FetchArgs) => respond(...args));
  return { fetch, factory: sdkClientFactory({ fetch, maxRetries: 0 }) };
}

/** URL, headers and body of the one request the SDK sent. */
function sent(fetch: ReturnType<typeof viaSdk>['fetch']) {
  expect(fetch).toHaveBeenCalledTimes(1);
  const [url, init] = fetch.mock.calls[0];
  return { url: new URL(String(url)), headers: new Headers(init?.headers), body: String(init?.body), init };
}

async function errorOf(run: () => Promise<unknown>): Promise<{ kind: string; message: string }> {
  try {
    await run();
  } catch (err) {
    return err as { kind: string; message: string };
  }
  throw new Error('expected a rejection');
}

describe('the shared SDK factory', () => {
  beforeEach(() => {
    // The page the app runs on (no DOM in these tests).
    vi.stubGlobal('document', { baseURI: PAGE });
  });

  it('own key: straight to the Claude API, exactly as before', async () => {
    const { fetch, factory } = viaSdk(() => streamedText(ANSWER_JSON));
    await expect(requestSolve({ capture: CAPTURE, settings: OWN }, factory)).resolves.toMatchObject({ answer: '4' });
    const { url, headers } = sent(fetch);
    expect(`${url.origin}${url.pathname}`).toBe('https://api.anthropic.com/v1/messages');
    expect(headers.get('authorization')).toBe(`Bearer ${OWN_KEY}`);
    expect(headers.get('x-quickwb-org')).toBeNull();
    expect(headers.get('x-quickwb')).toBeNull();
  });

  it('an organization: the server’s proxy, its headers, and no key at all', async () => {
    const { fetch, factory } = viaSdk(() => streamedText(ANSWER_JSON));
    await expect(requestSolve({ capture: CAPTURE, settings: ORG, boardId: 'b1' }, factory)).resolves.toMatchObject({ answer: '4' });
    const { url, headers, body, init } = sent(fetch);
    // <page>/api/ai + the SDK's /v1/messages (the proxy also takes ?beta=true, which this SDK generation does not add).
    expect(`${url.origin}${url.pathname}`).toBe('https://wb.test/app/api/ai/v1/messages');
    expect(['', '?beta=true']).toContain(url.search);
    expect(init?.method?.toUpperCase()).toBe('POST');
    expect(headers.get('x-quickwb')).toBe('1');
    expect(headers.get('x-quickwb-org')).toBe('o1');
    expect(headers.get('x-quickwb-tool')).toBe('solve');
    expect(headers.get('x-quickwb-board')).toBe('b1');
    // A Bearer header would be taken for an access token, which the proxy refuses; and no key belongs there.
    expect(headers.get('authorization')).toBeNull();
    expect(headers.get('x-api-key')).toBeNull();
    const everything = `${url.href} ${[...headers.entries()].join(' ')} ${body}`;
    expect(everything).not.toContain(OWN_KEY);
    expect(everything).not.toContain(PROXY_API_KEY);
    expect(everything).not.toContain('sk-ant');
    // The body is the same request as with the own key.
    const { betas: _betas, ...expected } = buildSolveParams(CAPTURE, ORG);
    expect(JSON.parse(body)).toEqual({ ...JSON.parse(JSON.stringify(expected)), stream: true });
  });

  it('leaves the board header out without a board, and names the tool of each caller', async () => {
    const solve = viaSdk(() => streamedText(ANSWER_JSON));
    await requestSolve({ capture: CAPTURE, settings: ORG_ONLY }, solve.factory);
    expect(sent(solve.fetch).headers.get('x-quickwb-board')).toBeNull();

    const hand = viaSdk(() => streamedText(JSON.stringify({ latex: 'x^2', confident: true })));
    const capture = { imageBase64: 'AAAA', mediaType: 'image/png' as const, width: 800, height: 240 };
    await expect(requestHandwriting({ capture, settings: ORG, boardId: 'b2' }, hand.factory)).resolves.toEqual({ latex: 'x^2', confident: true });
    const h = sent(hand.fetch);
    expect(h.url.pathname).toBe('/app/api/ai/v1/messages');
    expect([h.headers.get('x-quickwb-tool'), h.headers.get('x-quickwb-board'), h.headers.get('authorization')]).toEqual(['handwriting', 'b2', null]);
    expect(h.body).not.toContain(OWN_KEY);

    const repair = viaSdk(() => streamedText(JSON.stringify({ tikz: '\\begin{tikzpicture}\\end{tikzpicture}' })));
    await requestFigureRepair({ source: 'x', error: 'bad', settings: ORG, boardId: 'b3' }, repair.factory);
    expect(sent(repair.fetch).headers.get('x-quickwb-tool')).toBe('figures');
  });

  it('builds the proxy address from the page, whatever the page address looks like', () => {
    expect(proxyBaseURL('https://wb.test/app/')).toBe('https://wb.test/app/api/ai');
    expect(proxyBaseURL('https://wb.test/')).toBe('https://wb.test/api/ai');
    expect(proxyBaseURL('https://wb.test/app/index.html?x=1#board/b1')).toBe('https://wb.test/app/api/ai');
    expect(proxyBaseURL()).toBe('https://wb.test/app/api/ai');
    const own = clientOptionsFor({ source: { kind: 'own', apiKey: OWN_KEY }, tool: 'solve' });
    expect(own).toEqual({ apiKey: OWN_KEY, dangerouslyAllowBrowser: true });
  });

  it('gives a fake factory the placeholder, never the own key, for the proxy', async () => {
    const calls: [string, AiRoute | undefined][] = [];
    const factory: SolveClientFactory = (apiKey, route) => {
      calls.push([apiKey, route]);
      return { stream: () => ({ on: () => undefined, finalMessage: async (): Promise<SolveMessage> => ({ content: [{ type: 'text', text: ANSWER_JSON }] }) }) };
    };
    await requestSolve({ capture: CAPTURE, settings: ORG, boardId: 'b1' }, factory);
    await requestSolve({ capture: CAPTURE, settings: OWN }, factory);
    expect(calls).toEqual([
      [PROXY_API_KEY, { source: { kind: 'org', orgId: 'o1' }, tool: 'solve', boardId: 'b1' }],
      [OWN_KEY, { source: { kind: 'own', apiKey: OWN_KEY }, tool: 'solve', boardId: null }],
    ]);
  });
});

describe('the proxy’s errors in plain words', () => {
  beforeEach(() => {
    vi.stubGlobal('document', { baseURI: PAGE });
  });

  it('maps 402, 403, 401, 429 and upstream failures', async () => {
    const cases: [Response, string, string][] = [
      [jsonError(402, 'billing_error', 'no budget'), 'budget', 'The organization’s shared budget is used up for now. Try again later, or choose your own key in the AI settings of your account.'],
      [jsonError(403, 'permission_error', 'Your organization has turned this AI tool off.'), 'auth', 'Your organization does not let you use its shared keys for this: the tool is turned off, or you are no longer a member.'],
      [jsonError(401, 'authentication_error', 'Sign in first.'), 'auth', 'Your session has ended. Sign in again to use the organization’s shared keys.'],
      [jsonError(429, 'rate_limit_error', 'Too many AI requests at once.'), 'rate_limit', 'Rate limit reached. Wait a moment and try again.'],
      [jsonError(529, 'overloaded_error', 'Overloaded'), 'overloaded', 'The Claude API is busy right now. Try again shortly.'],
      [jsonError(400, 'invalid_request_error', 'The model is not allowed.'), 'api', 'The Claude API returned an error (400): The model is not allowed.'],
    ];
    for (const [response, kind, message] of cases) {
      const { factory } = viaSdk(() => response);
      expect(await errorOf(() => requestSolve({ capture: CAPTURE, settings: ORG }, factory))).toMatchObject({ kind, message });
    }
  });

  it('says the server is unreachable, not the Claude API', async () => {
    const { factory } = viaSdk(() => {
      throw new TypeError('Failed to fetch');
    });
    expect(await errorOf(() => requestSolve({ capture: CAPTURE, settings: ORG }, factory))).toMatchObject({
      kind: 'network',
      message: 'Could not reach the QuickWB server. Check your connection.',
    });
  });

  it('keeps the own key’s wording for the same statuses', async () => {
    const { factory } = viaSdk(() => jsonError(403, 'permission_error', 'no access'));
    expect(await errorOf(() => requestSolve({ capture: CAPTURE, settings: OWN }, factory))).toMatchObject({
      kind: 'auth',
      message: 'The API key was rejected. Check it in Solve settings.',
    });
    const billing = viaSdk(() => jsonError(402, 'billing_error', 'Add credits.'));
    expect(await errorOf(() => requestSolve({ capture: CAPTURE, settings: OWN }, billing.factory))).toMatchObject({ kind: 'api' });
  });

  it('handwriting gets the same mapping', async () => {
    const { factory } = viaSdk(() => jsonError(402, 'billing_error', 'no budget'));
    const capture = { imageBase64: 'AAAA', mediaType: 'image/png' as const, width: 800, height: 240 };
    expect(await errorOf(() => requestHandwriting({ capture, settings: ORG }, factory))).toMatchObject({ kind: 'budget' });
  });
});

// ------------------------------------------------------------------ settings

/** A fresh settings module and a localStorage. */
async function freshSettings(stored?: string) {
  vi.resetModules();
  const data = new Map<string, string>(stored ? [['quickwb.solve', stored]] : []);
  vi.stubGlobal('localStorage', {
    getItem: (k: string) => data.get(k) ?? null,
    setItem: (k: string, v: string) => data.set(k, v),
    removeItem: (k: string) => data.delete(k),
  });
  return { settings: await import('../src/solve/settings'), data };
}

describe('the key source setting', () => {
  it('keeps an organization, and reads everything else as the own key', () => {
    expect(sanitizeSolveSettings(ORG)).toEqual(ORG);
    for (const bad of ['own', 'org:', 'org:a b', 'org:o1/../x', 'o1', 5, null]) {
      expect(sanitizeSolveSettings({ ...OWN, keySource: bad })).toEqual(OWN);
    }
  });

  it('survives a reload in the browser', async () => {
    const first = await freshSettings();
    first.settings.saveSolveSettings({ ...OWN, keySource: 'org:o1' });
    expect(JSON.parse(first.data.get('quickwb.solve')!)).toMatchObject({ keySource: 'org:o1' });
    const again = await freshSettings(first.data.get('quickwb.solve'));
    expect(again.settings.loadSolveSettings().keySource).toBe('org:o1');
  });

  it('goes to the account and comes back from it, and switching back removes it', async () => {
    const server = new FakeServer();
    const { settings } = await freshSettings();
    const errors: unknown[] = [];
    const writer = createSettingsWriter({ put: (s) => server.api.putSettings(s), verifyUser: async () => true, onError: (e) => errors.push(e) });
    settings.useAccountSettings(null, (s) => writer.write(s));
    // The AI section saves the choice with whatever else is set.
    settings.saveSolveSettings({ ...settings.loadSolveSettings(), keySource: 'org:o1' });
    await writer.idle();
    expect(server.settings).toMatchObject({ apiKey: '', keySource: 'org:o1' });

    // A reload: the account's settings are read again.
    const reloaded = await freshSettings();
    reloaded.settings.useAccountSettings(await server.api.getSettings(), () => undefined);
    expect(reloaded.settings.loadSolveSettings()).toMatchObject({ keySource: 'org:o1' });

    settings.saveSolveSettings({ ...settings.loadSolveSettings(), keySource: 'own' });
    await writer.idle();
    expect(server.settings).not.toHaveProperty('keySource');
    expect(errors).toEqual([]);
  });

  it('keeps the stored choice when the settings could not be read, until one is made here', async () => {
    const server = new FakeServer();
    server.settings = { apiKey: OWN_KEY, model: MODEL, keySource: 'org:o1' };
    const { settings } = await freshSettings();
    const writer = createSettingsWriter({
      put: (s) => server.api.putSettings(s),
      verifyUser: async () => true,
      onError: () => undefined,
      stored: () => server.api.getSettings(),
    });
    settings.useAccountSettings(null, (s) => writer.write(s));
    // A switch flipped here: the stored key and key source stay.
    settings.saveSolveSettings({ ...settings.loadSolveSettings(), showWork: false });
    await writer.idle();
    expect(server.settings).toMatchObject({ apiKey: OWN_KEY, keySource: 'org:o1', showWork: false });
    // Chosen here: an organization, then the own key again.
    settings.saveSolveSettings({ ...settings.loadSolveSettings(), keySource: 'org:o2' });
    await writer.idle();
    expect(server.settings).toMatchObject({ keySource: 'org:o2' });
    settings.saveSolveSettings({ ...settings.loadSolveSettings(), keySource: 'own' });
    await writer.idle();
    expect(server.settings).toMatchObject({ apiKey: OWN_KEY });
    expect(server.settings).not.toHaveProperty('keySource');
  });
});

// ------------------------------------------------------------------ availability

interface Harness {
  readonly store: Store;
  readonly session: SolveSession;
  readonly toasts: [string, ToastKind?][];
  readonly requests: SolveRequest[];
}

function fakeApp(store: Store, toasts: [string, ToastKind?][]): App {
  return {
    store,
    tools: { isBusy: () => false, cancelGesture: () => false, pointerWorld: () => null },
    toast: (message: string, kind?: ToastKind) => {
      toasts.push(kind === undefined ? [message] : [message, kind]);
    },
    actions: {},
  } as unknown as App;
}

function solveHarness(opts: {
  settings: SolveSettings;
  answer?: SolveResult;
  deps?: Partial<SolveDeps>;
  offReason?: (tool: AiTool) => string | null;
}): Harness {
  const store = new Store();
  store.setViewport({ w: 1000, h: 800 });
  store.addElements([rect('q', 20, 20, 120, 40, '2 + 2')]);
  store.commit();
  const toasts: Harness['toasts'] = [];
  const requests: SolveRequest[] = [];
  const session = new SolveSession(fakeApp(store, toasts), {
    thinking: new ThinkingLog(),
    boardId: () => 'b1',
    offReason: opts.offReason,
    deps: {
      capture: async () => CAPTURE,
      request: async (req) => {
        requests.push(req);
        return opts.answer ?? (JSON.parse(ANSWER_JSON) as SolveResult);
      },
      loadSettings: () => opts.settings,
      measurePdf: async () => ({ width: 144, height: 108 }),
      repairFigure: async () => {
        throw new Error('no repair expected');
      },
      ...opts.deps,
    },
  });
  return { store, session, toasts, requests };
}

describe('availability', () => {
  it('an organization’s keys need no own key', async () => {
    expect(keySourceOf(ORG_ONLY)).toEqual({ kind: 'org', orgId: 'o1' });
    expect(keySourceOf(OWN)).toEqual({ kind: 'own', apiKey: OWN_KEY });
    expect(keySourceOf({ apiKey: '  ', model: MODEL })).toBeNull();
    const h = solveHarness({ settings: ORG_ONLY });
    await h.session.start(REGION);
    expect(h.requests).toHaveLength(1);
    expect(h.requests[0]).toMatchObject({ settings: ORG_ONLY, boardId: 'b1' });
    expect(h.toasts).toEqual([['Solved.']]);
    expect(unavailableReason(true, [], ORG_ONLY)).toBeNull();
  });

  it('falls back to the own key when the organization is gone, and says why when there is none', async () => {
    noteOrgSource('o1', { status: 'gone', pool: null });
    expect(keySourceOf(ORG)).toEqual({ kind: 'own', apiKey: OWN_KEY });
    expect(fallbackNotice(ORG)).toBe(KEY_SOURCE_MSG.fallbackGone);
    expect(keySourceOf(ORG_ONLY)).toBeNull();
    expect(keySourceProblem(ORG_ONLY)).toBe(KEY_SOURCE_MSG.gone);

    const h = solveHarness({ settings: ORG_ONLY });
    await h.session.start(REGION);
    expect(h.requests).toEqual([]);
    expect(h.toasts).toEqual([[KEY_SOURCE_MSG.gone, 'error']]);
    expect(unavailableReason(true, [], ORG_ONLY)).toBe(KEY_SOURCE_MSG.gone);
    expect(await errorOf(() => requestSolve({ capture: CAPTURE, settings: ORG_ONLY }))).toMatchObject({ kind: 'auth', message: KEY_SOURCE_MSG.gone });

    // With an own key the request is made with it.
    const keys: string[] = [];
    const factory: SolveClientFactory = (apiKey) => {
      keys.push(apiKey);
      return { stream: () => ({ on: () => undefined, finalMessage: async () => ({ content: [{ type: 'text', text: ANSWER_JSON }] }) }) };
    };
    await requestSolve({ capture: CAPTURE, settings: ORG }, factory);
    expect(keys).toEqual([OWN_KEY]);

    noteOrgSource('o1', { status: 'nokeys', pool: null });
    expect(keySourceProblem(ORG_ONLY)).toBe(KEY_SOURCE_MSG.nokeys);
    expect(fallbackNotice(ORG)).toBe(KEY_SOURCE_MSG.fallbackNokeys);
  });

  it('checks the chosen organization against the server', async () => {
    const server = new FakeServer();
    const org = server.addOrg({ id: 'o1', policy: { ...DEFAULT_ORG_POLICY, ai: { handwriting: false } } });
    // No key yet.
    await expect(checkKeySource(server.api, ORG_ONLY)).resolves.toBe(KEY_SOURCE_MSG.nokeys);
    await server.api.keys.add('o1', { label: 'Lab', apiKey: 'sk-ant-test-pool-0000', limits: { dailyCents: 100, weeklyCents: 500, monthlyCents: 1000 } });
    await expect(checkKeySource(server.api, ORG_ONLY)).resolves.toBeNull();
    expect(keySourceOf(ORG_ONLY)).toEqual({ kind: 'org', orgId: 'o1' });
    expect(poolDisabledTools(ORG_ONLY)).toEqual(['handwriting']);
    // The own key on its own is not covered by the organization's switches.
    expect(poolDisabledTools(OWN)).toEqual([]);

    // Left the organization.
    org.members.delete('u1');
    await expect(checkKeySource(server.api, ORG)).resolves.toBe(KEY_SOURCE_MSG.fallbackGone);
    expect(keySourceOf(ORG)).toEqual({ kind: 'own', apiKey: OWN_KEY });
    expect(poolDisabledTools(ORG)).toEqual([]);
    // Nothing to check for the own key; an unreachable server changes nothing.
    await expect(checkKeySource(server.api, OWN)).resolves.toBeNull();
    forgetOrgSources();
    server.fail('GET orgs', 'network');
    await expect(checkKeySource(server.api, ORG_ONLY)).resolves.toBeNull();
    expect(keySourceOf(ORG_ONLY)).toEqual({ kind: 'org', orgId: 'o1' });
  });

  it('tells what is left today in a pool', () => {
    expect(poolLeftToday(pool())).toBe('$3.80 left today.');
    expect(poolLeftToday(pool({ spent: { day: 9_000_000, week: 0, month: 0 } }))).toBe('$0.00 left today.');
    expect(poolLeftToday(pool({ limits: { dailyCents: null, weeklyCents: 100, monthlyCents: null } }))).toBe('No daily limit.');
    expect(poolLeftToday(pool({ available: false }))).toBe('Nothing left to spend for now.');
  });
});

// ------------------------------------------------------------------ disabled tools

describe('tools switched off', () => {
  it('carries BoardRecord.aiOff through loading a board', async () => {
    const server = new FakeServer();
    server.addBoard({ id: 'b1', aiOff: ['figures', 'handwriting'] });
    server.addBoard({ id: 'b2' });
    await expect(loadBoard(server.api, 'b1')).resolves.toMatchObject({ aiOff: ['handwriting', 'figures'] });
    await expect(loadBoard(server.api, 'b2')).resolves.toMatchObject({ aiOff: [] });
  });

  it('puts the board’s and the organization keys’ switches together, with a reason for the latter', () => {
    const local = boardAi({ settings: () => OWN });
    expect(local.disabledTools()).toEqual([]);
    expect(local.renderLatex).toBeUndefined();

    const onBoard = boardAi({ aiOff: ['annotate', 'solve'], settings: () => ORG });
    expect(onBoard.disabledTools()).toEqual(['solve', 'annotate']);
    // The board's wording is the sessions' own.
    expect(onBoard.offReason('solve')).toBeNull();

    noteOrgSource('o1', { status: 'ok', pool: pool({ tools: ['annotate', 'figures'] }) });
    const pooled = boardAi({ aiOff: ['annotate'], settings: () => ORG });
    expect(pooled.disabledTools()).toEqual(['solve', 'handwriting', 'annotate']);
    expect(pooled.offReason('solve')).toBe('Your organization has turned Solve off for its shared keys.');
    expect(pooled.offReason('annotate')).toBeNull();
    // The same user with their own key: only the board's.
    expect(boardAi({ aiOff: ['annotate'], settings: () => OWN }).disabledTools()).toEqual(['annotate']);
  });

  it('reaches the Solve session with its reason', async () => {
    const ai = boardAi({ aiOff: ['solve'], settings: () => OWN });
    const h = solveHarness({ settings: OWN, deps: { disabledTools: ai.disabledTools }, offReason: ai.offReason });
    await h.session.start(REGION);
    expect(h.toasts).toEqual([[SOLVE_OFF_NOTE]]);
    expect(h.requests).toEqual([]);

    noteOrgSource('o1', { status: 'ok', pool: pool({ tools: ['handwriting'] }) });
    const viaOrg = boardAi({ settings: () => ORG });
    const g = solveHarness({ settings: ORG, deps: { disabledTools: viaOrg.disabledTools }, offReason: viaOrg.offReason });
    await g.session.start(REGION);
    expect(g.toasts).toEqual([['Your organization has turned Solve off for its shared keys.']]);
  });

  it('keeps the model off the picture when annotate is off, or the setting is', async () => {
    const off = solveHarness({ settings: OWN, deps: { disabledTools: () => ['annotate'] } });
    await off.session.start(REGION);
    expect(off.requests[0].offer).toEqual({ annotate: false, figures: false });
    const setting = solveHarness({ settings: { ...OWN, annotate: false } });
    await setting.session.start(REGION);
    expect(setting.requests[0].offer).toEqual({ annotate: false, figures: false });
    const on = solveHarness({ settings: OWN });
    await on.session.start(REGION);
    expect(on.requests[0].offer).toEqual({ annotate: true, figures: false });
  });

  it('reaches the handwriting action with its reason', async () => {
    noteOrgSource('o1', { status: 'ok', pool: pool({ tools: ['solve'] }) });
    const viaOrg = boardAi({ settings: () => ORG });
    const store = new Store();
    const stroke = createPath(
      [
        { x: 0, y: 0 },
        { x: 10, y: 10 },
      ],
      { ...defaultPrefs(), strokeWidth: 2 },
      false,
    );
    store.addElements([stroke], { select: true });
    store.commit();
    const toasts: [string, ToastKind?][] = [];
    const request = vi.fn();
    const session = new HandwritingSession(fakeApp(store, toasts), {
      deps: { loadSettings: () => ORG, signedIn: () => true, request },
      disabledTools: viaOrg.disabledTools,
      offReason: viaOrg.offReason,
    });
    expect(session.unavailableReason()).toBe('Your organization has turned handwriting to LaTeX off for its shared keys.');
    // The board's own switch keeps the board's wording.
    const board = new HandwritingSession(fakeApp(store, toasts), { deps: { loadSettings: () => OWN, signedIn: () => true }, ...boardAiOpts(['handwriting']) });
    expect(board.unavailableReason()).toBe(HANDWRITING_MSG.off);
    await session.start();
    expect(request).not.toHaveBeenCalled();
    expect(toasts.at(-1)).toEqual(['Your organization has turned handwriting to LaTeX off for its shared keys.', 'error']);
  });
});

function boardAiOpts(aiOff: AiTool[]) {
  const ai = boardAi({ aiOff, settings: () => OWN });
  return { disabledTools: ai.disabledTools, offReason: ai.offReason };
}

// ------------------------------------------------------------------ figures

const TIKZ = '\\begin{tikzpicture}\\draw (0,0) -- (1,1);\\end{tikzpicture}';
const FAILING = '\\begin{tikzpicture}\\fail\\end{tikzpicture}';

function withFigure(tikz: string): SolveResult {
  return { ...(JSON.parse(ANSWER_JSON) as SolveResult), figures: [{ title: 'Sketch', tikz }] };
}

const images = (store: Store): ImageElement[] => store.elements.filter((e): e is ImageElement => e.type === 'image');

describe('LaTeX figures', () => {
  it('are not offered without a renderer (signed out, or the server cannot compile)', async () => {
    const ai = boardAi({ latex: null, settings: () => OWN });
    const h = solveHarness({ settings: OWN, deps: { disabledTools: ai.disabledTools, renderLatex: ai.renderLatex } });
    await h.session.start(REGION);
    expect(h.requests[0].offer).toMatchObject({ figures: false });
  });

  it('use api.latex: compiled into an image, and a compile error goes back for one repair', async () => {
    const server = new FakeServer();
    const ai = boardAi({ latex: (source) => server.api.latex(source), settings: () => OWN });
    const h = solveHarness({ settings: OWN, answer: withFigure(TIKZ), deps: { disabledTools: ai.disabledTools, renderLatex: ai.renderLatex } });
    await h.session.start(REGION);
    expect(h.requests[0].offer).toMatchObject({ figures: true });
    expect(server.latexSources).toEqual([TIKZ]);
    expect(images(h.store)).toHaveLength(1);
    expect(h.toasts).toEqual([['Solved.']]);

    // The ApiFailure of a 422 is what the session's repair rule reads.
    const failure = await server.api.latex(FAILING).catch((e: unknown) => e);
    expect(failure).toBeInstanceOf(ApiFailure);
    expect(failure).toMatchObject({ status: 422, code: 'latex_error', message: 'Undefined control sequence.' });

    const repairFigure = vi.fn(async () => TIKZ);
    const r = solveHarness({ settings: OWN, answer: withFigure(FAILING), deps: { disabledTools: ai.disabledTools, renderLatex: ai.renderLatex, repairFigure } });
    await r.session.start(REGION);
    expect(repairFigure).toHaveBeenCalledTimes(1);
    expect(repairFigure.mock.calls[0]).toEqual([expect.objectContaining({ source: FAILING, error: 'Undefined control sequence.', boardId: 'b1' })]);
    expect(images(r.store)).toHaveLength(1);
  });

  it('drop a figure without a repair when the server has no LaTeX', async () => {
    const server = new FakeServer();
    server.features = { latex: false };
    const repairFigure = vi.fn(async () => TIKZ);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const ai = boardAi({ latex: (source) => server.api.latex(source), settings: () => OWN });
    const h = solveHarness({ settings: OWN, answer: withFigure(TIKZ), deps: { disabledTools: ai.disabledTools, renderLatex: ai.renderLatex, repairFigure } });
    await h.session.start(REGION);
    expect(repairFigure).not.toHaveBeenCalled();
    expect(h.toasts).toEqual([['Solved. One figure could not be drawn.']]);
  });

  it('are not offered when the organization turned them off, on its board or for its keys', async () => {
    const latex = vi.fn(async () => new Blob(['%PDF-1.5'], { type: 'application/pdf' }));
    const onBoard = boardAi({ aiOff: ['figures'], latex, settings: () => OWN });
    const a = solveHarness({ settings: OWN, deps: { disabledTools: onBoard.disabledTools, renderLatex: onBoard.renderLatex } });
    await a.session.start(REGION);
    expect(a.requests[0].offer).toMatchObject({ figures: false });

    noteOrgSource('o1', { status: 'ok', pool: pool({ tools: ['solve'] }) });
    const viaOrg = boardAi({ latex, settings: () => ORG });
    const b = solveHarness({ settings: ORG, deps: { disabledTools: viaOrg.disabledTools, renderLatex: viaOrg.renderLatex } });
    await b.session.start(REGION);
    expect(b.requests[0].offer).toEqual({ annotate: false, figures: false });
    expect(latex).not.toHaveBeenCalled();
  });
});
