#!/bin/sh
# Rebuilds the JavaScript the app carries from the web app's sources (needs `npm install` in the repository root).
set -e
here=$(cd "$(dirname "$0")" && pwd)
cd "$here/../../.."
npx vite build -c "$here/web/vite.math.mjs"
npx vite build -c "$here/web/vite.field.mjs"
