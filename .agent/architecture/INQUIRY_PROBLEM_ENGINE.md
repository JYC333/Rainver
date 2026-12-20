# Inquiry problem engine

Current Inquiry method/round implementation, constrained by [ADR 0027](../decisions/0027-problem-engine-research-separation.md).
[Research](PROJECT_RESEARCH_CALLS.md), Task associations and the project-local
workspace are implemented; [upgrade/recovery](PROBLEM_ENGINE_UPGRADE.md) has an
isolated real-PG procedure. [Cross-domain acceptance](PROBLEM_ENGINE_ACCEPTANCE.md)
records evidence and limits separately. The P1 contract is a design archive.


The Inquiry workspace refreshes its active projection quietly. A pending poll
can be retried after three intervals and is canceled after six intervals or
when polling stops. An earlier result cannot replace an already displayed
newer result. Explicit refreshes invalidate earlier reads, and switching
workspace or session invalidates in-flight results. A failed quiet read leaves the current projection in place;
a refused read clears it as soon as either request returns the refusal.
In Linked Tasks, only the latest association-list request can update the
list or its read error, including after a Task is created or linked. The existing
Task picker loads one page at a time and discards reads superseded by a reset.
The workspace uses its default association reason and keeps result-reference
reasons with the result being viewed.

## Authority and storage

Inquiry Thread remains the root; no new problem aggregate, scheduler or Round
execution lifecycle exists. `problem_solving.v1` records Frame / Plan / Act /
Verify / Conclude as method classification, separately from work kind and
Step slot/status. `inquiry_thread_steps` stores method, work, round and explicit
select/skip/return facts. Its existing partial unique index still enforces one
open primary Step. A global `fact_order` provides insertion order and the
history pagination cursor.
Current Step facts accept only `problem_solving.v1`; offline cutover rules are
owned by [ADR 0027](../decisions/0027-problem-engine-research-separation.md)
decision 6.

`inquiry_round_closeouts` is an immutable boundary/summary fact. Thread/round
number and non-null Iteration references are unique. `inquiry_problem_commands`
is a scoped idempotency receipt, unique by Space/key; it is not execution state.
Commands lock the active Project and Thread, check both definition version and
`problem_revision`, and compare replay payloads under a scoped advisory lock.
Keys are namespaced by trusted Run identity (or instructing user for HTTP),
not model-supplied prefixes. Identical retry retains its outcome and re-reads
authorized projection data; another payload or a stale version returns 409. Work and cognitive changes invalidate the revision.

`problemFacts.ts` owns transactional fact writes; `problemEngineService.ts`
owns versioned work/unchanged close-out commands and coherent read projection;
`roundUndo.ts` owns close-out compensation. The cognitive command remains in
`iterationService.ts`. No new writer bypasses the canonical work-event writer.
Reuse: existing transaction/ACL helpers, Step storage, actor/event writer and
shared PG fixtures; Zod/Drizzle already supply contract/schema tooling. Domain
semantics require no external state-machine or scheduling dependency.

## API and Agent tools

Under `/api/v1/projects/:projectId/inquiry/threads/:threadId`:

| Entry | Contract |
| --- | --- |
| GET `/problem` | Coherent repeatable-read version/current-round snapshot plus bounded history: default 50, maximum 100 rows per collection, independent Step/close-out cursors |
| POST `/problem/work` | `ProblemWorkRequestSchema`: expected versions, key, stage/work, reason; optional explicit skip/return and separate input/output references |
| POST `/problem/close-round` | `ProblemCloseRoundRequestSchema`: unchanged judgment, summary/inputs, optional historical next intent and explicit next primary |
| POST `/iterations` | Cognitive change with `round_intent`; all requests require versions/key and explicit round intent |

The HTTP problem read and `inquiry.read_problem` share the same stage
projection. Step history and all three stage indicators use
`contextReadableSql`. An empty `context_refs` array passes. For a nonempty
array, each entry's nested `ref` must resolve to a target within the allowed
Space and Project scope that the viewer can read in full. A missing nested
`ref` fails the check via `COALESCE`. `closeRoundFact` in `problemFacts.ts`
writes bare input references into the `close_round` Step's `context_refs`, so
a Step with any such inputs is excluded from Step history and the indicators
even if the viewer can read every input target.

Among the Steps that pass this filter, `worked` requires a current-round
Step with work kind `record_work`, `assess_result`, `reference_result`,
`link_task`, or `close_round`. `has_outputs` checks for a current-round Step
with a `context_refs` entry whose role is `output`. `running` reflects
in-progress background Steps from any round, including work that remains
active after a close-out. Step and close-out history are paged independently,
and the history limits and cursors do not narrow these indicators.

