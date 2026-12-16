#!/bin/sh
# 隔离实验场：用项目内的 .lab/home 作为 DSH_HOME，不碰 ~/.dsh。
# 首次运行会初始化一个只有 @deepseek-ai/dsh-base 的 ink profile，
# 再接上 dev/patch.yml 和 dev/hmr.yml。
set -eu
here=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
root=$(CDPATH= cd -- "$here/.." && pwd)

if ! command -v dsh >/dev/null 2>&1; then
  echo "dsh not found in PATH" >&2
  exit 127
fi

DSH_HOME=${DSH_INK_LAB_HOME:-"$root/.lab/home"}
profile="$DSH_HOME/profiles/ink"
mkdir -p "$profile"
if [ ! -f "$profile/package.json" ]; then
  cat >"$profile/package.json" <<'JSON'
{
  "name": "dsh-profile-ink",
  "private": true,
  "dependencies": {},
  "dsh": {
    "profile": {
      "bundles": [
        "@deepseek-ai/dsh-base"
      ]
    }
  }
}
JSON
fi

DSH_TUI_INK_ROOT=$root
DSH_HOME=$DSH_HOME
export DSH_TUI_INK_ROOT DSH_HOME

exec dsh --profile ink \
  --patch "$here/patch.yml" \
  --patch "$here/hmr.yml" \
  "$@"
