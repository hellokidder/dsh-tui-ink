#!/bin/sh
# 用真实的 tui profile 跑 dsh-tui-ink：关掉 dsh-tui-pi，换成我们的 UI。
# 带上 dev/hmr.yml：改 dsh-tui-ink 的源码会在原地热重载插件（/reload 也能手动触发）。
set -e
here=$(cd "$(dirname "$0")" && pwd)
exec dsh --profile tui \
  --patch "$here/overlay-tui.yml" \
  --patch "$here/hmr.yml" \
  "$@"
