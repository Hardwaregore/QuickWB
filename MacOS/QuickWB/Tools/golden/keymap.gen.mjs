// core/keymap.ts as it behaves on a Mac. The native app reserves fewer keys (only a browser needs the rest), so
// `reserved` lists every chord and the Swift test names the ones that became free; the other tables avoid those.
import {
  COMMANDS, assignBinding, bindingModifiers, canonicalBinding, captureBinding, eventBindings, matchBinding, reservedReason, resetBinding, resolveBindings,
  sanitizeHolds, sanitizeOverrides,
} from '../../../../src/core/keymap.ts';
import { rng, writeFixture } from './lib.mjs';

const rand = rng(77);
const int = (n) => Math.floor(rand() * n);
const pick = (list) => list[int(list.length)];
const chance = (p) => rand() < p;

const NAMED = ['Enter', 'Delete', 'Backspace', 'Home', 'End', 'PageUp', 'PageDown', 'Insert', 'Escape', 'Tab', 'Space', 'ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown',
  ...Array.from({ length: 12 }, (_, i) => `F${i + 1}`)];
const CHARS = [...'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789`-=[]\\;\',./?+_!@#$%^&*(){}|:"<>~'];

const reserved = [];
for (const key of [...NAMED, ...CHARS]) {
  for (let m = 0; m < 8; m++) {
    const text = `${m & 1 ? 'Mod+' : ''}${m & 2 ? 'Alt+' : ''}${m & 4 ? 'Shift+' : ''}${key}`;
    reserved.push([text, reservedReason(text)]);
  }
}

const texts = ['', '+', 'Mod+', 'Mod++', 'Shift+', 'Alt+Mod+K', 'Mod+Shift+Alt+K', 'mod+k', 'k', 'Mod+k', 'Mod+Alt+Shift+k', 'enter', 'PAGEUP', 'arrowleft', 'f12', 'F13', 'ab', ' ', 'Mod+ ', '\t', '\n',
  'Mod+\n', '\u00a0', '\u200b', '\u00df', 'Shift+\u00df', '\u0149', '\u00e9', 'e\u0301', '\u0301', 'Mod+\u0301', '\u{1F600}', '\u{1F468}\u200d\u{1F469}', '\u0436', 'Mod+\u0436', '\ufb01', '\u01c6', '\ue000', '\u0378', '\u4e2d',
  'Mod+Enter ', 'Dead', 'Unidentified', '1', 'Shift+!'];
const canonical = texts.map((t) => [t, canonicalBinding(t), bindingModifiers(t)]);

// ---- events: [key, code, flags (1 meta, 2 ctrl, 4 alt, 8 shift)]
const event = ([key, code, m]) => ({ key, code, metaKey: !!(m & 1), ctrlKey: !!(m & 2), altKey: !!(m & 4), shiftKey: !!(m & 8) });
const CODES = [...[...'ABCDEFGHIJKLMNOPQRSTUVWXYZ'].map((c) => `Key${c}`), ...[...'0123456789'].flatMap((c) => [`Digit${c}`, `Numpad${c}`]), 'Equal', 'Minus', 'BracketLeft', 'BracketRight', 'Slash', 'Quote',
  'NumpadAdd', 'NumpadSubtract', 'Digit', 'Digit12', 'KeyAB', 'Key1', 'Numpad', ''];
const KEYS = [...CHARS, ...[...'abcdefghijklmnopqrstuvwxyz'], ...NAMED.filter((k) => k !== 'Space'), ' ', 'Dead', 'Unidentified', 'Shift', 'Control', 'Alt', 'Meta', 'CapsLock', 'Fn',
  '\u00fc', '\u00e0', '\u02da', '\u00df', '\u0436', '\u4e2d', '\u{1F600}', 'F13', 'MediaPlayPause'];
const raw = [];
for (let i = 0; i < 26; i++) for (const m of [0, 1, 4, 8, 9]) raw.push([String.fromCharCode((m & 8 ? 65 : 97) + i), `Key${String.fromCharCode(65 + i)}`, m]);
for (let i = 0; i < 1400; i++) raw.push([pick(KEYS), pick(CODES), int(16)]);

const free = new Set(reserved.filter(([, why]) => why?.includes('browser')).map(([t]) => t));
// Still reserved in the native app: those behave the same.
const KEPT = /^(F11|Mod\+Shift\+[3456]|Mod\+(Shift\+)?[WNQ,`]|Mod\+[HM])$|^(Alt\+|Shift\+|Mod\+)*F11$/;
const differs = (binding) => free.has(binding) && !KEPT.test(binding);

const some = () => {
  const n = int(4);
  let o = {};
  for (let i = 0; i < n; i++) o = assignBinding(o, pick(COMMANDS).id, pick(POOL));
  return o;
};
const POOL = [...COMMANDS.flatMap((c) => c.defaults), 'K', 'Shift+K', 'Mod+K', 'Alt+K', 'F2', 'F8', 'Shift+2', '2', 'Mod+Alt+K', 'J', ';', 'Mod+Shift+E', 'Home', '\u00c9'];
const events = raw.map((r) => {
  const e = event(r);
  const overrides = chance(0.5) ? {} : some();
  const captured = captureBinding(e, true);
  // The chord a refusal is about, so that the dropped ones can be told apart.
  const chord = captured && 'refused' in captured && captured.refused.includes('browser') ? eventBindings(e, true) : [];
  return { e: r, all: eventBindings(e, true), captured, ...(chord.some(differs) ? { freed: true } : {}), overrides, match: matchBinding(e, resolveBindings(overrides), true) };
});

// ---- overrides
const JUNK = [null, 7, '', 'Mod+W', 'Mod+C', 'Escape', 'nope', 'k', 'mod+k', 'x'.repeat(41), {}, [], 'Tab', 'Mod+Shift+3', 'Mod+H'];
const stored = [null, 5, 'x', [], {}, { bindings: null }, { bindings: [] }, { bindings: 'x' }, { hold: null }, { hold: {} }, { hold: 'tool.pen' }];
for (let i = 0; i < 160; i++) {
  const bindings = {};
  for (let k = 0; k < 1 + int(6); k++) {
    const id = chance(0.9) ? pick(COMMANDS).id : pick(['nope', 'tool.nope', 'toString', '']);
    bindings[id] = chance(0.1) ? pick(JUNK) : Array.from({ length: int(7) }, () => (chance(0.4) ? pick(JUNK) : pick(POOL)));
  }
  stored.push({ bindings, hold: Array.from({ length: int(5) }, () => (chance(0.7) ? pick(COMMANDS).id : pick(['nope', 7, null, 'tool.pen']))) });
}
const sanitized = stored.map((v) => {
  const overrides = sanitizeOverrides(v);
  return { in: v, overrides, holds: sanitizeHolds(v), bindings: Object.fromEntries(resolveBindings(overrides)) };
});

// ---- assigning and resetting, one after the other
const edits = [];
for (let n = 0; n < 40; n++) {
  let o = {};
  const steps = [];
  for (let k = 0; k < 14; k++) {
    const id = pick(COMMANDS).id;
    if (chance(0.7)) {
      const binding = pick(POOL);
      o = assignBinding(o, id, binding);
      steps.push({ id, binding, overrides: o });
    } else {
      const r = resetBinding(o, id);
      o = r.overrides;
      steps.push({ id, overrides: o, lost: [...r.lost].sort() });
    }
  }
  edits.push(steps);
}

writeFixture('keymap', { commands: COMMANDS, reserved, canonical, events, sanitized, edits });
