/**
 * Serves the production build (dist/): GET and HEAD only, nothing outside the
 * directory, no hidden files. Vite's hashed files under assets/ are cached for
 * a year, everything else is revalidated. Text is gzipped when the browser
 * accepts it.
 *
 * The security headers go on every file, the pdf.js worker included (a worker
 * takes its Content-Security-Policy from its own response). The policy allows
 * what the app does: inline style attributes, data: and blob: images and fonts
 * (imported SVGs and PDFs), the pdf.js worker and its WebAssembly, and requests
 * to the Claude API for the Solve tool.
 *
 * The app's icons (public/) are the one thing other sites may show: an MCP
 * client displays them beside the server's name (mcp.ts serverInfo.icons).
 */
import { createReadStream } from 'node:fs';
import { realpath, stat } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { extname, join, sep } from 'node:path';
import { pipeline } from 'node:stream';
import { createGzip } from 'node:zlib';

export const CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "script-src 'self' 'wasm-unsafe-eval'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "font-src 'self' data: blob:",
  "connect-src 'self' https://api.anthropic.com",
  "worker-src 'self' blob:",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join('; ');

/** Also sent by "vite preview" (vite.config.ts). */
export const SECURITY_HEADERS = {
  'Content-Security-Policy': CONTENT_SECURITY_POLICY,
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Cross-Origin-Resource-Policy': 'same-origin',
} as const;

const TYPES: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.wasm': 'application/wasm',
};

/** Files another site may embed, and a browser may keep for a day. */
const PUBLIC_ICONS: ReadonlySet<string> = new Set(['favicon.ico', 'icon.svg', 'icon-48.png', 'icon-192.png', 'icon-512.png']);

const COMPRESSIBLE = /^(text\/|application\/(json|wasm)|image\/svg)/;
const GZIP_MIN_BYTES = 1024;

function plain(res: ServerResponse, status: number, message: string, headers: Record<string, string> = {}): void {
  res.writeHead(status, {
    ...SECURITY_HEADERS,
    'Content-Type': 'text/plain; charset=utf-8',
    'Cache-Control': 'no-store',
    ...headers,
  });
  res.end(message);
}

/** The path inside the build the URL names, or null for anything suspect. */
function relativePath(url: string): string | null {
  const query = url.indexOf('?');
  let path: string;
  try {
    path = decodeURIComponent(query < 0 ? url : url.slice(0, query));
  } catch {
    return null;
  }
  if (!path.startsWith('/') || path.includes('\0') || path.includes('\\')) return null;
  const parts = path.split('/').filter((part) => part !== '');
  // Covers "..", "." and hidden files.
  if (parts.some((part) => part.startsWith('.'))) return null;
  return parts.length === 0 ? 'index.html' : parts.join('/');
}

export function createStaticHandler(root: string): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
  return async (req, res) => {
    res.on('error', () => {});
    try {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        plain(res, 405, 'Method not allowed.', { Allow: 'GET, HEAD' });
        return;
      }
      const relative = relativePath(req.url ?? '');
      if (relative === null) {
        plain(res, 404, 'Not found.');
        return;
      }
      let file: string;
      let size: number;
      try {
        const base = await realpath(root);
        file = await realpath(join(base, relative));
        const info = await stat(file);
        if (!file.startsWith(base + sep) || !info.isFile()) throw new Error('not a file of the build');
        size = info.size;
      } catch {
        plain(res, 404, 'Not found.');
        return;
      }
      const type = TYPES[extname(file).toLowerCase()] ?? 'application/octet-stream';
      const compressible = COMPRESSIBLE.test(type) && size >= GZIP_MIN_BYTES;
      const gzip = compressible && /\bgzip\b/.test(String(req.headers['accept-encoding'] ?? ''));
      res.writeHead(200, {
        ...SECURITY_HEADERS,
        'Content-Type': type,
        'Cache-Control': relative.startsWith('assets/') ? 'public, max-age=31536000, immutable' : PUBLIC_ICONS.has(relative) ? 'public, max-age=86400' : 'no-cache',
        ...(PUBLIC_ICONS.has(relative) ? { 'Cross-Origin-Resource-Policy': 'cross-origin', 'Access-Control-Allow-Origin': '*' } : {}),
        ...(compressible ? { Vary: 'Accept-Encoding' } : {}),
        ...(gzip ? { 'Content-Encoding': 'gzip' } : { 'Content-Length': size }),
      });
      if (req.method === 'HEAD') {
        res.end();
        return;
      }
      // pipeline closes both ends when either fails (a reload mid-download).
      const done = (): void => {};
      if (gzip) pipeline(createReadStream(file), createGzip(), res, done);
      else pipeline(createReadStream(file), res, done);
    } catch (err) {
      console.error(`[quickwb] serving a file failed: ${err instanceof Error ? err.message : String(err)}`);
      if (res.headersSent) res.destroy();
      else plain(res, 500, 'Something went wrong on the server.');
    }
  };
}
