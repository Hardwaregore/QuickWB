/**
 * Solve chrome: the status chip and the settings dialog. Owner: solve-ui agent.
 *
 * STATUS CHIP (mountSolveBar): a small floating pill, top-centre just below
 * the toolbar on desktop and just above it on phones (< 640 px, where the
 * toolbar sits at the bottom); never overlaps the toolbar or the style panel.
 *  - While store.tool === 'solve' and nothing is being solved: the hint
 *    "Drag over a question to solve it" plus a small settings (gear) icon
 *    button that calls actions.openSolveSettings().
 *  - While store.solve?.phase === 'working': a spinner (CSS animation,
 *    disabled under prefers-reduced-motion), store.solve.message (fallback
 *    "Solving…") in an aria-live="polite" region, and a "Cancel" button that
 *    calls actions.cancelSolve().
 *  - Hidden otherwise, and always hidden in export mode.
 * DOM chrome like the toolbar: class "chrome", not part of exports.
 *
 * SETTINGS DIALOG (openSolveSettingsDialog): modal built with openModal from
 * dialogs.ts (focus trap, Escape / backdrop = cancel, focus restored), title
 * "Solve settings":
 *  - "Claude API key": <input type="password" autocomplete="off" spellcheck="false">
 *    prefilled with the stored key, with a Show / Hide toggle button.
 *  - "Model": <select> of SOLVE_MODELS ("<label> — <hint>").
 *  - One quiet paragraph: the highlighted area is sent to Anthropic's Claude
 *    API to be solved; the key is stored only in this browser; usage is billed
 *    to the key's account. Mentions that keys are created in the Claude
 *    Console (platform.claude.com) -- as plain text or a link with
 *    target="_blank" rel="noopener noreferrer".
 *  - Buttons: "Remove key" (only when a key is stored; saves '' and resolves
 *    with the new settings), "Cancel", "Save" (primary). Enter in the key
 *    field saves. Saving an empty key is allowed (same as removing it).
 *  Resolves with saveSolveSettings(...)'s result, or null when cancelled.
 *  Only one instance at a time: a second call while open resolves null at once.
 */
import type { App } from '../app';
import type { SolveSettings } from '../solve/types';

export function mountSolveBar(app: App, root: HTMLElement): void {
  throw new Error(`not implemented: mountSolveBar(${app.store.tool}, ${root.id})`);
}

export function openSolveSettingsDialog(root: HTMLElement): Promise<SolveSettings | null> {
  throw new Error(`not implemented: openSolveSettingsDialog(${root.id})`);
}
