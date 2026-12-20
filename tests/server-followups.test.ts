/**
 * Follow-ups that span modules: the quota of a LaTeX figure placed by MCP
 * counts the owner's unsaved live-room growth (mcp-tools.ts), and MCP reads of
 * a board with no open room wait for room in the download budget
 * (ctx.downloads), as GET /api/boards/:id does.
 */
import { chmod, mkdir, realpath, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { openBoard } from '../server/access.ts';
import { configureLatex } from '../server/latex.ts';
import { createHub } from '../server/live.ts';
import type { LiveOp } from '../server/protocol-live.ts';
import { rect } from './helpers';
import { Client, makeTempDir, signedIn, start, tokenClient } from './serverhelpers';

const MODERN = '2026-07-28';
const META = {
  'io.modelcontextprotocol/protocolVersion': MODERN,
  'io.modelcontextprotocol/clientInfo': { name: 'vitest', version: '1.0.0' },
  'io.modelcontextprotocol/clientCapabilities': {},
};

let calls = 0;

/** A tools/call result (isError or not). */
async function call(client: Client, name: string, args: Record<string, unknown>): Promise<any> {
  const reply = await client.send(
    'POST',
    '/api/mcp',
    { jsonrpc: '2.0', id: ++calls, method: 'tools/call', params: { name, arguments: args, _meta: META } },
    { accept: 'application/json, text/event-stream', 'mcp-protocol-version': MODERN, 'mcp-method': 'tools/call', 'mcp-name': name },
  );
  expect(reply.status, JSON.stringify(reply.body)).toBe(200);
  expect(reply.body.error, JSON.stringify(reply.body)).toBeUndefined();
  return reply.body.result;
}

/** A stand-in pdflatex: a one-page PDF of about 3 KB (no TeX needed, so it runs without the sandbox). */
const FAKE_PDFLATEX = `#!/bin/sh
{ printf '%%PDF-1.5\\n1 0 obj << /Type /Page /MediaBox [0 0 100 50] >> endobj\\n'; head -c 3000 /dev/zero | tr '\\000' x; printf '\\n%%%%EOF\\n'; } > main.pdf
exit 0
`;

const settled = (promise: Promise<unknown>, ms: number): Promise<boolean> =>
  Promise.race([promise.then(() => true), new Promise<boolean>((resolve) => setTimeout(() => resolve(false), ms))]);

describe('render_latex and the quota', () => {
  // As root pdflatex runs as another user, who cannot reach the fake one in root's temporary directory.
  it.skipIf(typeof process.getuid === 'function' && process.getuid() === 0)('counts what the owner’s open rooms accepted and have not saved yet', async () => {
    const dir = await realpath(await makeTempDir());
    await mkdir(join(dir, 'bin'));
    await mkdir(join(dir, 'tmp'));
    const program = join(dir, 'bin', 'pdflatex');
    await writeFile(program, FAKE_PDFLATEX);
    await chmod(program, 0o755);
    const server = await start({ pdflatex: program, quotaBytes: 20_000 });
    configureLatex(server.ctx, { tmpRoot: join(dir, 'tmp'), sandbox: 'off' });
    expect(server.ctx.features.latex).toBe(true);
    // Rooms that save only when told to.
    server.ctx.live.close();
    server.ctx.live = createHub(server.ctx, { saveDelayMs: 60_000, saveMaxDelayMs: 60_000 });

    const alice = await signedIn(server, 'alice');
    const agent = tokenClient(alice, 'write').client;
    const notes = await alice.board('Notes');
    const figures = await alice.board('Figures');
    const figure = { board_id: figures, source: '\\begin{tikzpicture}\\draw (0,0) -- (1,1);\\end{tikzpicture}', x: 0, y: 0 };
    const first = await call(agent, 'render_latex', figure);
    expect(first.isError, first.content[0].text).toBe(false);
    server.ctx.live.settle(figures);
    const stored = server.ctx.db.usage(alice.userId());
    expect(stored).toBeGreaterThan(3000);
    expect(stored).toBeLessThan(5000);

    // Another board grows by about 14 KB in its room; nothing of it is stored yet.
    const text = (id: string): LiveOp[] => [{ t: 'put', el: { ...rect(id), text: 'x'.repeat(7000) } }];
    const access = openBoard(server.ctx, alice.principal(), notes)!;
    server.ctx.live.apply(access, text('t1'), 'mcp-t');
    server.ctx.live.apply(access, text('t2'), 'mcp-t');
    expect(server.ctx.db.usage(alice.userId())).toBe(stored);
    expect(server.ctx.live.unsavedBytes(alice.userId())).toBeGreaterThan(14_000);

    // Stored usage alone (about 4 KB + 3 KB) would fit; with the room's growth it does not.
    const refused = await call(agent, 'render_latex', figure);
    expect(refused.isError).toBe(true);
    expect(refused.content[0].text).toMatch(/storage of this board’s owner is full/);
    expect(server.ctx.db.assets(figures)).toHaveLength(1);
  });
});

describe('MCP reads and the download budget', () => {
  it('get_board and export_svg of a board with no open room wait for room in ctx.downloads', async () => {
    const server = await start({ downloadBudget: { total: 10_000, perUser: 10_000 } });
    const alice = await signedIn(server, 'alice');
    const id = await alice.board('Mine');
    const data = { document: { elements: [rect('e1'), rect('e2')] }, prefs: null, theme: null };
    expect((await alice.save(id, 0, data)).status).toBe(200);
    const reader = tokenClient(alice, 'read').client;

    // Someone else's download holds the whole budget.
    const hog = await server.ctx.downloads.acquire('someone else', 10_000);
    const board = call(reader, 'get_board', { board_id: id });
    const svg = call(reader, 'export_svg', { board_id: id });
    expect(await settled(board, 200)).toBe(false);
    expect(await settled(svg, 50)).toBe(false);
    hog();
    const read = await board;
    expect(read.isError, read.content[0].text).toBe(false);
    expect(read.structuredContent.elements.map((e: any) => e.id)).toEqual(['e1', 'e2']);
    expect((await svg).isError).toBe(false);
    expect(server.ctx.live.isOpen(id)).toBe(false);

    // Each call gives its room back: the budget is whole again.
    const again = await server.ctx.downloads.acquire('someone else', 10_000);
    again();

    // A board whose room is open is read from memory: no wait.
    const writer = tokenClient(alice, 'write').client;
    expect((await call(writer, 'add_elements', { board_id: id, elements: [{ type: 'rect', x: 0, y: 0, width: 10, height: 10 }] })).isError).toBe(false);
    expect(server.ctx.live.isOpen(id)).toBe(true);
    const held = await server.ctx.downloads.acquire('someone else', 10_000);
    const open = await call(reader, 'get_board', { board_id: id });
    expect(open.structuredContent.elementCount).toBe(3);
    held();
  });
});
