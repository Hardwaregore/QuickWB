/**
 * The DOM controls of a selected graph: the expression list, sliders, view
 * buttons and actions, in a panel docked beside the graph (a bottom sheet on
 * narrow screens), plus the interact layer (interact.ts).
 *
 * Shown for exactly one selected, unlocked graph with the select tool; the
 * style panel stays away then (ui/stylepanel.ts). Edits go through the store:
 * one undo step per committed field, slider drag or animation run.
 */
import './graph.css';
import type { App } from '../app';
import { currentBindings, matchCommand } from '../core/keymap';
import { defaultGraphContent, elementCorners } from '../core/elements';
import { GRAPH_LIMITS } from '../core/serialize';
import type { ChangeKind, Color, GraphCurve, GraphElement, GraphParam, GraphWindow } from '../core/types';
import { resolveColor } from '../render/renderer';
import { createEquationField, equationValue, loadEquationField, setUpEquationField } from '../ui/equationfield';
import { clear, h, isMac, keyBelongsToControl } from '../ui/dom';
import { icon } from '../ui/icons';
import { iconButton } from '../ui/widgets';
import { onGraphInteractRequest } from './bus';
import { createInteraction } from './interact';
import { cleanParam, CURVE_COLORS, curveError, curveFromLine, curveToLine, formatNumber, newCurve, parseNumber, plainMath, syncParams, TWO_PI } from './model';
import { lineToTex } from './tex';
import { type GraphPatch, setParams, squareGraph, zoomGraph } from './ops';
import { is3D } from './scene';

const NARROW_QUERY = '(max-width: 639.98px)';
const PANEL_PX = 288;
const GAP_PX = 12;
/** A slider takes this long to animate from one end to the other. */
const SWEEP_S = 4;
/** A smaller part of the window hidden at the bottom is browser chrome, not a keyboard. */
const KEYBOARD_MIN_PX = 80;

const COLOR_NAMES: Record<string, string> = {
  '#1c7ed6': 'Blue',
  '#e03131': 'Red',
  '#2f9e44': 'Green',
  '#9c36b5': 'Violet',
  '#f08c00': 'Orange',
  '#0c8599': 'Teal',
  '#d6336c': 'Pink',
  ink: 'Ink',
};

interface View {
  readonly window: GraphWindow;
  readonly yaw: number;
  readonly pitch: number;
}

