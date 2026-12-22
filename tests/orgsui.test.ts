// The DOM-free parts of the account page's Organizations section
// (src/account/sections/org-logic.ts) and the home page's invitation notices
// (src/account/orgnotices.ts).
import { describe, expect, it } from 'vitest';
import type { PublicUser } from '../server/protocol';
import { DEFAULT_ORG_POLICY, ORG_NAME_MAX, type OrgDetail, type OrgMember, type OrgPolicy, type OrgSummary } from '../server/protocol-sharing';
import { ApiFailure } from '../src/account/api';
import { invitationText, orgInvitationNotices } from '../src/account/orgnotices';
import {
  accessConsequence,
  accessFact,
  accessOptions,
  aiFact,
  aiScope,
  checkOrgName,
  checkUsername,
  effectiveAccess,
  filterMembers,
  groupMembers,
  memberRights,
  memberToolState,
  orgErrorText,
  orgGone,
  orgRights,
  pathOf,
  placeOf,
  serial,
  splitOrgs,
  toolOn,
  toolOnFor,
  withMember,
  withoutMember,
  withPolicyTool,
  withToolState,
} from '../src/account/sections/org-logic';

const user = (id: string, displayName = ''): PublicUser => ({ id, username: id, displayName, avatar: 0 });
const member = (id: string, role: OrgMember['role'], o: Partial<OrgMember> = {}): OrgMember => ({
  user: user(id, o.user?.displayName ?? ''),
  role,
  status: 'active',
  access: 'default',
  ai: {},
  joinedAt: 1,
  ...o,
});
const summary = (id: string, o: Partial<OrgSummary> = {}): OrgSummary => ({ id, name: id, role: 'member', status: 'active', members: 1, invitedBy: null, ...o });
const detail = (members: OrgMember[], policy: OrgPolicy = DEFAULT_ORG_POLICY): OrgDetail => ({
  ownerBanned: false,
  org: summary('o1', { role: 'owner', members: members.filter((m) => m.status === 'active').length }),
  policy,
  members,
  aiAllowed: [],
});

describe('places in the address', () => {
  it('reads the list, a tab and a member', () => {
    expect(placeOf([])).toEqual({ kind: 'list' });
    expect(placeOf(['o1'])).toEqual({ kind: 'org', orgId: 'o1', tab: 'members' });
    expect(placeOf(['o1', 'ai'])).toEqual({ kind: 'org', orgId: 'o1', tab: 'ai' });
    expect(placeOf(['o1', 'members', 'u2'])).toEqual({ kind: 'member', orgId: 'o1', userId: 'u2' });
  });
  it('falls back for what it does not know', () => {
    expect(placeOf(['o1', 'nonsense'])).toEqual({ kind: 'org', orgId: 'o1', tab: 'members' });
    expect(placeOf(['bad id'])).toEqual({ kind: 'list' });
    expect(placeOf(['o1', 'settings', 'u2'])).toEqual({ kind: 'org', orgId: 'o1', tab: 'settings' });
  });
  it('writes the shortest path, and reading it back gives the same place', () => {
    expect(pathOf({ kind: 'org', orgId: 'o1', tab: 'members' })).toEqual(['o1']);
    expect(pathOf({ kind: 'org', orgId: 'o1', tab: 'keys' })).toEqual(['o1', 'keys']);
    for (const place of [{ kind: 'list' }, { kind: 'org', orgId: 'x', tab: 'access' }, { kind: 'member', orgId: 'x', userId: 'y' }] as const) {
      expect(placeOf(pathOf(place))).toEqual(place);
    }
  });
});

