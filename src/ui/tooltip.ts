/**
 * One shared tooltip for every element with a `data-tip` attribute
 * (optional `data-kbd` shortcut, `data-tip-pos` top|bottom|left|right).
 * A single body-level element avoids clipping by scrolling containers.
 * Owner: ui-chrome agent.
 */
import { h } from './dom';

const SHOW_DELAY_MS = 450;
/** After a tooltip was visible, neighbours show instantly (scanning a toolbar). */
const WARM_MS = 400;
const OFFSET_PX = 8;
const MARGIN_PX = 6;

let installed = false;

export function ensureTooltips(): void {
  if (installed || typeof document === 'undefined') return;
  installed = true;

  const tip = h('div', { class: 'tooltip', role: 'tooltip', 'aria-hidden': 'true' });
  const label = h('span', { class: 'tooltip-label' });
  const kbd = h('span', { class: 'tooltip-kbd' });
  tip.append(label, kbd);

  let target: HTMLElement | null = null;
  let timer = 0;
  let hiddenAt = 0;
  let visible = false;

  const hide = (): void => {
    window.clearTimeout(timer);
    if (visible) hiddenAt = performance.now();
    visible = false;
    target = null;
    tip.classList.remove('show');
  };

  const place = (el: HTMLElement): void => {
    label.textContent = el.dataset.tip ?? '';
    kbd.textContent = el.dataset.kbd ?? '';
    kbd.hidden = !el.dataset.kbd;
    if (!tip.isConnected) document.body.append(tip);
    const r = el.getBoundingClientRect();
    const t = tip.getBoundingClientRect();
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    let pos = el.dataset.tipPos ?? 'bottom';
    // Flip when the preferred side has no room.
    if (pos === 'bottom' && r.bottom + OFFSET_PX + t.height > vh - MARGIN_PX) pos = 'top';
    else if (pos === 'top' && r.top - OFFSET_PX - t.height < MARGIN_PX) pos = 'bottom';
    else if (pos === 'right' && r.right + OFFSET_PX + t.width > vw - MARGIN_PX) pos = 'left';
    else if (pos === 'left' && r.left - OFFSET_PX - t.width < MARGIN_PX) pos = 'right';
    let x: number;
    let y: number;
    if (pos === 'top' || pos === 'bottom') {
      x = r.left + r.width / 2 - t.width / 2;
      y = pos === 'top' ? r.top - OFFSET_PX - t.height : r.bottom + OFFSET_PX;
    } else {
      x = pos === 'left' ? r.left - OFFSET_PX - t.width : r.right + OFFSET_PX;
      y = r.top + r.height / 2 - t.height / 2;
    }
    x = Math.max(MARGIN_PX, Math.min(x, vw - t.width - MARGIN_PX));
    y = Math.max(MARGIN_PX, Math.min(y, vh - t.height - MARGIN_PX));
    tip.style.transform = `translate(${Math.round(x)}px, ${Math.round(y)}px)`;
    tip.dataset.pos = pos;
  };

  const schedule = (el: HTMLElement): void => {
    if (target === el) return;
    window.clearTimeout(timer);
    target = el;
    const warm = visible || performance.now() - hiddenAt < WARM_MS;
    const show = (): void => {
      if (target !== el || !el.isConnected) return;
      place(el);
      visible = true;
      tip.classList.add('show');
    };
    if (warm) {
      tip.classList.remove('show');
      show();
    } else {
      timer = window.setTimeout(show, SHOW_DELAY_MS);
    }
  };

  const tipTarget = (node: EventTarget | null): HTMLElement | null => {
    if (!(node instanceof Element)) return null;
    const el = node.closest<HTMLElement>('[data-tip]');
    if (!el || (el instanceof HTMLButtonElement && el.disabled)) return null;
    return el;
  };

  document.addEventListener('pointerover', (e) => {
    if (e.pointerType === 'touch') return;
    const el = tipTarget(e.target);
    if (el) schedule(el);
    else if (target) hide();
  });
  document.addEventListener('pointerout', (e) => {
    if (!target) return;
    const next = e.relatedTarget instanceof Node ? e.relatedTarget : null;
    if (!next || !target.contains(next)) hide();
  });
  document.addEventListener('focusin', (e) => {
    const el = tipTarget(e.target);
    if (el && el.matches(':focus-visible')) schedule(el);
    else hide();
  });
  document.addEventListener('focusout', hide);
  document.addEventListener('pointerdown', hide, true);
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') hide();
  }, true);
  window.addEventListener('wheel', hide, { passive: true, capture: true });
  window.addEventListener('blur', hide);
  // Hide when the anchored element disappears (e.g. panel rebuilt).
  new MutationObserver(() => {
    if (target && !target.isConnected) hide();
  }).observe(document.body, { childList: true, subtree: true });
}
