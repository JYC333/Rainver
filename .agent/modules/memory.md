# Module: Memory

## Purpose

Memory is scoped long-term knowledge that is either curated and approved by a
person or written by an Agent within ADR 0003's bounds. It is not raw activity,
Runtime Context continuity, a prompt cache, an adapter-owned store, or a copy of
a vendor CLI's own auto-memory.

## Ownership and invariants

- `server/src/modules/memory/` owns Memory read/proposal/apply behavior and its
  Retrieval domain adapter.
- The Memory applier alone writes active `memory_entries`. No adapter, job
  or route may bypass it. The [main write flows](#main-write-flows) cover
  the public Memory API and Agent writes. [ADR 0003](../decisions/0003-memory-proposal-flow.md)
  defines the bounds on Agent writes.
  - **Approved proposals.** The applier rechecks placement, audience and
    provenance when applying an approved create or update.
  - **Bounded Agent writes.** `applyDirect` creates a private, normal-sensitivity
    version with the Agent, Run, rationale and session (when present) recorded.
    The Agent may revise only its own work within the scope's bounds.
    `requires_proposal` rules out direct writes. Persona creation and
    revision also follow ADR 0003 §5 and retained-Project isolation.
  - **Human snapshot imports.** `applyPublicationImport` copies a published
    user Memory into the importer's private `user` scope at normal sensitivity.
    Provenance records who imported it and preserves the snapshot's source
    trust without treating the import as confirmation of the content.
  - **Owner actions.** Even owners propose content edits through the Memory
    API. They can change access directly through the content-access API.
    `applyOwnerAccessChange` creates a new version, preserving content and
    provenance and transferring grants. Direct archive, restore and revert
    change the status of existing versions without a proposal.
- Grants follow the active head, and the applier re-checks the audience at
  accept time: only the owner widens a person's entry (moving it into a
  Project or to another owner included), a revision never moves an entry into
  or out of an Agent's scope, and every added reader
  must already read the entry's sources (`memoryAudience.ts`). An accepted
  update that changes nothing writes no version.
- User Memory is human-owned and Project-free. Project Memory is Project-owned
  and shared only through the Project access boundary. Agent Memory
  (`scope_type = 'agent'`) is Agent-owned: there, and only there, `agent_id` is
  the ownership key, with `owner_user_id` naming the Agent's owner, who
  archives, restores and reviews. In every other scope `agent_id` remains
  producing-Agent provenance and never an ownership or read-expansion key.
