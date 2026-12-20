/**
 * Fixes from the server review: listed admins that wait for approval
 * (server/settings.ts bootstrapAdmins); who inherits an organization (server/account.ts
 * removeUser); export_svg and element specs with odd stored values
 * (server/mcp-svg.ts, server/mcp-elements.ts).
 */
import { describe, expect, it } from 'vitest';
import { defaultStyle, describe as describeElement, parseColor, SpecError, styleOf } from '../server/mcp-elements.ts';
import { boardSvg } from '../server/mcp-svg.ts';
import { addOrgMember, Client, code, createOrg, PASSWORD, signedIn, start } from './serverhelpers.ts';

describe('QUICKWB_ADMINS and accounts that wait for approval', () => {
  it('activates a listed pending account only when no listed active account can become the admin who approves it', async () => {
    const server = await start({ admins: ['nobody'], signup: 'open' });
    const alice = new Client(server);
    expect((await alice.register('alice')).status).toBe(201); // active, not an admin: the list is set
    server.restart({ admins: ['nobody'], signup: 'approval' });
    const stranger = new Client(server);
    expect((await stranger.register('bob')).status).toBe(202); // someone else took the name bob, and waits
    server.restart({ admins: ['alice', 'bob'], signup: 'approval' });
    expect(server.ctx.db.userByName('alice')).toMatchObject({ role: 'admin', status: 'active' });
    // alice can approve (or not) whoever registered bob: that is hers to decide, not the start-up's.
    expect(server.ctx.db.userByName('bob')).toMatchObject({ role: 'user', status: 'pending' });
    expect(code(await stranger.login('bob'))).toEqual([403, 'pending_approval']);
    expect(server.ctx.db.prepare("SELECT target FROM audit_log WHERE action = 'admin.listed' ORDER BY id").all()).toEqual([{ target: 'alice' }]);
  });

  it('still activates every listed pending account when there is no one else', async () => {
    const server = await start({ admins: ['alice', 'bob'], signup: 'approval' });
    expect((await new Client(server).register('alice')).status).toBe(202);
    expect((await new Client(server).register('bob')).status).toBe(202);
    server.restart({ admins: ['alice', 'bob'], signup: 'approval' });
    expect(server.ctx.db.userByName('alice')).toMatchObject({ role: 'admin', status: 'active' });
    expect(server.ctx.db.userByName('bob')).toMatchObject({ role: 'admin', status: 'active' });
  });
});

describe('deleting an organization owner', () => {
  it('skips banned members when choosing the heir', async () => {
    const server = await start();
    await signedIn(server, 'root');
    const alice = await signedIn(server, 'alice');
    const bob = await signedIn(server, 'bob');
    const carol = await signedIn(server, 'carol');
    const ctx = server.ctx;
    const org = createOrg(alice, 'Acme');
    addOrgMember(alice, org, bob, 'admin');
    addOrgMember(alice, org, carol, 'member');
    ctx.db.setStatus(bob.userId(), 'banned', 'spam');
    expect((await alice.send('DELETE', '/api/account', { password: PASSWORD })).status).toBe(204);
    const owner = ctx.db
      .prepare("SELECT u.username FROM org_members m JOIN users u ON u.id = m.user_id WHERE m.org_id = ? AND m.role = 'owner'")
      .all(org.id);
    expect(owner).toEqual([{ username: 'carol' }]);
    expect((await carol.send('PATCH', `/api/orgs/${org.id}`, { name: 'Mine' })).status).toBe(200);
  });

  it('dissolves the organization when only banned members are left', async () => {
    const server = await start();
    await signedIn(server, 'root');
    const alice = await signedIn(server, 'alice');
    const bob = await signedIn(server, 'bob');
    const ctx = server.ctx;
    const org = createOrg(alice, 'Acme');
    addOrgMember(alice, org, bob, 'admin');
    ctx.db.setStatus(bob.userId(), 'banned', 'spam');
    expect((await alice.send('DELETE', '/api/account', { password: PASSWORD })).status).toBe(204);
    expect(ctx.db.prepare('SELECT COUNT(*) AS n FROM orgs WHERE id = ?').get(org.id)).toEqual({ n: 0 });
    expect(ctx.db.prepare('SELECT COUNT(*) AS n FROM org_members WHERE org_id = ?').get(org.id)).toEqual({ n: 0 });
    // Unbanned later, bob has no organization to manage.
    const bobId = ctx.db.userByName('bob')!.id;
    ctx.db.setStatus(bobId, 'active');
    expect((await bob.login('bob')).status).toBe(200);
    expect(code(await bob.send('PATCH', `/api/orgs/${org.id}`, { name: 'Mine' }))[0]).toBe(404);
  });
});

describe('export_svg and element specs with names of Object.prototype members', () => {
  const style = (extra: Record<string, unknown>) => ({ ...defaultStyle(), ...extra });

  it('draws text in the sans stack whatever fontFamily names', () => {
    for (const family of ['toString', 'constructor', '__proto__', 'hasOwnProperty', 'valueOf']) {
      const el = { id: 'a', type: 'text', x: 0, y: 0, w: 10, h: 10, rotation: 0, style: style({ fontFamily: family }), text: 'hi' };
      expect(boardSvg([el], 'B').svg).toContain('font-family="system-ui,');
    }
    const serif = { id: 'a', type: 'text', x: 0, y: 0, w: 10, h: 10, rotation: 0, style: style({ fontFamily: 'serif' }), text: 'hi' };
    expect(boardSvg([serif], 'B').svg).toContain('font-family="Georgia,');
  });

  it('draws style fields and text of the wrong type as defaults instead of failing', () => {
    const junk = { toString: 1, valueOf: 1 };
    const els = [
      { id: 'a', type: 'text', x: 0, y: 0, w: 10, h: 10, rotation: 0, style: style({ stroke: junk, fontSize: junk }), text: junk },
      { id: 'b', type: 'rect', x: 0, y: 0, w: 10, h: 10, rotation: 0, style: style({ fill: junk, strokeWidth: junk, opacity: junk, dash: junk }), text: 'x' },
      { id: 'c', type: 'line', x: 0, y: 0, w: 10, h: 0, rotation: 0, style: style({ arrowEnd: junk, arrowStart: junk, textAlign: junk }), points: [0, 0, 10, 0] },
    ];
    const svg = boardSvg(els, 'B').svg;
    expect(svg).toContain('stroke="#1b1b1f" stroke-width="2"');
    expect(svg).not.toContain('object');
    const read = styleOf(els[1]!);
    expect(read).toMatchObject({ fill: 'transparent', strokeWidth: 2, opacity: 1, dash: 'solid' });
    expect(describeElement(els[2]!, false)).toMatchObject({ arrowEnd: 'arrow', arrowStart: 'none' });
    // Strings the client may add later are kept as they are.
    expect(styleOf({ style: style({ dash: 'dashdot' }) }).dash).toBe('dashdot');
  });

  it('does not take constructor for a colour name', () => {
    for (const name of ['constructor', '__proto__', 'toString', 'hasOwnProperty']) expect(() => parseColor(name, 'fill')).toThrow(SpecError);
    expect(parseColor('Light Blue', 'fill')).toBe('#a5d8ff');
  });
});
