/** The DOM-free half of the "Shared API keys" tab (src/account/sections/org-keys-model.ts). */
import { describe, expect, it } from 'vitest';
import type { KeyGrant, PooledKey, PoolStatus, SpendLimits } from '../server/protocol-ai';
import type { PublicUser } from '../server/protocol';
import {
  amountText,
  apiKeyProblem,
  centsToMicros,
  describeLimits,
  draftChanged,
  draftOf,
  filterGrants,
  formatCentsExact,
  formatMicros,
  grantsNothing,
  grantSummary,
  keyState,
  labelProblem,
  LIMIT_CENTS_MAX,
  limitsEqual,
  parseAmount,
  poolState,
  poolWindows,
  readDraft,
  readLimits,
  remainingMicros,
  sortGrants,
  sortKeys,
  spentSummary,
  updateDraft,
} from '../src/account/sections/org-keys-model';

const L = (d: number | null, w: number | null, m: number | null): SpendLimits => ({ dailyCents: d, weeklyCents: w, monthlyCents: m });
const user = (id: string, username: string, displayName = ''): PublicUser => ({ id, username, displayName, avatar: 0 });
const ZERO = { day: 0, week: 0, month: 0 };

function key(over: Partial<PooledKey> = {}): PooledKey {
  return {
    id: 'k1',
    label: 'Club key',
    owner: user('u2', 'bea'),
    mine: false,
    enabled: true,
    hint: 'WXYZ',
    limits: L(500, 2000, 5000),
    you: { enabled: true, limits: L(500, 2000, 5000), spent: ZERO },
    total: null,
    createdAt: 1,
    ...over,
  };
}

function grant(u: PublicUser, over: Partial<KeyGrant> = {}): KeyGrant {
  return { user: u, enabled: true, limits: L(500, 2000, 5000), spent: ZERO, custom: false, ...over };
}

describe('money', () => {
  it('writes cents with two decimals and thousands separators', () => {
    expect(formatCentsExact(0)).toBe('$0.00');
    expect(formatCentsExact(5)).toBe('$0.05');
    expect(formatCentsExact(500)).toBe('$5.00');
    expect(formatCentsExact(123456)).toBe('$1,234.56');
    expect(formatCentsExact(LIMIT_CENTS_MAX)).toBe('$1,000,000.00');
    expect(formatCentsExact(-3)).toBe('$0.00');
    expect(formatCentsExact(Number.NaN)).toBe('$0.00');
  });

  it('writes micros without floating-point artefacts', () => {
    expect(formatMicros(0)).toBe('$0.00');
    // 0.1 + 0.2 dollars, the classic.
    expect(formatMicros(100_000 + 200_000)).toBe('$0.30');
    expect(formatMicros(10_000)).toBe('$0.01');
    expect(formatMicros(4_000_000)).toBe('$4.00');
    expect(formatMicros(1_234_567_890)).toBe('$1,234.57');
    expect(formatMicros(9_999_995)).toBe('$10.00');
  });

  it('shows more precision below a cent', () => {
    expect(formatMicros(3_500)).toBe('$0.0035');
    expect(formatMicros(5_000)).toBe('$0.005');
    expect(formatMicros(1_000)).toBe('$0.001');
    expect(formatMicros(100)).toBe('$0.0001');
    expect(formatMicros(49)).toBe('under $0.0001');
    expect(formatMicros(1)).toBe('under $0.0001');
    // Rounds up into whole cents.
    expect(formatMicros(9_990)).toBe('$0.01');
  });

  it('rounds what is left down, never up', () => {
    expect(formatMicros(19_999, { down: true })).toBe('$0.01');
    expect(formatMicros(9_999, { down: true })).toBe('$0.00');
    expect(remainingMicros(500, 1_234_567)).toBe(3_765_433);
    expect(formatMicros(remainingMicros(500, 1_234_567)!, { down: true })).toBe('$3.76');
    expect(remainingMicros(null, 5)).toBeNull();
    expect(remainingMicros(100, 5_000_000)).toBe(0);
    expect(centsToMicros(1)).toBe(10_000);
  });
});

