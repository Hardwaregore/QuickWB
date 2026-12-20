/**
 * The MCP tools that change what is on a board (shared parts: mcp-kit.ts):
 * add_elements, update_elements, move_elements, duplicate_elements,
 * reorder_elements, delete_elements, undo, add_image and render_latex.
 *
 * add_elements is one 'put' per element, update_elements and move_elements
 * one 'set' per element with only the fields named (plus the geometry the
 * live rules require alongside), reorder_elements one 'move' per element,
 * delete_elements one 'del' per element. Each call is one batch, noted in the
 * undo log (mcp-undo.ts) so that undo can take it back.
 *
 * Text is measured and graphs are made by the drawing process in two passes
 * (mcp-prepare.ts): the elements are built once to learn what to ask, then
 * again, against the room as it is by then, with the answers; that second
 * build and the batch are one synchronous step.
 */
import type { BoardAccess } from './access.ts';
import { HttpError } from './http.ts';
import { renderLatex } from './latex.ts';
import {
  buildElements,
  coordinate,
  copyElements,
  defaultStyle,
  GRAPH_SIZE,
  imageElement,
  KINDS,
  MAX_PATH_POINTS,
  planMove,
  planUpdate,
  roundBox,
  SpecError,
  type El,
  type Planned,
} from './mcp-elements.ts';
import {
  ADD_MAX,
  additive,
  apply,
  argsOnly,
  asToolError,
  boardId,
  boardIdOf,
  change,
  changing,
  createdOut,
  DELETE_MAX,
  flag,
  list,
  numberArg,
  openFor,
  output,
  plural,
  pointSchema,
  PX_PER_PT,
  roomElements,
  selected,
  selectionIn,
  spec,
  storeAsset,
  styleProps,
  ToolError,
  type Schema,
  type ToolContext,
  type ToolDefinition,
} from './mcp-kit.ts';
import { pdfPageSize } from './mcp-pdf.ts';
import { Preparation } from './mcp-prepare.ts';
import { ENTRIES_MAX, undoLog } from './mcp-undo.ts';
import { LATEX_MAX_SOURCE_BYTES } from './protocol-ai.ts';
import type { LiveOp } from './protocol-live.ts';
import { RenderFailed, renderService } from './render/service.ts';

/** Largest picture add_image takes (the request itself is bounded by mcp.ts MCP_MAX_BODY). */
export const IMAGE_MAX_BYTES = 10 * 1024 * 1024;
/** A new picture's longest side on the board when no size is given. */
const IMAGE_MAX_SIDE = 1600;

const num0 = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
const boxOfAfter = (el: El) => ({ x: num0(el['x']), y: num0(el['y']), w: num0(el['w']), h: num0(el['h']) });

/** The board's elements by id, as the room has them now. */
const boardMap = (tc: ToolContext, access: BoardAccess): Map<string, El> => new Map(roomElements(tc, access).map((el) => [el['id'] as string, el]));

/** When the drawing process was too busy to measure: better to say so than to place by estimate. */
function notBusy(prep: Preparation): void {
  if (prep.busy) throw new ToolError('The server is busy measuring text. Try again in a moment.');
}

const undoNote = (kept: boolean): string => (kept ? '' : ' (too large to undo)');

// ---------------------------------------------------------------- add_elements

const graphProps: Schema = {
  title: { type: 'string', description: 'graph: its title.' },
  xLabel: { type: 'string', description: 'graph: label of the x axis. Default "x".' },
  yLabel: { type: 'string', description: 'graph: label of the y axis. Default "y".' },
  equations: {
    type: 'array',
    maxItems: 8,
    items: {
      anyOf: [
        { type: 'string' },
        {
          type: 'object',
          properties: {
            equation: { type: 'string' },
            color: { type: 'string', description: 'A colour as for stroke. Default: the app\'s next curve colour.' },
            dashed: { type: 'boolean' },
            label: { type: 'string', description: 'Legend text instead of the equation.' },
            tMin: { type: 'number', description: 'Parametric and polar curves: where t starts (default 0).' },
            tMax: { type: 'number', description: 'Where t ends (default 2 pi).' },
          },
          required: ['equation'],
          additionalProperties: false,
        },
      ],
    },
    description:
      'graph: what to plot, each as a line of the app\'s expression list: "y = sin(x)", "y = a*x^2 + 1", "x = y^2", an implicit curve "x^2 + y^2 = 9", polar "r = 1 + cos(t)", ' +
      'parametric "(cos(t), sin(2t))", or a surface "z = x*y" (which makes the graph 3D). Plain or LaTeX math. A letter that is not x, y, t or a constant becomes a slider.',
  },
  sliders: {
    type: 'array',
    maxItems: 8,
    items: {
      type: 'object',
      properties: { name: { type: 'string' }, value: { type: 'number' }, min: { type: 'number' }, max: { type: 'number' }, step: { type: 'number' } },
      required: ['name'],
      additionalProperties: false,
    },
    description: 'graph: settings for the sliders its equations use (a letter without one gets value 1 in -5..5).',
  },
  window: {
    type: 'object',
    properties: { xMin: { type: 'number' }, xMax: { type: 'number' }, yMin: { type: 'number' }, yMax: { type: 'number' }, zMin: { type: 'number' }, zMax: { type: 'number' } },
    required: ['xMin', 'xMax'],
    additionalProperties: false,
    description: 'graph: the part of the plane shown. Without yMin / yMax the y range is fitted to the curves. Default -10..10 both ways.',
  },
  yawDeg: { type: 'number', description: 'graph (3D): turn about the z axis, degrees.' },
  pitchDeg: { type: 'number', description: 'graph (3D): tilt above the xy plane, degrees.' },
};

