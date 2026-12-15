/**
 * Talks to the Claude API from the browser with the user's own API key.
 * Loaded lazily (dynamic import from session.ts) so the SDK is only fetched
 * when the Solve tool is first used. Owner: solve-api agent.
 *
 * REQUEST (official SDK, never raw fetch):
 *   const client = new Anthropic({ apiKey, dangerouslyAllowBrowser: true });
 *   const stream = client.beta.messages.stream(buildSolveParams(capture, settings), { signal });
 *   stream.on('streamEvent', ...)   // content_block_start: 'thinking' -> onStage('thinking'), 'text' -> onStage('writing')
 *                                   // content_block_delta: 'thinking_delta' -> onThinking(delta)
 *   const message = await stream.finalMessage();
 * with buildSolveParams returning
 *   { model: settings.model, max_tokens: maxTokensFor(effort),
 *     betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default',   // not for Claude Haiku 5.5
 *     system: buildSystemPrompt(options),
 *     thinking: { type: 'adaptive', display: 'summarized' },             // 'omitted' with "show thinking" off
 *     output_config: { effort, format: { type: 'json_schema', schema: SOLVE_RESULT_SCHEMA } },
 *     messages: [{ role: 'user', content: buildUserContent(capture) }] }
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
 * (toSolveError) with a short, user-presentable message.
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
import { buildSystemPrompt, buildUserContent } from './prompt';
import { isEmptyResult, sanitizeSolveResult, SOLVE_RESULT_SCHEMA } from './schema';
import type { SolveCapture, SolveEffort, SolveErrorKind, SolveOptions, SolveResult, SolveSettings, SolveStage } from './types';
import { SolveError, solveOptions } from './types';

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

/** Makes the client for one request; the default is the real SDK, tests pass a fake. */
export type SolveClientFactory = (apiKey: string) => SolveClient;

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
}

/**
 * The real client: the official SDK, used straight from the browser.
 * `overrides` exist for tests (a fake `fetch`, no retries).
 */
export function sdkClientFactory(overrides: ClientOptions = {}): SolveClientFactory {
  return (apiKey) => {
    // The key is the user's own and goes from their browser to the API and nowhere else, which is what this flag asks us to confirm.
    const client = new Anthropic({ ...overrides, apiKey, dangerouslyAllowBrowser: true });
    return { stream: (params, options) => client.beta.messages.stream(params, options) };
  };
}

/** Offered models that have no server-side fallback: the API guide says not to send them the parameter. */
const NO_FALLBACK_MODELS: ReadonlySet<string> = new Set(['claude-haiku-5-5']);

/** The request body (see the file comment). Exported for tests. */
export function buildSolveParams(capture: SolveCapture, settings: SolveSettings): SolveParams {
  const fallback: Pick<SolveParams, 'betas' | 'fallbacks'> = NO_FALLBACK_MODELS.has(settings.model)
    ? {}
    : { betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' };
  const options = solveOptions(settings);
  return {
    model: settings.model,
    max_tokens: maxTokensFor(options.effort),
    ...fallback,
    system: buildSystemPrompt(options),
    // The raw reasoning is never sent; 'summarized' streams a readable summary of it for the side panel.
    thinking: { type: 'adaptive', display: options.showThinking ? 'summarized' : 'omitted' },
    output_config: { effort: options.effort, format: { type: 'json_schema', schema: SOLVE_RESULT_SCHEMA } },
    messages: [{ role: 'user', content: buildUserContent(capture) }],
  };
}

const INVALID_MESSAGE = 'The model did not return a usable answer. Try again.';

/** The sanitized result in `text`, or null when it is not JSON or holds nothing to show. */
function resultFromText(text: string): SolveResult | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  const result = sanitizeSolveResult(parsed);
  return isEmptyResult(result) ? null : result;
}

/**
 * Turn a finished API message into a SolveResult.
 *  - stop_reason 'refusal'    -> SolveError('refusal', "The model declined to answer this one.")
 *  - stop_reason 'max_tokens' -> SolveError('truncated', "The answer was too long and got cut off. Try highlighting a smaller part.")
 *  - otherwise concatenate the text of every content block of type 'text'
 *    (other block types -- thinking, fallback -- are ignored), JSON.parse it,
 *    sanitizeSolveResult; unparseable JSON or an empty result (isEmptyResult)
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

function classify(err: unknown): [SolveErrorKind, string] {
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
 * The original error is kept as `cause`.
 */
export function toSolveError(err: unknown, signal?: AbortSignal): SolveError {
  if (err instanceof SolveError && (err.kind === 'aborted' || !signal?.aborted)) return err;
  const [kind, message] = signal?.aborted ? (['aborted', MESSAGES.aborted] as const) : classify(err);
  return new SolveError(kind, message, { cause: err });
}

/** What the user turned off is left out even when the model sends it anyway. */
function applyOptions(result: SolveResult, options: SolveOptions): SolveResult {
  const visuals = options.visuals ? result : { ...result, graphs: [], diagrams: [] };
  if (options.showWork) return visuals;
  // The solution stays when it is all there is (an explanation, "there is no question here").
  const replied = visuals.answer !== '' || visuals.graphs.length > 0 || visuals.diagrams.length > 0;
  return replied ? { ...visuals, solution: '' } : visuals;
}

const STAGE_ORDER: readonly SolveStage[] = ['sending', 'thinking', 'writing'];

/**
 * Run one solve request. Rejects only with SolveError. An empty API key
 * rejects with SolveError('auth', "Add your Claude API key in Solve settings.")
 * without touching the network, as does an already aborted signal (with
 * 'aborted'). `createClient` exists for tests; the default is the official SDK.
 */
export async function requestSolve(req: SolveRequest, createClient: SolveClientFactory = sdkClientFactory()): Promise<SolveResult> {
  const { capture, settings, signal, onStage, onThinking } = req;
  const options = solveOptions(settings);
  const apiKey = settings.apiKey.trim();
  if (apiKey === '') throw new SolveError('auth', 'Add your Claude API key in Solve settings.');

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
    const stream = createClient(apiKey).stream(buildSolveParams(capture, settings), { signal });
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
    return applyOptions(parseSolveMessage(message), options);
  } catch (err) {
    throw toSolveError(err, signal);
  } finally {
    settled = true;
  }
}
