/**
 * Keyboard commands, their default bindings, the user's own bindings
 * (localStorage, validated) and the matcher that turns a key event into a
 * command. ui/shortcuts.ts runs the commands; the shortcuts dialog
 * (ui/dialogs.ts) changes the bindings; tooltips and menus show them.
 *
 * A binding is a string: "[Mod+][Alt+][Shift+]Key", e.g. "V", "Mod+Shift+Z",
 * "Shift+]", "?", "Delete". "Mod" = Cmd on macOS, Ctrl elsewhere. Key is the
 * character the key types (letters upper case), so non-QWERTY layouts keep
 * their own letters. Symbols carry no Shift ("?" not "Shift+/"), except
 * digits and brackets, which are read from the physical key.
 *
 * Fixed (not commands): Escape, Tab, Space (pan), the arrows (nudge), and copy
 * / cut / paste, which stay native.
 *
 * A tool command can also be set to "hold": its tool is active only while the
 * key is down, and the tool from before returns on release (ui/holdtool.ts).
 * Made for the side button of a pen. Stored beside the bindings.
 */
import { readStored, writeStored } from './appprefs';
import type { ToolId } from './types';

export type CommandId =
  | `tool.${ToolId}`
  | 'insertFiles'
  | 'insertGraph'
  | 'toggleToolLock'
  | 'undo'
  | 'redo'
  | 'duplicate'
  | 'delete'
  | 'selectAll'
  | 'lock'
  | 'group'
  | 'ungroup'
  | 'editText'
  | 'handwritingToLatex'
  | 'forward'
  | 'backward'
  | 'front'
  | 'back'
  | 'zoomIn'
  | 'zoomOut'
  | 'zoomReset'
  | 'zoomToFit'
  | 'home'
  | 'openBoard'
  | 'saveBoard'
  | 'export'
  | 'help';

export type CommandGroup = 'Tools' | 'Edit' | 'View' | 'File';

export interface Command {
  readonly id: CommandId;
  readonly group: CommandGroup;
  readonly label: string;
  readonly defaults: readonly string[];
}

const cmd = (id: CommandId, group: CommandGroup, label: string, ...defaults: string[]): Command => ({ id, group, label, defaults });

export const COMMANDS: readonly Command[] = [
  cmd('tool.select', 'Tools', 'Select', 'V'),
  cmd('tool.hand', 'Tools', 'Pan', 'H'),
  cmd('tool.pen', 'Tools', 'Pen', 'P'),
  cmd('tool.pencil', 'Tools', 'Pencil', 'Shift+P'),
  cmd('tool.highlighter', 'Tools', 'Highlighter', 'M'),
  cmd('tool.eraser', 'Tools', 'Eraser', 'E'),
  cmd('tool.rect', 'Tools', 'Rectangle', 'R'),
  cmd('tool.ellipse', 'Tools', 'Ellipse', 'O'),
  cmd('tool.diamond', 'Tools', 'Diamond', 'D'),
  cmd('tool.arrow', 'Tools', 'Arrow', 'A'),
  cmd('tool.line', 'Tools', 'Line', 'L'),
  cmd('tool.text', 'Tools', 'Text', 'T'),
  cmd('tool.note', 'Tools', 'Sticky note', 'N'),
  cmd('tool.solve', 'Tools', 'Solve', 'S'),
  cmd('insertFiles', 'Tools', 'Insert image / file', 'I'),
  cmd('insertGraph', 'Tools', 'Insert graph', 'G'),
  cmd('toggleToolLock', 'Tools', 'Keep tool active', 'Q'),

  cmd('undo', 'Edit', 'Undo', 'Mod+Z'),
  cmd('redo', 'Edit', 'Redo', 'Mod+Shift+Z', 'Mod+Y'),
  cmd('duplicate', 'Edit', 'Duplicate', 'Mod+D'),
  cmd('delete', 'Edit', 'Delete', 'Delete', 'Backspace'),
  cmd('selectAll', 'Edit', 'Select all', 'Mod+A'),
  cmd('lock', 'Edit', 'Lock selection (unlock: right-click it, or Menu > Unlock all)', 'Mod+Shift+L'),
  cmd('group', 'Edit', 'Group selection', 'Mod+G'),
  cmd('ungroup', 'Edit', 'Ungroup selection', 'Mod+Shift+G'),
  cmd('editText', 'Edit', 'Edit text of selection', 'Enter'),
  // No default key: every free letter is taken, and the Mod+Shift ones left belong to browsers.
  cmd('handwritingToLatex', 'Edit', 'Turn handwriting into LaTeX'),
  cmd('forward', 'Edit', 'Bring forward', ']'),
  cmd('backward', 'Edit', 'Send backward', '['),
  cmd('front', 'Edit', 'Bring to front', 'Shift+]'),
  cmd('back', 'Edit', 'Send to back', 'Shift+['),

  cmd('zoomIn', 'View', 'Zoom in', 'Mod+='),
  cmd('zoomOut', 'View', 'Zoom out', 'Mod+-'),
  cmd('zoomReset', 'View', 'Zoom to 100%', 'Mod+0'),
  cmd('zoomToFit', 'View', 'Zoom to fit', 'Shift+1'),

  cmd('home', 'File', 'Home — all boards'),
  cmd('openBoard', 'File', 'Open board', 'Mod+O'),
  cmd('saveBoard', 'File', 'Save board to file', 'Mod+S'),
  cmd('export', 'File', 'Export PNG / PDF', 'Mod+E'),
  cmd('help', 'File', 'Keyboard shortcuts', '?'),
];

