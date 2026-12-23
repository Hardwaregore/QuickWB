/**
 * Element creation, geometry queries, hit-testing and transforms.
 * Pure functions over immutable elements. Owner: core-geometry agent.
 *
 * Geometry conventions are documented on each element type in types.ts.
 */
import { FONT_SIZES, HIGHLIGHTER_DEFAULT_COLOR, NOTE_DEFAULT_FILL, STROKE_WIDTHS } from './constants';
import { cornerRadiusValue, labelInset, takesCornerRadius } from './corners';
import {
  boundsOfPoints,
  curveControlPoint,
  curveThroughPoint,
  distanceToEllipse,
  distanceToSegment,
  ellipseLevel,
  expandRect,
  normalizeAngle,
  pointInPolygon,
  rectContainsPoint,
  rectsIntersect,
  rotatePoint,
  segmentEllipseDistance,
  segmentIntersectsRect,
  segmentsIntersect,
  unionRects,
} from './geometry';
import { labelPadding, layoutText } from './text';
import type {
  FileElement,
  GraphElement,
  HandleId,
  ImageElement,
  LineElement,
  PathElement,
  Point,
  Rect,
  SelectionFrame,
  ShapeElement,
  Style,
  TextElement,
  ToolId,
  WBElement,
} from './types';
import { storedWidths, widestFactor } from './widths';

const ID_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';

/** Random URL-safe id (crypto.getRandomValues), ~16 chars. */
export function newId(): string {
  const bytes = new Uint8Array(16);
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
  }
  let id = '';
  for (const b of bytes) id += ID_ALPHABET[b & 63];
  return id;
}

/**
 * Default `store.prefs`: stroke 'ink', fill 'transparent', strokeWidth
 * STROKE_WIDTHS[0], dash 'solid', opacity 1, fontSize FONT_SIZES[1], fontFamily 'sans',
 * textAlign 'left', arrowStart 'none', arrowEnd 'arrow'.  (Screen px units.)
 */
export function defaultPrefs(): Style {
  return {
    stroke: 'ink',
    fill: 'transparent',
    strokeWidth: STROKE_WIDTHS[0],
    dash: 'solid',
    opacity: 1,
    fontSize: FONT_SIZES[1],
    fontFamily: 'sans',
    textAlign: 'left',
    arrowStart: 'none',
    arrowEnd: 'arrow',
  };
}

/**
 * Turn prefs (screen px) into the Style (world units) for an element created
 * with `tool` at zoom `zoom`:
 *  - strokeWidth and fontSize are divided by zoom.
 *  - pen:         fill 'transparent'.
 *  - highlighter: fill 'transparent'; stroke = prefs.stroke, except 'ink' becomes
 *                 HIGHLIGHTER_DEFAULT_COLOR; strokeWidth = prefs.strokeWidth * 5 / zoom.
 *  - line:        arrowStart = arrowEnd = 'none'.
 *  - arrow:       arrowStart as in prefs; arrowEnd = prefs.arrowEnd, except 'none' becomes 'arrow'.
 *  - note:        fill = prefs.fill, except 'transparent' becomes NOTE_DEFAULT_FILL;
 *                 dash 'solid'.
 *  - text:        fill 'transparent'.
 *  - everything else: prefs as is.
 *  - cornerRadius (a share, no unit) only for rect / diamond / note.
 */
export function styleForTool(prefs: Style, zoom: number, tool: ToolId): Style {
  const z = Number.isFinite(zoom) && zoom > 0 ? zoom : 1;
  const { cornerRadius: _corners, ...rest } = prefs;
  const corners = takesCornerRadius(tool) ? cornerRadiusValue(prefs.cornerRadius) : undefined;
  const base: Style = {
    ...rest,
    strokeWidth: prefs.strokeWidth / z,
    fontSize: prefs.fontSize / z,
    ...(corners === undefined ? {} : { cornerRadius: corners }),
  };
  switch (tool) {
    case 'pen':
    case 'text':
      return { ...base, fill: 'transparent' };
    case 'pencil':
      // Only a solid line shows its widths (core/widths.ts).
      return { ...base, fill: 'transparent', dash: 'solid' };
    case 'highlighter':
      return {
        ...base,
        fill: 'transparent',
        stroke: prefs.stroke === 'ink' ? HIGHLIGHTER_DEFAULT_COLOR : prefs.stroke,
        strokeWidth: (prefs.strokeWidth * 5) / z,
      };
    case 'line':
      return { ...base, arrowStart: 'none', arrowEnd: 'none' };
    case 'arrow':
      return { ...base, arrowEnd: prefs.arrowEnd === 'none' ? 'arrow' : prefs.arrowEnd };
    case 'note':
      return { ...base, fill: prefs.fill === 'transparent' ? NOTE_DEFAULT_FILL : prefs.fill, dash: 'solid' };
    default:
      return base;
  }
}

const finite = (n: number, fallback = 0): number => (Number.isFinite(n) ? n : fallback);

