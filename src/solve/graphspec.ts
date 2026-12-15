/**
 * A solver graph as the content of an interactive GraphElement (src/graph/
 * draws and edits it). Pure; no DOM.
 */
import { DEFAULT_GRAPH_PITCH, DEFAULT_GRAPH_YAW, type GraphContent } from '../core/elements';
import type { Color, GraphCurve, GraphParam } from '../core/types';
import { isParamName, syncParams } from '../graph/model';
import { compileExpr, stripAssignment } from './expr';
import { curveIsValid, resolveXRange, type PlotScope } from './plot';
import type { SolveColor, SolveCurve, SolveGraph } from './types';

/** Widest y / z range that is taken from the model; anything else is fitted. */
const MAX_SPAN = 1e12;

const usableRange = (min: number, max: number): boolean => Number.isFinite(min) && Number.isFinite(max) && min < max && max - min <= MAX_SPAN;

/** Would the graph element draw this curve, with the sliders of `scope`? */
function drawable(curve: SolveCurve, scope: PlotScope): boolean {
  if (curve.kind !== 'surface') return curveIsValid(curve, scope);
  try {
    // As graph/scene.ts compiles a surface.
    compileExpr(stripAssignment(curve.expr, ['z', 'z(x,y)', 'f(x,y)']), ['x', 'y', ...Object.keys(scope)]);
    return true;
  } catch {
    return false;
  }
}

export interface SolveGraphContent {
  readonly content: GraphContent;
  /** Curves left out because their expression does not read. */
  readonly rejected: readonly SolveCurve[];
}

/**
 * The element content for `graph`. Only the sliders the model declared count: a
 * stray letter makes a curve unreadable rather than a product of unknowns.
 * `colorOf` maps the model's colour names to board colours.
 */
export function graphContentOf(graph: SolveGraph, colorOf: (c: SolveColor) => Color): SolveGraphContent {
  const declared: GraphParam[] = (graph.params ?? [])
    .filter((p) => isParamName(p.name))
    .map((p) => ({ name: p.name, value: p.value, min: p.min, max: p.max, step: p.step }));
  const scope: PlotScope = Object.fromEntries(declared.map((p) => [p.name, p.value]));
  const curves: GraphCurve[] = [];
  const rejected: SolveCurve[] = [];
  for (const c of Array.isArray(graph.curves) ? graph.curves : []) {
    if (!drawable(c, scope)) {
      rejected.push(c);
      continue;
    }
    curves.push({
      kind: c.kind,
      expr: c.expr,
      expr2: c.expr2,
      tMin: c.tMin,
      tMax: c.tMax,
      color: colorOf(c.color),
      dashed: c.dashed,
      label: c.label,
    });
  }

  const threeD = curves.some((c) => c.kind === 'surface');
  const { xMin, xMax } = resolveXRange(graph);
  let { yMin, yMax } = graph;
  // For a surface y is an input, so there is nothing to fit it to.
  if (!usableRange(yMin, yMax)) [yMin, yMax] = threeD ? [xMin, xMax] : [0, 0];
  const zMin = graph.zMin ?? 0;
  const zMax = graph.zMax ?? 0;
  const zGiven = threeD && usableRange(zMin, zMax);
  const content: GraphContent = {
    title: graph.title,
    xLabel: graph.xLabel || 'x',
    yLabel: graph.yLabel || 'y',
    curves,
    // A GraphPoint has no height, so a 3D graph takes none.
    points: threeD ? [] : (graph.points ?? []).map((p) => ({ x: p.x, y: p.y, label: p.label, color: colorOf(p.color) })),
    // Sliders nothing uses are dropped.
    params: syncParams(curves, declared),
    window: { xMin, xMax, yMin, yMax, zMin: zGiven ? zMin : 0, zMax: zGiven ? zMax : 0 },
    yaw: DEFAULT_GRAPH_YAW,
    pitch: DEFAULT_GRAPH_PITCH,
  };
  return { content, rejected };
}
