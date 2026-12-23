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
 *  - A tap that leaves an editor open (a new note, a double tap) cancels its
 *    touchend, so that no compatibility mousedown takes the focus from it.
 *  - If store.editingId is set when a pointer goes down on the canvas: call
 *    store.setEditing(null) (the text editor commits itself) and swallow that
 *    press (no new gesture) -- except with the text tool... also swallow.
 *
 * NAVIGATION (works in every tool and in export mode)
 *  - wheel: a mouse wheel zooms around the pointer, a two-finger trackpad
 *    scroll pans (tools/math.ts WheelRouter tells them apart per scroll; the
 *    "Scroll wheel" setting can force either). With ctrlKey/metaKey (also
 *    trackpad pinch) always zoom: z *= exp(-deltaY * k) with k chosen so a
 *    mouse wheel notch is ~15-20%. Shift pans sideways. A scroll that starts
 *    over a PDF page (also a locked or annotated one) scrolls the document,
 *    and with a mouse wheel stops at its ends.
 *    Always preventDefault (listener must be non-passive).
 *  - Middle-button drag, Space + drag, or the hand tool: pan. Space keeps its
 *    native meaning (press the button, open the colour picker, type) on text
 *    fields, open menus / dialogs, and controls focused with the keyboard; a
 *    button that got focus from a click or tap does not keep it.
 *  - Two touch pointers: pinch-zoom + pan around the midpoint; starting a
 *    pinch cancels a one-finger gesture in progress.
 *  - Safari `gesturestart/gesturechange` pinch: supported when cheap to do.
 *
 * SELECT TOOL
 *  - Press on a handle of the selection (frameHandles / lineHandles,
 *    hitHandle): resize (Shift = keep aspect, Alt = from centre; text and
 *    images keep aspect by default and Shift frees images), rotate (Shift
 *    snaps to 15 deg), or move a line end / bend point (Shift snaps the end
 *    to 15 deg steps relative to the other end). Exception: when the
 *    selection frame is small on screen (isSmallFrame) a press inside the
 *    frame -- or, small both ways, on a selected element -- moves the
 *    selection instead of grabbing a resize handle that covers it.
 *  - LOCKED elements (BaseElement.locked) are invisible to the pointer:
 *    never hit, hovered, marquee-selected or text-edited by any tool, and
 *    never erased. Tools never select them.
 *  - Press on an element (hitTestAll, tolerance 6 px): select it (Shift
 *    toggles membership). Dragging past 3 px moves the whole selection
 *    (Shift constrains to one axis, Alt drags a duplicate instead).
 *    Pressing inside the selection frame drags it too (any selection except
 *    a single line, whose box is mostly empty space).
 *  - Press on empty board: clear selection (unless Shift) and drag a marquee
 *    (overlay.marquee); elements intersecting it get selected live.
 *  - Double-click / double-tap (detect manually: two presses < 350 ms and
 *    < 6 px apart): on text / rect / ellipse / diamond / note (also inside
 *    an unfilled shape) -> store.setEditing(id); on a file element -> app.actions.downloadFile(id);
 *    on empty board -> create an empty text element there (text tool style)
 *    and edit it.
 *  - Hover: set overlay.hoverId and an appropriate cursor (move over
 *    elements, the handle's cursor over handles, default otherwise).
 *
 * PEN / PENCIL / HIGHLIGHTER
 *  - Collect points from getCoalescedEvents() when available; skip points
 *    closer than ~0.75 px to the previous one. Live preview through
 *    overlay.draft. On release simplify (simplifyPoints, 0.4 px / z),
 *    createPath, add, commit. A tap leaves a dot. The tool stays active and
 *    nothing gets selected.
 *  - The pencil's line follows the pressure and tilt of a stylus
 *    (tools/penstroke.ts); with a mouse or a finger it is even, as the pen's
 *    always is.
 *
 * ERASER
 *  - Removes DRAWN content only: every erasable element (isErasable: not an
 *    'image' / 'file' -- uploaded content is deleted with Select + Delete, so
 *    annotations on a photo or PDF page can be erased on their own -- and not
 *    locked) touched by the swept segment (segmentHitsElement, tolerance
 *    8 px) joins overlay.erasing; show a short fading trail in
 *    overlay.eraserTrail. On release remove them and commit.
 *
 *  - The eraser end of a stylus erases with every tool. Pens without one can
 *    look like it: a Wacom One whose side button is already held as it comes
 *    near. Then it does what that button does (penButtonPans).
 *
 * RECT / ELLIPSE / DIAMOND / NOTE
 *  - Drag to size (Shift = square, Alt = from centre). A drag shorter than 4
 *    px creates nothing -- except the note tool, which then creates a
 *    200 x 200 px note centred on the click.
 *  - After creating: unless store.toolLocked switch to the select tool and
 *    select it; add + commit (finishCreation). With a locked tool nothing is
 *    selected (selection is empty outside the select tool, see store.ts).
 *    Notes immediately enter text editing.
 *
 * LINE / ARROW
 *  - Drag from start to end (Shift snaps the angle to 15 deg steps). Shorter
 *    than 4 px creates nothing. Then same as shapes.
 *
 * TEXT
 *  - Click on an existing text / note / shape (also inside an unfilled
 *    shape, which then gets a label): edit it. Otherwise create an
 *    empty text element at the click (createText + styleForTool), add it
 *    WITHOUT committing, and store.setEditing(id). The text editor commits or
 *    rolls back. Unless toolLocked, switch to the select tool.
 *
 * SOLVE (tools/solve.ts)
 *  - Drag a highlight rectangle (store.solve, phase 'selecting') over a
 *    question; on release app.actions.solveRegion(rect) sends it off and the
 *    answer is drawn next to it (solve/session.ts). Unless toolLocked the
 *    select tool becomes active on release.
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
import { notePenButtonPans, penButtonPans, wheelMode } from '../core/appprefs';
import { clampZoom, panBy, screenToWorld, zoomAt } from '../core/camera';
import { elementAABB, hitTest } from '../core/elements';
import type { Point, ToolId } from '../core/types';
import { isEditableTarget } from '../ui/dom';
import { focusedByPointer, trackFocusOrigin } from '../ui/focusorigin';
import { cropCursor, cropGesture, panGesture } from './crop';
import { creationGesture, eraserGesture } from './draw';
import type { Gesture, PointerPoint, PointerSample, ToolContext } from './gesture';
import { screenDist } from './gesture';
import { WheelRouter, clampDocumentScroll, wheelZoomFactor } from './math';
import { penReading } from './penstroke';
import { selectCursor, selectGesture } from './select';
import { solveGesture } from './solve';

const DOUBLE_MS = 350;
const DOUBLE_PX = 6;
/** PointerEvent.button of a stylus' eraser end. */
const ERASER_BUTTON = 5;

const ERASER_CURSOR =
  `url("data:image/svg+xml,${encodeURIComponent(
    "<svg xmlns='http://www.w3.org/2000/svg' width='18' height='18'><circle cx='9' cy='9' r='7' fill='rgba(255,255,255,0.6)' stroke='#1b1b1f' stroke-width='1.5'/></svg>",
  )}") 9 9, crosshair`;

function toolCursor(tool: ToolId): string {
  switch (tool) {
    case 'select':
      return 'default';
    case 'hand':
      return 'grab';
    case 'text':
      return 'text';
    case 'eraser':
      return ERASER_CURSOR;
    default:
      return 'crosshair';
  }
}

/** Focused UI controls where Space has its own (native) meaning when reached with the keyboard. */
const SPACE_NATIVE_SELECTOR = [
  'button',
  'a[href]',
  'select',
  'summary',
  'input',
  '[role="button"]',
  '[role="menuitem"]',
  '[role="menuitemradio"]',
  '[role="menuitemcheckbox"]',
  '[role="option"]',
  '[role="tab"]',
  '[role="checkbox"]',
  '[role="radio"]',
  '[role="switch"]',
  '[role="slider"]',
].join(',');

/** Open menus and dialogs: Space always stays with them. */
const SPACE_MODAL_SELECTOR = ['dialog', '[role="menu"]', '[role="dialog"]', '[aria-modal="true"]'].join(',');

/**
 * True when Space on this target belongs to the target (typing, pressing a
 * button, opening the colour picker), not to panning: editable fields, open
 * menus / dialogs, and controls that got focus from the keyboard. A chrome
 * button that only holds focus because it was clicked (focusedByPointer, which
 * also covers the style panel's refocus after a rebuild and a menu returning
 * focus to its opener) does not keep Space, so Space+drag still pans after
 * clicking a tool, a swatch or a menu item. (:focus-visible
 * cannot tell: pressing Space itself makes the focus "visible".)
 */
function spaceIsNative(target: EventTarget | null): boolean {
  if (isEditable(target)) return true;
  if (!(target instanceof Element)) return false;
  if (target.closest(SPACE_MODAL_SELECTOR) !== null) return true;
  return target.closest(SPACE_NATIVE_SELECTOR) !== null && !focusedByPointer(target);
}

function isEditable(target: EventTarget | null): boolean {
  try {
    return isEditableTarget(target);
  } catch {
    if (!(target instanceof HTMLElement)) return false;
    return target.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName);
  }
}

