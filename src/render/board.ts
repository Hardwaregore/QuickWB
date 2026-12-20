/**
 * Owns the on-screen <canvas>: sizing (ResizeObserver + devicePixelRatio),
 * the render loop, the background grid and interaction overlays.
 * Owner: renderer agent.
 */
import { worldToScreen } from '../core/camera';
import { THEMES } from '../core/constants';
import { cropHandles, frameCorners, frameHandles, lineHandles, selectionFrame } from '../core/handles';
import type { Store } from '../core/store';
import type { ChangeKind, Handle, Point, Viewport } from '../core/types';
import { watchMath } from '../math/sync';
import type { ImageCache } from './images';
import { PathBuilder, fillPath, strokePath, viewBox } from './path';
import { isPaper } from './paper';
import { type Ctx2D, drawGrid, drawOverPaper, elementScreenOutline, renderScene } from './renderer';

const OVERLAY_WIDTH = 1.5;
const HANDLE_SIZE = 9;
/** Wash of the solve tool's highlighted region (the highlighter's yellow). */
const SOLVE_HIGHLIGHT = '#ffd43b';
/** Store changes that never affect pixels. */
const IGNORED: ReadonlySet<ChangeKind> = new Set<ChangeKind>(['history', 'tool', 'prefs']);

export class Board {
  private readonly ctx: CanvasRenderingContext2D | null;
  private readonly unsubscribe: () => void;
  private readonly unwatchMath: () => void;
  private readonly resizeObserver: ResizeObserver | null = null;
  private dprQuery: MediaQueryList | null = null;
  private frame = 0;
  private pixelRatio = 1;
  private cssSize: Viewport = { w: 0, h: 0 };
  private destroyed = false;

  /**
   * - Keeps canvas.width/height = CSS size * devicePixelRatio and calls
   *   store.setViewport() on resize (also reacts to DPR changes).
   * - Subscribes to the store and re-renders (coalesced with
   *   requestAnimationFrame) on any change that affects pixels.
   * - Sets images.onReady to request a render.
   *
   * Each frame draws, in order:
   *   1. theme background, 2. dot grid (drawGrid), 3. scene (renderScene),
   *   4. overlay.draft element, 5. hover outline (overlay.hoverId),
   *   6. selection: per-element outline + frame with handles (frameHandles;
   *      for a single line: lineHandles) -- hidden while editing text and
   *      while mode is 'export',
   *   7. overlay.marquee, overlay.eraserTrail, the solve highlight (store.solve; not in 'export' mode),
   *   8. in 'export' mode with a crop: dim everything outside the crop
   *      (rgba(0,0,0,0.45)), draw the crop border and its handles
   *      (cropHandles).
   * Overlay strokes are 1.5 screen px in the theme accent colour; handles are
   * 9 px white squares (round for rotate / line handles) with an accent border.
   */
  constructor(
    private readonly canvas: HTMLCanvasElement,
    private readonly store: Store,
    private readonly images: ImageCache,
  ) {
    this.ctx = canvas.getContext('2d');
    images.onReady = () => this.requestRender();
    // Loads the math engine and repaints once formulas can be typeset.
    this.unwatchMath = watchMath(store, () => this.requestRender());
    this.unsubscribe = store.subscribe((changed) => {
      for (const kind of changed) {
        if (!IGNORED.has(kind)) {
          this.requestRender();
          return;
        }
      }
    });
    if (typeof ResizeObserver !== 'undefined') {
      this.resizeObserver = new ResizeObserver(() => this.resize());
      this.resizeObserver.observe(canvas);
    }
    this.watchPixelRatio();
    this.resize();
  }

  /** Schedule a re-render on the next animation frame. */
  requestRender(): void {
    if (this.frame !== 0 || this.destroyed) return;
    this.frame = requestAnimationFrame(() => {
      this.frame = 0;
      this.render();
    });
  }

  destroy(): void {
    this.destroyed = true;
    if (this.frame !== 0) cancelAnimationFrame(this.frame);
    this.frame = 0;
    this.unsubscribe();
    this.unwatchMath();
    this.resizeObserver?.disconnect();
    this.dprQuery?.removeEventListener('change', this.onPixelRatioChange);
    this.dprQuery = null;
    if (this.images.onReady) this.images.onReady = null;
  }

  private readonly onPixelRatioChange = (): void => {
    this.watchPixelRatio();
    this.resize();
  };

  /** matchMedia only reports leaving the current resolution, so re-arm for the new one each time. */
  private watchPixelRatio(): void {
    this.dprQuery?.removeEventListener('change', this.onPixelRatioChange);
    this.dprQuery = null;
    if (typeof matchMedia !== 'function') return;
    this.dprQuery = matchMedia(`(resolution: ${window.devicePixelRatio || 1}dppx)`);
    this.dprQuery.addEventListener('change', this.onPixelRatioChange);
  }

