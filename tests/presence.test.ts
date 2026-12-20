/**
 * Live presence: the pure pieces of src/collab/presence.ts and peersbar.ts
 * (pointer motion, placement, selection outlines, throttled reporting, the
 * people row's grouping and wording). The DOM layers are checked by hand in a
 * browser harness.
 */
import { describe, expect, it } from 'vitest';
import { LIVE_MAX_SELECTION, LIVE_PRESENCE_MS, type LivePeer } from '../server/protocol-live';
import type { LiveSync } from '../src/collab/livesync';
import {
  barLabel,
  changeNotice,
  cursorOf,
  listNames,
  peopleOf,
  personKey,
  roleLabel,
  selectionOf,
  stackOf,
} from '../src/collab/peersbar';
import {
  CursorMotion,
  IDLE_MS,
  MAX_GLIDE_MS,
  PresenceReporter,
  cursorPoint,
  edgePoint,
  inkOn,
  luminance,
  outlineCorners,
  peerColor,
  peerName,
  placeCursor,
  roundWorld,
  sameIds,
  selectionShape,
  type PresencePeer,
  type PresenceSource,
  type ReporterClock,
} from '../src/collab/presence';
import type { WBElement } from '../src/core/types';

// The engine must fit the narrow interface presence depends on.
const fits = (s: LiveSync): PresenceSource => s;
void fits;

const peer = (id: string, over: Partial<LivePeer> = {}): LivePeer => ({
  peer: id,
  userId: `u-${id}`,
  name: `Name ${id}`,
  avatar: 0,
  color: '#0090ff',
  canEdit: true,
  ...over,
});
const state = (info: LivePeer, cursor: readonly [number, number] | null = null, selection: readonly string[] = []): PresencePeer => ({
  info,
  cursor,
  selection,
});

const rect = (id: string, x: number, y: number, w: number, h: number, rotation = 0): WBElement =>
  ({ id, type: 'rect', x, y, w, h, rotation, style: {} }) as unknown as WBElement;

