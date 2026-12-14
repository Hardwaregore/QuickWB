# QuickWB

A simple, minimalistic whiteboard and notes app that runs in the browser. The
board is infinite in both directions and in zoom (from 1e-12 to 1e12), and
your boards stay on your machine: there is no server and no account. The one exception is the
optional [Solve tool](#solve-tool), which sends the area you highlight to the Claude API.

## Features

- Pen, highlighter and eraser. The eraser removes drawn content (strokes, shapes, text, notes); it
  never removes uploaded images, PDF pages or file cards (select them and press Delete) and skips
  locked elements
- Rectangles, ellipses, diamonds, lines and arrows (arrowheads, dashed / dotted strokes, curved lines)
- Free text, shape labels and sticky notes
- Select, move, resize, rotate, duplicate, copy / paste, z-order, undo / redo
- Lock elements (context menu, style panel or Mod+Shift+L) so they stay put: to annotate an uploaded
  image or PDF page, lock it, then draw on top. Right-click (or long-press) a locked element to unlock it,
  or use "Unlock all" in the main menu (also in the context menu, e.g. opened with Shift+F10)
- Style panel: stroke and fill colours, stroke width, font size / family / alignment, opacity
- Insert images (PNG, JPEG, GIF, WebP, SVG, ...), PDFs (pages become images), text files and any other file
  (kept as a downloadable attachment card), through the toolbar, drag and drop, or paste. Text files
  are read as UTF-8, UTF-16 (with a byte-order mark) or Latin / Windows-1252; text in other legacy
  encodings is kept as an attachment card so no bytes are lost. A multi-item import is framed on screen
- Infinite zoom and pan: mouse wheel, Ctrl / Cmd + wheel, trackpad and touch pinch, Space + drag,
  middle-button drag
- Export to PNG or PDF: pick an area with a crop frame or use auto crop, at 1x / 2x / 4x,
  with or without the background. 1x is the zoom you were at; leaving export mode restores your view
- Solve tool: draw, write or type a question (an equation, a maths or physics problem, a sketch with
  labels), pick Solve (S) and drag a highlight over it. The answer is drawn next to the question as
  ordinary board elements you can move, edit or delete: the result, a worked solution, and graphs and
  labelled diagrams where they help. An equation such as `y = x^2 - 4` is graphed. One undo removes the
  whole answer. Also works on a selection (right-click, "Solve selection"). Needs your own Claude API
  key, see [Solve tool](#solve-tool)
- Light and dark theme
- Autosave in the browser (IndexedDB), plus save / open of `.qwb` board files. There is one saved
  board per browser profile and only one tab autosaves it at a time: a second tab shows a notice and
  does not save until the first tab is closed (use Save to file to keep its changes)
- Works with mouse, pen and touch; adapts to phone screens

## Running

Requires Node.js 22.13+ (22.x), 24.x, or 26 and newer (see `engines` in `package.json`; Vite 8,
Vitest 5 and pdfjs-dist 6 set these limits, and Vitest does not support Node 23 or 25).

```sh
npm install
npm run dev        # development server at http://localhost:5173
npm run build      # type-check and production build into dist/
npm run preview    # serve the production build
npm test           # unit tests (Vitest)
npm run e2e        # end-to-end tests (Playwright + Chromium, starts its own dev server)
```

`npm run e2e` needs the Playwright Chromium browser (`npx playwright install chromium`).
Pass a substring to run a subset, e.g. `npm run e2e -- export`. Failure screenshots go to
`e2e/out/`.

The production build uses relative paths, so `dist/` can be served from any directory.

## Keyboard shortcuts

Press `?` in the app (or open the menu, Keyboard shortcuts) for the full list. The most used:

| Keys | Action |
| --- | --- |
| V H P M E | Select, pan, pen, highlighter, eraser |
| R O D A L | Rectangle, ellipse, diamond, arrow, line |
| T N I | Text, sticky note, insert file |
| S | Solve: drag over a question to have it answered |
| Q | Keep the current tool active (also in the toolbar and menu) |
| Mod+Z / Mod+Shift+Z | Undo / redo |
| Mod+C / Mod+X / Mod+V / Mod+D | Copy, cut, paste, duplicate |
| Mod+Shift+L | Lock the selection (right-click or long-press a locked element, then Unlock; or Menu > Unlock all) |
| Delete / Backspace | Delete the selection |
| Arrow keys | Nudge the selection (10 px with Shift) |
| Enter / Esc | Edit the selected text / finish editing |
| Mod+= / Mod+- / Mod+0 / Shift+1 | Zoom in, out, to 100%, to fit |
| Space + drag | Pan |
| Mod+S / Mod+O / Mod+E | Save board, open board, export |

Mod is Cmd on macOS and Ctrl elsewhere.

## Solve tool

Solve reads a question off the board and draws the answer beside it. It is made for maths and
physics, but it will try whatever you highlight.

1. Draw, write or type the question. Diagrams and labels count: they are read along with the rest.
2. Pick Solve in the toolbar (or press `S`) and drag over the question. Everything visible inside the
   highlight is sent, including locked images and PDF pages, so you can solve a problem straight off
   a worksheet. Alternatively select the elements and choose "Solve selection" in the context menu.
3. The highlight stays while the answer is worked out (the chip under the toolbar shows progress and
   a Cancel button), and you can keep drawing meanwhile. The answer then appears in free space next
   to the question: the restated problem, the result, the steps, and any graphs and diagrams.

**Setup.** Solve uses the Claude API with your own key. Create one in the
[Claude Console](https://platform.claude.com/settings/keys); the first solve asks for it, and
Menu > Solve settings changes or removes it later. The same dialog picks the model: Claude Opus 5.5
(default), Fable 5.2 (most capable, slower), Sonnet 5.5 or Haiku 5.5 (faster). The key and the model
are stored in this browser's localStorage only, never in the autosaved board or in a `.qwb` file.
Requests are billed to your API account.

**Privacy.** Nothing leaves your machine until you use Solve. Each solve sends one request from your
browser straight to Anthropic's API (`api.anthropic.com`), authenticated with your key: a picture of
the highlighted area (drawn on a light background, at most 1568 px on its longer side) and the text
of the typed elements that touch it. The rest of the board is not sent, and there is no QuickWB server in
between.

**Limits.**

- It needs a network connection; everything else in the app works offline.
- Answers are AI-generated and can be wrong, including the reading of your handwriting. Check them.
- Graphs are drawn by QuickWB from expressions in the answer: `y = f(x)`, `x = f(y)`, parametric,
  polar and implicit (`x^2 + y^2 = 25`) curves built from the usual functions and constants. A curve
  that cannot be parsed is skipped and named in a notice. Each axis is scaled to fill the plot, so
  shapes are true to scale only when the answer chose a window to match.
- An answer holds at most 4 graphs and 3 diagrams, and one question is solved at a time.
- Strokes in very light colours (made for the dark theme) are faint in the picture that is sent.

## File format

A `.qwb` file is JSON: `{ "app": "quickwb", "version": 1, "document": { "elements": [...], "camera": {...} },
"assets": [ { "id", "name", "mime", "data" }, ... ] }`, with images and attachments embedded as base64. Files are validated on load;
unknown or malformed data is dropped rather than trusted.

## Project structure

- `src/core/` data model (`types.ts`), store with undo history, element geometry, camera math, serialization
- `src/render/` canvas renderer and board (grid, selection, overlays), image cache, clipping for extreme zooms
- `src/tools/` pointer, wheel and touch input, and the tool gestures (select, draw, crop, solve)
- `src/ui/` toolbar, menu, style panel, zoom controls, text editor, export bar, dialogs, shortcuts,
  solve chip and settings
- `src/solve/` the Solve tool: region capture, the Claude API request (official `@anthropic-ai/sdk`, loaded
  on first use) with its prompt and answer schema, the expression compiler and curve sampler for graphs,
  and the layout that turns an answer into board elements
- `src/io/` import, clipboard, PNG / PDF export, `.qwb` files, autosave
- `tests/` unit tests (Vitest, Node environment)
- `e2e/` end-to-end suite (`run.mjs`)

## Browser support

Built for current Chrome, Edge, Firefox and Safari on desktop and mobile, but tested in Chromium
only (the end-to-end suite runs in Chromium). Autosave needs IndexedDB; in private windows where it
is unavailable the app keeps working without it. Single-tab autosave uses Web Locks; without them
every tab saves.

## Known limitations

- Precision at extreme magnification: shapes, strokes and raster images stay exact at any zoom, but
  text glyphs and SVG images are drawn through the canvas transform, so once a single glyph or SVG is
  magnified beyond roughly 10 million screen pixels its edges move in coarse steps and fine SVG
  detail may be lost.
- Exports are capped at 16384 px per side and 64 megapixels; larger ones are scaled down to fit
  (the export bar then shows "max size").
- A selected line shorter than about 48 screen pixels has no bend handle (pressing its middle moves
  it); zoom in to bend it.
- SVG images are drawn without their `<foreignObject>` content (HTML inside SVG, also in SVGs nested
  as data: URLs), which browsers would otherwise refuse to export.
