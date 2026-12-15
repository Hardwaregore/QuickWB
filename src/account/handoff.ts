/**
 * A note from a page to the one it reloads into, kept in sessionStorage (this
 * tab only) and read once: where the view was, what to say, or the look to give
 * a board that was never saved. Nothing secret, no board contents.
 */
import { clampZoom } from '../core/camera';
import type { Camera, ThemeName } from '../core/types';

const HANDOFF_KEY = 'quickwb.handoff';

export interface Handoff {
  /** Only this account may use the note. */
  readonly username: string;
  /** The view of a board, to keep across the reload. */
  readonly view?: { readonly boardId: string; readonly camera: Camera };
  readonly notice?: string;
  /** Theme and tool settings of the browser's board, at signing in (`prefs` needs sanitising). */
  readonly look?: { readonly theme: ThemeName; readonly prefs: unknown };
}

export function leaveHandoff(note: Handoff): void {
  try {
    globalThis.sessionStorage?.setItem(HANDOFF_KEY, JSON.stringify(note));
  } catch {
    // Only a convenience: the next page starts from what is saved.
  }
}

/** The note for this account, removed. Never throws. */
export function takeHandoff(username: string): Handoff | null {
  try {
    const raw = globalThis.sessionStorage?.getItem(HANDOFF_KEY);
    if (typeof raw !== 'string') return null;
    globalThis.sessionStorage.removeItem(HANDOFF_KEY);
    const v = JSON.parse(raw) as Partial<Record<keyof Handoff, any>> | null;
    if (!v || v.username !== username) return null;
    const camera = v.view?.camera as Partial<Camera> | undefined;
    const viewOk = typeof v.view?.boardId === 'string' && [camera?.x, camera?.y, camera?.z].every((n) => Number.isFinite(n));
    const theme: unknown = v.look?.theme;
    return {
      username,
      view: viewOk ? { boardId: v.view.boardId, camera: { x: camera!.x!, y: camera!.y!, z: clampZoom(camera!.z!) } } : undefined,
      notice: typeof v.notice === 'string' ? v.notice.slice(0, 200) : undefined,
      look: theme === 'light' || theme === 'dark' ? { theme, prefs: v.look.prefs } : undefined,
    };
  } catch {
    return null;
  }
}
