/** Select tool: handles (resize / rotate / line points), move, marquee, double-click. */
import { screenToWorld } from '../core/camera';
import {
  cloneElement,
  elementIntersectsRect,
  hitTestAll,
  lineEnds,
  moveLinePoint,
  resizeElements,
  rotateElements,
  translateElement,
} from '../core/elements';
import { frameCorners, frameHandles, hitHandle, lineHandles, selectionFrame } from '../core/handles';
import { pointInPolygon, rectFromPoints, snapAngle } from '../core/geometry';
import type { Store } from '../core/store';
import type { Handle, LineElement, Point, WBElement } from '../core/types';
import { isTextEditable, labelTargetAt, startNewText } from './draw';
import { CLICK_PX, HIT_PX, screenDist, tapGesture } from './gesture';
import type { Gesture, PointerSample, ToolContext } from './gesture';
import { ANGLE_STEP, constrainAxis, snapToAngle } from './math';

const LINE_STRAIGHTEN_PX = 6;

/** Handles of the current selection (line handles for a single line), or none. */
export function selectionHandles(store: Store): Handle[] {
  if (store.editingId !== null || store.mode === 'export') return [];
  const sel = store.selectedElements();
  if (sel.length === 1 && sel[0].type === 'line') return lineHandles(sel[0], store.camera);
  const frame = selectionFrame(sel);
  return frame ? frameHandles(frame, store.camera) : [];
}

/** Handle under a screen point, or null. */
export function handleAt(store: Store, screen: Point): Handle | null {
  return hitHandle(selectionHandles(store), screen);
}

export function hitElement(store: Store, world: Point): WBElement | null {
  return hitTestAll(store.elements, world, HIT_PX / store.camera.z);
}

/** Pointer offset so a grabbed handle does not jump to the pointer. */
function handleOffset(store: Store, handle: Handle, world: Point): Point {
  const hw = screenToWorld(store.camera, handle);
  return { x: hw.x - world.x, y: hw.y - world.y };
}

function resizeGesture(ctx: ToolContext, p: PointerSample, handle: Handle): Gesture | null {
  const { store } = ctx;
  const originals = store.selectedElements();
  const frame = selectionFrame(originals);
  if (!frame) return null;
  const off = handleOffset(store, handle, p.world);
  const single = originals.length === 1 ? originals[0] : null;
  return {
    move(s) {
      // Images keep their aspect unless Shift; text is always uniform (resizeElements); multi forces it.
      const keepAspect = single?.type === 'image' ? !s.shift : s.shift;
      const target = { x: s.world.x + off.x, y: s.world.y + off.y };
      store.updateElements(resizeElements(originals, frame, handle.id, target, { keepAspect, fromCenter: s.alt }).elements);
    },
    up() {
      store.commit();
    },
    cancel() {
      store.rollback();
    },
    cursor: () => handle.cursor,
  };
}

function rotateGesture(ctx: ToolContext, p: PointerSample): Gesture | null {
  const { store } = ctx;
  const originals = store.selectedElements();
  const frame = selectionFrame(originals);
  if (!frame) return null;
  const c = { x: frame.cx, y: frame.cy };
  const angleOf = (w: Point): number => Math.atan2(w.y - c.y, w.x - c.x);
  const a0 = angleOf(p.world);
  return {
    move(s) {
      let delta = angleOf(s.world) - a0;
      if (!Number.isFinite(delta)) return;
      if (s.shift) delta = snapAngle(frame.rotation + delta, ANGLE_STEP) - frame.rotation;
      store.updateElements(rotateElements(originals, c, delta));
    },
    up() {
      store.commit();
    },
    cancel() {
      store.rollback();
    },
    cursor: () => 'grabbing',
  };
}

function linePointGesture(ctx: ToolContext, p: PointerSample, line: LineElement, which: 'start' | 'end' | 'mid', handle: Handle): Gesture {
  const { store } = ctx;
  const off = handleOffset(store, handle, p.world);
  const { start, end } = lineEnds(line);
  return {
    move(s) {
      let target = { x: s.world.x + off.x, y: s.world.y + off.y };
      if (s.shift && which !== 'mid') target = snapToAngle(which === 'start' ? end : start, target);
      store.updateElements([moveLinePoint(line, which, target, LINE_STRAIGHTEN_PX / store.camera.z)]);
    },
    up() {
      store.commit();
    },
    cancel() {
      store.rollback();
    },
    cursor: () => 'move',
  };
}

/**
 * Drag the current selection once the pointer moves past CLICK_PX. With
 * Alt the drag moves fresh clones instead. `clickSelect`: id to reduce the
 * selection to on a plain click (no drag).
 */
