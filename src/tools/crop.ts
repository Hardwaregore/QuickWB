/** Export-mode crop interactions and navigation gestures (pan). */
import { panBy, screenToWorld } from '../core/camera';
import { cropHandles, hitHandle, resizeCrop } from '../core/handles';
import { rectContainsPoint, rectFromPoints } from '../core/geometry';
import type { Store } from '../core/store';
import type { Point, Rect } from '../core/types';
import { screenDist } from './gesture';
import type { Gesture, PointerSample, ToolContext } from './gesture';

const NEW_CROP_MIN_PX = 8;

type CropAction = { kind: 'resize'; cursor: string; id: Parameters<typeof resizeCrop>[1]; at: Point } | { kind: 'move' } | { kind: 'new' };

function cropActionAt(store: Store, screen: Point, world: Point): CropAction {
  const crop = store.crop;
  if (!crop) return { kind: 'new' };
  const h = hitHandle(cropHandles(crop, store.camera), screen);
  if (h) return { kind: 'resize', cursor: h.cursor, id: h.id, at: screenToWorld(store.camera, h) };
  return rectContainsPoint(crop, world) ? { kind: 'move' } : { kind: 'new' };
}

export function cropCursor(store: Store, screen: Point, world: Point): string {
  const a = cropActionAt(store, screen, world);
  return a.kind === 'resize' ? a.cursor : a.kind === 'move' ? 'move' : 'crosshair';
}

export function cropGesture(ctx: ToolContext, p: PointerSample): Gesture {
  const { store } = ctx;
  const initial: Rect | null = store.crop;
  const action = cropActionAt(store, p.screen, p.world);
  const restore = (): void => store.setCrop(initial);

  if (action.kind === 'resize' && initial) {
    const off = { x: action.at.x - p.world.x, y: action.at.y - p.world.y };
    return {
      move: (s) => store.setCrop(resizeCrop(initial, action.id, { x: s.world.x + off.x, y: s.world.y + off.y })),
      up() {},
      cancel: restore,
      cursor: () => action.cursor,
    };
  }
  if (action.kind === 'move' && initial) {
    return {
      move(s) {
        const dx = s.world.x - p.world.x;
        const dy = s.world.y - p.world.y;
        if (Number.isFinite(dx) && Number.isFinite(dy)) store.setCrop({ ...initial, x: initial.x + dx, y: initial.y + dy });
      },
      up() {},
      cancel: restore,
      cursor: () => 'move',
    };
  }
  let active = false;
  const update = (s: PointerSample): void => {
    if (!active && screenDist(s.screen, p.screen) < NEW_CROP_MIN_PX) return;
    active = true;
    store.setCrop(rectFromPoints(p.world, s.world));
  };
  return {
    move: update,
    up(s) {
      update(s);
      const sw = Math.abs(s.screen.x - p.screen.x);
      const sh = Math.abs(s.screen.y - p.screen.y);
      // A tiny crop is almost certainly a mis-click: keep the previous one.
      if (sw < NEW_CROP_MIN_PX || sh < NEW_CROP_MIN_PX) restore();
    },
    cancel: restore,
    cursor: () => 'crosshair',
  };
}

export function panGesture(ctx: ToolContext, p: PointerSample): Gesture {
  const { store } = ctx;
  let last = p.screen;
  return {
    move(s) {
      store.setCamera(panBy(store.camera, s.screen.x - last.x, s.screen.y - last.y));
      last = s.screen;
    },
    up() {},
    cancel() {},
    cursor: () => 'grabbing',
  };
}
