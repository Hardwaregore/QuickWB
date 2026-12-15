/**
 * In-place text editing overlay. Owner: ui-editing agent.
 *
 * Watches store.editingId. While an element is being edited, a borderless,
 * transparent <textarea> is positioned exactly over the element's text
 * (same font via fontCss/fontStack, size = fontSize * z px, LINE_HEIGHT,
 * colour, alignment, rotation via CSS transform about the element centre) so
 * that what you type lines up with what the renderer will draw. The renderer
 * does not draw the edited element's text meanwhile.
 *  - Text with math ($...$) is edited as source; a preview of the typeset
 *    result (math/preview.ts) follows below it.
 *  - text elements: no wrapping (white-space: pre), textarea grows with content.
 *  - rect / ellipse / diamond: wraps to w - 2 * labelPadding, centred, vertically centred.
 *  - note: wraps to w - 2 * labelPadding, starts top-left (respect textAlign).
 *  - On start: focus, caret at end (select all for an existing element is NOT wanted).
 *    If the text would be unreadably small (< 10 px) or absurdly large on
 *    screen (> viewport height / 2), first zoom the camera so the element is
 *    comfortably visible.
 *  - On every input: update the element transiently so boxes/notes resize live.
 *  - Follows camera changes (pan/zoom while editing keeps it aligned) and
 *    style changes (colour, font, alignment, opacity apply to the textarea live).
 *  - Finish when: Escape, Mod+Enter, focus or a press leaving the editing area,
 *    or store.editingId changes to something else. On finish: trim trailing
 *    whitespace; an empty 'text' element is removed; if neither the text nor
 *    the style changed -> store.rollback(); otherwise store.commit() (one undo
 *    step for the session). Then store.setEditing(null) (if still pointing at it).
 *  - The editing area is the textarea plus chrome marked `data-keeps-editing`
 *    (the style panel and its narrow-screen toggle), which works on the text
 *    being edited without ending the session:
 *      - mouse / touch presses there do not take the focus (caret, selection
 *        and on-screen keyboard stay); the slider, which needs the focus to be
 *        dragged with a mouse, hands it back on release;
 *      - Tab / Shift+Tab move from the text into the panel and back round to
 *        it; Escape in the panel returns to the text (a second Escape
 *        finishes), Mod+Enter finishes, and typing goes back to the text;
 *      - a press or focus elsewhere finishes, also while the focus is in the
 *        panel (presses on the canvas are left to the tool controller).
 *  - Key events inside the textarea must not reach global shortcuts.
 *  - The textarea is never rendered below 16 px / above 200 px (iOS zoom,
 *    absurd sizes): the wrapper is CSS-scaled instead so it still coincides.
 */
import type { App } from '../app';
import { fitRect } from '../core/camera';
import { LINE_HEIGHT, REF_FONT_PX } from '../core/constants';
import { relayout } from '../core/elements';
import { fontCss, labelPadding, layoutText, measureLine } from '../core/text';
import type { ShapeElement, Style, TextElement, WBElement } from '../core/types';
import { hasMathMarkup, onMathReady } from '../math';
import { createMathPreview } from '../math/preview';
import { themeOnPaper } from '../render/paper';
import { resolveColor, textColor } from '../render/renderer';
import { h } from './dom';
import { focusedByPointer } from './focusorigin';

type TextBearing = ShapeElement | TextElement;

const MIN_FONT_PX = 16;
const MAX_FONT_PX = 200;
/** Below / above these on-screen sizes the camera is adjusted when editing starts. */
const TOO_SMALL_PX = 10;
const COMFY_FONT_PX = 24;
const TRACKING_SAMPLE = 'The quick brown fox jumps over the lazy dog 0123456789';
/** Chrome carrying this attribute belongs to the editing area (see above). */
const KEEPS_EDITING = '[data-keeps-editing]';

function keepsEditing(target: EventTarget | null): HTMLElement | null {
  return target instanceof Element ? target.closest<HTMLElement>(KEEPS_EDITING) : null;
}

function sameStyle(a: Style, b: Style): boolean {
  return (Object.keys(a) as (keyof Style)[]).every((k) => a[k] === b[k]);
}

/** A press on the scrollbar of a scrolling panel (cancelling it would stop the scrollbar drag). */
function onScrollbar(e: MouseEvent, holder: HTMLElement): boolean {
  return e.target === holder && (e.offsetX >= holder.clientWidth || e.offsetY >= holder.clientHeight);
}

function isTextBearing(el: WBElement | undefined): el is TextBearing {
  return !!el && (el.type === 'text' || el.type === 'rect' || el.type === 'ellipse' || el.type === 'diamond' || el.type === 'note');
}

interface Session {
  readonly id: string;
  /** Text and style when editing started (decide rollback vs commit). */
  readonly original: string;
  readonly originalStyle: Style;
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
  const preview = createMathPreview();
  layer.append(preview.element);
  /** Re-entrancy guard: our own store calls notify our own subscriber. */
  let busy = false;
  /** Set when the close was caused by undo / redo / load (leave the store alone). */
  let historyChange = false;