const elementSpec: Schema = {
  type: 'object',
  properties: {
    type: {
      type: 'string',
      enum: KINDS,
      description:
        'rect / ellipse / diamond: a shape (x, y, width, height; optional text label, centred). note: a sticky note (x, y; width and height default 200; ' +
        'it grows to fit its text). text: free text whose top-left is x, y (its size follows from the text and fontSize; \\n breaks lines). ' +
        'line / arrow: two points, or three for a curve through the middle one, or connect two elements. path: a freehand stroke through points. ' +
        `highlighter: a translucent wide path. graph: one of the app's interactive function graphs (x, y; width and height default ${GRAPH_SIZE.w} x ${GRAPH_SIZE.h}; equations).`,
    },
    id: { type: 'string', description: 'Your own name for this element, so that a later element in the same call can connect to it. The element gets a real id, returned as id (with this as ref).' },
    x: { type: 'number', description: 'Left edge (shapes, notes, graphs) or left of the first line (text).' },
    y: { type: 'number', description: 'Top edge.' },
    width: { type: 'number', minimum: 0 },
    height: { type: 'number', minimum: 0 },
    text: { type: 'string', description: 'Label of a shape or note, or the text of a text element. $...$ is typeset as a formula by the app (LaTeX); the returned size is the typeset size.' },
    points: {
      type: 'array',
      minItems: 1,
      maxItems: MAX_PATH_POINTS,
      description:
        'line / arrow: [start, end] or [start, through, end]; path / highlighter: the points in order. Each is [x, y]. ' +
        'graph: marked points instead, each { "x": .., "y": .., "label": "..", "color": ".." } in graph coordinates.',
    },
    bend: { type: 'number', description: 'line / arrow: curve it so its middle passes this far from the straight line; positive bends to the right of the direction of travel (as seen on screen).' },
    through: { ...pointSchema, description: 'line / arrow: a point the curve passes through, instead of bend.' },
    connect: {
      type: 'object',
      properties: {
        from: { type: 'string', description: 'An element: the id you gave it earlier in this call, or the id of an element already on the board.' },
        to: { type: 'string' },
      },
      required: ['from', 'to'],
      additionalProperties: false,
      description: 'line / arrow: run from the edge of one element to the edge of another (instead of points).',
    },
    rotation: { type: 'number', description: 'Turn the element about its centre by this many degrees, clockwise. x, y, width and height describe it before turning.' },
    group: { type: 'string', description: 'Elements given the same group name in this call become one group (they select and move together). The id of a group already on the board joins it.' },
    highlighter: { type: 'boolean', description: 'path: draw it as a highlighter.' },
    ...graphProps,
    ...styleProps,
  },
  required: ['type'],
  additionalProperties: false,
};

const addElementsTool: ToolDefinition = {
  name: 'add_elements',
  title: 'Add elements',
  description:
    'Adds shapes, notes, text, lines / arrows, freehand paths and function graphs to a board, on top of what is there, in the order given. People who have the board open see them appear. ' +
    'Coordinates are board units (y grows downwards; at 100% zoom one unit is one screen pixel); get_board\'s bounds tell you where the existing content is. ' +
    'Returns each new element\'s id and its real box: text and formulas are measured the way the app lays them out, so use the returned width and height to place what comes next. ' +
    `textFits: false marks a label too big for its shape. At most ${ADD_MAX} elements per call. undo takes the call back.`,
  inputSchema: {
    type: 'object',
    properties: { board_id: boardId, elements: { type: 'array', items: elementSpec, minItems: 1, maxItems: ADD_MAX } },
    required: ['board_id', 'elements'],
    additionalProperties: false,
  },
  outputSchema: { type: 'object', properties: { created: { type: 'array', items: createdOut } }, required: ['created'] },
  annotations: additive,
  async run(tc, args) {
    argsOnly(args, ['board_id', 'elements']);
    const id = boardIdOf(args);
    const specs = list<unknown>(args['elements'], 'elements', ADD_MAX);
    const prep = new Preparation();
    // First pass: what to measure (and every mistake in the specs).
    const first = await openFor(tc, id, 'edit');
    spec(() => buildElements(specs, boardMap(tc, first), prep.hooks));
    await prep.resolve(tc.signal);
    notBusy(prep);
    const access = await openFor(tc, id, 'edit');
    // From here on synchronous: built against the room's state, applied right after.
    const built = spec(() => buildElements(specs, boardMap(tc, access), prep.hooks));
    const kept = change(tc, access, built.elements.map((el): LiveOp => ({ t: 'put', el })), 'add_elements', `added ${plural(built.created.length, 'element')}`);
    return output(`Added ${plural(built.created.length, 'element')}${undoNote(kept)}.`, { created: built.created });
  },
};

// ---------------------------------------------------------------- update_elements

