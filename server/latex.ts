/**
 * LaTeX figures: POST /api/latex (contract: protocol-ai.ts "LATEX FIGURES",
 * spec 7.5). A figure's source is the BODY of a document; the server wraps it
 * in a fixed preamble and runs pdflatex on it in a sandbox:
 *
 * - The source is checked first, on its own (checkLatexSource): plain ASCII
 *   only, no ^^ notation, no command from LATEX_FORBIDDEN (or the few more
 *   below), and \usetikzlibrary / \usepgfplotslibrary only with names from
 *   LATEX_TIKZ_LIBRARIES; those lines move into the preamble. This filter is
 *   NOT what keeps files safe (TeX can build a command's name in too many
 *   ways); it keeps the obvious out and makes the error message plain.
 * - What keeps them safe is how pdflatex runs: shell escape off, kpathsea in
 *   paranoid mode (openin_any=p / openout_any=p: no absolute paths outside the
 *   temporary directory, no "..", no dot files, for reading and writing), an
 *   environment built from scratch (HOME and the TeX output and cache trees
 *   point into the temporary directory), a fresh 0700 temporary directory as
 *   the working and output directory, no font generation, and never as root:
 *   a server running as root runs pdflatex as QUICKWB_LATEX_USER (default
 *   'nobody') and turns the feature off when that user cannot be found.
 * - kpathsea's paranoid mode does not cover everything: pdfTeX's
 *   `\pdfobj file{...}` (and its font map files) open any path the process
 *   can read, and a figure can reach any command by a name built at run time
 *   (pgfkeys' `.is if` handler alone does it), so no source filter can keep
 *   them out. pdflatex therefore also runs inside an operating-system sandbox
 *   that hides every file but the system's programs, the TeX installation and
 *   the temporary directory: sandbox-exec on macOS, bubblewrap (bwrap) on
 *   Linux. The sandbox is tested once at start (pdflatex must run in it and a
 *   file outside it must not be readable); without a working one LaTeX is off,
 *   unless QUICKWB_LATEX_SANDBOX=off says to rely on the rest alone.
 * - Limits: a wall clock (the whole process group is killed: 408), CPU and
 *   file-size limits through a fixed `ulimit` wrapper (its arguments are
 *   passed as argv, never put into the script), a watchdog on the size of the
 *   output directory (413), one compile per user and two at once overall with
 *   a short queue (429 beyond), a per-user rate limit, and a PDF of at most
 *   LATEX_MAX_PDF_BYTES that must start with %PDF-.
 * - The temporary directory is removed when the compile ends however it ends,
 *   and directories left by a crash are swept when the module starts.
 *
 * A TeX error answers 422 with the log's first "! " line and the "l.<n>" line
 * after it, nothing else from the log. Failures are logged as one line each,
 * never with the source.
 *
 * Everything that can be tuned lives in LatexConfig (latexConfig(ctx)), read
 * from ctx and the environment for now; tests change it with configureLatex.
 */
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { chmodSync, chownSync, existsSync, lstatSync, mkdtempSync, readdirSync, readlinkSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { chown, lstat, mkdtemp, readdir, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { constants as osConstants, tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import type { Ctx, Methods, RouteRequest } from './context.ts';
import { HttpError, invalid, readJson } from './http.ts';
import {
  LATEX_ERROR_MAX,
  LATEX_FORBIDDEN,
  LATEX_MAX_PDF_BYTES,
  LATEX_MAX_SOURCE_BYTES,
  LATEX_TIKZ_LIBRARIES,
} from './protocol-ai.ts';
import { requireUser, stillValid } from './sessions.ts';

// ---------------------------------------------------------------- checking

/**
 * Refused as well, beyond the contract's list: \pdfmapfile and \pdfmapline
 * make pdfTeX open a font map (and the font files it names) by absolute path
 * whatever openin_any says, and the rest are the plain ways of calling a
 * command by a name built at run time (which would walk around the list).
 */
const MORE_FORBIDDEN: readonly string[] = [
  'pdfmapfile',
  'pdfmapline',
  'UseName',
  'ExpandArgs',
  'lastnamedcs',
  'makeatletter',
  'ExplSyntaxOn',
  'scantokens',
  'primitive',
  'pdfprimitive',
  'InputIfFileExists',
  'readline',
];
const FORBIDDEN = new Set([...LATEX_FORBIDDEN, ...MORE_FORBIDDEN]);
const LIBRARIES = new Set(LATEX_TIKZ_LIBRARIES);
/** Of LATEX_TIKZ_LIBRARIES, the ones that are pgfplots libraries (the rest load with \usetikzlibrary). */
const PGFPLOTS_LIBRARIES = new Set(['fillbetween', 'polar', 'statistics', 'dateplot', 'groupplots']);
const LIBRARY_COMMANDS = new Set(['usetikzlibrary', 'usepgfplotslibrary']);

export type LatexCheck = { ok: true; libraries: string[]; body: string } | { ok: false; message: string };

type Refusal = { ok: false; message: string; reason: string };

const isLetter = (code: number): boolean => (code >= 65 && code <= 90) || (code >= 97 && code <= 122);

/**
 * Checks a figure's source (the body of a document) without running
 * anything. On success: the libraries it loads (canonical names, in order,
 * once each) and the body to compile, where each \usetikzlibrary{...} /
 * \usepgfplotslibrary{...} became \relax so that line numbers stay the same.
 * The message of a refusal is meant for the person (or model) who wrote it.
 */
export function checkLatexSource(source: string): LatexCheck {
  const checked = inspect(source);
  return checked.ok ? checked : { ok: false, message: checked.message };
}

function inspect(source: string): { ok: true; libraries: string[]; body: string } | Refusal {
  const refuse = (reason: string, message: string): Refusal => ({ ok: false, reason, message });
  if (Buffer.byteLength(source, 'utf8') > LATEX_MAX_SOURCE_BYTES) return refuse('size', 'The figure is too long.');
  for (let i = 0; i < source.length; i++) {
    const c = source.charCodeAt(i);
    if (c !== 9 && c !== 10 && (c < 32 || c > 126)) {
      return refuse('characters', 'A figure may only use plain ASCII characters (write accents and symbols as LaTeX commands).');
    }
  }
  if (source.includes('^^')) return refuse('caret', 'A figure may not use ^^ character codes.');
  const libraries: string[] = [];
  let body = '';
  let copied = 0;
  let i = 0;
  while (i < source.length) {
    if (source[i] !== '\\') {
      i++;
      continue;
    }
    const start = i;
    let end = i + 1;
    if (end < source.length && isLetter(source.charCodeAt(end))) {
      while (end < source.length && isLetter(source.charCodeAt(end))) end++;
    } else {
      end = Math.min(end + 1, source.length);
    }
    const name = source.slice(start + 1, end);
    i = end;
    if (FORBIDDEN.has(name)) return refuse('forbidden', `A figure may not use \\${name}.`);
    if (name === 'begin' || name === 'end') {
      const group = braceGroup(source, end);
      const env = group?.text.trim();
      if (env !== undefined && FORBIDDEN.has(env)) return refuse('forbidden', `A figure may not use \\${name}{${env}}.`);
      continue;
    }
    if (!LIBRARY_COMMANDS.has(name)) continue;
    const group = braceGroup(source, end);
    if (!group || !/^[A-Za-z0-9.,\s-]*$/.test(group.text)) {
      return refuse('library', `Name the libraries in plain text, like \\${name}{calc}.`);
    }
    for (const raw of group.text.split(',')) {
      const library = raw.trim();
      if (library === '') continue;
      if (!LIBRARIES.has(library)) return refuse('library', `The library ${library.slice(0, 60)} is not available.`);
      if (!libraries.includes(library)) libraries.push(library);
    }
    const lines = source.slice(start, group.end).split('\n').length - 1;
    body += `${source.slice(copied, start)}\\relax ${'\n'.repeat(lines)}`;
    copied = group.end;
    i = group.end;
  }
  body += source.slice(copied);
  if (body.replaceAll('\\relax ', '').trim() === '') return refuse('empty', 'The figure is empty.');
  return { ok: true, libraries, body };
}

/** The `{...}` group (without nested braces) after spaces at `from`, or null. */
function braceGroup(source: string, from: number): { text: string; end: number } | null {
  let i = from;
  while (i < source.length && (source[i] === ' ' || source[i] === '\t' || source[i] === '\n')) i++;
  if (source[i] !== '{') return null;
  const close = source.indexOf('}', i + 1);
  if (close < 0) return null;
  const text = source.slice(i + 1, close);
  if (text.includes('{')) return null;
  return { text, end: close + 1 };
}

/** The fixed document around a figure: the file names and every line are the server's. */
export function latexDocument(libraries: readonly string[]): string {
  const tikz = libraries.filter((name) => LIBRARIES.has(name) && !PGFPLOTS_LIBRARIES.has(name));
  const pgfplots = libraries.filter((name) => PGFPLOTS_LIBRARIES.has(name));
  return [
    '\\documentclass[border=4pt]{standalone}',
    '\\usepackage{amsmath,amssymb}',
    '\\usepackage{tikz}',
    '\\usepackage{pgfplots}',
    '\\pgfplotsset{compat=1.18}',
    // Not every TeX installation has these; a figure that needs a missing one fails on its own.
    '\\IfFileExists{circuitikz.sty}{\\usepackage{circuitikz}}{}',
    '\\IfFileExists{tikz-3dplot.sty}{\\usepackage{tikz-3dplot}}{}',
    '\\IfFileExists{chemfig.sty}{\\usepackage{chemfig}}{}',
    ...(tikz.length > 0 ? [`\\usetikzlibrary{${tikz.join(',')}}`] : []),
    ...(pgfplots.length > 0 ? [`\\usepgfplotslibrary{${pgfplots.join(',')}}`] : []),
    '\\begin{document}',
    // A file of its own, so that TeX's l.<n> counts the figure's own lines.
    `\\input{${FIGURE_FILE}}`,
    '\\end{document}',
    '',
  ].join('\n');
}

// ---------------------------------------------------------------- configuration

/** How a compile was started (tests check that no user data reaches it). */
export interface LatexSpawn {
  readonly pid: number;
  readonly command: string;
  readonly argv: readonly string[];
  readonly env: Readonly<Record<string, string>>;
  readonly cwd: string;
  readonly uid: number | null;
}

/** The operating-system sandbox pdflatex runs in. */
export interface LatexJail {
  readonly kind: 'sandbox-exec' | 'bwrap';
  /** The sandbox program. */
  readonly program: string;
  /** The TeX installation's own directory (read-only inside the sandbox). */
  readonly texRoot: string;
}

export interface LatexConfig {
  /** QUICKWB_LATEX_USER: whom pdflatex runs as when the server is root. */
  user: string;
  /** The server's own uid (-1 where there are none). */
  serverUid: number;
  /** Whom pdflatex runs as; null = as the server itself (which is not root). */
  runAs: { uid: number; gid: number } | null;
  /**
   * QUICKWB_LATEX_SANDBOX: 'auto' runs pdflatex in the system's sandbox
   * (LaTeX is off without one); 'off' relies on kpathsea and file permissions alone.
   */
  sandbox: 'auto' | 'off';
  /** The sandbox in use (resolved from `sandbox`); null = none. */
  jail: LatexJail | null;
  /** Why pdflatex cannot be run safely, or null when it can. */
  unavailable: string | null;
  /** Where the qwb-latex-* directories go. */
  tmpRoot: string;
  timeoutMs: number;
  cpuSeconds: number;
  /** Largest single file (ulimit -f) and the whole output directory (watchdog). */
  fileLimitBytes: number;
  outputLimitBytes: number;
  /** Address space (ulimit -v, where the system has it). */
  memoryKb: number;
  /** How often the output directory is measured. */
  pollMs: number;
  maxRunning: number;
  maxRunningPerUser: number;
  maxWaiting: number;
  maxWaitingPerUser: number;
  ratePerUser: number;
  rateWindowMs: number;
  /** A qwb-latex-* directory this much older than now is a leftover. */
  staleMs: number;
  /** Called with every compile started (tests). */
  onSpawn: ((spawned: LatexSpawn) => void) | null;
}

export const DIR_PREFIX = 'qwb-latex-';
const MAIN_FILE = 'main.tex';
const FIGURE_FILE = 'figure.tex';
const MINUTE = 60_000;

/**
 * The defaults of spec 7.5, not yet resolved (resolveLatexConfig finds the
 * user to run as and the sandbox). `user` is ctx.latexUser.
 */
export function defaultLatexConfig(env: NodeJS.ProcessEnv = process.env, user?: string): LatexConfig {
  const serverUid = typeof process.getuid === 'function' ? process.getuid() : -1;
  return {
    user: user?.trim() || env['QUICKWB_LATEX_USER']?.trim() || 'nobody',
    serverUid,
    runAs: null,
    sandbox: /^(off|false|0|no|none)$/i.test(env['QUICKWB_LATEX_SANDBOX']?.trim() ?? '') ? 'off' : 'auto',
    jail: null,
    unavailable: null,
    tmpRoot: tmpdir(),
    timeoutMs: 20_000,
    cpuSeconds: 20,
    fileLimitBytes: LATEX_MAX_PDF_BYTES + 1024 * 1024,
    outputLimitBytes: LATEX_MAX_PDF_BYTES + 4 * 1024 * 1024,
    memoryKb: 1024 * 1024,
    pollMs: 250,
    maxRunning: 2,
    maxRunningPerUser: 1,
    maxWaiting: 4,
    // A solve compiles up to three figures side by side: one runs, two wait.
    maxWaitingPerUser: 2,
    ratePerUser: 30,
    rateWindowMs: 10 * MINUTE,
    staleMs: 10 * MINUTE,
    onSpawn: null,
  };
}

const USER_NAME = /^[A-Za-z_][A-Za-z0-9._-]{0,31}$/;

/** The uid and gid of a user name, from id(1); null when there is no such user. */
function lookupUser(name: string): { uid: number; gid: number } | null {
  if (!USER_NAME.test(name)) return null;
  for (const id of ['/usr/bin/id', '/bin/id']) {
    try {
      const run = (flag: string): number => {
        const out = execFileSync(id, [flag, name], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000 });
        const value = Number(out.trim());
        if (!Number.isInteger(value) || value < 0 || value > 0xffffffff) throw new Error('not a number');
        // macOS's nobody is -2, which id prints unsigned; spawn() wants an int32.
        return value > 0x7fffffff ? value - 0x100000000 : value;
      };
      return { uid: run('-u'), gid: run('-g') };
    } catch {
      // Try the next place, or there is no such user.
    }
  }
  return null;
}

/**
 * Whom pdflatex runs as. Not root: as the server. Root: as `user`, which
 * must exist and must not be root itself; otherwise LaTeX is unavailable.
 */
export function resolveRunAs(
  serverUid: number,
  user: string,
  lookup: (name: string) => { uid: number; gid: number } | null = lookupUser,
): { runAs: { uid: number; gid: number } | null; unavailable: string | null } {
  if (serverUid !== 0) return { runAs: null, unavailable: null };
  const found = lookup(user);
  if (!found) return { runAs: null, unavailable: `the server runs as root and the user "${user.slice(0, 32)}" was not found` };
  if (found.uid === 0 || found.gid === 0) return { runAs: null, unavailable: `the user "${user.slice(0, 32)}" is root` };
  return { runAs: found, unavailable: null };
}

/**
 * macOS: everything may be stat'ed, but file contents can only be read from
 * the system (not /usr/local, where Homebrew keeps its configuration and
 * data on Intel Macs), the TeX installation (TEX) and the compile's
 * directory (DIR), the only place that can be written; no network. Later
 * rules win. TEX and DIR are parameters (`-D NAME=value`), never put into
 * the profile.
 */
const SANDBOX_PROFILE = [
  '(version 1)',
  '(allow default)',
  '(deny network*)',
  '(deny file-write*)',
  '(allow file-write* (subpath (param "DIR")) (literal "/dev/null"))',
  '(deny file-read-data)',
  '(allow file-read-data (literal "/") (subpath "/usr") (subpath "/bin") (subpath "/System") (subpath "/Library/TeX")',
  '  (subpath "/private/var/db/dyld") (subpath "/private/var/select") (subpath "/dev"))',
  '(deny file-read-data (subpath "/usr/local"))',
  '(allow file-read-data (subpath (param "TEX")) (subpath (param "DIR")))',
].join('\n');

/** Where the sandbox programs are looked for (never PATH). */
const SANDBOX_EXEC = '/usr/bin/sandbox-exec';
const BWRAP_PLACES = ['/usr/bin/bwrap', '/bin/bwrap', '/usr/local/bin/bwrap'];

/**
 * The directory of the TeX installation pdflatex belongs to: the nearest of
 * its binary's three parent directories holding texmf-dist (TeX Live,
 * MacTeX) or share/texmf-dist (Homebrew), or the "texlive" directory above
 * it (which holds texmf-local and the other years); else the binary's own
 * directory (a distribution's TeX lives under /usr, which the sandbox shows).
 */
export function texRootOf(pdflatex: string): string {
  let bin: string;
  try {
    bin = dirname(realpathSync(pdflatex));
  } catch {
    bin = dirname(pdflatex);
  }
  for (let dir = bin, i = 0; i < 3 && dir !== dirname(dir); i++, dir = dirname(dir)) {
    if (existsSync(join(dir, 'texmf-dist')) || existsSync(join(dir, 'share', 'texmf-dist'))) {
      return basename(dirname(dir)) === 'texlive' ? dirname(dir) : dir;
    }
  }
  return bin;
}

/** The sandbox this system offers for `pdflatex`, or why there is none. */
export function findJail(
  mode: LatexConfig['sandbox'],
  pdflatex: string,
  platform: NodeJS.Platform = process.platform,
  exists: (path: string) => boolean = existsSync,
): { jail: LatexJail | null; unavailable: string | null } {
  if (mode === 'off') return { jail: null, unavailable: null };
  if (platform === 'darwin' && exists(SANDBOX_EXEC)) {
    return { jail: { kind: 'sandbox-exec', program: SANDBOX_EXEC, texRoot: texRootOf(pdflatex) }, unavailable: null };
  }
  if (platform === 'linux') {
    const program = BWRAP_PLACES.find((place) => exists(place));
    if (program) return { jail: { kind: 'bwrap', program, texRoot: texRootOf(pdflatex) }, unavailable: null };
    return { jail: null, unavailable: 'there is no sandbox for pdflatex (install bubblewrap, or set QUICKWB_LATEX_SANDBOX=off)' };
  }
  return { jail: null, unavailable: 'there is no sandbox for pdflatex on this system (set QUICKWB_LATEX_SANDBOX=off to run it without one)' };
}

/**
 * Linux: a new root holding only /usr (and /bin, /lib... as they are), the
 * TeX configuration and format directories, the TeX installation, a fresh
 * /dev, /proc and /tmp, and the compile's directory, the only one writable;
 * new user, pid, network, ipc and uts namespaces. Not --new-session: the
 * sandbox must stay in the process group that the server kills.
 */
function bwrapArgs(jail: LatexJail, dir: string): string[] {
  const args = ['--unshare-all', '--die-with-parent', '--ro-bind', '/usr', '/usr'];
  for (const top of ['/bin', '/sbin', '/lib', '/lib32', '/lib64', '/libx32']) {
    const info = lstatSync(top, { throwIfNoEntry: false });
    if (info?.isSymbolicLink()) args.push('--symlink', readlinkSync(top), top);
    else if (info?.isDirectory()) args.push('--ro-bind', top, top);
  }
  const extra = ['/etc/texmf', '/var/lib/texmf', '/etc/ld.so.cache', '/etc/alternatives'];
  if (jail.texRoot !== '/usr' && !jail.texRoot.startsWith('/usr/')) extra.push(jail.texRoot);
  for (const path of extra) args.push('--ro-bind-try', path, path);
  args.push('--dev', '/dev', '--proc', '/proc', '--tmpfs', '/tmp', '--bind', dir, dir, '--chdir', dir, '--');
  return args;
}

/** `inner` (a command and its arguments) as run inside the jail for directory `dir`. */
function jailed(jail: LatexJail | null, dir: string, inner: readonly string[]): { command: string; argv: string[] } {
  if (!jail) return { command: inner[0]!, argv: inner.slice(1) };
  if (jail.kind === 'sandbox-exec') {
    return { command: jail.program, argv: ['-D', `DIR=${dir}`, '-D', `TEX=${jail.texRoot}`, '-p', SANDBOX_PROFILE, ...inner] };
  }
  return { command: jail.program, argv: [...bwrapArgs(jail, dir), ...inner] };
}

/** Run inside the jail at start: fails unless the probe file is unreadable and pdflatex runs. */
const SELF_TEST_SCRIPT = '! /bin/cat "$1" >/dev/null 2>&1 && exec "$2" -version >/dev/null 2>&1';

/**
 * Checks that the jail works here: pdflatex starts in it, as whom it will run
 * as, and a world-readable file outside the compile's directory stays out of
 * reach. Null when it does, else why not.
 */
function testJail(config: LatexConfig, pdflatex: string): string | null {
  const jail = config.jail;
  if (!jail) return null;
  let probeDir: string | null = null;
  let work: string | null = null;
  try {
    const root = realpathSync(config.tmpRoot);
    probeDir = mkdtempSync(join(root, `${DIR_PREFIX}probe-`));
    chmodSync(probeDir, 0o755);
    const probe = join(probeDir, 'probe.txt');
    writeFileSync(probe, 'probe\n', { mode: 0o644 });
    work = mkdtempSync(join(root, DIR_PREFIX));
    if (config.runAs) chownSync(work, config.runAs.uid, config.runAs.gid);
    const { command, argv } = jailed(jail, work, ['/bin/sh', '-c', SELF_TEST_SCRIPT, 'sh', probe, pdflatex]);
    const run = spawnSync(command, argv, {
      cwd: work,
      env: cleanEnv(work, pdflatex),
      stdio: 'ignore',
      timeout: 15_000,
      killSignal: 'SIGKILL',
      ...(config.runAs ? { uid: config.runAs.uid, gid: config.runAs.gid } : {}),
    });
    if (run.error) return `the sandbox ${jail.program} could not be started (${(run.error as NodeJS.ErrnoException).code ?? 'error'})`;
    if (run.status !== 0) return `the sandbox ${jail.program} does not work here (pdflatex did not run in it, or files outside it could be read)`;
    return null;
  } catch (err) {
    return `the sandbox could not be tested (${(err as NodeJS.ErrnoException).code ?? 'error'})`;
  } finally {
    for (const path of [probeDir, work]) if (path) rmSync(path, { recursive: true, force: true });
  }
}

/**
 * Fills in whom pdflatex runs as, the sandbox and whether LaTeX can run at
 * all (tested once, here, when it looks like it can).
 */
export function resolveLatexConfig(base: LatexConfig, pdflatex: string | null): LatexConfig {
  const config: LatexConfig = { ...base, ...resolveRunAs(base.serverUid, base.user), jail: null };
  if (config.unavailable !== null || pdflatex === null) return config;
  Object.assign(config, findJail(config.sandbox, pdflatex));
  if (config.unavailable === null) config.unavailable = testJail(config, pdflatex);
  return config;
}

interface LatexState {
  config: LatexConfig;
  queue: LatexQueue;
  /** The reason last logged for being unavailable (logged once). */
  logged: string | null;
}

const states = new WeakMap<Ctx, LatexState>();

/**
 * Turns LaTeX off when it cannot run safely and sweeps leftovers. Runs on the
 * first request that reaches this module; api.ts may call it at start-up so
 * that GET /api/session is right from the first request.
 */
export function setup(ctx: Ctx): void {
  state(ctx);
}

/** The settings in force for this server. */
export function latexConfig(ctx: Ctx): LatexConfig {
  return state(ctx).config;
}

/**
 * Changes settings (tests). A new user, uid or sandbox mode is resolved (and
 * the sandbox tested) again unless the patch sets the outcome itself; a new
 * temporary root is swept.
 */
export function configureLatex(ctx: Ctx, patch: Partial<LatexConfig>): LatexConfig {
  const current = state(ctx);
  let config: LatexConfig = { ...current.config, ...patch };
  const changed = patch.serverUid !== undefined || patch.user !== undefined || patch.sandbox !== undefined;
  if (changed && patch.runAs === undefined && patch.jail === undefined && patch.unavailable === undefined) {
    config = resolveLatexConfig(config, ctx.pdflatex);
  }
  current.config = config;
  current.queue = new LatexQueue(config);
  apply(ctx, current);
  if (patch.tmpRoot !== undefined) sweep(ctx, config);
  return config;
}

/** Compiles running and waiting right now (tests). */
export function latexStats(ctx: Ctx): { running: number; waiting: number } {
  return state(ctx).queue.stats();
}

function state(ctx: Ctx): LatexState {
  let found = states.get(ctx);
  if (!found) {
    const config = resolveLatexConfig(defaultLatexConfig(process.env, ctx.latexUser), ctx.pdflatex);
    found = { config, queue: new LatexQueue(config), logged: null };
    states.set(ctx, found);
    apply(ctx, found);
    sweep(ctx, config);
  }
  return found;
}

/** Reports the feature as off when pdflatex cannot run safely. */
function apply(ctx: Ctx, current: LatexState): void {
  const why = current.config.unavailable;
  ctx.features.latex = ctx.pdflatex !== null && why === null;
  if (why !== null && ctx.pdflatex !== null && current.logged !== why) {
    current.logged = why;
    ctx.log(`[quickwb] LaTeX figures are off: ${why}.`);
  }
  const bare = 'no sandbox';
  if (why === null && ctx.pdflatex !== null && current.config.jail === null && current.logged !== bare) {
    current.logged = bare;
    ctx.log('[quickwb] LaTeX figures run without a sandbox (QUICKWB_LATEX_SANDBOX=off): a figure can read any file that pdflatex\'s user can.');
  }
}

/** Removes qwb-latex-* directories that a crash left behind (only ours, only old ones). */
function sweep(ctx: Ctx, config: LatexConfig): void {
  let names: string[];
  try {
    names = readdirSync(config.tmpRoot);
  } catch {
    return;
  }
  const owners = new Set<number>();
  if (config.serverUid >= 0) owners.add(config.serverUid);
  if (config.runAs) owners.add(config.runAs.uid);
  const before = Date.now() - config.staleMs;
  let removed = 0;
  for (const name of names) {
    if (!name.startsWith(DIR_PREFIX)) continue;
    const path = join(config.tmpRoot, name);
    try {
      const info = lstatSync(path);
      if (!info.isDirectory() || (owners.size > 0 && !owners.has(info.uid)) || info.mtimeMs > before) continue;
      rmSync(path, { recursive: true, force: true });
      removed++;
    } catch {
      // Gone already, or not ours to remove.
    }
  }
  if (removed > 0) ctx.log(`[quickwb] latex: removed ${removed} leftover temporary director${removed === 1 ? 'y' : 'ies'}.`);
}

// ---------------------------------------------------------------- admission

/** Thrown when the queue is full. */
class QueueFull extends Error {}

interface Waiter {
  readonly userId: string;
  readonly admit: () => void;
}

/**
 * At most maxRunning compiles at once and maxRunningPerUser of each user;
 * the rest wait in arrival order (a user at their own limit does not hold up
 * the others), at most maxWaiting in all and maxWaitingPerUser each.
 */
class LatexQueue {
  private running = 0;
  private readonly users = new Map<string, { running: number; waiting: number }>();
  private readonly waiting: Waiter[] = [];
  private readonly limits: LatexConfig;

  constructor(limits: LatexConfig) {
    this.limits = limits;
  }

  stats(): { running: number; waiting: number } {
    return { running: this.running, waiting: this.waiting.length };
  }

  /** Resolves with the function that gives the slot back; rejects with QueueFull, or when `signal` aborts the wait. */
  enter(userId: string, signal?: AbortSignal): Promise<() => void> {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) return reject(new Error('aborted'));
      const user = this.user(userId);
      const release = (): void => {
        let done = false;
        resolve(() => {
          if (done) return;
          done = true;
          this.running--;
          user.running--;
          this.forget(userId);
          this.pump();
        });
      };
      if (this.canRun(user)) {
        this.running++;
        user.running++;
        return release();
      }
      if (this.waiting.length >= this.limits.maxWaiting || user.waiting >= this.limits.maxWaitingPerUser) {
        this.forget(userId);
        return reject(new QueueFull());
      }
      const abandon = (): void => {
        const at = this.waiting.indexOf(waiter);
        if (at < 0) return;
        this.waiting.splice(at, 1);
        user.waiting--;
        this.forget(userId);
        reject(new Error('aborted'));
      };
      const waiter: Waiter = {
        userId,
        admit: () => {
          signal?.removeEventListener('abort', abandon);
          user.waiting--;
          this.running++;
          user.running++;
          release();
        },
      };
      signal?.addEventListener('abort', abandon, { once: true });
      user.waiting++;
      this.waiting.push(waiter);
    });
  }

  private user(userId: string): { running: number; waiting: number } {
    let user = this.users.get(userId);
    if (!user) {
      user = { running: 0, waiting: 0 };
      this.users.set(userId, user);
    }
    return user;
  }

  private forget(userId: string): void {
    const user = this.users.get(userId);
    if (user && user.running === 0 && user.waiting === 0) this.users.delete(userId);
  }

  private canRun(user: { running: number }): boolean {
    return this.running < this.limits.maxRunning && user.running < this.limits.maxRunningPerUser;
  }

  private pump(): void {
    for (let i = 0; i < this.waiting.length && this.running < this.limits.maxRunning; ) {
      const next = this.waiting[i]!;
      if (!this.canRun(this.user(next.userId))) {
        i++;
        continue;
      }
      this.waiting.splice(i, 1);
      next.admit();
    }
  }
}

