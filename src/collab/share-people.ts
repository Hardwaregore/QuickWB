/**
 * The People part of the Share dialog: invite someone by username (looked up
 * while typing, so the manager sees who it is before inviting them), the
 * board's owner, and every member with their role and a way to remove them.
 *
 * A role change shows at once and is taken back when the server refuses it;
 * removing someone waits for the server (it is confirmed first).
 */
import type { ShareRole } from '../../server/protocol-sharing';
import { avatar } from '../ui/avatar';
import { h } from '../ui/dom';
import { iconButton } from '../ui/widgets';
import { badge, button, field, person, select, setBusy, textInput, type SelectControl } from '../account/page/kit';
import {
  canInvite,
  INVITE_EMPTY,
  inviteAnswered,
  inviteNote,
  inviteRecheck,
  inviteTyped,
  isStale,
  LOOKUP_DELAY_MS,
  nameOf,
  needsLookup,
  pausedMembers,
  ROLE_OPTIONS,
  shareErrorText,
  sortMembers,
  withMember,
  withoutMember,
  withRole,
  type InviteContext,
  type InviteState,
} from './share-logic';
import type { ShareModel } from './share-model';
import { ask, focusAfterRemoval, quiet, section, syncRows } from './share-ui';

interface MemberRow {
  readonly el: HTMLElement;
  readonly role: SelectControl<ShareRole>;
  readonly remove: HTMLButtonElement;
  readonly paused: HTMLElement;
  /** The person part, rebuilt when their name or picture changes. */
  readonly who: HTMLElement;
  key: string;
}

