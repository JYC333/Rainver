# Memory model and family-space safety

## Principle

A **Space** is a collaboration boundary, not a shared mind. Members of a household or team space work together, but private cognition, restricted facts, and per-user context must remain enforceable at read time.

## Attribution layers

Long-lived learned content has exactly four carriers. An Agent is a Memory
read scope in exactly one of them, and in no other.

| Layer | Meaning | Carrier | Read attribution |
|---|---|---|---|
| Personal | about a person | `memory_entries`, `scope_type=user` | `owner_user_id`, `private` |
| Project | how a project is done | `memory_entries`, `scope_type=project` | `project_id` and Project membership |
| Capability | how an Agent works | `evolvable_assets` | Agent/capability evolution policy |
| Agent | what an Agent knows about itself and about a Room | `memory_entries`, `scope_type=agent` | `agent_id` owns it; `owner_user_id` is the Agent's owner |

`memory_entries.agent_id` records which Agent produced a Memory version. In the
`user` and `project` scopes it is provenance only: list, get, search,
retrieval, maintenance, context assembly, and digests must never select or
authorize Memory by that column there. In `scope_type = 'agent'` it is the
ownership key — the one scope where what an Agent knows is the Agent's — and
`owner_user_id` names the person who archives, restores and reviews it
([ADR 0003](../decisions/0003-memory-proposal-flow.md) §4). The two never mix:
an `agent`-scope row is private, Project-free, has no subject, and is
delivered back to its Agent under the audience rule below rather than read by
anyone as a person's Memory.

Within the two Memory layers:

- **User-owned memory** — `owner_user_id` identifies the human who controls the row for ACL; distinct from who the memory is *about*.
- **Subject-user memory** — `subject_user_id` means who or what the memory is *about* (often another user or the self); must not be conflated with `owner_user_id`.
- **Project memory** — `project_id` is required and Project membership is checked independently from visibility.
- **Selected-user memory** — visibility `selected_users`; readers require an active row in `content_access_grants` (or ownership). Its grant level is authoritative for the named reader.
- **Space-shared disclosure upgrades** — `space_shared` rows are readable to eligible members at their base level, and optional active grants can raise a named member from `summary` to `full`; grants never narrow the base level.
- **Restricted / highly restricted** — sensitivity remains separate from visibility. `highly_restricted` requires `private` visibility and is owner-only, except for an active Space owner/admin when that Space was created with immutable `oversight_mode=full`. `none`, `summary`, and `content` oversight modes, and all explicit grants, remain denied.
- **Summary access** — `access_level=summary` lets an authorized non-owner see metadata while withholding full `content`.

## Field semantics

| Field | Role |
|-------|------|
| `owner_user_id` | Human who controls personal Memory and receives owner ACL. |
| `subject_user_id` | Who or what the memory is about. Never inferred from `owner_user_id`. |
| `scope_type` | Memory placement: exactly `user`, `project`, or `agent`. Database CHECKs require an `agent`-scope row to be private, Project-free, subject-free, owned by an Agent and human, and limited to `note`, `decision`, `lesson`, or `persona`. |
| `project_id` | Required for `scope_type=project`; null for `scope_type=user`. |
| `agent_id` | Producing Agent provenance in the `user` and `project` scopes, never a read-attribution or authorization axis there; the ownership key in `scope_type=agent`. |
| `memory_type` | Public memory category used by APIs, digests, and UI grouping. |
| `memory_layer` | Layer in the memory hierarchy (`semantic` or `episodic` in the current baseline). |
| `visibility` | Who may read (`private`, `space_shared`, `selected_users`). |
| `access_level` | Maximum disclosure for authorized non-owners (`full`, `summary`). |
| `sensitivity_level` | How cautiously the row may be used (`normal`, `sensitive`, `restricted`, `highly_restricted`). |
| `created_from_proposal_id` | Canonical accepted-proposal FK for active memory creation. |

## Agents and context

Agents must **not** load all memories in a Space. Runtime Context requires
`space_id` and `user_id`, acquires through the canonical Memory read predicate
and sensitivity gates, redacts summary-only access for non-owners, and writes
the required cross-person privacy audit before content enters a Delivery. Owner
reads do not produce privacy-audit rows.