// ---------------------------------------------------------------- compiling

const unavailableError = (): HttpError =>
  new HttpError(503, 'latex_unavailable', 'LaTeX figures are not available on this server.');
const busyError = (): HttpError =>
  new HttpError(429, 'rate_limited', 'Too many figures are being drawn right now. Try again in a moment.', { retryAfterS: 5 });
const tooLargeError = (): HttpError => new HttpError(413, 'too_large', 'The figure is too large.');
const timeoutError = (): HttpError => new HttpError(408, 'latex_timeout', 'The figure took too long to draw.');

/**
 * The script that sets the limits and then becomes pdflatex. It is a
 * constant: the numbers are $1..$3 and the command line is "$@".
 */
const LIMITS_SCRIPT = 'ulimit -f "$1" && ulimit -t "$2" || exit 125; ulimit -v "$3" 2>/dev/null; shift 3; exec "$@"';
const LIMITS_FAILED = 125;

/** The arguments of pdflatex besides the output directory and MAIN_FILE. */
const PDFLATEX_FLAGS: readonly string[] = [
  '-no-shell-escape',
  '-interaction=nonstopmode',
  '-halt-on-error',
  '-no-mktex=tfm',
  '-no-mktex=pk',
];

/** Everything pdflatex sees of its environment. */
function cleanEnv(dir: string, pdflatex: string): Record<string, string> {
  return {
    PATH: `${dirname(pdflatex)}:/usr/bin:/bin`,
    HOME: dir,
    TEXMFOUTPUT: dir,
    TEXMFVAR: dir,
    openin_any: 'p',
    openout_any: 'p',
    shell_escape: 'f',
    max_print_line: '1000',
  };
}

