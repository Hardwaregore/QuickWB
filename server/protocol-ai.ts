/**
 * Wire contract of pooled API keys, the AI proxy and LaTeX figures (see
 * protocol.ts for the conventions).
 *
 * POOLED KEYS. Any active member of an organization may share a Claude API
 * key with it. The key is stored encrypted under the organization's key and is
 * never sent to a browser again: requests that use it go through the proxy
 * below. Its owner sets how much each member may spend with it per day, week
 * and month, and can turn single members off. What a member can spend is the
 * sum of what every shared key grants them ("the pool").
 *
 *   GET    /api/orgs/:id/keys                 -> { keys: PooledKey[], pool: PoolStatus } (active members)
 *   POST   /api/orgs/:id/keys   { label, apiKey, limits: SpendLimits } -> 201 PooledKey
 *   PATCH  /api/orgs/:id/keys/:keyId { label?, apiKey?, limits?, enabled? } -> PooledKey (the key's owner)
 *   DELETE /api/orgs/:id/keys/:keyId          -> 204 (the key's owner, or an org admin)
 *   GET    /api/orgs/:id/keys/:keyId/grants   -> { grants: KeyGrant[] }  (the key's owner): one per active member
 *   PUT    /api/orgs/:id/keys/:keyId/grants/:userId { enabled: boolean, limits: SpendLimits | null }
 *                                             -> KeyGrant (the key's owner; limits null = the key's defaults)
 *   GET    /api/ai/pool?org=<orgId>           -> PoolStatus (the caller's pool in that organization)
 *
 * A key's default limits must all be numbers (no "unlimited" by default: an
 * org admin can add members, and the key is somebody else's money); only a
 * per-member grant may have null limits. A key whose owner leaves the
 * organization, is removed from it or deletes their account is deleted; a
 * banned owner's keys are disabled. A grant the key's owner switched off or
 * gave its own limits outlives the member's leaving or removal (it applies to
 * active members only), so being invited again restores it, never the
 * defaults. Every id inside a path is looked up under its parent
 * (protocol-sharing.ts).
 *
 * THE PROXY.
 *   POST   /api/ai/v1/messages[?beta=true]    the Claude Messages API.
 *     Needs a session (not an access token), AI_ORG_HEADER (the organization
 *     whose pool pays) and AI_TOOL_HEADER (an AiTool). AI_BOARD_HEADER names
 *     the board it is for, when there is one (a board the caller cannot open
 *     is refused like a missing membership).
 *
 *     The body is NOT passed through: the server parses it, keeps only the
 *     fields in AI_REQUEST_FIELDS, and sends its own serialization, so what it
 *     checks is what the API sees. Refused: a model outside AI_MODELS,
 *     max_tokens above AI_MAX_TOKENS, any tool that is not a plain client tool
 *     (no server tools such as web search or code execution), any image that
 *     is not base64 PNG, JPEG or WebP (the bytes being the type named) whose
 *     size can be read from its header,
 *     any document that is not plain text (no PDFs, files or URLs), and every
 *     field not on the list (so no mcp_servers, container, service_tier,
 *     speed, ...). Of `anthropic-beta` only the values in AI_BETAS go on. The
 *     upstream URL comes from server configuration only.
 *
 *     Admission: the worst case (the size of the body sent as input tokens,
 *     images by their pixels, + max_tokens as output, at the model's dearest
 *     prices, for every fallback attempt) is reserved against the caller's
 *     limits on the chosen key in the same transaction that checks them, so
 *     parallel requests cannot overspend. At most AI_MAX_PARALLEL requests per
 *     user run at once (one whose browser went away no longer counts).
 *
 *     The reply is streamed back unchanged (JSON or text/event-stream) while
 *     the server follows its `usage`. A browser that goes away does not stop
 *     the upstream request: the reply is read to the end unseen (within time
 *     limits). When it ends, however it ends, the reservation is replaced by
 *     the real cost: the final usage, priced by the model the reply names; at
 *     least the reservation itself if the reply ended without its final usage
 *     or named none. A reservation left by a server that stopped mid-request
 *     is booked at what it reserved (the reply may have been billed in full).
 *
 *     Refused before anything is sent upstream, with an Anthropic-shaped body
 *     { type: 'error', error: { type, message } } so that the SDK reports it:
 *       403 'permission_error'       the tool is off for the caller (organization policy), or not a member
 *       402 'billing_error'          no key in the pool has budget left for this request
 *       400 'invalid_request_error'  anything refused above, body too large or not JSON
 *       429 'rate_limit_error'       too many requests at once
 *     Upstream errors are passed through with their status (and cost nothing
 *     unless they carry usage).
 *
 * Spending is counted over rolling windows: the last 24 hours, 7 days and 30
 * days. Costs are in millionths of a US dollar ("micros"), limits in cents.
 *
 * LATEX FIGURES.
 *   POST   /api/latex   LatexRequest          -> application/pdf (one or more pages)
 *     Needs a session or an access token. 503 'latex_unavailable' when the
 *     server has no pdflatex or cannot run it safely (SessionInfo.features.latex),
 *     422 'latex_error' (message = TeX's error line and the source line it
 *     names, at most LATEX_ERROR_MAX characters, never raw log text),
 *     400 'invalid' (a command from LATEX_FORBIDDEN, or \documentclass),
 *     413 'too_large', 429 'rate_limited', 408 'latex_timeout'.
 *     The source is the BODY of a document only; the server supplies the
 *     preamble. pdflatex runs with shell escape off, file access confined to
 *     a private temporary directory, a clean environment, time, memory and
 *     output limits, and never as root.
 */
