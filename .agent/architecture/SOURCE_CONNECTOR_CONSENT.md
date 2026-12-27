# Source Connector Consent

This document defines the source / connector permission model. Code remains the
source of truth; active enforcement points are
`server/src/modules/sources/sourceConsent.ts`,
`server/src/modules/retrieval/sourcePolicy.ts`, and
`server/src/modules/retrieval/egress/egressPolicy.ts`.

## Model Choice

The source catalog is split into independent provider, connector, mapping,
connection, and channel layers. New executable providers/connectors are shipped
as code and seed changes; there is no runtime connector upload surface:

- `source_providers` describes external source identity and query semantics.
- `source_connectors` describes system-owned protocol/parser implementations.
- `source_provider_connectors` is the many-to-many capability mapping.
- `source_connections` owns per-space credentials, consent, policy, trust, and
  transport configuration.
- `source_channels` owns channel lifecycle and schedule. A single connection may
  back multiple channels. For search channels, `source_search_specs` is the
  executable, versioned query authority and may reference a selected research
  query attempt. Feed, page, and custom-source channels retain endpoint data on
  the channel because they do not carry a semantic search query.
- Search query meaning and provider compilation are owned by the Research query
  planning module. Connector handlers only build requests from an already
  compiled `source_search_specs` contract and normalize provider responses.
- `source_items`, `source_snapshots`, and `extracted_evidence` carry imported
  objects and derived evidence.

`source_connections.consent_json` and `source_connections.policy_json` are
normalized into versioned JSON documents when a Source Channel implicitly
creates its connection (`normalizeSourceConnectionCreateGovernance`). Connections
are internal provenance with no connection-level list/create/read/update/
delete, scan, draft, proposal, recommendation or subscription URL; those
former routes are not registered (an unknown URL, 404). Callers use Source
Channels. Only the per-connection Custom Source and Recipe read models (`…/:connectionId/custom-source`, `handler-versions`,
`handler-runs`, `recipe-versions`) remain live. Retrieval projections
carry explicit source connection ids and reload current source policy snapshots
at read/egress time.

Ordinary users select a Provider and configure a Channel. Instance Admins may
enable/disable catalog entries and change mapping priority, but cannot upload or
define executable connectors.

## Consent JSON

New source connections normalize consent to:

```json
{
  "schema_version": 1,
  "owner_user_id": "user-id",
  "subject_user_ids": ["user-id"],
  "allowed_reader_user_ids": ["user-id"],
  "allowed_agent_ids": [],
  "allow_space_admins": true,
  "allow_local_provider_egress": false,
  "allow_external_model_egress": false
}
```

The owner is always the authenticated user creating the Source Channel that
creates the connection.
Subjects, readers, and agents are explicit allow-lists. Space admins may be
allowed by flag, but that does not bypass the normal Space/User policy boundary.
Provider egress is off by default at the source layer; a connection must
explicitly allow local or external provider egress before its source policy can
claim that egress class. The exception is a public `external_feed` connection
without a credential: unless the request configures egress explicitly, it
defaults to allowing local and external model egress
(`source_egress_class` `external_provider_allowed`), and the read path applies
the same default to rows whose egress was never configured.

Retrieval search, Context Brief, graph traversal, and managed-run retrieval
tools consume the subject/reader/agent/admin gate for rows that carry explicit
source connection refs. Context assembly and source read APIs still need
source-aware integration.

## Policy JSON

New and updated source connections normalize policy to:

```json
{
  "schema_version": 1,
  "source_egress_class": "internal_only",
  "retention_policy": "metadata_only",
  "import_trust_level": "normal",
  "derived_write_policy": "proposal_required",
  "allowed_import_targets": ["activity", "source_artifact"],
  "revalidation": {
    "required": true,
    "viewer_scoped": true
  }
}
```

Allowed egress classes are `internal_only`, `local_provider_allowed`, and
`external_provider_allowed`. The source egress class must be backed by consent.
Retention is tied to capture policy: `reference_only` may keep
`metadata_only` retention, `extract_text` requires at least `full_text`, and
`archive_original` requires `full_snapshot`.

`source_egress_class` is connected to retrieval provider content egress for
rerank, synthesis, and embedding backfill. The source gate composes with the
space-level `retrieval.space.settings` `external_egress_enabled` switch and
provider destination classification. RSS/Atom/web page connector scheduling and
worker ingest consume capture/retention policy. There is no additional
full-context-assembly consumer beyond the gates listed in this document.