/**
 * Compiles a figure for a user with every limit of the route (except reading
 * the request): the check, availability, the rate limit and the queue. The
 * MCP render tool uses this too. Rejects with an HttpError.
 */
export async function renderLatex(ctx: Ctx, userId: string, source: string, signal?: AbortSignal): Promise<Buffer> {
  const current = state(ctx);
  const config = current.config;
  if (!ctx.features.latex || ctx.pdflatex === null || config.unavailable !== null) {
    ctx.log('[quickwb] latex: refused, not available.');
    throw unavailableError();
  }
  const checked = inspect(source);
  if (!checked.ok) {
    ctx.log(`[quickwb] latex: refused (${checked.reason}).`);
    throw checked.reason === 'size' ? new HttpError(413, 'too_large', checked.message) : invalid(checked.message);
  }
  const rateKey = `latex:${userId}`;
  const wait = ctx.limiter.take(rateKey, config.ratePerUser, config.rateWindowMs);
  if (wait > 0) {
    ctx.log('[quickwb] latex: rate limited.');
    const minutes = Math.max(1, Math.ceil(wait / MINUTE));
    throw new HttpError(
      429,
      'rate_limited',
      `That is a lot of figures in a short time. Try again in ${minutes} minute${minutes === 1 ? '' : 's'}.`,
      { retryAfterS: Math.ceil(wait / 1000) },
    );
  }
  let leave: () => void;
  try {
    leave = await current.queue.enter(userId, signal);
  } catch (err) {
    ctx.limiter.refund(rateKey);
    if (err instanceof QueueFull) {
      ctx.log('[quickwb] latex: refused, too many compiles at once.');
      throw busyError();
    }
    throw abandoned();
  }
  try {
    return await compile(ctx, config, ctx.pdflatex, checked.libraries, checked.body, signal);
  } finally {
    leave();
  }
}