/** A closed shape covering `rect` (rotation 0, empty label). */
export function createShape(type: ShapeElement['type'], rect: Rect, style: Style): ShapeElement {
  return {
    id: newId(),
    type,
    x: finite(rect.x),
    y: finite(rect.y),
    w: Math.max(0, finite(rect.w)),
    h: Math.max(0, finite(rect.h)),
    rotation: 0,
    style,
    text: '',
  };
}

/** Free text whose top-left is `pos`; w/h are measured from the text. */
export function createText(pos: Point, text: string, style: Style): TextElement {
  return relayout<TextElement>({
    id: newId(),
    type: 'text',
    x: finite(pos.x),
    y: finite(pos.y),
    w: 0,
    h: 0,
    rotation: 0,
    style,
    text,
  });
}

/** Bounding box + box-relative flat points for a list of world points (non-finite points dropped). */
function packPoints(world: readonly Point[]): { box: Rect; points: number[] } {
  const valid = world.filter((p) => Number.isFinite(p.x) && Number.isFinite(p.y));
  const box = boundsOfPoints(valid) ?? { x: 0, y: 0, w: 0, h: 0 };
  const pts = valid.length > 0 ? valid : [{ x: 0, y: 0 }];
  const points: number[] = [];
  for (const p of pts) points.push(p.x - box.x, p.y - box.y);
  return { box, points };
}

/**
 * Freehand path through WORLD points (>= 1 point; a single point renders as a dot).
 * Computes the bounding box and stores points relative to it. `widths`: one
 * factor per point (PathElement.widths); without them, or when they do not fit
 * the points, the stroke has an even width.
 */
export function createPath(worldPts: readonly Point[], style: Style, highlighter: boolean, widths?: readonly number[]): PathElement {
  const { box, points } = packPoints(worldPts);
  const fits = widths !== undefined && widths.length === worldPts.length && widths.length * 2 === points.length;
  return { id: newId(), type: 'path', ...box, rotation: 0, style, points, highlighter, ...(fits ? { widths: storedWidths(widths) } : {}) };
}

/** Line element through world points (2 = straight, 3 = curve through the middle one). */
function lineFromWorld<T extends LineElement>(el: T, pts: readonly Point[]): T {
  const { box, points } = packPoints(pts);
  return { ...el, ...box, rotation: 0, points };
}

/** Straight line/arrow between two WORLD points. */
export function createLine(start: Point, end: Point, style: Style): LineElement {
  const { box, points } = packPoints([start, end]);
  // packPoints drops non-finite points; a line always needs two.
  const pts = points.length >= 4 ? points : [points[0], points[1], points[0], points[1]];
  return { id: newId(), type: 'line', ...box, rotation: 0, style, points: pts };
}

export function createImage(assetId: string, rect: Rect, style: Style): ImageElement {
  return {
    id: newId(),
    type: 'image',
    x: finite(rect.x),
    y: finite(rect.y),
    w: Math.max(0, finite(rect.w)),
    h: Math.max(0, finite(rect.h)),
    rotation: 0,
    style,
    assetId,
  };
}

/**
 * File card with its top-left at `pos`. The card is 240 x 64 screen px at
 * `zoom` (so w = 240 / zoom, h = 64 / zoom); style.fontSize should be 14 / zoom.
 */
export function createFile(
  asset: { id: string; name: string; mime: string; size: number },
  pos: Point,
  zoom: number,
  style: Style,
): FileElement {
  const z = Number.isFinite(zoom) && zoom > 0 ? zoom : 1;
  return {
    id: newId(),
    type: 'file',
    x: finite(pos.x),
    y: finite(pos.y),
    w: 240 / z,
    h: 64 / z,
    rotation: 0,
    style,
    assetId: asset.id,
    name: asset.name,
    mime: asset.mime,
    size: Number.isFinite(asset.size) && asset.size >= 0 ? asset.size : 0,
  };
}

/** What a graph shows; see GraphElement. */
export type GraphContent = Pick<
  GraphElement,
  'title' | 'xLabel' | 'yLabel' | 'curves' | 'points' | 'params' | 'window' | 'yaw' | 'pitch'
>;

export const DEFAULT_GRAPH_YAW = -Math.PI / 4;
export const DEFAULT_GRAPH_PITCH = Math.PI / 7;

export function defaultGraphContent(): GraphContent {
  return {
    title: '',
    xLabel: 'x',
    yLabel: 'y',
    curves: [],
    points: [],
    params: [],
    window: { xMin: -10, xMax: 10, yMin: -10, yMax: 10, zMin: 0, zMax: 0 },
    yaw: DEFAULT_GRAPH_YAW,
    pitch: DEFAULT_GRAPH_PITCH,
  };
}

export function createGraph(rect: Rect, content: GraphContent, style: Style): GraphElement {
  return {
    ...content,
    id: newId(),
    type: 'graph',
    x: finite(rect.x),
    y: finite(rect.y),
    w: Math.max(0, finite(rect.w)),
    h: Math.max(0, finite(rect.h)),
    rotation: 0,
    style,
  };
}

