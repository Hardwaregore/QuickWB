/** The production server's file serving: what it refuses, and the headers it sends. */
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer, request, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createStaticHandler } from '../server/static.ts';

let dir = '';
let port = 0;
let server: Server;
const INDEX = '<!doctype html><title>QuickWB</title>';
const SCRIPT = `export const x = '${'y'.repeat(4000)}';`;

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'quickwb-static-'));
  const dist = join(dir, 'dist');
  await mkdir(join(dist, 'assets'), { recursive: true });
  await writeFile(join(dist, 'index.html'), INDEX);
  await writeFile(join(dist, 'assets', 'index-abc12345.js'), SCRIPT);
  await writeFile(join(dist, 'assets', 'pdf.worker.min-abc12345.mjs'), SCRIPT);
  await writeFile(join(dist, '.hidden'), 'hidden');
  await writeFile(join(dist, 'icon-192.png'), 'png');
  await writeFile(join(dir, 'secret.txt'), 'secret');
  await symlink(join(dir, 'secret.txt'), join(dist, 'link.txt'));
  const files = createStaticHandler(dist);
  server = createServer((req, res) => void files(req, res));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = (server.address() as AddressInfo).port;
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  await rm(dir, { recursive: true, force: true });
});

interface Reply {
  status: number;
  headers: IncomingHttpHeaders;
  body: Buffer;
}

/** Sends the path exactly as written (fetch would tidy "..", which is the thing under test). */
function get(path: string, method = 'GET', headers: Record<string, string> = {}): Promise<Reply> {
  return new Promise((resolve, reject) => {
    request({ host: '127.0.0.1', port, path, method, headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }));
    })
      .on('error', reject)
      .end();
  });
}

describe('static files', () => {
  it('lets other sites show the icons (an MCP client does), and nothing else', async () => {
    const icon = await get('/icon-192.png');
    expect(icon.status).toBe(200);
    expect(icon.headers['content-type']).toBe('image/png');
    expect(icon.headers['cross-origin-resource-policy']).toBe('cross-origin');
    expect(icon.headers['access-control-allow-origin']).toBe('*');
    expect(icon.headers['cache-control']).toBe('public, max-age=86400');
    const index = await get('/');
    expect(index.headers['cross-origin-resource-policy']).toBe('same-origin');
    expect(index.headers['access-control-allow-origin']).toBeUndefined();
  });

  it('serves the app with its types, caching and security headers', async () => {
    const index = await get('/?x=1');
    expect(index.status).toBe(200);
    expect(index.body.toString()).toBe(INDEX);
    expect(index.headers['content-type']).toBe('text/html; charset=utf-8');
    expect(index.headers['cache-control']).toBe('no-cache');
    expect(index.headers['x-content-type-options']).toBe('nosniff');
    const policy = index.headers['content-security-policy'] as string;
    expect(policy).toContain("default-src 'self'");
    expect(policy).toContain("connect-src 'self' https://api.anthropic.com");
    expect(policy).toContain("img-src 'self' data: blob:");
    expect(policy).not.toContain("'unsafe-eval'");
    expect(policy).not.toContain('upgrade-insecure-requests');

    const worker = await get('/assets/pdf.worker.min-abc12345.mjs');
    expect(worker.headers['content-type']).toBe('text/javascript; charset=utf-8');
    expect(worker.headers['cache-control']).toBe('public, max-age=31536000, immutable');
    expect(worker.headers['content-security-policy']).toContain("'wasm-unsafe-eval'");
  });

  it('compresses when asked, and answers HEAD without a body', async () => {
    const zipped = await get('/assets/index-abc12345.js', 'GET', { 'accept-encoding': 'gzip, br' });
    expect(zipped.headers['content-encoding']).toBe('gzip');
    expect(gunzipSync(zipped.body).toString()).toBe(SCRIPT);
    const head = await get('/assets/index-abc12345.js', 'HEAD');
    expect(head.status).toBe(200);
    expect(head.headers['content-length']).toBe(String(SCRIPT.length));
    expect(head.body).toHaveLength(0);
  });

  it('serves nothing outside the build and only reads', async () => {
    const paths = [
      '/../secret.txt',
      '/assets/../../secret.txt',
      '/%2e%2e/secret.txt',
      '/assets/%2E%2E%2F%2E%2E%2Fsecret.txt',
      '/..%5csecret.txt',
      '//secret.txt',
      '/link.txt',
      '/.hidden',
      '/assets',
      '/assets/',
      '/missing.js',
      '/index.html%00.js',
      '/%',
    ];
    for (const path of paths) {
      const reply = await get(path);
      expect(reply.status, path).toBe(404);
      expect(reply.body.toString(), path).toBe('Not found.');
    }
    const post = await get('/index.html', 'POST');
    expect(post.status).toBe(405);
    expect(post.headers['allow']).toBe('GET, HEAD');
  });
});
