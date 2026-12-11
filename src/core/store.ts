/**
 * The single app state container. Owner: store agent.
 *
 * - All state is read through readonly properties and changed ONLY through
 *   the methods below; each method notifies subscribers synchronously with the
 *   set of ChangeKinds it touched (no notification when nothing changed).
 * - Element edits are TRANSIENT until `commit()` is called. A gesture (drag,
 *   resize, typing) mutates freely, then calls commit() once => one undo step.
 *   `rollback()` discards uncommitted edits (Escape during a drag).
 * - History stores snapshots of the (immutable) elements array + selection.
 *   Keep at most 200 undo steps.
 */
import { AssetStore } from './assets';
import type {
  Camera,
  ChangeKind,
  DocumentData,
  Overlay,
  Rect,
  Style,
  ThemeName,
  ToolId,
  Viewport,
  WBElement,
} from './types';

const TODO = (): never => {
  throw new Error('not implemented');
};

export type StoreListener = (changed: ReadonlySet<ChangeKind>) => void;
export type AppMode = 'board' | 'export';

export class Store {
  readonly assets = new AssetStore();

  constructor() {
    // Initial state: no elements, camera {x:0,y:0,z:1}, viewport {w:0,h:0},
    // tool 'select', prefs = defaultPrefs(), theme 'light', mode 'board'.
    // Subscribes to assets.onChange and re-emits it as an 'assets' change.
  }

  // ------------------------------------------------------------ reading
  /** Z-ordered: later elements are drawn on top. */
  get elements(): readonly WBElement[] {
    return TODO();
  }
  get selection(): ReadonlySet<string> {
    return TODO();
  }
  get camera(): Camera {
    return TODO();
  }
  get viewport(): Viewport {
    return TODO();
  }
  get tool(): ToolId {
    return TODO();
  }
  /** When true, creation tools stay active after creating an element. */
  get toolLocked(): boolean {
    return TODO();
  }
  /** Defaults for new elements. strokeWidth / fontSize are SCREEN px. */
  get prefs(): Style {
    return TODO();
  }
  get theme(): ThemeName {
    return TODO();
  }
  /** Id of the element whose text is being edited in the text editor overlay, or null. */
  get editingId(): string | null {
    return TODO();
  }
  get overlay(): Overlay {
    return TODO();
  }
  /** 'export' while the user is choosing a crop for export; tools are disabled then. */
  get mode(): AppMode {
    return TODO();
  }
  /** Export crop rectangle in world units (only meaningful in 'export' mode). */
  get crop(): Rect | null {
    return TODO();
  }
  get canUndo(): boolean {
    return TODO();
  }
  get canRedo(): boolean {
    return TODO();
  }
  /** True when there are element edits not yet commit()ed. */
  get hasUncommitted(): boolean {
    return TODO();
  }

  getElement(id: string): WBElement | undefined {
    return TODO();
  }
  /** Selected elements in z-order. */
  selectedElements(): WBElement[] {
    return TODO();
  }

  /** Returns an unsubscribe function. */
  subscribe(listener: StoreListener): () => void {
    return TODO();
  }

  // ----------------------------------------------------- element edits
  /** Replace the whole element list (transient). Drops selected / editing ids that no longer exist. */
  setElements(next: readonly WBElement[]): void {
    TODO();
  }
  /** Append on top (transient). With select: true the selection becomes exactly these elements. */
  addElements(els: readonly WBElement[], opts?: { select?: boolean }): void {
    TODO();
  }
  /** Replace existing elements, matched by id (transient). Unknown ids are ignored. */
  updateElements(updated: readonly WBElement[]): void {
    TODO();
  }
  /** Remove by id (transient). Also removes them from the selection. */
  removeElements(ids: Iterable<string>): void {
    TODO();
  }

  // ----------------------------------------------------------- history
  /** Record the current elements as one undo step (no-op if nothing changed since the last commit). Clears redo. */
  commit(): void {
    TODO();
  }
  /** Discard uncommitted element edits. */
  rollback(): void {
    TODO();
  }
  /** Commits pending edits first, then steps back. Restores the selection of that step (existing ids only). Clears editingId. */
  undo(): void {
    TODO();
  }
  redo(): void {
    TODO();
  }

  // ---------------------------------------------------------- UI state
  setSelection(ids: Iterable<string>): void {
    TODO();
  }
  /** Zoom is clamped with clampZoom; non-finite x/y are rejected (camera unchanged). */
  setCamera(camera: Camera): void {
    TODO();
  }
  setViewport(viewport: Viewport): void {
    TODO();
  }
  /** Switching tools away from 'select' clears the selection; always clears editingId... see setEditing. */
  setTool(tool: ToolId): void {
    TODO();
  }
  setToolLocked(locked: boolean): void {
    TODO();
  }
  setPrefs(patch: Partial<Style>): void {
    TODO();
  }
  setTheme(theme: ThemeName): void {
    TODO();
  }
  /** Start (id) or stop (null) text editing. Starting selects only that element. */
  setEditing(id: string | null): void {
    TODO();
  }
  /** Shallow-merge into the overlay. */
  setOverlay(patch: Partial<Overlay>): void {
    TODO();
  }
  /** Entering 'export' clears editingId and the overlay; leaving it clears crop. */
  setMode(mode: AppMode): void {
    TODO();
  }
  setCrop(crop: Rect | null): void {
    TODO();
  }

  // ---------------------------------------------------------- document
  /** Replace the board. Resets history, selection, editing; applies doc.camera if present. */
  loadDocument(doc: DocumentData): void {
    TODO();
  }
  toDocument(): DocumentData {
    return TODO();
  }
}

/** A fresh, empty Overlay value. */
export function emptyOverlay(): Overlay {
  return TODO();
}