const abandoned = (): HttpError => new HttpError(408, 'timeout', 'The request was abandoned.');

type Ending = 'timeout' | 'output' | 'aborted' | null;

async function compile(
  ctx: Ctx,
  config: LatexConfig,
  pdflatex: string,
  libraries: readonly string[],
  body: string,
  signal: AbortSignal | undefined,
): Promise<Buffer> {
  const started = performance.now();
  const ms = (): number => Math.round(performance.now() - started);
  // mkdtemp makes it 0700. The real path: the sandbox matches paths after symlinks (macOS's /var is one).
  const dir = await realpath(await mkdtemp(join(config.tmpRoot, DIR_PREFIX)));
  let pid: number | undefined;
  try {
    const main = join(dir, MAIN_FILE);
    const figure = join(dir, FIGURE_FILE);
    await writeFile(main, latexDocument(libraries), { flag: 'wx', mode: 0o644 });
    // Ends in a comment sign: the line break that ends the file would otherwise be a space beside the figure.
    await writeFile(figure, `${body.replace(/\s+$/, '')}%\n`, { flag: 'wx', mode: 0o644 });
    const runAs = config.runAs;
    if (runAs) {
      for (const path of [dir, main, figure]) await chown(path, runAs.uid, runAs.gid);
    }
    if (signal?.aborted) throw abandoned();
    const env = cleanEnv(dir, pdflatex);
    const { command, argv } = jailed(config.jail, dir, [
      '/bin/sh',
      '-c',
      LIMITS_SCRIPT,
      'sh',
      String(Math.ceil(config.fileLimitBytes / 512)),
      String(Math.max(1, Math.ceil(config.cpuSeconds))),
      String(Math.ceil(config.memoryKb)),
      pdflatex,
      ...PDFLATEX_FLAGS,
      `-output-directory=${dir}`,
      MAIN_FILE,
    ]);
    const run = await new Promise<{ code: number | null; signal: NodeJS.Signals | null; ending: Ending; error: NodeJS.ErrnoException | null }>(
      (resolve) => {
        let ending: Ending = null;
        let settled = false;
        let polling = false;
        const child = spawn(command, argv, {
          cwd: dir,
          env,
          detached: true,
          stdio: 'ignore',
          ...(runAs ? { uid: runAs.uid, gid: runAs.gid } : {}),
        });
        pid = child.pid;
        const stop = (why: Ending): void => {
          if (ending === null) ending = why;
          killGroup(pid);
        };
        const timer = setTimeout(() => stop('timeout'), config.timeoutMs);
        const poll = setInterval(() => {
          if (polling) return;
          polling = true;
          void dirSize(dir)
            .then((size) => {
              if (size > config.outputLimitBytes) stop('output');
            })
            .finally(() => {
              polling = false;
            });
        }, config.pollMs);
        const onAbort = (): void => stop('aborted');
        signal?.addEventListener('abort', onAbort, { once: true });
        const settle = (code: number | null, sig: NodeJS.Signals | null, error: NodeJS.ErrnoException | null): void => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          clearInterval(poll);
          signal?.removeEventListener('abort', onAbort);
          resolve({ code, signal: sig, ending, error });
        };
        child.on('error', (error) => settle(null, null, error));
        child.on('close', (code, sig) => settle(code, sig, null));
        if (pid !== undefined && config.onSpawn) {
          config.onSpawn({ pid, command, argv, env, cwd: dir, uid: runAs?.uid ?? null });
        }
      },
    );
    // Anything the group started is gone too.
    killGroup(pid);
    if (run.error) {
      ctx.log(`[quickwb] latex: pdflatex could not be started (${run.error.code ?? 'error'}).`);
      throw unavailableError();
    }
    if (run.ending === 'aborted') {
      ctx.log(`[quickwb] latex: abandoned by the client after ${ms()} ms.`);
      throw abandoned();
    }
    if (run.ending === 'timeout' || killedBy(run, 'SIGXCPU')) {
      ctx.log(`[quickwb] latex: timed out after ${ms()} ms.`);
      throw timeoutError();
    }
    if (run.ending === 'output' || killedBy(run, 'SIGXFSZ')) {
      ctx.log(`[quickwb] latex: output limit reached after ${ms()} ms.`);
      throw tooLargeError();
    }
    if (run.code === LIMITS_FAILED) {
      ctx.log('[quickwb] latex: the limits could not be set.');
      throw unavailableError();
    }
    if (run.code !== 0) {
      ctx.log(`[quickwb] latex: TeX error (${run.signal ?? `exit ${run.code}`}) after ${ms()} ms.`);
      throw texError(await errorMessage(dir));
    }
    const pdfPath = join(dir, 'main.pdf');
    const info = await stat(pdfPath).catch(() => null);
    if (!info?.isFile()) {
      ctx.log(`[quickwb] latex: no output after ${ms()} ms.`);
      throw texError((await errorMessage(dir)) ?? 'The figure has nothing to draw.');
    }
    if (info.size > LATEX_MAX_PDF_BYTES) {
      ctx.log('[quickwb] latex: the PDF is too large.');
      throw tooLargeError();
    }
    const pdf = await readFile(pdfPath);
    if (pdf.subarray(0, 5).toString('latin1') !== '%PDF-') {
      ctx.log('[quickwb] latex: the output is not a PDF.');
      throw texError('The figure could not be drawn.');
    }
    return pdf;
  } finally {
    killGroup(pid);
    await rm(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }).catch((err: NodeJS.ErrnoException) => {
      ctx.log(`[quickwb] latex: could not remove a temporary directory (${err.code ?? 'error'}).`);
    });
  }
}

