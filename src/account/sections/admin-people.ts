/**
 * Admin, the people: the "Waiting for approval" queue (shown above the tabs
 * while anyone waits) and the list of everyone, searchable and sortable, with
 * how much of their storage each uses. Each person's menu offers what their
 * state allows (admin-model.ts personActions); the admin's own row says why
 * it has no ban, delete or demotion instead of offering them.
 *
 * Everything goes through the AdminStore, which updates the row and the
 * overview as soon as the server answers; the line under the person's name
 * says what is happening and shows a refusal in plain words.
 */
import type { AdminUser } from '../../../server/protocol-admin';
import { BAN_REASON_MAX } from '../../../server/protocol-admin';
import { displayNameOf } from '../../ui/avatar';
import { h } from '../../ui/dom';
import type { MenuEntry } from '../../ui/widgets';
import { count, formatAgo, formatBytes, formatDay, STORAGE_UNITS } from '../page/format';
import {
  badge,
  button,
  card,
  emptyState,
  field,
  fill,
  formDialog,
  list,
  loader,
  meter,
  numberUnit,
  person,
  row,
  segmented,
  skeleton,
  textInput,
} from '../page/kit';
import { peopleCount, personActions, storageUse, visiblePeople, type PeopleSort, type PersonAction } from './admin-model';
import type { AdminStore } from './admin-store';
import type { SectionContext } from './index';

const MENU_LABELS: Readonly<Record<PersonAction, string>> = {
  approve: 'Approve',
  deny: 'Deny request…',
  'make-admin': 'Make admin…',
  'remove-admin': 'Remove admin',
  quota: 'Set storage limit…',
  'quota-default': 'Use the default storage limit',
  signout: 'Sign out everywhere…',
  ban: 'Ban…',
  unban: 'Unban…',
  delete: 'Delete account…',
};

const MENU_ICONS = {
  approve: 'check',
  deny: 'close',
  'make-admin': 'shield',
  'remove-admin': 'shield',
  quota: 'boards',
  'quota-default': 'boards',
  signout: 'signout',
  ban: 'lock',
  unban: 'unlock',
  delete: 'trash',
} as const satisfies Record<PersonAction, string>;

const DESTRUCTIVE: ReadonlySet<PersonAction> = new Set(['deny', 'ban', 'delete']);

/** Where focus goes once an action is over and its row was drawn again (or is gone). */
export type Refocus = (userId: string) => void;

/** The default limit as far as it is known. */
const defaultQuota = (store: AdminStore): number | null => store.state.overview?.settings.defaultQuotaBytes ?? null;

/** Asks what is needed for `action` (a reason, a limit, a typed name), then does it. */
export async function startAction(ctx: SectionContext, store: AdminStore, user: AdminUser, action: PersonAction, refocus: Refocus): Promise<void> {
  const name = displayNameOf(user);
  const finish = (): void => refocus(user.id);
  switch (action) {
    case 'approve':
      await store.run(user, { kind: 'approve' });
      return finish();
    case 'deny': {
      const ok = await ctx.confirm({
        title: `Deny ${name}’s request?`,
        message: 'Their account is deleted before it was ever used. They can ask again for as long as sign-up allows it.',
        confirmLabel: 'Deny request',
        danger: true,
      });
      if (ok) await store.run(user, { kind: 'deny' });
      return finish();
    }
    case 'make-admin': {
      const ok = await ctx.confirm({
        title: `Make ${name} an admin?`,
        message:
          'Admins see everyone’s account, decide who may sign up and how much each person may store, and can ban or delete accounts. They never see what is on other people’s boards.',
        confirmLabel: 'Make admin',
      });
      if (ok) await store.run(user, { kind: 'role', role: 'admin' });
      return finish();
    }
    case 'remove-admin':
      await store.run(user, { kind: 'role', role: 'user' });
      return finish();
    case 'quota':
      await quotaDialog(store, user);
      return finish();
    case 'quota-default':
      await store.run(user, { kind: 'quota', bytes: null });
      return finish();
    case 'signout': {
      const ok = await ctx.confirm({
        title: `Sign ${name} out everywhere?`,
        message: 'Every device and access token of theirs is signed out, and the live boards they have open close. They can sign in again with their password.',
        confirmLabel: 'Sign out everywhere',
      });
      if (ok) await store.run(user, { kind: 'signout' });
      return finish();
    }
    case 'ban':
      await banDialog(store, user);
      return finish();
    case 'unban': {
      const ok = await ctx.confirm({
        title: `Unban ${name}?`,
        message: h(
          'span',
          null,
          user.banReason ? `They were banned with the reason “${user.banReason}”.` : 'They were banned without a reason.',
          ' They can sign in again at once. Shared API keys they added to an organization stay off until the organization turns them back on.',
        ),
        confirmLabel: 'Unban',
      });
      if (ok) await store.run(user, { kind: 'unban' });
      return finish();
    }
    case 'delete': {
      const ok = await ctx.confirm({
        title: `Delete ${name}’s account?`,
        message:
          `This deletes the account, ${user.boards === 0 ? 'which owns no boards' : `its ${count(user.boards, 'board', 'boards')} and every picture and file on them (${formatBytes(user.storageBytes)})`}. ` +
          `Organizations ${name} owns are handed on to another of their members. This cannot be undone.`,
        confirmLabel: 'Delete account',
        danger: true,
        typed: user.username,
      });
      if (ok) await store.run(user, { kind: 'delete' });
      return finish();
    }
  }
}

