#!/bin/bash
set -euo pipefail
umask 077

root="$(cd "$(dirname "$0")/.." && pwd)"
uid="$(id -u)"
label="${ORCA_DECK_LAUNCHD_LABEL:-com.orca-deck}"
config_dir="${ORCA_DECK_DIR:-$HOME/.config/orca-deck}"
dry_run=0
skip_build=0
mode_arg=""
usb_port_arg=""
lan_arg=""

usage() {
  cat <<'EOF'
用法：bash scripts/install-launchd.sh [--mode adb|browser] [--port 3722] [--skip-build] [--dry-run] [Mac 局域网 IPv4]

运行模式：
  adb      ADB 平板副屏模式（USB adb reverse 自动保活 + 局域网 HTTPS，适合 Android 平板副屏）
  browser  本机浏览器模式（纯本机 http://localhost:3722，免 ADB、免证书，直接在电脑浏览器/副屏窗口打开）

说明：
  - 在交互终端运行且未指定 --mode / ORCA_DECK_MODE 时，会弹出模式选择菜单。
  - 在非交互环境运行且未指定时，优先沿用 config.json 中已保存的模式，否则默认 adb。
  - adb 模式不传 IP 时自动探测当前 Mac 活跃局域网 IPv4（优先默认路由网卡与 en0/en1）。
  - browser 模式不探测局域网 IP、不签发证书、不依赖 adb。
  - 安装/更新前若检测到 dist/index.html 缺失或早于源码修改时间，会自动执行 npm run build（可用 --skip-build 跳过）。

可选环境变量：
  ORCA_DECK_MODE           指定运行模式（adb | browser）
  ORCA_DECK_USB_PORT       指定本机回环 HTTP 端口（默认 3722）
  ORCA_DECK_LAN            手动指定局域网 IPv4（仅 adb 模式）
  ORCA_DECK_DIR            自定义配置目录（默认 ~/.config/orca-deck）
  ORCA_DECK_NODE_BIN       手动指定 node 可执行文件路径（需 Node.js >= 22）
  ORCA_BIN                 手动指定 orca CLI 路径
  ORCA_DECK_ADB_PATH       手动指定 adb 路径（兼容 ORCA_DECK_ADB_BIN）
  ORCA_DECK_ADB_BIN        手动指定 adb 路径（ORCA_DECK_ADB_PATH 的兼容别名）
  ORCA_DECK_LAUNCHD_LABEL  自定义 LaunchAgent label（默认 com.orca-deck）
  CODEX_HOME               透传至服务环境，自定义 Codex 日志目录
  CLAUDE_CONFIG_DIR        透传至服务环境，自定义 Claude Code 配置目录
  ORCA_DECK_CODEX_DIRS     透传至服务环境，自定义 Codex 遥测扫描目录（冒号或逗号分隔）
  ORCA_DECK_AGY_DIRS       透传至服务环境，自定义 Antigravity 遥测扫描目录（冒号或逗号分隔）
  ORCA_DECK_CLAUDE_DIRS    透传至服务环境，自定义 Claude Code 遥测扫描目录（冒号或逗号分隔）
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --dry-run)
      dry_run=1
      shift
      ;;
    --skip-build)
      skip_build=1
      shift
      ;;
    --mode)
      [[ $# -ge 2 ]] || { echo "--mode 缺少参数值（仅支持 adb 或 browser）" >&2; exit 1; }
      mode_arg="$2"
      shift 2
      ;;
    --mode=*)
      mode_arg="${1#--mode=}"
      shift
      ;;
    --port|--usb-port)
      [[ $# -ge 2 ]] || { echo "$1 缺少端口值" >&2; exit 1; }
      usb_port_arg="$2"
      shift 2
      ;;
    --port=*)
      usb_port_arg="${1#--port=}"
      shift
      ;;
    --usb-port=*)
      usb_port_arg="${1#--usb-port=}"
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    -*)
      echo "未知参数：$1" >&2
      exit 1
      ;;
    *)
      if [[ -n "$lan_arg" ]]; then
        usage >&2
        exit 1
      fi
      lan_arg="$1"
      shift
      ;;
  esac