/** pdflatex died of `name`: directly, or inside bwrap, which exits with 128 + the signal's number. */
function killedBy(run: { code: number | null; signal: NodeJS.Signals | null }, name: 'SIGXCPU' | 'SIGXFSZ'): boolean {
  return run.signal === name || run.code === 128 + osConstants.signals[name];
}

/** SIGKILL to the process group (it was spawned detached, so its pid is the group's). */
function killGroup(pid: number | undefined): void {
  if (pid === undefined || pid <= 0) return;
  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    // Already gone.
  }
}

async function dirSize(dir: string): Promise<number> {
  let total = 0;
  for (const name of await readdir(dir).catch(() => [] as string[])) {
    const info = await lstat(join(dir, name)).catch(() => null);
    if (info) total += info.size;
  }
  return total;
}

const texError = (message: string | null): HttpError =>
  new HttpError(422, 'latex_error', message ?? 'The figure could not be drawn.');

/**
 * TeX's error for the person: the log's first "! " line and the "l.<n>" line
 * that follows it (the figure's own line, as figure.tex is its own file), cut
 * to LATEX_ERROR_MAX. Null when the log has no such line.
 */
async function errorMessage(dir: string): Promise<string | null> {
  const log = await readFile(join(dir, 'main.log'), 'latin1').catch(() => '');
  return texErrorMessage(log, dir);
}

