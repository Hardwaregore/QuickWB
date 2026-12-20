/**
 * Talks to the Claude API from the browser: with the user's own API key
 * straight to Anthropic, or with an organization's shared keys through this
 * server's proxy (keysource.ts decides which and builds the SDK client).
 * Loaded lazily (dynamic import from session.ts) so the SDK is only fetched
 * when the Solve tool is first used. Owner: solve-api agent.
 *
 * REQUEST (official SDK, never raw fetch):
 *   const client = createAiClient(Anthropic, route)   // keysource.ts: own key -> new Anthropic({ apiKey, dangerouslyAllowBrowser: true });
 *                                                     // organization -> baseURL <page>/api/ai, placeholder key, proxy headers
 *   const stream = client.beta.messages.stream(buildSolveParams(capture, settings), { signal });
 *   stream.on('streamEvent', ...)   // content_block_start: 'thinking' -> onStage('thinking'), 'text' -> onStage('writing')
 *                                   // content_block_delta: 'thinking_delta' -> onThinking(delta)
 *   const message = await stream.finalMessage();
 * with buildSolveParams returning
 *   { model: settings.model, max_tokens: maxTokensFor(effort),
 *     betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default',   // not for Claude Haiku 5.5
 *     system: buildSystemPrompt(options, offer) + replyFormatPrompt(buildSolveSchema(offer, visuals)),
 *     thinking: { type: 'adaptive', display: 'summarized' },             // 'omitted' with "show thinking" off
 *     output_config: { effort },
 *     messages: [{ role: 'user', content: buildUserContent(capture, { annotate, model }) }] }
 *  - NO `output_config.format`: the answer's schema is too large for the API's
 *    structured outputs (every request was refused with "The compiled grammar
 *    is too large"), and that limit cannot be measured offline. The schema is
 *    in the system prompt instead, and the reply is read leniently
 *    (json.ts parseModelJson, then sanitizeSolveResult).
 *  - `offer` (SolveRequest.offer, else defaultOffer) decides whether the model is
 *    offered annotations / marks on the picture and LaTeX figures; what was not
 *    offered is dropped from the answer anyway (applyOptions). Picture positions
 *    are converted to pixels of the image as sent (toCapturePixels, vision.ts).
 *  - Adaptive thinking is what every offered model accepts (several reject
 *    anything else). No temperature / top_p / top_k (rejected by current
 *    models). No assistant prefill.
 *  - `fallbacks: 'default'` lets the API retry a policy decline on the model's
 *    default fallback inside the same call. Models without a server-side
 *    fallback (NO_FALLBACK_MODELS) are sent neither `fallbacks` nor its beta.
 *  - Streaming (not .create) because the reply can take a while.
 *  - The SDK's own retries (2, on connection errors / 408 / 409 / 429 / 5xx)
 *    are left on, so nothing here retries.
 *
 * RESPONSE: parseSolveMessage. ERRORS: everything thrown is a SolveError
 * (toSolveError) with a short, user-presentable message; through the proxy the
 * proxy's refusals get their own wording (402 budget, 403 not allowed, 401 signed out).
 *
 * FIGURE REPAIR (requestFigureRepair): a figure that did not compile is sent
 * back once with pdflatex's error, for a corrected source (same model, low effort).
 */
import Anthropic, {
  APIConnectionError,
  APIConnectionTimeoutError,
  APIError,
  APIUserAbortError,
  AuthenticationError,
  InternalServerError,
  NotFoundError,
  PermissionDeniedError,
  RateLimitError,
  type ClientOptions,
} from '@anthropic-ai/sdk';
import type { BetaMessageStreamParams, BetaRawMessageStreamEvent } from '@anthropic-ai/sdk/resources/beta/messages';
import { createAiClient, keySourceOf, keySourceProblem, PROXY_API_KEY, type AiRoute, type KeySource } from './keysource';
import { parseModelJson } from './json';
import { buildSystemPrompt, buildUserContent, replyFormatPrompt } from './prompt';
import { buildSolveSchema, isEmptyResult, sanitizeSolveResult } from './schema';
import type {
  SolveCapture,
  SolveDrawing,
  SolveEffort,
  SolveErrorKind,
  SolveOffer,
  SolveOptions,
  SolveResult,
  SolveSettings,
  SolveStage,
} from './types';
import { SolveError, solveOptions } from './types';
import { modelImageSize, toSentPixels } from './vision';

