/**
 * Global keyboard shortcuts. Owner: ui-editing agent.
 *
 * Runs the commands of core/keymap.ts (with the user's bindings) by calling
 * app.actions, plus the fixed keys Escape and the arrows.
 *  - Ignore keys that belong to the focused control (keyBelongsToControl:
 *    typing in text inputs; arrows / Home / End / Page keys / Space on the
 *    opacity slider, radio groups, switches and buttons; Backspace / Delete on
 *    the slider and colour input) and events with e.isComposing; ignore when a
 *    modal dialog is open.
 *  - Mod+C / Mod+X / Mod+V are NOT handled here (native clipboard events in
 *    io/clipboard.ts do it).
 *  - Escape (with or without modifiers, so it also cancels an Alt-duplicate
 *    drag or an Alt from-centre shape): cancel gesture, else leave export
 *    mode, else clear selection, else back to the select tool.
 *  - In export mode only navigation (zoom commands), Escape and help work.
 *  - A tool command set to "hold" (core/keymap.ts isHold) is active while its
 *    key is down: ui/holdtool.ts. Key releases are always followed, whatever
 *    has the focus, so a held tool cannot get stuck.
 */
import type { App } from '../app';
import { bindingModifiers, currentBindings, isHold, matchBinding, type CommandId } from '../core/keymap';
import type { ToolId } from '../core/types';
import { isMac, keyBelongsToControl } from './dom';
import { trackFocusOrigin } from './focusorigin';
import { HoldTool, type HoldKey } from './holdtool';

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

  const hold = new HoldTool({
    tool: () => store.tool,
    setTool: (tool) => actions.setTool(tool),
    busy: () => app.tools.isBusy(),
    editing: () => store.editingId !== null,
  });
  const holdKey = (e: KeyboardEvent): HoldKey => ({
    code: e.code,
    key: e.key,
    mod: isMac() ? e.metaKey : e.ctrlKey,
    alt: e.altKey,
    shift: e.shiftKey,
  });

  const onEscape = (): void => {
    if (app.tools.cancelGesture()) return;
    if (store.mode === 'export') actions.cancelExport();
    else if (store.selection.size > 0) store.setSelection([]);
    else if (store.tool !== 'select') actions.setTool('select');
  };

  /** Returns true when the event was handled. */
  const run = (id: CommandId, binding: string, e: KeyboardEvent): boolean => {
    // Navigation and help: allowed everywhere.
    switch (id) {
      case 'zoomIn':
        return (actions.zoomIn(), true);
      case 'zoomOut':
        return (actions.zoomOut(), true);
      case 'zoomReset':
        return (actions.zoomReset(), true);
      case 'zoomToFit':
        return (actions.zoomToFit(), true);
      case 'help':
        return (actions.showHelp(), true);
    }
    const exporting = store.mode === 'export';
    // Swallow the browser's own Save / Open / Find-ish defaults even when we do nothing.
    switch (id) {
      case 'saveBoard':
        return (exporting || actions.saveBoard(), true);
      case 'openBoard':
        return (exporting || actions.openBoard(), true);
      case 'export':
        return (exporting || actions.startExport(), true);
    }
    if (exporting) return false;

    switch (id) {
      case 'undo':
        return (actions.undo(), true);
      case 'redo':
        return (actions.redo(), true);
      case 'duplicate':
        return (actions.duplicateSelection(), true);
      case 'selectAll':
        return (actions.selectAll(), true);
      case 'lock':
        return (actions.lockSelection(), true);
      case 'group':
        return (actions.groupSelection(), true);
      case 'ungroup':
        return (actions.ungroupSelection(), true);
      case 'delete':
        return (actions.deleteSelection(), true);
      case 'editText': {
        // Let a focused button handle its own Enter.
        if (e.key === 'Enter' && e.target instanceof HTMLButtonElement) return false;
        const only = store.selection.size === 1 ? store.selectedElements()[0] : undefined;
        if (!only || !TEXT_TYPES.has(only.type)) return false;
        store.setEditing(only.id);
        return true;
      }
      case 'forward':
        return (actions.reorder('forward'), true);
      case 'backward':
        return (actions.reorder('backward'), true);
      case 'front':
        return (actions.reorder('front'), true);
      case 'back':
        return (actions.reorder('back'), true);
      case 'insertFiles':
        return (actions.insertFiles(), true);
      case 'insertGraph':
        return (actions.insertGraph(), true);
      case 'handwritingToLatex':
        return (actions.handwritingToLatex(), true);
      case 'toggleToolLock':
        return (actions.toggleToolLock(), true);
      case 'home':
        return (actions.goHome(), true);
      default:
        if (!id.startsWith('tool.')) return false;
        if (isHold(id)) {
          hold.press(id.slice('tool.'.length) as ToolId, holdKey(e), bindingModifiers(binding), e.repeat);
          return true;
        }
        // Picked for good: a tool held meanwhile does not come back over it.
        hold.drop();
        actions.setTool(id.slice('tool.'.length) as ToolId);
        return true;
    }
  };

  const handle = (e: KeyboardEvent): boolean => {
    // Before the modifier checks: Alt is held during exactly the gestures Escape must cancel.
    if (e.key === 'Escape') return (onEscape(), true);
    const match = matchBinding(e, currentBindings(), isMac());
    if (match !== null) return run(match.id, match.binding, e);
    const arrow = ARROWS[e.key];
    if (!arrow || e.ctrlKey || e.metaKey || e.altKey) return false;
    if (store.mode === 'export' || store.selection.size === 0) return false;
    const step = e.shiftKey ? 10 : 1;
    actions.nudge(arrow[0] * step, arrow[1] * step);
    return true;
  };

  window.addEventListener('keydown', (e) => {
    if (e.isComposing || e.defaultPrevented) return;
    if (keyBelongsToControl(e.target, e.key) || store.editingId !== null) return;
    if (document.querySelector('[aria-modal="true"]')) return;
    if (e.target instanceof Element && e.target.closest('[role="menu"], [role="dialog"]')) return;
    if (handle(e)) e.preventDefault();
  });

  window.addEventListener('keyup', (e) => hold.keyUp(holdKey(e)));
  // The release of a key cannot be seen from another window.
  window.addEventListener('blur', () => hold.release());
  // Capture: before the tools finish the gesture; bubble: after.
  for (const type of ['pointerup', 'pointercancel'] as const) {
    window.addEventListener(type, () => hold.pointerEnding(), true);
    window.addEventListener(type, () => hold.pointerEnded());
  }
}
