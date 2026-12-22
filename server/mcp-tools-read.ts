/**
 * The MCP tools that only read (shared parts: mcp-kit.ts): get_board,
 * render_board, export_svg and view_asset. A read-only token may use all of
 * them (protocol-mcp.ts MCP_READ_TOOLS).
 *
 * get_board lists elements as data, whole or the part that an area, a text,
 * types, a group or ids pick out, with the sizes the app gives text and
 * formulas. render_board is the picture: the app's own renderer on the
 * server (server/render/), so formulas, images, PDF pages and graphs look as
 * they do in the app. view_asset opens one file of the board.
 */
import { toMeta } from './access.ts';
import { aabb, describe, roundBox, unionBoxes, type Box, type El } from './mcp-elements.ts';
import {
  admitBytes,
  admitRead,
  areaIn,
  areaOf,
  argsOnly,
  assetBytes,
  assetIndex,
  boardId,
  boardIdOf,
  boardInfo,
  boardOut,
  boundsOut,
  boxesMeet,
  boxOut,
  boxSchema,
  DELETE_MAX,
  drawError,
  drawnBox,
  flag,
  GET_DEFAULT_LIMIT,
  GET_MAX_LIMIT,
  inspect,
  list,
  numberArg,
  openFor,
  output,
  plural,
  readOnly,
  roomElements,
  selected,
  selectionIn,
  ToolError,
  type ToolDefinition,
} from './mcp-kit.ts';
import { boardSvg } from './mcp-svg.ts';
import type { AssetBytes } from './render/protocol.ts';
import { renderService } from './render/service.ts';

/** The largest SVG export_svg answers with. */
export const SVG_MAX_BYTES = 4 * 1024 * 1024;
/** render_board: default and largest longer side of the picture, in pixels. */
export const RENDER_DEFAULT_SIDE = 1200;
export const RENDER_MAX_SIDE = 2400;
const RENDER_MIN_SIDE = 64;
/** Most pixels per board unit (a tiny area is enlarged at most this much). */
const RENDER_MAX_SCALE = 4;
/** Most elements one picture draws. */
const RENDER_MAX_ELEMENTS = 5000;
/** Most files, and bytes of files, one picture reads. */
const RENDER_MAX_ASSETS = 64;
const RENDER_MAX_ASSET_BYTES = 48 * 1024 * 1024;
/** The largest PNG a tool answers with (it travels as base64 inside JSON). */
const PNG_MAX_BYTES = 3 * 1024 * 1024;
/** view_asset: most characters of a text file per call. */
const TEXT_MAX_CHARS = 20_000;
/** view_asset: the largest file it opens. */
const VIEW_MAX_BYTES = 32 * 1024 * 1024;

const FILTER_TYPES = ['rect', 'ellipse', 'diamond', 'note', 'text', 'line', 'arrow', 'path', 'highlighter', 'image', 'file', 'graph'] as const;

const str = (v: unknown): string => (typeof v === 'string' ? v : '');

/** Does the element count as `type`, as a filter names types? */
function isType(el: El, type: string): boolean {
  const own = el['type'];
  if (type === 'arrow') {
    const style = el['style'] as Record<string, unknown> | undefined;
    return own === 'line' && ((style?.['arrowStart'] ?? 'none') !== 'none' || (style?.['arrowEnd'] ?? 'none') !== 'none');
  }
  if (type === 'highlighter') return own === 'path' && el['highlighter'] === true;
  return own === type;
}

/** Everything about an element that a text search looks through, lower case. */
function haystack(el: El, assetName: string): string {
  const parts = [str(el['text']), str(el['name']), assetName];
  if (el['type'] === 'graph') {
    parts.push(str(el['title']), str(el['xLabel']), str(el['yLabel']));
    for (const curve of Array.isArray(el['curves']) ? (el['curves'] as Record<string, unknown>[]) : []) {
      parts.push(str(curve?.['expr']), str(curve?.['expr2']), str(curve?.['label']));
    }
    for (const p of Array.isArray(el['points']) ? (el['points'] as Record<string, unknown>[]) : []) parts.push(str(p?.['label']));
  }
  return parts.join('\n').toLowerCase();
}

// ---------------------------------------------------------------- get_board

