/**
 * The "Shared API keys" tab of an organization (#account/organizations/<id>,
 * mounted by the Organizations screen with mountOrgKeys). Wire contract:
 * server/protocol-ai.ts "POOLED KEYS"; client: api.keys.*.
 *
 * Every active member sees what they can still spend here over all keys (the
 * pool), the keys that grant them something, and can share a key of their
 * own. The person who shared a key manages it on a page of its own inside
 * the tab: on / off, name and default limits, replacing the key, each
 * member's switch and limits (saved row by row), and deleting it. An admin
 * of the organization who did not share a key may only delete it.
 *
 * A key is sent once and never comes back (only its last four characters
 * do), and requests made with it go through this server, which counts their
 * cost: the screen says both where a key is typed and above the list.
 *
 * Money and everything else that can be computed without a DOM is in
 * org-keys-model.ts (tested in tests/keysui.test.ts).
 */
import './org-keys.css';
import type { OrgDetail } from '../../../server/protocol-sharing';
import { KEY_LABEL_MAX, type KeyGrant, type PooledKey, type PoolStatus, type SpendLimits } from '../../../server/protocol-ai';
import { avatar, displayNameOf } from '../../ui/avatar';
import { h } from '../../ui/dom';
import { icon } from '../../ui/icons';
import type { MenuEntry } from '../../ui/widgets';
import { ApiFailure, errorText } from '../api';
import { DOLLARS, formatDay } from '../page/format';
import {
  badge,
  button,
  card,
  cardFooter,
  emptyState,
  facts,
  field,
  fieldRow,
  inlineStatus,
  list,
  loader,
  meter,
  note,
  numberUnit,
  person,
  revealInput,
  row,
  segmented,
  setBusy,
  skeleton,
  switchButton,
  switchRow,
  textInput,
  uid,
  type InlineStatus,
} from '../page/kit';
import type { SectionContext } from './index';
import {
  apiKeyProblem,
  centsToMicros,
  draftChanged,
  draftOf,
  FILTER_FROM,
  filterGrants,
  formatMicros,
  grantSummary,
  hintText,
  keyState,
  labelProblem,
  LIMIT_LABELS,
  limitsEqual,
  limitTexts,
  describeLimits,
  poolState,
  poolWindows,
  readDraft,
  readLimits,
  sortGrants,
  sortKeys,
  spentSummary,
  TOOL_LABELS,
  updateDraft,
  WINDOW_LABELS,
  WINDOWS,
  type GrantDraft,
  type LimitErrors,
  type LimitTexts,
} from './org-keys-model';

/** Attributes that keep browsers and password managers from offering to fill or save an API key. */
const SECRET_ATTRS = {
  type: 'password',
  class: 'acct-mono',
  autocomplete: 'off',
  'data-1p-ignore': 'true',
  'data-lpignore': 'true',
  'data-bwignore': 'true',
  'data-form-type': 'other',
  placeholder: 'sk-ant-…',
} as const;

const NEVER_AGAIN = 'After it is saved, nobody can see this key again, you included: only its last four characters are shown.';
const THROUGH_SERVER =
  'Requests made with a shared key go through this server, which counts what each one costs against the limits. A key cannot be read back by anyone once it is saved.';

// ------------------------------------------------------------------ small parts

/** Three money fields (per day / week / month). `required`: all three need an amount; else empty = no limit. */
function limitFields(o: { readonly limits: SpendLimits | null; readonly required: boolean; readonly name: string; onInput(): void }): {
  readonly el: HTMLElement;
  texts(): LimitTexts;
  set(limits: SpendLimits | null): void;
  setTexts(texts: LimitTexts): void;
  showErrors(errors: LimitErrors): boolean;
  focusFirstError(): void;
} {
  const made = WINDOWS.map((w) => {
    const num = numberUnit({ value: null, units: DOLLARS, prefix: true, placeholder: o.required ? '' : 'No limit' });
    num.input.name = `${o.name}-${w}`;
    const f = field(num.el, { label: LIMIT_LABELS[w] });
    num.input.addEventListener('input', () => {
      f.setError('');
      o.onInput();
    });
    return { w, num, f };
  });
  const setTexts = (texts: LimitTexts): void => {
    for (const m of made) {
      m.num.input.value = texts[m.w];
      m.num.input.removeAttribute('aria-invalid');
      m.f.setError('');
    }
  };
  const set = (limits: SpendLimits | null): void => setTexts(limitTexts(limits));
  set(o.limits);
  return {
    el: fieldRow(...made.map((m) => m.f.el)),
    texts: () => ({ day: made[0]!.num.input.value, week: made[1]!.num.input.value, month: made[2]!.num.input.value }),
    set,
    setTexts,
    showErrors(errors) {
      for (const m of made) m.f.setError(errors[m.w] ?? '');
      return Object.keys(errors).length > 0;
    },
    focusFirstError() {
      made.find((m) => m.num.input.getAttribute('aria-invalid') === 'true')?.num.input.focus();
    },
  };
}

