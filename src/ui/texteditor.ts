/**
 * In-place text editing overlay. Owner: ui-editing agent.
 *
 * Watches store.editingId. While an element is being edited, a borderless,
 * transparent <textarea> is positioned exactly over the element's text
 * (same font via fontCss/fontStack, size = fontSize * z px, LINE_HEIGHT,
 * colour, alignment, rotation via CSS transform about the element centre) so
 * that what you type lines up with what the renderer will draw. The renderer
 * does not draw the edited element's text meanwhile.
 *  - text elements: no wrapping (white-space: pre), textarea grows with content.
 *  - rect / ellipse / diamond: wraps to w - 2 * labelPadding, centred, vertically centred.
 *  - note: wraps to w - 2 * labelPadding, starts top-left (respect textAlign).
 *  - On start: focus, caret at end (select all for an existing element is NOT wanted).
 *    If the text would be unreadably small (< 10 px) or absurdly large on
 *    screen (> viewport height / 2), first zoom the camera so the element is
 *    comfortably visible.
 *  - On every input: update the element transiently so boxes/notes resize live.
 *  - Follows camera changes (pan/zoom while editing keeps it aligned).
 *  - Finish when: Escape, Mod+Enter, blur, or store.editingId changes to
 *    something else. On finish: trim trailing whitespace; an empty 'text'
 *    element is removed; if nothing changed -> store.rollback(); otherwise
 *    store.commit(). Then store.setEditing(null) (if still pointing at it).
 *  - Key events inside the textarea must not reach global shortcuts.
 *  - The textarea is never rendered below 16 px / above 200 px (iOS zoom,
 *    absurd sizes): the wrapper is CSS-scaled instead so it still coincides.
 */
import type { App } from '../app';
import { fitRect } from '../core/camera';
import { LINE_HEIGHT } from '../core/constants';
import { relayout } from '../core/elements';
import { fontCss, labelPadding, layoutText } from '../core/text';
import type { ShapeElement, TextElement, WBElement } from '../core/types';
import { textColor } from '../render/renderer';
import { h } from './dom';

type TextBearing = ShapeElement | TextElement;

const MIN_FONT_PX = 16;
const MAX_FONT_PX = 200;
/** Below / above these on-screen sizes the camera is adjusted when editing starts. */
const TOO_SMALL_PX = 10;
const COMFY_FONT_PX = 24;

function isTextBearing(el: WBElement | undefined): el is TextBearing {
  return !!el && (el.type === 'text' || el.type === 'rect' || el.type === 'ellipse' || el.type === 'diamond' || el.type === 'note');
}

interface Session {
  readonly id: string;
  /** Text when editing started (decides rollback vs commit). */
  readonly original: string;
  readonly wrap: HTMLElement;
  readonly ta: HTMLTextAreaElement;
  readonly dispose: () => void;
}

