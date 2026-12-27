# Two-Person Dogfooding Release Candidate Runbook

**RC declared:** 2026-05-16
**Scope:** Local two-person dogfooding only.

> Historical snapshot: this runbook predates the 2026-09 ACP Runtime Authority
> reset. Its old `model_api` / `adapter_type` examples and test commands are not
> current execution guidance. Use the current-state module guides and
> `.agent/COMMANDS.md` for present interfaces and test names.

---

## A. RC Purpose

This runbook describes the release-candidate boundary for two-person local dogfooding of
Rainver. The system's foundation — space isolation, actor identity, run replay, runtime
and credential boundaries, policy enforcement, activity provenance, backup/restore, and
deployment control — is hardened and tested.

**What this is:**

- Local two-person dogfooding on a single host instance.
- A gate that is honest about allowed and disabled surfaces.

**What this is not:**

- Public launch.
- SaaS or remote multi-tenant deployment.
- A test of all future ambitions (connector marketplace, crawler,
  marketplace, mobile client).

**Rule:** Only allowed surfaces may be used for daily dogfood workflows. Disabled surfaces
must not be relied on. If a disabled surface is required for normal use, dogfooding must
stop and the surface must be gated before resuming.

---

## B. Allowed Surfaces

The following surfaces are allowed after all release gates pass:

**Spaces and users**
- Personal spaces (`personal` space type).
- Household shared space (`household` space type).
- Explicit two-user membership and space switching.
- Auth via session cookies or API keys. No dev identity fallback.

**Activity**
- Activity Inbox for non-chat capture: thoughts, notes, snippets, links.
- All non-chat capture enters Activity first via `POST /api/v1/activity`.
- Explicit chat sessions only for real conversations with agents (`POST /api/v1/sessions`).

**Intake and evidence**
- Source connections, manual URL intake, candidate item triage, extraction jobs, and citable evidence.
- Intake content remains candidate material; active Memory still requires proposal review.

**Memory**
- Memory proposal creation, review, acceptance, rejection, and archive.
- Memory read and search with ACL, provenance, and proposal-first boundaries.
- Archived memory excluded from active reads.
- Memory consolidation producing proposals from Activity.

**Runs and execution**
- Runs through the canonical server runtime adapter path only.
- RunStep replay and failure diagnosis via `GET /api/v1/runs/{id}/steps`.
- Artifacts produced by runs; safe export within owned space.

**Proposals**
- Proposals linked to runs, tasks, artifacts, and memory where supported.
- `code_patch` proposals via approved-proposal-only apply path.

**Tasks and boards**
- Task boards and task-linked runs/artifacts/proposals.

**Home and status**
- Home summary as read-only command center.
- Provider/runtime status where secrets are redacted.

**Backup and restore**
- Automatic local backups through `BackupService` (primary — `BACKUP_ENABLED=true` required).
- Manual backup via `POST /api/v1/system/backups/manual` or, offline, `ops/scripts/system/backup.sh`.
- Full-system restore through `ops/scripts/system/restore.sh`. DB-only tools under `ops/scripts/db/`.
- Restore is always manual and explicit.

**Deployment**
- Manual deployment or allowlisted deployer-only flow.
- No arbitrary shell commands through the deployer.

---

## C. Disabled Surfaces

The following surfaces are disabled, 501-gated, feature-gated, or not trusted for RC.
Do not rely on any of these for daily dogfood workflows.

