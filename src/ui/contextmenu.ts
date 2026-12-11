/**
 * Right-click (and long-press on touch, ~500 ms without moving) context menu
 * on the board. Owner: ui-chrome agent.
 *
 * On open: if the pointer is over an element that is not selected, select it
 * (hitTestAll with 6 px / z tolerance); over empty board, clear the selection.
 * Items with a selection: Cut, Copy, Duplicate, Delete, Bring to front, Bring
 * forward, Send backward, Send to back. Always: Paste, Select all.
 * Suppresses the native menu on the canvas only. Closes on Escape, outside
 * click, scroll/zoom, or after running an item. Disabled in export mode and
 * while editing text. Positioned to stay inside the viewport.
 */
import type { App } from '../app';

export function mountContextMenu(app: App, root: HTMLElement, canvas: HTMLCanvasElement): void {
  void app;
  void root;
  void canvas;
  console.warn('contextmenu: not implemented yet');
}
