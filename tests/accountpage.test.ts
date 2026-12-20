/**
 * The DOM-free logic of the account page: where the address points and how
 * history entries are counted (page/paths.ts), how sizes, dates and money are
 * written and typed (page/format.ts), the arithmetic of cropping a profile
 * picture (page/crop.ts), and the section registry's own rules.
 */
import { describe, expect, it } from 'vitest';
import { AVATAR_MAX_SIDE } from '../server/protocol';
import { AVATAR_SIDE, centredCrop, clampCrop, cropRect, cropSide, encodeSteps, MAX_ZOOM, outputSide, panCrop, zoomCrop } from '../src/account/page/crop';
import {
  count,
  DOLLARS,
  calendarDays,
  formatAgo,
  formatBytes,
  formatCents,
  formatDay,
  parseUnitValue,
  pickUnit,
  STORAGE_UNITS,
  unitText,
  usage,
} from '../src/account/page/format';
import {
  arrivedDepth,
  DEPTH_KEY,
  depthOf,
  groupSections,
  hashOfPath,
  isMarked,
  markAt,
  pathOfHash,
  resolveSection,
  ROOT_PATH,
  samePath,
  SECTION_GROUPS,
  type SectionGroup,
} from '../src/account/page/paths';
import { SECTIONS, type SectionContext } from '../src/account/sections/index';
import { hashFor, parseHash } from '../src/home/route';

const KB = 1024;
const MB = KB * KB;
const GB = MB * KB;

describe('the account page address', () => {
  it('names a section, and what is below it, after #account', () => {
    expect(pathOfHash('#account')).toEqual(ROOT_PATH);
    expect(pathOfHash('#account/security')).toEqual({ section: 'security', rest: [] });
    expect(pathOfHash('#account/organizations/org_1/keys')).toEqual({ section: 'organizations', rest: ['org_1', 'keys'] });
    // Not the account page's.
    for (const other of ['', '#home', '#board', '#board/abc', '#accounts', '#s/token']) expect(pathOfHash(other)).toBeNull();
  });

  it('still opens the page when what follows #account/ is not a path', () => {
    for (const odd of ['#account/', '#account/a b', '#account/<script>', '#account/../x', '#account/a/b/c/d/e', `#account/${'x'.repeat(65)}`]) {
      expect(parseHash(odd)).toEqual({ view: 'account' });
      expect(pathOfHash(odd)).toEqual(ROOT_PATH);
    }
    expect(hashFor({ view: 'account', section: 'a b' })).toBe('#account');
    expect(hashFor({ view: 'account', section: 'security' })).toBe('#account/security');
  });

  it('leaves the first section out of the address, unless something follows it', () => {
    expect(hashOfPath(ROOT_PATH, 'profile')).toBe('#account');
    expect(hashOfPath({ section: 'profile', rest: [] }, 'profile')).toBe('#account');
    expect(hashOfPath({ section: 'profile', rest: ['picture'] }, 'profile')).toBe('#account/profile/picture');
    expect(hashOfPath({ section: 'admin', rest: [] }, 'profile')).toBe('#account/admin');
    expect(hashOfPath({ section: 'admin', rest: ['people'] }, 'profile')).toBe('#account/admin/people');
    // Without knowing the first section every section is named.
    expect(hashOfPath({ section: 'profile', rest: [] })).toBe('#account/profile');
  });

  it('goes there and back', () => {
    for (const hash of ['#account/ai', '#account/admin/server', '#account/organizations/o-1/members']) {
      expect(hashOfPath(pathOfHash(hash)!, 'profile')).toBe(hash);
    }
  });

  it('compares paths part by part', () => {
    expect(samePath({ section: 'admin', rest: ['people'] }, { section: 'admin', rest: ['people'] })).toBe(true);
    expect(samePath({ section: 'admin', rest: ['people'] }, { section: 'admin', rest: [] })).toBe(false);
    expect(samePath({ section: 'admin', rest: ['people'] }, { section: 'admin', rest: ['server'] })).toBe(false);
    expect(samePath({ section: 'admin', rest: [] }, { section: 'ai', rest: [] })).toBe(false);
  });
});