// ---------------------------------------------------------------- queries

/** World centre of the element's box. */
export function elementCenter(el: WBElement): Point {
  return { x: el.x + el.w / 2, y: el.y + el.h / 2 };
}

/** World point -> element-local coordinates (relative to (x, y), rotation undone). */
export function toLocal(el: WBElement, world: Point): Point {
  const p = el.rotation ? rotatePoint(world, elementCenter(el), -el.rotation) : world;
  return { x: p.x - el.x, y: p.y - el.y };
}
/** Element-local point -> world. */
export function toWorld(el: WBElement, local: Point): Point {
  const p = { x: el.x + local.x, y: el.y + local.y };
  return el.rotation ? rotatePoint(p, elementCenter(el), el.rotation) : p;
}

/** The four world corners of the (rotated) box: nw, ne, se, sw. */
export function elementCorners(el: WBElement): [Point, Point, Point, Point] {
  return [
    toWorld(el, { x: 0, y: 0 }),
    toWorld(el, { x: el.w, y: 0 }),
    toWorld(el, { x: el.w, y: el.h }),
    toWorld(el, { x: 0, y: el.h }),
  ];
}

/** Axis-aligned world bounds of the rotated box (ignores stroke width). */
export function elementAABB(el: WBElement): Rect {
  if (!el.rotation) return { x: el.x, y: el.y, w: el.w, h: el.h };
  return boundsOfPoints(elementCorners(el)) ?? { x: el.x, y: el.y, w: 0, h: 0 };
}

/** Union of elementAABB; null for an empty list. */
export function elementsAABB(els: readonly WBElement[]): Rect | null {
  let r: Rect | null = null;
  for (const el of els) {
    const b = elementAABB(el);
    r = r ? unionRects(r, b) : b;
  }
  return r;
}

/** World-space points of a path or line element (rotation applied). */
export function worldPoints(el: PathElement | LineElement): Point[] {
  const out: Point[] = [];
  const pts = el.points;
  for (let i = 0; i + 1 < pts.length; i += 2) out.push(toWorld(el, { x: pts[i], y: pts[i + 1] }));
  return out;
}

/** A line's world endpoints and (if curved) its through-point. */
export function lineEnds(el: LineElement): { start: Point; end: Point; mid: Point | null } {
  const pts = worldPoints(el);
  const fallback = { x: el.x, y: el.y };
  const start = pts[0] ?? fallback;
  const end = pts[pts.length - 1] ?? start;
  const mid = pts.length >= 3 ? pts[1] : null;
  return { start, end, mid };
}

function halfStroke(el: WBElement): number {
  const sw = el.style.strokeWidth;
  return Number.isFinite(sw) && sw > 0 ? sw / 2 : 0;
}

/** How far the ink of a stroke reaches from its line at most: half the stroke width, at the widest point of a pen stroke. */
function halfInk(el: WBElement): number {
  return el.type === 'path' ? halfStroke(el) * widestFactor(el) : halfStroke(el);
}

/** Shape label overflow: the wrapped label may be taller than the shape. */
function labelOverflow(el: ShapeElement): number {
  if (el.text === '' || el.type === 'note') return 0;
  const pad = labelPadding(el.style);
  const layout = layoutText(el.text, el.style, Math.max(0, el.w - 2 * (pad + labelInset(el))), { shrink: true });
  return Math.max(0, (layout.height + 2 * pad - el.h) / 2);
}

/**
 * Conservative world bounds of everything the renderer may paint for the
 * element: elementAABB grown by half the stroke width (the widest point of a
 * path with widths), arrowheads
 * (about 4 * strokeWidth around line ends), curve bulge, the note shadow, etc.
 * Used for culling and for export auto-crop.
 */
export function renderBounds(el: WBElement): Rect {
  const hs = halfStroke(el);
  switch (el.type) {
    case 'path': {
      const b = boundsOfPoints(worldPoints(el)) ?? elementAABB(el);
      return expandRect(b, Math.max(hs, halfInk(el)));
    }
    case 'line': {
      const { start, end, mid } = lineEnds(el);
      // A quadratic Bezier lies inside the triangle of its control points.
      const pts = mid ? [start, end, curveControlPoint(start, mid, end)] : [start, end];
      const b = boundsOfPoints(pts) ?? elementAABB(el);
      const arrows = el.style.arrowStart !== 'none' || el.style.arrowEnd !== 'none';
      return expandRect(b, arrows ? hs * 10 : hs);
    }
    case 'note':
      // Soft drop shadow, proportional to the card size.
      return expandRect(elementAABB(el), hs + Math.max(el.w, el.h) * 0.08);
    case 'text':
      // Glyph overhang (italics, descenders past the line box).
      return expandRect(elementAABB(el), hs + finite(el.style.fontSize) * 0.15);
    case 'rect':
    case 'ellipse':
    case 'diamond': {
      const over = labelOverflow(el);
      const b = elementAABB(el);
      return expandRect(over > 0 ? unionRects(b, expandRect(b, over)) : b, hs);
    }
    default:
      return expandRect(elementAABB(el), hs);
  }
}

