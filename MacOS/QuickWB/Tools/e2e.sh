#!/bin/sh
# Drives the real app against a throwaway server of its own (QuickWBTests/AppE2ETests.swift).
#
#   Tools/e2e.sh [-o <folder for pictures>] [-d <derived data>] [-e NAME=value]... [test ...]
#
# A test is a class or class/method of the QuickWBTests target; without one all of AppE2ETests runs. Build first:
#   xcodebuild build-for-testing -scheme QuickWB -destination 'platform=macOS,arch=arm64' -derivedDataPath <derived data>
# Several of these may run at the same time: each has a server and a storage folder of its own.
set -u
cd "$(dirname "$0")/.."
OUT= DD=${QUICKWB_DD:-}
set -- "$@"
while getopts o:d:e: flag; do
  case $flag in
    o) OUT=$OPTARG ;;
    d) DD=$OPTARG ;;
    e) export "TEST_RUNNER_$OPTARG" ;;
    *) exit 2 ;;
  esac
done
shift $((OPTIND - 1))
[ -n "$DD" ] || { echo "e2e.sh: name the derived data (-d or QUICKWB_DD)" >&2; exit 2; }
WORK=$(mktemp -d "${TMPDIR:-/tmp}/quickwb-e2e.XXXXXX") || exit 1
SERVER= GATE=
trap '[ -n "$GATE" ] && kill "$GATE" 2>/dev/null; [ -n "$SERVER" ] && kill "$SERVER" 2>/dev/null; rm -rf "$WORK"' EXIT
trap 'exit 1' INT TERM
node Tools/server/start.mjs --users alice,bob,carol --minutes 30 > "$WORK/server.json" 2> "$WORK/server.log" &
for _ in $(seq 100); do [ -s "$WORK/server.json" ] && break; sleep 0.2; done
[ -s "$WORK/server.json" ] || { cat "$WORK/server.log" >&2; exit 1; }
SERVER=$(sed 's/.*"pid":\([0-9]*\).*/\1/' "$WORK/server.json")
# The app reaches it through a door that a test can close: offline.
node Tools/server/gate.mjs "$(sed 's/.*"url":"\([^"]*\)".*/\1/' "$WORK/server.json")" > "$WORK/gate.json" 2>> "$WORK/server.log" &
GATE=$!
for _ in $(seq 50); do [ -s "$WORK/gate.json" ] && break; sleep 0.1; done
[ -s "$WORK/gate.json" ] || { cat "$WORK/server.log" >&2; exit 1; }
export TEST_RUNNER_QUICKWB_E2E="$(node -e '
  const [server, gate] = process.argv.slice(1).map((f) => JSON.parse(require("fs").readFileSync(f, "utf8")));
  console.log(JSON.stringify({ url: gate.url, control: gate.control, users: server.users }));' "$WORK/server.json" "$WORK/gate.json")"
export TEST_RUNNER_QUICKWB_SERVER="$(sed 's/.*"url":"\([^"]*\)".*/\1/' "$WORK/gate.json")"
export TEST_RUNNER_QUICKWB_COOKIES=memory
[ -n "$OUT" ] && mkdir -p "$OUT"
ONLY=
for t in "${@:-AppE2ETests}"; do ONLY="$ONLY -only-testing:QuickWBTests/$t"; done
xcodebuild test-without-building -parallel-testing-enabled NO -scheme QuickWB -destination 'platform=macOS,arch=arm64' -derivedDataPath "$DD" \
  -resultBundlePath "$WORK/result.xcresult" $ONLY > "$WORK/log" 2>&1
CODE=$?
grep -E "^Test Case .*(passed|failed|skipped)|TEST EXECUTE|: error:" "$WORK/log"
xcrun xcresulttool get test-results tests --path "$WORK/result.xcresult" 2>/dev/null | node -e '
  // The messages of what failed or was skipped are only in the result bundle.
  const walk = (n, name) => {
    if (n.nodeType === "Failure Message") console.log(`  ${name}: ${n.name}`);
    for (const c of n.children ?? []) walk(c, n.nodeType === "Test Case" ? n.name : name);
  };
  for (const n of JSON.parse(require("fs").readFileSync(0, "utf8")).testNodes) walk(n, "");'
if [ -n "$OUT" ]; then
  cp "$WORK/log" "$OUT/log.txt"
  # The app is sandboxed: its pictures come as attachments of the tests.
  xcrun xcresulttool export attachments --path "$WORK/result.xcresult" --output-path "$WORK/files" > /dev/null 2>&1
  node -e '
    const fs = require("fs"), [dir, out] = process.argv.slice(1);
    for (const t of JSON.parse(fs.readFileSync(dir + "/manifest.json", "utf8")))
      for (const a of t.attachments) if (/^qwb_/.test(a.suggestedHumanReadableName)) {
        const name = a.suggestedHumanReadableName.replace(/^qwb_/, "").replace(/_\d+_[0-9A-F-]{36}(\.\w+)$/, "$1");
        fs.copyFileSync(`${dir}/${a.exportedFileName}`, `${out}/${name}`);
        console.log(`  ${out}/${name}`);
      }' "$WORK/files" "$OUT"
fi
exit $CODE
