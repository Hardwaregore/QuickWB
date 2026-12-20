/**
 * The parts every section of the account page is built from (sections/*.ts):
 * headers, cards, fields, switches, buttons, rows with a menu, badges, meters,
 * statuses, empty / loading / failed states, the confirm dialog, the copy
 * field, the number-with-unit input and tabs. Styles are in kit.css and use
 * the tokens of styles.css; class names start with `acct-`.
 *
 * Everything is built with h(), is labelled for screen readers, works with the
 * keyboard and has 44 px targets on touch screens. A section should not need
 * CSS of its own for ordinary settings; when it does, it adds its own file and
 * leaves kit.css alone.
 *
 * Menus and dialogs are appended to the root given to setKitRoot() (the page
 * shell calls it), so sections never pass a root around.
 */
import './kit.css';
import { avatar, displayNameOf, type AvatarUser } from '../../ui/avatar';
import { openModal, type ModalHandle } from '../../ui/dialogs';
import { clear, h } from '../../ui/dom';
import { icon, type IconName } from '../../ui/icons';
import { iconButton, openMenu, type MenuEntry, type MenuHandle } from '../../ui/widgets';
import { errorText } from '../api';
import { parseUnitValue, pickUnit, unitText, type Unit, type UnitValue } from './format';

type Child = Node | string | null | undefined | false;
type Text = string | Node;

let popupRoot: HTMLElement | null = null;

/** Where menus and dialogs go (the #ui layer). Called once by the page shell. */
export function setKitRoot(root: HTMLElement): void {
  popupRoot = root;
}

function rootEl(): HTMLElement {
  return popupRoot ?? document.getElementById('ui') ?? document.body;
}

let seq = 0;
/** A document-unique id. */
export function uid(prefix: string): string {
  return `acct-${prefix}-${++seq}`;
}

// ------------------------------------------------------------------ layout

export interface SectionHeaderOptions {
  readonly title: string;
  /** One or two plain sentences on what the section is for. */
  readonly description?: Text;
  /** Buttons at the end of the header (the section's main action). */
  readonly actions?: readonly HTMLElement[];
  /** A link back up, for a page below the section's first one (an organization inside Organizations). */
  readonly back?: { readonly label: string; onClick(): void };
}

/**
 * The top of a section: its title (the h2 the page moves focus to when the
 * section opens) and a description. Every section starts with one.
 */
export function sectionHeader(o: SectionHeaderOptions): HTMLElement {
  const title = h('h2', { class: 'acct-title', tabindex: '-1', dataset: { acctTitle: '' }, text: o.title });
  const back = o.back
    ? h('button', { type: 'button', class: 'acct-up', onclick: () => o.back?.onClick() }, icon('chevron-left', 16), h('span', { text: o.back.label }))
    : null;
  return h(
    'header',
    { class: 'acct-head' },
    back,
    h(
      'div',
      { class: 'acct-head-row' },
      h('div', { class: 'acct-head-text' }, title, o.description ? h('p', { class: 'acct-lead' }, o.description) : null),
      o.actions?.length ? h('div', { class: 'acct-head-actions' }, ...o.actions) : null,
    ),
  );
}

export interface CardOptions {
  readonly title?: string;
  readonly description?: Text;
  /** Buttons at the end of the card's header. */
  readonly actions?: readonly HTMLElement[];
  /** 'danger' draws the card as a place for things that cannot be undone. */
  readonly tone?: 'danger';
  /** No padding around the content: for a list() whose rows reach the card's edges. */
  readonly flush?: boolean;
  readonly className?: string;
}

/**
 * A group of settings that belong together: a quiet bordered surface with an
 * optional title, description and header actions. One topic per card.
 */
export function card(o: CardOptions, ...children: Child[]): HTMLElement {
  const actions = o.actions?.length ? h('div', { class: 'acct-card-actions' }, ...o.actions) : null;
  const head =
    o.title || o.description || actions
      ? h(
          'div',
          { class: 'acct-card-head' },
          h(
            'div',
            { class: 'acct-card-heading' },
            o.title ? h('h3', { class: 'acct-card-title', text: o.title }) : null,
            o.description ? h('p', { class: 'acct-card-desc' }, o.description) : null,
          ),
          actions,
        )
      : null;
  const classes = ['acct-card', 'qwb-acct-section', o.tone === 'danger' ? 'danger' : '', o.flush ? 'flush' : '', o.className ?? ''];
  return h('div', { class: classes.filter(Boolean).join(' ') }, head, h('div', { class: 'acct-card-body' }, ...children));
}

/** The last row of a card or form: a status on the left, buttons on the right. */
export function cardFooter(...children: Child[]): HTMLElement {
  return h('div', { class: 'acct-card-foot' }, ...children);
}

/** A paragraph of secondary text (how something works, what a choice means). */
export function note(...children: Child[]): HTMLParagraphElement {
  return h('p', { class: 'acct-note' }, ...children);
}

/** A link that leaves QuickWB: opens in a new tab. */
export function externalLink(text: string, href: string): HTMLAnchorElement {
  return h('a', { class: 'acct-link', href, target: '_blank', rel: 'noopener noreferrer', text });
}

/** Read-only facts as "label: value" lines (username, member since). */
export function facts(items: readonly { readonly label: string; readonly value: Text }[]): HTMLElement {
  return h(
    'dl',
    { class: 'acct-facts' },
    ...items.map((item) => h('div', { class: 'acct-fact' }, h('dt', { text: item.label }), h('dd', null, item.value))),
  );
}

// ------------------------------------------------------------------ fields

export interface FieldOptions {
  readonly label: Text;
  /** Help under the control. */
  readonly hint?: Text;
  /** Adds "(optional)" to the label. */
  readonly optional?: boolean;
  /** Keep the label for screen readers only (the card's title already says it). */
  readonly hideLabel?: boolean;
  /** For a short value (a password, a number, a name): the control stops at a comfortable width however wide the card is. */
  readonly narrow?: boolean;
}

export interface Field {
  readonly el: HTMLElement;
  /** The element the label names. */
  readonly control: HTMLElement;
  /** Show an error under the control ('' removes it). Read out when it appears. */
  setError(message: string): void;
  setHint(hint: Text): void;
}

