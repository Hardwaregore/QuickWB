/**
 * The object handed to every tool and UI module. Assembled in main.ts.
 */
import type { ReorderDirection } from './core/actions';
import type { Store } from './core/store';
import type { Point, Rect, Style, ToolId } from './core/types';
import type { Board } from './render/board';
import type { ImageCache } from './render/images';
import type { MenuEntry } from './ui/widgets';

export type ToastKind = 'info' | 'error';

/**
 * Every user-triggerable command. UI modules (toolbar, menus, shortcuts,
 * context menu) call these and nothing else to change the app.
 */
export interface Actions {
  undo(): void;
  redo(): void;
  deleteSelection(): void;
  duplicateSelection(): void;
  selectAll(): void;
  /** Lock the selected elements so they stay put while drawing on top of them. */
  lockSelection(): void;
  /** Make the selected elements one unit (they are selected, moved and deleted together). */
  groupSelection(): void;
  /** Dissolve the groups of the selected elements. */
  ungroupSelection(): void;
  /** Unlock a locked element (context menu). */
  unlockElement(id: string): void;
  /** Unlock every locked element and select them (main menu / context menu). */
  unlockAll(): void;
  /** Programmatic clipboard commands (menus / context menu). Keyboard copy/paste is handled natively by io/clipboard.ts. */
  copy(): void;
  cut(): void;
  paste(): void;
  reorder(direction: ReorderDirection): void;
  /** Screen px delta. */
  nudge(dxScreen: number, dyScreen: number): void;
  /**
   * Style change from the style panel (strokeWidth / fontSize in screen px).
   * `preview`: a slider still being dragged, not committed yet (core/actions.ts applyStyle).
   */
  setStyle(patch: Partial<Style>, opts?: { preview?: boolean }): void;
  setTool(tool: ToolId): void;
  /**
   * Why the Solve tool cannot be used now (view only, signed out, turned off
   * for the board or the organization's keys), or null (solve/availability.ts).
   * The toolbar shows it; setTool('solve') says it instead of arming the tool.
   */
  solveUnavailable?(): string | null;
  toggleToolLock(): void;
  zoomIn(): void;
  zoomOut(): void;
  zoomReset(): void;
  zoomToFit(): void;
  toggleTheme(): void;
  /** Open the file picker to add images / PDFs / any files to the board. */
  insertFiles(): void;
  /** Add already-chosen files (drop, paste) centred on a world point (default: viewport centre). */
  importFiles(files: readonly File[], at?: Point): void;
  /** Open a .qwb board file (replaces the board after confirmation if it is not empty). */
  openBoard(): void;
  /** Download the board as a .qwb file. */
  saveBoard(): void;
  /** Put a new interactive graph in the middle of the view and select it. */
  insertGraph(): void;
  /** Save and show the home page with every board (src/home/). */
  goHome(): void;
  /** Remove everything (asks for confirmation first; undoable). */
  clearBoard(): void;
  /** Enter export mode: store.mode = 'export', crop = auto-crop of the content. */
  startExport(): void;
  cancelExport(): void;
  /** Download the payload of a 'file' element. */
  downloadFile(elementId: string): void;
  showHelp(): void;
  /** Solve what is inside a world rectangle (the solve tool's highlight): see solve/session.ts. */
  solveRegion(region: Rect): void;
  /** Solve the selected elements (their bounds, slightly padded). No-op without a selection. */
  solveSelection(): void;
  /** Cancel the solve in progress, if any. */
  cancelSolve(): void;
  /** Replace the selected pen strokes with the LaTeX they spell (solve/handwriting.ts). Toasts why when it cannot. */
  handwritingToLatex(): void;
  /** Why handwritingToLatex cannot run now (signed out, no API key, turned off for the board), or null. */
  handwritingUnavailable(): string | null;
  /** Open the solve settings dialog (API key, model). */
  /** The Solve settings (API key, model ...): the account page. */
  openSolveSettings(): void;
  /** The account page. */
  openAccount(): void;
}

export interface ToolsApi {
  /** Abort the gesture in progress (drag, draw, marquee). Returns true if there was one. */
  cancelGesture(): boolean;
  /** True while a pointer gesture (draw, drag, pinch, pan) is in progress. */
  isBusy(): boolean;
  /** Last known pointer position over the board in world units, or null. */
  pointerWorld(): Point | null;
}

export interface App {
  readonly store: Store;
  readonly images: ImageCache;
  readonly board: Board;
  readonly actions: Actions;
  readonly tools: ToolsApi;
  /** Account entries of the main menu (set by src/account/ when there is a server). */
  accountMenu?: () => readonly MenuEntry[];
  /**
   * A guest through a share link (collab/guestboard.ts): there is no home page
   * for them (no Home button or menu entry), only this board.
   */
  readonly linkGuest?: boolean;
  toast(message: string, kind?: ToastKind): void;
  /**
   * In-page confirmation dialog (never window.confirm). Resolves true when
   * the user confirms.
   */
  confirm(opts: { title: string; message: string; confirmLabel: string; danger?: boolean }): Promise<boolean>;
}
