/**
 * Solve changing what is already on the board: the reply's "edits", the list of
 * elements the model is told about, what the edits do to the board, and the
 * session applying them with the answer as one undo step. No network, no DOM.
 */
import { describe, expect, it } from 'vitest';
import type { App, ToastKind } from '../src/app';
import { createImage, createLine, createPath, createShape, createText, defaultPrefs, styleForTool } from '../src/core/elements';
import { Store } from '../src/core/store';
import type { Rect, WBElement } from '../src/core/types';
import { applyOptions, buildSolveParams, toCapturePixels } from '../src/solve/client';
import { afterEdits, applyEdits, editablesOf, NO_EDIT_TARGETS } from '../src/solve/edits';
import type { SolveBlock } from '../src/solve/layout';
import { buildSystemPrompt, buildUserContent, EDIT_PROMPT } from '../src/solve/prompt';
import { buildSolveSchema, isEmptyResult, sanitizeSolveResult } from '../src/solve/schema';
import { SolveSession } from '../src/solve/session';
import { DEFAULT_SOLVE_OPTIONS, type SolveCapture, type SolveEdit, type SolveResult, type SolveSettings } from '../src/solve/types';
import { modelImageSize, solvePicture, type SolvePicture } from '../src/solve/vision';
import { ids, rect } from './helpers';

const PEN = styleForTool(defaultPrefs(), 1, 'pen');
const TEXT = styleForTool(defaultPrefs(), 1, 'text');
const SHAPE = styleForTool(defaultPrefs(), 1, 'rect');

/** A picture of world (100, 200) .. (500, 400), sent at twice that size. */
const PICTURE: SolvePicture = solvePicture(800, 400, { x: 100, y: 200, w: 400, h: 200 })!;

function result(extra: Partial<SolveResult> = {}): SolveResult {
  return { problem: '', steps: [], answer: '', annotations: [], drawings: [], graphs: [], diagrams: [], figures: [], edits: [], ...extra };
}

function edit(extra: Partial<SolveEdit>): SolveEdit {
  return { action: 'delete', element: '', left: 0, top: 0, right: 0, bottom: 0, text: '', color: 'keep', dx: 0, dy: 0, ...extra };
}

/** A pen stroke along the diagonal of a world rectangle. */
function stroke(r: Rect): WBElement {
  return createPath(
    [
      { x: r.x, y: r.y },
      { x: r.x + r.w / 2, y: r.y + r.h / 2 },
      { x: r.x + r.w, y: r.y + r.h },
    ],
    PEN,
    false,
  );
}

