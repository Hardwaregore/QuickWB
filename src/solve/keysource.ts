/**
 * Whose key pays for an AI request, and the Anthropic SDK client that sends
 * it. Solve (client.ts) and handwriting (handwriting.ts) both go through
 * createAiClient(). Owner: solve wiring task.
 *
 * KEY SOURCE (SolveSettings.keySource = AccountSettings.keySource):
 *  - own (absent or 'own'): the user's own `apiKey`, sent from this browser
 *    straight to api.anthropic.com, exactly as before organizations existed.
 *  - 'org:<id>': that organization's shared keys. The SDK talks to this
 *    QuickWB server's proxy (protocol-ai.ts THE PROXY): baseURL
 *    <document.baseURI>/api/ai, to which the SDK appends /v1/messages (the
 *    proxy also takes ?beta=true); CSRF_HEADER, AI_ORG_HEADER, AI_TOOL_HEADER and, for a
 *    board, AI_BOARD_HEADER. The session cookie is what authenticates. No
 *    key goes there at all: the SDK is given a placeholder (so that it looks
 *    for no other credential) and its Authorization / X-Api-Key headers are
 *    removed, because the server takes any `Authorization: Bearer` for an
 *    access token, which the proxy refuses. No own key is needed.
 *
 * WHEN THE ORGANIZATION GOES AWAY: checkKeySource() (run when a board opens)
 * asks the server whether the chosen organization still grants the user any
 * key. If not (they left it, or no key grants them anything any more) the
 * source falls back to the user's own key when there is one, else to none, and
 * it returns a sentence that says so. Until it has answered, or when it could
 * not ask, the organization is taken as usable: the proxy's own refusals then
 * say what is wrong (client.ts toSolveError).
 *
 * TOOLS: with an organization's keys, what that organization turned off for
 * the user (PoolStatus.tools) is off on every board, because an organization's
 * switches cover its boards and its pooled keys. boardAi() puts that together
 * with the board's own aiOff (BoardRecord.aiOff) for main.ts.
 *
 * DOM-free and SDK-free at run time: the SDK class is passed in by client.ts,
 * which is loaded lazily, so the main bundle stays without the SDK.
 */
import type Anthropic from '@anthropic-ai/sdk';
import type { ClientOptions } from '@anthropic-ai/sdk';
import { AI_TOOLS, CSRF_HEADER, type AiTool } from '../../server/protocol';
import { AI_BOARD_HEADER, AI_ORG_HEADER, AI_TOOL_HEADER, type PoolStatus } from '../../server/protocol-ai';
import type { OrgSummary } from '../../server/protocol-sharing';
import { loadSolveSettings, sanitizeKeySource } from './settings';
import type { SolveSettings } from './types';

/** Whose key pays: the user's own, or an organization's pooled keys. */
export type KeySource = { readonly kind: 'own'; readonly apiKey: string } | { readonly kind: 'org'; readonly orgId: string };

/** The SDK's API key for proxy requests: never sent (clientOptionsFor removes the auth headers); the server adds a pooled key. */
export const PROXY_API_KEY = 'quickwb-proxy';

export const KEY_SOURCE_MSG = {
  gone: 'You are no longer a member of the organization whose shared keys you chose. Choose another key in the AI settings of your account.',
  nokeys: 'The organization you chose has no shared keys for you any more. Choose another key in the AI settings of your account.',
  fallbackGone: 'You are no longer a member of the organization whose shared keys you chose, so your own key is used.',
  fallbackNokeys: 'The organization you chose has no shared keys for you any more, so your own key is used.',
} as const;

/** Why a tool is off when only the organization's pooled keys turn it off (the board's own aiOff keeps the caller's wording). */
const POOL_OFF: Readonly<Record<AiTool, string>> = {
  solve: 'Your organization has turned Solve off for its shared keys.',
  handwriting: 'Your organization has turned handwriting to LaTeX off for its shared keys.',
  annotate: 'Your organization has turned writing on the board off for its shared keys.',
  figures: 'Your organization has turned LaTeX figures off for its shared keys.',
};

// ------------------------------------------------------------ the source

/** The organization the settings name, or null for the user's own key. Unsanitized settings are fine. */
export function chosenOrg(settings: SolveSettings): string | null {
  const source = sanitizeKeySource((settings as { readonly keySource?: unknown }).keySource);
  return source ? source.slice(4) : null;
}

