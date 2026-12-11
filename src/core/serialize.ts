/**
 * Validation + (de)serialization of boards. Owner: store agent.
 *
 * Everything read from disk / IndexedDB / the clipboard is UNTRUSTED: it must
 * go through sanitizeDocument / sanitizeElements, which drop anything
 * malformed instead of throwing (non-finite numbers, unknown types, missing
 * fields, wrong point counts, absurd string lengths > 1e6 chars, more than
 * 2e6 path points, invalid colours, ...) and normalise the rest (clamp
 * opacity to 0..1, negative w/h -> abs, rotation of lines -> 0, duplicate ids
 * -> re-id'd).
 */
import type { Asset, Color, DocumentData, Style, WBElement } from './types';

const TODO = (): never => {
  throw new Error('not implemented');
};

/** True for 'ink', 'transparent', '#rgb', '#rrggbb', '#rrggbbaa' (case-insensitive). */
export function isValidColor(value: unknown): value is Color {
  return TODO();
}
/** Returns a valid Style built from `value`, falling back to `fallback` field by field. */
export function sanitizeStyle(value: unknown, fallback: Style): Style {
  return TODO();
}
/** Keeps only well-formed elements (see file comment). Never throws. */
export function sanitizeElements(value: unknown): WBElement[] {
  return TODO();
}
/** Never throws; returns an empty document for garbage input. */
export function sanitizeDocument(value: unknown): DocumentData {
  return TODO();
}

/**
 * .qwb file format (JSON):
 * {
 *   "app": "quickwb", "version": 1,
 *   "document": { "elements": [...], "camera": {...} },
 *   "assets": [ { "id", "name", "mime", "data": "<base64>" }, ... ]   // only assets referenced by elements
 * }
 */
export async function serializeBoard(doc: DocumentData, assets: readonly Asset[]): Promise<Blob> {
  return TODO();
}
/**
 * Parse a .qwb file. Rejects (throws Error with a user-presentable message)
 * when the file is not JSON or not a QuickWB board; otherwise sanitises.
 * Asset mime types are restricted to a safe list for images; anything else is
 * kept as 'application/octet-stream'.
 */
export async function deserializeBoard(file: Blob): Promise<{ doc: DocumentData; assets: Asset[] }> {
  return TODO();
}

/** Ids of the assets referenced by image/file elements. */
export function referencedAssetIds(elements: readonly WBElement[]): Set<string> {
  return TODO();
}
