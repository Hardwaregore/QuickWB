/**
 * Inline SVG icons (24x24 viewBox, 1.75 stroke, round caps/joins,
 * `currentColor`, no fill) in one consistent hand-drawn-free, geometric
 * style. Built with document.createElementNS -- no innerHTML.
 * Owner: ui-chrome agent.
 */

const TODO = (): never => {
  throw new Error('not implemented');
};

export type IconName =
  // tools
  | 'select' | 'hand' | 'pen' | 'highlighter' | 'eraser'
  | 'rect' | 'ellipse' | 'diamond' | 'line' | 'arrow' | 'text' | 'note' | 'image'
  | 'lock' | 'unlock'
  // actions
  | 'menu' | 'undo' | 'redo' | 'plus' | 'minus' | 'fit' | 'export' | 'download' | 'open'
  | 'trash' | 'copy' | 'duplicate' | 'paste' | 'cut'
  | 'front' | 'back' | 'forward' | 'backward'
  | 'sun' | 'moon' | 'help' | 'close' | 'check' | 'crop' | 'file' | 'keyboard'
  // style
  | 'align-left' | 'align-center' | 'align-right'
  | 'dash-solid' | 'dash-dashed' | 'dash-dotted'
  | 'head-none' | 'head-arrow' | 'head-triangle' | 'head-dot'
  | 'chevron-down';

/** A fresh <svg> element (default 20 px) for the icon; aria-hidden. */
export function icon(name: IconName, size?: number): SVGSVGElement {
  return TODO();
}
