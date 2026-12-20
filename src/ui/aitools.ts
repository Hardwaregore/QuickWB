/**
 * What the toolbar's AI tools button offers (its flyout, toolbar.ts) and what
 * a plain click on it does. DOM-free.
 *
 * Entries, in order:
 *  - Solve: the tool (also what a click on the button arms, and S). With
 *    elements selected it takes them as the question, so there is no separate
 *    "Solve selection" entry (that stays in the context menu).
 *  - Turn handwriting into LaTeX: a one-shot action on the selected pen strokes.
 *  - Solve settings…: the account page's AI section (key, model, effort), which
 *    the handwriting and Solve reasons point at.
 * An entry that cannot be used now carries the reason, in the words the app
 * already uses for it (solve/availability.ts, solve/handwriting.ts); a reason
 * that repeats an earlier entry's word for word names that entry instead.
 */
import type { CommandId } from '../core/keymap';
import type { ToolId } from '../core/types';
import { HANDWRITING_LABEL, MSG as HANDWRITING_MSG } from '../solve/handwriting';
import { SOLVE_SIGN_IN_NOTE } from '../solve/settings';
import type { IconName } from './icons';
import { TOOL_LABELS } from './shortcutlist';

export type AiEntryId = 'solve' | 'handwriting' | 'settings';

/** The words of the main menu's entry for the same thing (menu.ts). */
export const AI_SETTINGS_LABEL = 'Solve settings…';
/** The toolbar button's name (its tooltip adds what a click does: "AI tools — Solve"). */
export const AI_TOOLS_LABEL = 'AI tools';

export interface AiToolsState {
  /** The active tool. */
  readonly tool: ToolId;
  /** Why Solve cannot be used now (actions.solveUnavailable), or null. */
  readonly solveReason: string | null;
  /** Why handwriting to LaTeX cannot run now (actions.handwritingUnavailable), or null. */
  readonly handwritingReason: string | null;
  /** Whether the selection holds pen strokes (solve/handwriting.ts isPenStroke). */
  readonly penStrokesSelected: boolean;
  /** An account's settings are attached (solve/settings.ts solveAvailable). */
  readonly signedIn: boolean;
}

export interface AiEntry {
  readonly id: AiEntryId;
  readonly label: string;
  readonly icon: IconName;
  /** Its shortcut, shown in the row. */
  readonly command?: CommandId;
  /** A tool rather than an action: whether it is the active one. */
  readonly checked?: boolean;
  /** Why it cannot be used now, or null. */
  readonly reason: string | null;
  /** The reason is the same as this earlier entry's: say it once and point there. */
  readonly sameReasonAs?: AiEntryId;
}

export function aiToolEntries(s: AiToolsState): AiEntry[] {
  const entries: AiEntry[] = [
    { id: 'solve', label: TOOL_LABELS.solve, icon: 'solve', command: 'tool.solve', checked: s.tool === 'solve', reason: s.solveReason },
    {
      id: 'handwriting',
      label: HANDWRITING_LABEL,
      icon: 'handwriting',
      command: 'handwritingToLatex',
      // What stops it everywhere comes before what this selection lacks.
      reason: s.handwritingReason ?? (s.penStrokesSelected ? null : HANDWRITING_MSG.noStrokes),
    },
    // openSolveSettings says the same when signed out.
    { id: 'settings', label: AI_SETTINGS_LABEL, icon: 'settings', reason: s.signedIn ? null : SOLVE_SIGN_IN_NOTE },
  ];
  return entries.map((entry, i) => {
    const earlier = entry.reason === null ? undefined : entries.slice(0, i).find((e) => e.reason === entry.reason);
    return earlier ? { ...entry, sameReasonAs: earlier.id } : entry;
  });
}

/**
 * Whether a click on the AI tools button arms Solve (as the shapes button arms
 * its last shape; the Solve card then shows, so the flyout stays shut) rather
 * than open its flyout. Not when Solve is already on or cannot be used (the
 * flyout says why), and not with pen strokes selected: arming a tool clears
 * the selection, which handwriting to LaTeX needs.
 */
export function clickArmsSolve(s: Pick<AiToolsState, 'tool' | 'solveReason' | 'penStrokesSelected'>): boolean {
  return s.tool !== 'solve' && s.solveReason === null && !s.penStrokesSelected;
}