/** A group of fields with a heading and an explanation, announced as one group. */
function fieldGroup(legend: string, explain: string, ...children: Node[]): HTMLElement {
  return h('fieldset', { class: 'acct-keys-group' }, h('legend', { class: 'acct-label', text: legend }), h('p', { class: 'acct-hint', text: explain }), ...children);
}

function owned(key: PooledKey): string {
  return key.mine ? 'Shared by you' : `Shared by ${displayNameOf(key.owner)}`;
}

function failText(ctx: SectionContext, err: unknown): string | null {
  return ctx.failed(err) ? null : errorText(err);
}

/** The person who shared the key with their picture, and its last characters. */
function ownerLine(ctx: SectionContext, key: PooledKey): HTMLElement {
  return h(
    'span',
    { class: 'acct-keys-owner' },
    avatar(key.owner, { size: 20, url: ctx.api.avatarUrl(key.owner), decorative: true }),
    h('span', { class: 'acct-keys-owner-name', text: owned(key) }),
    h('span', { class: 'acct-keys-dot', 'aria-hidden': 'true', text: '·' }),
    h('span', { class: 'acct-keys-hint', text: hintText(key.hint) }),
  );
}

// ------------------------------------------------------------------ what you can spend

function poolCard(pool: PoolStatus, keys: readonly PooledKey[]): HTMLElement {
  const state = poolState(pool);
  const tone = state === 'ready' ? badge('Available', 'accent') : state === 'used-up' ? badge('Limit reached', 'danger') : badge('Not available');
  const tools =
    pool.tools.length === 0
      ? note('This organization has turned off every AI tool for you, so its shared keys cannot be used.')
      : h(
          'div',
          { class: 'acct-keys-tools' },
          h('span', { class: 'acct-hint', text: 'AI tools you can use here' }),
          h('span', { class: 'acct-inline' }, ...pool.tools.map((t) => badge(TOOL_LABELS[t]))),
        );
  if (state === 'no-keys') {
    const anyKey = keys.length > 0;
    return card(
      { title: 'What you can spend', actions: [tone], className: 'qwb-keys-pool' },
      emptyState({
        icon: 'key',
        title: anyKey ? 'No shared key covers you' : 'Nothing to spend yet',
        text: anyKey
          ? 'The keys shared here are off, or give you nothing. The person who shared a key decides who can use it and how much.'
          : 'When someone in this organization shares a Claude API key, what you may spend with it shows here.',
      }),
      tools,
    );
  }
  const windows = poolWindows(pool).map((w) =>
    h(
      'div',
      { class: 'acct-keys-window', dataset: { window: w.window } },
      h('p', { class: 'acct-keys-window-label', text: w.label }),
      h('p', { class: 'acct-keys-amount', text: w.headline }),
      w.limitCents !== null && w.limitCents > 0
        ? meter({ label: `Spent in the ${w.label.toLowerCase()}`, value: w.spentMicros, max: centsToMicros(w.limitCents), text: w.detail }).el
        : h('div', { class: 'acct-keys-meter-gap', 'aria-hidden': 'true' }),
      h('p', { class: 'acct-hint', text: w.detail }),
    ),
  );
  return card(
    {
      title: 'What you can spend',
      description: `What is left for you on ${pool.keys === 1 ? 'the one key' : `the ${pool.keys} keys`} that give you something, counted over rolling periods.`,
      actions: [tone],
      className: 'qwb-keys-pool',
    },
    h('div', { class: 'acct-keys-windows' }, h('div', { class: 'acct-keys-windows-grid' }, ...windows)),
    state === 'used-up' ? note('You have used what you may spend for now. It frees up as older requests drop out of the period.') : null,
    tools,
  );
}

// ------------------------------------------------------------------ share a key

interface ShareForm {
  readonly el: HTMLElement;
  open(): void;
  close(): void;
  readonly isOpen: boolean;
  destroy(): void;
}

