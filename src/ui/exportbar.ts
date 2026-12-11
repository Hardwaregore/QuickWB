/**
 * Export controls shown while store.mode === 'export'. Owner: ui-editing agent.
 *
 * A floating bar -- the board itself shows the crop frame (drawn by the Board,
 * manipulated through the crop tool). Format / scale / background are
 * remembered for the session. It always shows the short hint "Drag to crop,
 * or use Auto crop" and never overflows the viewport (rows wrap): one row
 * top-centre on wide screens, two rows top-centre below 1100 px, docked at
 * the bottom on phones (< 640 px), and a compact column on the right in short
 * landscape windows (height < 500 px).
 * The bar must not hide the crop frame: on entering export mode (and for
 * Auto crop) the crop is fitted into the largest part of the board the bar
 * leaves free, when it would otherwise reach under the bar.
 */
import type { App } from '../app';
import { worldRectToScreen } from '../core/camera';
import { autoCrop, exportAndDownload, exportBaseScale, exportPixelSize, type ExportFormat } from '../io/export';
import { h } from './dom';
import { cameraFittingRect, largestFreeRect, rectsOverlap } from './layout';
import { icon } from './icons';
import { rovingRadios, setTip } from './widgets';

const SCALES = [1, 2, 4] as const;
const AUTO_CROP_PADDING_PX = 80;
/** Room kept between the bar and the crop frame (the frame's handles stick out a little). */
const BAR_CLEARANCE_PX = 16;

