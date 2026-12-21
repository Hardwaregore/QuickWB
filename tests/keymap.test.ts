import { beforeEach, describe, expect, it } from 'vitest';
import { readStored, resetAppPrefsCache, sanitizeAppPrefs, setWheelMode, wheelMode } from '../src/core/appprefs';
import {
  assignBinding,
  bindingModifiers,
  bindingsOf,
  canonicalBinding,
  captureBinding,
  COMMANDS,
  eventBindings,
  hintKeys,
  holdable,
  isHold,
  keymapChanged,
  KEYMAP_KEY,
  matchBinding,
  matchCommand,
  reservedReason,
  resetBinding,
  resetKeymap,
  resetKeymapCache,
  resolveBindings,
  sanitizeHolds,
  sanitizeOverrides,
  saveOverrides,
  setHold,
  type KeyLike,
} from '../src/core/keymap';

const ev = (key: string, code = '', mods: Partial<KeyLike> = {}): KeyLike => ({
  key,
  code,
  ctrlKey: false,
  metaKey: false,
  altKey: false,
  shiftKey: false,
  ...mods,
});
const ctrl = { ctrlKey: true };
const meta = { metaKey: true };
const shift = { shiftKey: true };

const match = (e: KeyLike, mac = false, overrides = {}) => matchCommand(e, resolveBindings(overrides), mac);

describe('default bindings', () => {
  it('are canonical, unique and not reserved', () => {
    const all = COMMANDS.flatMap((c) => c.defaults);
    for (const b of all) {
      expect(canonicalBinding(b)).toBe(b);
      expect(reservedReason(b)).toBeNull();
    }
    expect(new Set(all).size).toBe(all.length);
  });

  it('match as before, ignoring Shift where nothing uses it', () => {
    expect(match(ev('v', 'KeyV'))).toBe('tool.select');
    expect(match(ev('V', 'KeyV', shift))).toBe('tool.select');
    expect(match(ev('g', 'KeyG'))).toBe('insertGraph');
    expect(match(ev('z', 'KeyZ', ctrl))).toBe('undo');
    expect(match(ev('Z', 'KeyZ', { ...ctrl, ...shift }))).toBe('redo');
    expect(match(ev('y', 'KeyY', ctrl))).toBe('redo');
    expect(match(ev('S', 'KeyS', { ...ctrl, ...shift }))).toBe('saveBoard');
    expect(match(ev('L', 'KeyL', { ...ctrl, ...shift }))).toBe('lock');
    expect(match(ev('Delete', 'Delete'))).toBe('delete');
    expect(match(ev('Backspace', 'Backspace'))).toBe('delete');
    expect(match(ev('?', 'Slash', shift))).toBe('help');
    expect(match(ev('Enter', 'Enter'))).toBe('editText');
  });

  it('leaves unbound and native combos alone', () => {
    for (const key of ['c', 'x', 'v', 'l', 't']) expect(match(ev(key, `Key${key.toUpperCase()}`, ctrl))).toBeNull();
    expect(match(ev('Backspace', 'Backspace', ctrl))).toBeNull();
    expect(match(ev('v', 'KeyV', { altKey: true }))).toBeNull();
    expect(match(ev('j', 'KeyJ'))).toBeNull();
  });

  it('uses Cmd on macOS and ignores the other system modifier', () => {
    expect(match(ev('z', 'KeyZ', meta), true)).toBe('undo');
    expect(match(ev('z', 'KeyZ', ctrl), true)).toBeNull();
    expect(match(ev('v', 'KeyV', meta), false)).toBeNull();
    expect(eventBindings(ev('[', 'Digit8', { ...ctrl, altKey: true, getModifierState: (k) => k === 'AltGraph' }), false)).toEqual([]);
  });

  it('reads zoom keys, Shift+1 and brackets from the physical key on other layouts', () => {
    expect(match(ev('=', 'Equal', ctrl))).toBe('zoomIn');
    expect(match(ev('+', 'BracketRight', ctrl))).toBe('zoomIn');
    expect(match(ev('+', 'NumpadAdd', ctrl))).toBe('zoomIn');
    expect(match(ev('_', 'Minus', { ...ctrl, ...shift }))).toBe('zoomOut');
    expect(match(ev('à', 'Digit0', ctrl))).toBe('zoomReset');
    expect(match(ev('!', 'Digit1', shift))).toBe('zoomToFit');
    expect(match(ev('}', 'BracketRight', shift))).toBe('front');
    expect(match(ev('{', 'BracketLeft', shift))).toBe('back');
    expect(match(ev('ü', 'BracketLeft'))).toBe('backward');
  });

  it('keeps the letters of non-QWERTY layouts', () => {
    // Dvorak: the key at QWERTY's S types O.
    expect(match(ev('o', 'KeyS'))).toBe('tool.ellipse');
  });
});