function labelTarget(control: HTMLElement): HTMLElement {
  return control.matches('input, select, textarea') ? control : (control.querySelector<HTMLElement>('input, select, textarea') ?? control);
}

/**
 * A control with its label, a hint and room for an error. `control` is the
 * input itself or a wrapper around one (select(), revealInput(), numberUnit().el):
 * the label, the hint and the error are tied to the input inside.
 */
export function field(control: HTMLElement, o: FieldOptions): Field {
  const target = labelTarget(control);
  if (!target.id) target.id = uid('field');
  const hint = h('p', { class: 'acct-hint', id: `${target.id}-hint`, hidden: o.hint === undefined }, o.hint ?? null);
  const error = h('p', { class: 'acct-error', id: `${target.id}-error`, role: 'alert', hidden: true });
  const describe = (): void => {
    const ids = [hint.hidden ? '' : hint.id, error.hidden ? '' : error.id].filter(Boolean).join(' ');
    if (ids) target.setAttribute('aria-describedby', ids);
    else target.removeAttribute('aria-describedby');
  };
  describe();
  const label = h(
    'label',
    { class: `acct-label${o.hideLabel ? ' qwb-sr' : ''}`, for: target.id },
    o.label,
    o.optional ? h('span', { class: 'acct-optional', text: ' (optional)' }) : null,
  );
  return {
    el: h('div', { class: `acct-field${o.narrow ? ' narrow' : ''}` }, label, control, hint, error),
    control: target,
    setError(message) {
      error.textContent = message;
      error.hidden = message === '';
      if (message === '') target.removeAttribute('aria-invalid');
      else target.setAttribute('aria-invalid', 'true');
      describe();
    },
    setHint(next) {
      hint.replaceChildren(next);
      hint.hidden = false;
      describe();
    },
  };
}

/** Fields side by side where there is room, stacked on a phone. */
export function fieldRow(...fields: Child[]): HTMLElement {
  return h('div', { class: 'acct-field-row' }, ...fields);
}

/** A one-line text input. `attrs` are the usual attributes (type, name, autocomplete, maxlength, placeholder). */
export function textInput(attrs: Record<string, unknown> = {}): HTMLInputElement {
  const { class: extra, ...rest } = attrs;
  return h('input', { type: 'text', autocapitalize: 'off', autocorrect: 'off', spellcheck: 'false', ...rest, class: `acct-input${extra ? ` ${String(extra)}` : ''}` });
}

/** A text input of several lines. */
export function textArea(attrs: Record<string, unknown> = {}): HTMLTextAreaElement {
  const { class: extra, ...rest } = attrs;
  return h('textarea', { rows: '4', ...rest, class: `acct-input acct-textarea${extra ? ` ${String(extra)}` : ''}` });
}

/**
 * Wraps a password-type input with a Show / Hide button. `what` names the
 * value for screen readers: "Show API key".
 */
export function revealInput(input: HTMLInputElement, what: string): HTMLElement {
  if (!input.id) input.id = uid('secret');
  const toggle = h('button', { type: 'button', class: 'acct-reveal-btn', 'aria-controls': input.id });
  const set = (shown: boolean): void => {
    input.type = shown ? 'text' : 'password';
    toggle.textContent = shown ? 'Hide' : 'Show';
    toggle.setAttribute('aria-label', `${shown ? 'Hide' : 'Show'} ${what}`);
  };
  set(false);
  // Keep the caret where it is.
  toggle.addEventListener('mousedown', (e) => e.preventDefault());
  toggle.addEventListener('click', () => set(input.type === 'password'));
  return h('div', { class: 'acct-reveal' }, input, toggle);
}

export interface SelectOptions<T extends string> {
  readonly options: readonly { readonly value: T; readonly label: string }[];
  readonly value?: T;
  readonly name?: string;
  onChange?(value: T): void;
}

export interface SelectControl<T extends string> {
  /** Give this to field(). */
  readonly el: HTMLElement;
  readonly input: HTMLSelectElement;
  value: T;
}

/** A native select (the platform's own picker on phones) drawn like the other inputs. */
export function select<T extends string>(o: SelectOptions<T>): SelectControl<T> {
  const input = h('select', { class: 'acct-input acct-select-input', name: o.name }, ...o.options.map((opt) => h('option', { value: opt.value, text: opt.label })));
  if (o.value !== undefined) input.value = o.value;
  if (input.selectedIndex < 0) input.selectedIndex = 0;
  input.addEventListener('change', () => o.onChange?.(input.value as T));
  return {
    el: h('div', { class: 'acct-select' }, input, icon('chevron-down', 16)),
    input,
    get value() {
      return input.value as T;
    },
    set value(next) {
      input.value = next;
    },
  };
}

export interface SwitchOptions {
  readonly label: string;
  readonly hint?: Text;
  readonly checked: boolean;
  readonly disabled?: boolean;
  /** Called after the user flipped it. */
  onChange?(checked: boolean): void;
}

export interface SwitchRow {
  readonly el: HTMLElement;
  readonly button: HTMLButtonElement;
  checked: boolean;
  /** `reason` replaces the hint while the switch cannot be used ("Turned off by your organization."). */
  setDisabled(disabled: boolean, reason?: string): void;
  /** Replace the hint (say what the new state does: "Members can add boards."). Kept under a disabled reason until enabled again. */
  setHint(hint: Text): void;
}

/**
 * An on / off setting that applies at once: the label and hint on the left,
 * the switch on the right. The whole row can be pressed.
 */