describe('rights (as server/orgs.ts decides them)', () => {
  const owner = { userId: 'own', role: 'owner' as const };
  const admin = { userId: 'adm', role: 'admin' as const };
  const plain = { userId: 'mem', role: 'member' as const };

  it('the owner changes everyone but themselves as owner', () => {
    const r = memberRights(owner, member('a', 'admin'));
    expect(r).toMatchObject({ role: true, makeOwner: true, access: false, ai: true, remove: true, any: true });
    const m = memberRights(owner, member('m', 'member'));
    expect(m).toMatchObject({ role: true, makeOwner: true, access: true, ai: true, remove: true });
    const self = memberRights(owner, member('own', 'owner'));
    expect(self).toMatchObject({ role: false, makeOwner: false, remove: false, leave: false, ai: true });
  });
  it('an invited person can be uninvited but not made owner or given access', () => {
    const r = memberRights(owner, member('i', 'member', { status: 'invited' }));
    expect(r).toMatchObject({ makeOwner: false, access: false, ai: false, remove: true, role: true });
  });
  it('admins handle plain members and themselves, not other admins or the owner', () => {
    expect(memberRights(admin, member('m', 'member'))).toMatchObject({ role: false, access: true, ai: true, remove: true });
    expect(memberRights(admin, member('a2', 'admin'))).toMatchObject({ any: false, remove: false, ai: false });
    expect(memberRights(admin, member('own', 'owner')).any).toBe(false);
    expect(memberRights(admin, member('adm', 'admin'))).toMatchObject({ ai: true, remove: false, leave: true });
  });
  it('an admin may take over as owner, on their own page, only while the owner is banned', () => {
    const banned = { ...admin, ownerBanned: true };
    expect(memberRights(admin, member('adm', 'admin')).takeOver).toBe(false);
    expect(memberRights(banned, member('adm', 'admin'))).toMatchObject({ takeOver: true, any: true });
    expect(memberRights(banned, member('a2', 'admin')).takeOver).toBe(false);
    expect(memberRights({ ...plain, ownerBanned: true }, member('mem', 'member')).takeOver).toBe(false);
    expect(memberRights({ ...owner, ownerBanned: true }, member('own', 'owner')).takeOver).toBe(false);
  });
  it('plain members change nothing and can leave', () => {
    expect(memberRights(plain, member('m2', 'member')).any).toBe(false);
    expect(memberRights(plain, member('mem', 'member'))).toMatchObject({ any: false, leave: true });
  });
  it('organization-wide rights', () => {
    expect(orgRights('owner')).toMatchObject({ rename: true, policy: true, inviteAdmins: true, leave: false });
    expect(orgRights('owner').leaveReason).toMatch(/owner/);
    expect(orgRights('admin')).toMatchObject({ rename: true, policy: true, invite: true, inviteAdmins: false, leave: true, leaveReason: '' });
    expect(orgRights('member')).toMatchObject({ rename: false, policy: false, invite: false, leave: true });
  });
});

describe('access words', () => {
  const view: OrgPolicy = { ...DEFAULT_ORG_POLICY, defaultAccess: 'view' };
  it('works out what a member can do', () => {
    expect(effectiveAccess({ role: 'admin', access: 'none' }, view)).toBe('manage');
    expect(effectiveAccess({ role: 'member', access: 'default' }, view)).toBe('view');
    expect(effectiveAccess({ role: 'member', access: 'edit' }, view)).toBe('edit');
  });
  it('says it in a row and under the control', () => {
    expect(accessFact({ role: 'member', access: 'default' }, view)).toBe('Can view boards');
    expect(accessFact({ role: 'member', access: 'none' }, view)).toBe('No board access (set for them)');
    expect(accessFact({ role: 'owner', access: 'default' }, view)).toBe('Manages all boards');
    expect(accessConsequence('default', view)).toMatch(/^Follows the organization’s setting\. .*only look/);
    expect(accessOptions(view)[0]).toEqual({ value: 'default', label: 'Organization default (can view)' });
    expect(accessOptions(view).map((o) => o.value)).toEqual(['default', 'none', 'view', 'edit']);
  });
});

describe('AI switches', () => {
  const policy: OrgPolicy = { ...DEFAULT_ORG_POLICY, ai: { figures: false } };
  it('a tool the organization never mentions is on', () => {
    expect(toolOn(policy, 'solve')).toBe(true);
    expect(toolOn(policy, 'figures')).toBe(false);
  });
  it('a member’s own switch wins', () => {
    const m = member('m', 'member', { ai: { figures: true, solve: false } });
    expect(memberToolState(m, 'figures')).toBe('on');
    expect(memberToolState(m, 'handwriting')).toBe('default');
    expect(toolOnFor(m, policy, 'figures')).toBe(true);
    expect(toolOnFor(m, policy, 'solve')).toBe(false);
    expect(aiFact(m, policy)).toBe('AI tools: 1 off, 1 on for them');
    expect(aiFact(member('x', 'member', { ai: { figures: false } }), policy)).toBeNull();
  });
  it('says on whose page it is', () => {
    expect(aiScope()).toBe('For them on the organization’s boards and with its shared API keys. Their own key on their personal boards is not affected.');
    expect(aiScope('you')).toBe('For you on the organization’s boards and with its shared API keys. Your own key on your personal boards is not affected.');
  });
  it('changes one tool and leaves the rest', () => {
    expect(withToolState({ solve: false }, 'figures', 'on')).toEqual({ solve: false, figures: true });
    expect(withToolState({ solve: false, figures: true }, 'solve', 'default')).toEqual({ figures: true });
    expect(withPolicyTool(policy, 'figures', true).ai).toEqual({ figures: true });
    expect(withPolicyTool(policy, 'solve', false).ai).toEqual({ figures: false, solve: false });
  });
});