  private resize(): void {
    if (this.destroyed) return;
    const rect = this.canvas.getBoundingClientRect();
    const w = Math.max(0, rect.width);
    const h = Math.max(0, rect.height);
    const dpr = window.devicePixelRatio > 0 ? window.devicePixelRatio : 1;
    const pw = Math.round(w * dpr);
    const ph = Math.round(h * dpr);
    if (this.canvas.width !== pw) this.canvas.width = pw;
    if (this.canvas.height !== ph) this.canvas.height = ph;
    this.pixelRatio = dpr;
    this.cssSize = { w, h };
    this.store.setViewport({ w, h });
    // Resizing clears the canvas: repaint synchronously to avoid a blank frame.
    this.render();
  }

  private render(): void {
    const ctx = this.ctx;
    const { w, h } = this.cssSize;
    if (!ctx || this.destroyed || !(w > 0) || !(h > 0) || this.canvas.width === 0 || this.canvas.height === 0) return;
    const store = this.store;
    const camera = store.camera;
    const viewport: Viewport = { w, h };
    const pr = this.pixelRatio;
    const theme = THEMES[store.theme] ?? THEMES.light;
    const overlay = store.overlay;

    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.globalAlpha = 1;
    ctx.globalCompositeOperation = 'source-over';
    ctx.fillStyle = theme.background;
    ctx.fillRect(0, 0, this.canvas.width, this.canvas.height);
    drawGrid(ctx, camera, viewport, store.theme, pr);

    const opts = {
      theme: store.theme,
      pixelRatio: pr,
      images: this.images,
      editingId: store.editingId,
      faded: overlay.erasing,
    };
    renderScene(ctx, store.elements, camera, viewport, opts);
    if (overlay.draft) drawOverPaper(ctx, overlay.draft, store.elements.filter(isPaper), camera, viewport, opts);

    ctx.save();
    ctx.setTransform(pr, 0, 0, pr, 0, 0);
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';
    ctx.strokeStyle = theme.accent;
    ctx.fillStyle = theme.accent;
    ctx.lineWidth = OVERLAY_WIDTH;

    if (overlay.hoverId && !store.selection.has(overlay.hoverId) && store.mode !== 'export') {
      const el = store.getElement(overlay.hoverId);
      if (el) {
        ctx.globalAlpha = 0.6;
        strokePath(ctx, elementScreenOutline(el, camera, viewport), false);
        ctx.globalAlpha = 1;
      }
    }

    if (store.mode !== 'export' && store.editingId === null) this.drawSelection(ctx, viewport);

    if (overlay.marquee) {
      const m = overlay.marquee;
      const p = this.screenRect(m.x, m.y, m.w, m.h, viewport);
      ctx.globalAlpha = 0.08;
      fillPath(ctx, p);
      ctx.globalAlpha = 1;
      strokePath(ctx, p, false);
    }

    if (overlay.eraserTrail && overlay.eraserTrail.length > 0) this.drawEraserTrail(ctx, overlay.eraserTrail, viewport);

    if (store.mode !== 'export' && store.solve) this.drawSolve(ctx, viewport);

    if (store.mode === 'export' && store.crop) this.drawCrop(ctx, viewport);
    ctx.restore();
  }

  /** World rect -> clipped screen polygon. */
  private screenRect(x: number, y: number, w: number, h: number, vp: Viewport): PathBuilder {
    const c = this.store.camera;
    const x0 = (x - c.x) * c.z;
    const y0 = (y - c.y) * c.z;
    const x1 = (x + w - c.x) * c.z;
    const y1 = (y + h - c.y) * c.z;
    return new PathBuilder(viewBox(vp.w, vp.h, 8)).polygon([x0, y0, x1, y0, x1, y1, x0, y1]);
  }

  private drawSelection(ctx: Ctx2D, vp: Viewport): void {
    const store = this.store;
    const els = store.selectedElements();
    if (els.length === 0) return;
    const camera = store.camera;
    const single = els.length === 1 ? els[0] : null;
    if (single && single.type === 'line') {
      ctx.globalAlpha = 0.5;
      ctx.lineWidth = 1;
      strokePath(ctx, elementScreenOutline(single, camera, vp), false);
      ctx.globalAlpha = 1;
      ctx.lineWidth = OVERLAY_WIDTH;
      // A view-only board has nothing to grab.
      if (!store.readOnly) for (const hd of lineHandles(single, camera)) this.drawHandle(ctx, hd, true, 0, vp);
      return;
    }
    const frame = selectionFrame(els);
    if (!frame) return;
    if (!single) {
      // Thin outline of every element so the members of a multi-selection are visible.
      ctx.globalAlpha = 0.5;
      ctx.lineWidth = 1;
      for (const el of els) strokePath(ctx, elementScreenOutline(el, camera, vp), false);
      ctx.globalAlpha = 1;
      ctx.lineWidth = OVERLAY_WIDTH;
    }
    const corners = frameCorners(frame).map((p) => worldToScreen(camera, p));
    const outline = new PathBuilder(viewBox(vp.w, vp.h, 8)).polygon(corners.flatMap((p) => [p.x, p.y]));
    const handles = store.readOnly ? [] : frameHandles(frame, camera);
    const rotate = handles.find((hd) => hd.id === 'rotate');
    if (rotate) {
      // Stem from the top edge centre to the rotate handle.
      const top = { x: (corners[0].x + corners[1].x) / 2, y: (corners[0].y + corners[1].y) / 2 };
      const len = Math.hypot(rotate.x - top.x, rotate.y - top.y);
      if (len > 0) {
        const k = (len - HANDLE_SIZE / 2) / len;
        outline.moveTo(top.x, top.y).lineTo(top.x + (rotate.x - top.x) * k, top.y + (rotate.y - top.y) * k);
      }
    }
    strokePath(ctx, outline, false);
    for (const hd of handles) this.drawHandle(ctx, hd, hd.id === 'rotate', frame.rotation, vp);
  }

