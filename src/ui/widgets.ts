/**
 * Shared chrome widgets: icon buttons with tooltips, and an accessible
 * popup menu used by the main menu and the board context menu.
 * Owner: ui-chrome agent.
 */
import { formatKeys, h } from './dom';
import { icon, type IconName } from './icons';
import { ensureTooltips } from './tooltip';

export type TipPos = 'top' | 'bottom' | 'left' | 'right';

/** aria-label + custom tooltip (data-tip / data-kbd, drawn by CSS). */
export function setTip(el: HTMLElement, label: string, keys?: string, pos?: TipPos): void {
  ensureTooltips();
  el.setAttribute('aria-label', label);
  el.dataset.tip = label;
  if (keys) {
    el.dataset.kbd = formatKeys(keys);
    el.setAttribute('aria-keyshortcuts', keys.split(' / ')[0].replace(/Mod/g, 'Control'));
  } else {
    delete el.dataset.kbd;
    el.removeAttribute('aria-keyshortcuts');
  }
  if (pos) el.dataset.tipPos = pos;
}

export interface IconButtonOpts {
  readonly icon: IconName;
  readonly label: string;
  readonly keys?: string;
  readonly tipPos?: TipPos;
  readonly className?: string;
  readonly onClick?: (e: MouseEvent) => void;
}

export function iconButton(opts: IconButtonOpts): HTMLButtonElement {
  const btn = h('button', { type: 'button', class: `icon-btn${opts.className ? ` ${opts.className}` : ''}` }, icon(opts.icon));
  setTip(btn, opts.label, opts.keys, opts.tipPos);
  if (opts.onClick) btn.addEventListener('click', opts.onClick);
  return btn;
}

/** Swap the icon inside a button (keeps other children). */
export function setButtonIcon(btn: HTMLElement, name: IconName, size?: number): void {
  const old = btn.querySelector('svg.icon');
  const next = icon(name, size);
  if (old) old.replaceWith(next);
  else btn.prepend(next);
}

export type MenuEntry =
  | 'separator'
  | {
      readonly label: string;
      readonly icon?: IconName;
      readonly keys?: string;
      readonly disabled?: boolean;
      readonly danger?: boolean;
      readonly onSelect: () => void;
    };

export interface MenuHandle {
  readonly el: HTMLElement;
  close(restoreFocus?: boolean): void;
}

export interface OpenMenuOpts {
  readonly root: HTMLElement;
  readonly entries: readonly MenuEntry[];
  readonly label: string;
  /** Viewport coordinates of the menu's top-left (clamped to stay on screen). */
  readonly x: number;
  readonly y: number;
  /** Clicks on these elements do not count as "outside" (e.g. the menu button). */
  readonly ignoreOutside?: readonly Element[];
  readonly focusFirst?: boolean;
  readonly onClose?: () => void;
  /** Where focus goes when closed via keyboard or item selection. */
  readonly returnFocus?: HTMLElement | null;
  readonly className?: string;
}

/**
 * Open a role="menu" card. Arrow keys / Home / End move, Enter / Space run,
 * Escape and Tab close; outside pointerdown, resize and blur of the window close it.
 */
export function openMenu(opts: OpenMenuOpts): MenuHandle {
  const items: HTMLButtonElement[] = [];
  let closed = false;

  const menu = h('div', {
    class: `menu${opts.className ? ` ${opts.className}` : ''}`,
    role: 'menu',
    'aria-label': opts.label,
    tabindex: '-1',
  });

  const close = (restoreFocus = false): void => {
    if (closed) return;
    closed = true;
    document.removeEventListener('pointerdown', onOutside, true);
    window.removeEventListener('resize', onWindow);
    window.removeEventListener('blur', onWindow);
    menu.remove();
    if (restoreFocus) opts.returnFocus?.focus({ preventScroll: true });
    opts.onClose?.();
  };

  for (const entry of opts.entries) {
    if (entry === 'separator') {
      menu.append(h('div', { class: 'menu-sep', role: 'separator' }));
      continue;
    }
    const item = h(
      'button',
      {
        type: 'button',
        class: `menu-item${entry.danger ? ' danger' : ''}`,
        role: 'menuitem',
        tabindex: '-1',
        disabled: entry.disabled === true,
        'aria-disabled': entry.disabled ? 'true' : undefined,
      },
      entry.icon ? icon(entry.icon, 18) : h('span', { class: 'menu-icon-spacer' }),
      h('span', { class: 'menu-label', text: entry.label }),
      entry.keys ? h('span', { class: 'menu-kbd', text: formatKeys(entry.keys) }) : null,
    );
    item.addEventListener('click', () => {
      if (entry.disabled) return;
      close(true);
      entry.onSelect();
    });
    // Hover moves focus, so hover and keyboard share one highlight.
    item.addEventListener('pointermove', () => {
      if (!entry.disabled && document.activeElement !== item) item.focus({ preventScroll: true });
    });
    if (!entry.disabled) items.push(item);
    menu.append(item);
  }

  const focusAt = (i: number): void => {
    if (items.length === 0) return;
    items[(i + items.length) % items.length].focus({ preventScroll: true });
  };

  menu.addEventListener('keydown', (e) => {
    const cur = items.indexOf(document.activeElement as HTMLButtonElement);
    switch (e.key) {
      case 'ArrowDown':
        focusAt(cur + 1);
        break;
      case 'ArrowUp':
        focusAt(cur < 0 ? items.length - 1 : cur - 1);
        break;
      case 'Home':
        focusAt(0);
        break;
      case 'End':
        focusAt(items.length - 1);
        break;
      case 'Escape':
        close(true);
        break;
      case 'Tab':
        close(true);
        break;
      default:
        // Type-ahead: jump to the next item starting with the typed letter.
        if (e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) {
          const ch = e.key.toLowerCase();
          for (let k = 1; k <= items.length; k++) {
            const it = items[(cur + k + items.length) % items.length];
            if ((it.textContent ?? '').trim().toLowerCase().startsWith(ch)) {
              it.focus({ preventScroll: true });
              break;
            }
          }
          break;
        }
        return;
    }
    e.preventDefault();
    e.stopPropagation();
  });
  menu.addEventListener('contextmenu', (e) => e.preventDefault());

  const onOutside = (e: PointerEvent): void => {
    const t = e.target;
    if (!(t instanceof Node)) return;
    if (menu.contains(t)) return;
    if (opts.ignoreOutside?.some((el) => el.contains(t))) return;
    close(false);
  };
  const onWindow = (): void => close(false);

  opts.root.append(menu);
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  // offsetWidth/Height ignore the opening scale animation.
  const mw = menu.offsetWidth;
  const mh = menu.offsetHeight;
  const margin = 8;
  const left = Math.max(margin, Math.min(opts.x, vw - mw - margin));
  // Flip above the point when there is no room below.
  let top = opts.y;
  if (top + mh > vh - margin) top = Math.max(margin, Math.min(opts.y - mh, vh - mh - margin));
  menu.style.left = `${left}px`;
  menu.style.top = `${top}px`;
  menu.style.transformOrigin = `${opts.x - left}px ${opts.y - top}px`;

  document.addEventListener('pointerdown', onOutside, true);
  window.addEventListener('resize', onWindow);
  window.addEventListener('blur', onWindow);
  if (opts.focusFirst) focusAt(0);
  else menu.focus({ preventScroll: true });

  return { el: menu, close };
}
