#!/usr/bin/env sh
# Run on the target Linux server from the extracted project. No credentials are printed.
set -eu
script_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
cd "$(dirname -- "$script_dir")"
if [ ! -f .env ]; then
  printf '%s\n' 'Missing .env. Copy .env.example, generate application secrets, and review DynamoDB/Shopify settings first.' >&2
  exit 1
fi
chmod 600 .env
docker compose version >/dev/null
docker compose build
# Back up an existing deployment before invoking this script.
docker compose stop web worker
# Start local storage only when the local override is active. AWS deployments omit it.
if docker compose config --services | grep -qx dynamodb; then docker compose up -d dynamodb; fi
docker compose run --rm init
docker compose up -d --no-deps web worker
docker compose ps
printf '%s\n' 'Check health at the configured bind address on port 3000 (/health) and point the existing Cloudflare Tunnel at the configured private bind address.'
printf '%s\n' 'First install: run docker compose exec web npm run create-admin and complete MFA enrollment.'