done

[[ "$label" =~ ^[A-Za-z0-9._-]+$ ]] || { echo "非法 LaunchAgent label：$label" >&2; exit 1; }

normalize_mode() {
  local raw
  raw="$(printf '%s' "$1" | /usr/bin/tr '[:upper:]' '[:lower:]' | /usr/bin/tr -d '[:space:]')"
  case "$raw" in
    adb|browser)
      printf '%s\n' "$raw"
      return 0
      ;;
    *)
      return 1
      ;;
  esac
}

detect_lan_ip() {
  local iface ip
  iface="$(/sbin/route -n get default 2>/dev/null | /usr/bin/awk '/interface:/{print $2; exit}')" || true
  if [[ -n "${iface:-}" ]]; then
    ip="$(/sbin/ipconfig getifaddr "$iface" 2>/dev/null || true)"
    if [[ -n "$ip" && "$ip" != 127.* && "$ip" != 169.254.* ]]; then
      printf '%s\n' "$ip"
      return 0
    fi
  fi
  for iface in en0 en1 en2 en3 en4 en5 en6 en7 en8; do
    ip="$(/sbin/ipconfig getifaddr "$iface" 2>/dev/null || true)"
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

read_persisted_mode() {
  "$node_bin" -e '
    const fs = require("node:fs");
    const file = process.argv[1];
    try {
      const data = JSON.parse(fs.readFileSync(file, "utf8"));
      if (data && typeof data.mode === "string") {
        const m = data.mode.trim().toLowerCase();
        if (m === "adb" || m === "browser") process.stdout.write(m);
      }
    } catch {}
  ' "${config_dir}/config.json" 2>/dev/null || true
}

persist_mode() {
  local chosen="$1"
  mkdir -p "$config_dir"
  chmod 700 "$config_dir"
  "$node_bin" -e '
    const fs = require("node:fs");
    const [file, mode] = process.argv.slice(1);
    let existing = {};
    try {
      const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) existing = parsed;
    } catch (err) {
      if (err && err.code !== "ENOENT") process.exit(1);
    }
    const next = { ...existing, mode, updatedAt: new Date().toISOString() };
    const tmp = file + ".next";
    fs.writeFileSync(tmp, JSON.stringify(next), { mode: 0o600, flush: true });
    fs.chmodSync(tmp, 0o600);
    fs.renameSync(tmp, file);
  ' "${config_dir}/config.json" "$chosen"
}

persisted_mode="$(read_persisted_mode)"
mode=""
if [[ -n "$mode_arg" ]]; then
  mode="$(normalize_mode "$mode_arg" || true)"
  [[ -n "$mode" ]] || { echo "无效模式：$mode_arg（仅支持 adb 或 browser）" >&2; exit 1; }
elif [[ -n "${ORCA_DECK_MODE:-}" ]]; then
  mode="$(normalize_mode "${ORCA_DECK_MODE}" || true)"
  [[ -n "$mode" ]] || { echo "环境变量 ORCA_DECK_MODE 无效：${ORCA_DECK_MODE}（仅支持 adb 或 browser）" >&2; exit 1; }
elif [[ -n "$lan_arg" ]]; then
  mode="adb"
