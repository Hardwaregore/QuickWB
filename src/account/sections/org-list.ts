/**
 * The first page of Organizations: invitations waiting for an answer (on
 * top, with who sent them, Accept and Decline), the organizations the user is
 * in (role and member count; a row opens the organization in place), and
 * "New organization", which opens a small form above the list.
 */
import type { OrgSummary } from '../../../server/protocol-sharing';
import { ORG_NAME_MAX } from '../../../server/protocol-sharing';
import { h } from '../../ui/dom';
import { icon } from '../../ui/icons';
import { count } from '../page/format';
import { badge, button, card, cardFooter, emptyState, field, inlineStatus, list, loader, person, row, sectionHeader, setBusy, skeleton, textInput } from '../page/kit';
import type { SectionContext } from './index';
import { checkOrgName, orgErrorText, ROLE_LABEL, roleTone, splitOrgs } from './org-logic';
import { orgNames } from './org-model';
import './org.css';

export function mountOrgList(container: HTMLElement, ctx: SectionContext): () => void {
  const newButton = button({ label: 'New organization', kind: 'primary', icon: 'plus' });
  const header = sectionHeader({
    title: 'Organizations',
    description: 'A group of people, such as a class or a team, who share boards and can share Claude API keys.',
    actions: [newButton],
  });

  // ------------------------------------------------------------ new organization
  const nameInput = textInput({ name: 'org-name', autocomplete: 'off', autocapitalize: 'words', maxlength: String(ORG_NAME_MAX), placeholder: 'Maths club' });
  const nameField = field(nameInput, { label: 'Name', hint: 'A class, a team or a club. You can rename it later.', narrow: true });
  const create = button({ label: 'Create organization', kind: 'primary', type: 'submit' });
  const cancel = button({ label: 'Cancel', kind: 'quiet' });
  const createStatus = inlineStatus();
  const form = h('form', { class: 'acct-form qwb-org-create', novalidate: true }, nameField.el, cardFooter(createStatus.el, cancel, create));
  const createCard = card({ title: 'New organization', description: 'You will be its owner. Invite people once it is made.' }, form);
  createCard.hidden = true;
  const openForm = (): void => {
    createCard.hidden = false;
    newButton.hidden = true;
    nameInput.focus();
  };
  const closeForm = (): void => {
    createCard.hidden = true;
    newButton.hidden = false;
    nameInput.value = '';
    nameField.setError('');
    ctx.dirty('org-create', false);
    newButton.focus({ preventScroll: true });
  };
  newButton.addEventListener('click', openForm);
  cancel.addEventListener('click', closeForm);
  nameInput.addEventListener('input', () => {
    nameField.setError('');
    ctx.dirty('org-create', nameInput.value.trim() !== '');
  });
  form.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && nameInput.value === '') {
      e.preventDefault();
      closeForm();
    }
  });
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    if (create.classList.contains('busy')) return;
    const checked = checkOrgName(nameInput.value);
    if (!checked.ok) {
      nameField.setError(checked.reason);
      nameInput.focus();
      return;
    }
    setBusy(create, true, 'Creating…');
    void ctx.api.orgs.create(checked.name).then(
      (org) => {
        orgNames.set(org.id, org.name);
        ctx.dirty('org-create', false);
        ctx.open('organizations', [org.id]);
      },
      (err: unknown) => {
        setBusy(create, false);
        if (!ctx.failed(err)) nameField.setError(orgErrorText(err, 'create'));
      },
    );
  });

  // ------------------------------------------------------------ the lists
  const said = inlineStatus('qwb-org-said');

  const invitationCard = (org: OrgSummary): HTMLElement => {
    const accept = button({ label: 'Accept', kind: 'primary' });
    const decline = button({ label: 'Decline', kind: 'quiet' });
    accept.setAttribute('aria-label', `Accept the invitation to ${org.name}`);
    decline.setAttribute('aria-label', `Decline the invitation to ${org.name}`);
    const error = h('p', { class: 'acct-error', role: 'alert', hidden: true });
    const fail = (err: unknown): void => {
      if (ctx.failed(err)) return;
      error.textContent = orgErrorText(err, 'answer');
      error.hidden = false;
    };
    accept.addEventListener('click', () => {
      error.hidden = true;
      setBusy(accept, true, 'Joining…');
      decline.disabled = true;
      void ctx.api.orgs.accept(org.id).then(
        () => {
          said.say(`You joined ${org.name}.`, 'ok', true);
          void lists.reload();
        },
        (err: unknown) => {
          setBusy(accept, false);
          decline.disabled = false;
          fail(err);
        },
      );
    });
    decline.addEventListener('click', () => {
      void ctx
        .confirm({
          title: `Decline the invitation to ${org.name}?`,
          message: 'To join later, someone in the organization has to invite you again.',
          confirmLabel: 'Decline invitation',
        })
        .then((ok) => {
          if (!ok) return;
          error.hidden = true;
          setBusy(decline, true);
          accept.disabled = true;
          void ctx.api.orgs.decline(org.id).then(
            () => {
              said.say(`Declined the invitation to ${org.name}.`, 'ok', true);
              void lists.reload();
            },
            (err: unknown) => {
              setBusy(decline, false);
              accept.disabled = false;
              fail(err);
            },
          );
        });
    });
    const inviter = org.invitedBy;
    const as = org.role === 'admin' ? 'as an admin' : 'as a member';
    return card(
      {
        title: `Invitation to ${org.name}`,
        description: `${count(org.members, 'member', 'members')}. Joining lets you open its boards and use the API keys it shares.`,
        className: 'qwb-org-invitation',
      },
      inviter
        ? person(inviter, { url: ctx.api.avatarUrl(inviter), detail: `Invited you ${as}` })
        : h('p', { class: 'acct-note', text: `You are invited ${as}.` }),
      error,
      cardFooter(decline, accept),
    );
  };

  const orgRow = (org: OrgSummary): HTMLLIElement =>
    row({
      leading: icon('building', 20),
      title: org.name,
      subtitle: count(org.members, 'member', 'members'),
      meta: [badge(ROLE_LABEL[org.role], roleTone(org.role))],
      onOpen: () => ctx.open('organizations', [org.id]),
    });

  const lists = loader<OrgSummary[]>({
    load: () => ctx.api.orgs.list(),
    failed: ctx.failed,
    problem: 'Could not load your organizations.',
    skeleton: () => card({ flush: true }, skeleton({ rows: 3 })),
    render: (orgs) => {
      for (const org of orgs) orgNames.set(org.id, org.name);
      const { invitations, memberships } = splitOrgs(orgs);
      const out: Node[] = [];
      if (invitations.length > 0) {
        out.push(h('div', { class: 'qwb-org-invitations', role: 'group', 'aria-label': 'Invitations' }, ...invitations.map(invitationCard)));
      }
      if (memberships.length > 0) {
        out.push(card({ title: 'Your organizations', flush: true, className: 'qwb-org-list' }, list({ label: 'Your organizations' }, ...memberships.map(orgRow))));
      } else {
        out.push(
          card(
            { className: 'qwb-org-list' },
            emptyState({
              icon: 'building',
              title: 'You are not in an organization',
              text:
                invitations.length > 0
                  ? 'Accept an invitation above, or make your own organization for a class or a team.'
                  : 'When someone invites you to one, it shows up here. You can also make your own for a class or a team.',
            }),
          ),
        );
      }
      return out;
    },
  });

  container.append(header, createCard, h('div', { class: 'acct-org-said' }, said.el), lists.el);
  return () => undefined;
}
