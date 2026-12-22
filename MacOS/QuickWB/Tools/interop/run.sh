#!/bin/sh
# Builds the app's command-line live client and runs converge.mjs with it: Tools/interop/run.sh --seeds 200
cd "$(dirname "$0")/../../../.." || exit 1
client=$(MacOS/QuickWB/Tools/liveclient/build.sh) || exit 1
exec node --disable-warning=ExperimentalWarning --experimental-strip-types --import ./server/render/register.mjs \
  MacOS/QuickWB/Tools/interop/converge.mjs --client "$client" "$@"
