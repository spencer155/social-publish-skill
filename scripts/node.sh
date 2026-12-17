#!/bin/bash
# 定位 Node.js 22+：优先用 WorkBuddy 自带的版本（小白无需自己安装）
NODE=""
for p in "$HOME"/.workbuddy/binaries/node/versions/*/bin/node; do
  if [ -x "$p" ]; then NODE="$p"; break; fi
done
if [ -z "$NODE" ]; then
  NODE=$(command -v node 2>/dev/null || true)
fi
if [ -z "$NODE" ]; then
  echo "ERROR: Node.js 22+ not found. Install WorkBuddy which bundles Node." >&2
  exit 1
fi
exec "$NODE" "$@"
