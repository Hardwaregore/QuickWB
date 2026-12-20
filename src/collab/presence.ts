/**
 * Live presence on a shared board: the other people's pointers and selections
 * drawn over the canvas, and this person's pointer and selection reported to
 * the room.
 *
 * Drawing is a DOM / SVG layer placed right above the board canvas (below the
 * UI chrome), aria-hidden and transparent to the pointer. Positions are kept
 * in world coordinates and turned into screen positions every frame, so a
 * pointer stays on the spot it points at while the local user pans and zooms.
 * One requestAnimationFrame loop runs while something moves (a pointer gliding
 * between two updates, a camera change, an element moving under a selection)
 * and sleeps otherwise; a single timer wakes it for the next fade. The loop
 * only writes (transforms, class names, path data); it never reads layout.
 *
 * Updates arrive at most every LIVE_PRESENCE_MS. A pointer glides from where
 * it is drawn to the newest position over the time the last update took
 * (capped at MAX_GLIDE_MS), so motion is continuous and never more than one
 * update behind. With reduced motion it jumps.
 *
 * The pure pieces (motion, placement, outlines, throttling) are exported for
 * tests; mountPresence wires them to the page.
 */
import './presence.css';
import { LIVE_MAX_SELECTION, LIVE_PRESENCE_MS, type LivePeer } from '../../server/protocol-live';
import type { App } from '../app';
import type { Camera, Point, Viewport, WBElement } from '../core/types';
import { h } from '../ui/dom';
import { LIVE_PRESENCE_SEND_MS } from './livesync';

// ------------------------------------------------------------------ the source

/** One other person in the room, as the engine reports them (LiveSync's LivePeerState). */
export interface PresencePeer {
  readonly info: LivePeer;
  /** World coordinates of their pointer, or null when it is off the board. */
  readonly cursor: readonly [number, number] | null;
  readonly selection: readonly string[];
}

/** The events presence listens to: 'peers' (somebody joined or left) and 'presence' (`peer` moved or selected). */
export interface PresenceEvent {
  readonly type: string;
  readonly peer?: string;
}

/** What presence needs of the live engine (src/collab/livesync.ts LiveSync fits). */
export interface PresenceSource {
  /** Everyone else in the room, by peer id. */
  readonly peers: ReadonlyMap<string, PresencePeer>;
  /** This tab as the room sees it (null before the first hello). */
  readonly you: LivePeer | null;
  subscribe(listener: (event: PresenceEvent) => void): () => void;
  setPresence(cursor: readonly [number, number] | null, selection: readonly string[]): void;
}

// ------------------------------------------------------------------ tuning

/** The name tag beside a pointer fades after this long without movement. */
export const TAG_FADE_MS = 3000;
/** A pointer that has not moved for this long is no longer drawn. */
export const IDLE_MS = 60_000;
/** Longest glide between two updates (keeps a pointer at most this far behind). */
export const MAX_GLIDE_MS = 120;
/** Outline distance from an element's box (screen px). */
export const SELECTION_PAD_PX = 3;
/** Distance of the off-screen marker from the edge of the board (screen px). */
export const EDGE_INSET_PX = 10;
/** Room above the outline the name label needs (screen px). */
const LABEL_ROOM_PX = 22;
const FALLBACK_COLOR = '#5b5bd6';

// ------------------------------------------------------------------ pure helpers

/** What to call a person: the name the room gives, or "Guest". */
export function peerName(info: Pick<LivePeer, 'name'>): string {
  const name = typeof info.name === 'string' ? info.name.trim() : '';
  return name || 'Guest';
}

/** The person's colour when it is a valid #rrggbb, else a neutral one. */
export function peerColor(info: Pick<LivePeer, 'color'>): string {
  return typeof info.color === 'string' && /^#[0-9a-f]{6}$/i.test(info.color) ? info.color : FALLBACK_COLOR;
}

function channel(v: number): number {
  const c = v / 255;
  return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
}

/** WCAG relative luminance of #rrggbb (0 = black, 1 = white). */
export function luminance(color: string): number {
  const m = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(color);
  if (!m) return 0;
  return 0.2126 * channel(parseInt(m[1], 16)) + 0.7152 * channel(parseInt(m[2], 16)) + 0.0722 * channel(parseInt(m[3], 16));
}

const DARK_INK = '#111114';
const DARK_INK_L = luminance(DARK_INK);

