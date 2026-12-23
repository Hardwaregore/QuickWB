/**
 * The Organization part of the Share dialog.
 *
 * For the board's owner: which organization the board is in, and moving it
 * into one of theirs or taking it out again, with a sentence on what that
 * changes. For the owner and the organization's admins, on a board in an
 * organization: exceptions, one member at a time (organization setting / no
 * access / view / edit), which apply at once and are taken back when refused.
 */
import type { OrgRef } from '../../server/protocol';
import type { MemberAccess, OrgPolicy, OrgSummary } from '../../server/protocol-sharing';
import { h } from '../ui/dom';
import { button, field, person, select, setBusy, setButtonLabel, skeleton, textInput, type SelectControl } from '../account/page/kit';
import {
  ACCESS_ORDER,
  accessLabel,
  EXCEPTION_FILTER_FROM,
  exceptionRows,
  filterRows,
  isStale,
  moveLabel,
  moveSentence,
  moveTargets,
  nameOf,
  overrideOf,
  shareErrorText,
  withOverride,
  type ExceptionRow,
} from './share-logic';
import type { Loadable, ShareModel } from './share-model';
import { ask, quiet, section, syncRows } from './share-ui';

/** The value of the "personal board" choice in the organization picker. */
const PERSONAL = '';

export function orgSection(model: ShareModel): HTMLElement {
  const part = section('org', 'Organization');
  const where = h('p', { class: 'sharedlg-where' });
  const move = moveControls(model);
  const exceptions = exceptionsBlock(model);
  part.body.append(where, move.el, exceptions.el);

  const loadDetail = (): void => {
    const org = model.state.org;
    if (!org || model.state.orgDetail.kind !== 'idle') return;
    model.set({ orgDetail: { kind: 'loading' } });
    model.api.orgs.get(org.id).then(
      (value) => {
        if (model.state.org?.id === org.id) model.set({ orgDetail: { kind: 'ready', value } });
      },
      (err: unknown) => {
        if (model.state.org?.id === org.id) model.set({ orgDetail: { kind: 'failed', message: shareErrorText(err, 'load') } });
      },
    );
  };
  exceptions.onRetry(() => {
    model.set({ orgDetail: { kind: 'idle' } });
    loadDetail();
  });

  const paint = (): void => {
    const s = model.state;
    const hasOrgs = s.orgs.kind === 'ready' && s.orgs.value.some((o) => o.status === 'active');
    // Only managers get this part: on an organization's board that is the owner or one of its admins, who may all set exceptions.
    const showExceptions = s.org !== null;
    const showMove = model.isOwner && (s.org !== null || hasOrgs || s.orgs.kind === 'failed');
    part.el.hidden = !showMove && !showExceptions;
    where.replaceChildren(...whereText(s.org, model.isOwner ? null : nameOf(s.owner)));
    move.el.hidden = !showMove;
    exceptions.el.hidden = !showExceptions;
    loadDetail();
  };
  model.on(paint);
  paint();
  return part.el;
}

function whereText(org: OrgRef | null, ownerName: string | null): (Node | string)[] {
  if (!org) return ['This is a personal board.'];
  return ['This board is in ', h('strong', { text: org.name }), ownerName ? `. It belongs to ${ownerName}.` : '.'];
}