describe('lists', () => {
  it('groups members: owner, admins, members by name; invitations apart, newest first', () => {
    const ms = [
      member('zed', 'member'),
      member('bob', 'admin'),
      member('amy', 'member', { user: user('amy', 'Amy') }),
      member('own', 'owner'),
      member('i1', 'member', { status: 'invited', joinedAt: 5 }),
      member('i2', 'admin', { status: 'invited', joinedAt: 9 }),
    ];
    const { active, invited } = groupMembers(ms);
    expect(active.map((m) => m.user.id)).toEqual(['own', 'bob', 'amy', 'zed']);
    expect(invited.map((m) => m.user.id)).toEqual(['i2', 'i1']);
  });
  it('handles none, one and two hundred members', () => {
    expect(groupMembers([])).toEqual({ active: [], invited: [] });
    expect(groupMembers([member('own', 'owner')]).active).toHaveLength(1);
    const many = Array.from({ length: 200 }, (_, i) => member(`user${String(i).padStart(3, '0')}`, i === 0 ? 'owner' : 'member'));
    const { active } = groupMembers(many.reverse());
    expect(active).toHaveLength(200);
    expect(active[0]!.user.id).toBe('user000');
    expect(active[1]!.user.id).toBe('user001');
    expect(filterMembers(active, 'user19')).toHaveLength(10);
  });
  it('filters by name or username, ignoring case, accents and a leading @', () => {
    const ms = [member('ada', 'member', { user: user('ada', 'Ada Lovelace') }), member('jose', 'member', { user: user('jose', 'José Núñez') })];
    expect(filterMembers(ms, 'LOVE').map((m) => m.user.id)).toEqual(['ada']);
    expect(filterMembers(ms, 'nunez').map((m) => m.user.id)).toEqual(['jose']);
    expect(filterMembers(ms, '@jo').map((m) => m.user.id)).toEqual(['jose']);
    expect(filterMembers(ms, '  ')).toHaveLength(2);
    expect(filterMembers(ms, 'zzz')).toEqual([]);
  });
  it('puts invitations apart from memberships, by name', () => {
    const { invitations, memberships } = splitOrgs([summary('b', { name: 'beta' }), summary('i', { status: 'invited', name: 'Inv' }), summary('a', { name: 'Alpha' })]);
    expect(memberships.map((o) => o.id)).toEqual(['a', 'b']);
    expect(invitations.map((o) => o.id)).toEqual(['i']);
  });
});

describe('input', () => {
  it('checks an organization name like the server', () => {
    expect(checkOrgName('  Maths   club ')).toEqual({ ok: true, name: 'Maths club' });
    expect(checkOrgName('   ').ok).toBe(false);
    expect(checkOrgName('x'.repeat(ORG_NAME_MAX)).ok).toBe(true);
    expect(checkOrgName('x'.repeat(ORG_NAME_MAX + 1)).ok).toBe(false);
    expect(checkOrgName('a\u202eb').ok).toBe(false);
  });
  it('checks a username', () => {
    expect(checkUsername(' @Ada ')).toEqual({ ok: true, username: 'ada' });
    expect(checkUsername('')).toMatchObject({ ok: false });
    expect(checkUsername('a b')).toMatchObject({ ok: false });
    expect(checkUsername('ab')).toMatchObject({ ok: false });
  });
});

describe('errors in plain words', () => {
  const fail = (code: string, status = 409): ApiFailure => new ApiFailure(status, code, 'server words');
  it('says each contract error', () => {
    expect(orgErrorText(fail('not_ready'), 'invite')).toBe('They need to sign in once before they can be invited.');
    expect(orgErrorText(fail('already_member'), 'invite')).toMatch(/already/);
    expect(orgErrorText(fail('user_not_found', 404), 'invite')).toBe('There is no account with that username.');
    expect(orgErrorText(fail('forbidden', 403), 'policy')).toMatch(/role/);
    expect(orgErrorText(fail('owner'), 'leave')).toMatch(/owner cannot leave/);
    expect(orgErrorText(fail('owner'), 'change')).toMatch(/hand the organization over/);
  });
  it('words not_found for what was being done', () => {
    expect(orgErrorText(fail('not_found', 404), 'lookup')).toBe('There is no account with that username.');
    expect(orgErrorText(fail('not_found', 404), 'answer')).toMatch(/invitation/);
    expect(orgErrorText(fail('not_found', 404), 'remove')).toMatch(/no longer in the organization/);
    expect(orgErrorText(fail('not_found', 404), 'load')).toMatch(/organization is no longer there/);
    expect(orgGone(fail('not_found', 404))).toBe(true);
    expect(orgGone(fail('forbidden', 403))).toBe(false);
  });
  it('passes the rest to the general sentences', () => {
    expect(orgErrorText(fail('conflict'), 'create')).toBe('server words');
    expect(orgErrorText(fail('too_many'), 'create')).toMatch(/^That would go over a limit: .* at most 20 organizations\. Remove one first\.$/);
    expect(orgErrorText(new ApiFailure(0, 'network', ''), 'create')).toBe('Cannot reach the server.');
    expect(orgErrorText(new Error('x'), 'create')).toBe('Something went wrong.');
  });
});

