/**
 * Global keyboard shortcuts. Owner: ui-editing agent.
 *
 * Implements exactly the table in shortcutlist.ts by calling app.actions.
 *  - Ignore keys that belong to the focused control (keyBelongsToControl:
 *    typing in text inputs; arrows / Home / End / Page keys / Space on the
 *    opacity slider, radio groups, switches and buttons; Backspace / Delete on
 *    the slider and colour input) and events with e.isComposing; ignore when a
 *    modal dialog is open.
 *  - Single-letter tool keys only fire without Ctrl/Meta/Alt.
 *  - Mod+C / Mod+X / Mod+V are NOT handled here (native clipboard events in
 *    io/clipboard.ts do it).
 *  - Escape (with or without modifiers, so it also cancels an Alt-duplicate
 *    drag or an Alt from-centre shape): cancel gesture, else leave export
 *    mode, else clear selection, else back to the select tool.
 *  - Mod+Shift+L locks the selection (actions.lockSelection).
 *  - In export mode only navigation (zoom keys), Escape and '?' work.
 */
import type { App } from '../app';
import type { ToolId } from '../core/types';
import { isMac, keyBelongsToControl } from './dom';
import { trackFocusOrigin } from './focusorigin';
import { TOOL_KEYS } from './shortcutlist';

const TOOL_BY_KEY = new Map<string, ToolId>(
  (Object.entries(TOOL_KEYS) as [ToolId, string][]).map(([tool, key]) => [key.toLowerCase(), tool]),
);

const TEXT_TYPES: ReadonlySet<string> = new Set(['text', 'rect', 'ellipse', 'diamond', 'note']);

const ARROWS: Record<string, readonly [number, number]> = {
  ArrowLeft: [-1, 0],
  ArrowRight: [1, 0],
  ArrowUp: [0, -1],
  ArrowDown: [0, 1],
};

export function initShortcuts(app: App): void {
  const { store, actions } = app;
  trackFocusOrigin();

  const onEscape = (): void => {
    if (app.tools.cancelGesture()) return;
    if (store.mode === 'export') actions.cancelExport();
    else if (store.selection.size > 0) store.setSelection([]);
    else if (store.tool !== 'select') actions.setTool('select');
  };

  /** Returns true when the event was handled. */
  const handle = (e: KeyboardEvent): boolean => {
    // Before the modifier checks: Alt is held during exactly the gestures Escape must cancel.
    if (e.key === 'Escape') return (onEscape(), true);
    const mod = isMac() ? e.metaKey : e.ctrlKey;
    // On macOS Ctrl-combos belong to the system; elsewhere Meta does.
    if (isMac() ? e.ctrlKey : e.metaKey) return false;
    if (e.altKey) return false;
    const key = e.key.toLowerCase();
    const exporting = store.mode === 'export';

    // ----- navigation: allowed everywhere
    if (mod) {
      if (e.code === 'Equal' || e.code === 'NumpadAdd' || key === '=' || key === '+') return (actions.zoomIn(), true);
      if (e.code === 'Minus' || e.code === 'NumpadSubtract' || key === '-' || key === '_') return (actions.zoomOut(), true);
      if (e.code === 'Digit0' || e.code === 'Numpad0' || key === '0') return (actions.zoomReset(), true);
    } else if (e.shiftKey && (e.code === 'Digit1' || key === '!' || key === '1')) {
      actions.zoomToFit();
      return true;
    }
    if (key === '?' && !mod) return (actions.showHelp(), true);

    if (mod) {
      // Swallow the browser's own Save / Open / Find-ish defaults even when we do nothing.
      if (key === 's') return (exporting || actions.saveBoard(), true);
      if (key === 'o') return (exporting || actions.openBoard(), true);
      if (key === 'e') return (exporting || actions.startExport(), true);
    }
    if (exporting) return false;

    if (mod) {
      if (key === 'z') return (e.shiftKey ? actions.redo() : actions.undo(), true);
      if (key === 'y') return (actions.redo(), true);
      if (key === 'd') return (actions.duplicateSelection(), true);
      if (key === 'a') return (actions.selectAll(), true);
      if (key === 'l' && e.shiftKey) return (actions.lockSelection(), true);
      return false; // Mod+C / X / V and everything else stay native
    }

    if (key === 'delete' || key === 'backspace') return (actions.deleteSelection(), true);
    if (key === 'enter') {
      // Let a focused button handle its own Enter.
      if (e.target instanceof HTMLButtonElement) return false;
      const only = store.selection.size === 1 ? store.selectedElements()[0] : undefined;
      if (!only || !TEXT_TYPES.has(only.type)) return false;
      store.setEditing(only.id);
      return true;
    }
    const arrow = ARROWS[e.key];
    if (arrow) {
      if (store.selection.size === 0) return false;
      const step = e.shiftKey ? 10 : 1;
      actions.nudge(arrow[0] * step, arrow[1] * step);
      return true;
    }
    if (e.code === 'BracketRight' || key === ']' || key === '}') return (actions.reorder(e.shiftKey ? 'front' : 'forward'), true);
    if (e.code === 'BracketLeft' || key === '[' || key === '{') return (actions.reorder(e.shiftKey ? 'back' : 'backward'), true);

    if (key === 'i') return (actions.insertFiles(), true);
    if (key === 'q') return (actions.toggleToolLock(), true);
    const tool = TOOL_BY_KEY.get(key);
    if (tool) return (actions.setTool(tool), true);
    return false;
  };

  window.addEventListener('keydown', (e) => {
    if (e.isComposing || e.defaultPrevented) return;
    if (keyBelongsToControl(e.target, e.key) || store.editingId !== null) return;
    if (document.querySelector('[aria-modal="true"]')) return;
    if (e.target instanceof Element && e.target.closest('[role="menu"], [role="dialog"]')) return;
    if (handle(e)) e.preventDefault();
  });
}
