/**
 * "Turn handwriting into LaTeX": the selected pen strokes are drawn on their
 * own (nothing else from the board) to a picture, Claude transcribes them
 * (structured output { latex, confident }), and the strokes are replaced by one
 * math text element of the same height, at the same place, in their colour:
 * one undo step, which brings the strokes back. Owner: handwriting task.
 *
 * Everything except captureStrokes and mountHandwritingStatus is DOM-free, so
 * the session runs in node tests with fake dependencies (HandwritingDeps).
 *
 * THE RUN (HandwritingSession.start):
 *  1. Already running -> toast, nothing else. No pen stroke selected -> toast.
 *  2. Not possible now (unavailableReason: signed out, the board's
 *     organization turned the tool off, no key source: keysource.ts) -> error toast with why.
 *  3. Remember the strokes (the element objects themselves: elements are
 *     immutable, so any edit makes a new object), the selection and the
 *     document epoch. The progress chip shows with a Cancel button; the board
 *     stays usable.
 *  4. capture -> request (the user's model, the same client factory as Solve:
 *     keysource.ts createAiClient, own key or the organization's proxy).
 *  5. Nothing readable -> error toast, the board is left alone.
 *  6. Load the typesetting engine for the result, then wait until no gesture
 *     runs and no text is being edited (polling, as Solve does).
 *  7. The board was replaced, a stroke was edited or deleted, or the selection
 *     changed meanwhile -> toast, the board is left alone.
 *  8. Replace (replaceStrokes): the strokes go, the text element takes the
 *     topmost stroke's place in the z-order, it is selected when the select
 *     tool is active, one commit.
 * Failures (refusal, network, a rejected key ...) are toasted with their
 * message and change nothing. start() never rejects.
 */
import type { AiTool } from '../../server/protocol';
import type { App } from '../app';
import { THEMES } from '../core/constants';
import { contentBounds, createText, styleForTool } from '../core/elements';
import type { Store } from '../core/store';
import { layoutText } from '../core/text';
import type { Color, PathElement, Rect, Style, TextElement, WBElement } from '../core/types';
import { shownWidths } from '../core/widths';
import { ensureMathReady } from '../math';
import { texToText } from '../math/equation';
import { renderScene } from '../render/renderer';
import { h } from '../ui/dom';
import { blobToBase64 } from './capture';
import type { SolveClientFactory, SolveMessage, SolveParams } from './client';
import { keySourceOf, keySourceProblem, PROXY_API_KEY, type AiRoute } from './keysource';
import { restoreLatexEscapes } from './latex';
import { loadSolveSettings, solveAvailable } from './settings';
import type { SolveSettings } from './types';
import { SolveError } from './types';

export const HANDWRITING_TOOL: AiTool = 'handwriting';
export const HANDWRITING_LABEL = 'Turn handwriting into LaTeX';

// ------------------------------------------------------------ selection

/** A pen stroke: a freehand path that is not a highlighter mark (and not locked). */
export function isPenStroke(el: WBElement): el is PathElement {
  return el.type === 'path' && !el.highlighter && !el.locked;
}

/** The pen strokes among the selected elements, in z-order. */
export function selectedStrokes(store: Store): PathElement[] {
  return store.selectedElements().filter(isPenStroke);
}

// --------------------------------------------------------- availability

export const MSG = {
  signIn: 'Turning handwriting into LaTeX needs an account: sign in to use it.',
  off: 'Turning handwriting into LaTeX is turned off for this board.',
  noKey: 'Add your Claude API key in the Solve settings of your account to turn handwriting into LaTeX.',
  noStrokes: 'Select some handwriting first.',
  busy: 'Still reading the previous handwriting.',
  cancelled: 'Cancelled. The handwriting was left as it is.',
  unreadable: 'Could not read that handwriting, so it was left as it is.',
  boardChanged: 'The board changed, so the handwriting was left as it is.',
  strokesChanged: 'The handwriting was changed meanwhile, so it was left as it is.',
  selectionChanged: 'The selection changed meanwhile, so the handwriting was left as it is.',
  done: 'Turned into LaTeX.',
  unsure: 'Turned into LaTeX, but some of it was hard to read. Check the result.',
  failed: 'Something went wrong while reading the handwriting.',
  offline: 'Could not load the handwriting reader. Check your connection and try again.',
} as const;

