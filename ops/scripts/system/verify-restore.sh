#!/usr/bin/env bash
# Verify a restored PostgreSQL-backed instance and artifact files.
#
# Usage:
#   ops/scripts/system/verify-restore.sh [--mode dev|test|prod] [--bundled-postgres] [--content]
#
# Checks the restored database/schema, the presence of Artifact files, and the
# presence and size of every stored file that the database calls available.
# --content also reads those stored files and compares their hashes.
# Exit 2 indicates Artifact paths the verifier could not check. The contents of
# Artifact files without a recorded hash and HTTP liveness require separate checks.
# --bundled-postgres verifies the database written by the offline restore tool.

set -euo pipefail
# Connection settings must stay out of shell tracing.
set +x

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=../lib/local-compose.sh
source "$SCRIPT_DIR/../lib/local-compose.sh"

MODE="${RAINVER_MODE:-dev}"
BUNDLED_POSTGRES=false
CONTENT=0

while [[ $# -gt 0 ]]; do
  case "$1" in
    --bundled-postgres) BUNDLED_POSTGRES=true; shift ;;
    --content) CONTENT=1; shift ;;
    --mode) MODE="$2"; shift 2 ;;
    -h|--help) grep '^#' "$0" | sed 's/^# \{0,2\}//'; exit 0 ;;
    *) echo "ERROR: unknown option: $1" >&2; exit 1 ;;
  esac
done

local_compose_init "$MODE"

if [[ ! -d "$MODE_ROOT" ]]; then
  echo "ERROR: mode root not found: $MODE_ROOT" >&2
  exit 1
fi
local_compose_lock_instance "verifying a restore"

failures=0

record_failure() {
  echo "ERROR: $*" >&2
  failures=$((failures + 1))
}

fatal() {
  echo "ERROR: $*" >&2
  exit 1
}

DB_URI=""
DATABASE_URL_VALUE=""
if [[ "$BUNDLED_POSTGRES" == false ]]; then
  DATABASE_URL_VALUE="$(local_compose_setting DATABASE_URL || true)"
fi
if [[ -n "$DATABASE_URL_VALUE" ]]; then
  # A mode env file may still use the `postgresql+psycopg:` scheme.
  DB_URI="${DATABASE_URL_VALUE/#postgresql+psycopg:\/\//postgresql:\/\/}"
  if [[ "$DB_URI" != postgresql://* && "$DB_URI" != postgres://* ]] ||
     [[ "$DB_URI" == *$'\n'* || "$DB_URI" == *$'\r'* ]]; then
    fatal "DATABASE_URL must be a PostgreSQL connection string"
  fi
fi

psql_query() {
  local sql="$1"
  if [[ -n "$DB_URI" ]]; then
    local status
    # libpq diagnostics can repeat connection parameters or server-supplied
    # text. Report the fixed failure stage and let the caller name the check.
    if (unset DATABASE_URL; exec python3 "$SCRIPT_DIR/verify_restore_libpq.py" "$sql") <<<"$DB_URI" 2>/dev/null; then
      return 0
    else
      status=$?
    fi
    case "$status" in
      10) echo "ERROR: external database client needs libpq on the verification host" >&2 ;;
      11) echo "ERROR: external database connection failed (check DATABASE_URL, network, TLS and authentication)" >&2 ;;
      12) echo "ERROR: external database rejected the verification query" >&2 ;;
      *) echo "ERROR: external database verification client failed (exit $status)" >&2 ;;
    esac
    return "$status"
  else
    "${COMPOSE[@]}" exec -T postgres psql -X -v ON_ERROR_STOP=1 -U "$PGUSER" -d "$PGDB" -Atc "$sql" </dev/null
  fi
}

echo "[verify] mode:      $MODE"
echo "[verify] mode root: $MODE_ROOT"
if [[ -n "$DB_URI" ]]; then
  echo "[verify] database:  DATABASE_URL from env (redacted)"
else
  PGDB="$(local_compose_setting_or_default POSTGRES_DB rainver)"
  PGUSER="$(local_compose_setting_or_default POSTGRES_USER rainver)"

  local_compose_validate_pg_identifier "POSTGRES_DB" "$PGDB"
  local_compose_validate_pg_identifier "POSTGRES_USER" "$PGUSER"

  echo "[verify] database:  compose postgres service database '$PGDB'"
  trap 'local_compose_stop_postgres_if_started "verify"' EXIT

  if ! local_compose_ensure_postgres_ready "verify" "$PGUSER"; then
    fatal "postgres service is not ready for mode '$MODE'"
  fi
  echo "[verify] postgres service: ready"
