/**
 * Editing commands that only need the Store. Each one leaves the store in a
 * committed state (calls store.commit() when it changed elements), except
 * applyStyle() while text is being edited: that change joins the editing
 * session, which the text editor commits as one undo step.
 * Owner: store agent.
 */
import { fitRect, screenToWorld, stepZoom, zoomAt } from './camera';
import { cornerRadiusValue, takesCornerRadius } from './corners';
import { cloneElement, cloneElements, contentBounds, newId, createGraph, defaultGraphContent, elementsAABB, relayout, styleForTool, translateElement, withoutLock, type GraphContent } from './elements';
import type { Store } from './store';
import type { Point, Rect, Style, WBElement } from './types';

/** Highlighter strokes are this many times wider than the chosen stroke width. */
const HIGHLIGHTER_FACTOR = 5;
const FIT_PADDING_PX = 64;
/** Content smaller than this fraction of the viewport at 100% is zoomed to fit fully. */
const DEEP_ZOOM_FRACTION = 1 / 20;

export function deleteSelection(store: Store): void {
  if (store.selection.size === 0) return;
  store.removeElements([...store.selection]);
  store.commit();
}
/** Duplicate the selection, offset by 16 screen px down-right, and select the copies. */
export function duplicateSelection(store: Store): void {
  const sel = store.selectedElements();
  if (sel.length === 0) return;
  const d = 16 / store.camera.z;
  store.addElements(
    cloneElements(sel, d, d),
    { select: true },
  );
  store.commit();
}
/** The selected elements become one group (at least two unlocked ones). */
export function groupSelection(store: Store): void {
  const sel = store.selectedElements().filter((el) => !el.locked);
  if (sel.length < 2) return;
  const first = sel[0].group;
  // Already exactly one group.
  if (first !== undefined && sel.every((el) => el.group === first)) return;
  const group = newId();
  store.updateElements(sel.map((el): WBElement => ({ ...el, group })));
  store.commit();
}
/** Dissolve the groups of the selected elements. */
export function ungroupSelection(store: Store): void {
  const sel = store.selectedElements().filter((el) => el.group !== undefined);
  if (sel.length === 0) return;
  store.updateElements(
    sel.map((el): WBElement => {
      const { group: _dropped, ...rest } = el;
      return rest as WBElement;
    }),
  );
  store.commit();
}
/** Select every unlocked element (switches to the select tool). */
export function selectAll(store: Store): void {
  store.setTool('select');
  store.setSelection(store.elements.filter((e) => !e.locked).map((e) => e.id));
}
export type ReorderDirection = 'front' | 'back' | 'forward' | 'backward';
/** Change z-order of the selection, preserving the relative order of the selected elements. */
export function reorderSelection(store: Store, direction: ReorderDirection): void {
  const sel = store.selection;
  if (sel.size === 0) return;
  const cur = store.elements;
  let next: WBElement[];
  if (direction === 'front') {
    next = [...cur.filter((e) => !sel.has(e.id)), ...cur.filter((e) => sel.has(e.id))];
  } else if (direction === 'back') {
    next = [...cur.filter((e) => sel.has(e.id)), ...cur.filter((e) => !sel.has(e.id))];
  } else {
    // Hop each selected element over its nearest unselected neighbour; sweep away from the
    // direction of travel so a selected block moves as one.
    next = [...cur];
    if (direction === 'forward') {
      for (let i = next.length - 2; i >= 0; i--) {
        if (sel.has(next[i].id) && !sel.has(next[i + 1].id)) [next[i], next[i + 1]] = [next[i + 1], next[i]];
      }
    } else {
      for (let i = 1; i < next.length; i++) {
        if (sel.has(next[i].id) && !sel.has(next[i - 1].id)) [next[i], next[i - 1]] = [next[i - 1], next[i]];
      }
    }
  }
  if (next.every((e, i) => e === cur[i])) return;
  store.setElements(next);
  store.commit();
}
/** Move the selection by a SCREEN px delta (arrow keys). */
export function nudgeSelection(store: Store, dxScreen: number, dyScreen: number): void {
  if (!Number.isFinite(dxScreen) || !Number.isFinite(dyScreen)) return;
  if (dxScreen === 0 && dyScreen === 0) return;
  const sel = store.selectedElements();
  if (sel.length === 0) return;
  const z = store.camera.z;
  store.updateElements(sel.map((el) => translateElement(el, dxScreen / z, dyScreen / z)));
  store.commit();
}

