/**
 * Whether the Solve tool can be used on the open board right now, and if not,
 * why: the one decision behind the toolbar's Solve button (shown unavailable,
 * with the reason on hover, focus and long-press) and behind pressing it
 * (main.ts setTool, which says the same thing instead of arming the tool).
 * DOM-free.
 */
import { VIEW_ONLY_MESSAGE } from '../collab/livestatus';
import type { BoardAi } from './keysource';
import { SOLVE_OFF_NOTE } from './session';
import { SOLVE_SIGN_IN_NOTE } from './settings';

export type SolveBlock =
  /** A viewer of a shared board: nothing may be written on it. */
  | { readonly kind: 'view'; readonly reason: string }
  /** Signed out: Solve's key and settings live in an account. */
  | { readonly kind: 'signin'; readonly reason: string }
  /** Off for this board (organization policy), or for the organization's shared keys in use. */
  | { readonly kind: 'off'; readonly reason: string };

export function solveBlock(o: {
  /** solve/settings.ts solveAvailable(): an account's settings are attached. */
  readonly signedIn: boolean;
  /** store.readOnly. */
  readonly readOnly: boolean;
  readonly ai: Pick<BoardAi, 'disabledTools' | 'offReason'>;
}): SolveBlock | null {
  if (o.readOnly) return { kind: 'view', reason: VIEW_ONLY_MESSAGE };
  if (!o.signedIn) return { kind: 'signin', reason: SOLVE_SIGN_IN_NOTE };
  if (o.ai.disabledTools().includes('solve')) return { kind: 'off', reason: o.ai.offReason('solve') ?? SOLVE_OFF_NOTE };
  return null;
}

/** The tooltip of an unavailable Solve button: the reason, named after the tool when it does not say. */
export function solveBlockedTip(label: string, reason: string): string {
  return /\bsolve\b/i.test(reason) ? reason : `${label}: ${reason}`;
}
