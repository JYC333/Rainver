# Server Foundation

> **Status:** current repository fact. Source of truth is `server/`.
> Current ownership is recorded in
> [`SERVER_OWNERSHIP.md`](SERVER_OWNERSHIP.md).

## Role

`server` is the client-facing API service and backend module host.

It has two distinct parts:

- `server`: the Compose/API service name.
- `gateway`: the module that owns routing and request context. Do not add a second entry layer.

Unknown `/api/v1/*` traffic hits the local catch-all and returns
`404 { "detail": "Route not found" }`.

During shutdown, the streaming module stops Agent Attention and Run Turn
polling before Fastify drains HTTP. The entrypoint then closes the PostgreSQL
pools before exiting.

## Source Layout

```text
server/src/
  index.ts
  server.ts
  config.ts
  db/
  gateway/
  modules/
```

Modules use the convention documented in
[`SERVER_MODULE_CONVENTION.md`](SERVER_MODULE_CONVENTION.md).
`server.ts` stays composition-only; route ownership belongs in modules and the
route registry.

## Boundaries

- Server owns native session-cookie identity resolution, Google OAuth
  login/callback/config, the canonical feature-gated API-key endpoints, spaces,
  runs, artifacts, frontend-support read models, streaming, and product
  routes. The schema has no `api_keys` table; API-key routes return the
  feature-gated response.
- Server migrations own schema migration through explicit ops commands.
- In bundled compose modes, server uses the Postgres owner/app role from
  `POSTGRES_*`; there is no separate per-table app-role provisioning path.
- Credential release stays inside provider channels; no CLI credential is
  brokered (a CLI's login lives with its copy on an execution host, ADR 0016).
- Deferred feature surfaces fail closed explicitly, generally with 501.

## Database Foundation

Server database access is centralized under `server/src/db/`:

- `pool.ts` owns `pg` pool construction from `SERVER_DATABASE_URL`;
- `tx.ts` provides the shared transaction helper for server-owned write flows;
- `migrator.ts` and `migrateCli.ts` provide a manual migration runner over
  Drizzle-authored schema under `server/src/db/schema/` and generated SQL
  artifacts under `server/migrations/*.sql`.

The migration runner is the generated-SQL applier and remains an explicit ops
command, not a startup hook.

`server/migrations/` is the append-only migration chain: the frozen
`0000_baseline.sql` plus one numbered file per schema change. That baseline
starts the 2026-10-15 access, reading and execution integrity schema epoch
(B59, [ADR 0025](../decisions/0025-unpublished-migration-squash.md#historical-schema-epochs)):
a pre-epoch database has no upgrade path and must be recreated from it, while
everything after it is append-only. Ordinary schema
changes start in `server/src/db/schema/`, run through
`pnpm run schema:generate -- --name <name>`, and are then applied by the
server migration runner.

## Configuration

Configuration is environment-based and parsed in `server/src/config.ts`.
When adding a new configuration surface, update:

- `server/src/config.ts`;
- `ops/env/.env*.example`;
- `ops/compose/docker-compose.{dev,test,prod}.yml` when the service needs it;
- `ops/scripts/lib/local-compose.sh` when compose env generation changes;
- [`SERVER_OWNERSHIP.md`](SERVER_OWNERSHIP.md).
## Authentication composition

Authentication is composed once in `routeRegistry.ts` as an `AuthRuntime`.
The `auth` module exposes explicit Rainver facade routes and delegates identity,
password, OAuth state, verification and sessions to Better Auth through the
typed custom PostgreSQL adapter. No catch-all Better Auth handler or runtime
Drizzle query adapter is mounted. Registration provisioning remains a Rainver
transaction because Better Auth identity creation and Space membership have
different authorities.
