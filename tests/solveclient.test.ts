import {
  APIConnectionError,
  APIConnectionTimeoutError,
  APIError,
  APIUserAbortError,
  AuthenticationError,
  BadRequestError,
  InternalServerError,
  NotFoundError,
  PermissionDeniedError,
  RateLimitError,
} from '@anthropic-ai/sdk';
import type { BetaRawMessageStreamEvent } from '@anthropic-ai/sdk/resources/beta/messages';
import { describe, expect, it, vi } from 'vitest';
import {
  buildSolveParams,
  parseSolveMessage,
  requestSolve,
  sdkClientFactory,
  SOLVE_MAX_TOKENS,
  toSolveError,
  type SolveClientFactory,
  type SolveMessage,
  type SolveParams,
} from '../src/solve/client';
import { ANNOTATE_PROMPT, buildSystemPrompt, REPLY_SCHEMA_HEADING, replyFormatPrompt, SOLVE_SYSTEM_PROMPT } from '../src/solve/prompt';
import { buildSolveSchema } from '../src/solve/schema';
import {
  SOLVE_LIMITS,
  SOLVE_MODELS,
  SolveError,
  type SolveCapture,
  type SolveErrorKind,
  type SolveSettings,
  type SolveStage,
} from '../src/solve/types';

const CAPTURE: SolveCapture = { imageBase64: 'iVBORw0KGgo=', mediaType: 'image/png', width: 640, height: 480, typedText: ['2x + 3 = 11'] };
const SETTINGS: SolveSettings = { apiKey: 'sk-ant-test-key', model: 'claude-opus-5-5' };
const ANSWER = {
  problem: 'Solve 2x + 3 = 11',
  steps: [{ title: 'Subtract 3', text: '', math: '2x = 8' }, { title: 'Halve', text: '', math: 'x = 4' }],
  answer: 'x = 4',
  annotations: [],
  edits: [],
  drawings: [],
  graphs: [],
  diagrams: [],
  figures: [],
};
const ANSWER_JSON = JSON.stringify(ANSWER);

const text = (value: string) => ({ type: 'text', text: value });
const done = (...content: { type: string; text?: string }[]): SolveMessage => ({ stop_reason: 'end_turn', content });

/** Runs `fn` and returns the SolveError it throws / rejects with. */
async function solveErrorOf(fn: () => unknown): Promise<SolveError> {
  try {
    await fn();
  } catch (err) {
    expect(err).toBeInstanceOf(SolveError);
    return err as SolveError;
  }
  throw new Error('expected a SolveError, but nothing was thrown');
}

/** An API error exactly as the SDK builds it from an HTTP response. */
function httpError(status: number, type: string, message: string): APIError {
  return APIError.generate(status, { type: 'error', error: { type, message } }, undefined, new Headers({ 'request-id': 'req_1' }));
}

