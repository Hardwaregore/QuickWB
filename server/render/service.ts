/**
 * The server's side of the drawing process (worker.ts; messages: protocol.ts).
 *
 * One child process, started on first use and stopped after IDLE_MS without
 * work. Requests are handled one at a time, in order; at most QUEUE_MAX wait.
 * A request that takes longer than its limit kills the process (the next
 * request starts a new one), so a board that is slow to draw cannot hold the
 * queue. The process is a separate one, not a thread: it decodes pictures and
 * PDFs people uploaded, with native code, and a crash or a runaway there must
 * not take the server (or its keys) with it. It gets an empty environment.
 *
 * It is started with Node's type stripping and server/render/register.mjs, so
 * it reads the client's TypeScript under src/ as it is: there is no build
 * step, and `npm start` and the tests run the same code.
 *
 * Nothing here knows about boards or access: callers (mcp-kit.ts and the MCP
 * tools) hand over plain elements and bytes.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type {
  Answer,
  AssetReply,
  Envelope,
  InspectReply,
  PrepareReply,
  ReadyMessage,
  RenderReply,
  RenderRequest,
} from './protocol.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const WORKER = join(HERE, 'worker.ts');
const REGISTER = pathToFileURL(join(HERE, 'register.mjs')).href;

const IDLE_MS = 5 * 60_000;
const START_MS = 30_000;
const QUEUE_MAX = 32;
/** After this many failed starts in a row nothing is tried for BACKOFF_MS. */
const START_FAILURES = 3;
const BACKOFF_MS = 60_000;
/** JS heap of the process (pictures live outside it). */
const HEAP_MB = 768;

export const PREPARE_MS = 15_000;
export const INSPECT_MS = 15_000;
export const RENDER_MS = 45_000;
export const ASSET_MS = 30_000;

/** The drawing process cannot be used (it does not start here, or it just died). */
export class RenderUnavailable extends Error {}
/** Too many requests are waiting. */
export class RenderBusy extends Error {}
/** The request took too long (or its caller went away). */
export class RenderTimeout extends Error {}
/** The process answered that it cannot do this (its message is for the caller). */
export class RenderFailed extends Error {}

interface Job {
  readonly id: number;
  readonly request: RenderRequest;
  readonly limitMs: number;
  readonly resolve: (value: unknown) => void;
  readonly reject: (err: Error) => void;
  readonly signal: AbortSignal | undefined;
  onAbort: (() => void) | null;
  timer: NodeJS.Timeout | null;
}

export class RenderService {
  private child: ChildProcess | null = null;
  /** Resolves once the process said it is ready (rejects when it could not start). */
  private starting: Promise<boolean> | null = null;
  private canvas = false;
  private readonly queue: Job[] = [];
  private current: Job | null = null;
  private idle: NodeJS.Timeout | null = null;
  private nextId = 1;
  private failures = 0;
  private blockedUntil = 0;
  private stderr = '';
  /** Where a line about a failing process goes (the server's log). */
  log: (line: string) => void = () => undefined;

  prepare(request: Omit<Extract<RenderRequest, { op: 'prepare' }>, 'op'>, signal?: AbortSignal): Promise<PrepareReply> {
    return this.run({ op: 'prepare', ...request }, PREPARE_MS, signal) as Promise<PrepareReply>;
  }

  inspect(request: Omit<Extract<RenderRequest, { op: 'inspect' }>, 'op'>, signal?: AbortSignal): Promise<InspectReply> {
    return this.run({ op: 'inspect', ...request }, INSPECT_MS, signal) as Promise<InspectReply>;
  }

  render(request: Omit<Extract<RenderRequest, { op: 'render' }>, 'op'>, signal?: AbortSignal): Promise<RenderReply> {
    return this.run({ op: 'render', ...request }, RENDER_MS, signal) as Promise<RenderReply>;
  }