describe('counting history entries, so Back leaves the page in one step', () => {
  it('marks an entry with its distance from the one the page was opened at', () => {
    expect(markAt(0)).toEqual({ [DEPTH_KEY]: 0 });
    expect(markAt(3)).toEqual({ [DEPTH_KEY]: 3 });
    expect(depthOf(markAt(3))).toBe(3);
    expect(isMarked(markAt(0))).toBe(true);
    // Never a mark that cannot be read back.
    for (const bad of [-1, 1.5, NaN, Infinity, 10_000]) expect(markAt(bad)).toEqual({ [DEPTH_KEY]: 0 });
  });

  it('reads anything else as no mark', () => {
    for (const state of [null, undefined, 'x', 7, [], {}, { [DEPTH_KEY]: '2' }, { [DEPTH_KEY]: -1 }, { [DEPTH_KEY]: 2.5 }, { [DEPTH_KEY]: 1e9 }]) {
      expect(isMarked(state)).toBe(false);
      expect(depthOf(state)).toBe(0);
    }
  });

  it('takes a marked entry at its word: back and forward', () => {
    expect(arrivedDepth(markAt(1), 2)).toBe(1);
    expect(arrivedDepth(markAt(3), 2)).toBe(3);
    expect(arrivedDepth(markAt(0), 4)).toBe(0);
  });

  it('counts an entry the browser made by itself as one move further on', () => {
    // A typed address or a plain link: a new entry, with no state.
    expect(arrivedDepth(null, 0)).toBe(1);
    expect(arrivedDepth(null, 2)).toBe(3);
    expect(arrivedDepth({ other: true }, 5)).toBe(6);
  });

  it('walks a visit: three sections, back twice, a typed address, then out', () => {
    // The page opens: depth 0. Each move adds one.
    let depth = 0;
    const entries: unknown[] = [markAt(depth)];
    for (let i = 0; i < 2; i++) entries.push(markAt(++depth));
    expect(depth).toBe(2);
    // Browser back, twice.
    depth = arrivedDepth(entries[1], depth);
    depth = arrivedDepth(entries[0], depth);
    expect(depth).toBe(0);
    // A typed address makes an unmarked entry after the current one.
    depth = arrivedDepth(null, depth);
    expect(depth).toBe(1);
    // The page's Back goes depth + 1 entries back: to where it was opened from.
    expect(depth + 1).toBe(2);
  });
});

describe('the navigation', () => {
  const sections: readonly { readonly id: string; readonly group?: SectionGroup; readonly unlisted?: boolean }[] = [
    { id: 'profile', group: 'you' },
    { id: 'ai' },
    { id: 'organizations', group: 'sharing' },
    { id: 'admin', group: 'server' },
    { id: 'danger', group: 'danger' },
    { id: 'security', group: 'you' },
    { id: 'kit', group: 'server', unlisted: true },
  ];

  it('lists sections group by group, in the order they were registered', () => {
    expect(groupSections(sections).map((g) => g.map((s) => s.id))).toEqual([
      ['profile', 'ai', 'security'],
      ['organizations'],
      ['admin', 'kit'],
      ['danger'],
    ]);
    // No empty groups.
    expect(groupSections([{ id: 'x', group: 'danger' as const }])).toEqual([[{ id: 'x', group: 'danger' }]]);
    expect(groupSections([])).toEqual([]);
    expect(SECTION_GROUPS[SECTION_GROUPS.length - 1]).toBe('danger');
  });

  it('opens the named section, else the first one listed', () => {
    expect(resolveSection(sections, 'admin')).toEqual({ section: sections[3], known: true });
    expect(resolveSection(sections, null)).toEqual({ section: sections[0], known: true });
    expect(resolveSection(sections, 'nonsense')).toEqual({ section: sections[0], known: false });
    expect(resolveSection([], 'admin')).toEqual({ section: null, known: false });
  });

  it('opens an unlisted section only by its name', () => {
    expect(resolveSection(sections, 'kit').section?.id).toBe('kit');
    const hiddenFirst = [{ id: 'kit', unlisted: true }, { id: 'profile' }];
    expect(resolveSection(hiddenFirst, null).section?.id).toBe('profile');
    expect(resolveSection(hiddenFirst, 'gone').section?.id).toBe('profile');
    expect(resolveSection([{ id: 'kit', unlisted: true }], null).section).toBeNull();
  });
});