/** Union of renderBounds; null for an empty list. */
export function contentBounds(els: readonly WBElement[]): Rect | null {
  let r: Rect | null = null;
  for (const el of els) {
    const b = renderBounds(el);
    r = r ? unionRects(r, b) : b;
  }
  return r;
}

/**
 * World-space outline used for hit-testing (ellipses are hit-tested exactly
 * instead; their polygon is only an approximation).
 *  - rect/note/image/file/text: the 4 rotated corners (closed).
 *  - diamond: 4 rotated edge midpoints (closed).
 *  - ellipse: polygon approximation with `segments` points (default 64, closed).
 *  - path: its points (open).  - line: the segment, or the curve sampled into
 *    `segments` pieces (open).
 */
export function elementOutline(el: WBElement, segments = 64): { points: Point[]; closed: boolean } {
  const n = Math.max(3, Math.floor(finite(segments, 64)));
  switch (el.type) {
    case 'path':
      return { points: worldPoints(el), closed: false };
    case 'line': {
      const { start, end, mid } = lineEnds(el);
      if (!mid) return { points: [start, end], closed: false };
      const pts: Point[] = [];
      for (let i = 0; i <= n; i++) pts.push(curveThroughPoint(start, mid, end, i / n));
      return { points: pts, closed: false };
    }
    case 'diamond':
      return {
        points: [
          toWorld(el, { x: el.w / 2, y: 0 }),
          toWorld(el, { x: el.w, y: el.h / 2 }),
          toWorld(el, { x: el.w / 2, y: el.h }),
          toWorld(el, { x: 0, y: el.h / 2 }),
        ],
        closed: true,
      };
    case 'ellipse': {
      const pts: Point[] = [];
      const rx = el.w / 2;
      const ry = el.h / 2;
      for (let i = 0; i < n; i++) {
        const a = (i / n) * Math.PI * 2;
        pts.push(toWorld(el, { x: rx + rx * Math.cos(a), y: ry + ry * Math.sin(a) }));
      }
      return { points: pts, closed: true };
    }
    default:
      return { points: elementCorners(el), closed: true };
  }
}

/** Whether the inside of a closed element counts for hit-testing. */
function isSolid(el: WBElement): boolean {
  switch (el.type) {
    case 'note':
    case 'image':
    case 'file':
    case 'text':
    case 'graph':
      return true;
    case 'rect':
    case 'ellipse':
    case 'diamond':
      return el.style.fill !== 'transparent' || el.text !== '';
    default:
      return false;
  }
}

/**
 * Semi-axes of a non-degenerate ellipse plus a mapping from world points into
 * its centred, unrotated frame; null for other elements (and for zero-width or
 * zero-height ellipses, which the polygon outline handles as a segment).
 * Ellipses are hit-tested analytically: a polygon's chords would stray from
 * the drawn outline by a fixed fraction of the radius, which is many screen
 * px once zoomed in.
 */
function ellipseFrame(el: WBElement): { rx: number; ry: number; local: (world: Point) => Point } | null {
  if (el.type !== 'ellipse') return null;
  const rx = el.w / 2;
  const ry = el.h / 2;
  if (!(rx > 0 && ry > 0 && Number.isFinite(rx) && Number.isFinite(ry))) return null;
  return {
    rx,
    ry,
    local: (world) => {
      const l = toLocal(el, world);
      return { x: l.x - rx, y: l.y - ry };
    },
  };
}

function forEachEdge(outline: { points: Point[]; closed: boolean }, fn: (a: Point, b: Point) => boolean): boolean {
  const pts = outline.points;
  if (pts.length === 1) return fn(pts[0], pts[0]);
  for (let i = 0; i + 1 < pts.length; i++) if (fn(pts[i], pts[i + 1])) return true;
  if (outline.closed && pts.length > 2 && fn(pts[pts.length - 1], pts[0])) return true;
  return false;
}

/** Cheap AABB pre-check region for a point/segment query. */
function nearBounds(el: WBElement, r: number): Rect {
  return expandRect(el.type === 'path' || el.type === 'line' ? renderBounds(el) : elementAABB(el), r + halfStroke(el));
}

/**
 * Is the world point inside the element's closed outline, whether or not it
 * is filled (exact for ellipses)? Always false for paths and lines.
 */
export function elementContainsPoint(el: WBElement, world: Point): boolean {
  if (!Number.isFinite(world.x) || !Number.isFinite(world.y)) return false;
  const e = ellipseFrame(el);
  if (e) return ellipseLevel(e.local(world), e.rx, e.ry) <= 1;
  const outline = elementOutline(el);
  return outline.closed && pointInPolygon(world, outline.points);
}