// Whose key pays lives in keysource.ts (shared with Solve); re-exported for the callers of this module.
export { keySourceOf, type KeySource } from './keysource';

/**
 * Why the action cannot run, or null when it can. `offReason` replaces the
 * board wording when the tool is off for another reason (an organization's
 * shared keys: keysource.ts boardAi).
 */
export function unavailableReason(
  signedIn: boolean,
  disabledTools: readonly AiTool[],
  settings: SolveSettings,
  offReason?: string | null,
): string | null {
  if (!signedIn) return MSG.signIn;
  if (disabledTools.includes(HANDWRITING_TOOL)) return offReason ?? MSG.off;
  return keySourceOf(settings) ? null : (keySourceProblem(settings) ?? MSG.noKey);
}

// -------------------------------------------------------------- capture

/** The picture's longer side never exceeds this (what Claude's vision reads comfortably), px. */
export const HANDWRITING_MAX_SIDE_PX = 1568;
/** Small writing is magnified until the picture's longer side is at least this... */
export const HANDWRITING_MIN_LONG_PX = 800;
/** ...or its shorter side at least this (a single line of small writing), px. */
export const HANDWRITING_MIN_SHORT_PX = 240;
/** Thin strokes are drawn at least this wide in the picture, px. */
export const HANDWRITING_MIN_STROKE_PX = 2.5;

export interface HandwritingCapture {
  readonly imageBase64: string;
  readonly mediaType: 'image/png';
  readonly width: number;
  readonly height: number;
}

/**
 * The world rect the picture covers (the ink plus a margin: 6% of its longer
 * side, at least a quarter of its shorter one, so a single line has room
 * above and below), its pixel size and the scale (px per world unit). No
 * absolute world sizes: works at any zoom depth.
 */
export function strokeCaptureGeometry(ink: Rect): { rect: Rect; width: number; height: number; scale: number } {
  const inkLong = Math.max(ink.w, ink.h);
  const inkShort = Math.min(ink.w, ink.h);
  const pad = Math.max(inkLong * 0.06, inkShort * 0.25, inkLong * 0.02);
  const rect = { x: ink.x - pad, y: ink.y - pad, w: ink.w + 2 * pad, h: ink.h + 2 * pad };
  const long = Math.max(rect.w, rect.h);
  const short = Math.min(rect.w, rect.h);
  if (!(long > 0) || !Number.isFinite(long)) return { rect, width: 1, height: 1, scale: 1 };
  const fit = HANDWRITING_MAX_SIDE_PX / long;
  const wanted = Math.max(HANDWRITING_MIN_LONG_PX / long, short > 0 ? HANDWRITING_MIN_SHORT_PX / short : 0);
  const scale = Math.min(fit, wanted);
  const px = (world: number): number => Math.min(HANDWRITING_MAX_SIDE_PX, Math.max(1, Math.round(world * scale)));
  return { rect, width: px(rect.w), height: px(rect.h), scale };
}

/** The strokes as they are drawn for the picture: ink colour, opaque, never thinner than HANDWRITING_MIN_STROKE_PX (nowhere along a stroke of varying width). */
export function captureCopies(strokes: readonly PathElement[], scale: number): PathElement[] {
  const minWidth = HANDWRITING_MIN_STROKE_PX / scale;
  return strokes.map((el) => {
    const strokeWidth = Math.max(el.style.strokeWidth, minWidth);
    const style: Style = { ...el.style, stroke: 'ink', opacity: 1, dash: 'solid', strokeWidth };
    const { widths: _own, ...even } = el;
    // (Dashed strokes do not show theirs on the board either.)
    const widths = shownWidths(el)?.map((v) => Math.max(v * el.style.strokeWidth, minWidth) / strokeWidth);
    return widths ? { ...even, style, widths } : { ...even, style };
  });
}

/**
 * Render only `strokes`, dark ink on white (best contrast whatever colour they
 * are on the board), to a PNG. Rejects with SolveError('invalid').
 */
