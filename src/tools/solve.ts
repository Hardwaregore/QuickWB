/**
 * The solve tool's gesture: drag a highlight over the question.
 * Owner: solve-session agent.
 *
 *  - While dragging, store.setSolve({ rect: rectFromPoints(start, current), phase: 'selecting' })
 *    once the pointer has moved SOLVE_MIN_PX from the press (the Board draws it
 *    as a highlighter-style rectangle).
 *  - Release: if the highlight is smaller than SOLVE_MIN_PX on either side
 *    (screen px), clear it and toast "Drag over a question to solve it." (a tap
 *    is the most likely first attempt). Otherwise, unless store.toolLocked,
 *    switch to the select tool, then call app.actions.solveRegion(rect) (which
 *    takes over store.solve).
 *  - cancel (Escape, pinch, tool change): clear the 'selecting' highlight.
 *  - If a solve is already 'working' when the press lands, there is no
 *    gesture: toast "Still solving the previous question." and return null.
 *  - Never touch a 'working' highlight.
 */
import type { Gesture, PointerSample, ToolContext } from './gesture';

export const SOLVE_MIN_PX = 8;

export function solveGesture(ctx: ToolContext, p: PointerSample): Gesture | null {
  throw new Error(`not implemented: solveGesture(${ctx.store.tool}, ${p.screen.x})`);
}
