#!/usr/bin/env node
// A throwaway QuickWB server for tests: the real one (server/main.ts with the built web app in dist/), on a free
// port of 127.0.0.1, with an empty data directory of its own and no way to reach the Claude API.
//
//   node Tools/server/start.mjs [--users alice,bob:secret] [--env QUICKWB_SIGNUP=approval] [--keep] [--minutes 240] [--log]
//
// Prints one line of JSON once it answers, and nothing else on stdout:
//   {"url":"http://127.0.0.1:PORT/","pid":PID,"dataDir":"...","users":[{"username","password","id","role"}]}
// Stop it with SIGTERM or SIGINT to that pid (it prints nothing more and exits 0): the server is ended and the data
// deleted. The same happens when the process that started it is gone, unless --keep, and after --minutes in any case.
// If it is killed outright, a small watchdog cleans up.
//
//   --users   accounts to register, in order (the first is the server's admin); without ":password" they get
//             the e2e suites' password ("correct horse battery")
//   --env     more environment for the server (repeat it)
//   --log     the server's log on stderr
import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';

const parent = process.ppid;
let dataDir = null;
let server = null;
let stopping = false;

async function stop(code) {
  if (stopping) return;
  stopping = true;
  // A server that does not end by itself must not keep this alive.
  setTimeout(() => finish(code), 12_000).unref();
  try {
    await server?.stop();
  } catch {
    // It is gone already.
  }
  finish(code);
}
function finish(code) {
  if (dataDir) rmSync(dataDir, { recursive: true, force: true });
  process.exit(code);
}
function fail(message) {
  console.error(`start.mjs: ${message}`);
  void stop(1);
}

for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(signal, () => void stop(0));
process.on('uncaughtException', (err) => fail(err.stack ?? String(err)));
process.on('unhandledRejection', (err) => fail(err?.stack ?? String(err)));
// Whoever reads the line may close the pipe afterwards.
process.stdout.on('error', () => {});

const { values } = parseArgs({
  options: {
    users: { type: 'string', default: '' },
    env: { type: 'string', multiple: true, default: [] },
    minutes: { type: 'string', default: '240' },
    keep: { type: 'boolean', default: false },
    log: { type: 'boolean', default: false },
  },
});
const minutes = Number(values.minutes);
if (!(minutes > 0)) throw new Error('--minutes must be a number above 0');
const extra = Object.fromEntries(
  values.env.map((pair) => {
    const at = pair.indexOf('=');
    if (at < 1) throw new Error(`--env takes NAME=value, not "${pair}"`);
    return [pair.slice(0, at), pair.slice(at + 1)];
  }),
);

setTimeout(() => void stop(0), minutes * 60_000).unref();
if (!values.keep) setInterval(() => process.ppid !== parent && void stop(0), 500).unref();

// The built app always, never the dev server the e2e suites can use instead.
delete process.env.E2E_SERVER;
const { testServer, nodeApi, PASSWORD } = await import('../../../../e2e/harness.mjs');
dataDir = mkdtempSync(path.join(tmpdir(), 'quickwb-mac-'));
server = await testServer(dataDir, { QUICKWB_MAX_ACCOUNTS: '10000', ...extra });
if (stopping) await stop(0);

// Only for a SIGKILL of this process: the server is a process of its own and would live on.
const serverPid = execFileSync('/usr/bin/pgrep', ['-P', String(process.pid), '-f', 'server/main.ts']).toString().trim().split('\n')[0];
const WATCH = `while kill -0 "$1" 2>/dev/null; do sleep 1; done
case "$(ps -o command= -p "$2")" in *server/main.ts*) kill -TERM "$2"; sleep 3;; esac
case "$3" in */quickwb-mac-*) rm -rf "$3";; esac`;
spawn('/bin/sh', ['-c', WATCH, 'watchdog', String(process.pid), serverPid, dataDir], { detached: true, stdio: 'ignore' }).unref();

if (values.log) {
  let shown = 0;
  setInterval(() => {
    const log = server.log();
    if (log.length > shown) process.stderr.write(log.slice(shown));
    shown = log.length;
  }, 200).unref();
}

const users = [];
for (const spec of values.users.split(',').map((s) => s.trim()).filter(Boolean)) {
  const at = spec.indexOf(':');
  const username = at < 0 ? spec : spec.slice(0, at);
  const password = at < 0 ? PASSWORD : spec.slice(at + 1);
  const api = nodeApi(server.url);
  // An address of its own, so that these do not count towards the limit of registrations the tests may need.
  const { user, pending } = await api.ok('POST', '/api/register', { username, password }, { 'x-forwarded-for': `10.9.0.${users.length + 1}` });
  users.push({ username, password, ...(pending ? { pending } : { id: user.id, role: user.role }) });
}

process.stdout.write(`${JSON.stringify({ url: server.url, pid: process.pid, dataDir, users })}\n`);
// The server ending by itself ends this too.
setInterval(async () => {
  if (stopping) return;
  try {
    await fetch(new URL('api/session', server.url), { signal: AbortSignal.timeout(5000) });
  } catch (err) {
    if (!stopping && err?.cause?.code === 'ECONNREFUSED') fail('the server ended by itself');
  }
}, 5000);