function banDialog(store: AdminStore, user: AdminUser): Promise<boolean> {
  const name = displayNameOf(user);
  const reason = textInput({ name: 'ban-reason', maxlength: String(BAN_REASON_MAX), autocomplete: 'off', autocapitalize: 'sentences' });
  const made = field(reason, { label: 'Reason', optional: true, hint: `They see it when they try to sign in. Up to ${BAN_REASON_MAX} characters.` });
  reason.addEventListener('input', () => made.setError(''));
  return formDialog({
    title: `Ban ${name}?`,
    message: `${name} is signed out everywhere at once and cannot sign in until an admin unbans them. Their boards and files stay. Shared API keys they added to an organization are turned off.`,
    content: [made.el],
    confirmLabel: 'Ban account',
    busyLabel: 'Banning…',
    danger: true,
    submit: async () => {
      const text = reason.value.trim();
      if (text.length > BAN_REASON_MAX) {
        made.setError(`Use at most ${BAN_REASON_MAX} characters.`);
        return ' ';
      }
      const done = await store.run(user, { kind: 'ban', reason: text }, { quiet: true });
      return done.ok ? '' : done.message || ' ';
    },
  });
}

function quotaDialog(store: AdminStore, user: AdminUser): Promise<boolean> {
  const name = displayNameOf(user);
  const fallback = defaultQuota(store);
  const def = fallback === null ? 'the server default' : `the server default, ${formatBytes(fallback)}`;
  const input = numberUnit({
    value: user.quotaBytes,
    units: STORAGE_UNITS,
    placeholder: fallback === null ? 'Default' : `Default (${formatBytes(fallback)})`,
    unitLabel: 'Storage limit unit',
    min: 0,
  });
  const baseHint = `Leave it empty to use ${def}.`;
  const made = field(input.el, { label: 'Storage limit', hint: baseHint, narrow: true });
  const check = (): void => {
    const got = input.read();
    made.setError(got.kind === 'invalid' ? got.reason : '');
    if (got.kind === 'value' && got.base < user.storageBytes) {
      made.setHint('That is less than they store now: they can still delete things, but cannot add any until they are under it.');
    } else if (got.kind === 'value' && got.base === 0) {
      made.setHint('With 0 they cannot store anything.');
    } else {
      made.setHint(baseHint);
    }
  };
  input.input.addEventListener('input', check);
  input.el.addEventListener('change', check);
  return formDialog({
    title: `Storage limit for ${name}`,
    message: `${name} stores ${formatBytes(user.storageBytes)} now${user.boards > 0 ? `, on ${count(user.boards, 'board', 'boards')}` : ''}.`,
    content: [made.el],
    confirmLabel: 'Save limit',
    busyLabel: 'Saving…',
    focus: input.input,
    submit: async () => {
      const got = input.read();
      if (got.kind === 'invalid') {
        made.setError(got.reason);
        input.input.focus();
        return ' ';
      }
      const bytes = got.kind === 'empty' ? null : got.base;
      if (bytes === user.quotaBytes) return '';
      const done = await store.run(user, { kind: 'quota', bytes }, { quiet: true });
      return done.ok ? '' : done.message || ' ';
    },
  });
}