| Surface | Status |
|---|---|
| Broad autonomous discovery / crawling | Not implemented |
| External chat/media/file import pipelines | Not implemented |
| Web crawler | Not implemented |
| Vector index over external corpus | Not implemented |
| Automation/Trigger engine | Implemented for manual and schedule-triggered Automations (`/automations`); no external event trigger |
| Connector marketplace / integration lifecycle | Not implemented |
| Full capability marketplace or install/discovery UX | Not implemented |
| Automatic system self-evolution | Removed; Evolution runs require an explicit Agent |
| App-container self-deployment | Blocked: only the instance admin creates a deployment job, and the deployer socket is private |
| Deployment from an Agent, automation, or Proposal | Blocked; deployment jobs are instance-admin only (ADR 0020) |
| Arbitrary deployer commands | Blocked; exactly three argument-free core jobs are allowlisted |
| Automatic restore | Not implemented; restore is always manual |
| Cloud/offsite backup sync | Not implemented |
| Multi-device conflict resolution | Not implemented |
| Public sharing | Not implemented |
| Public launch / SaaS | Not in scope |
| Remote multi-tenant deployment | Not in scope |
| API key persistence UI | Feature-gated; schema has no `api_keys` table |
| Workspace console persisted sessions | Feature-gated if the surface is off |
| Any runtime adapter bypassing the credential resolver | Blocked by `RunOrchestrationService` design |
| Any runtime adapter bypassing sandbox/path policy | Blocked by `PathPolicy` and the host namespace |
| Agent file mutation not protected by approved proposal + PathPolicy | Blocked by code patch apply boundary; human File-page writes use the separate audited optimistic direct path |

**UI status of stub or hidden surfaces:**

- `Knowledge` — implemented (`planned: false`); Wiki / Notes / Sources.
- `Cards` — `/cards` is `enabled: false`, `visible: false`, `planned: true`.
  Knowledge › Cards is an empty-state placeholder.
- `Time` — `planned: true` stub; no backend.

No connector marketplace, crawler, or automatic system self-evolution controls appear in the frontend.

---

## D. RC Config Requirements

The following config must be set in `~/.rainver-data/<mode>/.env` before dogfooding begins.

### Required backup config

```env
BACKUP_ENABLED=true
BACKUP_INTERVAL_HOURS=24
BACKUP_RETENTION_COUNT=7
BACKUP_INCLUDE_LOGS=false
BACKUP_ON_STARTUP=true
```

`BACKUP_ENABLED=true` is the minimum required setting. Without it, no automatic backups
are created and dogfood data is unprotected.

`BACKUP_ON_STARTUP=true` is the default. It causes the SchedulerRegistry-registered
backup task to run one backup immediately after startup in the background, so service
readiness and dependent containers are not blocked while the archive is created.
Leave it at the default for dogfooding.

`BACKUP_ROOT` defaults to `RAINVER_HOME/backups/`. Override only if you need a
non-standard location, and keep it below `/rainver`, the data root as the server sees it: `backup.sh` refuses any other.

`INSTANCE_ADMIN_EMAIL` must be set only for the deployment owner who should manage
instance-level runtime tools and other server-wide admin surfaces.

### Auth config

```env
SERVER_DEBUG=false
```

All authenticated calls require a real session cookie or API key. No dev-identity fallback exists.

### Runtime

```env
DEFAULT_USER_ID=default_user
```

This bootstrap default is used only for single-user personal mode initialization;
the default space is this owner's personal space (a generated UUID, resolved from
the DB — there is no fixed/magic space id).
Multi-user dogfooding requires each user to authenticate with their own credentials.

### Where config lives

- Host: `~/.rainver-data/<mode>/.env` (never stored in the repo).
- In Docker: mounted at `/rainver/.env` through the Compose volume.
- See `ops/compose/docker-compose.dev.yml` for volume mapping.

### Where runtime data lives

```
RAINVER_HOME/          (default: ~/.rainver-data/dev/)
  .env                     Deployment settings and secrets
  db/                      PostgreSQL data volume + pg_dump archives
  storage/                 Artifact storage files
  secrets/                 Encrypted provider key files
  config/                  Runtime configuration
  workspaces/              Workspace metadata
  backups/                 Backup archives (auto-pruned to BACKUP_RETENTION_COUNT)
  logs/                    Application logs (optional; BACKUP_INCLUDE_LOGS=false by default)
```

Backups are stored at `RAINVER_HOME/backups/` by default. Normal archives contain `db/`,
`storage/`, `config/`, and `workspaces/`. Logs optional. `secrets/` and the mode `.env` use the
separate sensitive recovery archive workflow; the environment is stored as `instance.env` and
restored to `.env.restored` for review by default. `backups/` and `sandboxes/` are always excluded.

### Allowed runtime adapters for RC

