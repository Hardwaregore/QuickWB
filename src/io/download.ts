/** Owner: io agent. */

/** Object URLs are revoked this long after the click; revoking immediately can cancel the download in some browsers. */
const REVOKE_DELAY_MS = 10_000;

/** Strip path separators, control and reserved characters; never empty; max 120 chars (extension kept). */
export function sanitizeFilename(name: string): string {
  let clean = String(name).replace(/[\u0000-\u001f\u007f<>:"/\\|?*]+/g, '_').trim();
  clean = clean.replace(/^[.\s]+/, '').replace(/[.\s]+$/, '');
  if (!clean) clean = 'download';
  if (clean.length > 120) {
    const dot = clean.lastIndexOf('.');
    const ext = dot > 0 && clean.length - dot <= 16 ? clean.slice(dot) : '';
    clean = clean.slice(0, 120 - ext.length) + ext;
  }
  return clean;
}

/**
 * Save a blob to the user's disk via a temporary <a download> (always a
 * download, never a navigation; revoke the object URL afterwards).
 * `filename` is sanitised (no path separators / control chars, max 120 chars).
 */
export function downloadBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = sanitizeFilename(filename);
  a.rel = 'noopener';
  a.style.display = 'none';
  document.body.appendChild(a);
  try {
    a.click();
  } finally {
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), REVOKE_DELAY_MS);
  }
}

/** Open the native file picker and resolve with the chosen files ([] if cancelled). */
export function pickFiles(opts: { accept?: string; multiple?: boolean }): Promise<File[]> {
  return new Promise((resolve) => {
    const input = document.createElement('input');
    input.type = 'file';
    if (opts.accept) input.accept = opts.accept;
    input.multiple = opts.multiple ?? false;
    input.style.display = 'none';
    let settled = false;
    const finish = (files: File[]): void => {
      if (settled) return;
      settled = true;
      input.remove();
      resolve(files);
    };
    input.addEventListener('change', () => finish(input.files ? [...input.files] : []));
    // 'cancel' fires in modern browsers when the picker is dismissed.
    input.addEventListener('cancel', () => finish([]));
    document.body.appendChild(input);
    input.click();
  });
}

/** 'board-2026-01-31-1542' style timestamped base name. */
export function timestampedName(prefix: string): string {
  const d = new Date();
  const p = (n: number): string => String(n).padStart(2, '0');
  return `${prefix}-${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}`;
}