export async function captureStrokes(app: App, strokes: readonly PathElement[]): Promise<HandwritingCapture> {
  let canvas: HTMLCanvasElement | null = null;
  try {
    const ink = contentBounds(strokes);
    if (!ink || ![ink.x, ink.y, ink.w, ink.h].every(Number.isFinite)) throw new Error('no strokes');
    const { rect, width, height, scale } = strokeCaptureGeometry(ink);
    canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.width === width && canvas.height === height ? canvas.getContext('2d') : null;
    if (!ctx) throw new Error('no 2d context');
    ctx.fillStyle = THEMES.light.background;
    ctx.fillRect(0, 0, width, height);
    renderScene(ctx, captureCopies(strokes, scale), { x: rect.x, y: rect.y, z: scale }, { w: width, h: height }, {
      theme: 'light',
      pixelRatio: 1,
      images: app.images,
      editingId: null,
    });
    const source = canvas;
    const blob = await new Promise<Blob | null>((resolve) => source.toBlob(resolve, 'image/png'));
    if (!blob || blob.size === 0) throw new Error('empty image');
    return { imageBase64: await blobToBase64(blob), mediaType: 'image/png', width, height };
  } catch (err) {
    const reason = err instanceof Error && err.message ? ` (${err.message.slice(0, 60)})` : '';
    throw new SolveError('invalid', `Could not draw the handwriting for reading.${reason}`, { cause: err });
  } finally {
    if (canvas) {
      canvas.width = 0;
      canvas.height = 0;
    }
  }
}

// -------------------------------------------------------------- request

/** max_tokens covers the (adaptive) thinking and the answer; a transcription is short. */
export const HANDWRITING_MAX_TOKENS = 16000;
/** Longest LaTeX taken from the model (UTF-16 units). */
export const HANDWRITING_MAX_LATEX = 4000;

export const HANDWRITING_SYSTEM_PROMPT = [
  "You transcribe handwriting from QuickWB, a whiteboard app, into LaTeX. The picture shows only the pen strokes the user selected, in dark ink on white. Your LaTeX replaces those strokes on the board.",
  'Write down exactly what is written: do not solve, simplify, correct, complete or explain it.',
  'Use math-mode LaTeX that MathJax renders, without $ or $$ around it and without a preamble, packages or macros. One line of writing is a single expression. Several lines (worked steps, a system of equations) become \\begin{aligned} ... \\end{aligned} with one line per written line, \\\\ between lines, and & before the sign the lines share (usually =). Words stay words: write them inside \\text{...}.',
  'Set confident to false when the writing is too unclear to read with reasonable certainty. Leave latex empty when nothing in the picture can be read as writing (a drawing, a scribble). No commentary anywhere.',
].join('\n\n');

export const HANDWRITING_USER_TEXT = 'Transcribe this handwriting into LaTeX.';

/** Flat, every field required (see maps/solve.md: what structured outputs accept). */
export const HANDWRITING_SCHEMA = {
  type: 'object',
  description: 'The handwriting in the picture, transcribed.',
  additionalProperties: false,
  properties: {
    latex: {
      type: 'string',
      description: "Math-mode LaTeX of the handwriting, without $ delimiters; aligned lines for several lines; '' when nothing is readable.",
    },
    confident: { type: 'boolean', description: 'True when the whole transcription is a reliable reading of the handwriting.' },
  },
  required: ['latex', 'confident'],
} as const;

/** Offered models without a server-side fallback (as in client.ts): they are sent neither `fallbacks` nor its beta. */
const NO_FALLBACK_MODELS: ReadonlySet<string> = new Set(['claude-haiku-5-5']);

