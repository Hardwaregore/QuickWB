/**
 * How the account page writes sizes, dates, money and shares, and the
 * arithmetic of its number-with-unit input. DOM-free.
 */

/** One step of a number-with-unit input: `factor` base units make one of these. */
export interface Unit {
  readonly id: string;
  readonly label: string;
  readonly factor: number;
}

const KB = 1024;

/** Storage limits are typed in megabytes or gigabytes and kept in bytes. */
export const STORAGE_UNITS: readonly Unit[] = [
  { id: 'mb', label: 'MB', factor: KB ** 2 },
  { id: 'gb', label: 'GB', factor: KB ** 3 },
];

/** Money is typed in dollars and kept in cents (protocol-ai.ts SpendLimits). */
export const DOLLARS: readonly Unit[] = [{ id: 'usd', label: '$', factor: 100 }];

/** At most `digits` decimals, without trailing zeros. */
function trimmed(value: number, digits: number): string {
  return String(Number(value.toFixed(digits)));
}

/** "0 bytes", "512 bytes", "3.4 MB", "182 MB", "1.5 GB": powers of 1024, one decimal below 10. */
export function formatBytes(bytes: number): string {
  const size = Number.isFinite(bytes) && bytes > 0 ? bytes : 0;
  if (size < KB) return `${Math.round(size)} ${Math.round(size) === 1 ? 'byte' : 'bytes'}`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let value = size / KB;
  let unit = 0;
  // 1023.96 MB would print as "1024 MB": move on while the rounded number has four digits.
  while (unit < units.length - 1 && Math.round(value * 10) / 10 >= KB) {
    value /= KB;
    unit++;
  }
  return `${trimmed(value, value < 10 ? 1 : 0)} ${units[unit]}`;
}

export interface Usage {
  /** 0..1, or null when there is no limit to measure against. */
  readonly ratio: number | null;
  /** "9%"; "under 1%" for something that is not nothing; '' without a limit. */
  readonly percent: string;
  /** 'near' from 85% of the limit, 'full' from 100%. */
  readonly level: 'ok' | 'near' | 'full';
}

/**
 * How full `quota` is. A quota of 0 is a limit nothing fits in (full, as the
 * server treats it); only a negative or non-finite one means no limit.
 */
export function usage(used: number, quota: number): Usage {
  const bytes = Number.isFinite(used) && used > 0 ? used : 0;
  if (!Number.isFinite(quota) || quota < 0) return { ratio: null, percent: '', level: 'ok' };
  if (quota === 0) return { ratio: 1, percent: '100%', level: 'full' };
  const ratio = Math.min(1, bytes / quota);
  const whole = Math.floor(ratio * 100);
  const percent = bytes > 0 && whole < 1 ? 'under 1%' : `${whole}%`;
  return { ratio, percent, level: bytes >= quota ? 'full' : ratio >= 0.85 ? 'near' : 'ok' };
}

/** "12 March 2026" in the reader's own language; '' for no date. */
export function formatDay(ms: number, locale?: string): string {
  if (!Number.isFinite(ms) || ms <= 0) return '';
  try {
    return new Intl.DateTimeFormat(locale, { day: 'numeric', month: 'long', year: 'numeric' }).format(new Date(ms));
  } catch {
    return new Date(ms).toISOString().slice(0, 10);
  }
}

/**
 * How many calendar days in the reader's time zone lie between `then` and
 * `now` (0 = the same day; negative when `then` is later). Whole days across a
 * change of the clocks, so that "yesterday" matches the dates shown beside it.
 */
export function calendarDays(then: number, now: number): number {
  const a = new Date(then);
  const b = new Date(now);
  const midnight = (d: Date): number => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  return Math.round((midnight(b) - midnight(a)) / 86_400_000);
}

/** "today", "yesterday", "5 days ago" (calendar days), then the date: for "last used" and the like. `never` is said for 0. */
export function formatAgo(ms: number, now: number, never = 'never', locale?: string): string {
  if (!Number.isFinite(ms) || ms <= 0) return never;
  const days = calendarDays(ms, now);
  if (days <= 0) return 'today';
  if (days === 1) return 'yesterday';
  if (days < 30) return `${days} days ago`;
  return formatDay(ms, locale);
}

/** "$0.05", "$12", "$1,250.50". */
export function formatCents(cents: number): string {
  const value = (Number.isFinite(cents) ? Math.max(0, Math.round(cents)) : 0) / 100;
  return `$${value.toLocaleString('en-US', { minimumFractionDigits: Number.isInteger(value) ? 0 : 2, maximumFractionDigits: 2 })}`;
}

/** "1 board", "3 boards". */
export function count(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`;
}

/**
 * The unit a stored value reads best in: the largest one that shows it with
 * at most two decimals, else the smallest.
 */
export function pickUnit(base: number, units: readonly Unit[]): Unit {
  const sorted = [...units].sort((a, b) => b.factor - a.factor);
  for (const unit of sorted) {
    const value = base / unit.factor;
    if (value >= 1 && Math.abs(value * 100 - Math.round(value * 100)) < 1e-6) return unit;
  }
  return sorted[sorted.length - 1]!;
}

/** The text of `base` in `unit`: at most two decimals, none when whole. */
export function unitText(base: number, unit: Unit): string {
  return trimmed(base / unit.factor, 2);
}

export type UnitValue =
  /** Nothing typed: "no limit" / "the default". */
  | { readonly kind: 'empty' }
  | { readonly kind: 'value'; readonly base: number }
  | { readonly kind: 'invalid'; readonly reason: string };

/**
 * What the user typed, in base units (whole numbers). A comma is read as the
 * decimal mark. `min` and `max` are in base units.
 */
export function parseUnitValue(text: string, unit: Unit, limits: { readonly min?: number; readonly max?: number } = {}): UnitValue {
  const clean = text.trim().replace(/\s+/g, '');
  if (clean === '') return { kind: 'empty' };
  if (!/^\d+([.,]\d+)?$|^[.,]\d+$/.test(clean)) return { kind: 'invalid', reason: 'Enter a number.' };
  const base = Math.round(Number(clean.replace(',', '.')) * unit.factor);
  if (!Number.isSafeInteger(base)) return { kind: 'invalid', reason: 'That number is too large.' };
  const min = limits.min ?? 0;
  if (base < min) return { kind: 'invalid', reason: `Enter at least ${unitText(min, unit)}.` };
  if (limits.max !== undefined && base > limits.max) return { kind: 'invalid', reason: `Enter at most ${unitText(limits.max, unit)}.` };
  return { kind: 'value', base };
}