Close-out history reads the separate `inquiry_round_closeouts` records and
checks each bare reference directly in `input_refs`. If any input fails the
read check, the close-out row remains in history with `content_withheld`
set, null `summary` and `next_focus`, and an empty `input_refs` array.

`inquiry.list_threads` uses a compact SQL page (default 25, max 100), ordered by
Thread ID with explicit next_cursor; it returns no Step/close-out bodies and
does not run one projection per Thread. Titles over 500 characters carry a
truncation flag. `inquiry.read_problem` is the separately granted bounded full
read. Summary-only Threads expose no problem body. `inquiry.record_work`
and `inquiry.close_round` use the existing Dispatcher, explicit grants and
origin-gated policy actions `inquiry.work.record` / `inquiry.round.close`.
`inquiry.record_conclusion` accepts explicit modern position-only/close-round
intent; unchanged modern conclusions dispatch to the close-out command.
Unattended origins retain approval. No tool selection grants itself authority. Both actions preserve expected-version
checks and replay receipts. The permission snapshot must explicitly grant them;
a Run with only older Inquiry grants receives `system_action_not_granted`.

The open primary Step alone defines current next work. There are no old
next_focus columns, Advice producer/adoption tool or parallel focus workspace.
Use record_work for explicit method/work selection, skip/return or references.
Research background work starts only with an admitted Operation/Step binding;
selection or an unexecuted next intent never manufactures running work.

## Cognitive writes, close-out and history

Modern HTTP/Agent cognitive requests explicitly choose `position_only` or
`close_round`. Candidate acceptance and cognitive undo force position-only,
ignore injected next-step/close-out intent, and leave existing Steps open.
Protected cognitive fields still require a substantive Iteration. Unchanged
close-out creates no Iteration; changed-position close-out links exactly one
Iteration in the same transaction. Background work keeps its original round.
The next round does not inherit prior output ticks. Skip/return facts do not
pretend skipped work completed, and outputs never mean verification passed.

Cognitive updates always require problem_solving.v1, expected version/revision,
a scoped idempotency key and position_only or close_round. Candidate acceptance
and Updates undo use the same command with trusted current tokens and explicit
position_only intent. No old Iteration adapter remains. Existing cognitive
history remains immutable; offline boundaries are archived/converted once.

## Updates and compensation

`thread.work_recorded`, `thread.round_closed` and
`thread.round_closeout_reverted` are registered Inquiry events, visible through
Updates only with full Thread content and inherited Run permissions. A changed
close-out also keeps the cognitive `thread.concluded` event, linked by Iteration;
round counts come only from close-outs, not the count of Updates rows. The
cognitive event has its independent undo. Updates displays one close-out entry
with both audit events as members and their separate undo actions; filtering
happens before cursor pagination, so the cognitive row is not shown twice.

Updates undo calls Inquiry's close-out compensation in its existing transaction
(boundary documented under B33). It appends an event with server-owned
`undo_of_event_id`; no historical row or round number is deleted or rewritten.
Only the latest close-out at the current revision, with no later work or active
background dependency, may be compensated. A next primary opened by the close-out
itself (`start_next_primary`) is part of the compensated command: it ends as
`closeout_reverted`. Prior attention, with its input references, is recorded as
a new primary Step, never a reopened historical Step or a restarted operation. Later
dependencies return 409. Cognitive undo similarly rejects a superseded position
and writes only a compensating Iteration in the current round.

## Verification

Focused real-PG coverage lives in `server/test/inquiryProblemEngineDb.test.ts`,
`inquiryProblemReadModelDb.test.ts`, and the existing Thread/Signal/
DirectWrites/ReadPlane suites. Protocol parsing is covered by
`packages/protocol/test/problemEngine.test.ts`. Schema, registered actions,
policy, Updates and Research consumers are checked separately. The migration
chain itself is covered by `baselineSchema.test.ts`.

## Current consumers and references

HTTP and Agent summaries expose the actual open primary and persisted round
boundary. Full histories page independently; no client infers round from an
Iteration count. Typed references validate kind, Space/Project and full source
content permission before writes and reads. Inputs, output facts and acceptance
are distinct; private body/title content is withheld rather than cached in a
readable parent. Query history is bounded.

One-time cutover and backup/restore are documented in
[the cutover guide](PROBLEM_ENGINE_UPGRADE.md). Old page links can be routing
aliases; this does not restore old data codecs, writers or Loop DTOs.

## Task association and result references (P4)

`InquiryTaskAssociationService` composes the canonical Task repository,
`linkTaskEntities`, existing problem receipts/locks and work-event writer. No
parallel relationship lifecycle or execution container exists. Reuse / Dependency
Check: existing domain mechanisms and Zod suffice; no external dependency is
needed for a domain permission/transaction contract.

Under `/projects/:projectId/inquiry/threads/:threadId/tasks`:

- POST creates and links (`task`) or links an existing `task_id`, with exactly
  one endpoint choice, role, reason and scoped idempotency key. Task creation,
  all requested links, events and receipt commit or roll back together.
- GET returns actual Task status/roles, 50 rows per id-keyset page with optional
  `after_task_id`; `/tasks/:taskId/inquiry-threads` reads the other direction
  using `after_thread_id`. Both return `next_cursor`, omit unreadable endpoints
  and never copy visibility, ownership or method stages onto Tasks.
- GET `/:taskId/result` returns actual status, a Task Work pointer and up to 50
  full-authorized Artifact pointers (explicit truncation). No report text or
  summary is copied. Legacy projectless artifacts qualify only through a
  same-Project, full-readable TaskArtifact association; Artifact/Run gates remain.
- POST `/:taskId/reference-result` takes the versioned problem-work command with
  `reference_result` intent and adds the linked Task input reference. Explicit
  output Artifacts must belong to this Task. All references are revalidated;
  the 20-input budget includes the Task pointer. This is evidence collection,
  never cognition acceptance or a close-out.

New Agent actions `inquiry.link_task`, `inquiry.list_tasks` and
`inquiry.reference_task_result` require explicit Run grants. Writes reuse
`inquiry.work.record` policy and its unattended-origin approval boundary; reads
reuse `inquiry.problem.read`. Their Agent inputs take no idempotency key: the
receipt uses the dispatcher call id and Run attempt (call ids restart on a
Supervisor retry) in a `call` namespace that model-supplied keys cannot reach.
The actor/Run source is recorded on the canonical events. Only server callers
set a Task's Run origin: HTTP Task creation ignores a body `source_run_id`, so a
request cannot attribute its Task, link events or creation ceiling to another
Run. Tasks created through a link keep their `required_outputs`. Task creation
through ordinary/batch commands retains the normal per-turn ceiling or explicit
bounded-list exception.

Tasks finishing does not close the problem; closing a round does not change any
linked Task. Failed Runs settle only the Task through existing finalization
rules. Generic foreground Steps remain the only next-work authority; a long-lived
Task link does not open a primary Step or force the five-stage method.

Association writes, Task updates, review/completion and planning admission use
Project authority locks before Task row locks, then re-read Task state/scope.
A scope change during admission returns a conflict rather than admitting a Run
in the stale Project. A Task with existing Inquiry links cannot move to another
Project (or lose its Project), preserving the endpoint contract; unlinked Tasks
retain normal Project moves. No relation is silently removed on a move.

The P4 shared association fact writer lives in `taskLinkFacts.ts` (a leaf with
no Task repository/service import). `linkTaskEntities` routes every Thread edge
through it, including repository and single/batch Task creation/update. Only
active lifecycle accepts writes; all new edges have one revision advance and
both canonical events. Read access to older nonactive associations is retained.
Verified Run creation is shared like ordinary Room `task.create`; human defaults
and existing Task visibility are unchanged. See [Project Work](PROJECT_WORK.md)
for blocker, terminal-state, dispatch-event and visibility rules.

## Project-local workspace (P5)

`/projects/:projectId/inquiry` is presented as Problems / 问题推进. The list is
keyset-paged (50), searchable, and includes active/history filters. Its compact
judgment excerpt requires full Thread access; summary readers receive no
cognitive body. Definition/detail and the problem projection retain their own
content gates. `can_write` is advisory presentation metadata; mutations still
recheck Project/Thread authority and lifecycle transactionally.

The five stage buttons only change URL navigation. Explicit work selection,
skip (including the skipped stage), return, evidence reference and round
closeout use existing versioned commands. The open primary is current focus;
worked/output/running indicators come from server facts independently. Changed
judgment uses cognitive Iteration with `round_intent=close_round`; unchanged
judgment uses only closeout. Neither completes a Task or Research call.
History pages closeouts and work independently; cognitive Iterations remain a
separate history.

A nullable `scope_boundary` is part of the Thread definition, introduced by
Drizzle migration `0009_problem_engine`. Only a semantic Definition revision changes it, using
the existing Project/Thread locks, version increment and immutable revision
snapshot. Older snapshots are preserved. It is not a cognitive judgment patch.
Question resolution criteria and hypothesis falsification criteria use the same
existing Definition route. FINER remains an optional question assessment link.

The Task section uses P4 create-and-link, existing-link, paged reads and explicit
result references. It shows canonical Task status and opens the Project Task
surface with the existing problem backlink; it has no Task method stage.
The Research section uses bound P3 calls/results and explicit applicability
assessment into Verify. Read-only/closed Threads retain readable history;
backend gates remain authoritative for stale clients.

One-time offline cutover and static archives are documented in [the upgrade guide](PROBLEM_ENGINE_UPGRADE.md).


