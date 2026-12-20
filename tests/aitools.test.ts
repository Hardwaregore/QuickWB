/** What the toolbar's AI tools flyout offers, which entries are disabled and why, and what a click on the button does (ui/aitools.ts). */
import { describe, expect, it } from 'vitest';
import { VIEW_ONLY_MESSAGE } from '../src/collab/livestatus';
import { HANDWRITING_LABEL, MSG } from '../src/solve/handwriting';
import { SOLVE_OFF_NOTE } from '../src/solve/session';
import { SOLVE_SIGN_IN_NOTE } from '../src/solve/settings';
import { AI_SETTINGS_LABEL, aiToolEntries, clickArmsSolve, type AiToolsState } from '../src/ui/aitools';

const ready: AiToolsState = { tool: 'select', solveReason: null, handwritingReason: null, penStrokesSelected: true, signedIn: true };
const signedOut: AiToolsState = {
  tool: 'select',
  solveReason: SOLVE_SIGN_IN_NOTE,
  handwritingReason: MSG.signIn,
  penStrokesSelected: false,
  signedIn: false,
};

describe('aiToolEntries', () => {
  it('offers Solve, handwriting to LaTeX and the settings, with icons, labels and shortcuts', () => {
    const entries = aiToolEntries(ready);
    expect(entries.map((e) => [e.id, e.label, e.icon, e.command])).toEqual([
      ['solve', 'Solve', 'solve', 'tool.solve'],
      ['handwriting', HANDWRITING_LABEL, 'handwriting', 'handwritingToLatex'],
      ['settings', AI_SETTINGS_LABEL, 'settings', undefined],
    ]);
    expect(entries.every((e) => e.reason === null && e.sameReasonAs === undefined)).toBe(true);
  });

  it('marks Solve as the active tool, and only Solve is a tool', () => {
    expect(aiToolEntries({ ...ready, tool: 'solve' })[0].checked).toBe(true);
    expect(aiToolEntries(ready)[0].checked).toBe(false);
    expect(aiToolEntries(ready).slice(1).every((e) => e.checked === undefined)).toBe(true);
  });

  it('gives Solve the reason it cannot be used, in its own words', () => {
    const [solve, handwriting, settings] = aiToolEntries({ ...ready, solveReason: SOLVE_OFF_NOTE });
    expect(solve.reason).toBe(SOLVE_OFF_NOTE);
    expect(handwriting.reason).toBeNull();
    expect(settings.reason).toBeNull();
    expect(aiToolEntries({ ...ready, solveReason: VIEW_ONLY_MESSAGE })[0].reason).toBe(VIEW_ONLY_MESSAGE);
  });

  it('needs pen strokes selected for handwriting, but says first what stops it everywhere', () => {
    expect(aiToolEntries({ ...ready, penStrokesSelected: false })[1].reason).toBe(MSG.noStrokes);
    expect(aiToolEntries({ ...ready, handwritingReason: MSG.off })[1].reason).toBe(MSG.off);
    expect(aiToolEntries({ ...ready, penStrokesSelected: false, handwritingReason: MSG.noKey })[1].reason).toBe(MSG.noKey);
  });

  it('signed out: every entry is disabled, and a reason said twice is said once', () => {
    const [solve, handwriting, settings] = aiToolEntries(signedOut);
    expect([solve.reason, solve.sameReasonAs]).toEqual([SOLVE_SIGN_IN_NOTE, undefined]);
    expect([handwriting.reason, handwriting.sameReasonAs]).toEqual([MSG.signIn, undefined]);
    expect([settings.reason, settings.sameReasonAs]).toEqual([SOLVE_SIGN_IN_NOTE, 'solve']);
  });
});

describe('clickArmsSolve', () => {
  const nothingSelected = { tool: 'pen', solveReason: null, penStrokesSelected: false } as const;

  it('arms Solve, as the shapes button arms its last shape', () => {
    expect(clickArmsSolve(nothingSelected)).toBe(true);
  });

  it('not when Solve is already on, or cannot be used (the flyout says why)', () => {
    expect(clickArmsSolve({ ...nothingSelected, tool: 'solve' })).toBe(false);
    expect(clickArmsSolve({ ...nothingSelected, solveReason: SOLVE_SIGN_IN_NOTE })).toBe(false);
  });

  it('not with pen strokes selected: arming would drop the selection handwriting to LaTeX needs', () => {
    expect(clickArmsSolve({ ...nothingSelected, tool: 'select', penStrokesSelected: true })).toBe(false);
  });
});
