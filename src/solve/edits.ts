/**
 * Solve changing what is already on the board: which elements the model is
 * told about (editablesOf), and what its edits do to the board (applyEdits).
 *
 * The model names a listed element by its handle ("e3"), or reaches what is
 * not listed -- handwriting -- with a box on the picture: everything whose
 * middle lies in the box. Nothing here touches the store: session.ts applies
 * the outcome together with the answer, as ONE undo step.
 *
 * Never changed: locked elements (the user locked them), anything outside the
 * picture, and -- by a box -- an element much larger than the box (a photo
 * whose middle happens to lie under a word that is being erased).
 */
import { elementAABB, relayout, translateElement } from '../core/elements';
import type { Rect, WBElement } from '../core/types';
import { solveStrokeColor } from './layout';
import { SOLVE_LIMITS, type SolveEdit, type SolveEditable } from './types';
import { pictureToWorld, type SolvePicture } from './vision';

/** What the model was told it may name, and which element each handle stands for. */
export interface EditTargets {
  readonly listed: readonly SolveEditable[];
  /** handle ("e1") -> element id */
  readonly ids: ReadonlyMap<string, string>;
}

export const NO_EDIT_TARGETS: EditTargets = { listed: [], ids: new Map() };

/** What a set of edits comes to: elements with their new content, and the ids to remove. */
export interface EditOutcome {
  readonly updated: readonly WBElement[];
  readonly removed: readonly string[];
}

export const NO_EDITS: EditOutcome = { updated: [], removed: [] };

/** A box-targeted edit leaves alone what is this many times wider or taller than its box. */
const BOX_OVERSIZE = 2;

const KINDS: Readonly<Record<WBElement['type'], string>> = {
  text: 'text',
  rect: 'rectangle',
  ellipse: 'ellipse',
  diamond: 'diamond',
  note: 'sticky note',
  line: 'line',
  path: 'pen stroke',
  image: 'image',
  file: 'file',
  graph: 'graph',
};

function kindOf(el: WBElement): string {
  if (el.type === 'line') return el.style.arrowStart !== 'none' || el.style.arrowEnd !== 'none' ? 'arrow' : 'line';
  if (el.type === 'path' && el.highlighter) return 'highlighter stroke';
  return KINDS[el.type];
}

function textOf(el: WBElement): string {
  if (el.type === 'graph') return el.title;
  return 'text' in el && typeof el.text === 'string' ? el.text : '';
}

function middle(r: Rect): { x: number; y: number } {
  return { x: r.x + r.w / 2, y: r.y + r.h / 2 };
}

function contains(r: Rect, p: { x: number; y: number }): boolean {
  return p.x >= r.x && p.x <= r.x + r.w && p.y >= r.y && p.y <= r.y + r.h;
}

/**
 * The elements of the picture the model may name: unlocked, middle inside the
 * picture, everything but pen strokes (too many to list; they are reached by
 * a box), in reading order, at most SOLVE_LIMITS.editables. Boxes are pixels
 * of the picture as sent.
 */
export function editablesOf(elements: readonly WBElement[], picture: SolvePicture | null): EditTargets {
  if (!picture) return NO_EDIT_TARGETS;
  const sx = picture.width / picture.rect.w;
  const sy = picture.height / picture.rect.h;
  const inside = elements
    .filter((el) => !el.locked && !(el.type === 'path' && !el.highlighter))
    .map((el) => ({ el, box: elementAABB(el) }))
    .filter(({ box }) => contains(picture.rect, middle(box)))
    .sort((a, b) => a.box.y + a.box.h / 2 - (b.box.y + b.box.h / 2) || a.box.x - b.box.x)
    .slice(0, SOLVE_LIMITS.editables);
  const listed: SolveEditable[] = [];
  const ids = new Map<string, string>();
  const clampX = (v: number) => Math.max(0, Math.min(picture.width, v));
  const clampY = (v: number) => Math.max(0, Math.min(picture.height, v));
  inside.forEach(({ el, box }, i) => {
    const ref = `e${i + 1}`;
    ids.set(ref, el.id);
    listed.push({
      ref,
      kind: kindOf(el),
      left: clampX((box.x - picture.rect.x) * sx),
      top: clampY((box.y - picture.rect.y) * sy),
      right: clampX((box.x + box.w - picture.rect.x) * sx),
      bottom: clampY((box.y + box.h - picture.rect.y) * sy),
      text: textOf(el).slice(0, SOLVE_LIMITS.editableTextChars),
    });
  });
  return { listed, ids };
}

