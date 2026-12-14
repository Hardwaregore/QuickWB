/**
 * Solve settings (API key + model), kept in this browser's localStorage under
 * SETTINGS_KEY -- never in the board, never in a .qwb file, never autosaved to
 * IndexedDB with the document. Owner: solve-api agent.
 *
 * Works without localStorage (private mode, node): then the settings live in
 * memory for the session. Reads tolerate missing / corrupt / foreign JSON.
 */
import { DEFAULT_SOLVE_MODEL, type SolveSettings } from './types';

export const SETTINGS_KEY = 'quickwb.solve';

export const DEFAULT_SOLVE_SETTINGS: SolveSettings = { apiKey: '', model: DEFAULT_SOLVE_MODEL };

/**
 * Trim the key and drop every whitespace character inside it (pasted keys
 * often carry line breaks); cap it at 300 characters; an unknown model id
 * becomes DEFAULT_SOLVE_MODEL. Non-object input gives DEFAULT_SOLVE_SETTINGS.
 */
export function sanitizeSolveSettings(value: unknown): SolveSettings {
  throw new Error(`not implemented: sanitizeSolveSettings(${typeof value})`);
}

/** Current settings (sanitized). Never throws. */
export function loadSolveSettings(): SolveSettings {
  throw new Error('not implemented: loadSolveSettings');
}

/** Store sanitized settings and return them. Never throws (falls back to memory). */
export function saveSolveSettings(settings: SolveSettings): SolveSettings {
  throw new Error(`not implemented: saveSolveSettings(${settings.model})`);
}

/** "sk-ant-…1234": enough to recognise a key without showing it; '' for an empty key. */
export function maskApiKey(apiKey: string): string {
  throw new Error(`not implemented: maskApiKey(${apiKey.length})`);
}