- An Agent-scope note carries the Room it was learned in (`origin_room_id`, null
  only when the Run speaks in no Room and the person who set it going is the
  Agent's owner, which is the direct-chat case) and is delivered only
  where everyone who may read the current Room's conversations may also read
  that Room's — asked of the Room read gate (`roomConversationReadAccessSql`),
  not of the roster. A note never crosses a Room —
  widening is promotion to Project Memory through the proposal path
  ([ADR 0003](../decisions/0003-memory-proposal-flow.md) §1, §4). An Agent-scope
  persona has no origin Room and is delivered within retained-Project isolation; that it stays free of
  Project facts is a rule the owner enforces on review, not a filter, and ADR
  0003 §4 records the residual risk as accepted.
- An Agent with no owner (`agents.owner_user_id` null — the `space_shared`
  Space and Project Assistants) has no `agent` scope at all; its writes stay in
  the `user` scope, and asking for one is refused with that reason.
- Memory maintenance does not scan the `agent` scope. Those entries are the
  Agent's own record of itself and of a Room, its persona is one entry by
  construction, and a maintenance packet proposing to rewrite either would put
  an Agent's identity into a bulk review nobody reads it as.
- Every read applies Space, status/deletion, owner/visibility/grant, Memory
  scope, and Project membership gates before content leaves the domain.
- Cross-person reads write the shared privacy audit before returning content.
- Memory maintenance may create private report artifacts and review packets; it
  never writes active Memory directly.

## Runtime Context boundary

The canonical Source lineage walk follows typed `activity` provenance from
accepted Memory into the underlying Activity record, including the connections
and Artifact dependencies of formal Source briefings. Ordinary Activity
records can resolve without any Source connections. The untyped legacy
`memory_entries.source_id` can carry a Run ID and stays outside this walk.

Memory search is a read-only candidate authority. Runtime Context may acquire
Memory candidates for the instructing user and exact Project scope, but it
revalidates the canonical rows and immutable execution-control snapshot before
persisting an accepted Delivery. Adapters cannot query Memory directly.

Accepted source ownership/visibility contributes to the Run taint summary used
as an output-publication ceiling. Safe Invocation Snapshots retain canonical
source refs for audit and content-demotion disclosure. Context Events and
checkpoints never promote content into Memory; promotion is a write under ADR
0003, and one that carries no rationale of its own is a proposal.

Context compilation, snapshots, manual attachments, and vendor context files
are not Memory responsibilities. Do not reintroduce them here.

## Main write flows

**A person, through the public API.** `POST /memory` and `PATCH /memory/{id}`
create pending proposals even for the owner. Review checks placement, source
trust, provenance and policy before the applier writes an approved change
and its provenance links.

`DELETE /memory/{id}` returns HTTP 200 on either successful outcome. The
receipt's `data` contains `space_id`, `id` and `outcome`. The outcome determines
what `id` refers to.

- For `archived`, `id` names the active entry the owner archived directly.
  A standalone owner request to archive an Agent persona returns 409.
- For `proposed`, `id` names a `memory_archive` proposal for a visible active
  entry with a different owner or no owner. A repeat request reuses the
  caller's pending proposal for that entry.

A visible inactive target returns 409. The persona restriction above belongs
to the direct owner path. Approved archive proposals use `applyArchive`.

Only the owner can use `POST /memory/{id}/restore` to reactivate an `archived`
or `superseded` version when the chain has no active version.
`POST /memory/{id}/revert` locks the owner's active version and its immediate
predecessor in ID order before the chain lock. It archives the head and
reactivates that predecessor in one transaction or changes neither.

Search matches body text only at full access. History releases a rationale,
Session ID and Run ID only when the viewer has full access to both the memory
and the producing Run.
Archive and restore lock the entry row and serialize on the version chain
(a transaction advisory lock on its root), and the write is refused if the
status moved since it was read: two restores on one chain cannot both pass
the active-head check, and an owner's archive ordered behind an Agent's
in-flight revision archives nothing it did not read. An update proposal's
`highly_restricted` rule reads the target's own visibility, since the command
may not carry one.

**An Agent, in a person's turn.** `memory.remember` / `memory.revise` go
through `applyDirect`: a new version, `created_by = agent:<id>`,
`approved_by = null`, `created_from_proposal_id = null`, and one `run`
provenance link carrying the rationale and the session. It is bounded rather
than pre-approved — private, normal-sensitivity, about the acting person, and
a revision only of what the Agent itself wrote and the person owns. Anything
that would change reach becomes a proposal instead of an error, and takes the
review above, where the person's accept is what the source-monitoring gate
reads as confirmation. The direct route does not run that gate: what stands
in for it is §2's bounds — the write is private to one person, versioned,
attributable, and archived in one action from the Memory page or the
Project's updates.

**An Agent, about itself or its Room**
([ADR 0003](../decisions/0003-memory-proposal-flow.md) §4–§5). The same two
tools write the `agent` scope, and `memory_type` is what decides which scope a
write lands in rather than a second field: `note`, `decision`, `lesson` and
`persona` are the Agent's own, everything else is about the person in the turn.
A **note**
(`note`, `decision`, `lesson`) applies directly under the bounds above plus
its own: `agent_id` is the Agent executing the Run,
`owner_user_id` is that Agent's owner, and `origin_room_id` is the Run's Room —
or null when the Run speaks in no Room and the person who set it going is the
Agent's owner — the direct-chat case, and the only one the applier accepts a
Room-less note from. A **persona** is the one
entry type whose gate is the Run's trigger rather than its reach
([ADR 0003](../decisions/0003-memory-proposal-flow.md) §5): read from
the **root** Run's `trigger_origin` and `instructed_by_user_id` together
(`systemActions/effectiveRunTrigger.ts`, so one hop of delegation changes
nothing), never from the prompt.
The owner's own `manual` turn produces a proposal decided in that turn; anyone
else's `manual` turn produces a proposal only the owner can accept. Its preview
is projected from the proposal authority for that owner and is never stored in
the shared Room message, so the instructing member receives nothing. An
unattended origin applies directly when the person responsible for that work is
the Agent's owner, and otherwise leaves the owner the same proposal — unattended
is not unowned, and a persona reaches every Room whoever scheduled the Run.

When the Run has a Project, direct persona writes produce two kinds of events
in Updates.

- A **first persona** produces `memory.remembered`. Updates may offer
  `archive_memory` while the entry is active, but undo calls `setOwnStatus`,
  which refuses standalone owner archive of a persona. There is no previous
  version to revert to.
- A **revision** produces `agent.persona_revised` with the previous summary
  and version ID. Its `restore_memory` action calls `revertToPreviousVersion`
  with that ID. The head must still be active and the recorded predecessor
  must still match and be restorable by the owner.

Outside a Project, a private, content-free Activity Inbox pointer takes the
owner to the Memory page. For a revision, `POST /memory/{id}/revert` uses
the same paired status change. There is no shared or content-bearing
Space-wide feed.

At most one persona **write** per Run —
a create counts — and at most one active persona per Agent.

The Memory list accepts `agent_id`, and the page offers a named Agent selector;
an owner with several Agents can distinguish and filter each one's memories
instead of seeing only the broader `scope_type = agent` set.

Delivery is where the audience rule bites: `listAgentMemoryForDispatch`
(`memory/agentMemoryDelivery.ts`) returns an Agent's own memory for one
audience, and the subset test runs inside that candidate query rather than
after it, so an entry the audience must not have never leaves the database. The
audience is **asked of the read gate**, not read off the roster:
`roomConversationReadAccessSql` says a mainline is readable by every Project
reader (its roster holds only those who have opened it) and a limited Room by
its roster intersected with Project readability, and the query enumerates the
Space's active members through that predicate for both the target and the
origin. It is computed at dispatch, against the **current** answer, because ADR
0018 makes that the answer to who may see a Room. A direct chat is an audience
of one — a note comes back there when that person may still read its Room, and
its own notes have no Room and always do. A Room nobody may read receives
nothing across, because its transcript outlives the emptiness. A persona has no
Room audience subset filter. Retained-Project isolation adds a stricter bound:
an isolated Run cannot write global persona (manual or unattended), nor create
or accept a persona proposal. `personaIsolation.ts` reads canonical Run scope
and locks the Agent at the canonical writer; approval cannot override this bound.
Dispatch also excludes persona whose Run provenance names another Project,
including copied revision provenance, and withholds all persona in isolated Rooms.

An agent-scope entry is revisable only by the Agent it belongs to. The applier
refuses another Agent's revision outright rather than as a reach question a
proposal could settle, the proposal repository refuses an Agent-origin update
proposal aimed at another Agent's entry, and a proposal-applied revision keeps
`agent_id` and `created_by` as the entry's own Agent — so two Agents under one
owner cannot cross a version chain, and an accept cannot leave one of them with
no persona.

This is the **only** door: agent-scope entries are excluded from the
person-facing retrieval index outright (`retrievalAdapter.ts`), because memory
search runs as the instructing person from inside a turn and would otherwise
return a note from a limited Room into any other, and they are outside Space
oversight for the same reason — an admin who may not read the origin Room's
conversations is not the audience a note was delivered to. Rendering what this returns into a
prompt is the dispatch path's job: `agentGroups/agentIdentityPrompt.ts` does
it, on a Room turn, a Room delegation and a direct chat. A vendor
CLI's own auto-memory is not part of either flow and is never read, imported or
written back.

Retrieval projections are derived and rebuildable in both flows; they never
become the canonical Memory store.

## Related files

- `.agent/architecture/MEMORY_CONTEXT_RUNTIME.md`
- `.agent/architecture/MEMORY_MAINTENANCE.md`
- `server/src/modules/memory/`
- `server/src/modules/runtimeContext/`
- `server/src/modules/proposals/`
- `server/src/modules/retrieval/`
- `server/src/db/schema/memory.ts`

## Related decisions

- [0003-memory-proposal-flow.md](../decisions/0003-memory-proposal-flow.md)
- [0014-unified-runtime-context-engine.md](../decisions/0014-unified-runtime-context-engine.md)

## Pending revision and frozen requests

Maintenance revision still requires the entry owner or Project writer and writes
only a Proposal. A linked frozen request makes revision return a fresh pending
Proposal id: the old draft/payload and request evidence remain, both superseded
in the same transaction. Audience, provenance and review gates carry forward;
no approval or operation receipt is copied. Unlinked drafts retain editing in
place. The browser opens the returned draft, and acceptance still uses the
canonical Memory applier; revision alone changes no active Memory.

## A person's own Memory as core commands (P5 continuation)

`memory/humanOperations.ts` registers six human-only commands behind the retained
URLs: `memory.propose_create` (POST `/memory`), `memory.propose_update` (PATCH),
`memory.archive` (DELETE), `memory.restore`, `memory.revert` and
`memory.proposal.revise`. They keep ADR 0003 / B10 exactly:

- Creating or changing what an entry says is always a proposal decided through
  the canonical applier. Placement is access-owned: a Project entry is
  `space_shared` in the Project's Space, otherwise a private `user` entry in the
  person's Personal Space. The transport refuses client attribution —
  `actor_user_id`, `provenance_entries`, owner, Agent, Room and visibility — and
  provenance is derived by the writer from the authenticated person.
- Direct owner archive and restore use `setOwnStatus` on one existing version.
  Revert uses `revertToPreviousVersion` on two. Both paths lock the affected
  rows and the version chain. Only the paired revert can archive an active
  persona through these owner commands.
- The domain's contextual `proposal.create` policy check (scope, visibility,
  sensitivity) still runs and its decision record joins the operation
  transaction, so a failed audit leaves no proposal or success receipt.
