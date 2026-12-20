# Token Usage Metering

Token metering is an append-only server authority owned by
`server/src/modules/usage/`. Run rows do not store token accounting;
`token_usage_events` is the sole accounting source. Provider prompts, completions, messages, response content,
credentials, stdout/stderr, and raw transcripts are never stored in the usage
ledger.

## Write Path

All generation, embedding, and rerank requests use the server-owned
`completeProvider*` functions or a provider-proxy lease. Their metering context
is mandatory and is validated before provider network I/O. The usage repository
is the only code that inserts `token_usage_events`.

Attribution is resolved before normalization:

- direct authenticated user calls and ambient session imports become
  owner-private events;
- Run/Agent calls snapshot the source content owner, workspace/project scope,
  visibility, disclosure level, and active grants at call time;
- active `selected_users` grants and `space_shared` disclosure-upgrade grants
  are copied to `token_usage_event` grants in the same SQL statement as the
  event insert;
- an unknown owner fails the write;
- an ownerless event is allowed only when the caller explicitly marks a
  Space-system task and the resulting visibility is `space_shared`.

Provider retries and provider fallback do not create events for failed
attempts. A successful provider response creates one event with an idempotency
key. Managed provider invocations record each observable call; provider-proxy
leases record bounded usage metadata from compatible upstream responses without
persisting request or response bodies. Ambient session imports
(`importedSessions/service.ts`) write `source_type = ambient_host_history`
events marked `provider_reported`, keyed `ambient:<session id>:<usage
fingerprint>` so re-syncing a session does not count it twice. The
`cli_history_import` source type is declared but has no writer.

## Read Path

Usage checks, summaries, budget decisions, thresholds, routing history, and
monitoring read `token_usage_events` through the usage repository. Run- or attempt-level rows are lifecycle records only; do not add
token accounting fields to them, read accounting from `output_json`, or issue
feature-local queries against a snapshot. A new run-scoped projection
belongs in `PgUsageRepository` so normalization, null handling, and ledger
semantics stay centralized.

Every active member can open `/usage` from the Usage card in personal Settings.
It intentionally stays off the primary rail. The default view is `Mine`;
`Shared in space` includes only visible `space_shared` events; `All visible`
combines owned, shared, and selected-user-granted events.

The page opens on **Subscription quotas**; **Recorded consumption** contains
the ledger dashboard and its default `Mine` view described above. Subscription
quotas are an independent Host read projection, not Token accounting: a vendor
account's limits may include work outside Rainver. Command Center's CLI links
open `/usage?tab=quotas&pool=…`; unmeasured/older connections instead identify
the Host/runtime/installation until their identity is learned. Same-account
connections share a card only within the viewer's existing Host quota access.
Unknown identities are not merged, expired measured windows do not become zero,
and connection errors are distinct from a measured account window. See
[Credentials](../.agent/modules/credentials.md) for identity and refresh rules.

The repository applies the canonical `token_usage_event` SQL predicate before
token or cost aggregation. Workspace/Project scope is evaluated independently
from visibility. Owners always receive full access. Non-owner `summary` access
contributes only to a `Shared summary` aggregate; raw event, session, dimension,
and budget-subject drilldowns require effective `full` access. Provider, model,
subject, session, accuracy, channel, and custom-dimension filters also exclude
summary-only rows so filters cannot be used to infer hidden dimensions.

Space owner/admin roles do not independently bypass event reads. The canonical
creation-time Space oversight mode is the sole read-only exception: eligible
owner/admin members receive the configured `summary` or `full` disclosure for
otherwise-hidden events in that same Space. Instance administrators have no
cross-Space detail mode. The separate `/usage/operations/totals` endpoint
returns only de-identified totals across the requested time range.

## Pricing, Imports, And Budgets

Managed chat calls copy pi-ai's catalog-derived USD total into
`estimated_cost_usd`. The adjacent `cost_accuracy` column records whether pi-ai
actually matched the requested model to a rate: `catalog` retains the amount,
including a genuine zero, while `unknown` stores a null amount. This fact comes
from the adapter's catalog lookup and is never inferred from whether the number
is positive. `cost_details_json` retains the rounded input, output, cache-read,
cache-write, and total amounts plus `source=pi_ai_catalog`; it carries no second
accuracy field. `usage_accuracy` continues to describe provider token evidence,
not the locally calculated cost. Catalog-less custom models, CLI usage,
embeddings, and reranking intentionally remain uncosted.
There is no local pricing-rule table or second calculation path. Token counts
remain immutable accounting facts. Anthropic's
`cache_creation_1h_input_tokens` is persisted as a priced subset of
`cache_creation_input_tokens`; it is exposed in event and aggregate DTOs but is
not added again when deriving total tokens. The dashboard's budget preview is read-only
projection; usage recording remains fail-closed for managed provider calls.
Routing and budget SQL aggregate `estimated_cost_usd` with `sum()` and drop the
known/unknown distinction. Usage recording stores the provenance. There is no
funding-aware routing.

Past CLI work reaches the ledger through ambient session import from an
execution host. Uploaded archives, server-path imports, scanner manifests,
generic/manual event imports, and cross-instance bundle ingestion are reserved
by protocol and schema and have no product endpoint. Aggregations query the
append-only ledger directly. There is no persisted daily or monthly rollup
table.

Recorded consumption opens with `GET /api/v1/usage/dashboard`. It resolves the
authenticated identity and the date range once for all panels. The response
contains `summary`, daily `timeseries`, `dimensions`, `subjects`, `sessions`, up
to 25 recent `events`, and an eight-subject, 30-day `budget_preview`. An optional
`custom_dimension_key` adds a 50-group `dimension_summary`. Sessions and subjects
each return up to 100 rows; group pagination uses the existing summary endpoint.
Panels grouped by the same key share their first-page aggregation. The event
preview reads its rows directly, and session and budget totals include matching
groups beyond the displayed rows.

Current user-facing routes also include summary, timeseries, event, dimension,
subject, session, and budget-preview; historical usage arrives through ambient
session import, not an import endpoint.
Instance operations have only the de-identified totals route.

## Database Schema

Schema authoring lives in `server/src/db/schema/usage.ts`. A change is appended
to `server/migrations/` with `pnpm run schema:generate -- --name <name>` from
`server/`; the usage tables are in `0000_baseline.sql`.

A person's trial of a model service, from an Agent's settings or before creating
one, is metered to that person (`meter_subject_type = user`, `task = runtime_trial`). Its row names no
Agent, Run, conversation or Project, so only that person's own usage shows it. A
trial on a Host's own account is not metered.

CLI subscription cards show the full authenticated login email and available
organization/workspace name in Command Center and Usage. This display metadata
is independent of quota grouping and uses the existing Host-owner/server-admin
read permissions. Claude, Codex and Antigravity provide it; OpenCode has no
independent subscription quota probe. Older Host caches fall back to the account
handle until the Host is updated and quota refreshed.
