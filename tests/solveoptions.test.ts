/** Solver options, typed questions, the thinking summary and the LaTeX repairs. */
import type { BetaRawMessageStreamEvent } from '@anthropic-ai/sdk/resources/beta/messages';
import { describe, expect, it, vi } from 'vitest';
import type { App } from '../src/app';
import { Store } from '../src/core/store';
import type { Rect } from '../src/core/types';
import { buildSolveParams, maxTokensFor, requestSolve, type SolveClientFactory, type SolveMessage, type SolveRequest } from '../src/solve/client';
import { graphContentOf } from '../src/solve/graphspec';
import { inlineMath, mathSafeCut, restoreLatexEscapes } from '../src/solve/latex';
import type { SolveBlock } from '../src/solve/layout';
import { buildSystemPrompt, buildUserContent, SOLVE_SYSTEM_PROMPT } from '../src/solve/prompt';
import { armQuestion, askQuestion, questionDraft, setQuestionDraft, settleQuestion, takeArmedQuestion } from '../src/solve/question';
import { sanitizeSolveResult } from '../src/solve/schema';
import { SolveSession, type SolveDeps } from '../src/solve/session';
import { sanitizeSolveSettings } from '../src/solve/settings';
import { ThinkingLog, THINKING_MAX_CHARS } from '../src/solve/thinking';
import { plainThinking } from '../src/solve/thinkingboard';
import {
  DEFAULT_SOLVE_OPTIONS,
  INSTRUCTIONS_MAX_CHARS,
  solveOptions,
  SolveError,
  type SolveCapture,
  type SolveResult,
  type SolveSettings,
} from '../src/solve/types';
import { rect } from './helpers';

const BASE: SolveSettings = { apiKey: 'sk-ant-test', model: 'claude-opus-5-5' };
const CAPTURE: SolveCapture = { imageBase64: 'AAAA', mediaType: 'image/png', width: 10, height: 10, typedText: [] };
const RESULT: SolveResult = {
  problem: 'P',
  steps: [{ title: '', text: 'because', math: '' }],
  answer: 'x = 4',
  annotations: [],
  edits: [],
  drawings: [],
  graphs: [],
  diagrams: [],
  figures: [],
};
const REGION: Rect = { x: 0, y: 0, w: 200, h: 100 };

describe('solver options', () => {
  it('fills in the defaults and stores only what differs from them', () => {
    expect(solveOptions(BASE)).toEqual(DEFAULT_SOLVE_OPTIONS);
    expect(sanitizeSolveSettings({ ...BASE, ...DEFAULT_SOLVE_OPTIONS })).toEqual(BASE);
    const chosen = { ...BASE, effort: 'max', showWork: false, visuals: false, showThinking: false, instructions: 'Use SI units.', annotate: false };
    expect(sanitizeSolveSettings(chosen)).toEqual(chosen);
  });

  it('drops junk and bounds the instructions', () => {
    expect(sanitizeSolveSettings({ ...BASE, effort: 'extreme', showWork: 'no', instructions: 7, annotate: 'off' })).toEqual(BASE);
    const long = sanitizeSolveSettings({ ...BASE, instructions: 'a'.repeat(INSTRUCTIONS_MAX_CHARS + 50) });
    expect(long.instructions).toHaveLength(INSTRUCTIONS_MAX_CHARS);
  });
});