describe('captureBinding', () => {
  it('names what was pressed', () => {
    expect(captureBinding(ev('k', 'KeyK'), false)).toEqual({ binding: 'K' });
    expect(captureBinding(ev('K', 'KeyK', { ...ctrl, ...shift }), false)).toEqual({ binding: 'Mod+Shift+K' });
    expect(captureBinding(ev('?', 'Slash', shift), false)).toEqual({ binding: '?' });
    expect(captureBinding(ev('@', 'Digit2', shift), false)).toEqual({ binding: 'Shift+2' });
    expect(captureBinding(ev('}', 'BracketRight', shift), false)).toEqual({ binding: 'Shift+]' });
    expect(captureBinding(ev('˚', 'KeyK', { altKey: true }), true)).toEqual({ binding: 'Alt+K' });
    expect(captureBinding(ev('F2', 'F2'), false)).toEqual({ binding: 'F2' });
  });

  it('waits on bare modifiers', () => {
    expect(captureBinding(ev('Shift', 'ShiftLeft', shift), false)).toBeNull();
    expect(captureBinding(ev('Meta', 'MetaLeft', meta), true)).toBeNull();
  });

  it('refuses browser, system and fixed keys', () => {
    const refused = [
      ev('w', 'KeyW', ctrl),
      ev('t', 'KeyT', ctrl),
      ev('c', 'KeyC', ctrl),
      ev('1', 'Digit1', ctrl),
      ev('F5', 'F5'),
      ev(' ', 'Space'),
      ev('Tab', 'Tab'),
      ev('ArrowUp', 'ArrowUp'),
      ev('Dead', 'Quote'),
      ev('k', 'KeyK', meta),
    ];
    for (const e of refused) expect(captureBinding(e, false), e.key).toHaveProperty('refused');
  });

  it('round-trips with the matcher', () => {
    for (const e of [ev('k', 'KeyK'), ev('?', 'Slash', shift), ev('@', 'Digit2', shift), ev('K', 'KeyK', { ...ctrl, ...shift })]) {
      const got = captureBinding(e, false) as { binding: string };
      expect(match(e, false, assignBinding({}, 'duplicate', got.binding))).toBe('duplicate');
    }
  });
});

describe('overrides', () => {
  it('takes a binding from its owner, keeping the owner other keys', () => {
    const o = assignBinding({}, 'duplicate', 'Backspace');
    expect(o).toEqual({ duplicate: ['Backspace'], delete: ['Delete'] });
    expect(match(ev('Backspace', 'Backspace'), false, o)).toBe('duplicate');
    expect(match(ev('d', 'KeyD', ctrl), false, o)).toBeNull();
  });

  it('gives a default back on reset', () => {
    const o = assignBinding({}, 'tool.pen', 'V');
    expect(o).toEqual({ 'tool.pen': ['V'], 'tool.select': [] });
    const r = resetBinding(o, 'tool.select');
    expect(r.lost).toEqual(['tool.pen']);
    expect(r.overrides).toEqual({ 'tool.pen': [] });
    expect(resetBinding(r.overrides, 'tool.pen').overrides).toEqual({});
  });

  it('drops overrides that equal the defaults', () => {
    expect(assignBinding(assignBinding({}, 'duplicate', 'J'), 'duplicate', 'Mod+D')).toEqual({});
  });

  it('prefers a user binding over a default on the same key', () => {
    const b = resolveBindings({ duplicate: ['G'] });
    expect(b.get('insertGraph')).toEqual([]);
  });

  it('validates stored data', () => {
    expect(sanitizeOverrides(null)).toEqual({});
    expect(sanitizeOverrides({ bindings: [] })).toEqual({});
    const raw = JSON.parse(
      '{"bindings":{"__proto__":["K"],"nope":["K"],"undo":["Mod+W","k",7,"K"],"redo":["K"],"delete":[],"duplicate":["Mod+C"],"lock":"L"}}',
    );
    expect(sanitizeOverrides(raw)).toEqual({ undo: ['K'], delete: [] });
  });
});

