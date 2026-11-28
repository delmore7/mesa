#!/bin/sh
# modu 容器入口：把「角色」翻成 cli 子命令。
#
#   docker run … modu:0.1.0 serve        # 或 CMD 缺省 / MODU_ROLE=serve
#   docker run … modu:0.1.0 hub          # 或 MODU_ROLE=hub
#   docker run … modu:0.1.0 check --project /opt/modu/app     # 其余子命令原样透传
#   docker run --rm -it … modu:0.1.0 sh  # 排障：进容器看目录/卷属主
#
# 之所以要这层而不是直接把 ENTRYPOINT 设成 `node dist/modu.mjs`：
#  hub 的默认参数（项目目录 / hub 端口 / 注入前端的 serve 地址）在容器里是**固定事实**，
#  放在 env（MODU_PROJECT_DIR / MODU_HUB_PORT / MODU_HUB_SERVER）里由服务端自己兜底，
#  比在每个 compose 服务里重复抄四个 `command:` 参数更不容易写错。
set -eu

role="${MODU_ROLE:-${1:-serve}}"
if [ "$#" -gt 0 ]; then
  shift
fi

case "$role" in
  serve)
    exec node /opt/modu/server/modu.mjs serve "$@"
    ;;
  hub)
    exec node /opt/modu/server/modu.mjs hub "$@"
    ;;
  sh | bash)
    exec "$role" "$@"
    ;;
  *)
    # 其余子命令（check / backup / restore / admin / env / release / change …）透传
    exec node /opt/modu/server/modu.mjs "$role" "$@"
    ;;
esac
