#!/usr/bin/env bash
# Update the vendored viem fork to the current feat/eip-8130 tip, rebuild only
# if it actually moved. Run at the start of each work session — the fork is
# under active development and a stale clone silently changes 8130 behavior
# (see FEEDBACK.md, 2026-07-22). Cheap no-op when already at tip.
set -euo pipefail

FORK_DIR="$(cd "$(dirname "$0")/.." && pwd)/vendor/viem-fork"
BRANCH="feat/eip-8130"

if [ ! -d "$FORK_DIR/.git" ]; then
  echo "fork not found at $FORK_DIR — see README.md for the initial clone+build steps" >&2
  exit 1
fi

cd "$FORK_DIR"
local_head="$(git rev-parse HEAD)"
remote_head="$(git ls-remote origin "refs/heads/$BRANCH" | cut -f1)"

echo "local : $local_head"
echo "remote: $remote_head"

if [ "$local_head" = "$remote_head" ]; then
  echo "up to date — no rebuild needed"
  exit 0
fi

echo "branch moved — updating and rebuilding…"
git fetch --depth 50 origin "$BRANCH"
git reset --hard "origin/$BRANCH"
npx -y pnpm@10.33.2 install --ignore-scripts
npx -y pnpm@10.33.2 run build
echo "fork updated to $(git rev-parse --short HEAD) and rebuilt"
