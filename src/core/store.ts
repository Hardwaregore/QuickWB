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
 * - Selection invariant: the selection is empty unless the tool is 'select',
 *   except for the element being text-edited (editingId), which stays
 *   selected while the editor is open. Every method below enforces it
 *   (setSelection, addElements({select}), undo/redo, setEditing(null), setTool),
 *   so creation tools never act on (style, delete) a hidden selection.
 */
import { AssetStore } from './assets';
import { clampZoom } from './camera';
import { defaultPrefs } from './elements';
import type {
  Camera,
  ChangeKind,
  DocumentData,
  Overlay,
  Rect,
  SolveState,
  Style,
  ThemeName,
  ToolId,
  Viewport,
  WBElement,
} from './types';

export type StoreListener = (changed: ReadonlySet<ChangeKind>) => void;
export type AppMode = 'board' | 'export';

const MAX_UNDO_STEPS = 200;

interface Snapshot {
  readonly elements: readonly WBElement[];
  readonly selection: ReadonlySet<string>;
}

/** A fresh, empty Overlay value. */
export function emptyOverlay(): Overlay {
  return { marquee: null, draft: null, eraserTrail: null, erasing: new Set(), hoverId: null };
}

function isOverlayEmpty(o: Overlay): boolean {
  return !o.marquee && !o.draft && !o.eraserTrail && o.erasing.size === 0 && o.hoverId === null;
}

function sameSet(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  if (a.size !== b.size) return false;
  for (const v of a) if (!b.has(v)) return false;
  return true;
}

function sameRect(a: Rect | null, b: Rect | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.x === b.x && a.y === b.y && a.w === b.w && a.h === b.h;
}

export class Store {
  readonly assets = new AssetStore();

  private _elements: readonly WBElement[] = [];
  private _selection: ReadonlySet<string> = new Set();
  private _camera: Camera = { x: 0, y: 0, z: 1 };
  private _viewport: Viewport = { w: 0, h: 0 };
  private _tool: ToolId = 'select';
  private _toolLocked = false;
  private _prefs: Style = defaultPrefs();
  private _theme: ThemeName = 'light';
  private _editingId: string | null = null;
  private _overlay: Overlay = emptyOverlay();
  private _mode: AppMode = 'board';
  private _crop: Rect | null = null;
  private _solve: SolveState | null = null;
  private _documentEpoch = 0;

  /** states[index] is the last committed state; undo steps back, redo forward. */
  private states: Snapshot[] = [{ elements: this._elements, selection: this._selection }];
  private index = 0;

  private listeners = new Set<StoreListener>();

  constructor() {
    this.assets.onChange = () => this.emit(['assets']);
  }

  // ------------------------------------------------------------ reading
  /** Z-ordered: later elements are drawn on top. */
  get elements(): readonly WBElement[] {
    return this._elements;
  }
  get selection(): ReadonlySet<string> {
    return this._selection;
  }
  get camera(): Camera {
    return this._camera;
  }
  get viewport(): Viewport {
    return this._viewport;
  }
  get tool(): ToolId {
    return this._tool;
  }
  /** When true, creation tools stay active after creating an element. */
  get toolLocked(): boolean {
    return this._toolLocked;
  }
  /** Defaults for new elements. strokeWidth / fontSize are SCREEN px. */
  get prefs(): Style {
    return this._prefs;
  }
  get theme(): ThemeName {
    return this._theme;
  }
  /** Id of the element whose text is being edited in the text editor overlay, or null. */
  get editingId(): string | null {
    return this._editingId;
  }
  get overlay(): Overlay {
    return this._overlay;
  }
  /** 'export' while the user is choosing a crop for export; tools are disabled then. */
  get mode(): AppMode {
    return this._mode;
  }
  /** Export crop rectangle in world units (only meaningful in 'export' mode). */
  get crop(): Rect | null {
    return this._crop;
  }
  /** The solve tool's highlighted region while it is being dragged or solved, else null. */
  get solve(): SolveState | null {
    return this._solve;
  }
  /** Counts loadDocument() calls: lets async work notice that the board was replaced meanwhile. */
  get documentEpoch(): number {
    return this._documentEpoch;
  }
  get canUndo(): boolean {
    return this.index > 0 || this.hasUncommitted;
  }
  get canRedo(): boolean {
    return this.index < this.states.length - 1;
  }
  /** True when there are element edits not yet commit()ed. */
  get hasUncommitted(): boolean {
    return this._elements !== this.states[this.index].elements;
  }

  getElement(id: string): WBElement | undefined {
    return this._elements.find((e) => e.id === id);
  }
  /** Selected elements in z-order. */
  selectedElements(): WBElement[] {
    if (this._selection.size === 0) return [];
    return this._elements.filter((e) => this._selection.has(e.id));
  }

