/**
 * What account mode keeps in the browser's localStorage: who was signed in and
 * which board was open last, (as hashes) which browser boards were copied into
 * an account, and that signing in was offered once. Nothing secret, never board
 * contents or the API key.
 * Every access is guarded (localStorage may be missing, blocked or full).
 */
export const POINTER_KEY = 'quickwb.account';

export interface AccountPointer {
  readonly username: string;
  readonly boardId?: string;
}

export function readPointer(): AccountPointer | null {
  try {
    const raw = globalThis.localStorage?.getItem(POINTER_KEY);
    if (typeof raw !== 'string') return null;
    const v = JSON.parse(raw) as { username?: unknown; boardId?: unknown } | null;
    if (!v || typeof v.username !== 'string' || v.username === '') return null;
    return typeof v.boardId === 'string' ? { username: v.username, boardId: v.boardId } : { username: v.username };
  } catch {
    return null;
  }
}

export function writePointer(pointer: AccountPointer): void {
  try {
    const clean = { username: pointer.username, boardId: pointer.boardId };
    globalThis.localStorage?.setItem(POINTER_KEY, JSON.stringify(clean));
  } catch {
    // Only a convenience: the next visit opens the newest board instead.
  }
}

export function clearPointer(): void {
  try {
    globalThis.localStorage?.removeItem(POINTER_KEY);
  } catch {
    // Storage is unusable; nothing was stored either.
  }
}

const COPIED_KEY = 'quickwb.copied';
/** Older entries are forgotten: then the question merely comes again. */
const COPIED_MAX = 200;

export interface Copied {
  /** hashText() of the account and the content that was copied. */
  readonly print: string;
  /** The board it went into. */
  readonly boardId: string;
}

/** Every copy made (older versions stored a single one). */
export function readCopied(): Copied[] {
  try {
    const v = JSON.parse(globalThis.localStorage?.getItem(COPIED_KEY) ?? 'null') as unknown;
    return (Array.isArray(v) ? v : [v]).flatMap((c: Partial<Copied> | null) =>
      c && typeof c.print === 'string' && typeof c.boardId === 'string' ? [{ print: c.print, boardId: c.boardId }] : [],
    );
  } catch {
    return [];
  }
}

export function writeCopied(copied: Copied): void {
  try {
    const list = [...readCopied().filter((c) => c.print !== copied.print), copied].slice(-COPIED_MAX);
    globalThis.localStorage?.setItem(COPIED_KEY, JSON.stringify(list));
  } catch {
    // Then the question comes again, which costs a click.
  }
}

export const PROMPTED_KEY = 'quickwb.signin-prompted';

/**
 * True the first time it is called in this browser. False, too, when that cannot
 * be remembered: asking on every visit would be worse than not asking.
 */
export function firstVisit(): boolean {
  try {
    const storage = globalThis.localStorage;
    if (!storage || storage.getItem(PROMPTED_KEY) !== null) return false;
    storage.setItem(PROMPTED_KEY, '1');
    return true;
  } catch {
    return false;
  }
}
