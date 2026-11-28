#!/usr/bin/env bash
# 本地一键启动：pglite（嵌入式 PG） + workflow API
#
# 用法:
#   ./scripts/dev.sh                 # pglite 5433, API 8090
#   PGLITE_PORT=5434 PORT=8091 ./scripts/dev.sh
#
# 端口占用策略:
#   - 若目标端口已被 workflow-server 占用（healthz 返回 status:ok），kill 该进程后重启。
#   - 若被其他服务占用，打印占用者信息后退出，请手动处理。
#
# 退出: Ctrl+C 会同时停止 pglite 与 API。

set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

PGLITE_PORT="${PGLITE_PORT:-5433}"
PGLITE_HOST="${PGLITE_HOST:-127.0.0.1}"
PORT="${PORT:-8090}"
HOST="${HOST:-127.0.0.1}"
PGLITE_DIR="${PGLITE_DIR:-$ROOT/.pglite}"
DATABASE_URL="postgres://postgres:postgres@${PGLITE_HOST}:${PGLITE_PORT}/postgres"

cleanup() {
  echo ""
  echo "[dev] stopping..."
  [ -n "${PG_PID:-}" ] && kill "$PG_PID" 2>/dev/null || true
  [ -n "${API_PID:-}" ] && kill "$API_PID" 2>/dev/null || true
  wait 2>/dev/null || true
  echo "[dev] stopped."
}
trap cleanup EXIT INT TERM

# 探测端口占用者：若是 workflow 服务则返回 0，否则返回 1
probe_workflow() {
  local host="$1" port="$2"
  local health
  health="$(curl -fsS --max-time 2 "http://${host}:${port}/healthz" 2>/dev/null || true)"
  case "$health" in
    *'"status":"ok"'*) return 0 ;;
    *) return 1 ;;
  esac
}

# 杀掉占用指定端口的进程（仅在确认是 workflow-server 时调用）
kill_port_owner() {
  local port="$1"
  local pids
  pids="$(lsof -nP -iTCP:"${port}" -sTCP:LISTEN -t 2>/dev/null || true)"
  if [ -n "$pids" ]; then
    echo "[dev] 端口 ${port} 被 workflow-server 占用（PID: ${pids}），正在停止…"
    kill $pids 2>/dev/null || true
    sleep 1
    # 若仍未退出则强杀
    pids="$(lsof -nP -iTCP:"${port}" -sTCP:LISTEN -t 2>/dev/null || true)"
    if [ -n "$pids" ]; then
      echo "[dev] 强制停止 PID: ${pids}"
      kill -9 $pids 2>/dev/null || true
      sleep 1
    fi
  fi
}

echo "[dev] pglite dir : $PGLITE_DIR"
echo "[dev] pglite     : ${PGLITE_HOST}:${PGLITE_PORT}"
echo "[dev] api        : http://${HOST}:${PORT}"
echo "[dev] DATABASE_URL=$DATABASE_URL"
echo ""

# 1. 检查 API 端口是否已被占用
if (exec 3<>"/dev/tcp/${HOST}/${PORT}") 2>/dev/null; then
  exec 3>&- 3<&-
  if probe_workflow "$HOST" "$PORT"; then
    kill_port_owner "$PORT"
  else
    echo "[dev] 端口 ${PORT} 已被其他服务占用（非 workflow-server）："
    lsof -nP -iTCP:"${PORT}" -sTCP:LISTEN 2>/dev/null || true
    echo "[dev] 请手动停止该服务，或用 PORT=xxxx 换一个端口重试。"
    exit 1
  fi
fi

# 2. 启动 pglite（若端口被占则按同样逻辑处理）
if (exec 3<>"/dev/tcp/${PGLITE_HOST}/${PGLITE_PORT}") 2>/dev/null; then
  exec 3>&- 3<&-
  echo "[dev] pglite 端口 ${PGLITE_PORT} 已被占用，复用现有实例。"
else
  PGLITE_PORT="$PGLITE_PORT" PGLITE_HOST="$PGLITE_HOST" PGLITE_DIR="$PGLITE_DIR" \
    node scripts/dev-pg.mjs &
  PG_PID=$!
  echo "[dev] waiting for pglite..."
  for i in $(seq 1 30); do
    if (exec 3<>"/dev/tcp/${PGLITE_HOST}/${PGLITE_PORT}") 2>/dev/null; then
      exec 3>&- 3<&-
      echo "[dev] pglite ready."
      break
    fi
    sleep 0.5
  done
fi

# 3. 启动 API
DATABASE_URL="$DATABASE_URL" \
PORT="$PORT" HOST="$HOST" \
AUTO_MIGRATE=true SEED_DEMO=true \
CORS_ORIGINS="*" \
node apps/api/dist/main.js &
API_PID=$!

# 4. 等待 API healthz
echo "[dev] waiting for api..."
for i in $(seq 1 40); do
  if curl -fsS "http://${HOST}:${PORT}/healthz" >/dev/null 2>&1; then
    echo "[dev] api ready: http://${HOST}:${PORT}/healthz"
    break
  fi
  sleep 0.5
done

echo ""
echo "[dev] ====== 启动完成 ======"
echo "[dev] API  : http://${HOST}:${PORT}"
echo "[dev] 登录 : 账号 u1~u5，密码 workflow（dev 环境）"
echo "[dev] token: npm --prefix . run api:token -- u1"
echo "[dev] 停止 : Ctrl+C"
echo ""

# 前台 hold 住 API 进程
wait "$API_PID"