export const SOLVE_MAX_TOKENS = 32000;

/**
 * max_tokens covers thinking and the answer, so the two highest efforts get
 * more room (every offered model takes 128K; the reply is streamed).
 */
export function maxTokensFor(effort: SolveEffort): number {
  if (effort === 'max') return 128000;
  return effort === 'xhigh' ? 64000 : SOLVE_MAX_TOKENS;
}

/** The body of the streaming request, in the SDK's own type for `client.beta.messages.stream`. */
export type SolveParams = BetaMessageStreamParams;

/** The part of the SDK's BetaMessageStream that requestSolve uses. */
export interface SolveStream {
  on(event: 'streamEvent', listener: (event: BetaRawMessageStreamEvent) => void): unknown;
  finalMessage(): Promise<SolveMessage>;
}

/** The part of the SDK client that requestSolve uses. */
export interface SolveClient {
  stream(params: SolveParams, options: { signal?: AbortSignal }): SolveStream;
}

/**
 * Makes the client for one request; the default is the real SDK, tests pass a
 * fake. `apiKey` is the user's own key, or PROXY_API_KEY when `route` goes
 * through the server's proxy; `route` is absent only for old callers (= own key).
 */
export type SolveClientFactory = (apiKey: string, route?: AiRoute) => SolveClient;

/** What parseSolveMessage reads of an API message (the SDK's BetaMessage fits). */
export interface SolveMessage {
  readonly stop_reason?: string | null;
  readonly content?: readonly { readonly type: string; readonly text?: string }[];
}

export interface SolveRequest {
  readonly capture: SolveCapture;
  readonly settings: SolveSettings;
  /** Aborting rejects with SolveError('aborted'). */
  readonly signal?: AbortSignal;
  /** Called with 'sending' before the request and with later stages as the reply streams (each stage at most once, in order). */
  readonly onStage?: (stage: SolveStage) => void;
  /** Called with each piece of the thinking summary as it streams (only when settings.showThinking is not off). */
  readonly onThinking?: (delta: string) => void;
  /** What the model is offered beyond the basics. Default: defaultOffer(capture, settings) (no figures). */
  readonly offer?: SolveOffer;
  /** The board the solve is for (told to the proxy with an organization's keys), or null. */
  readonly boardId?: string | null;
}

/**
 * The offer of a request that does not say: annotating as the settings say when
 * there is a picture to write on, no figures (that needs a LaTeX renderer, which
 * only the session knows about).
 */
export function defaultOffer(capture: SolveCapture, settings: SolveSettings): SolveOffer {
  return { annotate: solveOptions(settings).annotate && capture.imageBase64 !== '', figures: false };
}

/** An offer as far as this request can use it: nothing to write on without a picture, no figures without visuals. */
function usableOffer(offer: SolveOffer, capture: SolveCapture, options: SolveOptions): SolveOffer {
  return {
    annotate: offer.annotate && capture.imageBase64 !== '' && capture.width > 0 && capture.height > 0,
    figures: offer.figures && options.visuals,
  };
}

/**
 * The real client: the official SDK, from the browser (keysource.ts
 * createAiClient: straight to Anthropic with the own key, or to the server's
 * proxy). `overrides` exist for tests (a fake `fetch`, no retries).
 */
export function sdkClientFactory(overrides: ClientOptions = {}): SolveClientFactory {
  return (apiKey, route) => {
    const client = createAiClient(Anthropic, route ?? { source: { kind: 'own', apiKey }, tool: 'solve' }, overrides);
    return { stream: (params, options) => client.beta.messages.stream(params, options) };
  };
}

/** The key the factory is given for `source`: never the user's own key on the way to the proxy. */
export function factoryKey(source: KeySource): string {
  return source.kind === 'own' ? source.apiKey : PROXY_API_KEY;
}

/** The message when no key source is usable (keysource.ts says why when an organization went away). */
export function noKeyMessage(settings: SolveSettings): string {
  return keySourceProblem(settings) ?? MESSAGES.noKey;
}

/** Offered models that have no server-side fallback: the API guide says not to send them the parameter. */
const NO_FALLBACK_MODELS: ReadonlySet<string> = new Set(['claude-haiku-5-5']);

