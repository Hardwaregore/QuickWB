/**
 * The main tool picker: a floating pill, top-centre on desktop, bottom-centre
 * (thumb reach) on narrow screens (< 640 px). Owner: ui-chrome agent.
 *
 * Buttons, in order: select, hand | pen, highlighter, eraser | rect, ellipse,
 * diamond, arrow, line | text, note, image (calls actions.insertFiles),
 * graph (calls actions.insertGraph) | AI tools | tool-lock toggle (a pin
 * icon: padlocks mean element locking). To stay minimal, rect/ellipse/diamond
 * collapse into ONE "shapes" button with a small flyout (shows the last used
 * shape); same for arrow/line. The active tool is highlighted; reflects
 * store.tool and store.toolLocked live.
 * Each button has a tooltip with its current shortcut and an aria-label; the
 * toolbar has role="toolbar". Hidden in export mode. On a view-only board
 * (store.readOnly) only select and hand are left (liveboard.css hides the rest).
 *
 * A button with a flyout (the small caret) opens it on click, and on
 * ArrowDown / ArrowUp, which also moves the focus into it; a click arms the
 * group's tool first when none of its tools is active. Arrow keys move in the
 * flyout, Escape and Tab close it, so do a press outside it and a change to a
 * tool outside the group.
 *
 * AI tools (sparkles): its flyout is a labelled menu (aitools.ts): Solve (the
 * tool: drag over a question, or type one, see src/solve/), Turn handwriting
 * into LaTeX (the selected pen strokes) and Solve settings…. Like the shapes
 * button, a click arms its tool, Solve (also S), when it is not on; unlike it,
 * that click does not open the flyout too (the Solve card shows where it would
 * go). A click opens the flyout instead when Solve is already on, when it cannot
 * be used, or with pen strokes selected (arming a tool would drop the selection
 * handwriting needs). An entry that cannot be used now is shown disabled with
 * the reason under it (its accessible description). The button itself looks
 * unavailable (dimmed) whenever Solve cannot be used here
 * (actions.solveUnavailable: signed out, view only, off for this board or the
 * organization's keys), and its tooltip and description say why. This flyout
 * closes on any change of tool or selection: what it offers depends on them.
 * Also mounts the empty-board hint (emptyhint.ts).
 */
import type { App } from '../app';
import { bindingsOf } from '../core/keymap';
import { VIEW_TOOLS } from '../core/store';
import type { ToolId } from '../core/types';
import { solveBlockedTip } from '../solve/availability';
import { isPenStroke } from '../solve/handwriting';
import { SOLVE_AVAILABILITY_EVENT, SOLVE_SIGN_IN_NOTE, solveAvailable } from '../solve/settings';
import { AI_TOOLS_LABEL, aiToolEntries, clickArmsSolve, type AiEntryId, type AiToolsState } from './aitools';
import { formatKeys, h } from './dom';
import { mountEmptyHint } from './emptyhint';
import { icon, type IconName } from './icons';
import { TOOL_LABELS } from './shortcutlist';
import { iconButton, setButtonIcon, setCommandTip, type TipPos } from './widgets';

interface Group {
  readonly kind: 'tools';
  readonly label: string;
  readonly tools: readonly ToolId[];
  last: ToolId;
  readonly button: HTMLButtonElement;
}

interface AiOwner {
  readonly kind: 'ai';
  readonly label: string;
  readonly button: HTMLButtonElement;
}

/** What a flyout belongs to. */
type Owner = Group | AiOwner;

const narrow = window.matchMedia('(max-width: 639.98px)');

let noteSeq = 0;

