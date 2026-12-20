/**
 * The production server ("npm start"): the account API under /api/ (and
 * OAuth's discovery documents under /.well-known/) and the built app from
 * dist/ for everything else, on one origin.
 *
 *   PORT                                 default 4173 (the preview server's, so
 *                                        boards kept in the browser carry over)
 *   HOST                                 default: every interface
 *   QUICKWB_TLS_CERT, QUICKWB_TLS_KEY    PEM files; both set serves https
 *   QUICKWB_DATA_DIR, QUICKWB_QUOTA_MB,
 *   QUICKWB_SIGNUP, QUICKWB_ALLOW_SIGNUP,
 *   QUICKWB_MAX_ACCOUNTS, QUICKWB_ADMINS,
 *   QUICKWB_PDFLATEX, QUICKWB_LATEX_USER,
 *   QUICKWB_AI_UPSTREAM, QUICKWB_PUBLIC_URL,
 *   QUICKWB_OAUTH_REDIRECTS              see config.ts
 *
 * SIGINT and SIGTERM first close the API (live rooms are saved and their
 * streams ended, which would otherwise hold the server open), then stop
 * accepting requests and let running ones finish for a few seconds; the
 * database closes when the last one is done.
 */
import { existsSync, readFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { createServer as createTlsServer } from 'node:https';
import { join } from 'node:path';
import { createApi } from './api.ts';
import { optionsFromEnv, REPO_ROOT } from './config.ts';
import { createStaticHandler } from './static.ts';
import { renderService } from './render/service.ts';

const SHUTDOWN_GRACE_MS = 10_000;
/** Time to receive one whole request: a large upload over a slow link. */
const REQUEST_TIMEOUT_MS = 15 * 60_000;

function fail(message: string): never {
  console.error(`[quickwb] ${message}`);
  process.exit(1);
}

function main(): void {
  const env = process.env;
  const dist = join(REPO_ROOT, 'dist');
  if (!existsSync(join(dist, 'index.html'))) fail(`${join(dist, 'index.html')} is missing. Run "npm run build" first.`);

  const port = Number(env['PORT'] || 4173);
  if (!Number.isInteger(port) || port < 0 || port > 65535) fail(`PORT must be a port number, not "${env['PORT']}".`);
  const host = env['HOST'] || undefined;
  const certFile = env['QUICKWB_TLS_CERT'];
  const keyFile = env['QUICKWB_TLS_KEY'];
  if (Boolean(certFile) !== Boolean(keyFile)) fail('Set both QUICKWB_TLS_CERT and QUICKWB_TLS_KEY, or neither.');

  const options = optionsFromEnv(env);
  const api = createApi(options);
  renderService.log = api.ctx.log;
  const files = createStaticHandler(dist);
  const listener = (req: IncomingMessage, res: ServerResponse): void => {
    if (api.handle(req, res) === false) void files(req, res);
  };
  const server =
    certFile && keyFile
      ? createTlsServer({ cert: readFileSync(certFile), key: readFileSync(keyFile) }, listener)
      : createServer(listener);
  server.requestTimeout = REQUEST_TIMEOUT_MS;

  server.on('error', (err) => {
    api.close();
    fail(`cannot listen on port ${port}: ${err.message}`);
  });
  server.listen(port, host, () => {
    const address = server.address();
    const bound = typeof address === 'object' && address ? address.port : port;
    const shown = host ? (host.includes(':') ? `[${host}]` : host) : 'localhost';
    console.log(`[quickwb] listening on ${certFile ? 'https' : 'http'}://${shown}:${bound}${host ? '' : ' (all interfaces)'}`);
    const signup = api.ctx.settings.get().signup;
    const { pdflatex, features } = api.ctx;
    const latex = !pdflatex
      ? 'no LaTeX figures (pdflatex not found)'
      : features.latex
        ? `LaTeX figures with ${pdflatex}`
        : 'LaTeX figures off (it cannot run safely here)';
    console.log(`[quickwb] data in ${options.dataDir}; signup ${signup}; ${latex}`);
  });

  let stopping = false;
  const stop = (signal: string): void => {
    if (stopping) process.exit(1); // a second signal: give up waiting
    stopping = true;
    console.log(`[quickwb] ${signal}: shutting down`);
    api.close();
    renderService.shutdown();
    const done = (): void => {
      api.close();
      process.exit(0);
    };
    server.close(done);
    server.closeIdleConnections();
    setTimeout(() => server.closeAllConnections(), SHUTDOWN_GRACE_MS).unref();
  };
  process.on('SIGINT', () => stop('SIGINT'));
  process.on('SIGTERM', () => stop('SIGTERM'));
}

try {
  main();
} catch (err) {
  fail(err instanceof Error ? err.message : String(err));
}