  private drawHandle(ctx: Ctx2D, hd: Handle, round: boolean, rotation: number, vp: Viewport): void {
    const r = HANDLE_SIZE / 2;
    if (!(hd.x > -HANDLE_SIZE && hd.y > -HANDLE_SIZE && hd.x < vp.w + HANDLE_SIZE && hd.y < vp.h + HANDLE_SIZE)) return;
    ctx.beginPath();
    if (round) {
      ctx.arc(hd.x, hd.y, r, 0, Math.PI * 2);
    } else {
      const c = Math.cos(rotation);
      const s = Math.sin(rotation);
      const pts: Point[] = [
        { x: -r, y: -r },
        { x: r, y: -r },
        { x: r, y: r },
        { x: -r, y: r },
      ].map((p) => ({ x: hd.x + p.x * c - p.y * s, y: hd.y + p.x * s + p.y * c }));
      ctx.moveTo(pts[0].x, pts[0].y);
      for (let i = 1; i < 4; i++) ctx.lineTo(pts[i].x, pts[i].y);
      ctx.closePath();
    }
    ctx.save();
    ctx.fillStyle = '#ffffff';
    ctx.fill();
    ctx.lineJoin = 'miter';
    ctx.stroke();
    ctx.restore();
  }

  private drawEraserTrail(ctx: Ctx2D, trail: readonly Point[], vp: Viewport): void {
    const camera = this.store.camera;
    const pts = trail.map((p) => worldToScreen(camera, p));
    const ink = THEMES[this.store.theme]?.ink ?? THEMES.light.ink;
    ctx.save();
    ctx.strokeStyle = ink;
    if (pts.length === 1) {
      ctx.globalAlpha = 0.2;
      ctx.lineWidth = 8;
      strokePath(ctx, new PathBuilder(viewBox(vp.w, vp.h, 16)).moveTo(pts[0].x, pts[0].y), false);
    }
    // Tapered trail: older segments thinner and fainter.
    for (let i = 1; i < pts.length; i++) {
      const t = i / (pts.length - 1);
      ctx.globalAlpha = 0.08 + 0.17 * t;
      ctx.lineWidth = 2 + 6 * t;
      const p = new PathBuilder(viewBox(vp.w, vp.h, 16)).moveTo(pts[i - 1].x, pts[i - 1].y).lineTo(pts[i].x, pts[i].y);
      strokePath(ctx, p, false);
    }
    ctx.restore();
  }

  /**
   * The solve tool's region: a highlighter-style wash with an accent border,
   * dashed while the answer is being worked out.
   */
  private drawSolve(ctx: Ctx2D, vp: Viewport): void {
    const solve = this.store.solve;
    if (!solve) return;
    const { x, y, w, h } = solve.rect;
    const p = this.screenRect(x, y, w, h, vp);
    ctx.save();
    ctx.fillStyle = SOLVE_HIGHLIGHT;
    ctx.globalAlpha = this.store.theme === 'dark' ? 0.16 : 0.28;
    fillPath(ctx, p);
    ctx.globalAlpha = 1;
    ctx.lineJoin = 'miter';
    if (solve.phase === 'working') ctx.setLineDash([6, 5]);
    strokePath(ctx, p, false);
    ctx.restore();
  }

  private drawCrop(ctx: Ctx2D, vp: Viewport): void {
    const crop = this.store.crop;
    if (!crop) return;
    const camera = this.store.camera;
    const clamp = (v: number, max: number): number => Math.min(max + 16, Math.max(-16, v));
    const x0 = clamp((crop.x - camera.x) * camera.z, vp.w);
    const y0 = clamp((crop.y - camera.y) * camera.z, vp.h);
    const x1 = clamp((crop.x + crop.w - camera.x) * camera.z, vp.w);
    const y1 = clamp((crop.y + crop.h - camera.y) * camera.z, vp.h);
    ctx.save();
    ctx.fillStyle = 'rgba(0,0,0,0.45)';
    ctx.beginPath();
    ctx.rect(-1, -1, vp.w + 2, vp.h + 2);
    ctx.rect(x0, y0, x1 - x0, y1 - y0);
    ctx.fill('evenodd');
    ctx.restore();
    ctx.beginPath();
    ctx.rect(x0, y0, x1 - x0, y1 - y0);
    ctx.lineJoin = 'miter';
    ctx.stroke();
    for (const hd of cropHandles(crop, camera)) this.drawHandle(ctx, hd, false, 0, vp);
  }
}

