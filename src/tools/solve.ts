/**
 * The solve tool's gesture: drag a highlight over the question.
 * Owner: solve-session agent.
 *
 *  - While dragging, store.setSolve({ rect: rectFromPoints(start, current), phase: 'selecting' })
 *    once the pointer has moved SOLVE_MIN_PX from the press (the Board draws it
 *    as a highlighter-style rectangle).
 *  - Release: if the highlight is smaller than SOLVE_MIN_PX on either side
 *    (screen px), clear it and toast "Drag over the board to select an area." (a tap
 *    is the most likely first attempt). Otherwise, with nothing typed in the
 *    solve card, the area stays as the selection ('ready', solve/question.ts)
 *    and the card asks for the question. With a question typed, unless
 *    store.toolLocked, switch to the select tool, then call
 *    app.actions.solveRegion(rect) (which takes over store.solve).
 *  - cancel (Escape, pinch, tool change): clear the 'selecting' highlight --
 *    only while the drag is still running: after the release the highlight
 *    belongs to the solve session.
 *  - If a solve is already 'working' when the press lands, there is no
 *    gesture: toast "Still solving the previous question." and return null.
 *  - Never touch a 'working' highlight.
 *  - What is typed in the solve bar's question field goes with the highlight
 *    (question.ts). The press blurs the field: the board's pointer handling
 *    leaves text fields focused, and shortcuts must work again afterwards.
 */
import { rectFromPoints } from '../core/geometry';
import type { Rect } from '../core/types';
import { armQuestion, pendingSelection, questionDraft, setPendingSelection } from '../solve/question';
import { screenDist } from './gesture';
import type { Gesture, PointerSample, ToolContext } from './gesture';

export const SOLVE_MIN_PX = 8;

const STILL_SOLVING = 'Still solving the previous question.';

export function solveGesture(ctx: ToolContext, p: PointerSample): Gesture | null {
  const { app, store } = ctx;
  const working = (): boolean => store.solve?.phase === 'working';
  if (working()) {
    app.toast(STILL_SOLVING);
    return null;
  }

  const focused = typeof document === 'undefined' ? null : document.activeElement;
  if (focused?.classList.contains('solve-question')) (focused as HTMLElement).blur();

  let active = false;
  let ended = false;
  /** The highlight as last drawn by this gesture. */
  let rect: Rect | null = null;

  const clear = (): void => {
    // Back to the selection the gesture drew over, if there was one.
    const held = pendingSelection();
    if (store.solve?.phase === 'selecting') store.setSolve(held ? { rect: held, phase: 'ready' } : null);
  };
  const update = (s: PointerSample): void => {
    if (!active && screenDist(s.screen, p.screen) < SOLVE_MIN_PX) return;
    active = true;
    const next = rectFromPoints(p.world, s.world);
    if (![next.x, next.y, next.w, next.h].every(Number.isFinite) || working()) return;
    rect = next;
    store.setSolve({ rect, phase: 'selecting' });
  };

  return {
    move: update,
    up(s) {
      update(s);
      ended = true;
      if (working()) {
        app.toast(STILL_SOLVING);
        return;
      }
      // Measured on the highlight itself (not the pointer travel) so zooming or panning mid-drag counts.
      const z = store.camera.z;
      if (!rect || rect.w * z < SOLVE_MIN_PX || rect.h * z < SOLVE_MIN_PX) {
        clear();
        app.toast('Drag over the board to select an area.');
        return;
      }
      // Nothing typed yet: keep the selection and let the card ask for the question.
      if (questionDraft().trim() === '') {
        setPendingSelection(rect);
        store.setSolve({ rect, phase: 'ready' });
        return;
      }
      setPendingSelection(null);
      // Before the hand-over: a tool change cancels the running gesture, and from
      // solveRegion on the highlight is the session's to keep or clear.
      if (!store.toolLocked) store.setTool('select');
      armQuestion();
      app.actions.solveRegion(rect);
    },
    cancel() {
      if (ended) return;
      ended = true;
      clear();
    },
    cursor: () => 'crosshair',
  };
}
