/**
 * The main tool picker: a floating pill, top-centre on desktop, bottom-centre
 * (thumb reach) on narrow screens (< 640 px). Owner: ui-chrome agent.
 *
 * Buttons, in order: select, hand | pen, pencil, highlighter, eraser | rect,
 * ellipse, diamond, arrow, line | text, note, image (calls actions.insertFiles),
 * graph (calls actions.insertGraph) |
 * solve (drag over a question to have it answered, see src/solve/) |
 * tool-lock toggle (a pin icon: padlocks mean element locking). To stay
 * minimal, rect/ellipse/diamond collapse into ONE "shapes" button with a
 * small flyout (shows the last used shape); same for pen/pencil and
 * arrow/line. The
 * active tool is highlighted; reflects store.tool and store.toolLocked live.
 * Each button has a tooltip with its current shortcut and an aria-label; the
 * toolbar has role="toolbar". Hidden in export mode. On a view-only board
 * (store.readOnly) only select and hand are left (liveboard.css hides the rest).
 * The Solve button looks unavailable (aria-disabled, dimmed) whenever Solve
 * cannot be used here (actions.solveUnavailable: signed out, view only, off
 * for this board or the organization's keys), and its tooltip, focus and a
 * long press on a touch screen say why; pressing it says so too.
 * Also mounts the empty-board hint (emptyhint.ts), which points at it.
 */
import type { App } from '../app';
import { VIEW_TOOLS } from '../core/store';
import type { ToolId } from '../core/types';
import { solveBlockedTip } from '../solve/availability';
import { SOLVE_AVAILABILITY_EVENT, SOLVE_SIGN_IN_NOTE, solveAvailable } from '../solve/settings';
import { h } from './dom';
import { mountEmptyHint } from './emptyhint';
import { icon, type IconName } from './icons';
import { TOOL_LABELS } from './shortcutlist';
import { iconButton, setButtonIcon, setCommandTip, type TipPos } from './widgets';

/** A touch held this long on an unavailable Solve button says why (touch screens show no tooltips). */
const LONG_PRESS_MS = 500;

interface Group {
  readonly label: string;
  readonly tools: readonly ToolId[];
  last: ToolId;
  readonly button: HTMLButtonElement;
}

const narrow = window.matchMedia('(max-width: 639.98px)');

