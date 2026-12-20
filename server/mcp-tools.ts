/**
 * The MCP tools (names: protocol-mcp.ts MCP_TOOLS) in the order tools/list
 * gives them, what each kind of access token may call, and the instructions
 * the server gives a client. The transport is mcp.ts; what the tools share is
 * mcp-kit.ts; the tools themselves:
 *
 *   mcp-tools-boards.ts  list_boards, create_board, rename_board, delete_board, share_board
 *   mcp-tools-read.ts    get_board, render_board, export_svg, view_asset
 *   mcp-tools-draw.ts    add_elements, update_elements, move_elements, duplicate_elements,
 *                        reorder_elements, delete_elements, undo, add_image, render_latex
 *
 * A 'read' token gets a tool error from every tool outside MCP_READ_TOOLS
 * (render_latex and add_image included: they store a file and place it). The
 * tools of MCP_FULL_TOOLS, which delete a board for good and decide who can
 * open it, answer only a token made with full access.
 */
import { mayManage, mayWrite, type ToolDefinition } from './mcp-kit.ts';
import { BOARD_TOOLS } from './mcp-tools-boards.ts';
import { DRAW_TOOLS } from './mcp-tools-draw.ts';
import { READ_TOOLS } from './mcp-tools-read.ts';
import { MCP_FULL_TOOLS, MCP_READ_TOOLS, MCP_TOOLS } from './protocol-mcp.ts';

export { ADD_MAX, DELETE_MAX, GET_DEFAULT_LIMIT, GET_MAX_LIMIT, ToolError, type ToolContext, type ToolDefinition, type ToolImage, type ToolOutput } from './mcp-kit.ts';
export { IMAGE_MAX_BYTES } from './mcp-tools-draw.ts';
export { RENDER_DEFAULT_SIDE, RENDER_MAX_SIDE, SVG_MAX_BYTES } from './mcp-tools-read.ts';

/** The one place a token's scope is checked: before the tool sees its arguments. */
function guarded(tool: ToolDefinition): ToolDefinition {
  if (MCP_READ_TOOLS.includes(tool.name)) return tool;
  const full = MCP_FULL_TOOLS.includes(tool.name);
  return {
    ...tool,
    run: (tc, args) => {
      if (full) mayManage(tc.user);
      else mayWrite(tc.user);
      return tool.run(tc, args);
    },
  };
}

const ALL: readonly ToolDefinition[] = [...BOARD_TOOLS, ...READ_TOOLS, ...DRAW_TOOLS];

/** In the order of MCP_TOOLS; a name there without a tool (or the reverse) stops the server at start. */
export const TOOLS: readonly ToolDefinition[] = MCP_TOOLS.map((name) => {
  const tool = ALL.find((t) => t.name === name);
  if (!tool) throw new Error(`MCP_TOOLS names "${name}", which no tool implements.`);
  return guarded(tool);
});
if (ALL.length !== MCP_TOOLS.length) throw new Error('A tool is missing from MCP_TOOLS.');

export const SERVER_INSTRUCTIONS = [
  'QuickWB is an infinite whiteboard. These tools read and draw on the boards of the user whose access token you use; people who have a board open see your changes appear live.',
  'Coordinates: board units, x grows to the right and y grows DOWNWARDS; an element\'s box is its top-left corner (x, y) plus width and height. At 100% zoom one unit is one screen pixel, and default text is 24 units tall, so a readable diagram uses boxes of roughly 120-300 units with 40-80 units between them.',
  'Typical flow: list_boards (or create_board) -> get_board to see what is there and where (bounds; filter by area, text, types or group on a large board) -> add_elements, placing new content beside the existing bounds rather than on top of it, giving elements your own ids so arrows can connect them in the same call -> render_board to LOOK at the result -> fix with update_elements / move_elements / delete_elements by the ids returned. undo takes back your own last changes.',
  'Sizes are real: the width and height that add_elements, update_elements and get_board return for text, notes and formulas ($...$, LaTeX) are what the app lays out, so place the next thing from the returned box, not from a guess. textFits: false means a label spills out of its shape. Check anything with formulas or tight spacing with render_board before you say it is done.',
  'Elements are drawn in order, later ones on top (reorder_elements changes it). move_elements and duplicate_elements shift or copy many elements or a whole group in one step. A graph element (add_elements type "graph") is the app\'s interactive function plot; render_latex places a compiled TikZ / pgfplots figure as a static image; add_image places a picture you supply (SVG text is the easy way to draw one); view_asset opens a picture, PDF or text file that is on the board.',
  'A token made read-only can use the reading tools only. delete_board and share_board need a token made with full access, and are for when the person asked for exactly that.',
].join('\n\n');