const updateSpec: Schema = {
  type: 'object',
  properties: {
    id: { type: 'string', description: 'The element\'s id (from get_board or add_elements).' },
    x: { type: 'number', description: 'Move the left edge here.' },
    y: { type: 'number', description: 'Move the top edge here.' },
    width: { type: 'number', minimum: 0, description: 'Resize (not for text: change fontSize). A line or path is scaled.' },
    height: { type: 'number', minimum: 0 },
    rotation: { type: 'number', description: 'Degrees clockwise about the centre: the element\'s rotation becomes this (0 = upright). A line has no rotation of its own: it is turned BY this much.' },
    text: { type: 'string', description: 'New label (shapes, notes) or text (text elements).' },
    points: {
      type: 'array',
      minItems: 1,
      maxItems: MAX_PATH_POINTS,
      description: 'New points of a line (2 or 3) or path, each [x, y] in board units. On a graph: its marked points, each { "x", "y", "label", "color" }.',
    },
    group: { type: ['string', 'null'], description: 'Put the element into this group (a group id, or a new name), or null to take it out of its group.' },
    locked: { type: 'boolean', description: 'Locked elements cannot be selected or moved by people until they unlock them.' },
    ...graphProps,
    ...styleProps,
  },
  required: ['id'],
  additionalProperties: false,
};

const updateElementsTool: ToolDefinition = {
  name: 'update_elements',
  title: 'Change elements',
  description:
    'Changes existing elements: only the fields you name change (move with x / y, resize with width / height, turn with rotation, new text, new points, colours and other style fields, group, ' +
    'and on a graph its title, equations, sliders, window and points; a list replaces the old one). Text and notes re-fit their size to new text, measured as the app lays it out. ' +
    'All changes of one call are applied together, or none when any is invalid. To shift many elements at once use move_elements.',
  inputSchema: {
    type: 'object',
    properties: { board_id: boardId, elements: { type: 'array', items: updateSpec, minItems: 1, maxItems: ADD_MAX } },
    required: ['board_id', 'elements'],
    additionalProperties: false,
  },
  outputSchema: { type: 'object', properties: { updated: { type: 'array', items: createdOut } }, required: ['updated'] },
  annotations: changing,
  async run(tc, args) {
    argsOnly(args, ['board_id', 'elements']);
    const id = boardIdOf(args);
    const changes = list<unknown>(args['elements'], 'elements', ADD_MAX);
    const prep = new Preparation();
    const plan = (access: BoardAccess): Planned[] => {
      const board = boardMap(tc, access);
      const plans: Planned[] = [];
      const seen = new Set<string>();
      changes.forEach((raw, i) => {
        const what = `elements[${i}]`;
        if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new ToolError(`${what} must be an object.`);
        const one = raw as Record<string, unknown>;
        const elId = one['id'];
        if (typeof elId !== 'string') throw new ToolError(`${what}.id is required.`);
        if (seen.has(elId)) throw new ToolError(`${what}: element "${elId.slice(0, 64)}" is named twice; put all its changes in one entry.`);
        seen.add(elId);
        const el = board.get(elId);
        if (!el) throw new ToolError(`${what}: there is no element "${elId.slice(0, 64)}" on this board.`);
        plans.push(spec(() => planUpdate(el, one, what, prep.hooks)));
      });
      return plans;
    };
    plan(await openFor(tc, id, 'edit'));
    await prep.resolve(tc.signal);
    notBusy(prep);
    const access = await openFor(tc, id, 'edit');
    const plans = plan(access);
    const kept = change(
      tc,
      access,
      plans.map((p): LiveOp => (p.unset.length > 0 ? { t: 'set', id: p.id, props: p.props, unset: p.unset } : { t: 'set', id: p.id, props: p.props })),
      'update_elements',
      `changed ${plural(plans.length, 'element')}`,
    );
    const updated = plans.map((p) => ({
      id: p.id,
      type: String(p.after['type']),
      ...roundBox(boxOfAfter(p.after)),
      ...(prep.hooks.fits(p.after) === false ? { textFits: false } : {}),
    }));
    return output(`Changed ${plural(updated.length, 'element')}${undoNote(kept)}.`, { updated });
  },
};

// ---------------------------------------------------------------- move / duplicate / reorder

const movedOut = {
  type: 'object',
  properties: { id: { type: 'string' }, type: { type: 'string' }, x: { type: 'number' }, y: { type: 'number' }, width: { type: 'number' }, height: { type: 'number' } },
  required: ['id', 'type', 'x', 'y', 'width', 'height'],
};
const missingOut = { type: 'array', items: { type: 'string' }, description: 'Ids that are not on the board.' };

const moveElementsTool: ToolDefinition = {
  name: 'move_elements',
  title: 'Move elements',
  description:
    'Shifts elements by dx, dy in one step: the ones named by ids, every element of a group, or both. Everything keeps its shape and its place relative to the others, ' +
    'so a whole drawing moves as one. Returns the new boxes.',
  inputSchema: {
    type: 'object',
    properties: {
      board_id: boardId,
      ...selectionIn,
      dx: { type: 'number', description: 'How far to the right, in board units (negative: left).' },
      dy: { type: 'number', description: 'How far down (negative: up).' },
    },
    required: ['board_id', 'dx', 'dy'],
    additionalProperties: false,
  },
  outputSchema: { type: 'object', properties: { moved: { type: 'array', items: movedOut }, missing: missingOut }, required: ['moved', 'missing'] },
  annotations: changing,
  async run(tc, args) {
    argsOnly(args, ['board_id', 'ids', 'group', 'dx', 'dy']);
    const id = boardIdOf(args);
    const dx = numberArg(args['dx'], 'dx');
    const dy = numberArg(args['dy'], 'dy');
    const access = await openFor(tc, id, 'edit');
    const { chosen, missing } = selected(roomElements(tc, access), args);
    const plans = chosen.map((el) => planMove(el, dx, dy));
    const kept = change(tc, access, plans.map((p): LiveOp => ({ t: 'set', id: p.id, props: p.props })), 'move_elements', `moved ${plural(plans.length, 'element')}`);
    const moved = plans.map((p) => ({ id: p.id, type: String(p.after['type']), ...roundBox(boxOfAfter(p.after)) }));
    const summary = `Moved ${plural(moved.length, 'element')} by ${dx}, ${dy}${missing.length > 0 ? `; ${missing.length} not found` : ''}${undoNote(kept)}.`;
    return output(summary, { moved, missing });
  },
};