const BY_ID: ReadonlyMap<string, Command> = new Map(COMMANDS.map((c) => [c.id, c]));

export function command(id: CommandId): Command {
  return BY_ID.get(id)!;
}

// --------------------------------------------------------------- bindings

interface Chord {
  readonly mod: boolean;
  readonly alt: boolean;
  readonly shift: boolean;
  readonly key: string;
}

/** Keys with a name rather than a character. Some are only listed so that they can be refused with a reason. */
const NAMED_KEYS: readonly string[] = [
  'Enter', 'Delete', 'Backspace', 'Home', 'End', 'PageUp', 'PageDown', 'Insert',
  'Escape', 'Tab', 'Space', 'ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown',
  'F1', 'F2', 'F3', 'F4', 'F5', 'F6', 'F7', 'F8', 'F9', 'F10', 'F11', 'F12',
];
const NAMED: ReadonlyMap<string, string> = new Map(NAMED_KEYS.map((k) => [k.toLowerCase(), k]));

/** The stored form of a key: a named key, or one character (letters upper case). Null otherwise. */
function normalKey(key: string): string | null {
  if (key === ' ') return 'Space';
  const chars = [...key];
  if (chars.length !== 1) return NAMED.get(key.toLowerCase()) ?? null;
  // Control characters and spaces of any kind are not bindable.
  if (/[\p{C}\p{Z}]/u.test(key)) return null;
  const upper = key.toUpperCase();
  return [...upper].length === 1 ? upper : key;
}

const chordText = (c: Chord): string => `${c.mod ? 'Mod+' : ''}${c.alt ? 'Alt+' : ''}${c.shift ? 'Shift+' : ''}${c.key}`;

function parseBinding(text: string): Chord | null {
  const m = /^(Mod\+)?(Alt\+)?(Shift\+)?(.+)$/u.exec(text);
  if (!m) return null;
  const key = normalKey(m[4]);
  if (key === null) return null;
  return { mod: m[1] !== undefined, alt: m[2] !== undefined, shift: m[3] !== undefined, key };
}

/** `text` in its stored form, or null when it is not a binding at all. */
export function canonicalBinding(text: string): string | null {
  const c = parseBinding(text);
  return c ? chordText(c) : null;
}

const CLIPBOARD = 'Copy, cut and paste keep the system shortcuts.';

