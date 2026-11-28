#!/bin/sh
#
# macOS 双击入口（Finder 里双击这个文件即可）。等价于：
#
#   ./start.sh up --open
#
# 想指定示例：先在终端里跑 ./start.sh <示例>，或直接用 ./start.sh（本文件只服务「双击一下」）。
cd "$(cd "$(dirname "$0")" && pwd)"
./start.sh up --open