function ownKey(settings: SolveSettings): string {
  return typeof settings.apiKey === 'string' ? settings.apiKey.trim() : '';
}

type OrgSourceStatus = 'ok' | 'gone' | 'nokeys';

interface OrgSourceState {
  readonly status: OrgSourceStatus;
  /** The user's pool there, when it was read. */
  readonly pool: PoolStatus | null;
}

/** What checkKeySource found out, per organization, for this page. */
const orgStates = new Map<string, OrgSourceState>();

function statusOf(orgId: string): OrgSourceStatus {
  return orgStates.get(orgId)?.status ?? 'ok';
}

/** For tests and for code that knows better: what is known of an organization's keys (null forgets it). */
export function noteOrgSource(orgId: string, state: OrgSourceState | null): void {
  if (state) orgStates.set(orgId, state);
  else orgStates.delete(orgId);
}

export function forgetOrgSources(): void {
  orgStates.clear();
}

/**
 * The key source a request uses now: the chosen organization unless it is
 * known to be unusable, then the user's own key; null when there is none.
 */
export function keySourceOf(settings: SolveSettings): KeySource | null {
  const orgId = chosenOrg(settings);
  if (orgId !== null && statusOf(orgId) === 'ok') return { kind: 'org', orgId };
  const apiKey = ownKey(settings);
  return apiKey === '' ? null : { kind: 'own', apiKey };
}

/** When keySourceOf is null because the chosen organization went away: why (else null, and the caller says "add a key"). */
export function keySourceProblem(settings: SolveSettings): string | null {
  const orgId = chosenOrg(settings);
  if (orgId === null || ownKey(settings) !== '') return null;
  const status = statusOf(orgId);
  return status === 'gone' ? KEY_SOURCE_MSG.gone : status === 'nokeys' ? KEY_SOURCE_MSG.nokeys : null;
}

/** When the chosen organization went away and the user's own key stands in: a sentence saying so. */
export function fallbackNotice(settings: SolveSettings): string | null {
  const orgId = chosenOrg(settings);
  if (orgId === null || ownKey(settings) === '') return null;
  const status = statusOf(orgId);
  return status === 'gone' ? KEY_SOURCE_MSG.fallbackGone : status === 'nokeys' ? KEY_SOURCE_MSG.fallbackNokeys : null;
}

/** The part of the account API checkKeySource uses. */
export interface KeySourceApi {
  readonly orgs: { list(): Promise<readonly OrgSummary[]> };
  readonly keys: { pool(orgId: string): Promise<PoolStatus> };
}

/**
 * Ask the server whether the organization the settings name still grants the
 * user a key, and remember the answer (keySourceOf, poolDisabledTools).
 * Resolves with a sentence for the user when the source had to change (see
 * the file comment), else null. Never rejects: when the server cannot be
 * asked, nothing is changed.
 */
export async function checkKeySource(api: KeySourceApi, settings: SolveSettings): Promise<string | null> {
  const orgId = chosenOrg(settings);
  if (orgId === null) return null;
  let state: OrgSourceState;
  try {
    const orgs = await api.orgs.list();
    if (!orgs.some((org) => org.id === orgId && org.status === 'active')) state = { status: 'gone', pool: null };
    else {
      const pool = await api.keys.pool(orgId);
      state = { status: pool.keys > 0 ? 'ok' : 'nokeys', pool };
    }
  } catch (err) {
    const status = (err as { readonly status?: unknown } | null)?.status;
    // Not a member (any more). Anything else (offline, a busy server) tells nothing.
    if (status === 403 || status === 404) state = { status: 'gone', pool: null };
    else return null;
  }
  orgStates.set(orgId, state);
  return keySourceProblem(settings) ?? fallbackNotice(settings);
}

/** The AI tools the chosen organization turned off for the user's use of its keys ([] with the own key, or before the pool was read). */
export function poolDisabledTools(settings: SolveSettings): AiTool[] {
  const source = keySourceOf(settings);
  if (source?.kind !== 'org') return [];
  const pool = orgStates.get(source.orgId)?.pool;
  return pool ? AI_TOOLS.filter((tool) => !pool.tools.includes(tool)) : [];
}

