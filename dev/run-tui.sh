#!/bin/sh
# 用真实的 tui profile 跑 dsh-tui-ink：关掉 dsh-tui-pi，换成我们的 UI。
# 带上 dev/hmr.yml：改 dsh-tui-ink 的源码会在原地热重载插件（/reload 也能手动触发）。
set -eu
here=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
root=$(CDPATH= cd -- "$here/.." && pwd)

if ! command -v dsh >/dev/null 2>&1; then
  echo "dsh not found in PATH" >&2
  exit 127
fi

# HMR 监听仓库根目录，不把绝对路径写进 YAML。
DSH_TUI_INK_ROOT=$root
export DSH_TUI_INK_ROOT

exec dsh --profile tui \
  --patch "$here/overlay-tui.yml" \
  --patch "$here/hmr.yml" \
  "$@"
