#!/usr/bin/env bash
set -euo pipefail

compose_file="${COMPOSE_FILE:-deploy/docker-compose.yml}"
service="${POSTGRES_SERVICE:-postgres}"
db="${POSTGRES_DB:-workflow}"
user="${POSTGRES_USER:-workflow}"
file="${1:-}"

if [ -z "$file" ] || [ ! -f "$file" ]; then
  echo "usage: $0 path/to/workflow.dump" >&2
  exit 1
fi
if [ "${FORCE:-0}" != "1" ]; then
  printf "Restore %s with --clean? [y/N] " "$file"
  read -r answer
  case "$answer" in
    y|Y|yes|YES) ;;
    *) echo "aborted"; exit 1 ;;
  esac
fi

cat "$file" | docker compose -f "$compose_file" exec -T "$service" \
  pg_restore -U "$user" -d "$db" --clean --if-exists --no-owner --no-privileges

echo "restore complete"