import type { AiTool, PublicUser } from './protocol.ts';

export const AI_ORG_HEADER = 'x-quickwb-org';
export const AI_TOOL_HEADER = 'x-quickwb-tool';
export const AI_BOARD_HEADER = 'x-quickwb-board';
export const KEY_LABEL_MAX = 60;
export const API_KEY_MAX = 300;
export const MAX_KEYS_PER_ORG = 50;
/** Largest request body the proxy forwards (bytes): a board capture is a few MB of base64. */
export const AI_MAX_BODY_BYTES = 24 * 1024 * 1024;
/** Largest max_tokens the proxy accepts. */
export const AI_MAX_TOKENS = 128_000;
/** Proxy requests one user may have running at once. */
export const AI_MAX_PARALLEL = 2;
/** The top-level request fields the proxy forwards; a request with any other is refused. */
export const AI_REQUEST_FIELDS: readonly string[] = [
  'model',
  'messages',
  'system',
  'max_tokens',
  'stream',
  'stop_sequences',
  'thinking',
  'tools',
  'tool_choice',
  'output_config',
  'metadata',
  'fallbacks',
];
/** The `anthropic-beta` values the proxy forwards. */
export const AI_BETAS: readonly string[] = ['server-side-fallback-2026-07-01'];
/** Longest 'latex_error' message. */
export const LATEX_ERROR_MAX = 400;
/** Commands a LaTeX source may not contain (matched as written, after the backslash). */
export const LATEX_FORBIDDEN: readonly string[] = [
  'documentclass',
  'input',
  'include',
  'includeonly',
  'openin',
  'openout',
  'read',
  'write',
  'immediate',
  'write18',
  'catcode',
  'csname',
  'pdfximage',
  'pdfobj',
  'pdffiledump',
  'pdfshellescape',
  'includegraphics',
  'includepdf',
  'verbatiminput',
  'lstinputlisting',
  'usepackage',
  'RequirePackage',
  'directlua',
  'special',
];
/** TikZ libraries and pgfplots libraries a source may load with \\usetikzlibrary / \\usepgfplotslibrary (the server checks the names). */
export const LATEX_TIKZ_LIBRARIES: readonly string[] = [
  'arrows.meta',
  'angles',
  'quotes',
  'calc',
  'positioning',
  'shapes.geometric',
  'shapes.misc',
  'shapes.multipart',
  'decorations.pathmorphing',
  'decorations.pathreplacing',
  'decorations.markings',
  'patterns',
  'intersections',
  'through',
  'backgrounds',
  'fit',
  'matrix',
  'trees',
  'automata',
  'circuits.logic.US',
  'circuits.ee.IEC',
  '3d',
  'perspective',
  'fillbetween',
  'polar',
  'statistics',
  'dateplot',
  'groupplots',
];
/** Largest LaTeX source (UTF-8 bytes) and largest PDF returned. */
export const LATEX_MAX_SOURCE_BYTES = 64 * 1024;
export const LATEX_MAX_PDF_BYTES = 8 * 1024 * 1024;

