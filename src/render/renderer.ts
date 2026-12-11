/**
 * Draws elements onto ANY 2D canvas context. Used by the on-screen Board and
 * by export. Owner: renderer agent.
 *
 * PRECISION RULE (infinite zoom): do NOT put world coordinates or the camera
 * into the canvas transform. Canvas matrices and path coordinates are float32
 * and Skia uses absolute tolerances, which breaks at extreme zooms. Instead:
 *  - Convert geometry to SCREEN px in JS (float64) and draw with the base
 *    transform (pixelRatio scale only).
 *  - Line widths, dash patterns, arrowheads, corner radii = world * camera.z.
 *  - Cull elements whose renderBounds do not intersect the visible rect.
 *  - Clip very large geometry in JS before handing it to the canvas: when a
 *    polyline / polygon has coordinates beyond +-1e5 px, clip it against the
 *    viewport expanded by a margin (Liang-Barsky per segment for open
 *    strokes, Sutherland-Hodgman for filled polygons). Ellipses/curves: adapt
 *    the flattening so the visible part stays smooth (subdivide only segments
 *    whose bounds intersect the viewport until the chord error is < 0.25 px).
 *  - Cap screen line widths at 1e5 px.
 *  - Text and images: use ctx.setTransform with the element's screen-space
 *    matrix (scale = fontSize * z / REF_FONT_PX for text, drawn at
 *    REF_FONT_PX). Skip text smaller than ~1.5 screen px tall (draw nothing or
 *    a faint bar per line). For images zoomed far in, draw only the visible
 *    source sub-rectangle when the element is unrotated.
 */
import type { Camera, Color, ThemeName, Viewport, WBElement } from '../core/types';
import type { ImageCache } from './images';

const TODO = (): never => {
  throw new Error('not implemented');
};

export type Ctx2D = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;

export interface RenderOptions {
  readonly theme: ThemeName;
  /** Device px per CSS px. The context must NOT be pre-scaled; the renderer applies it. */
  readonly pixelRatio: number;
  readonly images: ImageCache;
  /** Id of the element whose label is being edited (its text is not drawn), or null. */
  readonly editingId?: string | null;
  /** Ids drawn at reduced opacity (eraser preview). */
  readonly faded?: ReadonlySet<string>;
}

/** Resolve a Color to a CSS colour string for the theme ('ink' -> theme ink). 'transparent' -> 'transparent'. */
export function resolveColor(color: Color, theme: ThemeName): string {
  return TODO();
}

/** Draw one element (no culling). Leaves the context state as it found it. */
export function drawElement(ctx: Ctx2D, el: WBElement, camera: Camera, viewport: Viewport, opts: RenderOptions): void {
  TODO();
}

/**
 * Draw all visible elements in z-order. Does not clear or paint a background
 * (the caller does). Highlighter paths use `multiply` blending on light
 * theme and `screen` on dark, at 0.4 alpha.
 *
 * Rendering details:
 *  - rect: rounded corners with radius min(w, h) * 0.08 capped at 12 * strokeWidth... keep it subtle.
 *  - note: rounded card (radius 0.04 * min(w,h)), soft drop shadow, text in NOTE_TEXT_COLOR.
 *  - dashes: dashed = [4, 3] * strokeWidth, dotted = [0.1, 2.2] * strokeWidth with round caps.
 *  - all strokes use round joins and caps.
 *  - pen paths: smooth quadratic curve through segment midpoints; single point = filled dot.
 *  - arrowheads: size ~ max(4 * strokeWidth, small minimum relative to strokeWidth), oriented along
 *    the curve tangent at the end; 'arrow' = open V, 'triangle' = filled, 'dot' = filled circle.
 *  - image: the bitmap; placeholder (subtle grey box + icon) while loading or missing.
 *  - file: rounded card with a document glyph, file name (ellipsised) and human size.
 *  - text / labels: fill in the stroke colour, respecting textAlign and rotation.
 */
export function renderScene(
  ctx: Ctx2D,
  elements: readonly WBElement[],
  camera: Camera,
  viewport: Viewport,
  opts: RenderOptions,
): void {
  TODO();
}

/**
 * Adaptive dot grid for the board background: dots every 10^k world units
 * such that spacing on screen stays in ~[16, 160) px, plus the next coarser
 * level; each level fades in/out smoothly as the zoom changes so the grid
 * conveys depth at any zoom.
 */
export function drawGrid(ctx: Ctx2D, camera: Camera, viewport: Viewport, theme: ThemeName, pixelRatio: number): void {
  TODO();
}