/** The request body, in the SDK's own type (the same call as Solve: streamed, structured output, no tools). */
export function buildHandwritingParams(capture: HandwritingCapture, settings: SolveSettings): SolveParams {
  const fallback: Pick<SolveParams, 'betas' | 'fallbacks'> = NO_FALLBACK_MODELS.has(settings.model)
    ? {}
    : { betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' };
  return {
    model: settings.model,
    max_tokens: HANDWRITING_MAX_TOKENS,
    ...fallback,
    system: HANDWRITING_SYSTEM_PROMPT,
    thinking: { type: 'adaptive', display: 'omitted' },
    // Reading is quick work: the lowest effort every offered model takes.
    output_config: { effort: 'low', format: { type: 'json_schema', schema: HANDWRITING_SCHEMA as unknown as Record<string, unknown> } },
    messages: [
      {
        role: 'user',
        content: [
          { type: 'image', source: { type: 'base64', media_type: capture.mediaType, data: capture.imageBase64 } },
          { type: 'text', text: HANDWRITING_USER_TEXT },
        ],
      },
    ],
  };
}

export interface HandwritingResult {
  /** Math-mode LaTeX, no delimiters, one line of source; '' = nothing readable. */
  readonly latex: string;
  readonly confident: boolean;
}

/**
 * The model's LaTeX as it is stored: JSON-eaten escapes repaired, control
 * characters gone, line breaks folded (LaTeX does not need them, and the text
 * element would read them as new lines), delimiters and code fences the
 * model added anyway taken off, a lone $ escaped (it would end the formula).
 */
export function cleanLatex(value: unknown): string {
  if (typeof value !== 'string') return '';
  // The field is all maths: a tab or lone carriage return before letters is a
  // command the JSON ate (\text, \times, \rho), as restoreLatexEscapes does inside formulas.
  let s = restoreLatexEscapes(value.replace(/\t(?=[A-Za-z])/g, '\\t').replace(/\r(?!\n)(?=[A-Za-z])/g, '\\r'))
    .replace(/\p{Cs}/gu, '')
    .replace(/\r\n?|[\u2028\u2029]/g, '\n')
    .replace(/[\u0000-\u0009\u000B-\u001F\u007F-\u009F]/g, ' ')
    .trim();
  s = s.replace(/^```[A-Za-z]*\s*/, '').replace(/\s*```$/, '').trim();
  for (;;) {
    const m = /^(?:\$\$([\s\S]*)\$\$|\$([\s\S]*)\$|\\\[([\s\S]*)\\\]|\\\(([\s\S]*)\\\))$/.exec(s);
    if (!m) break;
    s = (m[1] ?? m[2] ?? m[3] ?? m[4] ?? '').trim();
  }
  const rows = s
    .split('\n')
    .map((row) => row.trim())
    .filter((row) => row !== '');
  // Lines written as plain line breaks instead of an environment: set them as one.
  if (rows.length > 1 && !MULTILINE_ENV.test(s)) {
    const env = rows.some((row) => /(?<!\\)&/.test(row)) ? 'aligned' : 'gathered';
    s = `\\begin{${env}}${rows.map((row) => row.replace(/\s*\\\\$/, '')).join(' \\\\ ')}\\end{${env}}`;
  } else {
    s = rows.join(' ');
  }
  return s.replace(/(?<!\\)\$/g, '\\$').replace(/ {2,}/g, ' ');
}

/** Environments that arrange several lines themselves. */
const MULTILINE_ENV = /\\begin\{(?:aligned|alignedat|gathered|split|array|[pbvBV]?matrix|cases)\}/;

const INVALID = 'The model did not return a usable transcription. Try again.';

function resultFromText(text: string): HandwritingResult | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;
  const record = parsed as Record<string, unknown>;
  const own = (key: string): unknown => (Object.hasOwn(record, key) ? record[key] : undefined);
  if (typeof own('latex') !== 'string') return null;
  return { latex: cleanLatex(own('latex')), confident: own('confident') === true };
}

