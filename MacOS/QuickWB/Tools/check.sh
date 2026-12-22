#!/bin/sh
# Type-checks every app source together and prints the errors, optionally only those of the given folders/files:
#   Tools/check.sh                   everything
#   Tools/check.sh Render Core/Text  only messages about paths containing one of these
# WARN=1 also prints warnings.
cd "$(dirname "$0")/.." || exit 1
out=$(find QuickWB -name '*.swift' -print0 | xargs -0 xcrun swiftc -typecheck -continue-building-after-errors -parse-as-library -swift-version 5 \
  -enable-upcoming-feature MemberImportVisibility -enable-upcoming-feature InferIsolatedConformances \
  -enable-upcoming-feature NonisolatedNonsendingByDefault -enable-upcoming-feature GlobalActorIsolatedTypesUsability \
  -enable-upcoming-feature DisableOutwardActorInference -enable-upcoming-feature InferSendableFromCaptures \
  -D DEBUG -module-name QuickWB -target arm64-apple-macos26.5 -sdk "$(xcrun --show-sdk-path)" 2>&1)
kinds='error:'
[ -n "$WARN" ] && kinds='error:|warning:'
lines=$(printf '%s\n' "$out" | grep -E "$kinds" | sort -u)
if [ $# -gt 0 ]; then
  pattern=$(printf '%s|' "$@"); pattern=${pattern%|}
  mine=$(printf '%s\n' "$lines" | grep -E "QuickWB/($pattern)")
  other=$(printf '%s\n' "$lines" | grep -vE "QuickWB/($pattern)" | grep -c .)
  [ -n "$mine" ] && printf '%s\n' "$mine"
  echo "-- $(printf '%s' "$mine" | grep -c .) for you, $other elsewhere (other people's work in progress)"
  [ -z "$mine" ]
else
  [ -n "$lines" ] && printf '%s\n' "$lines"
  echo "-- $(printf '%s' "$lines" | grep -c .) messages"
  [ -z "$lines" ]
fi