describe('buildSolveParams', () => {
  const params = buildSolveParams(CAPTURE, SETTINGS);

  it('builds the documented request', () => {
    expect(params).toEqual({
      model: 'claude-opus-5-5',
      max_tokens: SOLVE_MAX_TOKENS,
      betas: ['server-side-fallback-2026-07-01'],
      fallbacks: 'default',
      // With the default settings and a picture, the model may write on it; there is no LaTeX renderer here.
      // The answer's schema is in the prompt, not in output_config.format (too large for the API's grammar).
      system: `${buildSystemPrompt(undefined, { annotate: true, figures: false })}\n\n${replyFormatPrompt(buildSolveSchema({ annotate: true, figures: false }))}`,
      thinking: { type: 'adaptive', display: 'summarized' },
      output_config: { effort: 'high' },
      messages: [
        {
          role: 'user',
          content: [
            { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'iVBORw0KGgo=' } },
            {
              type: 'text',
              text:
                'This is the area I highlighted on my whiteboard. Solve it.\n\nTyped text in the area, exactly as entered:\n1. 2x + 3 = 11' +
                '\n\nThe picture is 640 × 480 pixels. Give positions on it in those pixels, from its top-left corner.',
            },
          ],
        },
      ],
    });
  });

  it('starts from the base prompt and offers writing on the picture', () => {
    expect(params.system).toEqual(expect.stringContaining(SOLVE_SYSTEM_PROMPT));
    expect(params.system).toEqual(expect.stringContaining(ANNOTATE_PROMPT));
  });

  it('asks for a server-side fallback on every model that has one, and not on Claude Haiku 5.5', () => {
    for (const model of SOLVE_MODELS) {
      const built = buildSolveParams(CAPTURE, { ...SETTINGS, model: model.id });
      if (model.id === 'claude-haiku-5-5') {
        expect(built, model.id).not.toHaveProperty('fallbacks');
        expect(built, model.id).not.toHaveProperty('betas');
      } else {
        expect(built.fallbacks, model.id).toBe('default');
        expect(built.betas, model.id).toEqual(['server-side-fallback-2026-07-01']);
      }
    }
  });

  it('sends nothing the offered models reject', () => {
    // Sampling parameters and thinking budgets are 400s on several of these models (adaptive thinking is not);
    // `output_format` is the deprecated spelling; `stream` is set by the SDK's stream() helper.
    expect(params.thinking).not.toHaveProperty('budget_tokens');
    for (const key of ['temperature', 'top_p', 'top_k', 'output_format', 'stream', 'tools', 'tool_choice']) {
      expect(params, key).not.toHaveProperty(key);
    }
    // No structured-output format: the API refuses this schema ("The compiled grammar is too large").
    expect(Object.keys(params.output_config ?? {})).toEqual(['effort']);
    expect(String(params.system).split(`${REPLY_SCHEMA_HEADING}\n`)[1]).toBe(JSON.stringify(buildSolveSchema({ annotate: true, figures: false })));
    // No assistant prefill: the conversation is the single user turn.
    expect(params.messages.map((m) => m.role)).toEqual(['user']);
  });

  it('uses the chosen model and is plain JSON', () => {
    for (const model of SOLVE_MODELS) expect(buildSolveParams(CAPTURE, { ...SETTINGS, model: model.id }).model).toBe(model.id);
    expect(JSON.parse(JSON.stringify(params))).toEqual(params);
    expect(JSON.stringify(params)).not.toContain(SETTINGS.apiKey);
  });
});

describe('parseSolveMessage', () => {
  it('parses and sanitizes the JSON answer', () => {
    expect(parseSolveMessage(done(text(ANSWER_JSON)))).toEqual(ANSWER);
    const untidy = { ...ANSWER, answer: ` x = 4${String.fromCharCode(0)} `, extra: true, graphs: 'none', problem: 'p'.repeat(5000) };
    const result = parseSolveMessage(done(text(JSON.stringify(untidy))));
    expect(result.answer).toBe('x = 4');
    expect(result.graphs).toEqual([]);
    expect(result.problem).toHaveLength(SOLVE_LIMITS.problemChars);
    expect(result).not.toHaveProperty('extra');
  });

  it('joins the text blocks and ignores every other block type', () => {
    const half = Math.floor(ANSWER_JSON.length / 2);
    const message = done(
      { type: 'thinking', text: 'not part of the answer' },
      { type: 'redacted_thinking' },
      text(ANSWER_JSON.slice(0, half)),
      { type: 'server_tool_use' },
      text(ANSWER_JSON.slice(half)),
    );
    expect(parseSolveMessage(message)).toEqual(ANSWER);
  });

  it('reads an answer that continues across a server-side fallback', () => {
    const half = Math.floor(ANSWER_JSON.length / 2);
    expect(parseSolveMessage(done({ type: 'fallback' }, text(ANSWER_JSON)))).toEqual(ANSWER);
    expect(parseSolveMessage(done(text(ANSWER_JSON.slice(0, half)), { type: 'fallback' }, text(ANSWER_JSON.slice(half))))).toEqual(ANSWER);
  });

  it('reads an answer that starts over after a server-side fallback', () => {
    // The declined model's partial stays in a stream's content; the fallback model's own complete answer follows it.
    const message = done({ type: 'thinking' }, text('{"problem": "Solve 2x'), { type: 'fallback' }, { type: 'thinking' }, text(ANSWER_JSON));
    expect(parseSolveMessage(message)).toEqual(ANSWER);
    const twice = done(text('{"prob'), { type: 'fallback' }, text('{"problem": "S'), { type: 'fallback' }, text(ANSWER_JSON));
    expect(parseSolveMessage(twice)).toEqual(ANSWER);
  });

  it('reports a refusal before looking at the content', async () => {
    const refused = await solveErrorOf(() => parseSolveMessage({ stop_reason: 'refusal', content: [text(ANSWER_JSON)] }));
    expect(refused).toMatchObject({ kind: 'refusal', message: 'The model declined to answer this one.' });
    expect((await solveErrorOf(() => parseSolveMessage({ stop_reason: 'refusal', content: [] }))).kind).toBe('refusal');
  });

  it('reports an answer cut off at max_tokens', async () => {
    const cut = await solveErrorOf(() => parseSolveMessage({ stop_reason: 'max_tokens', content: [text(ANSWER_JSON.slice(0, 30))] }));
    expect(cut).toMatchObject({ kind: 'truncated', message: 'The answer was too long and got cut off. Try highlighting a smaller part.' });
  });

  it('rejects anything that is not a usable answer', async () => {
    const unusable: SolveMessage[] = [
      {},
      { stop_reason: null },
      done(),
      done({ type: 'thinking', text: ANSWER_JSON }),
      done(text('')),
      done(text(ANSWER_JSON.slice(0, -1))),
      done(text('null')),
      done(text('"x = 4"')),
      done(text('[]')),
      done(text(`[${ANSWER_JSON}]`)),
      done(text('{}')),
      done(text(JSON.stringify({ problem: 'only a restated question' }))),
      done(text(JSON.stringify({ answer: 7, solution: null, graphs: [{}], diagrams: [{ width: 0 }] }))),
      done(text('{"prob'), { type: 'fallback' }, text('{"still": not JSON')),
      { stop_reason: 'end_turn', content: [{ type: 'text' }] },
    ];
    for (const message of unusable) {
      const err = await solveErrorOf(() => parseSolveMessage(message));
      expect(err, JSON.stringify(message)).toMatchObject({ kind: 'invalid', message: 'The model did not return a usable answer. Try again.' });
    }
  });
});