interface Pinch {
  readonly ids: readonly [number, number];
  readonly d0: number;
  readonly world0: Point;
  readonly z0: number;
}

export class ToolController implements ToolsApi {
  private readonly ctx: ToolContext;
  private readonly disposers: (() => void)[] = [];
  private gesture: Gesture | null = null;
  private gesturePointer: number | null = null;
  private lastSample: PointerSample | null = null;
  /** Last pointer position over the canvas (screen px), for pointerWorld() and hover refreshes. */
  private lastScreen: Point | null = null;
  private readonly touches = new Map<number, Point>();
  private pinch: Pinch | null = null;
  private safariZoom: number | null = null;
  private readonly wheel = new WheelRouter();
  /** Asset of the PDF page the current wheel scroll started on. */
  private scrolledAsset: string | null = null;
  private spaceDown = false;
  /** A stylus hovers over the board. */
  private penNear = false;
  /** The running gesture erases, whatever the tool. */
  private erasing = false;
  private lastPress: { t: number; screen: Point } | null = null;
  private cursor = '';
  private lastTool: ToolId;
  private lastMode: string;

  /** `app.tools` is not available yet while constructing. Attaches all listeners. */
  constructor(
    private readonly canvas: HTMLCanvasElement,
    app: App,
  ) {
    const store = app.store;
    this.ctx = { app, store };
    this.lastTool = store.tool;
    this.lastMode = store.mode;

    this.listen(canvas, 'pointerdown', (e) => this.onDown(e as PointerEvent));
    this.listen(canvas, 'pointermove', (e) => this.onMove(e as PointerEvent));
    this.listen(canvas, 'pointerup', (e) => this.onUp(e as PointerEvent));
    this.listen(canvas, 'pointercancel', (e) => this.onCancel(e as PointerEvent));
    // A tap that opened the text editor: the mouse events the browser makes up
    // after it would move the focus back to the canvas and end the edit.
    this.listen(
      canvas,
      'touchend',
      (e) => {
        if (store.editingId !== null && e.cancelable) e.preventDefault();
      },
      { passive: false },
    );
    this.listen(canvas, 'lostpointercapture', (e) => this.onLostCapture(e as PointerEvent));
    this.listen(canvas, 'pointerleave', (e) => this.onLeave(e as PointerEvent));
    this.listen(canvas, 'wheel', (e) => this.onWheel(e as WheelEvent), { passive: false });
    this.listen(canvas, 'gesturestart', (e) => this.onSafariGesture(e, 'start'));
    this.listen(canvas, 'gesturechange', (e) => this.onSafariGesture(e, 'change'));
    this.listen(canvas, 'gestureend', (e) => this.onSafariGesture(e, 'end'));
    this.listen(window, 'keydown', (e) => this.onKey(e as KeyboardEvent, true));
    this.listen(window, 'keyup', (e) => this.onKey(e as KeyboardEvent, false));
    // Remember whether focus came from a click / tap, for Space (see spaceIsNative).
    trackFocusOrigin();
    this.listen(window, 'blur', () => {
      this.spaceDown = false;
      this.refreshCursor();
    });

    this.disposers.push(
      store.subscribe((changed) => {
        if (!changed.has('tool') && !changed.has('mode')) return;
        if (store.tool === this.lastTool && store.mode === this.lastMode) return;
        this.lastTool = store.tool;
        this.lastMode = store.mode;
        this.cancelGesture();
        if (store.overlay.hoverId !== null) store.setOverlay({ hoverId: null });
        this.refreshCursor();
      }),
    );
    this.refreshCursor();
  }

