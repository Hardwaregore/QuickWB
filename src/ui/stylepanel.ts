/**
 * Contextual style panel (floating card on the left; a bottom sheet above the
 * toolbar on narrow screens). Owner: ui-chrome agent.
 *
 * Narrow screens (< 640 px): the sheet is COLLAPSED by default into one round
 * button above the right end of the toolbar that shows the current stroke
 * colour. Tapping it expands the sheet; tapping it again, or starting to
 * interact with the board (pointerdown on the canvas), collapses it. A new
 * selection does not expand it. Desktop always shows the card.
 *
 * Visible when elements are selected, when text is being edited (text element,
 * note or shape label), or when a creation tool (pen, highlighter, shapes,
 * line, arrow, text, note) is active; never in export mode. Shows only the
 * controls relevant to the selected element types / the edited element / the
 * active tool:
 *   - Stroke colour swatches (STROKE_COLORS + a custom colour <input type=color>)
 *   - Fill colour swatches (FILL_COLORS + custom) -- shapes & notes
 *   - Stroke width (STROKE_WIDTHS, shown as S / M / L / XL line samples)
 *   - Stroke style: solid / dashed / dotted -- shapes & lines
 *   - Corner radius slider, 0..50 % of the shorter side (Style.cornerRadius,
 *     core/corners.ts) -- rects, diamonds, notes. A drag previews live and is
 *     one undo step (setStyle with { preview } until 'change').
 *   - Arrowheads start / end -- lines
 *   - Font size (FONT_SIZES as S / M / L / XL), font family, alignment -- text, notes, labelled shapes
 *   - Opacity slider
 *   - With a selection (not while editing text): layer order (front / forward /
 *     backward / back), duplicate, lock (actions.lockSelection), delete. With
 *     pen strokes selected, "Turn handwriting into LaTeX" takes the place of
 *     lock while it can run here (lock keeps its shortcut and the menu).
 * Colour swatches and segmented controls are radio groups with one tab stop
 * and arrow-key roving (rovingRadios).
 * Values shown come from currentStyle(store) (screen px units; highlight the
 * preset within 10% of the value, none otherwise). Changes go through
 * app.actions.setStyle(patch). Slider drags must not spam history: setStyle
 * commits, so it runs on 'change'. While text is being edited setStyle does not
 * commit, so the slider and colour picker also preview on 'input'; the panel is
 * not rebuilt under a control that is being dragged.
 *
 * While editing, the panel and toggle are part of the editing area
 * (data-keeps-editing, see texteditor.ts) and stay clear of an on-screen
 * keyboard (visualViewport) and of the text being edited: the desktop card
 * moves to the right edge (or below the text) when the text is under it; the
 * narrow-screen sheet docks above or below the text, and beside the toggle over
 * the full height when the bars leave too little room.
 */
import type { App } from '../app';
import { equationMode, onEquationModeChange, setEquationMode } from '../core/appprefs';
import { currentStyle } from '../core/actions';
import { FILL_COLORS, FONT_SIZES, HIGHLIGHTER_DEFAULT_COLOR, STROKE_COLORS, STROKE_WIDTHS } from '../core/constants';
import { cornerRadiusValue, cornerShare, defaultCornerShare, MAX_CORNER_RADIUS, takesCornerRadius } from '../core/corners';
import { HANDWRITING_LABEL, isPenStroke } from '../solve/handwriting';
import { SOLVE_AVAILABILITY_EVENT } from '../solve/settings';
import type { ArrowHead, Color, Dash, FontFamily, Style, TextAlign, ToolId, WBElement } from '../core/types';
import { clear, h } from './dom';
import { icon, type IconName } from './icons';
import { iconButton, rovingRadios, setCommandTip, setTip } from './widgets';

/** Which groups of controls apply. */
interface Needs {
  stroke: boolean;
  fill: boolean;
  width: boolean;
  dash: boolean;
  /** Rects, diamonds and notes: the corner radius slider. */
  radius: boolean;
  arrows: boolean;
  font: boolean;
  /** A text box, or the text tool: offer equation mode. */
  equation: boolean;
  /** Only highlighter strokes: the 'ink' swatch means "default yellow". */
  highlighterOnly: boolean;
  layers: boolean;
}

const SIZE_LABELS = ['S', 'M', 'L', 'XL'] as const;