const getBoardTool: ToolDefinition = {
  name: 'get_board',
  title: 'Read a board',
  description:
    'Reads a board as it is right now: its name, how many elements it has, the bounding box of everything on it, and its elements bottom to top ' +
    '(later ones are drawn over earlier ones; z is the place in that order) as a compact list: id, type, box (x, y, width, height in board units, y grows downwards), text, ' +
    'colours and the style fields that matter for the type; lines also give start / end (and through, for curves) and arrowheads; paths give ' +
    'their point count (set include_points for the points); graphs give their equations, sliders and window; images and files give their assetId (view_asset opens it). ' +
    'The box of text and of notes is the size the app really gives them, formulas ($...$) included; textFits: false marks a label that spills out of its shape. ' +
    'To read only part of a board, filter: area (elements touching a rectangle), text (containing these words), types, group, ids; filters combine. ' +
    'Large results come in pages: pass offset (and limit) to read on; nextOffset is null on the last page. To SEE the board, use render_board.',
  inputSchema: {
    type: 'object',
    properties: {
      board_id: boardId,
      area: { ...areaIn, description: 'Only elements whose box touches this rectangle (board units).' },
      text: { type: 'string', minLength: 1, maxLength: 200, description: 'Only elements whose text contains this (case does not matter): labels, notes, text, file names, graph titles and equations.' },
      types: { type: 'array', items: { type: 'string', enum: FILTER_TYPES }, minItems: 1, description: 'Only these types. "arrow" is a line with an arrowhead, "highlighter" a highlighter path.' },
      group: { type: 'string', description: 'Only the elements of this group (a group id).' },
      ids: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: DELETE_MAX, description: 'Only these elements.' },
      offset: { type: 'integer', minimum: 0, description: 'Index of the first matching element to list. Default 0.' },
      limit: { type: 'integer', minimum: 1, maximum: GET_MAX_LIMIT, description: `How many elements to list. Default ${GET_DEFAULT_LIMIT}.` },
      include_points: { type: 'boolean', description: 'Also list the points of freehand paths (can be long), and for strokes made with pen pressure their widths (one factor of strokeWidth per point). Default false.' },
      full_text: { type: 'boolean', description: 'Give long texts whole instead of their first 500 characters. Default false.' },
    },
    required: ['board_id'],
    additionalProperties: false,
  },
  outputSchema: {
    type: 'object',
    properties: {
      board: boardOut,
      elementCount: { type: 'integer', description: 'Elements on the whole board.' },
      bytes: { type: 'integer', description: 'Stored size of the board data.' },
      bounds: boundsOut,
      counts: { type: 'object', additionalProperties: { type: 'integer' }, description: 'Elements of the whole board by type.' },
      matched: { type: 'integer', description: 'Elements the filters picked (all of them without filters).' },
      matchedBounds: { type: ['object', 'null'], properties: boxOut, description: 'Bounding box of the picked elements.' },
      offset: { type: 'integer' },
      nextOffset: { type: ['integer', 'null'] },
      elements: {
        type: 'array',
        items: { type: 'object', properties: { id: { type: 'string' }, type: { type: 'string' }, z: { type: 'integer' }, ...boxOut }, required: ['id', 'type', 'x', 'y', 'width', 'height'] },
      },
    },
    required: ['board', 'elementCount', 'bytes', 'bounds', 'counts', 'matched', 'matchedBounds', 'offset', 'nextOffset', 'elements'],
  },
  annotations: readOnly,
  async run(tc, args) {
    argsOnly(args, ['board_id', 'area', 'text', 'types', 'group', 'ids', 'offset', 'limit', 'include_points', 'full_text']);
    const id = boardIdOf(args);
    const offset = args['offset'] ?? 0;
    const limit = args['limit'] ?? GET_DEFAULT_LIMIT;
    if (!Number.isSafeInteger(offset) || (offset as number) < 0) throw new ToolError('offset must be a whole number of at least 0.');
    if (!Number.isSafeInteger(limit) || (limit as number) < 1 || (limit as number) > GET_MAX_LIMIT) throw new ToolError(`limit must be a whole number from 1 to ${GET_MAX_LIMIT}.`);
    const withPoints = flag(args['include_points'], 'include_points', false);
    const fullText = flag(args['full_text'], 'full_text', false);
    const area = args['area'] === undefined ? null : areaOf(args['area'], 'area');
    let needle: string | null = null;
    if (args['text'] !== undefined) {
      if (typeof args['text'] !== 'string' || args['text'].trim() === '' || args['text'].length > 200) throw new ToolError('text must be 1 to 200 characters to look for.');
      needle = args['text'].trim().toLowerCase();
    }
    let types: string[] | null = null;
    if (args['types'] !== undefined) {
      types = list<unknown>(args['types'], 'types', FILTER_TYPES.length).map((t) => {
        if (typeof t !== 'string' || !(FILTER_TYPES as readonly string[]).includes(t)) throw new ToolError(`types takes: ${FILTER_TYPES.join(', ')}.`);
        return t;
      });
    }
    let group: string | null = null;
    if (args['group'] !== undefined) {
      if (typeof args['group'] !== 'string' || args['group'] === '') throw new ToolError('group must be a group id.');
      group = args['group'];
    }
    let ids: Set<string> | null = null;
    if (args['ids'] !== undefined) {
      const given = list<unknown>(args['ids'], 'ids', DELETE_MAX);
      if (!given.every((v): v is string => typeof v === 'string')) throw new ToolError('ids must be a list of element ids.');
      ids = new Set(given);
    }
    const filtered = area !== null || needle !== null || types !== null || group !== null || ids !== null;
    const admitted = await admitRead(tc, id, await openFor(tc, id, 'view'));
    try {
      const access = admitted.access;
      const els = roomElements(tc, access);
      const counts: Record<string, number> = {};
      for (const el of els) counts[el['type'] as string] = (counts[el['type'] as string] ?? 0) + 1;
      const bounds = unionBoxes(els.map(aabb));
      const names = needle !== null ? assetIndex(tc, access) : null;
      const picked: { el: El; z: number }[] = [];
      els.forEach((el, z) => {
        if (ids && !ids.has(el['id'] as string)) return;
        if (group !== null && el['group'] !== group) return;
        if (types && !types.some((t) => isType(el, t))) return;
        if (area && !boxesMeet(aabb(el), area)) return;
        if (needle !== null && !haystack(el, names?.get(str(el['assetId']))?.name ?? '').includes(needle)) return;
        picked.push({ el, z });
      });
      const from = offset as number;
      const page = picked.slice(from, from + (limit as number));
      const next = from + page.length < picked.length ? from + page.length : null;
      const row = tc.ctx.db.board(id) ?? access.row;
      const board = boardInfo(tc, { ...access, row });
      const matchedBounds = filtered ? unionBoxes(picked.map((p) => aabb(p.el))) : bounds;
      // The app's own sizes for this page's text, notes and labels, and the equations of its graphs.
      const measured = await inspect(tc, page.map((p) => p.el));
      const data = {
        board,
        elementCount: els.length,
        bytes: row.data_size,
        bounds: bounds ? roundBox(bounds) : null,
        counts,
        matched: picked.length,
        matchedBounds: matchedBounds ? roundBox(matchedBounds) : null,
        offset: from,
        nextOffset: next,
        elements: page.map((p) => {
          const m = measured.get(p.el['id'] as string);
          return describe(p.el, { withPoints, fullText, z: p.z, ...(m ? { measured: m } : {}) });
        }),
      };
      const of = filtered ? `${picked.length} of ${els.length} match` : plural(els.length, 'element');
      const shown = page.length === picked.length ? (filtered ? 'listing all of them' : `listing all ${els.length}`) : `listing ${page.length} from ${from}`;
      return output(`Board "${board['name'] as string}": ${of}, ${shown}.`, data);
    } finally {
      admitted.release();
    }
  },
};