function shareForm(ctx: SectionContext, orgId: string, done: (key: PooledKey) => void, closed: () => void): ShareForm {
  const DIRTY = 'org-keys-share';
  const label = textInput({ name: 'quickwb-key-label', maxlength: String(KEY_LABEL_MAX), autocomplete: 'off', placeholder: 'Maths club key' });
  const labelField = field(label, { label: 'Name', hint: 'So that members can tell keys apart.', narrow: true });
  const secret = textInput({ ...SECRET_ATTRS, name: 'quickwb-shared-key' });
  const secretField = field(revealInput(secret, 'API key'), { label: 'Claude API key', hint: NEVER_AGAIN });
  const sync = (): void => ctx.dirty(DIRTY, label.value !== '' || secret.value !== '' || Object.values(limits.texts()).some((t) => t !== ''));
  const limits = limitFields({ limits: null, required: true, name: 'quickwb-key-default', onInput: sync });
  label.addEventListener('input', () => {
    labelField.setError('');
    sync();
  });
  secret.addEventListener('input', () => {
    secretField.setError('');
    sync();
  });
  const status = inlineStatus();
  const cancel = button({ label: 'Cancel', kind: 'quiet', onClick: () => close() });
  const submit = button({ label: 'Share key', kind: 'primary', type: 'submit' });
  const titleId = uid('share-title');
  const form = h(
    'form',
    { class: 'acct-form acct-keys-share qwb-share-key-form', novalidate: true, 'aria-labelledby': titleId, hidden: true },
    h('h4', { class: 'acct-keys-share-title', id: titleId, text: 'Share a key' }),
    labelField.el,
    secretField.el,
    fieldGroup(
      'Default limits per person',
      'What each member can spend with this key unless you give them their own limit. All three apply at once; 0 lets nobody use it until you give someone their own limit.',
      limits.el,
    ),
    note('You can change the limits, turn the key off or delete it at any time.'),
    cardFooter(status.el, cancel, submit),
  );
  const reset = (): void => {
    label.value = '';
    secret.value = '';
    secret.type = 'password';
    limits.set(null);
    labelField.setError('');
    secretField.setError('');
    status.say('');
    ctx.dirty(DIRTY, false);
  };
  function close(): void {
    reset();
    form.hidden = true;
    closed();
  }
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    if (submit.classList.contains('busy')) return;
    status.say('');
    const labelBad = labelProblem(label.value);
    const keyBad = apiKeyProblem(secret.value);
    labelField.setError(labelBad);
    secretField.setError(keyBad);
    const read = readLimits(limits.texts(), true);
    const limitsBad = 'errors' in read ? limits.showErrors(read.errors) : limits.showErrors({});
    if (labelBad) return label.focus();
    if (keyBad) return secret.focus();
    if (limitsBad || 'errors' in read) return limits.focusFirstError();
    setBusy(submit, true, 'Sharing…');
    void ctx.api.keys
      .add(orgId, { label: label.value.trim(), apiKey: secret.value.trim(), limits: read.limits })
      .then(
        (key) => {
          close();
          done(key);
        },
        (err: unknown) => {
          const text = failText(ctx, err);
          if (text !== null) status.say(text, 'problem');
        },
      )
      .finally(() => setBusy(submit, false));
  });
  return {
    el: form,
    open() {
      form.hidden = false;
      label.focus();
    },
    close,
    get isOpen() {
      return !form.hidden;
    },
    destroy: reset,
  };
}

// ------------------------------------------------------------------ a member's row on a key's page

interface MemberRow {
  readonly items: readonly HTMLLIElement[];
  readonly grant: KeyGrant;
  show(shown: boolean): void;
}

