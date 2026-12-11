/**
 * Right-click (and long-press on touch, ~500 ms without moving) context menu
 * on the board. Owner: ui-chrome agent.
 *
 * On open: if the pointer is over an element that is not selected, select it
 * (hitTestAll with 6 px / z tolerance); over empty board, clear the selection.
 * Items with a selection: Cut, Copy, Duplicate, Delete, Bring to front, Bring
 * forward, Send backward, Send to back. Always: Paste, Select all.
 * Suppresses the native menu on the canvas only. Closes on Escape, outside
 * click, scroll/zoom, or after running an item. Disabled in export mode and
 * while editing text. Positioned to stay inside the viewport.
 */
import type { App } from '../app';
import { screenToWorld } from '../core/camera';
import { hitTestAll } from '../core/elements';
import { openMenu, type MenuEntry, type MenuHandle } from './widgets';

const LONG_PRESS_MS = 500;
const LONG_PRESS_SLOP_PX = 8;
const HIT_TOLERANCE_PX = 6;

export function mountContextMenu(app: App, root: HTMLElement, canvas: HTMLCanvasElement): void {
  const { store, actions } = app;
  let handle: MenuHandle | null = null;
  let lastOpen = -Infinity;

  // A gesture the right-click / long-press started (draw, marquee) must not continue under the menu.
  const cancelGesture = (): void => {
    app.tools.cancelGesture();
  };

  const open = (clientX: number, clientY: number): void => {
    handle?.close(false);
    if (store.mode === 'export' || store.editingId !== null) return;
    lastOpen = performance.now();

    const rect = canvas.getBoundingClientRect();
    const z = store.camera.z;
    const world = screenToWorld(store.camera, { x: clientX - rect.left, y: clientY - rect.top });
    const hit = Number.isFinite(world.x) && Number.isFinite(world.y) ? hitTestAll(store.elements, world, HIT_TOLERANCE_PX / z) : null;
    if (hit) {
      if (!store.selection.has(hit.id)) {
        if (store.tool !== 'select') actions.setTool('select');
        store.setSelection([hit.id]);
      }
    } else if (store.selection.size > 0) {
      store.setSelection([]);
    }

    const hasSel = store.selection.size > 0;
    const entries: MenuEntry[] = [];
    if (hasSel) {
      entries.push(
        { label: 'Cut', icon: 'cut', keys: 'Mod+X', onSelect: actions.cut },
        { label: 'Copy', icon: 'copy', keys: 'Mod+C', onSelect: actions.copy },
      );
    }
    entries.push({ label: 'Paste', icon: 'paste', keys: 'Mod+V', onSelect: actions.paste });
    if (hasSel) {
      entries.push(
        { label: 'Duplicate', icon: 'duplicate', keys: 'Mod+D', onSelect: actions.duplicateSelection },
        'separator',
        { label: 'Bring to front', icon: 'front', keys: 'Shift+]', onSelect: () => actions.reorder('front') },
        { label: 'Bring forward', icon: 'forward', keys: ']', onSelect: () => actions.reorder('forward') },
        { label: 'Send backward', icon: 'backward', keys: '[', onSelect: () => actions.reorder('backward') },
        { label: 'Send to back', icon: 'back', keys: 'Shift+[', onSelect: () => actions.reorder('back') },
        'separator',
      );
    } else {
      entries.push('separator');
    }
    entries.push({ label: 'Select all', icon: 'select', keys: 'Mod+A', disabled: store.elements.length === 0, onSelect: actions.selectAll });
    if (hasSel) entries.push({ label: 'Delete', icon: 'trash', keys: 'Delete', danger: true, onSelect: actions.deleteSelection });

    const prevFocus = document.activeElement instanceof HTMLElement ? document.activeElement : canvas;
    handle = openMenu({
      root,
      entries,
      label: 'Board actions',
      x: clientX,
      y: clientY,
      returnFocus: prevFocus,
      className: 'context-menu',
      onClose: () => {
        handle = null;
      },
    });
  };

  canvas.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    // A long-press already opened it (Android also fires contextmenu for the same touch).
    if (performance.now() - lastOpen < 800) return;
    cancelGesture();
    open(e.clientX, e.clientY);
  });

  // Long-press for touch devices that do not fire contextmenu (iOS).
  let press: { id: number; x: number; y: number; timer: number } | null = null;
  const cancelPress = (): void => {
    if (press) window.clearTimeout(press.timer);
    press = null;
  };
  canvas.addEventListener('pointerdown', (e) => {
    if (e.pointerType !== 'touch') return;
    if (press) {
      // A second finger means pinch/pan, not a long-press.
      cancelPress();
      return;
    }
    const { pointerId, clientX, clientY } = e;
    press = {
      id: pointerId,
      x: clientX,
      y: clientY,
      timer: window.setTimeout(() => {
        press = null;
        cancelGesture();
        open(clientX, clientY);
      }, LONG_PRESS_MS),
    };
  });
  canvas.addEventListener('pointermove', (e) => {
    if (press && e.pointerId === press.id && Math.hypot(e.clientX - press.x, e.clientY - press.y) > LONG_PRESS_SLOP_PX) cancelPress();
  });
  canvas.addEventListener('pointerup', cancelPress);
  canvas.addEventListener('pointercancel', cancelPress);

  canvas.addEventListener('wheel', () => handle?.close(false), { passive: true });
  store.subscribe((changed) => {
    if (!handle) return;
    if (changed.has('camera') || changed.has('mode') || changed.has('editing')) handle.close(false);
  });
}
