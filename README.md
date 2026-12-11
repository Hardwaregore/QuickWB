# QuickWB

A simple, minimalistic whiteboard and notes app that runs in the browser. The
board is infinite in both directions and in zoom (from 1e-12 to 1e12), and
everything stays on your machine.

## Features

- Pen, highlighter and eraser
- Rectangles, ellipses, diamonds, lines and arrows (arrowheads, dashed / dotted strokes, curved lines)
- Free text, shape labels and sticky notes
- Select, move, resize, rotate, duplicate, copy / paste, z-order, undo / redo
- Style panel: stroke and fill colours, stroke width, font size / family / alignment, opacity
- Insert images (PNG, JPEG, GIF, WebP, SVG, ...), PDFs (pages become images), text files and any other file
  (kept as a downloadable attachment card), through the toolbar, drag and drop, or paste
- Infinite zoom and pan: mouse wheel, Ctrl / Cmd + wheel, trackpad and touch pinch, Space + drag
- Export to PNG or PDF: pick an area with a crop frame or use auto crop, at 1x / 2x / 4x,
  with or without the background
- Light and dark theme
- Autosave in the browser (IndexedDB), plus save / open of `.qwb` board files
- Works with mouse, pen and touch; adapts to phone screens

## Running

Requires Node.js 20 or newer.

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
| Q | Keep the current tool active |
| Mod+Z / Mod+Shift+Z | Undo / redo |
| Mod+C / Mod+X / Mod+V / Mod+D | Copy, cut, paste, duplicate |
| Delete | Delete the selection |
| Enter / Esc | Edit the selected text / finish editing |
| Mod+= / Mod+- / Mod+0 / Shift+1 | Zoom in, out, to 100%, to fit |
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

Current versions of Chrome, Edge, Firefox and Safari, on desktop and mobile. The end-to-end suite
runs in Chromium only. Autosave needs IndexedDB; in private windows where it is unavailable the app
keeps working without it.