  const trackings = new Map<string, number>();
  /**
   * The canvas sets text at REF_FONT_PX and scales it down. A font with optical sizes (San
   * Francisco on macOS) then runs narrower than the textarea at its real size: the letter
   * spacing (px) that closes the gap, so that lines sit and wrap alike.
   */
  const tracking = (family: Style['fontFamily'], px: number): number => {
    const key = `${family} ${px.toFixed(2)}`;
    let spacing = trackings.get(key);
    if (spacing !== undefined) return spacing;
    const probe = h('span', { text: TRACKING_SAMPLE });
    probe.style.cssText = 'position:absolute;visibility:hidden;white-space:pre';
    probe.style.font = fontCss(family, px);
    layer.append(probe);
    const actual = probe.getBoundingClientRect().width;
    probe.remove();
    const wanted = (measureLine(TRACKING_SAMPLE, family) * px) / REF_FONT_PX;
    // Bounded: a browser's minimum font size would otherwise squash the letters together.
    spacing = actual > 0 ? Math.max(-0.15 * px, Math.min(0.15 * px, (wanted - actual) / TRACKING_SAMPLE.length)) : 0;
    if (trackings.size >= 200) trackings.clear();
    trackings.set(key, spacing);
    return spacing;
  };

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
    const color = textColor(el, themeOnPaper(el, store.elements, store.theme));
    ta.style.font = fontCss(el.style.fontFamily, inner);
    ta.style.letterSpacing = `${tracking(el.style.fontFamily, inner)}px`;
    ta.style.lineHeight = String(LINE_HEIGHT);
    ta.style.color = color;
    ta.style.caretColor = ta.style.color;
    ta.style.opacity = String(el.style.opacity);
    const align = isText || isNote ? el.style.textAlign : 'center';
    ta.style.textAlign = align;

