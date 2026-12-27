# Operations and Safety

See also: [docs/BACKUP_AND_RESTORE.md](../../docs/BACKUP_AND_RESTORE.md) and [docs/TWO_PERSON_DOGFOODING_RC.md](../../docs/TWO_PERSON_DOGFOODING_RC.md).

## Data Root

All runtime data for the running environment lives under `RAINVER_HOME` — the single
instance root (in Docker it is the `/rainver` bind mount). Never store runtime data in the source repository.

`RAINVER_HOME` is **not** the parent of the `dev/`/`test/`/`prod/` mode dirs. That host-side
parent is `RAINVER_ROOT` (default `~/.rainver-data`), used only by `ops/scripts/`, which derive
`MODE_ROOT="$RAINVER_ROOT/<mode>"`.

```
RAINVER_HOME/
  .env         Deployment settings and secrets (sensitive recovery archive only)
  db/postgres/ Live PostgreSQL data directory (bind-mounted into the postgres container; never archived)
  db/dumps/    pg_dump custom-format dump files (written by ops/scripts/db/dump.sh)
  db/migration-archives/ Frozen source/target migration pairs with recovery dependencies
  storage/     Artifact storage files
  secrets/     Provider-key master key (`provider_keys.key`); no CLI credentials
  config/      Runtime configuration
  workspaces/  Project Folder files
  backups/     Backup archives (auto-pruned to BACKUP_RETENTION_COUNT); objects/ holds the bytes incremental archives share
  credential-backups/ Sensitive recovery archives (operator-managed; never in normal backups)
  logs/        Application logs (optional; excluded from backup by default)
  sandboxes/   Ephemeral sandbox state and stable CLI conversation cwd state (never backed up)
  cache/       Ephemeral cache, including isolated CLI conversation HOME state (never backed up)
```

## Backup — Canonical: Server BackupService

`BackupService` (`server/src/modules/backups/service.ts`) is the canonical full-system backup mechanism. It runs automatically on the server scheduler and writes a structured manifest into every archive. The full procedure lives in [docs/BACKUP_AND_RESTORE.md](../../docs/BACKUP_AND_RESTORE.md).

**Enable the deployment capability in `$RAINVER_ROOT/<mode>/.env`:**

```
BACKUP_ENABLED=true
```

Without `BACKUP_ENABLED=true`, no automatic backups are created. For dogfooding, this setting is required.
The instance admin manages interval, retained automatic archive count, log
inclusion, startup backup behavior, and content-access-log retention from
**Instance Settings → Operations & retention**. Those policies use the shared
instance-scoped settings store and take effect without a server restart.

**What is backed up:**

| Directory | Included |
|---|---|
| `db/rainver.dump` — PostgreSQL snapshot (`pg_dump` custom format) | Always |
| `storage/` — artifact files | Always |
| `artifacts/` — top-level artifacts directory | When present |
| `secrets/` — provider-key master key | **Never**; separate credential archive only |
| `config/` — runtime config | Always |
| `workspaces/` — Project Folder files | Always |
| `cache/host-daemon/` — the built-in execution host's own state | **Not yet**, and it holds login state — see below |
| `backups/` — previous archives | **Never** (recursion prevention) |
| `sandboxes/` — server-side sandbox clones | **Never** |
| `cache/` — ephemeral cache | **Never** |
| `logs/` — application logs | Only if `BACKUP_INCLUDE_LOGS=true` |

**A gap this topology created.** The built-in execution host keeps its managed
copies of runtimes, **their login state**, every Agent's runtime profile and its
managed workspaces under `cache/host-daemon/`, because they are the daemon's own
directory rather than the server's. `cache/` is excluded from backups. A
restored instance therefore comes back without the built-in host's logins, and
an operator has to log each copy in again from the host card. Either that
directory joins the credential archive or the daemon's config root moves out of
`cache/`; until then this is a stated recovery step, not an assumption.