export function peopleSection(model: ShareModel): HTMLElement {
  const part = section('people', 'People');
  const invite = inviteForm(model);
  const outside = quiet('', 'sharedlg-unavailable');
  const list = h('ul', { class: 'sharedlg-list sharedlg-people-list', 'aria-label': 'People with access' });
  const ownerRow = h('li', { class: 'sharedlg-row sharedlg-owner-row' });
  list.append(ownerRow);
  const rows = new Map<string, MemberRow>();
  part.body.append(invite.el, outside, list);

  const ctx = (): InviteContext => ({ meId: model.me.id, ownerId: model.state.owner.id, members: model.state.sharing.members });

  const paintOwner = (): void => {
    const owner = model.state.owner;
    const self = owner.id === model.me.id;
    ownerRow.replaceChildren(
      h('div', { class: 'sharedlg-row-main' }, person(owner, { url: model.api.avatarUrl(owner) }), self ? badge('You') : null),
      h('div', { class: 'sharedlg-row-end' }, h('span', { class: 'sharedlg-row-role', text: 'Owner' })),
    );
  };

  const makeRow = (userId: string): MemberRow => {
    const role = select<ShareRole>({ options: ROLE_OPTIONS, name: 'sharedlg-member-role' });
    role.el.classList.add('sharedlg-role-select');
    const remove = iconButton({ icon: 'close', label: 'Remove', tipPos: 'left', className: 'sharedlg-remove' });
    const who = h('span', { class: 'sharedlg-who' });
    const paused = badge('Paused', 'danger');
    const el = h(
      'li',
      { class: 'sharedlg-row sharedlg-member-row', dataset: { userId } },
      h('div', { class: 'sharedlg-row-main' }, who, paused),
      h('div', { class: 'sharedlg-row-end' }, role.el, remove),
    );
    const row: MemberRow = { el, role, remove, paused, who, key: '' };
    role.input.addEventListener('change', () => void changeRole(userId, role));
    remove.addEventListener('click', () => void removeMember(userId, row));
    return row;
  };

  const updateRow = (row: MemberRow, userId: string): void => {
    const member = model.state.sharing.members.find((m) => m.user.id === userId);
    if (!member) return;
    const name = nameOf(member.user);
    const key = `${member.user.username}|${member.user.displayName}|${member.user.avatar}`;
    if (row.key !== key) {
      row.key = key;
      row.who.replaceChildren(person(member.user, { url: model.api.avatarUrl(member.user) }));
    }
    if (member.user.id === model.me.id && !row.who.querySelector('.sharedlg-you')) {
      const you = badge('You');
      you.classList.add('sharedlg-you');
      row.who.append(you);
    }
    // A select the user is changing keeps what they picked until the server answers.
    if (!row.role.input.disabled) row.role.value = member.role;
    row.role.input.setAttribute('aria-label', `What ${name} can do`);
    row.remove.setAttribute('aria-label', `Remove ${name}`);
    row.remove.dataset.tip = `Remove ${name}`;
    const paused = pausedMembers(model.state.sharing, model.state.orgDetail.kind === 'ready' ? model.state.orgDetail.value : null).has(userId);
    row.paused.hidden = !paused;
  };

  async function changeRole(userId: string, control: SelectControl<ShareRole>): Promise<void> {
    const before = model.state.sharing.members.find((m) => m.user.id === userId);
    if (!before) return;
    const next = control.value;
    if (next === before.role) return;
    const name = nameOf(before.user);
    model.set({ sharing: withRole(model.state.sharing, userId, next) });
    control.input.disabled = true;
    try {
      const member = await model.api.sharing.setRole(model.boardId, userId, next);
      control.input.disabled = false;
      model.set({ sharing: withMember(model.state.sharing, member) });
      model.say(`${name} ${member.role === 'editor' ? 'can edit' : 'can view'} now.`, 'ok');
      model.changed();
    } catch (err) {
      control.input.disabled = false;
      const current = model.state.sharing.members.find((m) => m.user.id === userId);
      if (current) model.set({ sharing: withRole(model.state.sharing, userId, before.role) });
      control.value = before.role;
      model.say(shareErrorText(err, 'role'), 'problem');
      if (isStale(err)) void model.reload();
    }
  }

  async function removeMember(userId: string, row: MemberRow): Promise<void> {
    const member = model.state.sharing.members.find((m) => m.user.id === userId);
    if (!member) return;
    const name = nameOf(member.user);
    const ok = await ask(model.host, {
      title: `Remove ${name}?`,
      message: `${name} loses access to this board at once, also if they have it open. You can invite them again later.`,
      confirmLabel: 'Remove',
      danger: true,
    });
    if (!ok) return;
    row.remove.disabled = true;
    row.role.input.disabled = true;
    try {
      await model.api.sharing.remove(model.boardId, userId);
      const refocus = focusAfterRemoval(row.el, '.sharedlg-remove', invite.input.isConnected && !invite.el.hidden ? invite.input : part.heading);
      model.set({ sharing: withoutMember(model.state.sharing, userId) });
      refocus();
      model.say(`${name} no longer has access.`, 'ok');
      model.changed();
    } catch (err) {
      row.remove.disabled = false;
      row.role.input.disabled = false;
      model.say(shareErrorText(err, 'remove'), 'problem');
      if (isStale(err)) void model.reload();
    }
  }

  const paint = (): void => {
    const s = model.state.sharing;
    const orgName = model.state.org?.name ?? 'The organization';
    invite.el.hidden = !s.outsideSharing;
    outside.hidden = s.outsideSharing;
    const paused = pausedMembers(s, model.state.orgDetail.kind === 'ready' ? model.state.orgDetail.value : null).size;
    outside.textContent = s.outsideSharing
      ? ''
      : `${orgName} does not allow sharing with people outside it, so no one can be invited by name here. Its members get access through the organization.${
          paused > 0 ? ' People marked Paused are not in it: they are kept, but cannot open the board until outside sharing is allowed again.' : ''
        }`;
    paintOwner();
    // The owner's row stays first; the members follow it.
    syncRows(list, rows, sortMembers(s.members).map((m) => m.user.id), makeRow, updateRow, 1);
    invite.recheck(ctx());
    const count = s.members.length + 1;
    part.heading.textContent = count > 1 ? `People · ${count}` : 'People';
  };
  model.on(paint);
  paint();
  return part.el;
}