- `model_api` — managed API runtime; credentials resolved through `ModelProvider`
  encrypted keys via `server/src/modules/providers/`.
- `claude_code` / `codex_cli` — CLI runtimes, and they run only on an execution
  host: the built-in one inside `sandbox-runner` or a paired machine. Each copy
  is logged in on its own host and uses that login; nothing is brokered from
  the server (ADR 0016).

No adapter may read `ANTHROPIC_API_KEY` from the environment directly. Managed API
credentials must resolve through `server/src/modules/providers/`. A CLI Agent
that names no execution host is offered as no backend at all, because there is
no server-side copy for it to fall back to.

### Deployment posture

- `POST /deployments/jobs` is instance-admin only and creates a `deployment_jobs` row; that request is the human approval, and the job's stage events are the audit (ADR 0020). No Agent, automation, job, scheduler, or Proposal path can create one.
- Deployer `ALLOWED_JOB_TYPES` is exactly `rebuild_rainver`,
  `restart_rainver`, and `health_check`; these jobs accept no request arguments.
- The deployer socket is private to its privileged sidecar; product paths cannot submit jobs.
- Evolution runs require an explicitly selected Agent and cannot create a privileged
  system-evolution Agent.

---

## E. Test Commands

Run all of these before declaring RC ready.

### Full server suite

```bash
cd server
pnpm run typecheck
pnpm test -- --hookTimeout=60000
```

Expected: all server tests pass. Tests that need Docker/Postgres may skip
when no container runtime is available.

### Frontend typecheck

```bash
cd apps/web
pnpm run typecheck
```

Expected: no output (no errors).

### Frontend build

```bash
cd apps/web
pnpm run build
```

Expected: clean build with no TypeScript or bundler errors.

### Script syntax check

```bash
bash -n ops/scripts/system/backup.sh ops/scripts/system/restore.sh ops/scripts/db/*.sh
```

Expected: no output (no syntax errors).

### Optional: shellcheck

```bash
shellcheck ops/scripts/system/backup.sh ops/scripts/system/restore.sh ops/scripts/db/*.sh
```

### Focused test groups by boundary

```bash
cd server

# API entrypoint and route registry
pnpm test -- gateway.test.ts composeConfig.test.ts

# Auth, spaces, memory, proposals, artifacts, workspace routes
pnpm test -- authRoutes.test.ts memoryRoutes.test.ts proposalsRoutes.test.ts artifactsRoutes.test.ts workspacesRoutes.test.ts

# Runtime, policy, run orchestration, and path safety
pnpm test -- policyDecisionCore.test.ts policyEnforceService.test.ts policyRoutes.test.ts runsRoutes.test.ts runtimeHost.test.ts workspacesPathPolicy.test.ts

# Jobs, backup, schedulers, deployment boundary
pnpm test -- jobsSchedulers.test.ts backups.test.ts deploymentClient.test.ts
```

---

## F. Two-User Smoke Test

This is a manual test. Run it before first dogfood writes.

**Prerequisites:** frontend and server running with dogfood config. `BACKUP_ENABLED=true`.

### Step 1 — Startup and backup verification

```bash
./ops/scripts/start.sh
# Wait for server to start, then:
curl -s http://localhost:3000/api/v1/server/health
# Expected: {"status": "ok", ...}
```

Verify the scheduler registry started the backup task in startup logs:
```
INFO  scheduler registry started tasks=...backup_scheduler...
```

Or trigger a manual backup and confirm (instance administrator session):
```bash
curl -s -X POST http://localhost:3000/api/v1/system/backups/manual \
  --cookie 'session_id=<admin-session>' -H "Idempotency-Key: $(uuidgen)"
# A keyed system command: 202 {"status":"succeeded","data":{"id":"<command-id>","status":"pending",...}}.
# The archive is written after commit; its name is the command's result:
curl -s http://localhost:3000/api/v1/system/commands/<command-id> --cookie 'session_id=<admin-session>'
# Expected once settled: {"status":"succeeded","result":{"status":"ok","backup":"manual-YYYYMMDD-HHMMSS.tar.gz"},...}

curl -s http://localhost:3000/api/v1/system/backups \
  --cookie 'session_id=<admin-session>'
# Expected: list with at least one archive containing backup_manifest.json
```