`derived_write_policy` is intentionally limited to `proposal_required` or
`disabled`. Source-derived Knowledge and Memory writes must not bypass the
existing proposal -> approval path.

## Interaction With Space / User / Agent Permissions

Source consent narrows what a connector is allowed to import and expose. It does
not replace:

- Space membership and owner/admin checks.
- Domain read gates for Knowledge, Memory, Project, Activity, or Artifacts.
- Agent runtime configuration and tool opt-in.
- Provider credential and egress policy checks.

Retrieval treats source policy as an additional gate. A result remains visible
only when both the domain read gate and the source policy allow the viewer /
agent / egress destination. Context assembly should adopt the same rule before
source-derived artifacts or Evidence Packs become attachable.

## Import Targets

The first-pass default import targets are `activity` and `source_artifact`.
Broader targets such as `knowledge` and `memory_proposal` are represented in the
policy vocabulary but should only be enabled deliberately. Even when enabled,
canonical Knowledge and Memory changes remain proposal-gated.

Imported material can flow through these durable surfaces:

- Activity records for timeline / inbox review.
- Sources items and source artifacts for source provenance.
- Extracted evidence for reviewable derived facts.
- Knowledge or Memory proposals after explicit user / operator review.

## Retention And Trust

Retention is stored in normalized `policy_json.retention_policy` and mirrored by
`source_items.retention_policy` as connected items are created or queued.

For items with a `connection_id`, manual URL queueing and item `queue_content` /
`archive_snapshot` actions cannot request retention broader than the source
connection policy allows. The extraction worker repeats the same check before
writing full-text or raw-snapshot artifacts, so already-queued jobs cannot bypass
the source policy. `queue_content` is treated as `full_text` because the current
worker persists extracted text artifacts. `extract_evidence` does not fetch or
persist broader source content; it remains a candidate-evidence action and is
not currently retention-escalating.

Import trust is the connection `trust_level`. A source snapshot records that
level. The post-processing prompt includes it, and an `untrusted` connection
adds a corroboration instruction. A post-processing artifact row is stored at
`trust_level` `medium`; it does not copy the connection level.

## Derived Writes

Summary runs may create Knowledge or Memory proposals only when the connected
source policy allows that target:

- `allowed_import_targets` must include `knowledge` before a Knowledge proposal
  is created from connected source/evidence.
- `allowed_import_targets` must include `memory_proposal` before a Memory
  proposal is created from connected source/evidence.
- `derived_write_policy = "disabled"` blocks those derived proposals even when
  the target appears in the allow-list.

Unconnected manual source capture keeps the existing user-driven behavior. Connected
source material is constrained by its source policy. Mixed-source summary
proposal requests fail closed when any connected input disallows the requested
target. Summary runs that only create the review artifact and do not request a
Knowledge/Memory proposal are not blocked by the proposal-target policy; the
default `source_artifact` target covers that review artifact path.

## Enforcement Design

Source policy enforcement narrows access; it never widens domain authority. A
source-derived object is readable or egressable only when all applicable gates
allow it:

```text
Space/User/Agent/domain gate
+ source consent/policy gate
+ provider/egress destination gate
+ live read revalidation
= surfaced content
```

### Paths That Consume Source Policy

Implemented:

- Retrieval search and Context Brief candidate revalidation.
- Graph and relational traversal, including every intermediate hop.
- Managed-run retrieval tools, after the per-call retrieval tool policy decision
  and before surfaced results are returned.