/** The invite form: username (looked up while typing), role, Invite. */
function inviteForm(model: ShareModel): { el: HTMLElement; input: HTMLInputElement; recheck(ctx: InviteContext): void } {
  const input = textInput({
    name: 'sharedlg-invite-username',
    autocomplete: 'off',
    placeholder: 'Username',
    enterkeyhint: 'send',
    maxlength: '40',
    class: 'sharedlg-invite-input',
  });
  const nameField = field(input, { label: 'Invite someone by username', hideLabel: false });
  nameField.el.classList.add('sharedlg-invite-field');
  const role = select<ShareRole>({ options: ROLE_OPTIONS, value: 'editor', name: 'sharedlg-invite-role' });
  role.el.classList.add('sharedlg-role-select');
  role.input.setAttribute('aria-label', 'What they can do');
  const send = button({ label: 'Invite', kind: 'primary', type: 'submit' });
  send.classList.add('sharedlg-invite-send');
  const lookup = h('div', { class: 'sharedlg-lookup', 'aria-live': 'polite', 'aria-atomic': 'true' });
  const form = h(
    'form',
    { class: 'sharedlg-invite', novalidate: true, dataset: { state: 'empty' } },
    nameField.el,
    h('div', { class: 'sharedlg-invite-controls' }, role.el, send),
    lookup,
  );
  // The label sits above the whole row; the field and its controls line up under it.
  nameField.el.querySelector('label')?.classList.add('sharedlg-invite-label');

  let state: InviteState = INVITE_EMPTY;
  let timer: number | undefined;
  let ctx: InviteContext = { meId: model.me.id, ownerId: model.state.owner.id, members: model.state.sharing.members };

  const paint = (): void => {
    form.dataset.state = state.kind;
    const note = inviteNote(state);
    if (!note) lookup.replaceChildren();
    else if (note.tone === 'person') {
      lookup.replaceChildren(
        h(
          'span',
          { class: 'sharedlg-lookup-person' },
          avatar(note.user, { size: 24, url: model.api.avatarUrl(note.user), decorative: true }),
          h('span', { class: 'sharedlg-lookup-name', text: nameOf(note.user) }),
          h('span', { class: 'sharedlg-lookup-sub', text: note.text }),
        ),
      );
    } else lookup.replaceChildren(h('span', { class: `sharedlg-lookup-text${note.tone === 'problem' ? ' problem' : ''}`, text: note.text }));
    send.disabled = !canInvite(state) && !send.classList.contains('busy');
  };

  const look = (name: string): void => {
    model.api.lookupUser(name).then(
      (user) => {
        state = inviteAnswered(state, name, { user }, ctx);
        paint();
      },
      (error: unknown) => {
        state = inviteAnswered(state, name, { error }, ctx);
        paint();
      },
    );
  };

  input.addEventListener('input', () => {
    nameField.setError('');
    window.clearTimeout(timer);
    state = inviteTyped(input.value);
    paint();
    if (needsLookup(state)) {
      const name = state.name;
      timer = window.setTimeout(() => look(name), LOOKUP_DELAY_MS);
    }
  });

  form.addEventListener('submit', (e) => {
    e.preventDefault();
    if (send.classList.contains('busy')) return;
    if (!canInvite(state)) {
      if (state.kind === 'empty' || state.kind === 'typing') nameField.setError('Type the username of the person to invite.');
      input.focus({ preventScroll: true });
      return;
    }
    const name = 'name' in state ? state.name : '';
    const as = role.value;
    window.clearTimeout(timer);
    nameField.setError('');
    setBusy(send, true, 'Inviting…');
    model.api.sharing.invite(model.boardId, name, as).then(
      (member) => {
        setBusy(send, false);
        model.set({ sharing: withMember(model.state.sharing, member) });
        input.value = '';
        state = INVITE_EMPTY;
        paint();
        model.say(`${nameOf(member.user)} ${member.role === 'editor' ? 'can edit' : 'can view'} now.`, 'ok');
        model.changed();
        input.focus({ preventScroll: true });
      },
      (err: unknown) => {
        setBusy(send, false);
        paint();
        nameField.setError(shareErrorText(err, 'invite'));
        input.focus({ preventScroll: true });
        if (isStale(err)) void model.reload();
      },
    );
  });

  paint();
  return {
    el: form,
    input,
    recheck(next) {
      ctx = next;
      const before = state;
      state = inviteRecheck(state, ctx);
      if (state !== before) paint();
    },
  };
}