export function switchRow(o: SwitchOptions): SwitchRow {
  const id = uid('switch');
  const label = h('span', { class: 'acct-switch-label', id: `${id}-label`, text: o.label });
  const hint = h('span', { class: 'acct-switch-hint', id: `${id}-hint`, hidden: o.hint === undefined }, o.hint ?? null);
  let original = o.hint;
  const button = h(
    'button',
    { type: 'button', class: 'acct-switch', role: 'switch', 'aria-checked': String(o.checked), 'aria-labelledby': label.id, disabled: o.disabled === true },
    h('span', { class: 'acct-switch-track', 'aria-hidden': 'true' }, h('span', { class: 'acct-switch-thumb' })),
  );
  if (o.hint !== undefined) button.setAttribute('aria-describedby', hint.id);
  const set = (checked: boolean): void => button.setAttribute('aria-checked', String(checked));
  button.addEventListener('click', () => {
    const next = button.getAttribute('aria-checked') !== 'true';
    set(next);
    o.onChange?.(next);
  });
  const el = h('div', { class: 'acct-switch-row' }, h('div', { class: 'acct-switch-text' }, label, hint), button);
  // The text is part of the target; links inside a hint still work.
  el.addEventListener('click', (e) => {
    const target = e.target as Element;
    if (!button.contains(target) && !target.closest('a, button')) button.click();
  });
  return {
    el,
    button,
    get checked() {
      return button.getAttribute('aria-checked') === 'true';
    },
    set checked(next) {
      set(next);
    },
    setDisabled(disabled, reason) {
      button.disabled = disabled;
      el.classList.toggle('disabled', disabled);
      const text = disabled && reason ? reason : original;
      hint.replaceChildren(text ?? '');
      hint.hidden = text === undefined;
      if (hint.hidden) button.removeAttribute('aria-describedby');
      else button.setAttribute('aria-describedby', hint.id);
    },
    setHint(next) {
      original = next;
      if (button.disabled && el.classList.contains('disabled')) return;
      hint.replaceChildren(next);
      hint.hidden = false;
      button.setAttribute('aria-describedby', hint.id);
    },
  };
}

export interface SwitchButton {
  readonly el: HTMLButtonElement;
  checked: boolean;
}

/**
 * A switch alone, for the end of a row() where the row already says what it
 * is about (a person in a list: "Let Ada use this key"). `label` is its
 * name for screen readers. Elsewhere use switchRow(), which has a visible label.
 */
export function switchButton(o: { readonly label: string; readonly checked: boolean; readonly disabled?: boolean; onChange?(checked: boolean): void }): SwitchButton {
  const el = h(
    'button',
    { type: 'button', class: 'acct-switch', role: 'switch', 'aria-checked': String(o.checked), 'aria-label': o.label, disabled: o.disabled === true },
    h('span', { class: 'acct-switch-track', 'aria-hidden': 'true' }, h('span', { class: 'acct-switch-thumb' })),
  );
  el.addEventListener('click', () => {
    const next = el.getAttribute('aria-checked') !== 'true';
    el.setAttribute('aria-checked', String(next));
    o.onChange?.(next);
  });
  return {
    el,
    get checked() {
      return el.getAttribute('aria-checked') === 'true';
    },
    set checked(next) {
      el.setAttribute('aria-checked', String(next));
    },
  };
}

/** Arrow keys, Home and End move through the `selector` children of `group` and press them. */
function rove(group: HTMLElement, selector: string): void {
  group.addEventListener('keydown', (e) => {
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    const all = Array.from(group.querySelectorAll<HTMLButtonElement>(selector)).filter((b) => !b.disabled);
    const cur = all.indexOf(document.activeElement as HTMLButtonElement);
    if (cur < 0) return;
    let next: number;
    if (e.key === 'ArrowRight' || e.key === 'ArrowDown') next = (cur + 1) % all.length;
    else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') next = (cur - 1 + all.length) % all.length;
    else if (e.key === 'Home') next = 0;
    else if (e.key === 'End') next = all.length - 1;
    else return;
    e.preventDefault();
    e.stopPropagation();
    all[next]!.focus();
    all[next]!.click();
  });
}

export interface SegmentedOptions<T extends string> {
  /** Names the group for screen readers. */
  readonly label: string;
  readonly options: readonly { readonly value: T; readonly label: string; readonly icon?: IconName }[];
  readonly value: T;
  onChange?(value: T): void;
}

export interface Segmented<T extends string> {
  readonly el: HTMLElement;
  value: T;
}

/** One choice out of two to four short ones, all visible (a role: viewer / editor). More than that: select(). */
export function segmented<T extends string>(o: SegmentedOptions<T>): Segmented<T> {
  let value = o.value;
  const buttons = o.options.map((opt) =>
    h(
      'button',
      { type: 'button', class: 'seg-btn acct-seg-btn', role: 'radio', dataset: { value: opt.value } },
      opt.icon ? icon(opt.icon, 16) : null,
      h('span', { text: opt.label }),
    ),
  );
  const paint = (): void => {
    for (const b of buttons) {
      const on = b.dataset.value === value;
      b.classList.toggle('on', on);
      b.setAttribute('aria-checked', String(on));
      b.tabIndex = on ? 0 : -1;
    }
  };
  buttons.forEach((b) =>
    b.addEventListener('click', () => {
      const next = b.dataset.value as T;
      if (next === value) return;
      value = next;
      paint();
      o.onChange?.(value);
    }),
  );
  const el = h('div', { class: 'seg acct-seg', role: 'radiogroup', 'aria-label': o.label }, ...buttons);
  rove(el, '[role="radio"]');
  paint();
  return {
    el,
    get value() {
      return value;
    },
    set value(next) {
      value = next;
      paint();
    },
  };
}

// ------------------------------------------------------------------ buttons

/** 'quiet' has no border until hovered (secondary actions); 'quiet-danger' is the same in the danger colour. */
export type ButtonKind = 'default' | 'primary' | 'quiet' | 'danger' | 'quiet-danger';

export interface ButtonOptions {
  readonly label: string;
  readonly kind?: ButtonKind;
  readonly icon?: IconName;
  readonly type?: 'button' | 'submit';
  readonly disabled?: boolean;
  readonly small?: boolean;
  onClick?(e: MouseEvent): void;
}

const KIND_CLASS: Record<ButtonKind, string> = {
  default: '',
  primary: ' primary',
  quiet: ' quiet',
  danger: ' danger',
  'quiet-danger': ' quiet quiet-danger',
};

/** A text button. One 'primary' per card at most; 'danger' only for the step that really destroys something. */
export function button(o: ButtonOptions): HTMLButtonElement {
  const btn = h(
    'button',
    { type: o.type ?? 'button', class: `btn acct-btn${KIND_CLASS[o.kind ?? 'default']}${o.small ? ' small' : ''}`, disabled: o.disabled === true },
    o.icon ? icon(o.icon, 18) : null,
    h('span', { class: 'acct-btn-label', text: o.label }),
  );
  if (o.onClick) btn.addEventListener('click', o.onClick);
  return btn;
}

