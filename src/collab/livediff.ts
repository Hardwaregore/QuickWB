/**
 * The pure half of LiveSync (livesync.ts): how a list of elements differs
 * from the list LiveSync last left the store at, how those differences become
 * live operations (protocol-live.ts), and how they are laid over the server's
 * state again. No DOM, no timers, no network.
 *
 * Vocabulary:
 *   base    the element list as LiveSync last left it (server state plus its
 *           own batch in flight); "lastSynced" in the spec.
 *   local   the store's elements now. Their difference from base is what the
 *           user did since, and the only thing ever sent.
 *
 * Field groups (protocol-live.ts 'set'): a change to any of x, y, w, h,
 * rotation, points, widths carries all of those the element has, and a change to
 * `text` carries w and h too. A w / h that changes together with the text
 * belongs to the text (the box grew with what was typed) and does not pull
 * in x, y, rotation: otherwise typing would put back a position somebody
 * else just gave the element. A style change carries only the style fields
 * that changed (the server merges `props.style` field by field). A field
 * name 'style.<key>' below stands for one such style field.
 */
import type { LiveOp } from '../../server/protocol-live';
import type { WBElement } from '../core/types';
import { matchWidths } from '../core/widths';

type Rec = Record<string, unknown>;

/** What the user changed since base. Every set is keyed by element id. */
export interface LocalChanges {
  /** In base, gone from the store. */
  readonly dels: Set<string>;
  /** In the store, not in base. */
  readonly news: Set<string>;
  /** Changed fields (top-level names or 'style.<key>'), group rule applied. */
  readonly fields: Map<string, Set<string>>;
  /** The element's type changed: sent as a whole 'put'. */
  readonly replace: Set<string>;
  /** In both, but placed differently (outside the longest common subsequence). */
  readonly moved: Set<string>;
}

export function emptyChanges(): LocalChanges {
  return { dels: new Set(), news: new Set(), fields: new Map(), replace: new Set(), moved: new Set() };
}

export function isEmpty(c: LocalChanges): boolean {
  return c.dels.size === 0 && c.news.size === 0 && c.fields.size === 0 && c.replace.size === 0 && c.moved.size === 0;
}

/** Adds `extra` into `into`. */
export function mergeChanges(into: LocalChanges, extra: LocalChanges): void {
  for (const id of extra.dels) into.dels.add(id);
  for (const id of extra.news) into.news.add(id);
  for (const id of extra.replace) into.replace.add(id);
  for (const id of extra.moved) into.moved.add(id);
  for (const [id, f] of extra.fields) {
    const have = into.fields.get(id);
    if (have) for (const k of f) have.add(k);
    else into.fields.set(id, new Set(f));
  }
}

function isRec(v: unknown): v is Rec {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** Structural equality of JSON-like values. */
export function same(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false;
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (!same(a[i], b[i])) return false;
    return true;
  }
  if (Array.isArray(b)) return false;
  const ka = Object.keys(a);
  const kb = Object.keys(b);
  if (ka.length !== kb.length) return false;
  for (const k of ka) {
    if (!Object.prototype.hasOwnProperty.call(b, k)) return false;
    if (!same((a as Rec)[k], (b as Rec)[k])) return false;
  }
  return true;
}

export const GEOMETRY: readonly string[] = ['x', 'y', 'w', 'h', 'rotation', 'points', 'widths'];
const FIXED = new Set(['id', 'type']);

/**
 * The fields of `local` that differ from `base` (same id), with the group
 * rule applied unless `groups` is false; 'type' when the type itself changed;
 * null when they are equal.
 */
