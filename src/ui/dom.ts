/** Tiny DOM helpers shared by all UI modules. Owner: ui-chrome agent. */

const TODO = (): never => {
  throw new Error('not implemented');
};

type Child = Node | string | null | undefined | false;

/**
 * Create an element. `props` keys: `class`, `text` (textContent), `title`,
 * `style` (cssText), `dataset` (object), `on<Event>` listeners (e.g. onclick),
 * `aria-*` / `role` / other attributes (set with setAttribute), and boolean
 * DOM properties such as `disabled`, `hidden`.
 * NEVER builds HTML from strings (no innerHTML).
 */
export function h<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  props?: Record<string, unknown> | null,
  ...children: Child[]
): HTMLElementTagNameMap[K] {
  return TODO();
}

/** Remove all children. */
export function clear(el: Element): void {
  TODO();
}

/** True when keyboard events from this target should NOT trigger app shortcuts (inputs, textareas, selects, contenteditable). */
export function isEditableTarget(target: EventTarget | null): boolean {
  return TODO();
}

/** Platform check for showing the right modifier key in labels. */
export function isMac(): boolean {
  return TODO();
}
