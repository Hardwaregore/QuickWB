/**
 * The arithmetic of cropping a profile picture: a square cut out of the
 * chosen image, moved and zoomed by the user, then scaled down and encoded
 * until it fits the server's limit. DOM-free; page/picture.ts draws with it.
 */

/** Where the square is: `zoom` 1 is the largest square that fits, (cx, cy) its centre in image pixels. */
export interface Crop {
  readonly zoom: number;
  readonly cx: number;
  readonly cy: number;
}

export interface CropRect {
  readonly x: number;
  readonly y: number;
  readonly side: number;
}

export const MAX_ZOOM = 4;
/** The stored picture is at most this many pixels a side (well under the server's AVATAR_MAX_SIDE). */
export const AVATAR_SIDE = 512;
/** Not smaller than this, so a tiny source is not shown as a few blurry pixels at every size. */
const MIN_SIDE = 96;

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/** Side of the square in image pixels. */
export function cropSide(width: number, height: number, zoom: number): number {
  return Math.min(width, height) / clamp(zoom, 1, MAX_ZOOM);
}

/** Keeps the square inside the image. */
export function clampCrop(width: number, height: number, crop: Crop): Crop {
  const zoom = clamp(Number.isFinite(crop.zoom) ? crop.zoom : 1, 1, MAX_ZOOM);
  const half = cropSide(width, height, zoom) / 2;
  return {
    zoom,
    cx: clamp(Number.isFinite(crop.cx) ? crop.cx : width / 2, half, width - half),
    cy: clamp(Number.isFinite(crop.cy) ? crop.cy : height / 2, half, height - half),
  };
}

/** The middle of the picture, as large as it goes. */
export function centredCrop(width: number, height: number): Crop {
  return clampCrop(width, height, { zoom: 1, cx: width / 2, cy: height / 2 });
}

export function cropRect(width: number, height: number, crop: Crop): CropRect {
  const c = clampCrop(width, height, crop);
  const side = cropSide(width, height, c.zoom);
  return { x: c.cx - side / 2, y: c.cy - side / 2, side };
}

/** Drag the picture by (dx, dy) pixels of a view `view` pixels wide: the square moves the other way. */
export function panCrop(width: number, height: number, crop: Crop, dx: number, dy: number, view: number): Crop {
  const scale = cropSide(width, height, crop.zoom) / view;
  return clampCrop(width, height, { zoom: crop.zoom, cx: crop.cx - dx * scale, cy: crop.cy - dy * scale });
}

/** Zoom about the centre of the square. */
export function zoomCrop(width: number, height: number, crop: Crop, zoom: number): Crop {
  return clampCrop(width, height, { ...crop, zoom });
}

/** Pixels a side of the stored picture: the square as it is, between MIN_SIDE and AVATAR_SIDE. */
export function outputSide(width: number, height: number, crop: Crop): number {
  return clamp(Math.round(cropSide(width, height, crop.zoom)), MIN_SIDE, AVATAR_SIDE);
}

export interface EncodeStep {
  readonly side: number;
  readonly quality: number;
}

/**
 * What to try, best first, until the encoded picture fits: lower quality at
 * full size, then smaller. The last step fits any picture.
 */
export function encodeSteps(side: number): readonly EncodeStep[] {
  const sides = [side, 384, 256, 128].filter((s, i) => i === 0 || s < side);
  return sides.flatMap((s) => [0.9, 0.8, 0.65, 0.5].map((quality) => ({ side: s, quality })));
}