describe('parseSolveMessage, lenient (the API does not hold the reply to the schema)', () => {
  it('reads the answer out of a code fence, closed or not', () => {
    expect(parseSolveMessage(done(text(`\`\`\`json\n${ANSWER_JSON}`)))).toEqual(ANSWER);
    expect(parseSolveMessage(done(text(`\`\`\`json\n${ANSWER_JSON}\n\`\`\``)))).toEqual(ANSWER);
  });

  it('shows a reply in plain words as one step', () => {
    const result = parseSolveMessage(done(text('Sure! The answer is x = 4.')));
    expect(result.steps.map((s) => s.text)).toEqual(['Sure! The answer is x = 4.']);
    expect(result.answer).toBe('');
  });
});

describe('toSolveError', () => {
  const cases: [string, unknown, SolveErrorKind, string][] = [
    ['user abort', new APIUserAbortError(), 'aborted', 'Solve cancelled.'],
    ['401', httpError(401, 'authentication_error', 'invalid x-api-key'), 'auth', 'The API key was rejected. Check it in Solve settings.'],
    ['403', httpError(403, 'permission_error', 'not allowed'), 'auth', 'The API key was rejected. Check it in Solve settings.'],
    ['429', httpError(429, 'rate_limit_error', 'slow down'), 'rate_limit', 'Rate limit reached. Wait a moment and try again.'],
    ['timeout', new APIConnectionTimeoutError(), 'network', 'The request timed out. Try again.'],
    ['connection', new APIConnectionError({ cause: new TypeError('Failed') }), 'network', 'Could not reach the Claude API. Check your connection.'],
    ['500', httpError(500, 'api_error', 'internal'), 'overloaded', 'The Claude API is busy right now. Try again shortly.'],
    ['503', httpError(503, 'api_error', 'unavailable'), 'overloaded', 'The Claude API is busy right now. Try again shortly.'],
    ['529', httpError(529, 'overloaded_error', 'Overloaded'), 'overloaded', 'The Claude API is busy right now. Try again shortly.'],
    ['404', httpError(404, 'not_found_error', 'model: claude-nope'), 'api', 'That model is not available for this API key.'],
    ['400', httpError(400, 'invalid_request_error', 'max_tokens: too large'), 'api', 'The Claude API returned an error (400): max_tokens: too large'],
    ['413', httpError(413, 'request_too_large', 'Request too large'), 'api', 'The Claude API returned an error (413): Request too large'],
    ['AbortError', new DOMException('The operation was aborted.', 'AbortError'), 'aborted', 'Solve cancelled.'],
    ['plain Error', new Error('kaboom'), 'api', 'Something went wrong while solving.'],
    ['TypeError', new TypeError("Cannot read properties of undefined (reading 'x')"), 'api', 'Something went wrong while solving.'],
    ['string', 'nope', 'api', 'Something went wrong while solving.'],
    ['undefined', undefined, 'api', 'Something went wrong while solving.'],
    ['look-alike object', { status: 401, name: 'AuthenticationError', message: 'fake' }, 'api', 'Something went wrong while solving.'],
  ];

  it.each(cases)('maps %s', (_name, thrown, kind, message) => {
    const err = toSolveError(thrown);
    expect(err).toBeInstanceOf(SolveError);
    expect(err).toMatchObject({ name: 'SolveError', kind, message });
    expect(err.cause).toBe(thrown);
  });

  it('is fed by the classes the SDK really throws', () => {
    // Guards the table above: APIError.generate must pick the subclasses the mapping tests for.
    expect(httpError(401, 'authentication_error', 'x')).toBeInstanceOf(AuthenticationError);
    expect(httpError(403, 'permission_error', 'x')).toBeInstanceOf(PermissionDeniedError);
    expect(httpError(429, 'rate_limit_error', 'x')).toBeInstanceOf(RateLimitError);
    expect(httpError(404, 'not_found_error', 'x')).toBeInstanceOf(NotFoundError);
    expect(httpError(400, 'invalid_request_error', 'x')).toBeInstanceOf(BadRequestError);
    expect(httpError(529, 'overloaded_error', 'x')).toBeInstanceOf(InternalServerError);
    expect(new APIConnectionTimeoutError()).toBeInstanceOf(APIConnectionError);
  });

  it('goes by the error class, not by what the message says', () => {
    const misleading = httpError(400, 'invalid_request_error', 'rate limit exceeded: 401 unauthorized, overloaded, aborted');
    expect(toSolveError(misleading).kind).toBe('api');
    expect(toSolveError(new Error('Request was aborted.')).kind).toBe('api');
  });

  it('classifies an error event from inside an open stream by its type', () => {
    // The SDK throws these as a bare APIError without an HTTP status (the response was a 200).
    const streamed = (type: string) =>
      new APIError(undefined, { type: 'error', error: { type, message: `${type} happened` } }, undefined, new Headers(), type as APIError['type']);
    expect(toSolveError(streamed('overloaded_error'))).toMatchObject({ kind: 'overloaded' });
    expect(toSolveError(streamed('api_error'))).toMatchObject({ kind: 'overloaded' });
    expect(toSolveError(streamed('rate_limit_error'))).toMatchObject({ kind: 'rate_limit' });
    expect(toSolveError(streamed('timeout_error'))).toMatchObject({ kind: 'network', message: 'The request timed out. Try again.' });
    expect(toSolveError(streamed('authentication_error'))).toMatchObject({ kind: 'auth' });
    expect(toSolveError(streamed('permission_error'))).toMatchObject({ kind: 'auth' });
    expect(toSolveError(streamed('not_found_error'))).toMatchObject({ kind: 'api', message: 'That model is not available for this API key.' });
    expect(toSolveError(streamed('invalid_request_error'))).toMatchObject({
      kind: 'api',
      message: 'The Claude API returned an error: invalid_request_error happened',
    });
  });

  it('shows only the first line of an API message, at most 200 characters', () => {
    const multiline = toSolveError(httpError(400, 'invalid_request_error', 'first line\nsecond line\nthird'));
    expect(multiline.message).toBe('The Claude API returned an error (400): first line');
    const long = toSolveError(httpError(400, 'invalid_request_error', 'x'.repeat(1000)));
    expect(long.message).toBe(`The Claude API returned an error (400): ${'x'.repeat(199)}…`);
  });

  it('still says something when the API sent no message', () => {
    const bodyless = APIError.generate(418, undefined, undefined, new Headers());
    expect(toSolveError(bodyless)).toMatchObject({ kind: 'api', message: 'The Claude API returned an error (418): status code (no body)' });
  });

  it('returns a SolveError as it is', () => {
    const original = new SolveError('invalid', 'Could not read that part of the board.');
    expect(toSolveError(original)).toBe(original);
    expect(toSolveError(original, new AbortController().signal)).toBe(original);
  });

  it('reports anything as cancelled once the signal is aborted', () => {
    const controller = new AbortController();
    const auth = httpError(401, 'authentication_error', 'invalid x-api-key');
    expect(toSolveError(auth, controller.signal).kind).toBe('auth');
    controller.abort();
    for (const thrown of [auth, new Error('x'), new APIConnectionError({}), new SolveError('refusal', 'declined'), undefined]) {
      const err = toSolveError(thrown, controller.signal);
      expect(err).toMatchObject({ kind: 'aborted', message: 'Solve cancelled.' });
      expect(err.cause).toBe(thrown);
    }
    const already = new SolveError('aborted', 'Solve cancelled.');
    expect(toSolveError(already, controller.signal)).toBe(already);
  });
});