describe('the request', () => {
  it('follows effort, thinking and the instructions', () => {
    expect(['low', 'medium', 'high', 'xhigh', 'max'].map((e) => maxTokensFor(e as never))).toEqual([32000, 32000, 32000, 64000, 128000]);
    const built = buildSolveParams(CAPTURE, { ...BASE, effort: 'xhigh', showThinking: false, showWork: false, visuals: false, instructions: 'In French.' });
    expect(built.max_tokens).toBe(64000);
    expect(built.output_config?.effort).toBe('xhigh');
    expect(built.thinking).toEqual({ type: 'adaptive', display: 'omitted' });
    expect(built.system).toContain('<instructions>\nIn French.\n</instructions>');
    expect(built.system).toContain('"show work" off');
    expect(built.system).toContain('graphs and diagrams off');
    // Nothing beyond the basics offered and nothing chosen: the sketch is all that is added.
    expect(buildSystemPrompt().startsWith(SOLVE_SYSTEM_PROMPT)).toBe(true);
    expect(buildSystemPrompt({ ...DEFAULT_SOLVE_OPTIONS, visuals: false })).not.toContain('frame "figure"');
    expect(SOLVE_SYSTEM_PROMPT).toContain('LaTeX');
  });

  it('puts a typed question with the picture, or sends it alone', () => {
    expect(buildUserContent({ ...CAPTURE, question: ' Slope here? ' })[1]).toEqual({
      type: 'text',
      text: 'This is the area I highlighted on my whiteboard.\n\nMy question about it:\nSlope here?',
    });
    const alone = buildUserContent({ ...CAPTURE, imageBase64: '', question: 'What is 2+2?' });
    expect(alone).toHaveLength(1);
    expect(alone[0]).toMatchObject({ type: 'text' });
    expect(JSON.stringify(alone)).toContain('What is 2+2?');
  });

  const answer = (result: SolveResult): SolveMessage => ({ stop_reason: 'end_turn', content: [{ type: 'text', text: JSON.stringify(result) }] });
  const fake =
    (events: unknown[], message: SolveMessage): SolveClientFactory =>
    () => ({
      stream() {
        let listener: (event: BetaRawMessageStreamEvent) => void = () => {};
        return {
          on(_event, l) {
            listener = l;
            return this;
          },
          async finalMessage() {
            for (const event of events) listener(event as BetaRawMessageStreamEvent);
            return message;
          },
        };
      },
    });
  const start = { type: 'content_block_start', index: 0, content_block: { type: 'thinking' } };
  const delta = (thinking: string) => ({ type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking } });

  it('streams the thinking summary, one paragraph break between blocks', async () => {
    const heard: string[] = [];
    const events = [start, delta('First '), delta('part.'), start, delta('Second.')];
    await requestSolve({ capture: CAPTURE, settings: BASE, onThinking: (d) => heard.push(d) }, fake(events, answer(RESULT)));
    expect(heard.join('')).toBe('First part.\n\nSecond.');
    const silent = vi.fn();
    await requestSolve({ capture: CAPTURE, settings: { ...BASE, showThinking: false }, onThinking: silent }, fake(events, answer(RESULT)));
    expect(silent).not.toHaveBeenCalled();
  });

  it('leaves out what was turned off, but never the only thing there is', async () => {
    const off = { ...BASE, showWork: false };
    const ask = (result: SolveResult) => requestSolve({ capture: CAPTURE, settings: off }, fake([], answer(result)));
    expect(await ask(RESULT)).toEqual({ ...RESULT, steps: [] });
    const explanation = { ...RESULT, answer: '' };
    expect(await ask(explanation)).toEqual(explanation);
  });
});

describe('LaTeX in replies', () => {
  it('restores commands the JSON escapes ate', () => {
    expect(restoreLatexEscapes('$\frac{1}{2} \beta \times \theta$')).toBe('$\\frac{1}{2} \\beta \\times \\theta$');
    expect(restoreLatexEscapes('$a \neq b$')).toBe('$a \\neq b$');
    expect(restoreLatexEscapes('one\n\ntwo\tthree')).toBe('one\n\ntwo\tthree');
  });

  it('turns a backslash and n between formulas into a line break, but not a command or a formula', () => {
    expect(restoreLatexEscapes('Factor: $x+1$\\nPartial fractions:\\nThe constants')).toBe('Factor: $x+1$\nPartial fractions:\nThe constants');
    expect(restoreLatexEscapes('so a \\neq b and \\nabla f')).toBe('so a \\neq b and \\nabla f');
    expect(restoreLatexEscapes('$a\\nb$ and \\\\n')).toBe('$a\\nb$ and \\\\n');
  });

  it('keeps backslashes through parsing and sanitising, and cuts before a formula', () => {
    const text = '$\\frac{a}{b} \\neq \\sqrt{2}$\nand $$\\int_0^1 x\\,dx$$';
    const clean = sanitizeSolveResult(JSON.parse(JSON.stringify({ ...RESULT, steps: [{ title: '', text, math: '\\frac{1}{2}' }] })));
    expect(clean.steps).toEqual([{ title: '', text, math: '\\frac{1}{2}' }]);
    expect(mathSafeCut('abc $x + y$ def', 7)).toBe(4);
    expect(mathSafeCut('abc def', 5)).toBe(5);
    expect(inlineMath('so $$x = 1$$ holds')).toBe('so $x = 1$ holds');
  });
});

describe('graph sliders', () => {
  it('are sanitised: usable names, no duplicates, a range around the value', () => {
    const param = (name: string, extra = {}) => ({ name, value: 2, min: 0, max: 4, step: -0.5, ...extra });
    const params = [param('a'), param('A'), param('x'), param('pi'), param('b2'), param('w', { value: 9 }), param('k', { min: 1, max: 1 })];
    const curves = [{ kind: 'surface', expr: 'a*x + w*y + k', expr2: '', tMin: 0, tMax: 0, label: '', color: 'blue', dashed: false }];
    const graph = sanitizeSolveResult({ ...RESULT, graphs: [{ curves, points: [], params }] }).graphs[0];
    expect(graph.params).toEqual([
      { name: 'a', value: 2, min: 0, max: 4, step: 0.5 },
      { name: 'w', value: 4, min: 0, max: 4, step: 0.5 },
      { name: 'k', value: 2, min: -3, max: 7, step: 0.5 },
    ]);
    const { content, rejected } = graphContentOf(graph, () => 'ink');
    expect(rejected).toEqual([]);
    expect(content.params.map((p) => p.name)).toEqual(['a', 'w', 'k']);
  });
});