/** A finished API message -> the transcription. Throws SolveError (refusal / truncated / invalid). */
export function parseHandwritingMessage(message: SolveMessage): HandwritingResult {
  if (message.stop_reason === 'refusal') throw new SolveError('refusal', 'The model declined to read this handwriting.');
  if (message.stop_reason === 'max_tokens') throw new SolveError('truncated', 'The transcription got cut off. Try selecting less handwriting.');
  const blocks = message.content ?? [];
  const textOf = (from: number): string =>
    blocks
      .slice(from)
      .map((block) => (block.type === 'text' && typeof block.text === 'string' ? block.text : ''))
      .join('');
  // A server-side fallback keeps the declined model's partial text in front of the answer.
  const lastSwitch = blocks.map((block) => block.type).lastIndexOf('fallback');
  const result = resultFromText(textOf(0)) ?? (lastSwitch >= 0 ? resultFromText(textOf(lastSwitch + 1)) : null);
  if (!result) throw new SolveError('invalid', INVALID);
  if (result.latex.length > HANDWRITING_MAX_LATEX) throw new SolveError('truncated', 'That was too much handwriting at once. Select less of it.');
  return result;
}

export interface HandwritingRequest {
  readonly capture: HandwritingCapture;
  readonly settings: SolveSettings;
  readonly signal?: AbortSignal;
  /** The board it is for (sent to the pooled-key proxy), or null. */
  readonly boardId?: string | null;
}

/**
 * Run one transcription request. Rejects only with SolveError. `createClient`
 * is for tests (and for a caller with its own factory); the default is
 * Solve's own (client.ts sdkClientFactory), loaded on first use so the SDK
 * stays out of the main bundle.
 */
export async function requestHandwriting(req: HandwritingRequest, createClient?: SolveClientFactory): Promise<HandwritingResult> {
  const { capture, settings, signal } = req;
  if (signal?.aborted) throw new SolveError('aborted', MSG.cancelled);
  const source = keySourceOf(settings);
  if (!source) throw new SolveError('auth', keySourceProblem(settings) ?? MSG.noKey);
  let client: typeof import('./client');
  try {
    client = await import('./client');
  } catch (err) {
    throw new SolveError('network', MSG.offline, { cause: err });
  }
  // keysource.ts builds the SDK client for the route: the own key straight to Anthropic, or the organization's proxy.
  const route: AiRoute = { source, tool: HANDWRITING_TOOL, boardId: req.boardId ?? null };
  const factory = createClient ?? client.sdkClientFactory();
  try {
    const stream = factory(source.kind === 'own' ? source.apiKey : PROXY_API_KEY, route).stream(buildHandwritingParams(capture, settings), { signal });
    const message = await stream.finalMessage();
    if (signal?.aborted) throw new SolveError('aborted', MSG.cancelled);
    return parseHandwritingMessage(message);
  } catch (err) {
    const failure = client.toSolveError(err, signal, source.kind);
    // toSolveError's catch-all speaks of solving.
    throw failure.kind === 'api' && failure.message === 'Something went wrong while solving.' ? new SolveError('api', MSG.failed, { cause: err }) : failure;
  }
}

// ---------------------------------------------------------- the element

/** The text's font size stays within these screen px (at the zoom it is made at). */
export const LATEX_MIN_FONT_PX = 10;
export const LATEX_MAX_FONT_PX = 240;

/** What the element holds: a formula, or plain words when the model wrote nothing but one \text{...}. */
export function latexToText(latex: string): string {
  const words = /^\\text\{([^{}\\$]*)\}$/.exec(latex.trim());
  if (words && words[1].trim() !== '') return words[1].trim();
  return texToText(latex);
}

/** The colour with the most ink (stroke length) among the strokes, and its opacity. */
export function dominantInk(strokes: readonly PathElement[]): { stroke: Color; opacity: number } {
  const weights = new Map<Color, { weight: number; opacity: number }>();
  for (const el of strokes) {
    let length = 0;
    for (let i = 2; i + 1 < el.points.length; i += 2) length += Math.hypot(el.points[i] - el.points[i - 2], el.points[i + 1] - el.points[i - 1]);
    const weight = (Number.isFinite(length) ? length : 0) + Math.max(0, el.style.strokeWidth) || 1;
    const entry = weights.get(el.style.stroke);
    if (entry) entry.weight += weight;
    else weights.set(el.style.stroke, { weight, opacity: el.style.opacity });
  }
  let best: { stroke: Color; opacity: number } = { stroke: 'ink', opacity: 1 };
  let most = -1;
  for (const [stroke, { weight, opacity }] of weights) {
    if (weight > most) {
      most = weight;
      best = { stroke, opacity };
    }
  }
  return best;
}

