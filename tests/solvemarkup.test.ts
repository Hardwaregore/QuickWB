/**
 * Structured solve output: the gated schema, the new fields' sanitizing, image
 * coordinates (vision.ts, capture.ts) and what layout makes of steps, marks on
 * the picture, sketches and figures. No network, no DOM.
 */
import { describe, expect, it } from 'vitest';
import { HIGHLIGHTER_DEFAULT_COLOR, NOTE_DEFAULT_FILL } from '../src/core/constants';
import { contentBounds, createText, defaultPrefs, renderBounds, styleForTool } from '../src/core/elements';
import { rectContainsRect } from '../src/core/geometry';
import { sanitizeElements } from '../src/core/serialize';
import type { ImageElement, PathElement, Rect, ShapeElement, TextElement, WBElement } from '../src/core/types';
import { capturedRect, captureGeometry } from '../src/solve/capture';
import { applyOptions, buildSolveParams, toCapturePixels } from '../src/solve/client';
import { displayMath, restoreMathEscapes, spaceBeforeMath } from '../src/solve/latex';
import {
  ANNOTATION_FONT_MAX_PX,
  ANNOTATION_FONT_MIN_PX,
  ANNOTATION_GAP_PX,
  ANNOTATION_PAD_X_PX,
  ANNOTATION_PAD_Y_PX,
  annotationFontPx,
  annotationSource,
  buildSolveBlock,
  FIGURE_MAX_H_PX,
  FIGURE_MAX_W_PX,
  layoutSolveResult,
  markUpPicture,
  RESULT_FONT_MAX_PX,
  VERDICT_MAX_PX,
  VERDICT_MIN_PX,
} from '../src/solve/layout';
import { buildSystemPrompt, REPLY_SCHEMA_HEADING, SOLVE_SYSTEM_PROMPT } from '../src/solve/prompt';
import { buildSolveSchema, sanitizeSolveResult } from '../src/solve/schema';
import {
  DEFAULT_SOLVE_OPTIONS,
  DRAWING_KINDS,
  FIGURE_BOX,
  SOLVE_LIMITS,
  type SolveAnnotation,
  type SolveCapture,
  type SolveDrawing,
  type SolveOffer,
  type SolveResult,
} from '../src/solve/types';
import {
  HIGH_RES_LIMITS,
  modelImageSize,
  pictureToWorld,
  resizedImageSize,
  solvePicture,
  STANDARD_LIMITS,
  toSentPixels,
  visionLimits,
  type SolvePicture,
} from '../src/solve/vision';
import { rect } from './helpers';

type Json = Record<string, unknown>;

function result(extra: Partial<SolveResult> = {}): SolveResult {
  return { problem: '', steps: [], answer: '', annotations: [], drawings: [], graphs: [], diagrams: [], figures: [], edits: [], ...extra };
}
function note(text: string, box: [number, number, number, number], extra: Partial<SolveAnnotation> = {}): SolveAnnotation {
  return { kind: 'note', text, color: 'blue', left: box[0], top: box[1], right: box[2], bottom: box[3], side: 'right', ...extra };
}
function drawing(kind: SolveDrawing['kind'], points: number[], extra: Partial<SolveDrawing> = {}): SolveDrawing {
  return { kind, frame: 'picture', points, text: '', color: 'red', size: 'medium', ...extra };
}
/** Overlap by more than a shared edge. */
const overlap = (a: Rect, b: Rect): boolean => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
const texts = (els: readonly WBElement[]): TextElement[] => els.filter((e): e is TextElement => e.type === 'text');
const boxOf = (el: WBElement): Rect => ({ x: el.x, y: el.y, w: el.w, h: el.h });

// ------------------------------------------------------------------ schema

describe('buildSolveSchema', () => {
  interface Node {
    type?: unknown;
    properties?: Record<string, Node>;
    required?: unknown;
    additionalProperties?: unknown;
    items?: Node;
    enum?: unknown;
  }
  const walk = (node: Node, path: string, out: { path: string; node: Node }[] = []) => {
    out.push({ path, node });
    for (const [key, child] of Object.entries(node.properties ?? {})) walk(child, `${path}.${key}`, out);
    if (node.items) walk(node.items, `${path}[]`, out);
    return out;
  };
  const offers: [SolveOffer, boolean][] = [];
  for (const annotate of [false, true]) for (const figures of [false, true]) for (const visuals of [false, true]) offers.push([{ annotate, figures }, visuals]);

  it.each(offers)('stays in the structured-output subset for %o (visuals %s)', (offer, visuals) => {
    const allowedKeys = new Set(['type', 'description', 'properties', 'required', 'additionalProperties', 'items', 'enum']);
    const allowedTypes = new Set(['object', 'array', 'string', 'number', 'boolean']);
    const schema = buildSolveSchema(offer, visuals);
    for (const { path, node } of walk(schema as Node, '$')) {
      expect(Object.keys(node).filter((k) => !allowedKeys.has(k)), path).toEqual([]);
      expect(allowedTypes.has(node.type as string), path).toBe(true);
      if (node.type === 'object') {
        // Every property required, nothing else allowed: no optional fields.
        expect(node.additionalProperties, path).toBe(false);
        expect(node.required, path).toEqual(Object.keys(node.properties ?? {}));
      }
      if (node.type === 'array') expect(typeof node.items, path).toBe('object');
      if (node.enum !== undefined) {
        expect(node.type, path).toBe('string');
        expect((node.enum as unknown[]).length, path).toBeGreaterThan(0);
      }
    }
    expect(JSON.parse(JSON.stringify(schema))).toEqual(schema);
  });

  it('offers only what is allowed', () => {
    const keys = (offer: SolveOffer, visuals = true) => Object.keys(buildSolveSchema(offer, visuals).properties);
    const frames = (offer: SolveOffer, visuals = true) =>
      (buildSolveSchema(offer, visuals).properties as unknown as { drawings?: { items: { properties: { frame: { enum: string[] } } } } }).drawings?.items
        .properties.frame.enum;
    expect(keys({ annotate: true, figures: true })).toEqual(['problem', 'steps', 'answer', 'annotations', 'edits', 'drawings', 'graphs', 'diagrams', 'figures']);
    expect(keys({ annotate: false, figures: false })).toEqual(['problem', 'steps', 'answer', 'drawings', 'graphs', 'diagrams']);
    expect(keys({ annotate: false, figures: false }, false)).toEqual(['problem', 'steps', 'answer', 'graphs', 'diagrams']);
    expect(frames({ annotate: true, figures: false })).toEqual(['picture', 'figure']);
    expect(frames({ annotate: false, figures: false })).toEqual(['figure']);
    expect(frames({ annotate: true, figures: false }, false)).toEqual(['picture']);
    expect(keys({ annotate: false, figures: true })).toContain('figures');
  });

  it('describes the drawing kinds of types.ts', () => {
    const schema = buildSolveSchema({ annotate: true, figures: false }) as unknown as {
      properties: { drawings: { items: { properties: { kind: { enum: string[] } } } } };
    };
    expect(schema.properties.drawings.items.properties.kind.enum).toEqual([...DRAWING_KINDS]);
  });
});

// ------------------------------------------------------------------ sanitizing