describe('the reply: "edits"', () => {
  it('are part of the reply only when Solve may write on the board', () => {
    const offered = buildSolveSchema({ annotate: true, figures: false });
    expect(Object.keys(offered.properties)).toContain('edits');
    expect(Object.keys(buildSolveSchema({ annotate: false, figures: false }).properties)).not.toContain('edits');
    expect(buildSystemPrompt(DEFAULT_SOLVE_OPTIONS, { annotate: true, figures: false })).toContain(EDIT_PROMPT);
    expect(buildSystemPrompt(DEFAULT_SOLVE_OPTIONS, { annotate: false, figures: false })).not.toContain('Changing the board');
  });

  it('are cleaned: handles and boxes, "keep", and edits that change nothing', () => {
    const clean = sanitizeSolveResult({
      edits: [
        { action: 'delete', element: ' e3 ', left: 0, top: 0, right: 0, bottom: 0, text: 'ignored', color: 'red', dx: 5, dy: 5 },
        { action: 'delete', element: '', left: 90, top: 60, right: 10, bottom: 20 },
        { action: 'update', element: 'e1', text: '$x = 4$', color: 'keep', dx: 0, dy: 0 },
        { action: 'update', element: 'e2', text: '', color: 'green', dx: '-12', dy: 3 },
        { action: 'update', element: 'e2', text: '', color: 'keep', dx: 0, dy: 0 }, // changes nothing
        { action: 'delete', element: '', left: 5, top: 5, right: 5, bottom: 50 }, // no handle, no box
        { action: 'erase', element: 'e1' }, // not an action
        { action: 'delete', element: 'the title' }, // not a handle, and no box
        'delete e1',
      ],
    }).edits;
    expect(clean).toEqual([
      edit({ action: 'delete', element: 'e3' }),
      edit({ action: 'delete', left: 10, top: 20, right: 90, bottom: 60 }),
      edit({ action: 'update', element: 'e1', text: '$x = 4$' }),
      edit({ action: 'update', element: 'e2', color: 'green', dx: -12, dy: 3 }),
    ]);
    expect(sanitizeSolveResult({ answer: 'x' }).edits).toEqual([]);
    // A reply that only changes the board is an answer.
    expect(isEmptyResult(sanitizeSolveResult({ edits: [{ action: 'delete', element: 'e1' }] }))).toBe(false);
    expect(isEmptyResult(sanitizeSolveResult({ edits: [{ action: 'erase', element: 'e1' }] }))).toBe(true);
    expect(sanitizeSolveResult({ edits: Array.from({ length: 500 }, () => ({ action: 'delete', element: 'e1' })) }).edits).toHaveLength(40);
  });

  it('are dropped when Solve may not write on the board, and count as a reply when work is hidden', () => {
    const r = result({ steps: [{ title: '', text: 'done', math: '' }], edits: [edit({ element: 'e1' })] });
    expect(applyOptions(r, DEFAULT_SOLVE_OPTIONS, { annotate: false, figures: false }).edits).toEqual([]);
    const quiet = applyOptions(r, { ...DEFAULT_SOLVE_OPTIONS, showWork: false }, { annotate: true, figures: false });
    expect(quiet.edits).toHaveLength(1);
    expect(quiet.steps).toEqual([]);
  });

  it('have their positions mapped from the picture the model saw to the picture that was sent', () => {
    const capture: SolveCapture = { imageBase64: 'AAAA', mediaType: 'image/png', width: 3000, height: 1500, typedText: [] };
    const seen = modelImageSize(3000, 1500, 'some-other-model');
    expect(seen.width).toBeLessThan(3000);
    const k = 3000 / seen.width;
    const r = result({ edits: [edit({ action: 'update', left: 10, top: 20, right: 110, bottom: 60, color: 'red', dx: -40, dy: 10 })] });
    const [mapped] = toCapturePixels(r, capture, 'some-other-model').edits;
    expect(mapped.left).toBeCloseTo(10 * k, 6);
    expect(mapped.bottom).toBeCloseTo(60 * k, 6);
    // A move is a distance: scaled, and never clamped into the picture.
    expect(mapped.dx).toBeCloseTo(-40 * k, 6);
    expect(mapped.dy).toBeCloseTo(10 * k, 6);
    expect(toCapturePixels(r, { ...capture, imageBase64: '' }, 'some-other-model').edits).toEqual([]);
  });
});

describe('editablesOf: what the model is told it can name', () => {
  const title = createText({ x: 120, y: 210 }, 'Homework 3', TEXT);
  const box = createShape('rect', { x: 300, y: 300, w: 100, h: 50 }, SHAPE);
  const arrow = createLine({ x: 150, y: 350 }, { x: 250, y: 350 }, { ...styleForTool(defaultPrefs(), 1, 'arrow'), arrowEnd: 'arrow' });
  const ink = stroke({ x: 200, y: 250, w: 40, h: 20 });
  const marker = createPath([{ x: 400, y: 260 }, { x: 460, y: 260 }], PEN, true);
  const locked = { ...createShape('note', { x: 420, y: 320, w: 60, h: 60 }, SHAPE), locked: true };
  const outside = createText({ x: 900, y: 900 }, 'elsewhere', TEXT);
  const all: WBElement[] = [box, ink, arrow, title, marker, locked, outside];

  it('lists typed and drawn elements in reading order, without pen strokes, locked ones and what lies outside', () => {
    const { listed, ids: map } = editablesOf(all, PICTURE);
    expect(listed.map((e) => `${e.ref} ${e.kind}`)).toEqual(['e1 text', 'e2 highlighter stroke', 'e3 rectangle', 'e4 arrow']);
    expect(listed[0].text).toBe('Homework 3');
    expect(map.get('e3')).toBe(box.id);
    expect(map.get('e4')).toBe(arrow.id);
    // Boxes are pixels of the picture as sent: world (300, 300, 100 x 50) at 2 px per unit, from (100, 200).
    expect(listed[2]).toMatchObject({ left: 400, top: 200, right: 600, bottom: 300 });
  });

  it('lists nothing without a picture', () => {
    expect(editablesOf(all, null)).toBe(NO_EDIT_TARGETS);
  });

  it('goes into the request with boxes in the pixels the model sees', () => {
    const { listed } = editablesOf(all, PICTURE);
    const capture: SolveCapture = { imageBase64: 'AAAA', mediaType: 'image/png', width: 800, height: 400, typedText: [], editable: listed };
    const text = (c: SolveCapture, annotate: boolean) => {
      const blocks = buildUserContent(c, { annotate, model: 'claude-opus-5-5' });
      const last = blocks[blocks.length - 1];
      return last.type === 'text' ? last.text : '';
    };
    const told = text(capture, true);
    expect(told).toContain('Elements in the picture that "edits" can name');
    expect(told).toContain('e1 text [40, 20, ');
    expect(told).toContain('"Homework 3"');
    expect(told).toContain('e3 rectangle [400, 200, 600, 300]');
    expect(told.trimEnd().endsWith('e4 arrow [100, 300, 300, 300]')).toBe(true);
    // Not when Solve may not write on the board, and not when there is nothing to name.
    expect(text(capture, false)).not.toContain('e1 text');
    expect(text({ ...capture, editable: [] }, true)).not.toContain('can name');
    // The whole request carries it.
    const settings: SolveSettings = { apiKey: 'sk-ant-test', model: 'claude-opus-5-5' };
    const params = buildSolveParams(capture, settings, { annotate: true, figures: false });
    expect(JSON.stringify(params.messages)).toContain('e3 rectangle');
    expect(JSON.stringify(params.system)).toContain('Changing the board');
  });
});