/**
 * The world font size at which `text` lays out as tall as `inkHeight`, kept
 * within LATEX_MIN_FONT_PX..LATEX_MAX_FONT_PX screen px at `zoom`. Layout
 * height is proportional to the font size, so one measurement settles it.
 */
export function fontSizeForHeight(text: string, style: Pick<Style, 'fontFamily'>, inkHeight: number, zoom: number, fallback: number): number {
  const z = Number.isFinite(zoom) && zoom > 0 ? zoom : 1;
  const min = LATEX_MIN_FONT_PX / z;
  const max = LATEX_MAX_FONT_PX / z;
  const probe = Number.isFinite(inkHeight) && inkHeight > 0 ? inkHeight : fallback;
  const measured = layoutText(text, { fontSize: probe, fontFamily: style.fontFamily }, null).height;
  const size = measured > 0 && Number.isFinite(measured) && inkHeight > 0 ? (probe * inkHeight) / measured : fallback;
  if (!Number.isFinite(size) || size <= 0) return Math.min(max, Math.max(min, fallback));
  return Math.min(max, Math.max(min, size));
}

/**
 * The text element that replaces `strokes`: their colour, the user's font,
 * as tall as the ink (within bounds), left edge on the ink's left edge and
 * centred on it vertically.
 */
export function buildLatexElement(text: string, strokes: readonly PathElement[], prefs: Style, zoom: number): TextElement {
  const ink = contentBounds(strokes) ?? { x: 0, y: 0, w: 0, h: 0 };
  const base = styleForTool(prefs, zoom, 'text');
  const { stroke, opacity } = dominantInk(strokes);
  const fontSize = fontSizeForHeight(text, base, ink.h, zoom, base.fontSize);
  const style: Style = { ...base, stroke, opacity, fontSize, textAlign: 'left' };
  const el = createText({ x: ink.x, y: ink.y }, text, style);
  return { ...el, y: ink.y + (ink.h - el.h) / 2 };
}

export type ReplaceOutcome = 'replaced' | 'strokes-changed' | 'selection-changed';

function sameIds(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  if (a.size !== b.size) return false;
  for (const id of a) if (!b.has(id)) return false;
  return true;
}

/**
 * Replace `strokes` with `element` as ONE undo step, unless a stroke was
 * edited or removed (`strokes` are the objects as they were read: an edit
 * makes a new object) or the selection is no longer `selection`. The element
 * takes the topmost stroke's place in the z-order and is selected when the
 * select tool is active (selected before the commit, so the step records it).
 */
export function replaceStrokes(store: Store, strokes: readonly PathElement[], selection: ReadonlySet<string>, element: TextElement): ReplaceOutcome {
  if (strokes.length === 0 || strokes.some((s) => store.getElement(s.id) !== s)) return 'strokes-changed';
  if (!sameIds(store.selection, selection)) return 'selection-changed';
  const drop = new Set(strokes.map((s) => s.id));
  const next: WBElement[] = [];
  let at = 0;
  for (const el of store.elements) {
    if (drop.has(el.id)) at = next.length;
    else next.push(el);
  }
  next.splice(at, 0, element);
  store.setElements(next);
  if (store.mode === 'board' && store.tool === 'select') store.setSelection([...[...selection].filter((id) => !drop.has(id)), element.id]);
  store.commit();
  return 'replaced';
}

// ------------------------------------------------------------ the session

export interface HandwritingDeps {
  loadSettings(): SolveSettings;
  /** Signed in (AI tools need an account). */
  signedIn(): boolean;
  capture(app: App, strokes: readonly PathElement[]): Promise<HandwritingCapture>;
  request(req: HandwritingRequest): Promise<HandwritingResult>;
  /** Load the typesetting engine when the elements need it (before measuring). */
  prepareMath(elements: readonly WBElement[]): Promise<void>;
}

export interface HandwritingStatus {
  readonly message: string;
}