describe('sanitizing the new fields', () => {
  const clean = (value: Json) => sanitizeSolveResult(value);

  it('sets several lines of maths in one environment', () => {
    expect(displayMath('2x + 3 &= 11 \\\\ 2x &= 8')).toBe('\\begin{aligned}2x + 3 &= 11 \\\\ 2x &= 8\\end{aligned}');
    expect(displayMath('a = 1\nb = 2')).toBe('\\begin{gathered}a = 1 \\\\ b = 2\\end{gathered}');
    expect(displayMath('$$x = 4$$')).toBe('x = 4');
    expect(displayMath('\\[ x = 4 \\]')).toBe('x = 4');
    expect(displayMath('x &= 4')).toBe('\\begin{aligned}x &= 4\\end{aligned}');
    expect(displayMath(' \n ')).toBe('');
    // An environment the model chose is kept as it is.
    expect(displayMath('f(x) = \\begin{cases} 1 & x > 0 \\\\ 0 & x \\le 0 \\end{cases}')).toBe('f(x) = \\begin{cases} 1 & x > 0 \\\\ 0 & x \\le 0 \\end{cases}');
  });

  it('repairs escapes in maths-only text, and reads a literal backslash-n as a line break', () => {
    expect(restoreMathEscapes('\frac{1}{2} \neq \beta \times \rho')).toBe('\\frac{1}{2} \\neq \\beta \\times \\rho');
    expect(restoreMathEscapes('x = 1\\ny = 2')).toBe('x = 1\ny = 2');
    expect(restoreMathEscapes('a \\neq b \\nabla f')).toBe('a \\neq b \\nabla f');
    const step = clean({ steps: [{ title: '', text: '', math: 'x &= 1\\ny &= 2' }] }).steps[0];
    expect(step.math).toBe('\\begin{aligned}x &= 1 \\\\ y &= 2\\end{aligned}');
  });

  it('cleans steps: no "Step 1:" in titles, no Markdown, empty steps dropped, a legacy solution string becomes one step', () => {
    const r = clean({
      steps: [
        { title: 'Step 1: Isolate x', text: '**Subtract** 3.', math: '$2x = 8$' },
        { title: '2) Halve', text: '', math: '' },
        { title: ' ', text: '', math: '' },
        'not a step',
      ],
    });
    expect(r.steps).toEqual([
      { title: 'Isolate x', text: 'Subtract 3.', math: '2x = 8' },
      { title: 'Halve', text: '', math: '' },
    ]);
    expect(clean({ solution: 'x = 4\nbecause' }).steps).toEqual([{ title: '', text: 'x = 4\nbecause', math: '' }]);
    const many = clean({ steps: Array.from({ length: 40 }, (_, i) => ({ title: `t${i}`, text: '', math: '' })) }).steps;
    expect(many).toHaveLength(SOLVE_LIMITS.steps);
    // Maths over its limit is left out, never cut into something that does not typeset.
    expect(clean({ steps: [{ title: 'a', text: '', math: 'x'.repeat(SOLVE_LIMITS.stepMathChars + 1) }] }).steps[0].math).toBe('');
  });

  it('orders annotation boxes and ignores invalid entries', () => {
    const r = clean({
      annotations: [
        { text: 'ok', color: 'purple', left: 90, top: 80, right: 10, bottom: 20, side: 'Below' },
        { text: '', left: 0, top: 0, right: 1, bottom: 1, side: 'right' },
        { text: 'far', color: 'teal', left: -5, top: 1e9, right: NaN, bottom: '3', side: 'sideways' },
        null,
      ],
    });
    expect(r.annotations).toEqual([
      { kind: 'note', text: 'ok', color: 'purple', left: 10, top: 20, right: 90, bottom: 80, side: 'below' },
      { kind: 'note', text: 'far', color: 'ink', left: 0, top: 0, right: 0, bottom: 100_000, side: 'right' },
    ]);
  });

  it('clamps drawings, thins long strokes and drops what cannot be drawn', () => {
    const long = Array.from({ length: 2000 }, (_, i) => [i, i % 7]).flat();
    const r = clean({
      drawings: [
        { kind: 'pen', frame: 'picture', points: long, text: 'x', color: 'blue', size: 'large' },
        { kind: 'rect', frame: 'figure', points: [-10, -10, 900, 900, 5, 5], text: '', color: 'green', size: 'small' },
        { kind: 'ellipse', frame: 'figure', points: [5, 5, 5, 50], text: '', color: 'red', size: 'small' },
        { kind: 'line', frame: 'picture', points: [3, 3, 3, 3], text: '', color: 'red', size: 'small' },
        { kind: 'text', frame: 'picture', points: [1, 2], text: '', color: 'red', size: 'small' },
        { kind: 'note', frame: 'nowhere', points: [1, 2, 3, 4], text: 'Check units', color: 'ink', size: 'tiny' },
        { kind: 'pen', frame: 'picture', points: [1, 1, 1, 1, 1, 1], text: '', color: 'red', size: 'small' },
        { kind: 'pen', frame: 'picture', points: [1, NaN, 2, 2, 3, 3, 4], text: '', color: 'red', size: 'small' },
        { kind: 'spray', frame: 'picture', points: [1, 1, 2, 2], text: '', color: 'red', size: 'small' },
      ],
    });
    const [pen, box, sticky, short] = r.drawings;
    expect(r.drawings).toHaveLength(4);
    expect(pen.points).toHaveLength(2 * SOLVE_LIMITS.pointsPerDrawing);
    // The ends of the stroke are kept.
    expect(pen.points.slice(0, 2)).toEqual([0, 0]);
    expect(pen.points.slice(-2)).toEqual([1999, 1999 % 7]);
    expect(pen.text).toBe('');
    expect(box.points).toEqual([0, 0, FIGURE_BOX.width, FIGURE_BOX.height]);
    expect(sticky).toEqual({ kind: 'note', frame: 'picture', points: [1, 2], text: 'Check units', color: 'ink', size: 'medium' });
    // The pair with a bad half is dropped, and so is the odd number at the end.
    expect(short.points).toEqual([2, 2, 3, 3]);
  });

  it('keeps figure LaTeX whole, restores eaten escapes, and drops one that is too long', () => {
    const tikz = '\\begin{tikzpicture}\n\\draw (0,0) -- (1,1);\n\\node at (0,0) {A};\n\\end{tikzpicture}';
    expect(clean({ figures: [{ title: 'T', tikz }] }).figures).toEqual([{ title: 'T', tikz }]);
    // One backslash in the JSON: "\b" became a backspace, "\n" of "\node" a line break, "\f" a form feed.
    const eaten = '\begin{tikzpicture}\n\fill (0,0) circle (1);\node at (0,0) {A};\\end{tikzpicture}';
    expect(clean({ figures: [{ title: '', tikz: eaten }] }).figures[0].tikz).toBe('\\begin{tikzpicture}\n\\fill (0,0) circle (1);\n\\node at (0,0) {A};\\end{tikzpicture}');
    expect(clean({ figures: [{ title: '', tikz: 'x'.repeat(SOLVE_LIMITS.figureSourceChars + 1) }] }).figures).toEqual([]);
    expect(clean({ figures: [{ title: '', tikz: '  ' }, {}, { title: 'b', tikz: 'y' }] }).figures).toEqual([{ title: 'b', tikz: 'y' }]);
    expect(clean({ figures: Array.from({ length: 9 }, () => ({ title: '', tikz: 'z' })) }).figures).toHaveLength(SOLVE_LIMITS.figures);
  });
});

// ------------------------------------------------------------------ gating in the client

