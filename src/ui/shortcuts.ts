/**
 * Global keyboard shortcuts. Owner: ui-editing agent.
 *
 * Implements exactly the table in shortcutlist.ts by calling app.actions.
 *  - Ignore events whose target isEditableTarget() (text editor, inputs) and
 *    events with e.isComposing; ignore when a modal dialog is open
 *    (document.querySelector('[aria-modal="true"]')).
 *  - Single-letter tool keys only fire without Ctrl/Meta/Alt.
 *  - Mod+C / Mod+X / Mod+V are NOT handled here (native clipboard events in
 *    io/clipboard.ts do it).
 *  - Escape: first app.tools.cancelGesture(); if nothing was cancelled: in
 *    export mode -> actions.cancelExport(); else if selection -> clear it;
 *    else if tool != select -> actions.setTool('select').
 *  - Enter with exactly one text-bearing element selected -> store.setEditing(id).
 *  - In export mode only navigation (zoom keys), Escape and '?' work.
 *  - preventDefault for every handled combo (notably Mod+S, Mod+O, Mod+E,
 *    Mod+D, Mod+A, Mod+0/+/-, Backspace, arrows, Space is left to the tools).
 *  - Use e.key (case-insensitive) with e.code fallbacks for layout-sensitive
 *    keys ('=', '-', '[', ']', '1').
 */
import type { App } from '../app';

export function initShortcuts(app: App): void {
  void app;
  console.warn('shortcuts: not implemented yet');
}
