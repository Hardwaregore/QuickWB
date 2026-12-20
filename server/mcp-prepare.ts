/**
 * Real text sizes and graph content for the MCP tools, from the drawing
 * process (render/service.ts), without making the tools wait while they hold
 * a board's state.
 *
 * Building elements is synchronous: it reads the room and its result is
 * applied right after, so nothing can change in between. Measuring is not (it
 * happens in another process). A Preparation bridges the two with two passes
 * over the same building code (mcp-elements.ts BuildHooks):
 *
 *   1. RECORD. The tool builds once with `hooks`: every text to measure and
 *      every graph to make is noted, and an estimate (or an empty graph) is
 *      returned. The result is thrown away; a spec error shows here already.
 *   2. `await resolve()` asks the drawing process for all of them at once.
 *   3. LOOK UP. The tool builds again, against the room as it is now, with the
 *      same `hooks`: each text and graph gets its real answer.
 *
 * What was not asked for in pass 1 (the board changed in between), and
 * everything when the drawing process is not available, falls back to the
 * estimate; a graph then fails with a message, since nothing here can read
 * its expressions.
 */
import { resizeKeepingTopLeft, relayout as estimate, SpecError, styleOf, type BuildHooks, type El } from './mcp-elements.ts';
import type { GraphRequest, GraphResult, LayoutRequest, LayoutResult } from './render/protocol.ts';
import { RenderBusy, renderService } from './render/service.ts';

const LABELLED = new Set(['rect', 'ellipse', 'diamond', 'note']);

/** What the drawing process needs to lay out the element's text, or null when it has none to lay out. */
export function layoutRequest(el: El): LayoutRequest | null {
  const type = String(el['type']);
  const text = el['text'];
  if (typeof text !== 'string') return null;
  if (type !== 'text' && !(LABELLED.has(type) && text !== '')) return null;
  const style = styleOf(el);
  const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
  return {
    type,
    text,
    fontSize: style.fontSize,
    fontFamily: style.fontFamily,
    strokeWidth: style.strokeWidth,
    ...(style.cornerRadius === undefined ? {} : { cornerRadius: style.cornerRadius }),
    // Text takes its size from its content alone.
    w: type === 'text' ? 0 : num(el['w']),
    h: type === 'text' ? 0 : num(el['h']),
  };
}

/** A graph the drawing process could not be asked about. */
const NO_GRAPHS = 'Graphs cannot be made or changed right now: the server\u2019s drawing service is not available.';

/** The fields of an empty graph (core/elements.ts defaultGraphContent), for the recording pass. */
const EMPTY_GRAPH = {
  title: '',
  xLabel: 'x',
  yLabel: 'y',
  curves: [],
  points: [],
  params: [],
  window: { xMin: -10, xMax: 10, yMin: -10, yMax: 10, zMin: 0, zMax: 0 },
  yaw: -Math.PI / 4,
  pitch: Math.PI / 7,
};

export class Preparation {
  private readonly layouts = new Map<string, { readonly request: LayoutRequest; result?: LayoutResult }>();
  private readonly graphs = new Map<string, { readonly request: GraphRequest; result?: GraphResult }>();
  private recording = true;
  /** The drawing process was too busy: the caller should say so rather than use estimates. */
  busy = false;

  readonly hooks: BuildHooks = {
    relayout: (el) => {
      const request = layoutRequest(el);
      if (!request) return el;
      const key = JSON.stringify(request);
      if (this.recording) {
        if (!this.layouts.has(key)) this.layouts.set(key, { request });
        return estimate(el);
      }
      const result = this.layouts.get(key)?.result;
      if (!result) return estimate(el);
      // Text takes the measured size; a note only ever grows; shapes keep their box.
      if (el['type'] === 'text') return resizeKeepingTopLeft(el, result.w, result.h);
      if (el['type'] === 'note' && result.h > (el['h'] as number)) return resizeKeepingTopLeft(el, el['w'] as number, result.h);
      return el;
    },
    graph: (base, spec, what) => {
      const request: GraphRequest = { base, spec };
      const key = JSON.stringify(request);
      if (this.recording) {
        if (!this.graphs.has(key)) this.graphs.set(key, { request });
        return base ? {} : { ...EMPTY_GRAPH };
      }
      const result = this.graphs.get(key)?.result;
      if (!result) throw new SpecError(`${what}: ${NO_GRAPHS}`);
      if ('error' in result) throw new SpecError(`${what}: ${result.error}`);
      return { ...result.content };
    },
    fits: (el) => {
      if (this.recording) return undefined;
      const request = layoutRequest(el);
      return request ? this.layouts.get(JSON.stringify(request))?.result?.fits : undefined;
    },
  };

  /** Asks the drawing process for everything recorded; afterwards `hooks` answer from it. Never throws. */
  async resolve(signal?: AbortSignal): Promise<void> {
    this.recording = false;
    const layouts = [...this.layouts.values()];
    const graphs = [...this.graphs.values()];
    if (layouts.length === 0 && graphs.length === 0) return;
    try {
      const reply = await renderService.prepare({ layouts: layouts.map((l) => l.request), graphs: graphs.map((g) => g.request) }, signal);
      layouts.forEach((entry, i) => {
        const result = reply.layouts[i];
        if (result && Number.isFinite(result.w) && Number.isFinite(result.h)) entry.result = result;
      });
      graphs.forEach((entry, i) => {
        const result = reply.graphs[i];
        if (result) entry.result = result;
      });
    } catch (err) {
      // No drawing process: estimates for text, and graphs say why they cannot be made.
      if (err instanceof RenderBusy) this.busy = true;
    }
  }
}