/** Why a binding may not be used (browser, system or app keys), or null when it may. */
export function reservedReason(binding: string): string | null {
  const c = parseBinding(binding);
  if (!c) return 'That key cannot be used.';
  const { mod, alt, shift, key } = c;
  if (key === 'Escape') return 'Escape cancels and deselects.';
  if (key === 'Tab') return 'Tab moves between controls.';
  if (key === 'Space') return 'Space pans the board.';
  if (key.startsWith('Arrow')) return 'Arrow keys nudge the selection.';
  const browser = 'That shortcut belongs to the browser or the system.';
  if (/^F(1|3|5|6|7|10|11|12)$/.test(key)) return browser;
  if (mod && !alt) {
    if (!shift && /^[CXV]$/.test(key)) return CLIPBOARD;
    if (/^[TWNQRP1-9,`]$/.test(key)) return browser;
    if (!shift && /^[LFHMJ]$/.test(key)) return browser;
    if (shift && /^([IJC]|Delete|Backspace)$/.test(key)) return browser;
    if (key === 'PageUp' || key === 'PageDown') return browser;
  }
  if (mod && alt && /^[IJCU]$/.test(key)) return browser;
  if (alt && !mod && /^([DEF]|Home|F4)$/.test(key)) return browser;
  return null;
}

// ----------------------------------------------------------------- events

/** The parts of a KeyboardEvent that matter here. */
export interface KeyLike {
  readonly key: string;
  readonly code: string;
  readonly ctrlKey: boolean;
  readonly metaKey: boolean;
  readonly altKey: boolean;
  readonly shiftKey: boolean;
  getModifierState?(key: string): boolean;
}

/** The letter or digit printed on the physical key (Alt changes what `key` says). */
function codeKey(code: string): string | null {
  return /^Key([A-Z])$/.exec(code)?.[1] ?? /^(?:Digit|Numpad)([0-9])$/.exec(code)?.[1] ?? null;
}

const SHIFTED_SYMBOL: Readonly<Record<string, string>> = { '+': '=', _: '-', '!': '1', '{': '[', '}': ']' };

/**
 * Bindings this event may stand for, best first: the typed key with its exact
 * modifiers, then without Shift (so Shift+V still picks Select and
 * Mod+Shift+S still saves), then the same for what the physical key stands for
 * on layouts that type something else there (zoom keys, digits, brackets).
 * Empty for events that carry the other platform's system modifier.
 */
export function eventBindings(e: KeyLike, mac: boolean): string[] {
  const mod = mac ? e.metaKey : e.ctrlKey;
  // On macOS Ctrl-combos belong to the system; elsewhere Meta does.
  if ((mac ? e.ctrlKey : e.metaKey) || e.getModifierState?.('AltGraph') === true) return [];
  const { altKey: alt, shiftKey: shift, code } = e;
  const typed = normalKey((alt ? codeKey(code) : null) ?? e.key);

  const others: (string | null)[] = [SHIFTED_SYMBOL[e.key] ?? null];
  if (mod || shift) {
    if (code === 'Equal' || code === 'NumpadAdd') others.push('=');
    if (code === 'Minus' || code === 'NumpadSubtract') others.push('-');
    const digit = /^(?:Digit|Numpad)([0-9])$/.exec(code)?.[1];
    if (digit !== undefined) others.push(digit);
  }
  if (!mod) {
    if (code === 'BracketRight') others.push(']');
    if (code === 'BracketLeft') others.push('[');
  }

  const out: string[] = [];
  for (const key of [typed, ...others]) {
    if (key === null) continue;
    for (const s of shift ? [true, false] : [false]) {
      const text = chordText({ mod, alt, shift: s, key });
      if (!out.includes(text)) out.push(text);
    }
  }
  return out;
}

const MODIFIER_KEYS: ReadonlySet<string> = new Set(['Shift', 'Control', 'Alt', 'Meta', 'AltGraph', 'CapsLock', 'NumLock', 'ScrollLock', 'Fn', 'OS', 'Super', 'Hyper']);

export type Capture = { readonly binding: string } | { readonly refused: string };

/** What pressing this would bind, for the shortcuts dialog. Null for a bare modifier (keep waiting). */
export function captureBinding(e: KeyLike, mac: boolean): Capture | null {
  if (MODIFIER_KEYS.has(e.key)) return null;
  if (mac ? e.ctrlKey : e.metaKey) {
    return { refused: mac ? 'Control shortcuts belong to macOS; use ⌘ instead.' : 'Windows-key shortcuts belong to the system.' };
  }
  if (e.getModifierState?.('AltGraph') === true) return { refused: 'AltGr shortcuts cannot be used.' };
  const mod = mac ? e.metaKey : e.ctrlKey;
  const alt = e.altKey;
  let shift = e.shiftKey;
  let key = (alt ? codeKey(e.code) : null) ?? e.key;
  if (shift) {
    const digit = /^Digit([0-9])$/.exec(e.code)?.[1];
    if (digit !== undefined) key = digit;
    else if (key === '{') key = '[';
    else if (key === '}') key = ']';
  }
  const normal = normalKey(key);
  if (normal === null) return { refused: 'That key cannot be used.' };
  // Other symbols already say whether Shift was held.
  if (shift && [...normal].length === 1 && !/[\p{L}\p{N}[\]]/u.test(normal)) shift = false;
  const binding = chordText({ mod, alt, shift, key: normal });
  const reason = reservedReason(binding);
  return reason === null ? { binding } : { refused: reason };
}

// -------------------------------------------------------------- overrides

/** Commands whose bindings the user changed. An empty list = no shortcut. */
export type Overrides = Partial<Record<CommandId, readonly string[]>>;

const MAX_BINDINGS = 4;

/** Stored overrides are untrusted: unknown commands, bad or reserved keys and repeats are dropped. */
export function sanitizeOverrides(raw: unknown): Overrides {
  const out: Overrides = {};
  if (typeof raw !== 'object' || raw === null) return out;
  const stored = (raw as { bindings?: unknown }).bindings;
  if (typeof stored !== 'object' || stored === null || Array.isArray(stored)) return out;
  const claimed = new Set<string>();
  for (const c of COMMANDS) {
    if (!Object.prototype.hasOwnProperty.call(stored, c.id)) continue;
    const list = (stored as Record<string, unknown>)[c.id];
    if (!Array.isArray(list)) continue;
    const kept: string[] = [];
    for (const item of list.slice(0, MAX_BINDINGS)) {
      if (typeof item !== 'string' || item.length > 40) continue;
      const binding = canonicalBinding(item);
      if (binding === null || claimed.has(binding) || reservedReason(binding) !== null) continue;
      claimed.add(binding);
      kept.push(binding);
    }
    // A list that held only junk says nothing; an empty one says "no shortcut".
    if (kept.length > 0 || list.length === 0) out[c.id] = kept;
  }
  return out;
}

/** The bindings in force: the user's, then every default the user has not given to something else. */
export function resolveBindings(overrides: Overrides): ReadonlyMap<CommandId, readonly string[]> {
  const claimed = new Set(Object.values(overrides).flat());
  return new Map(COMMANDS.map((c) => [c.id, overrides[c.id] ?? c.defaults.filter((d) => !claimed.has(d))]));
}

export interface Match {
  readonly id: CommandId;
  /** The binding that matched, e.g. "Shift+E". */
  readonly binding: string;
}

/** The command an event runs under these bindings and the binding it matched, or null. */
export function matchBinding(e: KeyLike, bindings: ReadonlyMap<CommandId, readonly string[]>, mac: boolean): Match | null {
  const candidates = eventBindings(e, mac);
  for (const candidate of candidates) {
    for (const [id, list] of bindings) if (list.includes(candidate)) return { id, binding: candidate };
  }
  return null;
}

/** The command an event runs under these bindings, or null. */
export function matchCommand(e: KeyLike, bindings: ReadonlyMap<CommandId, readonly string[]>, mac: boolean): CommandId | null {
  return matchBinding(e, bindings, mac)?.id ?? null;
}

/** The modifiers a binding asks for (all false for text that is no binding). */
export function bindingModifiers(binding: string): { readonly mod: boolean; readonly alt: boolean; readonly shift: boolean } {
  const c = parseBinding(binding);
  return { mod: c?.mod === true, alt: c?.alt === true, shift: c?.shift === true };
}

// ------------------------------------------------------------------- hold

/** Commands that can be "active while held": the tools. */
export function holdable(id: CommandId): boolean {
  return id.startsWith('tool.');
}

/** Stored hold commands are untrusted: anything that is not a holdable command is dropped. */
export function sanitizeHolds(raw: unknown): CommandId[] {
  if (typeof raw !== 'object' || raw === null) return [];
  const stored = (raw as { hold?: unknown }).hold;
  if (!Array.isArray(stored)) return [];
  return COMMANDS.filter((c) => holdable(c.id) && stored.includes(c.id)).map((c) => c.id);
}

const sameList = (a: readonly string[], b: readonly string[]): boolean => a.length === b.length && a.every((x, i) => x === b[i]);

/** Drop `binding` from every command but `keep`, as overrides. Returns the commands that lost it. */
function takeAway(overrides: Overrides, binding: string, keep: CommandId): CommandId[] {
  const lost: CommandId[] = [];
  const current = resolveBindings(overrides);
  for (const [id, list] of current) {
    if (id === keep || !list.includes(binding)) continue;
    overrides[id] = list.filter((b) => b !== binding);
    lost.push(id);
  }
  return lost;
}

/** Forget overrides that say what the defaults say anyway. */
function prune(overrides: Overrides): Overrides {
  for (const c of COMMANDS) {
    const list = overrides[c.id];
    if (list && sameList(list, c.defaults)) delete overrides[c.id];
  }
  return overrides;
}

/** `overrides` with `binding` as the one shortcut of `id`, taken from whatever had it. */
export function assignBinding(overrides: Overrides, id: CommandId, binding: string): Overrides {
  const next: Overrides = { ...overrides };
  takeAway(next, binding, id);
  next[id] = [binding];
  return prune(next);
}

/** `overrides` with `id` back on its defaults, which are taken back from other commands (`lost`). */
export function resetBinding(overrides: Overrides, id: CommandId): { overrides: Overrides; lost: CommandId[] } {
  const next: Overrides = { ...overrides };
  delete next[id];
  const lost: CommandId[] = [];
  for (const binding of command(id).defaults) {
    for (const [other, list] of Object.entries(next) as [CommandId, readonly string[]][]) {
      if (!list.includes(binding)) continue;
      next[other] = list.filter((b) => b !== binding);
      lost.push(other);
    }
  }
  return { overrides: prune(next), lost };
}

// ------------------------------------------------------------------ state

export const KEYMAP_KEY = 'quickwb.keymap';

let cached: { overrides: Overrides; bindings: ReadonlyMap<CommandId, readonly string[]>; holds: ReadonlySet<CommandId> } | null = null;
const listeners = new Set<() => void>();
let watching = false;

function state(): NonNullable<typeof cached> {
  if (!watching && typeof window !== 'undefined') {
    watching = true;
    window.addEventListener('storage', (e) => {
      if (e.key !== null && e.key !== KEYMAP_KEY) return;
      cached = null;
      for (const fn of listeners) fn();
    });
  }
  if (!cached) {
    const stored = readStored(KEYMAP_KEY);
    const overrides = sanitizeOverrides(stored);
    cached = { overrides, bindings: resolveBindings(overrides), holds: new Set(sanitizeHolds(stored)) };
  }
  return cached;
}

function save(overrides: Overrides, holds: ReadonlySet<CommandId>): void {
  cached = { overrides, bindings: resolveBindings(overrides), holds };
  writeStored(KEYMAP_KEY, holds.size > 0 ? { bindings: overrides, hold: [...holds] } : { bindings: overrides });
  for (const fn of listeners) fn();
}

export function currentOverrides(): Overrides {
  return state().overrides;
}

export function currentBindings(): ReadonlyMap<CommandId, readonly string[]> {
  return state().bindings;
}

export function saveOverrides(overrides: Overrides): void {
  save(overrides, state().holds);
}

/** Is this command active only while its key is held? */
export function isHold(id: CommandId): boolean {
  return state().holds.has(id);
}

export function setHold(id: CommandId, hold: boolean): void {
  if (!holdable(id) || isHold(id) === hold) return;
  const holds = new Set(state().holds);
  if (hold) holds.add(id);
  else holds.delete(id);
  save(state().overrides, holds);
}

/** Is anything different from the defaults (a binding or a hold)? */
export function keymapChanged(): boolean {
  return Object.keys(state().overrides).length > 0 || state().holds.size > 0;
}

/** Every binding back to its default and no command on hold. */
export function resetKeymap(): void {
  save({}, new Set());
}

export function onKeymapChange(fn: () => void): () => void {
  listeners.add(fn);
  return () => void listeners.delete(fn);
}

/** Forget what was read (tests). */
export function resetKeymapCache(): void {
  cached = null;
}

export function bindingsOf(id: CommandId): readonly string[] {
  return currentBindings().get(id) ?? [];
}

/** All current bindings of a command in the display form of ui/dom formatKeys ('' = none). */
export function keysFor(id: CommandId): string {
  return bindingsOf(id).join(' / ');
}

/** The command that has this binding now, other than `except`. */
export function boundTo(binding: string, except?: CommandId): CommandId | null {
  for (const [id, list] of currentBindings()) if (id !== except && list.includes(binding)) return id;
  return null;
}

/**
 * Menus and tooltips outside the keymap write their key hints as the default
 * binding ('Mod+D'). Give back what that command is bound to now ('' = nothing);
 * hints that are no command's default ('Mod+C') are returned as they are.
 */
export function hintKeys(hint: string): string {
  const owner = COMMANDS.find((c) => c.defaults.length > 0 && (c.defaults[0] === hint || c.defaults.join(' / ') === hint));
  return owner ? (bindingsOf(owner.id)[0] ?? '') : hint;
}
