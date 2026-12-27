# Commands

## Quick Start

For dev registration, follow the [README quick start](../README.md#quick-start)
for the browser origin, administrator email and private proxy hostname.

For prod, set `PUBLIC_BASE_URL=http://localhost:28400` in `$RAINVER_ROOT/prod/.env`
even for default access, or use the actual browser origin. See
[Production browser origin](../README.md#production-browser-origin) before
redeploying to apply edits. Both deployment paths can upgrade and migrate.

```bash
# Enable the package-manager version pinned by the root package.json and install
# every workspace package from the single pnpm lockfile.
npm install -g corepack && corepack enable
pnpm install --frozen-lockfile

# Start everything (Docker Compose). First run creates ~/.rainver-data/dev/.env from template.
# The start script applies the committed migration chain before the app services
# start; it never generates a migration (that is a developer step, below).
./ops/scripts/start.sh
# In the interactive log view, press d to detach or Ctrl+C to stop the stack.

# Other profiles (from a checkout)
./ops/scripts/start.sh --test
./ops/scripts/start.sh --prod

# Production host without a checkout: one-line bootstrap and start.
curl -fsSL https://github.com/jyc333/rainver/releases/download/prod-stable/install-prod.sh | bash
# It prompts for the administrator email; start.sh generates the DB password.
# To run noninteractively, set RAINVER_ADMIN_EMAIL for the bash process.
# The installer adds ~/.local/bin/rainver; add ~/.local/bin to PATH if needed.
# Host operations after installation:
rainver status
rainver logs -f server
rainver stop
rainver start
rainver restart
rainver restart server
rainver update
rainver version
# start/restart reuse containers and cannot apply .env edits.
# update downloads the latest stable bundle and runs production startup.

# Force rebuild images (dev/test only; prod never builds on the host)
./ops/scripts/start.sh --build

# Start in the background (docker compose up -d). Every service carries
# `restart: unless-stopped`, so a detached stack also comes back after a host
# reboot once Docker is up.
./ops/scripts/start.sh --prod --detach

# Production images: CI (.github/workflows/ci.yml, publish-images job) builds
# server, frontend, sandbox-runner, and deployer after the verify and server test jobs pass
# and pushes all four by `sha-<commit>` to ghcr.io/jyc333/rainver-<name>.
# Promotion then advances `edge` for dev or `stable` for master. The
# production start path resolves the channel from the server and pulls the
# complete release by SHA. CI reuses already-published commit images on reruns.
# From a checkout, set RAINVER_IMAGE_TAG in $RAINVER_ROOT/prod/.env
# to follow edge or pin/roll back to a sha tag. The
# checkout is optional on a prod machine; the standalone bundle carries the
# scripts, compose files, and migration files for host-side inspection.
# Update a running prod instance (pull images, migrate with pg_dump, recreate):
# Checkout deployment: update ops and recreate the stack.
git pull && ./ops/scripts/start.sh --prod --detach
# Standalone deployment: rainver update (or rerun the one-line installer).
# For a pinned bundle: rainver update --sha <40-character commit SHA>
# An existing prod .env must set RAINVER_IMAGE_TAG=sha-<same commit>.
# Rolling back across a database migration also requires a compatible dump restore.
# Use the same selected SHA for restore and the subsequent startup.
# The GHCR packages are linked to this repository by the workflow push and
# inherit its public visibility; a prod machine pulls without logging in.
```

## Conversation merge checks

For one merge on a Host with controlled rebase, open **Folder defaults** beside
**Merge into dev** in the conversation, choose **Git checks**, then click Merge.
This skips inherited tests and builds for this batch. It does not change the
Folder, cancel work already started on save or disable checks for future saves.
Leave **Folder defaults** selected to keep the usual checks.

To make Git checks the default and prevent speculative tests on save, open
Materials, Files & Code and the folder settings gear after deploying the server,
worker, web app and migration `0050_conversation_merge_checks`.
Under Conversation merges, select **Git checks**,
choose the working copy and enter the local target branch (for example `dev`).
Save with the command lists empty and background checks off for a fast merge.
No dependency preparation is needed for that choice. Explicit Run checks still
apply. Select **Use folder defaults** and save to revert. Existing settings,
other branches, Task checks, commit requirements and CI stay in effect.

For this checkout on a trusted Linux Host with cached dependencies, enter the
following lines in **Affected test commands** to also offer affected tests
at the merge button. In both examples replace `refs/heads/dev` with the actual
target ref. Commands use argv, one per line, with no shell expansion.
Use an absolute path to the Host's Node executable if it is absent from PATH.

```sh
node tools/merge-checks.mjs prepare
node tools/merge-checks.mjs imports refs/heads/dev
node tools/merge-checks.mjs affected
```

`prepare` uses the version in `.nvmrc` (current Node or the Host account's
NVM installation), the root packageManager pin, an already populated Corepack
cache in `~/.cache/node/corepack` and pnpm store in `~/.local/share/pnpm/store`.
It installs offline with the frozen lockfile and builds the shared libraries
once per clean candidate. Only enable this on a Host where the commands and
repository code are trusted to use those caches. The affected phase runs
Vitest `--changed HEAD~1` in touched packages other than the server. Server
tests are chosen from [what each test ran before](architecture/TESTING_STRATEGY.md#choosing-the-server-tests-of-a-change),
also for a change of documentation, the web app or a shared library. The web
app is built first when a chosen test opens it. Load tests are left to the full
checks. The phase stops and asks for full checks when a changed file belongs to
no package, or when the records cannot answer: none yet on this machine, or a
change of something every server test stands on.

The records are kept in `~/.cache/rainver/test-executions`. The `server` and
`load` phases replace the record of each test file that passes; the affected
phase adds to it. Run the full checks once to have them, and leave background
checks on to keep them current. An ordinary run records with
`TEST_EXECUTION_RECORD=~/.cache/rainver/test-executions pnpm test` in `server/`.

For **Full check commands** use the following as a starting point. Each phase
has a 300-second Host limit. If needed, replace a web or server line with all
its shards (for example `node tools/merge-checks.mjs server 1/4` through
`node tools/merge-checks.mjs server 4/4`, one line per shard). Commands run
sequentially with at most three Vitest workers. Server tests require Docker
and shared test PostgreSQL. The load test runs last.

```sh
node tools/merge-checks.mjs prepare
node tools/merge-checks.mjs imports refs/heads/dev
node tools/merge-checks.mjs build
node tools/merge-checks.mjs packages
node tools/merge-checks.mjs web
node tools/merge-checks.mjs server
node tools/merge-checks.mjs load
```

Optional post-merge checks use that full list on a disposable copy of the
latest landed commit after two quiet minutes. Only merges requested by the
person who saved the setting trigger this work. Selecting full checks before
publication suppresses a second run. A failed command triggers an alert and
leaves the merge in place. See [Host integration](modules/hosts.md).

### Affected tests of your own checkout

The same choice for work in progress. Name the commit to compare with; the
command covers everything that changed since, whether committed, staged, only
written or new to Git:

```sh
node tools/merge-checks.mjs affected HEAD        # before a commit: the uncommitted work
node tools/merge-checks.mjs affected origin/dev  # the whole batch since that ref
```

It builds the shared libraries, runs Vitest `--changed` in the touched packages
and the chosen server tests, and builds the web app if one of them opens it. Each
suite takes the workers it takes in an ordinary run, and its output is shown.
Uncommitted work of others in the same checkout counts as part of the change.
Without a base the command is the merge check above. It does not typecheck.

**When to run what.** Before a commit: these affected tests. Before a push, or
once per batch of commits: the full server suite, then the full web suite, not
at the same time. Record the server run, which keeps later choices right:

```sh
cd server && TEST_EXECUTION_RECORD=~/.cache/rainver/test-executions REQUIRE_TEST_POSTGRES=true pnpm test
cd apps/web && pnpm test
```

Run the full suites at once when the command stops with `Run the full suites`:
a file outside the packages changed (lockfile, `tools/`, `ops/`), something every
server test stands on changed, or most records are missing. It prints the date of
the oldest record; after many commits without a recorded full run, a choice can
[miss tests](architecture/TESTING_STRATEGY.md#choosing-the-server-tests-of-a-change).

### Server import check

From the repository root after dependency installation, compare the working
tree (including new source files) to the intended target. For example, for
local `dev` use

```sh
node tools/merge-checks.mjs imports refs/heads/dev
```

Use a commit or a ref available in that checkout. For uncommitted edits alone,
use `HEAD`. Running `pnpm exec vitest run test/importRing.test.ts` in `server/`
defaults to `HEAD`. The check also requires zero runtime import cycles in
all of `server/src`, including the schema, for every base. See the [rules and baseline](architecture/TESTING_STRATEGY.md#imports-between-modules).

The affected command always includes the import test and the full server
suite includes it in its normal shard. Both use `HEAD~1`. If a batch retains
multiple commits, include the explicit `imports` command above after `prepare`
with the actual target ref to cover the entire batch. Git-only mode runs no
project tests. CI runs the check independently against the PR base or the
pre-push commit, falling back to the first parent for events without a base.

## Test timing semantics

Server/web import, individual-test and cumulative performance budgets are
advisory: measurements, slowest files and exceeded thresholds remain visible,
without changing a completed run's exit status. Reader browser elapsed-time
budgets also warn. Real assertions and runner/configuration errors still fail.

All packages disable Vitest's elapsed-runtime failures with `testTimeout: 0`
and `hookTimeout: 0`; server browser configs inherit these settings. The existing
reporter warns on completed tests or files (including hooks) exceeding 5s;
server/web also keep their end-of-run budget warnings. Functional observation waits still fail when their
expected state never appears. Production safety deadlines are unchanged.

When nothing in a run starts or finishes for 15 minutes, the reporter prints
`STALLED` with the tests still open, ends their workers and lets the remaining
files run; the run fails. Cancel sooner with Ctrl-C or the terminal tool's
existing session cancellation. CI retains its outer job timeouts (45 minutes for
`verify` and for each of the three `server tests` shards). A cancelled/unfinished run is **incomplete**, never passed and not
an assertion failure; check the exit/signal even if earlier cases passed. See
[Testing Strategy](architecture/TESTING_STRATEGY.md#execution-deadlines-are-not-completed-performance-measurements)
for warning and cancellation limitations.

```bash
# Focused budget semantics regression checks, from repository root.
# Loads the real package configs; build protocol first (pnpm --filter @rainver/protocol build).
node --test tools/vitest/budgetReporter.test.mjs tools/vitest/workerBudget.test.mjs tools/vitest/executedTests.test.mjs tools/typescript/prepareIncremental.test.mjs
```

## Server

```bash
cd server

# One verification flow: prepares workspace dependencies once, then checks
# types and runs Vitest without repeating lifecycle prehooks.
pnpm run verify

# Independent entry points still prepare workspace dependencies correctly.
# Warm preparation removes stale compiler output pairs and emits no unchanged
# outputs; missing JS/declarations or a changed lock discard compiler metadata.
# Build/typecheck/test
pnpm run build
pnpm run typecheck
pnpm test

# Integration setup checks official plugin source, protocol build inputs, and
# packaged files by content. A warm matching package is reused. Linux builders
# serialize with flock and stage compilation before publishing cached files.

# Local iteration: run only the files for the module you touched. The full
# server suite takes 7–10 minutes (web ~2); one file is 5–20s. Real-Postgres files
# work alone — each clones its own database from the shared template.
pnpm exec vitest run --project pure --project pure-isolated  # reviewed pure files, no Docker/plugin setup
pnpm exec vitest run test/memoryApply*                 # a file or glob
pnpm exec vitest run test/roomsDb -t "dedupe"          # one test by name
# Several checkouts test on one machine at the same time. A run takes as many workers as
# free memory has room for (about 600 MB each); `--maxWorkers=N` sets the number. Do not split
# one suite into `--shard` processes running side by side: that multiplies the workers.
# Context benchmark, no model or vendor CLI. Run after build:workspace-deps.
# Require the shared test Postgres so a skipped suite cannot look like a baseline.
REQUIRE_TEST_POSTGRES=true ./node_modules/.bin/vitest run test/contextBenchmarkDb.test.ts
# Optional diagnostic gate. Known evidence gaps also fail this mode.
CONTEXT_BENCHMARK_STRICT=true REQUIRE_TEST_POSTGRES=true ./node_modules/.bin/vitest run test/contextBenchmarkDb.test.ts
# Load tests (`loadFiles` in vitest.config.ts) and everything else, separately. `pnpm test`,
# `verify` and CI still run both: the load tests last, one at a time. While one runs, database
# test files of every other run on this machine wait; it waits up to LOAD_TEST_WAIT_SECONDS
# (default 180) for them, then runs beside them and prints `NOT ISOLATED`. For a merge recipe,
# declare the two as separate commands in this order: each gets its own time limit, and an
# interrupted verification resumes between them.
pnpm run test:functional
pnpm run test:load
# Background and user load together: 8 Agents, 3 remote Runs, 10 tabs. Without
# MIXED_LOAD_SECONDS it only checks correctness (~15s per scenario). With it, each
# scenario prints one `MIXED_LOAD {...}` line. `MIXED_LOAD_ADMISSION=off` measures the
# undivided pool. Run arms one after another on a quiet machine: `machine_load` and
# `cpu_per_second` show whether other programs took the CPU, which voids the figures. A
# measurement that could not get the machine to itself fails instead of printing figures;
# MIXED_LOAD_REPORT=1 prints the line of an ordinary check.
MIXED_LOAD_SECONDS=30 REQUIRE_TEST_POSTGRES=true node node_modules/vitest/vitest.mjs run test/mixedLoadDb -t saturated
MIXED_LOAD_ADMISSION=off MIXED_LOAD_SECONDS=30 REQUIRE_TEST_POSTGRES=true node node_modules/vitest/vitest.mjs run test/mixedLoadDb -t mixed
# A long suite split across entry files (roomsDb.1/2/3.test.ts registering
# roomsDb.suite.ts) is run by its shared prefix, as above.
# Do not reach for `vitest --changed` / `vitest related` here: measured, a
# source change selects nearly the whole suite. "Affected tests of your own checkout"
# above chooses from execution records instead: run that before committing, and the full
# suite before a push or once per batch of commits. CI runs it on every push.
# Every run prints the ten slowest files by import and test time.

# The full suite includes eight real-Chromium cases. pluginFrontendDb uses Vite dev.
# applicationsMaterialsFrontendDb, applicationsReadingFrontendDb, applicationsPluginFrontendDb,
# applicationsStandaloneEntryDb, gmailApplicationUpdatesDb (positive supervisor reply),
# taskLifecycleOperationsDb's Task Detail case and conversationStatusDb's unread case
# (screenshots: UNREAD_E2E_SHOTS, default /tmp/rainver-unread-e2e) use the built web app.
# They refuse up front a missing apps/web/dist, or one
# whose dist/build-inputs.json (the content hash of every file the build read)
# no longer matches the checkout. Prepare them as CI does: Chromium once per
# machine (Playwright Core's locked version picks its matching build), web
# after any change to what it bundles.
pnpm --dir ../apps/web exec playwright-core install chromium
pnpm --filter @rainver/protocol --filter @rainver/reader-document build && pnpm --filter @rainver/web build

# Real-Postgres tests share one tuned container and reuse it across local runs.
# Opt out when a CI/job boundary requires the container to be stopped afterward.
TESTCONTAINERS_REUSE_ENABLE=false pnpm test

# Separate opt-in Chromium journeys, each requiring real PostgreSQL.
REQUIRE_TEST_POSTGRES=true pnpm exec vitest run --config vitest.calendar-browser.config.ts
REQUIRE_TEST_POSTGRES=true pnpm exec vitest run --config vitest.information-alerts-browser.config.ts  # screenshots: INFORMATION_ALERTS_SCREENSHOTS (default /tmp/rainver-information-alerts)
REQUIRE_TEST_POSTGRES=true pnpm exec vitest run --config vitest.notes-browser.config.ts  # build apps/web first; screenshots: WORK_DOCS_SHOTS, NOTES_TREE_SHOTS, READING_NOTES_SHOTS, READER_QUESTIONS_SHOTS
REQUIRE_TEST_POSTGRES=true pnpm exec vitest run --config vitest.problem-workspace-browser.config.ts
REQUIRE_TEST_POSTGRES=true pnpm exec vitest run --config vitest.reading-browser.config.ts  # adding material: build apps/web first; screenshots: ADD_MATERIAL_SCREENSHOTS (default /tmp/rainver-add-material)
REQUIRE_TEST_POSTGRES=true pnpm exec vitest run --config vitest.source-goal-browser.config.ts
REQUIRE_TEST_POSTGRES=true pnpm exec vitest run --config vitest.task-work-browser.config.ts

# Explicit schema migrations
SERVER_DATABASE_URL=postgresql://... pnpm run migrate:status
SERVER_DATABASE_URL=postgresql://... pnpm run migrate

# Explicit unpublished-plan squash/conversion, independent of environment.
# Default convert is read-only. Apply requires stopped writers and a backup.
# Full procedure: server/migrations/README.md.
pnpm run build
../ops/scripts/db/squash-migrations.sh --help
# Prepare a managed source/target pair, selecting the first unpublished migration.
# prepare and convert --host run on the host and require Node 26.
../ops/scripts/db/squash-migrations.sh prepare --mode dev --from 0001 --name plan_name
# One-command formal Compose cutover (archives auto-matched by content and the
# database's applied history; after several squashes an instance on an older
# source converts pair by pair; the last target may be a prefix of the
# checkout, later migrations then run by normal `up`). This records and stops running/restarting applications,
# backs up, converts, and restores them on success; after a failure, rerun the
# same command to finish and restart the recorded applications.
../ops/scripts/db/squash-migrations.sh cutover --mode test
# --archive DIR is an optional explicit override for external/ambiguous catalogs.
# Generated safety dumps use the shared backup retention count (per schema
# recovery point); managed pairs stay pinned until their database has passed
# the target and all recorded backup dependencies expire. Cleanup is hourly and
# logs a warning while a cutover marker or stale mutex blocks it.
# The one-time 2026-10-22 rebase of 0001 and restoring backups from before it:
# server/migrations/README.md.

# Schema changes: edit server/src/db/schema/, then append the migration
# drizzle-kit derives from the diff. This epoch starts from the single
# server/migrations/0000_baseline.sql; after release it is frozen and future
# migrations append to it. A file any database has applied is never edited.
# Databases/backups from the previous schema epoch cannot be upgraded or
# restored into this one; instances must be recreated from the new baseline.
# Review the generated SQL and add data backfills to it before it is applied
# anywhere; use --custom for an empty file when drizzle-kit cannot derive the
# change (extension, backfill). schema:check is no-write: chain shape,
# declared extensions, and schema drift (prints the SQL a missing migration
# would contain); migrate.sh and the prod image build run it. No database is
# needed for either command. See server/migrations/README.md.
pnpm run schema:generate -- --name add_widget_color
pnpm run schema:generate -- --custom --name enable_pg_trgm
pnpm run schema:check
# Print the access rules that the source writes as database functions, as they
# are now: a changed rule goes into a new --custom migration.
pnpm run schema:access-rules

# A migration that removes something the *running* release still reads cannot
# be applied under a live server. Mark it with `-- rainver:maintenance` on a line of its own near the top
# of the SQL file (the runner scans the first 20 lines): `start.sh` and the UI update then refuse it
# and name the offline command instead (ADR 0016 §10). The distinction
# is compatibility with the running version, not whether a database changes.
# 0017_isolated_workspaces_and_retention includes former 0020: the previous release's source
# claim fails once its key is replaced (server/migrations/README.md).
SERVER_DATABASE_URL=postgresql://... node dist/db/migrateCli.js maintenance-pending  # exit 10 = pending
# Any pending migration (migrate.sh asks before its pre-migration dump): prints
# the latest applied version, then pending files; exit 10 = pending, 0 = none.
SERVER_DATABASE_URL=postgresql://... node dist/db/migrateCli.js pending
```

For the default Docker Compose setup, Postgres is **not** published to the host, so prefer the
ops helper below over direct host migrations.

Offline maintenance upgrade — the only way a maintenance-marked migration is
applied. It pulls images, waits for Runs to finish (never killing one), stops
frontend/server/sandbox-runner/deployer while keeping PostgreSQL, takes the
dump, applies the migration only if the dump succeeded, then starts again. On
failure it leaves the applications stopped, keeps the dump, and rolls nothing
back: restoring is an explicit decision, and changing image tags alone is not
a recovery.

```bash
# 0059 compacts scoped Note evidence after checking every Run's original
# receipt map. Test installations need the new server image before conversion.
./ops/scripts/start.sh --test --build --maintenance
./ops/scripts/start.sh --prod --maintenance
MAINTENANCE_DRAIN_SECONDS=1800 ./ops/scripts/start.sh --prod --maintenance
```

Default client-facing API (server): http://localhost:3000/api/v1

In dev Docker Compose, server hot reload is enabled: the service
uses the Dockerfile `dev-runtime` target, bind-mounts `server/src` and
`packages/protocol/src`, uses `server/scripts/watch-typescript.mjs` to poll
those bind mounts plus official plugin packages, compile protocol, server, and
official plugins in order, and restart the server after the complete build
succeeds. This
avoids native watcher failures on Docker bind mounts. Test and prod run compiled
JS only. Test builds the same server `runtime` and frontend Nginx `prod` targets
locally, without mounting application source or watching for changes. Update it
from the checkout with `./ops/scripts/start.sh --test --build --detach`; this
builds the server before applying its bundled migrations, builds the other
services, and recreates changed containers while preserving test data. Run it
when no work is in flight. Omitting `--build` reuses existing images. For real
work, enable backups and opt into a pre-migration dump with
`PRE_MIGRATION_BACKUP=1 ./ops/scripts/start.sh --test --build --detach`.

## Database scripts (run from repo root)

```bash
# Run committed migrations (Docker-native by default: the server migration runner
# runs inside a one-shot server container, using the in-network postgres service).
# The normal start script invokes this helper before app services start. The
# helper enforces the no-write schema check (at image build time for test/prod,
# at invocation for dev/host), then Docker-native mode creates POSTGRES_DB when
# it is missing and applies every pending migration in order.
./ops/scripts/db/migrate.sh [--mode dev|test|prod]

# Host mode: only when DATABASE_URL points to a reachable external Postgres
# (runs the server migration runner from server/; needs the Node toolchain).
DATABASE_URL=postgresql://... ./ops/scripts/db/migrate.sh --host [--mode dev|test|prod]

# Pre-migration backup: --mode prod takes a pg_dump custom-format dump to
# $RAINVER_ROOT/<mode>/db/dumps/pre-migrate-<ts>-from-<version>.dump whenever a
# migration is pending (none when nothing is pending; an unanswered check still
# dumps), and aborts if it fails. Opt into the same safety for non-prod modes:
PRE_MIGRATION_BACKUP=1 ./ops/scripts/db/migrate.sh --mode dev
./ops/scripts/db/migrate.sh --mode dev --pre-migration-backup

# Operation-manifest package changes also require the existing stopped-writer
# maintenance path on an existing database; pending/status checks use the image's
# compiled packages. No package changes means no plugin role DDL on ordinary up.
# Explicit owner-only diagnostics/repair, from server/ using the matching built
# image/packages, applications stopped and a verified pre-change backup:
# node dist/db/migrateCli.js plugin-install [--repair-failed]
# node dist/db/migrateCli.js plugin-reconcile
# These raw CLI commands do not stop apps or make a backup themselves. Never run
# them against production without explicit operational authorization. Both restore
# scripts call plugin-reconcile after --no-owner --no-acl restore. Legacy plugin
# public migrations are excluded from the operation-package installer/reconcile.
# The bundled `phd_application` package is such a change: a database without it
# reports it pending until that maintenance path installs `plugin_phd_application`.
# The rebuilt `diary` package (Plan 7) uses the same offline path. The installer
# initializes its package schema and leaves retired public tables in place.

# Operation-package schema (developer step, from server/): author the package's
# schema.ts, then generate its migration. NODE_PATH lets the package-local
# config resolve drizzle from server/node_modules; generated SQL must not create
# the schema (the offline installer provisions it). Example:
NODE_PATH=node_modules node node_modules/drizzle-kit/bin.cjs generate \
  --config ../plugins/official/phd_application/drizzle.config.ts --name <name>
# List the new id in the manifest's `migrations`, then rebuild packages:
node scripts/build-official-plugins.mjs

# Dump database to $RAINVER_ROOT/<mode>/db/dumps/
./ops/scripts/db/dump.sh

# Restore database from a pg_dump custom-format archive
./ops/scripts/db/restore.sh <path/to/dump.dump> [--mode dev|test|prod]

# Save the current dev database as the private reset baseline. The archive is
# written to $RAINVER_ROOT/dev/setup/database.dump (0600), outside the repo. It
# includes encrypted credential rows; CLI login files and provider_keys.key
# remain in $RAINVER_ROOT/dev/secrets.
./ops/scripts/db/save-dev-setup.sh

# Drop + restore the private dev setup baseline when present + migrate.
# Test/prod never consume the dev baseline. After the schema-epoch reset, a
# pre-epoch saved baseline is incompatible: use --no-dev-setup when explicitly
# recreating an empty dev database (only with separate operator authorization).
./ops/scripts/db/reset-postgres.sh [--mode dev|test|prod]
./ops/scripts/db/reset-postgres.sh --mode dev --no-dev-setup

# Open a psql shell
./ops/scripts/db/shell.sh [--mode dev|test|prod]
```

Least-privilege runtime/backup database roles ([ADR 0031](decisions/0031-runtime-database-roles.md)).
Explicit operator commands; activation needs per-instance authorization and the
procedure in [deployment](modules/deployment.md#least-privilege-database-roles-adr-0031):

```bash
./ops/scripts/db/runtime-roles.sh plan     [--mode dev|test|prod]   # read-only
./ops/scripts/db/runtime-roles.sh apply    [--mode ...] --yes       # owner channel
./ops/scripts/db/runtime-roles.sh activate [--mode ...] --yes       # services stopped
./ops/scripts/db/runtime-roles.sh rollback [--mode ...] --yes       # services stopped
# Isolated verification (test container only; the dump/restore case needs the
# docker CLI to reach the test container and fails rather than rehearsing ACLs):
cd server && pnpm exec vitest run test/runtimeRolesDb.test.ts
cd ops/scripts && python3 -m unittest test_runtime_roles
# `plan` lists each role's effective privileges beyond its target (`exceeds`);
# `apply` refuses such a role until an operator repairs it explicitly.
```

## Backup and restore (run from repo root)

```bash
# Full-system backup with app services stopped (PostgreSQL snapshot + files + manifest).
# Stop frontend, server, and deployer first; postgres must remain running.
# When the server is running, the BackupService API is canonical:
#   POST /api/v1/system/backups/manual
# It is `system.backup.create`: send an Idempotency-Key, then read the receipt's
#   GET /api/v1/system/commands/<command-id> for the archive name.
# An archive in backups/ names its stored files, whose bytes are in backups/objects/.
# --self-contained puts them into the archive; --output DIR always does. Copy one of those off the machine.
./ops/scripts/system/backup.sh [--mode dev|test|prod] [--self-contained | --output DIR] [--include-logs] [--force-running]

# Full-system restore (database + files) from one archive.
# Stop frontend, server, and deployer first; postgres must remain running.
# --objects DIR: where the stored files of an incremental archive are, if not in objects/ beside it.
./ops/scripts/system/restore.sh <archive.tar.gz> [--mode dev|test|prod] [--force] [--force-running] [--objects DIR]

# Check a restored instance. --content also reads every stored file and compares its hash.
./ops/scripts/system/verify-restore.sh [--mode dev|test|prod] [--bundled-postgres] [--content]

# Sensitive credential and deployment environment material is intentionally separate from normal data archives.
./ops/scripts/system/backup-credentials.sh [--mode dev|test|prod]
# Defaults to restoring secrets and publishing .env.restored for operator review.
./ops/scripts/system/restore-credentials.sh <credential-archive.tar.gz> [--mode dev|test|prod] [--force] [--restore-env]
```

See [docs/BACKUP_AND_RESTORE.md](../docs/BACKUP_AND_RESTORE.md) for the full model.

## Frontend

```bash
cd apps/web

# Run (development, with hot reload)
pnpm run dev
# → http://localhost:5173

# Build for production
pnpm run build

# Preview production build
pnpm run preview

# There is no lint script.

# Tests. A DOM wait that hits `asyncUtilTimeout` (15s, src/test/setup.ts)
# is a test waiting for something that never arrived. An effect from mount
# can flush after the click the test just made. Reproduce that by running
# the one file in a loop.
# Performance budget exceedances only warn; DOM wait errors still fail.
# Run this suite alone. Its budget totals are per-file sums and grow when
# another suite runs beside it.
pnpm test

# Real layout regression (separate from jsdom): build, then check the Room and
# Agent Work routes with mixed Markdown at mobile/desktop breakpoints, the
# Library Reader with a synthetic Chinese/English article, and the Project
# Agents / Rooms entries in both themes and locales (screenshots go to /tmp;
# COLLAB_SHOTS overrides /tmp/rainver-collab-shots).
# Playwright Core is a dev dependency; it does not download browsers on install.
pnpm exec playwright-core install chromium
pnpm run build
pnpm run test:layout
# CHROMIUM_EXECUTABLE=/path/to/chromium selects an existing local browser.
# LAYOUT_BASE_URL=http://localhost:3100 lets supported fixtures use a hosted build.
# CLI tools and Calendar always require the local build and preview.
# All API requests are mocked in the browser; no instance data is changed.
```

### Additional Web Chromium journeys

After building Web and installing Chromium as above, run the needed fixture
from `apps/web` with `node --test src/__tests__/<name>.browser.mjs`.
`pdf-viewer.browser.mjs` (part of `test:layout`) reads generated PDFs in Library
and Artifact detail under the production CSP, by ranges and with refused or cut ones, an upload under
way, the inline viewers and covers; it needs a current web build, and screenshots go to `PDF_SHOTS`.
`pdf-surface.browser.mjs` (part of `test:layout`) compares places and page boxes of the viewer's
surface with pdf.js.
`pdf-reader.browser.mjs` (part of `test:layout`) highlights, comments, marks areas, bookmarks, reloads and jumps back in Library and
Artifact detail in both themes, by touch at 320, 390 and 820 px too, opens a 60 MB file with 3,000 annotations, shares, and loses access, against a server in memory. It needs a current web build;
`PDF_BROWSER` is `chromium`, `firefox` or `webkit`, `PDF_SHOTS` keeps screenshots, `PDF_DIST` names another build.
`pdf-annotations.browser.mjs` measures selections and marks against generated PDFs and takes several minutes a
browser, so run it when `components/pdf` changes, and its tests apart by `--test-name-pattern`. It builds the app
itself. It takes `PDF_BROWSER` and `PDF_SHOTS` too, and `PDF_FIGURES` names a file for the figures.
`restyle-cost.browser.mjs` (part of `test:layout`) counts the elements one typed
character restyles in a 200-message conversation, and checks what an open note and
hold to talk move, in both themes and widths. `RESTYLE_COUNTS=1` prints the counts,
`RESTYLE_BUILD_DIR` measures another build and `RESTYLE_SHOTS` keeps screenshots.
`room-turn-timeline.browser.mjs` (part of `test:layout`) checks that a Room turn's
work stays in time order around additions and delegated results, live, settled
and reloaded; screenshots go to `TURN_TIMELINE_SHOTS`
(default `/tmp/rainver-room-turn-timeline`).

`file-storage.browser.mjs` opens the storage page from Settings, frees and restores space, and changes a
limit in Instance Settings, in both languages and themes at 320 to 1280 px; screenshots go to
`FILE_STORAGE_SCREENSHOTS` (default `/tmp/rainver-file-storage`).

`all-spaces.browser.mjs` opens every all-Spaces page in both languages, themes and
widths, and checks scope in navigation, partial failure, lost membership, badges and
target Spaces against a built app with synthetic APIs. Screenshots go to
`ALL_SPACES_SHOTS` (default `/tmp/rainver-all-spaces-shots`). Run one variant with
`node --test --test-name-pattern="en, light, 1280" src/__tests__/all-spaces.browser.mjs`.
In server, `REQUIRE_TEST_POSTGRES=true pnpm exec vitest run test/allSpacesListsDb.test.ts`
covers the merged reads.

`unread-prompt.browser.mjs` (part of `test:layout`) checks that rows, the For me
number and the navigation dot agree while Agents run, when they end and once read,
that a confirmed reading, a manual refresh and a failed summary behave without
any push, and that a Task links to its replies it did not show. It watches every painted
picture while lists come and go after a reading elsewhere, until a new reply lights the
row, number and dot in one, and opens Recent with one Space that is slow and one that
fails, recovers and refuses. Screenshots go to `UNREAD_SHOTS` (default `/tmp/rainver-unread-prompt`).
The Shell navigation journey covers primary and secondary routes, the Space
picker, account and Agents menus, and mobile shortcut editing in both locales
and themes. With the built app, run
`NAVIGATION_SHOTS=/tmp/rainver-navigation-shots node --test src/__tests__/shell-navigation.browser.mjs`
from `apps/web`. The fixture blocks external requests and uses synthetic data.
For Browser, build the workspace dependencies and Web first. Run
`node --test src/__tests__/project-notifications.browser.mjs` in Web with
`NOTIFICATION_SHOTS` pointing at a temporary directory. Run
`REQUIRE_TEST_POSTGRES=true pnpm exec vitest run test/browserPageDb.test.ts test/automationFireOperationsDb.test.ts`
in server and `pnpm exec vitest run test/browserHost.test.ts test/runToolImages.test.ts`
in the Host daemon. Set `CHROMIUM_EXECUTABLE` to a Chromium binary to include the
isolated official MCP test. It uses OpenSSL and a loopback HTTPS fixture.
Use `BROWSER_LOSS_CHECK=1` for the extension disconnect check. See [Browser acceptance](architecture/PRODUCT_ACCEPTANCE.md#browser-connector).

`model-source.browser.mjs` covers the Agent's model source, free check and trial,
the add-service dialog, the Space default, and Codex and Claude Code guided
sign-in in both languages, both themes and at 390, 900 and 1280 px. It presses
each fix link and checks the page the new tab lands on, that the draft stays,
what a non-administrator sees, and that a failed return address can be corrected.
Build the web app first; screenshots go to `MODEL_SOURCE_SHOTS`.

`opencode-free-model-source.browser.mjs` covers an API-bound OpenCode
conversation's model menu with 13 free models: group counts, the last entry,
the confirmation, a refused service, and a Host that reported no prices, in both
languages, both themes and at 390 and 1280 px. Build the web app first;
screenshots go to `OPENCODE_FREE_MODEL_SHOTS`.

`account-models.browser.mjs` covers one model menu for several accounts in a
Room conversation: the headings, choosing under automatic choice, and the
confirmation under a fixed account, and the Usage panel's accounts: each once,
one line per allowance, exact times and explanation on request, ticked per CLI,
and one Agent's own in Conversation settings. In both themes
and at 390 and 1280 px.
Build the web app first; screenshots go to `ACCOUNT_MODEL_SHOTS`.

`agent-create.browser.mjs` covers New Agent in the same languages, themes and
widths: from an empty Space (add a service, try it, refusal, lost answer, one
Agent, first message), from a Host sign-in, and from a Role with a Project
return. It also covers a default that is being upgraded or changes before
Create, a running trial that is left by a Space change and by navigation, and
an Agent made for another Project than the one it was opened from. It checks that no action ends under the Shell's floating buttons, also
on the conversation it opens. Build first; screenshots go to `AGENT_CREATE_SHOTS`.

`project-tabs.browser.mjs` covers the six Project tabs, the phone frame without the
bottom bar, and Materials (telling places of one name apart, search with an offline
computer, and Back one level at a time) in both languages and themes from 320 to
1440px. It also checks that a phone's file status and last lines stay clear of the floating
buttons while reading and editing, that the touched controls are 44px targets, that a Folder chosen by hand survives Back, Forward and
reload, that a conversation initialized after browsing names no browsed Folder, that
an edit that cannot be kept stays behind a phone's list without its file in the address, that
a material held at its summary has no way into the Reader, that the overview's chat, note and task starts each act once and run nothing, and that a Project's
automations list only its own. It uses the same harness and `WORKBENCH_SHOTS` directory;
notes, private chats and conversations come from `project-tabs.fixture.mjs`.

`project-workbench.browser.mjs` covers the Project frame, the general overview
and the PhD desk in both entries: the ⋯ menu by permission, the chat's default and
remembered state, tabs and the pages without one, busy, empty and read-only Projects, and a
PhD Project with 57 open and 94 waiting items under long Chinese and English
names. The records are synthetic, live only in the two `*-workbench.fixture.mjs`
files and are served by request mocks. `project-workbench-edges.browser.mjs` uses the
same fixtures and harness for what those journeys pass by: no Space event in a
Project, one leading action, the weekly review without updates, long bilingual rows
from 320 to 1440px, what floats over a phone list, 44px targets, the evidence dialog by
keyboard deep in a list, the `/apply` heading without access, and the chat while the
window is resized. To reproduce the review screenshots, build
Web and run both from `apps/web` with a directory for them:

```bash
WORKBENCH_SHOTS=/tmp/workbench-shots node --test --test-concurrency=1 \
  src/__tests__/project-workbench.browser.mjs \
  src/__tests__/project-workbench-edges.browser.mjs
```

Run `REQUIRE_TEST_POSTGRES=true pnpm exec vitest run test/noteBlockReferencesDb.test.ts`
from `server` for live and pinned block resolution, pointer-only saves,
current access checks and conditional-read audit counts. The
`notes-drafts.browser.mjs` fixture exercises both reference modes, source
navigation, clipboard round-trips and cross-Space paste, invalid versions,
and preview stability and clearing on revalidation at 1440 px and 390 px. Set `NOTES_REFERENCE_SHOTS` to an
existing directory to capture note and block links, desktop hover previews,
embeds and pinned source views. The fixture checks pointer cursors, focus
preservation, adjacent link access, permission loss and Escape dismissal.

Use `node --test --test-name-pattern="Unified Notes" src/__tests__/notes-drafts.browser.mjs`
from Web after building to verify the Knowledge entry and legacy redirect,
cross-Space editing, inactive-tab reads, source management, explicit sharing,
private filing, favorites, and source trash. Set
`NOTES_WORKBENCH_SHOTS` to an existing directory to save English desktop
and Chinese mobile views of the original entry and the workbench. From Server,
run `REQUIRE_TEST_POSTGRES=true pnpm exec vitest run test/knowledgeNoteOrderingDb.test.ts test/knowledgeNotePlacementDb.test.ts test/noteCrossProjectShareDb.test.ts test/personReadCoverage.test.ts`
for multi-account permissions, revoke and re-grant, private ordering,
pagination and source status restoration in real PostgreSQL.

For the citation index upgrade and Project editor permissions, run
`REQUIRE_TEST_POSTGRES=true pnpm exec vitest run test/noteCitationMigrationDb.test.ts test/knowledgeNoteOrderingDb.test.ts`
and `pnpm run schema:check` from Server. With a current Web build, use
`REQUIRE_TEST_POSTGRES=true pnpm exec vitest run --config vitest.notes-browser.config.ts`
for signed-in Notes journeys, including Project list to summary detail and a
long offline note whose workspace has no scroll range while the note body
still scrolls, and the Project work-documents folder, menu and dialogs
(`test/projectWorkDocsBrowser.browser.ts`, isolated sample data, both themes).
Set `NOTES_SHOTS` to an existing directory for screenshots (`WORK_DOCS_SHOTS`
for the work-documents check).

The Notes journey uses mocked APIs to check body `@` search, persistence of
the inserted link, and return to the highlighted source paragraph at 1280 px and
390 px. To exercise the backlink API and its read permissions with the shared
PostgreSQL fixture, run `REQUIRE_TEST_POSTGRES=true pnpm exec vitest run test/noteBlockBacklinksDb.test.ts`
from `server`. Run `src/__tests__/notes-drafts.browser.mjs` for desktop and
narrow-screen Global and Project Notes search, draft recovery, conflict
resolution, and history restore racing with autosave. The fixture also covers
gutter clearance, hover during pointer movement, non-interactive block
highlights that clear without moving the destination,
the outgoing link count and its panel, as well as
lost save receipts, failed read-back, a pending draft across a Space switch
and the contents and authorization of single and compiled HTML manuscripts.
The same fixture exercises `[[` note links and two-stage `((` paragraph selection with keyboard and touch, and checks insertion triggers, composition key handling, Chromium's
clipboard paste shortcuts, synthetic HTML source metadata, and outline caret
placement and scroll restoration in a long note. Desktop checks exercise the
writing width across breakpoints, opening a source beside the editor, typing
after returning by tab or browser history, and insertion menu proximity.
Both phone and desktop checks cover single-column slash command alignment
and keyboard navigation across the ends of the list. Native IME candidate windows
and platform-specific webpage clipboard payloads require manual checks.
Set `NOTES_SCREENSHOTS` to an existing directory to capture search, conflict,
insert and reading views.
Set `NOTE_QUERY_SCREENSHOTS` for `note-objects.browser.mjs` to an existing
directory to capture the document column, Backlinks card and Notes toolbar
in both themes and at desktop and phone widths. The test logs their bounds
and checks nested list guides, the Backlinks shortcut and source-paragraph jump.
The desktop outline checks fold and focus a branch and compare document content
before and after the view changes.
Unset `LAYOUT_BASE_URL` when running `plugin-data-consent.browser.mjs` against
the local preview. To run the additional journeys together with local previews:

```bash
env -u LAYOUT_BASE_URL node --test --test-concurrency=1 \
  src/__tests__/digest-day-switch.browser.mjs \
  src/__tests__/evolution-inbox.browser.mjs \
  src/__tests__/note-objects.browser.mjs \
  src/__tests__/notes-drafts.browser.mjs \
  src/__tests__/personal-briefing.browser.mjs \
  src/__tests__/plugin-data-consent.browser.mjs \
  src/__tests__/project-briefing.browser.mjs \
  src/__tests__/project-monitoring.browser.mjs \
  src/__tests__/project-workbench.browser.mjs \
  src/__tests__/project-workbench-edges.browser.mjs \
  src/__tests__/proposal-code-patch.browser.mjs \
  src/__tests__/reading-method.browser.mjs \
  src/__tests__/source-dispatch.browser.mjs \
  src/__tests__/subscription-usage.browser.mjs \
  src/__tests__/topic-source-change.browser.mjs
```

The Docker dev frontend keeps `node_modules` inside a container volume.
Its dev entrypoint hashes the root workspace files, `pnpm-lock.yaml`, and package
manifests, then runs `pnpm install --frozen-lockfile` automatically when those
dependency inputs change.

## Runtime CLI copies

A vendor CLI is installed on an **execution host** — the built-in one inside
`sandbox-runner`, or a paired machine — never into the server image and never
into `$RAINVER_HOME`. The Command Center's host card is the place to do it:
"Add agent…" installs a managed copy, "Log in" opens its login terminal, and
"Roll back to <version>" undoes the last upgrade.

The same actions over the API (host owner, or an instance admin for the
built-in host):

```bash
# Install or upgrade the managed copy of one runtime on one host.
curl -X POST http://localhost:3000/api/v1/hosts/<host-id>/installations/claude_code \
  -H "Authorization: Bearer <token>"

# Undo the last upgrade, promoting the version the host kept behind it —
# keeping the latest login and native history in the stable managed HOME.
curl -X POST http://localhost:3000/api/v1/hosts/<host-id>/installations/claude_code/rollback \
  -H "Authorization: Bearer <token>"

# What each copy has left of its subscription (cached), and a fresh reading.
curl http://localhost:3000/api/v1/hosts/<host-id>/usage -H "Authorization: Bearer <token>"
curl -X POST http://localhost:3000/api/v1/hosts/<host-id>/installations/claude_code/own/usage \
  -H "Authorization: Bearer <token>"

# The Space's subscription lines (warning / reserve), and moving them (owner/admin).
curl http://localhost:3000/api/v1/providers/subscription-quota-policy -H "Authorization: Bearer <token>"
curl -X PUT http://localhost:3000/api/v1/providers/subscription-quota-policy \
  -H "Authorization: Bearer <token>" -H "Content-Type: application/json" \
  -H "Idempotency-Key: $(uuidgen)" \
  -d '{"warn_pct":70,"reserve_pct":85}'

# A conversation's logins, windows and held Agent-triggered turns; continue anyway (Project writer).
curl http://localhost:3000/api/v1/rooms/<room-id>/conversations/<session-id>/quota -H "Authorization: Bearer <token>"
curl -X POST http://localhost:3000/api/v1/rooms/<room-id>/conversations/<session-id>/quota/continue \
  -H "Authorization: Bearer <token>"

# What has changed about every host's runtimes, newest first.
curl http://localhost:3000/api/v1/hosts/runtime-changes -H "Authorization: Bearer <token>"
```

For fast local development of a separately installed Host, build and install
the current checkout without publishing to GitHub:

```bash
./ops/scripts/host/build-local-release.sh --install
```

The helper emits the same verified archives and `SHA256SUMS` consumed by the
normal installer, using a local `file://` release source. Use `--output DIR`
when the release should remain available for a later manual install.
The helper uses Node 26 from PATH when available, otherwise reuses the installed
Host's `runtime/node-current/bin/node` (respecting `RAINVER_HOST_INSTALL_ROOT`
and `XDG_DATA_HOME`). It selects that runtime for pnpm and all build children
without changing the calling shell. If neither location provides Node 26, it
stops with instructions to install or activate the version in `.nvmrc`.

One current version per adapter per host, plus exactly one kept behind it as
the rollback target. An upgrade drains that copy's Runs first and refuses
rather than killing one, so "still in use" is an ordinary answer. There is no
per-Space version policy: the copy a Run uses is decided by the Agent's host
and installation.

## Linux execution host

The public rolling releases are built by
`.github/workflows/host-daemon-release.yml`: `master` publishes `stable`, each
relevant `dev` push publishes `edge`, and the nightly schedule publishes
`nightly` from `dev`. The workflow pins the channel branch's commit once
(exact `refs/heads/` checkout), typechecks and tests the daemon and its
workspace packages at that commit before building, and one publish step owns
the immutable `host-build-<sha>` release and the channel tag. Its release logic
is checked locally, without GitHub, by
`cd ops/scripts && python3 -m unittest test_host_release_workflow`. Generate a pairing code in the Hosts panel, install the
self-contained stable build on the target host, then register through the CLI:

```bash
curl -fsSL https://github.com/JYC333/Rainver/releases/download/host-installer/install-host.sh | bash
rainver-host register --server https://rainver.example.com --code <pairing-code>

# Opt-in automatic latest checks, or update once manually:
rainver-host update --auto-update
rainver-host update
rainver-host update --channel edge
# Memory the Host service may use, Agents and their tests included: 70% of the machine unless set.
# Takes effect at once and survives updates. Without a value it prints the limit and current use.
rainver-host memory-limit 50%      # or 24G, default, off

# Disconnect this machine permanently:
rainver-host unregister
```

See `packages/host-daemon/README.md` for service/log commands and the
headless-login lingering note.

## Docker

```bash
# Start all services (dev mode — default)
docker compose -f ops/compose/docker-compose.dev.yml up

# Rebuild and restart
docker compose -f ops/compose/docker-compose.dev.yml up --build

# Recreate the server service
docker compose -f ops/compose/docker-compose.dev.yml up server --force-recreate

# View logs
docker compose -f ops/compose/docker-compose.dev.yml logs -f server

# Check PostgreSQL health
docker compose -f ops/compose/docker-compose.dev.yml exec postgres \
  pg_isready -U rainver -d rainver
```

## Environment Variables

See `ops/env/.env.dev.example`, `.env.test.example`, and `.env.prod.example`
for the full list. `ops/scripts/start.sh --prod` rejects empty, placeholder, and
development `POSTGRES_PASSWORD` values. Key vars:

| Variable | Default | Notes |
|---|---|---|
| `DATABASE_URL` | postgresql://... | Optional external DB URL for host-side DB scripts |
| `JOBS_WORKER_CONCURRENCY` | `8` | Concurrent background job lanes (1–64); independent of execution-host capacity and per-session/directory locks |
| `BUILTIN_HOST_MAX_CONCURRENT_RUNS` | `3` | Runs the built-in execution host executes at once; bubblewrap has no cgroups, so this and the `sandbox-runner` container's own `cpus`/`mem_limit` are the only capacity levers |
| `ARTIFACT_STORAGE_ROOT` | `$RAINVER_HOME/storage/artifacts` | Managed artifact file storage root used by server artifact export |
| `SERVER_DATABASE_URL` | generated by ops scripts | Server PostgreSQL owner/app URL for bundled compose |
| `SERVER_INTERNAL_TOKEN` | generated by ops scripts | Service token for internal server routes |
| `SERVER_DEBUG` | `false` | Server debug flag for local-only cookie defaults. When it is unset, `DEBUG` is read. Do not add a third name |
| `SERVER_TRUSTED_PROXY_HOST` | unset (Compose: `frontend`) | In-network hostname of the frontend proxy; the only peer whose `X-Forwarded-*` is believed, re-resolved every 30 s |

Providers/credentials, policy enforcement, public sessions, native auth/spaces,
runs, chat turns, context assembly, memory read/proposal-create/apply,
proposal review/apply orchestration, artifact read/export, and the runtime
adapter catalog are fixed server authorities.

## Focused Runs Verification

Focused verification commands from repo root. The server's `pretest`,
`pretypecheck` and `prebuild` already run `build:workspace-deps`
(`@rainver/protocol`, `@rainver/outbound-guard`, `@rainver/folder-read`,
`@rainver/reader-document`; the host-daemon's adds `@rainver/agent-cli`), so a
server step never needs the protocol built by hand first. The web app typechecks
against the built `@rainver/protocol` and `@rainver/reader-document`; build them
(`pnpm --filter @rainver/reader-document build`) after changing their sources.
In the dev Compose stack the server's TypeScript watcher rebuilds
`reader-document` itself, but the web container uses the build baked into its
image: after changing `packages/reader-document`, rebuild and restart the
frontend service (`docker compose -f ops/compose/docker-compose.dev.yml up -d --build frontend`). Run the protocol's own checks when the change
touches the contract, not as a build step for the server:

```bash
cd packages/protocol
pnpm run typecheck && pnpm test          # contract change only

cd ../server
pnpm run typecheck
pnpm exec vitest run \
  test/evidenceRedaction.test.ts \
  test/runOrchestrationService.test.ts \
  test/runMaterializationService.test.ts \
  test/remoteHostCliAdapter.test.ts \
  test/runsRoutes.test.ts \
  test/runtimeAuthority.test.ts \
  test/config.test.ts \
  test/features.test.ts \
  test/boundaries.test.ts
pnpm run build

```

## ACP Recovery Verification

Focused ACP recovery acceptance (no real credentials or inference):

```bash
cd packages/host-daemon
pnpm exec vitest run test/acpConformance.test.ts test/acpCleanup.test.ts
cd ../../apps/web
pnpm run build
node --test src/__tests__/runtime-recovery.browser.mjs
```

The browser fixture uses synthetic APIs; screenshots are written under
`/tmp/rainver-acp-experience-shots` (`RUNTIME_RECOVERY_SHOTS` overrides it).
The native-process fixtures isolate HOME and configuration, while the ACP
packages are the actual lockfile pins. Upstream account/inference availability
still requires separate real-account acceptance.

## Isolated Workspace Retention Verification

Focused checks for source retention/reclamation (real PostgreSQL for the server
file; real Git repositories in a temporary Host config for the daemon file):

```bash
cd packages/host-daemon
pnpm exec vitest run test/workspaceRetention.test.ts test/workspaceIgnoredAdmission.test.ts test/workspaceIgnoredSweep.test.ts test/daemonLease.test.ts test/taskWorktree.test.ts test/workspaceReview.test.ts test/capabilities.test.ts
cd ../../server
pnpm exec vitest run test/workspaceRetentionDb.test.ts test/workspaceSourceFenceDb.test.ts test/hostThreadsDb.test.ts test/agentWorkspacesDb.test.ts test/delegatedWorkspacePlacementDb.test.ts test/hostUploads.test.ts
cd ../apps/web
pnpm exec vitest run src/modules/runs/WorkspaceChangesCard.test.tsx src/modules/conversation/TurnWorkspaceSummary.test.tsx src/modules/project_files/ProjectAgentWorkspacesPage.test.tsx
pnpm run build
node --test src/__tests__/workspace-concurrency.browser.mjs
node --test src/__tests__/agent-workspaces.browser.mjs
```

Reclaim-6 adds exact adopting-checkpoint pins in the existing recovery namespace.
The retention files cover historical same-file edits, force rewrite, dirty/new
sources, unpublished-parent recovery, capture reply replay, state-only clocks,
and a 22-branch equal-tip group that remains unproven. These are isolated PG/Git
checks; they do not audit or clean live unknown branches.

Controlled publication, adoption reconciliation and Active management add:

```bash
cd packages/host-daemon
pnpm exec vitest run test/publicationChain.test.ts test/gitBranchAlign.test.ts test/repositoryGate.test.ts test/branchAlignIsolation.test.ts test/branchAlignDurability.test.ts test/workspaceNativeIntegration.test.ts test/controlledRebase.test.ts
cd ../../server
pnpm exec vitest run test/workspaceActiveManagementDb.test.ts test/operationExecutorDb.test.ts test/workspaceAutomaticMergeDb.test.ts test/workspacePreverificationDb.test.ts test/workspaceMergeCheckDb.test.ts test/workspaceConflictContinuationDb.test.ts test/workspaceFrozenRetryDb.test.ts test/taskMergeVerification.test.ts
```

Browser screenshots go to `/tmp/rainver-workspace-shots` (`WORKSPACE_SHOTS`
overrides it) and `/tmp/rainver-agent-workspace-shots` (`AGENT_WORKSPACE_SHOTS`);
all APIs are synthetic. Frozen-review regressions additionally exercise real-PG
checkpoint contributors, recursive adoption authorization, replay after parent movement,
Host refusal and basis uploads; the browser fixture includes refused-review messages.
The second fixture covers the per-request collapsed
summary with an explicit delegation, the conversation pending-work entry and
Files & Code › Agent workspaces (entry, details, history, return).

## SQL Guards

Two layers, both prepare real statements against a migrated schema so a bad
column, an ambiguous reference, or a parameter typed two ways fails at test
time instead of in a rarely-taken production branch.

`test/staticSqlPrepare.test.ts` runs in any normal `vitest run` and covers SQL
written as a complete literal. Runtime-assembled SQL (column-list constants,
clause helpers, builder-generated parameter numbering) is invisible to it, so
that half is captured while the suites run and prepared afterwards:

```bash
cd server
rm -rf .tmp/sql-capture
SQL_CAPTURE_DIR=$PWD/.tmp/sql-capture pnpm exec vitest run
SQL_CAPTURE_DIR=$PWD/.tmp/sql-capture pnpm exec vitest run test/capturedSqlPrepare.test.ts
```

Only statements issued from `src/` are recorded; test fixtures build rows with
their own SQL, including deliberately invalid values. Coverage equals whatever
the DB-backed suites exercise — it rises with test coverage rather than being a
guarantee. Without `SQL_CAPTURE_DIR` the capture shim is inert.

## Model Limit Registry

`server/src/modules/providers/modelSpecs.ts` is the single source for per-model
context windows and output guidance; both Runtime Context planning and provider
request building read it. Every row carries `source` and `verifiedOn`, and
`test/modelSpecs.test.ts` checks that every row has a source and a valid
verification date. When adding a model or touching a figure, re-read the vendor page in `source` and
move `verifiedOn` to that day.

## Problem engine upgrade verification

The one-time new-model cutover is documented
in [PROBLEM_ENGINE_UPGRADE](architecture/PROBLEM_ENGINE_UPGRADE.md). There is no
runtime problemUpgradeAudit CLI. Use the standard migrator and offline operators,
not an application fallback or manual per-request backfill.

## Product acceptance

Run the deterministic product gate from the repository root. It requires an
available Docker runtime, PostgreSQL fixtures, and Playwright Chromium.

```bash
pnpm --filter @rainver/web exec playwright-core install chromium
./ops/scripts/product-acceptance-gate.sh
```

The manual acceptance script, evidence requirements, and opt-in real-provider
smoke setup are documented in
[`architecture/PRODUCT_ACCEPTANCE.md`](architecture/PRODUCT_ACCEPTANCE.md).
The real smoke is never part of the canonical suite and requires dedicated
test data plus explicit short-lived credentials:

```bash
./ops/scripts/product-acceptance-real-smoke.sh
```

Manual stack smoke after a reset/rebuild:

```bash
./ops/scripts/db/reset-postgres.sh --mode dev
./ops/scripts/start.sh --dev --build

# Use a real auth cookie/header from the web session.
curl -X POST http://localhost:3000/api/v1/runs/<run_id>/execute \
  -H "Authorization: Bearer <token>"
curl -X PATCH http://localhost:3000/api/v1/runs/<run_id>/stop \
  -H "Authorization: Bearer <token>" \
  -H "Content-Type: application/json" \
  -d '{"reason":"manual smoke"}'
curl http://localhost:3000/api/v1/runs/<run_id>/trace \
  -H "Authorization: Bearer <token>"
curl http://localhost:3000/api/v1/runs/<run_id>/turn \
  -H "Authorization: Bearer <token>"
curl http://localhost:3000/api/v1/runs/<run_id>/turn/stream \
  -H "Authorization: Bearer <token>"
```

## Focused Policy/Proposals Verification

Focused verification commands from repo root; as above, the server steps build
their own workspace dependencies:

```bash
cd packages/protocol
pnpm run typecheck && pnpm test          # contract change only

cd ../server
pnpm run typecheck
pnpm exec vitest run \
  test/policyDecisionCore.test.ts \
  test/policyDecisionContract.test.ts \
  test/policyEnforceService.test.ts \
  test/policyRoutes.test.ts \
  test/proposalsRoutes.test.ts \
  test/config.test.ts \
  test/features.test.ts \
  test/gateway.test.ts \
  test/boundaries.test.ts
pnpm run build
```


### Unified reading browser acceptance

After building `apps/web`, run from `server/`:

```bash
pnpm exec vitest run --config vitest.reading-browser.config.ts
```

Uses the existing Playwright Chromium (`CHROMIUM_EXECUTABLE` may select another
installed executable) and shared real PostgreSQL fixture. Reading, preferences,
daily edition and Reader requests execute real module routes against the isolated
DB; unrelated Shell metadata is fixture-backed and Service Workers are blocked.
Screenshots default to `/tmp/rainver-reading-stage-three`; set
`READING_SCREENSHOT_DIR` to another temporary artifact directory if needed.
This explicit browser config does not run in the canonical server suite or
change its thresholds. It never connects to a running product database.

### PWA lifecycle browser checks

Regular CI builds Web twice (`dist` and the previous release described below),
installs Chromium and WebKit with the locked Playwright Core, then runs the
following from `apps/web` with `PWA_PREVIOUS_BUILD_DIR` set. The command exits nonzero on a
browser, fixture or assertion failure.

```bash
pnpm run test:browser
```

It runs the installed-worker clean shell, offline deep-link reconnect and
live release cases. The live release case closes an idle tab's stream
at the fixture edge, checks the new offer and per-release deferral, then
verifies that a compatibility floor survives the next release, a rollback
clears it, and cancelling a required update keeps guarded input. The suite also
runs the Chromium browser-account switching, sign-out, same-page sign-in and
late password rotation cases. It also covers recovery after an ambiguous
WeChat preference save on desktop and mobile without sending a duplicate save.
The shared-stream cases open several real tabs over HTTP/1.1 and check that they
keep a connection free, take a stream over from a closed tab, still hear a quiet
Project beside a busy one, read nothing while hidden, hear nothing of another
account, show the final Board and Pulse when a stream dies silently or is replaced,
and drop a reply that may no longer be read. Run sign-out on its own with
`node --test src/__tests__/browser-account-signout.browser.mjs`.
The browser gate fails CI and Server tests, Web typechecking and Web unit tests
still collect results after a browser gate failure.

For the manual layout and journey check, dispatch CI with `browser_layouts`
enabled. That run tests locked ACP dependencies and propagates layout failures.
Scheduled and default manual runs test current stable ACP candidates.

The update cases need two releases. From `apps/web` with Node 26, after a
production build into `dist`, build the same source again in `pwa-previous`
mode, which gives the page scripts other names:

```bash
pnpm exec vite build --mode pwa-previous --outDir /tmp/<previous-build> --emptyOutDir
PWA_PREVIOUS_BUILD_DIR=/tmp/<previous-build> node --test src/__tests__/pwa-lifecycle.browser.mjs
```

Without `PWA_PREVIOUS_BUILD_DIR` the clean-install, reconnect and live release
cases run. A build of another checkout also works if its `ProjectFilesPage`
chunk differs, which the missing-route cases need.
`PWA_ENGINES` (default `chromium,webkit`) selects the engines for the cases
where the person stays at, then leaves, the unsaved-input prompt from Settings
and from the failed-feature panel. The update
cases cover waiting activation after a worker-script error and recovery through a
versioned worker URL. The versioned URL case starts on the current build and
serves the alternate build as a rollback so the current build runs the recovery.
The cases also cover detection and explicit retry of a stale reload, Settings
reload and a tab left on the previous build lazy-loading its editor through the
retained assets
(`docker/retain-previous-assets.sh`, run against a temporary store; the nginx
fallback order is mirrored by the fixture, not run through nginx). The script's
locking, rollback, pruning and failure handling are covered by
`cd server && pnpm exec vitest run test/frontendAssetRetention.test.ts`.

The real PostgreSQL Notes workbench tests can also use the previous build.
Use a previous Notes build that already supports offline trust. After building
Web and preparing the shared real PostgreSQL fixture, run from `server`:

```bash
PWA_PREVIOUS_BUILD_DIR=/tmp/<previous-build> pnpm exec vitest run --config vitest.notes-browser.config.ts
```

The fixture serves the built app with production's static security headers, read
from `security-headers.conf` and `nginx.conf`. It leaves out only
Cross-Origin-Opener-Policy, because Playwright's offline state does not follow a
page that policy moves to another process. The same config also runs
`notesNginx.browser.ts`, which needs Docker with host networking on Linux. It
starts the nginx image and command named in `apps/web/Dockerfile` with the shipped
configuration and entrypoint hook, compares every static response's headers,
then turns on offline Notes, saves, restarts the browser without a network and
syncs. It cuts the network by stopping that nginx and checks that a request from
the page fails. With `PWA_PREVIOUS_BUILD_DIR` it also fails a device on the previous
build under the headers without `'wasm-unsafe-eval'` and recovers it through the
update, then rolls back to that build, lets it answer for the current worker first
and deploys the current build again. The previous build must have a different
`sqlite.worker-*.js` address. The case that fails a device under the old
policy also needs one from before `sqliteWorkerBlocked`
(`apps/web/src/modules/knowledge/offline/workerPolicy.ts`), which no longer keeps
the refused script.

`notesSignInProxy.browser.ts` runs in the same config with the same Docker
requirement and needs a current `apps/web/dist`. It puts a local sign-in proxy
(`test/support/signInProxy.ts`) before that nginx and requires its cookie on every
path. At 390 px it turns on offline Notes, edits without a network, restarts and
syncs. It derives the earlier build that left the cookie out from `dist`, shows it
failing on 302 and 403, and updates that device without clearing data. It also
expires the proxy session during setup, checks that no sign-in page or API
response is cached, and retries after signing in again. No real proxy, domain or
account is contacted:

```bash
REQUIRE_TEST_POSTGRES=true pnpm exec vitest run --config vitest.notes-browser.config.ts test/notesSignInProxy
```

The Notes upgrade case checks installation failure, retention of the last
usable shell, activation after closing all tabs, and cold offline editing
with an expired session. Set `NOTES_SHOTS` to an existing temporary directory
for desktop and phone light/dark evidence.

The web version check and server proxy/stream regressions can run without
PostgreSQL:

```bash
(cd apps/web && pnpm exec vitest run src/modules/settings/__tests__/watchAppBuild.test.ts)
(cd server && pnpm exec vitest run test/frontendProxy.test.ts test/webReleaseStream.test.ts)
```

Mobile PWA measurements and release-switch cases across three builds use
`tools/perf-baselines/pwa-mobile.mjs`. Run them as bounded per-engine,
per-case processes (`CASES`, `SAMPLES=0`; see that directory's README, ⑤ PWA)
instead of one full matrix; each process ends with a terminal state line.

## Sources execution foundation verification

Select Node 26. The framework comparison installs use fixed candidate locks in
an external temp directory; they are not the isolated adapter's throughput.
The actual Host runtime uses pinned BasicCrawler/Cheerio, a serial trusted queue,
isolated dependency-free handlers, and private checkpoints (ADR 0026).

```bash
pnpm --filter @rainver/protocol --filter @rainver/outbound-guard build
pnpm --dir packages/host-daemon run build
node tools/source-engine/benchmark.mjs /tmp/rainver-source-benchmark --install > /tmp/source-benchmark.json

cd packages/protocol
pnpm run typecheck
pnpm exec vitest run test/hostWire.test.ts
cd ../host-daemon
pnpm run typecheck
pnpm exec vitest run test/sourceExecution.test.ts test/sourceCollection.test.ts test/sourceCollectionCloseout.test.ts test/sourceFraming.test.ts test/sourceExecutionChannel.test.ts test/sourceRecoveryOs.test.ts
# Explicit OS smoke; standard suite reports these cases skipped.
SOURCE_EXECUTION_OS_SMOKE=1 pnpm exec vitest run test/sourceExecution.test.ts test/sourceCollection.test.ts test/sourceCollectionCloseout.test.ts test/sourceFraming.test.ts test/sourceExecutionChannel.test.ts test/sourceRecoveryOs.test.ts
```

From repo root, test the direct cgroup backend without a usable user bus.
The transient test unit only delegates its own private subtree; the actual
executor does not invoke user systemd. No instance data is used. A temporary
bubblewrap binary may be supplied with systemd-run's
`--setenv=SOURCE_EXECUTION_BWRAP=/tmp/bwrap/usr/bin/bwrap` if needed; no system
installation is necessary. Requires user systemd with DelegateSubgroup support
only to provision the private test subtree, not inside the execution backend.

```bash
systemd-run --user --quiet --pipe --wait --collect --property=Delegate=yes --property=DelegateSubgroup=manager "$(command -v node)" "$PWD/tools/source-engine/direct-smoke.mjs"
cd server
pnpm exec vitest run test/sourceRequestQuotaDb.test.ts test/sourceRequestBrokerDb.test.ts test/sourceRequestReviewDb.test.ts test/sourceExecutionTransport.test.ts test/hostFolderReadRegistry.test.ts test/hostsRoutes.test.ts test/agentGuides.test.ts test/boundaries.test.ts test/testHygiene.test.ts
pnpm run schema:check
```

The shared real-PG fixture creates only test databases. Ordinary sandbox Docker
or local-listen failures require the tool approval path; never substitute a fake
DB. The standard sandbox-runner still needs an administrator-delegated writable
cgroup v2 subtree selected by `RAINVER_SOURCE_CGROUP_ROOT`; readonly cgroup mounts
fail closed. `RAINVER_SOURCES_EXECUTION=1` is explicit Host opt-in, never a trust
mode exemption. No compose privilege widening, live deployment or generated-code
activation is performed by these commands.


Disposable standard-image Sources refusal check (uses an existing local image;
no instance mounts or additional container privileges; build Host first):

```bash
docker run --rm --network none --read-only --tmpfs /tmp:rw,nosuid,nodev,size=64m \
  --env RAINVER_SOURCES_EXECUTION=1 \
  --mount type=bind,source="$PWD",target=/checkout,readonly \
  --entrypoint node rainver-test-sandbox-runner:latest \
  /checkout/tools/source-engine/container-refusal.mjs
```

This checks capability absence => `refused`, zero requests. It is not successful
execution inside the standard container. That separate deployment gate needs
administrator cgroup/userns authorization; do not add privileges to make this
negative test pass. Direct backend also requires `/usr/bin/prlimit`.


Cutover preflight: stop before deployment and inventory the target database
**offline**. The original0017 section (now within0009_problem_engine) deliberately fails if any Step has a non-modern
method; do not guess a conversion or start an old writer against the new schema.
Only test maintenance is authorized for this cleanup. Dev/prod require separate
authorization, offline inventory, backup and an explicitly reviewed conversion;
they must not inherit test's zero-legacy-Step assumption. The original0020 section preserves imported
history's canonical top-level ACL/provenance fields. Source histories0009–0021
require ADR0025 frozen-pair conversion before starting the composed chain;
never rewrite checksums or use ordinary up to replace applied history.

### Current ACP compatibility verification

From `packages/host-daemon`, run `pnpm exec vitest run test/acpConformance.test.ts
test/acpCleanup.test.ts test/adapterInstallation.test.ts` (arguments on one line).
The actual resolved wrappers use isolated fake native processes, no live login
or inference. Workspace postinstall prepares Claude cleanup; to repeat use
`node tools/acp/prepare-adapters.mjs packages/host-adapters packages/host-daemon`
from the root. Preparation patches each wrapper file independently, so a rerun
completes one interrupted halfway, and `--resolve-candidates` writes the
catalog only after every root matched. Scheduled CI and default manual dispatches
resolve stable candidates. The manual layout dispatch uses the lockfile snapshot.
The repository ACP catalog lives in `packages/protocol/src/acpAdapters.json`;
preparation verifies it against the installed distributions. Native CLI updates
use the Host controls independently of the bridge release.

From `apps/web`, build first, then run `node --test --test-name-pattern='live input'
src/__tests__/runtime-recovery.browser.mjs` (one line). Set `CHROMIUM_EXECUTABLE`
when Chromium is outside Playwright's default cache. Screenshots default to
`/tmp/rainver-acp-experience-shots`; browser routes use offline fixtures.

## Operation plugin platform acceptance (isolated tests only)

Use Node 26 and the existing Playwright Chromium (CHROMIUM_EXECUTABLE can select
another installed executable); no product DB or role changes are needed.

```bash
REQUIRE_TEST_POSTGRES=true PLUGIN_VISUAL_OUT=/tmp/rainver-plugin-platform-visual \
  pnpm --dir server exec vitest run test/pluginFrontendDb.test.ts --maxWorkers=1
```

This starts a local Vite acceptance-mode frontend against focused real-PG server
modules, drives actual operations/Proposal/Jobs/restore and emits screenshots
outside the repo. Authentication bootstrap/seams select seeded real people; domain data is
real isolated PG (not cookie/SSO acceptance). Normal frontend builds do not activate the demonstration plugin.
See [the permanent matrix](architecture/OFFICIAL_OPTIONAL_MODULES.md#operation-platform-acceptance).

Plugin Agent data access and core ports ([ADR 0030](decisions/0030-plugin-agent-data-access.md);
Node 26, shared real PG, isolated fixture plugins only):

```bash
cd server && pnpm exec vitest run test/pluginDataAccessDb.test.ts test/pluginCorePortsDb.test.ts
cd apps/web && pnpm exec vitest run src/modules/runs/__tests__/RunPluginDataPanel.test.tsx src/modules/conversation/ConversationRunControls.test.tsx
# Built app + synthetic APIs (build web first); screenshots to /tmp.
cd apps/web && node --test src/__tests__/plugin-data-access.browser.mjs
```

Sensitive-read isolated launch (ADR 0030 §4a; Linux with `/usr/bin/bwrap`; build
`packages/protocol`, `packages/agent-cli` and `packages/host-daemon` first; only
local synthetic listeners; never skips):

```bash
cd packages/host-daemon && pnpm exec vitest run test/modelChannel.test.ts test/strictNamespace.test.ts test/execution.test.ts
cd packages/host-daemon && node test/modelChannel.acceptance.mjs && node test/networkNamespace.acceptance.mjs
cd server && pnpm exec vitest run test/pluginDataAccessDb.test.ts test/remoteProviderBindingFrame.test.ts test/providerProxyServer.test.ts
```

OpenCode 2.x native login and isolation (Linux with `/usr/bin/bwrap`; build
`packages/protocol`, `packages/agent-cli` and `packages/host-daemon` first; no
network, synthetic accounts only; never skips):

```bash
cd packages/host-daemon && pnpm exec vitest run test/embeddedLogin.test.ts
cd packages/host-daemon && node test/opencodeNativeLogin.acceptance.mjs /path/to/opencode-2.x-binary
```

The installed vendor CLIs on that model-only lease (explicit smoke, skipped
otherwise; Linux with unprivileged user and network namespaces and `ip`;
needs `claude` and `codex` on PATH, fails if either is missing; only a local
synthetic provider, no live credential). It also runs the model-source trial's
request on each CLI; `MODEL_ONLY_CLI_SMOKE_OPENCODE=<binary>` adds OpenCode:

```bash
cd server && MODEL_ONLY_CLI_SMOKE=1 pnpm exec vitest run test/modelOnlyLeaseVendorCliSmoke.test.ts
```

Idle reclamation focused regressions (same runtime; shared real PG required):
from `packages/host-daemon`, run `pnpm exec vitest run test/workspaceRetention.test.ts
 test/workspaceIgnoredAdmission.test.ts test/taskWorktree.test.ts test/daemonLease.test.ts test/config.test.ts`; from `server`, run `REQUIRE_TEST_POSTGRES=true pnpm exec
 vitest run test/workspaceRetentionDb.test.ts test/workspaceSourceFenceDb.test.ts`.
The retention DB file includes real Host Git capture/lost-reply/acknowledgement/
idle-expiry cleanup, plus parent pin downgrade and blocked-ref retry checks.
Preflight Docker and loopback permissions before starting these checks.

### Ignored workspace recovery (Host owner, local installation)

List snapshots with `rainver-host ignored list --location <location> --limit 256`.
The JSON response is `{items, errors, next}`; repeat with `--after <next>` until
`next` is null (maximum limit 512). An empty items page may still have `next`.
`--key <listed-key>` reads an exact snapshot/status directly. For
mutations stop the Host first (service or foreground); CLI and daemon share a
Linux kernel flock. util-linux `flock` must be available.
Use keys from the list, and an existing destination for restoration:

```bash
rainver-host ignored restore --location <location> --key <key> --destination <directory>
rainver-host ignored discard --location <location> --key <key> --confirm-discard
rainver-host ignored rebuildable --location <location> --key <key> --confirm-rebuildable
```

For continuous future outputs, register an exact directory prefix at the Location
checkout, or use a listed blocked workspace key to validate its original root:

```bash
rainver-host ignored declare-root --location <location> --prefix build/cache --confirm-rebuildable
rainver-host ignored declare-root --location <location> --key <listed-key> --prefix build/cache --confirm-rebuildable
```

For a Rainver source checkout, review the generated outputs at the registered
Location. With the Host stopped and only if all eight directories are present
and reproducible, the owner can declare them individually. Each successful
command persists its own declaration. Existing snapshots keep their prior policy.

```bash
for prefix in server/dist apps/web/dist packages/{protocol,agent-cli,folder-read,outbound-guard,reader-document,host-daemon}/dist
do
  rainver-host ignored declare-root --location "${location:?set the registered Location ID}" --prefix "$prefix" --confirm-rebuildable || break
done
```

Keep pnpm's store outside the checkout when possible. Rainver ignores a local
`/.pnpm-store/` for new Git diffs. This does not modify stored delivery receipts
or authorize removal of ignored files from other repositories.

The declaration applies per Location. Capture revalidates paths, sensitive content
and symlinks. New captures of explicitly declared directories named `dist` are eligible for the next sweep after 24 hours. Other declared roots and older grants retain their 30-day term. Unknown siblings remain.
Large explicitly reconstructible roots use same-filesystem moves under the active
root quota, while unknown content keeps the 1 GiB bound. Snapshot `rebuildable`
authority applies only to that reviewed snapshot. Unknown assets never expire automatically. Restore refuses
collisions. The list also exposes legacy UUID snapshot keys for recovery. See [Hosts](modules/hosts.md#idle-reclamation-preservation-and-checkpoint-pin-lifecycle)
for quotas, interrupted-journal recovery and current deduplication limits.
### Host daemon combined verification

From `packages/host-daemon`, `pnpm run verify` prepares protocol, outbound-guard,
folder-read and agent-cli once, then runs typecheck and tests directly. Separate
`pnpm run typecheck` and `pnpm test` keep their preparation hooks. CI's explicit
library builds and these hooks share TypeScript incremental metadata in each
library's `dist`; no environment variable bypasses preparation.

Each test file runs in a process with an empty home of its own and only the
variables named in `test/support/isolatedMachine.ts`, so a suite started inside
a Run or beside a live Host never reaches that Host's config, tools or logins.
Name a new opt-in test variable there, or the test will not see it.
`acpCleanup.test.ts` prepares the packaged Claude adapter itself when an
install skipped scripts.


### Workspace retention, slot admission and publication recovery

Use Node 26 and build the same worktree's workspace dependencies. The server
checks require the shared real PostgreSQL fixture and loopback access. The Host
checks use temporary Git trees. Package-local runner paths also work in
worktrees that contain a colon.

From `server`, run the affected files from this group:

```bash
REQUIRE_TEST_POSTGRES=true node node_modules/vitest/vitest.mjs run \
  test/workspaceRetentionDb.test.ts test/workspaceSourceFenceDb.test.ts \
  test/workspaceActiveManagementDb.test.ts test/workspaceFrozenRetryDb.test.ts \
  test/delegatedWorkspacePlacementDb.test.ts test/hostThreadsDb.test.ts \
  test/runOrchestrationService.test.ts test/jobsSchedulers.test.ts \
  test/agentGuides.test.ts --maxWorkers=1
```

From `packages/host-daemon`:

```bash
node node_modules/vitest/vitest.mjs run \
  test/workspaceRetention.test.ts test/workspaceIgnoredAdmission.test.ts \
  test/workspaceIgnoredSweep.test.ts \
  test/workspaceRetentionBarriers.test.ts test/workspaceNativeIntegration.test.ts \
  test/taskWorktree.test.ts test/taskMerge.test.ts test/daemonLease.test.ts \
  test/workspaceReview.test.ts test/capabilities.test.ts
```

For protocol contract changes, build and run the affected tests from
`packages/protocol`. The Host snapshot and real-Git convergence fixtures can
take more than a minute. Report missing container runtime or denied child
process Git as blocked verification. Tests excluded by a name filter were
unselected. These checks use isolated files and test databases, with no access
to live workspace assets, provider login or deployed Host upgrades. See the
[Hosts guide](modules/hosts.md#isolated-execution-workspaces-adr-0029) for
workspace retention and admission behavior.

### Workspace and My Agents browser verification

From `apps/web`, run the owning workspace card/summary tests, build, then
`node --test --test-name-pattern='one collapsed|Files & Code entry' src/__tests__/agent-workspaces.browser.mjs`.
The browser fixture uses real Chromium with synthetic API data in both themes,
English/Chinese and 390/1280 widths. `AGENT_WORKSPACE_SHOTS` selects an external
screenshot directory. Screenshots verify presentation. The Host and server
fixtures verify physical resource convergence.

My Agents (cross-Space list, Agent stop/restore, Project-only plugin assistants):
from `server`, `REQUIRE_TEST_POSTGRES=true node node_modules/vitest/vitest.mjs run test/myAgentsDb.test.ts test/pluginAgentRolesDb.test.ts`;
from `apps/web`, `src/modules/agents src/__tests__/agent-disable.test.tsx src/__tests__/my-agents-api.test.ts src/__tests__/shell.test.tsx src/modules/plugins/PluginAgentSetup.test.tsx`,
then build and `node --test src/__tests__/my-agents.browser.mjs` (real Chromium, synthetic APIs, both
themes, English/Chinese, 390/1280; `MY_AGENTS_SHOTS` selects the screenshot directory, default
`/tmp/rainver-my-agents-shots`).

## Gmail acceptance (read-only MVP and V2 monitoring)

Node 26 (for example `PATH=$HOME/.nvm/versions/node/v26.15.1/bin:$PATH`),
`pnpm install --frozen-lockfile --offline`, Docker for the shared real-PG test
container; Google is stubbed at `fetch`, no instance data or real mailbox is
used. In a colon-containing worktree path use the package-local tools below
(`node_modules/.bin` is not on PATH). Current behaviour and its tests are in
[Sources → Personal Gmail connections](modules/sources.md#personal-gmail-connections-connection-lifecycle-new-mail-monitors-mail-reads);
open acceptance items are in the [deferred register](tasks/deferred-register.md#gmail--real-environment-acceptance-and-limits).

```bash
# Workspace deps, then protocol and outbound-guard (each package directory).
for p in protocol outbound-guard folder-read reader-document agent-cli; do
  (cd packages/$p && node ../../tools/typescript/prepareIncremental.mjs && node node_modules/typescript/bin/tsc -p tsconfig.build.json)
done
(cd packages/protocol && node node_modules/vitest/vitest.mjs run)
(cd packages/outbound-guard && node node_modules/typescript/bin/tsc -p tsconfig.json --noEmit && node node_modules/vitest/vitest.mjs run)

cd server
node node_modules/typescript/bin/tsc -p tsconfig.typecheck.json
# Production build (`pnpm build`: emits the ignored server/dist).
node node_modules/typescript/bin/tsc -p tsconfig.json
node scripts/db/schema-migrations.mjs check && node node_modules/drizzle-kit/bin.cjs check --config=drizzle.config.ts
REQUIRE_TEST_POSTGRES=true node node_modules/vitest/vitest.mjs run test/gmailAgentReadDb.test.ts test/gmailRoomReadAcceptanceDb.test.ts test/gmailWithdrawnToolsDb.test.ts test/sensitiveRuntimeProfileDb.test.ts test/pluginDataAccessDb.test.ts test/memoryDirectWritesDb.test.ts test/contextTaint.test.ts test/privateToolCalls.test.ts test/gmailMonitorSyncDb.test.ts test/gmailMonitoringStatusDb.test.ts test/gmailSyncPace.test.ts test/gmailApplicationUpdatesDb.test.ts test/sourceSchedulerTasks.test.ts test/proposalPrivateOwnerGate.test.ts test/policyEnforcementPoints.test.ts test/gmailSyncContract.test.ts test/agentGroupsService.test.ts test/gmailBrokerDb.test.ts test/gmailConnectionDb.test.ts test/gmailMailReadDb.test.ts test/gmailMessageText.test.ts test/gmailOAuthTransport.test.ts test/gmailReadContract.test.ts test/sourceRequestBrokerDb.test.ts test/sourceRequestQuotaDb.test.ts test/sourceRequestReviewDb.test.ts test/sourceCustomSourceCredential.test.ts test/managedSubscriptionOAuth.test.ts test/managedSubscriptionOAuthDb.test.ts test/providersCredentialsAuthority.test.ts test/credentialSpendDb.test.ts test/operationRoutes.test.ts test/operationExecutorDb.test.ts test/projectSourceOperationsDb.test.ts test/agentGuides.test.ts test/config.test.ts test/baselineSchema.test.ts test/leafDomainRepositoryBehavior.test.ts test/jobsSchedulers.test.ts test/hostsRoutes.test.ts test/boundaries.test.ts test/testHygiene.test.ts

cd ../apps/web
node node_modules/typescript/bin/tsc --noEmit
node node_modules/vitest/vitest.mjs run src/__tests__/gmail-api.test.ts src/__tests__/api-entrypoint.test.ts src/modules/sources/__tests__/GmailConnectionsCard.test.tsx src/modules/sources/__tests__/GmailMonitorsCard.test.tsx src/modules/sources/__tests__/SourceAccessPage.test.tsx src/modules/projects/__tests__/SourcesAreaPage.test.tsx src/modules/sources/__tests__/SourceChannelsPage.test.tsx src/modules/conversation/__tests__/ownerGmailCard.test.tsx src/modules/conversation/__tests__/gmailMonitorInPlace.test.tsx src/modules/memory/__tests__/ProposalDetailPage.test.tsx src/modules/memory/__tests__/ProposalsPage.test.tsx
node node_modules/vite/bin/vite.js build
# Visual check after a presentation change (built app, synthetic APIs; part of
# test:layout; screenshots in GMAIL_SHOTS, default /tmp/rainver-gmail-shots):
node --test src/__tests__/gmail-sources.browser.mjs
# Project Gmail rules on the PhD Application board (ADR 0040: list, new rule on a
# chosen offer, in-place change); screenshots in GMAIL_RULE_SHOTS (default
# /tmp/rainver-gmail-rule-shots):
node --test src/__tests__/project-gmail-rules.browser.mjs
# A monitor card and the owner's own status panel in a Project mainline conversation
# (connect in place, choose, accept; page, pause, resume in place; both themes,
# English/Chinese, 390/1280; element screenshots only when GMAIL_MONITOR_SHOTS is set):
node --test src/__tests__/gmail-monitor-conversation.browser.mjs
# A monitor card's mailbox chosen and decided from the Proposals list and its
# detail (never an Agent and model; both themes, English/Chinese, 390/1280; full
# page screenshots only when GMAIL_PROPOSAL_SHOTS is set):
node --test src/__tests__/gmail-monitor-proposal-review.browser.mjs
```

## Project resource grants (ADR 0039 §2)

Offered Gmail mailboxes and Project Sources, their requests, caps and ending
([Projects](architecture/PROJECTS.md#project-resource-grants)). Node 26, shared
real PG; Gmail and Source executors are stubbed and no instance data is used.

```bash
cd server
REQUIRE_TEST_POSTGRES=true node node_modules/vitest/vitest.mjs run test/projectSourceGrantsGroup.test.ts
REQUIRE_TEST_POSTGRES=true node node_modules/vitest/vitest.mjs run test/gmailApplicationUpdatesDb.test.ts -t "ADR 0039"
cd ../apps/web
node node_modules/vitest/vitest.mjs run src/modules/projects/__tests__/ProjectResourcesDialog.test.tsx
# Built app, synthetic APIs (part of test:layout): the Project menu's Shared resources
# in both themes, English/Chinese, 390/1280; screenshots in RESOURCE_SHOTS
# (default /tmp/rainver-resource-shots).
node node_modules/vite/bin/vite.js build && node --test src/__tests__/project-resources.browser.mjs
```

Full suites, once each before a push or per batch of commits, bounded so a hang ends as **incomplete**:
`REQUIRE_TEST_POSTGRES=true timeout --signal=INT --kill-after=60 2700 node node_modules/vitest/vitest.mjs run`
from `server` (needs the web build and Playwright Chromium for its browser
cases) and `timeout --signal=INT --kill-after=60 1800 node node_modules/vitest/vitest.mjs run`
from `apps/web`. A real Google client, consent or mailbox is outside these
commands and needs explicit configuration and authorization.

### Gmail monitoring after an upgrade

Migrations 0035 and 0036 need no manual step. With explicit authorization for a real
instance, its operator can confirm:

1. **Without push.** Open Connectors → Gmail → rules. Each monitored mailbox
   shows "Scheduled checks, not real time", a successful check within about 5 min of the
   upgrade, and a new one about every 3 min.
2. **With push.** In the Google Cloud project of the OAuth client, check the topic,
   the publish right of `gmail-api-push@system.gserviceaccount.com`, and a push
   subscription to `<PUBLIC_BASE_URL>/api/v1/sources/gmail/push` with an OIDC token for
   `GMAIL_PUBSUB_PUSH_AUDIENCE` and the configured service account. Within
   minutes of the first check the mailbox turns to "Real time" with a push time. If it says
   notifications are not arriving, read the subscription's delivery errors: 401 is audience, account or
   subscription name; 404 is push not configured on this instance.
3. **New mail.** Send a test message to a mailbox with application updates.
   With push its round starts within seconds, or within about a minute after a round
   that emptied the queue. Pause the subscription and repeat: it is found within about 5.5 min.
4. **Agent.** Ask "is my mailbox monitoring working, and is it real time?" in a private
   conversation and in a Project Room. Only the private answer names the
   mailbox and times.

```sql
-- Content-free state per mailbox, for the instance operator.
SELECT state, last_success_at, next_poll_at, retry_not_before, quota_hold, failure_count, last_error_code,
       jsonb_array_length(scan_message_ids) AS scan_left, last_push_at, last_push_published_at, push_unconfirmed_since, watch_expires_at, watch_error_code
  FROM gmail_mailbox_sync_states ORDER BY last_success_at;
```

## Calendar verification

From `apps/web`, build the production app and run
`node --test src/__tests__/calendar.browser.mjs`. The browser fixture uses
synthetic gateway responses to check the rail and More entry, view changes,
creator columns, overlapping and all-day events, and the editor across reloads.
It also exercises permission loss, read/write failures, and recovery.
Set `CALENDAR_SHOTS` to capture screenshots and `CHROMIUM_EXECUTABLE` to select
an existing Chromium. The focused web tests are under `src/modules/calendar`.
From `server`, run `REQUIRE_TEST_POSTGRES=true pnpm exec vitest run test/calendarDb.test.ts`
for durable calendar, Run action, permission and replay checks on the shared
PostgreSQL fixture. With the production web build and Chromium available, run
`REQUIRE_TEST_POSTGRES=true pnpm exec vitest run --config vitest.calendar-browser.config.ts`
from `server` to verify both creation paths through the page and authenticated
Run tool dispatch. That journey signs in a fixture user, serves the production web
build, and uses a local gateway backed by a dedicated clone of the shared
test database. Both events must appear in the instructing person's Household
column after reload. The Run tool receipt replays once and is withheld after
the session is archived.

For Note metadata, run `REQUIRE_TEST_POSTGRES=true node node_modules/vitest/vitest.mjs run test/noteMetadataDb.test.ts test/noteWriterDb.test.ts test/offlineNotesDb.test.ts` from `server/`. Folder homes have `test/noteFolderHomesDb.test.ts` and, among the browser tests, `test/noteFolders.browser.ts`. After building the web app, run `REQUIRE_TEST_POSTGRES=true node node_modules/vitest/vitest.mjs run --config vitest.notes-browser.config.ts test/noteMetadata.browser.ts`. Screenshots go to `NOTE_METADATA_SHOTS` (default `/tmp/rainver-note-metadata`).