// ---------------------------------------------------------------- render_board

const renderBoardTool: ToolDefinition = {
  name: 'render_board',
  title: 'See a board',
  description:
    'Draws a board, or a part of it, as a PNG picture, the way the app shows it: shapes, text, typeset formulas, images, PDF pages, graphs and files, in the board\'s drawing order. ' +
    'Use it to check your work: overlaps, text that spills out of a box, a formula that did not typeset, arrows that miss. ' +
    'Without arguments it shows everything with a small margin. area picks a rectangle of the board; ids and / or group frame those elements instead (everything else inside the frame is drawn too). ' +
    `The picture's longer side is max_size pixels (default ${RENDER_DEFAULT_SIDE}); to read small text, render a smaller area rather than a larger picture. ` +
    'frame is the board area shown and scale the pixels per board unit, so a pixel (px, py) is the board point (frame.x + px / scale, frame.y + py / scale).',
  inputSchema: {
    type: 'object',
    properties: {
      board_id: boardId,
      area: { ...areaIn, description: 'The rectangle of the board to show, in board units.' },
      ...selectionIn,
      margin: { type: 'number', minimum: 0, description: 'Board units of space around the content (not used with area). Default: 4% of the content\'s size.' },
      max_size: { type: 'integer', minimum: RENDER_MIN_SIDE, maximum: RENDER_MAX_SIDE, description: `Longer side of the picture in pixels. Default ${RENDER_DEFAULT_SIDE}.` },
      theme: { type: 'string', enum: ['light', 'dark'], description: 'The app\'s light or dark look ("ink" strokes are dark on light, light on dark). Default "light".' },
      background: { type: 'boolean', description: 'False for a transparent background. Default true.' },
    },
    required: ['board_id'],
    additionalProperties: false,
  },
  outputSchema: {
    type: 'object',
    properties: {
      frame: { ...boxSchema, description: 'The board area the picture shows.' },
      width: { type: 'integer', description: 'Picture width in pixels.' },
      height: { type: 'integer' },
      scale: { type: 'number', description: 'Pixels per board unit.' },
      elementCount: { type: 'integer', description: 'Elements drawn in the picture.' },
      boardElementCount: { type: 'integer' },
      notShown: { type: 'array', items: { type: 'string' }, description: 'Ids of images whose file could not be shown (missing, too large, or not a picture); they appear as placeholders.' },
      missing: { type: 'array', items: { type: 'string' }, description: 'Ids asked for that are not on the board.' },
    },
    required: ['frame', 'width', 'height', 'scale', 'elementCount', 'boardElementCount', 'notShown', 'missing'],
  },
  annotations: readOnly,
  async run(tc, args) {
    argsOnly(args, ['board_id', 'area', 'ids', 'group', 'margin', 'max_size', 'theme', 'background']);
    const id = boardIdOf(args);
    const area = args['area'] === undefined ? null : areaOf(args['area'], 'area');
    const choosing = args['ids'] !== undefined || args['group'] !== undefined;
    if (area && choosing) throw new ToolError('Give area, or ids / group to frame, not both.');
    if (area && args['margin'] !== undefined) throw new ToolError('margin is not used with area: the area is shown exactly.');
    const margin = args['margin'] === undefined ? null : numberArg(args['margin'], 'margin');
    if (margin !== null && margin < 0) throw new ToolError('margin must be at least 0.');
    const maxSide = args['max_size'] ?? RENDER_DEFAULT_SIDE;
    if (!Number.isSafeInteger(maxSide) || (maxSide as number) < RENDER_MIN_SIDE || (maxSide as number) > RENDER_MAX_SIDE) {
      throw new ToolError(`max_size must be a whole number from ${RENDER_MIN_SIDE} to ${RENDER_MAX_SIDE}.`);
    }
    const theme = args['theme'] ?? 'light';
    if (theme !== 'light' && theme !== 'dark') throw new ToolError('theme must be "light" or "dark".');
    const background = flag(args['background'], 'background', true);

    const admitted = await admitRead(tc, id, await openFor(tc, id, 'view'));
    let releaseFiles: (() => void) | null = null;
    try {
      const access = admitted.access;
      const els = roomElements(tc, access);
      let frame: Box;
      let missing: string[] = [];
      if (area) frame = area;
      else {
        let framed: readonly El[] = els;
        if (choosing) {
          const picked = selected(els, args);
          missing = picked.missing;
          if (picked.chosen.length === 0) throw new ToolError('None of those elements is on the board.');
          framed = picked.chosen;
        }
        const content = unionBoxes(framed.map(drawnBox)) ?? { x: 0, y: 0, w: 400, h: 300 };
        const pad = margin ?? Math.max(content.w, content.h, 1) * 0.04;
        frame = { x: content.x - pad, y: content.y - pad, w: Math.max(1, content.w + 2 * pad), h: Math.max(1, content.h + 2 * pad) };
      }
      const inFrame = els.filter((el) => boxesMeet(drawnBox(el), frame));
      if (inFrame.length > RENDER_MAX_ELEMENTS) {
        throw new ToolError(`That area holds ${inFrame.length} elements; one picture draws at most ${RENDER_MAX_ELEMENTS}. Render a smaller area.`);
      }
      const scale = Math.min(RENDER_MAX_SCALE, (maxSide as number) / Math.max(frame.w, frame.h));

      // The files of the pictures in the frame, within a budget; the rest show as placeholders.
      const index = assetIndex(tc, access);
      const wanted = new Map<string, number>();
      const notShown = new Set<string>();
      let total = 0;
      for (const el of inFrame) {
        if (el['type'] !== 'image' || typeof el['assetId'] !== 'string') continue;
        const assetId = el['assetId'];
        if (wanted.has(assetId)) continue;
        const meta = index.get(assetId);
        if (!meta || wanted.size >= RENDER_MAX_ASSETS || total + meta.size > RENDER_MAX_ASSET_BYTES) {
          notShown.add(el['id'] as string);
          continue;
        }
        wanted.set(assetId, meta.size);
        total += meta.size;
      }
      const assets: AssetBytes[] = [];
      if (wanted.size > 0) {
        releaseFiles = await admitBytes(tc, total);
        for (const assetId of wanted.keys()) {
          const bytes = assetBytes(tc, access, assetId);
          if (bytes) assets.push({ id: assetId, mime: index.get(assetId)?.mime ?? '', bytes });
        }
      }
      const draw = (k: number) => renderService.render({ elements: inFrame, assets, frame, scale: k, theme, background }, tc.signal);
      let used = scale;
      let reply;
      try {
        reply = await draw(used);
        // A picture too heavy to send is drawn again smaller, once.
        if (reply.png.length > PNG_MAX_BYTES) {
          used = scale * Math.sqrt(PNG_MAX_BYTES / reply.png.length) * 0.85;
          reply = await draw(used);
        }
      } catch (err) {
        drawError(err);
      }
      if (reply.png.length > PNG_MAX_BYTES) throw new ToolError('The picture of this area is too large to send. Render a smaller area or pass a smaller max_size.');
      const failed = new Set(reply.failed);
      const have = new Set(assets.map((a) => a.id));
      for (const el of inFrame) {
        if (el['type'] !== 'image') continue;
        const assetId = str(el['assetId']);
        if (failed.has(assetId) || !have.has(assetId)) notShown.add(el['id'] as string);
      }
      const data = {
        frame: roundBox(frame),
        width: reply.width,
        height: reply.height,
        scale: Math.round(used * 10000) / 10000,
        elementCount: reply.drawn,
        boardElementCount: els.length,
        notShown: [...notShown],
        missing,
      };
      const name = toMeta(tc.ctx, access).name;
      const summary =
        `Board "${name}": ${reply.width} x ${reply.height} px picture of the area x ${Math.round(frame.x)}..${Math.round(frame.x + frame.w)}, ` +
        `y ${Math.round(frame.y)}..${Math.round(frame.y + frame.h)} (${plural(reply.drawn, 'element')}, ${data.scale} px per unit)` +
        `${notShown.size > 0 ? `; ${plural(notShown.size, 'image')} could not be shown` : ''}.`;
      return output(summary, data, [{ data: reply.png, mimeType: 'image/png' }]);
    } finally {
      releaseFiles?.();
      admitted.release();
    }
  },
};

