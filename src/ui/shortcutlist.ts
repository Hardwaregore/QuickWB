/**
 * The authoritative list of keyboard shortcuts. ui/shortcuts.ts implements
 * exactly these; the help dialog, tooltips and menus display them.
 * "Mod" = Cmd on macOS, Ctrl elsewhere.
 */
import type { ToolId } from '../core/types';

export const TOOL_KEYS: Record<ToolId, string> = {
  select: 'V',
  hand: 'H',
  pen: 'P',
  highlighter: 'M',
  eraser: 'E',
  rect: 'R',
  ellipse: 'O',
  diamond: 'D',
  arrow: 'A',
  line: 'L',
  text: 'T',
  note: 'N',
  solve: 'S',
};

export const TOOL_LABELS: Record<ToolId, string> = {
  select: 'Select',
  hand: 'Pan',
  pen: 'Pen',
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
  readonly group: 'Tools' | 'Edit' | 'View' | 'File';
  readonly label: string;
  /** Display form; alternatives separated by ' / '. */
  readonly keys: string;
}

export const SHORTCUTS: readonly ShortcutInfo[] = [
  ...(Object.keys(TOOL_KEYS) as ToolId[]).map(
    (tool): ShortcutInfo => ({ group: 'Tools', label: TOOL_LABELS[tool], keys: TOOL_KEYS[tool] }),
  ),
  { group: 'Tools', label: 'Insert image / file', keys: 'I' },
  { group: 'Tools', label: 'Keep tool active', keys: 'Q' },

  { group: 'Edit', label: 'Undo', keys: 'Mod+Z' },
  { group: 'Edit', label: 'Redo', keys: 'Mod+Shift+Z / Mod+Y' },
  { group: 'Edit', label: 'Cut / Copy / Paste', keys: 'Mod+X / Mod+C / Mod+V' },
  { group: 'Edit', label: 'Duplicate', keys: 'Mod+D' },
  { group: 'Edit', label: 'Delete', keys: 'Delete / Backspace' },
  { group: 'Edit', label: 'Select all', keys: 'Mod+A' },
  { group: 'Edit', label: 'Lock selection (unlock: right-click it, or Menu > Unlock all)', keys: 'Mod+Shift+L' },
  { group: 'Edit', label: 'Edit text of selection', keys: 'Enter' },
  { group: 'Edit', label: 'Finish text editing', keys: 'Esc / Mod+Enter' },
  { group: 'Edit', label: 'While typing: go to the style panel (Esc returns to the text)', keys: 'Tab' },
  { group: 'Edit', label: 'Nudge (10 px with Shift)', keys: 'Arrow keys' },
  { group: 'Edit', label: 'Bring forward / Send backward', keys: '] / [' },
  { group: 'Edit', label: 'Bring to front / Send to back', keys: 'Shift+] / Shift+[' },
  { group: 'Edit', label: 'Cancel / Deselect', keys: 'Esc' },

  { group: 'View', label: 'Zoom in / out', keys: 'Mod+= / Mod+-' },
  { group: 'View', label: 'Zoom to 100%', keys: 'Mod+0' },
  { group: 'View', label: 'Zoom to fit', keys: 'Shift+1' },
  { group: 'View', label: 'Pan', keys: 'Space+Drag / Scroll' },
  { group: 'View', label: 'Zoom', keys: 'Mod+Scroll / Pinch' },

  { group: 'File', label: 'Open board', keys: 'Mod+O' },
  { group: 'File', label: 'Save board to file', keys: 'Mod+S' },
  { group: 'File', label: 'Export PNG / PDF', keys: 'Mod+E' },
  { group: 'File', label: 'Keyboard shortcuts', keys: '?' },
];
