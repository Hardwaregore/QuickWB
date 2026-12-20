/**
 * Undo for the MCP tools: what each changing tool call did to a board, as the
 * operations that take it back, kept per board and access token.
 *
 * The inverse of a batch is worked out against the board as it is just before
 * the batch is applied (the same liveops.ts the room runs):
 *   put  of a new element        -> del
 *   put  over an existing one    -> put of the old element (it keeps its place)
 *   set                          -> set of the old values; fields that were absent are unset
 *   del                          -> put of the element, back above the one it sat on
 *   move                         -> move back above the one it sat on
 * in reverse order. Taking a change back is itself an ordinary edit: people on
 * the board see it happen, and under the live rules an element somebody else
 * deleted meanwhile stays deleted.
 *
 * The log lives in memory only: it holds board content in the clear, as an
 * open room does, and is gone when the server restarts. It is bounded per
 * token and board (ENTRIES_MAX), per entry (ENTRY_MAX_BYTES), in total
 * (TOTAL_MAX_BYTES, oldest boards first) and in time (KEEP_MS).
 */
import type { Ctx } from './context.ts';
import { applyOp, docFrom, type LiveElement } from './liveops.ts';
import type { LiveOp } from './protocol-live.ts';

export const ENTRIES_MAX = 50;
export const ENTRY_MAX_BYTES = 8 * 1024 * 1024;
export const TOTAL_MAX_BYTES = 64 * 1024 * 1024;
export const KEEP_MS = 24 * 60 * 60 * 1000;

export interface UndoEntry {
  readonly at: number;
  readonly tool: string;
  readonly summary: string;
  readonly ops: readonly LiveOp[];
  readonly bytes: number;
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** The operations that undo `ops`, given the elements (bottom to top) they are about to be applied to. */
export function inverseOps(elements: readonly LiveElement[], ops: readonly LiveOp[]): LiveOp[] {
  const doc = docFrom(elements);
  const below = (id: string): string | null => {
    const at = doc.order.indexOf(id);
    return at > 0 ? doc.order[at - 1]! : null;
  };
  const inverse: LiveOp[] = [];
  for (const op of ops) {
    switch (op.t) {
      case 'put': {
        const id = op.el['id'];
        if (typeof id !== 'string') break;
        const old = doc.els.get(id);
        inverse.push(old ? { t: 'put', el: old } : { t: 'del', id });
        break;
      }
      case 'set': {
        const old = doc.els.get(op.id);
        if (!old) break;
        const props: Record<string, unknown> = {};
        const unset: string[] = [];
        for (const key of Object.keys(op.props)) {
          const value = op.props[key];
          if (value === undefined) continue;
          const before = old[key];
          if (key === 'style' && isRecord(value) && isRecord(before)) {
            // Merged field by field: a field the style did not have is put back as null (readers take that as absent).
            const style: Record<string, unknown> = {};
            for (const field of Object.keys(value)) style[field] = Object.hasOwn(before, field) ? before[field] : null;
            props['style'] = style;
          } else if (Object.hasOwn(old, key)) props[key] = before;
          else unset.push(key);
        }
        for (const key of op.unset ?? []) if (Object.hasOwn(old, key)) props[key] = old[key];
        inverse.push(unset.length > 0 ? { t: 'set', id: op.id, props, unset } : { t: 'set', id: op.id, props });
        break;
      }
      case 'del': {
        const old = doc.els.get(op.id);
        if (old) inverse.push({ t: 'put', el: old, after: below(op.id) });
        break;
      }
      case 'move':
        if (doc.els.has(op.id)) inverse.push({ t: 'move', id: op.id, after: below(op.id) });
        break;
    }
    applyOp(doc, op);
  }
  return inverse.reverse();
}

export class UndoLog {
  /** Insertion order = least recently changed first. */
  private readonly logs = new Map<string, UndoEntry[]>();
  private total = 0;

  private static key(boardId: string, tokenId: string): string {
    return `${boardId}\u0000${tokenId}`;
  }

  /** Notes a change. False when it is too large to keep (it cannot be undone). */
  push(boardId: string, tokenId: string, entry: Omit<UndoEntry, 'bytes'>): boolean {
    const bytes = Buffer.byteLength(JSON.stringify(entry.ops), 'utf8');
    if (entry.ops.length === 0) return true;
    const key = UndoLog.key(boardId, tokenId);
    const log = this.logs.get(key) ?? [];
    // Re-inserted: this log is now the most recently changed.
    this.logs.delete(key);
    if (bytes > ENTRY_MAX_BYTES) {
      // What came before cannot be undone past a change that is not kept.
      this.drop(log.splice(0));
      return false;
    }
    log.push({ ...entry, bytes });
    this.total += bytes;
    if (log.length > ENTRIES_MAX) this.drop(log.splice(0, log.length - ENTRIES_MAX));
    this.logs.set(key, log);
    this.trim(entry.at, key);
    return true;
  }

  /** The newest change of this token on the board, removed from the log; undefined when there is none. */
  pop(boardId: string, tokenId: string, now: number): UndoEntry | undefined {
    const key = UndoLog.key(boardId, tokenId);
    const log = this.logs.get(key);
    if (!log) return undefined;
    const entry = log.pop();
    if (entry) this.total -= entry.bytes;
    if (log.length === 0) this.logs.delete(key);
    return entry && now - entry.at <= KEEP_MS ? entry : undefined;
  }

  /** The changes that can still be undone, newest first. */
  list(boardId: string, tokenId: string, now: number): readonly UndoEntry[] {
    return (this.logs.get(UndoLog.key(boardId, tokenId)) ?? []).filter((e) => now - e.at <= KEEP_MS).reverse();
  }

  /** Forgets a board (it was deleted). */
  forget(boardId: string): void {
    for (const [key, log] of this.logs) {
      if (!key.startsWith(`${boardId}\u0000`)) continue;
      this.drop(log);
      this.logs.delete(key);
    }
  }

  private drop(entries: readonly UndoEntry[]): void {
    for (const entry of entries) this.total -= entry.bytes;
  }

  private trim(now: number, keep: string): void {
    for (const [key, log] of this.logs) {
      const fresh = log.findIndex((e) => now - e.at <= KEEP_MS);
      if (fresh !== 0) this.drop(log.splice(0, fresh < 0 ? log.length : fresh));
      if (log.length === 0) this.logs.delete(key);
    }
    for (const [key, log] of this.logs) {
      if (this.total <= TOTAL_MAX_BYTES) break;
      if (key === keep) continue;
      this.drop(log);
      this.logs.delete(key);
    }
  }
}

const logs = new WeakMap<Ctx, UndoLog>();

/** The undo log of a server (one per context). */
export function undoLog(ctx: Ctx): UndoLog {
  let log = logs.get(ctx);
  if (!log) logs.set(ctx, (log = new UndoLog()));
  return log;
}
