/**
 * Top-left "hamburger" button with a dropdown menu, plus the primary Export
 * button top-right. Owner: ui-chrome agent.
 *
 * Menu items: Open..., Save to file, Export image / PDF..., Insert file...,
 * (separator) Select all, Zoom to fit, Clear board, (separator) Theme
 * (light/dark toggle), Keyboard shortcuts. Each row shows its shortcut on the
 * right. Proper menu semantics (role=menu/menuitem, arrow-key navigation,
 * Escape closes, click outside closes, focus returns to the button).
 * Hidden in export mode (the export bar takes over).
 */
import type { App } from '../app';

export function mountMenu(app: App, root: HTMLElement): void {
  void app;
  void root;
  console.warn('menu: not implemented yet');
}
