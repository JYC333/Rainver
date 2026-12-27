# Projects

Implemented separation: [ADR 0027](../decisions/0027-problem-engine-research-separation.md)
places method/round authority in [Inquiry](INQUIRY_PROBLEM_ENGINE.md) and
execution-call authority in [Research](PROJECT_RESEARCH_CALLS.md). Task
status and the single-Task Plan execution graph retain their own authority.


## What is a Project?

A **Project** is a goal-oriented knowledge and activity container.
It organises activities, artifacts, proposals, agent runs, and owned Project Folders around a long-lived objective.
It is the stable ownership and context boundary for durable objects — not a task manager or execution environment.

A Project may carry `focus_area_id`, pointing at the long-term focus area it
serves. The Project detail page exposes that classification through the
existing Domain picker to active Project writers. Clearing it is allowed. This
is navigation only: it is not containment, it transfers no read access, and
Project membership is unaffected. See
[ADR 0015](../decisions/0015-focus-area-classification.md).

## What is a Project Folder?

A **Project Folder** is the logical file/code identity owned by a Project.
Physical checkouts are modeled separately as `workspace_locations`, each bound
to one `hosts`/ExecutionHost. Server-host Locations are where agents inspect
files, create sandboxes, run commands, collect diffs, and validate changes;
remote trusted-host Locations run in the daemon-owned checkout. Files & Code
reads for a remote Location are authorized by `projectFolders`, then pulled
through `hosts`' `connectionRegistry` and executed by the daemon's shared
`@rainver/folder-read` package. Capability code belongs to the logical
Project Folder, not to one machine.

## Project vs Project Folder

| Concern | Project | Project Folder |
|---|---|---|
| Purpose | Goal / knowledge / context | Logical file/repository identity |
| Holds | Activities, artifacts, proposals, runs, memory | Repository identity and capability code |
| Created by | User — named objective | User or system — registers a logical repository |
| Cardinality | One Project → zero or more Project Folders | One Folder → one Project; one Folder → one or more Locations |
| Capability outputs | Digests, artifacts, proposals, project memory | Capability code itself |

A Project owns zero or more Project Folders directly (`project_folders.project_id`, non-null, single-owner FK) — there is no link/association table and no Folder role vocabulary. A Folder may have several physical Locations, but a Location belongs to exactly one Folder and one ExecutionHost. A physical checkout cannot be shared across Projects; multiple questions/features over one repository belong in one Project as Threads, Tasks, Decisions, Experiments, or Workflows.
Capability code lives in a Project Folder; its outputs (digests, artifacts, proposals, memory) belong to a Project.

## Information flow

External information should enter the system through the canonical provenance chain:

```
Activity -> Artifact -> Proposal -> Knowledge / Memory / Card
```

Do not write external information directly into active memory.
Each step adds trust validation and human review opportunity.

## Data model

### Project

| Field | Type | Notes |
|---|---|---|
| `id` | UUID string | Immutable primary key |
| `space_id` | FK → spaces | Hard access boundary; always included in queries |
| `owner_user_id` | FK → users (nullable) | Who controls the project for ACL |
| `name` | string | Unique among active projects within the space (partial unique index `uq_projects_space_name_active`) |
| `description` | text (nullable) | Optional long-form description |
| `status` | string | `active` \| `archived` \| `deleted` |
| `current_focus` | text (nullable) | Generic foreground/display focus for non-Inquiry work; Auto Research does not read or write it as a Question authority |
| `focus_area_id` | FK → focus_areas (nullable) | Domain classification for navigation only; never changes Project access |
| `settings_json` | JSON (nullable) | Flexible per-project configuration |
| `active_brief_version_id` | FK → project_brief_versions | Current immutable Brief version, constrained to the same Project/Space |
| `active_instruction_version_id` | FK → project_instruction_versions | Current approved Project Instruction, constrained to the same Project/Space |
| `created_at` / `updated_at` | datetime | Standard timestamps |
| `archived_at` | datetime (nullable) | Set when archived |
| `deleted_at` | datetime (nullable) | Soft-delete marker |

Archiving is a centralized, transactional lifecycle operation. It preserves
historical Tasks, Runs, Artifacts, Memory, and Corpus content, while pausing
active Automations, Project Source bindings, and Source post-processing rules,
pausing Project information monitoring and its schedule under the Project lock,
pausing the active research workflow, cancelling non-terminal managed research
operations, and cancelling queued/running Workflow Executions while blocking
all non-terminal nodes. It cancels undispatched Jobs and Runs, and terminalizes
the coordinator Run so no reconciler can continue the
archived Project or leave a permanent `waiting_for_dependency` record.
For a child Run with an execution lock or persisted launch, archive records
`cancelling` and queues a durable stop request. The execution Job keeps its
recovery path until the Host confirms that launch exited.
Reactivating a Project does not automatically resume any of those components;
each must be reviewed and resumed through its owning module.
Project-scoped mutation gates reject writes while the Project is archived;
only the centralized Project lifecycle update/archive path may act on an
archived row. This prevents delayed proposals, retries, or schedulers from
restarting work after the archive transaction commits.
Work producers serialize with archive by locking the Project row in the same
transaction that creates a managed operation, automation execution, Source
post-processing run, Source binding, or research workflow/stage. Initial-intake
draft saves, research-question changes, and incremental-trigger consumption use
the same fence. The aggregate lock order is Project, then Operation/Automation,
then Research Workflow.

Before archive's Project lock, the root owner pre-discovers every affected
Workflow coordinator/node Run and admits the full sorted linked-request set.
The same transaction cancels Workflow state, writes Job/Run cancellations or
stop requests as appropriate, and publishes Proposal/request outcomes for Runs
that can already be ended. Storage failure rolls the Project archive back. The status-update entry
uses the same owner. Nonlocking writer preflight does not replace the locked
current-authority check. New Run membership after admission conflicts without
late key acquisition; no automatic retry or approval mapping is enabled.

### ProjectFolder (logical, owned, not linked)

A Project Folder is a registered logical repository identity owned by exactly
one Project — there is no association/link table and no Folder role
vocabulary. `project_folders.project_id` is a direct, non-null,
single-owner FK.

| Field | Type | Notes |
|---|---|---|
| `id` | UUID string | Primary key |
| `project_id` | FK → projects | Direct owner; not nullable |
| `space_id` | string | Must match the owning Project's space |
| `kind` | string | `code` \| `data` \| `docs` |
| `is_primary` | boolean | At most one primary Folder per Project |
| `protected` | boolean | Safety flag gating destructive path operations; not an ACL |
| `repo_url`, `default_branch` | string \| null | Logical repository metadata; a Folder created from `repo_url` clones only an `https://` source, never `http`/`ssh`/`git`, a server path or `file://` |
| `snapshot_retention_days`, `snapshot_max_count` | int \| null | Code-patch rollback snapshot policy; falls back to the Space default |
| `status` | string | `active` \| `archived` \| `stale` |
| `created_at` / `updated_at` | datetime | |

### WorkspaceLocation (physical checkout)

`workspace_locations` binds a Folder to one ExecutionHost. It carries the
server-only `root_path` or remote display label, branch/head/dirty observations,
and the persisted `execution_ready` fact. A remote Location never carries a
server path. A Folder has at most one active execution Location. New work and
new attachments select only that active row; an explicitly replaced Location
becomes stale and remains executable only for initialized Conversations that
already pin it. Archived rows are non-executable history. Task Runs may bind
to the active Location directly. Project Conversations pin their Primary
Location (or a Conversation-owned managed workspace) in the execution context
and never consult a Folder-level preferred Location.
An initialized Conversation may also retain same-Host attachment pins when a
new active checkout is selected. Any selected Host, including the built-in
server Host, can receive an explicit read or write attachment grant. The Host
namespace still confines every bound Location to its authorized root; a write
grant does not bypass that containment boundary.

A Folder has no separate owner, visibility, membership, or access-level
authority — it inherits its owning Project's ACL completely. Unregistering a
Folder removes only the registration row; it never deletes, moves, or
rewrites the physical directory. A physical folder cannot be shared across
Projects, and V1 has no Folder transfer between Projects.

### ProjectMember (project memory ACL)

| Field | Type | Notes |
|---|---|---|
| `id` | UUID string | Primary key |
| `space_id` | FK -> spaces | Same hard boundary as Project |
| `project_id` | FK -> projects | Project whose concrete memory can be read |
| `user_id` | FK -> users | Space member receiving project-level access |
| `role` | string | `owner` \| `member` \| `viewer` |
| `status` | string | `active` \| `invited` \| `revoked` |
| `created_at` / `updated_at` | datetime | |

`project_members` is the ACL used by memory read/retrieval surfaces for
project-scoped memory. It does not make project memory public. In shared spaces,
concrete project memory is readable only by the project owner or an active
project member; `viewer` can read gated memory but cannot mutate project
metadata or public summaries.

Every membership write (`PgProjectRepository.addMember` / `removeMember`) runs in
one transaction that first takes `lockProjectAudienceForChange` (`FOR NO KEY
UPDATE` on the Project row). This is the fence that `lockProjectAudience`
(`projects/access.ts`) shares with any decision resting on the Project's whole
current audience, for example a briefing reference's model Delivery.

Project roles are `viewer` < `member` < `owner`. Adding a member or changing a
role goes through `assertCanGrantRole` (`access/roles.ts`): the Project's owner
and the Space's owner may hand out any role, a Space admin up to `member`, and
changing someone's role needs standing to grant the role they hold now.

### Project member management in the web app

The **⋯** menu beside the Project name has a **Members** action for the Project
creator and Space owners/admins, reachable from every Area. It lists the existing Project roster alongside the creator,
selects candidates from active Space members, and uses the existing Project
membership add/update/remove APIs. It does not send account invitations or
add a person to the Space; use Space invitations first. Project creators and
Space owners may grant `owner`; a Space admin may grant up to `member` and
cannot replace or remove an existing `owner` membership. The creator's access
is intrinsic and cannot be removed through a membership row.

When **Members** first opens, it requests the Project roster and the Space
member list in parallel. The dialog shows **Loading members…** until both
requests succeed, then displays the member content. If either request fails,
the dialog keeps the loading text visible and shows the error with **Retry**.
Retry requests both lists again in parallel and clears the error once both
succeed.

Project metadata responses and list rows include `current_user_can_read` and
`current_user_grantable_member_role` (`owner`, `member`, or null). The latter
is about managing the roster, not permission to read internal Project work.
Space administrators who are not Project readers can open Members and add
themselves if they need internal access; the UI never treats their management
capability as a read grant. The Project list filters ordinary Space members
through the canonical Project read predicate before counting, ordering and
pagination; being in the same Space does not expose another Project's list
entry. Space owners/admins retain metadata entries for membership management,
with a membership-required marker when they cannot read the internal work. A
non-reader's directly addressed Project page displays public metadata and an access explanation,
without requesting the internal overview or mounting Area/Room content. If
access disappears between metadata and overview reads, retain only public
metadata and switch to the same access explanation. Truly missing or
cross-Space metadata still answers 404.

Domain contents use the same Project list predicate before keyset pagination.
The browser and Web personal Assistant share this read. The Space management
exception covers Project metadata. Nested objects keep their independent
content policy, and their summary titles also pass Source consent for model release.

The Web personal Assistant shares the browser's active membership list and
reader roster. The membership list follows the Space-level ACL for roster
management. The reader roster requires current Project read access and gives
the same 404 for missing and inaccessible Projects. Model delivery records the
Project and the membership or account IDs supplied by the corresponding read.

Reuse / Dependency Check: this surface reuses `project_members`, existing
membership APIs and role-grant checks, `accessibleProjectIds`/`canReadProject`,
the Space member directory, shared Dialog/Select/Button and i18n. No schema,
authentication mechanism, invitation flow or dependency is added.

### Project Agents

