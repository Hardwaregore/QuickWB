/** "Add to board" in the thinking panel: the summary as a text block next to its answer. */
import type { App } from '../app';
import { layoutNote } from './layout';
import { revealBlock, visibleArea } from './session';
import type { ThinkingLog } from './thinking';

const HEADING = 'Model’s thinking (summary)';
/** A board text, not a document: a longer summary is cut here. */
const MAX_BOARD_CHARS = 8000;

/** Markdown emphasis and headings mean nothing in a text element, or in the panel. */
export function stripMarkdown(text: string): string {
  return text.replace(/\*\*([^*\n]+)\*\*/g, '$1').replace(/^#{1,6} +/gm, '');
}

/** The summary as it goes onto the board. */
export function plainThinking(text: string): string {
  const plain = stripMarkdown(text).trim();
  return plain.length <= MAX_BOARD_CHARS ? plain : `${plain.slice(0, MAX_BOARD_CHARS).replace(/\p{Cs}$/u, '').trimEnd()}…`;
}

/** Returns false when there is nothing to add (or the board cannot take it now). */
export function addThinkingToBoard(app: App, log: ThinkingLog): boolean {
  const { store } = app;
  const body = plainThinking(log.text);
  if (body === '' || store.mode !== 'board' || app.tools.isBusy() || store.editingId !== null) return false;
  const anchor = log.anchor ?? visibleArea(store);
  const block = layoutNote(HEADING, body, anchor, store.elements, store.camera.z);
  if (block.elements.length === 0) return false;
  // As for an answer: only the select tool holds a selection, and a locked solve tool stays.
  const select = store.tool === 'select' || (store.tool === 'solve' && !store.toolLocked);
  if (select) store.setTool('select');
  store.addElements(block.elements, { select });
  store.commit();
  revealBlock(store, anchor, block.bounds);
  return true;
}