const duplicateElementsTool: ToolDefinition = {
  name: 'duplicate_elements',
  title: 'Copy elements',
  description:
    'Copies elements on the same board (ids, a group, or both), the copies shifted by dx, dy and placed on top in the same order. Copies of grouped elements form a new group of their own. ' +
    'Returns each copy\'s id, the id it was copied from, and its box.',
  inputSchema: {
    type: 'object',
    properties: {
      board_id: boardId,
      ...selectionIn,
      dx: { type: 'number', description: 'Offset of the copies to the right, in board units.' },
      dy: { type: 'number', description: 'Offset of the copies downwards.' },
    },
    required: ['board_id', 'dx', 'dy'],
    additionalProperties: false,
  },
  outputSchema: {
    type: 'object',
    properties: {
      created: { type: 'array', items: { ...movedOut, properties: { ...movedOut.properties, from: { type: 'string' }, group: { type: 'string' } }, required: [...movedOut.required, 'from'] } },
      missing: missingOut,
    },
    required: ['created', 'missing'],
  },
  annotations: additive,
  async run(tc, args) {
    argsOnly(args, ['board_id', 'ids', 'group', 'dx', 'dy']);
    const id = boardIdOf(args);
    const dx = numberArg(args['dx'], 'dx');
    const dy = numberArg(args['dy'], 'dy');
    const access = await openFor(tc, id, 'edit');
    const { chosen, missing } = selected(roomElements(tc, access), args, ADD_MAX);
    const copies = copyElements(chosen, dx, dy);
    const kept = change(tc, access, copies.map((el): LiveOp => ({ t: 'put', el })), 'duplicate_elements', `copied ${plural(copies.length, 'element')}`);
    const created = copies.map((el, i) => ({
      id: el['id'] as string,
      from: chosen[i]!['id'] as string,
      type: String(el['type']),
      ...roundBox(boxOfAfter(el)),
      ...(typeof el['group'] === 'string' ? { group: el['group'] } : {}),
    }));
    return output(`Copied ${plural(created.length, 'element')}${missing.length > 0 ? `; ${missing.length} not found` : ''}${undoNote(kept)}.`, { created, missing });
  },
};

const ORDERS = ['front', 'back', 'forward', 'backward', 'above', 'below'] as const;
type Order = (typeof ORDERS)[number];

/** The 'move' operations that take `chosen` (bottom to top) to their new place in `order` (all ids, bottom to top). */
function reorderOps(order: readonly string[], chosen: readonly string[], to: Order, relative: string | null): LiveOp[] {
  const picked = new Set(chosen);
  const rest = order.filter((id) => !picked.has(id));
  /** The id the group goes directly above (null = the very bottom, undefined = the very top). */
  let anchor: string | null | undefined;
  switch (to) {
    case 'front':
      anchor = undefined;
      break;
    case 'back':
      anchor = null;
      break;
    case 'above':
      anchor = relative;
      break;
    case 'below': {
      const at = rest.indexOf(relative!);
      anchor = at > 0 ? rest[at - 1]! : null;
      break;
    }
    case 'forward': {
      // One step up: above the first other element that is over the group's topmost member.
      const top = order.indexOf(chosen[chosen.length - 1]!);
      const next = order.slice(top + 1).find((id) => !picked.has(id));
      anchor = next ?? undefined;
      break;
    }
    case 'backward': {
      // One step down: below the first other element that is under the group's lowest member.
      const bottom = order.indexOf(chosen[0]!);
      const under = order.slice(0, bottom).reverse().find((id) => !picked.has(id));
      if (under === undefined) anchor = null;
      else {
        const at = rest.indexOf(under);
        anchor = at > 0 ? rest[at - 1]! : null;
      }
      break;
    }
  }
  const ops: LiveOp[] = [];
  if (anchor === undefined) {
    // Each to the top, lowest first: they end up on top in their own order.
    for (const id of chosen) ops.push({ t: 'move', id });
    return ops;
  }
  let after: string | null = anchor;
  for (const id of chosen) {
    ops.push({ t: 'move', id, after });
    after = id;
  }
  return ops;
}