describe('state after a change', () => {
  it('replaces, adds and removes members, keeping the count', () => {
    const d = detail([member('own', 'owner'), member('m', 'member')]);
    const changed = withMember(d, member('m', 'admin'));
    expect(changed.members.map((m) => m.role)).toEqual(['owner', 'admin']);
    const invited = withMember(d, member('new', 'member', { status: 'invited' }));
    expect(invited.members).toHaveLength(3);
    expect(invited.org.members).toBe(2);
    const fewer = withoutMember(d, 'm');
    expect(fewer.members).toHaveLength(1);
    expect(fewer.org.members).toBe(1);
    expect(d.members).toHaveLength(2);
  });
  it('runs writes one after another, also after a failure', async () => {
    const run = serial();
    const order: string[] = [];
    const later = (name: string, ms: number, ok = true) => () =>
      new Promise<string>((resolve, reject) =>
        setTimeout(() => {
          order.push(name);
          if (ok) resolve(name);
          else reject(new Error(name));
        }, ms),
      );
    const a = run(later('a', 20, false));
    const b = run(later('b', 1));
    await expect(a).rejects.toThrow('a');
    await expect(b).resolves.toBe('b');
    expect(order).toEqual(['a', 'b']);
  });
});

describe('invitation notices for the home page', () => {
  it('makes one notice per invitation with Accept and Decline', async () => {
    const calls: string[] = [];
    const api = {
      orgs: {
        list: async () => [
          summary('o1', { name: 'Maths club', status: 'invited', invitedBy: user('ada', 'Ada Lovelace') }),
          summary('o2', { name: 'Team', status: 'active' }),
          summary('o3', { name: 'Lab', status: 'invited', role: 'admin', invitedBy: null }),
        ],
        accept: async (id: string) => {
          calls.push(`accept ${id}`);
          return summary(id);
        },
        decline: async (id: string) => {
          calls.push(`decline ${id}`);
        },
      },
    };
    const notices = await orgInvitationNotices(api);
    expect(notices.map((n) => n.id)).toEqual(['org-invite-o1', 'org-invite-o3']);
    expect(notices[0]!.text).toBe('Ada Lovelace invited you to Maths club.');
    expect(notices[1]!.text).toBe('You are invited to Lab as an admin.');
    expect(notices[0]!.actions.map((a) => a.label)).toEqual(['Accept', 'Decline']);
    await notices[0]!.actions[0]!.run();
    await notices[1]!.actions[1]!.run();
    expect(calls).toEqual(['accept o1', 'decline o3']);
  });
  it('asks before declining, and says a failed answer as the account page does', async () => {
    const gone = new ApiFailure(404, 'not_found', 'Not found.');
    const notices = await orgInvitationNotices({
      orgs: {
        list: async () => [summary('o1', { name: 'Acme', status: 'invited', invitedBy: user('ann') })],
        accept: () => Promise.reject(gone),
        decline: () => Promise.reject(gone),
      },
    });
    const [accept, decline] = notices[0]!.actions;
    expect(accept!.confirm).toBeUndefined();
    expect(decline!.confirm).toMatchObject({ title: 'Decline the invitation to Acme?', confirmLabel: 'Decline invitation' });
    await expect(accept!.run()).rejects.toBe(gone);
    expect(accept!.errorText?.(gone)).toBe('This invitation is no longer there. It may have been taken back.');
    expect(decline!.errorText?.(gone)).toBe('This invitation is no longer there. It may have been taken back.');
  });
  it('has none when nothing waits, and passes a failure on', async () => {
    const none = await orgInvitationNotices({ orgs: { list: async () => [], accept: async () => summary('x'), decline: async () => undefined } });
    expect(none).toEqual([]);
    const broken = { orgs: { list: () => Promise.reject(new ApiFailure(0, 'network', '')), accept: async () => summary('x'), decline: async () => undefined } };
    await expect(orgInvitationNotices(broken)).rejects.toBeInstanceOf(ApiFailure);
    expect(invitationText({ name: 'X', invitedBy: user('bo'), role: 'member' })).toBe('bo invited you to X.');
  });
});
