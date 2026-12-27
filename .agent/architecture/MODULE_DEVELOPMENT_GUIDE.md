# Module Development Guide

> How to add or change backend modules. Current module inventory lives in
> [`MODULES.md`](MODULES.md). Architectural invariants live in
> [`../BOUNDARIES.md`](../BOUNDARIES.md).
>
> **Before any of this**, run the pre-implementation search in
> [`REUSE_AND_DEPENDENCY_POLICY.md`](REUSE_AND_DEPENDENCY_POLICY.md): the module
> you are about to add may not need to exist, and the mechanism you are about to
> build probably already does. That document is the source of truth for the
> reuse ladder, third-party evaluation, and the canonical mechanism index; the
> sections below are its module-shaped application, not a second rule set.

## What Counts As A Module

There are two backend boundary shapes:

- **Registered HTTP module:** exported from `server/src/modules/<module>/index.ts`
  and listed in `server/src/gateway/routeRegistry.ts`.
- **Support package:** import-only package under `server/src/modules/` with no
  direct route registration (`runtimeAdapters`, `retrieval`, `systemActions`, shared repositories, etc.).

`server/src/gateway/routeRegistry.ts` is the source of truth for registered HTTP modules.
Support packages are documented in `MODULES.md`.

## Module Classes

| Class | Meaning |
|---|---|
| `kernel` | Identity, isolation, governance, execution spine. |
| `infra` | Cross-cutting infrastructure and host/runtime integration. |
| `capability` | Skill library, diagnostic manifests and reviewable evolution surfaces. |
| `product` | User-facing domain feature surface. |
| `frontend-support` | Backend read models and aggregation endpoints for UI views. |
| `support-package` | Import-only package without HTTP route registration. |

## Adding A Registered Backend Module

1. Create `server/src/modules/<module_id>/`.
2. Add `index.ts` exporting the module facade and, when routed, a
   `ServerModule`.
3. Add `routes.ts` that registers Fastify routes under `/api/v1/...`.
4. Put domain logic in `service.ts` and persistence in `repository.ts`; keep helpers internal unless they are intentionally
   exported by the package facade.
5. Add request/response schemas in the module or `packages/protocol/src/` when
   the contract is shared with clients.
6. Add Drizzle schema under `server/src/db/schema/` when the module owns new
   tables, then run `pnpm run schema:generate -- --name <name>` from `server/`
   to append the migration to `server/migrations/`. Use UUID/string primary keys
   and include `space_id` for space-scoped data.
7. Register the module in `server/src/gateway/routeRegistry.ts`.
8. Add focused tests under `server/test/`.
9. Run or update protocol tests when shared DTOs change.
10. If the module has a web surface, add it under `apps/web/src/modules/<id>/` and register it
    in `apps/web/src/modules/registry.ts` with a lazy entry point.

Routes must live in module route files, not in `server.ts` or a shared API directory.

For Skill/Tool/Workflow work, keep the ownership split explicit:
`catalog` reads raw on-disk manifests, `skills` owns the product control
plane, `runtimeAdapters` owns runtime adapter type metadata, `runs` owns
execution, and `runtimeContext` authorizes original package files in typed Delivery items;
Hosts materialize those original bytes.

## Public Facades And Imports

