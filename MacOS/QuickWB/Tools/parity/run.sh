#!/bin/sh
# Uses the board of the web page at random (Playwright, Chromium), does the same with mouse and keys in the real app, and
# compares the two after every step: elements, selection, tool, camera, text and caret, undo, style panel, context menu.
#
#   Tools/parity/run.sh -d <derived data with a test build> -o <folder> [-n <steps, 80>] [-c] <seed>...
#
# -c copies, cuts and pastes too. A seed gives the same steps every time; with a recording in <folder> only the app plays.
# Not every difference is a fault: fonts are a little wider or narrower, and a press exactly on the edge of a text may go either way.
set -u
cd "$(dirname "$0")/../.."
OUT= DD= STEPS=80 CLIP=
while getopts o:d:n:c flag; do
  case $flag in
    o) OUT=$OPTARG ;;
    d) DD=$OPTARG ;;
    n) STEPS=$OPTARG ;;
    c) CLIP=1 ;;
    *) exit 2 ;;
  esac
done
shift $((OPTIND - 1))
[ -n "$DD" ] && [ -n "$OUT" ] && [ $# -gt 0 ] || { echo "run.sh: -d <derived data> -o <folder> <seed>..." >&2; exit 2; }
mkdir -p "$OUT/app"
OUT=$(cd "$OUT" && pwd) DD=$(cd "$DD" && pwd)
SERVER= FILES=
trap '[ -n "$SERVER" ] && kill "$SERVER" 2>/dev/null; [ -n "$FILES" ] && kill "$FILES" 2>/dev/null' EXIT
trap 'exit 1' INT TERM
new=
for s in "$@"; do [ -s "$OUT/web-$s.json" ] || new="$new $s"; done
if [ -n "$new" ]; then
  rm -f "$OUT/server.json"
  node Tools/server/start.mjs --minutes 60 > "$OUT/server.json" 2> "$OUT/server.log" &
  for _ in $(seq 100); do [ -s "$OUT/server.json" ] && break; sleep 0.2; done
  [ -s "$OUT/server.json" ] || { cat "$OUT/server.log" >&2; exit 1; }
  SERVER=$(sed 's/.*"pid":\([0-9]*\).*/\1/' "$OUT/server.json")
  CLIP=$CLIP node Tools/parity/web.mjs "$(sed 's/.*"url":"\([^"]*\)".*/\1/' "$OUT/server.json")" "$OUT" "$STEPS" $new || exit 1
fi
PORT=$((20000 + $$ % 20000))
python3 -m http.server "$PORT" --bind 127.0.0.1 --directory "$OUT" > /dev/null 2>&1 &
FILES=$!
# Four apps at a time, each with some of the seeds.
echo "$@" | tr ' ' '\n' | xargs -n $((($# + 3) / 4)) | tr ' ' ',' | xargs -P 4 -I{} sh -c '
  Tools/e2e.sh -d "$1" -o "$2/run-$4" -e PARITY_URL="http://127.0.0.1:$3/" -e PARITY_SEEDS="$4" AppE2EParityTests 2>&1 | grep -E "failed|error" | cut -c1-500
  cp "$2/run-$4"/app-*.json "$2/app/" 2>/dev/null' sh "$DD" "$OUT" "$PORT" {}
node Tools/parity/compare.mjs "$OUT" "$OUT/app" "$@"
