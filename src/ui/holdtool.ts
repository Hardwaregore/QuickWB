/**
 * "Hold" tool shortcuts (core/keymap.ts isHold): the tool is active while its
 * key is down and the tool from before returns on release. Made for the side
 * button of a pen: hold it to erase, let go to draw again. DOM-free; wired to
 * the key and pointer events by ui/shortcuts.ts.
 *
 *  - The key is followed by its physical key (`code`), so letting go of Shift
 *    first does not hide the release. Letting go of a modifier the binding
 *    needs ends the hold too: macOS sends no keyup for a key released while
 *    Cmd is down.
 *  - Released in the middle of a stroke: the stroke is finished with the held
 *    tool, then the earlier tool returns (changing the tool cancels a gesture).
 *  - While the key is down the tool stays, as with "Keep tool active": a shape
 *    drawn with it does not switch to the select tool for good.
 *  - A tool the user picked some other way in the meantime is left alone, and
 *    so is text that is being typed.
 */
import type { ToolId } from '../core/types';

export interface HoldHost {
  tool(): ToolId;
  /** May refuse (view only, Solve not available): then nothing is held. */
  setTool(tool: ToolId): void;
  /** A gesture (drag, stroke) is in progress. */
  busy(): boolean;
  /** Text is being edited. */
  editing(): boolean;
}

/** What is known of a key press or release. */
export interface HoldKey {
  readonly code: string;
  readonly key: string;
  readonly mod: boolean;
  readonly alt: boolean;
  readonly shift: boolean;
}

interface Held {
  readonly tool: ToolId;
  readonly previous: ToolId;
  readonly code: string;
  readonly key: string;
  /** Modifiers the binding needs. */
  readonly mod: boolean;
  readonly alt: boolean;
  readonly shift: boolean;
  /** The key went up during a gesture: restore when the gesture ends. */
  released: boolean;
}

const sameKey = (held: Held, key: HoldKey): boolean =>
  held.code !== '' && key.code !== '' ? held.code === key.code : held.key.toLowerCase() === key.key.toLowerCase();

export class HoldTool {
  private held: Held | null = null;
  /** The held tool was drawing when the pointer went up (see pointerEnding). */
  private drawing = false;

  constructor(private readonly host: HoldHost) {}

  get active(): boolean {
    return this.held !== null;
  }

  /**
   * The key of a hold command went down. `needs` are the modifiers of the
   * binding that matched. Auto-repeat changes nothing.
   */
  press(tool: ToolId, key: HoldKey, needs: { mod: boolean; alt: boolean; shift: boolean }, repeat = false): void {
    if (repeat) return;
    const { host } = this;
    let previous = host.tool();
    const before = this.held;
    if (before) {
      // A second hold key on top of the first (or a release that never arrived): the way back stays the same.
      this.held = null;
      if (before.released || previous === before.tool || previous === 'select') previous = before.previous;
    }
    if (previous !== tool) host.setTool(tool);
    if (host.tool() !== tool) return;
    this.held = { tool, previous, code: key.code, key: key.key, ...needs, released: false };
  }

  /** Any key went up. */
  keyUp(key: HoldKey): void {
    const held = this.held;
    if (!held || held.released) return;
    const modifierGone = (held.mod && !key.mod) || (held.alt && !key.alt) || (held.shift && !key.shift);
    if (sameKey(held, key) || modifierGone) this.release();
  }

  /** The key is up, or its release can no longer be seen (the window lost focus). */
  release(): void {
    const held = this.held;
    if (!held) return;
    if (this.host.busy()) held.released = true;
    else this.restore();
  }

  /** Before the tools handle a pointer release: note whether the held tool is in use. */
  pointerEnding(): void {
    this.drawing = this.held !== null && this.host.busy() && this.host.tool() === this.held.tool;
  }

  /** After the tools handled a pointer release (or cancel). */
  pointerEnded(): void {
    const held = this.held;
    const drawing = this.drawing;
    this.drawing = false;
    if (!held || this.host.busy()) return;
    if (held.released) return this.restore();
    // The gesture switched to the select tool (tool not kept active): the key is still down.
    if (drawing && held.tool !== 'select' && this.host.tool() === 'select' && !this.host.editing()) this.host.setTool(held.tool);
  }

  /** Forget the hold without going back (the user picked a tool another way). */
  drop(): void {
    this.held = null;
  }

  private restore(): void {
    const held = this.held;
    this.held = null;
    if (!held || this.host.editing()) return;
    const now = this.host.tool();
    if (now === held.previous) return;
    // Another tool: the user chose it while holding.
    if (now === held.tool || now === 'select') this.host.setTool(held.previous);
  }
}
