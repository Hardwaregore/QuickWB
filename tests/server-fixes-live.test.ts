/**
 * Live-room fixes whose tests belong next to other modules' tests: reads
 * through MCP must not open a room (live.ts LiveHub.open), so the owner's
 * whole-board saves of an unshared board keep working.
 */
import { describe, expect, it } from 'vitest';
import { rect } from './helpers';
import { Client, signedIn, start, tokenClient } from './serverhelpers';

const MODERN = '2026-07-28';
const META = {
  'io.modelcontextprotocol/protocolVersion': MODERN,
  'io.modelcontextprotocol/clientInfo': { name: 'vitest', version: '1.0.0' },
  'io.modelcontextprotocol/clientCapabilities': {},
};

let ids = 0;

/** A tools/call result (isError or not). */
async function call(client: Client, name: string, args: Record<string, unknown>): Promise<any> {
  const reply = await client.send(
    'POST',
    '/api/mcp',
    { jsonrpc: '2.0', id: ++ids, method: 'tools/call', params: { name, arguments: args, _meta: META } },
    { accept: 'application/json, text/event-stream', 'mcp-protocol-version': MODERN, 'mcp-method': 'tools/call', 'mcp-name': name },
  );
  expect(reply.status, JSON.stringify(reply.body)).toBe(200);
  expect(reply.body.error, JSON.stringify(reply.body)).toBeUndefined();
  return reply.body.result;
}

describe('MCP reads and live rooms', () => {
  it('get_board / export_svg with a read token do not open a room, and the owner’s PUT still saves', async () => {
    const server = await start();
    const alice = await signedIn(server, 'alice');
    const id = await alice.board('Mine');
    const data = { document: { elements: [rect('e1')] }, prefs: null, theme: null };
    expect((await alice.save(id, 0, data)).status).toBe(200);
    // A read token does not make the board shared (only write tokens do).
    const reader = tokenClient(alice, 'read').client;
    expect((await alice.get(`/api/boards/${id}`)).body.meta.shared).toBe(false);

    const board = await call(reader, 'get_board', { board_id: id });
    expect(board.isError, board.content[0].text).toBe(false);
    expect(board.structuredContent.elements.map((e: any) => e.id)).toEqual(['e1']);
    const svg = await call(reader, 'export_svg', { board_id: id });
    expect(svg.isError, svg.content[0].text).toBe(false);
    expect(server.ctx.live.isOpen(id)).toBe(false);

    const saved = await alice.save(id, 1, { ...data, document: { elements: [rect('e1'), rect('e2')] } });
    expect(saved.status, JSON.stringify(saved.body)).toBe(200);
    // The next read sees what was saved.
    const again = await call(reader, 'get_board', { board_id: id });
    expect(again.structuredContent.elements.map((e: any) => e.id)).toEqual(['e1', 'e2']);
    expect(server.ctx.live.isOpen(id)).toBe(false);
  });

  it('a write token makes the owner’s boards live but not shared with other people; a member does both', async () => {
    const server = await start();
    const alice = await signedIn(server, 'alice');
    await signedIn(server, 'bob');
    const id = await alice.board('Mine');
    const meta = async (): Promise<any> => (await alice.get(`/api/boards/${id}`)).body.meta;
    expect(await meta()).toMatchObject({ shared: false, withOthers: false });

    tokenClient(alice, 'write');
    expect(await meta()).toMatchObject({ shared: true, withOthers: false });
    const listed = (await alice.get('/api/boards')).body.boards.find((b: any) => b.id === id);
    expect(listed).toMatchObject({ shared: true, withOthers: false });

    expect((await alice.send('POST', `/api/boards/${id}/members`, { username: 'bob', role: 'viewer' })).status).toBe(200);
    expect(await meta()).toMatchObject({ shared: true, withOthers: true });
  });
});
