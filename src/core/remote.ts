/**
 * Remote element changes (live collaboration) and how one element list takes
 * them. Pure helpers for `Store.applyRemote`, which runs the same batch over
 * the working copy and every history snapshot.
 *
 * - Element lists are immutable; a list that a batch leaves alone comes back
 *   as the same array, and elements a batch leaves alone keep their identity.
 * - Each list is indexed by id once (cached per array, so a list that only
 *   had elements swapped in place shares its predecessor's index). A batch of
 *   N changes over a list of M elements costs O(N) when it touches nothing in
 *   that list and O(N + M) otherwise, never O(N * M).
 * - Insertions are collected as "above this element" chains and the list is
 *   flattened once at the end, so many inserts do not each splice the array.
 */
import type { WBElement } from './types';
import { matchWidths } from './widths';

/**
 * One remote change, the client-side form of protocol-live.ts LiveOp (the
 * element is already sanitised).
 *
 *   put    add the element, or replace the one with its id in place. A new
 *          element goes directly above `after`, at the bottom for null, on
 *          top when `after` is absent or unknown.
 *   set    shallow-merge `props` (never `id`) and drop the `unset` fields.
 *          Ignored where the element does not exist.
 *   del    remove the element.
 *   order  new bottom-to-top order; unknown ids are skipped, elements not
 *          listed keep their relative order on top.
 *   move   put the element directly above `after` (null = bottom, absent or
 *          unknown = top). Ignored where the element does not exist, so a
 *          snapshot only moves what it holds (protocol-live.ts 'move').
 *
 * 'put' and 'move' may carry `order`, the whole bottom-to-top order the batch
 * leads to (with the element in it). Then a list that lacks `after` places
 * the element above the nearest element below it in `order` that the list
 * does hold (bottom when none), instead of on top: an undo snapshot that
 * lacks the anchor (an element created after it) keeps the order the others
 * gave the board.
 */
export type RemoteChange =
  | { readonly t: 'put'; readonly el: WBElement; readonly after?: string | null; readonly order?: readonly string[] }
  | {
      readonly t: 'set';
      readonly id: string;
      readonly props: Readonly<Record<string, unknown>>;
      readonly unset?: readonly string[];
    }
  | { readonly t: 'del'; readonly id: string }
  | { readonly t: 'order'; readonly ids: readonly string[] }
  | { readonly t: 'move'; readonly id: string; readonly after?: string | null; readonly order?: readonly string[] };

const orderIndexes = new WeakMap<readonly string[], ReadonlyMap<string, number>>();

/** Where `after` is missing from the list: the nearest id below `id` in `order` that `has` (null = bottom). */
function fallbackAnchor(order: readonly string[], id: string, has: (id: string) => boolean): string | null | undefined {
  let index = orderIndexes.get(order);
  if (!index) {
    const m = new Map<string, number>();
    for (let i = 0; i < order.length; i++) if (!m.has(order[i])) m.set(order[i], i);
    orderIndexes.set(order, (index = m));
  }
  const at = index.get(id);
  if (at === undefined) return undefined;
  for (let j = at - 1; j >= 0; j--) if (order[j] !== id && has(order[j])) return order[j];
  return null;
}

const indexes = new WeakMap<readonly WBElement[], ReadonlyMap<string, number>>();

function firstIndex(list: readonly WBElement[]): Map<string, number> {
  const m = new Map<string, number>();
  for (let i = 0; i < list.length; i++) {
    const id = list[i].id;
    if (!m.has(id)) m.set(id, i);
  }
  return m;
}

/** id -> position of its first occurrence, cached per (immutable) array. */
export function indexById(list: readonly WBElement[]): ReadonlyMap<string, number> {
  let index = indexes.get(list);
  if (!index) indexes.set(list, (index = firstIndex(list)));
  return index;
}

/** `next` holds the same ids at the same positions as `prev`: reuse prev's index if it has one. */
export function shareIndex(prev: readonly WBElement[], next: readonly WBElement[]): void {
  if (next === prev) return;
  const index = indexes.get(prev);
  if (index) indexes.set(next, index);
}

function blocked(key: string): boolean {
  return key === 'id' || key === '__proto__';
}

/**
 * `el` with `props` merged in and `unset` removed; `el` itself when that
 * changes nothing. A path that got another number of points loses widths that
 * came without them (an undo snapshot may hold older ones).
 */
