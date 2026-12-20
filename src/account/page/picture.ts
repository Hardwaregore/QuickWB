/**
 * Turning a chosen image into a profile picture, in the browser: read it,
 * let the user move and zoom a square cut-out (shown as the circle others
 * will see), then scale it down and encode it as WebP (JPEG where the browser
 * cannot) small enough for the server. The arithmetic is in crop.ts.
 */
import './picture.css';
import { AVATAR_MAX_BYTES } from '../../../server/protocol';
import { h } from '../../ui/dom';
import { centredCrop, cropRect, encodeSteps, MAX_ZOOM, outputSide, panCrop, zoomCrop, type Crop } from './crop';
import { button, cardFooter, setBusy, uid } from './kit';

/** A decoded image, upright (the camera's rotation applied). */
export interface Picture {
  readonly source: CanvasImageSource;
  readonly width: number;
  readonly height: number;
  /** Free it. */
  close(): void;
}

/** A problem with the chosen file; `message` is for the user. */
export class PictureError extends Error {}

/** Far above any photo; keeps a mistaken video or archive from being decoded. */
const MAX_FILE_BYTES = 40 * 1024 * 1024;

export async function readPicture(file: Blob): Promise<Picture> {
  if (file.type !== '' && !file.type.startsWith('image/')) throw new PictureError('That file is not a picture.');
  if (file.size > MAX_FILE_BYTES) throw new PictureError('That picture is too large. Choose one under 40 MB.');
  if (typeof createImageBitmap === 'function') {
    try {
      const bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' });
      if (bitmap.width > 0 && bitmap.height > 0) return { source: bitmap, width: bitmap.width, height: bitmap.height, close: () => bitmap.close() };
    } catch {
      // Some formats only decode through <img>.
    }
  }
  const url = URL.createObjectURL(file);
  try {
    const img = new Image();
    img.src = url;
    await img.decode();
    if (!img.naturalWidth || !img.naturalHeight) throw new Error('no size');
    return { source: img, width: img.naturalWidth, height: img.naturalHeight, close: () => URL.revokeObjectURL(url) };
  } catch {
    URL.revokeObjectURL(url);
    throw new PictureError('This browser cannot read that picture. Try a PNG or JPEG file.');
  }
}

function draw(canvas: HTMLCanvasElement, picture: Picture, crop: Crop, side: number, background?: string): void {
  if (canvas.width !== side || canvas.height !== side) {
    canvas.width = side;
    canvas.height = side;
  }
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  const rect = cropRect(picture.width, picture.height, crop);
  ctx.clearRect(0, 0, side, side);
  if (background) {
    ctx.fillStyle = background;
    ctx.fillRect(0, 0, side, side);
  }
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(picture.source, rect.x, rect.y, rect.side, rect.side, 0, 0, side, side);
}

const toBlob = (canvas: HTMLCanvasElement, type: string, quality: number): Promise<Blob | null> =>
  new Promise((resolve) => canvas.toBlob(resolve, type, quality));

/** The cut-out as a file the server takes: at most AVATAR_SIDE pixels a side and AVATAR_MAX_BYTES. */
export async function encodePicture(picture: Picture, crop: Crop): Promise<Blob> {
  const canvas = document.createElement('canvas');
  // Unknown until tried: a browser that cannot write WebP answers with a PNG.
  let webp: boolean | null = null;
  for (const step of encodeSteps(outputSide(picture.width, picture.height, crop))) {
    let blob: Blob | null = null;
    if (webp !== false) {
      draw(canvas, picture, crop, step.side);
      blob = await toBlob(canvas, 'image/webp', step.quality);
      webp = blob?.type === 'image/webp';
    }
    if (!webp) {
      // JPEG has no transparency: white under the picture.
      draw(canvas, picture, crop, step.side, '#ffffff');
      blob = await toBlob(canvas, 'image/jpeg', step.quality);
    }
    if (blob && blob.size > 0 && blob.size <= AVATAR_MAX_BYTES) return blob;
  }
  throw new PictureError('This picture could not be made small enough. Try another one.');
}

export interface PictureEditor {
  readonly el: HTMLElement;
  /** Put the keyboard on the picture. */
  focus(): void;
  /** Stop drawing and free the picture. */
  destroy(): void;
}

export interface PictureEditorOptions {
  readonly picture: Picture;
  onCancel(): void;
  /** Store the encoded picture. Resolves with what went wrong, for the user; '' when it is stored. */
  onSave(image: Blob): Promise<string>;
}

/**
 * The cropping view: drag the picture (or use the arrow keys), zoom with the
 * slider, two fingers or + and -, and see it as a circle at the sizes it is
 * shown elsewhere. Nothing leaves the browser until Save.
 */
