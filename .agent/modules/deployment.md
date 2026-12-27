# Module: Deployment

## Purpose

Define the privileged operator deployment boundary without giving the app or an agent
runtime access to Docker or deployment execution.

The Update panel keeps polling briefly after an observed job finishes. This
covers the next regular deployer heartbeat if the immediate post-job heartbeat
fails, so the panel can display the new build. Older reads do not overwrite
newer status or show delayed errors. Action feedback is scoped to the open
panel and current session.

## Current Architecture

```text
Host operator                          Instance administrator
  → allowlisted script, or               → POST /api/v1/deployments/jobs
    operator-controlled client             (deployment_jobs row = the approval)
  → private Unix socket                  → deployer poll loop (deployer/poll.py)
    (/tmp/rainver-deployer.sock)           heartbeat every 30s over the
  → privileged deployer process            internal-token channel, claims the job
    (deployer/deployer.py)               → deployer/scripts/update.sh <stage>
  → allowlisted deploy script            → docker compose pull / up -d
    (rebuild | restart | health_check)     server frontend sandbox-runner
  → docker compose pull / restart        → stage events posted back to the server
```

Both entries live in the same process and share nothing else: the socket allowlist
is exactly three job types, the pull loop's is exactly two, and neither takes caller
arguments.

The production server image includes the migration SQL files read by the
runtime migrator. Drizzle schema snapshots stay in the checkout for generation
and schema checks.

The Host release workflow can reuse the two architectures' six archives when
the immutable release tag resolves to the pinned commit, its build ID and
installer match, and all eight manifest entries match locally computed
checksums. Missing or inconsistent assets trigger the normal build. Both
paths run verification for the pinned source before publishing the channel.
If a rebuilt commit already has an immutable release whose assets failed
verification, promotion stops before moving the channel tag. Installed daemons
use that immutable release for later adapter downloads.

