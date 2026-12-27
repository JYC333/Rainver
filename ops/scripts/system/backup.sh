#!/usr/bin/env bash
# Full-system backup while the app services are stopped.
#
# Runs the backup command of the server image, so an offline archive is made as
# BackupService makes one: from one database snapshot, under the backup lock,
# and only if every stored file the database names is there.
#
#   no option          an incremental archive in $RAINVER_ROOT/<mode>/backups, or
#                      where BACKUP_ROOT of the instance says below /rainver. It
#                      names the files under storage/, whose bytes are kept once
#                      in backups/objects/. Copy it elsewhere only together with
#                      that directory.
#   --self-contained   an archive that holds every file itself, in backups/
#   --output DIR       always a self-contained archive, in DIR
#
# The live PostgreSQL data directory (db/postgres) and credentials are never
# archived. Run it as the owner of the data root. Restore with ops/scripts/system/restore.sh.
#
# Use this when app services are stopped; the script starts PostgreSQL if needed
# and stops it afterward only when it started it. When the server is
# running, the scheduled BackupService (or POST /api/v1/system/backups/manual)
# is canonical. In prod mode the image of RAINVER_IMAGE_TAG is used, which is
# not downloaded when that sha- tag is already on this machine.
#
# Usage:
#   ops/scripts/system/backup.sh [--mode dev|test|prod] [--self-contained | --output DIR] [--include-logs] [--force-running]

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=../lib/local-compose.sh
source "$SCRIPT_DIR/../lib/local-compose.sh"

MODE="${RAINVER_MODE:-dev}"
OUTPUT_DIR=""
FORCE_RUNNING=false
OPTIONS=()

# ── Argument parsing (before computing mode-dependent paths) ───────────────────
while [[ $# -gt 0 ]]; do
  case "$1" in
    --mode)         MODE="$2"; shift 2 ;;
    --output)       OUTPUT_DIR="$2"; shift 2 ;;
    --self-contained) OPTIONS+=(--self-contained); shift ;;
    --include-logs) OPTIONS+=(--include-logs); shift ;;
    --force-running) FORCE_RUNNING=true; shift ;;
    -h|--help)      grep '^#' "$0" | sed 's/^# \{0,2\}//'; exit 0 ;;
    *) echo "ERROR: unknown option: $1" >&2; exit 1 ;;
  esac
done

local_compose_init "$MODE"

if [[ ! -d "$MODE_ROOT" ]]; then
  echo "ERROR: data root not found: $MODE_ROOT" >&2
  exit 1
fi

CALLER="$(id -u)"
if [[ ! -O "$MODE_ROOT" && "$CALLER" != 0 ]]; then
  echo "ERROR: run this as the owner of $MODE_ROOT: $(id -un) may not read its backups." >&2
  exit 1
fi
if [[ -n "$OUTPUT_DIR" && "$CALLER" == 0 ]]; then
  echo "ERROR: --output is refused as root: it writes as the user who runs this, and what root leaves in the backup directory locks the server out." >&2
  echo "       Run this as the owner of $MODE_ROOT, who must be able to write to $OUTPUT_DIR." >&2
  exit 1
fi

