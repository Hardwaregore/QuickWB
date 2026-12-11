/** Creation tools: pen / highlighter, eraser, shapes, lines, text. */
import { screenToWorld } from '../core/camera';
import { LINE_HEIGHT } from '../core/constants';
import {
  createLine,
  createPath,
  createShape,
  createText,
  elementContainsPoint,
  hitTestAll,
  isErasable,
  segmentHitsElement,
  styleForTool,
} from '../core/elements';
import { simplifyPoints } from '../core/geometry';
import type { Store } from '../core/store';
import type { Point, ShapeElement, Style, ToolId, WBElement } from '../core/types';
import { CREATE_MIN_PX, HIT_PX, finishCreation, screenDist, tapGesture } from './gesture';
import type { Gesture, PointerSample, ToolContext } from './gesture';
import { dragRect, snapToAngle } from './math';

const PEN_MIN_STEP_PX = 0.75;
const PEN_SIMPLIFY_PX = 0.4;
const ERASER_PX = 8;
const ERASER_TRAIL_MS = 180;
const NOTE_DEFAULT_PX = 200;

export function penGesture(ctx: ToolContext, p: PointerSample, highlighter: boolean): Gesture {
  const { store } = ctx;
  const z = store.camera.z;
  const style = styleForTool(store.prefs, z, highlighter ? 'highlighter' : 'pen');
  const points: Point[] = [p.world];
  let last = p.screen;
  store.setOverlay({ draft: createPath(points, style, highlighter) });

  return {
    move(s) {
      const cam = store.camera;
      let added = false;
      for (const sp of s.coalesced.length > 0 ? s.coalesced : [s.screen]) {
        if (!Number.isFinite(sp.x) || !Number.isFinite(sp.y) || screenDist(sp, last) < PEN_MIN_STEP_PX) continue;
        points.push(screenToWorld(cam, sp));
        last = sp;
        added = true;
      }
      if (added) store.setOverlay({ draft: createPath(points, style, highlighter) });
    },
    up() {
      store.setOverlay({ draft: null });
      store.addElements([createPath(simplifyPoints(points, PEN_SIMPLIFY_PX / z), style, highlighter)]);
      store.commit();
    },
    cancel() {
      store.setOverlay({ draft: null });
    },
  };
}

export function eraserGesture(ctx: ToolContext, p: PointerSample): Gesture {
  const { store } = ctx;
  let trail: { p: Point; t: number }[] = [];
  let erasing = new Set<string>();
  let prev = p.world;
  let frame = 0;

  const sweep = (a: Point, b: Point): void => {
    const tol = ERASER_PX / store.camera.z;
    let next: Set<string> | null = null;
    for (const el of store.elements) {
      if (erasing.has(el.id) || !isErasable(el) || !segmentHitsElement(el, a, b, tol)) continue;
      next ??= new Set(erasing);
      next.add(el.id);
    }
    if (next) erasing = next;
  };
  const showTrail = (): void => {
    const now = performance.now();
    // Always keep the newest point so the trail never fully vanishes under a resting pointer.
    trail = trail.filter((t, i) => i === trail.length - 1 || now - t.t < ERASER_TRAIL_MS);
    store.setOverlay({ eraserTrail: trail.map((t) => t.p), erasing });
  };
  const tick = (): void => {
    showTrail();
    frame = requestAnimationFrame(tick);
  };
  const stop = (): void => {
    cancelAnimationFrame(frame);
    store.setOverlay({ eraserTrail: null, erasing: new Set() });
  };

  trail.push({ p: p.world, t: performance.now() });
  sweep(p.world, p.world);
  showTrail();
  frame = requestAnimationFrame(tick);

  return {
    move(s) {
      sweep(prev, s.world);
      prev = s.world;
      trail.push({ p: s.world, t: performance.now() });
      showTrail();
    },
    up() {
      const ids = erasing;
      stop();
      if (ids.size > 0) {
        store.removeElements(ids);
        store.commit();
      }
    },
    cancel: stop,
  };
}

