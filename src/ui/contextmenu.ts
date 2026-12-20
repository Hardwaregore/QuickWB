/**
 * Right-click (and long-press on touch, ~500 ms without moving) context menu
 * on the board. Owner: ui-chrome agent.
 *
 * On open: if the pointer is over an (unlocked) element that is not
 * selected, select it (hitTestAll with 6 px / z tolerance); over empty board,
 * clear the selection -- unless the pointer is inside the frame drawn around
 * the selection (between the strokes of selected handwriting, say), where the
 * click is about the selection and keeps it. Over a LOCKED element (and no unlocked one), nothing
 * is selected and the menu offers "Unlock" first, then Paste / Select all.
 * Items with a selection: Cut, Copy, Paste, Duplicate, Lock, Bring to front,
 * Bring forward, Send backward, Send to back, Select all, Delete. Always:
 * Paste, Select all; plus Unlock all whenever any element is locked (the
 * keyboard-opened menu never lands on a locked element).
 * With pen strokes selected: "Turn handwriting into LaTeX" (disabled, with the
 * reason as a note under it, when it cannot run).
 * Over a PDF page (also a locked one, or one drawn on), or with one selected,
 * the menu also offers "Export annotated PDF".
 * On a view-only board (store.readOnly) only what reads the board is left:
 * Copy, Export annotated PDF, Select all.
 * Suppresses the native menu on the canvas only. Closes on Escape, outside
 * click, scroll/zoom, or after running an item. Disabled in export mode and
 * while editing text. Positioned to stay inside the viewport.
 *
 * Long-press rules (palm rejection): the timer is armed only by a touch that
 * lands while no other pointer is down and no gesture is running, and any
 * other pointer going down disarms it -- so a resting palm never cancels a
 * pen stroke. When it fires, the only gesture it can cancel is the one this
 * touch started. A second right-click right after the first reopens the menu
 * at the new spot; only the duplicate `contextmenu` Android sends after a
 * long-press is ignored, and a touch `contextmenu` is honoured only for a
 * touch that could have armed a long-press.
 */
import type { App } from '../app';
import { screenToWorld } from '../core/camera';
import { hitTestAll } from '../core/elements';
import { rotatePoint } from '../core/geometry';
import { selectionFrame } from '../core/handles';
import type { Point } from '../core/types';
import { exportAnnotatedPdf, pdfPageAt, selectedPdfAsset } from '../pdf/export';
import { HANDWRITING_LABEL, isPenStroke } from '../solve/handwriting';
import { openMenu, type MenuEntry, type MenuHandle } from './widgets';

const LONG_PRESS_MS = 500;
const LONG_PRESS_SLOP_PX = 8;
const HIT_TOLERANCE_PX = 6;