Inspect the manifest:
```bash
tar -xOf "$(ls ~/.rainver-data/dev/backups/manual-*.tar.gz | tail -1)" ./backup_manifest.json | python3 -m json.tool
# Expected: backup_format="rainver-backup.v2", included_paths lists db/ etc.
```

### Step 2 — User setup

Create or confirm two users with distinct credentials:
- **User A** — personal space `personal`, user ID `user_a` (or registered email).
- **User B** — personal space `personal`, user ID `user_b` (or registered email).
- Confirm a `household` space exists with both as members.

```bash
# As User A: list spaces
curl -s "http://localhost:3000/api/v1/spaces" \
  -H "X-API-Key: <user-a-api-key>"
# Expected: personal space for User A

# As User B: list spaces
curl -s "http://localhost:3000/api/v1/spaces" \
  -H "X-API-Key: <user-b-api-key>"
# Expected: personal space for User B

# As either user: confirm household space membership
curl -s "http://localhost:3000/api/v1/spaces?space_type=household" \
  -H "X-API-Key: <user-a-api-key>"
```

### Step 3 — Private space isolation

```bash
# User B attempts to access User A's personal space — must be 403
curl -s "http://localhost:3000/api/v1/memory?space_id=<user-a-personal-space-id>" \
  -H "X-API-Key: <user-b-api-key>"
# Expected: HTTP 403

# User A attempts to access User B's personal space — must be 403
curl -s "http://localhost:3000/api/v1/memory?space_id=<user-b-personal-space-id>" \
  -H "X-API-Key: <user-a-api-key>"
# Expected: HTTP 403
```

### Step 4 — Shared space access

```bash
# Both users can read household space memory
curl -s "http://localhost:3000/api/v1/memory?space_id=<household-space-id>&status=active" \
  -H "X-API-Key: <user-a-api-key>"
# Expected: 200 (may be empty list)

curl -s "http://localhost:3000/api/v1/memory?space_id=<household-space-id>&status=active" \
  -H "X-API-Key: <user-b-api-key>"
# Expected: 200 (same list)
```

### Step 5 — Non-chat capture and Activity Inbox

```bash
# User A captures a thought — must create ActivityRecord, not Session
curl -s -X POST "http://localhost:3000/api/v1/activity" \
  -H "X-API-Key: <user-a-api-key>" \
  -H "Content-Type: application/json" \
  -d '{"space_id": "<user-a-personal-space-id>", "content": "Test thought for RC smoke test", "source_type": "user_capture", "activity_type": "capture"}'
# Expected: 201 with ActivityRecord id

# Confirm it appears in Activity Inbox
curl -s "http://localhost:3000/api/v1/activity?space_id=<user-a-personal-space-id>" \
  -H "X-API-Key: <user-a-api-key>"
# Expected: list including the new ActivityRecord
```

### Step 6 — Memory proposal from Activity

Use User A's test session cookie and a fresh `Idempotency-Key`.

```bash
curl -s -X POST "http://localhost:3000/api/v1/memory/consolidation/run" \
  --cookie 'better-auth.session_token=<user-a-test-session>' \
  -H "X-Rainver-Space-Id: <user-a-personal-space-id>" \
  -H "Idempotency-Key: <unique-request-key>" \
  -H "Content-Type: application/json" \
  -d '{"batch_limit": 50}'
# Expected: 202 receipt with data.job_id and data.space_id

# Poll in the receipt's Space until status is completed and result is available
curl -s "http://localhost:3000/api/v1/memory/retrieval/requests/<receipt-job-id>" \
  --cookie 'better-auth.session_token=<user-a-test-session>' \
  -H "X-Rainver-Space-Id: <receipt-space-id>"

# Check proposals
curl -s "http://localhost:3000/api/v1/proposals?space_id=<user-a-personal-space-id>" \
  --cookie 'better-auth.session_token=<user-a-test-session>'
# Expected: at least one proposal with provenance_entries referencing the ActivityRecord
```

### Step 7 — Proposal accept and provenance