/** Text colour for a label filled with `color`: white or near-black, whichever reads better. */
export function inkOn(color: string): '#ffffff' | typeof DARK_INK {
  const l = luminance(color);
  const white = 1.05 / (l + 0.05);
  const dark = (l + 0.05) / (DARK_INK_L + 0.05);
  // A small bias towards white: on saturated mid tones it reads as well and looks calmer.
  return white * 1.15 >= dark ? '#ffffff' : DARK_INK;
}

/** A cursor from the wire as a point, or null (absent, malformed or not finite). */
export function cursorPoint(c: unknown): Point | null {
  if (!Array.isArray(c) || c.length !== 2) return null;
  const [x, y] = c as unknown[];
  return typeof x === 'number' && typeof y === 'number' && Number.isFinite(x) && Number.isFinite(y) ? { x, y } : null;
}

/**
 * A world position rounded to half a screen pixel at zoom `z`, so equal
 * positions compare equal and the messages stay short at any zoom.
 */
export function roundWorld(p: Point, z: number): [number, number] {
  const q = Number.isFinite(z) && z > 0 ? 2 * z : 2;
  const r = (v: number): number => {
    const out = Math.round(v * q) / q;
    return Number.isFinite(out) ? out : v;
  };
  return [r(p.x), r(p.y)];
}

/**
 * Where a remote pointer is drawn: from its last drawn spot towards the newest
 * position the room reported, gliding over the time the last update took.
 */
export class CursorMotion {
  private from: Point | null = null;
  private to: Point | null = null;
  private start = 0;
  private duration = 0;
  private changedAt = -Infinity;
  private movedAt = -Infinity;

  /** `smooth` false (reduced motion): jump. */
  update(target: Point | null, now: number, smooth = true): void {
    if (!target) {
      this.from = null;
      this.to = null;
      return;
    }
    const prev = this.to;
    if (!prev) {
      // Appearing (first time, or back on the board): no glide from a stale spot.
      this.from = target;
      this.to = target;
      this.duration = 0;
      this.start = now;
      this.changedAt = now;
      this.movedAt = now;
      return;
    }
    if (prev.x === target.x && prev.y === target.y) return;
    const gap = now - this.changedAt;
    this.from = this.position(now) ?? target;
    this.to = target;
    this.start = now;
    // After a pause the gap says nothing about the pace: assume the room's.
    this.duration = smooth ? Math.max(0, Math.min(MAX_GLIDE_MS, gap > MAX_GLIDE_MS ? LIVE_PRESENCE_MS : gap)) : 0;
    this.changedAt = now;
    this.movedAt = now;
  }

  /** The drawn position, or null when the pointer is off the board. */
  position(now: number): Point | null {
    const to = this.to;
    const from = this.from;
    if (!to || !from) return null;
    if (this.duration <= 0 || now >= this.start + this.duration) return to;
    const k = Math.max(0, (now - this.start) / this.duration);
    return { x: from.x + (to.x - from.x) * k, y: from.y + (to.y - from.y) * k };
  }

  /** The newest reported position. */
  get target(): Point | null {
    return this.to;
  }

  /** True while the pointer is still gliding towards its target. */
  moving(now: number): boolean {
    return this.to !== null && this.duration > 0 && now < this.start + this.duration;
  }

  /** When the pointer last moved (or appeared). */
  get lastMoved(): number {
    return this.movedAt;
  }
}

/** Where a pointer at a world point goes on screen: inside the board, or as a marker on its edge. */
export type CursorPlacement =
  | { readonly kind: 'in'; readonly x: number; readonly y: number }
  | { readonly kind: 'edge'; readonly x: number; readonly y: number };

/** The point on the board's edge (inset by `inset`) in the direction of screen point `p`. */
export function edgePoint(p: Point, vp: Viewport, inset = EDGE_INSET_PX): Point {
  const cx = vp.w / 2;
  const cy = vp.h / 2;
  const hx = Math.max(0, cx - inset);
  const hy = Math.max(0, cy - inset);
  const dx = p.x - cx;
  const dy = p.y - cy;
  if (dx === 0 && dy === 0) return { x: cx, y: cy };
  const t = Math.min(dx === 0 ? Infinity : hx / Math.abs(dx), dy === 0 ? Infinity : hy / Math.abs(dy));
  return { x: cx + dx * Math.min(1, t), y: cy + dy * Math.min(1, t) };
}