  isBusy(): boolean {
    return this.gesture !== null || this.pinch !== null;
  }

  cancelGesture(): boolean {
    if (this.pinch) {
      this.pinch = null;
      return true;
    }
    const g = this.gesture;
    if (!g) return false;
    this.endGesture();
    g.cancel();
    this.refreshCursor();
    return true;
  }

  pointerWorld(): Point | null {
    return this.lastScreen ? screenToWorld(this.ctx.store.camera, this.lastScreen) : null;
  }

  destroy(): void {
    this.cancelGesture();
    for (const d of this.disposers.splice(0)) d();
  }

  // ------------------------------------------------------------ plumbing
  private listen(target: EventTarget, type: string, fn: (e: Event) => void, opts?: AddEventListenerOptions): void {
    target.addEventListener(type, fn, opts);
    this.disposers.push(() => target.removeEventListener(type, fn, opts));
  }

  private sample(e: PointerEvent, withCoalesced = false): PointerSample | null {
    const r = this.canvas.getBoundingClientRect();
    const toScreen = (ev: { clientX: number; clientY: number }): Point => ({ x: ev.clientX - r.left, y: ev.clientY - r.top });
    const screen = toScreen(e);
    if (!Number.isFinite(screen.x) || !Number.isFinite(screen.y)) return null;
    const toPoint = (ev: PointerEvent): PointerPoint => {
      const at = toScreen(ev);
      return ev.pointerType === 'pen' ? { ...at, time: ev.timeStamp / 1000, pen: penReading(ev) } : at;
    };
    let coalesced: PointerPoint[] = [];
    if (withCoalesced && typeof e.getCoalescedEvents === 'function') {
      coalesced = e.getCoalescedEvents().map(toPoint).filter((p) => Number.isFinite(p.x) && Number.isFinite(p.y));
    }
    if (coalesced.length === 0) coalesced = [toPoint(e)];
    return {
      screen,
      world: screenToWorld(this.ctx.store.camera, screen),
      shift: e.shiftKey,
      alt: e.altKey,
      coalesced,
    };
  }

