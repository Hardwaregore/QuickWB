/**
 * The Desmos-style input of equation mode: a MathLive <math-field>, loaded on
 * demand. Its LaTeX fonts come with the app (fonts.css): nothing is fetched
 * from elsewhere. Mounted and positioned by texteditor.ts.
 */
import type { MathfieldElement } from 'mathlive';
import { EQUATION_SHORTCUTS } from '../math/equation';
import './equation.css';

let Field: typeof MathfieldElement | null = null;
let loading: Promise<boolean> | null = null;

/** Fetch the math field (once). Resolves false when it cannot be loaded; a later call tries again. */
export function loadEquationField(): Promise<boolean> {
  loading ??= Promise.all([import('mathlive'), import('mathlive/fonts.css')])
    .then(([lib]) => {
      lib.MathfieldElement.fontsDirectory = null;
      lib.MathfieldElement.soundsDirectory = null;
      Field = lib.MathfieldElement;
      tapToShift();
      return true;
    })
    .catch((err: unknown) => {
      console.warn('The equation editor could not be loaded', err);
      loading = null;
      return false;
    });
  return loading;
}

/** A field that is not in the document yet, or null while loadEquationField() has not resolved. */
export function createEquationField(): MathfieldElement | null {
  if (!Field) return null;
  const field = new Field();
  field.classList.add('text-editor-input', 'equation-input');
  field.setAttribute('aria-label', 'Edit equation');
  return field;
}

/** Options that MathLive only takes once the field is in the document. */
export function setUpEquationField(field: MathfieldElement, tex: string): void {
  field.inlineShortcuts = { ...field.inlineShortcuts, ...EQUATION_SHORTCUTS };
  typedBraces(field);
  verticalKeys(field);
  field.menuItems = [];
  field.setValue(tex, { silenceNotifications: true });
  field.position = field.lastOffset;
}

/** The part of MathLive's model used to move up and down (not public API: every use is checked). */
interface ModelAtom {
  readonly type?: string;
  readonly parentBranch?: unknown;
  readonly parent?: ModelAtom | null;
  readonly children?: readonly ModelAtom[];
  readonly leftSibling?: ModelAtom;
}
interface ModelLike {
  position: number;
  at(position: number): ModelAtom | undefined;
  offsetOf(atom: ModelAtom): number;
}

/** Atoms whose branches are scripts or limits (a fraction's numerator and denominator are MathLive's own). */
const HAS_LIMITS: ReadonlySet<string> = new Set(['extensible-symbol', 'mop', 'subsup', 'op', 'operator']);
const ABOVE = ['superscript', 'above'];
const BELOW = ['subscript', 'below'];

/** The last atom of the branch `names` of `owner` that holds something, or null. */
function branchEnd(owner: ModelAtom, names: readonly string[]): ModelAtom | null {
  const kids = (owner.children ?? []).filter((c) => names.includes(String(c.parentBranch)));
  const last = kids[kids.length - 1];
  return last ?? null;
}

/**
 * Up and Down as in Desmos: between the limits of an integral or sum and what is next to them, and between a
 * subscript and a superscript (fractions are done by MathLive itself). Returns true when the caret moved.
 */
export function moveVertically(model: ModelLike, up: boolean, select?: (from: number, to: number) => void): boolean {
  const here = model.at(model.position);
  if (!here) return false;
  const [toward, from] = up ? [ABOVE, BELOW] : [BELOW, ABOVE];
  const go = (atom: ModelAtom): boolean => {
    const at = model.offsetOf(atom);
    model.position = at;
    // An empty slot is selected (as MathLive does when it moves into one), not left with the caret after it.
    if (atom.type === 'placeholder') select?.(at - 1, at);
    return true;
  };
  // Inside a limit or script: to the other one of the same atom (the nearest one that has it: a subscript typed
  // with _ inside the slot of a sum is a script of its own, and the sum's limits are one level further out).
  const owner = here.parent;
  if (owner && HAS_LIMITS.has(String(owner.type)) && toward.includes(String(here.parentBranch))) return false;
  for (let atom: ModelAtom | undefined = here; atom?.parent; atom = atom.parent) {
    if (!from.includes(String(atom.parentBranch)) || !HAS_LIMITS.has(String(atom.parent.type))) continue;
    const dest = branchEnd(atom.parent, toward);
    if (dest) return go(dest);
  }
  if (owner && from.includes(String(here.parentBranch)) && HAS_LIMITS.has(String(owner.type))) return go(owner);
  // Next to an integral, sum ...: its limits, looking left across what was written after it.
  for (let atom: ModelAtom | undefined = here; atom; atom = atom.leftSibling) {
    if (atom.type === 'extensible-symbol' || atom.type === 'mop') {
      const dest = branchEnd(atom, toward);
      if (dest && dest.type !== 'first') return go(dest);
      if (dest) return go(dest);
    }
  }
  return false;
}