export function changedFields(base: WBElement, local: WBElement, groups = true): Set<string> | 'type' | null {
  if (base.type !== local.type) return 'type';
  const b = base as unknown as Rec;
  const l = local as unknown as Rec;
  const out = new Set<string>();
  const keys = new Set([...Object.keys(b), ...Object.keys(l)]);
  for (const k of keys) {
    if (FIXED.has(k)) continue;
    const bv = b[k];
    const lv = l[k];
    if (bv === lv) continue;
    if (k === 'style' && isRec(bv) && isRec(lv)) {
      for (const sk of new Set([...Object.keys(bv), ...Object.keys(lv)])) if (!same(bv[sk], lv[sk])) out.add(`style.${sk}`);
      continue;
    }
    if (!same(bv, lv)) out.add(k);
  }
  if (out.size === 0) return null;
  return groups ? withGroups(out, local) : out;
}

/** The group rule (see the file comment) over the fields `el` has. */
export function withGroups(fields: Set<string>, el: WBElement): Set<string> {
  const rec = el as unknown as Rec;
  // (Fields the element lost are already in `fields`: they are sent as `unset`.)
  const text = fields.has('text');
  const geometry = GEOMETRY.some((k) => fields.has(k) && !(text && (k === 'w' || k === 'h')));
  if (geometry) for (const k of GEOMETRY) if (k in rec) fields.add(k);
  if (text) {
    if ('w' in rec) fields.add('w');
    if ('h' in rec) fields.add('h');
  }
  return fields;
}

/**
 * `server` with the listed fields taken from `local` (absent there = removed;
 * widths that no longer fit the points go too). Returns `local` itself when that is the whole difference.
 */
export function overlay(server: WBElement, local: WBElement, fields: ReadonlySet<string>): WBElement {
  const next: Rec = { ...(server as unknown as Rec) };
  const l = local as unknown as Rec;
  let style: Rec | null = null;
  for (const f of fields) {
    if (f.startsWith('style.')) {
      const k = f.slice(6);
      style ??= isRec(next.style) ? { ...next.style } : {};
      const ls = l.style;
      if (isRec(ls) && Object.prototype.hasOwnProperty.call(ls, k)) style[k] = ls[k];
      else delete style[k];
    } else if (Object.prototype.hasOwnProperty.call(l, f)) next[f] = l[f];
    else delete next[f];
  }
  if (style) next.style = style;
  return same(next, local) ? local : matchWidths(next as unknown as WBElement);
}

/** id -> first position. */
export function positions(list: readonly WBElement[]): Map<string, number> {
  const m = new Map<string, number>();
  for (let i = 0; i < list.length; i++) if (!m.has(list[i].id)) m.set(list[i].id, i);
  return m;
}

/**
 * The ids of `seq` (each a position in another sequence) that stay put in a
 * longest increasing subsequence; among equally long ones, one that keeps the
 * most elements `preferMoving` does not name. O(n log n).
 */
function keptByLis(seq: readonly number[], prefer: readonly boolean[]): Uint8Array {
  const n = seq.length;
  // Weight: being kept counts n + 1 (length first), plus 1 when the element is not preferred to move.
  const big = n + 1;
  let max = 0;
  for (const v of seq) if (v > max) max = v;
  const size = max + 2;
  const tree = new Float64Array(size + 1);
  const at = new Int32Array(size + 1).fill(-1);
  const best = new Float64Array(n);
  const parent = new Int32Array(n).fill(-1);
  const query = (i: number): [number, number] => {
    // Max over positions [0, i).
    let v = 0;
    let who = -1;
    for (let j = i; j > 0; j -= j & -j) {
      if (tree[j] > v) {
        v = tree[j];
        who = at[j];
      }
    }
    return [v, who];
  };
  const update = (i: number, v: number, who: number): void => {
    for (let j = i + 1; j <= size; j += j & -j) {
      if (v > tree[j]) {
        tree[j] = v;
        at[j] = who;
      }
    }
  };
  let top = -1;
  let topValue = 0;
  for (let k = 0; k < n; k++) {
    const [v, who] = query(seq[k] + 1);
    const value = v + big + (prefer[k] ? 0 : 1);
    best[k] = value;
    parent[k] = who;
    update(seq[k] + 1, value, k);
    if (value > topValue) {
      topValue = value;
      top = k;
    }
  }
  const kept = new Uint8Array(n);
  for (let k = top; k >= 0; k = parent[k]) kept[k] = 1;
  return kept;
}