  private begin(e: PointerEvent, g: Gesture, s: PointerSample): void {
    this.gesture = g;
    this.gesturePointer = e.pointerId;
    this.lastSample = s;
    try {
      this.canvas.setPointerCapture(e.pointerId);
    } catch {
      // Pointer already gone (synthetic or released): the gesture still ends on pointerup.
    }
    if (this.ctx.store.overlay.hoverId !== null) this.ctx.store.setOverlay({ hoverId: null });
    this.refreshCursor();
  }

  /** Detach the gesture (before calling its up/cancel, which may change the tool). */
  private endGesture(): void {
    const id = this.gesturePointer;
    this.erasing = false;
    this.gesture = null;
    this.gesturePointer = null;
    if (id !== null && this.canvas.hasPointerCapture(id)) {
      try {
        this.canvas.releasePointerCapture(id);
      } catch {
        // already released
      }
    }
  }

  private finish(s: PointerSample): void {
    const g = this.gesture;
    if (!g) return;
    this.endGesture();
    g.up(s);
    this.refreshCursor();
  }

  // ------------------------------------------------------------- pointer
  private onDown(e: PointerEvent): void {
    const eraser = e.pointerType === 'pen' && e.button === ERASER_BUTTON;
    if (e.button !== 0 && e.button !== 1 && !eraser) return;
    const s = this.sample(e);
    if (!s) return;
    this.penNear = false;
    const { store } = this.ctx;
    this.lastScreen = s.screen;
    this.blurChrome();

    if (e.pointerType === 'touch') {
      this.touches.set(e.pointerId, s.screen);
      if (this.touches.size === 2 && !this.pinch) {
        this.cancelGesture();
        this.startPinch();
        return;
      }
      if (this.touches.size > 2 || this.pinch) return;
    }
    if (this.gesture) return;

    if (e.button === 1) {
      e.preventDefault(); // no autoscroll
      this.begin(e, panGesture(this.ctx, s), s);
      return;
    }
    if (store.editingId !== null) {
      store.setEditing(null);
      return;
    }

    let g: Gesture | null;
    const pans = eraser && penButtonPans();
    const erases = eraser && !pans && !store.readOnly;
    if (this.spaceDown || store.tool === 'hand' || pans) g = panGesture(this.ctx, s);
    else if (store.mode === 'export') g = cropGesture(this.ctx, s);
    else if (erases) {
      g = eraserGesture(this.ctx, s);
      this.erasing = true;
    }
    else if (store.tool === 'select') g = selectGesture(this.ctx, s, this.isDoublePress(s.screen));
    else if (store.tool === 'solve') g = solveGesture(this.ctx, s);
    else g = creationGesture(this.ctx, s, store.tool);
    if (g) this.begin(e, g, s);
  }

