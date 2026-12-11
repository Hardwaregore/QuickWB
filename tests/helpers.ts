import type { ShapeElement, Style, WBElement } from '../src/core/types';

export const STYLE: Style = {
  stroke: 'ink',
  fill: 'transparent',
  strokeWidth: 2,
  dash: 'solid',
  opacity: 1,
  fontSize: 20,
  fontFamily: 'sans',
  textAlign: 'left',
  arrowStart: 'none',
  arrowEnd: 'none',
};

/** Hand-built element so store/serialize tests do not depend on elements.ts. */
export function rect(id: string, x = 0, y = 0, w = 10, h = 10, text = ''): ShapeElement {
  return { id, type: 'rect', x, y, w, h, rotation: 0, style: STYLE, text };
}

export function ids(els: readonly WBElement[]): string[] {
  return els.map((e) => e.id);
}