describe('typed amounts', () => {
  it('reads dollars into whole cents', () => {
    expect(parseAmount('')).toEqual({ kind: 'empty' });
    expect(parseAmount('   ')).toEqual({ kind: 'empty' });
    expect(parseAmount('5')).toEqual({ kind: 'value', cents: 500 });
    expect(parseAmount('2.5')).toEqual({ kind: 'value', cents: 250 });
    expect(parseAmount('0.29')).toEqual({ kind: 'value', cents: 29 });
    expect(parseAmount('.5')).toEqual({ kind: 'value', cents: 50 });
    expect(parseAmount('5.')).toEqual({ kind: 'value', cents: 500 });
    expect(parseAmount('$12')).toEqual({ kind: 'value', cents: 1200 });
    expect(parseAmount(' 1 000 ')).toEqual({ kind: 'value', cents: 100_000 });
    expect(parseAmount('0')).toEqual({ kind: 'value', cents: 0 });
    expect(parseAmount('007')).toEqual({ kind: 'value', cents: 700 });
  });

  it('tells a decimal comma from a thousands comma', () => {
    expect(parseAmount('0,5')).toEqual({ kind: 'value', cents: 50 });
    expect(parseAmount('2,50')).toEqual({ kind: 'value', cents: 250 });
    expect(parseAmount('1,000')).toEqual({ kind: 'value', cents: 100_000 });
    expect(parseAmount('1,250.75')).toEqual({ kind: 'value', cents: 125_075 });
  });

  it('refuses what is not an amount, and sub-cent precision', () => {
    expect(parseAmount('abc').kind).toBe('invalid');
    expect(parseAmount('-5').kind).toBe('invalid');
    expect(parseAmount('1e3').kind).toBe('invalid');
    expect(parseAmount('.').kind).toBe('invalid');
    expect(parseAmount('1.2.3').kind).toBe('invalid');
    expect(parseAmount('1.005')).toEqual({ kind: 'invalid', reason: 'Use at most two decimals.' });
    expect(parseAmount('1.500')).toEqual({ kind: 'value', cents: 150 });
    expect(parseAmount('1000000.01').kind).toBe('invalid');
    expect(parseAmount('1000000')).toEqual({ kind: 'value', cents: LIMIT_CENTS_MAX });
    expect(parseAmount('99999999999999999999').kind).toBe('invalid');
  });

  it('writes cents back for a field', () => {
    expect(amountText(null)).toBe('');
    expect(amountText(500)).toBe('5');
    expect(amountText(250)).toBe('2.50');
    expect(amountText(5)).toBe('0.05');
    expect(amountText(0)).toBe('0');
    for (const c of [0, 1, 29, 250, 999, 123456]) expect(parseAmount(amountText(c))).toEqual({ kind: 'value', cents: c });
  });

  it('reads three limits, required or not', () => {
    expect(readLimits({ day: '5', week: '20', month: '50' }, true)).toEqual({ limits: L(500, 2000, 5000) });
    const missing = readLimits({ day: '5', week: '', month: 'x' }, true);
    expect('errors' in missing && Object.keys(missing.errors).sort()).toEqual(['month', 'week']);
    expect(readLimits({ day: '', week: '', month: '' }, false)).toEqual({ limits: L(null, null, null) });
    expect(readLimits({ day: '1', week: '', month: '3' }, false)).toEqual({ limits: L(100, null, 300) });
  });
});

