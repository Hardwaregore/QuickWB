/**
 * Interact mode: a DOM layer over one graph element that takes the pointer,
 * wheel and keys itself. Drag pans (2D) or turns (3D), wheel / pinch zooms the
 * graph window, hovering shows the point on the nearest curve; arrows, + and -
 * work too. Escape, "Done" or a press outside leaves.
 */
import type { App } from '../app';
import { panBy } from '../core/camera';
import type { GraphElement } from '../core/types';
import { wheelPixels } from '../tools/math';
import { resolveColor } from '../render/renderer';
import { clear, h } from '../ui/dom';
import { type DesignPoint, formatPoint, type GraphPatch, panGraph, pointAt, rotateGraph, zoomGraph } from './ops';
import { graphScene } from './scene';
import { designSize } from './view';

/** A wheel burst is one undo step. */
const WHEEL_COMMIT_MS = 300;
const DRAG_PX = 3;
const HOVER_PX = 16;

export interface Interaction {
  /** The graph being explored, or null. */
  readonly id: string | null;
  enter(id: string): void;
  leave(): void;
  /** Keep the layer over its graph; leaves when the graph is no longer the one to explore. */
  sync(): void;
}

export interface InteractionHooks {
  /** A transient change of the element. */
  apply(id: string, patch: GraphPatch): void;
  commit(): void;
  /** Entered or left. */
  changed(): void;
  /** Whether a press on this target leaves the mode alone (the graph panel). */
  keeps(target: Node): boolean;
}

interface Gesture {
  /** The element when the gesture (re)started: movement is applied to this. */
  readonly el: GraphElement;
  readonly x: number;
  readonly y: number;
  /** Distance between two fingers, 0 for a drag. */
  readonly span: number;
  moved: boolean;
}

