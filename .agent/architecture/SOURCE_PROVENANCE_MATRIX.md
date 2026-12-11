# Source / Provenance Ownership Matrix

Each table in the source-and-provenance stack has one role. When deciding where
to read or write, pick by role, not by proximity.

---

## Roles

| Role | Definition |
|---|---|
| **Canonical** | Source of truth. Other tables derive from this. |
| **Sources candidate** | Ingested content and derived evidence. Durable (soft-deleted or retention-limited, not removed after review), but not canonical knowledge. |
| **Review artifact** | Proposals or packets that an LLM or human must evaluate before anything is written to canonical tables. |
| **Derived index** | Computed for retrieval/embedding. Never authoritative. Re-derivable from canonical. |
| **Audit lineage** | Record of provenance relationships. |

---

## Table-by-Table

### `source_connections`
**Role: Canonical**
The user-facing, managed connection to an external data source (URL, file, API,
credential set). Every ingest pipeline starts here. `status = 'active'` means
the connection is live and eligible for re-indexing. `deleted_at` is the
soft-delete gate; hard delete is prohibited once any source_items reference it.

### `source_snapshots`
**Role: Sources candidate**
A versioned content snapshot fetched from `source_connections` during ingestion.
Contains raw content before extraction. Persists after review and is referenced
by `provenance_links` for source-policy read gating. Do not treat as canonical—`source_connections` is the
authority on what a source *is*; `source_snapshots` is what it *said* at a
point in time.

### `source_items`
**Role: Sources candidate**
Raw ingested units (one per document, chunk, or API record) before semantic
extraction. Created by Sources extraction and materialization. Ordinary
extractions share one PostgreSQL session for the job lock and writes, so a
worker whose session ends cannot overwrite a successor's result. The scheduler
skips observed live locks before filling its batch and independently claims each
candidate. Legacy queued `source_extraction` jobs share the same worker and
defer while another session owns their extraction. A durable ingest record is
soft-deleted through `deleted_at`, kept per its `retention_policy` /
`content_state`, and is a join target when `provenance_links` resolve a
connection id. Projected into retrieval as `source_item` through the Sources
retrieval adapter, behind the source read gate.

### `extracted_evidence`
**Role: Sources candidate → transitions to Review artifact**
LLM-generated extraction from an `source_item` (claims, entities, relations).
Created as a review artifact for human inspection and kept after the
downstream `claim_create`/`knowledge_create` proposals are decided (soft-deleted
through `deleted_at`). Projected into retrieval as `extracted_evidence` through
the Sources retrieval adapter, behind the source read gate.

### `evidence_links`
**Role: Review artifact**
Links an `extracted_evidence` row to a target object of an allowed
`target_type` (space, project folder, project, user, agent, run, proposal,
artifact, knowledge, memory, task), with a `link_type` (`supports`,
`contradicts`, `derived_from`, `mentions`, `context_candidate`,
`used_in_context`) and a `candidate`/`active`/`rejected`/`archived` status.
Rows are not deleted with their parent evidence.

### `sources` (in `space_objects`)
**Role: Canonical**
A knowledge object of type `"source"` — the *processed* artifact after source
completes. Status `"processed"` (not `"active"`) is the canonical signal that
the source object is ready. This is the object agents see; `source_connections`
is the infrastructure record the system sees.

### `knowledge_item_sources`
**Role: Audit lineage**
Citation lineage from a `knowledge_item` to a `sources` object (the
`space_objects` source row), with `relation_type`, locator, and quote. It does
not carry a connection id. Created and deleted directly by the Knowledge
item-source routes; read by the Knowledge retrieval adapter (retrieval edges)
and item-source listings. A listing shows a link (its quote, locator and note)
only while the reader reads the cited Source object's whole lineage
(`readableObjectLineage`: its connection live, not archived, and admitting
them), and the personal Assistant's model receives it only when that lineage
releases it.

