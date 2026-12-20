/** When the toolbar's Solve button looks unavailable, and what it says (solve/availability.ts). */
import { describe, expect, it } from 'vitest';
import type { AiTool } from '../server/protocol';
import { VIEW_ONLY_MESSAGE } from '../src/collab/livestatus';
import { solveBlock, solveBlockedTip } from '../src/solve/availability';
import { SOLVE_OFF_NOTE } from '../src/solve/session';
import { SOLVE_SIGN_IN_NOTE } from '../src/solve/settings';

const ai = (off: readonly AiTool[] = [], reason: string | null = null) => ({ disabledTools: () => off, offReason: () => reason });

describe('solveBlock', () => {
  it('is null when Solve can be used', () => {
    expect(solveBlock({ signedIn: true, readOnly: false, ai: ai(['handwriting']) })).toBeNull();
  });

  it('says why not: view only first, then signed out, then off for the board or the organization’s keys', () => {
    expect(solveBlock({ signedIn: false, readOnly: true, ai: ai(['solve']) })).toEqual({ kind: 'view', reason: VIEW_ONLY_MESSAGE });
    expect(solveBlock({ signedIn: false, readOnly: false, ai: ai(['solve']) })).toEqual({ kind: 'signin', reason: SOLVE_SIGN_IN_NOTE });
    expect(solveBlock({ signedIn: true, readOnly: false, ai: ai(['solve']) })).toEqual({ kind: 'off', reason: SOLVE_OFF_NOTE });
    const pooled = 'Your organization has turned Solve off for its shared keys.';
    expect(solveBlock({ signedIn: true, readOnly: false, ai: ai(['solve'], pooled) })).toEqual({ kind: 'off', reason: pooled });
  });

  it('reads the board’s AI tools when asked, not once', () => {
    let off: AiTool[] = [];
    const live = { disabledTools: () => off, offReason: () => null };
    expect(solveBlock({ signedIn: true, readOnly: false, ai: live })).toBeNull();
    off = ['solve'];
    expect(solveBlock({ signedIn: true, readOnly: false, ai: live })?.kind).toBe('off');
  });
});

describe('solveBlockedTip', () => {
  it('names the tool when the reason does not', () => {
    expect(solveBlockedTip('Solve', SOLVE_OFF_NOTE)).toBe(SOLVE_OFF_NOTE);
    expect(solveBlockedTip('Solve', VIEW_ONLY_MESSAGE)).toBe(`Solve: ${VIEW_ONLY_MESSAGE}`);
  });
});