/**
 * Is the world point on the element? `tolerance` is in world units (callers
 * pass px / zoom).
 *  - Closed shapes with a non-transparent fill, notes, images, files, text and
 *    shapes with a label: anywhere inside the outline counts.
 *  - Unfilled shapes: only within tolerance + strokeWidth/2 of the outline
 *    (the exact ellipse for ellipses).
 *  - Paths / lines: within tolerance + strokeWidth/2 of the stroke (times the
 *    largest of a path's widths).
 * Ignores `locked` (hitTestAll filters locked elements).
 */
export function hitTest(el: WBElement, world: Point, tolerance: number): boolean {
  if (!Number.isFinite(world.x) || !Number.isFinite(world.y)) return false;
  const tol = Math.max(0, finite(tolerance));
  if (!rectContainsPoint(nearBounds(el, tol), world)) return false;
  const reach = tol + halfInk(el);
  const e = ellipseFrame(el);
  if (e) {
    const q = e.local(world);
    if (isSolid(el) && ellipseLevel(q, e.rx, e.ry) <= 1) return true;
    return distanceToEllipse(q, e.rx, e.ry) <= reach;
  }
  const outline = elementOutline(el);
  if (outline.closed && isSolid(el) && pointInPolygon(world, outline.points)) return true;
  return forEachEdge(outline, (a, b) => distanceToSegment(world, a, b) <= reach);
}

/**
 * Topmost element (last in array order) hit by the point, or null. Locked
 * elements are invisible to the pointer and skipped unless
 * `opts.includeLocked` (the context menu uses that to offer "Unlock").
 */
export function hitTestAll(
  els: readonly WBElement[],
  world: Point,
  tolerance: number,
  opts?: { includeLocked?: boolean },
): WBElement | null {
  const includeLocked = opts?.includeLocked === true;
  for (let i = els.length - 1; i >= 0; i--) {
    const el = els[i];
    if (el.locked && !includeLocked) continue;
    if (hitTest(el, world, tolerance)) return el;
  }
  return null;
}

/**
 * True when the element's geometry intersects the world rect (marquee: touching
 * selects). Ignores `locked`; the marquee filters locked elements itself.
 */
export function elementIntersectsRect(el: WBElement, rect: Rect): boolean {
  if (!rectsIntersect(renderBounds(el), rect)) return false;
  const e = ellipseFrame(el);
  if (e) {
    const corners = [
      { x: rect.x, y: rect.y },
      { x: rect.x + rect.w, y: rect.y },
      { x: rect.x + rect.w, y: rect.y + rect.h },
      { x: rect.x, y: rect.y + rect.h },
    ].map(e.local);
    const solid = isSolid(el);
    for (let i = 0; i < 4; i++) {
      if (segmentEllipseDistance(corners[i], corners[(i + 1) % 4], e.rx, e.ry, solid) === 0) return true;
    }
    // No rect edge touches the ellipse (or, if solid, its inside): the ellipse is
    // either fully inside the rect, or (outline only) the rect is fully inside it.
    if (!pointInPolygon({ x: 0, y: 0 }, corners)) return false;
    return solid || corners.some((c) => ellipseLevel(c, e.rx, e.ry) > 1);
  }
  const outline = elementOutline(el);
  // Covers both "an edge crosses the rect" and "the shape is fully inside the rect".
  if (forEachEdge(outline, (a, b) => segmentIntersectsRect(a, b, rect))) return true;
  // No edge touches the rect: it is either fully inside the shape or fully outside.
  return outline.closed && isSolid(el) && pointInPolygon({ x: rect.x, y: rect.y }, outline.points);
}

function segmentDistance(a1: Point, a2: Point, b1: Point, b2: Point): number {
  if (segmentsIntersect(a1, a2, b1, b2)) return 0;
  return Math.min(
    distanceToSegment(a1, b1, b2),
    distanceToSegment(a2, b1, b2),
    distanceToSegment(b1, a1, a2),
    distanceToSegment(b2, a1, a2),
  );
}

/**
 * True when the swept segment a-b (world) touches the element, using the same
 * rules as hitTest. Ignores `locked` and element type: see isErasable for what
 * the eraser may remove.
 */
export function segmentHitsElement(el: WBElement, a: Point, b: Point, tolerance: number): boolean {
  if (!Number.isFinite(a.x) || !Number.isFinite(a.y) || !Number.isFinite(b.x) || !Number.isFinite(b.y)) return false;
  if (a.x === b.x && a.y === b.y) return hitTest(el, a, tolerance);
  const tol = Math.max(0, finite(tolerance));
  if (!segmentIntersectsRect(a, b, nearBounds(el, tol))) return false;
  const reach = tol + halfInk(el);
  const e = ellipseFrame(el);
  if (e) return segmentEllipseDistance(e.local(a), e.local(b), e.rx, e.ry, isSolid(el)) <= reach;
  const outline = elementOutline(el);
  if (outline.closed && isSolid(el) && (pointInPolygon(a, outline.points) || pointInPolygon(b, outline.points))) {
    return true;
  }
  return forEachEdge(outline, (p, q) => segmentDistance(a, b, p, q) <= reach);
}