## Core human Note-to-Question entry

`note.raise_as_question` and the retained from-note POST URL share a strict
core command contract and explicit transport key. Current Project writer, active
Project fence and readable Note are revalidated before the existing composition
of createThread and linkNote. Thread root/state, initial revision, domain-change
outbox, canonical Project work event, reference edge, mandatory audit and receipt
share one transaction. The source Note is not rewritten; its grant can allow
this explicit human derivation without granting Note mutation. Human-only
manual-origin admission uses inquiry.thread.create. Agent create_thread retains
its independent origin/grant semantics and remains unmigrated. Wiki promotion
and plain Note navigational links keep their separate policy/approval boundary.


The ordinary human `inquiry.thread.create` command now uses the same core
creation registration group and canonical domain writer as the selection
entry. Its existing POST Threads URL is retained as an adapter; the browser
helper supplies one explicit transport key and rereads the authorized Thread.
Its strict schema requires the original kind and statement, preserves typed
state/parent fields and retains independent producer uniqueness. It is distinct
from `inquiry.create_thread`, the Agent-only origin/grant-bound legacy tool:
no human/Agent authority is inferred across these entries.

On a selected Inquiry thread, **Copy link for Notes** copies the Project
workspace's thread link. **Citing notes** returns active, readable Notes
that use that link in a saved paragraph. The return link highlights that
paragraph. See the [Notes guide](../modules/knowledge-base.md).

## Human workspace operation adapters and retained Agent commands

The 21 mutating Project-local Inquiry URLs now register formal adapters to
Operation Core, with strict command DTOs and mandatory `Idempotency-Key` headers.
`operationRoutes.ts` owns the exact method/path list; `operations.ts` composes
existing Thread, Iteration, Signal, problem and Task association writers through
the core-owned transaction port. Commands return strict metadata receipts, never
stored judgment, Note, Signal, Candidate or Source bodies. Typed browser helpers
submit one event key without write retries and reread the current problem,
review packet or exact Delta Brief in the receipt's Space when content is needed.
The exact `GET /inquiry/delta-briefs/:briefId` applies the existing per-viewer Brief
projection and does not count as a migrated write.

Admission discovers parent scope without locking, reserves the operation key,
then locks sorted Project authorities and referenced roots, Source parents,
subscriptions, grants and domain rows before revalidation. Private/unreadable
Candidates remain filtered out of review-packet and Delta Brief collection;
they do not block processing of visible Candidates. Personal focus retains its
existing reader permission, including readable archived Project history. Other
writes require live active-Project writer authority. Ownership reassignment and
unlink cleanup retain their existing domain semantics. Known validation sites
raise typed Inquiry errors; unexpected helper errors roll back without reflected
private messages or cached request outcomes.

The existing Agent ids `inquiry.record_work`, `inquiry.close_round`,
`inquiry.record_conclusion`, `inquiry.link_task` and
`inquiry.reference_task_result` also execute through the core. Their old executor
registrations are removed. Existing immutable Run grants, live Run/person/Project
identity, policy action, effective trigger origin and Agent/Run work-event
provenance remain authoritative; no new human or Agent surfaces are granted.
Unchanged Agent conclusions still call only round close-out; cognitive changes
still create exactly one Iteration. Missing unattended approval mappings remain
failclosed and do not create a Proposal or perform the write.

Agent request scopes include the live Run and attempt. Task association/result
commands derive their trusted domain call identity from the core's immutable
host-authored invocation context and attempt, never a model field. Existing
versioned problem/domain receipts remain separate history and retain their
producer keys. The original five-Task creation ceiling remains an explicit,
nonretryable 429 with safe limit metadata; it does not become an internal error.
Task repository/service transaction ports accept `Queryable` so nested creation
joins the same transaction; independent live quota IO still requires its original
connectable Pool. Inquiry Thread creation and its separate Agent fan-out contract
remain owned by the earlier creation family, outside this 21-URL inventory.

Reuse / Dependency Check: existing OperationExecutor, branded transaction port,
Project/content ACL predicates, domain writers, canonical work events and shared
real PostgreSQL fixtures are reused. Existing Zod Task/problem contracts are
shared from `taskCreateInput.ts` and `problemEngine.ts`; no new dependency,
approval implementation or execution/retry engine is introduced.

Focused evidence is `server/test/inquiryOperationDb.test.ts`, the existing
Thread/Signal/ProblemEngine/TaskAssociations/DirectWrites suites,
`packages/protocol/test/inquiryOperations.test.ts` and
`apps/web/src/__tests__/inquiry-operation-api.test.ts`. Project workspace
component coverage remains in `ProblemWorkspace.test.tsx`; this migration changes
API adapters, not presentation or visual acceptance.