export function pictureEditor(o: PictureEditorOptions): PictureEditor {
  const { picture } = o;
  let crop = centredCrop(picture.width, picture.height);
  let alive = true;
  let frame = 0;

  const helpId = uid('crop-help');
  const canvas = h('canvas', { class: 'acct-crop-canvas' });
  const stage = h(
    'div',
    { class: 'acct-crop-stage', tabindex: '0', role: 'group', 'aria-label': 'Position of the picture', 'aria-describedby': helpId },
    canvas,
    h('span', { class: 'acct-crop-ring', 'aria-hidden': 'true' }),
  );
  const zoomId = uid('crop-zoom');
  const zoom = h('input', { type: 'range', class: 'range acct-crop-zoom', id: zoomId, min: '1', max: String(MAX_ZOOM), step: '0.01' });
  zoom.value = '1';
  const previews = [56, 32].map((size) => {
    const el = h('canvas', { class: 'acct-crop-preview', style: `width:${size}px;height:${size}px`, 'aria-hidden': 'true' });
    return { el, size };
  });
  const error = h('p', { class: 'acct-error', role: 'alert', hidden: true });
  const cancel = button({ label: 'Cancel', onClick: () => o.onCancel() });
  const save = button({ label: 'Save picture', kind: 'primary' });

  const paint = (): void => {
    frame = 0;
    if (!alive) return;
    const ratio = Math.min(3, window.devicePixelRatio || 1);
    const view = stage.clientWidth;
    if (view > 0) draw(canvas, picture, crop, Math.round(view * ratio));
    for (const p of previews) draw(p.el, picture, crop, Math.round(p.size * ratio));
    zoom.value = String(crop.zoom);
    zoom.style.setProperty('--fill', `${((crop.zoom - 1) / (MAX_ZOOM - 1)) * 100}%`);
    zoom.setAttribute('aria-valuetext', `${Math.round(crop.zoom * 100)}%`);
  };
  const update = (next: Crop): void => {
    crop = next;
    if (!frame) frame = requestAnimationFrame(paint);
  };
  const pan = (dx: number, dy: number): void => update(panCrop(picture.width, picture.height, crop, dx, dy, stage.clientWidth || 1));
  const setZoom = (value: number): void => update(zoomCrop(picture.width, picture.height, crop, value));

  // One finger (or the mouse) moves the picture; two fingers also zoom it.
  const touches = new Map<number, { x: number; y: number }>();
  const spread = (): number => {
    const [a, b] = [...touches.values()];
    return a && b ? Math.hypot(a.x - b.x, a.y - b.y) : 0;
  };
  stage.addEventListener('pointerdown', (e) => {
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    stage.setPointerCapture(e.pointerId);
    touches.set(e.pointerId, { x: e.clientX, y: e.clientY });
    stage.classList.add('dragging');
  });
  stage.addEventListener('pointermove', (e) => {
    const last = touches.get(e.pointerId);
    if (!last) return;
    const before = spread();
    touches.set(e.pointerId, { x: e.clientX, y: e.clientY });
    // With two fingers each one carries half of the move.
    const share = touches.size > 1 ? 0.5 : 1;
    pan((e.clientX - last.x) * share, (e.clientY - last.y) * share);
    const after = spread();
    if (touches.size === 2 && before > 0 && after > 0) setZoom(crop.zoom * (after / before));
  });
  const lift = (e: PointerEvent): void => {
    touches.delete(e.pointerId);
    if (touches.size === 0) stage.classList.remove('dragging');
  };
  stage.addEventListener('pointerup', lift);
  stage.addEventListener('pointercancel', lift);
  stage.addEventListener('keydown', (e) => {
    const step = e.shiftKey ? 48 : 12;
    if (e.key === 'ArrowLeft') pan(-step, 0);
    else if (e.key === 'ArrowRight') pan(step, 0);
    else if (e.key === 'ArrowUp') pan(0, -step);
    else if (e.key === 'ArrowDown') pan(0, step);
    else if (e.key === '+' || e.key === '=') setZoom(crop.zoom + 0.1);
    else if (e.key === '-') setZoom(crop.zoom - 0.1);
    else return;
    e.preventDefault();
    e.stopPropagation();
  });
  zoom.addEventListener('input', () => setZoom(Number(zoom.value)));

  let saving = false;
  save.addEventListener('click', () => {
    if (saving) return;
    saving = true;
    error.hidden = true;
    setBusy(save, true, 'Saving…');
    cancel.disabled = true;
    void encodePicture(picture, crop)
      .then((blob) => o.onSave(blob))
      .catch((err: unknown) => (err instanceof PictureError ? err.message : 'The picture could not be prepared.'))
      .then((problem) => {
        saving = false;
        if (!alive) return;
        setBusy(save, false);
        cancel.disabled = false;
        error.textContent = problem;
        error.hidden = problem === '';
      });
  });

  const el = h(
    'div',
    { class: 'acct-crop' },
    stage,
    h(
      'div',
      { class: 'acct-crop-side' },
      h('p', { class: 'acct-hint', id: helpId, text: 'Drag the picture to place it. The arrow keys move it too.' }),
      h('div', { class: 'acct-crop-zoomrow' }, h('label', { class: 'acct-label', for: zoomId, text: 'Zoom' }), zoom),
      h('div', { class: 'acct-crop-previews' }, ...previews.map((p) => p.el), h('span', { class: 'acct-hint', text: 'How others see it' })),
      error,
      cardFooter(cancel, save),
    ),
  );
  // Escape closes the editor, not the page.
  el.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || saving) return;
    e.preventDefault();
    e.stopPropagation();
    o.onCancel();
  });

  // The stage has no size until it is in the page, and a new one when the window changes.
  const sized = new ResizeObserver(() => update(crop));
  sized.observe(stage);

  return {
    el,
    focus: () => stage.focus({ preventScroll: true }),
    destroy() {
      alive = false;
      sized.disconnect();
      if (frame) cancelAnimationFrame(frame);
      picture.close();
    },
  };
}