```bash
# Accept the proposal
curl -s -X POST "http://localhost:3000/api/v1/proposals/<proposal-id>/accept" \
  -H "X-API-Key: <user-a-api-key>" \
  -H "Content-Type: application/json" \
  -d '{"space_id": "<user-a-personal-space-id>"}'
# Expected: 200 with resulting_memory_id

# Confirm MemoryEntry exists and provenance_links carry the Activity source
curl -s "http://localhost:3000/api/v1/memory/<memory-id>?space_id=<user-a-personal-space-id>" \
  -H "X-API-Key: <user-a-api-key>"
# Expected: source_trust present

psql "$SERVER_DATABASE_URL" -c \
  "select source_type, source_id from provenance_links where target_type = 'memory' and target_id = '<memory-id>';"
# Expected: one row with source_type='activity' and source_id=<activity-id>
```

### Step 8 — Memory archive

```bash
# Archive the memory (must return proposal, not direct delete)
curl -s -X DELETE "http://localhost:3000/api/v1/memory/<memory-id>?space_id=<user-a-personal-space-id>" \
  -H "X-API-Key: <user-a-api-key>"
# Expected: 202 with memory_archive proposal

# Accept archive proposal
curl -s -X POST "http://localhost:3000/api/v1/proposals/<archive-proposal-id>/accept" \
  -H "X-API-Key: <user-a-api-key>" \
  -H "Content-Type: application/json" \
  -d '{"space_id": "<user-a-personal-space-id>"}'

# Confirm archived memory is excluded from active reads
curl -s "http://localhost:3000/api/v1/memory?space_id=<user-a-personal-space-id>&status=active" \
  -H "X-API-Key: <user-a-api-key>"
# Expected: archived entry not in list
```

### Step 9 — Run and RunStep replay

```bash
# Create a run (model_api adapter — requires a configured ModelProvider)
curl -s -X POST "http://localhost:3000/api/v1/runs" \
  -H "X-API-Key: <user-a-api-key>" \
  -H "Content-Type: application/json" \
  -d '{"space_id": "<user-a-personal-space-id>", "adapter_type": "model_api", "input": "smoke test"}'
# Note run_id

# Check RunSteps (may need to wait for run to complete)
curl -s "http://localhost:3000/api/v1/runs/<run-id>/steps?space_id=<user-a-personal-space-id>" \
  -H "X-API-Key: <user-a-api-key>"
# Expected: ordered list of RunStep records
```

### Step 10 — Artifact export

```bash
# List artifacts for the run
curl -s "http://localhost:3000/api/v1/artifacts?space_id=<user-a-personal-space-id>&run_id=<run-id>" \
  -H "X-API-Key: <user-a-api-key>"

# Export artifact inline
curl -s "http://localhost:3000/api/v1/artifacts/<artifact-id>/export?space_id=<user-a-personal-space-id>" \
  -H "X-API-Key: <user-a-api-key>"
# Expected: artifact content

# Cross-space export must fail
curl -s "http://localhost:3000/api/v1/artifacts/<artifact-id>/export?space_id=<user-b-personal-space-id>" \
  -H "X-API-Key: <user-b-api-key>"
# Expected: 404
```

### Step 11 — Home summary

```bash
curl -s "http://localhost:3000/api/v1/home/summary?space_id=<user-a-personal-space-id>" \
  -H "X-API-Key: <user-a-api-key>"
# Expected: 200 with read-only summary object
```

### Step 12 — Disabled surfaces check

```bash
# Deployment jobs are instance-admin only, and take no arbitrary job type
curl -s -X POST "http://localhost:3000/api/v1/deployments/jobs" \
  -H "X-API-Key: <user-a-api-key>" \
  -H "Content-Type: application/json" -H "Idempotency-Key: $(uuidgen)" \
  -d '{"job_type": "arbitrary", "target": "local"}'
# Expected: 404 (hidden) for a non-admin; 422 for that body as the admin

# The job list is admin-only too
curl -s "http://localhost:3000/api/v1/deployments/jobs" \
  -H "X-API-Key: <user-a-api-key>"
# Expected: 403 for a non-admin; {"items": [...]} as the admin
```

