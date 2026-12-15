/**
 * What account mode keeps in the browser's localStorage: who was signed in and
 * which board was open last, and (as a hash) which browser board was last
 * copied into an account. Nothing secret, never board contents or the API key.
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

export interface Copied {
  /** hashText() of the account and the content that was copied. */
  readonly print: string;
  /** The board it went into. */
  readonly boardId: string;
}

export function readCopied(): Copied | null {
  try {
    const v = JSON.parse(globalThis.localStorage?.getItem(COPIED_KEY) ?? 'null') as Partial<Copied> | null;
    return v && typeof v.print === 'string' && typeof v.boardId === 'string' ? { print: v.print, boardId: v.boardId } : null;
  } catch {
    return null;
  }
}

export function writeCopied(copied: Copied): void {
  try {
    globalThis.localStorage?.setItem(COPIED_KEY, JSON.stringify(copied));
  } catch {
    // Then the question comes again, which costs a click.
  }
}
