#!/bin/sh
# Builds the Xcode test target and runs every test of it inside the real app, in several runs side by side, each with
# what it needs (servers of its own on 127.0.0.1, folders, a fake Claude API). Ends with a short summary; exit code 0
# only when every test ran somewhere and none failed.
#
#   Tools/testall.sh                      everything
#   Tools/testall.sh -o <folder>          also keeps the pictures and logs there, to look at
#   Tools/testall.sh --only e2e,sockets   only the runs whose name starts so (--list: their names)
#   -d <derived data>   where to build (default ~/Library/Caches/QuickWB-testall, may be deleted)     --no-build
#   -j <n>              runs at the same time (default 5)     --random   tests in random order     --clean   build anew
#   --release           the optimised app instead of the debug one
#
# Three tests need the screen on and the Mac unlocked; without that the end is NOT GREEN and names them.
#
# The user's boards, settings, session and clipboard and the real server are never touched: see testall/run.mjs.
exec node "$(dirname "$0")/testall/run.mjs" "$@"
