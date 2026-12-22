#!/bin/sh
# Runs unit tests against only the source folders they need, in a private build directory, so that work in
# progress elsewhere cannot break them:
#   Tools/lanetest.sh <lane> "<source folders>" "<test files or globs in QuickWBTests>" [swift test --filter]
# e.g. Tools/lanetest.sh geometry "Core Math" "Geometry*.swift Elements*.swift"
# App/Resources.swift and Resources/ are always included, as are QuickWBTests/Support*.swift and Fixtures/.
set -e
cd "$(dirname "$0")/.."
root=$(pwd)
lane=$1; folders=$2; tests=$3; filter=$4
dir=$(cd ../.. && pwd)/.claude/macos/lanes/$lane
mkdir -p "$dir/Sources/QuickWB/App" "$dir/Tests/QuickWBTests"
cat > "$dir/Package.swift" <<'PKG'
// swift-tools-version: 6.2
import PackageDescription
let settings: [SwiftSetting] = [
  .swiftLanguageMode(.v5), .enableUpcomingFeature("MemberImportVisibility"),
  .enableUpcomingFeature("InferIsolatedConformances"), .enableUpcomingFeature("NonisolatedNonsendingByDefault"),
]
let package = Package(
  name: "QuickWB", platforms: [.macOS("26.0")],
  targets: [
    .target(name: "QuickWB", path: "Sources/QuickWB", resources: [.copy("Resources")], swiftSettings: settings),
    .testTarget(name: "QuickWBTests", dependencies: ["QuickWB"], path: "Tests/QuickWBTests", resources: [.copy("Fixtures")], swiftSettings: settings),
  ])
PKG
for d in "$dir"/Sources/QuickWB/*/; do
  name=$(basename "$d")
  case " $folders App Resources " in *" $name "*) ;; *) rm -rf "$d" ;; esac
done
for f in $folders; do mkdir -p "$dir/Sources/QuickWB/$f"; rsync -a --delete "$root/QuickWB/$f/" "$dir/Sources/QuickWB/$f/"; done
case " $folders " in *" App "*) ;; *) rsync -a --delete --include='Resources.swift' --exclude='*' "$root/QuickWB/App/" "$dir/Sources/QuickWB/App/" ;; esac
rsync -a --delete "$root/QuickWB/Resources/" "$dir/Sources/QuickWB/Resources/"
rsync -a --delete "$root/QuickWBTests/Fixtures/" "$dir/Tests/QuickWBTests/Fixtures/"
find "$dir/Tests/QuickWBTests" -maxdepth 1 -name '*.swift' -delete
( cd "$root/QuickWBTests" && for t in $tests; do cp -p "$t" "$dir/Tests/QuickWBTests/"; done; for s in Support*.swift; do [ -e "$s" ] && cp -p "$s" "$dir/Tests/QuickWBTests/"; done; true )
cd "$dir"
if [ -n "$filter" ]; then set -- --filter "$filter"; else set --; fi
swift test -j 4 "$@" 2>&1 | grep -vE '^\[[0-9]+/[0-9]+\]|^Building for|^Build complete|passed \(|^Test Suite .* started|started\.$|◇ ' | tail -${LINES_MAX:-60}
