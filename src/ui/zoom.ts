/**
 * Bottom-left cluster: undo / redo, and zoom out / zoom label / zoom in / fit.
 * Owner: ui-chrome agent.
 *
 * The label shows formatZoom(store.camera.z); clicking it resets to 100%.
 * Undo / redo are disabled per store.canUndo / canRedo. Stays visible in
 * export mode except undo/redo. On narrow screens it sits above the toolbar or
 * collapses to stay out of the way.
 */
import type { App } from '../app';

export function mountZoomControls(app: App, root: HTMLElement): void {
  void app;
  void root;
  console.warn('zoom: not implemented yet');
}