/**
 * The fewest ids of `to` that have to move so that the ids both lists share
 * end up in `to`'s order; `preferMoving` breaks ties.
 */
export function movedIds(from: readonly string[], to: readonly string[], preferMoving?: (id: string) => boolean): Set<string> {
  const at = new Map<string, number>();
  for (let i = 0; i < from.length; i++) if (!at.has(from[i])) at.set(from[i], i);
  const ids: string[] = [];
  const seq: number[] = [];
  const seen = new Set<string>();
  for (const id of to) {
    const p = at.get(id);
    if (p === undefined || seen.has(id)) continue;
    seen.add(id);
    ids.push(id);
    seq.push(p);
  }
  let sorted = true;
  for (let i = 1; i < seq.length; i++) {
    if (seq[i] < seq[i - 1]) {
      sorted = false;
      break;
    }
  }
  const out = new Set<string>();
  if (sorted) return out;
  const kept = keptByLis(
    seq,
    ids.map((id) => preferMoving?.(id) ?? false),
  );
  for (let i = 0; i < ids.length; i++) if (!kept[i]) out.add(ids[i]);
  return out;
}

/** What `local` changed relative to `base` (see LocalChanges). */
export function diffLists(base: readonly WBElement[], local: readonly WBElement[], preferMoving?: (id: string) => boolean): LocalChanges {
  const out = emptyChanges();
  const basePos = positions(base);
  const localPos = positions(local);
  const seen = new Set<string>();
  for (const el of local) {
    if (seen.has(el.id)) continue;
    seen.add(el.id);
    const p = basePos.get(el.id);
    if (p === undefined) {
      out.news.add(el.id);
      continue;
    }
    const b = base[p];
    if (b === el) continue;
    const f = changedFields(b, el);
    if (f === 'type') out.replace.add(el.id);
    else if (f) out.fields.set(el.id, f);
  }
  for (const el of base) if (!localPos.has(el.id)) out.dels.add(el.id);
  const from: string[] = [];
  for (const el of base) if (localPos.has(el.id)) from.push(el.id);
  const to: string[] = [];
  for (const el of local) if (basePos.has(el.id)) to.push(el.id);
  let differ = from.length !== to.length;
  for (let i = 0; !differ && i < from.length; i++) differ = from[i] !== to[i];
  if (differ) for (const id of movedIds(from, to, preferMoving)) out.moved.add(id);
  return out;
}

/** The 'set' that sends `fields` of `el` (values from `el`, absent ones unset). */
export function setOp(el: WBElement, fields: ReadonlySet<string>): LiveOp {
  const rec = el as unknown as Rec;
  const props: Rec = {};
  const unset: string[] = [];
  let style: Rec | null = null;
  for (const f of fields) {
    if (f.startsWith('style.')) {
      const k = f.slice(6);
      const ls = rec.style;
      // The server merges style fields and cannot remove one: an optional field the element lost
      // (Style.cornerRadius, undone) is sent as null, which every client's sanitiser reads as absent.
      if (isRec(ls) && Object.prototype.hasOwnProperty.call(ls, k)) (style ??= {})[k] = ls[k];
      else (style ??= {})[k] = null;
    } else if (Object.prototype.hasOwnProperty.call(rec, f)) props[f] = rec[f];
    else unset.push(f);
  }
  if (style) props.style = style;
  return unset.length > 0 ? { t: 'set', id: el.id, props, unset } : { t: 'set', id: el.id, props };
}

