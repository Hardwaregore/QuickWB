/**
 * Selection frame + handle geometry shared by the select tool (hit-testing)
 * and the Board (drawing). Pure. Owner: core-geometry agent.
 */
import { worldToScreen } from './camera';
import { elementCenter, elementsAABB, handleDirection, lineEnds } from './elements';
import { boundsOfPoints, rectFromPoints, rotatePoint } from './geometry';
import type { Camera, Handle, HandleId, LineElement, Point, Rect, SelectionFrame, WBElement } from './types';

/** Distance in screen px between the frame's top edge and the rotate handle. */
export const ROTATE_HANDLE_OFFSET = 24;
/** Screen px radius within which a handle is grabbed. */
export const HANDLE_HIT_RADIUS = 10;

/** Below this many screen px on a side, the edge handles of that axis are hidden. */
const MIN_EDGE_HANDLE_PX = 40;
/**
 * Below this many screen px on a side, the corner handles' grab circles cover
 * most of the frame across that side (2 * HANDLE_HIT_RADIUS plus a margin).
 */
export const SMALL_FRAME_PX = 2 * HANDLE_HIT_RADIUS + 8;

const RESIZE_HANDLES: readonly HandleId[] = ['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w'];

/**
 * Frame for a selection:
 *  - none: null
 *  - one element: its own oriented box (so handles follow its rotation)
 *  - several: the axis-aligned union of elementAABB, rotation 0
 */
export function selectionFrame(els: readonly WBElement[]): SelectionFrame | null {
  if (els.length === 0) return null;
  if (els.length === 1) {
    const el = els[0];
    const c = elementCenter(el);
    return { cx: c.x, cy: c.y, w: el.w, h: el.h, rotation: el.rotation };
  }
  const r = elementsAABB(els);
  if (!r) return null;
  return { cx: r.x + r.w / 2, cy: r.y + r.h / 2, w: r.w, h: r.h, rotation: 0 };
}

/** World point at frame-local offset (dx, dy) from the centre. */
function framePoint(frame: SelectionFrame, dx: number, dy: number): Point {
  const c = { x: frame.cx, y: frame.cy };
  return rotatePoint({ x: c.x + dx, y: c.y + dy }, c, frame.rotation);
}

/** The 4 world corners of a frame: nw, ne, se, sw. */
export function frameCorners(frame: SelectionFrame): [Point, Point, Point, Point] {
  const hw = frame.w / 2;
  const hh = frame.h / 2;
  return [framePoint(frame, -hw, -hh), framePoint(frame, hw, -hh), framePoint(frame, hw, hh), framePoint(frame, -hw, hh)];
}

/** Axis-aligned world bounds of a frame. */
export function frameAABB(frame: SelectionFrame): Rect {
  return boundsOfPoints(frameCorners(frame)) ?? { x: frame.cx, y: frame.cy, w: 0, h: 0 };
}

const AXIS_CURSORS = ['ew-resize', 'nwse-resize', 'ns-resize', 'nesw-resize'] as const;

/** Resize cursor for a handle whose outward direction (screen, y-down) is (dx, dy). */
function resizeCursor(dx: number, dy: number, rotation: number): string {
  const angle = Math.atan2(dy, dx) + (Number.isFinite(rotation) ? rotation : 0);
  const deg = ((((angle * 180) / Math.PI) % 180) + 180) % 180;
  return AXIS_CURSORS[Math.round(deg / 45) % 4];
}

/**
 * Resize + rotate handles for a frame, in screen space.
 * Returns the 8 resize handles and 'rotate' (placed ROTATE_HANDLE_OFFSET px
 * outside the top edge centre, following the frame rotation). Omitted:
 *  - the edge handles ('n','e','s','w') along a side shorter than 40 px on
 *    screen, so the corners stay usable;
 *  - edge handles that would only resize a zero extent ('n'/'s' of a
 *    zero-height frame, 'e'/'w' of a zero-width one): they do nothing and sit
 *    on the element, in the way of moving it;
 *  - all resize handles when the whole frame is under HANDLE_HIT_RADIUS px
 *    on screen (e.g. a pen dot): they would cover the element. Zoom in to
 *    resize it.
 * Cursors account for rotation (e.g. 'nwse-resize', 'ns-resize', 'grab' for rotate).
 */
export function frameHandles(frame: SelectionFrame, camera: Camera): Handle[] {
  const sw = frame.w * camera.z;
  const sh = frame.h * camera.z;
  const handles: Handle[] = [];
  const tiny = !(Math.max(sw, sh) >= HANDLE_HIT_RADIUS);
  for (const id of tiny ? [] : RESIZE_HANDLES) {
    const dir = handleDirection(id);
    if (!dir) continue;
    const [hx, hy] = dir;
    // n/s sit on the horizontal edges (crowd the corners when the frame is narrow), e/w on the vertical ones.
    if (hx === 0 && (sw < MIN_EDGE_HANDLE_PX || frame.h === 0)) continue;
    if (hy === 0 && (sh < MIN_EDGE_HANDLE_PX || frame.w === 0)) continue;
    const s = worldToScreen(camera, framePoint(frame, (hx * frame.w) / 2, (hy * frame.h) / 2));
    handles.push({ id, x: s.x, y: s.y, cursor: resizeCursor(hx, hy, frame.rotation) });
  }
  const top = worldToScreen(camera, framePoint(frame, 0, -frame.h / 2));
  const off = rotatePoint({ x: 0, y: -ROTATE_HANDLE_OFFSET }, { x: 0, y: 0 }, frame.rotation);
  handles.push({ id: 'rotate', x: top.x + off.x, y: top.y + off.y, cursor: 'grab' });
  return handles;
}

