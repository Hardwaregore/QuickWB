/**
 * The question the user types for the solver ("What is the slope here?"). The
 * solve bar edits the draft; the solve tool arms it for the region it hands
 * over, and Enter in the field asks it on its own. Pure; no DOM.
 */
import type { App } from '../app';
import type { Rect } from '../core/types';
import { QUESTION_MAX_CHARS } from './types';

let draft = '';
let armed = '';
const listeners = new Set<() => void>();
const askers = new WeakMap<App, (question: string) => void>();

/** The area chosen for the next question (world units), or null: then the question is about what is in view. */
let selection: Rect | null = null;

export function pendingSelection(): Rect | null {
  return selection;
}

export function setPendingSelection(rect: Rect | null): void {
  const same = rect === selection || (rect !== null && selection !== null && rect.x === selection.x && rect.y === selection.y && rect.w === selection.w && rect.h === selection.h);
  if (same) return;
  selection = rect;
  for (const listener of [...listeners]) listener();
}

export function questionDraft(): string {
  return draft;
}

export function setQuestionDraft(value: string): void {
  const next = value.slice(0, QUESTION_MAX_CHARS);
  if (next === draft) return;
  draft = next;
  for (const listener of [...listeners]) listener();
}

export function subscribeQuestion(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** The draft goes with the region that is about to be solved (called by the solve tool). */
export function armQuestion(): void {
  armed = draft.trim();
}

/** The armed question, once ('' when there is none). */
export function takeArmedQuestion(): string {
  const question = armed;
  armed = '';
  return question;
}

/** `question` was answered: empty the field, unless something else has been typed since. */
export function settleQuestion(question: string): void {
  if (question !== '' && draft.trim() === question) setQuestionDraft('');
}

/** The solve session of an app registers how to ask a question that has no region. */
export function registerAsker(app: App, ask: (question: string) => void): void {
  askers.set(app, ask);
}

export function askQuestion(app: App, question: string): void {
  askers.get(app)?.(question);
}
