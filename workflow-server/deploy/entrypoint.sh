#!/bin/sh
set -eu

if [ "${AUTO_MIGRATE:-true}" = "true" ]; then
  echo "running database migrations"
  node packages/persistence/dist/cli.js migrate
fi

if [ "${SEED_DEMO:-false}" = "true" ]; then
  echo "seeding demo tenant"
  node packages/persistence/dist/cli.js seed
fi

exec node apps/api/dist/main.js