function menuEntries(ctx: SectionContext, store: AdminStore, user: AdminUser, refocus: Refocus): MenuEntry[] {
  const offer = personActions(user, ctx.user.id, store.activeAdmins());
  const busy = store.note(user.id)?.tone === 'busy';
  const entries: MenuEntry[] = [];
  let separated = false;
  for (const action of offer.actions) {
    if (DESTRUCTIVE.has(action) && !separated && entries.length > 0) {
      entries.push('separator');
      separated = true;
    }
    entries.push({
      label: MENU_LABELS[action],
      icon: MENU_ICONS[action],
      danger: DESTRUCTIVE.has(action),
      disabled: busy,
      onSelect: () => void startAction(ctx, store, user, action, refocus),
    });
  }
  if (offer.withheld) {
    if (entries.length > 0) entries.push('separator');
    entries.push({ text: offer.withheld, kind: 'note' });
  }
  return entries;
}

/** What is happening to them, under their name. */
function noteLine(store: AdminStore, user: AdminUser): HTMLElement | null {
  const n = store.note(user.id);
  return n ? h('span', { class: 'acct-admin-line acct-admin-note', dataset: { tone: n.tone }, text: n.text }) : null;
}

function badges(ctx: SectionContext, user: AdminUser): HTMLElement[] {
  return [
    user.id === ctx.user.id ? badge('You', 'accent') : null,
    user.role === 'admin' ? badge('Admin', 'strong') : null,
    user.status === 'pending' ? badge('Waiting for approval', 'accent') : null,
    user.status === 'banned' ? badge('Banned', 'danger') : null,
  ].filter((b): b is HTMLElement => b !== null);
}

function storageFact(store: AdminStore, user: AdminUser): HTMLElement {
  // Nobody stores anything before they are let in.
  if (user.status === 'pending') return h('span', { class: 'acct-admin-use' }, h('span', { class: 'acct-admin-use-text acct-admin-quiet', text: 'Nothing stored' }));
  const use = storageUse(user, defaultQuota(store));
  const name = displayNameOf(user);
  const text = h('span', { class: 'acct-admin-use-text', dataset: { level: use.level }, text: use.text, 'aria-hidden': 'true' });
  return h(
    'span',
    { class: 'acct-admin-use', title: use.own ? 'Their own limit' : undefined },
    text,
    use.limit === null
      ? h('span', { class: 'qwb-sr', text: use.spoken })
      : meter({ label: `Storage used by ${name}`, value: use.limit <= 0 ? 1 : use.used, max: use.limit <= 0 ? 1 : use.limit, text: use.spoken }).el,
  );
}

/** One person in the list of everyone. */
function personRow(ctx: SectionContext, store: AdminStore, user: AdminUser, refocus: Refocus): HTMLLIElement {
  const now = Date.now();
  const facts = [
    user.status === 'pending' ? `Asked ${formatAgo(user.createdAt, now)}` : count(user.boards, 'board', 'boards'),
    user.status === 'pending' ? '' : `joined ${formatDay(user.createdAt) || 'on an unknown day'}`,
    user.quotaBytes !== null ? 'own storage limit' : '',
  ].filter(Boolean);
  const sentence = facts.join(' · ');
  const sub = h(
    'span',
    { class: 'acct-admin-sub' },
    ...badges(ctx, user),
    h('span', { class: 'acct-admin-sub-text', text: sentence.charAt(0).toUpperCase() + sentence.slice(1) }),
    user.status === 'banned' ? h('span', { class: 'acct-admin-line', text: user.banReason ? `Reason: ${user.banReason}` : 'Banned without a reason.' }) : null,
    noteLine(store, user),
  );
  const seen = user.status === 'pending' ? 'Not approved yet' : user.lastSeen > 0 ? `Seen ${formatAgo(user.lastSeen, now)}` : 'Never signed in';
  const li = row({
    title: person(user, { url: ctx.api.avatarUrl(user) }),
    subtitle: sub,
    meta: [storageFact(store, user), h('span', { class: 'acct-admin-seen', text: seen })],
    menu: { label: `Actions for ${displayNameOf(user)}`, entries: () => menuEntries(ctx, store, user, refocus) },
  });
  li.classList.add('acct-admin-row');
  li.dataset.userId = user.id;
  if (store.note(user.id)?.tone === 'busy') li.setAttribute('aria-busy', 'true');
  return li;
}