const reorderElementsTool: ToolDefinition = {
  name: 'reorder_elements',
  title: 'Change what is in front',
  description:
    'Changes the drawing order (later elements are drawn over earlier ones; get_board lists them bottom to top with z). The elements named by ids and / or group keep their order among themselves and go: ' +
    '"front" (on top of everything), "back" (under everything), "forward" / "backward" (one step past the next element), or "above" / "below" the element relative_to.',
  inputSchema: {
    type: 'object',
    properties: {
      board_id: boardId,
      ...selectionIn,
      to: { type: 'string', enum: ORDERS },
      relative_to: { type: 'string', description: 'For "above" and "below": the id of the element to go directly above or below.' },
    },
    required: ['board_id', 'to'],
    additionalProperties: false,
  },
  outputSchema: {
    type: 'object',
    properties: {
      moved: { type: 'array', items: { type: 'object', properties: { id: { type: 'string' }, z: { type: 'integer' } }, required: ['id', 'z'] }, description: 'The elements and their new place (0 = bottom).' },
      missing: missingOut,
      elementCount: { type: 'integer' },
    },
    required: ['moved', 'missing', 'elementCount'],
  },
  annotations: changing,
  async run(tc, args) {
    argsOnly(args, ['board_id', 'ids', 'group', 'to', 'relative_to']);
    const id = boardIdOf(args);
    const to = args['to'];
    if (typeof to !== 'string' || !(ORDERS as readonly string[]).includes(to)) throw new ToolError(`to must be one of: ${ORDERS.join(', ')}.`);
    const access = await openFor(tc, id, 'edit');
    const els = roomElements(tc, access);
    const order = els.map((el) => el['id'] as string);
    const { chosen, missing } = selected(els, args);
    const ids = chosen.map((el) => el['id'] as string);
    let relative: string | null = null;
    if (to === 'above' || to === 'below') {
      const given = args['relative_to'];
      if (typeof given !== 'string') throw new ToolError(`relative_to is required with "${to}": the id of the element to go ${to}.`);
      if (!order.includes(given)) throw new ToolError(`relative_to: there is no element "${given.slice(0, 64)}" on this board.`);
      if (ids.includes(given)) throw new ToolError('relative_to must not be one of the elements being moved.');
      relative = given;
    } else if (args['relative_to'] !== undefined) throw new ToolError('relative_to goes with "above" and "below" only.');
    const kept = ids.length === 0 ? true : change(tc, access, reorderOps(order, ids, to as Order, relative), 'reorder_elements', `reordered ${plural(ids.length, 'element')}`);
    const after = roomElements(tc, access).map((el) => el['id'] as string);
    const moved = ids.map((elId) => ({ id: elId, z: after.indexOf(elId) }));
    return output(`Reordered ${plural(moved.length, 'element')}${missing.length > 0 ? `; ${missing.length} not found` : ''}${undoNote(kept)}.`, { moved, missing, elementCount: after.length });
  },
};

// ---------------------------------------------------------------- delete / undo

const deleteElementsTool: ToolDefinition = {
  name: 'delete_elements',
  title: 'Delete elements',
  description:
    `Removes elements from a board: those named by ids, every element of a group, or both. Ids that are not on the board are reported in missing. At most ${DELETE_MAX} per call. ` +
    'undo brings them back.',
  inputSchema: {
    type: 'object',
    properties: { board_id: boardId, ...selectionIn },
    required: ['board_id'],
    additionalProperties: false,
  },
  outputSchema: {
    type: 'object',
    properties: { deleted: { type: 'array', items: { type: 'string' } }, missing: { type: 'array', items: { type: 'string' } } },
    required: ['deleted', 'missing'],
  },
  annotations: changing,
  async run(tc, args) {
    argsOnly(args, ['board_id', 'ids', 'group']);
    const id = boardIdOf(args);
    // Checked before the board is opened: a call that names nothing is a mistake whatever the board.
    if (args['ids'] !== undefined) {
      const ids = list<unknown>(args['ids'], 'ids', DELETE_MAX);
      if (!ids.every((v): v is string => typeof v === 'string')) throw new ToolError('ids must be a list of element ids.');
    }
    const access = await openFor(tc, id, 'edit');
    const { chosen, missing } = selected(roomElements(tc, access), args);
    const deleted = chosen.map((el) => el['id'] as string);
    const kept = change(tc, access, deleted.map((v): LiveOp => ({ t: 'del', id: v })), 'delete_elements', `deleted ${plural(deleted.length, 'element')}`);
    const summary = `Deleted ${plural(deleted.length, 'element')}${missing.length > 0 ? `; ${missing.length} not found` : ''}${undoNote(kept)}.`;
    return output(summary, { deleted, missing });
  },
};

const changeOut = {
  type: 'object',
  properties: { tool: { type: 'string' }, summary: { type: 'string' }, at: { type: 'string', description: 'ISO 8601.' } },
  required: ['tool', 'summary', 'at'],
};