/** Change a button's text (keeps its icon). */
export function setButtonLabel(btn: HTMLButtonElement, label: string): void {
  const span = btn.querySelector('.acct-btn-label');
  if (span) span.textContent = label;
}

/**
 * The busy state of a button while its request runs: a spinner, not
 * pressable, announced as busy. `label` is shown meanwhile ("Saving…").
 */
export function setBusy(btn: HTMLButtonElement, busy: boolean, label?: string): void {
  const span = btn.querySelector('.acct-btn-label');
  if (busy === btn.classList.contains('busy')) return;
  btn.classList.toggle('busy', busy);
  if (busy) {
    btn.dataset.idleDisabled = String(btn.disabled);
    btn.disabled = true;
    btn.setAttribute('aria-busy', 'true');
    if (label && span) {
      btn.dataset.idleLabel = span.textContent ?? '';
      span.textContent = label;
    }
  } else {
    btn.disabled = btn.dataset.idleDisabled === 'true';
    btn.removeAttribute('aria-busy');
    if (span && btn.dataset.idleLabel !== undefined) span.textContent = btn.dataset.idleLabel;
    delete btn.dataset.idleDisabled;
    delete btn.dataset.idleLabel;
  }
}

/** Runs `work` with the button busy; a second press meanwhile does nothing. */
export async function whileBusy<T>(btn: HTMLButtonElement, work: () => Promise<T>, label?: string): Promise<T> {
  setBusy(btn, true, label);
  try {
    return await work();
  } finally {
    setBusy(btn, false);
  }
}

// ------------------------------------------------------------------ lists

/** A list of row()s. Put it in a card({ flush: true }). `label` names it for screen readers. */
export function list(o: { readonly label: string }, ...rows: Child[]): HTMLUListElement {
  return h('ul', { class: 'acct-list', 'aria-label': o.label }, ...rows);
}

export interface RowOptions {
  /** An icon before the text. */
  readonly leading?: Node;
  /** What it is called. For a person, pass person(user) here: picture, name and username in one. */
  readonly title: Text;
  readonly subtitle?: Text;
  /** Short facts ("Editor", "Used 3 days ago"): columns on a wide screen, a line under the text on a phone. */
  readonly meta?: readonly Text[];
  /** A badge, a button or a select at the end of the row. */
  readonly trailing?: Node;
  /** The row's "more" menu. `entries` is asked each time it opens; `label` names the button ("Actions for Ada"). */
  readonly menu?: { readonly label: string; entries(): readonly MenuEntry[] };
  /** Makes the title a button that opens the row's own page. */
  onOpen?(): void;
  /** The title is a sentence (an activity log): it wraps instead of being cut off. */
  readonly wrap?: boolean;
}

/**
 * One thing in a list (a member, a token, a device): what it is on the left,
 * facts and actions on the right. More than one action goes into `menu`, a
 * "more" button that is always visible, so it also works without hover.
 */
export function row(o: RowOptions): HTMLLIElement {
  const title = o.onOpen
    ? h('button', { type: 'button', class: 'acct-row-title acct-row-open', onclick: () => o.onOpen?.() }, o.title)
    : h('span', { class: 'acct-row-title' }, o.title);
  let more: HTMLButtonElement | null = null;
  if (o.menu) {
    const menu = o.menu;
    let open: MenuHandle | null = null;
    const btn = iconButton({ icon: 'more', label: menu.label, tipPos: 'left', className: 'acct-row-more' });
    btn.setAttribute('aria-haspopup', 'menu');
    btn.setAttribute('aria-expanded', 'false');
    btn.addEventListener('click', () => {
      if (open) return open.close(false);
      const box = btn.getBoundingClientRect();
      btn.setAttribute('aria-expanded', 'true');
      open = openMenu({
        root: rootEl(),
        entries: menu.entries(),
        label: menu.label,
        // The menu's right edge under the button's; openMenu keeps it on screen.
        x: box.right - 236,
        y: box.bottom + 4,
        ignoreOutside: [btn],
        focusFirst: true,
        returnFocus: btn,
        onClose: () => {
          open = null;
          btn.setAttribute('aria-expanded', 'false');
        },
      });
    });
    more = btn;
  }
  // A row that opens something says so, unless its menu already ends it.
  const chevron = o.onOpen && !more ? h('span', { class: 'acct-row-chev', 'aria-hidden': 'true' }, icon('chevron-right', 16)) : null;
  return h(
    'li',
    { class: `acct-row${o.onOpen ? ' opens' : ''}${o.wrap ? ' wraps' : ''}` },
    o.leading ? h('span', { class: 'acct-row-lead' }, o.leading) : null,
    h(
      'div',
      { class: 'acct-row-body' },
      h('div', { class: 'acct-row-main' }, title, o.subtitle ? h('span', { class: 'acct-row-sub' }, o.subtitle) : null),
      o.meta?.length ? h('div', { class: 'acct-row-meta' }, ...o.meta.map((m) => h('span', { class: 'acct-row-fact' }, m))) : null,
    ),
    o.trailing || more || chevron ? h('div', { class: 'acct-row-end' }, o.trailing ?? null, more, chevron) : null,
  );
}

export type BadgeTone = 'neutral' | 'accent' | 'danger' | 'strong';

/** A word that classifies something: a role, a state ("Admin", "Pending", "This device"). Never a button. */
export function badge(text: string, tone: BadgeTone = 'neutral'): HTMLElement {
  return h('span', { class: 'acct-badge', dataset: { tone }, text });
}

/**
 * A person: their picture, name and username (or `detail` instead of the
 * username). Use it as a row's `title`, or anywhere a person is named.
 * `url` is api.avatarUrl(user).
 */
export function person(user: AvatarUser, o: { readonly url?: string | null; readonly detail?: string; readonly size?: number } = {}): HTMLElement {
  return h(
    'span',
    { class: 'acct-person' },
    avatar(user, { size: o.size ?? 32, url: o.url, decorative: true }),
    h(
      'span',
      { class: 'acct-person-text' },
      h('span', { class: 'acct-person-name', text: displayNameOf(user) }),
      h('span', { class: 'acct-person-sub', text: o.detail ?? `@${user.username}` }),
    ),
  );
}

// ------------------------------------------------------------------ status