function memberRow(ctx: SectionContext, orgId: string, key: () => PooledKey, start: KeyGrant, changed: () => void): MemberRow {
  let grant = start;
  const isMe = grant.user.id === ctx.user.id;
  const name = isMe ? 'yourself' : displayNameOf(grant.user);
  const dirtyKey = `org-keys-grant-${grant.user.id}`;
  // One request at a time per member: a switch flipped while limits are saved waits for them.
  let queue: Promise<unknown> = Promise.resolve();
  const status = inlineStatus();
  const editorId = uid('grant');

  const kind = h('span', { class: 'acct-keys-kind' });
  const spent = h('span', { class: 'acct-keys-spent' });
  const paintFacts = (): void => {
    kind.replaceChildren(...(grant.enabled ? [] : [badge('Off', 'danger')]), grant.custom ? badge('Own limits', 'accent') : badge('Key defaults'));
    spent.textContent = `${formatMicros(grant.spent.month)} in 30 days`;
  };
  paintFacts();

  const toggle = switchButton({
    label: isMe ? 'Let yourself use this key' : `Let ${name} use this key`,
    checked: grant.enabled,
    onChange: (on) => {
      status.say('Saving…');
      queue = queue.then(() =>
        ctx.api.keys.setGrant(orgId, key().id, grant.user.id, { enabled: on, limits: grant.custom ? grant.limits : null }).then(
          (next) => {
            grant = next;
            draft = { ...draft, enabled: next.enabled };
            paintFacts();
            status.say('Saved', 'ok');
            changed();
          },
          (err: unknown) => {
            // Back to what the server has.
            toggle.checked = grant.enabled;
            const text = failText(ctx, err);
            if (text !== null) status.say(`Not changed. ${text}`, 'problem');
          },
        ),
      );
    },
  });
  const limitsButton = button({ label: 'Limits', kind: 'quiet', small: true, icon: 'chevron-down' });
  limitsButton.classList.add('acct-keys-expand');
  limitsButton.setAttribute('aria-expanded', 'false');
  limitsButton.setAttribute('aria-controls', editorId);
  limitsButton.setAttribute('aria-label', `Limits for ${isMe ? 'you' : name}`);

  const main = row({
    title: person(grant.user, { url: ctx.api.avatarUrl(grant.user), detail: isMe ? 'You' : undefined }),
    meta: [kind, spent, status.el],
    trailing: h('div', { class: 'acct-keys-member-end' }, limitsButton, toggle.el),
  });
  main.classList.add('acct-keys-member');
  main.dataset.userId = grant.user.id;

  // The editor is built the first time it opens: 200 members do not need 200 forms.
  const editor = h('li', { class: 'acct-keys-editor', id: editorId, hidden: true, dataset: { userId: grant.user.id } });
  let draft: GrantDraft = draftOf(grant);
  let built = false;
  const build = (): void => {
    built = true;
    const defaultsNote = note();
    const own = limitFields({
      limits: null,
      required: false,
      name: `quickwb-grant-${grant.user.id}`,
      onInput: () => {
        const t = own.texts();
        draft = { ...draft, texts: t };
        sync();
      },
    });
    const ownBox = h('div', { class: 'acct-stack' }, own.el, h('p', { class: 'acct-hint', text: 'Leave a period empty for no limit in it.' }));
    const mode = segmented<'default' | 'own'>({
      label: `Limits for ${isMe ? 'you' : name}`,
      options: [
        { value: 'default', label: 'Key defaults' },
        { value: 'own', label: 'Own limits' },
      ],
      value: draft.mode,
      onChange: (m) => {
        draft = updateDraft(draft, { type: 'mode', mode: m, defaults: key().limits });
        own.setTexts(draft.texts);
        paintMode();
        sync();
      },
    });
    const save = button({ label: 'Save', kind: 'primary', type: 'submit', disabled: true });
    const cancel = button({
      label: 'Cancel',
      kind: 'quiet',
      onClick: () => {
        reset();
        collapse();
        limitsButton.focus();
      },
    });
    const editStatus = inlineStatus();
    const spentFacts = h('div', { class: 'acct-keys-spent-facts' });
    const paintSpent = (): void =>
      spentFacts.replaceChildren(facts(WINDOWS.map((w) => ({ label: `Spent, ${WINDOW_LABELS[w].toLowerCase()}`, value: formatMicros(grant.spent[w]) }))));
    const paintMode = (): void => {
      ownBox.hidden = draft.mode !== 'own';
      defaultsNote.hidden = draft.mode !== 'default';
      defaultsNote.textContent = `The key’s defaults: ${describeLimits(key().limits).replace(/^N/, 'n')}.`;
    };
    function sync(): void {
      const differs = draftChanged(draft, grant);
      save.disabled = !differs;
      ctx.dirty(dirtyKey, differs);
    }
    function reset(): void {
      draft = draftOf(grant);
      mode.value = draft.mode;
      own.set(grant.custom ? grant.limits : null);
      own.showErrors({});
      editStatus.say('');
      paintMode();
      sync();
    }
    const form = h(
      'form',
      { class: 'acct-form', novalidate: true, 'aria-label': `Limits for ${isMe ? 'you' : name}` },
      field(mode.el, { label: 'Limits' }).el,
      defaultsNote,
      ownBox,
      spentFacts,
      cardFooter(editStatus.el, cancel, save),
    );
    form.addEventListener('submit', (e) => {
      e.preventDefault();
      if (save.classList.contains('busy') || save.disabled) return;
      const got = readDraft(draft);
      if ('errors' in got) {
        own.showErrors(got.errors);
        own.focusFirstError();
        return;
      }
      own.showErrors({});
      setBusy(save, true, 'Saving…');
      queue = queue.then(() =>
        ctx.api.keys
          .setGrant(orgId, key().id, grant.user.id, { enabled: grant.enabled, limits: got.grant.limits })
          .then(
            (next) => {
              grant = next;
              toggle.checked = next.enabled;
              paintFacts();
              paintSpent();
              reset();
              editStatus.say('Saved', 'ok');
              changed();
            },
            (err: unknown) => {
              const text = failText(ctx, err);
              if (text !== null) editStatus.say(text, 'problem');
            },
          )
          .finally(() => {
            setBusy(save, false);
            sync();
          }),
      );
    });
    editor.append(form);
    reset();
    paintSpent();
  };
  const collapse = (): void => {
    editor.hidden = true;
    limitsButton.setAttribute('aria-expanded', 'false');
    main.classList.remove('expanded');
  };
  limitsButton.addEventListener('click', () => {
    if (!editor.hidden) return collapse();
    if (!built) build();
    editor.hidden = false;
    limitsButton.setAttribute('aria-expanded', 'true');
    main.classList.add('expanded');
    editor.querySelector<HTMLElement>('[role="radio"][aria-checked="true"]')?.focus({ preventScroll: true });
  });

  return {
    items: [main, editor],
    get grant() {
      return grant;
    },
    show(shown) {
      main.hidden = !shown;
      if (!shown) editor.hidden = true;
      else editor.hidden = limitsButton.getAttribute('aria-expanded') !== 'true';
    },
  };
}

