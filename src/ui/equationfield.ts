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
  field.menuItems = [];
  field.setValue(tex, { silenceNotifications: true });
  field.position = field.lastOffset;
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
