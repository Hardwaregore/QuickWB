/**
 * Autosave to IndexedDB so the board survives reloads. Owner: store agent.
 *
 * Database 'quickwb', version 1:
 *   objectStore 'kv'     : key 'board' -> { document: DocumentData, prefs, theme, savedAt }
 *   objectStore 'assets' : key = asset id -> { id, blob, mime, name }
 *
 * Every failure (private mode, quota, blocked) must be swallowed: the app
 * keeps working without persistence.
 */
import type { Store } from '../core/store';

const TODO = (): never => {
  throw new Error('not implemented');
};

export interface Persistence {
  /** Write any pending changes right now. */
  flush(): Promise<void>;
  /** Stop autosaving. */
  dispose(): void;
}

/**
 * 1. Loads the saved board (if any) into the store: assets first, then
 *    store.loadDocument(sanitizeDocument(...)), prefs (sanitized) and theme.
 *    With no saved theme, uses the OS preference (prefers-color-scheme).
 * 2. Deletes stored assets that the loaded document no longer references.
 * 3. Subscribes to the store and saves, debounced by ~400 ms, on
 *    'elements' | 'camera' | 'prefs' | 'theme' changes; new assets are written
 *    when they appear ('assets'). Also flushes on pagehide / visibilitychange(hidden).
 *
 * Resolves once step 1 finished (restored = true when a saved board was loaded).
 */
export async function initPersistence(store: Store): Promise<{ restored: boolean; persistence: Persistence }> {
  return TODO();
}
