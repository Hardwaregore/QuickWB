/** Tiny DOM helpers shared by all UI modules. Owner: ui-chrome agent. */
import { focusedByPointer } from './focusorigin';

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
  if (target.isContentEditable || target.tagName === 'MATH-FIELD') return true;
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

/** Keys a focused form control (slider, radio, switch, colour input, button) handles itself. */
const CONTROL_KEYS: ReadonlySet<string> = new Set(['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End', 'PageUp', 'PageDown', ' ']);

/**
 * True when a key pressed on this target belongs to the focused control, not
 * to the board shortcuts: everything for editable targets (isEditableTarget);
 * arrows / Home / End / PageUp / PageDown / Space for any form control (input,
 * button, role=radio/switch/slider, or anything inside a radiogroup); and
 * Backspace / Delete for non-text inputs (slider, colour picker). Letter
 * shortcuts and Delete keep working on a focused button. Arrow keys on a
 * button or radio that only holds focus because it was clicked
 * (focusedByPointer) go to the board, so picking a colour with the mouse and
 * then pressing an arrow nudges the selection instead of restyling it.
 */
export function keyBelongsToControl(target: EventTarget | null, key: string): boolean {
  if (isEditableTarget(target)) return true;
  if (!(target instanceof HTMLElement)) return false;
  const control =
    target instanceof HTMLInputElement ||
    target instanceof HTMLButtonElement ||
    target.closest('[role="radiogroup"], [role="radio"], [role="switch"], [role="slider"]') !== null;
  if (!control) return false;
  if (ARROW_KEYS.has(key) && !(target instanceof HTMLInputElement) && focusedByPointer(target)) return false;
  if (CONTROL_KEYS.has(key)) return true;
  return target instanceof HTMLInputElement && (key === 'Backspace' || key === 'Delete');
}

const ARROW_KEYS: ReadonlySet<string> = new Set(['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown']);

const MAC_SYMBOLS: Record<string, string> = { Mod: '⌘', Shift: '⇧', Alt: '⌥', Ctrl: '⌃', Enter: '↩', Delete: '⌦', Backspace: '⌫' };

/**
 * Display form of a shortcut from shortcutlist.ts ("Mod+Shift+Z" -> "⌘⇧Z" on
 * mac, "Ctrl+Shift+Z" elsewhere). On mac, symbols and single keys run
 * together, but a word part ("Space", "Drag", "Scroll") gets a space so
 * "Space+Drag" reads "Space Drag" and "Mod+Scroll" reads "⌘ Scroll".
 */
export function formatKeys(keys: string): string {
  const mac = isMac();
  return keys
    .split(' / ')
    .map((combo) => {
      if (combo === '+') return combo;
      const parts = combo.split('+').map((p, i, all) => (p === '' && i === all.length - 1 ? '+' : p)).filter((p) => p !== '');
      if (!mac) return parts.map((p) => (p === 'Mod' ? 'Ctrl' : p)).join('+');
      const shown = parts.map((p) => MAC_SYMBOLS[p] ?? p);
      const isWord = (s: string): boolean => /^[A-Za-z]{2,}$/.test(s);
      return shown.reduce((acc, p, i) => (i > 0 && (isWord(p) || isWord(shown[i - 1])) ? `${acc} ${p}` : acc + p), '');
    })
    .join(' / ');
}

/** Screen-px gap kept between framed content and floating chrome. */
const CHROME_CLEARANCE_PX = 8;

/**
 * Screen-px part of the viewport not covered by floating chrome: below the
 * top bars (toolbar, menu, Export), above the bottom bars (zoom cluster, help,
 * phone toolbar), and right of the open style panel (left card) or above it
 * (phone bottom sheet). Layout boxes are used for the panel so its pop-in
 * animation does not shrink it.
 */
export function chromeFreeArea(vw: number, vh: number): { x: number; y: number; w: number; h: number } {
  let top = 0;
  let bottom = vh;
  let left = 0;
  for (const el of Array.from(document.querySelectorAll<HTMLElement>('.chrome'))) {
    if (el.hidden || el.classList.contains('export-bar')) continue;
    const r = el.getBoundingClientRect();
    if (!(r.width > 0 && r.height > 0)) continue;
    if (el.classList.contains('style-panel')) {
      const panelTop = el.offsetTop;
      const panelRight = el.offsetLeft + el.offsetWidth;
      if (panelTop > vh / 2) bottom = Math.min(bottom, panelTop - CHROME_CLEARANCE_PX);
      else if (panelRight < vw / 2) left = Math.max(left, panelRight + CHROME_CLEARANCE_PX);
      continue;
    }
    // Only bars hugging the top or bottom edge shrink the area vertically.
    if (r.bottom < vh / 3) top = Math.max(top, r.bottom + CHROME_CLEARANCE_PX);
    else if (r.top > (vh * 2) / 3) bottom = Math.min(bottom, r.top - CHROME_CLEARANCE_PX);
  }
  const area = { x: left, y: top, w: vw - left, h: bottom - top };
  // On tiny or odd layouts fall back to the whole viewport rather than a sliver.
  return area.w >= vw / 3 && area.h >= vh / 3 ? area : { x: 0, y: 0, w: vw, h: vh };
}
