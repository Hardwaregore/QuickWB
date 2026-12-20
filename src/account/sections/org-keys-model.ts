/**
 * The DOM-free half of an organization's "Shared API keys" tab
 * (org-keys.ts): money (limits are cents on the wire, spending is millionths
 * of a dollar, "micros"), reading what was typed into a money field, what a
 * limit or a grant says in words, the order and filtering of lists, and the
 * drafts of the forms. Everything here is integer arithmetic on strings and
 * whole numbers, so no amount ever shows a floating-point artefact.
 * Tested in tests/keysui.test.ts.
 */
import type { AiTool } from '../../../server/protocol';
import { API_KEY_MAX, KEY_LABEL_MAX, type KeyGrant, type PooledKey, type PoolStatus, type Spend, type SpendLimits } from '../../../server/protocol-ai';

/** One cent is 10 000 micros (protocol-ai.ts: costs in micros, limits in cents). */
export const MICROS_PER_CENT = 10_000;
/** The largest limit the server takes: $1,000,000 (server/aipool.ts LIMIT_CENTS_MAX). */
export const LIMIT_CENTS_MAX = 100_000_000;

export type SpendWindow = 'day' | 'week' | 'month';
export const WINDOWS: readonly SpendWindow[] = ['day', 'week', 'month'];

/** The rolling windows the server counts in, as people read them. */
export const WINDOW_LABELS: Readonly<Record<SpendWindow, string>> = {
  day: 'Last 24 hours',
  week: 'Last 7 days',
  month: 'Last 30 days',
};
/** "Per day" etc.: the label of a limit field. */
export const LIMIT_LABELS: Readonly<Record<SpendWindow, string>> = {
  day: 'Per day',
  week: 'Per week',
  month: 'Per month',
};
const LIMIT_WORDS: Readonly<Record<SpendWindow, string>> = { day: 'a day', week: 'a week', month: 'a month' };

/** The names of the AI tools an organization can turn on and off. */
export const TOOL_LABELS: Readonly<Record<AiTool, string>> = {
  solve: 'Solve',
  handwriting: 'Handwriting to LaTeX',
  annotate: 'Writing on the board',
  figures: 'LaTeX figures',
};

export function limitOf(limits: SpendLimits, w: SpendWindow): number | null {
  return w === 'day' ? limits.dailyCents : w === 'week' ? limits.weeklyCents : limits.monthlyCents;
}

export function limitsFrom(values: Readonly<Record<SpendWindow, number | null>>): SpendLimits {
  return { dailyCents: values.day, weeklyCents: values.week, monthlyCents: values.month };
}

export function limitsEqual(a: SpendLimits | null, b: SpendLimits | null): boolean {
  if (a === null || b === null) return a === b;
  return WINDOWS.every((w) => limitOf(a, w) === limitOf(b, w));
}

// ------------------------------------------------------------------ money