describe('what the request offers and keeps', () => {
  const capture: SolveCapture = { imageBase64: 'AAAA', mediaType: 'image/png', width: 800, height: 600, typedText: [] };
  const settings = { apiKey: 'sk-ant-test', model: 'claude-opus-5-5' };
  const props = (params: ReturnType<typeof buildSolveParams>) =>
    Object.keys((JSON.parse(String(params.system).split(`${REPLY_SCHEMA_HEADING}\n`)[1]) as { properties: Json }).properties);

  it('asks for annotations and the picture size only when annotating is on and there is a picture', () => {
    const on = buildSolveParams(capture, settings, { annotate: true, figures: false });
    expect(props(on)).toContain('annotations');
    expect(JSON.stringify(on.messages)).toContain('The picture is 800 × 600 pixels.');
    const off = buildSolveParams(capture, { ...settings, annotate: false });
    expect(props(off)).not.toContain('annotations');
    expect(JSON.stringify(off.messages)).not.toContain('pixels');
    expect(off.system).not.toContain('Writing on the picture');
    // No picture: nothing to write on, whatever the offer says.
    const blank = buildSolveParams({ ...capture, imageBase64: '', question: 'What is 2 + 2?' }, settings, { annotate: true, figures: false });
    expect(props(blank)).not.toContain('annotations');
  });

  it('offers figures only when asked to and visuals are on', () => {
    expect(props(buildSolveParams(capture, settings))).not.toContain('figures');
    const offered = buildSolveParams(capture, settings, { annotate: false, figures: true });
    expect(props(offered)).toContain('figures');
    expect(offered.system).toContain('pdflatex');
    expect(props(buildSolveParams(capture, { ...settings, visuals: false }, { annotate: false, figures: true }))).not.toContain('figures');
  });

  it('drops what was not offered, even when the model sends it', () => {
    const everything = result({
      answer: 'x = 4',
      steps: [{ title: 'a', text: '', math: '' }],
      annotations: [note('x = 4', [0, 0, 10, 10])],
      drawings: [drawing('pen', [0, 0, 5, 5]), drawing('pen', [0, 0, 5, 5], { frame: 'figure' })],
      figures: [{ title: '', tikz: 'x' }],
    });
    const none = applyOptions(everything, DEFAULT_SOLVE_OPTIONS, { annotate: false, figures: false });
    expect(none.annotations).toEqual([]);
    expect(none.drawings.map((d) => d.frame)).toEqual(['figure']);
    expect(none.figures).toEqual([]);
    const noVisuals = applyOptions(everything, { ...DEFAULT_SOLVE_OPTIONS, visuals: false }, { annotate: true, figures: true });
    expect(noVisuals.drawings.map((d) => d.frame)).toEqual(['picture']);
    expect(noVisuals.figures).toEqual([]);
    // "Show work" off: the answer and the annotations, no steps.
    const answerOnly = applyOptions(everything, { ...DEFAULT_SOLVE_OPTIONS, showWork: false }, { annotate: true, figures: true });
    expect(answerOnly.steps).toEqual([]);
    expect(answerOnly.annotations).toHaveLength(1);
    const onlySteps = result({ steps: [{ title: '', text: 'There is no question here.', math: '' }] });
    expect(applyOptions(onlySteps, { ...DEFAULT_SOLVE_OPTIONS, showWork: false }, { annotate: true, figures: true })).toEqual(onlySteps);
  });
});

// ------------------------------------------------------------------ image coordinates

describe('image coordinates', () => {
  it('knows which models see pictures at high resolution', () => {
    for (const id of ['claude-opus-5-5', 'claude-fable-5-2', 'claude-sonnet-5-5', 'claude-haiku-5-5', 'claude-opus-4-7']) {
      expect(visionLimits(id), id).toBe(HIGH_RES_LIMITS);
    }
    for (const id of ['claude-sonnet-4-5', 'claude-sonnet-4-20250514', 'claude-3-5-sonnet', 'some-other-model', '']) {
      expect(visionLimits(id), id).toBe(STANDARD_LIMITS);
    }
  });

  it('computes the size the API resizes to, as the guide does', () => {
    expect(resizedImageSize(1920, 1080, STANDARD_LIMITS)).toEqual({ width: 1456, height: 819 });
    expect(resizedImageSize(1075, 1520, STANDARD_LIMITS)).toEqual({ width: 924, height: 1307 });
    expect(resizedImageSize(800, 600, STANDARD_LIMITS)).toEqual({ width: 800, height: 600 });
    // The longest capture fits the high-resolution limits as it is, whatever its shape.
    for (const [w, h] of [[1568, 1568], [1568, 64], [1568, 1100]]) expect(resizedImageSize(w, h, HIGH_RES_LIMITS)).toEqual({ width: w, height: h });
  });

  it('maps positions the model gives back to the image as sent', () => {
    // An unknown model sees a 1568 x 1568 capture smaller: its pixels are scaled back up.
    const seen = modelImageSize(1568, 1568, 'some-other-model');
    expect(seen.width).toBeLessThan(1568);
    const p = toSentPixels({ x: seen.width / 2, y: seen.height }, seen, { width: 1568, height: 1568 });
    expect(p.x).toBeCloseTo(784, 9);
    expect(p.y).toBeCloseTo(1568, 9);
    // Positions off the picture are clamped onto it.
    expect(toSentPixels({ x: -50, y: 1e9 }, seen, { width: 1568, height: 1568 })).toEqual({ x: 0, y: 1568 });

    const capture: SolveCapture = { imageBase64: 'AAAA', mediaType: 'image/png', width: 1568, height: 1568, typedText: [] };
    const r = result({ annotations: [note('a', [seen.width / 4, 0, seen.width / 2, seen.height / 2])], drawings: [drawing('line', [0, 0, seen.width, seen.height])] });
    const mapped = toCapturePixels(r, capture, 'some-other-model');
    expect(mapped.annotations[0].left).toBeCloseTo(392, 6);
    expect(mapped.annotations[0].bottom).toBeCloseTo(784, 6);
    expect(mapped.drawings[0].points.map((v) => Math.round(v))).toEqual([0, 0, 1568, 1568]);
    // The offered models see the capture as it is: nothing moves.
    expect(toCapturePixels(r, capture, 'claude-opus-5-5').annotations[0].left).toBeCloseTo(seen.width / 4, 9);
    // Without a picture, positions on it mean nothing.
    expect(toCapturePixels(r, { ...capture, imageBase64: '' }, 'claude-opus-5-5')).toMatchObject({ annotations: [], drawings: [] });
  });

  it('exposes the world rectangle the sent image covers, for a scaled capture too', () => {
    for (const zoom of [1, 0.37, 2.5, 1e-9, 1e9]) {
      // A region whose pixel size is rounded, at a zoom where the upscale cap or the long-side cap decides the scale.
      const region = { x: 13.3 / zoom, y: -7.1 / zoom, w: 777.7 / zoom, h: 333.3 / zoom };
      const { rect: grown, width, height, scale } = captureGeometry(region, zoom);
      const covered = capturedRect(grown, width, height, scale);
      expect(covered.x).toBe(grown.x);
      expect(covered.y).toBe(grown.y);
      expect(covered.w).toBeCloseTo(width / scale, 9);
      // The rounding of the pixel size is what separates the two, never more than a pixel.
      expect(Math.abs(covered.w - grown.w) * scale).toBeLessThanOrEqual(0.5 + 1e-9);
      const picture = solvePicture(width, height, covered) as SolvePicture;
      // Pixel (u, v) is where renderScene drew world (rect.x + u / scale, rect.y + v / scale).
      const p = pictureToWorld(picture, width / 2, height / 3);
      expect((p.x - grown.x) * scale).toBeCloseTo(width / 2, 6);
      expect((p.y - grown.y) * scale).toBeCloseTo(height / 3, 6);
      // In pixels of the picture (world numbers are huge or tiny at extreme zooms).
      const px = (p: { x: number; y: number }) => ({ u: (p.x - grown.x) * scale, v: (p.y - grown.y) * scale });
      const corner = px(pictureToWorld(picture, width, height));
      expect(corner.u).toBeCloseTo(width, 4);
      expect(corner.v).toBeCloseTo(height, 4);
      // Clamped onto the picture.
      const off = px(pictureToWorld(picture, -10, 1e9));
      expect(off.u).toBe(0);
      expect(off.v).toBeCloseTo(height, 4);
    }
    expect(solvePicture(0, 10, { x: 0, y: 0, w: 1, h: 1 })).toBeNull();
    expect(solvePicture(10, 10, undefined)).toBeNull();
    expect(solvePicture(10, 10, { x: 0, y: 0, w: NaN, h: 1 })).toBeNull();
  });
});

