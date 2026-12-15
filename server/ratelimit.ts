/**
 * In-memory limits for the expensive or guessable routes: a fixed-window
 * attempt counter and the addresses it goes easier on, a gate that bounds how
 * many password derivations run (each costs about 128 MiB) and how many may
 * wait, and a byte budget for the bodies (uploads, board saves, downloads) held
 * in memory at once. All are bounded in size, and all forget everything on
 * restart.
 */

export interface AttemptLimits {
  /** Attempts per window for one address and username. */
  readonly perUser: number;
  /** Attempts per window for one address, over all usernames. */
  readonly perIp: number;
  /**
   * Failures per window for one username, over all addresses (rotating addresses
   * do not help). Not applied to an address that is known for the name.
   */
  readonly perName?: number;
  readonly windowMs: number;
}

export interface Limits {
  readonly login: AttemptLimits;
  readonly register: AttemptLimits;
  /** Password change and account deletion. */
  readonly password: AttemptLimits;
}

const MINUTE = 60_000;

export const DEFAULT_LIMITS: Limits = {
  login: { perUser: 10, perIp: 60, perName: 30, windowMs: 15 * MINUTE },
  register: { perUser: 10, perIp: 20, windowMs: 60 * MINUTE },
  password: { perUser: 10, perIp: 60, perName: 30, windowMs: 15 * MINUTE },
};

/** Counters kept at once; the oldest go first when a flood of names fills the table. */
const MAX_COUNTERS = 10_000;

export class RateLimiter {
  private readonly counters = new Map<string, { count: number; resetAt: number }>();
  private readonly now: () => number;

  constructor(now: () => number = Date.now) {
    this.now = now;
  }

  /** Counts one attempt. Returns 0 when it is allowed, else the ms until the window ends. */
  take(key: string, max: number, windowMs: number): number {
    const now = this.now();
    let entry = this.counters.get(key);
    if (!entry || entry.resetAt <= now) {
      this.counters.delete(key);
      if (this.counters.size >= MAX_COUNTERS) this.prune(now);
      entry = { count: 0, resetAt: now + windowMs };
      this.counters.set(key, entry);
    }
    if (entry.count >= max) return Math.max(1, entry.resetAt - now);
    entry.count++;
    return 0;
  }

  reset(key: string): void {
    this.counters.delete(key);
  }

  /** Gives back one counted attempt (it turned out to be legitimate). */
  refund(key: string): void {
    const entry = this.counters.get(key);
    if (entry && entry.count > 0) entry.count--;
  }

  private prune(now: number): void {
    for (const [key, entry] of this.counters) if (entry.resetAt <= now) this.counters.delete(key);
    for (const key of this.counters.keys()) {
      if (this.counters.size < MAX_COUNTERS) break;
      this.counters.delete(key);
    }
  }
}

const KNOWN_FOR_MS = 30 * 24 * 60 * MINUTE;
const MAX_KNOWN = 10_000;

/**
 * The addresses that recently gave a user's password. The per-name limit does
 * not apply to them, so that others cannot lock a user out of their own devices
 * by guessing at the name; the limits by address still do.
 */
export class KnownAddresses {
  /** "address name" -> when it is forgotten, oldest first. */
  private readonly until = new Map<string, number>();
  private readonly now: () => number;

  constructor(now: () => number = Date.now) {
    this.now = now;
  }

  add(address: string, name: string): void {
    const key = `${address} ${name}`;
    this.until.delete(key);
    if (this.until.size >= MAX_KNOWN) this.until.delete(this.until.keys().next().value!);
    this.until.set(key, this.now() + KNOWN_FOR_MS);
  }

  has(address: string, name: string): boolean {
    return (this.until.get(`${address} ${name}`) ?? 0) > this.now();
  }

  /** Every address of a name (its password changed, or the account is gone). */
  forget(name: string): void {
    for (const key of this.until.keys()) if (key.endsWith(` ${name}`)) this.until.delete(key);
  }
}

/** Thrown by Gate.run and ByteBudget.acquire when the queue is full. */
export class BusyError extends Error {}

/** Runs at most `concurrency` tasks at once, with at most `maxQueued` waiting. */
export class Gate {
  private running = 0;
  private readonly queue: (() => void)[] = [];
  private readonly concurrency: number;
  private readonly maxQueued: number;

  constructor(concurrency: number, maxQueued: number) {
    this.concurrency = concurrency;
    this.maxQueued = maxQueued;
  }

  async run<T>(task: () => Promise<T>): Promise<T> {
    if (this.running < this.concurrency) {
      this.running++;
    } else {
      if (this.queue.length >= this.maxQueued) throw new BusyError('Too many password checks at once.');
      // The finishing task hands its slot over, so `running` stays as it is.
      await new Promise<void>((resolve) => this.queue.push(resolve));
    }
    try {
      return await task();
    } finally {
      const next = this.queue.shift();
      if (next) next();
      else this.running--;
    }
  }
}

interface Waiter {
  readonly key: string;
  readonly cost: number;
  readonly admit: () => void;
}

/**
 * Bounds the bytes held for large bodies at once, over all users and for each
 * one. What does not fit waits its turn, so a normal client only sees a slower
 * answer. Something larger than a whole limit is let through on its own.
 */
export class ByteBudget {
  private used = 0;
  private readonly held = new Map<string, number>();
  private readonly waiting: Waiter[] = [];
  private readonly total: number;
  private readonly perKey: number;
  private readonly maxWaitingPerKey: number;

  constructor(total: number, perKey: number, maxWaitingPerKey = 32) {
    this.total = total;
    this.perKey = perKey;
    this.maxWaitingPerKey = maxWaitingPerKey;
  }

  /**
   * Resolves with the function that gives the bytes back (calling it twice is
   * harmless). `signal` abandons the wait; the promise then rejects.
   */
  acquire(key: string, bytes: number, signal?: AbortSignal): Promise<() => void> {
    const cost = Math.min(Math.max(0, bytes), this.perKey, this.total);
    return new Promise((resolve, reject) => {
      if (signal?.aborted) return reject(new BusyError('The request was abandoned.'));
      if (this.waiting.filter((w) => w.key === key).length >= this.maxWaitingPerKey) {
        return reject(new BusyError('Too many large requests at once.'));
      }
      const abandon = (): void => {
        const i = this.waiting.indexOf(waiter);
        if (i < 0) return;
        this.waiting.splice(i, 1);
        reject(new BusyError('The request was abandoned.'));
        this.pump();
      };
      const waiter: Waiter = {
        key,
        cost,
        admit: () => {
          signal?.removeEventListener('abort', abandon);
          this.used += cost;
          this.held.set(key, (this.held.get(key) ?? 0) + cost);
          let done = false;
          resolve(() => {
            if (done) return;
            done = true;
            this.used -= cost;
            const left = (this.held.get(key) ?? 0) - cost;
            if (left > 0) this.held.set(key, left);
            else this.held.delete(key);
            this.pump();
          });
        },
      };
      signal?.addEventListener('abort', abandon);
      this.waiting.push(waiter);
      this.pump();
    });
  }

  /** In order of arrival; a user at their own limit does not hold up the others. */
  private pump(): void {
    for (let i = 0; i < this.waiting.length; ) {
      const next = this.waiting[i]!;
      if ((this.held.get(next.key) ?? 0) + next.cost > this.perKey) {
        i++;
        continue;
      }
      // Waiting for the common room: nothing later may take it first.
      if (this.used + next.cost > this.total) return;
      this.waiting.splice(i, 1);
      next.admit();
    }
  }
}
