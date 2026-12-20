/**
 * The Members tab of an organization and each member's own page.
 *
 * The tab: inviting someone by username (looked up first, so the admin sees
 * the picture and name of who they are about to invite), everyone in the
 * organization with their role, their access to its boards and their own AI
 * switches, and the invitations still waiting (admins only; plain members see
 * active members). A row opens that member's page when there is something
 * the caller may change there.
 *
 * A member's page: their role (the owner switches member / admin, or hands
 * the organization over), their access to the organization's boards, their
 * AI switches (each tool follows the organization unless set here), and
 * removing them. Leaving is in Settings. Changes apply at once and are taken
 * back on screen when the server refuses them.
 */
import { AI_TOOLS, type AiTool, type PublicUser } from '../../../server/protocol';
import type { MemberAccess, OrgMember } from '../../../server/protocol-sharing';
import { h } from '../../ui/dom';
import { formatAgo, formatDay } from '../page/format';
import {
  badge,
  button,
  card,
  cardFooter,
  emptyState,
  facts,
  field,
  fieldRow,
  fill,
  inlineStatus,
  list,
  note,
  person,
  row,
  segmented,
  select,
  setBusy,
  textInput,
  type Segmented,
} from '../page/kit';
import {
  accessConsequence,
  accessFact,
  accessOptions,
  AI_TOOL_INFO,
  aiFact,
  checkUsername,
  FILTER_FROM,
  filterMembers,
  findMember,
  groupMembers,
  memberRights,
  memberToolState,
  nameOf,
  orgErrorText,
  orgRights,
  ROLE_LABEL,
  roleTone,
  toolOn,
  withMember,
  withoutMember,
  withToolState,
  type ToolState,
} from './org-logic';
import type { OrgModel } from './org-model';

// ------------------------------------------------------------------ the tab

export function membersTab(model: OrgModel): Node[] {
  const out: Node[] = [];
  const rights = orgRights(model.role);
  if (rights.invite) out.push(inviteCard(model));

  const query = textInput({ type: 'search', name: 'org-member-filter', autocomplete: 'off', placeholder: 'Name or username', enterkeyhint: 'search' });
  const filterField = field(query, { label: 'Find a member', hideLabel: true });
  const filterBox = h('div', { class: 'acct-pad acct-org-filter' }, filterField.el);
  const activeList = h('div', { class: 'acct-org-members' });
  const activeCard = card({ title: 'Members', flush: true, className: 'qwb-org-members' }, filterBox, activeList);
  const invitedList = h('div');
  const invitedCard = card(
    { title: 'Invitations waiting', description: 'They are not members until they accept.', flush: true, className: 'qwb-org-invited' },
    invitedList,
  );

  const memberRow = (m: OrgMember): HTMLLIElement => {
    const mine = memberRights({ userId: model.meId, role: model.role, ownerBanned: model.detail.ownerBanned }, m);
    const policy = model.detail.policy;
    // Owner and admins stand out; a plain member needs no badge.
    const meta: (string | HTMLElement)[] = m.role === 'member' ? [] : [badge(ROLE_LABEL[m.role], roleTone(m.role))];
    const self = m.user.id === model.meId;
    if (self) meta.push(badge('You'));
    // Admins see everyone's settings; a plain member sees their own.
    if (rights.invite || self) {
      meta.push(accessFact(m, policy, self ? 'you' : 'them'));
      const ai = aiFact(m, policy, self ? 'you' : 'them');
      if (ai) meta.push(ai);
    }
    const li = row({
      title: person(m.user, { url: model.ctx.api.avatarUrl(m.user) }),
      meta,
      onOpen: mine.any ? () => model.openMember(m.user.id) : undefined,
    });
    li.dataset.userId = m.user.id;
    return li;
  };

  const invitedRow = (m: OrgMember): HTMLLIElement => {
    const mine = memberRights({ userId: model.meId, role: model.role, ownerBanned: model.detail.ownerBanned }, m);
    const li = row({
      title: person(m.user, { url: model.ctx.api.avatarUrl(m.user) }),
      meta: [badge('Invited', 'accent'), `As ${m.role === 'admin' ? 'an admin' : 'a member'}`, m.joinedAt > 0 ? `Sent ${formatAgo(m.joinedAt, Date.now())}` : ''].filter(
        (x) => x !== '',
      ),
      onOpen: mine.any ? () => model.openMember(m.user.id) : undefined,
    });
    li.dataset.userId = m.user.id;
    return li;
  };

  const paint = (): void => {
    const { active, invited } = groupMembers(model.detail.members);
    filterBox.hidden = active.length < FILTER_FROM;
    const shown = filterBox.hidden ? active : filterMembers(active, query.value);
    if (active.length === 0) {
      fill(activeList, emptyState({ icon: 'people', title: 'No members to show', text: 'Members appear here once they accept their invitation.' }));
    } else if (shown.length === 0) {
      fill(activeList, emptyState({ icon: 'search', title: `No member matches “${query.value.trim()}”`, text: 'Try part of their name or username.' }));
    } else {
      fill(activeList, list({ label: `Members of ${model.detail.org.name}` }, ...shown.map(memberRow)));
    }
    const heading = activeCard.querySelector('.acct-card-title');
    if (heading) heading.textContent = active.length > 1 ? `Members · ${active.length}` : 'Members';
    invitedCard.hidden = invited.length === 0;
    fill(invitedList, invited.length > 0 ? list({ label: 'Invitations waiting' }, ...invited.map(invitedRow)) : null);
  };
  query.addEventListener('input', paint);
  model.on(paint);
  paint();

  out.push(activeCard, invitedCard);
  if (!rights.invite) out.push(note('Only the organization’s owner and admins can invite people.'));
  return out;
}

