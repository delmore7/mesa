#!/usr/bin/env bash
set -euo pipefail

: "${DATABASE_URL:?DATABASE_URL is required}"
command -v pg_dump >/dev/null 2>&1 || {
  echo "pg_dump not found; install the PostgreSQL client tools" >&2
  exit 1
}

backup_dir="${BACKUP_DIR:-./backups}"
mkdir -p "$backup_dir"
stamp="$(date -u +%Y%m%dT%H%M%SZ)"
target="$backup_dir/workflow-$stamp.dump"

pg_dump \
  --format=custom \
  --no-owner \
  --no-privileges \
  --file="$target" \
  "$DATABASE_URL"

echo "backup written to $target"