function moveGesture(ctx: ToolContext, p: PointerSample, clickSelect: string | null): Gesture {
  const { store } = ctx;
  const initialSelection = [...store.selection];
  let originals: WBElement[] | null = null;

  return {
    move(s) {
      if (!originals) {
        if (screenDist(s.screen, p.screen) < CLICK_PX) return;
        originals = store.selectedElements();
        if (s.alt && originals.length > 0) {
          originals = originals.map((el) => cloneElement(el, 0, 0));
          store.addElements(originals, { select: true });
        }
      }
      let dx = s.world.x - p.world.x;
      let dy = s.world.y - p.world.y;
      if (s.shift) [dx, dy] = constrainAxis(dx, dy);
      if (!Number.isFinite(dx) || !Number.isFinite(dy)) return;
      store.updateElements(originals.map((el) => translateElement(el, dx, dy)));
    },
    up(s) {
      if (originals) store.commit();
      else if (clickSelect !== null && !s.shift) store.setSelection([clickSelect]);
    },
    cancel() {
      store.rollback();
      store.setSelection(initialSelection.filter((id) => store.getElement(id)));
    },
    cursor: () => (originals ? 'move' : null),
  };
}

function marqueeGesture(ctx: ToolContext, p: PointerSample): Gesture {
  const { store } = ctx;
  const before = [...store.selection];
  const base = p.shift ? before : [];
  if (!p.shift) store.setSelection([]);
  let active = false;

  return {
    move(s) {
      if (!active && screenDist(s.screen, p.screen) < CLICK_PX) return;
      active = true;
      const rect = rectFromPoints(p.world, s.world);
      store.setOverlay({ marquee: rect });
      const hits = store.elements.filter((el) => elementIntersectsRect(el, rect)).map((el) => el.id);
      store.setSelection(new Set([...base, ...hits]));
    },
    up() {
      store.setOverlay({ marquee: null });
    },
    cancel() {
      store.setOverlay({ marquee: null });
      store.setSelection(before);
    },
  };
}

function doubleClickGesture(ctx: ToolContext): Gesture {
  const { store, app } = ctx;
  return tapGesture((s) => {
    const hit = hitElement(store, s.world) ?? labelTargetAt(store, s.world);
    if (!hit) startNewText(ctx, s.world);
    else if (hit.type === 'file') app.actions.downloadFile(hit.id);
    else if (isTextEditable(hit, false)) store.setEditing(hit.id);
  });
}

export function selectGesture(ctx: ToolContext, p: PointerSample, isDouble: boolean): Gesture | null {
  const { store } = ctx;
  if (isDouble) return doubleClickGesture(ctx);

  const handle = handleAt(store, p.screen);
  if (handle) {
    const sel = store.selectedElements();
    if (handle.id === 'rotate') return rotateGesture(ctx, p);
    if (handle.id === 'start' || handle.id === 'end' || handle.id === 'mid') {
      const line = sel.length === 1 ? sel[0] : null;
      return line?.type === 'line' ? linePointGesture(ctx, p, line, handle.id, handle) : null;
    }
    return resizeGesture(ctx, p, handle);
  }

  const hit = hitElement(store, p.world);
  if (hit) {
    const selected = store.selection.has(hit.id);
    if (p.shift) {
      const next = new Set(store.selection);
      if (selected) next.delete(hit.id);
      else next.add(hit.id);
      store.setSelection(next);
      // Deselecting with Shift must not start dragging the rest.
      return selected ? tapGesture(() => {}) : moveGesture(ctx, p, null);
    }
    if (!selected) store.setSelection([hit.id]);
    return moveGesture(ctx, p, selected && store.selection.size > 1 ? hit.id : null);
  }

  const sel = store.selectedElements();
  // Inside the frame of the selection (also a single hollow shape or stroke): drag it.
  const frame = sel.length > 1 || (sel.length === 1 && sel[0].type !== 'line') ? selectionFrame(sel) : null;
  if (frame && pointInPolygon(p.world, frameCorners(frame))) return moveGesture(ctx, p, null);

  return marqueeGesture(ctx, p);
}

/** Hover cursor for the select tool. */
export function selectCursor(store: Store, screen: Point, world: Point): { cursor: string; hoverId: string | null } {
  const handle = handleAt(store, screen);
  if (handle) return { cursor: handle.cursor, hoverId: null };
  const hit = hitElement(store, world);
  if (hit) return { cursor: 'move', hoverId: hit.id };
  const sel = store.selectedElements();
  const frame = sel.length > 1 || (sel.length === 1 && sel[0].type !== 'line') ? selectionFrame(sel) : null;
  if (frame && pointInPolygon(world, frameCorners(frame))) return { cursor: 'move', hoverId: null };
  return { cursor: 'default', hoverId: null };
}