// ------------------------------------------------------------------ the picture

/** A picture of 1000 x 800 px covering a world rect at half that size (a capture scaled 2 px per unit) at x = 100, y = 50. */
const PICTURE: SolvePicture = { width: 1000, height: 800, rect: { x: 100, y: 50, w: 500, h: 400 } };

describe('writing on the picture', () => {
  it('maps an annotation’s pixel box to the world, exactly', () => {
    const source = annotationSource(PICTURE, note('a', [200, 100, 400, 300]));
    expect(source).toEqual({ x: 200, y: 100, w: 100, h: 100 });
  });

  it('writes each answer right next to its own problem', () => {
    // Three problems down the left half of a worksheet photo; free space to their right.
    const problems: [number, number, number, number][] = [
      [40, 40, 460, 200],
      [40, 300, 460, 460],
      [40, 560, 460, 720],
    ];
    const r = result({ annotations: problems.map((box, i) => note(`$x = ${i + 1}$`, box)) });
    const marks = markUpPicture(r, PICTURE, 1, []);
    expect(marks.unplaced).toEqual([]);
    const labels = texts(marks.elements);
    expect(labels.map((t) => t.text)).toEqual(['$x = 1$', '$x = 2$', '$x = 3$']);
    labels.forEach((label, i) => {
      const source = annotationSource(PICTURE, r.annotations[i]);
      const card = marks.elements.find((e) => e.type === 'rect' && e.group === label.group) as ShapeElement;
      // Beside its own problem: to the right, top-aligned, a small gap away; inside the picture.
      expect(card.x).toBeGreaterThan(source.x + source.w);
      expect(card.x - (source.x + source.w)).toBeLessThan(ANNOTATION_GAP_PX + 2);
      expect(Math.abs(card.y - source.y)).toBeLessThan(2);
      expect(rectContainsRect(PICTURE.rect, boxOf(card))).toBe(true);
      // Covers none of the problems.
      for (const box of problems) expect(overlap(boxOf(card), annotationSource(PICTURE, note('', box)))).toBe(false);
    });
  });

  it('never lets two annotations overlap, and keeps them inside or next to the picture', () => {
    // Twelve annotations that all belong to the same spot.
    const r = result({ annotations: Array.from({ length: 12 }, (_, i) => note(`note ${i}`, [450, 350, 550, 450], { side: 'below' })) });
    const marks = markUpPicture(r, PICTURE, 1, []);
    const cards = marks.elements.filter((e): e is ShapeElement => e.type === 'rect');
    expect(cards.length + marks.unplaced.length).toBe(12);
    expect(cards.length).toBeGreaterThan(6);
    for (let i = 0; i < cards.length; i++) {
      for (let j = i + 1; j < cards.length; j++) expect(overlap(boxOf(cards[i]), boxOf(cards[j])), `${i} ${j}`).toBe(false);
      const near = { x: PICTURE.rect.x - cards[i].w - 10, y: PICTURE.rect.y - cards[i].h - 10, w: PICTURE.rect.w + 2 * cards[i].w + 20, h: PICTURE.rect.h + 2 * cards[i].h + 20 };
      expect(rectContainsRect(near, boxOf(cards[i]))).toBe(true);
    }
  });

  it('keeps clear of what is written on the picture, but not of the photo it is on', () => {
    const photo = rect('photo', 90, 40, 520, 420);
    // Handwriting to the right of the problem: the side the model asked for is taken.
    const ink = rect('ink', 310, 100, 280, 60);
    const r = result({ annotations: [note('answer', [100, 100, 400, 220])] });
    const marks = markUpPicture(r, PICTURE, 1, [photo, ink]);
    const card = marks.elements.find((e) => e.type === 'rect') as ShapeElement;
    expect(overlap(boxOf(card), renderBounds(ink))).toBe(false);
    expect(overlap(boxOf(card), annotationSource(PICTURE, r.annotations[0]))).toBe(false);
  });

  it('gives annotations a light card, dark text and a type size that follows the picture on screen', () => {
    const r = result({ annotations: [note('x = 4', [0, 0, 100, 100], { color: 'ink' }), note('wrong sign', [600, 0, 700, 100], { color: 'red' })] });
    const marks = markUpPicture(r, PICTURE, 1, []);
    const [a, b] = texts(marks.elements);
    expect(a.style.stroke).toBe('#1b1b1f');
    expect(b.style.stroke).toBe('#e03131');
    const card = marks.elements.find((e) => e.type === 'rect' && e.group === a.group) as ShapeElement;
    expect(card.style.fill).toBe('#ffffffeb');
    expect(marks.elements.indexOf(card)).toBeLessThan(marks.elements.indexOf(a));
    expect(sanitizeElements(marks.elements)).toEqual(marks.elements);
    // 500 world units on screen at zoom 1 is 500 px: 2.2 % of it, within bounds.
    expect(annotationFontPx(PICTURE, 1)).toBe(ANNOTATION_FONT_MIN_PX);
    expect(annotationFontPx(PICTURE, 1.5)).toBe(17);
    expect(annotationFontPx(PICTURE, 100)).toBe(ANNOTATION_FONT_MAX_PX);
    // The same on screen at any zoom.
    for (const zoom of [1e-9, 1e9]) {
      const deep: SolvePicture = { ...PICTURE, rect: { x: 100 / zoom, y: 50 / zoom, w: 500 / zoom, h: 400 / zoom } };
      const t = texts(markUpPicture(r, deep, zoom, []).elements)[0];
      expect(t.style.fontSize * zoom).toBeCloseTo(a.style.fontSize, 6);
      expect(t.x * zoom).toBeCloseTo(a.x, 4);
    }
  });

  it('puts an annotation that finds no place in the answer column', () => {
    // Too long to fit anywhere near a tiny picture... at a zoom where its text is large.
    const tiny: SolvePicture = { width: 100, height: 100, rect: { x: 0, y: 0, w: 10, h: 10 } };
    const crowd = Array.from({ length: 24 }, (_, i) => note(`a much longer remark number ${i} that needs room`, [0, 0, 100, 100]));
    const marks = markUpPicture(result({ annotations: crowd }), tiny, 1, []);
    expect(marks.unplaced.length).toBeGreaterThan(0);
    const block = layoutSolveResult(result({ annotations: crowd }), tiny.rect, [], 1, { picture: tiny });
    const written = texts(block.elements).map((t) => t.text.replace(/\n/g, ' '));
    for (const a of crowd) expect(written).toContain(a.text);
    // Nothing written twice, nothing overlapping.
    expect(written).toHaveLength(crowd.length);
  });

  it('without a picture, annotations are lines of the answer column', () => {
    const block = buildSolveBlock(result({ answer: 'x = 4', annotations: [note('first: 3', [0, 0, 1, 1])] }), { x: 0, y: 0 }, 1);
    expect(texts(block.elements).map((t) => t.text)).toEqual(['Answer: x = 4', 'first: 3']);
  });
});

