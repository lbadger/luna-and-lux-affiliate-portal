#!/usr/bin/env sh
set -eu
umask 077
script_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
cd "$(dirname -- "$script_dir")"
backup_dir=${1:-backups}
mkdir -p "$backup_dir"
chmod 700 "$backup_dir"
backup_path="$backup_dir/luna-affiliates-$(date -u +%Y%m%dT%H%M%SZ)-$$.json"
temp_path="$backup_path.partial"
running_services=$(docker compose ps --status running --services web worker)
cleanup() {
  rm -f "$temp_path"
  for service in $running_services; do docker compose up -d --no-deps "$service" >&2; done
}
trap cleanup EXIT HUP INT TERM
docker compose stop web worker >&2
docker compose run --rm --no-deps -T web node scripts/database-transfer.ts backup --writers-stopped > "$temp_path"
test -s "$temp_path"
mv "$temp_path" "$backup_path"
printf 'Private DynamoDB backup saved: %s\n' "$backup_path"
