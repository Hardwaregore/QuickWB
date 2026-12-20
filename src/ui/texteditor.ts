/**
 * In-place text editing overlay. Owner: ui-editing agent.
 *
 * Watches store.editingId. While an element is being edited, a borderless,
 * transparent <textarea> is positioned exactly over the element's text
 * (same font via fontCss/fontStack, size = fontSize * z px, LINE_HEIGHT,
 * colour, alignment, rotation via CSS transform about the element centre) so
 * that what you type lines up with what the renderer will draw. The renderer
 * does not draw the edited element's text meanwhile.
 *  - Equation mode (core/appprefs.ts): a text box that is empty or one formula
 *    is edited in a MathLive field (equationfield.ts) instead of the textarea,
 *    and holds `$$tex$$`; slots left empty are dropped when editing ends.
 *  - Text with math ($...$) is edited as source; a preview of the typeset
 *    result (math/preview.ts) follows below it.
 *  - text elements: no wrapping (white-space: pre), textarea grows with content.
 *  - rect / ellipse / diamond: wraps to w - 2 * labelPadding, centred, vertically centred.
 *  - note: wraps to w - 2 * labelPadding, starts top-left (respect textAlign).
 *  (Both less 2 * labelInset when the shape has a cornerRadius: core/corners.ts.)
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
import type { MathfieldElement } from 'mathlive';
import type { App } from '../app';
import { equationMode, onEquationModeChange } from '../core/appprefs';
import { fitRect } from '../core/camera';
import { LINE_HEIGHT, REF_FONT_PX } from '../core/constants';
import { labelInset } from '../core/corners';
import { relayout } from '../core/elements';
import { fontCss, labelPadding, layoutText, measureLine } from '../core/text';
import type { ShapeElement, Style, TextElement, WBElement } from '../core/types';
import { hasMathMarkup, loadMath, onMathReady } from '../math';
import { equationTex, texToText, textToTex, typedTex } from '../math/equation';
import { createMathPreview } from '../math/preview';
import { themeOnPaper } from '../render/paper';
import { resolveColor, textColor } from '../render/renderer';
import { h } from './dom';
import { closeEquationKeyboard, createEquationField, equationValue, loadEquationField, onEquationKeyboard, setUpEquationField } from './equationfield';
import { focusedByPointer } from './focusorigin';

type TextBearing = ShapeElement | TextElement;

const MIN_FONT_PX = 16;
const MAX_FONT_PX = 200;
/** Below / above these on-screen sizes the camera is adjusted when editing starts. */
const TOO_SMALL_PX = 10;
const COMFY_FONT_PX = 24;
const TRACKING_SAMPLE = 'The quick brown fox jumps over the lazy dog 0123456789';
/** What MathLive adds to the page for its field: part of the editing area. */
const MATH_CHROME = '.ML__keyboard, .ML__popover, .ML__tooltip, #mathlive-suggestion-popover, ui-menu-container';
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
  /** The math field while it is the input, in place of the textarea. */
  math: MathfieldElement | null;
  /** The math field changed the text: its LaTeX is what the element holds. */
  typed: boolean;
  setEquation(on: boolean): void;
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
    if (s.math) {
      s.math.style.fontSize = `${inner}px`;
      s.math.style.color = textColor(el, themeOnPaper(el, store.elements, store.theme));
      s.math.style.opacity = String(el.style.opacity);
      return;
    }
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
    // Clear of rounded corners, as the renderer lays the label out (core/corners.ts).
    const side = padW + labelInset(el);
    const innerW = Math.max(0, el.w - 2 * side);
    const layout = layoutText(ta.value, el.style, innerW);
    ta.style.left = `${side * u}px`;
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
    // The math field is its own preview.
    if (!isTextBearing(el) || s.wrap.hidden || s.math) {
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
      // Read before the field goes; a half-typed \command counts.
      const equation = s.math && !historyChange && (s.typed || s.math.mode === 'latex') ? texToText(equationValue(s.math)) : null;
      s.dispose();
      const el = store.getElement(s.id);
      if (isTextBearing(el) && !historyChange) {
        const text = equation ?? el.text.replace(/\s+$/, '');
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

    /** The math field once it has replaced the textarea (equation mode). */
    let math: MathfieldElement | null = null;
    /** A math field that is in place but can not take the focus yet (see showMath). */
    let pending: MathfieldElement | null = null;
    const input = (): HTMLElement => math ?? ta;
    const write = (value: string): void => {
      const cur = store.getElement(id);
      if (!isTextBearing(cur)) return;
      if (value !== cur.text) store.updateElements([relayout({ ...cur, text: value })]);
      if (session) refresh(session);
    };
    const onInput = (): void => write(ta.value.replace(/\r\n?/g, '\n'));
    const onMathInput = (): void => {
      if (!math || session !== s) return;
      s.typed = true;
      const tex = math.getValue('latex-expanded');
      write(tex === '' ? '' : `$$${tex}$$`);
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
      if (session === s) input().focus({ preventScroll: true });
    };
    const inMathChrome = (target: EventTarget | null): boolean => math !== null && target instanceof Element && target.closest(MATH_CHROME) !== null;
    const tabStops = (): HTMLElement[] =>
      Array.from(document.querySelectorAll<HTMLButtonElement | HTMLInputElement>(`${KEEPS_EDITING} :is(button, input)`)).filter(
        (c) => c.tabIndex >= 0 && !c.disabled && c.getClientRects().length > 0,
      );
    const onBlur = (e: FocusEvent): void => {
      // Window lost focus (tab switch): keep editing, the caret returns with the window.
      if (document.activeElement === input()) return;
      // The focus landing, a little late, in the math field that is about to take over.
      if (pending !== null && e.relatedTarget === pending) return;
      if (pressInside || keepsEditing(e.relatedTarget) || inMathChrome(e.relatedTarget)) return;
      finish();
    };
    const onPointerDown = (e: PointerEvent): void => {
      pointerType = e.pointerType;
      pressInside = keepsEditing(e.target) !== null;
      // Presses on the canvas end the session through the tool controller, which also swallows them.
      if (pressInside || e.target === input() || inMathChrome(e.target) || e.target instanceof HTMLCanvasElement) return;
      // With the focus on a panel control no blur is coming; otherwise onBlur decides.
      if (document.activeElement !== input()) finish();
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
      if (e.target !== input() && e.target !== pending && !keepsEditing(e.target) && !inMathChrome(e.target)) finish();
    };
    const onOutsideKey = (e: KeyboardEvent): void => {
      const inside = keepsEditing(e.target) !== null;
      // document.body: the focused panel control vanished in a rebuild.
      if (e.target === input() || (!inside && e.target !== document.body)) return;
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
        (stops[i + (e.shiftKey ? -1 : 1)] ?? input()).focus({ preventScroll: true });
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

    /** Enter and Escape finish, unless the field needs them for a half-typed \command. Runs before its own handlers. */
    const onMathKey = (e: KeyboardEvent): void => {
      if (!math || e.isComposing) return;
      const mod = e.ctrlKey || e.metaKey;
      const done = e.key === 'Enter' ? mod || (!e.shiftKey && math.mode !== 'latex') : e.key === 'Escape' && math.mode !== 'latex';
      if (!done) return;
      e.preventDefault();
      e.stopPropagation();
      finish();
    };
    wrap.addEventListener('keydown', onMathKey, true);
    // MathLive blurs and at once refocuses itself when its keyboard opens: look again afterwards.
    const onMathBlur = (e: FocusEvent): void =>
      queueMicrotask(() => {
        if (session === s && math) onBlur(e);
      });

    /**
     * Replace the textarea by a math field holding `tex`, which stands for the text `covers`.
     * A field fresh from loading may not take the focus for a few frames: the textarea stays in
     * use until it does, and what was typed into it meanwhile is then typed into the field.
     */
    const showMath = (tex: string, covers: string): boolean => {
      const field = createEquationField();
      if (!field) return false;
      pending = field;
      field.classList.add('pending');
      field.addEventListener('input', onMathInput);
      // The board's shortcuts and clipboard handlers listen further up.
      for (const type of ['keydown', 'keyup', 'keypress', 'copy', 'cut', 'paste']) field.addEventListener(type, stop);
      field.addEventListener('wheel', onWheel, { passive: false });
      wrap.append(field);
      setUpEquationField(field, tex);
      void loadMath(); // to measure what is typed
      const takeOver = (frames: number): void => {
        if (session !== s || pending !== field) return;
        const typing = document.activeElement === ta;
        // Before the focus moves: losing it here must not end the session.
        ta.removeEventListener('blur', onBlur);
        onEquationKeyboard(field, revealAboveKeyboard);
        field.focus();
        // MathLive may focus only after a delay: listen on the textarea until it has.
        if (typing && document.activeElement !== field && frames > 0) {
          ta.addEventListener('blur', onBlur);
          requestAnimationFrame(() => takeOver(frames - 1));
          return;
        }
        pending = null;
        math = s.math = field;
        field.classList.remove('pending');
        const late = ta.value.startsWith(covers) ? ta.value.slice(covers.length) : '';
        ta.remove();
        field.focus();
        field.addEventListener('blur', onMathBlur);
        if (late !== '') {
          field.executeCommand(['insert', typedTex(late), { selectionMode: 'placeholder', format: 'latex' }]);
          onMathInput();
        }
        refresh(s);
      };
      takeOver(60);
      return true;
    };
    /** MathLive's on-screen keyboard covers the page: pan the equation above it. */
    const revealAboveKeyboard = (keyboardTop: number): void => {
      if (session !== s || !math) return;
      const over = math.getBoundingClientRect().bottom + 16 - keyboardTop;
      const cam = store.camera;
      if (over > 0) store.setCamera({ ...cam, y: cam.y + over / cam.z });
    };
    const showText = (value: string): void => {
      math?.removeEventListener('blur', onMathBlur);
      pending?.remove();
      pending = null;
      ta.value = value;
      wrap.append(ta);
      closeEquationKeyboard();
      math?.remove();
      math = s.math = null;
      s.typed = false;
      ta.addEventListener('blur', onBlur);
      ta.focus({ preventScroll: true });
      ta.setSelectionRange(value.length, value.length);
    };
    /** `convert`: the mode was switched while typing, so prose is wrapped in \text{}. */
    const setEquation = (on: boolean, convert = true): void => {
      const cur = store.getElement(id);
      if (session !== s || !cur || cur.type !== 'text' || on === (math !== null || pending !== null)) return;
      if (!on) {
        const value = s.typed && math ? texToText(equationValue(math)) : cur.text;
        showText(value);
        write(value);
        return;
      }
      // Not converting: the field holds the text as it was opened, and takes what was typed since as typing.
      const covers = convert ? ta.value : s.original;
      const tex = convert ? textToTex(covers) : ta.value.startsWith(covers) ? equationTex(covers) : null;
      if (tex === null) {
        if (convert) app.toast('Equation mode edits a single equation, not lines of text');
        return;
      }
      if (!showMath(tex, covers)) {
        void loadEquationField().then((loaded) => {
          if (loaded && equationMode()) setEquation(true, convert);
        });
        return;
      }
      if (convert && tex !== '') onMathInput();
    };

    const s: Session = {
      id,
      original: el.text,
      originalStyle: el.style,
      wrap,
      ta,
      math: null,
      typed: false,
      setEquation: (on) => setEquation(on),
      dispose: () => {
        math?.removeEventListener('blur', onMathBlur);
        if (math || pending) closeEquationKeyboard();
        pending = null;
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
    if (equationMode()) setEquation(true, false);
  };

  const sync = (): void => {
    if (session && session.id !== store.editingId) finish();
    if (!session && store.editingId !== null) start(store.editingId);
    else if (session) refresh(session);
  };

  onEquationModeChange(() => {
    if (equationMode()) void loadEquationField();
    session?.setEquation(equationMode());
  });
  if (equationMode()) void loadEquationField();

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