export interface MeterOptions {
  /** What is measured, for screen readers ("Storage used"). */
  readonly label: string;
  readonly value: number;
  readonly max: number;
  /** The value in words ("182 MB of 2 GB"). */
  readonly text?: string;
}

export interface Meter {
  readonly el: HTMLElement;
  set(value: number, max: number, text?: string): void;
}

/** How much of a limit is used. Turns to the danger colour from 85%. */
export function meter(o: MeterOptions): Meter {
  const fill = h('div', { class: 'acct-meter-fill' });
  const el = h('div', { class: 'acct-meter', role: 'meter', 'aria-label': o.label, 'aria-valuemin': '0' }, fill);
  const set = (value: number, max: number, text?: string): void => {
    const top = max > 0 ? max : 1;
    const now = Math.min(top, Math.max(0, value));
    const ratio = now / top;
    el.setAttribute('aria-valuemax', String(top));
    el.setAttribute('aria-valuenow', String(now));
    if (text) el.setAttribute('aria-valuetext', text);
    else el.removeAttribute('aria-valuetext');
    el.dataset.level = ratio >= 1 ? 'full' : ratio >= 0.85 ? 'near' : 'ok';
    // Something stored always shows, however little.
    fill.style.width = now > 0 ? `max(4px, ${(ratio * 100).toFixed(2)}%)` : '0';
  };
  set(o.value, o.max, o.text);
  return { el, set };
}

export type StatusTone = 'info' | 'ok' | 'problem';

export interface InlineStatus {
  readonly el: HTMLElement;
  /**
   * 'ok' and 'info' fade after a few seconds; a 'problem' stays until the next
   * say(), and so does anything said with `stay` (a result the user must not
   * miss: "Password changed"). '' clears.
   */
  say(text: string, tone?: StatusTone, stay?: boolean): void;
}

/**
 * A line beside a Save button that says what happened ("Saved", "Not saved
 * yet"). Read out politely. `className` adds classes (tests look for some).
 */
export function inlineStatus(className = ''): InlineStatus {
  const text = h('span', { class: 'acct-status-text' });
  const mark = h('span', { class: 'acct-status-mark', 'aria-hidden': 'true' });
  const el = h('span', { class: `acct-status${className ? ` ${className}` : ''}`, role: 'status', 'aria-live': 'polite' }, mark, text);
  let timer: number | undefined;
  return {
    el,
    say(message, tone = 'info', stay = false) {
      window.clearTimeout(timer);
      text.textContent = message;
      el.dataset.tone = tone;
      el.classList.toggle('problem', tone === 'problem');
      mark.replaceChildren(message !== '' && tone === 'ok' ? icon('check', 16) : '');
      if (message !== '' && tone !== 'problem' && !stay) {
        timer = window.setTimeout(() => {
          text.textContent = '';
          mark.replaceChildren();
        }, 4000);
      }
    },
  };
}

export interface EmptyStateOptions {
  readonly icon: IconName;
  /** What is not here ("No access tokens"). */
  readonly title: string;
  /** What it would be for, and how to get one. */
  readonly text?: Text;
  /** The button that makes the first one. */
  readonly action?: HTMLElement;
}

/** What a list shows before it has anything in it: says what belongs here and how to add the first. */
export function emptyState(o: EmptyStateOptions): HTMLElement {
  return h(
    'div',
    { class: 'acct-empty' },
    h('span', { class: 'acct-empty-icon' }, icon(o.icon, 22)),
    h('p', { class: 'acct-empty-title', text: o.title }),
    o.text ? h('p', { class: 'acct-empty-text' }, o.text) : null,
    o.action ? h('div', { class: 'acct-empty-action' }, o.action) : null,
  );
}

/** Something could not be loaded: what, why, and a way to try again. */
export function errorState(o: { readonly title: string; readonly text?: string; onRetry?(): void }): HTMLElement {
  return h(
    'div',
    { class: 'acct-empty acct-failed', role: 'alert' },
    h('span', { class: 'acct-empty-icon' }, icon('warning', 22)),
    h('p', { class: 'acct-empty-title', text: o.title }),
    o.text ? h('p', { class: 'acct-empty-text', text: o.text }) : null,
    o.onRetry ? h('div', { class: 'acct-empty-action' }, button({ label: 'Try again', onClick: () => o.onRetry?.() })) : null,
  );
}

/**
 * Grey bars in the shape of what is loading: `lines` of text, or `rows` of a
 * list (a circle and two lines each). Hidden from screen readers; the element
 * around it should have aria-busy (loader() does that).
 */
export function skeleton(o: { readonly lines?: number; readonly rows?: number } = {}): HTMLElement {
  const widths = ['62%', '100%', '84%', '70%', '92%'];
  const line = (i: number): HTMLElement => h('span', { class: 'acct-skel-line', style: `width:${widths[i % widths.length]}` });
  const rows = Array.from({ length: o.rows ?? 0 }, () =>
    h('div', { class: 'acct-skel-row' }, h('span', { class: 'acct-skel-dot' }), h('div', { class: 'acct-skel-lines' }, line(0), line(3))),
  );
  const lines = Array.from({ length: o.rows ? 0 : (o.lines ?? 3) }, (_, i) => line(i));
  return h('div', { class: 'acct-skeleton', 'aria-hidden': 'true' }, ...rows, ...lines);
}

export interface LoaderOptions<T> {
  load(): Promise<T>;
  /** Builds the content once loaded (the list, or its emptyState()). */
  render(value: T): Node | readonly Node[];
  /** What to show meanwhile (default: three lines). */
  skeleton?(): Node;
  /** Said when loading fails ("Could not load your organizations."). */
  readonly problem?: string;
  /** Every failure is passed here first; true when it was dealt with (ctx.failed: the session ended). */
  failed?(error: unknown): boolean;
}

export interface Loader {
  readonly el: HTMLElement;
  /** Load again (after a change, or to retry). Keeps the old content on screen until the new one is there. */
  reload(): Promise<void>;
}

/**
 * Content that comes from the server: a skeleton while it loads, then
 * render()'s result, or an errorState() with "Try again".
 */
