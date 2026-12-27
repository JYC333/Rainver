# Module: Hosts

Runtime recovery links may name `?host=…&section=runtime&runtime=…&installation=…`
in Command Center. The requested copy is highlighted and focused; a missing
copy is reported without choosing another. Navigation never starts login, and
the existing owner/instance-admin gates still control its login actions. Explicit
status refresh in the failed Run UI reads authorized Host reports only; it does
not refresh credentials or launch a probe. Its timestamp makes the cached
observation distinct from a successful new runtime request.

See [decisions/0016-control-plane-execution-hosts.md](../decisions/0016-control-plane-execution-hosts.md)
for the design decision this module implements. Every conversation runtime —
`claude_code`, `codex_cli`, `opencode` — speaks the Agent Client Protocol.
The process is a host daemon, on the built-in host or a paired machine. Current
backend choice is Profile-owned; a selected Profile's authorized provider
binding may be materialized into the Host launch frame, but Hosts do not
select or default that binding. **This document describes the current system.**

Server consumers of managed CLI copy and account continuity read
`hosts/managedCliCopies.ts` and `hosts/managedPlanContinuity.ts` directly.
The Host route registry keeps its own entry in `hosts/index.ts`.
The stopped merge status values used by Agent Attention live in
`hosts/taskMergeStatuses.ts`.

## Purpose

Paired-Host owners can explicitly update an `own` Claude Code or Codex CLI, or
an own Antigravity installation, through
`POST /hosts/:hostId/installations/:runtimeKey/own/update`. The npm-released
CLIs that qualify, and the package naming each one's release, are one list:
`OWN_CLI_UPDATE_PACKAGES` in `packages/protocol/src/hostWire.ts`, read by the
wire frame, the daemon's recipes, the release lookup, the route and the host
card. For those the route has no daemon-version check of its own: every daemon
the control plane accepts (`MIN_HOST_DAEMON_VERSION`) answers `update_own_tool`.
Antigravity is not in that list and takes its own branch: the Host must
advertise capability `antigravity_own_updates` (otherwise 409
`host_update_required`), report an `own` Antigravity installation, and the
registry binary release must be known (described below).
The daemon drains the runtime before replacement and
selects fixed recipes from its own PATH: original-prefix npm globals, Claude
native installs, or Codex standalone installs. Other installation methods are
refused; no sudo, caller-supplied command or provider credential is used.
Updater output is streamed and discarded except for a bounded tail used in a
failure message, so verbose npm output cannot stop an install half way.
For npm copies, download/install runs in a private temporary prefix beside the
original Node prefix. The existing command remains usable during that work.
The staged CLI must pass its version check before promotion; the old package
and entry are retained until the promoted command also passes. A failed install
or timeout leaves the old copy alone, and a failed promotion restores it. A
rollback failure preserves the recovery directory and reports its location.
Native installations still use their original vendor updater.
A completed own CLI update invalidates the affected ACP version probe before
triggering a heartbeat. The Command Center distinguishes a confirmed version
change, an unchanged version, and a result without enough version data.

Built-in Hosts remain managed-only. This updates the user's CLI, not a bundled
ACP adapter or its private CLI. The daemon reads the CLI's `--version` before
and after and returns both on `tool_result` (`from_version`, `to_version`).
An update that changed the version enters runtime change history with both
versions; an updater that found the CLI already current answers
`changed: false` and is not recorded. A daemon that reports no versions is
recorded as before, with unknown versions.
The own-update button appears only when the known vendor CLI version is below
the stable release reported by npm (separate from ACP package versions). Release
lookups use guarded HTTPS with a three-second deadline.
Runtime definitions await the shared lookup on a cold cache, so the first visit
can show the upgrade on the built-in Server too. Cached values return immediately
while refreshing in the background, and failed lookups keep the last good value.
Antigravity uses Google's existing registry binary release on Linux and macOS.
A trusted paired Host advertising Antigravity own updates can replace the
official user-owned `~/.local/bin/agy` in place, within the runtime drain.
The daemon stages the SHA-512 checked release alongside the original, verifies
its version and checks that the original did not change before atomic promotion.
Other Antigravity installation methods retain their original updater.

The local release builder (`ops/scripts/host/build-local-release.sh`) selects
Node 26 from PATH or the installed Host's shared runtime, and uses that selection
for its build subprocesses and packaged runtime. A shell using another Node
major does not require a manual PATH prefix when the Host runtime is installed.

`hosts` is the control-plane registry of ExecutionHosts: the instance's
built-in host (exactly one row, seeded automatically, `owner_user_id` NULL)
and any personal machine a user has paired. It owns pairing, authentication,
and liveness for hosts — it does not execute anything itself and does not know
any host's real filesystem paths.

Both kinds run the **same** daemon (`packages/host-daemon`), in one of two
trust modes chosen at registration (ADR 0016 §2). A paired machine is
`trusted`. It runs natively what may write everywhere it is given. A path-bound
login adds a mount namespace to preserve the installation path. A Run or command
with a read-only workspace or attachment gets a
[restricted namespace](#personal-namespaces) or does not start. The built-in host is `strict`: the
daemon runs inside the `sandbox-runner` container and wraps every Run in its
own rootless bubblewrap namespace.

The dev, test, and prod Compose definitions start the built-in runner with
Docker's init as PID 1. It reaps orphaned subprocesses, including bubblewrap
helpers, before they can accumulate and exhaust the container's PID limit.
An existing runner must be recreated to start with init. Recreating only that
service clears the old PID namespace and keeps its persisted mounts.

## The built-in host

Host runtime install/update controls retain their in-flight request state across
page navigation within the same browser application. Returning to the Host card
restores the spinner; clicking an active upgrade reports that the operation is
already in progress without submitting another request. Completion or failure
clears the state and refreshes the currently mounted card. This is request
tracking plus an authorized `/hosts/:hostId/tool-operations` read of the
server connection registry, polled while the manageable Host card is mounted.
Reloads and other browsers recover pending server requests; duplicate mutations
for the same Host/runtime are refused before dispatch. A server restart, timeout
or Host disconnect clears pending requests; this is not durable daemon process
discovery across those failures.

The instance's own execution host is the `rainver-host` daemon inside
`sandbox-runner`. It is not paired: at startup the server publishes a
registration credential into a directory both containers share
(`<RAINVER_HOME>/cache/builtin-host/registration.json`, mounted read-only at
`/runner/builtin-host`), and the daemon adopts it
(`hosts/builtinRegistration.ts` on the server, `builtinRegistration.ts` on the
daemon). Publishing is idempotent — the file is rewritten only when it is
missing, unreadable, or no longer hashes to the row's `token_hash` — because a
token rotated on every boot would cut the instance off from its own execution
host at each restart. The server keeps only a hash, so a lost file necessarily
means a new token; the daemon re-reads the file on every reconnect and, unlike
a revoked paired host, never disables itself over a rejected token.

The row is `kind = 'server'`, `owner_user_id` NULL, and its status follows
the daemon connection like any other host's. Do not report it permanently
`online`: it has a heartbeat, and a standing online status hides the failure
an operator most needs to see. It cannot be revoked (`revoke` is `kind = 'remote'`-only, and
`/hosts/me/revoke` refuses an ownerless host), and the pairing flow never
lists it — a pairing code always creates a `remote` row.

**Managing it is instance-admin work, dispatching to it is not.** There is one
copy of a runtime per instance and everyone spends it, so installing,
removing, and logging a copy in or out are admin actions:
`resolveOwnedHost(..., { allowBuiltin: true })` marks the routes that reach it
and falls through to `requireInstanceAdmin`. It answers 403 rather than 404
there, unlike a paired host someone does not own, because the built-in host is
on every member's host list already. The routes that stay 404 for it are the
ones that mean nothing here: attaching an existing directory on the machine
(ADR 0016 §4 — its Locations are always managed workspaces under the
instance's workspace root), browsing its directories, its provider-proxy
address (it reaches the proxy in-network), and any Host-level provider
binding/default. When a supported Profile selects `model_provider`, its
Run-scoped binding is carried with that Run; it is not stored as a Host
default.

`BUILTIN_HOST_MAX_CONCURRENT_RUNS` (default 3) is how many Runs it executes at
once, surfaced as `max_concurrent_runs` on `GET /api/v1/hosts` and shown on
its card. bubblewrap has no cgroups, so this and the container's own
`cpus`/`mem_limit` are the only levers, and both are sized per machine rather
than per Run.

## Data model

`server/src/db/schema/hosts.ts` and `server/src/db/schema/machines.ts` model
the physical topology:

- `machines` identifies a physical device. It has no filesystem path or
  runtime capability state.
- `hosts` identifies one execution environment on a Machine. The server has
  exactly one seeded `server` Host; a personal Machine may have multiple
  remote Hosts such as native Windows and WSL.
- `workspace_locations` (in `projectFolders/workspaceLocations.ts`) binds a
  logical Project Folder to one Host. A Folder may have several Locations;
  Location owns path/display metadata, lifecycle status, git observations,
  and persisted `execution_ready`. Exactly one Location may be `active` for
  new work. Explicit activation demotes the former active checkout to `stale`:
  initialized Conversations pinned there may continue, while drafts and new
  attachments see only the new active Location. `archived` is non-executable.

`server/src/db/schema/hosts.ts` — Host fields:

- `kind`: `server` (exactly one row ever, enforced by
  `uq_hosts_single_server`) or `remote`.
- `status`: `pending_pairing` → `offline` → `online` (round-trips on
  connect/disconnect) → `revoked` (terminal).
- `token_hash` doubles as the pairing-code hash before registration and the
  long-lived bearer-token hash afterward — a pairing code **is** a host row
  in `pending_pairing` status; there is no separate pairing-code table.
- `owner_user_id` is NULL only for the server host (`ck_hosts_server_no_owner`
  / `ck_hosts_remote_has_owner`); every remote host has exactly one owner.
- `machine_id` and `environment_kind` are required. Location retains a
  constrained `execution_host_kind` copy of `hosts.kind` for database-level
  remote-root and scope invariants.
- `agent_runtime_profiles.workspace_mode` is `location` for a registered
  Project directory and `managed` for a daemon-created private root. Managed
  profiles carry no Workspace Location; the server stores only Agent and
  container identity.
- `hosts.managed_workspaces_json` is the daemon's bounded heartbeat inventory
  of managed Agent × container directories and archive availability. It never
  contains a filesystem path, and it lists workspaces only — runtime profiles
  are not reported, so nothing outside the daemon enumerates them.

Each ACP installation's heartbeat also records normalized prompt capabilities
under `installations[*].options.prompt_capabilities`: `image`,
`embedded_context`, and `resource_link`. Missing ACP optional variants become
explicit `false` values after a successful initialize; a probe that could not
initialize remains `null` and is treated as unknown by conversation admission.
Conversation image eligibility intersects this runtime report with the selected
provider/model's known image capability when Rainver owns that Provider binding.
For an unbound Host-owned ACP CLI, the runtime's initialize capability is the
authoritative image answer because the model is selected inside the ACP session.

Run completion frames may also carry `time_zone`, the CLI's effective `TZ`
(pinned to the daemon's resolved timezone when absent). The Server uses it only
to interpret a vendor-local quota reset clock; it never assumes its own local
zone. The field is optional so older daemons remain wire-compatible. Invalid
zones remain unknown to the reset parser.

The daemon resolves server-issued live-folder `ResourceLink` ids to registered
Workspace Location paths only after validating the launch's explicit access set;
it never accepts an absolute path from the browser or launch payload. Current
Files & Code attachments are database-backed immutable message resources, so
they do not materialize as Host temporary files and do not enter this path
resolver. Live-folder links use these containment checks: for
the built-in Host, Location paths are relative to the shared instance workspace
root and checked lexically and by canonical `realpath`; a paired Host uses only
its registered local path map. A native Run is given the canonical path. In a
namespace, a link into the Run's own Location or an attachment is given as the
same file below the path that is mounted there, because its canonical path need
not exist in it; this maps a path that passed those checks and mounts nothing
more. A Run in a worktree (a Task's, an execution workspace, a merge's
resolution, a review) is given the file in that worktree, never the one in the
checkout it was made from. For a review that holds for every Location of the
repository under review ([below](#review-inputs)).

Managed workspaces are daemon-owned directories, not Workspace Locations. A
launch names an Agent and either a Conversation id (a Room conversation, a
direct conversation placed in a Project, or one outside a Project that may
read sensitive data, [ADR 0030](../decisions/0030-plugin-agent-data-access.md#vendor-session-isolation-and-reset-fencing)) or the direct owner's user id (any other
direct chat outside a Project); the daemon derives the directory under its
private config root. The server can
request archive/restore actions and records a pending archive when the daemon
is offline, but it never receives or stores the derived path.

Conversation launches carry a Run-start Git snapshot (`branch`, commit, dirty
state, readiness, and source/location identity) in the immutable Run contract.
For a registered Location the snapshot comes from the current Location row;
for a managed workspace it records the managed-workspace source and readiness.
The Conversation execution context stores the baseline used to admit the next
turn. A changed branch, commit, or readiness blocks direct and Room sends until
the user explicitly refreshes that baseline. This is an admission/read-model
control only: neither the browser nor the Host protocol gains branch switching,
commit, push, or deployment authority.

## Server-host guard (ADR 0016 B62)

`assertServerHostLocation()` (`server/src/modules/projectFolders/workspaceLocations.ts`)
throws before any server-host local-filesystem operation runs against a Location whose
`execution_host_kind` is not `server`. It gates server-host `PgRunSandboxManager.prepareRunWorkspace`
(`server/src/modules/projectFolders/sandbox.ts`), code-patch proposal apply
(`server/src/modules/projectFolders/codePatch.ts`), and code-patch rollback
(`server/src/modules/proposals/applyService.ts`) — every code path capable of
touching disk. The guards sit on the disk access. Do not rely on the call
graph to keep a non-server Location off those paths.

## REST surface (`server/src/modules/hosts/routes.ts`)

User-session authenticated (`getCurrentUser`/`sessionTokenFromRequest`,
matching `spaces` routes — hosts are user-scoped, not Space-scoped):

- `POST /api/v1/hosts/pairing-codes` — `{ name }` → `{ host_id, pairing_code, expires_at }` (13-character Crockford base32, 10 min TTL).
- `GET /api/v1/hosts` — the server host plus every remote host the caller owns.
- `GET /api/v1/hosts/execution-targets?project_id=` — the caller's online
  remote hosts and ACP installations, plus the built-in host, which is listed
  whether or not it is online. Without `project_id`, hosts have no
  registered Locations; with it, only Locations in that readable Project are
  returned. Every target advertises the managed-workspace choice. This is the
  canonical Host/CLI/Workspace candidate projection for both Project Settings
  and Conversation first-Run setup; neither surface derives a separate list
  from Agent runtime profiles. Conversation preflight resolves each target
  against the Host's current capability report: native login or a successful
  ACP session admits the installation, including anonymous model choices.
  Each target carries `host_kind` (`server` | `remote`,
  `HostExecutionTargetSchema` in `packages/protocol/src/hosts.ts`), and that
  field — never a label — is the lifecycle authority the composer and the
  execution-target picker branch on. `host_name` for the built-in host is the
  product string **"Server Runtime"**, substituted in
  `projectFolders/workspaceLocations.ts`; it is presentation and must not be
  parsed back into authority. Each installation also carries `runtime_version`
  (the version the runtime itself reported, when it differs from the copy's),
  `logged_in`, `login_unshareable` and `native_model_count`, so the picker, the
  Agent form and the Space default describe one copy in the same words.
- `GET /api/v1/hosts/runtime-definitions` — the static ACP runtime catalog the
  frontend reads instead of re-deriving eligibility. Per runtime:
  `runtime_key`, `display_name`, launch `command`, `capability_probe`,
  `remote_eligible`, `registry_id`, `latest_managed_version`,
  `latest_own_version` (memory-only, see Purpose),
  `server_supported_version`, `reports_managed_cli_version`, `provider_api`
  (`claude_compatible`, `openai_compatible`, or `vendor` — OpenCode, which
  follows each Provider's vendor protocol; the composer's Provider picker then
  requires the URL that protocol needs),
  and the two backend-mode flags `supports_runtime_native` /
  `supports_model_provider`, read from the same `AgentRuntimeDefinition` that
  Profile admission enforces so the composer cannot offer a mode the server
  answers with 422. There is no `provider_binding` field on this endpoint.
- `POST /api/v1/hosts/:hostId/browse-directories` — `{ path? }`, owner only;
  the daemon lists that directory and the server forwards the answer
  (`{ path, parent, dirs, truncated }`) without opening a path itself. 409 when
  the Host is offline, disconnects before answering (`code: host_disconnected`)
  or does not answer.
- `POST /api/v1/hosts/:hostId/workspaces` — `{ project_id, path, name }`, owner
  only, requires Project write access: the `host.workspace.register` Host
  command (see "Host commands"); its result `{ workspace_id, display_path }`
  is read from the command status, and the private `path` is dropped from the
  intent once it settles.
- `GET /api/v1/hosts/:hostId/tool-operations`,
  `POST /api/v1/hosts/:hostId/installations/:runtimeKey` (install),
  `.../:runtimeKey/own/update`, `.../:runtimeKey/rollback` and
  `DELETE .../:runtimeKey/:installation` (uninstall a `managed:` copy only) —
  the owner's installation actions, each a Host command (see "Host commands"
  and "Installations" below). `tool-operations` lists both the frames on the
  socket now and the committed commands still waiting for their Job.
  `GET /api/v1/hosts/runtime-changes` lists the recorded install, rollback and
  removal changes newest first.
- `GET /api/v1/hosts/:hostId/runtime-provisioning/opencode` and `.../retry` —
  the built-in host's OpenCode provisioning state; `retry` is the transactional
  `host.runtime.provisioning.retry` (instance admin, the requeue commits in the
  core transaction and the scheduler's provisioner picks it up).
- `GET /api/v1/hosts/:hostId/usage` (cached quota) and
  `POST .../installations/:runtimeKey/:installation/usage` (probe one reported
  copy now, the `host.runtime.usage.refresh` Host command); see "Subscription
  quota" under "Installations" below.
- `POST …/installations/:runtimeKey/:installation/accounts` `{ label }`,
  `PATCH …/:installation/account` `{ label?, disabled? }` and
  `DELETE …/:installation/account` — add, change and remove an
  [added account](#several-accounts-for-one-copy) (202 Host command receipts).
- `.../installations/:runtimeKey/:installation/login/stream`, `/login/input`
  and `/login/callback` — the interactive login; see "Installations" below.
  Loss or replacement of the Host connection ends ordinary tool account
  setup and login streams. It also ends active interactive login
  streams and closes their terminal login processes. Agent Auth retains its detached grace period.
- `PUT /api/v1/hosts/:hostId/provider-proxy-url` — `{ base_url }`, owner
  only (`host.provider_proxy.set`, transactional); sets or clears
  (`null`/empty) the Host's `provider_proxy_base_url` override, which must be
  an absolute http(s) URL.
- `POST /api/v1/hosts/:hostId/revoke` — `host.revoke`, owner only, terminal;
  Command Center shows the revoked status as soon as the server confirms it,
  even if the list refresh fails. The committed status is the revocation and a revoked host's
  token stops authenticating. A transport replay of the owner's revoke answers
  its original receipt; a new revoke of a revoked Host is the hidden 404. Also closes the host's live WebSocket connection
  immediately if it has one (`HostConnectionRegistry.closeConnection`) — so
  revoke cuts off an already-connected daemon right away, not just its next
  reconnect attempt. A hello that authenticated just before the revoke and
  reaches `registerConnection` after it is refused and closed the same way
  (`forgetRevokedHost`), so the host never shows online again. These
  process-local cut-offs run after commit and are not the obligation: a
  connection this process missed is closed at its next heartbeat, which finds
  the row revoked (`recordHeartbeat` returns false).

### Host commands (`hosts/hostCommands.ts`, `hostCommandWorker.ts`, daemon `src/hostCommandJournal.ts`)

The daemon binds a command ID to its fingerprint while the command is running
and after the receipt is durable. A different fingerprint is refused in both cases.

Every person's command about a Host, its Locations or its imported history is
one operation-core operation (P5 Host block; `packages/protocol/src/hostOperations.ts`).
Commands with a Host effect — `host.workspace.register`, `host.runtime.install`
/ `.uninstall` / `.own_update` / `.managed_update` / `.rollback` /
`.usage.refresh` / `.account.add` / `.account.update` / `.account.remove`,
`host.ordinary_tool.install` / `.register` / `.remove` /
`.account.logout`, `agent.host_state.reset` and `host.location.ambient.sync` —
never reach the Host from their transaction. The transaction locks the Host
(share lock; `revoke` takes the row) and rechecks the same authority the
legacy route had — paired-Host owner, instance admin for the built-in Host,
Project write, Agent owner, the caller's own account key — freezes every
parameter the Host frame needs, and commits one `host_command_intents` row
plus its `host_command` Job, answering 202 with a receipt `{ id, space_id,
host_id, kind, job_id, status: 'pending' }`.

Admission allows at most one active command (`pending` or `dispatched`) per
Host, command `kind` and operation-specific scope. The scope is the workspace
path, runtime, runtime + installation for usage refresh, ordinary tool,
user + tool for account logout, Agent for reset, or Location + runtime +
installation for history import. This rule does not determine daemon execution
order or parallelism.

A new command matching an active one returns HTTP 409 with
`error.code = operation_conflict` and `error.metadata.code = host_command_busy`.
The admission check includes `error.metadata.command_id` only for the active
command's issuer. A concurrent insert rejected by `uq_host_command_active_scope`
omits it even for that issuer. Separately, replaying the same request with the
same `Idempotency-Key` returns the original receipt only to someone who may
still read the command.

The worker (`executeHostCommand`) holds the intent's session advisory lock and
its Job lease. Before any frame leaves it rechecks the actor, the authority
and the policy audit in a short transaction and commits `dispatched_at` /
`journaled` / `sends`; the outcome is recorded in a second short transaction
that rechecks authority again before any result is released. A Host reporting
`host_command_receipts` gets the `host_command` frame: the daemon writes the
command `in_progress` durably (`writeJsonDurable`) before the effect and
`done` with its own result frame before answering, so a repeat of the same
`command_id` replays the receipt. It answers `completed` only for a receipt
that is durably `done`: the final write is retried, and a replayed `done`
receipt is fsynced again first (`syncExistingDurable`), because an earlier
write may have renamed it into place and then failed its directory sync. If
the write still fails, the process keeps the outcome in memory and answers
`unrecorded` (no result, never proof); a repeat in that process records it
and then answers `completed` without running the effect again, and a
restarted process finds the receipt `in_progress` (interrupted, or a reset
finished by running it again while the fence still holds). The worker repeats a sent command with an
identical frame (same id and fingerprint) after a lost answer, a timeout or a
disconnect until the receipt arrives. An older Host gets the bare frame at
most once.

The journal also carries the `command_run` of an automatic merge's checks
(`verification_command_receipts`), sent by the verification executor rather
than this worker and without a `host_commands` row. Its receipt holds command
output, so the Host removes it after 24 hours
([Interrupted commands](../architecture/VERIFICATION_ENGINE.md#interrupted-commands)).

| Situation | Status |
|---|---|
| Never sent (offline, socket refused synchronously) | `pending`, retried; a first send that never left clears its marker |
| Still unsent 10 minutes after admission, checked in the dispatch transaction before the first send whether or not the Host is online now | `failed` (`host_offline` when offline, `host_command_expired` when online, e.g. a Job backlog), no frame sent; a command already sent is never settled by this expiry, it keeps repeating its identical frame |
| Bare (unjournaled) send whose Host disconnected before answering | the registry answers `host_disconnected` (sent, outcome unknown), never `host_offline` → `needs_attention`, never resent |
| Journal `refused` on a repeat of a command already sent | `needs_attention` (an earlier copy may have acted); on a first send `failed` |
| Answered `ok` and still authorized | `succeeded`, kind result released by the status read |
| Answered not ok / journal `refused` (could not record, nothing ran) | `failed` |
| Journal `interrupted` (an earlier daemon process started it and stopped) or `mismatch` | `needs_attention` |
| Journal `unrecorded` (this daemon process ran it, its `done` receipt is not durable yet) | still `dispatched`, no receipt recorded, no result; the identical frame is repeated (a reset's fence holds); a reconcile reads it as "waiting" |
| Unjournaled send without an answer, or a dispatch marker without a known send | `needs_attention` (`host_command_outcome_unknown`), never resent |
| Authority lost before send / after send | `failed` / `needs_attention` (`host_command_authority_withdrawn`), result withheld |
| Job cancelled or exhausted before send / after send | `failed` / `needs_attention` (`host_command_job_*`) |
| Journaled and unanswered for 24 h | `needs_attention` (`host_command_unconfirmed`) |
| History import (`ambient_sync`, server-side `run`) | by its report: no error → `succeeded`; nothing committed and the Host offline or lost → repeated (the import reconciles by vendor identity); nothing committed and a definite error → `failed` (`ambient_sync_failed`); sessions written or marked gone and then an error → `needs_attention` (`ambient_sync_partial`), including a written session whose replay the Host read only in part (`load_state: partial`, counted in `partial_sessions`; the daemon's `ambient_import_result` stays `ok`, so the session frame is the evidence). The failed and partial outcomes keep the real report as their released result and are not repeated by the Job |
| Reset whose earlier reset of the same Agent/Host is owed a receipt and the Host answers it without one | `failed` (`host_reset_unreconciled`), its own frame never sent |

A managed ACP installation whose receipt was interrupted can be confirmed if
its current manifest belongs to that exact command and the installed version
passes a fresh ACP health check. The daemon writes a durable completed receipt
without running the install again. An unproven install remains interrupted.

Only a profile reset is repeated by the daemon after an interruption (it moves
only what is still there). `agent.host_state.reset` requires the receipt
capability (`host_update_required` otherwise), refuses while a dispatch holds
or a Run is in flight on the Agent's threads, retires the vendor sessions in
its transaction, and keeps every launch of that Agent on that Host behind
`agentHostResetFence` while a reset is active or a sent one is unproven. A sent
reset that ended `needs_attention` (lost answer, cancelled or exhausted Job,
24 h unconfirmed) is released only by **its own** Host receipt
(`effect_json.receipt = { at, by, replayed }`): read by its own delivery, or by
the next reset of the same Agent on the same Host, whose worker first
re-delivers every such earlier reset under that reset's exact `command_id` and
fingerprint before sending itself (`reconcileEarlierResets`). The daemon's
journal replays the receipt, finishes an in-progress one, or runs one that never
arrived; from then on a late copy only replays. A later reset that fails —
never sent, refused, or answered after archiving only part of the profiles —
proves nothing and releases nothing; no generation is bumped in its place. If
the Host is offline or does not answer, the new reset stays unsent and waits; if
it answers without a receipt (mismatch, refused journal), the new reset fails
`host_reset_unreconciled` and the fence stays. An unjournaled `agent_profiles_reset`
is an identity-less archive the legacy drain covers and is refused once the
Host has closed them. `needs_attention` is never success: the person checks the
Host before repeating.

`GET /api/v1/hosts/:hostId/commands/:commandId` (`private, no-store`) is the
only release of an outcome: the issuer, in the same Space, still an active
member, while they hold **today** the authority the command's kind needs
(`authorizeHostCommandResource`, shared with the worker's dispatch and settle
checks): the Host (owner, or instance admin for the built-in Host where the
kind applies to it; the caller's own usable Host for an account logout), plus
the Agent for a reset, Project write for a Location registration, and the
Location on that Host with its Project's write for a history import. A
revoked Host, a lost Agent, Project write or Location hides it as 404 in every
settled state, and the core's receipt replay (`authorizeResult`) checks the
same thing. The check reads only ids a settled row keeps (`agent_id`,
`project_id`, `location_id`, `operation.tool_id`), never a redacted path. It also settles a
command whose Job can no longer run. A settled intent keeps no Host-private
path (`path`, `operation.path`) and no frozen `egress_transport` (a proxy URL
may carry credentials): every terminal write applies `REDACTED_FROZEN`
(`hostCommands.ts`) — the worker's settle and record steps and
`settleStaleHostCommand` for a cancelled or exhausted Job — and keeps only the
ids the read authority needs. The browser submits one keyed command and polls
only this read (`apps/web/src/api/client.ts` `hostCommand`). A Host coming
online wakes its waiting commands (`wakeHostCommandsForHost`); the Job, not
the wake, is the owner.

Transactional Host commands with no Host effect: `host.runtime.provisioning.retry`,
`host.provider_proxy.set`, `host.revoke`, and the Location/history commands
`host.location.ambient.policy.set` / `.dismiss`, `imported_session.visibility.set`
and `imported_session.delete` (`importedSessions/operations.ts`). Exempt (exact
pairs in `server/test/operationRoutes.test.ts`): pairing-code issuance (a
user's one-time credential, never stored for replay), daemon registration and
the `/hosts/me/*` bearer-token protocol, and the interactive relays
(`browse-directories`, login `input`/`callback`, ordinary account `verify`
and session `cancel`) whose payload or answer is never persisted.

Unauthenticated (the pairing code itself is the one-time credential):

- `POST /api/v1/hosts/register` — `{ pairing_code }` plus the full `HostHelloInfoSchema` the daemon later sends over the socket (`platform`, `arch`, `daemon_version`, `environment_kind`, `capabilities_json`, `workspace_reports`, `managed_workspaces`, `ambient_sessions`, all required; 422 `Malformed host info` otherwise) → 201 `{ host_id, token, name }`. Failed and successful attempts from one *source* are rate-limited (10 / 10 minutes), persisted under the instance cache so a restart does not hand a caller who has just spent their quota a fresh one. The snapshot is written when a bucket fills and otherwise at most every 30s, so a restart can lose the most recent attempts of a bucket that is not yet full — the window is a floor, not an exact replay. The source is the caller's address for IPv4 and its **/64** for IPv6 (`rateLimitKey`), because a /64 is the smallest block an ISP hands out and counting whole v6 addresses gave one caller the full quota once per address; an IPv4-mapped `::ffff:` spelling, which is how a proxy writes a v4 caller into `X-Forwarded-For`, is keyed as the v4 address it is rather than sharing one bucket with every other mapped caller. The window map is bounded (10 000 sources, least-recently-touched evicted) so an unauthenticated caller cannot grow it without limit, and the snapshot is written asynchronously — a synchronous write per attempt was itself a way to stall the event loop from this unauthenticated path.

Host-bearer-token authenticated (`Authorization: Bearer <token>`, never a
user session — the daemon has no session to present):

- `POST /api/v1/hosts/me/revoke` — terminally revokes the calling Host's own
  token. This is the server half of `rainver-host unregister`; the token has
  no authority over another Host.
- `POST /api/v1/hosts/me/workspaces` — `{ project_id, name, display_path? }`,
  requires the host owner to be an active member of the Project's Space and
  to hold Project write access there
  (`PgProjectFolderRepository.createRemoteWorkspace`; the token names no
  request Space, so the membership check stands in for it); creates a logical
  Folder plus a remote Location whose server `root_path` is NULL.
- `GET /api/v1/hosts/me/workspaces` — every Location registered under this
  Host.
- `DELETE /api/v1/hosts/me/workspaces/:folderId` — the retained parameter
  name carries a **Location id**. Removes only that remote Host's Location,
  never its logical Folder or other Locations. Restrictive references refuse
  removal; no consumer is deleted to make it fit. Never touches daemon disk.

These two workspace writes are strict keyed core commands
`host.workspace.create` / `host.workspace.remove`, not bearer-transport
exemptions. Both return typed operation envelopes (create 201, remove 200).
The adapter authenticates the bearer and binds an unforgeable process-local
actor proof to the current Host/token/owner. Core pins Project → active owner
and membership → current Host → Folder → Location before changing state;
current Project writer authority and active Project/Folder are required on
first use and receipt replay. A deleted Location can be located for replay
only through that exact Host/owner/key receipt, whose retained Project/Folder
still must authorize output. The daemon sends a key and parses the strict
receipt; it does not automatically resubmit refused writes.

- `POST /api/v1/hosts/me/runs/:runId/diff` / `.../outputs` — daemon uploads a
  completed run's git diff and `RAINVER_OUTPUT_DIR` contents as read-only
  artifacts (never fed into code-patch proposal apply). Both bodies carry the
  `launch_id` of the attempt they belong to, and the control plane accepts an
  upload only for a Run bound to this host **and** against the attempt whose
  `run_attempts.launch_id` matches, while that attempt is still the Run's
  current one and still open (`queued`/`running`/`cancelling`, or parked live
  in `waiting_for_dependency`/`waiting_for_review` without having ended: a
  parked turn's process exits and delivers after the park, and a resume
  relaunches under a new nonce only after that launch's exit is confirmed,
  which supersedes it). A supervisor review is not a live park: it holds an
  attempt that already failed, degraded or was orphaned, keeps its `ended_at`
  and records `held_from_status`, and that launch's uploads stay
  `attempt_ended`. The check and
  the artifact write happen in one transaction with the Run row and then the
  attempt row locked — the order finalization, the dependency park, a resume
  and a supervisor hold take them in, so none of them can deadlock against an
  upload — and finalization and a late upload serialize: an upload from a superseded
  attempt answers 409 `attempt_superseded`, one for an attempt that already
  ended answers 409 `attempt_ended`, and neither writes anything. A repeated
  upload of the same delivery (the daemon retrying a lost acknowledgement)
  answers with the artifact ids it already made and rewrites nothing — unique
  partial indexes on `(run_id, metadata_json->>'launch_id'[, title])` back
  that for `remote_diff` and `remote_output`. An output row is found by the
  uploader's own metadata (`source_filename` and `launch_id`,
  `hosts/runOutputDelivery.ts`), never by `artifact_type`: a Run's artifact
  declaration retypes a delivered file, and the replay check and the
  `/__run_output__/` preview must still find it. The unique index
  `uq_artifacts_host_output_source` on `(run_id, launch_id, source_filename)`
  holds whatever type the row now has, so neither a replay nor an older
  instance that still looks only at `remote_output` can insert a second copy
  or link it to a Task twice (migration 0034 moved the source key of any
  earlier duplicate to `replayed_source_filename`, deleting nothing).
  In the output receipt (`HostRunOutputsReceipt`),
  `persisted` names every file kept for the launch (on a replay, what the first
  delivery kept) and `skipped` the refused ones. Each first output delivery also writes
  `output_json.output_delivery` `{launch_id, files, skipped, delivered_at}`
  (kept through finalization), which the preview uses to say why a name has
  no file. The launch nonce is written on
  the attempt by `PgRunRepository.bindAttemptLaunch` before the launch frame
  is sent (`remoteHostCliAdapter.ts`).
  Size-capped server-side (`MAX_DIFF_BYTES`, `MAX_OUTPUT_FILE_BYTES`,
  `MAX_OUTPUT_FILES` in `repository.ts`) regardless of what the daemon sends.
  <a id="diff-receipts"></a>The diff body (`HostRunDiffUploadSchema`) carries
  `launch_id`, nullable `diff` and [optional Git observations](#review-diffs).
  After validating the attempt, `recordDiffArtifact` first checks for an existing
  `remote_diff` for that launch and returns its receipt if found. Otherwise
  it records any supplied `git_after` in `output_json.workspace_after`,
  which survives finalization.
  On a first valid upload, `required_sandbox_level = 'read_only'` or
  `contract_snapshot_json.workspace_access = 'read'` triggers the review path
  even for a null diff. The server merges the starting HEAD, branch and tree
  (null where missing) into `output_json.review_basis`. It sets
  `changed_during_review` to null for a null diff, false for empty or
  whitespace-only text and true otherwise. The `HostRunDiffReceipt` returns
  `diff_state: "review_basis"` with null artifact ID and digest. No `remote_diff`
  is created. For other Runs the state is `absent` for null, otherwise `stored`
  or `truncated`.

User-session authenticated dispatch is owned by the Tasks module, not this
Host registry:

- `POST /api/v1/tasks/:taskId/runs` dispatches an existing coding Task and
  accepts `workspace_location_id`; without one it uses the Folder's sole
  active, execution-ready Location.

It enforces Project write access, Location/Folder/Space scope, execution
readiness, remote Host ownership, implemented ACP adapter and host capability
checks, then creates one Run and enqueues the durable agent job.

Dispatch creates its Run synchronously. What it stamps differs (the thread,
the adapter, the installation, and the vendor session to resume), not when
the Run comes into being. The Run takes `body.agent_id`, else the Task's `assigned_agent_id`.
A Task with neither returns 422.

Cancelling a Run goes through `PATCH /api/v1/runs/:runId/stop`.

Conversation Host/Primary controls live in the shared composer’s **Conversation
settings → Runtime environment** tab, alongside attachment permissions and baseline
recovery. Once initialized they are fixed, with explicit reconnect/new-conversation
guidance. Adding participants reuses that environment and retained Host threads;
this UI does not migrate threads across Hosts or rewrite running snapshots.

### Profile-owned backend selection and Host launch

Hosts have no ModelProvider defaults, host×runtime binding table, or
`runtime-provider-bindings` API. `AgentRuntimeProfile` is the only Agent
backend authority: it pins `runtime_key`, `backend_mode`, and, when the
selected runtime supports it, a ModelProvider granted to the Space and explicit model.
Routing validates that Profile against the Agent Run's Space and the provider
grant before the immutable Run snapshot is dispatched. A Host cannot choose a
different provider or fall back to a Host-wide default.

For a supported Profile binding, the Server authorizes credential spend and
creates a short-lived, Run-scoped proxy lease. The optional `provider_binding`
launch frame contains only the proxy address, lease token, model and
Profile-scoped configuration files; the upstream API key remains inside the
Server/provider boundary. The Host daemon writes the supplied bytes into the
Run's isolated runtime profile and starts ACP. Native mode instead links the
runtime to its owner-controlled Host login without copying credential bytes.
Switching backend mode changes the runtime profile key so a session created
under one backend is not resumed under another.

The proxy address is resolved in this order (`hostProviderProxyBaseUrl` in
`runs/hostProviderProxyAddress.ts`): the Host's owner-set
`provider_proxy_base_url` override, then the in-network listener for the
built-in host, then `PROVIDER_PROXY_EXTERNAL_BASE_URL` for a paired Host, then
that Host's control-plane address with `PROVIDER_PROXY_PORT` when the address
is `http:` and the port is fixed, then the same control-plane origin plus
`/api/v1/provider-proxy` when the origin is `http:` or `https:` and has no
extra path. The same-origin path is the API the paired host already uses; the
lease token authenticates it. That entry forwards only model-protocol request
headers (content type, accept, user agent, and the Anthropic or OpenAI version
headers). It does not forward Cookie, Rainver, or reverse-proxy headers.
Responses copy content type, request id, and rate-limit headers, then set
`Cache-Control: no-store` and `X-Accel-Buffering: no` so a stream is not cached
or buffered on the shared origin. Upstream `Set-Cookie` and `X-Accel-*` are
not written back. A failed fetch returns `502` `provider_proxy_failed` with no
upstream detail; a stream that fails after headers are sent is destroyed.
Rainver does not guess a port, does not relabel
the plaintext listener as HTTPS, and does not derive an address from a
daemon-reported URL or an untrusted request header. A control-plane URL with a
non-root path yields no address. Preflight and the Command Center then block
with `provider_proxy_unreachable` and the same guidance a dispatch refusal
gives. `PROVIDER_PROXY_PORT` remains a deployment setting for the plaintext
listener. Host revocation removes its active leases;
terminal Runs revoke their Run lease. See
[`AGENT_RUNTIME_AUTHORITY.md`](../architecture/AGENT_RUNTIME_AUTHORITY.md)
and [`CREDENTIAL_STORAGE.md`](../architecture/CREDENTIAL_STORAGE.md) for the
Profile and credential boundaries.

### The runtime profile: one per Agent × container

An explicit CLI or installation edit to the Profile already bound to a
Conversation is adopted at the next authorized admission/reinitialization,
provided its Host and Primary Workspace remain the same, the new installation
is usable, and **who pays does not silently change**. Another installation of
the same CLI keeps the Conversation's frozen backend snapshot (`runtime_native`
or `model_provider` + Provider/model) untouched; changing both CLI type and
backend refuses automatic adoption in both preflight and send until a person
confirms the switch. Every started Conversation — Room, delegated, and direct
chat alike — keeps its frozen backend when the Agent's Profile is edited until
an authorized person explicitly confirms the switch (`adopt_backend` on
`conversation.session_config.save`, surfaced as `backend_change` on
`GET /api/v1/agents/:agentId/conversation-backends`, never callable by an
Agent). `conversationRuntimeBindings.ts` reuses the Conversation lock, shared
`executionRuntimeAvailability.ts`, canonical Profile snapshot writer and thread
allocator. A confirmed switch checks that the Profile still matches the shown
backend, that the caller may use any bound Provider in that Space, and that no
Run is active; it resets or replaces the idle thread so no old vendor session
is resumed, clears the old backend's model choice (or all vendor-specific
selections on a CLI type change) while preserving non-model options, files and
history, and records a single execution system event. Historical Runs, old
thread evidence, worktrees/files and conversation history remain intact.
Busy claims/active Runs defer or refuse the switch; a late old outcome cannot
populate the replacement thread. Read-only preflight uses the current bound
Profile's choice (or the frozen backend when a CLI change awaits confirmation)
and hides incompatible old occupancy, while ordinary managed upgrades/rollback
keep their existing shared-HOME continuity. Unchanged Profile configuration
snapshots and unrelated Profile defaults do not cause a runtime switch.
Ordinary Conversation readers exclude delegated threads.

Room-authorized reuse of a retained-Project Agent keeps this same Conversation
boundary: B starts its own managed cwd and Agent × Conversation CLI profile,
never A's direct or Room thread. B resumes only B's vendor session. Restoring
an archived specialist resolves only archives in that same target Room; no
original-Project archive is imported. Source content isolation is enforced by
Room admission and Runtime Context before this Host dispatch (see Agents).

`profile_key` is
`agents/<agent_id>/<container_kind>/<container_id>/<runtime_key>/<backend>`,
and the profile lives at
`agents/<agent_id>/profiles/<container_kind>/<container_id>/<runtime_key>/<backend>`
under the daemon's config directory — beside the Agent's managed workspaces,
not inside them. `<backend>` is `ambient` for the machine's own login, and for a
ModelProvider `<provider_id>.isolated` (a launch on the model-only channel) or
`<provider_id>.network` (a launch with network): the two channels never share
CLI state, and neither uses the earlier channel-less `<provider_id>` directory
both may have written ([ADR 0030](../decisions/0030-plugin-agent-data-access.md#vendor-session-isolation-and-reset-fencing), `runtimeProfileKey`; a pointer recorded
there replays fresh at admission, and a launch with network resumes a session
only when its launch record names that launch's own directory. The resume is
checked again under the thread row's lock when the launch is bound). The container is the **Conversation** for a Room turn and for a
direct chat placed in a Project (its Session — so one Agent's chats in two
Projects never share a profile), the **owner** for any other direct chat, and
the **WorkspaceLocation** for everything else
(a Task thread, an Automation, a Plan or Workflow node, an evolution run whose
Folder prefers a remote Location — none of which has a conversation to be the
boundary of). A Location thread's vendor session therefore lives in the
profile of the Agent whose Run last used it, while the thread itself carries
no Agent (`ck_host_threads_owner`). Task admission reads the latest Run's
Agent beside its status: when the Agent dispatched now is a different one, the
session is retired at admission (inline in `tasks/repository.ts`, which calls the
thread repository's `resetLocationSession`; recorded in
`retired_vendor_session_ids`) and the Run starts a fresh session
in its own profile, rather than resuming into another Agent's profile and
resetting mid-turn with "no such conversation". Switching a Task's Agent is
thus a fresh session, by design.
`resolveRuntimeProfileScope` reads the container from `host_threads`, not from
the launch workspace: a Conversation pinned to a registered Location has
`workspace.kind = "location"` while still being a Conversation, and keying off
the workspace would put two Rooms back into one directory.

**Every host-bound Agent run carries a profile**, including a run with no
ModelProvider binding — the frame then has empty `files`, empty `env`, and only
`profile_env` plus `login_link`, and the provider segment is the literal
`ambient`. The profile key is Agent × container, not
`<adapter_type>/<provider_id>` ([ADR 0003](../decisions/0003-memory-proposal-flow.md) §6).
Keying by adapter and provider, or launching an unbound run on the machine's
own `~/.claude` or `~/.codex`, shares one login, one session store, and one
pile of vendor auto-memory across Agents and Rooms. The CLI's own working memory
is still delegated scratch that Rainver never reads, syncs or promotes; what
keeps it from crossing a boundary is this key.

Never per-run, in either shape. A CLI keeps its conversation state inside the
profile, so a profile deleted when its run exits takes with it the session the
next turn is about to resume: every turn after the first then fails with the
runtime reporting no such conversation, and the thread is reset. Keeping one
per Agent × container × adapter × backend keeps a conversation resumable for as
long as its backend does not change, and makes changing the backend start a
fresh session rather than resume one whose context another vendor's model
produced. The daemon validates every segment before building a path from it —
it runs unsandboxed on a machine the user owns.

Two consequences of a profile that outlives its run: a written config keeps
that run's lease token after the lease is revoked (a dead credential in a 0700
directory; the provider's real key is never there), and two concurrent runs of
the same Agent in the same container on the same backend share the directory,
so one can end up using a sibling run's lease — same upstream, but usage
attributes to the sibling.

**All three runtimes need a profile**, and all three keep conversation state
inside one: Claude Code under `CLAUDE_CONFIG_DIR`, Codex under
`CODEX_HOME/sessions/YYYY/MM/DD`, OpenCode under `HOME/.local/share/opencode`
— for a **bound** run reached through `HOME`, since `XDG_DATA_HOME` is not on
B67's allowlist and there would be nothing to point; an unbound run points the
XDG roots instead and keeps the machine's `HOME` (below).
Each profile's state-root variables are the adapter's declared
`credentials.state.env`, set so that the `home_subdir` the same boundary names
resolves inside it. Nothing brokers a profile from the control
plane on either host kind (ADR 0016), so environment injection alone would
leave the machine's own `~/.claude` or `~/.codex` in play.

[Run launch](../../packages/host-daemon/src/execution.ts) uses `credential_source`
to select a binding’s **base environment**. A binding relocates state if it has
any `profile_env` entries, files or a non-null `login_link`. Only then does
the daemon materialize a profile and its binding environment.

- `provider_lease` always uses the `filterAmbientEnv` allowlist (B67).
  The control plane selects the backend via the proxy and lease. The CLI
  gets no upstream key or Host login link, and a strict namespace does not
  mount the installation's login HOME: only a frame with a `login_link` does.
- `host_login` with relocated state uses `clearStateRootEnv`. It strips the
  runtime's vendor prefixes plus `XDG_{DATA,CONFIG,STATE,CACHE}_HOME`.
  The daemon removes the adapter's `HOME` override. Native launches can keep
  the owner's `HOME`, proxies and `XDG_RUNTIME_DIR`. A declared login uses the
  installation's credential directory selector, file link or read-only file mounts.
- Non-relocating `host_login` and frames without `provider_binding` use
  [`clearVendorCredentialEnv`](../../packages/host-daemon/src/providerBinding.ts)
  for the base, preserving `HOME` and XDG roots subject to adapter overrides.

The two vendor filters strip prefixes case-insensitively to prevent accidental
API billing. Claude Code drops `ANTHROPIC_*` and `CLAUDE_*`, keeping `GOOGLE_*`
for gcloud. Codex drops `OPENAI_*` and `CODEX_*`. Gemini drops `GEMINI_*` and
`GOOGLE_*`. Antigravity also drops `AGY_*`, `ANTIGRAVITY_*` and
`RAINVER_ANTIGRAVITY_*`. OpenCode, MiniMax Code and unknown runtimes use
`ALL_VENDOR_CREDENTIAL_PREFIXES`, including `MINIMAX_*`, `MAVIS_*`, `__MAVIS_*`
and `MCODE_*`. With no runtime key, a binding falls back
to the raw command. Without a binding the full list applies in that case.

The daemon clears stale Rainver tool-channel settings before composing
`derivedEnv` in order of output directory, attached workspaces, adapter,
binding and work surface. Native launches overlay this on the base.
Strict Hosts instead start from allowlisted ambient values even without a
binding, then apply egress, `derivedEnv` and a per-Run `HOME`. Personal
read-only Runs and writable Runs with a read-only attachment use the
same namespace plan (`personalNamespace`) but overlay the selected base
between egress and `derivedEnv`. They reject non-relocating `host_login`
and mount the declared login file read-only if present. Retaining a
path variable grants no file access. Ordinary tool settings and time zone
are applied after launch planning.

<a id="helper-process-env"></a>

[`helperProcessEnv`](../../packages/host-daemon/src/providerBinding.ts) filters
the environment its caller supplies. It drops undefined values and keys
matching the runtime’s vendor prefixes, ignoring case.
OpenCode and missing or unknown runtime keys use `ALL_VENDOR_CREDENTIAL_PREFIXES`.
[Source capability](../../packages/host-daemon/src/sourceCapability.ts) supplies
only `PATH`, `XDG_RUNTIME_DIR` and `DBUS_SESSION_BUS_ADDRESS` for its systemctl
probe. [ACP probes](../../packages/host-daemon/src/acpProbe.ts) filter
`process.env` and then overlay probe settings.

[Ambient session discovery](../../packages/host-daemon/src/ambientSessions.ts)
sets `keepStateRoots: true` so `session/list` finds the machine’s history.
After filtering, the builder restores defined input values only for the exact
names in `VENDOR_STATE_ROOT_KEYS` — `CLAUDE_CONFIG_DIR`, `CODEX_HOME`,
`OPENCODE_CONFIG`, `GEMINI_CONFIG_DIR` and `RAINVER_ANTIGRAVITY_STATE_DIR`.

Prefix filtering cannot detect arbitrary secrets or check later overrides.
Use the [shared builder](../architecture/POLICY_ENFORCEMENT_INVENTORY.md#shared-authorizers).
Do not spread raw `process.env` or hand-delete individual keys at call sites.
Keep provider API keys and managed OAuth tokens out of helper environments
([ADR 0008](../decisions/0008-credential-channel-isolation.md)).

The daemon's credential-carrying HTTP calls use `redirect: "error"`: the
control-plane calls in `api.ts`, which carry this host's long-lived bearer
token, and the Claude usage probe in `usageProbe.ts`, which carries the
*owner's OAuth access token* — a different credential, and the reason that one
matters as much. A followed redirect would hand either to whatever host the
response named, and these endpoints have no legitimate redirect. The adapter
download is the deliberate exception: it follows redirects, because a release
asset always 302s, and re-applies the https requirement to where it landed.

The state root is therefore **not** `HOME` for an unbound run. Each runtime
names its own, and each is the variable that runtime's binding already uses:
`CLAUDE_CONFIG_DIR` for Claude Code (its transcripts and its
`.credentials.json` both live there), `CODEX_HOME` for Codex, and the XDG
roots for OpenCode, whose data directory is `$XDG_DATA_HOME/opencode` before
it falls back to `HOME/.local/share/opencode`. A **bound** run still gets
`HOME: "."`, because B67 wants the machine contributing nothing at all, and
pays for it by losing `~/.gitconfig` and `~/.ssh` — a cost recorded in the
deferred register.

Redirecting `HOME` for unbound runs breaks `git commit` (no author identity)
and `git push` (no ssh config). Do not redirect it. That price is one every
Task run on a paired machine would pay, and the memory boundary does not need
it. OpenCode 2.5.1 honours its XDG redirect: the acceptance named under
[Embedded logins](#embedded-logins-opencode-2x) runs the real binary with
synthetic data and finds each Agent's sessions in its own profile. It has not
been repeated on a paired machine in use.

The HostThread's opaque `vendor_session_id` is the one record of which ACP
session a Conversation × Agent continues; nothing else keeps a copy that could
disagree with it. The server does not materialize CLI state directories on a
remote Host.

### Login state: one per host × installation

An Agent-managed login (a subscription, no ModelProvider binding) is the main
path for CLI conversations — the driving need is that subscription quota is
usable for them — and a login per Agent × container profile would multiply
logins by Agents × Rooms. So the login stays where it was:

- each host × installation has exactly one **login home**
  ([an added account](#several-accounts-for-one-copy) is an installation with its
  own) — the machine's own
  `~/.claude` / `~/.codex` / OpenCode data directory for `own`, the adapter's
  stable managed HOME for `managed:<version>` — and login happens there through the
  existing login stream;
- when the daemon materializes a profile for an **unbound** run, it references
  that installation's login without reading credential bytes. Everything else
  in the profile — sessions, auto-memory, settings — is the profile's own;
- Claude declares `shared_credential_env: CLAUDE_SECURESTORAGE_CONFIG_DIR` in
  its state boundary, carried in the launch's `login_link`. The daemon resolves
  that directory under the installation's login HOME, while `CLAUDE_CONFIG_DIR`
  still names the Agent × container profile. Claude reads, refreshes and locks
  its credentials in that single shared store, including alongside native CLI
  sessions and capability probes. A refresh's atomic rename cannot detach one
  profile from the login. Old profile credential files and links are left
  untouched but unused: their modification time must never promote a cleared
  login stub over a valid installation login. Missing login state still prompts
  for login; the daemon does not manufacture or migrate credentials;
- Cursor on Linux keeps configuration and project/session data in the Agent
  profile via `CURSOR_CONFIG_DIR` and `CURSOR_DATA_DIR`. Its file login
  stays at `.config/cursor/auth.json` under the installation's login HOME,
  selected via `XDG_CONFIG_HOME`. The login reference carries no credential
  bytes.
- MiniMax Code 0.8.8 uses the `minimax-code-v1` layout. The CLI derives the
  account identifier from the absolute auth path and rejects file symlinks.
  On Linux, bubblewrap presents the Agent profile's private `.minimax` at
  the installation's original data path for this process. Both
  `MINIMAX_DATA_DIR` and `MAVIS_DATA_DIR` select it. An ephemeral `auth`
  directory holds locks. Only `auth.json` and `auth-state.json` from one
  `auth/prod/{cn,en}/mcode-public` directory are mounted read-only. The
  launcher can reuse its read-only `.minimax-code/acp-releases` cache.
  The probe checks file presence and permissions only. Missing or ambiguous
  logins stop dispatch. A renewal must happen at the installation, outside a
  Run. The strict and personal read-only plans omit the installation HOME.
  Trusted writes keep native filesystem access with the same state overlay.
  Run `node test/pathBoundLogin.acceptance.mjs` from the built Host package
  on Linux to verify two private profiles, read-only files and temporary locks.
- a runtime that declares **no** state boundary (`credentials.state`) is not
  host-executable. Moving it into an empty profile would break
  authentication, while leaving it in the managed copy's shared home would mix
  sessions and auto-memory across Agents. Dispatch fails closed with
  `runtime_profile_isolation_unsupported`, and the host adapter catalog
  exposes such a copy for installation/management but marks it
  `remote_eligible: false`. The boundary is independent of how the login is
  made: the builtins declare it beside their CLI login command, and a
  registry agent gets it from `acpAgents/stateBoundaries.ts` when its
  product's state layout is known (Antigravity: the Host translates
  `RAINVER_ANTIGRAVITY_STATE_DIR` to `agy acp --gemini-dir`; its credential is
  `.gemini/antigravity-cli/antigravity-oauth-token`, of which there is
  [a second kind](#antigravity-login-files)), logging in through ACP
  Agent Auth. The registry itself carries none of this, and nothing infers it;
- for runtimes without a separate credential-directory selector or path-bound login, a file link,
  never a copy and never a token in the environment. Passing the
  credential through `CLAUDE_CODE_OAUTH_TOKEN` or its equivalents would mean
  Rainver read a credential and injected it into a subprocess, the shape
  [ADR 0008](../decisions/0008-credential-channel-isolation.md) forbids. A
  symlink is tried first and a hard link is the fallback, because Windows
  refuses `symlink` without Developer Mode;
- for the file-link fallback, missing login file → the profile is created
  without the link, and the first
  dispatch surfaces the runtime's own login prompt. That is the intended
  behavior. A symlink already at the target is removed then, because it points
  into a login home that has no credential any more (for example after logout)
  and the runtime's own login would otherwise write through it
  into a removed directory; a regular file there is a credential this profile
  holds itself and is left alone;
- a symlink at the target is followed and checked: while it still resolves to
  *this* login home there is nothing to do, since a symlink tracks a re-login
  by path on its own. When it does not — the profile key carries no
  installation, so the same directory is reached again after an Agent moves
  between `own` and `managed:<version>`, or after a managed copy is replaced
  and its tree removed — it is dangling or authenticating as the wrong
  installation, and it is relinked. A regular file is the Windows hard-link
  fallback or a
  credential the runtime refreshed into the profile itself, and once a
  temp-file rename has dropped the shared inode's link count the two look
  identical on disk. **Recency decides**: a login home newer than the target is
  followed (relinked); a profile that refreshed itself later holds the live
  token and the login home the spent one, so the private file is **handed
  back** — renamed over the login home's credential (an inode move, no bytes
  read) and the profile linked to it again. This fallback does not apply to
  Claude: recency cannot distinguish a successful refresh from a newer cleared
  credential, and its refresh lock must be shared with the credential store.
  A hand-back that fails (another filesystem, an unwritable login home)
  leaves the profile its private copy
  and logs, once per launch, that it no longer shares the login (a hard link
  to the same inode, the Windows fallback, is not divergence). A link that
  *fails* throws rather than leaving the run to discover it has no
  credential — a headless dispatch cannot answer a login prompt;
- provider-bound runs are unchanged: the profile carries the lease
  configuration and no login link, because linking the machine's subscription
  credential into a profile that is not using it puts a credential where it
  does not belong.

#### Several accounts for one copy

A copy can hold up to eight vendor accounts beside its own login, so two Agents
can run the same CLI at once on different accounts. An account is an
installation id of its own: `own~<id>` or `managed:<version>~<id>`
(`packages/protocol/src/nativeAccounts.ts`). Everything keyed by an
installation is therefore keyed by the account: the Profile and thread pin,
login and quota probes, `host_runtime_usage`, plan-usage links and vendor
sessions. A reader or daemon that does not know the form finds no such
installation and stops; it never falls back to the copy's own login.

**On the Host** (daemon `src/nativeAccounts.ts`). Each account lives in
`<config dir>/native-accounts/<runtime>/<own|managed>/<id>/`: `account.json`
holds its name, disabled flag and a hash of the vendor identity it was first
used with; `home/` is the login home. The path names no version, so
upgrade, rollback and removal of the managed copy keep it. The machine's own
login is never read from, written to or switched. Login, logout, the
capability probe, the quota probe and a launch all resolve the home through
`installationHome` in `src/tools.ts`, so a probe cannot describe a different
login from the one a Run uses. The credential mechanisms above are unchanged;
only the login home differs.

**Which CLIs.** Linux only, where these logins are files in a directory
Rainver chooses. `nativeAccountSupport` gives the one reason shown for the
rest:

| Runtime | Offered | Why |
|---|---|---|
| Claude Code, Codex | yes | Credential directory selector, or linked credential file |
| Cursor | yes | File login selected by `XDG_CONFIG_HOME` |
| MiniMax Code | yes | Path-bound login projected from the account's home. Its identity is not readable, so a login by someone else is not detected |
| OpenCode | no, `login_embedded` | Accounts share the store that holds sessions |
| Antigravity | on Hosts where its login is a file, otherwise `login_not_isolated` | WSL, or Linux without a session bus ([why](#antigravity-login-files)). The daemon decides and lists it in `not_isolated` when it cannot |
| Other registry Agents | no, `login_not_isolated` | Not checked |
| macOS, Windows | no, `platform_unsupported` | A login can sit in a machine-wide store such as Keychain |
| A daemon without `native_accounts` | no, `host_update_required` | It must be updated first |

**Whose login it is** (`nativeAccountLogin`). Claude Code, Codex, Cursor and
Antigravity name the vendor account in their own files. The first one read is recorded, but only
while a login is present and no sign-in is running: Claude Code keeps the last
identity in `.claude.json` after a logout, and until a sign-in ends that file
can still name the one before. From then on a login is one of four things:
`signed_in`, `signed_out`, `mismatch` (somebody else, reported as
`identity_mismatch`) or `unconfirmed` (a login whose owner, or file, cannot be
read, reported as `identity_unconfirmed`). Unconfirmed is neither taken for the
known account nor called a different one; it stops work like the others, also
for an entry that has no recorded identity yet. Signing in again with the
original account repairs it. MiniMax Code names nobody, so its login counts as
it is.

**No silent substitute.** A Run launches only when its account exists, is
enabled and is `signed_in`. Otherwise
the launch is refused, and availability, Agent settings and the Host page say
why. A Profile whose account was removed keeps naming it. Defaults
(`agent.create` without a source, the Space default, the picker's first choice)
never pick an account. A Provider-bound launch uses no account, whatever the
Profile names. Another account is used only where the person whose Host this is
said so for a conversation: by naming it, or by ticking the accounts automatic
choice may use ([Conversation accounts](rooms.md#conversation-accounts)).

**Sessions stay with their account.** The profile's last segment is
`ambient.<id>` instead of `ambient`, and the daemon refuses a launch whose
profile does not match its account. A vendor session is resumed only in the
profile that recorded it. Switching the account of a Conversation rebinds it
like any other copy change; a direct chat with no Run in flight closes its
thread and continues in a new one, and answers 409 while one is running.

**While something is running.** A Run holds its account until it ends. Logging
out, signing in again and removing are refused during that time, and a launch is
refused while one of those is in progress. One sign-in or sign-out holds an
account at a time, until its vendor program has really stopped; other accounts
are unaffected. Disabling blocks new launches only.
Removal deletes the account's directory and any private credential copy left in
an Agent profile. It does not end the session at the vendor.

The daemon's own reads that may reach the vendor, quota (`usage_probe`, so also a
manual refresh) and options, go through `withAccountProbe` in
`src/accountProbe.ts`. It asks nothing for an account that is disabled,
replaced, unconfirmed or, for quota, signed out; it is refused during a sign-in,
and a sign-in waits for a read already running. The account is judged again
afterwards, and a reading taken across a change is dropped. For a login that is
not the account's own the answer carries `account: null`, which ends the cached
reading.

**Changing accounts.** The person who may manage the Host's copies manages its
accounts: the owner of a paired Host, an instance admin for the built-in Host.
They use the `host.runtime.account.*` operations (command kind
`runtime_account`, daemon frame `native_account`), journaled and safe to
repeat. The server chooses the random id and freezes it in the intent. Only
that id, the name, the disabled flag, the sign-in state and `identity_mismatch`
reach the server. A name is not secret: people in a shared Conversation can see
it. Signing in uses the existing login stream and guided login with the
account's installation id. Names are unique per copy, ignoring case. The server
checks the last heartbeat; the Host checks again where changes are applied one
at a time, so two quick changes cannot both take a name.

Tests: daemon `test/nativeAccounts.test.ts` and
`test/antigravityAccounts.test.ts`, server `test/nativeAccountsDb.test.ts`, web `HostNativeAccounts.test.tsx` and
`native-accounts.browser.mjs`. All use temporary directories and synthetic
accounts; no real vendor sign-in has been exercised.

#### Antigravity login files

Daemon `src/antigravityLogin.ts`. The facts below were read off CLI 1.6.1 with
synthetic logins, without a network or against a stand-in for Google's
endpoints; the vendor documents none of them.

**Two generations.** In `.gemini/antigravity-cli/`, `agy acp --login` and older
releases write `antigravity-oauth-token`. `agy login` writes
`antigravity-oauth-token-unified` and an empty
`antigravity-oauth-token-unified-session`. While that flag exists the CLI uses
the unified token only, otherwise the first file only. Sign-in state, the
profile and the credential fingerprint therefore cover all three files. The
server's state boundary still names the first one, so the wire is the same for
every daemon.

- **Profile.** At each launch its three files are made the same as those in the
  login home: linked, or absent. The flag is removed first and linked last. So
  the Run and the quota probe, which reads the login home, use the same account.
- **Refresh.** The CLI renames a new file over the link. The next launch hands
  that private copy back only if it is newer and the same account's (equal
  email, or equal refresh token when a file has no email). Otherwise the login
  home wins and the copy is dropped.
- **Signed out.** With the token gone from the login home, a private copy is
  removed too. On a Host with a session bus it stays: the login may be in the
  keyring, and a missing file says nothing.
- **Signing in again.** While the unified login is active `agy acp --login`
  refuses, so the terminal login runs `agy login --no-browser` instead.
  An added account with another or no known identity is signed out first: the
  Host probes no login method for it, so the page shows only Log out.
- **Signing out** runs `agy logout`, for the copy and for its accounts. The
  daemon offers it as `logout_available` from CLI 1.5.28, the first with that command.

**Where it is a file.** Under WSL (recognised by the kernel name) and where no
session bus answers. Elsewhere the CLI uses the Secret Service, with one entry
for the whole machine user whatever the directory is, so a directory alone
separates nothing. `antigravityUsesFiles` checks the kernel,
`DBUS_SESSION_BUS_ADDRESS` and the bus sockets at every use.

**Added accounts** are offered only there. Every process of one (sign-in,
sign-out, options, quota, Run) also gets `ANTIGRAVITY_ACCOUNT_ENV`: the CLI's
file-storage switch, which is undocumented and which some releases are reported
to ignore, and a session bus address that cannot be reached, which holds without it. The
tools of such a Run therefore have no session bus either. That cost is why a
desktop Linux Host is refused rather than cut off from its bus. The copy's own
login and Runs get neither value.

If a session bus appears later, launches, sign-in and probes for these accounts
are refused with that reason, and the account shows as unconfirmed. Signing out,
renaming, disabling and removing still work. Identity is the email in the token
files: both sign-ins write it and a refresh keeps it. When two are present they must agree. A quota reading counts only if the
status line names that same email.

Limits: a release older than the unified login (for example after a rollback)
cannot use a home that has only the unified one. On a strict Host the hand-back
relies on the email a Run's own file states.

#### Embedded logins (OpenCode 2.x)

OpenCode 1.x kept accounts in `auth.json`, which a profile can link. From 2.0.0
they are rows of the `credential` table in `opencode.db`, the same SQLite file
as every session. Its only selector, `OPENCODE_DB`, moves the whole file. The
vendor offers no separate credential directory, read-only credential reference
or login broker for an ordinary account. None of the remaining ways to pass the
account on is allowed:

| Way | Why not |
| --- | --- |
| Share or mount `opencode.db` | Every Agent would read and write every session (B68) |
| `opencode auth export` / `auth import`, or an `auth.json` the new version imports | A persistent second copy that a logout, switch or revocation does not reach, and a fork of rotating OAuth tokens |
| Attach Agents to one shared `opencode serve` | That server holds every session with the accounts (B68), and `opencode acp` takes no `--server` |
| Feed `auth export` to the Run over a pipe, socket or plugin | Rainver code would read the credential and hand it to a subprocess ([ADR 0008](../decisions/0008-credential-channel-isolation.md)) |

So the state boundary declares `login_embedded_since: "2.0.0"`
(`runtimeAdapters/specs.ts`), and for such a copy the daemon
(`embeddedLogin.ts`) shares no login and says so:

- the launch links nothing, and no namespace mounts the login home;
- a leftover `auth.json` is kept from the CLI, which would import it into the
  profile's new store. A link the daemon made is removed. A private file may
  hold the only live token, so it is renamed to `auth.json.rainver-withheld-<uuid>`,
  never over one kept earlier. Going back to 1.x links the login again;
- the option probe runs in an empty temporary state root rather than the
  installation's HOME. The picker therefore lists what an Agent session really
  gets, and the probe writes no session into the person's store. A
  service-bound OpenCode conversation may offer, beside that service, only the
  probe entries that copy itself prices at zero (below). Account models,
  unpriced models and paid models stay out of that list;
- the copy reports `logged_in: null` and `login_unshareable: true`, with no
  `accounts`. The Host card explains it and still offers **Remove account**,
  which runs the vendor's own logout in the installation. The Server Runtime
  panel (`native_account.login_unshareable`) says the same;
- a selected model the session does not offer fails the turn. The message names
  this cause and the remedy. An explicit selection is never replaced by another
  model.

**Which OpenCode models are free** is the copy's own answer, not a bundled
catalog's (`opencodeFreeModels.ts`). ACP's model select carries names only.
After the option probe, the daemon starts the same binary as `opencode serve
--hostname 127.0.0.1 --port 0` in a second fresh empty state root, with a
random `OPENCODE_SERVER_PASSWORD` and the probe's helper environment (vendor
credential variables cleared, `OPENCODE_PASSWORD` removed). Like `opencode
models`, it waits for the location's plugins, reads `GET /api/model` and stops
the process group. It sends no prompt and no model request. A model is
reported in `RuntimeOptions.native_free_models` only when its provider is
`opencode`, it is an enabled, non-deprecated chat model that takes text, and
every price tier has numeric zero input, output, cache-read and cache-write
prices and no other non-zero number. A name containing "free", a missing or
partial price and another provider's model never qualify. The server offers
only models that are in both this list and the probe's model select.

The field is null when the copy cannot be asked (a launch other than
`<binary> acp`, an exit, no answer within 20 s, or a list of another shape), and
it is absent from an older daemon. Either way no model is free: an
explicitly free conversation cannot send until the Host reports prices again,
its menu says `prices_unverified`, and the personal Assistant has no free
candidate. Verified with OpenCode 2.5.1, whose blank state reports 13 zero-priced
models (12 of them unknown to the bundled pi-ai catalog). Updating the Host
daemon and running a version that answers `/api/model` with `cost` tiers restores
the list on the next option probe.

The daemon decides from the copy's own version, because the server does not
know which version a launch resolves to. A version that cannot be read counts
as embedded. An older daemon ignores the field and keeps the 1.x behaviour.

To use such a vendor from an Agent, its owner adds it as a ModelProvider and
binds the Agent's Runtime Profile to it. The daemon then receives a lease and
never the key. Profiles that imported an `auth.json` under an earlier daemon
keep that copy until `POST /api/v1/agents/:agentId/host-state/reset`; rotate the
key at the vendor if it must stop working everywhere.

`node test/opencodeNativeLogin.acceptance.mjs <opencode 2.x binary>` (from
`packages/host-daemon`, built; needs `/usr/bin/bwrap`; never skips) checks all of
this against the real binary: the probe and the launch offer the same models,
several Agents, both sandbox modes and the machine's own copy with its
background service running stay separate, the installation's store is
unreachable, an old `auth.json` is not imported, and a ModelProvider lease
answers, both on the custom `rainver_provider` and on the built-in `minimax-cn`
and `minimax` providers an official MiniMax connection selects (those sessions
offer only that provider's models and send only to the lease). It also checks that the probe reports several zero-priced models, all
offered by the probe and none from the installation's synthetic account. It has
no network and uses only synthetic accounts, leases and a loopback endpoint.

The built-in strict Host and the paired Host's protected workspace launch
mount a read-only view of Claude access for network-enabled Runs. A native paired Run starts Claude with the
installation’s writable credential directory and leaves renewal to the running CLI.
On Linux a network-enabled Run with a read-only login mount uses Host preparation
before launch. A fresh login goes
straight to launch. If expiry is within five minutes or has passed, the
daemon joins one in-flight preparation per credential directory and calls the
installed Claude's `auth status --json` outside the Run. The command runs
without a model prompt, from an empty
temporary HOME and with only the installation's native credential directory.
Claude owns the refresh request, native lock and canonical write. Rainver uses
the saved expiry to verify the write, since the status command can report
`loggedIn: true` even when renewal failed.

After preparation the Host exposes only the access token, expiry, scopes,
subscription type and rate tier through the native storage selector. The
installation's refresh token and writable login stay outside the namespace.
The read-only directory lives on Linux tmpfs under `/dev/shm` and lasts until
the last sandbox using the installation exits. Without network access the
namespace receives no login mount and starts no renewal.
While clients are running the Host rechecks the installation at most a minute
apart and at the five-minute renewal boundary. The same native preparation
handles concurrent starts and renewals. The Host atomically replaces the access
file inside the mounted directory so running clients see the new inode.
A failed renewal is retried while the grant remains renewable.

A still-valid access credential can start while a refresh is temporarily unavailable.
With no usable access credential, a missing or definitely refused login
surfaces the existing sign-in action for that exact installation. Explicit
`invalid_grant` or an invalid refresh token establishes a refusal. A bare
HTTP 400/401 during renewal leaves an unconfirmed refresh and surfaces retry
guidance when the local grant can still renew. A short retry delay applies to
the same credential generation, and a fresh native login is picked up at the
next launch. Native Claude can still attempt its own
reactive renewal during execution. Native processes and external CLI sessions
share Claude's credential lock. The native selector was verified with Claude 2.1.312,
and non-interactive auth renewal with 2.1.318 and 2.1.332.

The Host service log (for example `journalctl --user -u rainver-host` on a
paired Linux Host) records Claude OAuth summaries:

- `claude_oauth_preflight` on a read-only credential mount records the installation, Run and launch IDs,
  result, elapsed time, remaining access lifetime, whether the check joined
  another launch, whether the credential generation changed, and any
  allowlisted renewal diagnostic.
- `claude_oauth_renewal` records installation-level renewal results while sandbox clients are active.
- `claude_oauth_usage` records the installation, probe request ID, result,
  elapsed time, and usage and profile HTTP status when available.
- `claude_oauth_login` records the installation, terminal session ID,
  login/logout action, exit status, resulting local login state, and elapsed
  time.

The summaries carry no tokens, credential paths, vendor response bodies or
terminal output. The Run's own failure evidence remains the source for
authentication errors that arrive from ACP after launch.

Claude's Host heartbeat and native login completion use the same local OAuth
metadata as launch preparation. An unexpired access token or a refresh token
with a usable lifetime counts as a login. A credential file containing only
leftover metadata reports signed out, and an unreadable file reports unknown.
Status checks read only the local file. On Linux a Claude ACP option probe defers when a renewable access token has
ten minutes or less remaining. It retains cached options while waiting for a Run. Probes for a fresh login skip explicit ACP authentication
and use that exact installation's store. Concurrent capability requests join
one option probe per installation.

Claude inference enters through ACP and the native CLI owns credential refresh
and writes. An inference SDK or an independent OAuth client would add an
execution or credential writer outside those boundaries. See
[ADR 0008](../decisions/0008-credential-channel-isolation.md).

### Archiving what an Agent leaves behind

Profiles join the archive-not-delete rule the managed workspaces already
follow, on the same 30-day sweep.
Runtime profile archives evict only known re-downloadable CLI caches immediately:
Codex `.codex/cache/{remote_plugin_catalog,codex_apps_tools,codex_apps_server_info}`
and `.codex/plugins/cache/openai-curated-remote`, under each provider HOME.
The same policy covers recognized single-link catalog files at
`.codex/models_cache.json` and `.claude/plugins/plugin-directory-cache-v2.json`
up to 16 MiB. Unknown JSON, malformed files and symlinks are skipped.
Unknown caches and local/private plugin payloads are retained: a directory named
`cache` alone does not prove its contents can be downloaded again. Recent
existing archives receive the same treatment on connection and hourly while
connected; overlapping sweeps share one pass. Restoration may require network
access to download plugins/catalogs again. Sessions, SQLite databases and their
WAL/SHM, credentials, custom skills and plugin registration remain until the
30-day expiry.

For unarchived isolated `workspace` profiles only, the same sweep can remove
these downloads after 24 hours of inactivity. It checks the provider directory,
vendor HOME and target mtimes. Each launch takes a hold before materialization
in the same queue as eviction. The last release touches the provider directory,
including after failed launch preparation. Unsettled processes keep their holds.
The sweep yields between containers. Managed working directories and unarchived
direct, conversation, agent and Location profiles are outside this idle policy.
Archive/restore/sweep directory operations serialize locally; cache traversal
refuses symlinked HOME, cache and intermediate directories. Archive success is
preserved if eviction fails; the logged background sweep retries it.

Two things move, with different owners:

- the **runtime profile** belongs to one Agent in one container (B68).
  Removing that Agent from a Room schedules its profile for archive even
  when other Agents remain. For direct chats, see
  [Direct chat containers and archives](#direct-chat-containers-and-archives).
- the **workspace** is shared by every Agent in a Conversation, so it follows
  only when the last one leaves. `include_workspace` on the
  `managed_workspace_archive` / `_restore` frames says which of the two the
  daemon should move. The closing method (`closeConversationAgentForRoom`,
  `closeDirectConversationThreads` or `closeDirectAgent`) fixes the archive
  scope with its generation (`host_threads.archive_include_workspace`);
  every send of that intent (`pendingArchiveIntent`) carries it unchanged,
  whatever membership did since, so a repeat is never an `operation_mismatch`.
  A restore Job fixes its own value when it is enqueued. Before a Run starts in
  a Conversation's managed cwd, the remote dispatch settles every pending
  archive there that moves the cwd (`settleConversationCwdArchives`), so a
  delayed archive never moves a cwd another Agent has begun working in; an
  unconfirmed one refuses that launch.
- **Before any Run's runtime starts**, in every workspace mode (managed cwd, a
  registered Location, an isolated execution workspace), the dispatch also
  settles every archive still owed for the exact profile directory it is about
  to use (`settleLaunchProfileArchives`, after the profile scope is resolved).
  An Agent that left — its profile archive committed, profile-only while
  others stay — and was re-added without a restore starts in that same
  directory; settled first, the old archive cannot land after the new Run
  began. A repeat of a journaled one replays its receipt, a late copy is
  refused by the Host's generation fence, and an unconfirmed one (offline, lost
  reply, interrupted move) fails the launch with
  `runtime_profile_archive_unsettled`; the next turn repeats the same
  operation. Only that Agent's own profile target is considered, never another
  Agent's. An isolated-workspace profile archive is the workspace command's
  `archive_profiles`, carrying the thread's archive identity
  (`archive_identity`: `archive:<thread>:<generation>`) on a Host reporting
  `workspace_profile_operations`; the daemon journals it per Agent under the
  `workspace` profile target with the same receipt and generation fence, so
  the original request arriving after the barrier's repeat settled it (and
  the next Run began) replays its receipt and moves nothing. The workspace
  cleanup Job's profile archives (a cutover's legacy Conversation profile, a
  retired workspace's profiles) fix one identity and generation per resource
  before their first send; one sent and not yet confirmed keeps the launch on
  that exact profile refused until the Job settles it.
- A Host without the fencing capability (`managed_workspace_operations` for a
  managed or location profile and cwd, `workspace_profile_operations` for an
  isolated profile) refuses either launch barrier while an archive is owed
  (`host_update_required`). The recovery pass still delivers a legacy
  archive, but every identity-less send first records
  `host_threads.archive_unfenced_at` (wall clock; a cleanup resource:
  `sent_unfenced`): its acknowledgement does not prove that another copy —
  an earlier one timed out in flight, or a duplicate the daemon admitted
  after it — cannot still land. Neither a reported capability nor a
  reconnect proves it either: the daemon runs each request detached from the
  connection that delivered it, so the same process, reconnected to an
  upgraded control plane, may still be moving a profile or cwd for an old
  frame. The marker is cleared only by the Host's **legacy drain**
  (`legacy_archive_drain` capability, `managed_workspace_legacy_drain` frame,
  `drainUnfencedArchives`): the daemon (`legacyArchiveDrain.ts`) first closes
  its installation to identity-less archives and restores for good — durably,
  so a restarted process stays closed and refuses one with `legacy_closed`,
  moving nothing — then answers once every one it admitted (synchronously
  with the frame's dispatch) has finished. Markers recorded before the drain
  was asked for are cleared; until then the barrier refuses the launch —
  `host_update_required` on a Host that cannot drain, the drain's own answer
  (`host_timeout`, `host_offline`) otherwise. The cwd barrier drains every
  marked thread of the Conversation whatever its recorded scope (an
  identity-less copy chose its cwd scope per send), and the restores drain
  too: the Room restore Job before anything else (a non-draining Host makes
  it `unavailable`), and a direct turn's restore before its archives. A
  cleanup resource sent and not yet done keeps the launch on its profile
  refused however it was sent (`workspace_cleanup_profile_archive_unconfirmed`;
  the Job will send it again); done and sent unfenced, it is released only by
  the drain. Migration 0023 marks every intent committed before it (isolated
  ones on every Host, managed ones on Hosts without the journal) and every
  cleanup profile archive already attempted. Once a draining control plane
  drained a Host, a control plane from before this release can no longer
  archive there (its identity-less requests are refused; their intents stay
  pending). Residual: an old daemon process that outlived its own replacement
  (two processes of one installation at once) is outside the drain; the
  owner-only profile reset (`agent_profiles_reset`) remains an identity-less
  single request, not tracked by the drain.
- An intent committed before its scope was recorded is **unconfirmed**
  (`host_threads.archive_scope_confirmed = false`; migration 0022 marks every
  intent already pending). Its earlier sends chose `include_workspace` per
  send under the same operation id, so the value migration 0021 inferred from
  membership at migration time is only the first guess: the Host's receipt is
  what the operation is. A send answered `operation_mismatch` is repeated once
  with the other value — the Host replays that receipt, or finishes it under
  its fences — and that value is then recorded as confirmed; one the Host
  accepts is confirmed as sent. No new generation is minted, so an earlier
  copy in flight stays the same, fenced operation. Both cwd and profile
  barriers settle unconfirmed intents whatever was inferred, and a restore Job
  following one fixes its cwd scope only after the Host settled it
  (`archiveTookConversationCwd`). A confirmed intent's `operation_mismatch`
  stays a refusal.

The re-add offer and the restore ask the same question: is there a closed
thread for this Agent in this Room on this host. The candidate flag is
`host_state_archive_available`. Do not also require a managed workspace and a
heartbeat entry reporting one archived. A conversation heartbeat entry carries
no `agent_id`, so that requirement is false for every Room specialist and the
offer never appears.

Restore is not gated on an archived workspace. One Agent leaving while others
stay archives only the profile. Requiring a workspace archive would make every
one of those unrestorable, then swept after 30 days. The workspace half is a flag
on the same request. The daemon restores whichever archives exist and reports
what moved; the workspace goes first, because a live shared cwd is a real
conflict and a live profile only means this Agent has dispatched here since.

The `<configDir>/profiles/<adapter>/<provider>` tree is archived by the daemon
on connect (`archiveLegacyProfileTree`, to `profiles.removed-<ts>` at the
config root) and swept with every other archive after the retention window.
Nothing reads it. Do not delete it in place.

`POST /api/v1/agents/:agentId/host-state/reset` is the **"clear this Agent's
CLI memory on this host"** action: owner-only twice over (the caller must own
the Host, and be the Agent's owner when it has one), it archives every profile
the Agent has on that machine, touches no workspace, and refuses while a
dispatch holds a lock **or a Run is still in flight** on one of the Agent's
threads — a Task or Automation thread never claims the lock and serialises on
its latest Run's status instead, so the guard asks both, else the Run's outcome
would re-arm a retired thread with a session whose store is gone. Which threads
are the Agent's: those carrying its `agent_id`, and the Location threads whose
**latest** Run was its (that is where the session currently lives; an earlier
Run of the same Agent does not make a session now in another Agent's profile
this reset's to retire). A session a Run of the Agent on that Host froze or
parked in (`host_thread.runtime_session_id`) without the pointer naming it — a
Task Run waiting for review, which the reset admits — is listed as retired on
its thread too, so that Run's resume is refused instead of reaching an archived
profile ([ADR 0030](../decisions/0030-plugin-agent-data-access.md#vendor-session-isolation-and-reset-fencing)); other Agents' parked sessions are untouched. Admission locks and checks every thread it
retires something on — also a Location thread whose latest Run is another Agent's where a Run of this Agent that may
still launch is parked — and refuses while this Agent's Run there is in flight. A park or outcome a launch reports
after the reset is fenced by generation (ADR 0030): each launch record keeps `host_reset_generation`, the count of
this Agent's resets on that Host when its nonce was bound (`hosts/agentHostResetGeneration.ts`), and a record behind
the current count never resumes; its late-reported session is listed as retired too. A park is written and judged in
one transaction under the reset's advisory lock (`agentHostResetLockKey`), taken shared before any row, so it lands
wholly before the reset's scan or wholly after its intent (ADR 0030); a record from before generations is judged on
its attempt's `created_at`, never the `started_at` a re-claim rewrites. Admission locks its threads in id order, so
two Agents' resets over shared Location threads cannot deadlock. Ambient import also skips every session a Run of a
matching thread froze or parked in. It is the journaled `agent.host_state.reset` Host
command (see "Host commands"): its admission transaction retires that Agent's
vendor sessions through the existing `session_reset` path and commits the
intent; the Host archives the profiles after commit under the command's
identity, and the Agent's launches on that Host wait on the reset fence until
the Host settles it. Retiring first is the recoverable order: a thread still
claiming a `vendor_session_id` whose store has been archived resumes into
nothing, while a fresh session in a profile that still holds the old one is
only wasteful. The retirement is not rolled back when the Host later refuses;
the fence and the command status say what happened. There is no web surface
for this reset.

A remote run has **no default whole-run time budget**. The launch frame sends
`timeout_seconds: null` (`runs/remoteHostCliAdapter.ts`) and the daemon never
ends a run because of elapsed time: an implementation round, a test suite or a
build legitimately outlasts any fixed budget. A run ends when the runtime
finishes, when the user stops it (`PATCH /api/v1/runs/:runId/stop`), when the
host connection is lost, when the protocol reports a real failure, or when an
**explicitly set** time limit is reached.

Cursor ACP process cleanup begins only when the control plane closes stdin
for that launch. See [Runtime Adapters](runtime-adapters.md) for the EOF grace
period and completion rules.

An explicit limit is enforced by the server, never by the daemon
(`runs/runTimeLimit.ts`, called from `RunOrchestrationService.invokeAdapter`).
It is the Run contract's `max_duration_seconds` — set on a Space run budget, a
Task, a Plan node, an automation or workflow target, or from an experiment's
`timeout_seconds` — or a dispatch's own `timeout_ms`, whichever is shorter, and
it applies to each execution attempt from its adapter dispatch. Nothing sets
one by default: a new Task has no `max_duration_seconds` unless someone sets
it, and AgentVersion `max_run_time_seconds` is legacy metadata, not a limit.
At the limit orchestration aborts the attempt's deadline signal, then stops the
runtime through the same terminate → wait 5 s → force → wait 2 s sequence an
explicit stop uses (`RunExecutionControl.stop`, one stop per launch below). If the host has still not confirmed
the stop ten seconds after the limit, `RemoteWsCliCommandExecutor` sends a
forced `terminate`, settles its own dispatch (`run_time_limit_reached`), and so
frees the Host slot and stops the credential renewals; the daemon's late
`complete` then matches nothing. The thread records `status: run_timeout`, and
the Run settles through the normal terminal path as `failed` with the
non-retryable `run_timed_out` code, releasing its execution lock, Job and CLI
lease. An adapter that ignores the signal (any non-daemon family) is given up
fifteen seconds after the limit with the same outcome. Any representable limit
is honoured: the timer re-arms in chunks below `setTimeout`'s 2^31−1 ms
ceiling, so a 30-day limit does not fire at once.

The limit can pass, or a person can stop the Run, before anything was
launched, while the adapter is still preparing (binding and lease, work
surface, conversation input, host trust, model observation). The stop then
reaches no process. `RunOrchestrationService.invokeAdapter` therefore opens
the invocation on the process registry (`openInvocation`), and
`terminate`/`forceTerminate` abort its cancel signal even when no process is
registered. The adapter checks the deadline and cancel signals after each
preparation step and immediately before dispatch, and
`RemoteWsCliCommandExecutor` refuses to send a `launch` on either aborted
signal: a timed-out or stopped attempt never starts a command, even when
preparation outlasts the settle grace and the Run has already settled. A
pre-launch stop returns `run_cancelled` and the execution owner publishes the
Run `cancelled`. The attempt's launch nonce is bound last, just before
dispatch, and `bindAttemptLaunch` only binds an open (`queued`/`running`)
attempt, so a Run already `cancelling` or settled — also by a stop on another
server process — cannot launch either. A Run stopped after its turn already
reported usage keeps that usage, `model_usage`, `subscription_quota` and the
host's completion metadata (`task_worktree`, `egress`) on the `run_timed_out`
envelope, and the usage is metered like any other failed Run's.

Silence is not failure either. A runtime busy inside one tool call emits
nothing until it returns, and five quiet minutes is ordinary for a long test
run or a slow model response. After the silence window
(`runs/stallTimeout.ts`: five minutes by default,
`adapter_config.stall_timeout_seconds` per dispatch — the name is kept for
configuration compatibility) the server records **one** informational
`status: run_quiet` thread event — a code, not prose: the turn projection turns
it into an `info` diagnostic with `error_code: "run_quiet"` and the web client
words it in the reader's language (`ConversationTurn.tsx`) — saying no new
output has arrived and the run is still running. It does not terminate the process, does not mark the session
invalid, and does not retry. Do not reintroduce a kill-on-silence rule: it
cannot tell a hung runtime from a working one, and only the user or a
protocol error can. The current daemon answers every `complete` frame with
`timed_out: false`, so `runtime_timeout` and `runtime_stall_timeout` are
legacy values that only older stored Runs carry, and the `run_timeout` status
is written only for an explicit time limit (above); nothing emits
`cli_adapter_timeout` or `cli_stall_timeout`.

A bound run tells its runtime which model over ACP
(`session/set_config_option`), and the value is the binding's resolved model
expressed in **that runtime's** identifier space — not the router's model,
which can name something the bound provider does not serve. `boundAcpModelId`
owns the translation, next to the config generation that defines each space:
OpenCode addresses a model as `<providerId>/<model>` where the provider id is
the one `applyOpenCodeProviderConfig` declares (`openCodeModelId` is the single
constructor for it, so the config and the ACP value cannot drift); Codex
resolves against the catalog the binding writes, keyed by the provider's own
model name.

**On this path Claude deliberately does not use this channel.** Its model is
decided entirely by `ANTHROPIC_MODEL` and the three `ANTHROPIC_DEFAULT_*`
variables the binding sets. ACP's model options are Claude's own alias space (`default`,
`sonnet`, `opus`, …), in which a third-party provider's model name does not
exist, so reconciling against it necessarily falls through to the session's
current value — `default` on a fresh session, and on a **resumed** one the
model the previous turn used. Sending that would re-assert the old model while
`ANTHROPIC_MODEL`, `runs.model_provider_id` and the conversation all named the
new one. Saying nothing leaves the environment in sole charge, which is where
the answer already is.

Sending a bare name to OpenCode names no provider it knows, against an endpoint
that looks correctly configured — so a rejection names both the model asked for
and the one the runtime is on.

The capability probe asks each ACP runtime for its modern `configOptions` and
stores them without projecting special model/effort fields. Select options
(including groups), boolean options, categories, descriptions, and current
values remain runtime-owned. The probe opens a throwaway session in a temp
directory and caches a successful answer for 15 minutes. For `acp_cursor`, the
probe advertises `clientCapabilities._meta.parameterizedModelPicker: true`; when
`session/new` fails for a non-auth reason (such as Cursor 2026.12.15's Workspace
Trust refusal in the untrusted temp directory, which probes never trust and
never pass `--trust` for), the probe calls `cursor/list_available_models` on the
same initialized process to obtain its switchable parameterized model list while
keeping `session_available: null`. Live Runs for `acp_cursor` also negotiate
`parameterizedModelPicker: true` so `session/set_config_option` accepts those
exact model identifiers, omitting it only when a Run explicitly requests a
legacy bracketed variant value (such as `default[]`) so existing selections stay
compatible. When a Cursor conversation explicitly switches back to Rainver's
`default` choice, the controller maps it to `default[]` on older variants-only
adapters and requires verbatim confirmation (`default` or `default[]`) before
prompting; no adapter may pass a default reset by echoing an unchanged concrete
model. A transient or inconclusive probe failure (`null`, empty `config_options` with
`session_available: null`, or for `acp_cursor` any non-refused answer lacking a
switchable concrete model — empty, mode-only, empty model options, or
`default`-only, including when `session_available: true`) is never cached as a
15-minute success: it backs off briefly (15s → 30s → 60s, deduplicated in
flight, reset on `hello_ack` / `heartbeat_ack`), retaining the last good option
list only within the same copy, version, and metadata-only credential scope for
up to one hour without changing other runtimes.
Passive login and account state is read once per copy per heartbeat, and copy
install/upgrade/rollback/removal invalidates only the affected installation
without clearing sibling copies. Logout, re-login, credential file changes, and
`session_available: false` immediately invalidate cached and retained options.
While the runtime cannot answer, Rainver does not read vendor config files or
synthesize a fallback catalog.

Probe completion closes the adapter's stdin and waits for its `close` event
before releasing the runtime hold or removing the throwaway directory. This
applies to successful answers, protocol errors, and timeouts. An adapter that
does not exit gets 10 seconds to drain, then process-group SIGTERM and, after
another 3 seconds, SIGKILL; descendants must not outlive a wedged probe.

Claude ACP 0.101.0 still needs awaited SDK Query cleanup through `return()`
and natural Node shutdown. `host-daemon/src/acpAdapterCompatibility.ts` owns
one idempotent, layout-guarded preparation step shared by workspace installs,
release packs and runtime npm materialization. Unknown source layouts refuse
installation rather than silently
omitting credential flush protection; remove preparation only when upstream
passes `test/acpCleanup.test.ts` unmodified. Probes retain bounded process-group
termination. This preserves the native SDK exit grace; login material remains in its stable runtime HOME.

*How* each runtime's ACP process is launched for the ask is not the daemon's
knowledge: `hello_ack` carries `runtime_probes` — one `{ runtime, argv }` per
implemented ACP adapter, rendered by the server from the adapter spec's
`headless_command_template` (`server/src/modules/hosts/runtimeProbes.ts`),
keyed by the same binary name the capability probe reports. The daemon
resolves that argv exactly as it resolves a `launch` frame's
(`resolveAcpLaunch` — vendor CLI as named, bundled adapter through `node`),
so adding a runtime is a spec entry and the daemon needs no change. Because
the first `hello` precedes `hello_ack`, it carries no option lists; the daemon
sends a heartbeat immediately after the ack rather than an interval later.

A cold daemon sends `runtime_probes_applied: false` until it receives the
catalog. A probed reconnect or heartbeat sends true even for an empty catalog.
For older daemons, an empty hello is provisional and a heartbeat is complete.
During discovery the server keeps prior copy identifiers in
`capabilities_json.last_probed_cli_ids` for plan links. The separate server-only
`managed_plan_boundaries` map holds a marker, account-set digest and login
status for each single managed runtime. A complete report with no such copy
drops its baseline. Reappearance or a change in reported account facts starts
a new marker. Cold hellos retain the comparison baseline without offering
login or launch capabilities. Wire normalization discards both fields. Dispatch and login readers see only the current
capabilities. Managed binding updates and generation changes wait for a complete
inventory, which also clears the provisional identifiers.

### Installations: own and managed copies (`hosts/runtimeProbes.ts`, daemon `src/tools.ts`)

A host can carry more than one copy of a runtime, and every ACP adapter is
handled the same way — the builtin CLIs and enabled registry agents alike:

- **`own`** — the machine's PATH install (bundled
  `claude-agent-acp`/`codex-acp` for Claude/Codex, the vendor binary for
  OpenCode). Detected by `--version`; never installed or reconfigured by the
  daemon, and upgraded only by the owner's explicit `update_own_tool`
  request (see Purpose). Its login state is the machine's. A registry
  agent has no fixed binary name — ACP has no discovery — so its probe
  carries `own_candidates` derived from the registry distribution (a binary
  target's executable name and arguments; an npm package, whose command
  names the daemon reads from a global install's `bin` field, else the
  unscoped package name), and the daemon reports an `own` copy only for a
  candidate on PATH that answers ACP `initialize`, taking its version from
  `agentInfo` (`packages/host-daemon/src/ownCopies.ts`). The verified launch
  is what the `own` copy's Runs and logins start. The daemon extends its own
  PATH at start with the owner's tool directories that exist (`~/.local/bin`,
  `~/bin`, Homebrew, npm/bun/cargo/go bins, nvm/fnm/volta nodes), because a
  service inherits no shell profile (`userPath.ts`).
- **`managed:<version>`** — a copy the daemon installed on the owner's
  request into `<config dir>/tools/<runtime_key>/<version>/`, with its own
  stable HOME at `<config dir>/managed-state/<runtime_key>/home/`, separate
  from the machine's own CLI and other adapters. Removal deletes binaries,
  retaining managed user state for reinstallation.

For a managed Claude or Codex copy, `<version>` is the ACP adapter package
version. The adapter spec also declares a fixed command for reading the vendor
CLI bundled inside that package. Installation records that answer separately as
`runtime_version`. The Host card displays that vendor CLI version; the Agent
catalog separately shows installed ACP versions and available releases. A failed metadata
probe does not fail the installation and is shown as an unavailable CLI version.

`hello_ack.runtime_probes` is the daemon's initial whole catalog, one entry per
adapter: the PATH binary to look for (`runtime`, null for a registry agent),
the launch `argv`, the `distribution` to install a managed copy from (a
builtin spec names its ACP registry entry — `distribution: { registry_id }` —
resolved by the acpAgents refresh loop, persisted in instance settings and
read from memory, never fetched on the hello path; enabled registry agents use
the same registry-reference resolution, with their approval snapshot retained
as an offline bootstrap), the state boundary (`state`:
`credentials.state` in the spec — state-root variables, `home_subdir`,
`credential_file` and optional `path_bound_login` — by which a login is recognised and a profile isolated),
and the CLI login command when the runtime has one (`login`:
`credentials.login` — command, `managed_command` inside a tree).
Every
`heartbeat_ack` carries the current catalog again; when enabling an ACP agent
changes it, the connected daemon adopts the new probes and immediately sends a
fresh heartbeat, so installing an agent never requires a daemon reconnect.

A runtime on a host has **one identity: runtime key × copy**, and
everything about a copy lives on the copy. The capability report is
`{ runtimes, versions, installations }` plus the optional
`workspace_read_only` (`{ supported, mechanism: "bwrap-v1", reason }`) and
`tool_bridge_protocols` reports: `installations[runtime_key]` holds
one `{ id, version, logged_in, options }` per copy. `logged_in` describes
native account state derived from the declared credential store or the
ACP authentication result for an Agent without a declared store. Separately,
`options.session_available` records whether `session/new` succeeded. It can
be true while `logged_in` is false: a CLI can offer anonymous models through
ACP without a native account. The ACP probe opens a temporary session and
reads `configOptions`, including the generic `category: "model"` selector;
Rainver does not maintain a CLI-specific model catalog. When session setup
answers `auth_required`, it tries one advertised Agent-Auth method and asks
again. A refused authenticate reports session unavailable; an unrelated
failure, a timeout, or an exit after `initialize` answered is inconclusive and
keeps the advertised login methods (an Agent such as Antigravity starts its
own browser OAuth flow on `session/new` when it holds no credential and never
answers within the probe window; without the methods it would have no Log in
button). `options.auth_methods`
holds ACP auth flows; `options.cli_login_available` is a separate verified
Rainver compatibility capability, never an ACP method. The Space Assistant
accepts a copy with either a signed-in native account or a successful ACP
session, without assuming every advertised model is anonymously callable.
`runtimes`/`versions` are the plain PATH inventory (vendor binaries and git),
for display only.
The shape is the protocol's (`packages/protocol/src/hosts.ts`:
`HostCapabilitiesSchema`), so server and web share one definition and the
server validates what it stores and serves. `hosts/capabilities.ts` reads
`runtimes`, `versions`, `installations`, `workspace_read_only` and
`tool_bridge_protocols` only. An installation entry that does not parse is
dropped. The daemon's `sources_execution` offer (`isolated-v1`) is read from the
raw hello frame when the connection registers; normalization does not keep it. Do not translate another layout into this shape.

Install (`POST /api/v1/hosts/:hostId/installations/:runtimeKey`, host owner)
sends `install_tool { request_id, runtime_key, version, distribution, login,
runtime_version_command }`;
the daemon materializes the distribution — `npx` as a pinned `npm install
--prefix`, `uvx` as `uv tool install` with a private `UV_TOOL_DIR`, `binary`
as an https download verified against its sha256 and extracted (tarballs
through the machine's `tar`; zips in process with `yauzl`, keeping Unix modes
and refusing escaping entries, since a stock Linux image has no `unzip`) —
behind a staging rename, writes `manifest.json` (absolute command, args, env, `home`,
the rendered `login_command`), answers `tool_result { installation }` and
heartbeats. The ACP install and recovery probes both run the manifest's
full `args` once. For npm agents, `entry_args` is the script prefix already
included there and is separately useful for native subcommands. For example,
MiniMax Code's registry launcher expects `node acp.js acp`. Its first handshake
can precede the main package download. This verifies launcher health only.
Agent dispatch also needs the [path-bound login](#login-state-one-per-host--installation)
on an updated Linux Host with bubblewrap.

`DELETE .../installations/:runtimeKey/:installation` sends
`uninstall_tool`; only a managed copy can be removed.

`uvx` tools install at the final path because their launchers contain absolute
paths. A same-version reinstall keeps the previous tree in `.replaced` until
initialization, probes and the final manifest write all succeed; failure before
that point restores the previous tree. Old-version pruning happens after the
manifest is committed. A cleanup failure is logged and preserves the usable
new installation.

An install of a *different* version is an upgrade, and an upgrade replaces the
runtime every Run of that Agent is talking to. So the daemon drains that
adapter's Runs first and, if the drain does not converge inside five minutes,
refuses the upgrade rather than killing anything — "still in use" is an
ordinary answer here, not a fault. It then keeps exactly one previous version
directory (ADR 0016 §9). Both versions use the same managed HOME: login, native
history, Skills and configuration survive upgrade, reinstall and pruning.
`POST .../installations/:runtimeKey/rollback` (`rollback_tool`) drains the same
way, deletes the current binaries, and promotes the previous version without
rewinding user data. The host reports only the current
copy plus `rollback_version`, so an Agent has one version per host and one
place to undo it. During a replacement — install, rollback or removal — that
adapter's door is held closed on the host: a launch, a `command_run` that uses
it and a usage probe are all refused with "being upgraded, retry in a moment"
rather than started against a directory about to be renamed away. Draining
alone would not do it, because a drain reports quiet and the download that
follows takes long enough for the next dispatch to arrive.
A `command_run` can use a runtime in two ways, and a replacement waits for
either as for a Run. `runtime_key` is the runtime it starts. It always counts,
also for a native command and for `own`: the door is per runtime, not per copy.
`runtime_tree_key` with `runtime_installation` names a copy for its versioned
tree alone, without changing the argv. It counts only when the command's
namespace binds that managed tree: on a strict Host, or on a paired one when the
workspace or an attachment is read-only. For a native command or `own` nothing
is bound, so this pair neither delays a replacement nor gets the command
refused. The verification executor (`runs/verification/hostCommandExecutor.ts`)
sends a direct argv with only this second pair, for the copy of the Run being
checked.
Runtime artifact downloads stream into a temporary file, using one request
while it succeeds. A broken connection retries within the bounded download
deadline, resuming from the last written byte when a checksum or HTTP validator
can protect the join; a publisher that ignores Range starts a fresh copy.
Every retry repeats the guarded HTTPS/redirect/address checks. The shorter
inactivity timeout resets on each received chunk, and the verified file is
renamed into place only after the complete transfer and optional SHA-256 check.
The control plane's install wait also covers the download budget and health
check.

The built-in Host also carries the instance-admin-selected network transport on
`install_tool`; paired Hosts use direct download. `direct` keeps public-address
pinning. `system_tun` accepts only hostname fake-IP answers with no real
private/internal answer, and pins the selected fake address for the TUN.
`http_proxy` uses the configured HTTP(S) CONNECT proxy unless a NO_PROXY
exception selects direct; the upstream proxy owns final DNS resolution.
Non-direct binary downloads require a pinned SHA-256. A saved mode change
applies to the next install request, including an explicit OpenCode retry.

**The Server Runtime bootstraps a managed copy and preserves administrator upgrades.**
`hosts/serverOpenCodeProvisioner.ts` runs every 15s
(`scheduler/backgroundServices.ts`) and initializes OpenCode from the resolved ACP registry, through the
same `install_tool` lifecycle a paired host's owner triggers by hand — there is
no second, Server-direct installer. Desired state lives in
`host_runtime_provisioning` (`hosts/runtimeProvisioningRepository.ts`), and
`claim()` is an atomic `queued → installing` transition so only one process
owns an install. The owner then *heartbeats* that claim on every later tick
while it waits on the daemon, because `last_attempt_at` would otherwise only
record when the install began, and a long install would be indistinguishable
from one whose process died — a second Server process would fail it out from
under its owner. `running` and the owned claim are per-instance, so there is
exactly one provisioner per process (`sharedServerOpenCodeProvisioner`): the
scheduler builds it and the admin retry route *wakes* it rather than building
a one-shot instance whose claim nothing would then heartbeat.
Only a claim that has gone `INSTALL_HEARTBEAT_STALE_MS` without a heartbeat is
declared interrupted, and the placeholder that leaves behind is the one error
message the daemon's real answer is allowed to replace; every other failure
stays sticky until an explicit administrator retry or a new initialization target.
An existing ACP-healthy copy is adopted as the desired version, so reconciliation
never upgrades or downgrades an administrator-selected installation. A paired
host is never provisioned this way: the reconciler resolves the built-in host
by authority and refuses to write desired state for anything else.

The states are `queued → installing → ready | failed`, and only `failed` is
retryable: `retry()` moves `failed → queued` and nothing else, so a `ready` or
`installing` row answers the route with 409. Two routes expose the row, both in
`hosts/routes.ts` and both 404 on a host that is not `kind = 'server'`:

- `GET /api/v1/hosts/:hostId/runtime-provisioning/opencode` — the
  `serverOpenCodeProvisioningStatus` projection: installation state, desired /
  installed / active version, error, attempt count, and the active copy's
  native-login account summary.
- `POST /api/v1/hosts/:hostId/runtime-provisioning/opencode/retry` — host-owner
  (built-in allowed); requeues a failed row, wakes the process-wide
  provisioner for one reconcile, answers 202.

**A version becomes active only after it answers ACP.** `complete()` is
reached only when the host reports `managed:<desired version>` with
`health_check_protocol === "acp"`; a copy that installed but does not speak ACP
leaves the row short of `ready`, and a `ready` row whose healthy copy has
disappeared is requeued for another health check rather than trusted. That same
transaction is what activates the version for Agents: under `FOR UPDATE` it
writes `state = 'ready'` plus `installed_version`, repoints
`agent_runtime_profiles.runtime_installation` from `managed:pending` (and from
the previous `managed:<version>` for a default Profile) to the new copy, and
records one `host_runtime_changes` row only when the version actually changed.
The previous version directory stays on disk under the daemon's one-previous
rule, so `POST .../installations/opencode/rollback` remains the undo.

**Both Host kinds use the same upgrade distribution.**
`runtimeProbes.ts` resolves the ACP registry entry for managed copies on both
built-in and paired Hosts. `runtimeAdapters/opencodeRelease.ts` is only a
verified offline bootstrap fallback when OpenCode has no registry entry; it is
not a version lock. Instance administrators upgrade and roll back Server
OpenCode through the same Host controls and `install_tool` lifecycle as paired
Host owners. The required bootstrap copy cannot be removed from that card.

The native CLI version is separate from the repository ACP bridge version.
Managed CLI updates stage an official npm release under the installation's
`native-cli/` directory. The verified executable is selected through the
manifest, shared by execution, login and usage probes. The manifest retains
one previous native executable for rollback; the bridge follows the Host build.

Install, upgrade, rollback and removal are recorded in
`host_runtime_changes` and listed on the Updates page
(`GET /api/v1/hosts/runtime-changes`); `hosts/usageService.ts`'s
`recordHostRuntimeChange` is the one writer, used by the routes and by the
provisioner's own completion transaction alike. The host's own report stays the
authority on what is installed now.

**Installation readiness gates the Server Runtime only.** A route candidate is
admitted only when its Profile's runtime installation is healthy *on the
built-in host* (`routing/repository.ts`'s `hostInstallationReady` short-circuits
for any other host kind). A paired Host's runtime lifecycle belongs to its
owner, not to the control plane: nothing here knows when they will install or
upgrade a copy, and refusing a Profile because the machine is currently offline
or a version behind would make routing guess at someone else's machine. The
cost of that asymmetry is explicit — a Profile naming a `managed:x` copy the
paired Host does not have passes admission and fails at launch, where the host
itself answers.
Codex and Claude bridges come from the repository release catalog and the
Host's matching adapter pack. Initial managed installation selects that catalog;
users manage native CLI versions independently. Personal PATH copies retain the
fixed own-update recipes. Managed copies use `managed_cli` update/rollback frames,
which stage official npm packages and verify native version and isolated ACP
initialization with an existing temporary CLI config directory before atomic
manifest promotion. The same native executable is
used for execution, login, logout and quota probes. The installation id, stable
HOME and conversation bindings remain unchanged. Native CLI changes are recorded
in `host_runtime_changes`; ACP identities remain available in diagnostics.

OpenCode and Registry Agent packages use the Registry cache and explicit package
installation, upgrade and rollback lifecycle. Their `expected_version` guard
rejects stale install requests before dispatch. Registry enablement does not
expose Rainver's internal Codex/Claude bridges as separate Agents. Ownership,
runtime draining, atomic promotion, health checks and state isolation apply to
both kinds of installation.


The stable HOME protects files, not a vendor guarantee that older binaries can
read newer session formats.

Rollback is kept under an Agent's More → Version management, alongside the current
and previous ACP versions. Keeping the previous binaries has no time-based expiry
and does not add a permanent rollback action to the main row.

Managed package versions follow the Host's current installation. On an admitted
heartbeat, `managedRuntimeBindings.ts` synchronizes live Agent runtime profiles and
active/reset Host threads in the same transaction as the Host capability update.
Only one unambiguous current managed copy with a matching version/id and ACP
health proof qualifies. Pending provisioning, absent/unverified copies and revoked
Hosts do not move bindings. Scope is the same Host/runtime and stable managed HOME;
own copies, other Hosts, closed threads and Run snapshots remain unchanged. Native
session ids, context digests, accounts, backend/provider snapshots and workspaces
are preserved. Newly routed Runs snapshot the new concrete version; rollback uses
the same synchronization, and ordinary heartbeats after an upgrade reconcile live
bindings without a historical-data rewrite or a migration. Existing saved-model
reconciliation and native-session-invalid/reset handling continue to apply.

**Subscription quota.** `usage_probe { runtime_key, installation, login,
timeout_seconds }` asks a host what one copy has left; the daemon reads that
copy's own login and answers `usage_probe_result { quota }` — percentages,
reset text, and a reason when it could not read one. Never the credential, and
never a path on the host: the reason passes `sanitizeFailure`, so vendor stderr
or a spawn error names neither the copy nor its login file.
Claude's quota check reads the OAuth usage endpoint without renewing credentials.
As in [Orca's Claude usage reader](https://github.com/stablyai/orca/blob/1e049d4b4dd0f4e8250b515b7a0b490ad8e81de5/src/main/rate-limits/providers/claude/claude-active-usage-fetch.ts),
the endpoint can accept a token past its locally recorded expiry. If it rejects
an expired token, scheduled checks hold the rejection for that token for an hour.
A changed token or explicit refresh allows another read. A renewable stale token
keeps the previous measurement and shows that usage updates on the next Claude
run. Revoked or nonrenewable credentials require sign-in. The endpoint's
`limits[]` rows supply the meter kind, measured percentage, reset and model or
surface display name. Model-scoped weekly limits such as Fable stay independent
from the account-wide week. Native rows take precedence over flat fields; the
parser also accepts the SDK's `rate_limits.model_scoped` shape and flat OAuth
windows. No additional Claude process or model request is needed. Codex's probe
runs `codex -s read-only -a never app-server` and asks
`account/rateLimits/read`, recovering the numbers from the refusal an
over-limit account gets. Antigravity uses a short-lived native CLI process on
the selected installation’s HOME and the documented `--settings` /
[`statusLine` JSON contract](https://antigravity.google/docs/cli/statusline/).
The native CLI fetches quotas and owns credential refresh. A quota probe sends no prompt
and launches no model request. Its temporary status-line collector persists only
bounded quota buckets, discarding account and conversation fields. The Host
normalizes the native `remaining_fraction` and `reset_time` measurements and
removes the collector and native probe logs after process cleanup. A per-child
`AGY_CLI_DISABLE_AUTO_UPDATE=true` prevents quota checks updating the managed CLI.
Missing login, unavailable native measurements and an unsupported terminal
utility remain explicit unavailable results; direct Cloud Code HTTP is not a
fallback.

Google may hold an account back until its owner verifies it: the login is good,
yet every request is refused with `VALIDATION_REQUIRED`, and signing in again
changes nothing. The CLI writes the reason and the verification link only to its
own log, which the probe reads before it is removed
(`parseAntigravityVerification`). The reading is then `error:
account_verification_required` with `verification_url`, accepted at every
boundary only as an `https://accounts.google.com` page. It replaces an earlier
reading, is never logged, and is returned only to those who may manage the Host:
on the Host's row, the Usage page and the conversation's accounts. A new reading
after the verification clears it.

The status-line contract gives the Host structured measurements without parsing
terminal output. QuotaKit was evaluated, but the native CLI already supplies
the lifecycle and keeps credential refresh with the selected installation.

Cursor on Linux uses the same quota probe and the selected installation's CLI
login path from the adapter state boundary. Cursor 2026.11.22's machine-readable
`status` and `about` output
does not include a quota meter. The Host validates the local access token's
shape and expiry, then reads the fixed Cursor `/api/usage-summary` endpoint
using the [documented CodexBar Linux CLI credential format](https://raw.githubusercontent.com/steipete/CodexBar/main/docs/cursor.md).
The request forbids redirects and uses one installation login, without an
alternate account or browser credential. Login changes during the probe
invalidate the observation. A valid access token within one minute of expiry,
including an expired token, makes the probe temporarily unavailable. The CLI
owns refresh and the cache retains the previous reading and its timestamp.
The response contributes a named billing-cycle meter from `individualUsage.plan`.
Every successful summary reads the same response's `billingCycleStart` and
`billingCycleEnd`. A valid current pair adds optional UTC `starts_at` to the
window alongside its reset. A missing or invalid start leaves the countdown
alone. Old Host versions continue to work without the field.
Combined usage and on-demand spending are excluded. A missing plan measurement
or an already-ended billing cycle yields an unavailable refresh. Quotas remain
scoped to the installation and support display and refresh. Cursor's declared
`admission: "display"` keeps it out of Room admission and refusal handling.
This reuses the existing Host quota protocol and canonical quota projection
without adding a dependency.

Named optional quota windows preserve model-family labels, measured used
percentages and resets end to end (wire, cache and host card). Antigravity’s
known native bucket IDs have display labels for Gemini, Claude / GPT and
Gemini 4 Argon, with five-hour or weekly windows. The ordinary Gemini label
represents the overall Gemini quota pool. The Argon weekly bucket stays separate
from the ordinary Gemini weekly bucket. Display names never replace bucket
identities or alter their measurements; unrecognized buckets remain
visible with the supplied name. Claude OAuth
includes independent windows such as Fable alongside account-wide windows;
unknown model-window keys matching the vendor time-window convention are retained.
Antigravity aggregate session/week fields take the highest measured usage only
among explicit matching cadences; model buckets without a cadence stay named-only.
Which runtimes have a reader is declared once, in `@rainver/protocol`'s
`SUBSCRIPTION_USAGE_PROBES` (`packages/protocol/src/subscriptionUsageProbes.ts`),
shared by the control plane and the daemon. Each entry separates the runtime
(`runtime_key`), the Host-side probe (`claude_oauth_usage`, `codex_app_server`,
`antigravity_status_line`, `cursor_usage_summary`; `usageProbe.ts` dispatches
on it) and the billing account (`billing_product`/`billing_name`, used for pool
labels). Its `admission` is `readings_and_refusals` for Claude Code and Codex
(readings and same-login CLI refusals hold Agent-triggered turns),
`readings` for Antigravity (model-scoped refusals stay with the Run) and
`display` for Cursor (shown and refreshed, never an admission input). Only
Claude declares `force_refresh` and `model_windows: "retain"`. The
`hosts/capabilities.ts` helpers (`hasSubscriptionQuota`,
`hasSubscriptionQuotaAdmission`, `hasSubscriptionRefusalAdmission`) read only
this table; there is no second runtime list, and adapter specs carry no probe
flag. The wire stays keyed by `runtime_key`, so older Hosts and control planes
keep working for every runtime both know.

A runtime without a declared reader is never probed: the control plane refuses
`refreshHostUsage` with 422 before asking a Host and writes no cache row, and
the daemon answers "no subscription quota" without reading the copy's login or
launching its CLI. `GET /api/v1/hosts/subscription-usage` lists such installed
copies in `unsupported` under the same Host read gate as the pools; they never
join a pool, the sweep or a Room admission. The Usage page labels them
"No CLI quota reader" with a Command Center link and no meter, or, when the
Host's manager linked the copy to one of their own API plan connections, names
that source with an anchor to its plan card ([Provider Policy](provider-policy.md#api-subscription-plan-quota),
"CLI quota sources"). A link never adds a reader, probe, pool or admission input.

MiniMax Code (`acp_minimax_code`, 0.8.8) is reviewed and has no reader. Its
ACP launcher and protocol expose no quota. The full CLI's own `/usage` reads Token Plan remains
through undocumented account endpoints (`agent.minimaxi.com` /
`www.minimaxi.com` `.../coding_plan/remains`) with the managed-login OAuth
token, after a multi-step workspace/membership/group lookup. That is no stable
contract. The documented Token Plan endpoint used by
`providers/planUsage` needs a Token Plan API key, which is a ModelProvider
credential rather than this CLI login, so it is not borrowed. An installation with only `auth-state.json`
and no `auth.json` has no managed login at all. Until MiniMax publishes a
supported quota interface for the CLI login, the copy stays unsupported
rather than showing guessed or zero usage; its manager may explicitly link it
to their own Token Plan connection as its stated billing source (read on the
control plane by `providers/planUsage`, never through the Host). Per-copy
generations rotate under the Host row lock on complete inventory changes.
The [plan link rules](provider-policy.md) also recognize continuous managed
upgrades and rollbacks through `managedPlanContinuity.ts`. The command journal
distinguishes package replacements from PATH updates and native CLI updates
that share the runtime change log. This leaves session generation checks,
dispatch, login and native quota probes unchanged. The control plane caches the answer in
`host_runtime_usage` and folds in the live reading a finished Run carries
back, and shows it beside the copy on the host card. The scheduler task
`host_usage_quota_refresh` runs the regular sweep. Every
15 minutes (`HOST_USAGE_REFRESH_INTERVAL_SECONDS`) it asks each logged-in copy
on each online host once, skipping a copy whose reading is younger than half
that (`HOST_USAGE_SWEEP_FRESH_MS` — the gate, the Usage page or a Run just read
it); a transient failure keeps its original clock and is retried next pass.
"Younger" is the oldest account-wide window clock (`quota.window_checked_at`),
not the row's `checked_at`: a Run's live reading updates one window and moves
`checked_at`, so Runs refreshing only the session window never postpone the
sweep's real reading of the week (model-specific windows keep their own clocks
and are not counted).
Its scope is one copy under one login generation, the cache key every reader
shares: any number of conversations, discussion headers and cards on that
login read the same row and never probe, and a pass that meets an explicit
refresh joins its in-flight request. The same account on two Hosts is two
copies, each asked once per pass; readings are never copied between Hosts.
Once per minute `host_claude_quota_reset` checks cached Claude reset boundaries
crossed since its last pass (up to 15 minutes back on startup). Each eligible
online installation gets one non-forced check for all newly elapsed windows
whose measurement predates the boundary. It joins existing in-flight probes and
respects token backoff. A failure waits for the regular sweep.
Live Claude readings update that account-wide cache only for the exact
`five_hour` and `seven_day` windows. Model-specific windows such as
`seven_day_fable`, and other unrecognised window names, do not overwrite the
account percentages, reset times, or account cache freshness. Recognized
model-specific five-hour/seven-day readings are retained as separate named
windows for detail display; arbitrary unknown window types remain ignored.
`GET /api/v1/hosts/:hostId/usage` is a cache read; `POST
.../installations/:runtimeKey/:installation/usage` probes just that Host and
installation. A manual account refresh in Usage or Conversation uses one
connection and then re-reads cached readings for display. A single-account
refresh shows progress on its own card. One gate reads
the cache: an Agent-triggered Room turn waits while its login is past the
Space's `subscription_quota.reserve_pct` (`rooms/quotaGate.ts`, `modules/rooms.md`
"Subscription quota gate"), probing first when the reading is older than a
minute (the one-minute freshness and that probe live in
`rooms/subscriptionLogins.ts`; a safety check at admission, independent of
the 15-minute display sweep). Every probe — page, per-pool button, sweep or
gate — follows one rule (`usageFailureEndsReading` in `hosts/usageService.ts`):
a transient answer ("offline", "did not answer in time", "unreachable", an
upgrade in progress, vendor 429/5xx, or unrecognised text) keeps a readable
cached reading, its account grouping and its original measurement clock, and
only records the failure in `quota_json.error`; a login, entitlement or
installation answer (not logged in, expired, missing scope, vendor 401/403,
copy removed) or an explicit `account: null` (login changed under the probe)
replaces it. The gate takes its own probe's answer either way: a transient one
comes back as the kept reading, an ending one as no window; only a probe past
the gate's five-second deadline or one that failed outright leaves the cached
number deciding, and a probe superseded by a login change (409) makes the gate
re-read the invalidated cache. Concurrent probes of one copy under one login
generation share a single in-flight request; a login/logout starts a new one. A
probe never writes the cache of a host revoked while it ran: the cache write
holds the host row `FOR SHARE` (after the copy's advisory lock) until it
commits, so a concurrent revoke either commits first and the write is refused,
or waits for the write. The per-copy
refresh route authorizes the caller, the host and the copy again after the
probe returns, so a session, instance-admin role, host or copy lost meanwhile
gets the refusal a new request would, not the account. The
host's own usage endpoint is its owner's; a Room shows more widely only what
its conversations run on: any member of the Room reads, for the logins its
Agents run on in that conversation, the window's percentage and reset time
under the label "Runtime · Host (installation)" (`GET …/conversations/:id/quota`,
a discussion's cost lines) — the account window is what a discussion's header
must show, and it carries no credential or account identity.

What a dispatch may choose is decided where dispatch is validated — the
admission resolves the backend and refuses an unusable one, so the caller
finds out on the request it is waiting for rather than on someone's laptop
minutes later. Admission does not publish a separate option-list endpoint.

A thread pins its copy (`host_threads.runtime_installation`, default
`own`) the way it pins its adapter: own and managed copies have separate
login state. A new thread takes the selected Runtime Profile's
`runtime_installation`, which Task and Conversation admission refuse if the
Host does not report it; a Task request may not name an `installation`
itself (422). A managed upgrade or rollback moves live pins (above).
Otherwise a dispatch whose Profile names another copy than the thread's is
refused, unless a Conversation first replaced the thread, for
[a Profile edit](#the-runtime-profile-one-per-agent--container) or
[another account](#several-accounts-for-one-copy).

`routeRun` checks the pin again and writes the thread's copy, or the
Profile's for a Run without a thread, to the Run's
`runtime_profile_snapshot_json`. `dispatchInstallation` picks the copy the
launch frame names: an `installation` a Run still carries in
`model_override_json`, else the snapshot's, else `own`. `createQueuedRun`
drops that key from the override it is given. The daemon launches a managed
copy from its manifest; for the `HOME` a Run gets, see
[one profile per Agent × container](#the-runtime-profile-one-per-agent--container).

**Login** follows the runtime's declared mechanism: `GET
/api/v1/hosts/:hostId/installations/:runtimeKey/:installation/login/stream`
(host owner, SSE) opens `login_open` on the daemon. Built-ins with an explicit
login spec continue to run that command. Otherwise every method returned by
ACP `initialize.authMethods` is exposed without a vendor allowlist: missing
type is normalized to Agent Auth, which invokes ACP `authenticate` with the
advertised method id; Terminal Auth appends the advertised args and env to
the installed Agent's normal command and runs it to completion before the
capability is probed again. An ACP or CLI login that fails or is abandoned
reports an unknown login state, since an earlier login may still be there; the
next probe says which. The daemon advertises ACP Terminal Auth only when
the host can actually provide the required PTY. Terminal commands use a PTY
from `script(1)` (no native addon on the host; Windows does not provide that PTY), with `HOME`
set to that copy's home and the same per-runtime vendor credential filter a
Run uses (`clearVendorCredentialEnv`), so leftover `ANTHROPIC_*` / `CLAUDE_*`
/ `CODEX_*` keys cannot divert the login onto an API account. Output comes back as
`login_output` frames (`{ type: "output" }` on the stream, rendered as-is by
the browser's terminal emulator, escape codes included; http(s) URLs in it
are clickable through the web-links addon); typed text goes
through `POST .../login/input` →
`login_input` — a real terminal in the browser (`LoginTerminalView`, xterm.js,
loaded on first use) renders the PTY stream and sends every keystroke as the
byte sequence a terminal would, so vendor pickers such as `opencode auth
login` work with arrow keys and Enter; keystrokes are sent one request each,
chained to keep their order. Input is bounded at three points that do not
rely on each other: the wire schema and the route cap one message at
`LOGIN_INPUT_MAX_CHARS` (4096, 413 above it), and the daemon's session
admits input through a token bucket (32 KiB burst, 8 KiB/s) — a too-fast
frame is dropped with a one-line notice and the session goes on — and a
256 KiB lifetime budget, which ends the session with a visible reason.
Known limits: the grid is fixed at `LOGIN_TERMINAL_COLS × LOGIN_TERMINAL_ROWS`
at both ends (no resize frame yet; `script(1)` gives the daemon no PTY fd to
resize), so the browser scrolls sideways when the card is narrower; and input
travels one authenticated request per batch of keystrokes rather than over a
socket. The daemon bounds it.
None of that is an authorization boundary — stdin reaches only the fixed
login program the adapter spec names, behind `exec`, so there is never a
shell to type into — it bounds the channel to what a keyboard can produce;
the command's exit is `login_exit { exit_code, logged_in }`,
after which the daemon clears that copy's ACP capability cache and heartbeats
so both `installations[].logged_in` and its advertised auth methods are current.
The adapter's optional login `env` applies only to that login/logout subprocess,
after credential filtering. Claude declares `DISABLE_AUTOUPDATER=1` so leaving
its login PTY cannot interrupt a background replacement of the user's CLI.
The current adapter login spec takes precedence over a saved managed manifest.
Its optional `verification_command` / `managed_verification_command` must pass
the bounded program-version check before a credential-present login is reported
successful. Failure retains the credential file, prints an installation-repair
message and reports unknown login state rather than claiming success. The
runtime remains held against replacement until verification finishes. Existing
Hosts need the updated daemon and control-plane login spec for these guards.
An Agent Auth login is protocol-driven and often turns on a browser round
trip the person completes elsewhere (Antigravity prints a Google OAuth URL
and waits for the redirect to a loopback port of its own process), so the
daemon does not kill it when the stream that opened it closes: the session
is detached and allowed to finish within a bounded grace (5 minutes, the
flow's own limit), after which it is ended; a completion meanwhile still
clears the copy's capability cache and heartbeats, so the card updates. Such
a flow's redirect goes to `127.0.0.1:<port>` *on the host*, which a browser
on another device cannot reach (Rainver is normally used over the network):
the daemon reads the port from the authorization URL's `redirect_uri` the
Agent printed and sends `login_callback_wanted { port, authorize_url }`; the
login panel shows authorization steps above collapsible terminal details, with
shared controls and a stacked mobile form. It retains the submitted address
while waiting for Agent confirmation, supports resubmission, checks the announced
loopback port before sending, and offers restarting after failure or disconnection.
The panel offers the link and a field for the address the browser
lands on, which `POST …/login/callback { url }` relays as `login_callback`,
and the daemon makes that one request to the announced loopback port, path
and query as the browser had them. Both ends accept only a loopback URL on
that port; the address is never stored or logged, since its query carries
the one-time authorization code. For
the same reason the heartbeat options probe never calls `authenticate` on a
copy whose state boundary says its credential file is absent — that call
would start a login nobody asked for and then kill it — and reports such a
copy as not logged in with its methods intact; it authenticates only to
confirm a credential that is there, or when no boundary says where to look.
Some Agents advertise Agent Auth but wait indefinitely for credentials their
own CLI must create first (Cursor: `agent login`, then `authenticate` with
`cursor_login`). A managed installation without an explicit login spec is
probed with its fixed top-level `login --help`; when that succeeds, Rainver
reports a separate restricted **CLI login** compatibility capability without
altering any Agent Auth or Terminal Auth method the Agent advertised. In the
host card that copy shows **one** Log in — the CLI login, the step a person
has to do — and not the advertised Agent-Auth method beside it: that
handshake runs unattended afterwards, in the daemon's probe and in every Run
session (`cliConversationProtocol.ts` answers an authenticate-first
`session/new` with `authenticate` and reopens the session; a refused
`authenticate` fails the Run with a "log this Agent in on its host first"
error). Agents without the CLI fallback still show every method they
advertised. The login request selects either an ACP method id or this
Rainver-owned action, never a synthetic ACP method. It runs only that
installation's fixed executable entry plus the
`login` subcommand in the same isolated HOME; it accepts terminal input but
does not expose a shell or a remotely supplied command. A manifest keeps the
executable-entry prefix separate from ACP arguments, so this also works
for package-backed Agents. A manifest that omits `entry_args` is probed with
no prefix when its command is not Node. A Node manifest that omits
`entry_args` is not probed. Reinstall that copy so the manifest carries the
prefix. Do not guess a Node prefix. After five seconds without
an Agent Auth response, the stream points the user to CLI login instead of
appearing silently stuck. When neither an explicit adapter login command nor a
selected ACP method/CLI action exists, both the server route and daemon fail
closed; the login endpoint never falls back to a host shell.
One session per host × adapter × copy; a new stream supersedes the old, and a
closed stream sends `login_close`. This is the only login path there is — the
server-side login engine that once owned the server host's own profiles is
gone (ADR 0016 §7), and the built-in host logs in through this same terminal.
The daemon terminal never reads or copies credential contents.

**Guided sign-in (Codex, Claude Code, Antigravity).** A daemon that declares the
`guided_login` capability (`antigravity_guided_login` for Antigravity, which
came later) accepts `guided_flow` on the same login stream and,
instead of a terminal, sends typed prompts (`packages/protocol/src/guidedLogin.ts`).
Codex runs its own `codex app-server` and calls `account/login/start`:
`chatgptDeviceCode` always first. `chatgpt`, which ends on a loopback address
of the Host, starts only when the person says their browser runs on that Host;
a `localhost` address bar proves nothing, and a version without device codes
is reported (`unsupported`), never switched over. Claude Code runs its own
`claude auth login --claudeai` over plain pipes: the link that ends in a code
is read from its output, and `BROWSER` points at a scratch script that records
the loopback link instead of opening a window on the Host. The printed link is
taken in both official forms: older versions name the official code page
(`/oauth/code/callback`) in `redirect_uri`, newer ones (2.1.341 on) print a
short link on the official authorize page that names no return address. A link
that names any other address, or is not on an authorize path, is not offered. On the Host that
loopback callback finishes it; elsewhere the person enters the one code Claude
shows. Antigravity runs `agy acp --login` over plain pipes, or `agy login
--no-browser` while its newer kind of session is active: it prints a Google link
that ends on Google's own `antigravity.google/oauth-callback` page, which shows
the code. The person enters the code or that page's whole address; the browser
and the daemon each take the code out of it only when page and `state` are this
sign-in's (`codeOfReturnPage`), because the CLI itself treats any address as a
code. The ACP method `oauth-personal` needs a browser on the Host's own screen,
so the page offers the guided one in its place and keeps the CLI's terminal
method as the terminal. All run in the copy's login HOME, so the CLI alone receives and stores
the credential. The daemon, the server's login stream and the browser each
refuse a link that is not the vendor's official page (`isOfficialLoginPrompt`);
the server then closes the session and reports `unavailable`.

What the person brings back is either a code or an address, and the two never
mix (`looksLikeLoginAddress`): the page sends a code through `login/input` and
an address through `login/callback`, and the daemon judges an address that
arrives as input as an address too, so the CLI never receives one as a code.
A pasted return address is delivered only when it is the one this
authorization named in its `redirect_uri`: the same host as written
(`127.0.0.1`, `localhost` or `[::1]`), port, path and `state`, with a `code`
or `error`. The request goes to that host and port, and follows at most three
redirects within them, because Codex finishes on its own `/success` page. An
address that does not match, is refused (HTTP 400 and up) or cannot be reached,
and a code Claude could not read, come back as the same prompt with a `problem`,
so the person can correct it. After an accepted one the program has 90 seconds
to finish before the attempt ends as failed. A one-time code crosses the
existing owner/admin-gated channel once; it, the links and the program's own
response are never logged, and vendor output is shown only as a classified
outcome. After the vendor reports success the Host
re-reads the copy's login state, and only that answer marks it signed in.
When it cannot read the credential the state stays unknown (`logged_in: null`,
`not_verified`), never signed out. `unsupported` means the program itself said
it has no such login; one that did not start, answer or finish its support
check is `unavailable`, with its redacted reason, and can be retried. A cancel
stops the program first, waits for it to exit (bounded), then re-reads the
login and heartbeats, since the credential may have been stored just before;
the page therefore claims nothing about the copy after a cancel.
Refusal, expiry, cancel and a lost connection end the attempt; Retry starts a
new one. A daemon without the capability, or a CLI too old for it, offers the
terminal above, which stays one press away in every case.

A finished sign-in stays open and offers **New Agent with this**; each
installed copy's row has the same link. It carries only the Host, runtime and
copy names to [New Agent](agents.md#creating-an-agent-one-flow), which checks
them again.

It may **link** one owner's login file into that owner's Agent profiles on the
same machine (above) — the CLI opens its own file and the daemon never holds
the bytes.

**Logout and accounts.** `login_action=logout` runs the vendor's own logout
from the login spec (`logout_command`, or `managed_logout_command` inside a
managed tree: `claude /logout`, `codex logout`, `opencode auth logout`), or —
for a registry agent Rainver logs in through its fixed `<entry> login` — that
same entry's `logout`, or the copy's own where the Host reports
`logout_available` ([Antigravity](#antigravity-login-files)); anything else is
refused (422), never guessed. It runs
in the copy's HOME on the same PTY terminal, so OpenCode's picker over stored
providers works as the "remove one account" it is. A CLI whose credential
file holds several accounts declares `accounts_format` in its login spec
(`json_object_by_provider`, OpenCode's `auth.json`); the daemon reports each
copy's `accounts` as provider ids and credential kinds (`api`, `oauth`) and
never reads past the `type` field. OpenCode 2.x has no such file, so its copies
report no accounts ([Embedded logins](#embedded-logins-opencode-2x)). The host card shows such a copy as
`own · 1.18 · 2 providers` for OpenCode, counting distinct provider IDs from
stored accounts and reported provider/model choices. Opening the badge shows provider
IDs and CLI account status. The card labels its login as **Add
account** and its logout as **Remove account**; a single-account CLI keeps
**Log in / Log in again** (a login replaces the account) and gains **Log out**
while logged in.

Enabling a registry agent (`modules/acpAgents`, instance admin) publishes a
dynamic adapter `acp_<id>` (`runtimeAdapters/dynamicSpecs.ts`) whose command
is its adapter type and whose only copies are managed ones
(`remote_host_only`, low trust, `credential_mode: "cli_profile"`, so
`supportsRuntimeBackendMode` admits only `runtime_native`). Every process
loads the enabled set and the last stored registry answer before it listens
(`acpAgents/specRefresh.ts`; a Host connected earlier would not be asked about
these agents and would report their copies gone), then refreshes both every 60s,
reading the registry itself in the background. Disabling is refused (409)
while any host still reports a copy (`GET /api/v1/acp-agents` lists
`installed_on`), so nothing is orphaned on a machine and no pinned thread
stalls silently. Managed copies follow ADR 0016 §7; the
machine's own installs are never installed or reconfigured, and are upgraded
only by the owner's explicit `update_own_tool` request.

The installed list and registry catalog apply the same stable-version check
to managed upgrades. An unknown, current or newer reported copy prevents a
runtime-wide upgrade from being offered because it could replace that copy.
Ordinary managed tools apply the same stable comparison to both the initial
Host report and the refreshed row, so an older pinned catalog never offers
a downgrade as an update.
The built-in Server uses its OpenCode bootstrap release when the registry
has no release. Repository ACP bridges continue to compare the native CLI
version and use the separate managed CLI operation.

An installed registry Agent's row shows the available managed release on the
install action when the Host only reports an own copy. The row uses the same
release as the Agent catalog once loaded, and submits the displayed version
as the expected install version. Machine-owned registry binaries such as
Antigravity remain separate from this managed copy.

**Command Center layout** (`command_center/HostsPanel.tsx`, `HostSummaryList.tsx`,
`HostDetail.tsx`). The page is a list of the Hosts the person can see and the
detail of one of them. In this guide, "Host card" means that Host's detail.
- **List.** A flat execution-environment list, with the instance's own Host
  labelled "Built-in sandbox" first. Paired environments retain their names;
  their detail explains native execution with that environment's directories
  and permissions. Machine headings are not shown: machine records are not
  automatic same-device detection, and two Hosts need not mean two physical
  machines. No machine association or detection is added by this presentation.
  Each entry shows only what is already loaded: status, built-in or paired, environment,
  and problems known from the Host list, the Server provisioning read and
  reported Runtime logins. It never shows a person's tool account or sandbox
  state.
- **URL.** The Host is named in the URL as `?host=<id>`, optionally with
  `&section=runtime|cli|connection` (`hostLinks.ts` `commandCenterHostPath`).
  Selecting a Host pushes history.
  - With no Host named, the detail shows the built-in Host, or the first.
  - A named Host that is not in the list shows "This Host is not available"
    and nothing in its place; an offline Host is still shown.
- **One Host.** Its detail is the page, with no list.
- **Below `md`.** As in Agent Work, the list and an opened detail take turns,
  and Back returns focus to the Host it left. Choosing a Host whose list
  button then hides, including the default one already mounted, moves focus
  into its detail.
- **Detail lifecycle.** The detail is rendered once, keyed by Host and by how
  many times a named Host was left.
  - The 3 s list refresh only re-renders it.
  - Choosing another Host unmounts it, ending a login open there.
  - Leaving a named Host for the list (Back, or history) remounts it, even
    when the same Host stays the default, so nothing it had open runs on
    behind the list.
  - With no Host named, the default detail stays mounted but hidden; the first
    focus inside it names it in the URL, so resizing does not hide or end what
    is open.
- **Sections.** Every navigation that names `section=cli`, including history
  on the Host already shown, opens the CLI tools. A refresh never reopens them
  after the person closed them.
- **Detail groups.**
  - Agent Runtimes: the Server provisioning status, then "Installed copies".
  - CLI tools: closed unless the link names `cli`.
  - Connection and management: the built-in Host's isolation and capacity, or
    a paired Host's proxy address. Revoke sits in the detail header.
- **Links from elsewhere.** Links that know their Host open its detail: the
  conversation preflight's Host recovery and offline links, and the execution
  picker's provisioning-retry and sign-in links. Links that do not know a Host
  still open the overview.

In the UI this is host-major: each remote Host's detail
has an **Agent Runtimes** group ("Installed copies") listing only the agents that host has a copy of,
with source (`own`/`managed`), a cleaned version number that does not repeat
the Agent name, log-in / remove, and an "Add agent…"
picker that is one list, the ACP registry — nothing is shown above it as a
default: the builtin CLIs are ordinary registry entries there (mapped through
the spec's `registry_id`) and offer **Install** like any enabled agent. The card does not repeat the raw PATH runtime
inventory above this list (and does not surface the daemon's Git utility as an
Agent). The card presents Agent copies and host-local install/login state; it
has no Host-level ModelProvider selector or default. Backend selection belongs
to the Agent's Runtime Profile, and the runtime registry determines whether
that Profile may use a provider-backed mode. Login remains per installation
and is not a Host-wide ModelProvider default. The
picker lazily reads the registry for every host owner: search results remain
visible while installing and after installation, with explicit
**Installing…** and **Installed** states. A not-yet-enabled entry offers one
**Enable & install** action: the server first snapshots and enables it
instance-wide, then installs its managed copy on that host. An enabled entry
that is absent from this host offers **Install**. A failed install leaves the
successfully enabled catalog entry visible and reports the partial outcome;
the picker never sends an arbitrary registry distribution directly to the
daemon. A non-admin host owner sees only the entries that need no enabling —
the builtin CLIs and already-enabled agents. For everyone, the picker and its
search omit the compatibility entry `opencode-v2` (exact registry id) unless
this Host has it installed, where its upgrade and removal stay available. The
official `opencode` entry is the one to install; having it, or having
`opencode-v2` merely enabled or installed on another Host, does not bring the
compatibility entry back. The admin **ACP registry** panel still lists it. No agent is labelled "built-in": the builtin
CLIs and registry agents differ only in server-side capability (provider
binding and usage projections), which is not a Host concern. The Host owns
ACP launch and process lifecycle; the server owns policy and tool authority.

The instance admin's **ACP registry** panel on Instance Settings
(`modules/instance_settings/AcpRegistryPanel`) is the instance-wide management
surface: enabled agents (Disable, refused while installed anywhere) and a
registry search to Enable an entry without installing it on a particular
host. Installing one on a machine is still a host action, on the host card.

Direct Agent chat, Room, and Project sidecar expose the selected installation's
generic ACP options through the shared composer. The request stores selected
`{ id, type, value, category }`
entries as `model_override_json.acp_session_config`. The controller validates
each selection against `session/new`, applies them in category order (model,
mode, thought level, model config, then unknown), and requires every
`session/set_config_option` response to return the requested current value
before prompting. A Run whose selections came from saved settings rather than
its request carries `acp_session_config_source: "saved"`; for those the
controller can skip a non-model option or value the live session no longer
offers or does not apply, keeps the runtime default for that option, and lists it in the protocol result's
`dropped_session_config` instead of failing the Run. An option the runtime sends
without a `category` is compared as `category: null`, the shape the picker saves.
A saved toggle that is off is not reported when the current model has no such
toggle (Claude offers `fast` only on models that support it). A conversation’s model
stays in the request even when the Host’s cached picker omits it. If the live
session cannot honour it, the Run stops before prompting. Each response replaces the option snapshot because a model
change may change available reasoning levels. There are no `set_model`,
`set_effort`, `modes`, or vendor-config compatibility paths.

**Which model a run is recorded as having used is the server's own answer, not
the runtime's echo of it.** The controller takes `attributed_model` separately
from the model-category session selection because the two identifier spaces
can differ — Claude is told no model at all yet runs on one the server chose,
and OpenCode is asked for `<provider>/<model>` but runs on `<model>`.
Reading the echo instead reports an alias (`default`) on a fresh session and
the *previous* turn's model on a resumed one, which is precisely when the
answer matters.

ACP conversation runtimes use this controller. Provider-
bound Codex/OpenCode runs add their translated model as a normal model-category
selection. Claude remains environment-controlled because provider model names
do not share Claude ACP's alias namespace. Usage attribution remains the
server's resolved provider model rather than the runtime's display alias.

B67's remote enforcement point is that same spawn: for a bound run the daemon
rebuilds the environment from an **allowlist** rather than filtering a denylist
— B67 states the rule positively for a reason, and a denylist of vendor
prefixes lets `CLAUDE_CODE_OAUTH_TOKEN`, `XDG_DATA_HOME` (OpenCode's credential
store) and `NODE_OPTIONS` (which injects code into the runtime process) through.
A run on the machine's own login is governed by the other rule instead: it
keeps the machine's environment apart from `clearStateRootEnv`'s two sets, and
carries a runtime profile of its own — see "The runtime profile" above.

### Ordinary CLI tools (`hosts/ordinaryToolRoutes.ts`, daemon `src/ordinaryTools.ts`)

Ordinary CLIs are commands a person or Run uses directly (`git`, `curl`, `jq`,
`rg`, and the official Feishu/Lark `lark-cli`). They are not Agent Runtimes:
no RuntimeKey, no entry in `installations`, no runtime probe, no ACP health
check and no Runtime drain. The one catalog is
`packages/protocol/src/ordinaryTools.ts`. It fixes each tool's executable
basename and version argv, and holds the only managed recipe:
`lark-cli` 1.0.99 from the GitHub release `larksuite/cli` v1.0.99. Each
Linux/macOS x86_64/aarch64 archive is pinned by SHA-256. These hashes match the
release `checksums.txt` and the copy inside `@larksuite/cli@1.0.99`. Windows
and riscv64 are not offered. Basic commands are detect/register only; a
missing one shows as missing, and nothing is installed with sudo or a system
package manager.

**Scope and limits.**
- Installation is shared per Host; a login is per person (next section).
- Installing a tool logs nobody in, and a green Host status is not sandbox
  availability. Each is shown separately.
- "On by default" grants no Host, Project, network or external-write authority
  beyond the Run's own (B8A, B62–B64).
- Not part of this feature:
  - a bot identity, or any other account-holding service;
  - several accounts per person;
  - a tool market, or user-supplied install scripts or commands;
  - Sources use of these tools;
  - an enterprise credential platform.

The daemon reports `capabilities_json.ordinary_tools` (`protocol:
"ordinary-tools-v1"`, one entry per catalog tool: `available | missing |
broken`, source `managed | registered | path`, parsed and raw version,
managed copy and catalog version). A copy is chosen in that precedence. Paths
are not reported. Versions are cached by file identity, so heartbeats do not
spawn a command until a binary changes. State lives under
`<config dir>/ordinary-tools/` (`managed/<tool>/<version>/`,
`registrations.json`), separate from the ACP `tools/` tree. Later personal tool
state is outside `managed/`; removing a managed copy or a registration never
deletes it.

`ordinary_tool_request { operation }` carries only `install { tool_id,
version }`, `register { tool_id, path|null }` or `remove { tool_id, source }`
(strict schemas, plus the built-in Host's egress transport for install). The
daemon resolves the archive from its *own* compiled catalog. A version it does
not carry is refused with "update the Host first". Install downloads through
`downloadRuntimeArtifact` into `<version>.installing`, extracts with the shared
`extract`, and requires the executable to report exactly the pinned version
before promotion. A same-version reinstall sets the old tree aside as
`<version>.replaced` and restores it on failure. If restoring fails, the
returned error says so and the aside tree is kept. A daemon that stopped
between setting the tree aside and promoting the new one leaves the aside tree
with no `<version>`. The next report (a restart's first heartbeat) or the next
install restores that tree before anything is downloaded. A copy counts as
verified only when its manifest reads, its executable is executable, and the
fixed version command reports exactly the manifest's version. That probe runs
only in this recovery branch. A recovery tree is restored only when it
verifies. A `.replaced` is removed only when the `<version>` beside it verifies,
because that means it is the leftover of a completed promotion. In any other
case both trees are kept for inspection, whatever the installed manifest
claims. The tool reports `broken`, and an install fails before it downloads
anything. Recovery runs only while no
operation holds the tool, and an operation waits for a recovery already in
flight. Any failure leaves the current copy in use. A version command that
exits 0 and prints nothing, or only whitespace, counts as no version: it shows
`broken` and cannot be registered. Registration accepts
only an absolute path whose basename is the catalog executable, or a PATH
lookup by that name. The file must be executable and answer the fixed version
argv. All tools share `registrations.json`, so every read-modify-write of it is
serialized in the daemon process (the `config.ts` `updateConfig` discipline)
and staged under a unique temporary name that is removed if the write fails.
Nothing runs through a shell, and one operation per tool runs at a time
on the daemon and in the connection registry (`ordinary_tool_result`, 20-minute
ceiling, failed on disconnect).

REST (user session):

- `GET /api/v1/hosts/:hostId/ordinary-tools`: the built-in Host for any
  member, a paired Host for its owner only (404 otherwise).
  It returns `HostOrdinaryToolsResponse`:
  - `host_state` is `online | offline | update_required`.
  - `can_manage` is true for the instance admin on the built-in Host and for
    the owner on a paired Host.
  - `operations` lists the operations in flight.
  - One entry per catalog tool, with `host_status` (`unknown` before any
    report), `reported_live` (false for an offline Host's last report),
    `managed.{catalog_version, installed_version, installable,
    update_available}`, and `sandbox_status: "not_verified"`.
  - `account_status` is `not_verified` for an account tool and
    `not_applicable` otherwise. The list never states an account: each person's
    own state comes from the account endpoint below. `sandbox_status` stays
    `not_verified` until the external acceptance in the deferred register
    ("Ordinary CLI tools — external acceptance") has been performed.
- Management requests are [Host commands](#host-commands-hostshostcommandsts-hostcommandworkerts-daemon-srchostcommandjournalts)
  and require an `Idempotency-Key`. For all three, `lockManagedHost` requires
  the instance admin for the built-in Host or the owner for a paired Host
  (404 otherwise). The tool must be in the catalog and the Host's reported
  `platform` must be `linux` or `darwin` (macOS).
  - `POST …/ordinary-tools/:toolId/install` requires a managed recipe and
    pins the install or update to its catalog version.
  - `POST …/ordinary-tools/:toolId/register` accepts `{ path? }`. Omit `path`
    or pass `null` for a PATH lookup. A supplied string must be POSIX-absolute,
    NUL-free and at most 4096 characters. The control plane checks syntax
    only. The daemon resolves and verifies the executable (B64).
  - `DELETE …/ordinary-tools/:toolId?source=managed|registered` removes the
    managed copy or the registration, respectively.

  Invalid tool IDs, paths or sources, unsupported platforms and missing
  install recipes return 422 `operation_invalid_input`. A missing
  `ordinary_tools` report returns 409 `operation_conflict` with
  `error.metadata.code = host_update_required`. A new command of the same
  kind for the same Host and tool while one is active returns the same 409
  with `error.metadata.code = host_command_busy`. These refusals send no frame.

  Admission returns HTTP 202 even for an offline Host that passes the checks.
  The operation's `status: "succeeded"` means its `data` holds a `pending`
  command receipt. The client polls `GET /api/v1/hosts/:hostId/commands/:commandId`
  for the outcome. An unsent command waits while offline. At the ten-minute
  expiry check it fails with `host_offline` if still offline or
  `host_command_expired` if online but still unsent. A definitive
  `ordinary_tool_result` with `ok: false` yields `failed` with
  `error.code = host_command_failed` and the reason in `error.detail`.

The control plane enforces
[`MIN_HOST_DAEMON_VERSION`](../../server/src/modules/hosts/daemonCompatibility.ts)
at `hello`. For an admitted Host, ordinary-tool management checks for the
`capabilities_json.ordinary_tools` report. An online Host missing the report
shows `update_required` for ordinary tools. Daemon 0.4.5 first introduced the
report. Ordinary-tool operations are not recorded in `host_runtime_changes`,
because that history is keyed by RuntimeKey.

### Personal ordinary-tool accounts (`hosts/ordinaryToolAccountRoutes.ts`, daemon `src/ordinaryToolAccounts.ts`)

**Scope.** A personal account belongs to one Rainver user on one Host. That
person manages it; it is not Host management. On the built-in Host every
member manages only their own account and needs no instance-admin authority,
although installing the shared binary still does. On a paired Host only its
owner can reach it; anyone else, including the instance admin, gets 404.
Agent Runtime logins are unchanged: they remain per Host × installation with
their own HOME. The contract is `packages/protocol/src/ordinaryToolAccounts.ts`.
Its only account tool is the official `lark-cli` 1.0.99.

**Isolation.**
- The control plane derives an opaque `account_key` from the session user
  (`sha256("rainver-ordinary-tool-account\0" + userId)`, 40 hex characters).
  It never accepts a user, path, environment variable or argv from a client,
  and the daemon is never told the user id.
- The daemon maps the key to `<config dir>/ordinary-tool-state/<tool>/<key>/`
  with `home/`, `config/` and `data/` (mode 0700). The child runs with
  `HOME`, `LARKSUITE_CLI_CONFIG_DIR` and `LARKSUITE_CLI_DATA_DIR` pointing at
  those directories. On Linux the CLI keeps its master key and encrypted
  tokens in the data directory; HOME is set so nothing else lands in the
  daemon user's HOME.
- The child environment is an allowlist: PATH, locale, TZ, CA bundle and
  proxy variables. Provider API keys, inherited `LARKSUITE_CLI_*` credentials
  and the CLI's `OPENCLAW_*`/`HERMES_*`/`LARK_CHANNEL` workspace selectors never
  reach it (ADR 0008).
- The binary is shared. It is the P1 copy in use (managed > registered >
  PATH), taken through `leaseOrdinaryToolCommand`. While a lease is held,
  install, registration and removal of that tool are refused; while one of
  those runs, account commands are refused.
- **Linux only.** On macOS this lark-cli version keeps its master key in the
  system Keychain, outside the data directory, so users cannot be kept apart.
  The daemon reports `ordinary_tool_accounts.supported: false` with that
  reason, and nothing is attempted. Windows is likewise unsupported.

**Fixed commands, verified at tag v1.0.99.**
- `config init --new` is the official app setup. It prints a verification
  link on stderr, then `{"appId","appSecret":"****","brand"}`.
- `auth login --recommend --json` is the device flow. It emits a
  `device_authorization` event (link, user code, expiry), then
  `authorization_complete` or `authorization_failed`.
- `auth status [--verify]`. Only `identities.user` is read, so a ready bot
  identity never stands in for the person.
- `auth logout --json`. The CLI calls the token revocation endpoint and ignores
  its outcome, then removes the local token. Rainver reports `local_cleared`
  and `remote_revocation: "attempted_unconfirmed"`, never "revoked". The
  configuration and the account directories are kept.

**What leaves the Host.** Nothing is read from credential files, and no
command output is logged, stored, audited or forwarded beyond the protocol
fields:
- An `authorization` event, carrying an https link on `feishu.cn`,
  `larksuite.com` or `larkoffice.com`, a short alphanumeric user code and the
  expiry.
- An `exit` event with a fixed-text error.
- A status: state, user name, app id, brand, expiry times, `refresh_pending`
  and `verified`.

The states are `not_configured`, `not_logged_in`, `signed_in`, `expired`,
`verify_failed` and `error`. Other stdout/stderr content, including anything
token-like the CLI might print, is discarded rather than redacted. Neither
flow reads stdin, so there is no input channel.

**Sessions.**
- One action or session per `<tool>:<key>` at a time; a busy account answers
  `account_busy`.
- A new session for the same account supersedes the old one once it has
  stopped. The new session is registered before it starts waiting, so a close
  or a disconnect reaches it during the wait. If it is cancelled while
  waiting, it never takes the account, leases the tool or starts the CLI. When
  several requests wait on the same holder, only the newest stays in line and
  earlier waiters are cancelled. Cleanup removes only the claim, registration
  and place in line that the session itself holds.
- A session ends on cancel or superseding (`ordinary_account_session_close`),
  after 15 minutes (`timed_out`), on a daemon disconnect (all sessions are
  cancelled), or on CLI failure. SIGTERM is followed by SIGKILL after 3
  seconds.
- When a setup or login process ends, the daemon first reads the status again.
  Only after that status process has exited does it release the claim and the
  tool lease. A cancel that arrives during that read (close, superseding or a
  disconnect) ends the session as `cancelled` but still carries the status it
  read. A cancel does not undo an authorization the person has already
  completed, so the status may say `signed_in`. A successor starts only after
  that read finishes.
- On the control plane, sessions are registry entries bound to Host × user ×
  tool. A Host disconnect ends them with `host_disconnected`.

**REST** (user session; `:toolId` must be an account tool, otherwise 422):
- `GET /api/v1/hosts/:hostId/ordinary-tools/:toolId/account` returns
  `HostOrdinaryAccountResponse`: `availability` is
  `live | offline | update_required | unsupported | tool_unavailable | busy |
  error`, plus `status`, `session_active` and `sandbox_status: "not_verified"`.
  An older daemon is `update_required` and is sent nothing; its Runtimes and P1
  tools are unaffected.
- `POST …/account/verify` and `POST …/account/logout`.
- `GET …/account/session/stream?flow=init|login` is a server-sent event stream
  for the person who opened it, with the Runtime login stream's cross-site
  check. Its events are `{type:"authorization", url, user_code, expires_in}`
  and `{type:"exit", outcome, error, status}`. Closing the stream cancels the
  session.
- `POST …/account/session/cancel` cancels the caller's own session; there is
  no session id to name.

**Not performed (external acceptance).**
- A real login through the official flow is the person's own step. It
  requires the tenant or app prerequisites that `config init --new` and
  Feishu impose. Where those prerequisites are missing, the CLI's own refusal
  is what the person sees. Rainver has not performed such a login, nor
  observed real expiry, refresh or revocation.
- The engineering tests drive a stand-in CLI with the official argv and output
  shapes. They are not evidence of the real flow. What remains to be shown is
  recorded in the deferred register ("Ordinary CLI tools — external
  acceptance").

**Web presentation** (`apps/web/src/modules/command_center/cliTools/`). Each
Command Center Host detail (`HostDetail`) has a **CLI tools** group,
`HostCliToolsSection`. It is not offered for a Host that is still pairing or
has been revoked. It sits below the Host's Agent Runtimes and does not replace
them.

The section is closed by default, unless a link names `section=cli`, so the
Host list's 3 s refresh reads nothing for it. Its toggle carries
`aria-expanded` and names the Host. Opening it mounts `CliToolsPanel` for that
Host. The refresh does not remount the detail, so an open login session
survives it. The session ends, because the panel unmounts and aborts the
stream, when any of these happens:
- the section is closed;
- another Host is chosen;
- the Host is revoked.

The view does not decide permissions. It shows the actions the server's
`can_manage`, `availability` and `status` allow, and every refusal comes
from the server.

- **Tools** (`CliToolsPanel.tsx`, `GET /hosts/:id/ordinary-tools`):
  - Each tool is one row in the shape of the card's Agent rows (`HostAgentRow`):
    name, then state and actions on one line. Operation notes, the register
    form, messages and the account card go below that line.
  - Each catalog tool shows its status, source, version, and "Run sandbox: not
    verified".
  - Install, update and remove of the managed copy, and register and unregister of an
    existing command (optional absolute path only), appear only when the response's
    `can_manage` is true and the Host is online. The server re-checks every action.
  - Refusals are shown inline.
  - An action's own tool report (success or refusal `tool`) is shown on its row
    at once, as unconfirmed, ahead of the heartbeat-fed list (the same server
    record the account endpoint checks). The list is re-read every 3 s, at most
    10 times, until it shows the same state; that confirmation also makes the
    account card read again. If it never does, the row keeps the report and
    says the server has not recorded it, with Check again. It never reverts silently.
  - While the server reports an operation running (from any page), the list is
    re-read every 3 s until it ends. After it ends, the list is re-read every 3 s, at
    most 10 times, until the tool's state differs from what it was while running.
    Each step makes the account card read again. An unchanged state is not reported
    as a failure (a same-version reinstall changes nothing). At the bound, the row
    says the result has not shown up yet, with Check again.
  - Offline (last report), update-required and empty states are explicit. A failed
    tools list shows an error with Retry.
- **Account card** (`OrdinaryAccountCard.tsx`, `GET …/account`) shows the
  caller's own account for an account tool. It offers:
    - set up and log in (the SSE session stream, which shows the official link and code
      to this person only);
    - cancel (closing the stream cancels the session);
    - verify, and log out ("remote revocation attempted, not confirmed").
    - When the row's installed state changes (install, update, remove, register), or
      the list confirms it, the card quietly re-reads its account without remounting,
      so an open session stream is not closed.
    - An account that disagrees with the row (`tool_unavailable` for an installed
      tool, or still reachable for a removed one) is not shown. It is re-read every
      3 s, at most 10 times, then the card says it has not caught up and offers Retry.
    - Reads, verify/logout and a session's end share one generation counter: an
      action or session start invalidates reads already in flight, so a late read
      never overwrites a newer result. One action at a time; a re-read asked for
      during an action runs after it.
    - A `busy` account (or `session_active` from elsewhere) is re-read every 3 s, for
      example while a cancelled session finishes on the Host. A failed read, offline,
      error, or a live answer whose status is `error` (the Host could not read the
      account) is retried only by its Retry button.
    - Focus moves to Cancel when a session opens, and to the result message when the
      control that had focus disappears.
- **Host isolation.** Rows and account cards are keyed by Host and tool, and
  only the newest response for the Host is drawn. No user id is sent or shown.
- **API and copy.** `api/client.ts` `ordinaryToolsApi`;
  `i18n/cliToolsUi.{en,zh-CN}.ts`.

### Ordinary tools in Runs (`runs/ordinaryToolLaunch.ts`, daemon `src/ordinaryToolRunAccess.ts`)

A daemon that reports `capabilities_json.ordinary_tools_runs`
(`ordinary-tools-runs-v1`, daemon 0.4.7) receives an optional launch field,
`ordinary_tools: { accounts: [{ tool_id, account_key }] }`. Older daemons are
sent nothing, and their Runtimes are unaffected. "Older" is known only from a
Host read that succeeded. If that read fails, the adapter
(`remoteHostCliAdapter.ts`) fails the Run with `ordinary_tools_unavailable`
before any launch frame. A launch without the field would give a daemon that
supports it the machine's own `LARKSUITE_CLI_*` selection instead of a fresh
empty state. The message is fixed text with no database detail. Provider leases
already taken are revoked by the adapter's `finally`. The code is not in the
Supervisor's automatic-retry set, as with `host_trust_unavailable`; a retry of
the Run reads again. Ordinary tools are on by
default on every Host. There is no Project switch, and they grant nothing
beyond the Run's existing authority.

**Whose account.** The control plane alone decides, in `ordinaryToolsForLaunch`:
- The account key is derived from the Run's `instructed_by_user_id`: the sender
  of the message that created the Run (B8A). It is never the Room's creator,
  the Agent's owner or a client value.
- A Run with no instructing person gets `accounts: []`. Nothing is chosen in
  its place.
- A paired Host is sent a key only for its owner (B63).
- A Host that reports `ordinary_tool_accounts.supported: false` (macOS) gets
  no account.
- The key is the P2 derivation, and the frame never carries the user id.

**What the Agent is told.** One Run-control entry (source `ordinary_tools`) in the existing ACP
context names the tools the Host reported and their versions, and points to
`printenv RAINVER_ORDINARY_TOOLS`. When lark-cli is available, it also says:
- lark-cli acts as the person who asked for the work (`--as user`);
- never fall back to the bot identity;
- if lark-cli reports not configured or not logged in, ask that person to log
  in from the Host's CLI tools (its Command Center Host detail) rather than
  attempting the login.

The Agent uses its normal terminal. No new command tool is added.

**What a Run gets** (`prepareRunOrdinaryTools`, applied at the very end of
`launchRun`):
- **Strict namespace.**
  - Tools in the system roots (`/usr`, `/bin`, …) are already bound read-only.
    A copy counts as being there only when every **path component**
    resolves inside those roots (`resolvesWithin`). That covers directories as
    well as the file, every link target along the way, and the real path; the
    directories leading to a root are traversable. A `/usr/local/bin` link to
    `/opt/…` is `not_in_sandbox`, and so is a `/usr/local/bin` that links to
    `/opt/bridge` and from there back to `/usr/bin`, because `/opt/bridge` does
    not exist in the namespace. Rainver binds neither. A link between bound
    places (`/usr/sbin` → `bin`) stays visible. More than 40 links fails closed.
  - A Rainver-managed copy's version directory is bound read-only and put first
    on PATH.
  - A registered copy outside the system roots is **not** bound, because its
    dependency closure is unknown. It is reported as `not_in_sandbox`, and no
    account is offered without a usable lark-cli.
  - The account's `config/` and `data/` directories are bound read-write at
    their own paths, so the CLI's own refresh and its cross-process refresh
    lock (`<config>/locks`) persist in place. They are not copied.
  - Not bound: other users' state, the account's `home/`, the daemon's
    configuration, `ordinary-tool-state/` as a whole, and the Host user's HOME.
    The Run keeps `runs/<id>/home` and its runtime profile.
- **No personal account** (`none`, `busy`, `unsupported`, `tool_unavailable`).
  The Run still receives an explicit `LARKSUITE_CLI_CONFIG_DIR` and
  `LARKSUITE_CLI_DATA_DIR`. They point at empty directories created fresh for
  this launch attempt: `mkdtemp` makes `runs/<id>/ordinary-tools-XXXXXX/` inside
  the Run directory, which must be a plain directory and not a link. The
  directories are bound read-write in a strict namespace. Nothing an earlier
  attempt of the same Run left there — files or links — is reused. lark-cli
  then reports itself not configured instead of falling back to the Host
  user's default `~/.lark-cli` login or anyone else's state. The Runtime HOME
  and profile are unchanged, and the directories go with the Run directory.
- **Trusted Host.** The Run uses the copy where it is. A managed or registered
  directory is put first on PATH. There is no namespace and no isolation
  claim; the owner's machine is the owner's.
- **Environment.** Inherited `LARKSUITE_CLI_*`, `OPENCLAW_*`, `HERMES_*` and
  `LARK_CHANNEL` are removed from the final environment in both modes. The
  account's `LARKSUITE_CLI_CONFIG_DIR` and `LARKSUITE_CLI_DATA_DIR` are applied
  last, plus `LARKSUITE_CLI_NO_SKILLS_NOTIFIER=1`. Provider keys still follow
  the strict allowlist or provider binding as before.
- **`RAINVER_ORDINARY_TOOLS`.** The tool states are `available`, `missing` or
  `not_in_sandbox`. The account state is `personal`, `none`, `busy`,
  `unsupported` or `tool_unavailable`. It contains no path and no credential.

**Lifetime and conflicts.**
- The lark-cli lease (P1) and an account use are held on the launch hold.
  When the launch never spawned, `handleLaunch` releases them. Otherwise, for
  a Run with ordinary tools, the child `close` handler first **awaits**
  `settleProcessGroup` (`processGroup.ts`) until the rest of the Run's detached
  process group is confirmed gone. Only after that do the following happen, in
  their usual order: the tool and account are released, the workspace diff is
  taken, the Location leases go to the next writer, the uploads are made, the
  run directory is removed, and `complete` is sent. A background command's last
  write is therefore in the Run's diff.

  If the group **cannot be confirmed gone** (`settleProcessGroup` fails), the
  attempt takes a separate failure exit and does none of the above:
  - no diff or output upload;
  - no Location handover, no tool or account release and no egress revoke;
  - its run directory is kept.
  It sends `complete` with `exit_code: 1` and an explicit error, logs the
  process group and run directory locally, and is recorded in `unsettledRuns`.
  That record:
  - excludes its directory from the reconnect sweep, from a later attempt's
    directory removal and from the revoked-registration removal;
  - keeps the Run's egress grant. Grants are keyed by Run id, so every
    Run-id revoke — a later attempt's normal close, its bookkeeping `catch`, a
    failed namespace preparation, a stop before start — goes through
    `revokeRunEgress`, which leaves a kept Run's grant in place;
  - makes `withRuntimeKeyDrained` refuse to replace or remove that Run's
    runtime, and every runtime when the kept attempt's runtime is unknown.
    The check runs on entry, after every wait and immediately before
    `replace`, because an attempt can become kept — and stop counting as busy
    — while a drain is already waiting;
  - holds back an update restart (`hasInFlightRuns`).

  Recovery is local: stop those processes, then restart `rainver-host`. A
  retry of the same Run waits on the still-held Location.

  The group is settled as follows:
  - A runtime's exit does not end a background command it started with
    redirected stdio.
  - The remaining members get SIGTERM, then SIGKILL after 5 s.
  - It is over once nothing of it is left, or only zombies, which run nothing
    and may never be reaped. The kernel answers the first for the whole group at
    once (`kill(-pgid, 0)`). The second is read from `/proc`, one process after
    the other, and a member can meanwhile start another one and then end or leave
    the group. So it holds only if every listed process was there at its turn and
    could be read, and each zombie, and each process that could have left the
    group (it leads a session, or is in the group's), was already that at the look
    before.
  - It also needs a `/proc` that lists every process, which its mount tells
    (`/proc/self/mountinfo`), not what it lists: a procfs of the daemon's own PID
    namespace in a `hidepid` mode known to list them all. That a process is
    listed and that it can be read are two conditions:

    | `hidepid` (systemd `ProtectProc=`) | Lists every process | Only zombies left |
    |---|---|---|
    | none, `0`/`off` (`default`) | yes | over |
    | `1`/`noaccess` (`noaccess`) | yes, but may refuse to have some read | over if each could be read, as when the daemon is in the group of the `gid` option; otherwise asked again |
    | `2`/`invisible`, `4`/`ptraceable`, any other | not provably: process 1 and a zombie can be listed while a member that runs is not | asked again, also if the `gid` option would show all |
  - What was sent proves nothing. `kill` succeeds if it reached one member, and
    another user's (such as one started with `sudo`) may not be the daemon's to
    signal. A member that `SIGKILL` did not reach is waited for.
  - Whatever cannot be told counts as running and is asked again:
    - Processes that come and go elsewhere on the machine only delay the answer,
      until a look at which none was gone before its turn. Many thousands started
      per second can delay it by seconds.
    - Zombies that nobody reaps keep the group open where `/proc` does not
      provably list every process or refuses to have one read, and on another
      system than Linux.
  - Stop, failure and reconnect go through the same two paths.
  - In a strict namespace, bwrap's PID namespace already ends everything
    inside it.
  - On a trusted Host, a process that leaves the group on purpose (`setsid`,
    double fork into a new session) is outside what the daemon can see or end,
    and may be missed if it comes back. This is not containment against a
    hostile process.
- While held:
  - install, registration and removal of lark-cli are refused;
  - the account's setup, login and logout are refused with
    `account_in_use_by_run`;
  - status and verify are still allowed.
- Several Runs of the same person share the account, because the official CLI
  serializes refresh with a lock file. Different people are independent.
- A Run does not take an account whose setup, login or logout is in progress;
  it reports `busy` and launches without the account.
- A logout only affects later invocations. Requests a running command already
  sent cannot be recalled.

**Not yet verified externally.**
- A real logged-in Feishu read-only call from a strict Run.
- Real expiry, refresh and revocation.
- The built-in Host's egress profile for Feishu domains. This is policy that
  belongs to the Run's `egress_profile`, not to this feature.
- Real Host heartbeat timing against the web view's bounded re-reads.

Sandbox use therefore stays `not_verified`. The triggers and the evidence
required are in the deferred register ("Ordinary CLI tools — external
acceptance").

## WebSocket (`GET /internal/hosts/ws`, `@fastify/websocket`)

**The wire is one contract, `packages/protocol/src/hostWire.ts`.**
`HostServerFrameSchema` is every frame the control plane pushes to a daemon
and `HostDaemonFrameSchema` every frame a daemon sends back, as Zod
discriminated unions. Both ends parse inbound frames with them once
(`parseServerFrame` in the daemon's `commands/run.ts`, `safeParse` in this
route's socket handler) and type outbound frames against them
(`HostFrameSink.send`, `ReconnectableFrameSink.send`, the daemon's
`helloInfo()` return type), so no frame is rebuilt field by field on either
side and a field exists in exactly one place. The daemon depends on
`@rainver/protocol` at runtime for this — it is wire contracts only, which is
what the daemon is allowed to know. Objects are deliberately not strict, so a
newer peer's extra field is dropped rather than fatal; what guards against a
field being *lost* is that nothing names fields by hand. Do not map a frame
field by field: `provider_binding`, `server_url`, and `work_surface` must
leave the sender in the same change that drops them. A frame that fails to parse is
answered with an `error` frame naming the path, never dropped silently; a
`launch` that fails is answered with a `complete` so the run does not hang, and
a `command_run`, `task_run_settle`, `task_branch_delete` or `task_merge_*`
request with a `request_id` is answered with its failure result
(`rejectedFrameReply`, error `<type> frame rejected: <path>: <issue>`), so the
server records a definite refusal instead of retrying a timeout. Other request
types are still only logged and wait out their server timeout.

Every `launch` carries a `launch_id` nonce the daemon echoes on that run's
`launched`/`output`/`stderr`/`complete` frames, and the registry routes a run
frame only to the dispatch whose nonce it carries. A supervisor retry reuses
the run id within seconds of the first attempt's kill, before that attempt's
child has finished uploading and reported: without the nonce the late
`complete` resolved the second attempt's promise with the first attempt's
exit code and revoked the second attempt's tool token under a live process.
The daemon keeps the same distinction: a newer attempt takes over the run
id's registration, and the older attempt's cleanup leaves the shared
`<config>/runs/<run_id>/` in place when a newer attempt owns it.

After a control-plane worker is lost, its reclaimed job stops the persisted
launch nonce before finalizing the interrupted Run. `stopAttempt` waits for a
`complete` matching Host, Run and nonce independently of any newer live
dispatch. Run execution control uses the Host recorded with that dispatch;
older attempts without this evidence use the existing Host resolution. A
daemon whose own restart already removed that exact attempt
confirms its absence using `complete`; an attempt still preparing, waiting for
a Location, running or cleaning up sends its normal completion only after
stopping. Exit cleanup is tracked by nonce so it cannot acknowledge absence
while that attempt is still reading the checkout or releasing its lease.

Two placeholders on the wire (`REMOTE_CWD_PLACEHOLDER`,
`WORK_SKILL_PATH_PLACEHOLDER`, in the contract) stand for values only the
executing machine knows; the daemon substitutes them in argv, the initial
stdin, and every `stdin` frame, so a prompt can point at the Skill file by a
path the server never had rather than an unexpanded `$RAINVER_SKILL_PATH`.
Every host speaks this contract.

`hello` (the upgrade already authenticated the host bearer; hello records
capabilities, applies the daemon's complete workspace Location reports, and
answers `hello_ack { host_id, runtime_probes, host_liveness: true }`)
and `heartbeat` (refreshes `last_heartbeat_at`, reported capabilities, and
Location branch/head/dirty/readiness). A remote Location omitted from a
heartbeat is marked `execution_ready = false`. A daemon repeats its whole
report every 15 seconds. What says the same as before is not written again: the
capabilities and managed workspaces keep the stored value, and an unchanged
Location is only marked as seen (`last_seen_at`) every 5 minutes. So nothing
that differs at every heartbeat belongs in `capabilities_json`. On socket close, the host is
marked `offline` immediately; Host liveness remains distinct from Location
readiness.
A `hello` reporting a daemon older than `MIN_HOST_DAEMON_VERSION`
(`hosts/daemonCompatibility.ts`, `0.4.11`) is refused with `daemon_outdated`.
The daemon still checks the installer's `update-restart-requested` marker every
thirty seconds during its fifteen-minute offline backoff. An installed update
therefore restarts an idle daemon without a successful handshake; an active Run
keeps the marker pending. Docker instance rebuilds replace the built-in Host,
not a paired machine's separate systemd service.
Older daemons use the retired Run tool HTTP transport. The reported version is recorded and
the host stays offline rather than accepting Runs it would fail one at a time,
so a paired host must update before it can execute again. The refused daemon
recognises that close (`isOutdatedDaemonClose` in `commands/run.ts`), logs the
update instruction once and retries on a 15-minute floor rather than the
ordinary ≤30s backoff, so an un-updated host does not re-record its version
every half minute; its registration stays valid, unlike revocation.
Heartbeat staleness (`hosts/liveness.ts`: `HEARTBEAT_STALE_MS`, 45s) is
computed at read time wherever a host's status is read, not swept by a
background job — a host that dies without closing its socket reports offline
the next time anyone lists hosts.

The dev Vite entrypoint proxies only `/internal/hosts/ws`, with WebSocket
upgrade forwarding, to the server service, so a daemon registered against the browser's dev origin
(`http://localhost:3000` in dev) can use the same origin for its outbound WS.
The production nginx image (`apps/web/nginx.conf`) exposes exactly
`/internal/hosts/ws` the same way and nothing else under `/internal/` — the
other routes there are service-to-service and stay behind the internal token,
unreachable from the public entrypoint. The upgrade itself requires
`Authorization: Bearer` (a pairing code is not a bearer); hello still has to
run before other frames. `server/test/frontendProxy.test.ts` pins both halves.
The Command Center's `HostsPanel` refreshes only its own host list every three
seconds while mounted; it does not reload the page or trigger unrelated module
queries. This is a component-scoped read refresh, not a general browser
real-time event layer (none exists).

Job dispatch/execution frames (`RemoteWsCliCommandExecutor` in
`server/src/modules/runs/remoteHostCliAdapter.ts`): `launch` (server → daemon,
rendered argv + timeout), `stdin` (server → daemon, one frame per ACP
JSON-RPC message. Stdin stays open across the session), `output`/`complete`
(daemon → server, routed through `sharedHostConnectionRegistry`
(`server/src/modules/hosts/connectionRegistry.ts`) to whichever
`RemoteWsCliCommandExecutor` call is awaiting that run), `terminate` (server →
daemon). Cancel closures are registered on that daemon connection. Do not
register an application-server process. Every `local_cli` adapter
(`claude_code`, `codex_cli`, `opencode`) is a daemon run, on the built-in host
or a paired machine. All three speak ACP, a bidirectional JSON-RPC protocol
the duplex `stdin`/`output` frame pair carries natively.

A `launch` the daemon queues behind another writer of its Location is
answered with `waiting_for_workspace` (same nonce) before its `launched`; see
"Location lease, Task worktrees and `git_after`".

Request pairs carry a Task branch's lifecycle (ADR 0016 §11), routed by
`HostConnectionRegistry.requestTaskBranch` / `receiveTaskBranchResult` and
answered in the reply's own shape when the host is offline or silent
(`host_offline`, `host_timeout`, fifteen minutes): `task_run_settle` →
`task_run_settle_result { branch, commit }` ends one Run on the branch, and
`task_branch_delete` → `task_branch_delete_result { deleted }` removes a
cancelled or deleted Task's branch and worktree, and the merge steps
`task_merge_prepare` / `task_merge_continue` → `task_merge_step_result`,
`task_merge_abort` → `task_merge_abort_result` and `task_merge_finish` →
`task_merge_finish_result` land a done one. Each names the Task by a
Location workspace carrying `worktree: { task_id }` (`HostTaskWorkspaceSchema`).
A Run that executed in its Task worktree also reports
`complete.task_worktree { branch, start_commit }`. See "Location lease, Task
worktrees and `git_after`".

The daemon also sends a live `stderr` frame per chunk, not only the
`complete` frame's failure tail, routed the same way as `output` through
`HostConnectionRegistry.receiveStderr` / `onStderr`.

Workspace registration is reachable from the web UI through three owner-only
frames the daemon answers: `list_dirs` (one level of subdirectory names for an
absolute path — lazy, ≤500 entries, directories only), `workspace_register`
(runs the daemon's own `workspace add` validation and registration, so
terminal and UI produce identical state), and `workspace_forget` (drops the
local path mapping after a server-side unregister; offline daemons keep it and
`workspace list` shows the divergence). Hosts do not store a preferred Agent
runtime: the selected AgentRuntimeProfile determines the runtime, while the
execution-target picker uses the built-in Server Runtime as its product
default (found by `host_kind === 'server'`, not by its name) and requires
explicit selection for paired Hosts.

Files & Code uses a separate bounded pull on the same socket: `folder_read`
(server → daemon, Location id + relative path + Folder protection flag) and
`folder_read_result` (daemon → server, one `tree`, `file`, `git_status`, or
`git_diff` result). The daemon resolves the registered root, applies
`@rainver/folder-read` PathPolicy and size limits, and never sends an absolute
path. A `git_status` result always says whether its file list is complete
(`truncated`): git's output is read up to a byte cap and the list up to the
file cap, and a status cut by either is marked rather than passed off as the
whole tree. The server refuses a `git_status` frame without it. The server authorizes the requested active Location for its registered owner,
records `force_record` audit metadata including `host_id`, and maps offline,
timeout, forbidden, and missing-location outcomes to structured HTTP errors.

Save to Folder uses a matching bounded write exchange after the server has
flushed and revalidated the exact owner draft version:
`folder_write` (server → daemon, Location id, relative path, content, and the
observed existence/hash) and `folder_write_result` (daemon → server, resulting
existence/hash and bounded metadata). Only the server-authorized owner can reach
this path; the daemon resolves the Location from its local registration and
never accepts an absolute filesystem path. This is a direct human save, not an
Agent Run and not a `code_patch` proposal; history restore never reaches the
daemon until the user explicitly saves the resulting draft. Explicit UTF-16
conversion carries a narrow conversion flag; compensating rollback carries the
original encoding so a failed save restores the byte encoding rather than
silently leaving a UTF-8 replacement.

A pending run survives a brief WS drop: `HostConnectionRegistry` tracks
pending runs by `run_id` (not nested per-connection) and gives a reconnect
`RECONNECT_GRACE_MS` (60s) to resume the same in-flight run before failing it
as `host_disconnected`. With `run_completion_ack` negotiated at hello, the
daemon also retains each enqueued terminal frame until the control plane
acknowledges its exact launch. After hello the control plane probes each
outstanding launch and only ends its grace period on a terminal receipt or
an active launch phase from the reconnected daemon. An absent launch fails
as `host_disconnected`. The bounded buffer replays offline launch,
workspace-wait, output, stderr and completion frames in launch order.
Older daemons keep the socket-level reconnect behavior until they update.
When a stream exceeds its buffer, the daemon discards its remaining chunks and
reports a failed completion after the child process finishes. If diff or output
upload fails, the Run reports delivery failure
and the daemon attempts to retain the failed diff payload or output directory
under its private `run-delivery-recovery` directory. Within the Run's exit a
transient failure (unreachable, 5xx, 401/403/408/429) is retried twice (1 s,
4 s) while the attempt is still open; a 4xx refusal is not.
A delivered upload is not proof the content is kept: the daemon compares
every file in the output directory (not just what the collector could send)
and any payload retained in the recovery receipt against the server's exact
relative paths and SHA-256 digests of stored bytes. A null or blank diff
needs no storage confirmation. Any nonblank text, including the personal
review change marker, requires `stored` and a `diff_sha256` matching the
entire original text. A `review_basis` receipt leaves such text unconfirmed.
Replays report the digests of what the original upload stored. A filename
that cannot be represented losslessly in UTF-8 keeps the file or subtree in recovery.
A file the collector left out (a non-raster binary, over a limit), one the
control plane skipped, and content an older control plane cannot confirm
with digests all trigger an attempt to preserve the output directory locally.
The daemon also tries to keep a local recovery copy of any unconfirmed
diff payload. If delivery
otherwise succeeded, it attempts to write `verdict.json` with
`state: "unconfirmed"` immediately. Lack of confirmation alone neither
triggers a retry nor fails the Run. Failed delivery sets the Run's exit
code to 1.
The control plane keeps the first `HOST_RUN_DIFF_MAX_CHARS` of a diff's text,
so the daemon sends no more than that, marked `truncated`; such a diff is
never confirmed. Its recovery copy holds the whole text in `diff.patch`,
outside the receipt's JSON. A refusal is read from the response status also
when a proxy answers with a page: 413 is final, 502 is retried.
`deliveryRecovery.ts` delivers kept copies again at each connection
(`hello_ack`), one pass at a time and at most 100 copies per pass,
skipping copies under 60 s old. A copy is removed only when every part lands
and its receipts confirm all its content, or when it holds no diff text and
no file at all (removed without an upload). Otherwise — the control plane
refuses (`attempt_ended`, `attempt_superseded`, `run_not_on_host`, an
invalid payload) or accepts without confirming — it gets `verdict.json`
`{version: 2, state: "refused"|"unconfirmed", reasons, pending_diff,
pending_files, output_files, reclaimable: false}` naming what is still only
there, and is not retried or read again, but is kept: no copy is removed by age. A
verdict written before receipts existed (no `version`) is judged again
without an upload: an empty copy is removed, and one with diff text or files
is kept with `reclaimable: false`.
Migration 0034 carries `-- rainver:maintenance`, so crossing it is enforced
rather than left to the operator: the deployer's `pull` stage
(`maintenance-pending`, exit 10) and an ordinary `start.sh`/`migrate.sh`
refuse it, and only `start.sh --maintenance` applies it. That path drains
queued and running Runs, then `compose stop`s server, frontend,
sandbox-runner and deployer before its dump and migration, so no old Server
process is writing uploads; the built-in Host comes back from the new
sandbox-runner image. Old paired daemons are kept from replaying by the
version floor: 0.4.11 is the first daemon with the receipt-confirmed recovery
rules, so an earlier build's `hello` is refused (`daemon_outdated`) and never
reaches the `hello_ack` that starts a recovery pass, whether it was online or
offline during the upgrade. A pass already in flight across the restart
sends no new hello, so the diff and output upload routes also answer `403
daemon_outdated` to a Host whose recorded daemon is below the floor; every
released daemon treats 403 as transient and leaves the copy unjudged for the
updated daemon to deliver. A row that never reported a version is left to
the Run binding checks.
A transient failure leaves the copy for a later pass. Copies made before this
pass existed mostly answer `attempt_ended`/`attempt_superseded`: before parked
attempts could deliver, every coordinator turn that parked for a dependency
left one. An orphan sweep preserves
undelivered output while removing credentials, and a later attempt refuses to
reuse an output directory with files still in it. A disconnect past the grace window is an ordinary run
failure. Do not add a distinct `interrupted` status: that would touch retry
policy, the supervisor, and finalization across the run subsystem. See the
deferred register.

## Host threads (`server/src/modules/hosts/threadRepository.ts`)

A `host_threads` row pins a vendor-CLI conversation to one registered
`workspace_location_id`, or to a daemon-derived managed Agent × container
workspace, for session resume via ACP's own `session/resume` (the general
`AcpController` in `server/src/modules/runs/cliConversationProtocol.ts` drives
this for every adapter) — not server-side Runtime Context continuity
(remote runs get none of that; see "No server-brokered Runtime Context" below).
`getForLocation` is scoped by `workspace_location_id` so a thread from one
physical checkout can never be resumed against another. Managed rows have a
null Location and `workspace_mode='managed'`; Conversation rows use
`container_kind='conversation'` with their `session_id`, including
[direct chats with a Session container](#direct-chat-containers-and-archives).
Shared Agent × person rows use `container_kind='direct'` plus
`container_user_id`. A row is either a Task-shaped thread or an Agent
conversation. The partial unique indexes
permit one active/session-reset Conversation × Agent thread and one
active/session-reset Agent × direct-owner conversation, releasing each when
the thread is closed.
`last_session_id` tracks the conversation that last established prompt
continuity.
`dispatch_lock_id` is the persistent atomic in-flight claim: a Conversation ×
Agent thread is claimed before its Run exists, bound to that Run before commit,
and released only by the terminal outcome hook. This prevents two turns from
concurrently sharing or overwriting one vendor session; explicit context reset
waits until that claim is released. `agent.chat.reset_context` with a
`session_id` (Project or not; the Session must be the caller's own, never a
Room's) resets the thread that conversation's turns use, chosen as admission
chooses its container: the Session's own Conversation thread for a Project
conversation or a non-Project one that may read sensitive data (ADR 0030),
otherwise the person's direct thread, which is also what a reset without a
`session_id` addresses. `resetConversationAgent(thread, vendorSessionId)`
retires only that session (compare-and-retire), for a check that refused to
resume a session it was handed.

`recordRunOutcome` binds each reported session to the reporting Run's launch
(`vendor_session_launch_id`, which every path clearing the pointer clears too;
a conversation that may hold sensitive data resumes only a pointer bound to an
isolated launch in its profile, ADR 0030). It clears `vendor_session_id` outright (not
COALESCE) whenever a resume degrades (`session_reset`) — which
`recordHostThreadOutcome` concludes only when the runtime proved it: the Run
failed with `runtime_session_invalid`, or finished a turn without a session id.
A resume the runtime never answers — `session/resume` sent, no reply — is not
timed out by the server (there is no default run deadline and silence only
produces a notice); it runs until the user stops it, an explicit time limit is
reached, or the host connection drops, and none of those retires the session. A Run that failed before the runtime
tried (the host offline, a launch still queued behind another writer, a
person's stop, a runtime silent before it initialized) leaves the session in
place. A
Run that reports on a session the thread has since retired (dispatched before
a rotation or reset, run after it — held for the subscription window, say)
records only that it was the last Run: the retired session is never written
back, nor its identity digest or occupancy. Clearing the id matters: retrying
an already-broken vendor session id does not recover the session. It is called
from the durable `host_thread` step in `composition/runSettlement.ts` (via
`server/src/modules/hosts/threadOutcome.ts`'s `recordHostThreadOutcome`)
when the Run is hard terminal, through `PgHostThreadRepository.settleRunOutcome`:
the outcome is written only if no newer Run reported, and the Run's own claim
is released whenever it is hard terminal — independently, so an older turn
re-admitted after a newer one never strands the thread nor replaces its
session. Cancellation, adapter completion and recovery share this step. A
claim still held remains owed in the finalization ledger and is replayed even
when the chat completion event already exists or an earlier ledger recorded
the step done ([RUNS_AND_OUTPUTS](../architecture/RUNS_AND_OUTPUTS.md)). The dispatch route
does not wait for that. A reset it
concludes is said in the Room once per Run that proved it (the notice carries
`host_thread_run_id`); the thread keeps its id across resets and the explicit
reset writes the same `session_reset` event, so a thread-wide check would have
silenced every reset after the first. Every session id a thread moves on from — reset, close, or a degraded resume — is appended to `retired_vendor_session_ids`, and ambient session import excludes those alongside the live id; clearing the live id alone would let the Agent's old sessions come back as the owner's own history.

`recordRunOutcome` also keeps what the live vendor session holds.
`identity_digest` / `identity_digest_run_id` name the standing context (identity
block + Room rules) it last received, and `standing_digest` /
`standing_digest_run_id` the Runtime Context standing items (Agent
instruction, Project Instruction and Brief, bound Skills,
`modules/runtime-context.md`); both are written only for a Run that carried
them and completed, and cleared when the session is replaced or reset
(`modules/rooms.md`). `context_tokens` / `context_window_tokens` are the
occupancy the runtime last reported through ACP `usage_update` (`used`,
`size`), carried on the Run's `output_json.result.context_window`; a runtime
that reports none leaves them null, and the preflight shows no occupancy. A drop in
reported occupancy within one session means the vendor compacted it, which may
have summarized the standing context away, so it clears the digest and the
next turn sends the block again. A runtime that reports nothing gives no such
signal: its compaction can drop the block unnoticed until the session is
replaced (a residual).

### Conversation summary and restart (`agentGroups/sessionHandoff.ts`)

Rainver does not rotate a Conversation × Agent vendor session by occupancy.
The session is the Agent's working memory, the runtime compacts it on its own
terms, and every ACP client and CLI orchestrator surveyed leaves it there
(ADR 0014 §11). What a person can do, from the Room roster beside reset, is
ask for a **summary** and later **restart** from it.

A summary (`RoomService.summarizeAgentContext`, `POST
/rooms/:roomId/agents/:agentId/summarize-context`, Host owner only, 409 while
the Agent is handling a turn or has no session yet) is one Room turn into the
Agent's current session: an internal instruction message
(`continuation_event_kind = conversation_summary`, keyed by the Agent) whose
recipient Run is built as a handoff-shaped turn — `chat_turn.kind =
"handoff"`, `handoff.manual_summary = true`, prompt asset
`agent.conversation_summary`, only `handoff.write` granted
(`HANDOFF_TOOL_ALLOWANCE`), `identity_sent: false`, and nothing waits behind
it. Its reply is posted nowhere; what it produces is an
`agent_handoff` Artifact on the Project — goal, decisions, files and their
state, next step, open questions — bounded to 4 % of the runtime's reported
window (`handoffBudgetTokens`), carrying `manual_summary` and the
`vendor_session_id` it describes, visible to exactly whom the Run was
(`selected_users` inheriting the Run's grants). A second `handoff.write` in the
same turn replaces the first. When the turn ends, `runs/chatTurnFinalizer.ts`
posts a Room system notice (`host_thread_event: context_summary`,
`execution_details.artifact_id`). It also says when the turn wrote no summary, was
stopped or failed, then with the reason: the transcript shows this turn nowhere else, so
it is [never unread](agent-attention.md#opening-it-clears-it). An idle summary, which
nobody asked for just then, says nothing either way. The session continues unchanged; the
summary ends with a pointer to `conversation.search` / `conversation.read` for
what it left out.

The execution-context summary reports, per pinned Agent, the occupancy the
runtime last reported, `summary_artifact_id` while the thread is still in the
session that summary describes, `last_run_ended_at` and the runtime's declared
`prompt_cache_ttl_seconds` (`RuntimeAdapterSpec.usage`). The conversation
preflight turns these into two notices before a send — continuing resumes the
full session, and the vendor's prompt cache has gone cold so the next turn
rewrites its context — and acts on neither. The owner may have a long idle
session summarized before that happens ([Idle summary](rooms.md#idle-summary)).

Restart from summary (`RoomRosterService.restartFromSummary`, `POST
.../restart-from-summary`, same guards, 409 when the current session has no
summary) stages the summary on the existing thread and posts a notice
(`host_thread_reset_reason: summary`). The next turn opens a fresh vendor
session with standing context, the conversation title and the summary. The
source session remains the resume target until the fresh turn succeeds.
Settlement on the dispatched Run's claim adopts the new session and retires
the old one. If that turn fails or stops, settlement restores the old session
for the next turn and leaves the failed Run's result available for recovery.
The summary Artifact remains available independently of the switch.
Settlement and Host resets clear the staged summary pointer. The summary
can seed only a staged restart, after checking it against the actual Room
read audience (Project readers for a mainline conversation).
An admitted replacement keeps its thread claim while held for quota so a
second turn cannot consume the same staged summary. A restart cannot stage
while an older nonterminal Run is still pinned to the thread. Discarded
candidate sessions are excluded from ambient transcript imports.
After taking a dispatch claim, admission rereads the thread so a concurrent
settlement cannot leave it using an obsolete resume target. Terminal failures
of replacement Runs go to conversation recovery without Supervisor replay.

For a new non-mainline Room message or delegation, a native Claude model switch can reuse a
summary when the resume exceeds the direct-switch allowance. The summary must
come from the last successful turn of the same vendor session, and every
intended recipient must be able to read it without oversight authority.
The source and target must be distinct versioned models, and the installation
must advertise the selected target. Admission checks the target against
the model catalog and bounds the summary to at most 4,096 estimated tokens and
one quarter of the window after the output reserve. It stages the replacement
under the existing dispatch claim. The new session gets the summary and
current work without replaying the old conversation transcript. Without an eligible summary the native
session's pre-prompt switch guard still applies.

A person's single-recipient Room turn or an admitted Room delegation on a
managed Host workspace can prepare a missing summary in the source session
for a known native Claude model change. The Host must support read-only
workspace access. Delegated work reaches this path after the quota and turn
gates, before its first execution attempt. Admission checks whole-thread
read access and bounds source occupancy to 65,536 tokens and half its
observed window. Before asking for a bounded summary it checks two separate
limits. The request must fit the summary budget, and the summary and the
request together must fit twice that budget at settlement. The request is what this
turn alone delivers: a Room message as its launch renders it, with attachment
descriptors and quoted history, or a delegation's instruction. The links and path
lines the launch attaches for referenced files and input resources count there too,
from stored paths, with each file's link in the encoded form the Host gives it and a
reserve for the Host's own root (`loadConversationLinkBlocks`); no file content is
read. A manual retry attaches stored snapshots instead and never replaces its
session. The Room standing
context is not counted there, because every fresh session receives it. The
whole opening (standing context, summary and request) must fit the target
model's window after the output reserve, provider overhead and optional
Runtime Context allowance (`replacementFitsWindow`). It also counts what the
launch adds: Agent and Project instructions, the Project brief, declared Data
Packs, briefing references and a framing reserve (`replacementInputs`). Staged
Note material is reserved by its stored length and is not released before
launch (`stagedPromptReserve`). An opening that cannot be bounded, with an image
in its message or references pinned in the Setup, keeps the source session. The standing
context is sent once, rendered for the new session. Admission, settlement and summary
reuse all check the window. An opening that does not fit keeps the source
session. The original Run waits without an execution job while
a separate Run, with only the handoff tool, writes the summary. Durable
settlement checks the source session and current Room audience, stages the
replacement and enqueues the original Run once. A failed summary leaves
the source session in place and records a failed original turn for recovery.
A paused group waits for resumption before adoption. The summary settlement
owns this dependency across pause and resume. The internal summary occupies
the conversation while live and leaves no chat reply to finalize. Cancelling
the waiting request also cancels its linked summary and can finish when the
summary confirms exit. This generation path covers
on-demand Room turns within the stated scope.

`vendor_session_id` is the thread's own resume target, deliberately distinct
from the server-owned `runs.session_id`. No surface displays it. What a
remote Run produced is read as a turn, from the normalized event log
below, through `modules/conversation`.

### Direct chat containers and archives

For ordinary Host-bound direct chat, `directContainer` selects the thread's
logical container at turn admission (B68).
Project Sessions and non-Project Sessions where `directChatMayReadSensitive`
returns true each use their own Conversation container. Both cases reject
`restore_workspace` with 422. Only other non-Project chats share the
Agent × person `direct` container and can request workspace restore.
With `session_id`, `agent.chat.reset_context` uses the same selection and
resets only that Agent's thread.
Without it, reset targets the shared `direct` thread.

In managed mode, a Conversation uses cwd `conversations/<session_id>` and
profile `agents/<agent_id>/profiles/conversation/<session_id>/…`. A new Project
direct Run bound to a Location gets `execution_workspace_version=1` and
launches in the isolated Session × Location worktree with profile
`agents/<agent_id>/profiles/workspace/<workspace_id>/…` (see
[Isolated execution workspaces (ADR 0029)](#isolated-execution-workspaces-adr-0029)).

On ordinary direct sends, `directTurnVisibility` returns `private` outside a
Project. In a Project it returns `space_shared` unless `directChatMayReadSensitive`
is true or a prior Run owned by the sender in the same Space and Session has
`owner_only_conversation=true`. Either condition makes the Run `private`.
Every retry accepted by ordinary direct chat's `retryTurn` gets a new `private` Run.

`session.delete` archives the caller's active direct Session in the transaction.
`archiveDirectSession` branches only on the Session's `project_id`.

- Only the Project branch closes the Session's `active` or `session_reset`
  Conversation threads and sets `pending_archive_at` for each. The first
  managed thread includes the cwd once. These intents do not archive the
  Location worktree or its workspace profile.
- Outside a Project, the Session's backend bindings select only `direct`
  threads in `active` or `session_reset` for that person. Each closes
  with a pending archive only if no other active non-Room, non-Project
  Session of that person binds the same Agent in the Space. Neither query
  checks sensitivity, so this path does not guarantee archival of a
  non-Project Session's own Conversation thread.

`afterCommit` only attempts to send existing pending intents for closed
`direct` threads of the person and closed Conversation threads of the Session.

Removing a managed Room specialist also closes its thread and sets
`pending_archive_at`. The server asks the connected daemon to rename the
live directory to its timestamped `.removed-*` archive. If the daemon is
offline, the pending row is replayed on the next hello or heartbeat.
When the heartbeat reports `archived_available`, re-adding a Room or sending
the first message in a shared `direct` container can request explicit restore.
The vendor session is never restored. The daemon sweeps archives older
than 30 days on heartbeat.

## Thread events (`server/src/modules/hosts/threadEventRepository.ts` /
`threadEventNormalization.ts`)

`host_thread_events` is the normalized, per-thread conversation log —
`assistant_text` (coalesced text segments), `tool_activity_started`/
`tool_activity_finished` (ACP ToolCall/ToolCallUpdate fields, upserted by
`tool_call_id` when projected), `status` (`run_started`/`run_succeeded`/`run_failed`/
`run_timeout`, plus the informational `run_quiet` silence notice), `diagnostic`
(one stderr line each), `assistant_thought`
(reasoning, coalesced the same way as `assistant_text`), and `plan_updated`
(an ACP `plan` update's entries as a snapshot; readers take the thread's
latest one).

ACP `tool_call_id` values are opaque correlation keys and are stored as text,
not truncated. Tool titles can be whole commands; both semantic and thread
event normalizers pass them through the shared `runtimeAdapters/toolName.ts`
secret redaction and 200-character display bound before persistence. The
`tool_name` column is text as a defensive storage boundary, so a new provider's
title shape cannot make the event insert fail. Before writing an event, the
repository replaces NUL characters in text fields and tool detail strings with
the Unicode replacement character so PostgreSQL can store the batch.

Reasoning follows the ACP channel exactly, as Zed's client does:
`agent_thought_chunk` becomes `assistant_thought` and `agent_message_chunk`
becomes `assistant_text`. The normalizer does not inspect prose or infer that
inline `<think>` text is reasoning. The turn's `output_text` stays free of
protocol-level reasoning — it is the answer. The conversation view renders
reasoning as a collapsed disclosure, never as the reply. `event_index` is a monotonic
cursor **per thread**, not per run, since the read model is the whole
conversation across every run/turn dispatched into it; enforced by
`uq_host_thread_events_thread_event_index`.

This is a sibling table to `run_events`. Do not store these as a
`run_events.event_type` value. That table's CHECK constraint is a closed
vocabulary (`tool_call_started` and the rest) and has no `assistant_text`
or `diagnostic`. A daemon Run does not write that table incrementally.

`remoteHostCliAdapter.ts` normalizes and
persists events as stdout/stderr chunks arrive — a `thread_event_sink`
callback, distinct from the `runtime_event_sink` / `run_events`
callback, constructed per-run in `orchestrationService.ts` via
`createSerializedThreadEventSink`. Per-chunk writes are fire-and-forget
(`void`); the run's terminal status event is `await`ed, guaranteeing every
earlier event has committed before the Run is reported terminal. Both this
sink and the `runtime_event_sink` are serialized (via the shared
`serializeCalls` in `routeUtils/common.ts`) for the same reason:
`on_stdout_chunk`/`on_stderr_chunk` are synchronous, un-awaited callbacks,
and a single stdout chunk can carry several JSONL lines that each normalize
to an event — un-awaited concurrent appends would race `event_index`'s
`COALESCE(MAX+1, 0)` read. `run_events` uniqueness is per-run, and
`tryAcquireExecutionLock` already guarantees one process per run, so that
sink needs only the in-process chain. `host_thread_events`' cursor is per-**thread**, spanning
every run dispatched into it, so the in-process chain alone is not enough —
a `createSerializedThreadEventSink` instance is scoped to one Run, and two
concurrently active Runs on the same thread (the dispatch does not prevent
two) would each hold an independent chain and could still race.
`PgHostThreadEventRepository.append()` closes that gap at the database
level: the whole batch runs inside one transaction holding
`pg_advisory_xact_lock(hashtext('host_thread_events:' || threadId))`, so its
constructor takes a real `Pool`, not the generic `Queryable` most repos in
this module accept (same reasoning as `evolution/bundleRepository.ts`, which
needs the identical connection control for its own advisory locks).

`host_thread_events` has no `data_exposure_level` column. `tool_input_summary`
is a 200-char-bounded raw `JSON.stringify` of a tool's input, readable by any
Project member with read access via the events endpoint, not gated by host
ownership. A daemon CLI run uploads full unredacted diffs and output files.

## The work surface a dispatched Run reports back through

A daemon Run that carries tool grants is given a way to call Rainver back:
two files and a few environment variables. Do not add a second surface that
depends on which runtime is executing.

The launch frame carries `work_surface` with the authorized files, their
relative paths and an optional launch-scoped Run tool token. The daemon
resolves the paths and keeps the token in its own process. The launch frame is
`HostLaunchFrameSchema` on the shared wire contract (see the WebSocket
section): the server's `dispatchLaunch` is typed against it and the daemon
hands the parsed frame to execution by spread, tested against a
fully-populated `Required<HostLaunchFrame>` so a field added to the contract
fails the daemon's test until execution receives it. The daemon materializes
it under `<config dir>/runs/<run_id>/`, exports the resulting environment over
the binding's and the machine's, and removes the directory when the Run ends.
`RAINVER_CLI` names a launcher the daemon generates there, pointing at the
`rainver` command in `@rainver/agent-cli` through the same Node the daemon
runs — the command is a script, not an executable, and nothing is installed
onto `PATH` (ADR 0016 §7).

The CLI handles `--help` and `-h` locally, including `rainver call --help`
and `rainver call <action> --help` (also `list` and `describe`). These print
the matching subcommand's help and exit successfully without a Run identity,
bridge request or HTTP request. `call` help explains inline JSON, `@file`,
stdin, the empty-object default and exit statuses. Only top-level help prints
the general command overview. Action schemas still come from
`rainver describe <action>`; local help never claims to describe that action's fields. Help
text inside a JSON input is ordinary data. Actual action calls retain the
same server authorization and refusal behavior; help does not create an
action-denial event that degrades an otherwise successful collection Run.

Which Skill a Run gets is decided from the Run (`workSkillOptionsForRun`): a
conversation turn — it has a Session — reads "your reply is the message the
person reads; the commands record the Project alongside it" and names
`project.propose_definition`, `task.create` and `proposal.decide`, while a
dispatched Task keeps "nothing you write in your reply reaches Rainver"; the
output-delivery section is rendered only when `artifact.submit` was actually
granted. The dispatched default was rendered for every remote run, so a Room
agent was told its reply reached nobody and sent to an action it did not have.

The Run's identity is a `run_tool_identities` row, issued with the surface and
revoked on every exit path from the adapter. It is durable rather than
in-process because a remote CLI keeps running across a server restart, and it
carries the content hash of the Skill that Run was given, so explaining the
Run later can name the exact text it saw. The Run detail API reads it from that row
as `work_skill.content_hash` (see
[client-server-protocol.md](client-server-protocol.md)); the adapter result's
`work_skill_content_hash` metadata is a copy of the same value. The token is not a provider
credential and selects no model backend, so ADR 0008 and B67 — both about
upstream credentials — are untouched by it.

The CLI uses the launch's private local bridge. Linux and macOS use a pinned
file directory. Windows uses a named pipe and a separate per-launch local
capability. The daemon retains the Run token and sends typed list, describe
and call frames over its authenticated outbound Host WebSocket. Each request
matches the connected Host, current dispatch and live Run token. The server
uses the existing tool grants, policy and idempotency authority.

The file bridge grants ACP `additionalDirectories` only when negotiated,
including on resume. Linux addresses the open directory through
`/proc/self/fd`. macOS compares its held device and inode before each operation.
The bridge refuses replaced directories, symlinks, hardlinks and oversized
messages. On Windows the named pipe is passed as an IPC endpoint, without
adding an ACP directory. Each local bridge admits up to eight active calls.

The Host settles in-flight calls when its connection closes and can send new
calls after reconnect. A transport failure leaves an interrupted write's
outcome unknown. Requests are never automatically replayed. The Host
acknowledges a dependency-wait receipt after publishing it to the local
bridge, so the server can yield the Run. Update both server and Host to use
this channel. Tool calls need no separately routable callback URL.

The dev Vite proxy forwards that one WebSocket path rather than all of
`/internal`, so dev exposes exactly what production does.

A Task Run dispatched to a Workspace Location is granted `artifact.submit` on
either kind of Host (`dispatchToolAllowance`). Collection is the same on both
trust modes: the strict namespace binds the Run directory, which holds
`$RAINVER_OUTPUT_DIR`, read-write, and the built-in Host's upload (no Host
owner; artifacts take the Run's owner) goes through the same path
(`test/strictHostTaskOutputsDb.test.ts`). The
daemon uploads whatever the Run left in `$RAINVER_OUTPUT_DIR`, and
`recordOutputArtifacts` applies the Run's declarations to those uploads —
giving each file the declared `artifact_type` and linking it to its Task with
the declared role, which is what lets settlement match
`tasks.required_outputs_json` and close the Task. A declaration whose file
never arrived is reported into the Task's own stream rather than dropped.

## Runtime Context Delivery through ACP

Every Agent Run, on either the built-in Server Host or a paired Host, passes
through the server-owned Runtime Context Gateway. The Gateway authorizes,
plans and records the Delivery; orchestration projects its semantic sections
into ACP's single user-prompt channel. ACP does not expose a distinct system
message role, so the projection labels authoritative Agent/task instructions,
reference data and the current user input. Those labels do not replace
server-side authorization: live tools and side effects still pass through the
Run-scoped gateway and policy checks. Runtime Context does not grant the daemon
additional filesystem access or change the Host trust model.

For a persistent HostThread, a Run resumes the thread's vendor session and its
Delivery carries only the turn's current input, instructions and attachments;
the session holds the conversation (`modules/runtime-context.md`, "What an
ACP Run is sent"). A threadless Run gets the same Delivery into a fresh
session.

## Dispatch: the runtime decides, not the machine

Every `local_cli` runtime is dispatched to a host daemon —
`dispatchesToHostDaemon(runtime_key)` (`runs/runRemoteness.ts`) is the one
predicate, and it asks about the runtime, not the host. The built-in host is a
daemon like any other, so a CLI Run on a server Location goes over the same
WebSocket a paired machine's does. Bounded ProviderTask calls remain
Server-owned invocations and are not Agent runtime executors.

That distinction decides more than where a process starts. The Server prepares
Runtime Context Delivery and the permission snapshot, while the daemon owns
runtime launch, local paths and namespace construction. A daemon Run's tools
are reached through the `rainver` work surface, separately from its prompt
context; the daemon uploads diffs/output for Server-side materialization. The
server-local CLI Run Exchange is not used by the current ACP Agent path.
`hostKind` means which machine. It decides where a Run's **ModelProvider**
spend is checked: the executor checks a built-in-host Run's recorded provider
before it starts, and a paired machine is checked when its proxy lease is
minted. No lease exists without a decided spend. There is no `cli_profile`
credential check. A daemon Run spends the copy's own login, which no
server-side profile grants.

`resolveExecutionPort` returns a `HostDaemonExecutionAdapter` for a CLI Run on
either kind of host, and for a CLI Run with nothing bound only when its runtime
profile snapshot carries a managed workspace: that names a Conversation or a
direct owner, which is the container B68 keys a profile by. A CLI Run with
neither a Location nor one of those has no container at all, and minting a
per-run one is what B68 forbids — it reaches the adapter registry's fail-closed
entry instead of executing somewhere undefined.

<a id="who-may-dispatch"></a>**Who may dispatch.** A paired Host serves only
its registered owner. The ownerless built-in Host serves authorized users
across Spaces under per-Run isolation (B62/B63, ADR 0016 §§2–3).
[Project Task admission](../../server/src/modules/tasks/repository.ts) locks
the active Project and rechecks the caller's write access before branching.
Only a [Location](../../server/src/modules/projectFolders/workspaceLocations.ts)
with `execution_host_kind = 'remote'` enters `prepareRemoteTaskRun`. It requires
a Project and rejects a non-null `host_owner_user_id` that differs from
`identity.userId` (403). A null owner skips this comparison and grants no
Host permission. The Host must be online and the Location execution-ready.

<a id="dispatch-egress"></a>[`dispatchIsolation`](../../server/src/modules/runs/remoteHostCliAdapter.ts)
sets `sandbox_mode` to `read_only` only when `required_sandbox_level` is
`read_only`, otherwise to `read_write`. It reads each Run's
`model_override_json.egress_profile` (`none`, `default` or `install`).
Missing or unrecognized values fall back to `default`. A provider model
channel requires a strict Host and forces `none` for both the sensitive
launch check and the launch frame.

Dispatch recognizes `install`, but the product currently has
[no authorized way to grant it to a Run](../tasks/deferred-register.md#install-egress).
[ADR 0017 §1](../decisions/0017-authorization-by-cost-not-authorship.md#1-the-hard-gate-list-is-exhaustive-and-reasoned)
classifies egress as Exposure and requires a person's approval per instance.

[Runtime Profile operations](../../server/src/modules/agents/operations.ts)
check [`canWriteRuntimeProfiles`](../../server/src/modules/agents/repository.ts).
Ordinary Agents require `canChangeAgent` and managed Assistants require
`canConfigureAssistant`. Read access alone is insufficient. Profile creation
and update reject `runtime_config_json.egress_install` even when false (422).

**Routing.** Separately, `routeRun` checks candidate Host permission using
`run.owner_user_id ?? null`. A paired Host requires a matching non-null
owner even for a pinned Conversation. That match also gives the candidate
a `medium` [trust floor](../architecture/ROUTING.md#effective-trust).
It guarantees neither selection nor containment.

**Capacity.** `HostConnectionRegistry.dispatchLaunch` takes the built-in host's
cap and queues past it, releasing a slot on every path that ends a Run — a
`complete` frame, an offline host, a disconnect that outlasted its grace
window. An uncapped dispatch still sends its `launch` synchronously: awaiting
unconditionally would push the send and its pending entry into a microtask, a
window in which a frame for that run has no dispatch to route to.

## Run Exchange and sandbox level

Every CLI Run goes through the Host daemon. The built-in Host always uses
a fresh bubblewrap namespace. Paired Hosts normally launch natively.

**Run Exchange** is not reachable from a CLI run.
`HostDaemonExecutionAdapter`'s port throws. The Exchange is a directory pair
the server stages and reads back, and a daemon Run has no such pair. A
dispatched Run returns its work as a diff and as the files the daemon uploads
from `$RAINVER_OUTPUT_DIR`, which `recordOutputArtifacts` matches against the
Task's declared outputs.

**`required_sandbox_level`** affects both routing and launch.
[`dispatchIsolation`](#dispatch-egress) maps the Run's `read_only` to
`isolation.sandbox_mode = read_only` and every other level to `read_write`.
On a paired Host, `read_only` selects `personalRead`. With `read_write`, a
`read` attachment still selects a namespace, in which the main workspace is
writable. Both [personal namespace paths](#personal-namespaces) require verified
read-only mounts and leave the Host's trust mode unchanged.

`projectFolders/sandbox.ts` and its B62 guard stay, because code-patch apply
and rollback still touch server-host
Locations.

## Host daemon (`packages/host-daemon`, binary `rainver-host`)

A deliberately thin bridge — no planner, no memory, no business logic (ADR
0016 principle: "the daemon must not become a second Rainver"). Config at
`~/.rainver-host/config.json` (override root via
`RAINVER_HOST_CONFIG_DIR`), mode 0600, the **only** place a workspace's
real local path is ever written down. It also records the daemon's `trust`
mode, written with the credential it registered with. A config with no
`trust` field is a paired host.

### Location lease, Task worktrees and `git_after`

See [Room delegation admission](rooms.md#isolated-delegated-execution) for
workspace access, sibling scheduling and Host thread scope. Once admitted,
each Run still needs the Host leases for its placement.

An enforced read-only launch mounts all workspace attachments read-only, even
with a write grant. Both [personal namespace modes](#personal-namespaces)
require verified support and refuse native fallback.
[`launchLeasePlan`](../../packages/host-daemon/src/execution.ts) receives
`config.trust === "strict" || personalRead`, so a writable Run in a personal
namespace uses writer leases.
Readers share the primary Location id (when present and no `taskKey`) and
ordinary attachment ids. Writers take those ids exclusively for the primary
and write-granted attachments only. A primary
[`review_commit`](../../packages/host-daemon/src/workspaceReview.ts)
review on a capable personal Host also shares the existing worktree key, waits
for active commands and verifies the frozen branch tip, HEAD and clean tree.
An observing launch (`isolation.observe`, a coordinator woken while its Agents
write) takes only the shared repository gate: it starts beside the writer in the
same worktree, enforced read-only, and records no diff or baseline. The worktree
must be the Location repository's own, as for any other Run in one, until the
launch starts. A Host
declares support as `workspace_read_only.observe = 1`.
<a id="worktree-lease"></a>*The worktree itself* has a lease of its own beside
the Task or workspace key, `worktreeLeaseKey`, which orders its changes and the
host commands that look for it. A command shares it from before it looks for
the worktree until it is over. Whatever makes, replaces or removes the worktree
has it exclusively: a launch from when it holds everything else until the
worktree is prepared, or for a review verified, and `withTaskHeld` and a
publication into another workspace throughout, refused rather than waiting. So
a command never finds a worktree half made or gone for the moment, nor takes
its absence for a Task that was worked on in place, and none is changed under a
command. A command does not wait for a Run, which has given this lease back
before it starts, and can run beside it in its worktree. Waiting is in order of
arrival and ends with a stop or a revocation like any other lease. The key sorts
behind all others, so who holds it waits for nothing else;
`prepareExecutionWorkspace` gives it back while it waits to capture a baseline.
A regular `taskKey` replaces the primary id. It and every `execution_workspace`
attachment worktree key stay exclusive even on a read-only launch.
The primary path (including managed roots) and its `workspace-git` key
are shared for explicit enforced `read_only`, otherwise exclusive. A `taskKey`
takes the worktree path exclusively and skips the primary Git key. Ordinary
attachment paths additionally allow sharing for a read grant, but their Git
keys require explicit `read_only` to share. Launches share the separate
[repository gate](../../packages/host-daemon/src/repositoryGate.ts) for every
repository reached. Branch alignment takes it exclusively.
[Lease acquisition](../../packages/host-daemon/src/locationLease.ts)
sorts and deduplicates each set of requests, with exclusive taking precedence.

<a id="launch-place"></a>*Where a Run works is found once*
([`locationPlace.ts`](../../packages/host-daemon/src/locationPlace.ts)), before
its leases are decided: the path as registered, the directory it leads to with
no link left in it, and what Git says there: the canonical repository and, for
a Task, what kind of checkout it is (`IdentifiedPlace`).
`canonicalPath` has the system resolve the links: `..` in one is the parent of
the directory reached so far, which can be another than its text folds to. A
path that is not there yet keeps its name, for leases to be planned on it. One
that goes back up from something that is not there leads nowhere: it has no
directory, a Run or command there does not start, and it overlaps no other. The
Run is told that path. The Host uses that directory for everything else: leases,
the check for a repository, the process's own working directory, what a
namespace mounts at the path (`StrictBind.source`), inputs, the baseline and
what is delivered at exit. It never goes through the link again. Two looks
(`lookAgain`) compare the place with what the registration names by then. Git
is asked first and the registration read last. That what Git was asked about is
still on disk as it was is checked after both, without a wait, so a repository
that comes or goes during a look is a change too. `repositoryMarks` tells for
that what Git finds from the directory, by its rules: the first one, there or
above, with a `.git` that is a repository, or a file, as in a linked worktree of
this Host's or a person's, or that is itself a bare one. A repository has a HEAD
that can name something, and objects and refs in the directory that is its own or
its `commondir` leads to. A `.git` that is a file and leads to none fails, as it
does for Git. Which directories these are counts, not how a path to them is
written, nor what a commit changes. Nothing else does: no file of a project
whatever its name, no empty `.git`, and nothing above the repository found. Only
where a Task was to get a worktree is any `.git` directory that comes or goes a
change, as a checkout by it is not to be worked in (`checkLocationRepository`).
Where a Task is to work in the checkout because that has no commit, so is
anything that could give it one (`unbornMarks`: HEAD, the refs it leads to, and
where refs are packed):
- With the leases held, after every wait and before anything is prepared. A
  Location that leads to another directory, or is no longer registered, is
  refused with `workspace_location_changed`, also when it leads to a repository
  held for an attachment. The same directory with another answer from Git is
  no refusal: the Run it waited for may have run `git init` or made the first
  commit. What to hold is then decided anew, below.
- As the last wait of every launch, together with all of its attachments
  ([the last look](#last-look)). By then any difference is refused, the first
  commit of a checkout a Task was to work in included. For a Run in a worktree,
  a merge's included, the place is its working directory there; its Location no
  longer matters. The worktree must still be one Git can use, and the
  repository's by the entry found when it was prepared (else
  `execution_workspace_git_entry_unverified`), which is also the one mounted.

<a id="last-look"></a>*The last look.* `refusedUse` (`src/worktreePlace.ts`) is
the last wait before anything is started, a Run or a command. It is given all
that is about to be used (`PlaceUse`), each with what it is refused with: the places it rests on and,
of a worktree, what one look at it found (`WorktreePlace`: its root, its entry,
the directory used). Mounts, `RAINVER_WORKSPACE_ACCESS` and the roots of inputs
come from the same records. Looks taken one after another would let the first go
stale during the next. So there is one (`lookAgain`), for every place and the
top of every worktree, and after that, without a wait, what Git does not tell of
a worktree: it is still the repository's by the same entry, as another worktree
of that repository would not be, and the directory used is still one in it and
no link. The first that is not so is what the refusal names.

To recognise a worktree is less than to use it. `ownEntry` compares the paths
between worktree, entry and repository as text, and allows an entry without
`commondir`: upkeep must also find a worktree that Git can do nothing with, to
keep what is in it. For what is to be started in one, the same paths are
followed on disk (`leadsFrom`), and the last look has Git's answer for it.

*Deciding anew.* [`planLaunch`](../../packages/host-daemon/src/launchPlan.ts)
decides the leases and whether a Task gets a worktree, from what was found and
without looking anything up. When Git's answer changed, the launch gives all its
leases back and queues again behind whoever waits: taking more beside those it
holds could have two launches wait for each other. Its own directory and those
of its attachments stay the ones first found. Only Git is asked again, in those
directories. An ordinary attachment that was in the same repository as the
workspace, or like it in none, and is again, goes with it. Any other keeps the
repository it was admitted with, and the later looks refuse it if that is no
longer so. A launch decides at most `LAUNCH_PLANS` times (no repository, one
without a commit, one with), then it is refused with
`workspace_location_changed`. It can be stopped throughout, while it queues
again included.

<a id="command-place"></a>*Where a command runs* is held to the same record
([`commandPlace.ts`](../../packages/host-daemon/src/commandPlace.ts)).
`commandLocation` is the one reading of which Location a `command_run` names,
in its `workspace` or by `workspace_location_id` alone; a `scratch_workspace`
or managed one names none. Once the command is let into that Location it is
looked up in what is registered by then, and its repository is held. All else
follows from that one look, not from the Location again:
- *In place* the command is told the path as registered. The directory found
  is its working directory, what a namespace mounts at that path, and what
  `report_entries` lists. It need not be in a repository.
- *In a worktree* it runs in that of the repository held, looked for in the
  directory found (`findCommandPlace`), first of all and again at the end.
  Without one a Task's command runs in place and that of an
  `execution_workspace` is refused with `execution_workspace_missing`. A Task's
  worktree that is there but broken, or whose Location leads to another
  repository or to none, is refused (`existingTaskWorktree`), never replaced by
  the checkout. So is a command whose Task gets or loses its worktree in between.
  This Host does neither while the command is there
  ([its lease](#worktree-lease)); others can, so that there still is none is
  checked with the last look, after its last wait.

`confirmCommandPlaces` is the last wait of every command, native or in a
namespace, and supplies what it is told and what is mounted, of where it runs
and of its [attachments](#command-attachments) alike. It finds all of them again
as at first, which takes several waits, and then compares all they rest on
together, by [the last look](#last-look). Only the check for a revocation, which
comes before any other refusal, and the spawn follow, without a wait.

A Location that leads to another directory or repository, or is no
longer registered, is refused with `workspace_location_changed`, also when it
leads to a repository held for an attachment; a command in an
`execution_workspace` keeps `execution_workspace_repository_unavailable` for
it, or `execution_workspace_missing` if the look for its worktree finds no
repository there. Unlike a launch, a command never decides anew what to hold.

A review is held to two places at both looks: what it works in, and the
Location its worktree is of, as registered now. That must also lead to the
repository held, and the worktree be that repository's own, at the last look by
the entry found when its version was verified. Any difference is refused with
exactly `execution_workspace_review_unavailable`, with no guidance
after it: the server records a refusal only by its bare name
(`recordReviewRefusal`) and would otherwise leave the review pending.

<a id="review-inputs"></a>*A review in a subdirectory* has the whole worktree
mounted read-only, as a Run in a worktree of its own has. Git finds its entry at
the top, and the frozen version was verified for the whole worktree. This grants
nothing new: the server scopes a Run to a subdirectory only under a grant of the
repository's root, and the frame names the root's Location.

That grant's other names, the root's Location and any directory of the
repository attached beside it, are the worktree under review too. The server
sends no workspace for them (see "Delegated workspace placement"). A frame can
still name a fork for one: an older server's, or one that an earlier dispatch
bound and no Host launched. The Host recognises these by the Location of the
workspace they are sent with (`underReview` in `src/workspaceReview.ts`), and
resolves each in the verified worktree while it prepares the attachments. The
read-only mount, the path in `RAINVER_WORKSPACE_ACCESS` and an input by that
Location are all that one directory. The fork is prepared and its launch
reported, because the server waits for that before it can save it, but the Run
is given nothing of it, so what becomes of it later does not keep the Run from
starting. The worktree under review is itself never prepared. An
attachment of any other Location keeps its own fork and its own errors, even if
that Location leads to the same repository.

All the directories attached of the reviewed version are looked up at once,
before any fork is prepared (`reviewedDirectories`), and the review is refused as
above if it lacks one, whether or not an input is in it. The forks the frame
names, those of other repositories too, are still launched and reported with that
refusal (`execution_workspace_reports`). The server settles a delegated fork by
its launch receipt and takes no missing receipt as proof that nothing ran, so one
that was never launched would stay pending and keep its slot from later forks.

That is all these forks are launched for (`launchBoundForks` in
`src/workspaceAttachments.ts`). Nothing is mounted, so no attached directory is
looked up in them. Each is launched on its own: one that cannot be is logged by
its id, has no receipt, and does not keep the others from theirs. It is tried
once, whatever number of names it is attached by. A repository stays that of the
first fork launched or tried in it; another fork there is refused as for any Run.
The last wait before one is launched is a single look (`lookAgain`), after Git was
asked of its repository: at where the review was admitted, and at whether the
fork's Location is still registered as the directory Git was asked of. Nothing
else is awaited before `prepareExecutionWorkspace` reserves the launch. Once the
Run is stopped, or the review's Location is not what it was, neither that fork
nor a later one is launched. If only the fork's own Location is not, that fork is
logged and the others go on. A stop is also looked for before each step towards a
fork (reading what is registered, asking Git, that look), as each can take as long
as Git is given: what is under way is not interrupted, but nothing more is begun
before the stop is answered. Those launched by then are reported with the stop as
with the refusal; `inspect` answers with their receipts if that frame is lost.

The review's Location is looked at again right before the attachments are
prepared, and again when one cannot be. If it was unregistered or leads
elsewhere, the review is refused as above. In the first case nothing is
prepared, and a fork that was never launched stays pending. If it is what it
was, the failure is answered by its own name. A stop comes before either.

[Workspace preparation](../../packages/host-daemon/src/executionWorkspace.ts)
briefly shares the source Location, path and Git keys only when capturing a
baseline without an existing branch or supplied base, or refreshing an eligible
idle workspace against its target.

Holders and waiters are launch attempts (`launch_id`), not logical Run ids.
A waiting attempt emits `waiting_for_workspace`; cancellation removes only that
attempt. Leases release in `finally` after the exit tree and diff are captured,
or on launch failure. An attempt queued for the leases it is decided on
(`LaunchAttempt.waiting`) counts toward `hasInFlightRuns` but does not hold up
the replacement of a runtime. Physical-path and git-common keys also serialize
configured overlapping roots and aliases; these supplement the same
attempt-scoped FIFO leases.

<a id="launch-stop"></a>*A stop* is a state of the attempt, not of one wait.
`launchAttempts` has every attempt from its frame until its child is registered,
and a `terminate` or a revocation aborts its `stopped` signal. Each request for
a lease in its name is given that signal, also those made while its worktree or
those of its attachments, forks of a refused review included, are prepared.
`acquireLocationLeases` ends a wait under way with it, gives back what was
just granted, and begins none after it. So a stopped attempt never queues again,
whatever it was reading when it was stopped, and does not have to be looked for
in a queue. Git that is already running is let finish. What was launched by then
keeps its receipt, and the answer is that the Run was stopped.

<a id="launch-answer"></a>*The answer* of an attempt, its `complete`, is sent by
one function (`completionOf` in `src/execution.ts`) from when the attempt holds
anything until its child has exited. The attempt has the attachments prepared for
it (`LaunchHold.attachedWorktrees`) each from when that one's receipt is written,
not once all of them are, and the answer has the receipts of those
(`execution_workspace_reports`) however it ends: refused, stopped, failed at a
later step, or run. A repository attached by several names is there once. One that
was not prepared is not, nor is the worktree the Run itself works in, which is
reported as `execution_workspace` and only by a Run that ran.

<a id="review-diffs"></a>Read-only reviews observe Git-visible content.
Ignored files can escape detection and external writers can change the tree.
`personalRead` always tries to capture the starting tree, in a `taskWorktree`
of its own too. For any other Run, an existing `taskWorktree`'s `startCommit`
supplies the baseline. Without one the daemon tries to capture the starting tree.

- On a personal Host, `personalRead` captures tree IDs in a read-only
  namespace with a disposable index and object store outside the repository.
  In a worktree that is the tree of all of it, also for a Run that works in a
  subdirectory.
  Clean filters cannot write back to the workspace. Comparing the baseline
  and exit IDs yields `""` for a match, `External workspace change during read-only review`
  for a mismatch and `null` if either is unavailable. A commit never stands in
  for an unavailable tree.
- A strict Host can collect actual diff text from the baseline to the exit
  tree. Without a baseline, `captureWorkspaceDiff` falls back to HEAD or
  the empty tree if HEAD cannot be verified. This can include pre-existing changes.
  Capture can return `null`.

At exit the daemon attempts a [diff upload](#diff-receipts) only when
`(!reviewRef || namespaceReady) && (diff !== null || gitAfter)`.
It includes `git_before` and `git_after` (branch and HEAD) independently
when captured, skipping both captures for `hold.worktree` or `hold.resolution`.
It includes `workspace_tree_before` only without `taskWorktree` and with a
baseline of 40–64 lowercase hex digits. Run output, temporary files and
runtime profile state remain writable outside the source directory.
Review reports go to `RAINVER_OUTPUT_DIR` as ordinary outputs.

`terminate` carries the `launch_id` of the dispatch the server is waiting on:
the daemon cancels that attempt's wait or signals that attempt's process and
nothing else; a `terminate` without one cancels every queued attempt of the
run and signals its running one. An attempt still being prepared — resolving
its workspace, or between being granted its leases and spawning — is
[stopped](#launch-stop) and completes without starting (`launchAttempts` is
kept per launch attempt, so a retry's cleanup never clears an earlier
attempt's entry). A host is owed every stop it was not handed, at its own
strength, graceful or forced (`LaunchStops`): one asked for while the host was
offline, one whose send threw on a connection still counted online, one whose
connection was lost before the host answered, and the forced stop of each
dispatch given up on: `host_disconnected` after the reconnect grace window, a
time limit, or a launch frame whose hand-over threw (the host may have it). They are sent, by launch, when the host reconnects, so a launch
the daemon still had queued for its directory never starts after the server
reported it failed; one that cannot leave then stays owed and holds up none of
the others. A graceful stop is owed as graceful: the daemon escalates it itself
5 s after its signal. `sendTerminate` returns false for a stop that is only owed.
The daemon's `complete` for the launch ends the debt. Up to 500 are kept for one
host; past that the oldest graceful one is lost before any forced one. A revoked
host is owed nothing (`forgetRevokedHost`): it never reconnects, and its daemon stops its own
Runs and ordinary host commands (`runHostCommand`) on the revocation close.

A launch has one stop at a time, whoever asks for it: a person, the Run's
cancellation Job, a time limit, checkpoint recovery or the launch's own adapter
(`hosts/launchStops.ts`, behind `HostConnectionRegistry.stopAttempt` and
`sendTerminate`). It sends one graceful `terminate`, waits 5 s, sends one forced
`terminate` and waits 2 s. A request that arrives meanwhile joins it, gets the
same outcome and can only move it forward: one that asks for a forced stop ends
the grace at once, and none restarts or shortens it otherwise. Only the Host's
own `complete` for that launch confirms the stop, or the launch turning out
never to have left this server; `endDispatch`, where the server gives up on a
dispatch, confirms nothing. Before forcing, a launch given back unsent ends the
stop without a signal. On a new connection the current signal is sent again,
since the last one may have been lost with the old socket, and the time already
waited still counts. A stop whose signal cannot leave ends unconfirmed at once.
Every step has a timer, so no stop outlives its seven seconds by more than the
bounded two-second reading above; `RunExecutionControl.stop` gives each of its own
readings of the attempt 5 s, and one that takes longer leaves the stop
unconfirmed. After a server restart nothing is under way, and the cancellation Job starts a new stop from
the recorded launch.

Server side, `HostConnectionRegistry.receiveWaitingForWorkspace` marks the
live dispatch (nonce-checked) until `launched` or `complete`;
`isWaitingForWorkspace(runId)` is read by `runs/turnReadModel.ts`, which
reports a `running` Run so marked as `state: "blocked"`,
`blocked_on: "workspace"` through the existing blocked-turn rendering.
**The silence notice starts at `launched`.** A Run has no default time
budget (see "no default whole-run time budget" above), and a launch queued
behind another writer (or for a built-in host slot) is not timed out either:
the dispatch waits until the daemon reports `launched`, the user stops it, the
host disconnects, or an explicitly set limit — measured from dispatch, so the
queue wait counts — is reached. The silence-notice timer does not run before `launched`.

**Task worktrees and Task branches (ADR 0016 §11).** `withTaskWorktree`
(`runs/remoteHostCliAdapter.ts`) sets `LaunchWorkspace.worktree: { task_id }`
for a write-capable execution Task Run on a Location — its contract came from
a Task, `run_type` is `agent`, and its sandbox level is not `read_only`
(`executionTaskId`); a planning or read-only Run and every Conversation turn
work in the checkout. The verification target carries the same workspace.

*Where.* One worktree per Task, never inside the person's checkout:
`realpath(<config>)/task-worktrees/<location_id>/<task_id>`
(`src/taskWorktree.ts`; parents created 0700 one component at a time, each a
real directory; the Task id must be a valid ref component). It checks out
`rainver/task-<task_id>`, created when absent — compare-and-swap, create-only
`update-ref` — at the tip of the main branch (`src/mainBranch.ts`: the local
branch `origin/HEAD` names, then `main`, then `master`, else the checkout's
current branch or detached commit — never a `rainver/task-*` branch, which
names no main branch, so a merge there answers `no_main_branch`; nothing is
fetched or pushed). A merge resolves the main branch the same way when it
runs, not as it was when the Task branch was made. It is made
with `git worktree add --lock` (locked because the entry records the daemon's
path, which from the built-in host's neighbours looks prunable) and nothing is
written in the checkout beyond git's own worktree entry and the branch — no
`.rainver/`, no `info/exclude`. `checkLocationRepository` decides from the
filesystem first: no real `.git` directory at the Location's top (a
subdirectory, a `.git` file pointing elsewhere) or an unborn HEAD (a freshly
`git init`ed managed folder) runs the Run in place under the Location's lease,
with `git_before`/`git_after` as for any in-place Run; a real `.git` directory
that is git's common directory with a commit gets the worktree; a real `.git`
directory git fails or refuses on (a planted `core.worktree`, a broken HEAD, a
branch whose commit cannot be read, or a ref Git skips as broken with no more
than a warning: `readRefsUnder`), or a Location that cannot be looked at,
fails the launch ("This Location is a git checkout Rainver cannot make a Task
worktree of: …"), as does a worktree that cannot be prepared — a Task never
falls back to writing a checkout that is a repository. The branch is never
moved while it is checked out anywhere else.

The daemon never runs `git worktree prune`, `unlock` or `repair`: `.git` is
Agent-writable, prune deletes through a symlink planted under `.git/worktrees`
and drops the person's own entries, and repair rewrites every entry there —
a planted one makes git write a `.git` file into any directory it names. It
removes a worktree with `git worktree remove --force --force` (ten-minute
timeout, as for `add` and each capture step), and when git refuses, deletes
only a real directory that resolves to itself and then only that worktree's
own entry — a real directory under a real `<common>/worktrees` whose `gitdir`
backlink names it. Pointer files an Agent can write (a worktree's `.git`, an
entry's `gitdir`) are read with `O_NOFOLLOW|O_NONBLOCK`, as regular files, at
most 4 KiB. A worktree is recognised only when its pointer (relative ones
resolved) names a real entry under `<common>/worktrees` whose backlink points
back and git lists it at that path; when exactly one entry's backlink names
it, the daemon rewrites the pointer itself (`relinkWorktree`), and otherwise
the worktree is unrecognised. A symlink, file or FIFO at the worktree path is
unlinked, never followed.

A `<config>/task-records/<location_id>/<task_id>.creating` marker is written
before `git worktree add` and removed once the worktree checks out; a worktree
found with the marker still set (an add killed midway, which leaves a
complete-looking, partly checked-out tree) holds no Run's work and is deleted
without capture, and a command asked to run in it fails.

*Quarantine* is `<config>/task-worktrees-quarantine/<location_id>/`, one
target `<task_id>-<time>-<rand>` (and its `.git-modules` sibling) per event,
created only when something is moved there. A worktree kept **whole** is never
deleted automatically; the **parts** of a worktree whose work is on the
branch go to a `-retired` target, which the sweep deletes 30 days after the
time in its name — a repository with submodules leaves one set per Run. A
worktree goes there **whole** when a launch or branch delete
finds an unrecognised directory at the path (recognised: its `.git` names a
real entry under `<common>/worktrees` whose backlink points back, whose
`commondir` is absent or names this repository, and which git lists at that
path — `git worktree list --porcelain -z`); when git cannot capture it (at a
launch committing another Run's leftovers, at the sweep, and at settle, which
then answers `ok: false` saying the uncommitted work is not on the branch); and
when taking it down fails part-way (whatever is left). When a worktree whose
work is on the branch is taken down — at settle after its commit, at launch
after leftovers, at the sweep, at branch delete — only **parts** go there:
each directory below its top holding a `.git` (a nested repository, ignored
directories included; a symlink-free walk that does not descend into them),
and each unreadable directory, at `<target>-retired/<relative path>`, plus the entry's
`modules/` (submodule git directories) at `<target>-retired.git-modules`; the rest —
files already on the branch, and ignored files — is deleted. A nested
repository with a commit is committed only as a gitlink, so its files and
history exist only there; a preserved submodule git directory still names the
old worktree in `core.worktree` and is opened with `--work-tree`. An
unrecognised directory found by a settle is left in place (`ok: false`, no
fallback to the branch tip) and skipped by the sweep. After a settle has
recorded its commit, taking the worktree down is best-effort and the settle
still answers `ok`.

With the Task's lease held, launch, settle, delete and sweep clear exactly two
stale locks a killed git leaves — the entry's `index.lock` and
`refs/heads/rainver/task-<task_id>.lock` — when they are regular files older
than ten minutes or dated more than a minute in the future.

*Serialization.* A Task's execution Runs run one at a time. Server side, the
`agent_run` job defers (keeping its attempt) while another execution Run of
the same Task on the same Location has started and not ended — `running`,
`cancelling`, or parked on a delegated Agent or its own review request (a
failed Run a supervisor holds for review has ended and does not count) — is
`queued` with a live job and was admitted first (so two Runs checking at once
agree on an order: a Run that already started — a parked Run resuming keeps
its `started_at` — before one that has not, then by admission), or still has a
settle owed to its host (`taskRunAhead`, joined through `task_runs`). Only a
`queued` Run waits: a `running` one whose job was reclaimed after a worker
died has already taken its turn.
Daemon side, a launch takes the lease `task:<location_id>:<task_id>` (plus its
`workspace_access` write leases, but not the Location's), so a second launch
of the Task queues with `waiting_for_workspace`, and then also waits for a
verification command still running in the worktree.

*Launch.* With the lease held, `prepareTaskWorktree` deals with what it finds
— an interrupted add is deleted, an unrecognised directory quarantined, a
listed entry whose directory is gone removed, a worktree an Agent switched off
the Task branch has its content committed onto the branch and is recreated —
and
reads the per-Task record `<config>/task-records/<location_id>/<task_id>.json`
(`{ run_id, start_commit, location_root, updated_at }`, 0600, atomic; ids
validated before any path is built from them). The same run id not yet
settled (a retry, a parked Run resuming) reuses the worktree untouched and
keeps its original start commit. A run id already settled — a supervisor retry
after a failed Run's settle — continues that Run when the branch tip is still
its settled commit: the worktree is recreated at the tip, the original start
commit is kept, and its next settle replaces the earlier commit, so a retried
Run still ends as one commit; if anything landed on the branch since, it
starts from the tip. Any other Run first has an earlier unsettled Run's
leftovers committed on top of the tip as one unsigned system commit
(`Rainver <rainver@localhost>`, naming that run), and starts in a freshly
recreated worktree at the new tip. The Run's diff baseline is its start commit,
so its uploaded diff includes commits the Agent made itself. `complete`
carries `task_worktree { branch, start_commit }` only when the process ran in
the worktree, and the worktree is kept after `complete`.

*Verification.* The server verifies in the Task worktree — a `command_run`
whose workspace names the Task runs there when the worktree exists (a
read-only check: it changes nothing in the repository), in the Location when
none does, and errors when an unrecognised directory is there, also when the
Location is no longer in its repository ([where a command
runs](#command-place)) — and git-backed verifiers diff against the reported start commit
(`base_commit_sha`).

*Settle.* After verification, whatever the Run's outcome — also for a Run
given up on a timeout or a lost host, which never sent `complete` (a parked
Run is never settled) — orchestration asks the daemon to `task_run_settle`
(`runs/taskRunSettlement.ts`). Author and committer are the Agent at
`<agent_id>@agents.rainver.invalid`; the message is the Task title (with the
outcome when it is not `succeeded`), the first 20 lines of the Agent's
reply (redacted as the Run's stored summary is), and `Rainver-Task:` /
`Rainver-Run:` / `Requested-by:` trailers. The
daemon captures the whole working tree through a temporary index, and when it
differs from the start commit's tree writes `commit-tree --no-gpg-sign -p
<start_commit>` — squashing the Agent's own intermediate commits away — and
moves the branch by compare-and-swap from the tip it read; then it removes the
worktree. Files the repository ignores (`.gitignore`, `info/exclude`,
`core.excludesFile`) are never committed and go with the worktree — at settle,
branch delete, sweep, and whenever the worktree is recreated; a nested
repository is committed as its commit id only. Capture steps get ten minutes
each. It answers `task_busy` while a launch of the Task, a command in the
worktree or another settle, delete or sweep holds it, and refuses when the
branch no longer contains the Run's start commit. The answer is recorded in
`<config>/task-runs/<run_id>.json` with the start commit (kept 30 days); a
repeated settle replays it unless a later attempt of the same Run has
launched since, which settles anew. A Run that never ran in the worktree (the
Location is not a git checkout) is answered with neither branch nor commit,
and the server records nothing; and the server keeps it as the Run's
`output_json.result.task_branch { branch, commit, error }` — also when a
cancellation wins the terminal publication. A settle that fails is a
`task_run_settle_failed` warning, not a Run failure. One the host did not
answer (`host_offline`, `host_timeout`) or refused as busy (`task_busy`) is
owed: a durable `task_run_settle` job (`hosts/taskBranchJobs.ts`) retries it
once the Run has published, defers without spending an attempt while the host
is unavailable, gives up as `location_unavailable` once the Location is no
longer active or its host is revoked, and writes the answer into the same
record; the Task's next Run waits for it. A settle the host refused otherwise leaves
the change in the worktree for the Task's next Run or the sweep.

*Cancel and delete.* A Task moved to `cancelled` or soft-deleted enqueues, in
the same transaction, one durable `task_branch_delete` job per Location its
Runs worked on (`hosts/taskBranchJobs.ts`). The job skips a Task
reopened since and a Location no longer active, defers while a Run of the Task
has not ended (a queued one only with a live job) or its settle is owed, and defers without spending an attempt
while the host is unavailable or answers `task_busy`; a host's `hello` brings
its waiting Task branch jobs forward (`wakeTaskBranchJobs`). What these jobs
and the merge share — the job names, which host answers mean "not now" and
how long to wait (`deferForHostAnswer`), whether a Location can still answer
(`loadTaskLocation` / `taskLocationUsable`), the Task's workspace as the host
resolves it (`taskWorkspace`), the owed-settle predicate — is
`hosts/taskBranchRequests.ts`, which neither imports. The daemon
removes the worktree, deletes exactly `refs/heads/rainver/task-<task_id>` by
compare-and-swap and drops the Task's record. The worker registers the shared
`task_merge` job in `composition/taskMergeHandler.ts`. It checks the stored merge row
to dispatch to the Task branch merge or workspace integration and routes exhausted
attempts to the corresponding finalizer.

*Sweep.* On connect (after `hello_ack`) and every 24 hours the daemon sweeps
Task worktrees last used more than a day ago (the record's `updated_at`, else
the directory's mtime; re-read once the Task's lease is held) with no live or
queued launch and no running command:
it commits their leftovers on top of the tip, takes the worktree down
(removed, or quarantined as above), and keeps the record so a later settle or resume still counts from the Run's
start commit. It never deletes a branch. A paired host resolves Locations from
its registrations, the built-in host from the recorded `location_root` while it
is under `RAINVER_HOST_WORKSPACES_ROOT`; a Location it cannot resolve keeps
its directory and logs a line. On the built-in host `<config>` is the
bind-mounted `cache/host-daemon`, so worktrees survive container restarts;
wiping that cache loses only uncommitted work in unsettled worktrees.

**Merging a done Task (ADR 0016 §11).** Each `done` write — automatic
acceptance (`projectWork/settlement.ts`), a person (`tasks/repository.ts`
`updateTask`), the Agent's `task.complete` (`projectWork/taskActions.ts`) —
calls `enqueueTaskMerges` (`hosts/taskMerges.ts`) in its own transaction: one
`task_merges` row per Location an execution Run of the Task names (settled or
not — a Run that closes its own Task does so before its settle, which the
merge then waits for; a Location with no Task branch answers `no_changes`),
keyed by Task × Location × basis (the write that asked), with a `task_merge`
job. An *execution Run* here and everywhere the merge looks at the Task's Runs
— which Locations it merges into, whose contract it verifies again, which
Agent resolves its conflict, who authored the Task commit — is one definition
(`tasks/executionRuns.ts`): an Agent Run allowed to write in a role other than
`planning`, `review` or `merge`. `requested_by_user_id` is whom the merge acts
for: on a paired host its owner (ADR 0016 §3), whoever closed the Task;
otherwise the person whose `done` write asked, or the Task's creator when
nobody did. The job runs as that user and a resolution Run is admitted for
them. A Task closed again replaces, on each Location, only a merge that
stopped there (a conflict, failed checks, a failure — superseded); one under
way, or verified and waiting for the checkout, is left to finish and lands
the branch as it is when it gets there, the new close's work included, so
nothing new is asked for beside it. The job drives the row through the host's
steps; no step uses git's sequencer (`rebase`, `cherry-pick`), whose state
files a Run could write and git would obey:

1. `rebasing` — `task_merge_prepare`: the daemon squashes the branch since its
   merge base with the main branch into one unsigned commit (`commit-tree`,
   compare-and-swap) — authored by the Agent of the Task's latest execution
   Run, the Task title and description head, a `Rainver-Task:` trailer and a
   `Requested-by:` trailer naming the Task's creator — and merges it onto the
   main branch's tip with `git merge-tree
   --write-tree` (git 2.38 or newer, else `git_too_old`), every merge driver
   the repository's own configuration defines disabled. Clean: the merged tree
   becomes the Task commit (`commit-tree -p <main tip>`, the branch moved by
   compare-and-swap) — `rebased`, with `main_branch`, `onto_commit`,
   `task_commit`; a merged tree equal to main's means `no_changes`, which ends
   the merge and deletes the branch. Conflicts: the merged files, markers
   included, are written into the worktree (`read-tree --reset -u`) with HEAD
   left on the squashed commit — no sequencer state is created — and the
   merge goes to step 2. Any error restores the squashed commit.
2. `resolving` — the Task's Agent gets one resolution Run
   (`tasks/mergeResolution.ts`): the Agent, runtime profile and host thread of
   the Task's latest execution Run, on the same Location, `task_runs.role =
   'merge'`, `trigger_origin = 'system'`, the contract naming
   `task_merge_id`, admitted as any Task Run is for the merge's requester
   (Project write access, the host's owner, the Task's budget — a `done` Task
   is admitted only for this; a refused admission hands the conflict to the
   person) and then through the subscription quota gate
   (`admitAgentOriginRun`), in the same transaction as the merge's move to
   `resolving`. The conflict's main branch and base are recorded, so the Run
   is told the other side by name. It launches into the worktree as the merge
   left it (`worktree.merge_id`: no preparation, leftovers or start commit,
   never settled), told the Task's side (HEAD) and the main branch's, and the
   conflicted files: edit or delete each, and do nothing else — no commit,
   reset, stash, checkout or branch move. The merge waits for the Run to end
   (a failed one a supervisor holds for review counts as ended), then
   `task_merge_continue`. When the Run left HEAD off the Task branch, deleted
   the branch, or moved it anywhere but a descendant of the squashed commit,
   the daemon puts the conflict back as the merge left it — branch at the
   squashed commit (recreated if deleted), HEAD on the Task branch, the merged
   files rewritten — and answers `unresolved`. Otherwise it captures the worktree through a private index
   seeded from the merged tree and builds the result as the merged tree with
   **only the conflicted paths** (and anything beneath them) taken from that
   capture: everything else stays as the merge wrote it, so a Run that reset
   or stashed cannot revert the main branch's changes, and anything more the
   Task needs is for a later Task Run. A conflicted path is `unresolved` while
   its blob holds a marker line (seven or more `<` or `>`, so a longer
   `conflict-marker-size` counts), while a conflict that had no markers (a
   binary file, a modify/delete) is left exactly as the merge wrote it, or when
   git cannot say; every path is when the conflict list was too long to answer
   in full (500 paths); and a result equal to the main branch's tree is too —
   keeping nothing of the Task is the person's call, so continue never answers
   `no_changes`. Else the result becomes the Task commit on `onto_commit` (its
   id recorded before the branch moves, so an interrupted continue finishes on
   retry). A Run stopped before it worked, an unresolved answer, or a second
   conflict gives the conflict to the person: `task_merge_abort` restores the
   squashed commit, to merge by hand, and the merge is `conflict` (`failed`,
   if the host could not give the worktree back).
3. `verifying` — the Task's declared checks again, in the merged worktree
   (`verifyTaskWorkspace`, `runs/verification/engine.ts`): the checks a
   workspace can answer (commands, tests, file and git checks, recipes), from
   the Task's latest execution Run's contract and the Folder's recipe,
   git-backed ones against `onto_commit`; a check that could not run fails the
   gate, unless the host went away (then the merge waits). Failed →
   `verification_failed`, and the main branch does not move — also after an
   Agent's resolution, whose checks failing is not handed back to it. Files a check
   leaves behind are thrown away, never merged.
4. `task_merge_finish` — the daemon fast-forwards. It waits
   (`waiting_local_changes`) while someone is busy with the main branch — a
   rebase or bisect of it in any worktree, a merge, cherry-pick or revert in
   progress in the checkout holding it. When the Location's checkout has the
   main branch checked out it takes the Location's lease (`location_busy`
   defers), rechecks HEAD, carries the person's uncommitted edits on files the
   Task commit also changes onto its content by a clean three-way merge per file
   (`localChangeReconciliation.ts`, preimage kept under
   `refs/rainver/local-preimages/`), waits while any such merge is not clean —
   or an existing file, ignored ones included, where the Task adds different
   content, or a file where the Task needs a directory, in either case one
   `onto_commit` does not track — then runs `merge --ff-only
   --no-overwrite-ignore --no-autostash` and confirms the main branch moved;
   a durable Host journal protects the index and working edits until both are
   restored. Replaying the exact publication finishes that work first. A newer
   independent edit leaves the journal pending and the edit intact. For a
   branch without a checkout the daemon moves the ref by compare-and-swap from `onto_commit`. The
   main branch checked out in another worktree is `main_checked_out_elsewhere`.
   A main branch no longer at `onto_commit` (`main_moved`), or a host whose
   record of the merge no longer matches, goes back to step 1 — a main branch
   that moves under the merge five times in a row stops it instead
   (`failed`, `main_kept_moving`: each move costs the Task's checks again),
   and the next move of the main branch tries it again from a clean count;
   one already at `task_commit` (a crash right after the fast-forward) is
   `merged`. `merged` removes the Task worktree and branch.

The daemon's merge record (`<config>/task-records/<location_id>/<task_id>.merge.json`,
state `preparing`, `conflict` or `rebased`, with the merged tree and each
conflicted path's object in it) holds the worktree while a merge
is under way: settles answer `task_busy` and the sweep skips it; an ordinary
launch is refused while it is `preparing` or `conflict` and drops a `rebased`
one (a merge that stopped after rebasing), running from the rebased commit.
Finished merges are answered again from `<config>/task-merges/<merge_id>.json`
(pruned after 30 days).

Server side, a Task's Runs on that Location wait while its merge is `queued`,
`rebasing`, `verifying`, `resolving` or `waiting_local_changes` (its own
resolution Run excepted, and a Run resuming from a delegated Agent or a
review, which the merge waited for), and a merge waits for the Task's Runs
that started and have not ended — a resuming one included — and for owed
settles, but not for one not yet started, which waits for the merge instead;
the resolution Run waits for nothing, and starts a host thread of its own
when another of the Task's Runs is queued on the Task's. A Task that leaves
`done` — reopened, cancelled, deleted — withdraws its merges
(`withdrawTaskMerges`), and a merge re-reads the Task before each host step
that changes something, so one reopened while it verified does not move the
main branch: each is superseded only once the host has given back what it
held (a busy or absent host is waited for), and a resolution Run of it not
yet started is cancelled then. A Task closed again before that happened
keeps the merge as it is (see above): the Agent's resolution under way is
not thrown away to be asked for a second time. Every stop — failed checks, a
failure, a job whose attempts ran out (`stopAfterExhaustedAttempts`) — goes
through the same door (`block`): the host gives the rebased branch back at
once, best effort, and the person is told. A host that is away is waited
for, not given up on.
`waiting_local_changes` keeps its job polling every five minutes; a
Location whose HEAD or dirty state changed runs it now. A merge blocked on a
conflict, failed checks or a failure is retried when the checkout reports its
main branch checked out at a commit other than the one the merge was blocked
against — the person may have fixed it there — and, for a merge that stopped
before it knew its main branch, on any HEAD move (`wakeTaskMergesForLocations`);
a commit on another branch changes nothing the merge depends on and does not
run the Task's checks again. A paired host's
heartbeat reports that change (`recordDaemonHeartbeat`); a built-in host
Location has no heartbeat, so while it has such a merge the server reads its
git state every two minutes (`refreshBuiltinMergeLocations`, scheduler task
`builtin_task_merge_refresh`). A host's `hello` wakes its merges. A Run of the
Task that settles a commit after the Task is already `done` — queued before
it closed, or resumed after — gets a merge of its own on its own Location
(`enqueueLateTaskMerge`, basis `late:<run_id>`), by the same rule as any
`done` write: a merge under way there takes the commit when it prepares (the
usual case of a Run that closed its own Task), a stopped one is replaced.
Other Locations' merges are not touched.

Each blocked outcome writes `task.merge_blocked` (reason, files, failed checks) once per
distinct outcome — the same conflict, the same failing checks, is one event
however often it is tried and however far the main branch moves under it —
and `merged` writes `task.merged`, even for
a merge superseded while it finished; both are Project Updates and Task
timeline entries, and when the Task came from a Room conversation
(`tasks.source_run_id`, recorded by `task.create`) a notice there says what
happened. A Task outside a Project has no stream, so its merge writes no
event, notice or attention item — the merge itself runs the same. `waiting_local_changes`, `conflict`, `verification_failed` and
`failed` are attention items for the responsible person of a Task still
`done` (`tasks/projectIntegration.ts`, `source_type: task_merge`), with the
failure reason in words (`mergeFailureText`). Rainver never pushes.

A fast-forward in the checkout moves its HEAD. Nothing on the server gates
a Conversation on that: the CLI working in the Location sees the new HEAD
itself on its next turn.

In strict mode the launch binds its cwd, the Task worktree, by
`sandbox_mode` and the repository's git common directory as a write bind
capped by the same mode; a `command_run` in a Task worktree binds both the
same way.

**Git on an Agent-written checkout.** A Run that can write `.git/` must not
get code executed as the daemon or the server (B62/B63), so every git call on
a Location or Folder checkout goes through `runLocationGit` /
`locationGitOutput` (`@rainver/folder-read`): the daemon's diff capture,
`captureGitHead`, worktree commands and heartbeat status; the server's
`refreshGitStatus` on built-in Locations (whose directory `sandbox-runner`
Runs also write), Files & Code status and diff, and the server-host sandbox
and code-patch collection. Each call disables hooks, the fsmonitor, submodule
recursion and automatic maintenance (`maintenance.auto`, `gc.auto` — a
`merge` would otherwise spawn a gc that prunes worktrees), reads
the filter drivers the checkout's own configuration defines (`git config
--show-scope --get-regexp`, which executes nothing) and blanks every one not
from global or system configuration — the owner's `git lfs` stays — and
refuses a checkout whose own configuration sets `core.worktree`. Overrides
travel as `GIT_CONFIG_COUNT`/`KEY`/`VALUE` environment, not `-c` (the fixed
hooks and fsmonitor ones as both). It fails closed: git older than 2.31, which
ignores that environment, and a configuration the probe could not read (any
exit but 0 or 1, a timeout) refuse the checkout rather than run git blind; git's
version is read once per process in the system temporary directory, and only a
version actually read is kept, so one failed attempt does not refuse every
later call. Diffs pass `--no-ext-diff --no-textconv`, and every `status` and
`diff` gets `--ignore-submodules=dirty`: to tell whether a nested repository's
work tree is dirty git runs `status` inside it, under that repository's own
configuration, which none of the overrides reach. A nested repository whose
commit moved still shows as a change (so a Task Run that moved one is settled as a change);
only its uncommitted edits are not looked at, and `diff.submodule=short` and
`status.submoduleSummary=false` are pinned, so the change is shown as commit
ids and git never runs a diff or log inside the nested repository. Gaps are recorded in the deferred register: an
in-place capture follows a `.git` file; the configuration is probed by one
git process and the command run by another, so a writer fast enough can
change it between them. Removing a Task worktree whose `git worktree remove` failed deletes the directory only when it is a real directory that resolves to itself, then only that worktree's own entry.

**`git_before` / `git_after`.** Just before spawn, with its leases held, the
daemon reads the branch and HEAD (`captureGitHead`: `rev-parse --abbrev-ref
HEAD` / `rev-parse HEAD`, the reads a heartbeat reports); after the exit diff
it reads them again, and uploads both with the diff. Neither is sent for a
worktree Run, whose detached HEAD is not the Location's. The server keeps
`git_after` as the Run's `output_json.workspace_after`; `git_before` is
accepted for the daemon's audit of the lease and not stored. Neither gates a
later send: the CLI reads the checkout itself.

### Strict mode (`strictNamespace.ts`)

The fixed `/sys/devices/system/cpu/possible` file is also bound read-only when
present: TCMalloc-based runtimes require it before even help/ACP initialization.
No sysfs directory or sibling topology file is exposed. The optional-file rule
keeps absent-file platforms from failing namespace setup; a CLI that requires it
may still refuse startup. Native trusted writes do not use this builder.

In strict mode `execution.ts` does not spawn the runtime — it spawns `bwrap`
around it. The namespace uses `--die-with-parent
--new-session --unshare-pid`, a tmpfs root, `--proc`/`--dev`, a private
`/tmp`, the system roots and the minimal `/etc` files bound read-only, and
`--unshare-net` when the Run's egress profile is `none`. The child starts
through `sh -c` so it can report `ready` on fd 3 before `exec`ing the runtime:
"the namespace could not be built" and "the runtime exited immediately" are
the same exit code otherwise, and the daemon says which in the `complete`
frame's error. One reader (`onNamespaceReport`) takes that report for a Run and
for an [ordinary host command](#ordinary-host-command-answer) alike.

Each path is bound **at its own path**. The daemon is the only component that
resolves paths at all (B64), and everything it has already materialized for
the Run is an absolute path on this machine.

What a Run sees, and nothing else: its workspace (read-only or read-write per
`sandbox_mode`), any explicitly attached Workspace Location roots (each bound
read-only or read-write from its persisted attachment grant, then capped by the
Run's isolation policy), its own `runs/<run_id>/` directory — which is also its HOME,
one per Run — the Agent's runtime profile, the login home the profile links
its credential out of (a frame with a `login_link` only; a provider-bound Run
and a verification command get none), a managed copy's versioned executable tree, and the
daemon's own install root, where the ACP adapter and the `rainver` command
live. The managed executable tree and its stable login home are separate
read-only binds. The instance's other authority roots, the daemon's own
registration, and every sibling workspace are simply absent.

Two of those are deliberately read-only. The login home, because on a shared
host it holds the instance's one subscription login: a Run that could rewrite
it could point every other member's Runs at an account of its own choosing. A
token refresh through the link therefore fails rather than succeeding
quietly, and surfaces as the runtime's login prompt, which an instance admin
answers through the host card — outside any namespace. The managed copy's
tree, for the same reason and because nothing at runtime writes there: each
runtime keeps its state under its own state-root variable, inside the profile.

**The environment is an allowlist, not this container's own.** A trusted host
keeps the machine's environment because it is the owner's machine; the built-in
host is nobody's machine and its environment is the instance's. Strict mode
therefore starts from `filterAmbientEnv`'s allowlist (the same one B67 already
applies to a provider-bound run) and adds only what the daemon itself built for
the Run. `planStrictLaunch` is the one place that decides this, and it is
unit-tested for exactly that reason.

The container does not receive the control plane's internal token. The daemon
holds a bearer token for its own Host row and nothing else.
`SANDBOX_RUNNER_SERVER_HOST` is the server's own in-network hostname, which the
built-in host's control-plane URL and the provider proxy address both derive
from. Renaming it would silently break an instance whose `.env` still spells it
that way.

HOME is `runs/<run_id>/home`, never the container's and never a managed copy's
shared login home. The runtime reaches its own state through the state-root
variable its profile sets, which is what B68 keys by Agent × container; HOME
is only where a vendor CLI drops scratch, and one directory shared by every
Run of every Space is precisely what a shared host must not have. The
consequence: a runtime whose registry entry declares no state-root variable
cannot be logged in through HOME here — which is the same
`runtime_profile_isolation_unsupported` refusal that already gates dispatch
for it.

The launch frame's `isolation { sandbox_mode, egress_profile }` is the policy
the control plane owns; everything else about the namespace is derived on the
host. Three profiles:

- **`none`** — Only this profile confines networking (`--unshare-net`).
  A strict Host can still relay a bound model channel over loopback.
- **`default`** — Shares the existing network stack. The built-in Host's
  proxy refuses listed package registry and download hosts.
- **`install`** — Shares that stack and lifts only the registry restriction.

Only [strict Hosts](../../packages/host-daemon/src/commands/run.ts) start
the loopback CONNECT proxy, once per daemon.

<a id="host-egress-transport"></a>For `default` and `install`, the [strict launch](../../packages/host-daemon/src/execution.ts)
sets `HTTP_PROXY` and `HTTPS_PROXY` (also lowercase) with a per-Run credential
before merging the derived environment. `NO_PROXY` and `no_proxy` list loopback
and hosts extracted from launch environment values, provider files and the
control-plane URL. Clients that honour those exceptions skip the local proxy.
Clients can also ignore the variables entirely. See [network isolation and
event limits](../architecture/SECURITY_AND_ACCESS_BOUNDARIES.md#a-runs-network-reach-on-the-built-in-host).

The [loopback proxy](../../packages/host-daemon/src/egressProxy.ts) accepts
only authenticated CONNECT tunnels. It refuses plain HTTP forwarding to
avoid handling application headers. Normal completion reads the bounded log
before revoking the grant. A superseded attempt clears its log without
revoking the live attempt's grant.

The built-in Host has one explicit instance-admin-selected transport: `direct`
(the fail-closed default), `system_tun`, or `http_proxy`. It is stored with the
other instance operations settings and copied into each strict Host launch
frame and built-in Host install request, so a saved change applies to the next
Run or install without changing environment variables or restarting containers.
Paired trusted Hosts ignore the field.

The proxy checks the Run's name policy and the literal IP or all local DNS
answers before dialing. Failed or empty lookups and blocked addresses cause
refusal. The only [synthetic DNS exception](../../packages/outbound-guard/src/guard.ts)
requires a hostname with at least one `198.18.0.0/15` answer and no other
blocked range. A literal in that range or a mixed private answer still fails.

- `direct` dials a checked address with no synthetic exception.
- `system_tun` prefers the first unblocked address. If all answers are
  synthetic, it dials the first as an opaque handle for the system TUN.
- `http_proxy` keeps the upstream settings out of the Run's proxy variables.
  A match on the daemon's upstream `no_proxy` list skips only the upstream
  and follows `direct` rules. Otherwise the synthetic exception applies and
  the daemon sends the original host and port to the HTTP(S) CONNECT proxy,
  which resolves hostnames independently.

The optional `complete.egress` log covers only proxy traffic. An
`allowed: false` entry can trigger an `egress_refused` warning even for a
tunnel setup failure or the truncation marker. The CLI may omit the reason.

<a id="personal-namespaces"></a>
When a namespace launch omits `isolation`, the daemon defaults to a read-only
workspace and `none` egress. Ordinary native launches on personal Hosts use
the machine's network and take exclusive write leases even without `isolation`.
Two personal launch paths use the namespace builder instead. An explicit
`read_only` selects `personalRead`; otherwise any `read` attachment takes the
Run, writable main workspace included, into a namespace (`needsReadOnlyNamespace`,
the same condition as for a [host command](#ordinary-host-command-answer)). Both
require verified read-only mount support and fail without a native fallback.

What is used in place keeps the Git it has natively, also as a linked worktree,
whose repository is elsewhere: the namespace mounts the Git directory of the
main workspace and of each ordinary attachment, writable where the checkout is
(`repositoryBinds`). It is mounted read-only where it shares a directory with a
`read` attachment, as when the Run works in a linked worktree of the checkout it
may only read, and where it is the Git directory of a checkout attached as
`read`, also one kept elsewhere (`--separate-git-dir`). The Git entry of a
linked worktree attached as `read` is read-only in any case. A Location below
the top of a checkout has no Git in a namespace: the rest of the checkout is not
mounted, so Git stops at the mount, and would otherwise take the rest for deleted.

A directory the Run may write in must not overlap one attached as `read` or the
Git directory of a checkout attached as `read`, nor have a file that is by hard
link also in one attached as `read`, as two installations from one package store
can (`sharedFile`): each refuses the launch. Other hard links in it, and
symlinks, do not matter. In the Run's own profile, HOME and output any hard link
refuses it (`assertReadOnlyBinds`). A host command is not checked for shared
files.

Both apply `--unshare-net`
for `none` and share the machine's network for `default` and `install`,
without the daemon's proxy.

`RAINVER_STRICT_SANDBOX=1` marks all these namespaces, including personal
ones. Codex does not read it. The [daemon](../../packages/host-daemon/src/execution.ts)
calls
[`ensureCodexStrictSandboxConfig`](../../packages/host-daemon/src/codexStrictSandbox.ts)
before launch only for `codex_cli` on a strict Host and only when
`derivedEnv.CODEX_HOME ?? (profileDir ? join(profileDir, ".codex") : null)`
yields a nonempty path. The helper creates the directory if needed and sets
`sandbox_mode = "workspace-write"` in the Run's profile `config.toml` to avoid
stacking Codex's default read-only sandbox on the namespace. The shared
login stays untouched. Claude Code has no
vendor sandbox to relax.

It sets the **top-level** key and only that one. TOML scopes a key to the table
above it. Do not rewrite `sandbox_mode` wherever it appears. In a config with
named profiles that changes `[profiles.x]` and leaves the top-level default
untouched. The Run still cannot write, and a profile the owner configured for
something else changes.

Finding where the top-level table ends takes three conjuncts. A table header is a bracketed name
**alone on its line**. A bare leading `[` also matches a multi-line array's
continuation (`notify = [` … `  ["a"],`), which stops the scan early and
produces two top-level `sandbox_mode` keys. A duplicate key stops Codex from
starting. The header must be at **bracket depth zero**. A final array
element carries no trailing comma, so `  ["a"]` reads exactly like a header.
Count depth over the line with **strings and comments removed**. One
unbalanced `[` inside either pins the depth above zero for the rest of the
file, so no header is found and the scan rewrites the first named profile's
key. The scan for an existing key has the same string-awareness. Do not
rewrite a `sandbox_mode` line inside a multi-line string: Codex starts, and
the Run cannot write, with no error.

- `rainver-host register --server <url> --code <pairing-code>` — exchanges
  the pairing code for a bearer token. `--server` must be `https://` or
  loopback `http://` (plain HTTP to a LAN or public address is refused).
  Loopback means the two named forms or a loopback *address*:
  `startsWith("127.")` was also true of `127.evil.com`, a hostname somebody
  else controls and can point anywhere. The same rule is re-applied by
  `loadConfig` on every read, because the config file is an ordinary file on
  the owner's machine and one edited afterwards would otherwise send this
  host's bearer token to a plain-HTTP address off-box. The built-in host is
  exempt — it adopts a credential the instance published to it over the Compose
  network, where the control plane is `http://server:8010` and there is no
  pairing — and that exemption is decided by `builtinCredentialPath()`, an
  environment variable set only inside the `sandbox-runner` container, **not**
  by the config's own `trust` field, which lives in the file the check
  distrusts.
- `rainver-host unregister` — revokes this Host on the control plane, stops
  its systemd service, and removes the local bearer credential and workspace
  path map. `--local-only` skips remote revocation with an explicit warning.
- `rainver-host workspace add <path> --project <project_id> [--name <name>]`
  — registers a pre-existing local directory (no mkdir/clone/scan, unlike the
  server-host `create` flow). Requires an explicit `project_id`. There is no
  cross-space project picker.
- `rainver-host workspace list` / `workspace remove <id>`.
- The private `dist/daemon.js` systemd entrypoint opens the WS connection, sends
  `hello`, including workspace status reports, then `heartbeat` once on
  `hello_ack` (now knowing the server's `runtime_probes`). With negotiated
  `host_liveness`, a lightweight frame refreshes online status every 15s and
  a full workspace sample runs every 30s. Older servers receive full reports
  every 15s. Explicit refreshes request a new sample; concurrent requests
  share the active scan and queue at most one additional refresh. The daemon
  reconnects with exponential backoff
  (1s → 30s cap) on any disconnect. Handles `launch`/`terminate` frames
  (`src/execution.ts`): spawns the rendered argv in the local workspace path
  (resolved from the daemon's own `config.workspaces` map by
  `workspace_location_id` — the server never sees the real path), injects
  `RAINVER_OUTPUT_DIR` as a per-run directory outside the workspace,
  streams stdout as `output` frames,
  and on exit uploads the Run's own git diff (`src/gitDiff.ts`: before the
  process starts the daemon writes the working tree — tracked and untracked,
  `.gitignore` respected — as a tree object through a private
  `GIT_INDEX_FILE`, and at exit diffs that baseline against the tree then,
  so the diff is what *this* Run changed rather than every uncommitted edit
  in the directory, and the repository's own index is never read or written;
  the dangling blobs are what `git stash create` leaves and `git gc` prunes
  them; a launch whose baseline capture failed falls back to tree-vs-HEAD) and
  the output directory's contents before sending `complete`.
  `src/outputFiles.ts` reuses the bounded no-symlink Folder reader: UTF-8 text
  stays text; PNG/JPEG/GIF/WebP is uploaded as canonical base64 with explicit
  `encoding: "base64"`. Unsupported binary, secret-like paths and symlinks are
  omitted. Collection is capped at 1 MiB per file (the shared Folder read cap),
  20 files and 16 MiB total; traversal is bounded in depth and entry count.
  The server independently checks output names, bytes, raster signatures and
  aggregate size. Text containing NUL is skipped before database insertion,
  so a misdecoded binary cannot roll back other files in the same upload.
  Images are not exported as misleading text downloads. Image delivery requires
  the updated Host collector as well as the server; restarting the app alone
  does not update a separately installed Host.
  The work-surface instructions explain temporary preview delivery through
  `RAINVER_OUTPUT_DIR` and `/__run_output__/name`, without requiring a Task
  output declaration. Ordinary editable files remain in the workspace.
  Preview reads use Run and artifact ACL; see
  [Conversation file previews](../architecture/CONVERSATION.md#file-links-and-temporary-previews).
  Termination uses `process.kill(-pid, signal)` against the whole process
  group (`detached: true` at spawn), escalating a graceful `SIGTERM` to
  `SIGKILL` after a 5s grace window if the process ignores it. A `terminate`
  for a launch still queued for its Location's lease removes it from the
  queue and answers `complete` without starting it; a `terminate` naming a
  `launch_id` reaches only that attempt.
  On a paired Host a `host_revoked` or `invalid_token` policy close is terminal
  rather than a reconnect: the daemon removes its local registration, terminates
  the process groups of active Runs and ordinary host commands
  (`runHostCommand`), starts none that still waits or is being prepared, and
  exits successfully so systemd does not restart it. A `command_run` with
  `development_verification` is not such a command; it ends with its Run (see
  [Development verification](#development-verification)).
  <a id="ordinary-host-command-answer"></a>
  The answer of an ordinary host command says what it was stopped for. Its time
  limit is `timed_out`, its output limit (256 KiB) the error
  `command_output_limit_exceeded`, and it can meet both. A revocation closes
  this record: a limit met before stays in it, and nothing that comes later
  changes the answer. The revocation is itself the error only if neither limit
  had been met; the command then fails, whatever its main process exited with.
  A command in a namespace that never reported `ready` was not executed. Its
  error is `This command's isolation namespace failed to start.`, whatever
  bubblewrap exited with. Too much output is not the command's then: it stops
  bubblewrap, and is that same error instead of the output limit's. What
  stopped it first decides:
  - Its time limit: `timed_out` and not that error, whatever is printed or
    reported afterwards.
  - Too much output, or a report other than `ready`: that error. A time limit met
    afterwards is `timed_out` besides it, and a revocation changes nothing.
  - A revocation: the revocation.

  Whether it reported `ready` is judged only when all of the report has been
  read. It comes on a stream of its own, so the daemon can read it after the
  output, the time limit or a revocation. What bubblewrap printed stays in the
  output; the report itself does not get there. `ready` comes right before the
  `exec`: a command that then cannot be executed ends with the shell's own exit
  code (126 or 127) and no error.

  An ordinary host command is over only when nothing of its process group runs
  any more. What its main process leaves behind, such as a background process
  with redirected output, is ended as after a
  [Run with ordinary tools](#ordinary-tools-in-runs-runsordinarytoollaunchts-daemon-srcordinarytoolrunaccessts)
  (`settleProcessGroup`: `SIGTERM`, then `SIGKILL` after 5s). Until that is
  confirmed the command keeps what it holds, gives no answer and can still be
  stopped by a revocation; its exit code stands and its time limit no longer
  counts. So a command cannot leave a server running for a later one, on a
  paired Host no more than in a namespace. A process that left the group
  (`setsid`) is not reached.

Linux distribution uses immutable `host-build-<sha>` assets for build-matched
adapter installation and three rolling public GitHub Releases: `host-stable`
from `master`, `host-edge` from each relevant `dev` push, and `host-nightly`
from the scheduled `dev` build. Each has separate x64/arm64 base, adapter, and
fallback-Node assets, a SHA-256 manifest, and `install-host.sh`; a target host
therefore needs neither a source checkout nor pnpm. A channel-neutral
`host-installer` bootstrap published from `master` is the single public install
URL; it validates the selected channel's installer before executing it, with
`stable` as the default. The installer keeps immutable build directories below
`~/.local/share/rainver-host/releases/` (each placed by a same-filesystem
rename from a staging directory beside it, and replaced when an existing one
is not a complete release). Installs into one root — timer or manual update,
a daemon's adapter request — serialize on `$INSTALL_ROOT/.install.lock`
(`flock`, never unlinked, required): completeness is re-checked under it, so
a concurrent install of the same build keeps the placed directory unchanged,
and retained-release pruning never removes another holder's staging
directory. Downloads stay outside the lock. An adapter request compares the
pack with its pinned build before the lock and with the active `current`
build only under it, so an update that switched `current` while the request
waited is refused rather than placed; it still never writes
`adapters/current` or prunes. An update verifies any required adapter pack
before switching `current`. A pending activation record stays until the
launchers, systemd user unit and restart request are in place. Retrying an
incomplete update finishes those steps. Installation captures the installing
user's PATH for CLI discovery.
The daemon launcher loads the owner-only `service.env` itself before Node
starts; the unit does not rely on systemd `EnvironmentFile` parsing, whose
quoted-path handling can silently discard the captured PATH and reduce
discovery to system directories. An update detects vendor CLIs for the adapter
pack on that captured PATH as well as its own (a timer-driven update has only
systemd's default PATH); it does not rewrite `service.env`. A daemon's
`--ensure-adapters` request names its own build (its adapter root); while that
build is no longer `current` (a restart into the new build is pending) the
installer refuses before downloading, and the restarted daemon installs its pack.
That build is pinned for the whole request: it chooses the release, the
downloaded pack must be that build's and still `current`. The request only adds
its own `adapters/releases/<build>`, which the daemon resolves through its
launcher-named adapter root; it never writes `adapters/current` or prunes, so an
update that switches `current` concurrently is the sole writer of both. Update
pruning keeps the new pack, the one `adapters/current` named, and the pack of the
build it replaced, which a request may have added without naming it there.
The one-time installer needs no pairing arguments: the installed
`rainver-host register` command exchanges the code and then enables and
restarts the service. Restarting is required even when the unit is already
active because the daemon holds the server URL and bearer token it loaded at
process start; this also makes the fresh WebSocket `hello_ack` deliver the
complete runtime-probe catalog before capability detection. `--auto-update`
optionally installs a six-hour systemd timer;
updates request a daemon restart only when no Run is launching, executing, or
uploading. An install keeps the new build and the one it replaced, and while
an earlier restart request is still pending (the running daemon may be on an
older build than either) it removes no release at all. Each channel also publishes its checksummed `BUILD_ID` as a small
standalone asset. An update compares it with the active build before fetching
Node, daemon, or adapter archives. It verifies local read-only protection and
returns when the launchers target that build and activation is complete.
Changing the timer setting still takes effect on that path. The archive's own
`BUILD_ID` must match the standalone metadata before installation. After the
one-time installer bootstrap, `rainver-host update` owns manual updates,
channel selection, and the optional timer toggle; the selected channel
persists locally and the installer path remains an internal implementation
detail. The package version is read from package metadata, while a release
archive's `BUILD_ID` appends the publishing commit to `daemon_version`, so the
rolling channel remains diagnosable without numbered release tags. See
`packages/host-daemon/README.md`.

The Linux unit limits the service, which holds the daemon, every Agent and what
they run, to 70% of the machine's memory and 4 GiB of swap (`OOMPolicy=continue`:
systemd does not stop the service because one process in it was ended).
`rainver-host memory-limit <percent|size|default|off>` changes the memory limit in the drop-in
`rainver-host.service.d/memory.conf`, which installs and updates never write
(`src/memoryLimit.ts`). The machine's user sets it there; the server neither knows nor
changes it. The daemon marks each launched process so that Linux ends an Agent or
its children before the daemon. macOS and Windows have no such limit; the built-in
Host has its container's `mem_limit`.

The base release excludes both vendor CLI binaries and ACP adapter packages.
It prefers a compatible system Node.js 26 and downloads a single shared Node
fallback only when required, so retained daemon builds do not duplicate the
runtime. When the user has moved to another Node of nvm, the install puts its
directory before the old one in the service's `PATH` (`service.env`); the old one
stays while it exists, since CLIs installed with that Node live in it. When heartbeat discovery later finds `codex` or `claude` on the
captured PATH, the daemon invokes the installed updater to download and verify
the channel's separate adapter pack before reporting that runtime. The bridges
then use the PATH-resolved vendor executable (`CODEX_PATH` and
`CLAUDE_CODE_EXECUTABLE` respectively); an absent vendor CLI makes only that
runtime unavailable.

Managed Agent workspaces are derived only on the daemon: a launch frame names
`workspace.kind = managed`, an Agent id, and either a Conversation or
direct-chat container id. Conversation workspaces are shared at
`conversations/<conversationId>`; direct workspaces remain under
`agents/<agentId>/direct/<userId>`. The server never receives those paths.
`managed_workspace_archive` renames a live directory to a timestamped
`.removed-…` sibling, `managed_workspace_restore` brings back the newest
archive when no live directory exists, and heartbeat sweeps archives older
than 30 days. An accepted [shared direct turn](#direct-chat-containers-and-archives)
with `restore_workspace` freezes the request on its Run
(`chat_turn.restore_managed_workspace`) with an operation
identity and generation taken when the turn commits; the remote dispatch
settles this Agent's still-pending direct archives on the Host, then performs
the restore before launch, outside any transaction. A refused turn restores
nothing, a failed restore fails the turn without launching (its retry keeps
the same operation, so a restore whose reply was lost replays instead of
conflicting), a Host without the journal or a turn without an identity is
refused rather than restored blind, and the Run cannot start on a
still-archived workspace.
With nothing archived the restore is a no-op, not an error. Heartbeats report only Agent/container ids and the boolean
`archived_available` flag.

Archive and restore of Room and direct-chat containers are journaled
operations on daemons reporting `managed_workspace_operations: 1`
(`managedWorkspaceOperations.ts`; server side `hosts/managedWorkspaceOperations.ts`).
A frame with `operation_id` and `generation` is recorded per Agent × container
under `<configDir>/managed-operations/`: the plan (which archive entry each
stage moves) is written before anything moves, and each completed stage is
written (temporary file, fsync, rename) before the next. A repeat of the same
operation — after a lost reply, a timeout or a daemon crash between the
workspace and the profile — replays its receipt or finishes the remaining
stage, deciding from the filesystem whether the interrupted move happened. A
live shared workspace remains a `live_conflict` refusal; nothing live is
deleted or merged. Generations come from `managed_workspace_generation_seq`:
an archive intent takes one when `pending_archive_at` commits
(`host_threads.archive_generation`), a restore takes a later one when its Job
commits. The daemon refuses an operation whose generation is not above the
newest it admitted for that target (`stale_generation`), so an archive
delivered late cannot undo a restore ordered after it; the control plane
treats that refusal as settling the old intent. The fence holds for an
operation left in progress, too: a repeat of an unfinished receipt whose
generation is below the target's newest admitted one ends `stale_generation`
without moving anything, since finishing it would undo that newer operation.
Only a completed receipt replays without being re-checked. A Conversation's
shared cwd has its own cross-Agent fence
(`<configDir>/managed-operations/conversations/<id>.json`, the newest
generation and operation that moved the cwd): a cwd stage of an older
operation, admitted or in progress, is skipped (`superseded` in its receipt)
while that Agent's own profile stage still runs. Conversation operations take
the conversation lock, then the Agent × container lock, always in that order.
An older daemon is sent legacy archives and no restore (`host_update_required`),
and a Run is not launched there while an archive is owed for its profile or cwd.
A daemon reporting `legacy_archive_drain: 1` answers `managed_workspace_legacy_drain`
(`legacyArchiveDrain.ts`): it closes its process at once, writes
`<configDir>/managed-operations/legacy-archives-closed` with `writeJsonDurable`,
refuses every later identity-less archive or restore with `legacy_closed` (in a
restarted process too, while the marker exists), and replies
`managed_workspace_result` (`drain`) once that write is durable and every one its
process admitted finished — the proof the barriers above need before passing a
target an identity-less archive was ever sent to. The marker's existence is not
that proof (a failed directory fsync leaves it visible): each process writes it
again before its first answer; concurrent drains share one write, a failed write
answers each of them `io_error`, and the next drain redoes it.
Every launch first settles the archives owed for its own profile directory and,
in a managed Conversation, its cwd ("Archiving what an Agent leaves behind").

Capability discovery (`src/capabilities.ts`) probes PATH via `--version` for
`git` plus every runtime binary the server named in `hello_ack.runtime_probes`
(one per implemented ACP adapter spec — the daemon holds no list of its own,
so the first hello of a fresh daemon reports only `git` until the heartbeat
sent right after the ack). Absent binaries are silently omitted. A binary
found on PATH is the machine's own copy. It is never changed on the daemon's
own initiative; the owner may explicitly request the fixed `update_own_tool`
recipes described above. Managed copies use `install_tool`.

## Known current gaps

- Conversation dispatch uses its pinned active Location. Remaining Task
  host selection is an explicit control-center choice. There is no scored
  multi-location router; the only scheduling across Runs is the daemon's
  per-Location execution lease (above) and the built-in host's run cap.
- `<location>/.rainver/worktrees/` and `<config>/worktrees/*.json` are not
  the Task worktree store (`<config>/task-worktrees/`). Do not read them as
  live worktrees, and do not delete them while cleaning that store.
- The only daemon-process-to-live-server test is the opt-in
  `server/test/sourceGoalAgentSmoke.test.ts` (`SOURCE_GOAL_AGENT_SMOKE=1`,
  spawning `packages/host-daemon/dist/daemon.js` against a live app and an
  isolated test database); it does not run in the ordinary suite. The wire contract is verified from the server side
  (`server/test/hostsRoutes.test.ts`); the daemon's `fetch`/`WebSocket`
  client is covered by unit tests.
- `workspace list`'s `local_path` merge trusts this machine's config
  against the server's registered set; the two can diverge if a workspace
  is removed server-side — shown, not reconciled.
- **Host name occupancy:** `uq_hosts_owner_name` has no status filter, so
  an expired `pending_pairing` or `revoked` host keeps its name. A later
  pairing needs a different display name. There is no automatic cleanup.
- Content sync, divergence detection, and
  Windows-native/WSL hardware verification are not implemented (ADR 0016).
  How a host Run's change lands is settled and built (ADR 0016 §11). Location `execution_ready` is persisted and
  heartbeat-driven; it is not inferred from Host liveness.


Filesystem containment follows the execution Host trust mode (B62 and
`SECURITY_AND_ACCESS_BOUNDARIES.md` §10). Only the built-in strict Host
provides per-Run namespace containment; a trusted paired Host runs natively
under its owner's OS permissions. A vendor CLI's own interactive question
(translated into an ordinary reply, `modules/runtime-adapters.md`) is covered
by recorded-frame controller tests (`server/test/acpVendorQuestion.test.ts`),
and each runtime's real question shape is a paired-host acceptance item in
`tasks/deferred-register.md`.

Filesystem containment follows the execution Host trust mode as described
above. Provider-bound calls use their separately authorized egress profile
and ADR 0008's credential channel. Fixed verification recipes keep using
`command_run`; when the Run uses a managed installation, its adapter and
installation identity travel with that frame so the same namespace binds the
versioned executable tree.

## Imported Skill package files

Accepted Runtime Context Delivery packages become bounded work-surface files
under `rainver/skills/<package-id>/`; base64 encoding plus SHA-256 is verified
before spawning the CLI. `RAINVER_SKILL_ROOT` names this launch's Skill root.
ACP resource links use an exact materialized path map; arbitrary user text
is opaque. Negotiated additionalDirectories includes the Skill root for
Claude Code/Codex access. These files grant no extra execution permissions,
install no hooks/dependencies, and leave with the temporary Run surface.
Project Folder import can request original bytes over folder-read without
changing the ordinary text-preview API. These contracts are supported at the
daemon admission floor defined by
[`MIN_HOST_DAEMON_VERSION`](../../server/src/modules/hosts/daemonCompatibility.ts).

## Global CLI Skill acquisition

### Antigravity generated and delivered skills

For `acp_antigravity_acp`, managed installation resolves Google’s official CLI
platform manifests and verifies their SHA-512 digests. Personal-copy discovery
looks for `agy acp`. The runtime key and stable managed HOME identify the
installation independently of its CLI release.

The Host translates the profile selector `RAINVER_ANTIGRAVITY_STATE_DIR` into
`--gemini-dir <profile>/.gemini`. The CLI keeps sessions, settings and built-in
skills there; its [login files](#antigravity-login-files) are linked from the
selected installation’s `.gemini/antigravity-cli/`. Authentication uses the
advertised ACP methods, including terminal authentication (`--login`) when
available. Credentials are never edited or imported from another store.
An installation without a current native CLI login requires authentication.

The profile’s `config/skills.json` uses the official discovery manifest to
reference the current Run’s verified `RAINVER_SKILL_ROOT`. Each launch replaces
that Run reference, including an empty manifest when no skills are delivered.
The Host does not modify the project’s skills, workspace, permissions or models.
The client identifies itself as Rainver; the CLI controls model availability.
Those official flags and the Skill manifest define the integration. The Host
uses the shared ACP transport for execution.

Daemon 0.4.3 supports `skill_scan` and `skill_read` on the shared single-frame
request transport. `globalSkills.ts` resolves fixed personal and managed CLI
roots locally, supports top-level linked Skill folders, returns bounded logical
metadata/opaque ids, and reacquires selected original files via folder-read.
There is no caller-supplied arbitrary root or server filesystem access. Paired
Host state is owner-only; scanning built-in Host global state requires instance
admin. The Skills module owns API import, hash binding and review. The
Skill import modal replaces the Project Folder picker with these discoveries.

Skills scan/read sends now enter `performJobEffect` immediately before the
Host transport. The Skills core commands admit one-attempt Jobs; workers and
result reads retain current Host owner/built-in admin checks. Cancellation or
claim loss refuses a later send, and unknown outcomes are not automatically
repeated. See [Skills](skills.md#core-commands-and-source-requests).

An ACP-advertised terminal authentication method is authoritative over managed
CLI login inference. The Host does not probe or offer a top-level `login`
fallback when terminal authentication is available; the advertised arguments
(such as Antigravity’s `acp --login`) drive the existing PTY login path.

The host Agent list keeps one login entry per copy. Multiple advertised ACP
authentication methods are selected in the shared dialog before starting a
login; the active login also uses a dialog instead of expanding the card.
Each quota-capable copy instead links to **Usage → Subscription quotas**, displaying
its opaque current account handle when known. Copies sharing an identified vendor
account/product/organization point to the same pool; no percentages or progress
bars are repeated on installation rows. Full, unexpired windows produce a compact
account-level notice within the selected Host. Login and version actions remain
beside their own installation.

`hosts/subscriptionUsage.ts` owns the read projection at
`GET /api/v1/hosts/subscription-usage`: Host-owner connections and, for instance
admins only, the built-in Host's quota. Filtering precedes grouping, so another
person's Host name, connection count and newer reading cannot leak through an
account match. Removed copies and logged-out identities do not inherit a cached
account. Unknown/old-daemon identities stay installation-scoped. Installed
copies of runtimes without a declared reader come back in `unsupported`
(listed, never probed or pooled). The Usage card
retains every measured window, original per-window capture times, reset text,
connection status and manual refresh through an existing authorized online copy.
The Usage page overlays one elapsed-time tick on the utilization bar for
known five-hour and weekly windows with a zoned reset instant in range,
and for Cursor when the current billing boundaries are both known.
The same `QuotaProgress` timing helper supplies the Room composer and details.
A billing end alone gives a countdown only. Unzoned vendor text stays literal.
After reset, an open card marks its cached percentage as previous until the
cache is read again. The Usage list omits expired windows on a fresh read.
No quota is inferred from login state. Account matching never changes dispatch,
Room reserve rules, or credential authority.

The existing `host_runtime_usage.quota_json` now also holds optional opaque
identity and window clocks; no table migration is needed. Full probes replace
identity; an account change cannot retain the old account's model windows. Partial
Run updates advance only the measured window's clock. Starting login/logout
invalidates cached/in-flight reads under the same per-login cache write lock.
Claude refresh still retains omitted model windows only until their explicit
reset and only for the same identified login (legacy unidentified reads remain
connection-local). Antigravity identity comes from native statusLine `email`
alongside quota, hashed locally and marked as email-based rather than a permanent
Google subject. For an added account it must equal the email in its login file. It imports no extra credential or browser state.

Antigravity quota fractions retain measured precision in transport. Command
Center formats usage below 1% with one decimal place and usage at or above 1%
as an integer percentage, consistently in the summary, detail and accessibility
label. A quota percentage is a window measurement, not accumulated token usage.

## Sources-only execution foundation

[ADR 0026](../decisions/0026-sources-isolated-request-execution.md) describes the
current foundation. Hosts opt in and offer `isolated-v1`; server dispatch generates
execution identities and refuses unoffered Hosts. Trusted mode never weakens it.
A Host offer describes executability only, never authorization. The server must
recheck Host ownership and Source/Space/Project permissions at selection, dispatch,
every physical request and result acceptance; phase two cannot infer access from an offer.
Bubblewrap mounts only the real Node executable, libraries and readonly code;
no handler node_modules, credentials, shell or writable host directory is exposed.
Resources use verified user-systemd cgroups or an administrator-delegated direct
cgroup v2 subtree. Missing capabilities refuse execution; standard-container
acceptance still needs that delegation and has not been performed.

The trusted daemon's pinned BasicCrawler/Cheerio adapter is serial, with a private
queue, scope/code-bound atomic checkpoint and recoverable owner leases. It invokes
isolated handlers for bounded `{items,next_urls}`. The framework concurrency-four
benchmark is not this adapter's throughput. Business cursors and materialization
remain server-owned. Sources broker scopes credentials by exact route on every
hop, requires HTTPS for credentials, combines registry/request cancellation,
preserves binary bytes, and exposes only bounded incremental metadata. Account
and endpoint admission/cooldown are durable and atomic (429 and eligible 503 only,
1s..24h). Current create/scan/repair flows have not enabled free generation; old
Level 3 remains frozen. No goal model, UI or second scheduler is introduced.

The adapter bounds HTML discovery to the first 100 valid HTTP(S) links (URLs at
most 8192 characters), passes `link_coverage` to code and returns aggregate
`coverage` counts (`discovered_links`, `provided_links`, `truncated_pages`). This
never enqueues omitted links or expands broker scope/budgets. Deterministic
HTTP/contract/scope/output failures do not retry; transient network errors and
5xx retain one retry (eligible Retry-After stops for persistent cooldown).
Public `input_json` remains independently capped at 1MiB UTF8. A daemon-only,
readonly `collection.json` transports response/link metadata within 16MiB, with
an 8MiB decoded response-body ceiling (at most 17MiB together with public input);
this is not a new public input field.
Lease owner files are complete before atomic hard-link publication; ownerless
legacy directories do not hold a lease. Release never recursively removes a
new contender. Temporary ownership files are reclaimed only for proven dead
boot/start identities. Direct execution requires trusted `prlimit` to inherit
CORE=0 and FSIZE=output_bytes, in addition to kernel cgroup/tmpfs limits.


## Goal conversation execution boundary

The Sources goal UI does not change Host authority or runtime selection.
Existing owned enabled Agent/Profile routing remains canonical. Compatibility
mapping executes no handler; existing versions remain readable. New generated
code uses the reviewed Sources isolated executor, with no legacy-runner fallback.
Standard-container success still requires administrator cgroup/userns capability
validation before deployment; missing capability refuses with zero requests.

### Explicit read-only namespace acceptance

After building `packages/host-daemon`, on an isolated Linux host with working
`/usr/bin/bwrap`, run `node test/readonlyNamespace.acceptance.mjs` from that
package. It fails rather than skips when containment is unavailable. It uses
synthetic temporary source/profile/output directories and removes them after
checking write-to-read profile reuse, source write/create/delete/rename/index
refusal, and report/cache/tmp writes. This is process/OS acceptance, not a real
vendor login or model invocation; portable unit tests still validate launch
planning independently.

`node test/networkNamespace.acceptance.mjs` (same package, same prerequisites,
never skips) proves egress `none` is a real boundary: a namespace launched with
`default` reaches a listener this script opens on the Host's own addresses, one
with `none` reaches neither the Host address nor its loopback. No outside
network is contacted. ADR 0030 releases sensitive plugin data only to a Run
whose server-recorded launch used this profile on the built-in Host.

`node test/modelChannel.acceptance.mjs` (same package, same prerequisites, also
needs `packages/agent-cli` built; never skips) proves the egress-`none` model
channel (`src/modelChannel.ts`, `model_channel` capability, daemon 0.4.9): a
synthetic CLI in a real namespace completes a streamed model call, a bridged
sensitive tool read and a second model call through its lease; CONNECT,
absolute-form, other-lease/route, dot-segment, encoded, upgrade and non-`POST`
requests are refused by the relay (8 refusals); native sockets to the Host and its loopback, the real
proxy address, a replaced base URL and DNS fail; a revoked lease answers 401
and a closed channel cuts the Run off; `default` without the channel reaches a
Host decoy (negative control). Only listeners the script opens are contacted.
The daemon refuses a `model_channel` frame unless it is strict, egress `none`
and `provider_lease`; the channel closes when the runtime exits. The relay
forwards `POST` only; what a request may carry is the `model_only` lease's
capability, judged by the provider proxy (ADR 0030 §4a). The installed vendor
CLIs against that real chain are covered by the server smoke
`MODEL_ONLY_CLI_SMOKE=1 pnpm exec vitest run test/modelOnlyLeaseVendorCliSmoke.test.ts`
(Claude Code 2.1.318, Codex 0.167.1 verified 2026-11-17; OpenCode not
installed there, so its Chat Completions/Messages shapes are allowlisted from
its documented SDK paths only).

Room 只读委派在创建子 Run 前检查会话固定的目标 backend/Host
（`readOnlyWorkspaceHostRefusal`）：server Host 与报告
`workspace_read_only { supported: true, mechanism: "bwrap-v1" }` 的个人 Host
可接纳；其他 Host 直接返回 409 `workspace_read_only_unenforceable` 与处理说明，
不创建失败子任务，不占线程或扣委派额度。不会自动将工作目录移到另一台机器，
亦不降级为可写。需更新并重连该 Host 使其报告可强制的只读支持，或在可强制只读的
Host 上的会话重新审查。执行期仍保留同一能力校验，防止接纳后配置变化绕过强制只读限制。

## Explicit read-only review on a personal Linux Host

An updated personal Host can execute `workspace_access: read` in a rootless
bubblewrap mount/PID namespace. Ordinary trusted writes remain native. This is a
workspace-write protection contract, not a claim of full-machine confidentiality
or mandatory network isolation. The declared egress policy remains separate.
The local Host probes executable namespace support (cached at most 60 seconds)
and reports `workspace_read_only` with mechanism `bwrap-v1` in hello/heartbeat.
The server normalizes it and checks it before Room child admission and again at
execution; old/missing/unsupported capabilities fail closed. The actual Host
also checks locally, and namespace readiness must succeed before `launched`.
No writable fallback, automatic Host move or workspace copy occurs.

Prerequisites are Linux x64/arm64 with usable unprivileged mount/PID namespaces,
seccomp filtering and bubblewrap (`/usr/bin/bwrap`). An owner may configure the daemon startup variable
`RAINVER_HOST_BWRAP` for an explicitly managed binary path. This is host-local
configuration, never a Run environment override. macOS/Windows and Linux without
that mechanism are not supported by this read mode. Install/configure prerequisites
and upgrade/reconnect both sides before retrying; do not change the review to write.
The Linux installer and updater now install missing bubblewrap through the
existing apt-get/dnf/yum/zypper/pacman/apk package manager, then reuse the daemon's
real probe via `rainver-host check-read-only`. The already-current update path
also verifies capability without downloading release archives. Checks load the
same owner startup environment as the service, including an explicitly configured
binary. Interactive sudo may request permission; unattended updates use sudo -n
and fail rather than wait for a password. Failed installation or capability
verification leaves the current release/service active; no kernel/sysctl or
container security policy is changed. Adapter-only downloads do not install
system dependencies. Source checkout edits alone do not upgrade a running installed daemon.

The existing strict namespace/readiness and runtime/profile/credential plumbing
are reused. Primary/attached roots and linked-worktree git common metadata are
read-only even when a prior vendor profile requested writes. Writable runtime,
HOME, output and cache roots must be disjoint from all protected paths (including
realpath aliases); hard-linked writable files are refused. Scan failures are
reported generically to the control plane, with details only in the local log.
The own-install HOME is not mounted wholesale: only the runtime definition's
login credential file is bound RO; executable/dependency trees and configured CA
files are separate RO binds. Executable roots and aliases are checked against
both the daemon login HOME and the effective HOME; neither HOME nor an ancestor
can become an executable bind, nor can `/`. The same bound applies to the daemon runtime
installation root (both node_modules-prefix and directory-layout ancestry),
managed tool roots and configured CA roots in personal read plans. A whole-HOME
CA directory is refused, not silently mounted or ignored. Ordinary strict Host
install-root selection retains its existing layout. The daemon's concrete package
and declared dependencies use the same bounded package resolver when the install
root must be narrowed. A binary directly in HOME is bound as a file. A
read-only bind that is itself a symlink whose real path another bind already
exposes becomes `--symlink <real path> <alias>` (`strictNamespace.ts`), and
nothing when the alias already lies inside a bound directory. A bind of the
link would mount the target at the alias, where the runtime sees itself
(`/proc/self/exe`) and looks for helpers it ships beside its real executable
— Codex's `codex-code-mode-host`, without which a code-mode-only model has no
tools. A link whose target is not otherwise visible keeps the file bind.

A path is not given another name for the namespace (`readOnlyExecutables.ts`).
The system and Node follow the same text differently: the system takes `..` in a
path or a link from the directory reached so far, Node takes it as text, for the
packages it loads and for a script it runs, given to it or by its `#!` line. For
`mid/../tool`, where `mid` is a link, that can be two files. The system then reads
the first line of one script and Node loads the other. A script that is given to
Node (`node <path>`) the system never looks for by that text, only by what Node
makes of it, so only that one is there. A command is Node by its name (`node`,
`nodejs`) or by that of the file it leads to (`launchRoots`); a `#!` line names it
by one of the two. The system can also take the
manifest of a dependency from one package and the code from the other. So each
file is bound where it really is, for the one who gets there. The links on the way
are made with the Host's own text, and the directories that a `..` goes back from,
or that Node looks for behind a link, are made with nothing in them, unless what
is mounted has them already (`links`, `directories` in `strictNamespace.ts`). The
command, PATH, `CODEX_PATH` and `CLAUDE_CODE_EXECUTABLE` stay as they are. A
command is the first file of the name in PATH that can be run. A path that leads
nowhere on the Host leads nowhere in the namespace, and what needs it fails there
as it does outside: no other file is run instead.

A link gives nothing to see: only binds do. Beyond the package or directory of an
executable these are, where the two differ, the script that the system finds, and
the package that a dependency link leads the system to; and the `node` that PATH
has for a script, if that is not the daemon's. Every bind, a Run's own directories
too, is mounted where such a link leads, as when `/home` is one, and found there
by its own name. `/bin` is then the link that it is on the Host. A strict
ServerHost passes no links, so its layout is not changed by this.

A dependency is each package of its name that Node can get to, not only the
nearest. For `name/file` Node goes on to the next `node_modules` up while the
nearest has no such file, and ends at a package that says in `exports` what it
has, or whose manifest it cannot read. Which files the code asks for is not known
before it runs, so all up to that end are bound, each with its own dependencies.
In a pnpm tree that can add another version of a declared dependency, which pnpm
hoists; never a package of another name, nor a `node_modules` itself.

**What a Run starts.** `node <path>`, a path without its extension, a `#!` script and
a command found in PATH are all handled in one place (`addScript`). Node first looks
for a file at that path, then with `.js`, `.json` or `.node` added. If there is none
and the path is a directory, it uses `main` from the directory's `package.json`, then
the index. The script is bound with its own package, or with its directory if it has no
package. The `main` of a directory can name a script outside it. That script is bound
the same way, but a package or directory that also contains the given directory is never
bound for it. In that case only the script (or the directory it is in), the
`package.json` that applies to it and the dependencies declared there are bound. A
directory whose `package.json` cannot be parsed here is refused.

**What a dependency gets.** The package itself is bound, or the single file if the
dependency is `node_modules/name.js`. Nothing is bound because a dependency's `main`
names it, since a third party wrote that and it could name any file.

In both cases, a `package.json` that is a link to a file outside its package is not
followed to bind that file. Such files are present only if the Run has them anyway,
for example through an attachment.

**The check before launch.** A missing file must not make Node silently run something
else. Before launch, the Host therefore works out what Node would load, once from the
Host's files and once from the finished `bwrap` arguments, and compares the two
(`needed`, `takenByNode` and `namespaceKeeps` in `namespacePaths.ts`). A started path is
checked as given. A dependency is checked both as `name`, which can be a file
`name.js`, and as `name/`, which cannot, through every `node_modules` directory that
Node would search. This includes packages behind the nearest one, because another
package there can ask for them. The result is one of these:

- **Same file, loaded in the same way:** the Run starts.
- **No file in the namespace:** the Run starts, and Node reports `MODULE_NOT_FOUND`
  when it needs the file. For a started path this happens immediately. For a dependency
  it happens only when the code asks for it, and optional dependencies often handle it.
- **Another file, or the same file loaded in another way:** the launch is refused.
  Examples of another file are the next extension, the index, or a package of the same
  name further up.
- **Cannot be determined:** the launch is refused. This applies to paths in `/dev` or
  `/proc`, and to a package whose `exports` would decide only in the namespace.

**How a file is loaded.** Whether Node runs a `.js` file as an ES module or as CommonJS
depends on the nearest `package.json` at or above the file it finally loads, after
links are resolved, and the search stops at a `node_modules` directory
(`manifestFor`). The directory where Node began looking does not matter. The check
compares what that `package.json` says on each side (`saidOf`):

- `type` is compared, and a missing `type` counts the same as a missing `package.json`.
  It is ignored for `name.cjs` and `name.mjs`, whose names already decide. A file called
  just `.cjs` or `.mjs` has no extension for Node's ES module loader, which then uses the
  `type`. So `type` is ignored for a started `.cjs`, which never reaches that loader, but
  compared for a started `.mjs` and for either as a dependency, which code can `import`.
- A `package.json` with `imports` or `exports`, or one that cannot be parsed, only
  matches itself, because their effect on the script is not evaluated.

`.json` and `.node` files are not scripts, and what applies to them depends on how Node
comes to the file. The caller states that (`LoadedAs`):

- **As a dependency** they are not compared. `require` gives the code the data or the
  addon whatever a `package.json` says.
- **As the started path** (`entry`) only `"type": "module"`, or a `package.json` that
  cannot be parsed, is compared. For `"type": "module"` Node uses its ES module loader.
  That always refuses `.json` here (`ERR_IMPORT_ATTRIBUTE_MISSING`). It refuses `.node`
  (`ERR_UNKNOWN_FILE_EXTENSION`) unless addon modules are enabled, which depends on the
  Node version and its options, so `.node` is treated the same. If the namespace lacked
  that `package.json`, a Run that fails on the Host could succeed.

**Limits.** The check covers the file that Node loads first for a started path or a
declared dependency. It does not cover what that code loads afterwards by its own paths,
a subpath such as `name/file`, a script given as a relative path, or one that follows
Node options. An attachment is mounted at the path it is registered by. If that path is
a link, the directory it leads to is not available under its own path, and nothing is
added to change that.

The way is made for the executables, PATH and the declared dependencies. A link
that only the code of a package follows, to somewhere outside what is bound, is
there with its text and leads nowhere, as an undeclared dependency does.

Node packages use their concrete package roots and installed declared dependency
closure via Node lookup (bounded to 1024 packages), never the prefix before
`node_modules`. A dependency that leads to a login HOME or above it, also one
without a manifest, fails closed; undeclared dynamic
plugins are not supplied by mounting the whole HOME. A host-login runtime without a declared relocatable
state/login boundary refuses rather than discarding its login. Codex, Claude
and Antigravity use their existing declared state boundaries. The Host prepares
Claude's subscription login before binding it. Refresh of an already bound
file can fail. Each login stays in its native store. Native proxy and CA
settings are retained for personal reads after the existing vendor-key cleanup.
Strict ServerHost uses its existing ambient filtering. Environment values
reach bubblewrap through its environment.

A per-process seccomp filter (anonymous FD, also inherited by subprocesses)
rejects creation of named Unix clients, Unix datagram/seqpacket socketpairs,
foreign syscall ABIs and io_uring setup. This closes socket helpers in login,
executable, profile and workspace mounts, including later-created/abstract Unix
addresses. Stream socketpairs remain available for Node child IPC. Runtimes
requiring named Unix clients may refuse; no unsafe native fallback is supplied.
TCP/UDP and loopback networking remain governed by the existing egress contract.
An authorized external tool/service could still perform writes on a caller's
behalf; filesystem RO and these IPC restrictions do not prove those services
side-effect-free. Shared reader scheduling assumes no such external writer,
just as it excludes an owner editor. This is explicitly not whole-machine or
mandatory network isolation.

Leases retain FIFO and attempt ownership. Canonical physical roots (including
configured overlapping Locations and managed cwd) and git common directories
join Location keys so path aliases cannot turn a writer into an independent
lease. Two enforced readers share these keys; writers wait for all readers.
A later reader cannot jump a queued writer. Non-Task in-place launches also serialize shared git metadata conservatively.
Task writes retain independent worktree concurrency: they lock the Task key and
its actual physical worktree path, not the original Location/git-common root.
Normal strict ServerHost writers retain writable git metadata. External owner processes editing files are outside
this in-daemon scheduling contract. Same-Agent vendor-thread serialization,
Host concurrency, quota, cancellation, kill and settlement remain independent.


### Linked queued merge-resolution cancellation

`cancelUnstartedResolutionRun` prepares the current resolution Run's linked
requests before locking the merge/Run, rechecks the exact reference and retains
the queued/not-started guard. Run/Proposal/request publication commits before
`giveBack` requests `task_merge_abort` from the Host. A DB refusal leaves the
existing durable merge Job retryable and sends no abort; it does not report a
successful cancellation. No Host call is added to the core transaction, no
merge-effect approval mapping is enabled, and the existing Job owns external
retry/settlement.


A stale give-back snapshot whose merge disappeared or resolution Run reference
changed is a Run no-op. Admission is limited to the snapshot's exact old
reference; the authoritative locked recheck never cancels a replacement Run or
acquires its keys late. The original parent give-back continues its existing
Host/merge withdrawal behavior.


## Isolated execution workspaces (ADR 0029)

Host capability `execution_workspaces.version=2` accepts a logical
`execution_workspace` reference on Location launches and command_run. The Host
resolves its generation into a separate owned worktree and refuses a missing
repository or implicit dirty baseline; it never falls back into the source
checkout. `execution_workspace_command` supports inspect, checkpoint and fenced
cleanup through the existing Host connection. Completion reports the actual
workspace/generation, start commit and pinned target ref.

The existing Task worktree implementation remains the canonical mechanical
owner. Non-Task references use a disjoint `workspace:<uuid>:<generation>` owner
key and `rainver/workspace-<uuid>-g<generation>` ref; these are not database
Task ids or Task wire frames. The physical/journal roots retain their historical
`task-worktrees`/`task-records` names during the migration. Legacy Task API and
ref names retain their behavior. Commands and launches use the same owner key.
Strict launches bind shared Git metadata read-only and their own verified Git
entry writable; source target refs remain outside agent write authority.

A pending checkpoint on a primary or attached workspace defers the owning
Run Job before dispatch; it is never converted into a runtime failure.
Checkpoint stores the branch result before physical-tree reclamation. Cleanup
uses a durable operation journal, expected-ref fencing and the same maintenance
lease. Uncheckpointed or quarantined work is not reported as cleaned. New Run contracts enable generic Conversation/delegation admission. Old Run
contracts continue their legacy behavior and are never silently rewritten.

### Workspace trust (`packages/host-daemon/src/workspaceTrust.ts`)

Some CLIs refuse a non-interactive session in a directory they have not been
told to trust. The Host makes one decision for every Agent and installed
version, then adapts it per CLI in `handleLaunch`. Trust is never inferred from
what a process can read. It covers only a directory this Host prepared or
verified for the Run's `execution_workspace` grant: a new or resumed writable
worktree, an integration resolution, a Task worktree, or a read-only review
whose frozen basis was just verified, or the existing worktree an observing Run
looks into (`isolation.observe`), once its Git entry is verified. An observing
Run is trusted as `execution_workspace`, like the Runs that work there. The grant is the physical (`realpath`)
launch cwd, which must stay inside the prepared root. A symlinked
`cwd_subpath` that leaves the root gets no trust. Plain Locations, managed
workspaces, Run-scoped scratch directories, attachments, extra roots, probes,
session browsing and login commands get none. The ACP `session/new` cwd is the
same Host-resolved directory the process is spawned in, also inside a
namespace.

Only `acp_cursor` has an adapter, and it never adds `--yolo`/`--force`/`-f`.
In Cursor 2026.12.15, `--trust` writes a persistent marker for every workspace
root: the launch cwd, `--workspace`, and each `--add-dir`. The marker is
`$CURSOR_DATA_DIR/projects/<key>/.workspace-trusted`, where `<key>` replaces
each run of non-alphanumeric characters with one `-` and trims the ends. If
`CURSOR_DATA_DIR` is blank, the marker falls back to `~/.cursor`. By Cursor's
own rule, a marker also covers subdirectories. The Host therefore adds
`--trust` only when all of the following hold:

- The final argv is exactly `cursor-agent acp` (or `agent acp`), so the sole
  root is the granted launch cwd. An argv that already carries `--trust` is left
  alone, not duplicated. Any other command, extra root, or option adds nothing.
- `CURSOR_DATA_DIR` and `CURSOR_CONFIG_DIR` in the starting environment are
  absolute and strictly inside this Run's Agent × container profile.
- The profile sits strictly under the Host state root `configDir()`
  (`agents/<agent>/profiles/<kind>/<container>/…`, or a one-time Run's
  `runs/<run>/profile/…`). Walking `lstat` from that root, every level down to
  and including the profile must exist as a real directory, so no ancestor
  such as `agents/<agent>/profiles` can redirect the write.
- Below the profile, every existing component on the way to the marker is a
  real directory, and an existing marker is a regular file with one link.
  Missing components there are allowed: on a first launch Cursor creates them
  inside the profile. Symlinks (including dangling ones) at any level, a
  symlinked profile, hard links, and missing or out-of-root directories all add
  nothing. Only adapters the Host itself declares count; an unknown runtime
  key such as `constructor` adds nothing.

The Host checks only and never creates or edits trust files. Markers therefore
stay in this profile and never reach the installation login HOME, the
person's `~/.cursor`, or another Agent's profile. They outlive the worktree
until the profile is reset or archived. Cursor 2026.12.10 accepts the flag and
ignores it unless `--worktree` is passed, which Rainver never does. Without a
grant, the launch is unchanged and Cursor 2026.12.15 refuses the session
itself. Other CLIs have no trust check and are unchanged. Regression:
`packages/host-daemon/test/workspaceTrust.test.ts` (its review case runs only
with `PERSONAL_READONLY_OS=1`).


### Generic workspace integration

Hosts advertise version 2 plus the independent `native_workspace_integration:true` offer for active-session Git
operations. `workspaceNativeIntegration.ts` cooperates with the exact live
Run/workspace lease. Preparation snapshots the worktree and merges its delta from
the batch base onto the target in that same worktree, retaining a preimage. It
never cleans dependencies, changes the Agent profile or allocates an integration
worktree. The original Agent resolves conflicts and related files, saves a
version, runs checks using its ordinary tools, and requests publication before
its final reply.

The worktree is the batch bound to the requesting Run. An explicit commit
(`submitted_commit`, with the recorded `submitted_base` or else its single
parent in target history) publishes a recorded delta instead: an Agent-submitted
independent commit, or a historical batch of the same workspace that is retried.
A recorded delta the target already contains closes as `no_changes` without
touching the worktree. Otherwise the worktree must hold no unsubmitted changes of
the bound batch (`workspace_commit_requires_empty_change`); they are never
overwritten or mixed into the other batch. No frozen-source flag exists.

`workspace.change.complete` records prepare/checkpoint/publish/reconcile intents
through Operation Core. Required Host work is a durable Job; the afterCommit kick
is rebuildable. `workspace.change.get` supplies actual status/revision. Host I/O
and Git run outside core transactions. Agent verification is recorded as
`agent_attested.v1`; commands are not moved into a fresh HOME or rerun by a
separate executor. Missing Folder command configuration is not a gate. Publish
compares the exact checked tree, checks Git integrity and uses the existing
short target lease/CAS via `publishWorkspaceCommit` in `taskMerge.ts`.

Target movement, conflicts and repair stay with that same Agent. No fixed
one-repair/300-second/path-list policy is imposed on native repair; ordinary Run
budgets, cancellation, Project/Host authority and provenance still apply. Final
answer handling launches the adapter once. The old same-Run phase driver and
read-only summary invocation are removed. Legacy Task/candidate verification
continues through `workspaceIntegrations.ts`; native records bypass that engine.
`workspaceIntegrationQueue.ts` admits the saved change, locks the workspace before
the change set, and enqueues the job in the same transaction.

`localChangeReconciliation.ts` carries the person's uncommitted edits on files the
publication also changes onto the published content: a three-way merge per file
(working copy, and a divergent staged copy) between the current target content
and the published content, retained first under `refs/rainver/local-preimages/`.
Publication compares the planned entries under Git's index lock and stages
them together. A newer staged edit on an affected path makes publication wait.
Recovery validates and replaces the affected index entries under the same lock.
If the daemon exits while holding `index.lock`, confirm that the owning process
has stopped before removing a stale lock and retrying the publication. The
publication journal remains available for recovery once Git can acquire its lock.
Unrelated staged and unstaged work is untouched; a file whose merge is not clean,
a binary, symlink, mode change, local deletion or differing both-added file blocks
publication for that file (`waiting_local_changes` names it). A
publication also closes blocked batches of the same workspace whose recorded
base/source/target delta it carried (`no_changes`, `adopted_by_integration_id`).
Publication intent/receipts survive disconnects: target ancestry proves an
already-applied publication after the original Run ends, without new execution.

`workspaceRunReply.ts` fails the Run only for native work still open on exit: a
pending request, or a prepared/conflicted/moved batch without a publish result.
Merged, `no_changes`, a private checkpoint and a reported failure are facts the
Agent already read through `workspace.change.get`; its own answer stands and the
Run carries them as `workspace_integrations`. Legacy records publish after the
Run through their own Job and notices.

**Delegated workspace placement** (`projectFolders/delegatedWorkspacePlacement.ts`,
ADR 0029). A serial delegated writer binds to its coordinator's conversation
workspace and current batch instead of a fork when the coordinator's binding is
saved at the workspace head (or a saved serial child advanced the same open
batch), every other binding settled and saved, no batch is
publishing/blocked, the tree is live, and no other unfinished writing sibling
exists; it runs under the same exclusive worktree lease every writer of that
key takes, keeps its own vendor session, and is refused prepare/publish/
reconcile/retry/abandon (checkpoint only). A read-only child on a personal Host
with `execution_workspaces.shared_review = 1` and verified read-only namespaces
reviews the coordinator's worktree at the saved checkpoint: the frame carries
`execution_workspace.review_commit`, `src/workspaceReview.ts` resolves the
existing worktree (never creates one), the launch holds that worktree's lease
key shared and refuses unless branch, HEAD and a clean tree equal the commit
(`execution_workspace_review_basis_moved` / `_unavailable`) or the launch is not
read-only (`execution_workspace_review_requires_read_only`). It is not a Task
worktree launch: no preparation, settle or checkpoint. The server freezes the
review once in `execution_workspace_reviews` (`expected_commit`) and replays
reuse it verbatim (`projectFolders/delegatedWorkspaceReview.ts`); a Host capability
downgrade refuses the replay rather than placing it again. A replay also comes
before any workspace the Run is bound to. Attachments that are other names of the
repository under review bind nothing: admission skips them, and dispatch only
tells the Run where they are in its worktree (`reviewedAttachmentInstruction`).
Earlier dispatches bound them to one fork. That fork keeps its batch and
checkpoint Job; if no Host launched it (`bindsUnlaunchedFork`), it is sent once
more with the review, since a fork without a launch can never be saved. That holds
for a review refused over a directory its version lacks too
([Review inputs](#review-inputs)). Attached
workspaces of other repositories are bound as for any Run. Nothing is
marked reviewed before the Host verifies and starts it. The Host's read-only
basis upload (only sent after a verified start) sets `verified` when its HEAD
is the expected commit (otherwise `refused`); a refusal code returned at launch
(`execution_workspace_review_*`) is recorded as `refused`. Both are mirrored
into the Run's `review_basis` (`expected_commit`, `observed_commit`, `state`).
Independent fork writers do not block that review. Pending review rows exclude
new shared writers even before launch; the Host shared/exclusive lease remains
the final fence. Parent checkpoint/publication recovery or an unexplained head
move blocks placement explicitly instead of creating another resource. A settled
temporary child awaiting preservation/release also blocks admission of another
fork; serial reuse and capable frozen reviews do not need another resource. Other
independent concurrency and unsupported review Hosts fork as below.

A forked delegated result publishes into the validated, yielded parent worktree under
its own short lease. Parent checkpoints/adopted-child provenance and the existing
parent reconciliation Job are updated before the manager resumes. Other
conversations keep independent worktrees and only target publication serializes.
Source worktrees persist after settlement; idle refresh synchronizes files and
HEAD together while preserving ignored dependencies and newer private edits.

Cleanup is a separate durable `execution_workspace_cleanup` Job with a versioned
per-resource manifest in `execution_workspaces.cleanup_json`. An attempt has a
unique resource key; operation id, generation and expected ref tip fence every
request. Success/abandonment enqueue cleanup atomically with domain state;
publication remains successful if cleanup needs retry. Failed candidate files
are captured under a recovery ref before reclamation, and unpublished source
branches are retained. Eight failed automatic cleanup requests block with the
actual error. Lifecycle and periodic reconciliation are described with the
version-1 workspace contract, not inferred from an empty directory.

### Baselines, mounts and recovery

`workspaceBaseline.ts` uses the shared PathPolicy/safe file handles, private Git
index and unsigned `commit-tree` to capture two equal bounded observations.
Each capture stages validated blobs and deletions through bounded 64 KiB
`update-index -z --index-info` stdin batches. NUL records preserve tabs,
newlines and leading dashes; held-handle reads, mode checks, both captures and
HEAD/status stability checks still run. Git's implicit replacement semantics in
`--index-info` accept a tracked directory (for example `a/b`) replaced by
regular file `a`, matching `git add -A`, where the previous per-path index
update refused. This is an index-update behavior change, not end-to-end
capture acceptance: capture still reads the obstructed child `a/b` and refuses
`not_directory`. The source index stays untouched. The reverse, a tracked
regular file replaced by a directory, still refuses
`workspace_snapshot_special_file`. Each Git invocation retains the live
B62/B63 config probe. `checkLocationRepository` combines its three repository
fields into one `rev-parse`: it preserves the empty prefix and removes only
the final path terminator, refusing malformed/incomplete output. Filesystem
ownership and unborn/broken HEAD checks still run.

Checkout validation is deliberately repeated during prepare/alignment. A full
OID does not freeze Git's replace refs: `ls-tree <oid>` can select a different
tree after a replace-ref edit. Working files, index, operation markers,
submodules, refs and effective config also remain live observations. No
operation-local validation cache is used without first establishing a stronger
object-resolution boundary; see `test/workspaceGitBatch.test.ts`'s replace-ref
negative control.

This detects changes during capture; it does not claim filesystem atomicity.
Source HEAD, index, local edits and untracked files remain untouched. Denied
untracked credential paths are never hashed. The sole project-config exception
is a tracked root `.npmrc` of at most 4 KiB containing only `engine-strict=true`
or `engine-strict=false`, blank lines and comments. Checkout validation reads
the selected Git blob; snapshot capture revalidates the bytes from its held
file handle before hashing. Auth/registry settings, interpolation, nested or
untracked `.npmrc` files receive no exception. Ordinary Folder file reads still
deny `.npmrc`. Configuration/path/symlink launch refusals expose fixed guidance
and log the same safe reason without file contents or local paths.
Other denied tracked paths, symlinks,
unborn/non-Git/linked-root repositories fail closed. The initial limits are
1,000 changed paths, 16 MiB per changed file, 64 MiB changed bytes and 512 MiB
tracked checkout bytes. Snapshot publication applies only snapshot→source delta.
Snapshot import uses its own file budget rather than the 1 MiB Folder preview
cap, so generated migration metadata can be captured intact. File and aggregate
overflows have distinct stable launch reasons with fixed recovery guidance;
oversized files are not silently omitted.

`workspace_scope` resolves root aliases and subdirectories against the Locations
explicitly granted to the Run. A root grant is required for subdirectory use;
overlapping read/write aliases are refused. A root chosen by an existing owner
is preferred across attachment changes. Workspace refs can carry a validated
`cwd_subpath`; physical roots and source paths stay Host-owned. The Host looks
that up in one place (`scopedDirectory`) for launches, reviews, attachments and
commands: a link, a path out of the root and anything that is not a directory
(`workspace_scope_not_a_directory`) are refused. Read-only mounts
on a trusted personal Host use the existing verified bubblewrap/IPC boundary;
there is no writable fallback. Verification mounts other repositories as pinned
read-only mirrors with durable cleanup intent recorded before allocation.

Run receipts are scoped to Run × workspace × generation, so attachments cannot
overwrite the primary receipt. Persisted per-workspace launch sequence prevents
late checkpoint replies from replacing a newer head or an adopted child result.
Runtime caches use `agents/<agent>/profiles/workspace/<workspace UUID>/...`;
repair caches use the attempt UUID. Legacy detached caches are archived by a
separate manifest resource; retired source and completed repair caches archive
without changing any source checkout.

An explicit discard closes idle Agent thread bindings and commits profile-only
archive intents in the retirement transaction. The paged reconciliation scan
also finds missed intents on previously discarded generations, including
reclaimed ones. Host, space, Location, workspace ID and generation must match.
An active binding, review, thread Run or dispatch claim defers the group. The
existing Host delivery journal and acknowledgements drive recovery. Closing a
thread records its retired vendor session ID. The 30 days start at the Host
directory move, even when the original discard happened much earlier.

The existing cleanup Job records per-resource retries, archives profiles and
checks physical directory, Git registration, task/merge records, branch policy
and quarantine before accepting `cleaned`. Actual cleanup failures are
persisted and bounded at eight attempts; offline/timeout/lease waits preserve that budget. Cleanup never reverses integration.
`workspaceReconcile.ts` scans bounded pages on boot and every minute; reconnect
also scans the Host's first page and wakes the normal Jobs. It restores missing
checkpoint, completion, integration and cleanup delivery without inventing
completion intent. Idle saved work can release its physical tree after 24 hours;
unmerged source branches remain. A proven merged/unchanged source releases its
branch too, immediately after the last using Run exits (see *Source retention and reclamation* below).
Inspection exposes free disk bytes and quarantine counts
through the authorized Run reader. Unrecognized/orphan ownership is preserved
and logged by the Host sweep; automatic deletion requires verified ownership.

Host sweep starts on connection and hourly; unfinished bounded pages continue
after one second without overlapping passes. Attributable terminal legacy
receipts and cleanup journals can expire after 30 days. Generic identity/finished-merge receipts remain
while their retained owner may still require recovery, including a long offline
period; baseline and sequence metadata remain with that owner until a proven
branch release reclaims them (the server keeps head/base, baseline and the
launch-sequence floor). Retired captured
quarantine follows the existing 30-day retention; unsaved whole quarantines have
no automatic expiry. No dependency tree is copied from the source checkout:
validation recipes must provision their dependencies in the candidate (subject
to the existing offline/egress policy). Legacy Task frames remain adapters to
the same worktree/merge implementation, not a second integration engine.

After dev's durable code-patch decisions landed, root workspace publication also
uses the canonical `code-patch-folder:<folder UUID>` session gate for the short
Host finish step. Candidate construction/checks and private child→parent
adoption remain independent. This prevents source fast-forward from racing the
existing apply/compensation worker without a transaction across Host I/O.


### Publication authority and recovery

Repair launches derive their full `kind=location` workspace descriptor through
`workspaceLocationFrame`, using the pinned candidate's authorized Location. They
do not infer it from a possibly absent chat launch snapshot or remote relative
path. This applies to both primary and attachment repositories; the actual
outbound Host launch must satisfy the same protocol schema as ordinary Runs.
Background integration does not reserve a conversation turn. Its frozen source,
candidate lease, verification and cleanup remain independent of a new chat Run.

Repair admission and terminal integration outcomes post safe structured facts to
the source conversation through `workspaceIntegrationNotices.ts` and the existing
session event writer. Completion/failure and the result message commit together;
terminal Job replay can deliver a missing notice without repeating Host steps.
Messages explicitly separate a successful repair process from verified target
publication. Missing validation configuration reports that no checks ran and that
the target was not updated; success and no-change outcomes also close the loop.
Instructions and raw/private Host diagnostics remain outside public notices.

Verification reads the canonical `run_output.v1.result` launch layout, preserving
each mount alias and its own `cwd_subpath` (an explicit root clears any earlier
subdirectory). A repository candidate uses its logical Folder's verification
recipe; a different primary repository's contract checks are not reused. Other
repositories, including the original primary when publishing an attachment, are
pinned read-only mirrors. A missing frozen layout blocks publication.

Dedicated repair threads are accepted only for the current resolving integration
attempt, matching its resolution Run, requester, generation, Project and exact
Host/Location. Only that Run's selected Profile may target the candidate Location.
Automatic repair is refused for read-only contracts; its one-repair counter
survives target movement. Operations and workers require full originating Run
content access. Workers recheck completion/repair visibility, Host authority and
all contributing Run/repair provenance before preparation, sealing and publication.
Publication checks the frozen change set's Runs, explicitly adopted child change
sets and its exact repair Run. The requester's own private context alone does
not require egress review; other users' private inputs, personal-memory grants,
missing provenance or a different instructing owner still fail closed. Run taint
records remain intact. New change sets track adopted children in verification
metadata; legacy or uncertain parent adoption conservatively includes integrated
descendants rather than dropping their provenance.

Project conversation and manager scenarios grant `workspace.integration.retry`.
A later writable Run may recover an older failed batch only in the same
conversation workspace, session, Project and on-behalf user, with full originating
Run visibility and current Host/Project authority. Completion and abandonment
retain their exact change-set binding. Launch instructions expose bounded,
authorized integration IDs/revisions and frozen base/source/target metadata;
retry preserves that delta and never merges private baseline history. An empty
new batch is not a recovery of an older failed integration.

A blocked conflict can receive a bounded `resolution` instruction on the existing
`workspace.integration.retry`. Only the original requesting human can supply it;
Agent callers cannot mint a human decision. The durable attempt records that user,
instruction and original conflict paths. Changed paths require another decision.
The Host's `repair` action with `repair_mode=user_resolution` prepares the existing
conflict record for a restricted repair: an unchanged non-marker file can express
an explicit keep-target choice, while markers, capture/branch guards and full
candidate verification still block publication. Integration authorization includes Agent resolution of content/rename/deletion
conflicts in the original task context. The worker prepares `agent_resolution`
without requiring a separate human decision; bounded paths and marker guards remain. Legacy Hosts refuse unsupported
resolution preparation instead of publishing. Workspace readers expose a repair
Run ID only with full access to both the originating and repair Run.

On legacy Hosts/records, an Agent can request candidate editing via `workspace.integration.retry` with
`repair_instruction`. This records Agent-requested work, never a human decision.
The command freezes the requesting Run and conflict paths; the worker repeats
its current Project/workspace/person/grant checks even after that Run completes.
The repair Run uses that requesting Run's runtime profile and lineage, allowing
recovery after the original runtime is unavailable. Its instructions and the
requesting Run's context provenance participate in publication review.
Explicit Agent repair logs stay private to the requester, because the later
chat's audience may be wider than the frozen source's audience.
Shared progress omits raw human/Agent instructions and previous-attempt detail;
the internal durable evidence and authorized private Run retain that context.
`repair_mode=agent_resolution` prepares the same bounded conflict capture as an
explicit human instruction. Both modes retain marker detection, unchanged
source refs, path limits, exact candidate verification, sealing and target CAS.
Target movement retains the instruction and provenance but never grants another
automatic repair budget. Normal chat remains independent of background repair.

Reconciliation records a sanitized per-owner failure and continues the page; the
scheduler advances its cursor before reporting those failures. Retired owners
with pending cleanup can recover their existing Jobs, without checkpointing,
executing or reviving the owner. Profile archival is independently addressed by
Agent and workspace/attempt identity, with current Host ownership checks, so an
archived or unregistered source Location does not strand caches. Physical Git
cleanup still requires the source Location and expected-tip checks. An inventory
error on one owner does not stop independent profile archives or cleanup scans.

Native Windows does not advertise execution-workspace capability v2: the current
owned-resource filenames contain colons. Isolated launch therefore refuses on
that platform until a compatible resource encoding is implemented. Linux/macOS
retain the capability; their execution still requires the existing runtime and
read-only sandbox capabilities.


Checkpoint recovery advances each repository independently. A failed launch
receipt recovery or checkpoint cannot strand other bindings of the same Run;
the Job still reports the failure and retains its deferred/permanent retry
classification. Delegated dispatch and completion continue to require all
relevant checkpoints. Cleanup waiting on an active repair profile or Host lease
preserves its failure budget and any completed profile archival. Only actual
failed requests consume the eight-attempt cleanup limit.

Checkpoint lifecycle is owned by `hosts/workspaceCheckpoints.ts`; runtime unwind,
the existing checkpoint Job and periodic reconciliation all use binding state
from `execution_workspace_runs`. The authoritative retry state is
`checkpoint_recovery_json` for that binding's current `launch_sequence`, with a
request id fencing explicit retries. Operational failure does not block an
entire change set or overwrite another Run's retry state. Only safety violations
still block the shared workspace. Change views derive their existing recovery
summary from pending bindings; it is a projection, never a dispatch gate.

Host `workspaceLaunchIdentity.ts` stores immutable per-sequence launch receipts
and retains the latest pointer for legacy readers. The same receipt directory
keeps a durable first-launch record scoped to the Run and workspace. Launch
reports, including `inspect` replies, carry the first start when it is proven
in the current launch's history. The server uses that evidence to establish
the batch base if the first reply was lost. A retry's own start identifies
its checkpoint and can include prior work that still belongs to the batch.
Missing evidence leaves the batch awaiting recovery. A binding created before
the upgrade for a non-reclaim Host can still lack a sequence floor while it has
no recorded launch. Upgrading does not reconstruct that floor. If there is no
trusted first-launch receipt, the legacy fallback can only prove sequence 1
for such a binding. A later sequence alone cannot establish the batch base,
so checkpoint recovery or integration stops when that evidence is required.

A damaged or invalid first-launch record stops preparation with
`workspace_first_launch_identity_missing`. If it is absent, surviving
per-sequence receipts can prove the first start, even without the latest
pointer. Preparation syncs the receipt before relying on it. If preparation
stopped after recording the first worktree owner, a retry can persist that
owner's original start before taking over, provided it has the first possible
sequence after admission and that start is in the workspace branch history.
A sequence gap without a first-start receipt remains unproven. Surviving
launch or settlement records prevent a retry from being treated as fresh.

Preparation publishes the launch receipt before restoring ignored files.
Checkpoint commands name their launch sequence. Under the worktree lease, the
Host checks the latest launch and current owner before replaying or settling.
For an older interruption that left the current owner ahead of the latest
receipt, the Host can repair the pointer or reconstruct the launch from the
matching prior settlement and the current owner's start at the workspace branch
tip. This returns a moved result for the older request. The server inspects
the newer receipt and schedules its existing checkpoint Job for that sequence.
A no-op/takeover receipt with a null delta commit and branch still has an exact
saved tree (`start_commit`); checkpointing returns it as a valid unchanged result.
An absent receipt never uses that fallback. Delayed saves, failures and safety
results compare sequence/request identity before changing the current binding.

Migration 0021 moves old batch recovery to its named pending binding, archives
the old evidence, and preserves safety blocks. The specific legacy no-op error
`workspace_checkpoint_commit_missing` receives a normal bounded recovery cycle.
The Job adapter reports a superseded request distinctly; it does not admit
children or claim the newer checkpoint saved. Normal completion requires a
durably saved checkpoint, including after a restart.


A blocked integration records candidate cleanup even if the Host cannot capture
evidence immediately. Its durable cleanup resource retains the frozen capture
inputs, then captures and persists the exact candidate tip before physical
reclamation. A proven absent candidate may finish without allocating one; busy,
unknown or quarantined resources stay protected. Repair Run identities are frozen
in each profile cleanup resource, so replacing an integration attempt cannot
archive a previous attempt's still-running profile. Source checkpoints and
recovery refs remain retained.


### Review recovery refinements

Confirmed checkpoint safety violations (read-only modification,
changed authority or generation) become blocked bindings and visible change-set attention.
Unknown Host/IO failures and ordinary server errors instead consume bounded checkpoint
Job attempts without tainting the workspace or changing pending bindings to blocked.
Only explicit Host offline/disconnect/timeout or lease-busy replies defer without
consuming attempts; mirror checkpoint movement blocks verification.
Completion refuses blocked bindings, including a historical ready Job. Abandonment
retains blocked binding/commit evidence and fenced cleanup intent, while active Runs
and pending checkpoint outcomes still refuse it. Once the last unfinished change on
a blocked owner is withdrawn, the old identity retires; a new turn uses a fresh
generation without relabelling the failed checkpoint as saved.

An absent launch receipt is operational: it uses bounded checkpoint recovery
without marking the workspace as a permission violation. A new Run binding can
allocate a fresh generation when the previous owner is blocked, has exhausted
checkpoint recovery, or has a settled unsuccessful Run without a launch receipt
and the generation has never recorded any successful launch and has no other
unsettled bound Run. A later pre-launch
failure alone preserves an already launched generation and its saved changes.
The owner advisory lock serializes this allocation, so simultaneous new bindings
reuse the same successor. The predecessor is neither reopened nor retired,
abandoned, cleaned or copied; its failed bindings and private results remain.
Replays of the old Run still refuse its blocked identity. New admission repeats
current Project, Host, Location and delegated-parent checks, and the existing
Host-thread binding resets vendor-session resume when the workspace changes.
An unlaunched attachment continuation also resets vendor-session resume and
explicitly tells the runtime that the old attachment changes remain separate.
The new change set records `verification_json.continuation_from_workspace_id`;
the runtime prompt and workspace card explain the separate retained changes.
Completion/publication remains scoped to verified results in its own change set.

The Outputs drawer reads exactly the change sets bound to each Run of the work. A conversation's
unfinished change sets (open/ready/integrating/blocked or cleanup-blocked,
including delegated child workspaces forked from it) are read once through
`GET /api/v1/sessions/:sessionId/workspace-changes`, which requires the
conversation reader. Unfinished reads narrow candidates to the requested
scope, cursor, unfinished work and possible cleanup anchors before recursive
contributor checks. Before pagination the reader still checks full origin-Run visibility and
current remote-Host ownership; mutation controls use current Project write
authority. Thus a failed latest Run without a workspace binding still reaches the
previous recovery controls (the conversation's pending-work entry, the original
Run and Files & Code › Agent workspaces) without the same batch being repeated
under every later Run. Retained-batch closure hints use the same conversation
reader, limited to the conversation's own workspaces. Continuing the
conversation does not require abandonment of the previous work.

Project-wide cleanup uses the existing Operation Core list/get/abandon path.
A manually instructed conversation writer may inspect the same person's other
conversation/delegation workspaces within its Project, subject to full origin
and contributor visibility, Project write authority and Host ownership. It
reviews each exact source and quotes the applicable instruction from the
requesting conversation; the original cleanup Jobs and Host fences reclaim it.
This cleanup-only authority never grants publication, retry or runtime placement
in those workspaces and never requires switching back to each old conversation.

Source overlaps reported by Host finish become a blocked failed integration with
preserved candidate evidence. Retry/abandon use the existing revision checks.
Exhausted unexpected integration errors persist candidate capture inputs and
attempt/profile cleanup identity transactionally, even after authority loss or
disconnect. That path performs no additional Host execution; recovery still
requires current Project/Host/Location authority before capture or removal.

Ordinary Conversation source cleanup first looks immediately after the latest
using Run exits. A reclaimable source is released then; any other state keeps the 24-hour physical-only idle rule. Both refuse
active Runs, pending checkpoints and unfinished integrations.
Candidate and adopted-child cleanup keep their existing timing. A moved source tip
is inspected and safely replaces the same-generation request with a fresh operation;
the replacement checks the old operation under a row lock. Reconciliation can
replace stale blocked source requests. Host leases, exact expected tip, generation
and evidence/quarantine checks remain mandatory, including after abandonment.
Snapshot path enumeration already uses Git diff --no-renames (D+A); porcelain status
is only a stability observation. Real staged-renaming coverage protects both names
and verifies the original index and HEAD stay unchanged.


### Operational checkpoint recovery and late receipts

The Host completion frame carries the primary and attachment launch
receipts through WebSocket delivery, including reconnect. A symlink
refusal during primary checkout reports a typed pre-execution error.
The checkpoint reader still needs confirmed exit and positive Host
inspection to close that binding. The checkout protection applies on
every launch.

A checkpoint Job that exhausts operational retries records
`execution_workspace_runs.checkpoint_recovery_json.state = exhausted` on the
exact Run/workspace/launch binding. Its checkpoint remains pending, prior checkpoint/source commits and
workspace identity remain intact, and the workspace does not become safety-blocked.
The Run/Project attention reader exposes this record. Reconciliation does not
silently refill the exhausted retry budget.

After fixing the Host disk/index lock/IO or restoring the Location, invoke the
existing workspace.change.complete operation with that change_set_id, its current
expected_revision and a summary explaining the retry. The authorized Run reader
supplies the id and revision. This is explicit completion intent: the operation
transaction records ready, sets each pending binding's recovery to requested,
creates Jobs fenced by its sequence/request id, then queues completion. This entry
also works when the first checkpoint has no saved source commit; it needs no
integration id. Project/Host and full Run visibility gates are rechecked; active
writers, safety-blocked bindings and blocked/retired owners refuse recovery.
A frozen dependency-waiting manager has the checkpoint-only recovery path below.
A new request identity fences obsolete Jobs. Successful checkpointing clears the
saved binding's recovery marker; integration still waits for saved
checkpoints and verification of the exact candidate. No abandon/new generation is
needed for an operational fault.

Checkpoint success and safety blocking serialize on the workspace row. Success
requires a pending binding with the same start commit and launch sequence, plus
the current generation and an owner that is neither blocked nor retired. Only
a successful binding CAS may update head/source commits. A positive safety
violation retains its evidence even if a duplicate success was already saved.
Complete/retry, completion Jobs, integration enqueue and publication independently
check the owner/binding safety fence; an operational pending binding remains retryable.

Cleanup observation, physical cleanup, evidence capture and profile archival use
the same explicit transport/lease classifier. Those waits preserve attempts and
any completed archival/capture work; permanent missing Location or changed identity
remains bounded/visible. Reconciliation can recover an old transport-blocked manifest
at the same tip, preserving capture/profile evidence and exact generation identity.
Sent cleanup retains its original operation and frozen payload; an unsent
resource may receive a fresh identity. Stale writes cannot regress a frozen
request, epoch or terminal result.
The 24-hour physical idle rule for retained sources, active Run/checkpoint/integration
gates and Host lease/expected-tip CAS remain unchanged.


### Frozen manager checkpoint recovery

A manager parked by parkRunForDependencyResults can recover an exhausted
operational checkpoint on the same change set. A dependency-wait status alone
does not prove its process has exited: complete recovery, checkpoint Jobs and
reconciliation share the predicate in workspacePolicy.ts. It requires the
canonical waiting_for_results.status=waiting marker, a latest dependency-waiting
attempt in the Run's group, and no run_execution_locks row. Queued/running/
cancelling writers, incomplete park evidence, retained execution locks, changed
authority and safety-blocked bindings/owners remain refused. Binding start commit,
launch sequence, generation and recovery-request fencing are unchanged.

For that yielded manager only, the existing complete recovery operation records
a checkpoint-only recovery intent on the pending bindings, reopens the change set and clears
completion_basis. It queues checkpoint recovery without a completion Job or
publication intent. A lost recovery Job can be recreated by reconciliation with
the same request identity. After saving the checkpoint, the existing
queueDelegatedChildren path admits children from that exact frozen commit. The
parent remains waiting while children work; the ordinary dependency projector
queues the same parent Run after its dependencies finish. Recovery itself neither
ends the manager nor publishes its unfinished change set. Terminal-Run complete
recovery keeps the previous ready/completion-Job behavior.

Operational retry diagnostics no longer increment change-set revision on every
attempt; exhausting the budget still increments it when the state becomes blocked.
A refused integration enqueue is reported from actual state (or immediately
blocked with workspace_integration_not_enqueued), never as a new integration with
a null id. Retired owners with old temporary-blocked cleanup resources also enter
reconciliation; only that fenced cleanup is restored, with no owner resurrection
or new checkpoint/execution work.

### Subscription quota display metadata

Subscription quota observations also whitelist `account_display`: full login email
and optional organization/workspace name from the same measured login. Command
Center displays this beside View quota; Usage displays it in the pool heading.
It does not affect grouping or grant access. Missing/older observations fall back
to the opaque handle; a known email without a reliable pool identity stays
connection-scoped. Claude, Codex and Antigravity support this; OpenCode has no
independent subscription account/quota probe.


### Workspace publication recovery

The existing completion command can admit one explicit independent `commit`
from published target history, and integration retry supports a non-publishing
`reconcile_only` check. Both use Operation Core and existing Jobs, not a second
merge channel. Host commit reads and temporary-index Git adoption proofs never
run inside core transactions or mutate the user's index. Exact candidates still
require verification and CAS before publication. See
[Project Files](project-files.md) for intake, permissions, no-change settlement and UI behavior.

### Checking adopted workspace changes

“Check whether already integrated” compares the entire frozen change with its
target. This read requires the visible origin and contributors. A background
Agent may have checkpointed its preparation into the next turn, so the check
does not require its Run to be bound to the original batch or a chain ready for
publication. The card polls the accepted check and explains an
unmatched result; later edits or retired files can prevent exact adoption proof.
After verifying that later commits adopted or superseded the work, the owner can
use “Keep without merging” to close the old batch and retain its saved evidence.
This is not a new successful publication and must not be labelled as one.
A collapsed turn with one saved, manageable native batch can ask its Agent to
merge from the Changes header. Multi-batch choices live in the expanded
details. Closing a batch without merging is available from workspace management
and recovery views.

### Integration before the current Run replies

Native integration happens through tools while the original ACP invocation is
still active. `workspaceRunReply.ts` calls the adapter once and holds final
answer/status delivery only to check durable completion facts and ordinary output
validation. It does not drive Git phases or start another CLI/summary call.
Runtime Context Delivery, native context, profile, cwd, cancellation and usage
remain those of the original invocation. Only merged/no_changes is complete.
Prepared/pending/failed work cannot silently start another Agent. Historical
candidate controls remain legacy-only.

When the Host validates the candidate and reports a busy target checkout, the
active publish request records `waiting_for_target` and hands the checked
publication to the existing `task_merge` Job in one transaction. The reply tells
the person that publication is pending. After the requesting Run succeeds and
its source checkpoint is saved, the Job rechecks current permissions and egress,
the same target commit, and the same checked Git tree. Contention defers the
same Job without using its failure budget. A cancelled or unsuccessful Run, a
moved target or mismatched tree blocks the handoff and preserves the source for
review. The Job keeps the frozen publication strategy and cannot launch an Agent
to repair or verify a different version.

Source settlement keeps its physical tree and ignored dependencies. The durable
idle cleanup Job reclaims it after active Run/checkpoint guards pass; original
conversation profiles/sessions survive that physical cleanup. Completed native
Host receipts are reclaimed then, while unfinished evidence remains retained.


### Source retention and reclamation

Finished worktrees, managed branches and recovery refs no longer accumulate for
work that is already in the target. `hosts/workspaceRetention.ts` (server) and
`workspaceRetention.ts` (Host) own this; they reuse the existing
`execution_workspace_cleanup` Job, cleanup manifest, reconciliation scan and
Operation Core. No dependency, scheduler or Git implementation was added.

**Assessment (server facts).** `assessWorkspaceRetention` reads one snapshot of
durable facts for a workspace generation and returns a visible state and stable
reason, persisted in `execution_workspaces.retention_json`. The first matching
check wins, in this order: missing workspace row (`workspace_missing`), safety
review, active Run, closed checkpoint history (`kept_without_merging`, decided
before any checkpoint or integration fact), pending checkpoint, pending
integration, dependent cleanup, branch missing with unfinished work, child
dependency, blocked changes, unpublished changes, unproven child adoption (not
for an exact reviewed discard), workspace dependencies, exact reviewed discard
(held while a hold runs, else `discarded`; never while quarantined), abandoned
batches kept without merging, primary conversation workspace, snapshot baseline,
quarantine, a remembered Host proof refusal of the same tip, hold, and finally
`merged`/`no_changes`:

| State | Reasons | Effect |
|---|---|---|
| `active` | `run_active`, `checkpoint_pending`, `integration_pending`, `dependent_cleanup`, `workspace_dependencies` | Nothing released; existing guards apply. |
| `retained` | `workspace_missing`, `safety_review`, `kept_without_merging`, `child_workspace_dependency`, `blocked_changes`, `unpublished_changes`, `child_adoption_unproven`, `primary_conversation`, `private_baseline`, `quarantined`, `unmerged_source` or another remembered proof refusal; the cleanup Job also records `host_upgrade_required` | Branch and refs kept with **no automatic expiry**; only the physical tree follows the 24-hour idle rule. `primary_conversation` is the conversation's ready top-level workspace whose generation landed a lifecycle publication and has no newer generation. |
| `missing` | `branch_missing`, `missing_acknowledged` | The Host found neither branch nor worktree of a never-released generation that still has unfinished work without adoption proof. Never treated as merged and never expired; `acknowledge_missing` closes the records explicitly (see *Adoption and record reconciliation*). |
| `held` | `held_by_user` | Kept until `hold_until`. A hold never masks a stronger `active`/`retained` reason; it is stored and applies once the source is otherwise eligible. |
| `grace` | legacy stored assessment | Reassessment removes the legacy delay; closed sources release immediately after the last using Run exits. |
| `reclaimable` → `reclaiming` → `reclaimed` | `merged`, `no_changes`, `discarded` (exact reviewed discard); `releasing_refs` while further ref pages run | Branch, owned refs and receipts released. |

For delegated work adopted through native or controlled Git, reconciliation
checks up to 50 exact parent publications/checkpoints in the same Space,
Project, Host, Location and generation, rather than only the latest publication.
`workspaceAdoptionProof.ts` bounds whole-path proofs to 500 safe paths / 128 KiB,
including modes and deletions. Evidence records base, source, generation,
parent batch and adopting version. Older integrated/no-change child records
can receive this evidence after re-proof; integrated outcomes stay integrated.
Active Runs, pending checkpoints, moved source/revision and blocked/integrating
batches still prevent adoption. A published parent's actual target is frozen
for the child's release proof; its private source branch is not that target.

A saved but unpublished parent checkpoint is distinct from target publication
(`parent_checkpoint_paths`). Reclaim:6 cleanup re-proves the child's delta,
then durably creates/reuses `refs/rainver/recovery/<parent>/<checkpoint>` by CAS
before removing the child's branch, under the child lease. This is a minimal
reconstructible parent version, not a second backup mechanism or expiring Run
preview. Parent dependency checks keep the parent until the child's release
settles; later the parent can release independently. Its recovery refs are
attributable through the adoption record and are deleted only after their own
Host proof against target history (bounded to 50 recent versions), with CAS.
A failed proof keeps the ref indefinitely. Capability downgrade defers child
release; a changed/dirty child never inherits the earlier permission.

A source is reclaimable only when every batch of the generation is
`integrated`/`no_changes` (or withdrawn without any saved difference), no Run is
queued/running/waiting, every checkpoint is saved, no integration or integration
cleanup (verification mirror, attempt profile) is pending, and no delegated child
still has open/blocked work or an active Run. The server itself retains a
generation whose baseline is a snapshot (`private_baseline`: the branch may be
the only committed copy of the person's uncommitted source edits) or whose last
inventory reports a quarantined whole tree (`quarantined`); neither is ever sent
for release. Age never makes unmerged, blocked,
kept-without-merging, quarantined or safety-blocked work reclaimable; "Keep
without merging" stays a retention, never a discard.

**Immediate release and configuration.** Closed sources never wait after their
last using Run exits. `SERVER_WORKSPACE_RECLAIM_GRACE_MINUTES` remains accepted
as a legacy input but has no effect on closed-source release. `retention_json.content_changed_at` changes only when a saved head changes or idle edits are captured; pure state writes to Run/batch/workspace `updated_at` do not renew either clock.
`SERVER_WORKSPACE_LOCAL_PREIMAGE_RETENTION_DAYS` (default 7, 1–365) sets how long
publication-time local-change preimages are kept.
`SERVER_WORKSPACE_RUN_HISTORY_RETENTION_DAYS` (default 30, 1–3650) sets how long
exact past-Run versions stay readable after a branch release (see *Run history*).

**Scheduling.** A source Job first looks immediately after the last using Run
exits. `reclaim_now` and an already-eligible offer also schedule it immediately. A source Job parked on an older
timer (a hold, the 24-hour idle rule of a then-retained source) is replaced with
a fresh operation id when eligibility or the hold changes (release_hold,
reclaim_now, reconciliation, including reconciliation's idle-tree cleanup), which
fences the parked Job. A running request, or a release already issued (epoch
raised), is never replaced. The one exception is a request the Host blocked with
`workspace_quarantined`: the Host refuses every release side effect beside a
whole-tree quarantine, so it removed nothing and a fresh request may follow it
once the quarantine is resolved.

**Release (Host proof).** Hosts advertise `execution_workspaces.reclaim = 7`
(2: journaled ref operations, Run-history keeper epochs, paged history; 3:
settling earlier ref operations, never asked to settle; 4: keeper-first settle
with in-operation restoration, and shared `sources` deletion only for a
fence-marked request; 5: reviewed discard; 6: durable adopting-parent checkpoint;
7: history-backed recovery-ref pages; see *Ref operations*). Ordinary releases need 2; checkpoint-adopted children need 6. Only then does the cleanup Job immediately re-assess under the workspace
row lock, raise `materialization_epoch` and send `retain_branch:false` with:
`reclaim_proof` (this generation's merge facts: `merged_commit`/`task_commit` of
merged integrations, `onto_commit`/`already_present_at` of no-change ones) and an
exact `release_refs` list. Under the Task lease and expected-tip CAS the Host
accepts the release only if the tip is target history, the tip's tree equals
a proof commit that is target history, or the tip's whole delta from a common
base reverse-applies to the actual target tree or an exact nominated publication still reachable in its history (`workspaceDeltaAlreadyApplied`,
the same proof as integration adoption). Git streams the binary-capable diff to
a private temporary file, with a 256 MiB ceiling. An incomplete diff or a failed
reverse check cannot authorize adoption or release. Candidate bases are the Host's own
`merge-base` and recorded batch bases (`reclaim_bases`); a base is used only if
it is history of both the tip and the target, so a wrong server nomination can
only fail the proof. This accepts the same change applied by another commit
while the target also gained other edits. A native publication writes a new
commit, so ancestry of the tip alone is not the only proof. A refused proof keeps
the branch and reports `branch_retained_reason` (`unmerged_source`); no ref is
released then. The refused tip is recorded (`proof_refused_tip`,
`proof_refused_at`). An `unmerged_source` refusal becomes eligible for another
actual Host Git proof after one hour even without a Rainver integration row;
other refusal reasons (such as uncaptured content) do not expire. The existing
50-owner reconciliation also observes exact source/target oids on waiting owners,
including retired sources with an unmerged-source refusal. Each pass claims at
most four observation RPCs, atomically before sending; each owner can be probed
once per five minutes, including failed probes. A failed project authority read
skips that probe while ordinary workspace recovery proceeds. A failed candidate
scan is reported separately after ordinary recovery runs. Oldest-first
probe claims provide fairness independently of the workspace cursor. The
five-minute cadence is independent of week-long proof
backoff, so target movement remains observable. Retired owners without pending
proof work keep the hourly scan. A changed observation clears only the Git-proof
refusal and resets completed checkpoint-pin proof waits, with a fresh operation
id fencing parked Jobs. Unchanged observations preserve exponential backoff;
inflight ref operations/journals are never replaced. Older Hosts without the
optional inventory `target_commit` keep periodic source retry and pin backoff.
A person can still ask `reclaim_now`. Every wake is a request to prove again,
never deletion authority; target rewrite still has to preserve reachable exact
source/base/generation evidence.

Confirmed reclamation clears the source refusal and its probe state in the
same transaction as the final release, including paged ref releases. The
existing reconciliation pass also removes stale `unmerged_source` waits on
already reclaimed owners. Independent checkpoint-pin waits remain eligible
for probes. A retired, reclaimed workspace with a generic reconciliation
failure stays eligible for inspection even after its parent branch disappears.
Recovery requires a fresh idle Host report confirming source absence under
the workspace lock and matching any reported epoch. The cleanup summary is
then recomputed from the resource records, preserving actual failures.

Older Hosts (no level, or `reclaim = 1`) keep the previous physical-only behaviour (`host_upgrade_required`); level 1 still gets the launch epoch and sequence-floor fences.

**Same identity after a cold reclaim.** The conversation keeps its workspace id
and generation, so the native session, cwd and profile caches survive. The next
launch omits `base_commit`, sets `sync_to_target` and rebuilds from the target;
the released tip's content is already there. Launch references carry
`materialization_epoch` and `launch_sequence_floor` (max of `head_sequence` and
bound launch sequences), so a reclaimed sequence receipt cannot make a later
checkpoint look older. The epoch is raised *before* a release is sent: any launch
admitted afterwards carries the newer epoch, the Host records the newest launch
epoch, and a cleanup for an older epoch is refused (`workspace_materialization_moved`)
even at the same tip. The server marks such a request `superseded`. A launch
carrying an epoch older than the Host's record is refused
(`workspace_materialization_stale`).

All of a Host cleanup — the epoch fence, proof, tree and branch removal,
run-history refs, ref release, receipt removal and the epoch/completion record —
runs as one critical section in this order: replay of a finished release, epoch
fence, whole-tree-quarantine refusal, side-effect-free proof, dirty-tree refusal
and tree removal, run-history refs, then the branch delete (skipped if the tree
removal had to quarantine), refs, receipts and the fence. It runs under the Task lease (`withTaskHeld` +
`deleteTaskBranchHeld`). A launch admits its epoch and prepares under the same
lease (the Run's exclusive Task lease), so a release of epoch N and a launch of
N+1 are strictly ordered; a cleanup that finds the lease held returns
`task_busy` and changes nothing.

While a release is in flight (`reclaiming`, reply not yet back) the next launch
is treated like one after `reclaimed`: no `base_commit`, `sync_to_target`. If the
release ran first the Host rebuilds from the target; otherwise it syncs the
still-present branch to the target (old tip kept as a recovery ref) and the
newer epoch fences the release. `recordWorkspaceLaunch` then sets the
workspace's `base_commit`/`head_commit` to the launch's start, so no released tip
stays recorded as head. A late reply of the older release sees the state is no
longer its own `reclaiming` and only finishes its own bookkeeping (preimage/history
release Jobs, counts); it never overwrites `active`. Raising the epoch records the
release's identity in the retention (`release_epoch` and a `release_id` fixed for
that release; **Retry cleanup** keeps it under a new operation id). The reply and
the release's last page finish the visible state only when the retention is
`reclaiming` with both of them equal, so a page of an older release can never mark
a newer release of the same workspace `reclaimed`.

**Owned and shared refs.**

| Ref | Owner / dependency check | Retention |
|---|---|---|
| `refs/heads/rainver/workspace-<id>-g<n>` | the workspace generation | Released with proof as above. |
| `refs/rainver/recovery/<workspace>/<commit>` (idle sync) | named workspace; commit must be a closed batch's recorded source/base | Released with the branch; otherwise counted as retained. |
| `refs/rainver/native-preimages/<workspace>/g<n>/<op>` | named workspace generation | Released with the branch. |
| `refs/rainver/run-history/<workspace>/g<n>/<commit>` | named workspace generation | Created at release; released after the Run-history retention. |
| `refs/rainver/recovery/<integration>` | that integration | Released when it is `merged`/`no_changes`. |
| `refs/rainver/sources/<commit>` (shared, content-addressed) | any integration or batch on the same Host referencing the commit | Never in the planned first frame: sent only by release pages as a claimed ref operation, proven free of dependents under the per-(Host, commit) lock and fenced by a durable deletion intent until the Host confirms the operation; the `workspace_source_release_fence` trigger refuses new dependents meanwhile. CAS on the named commit. |
| `refs/rainver/local-preimages/<commit>[-index]` | the publication of that commit | Released by a separate `local-preimages-g<n>` resource after the configured days (they back up carried-over edits; the working file keeps the merged result). |

The Host deletes only names it can attribute (`releasableRef`) and only by CAS
on the current oid; anything else returns `ref_release_refused`, a moved ref
`ref_moved`.

**Quarantine.** A release never deletes the branch, refs or receipts, nor
raises the fence, beside a whole-tree quarantine (one already present, or one
this cleanup's tree removal produced); the reply is `blocked`
(`workspace_quarantined`) and the retention `retained`/`quarantined`. On the
server, an issued release resumes past its guards only when the inspection
proves the branch already gone; if the branch is still there (the release never
reached the Host: busy, timeout) and a quarantine appeared, it becomes a
physical-only request (its raised epoch is harmless).

**Request identity.** The Host's cleanup journal and the release record hold a
stable SHA-256 digest of the whole request (`releaseRequestDigest` v2: identity,
location, integration id, expected tip, `retain_branch`, epoch, `target_ref`, and
the sets of history commits, proof and base commits and exact release refs with
their `kept_epoch`; order and duplicates do not change it). Only the same digest
replays. A `release_refs` journal likewise binds, from v2, the workspace id,
generation, Location, integration id and materialization epoch besides its lists
and flags (`refOperationDigest`), so the same operation id for another
workspace or epoch answers `workspace_ref_operation_conflict`. Records written
from v2 carry `digest_version: 2` and match only the v2 digest; a record
without it (an older Host's) is recognised by its v1 digest, so a crash-retried
release, a later page or a legacy settle continues after the upgrade. The
first request the new Host accepts for a legacy record binds it to that
request's full v2 digest in one atomic durable write before any answer: a
cleanup journal (whatever its state, before a replay, refusal or run), a
`release_refs` journal, and a completed-release record in the materialization
file (fence and admission kept), which binds across operation ids, so a later
request differing only in a field v1 lacked (such as `kept_epoch`) is refused,
never replayed (limit: those fields cannot be checked for that first
acceptance). The same operation
id with other content answers `workspace_cleanup_identity_conflict`; a finished
release's identity and epoch with other content answers
`workspace_release_request_conflict` (both `blocked`, nothing done), unless a
newer launch already rebuilt and the epoch fence answers it as moved. The
server sends one fixed request per epoch, so its retries, reconciliation's fresh
operation id and **Retry cleanup** carry the same digest; release pages use
`release_refs`, which has no such journal. A quarantine refusal had no side
effects, so its operation may become a physical-only request. A record written
before the digest existed still replays.

**Crash recovery.** Release progress is keyed by workspace identity and epoch,
not by operation id: until a release has finished its refs, receipts and epoch
record, the Host's recorded epoch is not past the released one. The fence and
the release's result (history refs, retained refs, final inventory) are one
atomic write of the materialization record; a re-delivery of that same release
(same identity, epoch and expected tip) replays the result before the epoch
fence is checked, so a crash after the fence never turns into `superseded` and
the server still schedules its history, later pages and preimages. If the Host fails
after the branch update, the request ends `retry_wait`; a re-delivery of the same release — the Job's own retry, reconciliation's fresh
operation id, or the person's **Retry cleanup** (which keeps `release_epoch`,
proof and plan) — resumes the remaining work. A release whose branch is already
absent is still sent (nothing to prove) so refs, receipts and preimages are
finished; only a physical-only request may be marked cleaned from an inspection.

**Paging.** Owned refs are inventoried in sorted pages of 200
(`owned_refs_next` cursor; `inspect` accepts `list_after`) and a release frame
carries at most 200 refs. The first frame carries the first page; the rest of
the plan, every shared `sources` candidate and the owned-ref cursor continue in a
`refs-g<n>-e<epoch>` (`ref_pages`) resource of that release immediately, page by
page; a later release of the same generation gets its own resource and a repeated
report of the same release changes nothing. Shared `sources` refs follow the ref-operation protocol below; no writer of a
dependency takes a lock. Older-epoch pages are not
superseded by a newer launch (the Host keeps what the rebuild may own). The retention stays `reclaiming`
(`releasing_refs`) and the cleanup summary `pending` until the last page is done.
A preimage family is exactly its releasable members (`<commit>`,
`<commit>-index`), looked up by name, so unrelated names sorting first can never
cut a member off. Any `ref_release_truncated` is unfinished, not released: the
Host answers `ok:false`, and the page resource re-sends that family (its
deleted members are gone) without spending attempts. Each `ref_pages` frame
carries its release's `materialization_epoch`; under the Task lease, once a
launch was admitted after that release, the Host keeps names attributable only
by workspace id (`recovery/<workspace>/…`, `native-preimages/<workspace>/…`) as
`ref_owner_rebuilt` for the rebuild's own next release, while the old release
still clears what it owns by closed merge facts (its integrations' recovery
refs, and sources no unfinished integration or batch on the Host references). The last
page records `reclaimed` with the release's `merged`/`no_changes` reason; after a
rebuild it only updates counts. Inventory (`inspect`/
cleanup replies) includes the branch and the workspace's owned refs; `cleaned`
requires the branch released (or a reported proof refusal) and the released
refs absent. `retained_refs` counts shared refs the server kept for other
dependents, Host refusals and owned refs the Host still lists.

On reclaim-7 Hosts, later pages also release an owned recovery checkpoint when
the completed source-release record for the exact identity, generation and epoch
lists that version in Run history. Under the existing Task lease, the Host checks
that no later launch was admitted and that branch, tree, registration, Run/merge
receipts and whole-tree quarantine are absent. It then verifies the exact
`run-history/<workspace>/g<n>/<commit>` ref and keeper epoch, syncs the keeper,
and CAS-deletes only the redundant recovery name. This covers rewritten private
checkpoints that are not ancestors of the final discarded tip. Missing/moved
backups or a rebuilt owner retain the recovery ref; target-adoption proof remains
the fallback. A legacy `checkpoint_not_in_*` page wakes once when its Host reports
reclaim 7 (`history_proof_level`), keeping any inflight operation unchanged. An
unproven retry keeps its normal backoff. No new deletion intent or approval is
created, and history expiry is neither advanced nor renewed.

**Run history.** Before the branch goes, the server sends this generation's
saved Run checkpoints (`history_commits`, newest 1000). Under the same lease the
Host keeps each one the target cannot reach as an owned
`refs/rainver/run-history/<workspace>/g<n>/<commit>` ref and reports them
(`history_refs`); target-reachable versions need none. The refs are created
only after the tree was safely removed and immediately before the branch delete
(the proof itself has no side effects). The journal records the candidate list
(`history_intent`) before the first ref is created, and every inventory reports
the run-history refs actually present in Git for the generation, so a step that
fails part-way still reports each ref it created; a resumed or branchless release
re-derives the list from the intent, the journal and the refs. Every release
reply that reports history (cleaned, retried, blocked or superseded) merges it
into the generation's `run-history-g<n>` resource. Delayed resources
(`run-history-g<n>`, `local-preimages-g<n>`) hold per-item `due_at` (never sent
to the Host): a later release of the same generation merges into them,
re-reporting is idempotent, each run sends only due items and waits for the
earliest remaining one, and a merge issues a fresh operation id so an older or
running Job cannot overwrite it (its unconfirmed operation is carried over).
A local preimage keeps its own due time (it is never renewed). A Run-history
item carries `kept_epoch`, the newest release epoch the Host reports
(`history_epochs`) for that commit: it is renewed (new due, newer epoch) only
when a later release really kept it again; a re-report without a newer epoch
changes nothing. `history_until` is the latest due time held.

Every inventory carries one sorted page of at most 1000 Run-history refs and
`history_refs_next` (`inspect` accepts `history_after`). A release reply with a
cursor stores it in the `run-history-g<n>` resource (`history_scan`, with the
release's due time and epoch); that Job reads every remaining page from the
cursor, merging each before anything is deleted, so no ref of a generation that
accumulated more than 1000 across releases is left without an expiry. The branch is released fully. A past Run's file preview keeps reading
its exact version by commit. After `SERVER_WORKSPACE_RUN_HISTORY_RETENTION_DAYS`
a `run-history-g<n>` resource releases those refs by CAS. The preview returns
`{kind:'expired'}` (an explicit expired state, without retry) only when the Host
answers `workspace_file_version_unavailable` and the retention end has passed:
`history_until`, or for a release that needed no history ref, `reclaimed_at` plus
the retention. The Host answers that only when `git cat-file --batch-check`
exits 0, uninterrupted and with no diagnostics at all, and reports exactly
`<commit> missing`. Git answers `missing` also for a loose object it cannot open
(permissions) or inflate (corruption), but then reports a diagnostic; any
diagnostic, non-zero exit, signal or truncated output is
`workspace_file_read_failed` (its text is never interpreted). The preview answers
that as 503, also over another row's expiry. A missing path in a present version,
a refused read, or an offline/temporary Host failure is never expiry either.

A reclaimed workspace whose open batch no Run launched yet (the Run that opened
it failed before launch) is still rebuilt from the target: joining that batch
does not make the released tip a base again, and the launch moves every such
unlaunched batch's base to the rebuilt start.

**Ref operations (`release_refs`).** Every later page, delayed expiry and
re-pin is a durable, fenced operation; an RPC timeout is never treated as its end.

1. *Claim.* In one short transaction under the workspace row lock (no network
   I/O) the round checks that its Job still owns the resource (operation id)
   and that no earlier operation is unended, takes only items due in the
   current row (a renewal that committed first wins), takes the per-(Host,
   commit) advisory lock of every shared source candidate, re-checks them
   against every dependent on the Host (`freeSourceCommits`), records a durable
   deletion intent per sent commit in `workspace_source_releases` (one row per
   Host × commit × operation; a commit any other unended operation fences is
   handed to it), and stores the exact batch as `inflight` (marked `fence: 2`)
   under that operation id. Only then is it sent, with `source_fence` when it
   deletes shared sources: a reclaim-4 Host deletes no `refs/rainver/sources/`
   ref without that mark (`ref_release_unfenced`; a branch release never
   carries it).
   A Host below the level the next step needs is sent nothing: the resource
   waits as `retry_wait`/`host_upgrade_required` (`required_host_level`)
   without spending attempts, its inflight claim and intents kept. A fenced
   claim needs `reclaim` 2; settling an unfenced one (step 6) or any keeper
   work needs 4.
   Reconciliation resumes it once the Host reports that level and re-opens
   resources exhausted against an older level (`blocked_host_level` below the
   one needed); it re-reads the resource under the row lock and restores from
   that current value, never from its scan, so a Job of the same operation that
   advanced meanwhile (confirmed, claimed again, moved to a re-pin) is kept.
2. *Execute.* The Host runs it under the identity's Task lease (also for
   expiries without an epoch, so it is ordered against launches and branch
   releases), journaled in `workspace-ref-operations/<op>.json`: a delivery
   while the lease is held answers `task_busy` (leases never queue, so no
   delivery runs later), and a re-delivery replays a finished result without
   touching Git; other content under the same id is refused
   (`workspace_ref_operation_conflict`).
3. *Confirm.* Only a reply with `ref_operation` equal to the inflight id proves
   the operation ended. Timeout, disconnect, busy or any other answer keeps
   `inflight` and re-sends the same id (temporary failures do not spend
   attempts), so a slow original can never act after its confirmation. A
   resource replaced by a merge carries `inflight` along; the older Job can
   neither write nor claim again.
4. *Fence writers.* While any intent row for a commit exists, the
   `workspace_source_release_fence` trigger (migration 0017, composed from the former 0019/0020) on
   `task_merges` and `workspace_change_sets` refuses any new or changed
   dependent of that commit on that Host. Which commits a row depends on has
   one definition, `workspace_source_dependent_commits` /
   `workspace_merge_dependent_commits`, read by the trigger, `freeSourceCommits`
   and the Location ref inventory alike: batch launches/bases, checkpoints,
   submitted commits, a native request's explicit commit
   (`native_request.submitted_commit`), integrations, resolution and repair
   progress, delegated adoption, a reopened closed batch. It is the one
   registration gate, so no writer can bypass it. The trigger waits up to
   10 s (`rainver.source_release_wait_ms`) without holding the lock, then takes
   the same advisory lock and re-checks; past that it raises
   `workspace_source_release_pending` (SQLSTATE 55P03: Operation Core answers a
   retryable 503, Jobs defer without spending attempts, never a failed or
   blocked state). A writer holding a lock the confirmation needs — a Run start
   holds its workspace row — sets the wait to 0, rolls back and retries the
   whole start outside any transaction (`retryOutsideSourceFence`, up to two
   minutes) instead of failing the Run; a start that rebuilds a released
   workspace registers no released tip at all (its new batch has no base until
   the launch records the rebuilt start). Read committed only. A dependency
   therefore never takes effect between the claim and the proven end of the
   deletion, through timeouts, disconnects, lost replies or restarts.
   Normal Git maintenance may prune an old unreachable object at once (prune
   expiry is measured from object age), which is why nothing relies on
   re-pinning after a deletion.
5. *Clear.* The transaction that proves the end (step 3 or 6), holding the
   commits' locks, deletes that operation's intents. Each of its commits that
   has a dependent anyway and that no other unended operation still fences is
   re-pinned under its shared name by a journaled `pin_sources` operation; a
   commit another operation still fences is protected when the last one ends.
   For a fenced deletion this finds nothing (the fence refused every new
   dependent); it remains only as a last guard. A settle (step 6) never
   relies on it: its protection happens inside the settle operation.
   A same-name pin is therefore issued only when no deletion of that ref can
   run any more. A pin the Host reports missing keeps that pin operation
   claimed under a fresh id, retries with backoff and ends `blocked` with
   `workspace_source_repin_missing` — never `cleaned`, never `reclaimed`.
   A dependent registered after a deletion pins its commit before using it:
   a submission's freeze and a native request's explicit commit (an
   Agent-submitted one or a historical batch's recorded source, before
   `native_prepare`) pin `refs/rainver/sources/<c>` on the Host (CAS on absence
   via the all-zero old value: a `command_run` argument is never empty)
   and prove the object present; a pruned object is refused
   (`workspace_commit_unavailable`). Integrations still pin their source at
   their own Host step. These pins are ordinary shared refs: later releases
   judge them like any other.
6. *Settle an unfenced deletion.* A claim without the `fence: 2` mark (made
   before 0019, or under 0019, which neither covered native requests nor kept
   more than one intent per commit) may have gained a dependent meanwhile, so
   it is never re-sent. Its intents are kept (0020 backfills one row for every
   unconfirmed claim in a cleanup resource; the settle claim re-adds any
   missing one under the commits' locks), so no new dependent can register
   until the settle is confirmed. That claim decides, under the locks, which
   of its commits have a dependent (`keep`) and which of those no other
   unended operation fences (`pins`/`release_keepers`). One journaled
   operation under the identity's Task lease (reclaim 4) then, in order:
   (a) keeps each `keep` commit whose object is present under
   `refs/rainver/source-keepers/<workspace>/g<n>/<c>` (CAS on absence) — a
   namespace `releasableRef` refuses in every Host version, so no earlier,
   late or cancelled release list can delete it; (b) settles the earlier
   operation: `finished` (its recorded result) or recorded `cancelled`, so no
   later delivery of it can touch Git (`workspace_ref_operation_cancelled`);
   (c) re-creates `refs/rainver/sources/<c>` for `pins`; (d) drops each
   keeper whose shared name now holds the commit; and reports `kept_sources`.
   Protection, settle and shared restoration are therefore one Host call: no
   reply, Job or retry sits between the end of the earlier deletion and the
   commit's protection, and a lost reply replays the same journaled result.
   A delivery of the earlier operation still running holds the lease (the
   settle answers busy and is re-sent with its id); one arriving late runs
   on a reclaim-4 Host only without the `source_fence` mark, so it deletes no
   shared source (`ref_release_unfenced`, kept listed and claimed again,
   fenced). A keeper whose shared name another unended operation still
   fences stays recorded on the resource (`keepers`); the resource owns it,
   is never `cleaned` while it remains (`workspace_source_keeper_waiting`),
   and a later operation restores the shared name and drops the keeper once
   no other operation fences it. Keepers are attributed to their workspace
   in the Location ref inventory. A finished earlier operation is bookkept
   like a confirmation; a cancelled one changes no bookkeeping (its refs are
   claimed again, fenced). A commit with a dependent that got neither a
   keeper nor its shared name had no object when the settle first reached it:
   it was lost to an unfenced deletion before this mechanism (before the Host
   upgrade), and the resource is `blocked` with
   `workspace_source_lost_before_fence` (`lost_sources`), never `cleaned`.
   A reply without the settle result (a Host that does not know it ran an
   empty operation) proves nothing: the settle gets a fresh id and waits for
   the upgrade.
   Settles are marked `keeper_first`. A settle an earlier server persisted
   without that mark (round 6/7 shapes: no keepers, or a confirmation that
   skipped the re-pin), and any wrapper nested around one, is never re-sent
   or edited in place (its id may already have a Host journal of other
   content): the claim builds a new operation under a fresh id whose `settle`
   is the whole persisted chain, keeps every dependent commit (plus anything
   an earlier wrapper planned to keep), and sends `settle_operations` for
   every wrapper and the deletion, after the keepers. The deletion's result
   (innermost id) is the one bookkept; every chain id's intents are cleared at
   confirmation. A deletion that already ran therefore still leaves each
   dependent commit referenced (keeper, then shared name) if its object
   survives; otherwise `workspace_source_lost_before_fence`. A chain deeper
   than 16 blocks (`workspace_ref_settle_chain_too_deep`).
   Keeper and shared-name writes are CAS on absence and verified from Git
   afterwards. Only Git's clean "object missing" answer (`versionPresence`)
   is a loss; a failed `update-ref` (a short ref-lock conflict, I/O,
   permission) or an unreadable object store is retried briefly, then the
   Host throws before any later step of the operation (no settle, restore or
   deletion), leaves its journal unfinished and replies
   `workspace_source_ref_write_failed` without `ref_operation`; the server
   keeps the claim and its intents and re-sends the same id with backoff,
   never `blocked` as lost and never `cleaned`.

**Durable Host records.** The records a Host acknowledges for workspace
retention — ref-operation journals (`workspace-ref-operations/`: running,
done, cancelled), release journals (`workspace-cleanup/`), materialization
epoch/release records and Run-history keeper epochs — are written by
`writeJsonDurable` (`host-daemon/src/durableFile.ts`): fsync of the temporary
file, rename, fsync of the parent directory, and every directory between the
record and the config directory (the trusted, pre-existing boundary; nothing
above it) fsynced in its parent. That chain is synced on each write and replay
until it once succeeded in this process for the same directory inode — not only
when the write created it, since a failed earlier attempt may have left a
directory whose entry is not durable. Any failed step throws, so no reply
(`ref_operation`, `cleaned`) is sent for a record that may not survive power
loss. No idempotent path trusts what is visible: a replay, an unchanged keeper
epoch, an equal admission, a cleaned journal and the keeper epochs and epoch
fence an inventory reports are first fsynced (`syncExistingDurable`: file,
chain, directory); a legacy record matched by its v1 digest is rewritten.
`writeJsonDurableHeld` and `syncDurableHeld` do the same in a directory that the caller
holds open (Linux): the record goes by that handle and never into another directory that
took its path, and a directory that is gone is not made again but fails with
`durable_directory_changed`. A record that is to be new never replaces one (`EEXIST`);
the caller confirms either right before the record gets its name, after the file sync, and
keeps the synced file open from then on, to tell it from a copy. An existing record is synced
through the file that the caller opened and checked, not by its name.
Other Host receipts keep the plain atomic `writeJson` (crash-safe, not
power-safe).

Protecting refs (keepers, re-pinned shared names, Run history) get the same
barrier in Git (`host-daemon/src/durableRef.ts`): Git fsyncs a ref file only
with `core.fsync=reference` (2.36+, passed on each write) and never its
directories, and it does not rewrite a ref that already holds the oid. So a
ref that is present already (an earlier failed attempt, an older Host) or just
written is synced from its actual storage — the loose file and each directory
up to the common Git directory, or `packed-refs` and that directory, or every
reftable table — and re-read, before it is reported (`kept_sources`,
`pinned_sources`, `history_refs`) or anything is deleted on its strength (a
keeper is dropped only after its restored shared name is durable; the branch
only after its Run-history refs are). Ref reads distinguish absence from a
fault (`readRef`: `for-each-ref` exit 0 with no line is absent; any exit,
signal or diagnostic is `workspace_ref_read_failed`, retryable), so a read
fault never counts as deleted, not kept or released. The commit must be
present as a commit (`versionPresence`); the object store is not fsynced here
and follows Git's own `core.fsync` (packs fsynced by default, loose objects
not). Limits: durability relies on the filesystem honouring file and directory
fsync; it is verified by observing the sync order and injecting failures at
each step (each fixed path fails its test without its barrier), not by a real
power cut.

**Run-history reads.** Before the branch goes, each candidate is checked with
`versionPresence`: a failed read throws `workspace_run_history_failed`
(`retry_wait`; the branch stays and the journal stays running); a version Git
cleanly reports missing (or not a commit) gets no ref and is reported in
`history_unavailable` and the journal, never as kept, and its file read answers
`workspace_file_version_unavailable`.

**Ref inventory pages.** Owned refs (200), the Location inventory (500) and Run
history (1000) page by streaming Git's sorted `for-each-ref` output (Git 2.43
has no `--start-after`, added in 2.51): names up to the cursor are skipped
without being kept and Git is stopped once a page and one more name were read,
so memory and output stay bounded whatever the ref count. Names compare as
UTF-8 bytes (Git's order); out-of-order output, an overlong line or a failed run
is `workspace_ref_inventory_failed`, never a short page.

Run history is renewed only on the Host's word: before (re)creating history
refs, a release records each candidate's epoch in
`workspace-history-keepers/<location>/<key>.json` under the same Task lease
(kept with the epoch record, not removed with receipts). An expiry carries its
item's `kept_epoch`, and the Host keeps a ref a newer release kept as
`ref_renewed`, so an older or timed-out expiry never removes a renewed ref.
An item renewed while its deletion was inflight stays listed with its new due
time whatever the Host did.

**Receipts.** After a proven release the Host removes the identity's sequence,
baseline, launch and Run receipts and completed native receipts. It keeps a tiny
`workspace-materializations/<location>/<key>.json` epoch record as the fence.
Audit stays on the server (change sets, integrations, verification, retention).

**Unclaimed legacy refs.** Reconciliation lists `refs/rainver/` per Location at
most every six hours (`list_refs`, pages of 500, up to ten pages per pass; a
longer scan resumes from its stored cursor next pass and is reported only after
its last page) and attributes each ref to a known workspace, integration or
recorded commit — integration commits, batch source and base commits
(`classifyLocationRefs`). Refs with no owner are never deleted; their count and
a five-name sample are stored as `unclaimed_refs`/`unclaimed_sample`; workspace
rows show the count inside their collapsed technical details.
Handling entry: on the Host, inspect with
`git for-each-ref refs/rainver/ --format='%(refname) %(objectname)'` and
`git log -1 <ref>`; if the content is not needed, the owner may remove one with
`git update-ref -d <ref> <oid>`. Do this manually and only after verifying.

**Objects and GC.** Rainver never runs `git gc --prune=now`, `git prune` or
`git reflog expire` on a shared repository and never empties a user's reflog.
Releasing a ref only makes objects unreachable; Git's own `gc --auto` /
`git maintenance` later prunes them after the normal expiry (two weeks by
default), so an in-flight rebuild can still read a just-released tip. Physical
space for those objects is therefore recovered by ordinary Git maintenance.

**Controls.** `workspace.retention.update` (Operation Core command, policy
action of the same name) accepts a visible change-set id and `action`:
`reclaim_now` (clears a hold and a remembered proof refusal of an otherwise
reclaimable source and schedules immediately; refuses otherwise, including while
a release is in flight), `hold` with `hold_days` (1–90; the visible state stays
the re-assessed one), `release_hold`, `retry` (re-delivers blocked cleanup
with a fresh operation id and budget, keeping a release's epoch and plan),
`recover` (reoffers existing cleanup and terminal unlaunched checkpoint
obligations) or `acknowledge_missing`. Agents may call only `recover` and
`retry`; the other actions are person-only (see
[project-files.md](project-files.md#recovery-of-retained-lifecycle-obligations)). It rechecks full origin Run
visibility, remote-Host ownership and Project write authority, writes only intent
and a Job in the core transaction, and never touches Git directly. Reconciliation
also offers reclaimable owners, including retired ones, for release while their
Host is online; offline Hosts wait without spending cleanup attempts.

Delegated child workspaces are released against their parent branch as target,
so a parent waits (`child_workspace_dependency`) until each launched child is
reclaimed or closed without a branch; a retained child keeps its parent too.
A reclaimed child that is later continued keeps its recorded base; continued
children are uncommon and this is not rebuilt from the parent automatically.

### Controlled Git publication

What a Run or its conversation has read does not restrict workspace
completion, publication or integration retry. They need the workspace's own
visibility, remote-Host and Project write authority, and verification of the
exact candidate. A change whose frozen Runs hold another person's private
content, a personal Memory grant or unknown provenance still stops with
`workspace_egress_review_required` (`workspacePublicationNeedsReview`).

Native publication keeps one canonical path (`workspace.change.complete` →
Operation Core → `execution_workspace_native_integrate` Job → Host
`workspace_integration` → `publishWorkspaceCommit` CAS). Git publication,
chain retries and the canonical repository gate use this path without a separate
publication capability level. Workspace protocol and native-integration admission
remain enforced. Workspace capability reports ignore undeclared metadata while
validating the supported workspace and reclamation protocols. The required
execution `version` and optional extensions negotiate independently using the
protocol schema: an invalid `reclaim`, `shared_review`, `preserve_source`
or `lifecycle` value drops only that extension, retaining valid siblings and
supported isolated execution. Reclaim levels are additive positive 32-bit
integers: level 7 and higher offers preserve all known lower-level contracts,
including launch epoch fences, without enabling any unimplemented operation.
Unsupported execution versions still fail admission; an omitted extension grants
no dependent operation.
The daemon offer → normalization → stored heartbeat → conversation admission
chain is covered by real-PostgreSQL acceptance, including future cleanup offers.

The Changes card starts a merge of a saved conversation batch with
`workspace.change.complete` and `background:true`. The operation freezes the
saved source and target and queues the integration in the same transaction:
automatically when the Job can do it alone, otherwise with the original
conversation Agent. A click records merge intent without posting a chat message.
Every Run bound to the batch must have settled and saved its checkpoint, not
only the Run the card reads it through. Otherwise the click is refused with
`run_waiting_for_review`, `run_active` or `checkpoint_pending`. The batch read
model projects the same rule (`workspaceMergeBlockerSql`) as
`merge_blocker`, and surfaces hide the merge action while it is set.
If the target moves during verification or a busy checkout, the Run prepares
the same saved chain again and verifies the new tip. A matching recorded chain
on a retried batch is input to preparation only. The server matches the
requester, Run contract, live integration and separate worktree binding; the
merge authority covers only that batch and is not available to a chat retry.
A preparation recorded by an earlier build in a Host journal of its own keeps
that journal for publication and receipt inspection.

*Conversation merge settings* ([configuration](../COMMANDS.md#conversation-merge-checks)).
Each controlled root integration takes a nonblocking PostgreSQL session lock
on Location and target ref before preparing the candidate. A busy Job defers
without spending a retry. The lock is released on exit, including a handoff
to an Agent. A native editor or outside Git process may still move the target,
so publication still needs the final compare-and-swap.

A matching Folder policy supplies a Git command even in quick mode. Without a
match, a human Project writer can declare the same fixed Git check for this
Folder and batch by explicitly choosing Git checks beside Merge. This one-time
choice never writes settings, adopts speculative results or starts a regression.
It leaves the preverification policy for other saves intact. Both paths require
controlled rebase and replace inherited checks for the background click only.
The selected mode and policy version stay with the attempt through recovery.
Only a replay conflict can hand these merges to an Agent, and only to resolve
it for system verification. Failed checks stop the merge. The general fallback
rules below apply to inherited settings.

Optional `execution_workspace_regression` Jobs use the preverification lane.
Pending Jobs for the same requester, Location, branch and policy are combined
until two minutes after the last landing. A Host session lock limits running
regressions to one per Host. The worker rechecks access, policy, contributors,
egress and target tip before mirroring the landed commit. It registers cleanup
before allocation and runs the full commands there. Failure is reported to
the requester without changing publication. A stale tip is skipped.

*Automatic background merge* (`workspaceAutomaticMerge.ts`). No model Run is
created when all of these hold at the click: the plan is `rebase`, the Host
reports `controlled_workspace_rebase`, the Folder or Run contract declares at
least one command check, and no Agent has worked on this integration (its
worktree may hold an unfinished resolution), except one that completed the
preparation the Job was to verify (below). The existing `task_merge` Job then
sends the ordinary `prepare` with `publication_strategy:'rebase'`. The Host
replays the recorded commits onto the target tip in the object store with the
native rebase's own functions and chain rules, refuses saved conflict markers,
and builds the integration candidate from the replayed tree. The conversation
worktree is never touched. The answer names the chain; the candidate commit
keeps it reachable as second parent until the candidate is cleaned up, and is
never published itself. Verification, seal, the authority and egress rechecks,
and `finish` with its chain check and target CAS are the ones every controlled
integration uses. A moved target prepares and verifies again (at most
`targetMoves`).

A replay conflict, refused chain, failed or lost check configuration, changed
candidate or refused publish passes the attempt to the original Agent
(`restartBackgroundMerge`), with the reason, files and bounded check output in
its private prompt, where repository output is marked as untrusted data.
Authority and egress are checked again after verification and preservation,
immediately before that Run is created: lost authority fails the Job and a
required review stops for the person, both without a Run. The candidate is preserved and queued for cleanup. If no
Agent is available the batch is blocked with the actual reason. The person's
overlapping local edits, a required egress review, and a target or check
configuration that keeps changing stop with a notice and no Agent, because an Agent cannot resolve them.
Lost authority fails the Job. A new click, or the person's integration retry,
starts another automatic attempt from the currently saved commits.

*After a conflict* (`systemVerifies`, `preparedResolution`). An Agent that
receives the attempt for a replay conflict only resolves it: it prepares until
`prepared` and ends. `publish` by that Run is refused with
`integration_system_verifies`, and its reply states that the batch is not
merged yet. When the Run has ended and its workspace is saved, the same
`task_merge` Job requeues the batch as an automatic attempt
(`integration_resolution_prepared`; the checkpoint wakes the waiting Job) and
replays, verifies, seals and publishes as for any click. Only the saved commits
and the frozen plan carry over. The Agent's own report, progress and recorded
chain are never evidence, and every declared command runs under the
configuration of that moment.

It continues this way only when the recorded chain is complete, the batch and
the integration both name it, and the Run's workspace was saved exactly at its
tip. A Run that timed out or failed recoverably after such a preparation
therefore costs no further Run. The same applies once per click to an Agent
that was to verify by itself and timed out (`run_timed_out`) after a complete
preparation, if the Folder declares a command: the Job takes it over
(`background_merge_taken_over`) instead of a second Agent repeating the checks.
If verification then fails, the click stops with the failed checks and their
diagnostics. It cannot start another verification Agent. A new click can
select Git checks after a stopped background preparation when the saved
checkpoint, batch and recorded rebase tip still agree. The Job builds a clean
candidate and checks it under that click's policy. Subsequent edits outside
the preparation remain private and prevent this shortcut.
An open conflict, or edits after the
preparation, are not a finished resolution: one recovery Agent continues, as
below. A cancelled Run stops for the person, whose next click verifies the
kept resolution without an Agent. Authority, visibility, workspace and Host
support are read again before the batch is requeued.

A new conflict on a target that moved again goes back to the Agent at most
`conflictHandoffs` times per click; after that, and whenever the checks failed
rather than the replay, the Agent verifies and publishes itself, because only
its own workspace holds what such checks may need. The Runs of one click share
one cost allowance (`background_merge_cost_left`).

Command results are reused only from commands this server ran, in this
integration or in its checks before the click
([Verification Engine](../architecture/VERIFICATION_ENGINE.md#reuse-in-automatic-merges)).
`verification.coverage` in the integration's result says how many commands were
reused and why the others ran.
Candidates start without dependencies (above): a recipe that needs them must
install them. Under inherited settings a failure may pass to the Agent. Every declared
command runs, one after another, in one candidate worktree: recipes whose
commands each install and build again pay that each time, and a verification
that then fails is added to the Agent's own time.

*Conflict check while developing* (`workspaceMergeCheck.ts`,
`workspaceMergeCheckJob.ts`). An `execution_workspace_merge_check` Job asks the
Host whether an open root conversation batch still replays onto its target:

- when a Run's checkpoint is saved and when a running Agent calls
  `action=checkpoint`;
- when a turn launches on the batch, which also finds a target that moved
  outside Rainver;
- when a publication lands on the same Location and target, for the twenty most
  recently changed other batches.

It runs in the ordinary lanes and does not wait for the conversation to be
idle. The Host's `preview` (`workspace_merge_preview`) applies the rules of the
controlled `prepare` to saved commits in the object store. It takes no lease
and creates no ref, merge record or worktree, so it can run beside an active
Agent and never reads or touches unsaved files. The Job needs the same
visibility, contributor, Project-write and Host-owner conditions as other
workspace reads for the person; it starts no Agent and changes neither the
batch's state nor its revision.

The result is `merge_check` on the Changes read model and in
`workspace.change.get`: `checking`, `clean`, `conflict` (the first commit that
stops, at most 50 paths), `already_in_target`, `unavailable` with a reason, or
`outdated`. It names the source and target commits it describes. `outdated` is
derived on read when the source, base or target differs, or when a later
publication landed on that target; an answer for a replaced save is dropped.
A target moved outside Rainver shows only at the next turn or save.

Clean replays, changes the target already has and empty commits need nobody:
the merge itself drops or replays them. Everything else is a content decision.
The next turn on the batch is told of a known conflict and how to replay its own
unpublished commits (a merge commit cannot carry a resolution, because replay
leaves merge commits out); it is told not to prepare or publish without a
request. The record is advice only: a click always prepares and verifies again.

Reuse / Dependency Check: replay, chain and marker rules, Job queue and
advisory lock are the existing ones; the only additions are the read-only Host
action and the JSON record. No new dependency or table.

*Checks before the click* (`workspacePreverification.ts`,
`workspacePreverificationJob.ts`). A matching independent conversation policy
disables enqueue, admission and adoption of these speculative checks. Otherwise,
when a Run's checkpoint saves new content in
an open root conversation batch, the same transaction enqueues one
`execution_workspace_preverify` Job (a waiting one is reused). Once the
conversation is idle it prepares the integration candidate the click would,
runs the declared commands in it and seals it. It never publishes, creates a
merge, changes the batch's state or revision, or starts an Agent. The record is
private in `workspace_change_sets.verification_json.preverification`.

Nobody has clicked yet, so admission is stricter than the click's. It needs the
click's Project, visibility, Host-owner, taint and egress conditions, and also:

- every contributing Run was instructed by the same person;
- no attached workspace takes part;
- that person already has a published (`merged`) automatic merge whose checks
  passed with exactly this check configuration on this Location and Host. A
  merge that passed its checks but did not publish does not count. New or
  changed commands, including another member's, first run at a click.

All of this is asked again before every command, so lost access, a changed
recipe, a newer save or a click stops the Job after the current command. The
engine also compares the declarations it reads with the admitted ones before it
sends anything, so a recipe that changes in between, even briefly, never runs.

The click takes over the candidate in its own transaction by withdrawing the
candidate's pending cleanup under the workspace lock. The merge waits for a
command that is still running, then prepares, checks and publishes as always
and runs only the commands the receipt does not answer. It continues in the
candidate only when everything that ran there passed and is still the leading
part of the current command list: commands may have been appended, not removed,
replaced or reordered. Otherwise (a failed check or seal, an unknown end, a Job
that died, an expired or inapplicable receipt, another list) files left in the
worktree, including ignored ones, could turn a failure into a pass. The merge
then removes that candidate, defers once with `integration_candidate_replaced`
and runs every command in a new, clean one; a failure there hands over as
usual. When the target moved, the Host rebuilds the candidate clean and every
command runs again.

A merge that resumes after a server restart follows the same rule for its own
commands: it stays in the candidate when the stop fell between two commands,
and replaces it when a command had failed. A command that was still running is
asked for again under its identity, so its result counts and only the rest run;
when its end cannot be learned, the checks start over in a clean candidate
without an Agent ([Interrupted commands](../architecture/VERIFICATION_ENGINE.md#interrupted-commands)).
A click takes over an interrupted check before the click by the same rule. If the Host cannot
name the candidate's tree, no command runs; after three such reads
the merge stops for the person (`integration_candidate_unidentified`).

Candidate cleanup is recorded before the Host allocates anything. It is due
after 45 minutes, and at once when checks fail or stop, a newer save replaces
the candidate, or the batch is discarded (after a command that is still
running). Removing a failed or stopped
candidate leaves the usual recovery ref. One dedicated worker lane runs these
Jobs one at a time, so they take no lane from conversations or merges. Nothing
repeats the checks when the target moves later or the receipt expires.

Reuse / Dependency Check: the existing Job queue, Host `prepare`/`seal`,
verification engine, receipt and candidate cleanup are reused; no new
dependency, table or Host command.

The Agent uses the same native prepare, conflict resolution, exact-candidate
verification and publication path. The existing target-busy handoff can
continue publication in the background. After a recoverable execution failure,
the integration Job waits for the previous attempt to exit and its files to be
saved, then admits one fresh Agent Run for the same batch and target. This
uses the remaining cost budget, rechecks live authority and requires fresh
verification before publication. The generic Run Supervisor defers to the
integration Job, which can release legacy execution-failure reviews with
durable exit evidence. Genuine authorization pauses still belong to their
approval workflow. Background merge attempts have a 20-minute ceiling,
bounded further by the original Run's explicit duration limit. The Changes
card follows the integration and the conversation receives its final result.

**Publication plan.** `action=prepare` may carry `publication:{strategy,
target_branch?}`; it is frozen with the integration in
`task_merges.detail_json.publication_plan` (with the requesting person and Run)
and `task_merges.target_ref`, and later requests may repeat but never change it,
except the explicit switch of a refused chain below
(`workspacePublicationPlan.ts`). Without a request a new native integration
freezes `rebase` (below). `squash` writes one new commit on the target tip and
is admitted only on the person's own request: the person acting directly, or an
Agent passing `user_request_quote`, which `workspaceClosureRequest` checks
against the current turn's own message (otherwise
`workspace_squash_requires_person_request`). An integration admitted before
plans defaulted to rebase, and integrations of non-native Hosts, have no plan
and stay squash. `fast_forward` publishes the Agent's own commits
`base..HEAD` unchanged (identities preserved); `merge` writes an ordinary
two-parent merge commit (target tip, chain tip) whose tree is the exact checked
version, so conflict resolutions and fixes made after prepare are the merge
commit's content, never part of the chain. Squash is never forced.

*Rebase (default).* The Host (`nativeRebase.ts`, `workspaceNativeIntegration.ts`)
first saves uncommitted edits as one commit (the summary as message), then
replays the batch's own non-merge commits `base..HEAD` that the target does not
already hold onto the target tip, oldest first, in the object store — Git's
sequencer is never used. The base itself (a private snapshot baseline, earlier
private history) never travels. A commit whose parent already is the replayed
tip is kept as it is; a clean pick keeps its author, author date and message
with the Agent as committer; an empty pick is dropped. The first conflicting
commit stops the replay: the journal records the pre-rebase tip, base, replayed
tip and remaining commits, the branch moves (CAS) to the replayed tip and the
merged tree with conflict markers is written into the worktree (preimage under
`refs/rainver/native-preimages/`, untracked and ignored files untouched,
overlaps refused). The reply is `conflict` with that commit's files. The Agent
resolves them in the worktree (its own commits on top count as the resolution;
it does not run `git rebase`) and prepares again: remaining markers in those
files answer `conflict` again; otherwise the resolution becomes that commit and
the replay continues. Every worktree step is journaled first (`applying`) and
finished after a restart. When all commits are replayed, the chain
`target..tip` is frozen as a `rebase` chain (same bounds and path checks as
above) and reported as `rebased` with source/base = the replayed tip and the
target; publish then fast-forwards the target to that tip (`main_moved` when it
moved: the next prepare replays the chain again from where it left the
target). Publishing a stopped rebase is `native_rebase_unfinished`. A batch the
target already holds closes as `no_changes`. An explicit or historical commit
is replayed from its recorded base into a worktree without unsubmitted changes.

On the server, a completed rebase rewrites the integration's
`base_commit`/`source_commit` and the change set's base to the replayed chain,
keeps the first replaced delta as `detail_json.replayed_from` (a blocked batch
recording that delta is still adopted on publication), and moves an empty open
batch bound to this worktree at the replaced source to the replayed tip.
Hosts report `native_workspace_rebase`; an older Host refuses a rebase plan with
`execution_host_native_rebase_update_required`, never a silent squash. The
person's retry (controlled Job) publishes a recorded rebase chain like a
fast-forward; only an automatic background merge replays without an Agent.
When a queued native rebase publication finds a moved target, the worker
queues one continuation in the requesting conversation after rechecking
authority. The Agent uses the native retry path to replay and resolve conflicts,
checks the new candidate and publishes with fresh evidence. The saved strategy
and target are retained. A second target move or an unavailable continuation
leaves the saved batch recoverable. The worker tracks the continuation until
native retry takes over or the Run ends. If it ends before taking ownership,
the original conversation receives the unpublished result.

The Host freezes the chain at prepare (`publicationChain.ts`, journaled with the
native integration): a clean committed worktree (`native_publication_chain_uncommitted`),
a base that is already target history (so a private snapshot baseline or
earlier private history can never travel: `native_publication_chain_base_not_target_history`),
no merge inside the chain, at most 200 commits/2000 changed paths and no
credential-like or `.git`/`..` path in any commit. Known env template filenames
use the existing `ALLOWED_ENV_TEMPLATE_NAMES` via `isEnvTemplatePath`; their
directories must still be clean. Read and audit secret-path hints are unchanged.
Fast-forward is re-frozen on
each prepare and refused once the target moved (`native_publication_fast_forward_target_moved`;
prepare a `merge` plan in a new batch instead). Publish re-checks the frozen
chain (`native_publication_chain_changed`), the checked tree, `diff --check`
and the target CAS (`main_moved`). A chain already in the target closes as
`no_changes`. Server and Host both refuse Rainver-managed, `HEAD`, `refs/…` and
malformed target names; the Host additionally runs `git check-ref-format` and
requires the branch to exist. Delegated work keeps publishing into its parent.
Limit: a source published to an explicit non-default branch keeps its own
branch until the workspace's own target contains that content (the release
proof is against the workspace target), shown as `unmerged_source`.

The plan and the Host-reported chain identity (`detail_json.publication`:
strategy, chain tip, length) are top-level keys every rewrite of the
integration's detail carries forward (`frozenPublicationDetail`, with
`replayed_from`; a retry's `previous_detail` copy is history, never searched).
A chain plan is never squashed implicitly on any route.

*Switching a refused chain.* A `fast_forward`/`merge` integration that failed
while no chain tip was recorded (the Host refused the chain, for example
`native_publication_chain_base_not_target_history` for a private baseline, or
never checked it) may be switched into the same target by an explicit
`publication:{strategy:'rebase'}` — or `'squash'` under the squash rule above —
on `workspace.integration.retry` or `workspace.change.complete` prepare
(`chainPlanMaySwitch`). The switch rewrites `publication_plan` with the
requester and `replaced_plan` (strategy, last error) and drops any
`publication` key. A rebase switch needs the Agent session; the person's route
refuses it (`native_publication_chain_unrecorded`). A recorded chain, an
integration in flight or in conflict, another target or a chain strategy is
refused (`operation_conflict`); the Host journal of a recorded chain would
refuse a changed strategy anyway.

*Person's retry of a chain plan.* `workspace.integration.retry` by the person
(no Run; optionally with a content `resolution` for the recorded conflict
paths) goes through the existing controlled `task_merge` Job, with the frozen
plan and recorded chain kept top-level and no Agent ownership
(`reply_owner_run_id` is not carried). The Job prepares and verifies the
candidate in its integration worktree as for squash (a conflict is repaired by
the visible repair Run under the person's `human_resolution`, or the automatic
Agent repair without one; an Agent's `repair_instruction` stays Agent-only),
then sends `finish` with `publication_strategy`, `publication_chain_tip` and
`publication_chain_length`. The Host (`finishTaskMerge` →
`frozenPublicationCommit`) re-checks the chain (a linear run of exactly that
many commits from where it leaves target history to the recorded tip,
`native_publication_chain_changed`) and publishes: for `fast_forward` the chain
tip itself, only when the target is its ancestor and the tip's tree is the
verified tree (`native_publication_fast_forward_target_moved` /
`native_publication_fast_forward_tree_differs`; a fast-forward conflict is
blocked at once, never repaired); for `merge` one ordinary merge commit (target
tip, chain tip) with the verified tree, fixed in the merge record so a
repeated finish publishes the same commit. The same CAS, `main_moved` retry,
egress, Project-write and Host-ownership checks apply. Admission and the Job
refuse an unrecorded chain (`native_publication_chain_unrecorded`). The native
worker sends the chain tip recorded at prepare with `native_publish` (`publication_chain_tip`);
the Host refuses a journal whose frozen chain differs or a publish without it
(`native_publication_chain_changed`; the server refuses an unrecorded one,
`native_publication_chain_unrecorded`).

**Branch alignment.** `workspace.branch.align` (person-only public API, policy
action of the same name, high risk, audited) aligns one local branch of a
Folder's single active Location to another: `fast_forward` or `reset`, with
frozen `expected_source_commit`/`expected_target_commit`. Admission writes a
`project_folder_io_intents` row (`kind='branch_align'`, migration 0018; one
active intent per Location × source branch) and a `workspace_branch_align` Job.
The Job rechecks Project write and Host ownership and sends `git_branch_align`;
the Host (`gitBranchAlign.ts`) answers from Git facts and its journal.

*Exclusion.* The gate is the repository's canonical identity
(`repositoryGate.ts`): one lease key `repository:<git common dir>` (symlinks
resolved), so every Location, alias, linked worktree and Task worktree of the
repository meets at it, whenever its Location was registered. Everything of
Rainver that can move a ref or a checkout of the repository holds that key
*shared* for its whole duration, each resolving its own repository afresh at
start: every Run launch (its Location and attachments, also a Task or isolated
worktree), host commands, `withTaskHeld` maintenance (settle, delete, sweep,
legacy merge/publication, cleanup) and Location registration through the
daemon. An alignment takes it *exclusively without waiting*, so it starts only
while nothing of the repository is held or waiting, and anything arriving
later waits (launches, commands, registration) or is refused as busy
(maintenance). From its first check to its durable answer the Host also holds a
*Location gate* (`locationLease.ts`, `tryGateLocations`) on every configured
Location whose Git directory is the repository's, plus the repository's
`workspace-git:` key and the path keys of every worktree, all taken in one
synchronous step after the busy check, so nothing can start in between. While
a Location is gated, a launch (root, Task worktree or isolated workspace;
baselines too) waits at the gate in its normal lease acquisition and reports
waiting for the workspace; non-waiting holders (`tryAcquireLease`, hence
`withTaskHeld`: settle, delete, sweep, legacy merge/publication, cleanup) are
refused as busy; a host command (`commandRun`, `enterLocations`) waits and,
while running, keeps a gate out. The gate is refused (`location_busy`,
deferred) while any lease of those Locations is held, awaited or being
acquired, or any of their worktrees or host commands is in use. It is
in-process state: a Host restart ends every holder with it, and before any Run
is accepted `recoverBranchAlignments` closes unfinished journals under the same
gate (below). Limit: Git processes outside Rainver (a terminal, an IDE) take no
lease. Against them the move relies on Git's ref transaction (CAS on both refs)
and on refusing a dirty or busy checkout; a change made in the checkout during
the short worktree step is detected (`recovery_required`), not prevented.
A revocation cancels a wait for the repository key: the ordinary host command
(`runHostCommand`) or registration that waited is refused
(`workspace_repository_wait_cancelled`) before admission, so it runs or
registers nothing and holds nothing. A command that has not begun this wait yet
does not begin it after the revocation: it gives up its Location and is refused
with the revocation as its error. Its wait at a Location gate is not cancelled,
so there the refusal comes once the gate opens.

*Repository quarantine.* Isolation is one state machine (`gitBranchAlign.ts`
`settle`, `branchAlignState.ts`). An alignment makes its repository's
quarantine record durable under `branch-align-quarantine/` — one per
operation, keyed by the canonical Git common directory — *before* its intent
journal and before any ref or checkout side effect; a recovery at Host start
records it before it is attempted. The record is lifted in exactly one place,
under the alignment's exclusive hold: after the answer is durably recorded
(`done`) and the repository is proven to be what that answer says — untouched
(no backup ref, source still at its old tip) or source ref, symbolic HEAD,
index, tracked files and submodule commits exactly at the answered commit
with no untracked file outside the recorded baseline. "Durably recorded" is
re-established at every use, never assumed from a visible file: every read of
a journal that a replay, settlement, admission or continuation acts on
(`loadJournal`) first fsyncs the file, its directory and the directory chain
up to the config directory (`syncExistingDurable`); a visible `done` or
`intent` whose rename landed but whose directory sync failed is therefore
neither replayed nor released nor continued from until that sync succeeds.
Lifting is `removeDurable`: unlink, then directory sync; the in-memory record
is dropped only after it, a failure propagates with the repository still
isolated, and a retry syncs the directory again even though the file is
already gone. Any throw, lost Git result, failed durable write (file fsync,
rename, or directory sync after a visible rename), a recovery that cannot
reach its Location, `recovery_required`, or a crash meanwhile leaves the
repository — and only it — isolated, across restarts. Tested by injecting
these failures through the durable I/O seam (`setDurableIoForTest`), in the
same process and after a simulated restart; this relies on the filesystem
honouring fsync and is not a power-loss experiment. Every start
path asks for admission after it holds the repository shared: launches end
with `workspace_repository_recovery_required`, host commands and alignments are
refused with it (an alignment's own record does not refuse its redelivery,
which settles it), maintenance is refused as busy. Admission releases a record
when the operation is untouched, or when the source names one of the two
commits the operation knew, is checked out at most once, and that checkout is
consistent with the operation's own recorded baseline (only a journal whose
fingerprint and common directory are this operation's, only for the checkout
it recorded); an unfinished journal is then closed from those facts (aligned,
worktree update failed, or interrupted) and never acted on later.

*Journal identity* is one check (`ownJournal`) used by every replay,
continuation, settlement and admission: the journal's path is derived from the
request meaning (`branch-align/<Location>/<operation>.json`), it is made
durable before use, its fingerprint and stored meaning must equal the
request's, and its `common_dir` — and that of the operation's quarantine
record, if any — must equal the canonical common directory the Location
resolves to *now*. A Location whose root or symlink target now names another
repository (even a clone or copy with the same commits and backup ref) gets
`workspace_branch_align_repository_changed` (`needs_attention` on the server):
an answer recorded in the old repository is not replayed and its intent is not
continued in the new one; the new repository is neither changed nor isolated,
and the old one stays isolated by its own record until admission proves it.
At Host start no frame exists, so a journal is trusted only through its
envelope: the Location directory and file name it was found at must be its
meaning's Location and operation, its fingerprint must be its meaning, and it
must name a repository; a quarantine record of the operation must name the
same repository and meaning (records themselves count only at their own
operation's file name). A journal failing that is logged and not acted on; one
with no record whose configured Location now resolves to another repository
isolates nothing; otherwise its repository is isolated, and a Location that
cannot be reached or now resolves elsewhere leaves the journal unfinished. All writers record the
canonical (symlink-resolved) common directory, so a normal restart or
redelivery through an alias of the same repository still recovers.

*Consistent checkout* (`checkoutMatches`) is judged from the files, not the
index stat cache: no unfinished merge/rebase/cherry-pick/revert/sequencer/
bisect or held `index.lock`; `write-tree` equals the commit's tree with nothing
unmerged; every tracked path exists with the tree's type and executable bit
(when `core.fileMode`); a symlink entry is a real symlink or, only when the
effective `core.symlinks` is false, the plain placeholder file Git writes
instead, and either form's raw bytes (link target or file content, hashed
`--no-filters`, never through the path's `eol`/filter attributes) must equal
the tree's blob; file contents hash to the tree's
blobs through Git's own content semantics (attributes such as `eol`, trusted
global/system filter drivers; a checkout's own filter drivers are disabled for
every Rainver Git call alike), every path passed to `hash-object
--stdin-paths` Git-quoted so names starting with `"` or holding backslashes,
newlines or non-ASCII are hashed as themselves; every gitlink is an
unpopulated submodule (no `.git`) that is an empty directory, or a populated one
whose HEAD is the recorded commit — a missing path fails. The submodule's HEAD
is compared from the superproject (`diff-files --ignore-submodules=dirty`) on a
fresh index of the commit in a temporary file, never the checkout's index, so
assume-unchanged, skip-worktree or stat-cache bits cannot hide a moved
submodule and the person's index flags are never changed; every step on that
temporary index runs with `core.ignoreStat=false` (which otherwise makes
`update-index` mark entries assume-unchanged), without changing the person's
configuration; because Git counts a
HEAD it cannot resolve as unchanged, the match is also proven positively (with
each recorded id replaced, every populated submodule must differ). Rainver
never runs Git inside a nested repository under its own configuration, so
edits inside a populated submodule are not judged; and no untracked non-ignored file outside the recorded
*untracked baseline*. That baseline is taken before any side effect and stored
in the `intent` journal (visible untracked files plus ignored paths, an
ignored directory as one `dir/` entry), carried into `rollback`/`done`, and
reused — never retaken — by the live step, settlement, replay, admission and
Host-start recovery, so a person's file the target un-ignores is still
theirs, while a leftover or a file that appeared later is never adopted (it is
kept and the repository needs a person until it is moved). Ignored file
contents (for example `node_modules`) are never read. A person repairing an isolated repository
therefore brings the branch to one of the two recorded commits and its
checkout to exactly that commit (`git reset --hard` plus removing leftover
untracked files); the next start of any Run, command or alignment of the
repository then proves it and proceeds.

*Attachments.* A launch resolves the canonical common directory of its own
checkout and of every attachment's actual path — registered or shared-root,
isolated execution workspace attachments included, whatever Location id or
alias names it — before anything is prepared, holds them all shared and asks
admission once, so a healthy primary never takes a quarantined attachment's
repository into a Run; an execution attachment whose repository identity
cannot be read is refused. Host commands resolve the same way, once they are
let into their Locations.
`identifyWorkspaceAttachments` (`workspaceAttachments.ts`) is that one
resolution. It answers with the attachments, not with a set of repositories:
each keeps the canonical directory and repository found for it, and every later
look is compared with its own. The repository gate still takes each repository
once. A place that changed since, for example a link led elsewhere while the
Run waited, is refused with `workspace_attachment_repository_changed`, also when
it leads to a repository held for another attachment or for the workspace
itself. Leading there by another link is no change. The looks are:
- Isolated, in a launch: right before `prepareWorkspaceAttachments` makes or
  resumes its worktree. From then on its Location no longer matters. The entry
  and the directory found in the worktree right after are what the Run gets, and
  must still be so at [the last look](#last-look) of the launch: another entry,
  none, or one Git cannot use, is refused with `execution_workspace_attachment_git_entry_unverified`,
  and a directory that is a link, a file or gone with
  `workspace_attachment_repository_changed`. Each name of one worktree is held to
  its own directory. The receipts of those prepared are sent with the refusal.
- <a id="command-attachments"></a>Isolated, in a command: when
  `existingWorkspaceAttachments` finds its worktree, before the command is
  prepared, and again as [the last wait](#command-place) before it starts,
  together with where it runs, also when that is no Location. The last look
  supplies the path in `RAINVER_WORKSPACE_ACCESS`, the directory and the Git
  entry that is mounted. Its Location must still lead to the directory and the
  repository it was identified as, and the worktree be that repository's own;
  what changes too late for the look at the worktree itself is refused with
  `workspace_attachment_repository_changed` too. A worktree that is not there is
  never replaced by the checkout. A command accepts no other kind.
- Ordinary, which is used in place: once, at the last look, together with the
  [Run's own place](#launch-place), of every launch, native or in a namespace.
  Only the last check for a
  stop, the paths of the Run's inputs and the spawn follow, without a wait. It
  need not be in a repository, but then it must still be the same directory and
  in none.

An ordinary attachment is never looked up in between: what is delivered comes
from what was identified. The Run is told the path found then (the registered
one as registered), and the directory found then is what a namespace mounts at
that path (`StrictBind.source`) and where the Run's inputs are looked up. One
record per attachment (`AttachmentMount`) carries both to the access list, the
mounts and `resolveInputResourcePaths`. A
Location that led elsewhere for part of the preparation therefore delivers
nothing of that other place, even when it is back by the last look.

*Move.* It refuses a Rainver-managed/invalid/same branch, moved tips, a source
checked out in more than one worktree, or a checked-out source with any staged,
unstaged or untracked change or an unfinished merge/rebase/cherry-pick/revert/
bisect — judged by `status` and by its files (`checkoutMatches`), so an index
flag hiding an edited file or a moved submodule is refused before any side
effect (`workspace_branch_align_worktree_dirty`). Before any side effect it also refuses a move that adds, removes or
moves a gitlink at a *populated* submodule of the checkout
(`workspace_branch_align_submodule_unsupported`: alignment never updates,
initializes or cleans submodules, and read-tree would leave them at the old
commit), a move changing a path the checkout keeps skip-worktree (sparse;
`workspace_branch_align_sparse_unsupported`), and a path the move adds where
the checkout already has an untracked or ignored file or symlink, a file
standing where a directory is needed, or a directory holding anything other
than tracked paths this same move removes
(`workspace_branch_align_untracked_in_the_way`: Git's read-tree overwrites
ignored files). A clean tracked directory therefore becomes a file, and a
tracked file a directory, as Git converts them; paths are compared exactly,
never by name prefix. It writes the journal (`intent`, with the untracked
baseline) durably, then runs one `git update-ref
--stdin` transaction: create `refs/rainver/branch-backups/<intent>` at the old
tip, `verify` the target at `expected_target_commit` and update the source from
`expected_source_commit`. Git holds both ref locks until commit, so a target
that moved forward or back after the checks fails the whole move
(`workspace_branch_align_target_moved`, final for that intent: a redelivery
never moves later). The backup ref existing is the proof the transaction
committed: an exit code is not trusted, so a transaction whose result was
lost is continued from the backup ref instead of being answered as moved. A
checked-out source (still its checkout's symbolic HEAD) whose files are
exactly the old commit then follows with `read-tree -m -u`, verified afterwards
as a consistent checkout of the new commit. The in-the-way check runs again
just before read-tree; if something is in the way, untracked files outside the
baseline appeared over an otherwise old checkout, or read-tree fails, the
journal records `rollback` (baseline kept) and the branch is put back only by
CAS from the aligned tip, never by checking out over a person's file; restored to a consistent old checkout it answers
`workspace_branch_align_worktree_update_failed` (`needs_attention`, backup
kept). When the branch moved again meanwhile, HEAD left the source, read-tree
reported success but the files do not match, a partial write left leftovers,
or branch and checkout cannot be brought to one state, nothing is overwritten:
`workspace_branch_align_recovery_required` (`needs_attention`, isolated). Every answer is recorded (`done`), so a lost reply replays
it. At Host start an `intent` whose transaction committed is finished (or put
back); one that never committed is closed as `workspace_branch_align_interrupted`
without acting, since the control plane may already have given up on it. A
dead Job leaves the intent `needs_attention`, never succeeded. Backup refs are
attributed to their intent in the Location ref inventory and are never
released automatically. Nothing is pushed or rewritten remotely.

### Adoption and record reconciliation

`reconcileWorkspaceAdoption` (`hosts/workspaceAdoption.ts`) runs with the
existing per-minute reconciliation, after delegated-child adoption. For a
settled owner (no active Run, every binding saved, no pending native request,
no integration or other unfinished batch, not blocked or quarantined):

- an open batch with nothing saved (source equals base) closes as `no_changes`
  (`no_change_reason: empty_saved_delta`) without Host access;
- a conversation batch with a saved difference closes as `no_changes` when
  its source is target history, or every path of its `base..source` delta
  (modes/deletions included, ≤500 safe paths) matches an actual target version:
  today's tip or one of at most 50 path-affecting historical commits. A common
  base is verified for content comparisons. Evidence records the exact version,
  base, source, generation and target (`target_paths_match`, `already_present_at`).
  After a squash, the base and source can have identical trees on separate
  histories. If the exact source is in target history, the batch closes with
  zero changed paths, even after later edits to the target.
  Later same-file edits do not erase earlier adoption. A force rewrite that
  removes the proof cannot authorize Host deletion. Equal titles, absent
  branches or a person's merge claim never constitute proof. Refused proofs
  are cached for six hours for the same base, source and target tip. Older
  refusals without a base are rechecked on the next pass; Host faults defer.

For stopped root conversation merges (background attempts and explicit
adoption checks), the same proof can settle a blocked batch and its integration
together. A historical content match must descend from the batch base. An
older version cannot prove a pending revert. The responsible writer must own
the attempt and be able to read all contributors. The Host rechecks reachability
and the transaction rechecks the workspace, attempt, revisions and saved
input. Active writers, unsettled contributor checkpoints and pending native
operations prevent settlement. A separate turn's unrelated pending checkpoint
is left alone. The result is `no_changes` with the observed commit, without a
publication or a passing verification receipt. Stopped notices leave the
transcript and prior failure details stay private. Cleanup keeps its own gates.

Limit: a delta beyond the proof bound (more than 500 paths or 128 KiB of path
list, or any unsafe/credential-like path) is never closed automatically, however
it was adopted; the bound is not widened for large batches. It stays an open
saved batch for the person to close (`workspace.change.abandon`, or Close in
Active & pending) or to publish.

The recorded target tip joins `reclaimProofCommits`; grace, holds,
`private_baseline`, quarantine and the Host's own release proof then reclaim the
worktree and branch exactly as after a publication.

A blocked batch can also close when its immediate successor in the same
workspace generation successfully publishes a verified squash on the same
target. Reconciliation checks that the landing is still reachable from the
target. With the same effective base and identical recorded input trees,
conflict resolution may change the landing tree. If the squash used the old
batch's saved tip on a different base or after an earlier failed attempt,
the Host verifies the ancestry from the failed input through the saved tip to
the checked successor. Its full tree must match the landing named by the
passed verification receipt.

For an independently resolved native squash, the checked snapshot must be a
direct child of the failed batch's saved tip. The submitted commit and the
landing must both be based on the recorded target tip and have the same tree
as that verified snapshot. Preparation can create this ancestry even for an
unrelated submission, so the Host also compares the two patches. They must
touch exactly the same paths. At least one path must be untouched by upstream
edits, and all such paths must match the saved version, including file modes.
Paths edited on both sides may carry the verified resolution. Reverting one
to the original base, dropping it or changing its file type prevents closure.
If the bounded Git checks cannot establish coverage, the warning remains.

The settled predecessor takes the publication's
completion time, so reconciliation does not present it as a new result.
The stopped notice leaves the conversation. Host release requires its own proof.

**Missing branches.** When the Host inventory reports neither branch nor
worktree for a never-released generation that still holds unpublished, blocked
or kept work, retention is `missing` / `branch_missing` (Active & pending,
attention badge), never merged. Retired owners whose branch is kept are
re-inspected hourly, read-only. The person may close those records with
`workspace.retention.update` `acknowledge_missing`: open/ready/blocked batches
become `abandoned` with `missing_acknowledged` (failed integrations
`superseded`), retention `missing` / `missing_acknowledged` (History); records,
evidence and audit stay. No raw SQL or Host deletion is involved.
A missing reading describes the work saved before it: a Run launch report
(`recordWorkspaceLaunch`) is the Host's newer observation that branch and
worktree exist and replaces an inventory that found neither, so the
re-assessment when that Run ends does not call its new work missing again; and
read models (`currentRetention`: overview, change views, Active & pending,
`workspace.change.list`) do not apply a missing reading assessed before an open
batch's latest update to that work, which then reads as saved/unsaved. A
reading with no newer open work, or without an assessment time, still stands.
Only the workspace's own source inspection may say its branch is gone. The
cleanup reply of an integration or preverification candidate inspects that
candidate and never replaces the workspace inventory. For a ready workspace the
reconciler records a missing reading only after the same pass inspected the
source. `acknowledge_missing` asks the Host again before its transaction
(`workspaceSourceCheck.ts`, the operation's `prepare`): a branch that is still
there refuses with `workspace_branch_present` and corrects the record; an
unreachable Host refuses with `workspace_branch_unconfirmed`. Nothing closes
in either case.

### Active management

`workspace.change.list` (Agent tool and public API, `workspaceChangeList.ts`)
pages visible change sets through `readVisibleWorkspaceChanges`, so hidden rows
never use up a page. An Agent reads its own conversation tree (every generation
and delegated workspace at any depth) in full; `scope=project` adds other
conversations of the Project only for Runs the same person instructed, as
metadata (no summary or conversation id). A person reads `scope=project` with
`project_id`. Each item reports `saved_difference`, retention and
`closable`/`close_blocker` (`run_active`, `checkpoint_pending`,
`integration_active`, `requires_person`, `review_required`,
`project_write_required`). Closing stays `workspace.change.abandon`; an Agent's
`closable` is computed by abandon's own authorizer (`authorizedWorkspaceChange`
with closure scope), so a listed closable row is one it can close. An Agent
closing an open batch with saved changes must supply the explicit reviewed
withdrawal described below (otherwise 409), and still cannot reach other conversations. Closure scope also
reaches a delegated workspace forked at any depth below a conversation
workspace of the caller's own conversation, when the caller writes that
conversation for the same person and Project; other conversations, other
people's Hosts, invisible origins and batches with a live Run stay refused.
`workspace.change.get` reads with the same scope (a delegated batch at any
depth below the caller's conversation, through the same origin-Run body, Host
and Project gates), so what is listed and closable can be read in detail; it
widens no write: such a batch reports `can_retry: false` and is still refused
by complete and retry.
The existing get/list responses also expose advisory per-action availability,
blockers and safe recovery guidance from the workspace module's original
authorizers/admission rules. Shared delegated writers may checkpoint, while
publication and closure stay with their coordinator. No Host command or old
workspace becomes writable through these hints; actual execution rechecks
policy, revision, state and Host/Git proofs. See
[System Actions](../architecture/SYSTEM_ACTIONS.md#agent-discovery-failures-and-recovery).

Reviewed withdrawal is available through `workspace.change.abandon.review` (see
[Project Files: reviewed conversational withdrawal](project-files.md#reviewed-conversational-withdrawal)).
This is audited logical closure with source retention, not a Host adoption proof
or permission to delete unique source data. The direct manual Run and exact saved
version fence the request; Agent interpretation of the human instruction remains
necessary. Launch instructions expose this workflow even without blocked-batch hints.

Reviewed closure may continue an applicable earlier instruction by the same
person on the current visible conversation branch; the server resolves and
audits the original message, while the current Run, exact source, revision and
Project/Host authority stay fenced. Publication's squash request still uses
the current message only. See project-files for the provenance constraints.
The existing checkpoint Job and reviewed-reclamation command can settle a
terminal sequence-zero binding with no launch receipt when the Host confirms
physical exit and positively proves the saved worktree unchanged. `inspect`
returns optional `unchanged_commit` under the Task lease only for a recognised
clean tree with no unsettled Run/merge record and matching expected branch/HEAD;
missing receipts or old exhausted retries alone never authorize that recovery.
When an earlier cleanup removed both the worktree and its registration, the
same lease may prove the remaining managed branch unchanged at the expected
commit. No Run/merge record or whole-worktree quarantine may remain, and the
branch must not be checked out elsewhere. A moved/missing branch or any
remaining unregistered directory supplies no unchanged proof.
Older Hosts omit the proof and leave the record intact. Dirty trees, live work
and uncertain state stay protected; operation refusals name the actual blocker.


#### Reviewed exact-tip discard (reclaim 5)

The control plane can request `discard_commit` on a source `cleanup` only after
an explicit reviewed-discard admission (see project-files). It must equal
`expected_commit`, require `retain_branch:false` and a materialization epoch,
and cannot name an integration candidate. The complete cleanup digest includes
this field (including legacy comparison), so changing it is not a replay of an
ordinary proof-checked release. Existing requests retain their digest identity.
Under the same Task lease, only adoption proof is replaced by exact-tip discard;
CAS, active lease, dirty-tree, quarantine and epoch guards remain. Before branch
deletion, existing Run-history keeps and durability protect the discarded source;
the server schedules its normal expiry even for interrupted cleanup. The plan
includes the recorded bases and saved Run checkpoints. Ref pages preserve the
`discarded` outcome, use the same shared-source fences and never claim merge.
The branch and physical tree are removed, while recovery refs have bounded
retention (30 days by default), after which normal Git GC can collect unreferenced
objects. This is not immediate object-store erasure or a bypass for unsaved files.

### Idle content preservation

Physical-only cleanup waits 24 hours from Run end or observed content change,
independent of branch/ref eligibility and state-only timestamps. On a dirty
source it double-captures through the existing private-index helper, checks
again, and saves by branch CAS without removing files. The reply records a new
unpublished batch (or updates its existing open batch) and content clock; the
next cleanup waits the new idle interval. A release refused for dirty content
is replaced with physical-only cleanup, retaining its branch permission as
refused evidence; no source is silently declared adopted. Staged content that
needs a separate preimage, nested repositories and unsafe/incomplete captures
remain blocked with their bytes intact. Ignored node_modules are rebuildable;
other ignored files move to manifest quarantine before directory removal, as
described below. Journals, retry identity,
source release fences, Project/Host checks and live-use guards remain in force.

An inventory is a point-in-time observation. Equal old tips can be grouped but
not deleted without exact adoption/recovery proof. Directory bytes retained for
idle grace, dependencies or uncaptured contents are not branch leakage.

Closed delegated batches without exact adoption evidence remain
`child_adoption_unproven` until reconciliation proves their saved result.
A nested parent's private-branch publication is not a shared-target publication;
its saved checkpoint may be retained on reclaim-6 instead. A recovery ref is
never released on the strength of a `refs/heads/rainver/` target alone. When a
bounded proof cannot establish a shared target, this small recovery ref remains
without age expiry rather than deleting the only recoverable version.

### Idle reclamation preservation and checkpoint-pin lifecycle

Idle cleanup moves ignored roots outside an exact `node_modules` component into
`task-worktrees-quarantine/<location>/<workspace-key>-preserved-ignored/files/`.
Git `--directory` folds fully ignored directories: 2100 generated files in a
build directory use one root, rather than exceeding a 2000-file listing limit.
The 128 KiB/2000 bound applies to roots. Unknown assets have a 1 GiB/depth-64
streaming fsync budget. At most 128 active preserving/preserved/frozen manifests
per Location admit further preservation; retired directories, rollback shells
and blocked-status receipts consume no active slots. An attempt reads at most 512
manifests and remembers nothing for the next one; if that does not settle the
count, it admits nothing and the source bytes stay
([admission](#ignored-snapshot-admission)). Quota failures
appear in owner `list`. Corrupt manifests are retained and isolated.
Rollback and successful restore durably mark rolled_back then remove the empty
base; an interruption between the two, or unknown content, leaves a rollback shell. Legacy UUID
snapshot keys remain governable.

A stable manifest per generation precedes no-follow fd-anchored rename, ancestor
and leaf inode checks, and rollback. Linux is required for preservation. Ordinary
errors and a final dirty/ignored change roll back; collisions retain both versions
and freeze launch. After physical-only cleanup, the same generation first rebuilds
its Git worktree, then restores the manifest into its exact original root without
overwriting entries. A committed manifest with an empty matching source is an
idempotent cleanup retry after a crash before worktree deletion. The local idle
sweep also preserves ignored source-workspace contents before retirement; dirty
source workspaces remain for server capture so distinct staging and the
acknowledged content clock cannot be bypassed.

`rainver-host ignored list --location <location>` includes stable trusted keys,
original roots, paths, state, bytes, authorized retired paths and blocked reasons.
Its JSON is `{items, errors, next}`. Default page size is 256 names (maximum 512);
pass `--limit <n>` and then `--after <next>` until `next` is null. Pages count
directory names, so an empty item page with errors or unrelated names can still
have a continuation. `--key` reads that exact snapshot/status without scanning
earlier pages, including for `declare-root`. List is read-only and does not
advance the daemon sweep cursor.
Mutations acquire the same Linux kernel flock as service and foreground daemon
for their full lifetime. Stop the Host before owner recovery; actual competing
daemons refuse even without systemd. No installation-root or `--offline` claim
substitutes for mutual exclusion. The stable no-follow lock inode is never removed;
a parent crash closes the holder's pipe and releases the kernel lock. Linux Host
startup now requires util-linux `flock`; other platforms retain their daemon
behavior and cannot perform ignored recovery. The holder runs through
`flock --no-fork`, ignores group SIGTERM/INT while its parent drains, and releases
only when its stdin closes (including parent crash). A distinct conflict exit
code reports a busy Host; missing/unsupported flock fails closed with a diagnostic,
so the recovery CLI never mutates without the daemon's lock.

`restore --key <key> --destination <dir>` restores into an existing directory,
refusing collisions; `discard --key <key> --confirm-discard` explicitly deletes a
snapshot (for a blocked receipt it only dismisses the status, leaving source bytes).
`rebuildable --key <key> --confirm-rebuildable` authorizes that completed snapshot
for the existing 30-day retired sweep.

`declare-root --prefix <exact-relative-directory> --confirm-rebuildable` records
continuous owner authority per Location. The root is checked at the registered
Location checkout, or at a listed workspace's original root when `--key` is given.
Absolute, traversal, hidden and credential prefixes and symlinks are refused.
Inside a declared tree, the only permitted hidden descendants are regular build
stamps at `dist/.tsbuildinfo`, `dist/.lock-sha256`, `dist/.official-plugins-build.lock`
and `dist/official-plugins/.build-inputs.json`. A stamp never grants authority
over its parent. Capture
rechecks descendants against the shared credential-path policy, no-follow types,
depth 64 and 100,000 entries; it fsyncs files and directories. A declaration is
never inferred from a name. Matching roots move on the same filesystem without
copying, including roots larger than 1 GiB; the unknown-byte cap is unchanged,
and the active-root quota remains bounded. Mixed ignored
ancestors are split at declaration boundaries: only authorized paths receive a
retirement timestamp. The existing quarantine sweep expires those exact paths
after 30 days by default. For new captures under an exact owner declaration
whose final component is `dist`, the manifest also records `build_paths`.
Those paths are eligible after 24 hours. The sweep requires membership in
`retired_paths` too. Earlier manifests keep their term and unknown siblings
remain protected indefinitely. The sweep validates the
whole manifest grant (identity, version, paths and finite retirement time) before
any deletion. Manifest and individual path errors are diagnosed and isolated;
other paths and snapshots continue. Successful removals are journaled, missing
roots replay safely, and snapshot shells are removed only when empty; unlisted
bytes never inherit a valid sibling's expiry. Hidden/credential
content appearing later blocks capture visibly instead of acquiring expiry.
Folded ignored ancestors containing nested `node_modules` are split around those
dependency components before preservation; dependency trees are never enumerated.
Unknown siblings and symlinks retain the same journal, rollback and quota rules.
Planning is bounded to depth 64, 100,000 entries and 2,000 resulting roots, with no
symlink traversal. A nested dependency appearing during size validation still refuses capture safely. Specific `workspace_ignored_*` refusal codes survive the cleanup
boundary instead of all becoming `workspace_uncaptured_ignored`.
Unknown `.env` and unique assets never acquire automatic expiry. No
cross-generation content deduplication is implemented; repeated generations can
retain separate copies until their authorized retirement.

A staged snapshot identical to the working snapshot can be captured. A distinct
index version is explicitly blocked with `workspace_uncaptured_index`; neither
index nor working bytes are replaced. Host capture journals continue replaying
their original answer after a lost reply. Once the Server acknowledges that
exact capture, it issues a new cleanup identity for the unchanged 24-hour idle
end. A replay does not renew `content_changed_at`. Replies lacking an explicit
`cleaned` outcome and matching physical inventory cannot complete cleanup.

Checkpoint recovery pins may be released against a shared target only. Private
`rainver/*` targets are resolved through at most 16 actual same-Host/Location
parents, with cycle detection, choosing the nearest designated shared target;
a recovery pin cannot prove itself. Unproven pins use exponential retry Jobs (one hour to a one-week cap),
which existing reconciliation re-enqueues after a lost Job, rather than requiring
a manual retry. Exact recorded
publication commits and bases supplement the bounded 50-commit Git window, and
are re-proved against current target reachability even after a force rewrite.
An explicitly discarded tip retains Run-history recovery before its ancestral
pins can be removed; unrelated pins remain. Unproven pins enter existing ref-page
Jobs, retaining exact proof inputs and a separate proof-wait count; refusal remains visible without consuming transport attempts. The existing retry control can
reassess them after publication. Parent branch and ref-page cleanup, as well as
child checkpoint cleanup, refuse Hosts below reclaim:6 once adoption-checkpoint
facts exist. Existing leases, rebuild epochs, ref CAS, shared-source fences and
retention/dependency checks still apply.

Post-publication source cleanup is enqueued immediately. Proven merged/no-change
generations release their branch and worktree after the last using Run settles,
with no ten-minute grace (including legacy configured grace). Existing Host Git
proof, dirty-content protection, source/epoch fences and explicit holds remain.
The 24-hour physical-only idle rule applies to retained unpublished work, not to
proven disposable sources.

Terminal generic Run/launch/finished-merge replies can expire immediately in the
shared receipt sweep only behind a matching v2 completed-release tombstone, under the Task lease,
without an admitted rebuild, live task/merge record or physical tree. The durable
materialization epoch/release result and history-keeper evidence remain; offline,
retained owners without that proof keep their replies. Disposed candidates use
their own completed-release fence and absence of candidate live records/trees,
independently of source release; baseline/sequence metadata joins the 30-day
sweep. Legacy
terminal replies also require absence of their owner's live records/tree.
Completed attributable cleanup journals need no permanent per-operation file:
while holding the owner lease, the sweep re-reads inode/device/size/mtime/ctime
and JSON content, verifies the completed owner release and absence of a rebuild,
then removes them only when their recorded owner epoch is strictly less than
the permanent fence. Successful candidate cleanup durably raises only its own
fence to E+1, keeping
the immutable admission and exact replay result. Old prepare/repair requests
cannot recreate it, even with an omitted epoch or a borrowed newer epoch. Its
strictly older journal can then expire without waiting for source release. The
permanent owner epoch rejects older or epoch-less cleanup
before any physical effect; the owner release retains its complete request digest
and result. It is never aged out. Old digest tombstones with attributable owners
use that same proof. Unknown-owner, running, corrupt or unproven journals remain
and log `workspace_cleanup_owner_unknown` with the exact file for owner review.
A legacy cleaned journal gains owner/v2 attribution only through an exact matching
request replay; after that proved terminal replay it can expire normally. Age
alone cannot reconstruct an absent owner or authorize erasing its evidence.
The server treats `workspace_cleanup_expired` as a refusal: only the unchanged
generation, epoch and source may receive a fresh operation. That Job repeats
permission, activity, idle and Host expected-tip checks. A moved/unknown source
remains visibly blocked; expiry is never reported as successful cleanup.

A completed source release requests an immediate sweep and keeps a small
owner-scoped intent only for unfinished local native-journal work. The three
global Run/merge/launch directories are scanned once per shared pass, not once per
released owner (no K-owner × M-global-name inventory). Each receipt re-proves its
own completed release under the Task lease; an admitted rebuild cancels old
deletion authority. Incomplete native journals/preimages and retained pins remain
recoverable; their existence does not delay unrelated redundant generic replies.
No unproved ref-discard command is added.

Existing sweeps select up to four 256-name pages in a single directory scan
per slice, subject to the remaining name budget. One
Host pass shares a 2,048-name / two-second budget across nested directories;
independent ignored-snapshot visitors use at most eight concurrent operations.
The budget is checked between operations; an in-flight filesystem/Git operation
can exceed the deadline. A durable phase rotor advances before work starts,
including receipt and per-Location quarantine phases; Location name frontiers
also advance past slow items. A slow Git phase cannot restart every pass ahead
of receipts or later Locations. More work schedules a non-overlapping one-second
continuation. Name frontiers survive restart/unlink/reorder; earlier insertions
join the following cycle. Terminal scheduling files are removed, including old
null cursors; missing-directory or thirty-day dormant scheduling records can be
forgotten safely because they grant no deletion authority. A bounded max-heap
uses O(slice size) memory; selecting each slice still streams O(directory size) names
because portable readdir has no durable offset. No full-directory array is loaded.
Failures isolate each item, and a lost cursor write safely repeats its page.

<a id="ignored-snapshot-admission"></a>
Admission uses the existing FIFO lease per Location across every manifest
mutation, including commit/rollback and owner/sweep retirement. The exact active
count still saturates at 128; each attempt reads at most 512 manifests with the
`-preserved-ignored` suffix, in the order the file system lists them.
Fully declared retired snapshots move to the distinct `-retired-ignored` suffix
at commit, outside that inventory. Once an attempt has read, it settles its count: a
legacy retired snapshot under the active suffix whose new name is already taken
stays where it is and keeps its slot. At 128 the answer is
`workspace_ignored_quota`, and nothing is renamed, so a failing migration cannot
hide a full quota. Below that, compatibility admission migrates the other verified
legacy retired snapshots it found, under the same lease. Of each it kept only a short
fingerprint: device, inode and change time of the directory and of the manifest, and a
digest of the text. It opens them again one at a time, and renames one only if right before
the rename it still has its name, its manifest and that fingerprint. So it is noticed if
an entry of the directory itself was replaced, like `files/`, but not what changed deeper
in there. One that is anything else by now stays as it is. That, or a new name taken since
then, keeps the slot too and is no progress, and the migration stops if that fills the quota. So a migrated
snapshot has its manifest, of 2 MiB at most, read four times, and never more than one of
them is open. An I/O error is reported as it is, once what was renamed before it is
durable. If more than 512 were there, the answer depends on that migration:

- `workspace_ignored_scan_pending` only if it durably migrated at least one. The
  server repeats it after a second without spending a cleanup attempt; each
  repetition has fewer to read, so this ends.
- `workspace_ignored_quota_inventory_limit` if it migrated none. The cleanup is
  blocked like a full quota and looked at again after a minute. This takes more
  than 384 rollback shells: they use no slot, but have to be read, and are never
  removed but by their owner (`ignored list`, then `ignored discard`) or by the
  next preparation of their own workspace.

List, exact-key restore/governance, inventory and expiry recognize
both suffixes. A malformed/unreadable manifest conservatively consumes one
active slot and stays visible in list errors; it does not poison remaining free
capacity.

A key has one snapshot, under one of the two names; under both, it reaches neither
(`workspace_ignored_identity_ambiguous`). What else has one of its names is unknown, and
is kept. Under one lease, a preparation and its commit take three steps:

1. **Identify** what an earlier attempt left. Only a missing manifest counts as none;
   one that is not an object is invalid (`workspace_ignored_manifest_invalid`). A manifest
   must name this Location, key and root. A rolled-back shell, or a directory under the
   active suffix without a manifest, is removed if it holds no more than empty directories
   and the start of this key's manifest in a temporary file. Anything else is
   `workspace_ignored_identity`, and the source stays.
2. **Take** the active name, once the count is known, by making a directory that must not
   exist yet. It can only be opened by its name, so it also has to be empty then; anything else
   got the name in between, and is refused before a byte is written there. It is kept open to
   the end. The files, the manifest and their syncs go by that handle; the first manifest never
   replaces one, and a later one only the very file that this transaction wrote before, which
   it still holds open, with the same text, compared right before the rename. The directory
   itself gets another name, retired or by the owner's `rebuildable`, only after the same look
   at its inode and its manifest, and only if that name is free (`workspace_ignored_identity_ambiguous` otherwise).
3. **Confirm**, as the last thing a commit does, that the key reaches this very directory, that
   nothing has the other name, and that the manifest is the committed one: the file that was
   synced, held open until then, by its device and inode, with the committed text. A copy with
   the same bytes is another file, which nobody synced, and is refused. Until then the caller
   can roll back: the source gets its bytes back, and the lease is released. The record of a
   rollback follows the same rule: if the directory or its manifest is not ours any more, it is
   left as it is.

A replay, with an empty source and a committed snapshot of this key, holds that snapshot from
the moment it is identified, with its manifest file open, makes that very file durable, and
ends in the same confirmation of it. A link there is not followed, and a FIFO is refused without
waiting for a writer. A replay never changes the snapshot: rolling it back only closes the handle
and releases the lease.

Migration in admission leaves a retired snapshot whose new name is taken under the active
suffix, where it keeps its slot. Rollback, restore and resume remove a shell like step 1,
never recursively: with unknown content in it, it stays, with its `rolled_back` manifest.
Cleanup works again once the owner has moved the unknown entry away, or discarded that shell.

The lease keeps Host writers out between these steps. Something outside the lease is noticed
by the next check, but a check and the call after it are not one: Node has no atomic
no-replace rename of a directory, so an empty directory created right between the last look at
the new name and the rename is replaced, a manifest put there right between the last comparison
and the rename of the next one is replaced, a directory that takes the active name right between
the last look at it and its rename gets the new name, with its content, and is then refused (or,
in a migration, counted as active by that attempt; the next one no longer sees it), a `files/`
that is replaced right between the last look at the fingerprint and the rename goes along, and counts as migrated, and
what changes after the confirmation is found only by the next use of the key. A snapshot taken
away as a whole leaves nothing to find: the next cleanup sees an empty source and no snapshot, as for a workspace without ignored files.
The confirmation does not look into `files/`, nor does it see that the manifest file itself was
written again with the same bytes.
The kernel refuses to replace a file or a directory with content.
An empty directory under the active suffix cannot be told from an interrupted attempt's, and is
removed; nor can one that takes the name of a new one before that is opened, and it is used instead.

Source launches carry their admitted epoch. Integration prepare/continue/repair
and resolution launches carry the epoch frozen in that attempt's persisted
detail at creation/retry, never the current source epoch read at repair time.
Legacy missing detail omits the wire epoch: the Host may reuse only that exact
candidate key’s durable admission (otherwise zero), subject to source and
candidate release fences. It never binds an old attempt to today’s source epoch.
The Host admits under the candidate lease and persists its immutable attempt
epoch before mutation. An old attempt cannot upgrade itself to a new epoch;
a genuinely new attempt may use the newer source fence. Resolution opens its
existing conflict worktree without resetting it.

Cleanup distinguishes `workspace_source_materialization_moved` from the
candidate's own `workspace_materialization_moved`. A moved source is refusal,
not candidate disposal: under the workspace lock, a known settled attempt with
no live repair/verification dependencies gets a new operation at the current
epoch, with all ordinary cleanup guards repeated. Legacy resources without a
merge id search at most 64 previous-detail links for an exact attempt owner and
backfill its merge id. Unknown/ambiguous owners stay visibly blocked as
`workspace_candidate_owner_unproven`; live dependencies continue to defer safely.
Only the candidate's own newer
admission supersedes its old request, proved by the candidate's own inventory
epoch. An older Host's ambiguous refusal without that evidence stays visibly
retrying; it never reports cleaned. Live settlement waits remain pending;
unprovable ownership remains blocked for review.

Ignored quota refusals are diagnostics, not whole-tree quarantine. Their exact
v2 owner/location/root receipts disappear only after proven source release and
absence of source/candidate live files or a new source admission. A successful
preservation also clears its own old refusal. Legacy/unattributable receipts
stay visible with a concrete review reason; age never erases safety evidence.
Task-then-Location lock order matches preservation and avoids sweep deadlocks.
`flock` support is tested using the actual no-fork lock; unsupported installations
refuse admission. Read-only enforcement and all existing Git, CAS, source and
dependency guards remain.

Focused lifecycle acceptance uses temporary Host Git repositories and the shared
real PostgreSQL fixture; no live unknown assets are inventoried or reclaimed:

| Invariant | Permanent evidence |
| --- | --- |
| More than 4096 snapshots; restart, inserts/deletes, bad manifests, cursor write failure | `workspaceIgnoredSweep.test.ts`: 10050 real snapshots, child-process sweeps that follow the saved cursor at any disk speed, the exact names left after each cycle, unknown-byte reads; a page is repeated after a failed cursor write, and a damaged cursor starts over from the first name |
| Capture admission progresses past both directory and retry limits | `workspaceRetention.test.ts`: 4100 shells, concrete uncertain-inventory block and owner-governed recovery; `workspaceRetentionDb.test.ts`: 4100 shells, complete serialized census, no retry-budget loss, actual branch/tree removal with unique bytes retained |
| Terminal receipt expiry is bounded and replay-safe | `workspaceRetention.test.ts`: 4200 native replies, malformed/interrupted journal, candidate live-tree hold, metadata expiry, owner epoch replay refusal, lock-time receipt rewrite, stale/epoch-less launch refusal |
| Proof movement wakes actual cleanup and pin release | `workspaceRetentionDb.test.ts`: external ff merge in the next pass, target/source movement resets pin waits, physical ref/tree deletion or readable retained Git bytes |
| Slow-round fairness across pages | [workspaceRetentionDb.test.ts](../../server/test/workspaceRetentionDb.test.ts), `-t 'probes all 250 waiting owners'` |
| Epoch and cleanup plan rollback after interrupted persistence | [workspaceRetentionDb.test.ts](../../server/test/workspaceRetentionDb.test.ts), `-t 'rolls back the release epoch'` |
| Existing protection boundaries | Host retention/worktree/review/capability and server source-fence suites: live lease, dirty/new source, distinct index, unknown ignored, parent/child pins, epochs, ref CAS, Host protocol gates |

### Native child adoption receipt

`workspaceNativeAdoption.ts` records exact native child landing in the publisher's
transaction and supplies historical backfill through `workspaceAdoption.ts`.
The publisher freezes the target parent generation before dispatch. A receipt
without that frozen identity requires the matching current parent head; another
generation is refused. It nominates the existing parent recovery checkpoint,
not a deletion exemption. Reclaim:6 still checks live source/lease/epoch, dirty
content and dependencies, then durably pins the parent checkpoint before release.

Empty delegated work may use a saved parent checkpoint only after proving that
checkpoint preserves its exact inherited baseline as history. Parent bases are
additional common-history candidates, never authority to omit private content.
The focused PostgreSQL placement fixture performs forty serial child writes and
binding replays with actual Host Git, checking one conversation workspace branch
and one physical worktree throughout. Retention fixtures cover native receipt
backfill and empty baseline nomination; Host fixtures verify recovery bytes and
actual branch/worktree/registration removal for an empty child.

### Publication landing and release lifecycle

New native and controlled integration landings persist `detail_json.lifecycle`
in the publication transaction. Its `operation_id` is the existing integration
identity; it freezes workspace generation, base/source, target, landing and the
source cleanup key. Cleanup resources carry `owner_integration_id`; their Host
operation/journal identities remain distinct replay keys. This extends Operation
Core admission and existing Jobs/lease/journal execution, not a second executor.

Controlled integration records the commit installed on the target as the landing.
Its temporary candidate cleanup checks the verified candidate's branch tip. A
frozen fast-forward or merge can publish the same tree under a different commit
ID, and the Host still checks the exact candidate tip before removing it.

`merged` / `no_changes` remain publication facts for existing clients. They do
not mean a delegated source has been released. The additional lifecycle phases
are `awaiting_release`, `cleanup`, `blocked`, and `complete`. Cleanup persistence
refreshes this record without submitting another publication. `workspace.change.get`
and Run/conversation workspace APIs return the typed lifecycle; conversation
pending work includes incomplete lifecycle records. The shared web list displays
and polls it instead of using a legacy cleanup label as overall completion.
An active publisher returns its publication receipt without waiting on its cwd.

Temporary Host failures during native publication inspection, dispatch, or receipt
recovery defer the same pending request. The original Job's persisted age sets
the delay at 1 second initially, then 3, 10, and at most 30 seconds after 5, 30,
and 120 seconds, respectively. A retry retains the operation identity used by
the Host journal. Root publication and native receipt recovery share the Folder
write lock because recovery can finish an interrupted checkout update.

For a lifecycle-managed current primary conversation generation, source cleanup
keeps the working directory and branch. Older generations and explicit reviewed
discard still follow existing guards. Reconciliation backfills legacy landings only from matching settled integration
and batch generation/base/source facts with a recorded landed commit. Uncertain
rows retain their existing semantics; no merge is submitted by backfill. Delayed history/preimage expiry remains
independent of physical release.

After a settled delegated writer has saved its checkpoint, cleanup is queued even
when its work is unmerged, cancelled or failed. Physical-only cleanup of these
temporary trees no longer waits 24 hours; its branch, unique saved work and ignored
content remain under existing preservation and quarantine rules. A captured new
version is acknowledged before the next cleanup attempt. This is not a claim that
retained bytes, branches or quarantine storage have all been released.

### Bounded temporary slots and failed-source preservation

`delegatedWorkspaceSlots.ts` runs under the existing parent admission lock. The
declared collaboration participants bound temporary slots: the coordinator
occupies the permanent primary, and each other declared participant contributes
one temporary slot. A larger Room roster cannot widen a fixed collaboration.
Without a collaboration, the active Room roster bounds the total including the
primary (one temporary slot only when no roster exists). Clones of the coordinator
([Agents](agents.md#own-clones)) have a separate bound of four: they take no other Agent's
slot, no other Agent takes theirs, and a released slot is reused only by its own kind. Running coordinators, started children, pending Runs
and delegation history never enlarge that bound. Capacity
waits use existing deferred Jobs. A released idle slot is preferred over a new
identity, with a fresh batch, monotonically fenced epoch/launch floor and the
new exact parent checkpoint. Original delegation provenance and old bindings
remain immutable. Reuse is scoped to the same parent conversation, repository,
Host, Project and collaboration Task (or the originating group for ad-hoc work).
An unsettled checkpoint/recovery, live lease, unconfirmed cleanup/ref operation,
hold or unknown asset blocks reuse. Pending/exhausted primary recovery does not
allocate another generation around the failure.

A Host advertising `execution_workspaces.preserve_source=1` can preserve a failed
or cancelled temporary source without adopting it: after checkpoint and dirty/
index/ignored-content guards, the existing cleanup critical section durably pins
its exact tip at `refs/rainver/recovery/<workspace>/<commit>` before branch CAS
and physical deletion. This pin has no age expiry; it is governed by the existing
recovery-ref proof/release path. Recovery commit/ref are visible in retention and
in the old batch's verification metadata. An open saved old batch becomes blocked
recovery when the slot is reused, never integrated/abandoned. Its exact source and
assets survive, while the next batch starts from its new parent checkpoint.
Unknown ignored assets remain in the existing manifest store, not an endlessly
renamed worktree. This does not claim those preserved bytes were freed.
Older Hosts block explicitly until capability upgrade; the existing reconciler
reoffers that responsibility after upgrade. No deployment is implicit.

Hosts advertise `execution_workspaces.lifecycle=1` for linked cleanup. A new
linked release blocks before Host effects on an older capability; reconciliation
reoffers it after upgrade. Cleanup carries its landed integration identity through the Host request,
full-request digest, durable journal and acknowledgement. RPC replay identity is
separate. Old in-flight requests retain their payload; they are not relabelled.
Native preparation/publication receipts use the same durable-file primitive.
An unsuccessful native publication receipt with `location_busy` retains its
request fingerprint but is not a terminal result. Replaying that same request
rechecks the live owner, checked candidate and target lease before publishing,
including receipts written by an older Host. Changing the request under that
identity is still refused; successful publication and permanent refusals still
replay their recorded answers without repeating Git effects.
When the background handoff merges successfully, its terminal entry goes to
the conversation that requested publication, with a private Inbox notice for
the requester even if a different conversation originally created the batch.
A publication Run without a conversation receives the private Inbox notice alone. Replaying
that outcome leaves an already dismissed notice dismissed.
A temporary lifecycle completes only with branch/tree/registration absence and
confirmed cleanup, and a later slot use cannot reopen that completed release.


### Reused-slot publication and reconciliation fences

Each reuse assigns a new `slot_use_id` in the existing retention JSON and freezes
it into the new batch, integration lifecycle and source cleanup resource. The
workspace id, generation and branch remain stable; epoch and launch sequence
continue increasing. Adoption nominations and cleanup-owner lookup require the
current use identity, including equal-tip/no-change rounds. Late source replies
need both the resource operation and use identity before updating inventory or
cleanup state. Completed historical lifecycles remain complete.

Successful preservation keeps the failed batch and exact recovery ref as history,
not as a live block on every later use. Reuse clears only the prior use's
retention/release/proof state; holds, cleanup manifests, immutable bindings and
recovery evidence remain governed by their existing owners. A genuine safety
block still refuses admission. Pending child release defers the existing Job
for 30 seconds, without spending a failure attempt; admission stops with a
visible timeout after 30 minutes spent waiting for the current slot release.
The durable `runs.output_json.waiting_for_workspace_release` records the exact
workspace/use identities and initial wait instant. Admission commits that wait
before propagating its deferred Job; status-only updates and retries cannot renew
it. Capacity queue age is separate. A future explicit hold defers to its deadline
and pauses this fault clock; releasing the hold resets its start to that explicit
release and makes the original Agent Job immediately due. This also covers a
claimed handler returning its old hold deadline: queue deferral preserves a
schedule moved after claim, and the Operation wakes workers after commit. Genuine safety
blocks still refuse admission. The hold adds no failure attempt. Capacity waits also use a
30-second interval. No additional scheduler or cleanup engine is introduced.

Reconciliation derives a temporary owner's closure from its bindings, not its
first delegation. After Host inspection, inventory changes, retirement and
thread closure share a row-locked recheck of active bindings/reviews, revision
and epoch with admission. Stale inspection failures cannot mark a newer use
blocked. Host I/O stays outside the row-lock transaction.

Controlled publication freezes the exact parent before Host effects and records
its parent checkpoint receipt through the existing adoption writer, including
no-change results. It records lifecycle before enqueueing source cleanup and
passes the integration owner explicitly. A source waits for linked candidate
cleanup; final ref-page confirmation refreshes lifecycle after retention facts
are persisted. Publication remains distinct from overall resource completion.

`delegatedWorkspacePlacementDb.test.ts` exercises five real-PG/Host-Git rounds:
controlled and native operation entry points, cancellation/failure preservation,
two equal-commit empty rounds, launched Node fixture processes holding Host
leases beside a running coordinator, repeated over-capacity admissions, paused
inspection/rebinding, lost publication/cleanup replies and stale cleanup epochs.
The native command fixtures are deterministic local processes, not vendor
inference or live-account acceptance. Unknown real assets are never touched.

The same acceptance case calls the real remote adapter and Jobs worker: pending
release keeps the Job pending without spending attempts, a safety block remains
a distinct refusal, and confirmed cleanup permits a new launch. The Host scope
and Git handlers are real; the launch transport is a deterministic fixture, not
a live vendor session. Existing Host restart fixtures separately prove journal
recovery across an actual child-process restart.

### Release wait, reuse settlement and checkpoint attention

Before replacing a released slot's use identity, admission refreshes and verifies
its old lifecycle under the workspace row lock, using confirmed branch/worktree/
registration absence and settled cleanup resources (including no inflight ref
operation). Exact preserved-tip evidence may satisfy release while unique bytes
remain recoverable. An unresolved old lifecycle refuses reuse rather than being
silently orphaned. New-use retention reset cannot complete the new integration;
old cleanup operation/use/epoch fences remain required for late replies.

Reconciliation checks permanent checkpoint failures under the same revision,
state, epoch and live-binding fence used after Host I/O. A terminal blocked
checkpoint writes the path-free `workspace_checkpoint_blocked` attention reason;
active bindings and normal pending checkpoints do not acquire that diagnostic.
Saved checkpoint evidence clears only that diagnostic and refreshes the cleanup
summary. Cleanup retries and unrelated resource completion preserve this attention
until that evidence exists, except for the narrowly scoped closed-history receipt
below. The existing API cleanup-errors list exposes it through shared controls.
An old scan cannot update inventory, retire an owner or close a newly live thread.

Checkpoint recovery now separates operation retries from execution preconditions
through `projectFolders/workspaceCheckpointRecovery.ts`. Admission and periodic
reconciliation use one coordinator for pending obligations. Capability/transport
waits defer the existing Job even at its final attempt. Missing launch or
first-launch identity consumes a separate budget of five observations on the
exact binding. The fifth leaves it pending with `proof_paused` and an exhausted
recovery state. New admissions return `workspace_checkpoint_recovery_required`.
Only targeted recovery starts another budget. Historical exhausted
environment waits get a fresh recovery nonce automatically. A new turn can also
retry exhausted operational work, committing its Job before parking instead of
returning a terminal runtime failure. Blocked safety evidence remains protected.

Unlaunched recovery performs Host I/O outside its database transaction. The
observation is applied only after rechecking owner identity/revision/generation,
materialization epoch/head, change revision, recovery nonce, latest attempt and
absence of a live bound writer. Every recorded Host dispatch must have exited,
including an earlier orphaned attempt hidden by a later pre-launch failure. A
positive unchanged-tree proof records the saved version without inventing a
launch; positive complete absence for an empty never-materialized source records
`not_started` without inventing a commit only if no dispatch nonce ever existed.
Its empty batch closes as `no_changes`. A missing database launch report with
an actual Host receipt is recovered as the original execution and its dirty
files are checkpointed normally, never relabelled as a never-started Run.
Unknown/live observations remain pending. Source refs and files are never
discarded by recovery.

### Queued slot admission and wake recovery

The existing PostgreSQL Jobs own deferred reconciliation and bounded retries.
The Host journal, Git proofs and leases record what actually happened. A separate
controller or workflow engine would duplicate those owners.

`executeRun` resolves the Host and enforces runtime policy, then admits the
canonical delegated primary workspace before `markRunRunning`. Scope alias and
root-write checks are shared with dispatch. Slot deferral therefore leaves the
Run and delegation queued, creates no attempt and releases the execution lock;
reentry repeats current authorization and dispatch-contract checks. Cancellation
under that admission lock settles without a launch. Native integration repair
continues through `integrationWorkspaceForRun`, outside ordinary placement.

Clearing a hold through release, reclaim-now or explicit discard, and shortening
one, wakes exact current workspace/use waiters. The lookup uses the parent's
existing `(space, session)` Run index. It resets the old future release clock
and makes pending Jobs due; claimed Jobs carry `_workspace_slot_woken` until
`deferJob` consumes it, so an old hold deadline cannot overwrite the wake even
with app/DB clock skew. A shortened hold is re-evaluated immediately and may
park again at its new deadline. Other workspaces and old uses are unaffected.

Noncollaborative placement retains one minimum temporary slot, including legacy
null-Room scopes. Fixed collaboration participant limits are unchanged. Every
30-second capacity retry re-reads the active roster; removing members cannot
increase capacity, evict live work or bypass checks. If another Task's safety
blocked workspace occupies the shared bound, admission reports
`capacity_occupied_by_blocked_workspace` with the resource identity instead of
waiting forever or allocating above the bound. Its owner must resolve that
resource through existing recovery controls before a fresh retry can start.

Checkpoint attention has an independent first-failure timestamp. It preserves
an unrelated reconciliation error and its original time; saved checkpoint
proof removes only checkpoint attention. Revision, epoch and live-binding CAS
checks still precede every reconciliation write.

A missing execution capability parks the background workspace observation as
`retry_wait`, preserving its diagnostic and any actual cleanup/checkpoint block;
it does not classify every settled batch as needing a person. On capability
recovery, a successful Host inventory under the existing idle/revision/epoch
fence replaces the stale diagnostic and recomputes cleanup and lifecycle state.
An offline Host supplies no recovery proof. Real resource blocks remain visible,
and supported new conversation turns do not wait for that historical cleanup.

Reviewed reclamation preserves published `integrated`/`merged` and `no_changes`
facts. A completed no-change native receipt can settle a legacy `verifying`
residue only when both durable receipts match the exact generation/source and
request, completion is recorded, and no queued/claimed/running integration Job
or native-operation advisory lock remains. Other active statuses never qualify.
Admission, list and applicability share this test; live bindings/readers, owed
checkpoints and child dependencies still refuse release. Source cleanup can
recover a terminal sequence-zero binding for a reviewed published source through
the same Host unchanged-tree proof as reviewed withdrawal. It retains the
existing integration owner/lifecycle, source CAS, lease, epoch, checkpoint pins
and shared-ref dependency fences. Publication state alone proves no deletion.

A cancelled unlaunched binding whose physical worktree was already removed may
prove its unchanged source under the Task lease only when the exact managed
branch remains at the saved commit, no worktree registers that branch, and no
Run/merge receipt or whole-tree quarantine exists. Missing or moved branches
retain the checkpoint obligation.

Exact reviewed discard and adoption are separate release authorities. A matched
discard intent may release an unproven delegated publication without claiming
adoption; Run/checkpoint/child/dependency, quarantine, generation and source
guards still apply. A missing or moved intent never bypasses adoption proof.

### Interrupted cleanup and retained checkpoint obligations

Checkpoint diagnostics are scoped to the selected change set: a different
batch never receives its recovery action. Current-generation launched-pending
checkpoints still refuse generic recovery with `checkpoint_pending`; old
generations do not become new debt for an unrelated current batch.

A source cleanup's epoch increment, retention release identity and complete
release plan commit in one workspace-row transaction. A crash cannot expose a
raised epoch without its request plan. Before Host cleanup is sent, its full
wire payload is persisted in that resource. Lost or late receipts replay that
payload with the same operation, lifecycle owner, expected tip and epoch;
inspection of a changed tree cannot silently mint a different deletion grant.
Legacy sent resources retain their recorded plan and Host digest checks.

Source enqueue preserves an unconfirmed resource and reoffers its original Job.
Confirmed content capture/refusal may replace only that exact operation.
Same-operation writes cannot regress a frozen request/epoch or a terminal
receipt. Explicit retry and automatic transport recovery retain a sent
operation's identity. Existing Host journal, lease, epoch, dirty-content and
strict Git CAS guards remain authoritative. Deferred prerequisites also persist
their reason and next retry time, without spending Host failure attempts.

The existing retention operation's `recover` action reoffers obligations,
including terminal unlaunched checkpoint proof for retired owners. It does not
restore an execution owner or grant publication/discard. Source-null recovery
uses the existing unchanged-tree proof and observation CAS, never an assumption
that historical failed Runs had no content. A missing source adopts only a matching
generation and unchanged non-null batch base, with base/source/revision and owner
fences rechecked after Host I/O. Stale running cleanup Jobs use the existing worker
claim recovery; they replay the frozen request, without a second scheduler. Exhausted
candidate cleanup preserves its journal on enqueue and remains retryable through
the existing retention retry (including a manually instructed Agent with current
revision and generation authority). See project-files for authority and
diagnostic contracts.

Reused delegation slots scope kept-without-merging retention to the current
`slot_use_id` and generation, like adoption proof. A previous use may be reused
only after the existing slot admission proves release or exact preservation;
Owned recovery-ref release eligibility follows the same current-use scope;
its abandoned history and recovery ref remain readable, but do not pin a later
published use of the same physical slot. Conversation retention is unchanged.


### Retired unsaved checkpoint history

The existing reconciliation pass reads retired sources even if checkpoint failure
prevents destructive cleanup. Under the owner revision/state/epoch and no-live-Run
fence, a complete Host absence receipt can retire attention only when the head is
null, every batch is already abandoned with no saved source, and no cleanup resource
remains unfinished. The receipt records its generation, epoch and observation time
in inventory. Original binding/checkpoint failures stay unchanged; the source reads
as kept history, never saved, merged or reclaimed. Reappearance, open work or a moved
materialization invalidates the receipt. Missing/incomplete/offline Host observations
and whole-tree quarantines cannot close attention. See project-files for the shared
missing-child dependency disposition and Agent retry contract.


### Reviewing protected workspace directories

Source inspection can return `quarantine_review` for the oldest canonical
whole directory. The token binds the Location, directory identity and saved
branch tip. The worker rechecks the person's current authority, change revision,
generation and materialization before Host work. `restore_quarantine` moves an
exact directory into private Host recovery storage. `cleanup_quarantine`
requires matching Git blobs and executable bits for all surviving source files.
Dependency directories follow the existing dependency rule. Declared caches
are validated, and only an identical managed Git pointer is accepted. Unknown
files, links outside dependencies, different contents and scan limits prevent
deletion. An isolated staging rename and second proof precede removal. The
server re-inspects and refreshes the cleanup summary after a decision.

For a terminal unlaunched binding, only the exit-confirmed recovery request
sets `resolve_duplicate`. With a clean managed source at the expected commit
and no unsettled records, the Host may remove a proven duplicate under the
same lease. Ordinary inspection never requests removal. Any remaining whole
directory still prevents an unchanged receipt.

### Dependency-only interrupted-removal remnants

The existing quarantine sweep recognizes daemon-owned, timestamped whole-directory
entries that contain only real `node_modules` directories and empty ancestor
directories. Under the same workspace/repository lease as launch and cleanup it
renames them into the existing `-retired` quarantine retention; their bytes and
original creation time are preserved until that existing expiry. Inspection is
bounded and never follows a symlink or descends into dependencies. Any source,
configuration, other file or Git metadata outside dependencies, an unreadable
directory, or an exceeded bound
keeps the whole directory protected indefinitely. No unknown work is discarded
or marked merged. Server inspection observes the changed inventory and recomputes
attention; the current reusable conversation workspace is still retained.

## Development verification

A paired Linux Host can run Rainver browser and PostgreSQL checks for selected
workspace Locations. Enable a Location from the Host owner account on the
machine that already runs the daemon. The daemon account needs access to the
local system Docker daemon. No changes to the Agent account or the socket's
permissions are required.

Build the runner from this repository on that Host and obtain its local image
ID. Image building uses package registries. Runtime jobs use only the local
image and the dependencies fetched for its lockfile.

```bash
docker build -f ops/development-verification/Dockerfile -t rainver-development-verification .
docker image inspect rainver-development-verification --format '{{.Id}}'
```

Set these variables in the Host daemon's service environment and restart the
paired Host. For a user systemd service, use a drop-in for
`rainver-host.service` (for example, `systemctl --user edit rainver-host.service`).
Use the registered Location's ID and the image ID returned above.

```ini
[Service]
Environment=RAINVER_DEVELOPMENT_VERIFICATION_IMAGE=sha256:<image-id>
Environment=RAINVER_DEVELOPMENT_VERIFICATION_LOCATIONS=<location-uuid>
```

Use comma-separated IDs to opt in multiple Locations. Removing the environment
entries and restarting disables further admissions. Rebuild the image when the
repository lockfile or runner changes. The advertised capability contains the
opted-in IDs so the control plane can refuse other Locations before scheduling.

At most one development check runs in a daemon at a time. Each container runs
as UID 1000 with a read-only root, bounded scratch, 2 CPUs, 4 GiB memory, a PID
limit and a 450-second execution budget. The Host streams a Git archive capped
at 256 MiB to the container, receives up to four bounded PNGs, and releases the
container on completion or cancellation. Starting the daemon again reclaims
interrupted containers for that daemon installation. Git source snapshot
collection uses the same private-index mechanism as review diffs.

The existing `command_run` channel carries a typed verification payload. Only
a currently active matching write launch can use it, and only its own Run
output directory receives files. It is not an ordinary host command
(`runHostCommand`): it takes no Location or repository of its own, and it is
cancelled (`verification_run_ended`) once that launch is stopped or ends, so
also when the Host is revoked. See [verification
evidence](../architecture/VERIFICATION_ENGINE.md#verification-during-development-conversations).

### Agent subscription quota read

`host.subscription_quota.read` lets a person ask an Agent in their own
private conversation for cached CLI subscription quotas. It uses the same
account grouping and Host read permissions as the Usage page. The response
includes measured and remaining percentages, reset and measurement times,
and a short status for each connection. Missing measurements stay unknown.
CLI readings come from the Host cache. Supported API plans use the same live
collector and owner checks as the Usage page, including service-reported reset
times. The action returns no credentials, account IDs, or raw probe errors. Room, delegated and unattended runs cannot read these
personal account readings.

## Browser connector

The trusted daemon uses Microsoft `@playwright/mcp` 0.0.87 over SDK stdio.
Connect starts one process for a selected channel. The official extension
prompts locally. A create/close probe tests the connection, which stays
available across Runs until disconnect, transport loss or daemon exit.
The ordinary mode keeps the selected tab as an anchor and opens a separate
background page for each task, exact origin and audience mode. The owner
may instead grant one private task, private Run or Project the sole tab they selected
in the local extension approval. This mode requires an explicit connection
and one origin. It excludes standing, scheduled, delegated and shared
grants. A selected page stays open at release, and a second grant cannot
claim it without a new local connection. The official extension has one real
controlled group per connection. Rainver isolates Page objects and handles
inside it. All pages use the approved profile's account and cookies.

A channel admits one execution at a time and at most 16 bound task pages.
Ownership starts before the first navigation. A failed setup releases a
known blank, untouched temporary page. Other paused pages remain bound for
recovery or release. A new launch, resumed page or changed document needs
a fresh inspection before using controls. Resume checks any live page's
origin, frames and service worker state. When the responsive Host has no live
binding, it can restore the grant for reinspection. A detached locally selected
tab must still pass the original page checks. A successful versioned resume
clears older disconnect and timeout fences for that grant and permits immediate
reinspection. Cancelled launches keep their short-lived stop fence. Old
commands and timeouts remain fenced by the authorization revision.
After Host restart, a locally
selected tab requires new local approval. A stale resume, an unsafe page, or
an unavailable Host leaves the server gate closed.

Only fixed Host programs reach the privileged code tool. Temporary pages
can start at an approved same-origin path. Explicit navigation fetches
same-origin HTML and checks each redirect before starting the next GET.
Fragment links, including a bare `#`, are withheld. Back can restore a recorded
same-origin SPA fragment through the guarded navigation. Main-frame history
updates invalidate page observations. A separate owner permission admits
ordinary main-frame, same-origin GET and URL-encoded POST forms through
prepared controls. If JavaScript calls `preventDefault()`, or Enter in a
form textarea inserts a newline, the absence of a verified form navigation
produces an uncertain effect. A verified text receipt confirms only the
inserted text before Enter. Downloads, subframes and unexpected navigations
pause work. Inspection and interaction stay in the main frame, and capture
refuses embedded surfaces if they cannot be safely excluded. The shared
profile cannot block service worker installation. Documents with an active
controller or any registration visible to the page are refused, as are
navigations that bypass the guarded route. The one exception is the tab the
person selected locally: its site may have a worker, which can then answer
same-site loads itself, from its cache too. Its origin, frame, popup,
download and takeover rules stay in force. The connector never unregisters
workers. Site JavaScript and its own network activity remain outside this boundary. See [Playwright routing](https://playwright.dev/docs/api/class-page#page-route).

Trusted input outside the expected action pauses the affected page.
Actionability checks run before click dispatch. Text insertion and Enter
have separate pause and focus checks. The text receipt only confirms the
supplied edit in the target, without revealing either field value.
An uncertain effect must be inspected before deciding whether to try
again. The server independently checks owner, launch, scope and operation
before dispatch and again before release.

Heartbeat reconciliation releases bindings for terminal work and revoked
grants. The Host may close an untouched blank task page after failed
setup, or a clean unchanged temporary page after a successful terminal
outcome when retention is off. A short server socket loss interrupts in-flight
pages and preserves the approval for the next authorized socket. The Host
reports content-free task and grant bindings in its authenticated heartbeat
so a restarted control plane can reconcile them. A real MCP
disconnect loses page ownership and requires fresh local approval.
[Upstream extension instructions](https://github.com/microsoft/playwright/blob/main/packages/extension/README.md)
describe token-based automation. In pinned core 1.66.0-alpha-2026-12-10,
`openConnectPageInBrowser` adds that value to the connect URL passed to
`spawn`. Rainver supplies no token and never enables session resumption.
WSL uses the same Host, Windows Node in Program Files, and `wslpath -w`.
It stages the official MCP entry and core in the private session directory to
avoid Linux package symlinks. Windows must allow interop and access to
that UNC path. See [acceptance](../architecture/PRODUCT_ACCEPTANCE.md#browser-connector).

### Reuse / Dependency Check

Extend the existing authenticated Host socket, operation checks, Launch
facts, private image file delivery and sensitive-read audit. The installed
MCP SDK handles stdio. Use Microsoft's official package for browser actions.
A generic action approval has no browser/site binding, so the connector owns
this additional restriction. No separate scheduler or model is introduced.