export function initTextEditor(app: App, root: HTMLElement): void {
  const { store } = app;
  let session: Session | null = null;
  // overflow: clip (unlike hidden) cannot be scrolled by the browser to reveal the caret.
  const layer = h('div', { class: 'text-editor-layer' });
  root.append(layer);
  /** Re-entrancy guard: our own store calls notify our own subscriber. */
  let busy = false;
  /** Set when the close was caused by undo / redo / load (leave the store alone). */
  let historyChange = false;

  /** Zoom so the element's text is comfortably readable; keeps it centred in the view. */
  const ensureReadable = (el: TextBearing): void => {
    const vp = store.viewport;
    const fs = el.style.fontSize;
    if (!(fs > 0) || !(vp.w > 0 && vp.h > 0)) return;
    const px = fs * store.camera.z;
    if (px >= TOO_SMALL_PX && px <= vp.h / 2) return;
    const rect = { x: el.x, y: el.y, w: el.w, h: el.h };
    const fit = fitRect(rect, vp, 80);
    // Prefer showing the whole element, but never at an unreadable or silly text size.
    let z = Math.min(fit.z, (vp.h / 4) / fs);
    if (fs * z < TOO_SMALL_PX) z = COMFY_FONT_PX / fs;
    const cx = el.x + el.w / 2;
    const cy = el.y + el.h / 2;
    store.setCamera({ x: cx - vp.w / (2 * z), y: cy - vp.h / (2 * z), z });
  };

  const place = (s: Session): void => {
    const el = store.getElement(s.id);
    if (!isTextBearing(el)) return;
    const { wrap, ta } = s;
    const cam = store.camera;
    const fs = el.style.fontSize;
    const fontPx = fs * cam.z;
    const cx = (el.x + el.w / 2 - cam.x) * cam.z;
    const cy = (el.y + el.h / 2 - cam.y) * cam.z;
    if (!(fs > 0) || !Number.isFinite(fontPx) || !Number.isFinite(cx) || !Number.isFinite(cy)) {
      wrap.hidden = true;
      return;
    }
    wrap.hidden = false;
    const inner = Math.min(MAX_FONT_PX, Math.max(MIN_FONT_PX, fontPx));
    const k = fontPx / inner;
    // u: textarea px per world unit.
    const u = inner / fs;
    const W = el.w * u;
    const H = el.h * u;

    wrap.style.width = `${W}px`;
    wrap.style.height = `${H}px`;
    wrap.style.left = `${cx - W / 2}px`;
    wrap.style.top = `${cy - H / 2}px`;
    wrap.style.transform = `rotate(${el.rotation}rad) scale(${k})`;

    // Caret-into-view scrolling inside a not-yet-resized box would shift the text off the canvas rendering.
    ta.scrollLeft = 0;
    ta.scrollTop = 0;
    const isNote = el.type === 'note';
    const isText = el.type === 'text';
    const color = textColor(el, store.theme);
    ta.style.font = fontCss(el.style.fontFamily, inner);
    ta.style.lineHeight = String(LINE_HEIGHT);
    ta.style.color = color;
    ta.style.caretColor = ta.style.color;
    const align = isText || isNote ? el.style.textAlign : 'center';
    ta.style.textAlign = align;

    if (isText) {
      // A little slack so the caret after the last glyph is never clipped by overflow: hidden.
      const slack = inner * 0.15 + 2;
      const shift = align === 'right' ? slack : align === 'center' ? slack / 2 : 0;
      ta.style.left = `${-shift}px`;
      ta.style.top = '0px';
      ta.style.width = `${W + slack}px`;
      ta.style.height = `${H}px`;
      return;
    }
    const padW = labelPadding(el.style);
    const innerW = Math.max(0, el.w - 2 * padW);
    const layout = layoutText(ta.value, el.style, innerW);
    ta.style.left = `${padW * u}px`;
    ta.style.width = `${innerW * u}px`;
    // Measure what the browser actually wrapped so nothing is clipped if it differs from layoutText.
    ta.style.height = '0px';
    const h2 = Math.max(layout.height * u, ta.scrollHeight);
    ta.style.height = `${h2}px`;
    ta.style.top = `${isNote ? padW * u : (H - h2) / 2}px`;
  };

  const finish = (): void => {
    const s = session;
    if (!s) return;
    session = null;
    busy = true;
    try {
      s.dispose();
      const el = store.getElement(s.id);
      if (isTextBearing(el) && !historyChange) {
        const text = el.text.replace(/\s+$/, '');
        const cur = text === el.text ? el : relayout({ ...el, text });
        if (cur !== el) store.updateElements([cur]);
        if (cur.type === 'text' && text === '') {
          if (s.original === '') store.rollback(); // never committed: gone
          if (store.getElement(s.id)) {
            store.removeElements([s.id]);
            store.commit();
          }
        } else if (text === s.original) {
          store.rollback();
        } else {
          store.commit();
        }
      }
      if (store.editingId === s.id) store.setEditing(null);
    } finally {
      busy = false;
    }
  };

  const start = (id: string): void => {
    const el = store.getElement(id);
    if (!isTextBearing(el)) {
      busy = true;
      store.setEditing(null);
      busy = false;
      return;
    }
    busy = true; // the camera change below notifies our own subscriber
    try {
      ensureReadable(el);
    } finally {
      busy = false;
    }

    const ta = h('textarea', {
      class: 'text-editor-input',
      spellcheck: 'false',
      autocapitalize: 'off',
      autocomplete: 'off',
      autocorrect: 'off',
      'aria-label': 'Edit text',
      wrap: el.type === 'text' ? 'off' : 'soft',
      rows: '1',
    });
    ta.value = el.text;
    if (el.type === 'text') ta.classList.add('nowrap');
    const wrap = h('div', { class: 'text-editor' }, ta);

    const onInput = (): void => {
      const cur = store.getElement(id);
      if (!isTextBearing(cur)) return;
      const value = ta.value.replace(/\r\n?/g, '\n');
      if (value !== cur.text) store.updateElements([relayout({ ...cur, text: value })]);
      if (session) place(session);
    };
    const onKey = (e: KeyboardEvent): void => {
      e.stopPropagation();
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === 'Escape' || (e.key === 'Enter' && (e.ctrlKey || e.metaKey))) {
        e.preventDefault();
        finish();
      }
    };
    const stop = (e: Event): void => e.stopPropagation();
    const onBlur = (): void => {
      // Window lost focus (tab switch): keep editing, the caret returns with the window.
      if (document.activeElement === ta) return;
      finish();
    };
    // The textarea sits above the canvas; give it the board's wheel pan / zoom.
    const onWheel = (e: WheelEvent): void => {
      const canvas = document.getElementById('board');
      if (!canvas) return;
      e.preventDefault();
      canvas.dispatchEvent(new WheelEvent('wheel', e));
    };
    ta.addEventListener('input', onInput);
    ta.addEventListener('keydown', onKey);
    ta.addEventListener('keyup', stop);
    ta.addEventListener('keypress', stop);
    ta.addEventListener('blur', onBlur);
    ta.addEventListener('wheel', onWheel, { passive: false });

    const s: Session = {
      id,
      original: el.text,
      wrap,
      ta,
      dispose: () => {
        ta.removeEventListener('blur', onBlur);
        wrap.remove();
      },
    };
    session = s;
    layer.append(wrap);
    place(s);
    ta.focus({ preventScroll: true });
    ta.setSelectionRange(ta.value.length, ta.value.length);
  };

  const sync = (): void => {
    if (session && session.id !== store.editingId) finish();
    if (!session && store.editingId !== null) start(store.editingId);
    else if (session) place(session);
  };

  store.subscribe((changed) => {
    if (busy) return;
    if (!changed.has('editing') && !changed.has('camera') && !changed.has('elements') && !changed.has('viewport') && !changed.has('theme') && !changed.has('mode')) return;
    historyChange = changed.has('history') && changed.has('editing');
    try {
      sync();
    } finally {
      historyChange = false;
    }
  });
}