describe('words', () => {
  it('describes limits', () => {
    expect(describeLimits(L(500, 2000, 5000))).toBe('$5.00 a day, $20.00 a week, $50.00 a month');
    expect(describeLimits(L(null, 2000, null))).toBe('No daily limit, $20.00 a week, no monthly limit');
    expect(describeLimits(L(null, null, null))).toBe('No limit');
  });

  it('says what a key does for the reader', () => {
    expect(keyState(key())).toBe('active');
    expect(grantSummary(key())).toBe('For you: $5.00 a day, $20.00 a week, $50.00 a month');
    expect(grantSummary(key({ you: { enabled: true, limits: L(null, null, null), spent: ZERO } }))).toBe('For you: no limit');
    expect(keyState(key({ enabled: false }))).toBe('off');
    expect(grantSummary(key({ enabled: false }))).toBe('Turned off by the person who shared it');
    expect(grantSummary(key({ enabled: false, mine: true }))).toBe('Turned off: nobody can use it');
    expect(keyState(key({ you: { enabled: false, limits: L(1, 1, 1), spent: ZERO } }))).toBe('not-for-you');
    expect(keyState(key({ you: { enabled: true, limits: L(0, 2000, 5000), spent: ZERO } }))).toBe('nothing');
    expect(grantsNothing(L(null, 0, null))).toBe(true);
    expect(grantsNothing(L(null, null, null))).toBe(false);
    expect(spentSummary({ day: 0, week: 0, month: 400_000 })).toBe('You spent $0.40 in 30 days');
  });

  it('checks the name and the key like the server', () => {
    expect(labelProblem('Club')).toBe('');
    expect(labelProblem('   ')).not.toBe('');
    expect(labelProblem('x'.repeat(60))).toBe('');
    expect(labelProblem('x'.repeat(61))).not.toBe('');
    expect(labelProblem('a\u0007b')).not.toBe('');
    expect(apiKeyProblem('sk-ant-test-0123456789')).toBe('');
    expect(apiKeyProblem(' sk-ant-test-0123456789 ')).toBe('');
    expect(apiKeyProblem('')).toBe('Paste the API key.');
    expect(apiKeyProblem('sk-ant test')).toBe('An API key has no spaces in it.');
    expect(apiKeyProblem('short')).not.toBe('');
    expect(apiKeyProblem('sk-ant-é-0123456789')).not.toBe('');
  });
});

describe('the pool', () => {
  const pool = (over: Partial<PoolStatus> = {}): PoolStatus => ({
    orgId: 'o1',
    keys: 2,
    limits: L(1000, null, 5000),
    spent: { day: 4_000_000, week: 6_000_000, month: 6_000_000 },
    available: true,
    tools: ['solve'],
    ...over,
  });

  it('gives each window what is left and what was spent', () => {
    const [day, week, month] = poolWindows(pool());
    expect(day).toMatchObject({ window: 'day', label: 'Last 24 hours', headline: '$6.00 left', detail: '$4.00 of $10.00 spent', leftMicros: 6_000_000 });
    expect(week).toMatchObject({ headline: 'No limit', detail: '$6.00 spent', leftMicros: null });
    expect(month).toMatchObject({ headline: '$44.00 left' });
  });

  it('never shows less than nothing left', () => {
    const [day] = poolWindows(pool({ spent: { day: 12_345_678, week: 0, month: 0 } }));
    expect(day!.headline).toBe('$0.00 left');
  });

  it('says why nothing can be spent', () => {
    expect(poolState(pool())).toBe('ready');
    expect(poolState(pool({ available: false }))).toBe('used-up');
    expect(poolState(pool({ tools: [] }))).toBe('no-tools');
    expect(poolState(pool({ keys: 0 }))).toBe('no-keys');
  });
});