elif [[ -t 0 && -t 1 ]]; then
  default_mode="${persisted_mode:-adb}"
  default_choice="1"
  [[ "$default_mode" == "browser" ]] && default_choice="2"
  echo "请选择 ORCA DECK 运行模式："
  echo "  [1] ADB 平板副屏模式（USB adb reverse 自动保活 + 局域网 HTTPS，适合 Android 平板副屏）"
  echo "  [2] 本机浏览器模式（纯本机 http://localhost:3722，免 ADB、免证书，直接在电脑浏览器/副屏窗口打开）"
  while true; do
    printf '请输入选项 [1/2]（默认 %s）：' "$default_choice"
    if ! IFS= read -r choice; then
      echo "" >&2
      echo "已取消安装" >&2
      exit 1
    fi
    choice="$(printf '%s' "$choice" | /usr/bin/tr '[:upper:]' '[:lower:]' | /usr/bin/tr -d '[:space:]')"
    if [[ -z "$choice" ]]; then
      mode="$default_mode"
      break
    elif [[ "$choice" == "1" || "$choice" == "adb" ]]; then
      mode="adb"
      break
    elif [[ "$choice" == "2" || "$choice" == "browser" ]]; then
      mode="browser"
      break
    else
      echo "请输入 1（adb）或 2（browser）。"
    fi
  done
else
  mode="${persisted_mode:-adb}"
fi

usb_port="${usb_port_arg:-${ORCA_DECK_USB_PORT:-3722}}"
if ! [[ "$usb_port" =~ ^[0-9]+$ ]] || (( usb_port < 1024 || usb_port > 65535 )); then
  echo "本机 HTTP 端口无效：$usb_port（须为 1024-65535）" >&2
  exit 1
fi

lan=""
adb_bin=""
if [[ "$mode" == "adb" ]]; then
  lan="${lan_arg:-${ORCA_DECK_LAN:-}}"
  if [[ -z "$lan" ]]; then
    lan="$(detect_lan_ip || true)"
  fi
  [[ -n "$lan" ]] || { echo '未能自动探测当前 Mac 的局域网 IPv4，请手动传参：bash scripts/install-launchd.sh --mode adb <Mac 局域网 IPv4>' >&2; exit 1; }
  /sbin/ifconfig | /usr/bin/awk '$1=="inet" && $2!="127.0.0.1"{print $2}' | /usr/bin/grep -Fxq "$lan" || {
    echo "指定 IPv4 ($lan) 未配置在当前 Mac 上" >&2
    exit 1
  }
  adb_bin="$(resolve_adb || true)"
elif [[ -n "$lan_arg" ]]; then
  echo "browser 模式仅监听 127.0.0.1:${usb_port}，不需要指定局域网 IPv4 参数：$lan_arg" >&2
  exit 1
fi

orca_bin="$(resolve_orca || true)"
node_dir="$(dirname "$node_bin")"
orca_dir=""
adb_dir=""
[[ -n "$orca_bin" ]] && orca_dir="$(dirname "$orca_bin")"
[[ -n "$adb_bin" ]] && adb_dir="$(dirname "$adb_bin")"

if [[ "$mode" == "browser" ]]; then
  launch_path="$(build_path \
    "$orca_dir" \
    /Applications/Orca.app/Contents/Resources/bin \
    "$node_dir" \
    "$HOME/.local/bin" \
    /opt/homebrew/bin \
    /usr/local/bin \
    /usr/bin \
    /bin)"
else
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
fi

check_dist_freshness() {
  "$node_bin" -e '
    const fs = require("node:fs");
    const path = require("node:path");
    const root = process.argv[1];
    const distIndex = path.join(root, "dist", "index.html");
    let distMtime;
    try {
      const st = fs.statSync(distIndex);
      if (!st.isFile()) { process.stdout.write("missing"); process.exit(0); }
      distMtime = st.mtimeMs;
    } catch {
      process.stdout.write("missing");
      process.exit(0);
    }
    const ignore = new Set([".DS_Store", ".git", "node_modules"]);
    let newestMtime = -1;
    let newestPath = "";
    function walk(target, depth) {
      if (depth > 8) return;
      let st;
      try { st = fs.lstatSync(target); } catch { return; }
      if (st.isSymbolicLink()) return;
      if (st.isFile()) {
        if (st.mtimeMs > newestMtime) {
          newestMtime = st.mtimeMs;
          newestPath = path.relative(root, target) || target;
        }
        return;
      }
      if (!st.isDirectory()) return;
      let entries;
      try { entries = fs.readdirSync(target, { withFileTypes: true }); } catch { return; }
      for (const entry of entries) {
        if (ignore.has(entry.name) || entry.isSymbolicLink()) continue;
        walk(path.join(target, entry.name), depth + 1);
      }
    }
    for (const rel of ["src", "shared", "public", "index.html", "package.json", "vite.config.ts"]) {
      walk(path.join(root, rel), 0);
    }
    if (newestMtime > distMtime) {
      process.stdout.write("stale:" + newestPath);
    } else {
      process.stdout.write("fresh");
    }
  ' "$root"
}

