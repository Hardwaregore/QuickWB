#!/bin/sh
# Runs golden generators: they import the web app's own TypeScript and write QuickWBTests/Fixtures/*.json, which
# the Swift tests compare against. Tools/golden/run.sh geometry   (or no name: every *.gen.mjs)
cd "$(dirname "$0")/../../../.." || exit 1
g=MacOS/QuickWB/Tools/golden
for f in $([ $# -gt 0 ] && for n in "$@"; do echo "$g/$n.gen.mjs"; done || ls $g/*.gen.mjs); do
  node --disable-warning=ExperimentalWarning --experimental-strip-types --import ./server/render/register.mjs "$f" || exit 1
done