export function mountExportBar(app: App, root: HTMLElement): void {
  const { store, actions } = app;

  let format: ExportFormat = 'png';
  let multiplier: number = 1;
  let background = true;
  let busy = false;

  const segButton = (label: string, aria: string, onClick: () => void): HTMLButtonElement =>
    h('button', { type: 'button', class: 'seg-btn eb-seg-btn', role: 'radio', 'aria-label': aria, onclick: onClick }, h('span', { class: 'seg-text', text: label }));

  const formatBtns = (['png', 'pdf'] as const).map((f) =>
    segButton(f.toUpperCase(), `${f.toUpperCase()} format`, () => {
      format = f;
      sync();
    }),
  );
  const scaleBtns = SCALES.map((s) =>
    segButton(`${s}x`, `${s}x scale`, () => {
      multiplier = s;
      sync();
    }),
  );
  const formatSeg = h('div', { class: 'seg', role: 'radiogroup', 'aria-label': 'Format' }, ...formatBtns);
  const scaleSeg = h('div', { class: 'seg', role: 'radiogroup', 'aria-label': 'Scale' }, ...scaleBtns);
  const syncFormatRoving = rovingRadios(formatSeg);
  const syncScaleRoving = rovingRadios(scaleSeg);

  const autoBtn = h(
    'button',
    { type: 'button', class: 'btn eb-auto', onclick: () => autoCropNow() },
    icon('crop', 18),
    h('span', { text: 'Auto crop' }),
  );
  setTip(autoBtn, 'Crop to fit all content');

  const bgSwitch = h(
    'button',
    { type: 'button', class: 'eb-switch', role: 'switch', onclick: () => {
      background = !background;
      sync();
    } },
    h('span', { class: 'eb-track', 'aria-hidden': 'true' }, h('span', { class: 'eb-thumb' })),
    h('span', { class: 'eb-switch-label', text: 'Background' }),
  );

  const sizeText = h('span', { class: 'eb-size-text' });
  const maxNote = h('span', { class: 'eb-max', text: 'max size', hidden: true });
  const size = h('div', { class: 'eb-size', 'aria-live': 'polite' }, sizeText, maxNote);

  const cancelBtn = h('button', { type: 'button', class: 'btn eb-cancel', onclick: () => actions.cancelExport() }, h('span', { text: 'Cancel' }));
  const exportLabel = h('span', { class: 'eb-export-label', text: 'Export' });
  const exportBtn = h('button', { type: 'button', class: 'btn primary eb-export', onclick: () => void runExport() }, icon('download', 18), exportLabel);

  const bar = h(
    'div',
    { class: 'chrome export-bar card', role: 'toolbar', 'aria-label': 'Export', hidden: true },
    h('span', { class: 'eb-hint', text: 'Drag to crop, or use Auto crop' }),
    h('div', { class: 'eb-row' }, autoBtn, formatSeg, scaleSeg, bgSwitch),
    h('div', { class: 'eb-row eb-actions' }, size, cancelBtn, exportBtn),
  );
  root.append(bar);

  function autoCropNow(): void {
    const crop = autoCrop(store.elements);
    if (!crop) return;
    store.setCrop(crop);
    fitCropBesideBar(true);
  }

  /** Screen rect of the bar relative to the board (null while hidden). */
  function barRect(): { x: number; y: number; w: number; h: number } | null {
    if (bar.hidden) return null;
    const b = bar.getBoundingClientRect();
    const c = (document.getElementById('board') ?? document.body).getBoundingClientRect();
    return { x: b.left - c.left, y: b.top - c.top, w: b.width, h: b.height };
  }

  /**
   * Fit the crop into the largest board area the bar leaves free -- always
   * (`force`, Auto crop) or only when the crop frame currently reaches under the bar.
   */
  function fitCropBesideBar(force: boolean): void {
    const crop = store.crop;
    const vp = store.viewport;
    const b = barRect();
    if (!crop || !(vp.w > 0 && vp.h > 0) || !b) return;
    const s = worldRectToScreen(store.camera, crop);
    const reach = { x: b.x - BAR_CLEARANCE_PX, y: b.y - BAR_CLEARANCE_PX, w: b.w + 2 * BAR_CLEARANCE_PX, h: b.h + 2 * BAR_CLEARANCE_PX };
    if (!force && !rectsOverlap(s, reach)) return;
    const area = largestFreeRect(vp, b, BAR_CLEARANCE_PX);
    const pad = Math.max(BAR_CLEARANCE_PX, Math.min(AUTO_CROP_PADDING_PX, 0.12 * Math.min(area.w, area.h)));
    store.setCamera(cameraFittingRect(crop, area, pad));
  }

  async function runExport(): Promise<void> {
    const crop = store.crop;
    if (busy || !crop || !(crop.w > 0 && crop.h > 0)) return;
    busy = true;
    sync();
    try {
      await exportAndDownload(app, { format, multiplier, background: format === 'pdf' ? true : background });
    } finally {
      busy = false;
      sync();
    }
  }

  function sync(): void {
    const exporting = store.mode === 'export';
    bar.hidden = !exporting;
    if (!exporting) return;

    formatBtns.forEach((b, i) => setOn(b, (['png', 'pdf'] as const)[i] === format, busy));
    scaleBtns.forEach((b, i) => setOn(b, SCALES[i] === multiplier, busy));
    syncFormatRoving();
    syncScaleRoving();
    const pdf = format === 'pdf';
    bgSwitch.setAttribute('aria-checked', String(pdf || background));
    bgSwitch.classList.toggle('on', pdf || background);
    bgSwitch.disabled = pdf || busy;
    bgSwitch.title = pdf ? 'PDF pages always have a background' : 'Paint the board background';

    autoBtn.disabled = store.elements.length === 0 || busy;
    cancelBtn.disabled = busy;

    const crop = store.crop;
    const valid = !!crop && crop.w > 0 && crop.h > 0 && Number.isFinite(crop.w) && Number.isFinite(crop.h);
    if (crop && valid) {
      const px = exportPixelSize(crop, exportBaseScale() * multiplier);
      sizeText.textContent = `${px.width.toLocaleString('en-US')} × ${px.height.toLocaleString('en-US')} px`;
      maxNote.hidden = !px.limited;
    } else {
      sizeText.textContent = 'Select an area';
      maxNote.hidden = true;
    }
    exportBtn.disabled = !valid || busy;
    exportLabel.textContent = busy ? 'Exporting…' : 'Export';
    bar.classList.toggle('busy', busy);
    bar.setAttribute('aria-busy', String(busy));
  }

  store.subscribe((changed) => {
    if (changed.has('mode') || changed.has('crop') || changed.has('elements')) sync();
    // beginExport sets the crop and camera right after the mode: check once they are in place.
    if (changed.has('mode') && store.mode === 'export') requestAnimationFrame(() => fitCropBesideBar(false));
  });

  // Enter exports unless focus is in another control (action buttons handle Enter themselves;
  // the option toggles keep focus after a click, so Enter there should still export).
  window.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' || e.isComposing || e.defaultPrevented || store.mode !== 'export') return;
    if (e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return;
    const t = e.target;
    if (t instanceof HTMLElement && !t.closest('.export-bar .seg, .export-bar .eb-switch')) {
      if (t.closest('button, input, select, textarea, a, [role="menu"], [role="dialog"]')) return;
    }
    if (document.querySelector('[aria-modal="true"]')) return;
    e.preventDefault();
    void runExport();
  });

  sync();
}

function setOn(btn: HTMLButtonElement, on: boolean, disabled: boolean): void {
  btn.classList.toggle('on', on);
  btn.setAttribute('aria-checked', String(on));
  btn.disabled = disabled;
}