/** The picker (when there is more than one place to go), the sentence on what changes, and the button. */
function moveControls(model: ShareModel): { el: HTMLElement } {
  const pickerHost = h('div', { class: 'sharedlg-move-picker' });
  const sentence = quiet('', 'sharedlg-move-sentence');
  sentence.id = `sharedlg-move-sentence-${model.boardId}`;
  const go = button({ label: 'Move' });
  go.classList.add('sharedlg-move');
  go.setAttribute('aria-describedby', sentence.id);
  const problem = h('p', { class: 'sharedlg-problem', role: 'alert', hidden: true });
  const loading = h('div', { class: 'sharedlg-move-loading', 'aria-hidden': 'true' }, skeleton({ lines: 1 }));
  const retry = button({ label: 'Try again', small: true });
  const failed = h('p', { class: 'sharedlg-problem sharedlg-orgs-failed', role: 'alert' }, h('span', { text: 'Your organizations could not be loaded. ' }), retry);
  const el = h('div', { class: 'sharedlg-move-block' }, loading, failed, pickerHost, sentence, h('div', { class: 'sharedlg-move-actions' }, go), problem);

  let picker: SelectControl<string> | null = null;
  let pickerKey = '';
  /** The chosen place: an organization's id, or PERSONAL. */
  let chosen: string | null = null;
  const policies = new Map<string, Loadable<OrgPolicy>>();

  const loadOrgs = (): void => {
    model.set({ orgs: { kind: 'loading' } });
    model.api.orgs.list().then(
      (value) => model.set({ orgs: { kind: 'ready', value } }),
      (err: unknown) => model.set({ orgs: { kind: 'failed', message: shareErrorText(err, 'load') } }),
    );
  };
  retry.addEventListener('click', loadOrgs);

  const policyOf = (orgId: string): OrgPolicy | null => {
    const known = policies.get(orgId);
    if (known?.kind === 'ready') return known.value;
    if (!known) {
      policies.set(orgId, { kind: 'loading' });
      model.api.orgs.get(orgId).then(
        (detail) => {
          policies.set(orgId, { kind: 'ready', value: detail.policy });
          paint();
        },
        () => policies.set(orgId, { kind: 'failed', message: '' }),
      );
    }
    return null;
  };

  const targetsNow = (): OrgSummary[] => (model.state.orgs.kind === 'ready' ? moveTargets(model.state.orgs.value, model.state.org, policyOf) : []);

  /**
   * Where the button would move the board: the picker's choice when there is
   * a picker (nothing while it shows where the board is), else the only other place.
   */
  const destination = (): { target: OrgRef | null; stays: boolean } => {
    const current = model.state.org;
    const here = current?.id ?? PERSONAL;
    const targets = targetsNow();
    const options = [...(current ? [PERSONAL] : []), ...targets.map((t) => t.id)];
    // A personal board's picker lists only organizations, the first one chosen; a board in one starts at where it is.
    const pick = picker ? (chosen ?? (current ? here : (targets[0]?.id ?? here))) : (options[0] ?? here);
    if (pick === here) return { target: null, stays: true };
    if (pick === PERSONAL) return { target: null, stays: false };
    const org = targets.find((t) => t.id === pick);
    return org ? { target: { id: org.id, name: org.name }, stays: false } : { target: null, stays: true };
  };

  const paint = (): void => {
    const s = model.state;
    if (model.isOwner && s.orgs.kind === 'idle') loadOrgs();
    loading.hidden = s.orgs.kind !== 'loading';
    failed.hidden = s.orgs.kind !== 'failed';
    const current = s.org;
    const targets = targetsNow();
    const choices = current
      ? [{ value: current.id, label: current.name }, { value: PERSONAL, label: 'Personal board (no organization)' }, ...targets.map((t) => ({ value: t.id, label: t.name }))]
      : [{ value: PERSONAL, label: 'Personal board' }, ...targets.map((t) => ({ value: t.id, label: t.name }))];
    const listed = current ? choices : choices.slice(1);
    // A picker only when there is more than one place to go.
    const alternatives = choices.length - 1;
    const key = choices.map((c) => `${c.value}:${c.label}`).join('|');
    if (alternatives > 1 && key !== pickerKey) {
      pickerKey = key;
      const value = chosen ?? current?.id ?? targets[0]?.id ?? PERSONAL;
      picker = select<string>({ options: listed, value, name: 'sharedlg-org-target', onChange: (v) => {
        chosen = v;
        problem.hidden = true;
        paint();
      } });
      picker.el.classList.add('sharedlg-org-select');
      // The sentence above says where the board is; the label is for screen readers.
      // On a board in an organization the sentence above says where it is: the label is for screen readers.
      const made = field(picker.el, current ? { label: 'Organization for this board', hideLabel: true } : { label: 'Move it to' });
      if (current) made.el.querySelector('label')?.classList.add('sharedlg-sr');
      pickerHost.replaceChildren(made.el);
    } else if (alternatives <= 1) {
      pickerKey = '';
      picker = null;
      pickerHost.replaceChildren();
    }
    pickerHost.hidden = picker === null;
    const { target, stays } = destination();
    const outside = s.sharing.members.length > 0 || s.sharing.links.length > 0;
    const anywhere = alternatives > 0 && s.orgs.kind !== 'loading';
    go.hidden = !anywhere || stays;
    sentence.hidden = !anywhere || stays;
    if (!stays) {
      if (!go.classList.contains('busy')) setButtonLabel(go, moveLabel(target, current));
      sentence.textContent = moveSentence(target, current, target ? policyOf(target.id) : null, outside);
    }
  };

  go.addEventListener('click', () => {
    const { target, stays } = destination();
    if (stays || go.classList.contains('busy')) return;
    void run(target);
  });

  async function run(target: OrgRef | null): Promise<void> {
    const current = model.state.org;
    if (!target && current) {
      const ok = await ask(model.host, {
        title: `Take this board out of ${current.name}?`,
        message: moveSentence(null, current, null, false),
        confirmLabel: 'Take out',
        danger: true,
      });
      if (!ok) return;
    }
    problem.hidden = true;
    setBusy(go, true, target ? 'Moving…' : 'Taking out…');
    try {
      const meta = await model.api.sharing.setOrg(model.boardId, target?.id ?? null);
      setBusy(go, false);
      chosen = null;
      pickerKey = '';
      // A new organization: its exceptions and outside-sharing rule come with the new sharing state.
      model.set({ org: meta.org, orgDetail: { kind: 'idle' } });
      await model.reload();
      model.say(meta.org ? `Moved to ${meta.org.name}.` : `Taken out of ${current?.name ?? 'the organization'}. It is a personal board again.`, 'ok');
      model.changed();
      go.focus({ preventScroll: true });
      if (go.hidden) (el.closest('section')?.querySelector<HTMLElement>('.sharedlg-heading'))?.focus({ preventScroll: true });
    } catch (err) {
      setBusy(go, false);
      problem.textContent = shareErrorText(err, 'move');
      problem.hidden = false;
      if (isStale(err)) void model.reload();
    }
  }

  model.on(paint);
  paint();
  return { el };
}

