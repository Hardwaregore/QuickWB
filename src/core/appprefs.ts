/**
 * Settings of this browser that are not part of a board: what the scroll wheel
 * does. Kept in localStorage (read and written through readStored /
 * writeStored, which ui keybindings in core/keymap.ts use too). Stored data is
 * untrusted: anything unknown falls back to the default. Works without
 * localStorage (private mode, node): then settings last for the session.
 */

/** 'auto': a mouse wheel zooms, a trackpad scroll pans. */
export type WheelMode = 'auto' | 'zoom' | 'pan';

export const WHEEL_MODES: readonly { readonly mode: WheelMode; readonly label: string }[] = [
  { mode: 'auto', label: 'Automatic' },
  { mode: 'zoom', label: 'Always zooms' },
  { mode: 'pan', label: 'Always pans' },
];

export const PREFS_KEY = 'quickwb.prefs';

export interface AppPrefs {
  readonly wheel: WheelMode;
  /** Text boxes are typed as equations (ui/equationfield.ts). */
  readonly equation: boolean;
}

const DEFAULT_PREFS: AppPrefs = { wheel: 'auto', equation: false };

/** Values that could not be written (no storage, blocked, full): they win over storage. */
const unsaved = new Map<string, string>();

/** localStorage, or null where it does not exist or may not be touched (the getter itself can throw). */
function storage(): Storage | null {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

/** The parsed JSON stored under `key`, or null (missing, corrupt, no storage). */
export function readStored(key: string): unknown {
  try {
    const raw = unsaved.get(key) ?? storage()?.getItem(key) ?? null;
    return raw === null ? null : (JSON.parse(raw) as unknown);
  } catch {
    return null;
  }
}

export function writeStored(key: string, value: unknown): void {
  const raw = JSON.stringify(value);
  try {
    const s = storage();
    if (!s) throw new Error('no localStorage');
    s.setItem(key, raw);
    unsaved.delete(key);
  } catch {
    unsaved.set(key, raw);
  }
}

export function sanitizeAppPrefs(raw: unknown): AppPrefs {
  if (typeof raw !== 'object' || raw === null) return DEFAULT_PREFS;
  const { wheel, equation } = raw as { wheel?: unknown; equation?: unknown };
  return {
    wheel: WHEEL_MODES.some((m) => m.mode === wheel) ? (wheel as WheelMode) : DEFAULT_PREFS.wheel,
    equation: equation === true,
  };
}

let cached: AppPrefs | null = null;
let watching = false;

function prefs(): AppPrefs {
  if (!watching && typeof window !== 'undefined') {
    watching = true;
    // Changed in another tab: read it again.
    window.addEventListener('storage', () => (cached = null));
  }
  cached ??= sanitizeAppPrefs(readStored(PREFS_KEY));
  return cached;
}

export function wheelMode(): WheelMode {
  return prefs().wheel;
}

export function setWheelMode(wheel: WheelMode): void {
  cached = sanitizeAppPrefs({ ...prefs(), wheel });
  writeStored(PREFS_KEY, cached);
}

export function equationMode(): boolean {
  return prefs().equation;
}

const equationListeners = new Set<() => void>();

export function setEquationMode(equation: boolean): void {
  if (equation === prefs().equation) return;
  cached = { ...prefs(), equation };
  writeStored(PREFS_KEY, cached);
  for (const listener of [...equationListeners]) listener();
}

/** Called when setEquationMode changes it in this tab. */
export function onEquationModeChange(listener: () => void): () => void {
  equationListeners.add(listener);
  return () => {
    equationListeners.delete(listener);
  };
}

/** Forget what was read and what could not be written (tests). */
export function resetAppPrefsCache(): void {
  cached = null;
  unsaved.clear();
}

const PEN_PAN_KEY = 'quickwb.penpan';

/** The stylus of this browser has a button that pans: Space came while it hovered over the board (tools/controller.ts). */
export function penButtonPans(): boolean {
  return readStored(PEN_PAN_KEY) === true;
}

export function notePenButtonPans(): void {
  if (!penButtonPans()) writeStored(PEN_PAN_KEY, true);
}