/**
 * The live operations for `changes` (`local` holds the elements): deletions
 * first, then field changes, then new and moved elements bottom to top, each
 * placed directly above the nearest element below it that the server will
 * know (`known`, or sent earlier in the list), or at the bottom.
 */
export function buildOps(
  changes: LocalChanges,
  local: readonly WBElement[],
  known: (id: string) => boolean,
  skip: (id: string) => boolean = () => false,
): LiveOp[] {
  const dels: LiveOp[] = [];
  const sets: LiveOp[] = [];
  const structure: LiveOp[] = [];
  for (const id of changes.dels) dels.push({ t: 'del', id });
  const byId = new Map<string, WBElement>();
  for (const el of local) if (!byId.has(el.id)) byId.set(el.id, el);
  for (const [id, f] of changes.fields) {
    const el = byId.get(id);
    if (!el || skip(id) || changes.news.has(id) || changes.replace.has(id)) continue;
    sets.push(setOp(el, f));
  }
  const placed = new Set<string>();
  const seen = new Set<string>();
  let below: string | null = null;
  const anchor = (): string | null => below;
  for (const el of local) {
    const id = el.id;
    if (seen.has(id)) continue;
    seen.add(id);
    const isNew = changes.news.has(id);
    const isMoved = changes.moved.has(id);
    const isReplaced = changes.replace.has(id);
    const sendable = !skip(id);
    if (sendable && isNew) {
      structure.push({ t: 'put', el: el as unknown as Rec, after: anchor() });
      placed.add(id);
    } else if (sendable && isReplaced) {
      structure.push({ t: 'put', el: el as unknown as Rec });
      if (isMoved) structure.push({ t: 'move', id, after: anchor() });
    } else if (sendable && isMoved) {
      structure.push({ t: 'move', id, after: anchor() });
    }
    // The next element goes above this one if the server will have it.
    if (placed.has(id) || (known(id) && !changes.dels.has(id) && !(isNew && !sendable))) below = id;
  }
  return [...dels, ...sets, ...structure];
}

/** Ops touching each id: the changes they stand for, as if they were not sent (used to take a refused batch back). */
export function changesOf(ops: readonly LiveOp[], existed: (id: string) => boolean): LocalChanges {
  const out = emptyChanges();
  for (const op of ops) {
    switch (op.t) {
      case 'del':
        out.dels.add(op.id);
        break;
      case 'put': {
        const id = op.el['id'] as string;
        if (existed(id)) out.replace.add(id);
        else out.news.add(id);
        break;
      }
      case 'set': {
        const f = out.fields.get(op.id) ?? new Set<string>();
        for (const k of Object.keys(op.props)) {
          const v = op.props[k];
          if (k === 'style' && isRec(v)) for (const sk of Object.keys(v)) f.add(`style.${sk}`);
          else f.add(k);
        }
        for (const k of op.unset ?? []) f.add(k);
        out.fields.set(op.id, f);
        break;
      }
      case 'move':
        out.moved.add(op.id);
        break;
    }
  }
  return out;
}

function fieldValue(el: Rec, field: string): unknown {
  if (!field.startsWith('style.')) return el[field];
  const st = el.style;
  return isRec(st) ? st[field.slice(6)] : undefined;
}

/**
 * Own batches a new epoch may have lost (sent, but no 'saved' covered them):
 * the part of them the fresh board does not show, as changes to send again.
 * `known` is the board as this tab last knew it, those batches included.
 *
 * Only what is missing comes back, so nobody else's work is overwritten:
 * - a deletion, when the element is still there;
 * - a creation, when the element is gone but this tab last saw it (an
 *   element somebody else deleted stays deleted);
 * - a field, when the fresh board holds another value although this tab
 *   last saw its own value there (a later change by someone else wins);
 * - a move, when the element is there.
 */