export function mountContextMenu(app: App, root: HTMLElement, canvas: HTMLCanvasElement): void {
  const { store, actions } = app;
  let handle: MenuHandle | null = null;
  /** When a touch long-press last opened the menu (de-duplicates Android's own contextmenu for it). */
  let lastLongPress = -Infinity;

  // A gesture the right-click / long-press started (draw, marquee) must not continue under the menu.
  const cancelGesture = (): void => {
    app.tools.cancelGesture();
  };

  /** Whether a world point lies in the frame drawn around the selection (its own box turned with it for one element, the box around them for several). */
  const inSelectionFrame = (world: Point, pad: number): boolean => {
    const frame = selectionFrame(store.selectedElements());
    if (!frame) return false;
    const p = rotatePoint(world, { x: frame.cx, y: frame.cy }, -frame.rotation);
    return Math.abs(p.x - frame.cx) <= frame.w / 2 + pad && Math.abs(p.y - frame.cy) <= frame.h / 2 + pad;
  };

  const open = (clientX: number, clientY: number): void => {
    handle?.close(false);
    if (store.mode === 'export' || store.editingId !== null) return;

    const rect = canvas.getBoundingClientRect();
    const z = store.camera.z;
    const world = screenToWorld(store.camera, { x: clientX - rect.left, y: clientY - rect.top });
    const finite = Number.isFinite(world.x) && Number.isFinite(world.y);
    const hit = finite ? hitTestAll(store.elements, world, HIT_TOLERANCE_PX / z) : null;
    // Locked elements are invisible to the pointer; the menu is the one place to unlock them.
    const lockedHit = !hit && finite ? hitTestAll(store.elements, world, HIT_TOLERANCE_PX / z, { includeLocked: true }) : null;
    // Pages are often locked to draw on them, or covered in drawings: look past both.
    const pageUnder = finite ? pdfPageAt(store.elements, world, HIT_TOLERANCE_PX / z) : null;
    // Inside the selection's frame but on none of its elements (between pen strokes): still about the selection.
    const kept = !hit && finite && inSelectionFrame(world, HIT_TOLERANCE_PX / z);
    const exportEntry = (assetId: string): MenuEntry => ({
      label: 'Export annotated PDF',
      icon: 'export',
      onSelect: () => void exportAnnotatedPdf(app, assetId),
    });
    if (store.readOnly) {
      if (hit && !store.selection.has(hit.id)) store.setSelection([hit.id]);
      else if (!hit && !kept && store.selection.size > 0) store.setSelection([]);
      const pdf = pageUnder?.assetId ?? selectedPdfAsset(store);
      const viewing: MenuEntry[] = [];
      if (store.selection.size > 0) viewing.push({ label: 'Copy', icon: 'copy', keys: 'Mod+C', onSelect: actions.copy });
      if (pdf) viewing.push(exportEntry(pdf));
      if (viewing.length > 0) viewing.push('separator');
      viewing.push({ label: 'Select all', icon: 'select', keys: 'Mod+A', disabled: !store.elements.some((el) => !el.locked), onSelect: actions.selectAll });
      show(clientX, clientY, viewing);
      return;
    }
    if (lockedHit?.locked && !kept) {
      if (store.selection.size > 0) store.setSelection([]);
      const id = lockedHit.id;
      show(clientX, clientY, [
        { label: 'Unlock', icon: 'unlock', onSelect: () => actions.unlockElement(id) },
        ...(pageUnder ? [exportEntry(pageUnder.assetId)] : []),
        'separator',
        { label: 'Paste', icon: 'paste', keys: 'Mod+V', onSelect: actions.paste },
        { label: 'Select all', icon: 'select', keys: 'Mod+A', disabled: !store.elements.some((el) => !el.locked), onSelect: actions.selectAll },
      ]);
      return;
    }
    if (hit) {
      if (!store.selection.has(hit.id)) {
        if (store.tool !== 'select') actions.setTool('select');
        store.setSelection([hit.id]);
      }
    } else if (!kept && store.selection.size > 0) {
      store.setSelection([]);
    }

    const hasSel = store.selection.size > 0;
    // Offered for pen strokes; when it cannot run, the reason is shown under it.
    const handwritingEntries = (): MenuEntry[] => {
      if (!store.selectedElements().some(isPenStroke)) return [];
      const unavailable = actions.handwritingUnavailable();
      const entry: MenuEntry = {
        label: HANDWRITING_LABEL,
        icon: 'handwriting',
        command: 'handwritingToLatex',
        disabled: unavailable !== null,
        onSelect: actions.handwritingToLatex,
      };
      return unavailable === null ? [entry] : [entry, { text: unavailable, kind: 'note' }];
    };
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
        ...(store.selectedElements().filter((el) => !el.locked).length > 1 ? [{ label: 'Group', icon: 'group' as const, keys: 'Mod+G', onSelect: actions.groupSelection }] : []),
        ...(store.selectedElements().some((el) => el.group !== undefined) ? [{ label: 'Ungroup', icon: 'ungroup' as const, keys: 'Mod+Shift+G', onSelect: actions.ungroupSelection }] : []),
        { label: 'Lock', icon: 'lock', keys: 'Mod+Shift+L', onSelect: actions.lockSelection },
        { label: 'Solve selection', icon: 'solve', onSelect: actions.solveSelection },
        ...handwritingEntries(),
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
    const pdf = pageUnder?.assetId ?? selectedPdfAsset(store);
    if (pdf) entries.push(exportEntry(pdf));
    entries.push({ label: 'Select all', icon: 'select', keys: 'Mod+A', disabled: !store.elements.some((el) => !el.locked), onSelect: actions.selectAll });
    // Also reachable from a keyboard-opened menu (Shift+F10), which never lands on a locked element.
    if (store.elements.some((el) => el.locked)) entries.push({ label: 'Unlock all', icon: 'unlock', onSelect: actions.unlockAll });
    if (hasSel) entries.push({ label: 'Delete', icon: 'trash', keys: 'Delete', danger: true, onSelect: actions.deleteSelection });
    show(clientX, clientY, entries);
  };

  const show = (clientX: number, clientY: number, entries: readonly MenuEntry[]): void => {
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

  // Every pointer currently down anywhere (window capture runs before the controller's canvas listeners).
  const down = new Set<number>();
  // Long-press for touch devices that do not fire contextmenu (iOS).
  let press: { id: number; x: number; y: number; timer: number } | null = null;
  const cancelPress = (): void => {
    if (press) window.clearTimeout(press.timer);
    press = null;
  };
  window.addEventListener(
    'pointerdown',
    (e) => {
      const othersDown = down.size > 0;
      const busy = app.tools.isBusy();
      down.add(e.pointerId);
      // Any second pointer (finger, pen, mouse) means pinch, palm or drawing -- not a long-press.
      if (press) cancelPress();
      if (e.pointerType !== 'touch' || e.target !== canvas || othersDown || busy) return;
      const { pointerId, clientX, clientY } = e;
      press = {
        id: pointerId,
        x: clientX,
        y: clientY,
        timer: window.setTimeout(() => {
          press = null;
          // Nothing else was down when this touch landed, so a running gesture is this touch's own.
          cancelGesture();
          lastLongPress = performance.now();
          open(clientX, clientY);
        }, LONG_PRESS_MS),
      };
    },
    true,
  );
  const lift = (e: PointerEvent): void => {
    down.delete(e.pointerId);
    if (press && e.pointerId === press.id) cancelPress();
  };
  window.addEventListener('pointerup', lift, true);
  window.addEventListener('pointercancel', lift, true);
  window.addEventListener('blur', () => {
    down.clear();
    cancelPress();
  });
  canvas.addEventListener('pointermove', (e) => {
    if (press && e.pointerId === press.id && Math.hypot(e.clientX - press.x, e.clientY - press.y) > LONG_PRESS_SLOP_PX) cancelPress();
  });

  canvas.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    const fromTouch = e instanceof PointerEvent ? e.pointerType === 'touch' : false;
    if (fromTouch) {
      // Android: its own long-press menu event. Honour it only for a touch that armed our timer
      // (not a palm resting during a pen stroke), and only once.
      if (!press) return;
      cancelPress();
      if (performance.now() - lastLongPress < 800) return;
      lastLongPress = performance.now();
    }
    cancelGesture();
    open(e.clientX, e.clientY);
  });

  // Shift+F10 opens the menu in the middle of the board. Windows and Linux browsers turn it into a
  // contextmenu event themselves (stopped here); on macOS they do not.
  window.addEventListener('keydown', (e) => {
    if (e.key !== 'F10' || !e.shiftKey || e.ctrlKey || e.metaKey || e.altKey || e.defaultPrevented) return;
    if (e.target !== canvas && e.target !== document.body) return;
    e.preventDefault();
    const r = canvas.getBoundingClientRect();
    cancelGesture();
    open(r.left + r.width / 2, r.top + r.height / 2);
  });

  canvas.addEventListener('wheel', () => handle?.close(false), { passive: true });
  store.subscribe((changed) => {
    if (!handle) return;
    if (changed.has('camera') || changed.has('mode') || changed.has('editing')) handle.close(false);
  });
}
