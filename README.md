# QuickWB

A simple, minimalistic whiteboard and notes app that runs in the browser. The
board is infinite in both directions and in zoom (from 1e-12 to 1e12). Without
signing in your board stays in your browser. If the app is served by its own
server you can also create an [account](#accounts), which keeps your boards
there, encrypted, lets you [share them](#sharing-and-live-boards) with other
people and edit them together live, and join [organizations](#organizations).
The optional [Solve tool](#solve-tool) sends the area you highlight to the
Claude API, and a [coding agent](#connecting-a-coding-agent-mcp) can draw on
your boards.

There is also a [native Mac app](MacOS/QuickWB/README.md) for the same boards, accounts and server, with
settings for drawing tablets.

## Features

- Pen, pencil, highlighter and eraser. The eraser removes drawn content (strokes, shapes, text, notes); it
  never removes uploaded images, PDF pages, file cards or graphs (select them and press Delete) and skips
  locked elements
- The pencil (in the list of the pen's button, or Shift+P) follows a stylus: pressing harder draws wider, and
  the pen on its side draws broad strokes. The pen's line is even. The eraser end of a stylus erases with
  every tool
- Rectangles, ellipses, diamonds, lines and arrows (arrowheads, dashed / dotted strokes, curved lines)
- Free text, shape labels and sticky notes
- Select, move, resize, rotate, duplicate, copy / paste, z-order, undo / redo
- Lock elements (context menu, style panel or Mod+Shift+L) so they stay put: to annotate an uploaded
  image or PDF page, lock it, then draw on top. Right-click (or long-press) a locked element to unlock it,
  or use "Unlock all" in the main menu (also in the context menu, e.g. opened with Shift+F10)
- Style panel: stroke and fill colours, stroke width, font size / family / alignment, opacity, and a
  corner radius slider for rectangles, diamonds and sticky notes (0 to 50 % of the shorter side, so it
  keeps its look when the shape is resized; it also becomes the default for the next shape drawn)
- Insert images (PNG, JPEG, GIF, WebP, SVG, ...), PDFs (pages become images), text files and any other file
  (kept as a downloadable attachment card), through the toolbar, drag and drop, or paste. Text files
  are read as UTF-8, UTF-16 (with a byte-order mark) or Latin / Windows-1252; text in other legacy
  encodings is kept as an attachment card so no bytes are lost. A multi-item import is framed on screen
- Infinite zoom and pan: see [Scrolling, zooming and panning](#scrolling-zooming-and-panning)
- A home page showing every board: your own, the ones shared with you and your organizations'. It is
  what opens first, unless you closed the tab with a board open, which takes you back to that board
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
- Export to PNG or PDF, from the **Share** button at the top right (or the main menu): pick an area
  with a crop frame or use auto crop, at 1x / 2x / 4x,
  with or without the background. 1x is the zoom you were at; leaving export mode restores your view
- Solve tool: draw, write or type a question (an equation, a maths or physics problem, a sketch with
  labels), pick Solve (S) and drag a highlight over it. The answer is drawn next to the question as
  ordinary board elements you can move, edit or delete: the problem, the worked steps, a boxed answer,
  and graphs, diagrams and LaTeX figures where they help. It can also write answers and marks onto the
  picture you highlighted. An equation such as `y = x^2 - 4` is graphed. One undo removes the whole
  answer. Also works on a selection (right-click, "Solve selection"). Needs an account and either your
  own Claude API key or an organization's shared key, see [Solve tool](#solve-tool)
- Turn handwriting into LaTeX: select pen strokes and press "Turn handwriting into LaTeX" in the style
  panel (where Lock is for everything else) or in the context menu, and the strokes become a typeset
  formula of the same size in the same place (see [Handwriting to LaTeX](#handwriting-to-latex))
- Group elements (Ctrl/Cmd+G; Ctrl/Cmd+Shift+G ungroups) to select, move, copy and delete them as one
- Insert graph with an equation text box selected plots what it says (`y = x^2`, `x^2 + y^2 = 9`, ...)
- Light and dark theme
- Autosave in the browser (IndexedDB), plus save / open of `.qwb` board files. Signed out you can
  keep several boards in the browser. A board is autosaved by one tab at a time: a second tab on the
  same board shows a notice and does not save until the first is closed (use Save to file to keep its
  changes)
- Optional [accounts](#accounts): several named boards per user, saved on the server and encrypted,
  available from any browser you sign in on, with a display name and a profile picture
- [Sharing](#sharing-and-live-boards): invite people by username or make a link that works without an
  account; everyone on a shared board edits it live, and sees the others' cursors
- [Organizations](#organizations): a group of people with common boards, access rules and
  [shared API keys](#shared-api-keys) with spending limits
- [Coding agents](#connecting-a-coding-agent-mcp) such as Claude Code can read and draw on your boards
  through an access token (Model Context Protocol), and Claude's apps can be
  [connected by signing in](#connecting-claude-as-a-custom-connector-oauth)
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
`e2e/out/`. The account tests (`e2e/accounts.mjs`) and the sharing tests (`e2e/collab.mjs`:
profiles, admin, shared boards, share links, organizations, shared API keys, access tokens and
MCP, LaTeX figures) build the app and run their own servers on temporary data directories. Run one
part alone with `E2E_ONLY=local` or `E2E_ONLY=accounts`, or `npm run e2e:accounts` and
`npm run e2e:collab` (each takes the same filter). No test talks to the Claude API: requests from
the browser are mocked, and the shared-key test points the server (`QUICKWB_AI_UPSTREAM`) at a
stand-in it starts itself. The LaTeX test is skipped when `pdflatex` is not installed.

The production build uses relative paths, so `dist/` can be served from any directory. A static host
serves the whole app without accounts.

### Server settings

`npm start` (and the dev and preview servers, for the account API) reads these environment
variables. A value that cannot be meant (a word where a number belongs, an unknown sign-up mode, a
relative path) is refused with a message when the server starts, instead of being ignored.

| Variable | Default | Meaning |
| --- | --- | --- |
| `PORT` | `4173` | Port to listen on (`npm start` only) |
| `HOST` | every interface | Address to listen on (`npm start` only) |
| `QUICKWB_TLS_CERT`, `QUICKWB_TLS_KEY` | unset | PEM certificate and key; with both set `npm start` serves https |
| `QUICKWB_DATA_DIR` | `data/` in the project | Where the database lives |
| `QUICKWB_SIGNUP` | `open` | Who may create an account: `open` (anyone), `approval` (an admin approves each new account) or `closed` (nobody) |
| `QUICKWB_ALLOW_SIGNUP` | `true` | The older switch: `false` (or `0`, `no`, `off`) means `closed`. Used only when `QUICKWB_SIGNUP` is not set |
| `QUICKWB_MAX_ACCOUNTS` | `20` | No more accounts can be created once there are this many (accounts waiting for approval count) |
| `QUICKWB_QUOTA_MB` | `2048` | Storage per user, in MiB, unless an admin gives someone their own limit |
| `QUICKWB_ADMINS` | unset | Usernames that are made admins at start-up, comma separated (see [Administration](#administration)) |
| `QUICKWB_PDFLATEX` | searched for | The pdflatex for [LaTeX figures](#latex-figures-on-the-server): an absolute path, or `off`. Unset: the first `pdflatex` on `PATH`, in `/Library/TeX/texbin` or in `/usr/bin` |
| `QUICKWB_LATEX_USER` | `nobody` | Whom pdflatex runs as when the server runs as root. LaTeX figures are off when that user does not exist or is root |
| `QUICKWB_LATEX_SANDBOX` | `auto` | `off` (or `false`, `0`, `no`, `none`) runs pdflatex without the operating-system sandbox (not recommended, see below); anything else means `auto` |
| `QUICKWB_AI_UPSTREAM` | `https://api.anthropic.com` | Where requests paid for with [shared API keys](#shared-api-keys) are sent (for testing against a stand-in) |
| `QUICKWB_PUBLIC_URL` | each request's own address | The address people reach the server at, such as `https://board.example.com` (scheme and host, no path). [Signing in from an app](#connecting-claude-as-a-custom-connector-oauth) names the server and its sign-in addresses with it. Set it behind a proxy or tunnel |
| `QUICKWB_OAUTH_REDIRECTS` | unset | More addresses an app may be sent back to after signing in, comma separated `https://` URLs. Claude's own and addresses on the user's own computer are always allowed |

`QUICKWB_SIGNUP`, `QUICKWB_MAX_ACCOUNTS` and `QUICKWB_QUOTA_MB` are only defaults: once an admin
saves one of them in the app (Account > Admin > Settings), the saved value wins, also after restarts,
until it is changed there again.

For example `QUICKWB_DATA_DIR=/var/lib/quickwb QUICKWB_SIGNUP=approval npm start`.

**Use https** for anything but your own machine. Over plain http the password, the session cookie,
your boards, your API key, share links and access tokens travel unencrypted and can be read on the
network (Tailscale encrypts the traffic between your devices; a plain LAN does not). Either set the
two TLS variables or put the server behind a reverse proxy that terminates TLS and sends
`X-Forwarded-Proto`, the original `Host` and `X-Forwarded-For`. The proxy must set `X-Forwarded-For`
itself (nginx: `proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;`): sign-in attempts are
limited by that address, and one passed through from the client could be made up. The app warns on
its sign-in form when the connection is not secure.

Anyone who can reach the port can create an account while sign-up is `open`, and each account may
fill its whole quota: choose `approval` or `closed` once your accounts exist.

**Backups.** Everything is in the data directory (`quickwb.sqlite` and, while running, its `-wal` and
`-shm` files). Stop the server and copy the whole directory, or back up the live database with
`sqlite3 quickwb.sqlite ".backup copy.sqlite"`. Treat copies as private: the contents are encrypted
with the users' passwords, so a weak password can be guessed offline, and anyone who also holds a
share link or an access token can open what it opens (see [Security model](#security-model)).

### Upgrading from the previous version

This version adds profiles, roles, sharing, organizations, live boards, shared API keys and access
tokens, and its database layout (schema version 2) is new.

1. **Back up the data directory first** (stop the server, copy the whole directory). There is no way
   back to the previous version other than restoring that copy: the old version cannot use the
   upgraded database.
2. Start the new version. The database upgrades itself on the first start, in one transaction (if
   anything goes wrong, nothing is changed). It copies the users, boards and files tables once, so
   have free disk space of at least the database's size, and expect the first start to take a while
   on a large database.
3. The oldest account becomes the admin (accounts made before had no roles). This happens only in
   this upgrade, once. Accounts listed in `QUICKWB_ADMINS` become admins as well.

**From schema version 2 to 3** (signing in from an app, OAuth): back up the data directory, then
start the new version. The upgrade only adds four empty tables; nothing that is stored is read or
rewritten, and it takes no time. As before, the older version cannot open the upgraded database.

Nothing else changes for anyone: sessions stay signed in, and every board stays private, encrypted
with its owner's key as before. A board gets a key of its own the first time it is shared, moved into
an organization or opened live; its files are re-encrypted with it one by one in the background.
Someone can be invited to a board or an organization only once they have used the app signed in
after the upgrade (their encryption keys are made then); until then the invitation says they are
not ready.

### LaTeX figures on the server

Solve's LaTeX figures and the coding agents' `render_latex` tool compile TikZ / pgfplots with
`pdflatex` on the server. The feature turns itself off (and the app does not offer it) when there is
no pdflatex, or when it cannot be run safely. The start-up line says which:

```
[quickwb] data in /var/lib/quickwb; signup approval; LaTeX figures with /usr/bin/pdflatex
```

or `no LaTeX figures (pdflatex not found)` or `LaTeX figures off (it cannot run safely here)`, with
the reason logged just before.

**Debian / Ubuntu:**

```sh
sudo apt install texlive-latex-base texlive-latex-extra texlive-pictures bubblewrap
```

then restart QuickWB. (`texlive-latex-extra` holds the `standalone` class; `texlive-pictures` holds
TikZ, pgfplots, circuitikz, tikz-3dplot and chemfig.)

**macOS:** install MacTeX (`brew install --cask mactex-no-gui`); the sandbox is built into macOS.

How it is kept safe:

- The source is the body of a document only; the server supplies a fixed preamble (standalone class,
  amsmath, amssymb, TikZ, pgfplots, and circuitikz, tikz-3dplot and chemfig when installed). Plain
  ASCII only; commands that read or write files, run programs or change how TeX reads its input are
  refused, and `\usetikzlibrary` / `\usepgfplotslibrary` only accept a fixed list of libraries.
- pdflatex runs with shell escape off, file access limited to a fresh private temporary directory, an
  environment built from scratch and no font generation.
- That alone is not enough (TeX can build a command's name while it runs and pdfTeX can open files by
  absolute path), so pdflatex also runs in an operating-system sandbox that shows it nothing but the
  system's programs, the TeX installation and its temporary directory, with no network: bubblewrap
  (`bwrap`) on Linux, `sandbox-exec` on macOS. At start the server checks that pdflatex runs inside
  the sandbox and that a file outside it cannot be read; if not, LaTeX figures stay off. Bubblewrap
  needs unprivileged user namespaces; on a system that blocks them the check fails and the feature
  stays off. `QUICKWB_LATEX_SANDBOX=off` runs pdflatex without the sandbox: a figure can then read any
  file that pdflatex's user can read. Do not use it on a server other people can sign in to.
- **Never as root.** When the server runs as root, pdflatex runs as `QUICKWB_LATEX_USER` (default
  `nobody`); if that user does not exist or is root, LaTeX figures are off.
- Limits: 20 seconds per compile (then the whole process group is killed), 20 s of CPU, 1 GiB of
  memory where the system can limit it, a source of at most 64 KiB, a PDF of at most 8 MiB and a cap on everything it writes; one
  compile per user and two on the whole server at a time, with a short queue; 30 compiles per user
  per 10 minutes. TeX's error comes back as its error line and the line of the source it names, never
  the raw log. The temporary directory is removed afterwards, and ones left by a crash are removed at
  the next start.

### Many live boards behind a proxy

Every shared board that is open in a tab holds one long-lived connection to the server (a server-sent
event stream) for as long as it is open. Plan for that:

- **HTTP/1.1 allows a browser about six connections per server.** With several live boards open in
  tabs of the same browser, they use up those connections and the app's other requests (loading
  boards and files, saving) have to wait for a free one. Serve QuickWB to browsers over HTTP/2, where
  all tabs share one connection: put it behind a proxy that speaks HTTP/2 (nginx: `http2 on;`, or
  `listen 443 ssl http2;` before nginx 1.25.1; Cloudflare tunnels and Caddy do it by themselves).
  QuickWB's own server (`npm start`, also with `QUICKWB_TLS_*`) speaks HTTP/1.1 only.
- **The proxy must not buffer the stream** and must not time it out while it is quiet. The server
  sends `X-Accel-Buffering: no` (nginx honours it) and a keep-alive line at least every 20 seconds,
  so a read timeout of a minute is enough. For nginx also set `proxy_http_version 1.1;` and
  `proxy_set_header Connection "";` on the location that forwards to QuickWB.
- **Limits on the server side:** at most 50 people on one board at once, 12 live connections per
  account over all its tabs, devices and access tokens, 37 through one share link, 500 on the whole
  server, and open boards may hold up to 512 MiB of board data in memory together. Beyond these the
  server answers that it is busy (429) instead of opening another live connection.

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
and copy / cut / paste are fixed.

**Hold.** Each tool has a Hold switch beside its shortcut. With it on, the tool is active only while
its key is down, and the tool you had before returns when you let go. This suits the side button of a
pen: have the tablet driver send a key (say `E`), turn on Hold for the eraser, and the pen erases
while the button is pressed and draws again on release. Let go in the middle of a stroke and the
stroke is finished first.

For a button that pans, send Space. Some tablets report an eraser when the button is already held as the
pen comes near; once QuickWB has seen the pen send Space, it pans then too.

The most used defaults:

| Keys | Action |
| --- | --- |
| V H P M E | Select, pan, pen, highlighter, eraser (Shift+P: pencil) |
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

Mod is Cmd on macOS and Ctrl elsewhere. "Turn handwriting into LaTeX" has no key of its own; give it
one in the list if you use it often.

## Accounts

Accounts are optional and need the QuickWB server (`npm start`, or the dev / preview server). Without
it there is no account UI. Signed out, the boards stay in this browser, autosaved to IndexedDB.

The first visit asks you to sign in (you can continue without). Later, sign in or create an account
from the main menu, or with the button beside Share on wide screens.
Usernames are 3 to 32 letters, digits, `.`, `-` or `_`; passwords at least 8 characters. **A
forgotten password cannot be recovered**, and there is no reset: your data is encrypted with it.
On a server whose sign-up needs approval, a new account can sign in once an admin has approved it.

- **Your boards** (the home page, from the All boards button at the top left of a board or "Home —
  all boards" in the main menu): open, create, rename, share, duplicate, leave and delete them, and
  import a `.qwb` file as a new board. Boards shared with you and your organizations' boards are
  listed in groups of their own, and organization invitations show there with Accept and Decline. The
  last one you had open comes back next time.
- **Moving in.** When you sign in, the app offers to copy the board in this browser into your account
  (the browser keeps its copy) and, if the account has no Claude API key yet, to move the key there.
- **Saving.** Changes are saved to the server automatically; the status at the top left, beside the
  menu button, says Saved, Saving, Not saved (and retrying), Signed out, Conflict or Too large (on a
  shared board also Reconnecting…, Offline, retrying, No access, or View only). The board is never written to
  the browser's storage while you are signed in, so keep the tab open until it says Saved (the browser
  warns you if you try to leave earlier).
- **Conflicts** (boards only you can open). A board changed somewhere else since you opened it is
  never overwritten: keep yours as a copy, or load the latest. Panning and zooming do not count: if
  that is all that happened elsewhere, your changes are saved; if that is all you did here, the newer
  version is simply loaded (after a running Solve has finished). Shared boards have no conflicts: they
  are [edited live](#live-editing).
- **Sessions** last 30 days after their last use. If one ends while you work, sign in again in place
  and saving continues.
- **Offline.** If you were signed in and the server cannot be reached, you get this browser's own
  board and a notice saying so. Changes to it are not added to your account.
- **Account** (in the menu, a page of its own), in sections:
  - **Profile**: your display name (up to 60 characters; without one, your username is shown) and
    profile picture (pick or drop an image, move and zoom the circle, and it is scaled down and
    uploaded; PNG, JPEG or WebP, at most 1024 px a side and 256 KiB once encoded). Other people see
    both wherever you appear: in sharing, organizations, the list of who is on a board, and to admins.
    Also how much of your storage you use.
  - **AI**: the [Solve](#solve-tool) settings (which key to use, your API key, model, effort, custom
    instructions, what answers show).
  - **Security**: changing the password (signs out your other devices, ends your access tokens and
    replaces this device's session) and signing out.
  - **Organizations**: see [Organizations](#organizations).
  - **Connections**: access tokens for [coding agents](#connecting-a-coding-agent-mcp).
  - **Admin** (admins only): see [Administration](#administration).
  - **Danger zone**: deleting the account with everything in it. Boards you own go with it, also
    ones you shared. The only active admin cannot delete their account before making someone else an
    admin.
- **Password guessing** is refused for up to 15 minutes: after 10 wrong passwords for one name from
  one address, 60 attempts from one address over all names, or 30 wrong passwords for one name over
  all addresses. The last limit does not apply to an address that signed in successfully as that name in the past 30 days, so someone
  guessing at your name cannot lock you out of the places you already use. A new device or network
  can still be refused while the guessing goes on. The server keeps this list in memory: after a
  restart an address counts as known again once it has signed in.

What is encrypted, and what is not, is in [Security model](#security-model).

## Administration

An admin runs the server from Account > Admin. **Who is an admin:**

- the first account made on an empty server, unless `QUICKWB_ADMINS` is set;
- when the server is upgraded from the previous version, its oldest account (once, during the
  upgrade);
- every account listed in `QUICKWB_ADMINS` that exists and is active when the server starts. A
  listed name that is registered later becomes an admin at the next start, whoever registered it,
  so register the names you list yourself before you restart (the server warns at start-up about
  listed names that have no account while sign-up is not closed). When the server would otherwise
  have no active admin at all, the listed accounts that wait for approval are activated and made
  admins too; a banned one never is. Taking a name off the list does not demote anyone;
- whoever an admin makes one.

So to choose the first admin on a public server, set `QUICKWB_ADMINS=yourname`, register that name,
and restart.

The Admin section has three tabs:

- **People**: everyone with an account: picture, name, role, number of boards, storage used against
  their limit, when they joined and were last seen. Accounts waiting for approval are listed first,
  with Approve and Deny (deny deletes the request). Per person: make or remove admin, set a storage
  limit of their own (or go back to the default), sign them out everywhere (every session and access
  token), ban (with an optional reason), unban, and delete the account with everything it owns.
  - **Ban** ends their sessions, access tokens and live connections at once and turns off the API
    keys they shared with organizations (they stay off after an unban until their owner turns them on
    again). A banned person cannot sign in; with the right password they are told they are banned,
    and why, if a reason was given.
  - **Delete** removes the account and every board it owns, also shared and organization boards. An
    organization they owned goes to its oldest admin, else its oldest member, else is deleted.
  - An admin cannot ban, delete or demote themselves, and nothing can leave the server without an
    active admin.
- **Settings**: sign-up (Open, Requires approval, Closed), the most accounts allowed, and the default
  storage per person. These replace the environment's defaults (see [Server settings](#server-settings)).
- **Activity**: the audit log, newest first (the last 200 entries): every admin action above with who
  did it and to whom, settings changes with the old and new value, the first account becoming admin,
  accounts listed in `QUICKWB_ADMINS` being promoted, and new accounts waiting for approval.

An overview at the top shows accounts, people waiting, banned accounts, organizations, boards, storage
used (and by whom most), the database's size on disk and how many people are on live boards right now.

**Storage** counts against a board's owner: the board's data and all its files, also files that
others, guests included, added to it. Over the limit, saves that make a board bigger and new files are
refused. The limit is the person's own, if an admin set one, else the server's default.

**What an admin cannot do:** read anything encrypted. The admin pages show no board names, no board
contents, no file names and no keys. An admin can, however, delete any account and with it every board
it owns.

## Sharing and live boards

A board you own (or manage, see [Organizations](#organizations)) can be shared from its Share dialog.
It opens from the **Share** button at the top right of an open board (an icon on narrow screens;
its **Export PNG / PDF…** button is how the board is exported), or from **Share…** in the menu of the board's card on the home page. Someone who
does not manage the board sees in the same dialog who owns it and what they can do, and can leave it
there if they were added to it.

- **Invite by username**, as an **editor** (may change the board) or a **viewer** (may only look).
  The person sees it under "Shared with me" on their home page and can leave it again. At most 100
  people per board.
- **Share links**: "Anyone with the link can edit" or "...can view". A link is the app's address
  followed by `#s/` and a secret. Whoever opens it signed out uses the board as a **guest** (shown to
  others as "Guest"); whoever opens it signed in becomes a member with the link's role (someone who
  already had more keeps it). The board's managers can copy a link again later. At most 20 links per
  board.
- A **guest** can open that one board and its files, edit it with an editor link (files they add
  count against the owner's storage) and see who else is there. The guest page has no home page and
  no account menu: the top bar shows "Guest", the board's name and its status, and a **Sign in**
  button (also "Sign in…" in the main menu). Signing in keeps the board: the same link opens again
  and makes them a member with its role. A guest cannot use Solve, handwriting to LaTeX or anything
  else that needs an account (the Solve button says so; a key kept in this browser is not used, and
  an organization's shared keys and LaTeX figures are not offered). Their view of the board (where
  they are, zoom, theme) is kept in memory only and is gone after a reload or when they leave.
- A link that was deleted, or was never one, opens a page that says it no longer works; a guest who
  has the board open when its link is deleted loses it as below.
- **Removing** someone, or deleting a link, stops their access at once: open tabs lose the board.
  Deleting a link also removes the members whose role it gave, unless you choose to keep them: those
  who joined through it, and anyone it raised to a higher role (also someone you had invited by name;
  invite them again if they should stay).
  Changing someone's role takes effect at once in the same way.

The removal happens at the server: the board is not re-encrypted, so it does not undo what someone
already had (see [Security model](#security-model)).

### Live editing

A shared board (also every board of an organization, and every board of someone with a read and
write access token) is edited live: everyone who has it open sees the others' changes as they happen,
along with their cursors and selections. Each person keeps their own place on the board, zoom,
preferences and undo history; undo only takes back your own changes. When two people change the same
property of the same element at once, the later change wins, and an element somebody deleted stays
deleted even if someone else was still editing it. The server keeps the board in memory while people
are on it and saves it shortly after each change; "Saved" means the server has stored your last
change. If the connection drops, the board says so and reconnects by itself; changes made meanwhile
are merged when it is back.

Viewers can look but not change the board: the server refuses changes from a viewer, and the app
shows "View only" where the save status would be. A viewer (or a guest with a view link) keeps only
the select and hand tools, can pan, zoom, select, copy, export and save the board to a file, and
cannot draw, edit, undo, paste, drop files or use Solve (its button looks unavailable and says why).
A role changed while the board is open takes effect at once, without a reload. An editor made a viewer
while changes of theirs had not reached the server yet (offline, say) keeps them on screen and is
offered to save them to a file first; the board then shows what everyone else sees.

Opening a `.qwb` file onto a shared board is refused (it would replace the board for everyone):
import it as a new board on the home page instead. Clear board works, for everyone on the board, and
undo brings it back for everyone.

Limits: 50 people on one board at once, and the other server limits in
[Many live boards behind a proxy](#many-live-boards-behind-a-proxy).

## Organizations

An organization is a group of accounts with common boards. Anyone with an account can make one
(Account > Organizations) and becomes its **owner**; there is exactly one owner. The owner invites
people by username as **admins** or **members**; an invitation waits in the invited person's
Account > Organizations until they accept or decline.

- **Boards.** A member makes a board in the organization, or moves one of their own boards into it.
  A board keeps its owner: it counts against the owner's storage, and it leaves the organization with
  them (back to a personal board) when they leave or are removed, or when the organization is deleted.
- **Who can do what:** the owner and admins manage the organization and every one of its boards (edit,
  share, set exceptions). Only the owner hands the organization over, invites or removes admins, and
  deletes it. Admins invite and remove members. Anyone may leave, except the owner. If the owner is
  banned, an admin may make themselves owner.
- **Access** (the Access tab): what members may do with the organization's boards by default (no
  access, view or edit; edit to start with), whether members may add boards, and whether its boards may
  be shared outside it (invitations of non-members and share links). Turning outside sharing off stops
  existing links and outside members at once; they work again if it is turned back on.
- **Exceptions:** a member's own access to all boards of the organization (on their member page), and
  one member's access to one board (in that board's Share dialog). For a member the first that applies
  wins: board owner or organization admin (edit and manage), the board's exception, the member's own
  setting, the default. Someone who was also invited to the board directly gets the higher of the two.
- **AI tools** (the AI tools tab): Solve, Solve writing and drawing on the board, LaTeX figures, and
  Turn handwriting into LaTeX can each be turned off for the organization, and per member (which wins
  over the organization's setting). This restricts two things:
  - on the organization's boards the app turns those tools off for that member, whichever key they
    use. With their own key the request goes from their browser straight to Anthropic, so this is
    enforced by the app, not by the server;
  - requests paid for with the organization's shared keys: the server refuses them.

  A member's own key on their personal boards is not affected.

Deleting an organization (owner only, after typing its name) gives every board back to its owner as
a personal board and deletes its shared keys.

### Shared API keys

Any member of an organization can share a Claude API key with it (the Shared API keys tab), so that
others can use Solve and the other AI tools without a key of their own.

- **Limits.** Whoever shares a key sets how much each member may spend with it per day, week and
  month. These are rolling windows (the last 24 hours, 7 days and 30 days), not calendar periods, and
  all three must be set. The key's owner can give single members their own limits (or no limit) and
  turn single members, or the whole key, off. A member can spend the sum of what all keys grant them;
  each request uses the first key that has room for it.
- **Who sees what.** Members see what they may spend and have spent, per key and in all. The key's
  owner also sees everyone's spending on it. Nobody, its owner included, can read the key back after it
  is saved: only its last four characters are shown, to tell keys apart. The owner can replace it or
  delete it; an organization admin can delete it too.
- **Requests go through this server.** With a shared key chosen as the key source (Account > AI,
  "Key used for AI"), the app sends its requests to the QuickWB server, which checks them (only the
  models the app offers, a cap on the answer's length, at most two requests at once per person, no
  server-side tools, no files or links), adds the key and passes them on to Anthropic. The reply is
  passed back unchanged.
- **How spending is counted.** Before a request is sent, its worst case (its input and the longest
  answer it may get, at that model's price) is reserved against the limits, so requests made at the
  same time cannot overspend together. When the reply ends, however it ends, the reservation is
  replaced by the cost of the tokens the reply reports. Cancelling in the app does not stop the
  request at Anthropic, which bills what it generates anyway: the server reads the rest of the reply
  unseen and books what it reports. A reply that ends without reporting its usage counts its whole
  reservation, and so does one the server was in the middle of when it stopped (it may have been
  billed in full). Prices come from a table in QuickWB, so the figures are an estimate: what
  Anthropic actually bills the key's owner is in the Claude Console.
- A key is deleted when its owner leaves the organization, is removed from it or deletes their
  account, and turned off when its owner is banned.

## Solve tool

Solve reads a question off the board and draws the answer beside it. It is made for maths and
physics, but it will try whatever you highlight.

Solve needs an account (signed out, and as a guest, the Solve tool is disabled): the key and settings
live there. Its toolbar button also looks unavailable, and its tooltip (or a long press on a touch
screen) says why, when you can only view the board or when Solve is turned off for the board or for
the organization's shared keys you use.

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
   and you can keep drawing meanwhile. The answer then appears in free space next to the question.

**What an answer holds.** The problem restated, the worked steps (numbered, each with a title, a short
explanation and its maths aligned), and the answer in a box, plus where they help:

- graphs and labelled diagrams, drawn by QuickWB;
- **LaTeX figures**: TikZ or pgfplots drawings (a geometric construction, a circuit, a careful plot)
  compiled on the QuickWB server and placed as pictures. A figure that does not compile is sent back to
  the model once with TeX's error to be fixed; one that still fails is left out, and the result says
  so. Offered only when the server has [LaTeX figures](#latex-figures-on-the-server) on;
- **writing and drawing on the board** ("Write and draw on the board" in the quick settings): Solve may
  write answers and short notes beside the parts of the highlighted area they belong to (each problem
  of a worksheet gets its answer next to it), and draw marks: pen strokes, highlights, rectangles,
  ellipses, lines, arrows, text and notes, on the highlighted area or in a sketch box in the answer
  column. A note sits on a small card, clear of what it is about and of any mark drawn around it; one
  that finds no free room near its spot goes into the answer column;
- **the result after an equal sign**: when the question is a line left open (`3 + 4 =`, or an integral
  ending in `=`), the value is also written straight after the equal sign, in the size of the writing,
  so the line reads as finished. It needs "Write and draw on the board"; the boxed answer stays under
  the work either way;
- **grading marks**: asked to grade or check work, Solve marks it like a paper: a green check mark or a
  red cross right after each item, all the same size and on the same side, in one line per column.
  A cross's correction is written after it in red; the answer box says how it went overall.
- **changing the board**: asked to change, move, recolour, fix or remove something ("delete the wrong
  lines", "make the title red", "correct the sum in place"), Solve edits what is already there instead
  of only adding to it. Typed text, shapes, notes, lines and images are named to the model one by one;
  handwriting is reached by the area it covers. Locked elements are never touched, and nothing is
  changed unless you ask. It needs "Write and draw on the board".

When you ask Solve to make something rather than to work something out ("draw a pie chart of these
shares"), the reply is the drawing alone, without steps or an answer box.

All of it is ordinary board elements, and one undo removes the whole answer, and puts back anything
Solve changed or removed.

**Setup.** Solve uses the Claude API, with your own key or an organization's
[shared key](#shared-api-keys). For your own, create one in the
[Claude Console](https://platform.claude.com/settings/keys) and add it in Account > AI (the quick
settings button of the Solve card links there). If an organization you belong to shares keys with
you, "Key used for AI" on the same page picks between "My own key" and that organization's keys; with
an organization's keys you need no key of your own. If you leave the organization or its keys no longer
grant you anything, the app goes back to your own key, if you have one, and says so. The same page picks the model:
Claude Opus 5.5 (default), Fable 5.2 (most capable, slower), Sonnet 5.5 or Haiku 5.5 (faster). Your
own key is stored in your account, encrypted on the server. It is never part of a board or a `.qwb`
file. Requests are billed to the account the key belongs to.

**Options.** The account page also has custom instructions that are sent with every solve and how
hard the model works. The quick settings of the Solve card switch whether to show the worked steps,
the graphs and diagrams, writing and drawing on the board, and a summary of the model's thinking while
it works. The "Show thinking" button goes away by itself: 10 seconds after the solve, or 2 seconds
after you close the panel. On an organization's board, tools the organization turned off are not
offered, and Solve says why.

**Privacy.** Nothing leaves your machine until you use Solve. Each solve sends one request: a picture
of the highlighted area (drawn on a light background, at most 1568 px on its longer side) and the text
of the typed elements that touch it. The rest of the board is not sent.

- With your own key the request goes from your browser straight to Anthropic's API
  (`api.anthropic.com`), authenticated with your key, and does not pass through the QuickWB server.
- With a shared key it goes to the QuickWB server, which passes it on with the key (see
  [Shared API keys](#shared-api-keys)). The server does not log what is sent.
- LaTeX figures are compiled by the QuickWB server: the figure's source goes there, whichever key is
  used.

**Limits.**

- It needs a network connection; everything else in the app works offline.
- Answers are AI-generated and can be wrong, including the reading of your handwriting. Check them.
- Graphs are drawn by QuickWB from expressions in the answer: `y = f(x)`, `x = f(y)`, parametric,
  polar and implicit (`x^2 + y^2 = 25`) curves built from the usual functions and constants. A curve
  that cannot be parsed is skipped and named in a notice. Each axis is scaled to fill the plot, so
  shapes are true to scale only when the answer chose a window to match.
- An answer holds at most 24 steps, 4 graphs, 3 diagrams, 3 LaTeX figures, 24 notes on the picture
  and 60 drawn marks, and one question is solved at a time.
- Strokes in very light colours (made for the dark theme) are faint in the picture that is sent.

### Handwriting to LaTeX

Select pen strokes (other selected elements are left alone) and press "Turn handwriting into LaTeX" in
the style panel, or pick it in the context menu. The panel's button takes the place of Lock (which stays
on Mod+Shift+L and in the context menu) and is there only while the feature can be used. A picture of
only those strokes, dark on white, is sent to Claude with the key and model of your Solve settings, and
the strokes are replaced by a typeset formula of the same height in the same place, in the colour most of
the ink had. One undo brings the strokes back. If the model is unsure of its reading, the formula is
placed anyway and a notice asks you to check it; if it reads nothing, nothing changes. If you change the
selection while it works, the strokes are left as they are. It needs an account and a key, like Solve.

## Connecting a coding agent (MCP)

A coding agent such as Claude Code can list, read and create your boards and draw on them, through
QuickWB's Model Context Protocol endpoint at `<the app's address>/api/mcp` (for example
`https://board.example.com/api/mcp`). It signs in with an **access token** instead of your password.

1. In Account > Connections, make a token: a name (to tell tokens apart) and **Read and write**,
   **Read only** or **Full access**. Copy it: it is shown once and cannot be shown again.
2. Point the agent at the endpoint with the header `Authorization: Bearer <your token>`. With Claude
   Code one command does both (the Connections page shows it with your token and address filled in):

   ```sh
   claude mcp add --transport http quickwb https://board.example.com/api/mcp --header "Authorization: Bearer <your token>"
   ```

   For agents set up with a file (such as a project's `.mcp.json`), the page also gives a settings
   block. It never holds the token itself, since such files are often committed: its header reads
   `Bearer ${QUICKWB_TOKEN}`, so set `QUICKWB_TOKEN` in your shell or your own settings.

The tools:

- **Boards:** `list_boards` (also your organizations), `create_board` (personal, or in an
  organization), `rename_board`, `delete_board`, `share_board` (members and share links).
- **Reading:** `get_board` (the elements in board coordinates; all of them, or the part an area, a
  text, types, a group or ids pick out), `render_board` (a PNG of the board or of an area, drawn the
  way the app draws it: formulas, images, PDF pages and graphs included), `export_svg`, `view_asset`
  (a picture, a PDF page or a text file that is on the board).
- **Drawing:** `add_elements` (shapes, lines, arrows, text, notes, pen strokes, function graphs),
  `update_elements`, `move_elements` and `duplicate_elements` (single elements or whole groups),
  `reorder_elements` (what is in front), `delete_elements`, `undo` (takes back the agent's own last
  changes; kept in memory for a day), `add_image` (SVG text, or a PNG, JPEG, WebP, GIF or PDF) and
  `render_latex` (compiles a TikZ / pgfplots figure on the server and places it on the board; needs
  [LaTeX figures](#latex-figures-on-the-server)).

The sizes the tools return for text, notes and formulas are the app's own layout, and pictures come
from the app's own renderer: the server runs both in a separate drawing process
(`server/render/`, with [@napi-rs/canvas](https://github.com/Brooooooklyn/canvas) and bundled Inter,
Gelasio and Roboto Mono fonts in place of each device's system fonts, so sizes are close to, not
identical with, what a given device shows). Without that library the server still runs; boards are
then not drawn and prose is measured by estimate.

The agent works with your own access: boards you can only view, it can only read. Its changes go
through the board's live room, so they appear at once for everyone who has the board open.

- A **read-only** token can use `list_boards`, `get_board`, `render_board`, `export_svg` and
  `view_asset`; the other tools answer with an error.
- Only a **full access** token can use `delete_board` (which also asks for the board's exact name) and
  `share_board`. Give one only to an agent you trust with that.
- While you have a token that can change boards, all your boards are [edited live](#live-editing) (so
  that the agent's changes and yours merge).
- **What no token can do:** anything with organizations beyond listing yours and adding a board to
  one, use shared API keys, change your profile, settings or password, or see, make or delete
  tokens. It never sees your Claude API key.
- Tokens do not expire. Up to 20 per account. Each shows when it was last used. Revoking a token cuts
  it off at once, also from boards it has open; changing your password, being banned, or an admin
  signing you out everywhere ends all of them.

The endpoint speaks the current MCP revision (2026-07-28) and the earlier ones from 2024-11-05, over
plain HTTP requests with a JSON reply each; it refuses requests from web pages of other sites.

### Connecting Claude as a custom connector (OAuth)

Claude's apps (web, desktop, phone) cannot send a fixed header. They connect the way the MCP
authorization specification describes: the app sends you to QuickWB, you sign in there and say what
it may do, and it gets tokens of its own. QuickWB is its own OAuth 2.1 authorization server for this;
access tokens made by hand keep working as described above, side by side.

1. The server must be reachable from the internet over **https**, at the root of its host name (not
   below a path). Behind a proxy or tunnel, set `QUICKWB_PUBLIC_URL` to that address.
2. In Claude, open the connector settings and add a custom connector. Enter the endpoint,
   `https://board.example.com/api/mcp`, as its URL. Leave the client ID and client secret empty.
3. Choose Connect. Claude opens QuickWB's own page: sign in with your QuickWB username and password
   (or just confirm, in a browser that is already signed in) and choose **Read only**, **Read and
   write** or **Full access**. You go back to Claude, and the tools above are there.

The connection is listed in Account > Connections under **Connected apps**, with what it may do and
when it was last used; **Disconnect** ends it at once. It acts as you, with the same limits as an
access token of that kind.

What happens underneath, for other clients and for debugging:

| Step | Where |
| --- | --- |
| A request without a valid token is answered `401` with `WWW-Authenticate: Bearer ... resource_metadata="..."` | `POST /api/mcp` |
| Protected resource metadata (RFC 9728) | `GET /.well-known/oauth-protected-resource/api/mcp` (also without `/api/mcp`) |
| Authorization server metadata (RFC 8414) | `GET /.well-known/oauth-authorization-server` |
| Dynamic client registration (RFC 7591) | `POST /api/oauth/register` |
| Sign-in and consent page | `GET /api/oauth/authorize` |
| Code and refresh tokens to access tokens | `POST /api/oauth/token` |
| Revocation (RFC 7009) | `POST /api/oauth/revoke` |

- **Clients are public:** no client secrets, PKCE with S256 is required, and the `resource`
  parameter (RFC 8707), when sent, must name this server's endpoint. Client ID Metadata Documents
  are not supported (the server never fetches an address a stranger names); clients register
  themselves instead.
- **Where a code may go:** only to Claude's callback (`https://claude.ai/api/mcp/auth_callback`, and
  the same on `claude.com`), to addresses listed in `QUICKWB_OAUTH_REDIRECTS`, and to `http://`
  addresses on the same computer (`localhost`, `127.0.0.1`, `[::1]`, any port), which is how command
  line tools receive theirs. Anything else cannot register. The page always shows where you will be
  sent, and always asks, also for an app you connected before.
- **Lifetimes:** a code works once, for 5 minutes. An access token lasts 1 hour and opens
  `/api/mcp` only, none of the other routes a hand-made token may use. A refresh token is replaced
  every time it is used and lasts 90 days from then, so a connection that is used stays; one that
  goes unused for 90 days ends. A code or a replaced refresh token that shows up a second time ends
  the whole connection (it may have been copied).
- **What ends connections:** Disconnect, the app revoking its own token, changing your password,
  being banned, an admin signing you out everywhere, or deleting the account. Up to 20 per account;
  the one unused longest makes room for a new one.

## Security model

**Encrypted at rest** (AES-256-GCM), on the server: board names and contents, files (contents, names
and types), each person's own view of a shared board, your settings including your own Claude API key,
organization names, shared API keys and their labels, and the names of access tokens. The keys:

- every user has a random data key, wrapped by a key derived from their password (scrypt) and, for
  each session, access token and app that signed in (its authorization code, access token and
  refresh token alike), by a key derived from that secret. The server stores no master key, and of
  each such secret only a hash;
- every board made or shared since this version has a board key of its own, wrapped for its owner
  with their data key, for each invited member to their personal public key (X25519), for each share
  link with a key derived from the link's secret, and for its organization with the organization's
  key. An organization's key is wrapped to each member's public key, and seals the organization's name
  and its shared API keys. A board that was never shared or moved stays sealed with its owner's data
  key, as before.

So a copy of the database alone opens nothing without a password, a live session cookie, an access
token, a token of a connected app or a share link.

**Stored in the clear:** usernames, display names, profile pictures, roles, account status and ban
reasons, organization membership, roles and policies, who has access to which board and how, record
ids, sizes, version numbers, timestamps, spending figures and limits, the last four characters of
shared keys, the audit log, and, of apps that signed in, the name each gave itself, the addresses it
registered and which account it is connected to. Profile pictures can be fetched by anyone who knows the account's id,
without signing in.

**What it does not protect against.** This is encryption at rest, not end-to-end: the server receives
your password and sees your data in plain text while it handles your requests, so whoever controls
the running server can read it. In particular:

- a live board is held decrypted in the server's memory, with its board key, while anyone has it open
  (and for 30 seconds after the last person leaves);
- a shared API key is decrypted in the server's memory while a request that uses it is passed on;
- an administrator cannot read boards through the app, but can delete any account and with it every
  board it owns.

**Removing access does not re-encrypt.** Removing a member, deleting a link, leaving or removing
someone from an organization stops their access at the server at once, but the board keeps its key.
Someone who was removed and who also has a copy of the database from before (a backup, say) could still
decrypt the board with what they held then, including what was written to it later.

**A share link is a key.** Anyone holding the link can open the board, with the link's role, without
an account; forwarding it shares the board. It sits after the `#` in the address, so browsers do not
send it in requests or to other sites. The server keeps a hash of it and a copy encrypted with the
board key (so that the board's managers can copy the link again). Delete the link to cut everyone with
it off.

**An access token** can do whatever you can do with boards (read, and with a read and write token
change, every board you can open: your own, the ones shared with you, your organizations'), until it
is revoked; see [above](#connecting-a-coding-agent-mcp) for what it cannot do. Keep it like a password.

**A connected app** (one that [signed in](#connecting-claude-as-a-custom-connector-oauth)) holds the
same power as an access token of the kind you chose on the sign-in page, but only through the MCP
tools, and its tokens expire and renew themselves. Anyone can register an app with the server
without an account, under any name, so the name on the sign-in page proves nothing; what the server
does guarantee is where the code goes, which the page shows. Only allow a connection you started
yourself a moment ago. The sign-in page takes your password on QuickWB's own address and never passes
it on.

**Public keys are taken on trust.** When you invite someone, their board key copy is sealed to the
public key the server has for them; you cannot check that key yourself. Someone who can change the
database could put in a key of their own for later invitations. (Whenever the server uses your own
key pair, it checks the stored public key against your private key and refuses to go on when they
differ, so this does not go unnoticed for long once you use the app.)

Protect the transport with https. In the browser nothing about your account is stored except your
user name, the id of the board you had open, the session cookie and, after copying this browser's
board into an account, a fingerprint of what was copied (so that it is not offered again).

## File format

A `.qwb` file is JSON: `{ "app": "quickwb", "version": 1, "document": { "elements": [...], "camera": {...} },
"assets": [ { "id", "name", "mime", "data" }, ... ] }`, with images and attachments embedded as base64. Files are validated on load;
unknown or malformed data is dropped rather than trusted.

## Project structure

- `src/core/` data model (`types.ts`), store with undo history (and `remote.ts`: other people's live
  changes, rebased into the history), element geometry, camera math, serialization
- `src/render/` canvas renderer and board (grid, selection, overlays), image cache, clipping for extreme zooms
- `src/graph/` interactive 2D / 3D graphs; `src/math/` LaTeX typesetting (MathJax); `src/pdf/` PDF
  page rendering and annotated-PDF export; `src/home/` the home page and view routing
- `src/tools/` pointer, wheel and touch input, and the tool gestures (select, draw, crop, solve)
- `src/ui/` toolbar, menu, style panel, zoom controls, text editor, export bar, dialogs, shortcuts,
  solve chip and settings, avatars
- `src/solve/` the Solve tool: region capture, the Claude API request (official `@anthropic-ai/sdk`, loaded
  on first use; `keysource.ts` picks your own key or the server's proxy) with its prompt and answer
  schema, the expression compiler and curve sampler for graphs, the layout that turns an answer into
  board elements, and handwriting to LaTeX (`handwriting.ts`)
- `src/io/` import, clipboard, PNG / PDF export, `.qwb` files, autosave
- `src/account/` the browser side of accounts: API clients (`api*.ts`), loading and saving boards, the
  account page (`page/` the shell and its kit, `sections/` one file per section)
- `src/collab/` live boards: `livesync.ts` (keeping a board in step with the server's room),
  `liveboard.ts` (running it for an open board, view only), the presence of other people, the Share
  dialog, and the share-link (guest) page (`shareopen.ts`, `guestboard.ts`)
- `server/` the account API and production server (Node built-ins only, SQLite). `protocol.ts` and
  `protocol-*.ts` are the contracts shared with the browser; `liveops.ts` applies live operations, in
  the server's rooms and in the browser alike. `access.ts` decides who may open a board and with which
  key; `sharing.ts`, `orgs.ts`, `live.ts`, `aipool.ts` (shared keys and the AI proxy), `latex.ts`,
  `tokens.ts`, `mcp*.ts`, `oauth.ts` (signing an app in to the MCP endpoint; `oauth-page.ts` is its
  sign-in page) and `admin.ts` are the features; `render/` is the drawing process of the MCP
  tools, which runs the browser's own layout and renderer from `src/` (so the modules it loads must
  stay free of syntax Node cannot strip, such as constructor parameter properties)
- `MacOS/QuickWB/` the native Mac app (Swift, an Xcode project) with its own README, tools and tests
- `tests/` unit tests (Vitest, Node environment)
- `e2e/` end-to-end suites (`run.mjs` runs all: the local app there, `accounts.mjs`, `collab.mjs`; shared helpers in `harness.mjs`)

## Browser support

Built for current Chrome, Edge, Firefox and Safari on desktop and mobile, but tested in Chromium
only (the end-to-end suite runs in Chromium). Autosave needs IndexedDB; in private windows where it
is unavailable the app keeps working without it. Single-tab autosave uses Web Locks; without them
every tab saves.

## Known limitations

- A board only you can open, open in two tabs or devices, is not merged: the second one to save a
  change is told about the conflict. Shared boards are merged live.
- Live boards: undo can occasionally do nothing for a style change of yours when someone else changed
  another style property of the same element since.
- Removing someone from a board does not re-encrypt it (see [Security model](#security-model)).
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
