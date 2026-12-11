import type { Color, ThemeName } from './types';

export const APP_NAME = 'QuickWB';
export const FILE_EXTENSION = '.qwb';
export const FILE_FORMAT_VERSION = 1;

/** Zoom limits (screen px per world unit). 24 orders of magnitude: effectively infinite. */
export const MIN_ZOOM = 1e-12;
export const MAX_ZOOM = 1e12;

/** Stroke width presets, in SCREEN px at creation time. */
export const STROKE_WIDTHS = [2, 4, 8, 14] as const;
/** Font size presets, in SCREEN px at creation time. */
export const FONT_SIZES = [16, 24, 36, 56] as const;

/** Stroke / text colours offered in the style panel (first is the default). */
export const STROKE_COLORS: readonly Color[] = [
  'ink', '#868e96', '#e03131', '#f08c00', '#2f9e44', '#1971c2', '#9c36b5',
];
/** Fill colours offered in the style panel (first is the default). */
export const FILL_COLORS: readonly Color[] = [
  'transparent', '#ffc9c9', '#ffd8a8', '#ffec99', '#b2f2bb', '#a5d8ff', '#d0bfff', '#e9ecef',
];
export const HIGHLIGHTER_DEFAULT_COLOR: Color = '#ffd43b';
export const NOTE_DEFAULT_FILL: Color = '#ffec99';
/** Text on sticky notes is always dark, whatever the theme. */
export const NOTE_TEXT_COLOR = '#1b1b1f';

export interface ThemeColors {
  /** Board background. */
  readonly background: string;
  /** What the 'ink' colour resolves to. */
  readonly ink: string;
  /** Dot grid colour. */
  readonly grid: string;
  /** Selection outlines, handles, marquee, crop frame. */
  readonly accent: string;
}

export const THEMES: Record<ThemeName, ThemeColors> = {
  light: { background: '#ffffff', ink: '#1b1b1f', grid: '#d5d7dc', accent: '#2f6fed' },
  dark: { background: '#17171a', ink: '#ececf1', grid: '#34353b', accent: '#6b9bff' },
};

/** Line height as a multiple of font size. */
export const LINE_HEIGHT = 1.3;
/** Canvas text is always laid out / drawn at this px size and scaled, so extreme zooms work. */
export const REF_FONT_PX = 100;

/** Hard caps for exported rasters (browser canvas limits). */
export const MAX_EXPORT_DIMENSION = 16384;
export const MAX_EXPORT_PIXELS = 64_000_000;