CLI continuity is the vendor session inside the Agent's own runtime profile on
the execution host, tracked by the control plane as an opaque
`vendor_session_id`. Each physical invocation runs through that host's daemon:
on the built-in host in a fresh bubblewrap namespace with a per-Run HOME, on a
paired host natively under the owner's trust. Missing or invalid state fails
closed and the next turn starts a fresh session rather than resuming into one
whose store is gone; no shared vendor HOME is replay authority.

Paths are resolved on the host from a Location id or a managed container. The
application server cannot send host paths, images, or environment maps, has no
local subprocess fallback, and has no vendor CLI of its own to fall
back to. Namespace failure is terminal. Runtime Context Delivery is sent directly to the adapter and no
read-only-context staging directory or generated vendor context file exists.

**Formats** ([ADR 0042](../decisions/0042-incremental-file-backup.md)). Automatic and manual archives are
incremental (`rainver-backup.v2`): they name the files under `storage/` in `storage.manifest.jsonl`, and the
bytes are kept once in `backups/objects/<first two>/<sha256>`. An incremental archive must be copied together
with `backups/objects/`. A self-contained archive (`rainver-backup.v1`) holds everything and is what leaves the
machine: `backup.sh --self-contained` or `--output DIR`. Restore accepts both.

**Stored files:** the dump and the list of stored files come from one exported snapshot, and the lock below
keeps every object in place. A stored file that is missing or damaged fails the backup, no archive is
published, the instance admin gets an alert, and the next integrity check looks at that file first. A missing
cover and files outside the backed-up directories (`ARTIFACT_STORAGE_ROOT`) are warnings in the manifest.

**PostgreSQL backup:** `BackupService` uses `pg_dump -Fc --no-owner --no-acl` (custom format) for a consistent snapshot. It fails closed if `BACKUP_DATABASE_URL` is unset or `pg_dump` fails — no partial archive is produced. `db_snapshot_method` in the manifest is `"pg_dump_custom"`. `BACKUP_DATABASE_URL` reaches `pg_dump` only as libpq connection environment variables (host, port, user, password, database and every URI query parameter such as `sslmode`/`sslrootcert`); the command line carries no URL or password, the child receives only `PATH`/`HOME`/locale/`TMPDIR` and libpq `PG*` variables (no provider keys or other server secrets), and a URI parameter libpq does not define (for example node-postgres `ssl=true`) fails the backup instead of being dropped. The dump is restored with `pg_restore`. The live `db/postgres` data directory is **never** copied into an archive — the database is only captured logically.

For file-bearing restores, directory exchange support is probed beside each
existing target before the database is replaced. The probe leaves live targets
untouched.

**Manifest version metadata:** every manifest records `backup_format`, `app_version`, `git_commit`, `schema_migration_version`, `schema_migration_checksum`, `postgres_server_version`, and `pg_dump_version` (best-effort, `null` when undeterminable). `ops/scripts/system/restore.sh` reads these during preflight and **fails** on an unknown `backup_format`, a PostgreSQL major-version mismatch, a `schema_migration_version` this build's `server/migrations/` chain does not contain (the archive came from a newer build), or a `schema_migration_checksum` that differs from this build's copy of that file, unless `--force-incompatible-backup` is supplied — the metadata is never silently ignored. A mismatch can also mean the archive belongs to the prior schema epoch: restoring it would produce a database the migration runner refuses to start against. An archive from an older build within this same epoch is compatible: append-only migrations (`server/migrations/README.md`) let the normal migrate step at the next `start.sh` bring it forward. A prior-epoch archive has no upgrade path; do not bypass preflight with `--force-incompatible-backup` to cross the epoch. Recreate the instance from the new baseline instead.

**Pre-migration backup:** `ops/scripts/db/migrate.sh --mode prod` takes a `pg_dump` custom-format dump to `$RAINVER_ROOT/<mode>/db/dumps/pre-migrate-<ts>-from-<applied version>.dump` before server migrations run whenever the runner's `pending` check reports a pending migration (an unanswered check still dumps, without the version suffix), and aborts if it fails; non-prod opts in via `PRE_MIGRATION_BACKUP=1` / `--pre-migration-backup`.

