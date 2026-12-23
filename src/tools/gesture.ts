/** Shared types for the tool gestures. */
import type { App } from '../app';
import type { Store } from '../core/store';
import type { Point, WBElement } from '../core/types';
import type { PenReading } from './penstroke';

/** One reported position of the pointer. */
export interface PointerPoint extends Point {
  /** Seconds. */
  readonly time?: number;
  /** Set for a stylus. */
  readonly pen?: PenReading;
}

/** One pointer sample, already converted to canvas screen px and world units. */
export interface PointerSample {
  readonly screen: Point;
  readonly world: Point;
  readonly shift: boolean;
  readonly alt: boolean;
  /** Intermediate screen positions since the last event (getCoalescedEvents), oldest first, ending at `screen`. */
  readonly coalesced: readonly PointerPoint[];
}

/** One interaction from pointerdown to pointerup. */
export interface Gesture {
  move(p: PointerSample): void;
  up(p: PointerSample): void;
  /** Undo every transient change of this gesture. */
  cancel(): void;
  /** Cursor while this gesture runs (null = keep the hover cursor). */
  cursor?(): string | null;
}

export interface ToolContext {
  readonly app: App;
  readonly store: Store;
}

export const CLICK_PX = 3;
export const CREATE_MIN_PX = 4;
export const HIT_PX = 6;

export function screenDist(a: Point, b: Point): number {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

/** A gesture that ignores movement and runs `onUp` on release (taps, double-clicks). */
export function tapGesture(onUp: (p: PointerSample) => void): Gesture {
  return { move() {}, up: onUp, cancel() {} };
}

/**
 * Add a freshly created element as one undo step; unless the tool is locked,
 * return to the select tool and select it. The tool and selection are set
 * BEFORE commit() so the history step records the new element as selected
 * (undoing a later edit / redoing the creation selects it again). setTool
 * first: switching to a non-select tool clears the selection. With a locked
 * tool nothing gets selected (the store keeps the selection empty outside the
 * select tool), except while `edit` puts the element into text editing.
 */
export function finishCreation(store: Store, el: WBElement, edit = false): void {
  const select = !store.toolLocked;
  if (select) store.setTool('select');
  store.addElements([el], { select });
  store.commit();
  if (edit) store.setEditing(el.id);
}
