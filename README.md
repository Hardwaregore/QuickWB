# QuickWB

A simple, minimalistic whiteboard and notes app that runs in the browser. The
board is infinite in both directions and in zoom (from 1e-12 to 1e12). Without
signing in your board stays in your browser. If the app is served by its own
server you can also create an [account](#accounts), which keeps your boards
there, encrypted. The optional [Solve tool](#solve-tool) sends the area you
highlight to the Claude API.

## Features

- Pen, highlighter and eraser. The eraser removes drawn content (strokes, shapes, text, notes); it
  never removes uploaded images, PDF pages, file cards or graphs (select them and press Delete) and skips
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
- Infinite zoom and pan: see [Scrolling, zooming and panning](#scrolling-zooming-and-panning)
- A home page showing every board. It is what opens first, unless you closed the tab with a board
  open, which takes you back to that board
- LaTeX in typed text and in Solve answers: `$...$` or `\(...\)` inline, `$$...$$` or `\[...\]` on
  its own line, `\$` for a dollar sign. A line that is nothing but LaTeX (`\int_0^1 x^2\,dx`) needs no
  delimiters
- Equation mode (the style panel of a text box) types maths as in Desmos: `int`, `sum`, `prod`, `lim`,
  `sqrt`, `pi`, `/` for a fraction, `^` and `_`; LaTeX works too. Tab or the arrows move between the
  slots, and limits or powers left empty are dropped when you click away
- Interactive graphs (Insert graph, `G`): 2D curves and 3D surfaces, with sliders for their
  parameters. Select a graph to edit it; Explore it to drag and zoom inside it
- PDFs stay sharp, and scrolling over one moves down the document. With a PDF page selected, Export
  gives back the original PDF with your annotations on its pages
- Export to PNG or PDF: pick an area with a crop frame or use auto crop, at 1x / 2x / 4x,
  with or without the background. 1x is the zoom you were at; leaving export mode restores your view
- Solve tool: draw, write or type a question (an equation, a maths or physics problem, a sketch with
  labels), pick Solve (S) and drag a highlight over it. The answer is drawn next to the question as
  ordinary board elements you can move, edit or delete: the result, a worked solution, and graphs and
  labelled diagrams where they help. An equation such as `y = x^2 - 4` is graphed. One undo removes the
  whole answer. Also works on a selection (right-click, "Solve selection"). Needs an account and your
  own Claude API key, see [Solve tool](#solve-tool)
- Group elements (Ctrl/Cmd+G; Ctrl/Cmd+Shift+G ungroups) to select, move, copy and delete them as one
- Insert graph with an equation text box selected plots what it says (`y = x^2`, `x^2 + y^2 = 9`, ...)
- Light and dark theme
- Autosave in the browser (IndexedDB), plus save / open of `.qwb` board files. Signed out you can
  keep several boards in the browser. A board is autosaved by one tab at a time: a second tab on the
  same board shows a notice and does not save until the first is closed (use Save to file to keep its
  changes)
- Optional [accounts](#accounts): several named boards per user, saved on the server and encrypted,
  available from any browser you sign in on
- Works with mouse, pen and touch; adapts to phone screens

## Running

Requires Node.js 22.13+ (22.x), 24.x, or 26 and newer (see `engines` in `package.json`; Vite 8,
Vitest 5 and pdfjs-dist 6 set these limits, and Vitest does not support Node 23 or 25).

```sh
npm install
npm run dev        # development server at http://localhost:5173 (with the account API)
npm start          # build, then serve the app and the account API at port 4173
npm run build      # type-check and production build into dist/
npm run preview    # build, then serve with Vite's preview server (account API included)
npm test           # unit tests (Vitest)
npm run e2e        # end-to-end tests (Playwright + Chromium, starts its own dev server)
```

Use `npm start` to run QuickWB for real; `npm run preview` is for trying a build (it serves plain
http only and ignores `QUICKWB_TLS_*`).

`npm run e2e` needs the Playwright Chromium browser (`npx playwright install chromium`).
Pass a substring to run a subset, e.g. `npm run e2e -- export`. Failure screenshots go to
`e2e/out/`. The account tests (`e2e/accounts.mjs`) build the app and run their own servers on
temporary data directories.

The production build uses relative paths, so `dist/` can be served from any directory. A static host
serves the whole app without accounts.

### Server settings

`npm start` reads these environment variables:

| Variable | Default | Meaning |
| --- | --- | --- |
| `PORT` | `4173` | Port to listen on |
| `HOST` | every interface | Address to listen on |
| `QUICKWB_DATA_DIR` | `data/` in the project | Where the database lives |
| `QUICKWB_ALLOW_SIGNUP` | `true` | `false` turns off creating accounts |
| `QUICKWB_MAX_ACCOUNTS` | `20` | No more accounts can be created once there are this many |
| `QUICKWB_QUOTA_MB` | `2048` | Storage per user, in MiB |
| `QUICKWB_TLS_CERT`, `QUICKWB_TLS_KEY` | unset | PEM certificate and key; with both set it serves https |

For example `QUICKWB_DATA_DIR=/var/lib/quickwb QUICKWB_ALLOW_SIGNUP=false npm start` (create your
accounts first, then turn sign-up off).

**Use https** for anything but your own machine. Over plain http the password, the session cookie,
your boards and your API key travel unencrypted and can be read on the network (Tailscale encrypts
the traffic between your devices; a plain LAN does not). Either set the two TLS variables or put the
server behind a reverse proxy that terminates TLS and sends `X-Forwarded-Proto`, the original
`Host` and `X-Forwarded-For`. The proxy must set `X-Forwarded-For` itself (nginx:
`proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;`): sign-in attempts are limited by
that address, and one passed through from the client could be made up. The app warns on its sign-in
form when the connection is not secure.

Anyone who can reach the port can create an account while sign-up is on, and each account may fill
its whole quota: turn it off once your accounts exist.

**Backups.** Everything is in the data directory (`quickwb.sqlite` and, while running, its `-wal` and
`-shm` files). Stop the server and copy the whole directory, or back up the live database with
`sqlite3 quickwb.sqlite ".backup copy.sqlite"`. Treat copies as private: the contents are encrypted
with the users' passwords, so a weak password can be guessed offline.

## Scrolling, zooming and panning

- A **mouse wheel zooms** at the pointer; a **two-finger trackpad scroll pans**; a pinch, or Ctrl /
  Cmd + wheel, zooms. Shift + wheel pans sideways.
- Pan by dragging with the middle mouse button, with Space held, or with the hand tool (two fingers
  on a touch screen).
- Over a PDF page, scrolling moves through the document instead of zooming.

Browsers do not say which device sent a scroll, so it is guessed from each scroll's first movements.
If the guess is wrong for your mouse or trackpad (high-resolution wheels and some Windows touchpads
look alike), set Menu > Scroll wheel to **Always zooms** or **Always pans** instead of
**Automatic**. The setting is kept in this browser.

## Keyboard shortcuts

Press `?` in the app (or open the menu, Keyboard shortcuts) for the full list. **Every shortcut there
can be changed**: select it (click, or Tab to it and press Enter), then press the new keys. Escape
cancels. A key that is already in use is offered for reassignment, keys that belong to the browser or
system (such as Mod+W or F5) are refused, and each shortcut, or all of them, can be reset. Your
changes are kept in this browser; tooltips and menus show them. Escape, Tab, Space, the arrow keys
and copy / cut / paste are fixed. The most used defaults:

| Keys | Action |
| --- | --- |
| V H P M E | Select, pan, pen, highlighter, eraser |
| R O D A L | Rectangle, ellipse, diamond, arrow, line |
| T N I G | Text, sticky note, insert file, insert graph |
| S | Solve: ask a question about the board (needs an account) |
| Mod+G / Mod+Shift+G | Group / ungroup the selection |
| Q | Keep the current tool active (also in the toolbar and menu) |
| Mod+Z / Mod+Shift+Z | Undo / redo |
| Mod+C / Mod+X / Mod+V / Mod+D | Copy, cut, paste, duplicate |
| Mod+Shift+L | Lock the selection (right-click or long-press a locked element, then Unlock; or Menu > Unlock all) |
| Delete / Backspace | Delete the selection |
| Arrow keys | Nudge the selection (10 px with Shift) |
| Enter / Esc | Edit the selected text / finish editing |
| Tab (while typing) | Go to the style panel, which stays open for the text (Esc goes back) |
| Mod+= / Mod+- / Mod+0 / Shift+1 | Zoom in, out, to 100%, to fit |
| Space + drag, middle-button drag | Pan |
| Mod+S / Mod+O / Mod+E | Save board, open board, export |

Mod is Cmd on macOS and Ctrl elsewhere.

## Accounts

Accounts are optional and need the QuickWB server (`npm start`, or the dev / preview server). Without
it there is no account UI. Signed out, the boards stay in this browser, autosaved to IndexedDB.

The first visit asks you to sign in (you can continue without). Later, sign in or create an account
from the main menu, or with the button beside Export on wide screens.
Usernames are 3 to 32 letters, digits, `.`, `-` or `_`; passwords at least 8 characters. **A
forgotten password cannot be recovered**, and there is no reset: your data is encrypted with it.

- **Your boards** (Menu > My boards): open, create, rename and delete them. The last one you had
  open comes back next time.
- **Moving in.** When you sign in, the app offers to copy the board in this browser into your account
  (the browser keeps its copy) and, if the account has no Claude API key yet, to move the key there.
- **Saving.** Changes are saved to the server automatically; the status at the top left, beside the
  menu button, says Saved, Saving, Not saved (and retrying), Signed out, Conflict or Too large. The board is never written to
  the browser's storage while you are signed in, so keep the tab open until it says Saved (the browser
  warns you if you try to leave earlier).
- **Conflicts.** A board changed somewhere else since you opened it is never overwritten: keep yours
  as a copy, or load the latest. Panning and zooming do not count: if that is all that happened
  elsewhere, your changes are saved; if that is all you did here, the newer version is simply loaded
  (after a running Solve has finished).
- **Sessions** last 30 days after their last use. If one ends while you work, sign in again in place
  and saving continues.
- **Offline.** If you were signed in and the server cannot be reached, you get this browser's own
  board and a notice saying so. Changes to it are not added to your account.
- **Account** (in the menu, a page of its own): the Solve settings (API key, model, effort, custom
  instructions), changing the password (signs out your other devices and replaces this one's
  session), signing out, and deleting the account with everything in it.
- **Password guessing** is refused for up to 15 minutes: after 10 wrong passwords for one name from
  one address, 60 attempts from one address over all names, or 30 wrong passwords for one name over
  all addresses. The last limit does not apply to an address that signed in successfully as that name in the past 30 days, so someone
  guessing at your name cannot lock you out of the places you already use. A new device or network
  can still be refused while the guessing goes on. The server keeps this list in memory: after a
  restart an address counts as known again once it has signed in.

**What is encrypted.** On the server, board contents, board names, files (contents, names and types)
and your settings including the API key are encrypted (AES-256-GCM) with a per-user key that is
wrapped by your password; the server stores no master key. A copy of the database alone therefore
opens nothing without a user's password. Stored in the clear: usernames, record ids, sizes, version
numbers and timestamps.

**What it does not protect against.** This is encryption at rest, not end-to-end: the server receives
your password and sees your data in plain text while it handles your requests, so whoever controls
the running server can read it. Protect the transport with https. In the browser nothing about your
account is stored except your user name, the id of the board you had open, the session cookie and,
after copying this browser's board into an account, a fingerprint of what was copied (so that it is
not offered again).

## Solve tool

Solve reads a question off the board and draws the answer beside it. It is made for maths and
physics, but it will try whatever you highlight.

Solve needs an account (signed out, the Solve tool is disabled): the key and settings live there.

1. Draw, write or type the question. Diagrams and labels count: they are read along with the rest.
2. Pick Solve in the toolbar (or press `S`). The Solve card has a question box, "Add selection", quick
   settings and Send.
   - Type a question and press Enter (or Send) to ask about what is visible on the screen.
   - Drag over the board to add a selection. Release without a question typed and the card asks for
     one: add it, or press Enter to send the selection alone. With a question already typed, the
     drag sends it straight away. Everything visible inside the selection is sent, including locked
     images and PDF pages, so you can solve a problem straight off a worksheet.
   - Elements selected when you pick Solve (or "Solve selection" in the context menu) become the
     selection.
3. The highlight stays while the answer is worked out (the card shows progress and a Cancel button),
   and you can keep drawing meanwhile. The answer then appears in free space next to the question:
   the restated problem, the result, the steps, and any graphs and diagrams.

**Setup.** Solve uses the Claude API with your own key. Create one in the
[Claude Console](https://platform.claude.com/settings/keys) and add it in the Solve settings of your
[account](#accounts) page (Menu > Account; the quick settings button of the Solve card links there).
The same page picks the model: Claude Opus 5.5 (default), Fable 5.2 (most capable, slower),
Sonnet 5.5 or Haiku 5.5 (faster). The key is stored in your account, encrypted on the server. It is
never part of a board or a `.qwb` file. Requests are billed to your API account.

**Options.** The account page also has custom instructions that are sent with every solve and how
hard the model works. The quick settings of the Solve card switch whether to show the worked steps,
the graphs and diagrams, and a summary of the model's thinking while it works. The "Show thinking"
button goes away by itself: 10 seconds after the solve, or 2 seconds after you close the panel.

**Privacy.** Nothing leaves your machine until you use Solve. Each solve sends one request from your
browser straight to Anthropic's API (`api.anthropic.com`), authenticated with your key: a picture of
the highlighted area (drawn on a light background, at most 1568 px on its longer side) and the text
of the typed elements that touch it. The rest of the board is not sent, and the request does not pass
through the QuickWB server, also when you are signed in.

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
- `src/graph/` interactive 2D / 3D graphs; `src/math/` LaTeX typesetting (MathJax); `src/pdf/` PDF
  page rendering and annotated-PDF export; `src/home/` the home page and view routing
- `src/tools/` pointer, wheel and touch input, and the tool gestures (select, draw, crop, solve)
- `src/ui/` toolbar, menu, style panel, zoom controls, text editor, export bar, dialogs, shortcuts,
  solve chip and settings
- `src/solve/` the Solve tool: region capture, the Claude API request (official `@anthropic-ai/sdk`, loaded
  on first use) with its prompt and answer schema, the expression compiler and curve sampler for graphs,
  and the layout that turns an answer into board elements
- `src/io/` import, clipboard, PNG / PDF export, `.qwb` files, autosave
- `src/account/` the browser side of accounts: API client, loading and saving boards, account UI
- `server/` the account API and production server (Node built-ins only, SQLite); `protocol.ts` is
  the contract shared with the browser
- `tests/` unit tests (Vitest, Node environment)
- `e2e/` end-to-end suite (`run.mjs`)

## Browser support

Built for current Chrome, Edge, Firefox and Safari on desktop and mobile, but tested in Chromium
only (the end-to-end suite runs in Chromium). Autosave needs IndexedDB; in private windows where it
is unavailable the app keeps working without it. Single-tab autosave uses Web Locks; without them
every tab saves.

## Known limitations

- The same account board open in two tabs or devices is not merged: the second one to save a change
  is told about the conflict.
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