For a host without a checkout, the `prod-stable` release publishes a small
installer and a `BUILD_ID` pointer. The installer downloads the immutable
`prod-sha-<commit>` bundle, verifies its SHA-256 checksum, and activates
`~/.local/share/rainver-prod/current/ops`. The bundle contains tracked `ops/`,
`server/migrations/` for host-side inspection, and `server/package.json` for
backup metadata. Runtime data and secrets remain under `RAINVER_ROOT/prod`.
On a new instance the installer invokes `start.sh --prod --detach`;
`start.sh` asks for the administrator email, generates the database password,
and writes the production `.env`. The installer starts the verified candidate
with its immutable image tag and activates the bundle and CLI after startup
succeeds. By default the `.env` stays on the stable channel for later in-app
updates. With `--sha`, the installer pins a new instance. An existing
`prod/.env` must already specify `RAINVER_IMAGE_TAG=sha-<commit>` for that
same full commit or the installer stops.
Existing valid database passwords are preserved. An old placeholder is
replaced only when PostgreSQL data is absent or the data directory is empty.
An initialized PostgreSQL data directory without its original credential blocks
password generation, because a new value would not update the database's
credential. A leftover `rainver-prod-postgres` container also blocks first-run
password generation: deleting the host directory does not stop a running
container, which could still hold the old database. The operator must inspect
and remove that container only after deciding its data is disposable.
The installer checks directory permissions as the calling host user and does not
change ownership recursively. It installs a user-owned `~/.local/bin/rainver`
launcher that records the selected data and install roots. The host-only CLI
uses the shared Compose resolver for `start`, `stop`, `restart`, `status`, and
`logs`; those commands manage installed containers without pulling images or
migrating. Neither `start` nor `restart` applies edits to `prod/.env`.
Follow the [host redeployment instructions](../../README.md#production-browser-origin)
to regenerate `.server.env` and `.deployer.env` and recreate affected containers.
`rainver update` defaults to the latest stable bundle and runs the production
start path, including a backup before pending migrations. The CLI has no
deployer socket or product API entry point.

Startup, container lifecycle commands, migrations, offline backups and restores,
and the deployer's entire update use an exclusive lock on the instance
directory. A competing operation stops without touching services or the
database. The lock is released when its owner exits and stays in place when
restore swaps directories below it. Direct Docker commands do not take this lock.
An attached `start.sh` releases it after startup, then follows logs from the
start of the current Compose `up`. Earlier container logs can be read separately
with Compose `logs`. In an interactive terminal, press `d` or `D` to exit the
log view and leave the stack running. Ctrl+C still reacquires the lock before
stopping the stack.

Production compose files reference the images CI publishes to GHCR
(`ghcr.io/jyc333/rainver-<name>:${RAINVER_IMAGE_TAG:-stable}`; see the
`publish-images` and `promote-image-channel` jobs in `.github/workflows/ci.yml`).
CI publishes all commit-tagged images before advancing the channel. It serializes
publication per service and commit, reuses existing manifests on reruns, and
builds only when the registry reports the manifest missing. The server's
channel tag identifies the commit. The host start path pulls all app services at
that commit and verifies their revisions before migration.
Prod pulls prebuilt images. Dev and test build from the checkout. Dev mounts source
and runs watchers; test runs fixed local builds using the server `runtime`
and frontend Nginx `prod` targets, with no application source mounts. Update
test explicitly with `./ops/scripts/start.sh --test --build --detach` when no
work is in flight; runtime data remains under `$RAINVER_ROOT/test`. Its browser
entrypoint remains port 3100, with `PUBLIC_BASE_URL` set to the actual local or
Tailscale HTTPS URL. Test migrations and official plugin artifacts come from
the built server image; its build enforces the schema check, as production does.
The server image copies runtime dependencies for each workspace package it
loads. The development and fixed server runtimes install PostgreSQL client 18
for online backups. During the fixed image build, the `node` runtime user runs
`pg_dump --version` and imports the compiled official plugins and workspace
dependencies to verify access and dependency resolution.
The official plugin build checks the staged runtime ID and version against
the manifest before it publishes the build index.
The build keeps the published plugin directory root-owned and readable by that
user (`0755`). Cropped server, web and sandbox-runner dependency layers copy
`tools/typescript/prepareIncremental.mjs` before their first library
build, since workspace-library prebuild hooks resolve it from the repository
root. Only the server/web layers omit Host wrapper packages, so their workspace
install lifecycle skips Host preparation. The sandbox-runner image installs the
ACP adapters from `packages/host-adapters`, selected by
`RAINVER_HOST_ADAPTER_ROOT`, with production dependencies only and without the
vendor binaries those packages list as optional: a managed Run points its adapter
at the managed native CLI. This is the selection the Host release packs make. Both
explicitly run the shared Claude compatibility preparation after installing;
`pnpm deploy` otherwise recopies pristine package-store files. The image build
loads the daemon CLI and resolves both adapters as the runtime user.

The three images install through one BuildKit cache mount (`rainver-pnpm`). It
holds the package downloads and pnpm's record that the lockfile passed the
supply-chain check, so an unchanged lockfile is checked against the registry once
rather than in every install stage. No image stage installs a compiler; `ssh2`,
present for testcontainers, uses its JavaScript implementation there. A dependency
that needs a native build must bring its toolchain to `pnpm-base`.

The bundled deployer is a separate privileged sidecar with docker.sock, `ops/` mounted
read-only, and the instance mode root mounted at its host path. docker.sock alone is
host-equivalent authority, so its socket is private to that container. It reads
`.deployer.env` (internal token plus the in-network server URL) and runs with
`RAINVER_ENV_FILE_READONLY=1`, which makes the shared ops library refuse to write the
instance `.env` (B43).
Compose starts the sidecar with the host Docker socket's group ID, detected by
the shared ops library unless the operator supplies `DOCKER_GID`.

The instance-update product trigger is implemented (see *Instance Update*
below): the server holds the jobs, the sidecar's pull loop claims and runs them
beside the socket server, and the instance administrator presses the button in
Instance Settings. Its two entries stay separate — the socket allowlist is
still exactly three argument-less operator jobs, and the pull loop's two job types
never reach it.

## Allowed Job Types

| Job Type | Script | Effect |
|---|---|---|
| `rebuild_rainver` | `deployer/scripts/rebuild.sh` | dev/test: build from a checkout and recreate server/frontend; prod: refused before any image is touched |
| `restart_rainver` | `deployer/scripts/restart.sh` | restart server/frontend |
| `health_check` | `deployer/scripts/health_check.sh` | check server `/health` |

Building dev and test images is a host operation (`ops/scripts/start.sh --build`): the
sidecar does not mount the checkout, so `rebuild_rainver` refuses with that instruction
outside prod rather than handing Compose an empty build context. In prod the script
refuses before it runs any Docker command and names the instance update
(`rainver update`, or `git pull && ./ops/scripts/start.sh --prod --detach` on a
checkout): a production instance changes images only through the update's drain,
backup, migrate and recreate stages (ADR 0020), never by pulling two services in
place. `deployer/test_deployer.py` runs the script against a stub `docker` in both modes.

No other job type, arbitrary command, caller-selected script, code-patch action,
or capability action is accepted. The three jobs accept no request
arguments, so callers cannot override `PATH`, repository/instance roots, compose mode, or
service names through the socket protocol.

## Active Trigger Inventory

- An operator may execute the allowlisted scripts directly.
- An operator with control of the deployer container may submit an allowlisted job to its
  private Unix socket.
- The instance administrator creates a deployment job through the admin routes below.
- The server has no client for the socket and no socket path in its
  configuration (`deploymentGroup.test.ts` checks that neither reappears), so
  nothing in the server can submit a socket job (B41, B42).
- Evolution, code-patch, capability, agent, automation, job, and scheduler paths have no
  route to deployer input.

## Instance Update

[ADR 0020](../decisions/0020-instance-update-through-deployer-pull.md) is the
decision. The real-machine acceptance is the one open item, recorded in
[`tasks/deferred-register.md`](../tasks/deferred-register.md).

**Data.** `deployment_jobs` (one row per request, with `active_lock` giving the
database the "at most one queued or running job" invariant), `deployment_job_events`
(append-only stage transitions with a bounded log tail), and `deployment_observations`
(one row: what the deployer last saw through docker.sock, plus its last remote
check and the version of the Docker daemon it talks to — `docker_version`, which
is the daemon's, not the deployer's own).

**Admin routes**, instance admin only, no caller arguments beyond the job type:

| Route | Effect |
|---|---|
| `GET /api/v1/deployments/status` | observations, the non-terminal job, the last terminal job, and four derived answers: `update_available`, `updates_supported`, `deployer_online`, `deployer_behind` |
| `POST /api/v1/deployments/jobs` | `deployment.job.create` (keyed operation, 201): create `update` or `check_update`; 409 when one is already queued or running, or (`deployer_offline`) for an `update` with no deployer reporting; 422 for an `update` outside production or any other body |
| `GET /api/v1/deployments/jobs` | recent jobs |
| `GET /api/v1/deployments/jobs/:id` | job plus its events |
| `POST /api/v1/deployments/jobs/:id/cancel` | `deployment.job.cancel` (keyed operation): only from `queued`, 409 otherwise |

Both commands go through the operation core (`deployment/operations.ts`): an
Idempotency-Key is required and a repeat replays the recorded job instead of
creating another; a non-admin gets the hidden 404 (the GET routes keep 403);
the instance-admin check is repeated in the transaction and before a replay
is released. Creating the row *is* the ADR 0017 §1 human approval. No Proposal, no Agent,
automation, job, or scheduler path can create one.

**Internal routes**, internal token only: `POST /internal/deployment/heartbeat`
records the observation and hands back the queued job (claiming it exactly once),
`POST /internal/deployment/jobs/:id/events` appends one stage transition, and
`GET /internal/deployment/drain` counts Runs in `running` or `cancelling`. The deployer
cannot create a job through any of them.

Two fields on that channel carry identity rather than content. A heartbeat names
the deployer sending it (`deployer_id`, the container's own name, stable across a
restart of the process inside it), which is recorded as `claimed_by` when a job is
claimed. A stage report names itself (`event_id`, kept across the deployer's
retries), and `(job_id, event_id)` is unique: a report whose response was lost is
retried, and without it the append-only audit would grow a duplicate — or refuse a
retried terminal report because its own first attempt had already ended the job.
Stage writes serialize on the job row before looking up the event ID. Job details
read the job and its events in one snapshot, and the status response reads both
active and last terminal job from the same snapshot.

**Stages** reported by the deployer, in order: `pull`, `drain`, `migrate`,
`recreate`, `health` — plus `remote_check` for a `check_update` job. Each one but
`drain` is `deployer/scripts/update.sh <stage>`; `drain` is an HTTP poll of
`GET /internal/deployment/drain`, which is the pull loop's own connection and token
rather than a shell command. `recreate` restarts the server, so posting an event
retries across the gap: a stage that ran is never missing from the job's audit
because its own control plane was restarting. `migrate` records the dump path and
`health` its result on the job, so recovery does not depend on reading a log tail.
Pull resolves the channel to the server image's commit, pulls the three
immutable image references, and verifies their revision labels. The later
stages inherit that same image tag through their process environment. The job
continues to identify the configured channel. The pull loop holds the instance
lock until the final stage and its report are complete.
Pull also asks the new image's `migrateCli maintenance-pending`: a pending
migration marked `-- rainver:maintenance` (for example 0024, which old Server
upload writers and old Host daemons must not cross) fails the job before
`drain`, and only `start.sh --maintenance` applies it after stopping the
application services. The `drain` stage counts Runs, not uploads, so it is not
what isolates such a migration.

An `update` is refused outside production at creation, not queued and failed: dev and
test build their images from a checkout the sidecar does not mount, and a queued job
would pause every unattended Run until it failed. `update.sh` refuses the same way if
it is ever reached. `check_update` is allowed everywhere — reading which build is
running is useful on any instance. ADR 0020 §5
names backup and migrate separately; `migrate.sh` performs both in one invocation
that refuses to migrate on a failed dump, so it is reported as one `migrate` stage
whose log tail carries the dump path. A `failed` stage ends the job at that stage;
nothing rolls back automatically.

**What an update does not carry.** It moves three services' images (`server`,
`frontend`, `sandbox-runner`) and nothing else. The compose files, `ops/scripts` and `migrate.sh` the stages run
are the host's `ops/` tree, mounted read-only, and the deployer's own image is
never recreated (ADR 0020 §6). That tree may come from a checkout or the
versioned production bundle published after CI pushes all four images. A release
that changes it or the deployer needs a host step — `rainver update` (or
rerun the standalone installer) or `git pull && ops/scripts/start.sh --prod` —
and the update
button cannot perform it. `deployer_behind` makes the skew visible instead
of silent, and it compares content rather than commits: every image CI publishes carries
`com.rainver.deployment-surface`, a content digest of `deployer/` and `ops/`,
and the deployer reports it beside `org.opencontainers.image.revision` for each
service. The commit would be the wrong comparison — an update cannot recreate
the deployer, so its commit differs from the server's after *every* update
whether or not anything about it changed, and an alarm that is always on is no
alarm. The surface differs only when that part of a release actually moved, and
the panel turns it into the host command. Null when either image carries no
label, which is every locally built instance. The host's `ops/` tree itself
carries no version the instance can read, so the deployer's image is the proxy
for it — they move together in the one command that moves either.

