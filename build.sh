#!/bin/sh
# Builds docs/engine.js and docs/engine.wasm. Needs Emscripten (em++) on the PATH.
set -e
cd "$(dirname "$0")"
em++ -std=c++20 -O2 -fexceptions -DMINIDB_PAGE_SIZE=512 engine/*.cpp web/api.cpp -o docs/engine.js \
  -sMODULARIZE -sEXPORT_NAME=createEngine -sENVIRONMENT=web,node -sALLOW_MEMORY_GROWTH -sSTACK_SIZE=1MB \
  -sEXPORTED_FUNCTIONS=_minidb_call -sEXPORTED_RUNTIME_METHODS=ccall