/**
 * The models the proxy accepts, with their prices in US dollars per million
 * tokens (cacheWrite = a five-minute cache write; a one-hour one is billed at
 * twice `input`).
 */
export interface ModelPrice {
  readonly input: number;
  readonly output: number;
  readonly cacheRead: number;
  readonly cacheWrite: number;
  /**
   * Prices that apply instead when the prompt (input + cache read + cache
   * write tokens of one attempt) is above `threshold` tokens. The worst case
   * is always reserved at these.
   */
  readonly longPrompt?: { readonly threshold: number; readonly price: ModelPrice };
}
export const AI_MODELS: Readonly<Record<string, ModelPrice>> = {
  'claude-fable-5-2': { input: 8, output: 40, cacheRead: 0.2, cacheWrite: 10 },
  'claude-opus-5-5': { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 },
  'claude-sonnet-5-5': { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 },
  'claude-haiku-5-5': {
    input: 0.1,
    output: 0.5,
    cacheRead: 0.01,
    cacheWrite: 0.125,
    longPrompt: { threshold: 100_000, price: { input: 0.5, output: 2.5, cacheRead: 0.05, cacheWrite: 0.625 } },
  },
};

/** Cents per rolling day / week / month; null = no limit for that window. */
export interface SpendLimits {
  readonly dailyCents: number | null;
  readonly weeklyCents: number | null;
  readonly monthlyCents: number | null;
}

/** Micros spent in each rolling window. */
export interface Spend {
  readonly day: number;
  readonly week: number;
  readonly month: number;
}

export interface PooledKey {
  readonly id: string;
  readonly label: string;
  readonly owner: PublicUser;
  readonly mine: boolean;
  readonly enabled: boolean;
  /** The last four characters of the key, for telling keys apart. */
  readonly hint: string;
  /** What each member may spend with it unless they have their own grant. */
  readonly limits: SpendLimits;
  /** The caller's own grant and spending on this key. */
  readonly you: KeyGrantState;
  /** Everyone's spending on it (the key's owner only, else null). */
  readonly total: Spend | null;
  readonly createdAt: number;
}

export interface KeyGrantState {
  readonly enabled: boolean;
  /** The limits that apply (the grant's own, or the key's defaults). */
  readonly limits: SpendLimits;
  readonly spent: Spend;
}

export interface KeyGrant extends KeyGrantState {
  readonly user: PublicUser;
  /** True when `limits` are this member's own rather than the key's defaults. */
  readonly custom: boolean;
}

/** What the caller can still spend in an organization, over all its keys. */
export interface PoolStatus {
  readonly orgId: string;
  /** Keys that grant the caller anything at all. */
  readonly keys: number;
  /** Sum of the limits (null = at least one key has no limit for that window). */
  readonly limits: SpendLimits;
  readonly spent: Spend;
  /** True when a request would be accepted right now. */
  readonly available: boolean;
  /** AI tools the organization lets the caller use. */
  readonly tools: readonly AiTool[];
}

export interface LatexRequest {
  /**
   * The body of a document (what goes between \begin{document} and
   * \end{document}), typically one tikzpicture. The server wraps it in the
   * `standalone` class with tikz, pgfplots (compat 1.18), amsmath, amssymb,
   * circuitikz, tikz-3dplot and chemfig loaded. \usetikzlibrary{...} and
   * \usepgfplotslibrary{...} lines with names from LATEX_TIKZ_LIBRARIES may
   * come first in the source; the server moves them into the preamble.
   */
  readonly source: string;
}
