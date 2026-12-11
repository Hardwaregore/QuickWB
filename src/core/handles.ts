/**
 * Selection frame + handle geometry shared by the select tool (hit-testing)
 * and the Board (drawing). Pure. Owner: core-geometry agent.
 */
import type { Camera, Handle, LineElement, Point, Rect, SelectionFrame, WBElement } from './types';

const TODO = (): never => {
  throw new Error('not implemented');
};

/** Distance in screen px between the frame's top edge and the rotate handle. */
export const ROTATE_HANDLE_OFFSET = 24;
/** Screen px radius within which a handle is grabbed. */
export const HANDLE_HIT_RADIUS = 10;

/**
 * Frame for a selection:
 *  - none: null
 *  - one element: its own oriented box (so handles follow its rotation)
 *  - several: the axis-aligned union of elementAABB, rotation 0
 */
export function selectionFrame(els: readonly WBElement[]): SelectionFrame | null {
  return TODO();
}

/** The 4 world corners of a frame: nw, ne, se, sw. */
export function frameCorners(frame: SelectionFrame): [Point, Point, Point, Point] {
  return TODO();
}

/** Axis-aligned world bounds of a frame. */
export function frameAABB(frame: SelectionFrame): Rect {
  return TODO();
}

/**
 * Resize + rotate handles for a frame, in screen space.
 * Returns the 8 resize handles and 'rotate' (placed ROTATE_HANDLE_OFFSET px
 * outside the top edge centre, following the frame rotation). When the frame
 * is small on screen (< 40 px on a side) the edge handles ('n','e','s','w')
 * on that axis are omitted so the corners stay usable. Cursors account for
 * rotation (e.g. 'nwse-resize', 'ns-resize', 'grab' for rotate).
 */
export function frameHandles(frame: SelectionFrame, camera: Camera): Handle[] {
  return TODO();
}

/** Handles for a single selected line: 'start', 'end' and 'mid' (bend). */
export function lineHandles(line: LineElement, camera: Camera): Handle[] {
  return TODO();
}

/** Closest handle within `radius` screen px of the screen point, or null. */
export function hitHandle(handles: readonly Handle[], screen: Point, radius?: number): Handle | null {
  return TODO();
}

/**
 * Handles for a crop rectangle (world rect): the 8 resize handles only, with
 * plain resize cursors. Edge handles are never omitted.
 */
export function cropHandles(crop: Rect, camera: Camera): Handle[] {
  return TODO();
}

/**
 * Resize a crop rect by dragging `handle` to the world `pointer`. The opposite
 * side stays fixed; dragging past it flips (result is always normalised with
 * w, h >= 0).
 */
export function resizeCrop(crop: Rect, handle: Handle['id'], pointer: Point): Rect {
  return TODO();
}