- Receipts carry IDs and, for DELETE, the archive outcome. The web re-reads
  the entry or proposal.

`memory.retrieval.feedback/reindex` share the retrieval factory with Knowledge;
feedback also records the owner's read statistic. Search, retrieval search/brief
and create-safety use the asynchronous request commands below. The browser and
personal Assistant share `memory.list`, `memory.get` and `memory.versions`
through `memory/personReads.ts`.


## Asynchronous retrieval requests (P5 continuation, partial block)

`memory.search.request`, `memory.retrieval.search.request`,
`memory.retrieval.brief.request`, and `memory.create_safety.request` retain their
four POST URLs as keyed human-only core adapters. A short admission transaction
stores only the existing Job queue intent and an identity/status receipt.
`content_retrieval_request` has `max_attempts = 1`; the existing dispatch/effect
claim fence runs providers outside transactions and refuses blind repetition
of an unknown outcome. Generic Jobs never return this Job's result.

The requester reads `/memory/retrieval/requests/:jobId`. The result reader pins
Memory roots, Project audiences, person/Space authority, grants and canonical
provenance into Source item/snapshot/Evidence/connection consent before canonical
adapter revalidation and privacy audit. A summary/denied contributing object
withholds the **whole** old result, including synthesis, provenance and diagnostic
fields. A new search produces a result for the current audience. Ordinary Memory
search rereads canonical active entries rather than releasing stored Memory rows;
its existing human-owner agent-scope read and sensitivity gates remain in force.
The web client submits once and polls only this reader in the receipt's Space.
These requests neither write active Memory nor change ADR 0003/B10.


