/** Fills a compiled formula on a 2D canvas. Paths only: nothing is loaded, the canvas stays untainted. */
import type { Clip, MathGraphic, MathOp, Paint } from './svg';

type Ctx = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;

const paths = new WeakMap<MathOp, Path2D>();

function pathOf(op: Extract<MathOp, { type: 'path' }>): Path2D {
  let p = paths.get(op);
  if (!p) paths.set(op, (p = new Path2D(op.d)));
  return p;
}

function clipTo(ctx: Ctx, clip: Clip): void {
  const base = ctx.getTransform();
  ctx.transform(...clip.m);
  ctx.beginPath();
  ctx.rect(clip.x, clip.y, clip.w, clip.h);
  ctx.clip();
  ctx.setTransform(base);
}

/**
 * Draw `graphic` in `color`. The current transform must map graphic units
 * (1000 per em, y down, origin at the left of the baseline) to the canvas.
 */
export function drawGraphic(ctx: Ctx, graphic: MathGraphic, color: string): void {
  const resolve = (p: Exclude<Paint, null>): string => (p === 'currentColor' ? color : p);
  for (const op of graphic.ops) {
    ctx.save();
    for (const clip of op.clips) clipTo(ctx, clip);
    ctx.transform(...op.m);
    // Set first: an unknown colour name leaves the ink in place.
    ctx.fillStyle = color;
    ctx.strokeStyle = color;
    if (op.type === 'text') {
      if (op.fill !== null) {
        ctx.fillStyle = resolve(op.fill);
        ctx.font = op.font;
        ctx.textAlign = 'left';
        ctx.textBaseline = 'alphabetic';
        // MathJax counters the flipped y axis on the text node itself.
        ctx.fillText(op.text, 0, 0);
      }
    } else {
      if (op.fill !== null) {
        ctx.fillStyle = resolve(op.fill);
        ctx.fill(pathOf(op));
      }
      if (op.stroke !== null) {
        ctx.strokeStyle = resolve(op.stroke);
        ctx.lineWidth = op.strokeWidth;
        ctx.lineCap = op.cap;
        ctx.lineJoin = op.cap === 'round' ? 'round' : 'miter';
        ctx.setLineDash(op.dash ? [...op.dash] : []);
        ctx.stroke(pathOf(op));
      }
    }
    ctx.restore();
  }
}
