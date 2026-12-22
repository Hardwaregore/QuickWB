// Runs every test of the QuickWBTests target inside the app (Tools/testall.sh says how to call it).
//
// One run is one process of the app with some of the tests in it. They run side by side, because each has folders,
// settings and servers of its own. Two apps host them:
//   app       QuickWB.app as it was built: its sandbox lets it neither listen on a port nor write outside its container.
//   workshop  a copy of it, signed with two rights more, for tests that are not about the app's own rights: to listen on
//             127.0.0.1 (a server that misbehaves on purpose, a fake Claude API) and to write into this run's folder
//             (pictures, files that Node reads, a disk that is too small).
// A test that no run could finish fails the whole thing, unless ELSEWHERE says where it runs instead.
//
// Nothing here reaches the real server or the Claude API: servers are Tools/server/start.mjs on 127.0.0.1, runs without
// one get an address where nobody answers, and the UI test target, which starts the bare app, never is in the plan.
import { execFile, execFileSync, spawn } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { parseArgs, promisify } from 'node:util';

const APP = path.resolve(import.meta.dirname, '../..');
const ROOT = path.resolve(APP, '../..');
const run = promisify(execFile);
const started = Date.now();
const seconds = (ms) => (ms / 1000).toFixed(0);

const { values: args } = parseArgs({
  options: {
    out: { type: 'string', short: 'o' },
    'derived-data': { type: 'string', short: 'd', default: path.join(homedir(), 'Library/Caches/QuickWB-testall') },
    jobs: { type: 'string', short: 'j', default: '5' },
    only: { type: 'string', default: '' },
    'no-build': { type: 'boolean', default: false },
    clean: { type: 'boolean', default: false },
    random: { type: 'boolean', default: false },
    release: { type: 'boolean', default: false },
    list: { type: 'boolean', default: false },
  },
});
const CONFIG = args.release ? 'Release' : 'Debug';
const DD = path.resolve(args['derived-data'], CONFIG);
const OUT = args.out && path.resolve(args.out);
const PRODUCTS = path.join(DD, 'Build/Products');

// ---------------------------------------------------------------------------------------------- what runs where

/** Every test class, with what its file says it needs. A class that this misses still runs: see `rest`. */
const classes = readdirSync(path.join(APP, 'QuickWBTests'))
  .filter((f) => f.endsWith('.swift'))
  .flatMap((f) => {
    const text = readFileSync(path.join(APP, 'QuickWBTests', f), 'utf8');
    // (Two classes of one file count with their own part of it.)
    return [...text.matchAll(/^(?:@MainActor )?(?:final )?class (\w+): XCTestCase \{[\s\S]*?^\}/gm)].map(([body, name]) => ({ name, draws: /RENDER_DIR/.test(body) }));
  });