/**
 * Whether the eraser may remove the element. The eraser removes DRAWN content
 * only: never uploaded content or graphs ('image' / 'file' / 'graph': delete
 * those with Select + Delete, so annotations on a photo, PDF page or graph can
 * be erased on their own) and never locked elements.
 */
export function isErasable(el: WBElement): boolean {
  return !el.locked && el.type !== 'image' && el.type !== 'file' && el.type !== 'graph';
}

// ------------------------------------------------------------- transforms

export function translateElement<T extends WBElement>(el: T, dx: number, dy: number): T {
  const ddx = finite(dx);
  const ddy = finite(dy);
  if (ddx === 0 && ddy === 0) return el;
  return { ...el, x: el.x + ddx, y: el.y + ddy };
}

/**
 * Rotate elements by `delta` radians around the world `pivot`.
 * Box-like elements and paths: centre moves around the pivot, rotation += delta.
 * Lines: points are rotated, bounding box recomputed, rotation stays 0.
 */
export function rotateElements(originals: readonly WBElement[], pivot: Point, delta: number): WBElement[] {
  if (!Number.isFinite(delta) || delta === 0 || !Number.isFinite(pivot.x) || !Number.isFinite(pivot.y)) {
    return originals.slice();
  }
  return originals.map((el): WBElement => {
    if (el.type === 'line') return lineFromWorld(el, worldPoints(el).map((p) => rotatePoint(p, pivot, delta)));
    const c = rotatePoint(elementCenter(el), pivot, delta);
    return { ...el, x: c.x - el.w / 2, y: c.y - el.h / 2, rotation: normalizeAngle(el.rotation + delta) };
  });
}

export interface ResizeOptions {
  /** Keep the frame's aspect ratio (Shift, and always for multi-selections / text / images by default). */
  readonly keepAspect: boolean;
  /** Resize symmetrically around the frame centre (Alt). */
  readonly fromCenter: boolean;
}

const HANDLE_DIRS: Partial<Record<HandleId, readonly [number, number]>> = {
  nw: [-1, -1],
  n: [0, -1],
  ne: [1, -1],
  e: [1, 0],
  se: [1, 1],
  s: [0, 1],
  sw: [-1, 1],
  w: [-1, 0],
};

/** Local direction of a resize handle (-1/0/1 per axis), or null for non-resize handles. */
export function handleDirection(handle: HandleId): readonly [number, number] | null {
  return HANDLE_DIRS[handle] ?? null;
}

const sgn = (n: number): number => (n < 0 ? -1 : 1);

/**
 * Resize by dragging a frame handle ('nw' | 'n' | ... | 'w') to the world
 * `pointer` position. `originals` and `frame` are the state at drag start.
 * The handle opposite the dragged one stays fixed (or the centre if fromCenter).
 * Dragging past the anchor flips the content.
 *
 * Single element: `frame` is its own oriented box; the resize happens in the
 * element's rotated frame so a rotated rect stays a rect.
 *   - rect/ellipse/diamond/note/image/file: box changes.
 *   - text: uniform scale only; fontSize scales with it; w/h are re-measured.
 *   - path/line: points are scaled with the box (a path's widths are factors: unchanged).
 * Multiple elements: frame.rotation is 0 and the scale is always uniform
 * (keepAspect forced); every element's position, size, points, strokeWidth and
 * fontSize scale by the same factor about the anchor.
 *
 * Returns the resized elements in the same order as `originals`, plus the new frame.
 */