The same asymmetry bounds the internal contract: `/internal/deployment/*` is
parsed by strict schemas on both sides, and the deployer is the peer an update
cannot upgrade. A change to that wire contract is therefore a change that
requires the host step, not one an instance can adopt by pressing Update.

**Drain.** While an `update` job is queued or running, four shared admission points
consult one predicate (`instanceUpdatePending`):

- `scanAutomationsAndFire` skips the tick, so a due automation stays due — no
  schedule advances, no operational alert, no Run.
- The `agent_run` job handler defers a queued Run whose *effective* trigger origin
  is `automation`, `autonomous`, `job`, or `system`. Effective, because a delegated
  child carries `delegation` and inherits the question from its root
  (`effectiveRunTrigger`) — reading the raw column would make one hop of
  `agent.delegate` a way past the drain. The parent is parked in
  `waiting_for_dependency` while its child runs, so it is not counted by the drain
  and deferring the child does not stall it.
- The `provider_task_run` job handler (bounded ProviderTask Runs) applies the same gate to a Run whose
  effective trigger origin is drained, so bounded work waits rather than fails.
- The job families that start an unattended Run themselves instead of enqueueing
  `agent_run` (`UNATTENDED_RUN_JOB_TYPES`: daily capture report, source
  post-processing, source annotation, Source goal tick) are deferred by job type, wrapped once where
  the handler registry is built.

