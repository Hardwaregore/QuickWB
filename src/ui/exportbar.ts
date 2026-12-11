/**
 * Export controls shown while store.mode === 'export'. Owner: ui-editing agent.
 *
 * A floating bar (top-centre; bottom on narrow screens) -- the board itself
 * shows the crop frame (drawn by the Board, manipulated through the crop
 * tool). Contents:
 *   - hint text: "Drag to crop your export"
 *   - [Auto crop] button: store.setCrop(autoCrop(store.elements)) and zoom to
 *     show it (zoomToRect, 80 px padding). Disabled when the board is empty.
 *   - Format segmented control: PNG | PDF
 *   - Scale segmented control: 1x | 2x | 4x (multiples of exportBaseScale())
 *   - Background toggle (on = theme background, off = transparent; PNG only --
 *     disabled & on for PDF)
 *   - Live output size readout "W x H px" from exportPixelSize(); when the
 *     size was limited show it subtly ("max size").
 *   - [Cancel] (actions.cancelExport) and primary [Export] button, which
 *     calls exportAndDownload(app, settings), shows a busy state, and leaves
 *     export mode on success. Enter triggers Export.
 * Remembers format / scale / background for the session.
 */
import type { App } from '../app';

export function mountExportBar(app: App, root: HTMLElement): void {
  void app;
  void root;
  console.warn('exportbar: not implemented yet');
}