  asset(request: Omit<Extract<RenderRequest, { op: 'asset' }>, 'op'>, signal?: AbortSignal): Promise<AssetReply> {
    return this.run({ op: 'asset', ...request }, ASSET_MS, signal) as Promise<AssetReply>;
  }

  /** Stops the process now; waiting requests fail. A later request starts it again. */
  shutdown(): void {
    this.stop(new RenderUnavailable('The drawing service was stopped.'));
    this.failures = 0;
    this.blockedUntil = 0;
  }

  private run(request: RenderRequest, limitMs: number, signal?: AbortSignal): Promise<unknown> {
    if (signal?.aborted) return Promise.reject(new RenderTimeout('The request was cancelled.'));
    if (Date.now() < this.blockedUntil) return Promise.reject(new RenderUnavailable('The drawing service is not available on this server.'));
    if (this.queue.length >= QUEUE_MAX) return Promise.reject(new RenderBusy('The drawing service is busy. Try again in a moment.'));
    return new Promise((resolve, reject) => {
      const job: Job = { id: this.nextId++, request, limitMs, resolve, reject, signal, onAbort: null, timer: null };
      if (signal) {
        job.onAbort = () => this.abandon(job);
        signal.addEventListener('abort', job.onAbort, { once: true });
      }
      this.queue.push(job);
      this.pump();
    });
  }

  /** The caller went away: a waiting job is dropped, a running one is stopped with its process. */
  private abandon(job: Job): void {
    const at = this.queue.indexOf(job);
    if (at >= 0) {
      this.queue.splice(at, 1);
      this.settle(job, new RenderTimeout('The request was cancelled.'));
      return;
    }
    if (this.current === job) this.stop(new RenderTimeout('The request was cancelled.'));
  }

  private settle(job: Job, err: Error | null, value?: unknown): void {
    if (job.timer) clearTimeout(job.timer);
    job.timer = null;
    if (job.onAbort) job.signal?.removeEventListener('abort', job.onAbort);
    job.onAbort = null;
    if (err) job.reject(err);
    else job.resolve(value);
  }

  private pump(): void {
    if (this.current !== null || this.queue.length === 0) return;
    if (this.idle) clearTimeout(this.idle);
    this.idle = null;
    void this.ensure().then(
      (ok) => {
        if (!ok) {
          const err = new RenderUnavailable('The drawing service is not available on this server.');
          for (const job of this.queue.splice(0)) this.settle(job, err);
          return;
        }
        this.next();
      },
      () => undefined,
    );
  }

  private next(): void {
    const child = this.child;
    if (this.current !== null || !child) return;
    const job = this.queue.shift();
    if (!job) {
      this.rest();
      return;
    }
    if (!this.canvas && (job.request.op === 'render' || job.request.op === 'asset')) {
      // Without the canvas library the process still lays out text, but draws nothing.
      this.settle(job, new RenderUnavailable('The drawing library is not available on this server.'));
      this.next();
      return;
    }
    this.current = job;
    job.timer = setTimeout(() => {
      this.log(`[quickwb] the drawing process took more than ${job.limitMs} ms for '${job.request.op}' and was stopped.`);
      this.stop(new RenderTimeout('Drawing took too long.'));
    }, job.limitMs);
    const envelope: Envelope = { id: job.id, request: job.request };
    child.send(envelope, (err) => {
      if (err && this.current === job) this.stop(new RenderUnavailable('The drawing service stopped.'));
    });
  }

  /** Nothing to do: the process may go after a while, and never keeps the server alive. */
  private rest(): void {
    if (this.idle) clearTimeout(this.idle);
    this.idle = setTimeout(() => this.stop(new RenderUnavailable('The drawing service was stopped.')), IDLE_MS);
    this.idle.unref();
    this.child?.unref();
    (this.child?.channel as { unref?: () => void } | null | undefined)?.unref?.();
  }

  private ensure(): Promise<boolean> {
    if (this.child && this.starting) return this.starting;
    this.starting = this.start();
    return this.starting;
  }