// ------------------------------------------------------------------ a key's own page (its owner)

function keyPage(
  ctx: SectionContext,
  orgId: string,
  start: PooledKey,
  o: { back(): void; changed(key: PooledKey): void; remove(key: PooledKey, status: InlineStatus, btn: HTMLButtonElement): void },
): { el: HTMLElement; focus(): void; destroy(): void } {
  let key = start;
  const dirtyKeys = new Set<string>();
  const dirty = (k: string, on: boolean): void => {
    if (on) dirtyKeys.add(k);
    else dirtyKeys.delete(k);
    ctx.dirty(k, on);
  };
  const updated = (next: PooledKey): void => {
    key = next;
    paintOverview();
    o.changed(next);
  };

  const backButton = button({ label: 'All shared keys', kind: 'quiet', icon: 'chevron-left', small: true, onClick: () => o.back() });
  backButton.classList.add('acct-keys-back');

  // ---------------- overview: on / off and spending
  const overviewStatus = inlineStatus();
  const onOff = switchRow({
    label: 'Members can use this key',
    hint: 'When it is off, nobody can use it, you included. Its limits and spending are kept.',
    checked: key.enabled,
    onChange: (on) => {
      overviewStatus.say('Saving…');
      void ctx.api.keys.update(orgId, key.id, { enabled: on }).then(
        (next) => {
          updated(next);
          overviewStatus.say(on ? 'Turned on' : 'Turned off', 'ok');
        },
        (err: unknown) => {
          onOff.checked = key.enabled;
          const text = failText(ctx, err);
          if (text !== null) overviewStatus.say(`Not changed. ${text}`, 'problem');
        },
      );
    },
  });
  const totals = h('div', { class: 'acct-keys-totals' });
  const overview = card(
    { title: key.label, description: hintText(key.hint), actions: [overviewStatus.el], className: 'qwb-key-detail' },
    h('div', { class: 'acct-keys-flushrow' }, onOff.el),
    totals,
  );
  const title = overview.querySelector<HTMLElement>('.acct-card-title');
  title?.setAttribute('tabindex', '-1');
  const desc = overview.querySelector<HTMLElement>('.acct-card-desc');
  function paintOverview(): void {
    if (title) title.textContent = key.label;
    if (desc) desc.textContent = `Shared by you${key.createdAt ? ` on ${formatDay(key.createdAt)}` : ''}. ${hintText(key.hint)}.`;
    onOff.checked = key.enabled;
    const total = key.total;
    totals.replaceChildren(
      h('p', { class: 'acct-label', text: 'Spent with it by everyone' }),
      total
        ? facts(WINDOWS.map((w) => ({ label: WINDOW_LABELS[w], value: formatMicros(total[w]) })))
        : h('p', { class: 'acct-hint', text: 'Not known.' }),
    );
  }

  // ---------------- name and default limits
  const label = textInput({ name: 'quickwb-key-label', maxlength: String(KEY_LABEL_MAX), autocomplete: 'off' });
  label.value = key.label;
  const labelField = field(label, { label: 'Name', narrow: true });
  const editStatus = inlineStatus();
  const saveEdit = button({ label: 'Save', kind: 'primary', type: 'submit', disabled: true });
  const editDirty = (): boolean => {
    if (label.value.trim() !== key.label) return true;
    const got = readLimits(limits.texts(), true);
    return 'errors' in got || !limitsEqual(got.limits, key.limits);
  };
  const syncEdit = (): void => {
    const d = editDirty();
    saveEdit.disabled = !d;
    dirty('org-keys-edit', d);
  };
  const limits = limitFields({ limits: key.limits, required: true, name: 'quickwb-key-edit', onInput: syncEdit });
  label.addEventListener('input', () => {
    labelField.setError('');
    syncEdit();
  });
  const editForm = h(
    'form',
    { class: 'acct-form', novalidate: true },
    labelField.el,
    fieldGroup('Default limits per person', 'What each member can spend with this key unless you give them their own limit below. 0 lets nobody use it without a limit of their own.', limits.el),
    cardFooter(editStatus.el, saveEdit),
  );
  editForm.addEventListener('submit', (e) => {
    e.preventDefault();
    if (saveEdit.disabled || saveEdit.classList.contains('busy')) return;
    const bad = labelProblem(label.value);
    labelField.setError(bad);
    const got = readLimits(limits.texts(), true);
    const limitsBad = 'errors' in got ? limits.showErrors(got.errors) : limits.showErrors({});
    if (bad) return label.focus();
    if (limitsBad || 'errors' in got) return limits.focusFirstError();
    const patch: { label?: string; limits?: SpendLimits } = {};
    if (label.value.trim() !== key.label) patch.label = label.value.trim();
    if (!limitsEqual(got.limits, key.limits)) patch.limits = got.limits;
    setBusy(saveEdit, true, 'Saving…');
    void ctx.api.keys
      .update(orgId, key.id, patch)
      .then(
        (next) => {
          updated(next);
          label.value = next.label;
          limits.set(next.limits);
          editStatus.say('Saved', 'ok');
          // Rows on "Key defaults" now mean the new amounts.
          void people.reload();
        },
        (err: unknown) => {
          const text = failText(ctx, err);
          if (text !== null) editStatus.say(text, 'problem');
        },
      )
      .finally(() => {
        setBusy(saveEdit, false);
        syncEdit();
      });
  });
  const editCard = card({ title: 'Name and default limits' }, editForm);

  // ---------------- people
  let rows: MemberRow[] = [];
  const peopleStatus = inlineStatus();
  const people = loader<KeyGrant[]>({
    load: () => ctx.api.keys.grants(orgId, key.id),
    failed: ctx.failed,
    problem: 'Could not load who may use this key.',
    skeleton: () => skeleton({ rows: 3 }),
    render: (grants) => {
      for (const r of rows) ctx.dirty(`org-keys-grant-${r.grant.user.id}`, false);
      const sorted = sortGrants(grants, ctx.user.id);
      if (sorted.length === 0) {
        rows = [];
        return emptyState({ icon: 'people', title: 'Nobody to give it to yet', text: 'When people join the organization, they are listed here.' });
      }
      rows = sorted.map((g) => memberRow(ctx, orgId, () => key, g, () => void refreshTotals()));
      const items = rows.flatMap((r) => r.items);
      const empty = h('p', { class: 'acct-keys-nomatch acct-pad', role: 'status', hidden: true });
      const filterBox =
        sorted.length >= FILTER_FROM
          ? (() => {
              const input = textInput({ type: 'search', placeholder: 'Find a person', autocomplete: 'off', name: 'quickwb-key-people-filter' });
              input.addEventListener('input', () => {
                const shown = new Set(filterGrants(rows.map((r) => r.grant), input.value).map((g) => g.user.id));
                for (const r of rows) r.show(shown.has(r.grant.user.id));
                empty.hidden = shown.size > 0;
                empty.textContent = shown.size > 0 ? '' : `No one matches “${input.value.trim()}”.`;
              });
              return h('div', { class: 'acct-pad acct-keys-filter' }, field(input, { label: 'Find a person', hideLabel: true }).el);
            })()
          : null;
      return [
        ...(filterBox ? [filterBox] : []),
        list({ label: 'Who may use this key' }, ...items),
        empty,
        ...(sorted.length === 1 ? [note('When people join the organization, they are listed here.')] : []),
      ];
    },
  });
  people.el.classList.add('qwb-key-people');
  const peopleCard = card(
    {
      title: 'People',
      description: 'Everyone in the organization may use the key within its default limits. Turn someone off, or give them limits of their own; each row is saved by itself.',
      actions: [peopleStatus.el],
      flush: true,
    },
    people.el,
  );
  async function refreshTotals(): Promise<void> {
    // Spending of everyone can have moved; the key's answer carries it.
    try {
      const all = await ctx.api.keys.list(orgId);
      const next = all.keys.find((k) => k.id === key.id);
      if (next) updated(next);
    } catch {
      // The totals stay as they were; the next visit shows them.
    }
  }

  // ---------------- replace the key
  const secret = textInput({ ...SECRET_ATTRS, name: 'quickwb-replace-key' });
  const secretField = field(revealInput(secret, 'new API key'), {
    label: 'New Claude API key',
    hint: `For when you made a new key in the Claude Console. The old one is forgotten at once; the name, limits and spending stay. ${NEVER_AGAIN}`,
  });
  const replaceStatus = inlineStatus();
  const replace = button({ label: 'Replace key', kind: 'primary', type: 'submit', disabled: true });
  secret.addEventListener('input', () => {
    secretField.setError('');
    replace.disabled = secret.value.trim() === '';
    dirty('org-keys-replace', secret.value !== '');
  });
  const replaceForm = h('form', { class: 'acct-form', novalidate: true }, secretField.el, cardFooter(replaceStatus.el, replace));
  replaceForm.addEventListener('submit', (e) => {
    e.preventDefault();
    if (replace.disabled || replace.classList.contains('busy')) return;
    const bad = apiKeyProblem(secret.value);
    secretField.setError(bad);
    if (bad) return secret.focus();
    setBusy(replace, true, 'Replacing…');
    void ctx.api.keys
      .update(orgId, key.id, { apiKey: secret.value.trim() })
      .then(
        (next) => {
          secret.value = '';
          secret.type = 'password';
          dirty('org-keys-replace', false);
          updated(next);
          replaceStatus.say(`Replaced. ${hintText(next.hint)}.`, 'ok', true);
        },
        (err: unknown) => {
          const text = failText(ctx, err);
          if (text !== null) replaceStatus.say(text, 'problem');
        },
      )
      .finally(() => {
        setBusy(replace, false);
        replace.disabled = secret.value.trim() === '';
      });
  });
  const replaceCard = card({ title: 'Replace the key' }, replaceForm);

  // ---------------- delete
  const deleteStatus = inlineStatus();
  const deleteButton = button({ label: 'Delete key', kind: 'danger', onClick: () => o.remove(key, deleteStatus, deleteButton) });
  const deleteCard = card(
    { title: 'Delete this key', tone: 'danger' },
    note('Members can no longer use it, and what was spent with it is forgotten. The key itself still works at Anthropic: revoke it in the Claude Console if you no longer need it.'),
    cardFooter(deleteStatus.el, deleteButton),
  );

  paintOverview();
  const el = h('div', { class: 'acct-keys-page' }, h('div', { class: 'acct-keys-backrow' }, backButton), overview, editCard, peopleCard, replaceCard, deleteCard);
  return {
    el,
    focus: () => title?.focus({ preventScroll: false }),
    destroy() {
      secret.value = '';
      for (const k of dirtyKeys) ctx.dirty(k, false);
      for (const r of rows) ctx.dirty(`org-keys-grant-${r.grant.user.id}`, false);
    },
  };
}

