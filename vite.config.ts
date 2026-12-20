import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Plugin } from 'vite';
import { defineConfig } from 'vitest/config';
import { createApi, isApiUrl, type Api } from './server/api.ts';
import { optionsFromEnv } from './server/config.ts';
import { DB_FILE } from './server/db.ts';
import { SECURITY_HEADERS } from './server/static.ts';

type Server = {
  middlewares: { use(fn: (req: IncomingMessage, res: ServerResponse, next: () => void) => void): unknown };
  httpServer: { once(event: 'close', fn: () => void): unknown } | null;
};

/**
 * Mounts the account API (server/) on the dev and preview servers. The
 * database is opened by the first request for it (/api/..., or one of OAuth's
 * discovery documents), never by a build or a test run, which also load this
 * file.
 */
function accounts(): Plugin {
  const mount = (server: Server): void => {
    let api: Api | null = null;
    server.middlewares.use((req, res, next) => {
      if (!isApiUrl(req.url ?? '')) return next();
      try {
        api ??= createApi(optionsFromEnv(process.env));
      } catch (err) {
        console.error(`[quickwb] the account API cannot start: ${err instanceof Error ? err.message : String(err)}`);
        res.writeHead(500, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({ error: { code: 'server_error', message: 'The account server could not start.' } }));
        return;
      }
      void api.handle(req, res);
    });
    server.httpServer?.once('close', () => api?.close());
  };
  return {
    name: 'quickwb-accounts',
    configureServer: mount,
    configurePreviewServer(server) {
      if (process.env['QUICKWB_TLS_CERT'] || process.env['QUICKWB_TLS_KEY']) {
        console.warn('[quickwb] "vite preview" serves plain http and ignores QUICKWB_TLS_*: run "npm start" for https.');
      }
      mount(server);
    },
  };
}

// Relative base so the production build works from any path
// (GitHub Pages project sites, file servers, etc.).
export default defineConfig({
  base: './',
  plugins: [accounts()],
  server: {
    // The dev server serves files from the project: never the database or a TLS key.
    // (Setting `deny` replaces Vite's defaults, so all of those are repeated here.)
    fs: {
      deny: ['.env', '.env.*', '*.{crt,pem,key,p12,pfx,cer,der}', '.npmrc', '.yarnrc.yml', '**/.git/**', `**/${DB_FILE}*`],
    },
  },
  // The same protection as the production server's, for whoever serves the build with "vite preview".
  preview: { headers: SECURITY_HEADERS },
  build: {
    target: 'es2022',
    sourcemap: false,
  },
  test: {
    environment: 'node',
    include: ['tests/**/*.test.ts'],
  },
});
