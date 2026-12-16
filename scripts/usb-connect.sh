#!/bin/bash
set -euo pipefail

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
  local candidate
  for candidate in \
    "${ANDROID_HOME:+${ANDROID_HOME}/platform-tools/adb}" \
    "${ANDROID_SDK_ROOT:+${ANDROID_SDK_ROOT}/platform-tools/adb}" \
    "$HOME/Library/Android/sdk/platform-tools/adb" \
    "$HOME/Android/Sdk/platform-tools/adb" \
    /opt/homebrew/bin/adb \
    /usr/local/bin/adb \
    /opt/homebrew/share/android-commandlinetools/platform-tools/adb \
    /usr/local/share/android-commandlinetools/platform-tools/adb \
    /usr/bin/adb; do
    if [[ -n "$candidate" && -x "$candidate" ]]; then
      printf '%s\n' "$candidate"
      return 0
    fi
  done
  return 1
}

adb="$(resolve_adb || true)"
[[ -n "$adb" ]] || {
  echo '未找到 adb，请先安装 Android platform-tools（例如 brew install --cask android-platform-tools）或设置 ORCA_DECK_ADB_PATH' >&2
  exit 1
}

adb_args=()
if [[ -n "${ORCA_DECK_ADB_PORT:-}" ]]; then
  adb_args+=(-P "${ORCA_DECK_ADB_PORT}")
fi

[[ $# == 1 ]] || { "$adb" "${adb_args[@]}" devices -l; echo "用法 scripts/usb-connect.sh <设备序号>" >&2; exit 1; }
[[ "$1" =~ ^[A-Za-z0-9._:-]+$ ]] || exit 1
if "$adb" "${adb_args[@]}" -s "$1" reverse --list | /usr/bin/awk '$2=="tcp:3722"{found=1} END{exit !found}'; then
  echo '该设备已有 tcp:3722 reverse，请先核对归属' >&2
  exit 1
fi
"$adb" "${adb_args[@]}" -s "$1" reverse --no-rebind tcp:3722 tcp:3722
echo '请在此 Android 设备的 Chrome 打开 http://localhost:3722'
