/**
 * Decoding imported text files without losing data. Owner: io agent.
 */

/** Share of control characters above which decoded text is treated as binary. */
const MAX_CONTROL_SHARE = 0.02;

/** True when the text holds NUL or too many control characters (other than tab / newline / CR / form feed). */
function looksBinary(text: string): boolean {
  if (text.includes('\0')) return true;
  let control = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if ((c < 0x20 && c !== 9 && c !== 10 && c !== 13 && c !== 12) || (c >= 0x7f && c <= 0x9f)) control++;
  }
  return control > text.length * MAX_CONTROL_SHARE;
}

function decode(label: string, bytes: Uint8Array, fatal: boolean): string | null {
  try {
    return new TextDecoder(label, { fatal }).decode(bytes);
  } catch {
    return null;
  }
}

/** Max share of non-ASCII bytes (among non-whitespace bytes) in text accepted as windows-1252 (a few are always allowed). */
const MAX_LATIN_HIGH_SHARE = 0.3;
const MIN_LATIN_HIGH_ALLOWED = 4;

/**
 * True when non-UTF-8 bytes plausibly are Latin (windows-1252 / Latin-1)
 * text: mostly ASCII, with non-ASCII bytes appearing alone or in pairs
 * (accented letters, smart quotes, euro sign). Multi-byte legacy encodings
 * (Shift_JIS, GBK, Big5, EUC-*) and single-byte non-Latin ones (cp1251,
 * cp1253 ...) produce long runs of high bytes and are rejected, so such
 * files stay file cards with their original bytes instead of becoming mojibake.
 */
function plausiblyLatin(bytes: Uint8Array): boolean {
  let high = 0;
  let solid = 0;
  let run = 0;
  for (const b of bytes) {
    if (b === 0x20 || b === 0x09 || b === 0x0a || b === 0x0d) {
      run = 0;
      continue;
    }
    solid++;
    if (b >= 0x80) {
      high++;
      run++;
      if (run > 2) return false;
    } else run = 0;
  }
  return high <= Math.max(MIN_LATIN_HIGH_ALLOWED, solid * MAX_LATIN_HIGH_SHARE);
}

/**
 * Decode the bytes of a text file, or null when they do not look like text
 * (the caller then keeps the file as a file card so the bytes are preserved).
 *  - UTF-16 with a byte-order mark is decoded as such.
 *  - Otherwise strict UTF-8 (a UTF-8 BOM is dropped); on invalid UTF-8,
 *    windows-1252 (which also covers Latin-1 text) but only when the bytes
 *    plausibly are Latin text (see plausiblyLatin); other legacy encodings
 *    (Shift_JIS, GBK, cp1251 ...) give null.
 *  - Text containing NUL or more than 2% control characters counts as binary.
 */
export function decodeTextBytes(bytes: Uint8Array): string | null {
  let text: string | null;
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) text = decode('utf-16le', bytes, true);
  else if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) text = decode('utf-16be', bytes, true);
  else text = decode('utf-8', bytes, true) ?? (plausiblyLatin(bytes) ? decode('windows-1252', bytes, false) : null);
  return text === null || looksBinary(text) ? null : text;
}
