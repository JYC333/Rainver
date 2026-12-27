# Protocol Foundation

> **Status:** current repository fact. Source of truth is
> `packages/protocol/`. This package is contracts-only; it moves no backend
> authority by itself.

## Purpose

`packages/protocol` is the shared contract package for DTOs, command
envelopes, events, internal server boundary payloads, and shared contract value
sets.

It exists so server and client consumers validate the same shapes at runtime and compile time
instead of re-deriving API payloads in multiple places.

The package declares `"sideEffects": false`, so a web bundle keeps only the
modules whose exports it uses: the sign-in boot chunk imports API helpers whose
module graph reaches the whole barrel, and without the flag every schema module
and zod stayed in it. Module top level therefore holds declarations only
(schemas, constants, functions); nothing registers into or mutates another
module's state when imported.

## Frontend Contract Boundary

`apps/web/src/types/api.ts` forwards every wire type from this package and
declares none of them itself. `packages/protocol/test/webForwarding.test.ts` fails
when a local declaration reuses a name this package exports; the forwarding form
is what passes. Its local-redeclaration allowlist is empty and remains an
explicit exception mechanism rather than a second contract surface.

What remains in `apps/web` is what belongs there: web-only screen state, form
state, UI rollups, and presentation view models. A client view model that merely
shares a name with a wire contract gets renamed, not merged. Do not bulk-move
`types/api.ts` into `packages/protocol`; that would turn the contract package
into a frontend UI type bucket and weaken its contracts-only role.

Request schemas whose fields carry `.default()` export two projections of the one
schema: `X` is `z.infer`, the parsed value the server reads with defaults
applied, and `XInput` is `z.input`, the payload a client may actually send. A
client typed against the parsed form would be required to supply the very values
the server defaults.

## What It Owns

- Conservative DTO schemas for existing API shapes.
- Command/event envelope schemas.
- Provider, credential, runtime-host, policy, proposal, runs, memory, and
  session contracts used by server modules.
- Source Provider, Source Connector, Provider–Connector Mapping, and Source
  Channel contracts. Public Source contracts expose Provider and
  Channel configuration; Connector implementation metadata is an Instance
  Admin/catalog concern.
- Common primitives and exported value sets.
- `agentAttention.ts` defines Agent work read identities, independent Run/Turn/Task
  axes, resource-linked reasons, personal reading revisions, operation locators and
  bounded current/history queries. Authenticated user-level list/item/read-state and
  snapshot routes are owned by `agentAttention`; the aggregate SSE route is owned by
  `streaming`. Shared frames carry connection-local sequence, replacement window,
  counts and exact-revision notice identities, never Turn bodies. Reading CAS and
  immutable enablement baseline persist only in the owning Agent Attention module.
  `conversationActivity.ts` defines the one meaning and order of conversation activity
  and the status read ([Conversation status](../modules/agent-attention.md#conversation-status)).
  A page and a status read are readings of the same conversations at one server moment
  (`as_of`); `namedConversations` says which ones a page speaks for.
  A descriptor locates an existing domain operation; it grants no permission and
  carries no arbitrary command URL or input body. Source commands retain their
  owning authorization and explicit Space. See [Agent Attention](../modules/agent-attention.md).
  Run roles and group member roles reuse their owning schemas; `task_run_role`
  separately retains the Project Work execution-link role. Contract source kinds
  are authored in `runOrchestration.ts` and shared with the server contract writer.
  `turnParts.ts` exports structured resource wait codes, reusing Run statuses,
  Turn workspace blocking and the Agent wait tool's scope schema.
- Shared contracts only when the shape is a server/client or internal server
  boundary, not a purely local web view model.
  Provider-specific preset taxonomies and connector UI metadata stay with the
  owning module, not in `packages/protocol`.


Field names use the public API's `snake_case` JSON convention. Types are derived from
Zod schemas, so runtime validators and TypeScript types stay together.

## What It Does Not Own

- No handlers, routes, persistence, transport, or event bus.
- No auth, policy, proposal application, memory writes, runtime execution, or
  credential release decisions.
- No product model invention beyond conservative contracts for existing
  surfaces.

Authority belongs to the route-owning service recorded in
[`SERVER_OWNERSHIP.md`](SERVER_OWNERSHIP.md), not to this
package.

## Verification

Use the package-local commands when protocol contracts change:

```bash
cd packages/protocol
pnpm run typecheck
pnpm test
pnpm run build
```