// ---------------------------------------------------------------- export_svg

const exportSvgTool: ToolDefinition = {
  name: 'export_svg',
  title: 'Export as SVG',
  description:
    'Draws the board as an SVG document (light theme) of its shapes, notes, text, lines and paths; images, PDF pages, files and graphs appear as labelled placeholders and formulas as their source. ' +
    'The SVG\'s coordinates are board units; frame is the area shown (the content plus a small margin). To look at the board as the app draws it, use render_board instead.',
  inputSchema: { type: 'object', properties: { board_id: boardId }, required: ['board_id'], additionalProperties: false },
  outputSchema: {
    type: 'object',
    properties: { svg: { type: 'string' }, frame: boxSchema, elementCount: { type: 'integer' } },
    required: ['svg', 'frame', 'elementCount'],
  },
  annotations: readOnly,
  async run(tc, args) {
    argsOnly(args, ['board_id']);
    const id = boardIdOf(args);
    const { access, release } = await admitRead(tc, id, await openFor(tc, id, 'view'));
    try {
      const els = roomElements(tc, access);
      const name = toMeta(tc.ctx, access).name;
      const tooLarge = (text: string): boolean => Buffer.byteLength(text, 'utf8') > SVG_MAX_BYTES;
      let { svg, frame } = boardSvg(els, name);
      // Even strokes take a fraction of the outlines that show pen pressure.
      if (tooLarge(svg)) ({ svg, frame } = boardSvg(els, name, 0));
      if (tooLarge(svg)) throw new ToolError(`The SVG of this board is larger than ${SVG_MAX_BYTES / 1024 / 1024} MiB.`);
      // The picture itself is the text: clients without structured content get it too.
      return { text: svg, data: { svg, frame: roundBox(frame), elementCount: els.length } };
    } finally {
      release();
    }
  },
};