describe('applyEdits: what the edits do to the board', () => {
  const title = createText({ x: 120, y: 210 }, 'Homework 3', TEXT);
  const box = createShape('rect', { x: 300, y: 300, w: 100, h: 50 }, SHAPE);
  const word = [stroke({ x: 200, y: 250, w: 20, h: 20 }), stroke({ x: 225, y: 250, w: 20, h: 20 })];
  const other = stroke({ x: 300, y: 250, w: 20, h: 20 });
  const photo = createImage('asset', { x: 100, y: 200, w: 300, h: 150 }, SHAPE);
  const locked = { ...stroke({ x: 210, y: 255, w: 10, h: 10 }), locked: true };
  const all: WBElement[] = [photo, title, box, ...word, other, locked];
  const targets = editablesOf(all, PICTURE);
  const handle = (el: WBElement): string => [...targets.ids].find(([, id]) => id === el.id)![0];

  it('deletes a named element', () => {
    const out = applyEdits([edit({ element: handle(box) })], all, PICTURE, targets);
    expect(out).toEqual({ updated: [], removed: [box.id] });
    expect(ids(afterEdits(all, out))).toEqual(ids(all.filter((el) => el !== box)));
  });

  it('deletes handwriting by its box: what has its middle inside, but nothing locked and nothing far larger than the box', () => {
    // Picture pixels of world (195, 245) .. (250, 275).
    const out = applyEdits([edit({ left: 190, top: 90, right: 300, bottom: 150 })], all, PICTURE, targets);
    expect([...out.removed].sort()).toEqual(word.map((el) => el.id).sort());
    expect(out.updated).toEqual([]);
  });

  it('updates the text, the colour and the place', () => {
    const out = applyEdits(
      [
        edit({ action: 'update', element: handle(title), text: 'Homework 4 (corrected)', color: 'red' }),
        edit({ action: 'update', element: handle(box), dx: 40, dy: -20 }),
      ],
      all,
      PICTURE,
      targets,
    );
    expect(out.removed).toEqual([]);
    const byId = new Map(out.updated.map((el) => [el.id, el]));
    const newTitle = byId.get(title.id)!;
    expect(newTitle).toMatchObject({ type: 'text', text: 'Homework 4 (corrected)', x: title.x, y: title.y });
    expect(newTitle.style.stroke).toBe('#e03131');
    // Re-measured for the longer text.
    expect(newTitle.w).toBeGreaterThan(title.w);
    // 40 px of a picture at 2 px per world unit is 20 units.
    expect(byId.get(box.id)).toMatchObject({ x: box.x + 20, y: box.y - 10, w: box.w, h: box.h });
  });

  it('recolours and moves handwriting by its box, and never types into it', () => {
    const out = applyEdits([edit({ action: 'update', left: 190, top: 90, right: 300, bottom: 150, text: 'typed', color: 'blue', dx: 20 })], all, PICTURE, targets);
    expect(out.updated.map((el) => el.id).sort()).toEqual(word.map((el) => el.id).sort());
    for (const el of out.updated) {
      expect(el.type).toBe('path');
      expect(el.style.stroke).toBe('#1971c2');
    }
    expect(out.updated.find((el) => el.id === word[0].id)!.x).toBe(word[0].x + 10);
  });

  it('applies edits in order: what was removed stays removed, and unknown handles do nothing', () => {
    const out = applyEdits(
      [
        edit({ element: handle(title) }),
        edit({ action: 'update', element: handle(title), text: 'back again' }),
        edit({ element: 'e99' }),
        edit({ action: 'update', element: handle(box), color: 'green' }),
        edit({ action: 'update', element: handle(box), dx: 10 }),
      ],
      all,
      PICTURE,
      targets,
    );
    expect(out.removed).toEqual([title.id]);
    expect(out.updated).toHaveLength(1);
    expect(out.updated[0]).toMatchObject({ id: box.id, x: box.x + 5 });
    expect(out.updated[0].style.stroke).toBe('#2f9e44');
  });

  it('does nothing without a picture or without edits', () => {
    expect(applyEdits([edit({ element: handle(box) })], all, null, targets)).toEqual({ updated: [], removed: [] });
    expect(applyEdits([], all, PICTURE, targets)).toEqual({ updated: [], removed: [] });
    expect(afterEdits(all, { updated: [], removed: [] })).toBe(all);
  });
});