Canonical explicit cross-person reads (GET /memory/{id}, search hits) also
append `content_access_logs` rows.

Space oversight is read-only and is resolved inside that same predicate. It may
therefore contribute an eligible member's otherwise-private memory to that
owner/admin's own run context, subject to Project Folder/project and sensitivity
gates. It never puts `highly_restricted` memory into shared context blends,
digests, public summaries, or maintenance outputs.

## Writes and proposals

An Agent writes memory within bounds and is read afterwards
([ADR 0003](../decisions/0003-memory-proposal-flow.md)). `memory.remember`
and `memory.revise` apply directly when the entry stays `private`,
`normal`-sensitivity and about the person in the turn, and when a revision
replaces something the Agent itself wrote. Each write is a new version with
`created_by = agent:<id>`, `approved_by = null`,
`created_from_proposal_id = null`, and provenance carrying the run, session
and the rationale the Agent gave. The entry is user-scoped and carries no
Project (`ck_memory_entries_scope_placement`); what ties it to the work is
the Project work event.

Anything that changes reach — a wider `visibility`, a sensitivity above
normal, another person as subject, or replacing what a person or another
Agent wrote — becomes
a `memory_create`/`memory_update` proposal instead of an error, so the write
is recorded and only the decision waits. An Agent version whose
`memory_policy_json.requires_proposal` is true writes only by proposal; that
flag is enforced in `memoryDirectWriteExecutors.ts`. When one person's
writing passes `SERVER_MEMORY_DIRECT_WRITES_PER_SESSION` (default 50) —
counting active entries plus pending memory proposals, so ordinary revision
does not walk toward it — their memory writing is paused and raises one
`uncertain` attention item. A fault to look at, never a queue to approve, and
archiving what was written is the reset.

The boundary it counts within is the session, or the Run where there is no
session: a conversation outside a Room has none, and a surface with no
counter at all is the one thing the breaker must not leave behind. The
attention item keys the same way — `/memory?session=<id>` for a session,
`/memory?run=<id>` for a single turn — and a session-scoped one is raised in
every Project that session ran in, while a Run-scoped one belongs to that
Run's Project. Per person rather than per session, because a Room
conversation is one session shared by its members and only the owner of an
entry can archive it.

A person proposes content edits even as owner. Direct owner archive, restore
and revert change status on existing versions. `setOwnStatus` archives an
active entry unless it is an Agent persona. It can reactivate an `archived`
or `superseded` version only when the chain has no active head. Approved
archive proposals follow a separate `applyArchive` path.

`DELETE /memory/:id` returns 200 with `space_id`, `id` and `outcome` in
`data`. For `archived`, `id` names the owner's archived entry. For `proposed`,
it names the archive proposal for another person's or an ownerless active
entry. Repeating that request reuses the caller's pending proposal for the
same entry. A visible inactive target or a direct owner request to archive
an Agent persona returns 409.

The Memory page filters Agent writes and shows version history. For direct
writes in a Project, Updates may offer `archive_memory` on active
`memory.remembered` or `memory.revised` entries. A first persona produces
`memory.remembered`, but that undo calls the same owner archive operation
and is refused. With no predecessor, the first persona cannot be reverted.

A direct persona revision in a Project produces `agent.persona_revised`.
Its `restore_memory` action checks the recorded predecessor ID. Owners can
also request a revert through `POST /memory/:id/revert` outside a Project.
Both use `revertToPreviousVersion` to archive the active head and restore its
immediate predecessor atomically. If the owner cannot restore that version,
the archive does not commit.

Who may read an entry is part of its version. The owner changes it through
the content-access API, and the Memory applier
(`applyOwnerAccessChange`) writes a new version with the same content, trust
and copied provenance under the new visibility, access level and grants,
superseding the old one — no proposal, because the owner deciding who reads
their own entry needs no second approver (ADR 0003 §3). Nobody else may: a
Space owner or admin who can see the entry is refused. Placement still holds
— a personal entry is private or shared with named people, never Space-wide;
Space-wide is Project Memory, reached by promotion — and an Agent's own entry
stays private.

