#!/bin/sh
# Builds syteline-mcp-server.mcpb, a one-click Claude Desktop extension, with production dependencies only.
set -eu
root=$(cd "$(dirname "$0")/.." && pwd)
stage=$(mktemp -d)
trap 'rm -rf "$stage"' EXIT
cd "$root"
npm run build
cp -R manifest.json .mcpbignore package.json package-lock.json README.md dist "$stage"/
[ -f LICENSE ] && cp LICENSE "$stage"/
(cd "$stage" && npm ci --omit=dev --ignore-scripts --silent)
npx -y @anthropic-ai/mcpb@2.1.2 pack "$stage" "$root/syteline-mcp-server.mcpb"
