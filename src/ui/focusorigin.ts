/**
 * Where did the focused chrome control get its focus from: a click / tap, or
 * the keyboard? Space (pan) and the arrow keys (nudge) keep their board
 * meaning on a control that only holds focus because the user clicked it, and
 * keep their native meaning (press / rove) on a control reached with the
 * keyboard (Tab, arrows, shortcuts).
 *
 * The rule tracks the modality of the last input rather than "a pointer is
 * down right now", because many focus moves that follow a click happen after
 * pointerup: the style panel restores focus by data-key after its rebuild, and
 * menus return focus to their opener after an item is clicked.
 *  - pointerdown sets pointer modality; any keydown other than Space and bare
 *    modifiers sets keyboard modality.
 *  - focusin marks the new focus as pointer-focused under pointer modality,
 *    and also when it replaces a pointer-focused element that was just removed
 *    from the page (a rebuild that a key such as a tool shortcut caused keeps
 *    the clicked control's status).
 */
export class FocusOrigin {
  private pointerModality = false;
  private pointerFocused: object | null = null;

  pointerDown(): void {
    this.pointerModality = true;
  }

  keyDown(key: string): void {
    if (key === ' ' || key === 'Shift' || key === 'Control' || key === 'Alt' || key === 'Meta') return;
    this.pointerModality = false;
  }

  /** `prevGone`: the previously pointer-focused element is no longer in the page. */
  focusIn(target: object | null, prevGone: boolean): void {
    const inherit = this.pointerFocused !== null && prevGone;
    this.pointerFocused = target !== null && (this.pointerModality || inherit) ? target : null;
  }

  /** Forget everything (tests). */
  reset(): void {
    this.pointerModality = false;
    this.pointerFocused = null;
  }

  current(): object | null {
    return this.pointerFocused;
  }

  isPointerFocused(target: unknown): boolean {
    return target !== null && target === this.pointerFocused;
  }
}

const origin = new FocusOrigin();
let installed = false;

/** Install the page-wide listeners once (idempotent). */
export function trackFocusOrigin(): void {
  if (installed || typeof window === 'undefined') return;
  installed = true;
  const opts = { capture: true };
  window.addEventListener('pointerdown', () => origin.pointerDown(), opts);
  window.addEventListener('keydown', (e) => origin.keyDown(e.key), opts);
  window.addEventListener('focusin', (e) => {
    const prev = origin.current();
    const prevGone = prev instanceof Node && !prev.isConnected;
    origin.focusIn(e.target instanceof Element ? e.target : null, prevGone);
  }, opts);
}

/** True when this element holds focus only because it was clicked or tapped. */
export function focusedByPointer(target: EventTarget | null): boolean {
  return origin.isPointerFocused(target);
}