export function resizeElements(
  originals: readonly WBElement[],
  frame: SelectionFrame,
  handle: HandleId,
  pointer: Point,
  opts: ResizeOptions,
): { elements: WBElement[]; frame: SelectionFrame } {
  const dir = handleDirection(handle);
  const unchanged = { elements: originals.slice(), frame };
  if (!dir || originals.length === 0 || !Number.isFinite(pointer.x) || !Number.isFinite(pointer.y)) return unchanged;
  const [hx, hy] = dir;
  const fc = { x: frame.cx, y: frame.cy };
  const rot = frame.rotation;
  const hw = frame.w / 2;
  const hh = frame.h / 2;

  // Everything below is in frame-local coordinates relative to the frame centre.
  const lp = rotatePoint(pointer, fc, -rot);
  const px = lp.x - fc.x;
  const py = lp.y - fc.y;
  const ax = opts.fromCenter ? 0 : -hx * hw;
  const ay = opts.fromCenter ? 0 : -hy * hh;

  // Per-axis scale about the anchor. A zero-extent axis cannot be scaled: keep it (s = 1).
  const axisScale = (h: number, half: number, a: number, p: number): number | null => {
    if (h === 0) return null;
    const orig = h * half - a;
    if (orig === 0) return null;
    const s = (p - a) / orig;
    return Number.isFinite(s) ? s : null;
  };
  const rawX = axisScale(hx, hw, ax, px);
  const rawY = axisScale(hy, hh, ay, py);

  const single = originals.length === 1 ? originals[0] : null;
  const uniform = !single || single.type === 'text' || opts.keepAspect;
  let sx = rawX ?? 1;
  let sy = rawY ?? 1;
  if (uniform) {
    let m: number;
    if (rawX !== null && rawY !== null) m = Math.max(Math.abs(rawX), Math.abs(rawY));
    else if (rawX !== null) m = Math.abs(rawX);
    else if (rawY !== null) m = Math.abs(rawY);
    else m = 1;
    // Each dragged axis keeps its own sign (flip); an undragged axis scales about its centre.
    sx = hx !== 0 && rawX !== null ? sgn(rawX) * m : m;
    sy = hy !== 0 && rawY !== null ? sgn(rawY) * m : m;
  }

  // New frame box (local, relative to the old centre).
  const x1 = ax + sx * (-hw - ax);
  const x2 = ax + sx * (hw - ax);
  const y1 = ay + sy * (-hh - ay);
  const y2 = ay + sy * (hh - ay);
  const minX = Math.min(x1, x2);
  const minY = Math.min(y1, y2);
  const newW = Math.abs(x2 - x1);
  const newH = Math.abs(y2 - y1);
  const localToWorld = (x: number, y: number): Point => rotatePoint({ x: fc.x + x, y: fc.y + y }, fc, rot);
  const newCenter = localToWorld(minX + newW / 2, minY + newH / 2);
  const newFrame: SelectionFrame = { cx: newCenter.x, cy: newCenter.y, w: newW, h: newH, rotation: rot };

  if (single && single.type === 'text') {
    const m = Math.abs(sx);
    const scaled = relayout<TextElement>({
      ...single,
      style: scaleStyle(single.style, m),
    });
    // Keep the anchor at the same relative spot of the re-measured box (text is never mirrored).
    const fx = opts.fromCenter || hx === 0 ? 0.5 : (1 - hx * sgn(sx)) / 2;
    const fy = opts.fromCenter || hy === 0 ? 0.5 : (1 - hy * sgn(sy)) / 2;
    const cxL = ax - fx * scaled.w + scaled.w / 2;
    const cyL = ay - fy * scaled.h + scaled.h / 2;
    const c = localToWorld(cxL, cyL);
    const el: TextElement = { ...scaled, x: c.x - scaled.w / 2, y: c.y - scaled.h / 2, rotation: single.rotation };
    return { elements: [el], frame: { cx: c.x, cy: c.y, w: el.w, h: el.h, rotation: rot } };
  }

  if (single) {
    // The element's own box is the frame; map its local points straight through.
    const dc = rotatePoint(elementCenter(single), fc, -rot);
    const offX = dc.x - fc.x - single.w / 2;
    const offY = dc.y - fc.y - single.h / 2;
    const base = { ...single, x: newCenter.x - newW / 2, y: newCenter.y - newH / 2, w: newW, h: newH };
    let el: WBElement;
    if (single.type === 'path' || single.type === 'line') {
      const pts = single.points.slice();
      for (let i = 0; i + 1 < pts.length; i += 2) {
        pts[i] = ax + sx * (offX + pts[i] - ax) - minX;
        pts[i + 1] = ay + sy * (offY + pts[i + 1] - ay) - minY;
      }
      el = { ...(base as PathElement | LineElement), points: pts };
    } else {
      el = base as WBElement;
    }
    return { elements: [relayout(el)], frame: newFrame };
  }

  // Multi-selection: uniform |s| (sx and sy may differ only in sign).
  const m = Math.abs(sx);
  const flipX = sx < 0;
  const flipY = sy < 0;
  const oneFlip = flipX !== flipY;
  const elements = originals.map((orig): WBElement => {
    if (orig.type === 'line') {
      const pts = worldPoints(orig).map((p) => {
        const q = rotatePoint(p, fc, -rot);
        return localToWorld(ax + sx * (q.x - fc.x - ax), ay + sy * (q.y - fc.y - ay));
      });
      return lineFromWorld({ ...orig, style: scaleStyle(orig.style, m) }, pts);
    }
    const q = rotatePoint(elementCenter(orig), fc, -rot);
    const c = localToWorld(ax + sx * (q.x - fc.x - ax), ay + sy * (q.y - fc.y - ay));
    const w = orig.w * m;
    const h = orig.h * m;
    // Mirroring a rotated box: reflect its rotation relative to the frame (2*rot - r).
    // A double flip is a half turn, absorbed by mirroring the local points both ways.
    const rotation = oneFlip ? normalizeAngle(2 * rot - orig.rotation) : orig.rotation;
    const moved = { ...orig, x: c.x - w / 2, y: c.y - h / 2, w, h, rotation, style: scaleStyle(orig.style, m) };
    if (orig.type === 'path') {
      // Express the frame flip in the path's own axes: rotated by (r - rot) relative to the frame.
      const pts = orig.points.slice();
      const relRot = orig.rotation - rot;
      for (let i = 0; i + 1 < pts.length; i += 2) {
        let lx = pts[i] - orig.w / 2;
        let ly = pts[i + 1] - orig.h / 2;
        if (flipX || flipY) {
          // Rotate into frame axes, mirror, rotate back with the reflected rotation.
          const fp = rotatePoint({ x: lx, y: ly }, { x: 0, y: 0 }, relRot);
          const mp = { x: flipX ? -fp.x : fp.x, y: flipY ? -fp.y : fp.y };
          const back = rotatePoint(mp, { x: 0, y: 0 }, -(rotation - rot));
          lx = back.x;
          ly = back.y;
        }
        pts[i] = lx * m + w / 2;
        pts[i + 1] = ly * m + h / 2;
      }
      return { ...(moved as PathElement), points: pts };
    }
    return relayout(moved as WBElement);
  });
  return { elements, frame: newFrame };
}