const undoTool: ToolDefinition = {
  name: 'undo',
  title: 'Undo',
  description:
    'Takes back your own latest changes to a board, newest first: what you added is removed, what you deleted comes back in its place, what you changed, moved or reordered returns to how it was. ' +
    `steps is how many tool calls to take back (default 1). Only changes made with this access token are undone, kept for a day and for the last ${ENTRIES_MAX} calls, ` +
    'and not across a server restart. list: true only shows what could be undone. An undo cannot itself be undone.',
  inputSchema: {
    type: 'object',
    properties: {
      board_id: boardId,
      steps: { type: 'integer', minimum: 1, maximum: ENTRIES_MAX, description: 'How many of your changes to take back. Default 1.' },
      list: { type: 'boolean', description: 'Change nothing: only list what can be undone, newest first.' },
    },
    required: ['board_id'],
    additionalProperties: false,
  },
  outputSchema: {
    type: 'object',
    properties: {
      undone: { type: 'array', items: changeOut, description: 'What was taken back, newest first.' },
      available: { type: 'array', items: changeOut, description: 'What can still be undone, newest first.' },
    },
    required: ['undone', 'available'],
  },
  annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
  async run(tc, args) {
    argsOnly(args, ['board_id', 'steps', 'list']);
    const id = boardIdOf(args);
    const steps = args['steps'] ?? 1;
    if (!Number.isSafeInteger(steps) || (steps as number) < 1 || (steps as number) > ENTRIES_MAX) throw new ToolError(`steps must be a whole number from 1 to ${ENTRIES_MAX}.`);
    const only = flag(args['list'], 'list', false);
    const access = await openFor(tc, id, 'edit');
    const log = undoLog(tc.ctx);
    const now = tc.ctx.now();
    const said = (e: { tool: string; summary: string; at: number }) => ({ tool: e.tool, summary: e.summary, at: new Date(e.at).toISOString() });
    const undone: ReturnType<typeof said>[] = [];
    if (!only) {
      const ops: LiveOp[] = [];
      for (let i = 0; i < (steps as number); i++) {
        const entry = log.pop(id, tc.tokenId, now);
        if (!entry) break;
        ops.push(...entry.ops);
        undone.push(said(entry));
      }
      if (undone.length === 0) throw new ToolError('There is nothing to undo: no change of yours on this board is kept (changes are kept for a day, and not across a server restart).');
      apply(tc, access, ops);
    }
    const available = log.list(id, tc.tokenId, now).map(said);
    const summary = only ? `${plural(available.length, 'change')} can be undone.` : `Took back ${plural(undone.length, 'change')}; ${available.length} more can be undone.`;
    return output(summary, { undone, available });
  },
};

// ---------------------------------------------------------------- add_image

const IMAGE_MIMES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif', 'image/svg+xml', 'application/pdf'] as const;
const EXTENSIONS: Readonly<Record<string, string>> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'image/svg+xml': 'svg',
  'application/pdf': 'pdf',
};

/** What the bytes are, from their first bytes; '' when they are none of the kinds add_image takes. */
function sniffMime(b: Buffer): string {
  if (b.length >= 5 && b.subarray(0, 5).toString('latin1') === '%PDF-') return 'application/pdf';
  if (b.length >= 8 && b[0] === 0x89 && b.subarray(1, 4).toString('latin1') === 'PNG') return 'image/png';
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (b.length >= 6 && b.subarray(0, 4).toString('latin1') === 'GIF8') return 'image/gif';
  if (b.length >= 12 && b.subarray(0, 4).toString('latin1') === 'RIFF' && b.subarray(8, 12).toString('latin1') === 'WEBP') return 'image/webp';
  if (/<svg[\s>]/i.test(b.subarray(0, 4096).toString('utf8'))) return 'image/svg+xml';
  return '';
}