// ------------------------------------------------------------------ requestSolve with a fake client

const blockStart = (type: string, index = 0) => ({ type: 'content_block_start', index, content_block: { type } }) as unknown as BetaRawMessageStreamEvent;
const otherEvent = (type: string) => ({ type, index: 0 }) as unknown as BetaRawMessageStreamEvent;

interface Script {
  events?: BetaRawMessageStreamEvent[];
  message?: SolveMessage;
  error?: unknown;
}

/** A stand-in for the SDK client: emits the scripted events, then resolves / rejects; honours the abort signal like the SDK. */
function fakeClient(script: Script) {
  const calls: { apiKey: string; params: SolveParams; signal?: AbortSignal }[] = [];
  const factory: SolveClientFactory = (apiKey) => ({
    stream(params, options) {
      calls.push({ apiKey, params, signal: options.signal });
      let listener: (event: BetaRawMessageStreamEvent) => void = () => {};
      return {
        on(_event, l) {
          listener = l;
          return this;
        },
        async finalMessage() {
          for (const event of script.events ?? []) {
            await Promise.resolve();
            if (options.signal?.aborted) throw new APIUserAbortError();
            listener(event);
          }
          await Promise.resolve();
          if (options.signal?.aborted) throw new APIUserAbortError();
          if ('error' in script) throw script.error;
          return script.message ?? done(text(ANSWER_JSON));
        },
      };
    },
  });
  return { factory, calls };
}

