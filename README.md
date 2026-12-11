# QuickWB

A simple, minimalistic whiteboard and notes app that runs in the browser. The
board is infinite in both directions and in zoom (from 1e-12 to 1e12), and
everything stays on your machine.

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

## File format

A `.qwb` file is JSON: `{ "app": "quickwb", "version": 1, "document": { "elements": [...], "camera": {...} },
"assets": [ { "id", "name", "mime", "data" }, ... ] }`, with images and attachments embedded as base64. Files are validated on load;
unknown or malformed data is dropped rather than trusted.

## Project structure

- `src/core/` data model (`types.ts`), store with undo history, element geometry, camera math, serialization
- `src/render/` canvas renderer and board (grid, selection, overlays), image cache, clipping for extreme zooms
- `src/tools/` pointer, wheel and touch input, and the tool gestures (select, draw, crop)
- `src/ui/` toolbar, menu, style panel, zoom controls, text editor, export bar, dialogs, shortcuts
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
