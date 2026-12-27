# Rainver

A space-based, multi-user, agent-first system for personal, family, and small team use.
The runtime target is **Linux / WSL / server + a browser UI**. Agent runs execute on a
host daemon. On a **strict** host each Run gets its own rootless bubblewrap namespace with an
explicit bind allowlist. A **trusted** (paired) host normally runs Agents natively.
Under normal routing, no current execution target meets the trust requirement for
`high`- or `critical`-risk Agent Runs. The [`one_shot_docker` sandbox level](#sandbox-architecture)
adds no isolation.
PostgreSQL is the only supported server database.

## Concept

```
One deployment instance
  ├── Personal Space
  ├── Family Space
  └── Team Space
```

An account can belong to multiple Spaces. Each Space manages its own membership and permissions.

## Repository Layout

```
rainver/
├── README.md
├── CLAUDE.md
├── .gitignore
├── ops/              # Compose files, env templates, and utility scripts
│   ├── compose/      # docker-compose files for dev/test/prod
│   ├── env/          # tracked .env templates; local .env is ignored
│   └── scripts/      # start.sh, db/, system/
├── docs/             # Architecture and design documentation
│
├── server/           # TypeScript API backend and migration owner
├── packages/         # Shared packages
│   └── protocol/     # Wire contract types — single public entry point
├── catalog/          # Built-in system definitions
│   ├── agent_roles/
│   └── capabilities/ # capability.yaml manifests for read-only diagnostics
├── plugins/official/ # Bundled official plugins (activated by PluginHost)
│   ├── diary/
│   ├── finance_ledger/
│   └── phd_application/
├── apps/web/         # React/Vite web frontend (PWA)
├── deployer/         # Privileged sidecar that polls for deployment jobs and runs updates
└── sandbox/          # Dockerfile for sandbox-runner, the long-lived built-in execution Host
```

Runtime data (DB, config, secrets, logs, workspaces, sandboxes) never lives in the repo.
It lives under a host-side parent `RAINVER_ROOT` (default `~/.rainver-data`), one mode root per
environment: `$RAINVER_ROOT/dev`, `$RAINVER_ROOT/test`, `$RAINVER_ROOT/prod`. Compose mounts
the mode root at `RAINVER_HOME=/rainver` in `server` and at its original host path in `deployer`
so Compose can resolve host paths during updates. `sandbox-runner` mounts only `workspaces/`,
`cache/builtin-host/` (read-only) and `cache/host-daemon/` from that root under `/runner/`.
Local DB/system scripts use the same compose/env path as `ops/scripts/start.sh`: mode validation,
`$RAINVER_ROOT/<mode>`, `$RAINVER_ROOT/<mode>/.env`, `RAINVER_MODE_ROOT`, compose project,
and `docker compose --env-file ...` are centralized in `ops/scripts/lib/local-compose.sh`.
The local PostgreSQL containers use stable names: `rainver-dev-postgres`,
`rainver-test-postgres`, and `rainver-prod-postgres`.

## Quick Start

```bash
# From the repository root, start the dev stack with Docker Compose.
./ops/scripts/start.sh --dev --detach
```

On first run, `start.sh` builds the dev images and starts the services in the
background with `--detach`. Dev can start without `INSTANCE_ADMIN_EMAIL`, but
the first registration requires it.

1. For both new and existing instances, open `$RAINVER_ROOT/dev/.env` (default
   `~/.rainver-data/dev/.env`). The script copies [the dev template](ops/env/.env.dev.example)
   only if the file is missing. Edit the file in place to preserve existing settings
   and secrets.
2. For the default dev address, make sure the file contains an active
   `PUBLIC_BASE_URL=http://localhost:3000` line. Uncomment it in a fresh copy.
   If you use a custom address, keep or set `PUBLIC_BASE_URL` to the exact browser
   origin (scheme, host and port, without a path). If unset, the server defaults
   to `http://localhost:5173` and rejects registration POSTs with a different `Origin`.
   For a private reverse proxy that forwards a custom hostname to Vite, also set
   `__VITE_ADDITIONAL_SERVER_ALLOWED_HOSTS` in the same file to that one hostname
   without scheme or port. The dev command in step 4 recreates the changed frontend.
3. Before the first registration, uncomment or add `INSTANCE_ADMIN_EMAIL` and
   set it to your own address (for example, `INSTANCE_ADMIN_EMAIL=owner@example.com`).
4. If you changed any of these settings after startup, rerun `./ops/scripts/start.sh --dev --detach`
   to apply the settings. The script regenerates `.server.env` and `.deployer.env`.
   Leave those files and the tracked template untouched.
5. Open [http://localhost:3000](http://localhost:3000) or the custom address
   you set in `PUBLIC_BASE_URL`.
   For the first account, choose **Set up administrator account** on the sign-in
   page and register with the same email address and a password.
6. To add a model provider, enter its API key under **Providers** in the app.
   Rainver stores it encrypted. Keep provider keys out of `.env` and shell or CLI
   environments.

The frontend proxies browser API requests to the TypeScript server.

```
Web UI:           http://localhost:3000   # Docker maps container 5173 → host 3000 (dev compose)
API:              http://localhost:3000/api/v1   # server entrypoint
```

### Options

For either production install below, [configure the browser origin](#production-browser-origin)
before signing in or registering, even at the default address.

```bash
./ops/scripts/start.sh           # Docker Compose — dev (default)
./ops/scripts/start.sh --test    # separate ports + ~/.rainver-data/test
./ops/scripts/start.sh --prod    # http://localhost:28400 by default; pulls CI images from GHCR
./ops/scripts/start.sh --build   # force image rebuild (dev/test only)
```

Test mode exposes the same API through `http://localhost:3100/api/v1`. The test frontend talks to the server service inside the compose network.
For a production host that does not have a repository checkout, download the
[standalone installer](https://github.com/jyc333/rainver/releases/download/prod-stable/install-prod.sh):

```bash
curl -fsSL https://github.com/jyc333/rainver/releases/download/prod-stable/install-prod.sh | bash
# The script asks for the first administrator's email and starts the stack.
# Noninteractive: curl -fsSL https://github.com/jyc333/rainver/releases/download/prod-stable/install-prod.sh | RAINVER_ADMIN_EMAIL=owner@example.com bash
```

The installer also installs `~/.local/bin/rainver` (or
`$RAINVER_BIN_DIR/rainver`). Add that directory to `PATH` if the command is
not found in the current shell. After installation, use the host CLI:

```bash
rainver status              # include stopped and failed containers
rainver logs -f server      # follow recent server logs
rainver stop                # stop the stack; keep data and containers
rainver start               # start the existing containers
rainver restart             # restart the stack without pulling images
rainver restart server      # restart just the server
rainver update              # deploy the latest stable bundle and run migrations
rainver version             # installed bundle commit
```

The installer downloads a verified deployment bundle and calls `start.sh --prod`
with the matching image commit. It updates the installed launcher after startup.
That script generates a database password only for a new instance, records
the administrator email, and starts the stack. Existing valid database
passwords are preserved on later runs; a placeholder is replaced only when
PostgreSQL data is absent or the data directory is empty. If initialized
PostgreSQL data exists without its original `.env`, installation stops
rather than generating a password that cannot unlock that database. First setup
also stops if an old `rainver-prod-postgres` container exists, even when the
host directory appears empty: deleting that directory does not stop the container.
Inspect the old container before removing it, then retry. Run the installer as
the same host user on each update, without `sudo`.
The bundle lives under `~/.local/share/rainver-prod`; instance data stays in
`~/.rainver-data/prod` (or `$RAINVER_ROOT/prod`). If a directory is owned by
another user, fix that specific directory on the host before retrying. Never
recursively change ownership of PostgreSQL data.

### Production browser origin

Once setup creates `$RAINVER_ROOT/prod/.env` (default `~/.rainver-data/prod/.env`),
edit it in place. Preserve the database password and other secrets. For the
default address, uncomment or add **`PUBLIC_BASE_URL=http://localhost:28400`**.
The [prod template](ops/env/.env.prod.example) comments it out. Without it the
server falls back to `http://localhost:5173`, so the page can load while
registration and sign-in POSTs from port 28400 get a 403.

For a custom address, use the exact browser origin (scheme, hostname and
non-default port, no path). Even `127.0.0.1` and `localhost` are different
hosts. Production requires HTTPS for non-loopback origins. Use a private TLS
reverse proxy or tunnel, for example `PUBLIC_BASE_URL=https://rainver.example`.
The proxy can still forward to `127.0.0.1:28400`. Compose publishes the web UI
there via `RAINVER_WEB_BIND` and `RAINVER_WEB_PORT`, independently of the browser
origin. The provider proxy has its own mapping (`PROVIDER_PROXY_BIND` and
`PROVIDER_PROXY_PORT`, default `127.0.0.1:28421`). Keep loopback bindings for
local WSL use.

**After an edit, check the target release before redeploying.** `rainver start`
and `rainver restart` reuse containers and cannot apply the change. Both paths
below regenerate `.server.env` and `.deployer.env` (leave them untouched), pull
images, back up the database before applying pending migrations, and recreate
changed containers. Following a channel can upgrade the instance.

- **Checkout** — Check `RAINVER_IMAGE_TAG` in `prod/.env` and the shell first.
  An exported value takes precedence. Choose `stable` (default), `edge`, or
  `sha-<commit>` to pin a verified release. Then run
  `./ops/scripts/start.sh --prod --detach` from the repo root.
- **Standalone** — `rainver update` runs the installer for the latest stable bundle. To deploy
  a specific release, first set `RAINVER_IMAGE_TAG=sha-<commit>` in the existing
  `prod/.env`, then use `rainver update --sha <commit>` with the same 40-character
  commit. Verify the running release before pinning. `rainver version` identifies
  the installed bundle, which can differ from the running images after an in-app update.

For Google login or Gmail authorization, register the corresponding callback URL
with Google. The paths are `/api/v1/auth/callback/google` and
`/api/v1/sources/gmail/oauth/callback`, respectively, on `PUBLIC_BASE_URL`.
Gmail OAuth and push support explicit URL overrides. If Gmail push is enabled,
configure the subscription endpoint and audience to match Rainver's push URL,
which defaults to `PUBLIC_BASE_URL` plus `/api/v1/sources/gmail/push`.

Docker-native `ops/scripts/db/migrate.sh`, DB-only `ops/scripts/db/{dump,restore,reset-postgres}.sh`,
and offline `ops/scripts/system/{backup,restore,verify-restore}.sh` start PostgreSQL
when needed and stop it after completion only when that script had to start it;
they leave already-running app stacks alone.

## Development

For local development, use Node.js 26 (`>=26 <27`). Node no longer ships
Corepack: install it once with npm, and it uses the pnpm version pinned by
`packageManager` in the root [package.json](package.json).
Run all commands below from the repository root.

```bash
npm install -g corepack && corepack enable
pnpm install --frozen-lockfile
```

For server work:

```bash
pnpm --dir server run typecheck
pnpm --dir server test
```

`start.sh` automatically applies pending committed migrations from
[`server/migrations/`](server/migrations/) before starting the app services.
It never generates migrations. You can also apply migrations manually to the
dev database with the command below. If a pending maintenance migration requires
downtime, both normal startup and this command stop before applying any migrations.

```bash
./ops/scripts/db/migrate.sh --mode dev
```

### Runtime target

The runtime is **Linux / WSL / server + browser UI**. An `apps/web/src-tauri/` directory exists.
Desktop support is not part of the current product. Do not reimplement the backend as a desktop app.

## Sandbox Architecture

Compose runs the built-in **strict Host** daemon in the long-lived `sandbox-runner` container.
For each Run the daemon creates a fresh rootless bubblewrap mount/PID namespace with an
explicit bind allowlist (`packages/host-daemon/src/strictNamespace.ts`).

A **trusted paired Host** normally executes commands natively with the local user's permissions.
When a Run requires read-only workspace access, the daemon must enforce it with bubblewrap
or refuse the Run.

Risk level does not change daemon containment. Git worktrees separate changes, but the
`worktree` sandbox level provides no additional isolation. The `one_shot_docker` level
neither starts a per-Run container nor adds isolation.

For a `critical`-risk local CLI Run, the router requires the adapter to declare
`supports_one_shot_docker`. Some built-in CLI adapters declare support. ACP registry
adapters do not. When a vendor CLI Run requires this level, preparation fails if
the adapter lacks that declaration.

The router checks [effective trust](.agent/architecture/ROUTING.md#effective-trust)
separately. Both `high`- and `critical`-risk Agent Runs require `high` trust.
Current execution targets reach at most `medium`, so normal routing finds no
eligible candidate for either risk level.

In Compose, only the privileged **deployer** sidecar mounts `/var/run/docker.sock`. It mounts `ops/`
read-only. Its [update script](deployer/scripts/update.sh) runs only on production
instances and can recreate `server`, `frontend` and `sandbox-runner`.
Neither `server` nor `sandbox-runner` can reach the deployer's private Unix socket or the Docker socket.

See [docs/THREAT_MODEL.md](docs/THREAT_MODEL.md) for the full threat analysis.

## Authentication

The server uses email/password and optional Google sign-in through Better Auth.
The first account's email must match `INSTANCE_ADMIN_EMAIL` after trimming whitespace
and lowercasing. There is no open signup. Later registrations require a valid,
unexpired invitation for the registering email address.

- An **instance invitation** creates an account and its Personal Space without
  granting instance administrator rights or membership in any shared Space.
- A **Space invitation** also adds the new account to the inviting Space.
  Existing users must sign in with the account whose email matches the invitation.
  If signed out, sign in and reopen the original link.

The ops scripts generate `BETTER_AUTH_SECRET`. For optional Google sign-in,
set `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET`. Password recovery is currently
an instance-admin manual-copy link flow; `pnpm --dir server auth:recovery` is the local sole-admin
recovery command. Do not add a second token issuer or change registration or recovery semantics.
Persisted API keys are feature-gated and not enabled in the current build.

## Key Concepts

| Term | Meaning |
|------|---------|
| Space | An isolation boundary for personal, family, or team data. Core entities carry a `space_id`. |
| User | An instance account with a role in each Space it belongs to |
| Workspace | The working directory a Run uses on a Host, such as a registered Project Folder location, an isolated Git worktree, or a daemon-managed directory |
| Memory | Scoped long-term knowledge. Only the Memory applier writes entries. [ADR 0003](.agent/decisions/0003-memory-proposal-flow.md#decision) defines when Agent writes need approval and when they can be applied directly. |
| Skill | Procedural instructions an Agent can follow. Rainver reads `capability.yaml` only for diagnostics and never executes it or registers it as a Skill. |
| Sandbox | The long-lived `sandbox-runner` isolates each Run with bubblewrap. Trusted paired Hosts normally run natively. The [`one_shot_docker`](#sandbox-architecture) level starts no container and adds no isolation. |
| Agent runtime | An Agent Runtime Profile selects a built-in ACP runtime (OpenCode, Claude Code or Codex CLI) or a supported ACP registry adapter enabled by an instance admin. Dispatch requires a Host installation and support for isolating each Agent's runtime state. Bounded server-side model calls use the separate ProviderTask path. |

## Built-in Templates

Rainver reads **Agent Roles** directly from [`catalog/agent_roles/<key>/role.yaml`](catalog/agent_roles/).
Creating an Agent from a role copies its behavior and constraints into an immutable
`AgentVersion`. Later role edits do not change that copy. Agent Runs use the selected
[`AgentRuntimeProfile`](.agent/architecture/AGENT_RUNTIME_AUTHORITY.md) for deployment
(runtime, Host, workspace and backend).

The global Role Library offers five public roles.

| Template | Category | Purpose |
|----------|----------|---------|
| `activity_reflector` | reflection | Processes captures/activity into typed proposals + reflection summary; model selects output type |
| `memory_reflector` | memory | Memory update/merge/delete proposals only (no direct write) |
| `knowledge_curator` | knowledge | Proposes semantic KnowledgeItem types, relations, source links (proposal-only) |
| `research_reader` | research | Reads selected sources only (no web search/crawl); summaries, questions, knowledge proposals |
| `coding_reviewer` | workspace | Read-only review/report outputs; no file write, shell, or patch apply |

`phd_application.assistant` is available only in active Projects you can read where
the installed plugin is enabled for you and bound to the Project. Project writers
can set it up in **Applications**. Creating a PhD Application Project provisions it automatically.

Rainver manages system Assistants from the internal `personal_assistant` seed
(`system_internal`), which users cannot browse or instantiate. A Space can have
at most one active Space-level `system_assistant` plus one per Project. Opening a
Room's first Conversation draft creates or reuses the Project's Assistant as Room manager.

Reconciliation creates a new version for a changed seed only when the current
version has `follows_seed_key = personal_assistant`. It marks an unmarked version
only on an exact match and leaves divergent versions alone.

Memory reflection of a conversation is also exposed as the `session.reflect`
operation (`reflectSession`, `POST /api/v1/sessions/:sessionId/reflect`).

## Official Plugins

The instance administrator installs bundled official plugins offline. Space owners and
admins can open **Space Settings → Optional Modules → Manage Modules** after installation.

| Plugin | Enablement scope | Where to open it once enabled |
|--------|------------------|------------------|
| `diary` | Your account across Spaces | **Diary** in the desktop rail or mobile **More** menu |
| `finance_ledger` | Current Space | **Finance** in the desktop rail or mobile **More** menu |
| `phd_application` | Current Space, with a binding for each Project | **Applications** in the Project navigation once the package is bound in **Project settings** and the viewer can read the Project |

See [Official Optional Modules](.agent/architecture/OFFICIAL_OPTIONAL_MODULES.md) for installation and Project binding details.

## Documentation

- Coding-agent instructions: [Codex](AGENTS.md) / [Claude Code](CLAUDE.md) — start here before implementation
- [Agent context and module map](.agent/INDEX.md)
- [Documentation Index](docs/README.md)
- [Architecture](.agent/ARCHITECTURE.md)
- [Backup and Restore](docs/BACKUP_AND_RESTORE.md)
- [Threat Model](docs/THREAT_MODEL.md)

## License

MIT — see [LICENSE](LICENSE).
