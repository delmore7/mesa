#!/usr/bin/env bash
set -euo pipefail

compose_file="${COMPOSE_FILE:-deploy/docker-compose.yml}"
service="${POSTGRES_SERVICE:-postgres}"
db="${POSTGRES_DB:-workflow}"
user="${POSTGRES_USER:-workflow}"
backup_dir="${BACKUP_DIR:-./backups}"

command -v docker >/dev/null 2>&1 || {
  echo "docker not found" >&2
  exit 1
}
mkdir -p "$backup_dir"
stamp="$(date -u +%Y%m%dT%H%M%SZ)"
target="$backup_dir/workflow-$stamp.dump"

docker compose -f "$compose_file" exec -T "$service" \
  pg_dump -U "$user" -d "$db" --format=custom --no-owner --no-privileges \
  > "$target"

echo "backup written to $target"