/** Invite by username: look the person up, show who it is, then send the invitation. */
function inviteCard(model: OrgModel): HTMLElement {
  const ctx = model.ctx;
  const rights = orgRights(model.role);
  const input = textInput({ name: 'org-invite-username', autocomplete: 'off', placeholder: 'username', enterkeyhint: 'search' });
  const nameField = field(input, { label: 'Username', hint: 'The name they sign in with.' });
  const role = select<'member' | 'admin'>({
    name: 'org-invite-role',
    options: [
      { value: 'member', label: 'Member' },
      { value: 'admin', label: 'Admin' },
    ],
    value: 'member',
  });
  const roleField = rights.inviteAdmins ? field(role.el, { label: 'Role', hint: 'Admins can invite people and change settings.' }) : null;
  const status = inlineStatus('qwb-org-invited-status');
  const find = button({ label: 'Find', kind: 'primary', type: 'submit', icon: 'search' });
  const preview = h('div', { class: 'acct-org-preview', hidden: true });
  const footer = cardFooter(status.el, find);
  const form = h('form', { class: 'acct-form qwb-org-invite', novalidate: true }, fieldRow(nameField.el, roleField?.el ?? null), preview, footer);

  let found: PublicUser | null = null;
  const reset = (): void => {
    found = null;
    preview.hidden = true;
    fill(preview);
    find.hidden = false;
    footer.hidden = false;
  };
  input.addEventListener('input', () => {
    nameField.setError('');
    if (found) reset();
  });
  role.input.addEventListener('change', () => {
    if (found) showFound(found);
  });

  const send = async (user: PublicUser, sendButton: HTMLButtonElement): Promise<void> => {
    const as = roleField ? role.value : 'member';
    setBusy(sendButton, true, 'Inviting…');
    try {
      const member = await model.write(() => ctx.api.orgs.invite(model.orgId, user.username, as));
      model.set(withMember(model.detail, member));
      reset();
      input.value = '';
      role.value = 'member';
      status.say(`Invited ${nameOf(user)}. They see the invitation the next time they open QuickWB.`, 'ok', true);
      input.focus({ preventScroll: true });
    } catch (err) {
      setBusy(sendButton, false);
      if (ctx.failed(err)) return;
      reset();
      nameField.setError(orgErrorText(err, 'invite'));
      input.focus({ preventScroll: true });
    }
  };

  function showFound(user: PublicUser): void {
    found = user;
    const as = roleField ? role.value : 'member';
    const cancel = button({ label: 'Cancel', kind: 'quiet', onClick: () => (reset(), input.focus()) });
    const go = button({ label: `Invite ${nameOf(user)}`, kind: 'primary' });
    go.classList.add('qwb-org-send-invite');
    go.addEventListener('click', () => void send(user, go));
    fill(
      preview,
      h('div', { class: 'acct-org-preview-who' }, person(user, { url: ctx.api.avatarUrl(user), size: 40 })),
      h('p', { class: 'acct-note', text: `They join as ${as === 'admin' ? 'an admin' : 'a member'} once they accept.` }),
      h('div', { class: 'acct-card-foot' }, cancel, go),
    );
    preview.hidden = false;
    find.hidden = true;
    footer.hidden = true;
    go.focus({ preventScroll: true });
    preview.scrollIntoView({ block: 'nearest' });
  }

  form.addEventListener('submit', (e) => {
    e.preventDefault();
    if (find.classList.contains('busy') || found) return;
    status.say('');
    const checked = checkUsername(input.value);
    if (!checked.ok) {
      nameField.setError(checked.reason);
      input.focus();
      return;
    }
    if (checked.username === ctx.user.username.toLowerCase()) {
      nameField.setError('That is you.');
      return;
    }
    const already = model.detail.members.find((m) => m.user.username.toLowerCase() === checked.username);
    if (already) {
      nameField.setError(already.status === 'invited' ? 'They are already invited.' : 'They are already a member.');
      return;
    }
    setBusy(find, true, 'Finding…');
    ctx.api.lookupUser(checked.username).then(
      (user) => {
        setBusy(find, false);
        showFound(user);
      },
      (err: unknown) => {
        setBusy(find, false);
        if (!ctx.failed(err)) nameField.setError(orgErrorText(err, 'lookup'));
      },
    );
  });

  return card(
    {
      title: 'Invite someone',
      description: rights.inviteAdmins ? 'They need a QuickWB account on this server.' : 'They need a QuickWB account on this server. Only the owner can add admins.',
    },
    form,
  );
}

