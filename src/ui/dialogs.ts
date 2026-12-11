/**
 * Toasts, the confirm dialog and the keyboard-shortcut help dialog.
 * Owner: ui-chrome agent.
 */
import type { ToastKind } from '../app';

/**
 * Returns the toast function: shows a small message bottom-centre for ~3.5 s
 * (errors ~6 s), stacking at most 3; role="status" / aria-live="polite"
 * (errors: role="alert").
 */
export function initToasts(root: HTMLElement): (message: string, kind?: ToastKind) => void {
  void root;
  return (message, kind) => console.log(`[toast:${kind ?? 'info'}]`, message);
}

/**
 * Modal confirm dialog (focus trap, Escape = cancel, Enter = confirm,
 * backdrop click = cancel, restores focus). Resolves true on confirm.
 */
export function confirmDialog(
  root: HTMLElement,
  opts: { title: string; message: string; confirmLabel: string; danger?: boolean },
): Promise<boolean> {
  void root;
  void opts;
  return Promise.resolve(false);
}

/**
 * Returns a function that opens the help dialog: a compact two-column list of
 * every keyboard shortcut (tools, editing, view, files) using the platform's
 * modifier symbol, plus one line on navigation (scroll = pan, pinch /
 * Ctrl+scroll = zoom, Space-drag = pan). Same modal behaviour as confirmDialog.
 */
export function initHelp(root: HTMLElement): () => void {
  void root;
  return () => console.warn('help: not implemented yet');
}