describe('lists', () => {
  it('puts the reader’s own keys first, then by name', () => {
    const keys = [key({ id: 'a', label: 'Zeta' }), key({ id: 'b', label: 'Alpha' }), key({ id: 'c', label: 'Mine', mine: true })];
    expect(sortKeys(keys).map((k) => k.id)).toEqual(['c', 'b', 'a']);
    expect(sortKeys([])).toEqual([]);
  });

  it('puts the reader first, then everyone by name', () => {
    const grants = [grant(user('u3', 'zed')), grant(user('u1', 'me')), grant(user('u2', 'ann', 'Ann B')), grant(user('u4', 'bob', 'Ángel'))];
    expect(sortGrants(grants, 'u1').map((g) => g.user.id)).toEqual(['u1', 'u4', 'u2', 'u3']);
    expect(sortGrants([], 'u1')).toEqual([]);
  });

  it('filters by name or username, ignoring case and accents', () => {
    const grants = [grant(user('u1', 'ada', 'Ada Lovelace')), grant(user('u2', 'jose', 'José Núñez')), grant(user('u3', 'grace.h', ''))];
    expect(filterGrants(grants, '').length).toBe(3);
    expect(filterGrants(grants, 'jose nunez').map((g) => g.user.id)).toEqual(['u2']);
    expect(filterGrants(grants, 'LOVE').map((g) => g.user.id)).toEqual(['u1']);
    expect(filterGrants(grants, '@grace').map((g) => g.user.id)).toEqual(['u3']);
    expect(filterGrants(grants, 'nobody')).toEqual([]);
  });

  it('handles 200 members', () => {
    const many = Array.from({ length: 200 }, (_, i) => grant(user(`u${i}`, `user${String(i).padStart(3, '0')}`)));
    const sorted = sortGrants(many, 'u150');
    expect(sorted).toHaveLength(200);
    expect(sorted[0]!.user.id).toBe('u150');
    expect(sorted[1]!.user.username).toBe('user000');
    expect(filterGrants(many, 'user19').length).toBe(10);
  });
});

describe('a member’s limits', () => {
  const defaults = L(500, 2000, 5000);

  it('starts from the grant', () => {
    expect(draftOf(grant(user('u1', 'a')))).toEqual({ enabled: true, mode: 'default', texts: { day: '', week: '', month: '' } });
    expect(draftOf(grant(user('u1', 'a'), { custom: true, limits: L(250, null, 1000) }))).toEqual({
      enabled: true,
      mode: 'own',
      texts: { day: '2.50', week: '', month: '10' },
    });
  });

  it('prefills own limits with the key’s defaults, and keeps what was typed', () => {
    const g = grant(user('u1', 'a'));
    let d = updateDraft(draftOf(g), { type: 'mode', mode: 'own', defaults });
    expect(d.texts).toEqual({ day: '5', week: '20', month: '50' });
    expect(draftChanged(d, g)).toBe(true);
    d = updateDraft(d, { type: 'text', window: 'week', text: '' });
    expect(readDraft(d)).toEqual({ grant: { enabled: true, limits: L(500, null, 5000) } });
    d = updateDraft(d, { type: 'mode', mode: 'default', defaults });
    expect(readDraft(d)).toEqual({ grant: { enabled: true, limits: null } });
    expect(draftChanged(d, g)).toBe(false);
    d = updateDraft(d, { type: 'mode', mode: 'own', defaults });
    expect(d.texts.week).toBe('');
  });

  it('knows when nothing changed', () => {
    const g = grant(user('u1', 'a'), { custom: true, limits: L(250, null, 1000) });
    const d = draftOf(g);
    expect(draftChanged(d, g)).toBe(false);
    expect(draftChanged(updateDraft(d, { type: 'text', window: 'day', text: '2.5' }), g)).toBe(false);
    expect(draftChanged(updateDraft(d, { type: 'text', window: 'day', text: '3' }), g)).toBe(true);
    expect(draftChanged(updateDraft(d, { type: 'text', window: 'day', text: 'oops' }), g)).toBe(true);
    expect(draftChanged(updateDraft(d, { type: 'enabled', enabled: false }), g)).toBe(true);
    const bad = readDraft(updateDraft(d, { type: 'text', window: 'day', text: 'oops' }));
    expect('errors' in bad && bad.errors.day).toBeTruthy();
  });

  it('compares limits', () => {
    expect(limitsEqual(L(1, null, 3), L(1, null, 3))).toBe(true);
    expect(limitsEqual(L(1, null, 3), L(1, 2, 3))).toBe(false);
    expect(limitsEqual(null, null)).toBe(true);
    expect(limitsEqual(null, L(1, 2, 3))).toBe(false);
  });
});