/** The elements one edit is about, as they are now. */
function targetsOf(edit: SolveEdit, current: ReadonlyMap<string, WBElement>, picture: SolvePicture, targets: EditTargets): WBElement[] {
  if (edit.element !== '') {
    const id = targets.ids.get(edit.element.toLowerCase());
    const el = id === undefined ? undefined : current.get(id);
    return el && !el.locked ? [el] : [];
  }
  const a = pictureToWorld(picture, edit.left, edit.top);
  const b = pictureToWorld(picture, edit.right, edit.bottom);
  const box: Rect = { x: a.x, y: a.y, w: b.x - a.x, h: b.y - a.y };
  if (!(box.w > 0 && box.h > 0)) return [];
  const out: WBElement[] = [];
  for (const el of current.values()) {
    if (el.locked) continue;
    const r = elementAABB(el);
    if (!contains(box, middle(r))) continue;
    if (r.w > box.w * BOX_OVERSIZE || r.h > box.h * BOX_OVERSIZE) continue;
    out.push(el);
  }
  return out;
}

function withText(el: WBElement, text: string): WBElement {
  if (el.type === 'text' || el.type === 'rect' || el.type === 'ellipse' || el.type === 'diamond' || el.type === 'note') {
    return el.text === text ? el : relayout({ ...el, text });
  }
  if (el.type === 'graph') return el.title === text ? el : { ...el, title: text };
  return el;
}

/**
 * What `edits` do to `elements`, in order (a later edit sees the earlier
 * ones; an element that was removed stays removed). Without a picture there
 * is nothing to place them by: no change.
 *  - delete: the targets are removed.
 *  - update: a new text goes to the one target that can hold text (a named
 *    element, or the only typed element in the box -- never several at once);
 *    a colour becomes the stroke colour of every target (the text colour of
 *    text); dx / dy move every target, in pixels of the picture.
 */
export function applyEdits(edits: readonly SolveEdit[], elements: readonly WBElement[], picture: SolvePicture | null, targets: EditTargets): EditOutcome {
  if (!picture || edits.length === 0) return NO_EDITS;
  const original = new Map(elements.map((el) => [el.id, el] as const));
  const current = new Map(original);
  const removed = new Set<string>();
  const kx = picture.rect.w / picture.width;
  const ky = picture.rect.h / picture.height;
  for (const edit of edits) {
    const found = targetsOf(edit, current, picture, targets);
    if (found.length === 0) continue;
    if (edit.action === 'delete') {
      for (const el of found) {
        current.delete(el.id);
        removed.add(el.id);
      }
      continue;
    }
    const writable = found.filter((el) => el.type !== 'path' && el.type !== 'line' && el.type !== 'image' && el.type !== 'file');
    for (const el of found) {
      let next: WBElement = el;
      if (edit.text !== '' && writable.length === 1 && writable[0].id === el.id) next = withText(next, edit.text);
      if (edit.color !== 'keep') {
        const stroke = solveStrokeColor(edit.color);
        if (next.style.stroke !== stroke && next.type !== 'image' && next.type !== 'file') next = { ...next, style: { ...next.style, stroke } };
      }
      next = translateElement(next, edit.dx * kx, edit.dy * ky);
      if (next !== el) current.set(el.id, next);
    }
  }
  const updated: WBElement[] = [];
  for (const [id, el] of current) if (original.get(id) !== el) updated.push(el);
  return { updated, removed: [...removed] };
}

/** `elements` as they are once `outcome` is applied (for laying the answer out around them). */
export function afterEdits(elements: readonly WBElement[], outcome: EditOutcome): readonly WBElement[] {
  if (outcome.updated.length === 0 && outcome.removed.length === 0) return elements;
  const gone = new Set(outcome.removed);
  const changed = new Map(outcome.updated.map((el) => [el.id, el] as const));
  return elements.filter((el) => !gone.has(el.id)).map((el) => changed.get(el.id) ?? el);
}