export function mountToolbar(app: App, root: HTMLElement): void {
  const { store, actions } = app;
  const tipPos = (): TipPos => (narrow.matches ? 'top' : 'bottom');

  const bar = h('div', { class: 'chrome toolbar card', role: 'toolbar', 'aria-label': 'Tools', 'aria-orientation': 'horizontal' });
  const scroller = h('div', { class: 'toolbar-scroll' });
  bar.append(scroller);

  const toolButtons = new Map<ToolId, HTMLButtonElement>();
  /** Shows whether Solve can be used now (set up with the Solve button). */
  let refreshSolve = (): void => undefined;
  const groups: Group[] = [];
  let flyout: { el: HTMLElement; group: Group; close: (focusButton: boolean) => void } | null = null;

  const toolButton = (tool: ToolId): HTMLButtonElement => {
    const btn = iconButton({
      icon: tool as IconName,
      label: TOOL_LABELS[tool],
      command: `tool.${tool}`,
      tipPos: tipPos(),
      onClick: () => actions.setTool(tool),
    });
    btn.setAttribute('aria-pressed', 'false');
    if (VIEW_TOOLS.has(tool)) btn.classList.add('view-tool');
    toolButtons.set(tool, btn);
    if (tool === 'solve') {
      // Not `disabled`: pressing it says why, and a disabled button shows no tooltip.
      const why = (): string | null => (actions.solveUnavailable ? actions.solveUnavailable() : solveAvailable() ? null : SOLVE_SIGN_IN_NOTE);
      refreshSolve = (): void => {
        const reason = why();
        // Its name stays "Solve"; the tooltip (and the description read with it) gives the reason.
        setCommandTip(btn, TOOL_LABELS.solve, 'tool.solve');
        if (reason === null) {
          btn.removeAttribute('aria-disabled');
          btn.removeAttribute('aria-description');
        } else {
          btn.setAttribute('aria-disabled', 'true');
          btn.dataset.tip = solveBlockedTip(TOOL_LABELS.solve, reason);
          btn.setAttribute('aria-description', reason);
        }
      };
      refreshSolve();
      window.addEventListener(SOLVE_AVAILABILITY_EVENT, refreshSolve);
      // What decides it can change without an event (the key source of another tab): look again when it is about to be read.
      btn.addEventListener('pointerenter', refreshSolve);
      btn.addEventListener('focus', refreshSolve);
      let press: ReturnType<typeof setTimeout> | undefined;
      let told = false;
      btn.addEventListener('pointerdown', (e) => {
        clearTimeout(press);
        told = false;
        if (e.pointerType !== 'touch') return;
        press = setTimeout(() => {
          const reason = why();
          if (reason === null) return;
          told = true;
          app.toast(reason);
        }, LONG_PRESS_MS);
      });
      for (const end of ['pointerup', 'pointercancel', 'pointerleave'] as const) btn.addEventListener(end, () => clearTimeout(press));
      // The long press already said it: its release is no tap as well.
      btn.addEventListener(
        'click',
        (e) => {
          if (!told) return;
          told = false;
          e.stopImmediatePropagation();
        },
        { capture: true },
      );
      // A long press may open the browser's context menu on the button instead.
      btn.addEventListener('contextmenu', (e) => {
        if (btn.getAttribute('aria-disabled') === 'true') e.preventDefault();
      });
    }
    return btn;
  };

  const groupButton = (label: string, tools: readonly ToolId[]): HTMLButtonElement => {
    const btn = iconButton({ icon: tools[0] as IconName, label, tipPos: tipPos(), className: 'has-flyout' });
    btn.append(h('span', { class: 'flyout-caret', 'aria-hidden': 'true' }));
    btn.setAttribute('aria-pressed', 'false');
    btn.setAttribute('aria-haspopup', 'menu');
    btn.setAttribute('aria-expanded', 'false');
    const group: Group = { label, tools, last: tools[0], button: btn };
    groups.push(group);
    btn.addEventListener('click', () => {
      if (flyout?.group === group) {
        flyout.close(false);
        return;
      }
      if (!tools.includes(store.tool)) actions.setTool(group.last);
      openFlyout(group);
    });
    btn.addEventListener('keydown', (e) => {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        e.stopPropagation();
        openFlyout(group, true);
      }
    });
    return btn;
  };

  const sep = (): HTMLElement => h('div', { class: 'toolbar-sep', 'aria-hidden': 'true' });

  /**
   * An insert button the pointer pressed gives the focus up: held on, it would draw its keyboard ring
   * (clipped by the bar) as soon as a key such as Delete is pressed. A key press on it keeps the focus.
   */
  const releaseAfterClick = (e: MouseEvent): void => {
    if (e.detail > 0 && e.currentTarget instanceof HTMLElement) e.currentTarget.blur();
  };
  const imageBtn = iconButton({
    icon: 'image',
    label: 'Insert image or file',
    command: 'insertFiles',
    tipPos: tipPos(),
    onClick: (e) => {
      actions.insertFiles();
      releaseAfterClick(e);
    },
  });
  const graphBtn = iconButton({
    icon: 'graph',
    label: 'Insert graph',
    command: 'insertGraph',
    tipPos: tipPos(),
    onClick: (e) => {
      actions.insertGraph();
      releaseAfterClick(e);
    },
  });
  const lockBtn = iconButton({
    icon: 'pin',
    label: 'Keep tool active',
    command: 'toggleToolLock',
    tipPos: tipPos(),
    className: 'lock-btn',
    onClick: () => actions.toggleToolLock(),
  });
  lockBtn.setAttribute('aria-pressed', 'false');

  scroller.append(
    toolButton('select'),
    toolButton('hand'),
    sep(),
    groupButton('Pens', ['pen', 'pencil']),
    toolButton('highlighter'),
    toolButton('eraser'),
    sep(),
    groupButton('Shapes', ['rect', 'ellipse', 'diamond']),
    groupButton('Lines', ['arrow', 'line']),
    toolButton('text'),
    toolButton('note'),
    imageBtn,
    graphBtn,
    sep(),
    toolButton('solve'),
    sep(),
    lockBtn,
  );
  root.append(bar);
  mountEmptyHint(app, root);

  // Only rendered buttons (the lock button is hidden on narrow screens).
  const allButtons = (): HTMLButtonElement[] =>
    Array.from(scroller.querySelectorAll<HTMLButtonElement>('button.icon-btn')).filter((b) => b.getClientRects().length > 0);

  // ARIA toolbar pattern: one tab stop, arrow keys move between buttons.
  const setRoving = (focusTarget?: HTMLButtonElement): void => {
    const buttons = allButtons();
    const active = focusTarget ?? buttons.find((b) => b.getAttribute('aria-pressed') === 'true' && !b.classList.contains('lock-btn')) ?? buttons[0];
    for (const b of buttons) b.tabIndex = b === active ? 0 : -1;
  };
  scroller.addEventListener('keydown', (e) => {
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight' && e.key !== 'Home' && e.key !== 'End') return;
    const buttons = allButtons();
    const cur = buttons.indexOf(document.activeElement as HTMLButtonElement);
    if (cur < 0) return;
    let next = cur;
    if (e.key === 'ArrowLeft') next = (cur - 1 + buttons.length) % buttons.length;
    else if (e.key === 'ArrowRight') next = (cur + 1) % buttons.length;
    else if (e.key === 'Home') next = 0;
    else next = buttons.length - 1;
    e.preventDefault();
    e.stopPropagation();
    setRoving(buttons[next]);
    buttons[next].focus();
    buttons[next].scrollIntoView({ block: 'nearest', inline: 'nearest' });
  });
  scroller.addEventListener('focusin', (e) => {
    if (e.target instanceof HTMLButtonElement) setRoving(e.target);
  });
  bar.addEventListener('focusout', (e) => {
    if (!(e.relatedTarget instanceof Node) || !bar.contains(e.relatedTarget)) setRoving();
  });

  function openFlyout(group: Group, focusFirst = false): void {
    flyout?.close(false);
    const el = h('div', { class: 'flyout card', role: 'menu', 'aria-label': group.label });
    const items: HTMLButtonElement[] = group.tools.map((tool) => {
      const item = h(
        'button',
        { type: 'button', class: 'icon-btn', role: 'menuitemradio', tabindex: '-1', 'aria-checked': String(store.tool === tool) },
        icon(tool as IconName),
      );
      setCommandTip(item, TOOL_LABELS[tool], `tool.${tool}`, tipPos());
      item.addEventListener('click', () => {
        actions.setTool(tool);
        close(true);
      });
      return item;
    });
    el.append(...items);

    const close = (focusButton: boolean): void => {
      if (flyout?.el !== el) return;
      flyout = null;
      el.remove();
      document.removeEventListener('pointerdown', onOutside, true);
      group.button.setAttribute('aria-expanded', 'false');
      if (focusButton) group.button.focus({ preventScroll: true });
    };
    const onOutside = (e: PointerEvent): void => {
      if (e.target instanceof Node && (el.contains(e.target) || group.button.contains(e.target))) return;
      close(false);
    };
    el.addEventListener('keydown', (e) => {
      const cur = items.indexOf(document.activeElement as HTMLButtonElement);
      if (e.key === 'ArrowRight' || e.key === 'ArrowDown') items[(cur + 1) % items.length].focus();
      else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') items[(cur - 1 + items.length) % items.length].focus();
      else if (e.key === 'Escape' || e.key === 'Tab') close(true);
      else return;
      e.preventDefault();
      e.stopPropagation();
    });

    root.append(el);
    flyout = { el, group, close };
    group.button.setAttribute('aria-expanded', 'true');
    positionFlyout();
    document.addEventListener('pointerdown', onOutside, true);
    const checked = items.find((i) => i.getAttribute('aria-checked') === 'true');
    if (focusFirst) (checked ?? items[0]).focus();
  }

  function positionFlyout(): void {
    if (!flyout) return;
    const b = flyout.group.button.getBoundingClientRect();
    const w = flyout.el.offsetWidth;
    const hgt = flyout.el.offsetHeight;
    const left = Math.max(8, Math.min(b.left + b.width / 2 - w / 2, window.innerWidth - w - 8));
    const barRect = bar.getBoundingClientRect();
    const top = narrow.matches ? barRect.top - hgt - 8 : barRect.bottom + 8;
    flyout.el.style.left = `${left}px`;
    flyout.el.style.top = `${top}px`;
  }

  const sync = (): void => {
    const tool = store.tool;
    for (const [t, btn] of toolButtons) {
      const on = t === tool;
      btn.setAttribute('aria-pressed', String(on));
      btn.classList.toggle('active', on);
    }
    for (const g of groups) {
      const on = g.tools.includes(tool);
      if (on && g.last !== tool) {
        g.last = tool;
        setButtonIcon(g.button, tool as IconName);
      }
      const name = TOOL_LABELS[g.last];
      setCommandTip(g.button, `${g.label} — ${name}`, `tool.${g.last}`);
      g.button.setAttribute('aria-pressed', String(on));
      g.button.classList.toggle('active', on);
    }
    if (flyout) {
      for (const item of Array.from(flyout.el.querySelectorAll('button'))) {
        const t = flyout.group.tools[Array.from(flyout.el.children).indexOf(item)];
        item.setAttribute('aria-checked', String(t === tool));
      }
    }
    lockBtn.setAttribute('aria-pressed', String(store.toolLocked));
    lockBtn.classList.toggle('on', store.toolLocked);
    setCommandTip(lockBtn, store.toolLocked ? 'Tool stays active' : 'Keep tool active', 'toggleToolLock');
    bar.hidden = store.mode === 'export';
    bar.classList.toggle('view-only', store.readOnly);
    refreshSolve();
    if (bar.hidden || store.readOnly) flyout?.close(false);
    if (!bar.contains(document.activeElement)) setRoving();
  };

  const updateTipPos = (): void => {
    for (const b of Array.from(scroller.querySelectorAll<HTMLButtonElement>('button.icon-btn'))) b.dataset.tipPos = tipPos();
    flyout?.close(false);
  };
  narrow.addEventListener('change', updateTipPos);
  window.addEventListener('resize', positionFlyout);

  sync();
  store.subscribe((changed) => {
    if (changed.has('tool') || changed.has('mode') || changed.has('access')) sync();
  });
}