/**
 * Apply a style change coming from the style panel. `patch` uses SCREEN px
 * for strokeWidth / fontSize (same units as store.prefs).
 *  - Always merges into store.prefs.
 *  - If elements are selected: applies to each (strokeWidth / fontSize divided
 *    by the current zoom), re-runs relayout() for text-bearing elements, commits.
 *  - While text is being edited (store.editingId) it applies to that element
 *    only and does NOT commit: the text editor commits (or rolls back) the whole
 *    session, so it stays one undo step and a new empty text leaves no trace.
 *  - Highlighter paths keep their 5x width factor.
 *  - cornerRadius (a share, clamped to 0..0.5) only reaches rect / diamond / note.
 *  - `preview`: applies to the selection without committing, for a slider
 *    that is still being dragged; the final call without it commits the
 *    whole drag as one undo step (or store.rollback() drops it).
 */
export function applyStyle(store: Store, input: Partial<Style>, opts?: { preview?: boolean }): void {
  const { cornerRadius: rawCorners, ...rest } = input;
  const corners = cornerRadiusValue(rawCorners);
  const patch: Partial<Style> = corners === undefined ? rest : { ...rest, cornerRadius: corners };
  store.setPrefs(patch);
  const edited = store.editingId === null ? undefined : store.getElement(store.editingId);
  const sel = edited ? [edited] : store.selectedElements();
  if (sel.length === 0) return;
  const z = store.camera.z;
  const retext = patch.fontSize !== undefined || patch.fontFamily !== undefined;

  const updated = sel.map((el): WBElement => {
    const style: Record<string, unknown> = { ...el.style };
    let applies = false;
    for (const [k, v] of Object.entries(patch)) {
      if (k === 'cornerRadius' && !takesCornerRadius(el.type)) continue;
      if (v !== undefined) {
        style[k] = v;
        applies = true;
      }
    }
    // Nothing in the patch is for this element (a corner radius on a mixed selection's ellipse).
    if (!applies) return el;
    if (patch.strokeWidth !== undefined) {
      const factor = el.type === 'path' && el.highlighter ? HIGHLIGHTER_FACTOR : 1;
      style.strokeWidth = (patch.strokeWidth * factor) / z;
    }
    if (patch.fontSize !== undefined) style.fontSize = patch.fontSize / z;
    const next = { ...el, style: style as unknown as Style } as WBElement;
    const hasText = 'text' in next && next.text !== '';
    return retext || hasText ? relayout(next) : next;
  });
  store.updateElements(updated);
  if (!edited && !opts?.preview) store.commit();
}
/**
 * The style the panel should display, in SCREEN px units: the first selected
 * element's style (strokeWidth / fontSize multiplied by zoom) or, with no
 * selection, store.prefs.
 */
export function currentStyle(store: Store): Style {
  const first = store.selectedElements()[0];
  if (!first) return store.prefs;
  const z = store.camera.z;
  const factor = first.type === 'path' && first.highlighter ? HIGHLIGHTER_FACTOR : 1;
  return {
    ...first.style,
    strokeWidth: (first.style.strokeWidth * z) / factor,
    fontSize: first.style.fontSize * z,
  };
}

/** Insert elements centred on a world point (or the viewport centre), select them, switch to select tool, commit. */
export function insertElements(store: Store, els: readonly WBElement[], center?: Point): void {
  const box = elementsAABB(els);
  if (!box) return;
  const c = center ?? viewportCenter(store);
  if (!Number.isFinite(c.x) || !Number.isFinite(c.y)) return;
  const dx = c.x - (box.x + box.w / 2);
  const dy = c.y - (box.y + box.h / 2);
  store.setTool('select');
  store.addElements(
    els.map((el) => translateElement(el, dx, dy)),
    { select: true },
  );
  store.commit();
}

/** Size of a new graph on screen (px), and the share of the free area it may fill. */
const NEW_GRAPH_PX = { w: 480, h: 360, fill: 0.8 };
/** Width the graph panel (src/graph/) takes at the left of a wide screen, margins included. */
const GRAPH_PANEL_PX = 312;