/** The size an SVG asks for: width / height, else its viewBox; null when it says neither. */
function svgSize(source: string): { width: number; height: number } | null {
  const root = /<svg\b[^>]*>/i.exec(source)?.[0];
  if (!root) return null;
  const attr = (name: string): number => {
    const m = new RegExp(`\\s${name}\\s*=\\s*["']\\s*([0-9.]+)(?:px)?\\s*["']`, 'i').exec(root);
    return m ? Number(m[1]) : Number.NaN;
  };
  const w = attr('width');
  const h = attr('height');
  if (w > 0 && h > 0) return { width: w, height: h };
  const box = /\sviewBox\s*=\s*["']\s*[-0-9.]+[\s,]+[-0-9.]+[\s,]+([0-9.]+)[\s,]+([0-9.]+)\s*["']/i.exec(root);
  const bw = box ? Number(box[1]) : Number.NaN;
  const bh = box ? Number(box[2]) : Number.NaN;
  return bw > 0 && bh > 0 ? { width: bw, height: bh } : null;
}

const addImageTool: ToolDefinition = {
  name: 'add_image',
  title: 'Add a picture',
  description:
    'Puts a picture on the board, its top-left at x, y. Give it either as svg (the text of an SVG document: the easy way to draw an illustration or diagram yourself) ' +
    'or as data (the file\'s bytes in base64: PNG, JPEG, WebP, GIF, SVG or PDF). Without width the picture keeps its natural size (1 px = 1 board unit; a PDF page 1 pt = 4/3 units), ' +
    `at most ${IMAGE_MAX_SIDE} units on its longer side; the height follows the aspect ratio unless you give one. A PDF shows the page you name (default 1). ` +
    `At most ${IMAGE_MAX_BYTES / 1024 / 1024} MB. SVG is shown without scripts or outside references. render_board shows the result.`,
  inputSchema: {
    type: 'object',
    properties: {
      board_id: boardId,
      svg: { type: 'string', minLength: 1, description: 'An SVG document as text (starting with <svg ...>). Give this or data.' },
      data: { type: 'string', minLength: 1, description: 'The picture file in base64. Give this or svg.' },
      name: { type: 'string', maxLength: 200, description: 'A file name to show for it, for example "diagram.svg".' },
      x: { type: 'number', description: 'Left edge on the board.' },
      y: { type: 'number', description: 'Top edge on the board.' },
      width: { type: 'number', exclusiveMinimum: 0, description: 'Width on the board in board units (optional).' },
      height: { type: 'number', exclusiveMinimum: 0, description: 'Height on the board (optional; default: from the aspect ratio).' },
      page: { type: 'integer', minimum: 1, description: 'PDF only: which page to show. Default 1.' },
      rotation: { type: 'number', description: 'Degrees clockwise about the centre.' },
    },
    required: ['board_id', 'x', 'y'],
    additionalProperties: false,
  },
  outputSchema: {
    type: 'object',
    properties: {
      ...createdOut.properties,
      assetId: { type: 'string' },
      mime: { type: 'string' },
      naturalWidth: { type: 'number' },
      naturalHeight: { type: 'number' },
      pages: { type: 'integer', description: 'PDF: how many pages the file has.' },
    },
    required: ['id', 'type', 'x', 'y', 'width', 'height', 'assetId', 'mime', 'naturalWidth', 'naturalHeight'],
  },
  annotations: additive,
  async run(tc, args) {
    argsOnly(args, ['board_id', 'svg', 'data', 'name', 'x', 'y', 'width', 'height', 'page', 'rotation']);
    const id = boardIdOf(args);
    const x = numberArg(args['x'], 'x');
    const y = numberArg(args['y'], 'y');
    const positive = (key: 'width' | 'height'): number | null => {
      if (args[key] === undefined) return null;
      const v = numberArg(args[key], key);
      if (!(v > 0)) throw new ToolError(`${key} must be above 0.`);
      return v;
    };
    const givenW = positive('width');
    const givenH = positive('height');
    const rotation = args['rotation'] === undefined ? 0 : (numberArg(args['rotation'], 'rotation') * Math.PI) / 180;
    if ((args['svg'] === undefined) === (args['data'] === undefined)) throw new ToolError('Give the picture as svg (SVG text) or as data (base64), one of the two.');
    let bytes: Buffer;
    if (args['svg'] !== undefined) {
      if (typeof args['svg'] !== 'string' || !/<svg[\s>]/i.test(args['svg'])) throw new ToolError('svg must be the text of an SVG document: it has no <svg> element.');
      bytes = Buffer.from(args['svg'], 'utf8');
    } else {
      const data = args['data'];
      if (typeof data !== 'string' || !/^[A-Za-z0-9+/\s_-]*={0,2}\s*$/.test(data)) throw new ToolError('data must be the file in base64.');
      bytes = Buffer.from(data.replace(/^data:[^,]*,/, ''), 'base64');
    }
    if (bytes.length === 0) throw new ToolError('The picture is empty.');
    if (bytes.length > IMAGE_MAX_BYTES) throw new ToolError(`The picture is larger than ${IMAGE_MAX_BYTES / 1024 / 1024} MB.`);
    const mime = sniffMime(bytes);
    if (mime === '') throw new ToolError(`This is not a picture this tool takes. It takes ${IMAGE_MIMES.join(', ')}.`);
    const isPdf = mime === 'application/pdf';
    let page: number | undefined;
    if (args['page'] !== undefined) {
      if (!isPdf) throw new ToolError('page is for PDF files only.');
      if (!Number.isSafeInteger(args['page']) || (args['page'] as number) < 1) throw new ToolError('page must be a whole number of at least 1.');
      page = args['page'] as number;
    } else if (isPdf) page = 1;
    const rawName = args['name'];
    if (rawName !== undefined && (typeof rawName !== 'string' || rawName.length > 200 || /[\u0000-\u001f\u007f]/.test(rawName))) {
      throw new ToolError('name must be a file name of at most 200 characters on one line.');
    }
    const name = typeof rawName === 'string' && rawName.trim() !== '' ? rawName.trim() : `picture.${EXTENSIONS[mime] ?? 'bin'}`;
    await openFor(tc, id, 'edit');

    // The natural size: from the drawing process (it reads the file as the app will), else from the file itself.
    let natural: { width: number; height: number } | null = null;
    let pages: number | undefined;
    try {
      const found = await renderService.asset({ mime, bytes, maxSide: 0, ...(page === undefined ? {} : { page }) }, tc.signal);
      const k = isPdf ? PX_PER_PT : 1;
      natural = { width: found.width * k, height: found.height * k };
      pages = found.pages;
    } catch (err) {
      const reason = err instanceof Error ? err.message : '';
      // The file itself is the problem (damaged, no such page): say so. Otherwise measure without the process.
      if (err instanceof RenderFailed) throw new ToolError(reason || 'The picture cannot be read.');
      if (mime === 'image/svg+xml') natural = svgSize(bytes.toString('utf8'));
      else if (isPdf) {
        const size = pdfPageSize(bytes);
        natural = size ? { width: size.width * PX_PER_PT, height: size.height * PX_PER_PT } : null;
      }
    }
    if (!natural && (givenW === null || givenH === null)) {
      throw new ToolError('The size of this picture cannot be worked out here: give width and height.');
    }
    const ratio = natural ? natural.height / natural.width : givenH! / givenW!;
    let w: number;
    let h: number;
    if (givenW !== null) {
      w = givenW;
      h = givenH ?? w * ratio;
    } else if (givenH !== null) {
      h = givenH;
      w = h / ratio;
    } else {
      const k = Math.min(1, IMAGE_MAX_SIDE / Math.max(natural!.width, natural!.height));
      w = natural!.width * k;
      h = natural!.height * k;
    }
    const assetId = storeAsset(tc, id, bytes, name, mime);
    // Storing may have waited on the disk: everything is checked again.
    const access = await openFor(tc, id, 'edit');
    const base = imageElement(assetId, { x, y, w, h }, { ...defaultStyle(), opacity: 1 }, page);
    const el = rotation ? { ...base, rotation } : base;
    const kept = change(tc, access, [{ t: 'put', el }], 'add_image', `added the picture "${name.slice(0, 60)}"`);
    const data = {
      id: el['id'] as string,
      type: 'image',
      ...roundBox({ x, y, w, h }),
      assetId,
      mime,
      naturalWidth: Math.round((natural?.width ?? w) * 100) / 100,
      naturalHeight: Math.round((natural?.height ?? h) * 100) / 100,
      ...(pages === undefined ? {} : { pages }),
    };
    return output(`Placed the picture (${Math.round(w)} x ${Math.round(h)}) at ${Math.round(x)}, ${Math.round(y)}${undoNote(kept)}.`, data);
  },
};

// ---------------------------------------------------------------- render_latex

const renderLatexTool: ToolDefinition = {
  name: 'render_latex',
  title: 'Draw a LaTeX figure',
  description:
    'Compiles a TikZ / pgfplots figure with the server\'s pdflatex and places it on the board as an image, its top-left at x, y. ' +
    'source is the BODY of a document only (for example \\begin{tikzpicture} ... \\end{tikzpicture}); the preamble is fixed and already loads amsmath, amssymb, tikz and pgfplots ' +
    '(compat 1.18); \\usetikzlibrary{...} and \\usepgfplotslibrary{...} lines may load common libraries. Plain ASCII only; file, shell and catcode commands are refused. ' +
    'Without width the figure keeps its natural size (1 pt = 4/3 board units); the height always follows the figure\'s aspect ratio. ' +
    'A compile error comes back as a tool error with TeX\'s message. For a plot of functions that people can pan and edit, add a graph with add_elements instead; ' +
    'for formulas in text, write $...$ in a text element.',
  inputSchema: {
    type: 'object',
    properties: {
      board_id: boardId,
      source: { type: 'string', minLength: 1, maxLength: LATEX_MAX_SOURCE_BYTES, description: 'The figure: a document body.' },
      x: { type: 'number', description: 'Left edge on the board.' },
      y: { type: 'number', description: 'Top edge on the board.' },
      width: { type: 'number', exclusiveMinimum: 0, description: 'Width on the board in board units (optional).' },
    },
    required: ['board_id', 'source', 'x', 'y'],
    additionalProperties: false,
  },
  outputSchema: {
    type: 'object',
    properties: { ...createdOut.properties, assetId: { type: 'string' }, pageWidthPt: { type: 'number' }, pageHeightPt: { type: 'number' } },
    required: ['id', 'type', 'x', 'y', 'width', 'height', 'assetId', 'pageWidthPt', 'pageHeightPt'],
  },
  annotations: additive,
  async run(tc, args) {
    argsOnly(args, ['board_id', 'source', 'x', 'y', 'width']);
    const id = boardIdOf(args);
    const source = args['source'];
    if (typeof source !== 'string' || source.trim() === '') throw new ToolError('source is required: the body of a LaTeX document.');
    let x: number;
    let y: number;
    let width: number | null = null;
    try {
      x = coordinate(args['x'], 'x');
      y = coordinate(args['y'], 'y');
      if (args['width'] !== undefined) {
        width = coordinate(args['width'], 'width');
        if (!(width > 0)) throw new SpecError('width must be a number above 0.');
      }
    } catch (err) {
      if (err instanceof SpecError) throw new ToolError(err.message);
      throw err;
    }
    const { ctx, user } = tc;
    await openFor(tc, id, 'edit');
    if (!ctx.features.latex) throw new ToolError('This server cannot compile LaTeX figures (pdflatex is not available).');
    let pdf: Buffer;
    try {
      // The route \input's the body from a file whose last line break TeX reads as a space beside the
      // figure (a few points of blank on the right): a closing comment swallows it.
      const body = source.trimEnd();
      pdf = await renderLatex(ctx, user.userId, body.endsWith('\\') ? body : `${body}%`, tc.signal);
    } catch (err) {
      if (err instanceof HttpError && err.code === 'latex_error') throw new ToolError(`The figure did not compile: ${err.message}`);
      asToolError(err, id);
    }
    const page = pdfPageSize(pdf);
    if (!page) throw new ToolError('The compiled figure has no page.');
    const assetId = storeAsset(tc, id, pdf, 'LaTeX figure.pdf', 'application/pdf');
    // The compile took a while: everything is checked again.
    const access = await openFor(tc, id, 'edit');
    const w = width ?? page.width * PX_PER_PT;
    const h = (w * page.height) / page.width;
    // Paper: opaque whatever the drawing opacity is (solve/layout.ts buildFigure).
    const el = imageElement(assetId, { x, y, w, h }, { ...defaultStyle(), opacity: 1 }, 1);
    const kept = change(tc, access, [{ t: 'put', el }], 'render_latex', 'placed a LaTeX figure');
    const data = { id: el['id'] as string, type: 'image', ...roundBox({ x, y, w, h }), assetId, pageWidthPt: page.width, pageHeightPt: page.height };
    return output(`Placed the figure (${Math.round(w)} x ${Math.round(h)}) at ${Math.round(x)}, ${Math.round(y)}${undoNote(kept)}.`, data);
  },
};

export const DRAW_TOOLS: readonly ToolDefinition[] = [
  addElementsTool,
  updateElementsTool,
  moveElementsTool,
  duplicateElementsTool,
  reorderElementsTool,
  deleteElementsTool,
  undoTool,
  addImageTool,
  renderLatexTool,
];