resolve_npm() {
  if [[ -x "${node_dir}/npm" ]]; then
    printf '%s\n' "${node_dir}/npm"
    return 0
  fi
  if command -v npm >/dev/null 2>&1; then
    command -v npm
    return 0
  fi
  return 1
}

dist_status="$(check_dist_freshness)"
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
  if (( skip_build == 0 )) && [[ "$dist_status" != "fresh" ]]; then
    if [[ "$dist_status" == "missing" ]]; then
      echo "检测到 dist/index.html 缺失，正在自动执行 npm run build..."
    else
      echo "检测到 dist/index.html 早于源码（${dist_status#stale:}），正在自动执行 npm run build..."
    fi
    npm_bin="$(resolve_npm || true)"
    [[ -n "$npm_bin" ]] || { echo '未找到 npm，请先手动运行 npm run build' >&2; exit 1; }
    (cd "$root" && PATH="${node_dir}:${PATH}" "$npm_bin" run build)
    dist_status="$(check_dist_freshness)"
  elif (( skip_build == 1 )) && [[ "$dist_status" == stale:* ]]; then
    echo "提示：已指定 --skip-build，跳过过期 dist/ 重编（${dist_status#stale:} 较新）。" >&2
  fi
  [[ -f "$root/dist/index.html" ]] || { echo '未找到 dist/index.html，请先运行 npm ci && npm run build（或移除 --skip-build）' >&2; exit 1; }
fi

logs="${config_dir}/logs"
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
/usr/bin/plutil -insert EnvironmentVariables.ORCA_DECK_MODE -string "$mode" "$tmp"

if [[ "$mode" == "browser" ]]; then
  /usr/bin/plutil -remove EnvironmentVariables.ORCA_DECK_LAN "$tmp"
else
  /usr/bin/plutil -replace EnvironmentVariables.ORCA_DECK_LAN -string "$lan" "$tmp"
fi

if [[ "$usb_port" != "3722" ]]; then
  /usr/bin/plutil -insert EnvironmentVariables.ORCA_DECK_USB_PORT -string "$usb_port" "$tmp"
fi
if [[ -n "${ORCA_DECK_DIR:-}" ]]; then
  /usr/bin/plutil -insert EnvironmentVariables.ORCA_DECK_DIR -string "$config_dir" "$tmp"
fi
if [[ -n "$orca_bin" && "$orca_bin" != "/Applications/Orca.app/Contents/Resources/bin/orca" ]]; then
  /usr/bin/plutil -insert EnvironmentVariables.ORCA_BIN -string "$orca_bin" "$tmp"
fi
if [[ "$mode" == "adb" ]]; then
  if [[ -n "${ORCA_DECK_ADB_PATH:-}" && -n "$adb_bin" ]]; then
    /usr/bin/plutil -insert EnvironmentVariables.ORCA_DECK_ADB_PATH -string "$adb_bin" "$tmp"
  elif [[ -n "${ORCA_DECK_ADB_BIN:-}" && -n "$adb_bin" ]]; then
    /usr/bin/plutil -insert EnvironmentVariables.ORCA_DECK_ADB_BIN -string "$adb_bin" "$tmp"
  fi