# The server reads its settings from this file, and sees the data root as /rainver.
BACKUP_ROOT_INSIDE="$(local_compose_env_value BACKUP_ROOT "$MODE_ROOT/.server.env" || true)"
BACKUP_ROOT_INSIDE="${BACKUP_ROOT_INSIDE:-/rainver/backups}"
BACKUP_ROOT_INSIDE="${BACKUP_ROOT_INSIDE%/}"
# A name that is empty, `.` or `..` could mean the data root itself, or a place outside it.
if [[ "$BACKUP_ROOT_INSIDE" != /rainver/?* || "$BACKUP_ROOT_INSIDE/" == *//* || "$BACKUP_ROOT_INSIDE/" == */./* || "$BACKUP_ROOT_INSIDE/" == */../* ]]; then
  echo "ERROR: BACKUP_ROOT is $BACKUP_ROOT_INSIDE, which this script cannot find on this machine. Set a directory below /rainver, which is $MODE_ROOT, or none." >&2
  exit 1
fi

PGUSER="$(local_compose_setting_or_default POSTGRES_USER rainver)"
local_compose_validate_pg_identifier "POSTGRES_USER" "$PGUSER"

local_compose_lock_instance "taking an offline backup"
local_compose_require_stopped_applications "offline full-system backup" "$FORCE_RUNNING"

VERIFY_STAGING=""
trap 'local_compose_stop_postgres_if_started "backup"; [[ -z "$VERIFY_STAGING" ]] || rm -rf "$VERIFY_STAGING"' EXIT

local_compose_prepare_prod_server_image
if ! local_compose_ensure_postgres_ready "backup" "$PGUSER"; then
  exit 1
fi

RUN=(run --rm -T --no-deps)
[[ "$MODE" != prod ]] || RUN+=(--pull never)
ARCHIVE_DIR="$MODE_ROOT/${BACKUP_ROOT_INSIDE#/rainver/}"
if [[ -n "$OUTPUT_DIR" ]]; then
  install -d -m 700 "$OUTPUT_DIR"
  ARCHIVE_DIR="$(cd "$OUTPUT_DIR" && pwd)"
  # The directory belongs to the caller, and so does the archive in it. The caller owns the data root too.
  RUN+=(--user "$(id -u):$(id -g)" -v "$ARCHIVE_DIR:/backup-output")
  OPTIONS+=(--output /backup-output)
fi

echo "[backup] mode:    $MODE"
echo "[backup] output:  $ARCHIVE_DIR"
echo "[backup] writing the archive with the server image's backup command..."
if ! written="$("${COMPOSE[@]}" "${RUN[@]}" server sh -c '
  if [ ! -f dist/modules/backups/cli.js ]; then
    echo "ERROR: this server image has no backup command. Build or select the image of this release." >&2
    exit 1
  fi
  exec node dist/modules/backups/cli.js "$@"' sh "${OPTIONS[@]}")"; then
  echo "ERROR: no archive was written." >&2
  exit 1
fi
ARCHIVE_PATH="$ARCHIVE_DIR/$(basename "$(tail -n 1 <<< "$written")")"
if [[ ! -f "$ARCHIVE_PATH" ]]; then
  echo "ERROR: the backup command named no archive in $ARCHIVE_DIR." >&2
  exit 1
fi
if [[ ! -r "$ARCHIVE_PATH" ]]; then
  echo "ERROR: $ARCHIVE_PATH was written but not checked: $(id -un) may not read it." >&2
  exit 1
fi

# ── Self-check, with what restore.sh uses ──────────────────────────────────────
VERIFY_STAGING="$(mktemp -d -t rainver-system-backup-verify-XXXXXX)"
if ! { format="$(python3 "$SCRIPT_DIR/backup_archive.py" extract "$ARCHIVE_PATH" "$VERIFY_STAGING")" &&
  case "$format" in
    rainver-backup.v1) ;;
    rainver-backup.v2) python3 "$SCRIPT_DIR/backup_archive.py" check "$VERIFY_STAGING" "$ARCHIVE_DIR/objects" >/dev/null ;;
    *) echo "ERROR: unknown backup format '$format'" >&2; false ;;
  esac; }; then
  mv "$ARCHIVE_PATH" "$ARCHIVE_PATH.unverified"
  echo "ERROR: the archive cannot be restored; it is kept as $ARCHIVE_PATH.unverified" >&2
  exit 1
fi
python3 - "$VERIFY_STAGING/backup_manifest.json" <<'PY'
import json
import sys

manifest = json.load(open(sys.argv[1], encoding="utf-8"))
for warning in manifest.get("warnings", []):
    print(f"WARNING: {warning}", file=sys.stderr)
PY

echo "[backup] done: $ARCHIVE_PATH ($(du -sh "$ARCHIVE_PATH" | cut -f1), $format)"
[[ "$format" != rainver-backup.v2 ]] ||
  echo "[backup] its stored files are in $ARCHIVE_DIR/objects; use --self-contained or --output for a copy that needs nothing else"
echo "[backup] restore with: ops/scripts/system/restore.sh $ARCHIVE_PATH --mode $MODE"
