# Memory, Activity, and Provenance

## Activity-First Raw Input

Raw input must enter Activity before reaching Memory or Proposal.

| Capture kind | Entry point | Record type |
|---|---|---|
| Non-chat: thought, snippet, note, link, paste | `POST /api/v1/activity` | `ActivityRecord` |
| Chat / Ask Agent / conversation | `POST /api/v1/sessions` + messages | `Session` + `Message` |
| Run output | `ActivityRecord` with `activity_type=run_event` | `ActivityRecord` |
| Project Folder event | `ActivityRecord` with `activity_type=project_folder_event` | `ActivityRecord` |

Sessions must not be used as generic raw-capture storage for non-chat content.

## Activity → Proposal → Memory Flow

```
ActivityRecord (raw capture)
  ↓ PgActivityConsolidationRepository.runPending
  ↓ visible Memory create-safety pre-dedupe (assessActivityMemoryDuplicate)
  ↓ insertMemoryProposal
Proposal (pending; payload_json.provenance_entries contains activity entry)
  ↓ PgProposalApplyService.accept
  ↓ PgMemoryApplyRepository.applyOnly (evaluateMemoryProposal gate)
  ↓ PgMemoryApplyRepository.applyCreate / applyUpdate
MemoryEntry (active)
  + ProvenanceLink rows (source_type=activity, source_type=proposal)
```

Activity consolidation and promotion of Source or evidence candidates require
proposal review before activation. A person's `POST /memory` and
`PATCH /memory/{id}` also create pending proposals, even for the owner.
HTTP 202 acknowledges the command with `data.space_id` and the proposal ID
in `data.id`. Approval is a separate decision.

## Source and Provenance Field Mapping

### ActivityRecord — Raw Capture Layer

| Field | Responsibility |
|---|---|
| `activity_type` / `source_kind` | Source identity: what kind of raw input. Values: `user_capture`, `chat_message`, `run_event`, `project_folder_event`, `external_source`, etc. |
| `source_url` | Source identity: origin URL for web captures. Not trusted evidence by itself. |
| `content` | Raw input payload. Not Memory. |
| `source_trust` | Trust state resolved from `activity_type` if not explicitly set. |
| `source_integrity_json` | Evidence payload: optional integrity/checksum metadata. |
| `payload_json` / `metadata_json` | Source metadata: structured capture metadata. |

Provenance uses `ActivityRecord` and `ProvenanceLink`.

### ProvenanceLink — Provenance Chain

| Field | Responsibility |
|---|---|
| `source_type` | Kind of producing object: `activity`, `proposal`, `memory`, `artifact`, `run`, `user_confirmation`, `source_item`, `source_snapshot`, `extracted_evidence`, `note`, `imported_session`, and the sentinel `external_source` (`provenanceSourceTypes()` is authoritative). |
| `source_id` | ID of the producing object. |
| `source_trust` | Trust level of this provenance link. |
| `evidence_json` | Structured evidence at this link in the chain. |
| `target_type` / `target_id` | What this link is attached to (`memory` or `knowledge`). |

`ProvenanceLink` is for the durable accepted-object audit chain. It records the
source of truth behind an accepted Memory entry or Knowledge item,
especially after a proposal is applied.

`EvidenceLink` is separate: it links candidate `ExtractedEvidence` to a space,
Project Folder, project, run, or other target for relevance, context selection, and
provenance eligibility. It does not by itself mean that evidence has been
accepted into Memory or Knowledge.

### Proposal Provenance Fields

| Field | Responsibility |
|---|---|
| `provenance_entries` | List of `{source_type, source_id, source_trust, evidence_json}`. Canonical format. |
| `source_monitoring_result` | Snapshot of the source-monitoring gate, written at acceptance when the gate requires review. |
| `consolidation_run_id` | Which consolidation run produced this proposal. |
| `source_run_id` (stored payload, normalized on read) | Denormalized run reference; normalized into `provenance_entries` at build time. |
| `source_activity_id` (stored payload, normalized on read) | Denormalized Activity id on the pending payload. `provenanceEntriesFromPayload` folds it into an activity provenance entry. Accepted Memory provenance is `provenance_links`, not a column on `memory_entries`. |

### MemoryEntry — Approved Knowledge Layer