// ---------------------------------------------------------------- view_asset

const TEXT_MIMES = /^(?:text\/|application\/(?:json|xml|javascript|x-yaml|yaml|toml|x-sh|sql|x-tex|x-latex|csv)\b)|\+(?:json|xml)$/i;

/** The bytes as text when they are text (valid UTF-8 without control bytes), else null. */
function asText(bytes: Buffer, mime: string): string | null {
  if (bytes.includes(0)) return null;
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
  if (TEXT_MIMES.test(mime) && mime !== 'image/svg+xml') return text;
  // Unknown type: text when nearly all of it is printable.
  const sample = text.slice(0, 4000);
  let odd = 0;
  for (let i = 0; i < sample.length; i++) {
    const c = sample.charCodeAt(i);
    if (c < 32 && c !== 9 && c !== 10 && c !== 13) odd++;
  }
  return odd <= sample.length / 200 ? text : null;
}

const viewAssetTool: ToolDefinition = {
  name: 'view_asset',
  title: 'Open a file on the board',
  description:
    'Shows what a file on the board contains. Name it by element_id (an image or file element from get_board) or by asset_id. ' +
    'A picture (PNG, JPEG, WebP, GIF, SVG) comes back as a PNG; a PDF as a PNG of one page (page, default the page the element shows, else 1) with its page count; ' +
    `a text file (plain text, Markdown, CSV, JSON, code) as text, ${TEXT_MAX_CHARS} characters at a time (offset). Other files give their name, type and size only.`,
  inputSchema: {
    type: 'object',
    properties: {
      board_id: boardId,
      element_id: { type: 'string', description: 'An image or file element. Give this or asset_id.' },
      asset_id: { type: 'string', description: 'The file\'s assetId, as get_board lists it.' },
      page: { type: 'integer', minimum: 1, description: 'PDF: which page.' },
      max_size: { type: 'integer', minimum: RENDER_MIN_SIDE, maximum: RENDER_MAX_SIDE, description: `Longer side of the picture in pixels. Default ${RENDER_DEFAULT_SIDE}.` },
      offset: { type: 'integer', minimum: 0, description: 'Text files: the character to start at. Default 0.' },
    },
    required: ['board_id'],
    additionalProperties: false,
  },
  outputSchema: {
    type: 'object',
    properties: {
      assetId: { type: 'string' },
      name: { type: 'string' },
      mime: { type: 'string' },
      size: { type: 'integer', description: 'Bytes.' },
      kind: { type: 'string', enum: ['image', 'pdf', 'text', 'other'] },
      naturalWidth: { type: 'number', description: 'Pixels of a picture, points of a PDF page.' },
      naturalHeight: { type: 'number' },
      width: { type: 'integer', description: 'Pixels of the picture returned.' },
      height: { type: 'integer' },
      page: { type: 'integer' },
      pages: { type: 'integer' },
      text: { type: 'string' },
      textLength: { type: 'integer', description: 'Characters in the whole file.' },
      nextOffset: { type: ['integer', 'null'], description: 'Text files: where to read on, null at the end.' },
    },
    required: ['assetId', 'name', 'mime', 'size', 'kind'],
  },
  annotations: readOnly,
  async run(tc, args) {
    argsOnly(args, ['board_id', 'element_id', 'asset_id', 'page', 'max_size', 'offset']);
    const id = boardIdOf(args);
    if ((args['element_id'] === undefined) === (args['asset_id'] === undefined)) throw new ToolError('Give element_id or asset_id, one of the two.');
    const maxSide = args['max_size'] ?? RENDER_DEFAULT_SIDE;
    if (!Number.isSafeInteger(maxSide) || (maxSide as number) < RENDER_MIN_SIDE || (maxSide as number) > RENDER_MAX_SIDE) {
      throw new ToolError(`max_size must be a whole number from ${RENDER_MIN_SIDE} to ${RENDER_MAX_SIDE}.`);
    }
    const offset = args['offset'] ?? 0;
    if (!Number.isSafeInteger(offset) || (offset as number) < 0) throw new ToolError('offset must be a whole number of at least 0.');
    let page: number | undefined;
    if (args['page'] !== undefined) {
      if (!Number.isSafeInteger(args['page']) || (args['page'] as number) < 1) throw new ToolError('page must be a whole number of at least 1.');
      page = args['page'] as number;
    }
    const admitted = await admitRead(tc, id, await openFor(tc, id, 'view'));
    let releaseFile: (() => void) | null = null;
    try {
      const access = admitted.access;
      let assetId: string;
      if (args['element_id'] !== undefined) {
        const el = roomElements(tc, access).find((e) => e['id'] === args['element_id']);
        if (!el) throw new ToolError(`There is no element "${String(args['element_id']).slice(0, 64)}" on this board.`);
        if (typeof el['assetId'] !== 'string') throw new ToolError(`Element ${el['id'] as string} is a ${String(el['type'])}: it has no file. Only image and file elements do.`);
        assetId = el['assetId'];
        if (page === undefined && typeof el['page'] === 'number') page = el['page'];
      } else {
        if (typeof args['asset_id'] !== 'string' || args['asset_id'] === '') throw new ToolError('asset_id must be an assetId from get_board.');
        assetId = args['asset_id'];
      }
      const meta = assetIndex(tc, access).get(assetId);
      if (!meta) throw new ToolError(`This board has no file "${assetId.slice(0, 64)}" (it may still be uploading).`);
      const base = { assetId, name: meta.name, mime: meta.mime, size: meta.size };
      if (meta.size > VIEW_MAX_BYTES) return output(`"${meta.name}" is ${meta.size} bytes: too large to open here.`, { ...base, kind: 'other' });
      releaseFile = await admitBytes(tc, meta.size);
      const bytes = assetBytes(tc, access, assetId);
      if (!bytes) throw new ToolError(`The file "${meta.name}" is not stored yet. Try again in a moment.`);

      const mime = meta.mime.toLowerCase();
      const pictureLike = mime.startsWith('image/') || mime === 'application/pdf' || bytes.subarray(0, 5).toString('latin1') === '%PDF-';
      if (pictureLike) {
        let shown;
        try {
          shown = await renderService.asset({ mime: meta.mime, bytes, maxSide: maxSide as number, ...(page === undefined ? {} : { page }) }, tc.signal);
        } catch (err) {
          drawError(err);
        }
        if (!shown.png) throw new ToolError('The file could not be drawn.');
        if (shown.png.length > PNG_MAX_BYTES) throw new ToolError('The picture is too large to send at this size. Pass a smaller max_size.');
        const data = {
          ...base,
          kind: shown.kind,
          naturalWidth: Math.round(shown.width * 100) / 100,
          naturalHeight: Math.round(shown.height * 100) / 100,
          width: shown.pngWidth ?? 0,
          height: shown.pngHeight ?? 0,
          ...(shown.kind === 'pdf' ? { page: page ?? 1, pages: shown.pages ?? 1 } : {}),
        };
        const what = shown.kind === 'pdf' ? `page ${page ?? 1} of ${shown.pages ?? 1} of "${meta.name}"` : `"${meta.name}" (${shown.width} x ${shown.height} px)`;
        return output(`Showing ${what}.`, data, [{ data: shown.png, mimeType: 'image/png' }]);
      }
      const text = asText(bytes, mime);
      if (text === null) return output(`"${meta.name}" (${meta.mime || 'unknown type'}, ${meta.size} bytes) is not a picture, a PDF or text: its contents cannot be shown.`, { ...base, kind: 'other' });
      const from = Math.min(offset as number, text.length);
      const slice = text.slice(from, from + TEXT_MAX_CHARS);
      const next = from + slice.length < text.length ? from + slice.length : null;
      const data = { ...base, kind: 'text', text: slice, textLength: text.length, nextOffset: next };
      const range = next === null && from === 0 ? 'whole' : `characters ${from}..${from + slice.length} of ${text.length}`;
      return { text: `"${meta.name}" (${range}):\n${slice}`, data };
    } finally {
      releaseFile?.();
      admitted.release();
    }
  },
};

export const READ_TOOLS: readonly ToolDefinition[] = [getBoardTool, renderBoardTool, exportSvgTool, viewAssetTool];
