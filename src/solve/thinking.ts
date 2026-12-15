/**
 * The model's thinking summary for the latest solve: written by the solve
 * session as it streams, shown by ui/thinkingpanel.ts. It is not part of the
 * board; thinkingboard.ts copies it there when the user asks. Pure; no DOM.
 */
import type { Rect } from '../core/types';

/** 'none': nothing to show. 'live': a solve is streaming into it. 'done': kept until the next solve or dismissal. */
export type ThinkingStatus = 'none' | 'live' | 'done';

/** Longest summary that is kept (a summary is far shorter; this bounds a runaway one). */
export const THINKING_MAX_CHARS = 60_000;

export class ThinkingLog {
  private state: ThinkingStatus = 'none';
  private content = '';
  private place: Rect | null = null;
  private full = false;
  private readonly listeners = new Set<() => void>();

  get status(): ThinkingStatus {
    return this.state;
  }

  get text(): string {
    return this.content;
  }

  /** Where on the board it belongs (the question and its answer), once 'done'. */
  get anchor(): Rect | null {
    return this.place;
  }

  /** A solve starts: drop the previous summary. */
  begin(): void {
    this.set('live', '', null);
  }

  append(delta: string): void {
    if (this.state !== 'live' || this.full || delta === '') return;
    let next = this.content + delta;
    if (next.length > THINKING_MAX_CHARS) {
      next = `${next.slice(0, THINKING_MAX_CHARS).replace(/\p{Cs}$/u, '')}…`;
      this.full = true;
    }
    this.content = next;
    this.emit();
  }

  finish(anchor: Rect): void {
    if (this.state === 'none') return;
    this.state = 'done';
    this.place = anchor;
    this.emit();
  }

  clear(): void {
    if (this.state !== 'none') this.set('none', '', null);
  }

  /** Returns an unsubscribe function. */
  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private set(status: ThinkingStatus, content: string, place: Rect | null): void {
    this.state = status;
    this.content = content;
    this.place = place;
    this.full = false;
    this.emit();
  }

  private emit(): void {
    for (const listener of [...this.listeners]) {
      try {
        listener();
      } catch (err) {
        console.error('thinking listener failed', err);
      }
    }
  }
}

/** The one the app uses. */
export const thinkingLog = new ThinkingLog();