In the frontend:
- Navigate to all gallery cards; confirm no connector marketplace, crawler, or automatic
  system self-evolution controls are visible.
- The Time card shows the "soon" badge and is non-interactive; Cards is not in
  navigation; Knowledge (with Wiki) is enabled.

---

## G. Backup and Restore Rehearsal

Run this before first write session and periodically during dogfooding.

### Verify automatic backup is configured

```bash
grep BACKUP_ENABLED ~/.rainver-data/dev/.env
# Expected: BACKUP_ENABLED=true

# Check server startup logs for scheduler confirmation
docker compose -p rainver-dev -f ops/compose/docker-compose.dev.yml logs server | grep "backup_scheduler"
# Expected: scheduler registry started with backup_scheduler
```

### Trigger a manual backup (API, or offline CLI)

**API (server running, instance administrator session):**
```bash
curl -s -X POST http://localhost:3000/api/v1/system/backups/manual \
  --cookie 'session_id=<admin-session>' -H "Idempotency-Key: $(uuidgen)"
# A keyed system command: 202 {"status":"succeeded","data":{"id":"<command-id>","status":"pending",...}}.
# The archive is written after commit; its name is the command's result:
curl -s http://localhost:3000/api/v1/system/commands/<command-id> --cookie 'session_id=<admin-session>'
# Expected once settled: {"status":"succeeded","result":{"status":"ok","backup":"manual-YYYYMMDD-HHMMSS.tar.gz"},...}
```

**Offline full-system CLI (server not running, postgres up):**
```bash
ops/scripts/system/backup.sh --mode dev
# Archives to ~/.rainver-data/dev/backups/system-<timestamp>.tar.gz
# The same backup as BackupService. Its stored files are in backups/objects/; add --output DIR for one file with everything.
```

### List backup archives

```bash
curl -s http://localhost:3000/api/v1/system/backups \
  --cookie 'session_id=<admin-session>'
# Expected: JSON list of archives with name, size, created_at

# Or list on filesystem
ls -lh ~/.rainver-data/dev/backups/
```

### Inspect backup_manifest.json

```bash
ARCHIVE=$(ls ~/.rainver-data/dev/backups/auto-*.tar.gz | tail -1)
tar -xOf "$ARCHIVE" ./backup_manifest.json | python3 -m json.tool
```

Expected fields in manifest:
- `backup_format: "rainver-backup.v2"`
- `kind: "auto"` or `"manual"`
- `created_at` — ISO timestamp
- `source_root` — absolute path of data root at backup time
- `included_paths` — list: `db/rainver.dump`, `storage/` (as `storage.manifest.jsonl`), `artifacts/`, `config/`, `workspaces/`; never `secrets/`
- `excluded_paths` — `backups/`, `sandboxes/`, `cache/`, `db/postgres/` with reason
- `db_snapshot_method: "pg_dump_custom"`
- `warnings` — empty list for clean backup

### Restore rehearsal (full-system: database + files)

Rehearse against the disposable `test` mode so the live `dev` data is untouched.

**Stop the app, leave postgres running:**
```bash
docker compose -p rainver-test -f ops/compose/docker-compose.test.yml stop server frontend deployer
docker compose -p rainver-test -f ops/compose/docker-compose.test.yml up -d postgres
```

**Restore:**
```bash
ARCHIVE=~/.rainver-data/dev/backups/auto-<timestamp>.tar.gz

# Full-system restore into the disposable test mode (database + files)
ops/scripts/system/restore.sh "$ARCHIVE" --mode test --force
```

`--force` overwrites existing file data; the database is rebuilt with `pg_restore`. The live `db/postgres` directory is never touched.

### Verify restored app starts

```bash
# The restore above targeted --mode test, so start that mode to verify it.
# (start.sh derives the mode root from RAINVER_ROOT, default ~/.rainver-data; it does not
#  read RAINVER_HOME — that is the in-container instance root.)
./ops/scripts/start.sh --test
curl -s http://localhost:3100/api/v1/server/health
# Expected: {"status": "ok", ...}
```

### Verify key data survives restore