function verticalKeys(field: MathfieldElement): void {
  field.addEventListener(
    'keydown',
    (e) => {
      if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return;
      if (e.ctrlKey || e.metaKey || e.altKey || e.shiftKey || e.isComposing || field.mode === 'latex') return;
      const model = (field as unknown as { _mathfield?: { model?: ModelLike } })._mathfield?.model;
      if (!model || typeof model.at !== 'function' || typeof model.offsetOf !== 'function') return;
      let moved = false;
      try {
        moved = moveVertically(model, e.key === 'ArrowUp', (a, b) => {
          field.selection = { ranges: [[a, b]], direction: 'forward' };
        });
      } catch {
        moved = false;
      }
      if (!moved) return;
      e.preventDefault();
      e.stopPropagation();
    },
    true,
  );
}

const bracesOf = new WeakMap<MathfieldElement, { open: number; last: string }>();

/**
 * Typing LaTeX such as x^{2}: the slot MathLive opens for ^ and _ already is the braces, and a { there would be
 * a literal brace character. So a { straight after ^ or _ is skipped and its matching } steps out of the slot.
 * (After a backslash MathLive is in LaTeX mode and takes everything as typed.)
 */
function typedBraces(field: MathfieldElement): void {
  const known = bracesOf.get(field);
  if (known) {
    known.open = 0;
    known.last = '';
    return;
  }
  const state = { open: 0, last: '' };
  bracesOf.set(field, state);
  field.addEventListener(
    'keydown',
    (e) => {
      if (e.ctrlKey || e.metaKey || e.altKey || e.key.length !== 1 || field.mode === 'latex') return;
      const before = state.last;
      state.last = e.key;
      if (e.key === '{' && (before === '^' || before === '_')) {
        state.open++;
      } else if (e.key === '}' && state.open > 0) {
        state.open--;
        field.executeCommand('moveToNextChar');
      } else {
        return;
      }
      e.preventDefault();
      e.stopPropagation();
    },
    true,
  );
}

/** The field's LaTeX, after turning a half-typed \command into what it means. */
export function equationValue(field: MathfieldElement): string {
  if (field.mode === 'latex') field.executeCommand(['complete', 'accept']);
  return field.getValue('latex-expanded');
}

let stopWatching = (): void => {};

/** While the field is in use: told the screen y of the top of MathLive's on-screen keyboard. */
export function onEquationKeyboard(field: MathfieldElement, moved: (top: number) => void): void {
  stopWatching();
  const keyboard = window.mathVirtualKeyboard;
  const onGeometry = (): void => {
    const { height } = keyboard.boundingRect;
    // It sits at the bottom of the window, and may still be sliding in: where it will stop.
    if (field.isConnected && height > 0) moved(window.innerHeight - height);
  };
  keyboard.addEventListener('geometrychange', onGeometry);
  // It may be up already (no event then).
  queueMicrotask(onGeometry);
  stopWatching = () => keyboard.removeEventListener('geometrychange', onGeometry);
}

export function closeEquationKeyboard(): void {
  stopWatching();
  stopWatching = () => {};
  window.mathVirtualKeyboard?.hide();
}

interface ShiftState {
  shiftPressCount: number;
}

let shiftInstalled = false;

/**
 * MathLive's Shift key only stays on while it is held (the browser's pointerleave and
 * pointercancel at the end of a touch switch it off again). Here a tap turns it on for the
 * next key, a second tap makes it stay (caps lock), a third turns it off.
 */
function tapToShift(): void {
  if (shiftInstalled) return;
  shiftInstalled = true;
  const shiftKey = (target: EventTarget | null): Element | null =>
    target instanceof Element ? target.closest('.ML__keyboard .shift') : null;
  let pressed: number | null = null;
  document.addEventListener(
    'pointerdown',
    (e) => {
      if (!shiftKey(e.target)) return;
      pressed = e.pointerId;
      // Not MathLive's: it would also keep the focus in the field, which this does too.
      e.stopImmediatePropagation();
      e.preventDefault();
    },
    true,
  );
  document.addEventListener(
    'pointerup',
    (e) => {
      if (pressed !== e.pointerId) return;
      pressed = null;
      const keyboard = window.mathVirtualKeyboard as unknown as ShiftState;
      if (!shiftKey(document.elementFromPoint(e.clientX, e.clientY))) return;
      keyboard.shiftPressCount = (keyboard.shiftPressCount + 1) % 3;
      e.preventDefault();
    },
    true,
  );
  document.addEventListener('pointercancel', (e) => {
    if (pressed === e.pointerId) pressed = null;
  }, true);
}