// ------------------------------------------------------------------ a member's page

export function memberPage(model: OrgModel, userId: string, head: { title: HTMLElement; lead: HTMLElement }): Node[] {
  const ctx = model.ctx;
  const initial = findMember(model.detail, userId)!;
  const rights = memberRights({ userId: model.meId, role: model.role, ownerBanned: model.detail.ownerBanned }, initial);
  const self = userId === model.meId;
  const who = self ? 'you' : nameOf(initial.user);
  const out: Node[] = [];

  /** The member as the server last answered. */
  const current = (): OrgMember => findMember(model.detail, userId) ?? initial;
  const apply = (member: OrgMember): void => model.set(withMember(model.detail, member));

  // ---------------------------------------------------------------- who
  const summary = h('div');
  const paintSummary = (): void => {
    const m = current();
    // The role has its own card when it can be changed here.
    const role = rights.role ? [] : [{ label: 'Role', value: h('span', { class: 'acct-inline' }, badge(ROLE_LABEL[m.role], roleTone(m.role)), self ? badge('You') : null) }];
    fill(
      summary,
      facts([
        ...role,
        m.status === 'invited'
          ? { label: 'Status', value: h('span', { class: 'acct-inline' }, badge('Invited', 'accent'), h('span', { text: `Sent ${formatDay(m.joinedAt)}` })) }
          : { label: 'Member since', value: formatDay(m.joinedAt) || 'Unknown' },
      ]),
    );
    head.title.textContent = nameOf(m.user);
  };
  paintSummary();
  model.on(paintSummary);
  out.push(card({ className: 'qwb-org-member' }, summary));

  // ---------------------------------------------------------------- role
  if (rights.role) {
    const status = inlineStatus();
    let shown = initial.role === 'admin' ? 'admin' : 'member';
    const choice: Segmented<'member' | 'admin'> = segmented<'member' | 'admin'>({
      label: 'Role',
      options: [
        { value: 'member', label: 'Member' },
        { value: 'admin', label: 'Admin' },
      ],
      value: shown as 'member' | 'admin',
      onChange: (next) => {
        const before = shown as 'member' | 'admin';
        shown = next;
        status.say('Saving…');
        model
          .write(() => ctx.api.orgs.updateMember(model.orgId, userId, { role: next }))
          .then(
            (member) => {
              apply(member);
              status.say('Saved', 'ok');
            },
            (err: unknown) => {
              shown = before;
              choice.value = before;
              if (!ctx.failed(err)) status.say(orgErrorText(err, 'change'), 'problem');
            },
          );
      },
    });
    const parts: Node[] = [
      field(choice.el, { label: 'Role', hint: 'Admins can invite and remove members, change the organization’s settings and manage all of its boards.' }).el,
    ];
    const foot: Node[] = [status.el];
    if (rights.makeOwner) {
      const handOver = button({ label: 'Make owner', icon: 'shield' });
      handOver.classList.add('qwb-org-make-owner');
      handOver.addEventListener('click', () => {
        const name = nameOf(current().user);
        void ctx
          .confirm({
            title: `Make ${name} the owner?`,
            message: `${name} becomes the owner of ${model.detail.org.name} and you become an admin. Only the owner can change roles, add admins and delete the organization, so only ${name} can undo this.`,
            confirmLabel: 'Make owner',
            danger: true,
          })
          .then((ok) => {
            if (!ok) return;
            setBusy(handOver, true);
            status.say('Saving…');
            void (async () => {
              try {
                await model.write(() => ctx.api.orgs.updateMember(model.orgId, userId, { role: 'owner' }));
              } catch (err) {
                setBusy(handOver, false);
                if (!ctx.failed(err)) status.say(orgErrorText(err, 'change'), 'problem');
                return;
              }
              ctx.toast(`${name} is now the owner of ${model.detail.org.name}.`);
              // Your own role changed too: the page is drawn again for it.
              try {
                await model.reload();
              } catch (err) {
                if (!ctx.failed(err)) model.openMembers();
              }
            })();
          });
      });
      foot.push(handOver);
    }
    parts.push(cardFooter(...foot));
    out.push(card({ title: 'Role', description: rights.makeOwner ? 'Making them the owner hands the organization over to them.' : undefined }, ...parts));
  }

  // ---------------------------------------------------------------- taking over
  if (rights.takeOver) {
    const status = inlineStatus();
    const take = button({ label: 'Take over as owner', icon: 'shield' });
    take.classList.add('qwb-org-take-over');
    take.addEventListener('click', () => {
      const org = model.detail.org.name;
      void ctx
        .confirm({
          title: `Become the owner of ${org}?`,
          message: `The owner’s account is suspended, so nobody can change roles, add admins or delete ${org}. You become its owner, and the old owner becomes an admin.`,
          confirmLabel: 'Take over',
          danger: true,
        })
        .then((ok) => {
          if (!ok) return;
          setBusy(take, true);
          status.say('Saving…');
          void (async () => {
            try {
              await model.write(() => ctx.api.orgs.updateMember(model.orgId, userId, { role: 'owner' }));
            } catch (err) {
              setBusy(take, false);
              if (!ctx.failed(err)) status.say(orgErrorText(err, 'change'), 'problem');
              return;
            }
            ctx.toast(`You are now the owner of ${org}.`);
            // Your role changed: the page is drawn again for it.
            try {
              await model.reload();
            } catch (err) {
              if (!ctx.failed(err)) model.openMembers();
            }
          })();
        });
    });
    out.push(
      card(
        { title: 'Ownership', description: 'The owner’s account is suspended. As an admin you can take the organization over.' },
        cardFooter(status.el, take),
      ),
    );
  }

  // ---------------------------------------------------------------- boards
  if (initial.status === 'active') {
    // Drawn again when their role changes: admins manage every board, so a member's access stops applying.
    const slot = h('div', { class: 'acct-org-boards' });
    let drawn: OrgMember['role'] | null = null;
    const paintBoards = (): void => {
      const m = current();
      if (m.role === drawn) return;
      drawn = m.role;
      const can = memberRights({ userId: model.meId, role: model.role, ownerBanned: model.detail.ownerBanned }, m).access;
      fill(
        slot,
        m.role !== 'member'
          ? card(
              { title: 'Boards' },
              note(
                `As ${m.role === 'owner' ? 'the owner' : 'an admin'}, ${self ? 'you' : nameOf(m.user)} can open, change and manage every board of the organization.`,
              ),
            )
          : can
            ? accessCard(model, userId)
            : null,
      );
    };
    paintBoards();
    model.on(paintBoards);
    out.push(slot);
  }

  // ---------------------------------------------------------------- AI
  if (rights.ai) out.push(aiCard(model, userId, self));

  // ---------------------------------------------------------------- remove
  if (rights.remove) {
    const invited = initial.status === 'invited';
    const remove = button({ label: invited ? 'Take back invitation' : 'Remove from organization', kind: invited ? 'quiet-danger' : 'danger' });
    remove.classList.add('qwb-org-remove');
    const status = inlineStatus();
    remove.addEventListener('click', () => {
      const m = current();
      const name = nameOf(m.user);
      const org = model.detail.org.name;
      void ctx
        .confirm(
          invited
            ? {
                title: `Take back the invitation to ${name}?`,
                message: `${name} can no longer join ${org} with it. You can invite them again later.`,
                confirmLabel: 'Take back invitation',
                danger: true,
              }
            : {
                title: `Remove ${name} from ${org}?`,
                message: `They lose access to the organization’s boards and shared API keys. The boards they own leave the organization with them and become their personal boards again, and the API keys they shared with it are deleted.`,
                confirmLabel: 'Remove member',
                danger: true,
                typed: m.user.username,
              },
        )
        .then((ok) => {
          if (!ok) return;
          setBusy(remove, true);
          model
            .write(() => ctx.api.orgs.removeMember(model.orgId, userId))
            .then(
              () => {
                model.set(withoutMember(model.detail, userId));
                ctx.toast(invited ? `Took back the invitation to ${name}.` : `Removed ${name} from ${org}.`);
                model.openMembers();
              },
              (err: unknown) => {
                setBusy(remove, false);
                if (!ctx.failed(err)) status.say(orgErrorText(err, 'remove'), 'problem');
              },
            );
        });
    });
    out.push(
      card(
        invited
          ? { title: 'Invitation', description: `Sent ${formatDay(initial.joinedAt)}. Until ${who} accepts, nothing is shared with them.` }
          : { title: 'Remove from organization', description: 'Their boards in the organization leave it with them, and the API keys they shared with it are deleted.', tone: 'danger' },
        cardFooter(status.el, remove),
      ),
    );
  }

  if (rights.leave) out.push(note('To leave the organization, open its Settings tab.'));
  return out;
}