| Field | Responsibility |
|---|---|
| `source_trust` | Dominant trust level from accepted provenance_entries. |
| `created_from_proposal_id` | Links MemoryEntry back to accepted Proposal. |
| `agent_id` | Producing Agent provenance in user/project scope; the ownership and explicit filter key in Agent scope. |

Activity, Artifact, Run, and evidence provenance for accepted Memory is stored
in `provenance_links` attached to the MemoryEntry, not duplicated onto
`memory_entries`.

## Trust Vocabulary

Canonical values for `source_trust` across ActivityRecord, ProvenanceLink, and provenance_entries:

| Value | Meaning | Allowed for semantic Memory? |
|---|---|---|
| `user_confirmed` | Direct human input or explicit human approval | Yes |
| `internal_system` | Internal system-generated, auditable | Yes |
| `trusted_external` | External source explicitly marked trusted | Yes |
| `untrusted_external` | External source, not explicitly trusted | Only under `explicit_user_accept` |
| `agent_inferred` | Agent-inferred, no human confirmation | No |

Trust is resolved from `ActivityRecord.activity_type` by the activity repository
and consolidation repository (`server/src/modules/activity/`) if
`source_trust` is not explicitly set. Unrecognized `activity_type` values
default to `untrusted_external`.

## Activity Pointer Rows

Some Activity rows are attention pointers, not raw memory candidates. Daily
Sources briefings set `activity_records.aggregate_key` to
`source:briefing:<source_channel_id>:<local_date>` and carry only a short
preview plus ids/counts in `payload_json`. The full content remains in the
Library/Sources read model. Activity consolidation paths must exclude rows where
`aggregate_key IS NOT NULL`.

A Project-free autonomous persona write similarly creates one owner-private,
content-free pointer keyed as `agent_persona:<memory_id>`. Its payload contains
only `pointer_type=agent_persona_revision`, the Memory/Agent ids, and whether it
is a revision; the Inbox sends the owner to `/memory/<memory_id>` for review or
revert. Persona content remains in the Memory authority and never enters the
Activity row.

Sources/Evidence provenance trust is a separate, smaller vocabulary:
`trusted`, `normal`, and `untrusted`. Source connection trust maps explicitly to
that vocabulary. Activity `source_trust` maps explicitly before becoming
evidence trust. Runtime/run/artifact trust values (`high`, `medium`, `low`,
`unknown`) describe execution/runtime confidence and are stored as metadata
when useful; they are not silently reused as evidence trust.

## SourceMonitoring Trust Gate

`evaluateMemoryProposal` (`server/src/modules/memory/sourceMonitoring.ts`) is the deterministic trust gate before an accepted Memory proposal applies.

Hard rules:
- `agent_inferred` alone → **reject** (cannot back active semantic memory).
- `untrusted_external` alone → **require_review** (proceeds only under `explicit_user_accept` with result recorded).
- No provenance entries → **reject**.
- `user_confirmed`, `internal_system`, or `trusted_external` → **allow**.

The gate runs inside proposal apply before any durable write. `accept_context="explicit_user_accept"` is fixed by `PgMemoryApplyRepository.applyOnly`, reached from `PgProposalApplyService.accept` (the human approval API). No HTTP input can override `accept_context`.

Activity-first capture with `source_type=user_capture` resolves to `user_confirmed`, which satisfies the gate for semantic memory proposals.

## Memory Write Boundary