export function loader<T>(o: LoaderOptions<T>): Loader {
  const el = h('div', { class: 'acct-loader', 'aria-busy': 'true' }, o.skeleton?.() ?? skeleton());
  let run = 0;
  const reload = async (): Promise<void> => {
    const mine = ++run;
    el.setAttribute('aria-busy', 'true');
    try {
      const value = await o.load();
      if (mine !== run) return;
      const content = o.render(value);
      el.replaceChildren(...(content instanceof Node ? [content] : content));
    } catch (err) {
      if (mine !== run || o.failed?.(err)) return;
      el.replaceChildren(errorState({ title: o.problem ?? 'Could not load this.', text: errorText(err), onRetry: () => void reload() }));
    } finally {
      if (mine === run) el.setAttribute('aria-busy', 'false');
    }
  };
  void reload();
  return { el, reload };
}

// ------------------------------------------------------------------ dialogs

export interface ConfirmOptions {
  readonly title: string;
  readonly message: Text;
  readonly confirmLabel: string;
  readonly cancelLabel?: string;
  /** The confirm button is drawn as destructive. */
  readonly danger?: boolean;
  /** The user has to type exactly this (a name) before the button works: for things that cannot be undone. */
  readonly typed?: string;
}

/**
 * Asks before something is done. Resolves true when confirmed; Escape, the
 * backdrop and Cancel give false. With `typed`, the name has to be typed first.
 */
export function confirm(o: ConfirmOptions): Promise<boolean> {
  return new Promise((resolve) => {
    let modal: ModalHandle | null = null;
    const finish = (ok: boolean): void => {
      modal?.close();
      resolve(ok);
    };
    const expected = o.typed ?? '';
    const typed = expected === '' ? null : textInput({ autocomplete: 'off', 'data-1p-ignore': 'true', 'data-lpignore': 'true' });
    const matches = (): boolean => !typed || typed.value.trim() === expected;
    const cancel = button({ label: o.cancelLabel ?? 'Cancel', onClick: () => finish(false) });
    const ok = button({ label: o.confirmLabel, kind: o.danger ? 'danger' : 'primary', type: 'submit', disabled: !matches() });
    typed?.addEventListener('input', () => (ok.disabled = !matches()));
    const typedLabel = h('span', null, 'Type ', h('strong', { class: 'acct-typed-word', text: expected }), ' to confirm');
    const form = h(
      'form',
      { class: 'acct-confirm-form', novalidate: true },
      typed ? field(typed, { label: typedLabel }).el : null,
      h('div', { class: 'dialog-actions acct-dialog-actions' }, cancel, ok),
    );
    form.addEventListener('submit', (e) => {
      e.preventDefault();
      if (matches()) finish(true);
    });
    modal = openModal(rootEl(), {
      title: o.title,
      className: 'confirm-dialog acct-confirm',
      onCancel: () => finish(false),
      build: (titleId) => [h('h2', { class: 'dialog-title', id: titleId, text: o.title }), h('p', { class: 'dialog-message' }, o.message), form],
    });
    (typed ?? ok).focus({ preventScroll: true });
  });
}

// ------------------------------------------------------------------ special inputs

/** Puts `text` on the clipboard; also over plain http, where the Clipboard API is missing. */
async function copyText(text: string, input: HTMLInputElement | HTMLElement): Promise<boolean> {
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Refused: try the old way.
  }
  try {
    input.focus({ preventScroll: true });
    selectAll(input);
    return document.execCommand('copy');
  } catch {
    return false;
  }
}

export interface CopyFieldOptions {
  readonly label: string;
  readonly value: string;
  readonly hint?: Text;
}

export interface CopyField {
  readonly el: HTMLElement;
  readonly input: HTMLInputElement;
  set(value: string): void;
}

/**
 * A value to take elsewhere (a link, a token, an address): shown whole in a
 * read-only field with a Copy button that says "Copied" once it worked.
 */
export function copyField(o: CopyFieldOptions): CopyField {
  const input = textInput({ readonly: 'readonly', class: 'acct-copy-input' });
  input.value = o.value;
  input.addEventListener('focus', () => input.select());
  const btn = button({ label: 'Copy', icon: 'copy' });
  btn.classList.add('acct-copy-btn');
  const said = h('span', { class: 'qwb-sr', role: 'status', 'aria-live': 'polite' });
  let timer: number | undefined;
  btn.addEventListener('click', () => {
    void copyText(input.value, input).then((ok) => {
      window.clearTimeout(timer);
      btn.classList.toggle('done', ok);
      setButtonLabel(btn, ok ? 'Copied' : 'Copy');
      btn.querySelector('svg.icon')?.replaceWith(icon(ok ? 'check' : 'copy', 18));
      said.textContent = ok ? 'Copied.' : 'Could not copy. The text is selected: copy it with the keyboard.';
      if (!ok) input.select();
      timer = window.setTimeout(() => {
        btn.classList.remove('done');
        setButtonLabel(btn, 'Copy');
        btn.querySelector('svg.icon')?.replaceWith(icon('copy', 18));
        said.textContent = '';
      }, 2000);
    });
  });
  const made = field(h('div', { class: 'acct-copy' }, input, btn, said), { label: o.label, hint: o.hint });
  return {
    el: made.el,
    input,
    set(value) {
      input.value = value;
    },
  };
}

/** Selects the whole value of an input, or the whole text of any other element (copyBlock's code). */
function selectAll(el: HTMLInputElement | HTMLElement): void {
  if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
    el.select();
    return;
  }
  const range = document.createRange();
  range.selectNodeContents(el);
  const selection = window.getSelection();
  selection?.removeAllRanges();
  selection?.addRange(range);
}

export interface CopyBlockOptions {
  readonly label: string;
  /** Kept exactly as given, line breaks and indentation included. */
  readonly value: string;
  readonly hint?: Text;
}

export interface CopyBlock {
  readonly el: HTMLElement;
  /** The code element (its text is the value). */
  readonly code: HTMLElement;
  set(value: string): void;
}

/**
 * Text of several lines to take elsewhere (a command to run, a settings file
 * to paste): shown whole in monospace, wrapping instead of scrolling, with a
 * Copy button that says "Copied" once it worked. One line that fits a field:
 * copyField(). The button is described by the label, so several blocks on a
 * page are told apart by screen readers.
 */