describe('requestSolve', () => {
  it('sends the capture with the user’s key and returns the parsed answer', async () => {
    const { factory, calls } = fakeClient({});
    const controller = new AbortController();
    const result = await requestSolve({ capture: CAPTURE, settings: SETTINGS, signal: controller.signal }, factory);
    expect(result).toEqual(ANSWER);
    expect(calls).toHaveLength(1);
    expect(calls[0].apiKey).toBe('sk-ant-test-key');
    expect(calls[0].params).toEqual(buildSolveParams(CAPTURE, SETTINGS));
    expect(calls[0].signal).toBe(controller.signal);
  });

  it('sends what the session offers (LaTeX figures, writing on the picture), not the default offer', async () => {
    const { factory, calls } = fakeClient({});
    const offer = { annotate: false, figures: true };
    await requestSolve({ capture: CAPTURE, settings: SETTINGS, offer }, factory);
    expect(calls[0].params).toEqual(buildSolveParams(CAPTURE, SETTINGS, offer));
    expect(calls[0].params).not.toEqual(buildSolveParams(CAPTURE, SETTINGS));
  });

  it('refuses to run without an API key, without creating a client', async () => {
    for (const apiKey of ['', '   ', '\n']) {
      const { factory, calls } = fakeClient({});
      const onStage = vi.fn();
      const err = await solveErrorOf(() => requestSolve({ capture: CAPTURE, settings: { ...SETTINGS, apiKey }, onStage }, factory));
      expect(err).toMatchObject({ kind: 'auth', message: 'Add your Claude API key in Solve settings.' });
      expect(calls).toEqual([]);
      expect(onStage).not.toHaveBeenCalled();
    }
  });

  it('reports each stage once, in order', async () => {
    const stages: SolveStage[] = [];
    const { factory } = fakeClient({
      events: [
        otherEvent('message_start'),
        blockStart('thinking', 0),
        otherEvent('content_block_delta'),
        blockStart('thinking', 1),
        blockStart('text', 2),
        otherEvent('content_block_delta'),
        blockStart('text', 3),
        otherEvent('message_stop'),
      ],
    });
    await requestSolve({ capture: CAPTURE, settings: SETTINGS, onStage: (s) => stages.push(s) }, factory);
    expect(stages).toEqual(['sending', 'thinking', 'writing']);
  });

  it('reports "sending" before the request goes out', async () => {
    const order: string[] = [];
    const inner = fakeClient({});
    const factory: SolveClientFactory = (apiKey) => {
      order.push('client created');
      return inner.factory(apiKey);
    };
    await requestSolve({ capture: CAPTURE, settings: SETTINGS, onStage: (s) => order.push(s) }, factory);
    expect(order).toEqual(['sending', 'client created']);
  });

  it('never steps back to an earlier stage, and skips ones that do not occur', async () => {
    const run = async (events: BetaRawMessageStreamEvent[]) => {
      const stages: SolveStage[] = [];
      await requestSolve({ capture: CAPTURE, settings: SETTINGS, onStage: (s) => stages.push(s) }, fakeClient({ events }).factory);
      return stages;
    };
    // A fallback model starts thinking again after the first model already wrote text.
    const withFallback = [blockStart('thinking'), blockStart('text', 1), blockStart('fallback', 2), blockStart('thinking', 3), blockStart('text', 4)];
    expect(await run(withFallback)).toEqual(['sending', 'thinking', 'writing']);
    expect(await run([blockStart('text')])).toEqual(['sending', 'writing']);
    expect(await run([blockStart('redacted_thinking')])).toEqual(['sending', 'thinking']);
    expect(await run([blockStart('fallback'), blockStart('server_tool_use', 1)])).toEqual(['sending']);
  });

  it('works without callbacks or a signal, and survives a throwing onStage', async () => {
    expect(await requestSolve({ capture: CAPTURE, settings: SETTINGS }, fakeClient({ events: [blockStart('text')] }).factory)).toEqual(ANSWER);
    const onStage = vi.fn((_stage: SolveStage) => {
      throw new Error('UI went away');
    });
    const { factory } = fakeClient({ events: [blockStart('thinking'), blockStart('text', 1)] });
    expect(await requestSolve({ capture: CAPTURE, settings: SETTINGS, onStage }, factory)).toEqual(ANSWER);
    expect(onStage.mock.calls.map((c) => c[0])).toEqual(['sending', 'thinking', 'writing']);
  });

  it('rejects with a SolveError for every kind of failure', async () => {
    const failures: [Script, SolveErrorKind][] = [
      [{ error: httpError(401, 'authentication_error', 'invalid x-api-key') }, 'auth'],
      [{ error: httpError(429, 'rate_limit_error', 'slow down') }, 'rate_limit'],
      [{ error: httpError(529, 'overloaded_error', 'Overloaded') }, 'overloaded'],
      [{ error: new APIConnectionError({ cause: new TypeError('Failed to fetch') }) }, 'network'],
      [{ error: httpError(400, 'invalid_request_error', 'bad') }, 'api'],
      [{ error: new Error('unexpected') }, 'api'],
      [{ error: undefined }, 'api'],
      [{ message: { stop_reason: 'refusal', content: [] } }, 'refusal'],
      [{ message: { stop_reason: 'max_tokens', content: [text('{"prob')] } }, 'truncated'],
      // Broken JSON is refused; a reply in plain words is shown as a step (solvejson.test.ts).
      [{ message: done(text('{"problem": "x", "steps": [')) }, 'invalid'],
    ];
    for (const [script, kind] of failures) {
      const err = await solveErrorOf(() => requestSolve({ capture: CAPTURE, settings: SETTINGS }, fakeClient(script).factory));
      expect(err.kind, kind).toBe(kind);
      if ('error' in script) expect(err.cause).toBe(script.error);
    }
  });

  it('wraps a failure to even create the client or the stream', async () => {
    const broken: SolveClientFactory = () => {
      throw new Error('SDK failed to load');
    };
    expect((await solveErrorOf(() => requestSolve({ capture: CAPTURE, settings: SETTINGS }, broken))).kind).toBe('api');
  });

  it('does not start when the signal is already aborted', async () => {
    const controller = new AbortController();
    controller.abort();
    const { factory, calls } = fakeClient({});
    const onStage = vi.fn();
    const err = await solveErrorOf(() => requestSolve({ capture: CAPTURE, settings: SETTINGS, signal: controller.signal, onStage }, factory));
    expect(err).toMatchObject({ kind: 'aborted', message: 'Solve cancelled.' });
    expect(calls).toEqual([]);
    expect(onStage).not.toHaveBeenCalled();
  });

  it('rejects as aborted when cancelled mid-stream and reports no further stage', async () => {
    const controller = new AbortController();
    const stages: SolveStage[] = [];
    const { factory } = fakeClient({ events: [blockStart('thinking'), blockStart('text', 1)] });
    const pending = requestSolve(
      {
        capture: CAPTURE,
        settings: SETTINGS,
        signal: controller.signal,
        onStage: (stage) => {
          stages.push(stage);
          if (stage === 'thinking') controller.abort();
        },
      },
      factory,
    );
    const err = await solveErrorOf(() => pending);
    expect(err).toMatchObject({ kind: 'aborted', message: 'Solve cancelled.' });
    expect(err.cause).toBeInstanceOf(APIUserAbortError);
    expect(stages).toEqual(['sending', 'thinking']);
  });

  it('counts as aborted even when the answer arrived in the same moment', async () => {
    const controller = new AbortController();
    // A client that ignores the signal and delivers anyway.
    const factory: SolveClientFactory = () => ({
      stream: () => ({
        on: () => undefined,
        finalMessage: async () => {
          controller.abort();
          return done(text(ANSWER_JSON));
        },
      }),
    });
    const err = await solveErrorOf(() => requestSolve({ capture: CAPTURE, settings: SETTINGS, signal: controller.signal }, factory));
    expect(err.kind).toBe('aborted');
  });

  it('ignores stream events that arrive after it has settled', async () => {
    let late: (event: BetaRawMessageStreamEvent) => void = () => {};
    const factory: SolveClientFactory = () => ({
      stream: () => ({
        on: (_event, listener) => {
          late = listener;
        },
        finalMessage: async () => done(text(ANSWER_JSON)),
      }),
    });
    const stages: SolveStage[] = [];
    await requestSolve({ capture: CAPTURE, settings: SETTINGS, onStage: (s) => stages.push(s) }, factory);
    late(blockStart('thinking'));
    late(blockStart('text'));
    expect(stages).toEqual(['sending']);
  });
});