describe('drawings', () => {
  it('become the board’s own elements, styled as the tools make them, at the world position of their pixels', () => {
    const r = result({
      drawings: [
        drawing('pen', [0, 0, 100, 50, 200, 0], { color: 'blue', size: 'small' }),
        drawing('highlighter', [100, 100, 500, 100], { color: 'ink' }),
        drawing('ellipse', [300, 300, 100, 200]),
        drawing('rect', [0, 0, 1000, 800], { color: 'green', size: 'large' }),
        drawing('line', [0, 700, 400, 700]),
        drawing('arrow', [900, 100, 600, 300]),
        drawing('text', [600, 400], { text: 'sign!' }),
        drawing('note', [700, 500], { text: 'Check the units', color: 'ink' }),
      ],
    });
    const zoom = 2;
    const { elements } = markUpPicture(r, PICTURE, zoom, []);
    expect(elements.map((e) => e.type)).toEqual(['path', 'path', 'ellipse', 'rect', 'line', 'line', 'text', 'note']);
    const [pen, marker, ring, frame, line, arrow, label, sticky] = elements;
    const prefs = defaultPrefs();

    const p = pen as PathElement;
    expect(p.highlighter).toBe(false);
    expect(p.style).toEqual(styleForTool({ ...prefs, stroke: '#1971c2', strokeWidth: 2 }, zoom, 'pen'));
    expect([p.x, p.y, p.w, p.h]).toEqual([100, 50, 100, 25]);
    expect(p.points).toEqual([0, 0, 50, 25, 100, 0]);
    const m = marker as PathElement;
    expect(m.highlighter).toBe(true);
    expect(m.style.stroke).toBe(HIGHLIGHTER_DEFAULT_COLOR);
    expect(m.style.strokeWidth).toBeCloseTo((4 * 5) / zoom, 9);
    expect(boxOf(ring)).toEqual({ x: 150, y: 150, w: 100, h: 50 });
    expect(boxOf(frame)).toEqual(PICTURE.rect);
    expect(frame.style.strokeWidth).toBeCloseTo(8 / zoom, 9);
    expect(line.style).toMatchObject({ arrowStart: 'none', arrowEnd: 'none' });
    expect(arrow.style.arrowEnd).toBe('arrow');
    expect([label.x, label.y]).toEqual([400, 250]);
    expect((label as TextElement).text).toBe('sign!');
    expect(sticky.style.fill).toBe(NOTE_DEFAULT_FILL);
    expect((sticky as ShapeElement).text).toBe('Check the units');
    expect([sticky.x, sticky.y]).toEqual([450, 300]);
    expect(sanitizeElements(elements)).toEqual(elements);
  });

  it('draws a sketch of the figure frame into the answer column, and never more than there is', () => {
    const r = result({
      answer: 'x = 4',
      drawings: [
        drawing('pen', [0, 0, 400, 300], { frame: 'figure' }),
        drawing('text', [200, 150], { frame: 'figure', text: 'slope' }),
        drawing('pen', [0, 0, 10, 10]),
      ],
    });
    const block = buildSolveBlock(r, { x: 0, y: 0 }, 1);
    const paths = block.elements.filter((e) => e.type === 'path');
    // The picture's drawing has no picture to go on.
    expect(paths).toHaveLength(1);
    expect([paths[0].w, paths[0].h]).toEqual([400, 300]);
    const answer = texts(block.elements).find((t) => t.text === 'Answer: x = 4') as TextElement;
    expect(paths[0].y).toBeGreaterThan(answer.y + answer.h);
  });
});

describe('the whole block with a picture', () => {
  it('keeps the column clear of the marks, and the bounds cover both', () => {
    const region = { x: 120, y: 70, w: 460, h: 360 };
    const r = result({
      answer: 'x = 4',
      steps: [{ title: 'a', text: 'b', math: '' }],
      annotations: [note('x = 4', [40, 700, 300, 790], { side: 'below' })],
      drawings: [drawing('line', [0, 790, 1000, 790])],
    });
    const block = layoutSolveResult(r, region, [], 1, { picture: PICTURE });
    const card = block.elements.find((e) => e.type === 'rect' && e.group !== undefined && texts(block.elements).some((t) => t.group === e.group && t.text === 'x = 4')) as WBElement;
    const column = block.elements.filter((e) => e.type === 'text' && (e as TextElement).text === 'a');
    expect(column).toHaveLength(1);
    expect(overlap(renderBounds(column[0]), renderBounds(card))).toBe(false);
    const all = contentBounds(block.elements) as Rect;
    expect(block.bounds).toEqual(all);
  });
});

describe('LaTeX figures in the column', () => {
  it('shows page 1 of the PDF, sized from its page size, below the rest', () => {
    const figures = [
      { assetId: 'pdf-1', title: 'Triangle', width: 144, height: 108 },
      { assetId: 'pdf-2', title: '', width: 2000, height: 100 },
      { assetId: 'pdf-3', title: '', width: 0, height: 100 },
    ];
    const block = buildSolveBlock(result({ answer: 'x = 4' }), { x: 0, y: 0 }, 1, figures);
    const images = block.elements.filter((e): e is ImageElement => e.type === 'image');
    expect(images.map((i) => [i.assetId, i.page])).toEqual([
      ['pdf-1', 1],
      ['pdf-2', 1],
    ]);
    // 144 x 108 pt is 192 x 144 px: enlarged by 1.5 at most.
    expect(images[0].w).toBeCloseTo(288, 6);
    expect(images[0].w / images[0].h).toBeCloseTo(4 / 3, 9);
    expect(images[1].w).toBeCloseTo(FIGURE_MAX_W_PX, 6);
    for (const image of images) expect(image.h).toBeLessThanOrEqual(FIGURE_MAX_H_PX + 1e-9);
    expect(images[0].style.opacity).toBe(1);
    const title = texts(block.elements).find((t) => t.text === 'Triangle') as TextElement;
    expect(title.y + title.h).toBeLessThanOrEqual(images[0].y);
    expect(sanitizeElements(block.elements)).toEqual(block.elements);
  });
});