/** Screen placement of a world point; null when the board has no size or the point is not finite. */
export function placeCursor(world: Point, camera: Camera, vp: Viewport, inset = EDGE_INSET_PX): CursorPlacement | null {
  if (!(vp.w > 0) || !(vp.h > 0)) return null;
  const x = (world.x - camera.x) * camera.z;
  const y = (world.y - camera.y) * camera.z;
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
  if (x >= 0 && y >= 0 && x <= vp.w && y <= vp.h) return { kind: 'in', x, y };
  const e = edgePoint({ x, y }, vp, inset);
  return { kind: 'edge', x: e.x, y: e.y };
}

/** Screen corners (nw, ne, se, sw) of an element's rotated box grown by `padPx` screen px. */
export function outlineCorners(el: Pick<WBElement, 'x' | 'y' | 'w' | 'h' | 'rotation'>, camera: Camera, padPx: number): Point[] {
  const z = camera.z;
  const cx = (el.x + el.w / 2 - camera.x) * z;
  const cy = (el.y + el.h / 2 - camera.y) * z;
  const hw = Math.max(0, el.w) * z / 2 + padPx;
  const hh = Math.max(0, el.h) * z / 2 + padPx;
  const a = el.rotation || 0;
  const cos = Math.cos(a);
  const sin = Math.sin(a);
  const at = (dx: number, dy: number): Point => ({ x: cx + dx * cos - dy * sin, y: cy + dx * sin + dy * cos });
  return [at(-hw, -hh), at(hw, -hh), at(hw, hh), at(-hw, hh)];
}

export interface SelectionShape {
  /** SVG path data of every drawn outline ('' = nothing on screen). */
  readonly d: string;
  /** Where a name label goes (the top-left corner of the topmost outline, kept on the board), or null. */
  readonly anchor: Point | null;
  /** How many outlines were drawn. */
  readonly count: number;
}

const f1 = (v: number): string => (Math.round(v * 10) / 10).toString();

/**
 * Outlines of the elements with these ids that exist and are on screen.
 * Elements that no longer exist are skipped.
 */
export function selectionShape(
  ids: readonly string[],
  getElement: (id: string) => WBElement | undefined,
  camera: Camera,
  vp: Viewport,
  padPx = SELECTION_PAD_PX,
): SelectionShape {
  let d = '';
  let count = 0;
  let minX = Infinity;
  let minY = Infinity;
  const margin = 4;
  for (const id of ids) {
    const el = getElement(id);
    if (!el) continue;
    const c = outlineCorners(el, camera, padPx);
    let x0 = Infinity;
    let y0 = Infinity;
    let x1 = -Infinity;
    let y1 = -Infinity;
    for (const p of c) {
      if (p.x < x0) x0 = p.x;
      if (p.y < y0) y0 = p.y;
      if (p.x > x1) x1 = p.x;
      if (p.y > y1) y1 = p.y;
    }
    if (!Number.isFinite(x0) || !Number.isFinite(y0) || !Number.isFinite(x1) || !Number.isFinite(y1)) continue;
    if (x1 < -margin || y1 < -margin || x0 > vp.w + margin || y0 > vp.h + margin) continue;
    // Absurd zooms make huge numbers: an outline far bigger than the board is clipped to a frame around it.
    const big = Math.max(vp.w, vp.h) * 4 + 1000;
    if (x0 < -big || y0 < -big || x1 > big || y1 > big) {
      const bx0 = Math.max(x0, -margin);
      const by0 = Math.max(y0, -margin);
      const bx1 = Math.min(x1, vp.w + margin);
      const by1 = Math.min(y1, vp.h + margin);
      if (el.rotation) {
        // A huge rotated box seen from inside: nothing sensible to outline.
        continue;
      }
      d += `M${f1(bx0)} ${f1(by0)}H${f1(bx1)}V${f1(by1)}H${f1(bx0)}Z`;
    } else {
      d += `M${f1(c[0].x)} ${f1(c[0].y)}L${f1(c[1].x)} ${f1(c[1].y)}L${f1(c[2].x)} ${f1(c[2].y)}L${f1(c[3].x)} ${f1(c[3].y)}Z`;
    }
    count++;
    // The label goes on the topmost outline (the leftmost of equals), not in the air between several.
    if (y0 < minY || (y0 === minY && x0 < minX)) {
      minY = y0;
      minX = x0;
    }
  }
  if (count === 0) return { d: '', anchor: null, count: 0 };
  const anchor = {
    x: Math.max(4, Math.min(minX, vp.w - 60)),
    y: Math.max(LABEL_ROOM_PX, Math.min(minY, vp.h - 4)),
  };
  return { d, anchor, count };
}

