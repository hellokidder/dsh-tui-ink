#!/bin/sh
# 用真实的 tui profile 跑 dsh-tui-ink：关掉 dsh-tui-pi，换成我们的 UI。
# profile 本身不会被修改 —— 关行只发生在这一次启动里。
set -e
here=$(cd "$(dirname "$0")" && pwd)
exec dsh --profile tui --patch "$here/overlay-tui.yml" "$@"