describe('ThinkingLog', () => {
  it('lives from begin to finish and is bounded', () => {
    const log = new ThinkingLog();
    const seen = vi.fn();
    const off = log.subscribe(seen);
    log.append('ignored');
    log.begin();
    log.append('a'.repeat(THINKING_MAX_CHARS));
    log.append('b');
    log.append('c');
    expect(log.text).toHaveLength(THINKING_MAX_CHARS + 1);
    log.finish(REGION);
    log.append('late');
    expect([log.status, log.anchor]).toEqual(['done', REGION]);
    log.clear();
    expect([log.status, log.text]).toEqual(['none', '']);
    off();
    const calls = seen.mock.calls.length;
    log.begin();
    expect(seen.mock.calls.length).toBe(calls);
  });

  it('is copied to the board without Markdown emphasis', () => {
    expect(plainThinking('## Plan\n**Reading** the board.')).toBe('Plan\nReading the board.');
  });
});

describe('typed questions in a session', () => {
  function setup(settings: SolveSettings = BASE) {
    const store = new Store();
    store.setViewport({ w: 1000, h: 800 });
    store.addElements([rect('q', 20, 20, 120, 40, '2x + 3 = 11')]);
    store.commit();
    const toasts: string[] = [];
    const app = { store, tools: { isBusy: () => false }, toast: (m: string) => toasts.push(m), actions: {} } as unknown as App;
    const requests: SolveRequest[] = [];
    let reply: () => Promise<SolveResult> = () => Promise.resolve(RESULT);
    const block = (): SolveBlock => ({ elements: [rect(`a${requests.length}`, 0, 200, 10, 10)], bounds: { x: 0, y: 200, w: 10, h: 10 }, skipped: [] });
    const layout = vi.fn<SolveDeps['layout']>(block);
    const layoutInView = vi.fn<SolveDeps['layoutInView']>(block);
    const capture = vi.fn(() => Promise.resolve(CAPTURE));
    const thinking = new ThinkingLog();
    const session = new SolveSession(app, {
      thinking,
      deps: {
        capture,
        layout,
        layoutInView,
        loadSettings: () => settings,
        request: (req) => {
          requests.push(req);
          req.onThinking?.('Hmm.');
          return reply();
        },
      },
    });
    return { store, app, session, requests, toasts, layout, layoutInView, capture, thinking, setReply: (r: typeof reply) => (reply = r) };
  }

  it('sends the armed question with the highlighted area and then clears the field', async () => {
    const h = setup();
    setQuestionDraft('  Why?  ');
    armQuestion();
    await h.session.start(REGION);
    expect(h.requests[0].capture).toEqual({ ...CAPTURE, question: 'Why?' });
    expect(h.layout).toHaveBeenCalledTimes(1);
    expect(questionDraft()).toBe('');
    expect(takeArmedQuestion()).toBe('');
    expect([h.thinking.status, h.thinking.text]).toEqual(['done', 'Hmm.']);
  });

  it('asks without a picture over blank board, and without a region at all', async () => {
    const h = setup();
    setQuestionDraft('Anything?');
    armQuestion();
    await h.session.start({ x: 5000, y: 5000, w: 100, h: 100 });
    expect(h.requests[0].capture).toMatchObject({ imageBase64: '', question: 'Anything?' });
    setQuestionDraft('And this?');
    askQuestion(h.app, 'And this?');
    await vi.waitFor(() => expect(h.layoutInView).toHaveBeenCalledTimes(1));
    // Something is in view: the picture is the view.
    expect(h.capture).toHaveBeenCalledTimes(1);
    expect((h.capture.mock.calls[0] as unknown[])[1]).toEqual({ x: 0, y: 0, w: 1000, h: 800 });
    expect(h.requests[1].capture).toMatchObject({ question: 'And this?' });
    expect(h.layoutInView.mock.calls[0][1]).toEqual({ x: 0, y: 0, w: 1000, h: 800 });
    expect(questionDraft()).toBe('');
  });

  it('keeps the question when the solve fails, and drops an empty summary', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const h = setup();
    h.setReply(() => Promise.reject(new SolveError('network', 'offline')));
    setQuestionDraft('Why?');
    await h.session.ask(questionDraft());
    expect(questionDraft()).toBe('Why?');
    expect(h.thinking.status).toBe('done');
    settleQuestion('Why?');
    expect(questionDraft()).toBe('');
    vi.restoreAllMocks();
  });

  it('keeps no summary with "show thinking" off', async () => {
    const h = setup({ ...BASE, showThinking: false });
    await h.session.start(REGION);
    expect(h.thinking.status).toBe('none');
  });
});