### `claim_sources`
**Role: Audit lineage**
Sources of a `claim`, each with its own `source_connection_id`. Written during
`claim_create` apply and replaced wholesale (delete then re-insert) when a
`claim_update` payload carries sources. Claim evidence rendering drops rows
whose `source_connection_id`, cited object or typed reference denies the
viewer, each by its own read gate and Source lineage. The claim's own lineage
(`retrieval/objectSourceConnections.ts`, shared by retrieval projection, the
person's reads and model release) is every row's connection, cited object and
typed reference, so a claim cited only through a Note or a typed reference is
read at summary level when that lineage is not readable.

### `provenance_links`
**Role: Audit lineage**
Generic many-to-many between a canonical object (`target_type`, `target_id`) and
the source artifact (`source_type`, `source_id`) that produced it. Covers note,
memory, and other object types that lack a dedicated `*_sources` join table. Read
by `objectSourceLineage` (`retrieval/objectSourceConnections.ts`) for an object's
whole lineage, following Note, Artifact and Memory entries to their own
lineage; `loadSourceConnectionIdsForTargets` reads only a target's own
Source-record rows (the direct half a Note's captured-text gate and a Task use;
relation discovery and the object-schema suggestion scan read the whole
lineage). A research call's output Artifact also carries its call's inputs
(`researchInputLineageRefs`, `projectResearch/researchInputLineage.ts`, the
parse the Research result egress uses too): each input Note and Thread by its
lineage, each input Artifact by its whole lineage (another Research output's
inputs included), and each input Task by its own Source-record rows; and every
Source item and evidence row the Operation's persisted reports cite
(`researchReportSources`, `projectResearch/researchReportSources.ts`, shared with
the Research result egress), an evidence row by its own lineage.
Retrieval projections (`loadCanonical` of Notes, Knowledge items and Memory
entries) carry the whole lineage's connections (`lineageConnectionsById`), so
Runtime Context Delivery and embedding backfill judge the same Sources; an
unverifiable lineage is not projected.

### `retrieval_objects`
**Role: Derived index**
One row per knowledge object that has been projected into the retrieval engine.
`status` mirrors the canonical object's status at projection time (not the
canonical truth). Can be re-built from canonical tables at any time via a
maintenance job. **Never use as source of truth for object existence or
status—always re-check the canonical table.**

### `retrieval_chunks` / `retrieval_edges`
**Role: Derived index**
Chunked text and semantic edge records produced from `retrieval_objects`.
`retrieval_edges.evidence_json` stores the raw similarity/relation evidence
used to build the edge; it is a snapshot, not a live reference. Re-derivable.

### Proposal `payload_json` and artifact `metadata`
**Role: Review artifact**
`proposals.payload_json` captures the *intent* before any canonical write.
Artifact `metadata` (e.g. `object_schema_suggestion_report`) captures the
*analysis result* before a human decides to act. Neither is authoritative; both
expire once accepted/rejected. The canonical tables (memory_entries, knowledge
items, claims, policies) are authoritative post-accept.

---

## Read-gating authority

Source-policy gating (`sourcePolicyAllowsRead`) consults `source_connections`
for consent and policy fields. An egress, audience or inheritance gate resolves
connection IDs over the whole lineage (`objectSourceConnections`, or
`lineageConnectionIds`, which refuses an unverifiable lineage with 403), never
only an object's own Source-record rows: a Note drawn from an Artifact carries
the Artifact's Sources, and an Artifact the connections its metadata names
(`source_connection_id(s)`). **Never gate reads on `retrieval_objects`
status alone.**

---

## Write authority

| Operation | Correct writer |
|---|---|
| New source connection | `source_connections` INSERT when a Source Channel is created |
| New source content | `source_items` INSERT via extraction job |
| Promote claim/knowledge | `claim_create` / `knowledge_create` proposal apply |
| Update canonical object | `claim_update` / `knowledge_update` proposal apply |
| Index for retrieval | `retrieval_objects` UPSERT via retrieval engine (derived) |
| Record lineage | `provenance_links` / `claim_sources` INSERT at proposal apply; `knowledge_item_sources` via the Knowledge item-source routes |