export function shapeGesture(ctx: ToolContext, p: PointerSample, type: ShapeElement['type']): Gesture {
  const { store } = ctx;
  const z = store.camera.z;
  const base = createShape(type, { x: p.world.x, y: p.world.y, w: 0, h: 0 }, styleForTool(store.prefs, z, type));
  const startScreen = p.screen;
  let draft: ShapeElement | null = null;

  const update = (s: PointerSample): void => {
    draft = { ...base, ...dragRect(p.world, s.world, s.shift, s.alt) };
    store.setOverlay({ draft });
  };
  return {
    move: update,
    up(s) {
      update(s);
      store.setOverlay({ draft: null });
      if (screenDist(s.screen, startScreen) >= CREATE_MIN_PX && draft && draft.w > 0 && draft.h > 0) {
        finishCreation(store, draft, type === 'note');
      } else if (type === 'note') {
        const size = NOTE_DEFAULT_PX / z;
        const note = { ...base, x: p.world.x - size / 2, y: p.world.y - size / 2, w: size, h: size };
        finishCreation(store, note, true);
      }
    },
    cancel() {
      store.setOverlay({ draft: null });
    },
  };
}

export function lineGesture(ctx: ToolContext, p: PointerSample, tool: 'line' | 'arrow'): Gesture {
  const { store } = ctx;
  const style = styleForTool(store.prefs, store.camera.z, tool);
  const start = p.world;
  let draft: WBElement | null = null;

  const update = (s: PointerSample): void => {
    draft = createLine(start, s.shift ? snapToAngle(start, s.world) : s.world, style);
    store.setOverlay({ draft });
  };
  return {
    move: update,
    up(s) {
      update(s);
      store.setOverlay({ draft: null });
      if (draft && screenDist(s.screen, p.screen) >= CREATE_MIN_PX) finishCreation(store, draft);
    },
    cancel() {
      store.setOverlay({ draft: null });
    },
  };
}

/** Elements whose text the text tool / double-click edits. */
export function isTextEditable(el: WBElement, labelledOnly: boolean): boolean {
  if (el.type === 'text' || el.type === 'note') return true;
  if (el.type === 'rect' || el.type === 'ellipse' || el.type === 'diamond') return !labelledOnly || el.text !== '';
  return false;
}

/**
 * Topmost unlocked rect / ellipse / diamond whose interior contains `world`,
 * even when unfilled (hit testing only finds the outline of those), so text
 * typed "inside" a hollow shape becomes its label.
 */
export function labelTargetAt(store: Store, world: Point): WBElement | null {
  const els = store.elements;
  for (let i = els.length - 1; i >= 0; i--) {
    const el = els[i];
    if (el.locked || (el.type !== 'rect' && el.type !== 'ellipse' && el.type !== 'diamond')) continue;
    if (elementContainsPoint(el, world)) return el;
  }
  return null;
}

/**
 * Add an empty text element (not committed: the text editor commits or
 * removes it) roughly vertically centred on `world`, and start editing it.
 */
export function startNewText(ctx: ToolContext, world: Point, style?: Style): void {
  const { store } = ctx;
  const st = style ?? styleForTool(store.prefs, store.camera.z, 'text');
  const el = createText({ x: world.x, y: world.y - (st.fontSize * LINE_HEIGHT) / 2 }, '', st);
  store.addElements([el]);
  if (!store.toolLocked) store.setTool('select');
  store.setEditing(el.id);
}

/**
 * Text tool. Acts on release: focusing the editor during pointerdown would
 * lose focus again to the browser's mousedown default action.
 */
export function textGesture(ctx: ToolContext): Gesture {
  const { store } = ctx;
  return tapGesture((s) => {
    const hit = hitTestAll(store.elements, s.world, HIT_PX / store.camera.z) ?? labelTargetAt(store, s.world);
    if (hit && isTextEditable(hit, false)) {
      if (!store.toolLocked) store.setTool('select');
      store.setEditing(hit.id);
      return;
    }
    startNewText(ctx, s.world);
  });
}

export function creationGesture(ctx: ToolContext, p: PointerSample, tool: ToolId): Gesture | null {
  switch (tool) {
    case 'pen':
      return penGesture(ctx, p, false);
    case 'highlighter':
      return penGesture(ctx, p, true);
    case 'eraser':
      return eraserGesture(ctx, p);
    case 'rect':
    case 'ellipse':
    case 'diamond':
    case 'note':
      return shapeGesture(ctx, p, tool);
    case 'line':
    case 'arrow':
      return lineGesture(ctx, p, tool);
    case 'text':
      return textGesture(ctx);
    default:
      return null;
  }
}