fi

if ! migration_table_exists="$(psql_query "SELECT to_regclass('public.server_schema_migrations') IS NOT NULL;")"; then
  fatal "failed to query server_schema_migrations"
fi
if [[ "$migration_table_exists" != "t" ]]; then
  fatal "server_schema_migrations table is missing"
fi
if ! migration_versions="$(psql_query "SELECT version FROM server_schema_migrations ORDER BY version;")"; then
  fatal "failed to read server_schema_migrations.version"
fi
if [[ -z "$migration_versions" ]]; then
  fatal "server_schema_migrations has no version rows"
fi
echo "[verify] schema migrations: $(echo "$migration_versions" | paste -sd ',' -)"

for table in spaces users runs proposals artifacts activity_records; do
  if ! exists="$(psql_query "SELECT to_regclass('public.$table') IS NOT NULL;")"; then
    record_failure "failed to check table: $table"
    continue
  fi
  if [[ "$exists" != "t" ]]; then
    record_failure "missing table: $table"
    continue
  fi
  if ! count="$(psql_query "SELECT count(*) FROM \"$table\";")"; then
    record_failure "failed to count table: $table"
    continue
  fi
  echo "[verify] table $table: $count rows"
done

# A backup from before shared files has no locations to check.
if ! locations_exist="$(psql_query "SELECT to_regclass('public.file_blob_locations') IS NOT NULL;")"; then
  fatal "failed to query file_blob_locations"
fi
# A path that is a stored file's as well is checked as that file, whose size and hash are known.
not_stored=""
if [[ "$locations_exist" == "t" ]]; then
  not_stored="AND NOT EXISTS (SELECT 1 FROM file_blob_locations l WHERE l.state = 'available' AND l.bucket = 'artifacts' AND l.space_id = artifacts.space_id AND l.object_key = artifacts.storage_path) "
fi
if ! artifact_paths="$(psql_query "SELECT json_build_array('artifacts', storage_path) FROM artifacts WHERE storage_path IS NOT NULL AND btrim(storage_path) <> '' ${not_stored}ORDER BY id;")"; then
  fatal "failed to query artifact storage paths"
fi
if [[ "$locations_exist" == "t" ]]; then
  if ! location_paths="$(psql_query "SELECT json_build_array(l.bucket, l.object_key, b.byte_size, b.sha256) FROM file_blob_locations l JOIN file_blobs b ON b.id = l.blob_id WHERE l.state = 'available' ORDER BY l.id;")"; then
    fatal "failed to query shared file locations"
  fi
  if [[ -n "$location_paths" ]]; then
    artifact_paths="${artifact_paths:+$artifact_paths$'\n'}$location_paths"
  fi
fi