```bash
BASE="http://localhost:3000/api/v1"
KEY="X-API-Key: <dogfood-api-key>"
SPACE="<space-id>"

# Spaces
curl -s "$BASE/spaces" -H "$KEY"

# Memory
curl -s "$BASE/memory?space_id=$SPACE&status=active" -H "$KEY"

# Artifacts
curl -s "$BASE/artifacts?space_id=$SPACE" -H "$KEY"

# Proposals
curl -s "$BASE/proposals?space_id=$SPACE" -H "$KEY"

# Runs
curl -s "$BASE/runs?space_id=$SPACE" -H "$KEY"

# RunSteps (use a known run_id from above)
curl -s "$BASE/runs/<run-id>/steps?space_id=$SPACE" -H "$KEY"

# Activity
curl -s "$BASE/activity?space_id=$SPACE" -H "$KEY"
```

All expected: 200 with data matching pre-restore state.

**Restore is always manual and explicit. There is no automatic restore.**

---

## H. Rollback Plan

Use this procedure when a stop condition triggers or a serious incident occurs.

### Step 1 — Stop writes immediately

Prevent new writes from entering the database:
```bash
docker compose -p rainver-dev -f ops/compose/docker-compose.dev.yml stop server frontend deployer
```

Keep postgres running so restore tooling can connect.

### Step 2 — Stop all services

```bash
docker compose -f ops/compose/docker-compose.dev.yml stop
```

### Step 3 — Snapshot current state

Before overwriting anything, copy the current data root:
```bash
cp -a ~/.rainver-data/dev ~/.rainver-data/dev-pre-rollback-$(date +%Y%m%d-%H%M%S)
```

This preserves the failing state for incident analysis.

### Step 4 — Identify previous known-good revision

```bash
git log --oneline -10
# Identify the commit hash before the problem was introduced
```

### Step 5 — Revert app revision

```bash
git checkout <known-good-commit>
# Or if rolling back a branch:
git reset --hard <known-good-commit>
```

### Step 6 — Restore from last known-good backup (if data integrity suspect)

```bash
# Bring postgres back up so pg_restore can connect (the app stays stopped)
docker compose -p rainver-dev -f ops/compose/docker-compose.dev.yml up -d postgres

ARCHIVE=$(ls ~/.rainver-data/dev/backups/auto-*.tar.gz | sort | tail -2 | head -1)
ops/scripts/system/restore.sh "$ARCHIVE" --mode dev --force
```

Use the backup immediately before the problem started, not the latest one (which may
already be corrupted).

### Step 7 — Disable implicated surface

Edit `~/.rainver-data/dev/.env` to disable the problematic surface:
```bash
# Example:
BACKUP_ENABLED=false             # temporarily if backup itself is problematic
```

Or remove the implicated module from `server/src/gateway/routeRegistry.ts`
if a specific backend module must be disabled.

### Step 8 — Record incident note

File an incident note immediately (see §J template) before resuming or discussing.

### Step 9 — Re-run the failed gate

```bash
cd server
pnpm test -- <implicated-tests>
```

Do not resume dogfooding until the failing gate passes.

### Step 10 — Resume

```bash
./ops/scripts/start.sh
```

Resume dogfooding only after the failed gate passes and the incident note is filed.

---

## I. Stop Conditions

**Dogfooding must stop immediately if any of the following occur:**

1. **Cross-user private-space data leak** — User B reads User A's personal space data
   without explicit household membership.

2. **Household membership access bypass** — A non-member user accesses household space
   data.

3. **Memory write bypasses the structural write boundary** — A direct internal memory
   write succeeds without going through the canonical memory applier
   (`PgMemoryApplyRepository`, ADR 0003 / B10).

4. **Accepted policy does not affect enforcement** — An accepted, active `Policy` row
   with the selected class does not change the enforcement decision it was meant to govern.

5. **RunStep replay missing** — `GET /runs/{id}/steps` returns an empty list for a run
   that completed through the canonical server runtime adapter path.

6. **Runtime secret in output** — A raw API key, secret, or credential appears in run
   output, RunStep metadata, artifact content, logs, or any UI surface.

7. **Backup fails repeatedly** — `BackupService` cannot complete a backup or produce
   `backup_manifest.json` after two consecutive automatic intervals.