/** Exported for the tests: the message of a log (`dir` is taken out of it). */
export function texErrorMessage(log: string, dir = ''): string | null {
  const lines = log.split(/\r?\n/);
  const at = lines.findIndex((line) => line.startsWith('! '));
  if (at < 0) return null;
  const parts = [lines[at]!.slice(2).trim()];
  for (let i = at + 1; i < Math.min(lines.length, at + 60); i++) {
    if (/^l\.\d+/.test(lines[i]!)) {
      parts.push(lines[i]!.trimEnd());
      break;
    }
  }
  let message = parts.join('\n');
  if (dir) message = message.replaceAll(`${dir}/`, '').replaceAll(dir, '.');
  message = message.replace(/[^\x20-\x7e\n]/g, '?');
  return message.length > LATEX_ERROR_MAX ? `${message.slice(0, LATEX_ERROR_MAX - 3)}...` : message;
}

// ---------------------------------------------------------------- the route

/** The request body: JSON escaping can at most double an ASCII source. */
const BODY_LIMIT = LATEX_MAX_SOURCE_BYTES * 2 + 1024;

/** The methods of a path this module answers, or null (api.ts then asks the next module). */
export function routes(ctx: Ctx, r: RouteRequest): Methods | null {
  if (r.path !== 'latex') return null;
  return { POST: () => postLatex(ctx, r) };
}

