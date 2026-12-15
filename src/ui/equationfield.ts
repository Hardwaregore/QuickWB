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
  field.menuItems = [];
  field.setValue(tex, { silenceNotifications: true });
  field.position = field.lastOffset;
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