export function mountGraphEditor(app: App, root: HTMLElement): void {
  const { store, actions } = app;
  const panel = h('div', { class: 'chrome card graph-panel', id: 'graph-panel', role: 'region', 'aria-label': 'Graph', hidden: true });
  const narrow = typeof window.matchMedia === 'function' ? window.matchMedia(NARROW_QUERY) : null;
  /** Null until the user opens or closes the panel: closed on narrow screens, open otherwise. */
  let collapsedChoice: boolean | null = null;
  const collapsed = (): boolean => collapsedChoice ?? narrow?.matches === true;

  let builtId: string | null = null;
  let builtKey = '';
  /** Bring the built controls up to date with the element. */
  let updaters: ((el: GraphElement, params: readonly GraphParam[]) => void)[] = [];
  const openRanges = new Set<string>();
  /** What "Reset view" returns to: the view a graph had when it was first selected. */
  const homes = new Map<string, View>();
  let pressedInPanel = false;

  const graph = (id: string | null): GraphElement | null => {
    const el = id === null ? undefined : store.getElement(id);
    return el?.type === 'graph' ? el : null;
  };

  /** The graph the panel is for, or null. */
  const target = (): GraphElement | null => {
    // Not on a view-only board (store.readOnly): every change would be refused.
    if (store.readOnly || store.mode === 'export' || store.tool !== 'select' || store.editingId !== null || store.selection.size !== 1) return null;
    const el = graph([...store.selection][0]);
    return el && !el.locked ? el : null;
  };

  /** The sliders params array the running animation last wrote: anything else (undo) stops it. */
  let written: readonly GraphParam[] | null = null;

  const apply = (id: string, patch: GraphPatch): void => {
    const el = graph(id);
    if (!el || el.locked) return;
    // Entering the same thing again must not become an undo step.
    if (Object.entries(patch).every(([key, value]) => JSON.stringify(value) === JSON.stringify(el[key as keyof GraphPatch]))) return;
    if (patch.params && written !== null && el.params === written) written = patch.params;
    store.updateElements([{ ...el, ...patch }]);
  };

  const commit = (): void => {
    // Never in the middle of a gesture on the board: that one commits itself.
    if (!app.tools.isBusy()) store.commit();
  };

  /** Apply and record as one undo step. */
  const change = (id: string, patch: GraphPatch): void => {
    apply(id, patch);
    commit();
  };

  const interaction = createInteraction(app, root, {
    apply,
    commit,
    changed: () => {
      // On a phone the open sheet would cover the graph being explored.
      if (interaction.id !== null && narrow?.matches) collapsedChoice = true;
      schedule();
    },
    keeps: (node) => panel.contains(node),
  });

  // ------------------------------------------------------------- animation

  const playing = new Map<string, { dir: 1 | -1; at: number }>();
  let frame = 0;
  let lastTick = 0;

  const stopAll = (): void => {
    if (playing.size === 0) return;
    playing.clear();
    cancelAnimationFrame(frame);
    frame = 0;
    written = null;
    commit();
    schedule();
  };

  const stop = (name: string): void => {
    if (playing.size === 1 && playing.has(name)) stopAll();
    else playing.delete(name);
    schedule();
  };

  const tick = (now: number): void => {
    frame = 0;
    const el = graph(builtId);
    if (!el || el.params !== written) return stopAll();
    const dt = Math.min(0.1, Math.max(0, (now - lastTick) / 1000));
    lastTick = now;
    if (!app.tools.isBusy()) {
      let moved = false;
      const next = el.params.map((p) => {
        const run = playing.get(p.name);
        if (!run) return p;
        const c = cleanParam(p);
        run.at += run.dir * ((c.max - c.min) / SWEEP_S) * dt;
        if (run.at >= c.max) {
          run.at = c.max;
          run.dir = -1;
        } else if (run.at <= c.min) {
          run.at = c.min;
          run.dir = 1;
        }
        const snapped = c.step > 0 ? Math.min(c.max, c.min + Math.round((run.at - c.min) / c.step) * c.step) : run.at;
        const value = Number(snapped.toPrecision(12));
        if (value === p.value) return p;
        moved = true;
        return { ...c, value };
      });
      if (moved) apply(el.id, setParams(el, next));
    }
    frame = requestAnimationFrame(tick);
  };

  const play = (name: string): void => {
    let el = graph(builtId);
    if (!el) return;
    const params = syncParams(el.curves, el.params);
    if (params !== el.params) {
      apply(el.id, { params });
      el = graph(builtId) as GraphElement;
    }
    const p = el.params.find((q) => q.name === name);
    if (!p) return;
    written = el.params;
    playing.set(name, { dir: p.value >= cleanParam(p).max ? -1 : 1, at: p.value });
    if (frame === 0) {
      lastTick = performance.now();
      frame = requestAnimationFrame(tick);
    }
    schedule();
  };

  // --------------------------------------------------------------- controls

  /**
   * A text field bound to the element: `read` fills it (unless the user is
   * typing), `write` takes a committed entry. Enter commits, Escape reverts.
   */
  const field = (
    attrs: Record<string, unknown>,
    read: (el: GraphElement, params: readonly GraphParam[]) => string,
    write: (el: GraphElement, text: string) => void,
  ): HTMLInputElement => {
    const input = h('input', { type: 'text', autocomplete: 'off', autocapitalize: 'off', spellcheck: 'false', ...attrs });
    const id = builtId;
    let dirty = false;
    input.addEventListener('input', () => {
      dirty = true;
    });
    input.addEventListener('change', () => {
      dirty = false;
      const el = graph(id);
      if (el) write(el, input.value);
      schedule();
    });
    input.addEventListener('keydown', (e) => {
      if (e.isComposing) return;
      if (e.key === 'Enter') {
        e.preventDefault();
        input.dispatchEvent(new Event('change'));
      } else if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        dirty = false;
        const el = graph(id);
        if (el) input.value = read(el, syncParams(el.curves, el.params));
        input.blur();
      }
    });
    updaters.push((el, params) => {
      if (!dirty) {
        const text = read(el, params);
        if (input.value !== text) input.value = text;
      }
    });
    return input;
  };

  /** The expression of one curve as a math field (LaTeX, as in equation mode); null until the field is loaded. */
  const mathLine = (
    index: number,
    errorId: string,
    read: (el: GraphElement) => string,
    write: (el: GraphElement, text: string) => void,
  ): HTMLElement | null => {
    const mf = createEquationField();
    if (!mf) return null;
    mf.className = 'graph-input graph-expr graph-math';
    mf.setAttribute('aria-label', `Expression ${index + 1}`);
    mf.setAttribute('aria-describedby', errorId);
    mf.dataset.key = `expr-${index}`;
    // A press puts the cursor in the field (MathLive takes the focus itself only after a delay or not at all in a panel).
    mf.addEventListener('pointerdown', () => {
      if (document.activeElement !== mf) requestAnimationFrame(() => mf.focus());
    });
    const id = builtId;
    let dirty = false;
    let shown: string | null = null;
    /** What the field holds, as the plain line the graph reads. */
    const typed = (): string => plainMath(equationValue(mf));
    const commit = (): void => {
      dirty = false;
      const el = graph(id);
      if (el) write(el, typed());
      // What was typed stays as it is, in the user's own LaTeX; only another change to the curve replaces it.
      const after = graph(id);
      shown = after ? read(after) : shown;
      schedule();
    };
    const show = (line: string): void => {
      shown = line;
      mf.setValue(lineToTex(line) ?? line, { silenceNotifications: true });
    };
    // MathLive only takes some options once the field is in the document.
    queueMicrotask(() => {
      const el = graph(id);
      const line = el ? read(el) : '';
      setUpEquationField(mf, lineToTex(line) ?? line);
      shown = line;
      mf.addEventListener('input', () => {
        dirty = true;
      });
      mf.addEventListener('change', commit);
      mf.addEventListener('keydown', (e) => {
        if (e.isComposing) return;
        if (e.key === 'Enter' && mf.mode !== 'latex') {
          e.preventDefault();
          e.stopPropagation();
          commit();
        } else if (e.key === 'Escape' && mf.mode !== 'latex') {
          e.preventDefault();
          e.stopPropagation();
          dirty = false;
          const now = graph(id);
          if (now) show(read(now));
          mf.blur();
        }
      });
    });
    updaters.push((el) => {
      if (dirty || shown === null) return;
      const line = read(el);
      if (line !== shown && document.activeElement !== mf) show(line);
    });
    return mf;
  };

  /** Replace the curves, adding and dropping sliders to match. */
  const setCurves = (el: GraphElement, curves: readonly GraphCurve[]): void => {
    change(el.id, { curves, params: syncParams(curves, el.params) });
  };

  const curveRow = (index: number, curve: GraphCurve): HTMLElement => {
    const n = index + 1;
    const errorId = `graph-error-${index}`;
    const swatch = h('button', { type: 'button', class: 'graph-swatch', dataset: { key: `color-${index}` } });
    swatch.addEventListener('click', () => {
      const el = graph(builtId);
      if (!el?.curves[index]) return;
      const at = (CURVE_COLORS as readonly Color[]).indexOf(el.curves[index].color);
      setCurves(el, el.curves.map((c, i) => (i === index ? { ...c, color: CURVE_COLORS[(at + 1) % CURVE_COLORS.length] } : c)));
    });
    const readLine = (el: GraphElement): string => (el.curves[index] ? curveToLine(el.curves[index]) : '');
    const writeLine = (el: GraphElement, text: string): void => {
      const old = el.curves[index];
      if (!old || text === curveToLine(old)) return;
      const known = el.params.map((p) => p.name);
      setCurves(el, el.curves.map((c, i) => (i === index ? curveFromLine(old, text, known) : c)));
    };
    // Typeset like equation mode once the math field is loaded; a plain text field until then.
    const input: HTMLElement =
      mathLine(index, errorId, readLine, writeLine) ??
      field(
        {
          class: 'graph-input graph-expr',
          placeholder: 'y = sin(x)',
          maxlength: String(GRAPH_LIMITS.exprChars),
          'aria-label': `Expression ${n}`,
          'aria-describedby': errorId,
          dataset: { key: `expr-${index}` },
        },
        readLine,
        writeLine,
      );
    const remove = iconButton({
      icon: 'close',
      label: `Remove expression ${n}`,
      tipPos: 'left',
      className: 'graph-small',
      onClick: () => {
        const el = graph(builtId);
        if (!el) return;
        setCurves(el, el.curves.filter((_, i) => i !== index));
        render();
        const next = Math.min(index, el.curves.length - 2);
        panel.querySelector<HTMLElement>(`[data-key="${next < 0 ? 'add' : `expr-${next}`}"]`)?.focus();
      },
    });
    remove.dataset.key = `remove-${index}`;
    const error = h('p', { class: 'graph-error', id: errorId, 'aria-live': 'polite' });
    updaters.push((el, params) => {
      const c = el.curves[index];
      if (!c) return;
      swatch.style.setProperty('--swatch', resolveColor(c.color, store.theme));
      swatch.setAttribute('aria-label', `Colour of expression ${n}: ${COLOR_NAMES[c.color] ?? c.color}. Change`);
      const message = curveError(c, params) ?? '';
      if (error.textContent !== message) error.textContent = message;
      error.hidden = message === '';
      input.setAttribute('aria-invalid', String(message !== ''));
    });

    const row = h('li', { class: 'graph-curve' }, h('div', { class: 'graph-row' }, swatch, input, remove), error);
    if (curve.kind === 'parametric' || curve.kind === 'polar') {
      const bound = (key: 'tMin' | 'tMax', label: string): HTMLInputElement =>
        field(
          { class: 'graph-input graph-num', 'aria-label': `${label} of expression ${n}`, dataset: { key: `${key}-${index}` } },
          (el) => {
            const c = el.curves[index];
            if (!c) return '';
            const v = c.tMin === c.tMax ? (key === 'tMin' ? 0 : TWO_PI) : c[key];
            return Math.abs(v - TWO_PI) < 1e-9 ? '2π' : formatNumber(v);
          },
          (el, text) => {
            const c = el.curves[index];
            const value = parseNumber(text);
            if (!c || value === null) return;
            const range = c.tMin === c.tMax ? { tMin: 0, tMax: TWO_PI } : { tMin: c.tMin, tMax: c.tMax };
            setCurves(el, el.curves.map((q, i) => (i === index ? { ...q, ...range, [key]: value } : q)));
          },
        );
      row.append(h('div', { class: 'graph-range-row' }, h('span', { text: 't from' }), bound('tMin', 'Start of t'), h('span', { text: 'to' }), bound('tMax', 'End of t')));
    }
    return row;
  };

  /** Change one slider; the value stays inside its range. */
  const setParam = (el: GraphElement, name: string, patch: Partial<GraphParam>): void => {
    const next = syncParams(el.curves, el.params).map((p) => {
      if (p.name !== name) return p;
      const merged = { ...cleanParam(p), ...patch };
      // A new bound moves the value (not the other way round); a new value widens the range.
      if (patch.value === undefined) {
        if (patch.min !== undefined && merged.max <= merged.min) merged.max = merged.min + 10;
        if (patch.max !== undefined && merged.min >= merged.max) merged.min = merged.max - 10;
        merged.value = Math.min(merged.max, Math.max(merged.min, merged.value));
      }
      return cleanParam(merged);
    });
    // Nothing changed: do not even write the fitted axes down.
    if (JSON.stringify(next) === JSON.stringify(el.params)) return;
    const run = playing.get(name);
    if (run && patch.value !== undefined) run.at = patch.value;
    apply(el.id, setParams(el, next));
  };

  const paramRow = (name: string): HTMLElement => {
    const find = (params: readonly GraphParam[]): GraphParam | undefined => {
      const p = params.find((q) => q.name === name);
      return p && cleanParam(p);
    };
    const playButton = h('button', { type: 'button', class: 'graph-play', dataset: { key: `play-${name}` }, 'aria-label': `Animate ${name}` });
    playButton.addEventListener('click', () => (playing.has(name) ? stop(name) : play(name)));
    const value = field(
      { class: 'graph-input graph-num', inputmode: 'decimal', 'aria-label': `Value of ${name}`, dataset: { key: `value-${name}` } },
      (_, params) => formatNumber(find(params)?.value ?? 0),
      (el, text) => {
        const v = parseNumber(text);
        if (v === null) return;
        setParam(el, name, { value: v });
        commit();
      },
    );
    const slider = h('input', { type: 'range', class: 'range graph-slider', 'aria-label': name, dataset: { key: `slider-${name}` } });
    const paint = (p: GraphParam): void => {
      slider.style.setProperty('--fill', `${((p.value - p.min) / (p.max - p.min)) * 100}%`);
    };
    const id = builtId;
    slider.addEventListener('input', () => {
      const el = graph(id);
      const v = Number(slider.value);
      if (el && Number.isFinite(v)) setParam(el, name, { value: Number(v.toPrecision(12)) });
    });
    slider.addEventListener('change', () => commit());
    const toggle = h('button', { type: 'button', class: 'graph-text-btn', text: '⋯', 'aria-label': `Range of ${name}`, dataset: { key: `range-${name}` } });
    const bounds = h('div', { class: 'graph-range-row' });
    for (const key of ['min', 'max', 'step'] as const) {
      const label = key === 'min' ? 'Minimum' : key === 'max' ? 'Maximum' : 'Step';
      bounds.append(
        h('span', { text: key }),
        field(
          { class: 'graph-input graph-num', inputmode: 'decimal', 'aria-label': `${label} of ${name}`, dataset: { key: `${key}-${name}` } },
          (_, params) => formatNumber(find(params)?.[key] ?? 0),
          (el, text) => {
            const v = parseNumber(text);
            if (v === null || (key === 'step' && v < 0)) return;
            setParam(el, name, { [key]: v });
            commit();
          },
        ),
      );
    }
    const showRange = (): void => {
      bounds.hidden = !openRanges.has(name);
      toggle.setAttribute('aria-expanded', String(!bounds.hidden));
    };
    toggle.addEventListener('click', () => {
      if (!openRanges.delete(name)) openRanges.add(name);
      showRange();
    });
    showRange();
    updaters.push((_, params) => {
      const p = find(params);
      if (!p) return;
      const on = playing.has(name);
      playButton.classList.toggle('on', on);
      playButton.setAttribute('aria-pressed', String(on));
      // Bounds and step first: the browser snaps the value to them.
      slider.min = String(p.min);
      slider.max = String(p.max);
      slider.step = p.step > 0 ? String(p.step) : 'any';
      slider.value = String(p.value);
      paint(p);
    });
    return h(
      'li',
      { class: 'graph-param' },
      h('div', { class: 'graph-row' }, playButton, h('span', { class: 'graph-name', text: `${name} =` }), value, toggle),
      slider,
      bounds,
    );
  };

  const textButton = (key: string, text: string, label: string, onClick: () => void): HTMLButtonElement =>
    h('button', { type: 'button', class: 'graph-text-btn', text, 'aria-label': label, dataset: { key }, onclick: onClick });

  const viewSection = (threeD: boolean): HTMLElement => {
    const withGraph = (fn: (el: GraphElement) => void) => (): void => {
      const el = graph(builtId);
      if (el) fn(el);
    };
    const explore = textButton('explore', 'Explore', threeD ? 'Explore: drag to turn, scroll to zoom' : 'Explore: drag to pan, scroll to zoom', () => {
      if (interaction.id !== null) interaction.leave();
      else if (builtId !== null) interaction.enter(builtId);
    });
    explore.classList.add('graph-explore');
    updaters.push(() => {
      const on = interaction.id !== null;
      explore.textContent = on ? 'Done' : 'Explore';
      explore.setAttribute('aria-pressed', String(on));
      if (on) explore.setAttribute('aria-label', 'Done exploring');
    });
    const zoomIn = iconButton({ icon: 'plus', label: 'Zoom graph in', tipPos: 'top', className: 'graph-small', onClick: withGraph((el) => change(el.id, zoomGraph(el, 0.8))) });
    const zoomOut = iconButton({ icon: 'minus', label: 'Zoom graph out', tipPos: 'top', className: 'graph-small', onClick: withGraph((el) => change(el.id, zoomGraph(el, 1.25))) });
    zoomIn.dataset.key = 'zoom-in';
    zoomOut.dataset.key = 'zoom-out';
    const reset = textButton('reset', 'Reset', 'Reset view', withGraph((el) => change(el.id, homes.get(el.id) ?? defaultView())));
    const row = h('div', { class: 'graph-row graph-view', role: 'group', 'aria-label': 'View' }, explore, zoomOut, zoomIn, reset);
    if (!threeD) row.append(textButton('square', '1:1', 'Equal axis scales', withGraph((el) => change(el.id, squareGraph(el)))));
    return row;
  };

  const actionRow = (): HTMLElement => {
    const button = (ic: 'back' | 'front' | 'duplicate' | 'lock' | 'trash', label: string, run: () => void): HTMLButtonElement => {
      const b = iconButton({ icon: ic, label, tipPos: 'top', className: `graph-small${ic === 'trash' ? ' danger' : ''}`, onClick: run });
      b.dataset.key = `action-${ic}`;
      return b;
    };
    return h(
      'div',
      { class: 'graph-row graph-actions', role: 'group', 'aria-label': 'Graph actions' },
      button('back', 'Send to back', () => actions.reorder('back')),
      button('front', 'Bring to front', () => actions.reorder('front')),
      button('duplicate', 'Duplicate', () => actions.duplicateSelection()),
      button('lock', 'Lock (right-click to unlock)', () => actions.lockSelection()),
      button('trash', 'Delete', () => actions.deleteSelection()),
    );
  };

  const build = (el: GraphElement, params: readonly GraphParam[]): void => {
    updaters = [];
    const closed = collapsed();
    panel.classList.toggle('collapsed', closed);
    const fold = h(
      'button',
      { type: 'button', class: 'graph-fold', 'aria-expanded': String(!closed), dataset: { key: 'fold' } },
      h('span', { text: closed ? 'Edit graph' : 'Graph' }),
      icon('chevron-down'),
    );
    fold.addEventListener('click', () => {
      collapsedChoice = !closed;
      schedule();
    });
    if (closed) {
      panel.append(fold);
      return;
    }
    const title = field(
      { class: 'graph-input graph-title', placeholder: 'Title', maxlength: String(GRAPH_LIMITS.labelChars), 'aria-label': 'Graph title', dataset: { key: 'title' } },
      (g) => g.title,
      (g, text) => {
        if (text !== g.title) change(g.id, { title: text.slice(0, GRAPH_LIMITS.labelChars) });
      },
    );
    const add = textButton('add', '+ Add expression', 'Add expression', () => {
      const g = graph(builtId);
      if (!g || g.curves.length >= GRAPH_LIMITS.curves) return;
      change(g.id, { curves: [...g.curves, newCurve(g.curves)] });
      render();
      panel.querySelector<HTMLInputElement>(`[data-key="expr-${g.curves.length}"]`)?.focus();
    });
    add.classList.add('graph-add');
    add.disabled = el.curves.length >= GRAPH_LIMITS.curves;
    const body = h(
      'div',
      { class: 'graph-body' },
      title,
      h('ul', { class: 'graph-list', 'aria-label': 'Expressions' }, ...el.curves.map((c, i) => curveRow(i, c))),
      add,
    );
    if (params.length > 0) body.append(h('ul', { class: 'graph-list graph-params', 'aria-label': 'Sliders' }, ...params.map((p) => paramRow(p.name))));
    body.append(viewSection(is3D(el.curves)), actionRow());
    panel.append(fold, body);
  };

  /** Dock the panel on the side of the screen where it covers less of the graph. */
  const place = (el: GraphElement): void => {
    if (narrow?.matches) {
      panel.classList.remove('dock-right');
      return;
    }
    panel.style.bottom = '';
    if (pressedInPanel) return;
    const { camera, viewport } = store;
    const xs = elementCorners(el).map((p) => (p.x - camera.x) * camera.z);
    const lo = Math.min(...xs);
    const hi = Math.max(...xs);
    const covered = (from: number): number => Math.max(0, Math.min(hi, from + PANEL_PX) - Math.max(lo, from));
    const left = covered(GAP_PX);
    const right = covered(viewport.w - GAP_PX - PANEL_PX);
    panel.classList.toggle('dock-right', left > 0 && right < left);
  };

  let fieldLoaded = createEquationField() !== null;
  if (!fieldLoaded) {
    void loadEquationField().then((ok) => {
      if (!ok) return;
      fieldLoaded = true;
      render();
    });
  }

  function render(): void {
    const el = target();
    interaction.sync();
    if (!el) {
      stopAll();
      if (builtId !== null) {
        builtId = null;
        builtKey = '';
        updaters = [];
        clear(panel);
      }
      panel.hidden = true;
      return;
    }
    if (builtId !== el.id) stopAll();
    if (!homes.has(el.id)) homes.set(el.id, { window: el.window, yaw: el.yaw, pitch: el.pitch });
    const params = syncParams(el.curves, el.params);
    const key = JSON.stringify([el.id, el.curves.map((c) => c.kind), params.map((p) => p.name), is3D(el.curves), collapsed(), fieldLoaded]);
    panel.hidden = false;
    if (key !== builtKey) {
      const active = document.activeElement;
      const focused = active instanceof HTMLElement && panel.contains(active) && builtId === el.id ? active.dataset.key : undefined;
      const scroll = panel.querySelector('.graph-body')?.scrollTop ?? 0;
      builtKey = key;
      builtId = el.id;
      // Removing a focused field blurs it, which may commit and come back here: the key is set already.
      clear(panel);
      build(el, params);
      const body = panel.querySelector('.graph-body');
      if (body) body.scrollTop = scroll;
      if (focused) panel.querySelector<HTMLElement>(`[data-key="${CSS.escape(focused)}"]`)?.focus({ preventScroll: true });
    }
    const now = graph(el.id);
    if (now) for (const update of updaters) update(now, syncParams(now.curves, now.params));
    place(el);
  }

  let queued = false;
  function schedule(): void {
    if (queued) return;
    queued = true;
    requestAnimationFrame(() => {
      queued = false;
      render();
    });
  }

  root.append(panel);

  const WATCHED: readonly ChangeKind[] = ['elements', 'selection', 'camera', 'viewport', 'tool', 'mode', 'editing', 'theme', 'history', 'access'];
  store.subscribe((changed) => {
    if (builtId === null && interaction.id === null && store.selection.size !== 1) return;
    if (WATCHED.some((kind) => changed.has(kind))) schedule();
  });
  narrow?.addEventListener('change', schedule);

  // A press elsewhere: the field being typed in commits first (the canvas does not take the focus).
  document.addEventListener(
    'pointerdown',
    (e) => {
      const active = document.activeElement;
      const inside = e.target instanceof Node && panel.contains(e.target);
      pressedInPanel = inside;
      if (!inside && active instanceof HTMLInputElement && panel.contains(active)) active.blur();
    },
    true,
  );
  const release = (): void => {
    if (!pressedInPanel) return;
    pressedInPanel = false;
    schedule();
  };
  window.addEventListener('pointerup', release, true);
  window.addEventListener('pointercancel', release, true);

  // Phones: keep the sheet above the on-screen keyboard.
  window.visualViewport?.addEventListener('resize', () => {
    const vv = window.visualViewport;
    if (!vv || !narrow?.matches) return;
    const hidden = window.innerHeight - vv.offsetTop - vv.height;
    panel.style.bottom = hidden > KEYBOARD_MIN_PX && panel.contains(document.activeElement) ? `${hidden + GAP_PX}px` : '';
  });

  onGraphInteractRequest((id) => {
    const el = graph(id);
    // Exploring moves the graph's window, which is a change of the board.
    if (el && !el.locked && !store.readOnly) interaction.enter(id);
  });

  // The "edit text" key (Enter) on a selected graph explores it.
  window.addEventListener('keydown', (e) => {
    if (e.defaultPrevented || e.isComposing || keyBelongsToControl(e.target, e.key)) return;
    if (e.target instanceof HTMLButtonElement || (e.target instanceof Element && e.target.closest('[role="menu"], [role="dialog"]'))) return;
    if (document.querySelector('[aria-modal="true"]') || matchCommand(e, currentBindings(), isMac()) !== 'editText') return;
    const el = target();
    if (!el) return;
    e.preventDefault();
    interaction.enter(el.id);
  });

  render();
}

function defaultView(): View {
  const content = defaultGraphContent();
  return { window: content.window, yaw: content.yaw, pitch: content.pitch };
}
