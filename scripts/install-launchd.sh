#!/bin/bash
set -euo pipefail
umask 077

root="$(cd "$(dirname "$0")/.." && pwd)"
uid="$(id -u)"
label="${ORCA_DECK_LAUNCHD_LABEL:-com.orca-deck}"
dry_run=0
lan_arg=""

while [[ $# -gt 0 ]]; do
  case "$1" in
    --dry-run)
      dry_run=1
      shift
      ;;
    -h|--help)
      cat <<'EOF'
用法：bash scripts/install-launchd.sh [--dry-run] [Mac 局域网 IPv4]

不传 IP 时自动探测当前 Mac 活跃局域网 IPv4（优先默认路由网卡与 en0/en1）。
可选环境变量：
  ORCA_DECK_LAN            手动指定局域网 IPv4
  ORCA_DECK_NODE_BIN       手动指定 node 可执行文件路径（需 Node.js >= 22）
  ORCA_BIN                 手动指定 orca CLI 路径
  ORCA_DECK_ADB_PATH       手动指定 adb 路径（兼容 ORCA_DECK_ADB_BIN）
  ORCA_DECK_ADB_BIN        手动指定 adb 路径（ORCA_DECK_ADB_PATH 的兼容别名）
  ORCA_DECK_LAUNCHD_LABEL  自定义 LaunchAgent label（默认 com.orca-deck）
EOF
      exit 0
      ;;
    -*)
      echo "未知参数：$1" >&2
      exit 1
      ;;
    *)
      if [[ -n "$lan_arg" ]]; then
        echo "用法：bash scripts/install-launchd.sh [--dry-run] [Mac 局域网 IPv4]" >&2
        exit 1
      fi
      lan_arg="$1"
      shift
      ;;
  esac
done

[[ "$label" =~ ^[A-Za-z0-9._-]+$ ]] || { echo "非法 LaunchAgent label：$label" >&2; exit 1; }

detect_lan_ip() {
  local iface ip
  iface="$(/sbin/route -n get default 2>/dev/null | /usr/bin/awk '/interface:/{print $2; exit}')" || true
  if [[ -n "${iface:-}" ]]; then
    ip="$(/usr/sbin/ipconfig getifaddr "$iface" 2>/dev/null || true)"
    if [[ -n "$ip" && "$ip" != 127.* && "$ip" != 169.254.* ]]; then
      printf '%s\n' "$ip"
      return 0
    fi
  fi
  for iface in en0 en1 en2 en3 en4 en5 en6 en7 en8; do
    ip="$(/usr/sbin/ipconfig getifaddr "$iface" 2>/dev/null || true)"
    if [[ -n "$ip" && "$ip" != 127.* && "$ip" != 169.254.* ]]; then
      printf '%s\n' "$ip"
      return 0
    fi
  done
  ip="$(/sbin/ifconfig | /usr/bin/awk '$1=="inet" && $2!="127.0.0.1" && $2 !~ /^169\.254\./ {print $2; exit}')"
  if [[ -n "$ip" ]]; then
    printf '%s\n' "$ip"
    return 0
  fi
  return 1
}

resolve_node() {
  local candidate resolved
  if [[ -n "${ORCA_DECK_NODE_BIN:-}" && -x "${ORCA_DECK_NODE_BIN}" ]]; then
    candidate="${ORCA_DECK_NODE_BIN}"
  elif command -v node >/dev/null 2>&1; then
    candidate="$(command -v node)"
  else
    local candidates=(
      "$HOME/.local/bin/node"
      /opt/homebrew/bin/node
      /usr/local/bin/node
      "$HOME/.volta/bin/node"
      "$HOME/.nvm/current/bin/node"
      "$HOME/.local/share/fnm/aliases/default/bin/node"
      "$HOME/Library/Application Support/fnm/aliases/default/bin/node"
      "$HOME/.asdf/shims/node"
      "$HOME/.local/share/mise/shims/node"
      /usr/bin/node
    )
    local p
    for p in "${candidates[@]}"; do
      if [[ -x "$p" ]]; then
        candidate="$p"
        break
      fi
    done
    if [[ -z "${candidate:-}" && -d "$HOME/.nvm/versions/node" ]]; then
      candidate="$(ls -1d "$HOME/.nvm/versions/node"/v*/bin/node 2>/dev/null | sort -V | tail -n 1 || true)"
    fi
    if [[ -z "${candidate:-}" ]]; then
      for dir in "$HOME/.local/share/fnm/node-versions" "$HOME/Library/Application Support/fnm/node-versions"; do
        if [[ -d "$dir" ]]; then
          candidate="$(ls -1d "$dir"/v*/installation/bin/node 2>/dev/null | sort -V | tail -n 1 || true)"
          [[ -n "${candidate:-}" ]] && break
        fi
      done
    fi
  fi
  [[ -n "${candidate:-}" && -x "$candidate" ]] || return 1
  resolved="$("$candidate" -p 'process.execPath' 2>/dev/null || true)"
  if [[ -n "$resolved" && -x "$resolved" ]]; then
    printf '%s\n' "$resolved"
  else
    printf '%s\n' "$candidate"
  fi
}

