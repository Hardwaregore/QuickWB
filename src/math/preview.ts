/**
 * Live preview of typeset math below the text editor, which itself shows the
 * source. Drawn by the board's renderer, so it matches what will appear.
 */
import { LINE_HEIGHT } from '../core/constants';
import { layoutText } from '../core/text';
import type { ShapeElement, TextElement, ThemeName } from '../core/types';
import type { ImageCache } from '../render/images';
import { drawElement } from '../render/renderer';
import { h } from '../ui/dom';
import { loadMath, mathReady } from './engine';
import { hasMathMarkup, parseMath } from './segments';

const FONT_PX = 18;
const MAX_WIDTH = 420;
const MAX_HEIGHT = 220;
/** Keep the card (its padding and border: see editing.css) inside the window. */
const EDGE = 8;
const CARD_EXTRA = 22;
const MAX_ERRORS = 2;

export interface PreviewState {
  readonly element: ShapeElement | TextElement;
  /** The text being typed. */
  readonly value: string;
  /** Screen box of the editor, relative to the layer. */
  readonly anchor: { readonly left: number; readonly top: number; readonly bottom: number };
  readonly layer: { readonly w: number; readonly h: number };
  readonly theme: ThemeName;
  readonly images: ImageCache;
}

export interface MathPreview {
  readonly element: HTMLElement;
  /** Show, move and redraw; hidden while the text has no formula. */
  update(state: PreviewState): void;
}

export function createMathPreview(): MathPreview {
  const canvas = h('canvas', { role: 'img', 'aria-label': 'Typeset preview' });
  const errors = h('div', { class: 'math-preview-errors', 'aria-live': 'polite' });
  const element = h('div', { class: 'math-preview', role: 'group', 'aria-label': 'Math preview', hidden: true }, canvas, errors);
  let drawn = '';

  const update = (s: PreviewState): void => {
    const value = s.value.replace(/\s+$/, '');
    if (!hasMathMarkup(value) || !parseMath(value).some((seg) => seg.type === 'math')) {
      element.hidden = true;
      return;
    }
    if (!mathReady()) {
      element.hidden = true;
      void loadMath(); // the editor refreshes when it arrives
      return;
    }
    const maxW = Math.max(80, Math.min(MAX_WIDTH, s.layer.w - 2 * EDGE - CARD_EXTRA));
    const font = { fontSize: FONT_PX, fontFamily: s.element.style.fontFamily };
    const isText = s.element.type === 'text';
    const layout = layoutText(value, font, isText ? null : maxW, { shrink: true });
    const k = layout.width > maxW ? maxW / layout.width : 1;
    const w = Math.max(1, Math.ceil(layout.width * k) + 4);
    const hgt = Math.max(1, Math.ceil(Math.min(MAX_HEIGHT, Math.max(layout.height, FONT_PX * LINE_HEIGHT) * k)) + 4);
    const pr = window.devicePixelRatio > 0 ? window.devicePixelRatio : 1;
    element.hidden = false;

    const key = [value, font.fontFamily, s.element.style.textAlign, s.element.style.stroke, isText, maxW, pr, s.theme].join('\u0000');
    if (key !== drawn) {
      drawn = key;
      errors.replaceChildren(...(layout.errors ?? []).slice(0, MAX_ERRORS).map((message) => h('p', { text: message })));
      canvas.width = Math.round(w * pr);
      canvas.height = Math.round(hgt * pr);
      canvas.style.width = `${w}px`;
      canvas.style.height = `${hgt}px`;
      const ctx = canvas.getContext('2d');
      if (ctx) {
        const shown: TextElement = {
          id: 'math-preview',
          type: 'text',
          x: 0,
          y: 0,
          w: layout.width,
          h: layout.height,
          rotation: 0,
          // A note's text colour is for its own paper, not for this card.
          style: { ...s.element.style, fontSize: FONT_PX, opacity: 1, stroke: s.element.type === 'note' ? 'ink' : s.element.style.stroke },
          text: isText ? value : layout.lines.join('\n'),
        };
        drawElement(ctx, shown, { x: -2 / k, y: -2 / k, z: k }, { w, h: hgt }, { theme: s.theme, pixelRatio: pr, images: s.images });
      }
    }

    const width = element.offsetWidth;
    const height = element.offsetHeight;
    const below = s.anchor.bottom + EDGE;
    const above = s.anchor.top - EDGE - height;
    const top = below + height <= s.layer.h - EDGE ? below : above >= EDGE ? above : Math.max(EDGE, s.layer.h - EDGE - height);
    element.style.left = `${Math.max(EDGE, Math.min(s.anchor.left, s.layer.w - EDGE - width))}px`;
    element.style.top = `${top}px`;
  };

  return { element, update };
}