Cross a domain boundary through a documented public facade, service, port
or registration hook ([B33](../BOUNDARIES.md#module--plugin-boundaries)).
Keep the entry small. If a module index also loads its routes, expose a
focused contract beside it that consumers can use without loading the routes.
Keep shared access predicates in `modules/access`. Duplicating an implementation
to avoid a dependency violates the [reuse policy](REUSE_AND_DEPENDENCY_POLICY.md).

## Dependency Rules

- The server and gateway assemble modules. Modules must not load server startup
  files, the route registry, or any runtime import from the top-level
  `server/src/composition/` directory. This includes re-exports and lazy
  imports. Domain-local composition follows the regular module rules.
  Config and database infrastructure must stay below
  modules. Kernel code must not import product implementations. Module kinds
  are declared in [MODULES](MODULES.md).
- Never introduce a runtime cycle, even inside one module or the schema.
  Re-exports and lazy imports count. Use `import type` and `export type` for
  types and literal paths for runtime imports.
- Keep peer routes and internals private. If two owners need the same logic,
  put it under a shared owner below both. If a lower layer needs a higher
  layer's behavior, inject a small function or port at composition. For
  example, a job type query can consume a read-only list supplied by the
  worker registry without loading worker startup or duplicating the list.
- Shared Project authority and conversation visibility predicates live in
  `modules/access/`. Project services and Session readers use the same predicates
  as the kernel. Run-facing workspace status reads, monitoring execution checks,
  daily report settings, and Gmail rule write authority use the database authority
  composed at the server entry. These ports keep each owning implementation on
  the caller's query connection and transaction.
- The contributing domain defines each operation or handler. Wire it through
  the existing [extension point](#extension-points) at assembly. Keep registration
  out of shared helpers. Preserve the owning authorization and transaction path.
- The [import check](TESTING_STRATEGY.md#imports-between-modules) requires an
  acyclic backend runtime graph, including `server/src/db/schema/`. The same
  graph is checked against the target commit for new cyclic edges and direction
  violations. Tables that reference each other follow the
  [schema wiring](DATABASE_AND_TRANSACTIONS.md#schema-runtime-imports).
  Reviewers verify service ownership, registration, and the documented purpose of each new cross-domain import.
- Cross-module writes to Memory/Knowledge go through proposal/application flows, not direct
  service calls.
- `access/contentAccessSql.ts` assembles the shared content, Source subscription
  and research Artifact SQL read predicates. For a row reached through another one, use
  `contentReferenceReadSql`, and the
  [rules for the SQL form](SECURITY_AND_ACCESS_BOUNDARIES.md#how-the-sql-form-is-written). Research metadata uses the same
  Thread and originating Run predicate for bound calls. Research owns the
  separate read rule for snapshots with no call.
  Call sites with a known non-Artifact resource use `contentRowDecision` for
  the canonical row rule and registered guard. Artifact and polymorphic reads
  use `contentDecisionFromDb` so the live Artifact release gate also runs.
  The [database read authority binding](DATABASE_AND_TRANSACTIONS.md#read-authority-at-server-entry-points)
  supplies the live gates from the server entry to the caller’s transaction.
- `routing` owns deterministic runtime route selection (adapter resolution).
- `runs` owns execution lifecycle, run state/events/finalization/output/artifacts.
- `runtimeAdapters` own adapter execution and use injected ports for run evidence/process handles.
- `providers` own model invocation and provider credentials.
- `tasks` own task-board behavior, task-run product linkage, and task evaluation.
- `proposals` own approval/apply orchestration and the applier registry; target modules
  own proposal business mutations. Client-facing proposal review/read/apply
  orchestration is owned by the server for registered appliers. Unregistered
  proposal types fail closed. Do not apply a type that has no server applier.

`PgProposalApplyService` (`applyService.ts`) and the proposal repository live under
`server/src/modules/proposals/`, matching their logical ownership.

The gateway registers Sources, Prompts, Information Digest, Runs, Runtime
Context, Notifications, Reader, Rooms and Project Folders from their
`routeModule.ts` entry points. Their business exports stay
available to internal callers without loading the HTTP handlers and their
registration dependencies.

## Extension Points

| Need | How to extend |
|---|---|
| HTTP route | Add or update `routes.ts` and register the module in `routeRegistry.ts`. |
| Periodic work | Keep tick behavior in the owning module; register `ScheduledTask` through `server/src/modules/scheduler/backgroundServices.ts` and `SchedulerRegistry`. |
| Durable async job | Add a handler in the owning module and register it with the server job worker registry. |
| Per-space initialization | Add the default to `seedSpaceDefaults` (`server/src/modules/spaces/spaceSeeds.ts`), which `spaces/repository.ts` calls inside the Space-creation transaction; it must not commit. There is no hook registry. |
| Post-run side effect | Register a run-finalized hook with `PostRunFinalizationService` integration. |
| Proposal apply behavior | Put mutation logic in the target module and register it with the server proposal applier registry. |
| Runtime adapter | Register its `RuntimeAdapterSpec` in `server/src/modules/runtimeAdapters/specs.ts`; execution goes through the shared `AcpRuntimeAdapter`, which returns the controller built by `runs/cliConversationProtocol.ts`. |
| Agent runtime | Add an ACP-backed `AgentRuntimeDefinition`/registry entry and use the shared `AcpRuntimeAdapter`; do not add a Server-side Agent loop. Bounded provider calls belong to ProviderTask and the owning domain. |
| Capability/workflow/open-skill control plane | Add or change `server/src/modules/skills`; do not widen `catalog` into remote import, marketplace, or execution ownership. |

### Static contribution registries

Registration performed from a core module's `registerRoutes` path can run more
than once in a process because tests build multiple Fastify applications.
Registries for static module contributions therefore require a stable owner id:
same-owner registration is an idempotent replacement, while a different owner
claiming the same key throws and identifies the existing owner. Register a
cross-module contribution explicitly from the contributing module's init path;
do not rely on importing an implementation file for its side effect.

Use a named `replace()` only where runtime replacement is the documented
contract, currently Project Attention by `areaKind`. A registry and fixed
built-in handlers declared in the same file may self-register once at import
when importing the registry necessarily imports the complete handler set. Do
not add disposal handles until a genuinely runtime-dynamic contribution exists.

## Shared Settings And Scheduler State

New modules must reuse the shared infrastructure for sparse settings and
recurring scheduler cursors. Do not create one settings table or one scheduler
state table per feature. These are the two concerns this repository has seen
duplicated most often; the general rule behind them is
[`REUSE_AND_DEPENDENCY_POLICY.md`](REUSE_AND_DEPENDENCY_POLICY.md) §5 and §8.

### Adding Settings

- Use `ScopedSettingsStore` in `server/src/modules/settings/scopedSettings.ts`.
- Define a typed scoped setting descriptor with a stable `settings_key`, exact
  scope (`instance`, `space`, `user`, or `space_user`), defaults, parser, and
  serializer.
- Use `spaceUserSettingsScopeId()` for composite `space_user` scope ids.
- Put cross-module keys in `server/src/modules/settings/keys.ts`.
- Keep authorization, validation errors, and public DTO shaping in the owning
  module; the settings module is only persistence infrastructure.
- Do not add feature-specific settings tables (`space_*_settings`,
  `user_*_settings`, `instance_*_settings`) or hand-write CRUD against
  `settings`.
- Use env/config for deployment hard limits only. User-, space-, or
  instance-admin-adjustable product policy belongs in scoped settings.

### Adding Scheduler Work

- Register periodic in-process work through `server/src/modules/scheduler`.
- Keep tick behavior in the owning module, but put scheduler startup wiring in
  `scheduler/backgroundServices.ts` and task registry concerns in
  `scheduler/registry.ts`.
- Store recurring cursor/state in `scheduler_tasks` through
  `PgSchedulerTaskStore`. Define a stable `task_type` and `task_key`; populate
  scope columns (`space_id`, `user_id`) where applicable.
- Do not add feature-specific scheduler state tables or product-table cursor
  columns such as `next_run_at`, `next_check_at`, `last_run_at`, or
  `last_checked_at` for recurring scheduler state.
- Keep `jobs` for executable queued work. `jobs.scheduled_at` is queue timing,
  not scheduler cursor state. Domain work-item due fields such as
  `memory_maintenance_jobs.run_after` may stay with the work item when the row
  itself is the durable unit being processed.

## Adding An Official Optional Module

Official optional modules are product feature packages that can be enabled/disabled per
space or per user. Their control-plane descriptor lives in the `plugins` module,
while runtime code for bundled official plugins lives under `plugins/official/<plugin_id>/`,
is compiled into `server/dist/official-plugins/<plugin_id>/`, and is activated by `PluginHost`.

For new operation-manifest packages, follow the
[operation manifest platform](OFFICIAL_OPTIONAL_MODULES.md#operation-manifest-platform):
manifest-derived descriptors/config-local registry, P1 invocation PluginDb,
`ctx.actions`/`ctx.lifecycle`, named host Job intents, canonical proposal schemas,
and explicit offline migration/reconcile. There are no raw HTTP/Jobs/DB host
ports. Domain SQL must enforce host Space/person
GUC predicates; caller_owned is not RLS or an automatic B11 exemption. Frontend manifest/Project slots are implemented in P2 stage 3 (stage and final whole-P2 dual review passed).
Use one browser-safe operationManifest.ts and a bundled operationViews.tsx; the
host derives entries and binds local components. New package authors must use
ESM at the package root and include this shared declaration in their server
TypeScript root (for example rootDir `..`, outDir the package artifact root,
include `../operationManifest.ts` plus server/src, and matching
plugin.json server.main `server/src/index.js`). The existing builder honors the
package tsconfig; do not copy the legacy src-only root when importing a shared
root declaration. Existing legacy configurations are not rewritten. The protocol PluginViewContext
lets plugin UI define its own structural UI port without importing app internals.

Package steps:
1. Create `plugins/official/<plugin-id>/` with an `operationManifest.ts`; the
   activated manifest derives the optional-module descriptor. `PluginHost`
   refuses a package without an operation manifest (the legacy descriptor,
   route, job, scheduler and proposal ports were removed once every package was
   an operation package).
2. Export a `RainverPlugin` whose `activate(ctx)` synchronously registers each
   declared operation through `ctx.actions` and its Jobs, schedules and proposal
   executors through `ctx.lifecycle`, then returns `{ activated: true }`.
3. Ensure the plugin package has `plugin.json` and `server/tsconfig.json`; `server/scripts/build-official-plugins.mjs` compiles it into `server/dist/official-plugins/<plugin-id>/`, and `server/src/modules/plugins/builtInPlugins.ts` loads that artifact at startup.
4. Add plugin-owned SQL files under `plugins/official/<plugin-id>/migrations/`,
   load them from the runtime plugin, and expose them through
   `RainverPlugin.migrations`; the offline installer runs them, not `activate()`.
5. Put plugin-owned frontend pages under `plugins/official/<plugin-id>/web/src/`.
   Plugin frontend source must define the host API it needs and must not import
   `apps/web/src` directly.
6. Add a frontend entry with `source: 'official_plugin'`, `pluginId: '<id>'`, `enabled: false`
   in `apps/web/src/modules/registry.ts`, and lazy-import an app-owned adapter under
   `apps/web/src/plugins/<plugin-id>/`. The adapter imports the plugin page factory
   and injects frontend host APIs. Runtime state is overlaid from backend.
7. Use `useEffectivePlugins()` hook to show/hide UI elements based on backend state.
    Every mounted reader shares one read per signed-in session, person and Space
    (mount, focus and the 30 s refresh join it; a plugin-state announcement or
    `refresh()` supersedes it), so adding a reader adds no request.
8. Add core migrations only for control-plane tables shared by all plugins; plugin-owned
    domain tables belong to installer-managed plugin migrations.
9. See `.agent/architecture/OFFICIAL_OPTIONAL_MODULES.md` and ADR 0006 for full context.

Implemented contribution points:
- Operations through `ctx.actions.register()`, reached through the action catalog; the operation core applies enablement.
- Job handlers, schedules and proposal executors through `ctx.lifecycle`; the lifecycle gates them by enablement and fans schedules out only to enabled scopes.

Deferred contribution points:
- Context providers must not contribute when disabled.
- Activity sources and memory proposal generators must preserve the proposal/sources boundary.

Private/personal modules (e.g. diary) must default to `can_contribute_context: "opt_in"`
and not contribute context unless the user has explicitly enabled it in settings. Editor-owned
plugin documents may write their own domain tables directly; extracting them into Memory,
Knowledge, Runtime Context acquisition, or FlashCards must go through proposal/sources flows.

## Ports

Use a `Protocol`/`ABC` when callers need substitution or tests need a fake. Existing examples:

| Port | File |
|---|---|
| Job worker registry | `server/src/modules/jobs` |
| Provider command/store boundary | `server/src/modules/providers` |
| Runtime adapter services | `server/src/modules/runs` and `runtimeAdapters` |
| Memory repositories/read auth | `server/src/modules/memory` |
| Runtime Context preparation and continuity | `server/src/modules/runtimeContext` |
| Policy gateway | `server/src/modules/policy` |

Do not add ports for their own sake. A facade export is enough for a single concrete service
with no substitution need. A port over a third-party package — as with `cron-parser`, whose
only import is `automations/schedule.ts` behind the unchanged `parseSchedule` /
`computeNextRunAt` / `InvalidScheduleError` facade — is how an adopted dependency stays
replaceable without every caller naming it. The ACP SDK is confined the same way: only
`runs/cliConversationProtocol.ts` imports `@agentclientprotocol/sdk`, and the rest of the
server sees `AcpRuntimeAdapter` and the controller it returns.

## Guardrails

Run these after structural module changes:

```bash
cd server
pnpm exec vitest run test/boundaries.test.ts test/importRing.test.ts
```

Add or run registry-specific tests when changing scheduler/job/space/run/proposal extension
points. Broaden to workflows/contracts when changing execution, proposal, task, or policy
behavior.
