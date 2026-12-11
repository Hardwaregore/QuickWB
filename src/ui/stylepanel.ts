/**
 * Contextual style panel (floating card on the left; a bottom sheet above the
 * toolbar on narrow screens). Owner: ui-chrome agent.
 *
 * Visible when elements are selected (and not editing text / export mode) or
 * when a creation tool (pen, highlighter, shapes, line, arrow, text, note) is
 * active. Shows only the controls relevant to the selected element types /
 * the active tool:
 *   - Stroke colour swatches (STROKE_COLORS + a custom colour <input type=color>)
 *   - Fill colour swatches (FILL_COLORS + custom) -- shapes & notes
 *   - Stroke width (STROKE_WIDTHS, shown as S / M / L / XL line samples)
 *   - Stroke style: solid / dashed / dotted -- shapes & lines
 *   - Arrowheads start / end -- lines
 *   - Font size (FONT_SIZES as S / M / L / XL), font family, alignment -- text, notes, labelled shapes
 *   - Opacity slider
 *   - With a selection: layer order (front / forward / backward / back),
 *     duplicate, delete.
 * Values shown come from currentStyle(store) (screen px units; highlight the
 * preset within 10% of the value, none otherwise). Changes go through
 * app.actions.setStyle(patch). Slider drags must not spam history: call
 * setStyle on 'change' (and may preview on 'input' if it can do so without
 * committing).
 */
import type { App } from '../app';

export function mountStylePanel(app: App, root: HTMLElement): void {
  void app;
  void root;
  console.warn('stylepanel: not implemented yet');
}
