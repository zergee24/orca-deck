#!/bin/bash
set -euo pipefail

root="$(cd "$(dirname "$0")/.." && pwd)"
node_bin="${ORCA_DECK_NODE_BIN:-$(command -v node || true)}"
if [[ -z "$node_bin" ]]; then
  for p in /opt/homebrew/bin/node /usr/local/bin/node "$HOME/.local/bin/node" /usr/bin/node; do
    if [[ -x "$p" ]]; then
      node_bin="$p"
      break
    fi
  done
fi
[[ -n "$node_bin" && -x "$node_bin" ]] || { echo "未找到 Node.js，请先安装 Node.js >= 22" >&2; exit 1; }

exec "$node_bin" --disable-warning=ExperimentalWarning "$root/server/manage.ts" open "$@"