  private isDoublePress(screen: Point): boolean {
    const now = performance.now();
    const prev = this.lastPress;
    const isDouble = prev !== null && now - prev.t < DOUBLE_MS && screenDist(prev.screen, screen) < DOUBLE_PX;
    // A third press starts a new pair rather than counting as another double.
    this.lastPress = isDouble ? null : { t: now, screen };
    return isDouble;
  }

  private onMove(e: PointerEvent): void {
    const s = this.sample(e, true);
    if (!s) return;
    this.lastScreen = s.screen;
    this.penNear = e.pointerType === 'pen' && e.buttons === 0;
    if (e.pointerType === 'touch' && this.touches.has(e.pointerId)) this.touches.set(e.pointerId, s.screen);
    if (this.pinch) {
      if (this.pinch.ids.includes(e.pointerId)) this.updatePinch();
      return;
    }
    if (this.gesture) {
      if (e.pointerId !== this.gesturePointer) return;
      this.lastSample = s;
      this.gesture.move(s);
      this.refreshCursor();
      return;
    }
    if (e.buttons === 0) this.hover(s.screen);
  }

  private onUp(e: PointerEvent): void {
    this.touches.delete(e.pointerId);
    if (this.pinch) {
      if (this.pinch.ids.includes(e.pointerId)) this.pinch = null;
      return;
    }
    if (this.gesture && e.pointerId === this.gesturePointer) {
      const s = this.sample(e) ?? this.lastSample;
      if (s) this.finish(s);
      else this.cancelGesture();
    }
  }

  private onCancel(e: PointerEvent): void {
    this.touches.delete(e.pointerId);
    if (this.pinch) {
      if (this.pinch.ids.includes(e.pointerId)) this.pinch = null;
      return;
    }
    if (this.gesture && e.pointerId === this.gesturePointer) this.cancelGesture();
  }

  /** Capture lost without a pointerup (e.g. the OS took the pointer): keep the work done so far. */
  private onLostCapture(e: PointerEvent): void {
    if (this.gesture && e.pointerId === this.gesturePointer && this.lastSample) this.finish(this.lastSample);
  }

