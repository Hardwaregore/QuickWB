/**
 * Pure geometry of PDF pages: which bitmap to render for a page on screen,
 * how imported pages stack, and where an overlay lands in the original
 * document. Owner: pdf agent. No DOM, no pdf.js, no pdf-lib.
 *
 * A "unit rect" is a part of a page as fractions of its DISPLAYED size (after
 * /Rotate and the crop box), origin top-left: u to the right, v down. World
 * lengths only ever enter as ratios, so this works at any zoom.
 */

export interface UnitRect {
  readonly u0: number;
  readonly v0: number;
  readonly u1: number;
  readonly v1: number;
}

/** Page size in PDF points, as displayed. */
export interface PageSize {
  readonly width: number;
  readonly height: number;
}

export const WHOLE_PAGE: UnitRect = { u0: 0, v0: 0, u1: 1, v1: 1 };

/** Largest whole-page bitmap kept for the screen: longer side and area. */
export const MAX_PAGE_SIDE = 4096;
export const MAX_PAGE_PIXELS = 8_000_000;
/** Largest region bitmap for the screen. */
export const MAX_REGION_PIXELS = 16_000_000;
/** Longest canvas side ever asked of the browser. */
export const MAX_CANVAS_SIDE = 16384;
/**
 * Longer side, in pixels, of the finest scale a page is ever rendered at (only
 * a region of it is drawn). Beyond this the bitmap is magnified: pdf.js draws
 * with float32 matrices.
 */
export const MAX_RENDER_SIDE = 262_144;

/** Share of the visible size rendered around it, so small pans need no new bitmap. */
export const REGION_MARGIN = 0.25;

const positive = (v: number): boolean => Number.isFinite(v) && v > 0;

/** Pixels per point needed for the whole page to be `wantW` x `wantH` device px. */
export function wantedScale(page: PageSize, wantW: number, wantH: number): number {
  if (!positive(page.width) || !positive(page.height)) return 0;
  const s = Math.max(wantW / page.width, wantH / page.height);
  return positive(s) ? s : 0;
}

export interface PagePlan {
  /** Pixels per point of the bitmap. */
  readonly scale: number;
  readonly width: number;
  readonly height: number;
  /** The whole-page bitmap is coarser than wanted: render the visible region too. */
  readonly capped: boolean;
}

/** The whole-page bitmap for a wanted scale (see wantedScale). */
export function planPage(page: PageSize, scale: number): PagePlan {
  const max = Math.min(
    MAX_PAGE_SIDE / Math.max(page.width, page.height),
    Math.sqrt(MAX_PAGE_PIXELS / page.width / page.height),
  );
  const s = Math.min(positive(scale) ? scale : max, max);
  return {
    scale: s,
    width: Math.max(1, Math.round(page.width * s)),
    height: Math.max(1, Math.round(page.height * s)),
    capped: scale > max * 1.02,
  };
}

/** A bitmap rendered at `have` px/pt is still good for `want`: not blurry, not wastefully large. */
export function scaleIsGood(have: number, want: number): boolean {
  return have >= want * 0.98 && have <= want * 1.3;
}

/** Finest usable scale for a region render. */
export function regionScale(page: PageSize, scale: number): number {
  return Math.min(scale, MAX_RENDER_SIDE / Math.max(page.width, page.height));
}