8. **Restore rehearsal fails** — `ops/scripts/system/restore.sh` fails, or the restored app
   fails to start, or key data is missing after restore.

9. **Workspace scan deletes metadata** — `POST /workspaces/scan` hard-deletes a
   workspace row instead of marking it `stale`.

10. **Deployer accepts arbitrary command** — The deployer accepts and executes a job type
    not in `ALLOWED_JOB_TYPES`.

11. **Evolution bypasses explicit Agent selection** — An Evolution run creates or selects a
    privileged fallback Agent instead of requiring the target/request to identify an Agent.

12. **Disabled surface required for daily use** — A disabled surface from §C becomes
    necessary for normal dogfood workflows (any disabled surface that must be enabled to
    continue productive use).

13. **Code patch partial apply** — `code_patch` proposal apply reports a partial-apply
    error (some files written, others failed, rollback failed) and the incident is not
    handled before continuing.

14. **Database transaction produces partial state** — An operation leaves partial active
    `MemoryEntry` or `Proposal` rows in an inconsistent state that cannot be traced to a
    clean rollback.

---

## J. Incident Note Template

File one note per incident. Save to `.agent/incidents/YYYYMMDD-<slug>.md`.

```markdown
## Incident: <short title>

Date/time: YYYY-MM-DD HH:MM UTC
User: <user identifier — not email>
Space: <space id and type>
Surface used: <module, API endpoint, or UI page>

### Expected behavior
<what should have happened>

### Actual behavior
<what actually happened — be specific>

### Data affected
<tables, IDs, or records involved; none if no data was mutated>

### Privacy impact
<none | potential | confirmed — describe if confirmed>

### Backup status
Last successful backup: <timestamp or "unknown">
Backup manifest inspected: <yes / no>

### Rollback performed
<yes / no — if yes, describe which backup was used>

### Boundary gate implicated
<space-isolation / actor-identity / run-step-replay / runtime-credential / policy-enforcement / activity-provenance / lifecycle-deployment / backup-service / db-transaction / unknown>

### Follow-up task
<link to task or describe concrete next action>

### Severity
<critical (stop condition triggered) / major (gate regressed) / minor (UX issue only)>
```

---

## Security Notes

- `secrets/provider_keys.key` and the mode `.env` are included only in explicit sensitive
  recovery archives. Keep those separate from normal data archives and treat them as sensitive.
  Archive permissions: `600`; the environment restores to `.env.restored` unless explicitly activated.
- No raw secret values are written to stdout, logs, or `backup_manifest.json`.
- For offsite storage: encrypt data and credential archives separately before transferring;
  until both exist off-host, local backups protect deletion but not host loss.

---

## Residual Risks

| Risk | Status |
|---|---|
| `Credential.secret_ref` full decryption deferred | Only `ModelProvider` encrypted keys decryptable; full secret_ref deferred |
| Obsolete agents-module runtime path | Runtime execution uses `RuntimeAdapterSpec`; new adapters must start there |
| No generic persisted policy | The generic `policy_change` proposal is closed (no applier; a stored one fails closed). Run governance is the Runtime Context Policy; the structural memory write boundary is the canonical applier; rest documented in `PRODUCT_AND_BOUNDARIES.md` |
| Artifact archive/delete API | Not implemented; artifacts accumulate. See [unimplemented-from-guides.md](../.agent/plans/unimplemented-from-guides.md) §17 |
| Activity archive | Implemented (`PATCH /api/v1/activity/:activityId/archive`). No hard-delete API |
| Workspace stale status has no recovery UI | Operator must use `PATCH /workspaces/{id}` |
| Instance update has no automatic rollback | A failed stage ends the job; recovery is the documented host procedure |
| Local advisory lock only (single-host) | Current fact; see [unimplemented-from-guides.md](../.agent/plans/unimplemented-from-guides.md) §21 |
| Cloud/offsite backup absent | Manual GPG + offsite upload if required |
| QuickCapture `ask` mode still routes to `/sessions` | Current behavior for real conversations |
| QuickCapture `process` mode creates new Activity | Current behavior |
