#!/usr/bin/env bash
set -euo pipefail

: "${DATABASE_URL:?DATABASE_URL is required}"
file="${1:-}"
if [ -z "$file" ] || [ ! -f "$file" ]; then
  echo "usage: DATABASE_URL=... $0 path/to/workflow.dump" >&2
  exit 1
fi
command -v pg_restore >/dev/null 2>&1 || {
  echo "pg_restore not found; install the PostgreSQL client tools" >&2
  exit 1
}

if [ "${FORCE:-0}" != "1" ]; then
  printf "Restore %s into the configured database? This overwrites objects. [y/N] " "$file"
  read -r answer
  case "$answer" in
    y|Y|yes|YES) ;;
    *) echo "aborted"; exit 1 ;;
  esac
fi

pg_restore \
  --clean \
  --if-exists \
  --no-owner \
  --no-privileges \
  --dbname="$DATABASE_URL" \
  "$file"

echo "restore complete"