// ------------------------------------------------------------------ the tab

/**
 * Builds the tab into `container` (the Organizations screen's tab panel).
 * Returns the cleanup: call it when the tab or the organization is left.
 */
export function mountOrgKeys(container: HTMLElement, ctx: SectionContext, org: OrgDetail): () => void {
  const orgId = org.org.id;
  const orgAdmin = org.org.role === 'owner' || org.org.role === 'admin';
  const root = h('div', { class: 'acct-keys qwb-org-keys' });
  container.append(root);
  let latest: PooledKey[] = [];
  let page: ReturnType<typeof keyPage> | null = null;
  /** The key whose page is open, to put focus back on its row. */
  let openId: string | null = null;
  /** The empty state of the list, while there is one: the form takes its place while open. */
  let emptyEl: HTMLElement | null = null;
  let disposed = false;

  const listStatus = inlineStatus('qwb-keys-status');
  const shareButton = button({ label: 'Share a key', icon: 'plus', small: true, onClick: () => openShare() });
  const share = shareForm(
    ctx,
    orgId,
    (key) => {
      listStatus.say(`“${key.label}” is shared. The key cannot be shown again.`, 'ok', true);
      void body.reload();
    },
    () => {
      if (emptyEl) {
        emptyEl.hidden = false;
        emptyEl.querySelector<HTMLElement>('button')?.focus({ preventScroll: true });
      } else {
        shareButton.hidden = false;
        shareButton.focus({ preventScroll: true });
      }
    },
  );
  function openShare(): void {
    shareButton.hidden = true;
    if (emptyEl) emptyEl.hidden = true;
    share.open();
  }

  async function removeKey(key: PooledKey, status: InlineStatus, btn?: HTMLButtonElement): Promise<void> {
    const whose = key.mine ? '' : ` It was shared by ${displayNameOf(key.owner)}.`;
    const ok = await ctx.confirm({
      title: `Delete “${key.label}”?`,
      message: `Members can no longer use it, and what was spent with it is forgotten.${whose} This cannot be undone.`,
      confirmLabel: 'Delete key',
      danger: true,
      typed: key.label,
    });
    if (!ok || disposed) return;
    if (btn) setBusy(btn, true, 'Deleting…');
    try {
      await ctx.api.keys.remove(orgId, key.id);
      if (page) closePage(false);
      listStatus.say(`“${key.label}” is deleted.`, 'ok', true);
      void body.reload();
    } catch (err) {
      // Already gone: the list catches up.
      if (err instanceof ApiFailure && err.status === 404) {
        if (page) closePage(false);
        void body.reload();
        return;
      }
      const text = failText(ctx, err);
      if (text !== null) status.say(`Not deleted. ${text}`, 'problem');
    } finally {
      if (btn) setBusy(btn, false);
    }
  }

  function setEnabled(key: PooledKey, on: boolean): void {
    listStatus.say('Saving…');
    void ctx.api.keys.update(orgId, key.id, { enabled: on }).then(
      (next) => {
        listStatus.say(on ? `“${next.label}” is on.` : `“${next.label}” is off.`, 'ok');
        void body.reload();
      },
      (err: unknown) => {
        const text = failText(ctx, err);
        if (text !== null) listStatus.say(`Not changed. ${text}`, 'problem');
      },
    );
  }

  function keyRow(key: PooledKey): HTMLLIElement {
    const state = keyState(key);
    const lines = [
      ownerLine(ctx, key),
      h('span', { class: 'acct-keys-line', text: `${grantSummary(key)}. ${spentSummary(key.you.spent)}.` }),
      key.mine && key.total ? h('span', { class: 'acct-keys-line', text: `${spentSummary(key.total, 'Everyone')}.` }) : null,
    ];
    const entries = (): MenuEntry[] => {
      const out: MenuEntry[] = [];
      if (key.mine) {
        out.push({ label: 'Manage', icon: 'settings', onSelect: () => openPage(key) });
        out.push({ label: key.enabled ? 'Turn off' : 'Turn on', icon: key.enabled ? 'lock' : 'unlock', onSelect: () => setEnabled(key, !key.enabled) });
        out.push('separator');
      }
      out.push({ label: 'Delete key…', icon: 'trash', danger: true, onSelect: () => void removeKey(key, listStatus) });
      return out;
    };
    const meta = [
      state === 'off' ? badge('Off', 'danger') : state === 'not-for-you' || state === 'nothing' ? badge('Not for you') : null,
    ].filter((b): b is HTMLElement => b !== null);
    const li = row({
      leading: icon('key', 20),
      title: key.label,
      subtitle: h('span', { class: 'acct-keys-sub' }, ...lines),
      meta,
      menu: key.mine || orgAdmin ? { label: `Actions for ${key.label}`, entries } : undefined,
      onOpen: key.mine ? () => openPage(key) : undefined,
    });
    li.classList.add('acct-keys-row');
    li.dataset.keyId = key.id;
    return li;
  }

  function keysCard(keys: readonly PooledKey[]): HTMLElement {
    const sorted = sortKeys(keys);
    shareButton.hidden = share.isOpen || sorted.length === 0;
    emptyEl =
      sorted.length === 0
        ? emptyState({
            icon: 'key',
            title: 'No shared keys yet',
            text: 'Share a Claude API key so that members can use AI on this organization’s boards without a key of their own. You decide how much each person may spend.',
            action: button({ label: 'Share a key', kind: 'primary', icon: 'plus', onClick: () => openShare() }),
          })
        : null;
    if (emptyEl) emptyEl.hidden = share.isOpen;
    return card(
      { title: 'Shared keys', description: THROUGH_SERVER, actions: [listStatus.el, shareButton], flush: true, className: 'qwb-keys-list' },
      share.el,
      emptyEl ?? list({ label: 'Shared keys' }, ...sorted.map(keyRow)),
    );
  }

  const body = loader<{ keys: PooledKey[]; pool: PoolStatus }>({
    load: () => ctx.api.keys.list(orgId),
    failed: ctx.failed,
    problem: 'Could not load the shared keys.',
    skeleton: () => h('div', { class: 'acct-keys-skeleton' }, card({ title: 'What you can spend' }, skeleton({ lines: 3 })), card({ title: 'Shared keys', flush: true }, skeleton({ rows: 3 }))),
    render: ({ keys, pool }) => {
      latest = keys;
      return [poolCard(pool, keys), keysCard(keys)];
    },
  });
  const listView = h('div', { class: 'acct-keys-list' }, body.el);
  root.append(listView);


  async function openPage(key: PooledKey): Promise<void> {
    if (!(await ctx.confirmDiscard()) || disposed) return;
    if (share.isOpen) share.close();
    page?.destroy();
    openId = key.id;
    page = keyPage(ctx, orgId, latest.find((k) => k.id === key.id) ?? key, {
      back: () => void leavePage(),
      changed: (next) => {
        latest = latest.map((k) => (k.id === next.id ? next : k));
      },
      remove: (k, status, btn) => void removeKey(k, status, btn),
    });
    listView.hidden = true;
    root.append(page.el);
    page.focus();
  }

  async function leavePage(): Promise<void> {
    if (!(await ctx.confirmDiscard()) || disposed) return;
    closePage(true);
  }

  function closePage(refocus: boolean): void {
    if (!page) return;
    const id = openId;
    page.destroy();
    page.el.remove();
    page = null;
    listView.hidden = false;
    void body.reload().then(() => {
      if (!refocus || disposed) return;
      const target = id ? listView.querySelector<HTMLElement>(`[data-key-id="${CSS.escape(id)}"] .acct-row-open`) : null;
      (target ?? listView.querySelector<HTMLElement>('.qwb-keys-list .acct-card-title'))?.focus({ preventScroll: false });
    });
  }

  return () => {
    disposed = true;
    share.destroy();
    page?.destroy();
    root.remove();
  };
}