## Maintenance and consolidation commands

The operation core registers four human commands through
`retrieval/contentRequests.ts`. Each is available at `POST /api/v1/actions/:id`
and through its retained REST adapter.

| Command | Retained POST path under `/api/v1` |
| --- | --- |
| `memory.maintenance.scan` | `/memory/maintenance/scan` |
| `memory.maintenance.job.create` | `/memory/maintenance/jobs` |
| `memory.maintenance.job.run` | `/memory/maintenance/jobs/:jobId/run` |
| `memory.consolidation.run` | `/memory/consolidation/run` |

Each keyed POST returns a 202 receipt with identity and status for a
single-attempt `content_retrieval_request` Job. The requester polls the shared
Memory request reader, `GET /api/v1/memory/retrieval/requests/:jobId`, in the
receipt's Space. Release rechecks current authority, full access to nested
Memory, Activity, Artifact and Proposal references, and canonical Source
lineage. A refused reference withholds the entire result, including counts.
Generic Jobs suppress the result body.

The retained `GET /api/v1/memory/maintenance/jobs/:jobId` reads a durable
maintenance job by its own ID, including existing jobs and their stored cursor.
It returns metadata to the owner or an authorized reviewer of a `space_ops`
job. A manual page run requires the job owner and current Context Ops scan
authority, plus review authority for `space_ops`. The [maintenance guide](../architecture/MEMORY_MAINTENANCE.md)
describes report visibility and release of stored reports.

Batch consolidation uses the caller's own readable, raw Activity records and
keeps short per-Activity transactions with current person, Source, object
read/ownership and Job-claim checks on success and failure. It creates pending
Memory proposals with typed Activity provenance through the existing writer.
A Project Activity stays raw until the Project audience can read it. The
separate `activity.consolidate` command handles a single record through
`POST /api/v1/activity/:activityId/consolidate`. The canonical Memory applier
remains the active Memory writer under ADR 0003 / B10.

## Persona revision provenance

Persona revision admission checks the target version's canonical Run provenance
before loading its body for the Agent. The canonical direct and proposal appliers
repeat that check: a quarantined persona cannot become a deliverable version by
direct revision dropping old provenance. Direct versions retain their own write
rationale rather than copying prior provenance; proposal versions copy provenance.