export interface HandwritingOptions {
  readonly deps?: Partial<HandwritingDeps>;
  /** The current board's AI tools that are off (BoardRecord.aiOff, plus what an organization's keys do not allow). Default: none. */
  readonly disabledTools?: () => readonly AiTool[];
  /** Why a disabled tool is off when the board wording does not fit (keysource.ts boardAi offReason). Default: the board wording. */
  readonly offReason?: (tool: AiTool) => string | null;
  /** The current board's id, for the pooled-key proxy. Default: none. */
  readonly boardId?: () => string | null;
  /** Progress while a run is on (null when it ends): mountHandwritingStatus. */
  readonly onStatus?: (status: HandwritingStatus | null) => void;
}

/** How often the run looks whether the board is free for the replacement. */
export const HANDWRITING_IDLE_POLL_MS = 100;

const PROGRESS = {
  reading: 'Reading the handwriting…',
  waiting: 'Ready. Finish what you are doing…',
} as const;

const DEFAULT_DEPS: HandwritingDeps = {
  loadSettings: loadSolveSettings,
  signedIn: solveAvailable,
  capture: captureStrokes,
  request: (req) => requestHandwriting(req),
  prepareMath: ensureMathReady,
};

interface Run {
  readonly strokes: readonly PathElement[];
  readonly selection: ReadonlySet<string>;
  readonly epoch: number;
  readonly controller: AbortController;
}

function untilAborted<T>(signal: AbortSignal, promise: Promise<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(new SolveError('aborted', MSG.cancelled));
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (err: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      },
    );
  });
}

export class HandwritingSession {
  private readonly deps: HandwritingDeps;
  private readonly disabledTools: () => readonly AiTool[];
  private readonly offReason: (tool: AiTool) => string | null;
  private readonly boardId: () => string | null;
  private readonly onStatus: (status: HandwritingStatus | null) => void;
  private run: Run | null = null;

  constructor(
    private readonly app: App,
    opts: HandwritingOptions = {},
  ) {
    this.deps = { ...DEFAULT_DEPS, ...opts.deps };
    this.disabledTools = opts.disabledTools ?? (() => []);
    this.offReason = opts.offReason ?? (() => null);
    this.boardId = opts.boardId ?? (() => null);
    this.onStatus = opts.onStatus ?? (() => {});
  }

  get busy(): boolean {
    return this.run !== null;
  }

  /** Why the action cannot run now (whatever is selected), or null. */
  unavailableReason(): string | null {
    return unavailableReason(this.deps.signedIn(), this.disabledTools(), this.deps.loadSettings(), this.offReason(HANDWRITING_TOOL));
  }

  /** Transcribe the selected pen strokes. Never rejects. */
  start(): Promise<void> {
    return this.execute().catch((err: unknown) => {
      console.error('Handwriting to LaTeX failed', err);
    });
  }

  cancel(): void {
    const run = this.run;
    if (!run) return;
    this.disown(run);
    this.app.toast(MSG.cancelled);
  }