describe('room around what Solve writes on the picture', () => {
  it('gives a card padding around its text, more at the sides', () => {
    const marks = markUpPicture(result({ annotations: [note('incorrect: should be $0$', [100, 100, 300, 160], { color: 'red' })] }), PICTURE, 1, []);
    const label = texts(marks.elements)[0];
    const card = marks.elements.find((e) => e.type === 'rect' && e.group === label.group) as ShapeElement;
    expect(label.x - card.x).toBeCloseTo(ANNOTATION_PAD_X_PX, 6);
    expect(card.x + card.w - (label.x + label.w)).toBeCloseTo(ANNOTATION_PAD_X_PX, 6);
    expect(label.y - card.y).toBeCloseTo(ANNOTATION_PAD_Y_PX, 6);
    expect(ANNOTATION_PAD_X_PX).toBeGreaterThanOrEqual(8);
    expect(ANNOTATION_FONT_MIN_PX).toBeGreaterThanOrEqual(14);
  });

  it('keeps a card its gap away from the ellipse drawn around the mistake, not only from the mistake', () => {
    // The mistake, and an ellipse that reaches well beyond its box on every side.
    const mistake: [number, number, number, number] = [200, 300, 400, 360];
    const r = result({
      annotations: [note('incorrect: should be $e^x$', mistake, { color: 'red' })],
      drawings: [drawing('ellipse', [170, 280, 430, 380])],
    });
    const marks = markUpPicture(r, PICTURE, 1, []);
    const ellipse = marks.elements.find((e) => e.type === 'ellipse') as ShapeElement;
    const card = marks.elements.find((e) => e.type === 'rect') as ShapeElement;
    const around = renderBounds(ellipse);
    expect(overlap(boxOf(card), around)).toBe(false);
    // To the right of the ellipse, one gap away, on its line: the two are about the same height.
    expect(card.x - (around.x + around.w)).toBeGreaterThanOrEqual(ANNOTATION_GAP_PX - 1e-6);
    expect(card.x - (around.x + around.w)).toBeLessThan(ANNOTATION_GAP_PX + 2);
    expect(card.y + card.h / 2).toBeCloseTo(around.y + around.h / 2, 6);
    // A mark that is not around the content (a long arrow across the picture) does not move the card away.
    const far = markUpPicture(result({ annotations: r.annotations, drawings: [drawing('arrow', [0, 330, 1000, 330])] }), PICTURE, 1, []);
    const beside = far.elements.find((e) => e.type === 'rect') as ShapeElement;
    const source = annotationSource(PICTURE, r.annotations[0]);
    expect(rectContainsRect({ x: source.x - 400, y: source.y - 100, w: source.w + 800, h: source.h + 200 }, boxOf(beside))).toBe(true);
  });
});

describe('the result after an equal sign', () => {
  const style = { ...styleForTool(defaultPrefs(), 1, 'text'), fontSize: 40 };
  /** A typed line that ends in an equal sign, inside the picture. */
  const typed = (text: string, x = 150, y = 200): TextElement => createText({ x, y }, text, style);
  const value = (text: string, box: [number, number, number, number], extra: Partial<SolveAnnotation> = {}): SolveAnnotation => note(text, box, { kind: 'result', ...extra });
  /** The pixel box (picture pixels are half a world unit) of a world rectangle. */
  const pixels = (b: Rect): [number, number, number, number] => [(b.x - 100) * 2, (b.y - 50) * 2, (b.x + b.w - 100) * 2, (b.y + b.h - 50) * 2];

  it('reads the kind, and drops an equal sign the value starts with', () => {
    const r = sanitizeSolveResult({
      annotations: [
        { kind: 'Result', text: '$= 7$', color: 'ink', left: 0, top: 0, right: 10, bottom: 10, side: 'right' },
        { kind: 'result', text: '= 12', color: 'ink', left: 0, top: 0, right: 10, bottom: 10, side: 'right' },
        { kind: 'result', text: '=', color: 'ink', left: 0, top: 0, right: 10, bottom: 10, side: 'right' },
        { kind: 'sticker', text: '$x = 4$', color: 'ink', left: 0, top: 0, right: 10, bottom: 10, side: 'right' },
        { text: 'units missing', color: 'red', left: 0, top: 0, right: 10, bottom: 10, side: 'right' },
      ],
    });
    expect(r.annotations.map((a) => [a.kind, a.text])).toEqual([
      ['result', '$7$'],
      ['result', '12'],
      ['note', '$x = 4$'],
      ['note', 'units missing'],
    ]);
  });

  it('is offered with the annotations, and explained', () => {
    const offered = buildSolveSchema({ annotate: true, figures: false }) as unknown as Json;
    const kind = (((offered.properties as Json).annotations as Json).items as Json).properties as Json;
    expect((kind.kind as Json).enum).toEqual(['note', 'result', 'correct', 'incorrect']);
    expect(buildSystemPrompt(DEFAULT_SOLVE_OPTIONS, { annotate: true, figures: false })).toContain('kind "result"');
    expect(buildSystemPrompt(DEFAULT_SOLVE_OPTIONS, { annotate: false, figures: false })).not.toContain('kind "result"');
  });

  it('is written straight after typed text that ends in an equal sign, in its size, and not on a card', () => {
    const line = typed('3 + 4 =');
    // The model's box is a little off: the typed line itself decides.
    const b = boxOf(line);
    const r = result({ answer: '$7$', annotations: [value('$7$', pixels({ x: b.x + 6, y: b.y - 5, w: b.w - 20, h: b.h + 8 }))] });
    const marks = markUpPicture(r, PICTURE, 1, [line]);
    expect(marks.unplaced).toEqual([]);
    expect(marks.elements.filter((e) => e.type === 'rect')).toEqual([]);
    const [written] = texts(marks.elements);
    expect(written.text).toBe('$7$');
    expect(written.group).toBeUndefined();
    expect(written.style.fontSize).toBe(40);
    expect(written.style.stroke).toBe('#2f9e44');
    // Just after the equal sign: a third of the font size away, on the same line.
    expect(written.x - (line.x + line.w)).toBeCloseTo(12, 6);
    expect(written.y + written.h / 2).toBeCloseTo(line.y + line.h / 2, 6);
    expect(sanitizeElements(marks.elements)).toEqual(marks.elements);
  });

  it('follows the last line of typed text with several lines', () => {
    const line = typed('Work out\n12 x 12 =');
    const marks = markUpPicture(result({ annotations: [value('144', pixels(boxOf(line)))] }), PICTURE, 1, [line]);
    const [written] = texts(marks.elements);
    // On the second line, after its end (which is where the element ends: it is the longer line).
    expect(written.y + written.h / 2).toBeCloseTo(line.y + (line.h * 3) / 4, 6);
    expect(written.x - (line.x + line.w)).toBeCloseTo(12, 6);
    // A shorter last line that is a display formula sits in the middle of the element: the value follows it there.
    const centred = typed('The sum of the first hundred whole numbers\n$$S =$$');
    const [after] = texts(markUpPicture(result({ annotations: [value('5050', pixels(boxOf(centred)))] }), PICTURE, 1, [centred]).elements);
    expect(after.x).toBeLessThan(centred.x + centred.w);
    expect(after.x).toBeGreaterThan(centred.x + centred.w / 2);
  });

  it('goes beside handwriting, in a size taken from its height and up against its last stroke', () => {
    // Strokes of a handwritten "3 + 4 =": the model's box ends short of the equal sign.
    const strokes = [rect('three', 200, 200, 30, 50), rect('plus', 250, 210, 30, 30), rect('four', 300, 200, 30, 50), rect('equals', 350, 215, 30, 20)];
    const r = result({ annotations: [value('$7$', pixels({ x: 198, y: 198, w: 160, h: 54 }))] });
    const marks = markUpPicture(r, PICTURE, 1, strokes);
    const [written] = texts(marks.elements);
    // 60 % of the 54 px the writing is high.
    expect(written.style.fontSize).toBeCloseTo(32.4, 6);
    expect(written.x).toBeGreaterThan(380);
    expect(written.x - 380).toBeLessThan(15);
    expect(written.y + written.h / 2).toBeCloseTo(225, 6);
    // Never larger than a heading, however tall the box.
    const tall = markUpPicture(result({ annotations: [value('$7$', [0, 0, 400, 700])] }), PICTURE, 1, []);
    expect(texts(tall.elements)[0].style.fontSize).toBe(RESULT_FONT_MAX_PX);
    // The same on screen at any zoom.
    for (const zoom of [1e-9, 1e9]) {
      const deep: SolvePicture = { ...PICTURE, rect: { x: 100 / zoom, y: 50 / zoom, w: 500 / zoom, h: 400 / zoom } };
      const t = texts(markUpPicture(r, deep, zoom, []).elements)[0];
      expect(t.style.fontSize * zoom).toBeCloseTo(32.4, 6);
    }
  });

  it('goes on a card instead when the line was not left open after all', () => {
    const line = typed('3 + 4 =');
    const more = rect('more writing', line.x + line.w + 5, line.y, 200, line.h);
    const marks = markUpPicture(result({ annotations: [value('$7$', pixels(boxOf(line)))] }), PICTURE, 1, [line, more]);
    const card = marks.elements.find((e) => e.type === 'rect') as ShapeElement;
    expect(card).toBeDefined();
    expect(texts(marks.elements)[0].group).toBe(card.group);
    expect(overlap(boxOf(card), renderBounds(more))).toBe(false);
  });

  it('keeps the notes clear of it, and stays out of the answer column', () => {
    const line = typed('3 + 4 =');
    const box = pixels(boxOf(line));
    const r = result({ answer: '$7$', annotations: [value('$7$', box), note('check the sign', box)] });
    const marks = markUpPicture(r, PICTURE, 1, [line]);
    const written = texts(marks.elements).find((t) => t.group === undefined) as TextElement;
    const card = marks.elements.find((e) => e.type === 'rect') as ShapeElement;
    expect(overlap(boxOf(card), renderBounds(written))).toBe(false);
    // Without a picture the value is in the answer box only: no loose line for it.
    const column = buildSolveBlock(r, { x: 0, y: 0 }, 1);
    expect(texts(column.elements).map((t) => t.text)).toEqual(['Answer: $7$', 'check the sign']);
    // With one, the answer box is still there, under the work.
    const block = layoutSolveResult(r, PICTURE.rect, [line], 1, { picture: PICTURE });
    expect(texts(block.elements).map((t) => t.text)).toEqual(expect.arrayContaining(['$7$', 'Answer: $7$']));
  });
});