describe('the sections', () => {
  /** Only what visible() may look at. */
  const ctxFor = (role: 'user' | 'admin'): SectionContext =>
    ({ user: { id: 'u1', username: 'ada', displayName: '', avatar: 0, role }, session: { signupAllowed: true, signup: 'open', features: { latex: false } } }) as unknown as SectionContext;
  const idsFor = (role: 'user' | 'admin', listedOnly = true): string[] =>
    SECTIONS.filter((s) => s.visible(ctxFor(role)) && !(listedOnly && s.unlisted)).map((s) => s.id);

  it('have ids that are addresses, each once', () => {
    const ids = SECTIONS.map((s) => s.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const section of SECTIONS) {
      expect(section.id).toMatch(/^[a-z0-9-]{1,64}$/);
      expect(section.label.trim()).not.toBe('');
      expect(pathOfHash(hashOfPath({ section: section.id, rest: [] }))).toEqual({ section: section.id, rest: [] });
    }
  });

  it('start with the profile and end, apart from everything else, with the danger zone', () => {
    const listed = idsFor('user');
    expect(listed).toEqual(['profile', 'ai', 'security', 'organizations', 'connections', 'danger']);
    const groups = groupSections(SECTIONS.filter((s) => listed.includes(s.id)));
    expect(groups[groups.length - 1]!.map((s) => s.id)).toEqual(['danger']);
    expect(hashOfPath({ section: 'profile', rest: [] }, listed[0])).toBe('#account');
  });

  it('show Admin to admins only', () => {
    expect(idsFor('user')).not.toContain('admin');
    expect(idsFor('admin')).toContain('admin');
    // Someone who is not an admin and types its address gets the first section.
    const forUser = SECTIONS.filter((s) => s.visible(ctxFor('user')));
    expect(resolveSection(forUser, 'admin')).toMatchObject({ section: { id: 'profile' }, known: false });
  });

  it('keep the kit page out of the navigation', () => {
    expect(idsFor('admin')).not.toContain('kit');
    for (const section of SECTIONS.filter((s) => s.unlisted)) expect(section.id).toBe('kit');
  });
});

