/**
 * All pointer / wheel / touch input on the board canvas, and the tool state
 * machines. Owner: tools agent. Split the implementation into more files in
 * src/tools/ as you see fit (select.ts, draw.ts, shapes.ts, eraser.ts, crop.ts ...).
 *
 * GENERAL
 *  - Use Pointer Events with setPointerCapture; the canvas has `touch-action: none`.
 *  - Every tolerance is screen px converted with `/ camera.z` (see types.ts).
 *  - A gesture mutates the store transiently and calls store.commit() exactly
 *    once at the end; cancelling (Escape via cancelGesture(), pointercancel, a
 *    second finger landing) calls store.rollback() and clears the overlay.
 *  - In-progress creations (pen stroke, shape, line) live in
 *    store.overlay.draft and are only added to the store on pointerup.
 *  - Ignore pointerdown from non-primary mouse buttons except middle (pan).
 *    Right-click belongs to the context menu.
 *  - If store.editingId is set when a pointer goes down on the canvas: call
 *    store.setEditing(null) (the text editor commits itself) and swallow that
 *    press (no new gesture) -- except with the text tool... also swallow.
 *
 * NAVIGATION (works in every tool and in export mode)
 *  - wheel: pan by (deltaX, deltaY); with ctrlKey/metaKey (also trackpad
 *    pinch) zoom around the pointer: z *= exp(-deltaY * k) with k chosen so a
 *    mouse wheel notch is ~15-20% (normalise deltaMode lines/pages; clamp
 *    absurd deltas). Always preventDefault (listener must be non-passive).
 *  - Middle-button drag, Space + drag, or the hand tool: pan.
 *  - Two touch pointers: pinch-zoom + pan around the midpoint; starting a
 *    pinch cancels a one-finger gesture in progress.
 *  - Safari `gesturestart/gesturechange` pinch: supported when cheap to do.
 *
 * SELECT TOOL
 *  - Press on a handle of the selection (frameHandles / lineHandles,
 *    hitHandle): resize (Shift = keep aspect, Alt = from centre; text and
 *    images keep aspect by default and Shift frees images), rotate (Shift
 *    snaps to 15 deg), or move a line end / bend point (Shift snaps the end
 *    to 15 deg steps relative to the other end).
 *  - Press on an element (hitTestAll, tolerance 6 px): select it (Shift
 *    toggles membership). Dragging past 3 px moves the whole selection
 *    (Shift constrains to one axis, Alt drags a duplicate instead).
 *    Pressing inside the selection frame of a multi-selection drags it too.
 *  - Press on empty board: clear selection (unless Shift) and drag a marquee
 *    (overlay.marquee); elements intersecting it get selected live.
 *  - Double-click / double-tap (detect manually: two presses < 350 ms and
 *    < 6 px apart): on text / rect / ellipse / diamond / note ->
 *    store.setEditing(id); on a file element -> app.actions.downloadFile(id);
 *    on empty board -> create an empty text element there (text tool style)
 *    and edit it.
 *  - Hover: set overlay.hoverId and an appropriate cursor (move over
 *    elements, the handle's cursor over handles, default otherwise).
 *
 * PEN / HIGHLIGHTER
 *  - Collect points from getCoalescedEvents() when available; skip points
 *    closer than ~0.75 px to the previous one. Live preview through
 *    overlay.draft. On release simplify (simplifyPoints, 0.4 px / z),
 *    createPath, add, commit. A tap leaves a dot. The tool stays active and
 *    nothing gets selected.
 *
 * ERASER
 *  - While dragging, every element touched by the swept segment
 *    (segmentHitsElement, tolerance 8 px) joins overlay.erasing; show a short
 *    fading trail in overlay.eraserTrail. On release remove them and commit.
 *
 * RECT / ELLIPSE / DIAMOND / NOTE
 *  - Drag to size (Shift = square, Alt = from centre). A drag shorter than 4
 *    px creates nothing -- except the note tool, which then creates a
 *    200 x 200 px note centred on the click.
 *  - After creating: add + commit, select it, and unless store.toolLocked
 *    switch to the select tool. Notes immediately enter text editing.
 *
 * LINE / ARROW
 *  - Drag from start to end (Shift snaps the angle to 15 deg steps). Shorter
 *    than 4 px creates nothing. Then same as shapes.
 *
 * TEXT
 *  - Click on an existing text / labelled shape: edit it. Otherwise create an
 *    empty text element at the click (createText + styleForTool), add it
 *    WITHOUT committing, and store.setEditing(id). The text editor commits or
 *    rolls back. Unless toolLocked, switch to the select tool.
 *
 * EXPORT MODE (store.mode === 'export'): tools are disabled; instead
 *  - press on a crop handle (cropHandles / hitHandle): resize (resizeCrop),
 *  - press inside the crop: move it,
 *  - press outside: drag out a brand-new crop rectangle (ignored if < 8 px).
 *  Cursor reflects the action. Navigation still works.
 *
 * CURSORS: crosshair for creation tools, grab/grabbing for hand & space-pan,
 * text for the text tool, a small circle for the eraser (CSS cursor or drawn
 * via the trail), default/move/resize in select.
 */
import type { App, ToolsApi } from '../app';
import type { Point } from '../core/types';

const TODO = (): never => {
  throw new Error('not implemented');
};

export class ToolController implements ToolsApi {
  /** `app.tools` is not available yet while constructing. Attaches all listeners. */
  constructor(canvas: HTMLCanvasElement, app: App) {
    void canvas;
    void app;
  }

  cancelGesture(): boolean {
    return TODO();
  }

  pointerWorld(): Point | null {
    return TODO();
  }

  destroy(): void {
    TODO();
  }
}
