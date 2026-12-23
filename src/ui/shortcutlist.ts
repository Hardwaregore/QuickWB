/**
 * What the shortcuts dialog lists: every command of core/keymap.ts (which the
 * user can rebind) and the fixed keys and gestures that cannot be changed.
 * "Mod" = Cmd on macOS, Ctrl elsewhere.
 */
import { COMMANDS, type CommandGroup, type CommandId } from '../core/keymap';
import type { ToolId } from '../core/types';

export const TOOL_LABELS: Record<ToolId, string> = {
  select: 'Select',
  hand: 'Pan',
  pen: 'Pen',
  pencil: 'Pencil',
  highlighter: 'Highlighter',
  eraser: 'Eraser',
  rect: 'Rectangle',
  ellipse: 'Ellipse',
  diamond: 'Diamond',
  arrow: 'Arrow',
  line: 'Line',
  text: 'Text',
  note: 'Sticky note',
  solve: 'Solve',
};

export interface ShortcutInfo {
  readonly group: CommandGroup;
  readonly label: string;
  /** Default (or fixed) keys; alternatives separated by ' / '. */
  readonly keys: string;
  /** Set for rows the user can rebind: show keysFor(command) instead of `keys`. */
  readonly command?: CommandId;
}

/** Fixed rows: not rebindable. */
const FIXED: readonly ShortcutInfo[] = [
  { group: 'Edit', label: 'Cut / Copy / Paste', keys: 'Mod+X / Mod+C / Mod+V' },
  { group: 'Edit', label: 'Finish text editing', keys: 'Esc / Mod+Enter' },
  { group: 'Edit', label: 'While typing: go to the style panel (Esc returns to the text)', keys: 'Tab' },
  { group: 'Edit', label: 'Nudge (10 px with Shift)', keys: 'Arrow keys' },
  { group: 'Edit', label: 'Cancel / Deselect', keys: 'Esc' },
  { group: 'View', label: 'Pan', keys: 'Middle drag / Space+Drag' },
  { group: 'View', label: 'Zoom', keys: 'Mod+Scroll / Pinch' },
];

export const SHORTCUTS: readonly ShortcutInfo[] = [
  ...COMMANDS.map((c): ShortcutInfo => ({ group: c.group, label: c.label, keys: c.defaults.join(' / '), command: c.id })),
  ...FIXED,
];