describe('sizes, dates and money', () => {
  it('writes bytes in the unit that reads best', () => {
    expect(formatBytes(0)).toBe('0 bytes');
    expect(formatBytes(1)).toBe('1 byte');
    expect(formatBytes(512)).toBe('512 bytes');
    expect(formatBytes(1023)).toBe('1023 bytes');
    expect(formatBytes(KB)).toBe('1 KB');
    expect(formatBytes(1536)).toBe('1.5 KB');
    expect(formatBytes(3.44 * MB)).toBe('3.4 MB');
    expect(formatBytes(182 * MB)).toBe('182 MB');
    expect(formatBytes(1.5 * GB)).toBe('1.5 GB');
    expect(formatBytes(2 * GB)).toBe('2 GB');
    expect(formatBytes(3 * KB * GB)).toBe('3 TB');
    // Never "1024 MB".
    expect(formatBytes(GB - 1)).toBe('1 GB');
    expect(formatBytes(1023.96 * MB)).toBe('1 GB');
    // Nonsense is nothing.
    for (const bad of [-5, NaN, Infinity]) expect(formatBytes(bad)).toBe('0 bytes');
  });

  it('measures use against a limit', () => {
    expect(usage(0, 2 * GB)).toEqual({ ratio: 0, percent: '0%', level: 'ok' });
    expect(usage(1, 2 * GB)).toMatchObject({ percent: 'under 1%', level: 'ok' });
    expect(usage(0.5 * GB, 2 * GB)).toEqual({ ratio: 0.25, percent: '25%', level: 'ok' });
    expect(usage(1.7 * GB, 2 * GB)).toMatchObject({ percent: '85%', level: 'near' });
    expect(usage(1.999 * GB, 2 * GB)).toMatchObject({ percent: '99%', level: 'near' });
    expect(usage(2 * GB, 2 * GB)).toEqual({ ratio: 1, percent: '100%', level: 'full' });
    expect(usage(5 * GB, 2 * GB)).toEqual({ ratio: 1, percent: '100%', level: 'full' });
    // No limit: nothing to measure against.
    for (const quota of [-1, NaN, Infinity]) expect(usage(GB, quota)).toEqual({ ratio: null, percent: '', level: 'ok' });
  });

  it('usage: a limit of 0 is full, not unlimited (the server then refuses every save)', () => {
    expect(usage(0, 0)).toEqual({ ratio: 1, percent: '100%', level: 'full' });
    expect(usage(GB, 0)).toEqual({ ratio: 1, percent: '100%', level: 'full' });
    expect(usage(NaN, GB)).toEqual({ ratio: 0, percent: '0%', level: 'ok' });
  });

  it('writes a day, and nothing for no date', () => {
    const march = Date.UTC(2026, 2, 12, 12);
    expect(formatDay(march, 'en-GB')).toBe('12 March 2026');
    expect(formatDay(march, 'en-US')).toBe('March 12, 2026');
    for (const none of [0, -1, NaN, Infinity]) expect(formatDay(none)).toBe('');
    // An unknown language falls back; it never throws.
    expect(formatDay(march, 'not a locale')).toBe('2026-03-12');
  });

  it('says how long ago', () => {
    // Noon in the machine's own zone: "today" and "yesterday" are its calendar days.
    const now = new Date(2026, 5, 20, 12).getTime();
    const day = 86_400_000;
    expect(formatAgo(now - 1000, now)).toBe('today');
    expect(formatAgo(now + 5000, now)).toBe('today');
    expect(formatAgo(now - day, now)).toBe('yesterday');
    expect(formatAgo(now - 5 * day, now)).toBe('5 days ago');
    expect(formatAgo(now - 29 * day, now)).toBe('29 days ago');
    expect(formatAgo(now - 40 * day, now, 'never', 'en-GB')).toBe('11 May 2026');
    expect(formatAgo(0, now)).toBe('never');
    expect(formatAgo(0, now, 'Never used')).toBe('Never used');
  });

  it('counts calendar days in the reader’s time, as the dates beside it do', () => {
    // Local times, whatever the machine's zone.
    const at = (d: number, h: number, m = 0) => new Date(2026, 11, d, h, m).getTime();
    // Thursday 23:50 seen on Friday 00:10: yesterday, not today.
    expect(formatAgo(at(17, 23, 50), at(18, 0, 10))).toBe('yesterday');
    // Monday 23:00 seen on Wednesday 08:00: two days, not yesterday.
    expect(formatAgo(at(14, 23), at(16, 8))).toBe('2 days ago');
    expect(formatAgo(at(16, 0, 5), at(16, 23, 55))).toBe('today');
    expect(calendarDays(at(14, 23), at(16, 8))).toBe(2);
    // Across a change of the clocks (a 23- or 25-hour day) still whole days.
    expect(calendarDays(new Date(2026, 2, 28, 12).getTime(), new Date(2026, 2, 30, 12).getTime())).toBe(2);
    expect(calendarDays(new Date(2026, 9, 24, 12).getTime(), new Date(2026, 9, 26, 12).getTime())).toBe(2);
  });

  it('writes money from cents', () => {
    expect(formatCents(0)).toBe('$0');
    expect(formatCents(5)).toBe('$0.05');
    expect(formatCents(250)).toBe('$2.50');
    expect(formatCents(1200)).toBe('$12');
    expect(formatCents(125_050)).toBe('$1,250.50');
    expect(formatCents(-3)).toBe('$0');
    expect(formatCents(NaN)).toBe('$0');
  });

  it('counts things', () => {
    expect(count(0, 'board', 'boards')).toBe('0 boards');
    expect(count(1, 'board', 'boards')).toBe('1 board');
    expect(count(12, 'board', 'boards')).toBe('12 boards');
  });
});