Together these stop every unattended Run that would occupy the instance for any
length of time. They are not a claim that no row appears in `runs`: a workflow
action node still records its own already-terminal Run, and a research pipeline job
still creates queued Runs whose dispatch then defers. Neither keeps the drain from
converging, and the drain proceeds on its timeout with a known count either way.

A deferral returns the attempt to the job (`deferJob` decrements it), so no Run
fails for this. Conversation Runs are unaffected, and so is a `delegation`-origin
child: deferring one would strand the parent Run that is already running and
already counted by the drain.

**Surface.** `apps/web/src/modules/instance_settings/UpdatePanel.tsx` is the only
administrator-facing entry: the running build (the digest the server compares, with
the image's commit beside it), the latest digest on the configured channel and when
it was read, the two
buttons, the stage list of the job in flight or the last one, and on failure the
stage that failed with its output and the pre-migration dump path. Before the
buttons it states what would otherwise be found out by pressing one: that this
instance does not run updates, that no deployer is reporting, and that the
deployer is on a different build and the host step is due. A job the server
ended for a lost deployer is described as interrupted rather than as a stage
that failed. Cancel appears
only while a job is still queued, because a queued update pauses unattended work
and nothing else can release it before the thirty-minute sweep. The panel follows
an active job every few seconds and keeps reading briefly after it ends, since
what the instance runs is rewritten by the deployer's next heartbeat rather than
by the job. It offers no channel switch and no rollback — both are host
operations (ADR 0020 §3).

The server observation can carry the configured channel separately from the
running image reference. This makes a stable or edge check comparable to a
running `sha-<commit>` image. The server ignores previous-channel digests after
a channel change. For older deployers it falls back to the running image tag.

**Liveness.** The pull loop is supervised rather than fired and forgotten: if it
ever ends, `deployer.py` exits so the container's restart policy
(`restart: unless-stopped`) brings both entries back. That policy is the only
thing that can restart this container — nothing in the product may stop or
recreate it, and a loop that died inside a container that stayed up would leave
an instance that looks healthy and never beats again.

A job is only created when something is there to claim it: an
`update` is refused with 503 when the last heartbeat is older than three minutes
(six missed beats), because a queued update defers every unattended Run from the
moment it exists and only the half-hour sweep would release them. `check_update`
costs the instance nothing and may wait for a deployer that is restarting. A
heartbeat from the deployer that *holds* a running job fails that
job immediately: the loop cannot beat and execute at the same time, so the beat
proves that job's executor died and came back. A beat from a different deployer —
a container being replaced, or the host-run process the deployer README documents —
proves nothing about it and leaves it to the sweep, because failing it would mark a
job finished while another process's Compose commands were still changing the
instance. The
`deployment_lost_deployer_sweep` scheduler task is the backstop for a deployer that
does not come back — an hour without progress is `deployer_lost`, thirty minutes
queued and unclaimed is `deployer_unavailable`. Neither names a stage that
finished: the failing stage of a job the *server* ended is read off the event
stream, and only a last event that is still `started` names one. Taking
`current_stage` would mark a stage the audit shows succeeding as the one that
failed. The first threshold exceeds the
deployer's own per-stage budget of thirty minutes, so a slow pull is not swept while
it is still working. Both bounds matter: a non-terminal job defers every unattended
Run, so without them a stopped deployer would pause scheduled work indefinitely and
block every later update.

## Security

- Dev Compose forwards `__VITE_ADDITIONAL_SERVER_ALLOWED_HOSTS` from the instance
  `$RAINVER_ROOT/dev/.env` to Vite. Set one exact private-proxy hostname (no
  scheme or port) when accessing dev through Tailscale Serve, then recreate the
  frontend container. Vite 6 accepts one additional host through this variable;
  leave it unset for the default host checks. Machine-specific domains stay out
  of the source configuration.
- The deployer socket is private to the privileged sidecar and is never exposed on TCP.
- The sidecar's `ops/` mount is read-only; it holds no writable checkout.
  Compose volume sources are resolved by the host daemon, so the mode root is mounted at
  its host path and `RAINVER_HOST_MODE_ROOT` carries that path to
  `ops/scripts/lib/local-compose.sh`.
- Filesystem permissions are defense in depth, not proof of human approval.
- The deployer holds no database connection of its own and no application
  credentials, but the `migrate` stage is a database operation: `migrate.sh`
  takes a full `pg_dump` through `compose exec postgres` and then applies
  migrations in a one-shot `server` container. Compose also interpolates
  `POSTGRES_PASSWORD` from the instance `.env` for it. Nothing reads user data
  into this container — the dump is written to the mode root the instance
  already owns — and no product path can reach any of it, but "the deployer
  never touches the database" is not the boundary. docker.sock already implies
  this authority; the boundary that matters is who may create the job.
- Production Compose publishes the Nginx frontend on `127.0.0.1:28400` and the
  provider proxy on `127.0.0.1:28421` by default. Operators may override the
  bind addresses and ports through `RAINVER_WEB_*` and `PROVIDER_PROXY_*` in
  the production environment file; widening a bind is an explicit exposure.
- The frontend container keeps the previous release's hashed `/assets/` files
  in the disposable `frontend-previous-assets` volume (prod and test Compose).
  `apps/web/docker/retain-previous-assets.sh` runs from the nginx entrypoint
  before nginx starts. Under a volume lock, the script reads `order`, removes
  interrupted staging files, stages the current assets and atomically renames
  the snapshot into `releases/<version.json id>`. It atomically records the
  latest three distinct builds, oldest first, then prunes unlisted snapshots.
  A restart or rollback moves the build to the most recent position.
  Normally the script selects the newest usable snapshot other than the current
  build while holding the lock. After releasing it, the script creates the
  container-local `/run/rainver-web/previous` symlink. A later container cannot
  rewrite that link, but two subsequent distinct new builds can prune its
  target. nginx checks the current build first, then the selected snapshot,
  and returns 404 when neither has the requested hashed file.
  A missing volume is logged and nginx serves the current image. An unreadable
  existing `order` produces a warning and stops retention before any snapshot
  is changed or pruned. Write errors before committing `order` leave the prior
  recorded snapshots available. Pruning errors after the commit can leave
  extra files for the next start to remove. On a read-only volume or lock
  timeout, fallback selection runs without the lock and can race a prune.
  Retention failures leave the current image available. The volume is
  disposable and outside backup scope. Its first release has no previous
  build recorded. Measured in the nginx image on a new, labelled temporary
  volume that the measuring script creates and removes itself; it refuses any
  non-empty store and deletes nothing from a volume
  (`tools/perf-baselines/assetRetention.measure.sh`): a snapshot of the
  current 289-file, 10.4 MiB `/assets/` copies in 10–20 ms, three snapshots
  occupy 31.3 MiB, and a start that finds the lock held waits in whole
  seconds (a 50 ms hold costs about 1 s). Compose replaces the container
  rather than overlapping starts, so that wait applies only to concurrent
  starts on one volume. Because the build id is not in any chunk, a release
  with unchanged web source reuses every hashed name and its snapshot is
  never needed by an open tab.
- The frontend nginx gzips static text (JS, CSS, HTML, JSON, the manifest and
  SVG over 1 KiB) and leaves woff2/PNG as they are. `/api/` and the host
  WebSocket set `gzip off`, so authenticated responses that reflect request
  input are never compressed. The image's own `nginx.conf` leaves gzip off;
  before this, every JS and CSS response, including the service worker's
  precache, went out uncompressed (`apps/web/nginx.conf`). WebAssembly is
  compressed too. `gzip_proxied any` and `gzip_http_version 1.0` keep this true
  behind a reverse proxy that adds `Via` or speaks HTTP/1.0 to this nginx;
  without them such a proxy received every file uncompressed.
- A `map` in `apps/web/nginx.conf` adds `'wasm-unsafe-eval'` to the CSP of the
  offline Notes SQLite worker script only. It matches the request path, so the
  current build and the retained previous build are covered alike. A proxy in
  front of this nginx must pass the header through. Replacing the CSP there, or
  applying one page-wide policy, stops offline Notes from starting. The build
  hashes both nginx files into that script's name. Deploy the frontend image as
  a whole instead of editing headers in a running container: installed apps keep
  an immutable script with the headers it first arrived with. Rolling back to an
  image from before this policy is safe. Offline Notes cannot start on a device that
  first fetches the worker during the rollback, and recovers when the newer image
  returns, even if it is the same one.
- A sign-in proxy in front of this nginx may protect every path, `/assets/`
  included. Installed apps fetch offline Notes files with the proxy's same-origin
  cookie, so static files need no exemption. After its session ends, those downloads
  fail without marking the device ready. Sign in to the proxy again and retry.
  Opening Rainver does not show the proxy's sign-in page once the service worker
  controls the browser: it answers navigations outside `/api/` with the cached shell.
- Nginx accepts any Host name (`server_name _`). `PUBLIC_BASE_URL` sets the
  origin for auth redirects and the gateway's browser write checks. The prod
  template comments it out, so the server falls back to `http://localhost:5173`
  even when Compose publishes port 28400. Set the browser origin explicitly
  in `prod/.env`. Non-loopback origins require HTTPS. Enforce the hostname
  and TLS at the private reverse proxy.
- The dev, test, and production env templates contain deployment inputs only. Backup
  capability/root/database access stay in env; backup schedule/retention and
  content-access-log retention are instance-scoped product settings managed by
  an instance admin in the UI.
- The instance must not be exposed directly to the public internet; TLS termination, rate
  limiting, and general CSRF-token hardening are prerequisites for reconsidering that rule.

## Least-privilege database roles (ADR 0031)

[ADR 0031](../decisions/0031-runtime-database-roles.md). Implemented, not
activated on any instance. Activation needs the operator's explicit
authorization per instance; run on the host with the mode's `--mode`:

1. `ops/scripts/system/backup.sh` (verified backup first).
2. `ops/scripts/db/runtime-roles.sh plan` — read-only role/URL inventory; each
   existing role's `exceeds` lists effective privileges beyond its target.
3. `ops/scripts/db/runtime-roles.sh apply --yes` — owner channel; creates
   `rainver_app`/`rainver_backup` and their grants, stores generated passwords
   in the instance `.env`, sends only SCRAM verifiers. An existing role with
   any `exceeds` finding is refused, never trimmed or reassigned: repair it
   explicitly (or choose new role names) and rerun. Safe with services running.
4. Stop application services (keep PostgreSQL), then
   `runtime-roles.sh activate --yes` — switches `SERVER_DATABASE_URL` and
   `BACKUP_DATABASE_URL`, sets `RAINVER_DB_REQUIRE_RUNTIME_ROLE=1`, keeps the
   owner URLs as `RAINVER_DB_OWNER_*` (never copied into `.server.env`).
5. `ops/scripts/start.sh` and verify health, a Run and a scheduled backup.
6. Rollback: stop services, `runtime-roles.sh rollback --yes`, start. Roles own
   nothing and may stay; removing them (`DROP OWNED BY`, `DROP ROLE`) is a
   separate manual step. No `REASSIGN` is ever needed.

Migrations, plugin install/reconcile and both restore scripts keep the owner
channel; restore re-grants with `migrateCli runtime-roles-reconcile
--if-present`. `migrate up` re-protects the migration journal for an existing
app role. The owner URL and role passwords reach these one-off containers by
inherited variable name, never on the docker argv. Ordinary start never
rewrites an activated URL, and an activated server refuses to start as a role
that has drifted beyond the app target.
The preliminary update check only reads the migration journal, so it works
with the activated read-only journal grant.

## Verification Not Covered By CI

Compose resolves volume sources on the host daemon and reads env files, build contexts
and `--env-file` on the client. No CI test can prove both sides agree, because the suite
has no Docker daemon and faking one would only assert the fake. The check is a
real-machine step on an instance:

```bash
# On the host, from the checkout, against a running instance:
RAINVER_MODE_ROOT="$RAINVER_ROOT/prod" \
docker compose --env-file "$RAINVER_ROOT/prod/.env" -p rainver-prod \
  -f ops/compose/docker-compose.prod.yml exec deployer \
  /repo/ops/scripts/db/migrate.sh --mode prod
```

It passes when the pre-migration dump appears under the host mode root's `db/dumps/`
and the one-shot server container starts with the instance's own `.server.env` — that is,
when the container resolved the same directories the host daemon did.

## Checking the path a remote browser uses

What a remote browser gets also depends on the reverse proxy, VPN or tunnel in
front of this nginx. Rainver works over HTTP/1.1, HTTP/2 and HTTP/3 and does
not require any of them. Measure from the remote machine, with the address the
browser uses; nothing here changes the instance.

```bash
SITE=https://rainver.example.internal
# Negotiated protocol, connection and first-byte times.
curl -sS -o /dev/null -w 'HTTP/%{http_version} connect=%{time_connect}s tls=%{time_appconnect}s first-byte=%{time_starttransfer}s\n' "$SITE/version.json"
# A static file: expect content-encoding, immutable caching and Vary.
ASSET=$(curl -sS "$SITE/" | grep -o '/assets/app-[^"]*\.js' | head -1)
curl -sS -o /dev/null -D - -H 'Accept-Encoding: gzip, br, zstd' "$SITE$ASSET" | grep -iE '^(HTTP|content-encoding|cache-control|vary)'
# A private API answer: expect 401 and no content-encoding.
curl -sS -o /dev/null -D - -H 'Accept-Encoding: gzip, br, zstd' "$SITE/api/v1/me" | grep -iE '^(HTTP|content-encoding)'
# A stream: a comment line must appear within 20 s, not when the request ends.
curl -sSN --max-time 25 -H 'Accept: text/event-stream' "$SITE/web-release/stream"
```

- The browser's own answer is in its developer tools: Network, Protocol column
  (`http/1.1`, `h2`, `h3`). `curl` may negotiate a different one.
- Browsers use HTTP/2 only over HTTPS. Over HTTP/1.1 a browser opens at most six
  connections per origin for all tabs, and each open live stream holds one. All
  tabs of one account together keep at most four: alerts, Project updates, the
  release signal and one reply under way
  ([Product Shell](product-shell.md#connections-shared-by-the-tabs-of-a-browser)).
  If the operator already terminates TLS at the proxy, enabling HTTP/2 there helps
  first loads and removes that limit; this nginx stays on plain HTTP behind it.
- A proxy may compress static files itself. It must not compress `/api/`, the
  host WebSocket or `/web-release/stream`, and must not buffer streams.
- A sign-in proxy answers these requests with its own page. Run them with its
  session cookie or from inside its boundary.

## Web release notification

Production and test serve the frontend image through Nginx. Replacing that
container closes the downstream `/web-release/stream` connections during a
frontend-only release, a full-stack restart, or a rollback. Reconnecting
browsers read `/version.json` from the frontend that accepted the stream. The
signal assumes replacement of the serving frontend, as in Compose. Copying
files into a running frontend's static root does not signal a release.

The frontend image uses the base Nginx image's graceful `SIGQUIT` with
`worker_shutdown_timeout 3s`. In-flight requests can finish within that
window. At the deadline Nginx closes remaining requests, including long
streams and WebSockets. This keeps open streams from consuming Compose's
default ten-second stop window, with the policy carried by the frontend
image itself.

Keep the stream on the same frontend as the HTML and version manifest when
configuring an external reverse proxy. Pass through streaming responses
without buffering or compression and allow more than 20 seconds between
upstream reads. The public stream sends SSE heartbeat comments only. Nginx
drops cookies and authorization on the dedicated frontend path. The server
requires an explicit `Accept: text/event-stream` for admission and allows
128 active release streams per server process across the frontend path and
the API path combined. Excess requests get a retryable 503. A disconnect or
server drain releases the slot and timer. The budget uses no address or
client-supplied identity, so clients sharing a proxy or NAT share the instance
budget without an address-specific quota. The visible tabs of one browser share
one slot and two Nginx connections (downstream and upstream). At saturation the release
watcher still checks the manifest when entering the foreground and backs off
its stream retries. Health probes should use the health route. Ordinary SSE
and requests are outside this release-stream budget.

### Compatibility policy

`apps/web/release.json` is the checked-in release policy. Vite puts
`compatibilityEpoch` in the HTML and both `compatibilityEpoch` and
`minimumCompatibilityEpoch` in the uncached `version.json`. Both are
nonnegative integers, and the served build's epoch must support its own floor.
The build ID identifies a particular build for notification and deferral. A
required update occurs when the running HTML's epoch is below the served floor.

- Introduce the watcher and the epoch fields with both values at zero. The
  initial release needs the server endpoint and the frontend image. Tabs on
  code predating the epoch-aware watcher must load it before they can enforce
  an epoch. A missing pair of fields on an older manifest means floor zero.
- For a breaking change, raise the running epoch and the minimum supported
  epoch explicitly. For example, R2 can move both from 0 to 1. R3 and later
  ordinary releases keep both values at 1 by inheriting the checked-in policy.
  A client still on R1 continues to see the required update. A client on R2
  can defer R3. Keep the policy when cutting a release from another branch.
- A rollback uses the rollback image's manifest floor. It can clear a
  requirement or reduce it for a less restrictive release. A rollback that
  remains on the same policy retains the requirement for older clients.
  Pair the frontend rollback with the server compatibility it advertises.
  Browsers leave the last verified notice in place when the network or
  manifest is invalid. A failed read never creates a requirement.

See [Mobile Client](mobile-client.md) for update behavior and
[Commands](../COMMANDS.md#pwa-lifecycle-browser-checks) for verification.

## Related Files

- `deployer/deployer.py` — privileged sidecar process (socket server + pull loop)
- `deployer/poll.py` — the instance-update pull loop, observation, and stage reporting
- `deployer/protocol.py` — the socket allowlist and, separately, the pull job types
- `deployer/scripts/` — operator/deployer scripts
- `server/src/modules/deployment/` — job authority, admin and internal routes
- `server/src/db/schema/deployment.ts` — the three tables
- `ops/compose/docker-compose.<mode>.yml` — privileged mounts and private socket setting
- `ops/scripts/lib/local-compose.sh` — host-path resolution and the `.env` write guard

## Related Boundaries

- B41, B42, B43, B44, B44A in `BOUNDARIES.md`