describe('names and colours', () => {
  it('calls a person by their name, or Guest', () => {
    expect(peerName({ name: 'Ana' })).toBe('Ana');
    expect(peerName({ name: '  ' })).toBe('Guest');
    expect(peerName({ name: '' })).toBe('Guest');
  });

  it('keeps valid colours and replaces others', () => {
    expect(peerColor({ color: '#E5484D' })).toBe('#E5484D');
    expect(peerColor({ color: 'red' })).toMatch(/^#[0-9a-f]{6}$/i);
    expect(peerColor({ color: 'url(x)' })).not.toContain('url');
  });

  it('picks a readable text colour for every palette colour', () => {
    expect(luminance('#ffffff')).toBeCloseTo(1, 5);
    expect(luminance('#000000')).toBe(0);
    expect(inkOn('#ffffff')).not.toBe('#ffffff');
    expect(inkOn('#111111')).toBe('#ffffff');
    const palette = ['#e5484d', '#0090ff', '#30a46c', '#f76b15', '#8e4ec6', '#12a594', '#d6409f', '#3e63dd', '#ad7f58', '#e54666', '#5b5bd6', '#978365'];
    for (const c of palette) {
      const l = luminance(c);
      const ink = inkOn(c);
      const contrast = ink === '#ffffff' ? 1.05 / (l + 0.05) : (l + 0.05) / (luminance(ink) + 0.05);
      // Bold 12 px labels: at least the large-text level.
      expect(contrast, c).toBeGreaterThanOrEqual(3);
    }
  });
});

describe('cursor values', () => {
  it('accepts only two finite numbers', () => {
    expect(cursorPoint([1, 2])).toEqual({ x: 1, y: 2 });
    expect(cursorPoint(null)).toBeNull();
    expect(cursorPoint([1])).toBeNull();
    expect(cursorPoint([1, Number.NaN])).toBeNull();
    expect(cursorPoint([1, Infinity])).toBeNull();
    expect(cursorPoint(['1', 2])).toBeNull();
  });

  it('rounds to half a screen pixel at any zoom', () => {
    expect(roundWorld({ x: 10.26, y: -3.74 }, 1)).toEqual([10.5, -3.5]);
    expect(roundWorld({ x: 10.26, y: -3.74 }, 10)).toEqual([10.25, -3.75]);
    const [x] = roundWorld({ x: 1.23456789e-9, y: 0 }, 1e10);
    expect(Math.abs(x - 1.23456789e-9)).toBeLessThanOrEqual(0.5e-10);
    expect(roundWorld({ x: 5, y: 5 }, Number.NaN)).toEqual([5, 5]);
  });
});

describe('CursorMotion', () => {
  it('appears where it is, without a glide', () => {
    const m = new CursorMotion();
    expect(m.position(0)).toBeNull();
    m.update({ x: 10, y: 10 }, 100);
    expect(m.position(100)).toEqual({ x: 10, y: 10 });
    expect(m.moving(100)).toBe(false);
  });

  it('glides between updates at the pace they come, and catches up by the next one', () => {
    const m = new CursorMotion();
    m.update({ x: 0, y: 0 }, 0);
    m.update({ x: 80, y: 0 }, 80);
    expect(m.moving(80)).toBe(true);
    expect(m.position(80)).toEqual({ x: 0, y: 0 });
    expect(m.position(120)!.x).toBeCloseTo(40);
    expect(m.position(160)).toEqual({ x: 80, y: 0 });
    expect(m.moving(160)).toBe(false);
  });

  it('never lags more than MAX_GLIDE_MS behind the newest update', () => {
    const m = new CursorMotion();
    m.update({ x: 0, y: 0 }, 0);
    m.update({ x: 100, y: 0 }, 110);
    expect(m.position(110 + MAX_GLIDE_MS)).toEqual({ x: 100, y: 0 });
    // After a pause the room's pace is assumed.
    m.update({ x: 200, y: 0 }, 5000);
    expect(m.position(5000 + LIVE_PRESENCE_MS)).toEqual({ x: 200, y: 0 });
    expect(m.position(5000 + LIVE_PRESENCE_MS / 2)!.x).toBeCloseTo(150);
  });

  it('starts a new glide from where it is drawn, not from the old target', () => {
    const m = new CursorMotion();
    m.update({ x: 0, y: 0 }, 0);
    m.update({ x: 100, y: 0 }, 80);
    m.update({ x: 100, y: 100 }, 120); // halfway through the first glide
    const p = m.position(120)!;
    expect(p.x).toBeCloseTo(50);
    expect(p.y).toBeCloseTo(0);
  });

  it('jumps with reduced motion', () => {
    const m = new CursorMotion();
    m.update({ x: 0, y: 0 }, 0);
    m.update({ x: 100, y: 0 }, 80, false);
    expect(m.position(80)).toEqual({ x: 100, y: 0 });
    expect(m.moving(80)).toBe(false);
  });

  it('disappears on null and reappears without gliding from the old spot', () => {
    const m = new CursorMotion();
    m.update({ x: 0, y: 0 }, 0);
    m.update(null, 50);
    expect(m.position(50)).toBeNull();
    m.update({ x: 500, y: 500 }, 900);
    expect(m.position(900)).toEqual({ x: 500, y: 500 });
  });

  it('records when it last moved (a repeated position is no movement)', () => {
    const m = new CursorMotion();
    m.update({ x: 1, y: 1 }, 10);
    m.update({ x: 1, y: 1 }, 5000);
    expect(m.lastMoved).toBe(10);
    m.update({ x: 2, y: 1 }, 6000);
    expect(m.lastMoved).toBe(6000);
    expect(IDLE_MS).toBeGreaterThan(10_000);
  });
});

describe('placement', () => {
  const vp = { w: 800, h: 600 };
  it('places world points on screen with the camera', () => {
    expect(placeCursor({ x: 15, y: 20 }, { x: 10, y: 10, z: 2 }, vp)).toEqual({ kind: 'in', x: 10, y: 20 });
  });

  it('puts points beyond the view on its edge, towards them', () => {
    const p = placeCursor({ x: 5000, y: 300 }, { x: 0, y: 0, z: 1 }, vp, 10)!;
    expect(p.kind).toBe('edge');
    expect(p.x).toBeCloseTo(790);
    expect(p.y).toBeCloseTo(300);
    const q = edgePoint({ x: -400, y: -300 }, vp, 10);
    // Along the line from the centre: corner-ish, inside the inset.
    expect(q.x).toBeGreaterThanOrEqual(10 - 1e-9);
    expect(q.y).toBeGreaterThanOrEqual(10 - 1e-9);
    expect(q.x === 10 || q.y === 10).toBe(true);
  });

  it('draws nothing on a board without size or for non-finite points', () => {
    expect(placeCursor({ x: 1, y: 1 }, { x: 0, y: 0, z: 1 }, { w: 0, h: 0 })).toBeNull();
    expect(placeCursor({ x: Infinity, y: 1 }, { x: 0, y: 0, z: 1 }, vp)).toBeNull();
  });
});

describe('selection outlines', () => {
  const cam = { x: 0, y: 0, z: 1 };
  const vp = { w: 400, h: 300 };

  it('grows the box by the pad and follows rotation', () => {
    const c = outlineCorners(rect('a', 10, 10, 20, 10), cam, 2);
    expect(c[0]).toEqual({ x: 8, y: 8 });
    expect(c[2]).toEqual({ x: 32, y: 22 });
    const r = outlineCorners(rect('b', 0, 0, 20, 10, Math.PI / 2), cam, 0);
    // Rotated a quarter turn about its centre (10, 5): nw goes to the top right.
    expect(r[0].x).toBeCloseTo(15);
    expect(r[0].y).toBeCloseTo(-5);
  });

  it('skips elements that no longer exist and ones off screen', () => {
    const els = new Map([
      ['a', rect('a', 10, 30, 20, 10)],
      ['far', rect('far', 5000, 5000, 10, 10)],
    ]);
    const s = selectionShape(['a', 'gone', 'far'], (id) => els.get(id), cam, vp, 3);
    expect(s.count).toBe(1);
    expect(s.d.startsWith('M7 27')).toBe(true);
    expect(s.anchor).toEqual({ x: 7, y: 27 });
    expect(selectionShape(['gone'], (id) => els.get(id), cam, vp).d).toBe('');
    expect(selectionShape(['gone'], (id) => els.get(id), cam, vp).anchor).toBeNull();
  });

  it('keeps the label anchor on the board', () => {
    const els = new Map([['a', rect('a', -50, -50, 100, 100)]]);
    const s = selectionShape(['a'], (id) => els.get(id), cam, vp, 0);
    expect(s.anchor!.x).toBeGreaterThanOrEqual(0);
    expect(s.anchor!.y).toBeGreaterThan(0);
  });

  it('copes with huge zooms', () => {
    const els = new Map([['a', rect('a', -1, -1, 2, 2)]]);
    const s = selectionShape(['a'], (id) => els.get(id), { x: -0.001, y: -0.001, z: 1e9 }, vp, 3);
    expect(s.count).toBe(1);
    expect(s.d).not.toMatch(/e\+|NaN|Infinity/);
  });

  it('handles 50 people with 200 elements each quickly', () => {
    const els = new Map<string, WBElement>();
    for (let i = 0; i < 10_000; i++) els.set(`e${i}`, rect(`e${i}`, (i % 100) * 5, Math.floor(i / 100) * 3, 4, 2, i * 0.01));
    const ids = [...els.keys()];
    const t0 = performance.now();
    for (let p = 0; p < 50; p++) selectionShape(ids.slice(p * 200, p * 200 + 200), (id) => els.get(id), cam, vp);
    expect(performance.now() - t0).toBeLessThan(200);
  });
});

describe('PresenceReporter', () => {
  const fakeClock = () => {
    let t = 1000;
    const timers: { at: number; fn: () => void; id: number }[] = [];
    let next = 1;
    const clock: ReporterClock = {
      now: () => t,
      setTimeout: (fn, ms) => {
        const id = next++;
        timers.push({ at: t + ms, fn, id });
        return id;
      },
      clearTimeout: (h) => {
        const i = timers.findIndex((x) => x.id === h);
        if (i >= 0) timers.splice(i, 1);
      },
    };
    const advance = (ms: number): void => {
      t += ms;
      for (;;) {
        timers.sort((a, b) => a.at - b.at);
        const first = timers[0];
        if (!first || first.at > t) break;
        timers.shift();
        first.fn();
      }
    };
    return { clock, advance, pending: () => timers.length };
  };

  it('sends at once, then at most once per interval, always ending with the newest', () => {
    const { clock, advance } = fakeClock();
    const sent: unknown[] = [];
    const r = new PresenceReporter((c, s) => sent.push([c, s]), 66, clock);
    r.update([1, 1], []);
    expect(sent).toEqual([[[1, 1], []]]);
    r.update([2, 2], []);
    r.update([3, 3], []);
    expect(sent.length).toBe(1);
    advance(66);
    expect(sent).toEqual([
      [[1, 1], []],
      [[3, 3], []],
    ]);
  });

  it('sends nothing when nothing changed', () => {
    const { clock, advance } = fakeClock();
    const sent: unknown[] = [];
    const r = new PresenceReporter((c, s) => sent.push([c, s]), 66, clock);
    r.update([1, 1], ['a']);
    advance(100);
    r.update([1, 1], ['a']);
    advance(100);
    r.update([1, 1], ['a'].slice());
    advance(100);
    expect(sent.length).toBe(1);
    r.update(null, ['a']);
    expect(sent.length).toBe(2);
    advance(100);
    r.update(null, ['a']);
    expect(sent.length).toBe(2);
    r.update(null, []);
    expect(sent.at(-1)).toEqual([null, []]);
  });

  it('caps selections', () => {
    const { clock } = fakeClock();
    let got: readonly string[] = [];
    const r = new PresenceReporter((_c, s) => (got = s), 66, clock);
    r.update(null, Array.from({ length: LIVE_MAX_SELECTION + 50 }, (_, i) => `e${i}`));
    expect(got.length).toBe(LIVE_MAX_SELECTION);
  });

  it('stops after dispose', () => {
    const { clock, advance, pending } = fakeClock();
    const sent: unknown[] = [];
    const r = new PresenceReporter((c, s) => sent.push([c, s]), 66, clock);
    r.update([1, 1], []);
    r.update([2, 2], []);
    r.dispose();
    expect(pending()).toBe(0);
    advance(200);
    r.update([3, 3], []);
    expect(sent.length).toBe(1);
  });

  it('compares id lists by value', () => {
    expect(sameIds(['a', 'b'], ['a', 'b'])).toBe(true);
    expect(sameIds(['a', 'b'], ['b', 'a'])).toBe(false);
    expect(sameIds([], [])).toBe(true);
  });
});

describe('people', () => {
  it('groups tabs by person, leaves this user out, and keeps the order people came in', () => {
    const you = peer('me', { userId: 'u-1' });
    const list = peopleOf(
      [
        state(peer('a', { userId: 'u-2', name: 'Ana' }), [1, 2]),
        state(peer('me2', { userId: 'u-1', name: 'Me' })),
        state(peer('g1', { userId: '', name: 'Guest' })),
        state(peer('a2', { userId: 'u-2', name: 'Ana', canEdit: false }), null, ['x']),
        state(peer('g2', { userId: '', name: '' })),
      ],
      you,
    );
    expect(list.map((p) => p.key)).toEqual(['user:u-2', 'peer:g1', 'peer:g2']);
    expect(list[0].peers.length).toBe(2);
    expect(list[0].canEdit).toBe(true);
    expect(list[2].name).toBe('Guest');
    expect(cursorOf(list[0])).toEqual({ x: 1, y: 2 });
    expect(selectionOf(list[0])).toEqual(['x']);
    expect(cursorOf(list[1])).toBeNull();
  });

  it('leaves out a guest tab that is this one', () => {
    const you = peer('g1', { userId: '' });
    expect(peopleOf([state(peer('g1', { userId: '' })), state(peer('g2', { userId: '' }))], you).map((p) => p.key)).toEqual(['peer:g2']);
    expect(personKey({ userId: '', peer: 'x' })).toBe('peer:x');
  });

  it('collapses past the limit into "+N", which takes a place', () => {
    const six = [1, 2, 3, 4, 5, 6];
    expect(stackOf(six, 4)).toEqual({ shown: [1, 2, 3], more: 3 });
    expect(stackOf(six.slice(0, 4), 4)).toEqual({ shown: [1, 2, 3, 4], more: 0 });
    expect(stackOf(six, 2)).toEqual({ shown: [1], more: 5 });
    expect(stackOf(six, 0)).toEqual({ shown: [], more: 6 });
  });

  it('writes plain lists and labels', () => {
    expect(listNames(['Ana'])).toBe('Ana');
    expect(listNames(['Ana', 'Ben'])).toBe('Ana and Ben');
    expect(listNames(['Ana', 'Ben', 'Cleo'])).toBe('Ana, Ben and Cleo');
    expect(listNames(['Ana', 'Ben', 'Cleo', 'Dan'])).toBe('Ana, Ben, Cleo and 1 other');
    expect(listNames(['A', 'B', 'C', 'D', 'E'])).toBe('A, B, C and 2 others');
    expect(barLabel([{ name: 'Ana' }, { name: 'Guest' }])).toBe('People on this board: Ana and Guest');
    expect(roleLabel(true)).toBe('Editor');
    expect(roleLabel(false)).toBe('Viewer');
  });

  it('announces who came and went', () => {
    const m = (...pairs: [string, string][]) => new Map(pairs);
    expect(changeNotice(m(), m(['a', 'Ana']))).toBe('Ana joined.');
    expect(changeNotice(m(['a', 'Ana']), m())).toBe('Ana left.');
    expect(changeNotice(m(['a', 'Ana']), m(['b', 'Ben']))).toBe('Ben joined. Ana left.');
    expect(changeNotice(m(), m(['a', 'A'], ['b', 'B'], ['c', 'C'], ['d', 'D']))).toBe('4 people joined.');
    expect(changeNotice(m(['a', 'Ana']), m(['a', 'Ana']))).toBe('');
  });
});
