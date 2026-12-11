/**
 * The main tool picker: a floating pill, top-centre on desktop, bottom-centre
 * (thumb reach) on narrow screens (< 640 px). Owner: ui-chrome agent.
 *
 * Buttons, in order: select, hand | pen, highlighter, eraser | rect, ellipse,
 * diamond, arrow, line | text, note, image (calls actions.insertFiles) |
 * tool-lock toggle. To stay minimal, rect/ellipse/diamond collapse into ONE
 * "shapes" button with a small flyout (shows the last used shape); same for
 * arrow/line. The active tool is highlighted; reflects store.tool and
 * store.toolLocked live. Each button has a tooltip with its shortcut and an
 * aria-label; the toolbar has role="toolbar". Hidden in export mode.
 */
import type { App } from '../app';

export function mountToolbar(app: App, root: HTMLElement): void {
  void app;
  void root;
  console.warn('toolbar: not implemented yet');
}