resolve_orca() {
  if [[ -n "${ORCA_BIN:-}" && -x "${ORCA_BIN}" ]]; then
    printf '%s\n' "${ORCA_BIN}"
    return 0
  fi
  if command -v orca >/dev/null 2>&1; then
    command -v orca
    return 0
  fi
  local p
  for p in \
    /Applications/Orca.app/Contents/Resources/bin/orca \
    "$HOME/Applications/Orca.app/Contents/Resources/bin/orca" \
    /opt/homebrew/bin/orca \
    /usr/local/bin/orca; do
    if [[ -x "$p" ]]; then
      printf '%s\n' "$p"
      return 0
    fi
  done
  return 1
}

resolve_adb() {
  if [[ -n "${ORCA_DECK_ADB_PATH:-}" && -x "${ORCA_DECK_ADB_PATH}" ]]; then
    printf '%s\n' "${ORCA_DECK_ADB_PATH}"
    return 0
  fi
  if [[ -n "${ORCA_DECK_ADB_BIN:-}" && -x "${ORCA_DECK_ADB_BIN}" ]]; then
    printf '%s\n' "${ORCA_DECK_ADB_BIN}"
    return 0
  fi
  if command -v adb >/dev/null 2>&1; then
    command -v adb
    return 0
  fi
  local p
  for p in \
    "${ANDROID_HOME:+${ANDROID_HOME}/platform-tools/adb}" \
    "${ANDROID_SDK_ROOT:+${ANDROID_SDK_ROOT}/platform-tools/adb}" \
    "$HOME/Library/Android/sdk/platform-tools/adb" \
    "$HOME/Android/Sdk/platform-tools/adb" \
    /opt/homebrew/bin/adb \
    /usr/local/bin/adb \
    /opt/homebrew/share/android-commandlinetools/platform-tools/adb \
    /usr/local/share/android-commandlinetools/platform-tools/adb \
    /usr/bin/adb; do
    if [[ -n "$p" && -x "$p" ]]; then
      printf '%s\n' "$p"
      return 0
    fi
  done
  return 1
}

build_path() {
  local result="" entry
  for entry in "$@"; do
    [[ -n "$entry" ]] || continue
    case ":$result:" in
      *":$entry:"*) ;;
      *) result="${result:+$result:}$entry" ;;
    esac
  done
  printf '%s\n' "$result"
}

lan="${lan_arg:-${ORCA_DECK_LAN:-}}"
if [[ -z "$lan" ]]; then
  lan="$(detect_lan_ip || true)"
fi
[[ -n "$lan" ]] || { echo '未能自动探测当前 Mac 的局域网 IPv4，请手动传参：bash scripts/install-launchd.sh <Mac 局域网 IPv4>' >&2; exit 1; }
/sbin/ifconfig | /usr/bin/awk '$1=="inet" && $2!="127.0.0.1"{print $2}' | /usr/bin/grep -Fxq "$lan" || {
  echo "指定 IPv4 ($lan) 未配置在当前 Mac 上" >&2
  exit 1
}

node_bin="$(resolve_node || true)"
[[ -n "$node_bin" ]] || { echo '未找到 Node.js，请先安装 Node.js >= 22（推荐 24）或设置 ORCA_DECK_NODE_BIN' >&2; exit 1; }
node_ver="$("$node_bin" -p 'process.versions.node')"
node_major="${node_ver%%.*}"
node_minor="${node_ver#*.}"
node_minor="${node_minor%%.*}"
if (( node_major < 22 )); then
  echo "当前 Node.js 版本为 v$node_ver ($node_bin)，需要 Node.js >= 22（推荐 24）" >&2
  exit 1
fi

orca_bin="$(resolve_orca || true)"
adb_bin="$(resolve_adb || true)"

node_dir="$(dirname "$node_bin")"
orca_dir=""
adb_dir=""
[[ -n "$orca_bin" ]] && orca_dir="$(dirname "$orca_bin")"
[[ -n "$adb_bin" ]] && adb_dir="$(dirname "$adb_bin")"

launch_path="$(build_path \
  "$orca_dir" \
  /Applications/Orca.app/Contents/Resources/bin \
  "$node_dir" \
  "$adb_dir" \
  "$HOME/.local/bin" \
  "$HOME/Library/Android/sdk/platform-tools" \
  /opt/homebrew/bin \
  /usr/local/bin \
  /usr/bin \
  /bin)"

