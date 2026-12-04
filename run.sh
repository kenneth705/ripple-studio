#!/usr/bin/env bash
# Ripple Studio launcher: checks the toolchain, installs deps on first run, starts the studio.
#   ./run.sh                 dev server on http://localhost:3100
#   PORT=3200 ./run.sh       another port
# FAL_KEY must come from the environment (e.g. exported from your secrets manager); it is never printed.
# FAL_AGENT_KEY (only for RIPPLE_RENDER=agent; falls back to FAL_KEY) also comes from the environment.
# Optional: RIPPLE_DATA_DIR (default ./data), RIPPLE_RENDER_QUALITY=draft|standard|high, RIPPLE_BACKEND=mock,
#           RIPPLE_RENDER=local (default: Hyperframes CLI on this machine) | agent (fal Agent sandbox) | endpoint.
set -euo pipefail
cd "$(dirname "$0")"

need() { command -v "$1" >/dev/null 2>&1 || { echo "error: $1 not found on PATH ($2)" >&2; exit 1; }; }
need node "install Node 22+"
need npm "comes with Node"
need ffmpeg "brew install ffmpeg"
need ffprobe "brew install ffmpeg"

major="$(node -p 'process.versions.node.split(".")[0]')"
if [ "$major" -lt 22 ]; then echo "error: Node $major found, need 22+" >&2; exit 1; fi

if [ ! -d node_modules ] || [ ! -e node_modules/.package-lock.json ]; then
  echo "installing dependencies (first run)..."
  npm install
fi

if [ -z "${FAL_AGENT_KEY:-}" ] && [ -z "${FAL_KEY:-}" ] && [ "${RIPPLE_BACKEND:-}" != "mock" ] && [ "${RIPPLE_RENDER:-local}" = "agent" ]; then
  echo "warning: neither FAL_AGENT_KEY nor FAL_KEY is set: renders (fal Agent) will fail." >&2
fi
if [ -z "${FAL_KEY:-}" ] && [ "${RIPPLE_BACKEND:-}" != "mock" ]; then
  echo "warning: FAL_KEY is not set. Cached projects still open and re-render, but new generations will fail." >&2
  echo "         Set FAL_KEY in your environment (e.g. from your secrets manager), or run RIPPLE_BACKEND=mock ./run.sh" >&2
fi

export RIPPLE_ROOT="${RIPPLE_ROOT:-$PWD}"
# QA off by default for speed; RIPPLE_QA=full ./run.sh turns it back on.
export RIPPLE_QA="${RIPPLE_QA:-off}"
echo "Ripple Studio → http://localhost:${PORT:-3100}  (data: ${RIPPLE_DATA_DIR:-$PWD/data})"
cd apps/studio
exec npx next dev --port "${PORT:-3100}"
