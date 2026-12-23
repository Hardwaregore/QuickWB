# QuickWB for macOS

The native Mac app of [QuickWB](../../README.md): the same boards, accounts, sharing and server as the web app, with
pressure and tilt for a [drawing tablet](#drawing-tablet). People in a browser and people in the app work on the same live
board. It is written in Swift with AppKit and SwiftUI and has no package dependencies; formulas are set by the web app's own
MathJax and typed with its MathLive, which the app carries with it.

What the features do is described in the [web app's README](../../README.md); this page has only what is special to the Mac.

## Build and run

Needs macOS 26.5 or later; it was made with Xcode 26.6. Open `QuickWB.xcodeproj` and press Run. An app to keep:

```sh
xcodebuild archive -scheme QuickWB -destination 'generic/platform=macOS' -archivePath QuickWB.xcarchive
```

`QuickWB.xcarchive/Products/Applications/QuickWB.app` runs on Apple silicon and Intel. It is signed ad hoc, which is enough for
yourself; to give it to other people it needs a developer team in Signing & Capabilities, a Developer ID signature and
notarization.

The app is sandboxed: it may use the network as a client and the files you pick, nothing else. Boards made without an account
are in `~/Library/Containers/com.hardwaregore.QuickWB/Data/Library/Application Support/QuickWB`.

## The server

The app starts with `https://quickwb.wenqian.org`. To use your own server, open **Settings > General > Server**, enter its
address, press *Check*, then *Use This Server...*. This signs you out, and the app quits and opens again. Boards kept on this
Mac stay. Plain `http` is accepted only for this Mac (`localhost`), private network addresses and names that end in `.local`.

To try something without your own boards, settings and session, start the server of this repository (`npm start`, port 4173)
and the app with these variables; it then remembers nothing of yours and leaves it alone:

| Variable | Meaning |
| --- | --- |
| `QUICKWB_SERVER` | The address of the server |
| `QUICKWB_STORAGE` | Another folder for boards and settings, inside the app's container |
| `QUICKWB_COOKIES=memory` | The sign-in lasts until the app quits |

```sh
open -n -a <path to>/QuickWB.app --env QUICKWB_SERVER=http://localhost:4173 --env QUICKWB_COOKIES=memory \
  --env QUICKWB_STORAGE="$HOME/Library/Containers/com.hardwaregore.QuickWB/Data/tmp/try" --args -ApplePersistenceIgnoreState YES
```

## Drawing tablet

A pen tablet or pen display works as soon as its driver does; there is nothing to switch on. The guide below was written
for the **Wacom One 12 (DTC121)**, other tablets are set up in the same way.

**What the pen does.** With the pencil tool (in the list of the pen's button, or Shift+P), pressing harder draws wider:
a normal hand gives the width you chose, a light one down to 0.3 of it, a heavy one up to 1.9 times. A pen laid on its
side (more than about 45 degrees) draws broad strokes across its lean, for shading; how you hold it for writing makes no
difference. The pen tool, the highlighter and everything drawn with a mouse stay even. People who open the board in a
browser see the same strokes.

**Set up the tablet once** (Wacom Center, with macOS 26.3 or later and driver 6.4.13 or later: older pairs make small dots
and the first touch unreliable).

| In Wacom Center | Set it to | Why |
| --- | --- | --- |
| Pen, tip | Click | Any other action does not draw |
| Pen, Tip Sensitivity | The middle | QuickWB has a curve of its own; change that one first |
| Pen, side buttons | Right click, or another click | "Disabled" can hide the button from QuickWB |
| Pen, advanced, pen button mode | Hover click | The buttons work without touching the glass |
| Display, calibration | Do it once | The ink then lies under the tip |

If a pen does nothing at all, look in System Settings > Privacy & Security > Accessibility and Input Monitoring: the Wacom
entries have to be on.

**Then try it in QuickWB**, Settings > Pen. The pad at the top shows pressure, tilt and the held side button as QuickWB
gets them, and strokes on it change as you move the sliders.

- *Response* and *Fine tuning*: how hard you press for the chosen width. Soft if your lines are too thin, Firm if they are
  too wide.
- *Thinnest* and *Thickest*: how far a light and a heavy hand go. Bring both close to 1 for calm, almost even lines.
- *Tilt*: how broad the pen's side draws, or off.
- *Side buttons*: "Tablet setting" leaves the button to Wacom Center (a right click opens the menu). "Erase while held"
  and "Pan while held" belong to QuickWB; panning needs no contact with the glass.

A side button can also hold any other tool: give it a keystroke in Wacom Center, `E` or `H` for example, and turn on *Hold*
for that tool in Settings > Shortcuts. The tool is active while the button is down, and the one before comes back. Space
always pans. The pad in Settings > Pen names the key that arrives.

With a button already held as the pen comes near, the tablet may report an eraser instead of sending the key. QuickWB then
pans if the pen has sent Space before, so press the pan button once with the pen near the glass; or set the upper button to
"Pan while held". If your pen has a real eraser end, turn on *The pen has an eraser end*.

**Good to know.** While the pen touches the glass, and a quarter of a second longer, the mouse and the trackpad are
ignored, so a resting hand does no harm. Otherwise use both together: the pen draws, two fingers on the trackpad scroll
and pinch. Control and a tap opens the menu, two taps edit a text (with the select tool). A real eraser end erases
whichever tool is chosen.

## Differences from the web app

- **Windows instead of tabs.** Every window has a board, a theme and an undo history of its own (File > New Window). `.qwb`
  files open from Finder, and `quickwb://` links or File > Open Link... open share links and boards.
- **Settings and menus of a Mac app.** The commands are in the menu bar too; Settings holds the pen, the scroll wheel, the
  shortcuts and the server. Keys that a browser keeps for itself, such as Cmd+W and Cmd+N, do what they do in every Mac app.
- **Scrolling is not guessed.** The Mac says whether fingers (a trackpad, a Magic Mouse) or a wheel scrolled: fingers pan, a wheel
  zooms. Settings can fix it to one of the two, as on the web.
- **Pictures** in HEIC, TIFF, JPEG 2000 and PSD can be added; the app converts them, so that browsers can show them.
- **Text** is set in the Mac's fonts. A line may break a word earlier or later than in a browser with other fonts, as it does
  between two browsers.
- **Your own Claude API key** is kept in the keychain of this Mac when you are signed out, not in browser storage.
- Boards kept on this Mac without an account are not the ones a browser keeps. `.qwb` files move them, or an account: signing in
  offers to copy them.

## Tests

They need Node and, in the root of the repository, `npm install`, `npm run build` and `npx playwright install chromium`.

```sh
Tools/testall.sh                 # everything, about 5 minutes; -o <folder> keeps pictures and logs, --release tests the optimised app
Tools/testall.sh --list          # the runs; --only <names> takes some of them
Tools/check.sh                   # only type-checks the sources, in seconds
Tools/interop/run.sh --seeds 60  # app and web clients edit random boards over a bad network and must end up the same
Tools/parity/run.sh              # uses the web page at random, does the same in the app and compares (see the file)
```

The tests run inside the real app on servers of their own on 127.0.0.1. They never touch your boards, settings, session or
clipboard, nor the real server or the Claude API. Three of them need the screen on and unlocked; without that `testall.sh` ends
NOT GREEN and names them. Do not start the app or an `.xctestrun` for tests by other means without the variables above: the bare
app is your own, with your server.

| Folder | What is in it |
| --- | --- |
| `QuickWB/Core`, `Math`, `Graph`, `Render`, `PDF` | The board without a window: elements, formulas, graphs, drawing, PDF pages |
| `QuickWB/Board` | The canvas, its tools, the pen |
| `QuickWB/Net`, `Sync`, `Share` | The server's API, saving, live boards |
| `QuickWB/Solve`, `IO` | The Solve tool; import, export, clipboard, boards of this Mac |
| `QuickWB/UI`, `Home`, `Account`, `App` | Everything around the board, and the windows |
| `QuickWBTests` | The tests; `Fixtures` holds what the web app's own code answered (`Tools/golden/run.sh` makes it anew) |
| `QuickWB/Resources` | MathJax and MathLive, made from the web app's sources by `Tools/build-web-bundles.sh` |