/** A plain member's access to every board of the organization. */
function accessCard(model: OrgModel, userId: string): HTMLElement {
  const ctx = model.ctx;
  const m = findMember(model.detail, userId)!;
  const status = inlineStatus();
  let shown: MemberAccess = m.access;
  const choice = select<MemberAccess>({ name: 'org-member-access', options: accessOptions(model.detail.policy), value: m.access });
  const made = field(choice.el, { label: 'What they can do with its boards', hint: accessConsequence(m.access, model.detail.policy), narrow: true });
  choice.input.addEventListener('change', () => {
    const next = choice.value;
    const before = shown;
    shown = next;
    made.setHint(accessConsequence(next, model.detail.policy));
    status.say('Saving…');
    model
      .write(() => ctx.api.orgs.updateMember(model.orgId, userId, { access: next }))
      .then(
        (member) => {
          model.set(withMember(model.detail, member));
          status.say('Saved', 'ok');
        },
        (err: unknown) => {
          shown = before;
          choice.value = before;
          made.setHint(accessConsequence(before, model.detail.policy));
          if (!ctx.failed(err)) status.say(orgErrorText(err, 'change'), 'problem');
        },
      );
  });
  return card(
    { title: 'Boards', description: 'Their access to every board of the organization. One board can still be set differently in its own sharing.', actions: [status.el] },
    made.el,
  );
}