Grants belong to the active head. A new version takes over the grants of the
one it replaces, or the set an accepted change names, and the replaced
version keeps none; restoring a superseded version takes them back from the
version that replaced it. Every accepted create or update, and the owner's
access change, re-checks the audience when it is applied: widening a person's
entry is its owner's decision alone — including moving it into a Project or
handing it to another owner, which widens it to that Project's readers or to
the new owner; only an entry that already is Project Memory widens under
Project authority — and every reader a change adds must
already be able to read what the entry was derived from (`activity`,
`artifact`, Source and evidence, other Memory — a Run is governed by its
context taint instead), or the apply fails with `memory_source_audience` and
the owner shares the source first (`memory/memoryAudience.ts`). An accepted
update that would leave the entry exactly as it is writes no version.

Post-session reflection, Activity-to-Memory pipelines, consolidation,
maintenance packets and external source imports still require proposal approval.
A person can [manually import a user Memory snapshot](../modules/memory.md#ownership-and-invariants)
published to their Space without a proposal. The applier preserves source
trust in the importer's private, normal-sensitivity copy.

Proposal payloads
carry `owner_user_id`, `subject_user_id`, `visibility`, `access_level`, and
`sensitivity_level`; acceptance must not conflate approving user, owner, and subject.

Creation context resolves placement before proposal creation. Personal context
creates owner-private `user` Memory; Project context creates `project` Memory
bound to that Project. Run taint takes precedence: learning derived from private
input is forced to the instructing user's personal layer even when the Run has a
Project or shared Agent context. Capability learning belongs in
`evolvable_assets`, not `memory_entries`.

What an Agent learns about **itself** is placed by `memory_type` rather than by
creation context: `note`, `decision` and `lesson` are the Agent's own notes and
carry `origin_room_id`, `persona` is the one entry per Agent that is delivered
everywhere. Composite foreign keys require both the owning Agent and an origin
Room, when present, to belong to the Memory row's Space. An `agent`-scope note is returned to its Agent only where
everyone who may read the current Room's conversations may also read the origin
Room's, asked of the Room read gate (`roomConversationReadAccessSql`) rather than
the roster. The test is computed at dispatch by `memory/agentMemoryDelivery.ts`,
which is the only path that returns them at all, since the scope is excluded from the person-facing
retrieval index. Widening one is promotion to Project Memory through the
proposal path; the entry itself never widens. What renders the result into a
prompt is the dispatch path: `agentGroups/agentIdentityPrompt.ts`. The scope is
also outside Space oversight — a note's audience is whoever may read the origin
Room's conversations, and oversight is not it.

## Implementation map

- Central rule: `server/src/modules/access/contentAccess*.ts`; Memory sensitivity
  and redaction are additional gates in Memory repositories.
- Serialization / redaction: `server/src/modules/memory/repository.ts` — memory row to API output helpers; `versions()` returns the chain with each version's provenance.
- Direct Agent writes: `server/src/modules/memory/memoryApplyRepository.ts` (`applyDirect`, `setOwnStatus`, `MemoryReachError`) and `server/src/modules/memory/memoryDirectWriteExecutors.ts`.
- Owner access changes and accept-time audience: `memoryApplyRepository.ts`
  (`applyOwnerAccessChange`), `server/src/modules/memory/memoryAccessChange.ts`
  (the content-access entry point) and `server/src/modules/memory/memoryAudience.ts`
  (grants that follow the head, audience, source readability).
- Paused-session attention: `server/src/modules/memory/projectIntegration.ts`;
  Project-free persona-change pointer: `server/src/modules/activity/notificationPointers.ts`.
- Persistence of cross-person reads uses `content_access_logs` through
  `server/src/modules/contentAccess/audit.ts`. By default, only the resource
  owner may query its audit log. Like `GET /memory/:id`, the history endpoint
  `GET /memory/:id/versions` records explicit reads. It passes each returned
  Memory version and each Run disclosed in the returned provenance to the
  shared audit service, which logs eligible cross-person reads. The Memory
  list does not log reads for its returned rows.


## Non-goals

Provider credentials, Project Folder filesystem posture, and system administration
are not content visibility grants.