interface ExceptionRowEl {
  readonly el: HTMLElement;
  readonly access: SelectControl<MemberAccess>;
  readonly who: HTMLElement;
  key: string;
}

/** Per-member exceptions for the organization's members. */
function exceptionsBlock(model: ShareModel): { el: HTMLElement; onRetry(fn: () => void): void } {
  const title = h('h4', { class: 'sharedlg-subheading', text: 'Exceptions' });
  const intro = quiet('', 'sharedlg-exceptions-note');
  const query = textInput({ type: 'search', name: 'sharedlg-exception-filter', autocomplete: 'off', placeholder: 'Find a member', enterkeyhint: 'search' });
  const filter = field(query, { label: 'Find a member', hideLabel: true });
  filter.el.classList.add('sharedlg-filter');
  filter.el.querySelector('label')?.classList.add('sharedlg-sr');
  const list = h('ul', { class: 'sharedlg-list sharedlg-exceptions-list', 'aria-label': 'Exceptions for organization members' });
  const empty = quiet('', 'sharedlg-empty');
  const loading = h('div', { 'aria-hidden': 'true' }, skeleton({ rows: 2 }));
  const retry = button({ label: 'Try again', small: true });
  const failed = h('p', { class: 'sharedlg-problem', role: 'alert' }, h('span', { class: 'sharedlg-failed-text' }), retry);
  const el = h('div', { class: 'sharedlg-exceptions' }, title, intro, filter.el, loading, failed, list, empty);
  const rows = new Map<string, ExceptionRowEl>();
  let all: ExceptionRow[] = [];

  const rowOf = (userId: string): ExceptionRow | undefined => all.find((r) => r.user.id === userId);

  const makeRow = (userId: string): ExceptionRowEl => {
    const access = select<MemberAccess>({ options: ACCESS_ORDER.map((a) => ({ value: a, label: accessLabel(a, 'edit') })), name: 'sharedlg-exception' });
    access.el.classList.add('sharedlg-access-select');
    const who = h('span', { class: 'sharedlg-who' });
    const el = h('li', { class: 'sharedlg-row sharedlg-exception-row', dataset: { userId } }, h('div', { class: 'sharedlg-row-main' }, who), h('div', { class: 'sharedlg-row-end' }, access.el));
    const row: ExceptionRowEl = { el, access, who, key: '' };
    access.input.addEventListener('change', () => void change(userId, row));
    return row;
  };

  const updateRow = (row: ExceptionRowEl, userId: string): void => {
    const r = rowOf(userId);
    if (!r) return;
    const key = `${r.user.username}|${r.user.displayName}|${r.user.avatar}|${r.fallback}`;
    if (row.key !== key) {
      row.key = key;
      row.who.replaceChildren(person(r.user, { url: model.api.avatarUrl(r.user) }));
      const def = row.access.input.querySelector<HTMLOptionElement>('option[value="default"]');
      if (def) def.textContent = accessLabel('default', r.fallback);
    }
    if (!row.access.input.disabled) row.access.value = r.access;
    row.access.input.setAttribute('aria-label', `${nameOf(r.user)}’s access to this board`);
    row.el.classList.toggle('changed', r.access !== 'default');
  };

  async function change(userId: string, row: ExceptionRowEl): Promise<void> {
    const r = rowOf(userId);
    if (!r) return;
    const next = row.access.value;
    const before = overrideOf(model.state.sharing, userId);
    if (next === before) return;
    model.set({ sharing: withOverride(model.state.sharing, r.user, next) });
    row.access.input.disabled = true;
    try {
      await model.api.sharing.setAccess(model.boardId, userId, next);
      row.access.input.disabled = false;
      model.say(next === 'default' ? `${nameOf(r.user)} follows the organization’s setting again.` : `${nameOf(r.user)}: ${accessLabel(next, r.fallback).toLowerCase()} on this board.`, 'ok');
      model.changed();
    } catch (err) {
      row.access.input.disabled = false;
      model.set({ sharing: withOverride(model.state.sharing, r.user, before) });
      row.access.value = before;
      model.say(shareErrorText(err, 'access'), 'problem');
      if (isStale(err)) void model.reload();
    }
  }

  const paint = (): void => {
    const s = model.state;
    const orgName = s.org?.name ?? 'the organization';
    title.textContent = `Exceptions for members of ${orgName}`;
    intro.textContent = `Default is the access ${orgName} gives each member. Choose something else to give someone more or less on this board. Its admins and the board’s owner can always edit, and someone also added by name gets the higher of the two.`;
    loading.hidden = s.orgDetail.kind !== 'loading' && s.orgDetail.kind !== 'idle';
    failed.hidden = s.orgDetail.kind !== 'failed';
    if (s.orgDetail.kind === 'failed') {
      const text = failed.querySelector('.sharedlg-failed-text');
      if (text) text.textContent = `The members of ${orgName} could not be loaded. `;
    }
    if (s.orgDetail.kind !== 'ready') {
      filter.el.hidden = true;
      list.hidden = true;
      empty.hidden = true;
      return;
    }
    all = exceptionRows(s.orgDetail.value, s.sharing, s.owner.id);
    filter.el.hidden = all.length < EXCEPTION_FILTER_FROM;
    const shown = filter.el.hidden ? all : filterRows(all, query.value);
    syncRows(list, rows, shown.map((r) => r.user.id), makeRow, updateRow);
    list.hidden = shown.length === 0;
    empty.hidden = shown.length > 0;
    empty.textContent = all.length === 0 ? `There is no one else in ${orgName} to set an exception for.` : `No member matches “${query.value.trim()}”.`;
  };
  query.addEventListener('input', paint);
  model.on(paint);
  paint();
  return {
    el,
    onRetry(fn) {
      retry.addEventListener('click', fn);
    },
  };
}