  private async execute(): Promise<void> {
    const { app, deps } = this;
    const { store } = app;
    if (this.run) {
      app.toast(MSG.busy);
      return;
    }
    const strokes = selectedStrokes(store);
    if (strokes.length === 0) {
      app.toast(MSG.noStrokes);
      return;
    }
    const settings = deps.loadSettings();
    const reason = unavailableReason(deps.signedIn(), this.disabledTools(), settings, this.offReason(HANDWRITING_TOOL));
    if (reason) {
      app.toast(reason, 'error');
      return;
    }

    const run: Run = { strokes, selection: new Set(store.selection), epoch: store.documentEpoch, controller: new AbortController() };
    const { signal } = run.controller;
    this.run = run;
    this.onStatus({ message: PROGRESS.reading });
    // Another board was opened: these strokes are gone with it.
    const stopWatching = store.subscribe(() => {
      if (this.run !== run || store.documentEpoch === run.epoch) return;
      this.disown(run);
      app.toast(MSG.boardChanged);
    });

    try {
      const capture = await untilAborted(signal, deps.capture(app, strokes));
      if (this.run !== run) return;
      const result = await untilAborted(signal, deps.request({ capture, settings, signal, boardId: this.boardId() }));
      if (this.run !== run) return;
      const text = result.latex === '' ? '' : latexToText(result.latex);
      if (text === '') {
        this.release(run);
        app.toast(MSG.unreadable, 'error');
        return;
      }
      // Measured as it will be drawn.
      await untilAborted(signal, deps.prepareMath([createText({ x: 0, y: 0 }, text, styleForTool(store.prefs, 1, 'text'))]));
      if (this.run !== run) return;
      if (!this.boardIsFree()) {
        this.onStatus({ message: PROGRESS.waiting });
        await this.untilBoardIsFree(signal);
        if (this.run !== run) return;
      }
      this.release(run);
      if (store.documentEpoch !== run.epoch) {
        app.toast(MSG.boardChanged);
        return;
      }
      const element = buildLatexElement(text, strokes, store.prefs, store.camera.z);
      const outcome = replaceStrokes(store, strokes, run.selection, element);
      if (outcome === 'strokes-changed') app.toast(MSG.strokesChanged, 'error');
      else if (outcome === 'selection-changed') app.toast(MSG.selectionChanged, 'error');
      else app.toast(result.confident ? MSG.done : MSG.unsure);
    } catch (err) {
      if (this.run !== run) return;
      this.release(run);
      const failure = err instanceof SolveError ? err : new SolveError('api', MSG.failed, { cause: err });
      if (failure.kind === 'aborted') return;
      if (err instanceof SolveError) console.warn('Handwriting to LaTeX failed', err);
      else console.error('Handwriting to LaTeX failed', err);
      app.toast(failure.message || MSG.failed, 'error');
    } finally {
      stopWatching();
      this.release(run);
    }
  }

  private release(run: Run): void {
    if (this.run !== run) return;
    this.run = null;
    this.onStatus(null);
  }

  private disown(run: Run): void {
    this.release(run);
    run.controller.abort();
  }

  private boardIsFree(): boolean {
    return !this.app.tools.isBusy() && this.app.store.editingId === null;
  }

  /** Resolves once the board is free or the signal fires (a timer, never a store notification: see solve/session.ts). */
  private untilBoardIsFree(signal: AbortSignal): Promise<void> {
    return new Promise<void>((resolve) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const done = (): void => {
        clearTimeout(timer);
        signal.removeEventListener('abort', done);
        resolve();
      };
      if (signal.aborted) return resolve();
      const tick = (): void => {
        if (this.boardIsFree()) done();
        else timer = setTimeout(tick, HANDWRITING_IDLE_POLL_MS);
      };
      signal.addEventListener('abort', done, { once: true });
      timer = setTimeout(tick, HANDWRITING_IDLE_POLL_MS);
    });
  }
}

// ------------------------------------------------------------- progress UI

/**
 * The progress chip: Solve's working chip (solve.css classes), with the
 * message and Cancel, plus an always-mounted polite live region for screen
 * readers. Returns the HandwritingOptions.onStatus to give the session.
 */
export function mountHandwritingStatus(root: HTMLElement, onCancel: () => void): (status: HandwritingStatus | null) => void {
  const live = h('div', { class: 'solve-live', role: 'status', 'aria-live': 'polite' });
  const text = h('span', { class: 'solve-text', 'aria-hidden': 'true' });
  const cancel = h('button', { type: 'button', class: 'btn solve-cancel', text: 'Cancel', onclick: () => onCancel() });
  const chip = h(
    'div',
    { class: 'solve-chip card has-status working', role: 'group', 'aria-label': HANDWRITING_LABEL },
    h('div', { class: 'solve-status-row' }, h('span', { class: 'solve-spinner', 'aria-hidden': 'true' }), text, cancel),
  );
  const bar = h('div', { class: 'chrome solve-bar handwriting-bar', hidden: true }, chip);
  root.append(bar, live);
  return (status) => {
    const hadFocus = bar.contains(document.activeElement);
    bar.hidden = status === null;
    text.textContent = status?.message ?? '';
    live.textContent = status?.message ?? '';
    if (status === null && hadFocus) (document.getElementById('board') as HTMLElement | null)?.focus({ preventScroll: true });
  };
}