export function lostChanges(
  ops: readonly LiveOp[],
  fresh: (id: string) => Rec | undefined,
  known: (id: string) => Rec | undefined,
): LocalChanges {
  const out = emptyChanges();
  const deleted = new Set<string>();
  const created = new Map<string, Rec>();
  const fields = new Map<string, Map<string, unknown>>();
  const moved = new Set<string>();
  for (const op of ops) {
    switch (op.t) {
      case 'del':
        deleted.add(op.id);
        created.delete(op.id);
        fields.delete(op.id);
        moved.delete(op.id);
        break;
      case 'put': {
        const id = op.el['id'] as string;
        deleted.delete(id);
        created.set(id, op.el as Rec);
        fields.delete(id);
        break;
      }
      case 'set': {
        if (deleted.has(op.id)) break;
        const f = fields.get(op.id) ?? new Map<string, unknown>();
        for (const k of Object.keys(op.props)) {
          const v = op.props[k];
          if (k === 'style' && isRec(v)) for (const sk of Object.keys(v)) f.set(`style.${sk}`, v[sk]);
          else f.set(k, v);
        }
        for (const k of op.unset ?? []) f.set(k, undefined);
        fields.set(op.id, f);
        break;
      }
      case 'move':
        if (!deleted.has(op.id)) moved.add(op.id);
        break;
    }
  }
  for (const id of deleted) if (fresh(id)) out.dels.add(id);
  for (const [id, el] of created) {
    const f = fresh(id);
    if (!f) {
      if (known(id)) out.news.add(id);
    } else if (f['type'] !== el['type']) out.replace.add(id);
  }
  for (const [id, f] of fields) {
    const now = fresh(id);
    const then = known(id);
    if (!now || !then || out.news.has(id) || out.replace.has(id)) continue;
    for (const [k, v] of f) {
      if (same(fieldValue(now, k), v) || !same(fieldValue(then, k), v)) continue;
      const have = out.fields.get(id);
      if (have) have.add(k);
      else out.fields.set(id, new Set([k]));
    }
  }
  for (const id of moved) if (fresh(id) && !out.news.has(id)) out.moved.add(id);
  return out;
}

/** UTF-8 length of a string, without encoding it. */
export function utf8Length(s: string): number {
  let n = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 0x80) n += 1;
    else if (c < 0x800) n += 2;
    else if (c >= 0xd800 && c <= 0xdbff) {
      n += 4;
      i++;
    } else n += 3;
  }
  return n;
}

/**
 * Builds the final order: `base` (ids bottom to top) with each of `lift`
 * (in its own bottom-to-top order) taken out and put directly above
 * `anchorOf(id)` (null = bottom). An anchor is either in `base` or lifted
 * earlier.
 */
export function placeAbove(base: readonly string[], lift: readonly string[], anchorOf: (id: string) => string | null): string[] {
  if (lift.length === 0) return base.slice();
  const lifted = new Set(lift);
  const above = new Map<string | null, string[]>();
  for (const id of lift) {
    const a = anchorOf(id);
    const list = above.get(a);
    if (list) list.push(id);
    else above.set(a, [id]);
  }
  const out: string[] = [];
  const emit = (anchor: string | null): void => {
    const stack: string[] = [];
    const first = above.get(anchor);
    if (!first) return;
    // Later entries above the same anchor were placed later, so directly above it (as liveops places them).
    for (const id of first) stack.push(id);
    while (stack.length > 0) {
      const id = stack.pop()!;
      out.push(id);
      const next = above.get(id);
      if (next) for (const c of next) stack.push(c);
    }
  };
  emit(null);
  for (const id of base) {
    if (lifted.has(id)) continue;
    out.push(id);
    emit(id);
  }
  let inBase = 0;
  for (const id of base) if (lifted.has(id)) inBase++;
  if (out.length < base.length - inBase + lifted.size) {
    // An anchor that is nowhere: what hangs from it goes on top (as liveops does with an unknown `after`).
    const done = new Set(out);
    for (const id of lift) if (!done.has(id)) out.push(id);
  }
  return out;
}
