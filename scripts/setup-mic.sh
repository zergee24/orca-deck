#!/bin/bash
set -euo pipefail

if [[ "$(uname -s)" != "Darwin" ]]; then
  echo "副屏虚拟麦克风桥接仅支持 macOS（CoreAudio）。" >&2
  exit 1
fi

root="$(cd "$(dirname "$0")/.." && pwd)"
config_dir="${ORCA_DECK_DIR:-$HOME/.config/orca-deck}"
target_device="${ORCA_DECK_MIC_DEVICE:-BlackHole 2ch}"
set_default_input=0

while [[ $# -gt 0 ]]; do
  case "$1" in
    --set-default-input)
      set_default_input=1
      shift
      ;;
    --device)
      if [[ $# -lt 2 ]]; then
        echo "缺少 --device 参数值" >&2
        exit 2
      fi
      target_device="$2"
      shift 2
      ;;
    -h|--help)
      cat <<'EOF'
用法：
  npm run setup:mic                        检测本机 BlackHole 2ch 虚拟麦克风状态
  npm run setup:mic -- --set-default-input 将 macOS 默认输入设为 BlackHole 2ch（绝不修改默认输出）
  npm run setup:mic -- --device <设备名>   检测或设置指定虚拟输入设备
EOF
      exit 0
      ;;
    *)
      echo "未知参数：$1" >&2
      exit 2
      ;;
  esac
done

bin_path="${ORCA_DECK_AUDIO_SINK_BIN:-}"
if [[ -z "$bin_path" ]]; then
  src_file="$root/native/orca-deck-audio-sink.swift"
  if [[ ! -f "$src_file" ]]; then
    echo "未找到原生音频桥接源码：$src_file" >&2
    exit 1
  fi
  mkdir -p "$config_dir/bin"
  chmod 700 "$config_dir" "$config_dir/bin" 2>/dev/null || true
  bin_path="$config_dir/bin/orca-deck-audio-sink"
  hash_file="$config_dir/bin/orca-deck-audio-sink.sha256"
  src_hash="$(shasum -a 256 "$src_file" | awk '{print $1}')"
  cached_hash=""
  if [[ -f "$hash_file" ]]; then
    cached_hash="$(tr -d '[:space:]' < "$hash_file")"
  fi
  if [[ ! -x "$bin_path" || "$cached_hash" != "$src_hash" ]]; then
    command -v swiftc >/dev/null 2>&1 || {
      echo "未找到 swiftc，请先安装 Xcode Command Line Tools：xcode-select --install" >&2
      exit 1
    }
    echo "正在编译原生 CoreAudio 音频桥接器..."
    tmp_bin="$bin_path.tmp.$$"
    swiftc -O "$src_file" -o "$tmp_bin"
    chmod 700 "$tmp_bin"
    mv "$tmp_bin" "$bin_path"
    printf '%s\n' "$src_hash" > "$hash_file"
    chmod 600 "$hash_file"
  fi
fi

devices_json="$("$bin_path" --list-devices)"
defaults_json="$("$bin_path" --get-defaults)"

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

matched_name="$("$node_bin" -e '
const devices = JSON.parse(process.argv[1]);
const target = process.argv[2].trim();
const lowered = target.toLowerCase();
const custom = Boolean(process.env.ORCA_DECK_MIC_DEVICE && process.env.ORCA_DECK_MIC_DEVICE.trim());
const pool = custom
  ? devices.filter(d => d.outputChannels > 0)
  : devices.filter(d => d.isVirtual && d.outputChannels > 0 && d.inputChannels > 0);
const match = pool.find(d => d.name === target)
  || pool.find(d => d.name.toLowerCase() === lowered)
  || pool.find(d => d.name.toLowerCase().includes(lowered));
if (match) process.stdout.write(match.name);
' "$devices_json" "$target_device")"

print_defaults() {
  "$node_bin" -e '
const d = JSON.parse(process.argv[1]);
console.log("当前默认输入设备：" + (d.defaultInput ? d.defaultInput.name : "（无）"));
console.log("当前默认输出设备：" + (d.defaultOutput ? d.defaultOutput.name : "（无）") + "（未修改）");
' "$1"
}

if [[ -z "$matched_name" ]]; then
  echo "未检测到虚拟麦克风设备：${target_device}"
  echo ""
  echo "请通过官方开源签名渠道安装 BlackHole 2ch（虚拟双工声卡）："
  echo "  1) Homebrew 安装：brew install blackhole-2ch"
  echo "  2) 官方安装包下载：https://existential.audio/blackhole/"
  echo ""
  echo "安装完成后重新运行：npm run setup:mic -- --set-default-input"
  echo ""
  print_defaults "$defaults_json"
  exit 1
fi

echo "已检测到虚拟麦克风设备：${matched_name}"

if [[ "$set_default_input" -eq 1 ]]; then
  result_json="$("$bin_path" --set-default-input "$matched_name")"
  echo "已将 macOS 系统默认输入设备设为：${matched_name}"
  print_defaults "$result_json"
else
  print_defaults "$defaults_json"
  echo ""
  echo "如需将其设为 macOS 系统默认输入设备（不影响耳机/音箱默认输出），请执行："
  echo "  npm run setup:mic -- --set-default-input"
fi