describe('text beside a formula', () => {
  it('gets the space a reply left out between a word and the formula after it', () => {
    expect(spaceBeforeMath('incorrect: should be$0$')).toBe('incorrect: should be $0$');
    expect(spaceBeforeMath('gives$x$. Then substitute$u = 2x$, so')).toBe('gives $x$. Then substitute $u = 2x$, so');
    expect(spaceBeforeMath('it is$\\frac{1}{2}$')).toBe('it is $\\frac{1}{2}$');
    // What continues the word stays attached; so does text that already has its space, and text without maths.
    for (const kept of ['5 cm$^2$', 'H$_2$O', 'f$(x)$', 'should be $0$', '($x$)', '$a$$b$', 'costs $5 and $10', 'no maths', '$$x^2$$']) expect(spaceBeforeMath(kept)).toBe(kept);
    expect(sanitizeSolveResult({ answer: 'should be$0$', steps: [{ title: '', text: 'gives$x$', math: '' }] })).toMatchObject({ answer: 'should be $0$', steps: [{ text: 'gives $x$' }] });
  });
});

describe('a request to make something', () => {
  it('is told to reply with the thing alone: no steps, no answer', () => {
    expect(SOLVE_SYSTEM_PROMPT).toContain('the thing you make is the whole reply');
    expect(SOLVE_SYSTEM_PROMPT).toContain('return "steps": [] and "answer": ""');
  });
});

