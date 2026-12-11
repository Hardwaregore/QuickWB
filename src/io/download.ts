/** Owner: io agent. */

/**
 * Save a blob to the user's disk via a temporary <a download> (always a
 * download, never a navigation; revoke the object URL afterwards).
 * `filename` is sanitised (no path separators / control chars, max 120 chars).
 */
export function downloadBlob(blob: Blob, filename: string): void {
  void blob;
  void filename;
  throw new Error('not implemented');
}

/** Open the native file picker and resolve with the chosen files ([] if cancelled). */
export function pickFiles(opts: { accept?: string; multiple?: boolean }): Promise<File[]> {
  void opts;
  throw new Error('not implemented');
}

/** 'board-2026-01-31-1542' style timestamped base name. */
export function timestampedName(prefix: string): string {
  void prefix;
  throw new Error('not implemented');
}