describe('the saved keymap', () => {
  beforeEach(() => {
    saveOverrides({});
    resetKeymapCache();
  });

  it('translates default hints to the current binding', () => {
    expect(hintKeys('Mod+D')).toBe('Mod+D');
    expect(hintKeys('Delete')).toBe('Delete');
    expect(hintKeys('Mod+C')).toBe('Mod+C');
    saveOverrides(assignBinding({}, 'duplicate', 'J'));
    expect(bindingsOf('duplicate')).toEqual(['J']);
    expect(hintKeys('Mod+D')).toBe('J');
    saveOverrides(assignBinding({}, 'tool.pen', 'Mod+D'));
    expect(hintKeys('Mod+D')).toBe('');
  });
});

describe('hold', () => {
  beforeEach(() => {
    resetKeymap();
    resetKeymapCache();
  });

  it('is offered for tools only', () => {
    expect(holdable('tool.eraser')).toBe(true);
    expect(holdable('undo')).toBe(false);
    setHold('undo', true);
    expect(isHold('undo')).toBe(false);
  });

  it('is remembered beside the bindings and survives rebinding', () => {
    expect(isHold('tool.eraser')).toBe(false);
    setHold('tool.eraser', true);
    saveOverrides(assignBinding({}, 'tool.eraser', 'F8'));
    expect(readStored(KEYMAP_KEY)).toEqual({ bindings: { 'tool.eraser': ['F8'] }, hold: ['tool.eraser'] });
    resetKeymapCache();
    expect(isHold('tool.eraser')).toBe(true);
    expect(bindingsOf('tool.eraser')).toEqual(['F8']);
    setHold('tool.eraser', false);
    expect(readStored(KEYMAP_KEY)).toEqual({ bindings: { 'tool.eraser': ['F8'] } });
  });

  it('counts as a change and goes with Reset all', () => {
    expect(keymapChanged()).toBe(false);
    setHold('tool.hand', true);
    expect(keymapChanged()).toBe(true);
    resetKeymap();
    expect(isHold('tool.hand')).toBe(false);
    expect(keymapChanged()).toBe(false);
  });

  it('validates stored data', () => {
    expect(sanitizeHolds({ hold: ['tool.pen', 'undo', 'nope', 7, 'tool.pen'] })).toEqual(['tool.pen']);
    expect(sanitizeHolds({ hold: 'tool.pen' })).toEqual([]);
    expect(sanitizeHolds(null)).toEqual([]);
  });

  it('knows which binding matched and what it needs', () => {
    const bindings = resolveBindings(assignBinding({}, 'tool.eraser', 'Mod+Shift+E'));
    expect(matchBinding(ev('E', 'KeyE', { ...ctrl, ...shift }), bindings, false)).toEqual({ id: 'tool.eraser', binding: 'Mod+Shift+E' });
    // Shift is ignored where nothing uses it: the binding that matched has none.
    expect(matchBinding(ev('V', 'KeyV', shift), resolveBindings({}), false)).toEqual({ id: 'tool.select', binding: 'V' });
    expect(bindingModifiers('Mod+Shift+E')).toEqual({ mod: true, alt: false, shift: true });
    expect(bindingModifiers('E')).toEqual({ mod: false, alt: false, shift: false });
  });
});

describe('app prefs', () => {
  beforeEach(() => resetAppPrefsCache());

  it('remembers the wheel mode and rejects junk', () => {
    setWheelMode('pan');
    expect(wheelMode()).toBe('pan');
    setWheelMode('auto');
    expect(sanitizeAppPrefs({ wheel: 'spin' })).toEqual({ wheel: 'auto', equation: false });
    expect(sanitizeAppPrefs('zoom')).toEqual({ wheel: 'auto', equation: false });
  });
});