/** One person waiting for approval, with the two answers as buttons. */
function queueRow(ctx: SectionContext, store: AdminStore, user: AdminUser, refocus: Refocus): HTMLLIElement {
  const busy = store.note(user.id)?.tone === 'busy';
  const name = displayNameOf(user);
  const deny = button({ label: 'Deny', kind: 'quiet-danger', small: true, disabled: busy, onClick: () => void startAction(ctx, store, user, 'deny', refocus) });
  const approve = button({ label: 'Approve', icon: 'check', small: true, disabled: busy, onClick: () => void startAction(ctx, store, user, 'approve', refocus) });
  deny.setAttribute('aria-label', `Deny ${name}’s request`);
  approve.setAttribute('aria-label', `Approve ${name}`);
  approve.classList.add('acct-admin-approve');
  const li = row({
    title: person(user, { url: ctx.api.avatarUrl(user) }),
    subtitle: h('span', { class: 'acct-admin-sub' }, h('span', { class: 'acct-admin-sub-text', text: `Asked ${formatAgo(user.createdAt, Date.now())}` }), noteLine(store, user)),
    meta: [h('span', { class: 'acct-admin-decide' }, deny, approve)],
  });
  li.classList.add('acct-admin-row');
  li.dataset.userId = user.id;
  if (busy) li.setAttribute('aria-busy', 'true');
  return li;
}

/** True when focus has nowhere to be (its element was drawn again). */
const focusLost = (): boolean => {
  const active = document.activeElement;
  return !active || active === document.body || !active.isConnected;
};

/** Says the notes of a person's row to screen readers (the rows are drawn again, so their own text would not be read). */
function announcer(store: AdminStore): { el: HTMLElement; destroy(): void } {
  const el = h('span', { class: 'qwb-sr', role: 'status', 'aria-live': 'polite' });
  const off = store.subscribe((event) => {
    if (event.kind === 'notice') el.textContent = event.text;
    if (event.kind !== 'row') return;
    const n = store.note(event.userId);
    const user = store.state.users?.find((u) => u.id === event.userId);
    if (n && user && n.tone !== 'busy') el.textContent = `${displayNameOf(user)}: ${n.text}`;
  });
  return { el, destroy: off };
}

// ------------------------------------------------------------------ the queue

/** How many waiting people the queue shows before "Show all". */
const QUEUE_SHOWN = 5;

/** "Waiting for approval": above the tabs while anyone waits, hidden otherwise. */
export function queueCard(ctx: SectionContext, store: AdminStore): { el: HTMLElement; destroy(): void } {
  const body = h('div');
  const el = card(
    {
      title: 'Waiting for approval',
      description: 'These people asked for an account. They cannot sign in until you approve them.',
      flush: true,
      className: 'acct-admin-queue',
    },
    body,
  );
  el.hidden = true;
  const refocus: Refocus = (userId) => {
    if (!focusLost()) return;
    const next =
      el.querySelector<HTMLElement>(`[data-user-id="${CSS.escape(userId)}"] .acct-admin-approve`) ??
      el.querySelector<HTMLElement>('.acct-admin-approve') ??
      document.querySelector<HTMLElement>('[data-acct-title]');
    next?.focus({ preventScroll: true });
  };
  let all = false;
  const paint = (): void => {
    const waiting = (store.state.users ?? []).filter((u) => u.status === 'pending');
    el.hidden = waiting.length === 0;
    if (waiting.length === 0) return body.replaceChildren();
    // A long queue would push everything else far down: the oldest few, and the rest on request.
    const shown = all || waiting.length <= QUEUE_SHOWN ? waiting : waiting.slice(-QUEUE_SHOWN);
    const more =
      shown.length < waiting.length
        ? h(
            'div',
            { class: 'acct-pad acct-admin-more' },
            button({
              label: `Show all ${waiting.length}`,
              kind: 'quiet',
              small: true,
              onClick: () => {
                all = true;
                paint();
                body.querySelector<HTMLElement>('.acct-admin-approve')?.focus({ preventScroll: true });
              },
            }),
          )
        : null;
    fill(body, list({ label: 'Waiting for approval' }, ...shown.map((u) => queueRow(ctx, store, u, refocus))), more);
  };
  const off = store.subscribe((event) => {
    if (event.kind === 'users') paint();
    else if (event.kind === 'row') {
      const old = body.querySelector<HTMLElement>(`[data-user-id="${CSS.escape(event.userId)}"]`);
      const user = store.state.users?.find((u) => u.id === event.userId);
      if (old && user && user.status === 'pending') {
        const had = old.contains(document.activeElement);
        const next = queueRow(ctx, store, user, refocus);
        old.replaceWith(next);
        if (had) next.querySelector<HTMLElement>('button:not(:disabled)')?.focus({ preventScroll: true });
      }
    }
  });
  paint();
  return { el, destroy: off };
}

