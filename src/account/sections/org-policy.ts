/**
 * The Access and AI tools tabs of an organization: its policy.
 *
 * Access: what members may do with the organization's boards unless set
 * otherwise, whether plain members may add boards to it, and whether its
 * boards may be shared with people outside it. AI tools: one switch per tool.
 * Each choice says in one sentence what it does. Admins change them (they
 * apply at once and are put back when the server refuses); everyone else sees
 * the same settings as plain text.
 */
import { AI_TOOLS, type AiTool } from '../../../server/protocol';
import type { OrgPolicy } from '../../../server/protocol-sharing';
import { h } from '../../ui/dom';
import { badge, button, card, field, inlineStatus, list, note, row, segmented, switchRow, type InlineStatus } from '../page/kit';
import {
  AI_TOOL_INFO,
  createBoardsConsequence,
  DEFAULT_ACCESS_LABEL,
  defaultAccessConsequence,
  effectiveAccess,
  orgErrorText,
  orgRights,
  outsideSharingConsequence,
  toolOn,
  withPolicyTool,
} from './org-logic';
import type { OrgModel } from './org-model';

/** Send a whole policy built from the newest answer; `undo` puts the control back when it is refused. */
function savePolicy(model: OrgModel, status: InlineStatus, change: (policy: OrgPolicy) => OrgPolicy, undo: () => void): void {
  status.say('Saving…');
  model
    .write(() => model.ctx.api.orgs.update(model.orgId, { policy: change(model.detail.policy) }))
    .then(
      (detail) => {
        model.set(detail);
        status.say('Saved', 'ok');
      },
      (err: unknown) => {
        undo();
        if (!model.ctx.failed(err)) status.say(orgErrorText(err, 'policy'), 'problem');
      },
    );
}

const onOff = (on: boolean): HTMLElement => badge(on ? 'On' : 'Off', on ? 'accent' : 'neutral');

export function accessTab(model: OrgModel): Node[] {
  const policy = model.detail.policy;
  const rights = orgRights(model.role);
  const footnote = note(
    'Admins and the owner can always open, change and manage every board of the organization. One person’s access is set on their page under Members, and one board’s in its own sharing.',
  );

  if (!rights.policy) {
    const mine = model.me ? effectiveAccess(model.me, policy) : effectiveAccess({ role: model.role, access: 'default' }, policy);
    const yours =
      mine === 'manage'
        ? 'You can manage every board of the organization.'
        : mine === 'none'
          ? 'You see only the organization’s boards that are shared with you by name.'
          : mine === 'view'
            ? 'You can open every board of the organization, but only look.'
            : 'You can open and change every board of the organization.';
    return [
      card(
        { title: 'Boards', description: 'Set by the organization’s admins.', flush: true, className: 'qwb-org-access' },
        list(
          { label: 'How the organization’s boards are shared' },
          row({ title: 'What members can do with its boards', subtitle: defaultAccessConsequence(policy.defaultAccess), trailing: badge(DEFAULT_ACCESS_LABEL[policy.defaultAccess]) }),
          row({ title: 'Members can add boards', subtitle: createBoardsConsequence(policy.membersCreateBoards), trailing: onOff(policy.membersCreateBoards) }),
          row({ title: 'Sharing outside the organization', subtitle: outsideSharingConsequence(policy.outsideSharing), trailing: onOff(policy.outsideSharing) }),
        ),
      ),
      card({ title: 'Your access' }, note(yours)),
      footnote,
    ];
  }

  const status = inlineStatus('qwb-org-policy-status');
  let shown = policy.defaultAccess;
  const access = segmented<OrgPolicy['defaultAccess']>({
    label: 'What members can do with its boards',
    options: (['none', 'view', 'edit'] as const).map((value) => ({ value, label: DEFAULT_ACCESS_LABEL[value] })),
    value: shown,
    onChange: (next) => {
      const before = shown;
      shown = next;
      accessField.setHint(defaultAccessConsequence(next));
      savePolicy(model, status, (p) => ({ ...p, defaultAccess: next }), () => {
        shown = before;
        access.value = before;
        accessField.setHint(defaultAccessConsequence(before));
      });
    },
  });
  const accessField = field(access.el, { label: 'What members can do with its boards', hint: defaultAccessConsequence(policy.defaultAccess) });

  const create = switchRow({
    label: 'Members can add boards',
    hint: createBoardsConsequence(policy.membersCreateBoards),
    checked: policy.membersCreateBoards,
    onChange: (on) => {
      create.setHint(createBoardsConsequence(on));
      savePolicy(model, status, (p) => ({ ...p, membersCreateBoards: on }), () => {
        create.checked = !on;
        create.setHint(createBoardsConsequence(!on));
      });
    },
  });
  const outside = switchRow({
    label: 'Sharing outside the organization',
    hint: outsideSharingConsequence(policy.outsideSharing),
    checked: policy.outsideSharing,
    onChange: (on) => {
      outside.setHint(outsideSharingConsequence(on));
      savePolicy(model, status, (p) => ({ ...p, outsideSharing: on }), () => {
        outside.checked = !on;
        outside.setHint(outsideSharingConsequence(!on));
      });
    },
  });
  return [
    card(
      { title: 'Boards', description: 'These apply at once to every board of the organization.', actions: [status.el], flush: true, className: 'qwb-org-access' },
      h('div', { class: 'acct-pad' }, accessField.el),
      h('div', { class: 'acct-switches' }, create.el, outside.el),
    ),
    footnote,
  ];
}

export function aiTab(model: OrgModel): Node[] {
  const policy = model.detail.policy;
  const rights = orgRights(model.role);
  const description =
    'A tool turned off here is off on the organization’s boards and with its shared API keys. People can still use it with their own key on their personal boards.';

  if (!rights.policy) {
    const allowed = new Set<AiTool>(model.detail.aiAllowed);
    return [
      card(
        { title: 'AI tools', description, flush: true, className: 'qwb-org-ai' },
        list(
          { label: 'AI tools in the organization' },
          ...AI_TOOLS.map((tool) =>
            row({
              title: AI_TOOL_INFO[tool].label,
              subtitle: AI_TOOL_INFO[tool].hint,
              meta: [allowed.has(tool) === toolOn(policy, tool) ? '' : allowed.has(tool) ? 'On for you' : 'Off for you'].filter((x) => x !== ''),
              trailing: onOff(toolOn(policy, tool)),
            }),
          ),
        ),
      ),
      note('The organization’s admins can turn a tool on or off for one person.'),
    ];
  }

  const status = inlineStatus('qwb-org-ai-status');
  const switches = AI_TOOLS.map((tool) => {
    const sw = switchRow({
      label: AI_TOOL_INFO[tool].label,
      hint: AI_TOOL_INFO[tool].hint,
      checked: toolOn(policy, tool),
      onChange: (on) => savePolicy(model, status, (p) => withPolicyTool(p, tool, on), () => (sw.checked = !on)),
    });
    sw.el.dataset.tool = tool;
    return sw.el;
  });
  const toMembers = button({ label: 'Open members', icon: 'people', small: true, onClick: () => model.showTab('members') });
  return [
    card({ title: 'AI tools', description, actions: [status.el], flush: true, className: 'qwb-org-ai' }, h('div', { class: 'acct-switches' }, ...switches)),
    card(
      { title: 'For one person', description: 'A tool can be turned on or off for one member, whatever is set here: open their page under Members.' },
      h('div', { class: 'acct-inline' }, toMembers),
    ),
  ];
}