// ------------------------------------------------------------------ requestSolve through the real SDK, with fetch faked

/** One server-sent event of the Messages streaming API. */
type StreamedEvent = { type: string } & Record<string, unknown>;

const sse = (events: StreamedEvent[]) => events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join('');

/** The SSE body of a reply that thinks, then writes `text` in two deltas, then ends with `stopReason` (or with `tail` instead). */
function streamedReply(body: { stopReason?: string; text?: string; tail?: StreamedEvent[] } = {}): string {
  const answer = body.text ?? ANSWER_JSON;
  const half = Math.floor(answer.length / 2);
  const message = { id: 'msg_1', type: 'message', role: 'assistant', model: 'claude-opus-5-5', content: [], stop_reason: null, stop_sequence: null };
  const events: StreamedEvent[] = [
    { type: 'message_start', message: { ...message, usage: { input_tokens: 900, output_tokens: 1 } } },
    { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '', signature: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'sig' } },
    { type: 'content_block_stop', index: 0 },
    { type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: answer.slice(0, half) } },
    { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: answer.slice(half) } },
    { type: 'content_block_stop', index: 1 },
    ...(body.tail ?? [
      { type: 'message_delta', delta: { stop_reason: body.stopReason ?? 'end_turn', stop_sequence: null }, usage: { output_tokens: 60 } },
      { type: 'message_stop' },
    ]),
  ];
  return sse(events);
}