const COLOR_NAMES: Record<string, string> = {
  ink: 'Ink',
  transparent: 'None',
  '#868e96': 'Grey',
  '#e03131': 'Red',
  '#f08c00': 'Orange',
  '#2f9e44': 'Green',
  '#1971c2': 'Blue',
  '#9c36b5': 'Violet',
  '#ffc9c9': 'Light red',
  '#ffd8a8': 'Light orange',
  '#ffec99': 'Light yellow',
  '#b2f2bb': 'Light green',
  '#a5d8ff': 'Light blue',
  '#d0bfff': 'Light violet',
  '#e9ecef': 'Light grey',
};

const HEX_RE = /^#[0-9a-f]{6}([0-9a-f]{2})?$/i;

/** Placement while editing (screen px): window margin (--gap), space between pieces. */
const GAP_PX = 12;
const SPACE_PX = 8;
/** The sheet is never squeezed below this, even if it then covers some text. */
const MIN_SHEET_PX = 120;
/** A card moved under the text is at least this tall (else the less covering side wins). */
const MIN_CARD_BELOW_PX = 200;
/** The narrowest column the sheet's controls fit in (the desktop card's width). */
const COLUMN_PX = 236;
/** Room kept free around the text for the caret and the next characters. */
const CARET_ROOM_PX = 12;
/** A smaller part of the window hidden at the bottom is browser chrome, not a keyboard. */
const KEYBOARD_MIN_PX = 80;

function needsFor(app: App): Needs | null {
  const { store } = app;
  // Nothing to style on a view-only board (store.readOnly).
  if (store.mode === 'export' || store.readOnly) return null;
  const n: Needs = { stroke: false, fill: false, width: false, dash: false, radius: false, arrows: false, font: false, equation: false, highlighterOnly: false, layers: false };
  if (store.editingId !== null) {
    const el = store.getElement(store.editingId);
    if (!el) return null;
    addElementNeeds(n, el);
    n.font = true; // also for a label that is still empty
    return n;
  }
  const sel = store.selectedElements();
  // A single graph has its own panel (src/graph/editor.ts), which carries the layer actions.
  if (sel.length === 1 && sel[0].type === 'graph' && !sel[0].locked) return null;
  if (sel.length > 0) {
    n.layers = true;
    n.highlighterOnly = sel.every((el) => el.type === 'path' && el.highlighter);
    for (const el of sel) addElementNeeds(n, el);
    return n;
  }
  if (!addToolNeeds(n, store.tool)) return null;
  return n;
}

function addElementNeeds(n: Needs, el: WBElement): void {
  switch (el.type) {
    case 'rect':
    case 'ellipse':
    case 'diamond':
      n.stroke = n.fill = n.width = n.dash = true;
      if (el.type !== 'ellipse') n.radius = true;
      if (el.text !== '') n.font = true;
      break;
    case 'note':
      n.fill = n.font = n.radius = true;
      break;
    case 'text':
      n.stroke = n.font = n.equation = true;
      break;
    case 'path':
      n.stroke = n.width = true;
      break;
    case 'line':
      n.stroke = n.width = n.dash = n.arrows = true;
      break;
    case 'image':
    case 'file':
      break;
  }
}

/** False when the tool does not create styled elements. */
function addToolNeeds(n: Needs, tool: ToolId): boolean {
  switch (tool) {
    case 'pen':
    case 'pencil':
      n.stroke = n.width = true;
      return true;
    case 'highlighter':
      n.stroke = n.width = n.highlighterOnly = true;
      return true;
    case 'rect':
    case 'ellipse':
    case 'diamond':
      n.stroke = n.fill = n.width = n.dash = true;
      n.radius = tool !== 'ellipse';
      return true;
    case 'line':
      n.stroke = n.width = n.dash = true;
      return true;
    case 'arrow':
      n.stroke = n.width = n.dash = n.arrows = true;
      return true;
    case 'text':
      n.stroke = n.font = n.equation = true;
      return true;
    case 'note':
      n.fill = n.font = n.radius = true;
      return true;
    default:
      return false;
  }
}

/** Index of the preset within 10% of value, or -1. */
function presetIndex(presets: readonly number[], value: number): number {
  if (!Number.isFinite(value) || value <= 0) return -1;
  return presets.findIndex((p) => Math.abs(value - p) <= p * 0.1);
}