export function mountToolbar(app: App, root: HTMLElement): void {
  const { store, actions } = app;
  const tipPos = (): TipPos => (narrow.matches ? 'top' : 'bottom');

  const bar = h('div', { class: 'chrome toolbar card', role: 'toolbar', 'aria-label': 'Tools', 'aria-orientation': 'horizontal' });
  const scroller = h('div', { class: 'toolbar-scroll' });
  bar.append(scroller);

  const toolButtons = new Map<ToolId, HTMLButtonElement>();
  const groups: Group[] = [];
  let flyout: { el: HTMLElement; owner: Owner; close: (focusButton: boolean) => void } | null = null;

  /** Why Solve cannot be used now, or null. */
  const solveWhy = (): string | null => (actions.solveUnavailable ? actions.solveUnavailable() : solveAvailable() ? null : SOLVE_SIGN_IN_NOTE);
  const aiState = (): AiToolsState => ({
    tool: store.tool,
    solveReason: solveWhy(),
    handwritingReason: actions.handwritingUnavailable(),
    penStrokesSelected: store.selectedElements().some(isPenStroke),
    signedIn: solveAvailable(),
  });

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
    return btn;
  };

  /** A button with a caret that opens a flyout (aria-haspopup="menu"). */
  const flyoutButton = (iconName: IconName, label: string, className = ''): HTMLButtonElement => {
    const btn = iconButton({ icon: iconName, label, tipPos: tipPos(), className: `has-flyout${className ? ` ${className}` : ''}` });
    btn.append(h('span', { class: 'flyout-caret', 'aria-hidden': 'true' }));
    btn.setAttribute('aria-pressed', 'false');
    btn.setAttribute('aria-haspopup', 'menu');
    btn.setAttribute('aria-expanded', 'false');
    return btn;
  };

  /** Click: `arm`, then toggle the flyout unless `arm` says it did all a click does; ArrowDown / ArrowUp: open it with the focus in it. */
  const wireFlyout = (owner: Owner, arm: () => 'done' | 'open'): void => {
    owner.button.addEventListener('click', () => {
      if (flyout?.owner === owner) {
        flyout.close(false);
        return;
      }
      if (arm() === 'open') openFlyout(owner);
    });
    owner.button.addEventListener('keydown', (e) => {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        e.stopPropagation();
        openFlyout(owner, true);
      }
    });
  };

  const groupButton = (label: string, tools: readonly ToolId[]): HTMLButtonElement => {
    const btn = flyoutButton(tools[0] as IconName, label);
    const group: Group = { kind: 'tools', label, tools, last: tools[0], button: btn };
    groups.push(group);
    wireFlyout(group, () => {
      if (!tools.includes(store.tool)) actions.setTool(group.last);
      return 'open';
    });
    return btn;
  };

  // AI tools: its press arms Solve (aitools.ts clickArmsSolve), so it is the Solve tool's button too.
  // Arming shows the Solve card where the flyout would go, so that press does not open the flyout as well.
  const aiBtn = flyoutButton('solve', AI_TOOLS_LABEL, 'ai-btn');
  toolButtons.set('solve', aiBtn);
  const aiOwner: AiOwner = { kind: 'ai', label: AI_TOOLS_LABEL, button: aiBtn };
  wireFlyout(aiOwner, () => {
    if (!clickArmsSolve(aiState())) return 'open';
    actions.setTool('solve');
    return 'done';
  });
  /** Shows whether Solve can be used now. Not `aria-disabled`: the flyout still opens (and says why). */
  const refreshSolve = (): void => {
    const reason = solveWhy();
    setCommandTip(aiBtn, `${AI_TOOLS_LABEL} — ${TOOL_LABELS.solve}`, 'tool.solve');
    aiBtn.classList.toggle('unavailable', reason !== null);
    if (reason === null) {
      aiBtn.removeAttribute('aria-description');
    } else {
      aiBtn.dataset.tip = `${AI_TOOLS_LABEL} — ${solveBlockedTip(TOOL_LABELS.solve, reason)}`;
      aiBtn.setAttribute('aria-description', reason);
    }
  };
  window.addEventListener(SOLVE_AVAILABILITY_EVENT, refreshSolve);
  // What decides it can change without an event (the key source of another tab): look again when it is about to be read.
  aiBtn.addEventListener('pointerenter', refreshSolve);
  aiBtn.addEventListener('focus', refreshSolve);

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
    toolButton('pen'),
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
    aiBtn,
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

  /** A tool group's flyout: one icon button per tool. */
  const toolItems = (group: Group, close: (focusButton: boolean) => void): HTMLButtonElement[] =>
    group.tools.map((tool) => {
      const item = h(
        'button',
        { type: 'button', class: 'icon-btn', role: 'menuitemradio', tabindex: '-1', 'aria-checked': String(store.tool === tool) },
        icon(tool as IconName),
      );
      item.dataset.tool = tool;
      setCommandTip(item, TOOL_LABELS[tool], `tool.${tool}`, tipPos());
      item.addEventListener('click', () => {
        actions.setTool(tool);
        close(true);
      });
      return item;
    });

  const runAi = (id: AiEntryId): void => {
    if (id === 'solve') actions.setTool('solve');
    else if (id === 'handwriting') actions.handwritingToLatex();
    else actions.openSolveSettings();
  };

  /** The AI tools flyout: labelled rows, styled as the menus; a disabled one has its reason under it. */
  const aiItems = (el: HTMLElement, close: (focusButton: boolean) => void): HTMLButtonElement[] => {
    const notes = new Map<AiEntryId, string>();
    return aiToolEntries(aiState()).map((entry) => {
      const keys = entry.command ? bindingsOf(entry.command)[0] : undefined;
      const off = entry.reason !== null;
      const item = h(
        'button',
        {
          type: 'button',
          class: 'menu-item',
          role: entry.checked === undefined ? 'menuitem' : 'menuitemradio',
          tabindex: '-1',
          // Not `disabled`: it stays reachable with the arrow keys, so its reason is read.
          'aria-disabled': off ? 'true' : undefined,
          'aria-checked': entry.checked === undefined ? undefined : String(entry.checked),
        },
        icon(entry.icon, 18),
        h('span', { class: 'menu-label', text: entry.label }),
        entry.checked === undefined ? null : h('span', { class: 'menu-check', 'aria-hidden': 'true' }, entry.checked ? icon('check', 16) : null),
        keys ? h('span', { class: 'menu-kbd', text: formatKeys(keys) }) : null,
      );
      item.dataset.entry = entry.id;
      el.append(item);
      if (entry.reason !== null) {
        let noteId = entry.sameReasonAs ? notes.get(entry.sameReasonAs) : undefined;
        if (!noteId) {
          noteId = `ai-tools-note-${++noteSeq}`;
          el.append(h('div', { class: 'menu-note', id: noteId, text: entry.reason }));
          notes.set(entry.id, noteId);
        }
        item.setAttribute('aria-describedby', noteId);
      }
      item.addEventListener('click', () => {
        if (off) return;
        close(true);
        runAi(entry.id);
      });
      // Hover moves focus, so hover and keyboard share one highlight (as in the menus).
      item.addEventListener('pointermove', () => {
        if (!off && document.activeElement !== item) item.focus({ preventScroll: true });
      });
      return item;
    });
  };

  function openFlyout(owner: Owner, focusFirst = false): void {
    flyout?.close(false);
    const el = h('div', { class: `flyout card${owner.kind === 'ai' ? ' ai-flyout' : ''}`, role: 'menu', 'aria-label': owner.label });

    const close = (focusButton: boolean): void => {
      if (flyout?.el !== el) return;
      flyout = null;
      el.remove();
      document.removeEventListener('pointerdown', onOutside, true);
      owner.button.setAttribute('aria-expanded', 'false');
      if (focusButton) owner.button.focus({ preventScroll: true });
    };
    const items = owner.kind === 'ai' ? aiItems(el, close) : toolItems(owner, close);
    if (owner.kind === 'tools') el.append(...items);

    const onOutside = (e: PointerEvent): void => {
      if (e.target instanceof Node && (el.contains(e.target) || owner.button.contains(e.target))) return;
      close(false);
    };
    el.addEventListener('keydown', (e) => {
      const cur = items.indexOf(document.activeElement as HTMLButtonElement);
      if (e.key === 'ArrowRight' || e.key === 'ArrowDown') items[(cur + 1) % items.length].focus();
      else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') items[(cur - 1 + items.length) % items.length].focus();
      else if (e.key === 'Home') items[0].focus();
      else if (e.key === 'End') items[items.length - 1].focus();
      else if (e.key === 'Escape' || e.key === 'Tab') close(true);
      else return;
      e.preventDefault();
      e.stopPropagation();
    });

    root.append(el);
    flyout = { el, owner, close };
    owner.button.setAttribute('aria-expanded', 'true');
    positionFlyout();
    document.addEventListener('pointerdown', onOutside, true);
    const checked = items.find((i) => i.getAttribute('aria-checked') === 'true');
    if (focusFirst) (checked ?? items[0]).focus();
  }

  function positionFlyout(): void {
    if (!flyout) return;
    const b = flyout.owner.button.getBoundingClientRect();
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
      for (const item of Array.from(flyout.el.querySelectorAll<HTMLButtonElement>('button[data-tool]'))) {
        item.setAttribute('aria-checked', String(item.dataset.tool === tool));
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
    // A tool group's flyout stays while one of its tools is active; the AI one shows what the tool and the selection allow.
    const owner = flyout?.owner;
    if (owner && (changed.has('tool') || changed.has('selection'))) {
      if (owner.kind === 'ai' || (changed.has('tool') && !owner.tools.includes(store.tool))) flyout?.close(false);
    }
    if (changed.has('tool') || changed.has('mode') || changed.has('access')) sync();
  });
}