/** 1234567 -> "1,234,567". */
function grouped(whole: number): string {
  return String(whole).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

/** A whole number of cents as dollars with two decimals: 500 -> "$5.00", 123456 -> "$1,234.56". */
export function formatCentsExact(cents: number): string {
  const c = Number.isFinite(cents) && cents > 0 ? Math.round(cents) : 0;
  return `$${grouped(Math.floor(c / 100))}.${String(c % 100).padStart(2, '0')}`;
}

/**
 * Micros as dollars. Two decimals from a cent up ("$0.40", "$1,250.00");
 * below a cent, up to four decimals so that a small request is not "$0.00"
 * ("$0.0035", "$0.005"), and "under $0.0001" for less than that. `down`
 * rounds down to whole cents instead (what is left: never more than there is).
 */
export function formatMicros(micros: number, o: { readonly down?: boolean } = {}): string {
  const m = Number.isFinite(micros) && micros > 0 ? Math.round(micros) : 0;
  if (o.down) return formatCentsExact(Math.floor(m / MICROS_PER_CENT));
  if (m === 0) return '$0.00';
  if (m < MICROS_PER_CENT) {
    // In units of $0.0001 (100 micros).
    const units = Math.round(m / 100);
    if (units === 0) return 'under $0.0001';
    if (units < 100) return `$0.${String(units).padStart(4, '0').replace(/0{1,2}$/, '')}`;
  }
  return formatCentsExact(Math.round(m / MICROS_PER_CENT));
}

export function centsToMicros(cents: number): number {
  return cents * MICROS_PER_CENT;
}

/** What is left of a limit in micros (never below 0); null = no limit. */
export function remainingMicros(limitCents: number | null, spentMicros: number): number | null {
  if (limitCents === null) return null;
  return Math.max(0, centsToMicros(limitCents) - Math.max(0, spentMicros));
}

/** A limit in words: "$5.00 a day", "no daily limit". */
export function limitText(limits: SpendLimits, w: SpendWindow): string {
  const cents = limitOf(limits, w);
  if (cents === null) return `no ${w === 'day' ? 'daily' : w === 'week' ? 'weekly' : 'monthly'} limit`;
  return `${formatCentsExact(cents)} ${LIMIT_WORDS[w]}`;
}

/** All three: "$5.00 a day, $20.00 a week, no monthly limit"; "No limit" when none has one. */
export function describeLimits(limits: SpendLimits): string {
  if (WINDOWS.every((w) => limitOf(limits, w) === null)) return 'No limit';
  const text = WINDOWS.map((w) => limitText(limits, w)).join(', ');
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/** A window with a limit of nothing makes a key give nothing at all (server/aipool.ts grantsNothing). */
export function grantsNothing(limits: SpendLimits): boolean {
  return WINDOWS.some((w) => limitOf(limits, w) === 0);
}

// ------------------------------------------------------------------ typed amounts

export type Amount =
  | { readonly kind: 'empty' }
  | { readonly kind: 'value'; readonly cents: number }
  | { readonly kind: 'invalid'; readonly reason: string };

/**
 * A money field's text in whole cents, without floating point: "5", "2.50",
 * "$12", "0,5" (a comma before one or two digits is a decimal mark),
 * "1,250.00" (commas between thousands). More than two decimals that are not
 * zeros is refused rather than rounded.
 */
export function parseAmount(text: string): Amount {
  let clean = text.trim().replace(/\s+/g, '').replace(/^\$/, '');
  if (clean === '') return { kind: 'empty' };
  if (/^\d{1,3}(,\d{3})+(\.\d*)?$/.test(clean)) clean = clean.replace(/,/g, '');
  else if (/^\d*,\d{1,2}$/.test(clean)) clean = clean.replace(',', '.');
  const m = /^(\d*)(?:\.(\d*))?$/.exec(clean);
  if (!m || (m[1] === '' && (m[2] ?? '') === '')) return { kind: 'invalid', reason: 'Enter an amount in dollars, such as 5 or 2.50.' };
  const whole = (m[1] ?? '').replace(/^0+(?=\d)/, '');
  let frac = m[2] ?? '';
  if (frac.length > 2) {
    if (/[^0]/.test(frac.slice(2))) return { kind: 'invalid', reason: 'Use at most two decimals.' };
    frac = frac.slice(0, 2);
  }
  if (whole.length > 9) return { kind: 'invalid', reason: `Enter at most ${formatCentsExact(LIMIT_CENTS_MAX)}.` };
  const cents = Number(whole || '0') * 100 + Number(frac.padEnd(2, '0'));
  if (cents > LIMIT_CENTS_MAX) return { kind: 'invalid', reason: `Enter at most ${formatCentsExact(LIMIT_CENTS_MAX)}.` };
  return { kind: 'value', cents };
}

/** Cents as they go back into a money field: "5", "2.50", "" for none. */
export function amountText(cents: number | null): string {
  if (cents === null) return '';
  const c = Math.max(0, Math.round(cents));
  const rest = c % 100;
  return rest === 0 ? String(Math.floor(c / 100)) : `${Math.floor(c / 100)}.${String(rest).padStart(2, '0')}`;
}

export type LimitTexts = Readonly<Record<SpendWindow, string>>;
export type LimitErrors = Partial<Record<SpendWindow, string>>;

export function limitTexts(limits: SpendLimits | null): LimitTexts {
  return { day: amountText(limits?.dailyCents ?? null), week: amountText(limits?.weeklyCents ?? null), month: amountText(limits?.monthlyCents ?? null) };
}

/**
 * Three typed limits. `required`: every window needs an amount (a key's
 * defaults); otherwise an empty window means no limit (a member's own).
 */
export function readLimits(texts: LimitTexts, required: boolean): { readonly limits: SpendLimits } | { readonly errors: LimitErrors } {
  const errors: LimitErrors = {};
  const values: Record<SpendWindow, number | null> = { day: null, week: null, month: null };
  for (const w of WINDOWS) {
    const got = parseAmount(texts[w]);
    if (got.kind === 'invalid') errors[w] = got.reason;
    else if (got.kind === 'empty') {
      if (required) errors[w] = 'Enter an amount; 0 is allowed.';
    } else values[w] = got.cents;
  }
  return Object.keys(errors).length ? { errors } : { limits: limitsFrom(values) };
}

// ------------------------------------------------------------------ the key's name and the key itself

/** '' when fine, else what is wrong. Mirrors the server's checks (server/aipool.ts parseLabel). */
export function labelProblem(label: string): string {
  const clean = label.trim();
  if (clean === '') return 'Give the key a name, such as “Maths club key”.';
  if ([...clean].length > KEY_LABEL_MAX) return `Use at most ${KEY_LABEL_MAX} characters.`;
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(clean)) return 'The name has characters that cannot be used.';
  return '';
}

/** '' when it looks like a key the server takes (server/aipool.ts parseApiKey). */
export function apiKeyProblem(key: string): string {
  const clean = key.trim();
  if (clean === '') return 'Paste the API key.';
  if (/\s/.test(clean)) return 'An API key has no spaces in it.';
  if (clean.length < 8 || clean.length > API_KEY_MAX || !/^[\x21-\x7e]+$/.test(clean)) return 'That does not look like an API key.';
  return '';
}

/** The last four characters the server keeps readable (PooledKey.hint), as shown. */
export function hintText(hint: string): string {
  return hint ? `Ends in ${hint}` : 'Key hidden';
}

// ------------------------------------------------------------------ what a key is to the reader

export type KeyState = 'off' | 'not-for-you' | 'nothing' | 'active';

/** What a key does for the reader right now. */
export function keyState(key: PooledKey): KeyState {
  if (!key.enabled) return 'off';
  if (!key.you.enabled) return 'not-for-you';
  if (grantsNothing(key.you.limits)) return 'nothing';
  return 'active';
}

/** The key's line about the reader: "For you: $5.00 a day, ..." or why it gives nothing. */
export function grantSummary(key: PooledKey): string {
  switch (keyState(key)) {
    case 'off':
      return key.mine ? 'Turned off: nobody can use it' : 'Turned off by the person who shared it';
    case 'not-for-you':
      return 'Not for you';
    case 'nothing':
      return 'Gives you nothing: one of your limits is $0.00';
    case 'active':
      return `For you: ${describeLimits(key.you.limits).replace(/^N/, 'n')}`;
  }
}

/** "You spent $0.40 in 30 days". */
export function spentSummary(spent: Spend, who = 'You'): string {
  return `${who} spent ${formatMicros(spent.month)} in 30 days`;
}

// ------------------------------------------------------------------ the pool

export interface WindowView {
  readonly window: SpendWindow;
  readonly label: string;
  readonly limitCents: number | null;
  readonly spentMicros: number;
  /** null = no limit. */
  readonly leftMicros: number | null;
  /** The big number: "$4.60 left", "No limit". */
  readonly headline: string;
  /** The line under it: "$0.40 of $5.00 spent", "$0.40 spent". */
  readonly detail: string;
}

/** The three windows of what the reader can still spend. */
export function poolWindows(pool: Pick<PoolStatus, 'limits' | 'spent'>): WindowView[] {
  return WINDOWS.map((w) => {
    const limitCents = limitOf(pool.limits, w);
    const spentMicros = pool.spent[w];
    const leftMicros = remainingMicros(limitCents, spentMicros);
    return {
      window: w,
      label: WINDOW_LABELS[w],
      limitCents,
      spentMicros,
      leftMicros,
      headline: leftMicros === null ? 'No limit' : `${formatMicros(leftMicros, { down: true })} left`,
      detail: limitCents === null ? `${formatMicros(spentMicros)} spent` : `${formatMicros(spentMicros)} of ${formatCentsExact(limitCents)} spent`,
    };
  });
}

export type PoolState = 'ready' | 'used-up' | 'no-tools' | 'no-keys';

export function poolState(pool: PoolStatus): PoolState {
  if (pool.keys === 0) return 'no-keys';
  if (pool.tools.length === 0) return 'no-tools';
  return pool.available ? 'ready' : 'used-up';
}

// ------------------------------------------------------------------ lists

function nameKey(user: { readonly displayName: string; readonly username: string }): string {
  return (user.displayName.trim() || user.username).toLocaleLowerCase();
}

/** The reader's own keys first, then by name, then oldest first. */
export function sortKeys(keys: readonly PooledKey[]): PooledKey[] {
  return [...keys].sort((a, b) => Number(b.mine) - Number(a.mine) || a.label.localeCompare(b.label) || a.createdAt - b.createdAt);
}

/** The reader first, then everyone by name. */
export function sortGrants(grants: readonly KeyGrant[], meId: string): KeyGrant[] {
  return [...grants].sort((a, b) => Number(b.user.id === meId) - Number(a.user.id === meId) || nameKey(a.user).localeCompare(nameKey(b.user)) || a.user.username.localeCompare(b.user.username));
}

const fold = (s: string): string => s.normalize('NFD').replace(/\p{M}/gu, '').toLocaleLowerCase();

/** The grants whose name or username contains every word of `query` (case and accents ignored). */
export function filterGrants(grants: readonly KeyGrant[], query: string): KeyGrant[] {
  const words = fold(query).split(/\s+/).filter(Boolean);
  if (words.length === 0) return [...grants];
  return grants.filter((g) => {
    const hay = fold(`${g.user.displayName} ${g.user.username} @${g.user.username}`);
    return words.every((w) => hay.includes(w));
  });
}

/** From how many people a filter box is worth having. */
export const FILTER_FROM = 8;

// ------------------------------------------------------------------ a member's row

export interface GrantDraft {
  readonly enabled: boolean;
  /** 'default' = the key's defaults; 'own' = the three below. */
  readonly mode: 'default' | 'own';
  readonly texts: LimitTexts;
}

export function draftOf(grant: Pick<KeyGrant, 'enabled' | 'custom' | 'limits'>): GrantDraft {
  return { enabled: grant.enabled, mode: grant.custom ? 'own' : 'default', texts: limitTexts(grant.custom ? grant.limits : null) };
}

export type DraftChange =
  | { readonly type: 'mode'; readonly mode: 'default' | 'own'; readonly defaults: SpendLimits }
  | { readonly type: 'text'; readonly window: SpendWindow; readonly text: string }
  | { readonly type: 'enabled'; readonly enabled: boolean };

/** The draft after a change. Choosing own limits starts from the key's defaults when nothing is typed yet. */
export function updateDraft(draft: GrantDraft, change: DraftChange): GrantDraft {
  switch (change.type) {
    case 'enabled':
      return { ...draft, enabled: change.enabled };
    case 'text':
      return { ...draft, texts: { ...draft.texts, [change.window]: change.text } };
    case 'mode': {
      const blank = WINDOWS.every((w) => draft.texts[w] === '');
      return { ...draft, mode: change.mode, texts: change.mode === 'own' && blank ? limitTexts(change.defaults) : draft.texts };
    }
  }
}

/** What would be sent: `limits` null = the key's defaults. */
export function readDraft(draft: GrantDraft): { readonly grant: { readonly enabled: boolean; readonly limits: SpendLimits | null } } | { readonly errors: LimitErrors } {
  if (draft.mode === 'default') return { grant: { enabled: draft.enabled, limits: null } };
  const got = readLimits(draft.texts, false);
  return 'errors' in got ? got : { grant: { enabled: draft.enabled, limits: got.limits } };
}

/** True when saving the draft would change the member's grant. A draft that does not parse counts as changed (Save then says why). */
export function draftChanged(draft: GrantDraft, grant: Pick<KeyGrant, 'enabled' | 'custom' | 'limits'>): boolean {
  if (draft.enabled !== grant.enabled) return true;
  if ((draft.mode === 'own') !== grant.custom) return true;
  if (draft.mode === 'default') return false;
  const got = readDraft(draft);
  return 'errors' in got || !limitsEqual(got.grant.limits, grant.limits);
}

/** A member's limits in a row: "Key defaults" or their own. */
export function grantLimitsText(grant: Pick<KeyGrant, 'custom' | 'limits'>): string {
  return grant.custom ? `Own limits: ${describeLimits(grant.limits).replace(/^N/, 'n')}` : 'Key defaults';
}

/** What a member spent, window by window: "$0.40 today, $1.20 this week, $3.00 in 30 days". */
export function spentWindowsText(spent: Spend): string {
  return `Spent ${formatMicros(spent.day)} in 24 hours, ${formatMicros(spent.week)} in 7 days, ${formatMicros(spent.month)} in 30 days`;
}