export function mountStylePanel(app: App, root: HTMLElement): void {
  const { store, actions } = app;
  const panel = h('div', { class: 'chrome style-panel card', id: 'style-panel', role: 'region', 'aria-label': 'Style', 'data-keeps-editing': '' });
  const body = h('div', { class: 'style-body' });
  panel.append(body);

  // Narrow screens only (CSS hides it elsewhere): the collapsed form of the sheet.
  let expanded = false;
  const toggleDot = h('span', { class: 'style-toggle-dot' });
  const toggle = h('button', { type: 'button', class: 'style-toggle-btn', 'aria-controls': 'style-panel', 'aria-expanded': 'false' }, toggleDot);
  setTip(toggle, 'Style', undefined, 'left');
  const toggleWrap = h('div', { class: 'chrome style-toggle card', 'data-keeps-editing': '' }, toggle);
  const setExpanded = (on: boolean): void => {
    expanded = on;
    panel.classList.toggle('expanded', on);
    toggle.setAttribute('aria-expanded', String(on));
    toggle.classList.toggle('open', on);
    placeSoon();
  };
  toggle.addEventListener('click', () => setExpanded(!expanded));
  // Starting to work on the board folds the sheet away again.
  document.addEventListener(
    'pointerdown',
    (e) => {
      if (expanded && e.target instanceof HTMLCanvasElement) setExpanded(false);
    },
    true,
  );

  root.append(panel, toggleWrap);
  panel.hidden = true;
  toggleWrap.hidden = true;

  // While editing: keep clear of the on-screen keyboard and of the text.
  const place = (): void => {
    const scroll = panel.scrollTop;
    for (const p of ['top', 'bottom', 'left', 'right', 'maxHeight', 'zIndex'] as const) panel.style[p] = '';
    toggleWrap.style.top = toggleWrap.style.bottom = '';
    const ta = store.editingId === null ? null : root.querySelector<HTMLElement>('.text-editor-input');
    if (!ta || panel.hidden) return;
    const vv = window.visualViewport;
    const viewTop = vv ? vv.offsetTop : 0;
    const viewBottom = vv ? vv.offsetTop + vv.height : window.innerHeight;
    const hidden = window.innerHeight - viewBottom;
    const keyboard = hidden > KEYBOARD_MIN_PX;
    // Wide screens have no toggle: the panel is a card at the side.
    if (toggleWrap.getClientRects().length === 0) placeCard(ta.getBoundingClientRect(), viewBottom, keyboard);
    else {
      // The toolbar is behind the keyboard, so the button can sit right on top of it.
      if (keyboard) toggleWrap.style.bottom = `${hidden + GAP_PX}px`;
      placeSheet(ta.getBoundingClientRect(), viewTop, viewBottom);
    }
    panel.scrollTop = scroll;
  };

  /** Top edge of a piece of chrome, or `otherwise` when it is not on screen. */
  const edge = (selector: string, side: 'top' | 'bottom', otherwise: number): number => {
    const r = root.querySelector(selector)?.getBoundingClientRect();
    return r && r.height > 0 ? r[side] : otherwise;
  };

  /** How much of the text the panel covers, in px². */
  const covering = (text: DOMRect): number => {
    const w = Math.min(text.right + CARET_ROOM_PX, panel.offsetLeft + panel.offsetWidth) - Math.max(text.left - CARET_ROOM_PX, panel.offsetLeft);
    const h = Math.min(text.bottom, panel.offsetTop + panel.offsetHeight) - Math.max(text.top, panel.offsetTop);
    return w > 0 && h > 0 ? w * h : 0;
  };

  const placeCard = (text: DOMRect, viewBottom: number, keyboard: boolean): void => {
    const top = panel.offsetTop;
    // Above the keyboard; each side also ends above the buttons in its bottom corner.
    const room = (from: number, corner: string): number =>
      Math.max(MIN_SHEET_PX, Math.min(viewBottom - GAP_PX, edge(corner, 'top', viewBottom) - SPACE_PX) - from);
    const left = (): void => {
      panel.style.left = panel.style.right = panel.style.top = '';
      panel.style.maxHeight = keyboard ? `${room(top, '.zoom-cluster')}px` : '';
    };
    left();
    const onLeft = covering(text);
    if (onLeft === 0) return;
    // The other side, under Share and the save status.
    const rightTop = Math.max(top, edge('.export-wrap', 'bottom', 0) + SPACE_PX, edge('.qwb-sync', 'bottom', 0) + SPACE_PX);
    panel.style.left = 'auto';
    panel.style.right = 'calc(var(--gap) + var(--safe-r))';
    panel.style.top = `${rightTop}px`;
    panel.style.maxHeight = `${room(rightTop, '.help-wrap')}px`;
    const onRight = covering(text);
    if (onRight === 0) return;
    // Text across both sides: under it, if a usable card fits there.
    const below = text.bottom + SPACE_PX;
    left();
    if (room(below, '.zoom-cluster') >= MIN_CARD_BELOW_PX) {
      panel.style.top = `${below}px`;
      panel.style.maxHeight = `${room(below, '.zoom-cluster')}px`;
    } else if (onRight < onLeft) {
      panel.style.left = 'auto';
      panel.style.right = 'calc(var(--gap) + var(--safe-r))';
      panel.style.top = `${rightTop}px`;
      panel.style.maxHeight = `${room(rightTop, '.help-wrap')}px`;
    }
  };

  const placeSheet = (text: DOMRect, viewTop: number, viewBottom: number): void => {
    const button = toggleWrap.getBoundingClientRect();
    const topEdge = viewTop + GAP_PX + button.height + SPACE_PX;
    const covered = text.bottom > button.top && text.top < button.bottom && text.right > button.left && text.left < button.right;
    if (covered) {
      toggleWrap.style.top = `${topEdge}px`;
      toggleWrap.style.bottom = 'auto';
    }
    if (!expanded) return;
    // The sheet ends above the button, or where the button was before it moved out of the way.
    const bottomEdge = covered ? button.bottom : button.top - SPACE_PX;
    const natural = panel.offsetHeight;
    const enough = Math.min(natural, MIN_SHEET_PX);
    const below = bottomEdge - Math.max(topEdge, text.bottom + SPACE_PX);
    const above = Math.min(bottomEdge, text.top - SPACE_PX) - topEdge - (covered ? button.height + SPACE_PX : 0);
    const onTop = below < natural && above > below;
    const room = onTop ? above : below;
    if (room >= enough) {
      panel.style.maxHeight = `${Math.min(natural, room)}px`;
      if (onTop) {
        panel.style.top = `${topEdge + (covered ? button.height + SPACE_PX : 0)}px`;
        panel.style.bottom = 'auto';
      } else {
        panel.style.bottom = `${window.innerHeight - bottomEdge}px`;
      }
      return;
    }
    // Too little between the bars: beside the button, over everything that is visible.
    panel.style.zIndex = '1'; // above the top bar while it is open
    const limit = toggleWrap.getBoundingClientRect().left - SPACE_PX;
    panel.style.right = `${window.innerWidth - limit}px`;
    const first = viewTop + GAP_PX;
    const last = viewBottom - GAP_PX;
    const full = Math.min(panel.scrollHeight + 2, last - first);
    const over = Math.min(last, text.top - SPACE_PX) - first;
    const under = last - Math.max(first, text.bottom + SPACE_PX);
    const clear = Math.max(over, under) >= enough;
    const height = clear ? Math.min(full, Math.max(over, under)) : full;
    panel.style.top = `${clear && under > over ? last - under : first}px`;
    panel.style.bottom = 'auto';
    panel.style.maxHeight = `${height}px`;
    if (clear) return;
    // No room above or below the text: a column at one side of it, if that fits.
    const leftOf = Math.min(limit, text.left - CARET_ROOM_PX) - GAP_PX;
    const rightOf = limit - (text.right + CARET_ROOM_PX);
    if (Math.max(leftOf, rightOf) < COLUMN_PX) return;
    if (leftOf >= rightOf) panel.style.right = `${window.innerWidth - GAP_PX - leftOf}px`;
    else panel.style.left = `${limit - rightOf}px`;
  };
  // Next frame: after the text editor has moved its textarea.
  let placing = false;
  const placeSoon = (): void => {
    if (placing) return;
    placing = true;
    requestAnimationFrame(() => {
      placing = false;
      place();
    });
  };
  window.addEventListener('resize', placeSoon);
  window.visualViewport?.addEventListener('resize', placeSoon);
  window.visualViewport?.addEventListener('scroll', placeSoon);

  /** Slider or colour input previewing live: rebuilding would take it from under the pointer. */
  let live: HTMLInputElement | null = null;
  const release = (): void => {
    live = null;
  };
  document.addEventListener('pointerdown', release, true);
  document.addEventListener('keydown', release, true);

  // Keep focus in the panel across rebuilds (keyboard users) by remembering the focused control's key.
  let lastKey = '';
  const render = (): void => {
    const needs = needsFor(app);
    panel.hidden = needs === null;
    toggleWrap.hidden = needs === null;
    placeSoon();
    if (!needs) {
      lastKey = '';
      release();
      if (expanded) setExpanded(false);
      return;
    }
    const shown = currentStyle(store);
    // The collapsed button shows the colour the panel edits: stroke, else fill (notes), else a neutral dot (images, files).
    const dot: string | null = needs.stroke
      ? needs.highlighterOnly && shown.stroke === 'ink' ? HIGHLIGHTER_DEFAULT_COLOR : shown.stroke
      : needs.fill
        ? shown.fill
        : null;
    toggleDot.classList.toggle('ink', dot === 'ink');
    toggleDot.classList.toggle('none', dot === 'transparent');
    toggleDot.classList.toggle('neutral', dot === null);
    if (dot === null || dot === 'ink' || dot === 'transparent') toggleDot.style.removeProperty('--swatch');
    else toggleDot.style.setProperty('--swatch', dot);
    // A slider being dragged (or a colour being picked) is previewing: it stays under the pointer.
    if (live && live.isConnected) return;
    const radius = needs.radius ? shownCornerShare() : 0;
    // Skip rebuilding when nothing visible changed (drags and pans fire many updates).
    const key = JSON.stringify([
      needs,
      equationMode(),
      { ...shown, strokeWidth: presetIndex(STROKE_WIDTHS, shown.strokeWidth), fontSize: presetIndex(FONT_SIZES, shown.fontSize) },
      Math.round(radius * 100),
      needs.layers ? offeredActions() : null,
    ]);
    if (key === lastKey) return;
    lastKey = key;
    const focusedKey = document.activeElement instanceof HTMLElement && panel.contains(document.activeElement)
      ? document.activeElement.dataset.key
      : undefined;
    const style = shown;
    clear(body);

    if (needs.stroke) {
      const colors = needs.highlighterOnly ? STROKE_COLORS.map((c) => (c === 'ink' ? HIGHLIGHTER_DEFAULT_COLOR : c)) : STROKE_COLORS;
      const value = needs.highlighterOnly && style.stroke === 'ink' ? HIGHLIGHTER_DEFAULT_COLOR : style.stroke;
      body.append(swatchSection('Stroke', 'stroke', colors, value, (c) => actions.setStyle({ stroke: c })));
    }
    if (needs.fill) {
      body.append(swatchSection('Fill', 'fill', FILL_COLORS, style.fill, (c) => actions.setStyle({ fill: c })));
    }
    if (needs.width) {
      const idx = presetIndex(STROKE_WIDTHS, style.strokeWidth);
      body.append(
        section(
          'Stroke width',
          segmented(
            'Stroke width',
            STROKE_WIDTHS.map((w, i) => ({
              key: `width-${i}`,
              label: `${['Thin', 'Medium', 'Bold', 'Extra bold'][i]}`,
              content: h('span', { class: 'width-sample', style: `height:${[1.5, 3, 5, 7.5][i]}px` }),
              on: i === idx,
              onClick: () => actions.setStyle({ strokeWidth: w }),
            })),
          ),
        ),
      );
    }
    if (needs.dash) {
      const dashes: Dash[] = ['solid', 'dashed', 'dotted'];
      body.append(
        section(
          'Stroke style',
          segmented(
            'Stroke style',
            dashes.map((d) => ({
              key: `dash-${d}`,
              label: d[0].toUpperCase() + d.slice(1),
              content: icon(`dash-${d}` as IconName),
              on: style.dash === d,
              onClick: () => actions.setStyle({ dash: d }),
            })),
          ),
        ),
      );
    }
    if (needs.radius) body.append(radiusSection(radius));
    if (needs.arrows) {
      const heads: ArrowHead[] = ['none', 'arrow', 'triangle', 'dot'];
      const headName: Record<ArrowHead, string> = { none: 'None', arrow: 'Arrow', triangle: 'Triangle', dot: 'Dot' };
      const row = (which: 'arrowStart' | 'arrowEnd', title: string): HTMLElement =>
        segmented(
          `${title} arrowhead`,
          heads.map((hd) => {
            const ic = icon(`head-${hd}` as IconName);
            if (which === 'arrowStart') ic.classList.add('flip-x');
            return {
              key: `${which}-${hd}`,
              label: `${title}: ${headName[hd]}`,
              content: ic,
              on: style[which] === hd,
              onClick: () => actions.setStyle(which === 'arrowStart' ? { arrowStart: hd } : { arrowEnd: hd }),
            };
          }),
        );
      body.append(section('Arrowheads', h('div', { class: 'stack' }, row('arrowStart', 'Start'), row('arrowEnd', 'End'))));
    }
    if (needs.font) {
      const sizeIdx = presetIndex(FONT_SIZES, style.fontSize);
      const families: FontFamily[] = ['sans', 'serif', 'mono'];
      const familyName: Record<FontFamily, string> = { sans: 'Sans-serif', serif: 'Serif', mono: 'Monospace' };
      const aligns: TextAlign[] = ['left', 'center', 'right'];
      body.append(
        section(
          'Text',
          h(
            'div',
            { class: 'stack' },
            segmented(
              'Font size',
              FONT_SIZES.map((s, i) => ({
                key: `font-${i}`,
                label: `Font size ${['small', 'medium', 'large', 'extra large'][i]}`,
                content: h('span', { class: 'seg-text', text: SIZE_LABELS[i] }),
                on: i === sizeIdx,
                onClick: () => actions.setStyle({ fontSize: s }),
              })),
            ),
            segmented(
              'Font family',
              families.map((f) => ({
                key: `family-${f}`,
                label: familyName[f],
                content: h('span', { class: `seg-text font-${f}`, text: 'Aa' }),
                on: style.fontFamily === f,
                onClick: () => actions.setStyle({ fontFamily: f }),
              })),
            ),
            segmented(
              'Text alignment',
              aligns.map((a) => ({
                key: `align-${a}`,
                label: `Align ${a}`,
                content: icon(`align-${a}` as IconName),
                on: style.textAlign === a,
                onClick: () => actions.setStyle({ textAlign: a }),
              })),
            ),
            needs.equation ? equationToggle() : null,
          ),
        ),
      );
    }
    body.append(opacitySection(style));
    if (needs.layers) body.append(layerSection());

    if (focusedKey) {
      const again = body.querySelector<HTMLElement>(`[data-key="${CSS.escape(focusedKey)}"]`);
      again?.focus({ preventScroll: true });
    }
  };

  function section(label: string, content: HTMLElement, extra?: HTMLElement): HTMLElement {
    const id = `sp-${label.toLowerCase().replace(/\W+/g, '-')}`;
    return h(
      'div',
      { class: 'style-section', role: 'group', 'aria-labelledby': id },
      h('div', { class: 'style-label-row' }, h('div', { class: 'style-label', id, text: label }), extra),
      content,
    );
  }

  function swatchSection(label: string, key: string, colors: readonly Color[], value: Color, pick: (c: Color) => void): HTMLElement {
    const normalized = value.toLowerCase();
    const known = colors.some((c) => c.toLowerCase() === normalized);
    const grid = h('div', { class: 'swatches', role: 'radiogroup', 'aria-label': `${label} colour` });
    for (const c of colors) {
      const on = c.toLowerCase() === normalized;
      const name = c === HIGHLIGHTER_DEFAULT_COLOR && key === 'stroke' ? 'Yellow' : (COLOR_NAMES[c.toLowerCase()] ?? c);
      const sw = h('button', {
        type: 'button',
        class: `swatch${c === 'ink' ? ' ink' : ''}${c === 'transparent' ? ' none' : ''}`,
        role: 'radio',
        'aria-checked': String(on),
        dataset: { key: `${key}-${c}` },
        style: c !== 'ink' && c !== 'transparent' ? `--swatch:${c}` : undefined,
        onclick: () => pick(c),
      });
      setTip(sw, name, undefined, 'bottom');
      grid.append(sw);
    }
    rovingRadios(grid);
    // Custom colour: a native picker styled as a rainbow chip; shows the colour when it is the current one.
    const customOn = !known && HEX_RE.test(value);
    const input = h('input', {
      type: 'color',
      class: 'custom-color-input',
      'aria-label': `Custom ${label.toLowerCase()} colour`,
      value: customOn ? value.slice(0, 7) : '#000000',
    });
    input.dataset.key = `${key}-custom`;
    const apply = (): void => {
      if (HEX_RE.test(input.value)) pick(input.value.toLowerCase());
    };
    input.addEventListener('input', () => {
      if (store.editingId === null) return;
      live = input;
      apply();
    });
    input.addEventListener('change', () => {
      release();
      apply();
    });
    const chip = h('label', {
      class: `swatch custom${customOn ? ' set' : ''}`,
      style: customOn ? `--swatch:${value}` : undefined,
    }, input);
    setTip(chip, 'Custom colour', undefined, 'left');
    chip.removeAttribute('aria-label');
    // The custom picker sits in the label row so the preset swatches stay on one line.
    return section(label, grid, chip);
  }

  function opacitySection(style: Style): HTMLElement {
    const pct = Math.round(Math.max(0, Math.min(1, Number.isFinite(style.opacity) ? style.opacity : 1)) * 100);
    const out = h('span', { class: 'range-value', text: `${pct}%` });
    const range = h('input', {
      type: 'range',
      class: 'range',
      min: '0',
      max: '100',
      step: '5',
      value: String(pct),
      'aria-label': 'Opacity',
      dataset: { key: 'opacity' },
    });
    const paint = (): void => {
      out.textContent = `${range.value}%`;
      range.style.setProperty('--fill', `${range.value}%`);
    };
    paint();
    const apply = (): void => {
      const v = Number(range.value);
      if (Number.isFinite(v)) actions.setStyle({ opacity: Math.max(0, Math.min(1, v / 100)) });
    };
    range.addEventListener('input', () => {
      paint();
      if (store.editingId === null) return;
      live = range;
      apply();
    });
    // Outside editing setStyle commits: only on 'change', for one undo step per drag.
    range.addEventListener('change', () => {
      release();
      apply();
    });
    return section('Opacity', h('div', { class: 'range-row' }, range, out));
  }

  /** The corner radius share shown: the first selected shape that takes one, else what the tool will draw. */
  function shownCornerShare(): number {
    const el = store.selectedElements().find((e) => takesCornerRadius(e.type));
    if (el) return cornerShare(el);
    const picked = cornerRadiusValue(store.prefs.cornerRadius);
    if (picked !== undefined) return picked;
    return takesCornerRadius(store.tool) ? defaultCornerShare(store.tool) : 0;
  }

  /**
   * Corner radius in percent of the shorter side (core/corners.ts), 0..50.
   * Outside text editing a drag previews on every 'input' without committing
   * and ends as one undo step on 'change' (or, when it ends where it started
   * and no 'change' comes, the preview is rolled back).
   */
  function radiusSection(share: number): HTMLElement {
    const max = Math.round(MAX_CORNER_RADIUS * 100);
    let committed = Math.round(Math.max(0, Math.min(MAX_CORNER_RADIUS, share)) * 100);
    const out = h('span', { class: 'range-value', text: `${committed}%` });
    const range = h('input', {
      type: 'range',
      class: 'range',
      min: '0',
      max: String(max),
      step: '1',
      value: String(committed),
      'aria-label': 'Corner radius',
      dataset: { key: 'radius' },
    });
    const paint = (): void => {
      out.textContent = `${range.value}%`;
      range.setAttribute('aria-valuetext', `${range.value}% of the shorter side`);
      range.style.setProperty('--fill', `${(Number(range.value) / max) * 100}%`);
    };
    paint();
    const picked = (): number | null => {
      const v = Number(range.value);
      return Number.isFinite(v) ? Math.max(0, Math.min(max, v)) : null;
    };
    let previewing = false;
    range.addEventListener('input', () => {
      paint();
      const v = picked();
      if (v === null) return;
      live = range;
      if (store.editingId !== null) {
        // The editing session commits (or rolls back) everything at its end.
        actions.setStyle({ cornerRadius: v / 100 });
        return;
      }
      previewing = true;
      actions.setStyle({ cornerRadius: v / 100 }, { preview: true });
    });
    const commit = (): void => {
      previewing = false;
      release();
      const v = picked();
      if (v === null) return;
      committed = v;
      actions.setStyle({ cornerRadius: v / 100 });
    };
    range.addEventListener('change', commit);
    // A drag that ends where it began fires no 'change': drop its preview (after a 'change' that may still follow).
    const settle = (): void => {
      setTimeout(() => {
        if (!previewing || store.editingId !== null) return;
        if (picked() === committed) {
          previewing = false;
          release();
          store.rollback();
        } else {
          commit();
        }
      }, 0);
    };
    range.addEventListener('pointerup', settle);
    range.addEventListener('pointercancel', settle);
    range.addEventListener('blur', settle);
    return section('Corner radius', h('div', { class: 'range-row' }, range, out));
  }

  /** The buttons of "Layers & actions" that depend on the selection. */
  function offeredActions(): { group: boolean; ungroup: boolean; handwriting: boolean } {
    const sel = store.selectedElements();
    return {
      // Two or more elements that are not one group already.
      group: sel.filter((el) => !el.locked).length > 1 && !(sel[0].group !== undefined && sel.every((el) => el.group === sel[0].group)),
      ungroup: sel.some((el) => el.group !== undefined),
      handwriting: sel.some(isPenStroke) && actions.handwritingUnavailable() === null,
    };
  }

  function layerSection(): HTMLElement {
    const mk = (ic: IconName, label: string, keys: string, fn: () => void, extra?: string): HTMLButtonElement => {
      const b = iconButton({ icon: ic, label, keys, tipPos: 'bottom', className: extra, onClick: fn });
      b.dataset.key = `layer-${ic}`;
      return b;
    };
    const handwritingButton = (): HTMLButtonElement => {
      const b = mk('handwriting', HANDWRITING_LABEL, '', () => actions.handwritingToLatex());
      setCommandTip(b, HANDWRITING_LABEL, 'handwritingToLatex', 'bottom');
      return b;
    };
    const offered = offeredActions();
    return section(
      'Layers & actions',
      h(
        'div',
        { class: 'action-row' },
        mk('back', 'Send to back', 'Shift+[', () => actions.reorder('back')),
        mk('backward', 'Send backward', '[', () => actions.reorder('backward')),
        mk('forward', 'Bring forward', ']', () => actions.reorder('forward')),
        mk('front', 'Bring to front', 'Shift+]', () => actions.reorder('front')),
        h('span', { class: 'action-sep', 'aria-hidden': 'true' }),
        mk('duplicate', 'Duplicate', 'Mod+D', () => actions.duplicateSelection()),
        ...(offered.group ? [mk('group', 'Group', 'Mod+G', () => actions.groupSelection())] : []),
        ...(offered.ungroup ? [mk('ungroup', 'Ungroup', 'Mod+Shift+G', () => actions.ungroupSelection())] : []),
        offered.handwriting
          ? handwritingButton()
          : mk('lock', 'Lock (right-click to unlock)', 'Mod+Shift+L', () => actions.lockSelection()),
        mk('trash', 'Delete', 'Delete', () => actions.deleteSelection(), 'danger'),
      ),
    );
  }

  // Coalesce bursts of store changes (drags emit many) into one rebuild per frame. Discrete
  // changes rebuild in a microtask instead: after the whole action (setStyle updates prefs, THEN
  // the elements) so the panel never shows a half-applied state, yet before the next key press.
  let queued = false;
  let micro = false;
  const schedule = (): void => {
    if (queued) return;
    queued = true;
    requestAnimationFrame(() => {
      queued = false;
      render();
    });
  };
  const renderSoon = (): void => {
    if (micro) return;
    micro = true;
    queueMicrotask(() => {
      micro = false;
      render();
    });
  };
  render();
  onEquationModeChange(renderSoon);
  // Whether handwriting can be turned into LaTeX here may have changed.
  window.addEventListener(SOLVE_AVAILABILITY_EVENT, renderSoon);
  store.subscribe((changed) => {
    if (changed.has('selection') || changed.has('tool') || changed.has('prefs') || changed.has('mode') || changed.has('editing') || changed.has('access')) {
      renderSoon();
    } else if (store.selection.size > 0 && (changed.has('elements') || changed.has('camera') || changed.has('history'))) {
      schedule();
    }
    if (store.editingId !== null && (changed.has('elements') || changed.has('camera') || changed.has('viewport'))) placeSoon();
  });
}

interface SegItem {
  readonly key: string;
  readonly label: string;
  readonly content: Node;
  readonly on: boolean;
  readonly onClick: () => void;
}

function equationToggle(): HTMLElement {
  const on = equationMode();
  const button = h('button', {
    type: 'button',
    class: `seg-btn${on ? ' on' : ''}`,
    'aria-pressed': String(on),
    dataset: { key: 'equation' },
    text: 'Equation mode',
    onclick: () => setEquationMode(!on),
  });
  setTip(button, 'Equation mode', undefined, 'bottom');
  return h('div', { class: 'seg' }, button);
}

function segmented(label: string, items: readonly SegItem[]): HTMLElement {
  const wrap = h('div', { class: 'seg', role: 'radiogroup', 'aria-label': label });
  for (const it of items) {
    const b = h(
      'button',
      { type: 'button', class: `seg-btn${it.on ? ' on' : ''}`, role: 'radio', 'aria-checked': String(it.on), dataset: { key: it.key }, onclick: it.onClick },
      it.content,
    );
    setTip(b, it.label, undefined, 'bottom');
    wrap.append(b);
  }
  rovingRadios(wrap);
  return wrap;
}
