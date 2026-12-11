/**
 * Text measurement + layout shared by element sizing, the renderer and the
 * text editor. Owner: core-geometry agent.
 *
 * All measuring happens at REF_FONT_PX and is scaled by fontSize / REF_FONT_PX
 * so that it works for any (tiny or huge) world font size.
 */
import type { FontFamily, Style } from './types';

const TODO = (): never => {
  throw new Error('not implemented');
};

/** CSS font-family stack for a FontFamily (system fonts only, no web fonts). */
export function fontStack(family: FontFamily): string {
  return TODO();
}
/** CSS `font` shorthand at `px` size, e.g. "400 100px system-ui, ...". */
export function fontCss(family: FontFamily, px: number): string {
  return TODO();
}

/** Measures the advance width of a single line at REF_FONT_PX. */
export type TextMeasurer = (text: string, family: FontFamily) => number;

/**
 * Replace the measurer (tests, or null to restore the default). The default
 * uses a shared offscreen 2D canvas context; when no canvas is available
 * (node) it falls back to a deterministic estimate of 0.55 * REF_FONT_PX per
 * character (0.6 for 'mono').
 */
export function setTextMeasurer(measurer: TextMeasurer | null): void {
  TODO();
}

export interface TextLayout {
  /** Visual lines after applying '\n' breaks and (optional) wrapping. */
  readonly lines: readonly string[];
  /** Widest line, world units. */
  readonly width: number;
  /** lines.length * lineHeight, world units. An empty string still has one line. */
  readonly height: number;
  /** World units (fontSize * LINE_HEIGHT). */
  readonly lineHeight: number;
}

/**
 * Lay out `text` for a style (uses fontSize + fontFamily; world units in and
 * out). When `maxWidth` is a number, lines are word-wrapped to it (words
 * longer than the width are broken by character); null means no wrapping.
 */
export function layoutText(
  text: string,
  style: Pick<Style, 'fontSize' | 'fontFamily'>,
  maxWidth: number | null,
): TextLayout {
  return TODO();
}

/** Inner padding between a shape/note edge and its label, world units (0.5 * fontSize). */
export function labelPadding(style: Pick<Style, 'fontSize'>): number {
  return TODO();
}
