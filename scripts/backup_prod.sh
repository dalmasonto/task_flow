#!/usr/bin/env bash
# Full TaskFlow backup on the prod VPS: the Postgres database AND the files
# (uploaded media + the MinIO bucket data). Runs weekly from root's crontab.
#
#   Usage:  backup_prod.sh            # one backup now
#
# Each run writes ONE directory, made visible only once everything in it has
# been written AND verified:
#
#   $BACKUP_ROOT/taskflow-<UTC timestamp>/
#     db.dump          pg_dump custom format (pg_restore-able, compressed)
#     media.tar.gz     the `media` volume  (uploads, /app/media in `web`)
#     minio.tar.gz     the `minio_data` volume (static assets bucket)
#     MANIFEST.txt     what was backed up: tables, rows, file counts, sizes
#     SHA256SUMS       checksums of the three archives
#
# A failed run leaves nothing behind but a log line, and never deletes an
# older backup. After a SUCCESSFUL run, only the newest $KEEP backups stay.
#
# Not backed up on purpose: the raw `pgdata` volume (a live data directory
# copied mid-write is not a consistent backup; db.dump is), and .prod.env
# (it lives age-encrypted in the repo).
#
# Restore (stop `web` first so nothing writes mid-restore):
#   cd $COMPOSE_DIR && docker compose stop web
#   docker compose exec -T postgres sh -c 'pg_restore --clean --if-exists --no-owner -U "$POSTGRES_USER" -d "$POSTGRES_DB"' < db.dump
#   tar -xzf media.tar.gz -C "$(docker volume inspect backend_media --format '{{.Mountpoint}}')"
#   tar -xzf minio.tar.gz -C "$(docker volume inspect backend_minio_data --format '{{.Mountpoint}}')"
#   docker compose start web
#
# Off-site copies (AWS S3) are the next step: upload the finished directory
# in `offsite_copy` below.
set -Eeuo pipefail

COMPOSE_DIR="${COMPOSE_DIR:-/home/taskflow_mcp_server/backend}"
BACKUP_ROOT="${BACKUP_ROOT:-/home/taskflow_mcp_server/backups}"
KEEP="${KEEP:-8}"                 # 8 weekly backups = about two months
PROJECT="${PROJECT:-backend}"     # the compose project name
MIN_FREE_MB="${MIN_FREE_MB:-2048}"

log() { printf '%s %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*"; }
die() { log "FAILED: $*"; [[ -n "${WORK:-}" ]] && rm -rf "$WORK"; exit 1; }

# One run at a time: a slow run must not overlap the next cron firing.
mkdir -p "$BACKUP_ROOT"
exec 9>"$BACKUP_ROOT/.backup.lock"
flock -n 9 || die "another backup is still running"

TS="$(date -u +%Y%m%dT%H%M%SZ)"
FINAL="$BACKUP_ROOT/taskflow-$TS"
WORK="$BACKUP_ROOT/.partial-$TS"
trap 'rm -rf "$WORK"; log "FAILED at line $LINENO (partial backup removed)"' ERR

free_mb=$(df -Pm "$BACKUP_ROOT" | awk 'NR==2 {print $4}')
(( free_mb >= MIN_FREE_MB )) || die "only ${free_mb} MB free under $BACKUP_ROOT (need $MIN_FREE_MB)"

cd "$COMPOSE_DIR"
pg="$(docker compose ps -q postgres)"
[[ -n "$pg" ]] || die "the postgres service is not running in $COMPOSE_DIR"

# A compose volume by its logical name (`media`), whatever prefix compose gave it.
volume_dir() {
  local name
  name=$(docker volume ls -q --filter "label=com.docker.compose.project=$PROJECT" --filter "label=com.docker.compose.volume=$1")
  [[ -n "$name" ]] || die "no compose volume '$1' in project '$PROJECT'"
  docker volume inspect "$name" --format '{{.Mountpoint}}'
}

mkdir -p "$WORK"
log "backup $TS starting"

# --- Database -----------------------------------------------------------------
docker exec "$pg" sh -c 'pg_dump -U "$POSTGRES_USER" -d "$POSTGRES_DB" -Fc -Z6' > "$WORK/db.dump"
tables=$(docker exec -i "$pg" pg_restore -l < "$WORK/db.dump" | grep -c 'TABLE DATA' || true)
(( tables > 0 )) || die "db.dump lists no table data"
rows=$(docker exec "$pg" sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -Atc "select coalesce(sum(n_live_tup),0) from pg_stat_user_tables"')
log "database: $tables tables, ~$rows rows"

# --- Files --------------------------------------------------------------------
archive_volume() { # <logical volume> <archive name>
  local dir src_count arc_count
  dir=$(volume_dir "$1")
  src_count=$(find "$dir" -type f | wc -l)
  tar -C "$dir" -czf "$WORK/$2" .
  arc_count=$(tar -tzf "$WORK/$2" | grep -vc '/$' || true)
  (( arc_count == src_count )) || die "$2 holds $arc_count files, the volume has $src_count"
  log "$1: $src_count files"
  printf '%s files: %s\n' "$1" "$src_count" >> "$WORK/MANIFEST.txt"
}
: > "$WORK/MANIFEST.txt"
archive_volume media media.tar.gz
archive_volume minio_data minio.tar.gz

# --- Seal ---------------------------------------------------------------------
{
  echo "taskflow backup $TS"
  echo "host: $(hostname)"
  echo "database: $tables tables, ~$rows rows"
  cat "$WORK/MANIFEST.txt"
  echo "sizes:"
  du -h "$WORK"/db.dump "$WORK"/*.tar.gz | sed "s|$WORK/||"
} > "$WORK/MANIFEST.tmp" && mv "$WORK/MANIFEST.tmp" "$WORK/MANIFEST.txt"
( cd "$WORK" && sha256sum db.dump media.tar.gz minio.tar.gz > SHA256SUMS )
mv "$WORK" "$FINAL"
trap - ERR
log "backup $TS done: $FINAL ($(du -sh "$FINAL" | cut -f1))"

# --- Off-site (next step) -----------------------------------------------------
offsite_copy() {
  : # e.g. aws s3 cp --recursive "$FINAL" "s3://<bucket>/taskflow/$(basename "$FINAL")/"
}
offsite_copy

# --- Retention: only after a good run, keep the newest $KEEP ----------------------
mapfile -t old < <(ls -1d "$BACKUP_ROOT"/taskflow-*/ 2>/dev/null | sort -r | tail -n +"$((KEEP + 1))")
for dir in "${old[@]}"; do
  rm -rf -- "$dir"
  log "pruned $(basename "$dir")"
done