artifact_status=0
if [[ -n "$artifact_paths" ]]; then
  # Use Compose's resolved server environment and binds. Do not print the
  # resolved document, which also contains unrelated application secrets.
  docker_endpoint="${DOCKER_HOST:-}"
  if [[ -n "${DOCKER_CONTEXT:-}" || -z "$docker_endpoint" ]]; then
    docker_endpoint="$(docker context inspect --format '{{.Endpoints.docker.Host}}' 2>/dev/null)" || docker_endpoint=""
  fi
  compose_config=""
  if [[ "$docker_endpoint" == unix://* ]]; then
    compose_config="$("${COMPOSE[@]}" config --format json 2>/dev/null)" || compose_config=""
  else
    echo "[verify] Artifact paths unavailable: the Docker endpoint is not a local Unix socket." >&2
  fi
  python3 - "$MODE_ROOT" "$CONTENT" 3<<<"$compose_config" 4<<<"$artifact_paths" <<'PY' || artifact_status=$?
import hashlib
import json
import os
import posixpath
import stat
import sys
from pathlib import Path, PurePosixPath


def container_path(value, base):
    return PurePosixPath("/" + posixpath.normpath(posixpath.join(base, value)).lstrip("/"))


def server_storage(config):
    server = json.load(config)["services"]["server"]
    env = server.get("environment", {})
    working_dir = server.get("working_dir") or "/app/server"
    home = container_path((env.get("RAINVER_HOME") or "").strip() or "/rainver", working_dir)
    root = (env.get("ARTIFACT_STORAGE_ROOT") or "").strip()
    artifact_dir = container_path(root, working_dir) if root else home / "storage/artifacts"
    mounts = [(container_path(m["target"], "/"), m) for m in server.get("volumes", [])]
    for tmpfs in server.get("tmpfs", []):
        mounts.append((container_path(tmpfs.split(":", 1)[0], "/"), {"type": "tmpfs"}))
    roots = {"artifacts": artifact_dir, "files": home / "storage/files"}
    return roots, sorted(mounts, key=lambda pair: len(pair[0].parts), reverse=True)


paths = [json.loads(row) for row in os.fdopen(4) if row.strip()]
mode_root = Path(sys.argv[1]).resolve()
archive_dirs = [mode_root / name for name in ("storage", "artifacts", "config", "workspaces")]
try:
    roots, mounts = server_storage(os.fdopen(3))
except (KeyError, TypeError, ValueError):
    print("[verify] Artifact paths unavailable: could not resolve the Compose server configuration.", file=sys.stderr)
    roots, mounts = {}, []

compare_content = sys.argv[2] == "1"
present = missing = invalid = unchecked = external = compared = different = 0


def differs(path, found, size, sha256):
    """What the database recorded of a stored file that is not so on the disk."""
    global compared
    if size is not None and found.st_size != size:
        return f"has {found.st_size} bytes instead of {size}"
    if compare_content and sha256 is not None:
        compared += 1
        digest = hashlib.sha256()
        with open(path, "rb") as content:
            while chunk := content.read(1024 * 1024):
                digest.update(chunk)
        if digest.hexdigest() != sha256:
            return "has another content"
    return None


for bucket, relative, *recorded in paths:
    if relative.startswith("/") or ".." in relative.replace("\\", "/").split("/"):
        print(f"ERROR: invalid path in {bucket} storage: {relative!r}", file=sys.stderr)
        invalid += 1
        continue
    target = roots[bucket] / relative if bucket in roots else None
    bind = next(((mount, spec) for mount, spec in mounts if target is not None and target.is_relative_to(mount)), None)
    if bind is None or bind[1].get("type") != "bind" or not Path(bind[1].get("source") or "").is_absolute():
        unchecked += 1
        continue
    mount, spec = bind
    try:
        host_file = Path(spec["source"]).resolve() / target.relative_to(mount)
        # A symlink appearing inside a bind can resolve differently in the
        # container namespace. A host path check cannot prove its target.
        if host_file.resolve() != host_file:
            unchecked += 1
            continue
        external += not any(host_file.is_relative_to(directory) for directory in archive_dirs)
        found = host_file.stat()
        if stat.S_ISREG(found.st_mode):
            problem = differs(host_file, found, *recorded) if recorded else None
            if problem is None:
                present += 1
            else:
                different += 1
                print(f"ERROR: damaged file in {bucket} storage: {relative!r} {problem}", file=sys.stderr)
            continue
    except FileNotFoundError:
        pass
    except (OSError, RuntimeError):
        unchecked += 1
        continue
    print(f"ERROR: missing or non-regular file in {bucket} storage: {relative!r}", file=sys.stderr)
    missing += 1

print(f"[verify] artifact and shared file refs: {len(paths)} total, {present} present, {invalid} invalid, {missing} missing, {unchecked} not checked")
if different:
    print(f"[verify] stored files that are damaged: {different}")
if compare_content:
    print(f"[verify] stored file contents compared with their recorded hash: {compared}")
if external:
    print(f"[verify] artifact archive scope: {external} reference(s) outside standard offline archive directories")
if unchecked:
    print("[verify] Some Artifact paths could not be checked on a local bind mount. Verify the corresponding storage separately.", file=sys.stderr)
sys.exit(1 if invalid or missing or different else 2 if unchecked else 0)
PY
else
  echo "[verify] artifact and shared file refs: 0 total, 0 present, 0 invalid, 0 missing, 0 not checked"
fi
if [[ "$CONTENT" == 1 ]]; then
  echo "[verify] artifact content: not verified where no hash is recorded"
else
  echo "[verify] artifact content: not verified (--content compares stored files with their recorded hash)"
fi

if (( artifact_status == 1 )); then
  record_failure "artifact file reference checks failed"
fi
if (( failures > 0 )); then
  echo "[verify] FAILED ($failures issue(s))." >&2
  exit 1
fi
if (( artifact_status != 0 )); then
  echo "[verify] INCOMPLETE (Artifact paths not checked)." >&2
  exit 2
fi

echo "[verify] ok (database checks and Artifact and shared file presence)"
