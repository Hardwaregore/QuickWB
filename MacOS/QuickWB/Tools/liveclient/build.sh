#!/bin/sh
# Builds the command-line live client from the app's own sources (Core, Math, Net, Sync and what they use) and prints its path.
#   Tools/liveclient/build.sh
set -e
cd "$(dirname "$0")/../.."
dir=$(cd ../.. && pwd)/.claude/macos/lanes/liveclient
mkdir -p "$dir"
out="$dir/liveclient"
list="$dir/sources"
{ find QuickWB/Core QuickWB/Math QuickWB/Net QuickWB/Sync -name '*.swift'; echo QuickWB/App/Resources.swift; echo QuickWB/Render/SeeThrough.swift; echo Tools/liveclient/main.swift; } | sort > "$list"
if [ ! -x "$out" ] || [ -n "$(find $(cat "$list") Tools/liveclient/build.sh -newer "$out" | head -1)" ]; then
  xargs xcrun swiftc -O -whole-module-optimization -swift-version 5 \
    -enable-upcoming-feature MemberImportVisibility -enable-upcoming-feature InferIsolatedConformances \
    -enable-upcoming-feature NonisolatedNonsendingByDefault \
    -module-name QuickWBLiveClient -target arm64-apple-macos26.0 -suppress-warnings -o "$out" < "$list" >&2
fi
echo "$out"