  /** Returns an unsubscribe function. */
  subscribe(listener: StoreListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  // ----------------------------------------------------- element edits
  /** Replace the whole element list (transient). Drops selected / editing ids that no longer exist. */
  setElements(next: readonly WBElement[]): void {
    if (next === this._elements) return;
    this.mutateElements(() => {
      this._elements = next;
    });
  }
  /** Append on top (transient). With select: true the selection becomes exactly these elements. */
  addElements(els: readonly WBElement[], opts?: { select?: boolean }): void {
    const seen = new Set(this._elements.map((e) => e.id));
    const fresh: WBElement[] = [];
    for (const el of els) {
      if (seen.has(el.id)) continue;
      seen.add(el.id);
      fresh.push(el);
    }
    this.mutateElements(
      () => {
        if (fresh.length > 0) this._elements = [...this._elements, ...fresh];
      },
      opts?.select ? new Set(fresh.map((e) => e.id)) : undefined,
    );
  }
  /** Replace existing elements, matched by id (transient). Unknown ids are ignored. */
  updateElements(updated: readonly WBElement[]): void {
    if (updated.length === 0) return;
    const byId = new Map(updated.map((e) => [e.id, e] as const));
    let changed = false;
    const next = this._elements.map((e) => {
      const u = byId.get(e.id);
      if (u && u !== e) {
        changed = true;
        return u;
      }
      return e;
    });
    if (!changed) return;
    this.mutateElements(() => {
      this._elements = next;
    });
  }
  /** Remove by id (transient). Also removes them from the selection. */
  removeElements(ids: Iterable<string>): void {
    const drop = new Set(ids);
    if (drop.size === 0) return;
    const next = this._elements.filter((e) => !drop.has(e.id));
    if (next.length === this._elements.length) return;
    this.mutateElements(() => {
      this._elements = next;
    });
  }

  /**
   * Replace derived geometry (text sizes, once the math engine can typeset)
   * with `fn`'s result everywhere, history included: not an edit and not an
   * undo step. Notifies 'measure' only, so nothing is saved because of it.
   */
  refit(fn: (el: WBElement) => WBElement): void {
    const done = new Map<WBElement, WBElement>();
    const lists = new Map<readonly WBElement[], readonly WBElement[]>();
    const one = (el: WBElement): WBElement => {
      let next = done.get(el);
      if (!next) done.set(el, (next = fn(el)));
      return next;
    };
    const all = (els: readonly WBElement[]): readonly WBElement[] => {
      let next = lists.get(els);
      if (!next) {
        const mapped = els.map(one);
        next = mapped.every((el, i) => el === els[i]) ? els : mapped;
        lists.set(els, next);
      }
      return next;
    };
    const elements = all(this._elements);
    this.states = this.states.map((s) => {
      const next = all(s.elements);
      return next === s.elements ? s : { ...s, elements: next };
    });
    if (elements === this._elements) return;
    this._elements = elements;
    this.emit(['measure']);
  }

  // ----------------------------------------------------------- history
  /** Record the current elements as one undo step (no-op if nothing changed since the last commit). Clears redo. */
  commit(): void {
    const before = this.historyKey();
    if (this.pushState()) this.emitIf(before);
  }
  private pushState(): boolean {
    if (!this.hasUncommitted) return false;
    this.states = this.states.slice(0, this.index + 1);
    this.states.push({ elements: this._elements, selection: this._selection });
    if (this.states.length > MAX_UNDO_STEPS + 1) this.states.shift();
    this.index = this.states.length - 1;
    return true;
  }
  /** Discard uncommitted element edits. */
  rollback(): void {
    if (!this.hasUncommitted) return;
    this.mutateElements(() => {
      this._elements = this.states[this.index].elements;
    });
  }
  /**
   * Commits pending edits first, then steps back. Restores the selection of
   * that step (existing ids only; nothing outside the select tool). Clears editingId.
   */
  undo(): void {
    this.pushState();
    if (this.index === 0) return;
    this.restore(this.index - 1);
  }
  redo(): void {
    if (this.index >= this.states.length - 1) return;
    this.restore(this.index + 1);
  }

  // ---------------------------------------------------------- UI state
  /** Outside the select tool only the element being edited can be selected (see the selection invariant). */
  setSelection(ids: Iterable<string>): void {
    const next = this.allowedSelection(this.withGroups(new Set(ids)));
    if (sameSet(next, this._selection)) return;
    this._selection = next;
    this.emit(['selection']);
  }
  /** `ids` plus every element that is grouped with one of them (a group is selected as a whole). */
  private withGroups(ids: Set<string>): Set<string> {
    const groups = new Set<string>();
    for (const el of this._elements) if (el.group !== undefined && ids.has(el.id)) groups.add(el.group);
    if (groups.size === 0) return ids;
    for (const el of this._elements) if (el.group !== undefined && groups.has(el.group) && !el.locked) ids.add(el.id);
    return ids;
  }
  /** Zoom is clamped with clampZoom; non-finite x/y are rejected (camera unchanged). */
  setCamera(camera: Camera): void {
    if (!Number.isFinite(camera.x) || !Number.isFinite(camera.y)) return;
    if (!Number.isFinite(camera.z) || camera.z <= 0) return;
    const next = { x: camera.x, y: camera.y, z: clampZoom(camera.z) };
    const c = this._camera;
    if (c.x === next.x && c.y === next.y && c.z === next.z) return;
    this._camera = next;
    this.emit(['camera']);
  }
  setViewport(viewport: Viewport): void {
    const { w, h } = viewport;
    if (!Number.isFinite(w) || !Number.isFinite(h) || w < 0 || h < 0) return;
    if (w === this._viewport.w && h === this._viewport.h) return;
    this._viewport = { w, h };
    this.emit(['viewport']);
  }
  /** Always clears editingId; switching away from 'select' also clears the selection. */
  setTool(tool: ToolId): void {
    const kinds: ChangeKind[] = [];
    if (tool !== this._tool) {
      this._tool = tool;
      kinds.push('tool');
    }
    if (this._editingId !== null) {
      this._editingId = null;
      kinds.push('editing');
    }
    if (tool !== 'select' && this._selection.size > 0) {
      this._selection = new Set();
      kinds.push('selection');
    }
    this.emit(kinds);
  }
  setToolLocked(locked: boolean): void {
    if (locked === this._toolLocked) return;
    this._toolLocked = locked;
    this.emit(['tool']);
  }
  setPrefs(patch: Partial<Style>): void {
    const next: Record<string, unknown> = { ...this._prefs };
    let changed = false;
    for (const [k, v] of Object.entries(patch)) {
      if (v === undefined || !(k in next) || next[k] === v) continue;
      next[k] = v;
      changed = true;
    }
    if (!changed) return;
    this._prefs = next as unknown as Style;
    this.emit(['prefs']);
  }
  setTheme(theme: ThemeName): void {
    if (theme === this._theme) return;
    this._theme = theme;
    this.emit(['theme']);
  }
  /**
   * Start (id) or stop (null) text editing. Starting selects only that
   * element; stopping outside the select tool clears the selection.
   */
  setEditing(id: string | null): void {
    const kinds: ChangeKind[] = [];
    if (id !== null) {
      if (!this.getElement(id)) return;
      const sel = new Set([id]);
      if (!sameSet(sel, this._selection)) {
        this._selection = sel;
        kinds.push('selection');
      }
    }
    if (id !== this._editingId) {
      this._editingId = id;
      kinds.push('editing');
    }
    const allowed = this.allowedSelection(this._selection);
    if (allowed !== this._selection) {
      this._selection = allowed;
      kinds.push('selection');
    }
    this.emit(kinds);
  }
  /** Shallow-merge into the overlay. */
  setOverlay(patch: Partial<Overlay>): void {
    const cur = this._overlay;
    let changed = false;
    for (const k of Object.keys(patch) as (keyof Overlay)[]) {
      if (patch[k] !== undefined && patch[k] !== cur[k]) changed = true;
    }
    if (!changed) return;
    const next: Overlay = { ...cur };
    for (const k of Object.keys(patch) as (keyof Overlay)[]) {
      const v = patch[k];
      if (v !== undefined) (next as unknown as Record<string, unknown>)[k] = v;
    }
    this._overlay = next;
    this.emit(['overlay']);
  }
  /** Entering 'export' clears editingId and the overlay; leaving it clears crop. */
  setMode(mode: AppMode): void {
    if (mode === this._mode) return;
    this._mode = mode;
    const kinds: ChangeKind[] = ['mode'];
    if (mode === 'export') {
      if (this._editingId !== null) {
        this._editingId = null;
        kinds.push('editing');
      }
      if (!isOverlayEmpty(this._overlay)) {
        this._overlay = emptyOverlay();
        kinds.push('overlay');
      }
    } else if (this._crop !== null) {
      this._crop = null;
      kinds.push('crop');
    }
    this.emit(kinds);
  }
  setCrop(crop: Rect | null): void {
    if (sameRect(crop, this._crop)) return;
    this._crop = crop ? { x: crop.x, y: crop.y, w: crop.w, h: crop.h } : null;
    this.emit(['crop']);
  }

  /** Set / clear the solve highlight (see SolveState). Not affected by tool or mode changes. */
  setSolve(solve: SolveState | null): void {
    const cur = this._solve;
    if (solve === cur) return;
    if (solve && cur && sameRect(solve.rect, cur.rect) && solve.phase === cur.phase && solve.message === cur.message) return;
    this._solve = solve
      ? { rect: { x: solve.rect.x, y: solve.rect.y, w: solve.rect.w, h: solve.rect.h }, phase: solve.phase, message: solve.message }
      : null;
    this.emit(['solve']);
  }

  // ---------------------------------------------------------- document
  /** Replace the board. Resets history, selection, editing; applies doc.camera if present. */
  loadDocument(doc: DocumentData): void {
    const kinds: ChangeKind[] = ['elements', 'history'];
    this._documentEpoch++;
    this._elements = [...doc.elements];
    this.states = [{ elements: this._elements, selection: new Set() }];
    this.index = 0;
    if (this._selection.size > 0) {
      this._selection = new Set();
      kinds.push('selection');
    }
    if (this._editingId !== null) {
      this._editingId = null;
      kinds.push('editing');
    }
    const c = doc.camera;
    if (c && Number.isFinite(c.x) && Number.isFinite(c.y) && Number.isFinite(c.z) && c.z > 0) {
      const next = { x: c.x, y: c.y, z: clampZoom(c.z) };
      if (next.x !== this._camera.x || next.y !== this._camera.y || next.z !== this._camera.z) {
        this._camera = next;
        kinds.push('camera');
      }
    }
    this.emit(kinds);
  }
  toDocument(): DocumentData {
    return { elements: this._elements, camera: this._camera };
  }

  // ---------------------------------------------------------- internals
  private historyKey(): string {
    return `${this.canUndo}|${this.canRedo}|${this.hasUncommitted}`;
  }

  private emitIf(historyBefore: string): void {
    if (this.historyKey() !== historyBefore) this.emit(['history']);
  }

  /**
   * Runs an element mutation, then prunes selection / editing ids that
   * vanished and emits one notification covering everything that changed.
   */
  private mutateElements(fn: () => void, selectOverride?: ReadonlySet<string>): void {
    const before = this._elements;
    const historyBefore = this.historyKey();
    fn();
    const kinds: ChangeKind[] = [];
    if (this._elements !== before) kinds.push('elements');
    this.reconcile(kinds, selectOverride);
    if (this.historyKey() !== historyBefore) kinds.push('history');
    this.emit(kinds);
  }

  private reconcile(kinds: ChangeKind[], selectOverride?: ReadonlySet<string>): void {
    const ids = new Set(this._elements.map((e) => e.id));
    if (this._editingId !== null && !ids.has(this._editingId)) {
      this._editingId = null;
      kinds.push('editing');
    }
    const wanted = selectOverride ?? this._selection;
    const pruned = this.allowedSelection(new Set([...wanted].filter((id) => ids.has(id))));
    if (!sameSet(pruned, this._selection)) {
      this._selection = pruned;
      kinds.push('selection');
    }
  }

  /**
   * `sel` restricted by the selection invariant: unchanged in the select
   * tool; otherwise at most the element being edited. Returns `sel` itself
   * when nothing has to be dropped.
   */
  private allowedSelection(sel: ReadonlySet<string>): ReadonlySet<string> {
    if (this._tool === 'select' || sel.size === 0) return sel;
    const id = this._editingId;
    if (id !== null && sel.has(id)) return sel.size === 1 ? sel : new Set([id]);
    return new Set();
  }

  private restore(target: number): void {
    const before = this._elements;
    const kinds: ChangeKind[] = [];
    this.index = target;
    const snap = this.states[target];
    this._elements = snap.elements;
    if (this._elements !== before) kinds.push('elements');
    if (this._editingId !== null) {
      this._editingId = null;
      kinds.push('editing');
    }
    const ids = new Set(this._elements.map((e) => e.id));
    const sel = this.allowedSelection(new Set([...snap.selection].filter((id) => ids.has(id))));
    if (!sameSet(sel, this._selection)) {
      this._selection = sel;
      kinds.push('selection');
    }
    kinds.push('history');
    this.emit(kinds);
  }

  private emit(kinds: readonly ChangeKind[]): void {
    if (kinds.length === 0) return;
    const set: ReadonlySet<ChangeKind> = new Set(kinds);
    for (const l of [...this.listeners]) {
      try {
        l(set);
      } catch (err) {
        console.error('store listener failed', err);
      }
    }
  }
}