  private onLeave(e: PointerEvent): void {
    if (e.pointerType === 'pen') this.penNear = false;
    if (e.pointerType !== 'mouse' || this.gesture) return;
    this.lastScreen = null;
    if (this.ctx.store.overlay.hoverId !== null) this.ctx.store.setOverlay({ hoverId: null });
  }

  /** Let keyboard shortcuts reach the board after clicking a toolbar button (and keep Space from pressing it). */
  private blurChrome(): void {
    const ae = document.activeElement;
    if (ae instanceof HTMLElement && ae !== document.body && !isEditable(ae)) ae.blur();
  }

  // --------------------------------------------------------------- pinch
  private startPinch(): void {
    const [a, b] = [...this.touches.entries()];
    const d0 = screenDist(a[1], b[1]);
    if (!(d0 > 0)) return;
    const mid = { x: (a[1].x + b[1].x) / 2, y: (a[1].y + b[1].y) / 2 };
    const cam = this.ctx.store.camera;
    this.pinch = { ids: [a[0], b[0]], d0, world0: screenToWorld(cam, mid), z0: cam.z };
  }

  private updatePinch(): void {
    const p = this.pinch;
    if (!p) return;
    const a = this.touches.get(p.ids[0]);
    const b = this.touches.get(p.ids[1]);
    if (!a || !b) return;
    const z = clampZoom((p.z0 * screenDist(a, b)) / p.d0);
    const mid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
    // Keep the world point first under the fingers' midpoint under the current midpoint.
    this.ctx.store.setCamera({ x: p.world0.x - mid.x / z, y: p.world0.y - mid.y / z, z });
  }

  // ------------------------------------------------------- wheel / keys
  private onWheel(e: WheelEvent): void {
    e.preventDefault();
    const { store } = this.ctx;
    const cam = store.camera;
    const r = this.canvas.getBoundingClientRect();
    const at = { x: e.clientX - r.left, y: e.clientY - r.top };
    // deltaMode is read before the deltas: Firefox tells a mouse wheel apart
    // (lines) only to pages that ask in that order.
    const deltaMode = e.deltaMode;
    const plan = this.wheel.route(
      {
        deltaMode,
        deltaX: e.deltaX,
        deltaY: e.deltaY,
        wheelDeltaY: (e as WheelEvent & { wheelDeltaY?: number }).wheelDeltaY,
        time: e.timeStamp,
        x: at.x,
        y: at.y,
        shift: e.shiftKey,
        zoomKey: e.ctrlKey || e.metaKey,
      },
      wheelMode(),
      () => this.overDocument(at),
      store.viewport.h,
    );
    if (plan.kind === 'zoom') {
      store.setCamera(zoomAt(cam, at, cam.z * wheelZoomFactor(plan.delta)));
      return;
    }
    let dy = plan.dy;
    if (this.wheel.wheelScrollsDocument) {
      const ends = this.documentEnds();
      if (ends) dy = clampDocumentScroll(dy, at.y, (ends.top - cam.y) * cam.z, (ends.bottom - cam.y) * cam.z);
    }
    store.setCamera(panBy(cam, -plan.dx, -dy));
  }

  /** Is the point on a PDF page, whether or not it is locked or drawn over? */
  private overDocument(screen: Point): boolean {
    const { store } = this.ctx;
    const world = screenToWorld(store.camera, screen);
    const page = store.elements.find((el) => el.type === 'image' && el.page !== undefined && hitTest(el, world, 0));
    this.scrolledAsset = page?.type === 'image' ? page.assetId : null;
    return page !== undefined;
  }

  /** World y of the top and bottom of the PDF being scrolled. */
  private documentEnds(): { top: number; bottom: number } | null {
    let top = Infinity;
    let bottom = -Infinity;
    for (const el of this.ctx.store.elements) {
      if (el.type !== 'image' || el.page === undefined || el.assetId !== this.scrolledAsset) continue;
      const box = elementAABB(el);
      top = Math.min(top, box.y);
      bottom = Math.max(bottom, box.y + box.h);
    }
    return bottom > top ? { top, bottom } : null;
  }

