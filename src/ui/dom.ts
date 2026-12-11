/** Tiny DOM helpers shared by all UI modules. Owner: ui-chrome agent. */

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
  const el = document.createElement(tag);
  if (props) {
    for (const [key, value] of Object.entries(props)) {
      if (value === undefined || value === null) continue;
      if (key === 'class') el.className = String(value);
      else if (key === 'text') el.textContent = String(value);
      else if (key === 'style') el.style.cssText = String(value);
      else if (key === 'dataset' && typeof value === 'object') {
        for (const [dk, dv] of Object.entries(value as Record<string, unknown>)) {
          if (dv !== undefined && dv !== null) el.dataset[dk] = String(dv);
        }
      } else if (key.startsWith('on') && typeof value === 'function') {
        el.addEventListener(key.slice(2).toLowerCase(), value as EventListener);
      } else if (typeof value === 'boolean') {
        // Boolean DOM properties (disabled, hidden, checked...) or boolean attributes.
        if (key in el) (el as unknown as Record<string, unknown>)[key] = value;
        else if (value) el.setAttribute(key, '');
      } else {
        el.setAttribute(key, String(value));
      }
    }
  }
  for (const child of children) {
    if (child === null || child === undefined || child === false) continue;
    el.append(child);
  }
  return el;
}

/** Remove all children. */
export function clear(el: Element): void {
  while (el.firstChild) el.removeChild(el.firstChild);
}

/** True when keyboard events from this target should NOT trigger app shortcuts (inputs, textareas, selects, contenteditable). */
export function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  if (target instanceof HTMLTextAreaElement || target instanceof HTMLSelectElement) return true;
  if (target instanceof HTMLInputElement) {
    // Buttons-like inputs do not consume typing.
    return !['button', 'checkbox', 'radio', 'range', 'color', 'submit', 'reset', 'file'].includes(target.type);
  }
  return false;
}

/** Platform check for showing the right modifier key in labels. */
export function isMac(): boolean {
  const nav = navigator as Navigator & { userAgentData?: { platform?: string } };
  const platform = nav.userAgentData?.platform ?? navigator.platform ?? '';
  return /mac|iphone|ipad|ipod/i.test(platform) || /Mac OS X/.test(navigator.userAgent);
}

/** Display form of a shortcut from shortcutlist.ts ("Mod+Shift+Z" -> "⌘⇧Z" on mac, "Ctrl+Shift+Z" elsewhere). */
export function formatKeys(keys: string): string {
  const mac = isMac();
  return keys
    .split(' / ')
    .map((combo) => {
      if (combo === '+') return combo;
      const parts = combo.split('+').map((p, i, all) => (p === '' && i === all.length - 1 ? '+' : p)).filter((p) => p !== '');
      if (!mac) return parts.map((p) => (p === 'Mod' ? 'Ctrl' : p)).join('+');
      const sym: Record<string, string> = { Mod: '⌘', Shift: '⇧', Alt: '⌥', Ctrl: '⌃', Enter: '↩', Delete: '⌦', Backspace: '⌫' };
      return parts.map((p) => sym[p] ?? p).join('');
    })
    .join(' / ');
}

