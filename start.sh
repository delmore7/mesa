#!/bin/sh
#
# modu 一键启动（**非容器**形态）的入口薄壳。
#
#   ./start.sh              # 默认示例 shop：workbench 缺产物就先构一次，然后起 hub+serve
#   ./start.sh shop         # 指定示例 / 项目目录 / --app trend（读 .modu/apps.json）
#   ./start.sh down|status|logs|doctor
#
# 真正的实现是 scripts/modu-platform.mjs（进程管理委托 scripts/modu-apps.mjs）。
# 这里只做两件事：切到仓库根（双击/软链/sw 调用时 cwd 不一定对）、Node 缺失时说人话。
set -eu

cd "$(cd "$(dirname "$0")" && pwd)"

if ! command -v node >/dev/null 2>&1; then
  echo "✗ 没找到 node（需要 Node ≥ 24）"
  echo "  装好后重试：https://nodejs.org/ （或 nvm install 24 && nvm use 24）"
  exit 1
fi

exec node scripts/modu-platform.mjs "$@"
