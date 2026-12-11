/**
 * Editing commands that only need the Store. Each one leaves the store in a
 * committed state (calls store.commit() when it changed elements).
 * Owner: store agent.
 */
import type { Store } from './store';
import type { Point, Rect, Style, WBElement } from './types';

const TODO = (): never => {
  throw new Error('not implemented');
};

export function deleteSelection(store: Store): void {
  TODO();
}
/** Duplicate the selection, offset by 16 screen px down-right, and select the copies. */
export function duplicateSelection(store: Store): void {
  TODO();
}
/** Select every element (switches to the select tool). */
export function selectAll(store: Store): void {
  TODO();
}
export type ReorderDirection = 'front' | 'back' | 'forward' | 'backward';
/** Change z-order of the selection, preserving the relative order of the selected elements. */
export function reorderSelection(store: Store, direction: ReorderDirection): void {
  TODO();
}
/** Move the selection by a SCREEN px delta (arrow keys). */
export function nudgeSelection(store: Store, dxScreen: number, dyScreen: number): void {
  TODO();
}

/**
 * Apply a style change coming from the style panel. `patch` uses SCREEN px
 * for strokeWidth / fontSize (same units as store.prefs).
 *  - Always merges into store.prefs.
 *  - If elements are selected: applies to each (strokeWidth / fontSize divided
 *    by the current zoom), re-runs relayout() for text-bearing elements, commits.
 *  - Highlighter paths keep their 5x width factor.
 */
export function applyStyle(store: Store, patch: Partial<Style>): void {
  TODO();
}
/**
 * The style the panel should display, in SCREEN px units: the first selected
 * element's style (strokeWidth / fontSize multiplied by zoom) or, with no
 * selection, store.prefs.
 */
export function currentStyle(store: Store): Style {
  return TODO();
}

/** Insert elements centred on a world point (or the viewport centre), select them, switch to select tool, commit. */
export function insertElements(store: Store, els: readonly WBElement[], center?: Point): void {
  TODO();
}

/** Remove everything (undoable). */
export function clearBoard(store: Store): void {
  TODO();
}

// ------------------------------------------------------------ camera
/** Zoom in/out one step around the viewport centre. */
export function zoomStep(store: Store, direction: 1 | -1): void {
  TODO();
}
/** Zoom to exactly 100% around the viewport centre. */
export function zoomReset(store: Store): void {
  TODO();
}
/** Fit all content (or, when empty, reset to origin at 100%). Padding 64 screen px, never zooming in past 100%... unless the content is smaller than 1/20 of the viewport at 100%, then it is fitted fully (deep-zoom content). */
export function zoomToFit(store: Store): void {
  TODO();
}
/** Fit a world rect with padding (used by export auto-crop). */
export function zoomToRect(store: Store, rect: Rect, paddingPx: number): void {
  TODO();
}
/** World point at the centre of the viewport. */
export function viewportCenter(store: Store): Point {
  return TODO();
}
