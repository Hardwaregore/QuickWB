/**
 * Owns the on-screen <canvas>: sizing (ResizeObserver + devicePixelRatio),
 * the render loop, the background grid and interaction overlays.
 * Owner: renderer agent.
 */
import type { Store } from '../core/store';
import type { ImageCache } from './images';

const TODO = (): never => {
  throw new Error('not implemented');
};

export class Board {
  /**
   * - Keeps canvas.width/height = CSS size * devicePixelRatio and calls
   *   store.setViewport() on resize (also reacts to DPR changes).
   * - Subscribes to the store and re-renders (coalesced with
   *   requestAnimationFrame) on any change that affects pixels.
   * - Sets images.onReady to request a render.
   *
   * Each frame draws, in order:
   *   1. theme background, 2. dot grid (drawGrid), 3. scene (renderScene),
   *   4. overlay.draft element, 5. hover outline (overlay.hoverId),
   *   6. selection: per-element outline + frame with handles (frameHandles;
   *      for a single line: lineHandles) -- hidden while editing text and
   *      while mode is 'export',
   *   7. overlay.marquee, overlay.eraserTrail,
   *   8. in 'export' mode with a crop: dim everything outside the crop
   *      (rgba(0,0,0,0.45)), draw the crop border and its handles
   *      (cropHandles).
   * Overlay strokes are 1.5 screen px in the theme accent colour; handles are
   * 9 px white squares (round for rotate / line handles) with an accent border.
   */
  constructor(canvas: HTMLCanvasElement, store: Store, images: ImageCache) {
    void canvas;
    void store;
    void images;
  }

  /** Schedule a re-render on the next animation frame. */
  requestRender(): void {
    TODO();
  }

  destroy(): void {
    TODO();
  }
}
