/**
 * The Settings tab of an organization: its name (admins rename it), leaving
 * it (anyone but the owner, who is told why not), and deleting it (the owner
 * only, after typing its name: its boards go back to their owners and its
 * shared API keys are deleted).
 */
import { ORG_NAME_MAX } from '../../../server/protocol-sharing';
import { h } from '../../ui/dom';
import { count } from '../page/format';
import { badge, button, card, cardFooter, facts, field, inlineStatus, note, setBusy, textInput } from '../page/kit';
import { checkOrgName, orgErrorText, orgRights, ROLE_LABEL, roleTone } from './org-logic';
import type { OrgModel } from './org-model';

export function settingsTab(model: OrgModel): Node[] {
  const rights = orgRights(model.role);
  const out: Node[] = [];
  out.push(rights.rename ? nameCard(model) : aboutCard(model));

  // ---------------------------------------------------------------- leave
  if (rights.leave) {
    const leave = button({ label: 'Leave organization', kind: 'quiet-danger', icon: 'signout' });
    leave.classList.add('qwb-org-leave');
    const status = inlineStatus();
    leave.addEventListener('click', () => {
      const org = model.detail.org.name;
      void model.ctx
        .confirm({
          title: `Leave ${org}?`,
          message:
            'You lose access to its boards and shared API keys. The boards you own leave the organization with you and become your personal boards again, and the API keys you shared with it are deleted. To come back, someone has to invite you again.',
          confirmLabel: 'Leave organization',
          danger: true,
        })
        .then((ok) => {
          if (!ok) return;
          setBusy(leave, true, 'Leaving…');
          model
            .write(() => model.ctx.api.orgs.removeMember(model.orgId, model.meId))
            .then(
              () => {
                model.ctx.dirty('org-name', false);
                model.ctx.toast(`You left ${org}.`);
                model.openList();
              },
              (err: unknown) => {
                setBusy(leave, false);
                if (!model.ctx.failed(err)) status.say(orgErrorText(err, 'leave'), 'problem');
              },
            );
        });
    });
    out.push(
      card(
        { title: 'Leave organization', description: 'Your boards in it leave with you. You need a new invitation to come back.', className: 'qwb-org-leave-card' },
        cardFooter(status.el, leave),
      ),
    );
  } else {
    out.push(card({ title: 'Leave organization', className: 'qwb-org-leave-card' }, note(rights.leaveReason)));
  }

  // ---------------------------------------------------------------- delete
  if (model.role === 'owner') {
    const remove = button({ label: 'Delete organization', kind: 'danger', icon: 'trash' });
    remove.classList.add('qwb-org-delete');
    const status = inlineStatus();
    remove.addEventListener('click', () => {
      const org = model.detail.org.name;
      void model.ctx
        .confirm({
          title: `Delete ${org}?`,
          message:
            'Its boards go back to the people who own them, as personal boards. Its shared API keys are deleted, and its members lose access to the boards they do not own. This cannot be undone.',
          confirmLabel: 'Delete organization',
          danger: true,
          typed: org,
        })
        .then((ok) => {
          if (!ok) return;
          setBusy(remove, true, 'Deleting…');
          model
            .write(() => model.ctx.api.orgs.remove(model.orgId))
            .then(
              () => {
                model.ctx.dirty('org-name', false);
                model.ctx.toast(`Deleted ${org}.`);
                model.openList();
              },
              (err: unknown) => {
                setBusy(remove, false);
                if (!model.ctx.failed(err)) status.say(orgErrorText(err, 'delete'), 'problem');
              },
            );
        });
    });
    out.push(
      card(
        {
          title: 'Delete organization',
          description: 'Its boards go back to their owners as personal boards, and its shared API keys are deleted. This cannot be undone.',
          tone: 'danger',
          className: 'qwb-org-delete-card',
        },
        cardFooter(status.el, remove),
      ),
    );
  }
  return out;
}

function aboutCard(model: OrgModel): HTMLElement {
  const body = h('div');
  const paint = (): void => {
    const d = model.detail;
    body.replaceChildren(
      facts([
        { label: 'Name', value: d.org.name },
        { label: 'Your role', value: badge(ROLE_LABEL[d.org.role], roleTone(d.org.role)) },
        { label: 'Members', value: count(d.org.members, 'member', 'members') },
      ]),
    );
  };
  model.on(paint);
  paint();
  return card({ title: 'About' }, body, note('Only the organization’s owner and admins can rename it.'));
}

function nameCard(model: OrgModel): HTMLElement {
  const ctx = model.ctx;
  const input = textInput({ name: 'org-name', autocomplete: 'off', autocapitalize: 'words', maxlength: String(ORG_NAME_MAX) });
  input.value = model.detail.org.name;
  const made = field(input, { label: 'Organization name', hint: 'What members see in their list of organizations and on its boards.', narrow: true });
  const status = inlineStatus();
  const save = button({ label: 'Save name', kind: 'primary', type: 'submit', disabled: true });
  const changed = (): boolean => {
    const checked = checkOrgName(input.value);
    return checked.ok ? checked.name !== model.detail.org.name : input.value.trim() !== model.detail.org.name;
  };
  const sync = (): void => {
    save.disabled = !changed();
    ctx.dirty('org-name', changed());
  };
  input.addEventListener('input', () => {
    made.setError('');
    sync();
  });
  // Renamed elsewhere (another tab of this page): show it unless something is being typed.
  model.on((next, previous) => {
    if (next.org.name !== previous.org.name && input.value.trim() === previous.org.name) input.value = next.org.name;
    sync();
  });
  const form = h('form', { class: 'acct-form qwb-org-rename', novalidate: true }, made.el, cardFooter(status.el, save));
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    if (!changed() || save.classList.contains('busy')) return;
    const checked = checkOrgName(input.value);
    if (!checked.ok) {
      made.setError(checked.reason);
      return;
    }
    setBusy(save, true, 'Saving…');
    model
      .write(() => ctx.api.orgs.update(model.orgId, { name: checked.name }))
      .then(
        (detail) => {
          input.value = detail.org.name;
          model.set(detail);
          status.say('Saved', 'ok');
        },
        (err: unknown) => {
          if (!ctx.failed(err)) made.setError(orgErrorText(err, 'rename'));
        },
      )
      .finally(() => {
        setBusy(save, false);
        sync();
      });
  });
  return card({ title: 'Name' }, form);
}