/**
 * True when a side of the frame is under SMALL_FRAME_PX on screen, so its
 * resize handles cover much of it. The select tool then lets a press on the
 * selection's body win over a resize handle (see tools/select.ts), so small
 * elements are moved rather than resized; handles stay grabbable from outside.
 */
export function isSmallFrame(frame: SelectionFrame, camera: Camera): boolean {
  return Math.min(frame.w * camera.z, frame.h * camera.z) < SMALL_FRAME_PX;
}

/**
 * Below this many screen px of length (start -> bend point -> end), the grab
 * circles of a line's three handles would cover the whole line (two radii per
 * gap, plus a margin), so a press anywhere on it would bend it or move an end.
 */
export const SMALL_LINE_PX = 4 * HANDLE_HIT_RADIUS + 8;

/** On-screen length of a line through its bend point (screen px). */
function lineScreenLength(line: LineElement, camera: Camera): number {
  const { start, end, mid } = lineEnds(line);
  const m = mid ?? { x: (start.x + end.x) / 2, y: (start.y + end.y) / 2 };
  return (Math.hypot(m.x - start.x, m.y - start.y) + Math.hypot(end.x - m.x, end.y - m.y)) * camera.z;
}

/**
 * Handles of a single selected line: start, end and the bend point ('mid',
 * on the curve or the midpoint of a straight line). End points show a
 * crosshair cursor and the bend point a pointer, so hover tells them apart
 * from the move cursor of the line body. A line shorter than SMALL_LINE_PX on
 * screen has no bend handle (zoom in to bend it), and its end handles are
 * grabbed within lineHandleRadius only, so the middle of the line drags it.
 */
export function lineHandles(line: LineElement, camera: Camera): Handle[] {
  const { start, end, mid } = lineEnds(line);
  const m = mid ?? { x: (start.x + end.x) / 2, y: (start.y + end.y) / 2 };
  const s = worldToScreen(camera, start);
  const e = worldToScreen(camera, end);
  const handles: Handle[] = [
    { id: 'start', x: s.x, y: s.y, cursor: 'crosshair' },
    { id: 'end', x: e.x, y: e.y, cursor: 'crosshair' },
  ];
  if (lineScreenLength(line, camera) >= SMALL_LINE_PX) {
    const ms = worldToScreen(camera, m);
    handles.push({ id: 'mid', x: ms.x, y: ms.y, cursor: 'pointer' });
  }
  return handles;
}

/**
 * Grab radius (screen px) of a line's handles: HANDLE_HIT_RADIUS, or a
 * quarter of the on-screen length for a line shorter than SMALL_LINE_PX.
 */
export function lineHandleRadius(line: LineElement, camera: Camera): number {
  const len = lineScreenLength(line, camera);
  return len >= SMALL_LINE_PX || !Number.isFinite(len) ? HANDLE_HIT_RADIUS : Math.min(HANDLE_HIT_RADIUS, len / 4);
}

/** Closest handle within `radius` screen px of the screen point, or null. */
export function hitHandle(handles: readonly Handle[], screen: Point, radius: number = HANDLE_HIT_RADIUS): Handle | null {
  let best: Handle | null = null;
  let bestD = Infinity;
  for (const h of handles) {
    const d = Math.hypot(h.x - screen.x, h.y - screen.y);
    if (d <= radius && d < bestD) {
      best = h;
      bestD = d;
    }
  }
  return best;
}

/**
 * Handles for a crop rectangle (world rect): the 8 resize handles only, with
 * plain resize cursors. Edge handles are never omitted.
 */
export function cropHandles(crop: Rect, camera: Camera): Handle[] {
  const handles: Handle[] = [];
  for (const id of RESIZE_HANDLES) {
    const dir = handleDirection(id);
    if (!dir) continue;
    const [hx, hy] = dir;
    const s = worldToScreen(camera, { x: crop.x + ((hx + 1) / 2) * crop.w, y: crop.y + ((hy + 1) / 2) * crop.h });
    handles.push({ id, x: s.x, y: s.y, cursor: resizeCursor(hx, hy, 0) });
  }
  return handles;
}

/**
 * Resize a crop rect by dragging `handle` to the world `pointer`. The opposite
 * side stays fixed; dragging past it flips (result is always normalised with
 * w, h >= 0).
 */
export function resizeCrop(crop: Rect, handle: Handle['id'], pointer: Point): Rect {
  const dir = handleDirection(handle);
  if (!dir || !Number.isFinite(pointer.x) || !Number.isFinite(pointer.y)) return crop;
  const [hx, hy] = dir;
  let x1 = crop.x;
  let x2 = crop.x + crop.w;
  let y1 = crop.y;
  let y2 = crop.y + crop.h;
  if (hx < 0) x1 = pointer.x;
  if (hx > 0) x2 = pointer.x;
  if (hy < 0) y1 = pointer.y;
  if (hy > 0) y2 = pointer.y;
  return rectFromPoints({ x: x1, y: y1 }, { x: x2, y: y2 });
}
