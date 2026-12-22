// Shared by the graph generators.
/** JSON has no NaN, infinities or -0: those are written as text. */
export const num = (v) => (Number.isFinite(v) && !Object.is(v, -0) ? v : Object.is(v, -0) ? '-0' : String(v));
export const nums = (list) => Array.from(list, num);

/** Polylines, shortened: their number, and per line its length, some of its points and the sums of all of them. */
export function digest(lines, maxLines = 24, perLine = 10) {
  let points = 0;
  for (const l of lines) points += l.length;
  return {
    lines: lines.length,
    points,
    some: lines.slice(0, maxLines).map((l) => {
      const step = Math.max(1, Math.floor(l.length / perLine));
      const picks = [];
      for (let i = 0; i < l.length; i += step) picks.push(i, l[i].x, l[i].y);
      picks.push(l.length - 1, l.at(-1).x, l.at(-1).y);
      let sx = 0;
      let sy = 0;
      for (const p of l) {
        sx += p.x;
        sy += p.y;
      }
      return { n: l.length, sx, sy, at: nums(picks) };
    }),
  };
}