describe('the session: the changes and the answer are one undo step', () => {
  const REGION: Rect = { x: 0, y: 0, w: 200, h: 100 };
  const KEYED: SolveSettings = { apiKey: 'sk-ant-test', model: 'claude-opus-5-5' };
  const CAPTURE: SolveCapture = { imageBase64: 'AAAA', mediaType: 'image/png', width: 400, height: 200, typedText: [], worldRect: REGION };

  async function flush(): Promise<void> {
    for (let i = 0; i < 40; i++) await Promise.resolve();
  }

  function setup(reply: SolveResult, answerCount: number) {
    const store = new Store();
    store.setViewport({ w: 1000, h: 800 });
    store.addElements([rect('q', 20, 20, 120, 40, '2x + 3 = 11'), rect('wrong', 20, 70, 60, 20, 'x = 5')]);
    store.commit();
    const toasts: [string, ToastKind?][] = [];
    const seen: { capture?: SolveCapture; existing?: readonly WBElement[] } = {};
    const app = {
      store,
      tools: { isBusy: () => false, cancelGesture: () => false, pointerWorld: () => null },
      toast: (message: string, kind?: ToastKind) => void toasts.push(kind === undefined ? [message] : [message, kind]),
      actions: {},
    } as unknown as App;
    const session = new SolveSession(app, {
      deps: {
        capture: () => Promise.resolve(CAPTURE),
        request: (req) => {
          seen.capture = req.capture;
          return Promise.resolve(reply);
        },
        loadSettings: () => KEYED,
        layout: (_result, region, existing): SolveBlock => {
          seen.existing = existing;
          const elements = Array.from({ length: answerCount }, (_, i) => rect(`ans-${i}`, region.x + i * 40, region.y + region.h + 30, 20, 20));
          return { elements, bounds: { x: region.x, y: region.y + region.h + 30, w: 60, h: 20 }, skipped: [] };
        },
      },
    });
    return { store, session, toasts, seen };
  }

  it('tells the model what it can name, applies its edits, and undoes them with the answer', async () => {
    const reply = result({ answer: 'x = 4', edits: [edit({ element: 'e2' }), edit({ action: 'update', element: 'e1', color: 'green' })] });
    const { store, session, toasts, seen } = setup(reply, 2);
    const before = store.elements;
    await session.start(REGION);
    await flush();

    expect(seen.capture?.editable?.map((e) => `${e.ref} ${e.kind} ${e.text}`)).toEqual(['e1 rectangle 2x + 3 = 11', 'e2 rectangle x = 5']);
    // The answer is laid out around the board as it is after the changes.
    expect(ids(seen.existing ?? [])).toEqual(['q']);
    expect(ids(store.elements)).toEqual(['q', 'ans-0', 'ans-1']);
    expect(store.getElement('q')?.style.stroke).toBe('#2f9e44');
    expect(toasts).toEqual([['Solved.']]);

    store.undo();
    expect(store.elements).toEqual(before);
    store.redo();
    expect(ids(store.elements)).toEqual(['q', 'ans-0', 'ans-1']);
  });

  it('a reply that only changes the board is still an answer, and one undo step', async () => {
    const { store, session, toasts } = setup(result({ edits: [edit({ element: 'e2' }), edit({ action: 'update', element: 'e1', text: '2x + 3 = 13' })] }), 0);
    const before = store.elements;
    await session.start(REGION);
    await flush();

    expect(ids(store.elements)).toEqual(['q']);
    expect(store.getElement('q')).toMatchObject({ text: '2x + 3 = 13' });
    expect(toasts).toEqual([['Changed 1 element and removed 1 element.']]);
    expect(store.solve).toBeNull();
    store.undo();
    expect(store.elements).toEqual(before);
  });

  it('a reply with nothing to draw and nothing that could be changed says so', async () => {
    const { store, session, toasts } = setup(result({ edits: [edit({ element: 'e9' })] }), 0);
    const before = store.elements;
    await session.start(REGION);
    await flush();
    expect(store.elements).toBe(before);
    expect(toasts).toEqual([['There was nothing to draw for that.', 'error']]);
  });
});