describe('grading: a check mark or a cross beside every graded item', () => {
  const style = { ...styleForTool(defaultPrefs(), 1, 'text'), fontSize: 28 };
  const typed = (text: string, x: number, y: number): TextElement => createText({ x, y }, text, style);
  /** The pixel box (picture pixels are half a world unit) of a world rectangle. */
  const pixels = (b: Rect): [number, number, number, number] => [(b.x - 100) * 2, (b.y - 50) * 2, (b.x + b.w - 100) * 2, (b.y + b.h - 50) * 2];
  const verdict = (kind: 'correct' | 'incorrect', el: WBElement, text = ''): SolveAnnotation => note(text, pixels(boxOf(el)), { kind, color: 'ink' });
  /** The marks of a mark-up: each the bounds and colour of one group of two strokes. */
  const marksOf = (els: readonly WBElement[]): { box: Rect; color: string }[] => {
    const groups = new Map<string, WBElement[]>();
    for (const el of els) if (el.type === 'line' && el.group) groups.set(el.group, [...(groups.get(el.group) ?? []), el]);
    return [...groups.values()].map((g) => {
      expect(g).toHaveLength(2);
      const x0 = Math.min(...g.map((e) => e.x));
      const y0 = Math.min(...g.map((e) => e.y));
      return { box: { x: x0, y: y0, w: Math.max(...g.map((e) => e.x + e.w)) - x0, h: Math.max(...g.map((e) => e.y + e.h)) - y0 }, color: g[0].style.stroke };
    });
  };
  /** Six statements in two columns, as on a worksheet. */
  const sheet = (): TextElement[] => [
    typed('$2x = 2$', 130, 90),
    typed('$x^2 = 2x$', 130, 190),
    typed('$e^x = e^x$', 130, 290),
    typed('$2e = 0$', 380, 90),
    typed('$x^3 = 3x^2$', 380, 190),
    typed('$5 = 0$', 380, 290),
  ];

  it('reads the verdicts: no words on a correct one, only the correction on an incorrect one', () => {
    const box = { color: 'ink', left: 0, top: 0, right: 10, bottom: 10, side: 'right' };
    const r = sanitizeSolveResult({
      annotations: [
        { kind: 'correct', text: 'correct', ...box },
        { kind: 'incorrect', text: 'Incorrect: should be $0$', ...box },
        { kind: 'incorrect', text: '', ...box },
        // A reply that says the verdict in a note still gets the mark.
        { kind: 'note', text: 'Correct', ...box },
        { kind: 'note', text: 'wrong.', ...box },
        { kind: 'note', text: 'correct to 3 places', ...box },
        { kind: 'note', text: 'incorrect: should be $e^x$', ...box },
        { kind: 'note', text: 'wrong sign here', ...box },
      ],
    });
    expect(r.annotations.map((a) => [a.kind, a.text])).toEqual([
      ['correct', ''],
      ['incorrect', 'should be $0$'],
      ['incorrect', ''],
      ['correct', ''],
      ['incorrect', ''],
      ['note', 'correct to 3 places'],
      ['incorrect', 'should be $e^x$'],
      ['note', 'wrong sign here'],
    ]);
  });

  it('is explained with the annotations', () => {
    expect(buildSystemPrompt(DEFAULT_SOLVE_OPTIONS, { annotate: true, figures: false })).toContain('exactly one annotation of kind "correct" or "incorrect"');
    expect(buildSystemPrompt(DEFAULT_SOLVE_OPTIONS, { annotate: false, figures: false })).not.toContain('kind "correct"');
  });

  it('draws one green check mark after each correct item: all one size, level with their items, in one line per column, and no cards', () => {
    const items = sheet();
    const marks = markUpPicture(result({ annotations: items.map((el) => verdict('correct', el)) }), PICTURE, 1, items);
    expect(marks.unplaced).toEqual([]);
    expect(marks.elements.every((el) => el.type === 'line')).toBe(true);
    const drawn = marksOf(marks.elements);
    expect(drawn).toHaveLength(6);
    for (const [i, m] of drawn.entries()) {
      const item = renderBounds(items[i]);
      expect(m.color).toBe('#2f9e44');
      // Straight after its item, and level with it.
      expect(m.box.x).toBeGreaterThan(item.x + item.w);
      expect(m.box.x - (item.x + item.w)).toBeLessThan(3 * VERDICT_MAX_PX);
      expect(Math.abs(m.box.y + m.box.h / 2 - (item.y + item.h / 2))).toBeLessThan(m.box.h / 2);
      for (const other of items) expect(overlap(m.box, renderBounds(other))).toBe(false);
      expect(m.box.h).toBeGreaterThanOrEqual(VERDICT_MIN_PX * 0.7);
      expect(m.box.h).toBeLessThanOrEqual(VERDICT_MAX_PX);
    }
    // One size for every mark.
    for (const m of drawn) expect(m.box.h).toBeCloseTo(drawn[0].box.h, 5);
    // The marks of a column stand in one line.
    for (const col of [drawn.slice(0, 3), drawn.slice(3)]) for (const m of col) expect(m.box.x).toBeCloseTo(col[0].box.x, 5);
    expect(drawn[3].box.x).toBeGreaterThan(drawn[0].box.x + 100);
  });

  it('keeps the mark of a much longer line at that line\'s own end', () => {
    const items = [typed('$1 = 1$', 130, 90), typed('$1 + 1 + 1 + 1 + 1 + 1 + 1 + 1 = 8$', 130, 190)];
    const drawn = marksOf(markUpPicture(result({ annotations: items.map((el) => verdict('correct', el)) }), PICTURE, 1, items).elements);
    expect(drawn).toHaveLength(2);
    for (const [i, m] of drawn.entries()) {
      const item = renderBounds(items[i]);
      expect(m.box.x).toBeGreaterThan(item.x + item.w);
      expect(m.box.x - (item.x + item.w)).toBeLessThan(VERDICT_MAX_PX);
    }
  });

  it('draws a red cross on a wrong item and writes its correction after it in red, clear of everything', () => {
    const items = sheet();
    const annotations = items.map((el, i) => (i === 3 ? verdict('incorrect', el, 'should be $0$… it is') : verdict('correct', el)));
    const marks = markUpPicture(result({ annotations }), PICTURE, 1, items);
    const drawn = marksOf(marks.elements);
    expect(drawn.map((m) => m.color)).toEqual(['#2f9e44', '#2f9e44', '#2f9e44', '#e03131', '#2f9e44', '#2f9e44']);
    const written = texts(marks.elements);
    expect(written).toHaveLength(1);
    expect(written[0].text).toBe('should be $0$… it is');
    expect(written[0].style.stroke).toBe('#e03131');
    const b = renderBounds(written[0]);
    expect(b.x).toBeGreaterThan(drawn[3].box.x + drawn[3].box.w);
    for (const el of items) expect(overlap(b, renderBounds(el))).toBe(false);
    for (const m of drawn) expect(overlap(b, m.box)).toBe(false);
    // No card: the correction is plain text.
    expect(marks.elements.some((el) => el.type === 'rect')).toBe(false);
    expect(marks.unplaced).toEqual([]);
  });

  it('puts the marks on the left when writing stands right after the items', () => {
    const items = [typed('$2 + 2 = 4$', 300, 100), typed('$3 + 3 = 6$', 300, 200)];
    const beside = items.map((el) => {
      const b = renderBounds(el);
      return typed('next problem', b.x + b.w + 6, el.y);
    });
    const marks = markUpPicture(result({ annotations: items.map((el) => verdict('correct', el)) }), PICTURE, 1, [...items, ...beside]);
    const drawn = marksOf(marks.elements);
    expect(drawn).toHaveLength(2);
    for (const [i, m] of drawn.entries()) expect(m.box.x + m.box.w).toBeLessThan(renderBounds(items[i]).x);
  });

  it('never puts a mark between two columns that stand close together: the left column is marked on its left, the right one on its right', () => {
    const leftCol = [typed('$2x = 2$', 200, 90), typed('$x^2 = 2x$', 200, 190), typed('$e^x = e^x$', 200, 290)];
    const edge = Math.max(...leftCol.map((el) => renderBounds(el).x + renderBounds(el).w));
    // The right column starts where a mark would only just fit.
    const rightCol = [typed('$2e = 0$', edge + 45, 90), typed('$x^3 = 3x^2$', edge + 45, 190), typed('$5 = 0$', edge + 45, 290)];
    const items = [...leftCol, ...rightCol];
    const drawn = marksOf(markUpPicture(result({ annotations: items.map((el) => verdict('correct', el)) }), { width: 2000, height: 800, rect: { x: 100, y: 50, w: 1000, h: 400 } }, 1, items).elements);
    expect(drawn).toHaveLength(6);
    const gapLeft = Math.min(...leftCol.map((el) => renderBounds(el).x));
    const gapRight = Math.max(...rightCol.map((el) => renderBounds(el).x + renderBounds(el).w));
    for (const m of drawn.slice(0, 3)) expect(m.box.x + m.box.w).toBeLessThan(gapLeft);
    for (const m of drawn.slice(3)) {
      // Each after its own item, on the outer side.
      expect(m.box.x).toBeGreaterThan(edge + 45);
    }
    expect(Math.min(...drawn.slice(3).map((m) => m.box.x))).toBeGreaterThan(renderBounds(rightCol[0]).x + renderBounds(rightCol[0]).w);
    expect(Math.max(...drawn.map((m) => m.box.x))).toBeLessThan(gapRight + 3 * VERDICT_MAX_PX);
    // The marks of a column are on one side and in one line.
    for (const col of [drawn.slice(0, 3), drawn.slice(3)]) for (const m of col) expect(m.box.x).toBeCloseTo(col[0].box.x, 5);
  });

  it('keeps every mark on the right when the columns stand well apart', () => {
    const items = [typed('$2x = 2$', 200, 90), typed('$5 = 0$', 200, 190), typed('$2e = 0$', 520, 90), typed('$7 = 7$', 520, 190)];
    const drawn = marksOf(markUpPicture(result({ annotations: items.map((el) => verdict('correct', el)) }), { width: 2000, height: 800, rect: { x: 100, y: 50, w: 1000, h: 400 } }, 1, items).elements);
    for (const [i, m] of drawn.entries()) expect(m.box.x).toBeGreaterThan(renderBounds(items[i]).x + renderBounds(items[i]).w);
  });

  it('marks a photo by the boxes alone, and keeps a note clear of the marks', () => {
    const annotations = [
      note('', [100, 100, 400, 160], { kind: 'correct' }),
      note('', [100, 300, 420, 360], { kind: 'incorrect' }),
      note('units missing', [100, 300, 420, 360], { color: 'red' }),
    ];
    const marks = markUpPicture(result({ annotations }), PICTURE, 1, []);
    const drawn = marksOf(marks.elements);
    expect(drawn.map((m) => m.color)).toEqual(['#2f9e44', '#e03131']);
    // After the boxes (pixels are half a world unit: the boxes end at x = 300 and 310).
    expect(drawn[0].box.x).toBeGreaterThan(300);
    expect(drawn[1].box.x).toBeGreaterThan(310);
    const card = marks.elements.find((el) => el.type === 'rect');
    expect(card).toBeDefined();
    for (const m of drawn) expect(overlap(boxOf(card as WBElement), m.box)).toBe(false);
  });

  it('without a picture says only the corrections, as notes in the column', () => {
    const annotations = [note('', [0, 0, 10, 10], { kind: 'correct' }), note('should be $0$', [0, 0, 10, 10], { kind: 'incorrect' })];
    const block = buildSolveBlock(result({ answer: '1 of 2 correct', annotations }), { x: 0, y: 0 }, 1);
    expect(block.elements.some((el) => el.type === 'line')).toBe(false);
    expect(texts(block.elements).filter((t) => t.text.includes('should be $0$'))).toHaveLength(1);
  });
});