- Knowledge maintenance scans: each referenced object passes the source read
  gate (over the projection's `source_connection_ids`) in addition to the adapter
  visibility gate, so a source-restricted object never surfaces in a finding —
  even to an owner/admin operator who is not an allowed reader.
- Candidate relation discovery: Knowledge item, Note and inline Artifact
  source text is read only after current source policy allows the viewer over
  the row's whole lineage (indirect Note/Memory/Artifact Sources included); missing
  source-policy snapshots fail closed before optional LLM extraction can run.
- Source records: `GET /knowledge/sources/:id` (and the create/update
  read-back) returns a Source record's body, summary and metadata only while
  the reader reads the connections its metadata names (whole lineage,
  `readableObjectLineage`); otherwise it is read at summary level and no
  detail read is recorded. The list returns summary fields only; the items
  citing a Source drop links whose Source lineage is not readable. The
  browser, the Assistant's launch read and its card share this read.
- Claim evidence rendering: the direct `GET /knowledge/claims/:id/sources` route
  (and the embedded claim-sources list) drops `claim_sources` rows whose
  `source_connection_id` denies the viewer, fail-closed.
- Context Ops drill-down object lists revalidate every listed object through the
  adapter gate and the source read gate before returning a title.
- Context artifact attachment: a Context Brief records the
  `source_connection_ids` it synthesized from in its payload (`brief.ts`) so a
  later attachment can be re-gated; no attachment path re-checks source policy.
- Runtime Context retrieval: `PgRetrievalAuthorization`
  (`runtimeContext/productionAcquisition.ts`) takes source connection ids from
  the domain adapter's `loadCanonical` result and records them on the item's
  revalidation; Invocation Delivery (`runtimeContext/gateway.ts`) reloads the
  current source policy snapshots and re-applies the source read gate before
  the item is delivered. Activity records have no canonical source
  connection field, so they stay source-unlinked. Do not invent that field
  to satisfy the source read gate.

Implemented for provider content egress:

- Rerank and synthesis payload egress carry the payload source ids plus current
  source policy snapshots into provider invocation, where the actual provider
  destination is classified as internal/local/external.
- Embedding backfill joins chunks to `retrieval_objects`, filters pending chunks
  by source egress policy before provider embedding, and fails closed for missing
  source policy snapshots.
- Runtime Context retrieval applies the per-space external egress switch and
  source egress (`retrievalEgressAllowed`) when planning each item, using
  `request.egressDestination` (default `internal_process`) as the destination,
  and Invocation Delivery repeats the check before text enters the prompt.
- Project public-summary draft generation checks the Source connections
  behind all frozen prompt rows, including titles, at every physical
  Provider request. The send transaction holds the existing Project and Source
  closure, re-resolves current lineage and checks each connection for both
  requester read consent and consent for the actual Provider route. The
  requester must be the connection owner, a named reader, or an active
  Space owner/admin with `allow_space_admins` enabled. This derived-content
  snapshot rule uses neither subscription history nor Agent consent for a
  person's draft request. Local routes accept a local or external egress class
  backed by local or external consent. External routes require the external
  class, external consent, and the Space's external-egress switch. New drafts
  keep the connections resolved under the Source binding locks at admission
  alongside live lineage, so the original connection still governs frozen
  text after a detach or rebind. The worker rechecks requester read consent
  over that same union under closure locks before saving a local draft and
  succeeding the Run. Destination consent governs subsequent physical requests
  after a revocation. A reply already in flight may still be saved while
  requester read consent and Project write authority hold. See [Projects](PROJECTS.md)
  for Project authority and settlement.
- Current query rewrite is query-string-only and does not send source-derived
  content. A content-bearing rewrite must use the same payload source gate.
- There are no chat-turn artifact attachments or Evidence Packs.
- Connector schedulers and workers consume capture/retention and derived-write
  target policy for RSS/Atom/web page ingest. The connector→projection→search
  linkage is covered by a real-DB test (`retrievalSourcePolicyDb.test.ts`).
- Diagnostics reports aggregate only the operator's own private artifact
  metadata and carry no source-derived titles/snippets.


### Read Gate Shape

The source gate runs after an object is identified as source-derived and before
its title, snippet, citation, gap signal, graph edge, or diagnostic detail is
surfaced.

Required checks:

- `allowed_reader_user_ids` contains the viewer, or the viewer is the connection
  owner, or the viewer subscribes now to a live channel of the connection, or
  the content was delivered (item first seen, or a connection-only snapshot
  captured) inside one of the viewer's closed subscription periods
  (`source_channel_subscription_windows`). Both subscriber branches hold only
  while the connection is neither deleted nor archived and is readable to the
  viewer under its current visibility and grants
  (`sourceConnectionReaderConsentClause` and the Reader's single-document gate
  share them).
- `allow_space_admins = true` plus current space owner/admin authority may allow
  administrative review; `allow_space_admins = false` blocks that path.
  Release checks with `includeOversight: false` disable this branch, including
  canonical Source lineage rechecked through nested reports. Source owners and
  explicitly named readers retain their own authority.
- `allowed_agent_ids`, when non-empty, must contain the run agent before a
  managed-run tool or context assembly path can use the content.
- The source connection must belong to the same `space_id` as the requested
  retrieval/context operation.
- Missing, deleted, archived, or cross-space source connection refs fail
  closed for connected/source-derived content: once a connection is archived
  or deleted, none of the paths above admits anyone, its owner included —
  withdrawing a source ends access to what it delivered.

The source gate must not emit hidden-source counts, hidden object IDs, hidden
titles, hidden graph-neighbor counts, or near-miss hints. A denied source row is
indistinguishable from no match to the caller.

### Egress Gate Shape

Provider content egress is allowed only when both the space-level retrieval
egress setting and the source policy permit the destination:

- `internal_process` is allowed by `internal_only`, `local_provider_allowed`, and
  `external_provider_allowed`.
- `local_provider` requires `local_provider_allowed` or
  `external_provider_allowed`, backed by consent.
- `external_provider` requires `external_provider_allowed`, backed by
  `consent.allow_external_model_egress`.

Source policy denial must happen before candidate content is sent to embedding,
rerank, synthesis, or a content-bearing rewrite stage. Audit remains
pointer-only: destination class, source-policy class/counts, action, model/task
surface, run id when present, and no query/content/snippets.

Content already released into a model context that is kept and continued
(the Web personal Assistant's retained vendor session) is judged again before
each continuation, not only at release: the exact connections its rows
carried are released again to the same person, Agent and destination, and each
must still be at the grant generation it was released under
(`source_connections.access_revision`, advanced by the
`source_connections_access_revision` trigger, migration 0038, on any change of
owner, Project, visibility, access level, status, deletion, consent or policy).
A withdrawal followed by a re-grant therefore stops the continuation too.
The objects actually delivered are kept with them and judged as they stand
at each continuation: a Source attached to one since must release too (and
is pinned at its current generation for the continuations after it), a
delivered Project Source link must still pass the Project item list's gate
and a delivered Source item the gate it was delivered through — the Library
listing (subscription with the Library enabled, or a delivered window) or
the item's own read — at the body level delivered: a full body served only as
summary since stops it, a summary keeps going while its gate admits it. An
archived channel or a Library switched off stops a Library delivery; an
ordinary unsubscribe leaves items inside a delivered subscription window
readable, so those continue. A reply written from
such content is given back as history only under the same judgement, for
the launch that receives it (`modules/agents.md`, Web personal Assistant).

### Metadata And Projection Requirements

The canonical source connection remains the enforcement source of truth. The
retrieval projection carries only explicit source ids and
reloads current source policy for enforcement:

- `retrieval_objects.source_connection_ids_json` is required for source-derived
  retrieval rows.
- Knowledge and Memory projections derive those ids from `provenance_links` to
  `source_items`, `source_snapshots`, or `extracted_evidence`.
- Source projections use explicit `sources.metadata_json.source_connection_id`
  or `source_connection_ids`.
- Project public summaries use explicit `source_refs_json` entries with
  `source_type = "source_connection"` or `source_connection_id`, or cite an
  object (a Note, Memory entry, Artifact) whose own lineage the summary
  carries. Every gate judges the version it actually returns or sends, from
  that row's own citations (`citedSourceLineages`): the browser list, detail
  and editor's published side, and Source post-processing, which binds each
  quoted version's whole lineage and whose Delivery rereads the current
  version `FOR SHARE` and rechecks it; an unverifiable citation withholds.
- Knowledge search delivery and rerank use the live lineage resolved at
  revalidation, so a projection written before the lineage changed does not
  decide who receives a result. The rerank window and a Brief's synthesis
  sources are rechecked live just before their send; a candidate that drifted
  or was revoked since revalidation is dropped from the send, the returned
  items and the Brief, and its cached content cleared. The window is not
  backfilled from past it: only its rechecked survivors are sent.
- Enforcement reloads current source connection policy. There is no
  source-policy version/hash on artifact or context-pack audit metadata.
- Artifact metadata should snapshot source policy classes/counts and egress
  destination, not raw source policy JSON or source content.

There is no historical-data compatibility path. Rows with no explicit source
refs are treated as ordinary domain-owned objects. Rows that name a source
connection but cannot resolve a valid same-space source connection fail closed
for source reads and provider content egress.

### Test Requirements

Implementation should add leak tests for:

- Reader-denied source content omitted from search, brief citations, graph hops,
  maintenance findings, and diagnostics.
- Agent-denied source content omitted from managed-run retrieval tools and
  context assembly.
- Source external-egress denial blocking external providers while preserving
  allowed internal processing.
- Audit metadata remaining pointer-only.

Implemented consumers of this model: governance normalization when a Source
Channel creates its connection, Sources UI normalized fields, connected retention escalation,
RSS/Atom/web page scan scheduling, worker-side full-text/snapshot writes,
connected summary proposal creation, source-aware retrieval reads, Runtime
Context retrieval planning and delivery,
maintenance/Context Ops reads, claim evidence rendering, and retrieval
provider content egress.