async function postLatex(ctx: Ctx, r: RouteRequest): Promise<void> {
  const user = requireUser(ctx, r);
  // Resolves the configuration (and turns the feature off if need be) before anything is read.
  state(ctx);
  if (!ctx.features.latex) {
    ctx.log('[quickwb] latex: refused, not available.');
    throw unavailableError();
  }
  const body = await readJson(r.req, BODY_LIMIT, ctx.bodyPace);
  stillValid(ctx, user);
  const source = body['source'];
  if (typeof source !== 'string') throw invalid('The figure source is missing.');
  if (Buffer.byteLength(source, 'utf8') > LATEX_MAX_SOURCE_BYTES) {
    ctx.log('[quickwb] latex: refused (size).');
    throw new HttpError(413, 'too_large', 'The figure is too long.');
  }
  // A browser that goes away stops its compile.
  const gone = new AbortController();
  const onClose = (): void => {
    if (!r.res.writableFinished) gone.abort();
  };
  r.res.on('close', onClose);
  try {
    const pdf = await renderLatex(ctx, user.userId, source, gone.signal);
    r.res.writeHead(200, {
      'Content-Type': 'application/pdf',
      'Content-Length': pdf.length,
      'Content-Disposition': 'inline; filename="figure.pdf"',
      'Content-Security-Policy': "default-src 'none'; sandbox",
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    });
    r.res.end(pdf);
  } finally {
    r.res.off('close', onClose);
  }
}