/** The fallback beta and parameter, for the models that have a server-side fallback. */
function fallbackFor(model: string): Pick<SolveParams, 'betas' | 'fallbacks'> {
  return NO_FALLBACK_MODELS.has(model) ? {} : { betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' };
}

/**
 * The request body (see the file comment). Exported for tests. The schema and
 * the prompt offer annotations, picture drawings and figures only as `offer`
 * allows (defaultOffer when absent).
 */
export function buildSolveParams(capture: SolveCapture, settings: SolveSettings, offer?: SolveOffer): SolveParams {
  const options = solveOptions(settings);
  const offered = usableOffer(offer ?? defaultOffer(capture, settings), capture, options);
  return {
    model: settings.model,
    max_tokens: maxTokensFor(options.effort),
    ...fallbackFor(settings.model),
    system: `${buildSystemPrompt(options, offered)}\n\n${replyFormatPrompt(buildSolveSchema(offered, options.visuals))}`,
    // The raw reasoning is never sent; 'summarized' streams a readable summary of it for the side panel.
    thinking: { type: 'adaptive', display: options.showThinking ? 'summarized' : 'omitted' },
    // No `format`: see the file comment.
    output_config: { effort: options.effort },
    messages: [{ role: 'user', content: buildUserContent(capture, { annotate: offered.annotate, model: settings.model }) }],
  };
}

const INVALID_MESSAGE = 'The model did not return a usable answer. Try again.';

/**
 * The sanitized result in `text`, or null when it holds nothing to show. A
 * reply that is plain prose (no object at all: the model answered in words)
 * is shown as one step rather than thrown away.
 */
function resultFromText(text: string): SolveResult | null {
  let parsed = parseModelJson(text);
  if (parsed === undefined && !text.includes('{')) parsed = { steps: [{ title: '', text, math: '' }] };
  if (parsed === undefined) return null;
  const result = sanitizeSolveResult(parsed);
  return isEmptyResult(result) ? null : result;
}

/**
 * Turn a finished API message into a SolveResult.
 *  - stop_reason 'refusal'    -> SolveError('refusal', "The model declined to answer this one.")
 *  - stop_reason 'max_tokens' -> SolveError('truncated', "The answer was too long and got cut off. Try highlighting a smaller part.")
 *  - otherwise concatenate the text of every content block of type 'text'
 *    (other block types -- thinking, fallback -- are ignored), read it as JSON
 *    (json.ts: lenient), sanitizeSolveResult; no JSON or an empty result (isEmptyResult)
 *    -> SolveError('invalid', "The model did not return a usable answer. Try again.")
 *  - when a server-side fallback switched models mid-answer (a 'fallback'
 *    block between text blocks) the stream keeps the declined model's partial
 *    text; if the concatenation is unusable, the text after the last
 *    'fallback' block is tried on its own.
 */
export function parseSolveMessage(message: SolveMessage): SolveResult {
  if (message.stop_reason === 'refusal') throw new SolveError('refusal', 'The model declined to answer this one.');
  if (message.stop_reason === 'max_tokens') {
    throw new SolveError('truncated', 'The answer was too long and got cut off. Try highlighting a smaller part.');
  }
  const blocks = message.content ?? [];
  const textOf = (from: number) =>
    blocks
      .slice(from)
      .map((block) => (block.type === 'text' && typeof block.text === 'string' ? block.text : ''))
      .join('');
  const lastSwitch = blocks.map((block) => block.type).lastIndexOf('fallback');
  const result = resultFromText(textOf(0)) ?? (lastSwitch >= 0 ? resultFromText(textOf(lastSwitch + 1)) : null);
  if (!result) throw new SolveError('invalid', INVALID_MESSAGE);
  return result;
}

const MESSAGES = {
  aborted: 'Solve cancelled.',
  auth: 'The API key was rejected. Check it in Solve settings.',
  rate_limit: 'Rate limit reached. Wait a moment and try again.',
  timeout: 'The request timed out. Try again.',
  network: 'Could not reach the Claude API. Check your connection.',
  overloaded: 'The Claude API is busy right now. Try again shortly.',
  not_found: 'That model is not available for this API key.',
  noKey: 'Add your Claude API key in Solve settings.',
} as const;

/** Through the server's proxy (an organization's shared keys). */
const POOLED = {
  signedOut: 'Your session has ended. Sign in again to use the organization’s shared keys.',
  refused: 'Your organization does not let you use its shared keys for this: the tool is turned off, or you are no longer a member.',
  budget: 'The organization’s shared budget is used up for now. Try again later, or choose your own key in the AI settings of your account.',
  network: 'Could not reach the QuickWB server. Check your connection.',
  not_found: 'That model is not available with the organization’s shared keys.',
} as const;

/**
 * An APIError without an HTTP status is an `error` event that arrived inside
 * an already open (200) stream; its typed `type` field says what happened.
 */
function fromStreamedError(err: APIError): [SolveErrorKind, string] | null {
  switch (err.type) {
    case 'overloaded_error':
    case 'api_error':
      return ['overloaded', MESSAGES.overloaded];
    case 'rate_limit_error':
      return ['rate_limit', MESSAGES.rate_limit];
    case 'timeout_error':
      return ['network', MESSAGES.timeout];
    case 'authentication_error':
    case 'permission_error':
      return ['auth', MESSAGES.auth];
    case 'not_found_error':
      return ['api', MESSAGES.not_found];
    default:
      return null;
  }
}

/** "The Claude API returned an error (<status>): <the API's message, first line, <= 200 chars>". */
function describeApiError(err: APIError): string {
  const status = typeof err.status === 'number' ? ` (${err.status})` : '';
  // `apiMessage` is the API's own text; `message` is the SDK's rendering of it, which leads with the status.
  let detail = (err.apiMessage ?? err.message.replace(/^\d{3} /, '')).split('\n', 1)[0].trim();
  if (detail.length > 200) detail = `${detail.slice(0, 199).trimEnd()}…`;
  return `The Claude API returned an error${status}${detail ? `: ${detail}` : '.'}`;
}

/**
 * The proxy's own refusals (protocol-ai.ts) and what reads differently on the
 * way through the server; null = as with the own key.
 */
function classifyPooled(err: unknown): [SolveErrorKind, string] | null {
  if (err instanceof APIUserAbortError || err instanceof APIConnectionTimeoutError) return null;
  if (err instanceof APIConnectionError) return ['network', POOLED.network];
  if (err instanceof AuthenticationError) return ['auth', POOLED.signedOut];
  if (err instanceof PermissionDeniedError) return ['auth', POOLED.refused];
  if (err instanceof NotFoundError) return ['api', POOLED.not_found];
  if (err instanceof APIError) {
    if (err.status === 402 || (err.status === undefined && err.type === 'billing_error')) return ['budget', POOLED.budget];
    if (err.status === undefined && err.type === 'permission_error') return ['auth', POOLED.refused];
  }
  return null;
}

function classify(err: unknown, via: KeySource['kind']): [SolveErrorKind, string] {
  const pooled = via === 'org' ? classifyPooled(err) : null;
  if (pooled) return pooled;
  if (err instanceof APIUserAbortError) return ['aborted', MESSAGES.aborted];
  if (err instanceof AuthenticationError || err instanceof PermissionDeniedError) return ['auth', MESSAGES.auth];
  if (err instanceof RateLimitError) return ['rate_limit', MESSAGES.rate_limit];
  if (err instanceof APIConnectionTimeoutError) return ['network', MESSAGES.timeout];
  if (err instanceof APIConnectionError) return ['network', MESSAGES.network];
  if (err instanceof InternalServerError) return ['overloaded', MESSAGES.overloaded];
  if (err instanceof NotFoundError) return ['api', MESSAGES.not_found];
  if (err instanceof APIError) return (err.status === undefined ? fromStreamedError(err) : null) ?? ['api', describeApiError(err)];
  // fetch / DOM report an abort as an error NAMED 'AbortError' (a DOMException in browsers).
  if (err instanceof Error && err.name === 'AbortError') return ['aborted', MESSAGES.aborted];
  return ['api', 'Something went wrong while solving.'];
}

/**
 * Map anything thrown by the SDK to a SolveError, using the SDK's typed error
 * classes (never string matching on messages), most specific first:
 *   anything when signal.aborted              -> 'aborted'    "Solve cancelled." (the user cancelled: whatever else went
 *                                                             wrong at that moment is no longer of interest)
 *   a SolveError                              -> itself
 *   APIUserAbortError                         -> 'aborted'    "Solve cancelled."
 *   AuthenticationError / PermissionDeniedError -> 'auth'     "The API key was rejected. Check it in Solve settings."
 *   RateLimitError                            -> 'rate_limit' "Rate limit reached. Wait a moment and try again."
 *   APIConnectionTimeoutError                 -> 'network'    "The request timed out. Try again."
 *   APIConnectionError                        -> 'network'    "Could not reach the Claude API. Check your connection."
 *   InternalServerError (status >= 500, incl. 529 overloaded) -> 'overloaded' "The Claude API is busy right now. Try again shortly."
 *   NotFoundError                             -> 'api'        "That model is not available for this API key."
 *   an APIError without a status (an error event inside an open stream) -> by its typed `type`:
 *     overloaded_error / api_error -> 'overloaded', rate_limit_error -> 'rate_limit', timeout_error -> 'network',
 *     authentication_error / permission_error -> 'auth', not_found_error -> 'api' (messages as above)
 *   any other APIError                        -> 'api'        "The Claude API returned an error (<status>): <its message, first line, <= 200 chars>"
 *   an AbortError DOMException                -> 'aborted'    "Solve cancelled."
 *   anything else                             -> 'api'        "Something went wrong while solving."
 * With `via` 'org' (the server's proxy, an organization's keys) first:
 *   APIConnectionError (not a timeout)        -> 'network'    "Could not reach the QuickWB server. ..."
 *   AuthenticationError (401: the session)    -> 'auth'       "Your session has ended. Sign in again ..."
 *   PermissionDeniedError (403: tool off / not a member) -> 'auth' "Your organization does not let you use its shared keys for this ..."
 *   402 / a streamed billing_error            -> 'budget'     "The organization’s shared budget is used up for now. ..."
 *   NotFoundError                             -> 'api'        "That model is not available with the organization’s shared keys."
 *   then as above (429 'rate_limit', 5xx 'overloaded', other statuses with the API's message).
 * The original error is kept as `cause`.
 */
export function toSolveError(err: unknown, signal?: AbortSignal, via: KeySource['kind'] = 'own'): SolveError {
  if (err instanceof SolveError && (err.kind === 'aborted' || !signal?.aborted)) return err;
  const [kind, message] = signal?.aborted ? (['aborted', MESSAGES.aborted] as const) : classify(err, via);
  return new SolveError(kind, message, { cause: err });
}

/**
 * What the user turned off, or the request did not offer, is left out even when
 * the model sends it anyway: graphs, diagrams, sketches and figures without
 * visuals; annotations and marks on the picture without `offer.annotate`;
 * figures without `offer.figures`. With "show work" off the steps go, unless
 * they are all there is (an explanation, "there is no question here").
 */
export function applyOptions(result: SolveResult, options: SolveOptions, offer: SolveOffer): SolveResult {
  const keep = (d: SolveDrawing): boolean => (d.frame === 'picture' ? offer.annotate : options.visuals);
  const shown: SolveResult = {
    ...result,
    annotations: offer.annotate ? result.annotations : [],
    edits: offer.annotate ? result.edits : [],
    drawings: result.drawings.filter(keep),
    graphs: options.visuals ? result.graphs : [],
    diagrams: options.visuals ? result.diagrams : [],
    figures: options.visuals && offer.figures ? result.figures : [],
  };
  if (options.showWork) return shown;
  const replied =
    shown.answer !== '' ||
    shown.annotations.length > 0 ||
    shown.edits.length > 0 ||
    shown.drawings.length > 0 ||
    shown.graphs.length > 0 ||
    shown.diagrams.length > 0 ||
    shown.figures.length > 0;
  return replied ? { ...shown, steps: [] } : shown;
}

/**
 * Picture positions of `result` (pixels of the image as `model` saw it) as
 * pixels of the image as sent (capture.width x capture.height), clamped into it
 * (vision.ts). Without a picture there is nothing to map: they are dropped.
 */
export function toCapturePixels(result: SolveResult, capture: SolveCapture, model: string): SolveResult {
  const sent = { width: capture.width, height: capture.height };
  if (!(sent.width > 0 && sent.height > 0) || capture.imageBase64 === '') {
    return { ...result, annotations: [], edits: [], drawings: result.drawings.filter((d) => d.frame !== 'picture') };
  }
  const seen = modelImageSize(sent.width, sent.height, model);
  const map = (x: number, y: number) => toSentPixels({ x, y }, seen, sent);
  return {
    ...result,
    edits: result.edits.map((e) => {
      const p = map(e.left, e.top);
      const q = map(e.right, e.bottom);
      // A move is a distance, not a position: scaled, never clamped into the picture.
      return { ...e, left: p.x, top: p.y, right: q.x, bottom: q.y, dx: (e.dx * sent.width) / seen.width, dy: (e.dy * sent.height) / seen.height };
    }),
    annotations: result.annotations.map((a) => {
      const p = map(a.left, a.top);
      const q = map(a.right, a.bottom);
      return { ...a, left: p.x, top: p.y, right: q.x, bottom: q.y };
    }),
    drawings: result.drawings.map((d) => {
      if (d.frame !== 'picture') return d;
      const points: number[] = [];
      for (let i = 0; i + 1 < d.points.length; i += 2) {
        const p = map(d.points[i], d.points[i + 1]);
        points.push(p.x, p.y);
      }
      return { ...d, points };
    }),
  };
}

const STAGE_ORDER: readonly SolveStage[] = ['sending', 'thinking', 'writing'];

/**
 * Run one solve request. Rejects only with SolveError. No usable key source
 * (keysource.ts: no own key, and no organization's keys) rejects with
 * SolveError('auth', "Add your Claude API key in Solve settings.", or why the
 * organization's keys are gone) without touching the network, as does an
 * already aborted signal (with 'aborted'). `createClient` exists for tests;
 * the default is the official SDK.
 */
export async function requestSolve(req: SolveRequest, createClient: SolveClientFactory = sdkClientFactory()): Promise<SolveResult> {
  const { capture, settings, signal, onStage, onThinking } = req;
  const options = solveOptions(settings);
  const source = keySourceOf(settings);
  if (!source) throw new SolveError('auth', noKeyMessage(settings));
  const route: AiRoute = { source, tool: 'solve', boardId: req.boardId ?? null };

  let reached = -1;
  let settled = false;
  const report = (stage: SolveStage) => {
    const rank = STAGE_ORDER.indexOf(stage);
    if (settled || rank <= reached) return;
    reached = rank;
    try {
      onStage?.(stage);
    } catch {
      // A failing progress callback must not take the request down with it.
    }
  };

  try {
    if (signal?.aborted) throw new SolveError('aborted', MESSAGES.aborted);
    report('sending');
    // The request offers what the session offers (LaTeX figures, writing on the picture), exactly as the answer is read below.
    const stream = createClient(factoryKey(source), route).stream(buildSolveParams(capture, settings, req.offer), { signal });
    let thought = false;
    let newBlock = false;
    const think = (delta: string) => {
      if (settled || !options.showThinking || delta === '') return;
      try {
        // A later thinking block (after a fallback, say) starts its own paragraph.
        onThinking?.(thought && newBlock ? `\n\n${delta}` : delta);
      } catch {
        // As above: a display problem is not a failed request.
      }
      thought = true;
      newBlock = false;
    };
    stream.on('streamEvent', (event) => {
      if (event.type === 'content_block_delta') {
        if (event.delta?.type === 'thinking_delta') think(event.delta.thinking);
        return;
      }
      if (event.type !== 'content_block_start') return;
      const type = event.content_block.type;
      if (type === 'thinking') newBlock = true;
      if (type === 'thinking' || type === 'redacted_thinking') report('thinking');
      else if (type === 'text') report('writing');
    });
    const message = await stream.finalMessage();
    if (signal?.aborted) throw new SolveError('aborted', MESSAGES.aborted);
    const offered = usableOffer(req.offer ?? defaultOffer(capture, settings), capture, options);
    const result = toCapturePixels(applyOptions(parseSolveMessage(message), options, offered), capture, settings.model);
    // Everything there was may have been something this request did not offer.
    if (isEmptyResult(result)) throw new SolveError('invalid', INVALID_MESSAGE);
    return result;
  } catch (err) {
    throw toSolveError(err, signal, source.kind);
  } finally {
    settled = true;
  }
}

// ------------------------------------------------------------ figure repair

export interface FigureRepairRequest {
  /** The LaTeX that failed (SolveFigure.tikz). */
  readonly source: string;
  /** What pdflatex said (the first lines of the error). */
  readonly error: string;
  readonly settings: SolveSettings;
  readonly signal?: AbortSignal;
  /** The board it is for (told to the proxy), or null. */
  readonly boardId?: string | null;
}

/** Longest error text sent back to the model. */
export const REPAIR_ERROR_MAX_CHARS = 2000;

export const REPAIR_SYSTEM_PROMPT = `You repair LaTeX figures for QuickWB, a whiteboard app. A figure is either the body of a document, which is placed in a standalone document with tikz, pgfplots, amsmath, amssymb and circuitikz loaded, or a complete document starting with \\documentclass{standalone} (needed for other packages or TikZ libraries). It is compiled with pdflatex, without external files or shell commands. You get one figure that failed to compile and the error pdflatex gave. Return the corrected figure in "tikz": the same picture, changed only as far as needed to compile. If it cannot be repaired, return a simpler figure that shows the same thing.`;

/** The schema of the repair answer: the corrected source only. */
export const REPAIR_SCHEMA = {
  type: 'object',
  description: 'The repaired figure.',
  properties: {
    tikz: { type: 'string', description: 'The corrected LaTeX: a document body, or a complete document starting with \\documentclass{standalone}.' },
  },
  required: ['tikz'],
  additionalProperties: false,
} as const;

/** The repair request body: one figure and its error, at low effort, with the same model and fallback as the solve. */
export function buildRepairParams(req: FigureRepairRequest): SolveParams {
  const error = req.error.trim().slice(0, REPAIR_ERROR_MAX_CHARS).replace(/\p{Cs}$/u, '');
  return {
    model: req.settings.model,
    max_tokens: SOLVE_MAX_TOKENS,
    ...fallbackFor(req.settings.model),
    system: REPAIR_SYSTEM_PROMPT,
    thinking: { type: 'adaptive', display: 'omitted' },
    output_config: { effort: 'low', format: { type: 'json_schema', schema: REPAIR_SCHEMA } },
    messages: [
      {
        role: 'user',
        content: [{ type: 'text', text: `This figure failed to compile.\n\n<figure>\n${req.source}\n</figure>\n\n<error>\n${error || '(no message)'}\n</error>` }],
      },
    ],
  };
}

/**
 * Ask the model once to repair a figure that did not compile; resolves with the
 * corrected LaTeX (sanitized like a figure of a solve). Rejects only with
 * SolveError ('invalid' when the answer holds no usable figure).
 */
export async function requestFigureRepair(req: FigureRepairRequest, createClient: SolveClientFactory = sdkClientFactory()): Promise<string> {
  const source = keySourceOf(req.settings);
  if (!source) throw new SolveError('auth', noKeyMessage(req.settings));
  // The repair belongs to the figures: an organization that turned them off refuses it too.
  const route: AiRoute = { source, tool: 'figures', boardId: req.boardId ?? null };
  const { signal } = req;
  try {
    if (signal?.aborted) throw new SolveError('aborted', MESSAGES.aborted);
    const message = await createClient(factoryKey(source), route).stream(buildRepairParams(req), { signal }).finalMessage();
    if (signal?.aborted) throw new SolveError('aborted', MESSAGES.aborted);
    if (message.stop_reason === 'refusal' || message.stop_reason === 'max_tokens') throw new SolveError('invalid', INVALID_MESSAGE);
    const blocks = message.content ?? [];
    const lastSwitch = blocks.map((block) => block.type).lastIndexOf('fallback');
    for (const from of lastSwitch >= 0 ? [0, lastSwitch + 1] : [0]) {
      const text = blocks
        .slice(from)
        .map((block) => (block.type === 'text' && typeof block.text === 'string' ? block.text : ''))
        .join('');
      const parsed = parseModelJson(text);
      if (parsed === undefined) continue;
      // The same rules as a figure of a solve (schema.ts).
      const [figure] = sanitizeSolveResult({ figures: [{ title: '', tikz: (parsed as { tikz?: unknown } | null)?.tikz }] }).figures;
      if (figure) return figure.tikz;
    }
    throw new SolveError('invalid', INVALID_MESSAGE);
  } catch (err) {
    throw toSolveError(err, signal, source.kind);
  }
}