export function createInteraction(app: App, root: HTMLElement, hooks: InteractionHooks): Interaction {
  const { store } = app;
  let id: string | null = null;
  let layer: HTMLElement | null = null;
  let marker: HTMLElement | null = null;
  let tip: HTMLElement | null = null;
  const pointers = new Map<number, { x: number; y: number }>();
  let gesture: Gesture | null = null;
  /** Middle button drag: pans the board, as everywhere. */
  let boardPan: { x: number; y: number } | null = null;
  let wheelTimer = 0;
  let pinchScale = 1;

  const element = (): GraphElement | null => {
    const el = id === null ? undefined : store.getElement(id);
    return el?.type === 'graph' && !el.locked ? el : null;
  };

  const apply = (patch: GraphPatch): void => {
    if (id !== null && Object.keys(patch).length > 0) hooks.apply(id, patch);
  };

  const flushWheel = (): void => {
    if (wheelTimer === 0) return;
    clearTimeout(wheelTimer);
    wheelTimer = 0;
    hooks.commit();
  };

  /** Screen px per design unit. */
  const scaleOf = (el: GraphElement): number => (el.w * store.camera.z) / designSize(el).w;

  /** A client position in the element's own px (rotation undone), from its top-left. */
  const local = (el: GraphElement, clientX: number, clientY: number): { x: number; y: number } => {
    const origin = root.getBoundingClientRect();
    const { camera } = store;
    const w = el.w * camera.z;
    const h = el.h * camera.z;
    const dx = clientX - origin.left - ((el.x - camera.x) * camera.z + w / 2);
    const dy = clientY - origin.top - ((el.y - camera.y) * camera.z + h / 2);
    const cos = Math.cos(el.rotation);
    const sin = Math.sin(el.rotation);
    return { x: dx * cos + dy * sin + w / 2, y: -dx * sin + dy * cos + h / 2 };
  };

  const design = (el: GraphElement, p: { x: number; y: number }): DesignPoint => {
    const s = scaleOf(el);
    return { x: p.x / s, y: p.y / s };
  };

  const hideHover = (): void => {
    if (marker) marker.hidden = true;
    if (tip) tip.hidden = true;
  };

  const hover = (clientX: number, clientY: number): void => {
    const el = element();
    if (!el || !marker || !tip) return;
    const s = scaleOf(el);
    const hit = pointAt(el, design(el, local(el, clientX, clientY)), HOVER_PX / s);
    if (!hit) return hideHover();
    marker.hidden = tip.hidden = false;
    marker.style.left = `${hit.px * s}px`;
    marker.style.top = `${hit.py * s}px`;
    marker.style.background = resolveColor(hit.color, store.theme);
    tip.textContent = formatPoint(el, hit.values);
    const right = hit.px * s > (el.w * store.camera.z) / 2;
    tip.classList.toggle('left', right);
    tip.style.left = `${hit.px * s}px`;
    tip.style.top = `${hit.py * s}px`;
  };

  const points = (): { x: number; y: number; span: number } => {
    const [a, b] = [...pointers.values()];
    if (!b) return { x: a.x, y: a.y, span: 0 };
    return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2, span: Math.hypot(a.x - b.x, a.y - b.y) };
  };

  const restart = (moved: boolean): void => {
    const el = element();
    gesture = el && pointers.size > 0 ? { el, ...points(), moved } : null;
  };

  const onDown = (e: PointerEvent): void => {
    if (e.target instanceof HTMLButtonElement) return;
    const el = element();
    if (!el) return;
    e.preventDefault();
    layer?.focus({ preventScroll: true });
    try {
      layer?.setPointerCapture(e.pointerId);
    } catch {
      // Synthetic or already released.
    }
    if (e.button === 1) {
      boardPan = { x: e.clientX, y: e.clientY };
      return;
    }
    if (e.button !== 0 || pointers.size >= 2) return;
    flushWheel();
    pointers.set(e.pointerId, local(el, e.clientX, e.clientY));
    restart(pointers.size > 1);
    hideHover();
  };

  const onMove = (e: PointerEvent): void => {
    if (boardPan) {
      store.setCamera(panBy(store.camera, e.clientX - boardPan.x, e.clientY - boardPan.y));
      boardPan = { x: e.clientX, y: e.clientY };
      return;
    }
    const el = element();
    if (!el) return;
    if (!pointers.has(e.pointerId) || !gesture) {
      if (e.buttons === 0) hover(e.clientX, e.clientY);
      return;
    }
    pointers.set(e.pointerId, local(el, e.clientX, e.clientY));
    const now = points();
    const from = gesture.el;
    const s = scaleOf(from);
    const dx = now.x - gesture.x;
    const dy = now.y - gesture.y;
    const zooming = gesture.span > 0 && now.span > 0;
    if (!gesture.moved && !zooming && Math.hypot(dx, dy) < DRAG_PX) return;
    gesture.moved = true;
    layer?.classList.add('dragging');
    const zoomed = zooming ? zoomGraph(from, gesture.span / now.span, design(from, gesture)) : {};
    if (graphScene(from).mode === '3d') apply(zooming ? zoomed : rotateGraph(from, dx, dy));
    else apply({ ...zoomed, ...panGraph({ ...from, ...zoomed }, dx / s, dy / s) });
  };

  const onUp = (e: PointerEvent): void => {
    if (e.button === 1 || e.type === 'pointercancel') boardPan = null;
    if (!pointers.delete(e.pointerId)) return;
    const tapped = gesture !== null && !gesture.moved;
    // Lifting one of two fingers carries on as a drag from here.
    restart(true);
    if (pointers.size === 0) {
      layer?.classList.remove('dragging');
      hooks.commit();
      // A tap shows the point, as hovering does for a mouse.
      if (tapped && e.type === 'pointerup') hover(e.clientX, e.clientY);
    }
  };

  const zoomBy = (factor: number, at?: DesignPoint): void => {
    const el = element();
    if (el) apply(zoomGraph(el, factor, at));
  };

  const onWheel = (e: WheelEvent): void => {
    e.preventDefault();
    e.stopPropagation();
    const el = element();
    if (!el) return;
    const [dx, dy] = wheelPixels(e.deltaX, e.deltaY, e.deltaMode, el.h * store.camera.z);
    // Shift turns a mouse wheel into a horizontal one in some browsers.
    const delta = dy !== 0 ? dy : dx;
    const factor = Math.min(1.6, Math.max(0.625, Math.exp(delta * (e.ctrlKey ? 0.01 : 0.0015))));
    hideHover();
    zoomBy(factor, design(el, local(el, e.clientX, e.clientY)));
    clearTimeout(wheelTimer);
    wheelTimer = window.setTimeout(() => {
      wheelTimer = 0;
      hooks.commit();
    }, WHEEL_COMMIT_MS);
  };

  /** Safari sends trackpad pinches as gesture events. */
  const onGesture = (e: Event): void => {
    e.preventDefault();
    e.stopPropagation();
    const g = e as unknown as { scale?: number; clientX?: number; clientY?: number };
    if (e.type === 'gesturestart') pinchScale = 1;
    // Touch pinches arrive as pointers as well.
    if (pointers.size > 0) return;
    const el = element();
    if (e.type === 'gesturechange' && el && typeof g.scale === 'number' && g.scale > 0) {
      zoomBy(pinchScale / g.scale, design(el, local(el, g.clientX ?? 0, g.clientY ?? 0)));
      pinchScale = g.scale;
    } else if (e.type === 'gestureend') hooks.commit();
  };

  const onKey = (e: KeyboardEvent): void => {
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    const el = element();
    if (!el) return;
    const arrows: Record<string, readonly [number, number]> = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] };
    const arrow = arrows[e.key];
    let patch: GraphPatch;
    if (arrow) {
      const step = e.shiftKey ? 3 : 1;
      // 2D: the view moves the way the arrow points. 3D: the near side does.
      patch =
        graphScene(el).mode === '3d'
          ? rotateGraph(el, arrow[0] * 10 * step, arrow[1] * 10 * step)
          : panGraph(el, -arrow[0] * 40 * step, -arrow[1] * 40 * step);
    } else if (e.key === '+' || e.key === '=') patch = zoomGraph(el, 0.8);
    else if (e.key === '-' || e.key === '_') patch = zoomGraph(el, 1.25);
    else return;
    e.preventDefault();
    e.stopPropagation();
    flushWheel();
    hideHover();
    apply(patch);
    hooks.commit();
  };

  const place = (el: GraphElement): boolean => {
    if (!layer) return false;
    const { camera } = store;
    const w = el.w * camera.z;
    const h = el.h * camera.z;
    const x = (el.x - camera.x) * camera.z;
    const y = (el.y - camera.y) * camera.z;
    if (!(w >= 24 && h >= 24 && w < 1e6 && h < 1e6 && Math.abs(x) < 1e7 && Math.abs(y) < 1e7)) return false;
    layer.style.left = `${x}px`;
    layer.style.top = `${y}px`;
    layer.style.width = `${w}px`;
    layer.style.height = `${h}px`;
    layer.style.transform = el.rotation ? `rotate(${el.rotation}rad)` : '';
    return true;
  };

  const onOutside = (e: PointerEvent): void => {
    const target = e.target;
    if (!(target instanceof Node) || layer?.contains(target) || hooks.keeps(target)) return;
    leave();
  };

  /** Escape while the focus is elsewhere (the graph panel). */
  const onEscape = (e: KeyboardEvent): void => {
    if (e.key !== 'Escape' || e.isComposing) return;
    const t = e.target;
    if (t instanceof HTMLInputElement && t.type === 'text') return; // the field's own Escape
    if (document.querySelector('[aria-modal="true"], [role="menu"]')) return;
    e.preventDefault();
    e.stopPropagation();
    leave();
  };

  function leave(): void {
    if (!layer) return;
    const hadFocus = layer.contains(document.activeElement);
    flushWheel();
    if (gesture?.moved) hooks.commit();
    pointers.clear();
    gesture = null;
    boardPan = null;
    document.removeEventListener('pointerdown', onOutside, true);
    window.removeEventListener('keydown', onEscape, true);
    const old = layer;
    layer = marker = tip = null;
    id = null;
    clear(old);
    old.remove();
    if (hadFocus) document.getElementById('board')?.focus({ preventScroll: true });
    hooks.changed();
  }

  function enter(next: string): void {
    if (id === next) {
      layer?.focus({ preventScroll: true });
      return;
    }
    leave();
    id = next;
    const el = element();
    if (!el) {
      id = null;
      return;
    }
    marker = h('span', { class: 'graph-marker', hidden: true });
    tip = h('span', { class: 'graph-tip', role: 'status', hidden: true });
    const touch = window.matchMedia?.('(pointer: coarse)').matches === true;
    const hint = `Drag to ${graphScene(el).mode === '3d' ? 'turn' : 'pan'}, ${touch ? 'pinch' : 'scroll'} to zoom`;
    layer = h(
      'div',
      {
        class: 'graph-interact',
        tabindex: '0',
        role: 'application',
        'aria-label': `Exploring graph. ${hint}. Arrow keys and plus or minus work too; Escape leaves.`,
      },
      marker,
      tip,
      h('span', { class: 'graph-hint', 'aria-hidden': 'true', text: hint }),
      h('button', { type: 'button', class: 'btn graph-done', text: 'Done', onclick: () => leave() }),
    );
    layer.addEventListener('pointerdown', onDown);
    layer.addEventListener('pointermove', onMove);
    layer.addEventListener('pointerup', onUp);
    layer.addEventListener('pointercancel', onUp);
    layer.addEventListener('pointerleave', hideHover);
    layer.addEventListener('wheel', onWheel, { passive: false });
    for (const type of ['gesturestart', 'gesturechange', 'gestureend']) layer.addEventListener(type, onGesture);
    layer.addEventListener('keydown', onKey);
    layer.addEventListener('contextmenu', (e) => e.preventDefault());
    root.prepend(layer);
    if (!place(el)) {
      leave();
      return;
    }
    document.addEventListener('pointerdown', onOutside, true);
    window.addEventListener('keydown', onEscape, true);
    layer.focus({ preventScroll: true });
    hooks.changed();
  }

  return {
    get id() {
      return id;
    },
    enter,
    leave,
    sync() {
      if (!layer) return;
      const el = element();
      const wanted = el && store.mode !== 'export' && store.editingId === null && store.selection.size === 1 && store.selection.has(el.id);
      if (!wanted || !place(el)) leave();
      else hideHover();
    },
  };
}