/** Tests that this does not run, and why. */
const ELSEWHERE = [
  [/^(RenderSpeedTests|BoardBenchTests)\//, 'measures frame times of a release build: how is said at the top of the file'],
  [/^RenderBoardTests\/testWritePictures$/, 'writes pictures for Tools/golden/renderdiff.mjs to compare with the web app (RENDER_OUT)'],
  [/^AppE2EParityTests\//, 'plays what Tools/parity/run.sh recorded on the board of the web page'],
  [/^GraphRenderTests\/testWritePictures$/, 'writes pictures for Tools/golden/renderdiff.mjs to compare with the web app (GRAPH_OUT)'],
];

const USERS = 'boss,alice,bob';
/** Classes that only make sense against a server, or with rights of their own: not in the runs without. */
const LIVE = ['ChromeServerTests', 'HomeLiveTests', 'AccountWindowTests'];
const SERVER = ['AccountServerTests', 'OrgsServerTests', 'HomeServerTests', 'IOClipboardWebTests'];
const SOCKETS = ['NetTransportTests', 'SolveSessionClientTests'];
const WALK = ['testAccountLooks', 'testHomeLooks', 'testSolveAndSettings', 'testMenus', 'testMenuKeys', 'testScrollAndPointer'].map((t) => `AppE2EWalkTests/${t}`);
const TYPING = ['testClicksInAText', 'testStyleWhileTyping', 'testPanelKeysWhileTyping', 'testEquations', 'testMathPreview', 'testCopyAndPaste'].map((t) => `AppE2EBoardTests/${t}`);
/** The slow half of the pictures of whole windows in every size. */
const PAGES = ['testAccount', 'testAccountSizes', 'testBoards'].map((t) => `AppE2ELookTests/${t}`);

/** Seconds that the slower classes take, to share them out evenly (others: 1). */
const SECONDS = {
  RenderBoardTests: 19, EditorsBoardTests: 9, IOExportTests: 8, EditorsGraphTests: 7, SolveSessionTests: 7, MathTests: 6, SyncConvergeTests: 6, IOPersistTests: 6, HomeModelTests: 5,
  EditorsFieldTests: 5, ShareLiveViewTests: 4, AccountTests: 4, ShellModelTests: 4, ShellTests: 4, RenderImageTests: 4, OrgsModelTests: 3, BoardSceneTests: 3, EditorsTextTests: 3,
  SolveSessionBoardTests: 3, ChromeLayoutTests: 3, HomeAuthTests: 3, IOImportTests: 3,
};
const plain = classes.map((c) => c.name).filter((n) => !n.startsWith('AppE2E') && ![...LIVE, ...SERVER, ...SOCKETS, 'NetServerTests', 'ShareSessionTests'].includes(n));
const units = [[], [], [], []].map((tests) => ({ tests, cost: 0 }));
for (const name of plain.toSorted((a, b) => (SECONDS[b] ?? 1) - (SECONDS[a] ?? 1))) {
  const least = units.reduce((a, b) => (b.cost < a.cost ? b : a));
  least.tests.push(name);
  least.cost += SECONDS[name] ?? 1;
}
const others = [...units.slice(1).flatMap((u) => u.tests), ...LIVE, ...SERVER, ...SOCKETS, 'NetServerTests', 'ShareSessionTests', 'AppE2ETests', 'AppE2EWalkTests', 'AppE2EBoardTests', 'AppE2ELookTests', 'AppE2EKeyboardTests'];

/** In the order they start: the long ones first. `server`: start.mjs with these users; `e2e`: and a door before it. */
const RUNS = [
  { name: 'server-slow', server: USERS, env: { QUICKWB_TEST_SLOW: '1' }, tests: ['NetServerTests/testAQuietStreamStaysOpen'] },
  { name: 'e2e-ways', e2e: true, tests: ['AppE2ETests'] },
  { name: 'e2e-walk', e2e: true, tests: ['AppE2EWalkTests'], skip: WALK },
  { name: 'e2e-board', e2e: true, tests: ['AppE2EBoardTests'], skip: TYPING },
  { name: 'e2e-typing', e2e: true, tests: TYPING },
  { name: 'e2e-looks', e2e: true, tests: WALK },
  { name: 'e2e-keyboard', e2e: true, host: 'keyboard', tests: ['AppE2EKeyboardTests'] },
  { name: 'e2e-sizes', e2e: true, tests: ['AppE2ELookTests'], skip: PAGES },
  { name: 'e2e-pages', e2e: true, tests: PAGES },
  { name: 'pictures', workshop: true, pictures: true, tests: classes.filter((c) => c.draws && !c.name.startsWith('AppE2E') && c.name !== 'ShareSessionTests').map((c) => c.name) },
  { name: 'share', workshop: true, start: shareSession },
  { name: 'server-net', server: USERS, tests: ['NetServerTests'], skip: ['NetServerTests/testAQuietStreamStaysOpen'] },
  { name: 'server-account', server: USERS, tests: SERVER },
  // Everything that is in no other run.
  { name: 'unit-rest', tests: [], skip: others },
  ...units.slice(1).map((u, i) => ({ name: `unit-${i + 1}`, tests: u.tests })),
  { name: 'server-app', server: USERS, sameServer: true, tests: LIVE },
  { name: 'sockets', workshop: true, server: USERS, upstream: true, tests: SOCKETS },
  { name: 'files', workshop: true, before: smallDisk, env: { IO_OUT: 'files' }, tests: ['IOBoardFilesTests', 'IOExportTests', 'PDFStampTests', 'IOPersistTests/testAFullDisk'], after: readFiles },
].filter((r) => !args.only || args.only.split(',').some((o) => r.name.startsWith(o)));

if (args.list) {
  for (const r of RUNS) console.log(`${r.name.padEnd(16)}${r.workshop ? 'workshop' : 'app     '}  ${r.tests ? r.tests.join(' ') || 'every test that is in no other run' : 'Tools/share/session.mjs'}`);
  process.exit(0);
}

// ------------------------------------------------------------------------------------------------ what is cleaned up

const WORK = mkdtempSync(path.join(realpathSync(tmpdir()), 'quickwb-testall-'));
const children = new Set();
const disks = new Set();
function follow(child) {
  children.add(child);
  child.once('exit', () => children.delete(child));
  return child;
}
let cleaned = false;
function clean() {
  if (cleaned) return;
  cleaned = true;
  for (const c of children) c.kill('SIGTERM');
  for (const d of disks) try { execFileSync('hdiutil', ['detach', '-force', '-quiet', d]); } catch {}
  rmSync(WORK, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
process.on('exit', clean);
for (const s of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(s, () => process.exit(130));

// ------------------------------------------------------------------------------------------------------- the build

async function build() {
  if (args.clean) rmSync(DD, { recursive: true, force: true });
  // (The build writes it anew; its name follows the scheme.)
  for (const f of existsSync(PRODUCTS) ? readdirSync(PRODUCTS) : []) if (f.endsWith('.xctestrun')) rmSync(path.join(PRODUCTS, f));
  const log = path.join(WORK, 'build.log');
  const out = openSync(log, 'w');
  const child = follow(spawn('xcodebuild', ['build-for-testing', '-scheme', 'QuickWB', '-configuration', CONFIG, '-destination', 'platform=macOS,arch=arm64', '-derivedDataPath', DD, '-jobs', '4', 'ENABLE_TESTABILITY=YES'], { cwd: APP, stdio: ['ignore', out, out] }));
  const code = await new Promise((r) => child.once('exit', r));
  const text = readFileSync(log, 'utf8');
  if (OUT) writeFileSync(path.join(OUT, 'build.log'), text);
  const lines = (kind) => [...new Set(text.split('\n').filter((l) => l.includes(` ${kind}: `)))].map((l) => l.replace(`${APP}/`, ''));
  for (const l of lines('error')) console.log(l);
  if (code !== 0) {
    if (!lines('error').length) console.log(text.split('\n').slice(-30).join('\n'));
    throw new Error('the test target does not build');
  }
  // (Only of what had to be compiled now: --clean shows them all.)
  for (const l of lines('warning')) console.log(l);
  console.log(`built in ${seconds(Date.now() - started)} s`);
}

/** The plan without the UI tests, for one of the two apps. */
function plan(name, app, library) {
  const found = readdirSync(PRODUCTS).filter((f) => f.endsWith('.xctestrun'));
  if (found.length !== 1) throw new Error(`one .xctestrun expected in ${PRODUCTS}, there are ${found.length}`);
  const file = path.join(WORK, `${name}.xctestrun`);
  const json = JSON.parse(execFileSync('plutil', ['-convert', 'json', '-o', '-', path.join(PRODUCTS, found[0])], { maxBuffer: 1 << 28 }));
  const NAME = 'QuickWBTests';
  let target;
  if (json.TestConfigurations) {
    for (const c of json.TestConfigurations) target = (c.TestTargets = c.TestTargets.filter((t) => t.BlueprintName === NAME))[0];
  } else {
    // (Without a test plan every target is a key of its own.)
    for (const k of Object.keys(json)) if (k !== NAME && !k.startsWith('__')) delete json[k];
    target = json[NAME];
  }
  if (!target) throw new Error('the test target is not in the plan');
  target.TestHostPath = app;
  target.DependentProductPaths = [app, `${app}/Contents/PlugIns/QuickWBTests.xctest`];
  // What macOS opens again at the app's next start is the user's: these runs neither read nor write it.
  target.CommandLineArguments = ['-ApplePersistence', 'NO'];
  if (library) target.TestingEnvironmentVariables.DYLD_INSERT_LIBRARIES += `:${library}`;
  if (args.random) target.TestExecutionOrdering = 'random';
  delete json.CodeCoverageBuildableInfos;
  writeFileSync(file, JSON.stringify(json).replaceAll('__TESTROOT__', PRODUCTS));
  execFileSync('plutil', ['-convert', 'xml1', file]);
  return file;
}

const RIGHTS = 'com.apple.security.';
const WRITE = `${RIGHTS}temporary-exception.files.absolute-path.read-write`;
function rightsOf(app) {
  return JSON.parse(execFileSync('/bin/sh', ['-c', 'codesign -d --entitlements - --xml "$1" 2>/dev/null | plutil -convert json -o - -', 'sh', app]));
}

/** A copy of the app with more rights. A release build keeps its hardened runtime, but has to let the tests in. */
function copy(name, more) {
  const app = path.join(WORK, name, 'QuickWB.app');
  mkdirSync(path.dirname(app));
  execFileSync('cp', ['-Rc', path.join(PRODUCTS, CONFIG, 'QuickWB.app'), app]);
  const file = path.join(WORK, name, 'rights.plist');
  writeFileSync(file, JSON.stringify({ ...rightsOf(app), ...(args.release ? { [`${RIGHTS}cs.disable-library-validation`]: true } : {}), ...more }));
  execFileSync('plutil', ['-convert', 'xml1', file]);
  execFileSync('codesign', ['--force', '--sign', '-', ...(args.release ? ['--options', 'runtime'] : []), '--entitlements', file, app], { stdio: 'ignore' });
  return app;
}

/** A library that the app is started with. */
function library(name) {
  const file = path.join(WORK, `${name}.dylib`);
  execFileSync('xcrun', ['clang', '-dynamiclib', '-framework', 'CoreFoundation', '-o', file, path.join(import.meta.dirname, `${name}.c`)]);
  return file;
}

// ------------------------------------------------------------------------------------------------------ the servers

/** Starts a script that prints one line of JSON when it is ready. */
async function service(script, given) {
  const child = follow(spawn(process.execPath, [path.join(APP, 'Tools/server', script), ...given], { stdio: ['ignore', 'pipe', 'pipe'] }));
  let out = '', err = '';
  child.stderr.on('data', (d) => (err += d));
  const info = await new Promise((done, fail) => {
    child.stdout.on('data', (d) => { if ((out += d).includes('\n')) done(JSON.parse(out)); });
    child.once('exit', () => fail(new Error(`${script} ended: ${err}`)));
  });
  if (new URL(info.url).hostname !== '127.0.0.1') throw new Error('not a server of this computer');
  return { ...info, child };
}

const freePort = () => new Promise((done, fail) => {
  const s = createServer().once('error', fail).listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => done(port)); });
});

// ----------------------------------------------------------------------------------------------------- the odd ones

/** The app and the web app on one board (Tools/share/session.mjs has the web's side and a server of its own). */
function shareSession(r, xcodebuild, env) {
  const out = path.join(r.out, 'share');
  mkdirSync(out);
  const command = `TEST_RUNNER_QUICKWB_SHARE_SESSION="$QUICKWB_SHARE_SESSION" TEST_RUNNER_RENDER_DIR="$RENDER_DIR" exec ${xcodebuild(['ShareSessionTests']).map((a) => `'${a}'`).join(' ')}`;
  return spawn(process.execPath, [path.join(APP, 'Tools/share/session.mjs'), '--out', out, '--test-command', command], { cwd: ROOT, env, stdio: ['ignore', r.log, r.log] });
}

/** A disk of a few megabytes. */
async function smallDisk(r) {
  const image = path.join(r.dir, 'small.dmg'), at = path.join(r.dir, 'small');
  mkdirSync(at);
  await run('hdiutil', ['create', '-quiet', '-size', '6m', '-fs', 'HFS+', '-volname', 'QuickWB test', image]);
  await run('hdiutil', ['attach', '-quiet', '-nobrowse', '-noverify', '-mountpoint', at, image]);
  disks.add(at);
  return { IO_SMALL_DISK: at };
}

/** The PDFs and the board file that the app wrote, read by pdf.js, pdf-lib and the web app. */
async function readFiles(r) {
  await run(process.execPath, ['--no-warnings', '--experimental-strip-types', '--import', './server/render/register.mjs', path.join(APP, 'Tools/golden/iocheck.mjs'), path.join(r.out, 'files')], { cwd: ROOT });
}

// ------------------------------------------------------------------------------------------------------- one run

const results = new Map();
const problems = [];
const warnings = new Map();

async function execute(r, plans) {
  const begun = Date.now();
  r.dir = path.join(WORK, r.name);
  mkdirSync(r.dir);
  // Where it may write, and what is kept with -o.
  r.out = OUT ? path.join(realpathSync(OUT), r.name) : path.join(r.dir, 'out');
  rmSync(r.out, { recursive: true, force: true });
  mkdirSync(r.out, { recursive: true });
  r.log = openSync(path.join(r.out, 'log.txt'), 'w');
  const bundle = path.join(r.dir, 'result.xcresult');
  const env = { ...process.env };
  for (const name of Object.keys(env)) if (/^(TEST_RUNNER_|QUICKWB_|RENDER_|IO_|GRAPH_)/.test(name)) delete env[name];
  const give = (more) => { for (const [k, v] of Object.entries(more)) env[`TEST_RUNNER_${k}`] = v; };
  // Nobody answers there; the folder is the test host's own choice (AppModel.launchEnvironment).
  give({ QUICKWB_SERVER: 'http://127.0.0.1:9', QUICKWB_COOKIES: 'memory' });
  const own = [];
  try {
    const folders = Object.fromEntries(Object.entries({ ...(r.pictures ? { RENDER_DIR: '.' } : {}), ...r.env }).map(([k, v]) => {
      if (!/_(DIR|OUT)$/.test(k)) return [k, v];
      mkdirSync(path.join(r.out, v), { recursive: true });
      return [k, path.join(r.out, v)];
    }));
    give({ ...folders, ...(await r.before?.(r)) });
    const more = [];
    if (r.upstream) {
      const port = await freePort();
      more.push('--env', `QUICKWB_AI_UPSTREAM=http://127.0.0.1:${port}`);
      give({ QUICKWB_SOLVE_UPSTREAM: String(port) });
    }
    if (r.server) {
      const server = await service('start.mjs', ['--users', r.server, '--minutes', '30', ...more]);
      own.push(server.child);
      give({ QUICKWB_TEST_SERVER: server.url, ...(r.sameServer ? { QUICKWB_SERVER: server.url } : {}) });
    }
    if (r.e2e) {
      const server = await service('start.mjs', ['--users', 'alice,bob,carol', '--minutes', '30']);
      const gate = await service('gate.mjs', [server.url]);
      own.push(gate.child, server.child);
      give({ QUICKWB_SERVER: gate.url, QUICKWB_E2E: JSON.stringify({ url: gate.url, control: gate.control, users: server.users }) });
    }
    const xcodebuild = (tests, skip = []) => [
      'xcodebuild', 'test-without-building', '-xctestrun', plans[r.host ?? (r.workshop ? 'workshop' : 'app')], '-destination', 'platform=macOS,arch=arm64', '-derivedDataPath', path.join(r.dir, 'dd'),
      '-resultBundlePath', bundle, '-parallel-testing-enabled', 'NO', '-test-timeouts-enabled', 'YES', '-default-test-execution-time-allowance', '120',
      ...(tests.length ? tests : ['']).map((t) => `-only-testing:QuickWBTests${t && '/'}${t}`), ...skip.map((t) => `-skip-testing:QuickWBTests/${t}`),
    ];
    const [command, ...rest] = xcodebuild(r.tests ?? [], r.skip);
    const child = follow(r.start ? r.start(r, xcodebuild, env) : spawn(command, rest, { cwd: APP, env, stdio: ['ignore', r.log, r.log] }));
    const code = await new Promise((done) => child.once('exit', (c, signal) => done(c ?? signal)));
    const failed = existsSync(bundle) ? await read(r, bundle) : 0;
    if (code !== 0 && !failed) problems.push(`${r.name} ended with ${code}:\n${readFileSync(path.join(r.out, 'log.txt'), 'utf8').trimEnd().split('\n').slice(-15).map((l) => `      ${l.slice(0, 300)}`).join('\n')}`);
    for (const l of new Set(readFileSync(path.join(r.out, 'log.txt'), 'utf8').match(/^LEFT OPEN by (?!.* testFreed1\]).*$/gm))) problems.push(`${r.name}: ${l}`);
    if (code === 0) await r.after?.(r).catch((e) => problems.push(`${r.name}: ${e.stderr || e.message}`));
    if (OUT && r.e2e) await attachments(r, bundle);
  } catch (e) {
    problems.push(`${r.name}: ${e.stack}`);
  } finally {
    for (const c of own) c.kill('SIGTERM');
  }
  console.log(`  ${r.name.padEnd(16)}${String(r.passed ?? 0).padStart(4)} passed${r.failed ? `, ${r.failed} FAILED` : ''}  ${seconds(Date.now() - begun)} s`);
}

/** What became of every test, from the result bundle: the log mixes the app's own lines into them. */
async function read(r, bundle) {
  const { stdout } = await run('xcrun', ['xcresulttool', 'get', 'test-results', 'tests', '--path', bundle], { maxBuffer: 1 << 28 });
  r.passed = r.failed = 0;
  const visit = (node, test, name) => {
    if (node.nodeType === 'Test Case') {
      name = node.nodeIdentifier.replace(/\(\)$/, '');
      test = { run: r.name, result: node.result, seconds: node.durationInSeconds ?? 0, messages: [] };
      results.set(name, [...(results.get(name) ?? []), test]);
      if (node.result === 'Passed') r.passed++;
      if (node.result === 'Failed') r.failed++;
    }
    if (node.nodeType === 'Failure Message') test?.messages.push(node.name);
    // ([Internal]: between the system's own threads, such as the input methods when a text field gets the keys.)
    if (node.nodeType === 'Runtime Warning' && !node.name.includes('[Internal]')) warnings.set(node.name, (warnings.get(node.name) ?? new Set()).add(name));
    for (const c of node.children ?? []) visit(c, test, name);
  };
  for (const n of JSON.parse(stdout).testNodes) visit(n, null);
  return r.failed;
}

/** The driver's pictures come as attachments (the app itself may not write them). */
async function attachments(r, bundle) {
  const dir = path.join(r.dir, 'files');
  await run('xcrun', ['xcresulttool', 'export', 'attachments', '--path', bundle, '--output-path', dir], { maxBuffer: 1 << 26 });
  for (const t of JSON.parse(readFileSync(path.join(dir, 'manifest.json'), 'utf8')))
    for (const a of t.attachments) {
      const name = /^qwb_(.*)_\d+_[0-9A-F-]{36}(\.\w+)$/.exec(a.suggestedHumanReadableName);
      if (name) cpSync(path.join(dir, a.exportedFileName), path.join(r.out, name[1] + name[2]));
    }
}

// ---------------------------------------------------------------------------------------------------------- go

if (OUT) mkdirSync(OUT, { recursive: true });
try {
  if (!args['no-build']) await build();
  const app = path.join(PRODUCTS, CONFIG, 'QuickWB.app');
  if (rightsOf(app)[`${RIGHTS}network.server`] || !rightsOf(app)[`${RIGHTS}app-sandbox`]) throw new Error('the app is not sandboxed as it should be');
  const tested = args.release ? copy('let-in', {}) : app;
  const plans = {
    app: plan('app', tested),
    keyboard: RUNS.some((r) => r.host === 'keyboard') ? plan('keyboard', tested, library('keyboard')) : '',
    workshop: RUNS.some((r) => r.workshop) ? plan('workshop', copy('workshop', { [`${RIGHTS}network.server`]: true, [WRITE]: [`${WORK}/`, ...(OUT ? [`${realpathSync(OUT)}/`] : [])] })) : '',
  };
  const waiting = [...RUNS];
  await Promise.all(Array.from({ length: Math.max(1, Number(args.jobs) || 1) }, async () => {
    for (let r = waiting.shift(); r; r = waiting.shift()) await execute(r, plans);
  }));
} catch (e) {
  problems.push(e.message);
}

const all = [...results].map(([name, runs]) => ({ name, runs }));
const failed = all.filter((t) => t.runs.some((x) => x.result === 'Failed'));
const passed = all.filter((t) => !failed.includes(t) && t.runs.some((x) => x.result === 'Passed'));
const skipped = all.filter((t) => !failed.includes(t) && !passed.includes(t));
const elsewhere = skipped.filter((t) => ELSEWHERE.some(([p]) => p.test(t.name)));
// (In another order testFreed2 may find that testFreed1 did not run yet.)
const unexpected = args.only ? [] : skipped.filter((t) => !elsewhere.includes(t) && !(args.random && t.name.endsWith('/testFreed2')));

console.log('');
for (const [p, why] of ELSEWHERE) {
  const them = elsewhere.filter((t) => p.test(t.name));
  if (them.length) console.log(`not run: ${them.map((t) => t.name).join(', ')}: ${why}`);
}
for (const t of failed) for (const x of t.runs.filter((x) => x.result === 'Failed')) console.log(`FAILED ${t.name} (${x.run})\n${x.messages.map((m) => `      ${m}`).join('\n')}`);
for (const t of unexpected) console.log(`SKIPPED EVERYWHERE ${t.name}: ${[...new Set(t.runs.flatMap((r) => r.messages))].join('; ')}`);
for (const p of problems) console.log(`PROBLEM ${p}`);
for (const [text, tests] of warnings) console.log(`runtime warning in ${[...tests].join(', ')}: ${text}`);
if (OUT) {
  writeFileSync(path.join(OUT, 'results.json'), JSON.stringify(Object.fromEntries(results), null, 1));
  console.log(`logs, pictures and results.json: ${OUT}`);
}
const bad = failed.length + unexpected.length + problems.length > 0;
console.log(`${bad ? 'NOT GREEN' : 'GREEN'}: ${passed.length} passed, ${failed.length} failed, ${skipped.length} not run, in ${seconds(Date.now() - started)} s`);
process.exit(bad ? 1 : 0);