fi
if [[ -n "${CODEX_HOME:-}" ]]; then
  /usr/bin/plutil -insert EnvironmentVariables.CODEX_HOME -string "${CODEX_HOME}" "$tmp"
fi
if [[ -n "${CLAUDE_CONFIG_DIR:-}" ]]; then
  /usr/bin/plutil -insert EnvironmentVariables.CLAUDE_CONFIG_DIR -string "${CLAUDE_CONFIG_DIR}" "$tmp"
fi
if [[ -n "${ORCA_DECK_CODEX_DIRS:-}" ]]; then
  /usr/bin/plutil -insert EnvironmentVariables.ORCA_DECK_CODEX_DIRS -string "${ORCA_DECK_CODEX_DIRS}" "$tmp"
fi
if [[ -n "${ORCA_DECK_AGY_DIRS:-}" ]]; then
  /usr/bin/plutil -insert EnvironmentVariables.ORCA_DECK_AGY_DIRS -string "${ORCA_DECK_AGY_DIRS}" "$tmp"
fi
if [[ -n "${ORCA_DECK_CLAUDE_DIRS:-}" ]]; then
  /usr/bin/plutil -insert EnvironmentVariables.ORCA_DECK_CLAUDE_DIRS -string "${ORCA_DECK_CLAUDE_DIRS}" "$tmp"
fi
/usr/bin/plutil -replace StandardOutPath -string "$logs/stdout.log" "$tmp"
/usr/bin/plutil -replace StandardErrorPath -string "$logs/stderr.log" "$tmp"
/usr/bin/plutil -lint "$tmp"

echo "ORCA DECK LaunchAgent 配置："
echo "  Label: $label (gui/${uid})"
if [[ "$mode" == "browser" ]]; then
  echo "  Mode:  browser（本机浏览器模式 · 免证书 · 免 ADB）"
  echo "  URL:   http://localhost:${usb_port}"
  echo "  Node:  $node_bin (v${node_ver})"
  echo "  Orca:  ${orca_bin:-未检测到（请确认已安装 Orca App）}"
else
  echo "  Mode:  adb（ADB 平板副屏模式）"
  echo "  LAN:   $lan (https://${lan}:3721 / USB http://localhost:${usb_port})"
  echo "  Node:  $node_bin (v${node_ver})"
  echo "  Orca:  ${orca_bin:-未检测到（请确认已安装 Orca App）}"
  echo "  ADB:   ${adb_bin:-未检测到（无线局域网模式免 adb）}"
fi

if (( dry_run == 1 )); then
  if (( skip_build == 1 )); then
    echo "  Build: 已跳过自动构建（--skip-build）"
  elif [[ "$dist_status" == "missing" ]]; then
    echo "  Build: 检测到 dist/index.html 缺失，正式安装时将自动执行 npm run build"
  elif [[ "$dist_status" == stale:* ]]; then
    echo "  Build: 检测到 dist/index.html 早于源码（${dist_status#stale:}），正式安装时将自动执行 npm run build"
  else
    echo "  Build: dist/ 已是最新"
  fi
  cat "$tmp"
  exit 0
fi

persist_mode "$mode"
if [[ "$mode" == "adb" ]]; then
  ORCA_DECK_DIR="$config_dir" "$root/scripts/certs.sh" "$lan"
fi
ln "$tmp" "$target"
if ! /bin/launchctl bootstrap "gui/${uid}" "$target"; then
  rm -f "$target"
  exit 1
fi
/bin/launchctl print "gui/${uid}/${label}" | /usr/bin/grep -E 'state =|pid =|last exit code'
if [[ "$mode" == "browser" ]]; then
  echo "已启动本机浏览器模式常驻服务。下一步一键打开：npm run open（或使用配对码：npm run manage -- pair）"
else
  echo "已启动常驻服务。下一步生成配对码：npm run manage -- pair"
fi
