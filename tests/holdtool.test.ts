/** "Hold" tool shortcuts: the tool is active while its key is down (src/ui/holdtool.ts). */
import { describe, expect, it } from 'vitest';
import type { ToolId } from '../src/core/types';
import { HoldTool, type HoldKey } from '../src/ui/holdtool';

const NONE = { mod: false, alt: false, shift: false };
const key = (code: string, mods: Partial<HoldKey> = {}): HoldKey => ({ code, key: code.replace(/^Key/, '').toLowerCase(), ...NONE, ...mods });
const E = key('KeyE');
const H = key('KeyH');

function setup(tool: ToolId = 'pen') {
  const host = {
    current: tool,
    isBusy: false,
    isEditing: false,
    refuse: false,
    sets: [] as ToolId[],
    tool: () => host.current,
    setTool: (t: ToolId) => {
      host.sets.push(t);
      if (!host.refuse) host.current = t;
    },
    busy: () => host.isBusy,
    editing: () => host.isEditing,
  };
  return { host, hold: new HoldTool(host) };
}

describe('a held tool', () => {
  it('is active while the key is down and gives the earlier tool back', () => {
    const { host, hold } = setup('pen');
    hold.press('eraser', E, NONE);
    expect(host.current).toBe('eraser');
    expect(hold.active).toBe(true);
    hold.keyUp(key('KeyX'));
    expect(host.current).toBe('eraser');
    hold.keyUp(E);
    expect(host.current).toBe('pen');
    expect(hold.active).toBe(false);
  });

  it('ignores auto-repeat', () => {
    const { host, hold } = setup('pen');
    hold.press('eraser', E, NONE);
    hold.press('eraser', E, NONE, true);
    hold.press('eraser', E, NONE, true);
    hold.keyUp(E);
    expect(host.current).toBe('pen');
    expect(host.sets).toEqual(['eraser', 'pen']);
    // A repeat with nothing held (the hold was dropped) does not start one.
    hold.press('eraser', E, NONE, true);
    expect(host.current).toBe('pen');
  });

  it('follows the physical key, and ends when a modifier of the binding goes', () => {
    const { host, hold } = setup('pen');
    // Shift+E, Shift let go first: the key now types "e" but is the same key.
    hold.press('eraser', key('KeyE', { key: 'E', shift: true }), NONE);
    hold.keyUp(key('ShiftLeft', { key: 'Shift' }));
    expect(host.current).toBe('eraser');
    hold.keyUp(key('KeyE', { key: 'e' }));
    expect(host.current).toBe('pen');

    // Mod+E: macOS sends no keyup for E while Cmd is down, only for Cmd.
    hold.press('eraser', key('KeyE', { mod: true }), { ...NONE, mod: true });
    expect(host.current).toBe('eraser');
    hold.keyUp(key('MetaLeft', { key: 'Meta' }));
    expect(host.current).toBe('pen');
  });

  it('matches by the typed key when there is no physical key', () => {
    const { host, hold } = setup('pen');
    hold.press('eraser', { ...NONE, code: '', key: 'E' }, NONE);
    hold.keyUp({ ...NONE, code: '', key: 'e' });
    expect(host.current).toBe('pen');
  });

  it('finishes a stroke before going back', () => {
    const { host, hold } = setup('pen');
    hold.press('eraser', E, NONE);
    host.isBusy = true;
    hold.keyUp(E);
    expect(host.current).toBe('eraser');
    hold.pointerEnding();
    host.isBusy = false;
    hold.pointerEnded();
    expect(host.current).toBe('pen');
    expect(hold.active).toBe(false);
  });

  it('stays while held when a shape switched to the select tool', () => {
    const { host, hold } = setup('pen');
    hold.press('rect', key('KeyR'), NONE);
    host.isBusy = true;
    hold.pointerEnding();
    host.isBusy = false;
    host.current = 'select';
    hold.pointerEnded();
    expect(host.current).toBe('rect');
    hold.keyUp(key('KeyR'));
    expect(host.current).toBe('pen');
  });

  it('goes back from the select tool, but leaves another tool and typed text alone', () => {
    let { host, hold } = setup('pen');
    hold.press('eraser', E, NONE);
    host.current = 'select'; // Escape
    hold.keyUp(E);
    expect(host.current).toBe('pen');

    ({ host, hold } = setup('pen'));
    hold.press('eraser', E, NONE);
    host.current = 'rect'; // picked in the toolbar
    hold.keyUp(E);
    expect(host.current).toBe('rect');

    ({ host, hold } = setup('pen'));
    hold.press('text', key('KeyT'), NONE);
    host.current = 'select';
    host.isEditing = true;
    hold.keyUp(key('KeyT'));
    expect(host.current).toBe('select');
    expect(hold.active).toBe(false);
  });

  it('does not re-arm after a click outside the board', () => {
    const { host, hold } = setup('pen');
    hold.press('eraser', E, NONE);
    host.current = 'select';
    hold.pointerEnding();
    hold.pointerEnded();
    expect(host.current).toBe('select');
  });

  it('keeps the way back through a second held key', () => {
    const { host, hold } = setup('pen');
    hold.press('eraser', E, NONE);
    hold.press('hand', H, NONE);
    expect(host.current).toBe('hand');
    hold.keyUp(E);
    expect(host.current).toBe('hand');
    hold.keyUp(H);
    expect(host.current).toBe('pen');
  });

  it('holds nothing when the tool is refused, or already active', () => {
    let { host, hold } = setup('pen');
    host.refuse = true;
    hold.press('solve', key('KeyS'), NONE);
    expect(hold.active).toBe(false);

    ({ host, hold } = setup('eraser'));
    hold.press('eraser', E, NONE);
    hold.keyUp(E);
    expect(host.current).toBe('eraser');
    expect(host.sets).toEqual([]);
  });

  it('is released when the window loses focus, and can be dropped', () => {
    const { host, hold } = setup('pen');
    hold.press('eraser', E, NONE);
    hold.release();
    expect(host.current).toBe('pen');
    hold.press('eraser', E, NONE);
    hold.drop();
    hold.keyUp(E);
    expect(host.current).toBe('eraser');
  });
});