const TOOL_OPTIONS: readonly { value: ToolState; label: string }[] = [
  { value: 'default', label: 'Default' },
  { value: 'on', label: 'On' },
  { value: 'off', label: 'Off' },
];

/** One person's AI switches: each tool follows the organization unless set here. */
function aiCard(model: OrgModel, userId: string, self: boolean): HTMLElement {
  const ctx = model.ctx;
  const status = inlineStatus();
  const hintFor = (tool: AiTool): string =>
    `${AI_TOOL_INFO[tool].hint} Default follows the organization, which has it ${toolOn(model.detail.policy, tool) ? 'on' : 'off'}.`;
  const rows = AI_TOOLS.map((tool) => {
    const m = findMember(model.detail, userId)!;
    let shown = memberToolState(m, tool);
    const choice: Segmented<ToolState> = segmented<ToolState>({
      label: AI_TOOL_INFO[tool].label,
      options: TOOL_OPTIONS,
      value: shown,
      onChange: (next) => {
        const before = shown;
        shown = next;
        status.say('Saving…');
        model
          .write(() => {
            // Built from the newest answer, so two quick changes do not undo each other.
            const latest = findMember(model.detail, userId) ?? m;
            return ctx.api.orgs.updateMember(model.orgId, userId, { ai: withToolState(latest.ai, tool, next) });
          })
          .then(
            (member) => {
              model.set(withMember(model.detail, member));
              status.say('Saved', 'ok');
            },
            (err: unknown) => {
              shown = before;
              choice.value = before;
              if (!ctx.failed(err)) status.say(orgErrorText(err, 'change'), 'problem');
            },
          );
      },
    });
    choice.el.dataset.tool = tool;
    return field(choice.el, { label: AI_TOOL_INFO[tool].label, hint: hintFor(tool) }).el;
  });
  return card(
    {
      title: 'AI tools',
      description: `${self ? 'For you' : 'For them'} on the organization’s boards and with its shared API keys. Their own key on their personal boards is not affected.`,
      actions: [status.el],
      className: 'qwb-org-member-ai',
    },
    h('div', { class: 'acct-form' }, ...rows),
  );
}