  /** Safari trackpad pinch (it sends gesture events instead of ctrl+wheel). */
  private onSafariGesture(e: Event, phase: 'start' | 'change' | 'end'): void {
    e.preventDefault();
    // iOS also emits these for touch pinches, which the pointer path already handles.
    if (this.touches.size > 0 || this.pinch) return;
    const { store } = this.ctx;
    if (phase === 'start') this.safariZoom = store.camera.z;
    else if (phase === 'end') this.safariZoom = null;
    else if (this.safariZoom !== null) {
      const ge = e as unknown as { scale?: unknown; clientX?: unknown; clientY?: unknown };
      if (typeof ge.scale !== 'number' || !(ge.scale > 0)) return;
      const r = this.canvas.getBoundingClientRect();
      const anchor =
        typeof ge.clientX === 'number' && typeof ge.clientY === 'number'
          ? { x: ge.clientX - r.left, y: ge.clientY - r.top }
          : { x: r.width / 2, y: r.height / 2 };
      store.setCamera(zoomAt(store.camera, anchor, this.safariZoom * ge.scale));
    }
  }

  private onKey(e: KeyboardEvent, down: boolean): void {
    if (e.code === 'Space' || e.key === ' ') {
      const native = spaceIsNative(e.target);
      // A release always ends panning (even if focus moved onto a control meanwhile).
      if (native && down) return;
      if (!native) e.preventDefault();
      // With the pen in the air: one of its buttons, most likely (its driver sends a key for it).
      if (down && this.penNear) notePenButtonPans();
      if (this.spaceDown !== down) {
        this.spaceDown = down;
        this.refreshCursor();
      }
      return;
    }
    // Re-apply the gesture so Shift / Alt take effect without moving the pointer.
    if ((e.key === 'Shift' || e.key === 'Alt') && this.gesture && this.lastSample) {
      if (e.key === 'Alt') e.preventDefault();
      const s: PointerSample = {
        ...this.lastSample,
        world: screenToWorld(this.ctx.store.camera, this.lastSample.screen),
        shift: e.shiftKey,
        alt: e.altKey,
        coalesced: [],
      };
      this.lastSample = s;
      this.gesture.move(s);
    }
  }

  // ------------------------------------------------------ hover / cursor
  private hover(screen: Point): void {
    const { store } = this.ctx;
    const world = screenToWorld(store.camera, screen);
    let cursor: string;
    let hoverId: string | null = null;
    if (this.spaceDown || store.tool === 'hand') cursor = 'grab';
    else if (store.mode === 'export') cursor = cropCursor(store, screen, world);
    else if (store.tool === 'select') ({ cursor, hoverId } = selectCursor(store, screen, world));
    else cursor = toolCursor(store.tool);
    // View only: nothing to move or resize, so no cursor that offers it.
    if (store.readOnly && store.tool === 'select' && store.mode !== 'export') cursor = 'default';
    if (store.overlay.hoverId !== hoverId) store.setOverlay({ hoverId });
    this.setCursor(cursor);
  }

  private refreshCursor(): void {
    const gc = this.gesture?.cursor?.() ?? null;
    if (gc) this.setCursor(gc);
    else if (this.gesture) this.setCursor(this.erasing ? ERASER_CURSOR : this.spaceDown ? 'grab' : toolCursor(this.ctx.store.tool));
    else if (this.lastScreen) this.hover(this.lastScreen);
    else this.setCursor(this.spaceDown ? 'grab' : toolCursor(this.ctx.store.tool));
  }

  private setCursor(cursor: string): void {
    // Compare with what we set: the browser normalises style.cursor (url quoting).
    if (this.cursor === cursor) return;
    this.cursor = cursor;
    this.canvas.style.cursor = cursor;
  }
}
