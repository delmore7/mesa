#!/bin/sh
set -eu

: "${PGHOST:=postgres}"
: "${PGUSER:=workflow}"
: "${PGDATABASE:=workflow}"
: "${BACKUP_DIR:=/backups}"
: "${BACKUP_INTERVAL_SECONDS:=86400}"
: "${BACKUP_RETENTION_DAYS:=7}"

mkdir -p "$BACKUP_DIR"

while true; do
  stamp="$(date -u +%Y%m%dT%H%M%SZ)"
  target="$BACKUP_DIR/workflow-$stamp.dump"
  if pg_dump --format=custom --no-owner --no-privileges --file="$target"; then
    echo "backup written to $target"
  else
    echo "backup failed" >&2
    rm -f "$target"
  fi
  find "$BACKUP_DIR" -name 'workflow-*.dump' -type f \
    -mtime "+${BACKUP_RETENTION_DAYS}" -delete
  sleep "$BACKUP_INTERVAL_SECONDS"
done
