/**
 * Draws a board's thumbnail with the board renderer. One board at a time, each
 * with its own decoded images, which are released again right after: the home
 * page holds pixels, never the files.
 */
import { AssetStore } from '../core/assets';
import { THEMES } from '../core/constants';
import { referencedAssetIds } from '../core/serialize';
import type { Asset, DocumentData, ThemeName, WBElement } from '../core/types';
import { ensureMathReady } from '../math';
import { ImageCache } from '../render/images';
import { renderScene } from '../render/renderer';
import { thumbnailCamera } from './fit';

/** CSS px; the canvas is scaled to the card by the stylesheet. */
export const THUMB_W = 320;
export const THUMB_H = 200;

export interface ThumbnailData {
  readonly doc: DocumentData;
  readonly theme: ThemeName;
  /** The files the elements need (image bytes); others may be left out. */
  readonly assets: readonly Asset[];
}

/** The assets a thumbnail has to fetch: images and PDF pages (file cards draw without bytes). */
export function thumbnailAssetIds(elements: readonly WBElement[]): Set<string> {
  return referencedAssetIds(elements.filter((el) => el.type === 'image'));
}

export async function drawThumbnail(canvas: HTMLCanvasElement, data: ThumbnailData): Promise<void> {
  const elements = data.doc.elements;
  const ratio = Math.min(2, Math.max(1, window.devicePixelRatio || 1));
  canvas.width = Math.round(THUMB_W * ratio);
  canvas.height = Math.round(THUMB_H * ratio);
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  const background = (): void => {
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.fillStyle = THEMES[data.theme].background;
    ctx.fillRect(0, 0, canvas.width, canvas.height);
  };
  background();
  const viewport = { w: THUMB_W, h: THUMB_H };
  const camera = thumbnailCamera(elements, viewport);
  if (!camera) return;
  const assets = new AssetStore();
  for (const asset of data.assets) assets.put(asset);
  const images = new ImageCache(assets);
  try {
    await ensureMathReady(elements);
    await images.renderWhenReady(elements, camera, viewport, ratio, () => {
      background();
      renderScene(ctx, elements, camera, viewport, { theme: data.theme, pixelRatio: ratio, images, editingId: null });
    });
  } finally {
    assets.clear();
    images.prune();
  }
}