describe('the number-with-unit input', () => {
  const [mb, gb] = STORAGE_UNITS as [(typeof STORAGE_UNITS)[number], (typeof STORAGE_UNITS)[number]];
  const usd = DOLLARS[0]!;

  it('shows a stored value in the largest unit that keeps it short', () => {
    expect(pickUnit(5 * GB, STORAGE_UNITS).id).toBe('gb');
    expect(pickUnit(1.5 * GB, STORAGE_UNITS).id).toBe('gb');
    expect(pickUnit(500 * MB, STORAGE_UNITS).id).toBe('mb');
    // 1.001 GB would need three decimals: megabytes say it exactly.
    expect(pickUnit(1025 * MB, STORAGE_UNITS).id).toBe('mb');
    expect(pickUnit(0, STORAGE_UNITS).id).toBe('mb');
    expect(pickUnit(250, DOLLARS).id).toBe('usd');
    expect(unitText(5 * GB, gb)).toBe('5');
    expect(unitText(1.5 * GB, gb)).toBe('1.5');
    expect(unitText(500 * MB, mb)).toBe('500');
    expect(unitText(250, usd)).toBe('2.5');
    expect(unitText(1205, usd)).toBe('12.05');
  });

  it('reads what was typed into whole base units', () => {
    expect(parseUnitValue('', gb)).toEqual({ kind: 'empty' });
    expect(parseUnitValue('   ', gb)).toEqual({ kind: 'empty' });
    expect(parseUnitValue('5', gb)).toEqual({ kind: 'value', base: 5 * GB });
    expect(parseUnitValue(' 1.5 ', gb)).toEqual({ kind: 'value', base: 1.5 * GB });
    expect(parseUnitValue('1,5', gb)).toEqual({ kind: 'value', base: 1.5 * GB });
    expect(parseUnitValue('.5', gb)).toEqual({ kind: 'value', base: 0.5 * GB });
    expect(parseUnitValue('2.50', usd)).toEqual({ kind: 'value', base: 250 });
    expect(parseUnitValue('0.105', usd)).toEqual({ kind: 'value', base: 11 });
    expect(parseUnitValue('1 000', mb)).toEqual({ kind: 'value', base: 1000 * MB });
    expect(parseUnitValue('0', usd)).toEqual({ kind: 'value', base: 0 });
  });

  it('refuses what is not a number, or outside the limits, with a reason to show', () => {
    for (const bad of ['abc', '1.2.3', '-1', '1e3', '$5', '5 GB', '1,000.50', '.']) {
      expect(parseUnitValue(bad, gb)).toEqual({ kind: 'invalid', reason: 'Enter a number.' });
    }
    expect(parseUnitValue('9'.repeat(30), gb)).toEqual({ kind: 'invalid', reason: 'That number is too large.' });
    expect(parseUnitValue('0.5', usd, { min: 100 })).toEqual({ kind: 'invalid', reason: 'Enter at least 1.' });
    expect(parseUnitValue('11', gb, { max: 10 * GB })).toEqual({ kind: 'invalid', reason: 'Enter at most 10.' });
    expect(parseUnitValue('10', gb, { max: 10 * GB })).toEqual({ kind: 'value', base: 10 * GB });
  });

  it('gives back what it shows', () => {
    for (const base of [0, 1 * MB, 250 * MB, 1.25 * GB, 64 * GB]) {
      const unit = pickUnit(base, STORAGE_UNITS);
      expect(parseUnitValue(unitText(base, unit), unit)).toEqual({ kind: 'value', base });
    }
    for (const cents of [0, 5, 250, 1999, 100_000]) expect(parseUnitValue(unitText(cents, usd), usd)).toEqual({ kind: 'value', base: cents });
  });
});

