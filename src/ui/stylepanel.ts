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
 * Visible when elements are selected (and not editing text / export mode) or
 * when a creation tool (pen, highlighter, shapes, line, arrow, text, note) is
 * active. Shows only the controls relevant to the selected element types /
 * the active tool:
 *   - Stroke colour swatches (STROKE_COLORS + a custom colour <input type=color>)
 *   - Fill colour swatches (FILL_COLORS + custom) -- shapes & notes
 *   - Stroke width (STROKE_WIDTHS, shown as S / M / L / XL line samples)
 *   - Stroke style: solid / dashed / dotted -- shapes & lines
 *   - Arrowheads start / end -- lines
 *   - Font size (FONT_SIZES as S / M / L / XL), font family, alignment -- text, notes, labelled shapes
 *   - Opacity slider
 *   - With a selection: layer order (front / forward / backward / back),
 *     duplicate, lock (actions.lockSelection), delete.
 * Colour swatches and segmented controls are radio groups with one tab stop
 * and arrow-key roving (rovingRadios).
 * Values shown come from currentStyle(store) (screen px units; highlight the
 * preset within 10% of the value, none otherwise). Changes go through
 * app.actions.setStyle(patch). Slider drags must not spam history: call
 * setStyle on 'change' (and may preview on 'input' if it can do so without
 * committing).
 */
import type { App } from '../app';
import { currentStyle } from '../core/actions';
import { FILL_COLORS, FONT_SIZES, HIGHLIGHTER_DEFAULT_COLOR, STROKE_COLORS, STROKE_WIDTHS } from '../core/constants';
import type { ArrowHead, Color, Dash, FontFamily, Style, TextAlign, ToolId, WBElement } from '../core/types';
import { clear, h } from './dom';
import { icon, type IconName } from './icons';
import { iconButton, rovingRadios, setTip } from './widgets';

/** Which groups of controls apply. */
interface Needs {
  stroke: boolean;
  fill: boolean;
  width: boolean;
  dash: boolean;
  arrows: boolean;
  font: boolean;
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

function needsFor(app: App): Needs | null {
  const { store } = app;
  if (store.mode === 'export' || store.editingId !== null) return null;
  const sel = store.selectedElements();
  const n: Needs = { stroke: false, fill: false, width: false, dash: false, arrows: false, font: false, highlighterOnly: false, layers: false };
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
      if (el.text !== '') n.font = true;
      break;
    case 'note':
      n.fill = n.font = true;
      break;
    case 'text':
      n.stroke = n.font = true;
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
      n.stroke = n.width = true;
      return true;
    case 'highlighter':
      n.stroke = n.width = n.highlighterOnly = true;
      return true;
    case 'rect':
    case 'ellipse':
    case 'diamond':
      n.stroke = n.fill = n.width = n.dash = true;
      return true;
    case 'line':
      n.stroke = n.width = n.dash = true;
      return true;
    case 'arrow':
      n.stroke = n.width = n.dash = n.arrows = true;
      return true;
    case 'text':
      n.stroke = n.font = true;
      return true;
    case 'note':
      n.fill = n.font = true;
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
  const panel = h('div', { class: 'chrome style-panel card', id: 'style-panel', role: 'region', 'aria-label': 'Style' });
  const body = h('div', { class: 'style-body' });
  panel.append(body);

  // Narrow screens only (CSS hides it elsewhere): the collapsed form of the sheet.
  let expanded = false;
  const toggleDot = h('span', { class: 'style-toggle-dot' });
  const toggle = h('button', { type: 'button', class: 'style-toggle-btn', 'aria-controls': 'style-panel', 'aria-expanded': 'false' }, toggleDot);
  setTip(toggle, 'Style', undefined, 'left');
  const toggleWrap = h('div', { class: 'chrome style-toggle card' }, toggle);
  const setExpanded = (on: boolean): void => {
    expanded = on;
    panel.classList.toggle('expanded', on);
    toggle.setAttribute('aria-expanded', String(on));
    toggle.classList.toggle('open', on);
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

  // Keep focus in the panel across rebuilds (keyboard users) by remembering the focused control's key.
  let lastKey = '';
  const render = (): void => {
    const needs = needsFor(app);
    panel.hidden = needs === null;
    toggleWrap.hidden = needs === null;
    if (!needs) {
      lastKey = '';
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
    // Skip rebuilding when nothing visible changed (drags and pans fire many updates).
    const key = JSON.stringify([
      needs,
      { ...shown, strokeWidth: presetIndex(STROKE_WIDTHS, shown.strokeWidth), fontSize: presetIndex(FONT_SIZES, shown.fontSize) },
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
    input.addEventListener('change', () => {
      if (HEX_RE.test(input.value)) pick(input.value.toLowerCase());
    });
    const chip = h('label', {
      class: `swatch custom${customOn ? ' set' : ''}`,
      style: customOn ? `--swatch:${value}` : undefined,
      dataset: { key: `${key}-custom` },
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
    range.addEventListener('input', paint);
    // Committing only on 'change' keeps one undo step per drag.
    range.addEventListener('change', () => {
      const v = Number(range.value);
      if (Number.isFinite(v)) actions.setStyle({ opacity: Math.max(0, Math.min(1, v / 100)) });
    });
    return section('Opacity', h('div', { class: 'range-row' }, range, out));
  }

  function layerSection(): HTMLElement {
    const mk = (ic: IconName, label: string, keys: string, fn: () => void, extra?: string): HTMLButtonElement => {
      const b = iconButton({ icon: ic, label, keys, tipPos: 'bottom', className: extra, onClick: fn });
      b.dataset.key = `layer-${ic}`;
      return b;
    };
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
        mk('lock', 'Lock (right-click to unlock)', 'Mod+Shift+L', () => actions.lockSelection()),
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
  store.subscribe((changed) => {
    if (changed.has('selection') || changed.has('tool') || changed.has('prefs') || changed.has('mode') || changed.has('editing')) {
      renderSoon();
    } else if (store.selection.size > 0 && (changed.has('elements') || changed.has('camera') || changed.has('history'))) {
      schedule();
    }
  });
}

interface SegItem {
  readonly key: string;
  readonly label: string;
  readonly content: Node;
  readonly on: boolean;
  readonly onClick: () => void;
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