    if (isText) {
      // A little slack so the caret after the last glyph is never clipped by overflow: hidden.
      const slack = inner * 0.15 + 2;
      const shift = align === 'right' ? slack : align === 'center' ? slack / 2 : 0;
      let width = W;
      let height = H;
      let left = 0;
      if (hasMathMarkup(ta.value)) {
        // The element has the size of the typeset text; the source needs its own.
        const lines = ta.value.split('\n');
        width = Math.max(W, ...lines.map((line) => (measureLine(line, el.style.fontFamily) * inner) / REF_FONT_PX));
        height = Math.max(H, lines.length * inner * LINE_HEIGHT);
        left = align === 'right' ? W - width : align === 'center' ? (W - width) / 2 : 0;
      }
      ta.style.left = `${left - shift}px`;
      ta.style.top = '0px';
      ta.style.width = `${width + slack}px`;
      ta.style.height = `${height}px`;
      return;
    }
    const padW = labelPadding(el.style);
    const innerW = Math.max(0, el.w - 2 * padW);
    const layout = layoutText(ta.value, el.style, innerW);
    ta.style.left = `${padW * u}px`;
    ta.style.width = `${innerW * u}px`;
    // Measure what the browser actually wrapped so nothing is clipped if it differs from layoutText.
    ta.style.height = '0px';
    // With math the layout measures the typeset result, not the source shown here.
    const h2 = layout.rows ? ta.scrollHeight || layout.lines.length * inner * LINE_HEIGHT : Math.max(layout.height * u, ta.scrollHeight);
    ta.style.height = `${h2}px`;
    ta.style.top = `${isNote ? padW * u : (H - h2) / 2}px`;
    // The source of a formula can be much longer than what it typesets to, and then spills off the
    // note or filled shape: its ink would be unreadable there, so it takes the paper with it.
    const spills = layout.rows !== undefined && h2 + (isNote ? padW * u : 0) > H && el.style.fill !== 'transparent';
    ta.style.background = spills ? resolveColor(el.style.fill, store.theme) : '';
  };

  const showPreview = (s: Session): void => {
    const el = store.getElement(s.id);
    if (!isTextBearing(el) || s.wrap.hidden) {
      preview.element.hidden = true;
      return;
    }
    const box = s.ta.getBoundingClientRect();
    const base = layer.getBoundingClientRect();
    preview.update({
      element: el,
      value: s.ta.value,
      anchor: { left: box.left - base.left, top: box.top - base.top, bottom: box.bottom - base.top },
      layer: { w: base.width, h: base.height },
      theme: store.theme,
      images: app.images,
    });
  };

  const refresh = (s: Session): void => {
    place(s);
    showPreview(s);
  };

  const finish = (): void => {
    const s = session;
    if (!s) return;
    session = null;
    preview.element.hidden = true;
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
        } else if (text === s.original && sameStyle(cur.style, s.originalStyle)) {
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
      if (session) refresh(session);
    };
    const onKey = (e: KeyboardEvent): void => {
      e.stopPropagation();
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === 'Escape' || (e.key === 'Enter' && (e.ctrlKey || e.metaKey))) {
        e.preventDefault();
        finish();
      } else if (e.key === 'Tab' && !e.ctrlKey && !e.metaKey && !e.altKey) {
        const stops = tabStops();
        const next = stops[e.shiftKey ? stops.length - 1 : 0];
        if (!next) return;
        e.preventDefault();
        next.focus({ preventScroll: true });
      }
    };
    const stop = (e: Event): void => e.stopPropagation();

    // ----- the rest of the editing area (style panel and toggle)
    /** A pointer is down on the editing chrome. */
    let pressInside = false;
    let pointerType = 'mouse';
    const backToText = (): void => {
      if (session === s) ta.focus({ preventScroll: true });
    };
    const tabStops = (): HTMLElement[] =>
      Array.from(document.querySelectorAll<HTMLButtonElement | HTMLInputElement>(`${KEEPS_EDITING} :is(button, input)`)).filter(
        (c) => c.tabIndex >= 0 && !c.disabled && c.getClientRects().length > 0,
      );
    const onBlur = (e: FocusEvent): void => {
      // Window lost focus (tab switch): keep editing, the caret returns with the window.
      if (document.activeElement === ta) return;
      if (pressInside || keepsEditing(e.relatedTarget)) return;
      finish();
    };
    const onPointerDown = (e: PointerEvent): void => {
      pointerType = e.pointerType;
      pressInside = keepsEditing(e.target) !== null;
      // Presses on the canvas end the session through the tool controller, which also swallows them.
      if (pressInside || e.target === ta || e.target instanceof HTMLCanvasElement) return;
      // With the focus on a panel control no blur is coming; otherwise onBlur decides.
      if (document.activeElement !== ta) finish();
    };
    const onMouseDown = (e: MouseEvent): void => {
      const holder = keepsEditing(e.target);
      if (!holder || onScrollbar(e, holder)) return;
      // Dragging a slider with a mouse is the default action of this event; touch dragging is not.
      if (pointerType !== 'touch' && e.target instanceof HTMLInputElement && e.target.type === 'range') return;
      e.preventDefault();
    };
    const onPointerEnd = (): void => {
      if (!pressInside) return;
      pressInside = false;
      const active = document.activeElement;
      // Body: a browser that focuses nothing for the pressed control (Safari and its slider).
      if (active !== document.body && !keepsEditing(active)) return;
      // The native colour picker is left alone: its own 'change' returns to the text.
      if (active instanceof HTMLInputElement && active.type === 'color') return;
      // Touch: at once, so it still counts as the user's gesture for the on-screen keyboard.
      if (pointerType === 'touch') backToText();
      else setTimeout(backToText, 0);
    };
    const onChange = (e: Event): void => {
      const t = e.target;
      // A colour picked with the pointer returns to the text; a keyboard user stays on the control.
      if (t instanceof HTMLInputElement && t.type === 'color' && keepsEditing(t) && (document.activeElement !== t || focusedByPointer(t))) {
        setTimeout(backToText, 0);
      }
    };
    const onFocusIn = (e: FocusEvent): void => {
      if (e.target !== ta && !keepsEditing(e.target)) finish();
    };
    const onOutsideKey = (e: KeyboardEvent): void => {
      const inside = keepsEditing(e.target) !== null;
      // document.body: the focused panel control vanished in a rebuild.
      if (e.target === ta || (!inside && e.target !== document.body)) return;
      if (e.isComposing) return;
      const mod = e.ctrlKey || e.metaKey;
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        backToText();
      } else if (e.key === 'Enter' && mod) {
        e.preventDefault();
        e.stopPropagation();
        finish();
      } else if (e.key === 'Tab') {
        const stops = tabStops();
        const i = e.target instanceof HTMLElement ? stops.indexOf(e.target) : -1;
        if (i < 0) return;
        e.preventDefault();
        (stops[i + (e.shiftKey ? -1 : 1)] ?? ta).focus({ preventScroll: true });
      } else if (!mod && !e.altKey && ((e.key.length === 1 && e.key !== ' ') || e.key === 'Backspace')) {
        // Moving the focus during keydown sends the character to the textarea.
        backToText();
      }
    };
    const areaListeners = [
      ['pointerdown', onPointerDown],
      ['mousedown', onMouseDown],
      ['pointerup', onPointerEnd],
      ['pointercancel', onPointerEnd],
      ['change', onChange],
      ['focusin', onFocusIn],
      ['keydown', onOutsideKey],
    ] as [string, EventListener][];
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
      originalStyle: el.style,
      wrap,
      ta,
      dispose: () => {
        ta.removeEventListener('blur', onBlur);
        for (const [type, fn] of areaListeners) document.removeEventListener(type, fn, true);
        wrap.remove();
      },
    };
    session = s;
    for (const [type, fn] of areaListeners) document.addEventListener(type, fn, true);
    layer.append(wrap);
    refresh(s);
    ta.focus({ preventScroll: true });
    ta.setSelectionRange(ta.value.length, ta.value.length);
  };

  const sync = (): void => {
    if (session && session.id !== store.editingId) finish();
    if (!session && store.editingId !== null) start(store.editingId);
    else if (session) refresh(session);
  };

  onMathReady(() => {
    if (session) refresh(session);
  });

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
