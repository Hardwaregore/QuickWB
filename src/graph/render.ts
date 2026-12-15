import type { GraphElement, ThemeName } from '../core/types';

/**
 * Paint a graph element. The context's origin is the element's top-left and one
 * unit is one CSS px; (width, height) is the element's size on screen.
 * globalAlpha is already set; leave the context state as found.
 */
export function drawGraph(
  ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D,
  el: GraphElement,
  width: number,
  height: number,
  theme: ThemeName,
): void {
  void ctx, el, width, height, theme;
}