export interface RegionPlan extends UnitRect {
  readonly scale: number;
  /** Pixel rect inside the page rendered at `scale`. */
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

/**
 * The region bitmap covering `visible` at `scale` px/pt: with `margin` around
 * it when that fits in `maxPixels`, else without, else at a lower scale.
 */
export function planRegion(
  page: PageSize,
  scale: number,
  visible: UnitRect,
  margin = REGION_MARGIN,
  maxPixels = MAX_REGION_PIXELS,
): RegionPlan {
  let s = regionScale(page, scale);
  let m = margin;
  for (let i = 0; ; i++) {
    const fw = page.width * s;
    const fh = page.height * s;
    const mu = (visible.u1 - visible.u0) * m;
    const mv = (visible.v1 - visible.v0) * m;
    const x = Math.max(0, Math.floor((visible.u0 - mu) * fw));
    const y = Math.max(0, Math.floor((visible.v0 - mv) * fh));
    // Up to the whole pixel past the page's edge, so the region always covers what was asked.
    const x1 = Math.min(Math.ceil(fw), Math.ceil((visible.u1 + mu) * fw));
    const y1 = Math.min(Math.ceil(fh), Math.ceil((visible.v1 + mv) * fh));
    const width = Math.max(1, x1 - x);
    const height = Math.max(1, y1 - y);
    const over = Math.max(width / MAX_CANVAS_SIDE, height / MAX_CANVAS_SIDE, Math.sqrt((width * height) / maxPixels));
    if (over <= 1 || i >= 8) {
      return { scale: s, x, y, width, height, u0: x / fw, v0: y / fh, u1: (x + width) / fw, v1: (y + height) / fh };
    }
    if (m > 0) m = 0;
    else s /= over * 1.001;
  }
}

/** True when `have` includes all of `need` (rounding at the edges allowed). */
export function covers(have: UnitRect, need: UnitRect): boolean {
  const eu = (need.u1 - need.u0) * 0.002;
  const ev = (need.v1 - need.v0) * 0.002;
  return have.u0 <= need.u0 + eu && have.v0 <= need.v0 + ev && have.u1 >= need.u1 - eu && have.v1 >= need.v1 - ev;
}

export function unionUnit(a: UnitRect, b: UnitRect): UnitRect {
  return { u0: Math.min(a.u0, b.u0), v0: Math.min(a.v0, b.v0), u1: Math.max(a.u1, b.u1), v1: Math.max(a.v1, b.v1) };
}

/**
 * The part of an element that a viewport shows. The element is `w` x `h`
 * screen px centred on (cx, cy) and turned by the angle of (cos, sin); null
 * when none of it is in view.
 */
export function visibleUnitRect(
  el: { readonly cx: number; readonly cy: number; readonly cos: number; readonly sin: number; readonly w: number; readonly h: number },
  viewport: { readonly w: number; readonly h: number },
): UnitRect | null {
  const { cx, cy, cos, sin, w, h } = el;
  if (!positive(w) || !positive(h) || !Number.isFinite(cx) || !Number.isFinite(cy)) return null;
  let u0 = Infinity;
  let v0 = Infinity;
  let u1 = -Infinity;
  let v1 = -Infinity;
  for (const [qx, qy] of [[0, 0], [viewport.w, 0], [viewport.w, viewport.h], [0, viewport.h]]) {
    const dx = qx - cx;
    const dy = qy - cy;
    const u = (dx * cos + dy * sin) / w + 0.5;
    const v = (dy * cos - dx * sin) / h + 0.5;
    u0 = Math.min(u0, u);
    v0 = Math.min(v0, v);
    u1 = Math.max(u1, u);
    v1 = Math.max(v1, v);
  }
  const r = { u0: Math.max(0, u0), v0: Math.max(0, v0), u1: Math.min(1, u1), v1: Math.min(1, v1) };
  return r.u1 > r.u0 && r.v1 > r.v0 ? r : null;
}

// ---------------------------------------------------------------- import

/** Pages one under the other, `gap` apart, narrower ones centred under the widest. Starts at y = 0. */
export function stackPages(
  sizes: readonly PageSize[],
  gap: number,
): { rects: { x: number; y: number; w: number; h: number }[]; w: number; h: number } {
  const width = sizes.reduce((max, s) => Math.max(max, s.width), 0);
  let y = 0;
  const rects = sizes.map((s) => {
    const r = { x: (width - s.width) / 2, y, w: s.width, h: s.height };
    y += s.height + gap;
    return r;
  });
  return { rects, w: width, h: rects.length > 0 ? y - gap : 0 };
}

// ---------------------------------------------------------------- export

export interface PdfBox {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

/** A PDF rectangle with its corners in either order, as origin + positive size. */
function normalizeBox(b: PdfBox): PdfBox {
  return {
    x: Math.min(b.x, b.x + b.width),
    y: Math.min(b.y, b.y + b.height),
    width: Math.abs(b.width),
    height: Math.abs(b.height),
  };
}

/** The part of the page that is shown: the crop box within the media box (as pdf.js does it). */
export function visibleBox(cropBox: PdfBox, mediaBox: PdfBox): PdfBox {
  const c = normalizeBox(cropBox);
  const m = normalizeBox(mediaBox);
  const x = Math.max(c.x, m.x);
  const y = Math.max(c.y, m.y);
  const width = Math.min(c.x + c.width, m.x + m.width) - x;
  const height = Math.min(c.y + c.height, m.y + m.height) - y;
  return width > 0 && height > 0 ? { x, y, width, height } : m;
}

/** /Rotate as 0, 90, 180 or 270. */
export function normalizeRotation(angle: number): 0 | 90 | 180 | 270 {
  if (!Number.isFinite(angle)) return 0;
  const a = (((Math.round(angle / 90) * 90) % 360) + 360) % 360;
  return a as 0 | 90 | 180 | 270;
}

/**
 * Where to draw an upright picture of the unit rect `part` so that it shows in
 * place: arguments for pdf-lib's page.drawImage, whose (x, y) is the picture's
 * lower-left corner and `rotate` turns it counter-clockwise about that corner.
 * `box` = visibleBox of the page, `rotation` = its /Rotate (clockwise).
 */
export function stampPlacement(
  box: PdfBox,
  rotation: number,
  part: UnitRect,
): { x: number; y: number; width: number; height: number; rotate: number } {
  const r = normalizeRotation(rotation);
  const sideways = r === 90 || r === 270;
  const shownW = sideways ? box.height : box.width;
  const shownH = sideways ? box.width : box.height;
  // The picture's lower-left corner, as shown.
  const u = part.u0;
  const v = part.v1;
  let x: number;
  let y: number;
  if (r === 90) {
    x = box.x + v * box.width;
    y = box.y + u * box.height;
  } else if (r === 180) {
    x = box.x + (1 - u) * box.width;
    y = box.y + v * box.height;
  } else if (r === 270) {
    x = box.x + (1 - v) * box.width;
    y = box.y + (1 - u) * box.height;
  } else {
    x = box.x + u * box.width;
    y = box.y + (1 - v) * box.height;
  }
  return { x, y, width: (part.u1 - part.u0) * shownW, height: (part.v1 - part.v0) * shownH, rotate: r };
}
