/**
 * A PDF page is white paper in either theme, so what lies over one is shown
 * there in light-theme colours, as the annotated PDF export draws it: the dark
 * theme's near-white ink would be invisible on it. Pure geometry; the drawing
 * is in renderer.ts.
 */
import { renderBounds } from '../core/elements';
import { rectsIntersect } from '../core/geometry';
import type { ImageElement, Rect, ThemeName, WBElement } from '../core/types';

export function isPaper(el: WBElement): el is ImageElement {
  return el.type === 'image' && el.page !== undefined;
}

/** True when the world point is on the (possibly turned) page. */
function onPage(page: ImageElement, x: number, y: number): boolean {
  const cos = Math.cos(page.rotation);
  const sin = Math.sin(page.rotation);
  const dx = x - (page.x + page.w / 2);
  const dy = y - (page.y + page.h / 2);
  return Math.abs(dx * cos + dy * sin) <= page.w / 2 && Math.abs(dy * cos - dx * sin) <= page.h / 2;
}

function contains(page: ImageElement, r: Rect): boolean {
  return onPage(page, r.x, r.y) && onPage(page, r.x + r.w, r.y) && onPage(page, r.x + r.w, r.y + r.h) && onPage(page, r.x, r.y + r.h);
}

/**
 * How an element relates to the `pages` under it: null = touches none;
 * 'whole' = lies entirely on one of them; else the pages it partly covers.
 */
export function paperUnder(el: WBElement, pages: readonly ImageElement[]): 'whole' | ImageElement[] | null {
  if (pages.length === 0 || isPaper(el)) return null;
  const bounds = renderBounds(el);
  const touched = pages.filter((p) => rectsIntersect(renderBounds(p), bounds));
  if (touched.length === 0) return null;
  return touched.some((p) => contains(p, bounds)) ? 'whole' : touched;
}

/**
 * The one theme for something that can not be split at the page's edge (the
 * text editor): light when the element's centre is on a page under it.
 */
export function themeOnPaper(el: WBElement, elements: readonly WBElement[], theme: ThemeName): ThemeName {
  if (theme !== 'dark' || isPaper(el)) return theme;
  const x = el.x + el.w / 2;
  const y = el.y + el.h / 2;
  for (const other of elements) {
    if (other.id === el.id) break;
    if (isPaper(other) && onPage(other, x, y)) return 'light';
  }
  return theme;
}
