# Module: Sources

## Status

Implemented for built-in RSS, Atom, watched web page, arXiv, OpenAlex,
Semantic Scholar, credentialed Brave Web Search and Agent-assisted search
(`agent_native_search`) providers
(with HTML-first extraction), manual URL, candidate evidence,
reader, structured reader document extraction, and project_folder/project
routing flows.
Source Recipe plan/create/dry-run/activate routes, proposal activation,
scan-worker materialization, `source_runs` read model, and declarative-pipeline
bridge into `source_recipe_versions` are wired backend-side. Custom Source
proposal payloads/appliers and the Space/Instance Settings surfaces are wired.
Sources list/detail pages do not author Sources; they open the Following setup.
On **Source settings** (`/sources`), a failed main list load shows an inline
error with **Retry**. Network errors, invalid JSON, and HTTP 5xx responses when
loading recommendations show a separate error with **Retry** while the monitor
list remains available. If **Sources you follow** fails to load, it shows an
inline error and can be retried with the page's **Refresh** action.
The Sources list header offers **Follow a topic**. The list repeats this action
in its empty state when it loads successfully with no monitors.
Custom Source repair/rollback are backend-only; credentialed sources have only
the `/sources/access` credential-creation page. Rate limiting,
artifact retention, and an observability read model exist. There is no
browser or Python handler evaluation. Legacy handler Artifact retention protects
the newest superseded version for each connection. For older versions, the
database transaction records the file generation on the audit version while
detaching and deleting its Artifact row. The scheduler uses separate bounded
batches for existing intents and newly eligible Artifacts. It retries unattempted
intents first, then those whose last failure is oldest, and retires intents whose
file is absent, replaced, or referenced again. Filesystem failures stay pending
and trigger the existing scheduler alert. The linked server log reports failed
and completed counts without file paths. The scheduler also logs a count when
it finalizes a cleanup without unlinking a file. A backup restored onto a different file generation may
require manual review of leftover files.


Goal orchestration is implemented in `sources/goals/`, with topic setup in
`SourceGoalPage.tsx` (`topics/TopicCreate.tsx`), goal management, the
adjustment conversation and Channel topics (every scheduled Channel collection runs through the one
collection scheduler, `source_goal_tick`). See [Source Goals](../architecture/SOURCE_GOALS.md) for authority,
API, runtime, repair, coverage and remaining deployment acceptance boundaries.

See [Source material processing](../architecture/SOURCE_MATERIAL_PROCESSING.md) for
the unified query/saved-link submission, content writer, recovery and Source-owner
text-storage decision.

## Purpose

Sources is the canonical boundary for raw source material before it becomes
durable product knowledge, memory, tasks, or project state. It captures,
normalizes, extracts, snapshots, and links candidate material while preserving
proposal gates for durable writes.

Direct Source, Source Recipe, Custom Source, manual URL, and standalone
Evidence creation use the shared creation-context resolver. The source chain
stores `project_id`: Connections created inside a Project are shared and
Project-scoped; context-free Sources are private in Personal Space. Items,
Snapshots, Evidence, Reader annotations, and their grants inherit the parent
Source/Document context rather than choosing a new default.

The frontend module id is `sources`, the route is `/sources`, and API paths use
`/api/v1/sources/*`. Sources owns the user-facing Source configuration
(external origins) and their Monitors (provider searches, feed subscriptions,
and page rules), backed internally by Connections and Source Channels. It owns scan schedules, screening rules,
recommendation/subscription state, and delivery permissions; it does not own
the reading experience. Reading
Sources-derived content (item streams, item full-text plus annotations, digests,
screened items) lives in the separate Library module (`/library`):
`apps/web/src/modules/library/LibraryItemReaderPage.tsx` is the single-item
reader, gaining prev/next across a day's briefing items when reached from
`/library/digests/:connectionId/:date`, and falling back to a standalone
`/library/items/:itemId` route with no day context. The shared
annotation/inspector/selection-toolbar capability components live under
`apps/web/src/components/reader/` so Library does not import UI from
`modules/sources`. Sources supplies a permission- and consent-aware document
resolver to the independent Reader backend; it does not own Reader routes or
annotation persistence.

The Web personal Assistant shares the Library item and extracted evidence
list and detail readers with the browser. Each uses the existing Source
repository ACL and filter rules. Model release additionally checks the
canonical item, evidence and connection lineage, including ontology objects
that supplied records. Internal normalization also follows the original
Artifact, Activity or Run event through its current full-content gate and
Source lineage. Only delivered rows contribute egress pointers and read
logs. The Assistant also shares the browser's public provider setup catalog,
with one pointer per returned provider. Provider entries describe available
setup options and confer no access to Source connections.

Project Sources is likewise an acquisition/control-plane surface: it binds
Sources, displays health, runs scans/backfills, and synchronizes the Project
Corpus. Article-level triage/read review and WHY/HOW/WHAT cards live in the
Project Research Area Reading List, not on the Project Sources page.

The normal Sources frontend should not render source item feeds, extracted
evidence feeds, or run-history tables. It may show scan/configuration status
needed to manage subscriptions; detailed run rows remain backend audit/state
for jobs, rules, and troubleshooting.
When a Source management action receives 403/404, the UI drops the previous
Source state and rereads the currently authorized list. A successful read can
restore a Source whose management permission alone was denied. A read denied
with 401/403/404 also clears prior state; an ordinary refresh network failure
keeps the last readable snapshot for retry.
A Sources list refusal invalidates pending local action results. A late success
in the same session requests fresh data under the current access rules.
Source management pages reset for the current user and Space, and the detail
page also resets for its Source, so earlier reads cannot repopulate a different
scope.

## Owns

- Source Provider, Connector, and Provider–Connector catalog mapping. Connector
  implementations are system-published; Instance Admin only controls status
  and priority.
- Space-scoped `SourceConnection` configuration, consent, policy, trust, and
  transport/handler provenance. Connection does not own query or scheduling.
- User-facing Sources and their Monitors. A Monitor is backed by a
  `SourceChannel` query, endpoint, fingerprint, schedule, and subscription.
  Channel is an internal execution boundary, not a required user-facing term.
  Scheduler cursor/watermark/
  conditional-fetch state is stored in the Channel's archived `source_channel_scan`
  scan-state row (`scheduler_tasks.metadata_json`; no due time). Collection timing
  is the Channel topic's `source_goal_tick` ([Channel topics](../architecture/SOURCE_GOALS.md#channel-topics-one-collection-scheduler)).
  Only ordinary scans for connectors that support validators send them. A fresh
  response replaces both validators, including clearing ones no longer supplied.
- `SourceChannelItemLink`, which preserves every channel hit for a globally
  deduplicated `SourceItem`.
- `SourceItem` candidate records.
- Space-shared objective item annotations: domain, depth, genre, topic
  candidates, summary, plus annotation-v2 normalized stance target/polarity.
  Stance describes the item's conclusion, never a reader's view or relevance.
- `ExtractionJob` scan, extraction, snapshot, manual URL, and normalization
  jobs.
- `SourceSnapshot` records backed by artifacts.
- `ExtractedEvidence` candidate citable evidence.
- `EvidenceLink` relevance and context-selection links.
- The producer side of the Projects routing hook. Project-owned
  `ProjectSourceBinding` and `ProjectSourceItemLink` rows are managed by the
  Projects module; Sources only hands newly materialized items/evidence to the
  hook.
- Sources reader annotations and comments.
  The Project Sources summary loads evidence, recommendations, and annotations
  independently and offers a retry for each failed read.
  Its recommendation query uses `exclude_not_relevant=true` to filter before pagination.
- The source recommendation/subscription state machine. Serendipity discovery
  creates only `pending` recommendations for active space-shared channels;
  `GET /api/v1/sources/recommendations` and the Sources page let the reader
  explicitly Follow, Dismiss, or Mute them. Pending is never treated as a
  subscription. `GET /api/v1/sources/followed` lists other members' channels
  the person follows or has left, and
  `POST /api/v1/sources/channels/:channelId/subscription` leaves (`muted`) or
  follows again (`subscribed`); every transition opens or closes a
  `source_channel_subscription_windows` period, which historical reading
  eligibility reads (`modules/library.md`). A personal item is unique per
  owner: extraction, custom-source and external-discovery materialization
  reuse only the writer's own personal copy of a URL (or the Project's copy),
  never another member's. An explicit Information Digest "Never this direction again"
  block may dismiss only still-pending system recommendations linked to that
  blocked domain; it never changes an accepted subscription.
- Materialization of bounded external-discovery samples as owner-private,
  metadata-only `SourceItem` rows, followed by the ordinary annotation job.
  Information Digest owns the probe budget and standby pool, not this Sources
  normalization boundary.
- Per-user source item read state (`source_item_user_states`), used by Library
  and the reader.
- Custom Source handler versions, handler runs, backend create/test/activate
  flow, and scan-job scheduling.
- Source Recipe versions, deterministic planning, dry-run preview,
  activation/proposal flow, and recipe scan-job integration.

## Does Not Own

- Knowledge `Source` as curated wiki evidence.
- Memory writes.
- Wiki writes.
- Task writes.
- A second Project-specific source model; Project-scoped Sources use the same
  canonical Source tables and `project_id`.
- Runtime adapter marketplace.
- Capability marketplace.
- General plugin marketplace.
- Credential storage.
- Project Research notebooks, paper cards, checklist items, or their proposal
  appliers. Sources only invokes the Research Area card materializer after a
  successful project-bound deep-analysis run.

## Current Implementation

### History import / backfill

The four public planning/control operations are core-owned:
`source.backfill.preview` is a metadata query; `source.backfill.create_plan`,
`source.backfill.pause` and `source.backfill.resume` are user-only commands.
Their existing POST URLs are thin adapters to the same registrations as the
query/action gateway. Commands require an explicit `Idempotency-Key` header.
The create body still requires its separate domain `idempotency_key`, used by
Research/monitoring orchestration too; transport replay does not replace it.
Responses use the core outcome envelope with a small plan receipt; the typed
browser create helper rereads the authorized plan detail after success.

All paths reload current Source manage/read authority, including receipt replay.
Project-linked writes pin the active Project and revalidate writer access before
binding/operation, channel/connection and plan locks. References must resolve in
the current Space and channel, with matching Project scope. Domain-key reuse
cannot change the scope authorized for a new command. Plan, segments, operation
link, mandatory policy audit and transport receipt commit or roll back together.
Preview writes no business rows or command receipt. These operations perform no
network work, approve no plan and add no Agent grant. `propose_start`, its
existing Agent preauthorized grant path and the canonical start applier remain
separate, unmigrated capabilities; consent, provider egress and execution quotas
are unchanged.

Sources owns durable `source_backfill_plans`, ordered segments, and quota
buckets. Preview is deterministic and non-durable; creating a plan is
idempotent per space. Starting a plan is proposal-gated, and segment execution
reuses ordinary `extraction_jobs`, so existing item/evidence dedupe and the
Projects routing hook remain the only materialization path. Quota exhaustion
pauses a plan until `next_eligible_at`; the Sources scheduler reconciles
completed extraction jobs and resumes eligible plans, one plan at a time: a
plan whose reconcile fails is moved to the back of the `updated_at` order and
the rest of the pass continues, then the pass reports the failure.
Project-initiated plans
may link to a ProjectOperation for product-level progress.

The item budget is reserved page by page. A Project Research operation owns one
total shared by its sibling monitor plans; a standalone plan owns its own.
Every plan mutation (dispatch, reconcile, start, retry, continuation) takes the
operation row first, then segment rows, then the plan row, so a reconcile and
a page continuation finishing together never deadlock.
Under the operation (or plan) lock, used budget is every segment's imported
items, including the pages a still-running segment has read
(`window.consumed_items`), and each other running segment reserves its current
page. Dispatch sizes a segment from what is left, and the extraction worker
reserves each continuation page the same way, inside one transaction, before
queuing it. A page the shared budget no longer covers is not fetched: the
segment stops partial at that page, and a continuation resumes from it.
Concurrent segments therefore never import more than the operation's
`max_items`.

History-import fetches retry a transient network failure or upstream 5xx once
inside the same extraction job, with the connector's normal request preparation
and arXiv politeness interval applied to each attempt. Permanent 4xx responses
are not retried. If both attempts fail, the job and segment retain safe
structured diagnostics (provider, upstream status, failure kind, transport
error name/code, elapsed and deadline milliseconds, attempt count, page sizes
attempted, and retryability; never query text, endpoint URLs, response bodies,
or credentials) for the owning operation.

Failures are classified as `upstream_http`, `timeout`, or `network`, and those
are three different operator actions — ask for less, wait longer, or check
connectivity. Collapsing timeouts into `network` (with a null status) once cost
a real investigation: a provider that answered 5xx after ~30s was recorded as
unreachable.

The per-request deadline scales with the page requested
(`backfillFetchTimeoutMs`): a flat budget is simultaneously generous for a
10-row page and too tight for a 100-row page of a broad boolean query, where a
provider legitimately needs tens of seconds.

**Page-size narrowing.** When a provider times out or returns 5xx, the page is
re-requested down a quartering ladder (100 -> 25 -> 10, floor 10) before the
segment is failed. A provider that cannot assemble 100 rows of a broad query
often serves 25 without complaint, and failing outright discards one source's
entire contribution — after which Research reports a confident "no relevant
material" over a corpus missing half its inputs. Narrowing applies only to
connectors declaring `supports_page_size_narrowing` (offset is counted in
items: arXiv, Semantic Scholar); a page-numbered API such as OpenAlex cannot
express "same position, fewer rows", so narrowing it would skip results. A
width that succeeds is carried into subsequent pages rather than re-testing the
full width each time. For the same reason, the last page of a budget is
shrunk to the remaining items only for item-offset connectors; a page-numbered
API keeps its width and only the first remaining items of that page are kept.

Backfill offsets are **item-based**, taken from `window.offset` /
`consumed_items`. Deriving the offset as page index times a fixed width skipped
results on any page narrower than that width — the normal case on a budget's
last page, and the permanent case after narrowing.

A retryable failure that survives the ladder moves the segment back to
`pending`, pauses the plan until `next_eligible_at`, and retries after
1 minute, 5 minutes, 30 minutes, 2 hours, 6 hours, then at most once per day.
This provider-friendly repair cadence is not a failed Research operation.
Permanent failures remain terminal and use the separate operation Retry action.

For the Academic Research initial literature intake, an arXiv date window is a logical segment,
not one API page. The extraction worker pages at up to 100 items (less after
narrowing, or when the remaining budget is smaller), persists the item offset
and cumulative segment count, and marks a segment exhausted only
after a short page. Reaching the operation's `max_items` budget is recorded as
`partial` and requires the user to explicitly raise the item limit in Project
Settings before resuming; recovery actions never allocate a default budget. It
is never reported as an exhausted historical range. Each request records the selected
`submittedDate` or `lastUpdatedDate` field, while arXiv id/DOI dedupe remains
in the normal item materialization path. For Project Research, the item cap is
owned by `project_operations.progress_json.history.max_items`; linked Source
plans do not mirror it in `strategy_json`. Standalone Source plans retain their
plan-level budget, and the execution cursor applies the remaining budget as
each segment starts.

Backfill strategy JSON explicitly carries `history_mode`: `bounded_range` keeps
the generic source default (including its bounded fallback when callers omit
dates), while `all_available` is supported only by arXiv and is resolved to the
connector safety floor `1991-01-01T00:00:00Z` through a frozen `to` timestamp.
The mode is part of the query fingerprint and is never inferred from missing
dates, so an ordinary source backfill cannot accidentally become a full-history
import. Historical research operations use the same bounded plan shape for
earlier ranges and store coverage on the workflow for overlap checks.

For generic Source history imports, starting a plan is proposal-gated:
`source_backfill_start` -> `ProposalApplyService` -> internal
`source.backfill.start`. Project Research is an explicit user action: the
initial-intake or historical-extension request records the user's scope and
starts its linked plans directly through the Project Research orchestrator.
Agents and generic Source routes cannot use that path.

Built-in source connections are seeded for RSS, Atom, web page, and arXiv
connectors. The extraction worker scans feeds and pages, creates candidate
items, queues follow-up extraction or snapshot jobs, writes artifacts for
captured content, and creates candidate evidence where appropriate.

### Research providers and monitors

Academic Sources is a UX grouping over normal `source_channels`, not a
database boundary. The global Sources page presents each provider origin as a
Source and each independent query/category rule as a Monitor; the Channel term
remains an implementation detail.
The provider catalog is exposed through `GET /api/v1/sources/providers`.
Academic search providers are `arxiv`, `openalex`, and `semantic_scholar`;
`web_search` is a credentialed, untrusted web tier. The arXiv entry includes
the provider-owned setup schema and category taxonomy. API clients can create a manual monitor through
`/api/v1/sources/channels`; the server resolves the active provider mapping,
compiles the request through the research provider compiler, and creates a
one-to-one `source_search_specs` snapshot. Adaptive Project Research creates
monitors only by materializing a selected query attempt. Credentials and policy
remain on the Connection; immutable executable query state belongs to the
Search Spec, while schedule, watermark, and project bindings remain
Channel-owned.

OpenAlex and Semantic Scholar use JSON connector handlers with provider-native
cursor/offset state and normalize DOI, arXiv id, native id, authors, venue,
publication date, citation/reference counts, and abstract into the same source
item metadata contract. `paperMaterializer` recognizes that provider-neutral
contract and deduplicates `academic_papers` by DOI, arXiv id, OpenAlex id, or
Semantic Scholar id. Academic provider identifiers are persisted in trimmed
lowercase canonical form, with schema enforcement so case variants share one
paper identity and empty/whitespace variants are rejected. Project routing
contains best-effort academic materialization in a transaction savepoint before
continuing link and Corpus reconciliation. Brave results remain external URL items and their
Connection is created with `trust_level=untrusted`; screening instructions
require independent or scholarly corroboration before high confidence.