const eventStream = (body: string) => new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
const jsonError = (status: number, type: string, message: string) =>
  new Response(JSON.stringify({ type: 'error', error: { type, message } }), { status, headers: { 'content-type': 'application/json' } });

describe('requestSolve through the SDK (no network: fetch is faked)', () => {
  type FetchArgs = [input: string | URL | Request, init?: RequestInit];
  const viaSdk = (respond: (...args: FetchArgs) => Response | Promise<Response>) => {
    const fetch = vi.fn(async (...args: FetchArgs) => respond(...args));
    return { fetch, factory: sdkClientFactory({ fetch, maxRetries: 0 }) };
  };

  it('posts the request the API expects and reads the streamed answer', async () => {
    const { fetch, factory } = viaSdk(() => eventStream(streamedReply()));
    const stages: SolveStage[] = [];
    const result = await requestSolve({ capture: CAPTURE, settings: SETTINGS, onStage: (s) => stages.push(s) }, factory);
    expect(result).toEqual(ANSWER);
    expect(stages).toEqual(['sending', 'thinking', 'writing']);

    expect(fetch).toHaveBeenCalledTimes(1);
    const [url, init] = fetch.mock.calls[0];
    const target = new URL(String(url));
    expect(`${target.origin}${target.pathname}`).toBe('https://api.anthropic.com/v1/messages');
    expect(init?.method?.toUpperCase()).toBe('POST');
    const headers = new Headers(init?.headers);
    // The key travels in exactly one header (this SDK generation authenticates with a bearer token).
    expect(headers.get('authorization')).toBe('Bearer sk-ant-test-key');
    expect([...headers.values()].filter((value) => value.includes('sk-ant-test-key'))).toHaveLength(1);
    expect(target.search).not.toContain('sk-ant-test-key');
    expect(headers.get('anthropic-beta')?.split(',')).toContain('server-side-fallback-2026-07-01');
    // What lets a browser call the API directly (CORS) with the user's own key.
    expect(headers.get('anthropic-dangerous-direct-browser-access')).toBe('true');
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    // `betas` travels as the header above; everything else is the body, plus the SDK's `stream: true`.
    const { betas: _betas, ...expected } = buildSolveParams(CAPTURE, SETTINGS);
    expect(body).toEqual({ ...JSON.parse(JSON.stringify(expected)), stream: true });
  });

  it('turns a streamed refusal and a streamed cut-off into their errors', async () => {
    const refusal = viaSdk(() => eventStream(streamedReply({ stopReason: 'refusal', text: '' })));
    expect((await solveErrorOf(() => requestSolve({ capture: CAPTURE, settings: SETTINGS }, refusal.factory))).kind).toBe('refusal');
    const cut = viaSdk(() => eventStream(streamedReply({ stopReason: 'max_tokens', text: ANSWER_JSON.slice(0, 20) })));
    expect((await solveErrorOf(() => requestSolve({ capture: CAPTURE, settings: SETTINGS }, cut.factory))).kind).toBe('truncated');
  });

  it('maps HTTP error responses', async () => {
    const responses: [Response, SolveErrorKind, string][] = [
      [jsonError(401, 'authentication_error', 'invalid x-api-key'), 'auth', 'The API key was rejected. Check it in Solve settings.'],
      [jsonError(403, 'permission_error', 'no access'), 'auth', 'The API key was rejected. Check it in Solve settings.'],
      [jsonError(404, 'not_found_error', 'model: claude-opus-5-5'), 'api', 'That model is not available for this API key.'],
      [jsonError(429, 'rate_limit_error', 'slow down'), 'rate_limit', 'Rate limit reached. Wait a moment and try again.'],
      [jsonError(529, 'overloaded_error', 'Overloaded'), 'overloaded', 'The Claude API is busy right now. Try again shortly.'],
      [
        jsonError(400, 'invalid_request_error', 'Your credit balance is too low to access the Anthropic API.'),
        'api',
        'The Claude API returned an error (400): Your credit balance is too low to access the Anthropic API.',
      ],
    ];
    for (const [response, kind, message] of responses) {
      const { factory } = viaSdk(() => response);
      const err = await solveErrorOf(() => requestSolve({ capture: CAPTURE, settings: SETTINGS }, factory));
      expect(err).toMatchObject({ kind, message });
      expect(err.cause).toBeInstanceOf(APIError);
    }
  });

  it('maps an error event that arrives inside the stream', async () => {
    const overloaded = { type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } };
    const { factory } = viaSdk(() => eventStream(streamedReply({ tail: [overloaded] })));
    const stages: SolveStage[] = [];
    const err = await solveErrorOf(() => requestSolve({ capture: CAPTURE, settings: SETTINGS, onStage: (s) => stages.push(s) }, factory));
    expect(err).toMatchObject({ kind: 'overloaded', message: 'The Claude API is busy right now. Try again shortly.' });
    expect(stages).toEqual(['sending', 'thinking', 'writing']);
  });

  it('maps a failed connection', async () => {
    const { factory } = viaSdk(() => {
      throw new TypeError('Failed to fetch');
    });
    const err = await solveErrorOf(() => requestSolve({ capture: CAPTURE, settings: SETTINGS }, factory));
    expect(err).toMatchObject({ kind: 'network', message: 'Could not reach the Claude API. Check your connection.' });
  });

  it('aborts the HTTP request when the signal fires', async () => {
    const controller = new AbortController();
    let requestSignal: AbortSignal | null | undefined;
    const { factory } = viaSdk(
      (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          requestSignal = init?.signal;
          init?.signal?.addEventListener('abort', () => reject(new DOMException('The operation was aborted.', 'AbortError')));
          queueMicrotask(() => controller.abort());
        }),
    );
    const err = await solveErrorOf(() => requestSolve({ capture: CAPTURE, settings: SETTINGS, signal: controller.signal }, factory));
    expect(err).toMatchObject({ kind: 'aborted', message: 'Solve cancelled.' });
    expect(requestSignal?.aborted).toBe(true);
  });
});
