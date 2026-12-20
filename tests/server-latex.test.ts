/**
 * POST /api/latex (server/latex.ts, spec 7.5): the source check, the
 * sandbox's command line and environment, limits, queueing and cleanup.
 *
 * Most tests run a fake pdflatex (a shell script that records how it was
 * started and then acts on a word in the figure), so they run everywhere.
 * The tests that compile for real use the pdflatex on this machine and skip
 * themselves when there is none (the production CI has none).
 */
import { createHash } from 'node:crypto';
import { chmod, mkdir, readdir, readFile, realpath, symlink, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { constants, inflateSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { findPdflatex } from '../server/context.ts';
import {
  checkLatexSource,
  configureLatex,
  defaultLatexConfig,
  DIR_PREFIX,
  findJail,
  latexConfig,
  latexDocument,
  latexStats,
  resolveLatexConfig,
  resolveRunAs,
  texErrorMessage,
  texRootOf,
  type LatexConfig,
  type LatexSpawn,
} from '../server/latex.ts';
import { LATEX_ERROR_MAX, LATEX_FORBIDDEN, LATEX_MAX_SOURCE_BYTES, LATEX_TIKZ_LIBRARIES } from '../server/protocol-ai.ts';
import { Client, code, makeTempDir, signedIn, start, tokenClient, type Harness } from './serverhelpers.ts';

const PDFLATEX = findPdflatex();
/**
 * As root the server runs pdflatex as another user (QUICKWB_LATEX_USER), who
 * cannot reach the fake pdflatex these tests write into root's own temporary
 * directory: the route tests need an ordinary user.
 */
const ROOT = typeof process.getuid === 'function' && process.getuid() === 0;
/** The operating-system sandbox this machine offers and that works here (sandbox-exec on macOS, bwrap on Linux), if any. */
const JAIL = (() => {
  const resolved = resolveLatexConfig(defaultLatexConfig({}), PDFLATEX ?? '/bin/echo');
  return resolved.unavailable === null ? resolved.jail : null;
})();

/** Records argv, environment, working directory, its mode and the limits, then does what the figure says. */
const FAKE = `#!/bin/sh
report="__REPORT__"
n=$$
printf '%s\\n' "$@" > "$report/argv.$n"
env > "$report/env.$n"
pwd > "$report/cwd.$n"
ls -ld . > "$report/mode.$n"
{ ulimit -f; ulimit -t; } > "$report/limits.$n"
case "$(cat figure.tex)" in
  *SLEEP*) sleep 0.6 ;;
  *HANG*) sleep 30 ;;
  *BIGFILE*) exec head -c 50000000 /dev/zero > big.out ;;
  *MANYFILES*) for i in 1 2 3 4 5 6 7 8; do head -c 600000 /dev/zero > "part$i"; sleep 0.05; done; sleep 30 ;;
  *TEXERROR*) printf 'This is a fake.\\n! Undefined control sequence.\\n<argument> x\\nl.3 \\\\nothere\\n' > main.log; exit 1 ;;
  *NOTPDF*) echo hello > main.pdf; exit 0 ;;
esac
printf '%%PDF-1.5\\n%%fake\\n' > main.pdf
exit 0
`;

interface Setup {
  readonly server: Harness;
  readonly spawns: LatexSpawn[];
  readonly report: string;
  readonly tmpRoot: string;
  readonly dir: string;
}

/**
 * A server whose pdflatex is `pdflatex` (default: the fake), compiling in a
 * temporary root of its own. The fake runs without the operating-system
 * sandbox (it writes its report outside its directory) unless `patch` says
 * otherwise; the real pdflatex runs in it.
 */
async function setup(patch: Partial<LatexConfig> = {}, pdflatex?: string): Promise<Setup> {
  const dir = await realpath(await makeTempDir());
  const report = join(dir, 'report');
  const tmpRoot = join(dir, 'tmp');
  await mkdir(report);
  await mkdir(tmpRoot);
  let program = pdflatex;
  if (!program) {
    // A directory of its own: the sandbox lets pdflatex read its own directory.
    await mkdir(join(dir, 'bin'));
    program = join(dir, 'bin', 'pdflatex');
    await writeFile(program, FAKE.replace('__REPORT__', report));
    await chmod(program, 0o755);
  }
  const server = await start({ pdflatex: program });
  const spawns: LatexSpawn[] = [];
  configureLatex(server.ctx, { tmpRoot, onSpawn: (spawned) => spawns.push(spawned), ...(pdflatex ? {} : { sandbox: 'off' as const }), ...patch });
  return { server, spawns, report, tmpRoot, dir };
}

const latex = (client: Client, source: unknown, init?: { signal?: AbortSignal }) =>
  init?.signal
    ? fetch(`${client.server.base}/api/latex`, {
        method: 'POST',
        headers: { 'x-quickwb': '1', cookie: client.cookie, 'content-type': 'application/json' },
        body: JSON.stringify({ source }),
        signal: init.signal,
      })
    : client.send('POST', '/api/latex', { source });

const post = (client: Client, source: unknown) => client.send('POST', '/api/latex', { source });

async function leftovers(root: string): Promise<string[]> {
  return (await readdir(root)).filter((name) => name.startsWith(DIR_PREFIX));
}

/** True while any process of the group is alive. */
function groupAlive(pid: number): boolean {
  try {
    process.kill(-pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

async function until(check: () => boolean | Promise<boolean>, ms = 3000): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await check()) return true;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return check();
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Everything a PDF holds as text: its bytes plus every stream inflated. */
function pdfText(pdf: Buffer): string {
  const raw = pdf.toString('latin1');
  let out = raw;
  const re = /stream\r?\n/g;
  for (let m = re.exec(raw); m; m = re.exec(raw)) {
    const from = m.index + m[0].length;
    const to = raw.indexOf('endstream', from);
    if (to < 0) break;
    try {
      out += inflateSync(pdf.subarray(from, to), { finishFlush: constants.Z_SYNC_FLUSH }).toString('latin1');
    } catch {
      // Not compressed (already in `raw`).
    }
  }
  return out;
}

// ---------------------------------------------------------------- the check

describe('checkLatexSource', () => {
  it('accepts a figure and moves its libraries into the preamble, keeping line numbers', () => {
    const source = '\\usetikzlibrary{arrows.meta, calc}\n\\usepgfplotslibrary{fillbetween}\n\\usetikzlibrary{calc}\n\\begin{tikzpicture}\\draw (0,0) -- (1,1);\\end{tikzpicture}';
    const checked = checkLatexSource(source);
    expect(checked.ok).toBe(true);
    if (!checked.ok) return;
    expect(checked.libraries).toEqual(['arrows.meta', 'calc', 'fillbetween']);
    expect(checked.body.split('\n')).toHaveLength(source.split('\n').length);
    expect(checked.body).not.toContain('usetikzlibrary');
    expect(checked.body.split('\n')[3]).toBe('\\begin{tikzpicture}\\draw (0,0) -- (1,1);\\end{tikzpicture}');
    const doc = latexDocument(checked.libraries);
    expect(doc).toContain('\\usetikzlibrary{arrows.meta,calc}');
    expect(doc).toContain('\\usepgfplotslibrary{fillbetween}');
    expect(doc).toContain('\\documentclass[border=4pt]{standalone}');
  });

  it('refuses every forbidden command, as a command or an environment', () => {
    for (const name of LATEX_FORBIDDEN) {
      expect(checkLatexSource(`\\begin{tikzpicture}\\${name}{x}\\end{tikzpicture}`).ok, name).toBe(false);
      expect(checkLatexSource(`\\${name}`).ok, name).toBe(false);
      expect(checkLatexSource(`\\begin{${name}}{x}\\end{${name}}`).ok, name).toBe(false);
    }
    // Ways of calling a command by a built name, and pdfTeX's font map files.
    for (const source of ['\\UseName{input}{x}', '\\makeatletter\\@nameuse{input}', '\\pdfmapfile{x}', '\\scantokens{x}', '\\ifcsname x\\endcsname\\lastnamedcs\\fi']) {
      expect(checkLatexSource(source).ok, source).toBe(false);
    }
    // Followed by a letter it is another command; a control symbol is not a word.
    expect(checkLatexSource('\\inputlineno \\writesomething').ok).toBe(true);
    expect(checkLatexSource('a\\\\input b').ok).toBe(true);
    // Case matters, as it does to TeX.
    expect(checkLatexSource('\\Input').ok).toBe(true);
  });

  it('refuses libraries off the list, odd characters, ^^ notation, empty and oversized sources', () => {
    const refused = [
      '\\usetikzlibrary{external}',
      '\\usepgfplotslibrary{calc,external}',
      '\\usetikzlibrary{\\x}',
      '\\usetikzlibrary calc',
      'caf\u00e9',
      'a\rb',
      'a\u0000b',
      '^^5cinput',
      '   \n\t',
      '\\usetikzlibrary{calc}',
      'x'.repeat(LATEX_MAX_SOURCE_BYTES + 1),
    ];
    for (const source of refused) {
      const checked = checkLatexSource(source);
      expect(checked.ok, JSON.stringify(source.slice(0, 40))).toBe(false);
      if (!checked.ok) expect(checked.message.length).toBeLessThan(200);
    }
    expect(checkLatexSource('a\tb\nc').ok).toBe(true);
    // Every library on the list is accepted.
    expect(checkLatexSource(`\\usetikzlibrary{${LATEX_TIKZ_LIBRARIES.join(',')}}\nx`).ok).toBe(true);
  });
});

describe('texErrorMessage', () => {
  it('keeps the first "! " line and its l.<n> line, short and without the directory', () => {
    const dir = '/tmp/qwb-latex-abc';
    const log = `noise\n(${dir}/figure.tex\n! LaTeX Error: File \`${dir}/x.tex' not found.\nType X to quit\n! Emergency stop.\n<*> main.tex\nl.7 \\foo{bar}\n                 more\n`;
    expect(texErrorMessage(log, dir)).toBe("LaTeX Error: File `x.tex' not found.\nl.7 \\foo{bar}");
    expect(texErrorMessage('no errors here\n')).toBeNull();
    const long = texErrorMessage(`! ${'x'.repeat(1000)}\nl.1 y\n`);
    expect(long!.length).toBeLessThanOrEqual(LATEX_ERROR_MAX);
  });
});

describe('resolveRunAs', () => {
  it('runs as the server when it is not root, as the named user when it is, and refuses root or nobody found', () => {
    expect(resolveRunAs(501, 'nobody')).toEqual({ runAs: null, unavailable: null });
    expect(resolveRunAs(0, 'nobody', () => ({ uid: 65534, gid: 65534 }))).toEqual({ runAs: { uid: 65534, gid: 65534 }, unavailable: null });
    expect(resolveRunAs(0, 'nobody', () => null).unavailable).toMatch(/not found/);
    expect(resolveRunAs(0, 'root', () => ({ uid: 0, gid: 0 })).unavailable).toMatch(/root/);
    // The real lookup: root is refused, a name that cannot exist is not found.
    expect(resolveRunAs(0, 'root').runAs).toBeNull();
    expect(resolveRunAs(0, 'qwb-no-such-user-9').unavailable).toMatch(/not found/);
    expect(resolveRunAs(0, 'bad name; rm -rf /').unavailable).toMatch(/not found/);
  });
});

describe('the operating-system sandbox', () => {
  it('is sandbox-exec on macOS and bwrap on Linux; without one (or with another system) LaTeX is off unless turned off on purpose', async () => {
    const none = () => false;
    const all = () => true;
    expect(findJail('auto', '/bin/sh', 'darwin', all).jail?.kind).toBe('sandbox-exec');
    expect(findJail('auto', '/bin/sh', 'linux', (path) => path === '/usr/bin/bwrap').jail).toMatchObject({ kind: 'bwrap', program: '/usr/bin/bwrap' });
    expect(findJail('auto', '/bin/sh', 'linux', none)).toEqual({ jail: null, unavailable: expect.stringMatching(/bubblewrap/) });
    expect(findJail('auto', '/bin/sh', 'freebsd', all).unavailable).toMatch(/no sandbox/);
    expect(findJail('off', '/bin/sh', 'linux', none)).toEqual({ jail: null, unavailable: null });
    expect(defaultLatexConfig({ QUICKWB_LATEX_SANDBOX: 'off' }).sandbox).toBe('off');
    expect(defaultLatexConfig({}).sandbox).toBe('auto');
    // A pdflatex outside any TeX tree only shows its own directory.
    const lone = await realpath(await makeTempDir());
    await writeFile(join(lone, 'pdflatex'), '');
    expect(texRootOf(join(lone, 'pdflatex'))).toBe(lone);
  });

  it.skipIf(JAIL === null || PDFLATEX === null)('finds the TeX installation pdflatex belongs to', () => {
    const root = texRootOf(PDFLATEX!);
    expect(root).not.toBe('/');
    expect(root.split('/').length).toBeGreaterThan(2);
  });

  it.skipIf(JAIL === null)('is tested once: a pdflatex that does not run in it turns LaTeX off', async () => {
    const tmpRoot = await realpath(await makeTempDir());
    const base = { ...defaultLatexConfig({}), tmpRoot };
    expect(resolveLatexConfig(base, '/bin/echo')).toMatchObject({ jail: { kind: JAIL!.kind }, unavailable: null });
    expect(resolveLatexConfig(base, '/nonexistent/pdflatex').unavailable).toMatch(/does not work here/);
    expect(resolveLatexConfig({ ...base, sandbox: 'off' }, '/nonexistent/pdflatex')).toMatchObject({ jail: null, unavailable: null });
    // The test leaves nothing behind.
    expect(await leftovers(tmpRoot)).toEqual([]);
  });
});

// ---------------------------------------------------------------- the route, with a fake pdflatex

describe.skipIf(ROOT)('POST /api/latex (fake pdflatex)', { timeout: 15_000 }, () => {
  it('needs a session or an access token; a read token is refused', async () => {
    const { server, spawns } = await setup();
    expect(code(await new Client(server).send('POST', '/api/latex', { source: 'x' }))).toEqual([401, 'unauthenticated']);
    const alice = await signedIn(server);
    const write = tokenClient(alice, 'write').client;
    const ok = await post(write, 'hello');
    expect(ok.status).toBe(200);
    expect(ok.headers.get('content-type')).toBe('application/pdf');
    expect(code(await post(tokenClient(alice, 'read').client, 'hello'))).toEqual([403, 'token_not_allowed']);
    expect(spawns).toHaveLength(1);
  });

  it('is 503 without pdflatex, and when running as root without an unprivileged user', async () => {
    const off = await start();
    const bob = await signedIn(off, 'bob');
    expect(code(await post(bob, 'x'))).toEqual([503, 'latex_unavailable']);
    expect((await bob.get('/api/session')).body.features.latex).toBe(false);

    const { server, spawns } = await setup();
    const alice = await signedIn(server);
    expect((await alice.get('/api/session')).body.features.latex).toBe(true);
    configureLatex(server.ctx, { serverUid: 0, user: 'qwb-no-such-user-9' });
    expect(code(await post(alice, 'x'))).toEqual([503, 'latex_unavailable']);
    expect((await alice.get('/api/session')).body.features.latex).toBe(false);
    expect(server.logs.some((line) => line.includes('LaTeX figures are off'))).toBe(true);
    expect(spawns).toHaveLength(0);
  });

  it('refuses forbidden commands, other libraries, odd characters and oversized sources before anything runs', async () => {
    const { server, spawns } = await setup();
    const alice = await signedIn(server);
    for (const name of LATEX_FORBIDDEN) {
      expect(code(await post(alice, `\\begin{tikzpicture}\\${name}{/etc/passwd}\\end{tikzpicture}`)), name).toEqual([400, 'invalid']);
    }
    for (const source of ['\\begin{input}{/etc/passwd}\\end{input}', '\\usetikzlibrary{external}', 'caf\u00e9', '^^5cinput{x}', '']) {
      expect(code(await post(alice, source)), source).toEqual([400, 'invalid']);
    }
    expect(code(await post(alice, 42))).toEqual([400, 'invalid']);
    expect(code(await post(alice, 'x'.repeat(LATEX_MAX_SOURCE_BYTES + 1)))).toEqual([413, 'too_large']);
    expect(spawns).toHaveLength(0);
    // The log says what was refused, never the source.
    expect(server.logs.some((line) => line.includes('etc/passwd'))).toBe(false);
  });

  it('starts pdflatex with a fixed command line, a clean environment, limits and a private directory', async () => {
    const { server, spawns, report, tmpRoot } = await setup({ fileLimitBytes: 4 * 1024 * 1024, cpuSeconds: 7 });
    const alice = await signedIn(server);
    const marker = 'QWBMARKER4242';
    const reply = await post(alice, `\\usetikzlibrary{calc}\n\\node {${marker}};`);
    expect(reply.status).toBe(200);
    expect(reply.bytes.subarray(0, 5).toString()).toBe('%PDF-');
    expect(spawns).toHaveLength(1);
    const spawned = spawns[0]!;
    const dir = spawned.cwd;
    expect(dir.startsWith(join(tmpRoot, DIR_PREFIX))).toBe(true);
    // Nothing of the request on the command line or in the environment.
    expect(JSON.stringify(spawned.argv)).not.toContain(marker);
    expect(JSON.stringify(spawned.env)).not.toContain(marker);
    expect(spawned.command).toBe('/bin/sh');
    expect(spawned.argv.slice(0, 3)).toEqual(['-c', spawned.argv[1], 'sh']);
    // The limits are arguments of the fixed script, not part of it.
    expect(spawned.argv.slice(3, 6).every((value) => /^\d+$/.test(value))).toBe(true);
    expect(spawned.argv[1]).toContain('exec "$@"');
    expect(spawned.env).toEqual({
      PATH: expect.stringMatching(/:\/usr\/bin:\/bin$/),
      HOME: dir,
      TEXMFOUTPUT: dir,
      TEXMFVAR: dir,
      openin_any: 'p',
      openout_any: 'p',
      shell_escape: 'f',
      max_print_line: '1000',
    });
    // What the program itself saw.
    const files = await readdir(report);
    const seen = async (kind: string): Promise<string> => readFile(join(report, files.find((f) => f.startsWith(`${kind}.`))!), 'utf8');
    expect((await seen('argv')).trim().split('\n')).toEqual([
      '-no-shell-escape',
      '-interaction=nonstopmode',
      '-halt-on-error',
      '-no-mktex=tfm',
      '-no-mktex=pk',
      `-output-directory=${dir}`,
      'main.tex',
    ]);
    const envKeys = (await seen('env'))
      .trim()
      .split('\n')
      .map((line) => line.slice(0, line.indexOf('=')));
    const shellOwn = new Set(['PWD', 'SHLVL', '_', 'OLDPWD']);
    expect(envKeys.filter((key) => !shellOwn.has(key)).sort()).toEqual(Object.keys(spawned.env).sort());
    expect((await seen('mode')).startsWith('drwx------')).toBe(true);
    expect((await seen('limits')).trim().split('\n')).toEqual([String((4 * 1024 * 1024) / 512), '7']);
    // The temporary directory is gone, and so is the process.
    expect(await leftovers(tmpRoot)).toEqual([]);
    expect(groupAlive(spawned.pid)).toBe(false);
  });

  it.skipIf(JAIL === null)('runs the fixed command line inside the sandbox, with the directory as a parameter', async () => {
    const { server, spawns, tmpRoot } = await setup({ sandbox: 'auto' });
    const alice = await signedIn(server);
    expect(latexConfig(server.ctx).jail?.kind).toBe(JAIL!.kind);
    const marker = 'QWBMARKER4243';
    const reply = await post(alice, `\\node {${marker}};`);
    expect(reply.status).toBe(200);
    const spawned = spawns[0]!;
    expect(spawned.command).toBe(JAIL!.program);
    expect(JSON.stringify(spawned.argv)).not.toContain(marker);
    const inner = spawned.argv.indexOf('/bin/sh');
    expect(inner).toBeGreaterThan(0);
    expect(spawned.argv.slice(inner + 1, inner + 4)).toEqual(['-c', expect.stringContaining('exec "$@"'), 'sh']);
    expect(spawned.argv.slice(-2)).toEqual([`-output-directory=${spawned.cwd}`, 'main.tex']);
    if (JAIL!.kind === 'sandbox-exec') expect(spawned.argv.slice(0, 2)).toEqual(['-D', `DIR=${spawned.cwd}`]);
    else expect(spawned.argv.slice(inner - 6, inner)).toEqual(['--bind', spawned.cwd, spawned.cwd, '--chdir', spawned.cwd, '--']);
    expect(await leftovers(tmpRoot)).toEqual([]);
    // Turning the sandbox off is said in the log.
    configureLatex(server.ctx, { sandbox: 'off' });
    expect(server.logs.some((line) => line.includes('without a sandbox'))).toBe(true);
  });

  it('answers a TeX error with 422 and only the error and source lines, and a non-PDF with 422', async () => {
    const { server, tmpRoot } = await setup();
    const alice = await signedIn(server);
    const reply = await post(alice, 'TEXERROR');
    expect(code(reply)).toEqual([422, 'latex_error']);
    expect(reply.body.error.message).toBe('Undefined control sequence.\nl.3 \\nothere');
    expect(code(await post(alice, 'NOTPDF'))).toEqual([422, 'latex_error']);
    expect(await leftovers(tmpRoot)).toEqual([]);
  });

  it('kills a compile that runs too long (408) with its whole process group, and cleans up', async () => {
    const { server, spawns, tmpRoot } = await setup({ timeoutMs: 600 });
    const alice = await signedIn(server);
    const started = Date.now();
    expect(code(await post(alice, 'HANG'))).toEqual([408, 'latex_timeout']);
    expect(Date.now() - started).toBeLessThan(5000);
    expect(await until(() => !groupAlive(spawns[0]!.pid))).toBe(true);
    expect(await leftovers(tmpRoot)).toEqual([]);
    expect(server.logs.some((line) => line.includes('latex: timed out'))).toBe(true);
  });

  it('stops output bombs: one huge file (file-size limit) and many files (directory watchdog)', async () => {
    const { server, spawns, tmpRoot } = await setup({ fileLimitBytes: 1024 * 1024, outputLimitBytes: 2 * 1024 * 1024, pollMs: 40 });
    const alice = await signedIn(server);
    expect(code(await post(alice, 'BIGFILE'))).toEqual([413, 'too_large']);
    const started = Date.now();
    expect(code(await post(alice, 'MANYFILES'))).toEqual([413, 'too_large']);
    expect(Date.now() - started).toBeLessThan(5000);
    for (const spawned of spawns) expect(await until(() => !groupAlive(spawned.pid))).toBe(true);
    expect(await leftovers(tmpRoot)).toEqual([]);
  });

  it('stops the compile when the browser goes away', async () => {
    const { server, spawns, tmpRoot } = await setup();
    const alice = await signedIn(server);
    const abort = new AbortController();
    const reply = latex(alice, 'HANG', { signal: abort.signal }).catch(() => null);
    expect(await until(() => spawns.length === 1)).toBe(true);
    abort.abort();
    await reply;
    expect(await until(() => !groupAlive(spawns[0]!.pid))).toBe(true);
    expect(await until(async () => (await leftovers(tmpRoot)).length === 0)).toBe(true);
    expect(latexStats(server.ctx)).toEqual({ running: 0, waiting: 0 });
  });

  it('runs two compiles at once with four waiting, and refuses the next', async () => {
    const { server } = await setup();
    const users = [];
    for (let i = 0; i < 7; i++) users.push(await signedIn(server, `user${i}`));
    const replies = Promise.all(users.map((user) => post(user, 'SLEEP')));
    await sleep(300);
    expect(latexStats(server.ctx)).toEqual({ running: 2, waiting: 4 });
    const statuses = (await replies).map((reply) => reply.status).sort();
    expect(statuses).toEqual([200, 200, 200, 200, 200, 200, 429]);
    expect(latexStats(server.ctx)).toEqual({ running: 0, waiting: 0 });
  });

  it('runs one compile per user at a time, with two of theirs waiting', async () => {
    const { server } = await setup();
    const alice = await signedIn(server);
    const bob = await signedIn(server, 'bob');
    const replies = Promise.all([1, 2, 3, 4].map(() => post(alice, 'SLEEP')));
    await sleep(300);
    expect(latexStats(server.ctx)).toEqual({ running: 1, waiting: 2 });
    // Someone else is not held up by alice's queue.
    const other = post(bob, 'SLEEP');
    await sleep(100);
    expect(latexStats(server.ctx).running).toBe(2);
    const all = await replies;
    expect(all.map((reply) => reply.status).sort()).toEqual([200, 200, 200, 429]);
    const busy = all.find((reply) => reply.status === 429)!;
    expect(busy.body.error.code).toBe('rate_limited');
    expect(busy.headers.get('retry-after')).toBe('5');
    expect((await other).status).toBe(200);
  });

  it('limits compiles per user over time', async () => {
    const { server } = await setup({ ratePerUser: 3 });
    const alice = await signedIn(server);
    for (let i = 0; i < 3; i++) expect((await post(alice, 'hello')).status).toBe(200);
    const limited = await post(alice, 'hello');
    expect(code(limited)).toEqual([429, 'rate_limited']);
    expect(Number(limited.headers.get('retry-after'))).toBeGreaterThan(0);
    // Refusals before compiling do not count, and other users have their own.
    const bob = await signedIn(server, 'bob');
    expect((await post(bob, 'hello')).status).toBe(200);
  });

  it('sweeps old leftover directories at start and keeps everything else', async () => {
    const { server, tmpRoot } = await setup();
    const old = join(tmpRoot, `${DIR_PREFIX}old`);
    const fresh = join(tmpRoot, `${DIR_PREFIX}fresh`);
    const other = join(tmpRoot, 'unrelated-old');
    await mkdir(old);
    await writeFile(join(old, 'main.log'), 'x');
    await mkdir(fresh);
    await mkdir(other);
    await symlink(other, join(tmpRoot, `${DIR_PREFIX}link`));
    const longAgo = new Date(Date.now() - 60 * 60 * 1000);
    for (const path of [old, other]) await utimes(path, longAgo, longAgo);
    configureLatex(server.ctx, { tmpRoot });
    expect((await readdir(tmpRoot)).sort()).toEqual([`${DIR_PREFIX}fresh`, `${DIR_PREFIX}link`, 'unrelated-old']);
  });
});

// ---------------------------------------------------------------- the real pdflatex

/** A minimal PDF whose page content holds `marker` uncompressed. */
function markerPdf(marker: string): Buffer {
  const content = `% ${marker}\n0 0 m 10 10 l S\n`;
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 100 100] /Contents 4 0 R >>',
    `<< /Length ${content.length} >>\nstream\n${content}endstream`,
  ];
  let out = '%PDF-1.4\n';
  const offsets: number[] = [];
  objects.forEach((body, i) => {
    offsets.push(out.length);
    out += `${i + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xref = out.length;
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets) out += `${String(offset).padStart(10, '0')} 00000 n \n`;
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, 'latin1');
}

describe.skipIf(PDFLATEX === null)('POST /api/latex (real pdflatex)', { timeout: 30_000 }, () => {
  const real = (patch: Partial<LatexConfig> = {}) => setup(patch, PDFLATEX!);

  it('compiles a TikZ picture and a pgfplots plot with every allowed library', async () => {
    const { server, tmpRoot } = await real();
    const alice = await signedIn(server);
    const tikz = await post(alice, '\\begin{tikzpicture}\n\\draw[->] (0,0) -- (2,1) node[right] {$x^2$};\n\\end{tikzpicture}');
    expect(tikz.status).toBe(200);
    expect(tikz.bytes.subarray(0, 5).toString()).toBe('%PDF-');
    const tikzLibraries = LATEX_TIKZ_LIBRARIES.filter((name) => !['fillbetween', 'polar', 'statistics', 'dateplot', 'groupplots'].includes(name));
    const plot = await post(
      alice,
      [
        `\\usetikzlibrary{${tikzLibraries.join(',')}}`,
        '\\usepgfplotslibrary{fillbetween,polar,statistics,dateplot,groupplots}',
        '\\begin{tikzpicture}',
        '\\begin{axis}[xlabel=$x$, ylabel=$y$]',
        '\\addplot[domain=-2:2, samples=20] {x^2};',
        '\\end{axis}',
        '\\end{tikzpicture}',
      ].join('\n'),
    );
    expect(plot.status, JSON.stringify(plot.body)).toBe(200);
    expect(plot.bytes.subarray(0, 5).toString()).toBe('%PDF-');
    expect(await leftovers(tmpRoot)).toEqual([]);
  });

  it('cannot read files outside its directory, and shows nothing of them in the PDF or the message', async () => {
    const { server, tmpRoot, dir } = await real();
    const alice = await signedIn(server);
    const marker = `QWBSECRET${Date.now()}`;
    const secret = join(dir, 'secret.txt');
    await writeFile(secret, `${marker} 1\n${marker} 2\n`);
    const secretPdf = join(dir, 'secret.pdf');
    await writeFile(secretPdf, markerPdf(marker));
    const md5 = createHash('md5').update(await readFile(secret)).digest('hex').toUpperCase();
    const hex = Buffer.from(marker).toString('hex').toUpperCase();

    // The channels work: what TeX can see does reach the message and the PDF.
    const sane = await post(alice, '\\def\\x{SANITY123}\\errmessage{\\x}');
    expect(code(sane)).toEqual([422, 'latex_error']);
    expect(sane.body.error.message).toContain('SANITY123');
    const sanePdf = await post(alice, '\\pdfliteral{\\% SANITYPDF}x');
    expect(sanePdf.status).toBe(200);
    expect(pdfText(sanePdf.bytes)).toContain('SANITYPDF');

    const attempts = [
      `\\pgfplotstableread{${secret}}\\t`,
      '\\pgfplotstableread{../../secret.txt}\\t',
      `\\begin{tikzpicture}\\begin{axis}\\addplot table {${secret}};\\end{axis}\\end{tikzpicture}`,
      `\\foreach \\f in {${dir}/sec}{\\pgfplotstableread{\\f ret.txt}\\t}`,
      `\\begin{tikzpicture}\\node {\\pgfimage{${secretPdf}}};\\end{tikzpicture}`,
      `\\begin{tikzpicture}\\node {\\pgfimage{${join(dir, 'secret')}}};\\end{tikzpicture}`,
      `\\IfFileExists{${secret}}{\\errmessage{FOUND}}{\\errmessage{MISSING}}`,
      `\\errmessage{MD5[\\pdfmdfivesum file {${secret}}] DUMP[\\pdffiledump length 40 {${secret}}] SIZE[\\pdffilesize{${secret}}]}`,
      `\\font\\x=${secret} \\x A`,
      '\\openin',
      // \pdfobj file{} ignores openin_any, and no filter can keep it out: a command can be called by a
      // name built at run time (pgfkeys' .is if, \begin{<name>}, macro arguments). Only the sandbox stops these.
      `\\tikzset{/qwb/.is if={ExplSyntax}}\\tikzset{/qwb=On}\n\\tex_pdfobj:D file{${secret}}\\tex_pdfrefobj:D\\tex_pdflastobj:D x\n\\tikzset{/qwb=Off}`,
      `\\tikzset{/qwb/.is if={ExplSyntax}}\\tikzset{/qwb=On}\n\\tex_pdfobj:D file{../../secret.txt}\\tex_pdfrefobj:D\\tex_pdflastobj:D x\n\\tikzset{/qwb=Off}`,
      `\\def\\x{pdfobj}\\begin\\x file{${secret}}\\pdfrefobj\\pdflastobj x\\end\\x`,
      `\\begin%\n{pdfobj}stream file{${secret}}\\pdfrefobj\\pdflastobj x\\end%\n{pdfobj}`,
      `\\tikzset{/qwb/.is if={ExplSyntax}}\\tikzset{/qwb=On}\n\\tex_pdfmapline:D{+qwbsecret QWB <${secret}}x\n\\tikzset{/qwb=Off}`,
    ];
    for (const source of attempts) {
      const reply = await post(alice, source);
      const text = reply.status === 200 ? pdfText(reply.bytes) : JSON.stringify(reply.body);
      expect([200, 400, 422], source).toContain(reply.status);
      expect(text, source).not.toContain(marker);
      expect(text, source).not.toContain(md5);
      expect(text, source).not.toContain(hex);
      expect(text, source).not.toContain('"message":"FOUND');
    }
    const exists = await post(alice, `\\IfFileExists{${secret}}{\\errmessage{FOUND}}{\\errmessage{MISSING}}`);
    expect(exists.body.error.message).toContain('MISSING');
    const md5Reply = await post(alice, `\\errmessage{MD5[\\pdfmdfivesum file {${secret}}]}`);
    expect(md5Reply.body.error.message).toContain('MD5[]');
    expect(server.logs.join('\n')).not.toContain(marker);
    expect(await leftovers(tmpRoot)).toEqual([]);
  });

  it.skipIf(JAIL === null)('needs the sandbox: without it a figure reaches \\pdfobj file{} past the filter and reads any file', async () => {
    const { server, dir } = await real({ sandbox: 'off' });
    const alice = await signedIn(server);
    const marker = `QWBSECRET${Date.now()}`;
    const secret = join(dir, 'secret.txt');
    await writeFile(secret, `${marker}\n`);
    const source = `\\tikzset{/qwb/.is if={ExplSyntax}}\\tikzset{/qwb=On}\n\\tex_pdfobj:D file{${secret}}\\tex_pdfrefobj:D\\tex_pdflastobj:D x\n\\tikzset{/qwb=Off}`;
    expect(checkLatexSource(source).ok).toBe(true);
    const open = await post(alice, source);
    expect(open.status).toBe(200);
    expect(pdfText(open.bytes)).toContain(marker);
    // The same figure in the sandbox.
    configureLatex(server.ctx, { sandbox: 'auto' });
    const jailed = await post(alice, source);
    expect(jailed.status === 200 ? pdfText(jailed.bytes) : JSON.stringify(jailed.body)).not.toContain(marker);
  });

  it('kills an endless loop with 408 and leaves no process and no directory', async () => {
    const { server, spawns, tmpRoot } = await real({ timeoutMs: 1500 });
    const alice = await signedIn(server);
    expect(code(await post(alice, '\\def\\x{\\x}\\x'))).toEqual([408, 'latex_timeout']);
    expect(await until(() => !groupAlive(spawns[0]!.pid))).toBe(true);
    expect(await leftovers(tmpRoot)).toEqual([]);
  });

  it('stops an output bomb', async () => {
    const { server, spawns, tmpRoot } = await real({ fileLimitBytes: 1024 * 1024, outputLimitBytes: 2 * 1024 * 1024, pollMs: 50 });
    const alice = await signedIn(server);
    const started = Date.now();
    const reply = await post(alice, `\\def\\x{\\message{${'a'.repeat(200)}}\\x}\\x`);
    expect(code(reply)).toEqual([413, 'too_large']);
    expect(Date.now() - started).toBeLessThan(10_000);
    const pages = await post(alice, '\\loop\\shipout\\hbox{\\pdfliteral{0 0 m 1 1 l S}x}\\ifnum0=0 \\repeat');
    expect(code(pages)).toEqual([413, 'too_large']);
    for (const spawned of spawns) expect(await until(() => !groupAlive(spawned.pid))).toBe(true);
    expect(await leftovers(tmpRoot)).toEqual([]);
  });

  it('answers a TeX error with 422 and a short message naming the figure line', async () => {
    const { server, tmpRoot } = await real();
    const alice = await signedIn(server);
    const reply = await post(alice, '\\begin{tikzpicture}\n\\draw (0,0) -- (1,1); \\nosuchcommand\n\\end{tikzpicture}');
    expect(code(reply)).toEqual([422, 'latex_error']);
    const message: string = reply.body.error.message;
    expect(message).toContain('Undefined control sequence.');
    expect(message).toMatch(/\nl\.2 /);
    expect(message.length).toBeLessThanOrEqual(LATEX_ERROR_MAX);
    expect(message).not.toContain(DIR_PREFIX);
    expect(await leftovers(tmpRoot)).toEqual([]);
  });
});
