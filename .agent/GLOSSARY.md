# Glossary

Key terms used consistently across rainver. Implementation facts come from
schema, protocol, and `server/src/`. Unimplemented product words are not
defined here; see
[plans/unimplemented-from-guides.md](plans/unimplemented-from-guides.md).

---

**Deployment Instance**
One running installation (one server, one database). Hosts many spaces.
Runtime data lives under `RAINVER_ROOT` / `RAINVER_HOME` (default host
parent `~/.rainver-data`).

**Space**
Product-level isolation boundary for core data. A personal, household, or
team Space has primary key `spaces.id`. Core records reference it via `space_id`.

**User**
A person's instance-level account. A User can belong to multiple Spaces.
Each `space_memberships` row references `users.id` via `user_id` and records
the user's role and status in that Space.

**Agent**
An AI actor in a Space, distinct from a User. `agents` holds identity,
visibility and an optional `current_version_id`. `agent_versions` stores
immutable behavior and policy. A mutable [Runtime Profile](architecture/AGENT_RUNTIME_AUTHORITY.md#deployment-agentruntimeprofile)
(`agent_runtime_profiles`) configures deployment, including the ACP runtime,
backend and any Host binding. `model_provider` requires `model_provider_id`
and a model name. `runtime_native` stores neither.

**Run**
A durable execution record in a Space, optionally linked to a Session,
Project, Project Folder or Workspace Location. A Job may drive execution.
[`execution_kind`](architecture/AGENT_RUNTIME_AUTHORITY.md#run-authority-and-snapshots) determines what the Run records.

- `agent` identifies an Agent and AgentVersion. ACP dispatch requires a
  selected Profile, its snapshot, a runtime key and a Host.
- `provider_task` tracks one bounded ProviderTask across attempts, without
  an Agent, Profile or execution Host. On start it links the provider and
  ProviderTask control, delivery and snapshot records. Incidental calls
  such as reranking use the provider ledger alone.

`run_role` is independent (`execution` or `coordinator`). Rainver never
dispatches the coordinator Agent Run. It can finish without a Profile snapshot.

`Run.status` (`packages/protocol/src/runOrchestration.ts`):
`queued | running | cancelling | succeeded | failed | degraded |
cancelled | orphaned | waiting_for_review | waiting_for_dependency`

`Run.mode`: `live` | `dry_run`

A Run can produce Activities, Artifacts and Proposals. Display text alone
creates no [Artifact or Proposal](architecture/RUNS_AND_OUTPUTS.md#durable-outputs).

**Activity**
Raw input or event (`activity_records`). `source_kind` when set is one of
`user_capture`, `chat_message`, `external_chat`, `file_import`,
`web_capture`, `run_event`, `project_folder_event`, `system_event`,
`external_source`, `source`. Never becomes active memory directly —
flows through proposals first. `server/src/modules/activity/`.

**Artifact**
Persistent output of a run. Stored under `ARTIFACT_STORAGE_ROOT` (default
`$RAINVER_HOME/storage/artifacts`). Export:
`GET /api/v1/artifacts/{id}/export`.

**Proposal**
Durable record of a proposed change and its status (e.g. `pending`, `accepted`
or `rejected`). Agent proposals default to pending human review. For
[grantable System Actions](architecture/PROPOSALS.md#product-api), the server
may apply a proposal immediately only if it atomically consumes a matching
human-created `ActionApprovalGrant`. Unregistered types fail closed on accept.

**Runtime Context Gateway**
Sole entry point that reacquires typed canonical inputs, plans one
model-aware window, reauthorizes mutable authority, and persists an
ordered Invocation Delivery for managed or CLI execution.

**Invocation Snapshot**
Immutable safe record of one Delivery attempt. Stores source refs,
hashes, budget decisions, acknowledgements, and continuity cursors, never
raw rendered context.

**Knowledge Item**
Governed [Wiki](modules/knowledge-base.md) entry (`knowledge_item`) at
`/knowledge/wiki`. The Wiki lists items with `GET /api/v1/knowledge/items`
and reads a single item with `GET /api/v1/knowledge/items/{id}`. It submits
Proposals through the `knowledge.item.propose_create`,
`knowledge.item.propose_update` and `knowledge.item.propose_archive` actions.
A member of a target Space can explicitly
[import a snapshot published to that Space](architecture/SECURITY_AND_ACCESS_BOUNDARIES.md#8c-targeted-publications)
to create an independent private copy without a new Knowledge Proposal.
This grants no general direct-write authority.

**Card**
Schema-only spaced-repetition row (`cards` / `card_review_states` /
`card_reviews`). No server module and no review UI.

**Skill**
Procedural content a model can follow. Skills grant no permissions.
The [Skill library](modules/skills.md) preserves original package files.
Imported Skills require review and scoped bindings for Delivery. Built-in
[Role system Skills](architecture/CAPABILITY_WORKFLOW_SKILL_SYSTEM.md#role-system-skills)
use the Role resource configuration (`context_policy.system_resources.skills`)
in the Run's pinned AgentVersion without a binding. The Run does not read
the Role definition. The server defines the
[Rainver Work Skill](architecture/CAPABILITY_WORKFLOW_SKILL_SYSTEM.md#rainver-work-skill)
in code as a required part of the work surface, outside the library.

**Tool / System Action**
A code-owned atomic operation registered in `systemActions/`, invoked through
the permission-enforced gateway. A Skill's declarations grant no authority.

**Workflow**
An enforced process: the server controls order, gates, checkpoints and retries.
It starts Runs that may receive Skills and invoke Tools.

**Sandbox / execution host**
A registered Host daemon launches ACP runtimes under bubblewrap on the
built-in Host and usually natively on a paired trusted Host. On a trusted
Host, [read-only workspace access](decisions/0016-control-plane-execution-hosts.md#explicit-read-only-workspace-review-on-a-personal-host)
requires verified Linux bubblewrap support, including for read-only execution
workspace attachments. The daemon refuses unsupported launches.

**Managed Mode**
Rainver tracks and logs managed Agent Runs and sets `runs.source` to
`managed`. ProviderTask Runs do not depend on this nullable field, so
filtering by `managed` can miss tracked Runs. Host policy determines isolation.

---

## Ontology Vocabulary

Rainver's object model is compared against the Palantir Foundry Ontology's
Language / Engine / Toolchain decomposition in
[ADR 0012](decisions/0012-ontology-ownership-and-language-alignment.md).
Vocabulary was aligned **only where the semantics genuinely match**. This
section records both the alignment and the deliberate non-equivalences, so
that borrowed terms are not read as borrowed capabilities.

**Object Type**
The closed, code-declared kind of a `space_objects` row (`knowledge_item`,
`note`, `source`, `claim`, `inquiry_thread`, …). Determines ownership, read
gating, and which interfaces apply. Declared in the ontology registry, not in
per-space data.

**Object Profile**
A per-space, governed configuration layer *under* one Object Type: label,
field schema, extraction/retrieval policy, and UI config. It is not an Object
Type. `type` and `kind` are near-synonyms in English; these are different
layers. A profile changes presentation and defaults; it can never create a
new Object Type or move a row across domain ownership.

**Link Type**
A code-declared edge type on `object_relations`, carrying its legal endpoint
Object Types and its governance level (direct write or proposal-gated).
Endpoints are declared and constrained. Do not treat the column as an
unconstrained string.

**Interface**
A declared capability of an Object Type: `ContentAccessible`, `Retrievable`,
`Graphable`, `Evidenceable`, `Governed`. Declared in the ontology registry; a
declaration must be backed by an implementation. One registry. Do not keep a
second per-mechanism type list.

**Aggregate Root**
A domain table with independent identity, cross-domain references, or its own
visibility requirement. Only aggregate roots become `space_objects` rows.

### Deliberate non-equivalences

Terms *not* adopted, and capabilities *not* implied by the terms that were:

- **`SYSTEM_ACTION_REGISTRY` is not renamed to "Action Type."** It also carries
  actions that operate on no single object (connection creation, backfill
  start, `authorization.request`), which a Foundry Action Type never does. Its
  entries with a non-empty `applies_to` are the object-bound subset.
- **Proposal is not "Submission Criteria."** In Foundry, review conditions are
  embedded in an action definition. Here a Proposal is a first-class entity
  with its own table, lifecycle, applier registry, and policy gate — a heavier
  concept that the borrowed term would understate.
- **There is no Object Set query language and no typed client SDK.** Reads go
  through owning module services and the content read gate.
- **There is no Workshop equivalent.** Applications are built as frontend
  modules, not composed from the ontology at runtime.
- **There is no ontology branching, release, or staged rollout.** Definition
  changes are code changes; schema cutover is a full database reset.
- **Object Types are code, not data.** There is no user-facing self-service
  modelling surface. Third-party extension happens through plugin modules that
  register into the ontology registry and ship their own migrations.
