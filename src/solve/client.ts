/**
 * Talks to the Claude API from the browser with the user's own API key.
 * Loaded lazily (dynamic import from session.ts) so the SDK is only fetched
 * when the Solve tool is first used. Owner: solve-api agent.
 *
 * REQUEST (official SDK, never raw fetch):
 *   const client = new Anthropic({ apiKey, dangerouslyAllowBrowser: true });
 *   const stream = client.beta.messages.stream(buildSolveParams(capture, settings), { signal });
 *   stream.on('streamEvent', ...)   // content_block_start: 'thinking' -> onStage('thinking'), 'text' -> onStage('writing')
 *   const message = await stream.finalMessage();
 * with buildSolveParams returning
 *   { model: settings.model, max_tokens: SOLVE_MAX_TOKENS,
 *     betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default',
 *     system: SOLVE_SYSTEM_PROMPT,
 *     output_config: { effort: 'high', format: { type: 'json_schema', schema: SOLVE_RESULT_SCHEMA } },
 *     messages: [{ role: 'user', content: buildUserContent(capture) }] }
 *  - No `thinking` parameter: every offered model thinks adaptively by default
 *    and several reject other settings. No temperature / top_p / top_k
 *    (rejected by current models). No assistant prefill.
 *  - `fallbacks: 'default'` lets the API retry a policy decline on the model's
 *    default fallback inside the same call.
 *  - Streaming (not .create) because the reply can take a while.
 *
 * RESPONSE: parseSolveMessage. ERRORS: everything thrown is a SolveError
 * (toSolveError) with a short, user-presentable message.
 */
import type { SolveCapture, SolveResult, SolveSettings, SolveStage } from './types';
import { SolveError } from './types';

export const SOLVE_MAX_TOKENS = 32000;

export interface SolveRequest {
  readonly capture: SolveCapture;
  readonly settings: SolveSettings;
  /** Aborting rejects with SolveError('aborted'). */
  readonly signal?: AbortSignal;
  /** Called with 'sending' before the request and with later stages as the reply streams (each stage at most once, in order). */
  readonly onStage?: (stage: SolveStage) => void;
}

/** The request body (see the file comment). Exported for tests. */
export function buildSolveParams(capture: SolveCapture, settings: SolveSettings): Record<string, unknown> {
  throw new Error(`not implemented: buildSolveParams(${capture.width}, ${settings.model})`);
}

/**
 * Turn a finished API message into a SolveResult.
 *  - stop_reason 'refusal'    -> SolveError('refusal', "The model declined to answer this one.")
 *  - stop_reason 'max_tokens' -> SolveError('truncated', "The answer was too long and got cut off. Try highlighting a smaller part.")
 *  - otherwise concatenate the text of every content block of type 'text'
 *    (other block types -- thinking, fallback -- are ignored), JSON.parse it,
 *    sanitizeSolveResult; unparseable JSON or an empty result (isEmptyResult)
 *    -> SolveError('invalid', "The model did not return a usable answer. Try again.")
 */
export function parseSolveMessage(message: {
  readonly stop_reason?: string | null;
  readonly content?: readonly { readonly type: string; readonly text?: string }[];
}): SolveResult {
  throw new Error(`not implemented: parseSolveMessage(${message.stop_reason})`);
}

/**
 * Map anything thrown by the SDK to a SolveError, using the SDK's typed error
 * classes (never string matching on messages), most specific first:
 *   APIUserAbortError                         -> 'aborted'    "Solve cancelled."
 *   AuthenticationError / PermissionDeniedError -> 'auth'     "The API key was rejected. Check it in Solve settings."
 *   RateLimitError                            -> 'rate_limit' "Rate limit reached. Wait a moment and try again."
 *   APIConnectionTimeoutError                 -> 'network'    "The request timed out. Try again."
 *   APIConnectionError                        -> 'network'    "Could not reach the Claude API. Check your connection."
 *   InternalServerError (status >= 500, incl. 529 overloaded) -> 'overloaded' "The Claude API is busy right now. Try again shortly."
 *   NotFoundError                             -> 'api'        "That model is not available for this API key."
 *   any other APIError                        -> 'api'        "The Claude API returned an error (<status>): <its message, first line, <= 200 chars>"
 *   a SolveError                              -> itself
 *   an AbortError DOMException / anything when signal.aborted -> 'aborted'
 *   anything else                             -> 'api'        "Something went wrong while solving."
 * The original error is kept as `cause`.
 */
export function toSolveError(err: unknown, signal?: AbortSignal): SolveError {
  throw new Error(`not implemented: toSolveError(${String(err)}, ${signal?.aborted})`);
}

/**
 * Run one solve request. Rejects only with SolveError. An empty API key
 * rejects with SolveError('auth', "Add your Claude API key in Solve settings.")
 * without touching the network.
 */
export async function requestSolve(req: SolveRequest): Promise<SolveResult> {
  throw new Error(`not implemented: requestSolve(${req.settings.model})`);
}