// ------------------------------------------------------------------ everyone

const SORTS: readonly { readonly value: PeopleSort; readonly label: string }[] = [
  { value: 'storage', label: 'Storage' },
  { value: 'name', label: 'Name' },
  { value: 'seen', label: 'Last seen' },
];

const SORT_WORDS: Readonly<Record<PeopleSort, string>> = {
  storage: 'who stores the most first',
  name: 'by name',
  seen: 'who was here last first',
};

/** The People tab: search, sort and the list. */
export function peopleCard(ctx: SectionContext, store: AdminStore): { el: HTMLElement; destroy(): void } {
  let query = '';
  let sort: PeopleSort = 'storage';
  const search = textInput({ type: 'search', name: 'people-search', placeholder: 'Name or username', autocomplete: 'off', enterkeyhint: 'search' });
  const searchField = field(search, { label: 'Search people' });
  searchField.el.classList.add('acct-admin-search');
  const order = segmented({ label: 'Sort people by', options: SORTS, value: sort, onChange: (value) => ((sort = value), paint()) });
  const orderField = field(order.el, { label: 'Sort by' });
  orderField.el.classList.add('acct-admin-sort');
  const shown = h('p', { class: 'acct-admin-count', role: 'status', 'aria-live': 'polite' });
  const tools = h('div', { class: 'acct-pad acct-admin-tools', role: 'search' }, searchField.el, orderField.el, shown);
  const slot = h('div');
  const said = announcer(store);

  const refocus: Refocus = (userId) => {
    if (!focusLost()) return;
    const next = slot.querySelector<HTMLElement>(`[data-user-id="${CSS.escape(userId)}"] .acct-row-more`) ?? search;
    next.focus({ preventScroll: true });
  };

  const paint = (): void => {
    const all = store.state.users ?? [];
    const rows = visiblePeople(all, { query, sort });
    shown.textContent = all.length === 0 ? '' : `${peopleCount(rows.length, all.length)}, ${SORT_WORDS[sort]}.`;
    // Focus stays on the same person's button when the list is drawn again.
    const active = document.activeElement;
    const focusedId = active && slot.contains(active) ? active.closest<HTMLElement>('[data-user-id]')?.dataset.userId : undefined;
    if (rows.length === 0) {
      fill(
        slot,
        all.length === 0
          ? emptyState({ icon: 'people', title: 'Nobody here yet', text: 'Everyone with an account on this server is listed here.' })
          : emptyState({ icon: 'search', title: `Nobody matches “${query.trim()}”`, text: 'Search finds display names and usernames.' }),
      );
    } else {
      fill(slot, list({ label: 'People' }, ...rows.map((u) => personRow(ctx, store, u, refocus))));
    }
    if (focusedId) slot.querySelector<HTMLElement>(`[data-user-id="${CSS.escape(focusedId)}"] .acct-row-more`)?.focus({ preventScroll: true });
  };
  search.addEventListener('input', () => {
    query = search.value;
    paint();
  });

  const body = loader({
    load: () => store.users(),
    failed: ctx.failed,
    problem: 'Could not load the people on this server.',
    skeleton: () => skeleton({ rows: 4 }),
    render: () => {
      paint();
      return [tools, slot];
    },
  });
  const off = store.subscribe((event) => {
    if (event.kind === 'users' || event.kind === 'overview') {
      if (body.el.contains(tools)) paint();
    } else if (event.kind === 'row') {
      const old = slot.querySelector<HTMLElement>(`[data-user-id="${CSS.escape(event.userId)}"]`);
      const user = store.state.users?.find((u) => u.id === event.userId);
      if (!old || !user) return;
      const had = old.contains(document.activeElement);
      const next = personRow(ctx, store, user, refocus);
      old.replaceWith(next);
      if (had) next.querySelector<HTMLElement>('.acct-row-more')?.focus({ preventScroll: true });
    }
  });

  const el = card(
    {
      title: 'People',
      description: 'Everyone with an account here. Storage counts the boards they own, with the pictures and files on them.',
      flush: true,
      className: 'acct-admin-people',
    },
    body.el,
    said.el,
  );
  return {
    el,
    destroy: () => {
      off();
      said.destroy();
    },
  };
}

/** A sentence for the overview: who stores the most. */
export function biggestText(user: AdminUser | null): string {
  return user ? `Most: ${displayNameOf(user)}, ${formatBytes(user.storageBytes)}` : 'Nothing stored yet';
}