/** A new interactive graph (`content`, else a blank one) in the middle of `area` (screen px), selected. */
export function insertGraph(store: Store, free: Rect, content: GraphContent = defaultGraphContent()): void {
  const z = store.camera.z;
  // On wide screens the new graph sits beside its panel, not under it.
  const shift = store.viewport.w >= 640 ? Math.max(0, GRAPH_PANEL_PX - free.x) : 0;
  const area = free.w - shift >= 240 ? { ...free, x: free.x + shift, w: free.w - shift } : free;
  const k = Math.min(1, (area.w * NEW_GRAPH_PX.fill) / NEW_GRAPH_PX.w, (area.h * NEW_GRAPH_PX.fill) / NEW_GRAPH_PX.h);
  const w = (NEW_GRAPH_PX.w * (k > 0 ? k : 1)) / z;
  const h = (NEW_GRAPH_PX.h * (k > 0 ? k : 1)) / z;
  const style = { ...styleForTool(store.prefs, z, 'select'), opacity: 1, fontSize: 13 / z };
  const centre = screenToWorld(store.camera, { x: area.x + area.w / 2, y: area.y + area.h / 2 });
  insertElements(store, [createGraph({ x: 0, y: 0, w, h }, content, style)], centre);
}

/** Lock every selected element (see BaseElement.locked), clear the selection, commit. */
export function lockSelection(store: Store): void {
  const sel = store.selectedElements();
  if (sel.length === 0) return;
  store.updateElements(sel.map((el): WBElement => (el.locked ? el : { ...el, locked: true })));
  // Cleared before commit so the history step never has a locked element selected.
  store.setSelection([]);
  store.commit();
}
/** Unlock one element, select it (switching to the select tool), commit. No-op for unknown / unlocked ids. */
export function unlockElement(store: Store, id: string): void {
  const el = store.getElement(id);
  if (!el?.locked) return;
  store.setTool('select');
  store.updateElements([withoutLock(el)]);
  store.setSelection([id]);
  store.commit();
}

/**
 * Unlock every locked element and select them (switching to the select tool),
 * one commit: the keyboard path back from Mod+Shift+L (main menu and context
 * menu "Unlock all"). No-op when nothing is locked.
 */
export function unlockAll(store: Store): void {
  const locked = store.elements.filter((el) => el.locked);
  if (locked.length === 0) return;
  store.setTool('select');
  store.updateElements(locked.map(withoutLock));
  store.setSelection(locked.map((el) => el.id));
  store.commit();
}

/** Remove everything (undoable). */
export function clearBoard(store: Store): void {
  if (store.elements.length === 0) return;
  store.setElements([]);
  store.commit();
}

// ------------------------------------------------------------ camera
function viewportCenterScreen(store: Store): Point {
  return { x: store.viewport.w / 2, y: store.viewport.h / 2 };
}
/** Zoom in/out one step around the viewport centre. */
export function zoomStep(store: Store, direction: 1 | -1): void {
  const cam = store.camera;
  store.setCamera(zoomAt(cam, viewportCenterScreen(store), stepZoom(cam.z, direction)));
}
/** Zoom to exactly 100% around the viewport centre. */
export function zoomReset(store: Store): void {
  store.setCamera(zoomAt(store.camera, viewportCenterScreen(store), 1));
}
/**
 * Fit all content (or, when empty, centre the origin at 100%). Padding 64
 * screen px; never zooms in past 100% unless the content is under 1/20 of the
 * viewport's smaller side at 100% (deep-zoom content), which is fitted fully.
 * `area` (screen px, default the whole viewport) is the part of the viewport
 * to fit into, e.g. the part not covered by floating chrome.
 */
export function zoomToFit(store: Store, area?: Rect): void {
  const vp = store.viewport;
  const bounds = contentBounds(store.elements);
  if (!bounds) {
    store.setCamera({ x: -vp.w / 2, y: -vp.h / 2, z: 1 });
    return;
  }
  if (!(vp.w > 0 && vp.h > 0)) return;
  const a = area && area.w > 0 && area.h > 0 ? area : { x: 0, y: 0, w: vp.w, h: vp.h };
  const size = { w: a.w, h: a.h };
  const pad = Math.min(FIT_PADDING_PX, a.w / 8, a.h / 8);
  const fit = fitRect(bounds, size, pad);
  const tiny = Math.max(bounds.w, bounds.h) < Math.min(vp.w, vp.h) * DEEP_ZOOM_FRACTION;
  const cam = fit.z > 1 && !tiny ? fitRect(bounds, size, pad, { maxZoom: 1 }) : fit;
  store.setCamera({ x: cam.x - a.x / cam.z, y: cam.y - a.y / cam.z, z: cam.z });
}
/** Fit a world rect with padding (used by export auto-crop). */
export function zoomToRect(store: Store, rect: Rect, paddingPx: number): void {
  const vp = store.viewport;
  if (!(vp.w > 0 && vp.h > 0)) return;
  store.setCamera(fitRect(rect, vp, paddingPx));
}
/** World point at the centre of the viewport. */
export function viewportCenter(store: Store): Point {
  return screenToWorld(store.camera, viewportCenterScreen(store));
}