export function patchElement(
  el: WBElement,
  props: Readonly<Record<string, unknown>>,
  unset?: readonly string[],
): WBElement {
  const rec = el as unknown as Record<string, unknown>;
  const keys = Object.keys(props).filter((k) => !blocked(k));
  const drop = (unset ?? []).filter((k) => !blocked(k) && Object.prototype.hasOwnProperty.call(rec, k));
  if (drop.length === 0 && keys.every((k) => Object.is(rec[k], props[k]))) return el;
  const next: Record<string, unknown> = { ...rec };
  for (const k of keys) next[k] = props[k];
  for (const k of drop) delete next[k];
  return matchWidths(next as unknown as WBElement);
}

/** An element inserted by this batch, with the ones later inserted directly above it. */
interface Node {
  el: WBElement | null;
  /** In insertion order; the newest sits lowest (directly above this node). */
  above: Node[] | null;
}

/** One list being edited by one batch. */
class ListEdit {
  changed = false;
  /** True once positions moved (insert, delete, reorder). */
  structural = false;
  private base: readonly WBElement[];
  private copy: (WBElement | null)[] | null = null;
  private pos: ReadonlyMap<string, number>;
  private added = new Map<string, Node>();
  private bottom: Node[] = [];
  private top: Node[] = [];
  private aboveBase = new Map<number, Node[]>();

  constructor(readonly source: readonly WBElement[]) {
    this.base = source;
    this.pos = indexById(source);
  }

  private basePos(id: string): number {
    const p = this.pos.get(id);
    if (p === undefined) return -1;
    return (this.copy ? this.copy[p] : this.base[p]) ? p : -1;
  }

  private writable(): (WBElement | null)[] {
    return (this.copy ??= this.base.slice());
  }

  has(id: string): boolean {
    return this.get(id) !== undefined;
  }

  get(id: string): WBElement | undefined {
    const node = this.added.get(id);
    if (node) return node.el ?? undefined;
    const p = this.basePos(id);
    return p < 0 ? undefined : (this.copy ? this.copy[p] : this.base[p]) ?? undefined;
  }

  /** Swap in a new version of an existing element (same position). */
  replace(id: string, el: WBElement): void {
    const node = this.added.get(id);
    if (node) {
      if (node.el === el) return;
      node.el = el;
    } else {
      const p = this.basePos(id);
      if (p < 0 || (this.copy ? this.copy[p] : this.base[p]) === el) return;
      this.writable()[p] = el;
    }
    this.changed = true;
  }

  remove(id: string): void {
    const node = this.added.get(id);
    if (node) {
      node.el = null;
      this.added.delete(id);
    } else {
      const p = this.basePos(id);
      if (p < 0) return;
      this.writable()[p] = null;
    }
    this.changed = this.structural = true;
  }

  insert(el: WBElement, after: string | null | undefined): void {
    const node: Node = { el, above: null };
    if (after === null) {
      this.bottom.push(node);
    } else {
      const anchor = after === undefined ? undefined : this.added.get(after);
      const p = after === undefined || anchor ? -1 : this.basePos(after);
      if (anchor) (anchor.above ??= []).push(node);
      else if (p >= 0) {
        const list = this.aboveBase.get(p);
        if (list) list.push(node);
        else this.aboveBase.set(p, [node]);
      } else this.top.push(node);
    }
    this.added.set(el.id, node);
    this.changed = this.structural = true;
  }

  order(ids: readonly string[]): void {
    const flat = this.flatten();
    const at = firstIndex(flat);
    const taken = new Uint8Array(flat.length);
    const next: WBElement[] = [];
    for (const id of ids) {
      const i = at.get(id);
      if (i === undefined || taken[i]) continue;
      taken[i] = 1;
      next.push(flat[i]);
    }
    for (let i = 0; i < flat.length; i++) if (!taken[i]) next.push(flat[i]);
    if (next.every((el, i) => el === flat[i])) return;
    this.base = next;
    this.copy = null;
    this.pos = firstIndex(next);
    this.added.clear();
    this.bottom = [];
    this.top = [];
    this.aboveBase.clear();
    this.changed = this.structural = true;
  }