  private start(): Promise<boolean> {
    return new Promise((resolve) => {
      this.stderr = '';
      let child: ChildProcess;
      try {
        child = spawn(
          process.execPath,
          ['--experimental-strip-types', '--no-warnings', `--max-old-space-size=${HEAP_MB}`, '--import', REGISTER, WORKER],
          { cwd: join(HERE, '..', '..'), env: {}, stdio: ['ignore', 'ignore', 'pipe', 'ipc'], serialization: 'advanced', windowsHide: true },
        );
      } catch (err) {
        this.startFailed(`it could not be started: ${err instanceof Error ? err.message : String(err)}`);
        resolve(false);
        return;
      }
      this.child = child;
      let ready = false;
      const timer = setTimeout(() => {
        if (ready) return;
        this.startFailed('it did not become ready in time');
        this.stop(new RenderUnavailable('The drawing service is not available on this server.'));
        resolve(false);
      }, START_MS);
      child.stderr?.on('data', (chunk: Buffer) => {
        this.stderr = (this.stderr + chunk.toString('utf8')).slice(-4000);
      });
      child.on('message', (message: Answer | ReadyMessage) => {
        if (this.child !== child) return;
        if ('ready' in message) {
          ready = true;
          clearTimeout(timer);
          this.canvas = message.canvas;
          this.failures = 0;
          if (!message.canvas) this.log('[quickwb] the drawing process runs without @napi-rs/canvas: boards cannot be drawn, text is measured by estimate.');
          resolve(true);
          return;
        }
        const job = this.current;
        if (!job || job.id !== message.id) return;
        this.current = null;
        if (message.ok) this.settle(job, null, message.result);
        else this.settle(job, new RenderFailed(message.error));
        this.next();
      });
      const gone = (why: string): void => {
        if (this.child !== child) return;
        clearTimeout(timer);
        this.child = null;
        this.starting = null;
        if (!ready) {
          this.startFailed(why);
          resolve(false);
        } else if (this.current) {
          this.log(`[quickwb] the drawing process ended while working (${why}).${this.stderr ? ` ${this.stderr.trim().split('\n').slice(-3).join(' | ')}` : ''}`);
        }
        const err = new RenderUnavailable('The drawing service stopped.');
        if (this.current) {
          const job = this.current;
          this.current = null;
          this.settle(job, err);
        }
        // Waiting requests get a new process.
        this.pump();
      };
      child.on('error', (err) => gone(err.message));
      child.on('exit', (code, signal) => gone(signal ? `signal ${signal}` : `exit code ${code}`));
    });
  }

  private startFailed(why: string): void {
    this.failures++;
    const detail = this.stderr.trim().split('\n').slice(-3).join(' | ');
    this.log(`[quickwb] the drawing process did not start (${why}).${detail ? ` ${detail}` : ''}`);
    if (this.failures >= START_FAILURES) {
      this.failures = 0;
      this.blockedUntil = Date.now() + BACKOFF_MS;
    }
  }

  /** Ends the process; the running job fails with `err`, waiting ones stay for a new process (or fail when there is none). */
  private stop(err: Error): void {
    if (this.idle) clearTimeout(this.idle);
    this.idle = null;
    const child = this.child;
    this.child = null;
    this.starting = null;
    const job = this.current;
    this.current = null;
    if (child) {
      child.removeAllListeners('message');
      child.removeAllListeners('exit');
      child.removeAllListeners('error');
      child.on('error', () => undefined);
      child.kill('SIGKILL');
    }
    if (job) this.settle(job, err);
    if (err instanceof RenderUnavailable && !child) {
      for (const waiting of this.queue.splice(0)) this.settle(waiting, err);
    } else this.pump();
  }

  /** Can the process draw (false until it has started once, or without the canvas library)? */
  get canDraw(): boolean {
    return this.canvas;
  }
}

/** The process-wide service (one drawing process per server process). */
export const renderService = new RenderService();