export function copyBlock(o: CopyBlockOptions): CopyBlock {
  const labelId = uid('code');
  const code = h('pre', { class: 'acct-code-text', tabindex: '0', role: 'region', 'aria-labelledby': labelId, text: o.value });
  const hint = o.hint === undefined ? null : h('p', { class: 'acct-hint', id: `${labelId}-hint` }, o.hint);
  if (hint) code.setAttribute('aria-describedby', hint.id);
  const btn = button({ label: 'Copy', icon: 'copy' });
  btn.classList.add('acct-copy-btn', 'acct-code-copy');
  btn.setAttribute('aria-describedby', labelId);
  const said = h('span', { class: 'qwb-sr', role: 'status', 'aria-live': 'polite' });
  let timer: number | undefined;
  const show = (done: boolean): void => {
    btn.classList.toggle('done', done);
    setButtonLabel(btn, done ? 'Copied' : 'Copy');
    btn.querySelector('svg.icon')?.replaceWith(icon(done ? 'check' : 'copy', 18));
  };
  btn.addEventListener('click', () => {
    void copyText(code.textContent ?? '', code).then((ok) => {
      window.clearTimeout(timer);
      show(ok);
      said.textContent = ok ? 'Copied.' : 'Could not copy. The text is selected: copy it with the keyboard.';
      if (!ok) selectAll(code);
      timer = window.setTimeout(() => {
        show(false);
        said.textContent = '';
      }, 2000);
    });
  });
  return {
    el: h(
      'div',
      { class: 'acct-field acct-code-field' },
      h('div', { class: 'acct-code-head' }, h('span', { class: 'acct-label', id: labelId, text: o.label }), btn),
      h('div', { class: 'acct-code' }, code),
      hint,
      said,
    ),
    code,
    set(value) {
      code.textContent = value;
    },
  };
}

export interface NumberUnitOptions {
  /** In base units (bytes, cents); null = nothing typed. */
  readonly value: number | null;
  /** One unit shows as text beside the number; several give a unit picker. See STORAGE_UNITS and DOLLARS (format.ts). */
  readonly units: readonly Unit[];
  /** Show a single unit before the number ("$") instead of after it. */
  readonly prefix?: boolean;
  /** Said in the empty field ("No limit", "Server default"). */
  readonly placeholder?: string;
  /** In base units. */
  readonly min?: number;
  readonly max?: number;
  /** Names the unit picker for screen readers ("Storage limit unit"). */
  readonly unitLabel?: string;
  /** Called with every valid value, null for an empty field. */
  onChange?(value: number | null): void;
}

export interface NumberUnit {
  /** Give this to field(). */
  readonly el: HTMLElement;
  readonly input: HTMLInputElement;
  /** What is typed: empty, a value in base units, or invalid with a reason to show (field().setError). */
  read(): UnitValue;
  set(value: number | null): void;
}

/**
 * A number with a unit, for money and storage limits: "5" + "GB", "$" + "2.50".
 * Kept in whole base units (bytes, cents). Empty means "no limit" or "the
 * default": say which with `placeholder`.
 */
export function numberUnit(o: NumberUnitOptions): NumberUnit {
  const units = o.units;
  let unit = o.value !== null ? pickUnit(o.value, units) : units[0]!;
  const input = textInput({ inputmode: 'decimal', autocomplete: 'off', class: 'acct-num-input', placeholder: o.placeholder ?? '' });
  const picker =
    units.length > 1
      ? select({ options: units.map((u) => ({ value: u.id, label: u.label })), value: unit.id, onChange: (id) => changeUnit(id) })
      : null;
  if (picker) picker.input.setAttribute('aria-label', o.unitLabel ?? 'Unit');
  const read = (): UnitValue => parseUnitValue(input.value, unit, { min: o.min, max: o.max });
  const report = (): void => {
    const got = read();
    if (got.kind === 'invalid') input.setAttribute('aria-invalid', 'true');
    else input.removeAttribute('aria-invalid');
    if (got.kind !== 'invalid') o.onChange?.(got.kind === 'empty' ? null : got.base);
  };
  function changeUnit(id: string): void {
    unit = units.find((u) => u.id === id) ?? unit;
    report();
  }
  const set = (value: number | null): void => {
    if (value !== null) unit = pickUnit(value, units);
    if (picker) picker.value = unit.id;
    input.value = value === null ? '' : unitText(value, unit);
    input.removeAttribute('aria-invalid');
  };
  set(o.value);
  input.addEventListener('input', report);
  const fixed = picker ? null : h('span', { class: 'acct-num-unit', 'aria-hidden': 'true', text: unit.label });
  const el = h('div', { class: `acct-num${fixed ? (o.prefix ? ' prefixed' : ' suffixed') : ''}` }, o.prefix ? fixed : null, input, o.prefix ? null : fixed, picker?.el ?? null);
  // A fixed unit is not a control: say it with the input's description.
  if (fixed) {
    input.setAttribute('aria-description', unit.label === '$' ? 'In dollars' : `In ${unit.label}`);
  }
  return { el, input, read, set };
}

// ------------------------------------------------------------------ tabs

export interface TabOptions {
  readonly id: string;
  readonly label: string;
  /** Builds the panel the first time the tab is opened. */
  render(): Node | readonly Node[];
}

export interface TabsOptions {
  /** Names the tab list for screen readers. */
  readonly label: string;
  readonly tabs: readonly TabOptions[];
  /** The tab open at first (default: the first). Pass ctx.path[0] to keep the tab in the address. */
  readonly selected?: string;
  /** Called after the user changed the tab (call ctx.setPath([id]) to keep it in the address). */
  onSelect?(id: string): void;
}

export interface Tabs {
  readonly el: HTMLElement;
  readonly selected: string;
  select(id: string): void;
}

/**
 * Views of one section side by side (Members / Keys / Settings). Left and
 * right arrows move between tabs; a panel is built when first shown and kept.
 */