/** "$1.20 left today." for a pool: what the user can still spend today (rounded down). */
export function poolLeftToday(pool: PoolStatus): string {
  if (!pool.available) return 'Nothing left to spend for now.';
  const daily = pool.limits.dailyCents;
  if (daily === null) return 'No daily limit.';
  const leftCents = Math.max(0, Math.floor(daily - pool.spent.day / 10_000));
  return `$${(leftCents / 100).toFixed(2)} left today.`;
}

// ------------------------------------------------------------ one board

/** What the Solve and handwriting sessions need to know about the board they run on (main.ts). */
export interface BoardAi {
  /** The board's aiOff plus what the chosen organization's keys do not allow; read at every run. */
  disabledTools(): readonly AiTool[];
  /** Why `tool` is off, when the board's own wording does not fit (it is off for the pooled keys only); else null. */
  offReason(tool: AiTool): string | null;
  /** POST /api/latex, only when signed in and the server can compile; absent = no figures offered. */
  readonly renderLatex?: (source: string) => Promise<Blob>;
}

export function boardAi(o: {
  /** BoardRecord.aiOff ([] for a personal or a local board). */
  readonly aiOff?: readonly AiTool[];
  /** api.latex, when signed in and SessionInfo.features.latex. */
  readonly latex?: ((source: string) => Promise<Blob>) | null;
  /** Default: the current Solve settings. */
  readonly settings?: () => SolveSettings;
}): BoardAi {
  const aiOff = o.aiOff ?? [];
  const settings = o.settings ?? loadSolveSettings;
  const ai: BoardAi = {
    disabledTools: () => {
      const pooled = poolDisabledTools(settings());
      return AI_TOOLS.filter((tool) => aiOff.includes(tool) || pooled.includes(tool));
    },
    offReason: (tool) => (!aiOff.includes(tool) && poolDisabledTools(settings()).includes(tool) ? POOL_OFF[tool] : null),
  };
  return o.latex ? { ...ai, renderLatex: o.latex } : ai;
}

// ------------------------------------------------------------ the client

/** One request's way to the API: whose key, for which tool, on which board. */
export interface AiRoute {
  readonly source: KeySource;
  readonly tool: AiTool;
  /** The board the request is for (sent to the proxy), or null. */
  readonly boardId?: string | null;
}

/** Absolute URL of the server's proxy for the SDK: `api/ai` resolved against the page, like every other API call (api-wire.ts). */
export function proxyBaseURL(base?: string): string {
  const from = base ?? globalThis.document?.baseURI ?? globalThis.location?.href;
  if (!from) throw new Error('There is no page address to reach the server from.');
  return new URL('api/ai', from).href;
}

/** The SDK options of a route (see the file comment). `base` is the page address (default document.baseURI). */
export function clientOptionsFor(route: AiRoute, base?: string): ClientOptions {
  // The key is the user's own and goes from their browser to the API and nowhere else, which is what this flag asks us to confirm.
  if (route.source.kind === 'own') return { apiKey: route.source.apiKey, dangerouslyAllowBrowser: true };
  const headers: Record<string, string | null> = {
    [CSRF_HEADER]: '1',
    [AI_ORG_HEADER]: route.source.orgId,
    [AI_TOOL_HEADER]: route.tool,
    // null removes what the SDK would add for its key: a Bearer header is an access token to the server.
    authorization: null,
    'x-api-key': null,
  };
  if (route.boardId) headers[AI_BOARD_HEADER] = route.boardId;
  return {
    // A credential given in code: the SDK then reads no environment variable, profile or file for one.
    apiKey: PROXY_API_KEY,
    authToken: null,
    baseURL: proxyBaseURL(base),
    // Same-origin: the browser is not given any key here; the flag only lets the SDK run in a page.
    dangerouslyAllowBrowser: true,
    defaultHeaders: headers,
  };
}

export type AnthropicClass = new (options: ClientOptions) => Anthropic;

/**
 * The SDK client for one request. `Sdk` is the Anthropic class (client.ts
 * passes it, so this module never loads the SDK); `overrides` are for tests
 * (a fake fetch, no retries) and never win over what the route needs.
 */
export function createAiClient(Sdk: AnthropicClass, route: AiRoute, overrides: ClientOptions = {}, base?: string): Anthropic {
  const options = clientOptionsFor(route, base);
  type Headers = Record<string, string | null> | undefined;
  const headers = { ...(overrides.defaultHeaders as Headers), ...(options.defaultHeaders as Headers) };
  return new Sdk({ ...overrides, ...options, defaultHeaders: headers });
}