describe('cropping a profile picture', () => {
  it('starts with the largest square, in the middle', () => {
    expect(centredCrop(1600, 1000)).toEqual({ zoom: 1, cx: 800, cy: 500 });
    expect(cropRect(1600, 1000, centredCrop(1600, 1000))).toEqual({ x: 300, y: 0, side: 1000 });
    expect(cropRect(600, 900, centredCrop(600, 900))).toEqual({ x: 0, y: 150, side: 600 });
    expect(cropRect(512, 512, centredCrop(512, 512))).toEqual({ x: 0, y: 0, side: 512 });
  });

  it('never lets the square leave the picture', () => {
    const inside = (w: number, h: number, crop: { zoom: number; cx: number; cy: number }): void => {
      const r = cropRect(w, h, crop);
      expect(r.x).toBeGreaterThanOrEqual(-1e-9);
      expect(r.y).toBeGreaterThanOrEqual(-1e-9);
      expect(r.x + r.side).toBeLessThanOrEqual(w + 1e-9);
      expect(r.y + r.side).toBeLessThanOrEqual(h + 1e-9);
    };
    for (const [w, h] of [[1600, 1000], [600, 900], [64, 64], [3, 4000]] as const) {
      for (const zoom of [0, 1, 2.5, MAX_ZOOM, 99]) {
        for (const [cx, cy] of [[-1e6, -1e6], [1e6, 1e6], [w / 2, h / 2], [0, h], [NaN, Infinity]] as const) inside(w, h, { zoom, cx, cy });
      }
    }
    expect(clampCrop(1000, 1000, { zoom: NaN, cx: NaN, cy: NaN })).toEqual({ zoom: 1, cx: 500, cy: 500 });
    expect(clampCrop(1000, 1000, { zoom: 99, cx: 0, cy: 0 })).toEqual({ zoom: MAX_ZOOM, cx: 125, cy: 125 });
  });

  it('moves the square against the drag, by picture pixels', () => {
    // A 1000 px square shown 250 px wide: one screen pixel is four of the picture's.
    const start = centredCrop(1600, 1000);
    const dragged = panCrop(1600, 1000, start, 50, 0, 250);
    expect(dragged).toEqual({ zoom: 1, cx: 600, cy: 500 });
    // As far as it goes, and no further.
    expect(panCrop(1600, 1000, start, 10_000, 0, 250).cx).toBe(500);
    expect(panCrop(1600, 1000, start, -10_000, 0, 250).cx).toBe(1100);
    // Zoomed in, the same drag moves it less.
    const zoomed = zoomCrop(1600, 1000, start, 2);
    expect(panCrop(1600, 1000, zoomed, 50, 20, 250)).toEqual({ zoom: 2, cx: 700, cy: 460 });
  });

  it('zooms about the middle of the square, within its limits', () => {
    const start = centredCrop(1000, 1000);
    expect(cropSide(1000, 1000, 2)).toBe(500);
    expect(zoomCrop(1000, 1000, start, 2)).toEqual({ zoom: 2, cx: 500, cy: 500 });
    expect(zoomCrop(1000, 1000, start, 0.2).zoom).toBe(1);
    expect(zoomCrop(1000, 1000, start, 50).zoom).toBe(MAX_ZOOM);
    // Zooming out near an edge brings the square back inside.
    const corner = panCrop(1000, 1000, zoomCrop(1000, 1000, start, 4), 10_000, 10_000, 250);
    expect(corner).toEqual({ zoom: 4, cx: 125, cy: 125 });
    expect(zoomCrop(1000, 1000, corner, 1)).toEqual({ zoom: 1, cx: 500, cy: 500 });
  });

  it('stores at most 512 pixels a side, and never enlarges a small picture much', () => {
    expect(AVATAR_SIDE).toBeLessThanOrEqual(AVATAR_MAX_SIDE);
    expect(outputSide(4000, 3000, centredCrop(4000, 3000))).toBe(AVATAR_SIDE);
    expect(outputSide(400, 300, centredCrop(400, 300))).toBe(300);
    expect(outputSide(4000, 3000, { zoom: 4, cx: 2000, cy: 1500 })).toBe(AVATAR_SIDE);
    expect(outputSide(1000, 1000, { zoom: 4, cx: 500, cy: 500 })).toBe(250);
    expect(outputSide(64, 64, centredCrop(64, 64))).toBe(96);
  });

  it('tries the best encoding first and ends with one that fits anything', () => {
    const steps = encodeSteps(512);
    expect(steps[0]).toEqual({ side: 512, quality: 0.9 });
    expect(steps[steps.length - 1]).toEqual({ side: 128, quality: 0.5 });
    expect(steps).toHaveLength(16);
    // Never larger than asked, never the same size twice in a row of qualities.
    expect(encodeSteps(200).map((s) => s.side)).toEqual([200, 200, 200, 200, 128, 128, 128, 128]);
    expect(encodeSteps(96).every((s) => s.side === 96)).toBe(true);
    for (const list of [steps, encodeSteps(300), encodeSteps(96)]) {
      for (let i = 1; i < list.length; i++) {
        const better = list[i - 1]!;
        const worse = list[i]!;
        expect(worse.side < better.side || (worse.side === better.side && worse.quality < better.quality)).toBe(true);
      }
    }
  });
});
