/**
 * How live operations change a board (contract: protocol-live.ts). Pure code
 * with no Node or DOM APIs, imported by the server's rooms AND by the client's
 * LiveSync, so that both get exactly the same result from the same operations
 * in the same order.
 */
import type { LiveOp } from './protocol-live.ts';

export type LiveElement = Readonly<Record<string, unknown>>;

/** A board as the room sees it: elements by id, and their ids bottom to top. */
export interface LiveDoc {
  readonly els: Map<string, LiveElement>;
  order: string[];
}

export function emptyDoc(): LiveDoc {
  return { els: new Map(), order: [] };
}

const ID = /^[A-Za-z0-9_-]{1,200}$/;
const FORBIDDEN = new Set(['id', 'type', '__proto__', 'constructor', 'prototype']);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** An element the room accepts: an object with a valid `id` and a `type`. */
export function isLiveElement(value: unknown): value is LiveElement {
  return isRecord(value) && typeof value['id'] === 'string' && ID.test(value['id']) && typeof value['type'] === 'string';
}

/** Builds a document from stored elements (bottom to top); invalid ones and repeated ids are skipped. */
export function docFrom(elements: readonly unknown[]): LiveDoc {
  const doc = emptyDoc();
  for (const el of elements) {
    if (!isLiveElement(el)) continue;
    const id = el['id'] as string;
    if (doc.els.has(id)) continue;
    doc.els.set(id, el);
    doc.order.push(id);
  }
  return doc;
}

/** The elements bottom to top. */
export function docElements(doc: LiveDoc): LiveElement[] {
  const out: LiveElement[] = [];
  for (const id of doc.order) {
    const el = doc.els.get(id);
    if (el) out.push(el);
  }
  return out;
}

/** Where a new or moved element goes: above `after`, bottom for null, top otherwise. */
function place(order: string[], id: string, after: string | null | undefined): void {
  if (after === null) {
    order.unshift(id);
    return;
  }
  const at = typeof after === 'string' ? order.indexOf(after) : -1;
  if (at < 0) order.push(id);
  else order.splice(at + 1, 0, id);
}

/** The element with `props` merged in and `unset` removed (see 'set' in protocol-live.ts). */
export function mergeProps(el: LiveElement, props: Readonly<Record<string, unknown>>, unset?: readonly string[]): LiveElement {
  const next: Record<string, unknown> = { ...el };
  for (const key of Object.keys(props)) {
    if (FORBIDDEN.has(key)) continue;
    const value = props[key];
    if (value === undefined) continue;
    const old = next[key];
    next[key] = key === 'style' && isRecord(value) && isRecord(old) ? { ...old, ...value } : value;
  }
  if (unset) {
    for (const key of unset) {
      if (!FORBIDDEN.has(key)) delete next[key];
    }
  }
  return next;
}

/**
 * Applies one operation in place. Returns 'applied', or 'ignored' when it did
 * nothing because its element is gone (or the operation is malformed).
 */
export function applyOp(doc: LiveDoc, op: LiveOp): 'applied' | 'ignored' {
  switch (op.t) {
    case 'put': {
      if (!isLiveElement(op.el)) return 'ignored';
      const id = op.el['id'] as string;
      const existed = doc.els.has(id);
      doc.els.set(id, op.el);
      if (!existed) place(doc.order, id, op.after);
      return 'applied';
    }
    case 'set': {
      const el = doc.els.get(op.id);
      if (!el || !isRecord(op.props)) return 'ignored';
      doc.els.set(op.id, mergeProps(el, op.props, op.unset));
      return 'applied';
    }
    case 'del': {
      if (!doc.els.delete(op.id)) return 'ignored';
      const at = doc.order.indexOf(op.id);
      if (at >= 0) doc.order.splice(at, 1);
      return 'applied';
    }
    case 'move': {
      if (!doc.els.has(op.id) || op.after === op.id) return 'ignored';
      const at = doc.order.indexOf(op.id);
      if (at >= 0) doc.order.splice(at, 1);
      place(doc.order, op.id, op.after);
      return 'applied';
    }
    default:
      return 'ignored';
  }
}

/** Applies a batch in order; returns the ids whose 'set' / 'move' were ignored because the element is gone. */
export function applyOps(doc: LiveDoc, ops: readonly LiveOp[]): string[] {
  const ignored: string[] = [];
  for (const op of ops) {
    if (applyOp(doc, op) === 'ignored' && (op.t === 'set' || op.t === 'move')) ignored.push(op.id);
  }
  return ignored;
}

function isAfter(value: unknown): value is string | null | undefined {
  return value === undefined || value === null || (typeof value === 'string' && ID.test(value));
}

/** One operation from untrusted JSON, or null. */
export function parseOp(value: unknown): LiveOp | null {
  if (!isRecord(value)) return null;
  switch (value['t']) {
    case 'put': {
      if (!isLiveElement(value['el']) || !isAfter(value['after'])) return null;
      return value['after'] === undefined ? { t: 'put', el: value['el'] } : { t: 'put', el: value['el'], after: value['after'] };
    }
    case 'set': {
      const { id, props, unset } = value;
      if (typeof id !== 'string' || !ID.test(id) || !isRecord(props)) return null;
      if (unset === undefined) return { t: 'set', id, props };
      if (!Array.isArray(unset) || !unset.every((k) => typeof k === 'string' && k.length <= 64)) return null;
      return { t: 'set', id, props, unset: unset as string[] };
    }
    case 'del':
      return typeof value['id'] === 'string' && ID.test(value['id']) ? { t: 'del', id: value['id'] } : null;
    case 'move': {
      const { id, after } = value;
      if (typeof id !== 'string' || !ID.test(id) || !isAfter(after)) return null;
      return after === undefined ? { t: 'move', id } : { t: 'move', id, after };
    }
    default:
      return null;
  }
}

/** A list of operations from untrusted JSON; null when it is not a list, too long, or any entry is malformed. */
export function parseOps(value: unknown, max: number): LiveOp[] | null {
  if (!Array.isArray(value) || value.length > max) return null;
  const ops: LiveOp[] = [];
  for (const entry of value) {
    const op = parseOp(entry);
    if (!op) return null;
    ops.push(op);
  }
  return ops;
}