target="$HOME/Library/LaunchAgents/${label}.plist"
if (( dry_run == 0 )); then
  if [[ -e "$target" ]]; then
    echo "已安装 $target，请先卸载后再重装：" >&2
    echo "  launchctl bootout gui/${uid}/${label} 2>/dev/null || true && rm -f \"$target\"" >&2
    exit 1
  fi
  existing_other="$(ls -1 "$HOME/Library/LaunchAgents"/*.orca-deck.plist 2>/dev/null | /usr/bin/grep -Fxv "$target" | head -n 1 || true)"
  if [[ -n "$existing_other" ]]; then
    echo "检测到已有 ORCA DECK LaunchAgent ($existing_other)，为避免冲突已中止。" >&2
    echo "如需迁移，请先卸载旧服务，或显式设置 ORCA_DECK_LAUNCHD_LABEL。" >&2
    exit 1
  fi
  [[ -f "$root/dist/index.html" ]] || { echo '请先运行 npm ci && npm run build' >&2; exit 1; }
fi

logs="$HOME/.config/orca-deck/logs"
if (( dry_run == 1 )); then
  tmp="$(mktemp "${TMPDIR:-/tmp}/.orca-deck-plist.XXXXXX")"
else
  mkdir -p "$HOME/Library/LaunchAgents" "$logs"
  tmp="$(mktemp "$HOME/Library/LaunchAgents/.orca-deck.XXXXXX")"
fi
trap 'rm -f "$tmp"' EXIT

cp "$root/scripts/com.orca-deck.plist" "$tmp"
/usr/bin/plutil -replace Label -string "$label" "$tmp"
need_strip=0
if (( node_major == 22 && node_minor < 18 )); then
  need_strip=1
fi
prog_json="$("$node_bin" -e '
  const [nodeBin, needStrip] = process.argv.slice(1)
  const args = [nodeBin, "--disable-warning=ExperimentalWarning"]
  if (needStrip === "1") args.push("--experimental-strip-types")
  args.push("server/index.ts")
  process.stdout.write(JSON.stringify(args))
' "$node_bin" "$need_strip")"
/usr/bin/plutil -replace ProgramArguments -json "$prog_json" "$tmp"
/usr/bin/plutil -replace WorkingDirectory -string "$root" "$tmp"
/usr/bin/plutil -replace EnvironmentVariables.HOME -string "$HOME" "$tmp"
/usr/bin/plutil -replace EnvironmentVariables.PATH -string "$launch_path" "$tmp"
/usr/bin/plutil -replace EnvironmentVariables.ORCA_DECK_LAN -string "$lan" "$tmp"
if [[ -n "$orca_bin" && "$orca_bin" != "/Applications/Orca.app/Contents/Resources/bin/orca" ]]; then
  /usr/bin/plutil -insert EnvironmentVariables.ORCA_BIN -string "$orca_bin" "$tmp"
fi
if [[ -n "${ORCA_DECK_ADB_PATH:-}" && -n "$adb_bin" ]]; then
  /usr/bin/plutil -insert EnvironmentVariables.ORCA_DECK_ADB_PATH -string "$adb_bin" "$tmp"
elif [[ -n "${ORCA_DECK_ADB_BIN:-}" && -n "$adb_bin" ]]; then
  /usr/bin/plutil -insert EnvironmentVariables.ORCA_DECK_ADB_BIN -string "$adb_bin" "$tmp"
fi
/usr/bin/plutil -replace StandardOutPath -string "$logs/stdout.log" "$tmp"
/usr/bin/plutil -replace StandardErrorPath -string "$logs/stderr.log" "$tmp"
/usr/bin/plutil -lint "$tmp"

echo "ORCA DECK LaunchAgent 配置："
echo "  Label: $label (gui/${uid})"
echo "  LAN:   $lan (https://${lan}:3721 / USB http://localhost:3722)"
echo "  Node:  $node_bin (v${node_ver})"
echo "  Orca:  ${orca_bin:-未检测到（请确认已安装 Orca App）}"
echo "  ADB:   ${adb_bin:-未检测到（无线局域网模式免 adb）}"

if (( dry_run == 1 )); then
  cat "$tmp"
  exit 0
fi

"$root/scripts/certs.sh" "$lan"
ln "$tmp" "$target"
if ! /bin/launchctl bootstrap "gui/${uid}" "$target"; then
  rm -f "$target"
  exit 1
fi
/bin/launchctl print "gui/${uid}/${label}" | /usr/bin/grep -E 'state =|pid =|last exit code'
echo "已启动常驻服务。下一步生成配对码：npm run manage -- pair"