export function tabs(o: TabsOptions): Tabs {
  const base = uid('tabs');
  const built = new Set<string>();
  let selected = o.tabs.some((t) => t.id === o.selected) ? (o.selected as string) : (o.tabs[0]?.id ?? '');
  const buttons = o.tabs.map((t) =>
    h('button', { type: 'button', class: 'acct-tab', role: 'tab', id: `${base}-tab-${t.id}`, 'aria-controls': `${base}-panel-${t.id}`, dataset: { tab: t.id }, text: t.label }),
  );
  const panels = o.tabs.map((t) =>
    h('div', { class: 'acct-tabpanel', role: 'tabpanel', id: `${base}-panel-${t.id}`, 'aria-labelledby': `${base}-tab-${t.id}`, tabindex: '0', hidden: true }),
  );
  const strip = h('div', { class: 'acct-tablist', role: 'tablist', 'aria-label': o.label }, ...buttons);
  const paint = (): void => {
    o.tabs.forEach((t, i) => {
      const on = t.id === selected;
      buttons[i]!.setAttribute('aria-selected', String(on));
      buttons[i]!.tabIndex = on ? 0 : -1;
      panels[i]!.hidden = !on;
      if (on && !built.has(t.id)) {
        built.add(t.id);
        const content = t.render();
        panels[i]!.append(...(content instanceof Node ? [content] : content));
      }
    });
    // Keep the open tab in view when the strip scrolls sideways.
    const at = buttons[o.tabs.findIndex((t) => t.id === selected)];
    if (at && strip.scrollWidth > strip.clientWidth) strip.scrollLeft = at.offsetLeft - (strip.clientWidth - at.offsetWidth) / 2;
  };
  buttons.forEach((b) =>
    b.addEventListener('click', () => {
      const id = b.dataset.tab ?? '';
      if (id === selected) return;
      selected = id;
      paint();
      o.onSelect?.(id);
    }),
  );
  rove(strip, '[role="tab"]');
  paint();
  return {
    el: h('div', { class: 'acct-tabs' }, strip, ...panels),
    get selected() {
      return selected;
    },
    select(id) {
      if (!o.tabs.some((t) => t.id === id)) return;
      selected = id;
      paint();
    },
  };
}

/** Empty an element and put `children` in (h() props cannot do this for an existing element). */
export function fill(el: Element, ...children: Child[]): void {
  clear(el);
  for (const child of children) if (child !== null && child !== undefined && child !== false) el.append(child);
}

// ------------------------------------------------------------------ figures, form dialog
// (Added for the Admin section; general: any overview of counts, any question that needs a value.)

export interface Stat {
  /** What is counted ("Accounts"). */
  readonly label: string;
  /** The figure ("12", "3.4 GB"). */
  readonly value: Text;
  /** A short line under it ("of 20 allowed"). */
  readonly detail?: Text;
  /** 'accent' draws attention to a figure that asks for something (people waiting); 'danger' to a bad one. */
  readonly tone?: 'accent' | 'danger';
}

/**
 * Figures side by side, for an overview (accounts, boards, storage): a label,
 * a large value and an optional line under it. Four across, two on a phone,
 * so give it four or eight. Fill it again with fill(el, ...stats(items).children) or build a
 * new one when the figures change. `label` names the group for screen readers.
 */
export function stats(items: readonly Stat[], o: { readonly label?: string } = {}): HTMLElement {
  return h(
    'dl',
    { class: 'acct-stats', 'aria-label': o.label },
    ...items.map((item) =>
      h(
        'div',
        { class: 'acct-stat', dataset: item.tone ? { tone: item.tone } : {} },
        h('dt', { class: 'acct-stat-label', text: item.label }),
        h('dd', { class: 'acct-stat-value' }, item.value),
        item.detail ? h('dd', { class: 'acct-stat-detail' }, item.detail) : null,
      ),
    ),
  );
}

export interface FormDialogOptions {
  readonly title: string;
  readonly message?: Text;
  /** What is asked: field().el, note(). */
  readonly content: readonly Child[];
  readonly confirmLabel: string;
  /** On the confirm button while submit() runs ("Banning…"). */
  readonly busyLabel?: string;
  readonly cancelLabel?: string;
  /** The confirm button is drawn as destructive. */
  readonly danger?: boolean;
  /** Focused when the dialog opens (default: the first input, else the confirm button). */
  readonly focus?: HTMLElement;
  /**
   * Runs when the form is sent, with the confirm button busy. Return '' to
   * close the dialog, or a sentence to show above the buttons and keep it open
   * (a refused value, the server's answer).
   */
  submit(): Promise<string> | string;
}

/**
 * A dialog that asks for a value or two before something is done (a reason, a
 * limit), does it, and stays open with the server's answer when that is a
 * refusal. Resolves true once submit() succeeded; Escape, the backdrop and
 * Cancel give false. For a plain yes / no use confirm().
 */
export function formDialog(o: FormDialogOptions): Promise<boolean> {
  return new Promise((resolve) => {
    let modal: ModalHandle | null = null;
    let done = false;
    const finish = (ok: boolean): void => {
      if (done) return;
      done = true;
      modal?.close();
      resolve(ok);
    };
    const problem = h('p', { class: 'acct-error', role: 'alert', hidden: true });
    const cancel = button({ label: o.cancelLabel ?? 'Cancel', onClick: () => finish(false) });
    const ok = button({ label: o.confirmLabel, kind: o.danger ? 'danger' : 'primary', type: 'submit' });
    const form = h(
      'form',
      { class: 'acct-confirm-form acct-form-dialog', novalidate: true },
      ...o.content,
      problem,
      h('div', { class: 'dialog-actions acct-dialog-actions' }, cancel, ok),
    );
    form.addEventListener('submit', (e) => {
      e.preventDefault();
      if (ok.classList.contains('busy')) return;
      problem.hidden = true;
      problem.textContent = '';
      setBusy(ok, true, o.busyLabel);
      void Promise.resolve()
        .then(() => o.submit())
        .then(
          (message) => {
            if (done) return;
            setBusy(ok, false);
            if (message === '') return finish(true);
            problem.textContent = message;
            problem.hidden = false;
          },
          (err: unknown) => {
            if (done) return;
            setBusy(ok, false);
            problem.textContent = errorText(err);
            problem.hidden = false;
          },
        );
    });
    modal = openModal(rootEl(), {
      title: o.title,
      className: 'confirm-dialog acct-confirm',
      onCancel: () => finish(false),
      build: (titleId) => {
        const nodes: Node[] = [h('h2', { class: 'dialog-title', id: titleId, text: o.title })];
        if (o.message) nodes.push(h('p', { class: 'dialog-message' }, o.message));
        nodes.push(form);
        return nodes;
      },
    });
    (o.focus ?? form.querySelector<HTMLElement>('input, select, textarea') ?? ok).focus({ preventScroll: true });
  });
}
