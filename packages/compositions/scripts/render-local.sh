#!/bin/bash
# Local render helper: render-local.sh <template> <aspect 9x16|4x5|1x1> <quality draft|standard|high> [variables-json] [out-name]
# Writes packages/compositions/renders/<out-name or template-aspect-quality>.mp4 (gitignored).
set -euo pipefail
HERE="$(cd "$(dirname "$0")/.." && pwd)"
T="$1"; A="$2"; Q="$3"; VARS="${4:-}"; [ -z "$VARS" ] && VARS="{}"; NAME="${5:-$T-$A-$Q}"
case "$A" in 9x16) ROOT=index.html;; 4x5) ROOT=index-4x5.html;; 1x1) ROOT=index-1x1.html;; *) echo "bad aspect $A"; exit 2;; esac
export HYPERFRAMES_NO_TELEMETRY=1 HYPERFRAMES_NO_UPDATE_CHECK=1 HYPERFRAMES_NO_AUTO_INSTALL=1
mkdir -p "$HERE/renders"
cd "$HERE/templates/$T"
START=$(date +%s)
npx --yes hyperframes@0.9.13 render --composition "$ROOT" --quality "$Q" --strict-variables --variables "$VARS" \
  -o "$HERE/renders/$NAME.mp4" > "$HERE/renders/$NAME.log" 2>&1 || { tail -20 "$HERE/renders/$NAME.log"; exit 1; }
END=$(date +%s)
DUR=$(ffprobe -v error -show_entries format=duration -of csv=p=0 "$HERE/renders/$NAME.mp4")
SIZE=$(ffprobe -v error -select_streams v:0 -show_entries stream=width,height -of csv=p=0:s=x "$HERE/renders/$NAME.mp4")
echo "$NAME  ${SIZE}  ${DUR}s  wall $((END-START))s  $(grep -Eo 'rendered in [0-9.]+s' "$HERE/renders/$NAME.log" | tail -1)"