export interface ReporterClock {
  now(): number;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

const DEFAULT_CLOCK: ReporterClock = {
  now: () => (typeof performance !== 'undefined' ? performance.now() : Date.now()),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
};

/**
 * Passes this person's pointer and selection on, at most once every
 * `interval` ms (the engine's pace; the last change always goes out) and
 * only when something changed. Selections are capped at LIVE_MAX_SELECTION.
 */
export class PresenceReporter {
  private wanted: { cursor: readonly [number, number] | null; selection: readonly string[] } | null = null;
  private sentCursor: readonly [number, number] | null | undefined = undefined;
  private sentSelection: readonly string[] | undefined = undefined;
  private sentAt = -Infinity;
  private timer: unknown = null;
  private disposed = false;

  constructor(
    private readonly send: (cursor: readonly [number, number] | null, selection: readonly string[]) => void,
    private readonly interval = LIVE_PRESENCE_SEND_MS,
    private readonly clock: ReporterClock = DEFAULT_CLOCK,
  ) {}

  update(cursor: readonly [number, number] | null, selection: readonly string[]): void {
    if (this.disposed) return;
    this.wanted = { cursor, selection: selection.length > LIVE_MAX_SELECTION ? selection.slice(0, LIVE_MAX_SELECTION) : selection };
    if (this.timer !== null) return;
    const wait = this.sentAt + this.interval - this.clock.now();
    if (wait <= 0) this.flush();
    else this.timer = this.clock.setTimeout(() => {
      this.timer = null;
      this.flush();
    }, wait);
  }

  /** Stops the timer; nothing is sent afterwards. */
  dispose(): void {
    this.disposed = true;
    if (this.timer !== null) this.clock.clearTimeout(this.timer);
    this.timer = null;
  }