function scaleStyle(style: Style, m: number): Style {
  return { ...style, strokeWidth: style.strokeWidth * m, fontSize: style.fontSize * m };
}

/**
 * Move one end ('start' | 'end') or the bend point ('mid') of a line to a
 * world position. Dragging 'mid' on a straight line turns it into a curve;
 * if the mid point ends up (nearly) on the straight chord -- within
 * `straightenTolerance` world units -- the line becomes straight again.
 * Recomputes the bounding box.
 */
export function moveLinePoint(
  el: LineElement,
  which: 'start' | 'end' | 'mid',
  world: Point,
  straightenTolerance: number,
): LineElement {
  if (!Number.isFinite(world.x) || !Number.isFinite(world.y)) return el;
  const { start, end, mid } = lineEnds(el);
  if (which === 'start') return lineFromWorld(el, mid ? [world, mid, end] : [world, end]);
  if (which === 'end') return lineFromWorld(el, mid ? [start, mid, world] : [start, world]);
  const tol = Math.max(0, finite(straightenTolerance));
  if (distanceToSegment(world, start, end) <= tol) return lineFromWorld(el, [start, end]);
  return lineFromWorld(el, [start, world, end]);
}

/** Keep the world position of the unrotated box's top-left corner while w/h change. */
function resizeKeepingTopLeft<T extends WBElement>(el: T, w: number, h: number): T {
  if (w === el.w && h === el.h) return el;
  if (!el.rotation) return { ...el, w, h };
  const tl = toWorld(el, { x: 0, y: 0 });
  // New centre = top-left + rotated half-size vector.
  const c = rotatePoint({ x: tl.x + w / 2, y: tl.y + h / 2 }, tl, el.rotation);
  return { ...el, w, h, x: c.x - w / 2, y: c.y - h / 2 };
}

/**
 * Recompute derived size after text or font changes:
 *  - text: w/h = layout size; the world position of the box's top-left corner
 *    (after rotation) stays put, so rotated text does not drift as it grows.
 *  - note: h grows (never shrinks below its current h) to fit the wrapped label + padding.
 *  - others: returned unchanged.
 */
export function relayout<T extends WBElement>(el: T): T {
  if (el.type === 'text') {
    const layout = layoutText(el.text, el.style, null);
    return resizeKeepingTopLeft(el, layout.width, layout.height);
  }
  if (el.type === 'note') {
    if (el.text === '') return el;
    const pad = labelPadding(el.style);
    // Rounded corners narrow the label (labelInset), and growing taller can round them more: a few rounds settle it.
    let cur: T = el;
    for (let round = 0; round < 4; round++) {
      const layout = layoutText(el.text, el.style, Math.max(0, cur.w - 2 * (pad + labelInset(cur))), { shrink: true });
      const needed = layout.height + 2 * pad;
      if (!(needed > cur.h)) break;
      cur = resizeKeepingTopLeft(cur, cur.w, needed);
      if (el.style.cornerRadius === undefined) break;
    }
    return cur;
  }
  return el;
}

/** The element without its `locked` flag (absent = not locked). */
export function withoutLock<T extends WBElement>(el: T): T {
  if (!('locked' in el)) return el;
  const { locked: _dropped, ...rest } = el;
  return rest as T;
}

/**
 * Copies of several elements (cloneElement each) that keep their grouping: a
 * group is copied as a new group, never joined to the original one.
 */
export function cloneElements<T extends WBElement>(els: readonly T[], dx: number, dy: number): T[] {
  const groups = new Map<string, string>();
  return els.map((el) => {
    const copy = cloneElement(el, dx, dy);
    if (el.group === undefined) return copy;
    let id = groups.get(el.group);
    if (id === undefined) groups.set(el.group, (id = newId()));
    return { ...copy, group: id };
  });
}

/** Deep-enough copy with a fresh id, moved by (dx, dy). Copies are never locked. */
export function cloneElement<T extends WBElement>(el: T, dx: number, dy: number): T {
  const copy: T = withoutLock({ ...el, id: newId(), x: el.x + finite(dx), y: el.y + finite(dy) });
  if (copy.type === 'path' || copy.type === 'line') return { ...copy, points: copy.points.slice() };
  return copy;
}