A Project's Agent list is `project_agent_links` (schema
`server/src/db/schema/projectAgents.ts`, owner `server/src/modules/projects/`):
one row per Project × Agent recording status (`active` or `removed`) and who added it.
Creating a [standard Agent](../modules/agents.md#reusable-agent-identity-and-project-boundaries)
with a Project, including from a Role, automatically upserts the active link
in the creation transaction. The link references the same Agent definition,
runtime profiles and memory across Projects and Rooms. Adding the Agent to
a Room roster (`room_agent_members`) is a separate action.

- **What a link allows.** For ordinary direct chat in a Project
  (`agent.chat.send` with `project_id`), the person must independently have
  read access to the Agent's content. A `room_only` entry grants no direct
  chat access. The Agent must be `active` and have a current version.
  Ordinary direct chat excludes managed Assistants (`system_assistant`).

  The Agent's first turn in a Session requires an active Project link, whether
  the send creates the Session or uses one created empty by `session.create`.
  The admission check holds the link `FOR SHARE` and returns 409 if no active
  link exists. If the same Agent already has a Run in the same Session, the
  server skips only this link check. Chat can continue after removal if all other
  admission checks still pass. It has Project context, belongs to no Room
  and reads no Room history.

  `projectUsesAgent` also recognizes the Project's own managed Assistant.
  For unattended turns in a private Project conversation, only the server's
  `project_now` path admits that Assistant. It rechecks `projectUsesAgent`
  on every turn regardless of prior Runs.
- **Its own Host thread.** Each Host-bound Project direct Session owns a
  Conversation thread per Agent (`host_threads.container_kind = 'conversation'`,
  keyed by `(session_id, agent_id)`). Managed mode uses cwd
  `conversations/<session_id>` and runtime profile
  `agents/<agent_id>/profiles/conversation/<session_id>/…`. An isolated
  Location launch uses the Session × Location worktree and the Agent's
  [workspace profile](../modules/hosts.md#isolated-execution-workspaces-adr-0029).
  See [Host direct chat rules](../modules/hosts.md#direct-chat-containers-and-archives)
  for Run visibility, reset, restore and deletion. Room-only Location rules
  (stale-Location admission, isolated-workspace rebinding) do not apply.
  A Project Session that previously ran in the shared Agent × person container
  starts a fresh Conversation container. History is replayed into the fresh
  vendor session. The server refuses a retry of an old failed turn for
  review because its pinned thread changed.
- **What a link does not do.** It grants no Room membership or Room history.
  For Project readers, both list and single-entry reads require an active link
  and an unarchived Agent. Viewers need Agent content access or current
  permission to use the Agent in at least one Room in this Project. Without
  content access, they see a `room_only` entry with no description. It grants
  no access to Agent content, direct chat, configuration or global history.
- **Who may link.** A Project writer (`project.agent.add`, rechecked under the
  archive fence), for an Agent in the Project's Space that they can read,
  that is `standard`, active, and — unless it
  is `space_shared` — their own. Cross-Space links are impossible by the
  composite foreign key. `project.agent.remove` needs the same writer
  authority and an Agent the remover can read; it leaves every Room roster as
  it is. That the link is still active is the first execution's precondition,
  not authority: a replay of a removal that succeeded returns its stored
  receipt (live writer and read authority are still rechecked), while a fresh
  removal of an unlinked Agent answers 404.
- **Default model.** Reading or saving the default requires Project write
  access, Agent content read access and an active link.
  `GET /api/v1/projects/:projectId/agents/:agentId/default-model` returns the
  saved default and Host-bound runtime options, which may include unavailable
  Profiles. An optional `last_used_selection` is only a suggestion.
  `project.agent.default_model.save` stores a usable Host-bound runtime Profile
  on the link with at most one model selection validated against its advertised
  options. Passing `conversation_default: null` or removing the link clears it.
  The web menu offers **Set Project model** to writers only for active Agents
  without `room_only`. The dialog can save a selection but cannot clear it.

  Ordinary Project direct chats can inherit the default on creation or from
  a pre-created draft with no Run, backend binding or initialized execution
  context, provided the saved Profile is still usable. Room conversations
  resolve defaults per Agent at initialization. A non-null Room runtime
  overrides that Agent's Project default. In both cases, explicit runtime
  and session choices take precedence. Inherited settings apply only to the
  matching Profile after reconciliation with its current options. Changing
  the link default does not update initialized conversations.
- **Room interplay.** `room.agent.add` and `room.agent.add_preset` upsert the
  link in the Room transaction. Re-adding an active specialist repairs a link
  removed from the Project list or missing from a roster that predates links.
  `room.agent.remove` keeps the link. See [Room roster rules](../modules/rooms.md#mutable-roster-and-room-only-privacy)
  for who can repair a link and when re-adding refreshes grants and advances
  `roster_revision`.
- **Reads.** `GET /api/v1/projects/:projectId/agents` (Project readers; `q`,
  `limit`, `offset`; `viewer_can_write`) returns each Agent with the Rooms it
  is in **among Rooms the viewer is an active member of** — never a hint of a
  limited Room the viewer is outside (ADR 0018 decision 3).
  `GET /api/v1/projects/:projectId/agents/:agentId` checks list visibility
  independently of paging. It returns 404 for a removed link or any entry
  outside the viewer's list. A viewer who can use the Agent in a Project
  Room but cannot read its content receives a `room_only` entry.
  `GET /api/v1/projects/:projectId/agent-candidates` returns the viewer's
  linkable Agents with `linked`.
- **Reusable identity cutover.** `0019_agent_workspace_and_conversation` makes every
  standard Agent reusable through this relation. Its old Project survives as
  `access_project_id`, an independent content/policy scope that linking never
  widens. Missing original links are backfilled, removed links stay removed,
  and existing Sessions, Runs and default Profiles are untouched. Conversation
  setup and backend options use the Conversation Project to admit Locations,
  never the Agent's content scope. See [Agents](../modules/agents.md#reusable-agent-identity-and-project-boundaries).
- **Migration.** `0019_agent_workspace_and_conversation` backfills links from Agents created
  in the Project (`agents.project_id`) and from mainline-Room specialists. It
  deliberately does not read limited-Room rosters, which would turn a private
  roster into a Project-wide fact.

The web surface is `/projects/:projectId/agents`
(`modules/projects/agents/`): **Add existing Agent** (primary, server search
and paging), **Create new Agent** (secondary). The `/agents/new` form
preselects this Project and lets the user change or clear the selection; its
model default and services are then this Project's Space's
([Creating an Agent](../modules/agents.md#creating-an-agent-one-flow)).
On return with `created_agent`,
only Project writers may see an add prompt, and only if the ID is absent
from the currently loaded list. The link may already exist. Other actions
include **Use in this Project** for active Agents the viewer can read
(`/projects/:projectId/agents/:agentId/chat`, the shared `ChatPanel` with
`projectId`; its "not on this Project's list" notice comes only from that
single-entry read's 404), **Add to Room** (a chosen Room from the viewer's Rooms index; a
private Agent is shared only with that Room's current members after its owner
confirms), and **Configure** (`/agents/:id`).
For a `room_only` entry, **Open Room** goes to the first listed Room's
Members page or, if none is listed, the Rooms index. The entry offers
neither direct chat nor the actions dropdown.

Reuse / Dependency Check
- Existing repository capability found? Room roster add/presets, the Agent content ACL (`contentReadSql`), Project writer/archive fences, operation-core registrations and route adapters, `escapeLikePattern`, the shared ChatPanel direct conversation.
- Existing installed dependency found? Drizzle schema/migrations, zod, Radix-based shared controls, i18next.
- Mature external option evaluated? n/a — domain authorization relation.
- Chosen approach: extend (one link table and two core commands; no new subsystem).
- Why: Room rosters cannot express "works for this Project but is in no Room" without making Project use a Room audience.

### ProjectPublicSummary

Two tables, one row each per Project, because the draft a writer edits and the
snapshot every Space member reads must not be the same row: saving a draft
would otherwise replace what readers see before anyone reviewed it.

`project_public_summaries` is the **draft**:

| Field | Type | Notes |
|---|---|---|
| `id` | UUID string | Primary key |
| `space_id` | FK -> spaces | Space-public discovery boundary |
| `project_id` | FK -> projects | Unique current draft per project |
| `summary_text` | text | Redacted, high-level project brief only |
| `topics_json` | JSON array | Public aliases/topics for retrieval |
| `highlights_json` | JSON array | Public high-level highlights |
| `source_refs_json` | JSON array | Pointer metadata only; no raw memo/doc content |
| `redaction_version` | string | Sanitization contract version |
| `draft_version` | integer ≥ 1 | Incremented by every save; a publish names the version it approves |
| `updated_by_user_id` | FK -> users (nullable) | Last human updater |
| `generated_by_run_id` | FK -> runs (nullable) | Optional generating run, same project/space |
| `created_at` / `updated_at` | datetime | |

`project_public_summary_publications` is the **published snapshot**: the same
content columns copied from the draft at publish time, plus
`source_draft_version` (the draft version that was approved),
`published_by_user_id` (nullable FK -> users) and `published_at`. Publishing
again replaces the row; revoking deletes it.

Project public summaries are intentionally separate from project memory. They
are designed for cross-project discovery and inspiration: the published
snapshot is space-public and indexed as retrieval object type
`project_public_summary`; the draft is never indexed or served to readers.
They must be sanitized before write; source refs may identify public pointers
but must not embed raw private memory, memo excerpts, document bodies, or other
concrete project content.

### Project Kernel

Every Project is created with an immutable, published `project_brief_versions`
v1 row, even when all optional Brief fields are empty. Later edits append a
draft; a writer submits it for review and only a Project owner or Space
owner/admin may publish it and move `projects.active_brief_version_id`.
Each Brief version freezes the Project status, current focus, confirmed
decisions, workspace identity/boundary, source references, and
authorship alongside goal/scope/success/constraints/assumptions. Goal-only UI
edits carry forward the user-owned aggregate fields; the server snapshots the
current Project-owned status/focus in the same transaction.
The goal editor loads its active Brief and pending drafts together from
the version list on open. Draft creation and
publication check this expectation under the Project lock. Corrections of
guarded drafts keep their original expectation. The editor skips pending
versions whose expected active Brief has since changed.
Brief citation JSON is author-supplied. Reserved internal summary-lineage types
in that JSON make the Brief unverifiable. For a new public-summary citation,
the Brief write command accepts `summary_citation_expectations` with the cited
Project ID, publication ID, and source draft version the author selected.
The server verifies those versions in the Brief creation transaction and
records the matches in its own binding column. Copying a Brief with
`base_brief_version_id` inherits its recorded bindings for retained citations.
Definition proposal acceptance inherits from the locked active base Brief.
Historical or new citations without a server binding are unverifiable.
Existing citation JSON stays as written, and a bound Brief is withheld if the
recorded publication no longer releases.

A Project's **mainline Room** is a second structural singleton on the same
footing ([ADR 0018](../decisions/0018-room-as-visibility-boundary.md) decision
4): created in the same transaction, present with the Project, empty until a
user explicitly opens a Conversation draft. "A Project with no Room" is not a
state, so no caller handles its absence. Standard Project/Room creation provisions no
Assistant and opens no Conversation; the explicit draft action performs lazy
manager provisioning and exposes execution preflight. `PgProjectRepository.create`
writes `rooms` and `room_user_members` directly through `PgRoomRepository`,
rather than through `RoomService`, because that service opens its own
transaction and asserts writer authority on a Project that does not exist yet.

`project_instruction_versions` follows the same lifecycle; only the active
published Instruction is runtime-authoritative. Brief writer authority and
Instruction/publish owner-level authority are rechecked and locked inside the
mutating transaction, so concurrent member revocation wins deterministically.
A Project has no type field ([ADR 0019](../decisions/0019-project-has-no-type-field.md)).
What kind of work a Project is, is derived, never declared: the accepted Brief's
goal says how it advances and the Agent reads it every turn, and what the
Project comes to hold (Threads and Sources, or Tasks and file changes, or
recurring Tasks) is its shape. A Project may change shape as it goes. No
surface shows a type label. When a kind of work needs structure the shared
model lacks, the answer is a new object owned by an Area, never a mode that
switches behaviour.

`inquiry` and `decision` are entities with their own surfaces, not ways of
advancing work: asking is how research starts and deciding is where it ends,
and a Project that advances by delivery makes decisions too. Inquiry's pending
Candidates reach the shell through its attention adapter.

### Standard creation and PhD onboarding

Standard Project creation writes a name and an optional Brief. It binds no
Sources, creates no Workflow, installs no starter content, and records no type.

When the PhD Application plugin is enabled in the active Space, New project
shows project types as buttons below the name field, with Standard project
selected by default. Both types ask for a name only. Selecting PhD requests an explicit onboarding operation
through the same Project command. Dedicated PhD creation selects the PhD
Overview while the binding is effective. An ordinary Project bound later keeps
its Pulse and shows the package navigation under Areas. The command provisions
the managed mainline manager, replaceable Role member and initial conversation
draft in the Project transaction, using the existing Room and Role writers. See [PhD Application](OFFICIAL_OPTIONAL_MODULES.md#dedicated-creation-and-manual-opportunity-discovery).

User-visible Project initialization is complete when the active published
Brief defines a Project goal or core problem. Publication/review metadata does
not establish that state by itself, and downstream Inquiry Threads, Workflows,
Runs, Sources, Providers, or Folders are not initialization prerequisites.
Those records describe readiness or work progress after initialization. The
Overview exposes this distinction as `definition_status`; a Project may be
initialized while nothing is under way yet.

Standard Project creation starts with each Area's empty state. Classification comes from the
goal and the Project's contents (ADR 0019); starting shape is each Area's
empty state; extraction profiles are chosen per binding in Project Sources;
Workflows are started explicitly. Do not add a creation-time preset that
bundles those choices.

Academic research is a set of Sources and an extraction profile, not a project
type. Binding active arXiv and OpenAlex channels with the `academic_paper_v1`
profile is done from Project Sources like any other binding; paper/citation
objects are represented through the core relation/object model and surfaced
through the project corpus and graph lens, not through a second project
hierarchy. The generic standing/focus Project Research surface belongs to the
Research Area and is reached the same way by every Project. Material triage,
reading state, Project Notes, and report snapshots do not share the Project
Overview surface either.

Screening criteria are generic with one declared extension point. `include_keywords`,
`exclude_keywords`, the date range and `required_evidence_fields` apply to any
domain. `source_restrictions` is where material may come from — journals,
outlets and sites are one concept (`source_restrictions`).
Domain-specific axes live in `domain_criteria_json`, whose **legal keys come from
the extraction profiles the Project's active source bindings name**: writing a
key no bound profile declares is refused with the legal set named, rather than
accepted and ignored. `academic_paper_v1` declares `methods`.
`generic_document_v1` declares none, so a Project screening
only web material has no domain axis to screen on. This is the middle path
between a fixed paper-shaped column every domain carries and an unconstrained
JSON bag nobody can validate.

The Project Sources surface reads and writes these criteria. It renders generic
fields for every Project and renders each domain-specific field only when the
API's `available_domain_criteria` reports that an active bound extraction
profile declares it. Saving criteria updates the `project_criteria` snapshot on
existing non-archived project post-processing rules; Auto Research rule creation
and reuse load the same current criteria. The structured screening instruction
therefore applies keywords, exclusions, domain axes, date bounds, source
restrictions, and required evidence fields to every item decision instead of
leaving the criteria as storage-only metadata.

Project source bindings may select an extraction profile through
`extraction_policy_json.profile_key`. The registry owns dispatch while each
domain registers its materializer: `academic_paper_v1` creates
`space_objects` + `sources` + `academic_papers`, and
`generic_document_v1` creates a generic `source` object keyed by the
SourceItem's canonical URI. Initial ingest only creates Project item links and
SourceItem corpus rows. Materialization runs later, when the Project corpus row
reaches `relevant` or `included` through either automated screening or an
explicit user triage action.

Both profiles write the resulting Reference through
`source_item_references` (a later item merged into an existing paper or document
first rewrites its `academic_papers` row or `sources` record, the lock the model
channel's release shares; see [agents](../modules/agents.md)); the existing corpus promotion then replaces the
SourceItem target with `object_id` while preserving triage/read state and
SourceItem provenance. Newly materialized objects carry
`space_objects.primary_project_id`, so the shared content-access predicate
requires Project membership, and they are graphable through the ordinary
`source` ontology registration without a lens-specific branch. Materializer
failures are isolated behind a savepoint so one rejected item does not abort the
surrounding source/corpus transaction; a lock or serialization failure (deadlock,
lock timeout, 40001) is the transaction's own and fails the whole triage instead of
committing it without the merge. The triage writer takes its Project before any
Source row; a model release in a Team Space takes the reader's Projects first too.

Migration choice for the ingest-to-triage behavior change: existing Reference
objects and already-promoted corpus rows are left unchanged. There is no
destructive rewrite or bulk reassignment of their Project scope. Future
materialization, including reruns for SourceItem rows that have not yet acquired
a Reference, follows the post-triage rule.

The `project_research` module (`/api/v1/projects/{id}/research/*`, see below)
adds a project-owned research workflow foundation on top of Project Corpus:
research profile state for the general workflow API, workflow/stage/checkpoint
state, Artifact-per-stage links, project screening criteria, and a
evidence-matrix read model. The general workflow-start endpoint may require
an approved profile, while the Auto Research initial-intake endpoint collects
its own research question and execution selection in one explicit setup action.
Question refinement persists a versioned bounded research context and returns
its `research_context_version_id`: `scope.in` and
`sub_questions` guide provider-specific query planning and become short
post-processing inclusion criteria, while `scope.out` guides query planning and
becomes exclusion criteria. Canonical `must_have` and `nice_to_have` criteria
also cross the materialization boundary into screening and synthesis; they are
never reconstructed from the executable provider query. The complete research
question remains the screening objective. The same normalized context is persisted in workflow/operation state
and supplied explicitly to synthesis and critique, so discovery, screening, and
reporting use one scope without copying a potentially long question into a
200-character criterion field. Discovery creates a project-owned
`research_query_strategy` from that immutable context version. Each provider
plan records at most four attempts per round (a cap on attempt records, not on
provider requests); every recorded attempt stores
its semantic query, exact compiled provider query, preview observation,
decision, and fingerprint. Persisted selected attempts are materialized atomically into
`source_search_specs`, Source Channels, and Project Source bindings. Initial
intake accepts only the materialized `query_strategy_id`; it never adopts or
mutates a free-floating strategy. `server/src/modules/research/queryPlanning/`
owns semantic planning, the adaptive ladder, and provider compilation. Preview,
scheduled scans, and history backfill all execute the selected spec's same
`compiled_provider_query_json`; no later stage recompiles it or substitutes the
complete research question.
Question-assessment confirmation creates an immutable context version carrying
the confirmed wording, scope, sub-questions, assessment, and Thread/session
provenance. Repeating confirmation while that same confirmation remains current
is idempotent and returns the existing context version. The web assessment
workspace compares its working wording and framework with that durable snapshot,
so unchanged content is displayed as confirmed rather than generating another
version.
Editing an approved research profile returns it to `draft` for general
workflow consumers. The module dispatches through existing Runs/Artifacts
rather than a parallel execution system. Its integrity gate writes an
`integrity_report` Artifact and a pending checkpoint after checking
workflow-scoped claim links for missing citations, missing evidence or
explicit gaps, evidence outside the project corpus, and missing experiment
provenance. It loads evidence, corpus membership and experiment references in
batches while retaining the per-claim findings and citation order.

### Research Area

`/projects/:projectId/research` is a compatibility entry. Focus/setup links
redirect to the selected problem's Research section, without creating a problem
when Thread context is absent. Standing opens the existing monitoring summary
at `inquiry?section=standing`. Reading,
Checklist, Reports and Runs redirect to `/inquiry/records` with query context;
report object URLs remain unchanged. See [P5 page routing](PROJECT_RESEARCH_CALLS.md#problem-workspace-and-page-routing-p5).
The records surface reads existing documents without initializing on mount.
New Sources bindings no longer opt into Standing comparison by default;
existing bindings and user-selected comparison keep their behavior.

Lightweight monitoring uses Sources annotation/relevance and the existing
InformationDigest, without FINER/refinement/Thread/report/critique/revision/
idea/experiment prerequisites. Shared generic screening criteria in Sources
remain independent from the monitoring configuration and do not gate it.
The canonical Room policy makes that distinction without changing deep-research
execution permission or Sources approval. The [compatibility and retirement summary](#deep-research-compatibility-and-retirement)
records retained API, Jobs, templates, prompts, managed profiles and schema consumers.
No instance in-flight inventory or real-use replacement evidence has been
obtained; no used template, schema, Job handler or historical reader is retired. Project Notes are a
separate surface at `/projects/:projectId/notes`; the reserved research roles
described below supply baselines to research services without creating a
duplicate Notebook tab:

- Project research notes are ordinary Notes, not a table of their own. Each is a `notes` row
  under the project's auto-created Knowledge Notes collection
  (`note_collections.system_role='project'`) carrying `primary_project_id`, so a
  project may have any number of them, or none. They store canonical Tiptap
  JSON, server-derived normalized text and hash, and an optimistic version.

  Five of them may carry a **system-reserved role** in `notes.project_role`
  (`understanding`, `questions`, `ideas`, `experiments`, and the quick-capture
  `inbox`, which is not part of the research baseline), scoped to
  `notes.role_project_id`, with a partial unique index enforcing one note per
  role per project. The role is what identifies the research baseline —
  **never the note's title**, which is a creation-time default the user is free
  to change. Membership belongs to the registry in
  `modules/knowledge/noteProjectRoles.ts`; the column carries only a format
  constraint (B12F). `server/test/noteProjectRoleGuard.test.ts` fails if any
  code resolves a project note by title again.

  A role with no note is a reported state, not an empty one:
  `resolveNotebookNote` returns `{ present: false, role, reason }`, and the
  focused monitoring comparison stops its stage and records
  `comparison_missing_baseline_role`; a standing batch records
  `blocked_baseline` and the missing role. Neither compares new material
  against an absent understanding. The baseline is a system read whose
  model-restated content lands in Project-shared outputs (scan summaries, evidence
  cards, Evidence Signals) that answer only to Project read and cannot carry a Note's
  Source policy. A Note with any Source lineage entry is therefore never a baseline,
  whoever queues (`notebookBaselineAdmissible`); it is reported the same way
  (`reason: "source_lineage_withheld"`). The queued Run freezes `baseline_note_id`,
  and the stage preparer's `authorizeAttempt` requires before every provider attempt
  that it is still a live, lineage-free Note (lineage is append-only). A Run queued
  before the id was frozen cannot show which Note it copied and is refused unsent;
  requeueing applies the admission rule. The same check
  (`comparisonBaselineAdmission`) runs again before an already terminal result is
  merged, at each publication entry: the standing batch settle (worker redelivery's
  `project_research_standing_reconcile` → evidence cards and advice) marks the batch
  `failed`, and the focused merge (`project_research_execution_nudge` → the completed
  Run's comparison results, then scan summary, evidence cards and Evidence Signals)
  fails the operation. A result without a frozen id, or whose baseline is no longer
  admissible, is never accumulated or published. Focused results are staged in
  `comparison_results_json` batch by batch and published together, so each staged
  result records the Run it came from (`comparison_result_run_ids`) and the final
  publication (`finalizeComparisonStage`) rechecks every one of those Runs' frozen
  baselines, not only the last batch's. A staged result with no recorded Run (staged
  before this was kept) or an inadmissible baseline is refused: it is moved back to
  the pending pool, nothing is published and the operation fails, so a retry compares
  it again under a fresh frozen baseline. Until then the staged entries are unpublished model text
  about Source items: the generic Project Operation read (`getContent`, behind
  `projects` operation get/list and the orchestrator's operation responses) returns
  one id-only entry per staged result, so progress counts still render, and never
  their stance, detail, affected sections or `comparison_result_run_ids`. The batch
  Runs themselves (focused `project_research.stage_key = monitor_compare` and standing
  `project_research_standing`) are read by every viewer, at every status, at summary
  level through the generic Run reads (detail, status, I/O, list, trace, turn stream,
  attempts, finalization/evaluation/verification): status, timing and usage stay,
  prompt input, output and error text do not. Only the focused final publication and
  the standing batch settlement, which read `runs` directly, release what a batch produced.
- the Reading List is a Project Corpus read model joined to
  `research_evidence_cards`. A deep-analysis run resolves
  `project_research.evidence_card`, creates the initial WHY/HOW/WHAT card directly,
  and records run/prompt provenance. Once a person edits a card, AI
  regeneration never overwrites it.
- `research_checklist_items` is the ordered progress document. People use CRUD
  directly; synthesis ideas/limitations and integrity alerts add
  `origin='agent'` items directly, dismissable like any other item.

Reading-list cards carry a "jot a note" action (`POST
/api/v1/knowledge/notes/jot`) that creates or appends to a note and records the
`note_link` in one call. It is offered only on rows with an `object_id`: a
corpus row targets exactly one of `object_id` / `source_item_id` /
`evidence_id`, and only the first is a `space_objects` row a link can point at.
Papers reach it because `academic/paperMaterializer` materializes them as
Source objects.

AI writes to the notebook are direct co-edits, not proposals (revised D2).
Every write path — user save, seeding, monitoring, ad-hoc analysis, rollback —
goes through the shared note writer (`knowledge/noteWriter.ts`), which bumps
the optimistic version, records a full-content row in `note_revisions`
(source, block-op diff, user/run attribution), and refreshes the retrieval
projection. Every path refreshes retrieval, including agent writes. Do not
leave that to the caller: a note an agent maintains then stays stale in search
until a human saves it. Starter notes are
created through the same writer as any other note rather than by a second
implementation of the same insert. AI edits are expressed as block-level ops (`append` / `insert` /
`replace` / `delete` against top-level Tiptap blocks), so untouched blocks are
carried over byte-identical and user formatting survives. The UI highlights the
latest AI edit with its diff and offers one-click rollback; restoring any
revision writes a new version, so history is never destroyed. Notebook chat leaves an overtaken version, deletion, repeated text or
large edit untouched and marks the private answer for manual review.
Only an applied edit offers Undo. Other ad-hoc workflows retain their
labeled append fallback.

The first completed synthesis seeds only empty version-1 role-carrying notes.
Later report snapshots never overwrite evolved notes. A project with
reports but no notebook is seeded from the latest non-rejected report on first
Area initialization. Area initialization also adopts starter notes that have
no role marker, once, by title. Title matching is legitimate only for that
adoption. It is not a general binding. The
two notebook analysis entries — Ask-AI (`research.adhoc_analyze`) and notebook
chat (`research.ask`) — are bounded single-shot structured generations with no
tools and no turns of their own. Under ADR 0022 they are ProviderTask
infrastructure, not Agent runtimes: each records an `execution_kind =
provider_task` Run carrying the ProviderTask control/delivery/snapshot
references, selects no Agent, AgentVersion or Runtime Profile, and is performed
in-process by the providers module rather than dispatched to an execution Host.
Because they route to no Agent, their capability ids are not required on the
system-managed research Agent. They are separately budgeted: at most
`RESEARCH_ADHOC_DAILY_RUN_LIMIT` of those Runs per project per UTC day, counted
per bounded task rather than per provider attempt.

Both entries are queued: the request admits a Run (`queued`, with no ProviderTask
attempt references yet), freezes the rendered instruction, output contract and
resolved provider/model, and enqueues one `provider_task_run` Job. Notebook chat
also persists its personal Session and user message in that transaction, returning
a safe keyed receipt with Session/Run/Job IDs and budget counters. Its browser
helper waits through read-only `GET .../notebook-chat/:runId` requests; it never
retries the write. The Run is private and linked to that Session. Every provider
attempt of either entry — including a credential retry and a structured-output
correction round-trip — revalidates in its own admission (`authorizeAttempt`) current
Project writer authority, the frozen readable Notes (their Source lineage included)
and selected Source material, destination-specific Source egress and provider
eligibility. The queued Run also freezes the Sources its prompt was built under:
each selected item's connection (`source_item_connections`) and the lineage
connections of every Note whose body it copied (`note_source_connection_ids`: the
context Notes for notebook chat, the target Note for Ask-AI), both entries.
Admission (`authorizeNotebookChat`, and Ask-AI's own transaction) holds every
lineage entry of those Notes `FOR SHARE` — provenance links and each referenced
item, snapshot and evidence row (`lockSourceLineageEntries`) — before their bodies
are read, so the body copied and the connections frozen come from one locked
snapshot: a concurrent `source.item.update` rebind or detach waits for the Run to
commit instead of leaving an empty freeze.
Every attempt and publication holds those frozen connections with the live closure
and requires the person to read each one and its egress consent to admit the
destination, beside the live lineage (`frozenResearchSourcePins`), so an item
rebound or detached after queueing never drops its original Source's read or
consent. A Run that froze either incompletely cannot show which Sources it copied
and is refused (409) rather than sent or written back. Released builds queue Ask-AI
without these fields (notebook chat was not queued there): such a Run still pending
at upgrade is refused and is asked again. Selected excerpts are read, sent and
checked against the written Note's audience only at full Source-item access
(`sourceItemFullContentReadClause`): a summary-level reader is served no excerpt, so
it never enters a prompt, passes a send recheck or reaches a Note. Notebook publication additionally
checks that the edited Note's readers can read every frozen context Note, its whole
Source lineage, every selected excerpt and every frozen Source; a refused edit
leaves the private answer available. A written-back Note (an edited one or a new
one) inherits the frozen context Notes' Source lineage through
`inheritNoteSourceLineage`, pinning `note_source_connection_ids`; an in-place edit
(notebook chat's edited Note, Ask-AI's target) re-pins the target Note's own lineage
too (`includeTarget`), since its body was in the prompt; and it gets a
`source_item` lineage entry for each directly selected excerpt
(`recordNoteSourceItemLineage`), pinned to the item's frozen and current
connections (`sourceItemLineagePins`); Ask-AI's edit gets the same item entries. If
that lineage cannot be kept (an item is gone, or its connection was not frozen) the
edit is not written. So the copy is withheld from whoever a lineage Source no longer
admits, like the text it came from, and a Note carrying it is never a monitoring
baseline. Canonical Note changes, the assistant message
and terminal success commit together through the Run terminal owner. Terminal Job
redelivery repairs only a missing message/nudge and never calls the model again.
Follow-up history carries the earlier answers' frozen Source/Note provenance, so
withdrawn context cannot be resent through an otherwise unannotated chat message.
Only the person's own messages and an earlier answer whose message row names
(`run_id`) a Run of this session that froze complete Source evidence (each item's
connections and the context Notes' lineage connections) are carried forward. Any
other prior answer — from another Run, without that evidence, or an older one that
kept its Run only in message metadata or not at all — is left out of the prompt
entirely, never back-filled from current bindings.
The worker rebuilds the request from that contract — never from the job payload,
so a re-resolved space default cannot change what a queued Run runs on — and
applies the block ops before the Run goes terminal. Do not apply them on the
request: a provider failure then surfaces as a 502 with no worker retry, and a
crash between the Run going terminal and the ops being applied leaves an edit
nothing will finish. Ask-AI's output contract is a `notebook_update`
ops document, applied through the same applier the research reconciler uses, so
the ops land on the target note as an `ai_adhoc` revision attributed to the
bounded Run; that applier is idempotent on the Run, so the reconciler remains a
safety net rather than a second writer. Question refinement stays an incidental
bounded call with no Run of its own, and resolves a provider only — it does not
manufacture the managed Research Agent or a Runtime Profile. `POST
.../research/reports` queues a `synthesis_only` operation over the current
reviewed corpus to create a new immutable snapshot. Materialization creates the
normal domain-owned `idea_review` checkpoint. Under the checkpoint policy
(`researchCheckpointPolicy.ts`, `.agent/architecture/SYSTEM_ACTIONS.md`) that
checkpoint is an informational record: it is auto-waived at creation, the
operation continues, and `reconcileIdeaReviewStage` completes it on the next
tick — the report's idea candidates stay reviewable on the report itself.

Notes also persist referenced source-item ids, on `note_revisions.refs_json`.
Applied AI updates merge their `refs` into that set — each write starts from
the latest revision's list — so integrity monitoring audits the material the
living understanding actually depends on instead of inferring citations from
prose. The owner of that list is `note_revisions.refs_json`.

### Automatic Project Research lifecycle

Initial intake starts with a stateless, managed-Provider question-refinement
interaction. The client may carry at most three rounds of clarification; the
server evaluates answerability plus FINER dimensions and returns bounded
rewrites, sub-questions, scope, and clarification prompts. Refinement is a
hard start gate: discovery and initial intake stay disabled until the assessment
passes (answerable with mean FINER score at least 3) or the user adopts one of
the bounded suggested rewrites. Drafts may still be saved before the gate
passes; the `question_refine_skipped` state field records whether
the gate is still outstanding. Saving or starting intake binds the selected
Research Workflow to an immutable Inquiry Thread revision. It does not copy the
Question into `projects.current_focus`.

Source discovery is owned by the `research` module. `POST
/api/v1/research/query-strategies/evaluate` is a keyed person command that
answers `202` with a content-free `data` receipt (`job_id`, nullable `run_id`,
`strategy_id`, `queued`/`running`/`succeeded`); a one-attempt Job then plans
and evaluates provider-specific queries from a persisted context version.
`GET /api/v1/research/query-evaluations/{jobId}` is the requesting person's
read of that Job's current status; the typed strategy result is released only
for a succeeded Job, after current context, Project and Source authority are
rechecked, and refused or foreign reads answer 404. The admission, replay and
replacement contract is owned by
[PROJECT_RESEARCH_CALLS](PROJECT_RESEARCH_CALLS.md#query-evaluation-job-owner).
The planner stores a bounded semantic
intent on the strategy (`semantic_intent`), records at most four
provider-specific attempts per round, and uses observed hit
count, sampled relevance, diversity, and duplicate rate to accept, broaden, or
narrow the next attempt. Four bounds the attempt records, not the provider
requests: each attempt is one 15-result preview, and the chosen query is
checked once more (no attempt record) with a target of 100 results. The Brave
compiler caps that check at 20. Materialized Brave backfill uses the selected
query's saved count of 15. Outside the
formal Job, a timeout, 5xx or 429 on any of these requests, that check
included, is fetched once more. Provider compilation is centralized in
`ResearchProviderCompiler`; source connectors execute compiled queries and do
not reinterpret research questions. `POST
/api/v1/research/query-strategies/{id}/materialize` is the explicit confirmation
boundary that atomically creates the selected Source Monitors and Project Source
bindings. Failure handling depends on the path. In the formal evaluate/retry
Job, providers are evaluated concurrently and any provider's preview error or
failed additional preview check fails the whole round, but only after every
provider's evaluation settles; the others are not cancelled and may keep
sending their remaining previews and check. None of the round's journaled attempts,
plan reset or selection is committed, so a failed retry leaves the plan's
earlier committed status and selection in place. The acquisition pipeline's and
monitoring's own evaluations instead record the failed attempt
(`error_class`), keep the best attempt already observed, or otherwise persist
the plan as `unavailable` (`failed` for a permanent error), and only warn when
the additional preview check fails. Backfill can reduce page size if the connector
supports it and the backfill request times out or receives an upstream 5xx.
Such an evaluation still completes normally: its
`unavailable` plans sit beside other providers' `selected` plans, and the
strategy is `selected` when any plan holds a selection. Materialization reads
only persisted selections: after its context and authority checks it answers
409 unless the strategy is `selected` or `materialized` (a strategy with no
selection is `failed`), then 422 when any requested provider lacks a selection.
The acquisition pipeline requests its fixed defaults (arXiv and OpenAlex), so
one default left `unavailable` fails its activate stage with that 422 even when
the other is selected; an approved monitoring replacement requests only its
plans that are `selected`.
Secrets remain in the trusted fetch channel. The
project-owned strategy id follows initial intake for reproducibility. The setup
surface exposes the assessment, selected provider queries, attempt observations,
and coverage warnings; raw model reasoning remains an internal implementation
detail. A provider plan carries only its most recent attempts (plus its
selected and latest observed ones) and its full `attempt_count`. Round 0 is the
original evaluation; each manual retry
(`POST .../{id}/providers/{providerKey}/retry`, same receipt and result read)
adds a round under the same four-attempt cap, which every path shares. Retry
applies only to an `unavailable` or `selected` plan of an unmaterialized
strategy; only a succeeded retry replaces that plan's selection with its new
round's choice. Once a person's retry of that strategy and provider has succeeded for
the context version, a fresh key is refused with 409 instead of resending; the
original key replays its receipt, and a fresh evaluate key for a completed
matching evaluation returns that Job's receipt. A plan can still hold several
rounds, so the full history is read page by page,
newest first, from `GET
/api/v1/research/query-strategies/{id}/providers/{providerKey}/attempts?project_id&limit&offset`.

Monitoring records immutable performance observations against the active query
version. A rolling window may propose one broader or narrower successor only
after the minimum sample count, hysteresis threshold, and cooldown are met. The
successor is evaluated from the stored semantic intent, never from a new LLM
reinterpretation. Activation remains proposal-gated, archives the replaced
Source channel/binding/scheduler task atomically, and retains activation history
for rollback.

Automatic research uses a long-lived workflow plus a managed
`project_operations` domain projection. Baseline and incremental work reuse the
same operation/step/link tables; progress JSON carries the run kind, query
fingerprint, source binding/rule/plan ids, watermark before/after, current
stage, checkpoint ids, and idempotency key. Each observation, retry, resume,
rescan, or terminal-Run event starts a new immutable Workflow Execution pass;
completed executions are never reopened and their DAGs never cycle.
Human-review checkpoints are workflow-scoped records whose
`machine_result_json.operation_id` identifies the one operation projection
they govern. Operation lists use that operation id, not workflow id alone,
when rendering review attention.
Production callers enter through
the logic-free `pipeline/researchPipelineService.ts` command façade; the
internal orchestrator is its composition root and delegates stage behavior
to the purpose-specific services. `pipeline/operationProjectionWriter.ts` is
the single persistence adapter for updating the long-lived operation
projection from the current pass. It does not decide execution flow.
The pipeline's purpose-specific
services own lifecycle decisions: `pipeline/retryService.ts` routes failed
stages and preserves idempotent retry behavior behind explicit coordinator
ports; `pipeline/synthesisCoordinator.ts` owns synthesis/critique/revision
queueing, completed-draft validation, critique artifacts and report
materialization, empty approved-corpus completion, and synthesis-stage recovery.
`pipeline/initialIntakeCoordinator.ts` resolves the
project-owned discovery strategy and owns Source-channel validation, project
bindings, research post-processing-rule configuration, and user-authorized
initial backfill provisioning. The
`pipeline/screeningCoordinator.ts` owns screening progress, corpus counts, the
human review gate, and valid zero-source completion.
`pipeline/monitoringCoordinator.ts` owns durable incremental scan summaries,
zero-result scan convergence, post-processing completion routing into baseline,
historical, or incremental operations, monitoring comparison run lifecycle and
materialization, and the handoff into adaptive
query-performance feedback. Sources owns fetching, pagination,
post-processing cursors, evidence materialization, and source policy.
The baseline-to-monitoring transition seeds each Source scheduler cursor from
the latest publication timestamp actually included in that channel's baseline,
then schedules the first recurring scan at the next configured cadence
boundary. It never uses activation time as a publication watermark and never
queues an immediate scan. Project Research remains the authoritative
publication-window filter; provider-side date constraints are an optimization.
If a selected channel contributed no baseline item, it inherits the baseline's
global publication watermark rather than starting an unbounded live scan.
`scanned_at` records when a scan ran, while operation `watermark.before/after`
and `scan_window_start/end` record the publication window.
Managed Research runs retain fail-fast ownership at the operation boundary, but
transient Run Supervisor failures (including provider network and rate-limit
errors) receive the normal bounded automatic physical retry first. Exhaustion
does not create a separate Supervisor review gate: the terminal run remains
failed, the Workflow Execution projects the underlying run error and stage into
the operation diagnostics, and the explicit Research Retry action remains
available.
When a Source history import exhausts its immediate automatic fetch retry,
transient failures enter Sources-owned deferred backoff instead of failing
Research. If another provider has already collected papers, screening and
synthesis may continue with an explicit coverage warning; the delayed window
keeps retrying in the background. Papers recovered before screening closes join
the current intake, while later papers are queued for the next incremental
update. With no collected papers, the operation remains active in background
recovery because there is nothing honest to screen. Permanent failures record
`source_history_backfill_failed` with safe per-source diagnostics and retain
the explicit operation Retry action. Research and Operations surfaces never
expose the provider query or endpoint in technical diagnostics.
HTTP 429 is transient but bypasses the immediate retry and enters deferred
backoff directly, so the worker does not hammer the same provider quota window.

Initial literature intake is saved independently as a `not_started` workflow
draft. Saving a draft persists the context/strategy selection,
history scope, monitoring field, and execution selection without creating a
backfill plan or execution operation. Materialized Source Monitors are derived
from the strategy rather than accepted as client-selected channel ids. Every
Inquiry-scoped draft writes one structural `about` edge from the
`research_workflow` root object to the pinned `inquiry_thread`. That active edge
is the sole Workflow-to-Thread authority; `primary_thread_id` survives only as
a derived API field. Partial unique indexes over the edge's
`primary_inquiry_thread` role enforce one active pin on each side, including
under concurrent writers. The Workflow root carries Project scope, visibility,
provenance, title, and timestamps, while `project_research_workflows` carries
only domain status and execution state. Reads require the Workflow root and
filter the edge unless both endpoints are readable. The server reuses that
aggregate under the Project mutation lock, and the Project start route resumes
only its editable draft or sends started research to the existing operation.
`state_json` keeps the versioned wording snapshot used by execution but is
never an ownership fallback.
Before discovery, the setup UI asks which providers to evaluate: arXiv and OpenAlex
start selected, while anonymous Semantic Scholar is opt-in because its traffic
shares a provider-wide rate-limit pool. The project UI shows a compact intake summary and opens the full setup
editor only on request. A saved draft keeps explicit Edit setup and Start
research actions visible. Once the initial intake operation is created, the
setup summary is removed; runtime progress is shown by the operation, stage
status, artifacts, monitor state, and human-review checkpoints. Saving a draft
applies the returned workflow to the project page's local research state, so
unrelated project data is not reloaded. Initial intake execution resolves the
strategy's materialized monitors and existing project bindings; it does not
create an implicit query, attach a strategy to an operation, or duplicate a monitor. Its history mode is either an explicit
bounded arXiv `from`/`to` range or an explicit `all_available` choice.
The latter freezes the current time as `to` and walks back to the arXiv safety
floor (`1991-01-01T00:00:00Z`); a max-item cap is partial rather than complete
and can be resumed from the persisted Source cursor only after the user
explicitly raises the item limit in Project Settings. Recovery actions never
choose or add an item budget.
Once a Project Research operation exists, its
`progress_json.history.max_items` is the sole writable budget authority;
project-owned Source backfill plans link to that operation and do not mirror
the total in `strategy_json`. Standalone Source backfill plans retain their
own plan-level budget. The research execution-profile service resolves the
selected Model Provider/model. At intake it also reuses or provisions the
system-managed research Agent and its Runtime Profile, which remain the
authority for what is still Agent-shaped: the screening rules' Source
post-processing Runs (pinned to that Profile), the WorkflowExecution
coordinator Run of every research pass (its Automation names the Agent) and
the synthesis-only snapshot's Agent node. Research does not
expose runtime adapter, CLI credential, Agent, or profile overrides. It reuses or creates the selected monitor's project binding,
post-processing rule, and history plan; a reused rule takes this start's Agent,
Runtime Profile and research question, as a new one would. Research screening recovery batches
are high-priority Source jobs. Each managed structured-output execution has a
two-minute adapter deadline and at most two job attempts. Managed provider
deadlines abort the underlying HTTP request; CLI deadlines terminate the child
process group before returning, so retry never overlaps a still-owned execution.
Operation progress distinguishes
a queued batch from one actively being processed by the model; exhausted
attempts become an explicit retryable screening failure.
The shared Jobs worker retains its conservative ten-minute orphan lease;
Research latency is bounded by its adapter-owned deadline rather than by
shortening the global recovery policy for unrelated job families.
The user's explicit Start action
authorizes the history import for this Project Research operation; Auto Research
does not create a second `source_backfill_start` proposal. Generic Source and
agent-triggered history plans remain proposal-gated. After the history window
and post-processing drain, a `screening_gate` checkpoint records the screening
result; it pauses for approval only when the screened corpus exceeds
`SCREENING_AUTO_CONTINUE_CORPUS_LIMIT`, and otherwise auto-waives and
continues into synthesis (checkpoint policy — see
`.agent/architecture/SYSTEM_ACTIONS.md`).
The resulting `evidence_matrix` includes `relevant`, `included`, and `maybe`
corpus rows, is refreshed on retries, and is attached explicitly to the managed
synthesis run as a bounded evidence pack. Its source-connection metadata keeps
the normal source-consent and provider-egress checks in force. Synthesis is not
queued when that matrix is empty. Zero search items, zero relevant screened
items, and a corpus that cannot support a coherent cited report are completed
research outcomes with review/adjust-scope actions; they are not failed
operations. A small non-empty matrix is still synthesized as-is.
The synthesis instruction is resolved through the Prompt Library asset
`project_research.synthesis` and its resolved version/hash are captured in the
Run contract. Synthesis output is schema-validated and must carry
source/evidence references;
intake also snapshots `report_depth=quick|full`. Quick reports are bounded to
five findings and skip the revision loop. Every valid synthesis draft is
reference-numbered and then receives a second managed
`synthesis_critique` run inside the synthesis stage. Critique results are
durable `research_critique` artifacts and are projected in
`progress_json.synthesis_critique`. A full report with a critical critique is
revised at most once; a second critical result, or any quick-report critical
result, is retained in report limitations with an unresolved marker. Only the
post-critique report is materialized into `project_research_reports` and moved
to `idea_review`. Each stage Run's contract freezes the version of what it is
given: a synthesis its evidence matrix's content digest and Source connections
(`evidence_matrix_sha256`, `evidence_matrix_source_connection_ids`; the matrix
is rewritten in place by a later queue), a critique the Archive it renders
(`archive_artifact_id`, `archive_sha256`); the critique's settlement records
the limitations it appends to that Archive (`critique_limitations`: the critique
Run, the digests and `access_revision` before and after), so the model channel can attribute each
Run's text to the version it read (`runs/runModelClosure.ts`) and continue a retained context past that
append alone (`agents/personalSourceRelease.ts`). An Agent Run whose contract names an evidence matrix is
planned and delivered only that frozen version (`runtimeContext/productionAcquisition.ts`, `gateway.ts`); the
queued stage Runs are ProviderTask Runs whose request is the rendered instruction alone. A critique's
instruction carries the Archive it renders, so each provider attempt of it is authorized inside its attempt
transaction before the send (`projectResearch/critiqueAttemptAuthority.ts`): only to the ModelProvider and model
its route hints froze, and only while the instructing person is an active Space member who reads the Project, the
Archive is still the report Run's at `archive_sha256` and its body is still released to that person
(`lockArtifactReleaseClosure`, `artifactBodyReleased`), its Source lineage is released to that person and the
attempt's actual destination (`lineageRelease`), and the Space's external egress switch admits an external
destination. The attempt commit releases those locks before the request is prepared and fetched, so each physical
send — every same-key retry, next pool key and structured-output correction — passes one final send admission in its
own transaction through the invocation's send fence (`egressPolicy.authorizeSend`, `admitResearchCritiqueSend`): the
same gate (`authorizeResearchCritiqueSend`), then the critique Run still `running` and the worker still holding its
`provider_task_run` Job's current claim (`lockSendableProviderTaskRun`: the Run row `FOR SHARE`, then the Job row
`FOR UPDATE` under its claim, the order cancel and reclaim take them). The fence hands the gate the target that send
actually uses (`ProviderSendTarget`, credential-free: the `InvocationTarget`'s Provider, home Space, type, base URL,
deployment, network profile id and the digest of its resolved mode, proxy, bypass list and enabled flag, the physical
endpoint and the model the request carries after the Provider's and the transport's defaults, `resolveModelName`); the
gate holds the frozen Provider's row and then its grant `FOR SHARE` (`lockGrantedProviderInfo`, the order the formal
update and delete writers take them) and the network profile row `FOR SHARE` (`lockResolvedNetworkProfile`, the
order the formal profile delete takes Provider, grant and profile), and
refuses unless they still give that same target and the same route (`networkProfileRoute`: a proxied route, `NO_PROXY`
included, is an external destination), so a same-id configuration change after the call resolved its target
refuses, and the destination is judged on the physical endpoint and model. A cancel, reclaim or revocation that
commits before the admission refuses it, and one arriving while it is open waits for its commit. The fetch then starts
in the same continuation, with no asynchronous preparation between; no lock is held across the network, so a writer
committing after the admission does not retract that send (its outcome is unknown) and refuses only the next one. A
critique send never follows a redirect (the admitted endpoint alone receives the Archive; a 3xx fails the Run as
`provider_redirect_refused`), a refusal fails it as `provider_send_refused` and is never retried on the network, and
the critique turns Provider fallback off (`allowProviderFallback: false`). A lost claim or a Run no longer running
settles nothing from this worker: the canceller or the claim's new owner does. A contract that froze no Archive
version is refused, as is every later retry or send once any of these changes
(`server/test/projectResearchCritiqueAttemptDb.test.ts`, `projectResearchCritiqueSendAdmissionDb.test.ts`: loopback
provider, redirect target and CONNECT proxy, and two-session lock orderings). An automatic critique (the draft's continuation and the
reconciler's recovery) is queued as the first project writer actor candidate (the Project owner and the Space's
owners and admins, by user id) who reads the Project and the report Archive's body now; a Space title without that
read is passed over, and with no such candidate the operation fails rather than queueing a critique its send
would refuse. Synthesis and revision requests carry no matrix and are unchanged. The periodic reconciler can recover an unqueued critique or
revision from operation state, preserving the level-triggered lifecycle.
Only the draft Run the operation is bound to (`synthesis_run_id`) may become
its candidate: a superseded attempt that completes late neither fails the
operation nor replaces or archives the current candidate (checked again under
the operation lock in `stageCandidate`). Every Run-driven failure — a failed
or cancelled comparison, draft, revision or critique Run, invalid or
unvalidated output, a missing writer or a follow-up queue error — fails the
operation only through `failOperationIfCurrent`, which locks the Project and
then the operation and writes the failure only while that Run is still the
one the current stage waits for; a stale callback changes nothing (and a
stale invalid draft is not marked degraded). A critique Run is current only
while `synthesis_critique.status` is `queued` with its `run_id`: under the
Project then operation lock, before writing the Archive, the critique result
also requires a non-terminal operation, so a re-delivered critique that already
asked for a revision (`revision_needed`) never publishes the superseded draft.
A comparison result merges only into a non-terminal operation still in
`comparison` bound to that Run, and its processing error fails the operation
only through the same current-Run check. A draft Run writes its Archive in
`stageCandidate` only after the same lock shows a non-terminal operation in
`synthesis` bound to that Run; the staged candidate re-entering resumes only
while its critique is still `needs_queue`. When the final comparison
publication refuses a staged result's frozen baseline, the requeue and the
failure are one write under that lock, applied only while the operation is
still in `comparison` with no Run queued and no batch left. After a draft or
comparison batch is staged its Run is no longer bound, so a later error fails
the operation only while the pass execution that staged it is still
`current_execution_id`; a retry or newer comparison Run is left alone.
It uses a success-only result envelope for every non-empty approved corpus.
The model must synthesize the evidence that exists and state weak coverage,
conflicts, and unsupported aspects in the report limitations; corpus size alone
is never a rejection condition. Empty search results and an empty approved
corpus are resolved deterministically before model invocation and projected as
completed no-report outcomes with review and scope-adjustment actions. The setup
UI keeps the reassessed research definition and selected provider queries
concise and editable, shows coverage warnings alongside the selected query, and
places the full adaptive-attempt history in optional detail. Successful artifact
`content` must be emitted as the contract's JSON object. The materializer stores
that object as JSON text and rejects prose, JSON-encoded strings, and Markdown
code fences instead of normalizing them after the run.
If inner artifact JSON or its protocol shape is invalid, the operation stores a
stable error code plus safe diagnostics (artifact id/type, length, SHA-256,
preview/tail, parser error and position where available), the run is marked
`degraded`, and a failed `validation_completed` run event is written. Full
artifact content remains available through the artifact record; logs only add a
bounded, redacted preview/tail for diagnosis. The server keeps these diagnostics; the
operation view states the outcome and next step in plain words. The server emits a structured
`[project-research.synthesis] validation_failed` log line. An `idea_review`
checkpoint is recorded and auto-waived before the
source schedule is activated.

When a failed synthesis operation is retried, the retry clears the old
`synthesis_progress` snapshot and writes the new run id and queued/started
timestamps immediately. If that retry deterministically finds an empty approved
matrix, the operation transitions directly to the completed no-relevant-sources
outcome instead of reporting a stale-state conflict.
The workbench therefore does not have to wait for a
later reconciliation tick before showing the new attempt's age. While the run
is active, that read model also projects the linked `provider_task_run` job
status, attempt count, worker heartbeat/update timestamps, and latest run-event
type.
The UI uses these fields to distinguish waiting for a worker, an active worker,
an old heartbeat, and a completed worker whose result has not yet been
reconciled. This is operational health/progress telemetry, not a model-generated
percentage: a bounded synthesis task emits no inner-step completion
percentage. Project detail's Recent Runs list re-fetches canonical
run status while a project run or research operation is active, so it does not
retain a stale `running` badge after the run detail has reached a terminal
state. If the scheduler projection is still stale, the workbench offers a
repair-only reconcile action; it observes the terminal run and advances or
fails the operation without queuing a second run.
`synthesis_run_id` is the authoritative run binding;
`synthesis_progress.run_id` is telemetry only and is never used as a
compatibility source of identity.

During screening, the operation's progress JSON also exposes a durable
`screening_progress` read model: total/classified/unclassified papers, batch
size, total/completed/active/failed batches, relevant/maybe/excluded counts,
missing-full-text and evidence counts, and a human-readable next-step message.
Each recovery batch updates this state when it starts and finishes, so the UI
can distinguish batch preparation, active screening, and a review-ready gate;
`running` alone is not the research progress contract.

After a bounded baseline is complete, `historical_backfill` creates a separate
managed operation against the same workflow, monitor bindings, and rules. The
new range must end at or before the earliest recorded start. If the workflow
has no usable coverage entries, admission falls back to `initial_intake.from`.
Coverage at the arXiv history floor leaves no earlier range, and partial
coverage must be continued before extending. History admission and coverage
updates, including empty-result settlement, share the workflow coverage reader
in `researchHistoryCoverage.ts`. An admitted range runs through intake,
screening, synthesis, and idea review. While it runs, successful source
post-processing still materializes items but queues live items in the workflow;
the queue is flushed into one incremental operation after the historical
operation reaches a terminal review state. This keeps ingestion available while
preventing concurrent operations from overwriting workflow state.

Incremental focused runs are created by successful project-bound post-processing or an
explicit trigger after monitoring is active. A 48-hour overlap around the
stored `submittedDate`/`lastUpdatedDate` watermark protects against scan gaps,
while arXiv id/DOI/source-item dedupe keeps the corpus idempotent. After
incremental screening is approved, the managed `research.monitor_compare` pass
resolves `project_research.monitor_compare` and compares every relevant/maybe
material item with the current `understanding` section. It classifies each item as
`supports`, `contradicts`, or `new_direction`, writes the stance and comparison
detail to the evidence card and scan outcome, and completes without producing
a new formal report. Formal synthesis remains an explicit report-snapshot
action.

Standing comparison is a separate Project-level service and does not require a
research Workflow or Inquiry Thread. A per-binding
`standing_comparison_enabled` switch lets `ProjectSourceRoutingService`
collect only newly landed or genuinely reactivated material; Sources does no
analysis. Enabling it
idempotently ensures the four role Notes (`understanding`, `questions`, `ideas`,
and `experiments`). One pending batch per Project accumulates a 15-minute window, sends
at most six eligible corpus items per comparison Run, and admits at most 20
standing comparison Runs per UTC project-day. Project row locking serializes
collection, dispatch, and budget admission. A missing `understanding` role is
durably visible as `blocked_baseline`; a writer can repair and requeue blocked
or failed batches from Standing overview.

Terminal standing Runs write `research_evidence_cards` and a workflow-free
`research_scan_summaries` row (`workflow_id IS NULL`). A `new_direction` also
writes an advice card carrying `source.raise_as_question` and an idempotent
Inquiry Thread input. Background comparison is inert: it never creates a
Thread or edits a Note. A Project writer may explicitly action the card; that
command locks the card and creates or returns the idempotent Inquiry Thread in
the same transaction, then marks the card actioned. Repeated clicks cannot
create duplicate Threads. Dismiss is a separate terminal user choice.

The problem workspace is the unique question workbench. Its project-level
monitoring summary retains Standing budget, advice, retry and inflow. Project
Sources and daily reading remain directly available without a Thread. Research
records remain Project-level and include unbound history; they do not edit a
second question lifecycle. Existing standing capability records are retained.

Every completed live scan has an append-only `research_scan_summaries` outcome:
focused scans are scoped to a participating research Workflow, while standing
scan windows are scoped directly to the Project. Reconciliation-backed outcomes store
the scan window, completion time, new-item count, relevant/maybe/excluded
counts, comparison details, and supports/contradicts/new-direction counts; a
successful zero-item source scan also writes an explicit zero row.
Consequently the project timeline can distinguish "scanned, no updates" from
an absent day, which means no scan was recorded. Workflow and operation rows
remain mutable projections, while scan summaries are stable across later
question re-screening.

Each incremental scan also appends a query-performance observation for the
strategy that produced it. The feedback policy evaluates at most the latest
five comparable observations and requires at least three before acting. It uses
new candidates, screening acceptance (relevant plus maybe), duplicate rate,
optional screening-queue latency, and optional core-concept coverage. Separate
broadening and narrowing bands provide hysteresis, and a 14-day cooldown starts
after either activation or proposal creation. Stable zero/low-volume,
high-relevance scans may propose broadening; only overloaded scans with weak
conservative acceptance or sustained queue pressure may propose narrowing.

A feedback decision evaluates a fresh, maximum-four-attempt strategy from the
active strategy's stored semantic intent. Each provider steps in the decided
direction from its selected query exactly as stored, not from a re-truncated
baseline, and takes new terms from the original intent, which the replacement
inherits; a provider retry does the same from its base attempt. When no
provider's query can move that way within the intent, no replacement is
evaluated or proposed. It never recompiles the long research
question as a provider query and never edits an active Source Channel in place.
The evaluated replacement is presented as a
`research_query_strategy_activation` proposal. Approval materializes its exact
selected compiled queries. Activation is rejected while an active Research
operation still consumes the previous channels; after those consumers are
terminal, activation atomically archives the previous version's
channels/bindings, activates the replacement, updates the workflow projection,
and appends an activation-history row. Strategy versions and activation history
remain listable for audit; explicit manual activation of an earlier materialized
version records a rollback activation instead of rewriting history.

A separate daily `project_research_integrity_monitor` job checks DOI references
from accepted Notebook sections and non-rejected reports against the production
Crossref work record, including Retraction Watch `updated-by` metadata.
Retractions, corrections, expressions of concern, and reinstatements are
deduplicated in `research_integrity_alerts`. New events are pinned into the
daily scan digest, create a pending monitoring `integrity_gate`, and add an
agent-origin checklist item directly; repeated checks do not duplicate those
review obligations.

The selected Workflow's pinned Inquiry Thread revision is compared with the
current version of that same Thread before any new judgement run. If they
differ, Auto Research source post-processing rules skip without advancing
their source cursor, post-processing reconciliation queues incoming items
instead of creating an old-question incremental operation, and explicit
incremental runs, historical extensions, failed-operation retries, and empty
backfill rescans return `409` until the drift is resolved. This protection also
applies to the automatic source-processing path, so revising an Inquiry
Question cannot silently create new AI screening decisions under the old
revision.

Question changes are resolved explicitly by a project writer. The workflow
keeps the latest and previous question/version; source-processing decisions
store `research_question_version` and remain append-only, and screening
coverage only counts decisions from the operation's version. The corpus read
model selects the newest decision per item/version while preserving every
human-confirmed `triage_status`.

`GET /projects/{id}/research/question/impact` reports affected paper/report
counts. `POST /projects/{id}/research/question/resolve` accepts `rescreen`,
`synthesis_only`, or `apply_forward`: all three refresh the profile and Auto
Research rule judgement fields; re-screen resets only unconfirmed AI corpus
projection and runs the normal screening/review/synthesis gates; synthesis-only
reuses the corpus and queues a new synthesis, and `idea_review` is recorded
without holding the operation; apply-forward leaves existing decisions and artifacts unchanged. The older apply-forward endpoint delegates
to the same transaction. Active or queued research/source-processing work must
finish before resolution begins.

Operation progress is derived from the same effective stage used by the
operation steps. A failed operation retains its failed stage in
`progress_json.failed_stage`; the UI must render that stage as failed rather
than falling back to the sentinel `current_stage = failed`. The progress bar,
detail counters, and step indicator therefore remain consistent even when a
screening batch fails part way through.

The queued research stages — monitoring comparison (per workflow batch and
standing), brief synthesis, its one revision and its critique — are bounded
ProviderTask Runs (`researchStageTasks.ts`), not Agent Runs. Admission creates
a `queued` `provider_task` Run carrying the stage identifier
(`research.monitor_compare` or `research.brief_synthesize`) as `capability_id`,
the rendered instruction, the frozen output contract and, in
`route_hints_json`, the provider/model resolved now: a workflow's stages take
them from its research Runtime Profile (`resolveResearchStageProvider`), so
screening and synthesis stay on one selection. An unavailable explicit Profile
fails admission; a standing comparison without a Profile takes the Space
default. One `provider_task_run` job performs it; the preparer
registered under the stage identifier rebuilds the request from the Run alone,
and the Run spends for itself under its managed `project_research`
pre-authorization. The accepted completion is published by
`publishMaterializedProviderTaskRun`: the canonical materializer persists the
declared `research_report.archive.v1` artifact, the verification engine runs
what the contract declares, the terminal output names both in its
`materialization` / `verification_results`. Publication holds the Run row lock
and commits outputs and terminal status together; post-run finalization records
the evaluation and settles the pass node delegating to the Run. The domain
consumers (`reconcileCompletedDraft`, `reconcileCompletedCritique`,
`reconcileCompletedComparison`, the standing batch) read only that canonical
envelope, so they are indifferent to execution kind. Retry is the job's own
attempts and the provider key pool; once the last attempt fails, the Run
settles `failed` and the operation fails with that Run's error, and the
operation's retry admits a fresh Run.

Project Research has a level-triggered recovery invariant:
every research stage must be recoverable by the periodic reconciler from the
durable operation, workflow, source, checkpoint, and run tables alone. Event
hooks for source post-processing and terminal agent runs are latency
optimizations. A hook may persist append-only input observations, then
enqueues an execution nudge; it never advances the projected research stage
itself. The nudge starts or settles the operation's current immutable Workflow
Execution pass. The pass Action observes durable state and applies the next
domain projection update, so a lost hook cannot stall an operation.

For managed research, the immutable `workflow_executions` pass and its
node-to-Run links are the execution authority.
`project_operations.progress_json.current_stage`,
`project_research_workflows.current_stage`, and `project_operation_steps` are
transactionally maintained domain/UI projections, never independent workflow
graphs. `project_operations.current_execution_id` identifies the pass allowed
to apply stage outcomes; `generation` increases for every new pass. Each
projection write increments `project_operations.version` and uses a locked
compare-and-set stage precondition so stale or late writes cannot overwrite a
newer pass. Only one active Workflow Execution may govern an operation, and
only one active/waiting-review research operation may exist per workflow.
Creation and initial activation of a managed research operation are one
transaction, so a uniqueness loser cannot leave a draft for the reconciler.
Successful Source post-processing runs carry `research_reconciled_at` as the
durable recovery marker consumed by level-triggered reconciliation; that scan
reconciles each run and each Space on its own, so one that keeps failing (its
rollback also undoes its marker) does not stop the rest, and the pass still
reports the failure. Extracted
Evidence deduplicates non-null content hashes per `(space_id, source_item_id)`
regardless of extraction method, so crash/retry or alternate extractors cannot
create two identities for the same source content. Each distinct extractor,
semantic type, run, artifact, and metadata payload is retained as a deduplicated
`metadata_json.evidence_observations` entry on that canonical Evidence row.
That observation array is system-owned provenance: ordinary Evidence metadata
updates preserve it even if a client supplies a field with the same name.
Human Reader Annotation Evidence remains annotation-owned and ACL-scoped
(`source_object_type = reader_annotation`); it deliberately leaves
`source_item_id` null and therefore never merges private annotation provenance
into the canonical Source content identity. When its document is Source-backed,
`origin_source_item_id` (and, for snapshot annotations, `source_snapshot_id`)
retains an explicit access-policy origin. Evidence reads, context selection,
retrieval revalidation, and provenance policy resolution enforce that origin's
Source gate without adding it to the content-identity uniqueness key. Summary
proposal import-target checks, Project Corpus admission/reads, and research
artifact materialization revalidate the same origin instead of trusting the
Evidence row's visibility alone.
SourceItem/Evidence `summary` access is metadata-only: reader DTOs redact
excerpts, URIs, hashes, metadata JSON, storage/index references, and Artifact
links. Content-bearing durable or model-facing derivations (Activity/Source
summaries, Context selection, post-processing, literature matrices, and
critiques) require effective `full` access to every Source, Evidence, and
Snapshot input. Their intermediate Artifacts are owner-private; sharing is a
separate explicit publication/review decision and never follows from Project
membership or Space oversight alone.

Research workflows may contain multiple Source Monitors for independent
scanning. The workflow stores channel ids, binding ids, query fingerprints,
per-channel coverage, and pending incremental channel events; it does not store
a provider-specific query as its source of truth. Monitor configuration remains
owned by Sources, while the workflow only records which monitors are included
and how their collected corpus participates in the research lifecycle.
Pending incremental Source items are a durable workflow queue. Both append and
consume paths lock Project then Workflow in one transaction; consumption only
removes the queue key in the transaction that merges the items into an existing
operation or creates their new managed operation.

### project_id on durable objects

The following tables carry `project_id` columns with database foreign keys to
`projects.id`. Unless noted otherwise, the column is nullable and existing rows
with `project_id = NULL` are unaffected.

| Table | Column added |
|---|---|
| `runs` | `project_id` |
| `activity_records` | `project_id` |
| `artifacts` | `project_id` |
| `proposals` | `project_id` |
| `memory_entries` | `project_id` |
| `automations` | `project_id` (composite FK `(space_id, project_id)`; optional, `agent_run` target only, requires project writer authority to bind — see [modules/automations.md](../modules/automations.md)) |
| `project_source_bindings` | `project_id` (required; composite FK `(space_id, project_id)`; source consumption requires project writer authority) |
| `project_source_item_links` | `project_id` (required; materialized Source item collection rows for project source bindings) |
| `project_corpus_items` | `project_id` (required; project-owned corpus/read model over object, source item, and evidence links) |

`project_source_bindings` and `project_source_item_links` are Project-owned
consumption configuration/read-model records, authored in
`server/src/db/schema/projectSources.ts` and served by the Projects module.
`source_connections` stay space-scoped under Sources. The binding is the
project boundary: the same source channel can be bound to multiple projects
because the uniqueness constraint includes `(space_id, project_id,
source_channel_id, binding_key)`.

`project_corpus_items` is Project-owned. It reconciles Sources output into the
project's working corpus:

Human upsert and update use `project.corpus.upsert/update` through the operation
core and retained POST/PATCH adapters. Strict references, explicit event keys,
current Project writer and canonical Object/Source/Evidence readability precede
the original writer. Sorted Project, Source parent/item, snapshot, root, grant
and Corpus locks are derived before mutation; a changed binding conflicts
without acquiring a late Project lock. SourceItem writer locks are acquired
up front because passing triage can materialize the item. Domain provenance,
confirmed triage and canonical reference merges remain with Corpus. Receipts
contain only IDs; Reading List ignores the mutation body and refreshes its
existing authorized read surface. Backfill remains a separate pending command.

Corpus admission also discovers decision channels and their Source/Project
parents, including stored decision references on updates and a decision whose
Item has no connection. It locks that complete set before the domain writer;
parent growth after waiting conflicts without taking a late Project lock.
Explicit and stored Source labels require a current live, same-Space reader
gate with oversight excluded. An explicit label must match the target's known
Item, Snapshot or decision origin rather than overriding it. Manual Item,
Evidence and Object references can still have no connection. Both new commands
and old-key replay apply these gates; no full-read requirement is added to the
existing materializer.
Materialized Objects retain their global Item origins before Project routing
exists. A readable real origin can be selected even when another is hidden;
wholly unreadable origins are never treated as a manual Object with no origin.

The binding history-import proposal uses `project.source.propose_backfill` and
its retained POST adapter. The canonical `ProjectSourceProposalService` creates
the Project Operation, Source backfill Plan/segments and pending owner Proposal
in the core transaction; it schedules no import before review. The transport
header key and existing domain `idempotency_key` remain separate. Reusing a
domain key with another transport key returns the same domain identities, while
changed input conflicts. Current Project/Source authority and sorted parent,
channel and binding locks apply to replay. The receipt exposes IDs only. The
existing money gate and `source.backfill.plan` policy remain; this registration
adds no Agent grant or production approval mapping.

- Corpus upsert/update and automated Source reconciliation serialize on the
  Project row. This is both the archive write fence and the identity fence:
  target resolution occurs after the lock, so a concurrent SourceItem→Reference
  bridge cannot create parallel source-target and object-target rows. Background
  routing only selects active Projects, and explicit sync rejects a Project that
  becomes archived while waiting for the lock. Multi-Project routing computes
  and sorts the exact active affected-Project set before any write, then scopes
  every Corpus sync to that set; stale links from archived Projects neither
  expand the lock set nor block an active Project's reconciliation;

- `status` is link lifecycle (`active` / `archived`). Reconciliation archives a
  SourceItem row whose Source links are gone, but never one a person added
  (`added_by_user_id` set);
- an upsert that meets an existing row changes only the fields the request
  names (status still defaults to `active`); and when syncing merges a
  SourceItem row into the Project's row for its Reference, upsert and update
  answer with that Reference row;
- `triage_status` is the project-level judgement (`new`, `relevant`, `maybe`,
  `excluded`, `included`);
- `triage_confirmed_by_user` is set whenever a human explicitly sets
  `triage_status` through the Corpus API. Automated screening-decision sync
  (`syncProjectCorpusSourceDecisions`) must not overwrite `triage_status` or
  `last_reviewed_at` once this is true — AI screening only suggests, the user
  confirms;
- `read_status` is project-level reading progress (`unread`, `skimmed`,
  `read`, `discussed`). It is shared team review state for the Project, not a
  particular member's reading history. Personal progress is owned solely by
  `source_item_user_states.read_status`; the two fields are never synchronized.

When the corpus item's object is a materialized academic paper (see above),
the corpus DTO's `object.academic` field carries joined `academic_papers` +
`sources` metadata (`arxiv_id`, `doi`, `publication_date`, `venue`,
`paper_type`, citation counts, `authors`, `categories`, `source_uri`); it is
`null` for non-paper objects.

`source_post_processing_item_decisions` remains the source-item-level
post-processing decision/audit record. Project corpus rows may point at the
latest relevant decision through `source_decision_id`, but project triage/read
state is not stored on source items and does not mutate Library state.

## API routes

All routes are under `/api/v1/projects` and require authentication.
Space scoping is enforced via the requested Space (`X-Rainver-Space-Id` header or `space_id` query parameter) resolved by `resolveIdentity`.

The table lists the Project kernel, Sources-binding, Folder, Research and
Experiment routes. Other Project-scoped routes are documented by their owners:
Board, Board columns, Task work and Updates in [Project Work](PROJECT_WORK.md)
and [Task board model](TASK_BOARD_MODEL.md); Research call results, acquisitions,
report pages and per-Thread call lists in
[Research calls](PROJECT_RESEARCH_CALLS.md); `/information-monitoring` in
[Bounded manual information monitoring](#bounded-manual-information-monitoring-p1);
Folder Locations, drafts and execution config in
[Files & Code](../modules/project-files.md); conversations, mainline Room,
readers and host execution targets in [Rooms](../modules/rooms.md); Inquiry,
graph, Decisions, Knowledge candidates, Learning and imported sessions in
[MODULES](MODULES.md).

Every mutating route in this table is a formal Operation Core adapter: it
requires `Idempotency-Key`, returns an identifier/status receipt, and the browser
reads current state through the listed GETs (or the queued Run/Job) afterward.
Provider-backed writes (summary draft/brief, question refine, imported-history
extraction) only admit durable work; their provider calls run in workers.

| Method | Path | Description |
|---|---|---|
| GET | `/projects` | List projects in the authenticated space |
| POST | `/projects` | Create a project |
| GET | `/projects/{id}` | Get a project |
| PATCH | `/projects/{id}` | Update name / description / focus / settings |
| POST | `/projects/{id}/archive` | Archive a project |
| PUT | `/projects/{id}/focus-area` | Set or clear the Project's Domain classification (`focusAreas` module) |
| GET / POST | `/projects/{id}/brief-versions` | List Brief versions or append a draft; `GET .../brief-versions/active` reads the active published Brief. Both reads are shared with the Web personal Assistant (`projects.brief_versions`, `projects.brief_versions.active`) |
| POST | `/projects/{id}/brief-versions/{versionId}/submit-review` \| `/publish` | Submit a Brief draft for review / publish it (owner-level authority) |
| GET / POST | `/projects/{id}/instruction-versions` | List Project Instruction versions or append a draft; `.../active` reads the active published Instruction. Both reads are shared with the Web personal Assistant (`projects.instruction_versions`, `projects.instruction_versions.active`) |
| POST | `/projects/{id}/instruction-versions/{versionId}/submit-review` \| `/publish` | Submit / publish a Project Instruction version |
| GET | `/projects/{id}/overview` | Project Shell composition: active Brief, `definition_status`, `has_project_folder`, Attention and `in_progress` |
| GET | `/projects/{id}/attention` | Per-user Attention items from the registered domain adapters; shared with the Web personal Assistant (`projects.attention`) |
| PUT | `/projects/{id}/attention/{sourceType}/{sourceId}/state` | Save the caller's seen/snooze/pin state for one Attention item |
| GET | `/projects/{id}/summary` | Counts: activities, artifacts, pending proposals, Project Folders, active runs, memory entries |
| GET | `/projects/{id}/corpus` | List the project corpus over collected source items, evidence, and graph objects |
| POST | `/projects/{id}/corpus` | Upsert a project corpus entry for an object, source item, or evidence target; requires project writer |
| PATCH | `/projects/{id}/corpus/{corpus_item_id}` | Update project-level corpus lifecycle, triage, read status, role, relevance, confidence, reason, or metadata; requires project writer |
| POST | `/projects/{id}/corpus/backfill-source-items` | Core command `project.corpus.backfill_sources`: recompute project corpus rows from current project source item links, evidence links, source-object pointers, and source post-processing decisions; requires project writer; count receipt |
| GET / POST | `/projects/{id}/sources/bindings` | List or create Project-owned source bindings |
| POST | `/projects/{id}/sources/propose-bind` | Human core command `project.source.bind.propose`: pending `project_source_bind` Proposal for an existing Source; Agents use the gated `project.source.propose_bind` tool |
| PATCH / DELETE | `/projects/{id}/sources/bindings/{bindingId}` | Update or disconnect a Project binding; removal is internally archived for audit and omitted from normal binding reads |
| POST | `/projects/{id}/sources/bindings/{bindingId}/backfill` | Idempotently rematerialize already-collected source items into the Project |
| POST | `/projects/{id}/sources/bindings/{bindingId}/propose-backfill` | Create an operation, history-import plan, and start proposal |
| POST | `/projects/{id}/sources/propose-setup` | Core command `project.source.setup.propose`: idempotently create one Project operation, paused Source draft, activation proposal, and dependent binding proposal |
| GET | `/projects/{id}/sources/health` | Read binding-level collection health |
| GET | `/projects/{id}/sources/extraction-profiles` | List the extraction profiles a binding may select |
| GET / POST | `/projects/{id}/operations` | List or create product-level Project operations. GET accepts `limit`, `after_id`, and optional `kind`. |
| GET | `/projects/{id}/operations/{operationId}` | Read operation steps, links, and projected progress |
| POST | `/projects/{id}/operations/{operationId}/cancel` | Cancel a non-terminal grouping record |
| GET | `/projects/public-summaries` | List published high-level project summaries in the current space |
| POST | `/projects/public-summaries/feedback` | Core command `project.summary.feedback`: private retrieval feedback on a summary the person can read |
| POST | `/projects/retrieval/brief` | Core command `project.summary.brief.request`: queue a public-summary Context Brief Job (optional private artifact); the requester's Job detail rechecks each contributing summary's exact publication and current source access. Job lists omit Brief results |
| GET | `/projects/{id}/public-summary` | Read the published snapshot for a project; 404 while nothing is published. A reader who does not read the returned version's whole Source lineage (`citedSourceLineages` over that row's own `source_refs`, through any cited Note, Memory entry or Artifact; never the publication read again by Project, so a concurrent republish cannot clear another version's text) gets the row with empty text, topics, highlights and citations and `content_withheld: true`; the public list (page and `total` in one read snapshot) and the editor's published side apply the same rule |
| GET | `/projects/{id}/public-summary/editor` | Draft and published snapshot side by side, plus `can_publish` (project writer authority) |
| PUT | `/projects/{id}/public-summary` | Save the sanitized draft (project writer authority). Every successful save bumps `draft_version` and leaves the public snapshot as it was. Omitted `source_refs` and `generated_by_run_id` retain their values. A manual save that replaces provenance on a draft known to have used a copied Source decision proposal returns 409 with `project_public_summary_source_review_provenance_required`, including after edits to the text. Verified generation can replace that draft and its provenance |
| POST | `/projects/{id}/public-summary/draft` | Core command `project.public_summary.draft.generate`: freeze authorized context on a private queued `provider_task` Run; before each provider attempt, physical send, and draft settlement, the worker re-checks Project writer authority and that the person still reads every frozen Memory/Activity/Artifact/Proposal source by the same no-oversight, same-Space, Room-member predicates (a revoked source fails the attempt rather than only being filtered from the reply). That re-check runs inside the attempt's and the draft's own transaction after `publicSummarySourceClosure.ts` share-locks the whole authorization closure in the global order (every Project the closure names, discovered before any lock and taken in id order — the draft's own `FOR UPDATE`, the others `FOR SHARE` — so drafts whose research read each other's Project Sources queue instead of deadlocking, and a Project reached only after that admission refuses with 409 → the viewer's audience in those Projects → research Operations → Source connections → channels → the viewer's subscriptions → windows → Source items → research Threads → their Project shares → content rows → the viewer's content grants → Folder scope (sources', Threads', requesting Runs') → Run → research Runs' grants → session/group → Room → Room member), so a concurrent grant/policy change, Room removal or membership change either commits first and is refused, or waits for that commit. Admission also freezes the level each source needs for what the prompt carries: a summary-level Activity or Proposal is admitted by title only (no excerpt/rationale), and a body frozen at `full` is refused once the source is narrowed to `summary`; a Run frozen without levels requires `full` for every body-carrying source. A research-call output Artifact is admitted by title only while the existing Artifact read gate (`researchArtifactReadableSql`) holds: its producing research Operations' Thread at `full` (with every Project it is shared into), their requesting Run under the whole Run read gate (its own Project, its Folder's Project, visibility, grants and Room), and every Source item and Source connection they read at `full`, without oversight and in the same Space. The attempt and publication discover that research closure (`projectResearch/researchArtifactClosure.ts`), lock it in the order above and discover it again; if it grew or moved (a new Thread share, a requesting Run in another Folder or Project) while the transaction waited, the request is refused with 409 and a new draft must be requested. A researched Source narrowed to `summary` or revoked refuses the attempt and the publication, and Runs frozen without levels get the same check; the sanitized **draft** (`generated_by_run_id` = that Run) and the Run's `succeeded` terminal commit in one Run-terminal-owner transaction, only while the Run is still `running`, so a cancelled Run publishes nothing and a job retry after that commit never calls the model again; the best-effort provider-call audit follows the commit |
| POST | `/projects/{id}/public-summary/publish` | Approve `{ draft_version }` as the published snapshot (project-owner-level authority). The conflict metadata carries `project_public_summary_draft_changed` for a changed draft or `project_public_summary_source_review_withheld` for a draft that used a copied Source decision proposal |
| POST | `/projects/{id}/public-summary/revoke` | Take the published snapshot down; the draft stays (project-owner-level authority) |
| GET | `/projects/{id}/members` | List project-level memory ACL members |
| POST | `/projects/{id}/members` | Add/update a project memory ACL member |
| DELETE | `/projects/{id}/members/{user_id}` | Remove a project memory ACL member |
| GET | `/projects/{id}/folders` | List Project Folders owned by this Project |
| POST | `/projects/{id}/folders` | Create a Project Folder (managed dir, clone, or connect existing) |
| GET / PATCH | `/projects/{id}/folders/{folderId}` | Read / update a Project Folder |
| DELETE | `/projects/{id}/folders/{folderId}` | Archive a Project Folder |
| POST | `/projects/{id}/folders/{folderId}/unregister` | Remove only the registration row; never touches disk |
| POST | `/projects/{id}/folders/scan` | Scan for unregistered directories eligible to connect |
| GET | `/projects/{id}/folders/{folderId}/tree` \| `/file` \| `/git/status` \| `/git/diff` | Files & Code reads; the requested active remote Location round-trips through the owning host daemon |
| GET / PUT / POST | `/projects/{id}/folders/{folderId}/file/draft*` | Autosaved Project-writer recovery draft, rebase/discard/save-to-Folder operations; the Project Folder remains canonical |
| GET | `/projects/{id}/folders/{folderId}/file/revisions` | List available bounded preimages for the active Location |
| GET | `/projects/{id}/folders/{folderId}/file/revisions/{revisionId}/preview` | Read the retained preimage for the Files & Code History preview without creating a draft |
| POST | `/projects/{id}/folders/{folderId}/file/revisions/restore-as-draft` | Queue a private draft restore from a historical preimage. HTTP 202 returns a [Folder IO receipt](../modules/project-files.md#operation-core-metadata-controls). |
| GET | `/projects/{id}/folder-io/{intentId}` | Read the authorized requester's Folder IO status, result or error. |
| PUT | `/projects/{id}/research/initial-intake` | Save or update the explicit body `workflow_id`; omitting it creates a new draft Workflow |
| POST | `/projects/{id}/research/initial-intake/start` | Core command `research.intake.start`: start or idempotently resume the explicit body `workflow_id`; omitting it creates/reuses by its selected Inquiry Thread |
| GET | `/projects/{id}/research/workflow` | List research workflows for the project |
| GET | `/projects/{id}/research/scan-summaries` | List immutable monitoring scan outcomes newest-first; an absent date is not synthesized as a zero-result scan |
| GET | `/projects/{id}/research/standing` | Read the standing switch aggregate, daily budget use, recent inflow, batches, and open advice |
| POST | `/projects/{id}/research/standing/advice/{adviceId}/action` | Idempotently create the advised Inquiry Thread and mark the card actioned after Project writer authorization |
| POST | `/projects/{id}/research/standing/advice/{adviceId}/dismiss` | Dismiss standing advice after Project writer authorization |
| POST | `/projects/{id}/research/standing/batches/{batchId}/retry` | Retry a failed standing comparison batch |
| GET | `/projects/{id}/research/question/assessment?thread_id=…` | Restore the Thread's durable assessment session, ordered messages, latest structured framework, and explicit assessment baseline |
| POST | `/projects/{id}/research/question/refine` | Core command `research.question.refine`: persist one Thread-scoped pending turn with its frozen request and queue its Job; the worker refines from server-owned completed history and completes or fails the turn. The Job has one attempt and is never re-enqueued; the jobs worker's recovery pass idempotently fails a still-pending turn whose Job ended without settling it (cancelled before it ran, or failed by stuck-job reclaim after its process died), and a late completion of a turn that is no longer pending is refused. Completion is also fenced on its Job: the answer, the research-context version and the projection commit only while that Job is still `running` under the same `claimed_by` and attempt, checked under a share lock that conflicts with cancel/reclaim/fail, so a provider call that returns after its Job was cancelled, reclaimed as failed or exhausted writes nothing (the turn is failed) and no provider is called again; a delivery whose Job no longer holds that claim is skipped before any provider call. Each completed assistant message carries its own `refinement`; the session's `latest_refinement`/`recommended_question` projection is replaced only by the newest completed turn, so an earlier concurrent turn finishing late keeps its own answer without overwriting it. `establish_assessment_baseline` atomically promotes a successful result to the comparison baseline |
| GET | `/projects/{id}/research/question/assessment/confirmations?thread_id=…` | List immutable confirmed framework snapshots newest-first |
| POST | `/projects/{id}/research/question/assessment/confirm` | Confirm the current framework as a new immutable Research Context version; an unchanged repeat returns the current confirmation without creating another context version |
| POST | `/projects/{id}/research/workflow/{workflowId}/stages/{stageKey}/run` | Record a workflow stage transition, optionally linking a `run_id` |
| POST | `/projects/{id}/research/workflow/{workflowId}/trigger` | Core command `research.workflow.trigger`: trigger an incremental run after baseline monitoring is active. Optional `source_item_ids` (at most 500) names already-scanned items, each on a connection of the Workflow's own channels and readable to the person in full (share-locked in Notebook admission's Source order, else 404); omitted or `[]`, the update scans its channels first — the operation drops an empty list before its request fingerprint, so both forms are one transport replay. Optional `idempotency_key` is the update's business key, stored on the Operation: a later request with it replays that Operation, and a key already naming another Workflow's Operation is a 409. It is distinct from the transport `Idempotency-Key` header, whose reuse with a different body is refused as `idempotency_key_reused`. `run_kind: "incremental"` is accepted as the historical body marker |
| POST | `/projects/{id}/research/workflow/{workflowId}/history-backfill` | Extend a bounded baseline into a non-overlapping earlier arXiv range |
| GET | `/projects/{id}/research/workflow/{workflowId}/checkpoints` | List checkpoints for a workflow |
| POST | `/projects/{id}/research/workflow/{workflowId}/checkpoints/{checkpointId}/decide` | Record a human decision (`approved` / `rejected` / `waived`) on a pending checkpoint; a decided one accepts only the same decision again, anything else is 409 |
| POST | `/projects/{id}/research/operations/{operationId}/retry` | Retry a failed managed research operation from its persisted stage |
| POST | `/projects/{id}/research/operations/{operationId}/cancel` | Cancel a running research operation: the row goes terminal synchronously and a job kills its Runs, screening batches, backfill plans, and pass Execution, and waives its pending checkpoints |
| POST | `/projects/{id}/research/operations/{operationId}/reconcile` | Repair a stale operation projection from the canonical run; never re-queues the run |
| POST | `/projects/{id}/research/operations/{operationId}/rescan` | Rescan an empty history backfill under `source.backfill.manage` |
| PUT | `/projects/{id}/research/operations/{operationId}/item-limit` | Explicitly raise the active research item limit from Project Settings and resume a partial import if needed |
| PUT | `/projects/{id}/research/item-limit` | Save the explicit body `workflow_id`'s draft intake limit; omitting it creates a new partial draft |
| POST | `/projects/{id}/research/question/apply-forward` | Explicitly apply the selected `workflow_id`'s revised Inquiry Thread to future runs; existing decisions and artifacts remain unchanged |
| GET | `/projects/{id}/inquiry/threads/{threadId}/revisions` | List immutable full Thread revisions newest-first for wording/version history |
| GET | `/projects/{id}/research/question/impact?workflow_id=…` | Count papers screened under one explicit Workflow's previous Question version and its synthesis reports |
| POST | `/projects/{id}/research/question/resolve` | Resolve one explicit `workflow_id` with `rescreen`, `synthesis_only`, or `apply_forward` |
| GET | `/projects/{id}/research/reports` | List immutable structured reports, newest first |
| GET | `/projects/{id}/research/reports/{reportId}` | Read combined content, Reader projection, safe resolved references, provenance, integrity, and archive descriptors |
| POST | `/projects/{id}/research/reports/{reportId}/integrity` | Run report integrity and attach its system archive |
| GET / POST | `/projects/{id}/research/area` | Read / initialize the Research Area (notebook baseline and starter notes) |
| GET | `/projects/{id}/research/reading-list` | Reading List read model; `PUT .../reading-list/{sourceItemId}/card` saves an evidence card |
| POST / PATCH / DELETE | `/projects/{id}/research/checklist[/{itemId}]` | Research checklist item CRUD |
| GET / POST / PATCH | `/projects/{id}/research/claims[/{claimLinkId}]` | Workflow-scoped claim links read by the integrity gate |
| POST | `/projects/{id}/research/ask-ai` | Queue an Ask-AI notebook update (`research.adhoc_analyze`) |
| POST | `/projects/{id}/notebook-chat` | Notebook chat turn (`research.ask`) |
| GET / PUT | `/projects/{id}/research/screening-criteria` | Read / upsert generic criteria plus profile-declared domain axes (keywords, date range, source restrictions, required evidence fields) |
| GET | `/projects/{id}/research/evidence-matrix` | Evidence matrix read model over included/maybe corpus objects, with optional academic metadata and evidence/annotation counts |
| POST | `/projects/{id}/research/evidence-matrix/rebuild` | Backfill the project corpus from sources, then return the refreshed matrix |
| GET / POST | `/projects/{id}/experiments/definitions` | List or create Experiment Definitions |
| GET / PATCH | `/projects/{id}/experiments/definitions/{definitionId}` | Read or update a Definition |
| GET / POST | `/projects/{id}/experiments/definitions/{definitionId}/versions` | List or create immutable executor-config Versions |
| POST | `/projects/{id}/experiments/definitions/{definitionId}/versions/{versionId}/approve` | Explicitly approve a draft protocol Version; only approved Versions may create Runs |
| GET | `/projects/{id}/experiments/definitions/{definitionId}/runs` | List Experiment Runs with inaccessible managed Run/Artifact references redacted |
| POST | `/projects/{id}/experiments/definitions/{definitionId}/versions/{versionId}/runs` | Create a manual or managed-code Experiment Run |
| POST | `/projects/{id}/experiments/definitions/{definitionId}/versions/{versionId}/runs/launch` | Atomically create an Experiment Run, governed Run, and dispatch Job from an approved managed Version |
| POST | `/projects/{id}/experiments/definitions/{definitionId}/runs/{runId}/complete` | Terminalize a Run and atomically record Observations |
| GET / POST | `/projects/{id}/experiments/definitions/{definitionId}/runs/{runId}/observations` | List or record raw Observations |
| GET / POST | `/projects/{id}/experiments/definitions/{definitionId}/interpretations` | List or create an Interpretation over terminal Runs from that Definition |
| POST | `/projects/{id}/experiments/interpretations/{interpretationId}/review` | Mark a draft Interpretation reviewed |
| POST | `/projects/{id}/experiments/interpretations/{interpretationId}/convert-to-signal` | Convert a reviewed Interpretation to an Inquiry Evidence Signal |
| POST | `/projects/{id}/review-sessions` | Compose bounded Inquiry and Knowledge packets without owning Candidate state |
| POST | `/projects/{id}/knowledge-candidate-extractions` | Queue AI extraction from one immutable Note/Thread/Interpretation source through a governed Run |

One synthesis run atomically materializes one `project_research_reports` row and
one hidden `research_report.archive.v1` Artifact. Reports are readable while
`awaiting_review`; idea approval moves them to `complete`, rejection to
`rejected`. Evidence matrix and integrity archives are explicit report FKs.
Historical Artifact links and synthesis Artifact list routes do not exist.

### Inquiry and Experiment capabilities

Inquiry is Project-owned. Thread aggregate roots are `space_objects` rows
with domain state in Inquiry extension tables (ADR 0011/0012); internal
Iterations and Signals are not independent ontology roots. Its canonical
Question/Hypothesis Threads, working relations, Iterations, Signals,
Candidates, Review Packets, and Delta Briefs live in the Inquiry module.
The Project Research module owns the narrow assessment relationship from one
Thread to one durable question-assessment session. Its ordered message rows
retain successful and failed user turns, assistant replies, and per-turn
structured output; the session caches the latest recommended wording,
refinement framework, and immutable Research Context Version. The server
builds every model turn from completed durable messages rather than accepting
browser-supplied history. Unsent wording edits and Alternative selections are
volatile page state; model responses update only the Assessment Session, not a
Research Workflow draft or the canonical Thread. Explicit Confirm persists
the selected framework and immutable context for Research Setup; revising the
canonical problem wording remains an Inquiry definition command. FINER is an
optional Frame method; accepted-Thread acquisition need not run it. It writes the user turn before the provider call,
then records the assistant turn and framework in a short post-provider
transaction; a provider failure marks the already-saved user turn failed.
The resolved prompt asset is a stable system instruction. Dynamic Project
context and candidate wording travel in the latest user message, while prior
turns use their real user/assistant roles and `cache_strategy=conversation`;
no provider-specific conversation id is an authority. If a model returns a
sub-question longer than the 200-character refinement contract, the server
runs one independent, schema-constrained repair request containing only the
overlong items and their source indexes. The server locally replaces those
indexes, preserves every valid sub-question byte-for-byte, and reconciles the
user-visible reply with the actual split; the original wording, FINER
assessment, scope, and clarification fields remain authoritative. The repaired framework is persisted
only after the complete contract passes, and a failed repair creates no
Research Context Version. Detection, repair start, and terminal repair status
are appended to the durable user turn as processing events; the assessment UI
polls that turn while the foreground request is active and restores the same
trace from conversation history afterward.
`retrieval_objects` and the Inquiry/Combined graph are rebuildable read models:
every retrieval result is revalidated against the canonical Project ACL, and
graph responses enforce one bounded node budget across Inquiry and
`space_objects` producers.

Experiment is a separate Project capability, not a Project type and not a
second research state machine. One Definition has immutable Versions;
`manual` and `managed_code_comparison` are executor types. Each Experiment Run
requires an explicitly approved Version, freezes its Version config, records
Observations, and may link an existing
managed Run and its Artifacts only after Project, Project Folder, content-access,
and provenance validation. An Interpretation must cite terminal Runs from the
same Experiment. Terminal Runs reject further status transitions and late
Observations, preserving the interpreted evidence snapshot. Review converts
an Interpretation to an Inquiry Evidence Signal and never edits a Hypothesis
directly. Experiment-backed Signals are not accepted by the general Signal
creation route; the reviewed conversion command is the only bridge. The
primary Hypothesis target is required before and frozen after the first Run so
later edits cannot retarget collected evidence. `/projects/{id}/experiments` provides the
end-to-end manual UI.
Managed-code Versions validate and snapshot the Project Folder, editable/protected
scope, setup/run commands, metric parser, timeout, and resource budgets. Launch
atomically creates the Experiment Run, governed Run contract, and dispatch Job.
The ordinary runtime owns sandboxing, credentials, attempts, supervision, and
Artifacts. Terminal reconciliation validates code-patch paths against the
Version scope, captures Run Artifacts, parses structured metrics into
Observations, and completes or fails the same Experiment Run idempotently.
There is one Experiment authority and no compatibility or dual-write path.

## project_id query filter on durable object list APIs

All five durable object list endpoints accept an optional `project_id` query parameter to scope results to a project:

| Endpoint | Parameter added |
|---|---|
| `GET /activity` | `project_id` |
| `GET /artifacts` | `project_id` |
| `GET /proposals` | `project_id` |
| `GET /runs` | `project_id` |
| `GET /memory` | `project_id` |

**Isolation guarantee:** Before filtering, each endpoint validates the requested
project. Artifacts, Proposals, Runs and Memory return HTTP 422 if the project
does not exist in the requesting space or has been deleted (`assertProjectInSpace`
or an equivalent repository check); Activity applies the stricter
`assertProjectReadable` and returns 404 unless the caller can read the Project.
This prevents cross-space enumeration via a guessed project ID. Durable writes that
accept a `project_id` also validate the association: Activity create, Run create,
and runtime materialized proposals reject missing/deleted/cross-space projects
before persisting rows. Runtime proposal materialization also canonicalizes the
proposal payload `project_id` and the `proposals.project_id` column to the same
validated value. Proposal apply carries `proposals.project_id` into
`memory_entries.project_id` only after revalidating the project in the proposal
space.

**Output schemas:** The corresponding output DTOs in `packages/protocol/src/` carry a nullable `project_id`. Rows without a project are not affected.

**Frontend:** The project-scoped `*Api.list()` functions in `api/client.ts` accept `project_id`.

## Access control

- Project access is scoped by `space_id`. A user can only access projects within their active space.
- Cross-space Folder registration is rejected: creating a Project Folder whose connected/scanned path resolves outside the Project's space returns 404/422.
- Project memory ACL is separate from high-level project visibility:
  `project_members` gates concrete `memory_entries.project_id` reads, while
  `project_public_summaries` is an approved, sanitized, space-public discovery
  layer.
- Project metadata/public-summary/Folder mutations require project
  writer authority: the project `owner_user_id`, a space `owner`/`admin`, or an
  active `project_members.role` of `owner` or `member`. `viewer` is read-only for
  concrete project memory and cannot mutate project metadata or public summary.
- Project source binding creation requires project writer authority and binds a
  Source Monitor directly to a Project. Archiving or unregistering a Project
  Folder does not mutate project source bindings.
- Project Detail shows a compact Sources summary and links to the Project
  Sources surface. Project Sources supports binding sources, backfill, scan,
  pause/remove, health, and the materialized project item collection. Global
  Sources remains the source-level management surface.
- Project conversation enters the project-bound Room surface at
  `/projects/{id}/rooms?room={roomId}` (the Room's conversation list) from the
  Project's Rooms index; `/projects/{id}/conversations` remains the cross-Room
  list with imported CLI history, reached from the Rooms index. A Room may own multiple durable Conversations; each
  explicit draft pins one Host, CLI installation, and Primary Workspace in its
  Conversation execution context, then each message opens one auditable
  collaboration task whose Runs retain the validated `project_id`, pinned
  execution context, speaker identity, task group, and session. There is no
  separate Project Chat route or execution authority. Projects without a
  Folder visibly default to a Conversation-owned managed workspace; a Folder
  Location can be selected explicitly before initialization or attached later
  with same-Host, per-Conversation access. Existing Conversations never rebind
  when Folder Locations change; their stale pinned Location remains executable
  until it is explicitly archived or otherwise becomes unavailable.
  Creating a Room requires Project writer authority and every human roster
  member must already have Project read access. All later Room operations
  re-check that ACL, so Project revocation immediately removes Room access.
- Project creation atomically records the initial Brief; there is no Project
  type, permanent or otherwise (ADR 0019).
- Project Detail also shows recent Sources recommendations from project-linked
  source post-processing decisions. These are selected/maybe candidate items for
  review and follow-up; accepting durable Knowledge still goes through proposal
  review.
- Public summary generation omits Source decision proposals whose titles and
  excerpts were copied from individual Source Items. Older queued drafts that
  included those proposals are refused on source revalidation. Publication
  checks both the current draft's citations and its generating Run's frozen
  source list. If either names a copied Source decision proposal, the owner
  must review a new draft before publishing. A refused publish leaves the
  existing snapshot available.
- A historical public summary with a citation to a copied Source decision
  proposal is withheld by its Source lineage, including a citation through
  one or more Project Brief versions. This applies to direct reads,
  retrieval, and Artifacts bound to that snapshot. The lineage uses citations
  recorded for the specific version. Both the write and read gates fall back
  to legacy citation fields when the primary fields contain only whitespace.
  Copies without a recorded citation
  cannot be recovered by this check.
- Publication checks the draft against the same citation traversal budget
  used when reading an individual public summary. It checks the candidate
  publication within the write transaction so a reference to that publication
  resolves to the candidate. Exceeding the budget rolls back the replacement
  and preserves the preceding snapshot and index.
  Publication and withdrawal serialize within a Space, so two pending
  publications cannot each validate against the other's preceding version.
- Saving an explicit public summary citation records the referenced publication
  and draft version. Publishing checks that the version is still current.
  The dependent summary is withheld if that version is replaced, withdrawn,
  or was never recorded. A summary cannot cite its own overwritten publication.
  Editing a draft keeps the original binding of existing summary citations.
  Verified generation can replace them. Brief-supplied version fields do not
  establish a publication binding.
- Editor saves identify the opened draft by `expected_draft_version` or send
  zero when creating the first draft. A stale save returns
  `project_public_summary_draft_changed`. Generated drafts require the version
  even on API saves from older clients, so old editor text cannot inherit a
  newer generation's provenance.
- Draft generation finalization locks the admitted Projects before taking its
  generating Run's row lock. A manual save can hold the Project and read-lock
  that Run as provenance. Finalization rechecks that the Run is still running
  under the row lock before saving the draft and settling the Run together.
- **Publishing a public summary** (`POST .../public-summary/publish`) and
  revoking it require project-**owner**-level authority — the project
  `owner_user_id`, an active Project member with role `owner`, or a space
  `owner`/`admin`. A project `member` (writer) and the draft generator only
  ever write the draft; they cannot self-approve. A publish names the
  `draft_version` the owner reviewed and is checked against the locked draft
  row inside the transaction, so a draft saved after the review is refused
  rather than published. Saving a draft never changes the published snapshot;
  only a later publish replaces it and only a revoke takes it down.
- `settings_json` is free-form per-project configuration and may carry private
  operational detail. `GET /projects` and `GET /projects/{id}` redact it to
  `null` for non-writers; only project writers see it. `name`, `description`,
  and `current_focus` remain space-visible descriptive metadata.
- Project public-summary search is restricted to retrieval object type
  `project_public_summary`. It does not expose project memory, artifacts, docs,
  memo bodies, or other concrete project content.
- Approved public summaries also feed the **system chat candidate collector**
  (source `project_public_summary`), so the shared assistant can surface
  cross-project inspiration. Only the sanitized summary is read; concrete
  project memory stays behind its own ACL.
- **Database-level space/project consistency:** `projects` carries a composite
  candidate key `UNIQUE (space_id, id)`, and `project_public_summaries` and
  `project_members` carry a composite FK `(space_id, project_id) → projects
  (space_id, id)`. A summary or ACL row therefore cannot reference a project in
  another space even via hand-written SQL.

## Project resource grants

[ADR 0039 §2](../decisions/0039-project-collaboration-scheduled-work.md#2-resource-scopes-are-independent-of-membership):
a member offers one of their own connected resources to a Project explicitly. Within the offer, the people it
covers set up any number of that Project's tasks on it without asking; anything beyond it becomes a request to the
resource's owner, and an approved request continues without switching accounts. Nobody else ever acts as the owner,
and joining the Project grants nothing.

**Data** (`server/src/db/schema/projectResourceGrants.ts`, migration `0025`, former steps `0053_project_resource_grants`,
`0054_project_resource_use_per_resource`, `0057_project_source_work_purposes`):

- `project_resource_grants`: one live offer per Project and resource, for the purposes its owner names
  (`resource_kind` `gmail_mailbox` → `application_update`; `source_connection` → any of `project_topic`,
  `project_monitoring`, `processing_rule`, a new offer defaulting to `project_topic`). Each purpose covers only its
  own work: an offer for Project topics never covers a monitoring or a rule, and an existing offer gains a purpose
  only when its owner changes it. A Source offer's `outputs` (null: all) are those of its purposes —
  `project_items`, `project_recommendations`, and a rule's actions (`batch_digest`, `per_item_summary`,
  `extract_evidence`, `create_proposals`, `mark_items`). `member_scope` is `current`
  (the writers when it was offered, frozen into `member_user_ids`), `future` (every writer, now and later) or
  `selected`. Optional `task_ids`, `read_scope` (`mail: inbox` or `source_channel_ids`), `outputs`, `max_tasks`,
  `max_runs_per_day` and `expires_at`. `resource_generation` ties the offer to the resource as it was (a reconnected
  mailbox or a changed Source is no longer offered). `revision` guards concurrent edits.
- `project_resource_grant_uses`: one row per task running on the resource under an offer, or under one approved
  request (`request_proposal_id`). `subject_kind` is `gmail_digest`, `source_goal`, `project_monitoring` or
  `source_processing_rule`; `responsible_user_id` is the writer its runs are for. Each subject has at most one
  active use per resource (`uq_project_resource_grant_uses_subject`), so one topic can use several offered Sources;
  a later use of the same task (another writer taking a monitoring over, or a manager taking it back) supersedes the
  earlier one (`superseded`).
- `project_resource_grant_events`: the audit trail (`granted`, `updated`, `revoked`, `expired`, `ended`,
  `task_created`, `task_ended`, `run_admitted`, `run_refused`, `request_*`). These events hold codes only, never
  content.

**Operations** (`server/src/modules/projectResources/`):

- `project.resource_grant.list`: any Project reader. It shows content-free offers with `can_use` /
  `unavailable_reason`, plus the reader's own requests and the requests waiting on them. With `include_options` it
  also returns the reader's own offerable resources and the Project's other current writers (`writers`).
  A direct Agent turn requires the current Project conversation and Project access for all its readers.
  Its result omits personal options and masks mailbox labels. `project_gmail` separates the current
  `project_id`, delegated reading, shared application rules and automation offers. These indicators guide
  tool selection. The grant's scope, `can_use` and execution checks still apply. Only a matching current
  `pending` request can be described as awaiting approval. A stale mailbox connection, a Gmail request naming
  an offer without its revision, or one whose offer is no longer that row at its recorded revision and generation
  (edited, revoked, or expired when the expiry was not what was asked) is shown as expired; an approved expiry stays
  pending before and after the sweep ends the offer. Listing does not modify proposals.
  Asking again with the same key returns the waiting request only when it froze exactly the same request (resource,
  generation, offer and its revision, Project, purpose, Task, operation and reasons); otherwise a fresh request is created,
  keyed by a bounded hash of the original key and a number, so later retries match it exactly.
- `project.resource_grant.save` / `.revoke`: the resource owner only. Another person naming the resource gets
  404. Narrowing an offer ends the grant-based tasks the new scope no longer covers (`applyGrantScopeToTasks`,
  `grant_scope_narrowed`); tasks approved one by one stay. Revoking ends every task under the offer at once.
  A Gmail option lists `execution_choices` (the owner's Agents that can run application updates there now);
  `execution_agent_id` names the one that processes the original mail, with the model it runs then. A new offer
  naming none takes the first available; an edit naming none keeps its Agent and model, so editing other limits
  never moves its rules (ADR 0040 §2). Outputs left unnamed mean the standard ones (`effectiveGrantOutputs`).
- A mailbox owner requesting both Project reads and application updates can give the two independent
  permissions on [one explicit card](../modules/sources.md#shared-project-scope). No existing delegation
  is promoted. The mailbox owner can also explicitly select automatic application updates under
  Connectors → Gmail → Manage Project access. Both paths use `offerGmailApplicationUpdates`.
  Saving identical settings again reuses the live grant without changing its revision or limits.
  A conflicting offer requires review in Shared resources. A new offer card fails if another offer appeared before acceptance. A stale connection
  generation or elapsed expiry never counts as an identical live offer when proposing renewal.
- `project.resource_grant.propose` / `.propose_revoke`: the Agent drafts the owner's own card (an offer or a
  change, or stopping it) in their own turn in a conversation of the Project. Nothing changes until they accept it.
- Requests (`requests.ts`): the private `project_resource_request` card for the resource owner carries the
  frozen original operation (`ProjectResourceOperationSchema`: `gmail_application_update.create`,
  `source_goal.bind`, `project_monitoring.propose`, `source_processing_rule.create`, and for existing work
  `project_monitoring.details` / `project_monitoring.resume` frozen at the monitoring's active version, and
  `source_processing_rule.update` frozen at the rule's configuration fingerprint) and the exceeded codes. The requester
  reads only its state (a monitoring's `state.owner_request` shows their own one waiting). Acceptance rechecks
  everything and continues the operation once, as the requester; a target that changed meanwhile (another version,
  no longer paused, another rule fingerprint: `source_rule_changed`) applies nothing and the card stays to decline.
  Decline or expiry runs nothing. The same ask while it waits returns that request; once decided or expired, asking
  again is a new one. An approval is one-off: it covers
  this one task, for this requester and what they asked, and a later narrowing of the offer leaves it approved.
  An approval given while the request's offer was live (`request_approved.grant_id`) is an exception to that offer,
  not an independent one: its use stands on that offer and ends with it. If the offer is revoked, ends or expires
  before a monitoring drafted on the approval is activated, activation is refused (`source_request_changed`), and a
  new offer does not revive it. An approval given with no live offer stands on its own (`grant_id` null). Setting
  the task up rechecks the approval (`approvedSourceWorkRequest`): approved and not declined or expired, the same
  requester (still a writer), purpose, Project and collection, and the Source still the owner's, live, at the
  requested generation. A standing offer (`project_resource_grants`) is what anyone it covers uses without asking.

**Where an offer is used:**

- Gmail application updates on an offered mailbox: `source.gmail.application_updates.project_create`
  (`gmailApplicationUse.ts`, `gmailGrantedApplicationUpdates.ts`): independent Project rules only (default Gmail
  `outputs: null` excludes `item_progress` unless explicitly named; stale-generation offers are never reused; a request
  outside the offer goes privately to the owner via `project_resource_request`, and its approval needs the offer's
  recorded `grant_revision`). An ended personal rule stays its owner's: only the owner's own card sets it up again
  (ADR 0040 §1); no offer turns it into a Project rule. Ending a rule ends its active `project_resource_grant_uses`
  row in the same write, so `grantUsage` counts active uses only. The task runs privately on the owner's mailbox
  with the owner's Agent and model. Writers see only its structured results — see
  [Sources](../modules/sources.md#shared-project-scope).
- Project topics on another member's offered Source: `source.goal.follow` (`sources/goals/grantedSources.ts`) —
  see [Source Goals](SOURCE_GOALS.md#sources-offered-to-a-project).
- Project monitoring and processing rules on another member's offered Source (`projectResources/sourceWork.ts`).
  The Source's manager (its owner, or a Space owner/admin who reads it) works as before. A writer of the Source's
  own Project who reads it in full needs no management of the connection: `sourceWorkAuthority` admits them within
  the offer for that purpose (member, collection, outputs, `max_tasks`, expiry). Within it they propose
  (`project.monitoring.propose`, still the Project owner's approval of scope and budget), retime in place, resume
  and run now a monitoring, and create, change and dispatch Project rules on the Source; the monitoring or rule
  then runs as them (`ensureSourceWorkUse` names them in its use), never as the owner. An approved monitoring
  always runs as its proposer: the activation applier (`monitoringRunner`) rechecks under the Project, monitoring
  and offer locks that they still write in the Project and still manage the Source, are within the live offer (a
  new task takes one `max_tasks` place there, so two drafts proposed within a cap of one install only one) or hold
  the owner's approval of their request. Otherwise the card stays pending and nothing is installed (409
  `source_grant_required`, `source_request_changed` or `monitoring_proposer_unavailable`); the approver's own
  management of the Source never stands in. Beyond
  it a new monitoring or rule is not set up: the owner gets a request (`resource_request` /
  `state: requested`) whose approval drafts that monitoring as the writer's for the Project owner, or creates that
  rule as theirs. Changing existing work beyond it is asked the same way and changes nothing until approved:
  retiming a monitoring in place (`project.monitoring.details.update`) or resuming it (`.state.update`), and
  changing or resuming a Project rule, widening its actions included (`source.processing.rule.update`). The command
  returns `state: requested` with the request; schedule control reports it as waiting (`owner_request`), the
  monitoring view shows it. A viewer, or a writer who does not read the Source in full, asks nothing. Once
  approved, the requester holds that one task on the approval for what was approved (their later changes within it
  need no new request). Every collection and rule run is admitted
  again (`admitSourceWorkRun` / `checkGrantedRun`) and takes one of the offer's daily runs when it starts (a
  monitoring's collection in its worker, a rule's run in `executeRule`). Pausing hands nothing over and needs none
  of this.

**Checks at every step.** Setting a task up locks the grant first and only then checks the offer, member, Task,
purpose, read scope, outputs, `max_tasks`, expiry and that the resource is still live (`exceededBy`), writing the
task and its use in that same transaction. Lock order for a Gmail task (`lockGrantForNewTask`): the owner's side of
the Project, the owner's person and Gmail mutex, the mailbox `FOR SHARE`, then the grant `FOR UPDATE` — the order
a revocation takes too. A Project topic locks the grant `FOR UPDATE` after its goal (`ensureGrantedGoalUse`). So two
writers creating at once never both take the last of `max_tasks` (the other is asked of the owner), and a revocation
or a narrowed scope is serialized with the creation: committed first, the creation sees it (an offer ended meanwhile
is refused with `project_resource_grant_changed`); committed after, it sees the new task and ends it. Every run checks
again (`checkGrantedRun`): use active, grant active and unexpired, member and Task still covered, resource
unchanged, responsible writer still writes in the Project. A refusal ends that task. The daily cap
(`max_runs_per_day`) is counted only when a Run actually starts: `reserveGrantedRun` checks it after every other
start condition, under a per-grant transaction advisory lock, and `recordGrantedRunStarted` records
`run_admitted` with the start. A tick that starts nothing (no new mail, a busy conversation, a pending recovery
window) takes nothing. Concurrent starts under one offer never exceed the cap. A capped start waits until the
oldest counted run is a day old: Gmail sets `gmail_resource_grant_daily_limit` and `retry_not_before`, a Source
binding cools down with `source_grant_daily_limit`.

**Ending.** Revoke (`owner_revoked`), expiry (`expireDueProjectResourceGrants`, swept by the Gmail digest
scheduler and before a Gmail create; a list shows an expired offer as `grant_expired`, and a Source collection after
expiry is refused at its run check), the owner
leaving the Project (`owner_left_project`), and the responsible writer leaving or losing write access
(`member_left_project`, `endProjectResourceGrantsOf` from `endProjectDataConsents`). Each ends the use and its task in
the same transaction: a Gmail automation's consent and digest end, a topic's binding of that Source is paused, and
a processing rule is paused. A monitoring's next collection is refused at its run check (`permission_changed`).
Re-admission restores nothing.

**Where people act:**

- Web: Project menu → **Shared resources** (`apps/web/src/modules/projects/ProjectResourcesDialog.tsx`, also
  opened by `?settings=resources`). Every reader sees the offers and whether they may use them. The owner offers,
  changes and revokes (with confirmation). The form sets every limit, including the Tasks it serves (chosen among
  the Project's board Tasks the owner reads, `tasks` with `include_options`) and, for a mailbox, the application
  facts its tasks may record (`outputs`; none ticked means the standard ones). Requests
  link to their card under Proposals, where the owner approves or declines.
- Task privacy: an offer's `task_ids` are returned only for the Tasks the reader reads (`readableTaskIds`); the
  rest are only counted (`hidden_task_count`), never named. The owner can name only Tasks they read
  (`project_resource_task_invalid` otherwise). A change keeps the Tasks the current offer names that the owner can
  no longer read, so clearing the visible ones never turns a Task-limited offer into one for any work.
- Conversation: the Agent lists offers (`project.resource_grant.list`), drafts the owner's offer card
  (`.propose`), and creating a task beyond an offer returns the request it sent (`source_requests` on
  `source.goal.follow`; `state: "requested"` with `request_id` from the Gmail create). Revoking from a
  conversation is a card too: `project.resource_grant.propose_revoke` (the owner's own direct turn) drafts the
  owner-only private `project_resource_grant_revoke` card, and only its owner's acceptance revokes
  (`revokeOwnGrant`, the same path as the web). Another member's turn finds no offer of theirs to stop (an
  owner's `grant_id` answers as unknown, none named answers `not_granted`), and nobody else can accept the card,
  so nobody revokes in the owner's name. No Agent tool revokes directly.

Tests: `server/test/projectSourceGrantsGroup.test.ts`, the ADR 0039 cases in
`server/test/gmailApplicationUpdatesDb.test.ts`,
`apps/web/src/modules/projects/__tests__/ProjectResourcesDialog.test.tsx` and the browser fixture
`apps/web/src/__tests__/project-resources.browser.mjs` (both themes and locales, phone and desktop; screenshots
in `RESOURCE_SHOTS`).

## Non-goals

- Project is not a task manager. Use the Task Board for work items.
- Project does not auto-promote artifacts into memory or knowledge.
- Project is not a Knowledge type; KnowledgeItem rows may reference `project_id`
  as a contextual association only.
- Project public summaries are not a substitute for project memory ACL; they are
  a sanitized discovery layer.
- Research, paper, author, citation, or literature tables are not part of Project.

## Project Kernel and Inquiry

The Project Shell reads `/projects/{id}/overview`, which composes the active
Brief Version, `definition_status`, `has_project_folder`, per-user
Attention through registered domain adapters, and `in_progress` — the
Project's unfinished Operations. The project overview preserves each item's
`area_kind`. The shell prefers the workspace summary over its reason code
for workspace attention items.

`in_progress` is what is happening. Attention answers "what needs me".
The Project layout supplies its authorized metadata and overview to the index page. Its first overview starts after the Project event subscription is ready, or after 250 ms if the stream is slow. A later handshake catches up after that fallback. Concurrent plugin-binding reads share the request within one account, Space and Project. Pulse's In-progress list reads Operations from that overview and up to six moving Tasks through the board's `view=pulse` projection, ordered by visible active Runs and then the Board’s update order. An
Operation is not a Task.
It carries the fields the Research Area's own `researchOperationDetail` and
`researchOperationPercent` renderers read, so the front page shows that same
sentence — "848/873 materials classified" — rather than a second, quieter
version of it, and reaches it without calling an Area's endpoint.
The overview (`ProjectPulse`, labeled **Overview / 项目概览**) reads the moving
Tasks, up to three latest Updates, the Tasks due in the next seven days with the
viewer's own in progress (the board's `view=ahead`, not the Board;
[Project work](PROJECT_WORK.md#7-read-models-and-the-surfaces-over-them)) and the
viewer's recent conversations (with `enrol: false`, so looking joins no Room). An
attention item about a Task brings its own due date and running Runs. Each read
settles alone: a failed one leaves its section out, shows a
notice with **Try again**, and never renders as "nothing here". Project events, and
a change of the viewer's day or time zone, repeat these reads.
The overview does not read the Space Calendar. A Calendar event records no
Project, so listing one here would put a personal or family event into a Project
on a guess; titles are never used to infer a link. Where the Space has a Calendar,
**Open calendar** stays available, with or without something due. Events can be
listed here only once they carry an explicit Project link.
The Project layout refreshes its overview independently through the Project
event subscription.

There is no readiness checklist. A Project needs nothing configured before it
can be talked to or have work put on it. The one Project-level readiness fact
is whether its goal is defined: `definition_status`, which Pulse states until
it is true and then stops. Each Area's own empty state offers its first
action; nothing hides an Area.

Attention is rendered by the persistent navigation shell, which is on screen
from every Area, and by Pulse. Pulse is the Project's front page, in this order:

1. The goal and current focus on two lines, expandable for the full text,
   editing and Project instructions. A prompt to define the goal
   shows until one exists, and a quiet line points at Files & Code
   (`?setup=folder`, which opens the connect dialog on arrival) until a Folder is
   connected.
2. **Priorities**: every server attention item, plus the viewer's own open Tasks
   due today that the server did not already list. `overview/priorities.ts` only
   orders them (urgent, today, then by attention class and severity) and never
   decides that something needs a person. Five show; "N more" opens the rest in
   place and All tasks opens the Board. The navigation badge counts attention
   alone, so it does not include a Task that is merely due today.
3. **Continue** (the latest readable conversation and the viewer's Tasks in
   progress), **Coming up** (this Project's Tasks due in the next seven days) and
   **In progress**. Continue and In progress appear only when there is something
   this viewer may read; Coming up also appears, saying nothing is due, to someone
   with a Calendar to open. A Task listed under one heading does not return under
   the next. A Task an Agent is running that is due this week stays under In
   progress with its date; one that is already a priority says there that it is
   running.
4. **Latest updates**, always, with **This week's review** beside its heading. The
   review also reads completed Tasks and Notes, so an empty Project, one with only
   Notes, or a failed updates read does not take its entry away.

A Project with nothing in it says so once and offers the first step: adding a Task
or writing a note to someone who can write, opening the Board or Notes to
someone who can only read. Only one action on the page is filled. While a writer
still has a goal to define that is **Define the goal**, and adding the first Task
waits beside it as an outline. The order is the same for every Project. There is no
layout editor and no stored layout; a package with a declared Project layout
replaces the list with its own summary view.
Pulse can edit the goal and current focus directly;
changing the goal appends an immutable Brief draft while preserving the other
fields, then makes review and publish explicit. Submitted Briefs remain visible
in that dialog so an authorized Project or Space owner can complete the publish
handoff. Its Project Instruction dialog uses the same review/publish lifecycle
and resets after publication so another immutable version can be created.
It hosts no Area's working surface — Project Research, Project Sources, and
Project Folders are reached through Inquiry (the selected problem's Research
section and `/inquiry/records`), Sources, and Files & Code, each
of which owns its own creation and configuration actions rather than
delegating them back to Pulse. Workflow creation
remains an explicit user command after its required inputs are ready.
An Area with preserved data remains reachable through grouped navigation
whatever the Project has come to hold.

Inquiry is a Project-owned domain with Question/Hypothesis Threads, typed
relations plus an acyclic primary-parent tree, protected cognitive Iterations,
Definition/Structure/Lifecycle/Work commands, Focus Sets, and Steps.
Project readability and the Thread root's content permission both apply.
Summary readers retain title/status metadata and retrieval of the root summary;
Question/Hypothesis state, work notes, history, Steps, Signals, advice, and
attention-derived reasoning require full access. Thread serialization computes
the acting user's effective level for read and write responses alike.
The Inquiry UI keeps a summary Thread's header and personal Focus control,
without requesting or rendering its body workspace. A demotion or denied
refresh clears prior body state and open body-action dialogs. Changing the
user, Space, or Project resets the workspace so earlier reads cannot restore
the previous scope's list or selected Thread.

A Step is one attempt at advancing a Thread under `problem_solving.v1`: its
method stage, work kind, round and slot. A Thread has at most one open
`primary` Step, enforced by a partial unique index, because that slot
represents a person's attention; the open primary alone defines current next
work. A `background` Step exists only for an admitted Research Operation bound
to it at start, so selecting a method never manufactures running work.

A blocking reason and an open Step contradict each other, including a
background one: the work-state command rejects blocking a Thread while any Step
is open. A Thread between rounds legitimately holds neither. A Thread leaving
`active` ends its open Steps, except a bound Research Step, which keeps its
provenance and settles through Research. The Shared Focus WIP limit counts
attention rather than activity: a focused Thread whose only open Step is in the
background does not occupy a slot. The limit stays advisory.

A bound Research Step follows its exact Operation and attempt. Queue admission
already binds the originating round/version/Step; material intake continues the
same invocation. Its execution result does not select foreground work or accept
an answer. Archiving a Thread leaves admitted execution to settle through
Research; cancellation addresses that specific Operation.
Opening setup or viewing a result alone still starts nothing. See
[Research calls and result assessment](PROJECT_RESEARCH_CALLS.md) for admission,
permissions, cancellation, retries, result applicability and explicit Verify.

The P2 Inquiry core now separates cognitive Iteration from explicit round
close-out and provides a versioned server projection and work commands; see
[INQUIRY_PROBLEM_ENGINE](INQUIRY_PROBLEM_ENGINE.md) for its current API,
permissions and compensation. Candidate acceptance and undo are
position-only; an unchanged round closes without inventing cognitive change.
The production problem workspace now consumes the generic five-stage server
projection. Stage inspection is URL navigation only. Actual work, skip/return,
Task association, result assessment and closeout are explicit domain commands.
See [workspace](INQUIRY_PROBLEM_ENGINE.md#project-local-workspace-p5).

Signal and Candidate reads revalidate
their underlying Project Corpus items through the Corpus owner, and Note links
revalidate canonical content visibility. Authoritative Project/Inquiry domain
mutations lock the active Project row in their transaction so archive cannot
race a producer; per-user seen/snooze/pin presentation state does not restart
Project work and is not part of that fence.

Material Evidence Signals use deterministic/producer idempotency keys and
semantic Candidate grouping. A Candidate appears in lists, packets, Attention,
Overview, details, and decisions only when every contributing Signal's Corpus
item is readable to that user. Accept, merge, gap, defer/reopen, and dismiss are real domain commands,
not status labels; Candidate acceptance and its resulting Iteration commit in
one transaction. The UI closes packets when completed, dismissed from view, or
unmounted; opening a later checkpoint also closes that user's older open
packets and releases their pending Candidates, covering interrupted clients.


A Delta Brief is a persisted, read-only, deterministic aggregation over
Evidence Signals in one coverage window — no model call participates. Every
Brief records the window it covered, and the latest Brief is readable so the
next generation continues from that `coverage_end`; a Brief generated without a
`coverage_start` covers the Project's whole history, which is the first-run
case rather than the steady state.

## Auto Research Thread scope

Auto Research is Question-centered, not Project-question-centered. Initial
intake either selects an active Inquiry Question or creates a normal Question
from the refined materialized text. Each research Workflow and every Operation
snapshot one immutable scope entry:

```json
{"thread_id":"…","version":3,"kind":"question","statement":"…"}
```

A Project may therefore own multiple one-Question research Workflows. Source
processing rules are namespaced by Thread, and retry/resume, fingerprints,
monitor comparisons, Signals, and provenance retain the same version pin.
The Project shell persists an explicit selected Workflow id as presentation
state. It scopes the workbench's operations, checkpoints, scans, reports, and
commands; it is not a Project-wide Question authority.

When a pinned Thread revision changes, the Workflow pauses at its alignment
guard until the user chooses re-screen, synthesis-only, or apply-forward.
Resolution adopts the already-revised Thread without rewriting it.
`projects.current_focus` is presentation metadata and never participates in
this alignment or resolution path. Monitoring classifies every new comparison
into an Evidence Signal: routine support auto-attaches; contradiction and new
direction are material and consolidate into review Candidates. Do not add a
synthetic `project_research_workflow` Thread. The pinned Inquiry Thread is
the Question authority.

## Knowledge promotion source contract

Knowledge promotion never cites a mutable current object. Its source reference
is discriminated and immutable: a Note pins `note_id`, revision id/version,
content hash, and block anchors; an Inquiry source pins an Inquiry-owned full
Thread snapshot id/version/hash; an Experiment source pins a reviewed
Interpretation id/hash plus Definition, terminal Run ids, and reproduction-lock
hash. The full Thread snapshot is required because statement-revision and
Iteration history explain changes but do not alone reconstruct one exact
promoted state.

Eligible domain writes append a typed event to `domain_change_outbox` in the
same transaction. This table is delivery/audit infrastructure, not a central
business-object or relation authority. Revalidation consumes events
idempotently and records `no_impact`, `candidate_created`, or
`already_superseded`; only material `candidate_created` outcomes enter review.
AI-assisted extraction uses the same contract: the queue command pins an exact
source revision/hash into an immutable Run contract, and terminal
reconciliation creates only pending Knowledge Candidates with Run provenance.
Canonical Knowledge requires a promotion Proposal.

## Project navigation and review

All Project routes share one persistent navigation shell in two groups. Five
**Common** destinations are always visible — **Overview** (the index route, called
Pulse elsewhere in these guides), **Board**, **Agents**, **Rooms**, **Updates**. Agents and Rooms are parallel
because they are separate relations: the Agents this Project works with (each
usable on its own, see "Project Agents"), and the Rooms that decide who can
see which conversations ([ADR 0018](../decisions/0018-room-as-visibility-boundary.md)
decision 2). The Rooms index lists the viewer's Rooms and links the cross-Room
conversation list (`GET /projects/{id}/conversations`: every conversation the
viewer can see across the Project's Rooms, mainline first, each opening in its
Room; reading it, like the Rooms index, enrols the viewer in the mainline).
Occasional actions (Members, Runtime settings, Notifications, Project settings,
Archive) sit in the **⋯** menu beside the Project name, each shown only to a
person who may take it; `?settings=runtime` and `?settings=project` open theirs
from any Area. Everything else sits under a collapsible **Project tools** group whose open state
is remembered per browser — five entries, flat: Notes, Problems, Reading,
Files & Code, Decisions. Research is reached inside Inquiry; `/research`
redirects there. A Room's members (roster, invitations) and its
conversations are reached from Rooms.
Reading recommendations and All material are the primary Sources views; candidate review and daily editions remain secondary destinations. Knowledge review and Experiments
are views of Inquiry. Project `/learning` redirects to Pulse. `/operations`
redirects to the `/inquiry/records` Runs tab. `/digest` and `/raw` redirect to Sources
tabs, `/experiments` to the Inquiry experiments view, and `/knowledge-review`
to the Inquiry review candidates tab. `/delivery` redirects to Board. Nothing about a Project adds, removes, or reorders an
entry — navigation position carries muscle memory, and a sidebar that grows as
a Project is used costs more than the clutter it saves. An Area with nothing in
it is still reachable and opens on an empty state offering the first action.

A Task that belongs to a Project also opens inside this shell, at
`/projects/:projectId/tasks/:taskId`. It renders the same page as the
top-level `/tasks/:taskId` route, which stays for deep links and for the
cross-Project Tasks list; the difference is that reaching it from the Board
keeps the Areas and the chat panel on screen.

Nothing a Project is used for changes object ownership or visibility.

Board attention is an ACL-filtered Task projection; Automations contribute
`operational_alert` Activity as attention. These adapters register through
the attention registry and do not create Board or Operations tables. The current system
has no Incident aggregate; one must only be introduced with its own demonstrated
lifecycle. Attention rows retain the owning domain's canonical object id only
as transport state and expose a concrete URL: Tasks open Task Detail, Inquiry
Candidates and Decisions open their selected Project-Area records, research
operations open the problem workspace records Runs tab with the row selected, and
operational alerts open the Space Inbox filtered to the Project. Pulse does not copy the domain
action workflow.
The Board is the Project's Task surface: lanes are the Project's Board
columns, each mapped to one Task status (see
[Task board model](TASK_BOARD_MODEL.md#project-local-columns-and-card-actions)), a card
shows who holds it, and a drag to Done is refused when the
Task has not met what it declared unless the person acknowledges what they are
skipping (`architecture/PROJECT_WORK.md`). `/projects/:projectId/delivery`
redirects to the Board. Task Detail remains the full workflow
surface, and its Work tab is where the completion requirements and
the responsibility timeline are read. Research operations, with their
Checkpoint controls, are the problem workspace records Runs tab; Automations and Runs
are read at the Space, and project-scoped Automation fire failures persist
`project_id` on their operational-alert Activity so the Project's attention
list can surface them.

A Project Review Session is an ephemeral composition response over one bounded
Inquiry packet and one bounded Knowledge Promotion packet. The composer stores
no Candidate or decision state; its links return decisions to the owning
domains.
# Project operations

`project_operations` is a Projects-owned grouping/read model over canonical
Runs, Jobs, Proposals, Artifacts, source bindings, and history-import plans.
It never executes or blocks those objects. Ordered optional steps provide a
product progress view; status and `progress_json` are projected from validated,
same-space links when an operation is read. `version` starts at 1 and increments
on every operation projection/state mutation; managed research updates require
the version read under the locked operation-projection row. Public create/cancel
commands are `project.operation.create/cancel`, user-only operations over the
shared execution core. Formal URLs remain under
`/api/v1/projects/{projectId}/operations`; generic POST and typed browser helpers
share explicit caller keys, canonical errors and strict success envelopes.
Public drafts accept custom/source_setup/source_backfill labels, title, optional
intent_text, ordered steps (title/detail), and nullable initiating_run_id and
plan_artifact_id references. Intent and references default to null; steps default
to an empty array. References retain the canonical writer's same-Space/Project
checks and must pass current Run/Artifact content and inherited Room read gates
before new execution or replay. Oversight alone cannot authorize attaching
another person's private resource. Association stores metadata only and grants
no execution or read authority. Research creation, arbitrary caller progress and
step status remain internal to their owning orchestrators.

Intent/detail and step count have no new migration-specific quota. Both formal
REST and generic commands use createServerApp's existing 32 MiB whole-body
limit before JSON parsing; body overflow returns the gateway's 413. The
frontend nginx API proxy does not override its inherited/default body limit,
which can be stricter; the test proves the server HTTP bound, not a live proxy
configuration. Title/id bounds match existing database columns. Cache-control and request-id continuity
use the gateway's existing conventions; no parallel transport mechanism exists.

Command receipts contain only id, project_id, kind, status and version, so no
Research binding or progress content escapes through cancellation/replay.
Current Project writer authority is locked and rechecked before execution and
replay; archived Projects conflict and cross-Space/lost authority is hidden.
There is no public progress-update command and neither command is Agent-callable.
Internal createManagedResearch/setManagedState, Source create/link and domain
idempotency/provenance remain with their existing owners.

Nonresearch generic cancellation changes the grouping record only: completed
and cancelled conflict, failed can still cancel. For research targets, the
same generic URL shares the Research stop/Thread/Run authorization closure and
transaction-bound cancellation/reconciliation/Job writer. Operation composition
supplies that same Research stop command to the generic Project repository
inside the existing transaction. The generic URL returns 409 for
completed, failed or cancelled targets. Its dedicated cancel route
(`/research/operations/{operationId}/cancel`) is policy-enforced as
`research.acquisition.cancel` and also terminates the operation's in-flight
Runs, screening batches, backfill plans, and pass Execution through the worker
after commit. The dedicated command returns successful already_terminal receipts
for terminal targets. No process IO occurs inside the core transaction — see
`.agent/architecture/SYSTEM_ACTIONS.md`, `research.cancel_acquisition`.

## Bounded manual information monitoring (P1)

`monitoring/` owns an ordinary Project's confirmed direction, immutable execution
versions and manual initial-result operations. No Inquiry, FINER assessment,
ResearchContext or research workflow is created. A Project may keep several
independent monitorings (ADR 0039 §3): `project_information_monitorings` rows
(each with its active-version pointer and paused flag) and their
`project_information_monitoring_versions` are internal structures, not new Space
objects; see [Automations](../modules/automations.md#several-project-monitorings). Sources owns executable native search specs and feed/page endpoint fingerprints,
backfill plans/segments, item identities, snapshots and materialization. Jobs and
Runs remain the work/audit mechanisms; manual-only configurations provision no acquisition schedule.

The protocol's strict `ProjectMonitoringConfigSchema` separates objective and
include/exclude criteria from a bound manual source, frozen history interval,
history total cap, per-run/daily counters, processing Agent and title/excerpt-only
evidence. Query fingerprint joins config in the version hash and is rechecked
before work. Limits have system ceilings (200 candidate slots, 20 pages,
40 source HTTP attempts and 20 model Runs per run/day; history cap 10,000).
Each physical source send, including retry/narrowing and redirect hops, consumes admission. Model Run
admission disables supervisor retries through the existing Run contract; cost
and tokens are not hard limits on provider-internal activity.

The `/api/v1/projects/:projectId/information-monitoring` API is:

| Method/path suffix | Behavior |
|---|---|
| GET root | Read one monitoring (`?monitoring_id=`, default the oldest live one) with `monitorings` summaries: active/draft versions, current dependencies, latest operation and ACL-filtered candidates; never acquire or generate |
| POST `/source-setup` | Prepare independent paused/manual Source and existing activation/bind owner proposals |
| POST `/proposals` | Strict config + expected active version + idempotency key, plus `monitoring_id` (change that one) or `create_new` (another one); none named with several is 409 and drafts nothing; scope changes produce owner-required configuration/history proposals |
| PATCH `/details` | Writer-only CAS: recommendation count/language and lower batch/daily limits; rejects unknown scope/depth/up-cap fields |
| PATCH `/state` | Writer-only CAS paused flag; allowing manual runs does not enable a schedule |
| POST `/runs` | 202; explicit active version/hash/key and initial/check kind; creates one managed ProjectOperation and Job |
| GET `/runs/:operationId` | Read a retained operation with its own version and result |
| POST `/items/:itemId/feedback` | Self-private read/relevance feedback using Source item user state, not shared triage |

The PATCH `/details` and `/state` URLs are OperationExecutor adapters for
`project.monitoring.details.update` and `project.monitoring.state.update`.
Both require an explicit Idempotency-Key and return a canonical ID/Space/Project
receipt. The existing details writer still appends an immutable version only
within approved scope and lower execution limits; state CAS still updates the
named monitoring (found through its version) and its scheduler state together. Version/query locks, live writer
authority, required audit and the receipt share the core transaction. Replay
does not require the old version to remain active and never reapplies it;
a fresh stale request returns canonical conflict. Browser helpers read current
settings in the receipt Space. These human-only commands do not activate a
Source, approve a proposal, dispatch work or broaden Agent permissions.

Agent actions `project.monitoring.read`, `project.monitoring.propose` and
`project.monitoring.propose_details` are registered on the conversation tool
surface. Scope proposals retain owner approval; details proposals use explicit
low-risk/reviewer policy and the applier rechecks the actual diff and Project
writer authority. Neither action is grantable or auto-accepted. Private/selected
Run visibility and selected-user grants propagate to its configuration proposal;
unreadable pending drafts are omitted. Accepting a configuration publishes the
confirmed execution direction to the Project. The configuration applier never
activates Sources, creates bindings or accepts history proposals on the user's behalf.

`monitoringControl.ts` is Projects' narrow admission/contract seam consumed by
Sources and sourceAnnotation. Atomic short transactions lock Project before
operations; a Project-wide calendar budget survives run/version edits (an open
period cannot be reset by a timezone edit). External IO runs outside transactions.
Each operation stores bounded counters, config/version references and at most
20 selected item IDs; extraction jobs/Run rows retain attempt audit. Explicit
annotation includes old newly linked items; ordinary background annotation and
post-processing are blocked from bypassing monitoring admission.

The worker composes existing bounded backfill, Source extraction, objective
annotation and scoped relevance decisions. Managed item identity materialization
uses sorted advisory locks around the existing identity resolver. Shared results
require full content access for every current Project reader, rechecked on reads;
private feedback stays scoped to the viewer. Initial sealing uses a Project delivery
lock and excludes earlier initial recommendations and persisted Digest items.
Manual initial sealing does not write Information Digest rows. Confirmed daily scheduling and the full-day selector are implemented in P2 below.
The Sources Area is labeled Reading and defaults to the unified formal
recommendation queue (Project reading). All material uses the same server
projection with view=all. Following settings, linked-source management,
monitoring candidates and immutable daily editions are secondary destinations;
review links open pending proposals filtered to this Project.
Existing sources/raw/digest tab deep links remain supported. Reader opens the
existing Library item route.

Candidate reads are paged (`GET ...?offset=0`, 200 accessible rows per page,
`candidates_next_offset`); the all-candidates destination can request the next page. ACL predicates
apply before pagination. Explicit processing selects pending annotation/decision
work rather than continually reselecting already processed newest items. Sealed
initial recommendation membership and bounded summary/reason snapshots survive
later annotation edits; current ACL still controls whether they are returned.

Manual monitoring failure recovery stays within P1: first-request admission
atomically charges source request + page + candidate slots; physical retries
charge only another request. A quota refusal charges no unsent page/slots and
returns the segment to pending at its retained offset, without a Source failure
attempt. Daily accounting operations are completed ledger rows, still locked
and consumed across runs, and never appear as work in progress.

`POST .../reconcile` is a writer action; `POST .../runs` performs the same minimal
reconciliation before testing for an active operation. A missing/terminal
coordinator Job can be retired as partial/processing_failed only while holding
the same nonblocking coordinator session lock and with no live child Run.
Sources restores that operation's interrupted segments and terminalizes its
extraction audit jobs; recorded admissions are not refunded. Pending/running
coordinator Jobs, held session locks or live child Runs prevent replacement.
Managed extraction jobs can be claimed only by their matching coordinator,
not the ordinary extraction poller. GET stays read-only; the UI offers explicit
recovery when it sees a stopped coordinator. This is not automatic daily or
unattended recovery.

`project.monitoring.read` exposes only version identities/hashes, pause/write
capability, filtered dependency metadata, sanitized run status and
`existing_coverage`: the Project's own topics the person reads (id, presentation
title, status, next check) and members' supplies (supplier, rule, live state,
count), so a conversation reuses what already collects before proposing another
schedule (`conversationPolicy.ts`); a Project may still add its own follow when
the person asks. The topic list holds the oldest 50 and says
`project_topics_truncated` when there are more. Reading it is only a hint: the
authoritative check is `ProjectMonitoringService.propose` itself (Agent tool,
HTTP operation and service share it), under the Project row lock so retries and
concurrent keys get one answer (`existingExactCoverage`). The executable
identity is the version `config_hash` (whole config plus the Source's query
fingerprint): an identical active version is reused with its schedule, rule
and results (`reused: 'active'`, its accepted activation proposal, `paused` as
it is — a paused one stays paused), an identical pending activation for the same
expected version is returned instead of being superseded (`reused: 'pending'`
with its history dependency), and a Source that a collection topic already
schedules is refused (409, the topic is not named). Reuse applies only to what
can really run: the topic check comes first. Every path that can install,
change or resume a monitoring schedule — propose, activation approval
(including a timing change), resume (`setMonitoringPausedLocked`) and `start` —
runs the one check `assertMonitoringOwnsSource`
(`projects/monitoring/sourceOwnership.ts`, over the Source Goals
`hasGoalSchedulingOwner`) under the Project row lock plus a share lock on the
Source Channel, which conflicts with the topic takeover's update lock, so
approval and takeover serialize in either order. An approval after a topic took
the Source is refused with no effect and stays pending: once the topic stops,
the same approval installs one schedule; approving an accepted one again is a
no-op. A takeover of a Source the Project already monitors pauses that
monitoring as a whole (each monitoring's `paused` and its task), and it
stays paused until the person resumes it after the topic stops; pausing stays
allowed. Another frequency, range, limit or wording is never coverage and goes
through its own proposal. The activation applier also keeps an already active
identical version as it is (`reused: true`) instead of installing a copy.
Evidence: `server/test/sourceGoalProjectCompatibilityDb.test.ts` (both orders,
duplicate and concurrent approvals, the approval/takeover race). It
returns
no candidate title/body/summary/reason, Source query/name or config text to the
model, even when a person can read those in the Project. Human content-read ACL
is not model egress authorization. The HTTP reader view remains ACL-filtered;
annotation and relevance processing retain the canonical Source prompt-egress
gate. A future content-bearing Agent tool must use that gate as well.

After processing, missing successful annotations or scoped decisions are reported
as analysis_pending even if rows are parked on consent/egress/future retry and
the acquisition window is exhausted. Explicit manual runs may reopen exhausted
old annotations through the existing bounded manual retry/episode mechanism;
waiting consent/egress rows are not silently unparked. Feedback returns private
relevance and read_status separately. Pending Source activation/bind dependencies
are recovered from durable proposals (including the bind's activation dependency)
and individually filtered by proposal ACL after a refresh. Raw/result panels
stay hidden until a monitoring config exists.

Monitoring coordinator Job terminal states use the Jobs vocabulary
(completed/failed/cancelled), independently of child Run states. Lock contention
throws the existing JobDeferredError with a five-second delay; JobWorker retains
the Job as pending at a future scheduled_at and restores the claim attempt.
It does not complete the Job while leaving its operation active or spin locally.
Both reconciliation and the UI recoverability projection share a JobStatus-typed
terminal set.

Pre-send monitoring refusal is a MonitoringAdmissionError carrying machine code
monitoring_admission_denied plus a bounded reason (pause, budget, permission,
confirmed Source, Project/operation eligibility). Sources persists that code and
reason on the extraction audit job, then returns its segment to pending at the
original offset without a Source failure attempt. Already admitted/sent work is
not refunded. Worker reasons distinguish paused, quota_paused and admission_blocked;
neither the worker nor backfill reconciliation matches human error messages.
Unknown infrastructure errors and actual upstream failures keep their existing
failure/retry behavior rather than being reclassified as a monitoring pause.


## Confirmed information monitoring schedule (P2)

An optional strict `config.schedule` adds digest_time and recent_window_candidates
to the immutable configuration, plus when it collects: either the original daily
window (collection_time, stop_time; collection < stop, and the next-day Digest time
precedes the next collection time) or `collection`, any `ScheduleSpec`
(every N minutes, several times a day, weekdays, month days, cron, a start or end,
or one collection at a later time, unlike a check now; after its last slot nothing
is due and monitoring stays on; accepted after a one-time slot has passed, nothing
is due). A rule keeps its own zone (`schedule.collection.timezone`: one monitoring may
collect on Tokyo time, another on New York time, each across DST on its own wall
clock); config.timezone is the Project's day boundary instead — its local days,
daily totals and digest — shared by all of the Project's monitorings
(`assertProjectMonitoringClock`) and never moved by a rule. The daily window
(`collection_time`/`stop_time`) is read in config.timezone. Schedule control reads a
one-time time given without a zone in the current rule's zone (else
config.timezone). Every slot of a rule is one collection (`run_kind` `slot`,
identified by its instant, dispatching until the next slot and at most one day);
the daily window's collection stays the local day's one `daily` operation. The
Digest is separate from collection: it still recommends from each complete local
day at digest_time, and the daily limits bound all of a day's collections
together. These are editable suggestions, with no instance defaults that
authorize calls. Scope proposals retain owner approval and independent Sources
activation/bind/history dependencies; direct details PATCH cannot carry
timezone, scope, evidence depth or increased caps. It may carry a new `schedule`
for a monitoring that already collects automatically ([ADR 0039](../decisions/0039-project-collaboration-scheduled-work.md)
§1): any Project writer changes when it collects in place, in any zone of its own
rule, with the same day boundary and digest time and no larger recent window; the version records them
(`created_by_user_id`), the schedule row runs as them from then on (`user_id`,
read live by the heartbeat, so leaving the Project blocks the next slot with
`permission_changed`), a paused monitoring stays paused, and a pending timing-only
activation draft for the replaced version is superseded. Turning automatic
collection on, a new day boundary or digest time stay the owner's activation proposal.
A resume also runs as the person who resumed it; a pause hands nothing over.
The Project's sources view offers writers a frequency choice for this.
Schedule confirmation checks the
existing Digest owner, installs Sources due state and activates only that accepted
configuration atomically. Manual-only confirmation stays paused.

The same Project/day budget gate covers manual, daily, retry, source fetch and
model attempts. Admission remains atomic across dimensions, uses the stricter
frozen/current caps, and never refunds sent/unknown attempts. The first admission
freezes the operation's budget period end; an old operation cannot cross a day
boundary and dispatch history before new recent work. Existing active budget
intervals survive version/timezone changes. If a new timezone interval overlaps an
already closed interval, admission waits until a wholly new interval rather than
issuing a second allowance; this conservative transition can leave a gap. Count
limits have system maxima; monetary/token totals are estimates/soft controls,
not hard financial stop-loss guarantees.

Sources owns daily due state, finite recent plans and all offsets; Projects owns
confirmed versions, operation identity and budget admission. Information Digest
owns the single immutable daily snapshot, shared initial/day delivery locking,
forward-only missing-day generation and current-audience ACL filtering. See
[Information Digest](../modules/information-digest.md) and
[Sources](../modules/sources.md). Typical proposed times are 22:00 collection,
23:45 dispatch stop and next-morning 07:00 Digest. Material ready before midnight
can be delivered the following morning; late analysis stays in ready backlog.
Nothing in this implementation enables a real instance without confirmation.

Sources Area keeps its route and Reader links, with reading first and settings separate. Configuration exposes
editable schedule suggestions, next due slot, pause/resume, manual check and
blocking reasons in English/Chinese. Intraday preview remains available after a
check/daily coordinator closes; it is not a complete-day snapshot. Coverage is
coarse and shared; individual relevance/read feedback remains private. The Agent
status action retains its P1 content-free projection.


Schedule control (`project_monitoring`, [Automations](../modules/automations.md#schedule-control-coverage))
changes when it collects only by drafting this same activation proposal
(`ProjectMonitoringService.propose`, the scope path) with the new rule stored as
`schedule.collection` (its time zone becomes the configuration's); it is answered
as waiting for the owner and nothing changes until it is accepted. The card
(`proposed_content`, title "Change when Project monitoring collects") states the
new and the current timing, and the monitoring state exposes the confirmed
`schedule.rule`, `digest_time` and a pending `schedule.proposed`, which the
Project's reading view shows. A timing-only acceptance reuses the approved
history plan and relevance rule, and a paused monitoring stays paused. A slot
reached while a collection still runs waits for it (retry_after, same slot);
missed slots collapse into one collection that continues from the last recent
cutoff; a rule past its end leaves nothing due until a new rule or a check now.
Pause/resume and a one-off check use `project.monitoring.state.update` and
`project.monitoring.run.start`; neither moves a slot still ahead. A resume keeps
a due slot while its dispatch window is open (`monitoringDispatchUntil`); a slot
whose window closed while paused, or a rule that ended meanwhile, is not
collected late: the task moves to the rule's next slot from now, or nothing due
(`setMonitoringPausedLocked`).

Who the proposal is placed for (`projects/monitoring/reviewPlacement.ts`): a
drafter who may decide it (the Project owner, a Space owner/admin; for a details
proposal also a reviewer) keeps it in their conversation (its visibility and
creating Run). A Project writer who may not has it placed in the Project
(`space_shared`, no creating Run), so the Project owner reads and decides it
while nothing of the writer's private chat or of a Room without the owner is
linked or shown; with nobody able to decide it who reads the Project, nothing is
drafted and the pending proposal stays. Drafting needs Source management or,
for a writer of the Source's own Project, its owner's offer for Project
monitoring (see Project resource grants): beyond the offer nothing is drafted
and the Source owner is asked first. An in-place retime makes the writer the
person it runs as, so only one within the offer changes it in place; anyone else
gets the request. Schedule control tells someone who may do neither so
(`schedule_source_owner_required`) instead of a not-found.

## Generic monitoring Sources and fixed page observations (P3)

The same monitoring API accepts RSS/Atom and fixed pages alongside arXiv.
`source-setup` has optional `provider_key` arxiv/rss/atom/web_page (legacy arxiv
is the default), passed through existing Sources catalog/setup owner proposals.
`incremental_strategy` is confirmed execution scope: page_changes is required
for web_page; new_items (or legacy omission) is used for other supported sources.
Details cannot change it. Agent read remains content-free.

Feed/page plans use Sources-owned current_snapshot, not historical coverage.
The state lists connector_key/history_supported; shared operation progress and
Digest settings expose current-only coverage independently of quota/analysis
status. The UI hides irrelevant historical dates and shows an observation cap;
there is no claim that an expired feed or a fixed page has been backfilled.

Page changes are immutable document SourceItems with page_change provenance,
linked to the page item and two existing extracted snapshots. Sources keeps the
canonical URL on the page, not on every change document; the monitoring/Digest
projection exposes the original page URL from provenance after the normal ACL
check. Initial delivery and daily Digest select these documents through the
same annotation/decision/delivery path and freeze the revision refs. Source
owner-approved full-text retention is required before dispatch. Reader opens
the existing document, with captured previous/current text, rather than fetching
live evidence. Re-observing a content revision retains its original evidence.
All page baselines are excluded from recommendation candidates.

### Monitoring retry and manual checks

Run now is also the explicit retry decision for failed approved acquisition
ranges. Sources reopens their failed segments without a new scope approval,
retaining offsets, attempt audit and all charged counters; current Source/Project
permissions and active-work exclusion still apply. Scope expansion remains a
proposal. Unscheduled arXiv checks acquire a finite recent interval after the
history cutoff; they do not enable unattended work. Future arXiv history endpoints
are invalid. Coverage distinguishes a failed latest observation from older
unresolved gaps (coverage_partial), which remain visible until retried.

Sources' monitoring scheduler retains the original due slot/day while separately
backing off blocked attempts, so 25 broken Projects cannot starve later due work.
Outbound-guard owns the per-physical-send admission hook; it does not change URL
pinning, credential stripping or redirect safety.

### Deep Research compatibility and retirement

Lightweight monitoring removes a prerequisite, not the existing deep Research
consumers. The retained production families are:

| Family | Current owner and reason to retain |
|---|---|
| Web routes, client and history | `DeepResearchAreaPage`, report detail/Reading List/Runs, `projectResearchApi` and `researchDiscoveryApi`; explicit deep work, generic criteria and historical reads still consume them |
| Gateway and Agent actions | project_research/research route modules and `projectResearchSystemActionExecutors`; start/list/cancel and continuation preserve Thread authority and existing API contracts |
| Operations, Jobs and Scheduler | `ResearchPipelineService`, acquisition/screening/synthesis coordinators, research Job handlers, execution nudger/integrity/standing dispatch; retries, cancellation and recovery still have producers |
| Workflow executions | `researchPassExecution` reconcile_pass/apply_stage_run and `synthesisOnlyExecution`, execution registration and outcome handlers; active callers and reentry must not be left dangling |
| Prompts and templates | synthesis/critique/refinement/evidence/monitor/query planning catalog assets and research_reader template; runtime/catalog selection and existing versions are consumers even without a static direct import |
| Managed Agents and profiles | Research `executionProfileService`; the system_research Agent and its opencode managed Profile remain on-demand dependencies of screening, pass coordinators and synthesis-only snapshots, while queued stages and area/refinement paths resolve a provider only |
| Shared Sources, audit and proposals | Source completion/post-processing hooks, deep_analysis evidence, Thread scope, output schemas, Run/profile snapshots, notes/report provenance, history-extension appliers; these are not duplicate monitoring pipelines |
| Schema and protocol | Drizzle projectResearch/projectResearchContext/researchArea/research families and shared Source/Run/Job/profile/ontology data; protocol projectResearch/researchDiscovery/systemActions and historical wire formats retain readers/writers |

This ownership summary replaces the completed plan's generated file/route/table
inventory. Before any removal, regenerate evidence from current route/action/Job/
workflow/prompt registries, imports, SQL and Drizzle consumers, then obtain the
instance evidence in the [retirement gate](../tasks/deferred-register.md#information-monitoring--usage-and-retirement-gates).
Static inspection and test fixtures do not prove an instance has no bound templates
or in-flight work. No such inventory or real replacement-use acceptance has been
performed by this implementation; deep Research has not been physically retired.

Monitoring's identity concurrency guarantee covers ordinary connector scan plus
managed capture. Manual/library/custom external materialization entry points have
not been brought under that shared identity-lock contract. Generic current_only
coverage deliberately does not assert historical completeness or distinguish an
empty current response as a calendar-day no_new result; dynamic readable page text
can still produce changes. These limits remain independent of implementation-plan
retirement.

### Personal reading inclusion and complete Source material

A Project reader may set their own `show_in_my_reading` preference through the
Information Digest reading-preference endpoint. It is private Space/user
Settings, defaults off and grants no Project write or acquisition authority.
Only the Project's formal initial/daily recommendations enter that user's
reading projection. The Project-scoped reading contract's `view=all` includes
active binding material, direct saves and Corpus SourceItem associations;
`material_links` preserves the actual references and the canonical Reader target.
It does not turn unlinked Evidence or Notes into SourceItems. See
[Information Digest](../modules/information-digest.md#unified-reading-projection)
and [Sources](../modules/sources.md#reading-identity-state-and-material-references).

Project audience readers and their bulk SQL consumers share
`projectReaderFromSql` / `projectReaderPredicateSql` in `projects/access.ts`.
`projectReaders`, `projectReaderIds` and the unified reading Source audience
projection use these helpers, keeping active-user/membership semantics in one
place. Project-scoped reading state writes derive the anchor origin on the
server and recheck the Project context; personal copied state remains private.


### Unified Project reading experience

The existing `/projects/:projectId/sources` route now consumes the same
ReadingWorkspace/typed reading API as My reading; relevant candidates are not
formal recommendations. `?tab=materials` maps to unified view=all, including
associated Sources, saves and Corpus SourceItems. Old `tab=sources`/`settings`,
`tab=raw`/`candidates` and `tab=digest` destinations remain valid. Candidates,
first-result execution status and acquisition diagnostics stay in Source
management. Empty pending lists may show separately fetched collection status
(first run not started, processing, or completed) without using candidate rows
as recommendations. Review targets `/proposals?project_id=...`, not Activity.

The reading preferences control changes only the authenticated user's
show-in-My-reading preference. It defaults off and is available to readers;
shared collection configuration remains under its existing owner gates.
Daily history accepts explicit date deep links and retains read members.
All reading cards use the shared Reader with project origin where appropriate.


Project candidate/source-management Reader links explicitly pass `from=project`.
Their `returnTo` is limited to the same Sources reading destination or the
candidates/settings tabs. Research Reading List links return to
`/projects/:projectId/inquiry/records?tab=reading`; shared Source annotations return to
Sources settings. The shared Reader validates these bounded destinations and
names the actual target (Project reading, Source management, Research reading
list or Daily editions). Daily-edition item links preserve the snapshot’s Project
and date, with an explicit Project context checked against their bounded return
destination; they never infer the edition scope from SourceItem ownership. Re-extraction preserves the incoming reading origin.
Opening these candidates does not turn them into personal-interest evidence.
Project inclusion and synchronized completion do not create personal interest
or exploration evidence, nor change another member’s state.


## Manifest plugin slots

P2 stage 3 adds declared local `project.area` entries inside the existing
ProjectAreaLayout navigation and `project.overview.card` after Pulse's goal.
These do not replace Project routing, membership or the sidecar. PluginSlot
binds user/Space/Project lifetime, validates the backend/bundled contract, owns
loading/error/disabled states and expires old ports/results across scope changes.
The UI context has only Space, nullable Project, ops and shared UI controls. A
Project read check gates the view and UI invocation; the ID is context rather
than a domain grant. Project-owned operations still authorize their own targets.
The fixture's rows are Space/person-owned, so shared Project placement is not a
claim of per-Project data partitioning. See the
[platform contract and acceptance](OFFICIAL_OPTIONAL_MODULES.md#operation-platform-acceptance).
Stage-3 independent review and final overall P2 review are pending.


## Core Source consumption commands

The Source binding list shares the Project membership read used by the
browser with the Web personal Assistant. A binding carries Project routing
settings and a Source channel ID. The model release records the Project,
binding and named channel under the Project Space's egress rules.

The existing Project Source binding POST/PATCH/DELETE/backfill URLs now adapt
four user-only core commands: project.source.bind/update/unbind/backfill.
Strict shared contracts, explicit request keys, current active Project writer
checks and original domain uniqueness share the canonical binding/routing
transaction. Create rechecks Source metadata reach; explicit delivery to all
Project members still requires the owner of a restricted Source. Updates keep
the existing consumption authority: a Project writer can pause their existing
binding after Source read access is withdrawn. This grants no Source management
or egress authority. Proposal-first bind/setup/acquisition remain separate.

Binding, item/evidence links, Corpus synchronization, collection notifications,
optional Standing comparison initialization and required domain jobs remain
inside the same transaction as the policy audit and receipt. Existing canonical
routing remains the sole producer. No provider IO is introduced. Domain-key
conflicts are typed, and receipt replay revalidates current Project/Source
permissions before returning historical output. Sources and Projects browser
facades share these core calls; they return the existing typed binding/backfill
shapes. The backfill DTO correctly names its actual source_channel_id rather
than the former stale source_connection_id field.

## Governed Project management commands

Project creation/edit/archive, member add/remove, Brief and Instruction draft/review/publication,
public-summary save/publish/revoke, personal attention state and the seven Decision Case commands execute through
the operation core. Their retained REST URLs are formal adapters over the same
strict schemas and explicit request keys as generic action POST. Browser helpers
submit one keyed command and retrieve current Project/version/roster content in
the receipt's original Space; Decision child commands return only identifiers.
No mutation helper retries writes automatically. Ordinary receipts contain only id,
space_id and project_id. Combined review and queued notebook receipts add typed
packet/Session/Run/Job references and bounded timing/counter metadata, never
Brief, Instruction, Case, Task, candidate or generated answer content.

The original domain services remain the only business writers. Project creation
atomically creates its published Brief v1 and empty mainline Room; repeated keys
do not create either twice. Brief writers may draft and submit for review, while
publication and Instruction transitions retain owner-level authority. Draft and
publication are separate commands; an old submit-review receipt never republishes
a newer version. Member commands preserve the roster service's exact Project
owner / Space owner-or-admin rule and role-grant hierarchy, including the ban on
a Space admin replacing a Project owner. They lock the audience and revalidate
the target's live Space membership for additions. Personal attention state
remains a reader action scoped to the authenticated person.

Option scores can only be written while the Decision Case is open.

Decision Case commands retain Project writer authority, Case/Thread content
visibility and the original open/decided/commitment constraints. Before returning
a stored receipt, every Decision Case command rechecks current access to any
referenced Case or source Threads. The delivery
command joins the canonical Task writer in the operation transaction; it creates
one delivery Task and records its commitment link atomically. After successful
delivery, the same idempotency key and input replay the original HTTP 201
receipt with the delivery Task ID after rechecking that the Project is active
and the caller can still write to both the Project and the Case. A new key for
an already delivered Commitment returns HTTP 409 once admitted. Active Project
fences, locked membership/content authority, domain changes, mandatory operation
audit and receipts share the core transaction. Named domain refusals are typed;
unknown helper errors are not reflected or cached as validation failures.

These are user-only registrations: no Agent grant, production approval mapping
or automatic publication is added. Focus assignment, combined review opening and work report/undo
commands now share the core too. Review opening returns packet references and
reads current candidates through their owning GETs; replay never opens another
packet. Reports append through the single Project work-event writer. Undo retains
its original event audience, Inquiry/Run/Room/content closure and canonical own-memory
applier authority; a reader may still undo their own memory without gaining Project
writer authority. Known domain refusals remain typed and unknown helpers remain
internal failures.

Project update/archive retain the complete canonical Workflow/Run/Proposal/Job
closure. A host-owned operation hook discovers and locks the exact Run set before
Project locks and binds the existing terminal owner to the same transaction port.
The canonical Project repository remains the lifecycle writer; rollback restores
linked requests, staged proposals, Workflow state and Jobs together. An old archive
receipt never stops work created after explicit reactivation.

Public-summary draft saves preserve the active writer gate and current Run/Room
readability of optional generation provenance. Publication/revocation retain
owner-level authority, including revocation while the Project is archived. A publish
names the locked draft version; saving a newer draft cannot change a reviewed
snapshot. The publication, canonical retrieval projection, existing embedding
backfill Job, mandatory audit and receipt commit in one transaction. Revocation
removes the publication and its search projection together. Provider IO remains in
the existing embedding worker. Mutation responses contain safe receipts; browser
helpers retrieve current drafts/publications in the receipt's Space.

Draft admission discovers the candidate references and their Source lineage
before loading the prompt bodies. It share-locks the discovered Source items,
snapshots and evidence in the binding writer's order, renders the prompt,
then re-resolves its lineage. If the candidate identities or lineage changed,
the command returns a 409 conflict and commits no Run or Job. A binding write
that arrives after the locks waits until admission commits with the original
connection IDs. A new request after a conflict requires a new idempotency key.

The public-summary draft worker also rechecks the requester is active in the
Space and retains Project writer and frozen Source read authority immediately
before each physical Provider request. The send transaction holds the Space
egress settings fence, checks the live Provider grant and resolved NetworkProfile against the actual request
route, and requires a running Run and the worker's current Job claim. An
external route requires the Space's external egress setting. Each local or
external route also needs current Source consent for that destination for all
connections behind the frozen prompt, including titles. The worker resolves
Memory provenance (including typed Activity origins), formal Activity records,
Artifact lineage (including research inputs and citations), and ordinary
Proposal provenance, report origins and cited
Sources. Source decision proposals stay outside draft generation. New Runs pin
the connection IDs resolved at admission and check their union with live lineage.
Older Runs resolve their frozen refs live. Verifiable records with no connections
follow the ordinary Provider route and Project checks.

The send and successful settlement transactions include the lineage's Projects
in the initial ordered Project lock set and its connections and Source rows in
the existing closure. Both resolve lineage again after locking and refuse
unresolved or changed lineage. Each pinned or live connection must allow the
requester to read its derived content as the current connection owner, a named
reader, or an active Space owner/admin explicitly permitted by Source consent.
This check applies alongside the frozen rows' own no-oversight access checks.
Draft authority locks the requester account before the Space row, matching
invitation acceptance. Guarded fetches start after the send transaction commits
and do not follow redirects. A fallback excluded by the Space switch or current
Source destination policy preserves an earlier transient Provider failure for
Job retry.

Provider destination consent governs each physical send. Revoking it after
the request was sent affects future sends. Local settlement of an in-flight
reply requires current Source read consent and Project write authority. If
either has been revoked, the worker withholds the draft and uses the existing
Job retry and Run failure path. Any retry must pass fresh send authorization.
On success the worker holds the current claim while saving the draft and
marking the Run successful in one transaction.

Focused real-PostgreSQL evidence is in
`server/test/publicSummaryDraftOperationDb.test.ts`,
`server/test/projectManagementOperationDb.test.ts`,
`server/test/projectLifecycleOperationDb.test.ts`,
`server/test/projectNotebookChatOperationDb.test.ts` and
`server/test/projectPublicSummaryOperationDb.test.ts`, with protocol and browser API
contracts in their owning packages. These close 27 of the 32 inventoried Project
management entries. Five remain: imported-session extraction (the importedSessions
extraction owner must move provider execution and canonical Brief/memory proposal publication
behind a durable intent/worker boundary); public-summary draft generation (the Projects
generator must freeze inputs and revalidate authority before publishing its draft);
public-summary search/feedback and Project retrieval brief (the Projects/retrieval
owners must separate optional embedding/answer provider IO and trace/feedback writes
from the core command/query transaction). Their existing routes remain independently
inventoried; this does not close the full Project package.

### Experiment Operation commands

The eleven Experiment write entries now use one OperationExecutor command family:
Definition create/update, Version create/approve, Run create/launch/complete,
Observation record and Interpretation create/review/convert. Retained REST
adapters and typed browser callers require explicit event keys, use strict inputs
and return metadata-only receipts. Browser callers fetch current content through
the existing Definition, Run, Observation and Interpretation reads in the receipt's
Space; stored command outcomes contain no Experiment text or executor config.

Project writer, Definition visibility, referenced Thread/Run/Artifact and remote
execution authorities remain with their existing domain owners. Project locks,
sorted ontology roots and domain rows fence command admission and replay. Existing
Experiment services join the core transaction; managed launch atomically records
the governed Run/Attempt and its dispatch Job, and the existing worker alone runs
the experiment. Interpretation conversion still creates an Inquiry Evidence Signal
and never changes the Hypothesis directly. Known Experiment validation failures are
marked at their domain throw sites; unknown helper failures roll back without
cached private errors. No new Agent surface or production approval mapping is added.