**Archive naming:**
- Auto: `$RAINVER_ROOT/<mode>/backups/auto-YYYYMMDD-HHMMSS.tar.gz`
- Manual (API): `$RAINVER_ROOT/<mode>/backups/manual-YYYYMMDD-HHMMSS.tar.gz`
- Offline CLI: `$RAINVER_ROOT/<mode>/backups/system-YYYYMMDD-HHMMSS.tar.gz`

**Overlap protection:** `backups/.backup.lock` (`backups/lock.ts`) is shared by backups and the
[removal of stored files](../modules/files.md#lifecycle). It is a kernel lock (`flock`) that the holder
keeps on the open file, so it holds between containers of one machine and is free as soon as its
holder is gone, however that ended. There is no stale lock and nothing to clean up: the file stays, and
its text only tells people who held it last. Do not remove or replace it while the server or `backup.sh` runs.
That lets a second holder in; the first notices before it publishes an archive or deletes anything, and stops.
A backup waits up to 60 seconds for the holder. A removal holds it for 30 at most and skips its
turn while a backup runs. The directory must be on a local file system of one machine where `flock`
holds ([ADR 0042](../decisions/0042-incremental-file-backup.md)). A build from before this lock judges the file by age and text instead and may
remove it, so an older build and this one must not run against one backup directory at the same time. Fails closed if `pg_dump` fails, or if `flock` (util-linux) is missing.

**Retention:** The configured number of latest auto archives are kept; older
ones are pruned. Manual and offline archives are never pruned automatically. Afterwards the objects
that no `*.tar.gz` in `backups/` names are deleted. If one archive cannot be read or does not say completely
what it needs, no object is deleted and an alert names it.

The hourly `migration_artifact_retention` task also applies the same retained
count to generated `db/dumps/pre-migrate-*.dump` and `pre-squash-*.dump` files,
independently of `BACKUP_ENABLED`. It counts recovery points: pre-migrate dumps
naming the same applied version (`-from-NNNN`) collapse to the newest.
Manual `dump-*.dump` files remain operator-owned.
Migration and cutover dumps are published from a hidden partial file after
successful dump/validation, so retention and dependency records never count a
dump still being written.
The task removes resolved, registered `db/migration-archives/<checksum>/` pairs
only after all locally recorded dependent dumps and full-system backups have
gone. A retained manual backup may therefore pin an old chain indefinitely.
Managed preparation also seeds pending copies into other already configured
local modes, so an idle test/dev instance keeps its own upgrade path after
the source instance's backups rotate out. A pending pair resolves when its
cutover completes or when this instance's database already carries the
target chain (read from `server_schema_migrations`, e.g. after normal `up`
in prod); a database still on the source history keeps it pinned, as do
interrupted cutovers.
Unregistered external archives (including the legacy parent `migration-archives/`
catalog) are read-only discovery sources and are never recursively deleted.

Cutover and retention share `db/.migration-artifacts.lock` (exclusive directory).
Cutover leaves `db/.migration-cutover.active` after a post-stop failure, pinning
recovery files until a successful retry; its `apps` file records the services
the cutover stopped (running or restarting), which the retry restarts. Normal
failures release the mutex; SIGKILL can leave it behind. While either blocks
retention the scheduler logs a warning, marked probably stale after 24 hours,
with the recovery step. Inspect the owning processes (`migration-cutover.lock`
flock), conversion/backup and container state before manually removing a
stale mutex; never remove an active marker merely to force cleanup of a failed
conversion.

**Every BackupService archive contains `backup_manifest.json`** with format version, kind, timestamp, source root, included/excluded paths, db snapshot method, and warnings.

**Manual trigger** (instance administrator session; not a space-member API):
```bash
curl -X POST http://localhost:3000/api/v1/system/backups/manual --cookie 'better-auth.session_token=<admin-session>' \
  -H "Idempotency-Key: $(uuidgen)"
# 202 receipt {status:"succeeded",data:{id,...,status:"pending"}}; the archive is written after commit:
curl http://localhost:3000/api/v1/system/commands/<command-id> --cookie 'better-auth.session_token=<admin-session>'
```

## Backup — Offline: ops/scripts/system/backup.sh

Use `ops/scripts/system/backup.sh` when app services are stopped. It runs the server image's backup command (`dist/modules/backups/cli.js`) with the server's mounts, so there is one implementation, then checks the archive with the helper `restore.sh` uses (`backup_archive.py`). It starts PostgreSQL if needed. Offline operations check for running, restarting, and paused app containers and hold the instance lock shared by the bundled lifecycle commands.

Sensitive recovery state is separate: `ops/scripts/system/backup-credentials.sh` writes an
archive containing `secrets/` plus the mode `.env` as `instance.env`, and
`restore-credentials.sh` restores `secrets/` explicitly while publishing `.env.restored` for
review by default. `--restore-env` is required to replace the active `.env`. Normal restore
never overwrites either sensitive location. Local data and sensitive archives protect against
deletion only, not host loss; encrypt both separately with GPG and copy them offsite, with the
passphrase stored separately, before claiming host-loss protection.

```bash
ops/scripts/system/backup.sh --mode dev
ops/scripts/system/backup.sh --mode prod --include-logs
ops/scripts/system/backup.sh --mode prod --output DIR   # self-contained, for another machine
```

DB-only expert tools live under `ops/scripts/db/` (`dump.sh`, `restore.sh`).

## Restore

Restore is always **manual and explicit**. Follow the
[full-system restore runbook](../../docs/BACKUP_AND_RESTORE.md#restore-full-system-single-command)
to stop app services, restore the database and file data, then bring the app
back up for verification.

Both restore entry points read the migration chain and verify the
reconciliation commands inside the selected server image. Production uses one
verified commit image throughout. They restore with `--no-owner --no-acl`
into a staging database, reconcile plugin and
[runtime roles](../decisions/0031-runtime-database-roles.md) there, and verify
the required application and backup access when role activation is enabled.
PostgreSQL renames the staged and previous databases in one transaction. The
previous generation remains available under the reported protection name
with connections disabled. Full-system restore replaces each prepared file
directory after the database switch. It prints the protection name and the
replaced directories if a later file step fails. `--force` overwrites existing
file data. The PostgreSQL storage directory stays in place. For an incremental archive the preflight
reads every object the archive names, from `objects/` beside it or `--objects DIR`, and stops before any
change when one is missing or damaged, a path is unsafe, or there is no room.

**After restore, verify before resuming writes:** `verify-restore.sh --bundled-postgres --content` compares every
stored file with its recorded size and hash. Then:
1. `curl -s http://localhost:3000/api/v1/server/health` — expected: `{"status":"ok","service":"server","checks":{"database":"ok"}}`
1b. `GET /api/v1/status` as a space owner/admin — expected `overall: "ok"`, a
   running `jobs_worker`, and no `stalled` entry in `scheduler_tasks`. A
   restored instance whose background loops did not come back reads healthy on
   step 1 alone.
2. Spaces and users readable.
3. Memory, artifacts, proposals, and runs readable.
4. Activity inbox survives.
5. RunStep replay survives for a known run.

## Object Lifecycle States

| State | Meaning |
|---|---|
| `active` | Normal, readable, participates in queries and UI by default |
| `hidden` | Not shown in default queries but recoverable |
| `archived` | Removed from active use; preserved for audit; not in default reads |
| `stale` | Path or dependency unavailable; metadata preserved; recoverable |
| `superseded` | A newer version exists; old row kept for provenance |
| `pending_delete` | Marked for deletion; awaiting approval, retention period, or review gate |
| `deleted` | Soft-deleted; row retained for audit; content may be redacted |
| `redacted` | Content replaced with tombstone; identity and timestamps preserved |

## Archive, Delete, and Hard Delete

- **Archive** — marks object `archived`. Reversible. Full provenance preserved. Not shown in default reads.
- **Soft delete** — marks status `deleted`. Row retained for audit. Content may be redacted.
- **Purge** — destroys the content of something in a recycle bin, at the word of the person who
  manages it or 30 days after it went there. The row stays as a tombstone without content. It
  exists for files ([`file.purge`](../modules/files.md#lifecycle)) and for Room conversations
  (`rooms/conversationTrash.ts`). It never happens without the recycle bin first, and no Agent
  can ask for it.
- **Hard delete** — permanently removes row and linked files. **Not exposed through any public API.** Reserved for legal compliance only, requiring `pending_delete` → review → execute sequence.

### Stored files

Four scheduled tasks end unfinished uploads, purge files, remove objects and check integrity
([Lifecycle](../modules/files.md#lifecycle)). They stop by themselves and alert the instance
admin when

- the storage is not mounted (its marker is absent): no row changes and nothing is removed.
  Mount it again; never create the marker by hand in an empty directory;
- more than 100 objects, or more than a tenth of them, belong to no file: none is removed. The
  usual cause is a database restored without its files. Restore the matching pair before
  deleting anything;
- one integrity run finds more than 10 lost or damaged objects: none of these losses is recorded,
  and damaged copies and covers stay as they are. Copies it found good before it stopped are
  noted as checked, and those that had been lost are available again. Check the disk or restore
  the files.

Each of these alerts comes once while its state goes on, however many runs meet it, and again when
the state returns after it was over. Mark the notice as reviewed to keep it quiet meanwhile; one
archived by hand comes back with the next run.

## Project Folder Lifecycle

Archiving a Project Folder (`DELETE /projects/{id}/folders/{folderId}`) disables
new Folder-backed execution but never deletes, moves, or rewrites the
physical directory; all metadata (id, name, tasks, runs, artifacts,
proposals, audit references) is fully preserved. Unregistering
(`POST /projects/{id}/folders/{folderId}/unregister`) removes only the
Rainver registration row — it never touches disk either — and is refused with
409 `project_folder_in_use` while any record still references the Folder. There is no
automatic missing-path detection or stale-marking scan; `POST
/projects/{id}/folders/scan` only lists unregistered directories eligible
for the "connect existing" creation flow.

Operator restores an archived Folder: `PATCH /projects/{id}/folders/{folderId}` setting `status=active`.

## Minimal Failure Alerting

- `/health` and `/api/v1/server/health` execute a database probe and return 503 when
  PostgreSQL is unreachable. They are a container probe only: they stay 200 while a
  scheduled task has silently stopped turning or the jobs worker never started.
- `GET /api/v1/status` (space owner/admin) reports component-level status —
  database, per-scheduled-task liveness, jobs worker presence, and queue depth.
  This is the surface that detects a *stalled* task, which raises no exception
  and therefore triggers no alert on its own. See
  [../modules/server-status.md](../modules/server-status.md).
- A job that reaches `max_attempts`, a scheduled automation fire failure, or a scheduler
  task exception writes a deduplicated `operational_alert` pointer into Activity Inbox.
- A scheduled task that exceeds its reporting deadline emits the same
  `scheduler_task_failed` alert as a thrown error, and no further pass of that
  task starts until the outstanding one settles. The hung pass itself is not
  cancelled; the deadline reports, it does not abort.
- Server shutdown runs cleanup once. A failed cleanup step is logged, remaining
  steps still run, and the process exits with status 1. During startup, shutdown
  closes any listeners that finish opening and prevents background services from starting.
  Listener failures are logged even during shutdown. If a listener fails before shutdown
  begins, it triggers the same cleanup and exits with status 1. Shutdown stops the ACP
  adapter refresh timer before draining the worker.
- A slow alert sink retains only the newest pending failure per scheduled task.
  A successful pass or shutdown drops the pending failure.
- Job and automation alerts are scoped to their owning space/user. Instance scheduler alerts
  fan out to an active owner/admin in every space, including shared/team-only instances. Alert persistence is best-effort and never masks the
  originating failure or changes retry/schedule semantics.
- These alerts are durable in-product signals, not an external paging guarantee. Operators
  must still inspect Activity Inbox and logs; webhook paging remains separately configured.

## Deployment Boundary

- App container does not restart or rebuild itself.
- Production runs CI-published images (`ghcr.io/jyc333/rainver-*`, tag from
  `RAINVER_IMAGE_TAG`, default `stable`); the prod machine pulls and never builds.
  Rolling back is re-running `start.sh --prod` with a `sha-<commit>` tag.
- Product deployment routes create instance-admin `deployment_jobs`; the deployer's pull loop claims one every thirty seconds and reports each stage. A failed stage ends the job with that stage named and the dump path in its log tail; nothing rolls back automatically. An update is refused when no deployer has reported in three minutes, because a queued one pauses unattended work until the sweep releases it.
- The drain accepts only a present nonnegative integer Run count. Malformed
  responses count as failed reads. Stage cancellation and timeout signal the
  process group created for the stage, including when its leader has exited.
- An instance update advances the server, frontend, and sandbox-runner together at a verified commit. The deployer image and its `ops/` tree are installed together by the host update path. See [Deployment](../modules/deployment.md#instance-update) for the channel resolution, deployer skew and recovery procedure.
- Migrations are applied before the services are recreated, so a release's schema must stay readable by the build it replaces (B59).
- The privileged deployer socket is container-private and is not reachable from server or agent runtimes.
- Deployer `ALLOWED_JOB_TYPES`: `rebuild_rainver`, `restart_rainver`, `health_check`. No arbitrary shell.
- Self-evolution/code-patch/capability paths cannot submit deployer jobs. The product
  trigger is an administrator-created job the deployer pulls (ADR 0020); its stage
  events are the durable audit, and no Agent, automation, job, or scheduler path can
  create one. An update is refused outside production.
- The instance must not be exposed directly to the public internet until TLS termination,
  rate limiting, and general CSRF-token hardening have been implemented and reviewed.

## Stop Conditions

Dogfooding must stop immediately on any of these:

1. Cross-user private-space data leak.
2. Household membership access bypass.
3. Memory write bypasses proposal or active policy boundary.
4. RunStep replay missing for a completed canonical-path run.
5. Raw secret in run output, RunStep, artifact, logs, or UI.
6. BackupService fails repeatedly (no `backup_manifest.json` after two intervals).
7. Restore rehearsal fails or key data missing after restore.
8. Project Folder archive or unregister deletes, moves, or rewrites the physical directory.
9. Deployer accepts a job type not in `ALLOWED_JOB_TYPES`.
10. Self-evolution executes behavior changes without approved proposal and deployer gate.
11. Code patch partial apply with rollback failure.
12. Database transaction produces partial inconsistent active state.

## Rollback Procedure

1. Stop writes: `docker compose stop frontend server deployer sandbox-runner`.
2. Snapshot current state: `cp -a ~/.rainver-data/dev ~/.rainver-data/dev-pre-rollback-$(date +%Y%m%d-%H%M%S)`.
3. Identify known-good revision: `git log --oneline -10`.
4. Revert app: `git checkout <known-good-commit>`.
5. If data integrity is suspect, restore from last known-good backup (not the latest, which may already contain the problem).
6. Disable implicated surface in `.env`.
7. File incident note: `.agent/incidents/YYYYMMDD-<slug>.md`.
8. Re-run failing gate tests. Do not resume until they pass.

## Security Notes

- Normal backup archives exclude `secrets/` and `.env`; sensitive recovery archives contain
  `secrets/provider_keys.key`, the mode environment, and its deployment secrets. CLI login state is not
  in either; it lives with the execution host (see the `cache/host-daemon/` gap above).
- Archive permissions: `600` (owner only). Output directory: `700`.
- No raw secret values are written to stdout, logs, or manifests.
- For offsite storage: encrypt the data and credential archives separately with
  `gpg --symmetric`, verify both encrypted streams, and keep the passphrase elsewhere.