  private flush(): void {
    const w = this.wanted;
    if (!w || this.disposed) return;
    const sameCursor =
      this.sentCursor !== undefined &&
      (w.cursor === null ? this.sentCursor === null : this.sentCursor !== null && this.sentCursor[0] === w.cursor[0] && this.sentCursor[1] === w.cursor[1]);
    const sameSelection = this.sentSelection !== undefined && sameIds(this.sentSelection, w.selection);
    if (sameCursor && sameSelection) return;
    this.sentCursor = w.cursor;
    this.sentSelection = w.selection;
    this.sentAt = this.clock.now();
    this.send(w.cursor, w.selection);
  }
}

export function sameIds(a: readonly string[], b: readonly string[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

// ------------------------------------------------------------------ the layer

export interface PresenceOptions {
  /** The board canvas (default: canvas#board). The layer goes right after it, covering the same box. */
  readonly canvas?: HTMLCanvasElement;
  /** Report this person's pointer and selection with sync.setPresence (default true). */
  readonly report?: boolean;
  /** Override prefers-reduced-motion (tests, harnesses). */
  readonly reducedMotion?: boolean;
}

type PresenceStore = Pick<App['store'], 'camera' | 'viewport' | 'selection' | 'getElement' | 'subscribe'>;

const SVG_NS = 'http://www.w3.org/2000/svg';

function svg<K extends keyof SVGElementTagNameMap>(tag: K, attrs: Record<string, string> = {}): SVGElementTagNameMap[K] {
  const el = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
  return el;
}

/** The classic pointer, tip at (2, 2) of an 18 x 22 box. */
const ARROW = 'M2 2L2 17.6L6.3 13.6L9.2 20L12.3 18.6L9.5 12.4L15.4 12.4Z';

interface Track {
  info: LivePeer;
  readonly motion: CursorMotion;
  selection: readonly string[];
  readonly cursor: HTMLElement;
  readonly tag: HTMLElement;
  readonly edge: HTMLElement;
  readonly label: HTMLElement;
  readonly labelText: HTMLElement;
  readonly group: SVGGElement;
  readonly halo: SVGPathElement;
  readonly line: SVGPathElement;
  // What was last written, so a frame only touches what changed.
  cursorOn: boolean;
  stillOn: boolean;
  edgeOn: boolean;
  labelOn: boolean;
  cx: number;
  cy: number;
  ex: number;
  ey: number;
  lx: number;
  ly: number;
  d: string;
  anchor: Point | null;
}

/** Draws the other people's cursors and selections over the board and reports the local cursor and selection. Returns dispose. */
export function mountPresence(app: { readonly store: PresenceStore }, sync: PresenceSource, options: PresenceOptions = {}): () => void {
  const store = app.store;
  const canvas = options.canvas ?? document.querySelector<HTMLCanvasElement>('canvas#board');
  if (!canvas || !canvas.parentElement) return () => {};

  const root = h('div', { class: 'qwb-presence', 'aria-hidden': 'true' });
  const sel = svg('svg', { class: 'qwb-presence-sel', width: '0', height: '0' });
  const layer = h('div', { class: 'qwb-presence-layer' });
  root.append(sel, layer);
  canvas.after(root);

  const motionQuery = typeof matchMedia === 'function' ? matchMedia('(prefers-reduced-motion: reduce)') : null;
  let reduced = options.reducedMotion ?? motionQuery?.matches ?? false;
  const onMotion = (): void => {
    if (options.reducedMotion !== undefined) return;
    reduced = motionQuery?.matches ?? false;
    root.classList.toggle('reduced', reduced);
  };
  root.classList.toggle('reduced', reduced);
  motionQuery?.addEventListener('change', onMotion);

  const tracks = new Map<string, Track>();
  let raf = 0;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let timerAt = Infinity;
  let selDirty = true;
  let svgW = -1;
  let svgH = -1;
  let disposed = false;
  const now = (): number => performance.now();

  const wake = (): void => {
    if (raf === 0 && !disposed) raf = requestAnimationFrame(frame);
  };

  const makeTrack = (info: LivePeer): Track => {
    const tagText = h('span', { class: 'qwb-cursor-name' });
    const tag = h('span', { class: 'qwb-cursor-tag' }, tagText);
    const arrow = svg('svg', { class: 'qwb-cursor-arrow', width: '18', height: '22', viewBox: '0 0 18 22' });
    arrow.append(svg('path', { class: 'edge', d: ARROW }), svg('path', { class: 'fill', d: ARROW }));
    const cursor = h('div', { class: 'qwb-cursor' }, arrow, tag);
    const edge = h('div', { class: 'qwb-cursor-edge' });
    const labelText = h('span', { class: 'qwb-cursor-tag qwb-presence-label-tag' });
    const label = h('div', { class: 'qwb-presence-label' }, labelText);
    const group = svg('g');
    const halo = svg('path', { class: 'halo' });
    const line = svg('path', { class: 'line' });
    group.append(halo, line);
    sel.append(group);
    layer.append(cursor, edge, label);
    const t: Track = {
      info,
      motion: new CursorMotion(),
      selection: [],
      cursor,
      tag,
      edge,
      label,
      labelText,
      group,
      halo,
      line,
      cursorOn: false,
      stillOn: false,
      edgeOn: false,
      labelOn: false,
      cx: NaN,
      cy: NaN,
      ex: NaN,
      ey: NaN,
      lx: NaN,
      ly: NaN,
      d: '',
      anchor: null,
    };
    paint(t, info);
    return t;
  };

  const paint = (t: Track, info: LivePeer): void => {
    t.info = info;
    const color = peerColor(info);
    const ink = inkOn(color);
    for (const el of [t.cursor, t.edge, t.label]) {
      el.style.setProperty('--peer', color);
      el.style.setProperty('--peer-ink', ink);
    }
    t.line.setAttribute('stroke', color);
    const name = peerName(info);
    (t.tag.firstChild as HTMLElement).textContent = name;
    t.labelText.textContent = name;
  };

  const removeTrack = (id: string, t: Track): void => {
    t.cursor.remove();
    t.edge.remove();
    t.label.remove();
    t.group.remove();
    tracks.delete(id);
  };

  const adopt = (id: string, p: PresencePeer, at: number): void => {
    let t = tracks.get(id);
    if (!t) {
      t = makeTrack(p.info);
      tracks.set(id, t);
    } else if (t.info !== p.info) {
      paint(t, p.info);
    }
    t.motion.update(cursorPoint(p.cursor), at, !reduced);
    const s = Array.isArray(p.selection) ? p.selection : [];
    if (!sameIds(s, t.selection)) {
      t.selection = s;
      selDirty = true;
    }
  };

  const syncPeers = (): void => {
    const at = now();
    for (const [id, t] of tracks) if (!sync.peers.has(id)) removeTrack(id, t);
    for (const [id, p] of sync.peers) adopt(id, p, at);
    selDirty = true;
    wake();
  };

  const unsubscribeSync = sync.subscribe((e) => {
    if (disposed) return;
    if (e.type === 'peers') syncPeers();
    else if (e.type === 'presence' && typeof e.peer === 'string') {
      const p = sync.peers.get(e.peer);
      if (!p) return;
      adopt(e.peer, p, now());
      wake();
    }
  });

  const unsubscribeStore = store.subscribe((kinds) => {
    if (disposed) return;
    if (kinds.has('camera') || kinds.has('viewport')) {
      selDirty = true;
      wake();
      if (reporting) report();
    } else if (kinds.has('elements')) {
      for (const t of tracks.values()) {
        if (t.selection.length > 0) {
          selDirty = true;
          wake();
          break;
        }
      }
    }
    if (kinds.has('selection') && reporting) {
      selection = selectedIds();
      report();
    }
  });

  const setTimer = (at: number, t0: number): void => {
    if (at === timerAt) return;
    if (timer !== null) clearTimeout(timer);
    timer = null;
    timerAt = at;
    if (!Number.isFinite(at)) return;
    timer = setTimeout(() => {
      timer = null;
      timerAt = Infinity;
      wake();
    }, Math.max(0, at - t0) + 16);
  };

  function frame(): void {
    raf = 0;
    if (disposed) return;
    const t0 = now();
    const cam = store.camera;
    const vp = store.viewport;
    const dpr = typeof devicePixelRatio === 'number' && devicePixelRatio > 0 ? devicePixelRatio : 1;
    const snap = (v: number): number => Math.round(v * dpr) / dpr;
    let animating = false;
    let next = Infinity;

    if (vp.w !== svgW || vp.h !== svgH) {
      svgW = vp.w;
      svgH = vp.h;
      sel.setAttribute('width', String(vp.w));
      sel.setAttribute('height', String(vp.h));
      sel.setAttribute('viewBox', `0 0 ${vp.w} ${vp.h}`);
    }

    if (selDirty) {
      selDirty = false;
      for (const t of tracks.values()) {
        const shape = t.selection.length > 0 ? selectionShape(t.selection, (id) => store.getElement(id), cam, vp) : null;
        const d = shape?.d ?? '';
        if (d !== t.d) {
          t.d = d;
          if (d) {
            t.halo.setAttribute('d', d);
            t.line.setAttribute('d', d);
          } else {
            t.halo.removeAttribute('d');
            t.line.removeAttribute('d');
          }
        }
        t.anchor = shape?.anchor ?? null;
      }
    }

    for (const t of tracks.values()) {
      const m = t.motion;
      const pos = m.position(t0);
      const quiet = t0 - m.lastMoved;
      const idle = quiet >= IDLE_MS;
      const place = pos && !idle ? placeCursor(pos, cam, vp) : null;
      if (m.moving(t0)) animating = true;
      if (pos && !idle) next = Math.min(next, m.lastMoved + (quiet < TAG_FADE_MS ? TAG_FADE_MS : IDLE_MS));

      const inView = place?.kind === 'in';
      if (inView) {
        const x = snap(place.x);
        const y = snap(place.y);
        if (x !== t.cx || y !== t.cy) {
          t.cx = x;
          t.cy = y;
          t.cursor.style.transform = `translate3d(${x}px,${y}px,0)`;
        }
      }
      if (inView !== t.cursorOn) {
        t.cursorOn = inView;
        t.cursor.classList.toggle('on', inView);
      }
      const still = quiet >= TAG_FADE_MS;
      if (still !== t.stillOn) {
        t.stillOn = still;
        t.cursor.classList.toggle('still', still);
      }

      const onEdge = place?.kind === 'edge';
      if (onEdge) {
        const x = snap(place.x);
        const y = snap(place.y);
        if (x !== t.ex || y !== t.ey) {
          t.ex = x;
          t.ey = y;
          t.edge.style.transform = `translate3d(${x}px,${y}px,0)`;
        }
      }
      if (onEdge !== t.edgeOn) {
        t.edgeOn = onEdge;
        t.edge.classList.toggle('on', onEdge);
      }

      // The name goes on the outline when the pointer is not there to say whose it is.
      const anchor = t.anchor;
      const labelOn = anchor !== null && !inView;
      if (labelOn) {
        const x = snap(anchor.x);
        const y = snap(anchor.y);
        if (x !== t.lx || y !== t.ly) {
          t.lx = x;
          t.ly = y;
          t.label.style.transform = `translate3d(${x}px,${y}px,0)`;
        }
      }
      if (labelOn !== t.labelOn) {
        t.labelOn = labelOn;
        t.label.classList.toggle('on', labelOn);
      }
    }
    if (animating) wake();
    setTimer(next, t0);
  }

  // ---------------------------------------------------------------- reporting

  const reporting = options.report !== false;
  const reporter = new PresenceReporter((cursor, ids) => sync.setPresence(cursor, ids));
  let pointer: Point | null = null;
  let origin = { x: 0, y: 0 };
  let touchDown = false;
  const selectedIds = (): readonly string[] => {
    const out: string[] = [];
    for (const id of store.selection) {
      if (out.length >= LIVE_MAX_SELECTION) break;
      out.push(id);
    }
    return out;
  };
  let selection: readonly string[] = selectedIds();

  const report = (): void => {
    if (disposed) return;
    const cam = store.camera;
    const cursor = pointer ? roundWorld({ x: pointer.x / cam.z + cam.x, y: pointer.y / cam.z + cam.y }, cam.z) : null;
    reporter.update(cursor, selection);
  };

  const measure = (): void => {
    const r = canvas.getBoundingClientRect();
    origin = { x: r.left, y: r.top };
  };
  const resizeObserver = typeof ResizeObserver === 'function' ? new ResizeObserver(measure) : null;

  const listeners: [EventTarget, string, (e: Event) => void][] = [];
  const listen = (target: EventTarget, type: string, fn: (e: Event) => void): void => {
    target.addEventListener(type, fn, { passive: true });
    listeners.push([target, type, fn]);
  };

  if (reporting) {
    measure();
    resizeObserver?.observe(canvas);
    listen(window, 'resize', measure);
    const at = (e: PointerEvent): void => {
      pointer = { x: e.clientX - origin.x, y: e.clientY - origin.y };
      report();
    };
    listen(canvas, 'pointerdown', (e) => {
      const pe = e as PointerEvent;
      if (!pe.isPrimary) return;
      if (pe.pointerType === 'touch') touchDown = true;
      at(pe);
    });
    listen(canvas, 'pointermove', (e) => {
      const pe = e as PointerEvent;
      if (!pe.isPrimary) return;
      // A finger only points while it touches.
      if (pe.pointerType === 'touch' && !touchDown) return;
      at(pe);
    });
    const lift = (e: Event): void => {
      const pe = e as PointerEvent;
      if (!pe.isPrimary || pe.pointerType !== 'touch') return;
      touchDown = false;
      pointer = null;
      report();
    };
    listen(canvas, 'pointerup', lift);
    listen(canvas, 'pointercancel', lift);
    listen(canvas, 'pointerleave', (e) => {
      const pe = e as PointerEvent;
      if (!pe.isPrimary) return;
      if (pe.pointerType === 'touch') touchDown = false;
      pointer = null;
      report();
    });
    listen(document, 'visibilitychange', () => {
      if (document.visibilityState !== 'hidden') return;
      pointer = null;
      touchDown = false;
      report();
    });
    report();
  }

  syncPeers();

  return () => {
    if (disposed) return;
    if (reporting) {
      reporter.dispose();
      // Leave nothing behind on the other screens.
      sync.setPresence(null, []);
    }
    disposed = true;
    if (raf !== 0) cancelAnimationFrame(raf);
    raf = 0;
    if (timer !== null) clearTimeout(timer);
    timer = null;
    for (const [target, type, fn] of listeners) target.removeEventListener(type, fn);
    resizeObserver?.disconnect();
    motionQuery?.removeEventListener('change', onMotion);
    unsubscribeSync();
    unsubscribeStore();
    root.remove();
    tracks.clear();
  };
}