`POST /api/v1/research/query-strategies/evaluate` and
`POST /api/v1/research/query-strategies/{id}/providers/{providerKey}/retry`
are keyed person commands that answer `202` with a content-free `data` receipt
(`job_id`, nullable `run_id`, `strategy_id`, `queued`/`running`/`succeeded`);
provider I/O runs afterwards in a one-attempt Job.
`GET /api/v1/research/query-evaluations/{jobId}` returns that Job's current
status to its requesting person only and releases the typed strategy result
only for a succeeded Job, after rechecking current context, Project and Source
authority. The Job records at most four attempts per provider per round
(round 0 is the evaluation, each manual retry adds one round; every path shares
`MAX_RESEARCH_QUERY_ATTEMPTS`, a cap on attempt records rather than provider
requests, since the chosen query gets one more check with a target of 100
results). Brave caps the check at 20 and backfills with the selected query's
saved count of 15. Only a succeeded Job persists the semantic intent, exact compiled
query, preview observation, decision, and selected attempt in the normalized
research-query tables. Any preview error or failed additional preview check fails
the round once every provider's evaluation has settled (other providers keep
sending meanwhile) and commits none of its attempts or selection, so a failed
retry keeps the plan's earlier committed selection. A persisted `unavailable`
plan comes from an acquisition-pipeline or monitoring evaluation that completed
with other providers possibly selected; those paths also fetch a timeout, 5xx
or 429 preview or additional preview check once more. Materialization uses only
persisted selections: 409 unless the strategy is `selected` or `materialized`,
then 422 for any requested provider without one. The pipeline requests its
defaults (arXiv and OpenAlex) and so fails its activate stage if either lacks a
selection; an approved monitoring replacement requests only its selected plans.
Retry applies only to an
`unavailable` or `selected` plan of an unmaterialized strategy. Once a person's
retry of that strategy and provider has succeeded for the context version, a
fresh key is refused with 409 rather than resent; the original key replays its
receipt. Admission, replay and replacement rules are owned by
[PROJECT_RESEARCH_CALLS](../architecture/PROJECT_RESEARCH_CALLS.md#query-evaluation-job-owner).
Web search additionally
requires the Space external-egress switch and a managed Source credential.
Confirming a strategy through
`POST /api/v1/research/query-strategies/{id}/materialize` atomically creates Search
Specs, ordinary Channels, and Project bindings; only subsequent Sources scans
and materialization may populate corpus. Preview, initial backfill, and
recurring scans execute the same selected compiled query snapshot.
The arXiv setup schema supports topic search, category streams, and all-paper
streams. Category streams compile to `cat:<category>` or an OR expression and
use `submittedDate` descending by default, so daily scans behave like a new-
papers monitor with normal Source dedupe. Use one Source with multiple Monitors
when they share the same origin; create separate Sources only when the
external origin or governance boundary differs. No source-preset create or
preview API remains.

For an automatic research monitor, a successful scan stores the selected
monitoring timestamp together with ETag/Last-Modified values. The next daily
scan asks for a 48-hour overlap through now, starts at page zero, and relies on
the same source-item/arXiv-id/DOI dedupe. Historical backfill jobs do not
advance the live monitoring cursor.
`scheduler_tasks.next_run_at` is only execution timing.
`metadata_json.cursor.last_published_at` is the publication watermark, and
`cursor.overlap_hours` defines the connector overlap. Activating a monitor
schedules the next configured cadence boundary rather than scanning
immediately. arXiv, OpenAlex, and Semantic Scholar push the derived lower bound
into their provider request where supported, while Project Research applies the
same publication-window boundary after materialization so provider ordering or
page-size differences cannot create false incremental runs.

arXiv-specific parsing lives in `connectors/arxiv.ts` (query URL building, Atom
response parsing, and id/URL normalization for abs/pdf/html URLs, `arXiv:`
prefixes, versioned ids, and slash ids), deliberately outside the generic
feed parser. `connectors/arxivThrottle.ts` is a best-effort process-local polite throttle
(default 3s minimum interval, injectable clock/sleep for tests) that wraps
only arXiv network calls.

The Channel scan handler for the `arxiv`–`arxiv_api` mapping parses the Atom response into
paper records and upserts `feed_entry` items with the base arXiv id (no
version) as `source_external_id`, the canonical abs URL as
`canonical_uri`/`source_uri`, comma-joined authors, the abstract as excerpt,
and arXiv metadata (id/version/authors/categories/primary category/doi/
journal ref/comment/abs/html/pdf URLs) in `metadata_json`. Each scan fetches
the configured `max_results` and relies on item dedupe; incremental query
rewriting is not implemented.

Text extraction and snapshot jobs detect arXiv abs/pdf/html source URLs and
resolve content HTML-first: try `arxiv.org/html/<baseId>` (succeeds only when
structured reader extraction yields non-empty plain text), fall back to
`arxiv.org/pdf/<baseId>` (raw PDF artifact; its text only
[on request](#pdf-text-on-request)), then the original URL if distinct. A saved
`/pdf/` address fetches that PDF first. An address naming a version (`v2`) only
yields that version: its HTML and PDF fallbacks carry it, a `/pdf/…v2` address has
no fallback, and an answer whose final address is not that same paper and version, another
version or an address that names none, fails the fetch. Snapshots store
the raw content actually used. Created snapshots/reader artifacts record
`content_source_format`, `content_source_url`, `arxiv_id`, `arxiv_version` and
`fallback_from`/`fallback_reason` when PDF fallback occurred. Non-arXiv URLs
fetch once.

Project binding happens through the Project Sources surface and
`project_source_bindings`; creating a monitor outside a project does not bind it
implicitly. Templates reuse the same provider and monitor models. Graph
presentation is derived from active binding profile descriptors: for example,
the academic profile advertises the core `academic_citation_v1` lens, while the
generic-document profile does not advertise a specialized lens. A Project's
stored Template key is provenance and is never consulted for this decision.
Source health is exposed as read models instead of raw run tables:
`/sources/source-health` reports source-level health for visible connections.
Project binding health is Project-owned at
`/projects/{projectId}/sources/health`. Success, failure and error history for
each binding comes from its own channel.

In **Project settings**, **Information monitoring and sources** opens
`/projects/:projectId/sources?tab=settings`. Expand **Manage linked sources**
to see the **Needs attention** count and **Source bindings**. Each binding shows
its health status, last success and next run when available. **Latest scan error**
appears for an attention or failing binding with a recorded scan error. The
panel loads health with the other settings and shows **Loading** beside
**Source bindings** during a full panel load. If that read fails, a toast reports
the error and an inline alert says the displayed settings may be out of date.
**Try again** runs a full panel load if the Project data or the item page for
the current filters and offset is not ready. When both are ready, it rereads
only the source configuration.

Project Research screening readiness is coordinated through the Sources-owned
`SourcePostProcessingRecoveryService`. It checks classification coverage,
replays only the scoped source items when ingestion advanced without a
processing run, and returns a typed ready/waiting/failed result to the Project
Research orchestrator. The orchestrator owns only operation/workflow state;
it does not issue Source recovery SQL or enqueue Source processing jobs.
Server-managed Source post-processing runs carry the typed managed-execution
policy in their immutable run contract and use fail-fast handling. A CLI or
provider failure therefore remains a Source/Research operation failure that
can be retried, rather than becoming a generic runtime supervisor review.

Scheduled source connections use frequency-specific rules rather than a raw
"next run" picker. Hourly schedules choose a minute, daily schedules choose
hour/minute, and weekly schedules choose weekday/hour/minute. The API
stores the normalized UTC rule in `source_channels.schedule_rule_json` and
returns it as `schedule_rule_json` alongside the computed `next_check_at`.
A rule may instead carry any `ScheduleSpec` with an upcoming slot
(`{frequency, schedule}`; `sourceScheduleRuleFromSpec`): any gap between slots
(every 17 minutes as well as weekly), a start or end, or one collection at a
later time (`once`, unlike a scan now). After its last slot nothing is due
(`computeNextRunAtFromScheduleRule` null; the channel stays active), also after a
scan now or a resume; a stored rule is read as stored (`parseSourceScheduleRule`,
never re-validated as a request), so a passed one-time or ended rule never falls
back to its label's interval. What bounds a scan is checked when it runs (one pending scan
per channel, the provider's request quota windows), `frequency` is the
nearest scan label (`fetch_frequency` must equal it), and its slots come from
the shared schedule engine in the rule's own time zone. Agents set it through
schedule control (`source_channel`, [Automations](automations.md#schedule-control-coverage)).
When a scheduled slot is admitted, the Channel topic's next run is computed from
the rule (missed slots collapse into one); scan completion records only scan
state, never a due time. A slot is admitted only after the owner's authority is
re-verified as for a manual scan of the topic; a refused slot queues nothing and
records why on the tick. Setting the Channel's status to active resumes a topic
the migration held paused; other edits keep it paused
([Channel topics](../architecture/SOURCE_GOALS.md#channel-topics-one-collection-scheduler)). The scheduler task owns only runtime state
(`next_run_at`, `last_run_at`, status, and operational metadata), not the
user-facing recurring rule. Source Detail and the Sources list display
the channel's rule when it has one (`schedule_rule.schedule`, in the reader's
language), else `fetch_frequency`, read-only. Standalone manual monitors run through explicit Scan actions.
For a monitor managed by a Source Goal, the Goal owns collection and controls.

Capture policy behavior:

- `reference_only`: save the item record, source metadata, scan timestamps, and
  any feed/API excerpt; do not fetch the original page/document.
- `extract_text`: queue `extract_text` follow-up jobs after scans and store a
  reader document/plain text when extraction succeeds.
- `archive_original`: queue `snapshot` follow-up jobs, persist the original
  HTML/PDF snapshot, and derive reader text from an archived page. For either
  setting a PDF keeps its original without [text](#pdf-text-on-request).

Custom Source backend support is implemented for draft connection creation,
explicit declarative pipeline creation, fixture testing, inside-envelope activation,
manual and scheduled scan queueing, handler-run history, and trusted endpoint
fetching into the handler input. Retained `typescript_node` Level 3 versions
are readable but execution is permanently blocked (`handler_language_removed`);
the old generator, code-artifact writer and runner have been removed. Handler
creation requires explicit `generation_mode: "pipeline"`; old-code repair returns
409 before generating or mutating anything. No setting, historical approval or
rollback restores code execution. `declarative_pipeline_v1` handler versions stay
readable and executable. An operator can explicitly bridge one
into a new paused Level 2 recipe source and draft `source_recipe_versions`
row. New normal source creation uses Source Recipes, not pipeline-as-handler
rows.

Level 2 Source Recipe support is implemented for recipe-first source creation.
`source_connections.handler_kind = 'recipe'` rows point at
`source_recipe_versions` through `active_recipe_version_id`. The deterministic
planner can classify RSS, Atom, web-list, and web-page inputs, produce a fixed
recipe shape plus sample preview, create a paused recipe connection with a
draft version, dry-run the recipe without writing Sources output, and activate
it directly when the policy envelope stays inside approved bounds. Permission
deltas create a `source_recipe_activation` proposal; accepting the proposal
activates the recipe version through the proposal applier, and rejecting it
releases the version back to draft. Manual and scheduled recipe scans enqueue
Sources extraction jobs and materialize validated recipe output through the
shared Sources materializer. Source Detail shows origin and monitor status and
offers pause/resume and scan for standalone monitors, with editing routed to
Following setup. For Goal-managed monitors those actions are disabled here and
the owner control links to the Goal. Handler and recipe authoring APIs remain backend-only. User-facing item reading and
brief review happen in Library.

Manual URL source capture is a separate item creation route. It can optionally attach
the saved URL to a `SourceConnection` and queue content extraction. A manually
saved URL may later change its attached source; source-scanned items keep their
original connection as provenance and are not source-reassignable.

### Outbound fetch boundary

Every live fetch this module makes — connection scan, backfill page, manual URL,
`extract_text`/`snapshot`, the Custom Source pre-fetch, and the declarative
pipeline and Recipe interpreters' `fetch_page` / `follow_link` /
`download_asset` / `paginate` steps — goes through `fetchGuarded`
(`outboundUrlSafety.ts`), the server's entry into `@rainver/outbound-guard`.
The guard refuses an address inside this instance's own network, connects to
the address it checked rather than resolving the name a second time, re-checks
every redirect hop, drops a connection credential the moment the chain leaves
the first origin, and reads the body under a byte ceiling and a deadline. Do not
add another HTTP client here, and do not put a credential in `headers`: the
fetch options keep `credentialHeaders` separate so it cannot be replayed to a
redirect target.

Both interpreters use `sourceStepFiles.ts` for resolving pagination URLs,
snapshot filenames, media types, and writing bounded snapshot files. Their
fetch policies and execution contexts remain owned by the respective interpreter.

A Custom Source or Recipe fetch composes its policy envelope's
`allowed_network_origins` into that same guard, so the origin allowlist and the
address check are consulted together on every hop rather than as two steps a
caller could get half right.

Every entry point that fetches takes an optional guard
(`SourceExtractionWorker`, `PgSourcesRepository`, the scan workers, the Recipe
create/dry-run services). Production passes nothing and gets the instance's
strict guard; tests pass one pinned at their own fixture server, because the
production guard has no way to switch itself off.

A guarded request may carry a bounded body (≤ 64 KiB) only with an explicit
`maxRedirects: 0` and a non-GET/HEAD method, so a body is never replayed to a
redirect target; the pinned undici transport sends it on the wire. Its only
consumer is the Gmail OAuth transport below.

### Reading a decision item, a briefing and a screening list

A review action that republishes a Source item's content — `extract_evidence`
writes it into Evidence, `create_proposal` writes it into a Proposal body —
reads the item as the reviewer and demands full access
(`sourceItemFullContentReadClause`): the ordinary item gate, connection consent
included, plus the level, and without oversight, because supervising a member's
item is not permission to publish it. A Proposal built from Source material
takes the narrowest visibility of what it quotes rather than a hard-coded
`space_shared`, and an item served at `summary` narrows it to `private`.

A briefing's run list is reached through the reader's own subscription, but its
output artifacts are ordinary content and go through the Artifact predicate. The
Project Research screening review reads its items as the reviewer, so a
reviewer's own subscription is what makes a connected item readable there.

### Reader and structured extraction

The ordinary extraction scheduler revisits pending and interrupted running
jobs. Every ordinary execution holds a PostgreSQL session lock for its Space
and extraction job ID, and writes through that same session. When the session
ends, its old worker cannot finish against a second connection. The scheduler
skips held jobs before applying its batch limit, then takes each lock before
execution. Previously queued `source_extraction` jobs can still run and defer
without spending an attempt when ordinary extraction is already in progress.
Internal normalization reuses the source item already created for its job.
Material-processing, monitoring, Recipe and Custom Source jobs retain their
own recovery paths.

`extract_text` and the extracted side of `snapshot` jobs fetch source HTML and
materialize an `source_reader_document` artifact. This artifact is JSON
(`canonical_format="reader_document_json"`) containing:

- `plain_text` for content hashes, text-range anchors, search/excerpts, and
  annotation verification.
- `content_json` as read-only Tiptap JSON for the Reader UI.
- HTML reader documents use `image_policy="remote_reference"`; image nodes keep
  resolved remote `http`/`https` URLs and do not download image binaries.
- `extraction_method="structured_html_v1"` for HTML and `pdf_text_v1` for PDF.

Reader documents preserve common article structure such as headings,
paragraphs, lists, blockquotes, code blocks, horizontal rules, links, and
remote image references. PDF URLs, and the PDFs of Custom Sources, Recipes and goals,
store the raw PDF as a version of the item's [file](files.md), which the raw
snapshot's Artifact (`mime_type="application/pdf"`) names. A `pdf_text_v1` reader
document is derived from those bytes
[on request](#pdf-text-on-request).

**Saved PDFs as files.** The file is held by the item's Project, or else its owner. The
person who asked for the fetch pays, then the connection's owner, then the item's owner. Fetching
identical bytes again keeps the version and its text, and repairs a copy that was lost.
"The same bytes" is decided by the content of the version, never by `content_hash`.

**A PDF above the download limit** (`download_bytes_max`) is received by a
[download of its own](files.md#large-links) when a person asked for the item
(`requested_by_user_id` in the extraction job's `metadata_json`). That job goes back to
`pending` with `link_ingest_id`, the scheduler leaves it alone while the bytes arrive, and
it finishes when they are there. When saving the file meets a passing fault, the job stays
`pending` and saves the same file later. A scan or an unattended Run keeps the limit (413), also
when a person joins its open job. Any other large body is 413 for everyone. For arXiv, the
download repeats the check that the final address names the wanted version.

#### PDF text on request

Saving, archiving, scanning or opening a PDF keeps the original and extracts no
text. The job ends `snapshot_saved` or `content_saved` with the raw snapshot, and
the [PDF viewer](../architecture/READER.md#pdf-originals) reads it at once. Text is
extracted only when the job's `metadata_json.text_requested` is true:

- a person chooses **Extract text** (item action `extract_text`);
- authorized analysis needs the body: a deep reading, post-processing whose rule
  requires extracted text, or an opted-in Project theme preparing its reading. A
  rule that only prefers text never asks for it.

Two kinds of job do this (`sources/extractionJobScope.ts`):

- **A fetch** (`ITEM_FETCH_JOB_SQL`). `extract_text` joins one under way for the
  item (`manual_url`, `extract_text` or `snapshot`). Joining before the claim or
  during the fetch gives the same result, and that fetch still happens. A theme
  refreshing a changed item sets `refetch`; a running job that may have fetched
  already then fetches once more before it settles.
- **Local work on a saved PDF** (`STORED_TEXT_JOB_SQL`: `stored_original`,
  `original_snapshot_id`). It only reads stored files, whatever its row says, and
  nothing that fetches joins it or changes it. Requests for the same version share
  one open job (`queueStoredPdfText`). The version's own file is checked
  first: a lost or damaged one is refused, never fetched again or passed over. The parser
  needs the whole file in memory, so one above 100 MiB is "too large to extract text" and
  stays readable as a PDF.
  Text of the same bytes is then reused when someone who asked may read the version
  it came from too; otherwise the file is parsed again. Candidates are judged by
  identity alone, and only an admitted one's body is read from the database.

**Who asked.** A text job names its `text_requesters`. Before a version's bytes are
read, its text reused or anything derived from it, and again after parsing, one of
them must be able to read that very version: the item, its raw snapshot and its
file. A local job whose version was replaced moves to the new one only on that
condition; otherwise it ends saying only that its own was replaced, without
opening the new version's file or changing the item's state from it. A job that
names nobody takes no text. A theme asks item by item as its owner; an original the
owner may not read is skipped, and the collection's record counts it as
`originals_not_readable` without naming it.

`queue_content` on a PDF saves the original only. HTML, Markdown and other
pages are still extracted when saved, and existing records are not rewritten. An
archived PDF (`full_snapshot` or `archived` retention) keeps that retention when it
is saved again or its text is taken; a page's follows the latest action. A request to
save or extract is judged and written under the item lock that saving a PDF takes, so
a first archive landing at that moment keeps its retention too.

**Versions.** The raw snapshot is a PDF's version. Versions are ordered by when
they were captured, never by when their text was finished:

- A text snapshot names its `raw_source_snapshot_id` and carries that capture's
  `captured_at`. It is written under the item lock after the current version is
  checked again. Text of a version replaced meanwhile stays as that version's
  history, the item's pointers do not move back, and the job reads the newer one.
- Text older than a later saved PDF, and an Agent's reading beside it, is never
  the item's current text (`supersededByPdfSql`). Deep reading, themes,
  post-processing, the Information Library and reading evidence then see none.
- Versions captured at the same instant order by snapshot id, for the current
  original and for `supersededByPdfSql` alike.
- Text and the evidence taken from it are readable only by people whom the item,
  the raw snapshot and its file all admit, each at the lowest level any of them
  gives (`capturedAccess`). With no owner in common no text is kept. Every
  shared gate judges the raw version and its file again (`rawOfTextLevelSql`, in
  the Artifact origin, snapshot and evidence gates of `sourceItemAccess.ts`), so
  narrowing either later narrows the text, its evidence and analyses of it, current
  or historical. Only saved PDFs bind their text this way. Post-processing
  gives a Run only text its acting person may read in full.

**Failures.** A PDF saved by a job stays a success when its text cannot be taken:
the job records `metadata_json.text_error` with the version's snapshot. A job asked
only for text fails. Database, storage and session faults always fail the job. An
item whose current file cannot be read is `extraction_failed`, not saved. A failed
job that worked on a saved PDF no longer current (a page or another PDF replaced it)
settles alone: the item keeps the state the newer capture gave it. That check and
the write share the item lock (`settleItemOfFailedJob`).

**Prepared for analysis.** `ensureCurrentPdfText` (`sources/pdfText.ts`) takes the
current saved version's text before a deep reading, or a post-processing Run that
requires text, freezes its input, in its own job and outside the caller's
transaction. It never fetches the address. A deep reading is admitted in full
first: a replay, a reused key, an ended Following, a disabled Profile or changed
retry inputs answer without any text being taken. An admitted start that lacks only
the text rolls back (`SavedPdfTextNeeded`), has it taken and starts again. A deep reading of a PDF without usable text, such as a scan,
is refused with `pdf_text_unavailable` and the reason; nothing is queued. Its Agent
reads the rest of a long original with `source.material.investigate`
`operation=read`, the item's own id and `offset`. Post-processing that requires
text fails naming the reason. One that prefers it uses text of the current version
that already exists, else the item's abstract, and says so in its summary; its deep
follow-up likewise goes on at once for a PDF without readable text, saved or only
declared one by its address or type (`itemsKnownPdf`), and queues no fetch for it.
An item not known to be a PDF is fetched as before, and the follow-up goes on also
when that fetch ends without text.

The Reader UI is a read-only surface. It supports block-level reading rhythm,
selection toolbar annotation creation, annotation notebook/inspector, comment
threads, and proposal-gated downstream actions from existing annotations. It is
not an editable document surface.

The Reader's Read again uses the material-processing operation
(`MaterialProcessingPanel`, see
[Source material processing](../architecture/SOURCE_MATERIAL_PROCESSING.md)); it
saves a new version and keeps the current one. The `queue_content` item action
(for a PDF's text, `extract_text`) remains the deterministic re-extraction route
for API callers; it creates a new extracted source snapshot/artifact and updates
`source_items.extracted_artifact_id`.

Projects consume Sources through Project-owned `project_source_bindings`,
`project_source_item_links`, project filters, evidence links, and the
Project-owned `project_corpus_items` read model.
`ProjectSourceBinding.project_id` is required and does not depend on any
Project Folder association. Project writers directly bind existing active Sources;
agent-initiated bindings remain proposal-first. Project Sources pages can create
or save URLs into a project collection through an already-bound source, run scans,
backfill existing source items/evidence, and inspect source health. Projects do
not own raw source connections.

Each binding persists an extraction profile and a
`standing_comparison_enabled` switch. The profile registry has exactly one
default; ordinary writer-created bindings use `generic_document_v1` unless the
writer explicitly selects another registered profile, and unknown keys are
rejected. The Project Sources UI exposes the registry descriptors, active
profile, and Standing state. The direct-binding UI defaults Standing off
(explicit opt-in), so adding a source alone does not initialize deep research.
Template recommendations retain their declared profile and Standing-on contract.
When Standing comparison is explicitly enabled, the binding service idempotently
ensures the Project's four Research baseline Notes. Lightweight information
monitoring keeps comparison disabled and has no Research-baseline prerequisite.

Removing a Project binding disconnects it from normal Project reads and UI. The
row is retained as an internal archive for operation/backfill/proposal history;
re-adding the same Source restores that archived binding.

An `SourceItem` keeps one primary `connection_id`, but deduped items may have
`SourceSnapshot` rows from multiple source connections. Project filters and
evidence auto-linking treat both the primary item connection and same-item
snapshot connections as source provenance, so one paper or URL captured by
multiple bound sources remains visible to each bound project without duplicating
the raw item.

### Project linking and source post-processing

When a matched item joins a Project's standing comparison, Source routing
calls `projectResearch/standingComparisonQueue.ts` under the Project lock.
That transaction records the pending batch and durable dispatch intent.
Research dispatch and settlement own execution after collection.

The post-processing rule list fetches scheduler state for its rules in one query.

When a source item matches an active `project_source_bindings` row for a
project, materialization writes an active `project_source_item_links` row. The
Projects-owned `ProjectSourceRoutingService` then creates active
`context_candidate` `evidence_links` targeting that project. Item links are idempotent
through `uq_project_source_item_links_binding_item`; evidence links remain
idempotent through `uq_evidence_links_active_dedupe` and are what run-context
evidence selection reads for project-bound agent runs. When a binding is paused
or removed, or its filters come to exclude an item, its item links are archived
together with the evidence links it created for those items.

The same materialization pass syncs Project corpus rows in
`project_corpus_items`: SourceItem rows, Reference-object rows when a
`source_item_references` bridge exists, Evidence rows, and Evidence
Reference-object rows. Corpus sync does not move source item decisions into a new
decision table. `source_post_processing_item_decisions` remains the
source-item-level post-processing record; Project corpus rows may point to the
latest decision and map its relevance into project `triage_status` while keeping
project `read_status` separate from the personal Library state.

Once a SourceItem corpus row reaches `relevant` or `included`, Projects
resolves the active binding's extraction profile and materializes the item
behind a savepoint. The generic document profile requires `canonical_uri` and
creates a project-scoped, graphable `source` object; the academic profile uses
the same post-triage trigger. Both profiles link the object through
`source_item_references`, after which the existing corpus promotion preserves
triage/read state and provenance while populating `object_id`.

For deduped items, auto-linking also considers `SourceSnapshot.connection_id`
rows for the same item, not only `SourceItem.connection_id`.

Binding a source to a project can also backfill historical extracted evidence.
`POST /api/v1/projects/{projectId}/sources/bindings` accepts
`backfill_history=true`, and
`POST /api/v1/projects/{projectId}/sources/bindings/{bindingId}/backfill` reruns the
same idempotent materialization later. Backfill does not duplicate source items,
evidence, or corpus entries; it inserts/reactivates missing active project item
links, creates missing project `context_candidate` evidence links, and refreshes
the Project corpus read model for existing `ExtractedEvidence` rows whose parent
item or same-item source snapshot belongs to the bound source.

Remote history import is distinct from this local rematerialization. The
Project binding `propose-backfill` route creates a `ProjectOperation`, a
Sources-owned history-import plan, and its start proposal in one transaction.
Project-scoped idempotency keys are locked before operation creation; safe
retries reuse the original operation/plan/proposal, while cross-Project or
different-parameter reuse fails closed.
After approval, quota-controlled segments reuse ordinary `extraction_jobs` and
the existing routing hook, so no Project-specific ingestion path or duplicate
raw source item is introduced.

After a scan materializes new items, the scan paths emit a best-effort
`source_post_processing_event` job (`postProcessing/eventEmitter.ts`). Sources
owns that job, the rule cursor, and the run audit rows:

- `source_post_processing_rules` bind one source connection to one reusable
  agent and define trigger, input window, and actions. Listing a channel's
  rules, runs, backlog, briefings or source runs takes the connection's read
  decision. Rule lists also check the rule's Project. Full rule settings and the
  cursor require Source management authority and write access to any bound
  Project. Other readers see rule status with null configuration and cursor.
  Space oversight alone does not open this list. Creating, updating or running a rule takes authority over the
  connection (`sourceConnectionAccess.ts`), an Agent the author can read, and
  both Project read and writer authority for a bound `project_id` on rule
  commands. Cached rule results recheck access before returning settings.
- `source_post_processing_runs` record each rule/manual execution, input item
  and evidence ids, associated agent run, output artifacts/proposals/jobs,
  cursor before/after, status, and errors. The channel run and backlog API
  surfaces return operational status for currently readable channels and
  Projects. Backlog counts use the reader's full-access input window. Generated
  content and execution diagnostics stay in their owning read surfaces.
- When a run finishes with `status='succeeded'`, Sources upserts one Activity
  Inbox pointer row for the run's source channel and rule-local date:
  `activity_records.aggregate_key =
  source:briefing:<source_channel_id>:<local_date>`. The Activity row
  stores counts, run ids, artifact ids, and a short preview only; the full
  digest and per-item content remain in the Library read model. The
  `source_connections.config_json.daily_inbox_briefing` boolean disables or
  explicitly enables emission, otherwise it defaults on when the connection has
  an active post-processing rule. This is the sanctioned cross-domain
  notification write under BOUNDARIES B24A.
- Supported triggers are `items_materialized`, `schedule`, and `manual`.
  A queued scheduled fire rechecks that the rule is still active and scheduled
  under the per-rule claim. The Run creation transaction locks and verifies
  the admitted rule configuration before inserting the Run.
- A rule runs once at a time. A run holds the rule's claim, a PostgreSQL
  session advisory lock on its own connection, for its whole length, so a
  person's manual run, a scheduled fire, and a source-event drain never read
  the same cursor window into two LLM passes. Each re-reads the rule under the
  claim. A manual run of a rule already running is refused with 409. An event
  drain reports `run_in_flight`; the scheduler reports `schedule_not_runnable`
  for a competing run or a changed rule. A crashed
  process releases its claim with its connection.
- Supported actions are `batch_digest`, `per_item_summary`, `extract_evidence`,
  `create_proposals`, and `mark_items`; the default is artifact-only
  `batch_digest`. `mark_items` means the run must produce item relevance
  decisions; it does not mutate shared source items.
- `input_config_json.retrieval_context` can opt a rule into retrieval-backed
  relevance context across Project, Knowledge, Memory, and Sources domains.
  Project context and Knowledge base comparison are separate user-facing choices:
  project context is the targeted judging reference when a `project_id` is set,
  while Knowledge is an optional comparison source and is not enabled by default.
  With a `project_id`, the project public summary is pinned before search
  results. Backend validation rejects project-context search on rules that do
  not have a `project_id`. A public summary (pinned or searched) enters the
  context only when every Source connection its published version cites is
  released to the run's actual Agent and destination (`releasedConnectionIds`);
  a searched summary's text, version and connections are read from the same
  publication row, and the pinned project is not bound again from search. The
  bindings are stored on the post-processing run (`retrieval_context_json`), and
  the Runtime Context Gateway rechecks them before the instruction is
  delivered: a republished summary refuses 409 `Project summary changed after
  planning`, a withdrawn or no longer released connection refuses 409.
  On an older Artifact whose binding predates cited object references, use
  the exact publication and draft version to recover indirect citations,
  including through Notes, Memory and Artifacts. A retained draft at the same
  version can supply those citations after unpublish. Withhold the Artifact
  when the bound version is gone or the Artifact has no version binding.
- Before sending source item titles, excerpts, evidence, or extracted text to
  an agent run, source post-processing revalidates the selected agent/provider
  destination against the source connection's consent and egress policy. A
  denied source egress, including the space external-egress switch for external
  providers, fails the post-processing run before source content leaves Sources.
- Both window-selected and explicitly named post-processing inputs revalidate
  the viewer's current full-content access through the canonical Source item
  gate, including the live connection and current or historical reading
  eligibility. Withdrawal of the connection removes those inputs; a stored
  item id or copied visibility is not continuing permission to process it.
  Oversight is excluded from both visibility and effective-level checks:
  an administrator's audit access cannot upgrade a summary-only input for
  copying into derived content.
- Post-processing agent output is consumed as structured
  `source_post_processing.result.v1`; invalid structure fails the run and does
  not advance the rule cursor. A run's outputs (digest and summary artifacts,
  Evidence, follow-up jobs, proposals, item decisions) and its cursor advance
  commit in one transaction, so a run that fails part-way leaves none of them. `item_decisions_json` records
  `relevant`/`maybe`/`not_relevant` decisions. Relevance lives in
  `source_post_processing_item_decisions`; item reading state lives per user in
  `source_item_user_states`. List/get/action on those decisions reuses
  `sourceItemReadableClause` and checks the decision's channel and Project.
  `queue_content`, `extract_evidence`, and `create_proposal` require `full`
  item access. Evidence and Proposals created during review use the Source
  item's content without copying the model's reasoning from other inputs.
- Project Research screening sends at most 10 source items to one structured
  output run. Explicit recovery jobs are split into the same batches, so a
  large baseline never becomes one oversized model request; each batch remains
  independently auditable and retryable. Recovery jobs resolve their Project
  from the research operation and verify its active rule, channel and execution
  configuration when creating the processing Run, when queuing and linking
  its Agent Run, and before saving results. Model execution runs after the
  Agent Run transaction commits.
  Processing outputs lock Project, rule (when needed) and items in that order.
  On retry, batch-size adjustments read the latest locked settings and require
  every selected rule to remain active in that Project.
- A transient provider transport failure (for example
  `provider_network_error` or `provider_rate_limit`) leaves the recovery job
  pending for the queue's bounded retry attempts. Research is not failed while
  one of those retries is pending; a permanent failure, or an exhausted retry
  budget, is recorded on the failed screening stage and exposed through the
  operation retry action.
- The formal Research result contract is transport-specific at the provider
  boundary: OpenAI-compatible providers use JSON Schema response format,
  Anthropic-compatible providers use a forced structured tool, and Ollama uses
  its JSON format. A plain-text response is not accepted as a Research success;
  provider diagnostics record only safe response metadata such as finish reason,
  block types, and tool names.
- A project-bound rule may carry an explicit `runtime_profile_id`; the selected
  profile is captured on its Agent Run rather than silently falling back to the
  agent default.
- `input_config_json.relevance_profile` lets a rule define what "relevant"
  means independent of which actions are enabled: an `objective`,
  `include_criteria`/`exclude_criteria`/`must_have`/`nice_to_have` lists, and
  an optional `decision_policy` (default wording is used when absent). The
  profile is rule-level, so multiple sources can reuse the same agent with
  different screening criteria. Project-bound Auto Research rules additionally
  carry `relevance_profile.project_criteria`, sourced from the Project Research
  screening-criteria record. Criteria saves refresh existing non-archived rules,
  and rule creation/reuse loads the current record; instruction rendering makes
  the Project criteria part of every automated item decision.
  `isRelevanceScreeningEnabled(actions, inputConfig)` (`postProcessing/repository.ts`)
  is the single predicate — screening is active when `mark_items` is on
  **or** `relevance_profile.enabled` is true — and both the prompt
  (`postProcessing/instruction.ts`) and the structured-output validator
  (`postProcessing/resultParser.ts`) use it. When screening is active,
  `item_decisions` must cover every input item even if `mark_items` itself is
  off, so screening runs stay auditable. `matched_context_refs` are validated
  against the retrieval refs supplied to that run; hallucinated context refs
  fail the run instead of being persisted. Select, triage and ignore are
  answers to a decision and change only its `review_status`.
- When `relevance_profile.enabled`, its `objective` and `include_criteria`
  are folded into the retrieval query ahead of the summary goal/connection
  name fallback, biasing whichever explicitly selected project, knowledge,
  memory, or source context gets pulled in before the agent judges the batch.
- Candidate prefiltering ranks only the current input batch before prompt
  assembly. Items filtered before the LLM are persisted as low-confidence
  `maybe` decisions with `stage="candidate_prefilter"` refs, so `mark_items`
  sends them to triage rather than silently ignoring them.
- Optional deep-analysis follow-up uses array-valued
  `source_post_processing_followups` in extraction job metadata. Multiple
  rules can wait on the same pending extraction job without overwriting each
  other, and generated deep-analysis jobs are appended back to the source
  screening run's `output_job_ids_json` for traceability.
  Both extraction-complete and immediately ready follow-ups use the screening
  run's rule, channel, Project, trigger, and actor. Missing trigger or actor
  hints in older jobs are recovered from the parent; conflicting hints and
  manual parents without an actor are refused. New follow-ups carry the rule's
  execution fingerprint. Existing jobs without a fingerprint use the current
  rule configuration only when that binding still matches. The worker checks
  the binding and configuration again before creating either Run and before
  saving outputs. Unattended retrieval rechecks the expected rule and active
  Project at credential authorization. Scheduled batches also recheck their
  admitted rule before creating an Agent Run and before persisting results or
  advancing the cursor. Queued manual deep analysis checks its dispatch
  fingerprint against the rule it reads for execution. New deep-analysis
  requests also pin the execution fingerprint, including the research behavior
  controlled by the rule name. Older queued jobs retain the original
  configuration check and pin execution behavior at their first worker read.
  A new submission conflicts while a previous job with a different fingerprint
  is still pending. A decision's rerun state records submission; a stale
  deep-analysis job records a skipped outcome before starting a Run.
- Source setup may stamp `input_config_json.content_profile`, `summary_goal`,
  `output_instructions`, and `relevance_profile` so the reusable
  post-processing agent receives source-specific content guidance without
  cloning agents. These defaults are selected by the Source Channel setup
  service and provider-specific profiles, not by a frontend preset generator.
  The arXiv profile lives at
  `server/src/modules/sources/catalog/arxivPostProcessingProfile.ts`; generic
  source post-processing remains reusable and does not grow provider-specific
  branches. Public external providers such as arXiv, RSS, Atom, and watched
  public web pages default to allowing external model processing unless
  credentials or advanced source governance override that policy.

When a successful project-bound post-processing run belongs to an active
automatic research workflow, the completion signal is handed to
`ProjectResearchOrchestrator`. It syncs the latest decision into
`project_corpus_items` (preserving `triage_confirmed_by_user`), merges source
item ids into one incremental operation, and creates a screening gate. This is
a narrow completion hook; it does not duplicate Source fetching,
post-processing, or Agent execution. A baseline operation waits for all
backfill extraction and post-processing jobs to drain before opening its gate.
Channel activation proposals and project source setup each own an independent
draft connection. Ordinary monitor creation and updates require an active connection. Changing
the scan frequency without a rule uses the default rule for that frequency.
Drafts use the source name with a numeric suffix when needed.
Approving a Source Channel activation also enables its scan task and calculates
the next run from the channel schedule. Manual channels have no automatic run.
For generic Sources, proposal approval remains the boundary for starting the
history plan. For Project Research, the user's Start action is the history
authorization; the only subsequent human quality gates are screening and idea
review.

Post-processing may reuse the same `agent_id` across many sources. It is not an
Automations `event` trigger and does not use Automations cursors. `DailyCaptureReport`
remains separate: it summarizes a user's daily captured activity, not one
source connection's post-source processing.

Explicit Interest Profile history backfill uses
`SourceAnnotationService.backfillHistory`: newest-first discovery (1–500,
default 500), current subscription/item/Source closure locked through commit,
new annotation rows only, and the mandatory existing annotation Job in the same
transaction as the operation audit and receipt. Replays reauthorize the recorded
Source references and subscription; failed existing annotations still use the
recovery path below. No provider IO occurs in this intent transaction. See the
[Interest Profile owner boundary](information-digest.md#interest-profile-operation-boundary).

### Annotation failure and recovery

Pending annotation timestamps are normalized to ISO strings at the repository
boundary, so prompt hashes and pre-send comparisons use the same JSON values.

`sourceAnnotation` annotates pending items in batches, one job per Space at a
time (a per-Space session advisory lock; a second job answers
`already_running`). A row that is not running says why in `wait_reason`:

| `wait_reason` | Status | Meaning | `next_retry_at` |
| --- | --- | --- | --- |
| `retry_scheduled` | pending | a temporary failure; the next automatic attempt is due | set |
| `provider_unavailable` | pending | the Space has no usable annotator Provider or runtime profile | none |
| `egress_denied` | pending | the Space turned external model egress off | none |
| `consent_missing` | pending | the item's Source has not consented to the destination | none |
| `budget_exhausted` | failed | the episode's attempts are spent; paused until a person retries | none |

The retry schedule lives in `sourceAnnotation/retryPolicy.ts`: three initial
attempts (the second one minute and the third five minutes after a failure),
then one automatic recovery round of three more at thirty minutes, two hours
and six hours, so at most six attempts per failure episode. Rows failing
together share an `episode_id`; `attempt_count` is cumulative within it. A
success or a skip ends the wait: the row leaves its retry schedule and episode
(`wait_reason`, `next_retry_at` and `episode_id` cleared), so a retry that
succeeds is saved once and never offered again. A condition wait spends no
attempt and has no countdown. The egress gate
(`assertSourcePromptEgressAllowed`) names its refusal with a stable `code`, so
a Space-wide egress refusal and a missing Source consent wait separately.

Consent and egress are rechecked on every execution. The annotation sweep calls
`recoverWaiting` for Spaces with condition waits, a bounded batch per sweep
taken in Space-id order after the previous batch (wrapping round), so every
waiting Space is visited in turn however many are stuck: it resolves the annotator and
re-runs the egress gate per waiting connection without a model call, and
`requeueParked` reopens only the rows whose condition now holds, filtered by
reason, item, connection, episode and responsible person, and bounded by a
count limit. A person's retry (`POST
/api/v1/spaces/:spaceId/source-annotation/retry`, optional `episode_id` and
`connection_id`) runs the same recheck for their own items, reopens their
scheduled and paused rows (a paused row starts a fresh episode, the only way
the count restarts), at most `ANNOTATION_MANUAL_RETRY_LIMIT` rows, and queues
one annotation job. The keyed `reading.annotation.retry` owner commits the
reopened rows, notification, mandatory Job, policy audit and receipt together.
Recovery, frozen annotation inputs/owners, canonical Delivery and result release
share Reading/Source locks and current Job claim fences. External execution
remains outside transactions; a lost or indeterminate claim cannot repeat IO.

`SourceAnnotationRecoveryNotifier` keeps one updatable private operational
alert (`source_annotation_recovery`) per episode, wait reason and responsible
person, the connection owner or else the item owner. Synchronization matches the stored
128-character aggregate key, including keys truncated on earlier writes. Every sweep re-syncs it,
but it returns to unread only when what it says changed (count, reason, next
retry); a notice the person read or dismissed stays so while the episode is
unchanged. It carries the reason, the count of
that person's affected items, the next absolute retry time only while one is
scheduled, and the manual retry pointer; it is archived once the episode has
no waiting rows. It names the connections whose items it counts
(`connection_ids`) and how many counted items have none
(`attribution.unconnected_items`): the Activity lineage carries those
connections (`annotationRecoveryOrigins`), so a model read of the notice is
released only while every one of them is, and a notice that names an item of
no connection, or was written before that record, cannot be attributed. A
change of `attribution` alone is stored without returning the notice to unread.
`attribution` is internal: the Activity responses (list, detail, review and
archive) omit it from a recovery notice's `metadata_json`
(`publicActivityPayload`), keeping every other field. `GET /api/v1/spaces/:spaceId/source-annotation/episodes`
returns the caller's own episodes in the same shape. Neither ever counts or
names another person's items.

### Retrieval projection

Sources is a retrieval domain through `source_item` and `extracted_evidence`
object types. The adapter indexes active candidate material only:

- `source_item`: items that are not deleted; deleting one removes its projection.
- `extracted_evidence`: `candidate` and `active` evidence linked to a valid,
  readable parent source item.
- Edges are projected both ways as `has_evidence` and `evidence_for`.

The indexed text is intentionally bounded: item title, author/source URI/domain,
excerpt, and selected preset metadata; evidence title/type/excerpt plus source
title/author/URI. Full raw snapshots and extracted reader documents are not
indexed by default. Materialization, manual URL create/update, extraction,
custom/recipe materialization, and post-processing evidence writes best-effort
refresh the corresponding retrieval projection and enqueue embedding backfill.

Sources retrieval is opt-in in user-facing context surfaces: Ask Space defaults
to Knowledge only, managed agent tools expose `source.retrieval.search` and
`source.retrieval.brief` only when a run/profile enables the Sources domain, and
owner/admin maintenance uses the Sources-owned
`POST /api/v1/sources/retrieval/search|brief|reindex` endpoints.

## Custom Source Boundary

Custom Source extends `SourceConnection` with source-specific
handler versions. A handler run is a controlled way to produce candidate Sources
output, not a way to mutate core product state.

The old `typescript_node` handler generator and executor are removed; their
persisted language value and historical records remain readable. Fixture/live
tests and scheduled/manual scans refuse these versions before credential
resolution or endpoint fetch. Repair refuses them before generation or state
changes. New Goal-generated code uses only the isolated Host contract in ADR
0026; declarative pipelines remain executable. Shared execution settings, limits,
result types and temporary-file cleanup live in `sources/sourceExecutionPolicy.ts`.
See [Sources Custom Source Handlers](../architecture/SOURCE_CUSTOM_SOURCE_HANDLERS.md#level-3-generated-handlers).

The interpreter's output may include bounded snapshot files, never direct writes
to Memory, Knowledge, Wiki, Tasks, Project state, policy or credentials.

The server validates handler output and materializes only accepted data into
Sources-owned tables and artifacts.

## Policy

Source consent and source policy govern readers, subjects, agents, model
egress, retention, derived writes, trust, and allowed import targets.

Library item, Evidence and Project Source item pages give the browser its
reader-visible total. The Web personal Assistant receives that total only
when the current page covers every match and every row passes the model
release gate. A page past the end cannot disclose an earlier page's total.

Extraction Job metadata can contain source content. Its list and total use
the same current full-content gate on every named Item/Connection parent;
jobs with no authorizable parent are hidden. Manual execution checks that gate
without oversight before starting and again before returning the result, and
connection scans additionally require the existing connection-management
authority. Knowing a job id or belonging to its Space is not sufficient.

Custom Source policy adds a handler policy envelope for network origins,
credentials, runtime language, browser automation, shell, dependency
installation, resource limits, output limits, and log retention.

Authority over an existing connection (`sources/sourceConnectionAccess.ts`):
reading what hangs off it — Custom Source handler versions, runs and summary,
recipe versions, history imports — takes the connection's own
`source_connection` read decision; changing it — generating, testing,
activating, repairing or rolling back a handler, managing a history import —
takes its owner or a Space owner/admin who reads it without oversight.

Space Settings owns product policy such as who can create custom sources,
default source policy, allowed domains, per-space download cap, credentialed
source policy, and whether same-envelope repair may auto-apply.

Instance Settings owns runner and sandbox safety such as whether the runner is
enabled, allowed languages, hard network denies, time/output/log/file limits,
browser automation availability, shell availability, and dependency
installation availability. The download cap is intentionally space policy, not
environment or instance config.

`GET/PUT /api/v1/sources/custom-source-settings/space` reads and updates only
the Space product policy, including `download_bytes_max`. The read is shared
with the personal Assistant (`sources.custom_source_settings.space`,
`sources/personReads.ts`): any active member, attributed to the Space.
`GET/PUT /api/v1/sources/custom-source-settings/instance`
requires instance-admin authority; it stores the runner availability toggle in
Instance Settings with default `runner_enabled=true`, while hard sandbox limits
remain instance-level server safety config.

Policy envelope behavior:

- Inside approved envelope: activation can be automatic when Space policy allows.
- Policy delta: activation creates a `custom_source_*` proposal, marks the
  tested handler version `pending_approval`, and binds the version to the
  proposal. Accepting the proposal activates the version through the Sources
  Custom Source applier; rejecting the proposal releases the version back to
  `draft`.
- Credentialed source: a draft references a pre-created Custom Source
  credential by `credential_id`, never a raw secret. First activation
  auto-activates only when Space policy allows credentialed sources,
  otherwise a `custom_source_credentialed_source` proposal is required.
- Repair: regenerates a handler version (never mutates the active one in
  place) from the active version's manifest plus overrides; auto-activates
  only when the envelope is unchanged and Space policy allows same-envelope
  repair auto-apply, otherwise creates a proposal. The generate/test step runs
  outside any transaction; its activation or proposal then commits in one
  transaction under the Source's Project writer authority, the caller's Space
  role and the Source and channel rows (FOR UPDATE), re-verifying management,
  non-deletion, unchanged Source and channel status, this repair's
  `repair_pending` and the tested-against active version — a Source paused,
  deleted or taken out of the caller's hands meanwhile is not revived (409).
  Rollback activates a
  previously-active declarative version directly, no proposal; removed code
  versions are rejected before activation.
- Source Recipe: dry-run-tested recipe versions activate directly when the
  policy envelope is within bounds; envelope broadening creates a
  `source_recipe_activation` proposal and binds the recipe version to it until
  accepted or rejected.

## Invariants

- Raw external source material enters through Sources before becoming durable
  Knowledge or Memory.
- Sources `SourceConnection` is not Knowledge `Source`.
- Sources `ProjectSourceBinding` is project-scoped: `project_id` is required,
  creation requires project writer authority, and project collection visibility
  is controlled by `delivery_scope` (`project_members` or
  `source_subscribers`).
- Custom Source handlers never directly write durable product objects.
- Projects do not create a second source model.
- Source-derived Memory and Knowledge writes remain proposal-gated.
- Evidence selected for run context goes through `EvidenceLink`; Knowledge
  `Source` is not selected directly into run context.
- Legacy generated handler execution is always blocked; new Goal-generated
  code fails closed when its isolated Host capability or policy is unavailable.
- Source Recipe execution uses server-owned primitives, not untrusted code, and
  still fails closed through the same policy/output validation boundary.

## Related Files

- `server/src/modules/sources/`
- `server/src/modules/jobs/`
- `server/src/modules/scheduler/`
- `server/src/modules/policy/`
- `server/src/modules/proposals/`
- `server/src/modules/artifacts/`
- `apps/web/src/modules/sources/`
- `apps/web/src/modules/projects/ProjectDetailPage.tsx`
- `packages/protocol/src/`
- `server/migrations/`

## Related Architecture

- [Sources And Evidence Foundation](../architecture/SOURCE_EVIDENCE_FOUNDATION.md)
- [Source Connector Consent](../architecture/SOURCE_CONNECTOR_CONSENT.md)
- [Source Provenance Matrix](../architecture/SOURCE_PROVENANCE_MATRIX.md)
- [Sources Custom Source Handlers](../architecture/SOURCE_CUSTOM_SOURCE_HANDLERS.md)

## Project manual monitoring integration (P1)

Projects' `monitoring/` orchestrator composes the existing Source owners through
`ProjectSourceProposalService`, backfill planning/execution, extraction,
sourceAnnotation and post-processing. Native manual arXiv Channels do not need
Research attempts/FINER. Setup explicitly disables daily inbox processing and
standing comparison, forces an independent paused draft on identity collision,
and preserves activation → binding → history owner approval dependencies.
A monitoring version only accepts an active, Project-bound, manual native arXiv
Source without active foreign processing rules or research workflow ownership.

Managed backfill plans retain the server-only monitoring-version marker. Accepting
the history proposal does not dispatch them: an explicit bounded operation is
required. Pages retain exact existing segment windows/cursors and pending
continuations on quota/total-cap exhaustion. Managed scans require a backfill
job and operation ID. Each physical source fetch attempt (including retries and
page narrowing) enters `projects/monitoringControl.ts`; no duplicate fetch or
materializer is introduced. Item identity advisory locks serialize managed
concurrent materialization before the canonical URI/arXiv/DOI lookup.

Managed capture suppresses automatic annotation/post-processing events; its
explicit bounded item list enters the existing objective annotation queue,
including old items newly associated with the Source. Ordinary background queue
selection excludes these items; post-processing requires the matching operation,
frozen Agent/rule/relevance profile and abstract-only contract. Source-specific
relevance remains in rule/item decisions, never in the global objective summary.
`monitoring/candidates.ts` owns the read/feedback seam over canonical Source rows:
current all-Project-reader full-content checks, snapshot/plan provenance, private
user-state merge and no shared triage or interest-profile learning. Reading
candidates remains in the Project all-candidates destination and canonical Library Reader;
the Sources management page does not become another Reader.

**All monitoring candidates** (`/projects/:projectId/sources?tab=candidates`)
reads the first page of monitoring state for the current Project. An initial
read failure shows a panel alert with **Retry**, which rereads the first page.
**More candidates** reads the next offset and appends the results. If that read
fails, the visible candidates remain available, and the pagination control
becomes **Retry** for the same offset. Both Retry controls only read monitoring
state. A feedback or monitoring action invalidates pages already in flight
before refreshing the first page.

Monitoring quota refusals are a pause, not a permanent Source failure: the first
HTTP attempt and its page/candidate reservation share one Project transaction;
retries and redirect hops reserve only requests, immediately before each physical send through outbound-guard. Reconciliation retains the segment window/offset,
returns it to pending and does not count the quota refusal as a failed Source
attempt. A matching monitoring coordinator is required to claim its extraction
jobs; ordinary pollers cannot steal them. The Sources-owned
`monitoring/recovery.ts` seam restores interrupted pages only after Projects
proves the old coordinator Job stopped, holds its session lock and finds no live
child Run. Already charged work stays charged.

The monitoring Agent read tool is content-free; it does not forward Source text
under human read permission alone. Candidate relevance feedback and read_status
remain independent private fields. Ordinary connector scans and managed capture share the sorted identity locks described below. Other materialization entry points are outside this concurrency guarantee.

Monitoring pre-send refusals use the typed monitoring_admission_denied code and
bounded reason, not message text. Budget, pause, lost authority, confirmed Source
drift and inactive operations retain the same pending segment offset and do not
consume a Source failure attempt; the audit job retains the refusal. This does
not refund any earlier sent attempt. Actual HTTP/network/provider failures stay
on the existing Sources retry/permanent-failure paths, including their attempt
counts and diagnostics.

## Confirmed daily monitoring (P2)

`monitoring/schedule.ts` stores the accepted acquisition cadence in the existing
scheduler_tasks store (`project_information_monitoring`, key Project). The existing
Sources monitoring SchedulerRegistry task calls `monitoring/heartbeat.ts`; no additional timer,
queue, Channel frequency or foreign Automation is enabled. Without a confirmed
schedule there is no acquisition task with active due work. Pause updates both
Project admission and task eligibility in one transaction. Project archive uses
the same pause. Reactivation and Source binding resume leave monitoring paused
until it is explicitly resumed. Explicit monitoring resume retains its original
due slot. The heartbeat locks Project before task, rechecks confirmation
and the schedule owner, and calls the same bounded operation service as manual
work. A blocked due slot retains its identity and a content-free reason. Its separate retry_after eligibility backs off for one minute, including unexpected per-Project failures after rollback; eligibility compares timestamps and selection orders by the effective next attempt, so blocked tasks cannot monopolize the first 25 due rows even with a slow heartbeat. Explicit pause/resume clears that backoff. If blocking spans multiple daily slots, recovery attempts the oldest retained slot (partial if its dispatch window ended), then advances the schedule from the current time; it does not replay each missed day.

A daily-window operation is unique by Project/local date and also uses the existing
progress idempotency key. A collection rule's slot (`schedule.collection`) is a
`slot` operation keyed by its instant (`slot:<ISO>`), so several run on one local
day; each may dispatch until the next slot (at most one day), and a slot reached
while a collection is still live waits (one-minute retry_after, same slot) rather
than reporting a block. Coordinator recovery covers both kinds. The coordinator session lock, JobDeferredError and
stopped-Job reconciliation remain authoritative. A stopped daily coordinator may
requeue its same operation only inside its original dispatch window, with no live
child/competitor and no reset of charged counters. If the window ended, later daily
work resumes the durable segments. Native/manual Channel scan and autonomous
annotation/post-processing remain excluded from this managed path.

`monitoring/recent.ts` creates finite recent windows for confirmed daily or explicit manual checks,
using ordinary plan/segment storage and deterministic native query windows. It is
not a public history direct-start or approval. Each day starts a new frozen window
from the last recorded cutoff; existing unresolved recent segments remain as
backlog, with newer windows first. A manual check resumes an unresolved window on the same local date; after
exhaustion it may open a new finite window. The daily slot always opens its newer
cutoff, even if an earlier manual check that day is unfinished. No incomplete page
advances a complete-coverage watermark. History can run only after all preceding
recent pages exhaust or reach terminal failure; pending/limited recent pages block
history. The explicit recent-window total cap is separate from the unchanged
approved history plan cap; neither is automatically increased.

Managed partial pages persist the exact next item offset (or the established
page-number cursor/width for non-narrowable providers), including when the physical
page exactly consumes its allowance. Day/budget/stop-time refusal preserves pending
segments via the P1 typed admission path. The acquisition stop time blocks new
physical requests/model work, while already admitted work may settle; late ready
material belongs to a later full-day Digest. The retained cutoff also exposes the
after-collection publication gap as partial coverage rather than a claim to have
searched the entire calendar day. Sources content stays in the fixed Project
preview/Reader, never in Agent monitoring status output.

Coverage examines every retained recent window: a newer exhausted empty window
cannot hide an older pending offset or failed range. `no_new` is only a statement
about an actually exhausted new window after unresolved recent backlog is accounted
for, never a substitute for not-run or quota-paused work.

Monitoring now registers its own `project_information_monitoring_scheduler` task
in SchedulerRegistry, separate from ordinary scan → extraction. Unexpected
per-Project dispatch or recovery failures are collected while the remaining
selected Projects are attempted, then thrown as an AggregateError through the
existing scheduler failure/liveness/alert path. Recovery failures do not skip the
due-dispatch pass. A broken monitor cannot abort ordinary Source scanning or
extraction; HTTP admission blocks keep their P1 typed state and original slot.

### Generic Project monitoring observations (P3)

`monitoring/pageChanges.ts` reuses structured Reader extraction and normalizes
body text (NFC/whitespace) for SHA-256 identity; `pageObservation.ts` composes
existing Source materialization/artifact/snapshot writers under the canonical
Project/page lock. No additional connector, HTTP client, model pipeline, timer
or queue is introduced. First capture is a baseline; unchanged/noise-only pages
retain the extracted version. A changed body creates a document SourceItem with
page_change provenance and immutable before/after Reader evidence. Page content
revision identity is scoped to Space/Project/page; repeated revisions do not
rewrite old change documents. Existing URL uniqueness remains intact: changes
reference the original URL via metadata and page/snapshot IDs, not fabricated
paper URLs. This is a captured-body comparison, not semantic importance scoring;
dynamic text inside the readable body can still trigger an update.

Sources plans additionally accept current_snapshot for rss/atom/web_page with
page_cursor. This is one bounded current observation, explicitly no historical
coverage. The ordinary start proposal still belongs to the Source owner; page
setup additionally proposes full_text retention, checked before each monitored
dispatch. Generic plans become completed when their saved segment is exhausted,
even if the last page used all of this operation's allowance.

Managed feeds freeze at most min(10,000, the confirmed plan total cap) normalized entries on their original extraction
Job (titles <=1,024, excerpts <=2,048 characters; no raw feed body), with the Job
pointer and consumed_items cursor on the existing segment. Continuation replays
that stored page and still consumes atomic page/candidate admission, but has no
HTTP request to charge. Reconciliation removes observation_items once the segment succeeds and no continuation needs it; counts, fingerprints and audit jobs remain. New daily observations run first; old saved remainder
follows. Expired unseen upstream entries remain unavailable, reported as
current-only coverage. History-cap values never increase at day rollover.

All ordinary connector scans and monitored captures now enter the same sorted
identity advisory locks (canonical/source URI, normalized DOI/arXiv and connector
external identity). The existing scoped resolver and bounded INSERT-conflict
re-read preserve one item and every channel hit. Personal identity remains
owner-scoped; Project identity remains Project-scoped. Normal research gates,
post-processing contracts, typed admission, real retry accounting and consent
checks remain in force.

### Monitoring failure recovery

Explicit Run now retries failed segments in the existing approved history/recent
plans after current Project/Source/version authority and absence of active work
are checked. It preserves the plan, approval, range, offset, attempt count and
consumed budget; it neither raises the total cap nor retries during a GET.
Failed extraction Job rows retain diagnostics. Daily sweeps do not silently
reopen permanent Source failures. Older unresolved ranges remain coverage_partial
after a successful newer observation; only a failed latest observation says
source_failed. Run now can fill the retained gap on the same day.

An unscheduled arXiv check also creates a bounded recent window after the approved
history cutoff, using the confirmed total cap and ordinary per-run/day admission;
it does not install a schedule. Future arXiv history endpoints are rejected on
proposal and activation. A page baseline that becomes unreadable to the Project
audience is a typed permission_changed refusal, retaining the pending offset;
restoring access permits the next explicit check to detect the page change.
Any request already sent remains charged. Upstream HTTP 403 remains a real
Source failure, distinct from this local permission refusal.

## Reading identity, state and material references

`readingIdentity.ts` owns the shared set-based identity resolver for reading and
state writes. A frozen `reading_initial_hash` records Sources' exact original
capture fingerprint alongside canonical URI; operational `content_hash` remains
free to represent metadata, raw bytes or extracted text and is never treated as
a body revision. First extraction does not split that capture family. Equal
verified retained bodies can join different capture fingerprints. Conflicting
retained bodies or genuine revisions partition the family by actual body hash;
an unknown member cannot bridge conflicting versions. Missing canonical URI or
capture/body evidence stays independent; no title similarity or client URL
normalization invents identity. Ownership and historical deliveries are unchanged.

Sources' database guards (migration `0005_project_reading_and_source_goals.sql`) derive `reading_body_hash` only from
retained Reader text: a canonical Reader artifact pointer, or the latest extracted
snapshot when Reader has no pointer. Text is NFC/whitespace normalized before
hashing. First retention establishes revision zero; replacing a known body with
different text advances `reading_body_revision` and records its change time.
Feed rescans, raw snapshot bytes, HTML noise and first extraction do not advance
it. Late historical snapshots do not replace the current fallback body. These
guards cover older application writers during rolling upgrades, as well as the
current normal, custom and monitoring Sources materialization paths.

Private completion binds `source_item_user_states.read_body_revision` to that
revision, the sole read-version binding; there is no `read_content_hash`
column. Existing data is baselined without rewriting
snapshots. Legacy state writes without the new column are bound by a Sources
state guard; non-reading updates cannot renew an obsolete completion. For a
NULL binding from an upgrade interval, the last actual body change time and the
state's own timestamp provide the fallback meaning. Reader opens remain skimmed
and cannot complete new body text using an older completion.

`SourceReadingStateService.update` resolves currently authorized members by the
canonical-URI index, locks rows in order and uses the same identity CTE as queue
reads. One transaction and a per-user/URI advisory lock make group changes atomic.
`SourceItemUserStateStore` records explicit state time independently of incidental
Reader opens. The anchor gets its server-resolved Library/serendipity/Project
origin; copied members get no new interest evidence and retain existing origins,
including legacy NULL. Library `mark_discussed` explicitly writes library and
upgrades an existing serendipity/project origin; a pure dismissed change leaves a
new origin NULL. The Information Digest service verifies reading context before
invoking this writer.

`readingMaterial.ts` provides the Sources-owned bulk association projection for
active bindings, direct saves and Corpus SourceItem/bridge references. Project
`view=all` returns real references in `material_links` and the same Reader target;
Evidence/Notes without a SourceItem stay in their owning views. The Project
recommendation audience calls the same reader FROM/predicate helpers as
`projects/access.ts`'s `projectReaderIds`, including active user and membership
rules. No copied audience SQL is maintained.

The acquisition-only `/sources/project-items` route retains its binding
collection meaning. The browser and the personal Assistant's card share the
Project, item and subscription gates and read the total and page in one
snapshot. Model delivery checks the linked connection and the item's Source
lineage, and attributes each released link, Project, binding, channel,
connection and item. A partial model page omits totals over off-page rows.
`matched_date` filters by calendar day in `matched_timezone`
(UTC by default). The project Sources page sends the browser timezone used to
display collection timestamps. Reactivating an archived collection link sets its
collection timestamp to the reactivation time. Rerouting an active link keeps
its collection timestamp. The complete reading-material contract is
`GET /spaces/:spaceId/projects/:projectId/reading?view=all`.


The reading UI now consumes the shared Information Digest projection rather
than monitoring candidates. Sources retains collection settings, live candidate
processing and diagnostics. Project `tab=raw`/`candidates` reaches those candidates;
`tab=materials` reaches the complete authorized reading-material projection.
Relevant does not imply formal recommendation. Pending decisions link to the
canonical proposals surface, not the raw Activity inbox. Existing per-Source
briefing and item/Reader routes remain valid for deep links and history.

Research Reading List and Project Source annotations open the same SourceItem
Reader with `from=project`, returning to the bounded research reading-list tab or
Source management settings. Reader reload after re-extraction preserves that
origin; opening or synchronizing Project reading never fabricates Library
interest or serendipity feedback. Project association reuses Corpus references
and the retained Reader artifact rather than duplicating the body. Turning off
personal inclusion removes only recommendation contributions, not SourceItems,
Corpus references, private state or daily snapshot rows.


Material opened in Reader can be cited from Notes through the Reader's
**Copy link for Notes** and **Citing notes** actions. Capturing an original
selection to Project Notes keeps the live Source item and original artifact
behind the same Source lineage gate. See the [Reader guide](../architecture/READER.md).

### Reading quick start

ReadingStart, Sources list/detail and Project MonitoringPanel route creation to
the Following topic setup (`topics/TopicCreate.tsx`) and editing to the topic's
adjustment dialog, rather than a provider/query form. Backend taxonomy, compilers/search, legacy APIs, Source display,
subscriptions, history and necessary operational settings remain available.
See [SOURCE_GOALS](../architecture/SOURCE_GOALS.md) for canonical Session/Run
association, one follow confirmation (with optional preview and manual save),
Channel topics and the single scheduler owner. No real instance migration occurs from opening a page;
retired per-Channel scan schedules are migrated by the scheduler pass itself.

### Isolated Sources execution foundation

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
1s..24h). A cooldown takes one DB clock sample per write for all its groups, and
an in-range HTTP date is stored exactly as given. Current create/scan/repair flows have not enabled free generation; old
Legacy Level 3 remains frozen. The foundation itself added no goal UI; the
current goal model and conversation consumer are described in SOURCE_GOALS.
They reuse the existing scheduler and never add a second scheduler.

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

Stage-three review fixes: goal adjustment budgets are per explicit user-message
cycle, not goal lifetime; automatic attempts remain finite. Legacy ownership
serializes PATCH/manual scans/backfill dispatch with takeover. Rollback uses full
snapshot CAS, clears effective transfer markers while retaining audit, and restores
original manual/Project scheduling rules. Existing legacy deep links resolve
read-only; paused goal conversation cannot activate collection. See SOURCE_GOALS
for the exact contract and review-fix evidence for executed checks.

R4 Project-private favorites/deep-reading routes live in `sources/deepReading/`
and use the existing material processing Run/Job/check/submit path. Favorite
is only a private user-state boolean; the report remains an independent private
analysis Snapshot with exact supplied-original lineage, never a body rewrite.
Public route/list/cancel contracts are documented in [Library](library.md#project-favorites-and-private-deep-reading-api-r4-ui-in-r5)
and [material processing](../architecture/SOURCE_MATERIAL_PROCESSING.md#project-private-deep-reading-r4).


### Project consumption core adapters

Project Source binding create/update/unbind and retained-material backfill are
user-only core commands under project.source.bind policy, owned by Projects.
The four existing URLs and both typed browser API facades use the same
transaction-bound ProjectSourceBindingService and canonical routing. Project
writer/active scope, Source metadata and restricted delivery gates survive;
pausing an existing consumption binding does not require Source ownership.
Receipt replay rechecks current authority. Source consent, egress, extraction,
new history-start approval and proposal-first binding remain independent.
See [Projects](../architecture/PROJECTS.md#core-source-consumption-commands).


### Removed connection-level URLs

Connections are internal provenance created by Source Channels. The former
connection-level list/create/read/update/delete, draft, proposal,
recommendation, subscription and scan URLs (eight mutating methods and two
GETs) are not registered; a request reaches the unknown-route 404 like any
absent URL. There is no fixed-refusal handler or inventory exemption for them.
Underlying `source_connections` rows, provenance, schema and data are
unchanged. Live Channel subscription and the connection-scoped Custom Source
handler and Recipe read models keep their own authorization and lifecycle;
operationRoutes checks the removed URLs are absent and those neighbours remain
registered.


### Personal subscription core commands

source.channel.set_subscription and source.recommendation.decide are user-only
core commands behind the retained Channel subscription/recommendation URLs.
Both POST routes use the shared REST operation adapter. The Channel ID comes
from the URL, and a request body that includes `source_channel_id` is rejected
even when it matches. The typed Sources browser API supplies explicit request
keys. The audited source.subscription.manage action governs only the current
person's existing subscription row and grants no Source configuration, content,
egress or Agent permission. Recommendation decisions require an active, shared
Source. Resolved decisions can replay their own receipt, while a new decision still
requires pending status. Leaving/rejoining an existing subscription does not
require Source ownership or bypass its current read/consent gates.

Subscription state, opening/closing delivery windows, automatic interest-fact
cleanup, policy audit and receipt share one transaction. The canonical service
also performs cleanup inside its own transaction for direct Pool callers.
Accepted topics and dismissed candidate decisions remain; previously delivered
material keeps historical eligibility subject to current Source access. No
provider IO or automatic write retry is introduced.


### Core-owned recipe draft creation

Human recipe draft creation uses `source.recipe.create` (generic command and
retained formal POST) with a required explicit idempotency key. Canonical
Personal/Project creation context is resolved before key admission and checked
again inside the core transaction. The existing RecipeCreate/Channel writer
joins the scoped Queryable transaction: paused Source/Monitor, draft version,
scheduler intent, policy audit and receipt are atomic. The browser returns the
shared protocol creation DTO; it never substitutes its browsed Space as the
content destination. No external IO or auto-activation occurs. Role/domain/
credential/read checks and explicit name/schedule failures remain in the owning
services. Planning, dry-run, activation and pipeline bridge stay separate.


### Monitor controls through core

Monitor update and manual scan enqueue now use source.channel.update/scan for
formal and generic APIs, with explicit keys and the existing creator-only
service boundary. Save includes Source label/scheduler/audit/receipt in one tx.
The Channel writer keeps versioned-query conflicts, canonical schedule parsing
and Goal scheduling ownership. Its DTO serializes pg Date timestamps before
shared protocol validation, preserving the existing JSON wire representation.
Recipe draft creation uses those same typed Channel validation failures, with
no duplicate schedule pre-validation. Scan writes the canonical extraction Job
and returns202 as a completed enqueue command, not a completed scan. Replaying
a key does not repeat Job creation; current creator/membership/Job references
are checked before receipt release. Existing workers and UI surfaces remain
authoritative; no new Agent calls or automatic retries.

### P5-2 public Monitor creation

`source.channel.create` now joins update/scan as a user-only core command.
POST `/api/v1/sources/channels` is a thin adapter with explicit Idempotency-Key;
`createChannel` uses the same generic operation and retains its SourceChannel
return contract. One transaction owns channel/connection/search spec/subscription/
scheduler writes, policy audit and receipt. Domain fingerprint reuse is retained.
The existing creation-context owner chooses Personal/private or Project/shared
placement, with live Project writer authorization. Exactly this named durable
creation may use the existing human creation port; arbitrary durable/Agent/grantable
commands remain refused. The public schema rejects internal force/draft/actor
fields, preserving existing consent/policy/config and legitimate provider inputs.
This creates/schedules a Monitor, not a completed scan or approved Source effect.
Recipe activation, backfill approval and external execution are unchanged.

### P5-2 Source review repair: Monitor parent and domain admission

An explicit `source_connection_id` makes Monitor creation a child operation.
It is discovered only in the authenticated request Space, with current canonical
Source manage/read authority and the existing Project writer predicate. It never
finds a different Space from that id, rewrites a principal, widens parent reach,
or requires the UI to repeat the parent's Project. An explicit mismatching
Project conflicts. Only new-root creation retains the existing Personal/private
or explicit Project/shared placement. This exception is purpose-bound to the
named human-only Monitor command; Agent and other durable guards are unchanged.

Create and control resolve the real parent without row locks before key admission.
After keys, authoritative locking is Project -> parent Source -> Monitor, with a
parent owner/visibility/Project recheck; changed scope conflicts without late keys.
The parent uses an update lock before child locks, since a Monitor control can
rename it; independent child saves must not upgrade shared parent locks later.
Creator remains required for update/scan: canonical Source management is additional,
not an admin replacement for creator. Deleted parents are hidden for reads, writes
and retained receipts. Subscription opt-out is independent and remains available.
A create receipt does not redirect after its parent's Project changes.

Domain creation admission uses one owner/Space transaction advisory gate, shared
by ordinary Monitor creation and Recipe's existing canonical channel writer.
Public roots acquire it before Project/Source rows; joined writers only try the
gate (or reenter their already admitted root), never wait behind it after domain
locks. This serializes implicit-parent and explicit-parent fingerprint lookup /
creation without converting fingerprint semantics to request keys or adding an
incorrect cross-parent unique index. Different explicit parents and Recipe's
intentional fresh-owned-Source creation remain distinct domain identities.
Research selected-attempt materialization retains its separate attempt-id identity
and provenance; this repair does not collapse it into a public Monitor by fingerprint.

Create caches only explicit SourceChannelMutationError, ResearchQueryInputError,
SourceGovernanceInputError and known creation/scope conflicts. These types are
raised at their actual validation/conflict sites; no blanket helper-422 wrapper
exists. Unknown HttpError422/409 causes internal failure, full rollback and failed
audit recovery, with no terminal cached request or reflected domain message.
The public creation policy request retains source_channel/null-id, as the old
REST enforceSources call did, with one core policy decision per invocation.

### Source reference locks (P5-2 bounded N1 correction)

Source reference readers that pin both rows (Project bind/update, backfill and
recommendation decisions) explicitly lock the parent Source, then the exact
channel still attached to that parent. They do not rely on JOIN/RTE rowmark
order. Activation's canonical applier uses the same order with update locks;
the Custom Source handler activation helper takes its existing parent update
lock before selecting/locking a channel. Predicates, approval and delivery-scope
checks remain in their existing owners. A changed channel parent is refused;
no different parent is locked late. Subscription opt-out remains channel-only.

Monitor creator status does not override current Project write authority: after
that authority is revoked, update/scan and receipt replay are refused. Parent
update locks intentionally serialize controls for the same Source, including
scans and retained receipt authorization, and wait against reference share locks.
This costs concurrency within one parent but prevents lock upgrades after child
locks. It adds no global gate/retry and does not serialize unrelated Sources.

### P5-2 rules and manual dispatch

Rule create/update and manual run/drain, plus extraction `/jobs/:id/run`, now
use strict user-only core operations: `source.processing.rule.create/update/dispatch`
and `source.extraction.dispatch`. Five retained URLs are thin adapters; typed
browser calls use the same commands with caller keys. No Agent visibility/grant
or production approval mapping is enabled. Existing JSON configuration defaults,
canonical normalizers, derived-import consent and managed Agent writers remain
owners. The managed Agent prompt writer has an explicit transaction port so
Agent/version, rule/schedule, policy audit and receipt commit together.

Who writes and runs a channel's rules: its Source's manager, or (ADR 0039 §2) a
writer of the Source's own Project whom its owner's offer for `processing_rule`
covers, for a rule naming that Project with only the offered actions
(`SourcePostProcessingService.requireRuleAuthority`,
[Projects](../architecture/PROJECTS.md#project-resource-grants)). The commands
look the parent up at read level (`discoverMonitorParent(…, 'read')`) and the
rule service decides the rest. Beyond the offer `create` returns
`{ state: 'requested' }` (the owner's request card; approval creates exactly
that rule as the writer's). A change or resume of a Project rule beyond the offer
(widening its actions included) returns the same `{ state: 'requested' }` and
changes nothing: the card freezes the rule's configuration fingerprint, and the
owner's approval applies exactly that change once, as the writer, unless the
rule changed meanwhile (`source_rule_changed`). `dispatch` refuses a person the
offer does not cover.

A Project's rule on its own Source is the Project's work (ADR 0039 §1), not its
creator's. `created_by_user_id` is provenance only. `responsible_user_id`
(step `0058_source_processing_rule_responsible` of migration `0025`, backfilled from the active
offer use, else the creator) is who its unattended runs are for: the scheduler
task, a scheduled or new-item run, and a monitoring rule's collection run as
that person. Any covered writer of the Project (a manager of the Source, or
within its owner's offer for the actions the rule will take) lists it in full,
changes it and resumes it. That change or resume makes them responsible: under
the offer's lock `ensureSourceWorkUse` re-reads the offer for them and records
the rule's new outputs on its use, and a one-off approval is never carried over
to another person. A rule without a use (the Source manager's) gains one the
first time a covered writer takes it over. A pause or archive alone hands
nothing over, and any writer of the Project may do it. A run started by hand is
for the person who starts it, under their own access, and moves neither its
schedule nor its responsible person. Each run is admitted for the person it
is for (`grantedRuleRefusal`). A manager of the Source needs only to still
write in the Project; anyone else needs the rule's use still admitted by the
offer, and an unattended run needs that use to name exactly this person. A
refusal skips the run with its reason and pauses the rule. A change that keeps
an Agent the person cannot use is refused (`source_rule_agent_unusable`); naming
their own, or `agent_id: null` for the system Source processing Agent, replaces
it. A run started by hand with such an Agent is refused the same way (take the
rule over first). Beyond the offer a named Agent must already be the
requester's to use before the owner is asked; the choice is frozen in the
request and rechecked for the requester at approval. In a conversation,
`schedule.update` and `schedule.set_status` take the same `agent_id`; omitted,
the rule keeps its Agent when the person may use it, else the system Source
processing Agent takes over and the reply says so. Another person's private
Agent is never used, kept or named, and a refusal for it reads the same as for
an id that does not exist. The Sources list shows a non-manager the Project's rules
in full where they may manage them or the rule is theirs, and every other rule
by status only (`listRules`).

The `local_day` rule window uses the configured zone's current date and the
shared scheduler calendar. Candidate timestamps include the first instant of
that date and exclude the first instant of the next date, including clock
changes at midnight or by less than an hour.

Dispatch returns a required Job receipt (`pending`), not a completed processing
Run/extraction. Rule run/drain execute through the existing post-processing worker;
manual extraction uses the same existing repository/Recipe/Custom Source/worker
implementation. Extraction running conflicts, finished Jobs return `noop`; pending
intents for the same user/extraction are reused under the domain Job row lock.
This preserves domain state/history independently of transport request keys.
The Source list and detail toast say queued, not completed.

A manual rule run records only the rule's `last_run_at`; it never takes or moves
the scheduled (or one-time) slot. The scheduler sweep claims a due slot in one
transaction (`claimDueRule`: rule row, then its scheduler task, `FOR UPDATE`),
re-checks that the rule is still active and scheduled and that the task is still
due at the slot it listed, enqueues, then advances from that slot
(`recordRuleFire`), so overlapping sweeps fire it once and a reschedule made in
between is kept. Likewise a manual scan of a Custom Source or Recipe channel
(`created_by: manual_scan`) reschedules with `manualRun`, leaving a scheduled
scan still ahead where it is, as the connector worker does.

Request keys precede sorted Project admission and parent Source -> channel/item
-> rule/extraction row locks. Discover actual Source/Project scope before keys,
recheck under locks and reject drift instead of locking a new parent late. Full
content Job ACLs and the existing scan management gate remain distinct. Rules
require current Source management and actual Project writer authority; configured
Project and Agent references retain their own live checks. Replay reauthorizes;
soft deletion/foreign Space/revoked Project authority remain hidden.

External execution has no open core DB transaction. Manual Jobs have one attempt;
the existing `jobs.result_json` records a start fence before external I/O and its
result receipt before worker acknowledgement (`sourceDispatchExecution.ts`). Both
writes, and the busy-claim release, carry the queue's own current-claim predicate
(`status='running'`, `claimed_by`, `attempts`): a worker whose claim was reclaimed,
exhausted, cancelled or taken by a later attempt never starts external work
(`SourceDispatchLeaseLost`) and never writes a late receipt — the start fence stays,
so a later claim reports the outcome unavailable instead of repeating it. Delivery
under the same live claim replays the stored receipt. A crash/failure after starting without a durable result is indeterminate:
it fails rather than repeating possibly irreversible effects or claiming success.
An operator may inspect the existing Job/Run result and issue a new explicit
command; there is no automatic mutation retry or cross-I/O atomicity claim.
Dispatch freezes the selected rule revision; a changed revision is refused before
execution, with a second check inside the existing rule claim. Original event /
scheduled worker paths remain unchanged. run-once/decision actions that derive
content or invoke external work are outside this DB-only family; approval /
activation and Note policy remain in their later checkpoints.
Worker Job receipts contain only IDs/status/counts, not Source text, decisions or
content-bearing extraction metadata. Those remain in their existing Source
history tables behind current Source ACLs; the general Jobs reader does not gain
a second content channel.
Configuration admission uses the canonical rule configuration fingerprint, not
`updated_at`: cursor/fire progress from a preceding run must not invalidate the
next queued manual intent. A changed Agent/Project/status/trigger/input/actions
configuration still refuses stale dispatch before effects.

P5-2 bounded review follow-up: manual intents remain isolated by user, policy
record and Job receipt. They are not merged across users. An exact canonical
claim-busy error for this dispatch resource is pre-effect admission: clear only
its start marker and use existing JobDeferredError/deferJob (which restores the
attempt). Never reset an unknown-effect marker or treat an unrelated child claim
as permission to repeat. Cross-user/manual/automatic overlap is tested against
real PG canonical claim and terminal/noop writers. Distinct manual rule intents
still run in sequence; event/scheduled in-flight skips keep their existing meaning.

The rule configuration fingerprint intentionally does not pin the Agent prompt /
version: execution continues to use its current available version, as before,
with live Agent permission checks. This is not frozen approval or additional
Agent authority. PgAgentRepository's general constructor requires a Pool; Source
commands receive only its two bound InTransaction writer methods, not the full
repository/Pool. No checked-out client is cast to Pool. The writer implementations
continue to use their explicit query port and the default-Agent rollback tests.

Source list/detail explain enqueue vs completion in place and point to Last scan
and the new items. The instance-admin Job Queue warns when a Source
start fence has no receipt: external effects may already have occurred and the
task will not automatically execute again. Check the Source's results;
a known pre-I/O rejection can be resubmitted explicitly with a new key after its
cause is corrected. No new monitor/dashboard or approval copy is introduced.

Source-goal compatibility mapping, pause, scheduler takeover and rollback lock a known
Project, then Source connections, then their channels. Multi-channel rollback locks
all known parent connections before any child, matching legacy channel updates and
the connection locks required by binding foreign keys. Changed parent identity is
refused instead of acquiring a newly discovered parent after a channel lock.

### Source item and extracted-evidence object commands through core

Retained URLs → human-only core commands (`sources/sourceObjectOperations.ts`,
adapters in `sourceObjectOperationRoutes.ts`): `POST items/manual-url` →
`source.item.save_url` (`visibility` only for an item added to a Project without a connection; shared with the Project unless it says `private`); `PATCH items/:itemId` → `source.item.update`;
`POST items/:itemId/actions` → `source.item.queue` (`queue_content`,
`archive_snapshot`; policy `source.item_create`) or `source.item.triage`
(`mark_discussed`, `extract_evidence`; policy `source.item_update`); `POST evidence` →
`source.evidence.create`; `PATCH evidence/:evidenceId` → `source.evidence.update`;
`POST evidence-links` → `source.evidence.link`. They reuse the canonical
`PgSourcesRepository` writers in one core transaction with audit and receipt.
Context-free URL/evidence creation is placed by the access owner (Project
shared, else Personal private); a named connection/source/artifact keeps the
request Space. With a connection, `project_id` may restate the connection's own
Project or, for a connection without one, name a Project the caller writes
(checked under the Project writer lock); a different Project is a cached 422.
Evidence from a source item/artifact may restate the source's Project, never
differ from it.
Queue actions only write the extraction Job intent consumed by the existing
worker; no provider or network IO runs in the transaction. The retrieval
projection refresh runs behind its own savepoint inside operation transactions.
Receipts are identity only; the browser rereads items/evidence through the
authorized GET in the receipt Space. A retention-policy refusal is a cached
consent refusal (409, `metadata.code = source_retention_policy`). The remaining Source families moved in the block continuation are described
below, the Goal family after them.

### Deleting a person's own material

`deletableItems` (`sources/itemManagement.ts`) says which items of a list a person may delete, and how. The By type
lists and the [reading projection](information-digest.md#unified-reading-projection) give it with each row as
`deletion` (`kind`, and `project_name` for an item of a Project), or null.

- Only an item without a connection that somebody added by hand (`created_by` `file_upload` or `manual_url`)
  and that this person [manages](files.md#projects-and-other-places) (`manageableItems`, the same rule as for a
  file's places). The next scan would bring back what a Source delivered.
- `file`: the item shows a file, and `file.use.remove` takes it away with the item as its place.
- `page`: a saved page without a file. `source.item.remove` deletes it and `source.item.restore` brings it back
  (`itemDeletionOperations.ts`; human-only core commands, policy `source.item_update`), with the writers that a file's
  places have (`itemFileWrites`). Both take the locks of a Source release and ask `deletableItems` again: an item with a
  file is a 409, any other that is not among them a 404. Repeating either changes nothing. Restoring is a 409
  `file_restore_conflict` when the address was saved again meanwhile.

### Source block continuation: material, post-processing, retrieval, recipes, Custom Sources

Human-only, ungrantable core commands with explicit keys (definitions in
`packages/protocol/src/noteSourceBlockOperations.ts`; Agent surfaces unchanged):

- Material processing (`materialProcessing/operations.ts`): `source.material.start`
  writes the queued Run, the material operation row and the `agent_run` Job intent
  (`MaterialItemProcessingService.startIn`, also used by Project deep reading);
  a missing model-egress consent is a 409 naming the condition (`metadata.code` =
  `source_model_egress_not_consented` or `space_external_egress_disabled`), and an
  uninitialized reading method is a 409 with `reading_method_not_initialized`;
  `source.material.cancel` marks the Run cancelling and settles the operation in the
  transaction and stops the process after commit (stale cancelling Runs are swept);
  `source.material.request_storage` submits one pending `source_material_retention`
  proposal per Source policy. Item and Source rows are locked for shared reads,
  and requests for the same Source serialize with a transaction advisory lock. Callers send
  `expected_source_id` from the preparation receipt so a changed item binding
  requires a fresh confirmation. Clients upgrading from the item-only command
  must prepare again and use a fresh idempotency key for the new confirmation.
  `source.material.show_markdown`
  keeps its version fence (409 `metadata.code=reading_version_changed`). The
  [status GET](../../server/src/modules/sources/materialProcessing/routes.ts)
  retains the historical [`stateChangingReadAllowed` cross-site guard](../architecture/SECURITY_AND_ACCESS_BOUNDARIES.md#guarded-get-routes).
  The [status query](../../server/src/modules/sources/materialProcessing/items.ts) first requires full read access (excluding oversight),
  validates the material and its HTTP(S) link, and checks that any connected Source is readable and available.
  It then returns `read_only` for callers without Project write access or, outside a Project, for non-owners. Otherwise it looks up the caller's latest material processing
  job for that item in the current Space, excluding jobs with `deep_project`,
  and returns `idle` if none matches. Polling is read-only. It never cancels overdue Runs or
  publishes results, and reports `running` for a Run that ended before its result
  was saved; `succeeded` always means saved content. [Run finalization](../../server/src/modules/sources/goals/worker.ts)
  calls `reconcileTerminal` to settle the result.
- Post-processing (`postProcessing/operations.ts`): decision actions split by their
  retained policy (`source.processing.decision.queue` for queue_content/extract_evidence,
  `.review` otherwise). rerun_item/deep_analysis and one-off runs
  (`source.processing.run_once`) write a single-attempt `source_post_processing_event`
  Job (`manual_decision` / `manual_run_once`) executed behind the Source dispatch start
  fence; the worker rechecks the reviewer's decision reach and the admitted rule
  fingerprint, or repeats one-off admission. Run-once now resolves the Monitor the
  inputs were delivered through (the legacy handler looked a connection id up as a
  channel id and could never find it).
- [Retrieval](../../server/src/modules/sources/retrievalOperations.ts) uses the
  `source.retrieval.request` policy for search and Context Brief and
  `source.connection.manage` for provider query preview (`source.query.preview`).
  All three return a 202 receipt for a single-attempt `source_retrieval_request` Job.
  The worker runs embedding, rewrite, rerank, synthesis and provider fetches outside
  transactions behind the Source dispatch start fence.
  [Preview](../../server/src/modules/sources/sourceQueryPreviewService.ts) spends
  its per-connection quota at admission (429 `source_preview_quota` rolls back).
  If supplied, the credential ID is frozen without its header. In production, admission and the worker
  both check the ID, current Space and Custom Source fetch type. Neither check compares `owner_user_id`.
  The general Jobs reader withholds this Job type's result. All three commands
  share `GET /sources/retrieval/requests/:jobId`, restricted to the original
  requester in the same Space. For completed previews, `currentResult` returns
  the stored sample early. Only search and brief go through
  `RetrievalSearchService.revalidateForRelease` for each referenced object.
  The Source adapter rechecks subscription/history eligibility and Evidence
  provenance, followed by Source consent/archive checks and B11 cross-person
  read audit. Each object is released whole and fully readable or
  withheld. If any source of a brief is withheld, the reader drops its synthesized
  answer and model gap findings (`uncited_claims`, `contradictions`, `missing_topics`)
  and keeps only releasable sources in the deterministic `stale`/`thin` lists.
  `source.retrieval.reindex` (Space owner/admin) queues a background rebuild of
  the projection; see [Rebuilding a Space's index](../architecture/CONTEXT_AND_RETRIEVAL_LAYER.md#rebuilding-a-spaces-index).
- Backfill: `source.backfill.start.propose` (retained propose-start URL) reuses the
  backfill authority (manage, Project refs, plan lock) and the canonical start
  proposal writer; a proposed plan returns its pending proposal. Agent auto-grant stays
  on the Agent action `source.backfill.propose_start`.
- Recipes (`sourceRecipeOperations.ts`): planning and dry-run are request commands
  (`recipe_plan` / `recipe_dry_run`), the dry-run outcome recorded by its status-fenced
  writer; `source.recipe.activate` activates in-envelope or submits the canonical
  `source_recipe_activation` proposal. Dry-run and activation now require current
  Source management (the legacy handlers only required the Source to exist).
- Custom Sources (`customSources/operations.ts`): drafts (access-owner placement),
  pipeline generation (429 rate limit rolls back), activation, rollback and the
  pipeline bridge are DB commands; handler test and repair are request commands
  (`custom_test` / `custom_repair`) whose worker reuses the existing short per-step
  transactions. Every connection command requires current management (the bridge did
  not check it). Credentials accept the secret once: the request fingerprint keys it by
  HMAC, and no receipt, audit or Job stores it. Space policy (Space admin) and instance
  runner settings (instance admin) are commands.

Dedicated refusals are `SourceObjectRefusal` at their throw sites (409/422, optional
content-free `metadata.code`); the web client promotes `metadata.code` to the error code.

### Source block Goals family

The 19 retained goal-setup / goal control URLs, plus a follow's Source choice
(`source.goal.source_preference.set/undo`, see
[Follow Source choices](../architecture/SOURCE_GOALS.md#follow-source-choices)), are human-only, ungrantable core
commands (`packages/protocol/src/sourceGoalOperations.ts`, registrations in
`goals/operations.ts`, policy `source.goal.manage`, explicit transport key, strict
input = the existing request schema plus URL targets). The Agent goal actions
(`source.goal.read/sources/inspect/write_version/repair_candidate`,
`source.material.submit`) are unchanged, except that a `write_version` which only
adds owner-owned, credential-free, already-authorized Sources to a running follow
takes effect at once (`goals/agentSourceAddition.ts`); `source.goal.source_adjust`
is the Agent's bounded exclude/restore of a follow's public Source. Every goal
command takes the Goal writer lock (`goals/transaction.ts#lockGoal`): the goal's
Project row first (FOR UPDATE, as the legacy, compatibility and activation writers
take it), then the goal row, then pins the Project writer's membership, and the owner
rechecks under those locks. Every domain Goal writer, the topic-analysis writers and
the scheduler cohort use the same Project → Goal order, as do a briefing/reading
Delivery (Project audience share → Goal share; `lockReadingRunAuthority` includes the
Following goals' own Projects), so no writer holds a Goal while waiting for its
Project. Goal creation takes the Project row FOR UPDATE before the writer check's
share lock. A collection batch commit (`materialization.ts`) holds the same closure
(Project and Goal share, binding FOR UPDATE, then the Source connection's read
authority: row, the owner's subscriptions, content ACL) and re-verifies the goal and
Source under it: a pause/delete, Project writer removal or Source change either
commits first and refuses the batch or waits for its commit. A valid lease alone is
not execution authority. Receipts are identity plus the
state the caller acts on; a replay is released only to the goal's current manager (a
deleted goal's own delete receipt included); plans, previews, messages and theme
results stay behind the GET readers.

- Creation (`source.goal.setup.begin`, `source.goal.create`) uses access-owner
  placement (Project when named, else Personal), Project writer pinned; begin commits
  the topic, its Session choices and its optional follow (and its queued planning
  Run) in one transaction.
- `source.goal.setup.message` commits the authenticated message, its adjustment cycle
  and the queued planning Run + `agent_run` Job intent together; a refused admission
  leaves no message or dispatch claim (cached refusal with `metadata.code`). The
  domain message key still deduplicates.
- `source.goal.preview.request` is a request command: admission (exact current
  version, one in flight, three per version) and a single-attempt
  `source_retrieval_request` Job (`kind: goal_preview`) commit together (202). The
  Job runs behind the Source dispatch start fence, repeats admission under the
  person's current authority before any Source execution (a stopped goal or changed
  version marks the preview `stale` and executes nothing) and stores through the
  existing preview writer, which checks the goal again. The result is read through
  `GET /sources/goals/:goalId` (`previews`); the browser polls while one is running.
  The old synchronous 120-second request path is gone.
- explore/check keep their existing queued Run / `source_goal_tick` Job intents;
  edit, save, follow, feedback, resume, rollback, source confirmation, repair publish
  and compatibility mapping/rollback are DB commands over the existing writers.
- Cancellation is an intent in the command: pause/delete mark every live goal Run
  cancelling, an activation (follow/save/resume/begin) marks superseded native
  collections cancelling (`markSupersededCollectionsIn`), and theme cancel marks the
  analysis Run cancelling and settles its briefing `cancelled` (settlement accepts
  only a queued briefing, so a late Run result cannot land). The process stop is
  after commit (`stopCancellingGoalRuns`, `stopThemeRoundRun`); the Run sweep finishes
  an interrupted one.
- Refusals: domain 400/409/422, exhausted budgets (429, reported 409 with
  `metadata.status`), named `source_*`/`theme_*` refusals and the owned Agent/Profile
  requirement are cached with `metadata.code`; access refusals without a code are
  hidden (404).


### a83 final authority and effect follow-up

Stored retrieval release uses one complete, ordered Source/provenance/ACL closure
and one transaction for canonical revalidation, live canonical Source lineage
and B11 commit. Multiple hits do not lock their shared dependencies in hit order.
Repair and collection final transactions lock/recheck active user plus active
Space membership, including conflicts with auth account disable. Collection
leases use actual database time after waiting for locks and at the final commit
decision. See [DB owner rules](../architecture/DATABASE_AND_TRANSACTIONS.md#source-result-release-and-final-source-commits-a83-follow-up).

The dispatch's start CAS is reservation, not permission to do later I/O. Its Job
credential reaches actual Source HTTP, provider HTTP, Host launch (after capacity
waiting) and durable Job enqueue boundaries. Cancel/reclaim revoke later starts;
started unknown outcomes are not reissued. Existing domain permission, consent,
provenance, spending, approval and credential/HMAC gates remain in force. See
[Job ownership](../architecture/EXECUTION_MODEL.md#manual-source-job-execution-ownership).

The Host Source broker's Job-authority wrapper forwards through a fresh function;
its scope metadata may be read-only and is never reassigned on the original broker.


Annotation manual retry and interest history/recommendation preparation discover
the complete bounded Source/Project set before person locks. Their existing
Reading mutation closure pins current users/memberships after Project audiences;
execution consumes that locked selection and rechecks discovery before writes.
Operation replay locks retained result references before core actor locks.
No deadlock exception is converted to success or an application retry.

Completed Source connection scans notify Project Research through the
observer bound by `composeServerRuntime(config)`. Project Research still owns
the timeline and the incremental-operation state. The Source worker awaits
the notification using its existing database connection and records observer
errors without failing the scan.

## Personal Gmail connections (connection lifecycle, new-mail monitors, mail reads)

Open acceptance items and known limits are in the
[deferred register](../tasks/deferred-register.md#gmail--real-environment-acceptance-and-limits).
Implemented: the OAuth connection
lifecycle, owner-private new-mail monitors (below, "New-mail monitors"),
the shared read path and owner-read audit for every consented mail read, and
the owner's browser UI. No person reads mail through a Rainver route. A mailbox is connected once per Rainver person and Google account. The owner
can authorize several Projects across Spaces in one save in Connectors
([what each permission opens](#reading-for-the-owner-and-results-for-the-project)). An Agent can read through the on-demand path
("On-demand Agent reads", ADR 0033 §6) — in any ordinary conversation of
a Project (the owner's private one, a Room or the mainline), in the owner's own
turn, without a card where the owner alone reads the answer and otherwise after
their one standing authorization for that Project and
mailbox, on the conversation's own runtime — through a member's delegated
read under an active Project or individual grant, or through the scheduled read
of a confirmed digest (including an automatic application-update automation,
"Automatic application updates" below). An Agent can also draft a monitor as
the owner's private proposal. Code: `server/src/modules/sources/gmail/`, schema
`server/src/db/schema/gmail.ts` (migration `0020_gmail_integration.sql` contains
the connection, Agent-read audit, monitoring and digest tables, plus the
Project consent and request-binding constraints;
`0031_drop_gmail_thread_selections.sql` removes the retired thread selections),
DTOs `packages/protocol/src/gmail.ts`.

- **No automatic remote revocation.** Google revokes per grant (client +
  account), so a revoke sent for one connection also cuts another Space's or
  person's connection of the same Google account and tokens a newer attempt
  already exchanged, and no local lock, lease or timer proves when Google
  stopped processing a revoke. Rainver therefore never calls Google's revoke
  endpoint: disconnect removes local authority only and reports
  `remote_revocation: "not_requested"` with `manual_revocation_url`
  (`GMAIL_MANUAL_REVOCATION_URL`, Google Account → Third-party apps &
  services), where the person removes Rainver's access themselves. Refused
  callback tokens are discarded, not revoked. The grant (and any access token
  already issued, until it expires) stays valid at Google until the person
  removes it. Disconnect deletes Rainver's stored copy; a request already past
  its pre-send recheck (below) is not recalled.
- **Rows.** A personal Gmail account uses one encrypted row in
  `credentials`. A `gmail_connections` row gives that mailbox a stable
  scoped ID for an owner's rules, consent generation and mail state in a Space.
  Active rows for the same owner and Google subject share the private credential.
  Each Rainver account can independently authorize the same Google mailbox.
  The personal `GET /api/v1/me/connectors/gmail` response is scoped to the
  signed-in owner and includes that user's ID. The browser only shows it
  under the matching account and clears controls on account switches.
  Project grants cover usage within the Project under the existing read
  gates. Managing assignments, reconnecting, disconnecting or removing a
  binding requires its owner. A foreign or missing binding ID returns 404.
  Changes to one Rainver account's binding leave the other account's
  credential, Project grants and rules intact.
  Migration 0027 retains the connection IDs and generations and consolidates
  existing active credentials. It retains the newest active credential and the
  original ID used to authenticate its ciphertext. `gmail_oauth_attempts`
  stores only the state hash and is single-use.
- **Locks.** Every Gmail transaction that writes or admits a send — start,
  callback consume, both pre-send rechecks, install, disconnect, forget and each
  refresh step — takes: active person (`lockActivePerson`, or the operation
  core's actor pin before `authorize`) → the owner mutex
  (`lockGmailOwner`, `pg_advisory_xact_lock` on
  `gmail-owner:<user>`, which exists even with no attempt or connection
  row) → attempts → connection → credential. Disconnect/forget take the mutex and
  the connection row `FOR UPDATE` in `authorize`, so no `SHARE` lock is upgraded
  later and two commands with different idempotency keys serialize instead of
  deadlocking. A transaction that also holds an Agent Run takes it after the
  person and before the mutex (person → Run → mutex), as every Gmail release
  does: the conversation tools that draft a monitor, digest or application
  automation, and the automation's fact gate (Run `FOR SHARE` from the actor pin;
  its taint is read `FOR SHARE`, never upgraded).
- **Configuration.** Set both `GMAIL_OAUTH_CLIENT_ID` and `GMAIL_OAUTH_CLIENT_SECRET`
  to enable Gmail OAuth. The callback defaults to `PUBLIC_BASE_URL` plus
  `/api/v1/sources/gmail/oauth/callback`. An explicit `GMAIL_OAUTH_REDIRECT_URI`
  must use that path and HTTPS in production unless loopback. Server process only.
  A dedicated Web OAuth client is recommended. The Google sign-in client ID
  and secret can also be reused by registering the Gmail callback alongside the
  sign-in callback. Unset → start
  answers `503 gmail_not_configured` and the list reports `configured:false`.
  Use a stable Gmail OAuth client for unattended use. Google issues seven-day
  refresh tokens for External apps with publishing status Testing when they
  request Gmail access. Check the consent screen's publishing status if a
  connection repeatedly receives `invalid_grant` around that interval. Ordinary
  restarts and upgrades keep the database and the instance's
  `secrets/provider_keys.key`. Recover or move both together to keep encrypted
  credentials readable. See [Google's token expiration rules](https://developers.google.com/identity/protocols/oauth2#expiration)
  and the [backup and recovery guide](../architecture/OPERATIONS_AND_SAFETY.md).
- **Start.** `POST /api/v1/sources/gmail/oauth/start` (exact transport exemption
  in the route inventory: it issues a one-time state) supersedes the person's
  unconsumed attempts and returns Google's URL with `openid gmail.readonly`,
  `access_type=offline`, `prompt=consent`, `include_granted_scopes=false`, S256
  PKCE (verifier = HMAC(HKDF(master key, "gmail-pkce-v1"), state), never stored).
  Its cleanup is limited to the caller in this Space: unconsumed attempts and
  consumed ones older than the 10 min install window; other people's and other
  Spaces' attempts, and a consumed attempt still inside its window, stay.
  `reconnect_connection_id` must be the caller's own connection; the attempt
  records its generation.
- **Callback.** `GET /api/v1/sources/gmail/oauth/callback` consumes the attempt
  (`consumed_at IS NULL AND user_id = session user`, row locked after the
  owner-wide mutex, then `expires_at >` the database's actual time read once
  after those locks — `gmailLockedNow`'s `clock_timestamp()`, not the
  transaction-start `now()` — which is also stored as `consumed_at`) in a
  transaction that, before the code is spent, requires the person to be active
  and an active member of the attempt's Space (`lockActivePerson`, else
  `gmail_connection_unavailable`) and a reconnect target to still be theirs at
  the recorded generation (else `gmail_connection_unavailable` /
  `gmail_oauth_superseded`); a refusal still consumes the attempt, and the code
  is spent at most once. After DNS, immediately before the token POST (and
  before each profile-read send), `admitAttemptSend` rechecks in a short locked
  transaction that the person is still an active member, the consumed attempt
  still exists inside its window and a reconnect target is unchanged; otherwise
  nothing is sent and the callback ends with that code. It validates the ID token from the direct token
  response (`iss`, `aud`, `exp`, `sub`), refuses missing/excess scopes
  (`evaluateGrantedGmailScopes`), reads the mailbox address with
  `users.getProfile` through the Sources broker with `gmailSourceRequestPolicy`
  (whose authorize step is `admitAttemptSend`) and the stable-subject
  quota, and installs the credential and connection in one transaction after
  `lockActivePerson`. The install requires its consumed attempt row to still
  exist (≤ 10 min old) and a reconnect target still at the recorded generation,
  else `gmail_oauth_superseded`. Disconnect and successful install delete all
  the owner's Gmail OAuth attempts across Spaces, so a paused or older callback
  (first connect included) cannot reinstall. For the same owner and Google
  subject, install replaces the credential on the selected row and all other
  non-disconnected rows across Spaces (a missing refresh token keeps the stored
  one only for that proven account); a reconnect that signs in as another
  account is `gmail_account_mismatch`. It redirects (303, `no-store`,
  `no-referrer`) to `/connectors?gmail=<fixed code>#gmail`; request logs already drop the
  query. Every refusal after the exchange discards the fresh tokens unstored.
- **Refresh.** `resolveGmailAccessToken` (`gmailTokenRefresh.ts`) follows the
  once-only protocol (row locks, `in_flight` lease with keyed fingerprint, POST
  outside transactions, settle only for the same attempt, generation and
  credential). Each of its transactions first requires the owner's current
  authority (`lockActivePerson` on the snapshot's Space), so a disabled user or
  removed member gets no cached token, sends no refresh POST, and a result
  arriving after removal is discarded (`gmail_authority_revoked`).
  The POST's `beforeSend` (after DNS) reruns the same locked check plus "this
  `in_flight` attempt and credential are still current"; a disconnect or
  membership removal during name resolution therefore sends nothing.
  `invalid_grant` → `reauth_required` (credential deleted; dependent rules
  end with `gmail_reauth_required` and settlement leaves their counts alone);
  Google refusing the instance's own OAuth client (`invalid_client`,
  `unauthorized_client`) → `configuration` (`last_error_class`, 10 min backoff, the
  credential kept: only the operator can fix it); 429/5xx/other refusal/not sent →
  `transient` with backoff; sent without an answer → `uncertain`, retried after the
  lease. A stored credential that no longer decrypts (the key file
  `secrets/provider_keys.key` replaced or not restored with the database) is
  `gmail_credential_unreadable`: nothing is sent to Google and nothing is deleted.
  Mail reads resolve the token through it on every hop.
- **Fault history.** `gmail_connection_faults` (`gmailConnectionFaults.ts`) is the
  connection's own record, unlike `gmail_monitoring_incidents` (current alert
  state, deleted on recovery). One row per episode and class —
  `authorization_revoked` (`invalid_grant`), `scope_changed`,
  `configuration_unavailable` (no OAuth client, client refused, credential
  unreadable), `transient` — with a fixed code, source (`token_refresh` /
  `mailbox_check`), first/last time, occurrence count (repeats update the open row,
  never add one) and the impact counted when it happened (credential removed,
  active monitors, application updates, digests and read consents ended). Recovery
  closes it without deleting it: `automatic` (a later refresh or check succeeded;
  transient and configuration only), `reconnected` (the owner signed in again),
  `disconnected`. A read served from the token cache proves the stored credential
  decrypts and the client is configured, so it closes `gmail_credential_unreadable`
  and `gmail_not_configured`; it never closes `gmail_oauth_client_rejected`,
  which stays open (and needs the operator, `next_step` `operator`) until Google
  accepts a refresh. A reconnect also clears a refresh backoff left by an
  unreadable credential, a refused client or a failed renewal, so the next read
  or check tries the new credential at once. A restart, an update or a reconnect therefore keeps it. It is
  kept to 50 resolved rows per connection and 365 days, cascades with the
  connection (forget, Space or user deletion) and stays in its Space. Only the
  owner reads it — `GmailConnection.faults` (20 newest, open first) on the
  connector and rules lists, and the last five in `source.gmail.monitoring.status`
  where only they read — each with a `next_step` judged when read (`wait`,
  `operator`, `reconnect`, `new_card`, `none`; a resolved entry asks `none` once
  its owner has disconnected the mailbox on purpose, never `reconnect`). The
  account connector merges one episode recorded on the mailbox's rows in several
  Spaces (same class and code, open, or closed the same way within a minute) into
  one entry, but never two entries of the same row, however close in time
  (`listGmailMailboxFaults`). History starts with this change:
  earlier disconnects have no entry, and no cause is inferred for them.
- **Reconnect does not resume ended rules.** Reconnecting restores the mailbox,
  its monitors and on-demand reads, but never an application update or digest a
  lost authorization ended, and never an ended consent (nothing revoked comes
  back by itself). `application_updates_need_new_card` (connection and mailbox
  status) counts what is still owed: a rule ended with `gmail_reauth_required` in
  the last 30 days, not replaced by a rule of the same owner set up again *from it*
  (`gmail_digests.rebuilt_from_digest_id`, written only by the owner's rebuild card
  carrying `rebuilds_digest_id`: another rule of the same mailbox and Project is an independent task and replaces
  nothing), whose mailbox is connected again with Agent reads on (or
  still awaits reconnection), and whose owner is still an active member who reads
  the Project (`gmailDigestOwedSql`). Where others read (the Project list, a
  Project conversation others read) only a *shared* rebuild replaces a rule, so
  a private card neither hides a shared rule's end nor is hinted at; the owner's
  own views count any rebuild (`gmailDigestReplacedSql("owner" | "shared")`). Each
  ended rule is listed by itself, also several of one owner. Declining to set it
  up again (`.end` on the ended rule) clears its code, so it owes nothing.
  One its owner stopped by hand (its code is cleared), or whose owner lost the
  Project, is `stopped` and owes nothing. The owner's explicit stops — disconnect,
  Agent reads off, revoking the Project's Gmail access — also give up, durably,
  rules a refusal ended earlier: `endGmailAgentReadGrants({ ownerStopped })`
  rewrites their code to `gmail_digest_consent_ended`, so a reconnect with reads
  on within the 30 days does not make them owed again. A plain reconnect or
  re-authorization ends consents through the same writer without `ownerStopped`
  and keeps them owed. Nothing ended is revived either way; a replaced one is
  `replaced`. Both tools and the Project list report the same `ended_cause`. On the account connector the
  count and faults of one Google account are summed, deduplicated, over the Spaces
  its owner is still an active member of; the row shown prefers such a Space. The connector shows "connected again, N
  application updates need a new card" with the Space's rules link; the
  status tool and the recovery notice say that monitoring did not resume
  when no other rule checks the mailbox. Reconnecting itself never restarts an
  ended rule: only its owner confirming a new card (or `schedule.update` in their own
  turn, which drafts that card) sets it up again. Another member, an editor or an
  offer to the Project never does (ADR 0040 §1); they see its state only.
- **Disconnect / forget.** Only the [`/api/v1/sources/gmail/connections/...` adapters](../../server/src/modules/sources/gmail/gmailRoutes.ts)
  and `POST /api/v1/actions/:opId` are [core entries](../../server/src/modules/systemActions/operations/routeInventory.json)
  for these commands. They use the same
  [`source.gmail.connection.manage` policy](../architecture/POLICY_ENFORCEMENT_INVENTORY.md#wired_direct-action-inventory)
  and core transaction for each command. Both commands and [opt-in](#on-demand-agent-reads)
  require a user principal on `public_api` and the caller's own connection in
  the acting Space (hidden 404 for a foreign or missing row).
  - **Account Connectors.** The [personal routes](../../server/src/modules/sources/gmail/gmailConnectorRoutes.ts)
    (`legacy_business`) resolve the signed-in person and run a separate transaction
    without the operation core's `source.gmail.connection.manage` check, policy
    audit or idempotency receipt. They lock the active user row `FOR SHARE`,
    take the Gmail owner mutex and [lock the connection](../../server/src/modules/sources/gmail/gmailConnector.ts)
    `FOR UPDATE` by ID and owner (hidden 404 for a foreign or missing row).
    They take the Space from that row and require the submitted `connected_at`
    to match (409 `gmail_connection_changed` on mismatch). After that check,
    disconnect on an already disconnected row returns 200 with its current
    generation and skips the writer and all cleanup. Otherwise disconnect
    calls the writer and returns 200 on success. Forget calls its writer and
    returns 204 on success.
  - **Shared effects.** On either path, the [disconnect and forget writers](../../server/src/modules/sources/gmail/gmailConnections.ts)
    lock all rows with the same `owner_user_id` and `google_subject` across
    Spaces before changing or deleting them.
  - `source.gmail.connection.disconnect` (`POST …/connections/:connectionId/disconnect`)
    rejects an already disconnected target on fresh execution (409
    `gmail_connection_disconnected`). It deletes **all** the owner's Gmail OAuth
    attempts across Spaces and mailboxes. Each `active` or `reauth_required`
    row becomes `disconnected` with generation +1, Agent reads off, credential link and
    last error cleared, and disconnect time recorded. Already disconnected
    rows stay unchanged. It deletes the owner's distinct `gmail_oauth`
    credentials referenced by the locked rows (refresh and access tokens).
    On the core path, the audit and target receipt commit with the changes.
    Disconnect neither contacts Google nor queues a revocation Job.
    The response includes
    `remote_revocation: "not_requested"`
    and `manual_revocation_url` (`https://myaccount.google.com/connections`).
  - `source.gmail.connection.forget` (`DELETE …/connections/:connectionId`) refuses if
    **any** locked row still has a credential (409 `gmail_connection_active`).
    Otherwise it deletes all those rows. [Cascades](../../server/src/db/schema/gmail.ts)
    remove their reconnect attempts, monitors and matches,
    sync state, delegations, digests and dependent deliveries, items and shared
    results. Gmail read audits survive with deleted connection references set
    to null. Ended consents and approved requests retain
    connection snapshots as evidence and cannot authorize another read.
  - **Ending access.** Disconnect ends access on each changed row and forget
    does so on every row before deletion. [`endGmailAgentReadGrants`](../../server/src/modules/sources/gmail/gmailAgentReadGrants.ts)
    revokes active on-demand and digest grants and read delegations, ends
    unfinished digests and expires matching pending consent requests, queuing
    `authorization_request_reconcile` for each expired request.
  - **Replay.** The [operation core](../../server/src/modules/systemActions/operations/executor.ts)
    rechecks current authority, target ownership in the acting Space and policy
    before replaying a stored success or recorded business refusal for the same
    key, operation version and input. Replay requires a retained receipt.
    [Maintenance](../../server/src/modules/systemActions/operations/retention.ts)
    can prune terminal receipts more than seven days after `terminal_at`.
    Cleanup need not run at that threshold. After deletion, a request with the
    same key may execute again. Disconnect and opt-in can replay without
    repeating the change. [`OperationRefusal` extends `OperationBusinessError`](../../server/src/modules/systemActions/operations/errors.ts),
    so a forget attempt that returns 409 `gmail_connection_active` during
    execution records that refusal. After disconnect, retrying the same forget
    request with the same key returns that 409 while the receipt remains.
    Use a new key to evaluate forget again. Once forget removes the target,
    even a retry of forget gets the hidden 404.
- **Transport.** `gmailOAuthTransport.ts` sends the token exchange and refresh
  POSTs through `fetchGuarded`: HTTPS, exactly the fixed
  `oauth2.googleapis.com/token` URL (there is no revoke POST),
  `maxRedirects: 0` with a bounded form body, 64 KiB response cap, 10 s
  deadline. Outcomes carry only a class and Google's OAuth error code.
  Each POST requires an `admit` step run in `beforeSend` as the last await
  before dispatch; a refusal is `not_sent`. A writer committing after `admit`
  returns and before the bytes leave still sees that one POST; settlement
  discards its result.
- **Quota.** Durable keys from `gmailQuotaGroups` (stable `sub` per account,
  per-owner group); forget/reconnect and credential replacement cannot reset a
  Google cooldown (`server/test/gmailConnectionDb.test.ts`).
- **Shared read path** (`gmailMailReads.ts`). Every mail read — the Agent's
  on-demand read, a digest's read and a member's delegated read — admits under
  the read authority in one short transaction, then sends through a page
  transport outside every transaction: the Sources broker with the reader's
  own exact allowlist (no redirects, a per-page physical-send budget, 2 MiB /
  15 s per response, stable-subject quota, the page signal), rechecking the
  authority and the reader's own conditions before every hop's credential and
  every physical send. Each reader normalizes in memory and writes its audit
  row in its own release transaction. The default `gmailSourceRequestPolicy`
  admits only the profile and one full message; no reader sends `threads.*`.
- **Read authority.** One predicate (`gmailReadAuthority.ts`) at admission, as
  the broker's `authorize` before every send and in each reader's release:
  `lockActivePerson` → the owner + Space mutex → the owner's connection
  `FOR SHARE` (`active`, and the owner's Agent-read opt-in on); after admission
  also the same generation. Every read runs on the owner's behalf, so the
  reader's consent, grant or delegation names its Project and audience.
- **Page deadline and bounded transactions** (`gmailReadDeadline.ts`). Each
  search or read page has one signal: the client's disconnect plus
  `GMAIL_READ_LIMITS.pageDeadlineMs` (60 s, the whole page — not 21 × 15 s; the
  broker's 15 s per send sits inside it). Agent Gmail reads have a 65 s HTTP
  deadline and a 70 s local Host bridge deadline to allow release after the
  server page finishes. Losing the tool HTTP client aborts either Gmail read.
  Every database step of the page runs
  in `withGmailReadTransaction` under that signal: admission, each per-send authority check (with the broker's narrower per-send
  signal), including Agent Run consent and digest audience checks, token
  refresh (all three steps; its lease wait also stops on abort),
  quota admission and cooldown (the broker receives the page's runner instead
  of the pool) and the final release. Pool acquisition gives up on abort and
  releases a client that arrives later unused (the pool's own 5 s connect
  timeout is `503 gmail_authority_busy`); each transaction keeps `lock_timeout`
  3 s / `statement_timeout` 5 s cut to the time left (a full-length timeout is
  `503 gmail_authority_busy`, one cut by the deadline `504
  gmail_upstream_timeout`). On abort `pg_cancel_backend` (pid +
  `backend_start`) goes through the separate `getGmailReadControlPool` (max 2,
  1 s connect/query/statement timeouts, 2 s overall) so it works while the main
  pool is exhausted; the target client stays checked out until that request
  answered, then ROLLBACK and release — so a late cancel cannot reach a
  transaction that reuses the backend. A failed or timed-out cancel destroys
  the target client at once. From acquisition on every client-side wait is
  bounded: BEGIN, the pid/timeout marker query, the work and COMMIT follow the
  signal (before the marker no cancel is possible, so an abort there destroys
  the client); the cleanup after an abort (cancel answer, work settling,
  ROLLBACK) has one `cleanupMs` (2 s) budget, and a ROLLBACK after an ordinary
  error is bounded by the signal and that budget. A wait a bound ends destroys
  the client (closing the connection ends its transaction in PostgreSQL);
  only an answered cancel + settled work + successful ROLLBACK returns it to
  the pool. So an unresponsive database ends a call at most 2 s after its
  abort (a page at most 60 s + 2 s). Abort is `499 gmail_cancelled`, the page
  deadline `504 gmail_upstream_timeout`. No transaction is held across Google
  IO. A `GmailReadError` from the page runner (quota admission/cooldown, token
  refresh) keeps its class instead of the broker's wrapped `502`.
  The read-audit list (`listGmailReadAuditBounded`, `gmailReadAudit.ts`) runs
  in one such transaction under the client's disconnect and the page deadline,
  because plain SELECTs still wait behind an `ACCESS EXCLUSIVE` table lock;
  owner filtering is unchanged.
  Foreign/vanished/no access → `404 gmail_not_found`; the owner's own change →
  `409 gmail_connection_inactive | gmail_reauth_required |
  gmail_agent_read_unavailable | gmail_connection_changed`. A disconnect, Space
  membership removal, user disable, Agent-read opt-out or new generation after
  a send therefore lets no further request leave, and a reader's release
  writes no audit row.
- **Cursors.** `gmailCursor.ts`: `base64url(payload).HMAC` (HKDF(master key,
  "gmail-cursor-v1")), binding owner, Space, connection, generation, Project
  and the reader's own position (the Agent read's query and remaining ids, a
  digest delivery's page); expiry 15 min issued and judged on
  `clock_timestamp()` after the admission locks. It authorizes nothing by
  itself: every use reruns admission.
- **Owner-read audit.** `gmail_read_audit_events` (not `content_access_logs`,
  whose B11 CHECK forbids owner = viewer): owner, actor (`= owner` except a
  `delegated_read`, which names its delegation), connection/Project (SET NULL),
  `agent_read | digest_read | delegated_read`, Run and Agent, item count,
  truncated, request id, time — never query text, headers, snippets or bodies.
  Each reader inserts it in its release transaction and releases nothing when
  that fails. Owner-only list, delegated reads of the owner's mail included:
  `GET /api/v1/sources/gmail/read-audit`. Pruned with `content_access_logs` by
  the same retention task and setting (`pruneContentAccessLogs`).
- **Nothing at rest.** No Job, operation result, event, SourceItem, cache table,
  file or shared push holds mail; audit rows hold ids only; errors and logs
  carry fixed `gmail_*` codes only (`server/test/gmailMailReadDb.test.ts`).
- **Web UI** (owner only). The [typed Gmail client](../../apps/web/src/api/gmail.ts)
  uses `apiTransport`, protocol schemas for Gmail response bodies and an
  AbortSignal. Space-scoped calls name the Space. *Connections*: the account
  Connectors page's [GmailConnectionsCard](../../apps/web/src/modules/sources/gmail/GmailConnectionsCard.tsx)
  uses `gmailConnectorApi` for `POST /api/v1/me/connectors/gmail/:connectionId/disconnect`
  and `DELETE /api/v1/me/connectors/gmail/:connectionId` (forget). Both send
  `connected_at` without Space context or a core idempotency key. The card lists the
  person's connections, starts OAuth (connect / reconnect for a non-active row)
  and shows Google's URL as a "Continue to Google" link the person clicks —
  never an automatic redirect, and only when `gmailConsentUrl` (`api/gmail.ts`)
  accepts it: exactly `https://accounts.google.com/o/oauth2/v2/auth`, no
  credentials or written port (even `:443`/`:0443`, checked on the raw
  authority before URL normalization); anything else shows `consent_invalid` and no link; `configured:false` explains that an instance
  administrator configures the server and offers no secret field. Disconnect
  confirms that it is local only and then links `GMAIL_MANUAL_REVOCATION_URL`;
  forget is offered for non-active accounts. Both use the account transaction
  described above, with cross-Space effects when the shared writers run.
  The callback shows a fixed result once and removes it from the URL.
  The Project access dialog applies explicit
  additions and removals in one transaction through the core consent repository.
  Removing a Project revokes that mailbox's consents and delegations there.
  Scheduled rules remain individually configured for their purpose. *Monitoring*:
  `modules/sources/gmail/GmailMonitorsCard.tsx` in Connectors under the selected
  Space's Gmail rules:
  pending drafts (Accept / Decline through the ordinary proposal decision; read
  from `GET /sources/gmail/monitors` `drafts`, because the generic Proposal list
  carries no payload — a card whose mailbox is chosen on it, `chooses_mailbox`,
  offers Decline and a **Choose mailbox** link to its Proposal detail, never Accept,
  here), the person's monitors per mailbox with criteria, status, match
  count, Pause/Resume and Delete (confirmed), a content-free check line (push
  or scheduled, last/next check, `baseline`/`recovering`, partial recovery,
  last error code) and recent matches as "Open in Gmail" links only. No Web
  surface shows mail text: Project Sources settings hold no private Gmail panel.
  *Scope and stale replies*: `modules/sources/gmail/useGmailScope.ts` aborts every call of
  a scope when it changes or on `invalidate()` and resolves late replies to
  nothing; list reads run on a named channel where only the newest
  call can land, so a refresh after a write is never overwritten by an older
  read. Every clearing refusal from monitor commands goes through one path per
  card (`clear`): it invalidates all earlier calls and removes monitors, the
  consent link and receipt together (a hidden 404 or `changed` then re-reads
  the list in the new generation); the card tags its content with person +
  Space, so old content disappears in the same render. 401/403/404 and the owner's own withdrawal
  (`reauth`, `inactive`, `changed`) clear shown content (`GMAIL_CLEARING_FAILURES`);
  rate limit, deadline and busy keep the same-scope page with a retry.
  Monitor status changes and monitor deletion use
  [`keyFor(intent)`](../../apps/web/src/modules/sources/gmail/useGmailScope.ts)
  to reuse a key within the same scope until `settle(intent)`. A second click
  on the same in-flight intent does nothing. After a lost reply, replay still
  requires current authorization. A deleted monitor yields a hidden 404 even
  with the original key.
  Nothing is put in localStorage, a query cache or Cache Storage (the service
  worker has no route for `/api/`, pinned in `src/__tests__/api-entrypoint.test.ts`).
  The Inbox opens a `gmail_monitor_matches` or `gmail_monitoring_health` pointer in Connectors with its Space selected
  (`modules/activity/activityPointers.ts`). `GmailMonitorsCard` lists every monitored mailbox, including
  one that only application updates use, and `ProjectGmailUpdates` shows the same status on the
  Project's applications (`GmailMonitoringStatus.tsx`). Both read it again every minute while visible and on return to the page;
  when that fails they say so.
  Tests: `src/__tests__/gmail-api.test.ts`,
  `modules/sources/__tests__/GmailConnectionsCard.test.tsx`,
  `modules/sources/__tests__/GmailMonitorsCard.test.tsx`; built-app fixture
  `src/__tests__/gmail-sources.browser.mjs` (synthetic APIs, both themes and
  locales, 390/1280 px, screenshots to `GMAIL_SHOTS`).

### New-mail monitors (Gmail V2 first version)

Code: `sources/gmail/gmailMonitors.ts` (rows, applier, owner commands,
wake-up, retention), `gmailMonitorProposal.ts` (Agent tool),
`gmailMailboxSync.ts` (sync), `gmailSyncRequests.ts` (wake-ups, retry floor,
reconnect resume), `gmailSyncContract.ts` (sync allowlist),
`gmailMonitorCriteria.ts` (matching), `gmailWatch.ts` (`users.watch`),
`gmailPush.ts` (push intake), `gmailSyncJob.ts` (Job), `gmailSyncPace.ts`
(check intervals, push evidence, quota pacing), `gmailMonitoringHealth.ts`
(status), `gmailMonitoringStatusTool.ts` (Agent tool),
`gmailMonitoringAlerts.ts` (owner notices); schema in `db/schema/gmail.ts`
and migrations `0020_gmail_integration.sql` and `0025_information_notes_and_automation.sql`
(including former steps `0035_gmail_monitoring_health` and `0036_gmail_sync_progress`).

- **Rows.** `gmail_monitor_rules`: owner, Space, connection (FK cascade),
  optional `project_id` (SET NULL; a context label, never an audience), purpose
  (≤ 280), fixed-field `criteria` (`from_any` address/`@domain`, `subject_any`
  phrases, `label_any` label ids; each non-empty field must match, any value
  within it; ≥ 1 criterion), `active|paused`, `active_since`, `proposal_id`
  (unique), match count. At most 20 per connection. `gmail_mailbox_sync_states`:
  one history cursor per connection (`baseline|ok|recovering`, `history_id`,
  `recovery_after`/`recovery_partial`, lease, `sync_requested_at`,
  `next_poll_at`, failures, last error code, durable retry floor
  `retry_not_before`, in-record progress `record_history_id`/`record_offset`,
  watch expiry and the watch renewal's own `watch_error_code`/`watch_retry_at`/
  `watch_failure_count`, last push received and when Google published it, `push_unconfirmed_since`,
  `monitoring_since`, unfinished scan `scan_history_id`/`scan_message_ids`, why a floor
  without a failure holds `quota_hold`). `gmail_monitoring_incidents`: one open problem per
  mailbox or application automation, for its owner's notice.
  `gmail_monitor_matches`: (monitor, Gmail message id) dedup ledger, ids only,
  pruned after 30 days with the content-access retention task.
- **Drafting.** `source.gmail.monitor.propose` (Agent tool, conversation
  allowance) is for a personal reminder. In a Project the Agent first checks
  `project.resource_grant.list` with `{}` and `monitoring.status.list` for shared work.
  A live delegated read, current Gmail offer, or live, paused or recoverable shared
  application rule returns `status: project_context` and `personal_card_created: false`
  before checking personal connections or reusing a previous card. No monitor was
  created. Only an explicit request for private reminders on one's own mailbox
  warrants `personal_reminder: true` to proceed in that case. For shared application
  updates the new-mail trigger and daily `fallback_check` belong to one rule.
  Delegated reading permits an authorized backfill and grants no unattended access.
  On the personal path the tool turns the person's words into criteria and inserts a private
  `gmail_monitor_create` proposal (visibility `private`, owner = instructing
  person, `project_id` NULL; the conversation's Project is only `target_project_id` in
  the payload). Admitted in the owner's own `manual` turn (`effectiveRunTrigger` +
  `scenarioOrigin`; not delegated, continuation or unattended) in (a) a conversation
  of a Project whose every reader reads it — their private one, a Room or the
  mainline (`ownerTurn`, the rule of digests and application updates; a Room
  roster member or Run grantee outside the Project refuses) — or (b) their own
  active private chat outside any Project (the ADR 0030 personal-write scenario,
  `ownerAloneOutsideProject`). (b) is the only fallback when `ownerTurn` refuses: it
  needs a conversation (a Run without one is none), active, with no Room, the Run and
  its conversation on no Project, and `runAudience` that person alone
  (`access/personAloneConversation.ts`). A Project conversation `ownerTurn` refused —
  Project access withdrawn, the conversation ended, the Run and its conversation on
  different Projects — is refused, never answered as private. Whether the owner
  alone reads is decided from what the conversation is, never its headcount: a Room
  or the mainline is shared even while they are its only reader, because whoever
  joins later reads its history (ADR 0018 §6), so it gets the shared result and card.
  `gmailMonitorScenarioAllowed` (the same check, also for a private conversation of
  a Project) stays the rule of owner-only answers. Anything else is `gmail_monitor_owner_turn_required`,
  whose message does not send the person to a private conversation. A monitor
  reminds only its owner wherever it was asked for, so a shared conversation's
  readers never receive a match. Reminders need an active connection only, no
  Agent read permission. "Every new inbox message" is `label_any: ["INBOX"]`.
  No Gmail request, no criteria in the tool result, and no proposal id in the
  summary the dispatcher persists as Run evidence; replay by Run + idempotency
  key returns the same draft. Where others read (`shared_conversation`), the
  result is the same whatever the owner's mailboxes, rules or the
  `mailbox_email` hint are — also when they have no Gmail connected at all: no
  address, mailbox list, existing rule, "not connected" or other refusal that
  would say anything about them. The personal card's mailbox is
  chosen on it (`mailbox_choices`, the owner's active connections when drafted,
  ≤ 20, possibly none): their only mailbox, or one a hint their own list confirms,
  is preselected; with none the card says to connect one and offers that in place
  (the Space's ordinary `POST /sources/gmail/oauth/start`, Google's consent page
  opened in a new tab on the owner's click), and when they come back the same card
  lists it. Only the owner reads the choice (`source.gmail.monitor.mailbox_options`:
  their active mailboxes in the card's Space now, plus any the card offered that is
  no longer active) and saves one active connection of theirs
  (`.select_mailbox`, adds it to `mailbox_choices`, records the identical monitor
  it would reuse, redraws the card; others: hidden 404). Every such card is chosen
  on the card (`proposalChosenOnCard`), so acceptance names the revision shown and
  no list entry can accept it. Where only the owner reads, no mailbox is "not
  connected" (`gmail_not_connected`), an ambiguous mailbox lists their addresses to
  ask which, and an identical active monitor is answered `already_active` without
  a card.
  Nothing is drafted or enabled twice: asking again in the same conversation for
  the same criteria shows the owner's pending card there (unless it no longer
  describes their identical monitor, which was paused, resumed or deleted since),
  under the new reply too: `proposal_card_placements` (migration 0038; Proposal,
  later Run, its tool call) lets that Run's turn project the same Proposal for its
  owner alone (`loadChatActionPreviewsByRunIds`, owner-only types only), so it is
  decided once and reads decided under both replies. The row is never written into
  Run events or messages (the call's evidence stays content-free and its generic
  action entry is suppressed for everyone), and a Run holding one is owner-only to
  oversight like the drafting Run; a replay of that call returns the same card;
  acceptance keeps an identical active monitor, and accepting the same card again
  or a second card creates none (the lookup runs under the owner's locks). A
  paused identical monitor resumes from now only when the accepted card said so
  (`existing_monitor_id`/`existing_monitor_status`); a card drafted before the
  owner paused it is refused (`gmail_monitor_card_outdated`) and the monitor stays
  paused. Asked explicitly for another one (`create_new: true`, ADR 0039 §3), the
  tool drafts a card of its own (no pending-card reuse; its retry is the call key)
  that describes no identical monitor, and its acceptance adds a separate monitor
  next to an identical one, never reusing or resuming it; each keeps its own match
  ledger, reminder pointer and pause, within `rulesPerConnection`, while the
  mailbox's sync stays the one shared fetch. The card text (stored `summary`, shown only to the owner) names the
  mailbox, what matches, who is reminded, and that reminders come from Rainver's
  own checks, real time only while Google push is proven, with no delay promised;
  the tool result tells the Agent never to promise real-time or a number of
  minutes and to check `source.gmail.monitoring.status`. The tool
  call itself is reduced at the ACP boundary (`runtimeAdapters/privateToolCalls.ts`,
  applied in both the host-thread and Run-event normalizers before anything is
  persisted, so also before the live turn stream polls it): its arguments,
  command line, output and error never reach `host_thread_events` or Run
  events — only the call id, status, kind and the action id as title — before
  the draft exists, on a refusal, and after. The person's own message keeps
  its Room read rules. The scenario
  check, the replay lookup and the insert run in one transaction after the
  owner's person lock and owner + Space mutex, so concurrent same-key calls
  produce one draft and the check sees any audience change committed first.
- **Confirmation.** The owner's own accept/reject (`/api/v1/proposals/:id/accept`)
  only. Like every owner-only Gmail card (`OWNER_ONLY_PROPOSAL_TYPES`: monitor,
  digest, setup, read delegation), it is never listed or decided by the Agent's
  `proposal.list_pending`/`proposal.decide` and never auto-accepted by an
  action grant; the apply service refuses it (hidden 404, nothing written)
  unless the person decides directly (`isPersonActingDirectly` →
  `ownerCardDecision`, `assertOwnerCardDecision`), and the monitor and digest
  appliers refuse without that flag too. The applier refuses
  anyone but the proposal owner (hidden 404; private visibility already hides
  it from others), requires the owner's active connection, sets `active_since`
  to the database time, creates the cursor row and queues a sync. With no
  other active monitor on the connection the cursor (re)starts at `baseline`.
  Decision authority is by identity: `gmail_monitor_create` is in
  `OWNER_ONLY_PROPOSAL_TYPES` (`ontology/entities.ts`), so the apply service
  names the proposal owner as its only decider (anyone else: hidden 404 on
  accept, reject and replay) and passes `private_owner_decision` to the
  `proposal.apply` gate, whose `proposal_apply_private_owner_allow` branch lets
  that owner decide as any active member (audit code `approved_private_owner`).
  The branch is reachable only for owner-only types, an active membership and
  no explicit `required_approver_role`; no other proposal or role changes.
- **Owner-only reads.** The content-access registry's `ownerOnlyPredicate`
  marks these proposals and the `gmail_monitor_matches` operational alerts as
  readable by their owner alone: `contentAccessSql` drops the space-shared,
  grant and Space-oversight branches for them, so generic proposal and activity
  lists, details, Home, decision candidates and every reader built on the
  content predicate hide them from Space owners and admins in any oversight
  mode. The Run that drafted such a proposal is owner-only too (the `run`
  declaration's predicate: a proposal of an owner-only type created by it, or
  shown again under it through `proposal_card_placements`), so
  its list entry, detail, trace, turn and turn stream, I/O and tool results
  deny oversight. Readers that bypass the predicate exclude them explicitly
  (`contentOwnerOnlySql`): the Home activity counts, the demotion-impact
  output list, internal activity evidence, capture filing (a match reminder
  is refused, 422). `ContentAccessService` lets only the owner manage an
  owner-only row and refuses any widening — visibility other than `private`
  or grants — with 409 `owner_only_content`. Chat action previews mark the
  draft card as decidable only by its owner: the turn read and turn stream
  show it only to that viewer (`actionPreviewsForViewer`; with no viewer only
  shared cards), and it is never snapshotted into shared messages.
- **Sync** (`syncGmailMailbox`, Job `gmail_mailbox_sync`, payload = connection
  id). Claim → fetch → settle, lock order person → owner + Space mutex →
  connection → cursor. Claim takes a 3 min lease only for an active owner,
  active connection and ≥ 1 active monitor or active application-update automation (ADR 0034; else records
  `gmail_authority_revoked | gmail_connection_inactive | gmail_reauth_required`
  and parks without any Google call, cursor kept). Fetch outside transactions
  through a Sources broker built from `gmailSyncRequestPolicy`: `history.list`
  (`historyTypes=messageAdded`, pages ≤ 5) or, for `baseline`/`recovering`,
  `users.getProfile` first and then one `messages.list q=after:<epoch>` page
  (40); then `messages.get format=metadata` (Subject/From/To) for ≤ 40 new
  messages, matched in memory and dropped. Every send rechecks person,
  connection, generation and lease. Quota: the account/owner groups plus a
  sync-only group (50/min, 1500/day); the message bound shrinks to what is left of all three. Settle (same locks, lease and generation
  unchanged): ledger insert `ON CONFLICT DO NOTHING` only for monitors still
  active *in the version the sync checked* (id + exact `active_since`; a pause
  and resume during the sync is a new version, so the old batch cannot remind
  about paused-period mail),
  match counts, one private content-free Inbox pointer per monitor
  (`OperationalAlertService`, kind `gmail_monitor_matches`, `project_id` NULL,
  payload monitor/connection ids and the new count), and the cursor (numeric,
  forward only) in one transaction — committed before any watch renewal. If any active monitor's id + version
  differs from the claim (accepted, or paused and resumed meanwhile), the
  cursor and record progress stay where they were and a follow-up reads the
  range again with the current versions. A sync that reaches its message or
  time bound stops at the last fully processed history record and requests a
  follow-up; when the bound falls inside one record (a record can hold more
  new mail than one sync reads), the record's messages are taken in sorted-id
  order, the position reached is persisted as in-record progress beside the
  unchanged cursor, and the follow-up resumes from it — the cursor passes the
  record only once all of it is checked; a failed retry keeps both and the
  ledger absorbs any overlap. Google
  404 for the cursor → `recovering` from the last fully caught-up sync minus 10 min (never
  before the oldest active `active_since`, ≤ 7 days); a further page or older
  gap is `recovery_partial`. Failures keep the cursor and set the durable
  retry floor `retry_not_before` (exponential, or the quota/cooldown retry
  time if later) and put back the request mark their claim consumed — unless
  a reconnect superseded the sync (connection generation changed): then only
  its lease is dropped.
- **Low quota and short time.** Before a sync starts, what is left of the three quota groups and any
  wait Google asked for are checked. Too little for one message (with a new scan's position
  and listing) puts the sync off without a Google request or a failure: the floor is set to when
  the quota or wait ends and the request mark stays. A dated scan (`baseline`, `recovering`) that
  the message bound, the quota or the time stops part-way keeps its first position
  and the ids of its one page still to read; the state and cursor stay, and follow-ups read exactly
  those ids, without listing again. Only when none is left does the cursor take that position, and an
  incremental check follows at once for what arrived since. The bounds stay: one page of 40
  ids, ≤ 7 days, beyond which `recovery_partial` is set. An application rule's own recovery
  (ADR 0034) keeps its rest in `gmail_digests.mail_recovery_message_ids` in the same way, starts no
  round before it is complete, keeps nothing of it once the rule is paused, ended or loses its consent, and takes turns with the mailbox's ordinary checks, so
  neither starves the other. A quota that another reader uses up during a sync ends it
  with what it has.
- **Retry floor.** Every wake-up honours `retry_not_before`: a push or monitor
  change before it only marks `sync_requested_at` and queues nothing; the
  heartbeat skips the row; a Job queued earlier finds the claim refusing
  (`waiting`, no Google call, mark kept). Once it passes, the heartbeat queues
  the pending request. A successful settle clears it, or sets it without a failure for a
  quota or for Google's wait (`quota_hold`).
- **Reconnect.** Reinstalling the same account on an existing row (inside the
  install transaction) clears authority error codes and their floor, keeps a
  Google rate-limit/quota floor, drops a lease still held by the old
  generation's sync, sets the next check to now and queues a sync when the
  connection has an active monitor; the cursor is kept. The superseded sync
  then can neither settle nor write its failure code or retry floor back.
- **Schedule.** The Sources heartbeat (every 30 s, `gmail_mailbox_sync_scheduler`)
  queues one Job per due cursor (`next_poll_at` passed or a request pending;
  never a second while one is pending, claimed or running). Already queued
  mailboxes do not consume the bounded sweep's candidate slots. Enqueue
  rechecks under the cursor lock to coalesce concurrent wakes. A push that arrives
  during a sync sets the request again, and the same Job follows up at once (≤ 3 times)
  while one is pending and no retry floor holds.
  | Situation | Next check |
  |---|---|
  | Push provably arrives | 5 min |
  | Push not set up, not yet proven, silent, expired or not renewed | 3 min |
  | Several monitored connections of one Google account | the interval × their number, ≤ 30 min (they share one quota) |
  | Two thirds of the day's sync quota used | spread over the rest of the UTC day, ≤ 30 min; pushes wait for it too |
  | Failed check | 1, 2, 4 … 30 min, or Google's later retry time |
  | Google asked the account to wait (any of its requests, also the watch renewal) | when that wait ends; pushes and follow-ups wait too |
  | Quota used up | when its minute or day window resets |

  These intervals apply only while the mailbox has an active monitor or an application rule
  without a daily catch-up (`gmailSyncPollWantedSql`); only such mailboxes count as peers. A
  mailbox wanted only by daily catch-ups (ADR 0034 §1a) is checked at the watch refresh
  (`gmailIdleIntervalMs`: 24 h with proven or no push, 1 h while push is set up but unproven), on
  each push and at the catch-up; quota spacing never shortens that wait, and its status is
  `daily_only` with no interval (`check_interval_seconds` null). That wait is only `next_poll_at`,
  never the floor: under the day's pace the floor (`quota_hold` `day`) is the spacing alone, ≤ 30 min
  and never past the quota's reset, so pushes, follow-ups and a rule that wants frequent checks
  again are held no longer than the quota needs (`gmailNextCheck`); Google's own wait (`cooldown`)
  is kept whole. Failure backoff, watch renewal and follow-ups are unchanged.
- **Health of a held or daily-only mailbox** (`gmailMailboxStatus`). A hold (`day` or `cooldown`)
  counts only until its floor; after it only a check still owed (running, requested or scheduled by
  now) is held up, so a leftover record is never read as late. A daily-only mailbox is judged by the
  work asked of it, not its day-long schedule: a wait is late once a held request waited past
  30 + 5 min, and failing syncs once their run has lasted 10 min (at least the last attempt's age
  plus the backoffs between the failures, `gmailFailingForMs`). Where others read
  (`sharedGmailMonitoring`), a daily rule without an interval names no cause: another rule's limited
  or retried checks look the same as a push fault. Push not set up on the instance is never retried;
  only a push set up but unanswered is asked for again about hourly.

  So mail whose push is lost is normally recorded within about 3.5 to 5.5 min. The
  shortest interval costs at most 480 `history.list` sends a day (2 Gmail units each).
  It depends on a running worker and on quota; it is not a guarantee. While a check fails or the
  account is limited, no interval is given to anyone (`check_interval_seconds` is null).
- **Push evidence.** A current watch proves nothing by itself. Google answers each
  `users.watch` with a push, so a successful renewal sets `push_unconfirmed_since`, and
  only a fresh push (published within 10 min and later than the last) sets
  `last_push_at` and clears it. "Later" compares Google's publish times alone
  (`last_push_published_at`); `last_push_at` is when this server received it. A slow
  earlier push or a clock difference therefore hides no new one, and a replay stays
  without effect after a reconnect, a restart of monitoring or of the server. Unanswered for 10 min, push counts as `unconfirmed`
  and the 3 min interval applies. The same mark is set when a scheduled check finds mail more
  than 2 min old that no push announced: Gmail's receipt time is compared with the last publish
  time (both Google's), and its age is taken on this server's clock by the delay of that push. The watch is refreshed daily, and hourly
  while unanswered.
- **Watch and push intake.** With `GMAIL_PUBSUB_*` configured the sync calls
  `users.watch` (fixed POST through the outbound guard, topic only) when none is current,
  under 24 h remain, the daily or hourly refresh above is due, or after a failed renewal
  once `watch_retry_at` passes; Rainver never calls `users.stop`. The renewal runs only after the increment is
  committed: that settle keeps (refreshes) the sync's lease, the renewal gets
  its own page deadline rather than what the increment left, and its outcome
  is settled in its own bounded transaction under that lease, which it then
  releases. Renewal outcomes are recorded on the watch fields only: a refusal,
  Google failure, uncertain send, quota wait, the renewal's own deadline or
  the single request's own 15 s deadline (`startGmailWatch` holds that signal
  and reports `timeout` whether or not the POST was dispatched, never
  `uncertain`) sets `watch_error_code` (`gmail_watch_refused|unavailable|uncertain|
  not_sent|quota_exhausted|timeout`), backs off `watch_retry_at` (at least
  Google's `Retry-After` on a 429, or a 503 that carries one, which also cools
  the account/owner/sync quota groups as the broker does for GETs and
  becomes the floor of the next sync), shows push
  as `renewal_failed`. Any other failed renewal leaves the checks on their schedule. Loss of authority in the renewal's recheck (person,
  connection, generation, lease, token) is rethrown, never reported as a
  watch outcome: the already committed increment stays, the sync reports
  `failed` and the row records the authority code. `POST
  /api/v1/sources/gmail/push` (body ≤ 8 KiB) accepts only an RS256 OIDC token
  from Google's JWKS with the configured `aud`, verified service-account
  `email`, valid `exp`/`iat`, and the configured subscription; it uses the
  notification's `emailAddress` to mark that mailbox's monitored connections
  and queue a sync. `historyId` is never stored or used as a cursor: it only lets a
  repeated or late push at or below the stored cursor queue nothing. 401 on any
  authentication failure, 204 otherwise, 404 when push is not configured.
- **Status.** `gmailMailboxStatus` judges each mailbox when it is read, never from a
  stored flag. `mode`: `off` (nothing needs new mail), `starting` (first check not
  finished), `realtime` (push `confirmed`, last check current and complete, neither limited
  nor failing), `scheduled`, `catching_up` (backlog or recovery), `delayed` (5 min overdue; or more than
  one failed attempt, or one nothing followed for 10 min, with the last success 10 min past the interval this
  mailbox has; or limited for over 35 min), `stopped` (reconnect needed). `push`: `not_configured`, `starting`,
  `confirmed`, `unconfirmed`, `renewal_failed`, `expired`. A quiet mailbox stays
  `realtime`: checks succeed and the daily watch refresh renews the proof. `quota_paced` and
  `cooling_down` say why checks wait. `cooling_down` ends when Google's time has passed, not at the next
  check. A request or scheduled check the wait held up is then still owed: until it is done the mailbox is not
  `realtime` and no interval is given, and 5 min without it is `delayed`. While checks wait or fail, the web and the
  Agent tool call none under way, also in `starting` and `catching_up` and beside an interrupted application rule.
  Health is judged from `monitoring_since`, set when monitoring
  (re)starts or the mailbox reconnects; a further rule on a monitored mailbox, or a new card for an active
  application rule (another Agent or model, also when it is the only rule), leaves it and the push evidence alone. The monitors and
  digest reads carry it for the mailbox owner, with the last success, next check or retry and the last push.
  Others see `GmailSharedMonitoringSchema` for a shared application automation only:
  mode, interval and who has to act.
- **Status in conversation.** `source.gmail.monitoring.status` (Agent tool, conversation
  allowance) answers "is it working, is it real-time?". It sends Google nothing, reads no mail,
  changes nothing and needs no Gmail read permission. In a
  conversation only the person reads, in a Project or not, it gives their own mailboxes,
  monitors and application updates in full. In a Project conversation others
  read, it gives the mode, interval and last round of that Project's rules, without address, counts,
  push or check times or other Projects. Either way other members' shared automations of the Project
  appear content-free, and the answer says that a private one would not be shown.
  Where others read, the person's own details never reach the model: the summary
  carries `owner_view` and the conversation shows them (only them) an owner-only
  panel under the reply, read live from `monitoring.status.mine` (further pages on
  "Load more"), where they also pause, resume or delete their monitors (the
  Connectors → Gmail owner card); after any such change the panel reads its list
  again, as many pages as were shown.
  Outside a person's own turn, or when a reader is outside the Project, it refuses
  (`gmail_monitoring_own_turn_required`). Other members' shared rules that a lost
  authorization or consent ended in the last 30 days appear as ended, with no
  time, address or count, and say whether their owner still has to reconnect or —
  once connected again — that only the owner sets it up again on their own new
  card; a replaced one is not listed. A mailbox connected
  only for on-demand reads or daily summaries (no check cursor), or monitored once
  and now with no active monitor or application update (mode `off`), is listed with
  `monitored: false`, judged by its connection first (refused, disconnected), then
  its open operator or temporary fault, then paused monitors, and only then as
  plain off; a once-monitored one keeps its last check times as history. It is
  never called monitored, and a refusal or operator fault is never hidden as
  "not a fault"; an open operator fault
  (refused client, unreadable credential) is named even while checks still pass on
  an earlier token. Mailboxes and the person's application updates are capped at
  20 and the Project's other automations at 50 (live first, then ended), and each
  capped section is named in `truncated`; `monitoring.status.list` reads the same
  state up to its own bound and pages through it. For every other kind of monitoring or schedule, the
  same turn uses [`monitoring.status.list`](../architecture/SYSTEM_ACTIONS.md#monitoring-and-schedule-status).
- **Notices.** `gmail_monitoring_health_scheduler` (Sources heartbeat) compares the same
  status with `gmail_monitoring_incidents` and writes one owner-private
  `operational_alert` per subject (kind `gmail_monitoring_health`, owner-only like match
  reminders), updated in place. The web shows it in the reader's language.
  Mailbox checks and application updates are separate subjects: a rule can be paused while its mailbox
  is checked for others, and a mailbox whose only rule paused is `off`. So the digest list
  marks the owner's rules that need them (`attention`: `paused` for a reason, `stuck`, `new_card`), and
  the Gmail page lists those apart from the mailbox status, with reason, next step and conversation.
  Their notice carries the fixed reason code and links to that list.
  | Problem | Announced after |
  |---|---|
  | Google refused the mailbox; an application rule paused for a reason | at once |
  | Checks late or failing (`delayed`) | 20 min |
  | Application mail waiting 30 min with no round finished | 5 min more |
  | Push set up but silent, expired or not renewed | 60 min |

  A worse problem replaces a lesser one. "Working again" follows ten minutes without it. A
  problem that heals by itself is not announced again within 6 h, but what the notice says stays
  true: a relapse in that time corrects "working again" on the same row at the next pass, without making it
  unread or bringing a dismissed notice back, and so does its next recovery. If it still lasts after the
  6 h, it is announced. Push not set
  up, a quiet mailbox, quota pacing, a manual pause, a disconnect, a withdrawn
  permission and an ended rule never raise one, and they withdraw the subject's notice silently, also one that
  says "working again".
  Pacing keeps checks at most 30 min apart; a used-up day or a wait of Google's that stops them for
  over 35 min is `delayed` and announced like any other delay.
- **Upgrade.** In migration `0025`, former step 0035 makes every monitored cursor and application queue
  due at once, shortens an old failure wait to at most 30 min (a Google rate limit or quota
  wait stays), and clears `last_push_at` and the last watch check, so push is proven again
  by the first watch after the upgrade. Former step 0036 adds the columns for the push publish time, unfinished scans and the
  notice's state, and takes a notice already written as being about the problem last announced.
  Cursors, ledgers and consents stay.
- **Push configuration: what is checked where.** Static configuration
  (`loadGmailPushConfig`, at start-up) checks the topic, subscription, push service account and Gmail OAuth configuration.
  The audience defaults to `PUBLIC_BASE_URL` plus the push path and can be
  overridden with `GMAIL_PUBSUB_PUSH_AUDIENCE`. Validation checks
  full Pub/Sub resource names, topic and subscription naming the *same*
  project id; the push audience is exactly this instance's push path (https
  outside local dev); the service account has a service-account address form.
  It cannot check which Google Cloud project the OAuth client belongs to (a
  client id carries a project *number*, not the id), that the topic exists,
  that `gmail-api-push@system.gserviceaccount.com` may publish to it, or that
  the subscription pushes to this audience as that account. Only a real
  `users.watch` success for a connected mailbox in that project — recorded as
  `watch_expires_at` with no `watch_error_code` — and a verified push arriving
  afterwards show the same-project setup works. That acceptance needs an
  authorized real Google project and mailbox; the repository's tests use a
  Google stub, and this batch did not perform it.
- **Owner surface.** `GET /api/v1/sources/gmail/monitors` (monitors, sync
  status, 50 recent match ids with Gmail links, and up to 50 of the caller's
  pending monitor cards as `drafts`; a draft whose mailbox is chosen on it is
  declined there or here, but accepted only where the choice is shown: its
  conversation card or its Proposal detail, which offers the owner the same
  `GmailMonitorMailboxChoice` and accepts on the revision it shows; the Proposal
  list links there as **Choose mailbox**); `source.gmail.monitor.set_status`
  (resume restarts `active_since` at now, so mail received while paused never
  reminds) and `source.gmail.monitor.delete` (ledger cascades). Forget of the
  connection cascades monitors, cursor and ledger.
- **Nothing at rest.** No subject, sender, snippet or body is stored or
  logged; Job results carry status, counts and fixed codes only
  (`server/test/gmailMonitorSyncDb.test.ts` scans the tables).

### Reading for the owner and results for the Project

Four permissions, each its own row. None is ever read as another, and none is
widened by a migration (`0058`–`0060`; `workDocsSourcesMigrationDb.test.ts`).

| Permission | Row | Given | Opens |
| --- | --- | --- | --- |
| Owner's own eyes | `core:gmail` `owner_only_read` | with the connection, written on first use | the owner's own turn, while exactly they read the answer |
| Owner's turns in a Project | `core:gmail` `on_demand_read` | the authorization below, or an earlier card | the owner's own turn, while every reader reads the Project |
| Organised results | `core:gmail` `project_results` | the authorization below, once per mailbox and Project | what is organised from the mail for the Project's documents; no mail |
| Members' reading | `gmail_read_delegations` | separately, unchecked by default | search and reading of the original mail |

- **Owner's own eyes** (`ensureGmailOwnerOnlyRead`). A call whose Run is read by
  exactly the mailbox owner writes the consent in its own transaction and goes
  on; nothing is asked. `liveGmailAgentReadConsents` admits it only while that is
  still so, at the call, each send and the release. It is not written where the
  owner ended Gmail in the Project since reads were last turned on
  (`gmailStoppedInProject`, `gmail_connections.agent_read_enabled_at`); a card
  asks there. It exists in the Space the mailbox is connected in; another
  Space's row comes when the owner first allows a Project there.
- **One authorization per mailbox and Project** (`allowProjectResults`). Asked in
  a conversation others read, on a setup card in a Project others work in, or in
  Connectors, it writes `on_demand_read` and `project_results` together. It is
  bound to the connection generation, not to an Agent, conversation or
  runtime, so another Agent, a restart and background organisation use it
  without asking. `project_results` counts only beside a live `on_demand_read`
  of the same mailbox, Project and generation (`mailboxesSharingResults`), so
  ending either ends it: whatever ends the reads ends the results row in the same
  transaction, and allowing reads again never brings it back (`endOrphanedProjectResults`).
- **Every request asks again.** Before each request to Google, pages of one
  search included, the current Run, consent and readers are checked
  (`gmailAgentReadAdmitsSend`): a reader who arrives midway stops the next one.
- **Asked for in a conversation.** Where a record is kept back for its mail, the note names whose
  mailbox it is; the owner's Agent may put up the setup card with `share_results`
  (`source.gmail.setup.propose`), which only the owner can approve.
- **Ending it while documents are written.** Revocation and the write of an
  organisation take the same consent rows (`lockProjectMailConsents`): what
  settles after an end has nothing of that mail.
- **What it changes.** Work documents judge each record by its sources
  ([Sources of a turn](project-work-docs.md)): with the permission a
  record resting on that mail is the Project's; without it the record stays with
  the owner, who alone sees which were kept back and why. Allowing it later lets
  what waited be judged again (`setProjectResultRelease`, at composition).
  Ending it returns waiting records to the owner; text already organised stays.
- **Earlier permissions.** An `on_demand_read` alone, and an earlier Project-wide
  delegation, stay what they were and share no results. Connectors shows such a
  Project as not yet authorized. A pending request frozen for reading only is
  refused as changed and asked anew.
- **Unavailable reads** name what the owner can do: `gmail_agent_read_off`,
  `gmail_reauth_required` or `gmail_not_connected`.
- Tests: `gmailAgentReadDb.test.ts`, `gmailRoomReadAcceptanceDb.test.ts`,
  `gmailApplicationUpdatesDb.test.ts` (`ADR 0033 §2`),
  `gmailConnectionDb.test.ts`, `projectWorkDocsPrivacyDb.test.ts`.

### On-demand Agent reads

See [ADR 0033](../decisions/0033-gmail-project-consent-and-private-delivery.md)
§1–4 and §6 for the Project-bound rules on the
[ADR 0030 sensitive-data path](../decisions/0030-plugin-agent-data-access.md).
Private digests and owner-sent sharing are under "Private Gmail summaries".

- **Opt-in.** `source.gmail.connection.set_agent_read` (owner, `public_api`,
  person → owner mutex → connection `FOR UPDATE`) sets
  `gmail_connections.agent_read_enabled` only on the target in the acting Space.
  Enabling requires `active` (otherwise 409 `gmail_connection_inactive`).
  The switch reads no mail. While it is on, the owner's own eyes need nothing
  more; a Project others work in needs its authorization. Disabling works in
  any state and [ends access](#personal-gmail-connections-connection-lifecycle-new-mail-monitors-mail-reads)
  for every Project on that connection, blocking later reads and releases
  even in running turns. Re-enabling restores no Project grant and lets the
  owner's own reading begin again (`agent_read_enabled_at`).
  A new connection starts on, as does one connected again after a disconnect,
  which clears the flag; a reconnect Google asked for keeps the owner's
  switch, and so do connections made while the default was off. Separately,
  [granting Project access in Connectors](../../server/src/modules/sources/gmail/gmailConnector.ts)
  uses `enableGmailSpaceConnection` to create or update each selected Space's
  row with the shared credential and the flag on.
- **Project-bound core tool** (`plugins/coreDataToolDescriptors.ts`, `projectBound`).
  The shared descriptor defines the consent ID and frozen pin. The Gmail broker
  callbacks are bound in `plugins/coreDataTools.ts`.
  Proposal drafting and conversation previews share the frozen-card wording
  in `sources/gmail/gmailCardText.ts`.
  Gmail's tools keep ADR 0030's pin, scenario table, consent row, release
  gate, taint and Agent-read log, but (1) need no isolation proof: the Run
  keeps the conversation's own selected runtime — CLI, Host (built-in or
  paired), native CLI login or ModelProvider, model — and is never selected
  for the model-only channel (`runPinsSensitivePluginTool`,
  `runPinsCoreDataTool` and `pluginDataFacts` skip Project-bound pins); and
  (2) admit a shared audience (`pluginDataEligibility`: the owner's own
  `manual` turn, or a digest's `scheduled` Run), but only while every reader
  of the Run reads the consent's Project (`audienceWithinProject`, at call
  time and in the release gate). The Gmail credential never leaves the server:
  the runtime receives only the bounded result of the broker's read.
- **Offered** (`gmailAgentReadAvailability.ts`, snapshot and every call): an
  active Session of a Project that is the person's own private conversation
  or a Room conversation (a Room or the mainline;
  `GMAIL_PROJECT_CONVERSATION_SQL`), and an active opted-in connection of the
  person. A chat outside every Project, another person's private
  conversation, and delegated, scheduled or system turns are not offered it.
  A private Project chat that may read gets `private` Runs
  (`directTurnVisibility`); its own Conversation container already isolates
  host state per Session, so no Project shares host state with another.
- **Tool** `source.gmail.mail.read` (`gmailAgentReadOperation.ts`,
  operation-core query): `{query?, max_messages?, page_token?, mailbox_email?}` →
  `{mailbox_email, source: recent_inbox|search, items[], next_page_token, truncated}`; each
  item is the message id, date, Subject/From/To/Cc/Date headers and plain-text
  body. Page size defaults to five, accepts Gmail’s maximum of 500, and
  continues with the returned token in the same turn. If the transport byte
  budget stops a page early, a signed cursor retains the unread message IDs
  and the subsequent Gmail page token. Resume uses the same mailbox, query
  and page size under the same Project consent. No query lists `labelIds=INBOX`; a
  query is sent as Gmail `q` with `-in:drafts -in:chats -in:spam -in:trash`,
  and any listed message labelled DRAFT/CHAT/SPAM/TRASH is dropped. Requests:
  `gmailAgentReadContract.ts` allowlist (`messages.list` with exactly those
  parameters, `messages.get format=full`), no redirects, one list and up to the requested number of message fetches, the
  existing broker, Google Retry-After cooldown, token refresh and authority recheck per send
  (`pageTransport` in `gmailMailReads.ts`), plus a per-send check that the
  consent is active, the owner is an active person who still reads its
  Project, and the Run is still running. On-demand Agent reads do not debit
  or enforce local request windows; other Gmail paths retain their policies.
- **Failed tool calls.** Transport failures for owner and shared reads include a fixed Gmail error code
  and the stage when known (admission, first-page listing, next-page listing,
  or message fetch). The tool result and Run diagnostics distinguish a Google
  HTTP response (with its status and an allowlisted reason when available), a
  network failure or refusal, a timeout, an unreadable response, and a repeated
  page token. Google response text, queries, page tokens, message IDs, and
  credentials stay out of the diagnostic. Consent and visibility denials
  retain their existing responses.
  A failed call delivers no partial page. Earlier successful calls remain valid.
  On a temporary network failure or timeout, the Agent can retry that page with
  the same arguments. Rate limits carry a retry time when known. If the page
  still cannot be read, the Agent reports incomplete coverage.
- **Consent** (`gmailAgentReadGrants.ts`). The call first checks the
  conversation's audience against the Project (below), then picks its mailbox
  (several opted-in → 409 `gmail_agent_read_mailbox_ambiguous`, listing the
  addresses only when the owner alone reads the conversation; a Room or the
  mainline gets the code alone, as does `gmail_digest_mailbox_ambiguous`) and
  names it as the policy decision's resource. Where the owner alone reads the answer the consent comes with the
  connection (above). Otherwise a missing consent is `operation_consent_required`; the Agent calls
  `authorization.request` and the turn waits (`waiting_for_review`). The
  request freezes owner, the conversation's Project, that connection, its
  generation and the purpose (`authorization_requests.consent_*`, migration
  `0020_gmail_integration.sql`). A core data tool's request exists
  only for the mailbox owner, in any conversation: listed
  (`GET /api/v1/runs/:id/authorization-requests`) and decidable by them alone;
  anyone else — other Room members, a Space owner with oversight — gets no row
  and a 404. The list projects each pending card for its owner
  (`consent_state`): `approvable` only while the Run waits for that request,
  the tool is offered in its conversation, the owner reads the frozen Project
  and the frozen connection is active, opted in and at the frozen generation;
  otherwise `ended`, or `superseded` for a card without a frozen binding.
  Approval rechecks each part live under the Project lock and writes exactly
  the frozen binding or nothing; the `authorization_request_reconcile` job
  then requeues **the same Run**, which continues the original request in the
  same conversation (no new conversation, message copy or navigation).
  Opt-out, disconnect, reconnect, re-authorization, forget, leaving the
  Project and account disable end a pending card in the same writer
  transaction (`policy/consentRequestLifecycle.ts`). Approval writes one
  `plugin_data_grants` row: `core:gmail`, scope `project`, read, sensitive,
  the conversation's Project, that connection and its generation, purpose
  `on_demand_read`, no expiry, and where others read the conversation a second one, `project_results`. Every later turn of the owner in any
  conversation of that Project reads under it without asking; another
  Project's conversation never matches (`liveGmailAgentReadConsents` requires
  the Run's Session and Project to be the consent's) and asks again; another
  person's Run never matches. It stops admitting when the connection is
  inactive, opted out or at another generation, and is ended (`revoked`) by
  the owner's revoke (Gmail card or Run panel), opt-out, disconnect,
  reconnect and re-authorization; removing the owner from the Project or
  disabling the account ends it in that writer's transaction. A conversation
  whose audience reaches beyond the consent's Project — or, with no consent
  yet, beyond the conversation's own Project, the owner included — refuses
  with 409 `gmail_agent_read_audience_outside_project` and is never offered a
  card (`pluginDataFacts`). The same audience rule is part of
  `gmailAgentReadConsentTarget`, so `authorization.request` writes no card for
  such a Run, a pending card stops being approvable (`consent_state: ended`)
  when a reader outside the Project joins, and confirming it then writes
  nothing (409).
- **Release gate** (audit transaction; the consent's Project `FOR SHARE` with
  the owner's member row → person → Run `FOR UPDATE` → Gmail mutex →
  connection → consent `FOR SHARE`): rechecks the owner's Project access,
  actor, that the owner is a reader and every reader reads the consent's
  Project, connection generation and opt-in, the conversation and the consent
  bound to that connection, then writes the Run's taint (`plugin_reads:
  core:gmail sensitive`: what the Run produces stays private, and it proposes no
  Memory from its output; work-document records are judged by source, above),
  an `agent_data_read_logs` row (`gmail_message` ids) and a
  `gmail_read_audit_events` row (`agent_read`, Run, Agent and the consent's
  Project, count only). A failure withholds the result.
- **Output and later turns.** The reply is the conversation's: a Room or
  mainline reply is a Room message for its audience; a private Run of the
  owner's private conversation is owner-only for every oversight mode
  (`OWNER_ONLY_RUN_TOOLS` applies to `private` Runs only). The read does not
  mark the conversation `sensitive_conversation` (only a plugin's sensitive
  read does): later turns keep the conversation's runtime. Independently of
  that, every later Run of the conversation inherits the read's taint at
  creation (`runs/repository.ts`, `conversationInheritance` /
  `persistConversationInheritance` in `runs/contextTaint.ts`), so the
  mail-derived history keeps its Project constraint on any Host: outputs are
  private and `memory.remember` / `memory.revise` refuse outright (`hasProjectBoundRead`; Memory is recalled
  in other Projects). Session reflection still creates no Memory proposal for
  a conversation an Agent read mail in. Other writes are not restricted by the
  read (ADR 0030 decision 7): each needs its own target authority.
  Mail-derived content copied out of
  the conversation keeps the constraint: a Room reference from it is fenced as
  `external_untrusted` and carries `source_project_id` and `sensitive_reads`
  in its provenance, and the owner's shared excerpt (C) carries the same
  fields on its message; `sensitiveConversationReads` reads both back, so
  every later Run of the conversation they land in inherits the read with its
  real owner, and an incomplete answer is refused or inherited conservatively
  ([rooms.md](rooms.md) §Thread References). The owner's excerpt records its
  list with `sensitive_reads_version: 2` and is refused
  (409 `gmail_summary_share_foreign_data`) when its source Run holds anybody
  else's data, a read whose owner is unknown or cannot be proven (an entry
  from before owners were recorded, judged as for references), or malformed
  read metadata (`runSensitiveReads`, the same rule references, inheritance
  and reflection use). Shared text without the version predates it and
  cannot be verified: the conversation holding it is incomplete. The excerpt
  also records its source conversation's other source facts (`source_facts`,
  `source_facts_version: 2`, as Room references do), and is refused with the
  same code when they cannot all be determined. These keys and
  `source_project_id` stay on the server: Room readers of the excerpt see its
  text and `shared_from` only. The Run page's data panel labels a Project consent "Only in
  this Project (its private conversations, Rooms and mainline)". The
  call's arguments and result never enter the Run's event logs
  (`PRIVATE_TOOL_CALL_ACTIONS`).
- **Management.** The connection list carries `agent_read_grants` (Project,
  name while the owner reads it, created, last use); the Access page card
  lists them with a confirmed revoke (`plugin_data_grant.revoke`). A
  digest's consent (`core:gmail_digest`, purpose `daily_digest` /
  `rule_digest`) is listed and revoked through the same
  `plugin_data_grant.list` / `.revoke`: the grant DTO's `purpose` admits
  every purpose the `ck_plugin_data_grants_shape` check stores, and the
  revoke answers with the revoked consent. The digest then reads as ended
  (`gmail_digest_consent_ended`) and the scheduler's next due pass (daily
  slot or a monitor hit) persists `ended` without a Gmail call
  (`gmailRoomReadAcceptanceDb.test.ts`). The Settings consent panel
  (`PluginDataConsentPanel`) lists these core consents as Gmail / Gmail
  digest with their Project (named via `projectsApi.get` only when it
  returns `current_user_can_read: true`; a limited answer or a 404 shows
  the fallback) and purpose (on demand, daily, monitor hits); ordinary
  plugin consents keep their Space / scheduled-Run scope.
- **Withdrawn hand-off and private check** (ADR 0033 §6). The earlier
  `source.gmail.private_read.request` and `source.gmail.private_check.request`
  tools, their proposal types, appliers, card projection and the
  private check table are removed (migration `0032`): no system
  action, policy entry, proposal type or conversation allowance names them. A
  model that still names either tool is reduced at the ACP boundary
  (`privateToolCalls.ts`).
- **Web.** The in-conversation consent card (`ConversationRunControls.tsx`)
  shows the frozen mailbox and Project to its owner and states the scope
  (every conversation of that Project, answers visible to the conversation's
  readers). Owner-only Gmail cards (`source.gmail.*`) never show the generic
  "continue to next step". Accepting or rejecting these cards completes the decision
  without dispatching a follow-up conversation turn (`ActionPreviewCard.tsx`).
- **Limits.** Whether the Agent recognizes a Gmail need is the model's
  judgment. The conversation's CLI and its model provider process what the
  Agent reads; that is the owner's stated choice on the card, separate from
  Rainver's Project boundary.
- Tests: `server/test/gmailAgentReadDb.test.ts` (real PostgreSQL, stub
  Google: offering in private/Room conversations, consent freeze and
  approval, reuse, every ending, release gate, and the acceptance on a paired
  remote Host's `codex_cli` with its own login: newest five bodies, a
  `superlinear` search and its body, another Project refused, an audience
  outside the Project refused, revocation),
  `server/test/gmailRoomReadAcceptanceDb.test.ts` (Room message → queue →
  launch on the conversation's own runtime → consent card in place → the same
  Run requeued → reads → Room reply; owner-only card; reuse; revocation; and
  the generic claim-refusal regression; audience before mailbox choice and no
  mailbox list in a Room; a reference's second hop keeps the real owner),
  `sensitiveConversationReadsDb.test.ts` (multi-owner, long conversation, old
  references, incomplete answers, ordinary sharing),
  `gmailWithdrawnToolsDb.test.ts`,
  `sensitiveRuntimeProfileDb.test.ts`, `GmailConnectionsCard.test.tsx`,
  `ownerGmailCard.test.tsx`, built-app fixtures `gmail-sources.browser.mjs`
  and `conversation-layout.browser.mjs`.


### Gmail summaries (digests)

In the owner’s own `manual` turn of an ordinary conversation of a Project — their
private Agent conversation, a Room or the mainline — `source.gmail.digest.propose`
creates an owner-only proposal (`payload.shared_conversation` for a Room). In a
Room or the mainline the owner must be a reader and every reader must read the
Project (`gmailDigestConversationAdmits`; otherwise
`gmail_digest_audience_outside_project`). The confirmation card, shown to and
decided by the owner alone, shows the mailbox, trigger, window and the
delivery conversation (a Room's digest is read by all its members). Daily digests run at the selected
local time and cover the interval from the previous covered boundary through
the scheduled slot. The catch-up bound is 24 hours or the duration of a longer
daily slot interval when local clocks roll back. After a missed slot the
scheduler can catch up through the current time and reports any earlier gap.
Their Gmail request uses only INBOX and server-set time bounds. Rule digests
take no schedule. The sync worker starts delivery after it commits new matches,
and the Sources heartbeat recovers pending deliveries. The heartbeat in
`scheduler/gmailDigestHeartbeat.ts` settles expired Project resource offers and
their tasks before admitting deliveries. Rule reads are restricted to the frozen
matched IDs and deduplicate delivered items.

Confirmation writes a standing grant and the digest together. Runtime admission,
each Gmail send, model release and private reply delivery recheck authority.
Only the delivery’s automation-origin Run can read; it runs on the
conversation's own selected runtime (its CLI, Host and login; acceptance in
`gmailMonitorSyncDb.test.ts` on a paired Host's `codex_cli` with its own login).
In a private conversation it is an owner-only turn (`queueUnattendedPrivateTurn`);
in a Room or the mainline it is one scheduled Room turn of that same conversation
(`RoomService.queueUnattendedTurnInTransaction` → `AgentGroupRunService` with
`unattended`: one recipient, `automation` origin, only `source.gmail.digest.read`,
also across a Work Context rebind), and the reply is that conversation's Room
message (`chatTurnFinalizer.ts`). No conversation is created. Drafting,
confirmation, start, the Run's claim (`checkRunExecutionAuthorization` →
`gmailDigestRunAdmits`), every Gmail send, read release and settlement use one
audience rule, `gmailDigestConversationAdmits`. A private conversation's reader
is its owner, and the Run must be owner-only. In a Room or the mainline the
owner must read the conversation through its own gate (`roomAudience`: an
active roster row plus Project readability, or a mainline's Project readers);
the rule never adds them as a reader. A Room's or the mainline's
readers are its Project readers (`roomAudience`), every active
`room_user_members` row, and, once the Run exists, the Run's own audience
(`runAudience`). The roster rows count because removing someone from a Project
keeps their Room row, and a Room Run's grantees come from that roster. All of
them must read the Project (`audienceWithinProject`). A Room that does not
qualify records `gmail_digest_audience_outside_project`. At start nothing is
queued. At claim the Run fails before launch. Before a send the read stops
before contacting Google. In every case the delivery settles as failed with
that code, stores no reply, keeps the frozen daily window for the retry, and
the digest stays active with a visible retry. Gmail text is untrusted and the read is the Run’s only tool. The reply
and the delivery ledger are committed together only after all pages release in
order and the Run succeeds. Partial replies are withheld. Daily retries restart
the same frozen window and preserve the coverage boundary. A window that exceeds
the Run’s read cap pauses immediately with a visible failure. Other delivery
failures pause after three consecutive failures. Explicit resume resets coverage
to the time of resume. The next daily window starts no earlier than that time
and never reuses the earlier failed window. Rule summaries include only hits
recorded at or after resume. Earlier failed delivery records remain available
as history.
Connectors → Gmail lists the same mailbox’s
on-demand consents and digests, including the next scheduled run, last delivery
and retry state, with pause and resume (`source.gmail.digest.set_status`) and
revoke (`source.gmail.digest.end`, which ends the digest and revokes its
consent). Daily summary time can be edited
in the existing time zone without renewed consent using the owner-only
`source.gmail.digest.set_time` action.
A scheduled summary can also be delivered on any recurring `ScheduleSpec`
(`gmail_digests.delivery_schedule`, step `0045_gmail_summary_schedule` of migration `0025`;
`local_time` is then null and `time_zone` is the rule's zone): asked for on the
card (`source.gmail.digest.propose` / the combined card's `daily_digest` take
`schedule` instead of `local_time`/`time_zone`; the card names the rule) or set in
place by `schedule.update` (`setGmailSummaryScheduleIn`, the `.set_time` semantics:
no new consent; one plain daily time is stored as the daily time again). A rule
may have any gap, a start or end, or be one later delivery (`gmailSummaryRule`; only
a rule that never runs is `gmail_digest_schedule_invalid`); after its last slot the
summary stays on with nothing due. A slot reached while a delivery still runs waits
for it. Each window still starts at `covered_until` (the
end of the last delivered one) and reads through its due slot, at least
`windowHours` and at least the gap since the rule's previous slot, so several slots
a day neither repeat nor skip mail and a weekly rule covers its week. `schedule.run_now`
sets `run_requested_at`: the next heartbeat delivers the mail since the previous
delivery up to its start, `next_run_at` stays, settlement keeps a slot still after
that window, and the scheduled delivery then starts where this one ended. The
request stands until a delivery whose window covers it is delivered, so a failed
one is retried (its frozen window, after its backoff) even when no slot is left
(a one-time or ended rule). Pause, a pause after repeated failures and resume
clear it; a rule summary (monitor matches) stays event-triggered. An interval
given without a zone keeps the summary's zone. A new time (`.set_time`,
`schedule.update`) or a request now keeps only the hard cooldown of an earlier
failure's backoff (`retryFloorAfterOwnerTiming`: 15 minutes after that failure);
a wait that is no failure (a busy conversation) and the mailbox's own sync pacing
and quota are unchanged.
Combined cards compare and freeze the rule (`replaces_delivery_schedule`). Ending or pausing a digest invalidates
its in-flight delivery, including a fully read delivery awaiting settlement. Migration
`0037_gmail_match_triggered_digests` ends any previously scheduled rule digests and expires their pending drafts. Immediate delivery needs fresh consent.

**Upgrade (scope reconfirmation in migration `0020_gmail_integration`).** Consents and
cards given under the earlier private, isolated scope are not widened: active
Gmail consents are revoked, pending consent cards expire (their Runs cancelled
by the reconcile job), pending digest cards are superseded, unfinished
deliveries fail, and live digests pause with `gmail_digest_reconfirm_required`
while keeping their schedule, conversation and history. Such a digest cannot be
resumed or retimed (409) and is listed as paused, not ended; a new card accepted
in its conversation reactivates the same digest in place with the new consent
(coverage from the confirmation). Another conversation cannot take it over:
drafting there without its id lists it only as delivering elsewhere
(`gmail_digest_target_ambiguous`, `not_listed_elsewhere`), and a card from there
naming no digest is a new, independent one (ADR 0039 §3) that leaves the paused
digest and its history as they are. An ordinarily paused digest whose consent
has ended is likewise left as it is beside a new one; it is no candidate to
change (its permission ended) and the owner ends it. Tests: `gmailMonitorSyncDb.test.ts` (upgrade
and re-confirmation), `gmailRoomReadAcceptanceDb.test.ts` (mainline digest from
draft to scheduled Room reply, and the later turn's refused Memory and Task;
daily and monitor-hit digests in a mainline and a limited Room; a member removed
from the Project but left on the roster refused at start, claim and before a
send; ordinary roster removal, where a removed member no longer counts and an
owner removed from the Room is refused at start and claim; an ordinarily paused
digest whose consent ended replaced by a new card; a Work Context rebind keeping only the digest read; 0040 with a pending
consent card and an in-flight Room delivery, and re-confirmation in the original
versus another conversation),
`GmailConnectionsCard.test.tsx`.

#### Several tasks of one kind (ADR 0039 §3)

A Project, mailbox and kind (daily, rule, application) hold any number of
independent digests and automations, identical ones too
([ADR 0039 §3](../decisions/0039-project-collaboration-scheduled-work.md#3-independent-tasks));
step `0052_gmail_independent_digests` of migration `0025` dropped `uq_gmail_digests_live`.

- **Targeting** (`gmailTaskTarget.ts`, `resolveGmailTaskTarget`). The propose tools
  (`source.gmail.digest.propose`, `.application_updates.propose`, each part of
  `source.gmail.setup.propose`) take `digest_id` (change that one) or
  `create_new: true` (another one); both → `gmail_digest_target_conflict`. A
  request naming none creates the first one; while one or more exist it drafts
  nothing and answers `gmail_digest_target_ambiguous` with `candidates`
  (`digest_id`, status, schedule, whether it delivers here, set-up time). A digest
  ended by a refused authorization that still owes a card is offered as such
  (`needs_new_card`) and, when it is the only one, set up again from it
  (`rebuilds_digest_id` → `rebuilt_from_digest_id`). In a conversation others read
  only the owner's tasks delivering there are listed; the rest are counted
  (`not_listed_elsewhere`). An id of an ended task, of another mailbox, Project,
  kind or person is `gmail_digest_target_not_found`. `schedule.update` drafts
  with the row it addresses.
- **Acceptance** writes a new row for a card naming none (never a change of
  another) and changes only `replaces_digest_id`, at its frozen version; a
  rebuild is refused once its ended task is already set up again. Concurrent
  changes of one task: one applies, the other is `gmail_digest_changed`;
  concurrent new cards: one task each; a decided card is no longer pending, so a
  retried decision adds nothing (`uq_gmail_digests_proposal_kind`).
- **Consent per task.** Each task's `core:gmail_digest` consent carries
  `plugin_data_grants.subject_id` = its digest id (`ck_plugin_data_grants_subject`;
  null for the reusable on-demand read scope), so ending, pausing or revoking one
  never touches another's; the active-consent index includes the subject.
- **Each by its own id**: `.set_time`, `.set_status`, `.end`, the Project
  `project_set_status` / `project_set_schedule`, run-now and the `schedule.*`
  tools address one row; the status lists show every row and, where several
  of one kind share a mailbox and Project, when each was set up
  (`gmailDigestHasSiblings`).
- **Shared sync, effects once.** The mailbox sync stays one per connection and
  records new mail for every automation (`gmail_digest_mail_items` per digest);
  each automation runs its own rounds in its own execution conversation.
  Application facts are keyed by their business effect
  (`application_mail_facts_source_key`: Project, application, message, effect),
  so the same effect from a second automation is `replayed` and writes and posts
  nothing again, while a different effect of the same message is recorded.
- **Many-to-many.** A mailbox may update several Projects and a Project's
  updates may come from several mailboxes (ADR 0040 §2); each rule is isolated
  to its own Project and consent.

Tests: `gmailApplicationUpdatesDb.test.ts` ("ADR 0039 §3": identical summaries
and automations, targeting, management by id, concurrent decisions, members
kept apart, facts once across two automations), `gmailMonitoringStatusDb.test.ts`
(owed vs. rebuilt), `gmailRoomReadAcceptanceDb.test.ts`, `GmailConnectionsCard.test.tsx`.

#### Sharing a private Gmail summary

The human-only `source.gmail.summary.preview` query and `source.gmail.summary.share`
command both use the [`source.gmail.summary.share` policy](../architecture/POLICY_ENFORCEMENT_INVENTORY.md#wired_direct-action-inventory)
([ADR 0033 §6](../decisions/0033-gmail-project-consent-and-private-delivery.md#6-in-place-reads-and-inherited-scope)).
Both require an assistant message from the caller's private Run in their own
active, non-Room Project conversation. For that Run, `agent_data_read_logs` must
record `source.gmail.mail.read` or `source.gmail.digest.read` with the caller as
owner. The caller must still have Project read access and active membership in
the destination Room. Both the Room and its selected conversation must be
active and belong to the source Project. These checks also apply to the mainline.

Preview sends only `source_message_id`, `room_id` and `session_id`. The edited
excerpt stays in the dialog. The server returns Room readers' display names
and an `audience_version`. Preview and new posts both call `roomAudience` without
`sessionId`. A limited Room includes active Room members who can read the Project.
The mainline includes all Project readers. The list may include people excluded
by a [frozen conversation audience](rooms.md#conversation-audience). Sharing
does not expand their access.

The version is the SHA-256 hex digest of the JSON serialization of
`[source_message_id, room_id, session_id, sortedReaderIds]`, where the last
element is the sorted array of Room reader IDs. Display names do not affect it.

Post adds the edited `content` and reviewed `audience_version`. For a new write,
the server rechecks the source and destination under lock, recomputes the
version and rejects a mismatch with HTTP 409 `operation_conflict`. Even with
a matching version, the server refuses to post if it cannot verify that all
sensitive reads belong to the caller or determine all [source conversation
facts](#on-demand-agent-reads). This refusal carries the same 409 with
`error.metadata.code` set to `gmail_summary_share_foreign_data`.

Before inserting a new post, `addRoomUserMessage` calls `getRoomConversation`
to check that the poster can read the selected conversation. If the poster
lacks access, the share command returns a hidden 404. Preview and receipt
replay skip this check. On a successful new post, the
transaction records the excerpt as the owner's own Room message with
`shared_from: private_gmail_summary` and the provenance described above. It
starts no Agent Run. When a retry matches a successful receipt, the executor
rechecks access to the stored result and returns it without recomputing the
audience or posting again.

[GmailSummaryShare](../../apps/web/src/modules/sources/gmail/GmailSummaryShare.tsx)
checks only the HTTP status and top-level error code. For either 409 above it
keeps the edit, discards the share key and reader list, shows the audience
change warning and requests a fresh preview. If preview fails, the owner can
reload the list. Once it loads, the owner must review it and click Post again
with a fresh key. Refreshing cannot resolve a source refusal. Other posting
errors show a generic failure and an unchanged retry reuses the key.

### Automatic application updates (ADR 0034)

The optional `item_progress` effect requires a new visible approval or a
previously approved item-enabled rule for a one-time backfill. Direct and
combined replacement cards inherit omitted effects only under a live grant
for the current mailbox generation and Project. A new grant defaults to
standard facts without item projection. Replacement still requires approval.
The acceptance transaction rechecks the inherited grant ID and live consent,
including for a combined card. Omitted effects preserve inbox-only and
contact scope on earlier live grants.
Automated requests for references and supplements survive acceptance.
A renewed completed request replaces the due date, clearing it if absent.
An outstanding date conflict or human edit goes to private review. Use the
existing owner read and backfill selection for older threads. The private
message decision key includes the request subject so success for one
document cannot hide a conflict for another. Direction is checked against
the released message. Only `sent` accepts outbound mail. See
[the item approval](../decisions/0034-gmail-application-updates.md#5a-explicit-project-item-approval).


#### Project-owned rules (ADR 0040)

A rule set up on a member's Project offer is the Project's (`gmail_digests.ownership='project'`;
`created_by_user_id` / `updated_by_user_id` are audit only). It runs on the offer and a per-rule
derived consent, never on its creator's rights, so a departing creator or modifier stops nothing.
A reader may offer their own mailbox (naming the one Agent that processes its mail,
`execution_agent_id`) and read the results; only editors the offer covers create and manage rules,
through `decideWorkAuthority` (`access/workAuthority.ts`; an offer's member list binds Project-owner
level too). Mailboxes and Projects pair many-to-many: with several offers the editor names one.
`project_change` changes a rule's effects or sent-mail coverage: within the offer as a new version
at once, beyond it as one owner request frozen at the current version while the old version keeps
running (`applyApprovedProjectRuleChange`; a stale approval refuses `gmail_digest_changed`).
Personal commands and cards never touch a Project rule (`gmail_project_rule_not_personal`), and the
personal digest list marks one `ownership: "project"`. `waiting_on` records a lost dependency:
`gmail_connection_unavailable` (disconnect, refusal or reconnect; the same account's return with
reads on resumes it, `resumeProjectRulesOnConnection`) or `gmail_resource_authorization_ended`
(offer revoked, expired or narrowed, owner left or reads off; paused, never auto-revived; an
editor resumes it under a live covering offer). A revocation outranks a later disconnect, and a
run fault outlives a reconnect and an editor's resume, also one asked while the mailbox is disconnected;
a manual pause outlives a reconnect. `projectRuleBasis` is the one basis check at due
selection, manual check, catch-up, delivery start, every mail read and every Gmail send within one,
review flags, fact writes (`projectRuleWriteAdmitted`) and the notice post; expiry is judged by the
clock, not the heartbeat. A lost notice conversation stops only the posting. An owner request's
approval (`lockApprovedGmailRequest`) relocks in creation's order and rechecks the mailbox and
generation, the requester's edit right, the requesting Agent, and the offer it was an exception to
at the same `grant_revision` (a request naming an offer without one is refused) with no new shortfall; a revoked, expired or changed offer is refused
(`project_resource_grant_changed`), never turned into a standalone approval. Only a request made with
no offer stands on the approval alone. Such an exception holds while its offer is unchanged; once the
owner edits the offer, the rule must fit it as changed. The same or less of what was approved needs
no new request. Any offer edit suspends the Project rules it no longer covers (Agent and model
included, a running round too); an editor's explicit resume adopts the offer's new Agent and model
(`rebindProjectRuleWith`), a reconnect never does. Forgetting a mailbox ends its Project rules with
`gmail_mailbox_forgotten` and detaches them (migration 0028, `gmail_connection_id` NULL only for
ended Project rules): their mail ledger, digest items and round message ids are deleted, their
content-free record and plugin facts stay, and a reconnect creates a new connection that nothing
points to. The owner's application-update list shows only personal rules; Project rules appear in
`project_automations` with the turn's Agent in their decisions and a `mailbox_tag`, a hash-derived
mailbox marker that the offer's `resource_label` also carries. An editor's own Gmail offer is
`can_use`. `project_check_now` sets `run_requested_at` (migration 0027) and moves no slot.
`stopped` ends a rule with `gmail_project_rule_stopped`. Personal rules keep ADR 0034 and are
owner-only. Code: `gmailProjectRules.ts`, `gmailProjectApplicationUpdates.ts`,
`projectResources/{grantAuthority,grants,kinds,gmailApplicationUse}.ts`.
The grant authority handles live scope and usage, while offer changes and
revocations also settle the affected tasks in the same transaction.
Request creation and listing live in `projectResources/requests.ts`. The
proposal composition binds approval handlers from
`projectResources/requestAppliers.ts`, including continuation through
`sources/goals/approvedSourceContinuation.ts` for a Following that has
received its Source owner's approval. Gmail resource writers share the owner
mutex and locked clock in `gmail/gmailOwnerLock.ts`.
The Project Gmail rule's live offer, consent and conversation checks are
defined in `gmail/gmailProjectRuleAuthority.ts` and reused at management and
execution boundaries.

Decision: [ADR 0034](../decisions/0034-gmail-application-updates.md), [ADR 0040](../decisions/0040-project-work-authority.md). Code:
`sources/gmail/gmailApplicationUpdates.ts` (Agent tools, the fact gate),
`gmailApplicationUpdateRuns.ts` (Run tools, instruction, pinned runtime, sync wake-up), the
`application` branches of `gmailDigests.ts`, `gmailMailboxSync.ts` and
`gmailDigestReadOperation.ts`; table `gmail_digest_mail_items` and the `gmail_digests` columns
`effects` and `runtime_binding` (migration `0021_application_correspondence_and_workspace`); the package side in
[PhD Application package](../architecture/OFFICIAL_OPTIONAL_MODULES.md#phd-application-package) (*Gmail application updates*).

- **Manual application backfill.** On an explicit request, search the owner's mailbox with
  `source.gmail.mail.read` and `prepare_application_backfill: true` on each relevant page.
  Call `source.gmail.application_updates.propose` with `backfill_read_mail: true` in the same
  launch. The card freezes up to 500 distinct incoming or authorized sent messages from those releases, including archived mail.
  Its owner can authorize those historical messages once. The server checks the original
  read grants again at acceptance and inserts missing ledger items with Gmail's receipt times.
  New cards disclose a recheck of selected done and failed messages at the same receipt time.
  They reset the selected attempts and retain existing review decisions and pending work.
  Previously drafted cards keep their original insert-only semantics. The private automation independently reads and verifies
  each new item. Identical active settings preserve the running delivery and its notices.
  After acceptance, the private owner conversation can pass the card ID as `backfill_proposal_id`
  to `source.gmail.application_updates.list`. Each selected message reports its ledger status,
  review reason and number of posted shared facts. A done item may have zero posted facts.
  For a member asking about another person's mailbox, the status tool and the owner-card
  refusal check the same live shares as the delegated read tool. They direct the member
  to the shared read when available, or to the owner's Gmail Project access settings.
  Application status uses `covered_until` for the start of coverage and `last_delivered_at`
  for the most recent successful delivery. A member who receives only Project status
  does not acquire private Gmail read provenance. Returning the owner's private
  automation details or backfill report still records that read.
  Audit rows from ordinary or earlier reads carry no selection. A fresh prepared search in
  the current launch is required. A shared conversation only sees the card handoff.
- **Setting up in conversation.** `source.gmail.application_updates.propose` (conversation allowance)
  drafts the owner-only `gmail_digest_create` card (`kind: application`, `effects`, `runtime_binding`)
  in the mailbox owner's own `manual` turn of a conversation of the Project whose readers all read it —
  their private conversation, or a Room or the mainline (ADR 0034 §2: the card then names its
  `audience` and the automation runs in the owner's private execution conversation) — when PhD Application is enabled for them, bound to the Project and they can edit it.
  Use this tool to update an existing automation for the same Project and mailbox on its
  existing connection. A new rule covers inbox and sent mail. On either setup
  path (`application_updates` on the combined card), a matching active grant
  can be reused. Pass `change_execution: true` without effects to open the
  Agent and model picker under the live grant. Changes to effects preserve
  mail coverage. Only `add_sent: true` requests extending an inbox-only rule
  to sent mail, effective after owner confirmation. Use a separate application
  card to preserve a different delivery audience.
  The owner confirms `contact` along with the allowed effects on the
  same card. Both incoming and outgoing correspondence can then create an email event for
  the matching application. `source.gmail.monitor.propose` drafts standalone keyword or
  label monitors. `source.gmail.setup.propose` can combine application updates with other
  Gmail options requested together.
  What it runs on is chosen on the card in two levels (ADR 0034 §3): it never refuses on the asking
  conversation's binding. A binding names the model chosen (`pinned_model`: the ModelProvider's model as its lease resolves it, or the
  value of the conversation's model option — a full id, an alias or `default` — or `default` for the runtime's own
  default without a picker, ADR 0034 §3). No configuration is refused for what it cannot prove; a binding frozen before
  cards said it launches as the conversation does (no `conversation_launch`, whatever its backend: a ModelProvider then
  isolated to its lease, or a runtime-native one whose mail was released only on proof of the answering model) is
  refused at acceptance by the card's own check (`gmail_digest_execution_unavailable`), an automation frozen on one is
  paused (`gmail_digest_launch_reconfirm_required`) until a new card is accepted, and every Run of it — queued, running
  or settling, with or without `model_channel` in its contract — is of an earlier rule (`applicationRunUnderCurrentRule`,
  `APPLICATION_RUN_CURRENT_SQL`): never claimed, read for, recorded from or settled (ADR 0034 §3). The card shows the mailbox, the facts it may
  record and the Agent and model. Acceptance (owner deciding directly) writes a new automation or changes the one
  the card names, with a `core:gmail_digest` consent of purpose
  `application_update` on the already opted-in connection, ensures the sync cursor (baseline when no
  other monitor or automation runs on the connection) and requests a sync.
  The [Agent gateway](../architecture/POLICY_ENFORCEMENT_INVENTORY.md#system-actions-and-agent-tools)
  uses `source.gmail.digest.propose` for the proposal and `source.gmail.application_updates.manage`
  for both `.list` and `.set_status`. All three require the same manual Project turn (`ownerTurn`).

- **Daily catch-up** ([ADR 0034 §1a](../decisions/0034-gmail-application-updates.md#1a-daily-catch-up-instead-of-frequent-checks)).
  `fallback_check` on `.propose` (or on the combined card's `application_updates`) sets when the
  rule looks for mail the new-mail trigger missed: `frequent` (default, every existing rule),
  `daily` at `local_time` in `time_zone` (validated IANA zone, else `gmail_digest_time_zone_invalid`),
  or `schedule` with any `ScheduleSpec` (an interval anchored when first set, several times a
  day, weekdays, month days, nth weekdays, cron lists, a start or end, or `once`: one check at a
  later time; stored in `gmail_digests.catch_up_schedule` with `local_time`/`time_zone` null; a
  rule without a further slot is `gmail_catch_up_schedule_invalid`; any gap is accepted). After a
  one-time or ended rule's last due check nothing is due and the automation stays off the
  mailbox's frequent checks (`gmailSyncPollWantedSql`: any catch-up rule replaces them; only a
  card with `frequent` brings them back): a push still wakes a sync, the watch is renewed on its
  own idle schedule (`gmailIdleIntervalMs`, each sync also looking for new mail), failed syncs
  retry, and other rules of the mailbox keep their checks; the card and the owner's status say
  so. A last slot reached while a check runs waits for it instead of being absorbed. Asking again for the rule in force (an interval without its
  own `anchor_at` keeps the stored anchor) is `already_allowed`.
  Alone on an existing rule under live consent it drafts a schedule-only `gmail_digest_create`
  card (`schedule_only`, `replaces_fallback_check`, private to the owner even from a Room or the
  mainline, no execution picker); an unchanged setting is `already_allowed`. Every card on an
  existing rule freezes `replaces_fallback_check` and `replaces_schedule_revision`
  (`gmail_digests.schedule_revision`, step `0043_gmail_application_schedule_revision` of migration `0025`), which
  every accepted schedule-only or full card moves; acceptance refuses (`gmail_digest_changed`) when
  the rule's card, its setting or that revision differ, so a card drafted at A is refused after
  A → B → A. Acceptance (`applyApplicationScheduleCard` → `applyApplicationSchedule`) then writes
  only `local_time`, `time_zone` and the catch-up columns; status, consent, effects, runtime
  binding and coverage stay, and a paused rule stays paused. A card that only adds selected mail
  (`backfill`) to the running rule and also changes `fallback_check` applies that schedule the same
  way in the same transaction, keeping its consent and the delivery in flight. In the combined
  card, `fallback_check` alone that equals the rule's current one (also when the rule is paused,
  delivers elsewhere or its runtime changed) adds no part and is reported in `not_changed` (paused
  rules: "stay paused") while every other part stays on the card; it never resumes, moves or
  re-binds the rule. Pausing to change it is wrong; the `set_status` description and the status tool's
  next step say so. `gmailApplicationCatchUp.ts` handles settings, card text and status.
  Step `0042_gmail_application_catch_up` of migration `0025` defines the `catch_up_*` columns,
  `ck_gmail_digests_catch_up*` constraints and partial index `ix_gmail_digests_catch_up_due`.
  The heartbeat task `gmail_application_catch_up_scheduler` calls `startDueApplicationCatchUps`
  in `gmailApplicationCatchUpWorker.ts` before the mailbox sync scheduler runs. At the slot
  (`nextGmailDigestSlot`, so DST and day boundaries follow the zone; a missed slot runs once) it
  starts the rule's recovery scan flagged by `catch_up_started_at`, from the last checked time
  minus 10 min (first: 24 h, never before `covered_until`) and requests a sync. The sync lets the
  mailbox's ordinary check go first, lists up to 5 pages of 100 ids within 7 days, skips ids already
  in `gmail_digest_mail_items`, records the rest once for the ordinary delivery, and sets
  `catch_up_last_at`, `catch_up_last_found` and `catch_up_partial`. A running failure recovery
  postpones it 5 min. Pause (by hand or by itself: its launch or runtime needs a new card, or a
  delivery settlement pauses it after three failures or model fallbacks in a row or a
  `gmail_digest_read_limit`), end, consent loss or a switch back to `frequent` drops it and its next
  slot (`GMAIL_CATCH_UP_STOP_SET`, or `gmailCatchUpStopSetWhen` guarded by the settlement's own pause
  decision so a settlement that does not pause changes none of it: the recovery window is cleared
  only when it is the daily check's, never the owner's own failed-delivery recovery); resume
  restarts coverage at the resume (paused-period mail: the owner's one-time backfill). Rows carry
  `catch_up` for the owner (`.list`, Project applications, `monitoring.status.list`'s `next_run_at`).

  `.list` returns the requester's own `automations` in this Space and Project (up to ten newest,
  including rules ended within the last 30 days), with authorization or failure code and earliest
  automatic retry time. In a shared conversation these rows omit the mailbox address, message
  counts (`mail_items`) and `recent` outcomes, including Gmail links and candidate application IDs.
  A backfill report request there fails with `gmail_backfill_private_results`. The Run records
  a sensitive `core:gmail_digest` read via `recordGmailDerivedRead` only if `ownerOnlyConversation`
  holds (no Room, owner the sole reader) and the result includes at least one of the owner's rules
  or a backfill report. The Run is locked `FOR UPDATE` before the Gmail mutex, without an upgrade.
  Separately, `project_automations` lists only other members' shared rules as below, in either
  conversation type. Those rows alone add no sensitive read. Guidance leads with shared rules
  when present and reports an empty view only when both lists are empty.

  `.set_status` uses the owner's digest commands to pause or end their own rule, including a
  shared one. Ending revokes consent. Changing another member's personal rule, wherever it
  posts, returns `gmail_digest_owner_only` (ADR 0040 §1); only Project rules take the editor
  checks below. Private rules always need a new owner card to resume
  (`gmail_digest_owner_card_required`). The generic `source.gmail.digest.set_status` refuses
  to resume any paused application rule (409) and the Gmail card offers no Resume for it.

  In the current code, an owner's repeat pause via the Agent's `.set_status` or the owner's
  `source.gmail.digest.set_status` calls `setGmailDigestStatusIn`. It leaves the application
  rule paused and clears `last_error_code` only for `gmail_digest_run_failed`,
  `gmail_digest_model_handoff_required` or `gmail_digest_window_incomplete`. Its owner can then
  resume it, subject to all other live checks below.
  [ADR 0034 §7](../decisions/0034-gmail-application-updates.md#7-review-and-settlement)
  requires a new owner card after repeated delivery failures and excludes manual resume under §8.

  These tools are decided by the live rule, consent and audience checks here; holding the mail does
  not restrict them. The scheduled delivery Run is offered only
  [`mail_fact.apply`](../architecture/OFFICIAL_OPTIONAL_MODULES.md#phd-application-package) and `.flag` as writes.
- **Project-level management ([ADR 0034 §8](../decisions/0034-gmail-application-updates.md#8-management-and-results)).**
  [Project operations](../../server/src/modules/sources/gmail/gmailProjectApplicationUpdates.ts)
  use `source.gmail.application_updates.project_manage` for the two human-only `public_api` actions.
  `source.gmail.application_updates.project_list` shows any Project reader shared rules,
  including their own. The Agent's `project_automations` excludes the requester's rules before
  applying the limit. Both queries select the 50 newest active or paused application rules
  enabled from a Room or the mainline (`notice_session_id`) in this Space and Project.
  [`applicationDigestConsentLive`](../../server/src/modules/sources/gmail/gmailDigests.ts) then
  retains only rules with the owner's live `application_update` consent for that exact Project
  and mailbox connection (active, opted in, matching generation, owner still an active member
  with Project read access). Each row includes owner, name, `mine`, status, effects, Agent and
  model, coverage start (`covered_until`), last successful delivery (`last_delivered_at`), latest
  round (status, finish time, code), `last_error_code`, `failure_count`, retry time for active
  rules and the caller's `can_pause`/`can_resume`. It omits mailbox address, message counts,
  per-message outcomes, Gmail links and ledger.

  The human command `.project_set_schedule` ([ADR 0039 §2–3](../decisions/0039-project-collaboration-scheduled-work.md))
  calls `setProjectApplicationAutomationSchedule`: an editor (the owner too) changes only a live shared rule's
  missed-mail check (`fallback_check`: daily, any `ScheduleSpec`, or frequent) at once, without a card, under the
  same locks and live consent as `.project_set_status`, through `applyApplicationSchedule`. Push, consent, card,
  facts, Agent and model, destination, pause and every other rule stay; `schedule_revision` moves, so a pending
  owner schedule card drafted earlier is refused. The output is `changed` plus the rule's description, never the
  mailbox. The `schedule.update`/`.set_status`/`.run_now` tools on a live Project rule of the turn's Project take
  the same path for whoever the work authority lets manage it (anyone else gets `schedule_not_manager`); a
  personal rule, wherever it posts, is changed only by its owner (its timing on their schedule-only card). `schedule.update` on an ended personal rule whose
  earlier Gmail authorization was lost (`gmail_reauth_required`, within 30 days, not replaced) drafts its owner's
  rebuild card (`confirmation`, the same destination and effects) in the owner's own turn; any other member gets
  `schedule_not_manager` and nothing is requested (ADR 0040 §1). Manually stopped and already-replaced rules are
  never revived. Reconnecting never restarts ended rules on its own.

  The human command `.project_set_status` calls `setProjectApplicationAutomationStatus` with
  `lockAuthority: true`. After the actor pin, `canWriteProject` locks the Project and caller's
  memberships `FOR SHARE`. The Agent's shared editor path already holds the Run `FOR SHARE`
  and passes `lockAuthority: false` for the same edit check. Both then lock the owner, Gmail
  mutex, connection `FOR SHARE`, digest `FOR UPDATE` and consent `FOR SHARE`. A personal rule is
  changed here by its owner only (`gmail_digest_owner_only`). Under live consent its manager
  may pause an active rule. Repeating a pause through this path preserves any
  existing reason. To resume a paused personal rule, the path checks that the current
  `last_error_code` is null and rechecks the owner's edit access, PhD Application enablement
  and binding, Project Agent membership and the owner's private execution conversation.
  `resumeApplicationDigestIn` keeps the same card (rule version), Agent, model and consent,
  creates or widens no grant and ensures sync as at acceptance. Coverage restarts at resume,
  skipping mail received while paused.

  Human API refusals (409, `error.metadata.code`) include `gmail_digest_project_edit_required`
  (viewer), `gmail_digest_consent_ended`/`gmail_reauth_required`, `gmail_digest_owner_card_required`
  (pause with a reason), `gmail_digest_applications_unavailable`, `gmail_digest_agent_not_in_project`
  and `gmail_digest_audience_not_owner`. Non-readers and commands targeting private rules or
  another Project or Space get a hidden 404. Ending, changing, reconnecting and revocation stay
  with the owner. See `gmailApplicationUpdatesDb.test.ts` ("ADR 0034 §8").
- **Project status.** The Applications board shows the signed-in mailbox owner's
  application automation for that Project using the existing owner-scoped Gmail
  digest API. It shows processing status, counts, the last delivery or error,
  Pause, and a link to the private execution conversation for records or changes.
  For the owner's own shared automation paused by hand it also offers Resume
  (`.project_set_status`). Below it, "Shared with this Project" lists other members'
  shared automations from `.project_list`, with the controls its `can_*` flags allow
  (a Project rule's managers; another member's personal rule is read-only). Both standalone and Project overview notices count a paused or
  failing shared automation as interrupted.
  The board requests `application_review_project_id` on the digest list. While
  the owner can still read that Project and the consent is live, the card
  lists the latest 20 messages kept for review, with a fixed reason,
  receipt time and Gmail link. The list comes from the existing review ledger
  and carries no sender, subject or message content.
  Connectors → Gmail keeps the mailbox connection, revocation and a
  compact link back to the Project's Applications board.
- **Recovery.** After a pre-prompt model-switch refusal, the next scheduled
  delivery reopens the owner's retained execution session on the same confirmed
  configuration. The failed launch never consumes a mail attempt. If repeated
  Run failures pause the rule, a replacement card can authorize a bounded scan
  under the same live mailbox consent. The lower bound is the latest successful
  delivery window or the live consent start, whichever is later. The worker
  reuses the Gmail metadata scan of up to seven days and one page, records
  missing messages once in the same ledger, and leaves other rules' history
  cursor intact. Applications shows recovery in progress or a partial scan.
  Manual pauses and replacement consents resume from acceptance. The recovery
  marker and queued ids settle under the active rule version before a new
  delivery can take them. An unmatched receipt stays in owner-only review.
- **Recording new mail.** The sync claims active automations with an active consent beside the
  monitors (version = accepted card and `covered_until`), records new INBOX messages and, if the
  existing application card confirmed it, SENT messages from their recorded confirmation time.
  SENT takes precedence for mail with both labels. SPAM, TRASH, DRAFT and CHAT are always excluded.
  A `pending` item stores ids and `received_at` only. The sync
  counts new items as matches so the Job starts due digests for the connection. The heartbeat, push
  intake and reconnect resume treat an active automation like an active monitor
  (`gmailSyncWantedSql`).
  Once the rule includes `contact`, the delivery handles correspondence before
  independent application facts. A prospective supervisor's reply can be a
  correspondence event even when it does not change the status or a deadline.
  Relevant mail with no unique application goes to review, including these
  correspondence-only replies. The read exposes reply hints from the headers,
  and attests an incoming `Auto-Submitted: auto-replied` message to its specific
  launch. An attested automatic reply can only be recorded as an automatic
  contact event or kept for review. An unambiguous out-of-office reply can also
  be classified by the Agent when that header is absent. Unrelated automated
  mail is still skipped. The change uses the existing contact effect, applies
  to later Runs where it is enabled, and does not replay settled mail automatically.
  New contact cards disclose structured progress (`correspondence_progress`). Record
  supported topics, proposal page cap and next step on the initial contact call or explicitly
  select `correspondence_only`. Automatic replies and older cards cannot include progress.
  Unrepresentable details and possibly incomplete historical replays go to private review.
- **Delivery.** `startGmailDigestDelivery` for this kind needs pending items and a passed
  `next_run_at`. After a successful delivery, the next scheduler tick can take an
  existing backlog. Once the queue is empty, the next round waits at most 60 s from that settlement
  (`GMAIL_APPLICATION_BATCH_INTERVAL_MS`), so mail arriving together shares a Run. Later arrivals never extend
  that wait. A sync that records new mail starts a due round itself instead of waiting for the heartbeat.
  At most one round of a rule runs at a time, none starts without pending mail, and failure backoff, quota and authorization checks still apply.
  Start refuses a conversation other than the owner's
  private one (`gmail_digest_audience_not_owner`), a changed binding or a model that no longer resolves to
  the confirmed `pinned_model`, or a binding frozen without one (`gmail_digest_runtime_changed`), pauses a
  binding confirmed before cards said it launches as the conversation does (`gmail_digest_launch_reconfirm_required`, ADR 0034 §3),
  refuses a confirmed model the runtime no longer offers (`gmail_digest_model_unavailable`; Claude Code leaves a
  saved model missing from the Host's possibly stale cached picker to the strict live session, which fails
  the turn if it does not apply it) as a visible retry,
  freezes at most `GMAIL_DIGEST_LIMITS.messagesPerCall` (10) pending IDs oldest first
  and queues the owner's private turn in that conversation
  with the confirmed session options applied strictly (`UnattendedTurn.pinnedSessionConfig`; no fallback
  to the runtime's default), workflow input `gmail_digest.kind = application` and
  `gmail_digest.rule_version` (the accepted card in force), `gmail_digest.pinned_model` and
  `gmail_digest.conversation_launch = true`, and only the tools of
  `APPLICATION_UPDATE_RUN_TOOLS` (also after a Work Context rebind, `gmailDigestRunTools`).
  Each new Run reads its entire batch with one call. The result reaches only a Run on the frozen runtime,
  session options and provider with nothing dropped, and only while its runtime reported no fallback
  (`applicationUpdateRunState`: the frozen configuration as a daily digest checks it, `digestRunOnConfirmedRuntime`,
  including the launch-bound provider model; no proof of which model answered is read or awaited, ADR 0034 §3). All of it is judged for the launch the tool request came from
  (`runs/runToolRequest.ts`: each launch generates its nonce first and issues its token with it, stored on
  the token's row in the same statement, `run_tool_identities.launch_id`; the Run tool route resolves a token
  only together with that launch, never the one the attempt names when the request arrives, and a row
  without one does not resolve) and only while that launch is still current: a request of an earlier launch,
  or of a new launch whose nonce is not bound on the attempt yet, is refused before its next Gmail send or
  withheld at release, and the release gate, fact and
  flag hold that attempt `FOR SHARE` until commit, so a relaunch waits. The release is logged for that
  launch (`agent_data_read_logs.launch_id`), and a fact or flag cites only a message released to its own
  request's launch: after a relaunch, mail an earlier launch read is no evidence for the new one. The Gmail page and the release share one end-to-end budget from the request's arrival
  (`GMAIL_DIGEST_READ_BUDGET_MS`, 55 s, inside the CLI/Host tool timeout of 65 s; the page deadline is
  whichever comes first, its own 60 s or the budget, and a page it ends is 504 `gmail_upstream_timeout`;
  the release transaction holds the budget's absolute deadline up to its commit boundary: every statement
  starts with `lock_timeout`/`statement_timeout` cut to what is left at that moment, so successive lock waits
  never add up past it, no statement is sent once it passed; at the deadline, or on the caller's abort —
  also one that arrived while its backend marker was read — the statement in progress is cancelled through
  the Gmail read control pool, a cancel unanswered within 2 s discards the connection instead of pooling it,
  and it commits no taint, read log, audit row or read progress once either ended); the release gate and each fact recheck it exactly; a
  provider-bound Run's lease is built only for exactly the contract's `pinned_model` and pinned to it. Once the runtime explicitly reports a fallback
  (`model_override_json.runtime_model_fallback`, ADR 0034 §4) the read refuses with `gmail_digest_model_fallback` and every
  further send, release, fact and flag is refused; settlement then posts neither the reply nor the delivery's shared
  results, fails the delivery with that code (no attempt counted, no message `done`, the failure count pausing it after
  three) and delivers one notice into the private execution conversation saying what had been handed out and cannot be
  taken back (`settleFallback`); a retried settlement of that delivery (the finalizer's retry) returns the same notice,
  unique per Run and keyed on the delivery's own code (not on the report still being readable), and changes nothing else. The report stops the round from its receipt (`runtime-adapters.md`):
  a release, fact or flag holds the Run row from its check to its commit and is rolled back at its commit boundary when
  this process received the report meanwhile (`stopAtCommitOnModelFallback`, ADR 0034 §4); one that committed first has
  handed out its result, which stays and is counted in the notice. Before
  the round is queued, a retained vendor session of the execution conversation that its last turn left on another model
  (a change to or from a configuration without a picker included) is switched in place when the conversation's rule
  allows it (`canSwitchRetainedSessionModel`) and otherwise reopened; one whose last turn reported a fallback is reopened,
  picker or not (ADR 0034 §4). Reopening is the owner's own context reset
  (`reopenRetainedSessionForChoice`: the thread locked, never while a dispatch holds it or on another person's Host,
  `resetConversationAgent` of that session), so no round fails on a held model switch; a picker alias the session
  already resolved is resumed as it is by the launch, full or not. Every read, send, fact, flag and settlement
  requires the Run's `rule_version` to be the automation's current card; accepting a new card fails a
  running delivery of the earlier version (`gmail_digest_rule_changed`) and leaves its messages pending.
  Settlement of a successful, fully read delivery
  uses `applicationMailReleasedToRun` to consider only mail released to the finishing launch.
  Earlier-launch-only mail remains pending. Migration 0025 adds per-delivery `processing_results`.
  The plugin host stamps each fact decision in the fact transaction, keyed by application,
  effect and deadline kind. The owner's private recent and backfill lists distinguish a new
  record, a replay, an unchanged value, an explicit no-update decision and unresolved work.
  A legacy done row without evidence proves no write. The automation uses the flag action
  with `no_update` for unrelated mail. This decision is launch-bound and cannot mask a fact.
  A stored conflict goes to review even if another effect succeeded. Missing decisions and
  unresolved revision conflicts use the message attempt counter: retry once on a fresh item,
  otherwise keep for review. Settlement warns the owner in the same transaction. The shared
  status remains content-free.  A
  frozen message carrying SPAM, TRASH, DRAFT, CHAT or SENT outside the card's coverage when the read
  fetches it is withheld from the Agent and settled by that
  release as examined and not eligible (`done`, reason `not_eligible`, shown without a reason), outside the
  Agent-read log, so no fact or flag can cite it and no delivery waits on it again. A frozen message
  Gmail answers with an explicit 404 (deleted for good) is skipped by the read (`goneIds`), never shown or
  released, and given up by that release (`failed`, `read_failed`, no attempt counted), so it cannot be
  cited, keeps no later batch waiting and never drives the automation to its pause; the same Run's other
  mail is read as usual. Only that 404 is final: a 5xx, 429 or malformed answer still fails the page,
  releases and settles nothing and is retried, and daily and rule digests still fail their page on a 404. A
  failed one counts an attempt only on each pending item actually released to a launch of the Run and gives one up at three (`failed`, `read_failed`); a launch that never started,
  or failed before it read that message, counts no attempt on it, only the automation's failure count.  A delivery ended by its rule
  (`gmail_digest_rule_changed`, `applicationRunUnderCurrentRule`: a mismatched card or model, or a Run or binding
  without the confirmed conversation launch mode, ADR 0034 §3) counts no attempt and no failure, and this is judged before the consent,
  so a disconnect meanwhile does not turn it into a failure; such a Run is not claimed
  (`gmailDigestRunAdmits`), the next start ends such a delivery still running (`stopDigestDelivery` keeping
  only `APPLICATION_RUN_CURRENT_SQL`) and the scheduler does not wait for it (`startDueGmailDigests` judges a
  running delivery by that same SQL). Stopping or refusing a delivery on this basis leaves recorded mail review
  flags, facts and audit records intact.
- **Writes.** `source.gmail.application_updates.flag` and `plugin.phd_application.mail_fact.apply`
  both require the Run of a running delivery under the owner's active application-update rule.
  [`lockedAutomationDelivery`](../../server/src/modules/sources/gmail/gmailApplicationUpdates.ts)
  checks the current rule, frozen runtime and model, and the request's still-current launch.
  A reported fallback blocks both through commit. `gmailDigestRunAdmits` must return the
  automation's own live grant and still admit the Agent and the owner-only private Project audience.
  The message must be frozen for that delivery, still `pending` or `review`, and
  [released](../../server/src/modules/sources/gmail/gmailDigestReadOperation.ts) to that Run and launch.
  `releasedMessage` requires a digest read log for incoming or sent mail with that message ID and
  `agent_data_read_logs.launch_id`. An automatic-reply marker alone cannot establish release.

  - **Review.** `flag` sets the item to `review` with a
    [fixed reason](../../packages/protocol/src/gmail.ts). The optional list accepts up to five
    candidate application IDs. The writer stores distinct IDs. For `conflict`, it first requires
    an existing `application_mail_facts` row with `outcome='conflict'` for the same Space, user,
    Project and source message. A revision conflict alone leaves no such row.
  - **Facts.** Only `mail_fact.apply` writes application facts. The plugin host checks enablement,
    Project binding and write access. [`authorize`](../../server/src/modules/plugins/operationRegistry.ts)
    uses `gmailApplicationFactAdmitted`.
    The target must match the automation's Project, `source.received_at` must equal the item's receipt
    time to the millisecond, and the card must allow the effect. A `contact` must match the logged
    direction. All other effects require inbound mail. Only an inbound contact may set
    `automatic_reply: true`. A logged automatic reply requires that setting. An inbound
    contact may also carry it without a logged marker. The
    [Applications package](../architecture/OFFICIAL_OPTIONAL_MODULES.md#phd-application-package)
    decides replay, revision and ordering under the application row lock.

    For facts alone, `onlyOwnProjectMail` requires Run taint with no personal Memory grants or
    non-instructing owners. Every plugin read must name the owner, including inherited reads.
    At least one sensitive `core:gmail_digest` entry is required. The helper skips further scope
    and grant checks on digest entries. Every other entry must be a sensitive on-demand `core:gmail`
    read with this Project's `gmail_scope.project_id` and a still-live grant for that owner and
    Project (`gmailAgentReadConsentLive` checks each distinct `grant_id`). The delivery, audience
    and launch checks above apply independently.

  - **Lock order.** For facts and other Project-bound Agent plugin commands, `resolve` takes the Project
    `FOR UPDATE` and its audience before the actor pin (person, Run `FOR SHARE`).
    `lockAgentProjectBeforeActor` leaves refusals to `authorize` and rethrows database errors.
    Both facts and flags take the launch attempt `FOR SHARE` → owner + Space mutex → connection
    `FOR SHARE` → digest `FOR SHARE`. Facts read taint `FOR SHARE` without upgrading the Run lock.
    Digest read release takes Project `FOR SHARE` → person → Run `FOR UPDATE` → attempt → mutex →
    connection → consent. Project-bound Agent plugin releases also lock the Project and membership
    before people and the Run, avoiding lock inversion with a concurrent command.
    [Agent Task and Board commands](../architecture/PROJECT_WORK.md#9-what-this-surface-does-not-write) take the Project
    after idempotency reservation and before the pin. A person's command holds no Run and a query
    takes no such lock before release.
  - **Ledger.** `plugin.phd_application.mail_fact.list` returns the owner's own rows for applications
    they can still read. `gmailApplicationFactsAudienceAdmitted` admits the owner directly or an
    Agent only in the owner's private conversation of that Project with the owner as sole reader.
    Release rechecks plugin enablement, Project access and binding. For Agents,
    [`releasePluginResult`](../../server/src/modules/plugins/releaseGate.ts) repeats the audience
    check under the Run lock and records a sensitive `core:gmail_digest` read for the owner.
    Even a ledger-only read keeps the Run's outputs private. The marker alone cannot authorize a
    fact. Event logs reduce the call like the automation's `.list` (`PRIVATE_TOOL_CALL_ACTIONS`).
- **Mail processing records** contain ids, times and codes. Settled items are pruned after 30 days.
  Recorded email events use the Applications contact history. Mail bodies and subjects stay out of
  that history and shared notices. Tests: `server/test/gmailApplicationUpdatesDb.test.ts`.

### Agent and model chosen on the card

See [ADR 0034](../decisions/0034-gmail-application-updates.md#3-owner-chosen-execution) and `sources/gmail/gmailApplicationExecution.ts`.

- **Two levels** (`applicationExecutionConfigurations`): a *configuration* is an Agent with one runtime profile; its
  *models* follow. Agents: the Project's Assistant first (so always on the first page), then the Agents on the
  Project's list that the owner can read, by link order; per Agent, each runtime profile `listOptions` offers the
  owner. A configuration that cannot run it at all carries its one reason and no models — judged once for it: first
  what holds for any model (for a ModelProvider configuration the checks below, `model_unresolved` among them), then the owner's own private conversation (`host_not_owner`,
  `host_offline`, `runtime_unavailable`); inactive Agent `agent_unavailable`, no profile `no_runtime` (a configuration
  without a profile). An available configuration's models (ADR 0034 §3): a ModelProvider configuration's lease model, or every value
  of the conversation's model picker in its order with the runtime's own name (a full id, an alias or `default`) plus a
  model saved for it in the asking conversation, or — without a picker — the runtime's own default (`default`, no model
  option); every listed model can be chosen. Models are listed 200 at a time:
  `omitted_models` counts the rest and `models_cursor` (`index.base64url(model listed last)`) lists them through the
  query's `models_of` (`agent_id`, `runtime_profile_id`, `models_cursor`; that configuration alone, checked by itself,
  `next_cursor` null) — keyed by the model listed last, so a model removed from the picker meanwhile skips nothing. The
  saved model (`selected`, and a selection's answer) is always listed first with its configuration when it falls past
  the first 200 (one more). When the model a cursor continued after is itself gone, no place is known to follow what
  was shown, so the answer lists that configuration's models from the first again (with the saved one) and says so
  (`models_restarted: true`); the card replaces that configuration's models instead of appending, so nothing is skipped
  (ADR 0034 §3). Nothing is collected or called for this: the picker is the Host's existing runtime options.
- **ModelProvider configurations (ADR 0034 §3)** are checked as production checks them (`providerConfiguration`):
  Profile admission `assertBackendModeBinding` (`provider_unsupported` when the runtime's catalog does not allow
  `model_provider` — Claude Code, Codex CLI and Gemini CLI are `cli_profile` only, so today only OpenCode qualifies —
  `model_unresolved` without an explicit model); the Provider's eligibility for the owner as conversations and routing
  judge it (`isProviderEligibleForUser`: enabled, granted to the Space, not someone's subscription, a usable key;
  `provider_unavailable`); the lease's own target, read as the lease reads the Provider (`providerLeaseTarget` in
  `runs/remoteProviderBinding.ts`, shared with `buildRemoteProviderBinding`: `provider_protocol_unsupported`,
  `provider_endpoint_missing` for a missing Claude-/OpenAI-compatible URL, the lease's resolved model). It now
  launches as the conversation launches it (no model-only channel, any Host and workspace mode the conversation can
  use); the credential-spend policy decision, the lease's own model and the resumed vendor session remain launch-time
  gates.
  The list is paged in that one order: at most 200 rows (a configuration and each listed model one each) and 50
  Agents a page, a configuration never split (a page always takes at least one), `next_cursor`
  (`phase.key.agent.row`: the next Agent's sort key — 0 Assistant / 1 Project Agent, its creation or first active link
  as 20-digit UTC microseconds, its base64url id — and its configuration index) continuing it through the query's
  `cursor`. Keyed, not an offset: an Agent removed from an earlier page between pages skips nothing after it; when the
  named Agent itself is gone the next one starts at its first configuration; the first page also shows the chosen
  configuration when it lies on a later page. The card's "Show more" appends pages.
- **One check** (`applicationExecutionCheck`): the default, the echo of the saved choice (`selected`), a selection and
  acceptance all ask it, for that one Agent by itself (never by its place in the list): the configuration's reason, else
  the model's, else `not_offered` (no longer offered, or — for a saved binding — no longer exactly that binding,
  `applicationBindingKey`). A card shows a saved choice only when acceptance would accept it.
- **Drafting** never refuses on the asking conversation's binding. Default: the existing automation's binding,
  else that conversation's, when it is still offered exactly (`applicationExecutionCheck`), else the first available
  model of a Project Agent on the first page, else the Assistant's, else none (`runtime_binding: null`). The tool result carries
  `execution` (preselected Agent name and model, `available_choices` models, `unavailable_choices` configurations,
  `more_on_card` when the list continues) and the card text says what runs, what is read, what may
  change and where results go. The card freezes the rule it changes: `replaces_digest_id` / `replaces_proposal_id`
  (the automation the request names by `digest_id` and its accepted card, or null for a new one; see
  [Several tasks of one kind](#several-tasks-of-one-kind-adr-0039-3)).
- **Choosing** is restricted to the owner's private `gmail_digest_create` of kind `application` or `gmail_setup`
  (`ownerCard`, otherwise hidden 404). The `source.gmail.application_updates.execution_options` query and a new
  `.select_execution` command both require a pending, unexpired card (409 `gmail_card_not_pending`). Selection also
  returns that error if the card is linked to an operation request. For a setup card without an application part,
  the query returns `applies: false` and the command refuses with 409 `gmail_card_not_application`.
  With an application part, both recheck Project read access (hidden 404), edit access
  (409 `gmail_digest_applications_unavailable`) and the asking conversation
  (owner alone or all current readers covered by the card, 409 `gmail_digest_audience_changed`).
  The query returns `scope`, `configurations`, `selected`, `next_cursor`, the card's `summary` when available and
  `card_revision`. Under `lockProposalTransitions`, selection rechecks the configuration and model, then revises
  the card in place (`revisePendingPayload`) without approving it or starting the automation. A 409
  `gmail_digest_execution_unavailable` includes `reason` only when known and different from `not_offered`.
  A combined card missing another part's `card_summary` cannot be redrawn (409 `gmail_card_outdated`).
  On a matching command replay the executor reauthorizes the request and audits the policy decision. For a stored
  success, `authorizeResult` repeats `ownerReads` (private card ownership and Project read access for an application
  part). The executor returns the recorded choice without rerunning selection or its status, expiry, edit,
  audience or model checks. Two choices racing on one card are taken one at a time (the second may be
  refused retryable, `idempotency_in_progress`); only the revision now on the card is accepted. Web:
  `GmailApplicationExecutionChoice.tsx`, one control for every decision entry: first "Agent and runtime" (available
  configurations; unavailable ones listed once below with their reason), then "Model" for the configuration shown (its
  unavailable models with their reason under it only). The saved choice is echoed on both levels. Picking another
  configuration posts nothing, clears the model and keeps Accept disabled (`gmailApplicationExecutionAcceptable`)
  until one of its models is saved and the card answers with its revision; Accept is also disabled before the card
  loads, while a choice is saved and while a further page or a configuration's further models load; only the latest
  request's answer is shown (a late load or a refused save reloads the card as it stands). A further page answering for
  another revision (a choice saved in another tab) adds its configurations and brings the card's revision, saved choice
  and text as they stand — adding the first page when that saved choice is not listed yet — and never undoes the
  owner's unsaved switch of configuration, judged when the answer is applied (a switch made while that first page
  loads is kept too); a saved choice counts as shown only while its model is listed; Accept sends `expected_revision`, and a refused accept reloads the card. Every decision
  entry: a Room or Project conversation card; the direct Agent chat (`ChatPanel.tsx`, no decision handler), where the
  application card is decided on the card itself like a standalone owner card; the Proposal detail
  (`ProposalDetailPage.tsx`), which shows the same choice to the owner and sends its revision. The Proposal list and
  Today offer no Accept for such a card (`chosen_on_card` on the Proposal DTO and the home summary,
  `proposals/cardChoice.ts`) and link to its detail instead; an ordinary summary card keeps its own confirmation.
  `chosen_on_card` also marks a Gmail monitor card whose mailbox is chosen on it: the detail and list pick the choice
  by type (`modules/memory/cardChoice.ts`) — its mailbox, never an Agent and model, and no execution options read.
- **Acceptance** requires the shown revision (`gmail_card_revision_required` without one; the proposal service
  refuses another with `proposal_revision_changed`), refuses `gmail_digest_applications_unavailable` (owner no longer
  edits the Project), `gmail_digest_changed` (the rule the card names is no longer at the frozen version: another
  card changed it or the owner ended it; a card naming none is always a new automation beside any others, ADR 0039 §3),
  `gmail_digest_execution_unselected` (nothing chosen) and
  `gmail_digest_execution_unavailable` (`applicationExecutionCheck`, with its `reason`; also applies to cards
  that lack the approved conversation launch mode under ADR 0034 §3), then binds the owner's private execution conversation to the choice for
  every card (private, Room or mainline) and requires the exact frozen binding. The asking conversation's later
  settings never affect the automation; its own execution conversation's do (`gmail_digest_runtime_changed`).
- **Running** (`queueUnattendedPrivateTurn` `projectAdmission: "project_now"`): the server-started turn of an
  application automation admits the Project's own Assistant (only that Project's; the person's own chat stays closed
  to it, `getProjectAssistantForUnattendedTurn`, Run created with `allow_system_assistant`), and requires the Agent on
  the Project's list now — never the private chat's rule that an earlier turn keeps an Agent admitted. Its start, its
  claim, every Gmail send (`gmailDigestRunAdmits`) and its release (link held `FOR SHARE`) check
  `gmailDigestAgentAdmitted`; refused: `gmail_digest_agent_not_in_project`. A private daily or rule digest runs on
  its conversation's own Agent with `projectAdmission: "conversation"` — that conversation's admission, exactly as it
  is drafted and accepted there (an earlier turn keeps a removed Agent admitted; no Assistant).
- **Combined card**: each part keeps its line (`card_summary`); the application part's choice redraws the whole
  card (`gmailSetupSummary`). From a Room or the mainline, new on-demand reading adds the card's audience text
  (`gmailCardAudienceText`) unless a part's line already states that same audience (a shared digest or full application
  part); a schedule-only part or a `not_changed` line names none, so the card still does. An automation is reused while its execution conversation still binds its confirmed
  configuration, wherever it was asked, and only when its binding carries `conversation_launch`: an earlier one
  awaiting a new card is drafted again and changed in place (ADR 0034 §3).
- **A non-Claude configuration** (ADR 0034 §3): any configuration the owner's conversation can run is offered and runs —
  Codex CLI on its own login with its picker's models, or an OpenCode profile bound to a ModelProvider (admitted through
  the public Provider and Profile commands) with its lease model. Its Run is an ordinary unattended private turn of the
  execution conversation, launched as that conversation launches its turns: no model-only channel is selected for it
  (`selectModelChannelLaunch` serves only ADR 0030 §4a's sensitive plugin pins), and its mail is released to the
  current launch on the frozen configuration — for a ModelProvider binding, the launch whose lease bound exactly that
  model (`model_override_json` `source: runtime_profile`); a lease for another model is refused before it exists
  (`gmail_application_model_required`). The vendor session rules in [ADR 0030](../decisions/0030-plugin-agent-data-access.md#vendor-session-isolation-and-reset-fencing) apply to every conversation: a
  vendor session an isolated launch held (`vendorSessionHeldIsolated`) is never resumed with network (admission retires
  it, `prepareHostConversationDispatch`; the launch refuses one admitted otherwise, `isolated_session_resume_refused`);
  a launch with network resumes only on the record, read in one statement (`networkedResumeVerdict`: an open thread's
  current pointer, or its Run's own parked session on the copy of its reporting launch's record, in this launch's own
  directory), judged again under the thread row's share lock when the launch is bound
  (`bindAttemptLaunchAfterResumeCheck`); Host resets retire parked sessions and fence late reports by generation, with
  parks serialized under the reset's advisory lock; isolated and networked launches keep separate CLI directories
  (`<provider>.isolated`, `<provider>.network`). Codex CLI cannot be bound to a ModelProvider
  (refused by Profile admission; a row written around admission is listed `provider_unsupported`); its native login is
  offered like any other. A card that promised an isolated ModelProvider launch requires fresh confirmation
  (`gmail_digest_launch_reconfirm_required`).
- **Explicit fallback** ([ADR 0034](../decisions/0034-gmail-application-updates.md#4-model-refusal-and-fallback)): the runtime's own fallback notice, as its adapter catalog declares it
  (`model.model_fallback_notice`), recorded on the Run (`runtime_model_fallback`), stops the round: later reads
  (`gmail_digest_model_fallback`), sends, releases, facts and flags are refused, and settlement (`settleFallback`) posts
  neither the reply nor the delivery's shared results, counts no attempt on the mail and delivers one notice into the
  private execution conversation naming what had been handed out and cannot be taken back; three such rounds in a row
  pause the automation. Nothing else is read as a fallback.
- Tests: `gmailApplicationUpdatesDb.test.ts` (`ADR 0036`, `ADR 0036 review`, `two levels`, `ADR 0036 §9: past 200
  models`, `a non-Claude configuration admitted through the public paths` — now on the conversation's own launch — and the
  `ADR 0037` cases: the conversation's picker with aliases, `default` and no picker; Codex CLI on its own login end to
  end; a model switched on a new card; an explicit fallback after mail and a fact were handed out, rounds until the
  pause; a legacy isolated ModelProvider automation paused and re-carded; `ADR 0037 §11`–`§12` and `§7 review` (commit
  boundary, alias and picker-less reopen through the Host adapter, combined card); a missing launch proof leaves
  review flags and facts intact at settlement or scheduler stop; through the Host adapter `ADR 0036 §11`
  (an ordinary launch never resumes an isolated session) and `§13`–`§15`), `sensitiveRuntimeProfileDb.test.ts`,
  `agentHostStateResetDb.test.ts`, `pluginDataAccessDb.test.ts`, `gmailMonitorSyncDb.test.ts`, `acpModelFallback.test.ts`
  (fallback notices only from the catalog, never inferred), `remoteHostCliAdapter.test.ts` (a notice frame recorded for
  its launch), web `gmailApplicationExecutionCard.test.tsx` (two levels, switching, saving, late answers, paging, more
  models, an alias offered under its runtime name, the direct chat), `GmailConnectionsCard.test.tsx`,
  `ProposalDetailPage.test.tsx`, `ProposalsPage.test.tsx`, Chromium `conversation-layout.browser.mjs` (Room card
  unchosen / configuration / chosen / switched, both themes and locales, 390 and 1280 px; Proposal detail and private
  chat echo both levels).
- Not verified live: no real Codex CLI, OpenCode or Claude Code process, Host daemon, ModelProvider upstream or Google
  mailbox ran, and no real fallback notice was observed (its titles come from the pinned adapter sources). The Host side
  is synthetic in tests: its reported installations and picker options, the launch binding (written as
  `bindAttemptLaunch` writes it for the adapter), option echoes and fallback reports. Whether a live runtime's fallback
  notice keeps the declared title is unconfirmed.

### Shared Project scope

See [ADR 0033](../decisions/0033-gmail-project-consent-and-private-delivery.md) (§8–9) and [ADR 0034](../decisions/0034-gmail-application-updates.md#2-private-execution-and-shared-results).

- **Application updates from a Room or the mainline** (`gmailApplicationSharedConversation.ts`). Drafting in
  the owner's turn there freezes `payload.audience` (readers now, Room or mainline; the card says later
  readers of the history read what is posted). Acceptance refuses a reader added since
  (`gmail_digest_audience_changed`), creates or reuses the owner's private execution conversation
  (`metadata_json.gmail_application_execution`), resolves its binding as the owner's own
  (`ensureApplicationExecutionConversation` → `resolveBinding` with the card's profile, then
  `saveSessionConfig`; a Room-only Host is `gmail_digest_runtime_unavailable`) and requires it to equal the
  card's binding. The digest's `session_id` is that private conversation (every ADR 0034 gate unchanged);
  `notice_session_id` is the enabling conversation. `operationRegistry.ts` records, after
  `mail_fact.apply` in the same transaction, a recorded non-replayed fact on a `project_shared` application
  into `gmail_application_shared_results` (label, effect, before/after, deadline kind; unique per automation and committed Applications fact ID), bound
  to the destination and card it was recorded under (`notice_session_id`, `rule_version` = the digest's
  `proposal_id`, which the Run's contract `rule_version` must equal; migration `0028_gmail_shared_result_binding`);
  settlement of a successful delivery posts up to 50 waiting results in a Room system notice
  (`postGmailApplicationNotice`) under the current `notice_session_id` and `proposal_id` — including one a failed
  delivery of the same card committed — and deletes unposted rows recorded for another conversation or card (a
  re-carded automation never carries them into its new Room), while the notice
  conversation's readers all read the Project (live, under the Session lock; start also checks it), and marks
  them posted (`posted_at`, `posted_delivery_id`, migration `0027_gmail_shared_result_posting`). Each row's
  application is reread and locked through the Applications package role when the notice is composed: one made private or
  removed since is deleted unposted and the label is the current one. Settlement and continuation both require
  Applications to remain effectively enabled for the active owner and bound to the Project. Plugin scope locks
  precede the Gmail mutex, and the binding stays locked through publication. On disablement or unbind, pending
  results wait for a later tick on the existing batch interval. The scheduler continues eligible rows in batches
  of 50, rechecking live authorization and audience even without new mail. It requires a surviving Run of the
  current card for the last successful delivery and uses that delivery's settlement time as the cutoff.
  A tick that advances the settled backlog uses the batch interval before taking more mail. If publication
  is blocked, pending mail follows its normal admission path. Migration `0029_gmail_shared_result_fact_identity` preserves
  historical rows and their posting markers. A legacy deadline with no stored kind keeps the generic label. `.list` in a conversation someone else reads omits the
  mailbox, per-message outcomes and links and records no derived read; `.set_status` works there too. Rows
  are pruned after 30 days.
- **Application updates on a mailbox offered to the Project** ([ADR 0039 §2](../decisions/0039-project-collaboration-scheduled-work.md#2-resource-scopes-are-independent-of-membership);
  grants in [Projects](../architecture/PROJECTS.md#project-resource-grants)). A writer the owner's
  `gmail_mailbox` offer covers sets up any number of application automations on that mailbox without a card
  (`source.gmail.application_updates.project_create`, `projectResources/gmailApplicationUse.ts`,
  `gmailGrantedApplicationUpdates.ts`). Each runs privately with the owner's Agent and model. Results post in the
  Project mainline, and the writer never reads mail. Beyond the offer, the create returns `state: "requested"`
  and the owner's `project_resource_request` card continues it once on approval. In `startGmailDigestDelivery`,
  `admitGrantedApplicationRun` only checks the offer at the old place, ending a task it no longer covers.
  `reserveGrantedApplicationRun` takes one of `max_runs_per_day` only after every other start condition
  (recovery window, pending mail, notice continuation, busy conversation), just before the delivery is created,
  and `recordGrantedRunStarted` counts it with the start. A capped start waits with
  `gmail_resource_grant_daily_limit` and `retry_not_before`. Ending the offer or the use ends the digest and its
  consent (`endGrantedApplicationDigest`).
- **One card** (`gmailSetupProposal.ts`, `source.gmail.setup.propose`, proposal `gmail_setup`). Each part is
  drafted by `proposeGmailDigest` / `proposeGmailApplicationUpdates` in draft-only mode and accepted by
  `applyGmailDigestCard` (and, for reading, the `core:gmail` `on_demand_read` consent after the approval's
  rechecks, with `project_results` where others work in the Project or `share_results` asks for it), all in one transaction; live parts are `reused` and none is asked again; nothing new → no card.
  A daily or rule digest is reused only when it delivers into this conversation by this Agent, at the asked
  time and time zone, and `digestRuntimeMatches` still holds; otherwise its part carries `replaces_digest_id`
  with the version it was drafted against (`replaces_proposal_id`, `replaces_local_time`), says what the digest is
  now, and acceptance locks that digest (`FOR UPDATE`) and changes it in place (time, time zone, session, Agent,
  binding, new consent; coverage and deliveries kept; a running delivery ended), or refuses 409
  `gmail_digest_changed` once it ended or its card or time differs from the frozen version — so of two such cards
  accepted in either order the stale one never overwrites the newer setting, also not through re-confirmation. `gmail_digests` is unique per (`proposal_id`, `kind`).
  Which digest a part changes is resolved per part like a direct card (`rule_digest: true | { digest_id | create_new }`,
  `application_updates.digest_id | create_new`); a part naming none while several exist is reused when one of them
  already matches exactly, else the whole card is refused with that part's choice.
- **Digest configuration** (`digestRuntimeMatches`). Daily and rule cards freeze `runtime_binding` and say
  what they run on; acceptance refuses a changed binding; start pauses a changed or legacy digest with
  `gmail_digest_runtime_changed` before any Run or Gmail request; the generic resume refuses it
  (`setGmailDigestStatusIn`); a new card in its conversation reactivates it in place
  (the card naming it by `digest_id`, replacing its consent). Every digest turn passes `pinnedSessionConfig`
  (private turns in `queueUnattendedPrivateTurn`, Room and mainline turns in `prepareRoomConversationBackends`),
  so a live session that does not apply the confirmed options fails the turn. `digestRunOnConfirmedRuntime`
  checks the Run itself: at start right after it is created (conversation backend, profile; a mismatch rolls
  the turn back and pauses), and before every Gmail send, at release and at settlement (runtime, profile
  snapshot, Provider, launch-bound model, applied options not dropped, saved-and-droppable or switched). A
  mismatch is `gmail_digest_runtime_changed`: no mail, no reply, the digest paused for a new card. A summary Run's
  contract also names `gmail_digest.kind` and `pinned_model`; a provider-bound one gets a lease only for exactly that
  model and pinned to it for the lease's whole life (`remoteProviderBinding.ts`, else `gmail_digest_model_required`
  before a lease), so the proxy refuses every later request of the Run — after mail was read — naming another model.
- **Project mailbox access.** In Connectors → Gmail the mailbox owner selects Projects and saves once. The Connector's `PUT /api/v1/me/connectors/gmail/:connectionId/projects` requires explicit `share_project_results: true` and, for each Project in `allow`, stores the owner's on-demand consent and `project_results` under the Project and mailbox locks. Members' reading of the original mail is a separate box per Project, unchecked by default: `allow_member_reads` (a subset of `allow`) writes the Project-wide delegation, with the same writer as a Project-wide card in a conversation, and `revoke_member_reads` ends that one alone. Omitting both leaves member reading as it is. The delegation has no grantee or query scope, and its `proposal_id` is null for a Connector save. Mailboxes list authorized Projects in `project_ids`, those whose members may read the mail in `member_read_project_ids`, and earlier read-only consents in `owner_only_project_ids`, which the owner can select to authorize.
  - **Optional application automation in the same save.** For a Project the owner edits with PhD Application bound,
    the dialog shows a separate unchecked option beneath the selected Project. The owner's
    `allow_application_updates` array must be a subset of `allow`, including when adding automation
    to an existing read share. Omitting it leaves automation permissions untouched. The server rechecks
    the owner, connection, Project, edit authority and plugin, resolves the default execution and saves
    the offer for current editors in the same transaction. Failure rolls back the whole save. The owner
    grants permission here. An editor sets up the rule separately using the offered mailbox.
  - `application_update_project_ids` lists live offers on this owner's mailbox. `renewal_project_ids`
    identifies stale offers requiring review under Project → Shared resources. Neither list implies
    a running rule. The form reports scheduled checks when `push_configured` is false. The Project
    checkbox revokes both permissions and ends the rules using that connection in that Project.
    Re-enabling read access alone does not bring back a previous offer or rule.
  When someone else requests a new member, the Project roster writer creates a private approval card for each applicable shared mailbox owner. The request adds no access until every required owner approves. The final approval rechecks the original requester, the proposed member and the current sharing owners under the Project audience lock. Members use the same read-only Gmail tool with their own search terms. Every call checks current Project access, the conversation audience and the live mailbox grant; the same checks run before Google requests and result release. Owners can revoke the grant under Connectors → Gmail. Individual cards limit access to the named member and approved search scope.
  Editors may ask an Agent in that Project to record application, deadline, contact or Task facts from mail read in the same Project. The write needs the editor's and the Agent's Project write authority and the tool's grant, exactly as it does in a conversation that read nothing; which share, consent or grant the mail was read under is not asked, and neither is a share that ended since. An approval-gated write (`application.propose_status`) is decided again by the same policy request (`registeredPolicyRequest`) when its proposal applies. Missing Project write authority, including a read-only member, keeps the hidden 404. Note, cross-Project and external publication permissions are their own.
  The read's provenance stays recorded. The Run's taint keeps a read's owner (`plugin_reads`) apart from ordinary private or selected content of a non-instructing owner (`ordinary_owner_user_ids`), and a Run that joins the conversation later inherits its source facts as one unit (`conversationInheritance`), whoever instructed the turn that brought them in. They decide the audience of outputs, Memory, and the gates that refuse another person's private content ([Security](../architecture/SECURITY_AND_ACCESS_BOUNDARIES.md)). Every entry that places a Run in a conversation uses it: Run creation, and a queued source-goal Run joining its goal chat before execution (`sources/goals/agent.ts`). That bind is refused with 409 `source_goal_isolated_conversation_required` when the conversation needs an isolated launch the Run was not admitted with; the whole bind rolls back (the Run stays unbound and untainted, the message unattached), and the topic page shows fixed copy that only a new topic recovers, with no retry. While that state lasts (the goal's unfinished planning Run can still be placed in a conversation: unbound, queued, not started and without captured execution authority, the one `lateBindable` condition the bind itself uses, and the conversation needs an isolated launch), the topic read reports the refusal on each still-pending submitted message (`source_goal_dispatch_failed` with that code, computed by `goalChatDispatchBlocker`, never stored). The page shows that recovery from each fresh read: on the topic page before the adjustment dialog is opened, and inside the dialog in place of the resume entry. The read decides: once it no longer reports the refusal an earlier returned refusal is withdrawn and the resume is offered again, and a read that shows the refused message (by its message key) already bound to a Run withdraws the refusal too (`refusalSuperseded`); a refusal of a new message the server rolled back stands. A started Run's bind is refused for that cause, never as isolation.
- **Shared Gmail turn eligibility.** The delegated Gmail read tool is offered only in a manual turn
  attributed to its instructing member. The call checks this again, returning a distinct refusal for an
  ineligible turn (`gmail_delegation_direct_turn_required`: an Agent handoff or a background turn, ADR 0030)
  or inaccessible Project conversation (`gmail_delegation_project_unavailable`). Neither refusal indicates a
  missing mailbox share.
- **Which shared mailbox a request reads** (`resolveSharedMailbox`, `gmailDelegatedReadRegistration.ts`). The
  snapshot offer only checks that some live share of someone else's mailbox reaches the member in the
  conversation's Project (`liveDelegations` in `gmailDelegatedReadOperation.ts`). One server resolution then decides the mailbox, with the audience
  check, for the call, every Gmail send and the release: live shares of
  other people's mailboxes reaching the member in the conversation's Project (owner active and reading the
  Project), one per mailbox, a Project-wide share before an individual grant of the same mailbox. A share of the
  member's own mailbox never counts: the owner's own mail is read with `source.gmail.mail.read` under their own
  consent, so a mailbox owner who shared their mailbox is not offered the delegated read for it, and their share
  does not make a colleague's single shared mailbox ambiguous. Several other mailboxes keep the
  `gmail_delegation_mailbox_ambiguous` refusal (no candidate choice). Each refusal names its cause without naming a
  mailbox: `gmail_delegation_own_mailbox` (the member named their own mailbox), `gmail_delegation_ended` (a share
  that covered this member in the Project is no longer live: revoked, mailbox disconnected, reconnected or opted
  out, or its owner left), `gmail_delegation_unavailable` (no share applies), `gmail_delegation_audience_outside_project`.
  `ended` needs server evidence that the past share covered this current member — an individual grant naming
  them, or a delegated read they made under it (the owner's `delegated_read` audit) — so a Project-wide share
  that ended before they joined, or that they never used, answers `unavailable` and the refusal never reveals
  that a mailbox was once shared. A named mailbox matches a past share only while the connection is still on the
  generation that share was bound to: an address changes only with a reconnect (a new generation), and neither a
  share nor its audit records an address, so after a reconnect to another address there is no trusted record of
  the named address and the answer is `unavailable` — a member the old share covered never has the new address
  confirmed. When the per-send recheck stops a read, the call returns that recheck's own
  code, and nothing read is delivered: the call's own share gone is `ended` (the call was admitted under it);
  another live share of the same mailbox now chosen (for example a Project-wide share added over the member's
  individual grant) is `gmail_delegation_selection_changed`, never `ended`. The owner turning Agent reads off
  mid-read (`gmail_agent_read_unavailable`; that ends the mailbox's shares in the same transaction), Google
  refusing the shared connection (`gmail_reauth_required`) and a connection changing mid-read
  (`gmail_connection_changed` / `gmail_connection_inactive`) each have their own wording; none is reported as
  missing Project access. An owner who left the Project, was disabled or forgot the connection mid-read is named
  by the delegation recheck (else the hidden refusal). The same opt-out, connection change, revocation or changed
  selection committed after the last send and before the release keeps its own code: the release gate throws
  `OperationReleaseRefusal`, the executor rolls the release transaction back (no audit, Agent read log, use count
  or read provenance) and answers with that refusal instead of `operation_audit_unavailable`.
- **Managing delegations.** [Agent tools](../../server/src/modules/sources/gmail/gmailDelegations.ts) require
  the mailbox owner's own `manual` turn with every conversation reader inside the Project (`ownerTurn`).
  [Agent and human management actions](../architecture/POLICY_ENFORCEMENT_INVENTORY.md#wired_direct-action-inventory)
  access grant details without reading mail.
  - `source.gmail.delegation.propose` drafts a private `gmail_read_delegation` card for one mailbox and Project.
    Only the owner can [approve it directly](../../server/src/modules/proposals/operations.ts). The applier
    rechecks active people and Project access, the active connection, Agent read opt-in and generation.
    For a Project-wide card it also checks that the Project reader set still matches the draft.
  - [The two inputs](../../packages/protocol/src/gmail.ts) are mutually exclusive. A named `member` (one other
    active Project reader by display name or email) requires a `query_scope` of 1–100 characters.
    `gmailDelegationScopeValid` requires paired double quotes, checks parentheses for balance only outside
    double quotes and forbids braces everywhere. Approval replaces that member's previous grant for this mailbox and
    Project. An individual read uses `(<scope>)` alone or `(<scope>) (<words>)`. The member's words must have
    paired double quotes and cannot contain parentheses or braces even inside quotes.
    `project_wide: true` has no named member or fixed search scope. By default it covers only the Project
    readers (other than the owner) at approval, stored in `gmail_read_delegations.member_user_ids`; with
    `include_future_members: true` (`member_user_ids` NULL) it also covers people who later gain Project
    access under the admission rules above. Adding a member never asks a mailbox owner to approve anything
    and never widens an existing share ([ADR 0039](../decisions/0039-project-collaboration-scheduled-work.md) §2).
    Step `0051_gmail_delegation_member_scope` of migration `0025` gives existing Project-wide shares their current reader set
    and supersedes pending `project_member_mailbox_approval` cards, whose applier now refuses with 409.
  - When the owner explicitly requests both Project-wide reading and automatic application updates, pass
    `project_wide: true, include_application_updates: true` to `source.gmail.delegation.propose`. One private
    owner decision creates the read delegation and an independent Gmail Project resource grant atomically.
    The card binds the connection generation and the current reader and writer sets. The offer covers current
    writers (also later writers only with explicit `include_future_members`), incoming and sent mail, standard
    outputs, and the default execution, with no Task, run or expiry limits. A pre-existing offer is never
    overwritten. For automation alone, narrower limits or renewal use `project.resource_grant.propose` or
    Project → Shared resources. An ordinary read delegation, including a prior delegation, authorizes no automation.
    Revoking a delegation alone leaves the offer independent. Disabling Gmail for the Project, switching off
    Agent reads or disconnecting revokes affected offers along with the consents.
  - `source.gmail.delegation.list` returns the owner's grants in this Project through the gateway, including
    mailbox addresses only in the owner's private conversation. An owner lookup without a connection in this Space returns
    `gmail_delegation_no_owned_mailbox`. Neither an empty list nor a refusal establishes whether others share
    mailboxes here. Members use `source.gmail.delegated.read` directly when offered.
  - The Agent's `source.gmail.delegation.end` takes a `delegation_id` from the list. The [human API](../../apps/web/src/api/gmail.ts)
    uses `source.gmail.delegation.revoke` (Connectors → Gmail, `read_delegations` on the connection DTO). Both
    immediately end only the owner's selected delegation in the acting Space.
  - The [Connector's Project access transaction](../../server/src/modules/sources/gmail/gmailConnector.ts)
    creates or reuses the owner's on-demand read consent and `project_results` for each Project in `allow`, and a
    Project-wide delegation (current readers only, no delegation card) for each in `allow_member_reads`.
    For each Project in `revoke`, if the owner's mailbox has a matching
    connection in that Space, [`endGmailAgentReadGrants`](../../server/src/modules/sources/gmail/gmailAgentReadGrants.ts)
    revokes the owner's on-demand, results and digest consents, stops digests and ends both Project-wide and named
    delegations for that mailbox and Project only. Revocation leaves the Agent read switch unchanged.
  - `endGmailAgentReadGrants` also ends grants on opt-out, disconnect, reconnect or re-authorization.
    When a person leaves a Project or their account is disabled,
    `endProjectDataConsents` ends grants they issued or received by name in the affected Projects.
    Other members keep access under a Project-wide share when a recipient leaves.
- **Delegated read and release.** After [the tool offer](../../server/src/modules/systemActions/runToolGrants.ts),
  [`delegatedReadAdmits`](../../server/src/modules/sources/gmail/gmailDelegatedReadOperation.ts) checks the member's
  own running manual turn, both people's Project access and the active share on the opted-in connection's
  current generation at the call, before each Gmail request (`authorizeSend`) and at release.
  The Run audience must include the member. Everyone in it and on the active Room roster must read the
  Project (`delegatedReadAudienceAdmits`). A change of selected grant stops the read.
  Release locks Project → people → Run → owner mutex → connection → the read mailbox's delegations.
  The transaction records the owner's sensitive `core:gmail` taint with `gmail_scope.project_id` and
  `gmail_scope.grant_id` (the exact delegation), the Agent data read log, the owner-visible `delegated_read`
  audit (member as actor) and `gmail_read_delegations.read_count` / `last_used_at` before any result leaves.
- Tests: `gmailApplicationUpdatesDb.test.ts` (`ADR 0035 §1/§2/§4`; `single shared mailbox`: a member turn created
  with the conversation's real allowance is offered the share, reads, records and reads back application facts
  through the Agent tool gateway on PostgreSQL, and each refusal writes nothing; mid-read opt-out, selection
  change and outside reader each name their own code and deliver nothing; the same changes after a one-message
  read's last send keep their code at release; `ended` only with coverage evidence, and a reconnect to another
  address answers `unavailable` for that address), `gmailMonitorSyncDb.test.ts` (`ADR 0035 §3`),
  `gmailRoomReadAcceptanceDb.test.ts` (strict options in a Room digest turn), `gmailMailReadDb.test.ts` (read
  actions), web `GmailConnectionsCard.test.tsx`.

Application mail contact facts reuse an exact address already linked to the
application. With the contact-sharing terms confirmed, a shared application uses a shared
contact and private applications use private contacts. Older rules keep newly discovered contacts private. The shared
Agent instructions ask for the contact fact alongside any independent allowed
status or deadline fact. Ambiguous matches go to owner review. A write-conflict flag
requires a conflict in the mailbox owner's Applications fact ledger for the message and Project.
The verifier retries a clear fact through the idempotent command even when an older report mentioned it.

### Gmail runtime dependencies

`gmailCardText.ts` formats setup cards for both proposal creation and execution
choice revisions. The catch-up scheduler uses `gmailApplicationCatchUpWorker.ts`,
which checks Project rule authority before it requests mailbox sync.
`gmailApplicationCatchUp.ts` owns the schedule and stopped-check bookkeeping.
`gmailDigestLifecycle.ts` ends a digest or delegates an authority loss to the
Project rule suspension path. Both paths use the delivery SQL in
`gmailDigestRunContract.ts` on the caller's transaction. Monitor and application
rules share the mailbox cursor writer in `gmailSyncRequests.ts`.

Stored PDF text requests and version admission live in `pdfTextJobs.ts`.
`pdfText.ts` prepares the text through the normal extraction worker. The
worker and post-processing both use the same job request and read gates.