  private flatten(): WBElement[] {
    const out: WBElement[] = [];
    const stack: Node[] = [];
    // `nodes` is in insertion order and is emitted newest first (each newest one is lowest).
    const emit = (nodes: readonly Node[], newestFirst: boolean): void => {
      if (newestFirst) for (const n of nodes) stack.push(n);
      else for (let i = nodes.length - 1; i >= 0; i--) stack.push(nodes[i]);
      while (stack.length > 0) {
        const n = stack.pop()!;
        if (n.el) out.push(n.el);
        if (n.above) for (const c of n.above) stack.push(c);
      }
    };
    emit(this.bottom, true);
    const src = this.copy ?? this.base;
    for (let i = 0; i < src.length; i++) {
      const el = src[i];
      if (el) out.push(el);
      const nodes = this.aboveBase.get(i);
      if (nodes) emit(nodes, true);
    }
    emit(this.top, false);
    return out;
  }

  result(): readonly WBElement[] {
    if (!this.changed) return this.source;
    if (!this.structural) {
      const next = this.copy as WBElement[];
      shareIndex(this.source, next);
      return next;
    }
    const flat = this.flatten();
    const src = this.source;
    return flat.length === src.length && flat.every((el, i) => el === src[i]) ? src : flat;
  }
}

/** `after`, or (when the list lacks it and the change carries `order`) the fallback anchor. */
function anchorIn(edit: ListEdit, id: string, after: string | null | undefined, order: readonly string[] | undefined): string | null | undefined {
  if (!order || after === null || (after !== undefined && edit.has(after))) return after;
  return fallbackAnchor(order, id, (x) => edit.has(x));
}

/**
 * Applies one batch to any number of lists. Call `list()` on the working copy
 * first with `decide`: a 'put' whose id is missing there is an addition, which
 * every other list then gets too; a 'put' of an element the working copy has
 * is a replacement, applied only where that id exists (so undoing the local
 * creation of an element still removes it).
 */
export class RemoteRebase {
  private readonly adds: boolean[];
  private readonly patched: (Map<WBElement, WBElement> | undefined)[];
  private readonly lists = new Map<readonly WBElement[], readonly WBElement[]>();

  constructor(private readonly changes: readonly RemoteChange[]) {
    this.adds = new Array<boolean>(changes.length).fill(false);
    this.patched = new Array(changes.length);
  }

  list(els: readonly WBElement[], decide = false): readonly WBElement[] {
    const known = this.lists.get(els);
    if (known) return known;
    const edit = new ListEdit(els);
    this.changes.forEach((c, i) => {
      switch (c.t) {
        case 'put': {
          const id = c.el.id;
          const cur = edit.get(id);
          if (decide) this.adds[i] = cur === undefined;
          if (cur !== undefined) edit.replace(id, c.el);
          else if (this.adds[i]) edit.insert(c.el, anchorIn(edit, id, c.after, c.order));
          break;
        }
        case 'set': {
          const cur = edit.get(c.id);
          if (cur === undefined) break;
          const memo = (this.patched[i] ??= new Map());
          let next = memo.get(cur);
          if (!next) memo.set(cur, (next = patchElement(cur, c.props, c.unset)));
          edit.replace(c.id, next);
          break;
        }
        case 'del':
          edit.remove(c.id);
          break;
        case 'order':
          edit.order(c.ids);
          break;
        case 'move': {
          const cur = edit.get(c.id);
          if (cur === undefined || c.after === c.id) break;
          edit.remove(c.id);
          edit.insert(cur, anchorIn(edit, c.id, c.after, c.order));
          break;
        }
      }
    });
    const next = edit.result();
    this.lists.set(els, next);
    return next;
  }
}

/** Keeps the well-formed changes (an element with a string id; string ids elsewhere). */
export function validChanges(changes: readonly RemoteChange[]): RemoteChange[] {
  return changes.filter((c) => {
    if (!c || typeof c !== 'object') return false;
    switch (c.t) {
      case 'put':
        return !!c.el && typeof c.el === 'object' && typeof c.el.id === 'string' && (c.order === undefined || Array.isArray(c.order));
      case 'set':
        return typeof c.id === 'string' && !!c.props && typeof c.props === 'object';
      case 'del':
        return typeof c.id === 'string';
      case 'order':
        return Array.isArray(c.ids);
      case 'move':
        return (
          typeof c.id === 'string' &&
          (c.after === undefined || c.after === null || typeof c.after === 'string') &&
          (c.order === undefined || Array.isArray(c.order))
        );
      default:
        return false;
    }
  });
}