Only `PgMemoryApplyRepository` (`server/src/modules/memory/memoryApplyRepository.ts`)
writes active Memory. No adapter, job or route may bypass it, and callers
cannot supply a generic bypass reason. The [Memory module](../modules/memory.md#ownership-and-invariants)
distinguishes four paths.

- **Approved proposals.** `PgProposalApplyService.accept` checks `proposal.apply`
  before dispatching to `applyOnly` for `applyCreate`, `applyUpdate` or `applyArchive`.
- **Bounded Agent writes.** `applyDirect` records a private, normal-sensitivity
  version with Run provenance under [B10](../BOUNDARIES.md#memory-boundaries).
  `requires_proposal` rules out direct Agent writes. Direct Agent writes to
  non-persona entries require a `manual` origin. Persona creation and
  revision can apply directly only within retained-Project isolation
  on unattended work for which the Agent's
  owner is responsible, as determined from the root Run. Only that owner
  can approve a persona proposal ([ADR 0003](../decisions/0003-memory-proposal-flow.md) §5).
- **Owner actions.** Permitted archive, restore and revert operations change
  the status of existing versions directly. The content-access API uses
  `applyOwnerAccessChange` to version access changes while preserving
  content and provenance.
- **Manual publication imports.** `applyPublicationImport` copies a user
  Memory snapshot published to the target Space into the importer's private
  `user` scope at normal sensitivity. Provenance attributes the import to
  that person and preserves source trust without confirming the content.

## Sources/Evidence — Candidate-Only Rule

Sources and extracted evidence content is **candidate-only**. Runtime Context may
acquire it as revalidated reference data, but it must not become active Memory
without a proposal/review cycle.

Current enforcement:
- External and internal source material enters `SourceItem`, `SourceSnapshot`, `ExtractionJob`, and `ExtractedEvidence` rows.
- `EvidenceLink` controls which candidate/active evidence can be selected by its
  owning domain; Sources-created evidence remains candidate-only, but active
  relevance links can make it citable in Runtime Context.
  Selector input link types are limited to `context_candidate`, `supports`,
  `contradicts`, `derived_from`, and `mentions`. Accepted source lineage belongs
  in `provenance_links`, not `evidence_links`.
- `used_in_context` links are audit-only records of prior context use. They are
  not selector inputs.
- `provenance_links.source_type` membership is a **`provenanceSourceable`
  declaration on the entity registry** (B12F/B12G); the database CHECK is a
  format constraint, and `isProvenanceSourceType` is the check. Validation runs
  in `writeProvenanceLinks` — the entrance — rather than at each caller, and an
  unknown value is an error rather than a dropped row.

  Do not keep a second copy of the list. A Set that drops an unrecognized
  value loses provenance without an error.

  | value | rule |
  |---|---|
  | `run` | a run id. Do not record `run_step` |
  | `user_confirmation` | the stored token, declared on a registered `user` entity |
  | `source_snapshot` | `retrieval/sourcePolicy.ts` resolves it; it has no writer of its own |
  | `external_source` | the one provenance sentinel — outside material with no row. Runtime context items must resolve to typed product objects |

  `run_event` is not a provenance type. A run's internal structure is not an entity (B12C).

  `note` is a member: promoting a Note passage to a Knowledge Item records the
  originating Note here rather than widening `knowledge_item_sources.source_id`'s
  FK, which points at `sources(object_id)` and describes a curated citation path
  (B12A). `target_type` remains unconstrained and is a known follow-up.
- Internal run/activity/artifact records are valid source references via
  `source_object_type`/`source_object_id`, not fake internal URLs.
- `source_uri` remains external HTTP/HTTPS only.
- `PgActivityConsolidationRepository.runPending` runs visible Memory
  create-safety (`assessActivityMemoryDuplicate`) before `insertMemoryProposal`;
  duplicate visible Memory marks the Activity `processed` and does not create
  another proposal.
- Proposal rows are created from Activity only by `PgActivityConsolidationRepository` (the consolidation pipeline) and by the owner consolidating one record (`POST /api/v1/activity/:activityId/consolidate`, `PgActivityRepository.consolidate`, which runs the same create-safety pre-dedupe). Proposals remain `pending` until explicitly accepted.
- `PgMemoryApplyRepository.applyOnly` is the only path that creates active `MemoryEntry` from a proposal.
- No code path creates active Memory from source/evidence payload without proposal.

Future automated source work must enter the Sources/Activity → proposal path before Memory.

## Provenance Questions Answerable from Durable Records

| Question | Answer source |
|---|---|
| Which Activity generated this proposal? | `Proposal.payload_json["provenance_entries"]` with `source_type="activity"` |
| What source kind / URL was involved? | Pending: `Proposal.payload_json["provenance_entries"]`, including an entry folded from `source_activity_id`; accepted: `provenance_links` source row → `ActivityRecord.activity_type`, `ActivityRecord.source_url` |
| What trust state was known? | `Proposal.payload_json["provenance_entries"][*].source_trust`, `source_monitoring_result` |
| Was SourceMonitoring run? | `Proposal.payload_json["source_monitoring_result"]` |
| Which Proposal approved it? | `MemoryEntry.created_from_proposal_id` |
| Which MemoryEntry was created? | `Proposal.resulting_memory_id` (set at accept time) |
| What ProvenanceLinks survive after apply? | `ProvenanceLink` rows with `target_type="memory"`, `target_id=memory.id` |
