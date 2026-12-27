# Project Work

[ADR 0027](../decisions/0027-problem-engine-research-separation.md) govern the
implemented separation: Inquiry owns problem method/rounds, Research owns
execution calls, and Tasks use only Board status. The [problem workspace](INQUIRY_PROBLEM_ENGINE.md#project-local-workspace-p5)
uses the same canonical associations/status and preserves independent Tasks.

Current state of how a Project advances: the work event stream, Board status, and Run settlement. Owned by `server/src/modules/projectWork/`.

It sits between `tasks` (the editable work commitment) and `runs` (one attempt
at it) and owns neither. See [`TASK_BOARD_MODEL.md`](TASK_BOARD_MODEL.md) for
the Task/Board domain and [`EXECUTION_MODEL.md`](EXECUTION_MODEL.md) for Run,
Attempt and Supervisor.

## 1. One Task status

`tasks.status` is the Task's only active progress state, shared by the Board,
Task Detail and Agent tools: `inbox · ready · in_progress · waiting_for_review ·
blocked · done · cancelled`. `waiting_for_review` means a person must decide;
`blocked` means an external blocker. Run execution and completion evidence
remain separate facts rather than another user-managed Task progression. Project
Board columns may customize names and ordering and share a lifecycle status;
see [Task board model](TASK_BOARD_MODEL.md#project-local-columns-and-card-actions).

## 2. Retired inner Task Loop

Tasks previously tracked `frame → plan → act → verify → conclude` independently
of Board placement. It distinguished working method from queue position, but
allowed an Agent to change the method while leaving the requested Board move
undone. Tasks now have one progress state.

The old Task Loop table, fold reader, DTO fields, stage HTTP handler and
special tool retirement response are removed under
[ADR 0027](../decisions/0027-problem-engine-research-separation.md) decision 5. Unknown old commands
receive the ordinary unknown-route/ungranted-tool refusal, never a status map.
Only canonical Task Board status changes advancement. Run settlement records
its actual status/outcome, never a method stage.

The authorized final offline retirement exports old Loop snapshots and stage
events to private operator recovery files, then removes the dedicated archive
table and imported stage rows. No old-model schema/event/display is registered
in the application. Paged normal Task history retains canonical Run/reference
content gates; normal reports, compensation and responsibility events remain.

Run settlement discovers the linked Tasks' Projects, locks their rows in ID
order with `FOR KEY SHARE` for the event foreign key, then locks the Task rows
in ID order. This follows the Project-to-Task order used by Run admission and
allows in-flight Runs to settle on archived Projects. If a Task changed Projects
during discovery, finalization retries with the new scope. A separate statement
reads the latest Run and its eligibility after the locks, so it sees Run links
committed while settlement was waiting.

## 3. The event stream is the authority

`project_work_events` is append-only and Project-scoped during normal operation.
The canonical Task columns and their normative events change atomically.
Explicit offline retirement of old-model records is a separate authorized
maintenance action, with private export and verified recovery material.

`run_events` is deliberately not extended for this: it is Run-scoped harness
evidence with a Run's lifetime, and Project advancement outlives every Run that
produced it.

Envelope: `event_kind · subject_type/subject_id · actor_id · occurred_at ·
seq · correlation_id · causation_id · idempotency_key · data_json`.

`seq` is the stream's insert sequence and the only ordering tie-break. One
advancement chain writes several events in one transaction, so they share a
millisecond. Do not order `(occurred_at, id)`. A random v4 UUID would make
"the latest event" a coin flip for the board, the Task work view and the
Updates feed alike. Every reader orders `(occurred_at, seq)`.

- **Actor-neutral.** `actor_id` is an `actors` FK, which
  spans user, agent, system, automation, connector, integration, service and
  job. Do not restrict a handoff recipient to an Agent. The answer can be
  "wait for the supplier" or "wait for Tuesday".
- **Idempotent.** At-least-once delivery means settlement
  re-enters with the same facts; a partial unique index on
  `(space_id, idempotency_key)` is the dedupe, so a retry inserts
  optimistically and treats the conflict as success.
- **`event_kind` carries a format check only.** The closed set lives in
  `modules/projectWork/eventKinds.ts`, open for modules and plugins to register
  into, exactly as link types are. The format check is safe only while
  `assertWorkEventKind` asks the registry, and it is called from the one writer.

`eventWriter.ts` is the only place that writes the table. A test asserts no
second writer appears, and asserts it before any of the writer's own rules.
Do not hand-roll the insert beside it.

### Kinds

`task.created · task.content_changed · task.deleted · task.entity_linked · task.flow_changed ·
task.accepted · task.responsibility_changed · task.run_settled · task.merged ·
task.merge_blocked · task.reported ·
project.reported · thread.created · thread.archived · thread.reopened ·
thread.concluded · thread.work_recorded · thread.round_closed ·
thread.round_closeout_reverted · memory.remembered ·
memory.revised · memory.archived · agent.persona_revised ·
agent.persona_restored`

`task.merged` and `task.merge_blocked` record a done Task's
change on an execution host: on a Location's main branch, or stopped on
something a person has to see (`reason`: `waiting_local_changes`,
`conflict`, `verification_failed`, `failed`, with the files or failed checks).
`TaskMergeOutcomeSchema` in `packages/protocol/src/projectWork.ts` is the shared
outcome vocabulary used by the merge owner; `TaskMergeBlockedOutcomeSchema`
excludes `merged` for an open attention reason. The event's `outcome:hash`
deduplication key identifies repeated notices, not an additional reason code.
The service actor `task_merge` writes them (ADR 0016 §11;
[modules/hosts.md](../modules/hosts.md), "Merging a done Task").

The `thread.*` kinds are Inquiry advancement, subject `inquiry_thread`,
registered in `eventKinds.ts` with owner `inquiry` so the vocabulary is complete
whenever the registry is imported. A direct write is
visible here afterwards and reversible
([ADR 0017](../decisions/0017-authorization-by-cost-not-authorship.md) §4).
Each carries the statement,
`origin` (`agent`/`user`), the `run_id` when a Run did it, and a `batch_key`
(`<run id>:<kind>`) so one turn's writes of one kind fold into one row.
`thread.concluded` also carries the Iteration id and both positions, because
reverting a conclusion means recording the position it replaced.

The `memory.*` kinds are the same arrangement for what an Agent chose to
remember during Project work, subject `memory_entry`, registered in the
same file with owner `memory` ([ADR 0003](../decisions/0003-memory-proposal-flow.md) §3).
The entry itself is user-scoped and carries no Project — a user-scoped memory
may not, by `ck_memory_entries_scope_placement` — so this event is what ties
the write to the work it happened during. `memory.archived` is the reversal
and offers no undo of its own: restoring is done from the Memory page, where
the whole version chain is readable. The attribution, folding and undo
linkage of every direct write live in one place,
`projectWork/domainWorkEvents.ts`; `inquiry/threadWorkEvents.ts` fixes its
subject to a Thread and adds nothing else.

`task.reported` / `project.reported` are the **readable account** — what an
actor did and concluded, at Task close-out and as a periodic cross-Task
summary. An "Updates" surface is a filter over these rather than a second
table: a separate `project_updates` table would let the readable account and
the machine record disagree, with no way to resolve which was right.

## 4. Run settlement

`settlement.ts` decides what a finished Run means for its Task.

**Settleable** requires that every *execution* Run of the Task has stopped
advancing: `succeeded · degraded · failed · cancelled · waiting_for_review`.
`orphaned` is deliberately absent — crash recovery terminalises the orphaned
attempt and the Supervisor creates the next one, so settling on it would
settle mid-retry. `task_runs.role ∈ planning, review, merge` are not
execution (`merge`: a done Task's conflict-resolution Run, which settles
nothing about the Task): a
planning Run (*Ask Agent to plan*) does not advance the work. A successful
plan must not close its Task.

**Decided** additionally requires the latest Run to carry a `run_finalizations`
row, unless it is `cancelled`. Finalization is where the evaluation is bridged
into `task_evaluations` and where the Supervisor decides retry-or-hold; before
it, a succeeded Run has no evaluation and a failed Run may be about to retry.
A policy pause is also `waiting_for_review` but is not finalized and the same
attempt resumes after approval — it correctly does not settle. Cancellation is
a person's decision with nothing to evaluate.

**Trigger.** Settlement is registered as a run-finalization reconciler
(`projectWork/finalizationReconciler.ts`); the registry runs after the
evaluation bridge, the finalization row and the Supervisor decision, and it
is the only trigger: no repository calls settlement. Every terminal Run of a
Task is finalized — by the job that ran it (`agentRunHandler`), by the route
that cancelled it (`runs/routes.ts`, `jobs/routes.ts`), or, for what ended
another way (a queued Run whose job was cancelled or gave up, one recovery
cancelled, one a module ended by hand), by the jobs worker's sweep of
terminal Task Runs with no `run_finalizations` row for their latest physical
attempt (an earlier attempt's finalization cannot satisfy a retry)
(`reconcileUnfinalizedTaskRuns`, at start and every two minutes). A
cancelled Run's finalization has nothing to evaluate and settles at once.

The decision reads the **latest** execution Run, then:

| Run | Task |
|---|---|
| `succeeded` / `degraded`, evaluation recommends `accept`, declared outputs present | `done` + `task.accepted`, the Task's merge is enqueued |
| `succeeded` / `degraded`, anything else | `waiting_for_review` |
| `failed` · `cancelled` · `waiting_for_review` | `waiting_for_review` |
| `orphaned` | not settled |

Two Tasks are never touched by settlement. A `blocked` one: that is a
person's deliberate hold, never written by a Run and not erased by one. And a
`waiting_for_review` one **for the Run that was in flight when it was parked**
— an Agent that handed a decision back must not watch settlement close the
Task under it. The guard is causal rather than by status: a Run started
*after* the hold is the person's answer, and its result counts. Do not guard
by status. A retry from `waiting_for_review` would be discarded and the Task
would wait forever.

Failure and cancellation produce nothing to verify, so they do not move the
stage: claiming the work reached a phase it never reached would be a lie the
Board then displays. Where it goes next is a person's or an agent's decision.

The `task.run_settled` idempotency key carries the outcome reason: the same
Run can settle the same Task twice with different facts (held for a missing
output, then closed once it is attached). Do not key it without the outcome.
The second settlement would be swallowed, and the stream would not explain
the status change.

`task_evaluations` is load-bearing here. `RunFinalization` already projects
every run evaluation into one, with `recommendation ∈ accept / review / retry /
needs_evidence` and deterministic verification status. Settlement reads that
row. Do not leave the projection unread.

Required outputs: each artifact type in `tasks.required_outputs_json` is matched
case-insensitively against the `artifact_type` of the Task's `role = 'output'`
artifacts. An empty or absent declaration imposes no gate. Legacy explicit Run
checks in this field are consumed by Run verification. An explicit
`artifact_type` on such a check also remains a Task output requirement.

The declaration is deliberately narrow: `required_outputs_json` contains file
Artifact type labels, not a natural-language answer, report, check result, or
filename. A Task completed by a reply, an inspection, or a change to an
existing workspace file leaves the declaration absent and uses
`definition_of_done` plus `task.report` for its readable account. A workspace
edit or a `task.report` alone cannot satisfy a declared file output; a Run with
an output-delivery surface must declare and leave the file for collection.

## 5. Who is interrupted

One responsible party per Task, resolved as a chain read whole, in **one**
place (`responsibility.ts`) because four surfaces ask it — the attention
adapter ("interrupt whom"), the Board ("whose card"), `/me/tasks` and
`/tasks?assigned_to_me` ("what is mine"). Do not give any of them a narrower
chain: an Agent that claimed a Task is still the responsible party.

```
claimed_by_user → claimed_by_agent → assigned_user → assigned_agent
  → created_by_user → project owner
```

An Agent that claimed a Task is the responsible party even when a person is
assigned, because the person handed it over. The Project owner is the floor:
an Agent-created, unassigned Task has no person anywhere else in the chain and
would otherwise wait for review while interrupting nobody.

**The chain is status-aware, and this is the handback.** In
`waiting_for_review` and `blocked` — `PERSON_ONLY_TASK_STATUSES`, shared from
the protocol so the chain, the Board badge and the Board filter cannot drift —
it steps past the Agent to the person behind it. Those two states are *defined*
as needing a person. Do not stop at an Agent. The Task would have nobody to
interrupt and it would wait forever: no attention item, no Board `needs me`, and a
Overview that listed it as "In progress". There is no separate release step,
because review/blocked states have multiple producers, including explicit
`task.set_status` requests. Handback is a property of status, not a release
that each writer must remember. “Person-only” names the responsible party,
not an additional prohibition on an authorized Agent status write.

The claim is deliberately **not** cleared. Who did the work and who must now
decide are different questions, and overwriting the first to answer the second
loses the only record of which Agent to hand the work back to. While an Agent
holds a Task in any other status it interrupts nobody, which is the boundary
between *Agent Next* and *Needs You*.

The Delivery attention adapter surfaces `waiting_for_review`, `blocked` and
overdue Tasks, and a done Task's merge that stopped on something a person has
to see (`source_type: task_merge`; [modules/hosts.md](../modules/hosts.md),
"Merging a done Task"), **to the responsible person only**. Everyone else still sees the
Task and can take it over; they are simply not told to. Do not use a shared
inbox. It fails in both directions at once — everyone assumes someone
else has it, or two people start the same work.

## 6. Entry point and transaction boundary

`settleTasksForRun` (`projectWork/settlement.ts`) is the entry point, reached
only through the finalization reconciler. It opens its own transaction
because settling a Task writes work events and updates its Board status as well
as its flow status, and those are one transaction rather than three modules
agreeing afterwards. The runs and jobs repositories never call it: a
repository writes its own rows, and what a Run's end means for its Task is
decided above them.

The dispatch-refusal set (`blocked · done · cancelled`) is the only such set; a
person may run a `waiting_for_review` Task again. Re-running is one of the
decisions a review hold asks for. The one exception is a done Task's
merge, whose conflict-resolution Run (`task_runs.role = 'merge'`) is admitted
on a `done` Task ([modules/hosts.md](../modules/hosts.md), "Merging a done Task").

Every append-only surface that records who acted resolves its `actors` row
through `db/actorResolver.ts`. Two partial unique indexes (one person per
Space, one service name per Space) make its insert-on-conflict real; without
them two concurrent first writes for the same person would produce two actors.

## 7. Read models and the surfaces over them

`GET /projects/:projectId/board` and `GET /tasks/:taskId/work` are the two read
models (`boardReadModel.ts`). The client cannot answer their
questions from domain rows alone — which Board status a Task has, who is on the
hook, why it cannot close. Do not reconstruct those rules in the browser.
The Board reads completion inputs with each card. The Task work view computes
completion from the same evaluation and attached output types it returns.
Both filter Runs and outputs by the viewer’s read access. The manual close
gate reads those inputs independently at write time and uses the same
completion rule.

Card lanes are the Project's Board columns, each mapped to one flow status
([Task board model](TASK_BOARD_MODEL.md#project-local-columns-and-card-actions)).
Every card carries a `column_key` naming the lane it is drawn in; a status no
column maps lands in the Unassigned lane. `cancelled` is archived off the Board,
and `blocked` is an **overlay**: it keeps its own status and, unless a column
maps `blocked`, is drawn in an `in_progress` lane, because a status with no lane is a card that is counted and
then never drawn.

The Board endpoint returns all readable, non-archived cards. Filters and the
completed-card display limit narrow what is drawn. WIP uses the full column
count. An optimistic move adjusts column totals and the viewer's Needs me
count by the moved card's change in membership. The last read supplies its
responsible actor until a successful refresh reconciles the server's decision.

The overview does not read the Board. Two views of the same endpoint give it
glances of Tasks (`ProjectTaskGlance`): `view=pulse`, the six Tasks that move
most, and `view=ahead` (`getProjectTasksAhead`), every open Task due in the days
it shows and the reader's own in progress without a date there, no more of the
latter than the page can list. The days are the reader's: a due that is a date is
compared with `first_day` and `last_day`, a due with a time with `starts_at` and
`ends_at`, the moments those days begin and end where the reader is, over at most
31 days. The hundred due soonest are listed, in one day the reader's own first;
`more_ahead` says that more are due, and the page then points to the Board. An
attention item about a Task carries that Task's `due_date_only` and
`active_run_count` itself. All of them count Runs and name who is responsible
with the Board's own SQL; `projectTasksAheadDb.test.ts` compares them with it.

Person-facing writes:

- `PATCH /tasks/:taskId` records `task.flow_changed`, and `task.accepted` when
  the move closes the Task. A close whose declared requirements are unmet is
  refused with `completion_requirements_unmet`; supplying
  `override_completion.acknowledged` lets it through and records exactly what
  was skipped, so the record says the Task was closed early rather than that it
  met its bar. The gate reads the **stored** declaration, never one edited in
  the same request.
- The former stage-write endpoint is retired; use Task status changes instead.

- `POST /tasks` records `task.created`, in the same transaction as the insert.

Board and Pulse use Project change events and revalidate when the tab becomes
visible. The Inquiry Area uses quiet periodic reads with a bounded wait before
retrying a pending request. These reads keep the current view on screen.

### Updates

`GET /projects/:projectId/updates` (`updatesReadModel.ts`) is the third read
model: the same stream filtered to `task.reported`, `project.reported`,
`task.accepted` (a Task closing is an update; nothing writes a report for it,
so the acceptance is rendered as itself), `task.merged` and
`task.merge_blocked` (whether a done Task's change landed), the seven
`thread.*` kinds, the three
`memory.*` kinds, the two `agent.persona_*` kinds and `opportunity.matched`,
newest first. A persona revision is the one row that carries
`previous_summary` — what it replaced,
because deciding whether to put that back needs both sides in front of the
person, not one side and a link — and the one whose undo is `restore_memory`
rather than an archive. Task lifecycle kinds stay out — Board state is not a readable
account and has its own surface.

Returning from a Task to its Project updates history entry re-reads the pages
the reader had opened, following the current server cursors. The tab remembers
only the page count for that entry, Project, Space, user and session.

On the ordinary Updates page, a failed first-page read shows “Could not load
this Project's updates.” with **Try again** in place of the list. That button
requests only the first page, using the server default page size and no cursor.
“Nothing reported yet” is shown when the read succeeds with no items and no
older page; with an older page, it says that none of the most recent updates can
be shown to this reader. If an
append request fails, the page shows an error toast and keeps the displayed
entries. **Load more** becomes available again and retries the same cursor.

Replacing the first page invalidates pending history reads and their cursors.
Only one history request runs at a time for the current feed.
Reads and write feedback from a previous Project or session are discarded.
The composer preserves edits made while posting. Undo runs one at a time.

Each row names its `subject` (`task`, `inquiry_thread`, `memory_entry` or `activity` —
`project.reported`
carries none, since no read model joins `projects` and an unreachable third
member would be speculative) and, where the
advancement can be put back, an `undo` (`archive_thread`, `reopen_thread`,
`revert_iteration`, `revert_round_closeout`, `archive_memory`,
`restore_memory`) that `POST /projects/:projectId/updates/:eventId/undo`
dispatches to the owning domain command. Undo is an ordinary `manual`-origin
write: it goes through `transitionLifecycle`/`recordIteration`/`revertRoundCloseout` under their own
authority checks and locks, records its own event naming the one it reversed
(`data_json.undo_of_event_id`, set only by the undo path and never readable
from a request body), and the reversed row then reports `undone_by_event_id`
and offers no second undo. The whole load-guard-dispatch runs in one
transaction, so two concurrent undos cannot both revert the same conclusion.
Rows sharing a `batch_key` collapse into one update whose `members` keep their
own undo; the fold itself has none, and folding is a read concern only —
storage stays one row per event. It is a filter and not a table, because a separate
`project_updates` would let the readable account and the machine record drift
with no way afterwards to say which was right. An update whose subject Task the
reader cannot see contributes no row — the title is the part worth reading, so
dropping the row is the only honest option.

Scheduled PhD search matches use the existing `opportunity.matched` event and
its linked `activity` notice. The feed requires current Project read access
and shows the event only to the notice owner, with a matching internal-system
PhD batch alert in the same Space and Project. The event returns `undo: null`.
The shared operational-alert resolver supplies a `target_path` to the batch
when current plugin and batch access permit it. Updates offers the link only
when that path is present.

Its cursor carries **both** ordering columns (`occurred_at|seq`), because
neither alone is a key: a keyset predicate on time alone re-serves or skips
every row inside the same millisecond, and the row id is a v4 UUID with no time
component, so a predicate on it cuts the stream at a random point, returning
half of the page just read and making everything below the cut unreachable. A
cursor the endpoint did not issue is refused with 422 rather than silently
restarting, which would loop "load more" over page one forever.

The read finds events first and asks who may read them second, in one
`REPEATABLE READ` snapshot (`withReadSnapshot`): a permission taken away in
between never shows the event it covered. The rules are the shared generators',
asked of the events in hand, one statement per kind of thing that occurs among
them: the Runs they come from, each subject type, each kind of reference
(`readableReferences`, the list form of `referenceReadableSql`; also what
`assertProblemReferences` asks). In one statement
every rule for every kind was planned on each read, about 75–90 ms against less
than 1 ms of reading. Only a research call's output is asked the research-output
gate, which is most of an Artifact's rules. `projectUpdatesPagesDb.test.ts` holds
the pages to that one statement, kept under `test/support`.

A page is filled past events its reader may not see, in steps of growing size,
and stops after 2,000 of them. It then ends where it got to: `items` may be short
or empty while `next_cursor` goes on, so only a null cursor means the end.

The response carries `viewer_can_write`, because reading the account and adding
to it are different permissions: `GET` needs Project read, `POST
/projects/:projectId/updates` takes the Project lock and requires a writer. The
surface has to be told which it has, or a `viewer` gets a composer that always
refuses.

### What the person is looking at

A Room message may carry `focus_refs` — at most four, Task only. The Room is
already bound to one Project, so a `project` focus said nothing the turn did
not already carry. The server states it as one sentence inside the existing
`project_state_context` prompt block (`describeRoomFocus`), so `"is this one
done?"` resolves without the person restating which Task they mean. It is a
hint and never a filter: retrieval keeps its Project scope either way.

Two gates, because that sentence travels further than the person who caused it.
The sender must be able to read the Task (`contentReadSql`), and the Task must
be `space_shared` — the sentence is written into the prompt of a Run whose
output every active Room member can read, and the focus is derived from the
route rather than typed, so a `private` or `selected_users` Task would be
disclosed by navigation alone. The person can still ask about it in words,
which is a deliberate act. What was injected is recorded on the dispatched
message as `metadata_json.injected_focus_task_ids`, so "which Task entered
which turn" is a query rather than a search through prompt text.

## 8. What an Agent may do

Eight System Actions (`projectWork/taskActions.ts`,
`projectWork/artifactDeclarations.ts`, `projectWorkSystemActionExecutors.ts`),
plus the read-only `task.list` that feeds them Task ids and `task.create_batch`
([below](#explicitly-requested-task-batches)). The first seven are on
the Room conversation tool surface and on a dispatched Run's; `artifact.submit`
is on a dispatched Run's only, for the reason its own paragraph below gives:

| Action | Writes | Records |
|---|---|---|
| `task.create` | a Task (recording the Run as `tasks.source_run_id`, so its merge can be told in the conversation it came from), and its `task_entity_links` | `task.created` |
| `task.report` | nothing | `task.reported` |
| `task.delete` | soft deletion; status and execution evidence retained | `task.deleted` |
| `task.handoff` | the claim on a Task | `task.responsibility_changed` |
| `task.set_status` | Board status via canonical Task update (completion/review delegate to their existing actions) | `task.flow_changed` |
| `task.complete` | `status = done` (refused while a declared output is missing) | `task.flow_changed` + `task.reported` |
| `task.request_review` | `status = waiting_for_review` | `task.flow_changed` + `task.reported` |
| `artifact.submit` | a `run_artifact_declarations` row | `task.reported` |

Task creation and Inquiry linking share the entity binding and content guard
in `projectWork/taskLinks.ts`. Board status changes call the canonical Task
update through `projectWork/taskActions.ts`.

`artifact.submit` (`projectWork/artifactDeclarations.ts`) is what lets a Task
with declared required outputs close at all when an Agent did the work.
Settlement matches `required_outputs_json` against the `artifact_type` of the
Task's `role = 'output'` artifacts. A dispatched CLI Run's files arrive
without a type. The declaration names what a file is. Do not close from the
anonymous files alone. The file itself is collected afterwards, and a declaration
whose file never arrived is reported into the Task's stream rather than
dropped. It is granted on a paired and a built-in Host alike
(`SYSTEM_ACTIONS.md`): both collect the Run's output directory.

They are the smallest set that lets an Agent advance work at all: name a piece
of it, say what happened, give it to someone else, move it between Board statuses,
close it, stop to ask, and hand over what the Task asked for. Without them an Agent could describe a decomposition in a
reply but not create it — the gap between sounding like it advanced the work
and having advanced it.

**`task.request_review` is what makes "a person is involved only at the points
that are theirs" true rather than aspirational.** Without a deliberate way to
hand a decision back, the only signals a person gets are failures.

### Closing work done in a conversation

Work done inside a conversation has no execution Run, so section 4 never
settles its Task. `task.report outcome=done` states that the work is delivered;
it does not itself close the card. Two things do:

1. The Agent calls `task.complete` before its final reply. The shared prompt
   rule is `TASK_CLOSE_OUT_POLICY`, and the `task.report` result says what will
   happen next (`task_status`, `close_out`).
2. If it did not, `closeReportedTasks` (`runCloseOut.ts`) closes the Task when
   that turn's Run is finalized, through the same `completeTask` and the same
   `task.complete` policy action. It runs in the existing `project_work`
   finalization step, so earlier Runs are not finalized again and no historical
   card is closed in bulk.

The close needs all of these, each checked again at that moment under the Task
lock:

- The Run `succeeded`, is live and not delegated, comes from a person's direct
  turn or the coordinator's continuation of one, and was granted
  `task.complete`. The person, the Agent and the person's Project write
  authority are current.
- The Task's latest report is this turn's own `done`, or one from an earlier
  successful Run of the same coordinator that this Run continues. Nobody has
  moved, reassigned, edited or settled the Task since.
- The Task is `inbox`, `ready` or `in_progress`, with no execution Run,
  delegated worker or sub-task unfinished.

A successful Run alone, a progress report, a similar title, or a worker's own
report closes nothing. `waiting_for_review` and `blocked` stay for a person.

A missing declared output or a policy refusal is written once to the Task as a
`stuck` report that says why it stayed open. Every open Task whose latest report
is `done` is shown by `task.list` as `reported_done: true`. The completion cites
the report as its cause, so replaying the finalization writes nothing new.
Tests: `server/test/taskCloseOutDb.test.ts`.

### The origin gate

`task.create`, `task.delete`, `task.set_status`, and `task.complete` are `require_approval` when the Run's
`trigger_origin` is `autonomous` or `automation`
(`ruleUnattendedProjectWrite` in `decisionCore.ts`). The same action definition
serves both origins, because it is the same write — what differs is who wanted
it. A person saying "split this into three tasks" *is* the authorization for
the Tasks that follow; the identical call from an unattended wake-up is a
commitment made on the Project's behalf that nobody asked for. An unattended
Board move or Task close is likewise a claim about work that the person should
see.

The others are ungated at any origin. A report only records, a handoff can
only give work away, a review request can only stop work, and a declaration
only says what a file is — none can take ground. Do not gate them. An Agent
advancing work unattended still has to record what it had done.

The origin the rule reads is the **root** Run's: a delegated child carries
`delegation` whoever started the chain, so reading its own would let an
unattended root launder a gated write through a specialist. And the attended
set is an allowlist (`manual`) rather than a denylist, so a new origin is gated
until someone decides it should not be.

`require_approval` here is a **refusal**, not a prompt. Nothing produces an
unattended Project write. There is no Steward. The gate refuses.

Do not split the definition into a manual one and an autonomous one. That
would mean two schemas, two executors, and two places to forget one.

### Attribution

A Task an Agent creates is **owned** by the person who asked (it inherits their
access) but its `task.created` is **attributed to the Agent**. The timeline
records who did what, and a Task the Agent decomposed out of a request did not
appear because the person typed it. `task.created` is keyed on the Task, so a
second write cannot correct this afterwards — the attribution has to be right
the first time.

### Handoff recipients

A handoff target must already be able to see the Task's Project: a person who
is a Project member or its owner, or an Agent that is Space-wide or bound to
this Project. An Agent that could hand a Task to anyone in the Space would be a
way to disclose it. `to: null` releases the claim back to the assignment chain.

### Task visibility

`task.create` writes `visibility: "space_shared"`. It discards the narrowing a
Room Run carries (`selected_users` scoped to the Room's members). Do not
narrow the Task without `content_access_grants`. Narrowing without the grants
would leave the Task readable by its owner alone.

## 9. What this surface does not write

- There is no Agent writer of `project.reported`. `POST /projects/:projectId/updates`
  is the only producer, and it is a person's. Task close-out writes no
  `task.reported`. Updates renders the `task.accepted` event itself rather
  than inventing prose.
- `task.handoff` transfers one responsibility.

Seed changes reach existing Assistants at boot and on the daily
`managed_assistant_seed_reconcile` job. See
[`../modules/agents.md`](../modules/agents.md).

**Who may write.** Reading a Task is not licence to change it. `PATCH
/tasks/:taskId` (core `task.update`), `POST /tasks/:taskId/evaluations`
(core `task.evaluation.record`)
(the newest evaluation decides the close gate) and the six Task-addressed
Agent actions (`task.report`, `task.handoff`, `task.set_status`,
`task.complete`, `task.request_review`, `task.delete`) all require Project **writer** authority
(`assertProjectWriterForMutation`) on the Task's Project — and, for a move, on
the Project it is moving to. `PATCH` and a new evaluation also take the
archive fence (`lockActiveProjectForMutation`), so an archived Project's Task
cannot be closed (queuing a merge), moved, or re-judged; a Board `PATCH` takes
the same fence. A Project `viewer` can read every shared Task and
change none of them, through an Agent exactly as directly. The Board says so
(`viewer_can_write`) and offers a viewer no drag. `PATCH` also reads the row
under the transaction's lock, so two people closing the same Task at once
record one acceptance, not two. A viewer may still *talk* about a Task in the
Project's mainline Room; the Agent they talk to is bound by the same rule
(`modules/rooms.md`). A Task still bound to a
soft-deleted Project cannot be edited by anyone, because writer authority is
checked against a live Project.

**Lock order of an Agent's Task command.** An Agent's `task.create`,
`task.update`, the six Task-addressed actions, `board.configure` and
`task.move_to_column` act only in their Run's Project, and take that Project
`FOR UPDATE` with its audience in the registration's `lockBeforeActor`, which
the operation core runs for an Agent after the idempotency reservation and
before it pins the person and the Run (`lockAgentRunProjectBeforeActor`,
`projects/access.ts`); `authorize` then repeats the writer gate under it. After
the reservation, so a concurrent request with the same key is still refused as
`idempotency_in_progress` instead of queuing behind the Project. This
is the order of every Agent release of a Project-bound plugin result and of
the Gmail reads' releases (Project `FOR SHARE` → person → Run `FOR UPDATE`):
pinned first, a Task command held the Run `FOR SHARE` while it waited for the
Project such a release of the same Run held while it waited for the Run — a
deadlock. The lock refuses nothing (the hidden 404, a lost writer role or an
archived Project are still `resolve`'s and `authorize`'s answers); a person's
command holds no Run and keeps the core's order. `task.create_batch` already
takes the Project first and pins no Run. Regression:
`server/test/applicationsAgentToolsDb.test.ts`.

## Who a work surface answers to

Every Run-derived row a Project surface shows goes through the shared read
predicates in `modules/access/contentAccessSql.ts` — `runReadSql`,
`proposalReadSql`, `artifactReadSql`, and `runInheritedReadSql` for a row that
exists because of a Run. That is the Task's run/evaluation/artifact/proposal
lists, the Board card columns, the Task work view, the Project updates feed and
the undo path. A work event names its Run inside `data_json`, so that is what
the predicate reads. `appendProjectWorkEvent` takes a `runId` and stamps it
there. Do not leave each writer to remember the convention. An event with only
the correlation column stays ungated. Historical stage events remain in the timeline, but no visited-stage rail is read or rendered.

The close gate (`taskCompletionState`, `missingRequiredOutputs`) is computed in
the asking person's view, and the viewer is a required argument. The settlement
worker decides what actually happened to a Task on behalf of nobody and must see
every output; it says so by name (`missingRequiredOutputsForSettlement`) rather
than by omitting an argument.

Task dispatch refuses a `session_id` that names a Room conversation, so no
Room-scoped Run reaches `task_runs`.

## Explicitly requested Task batches

`task.create_batch` creates the user's requested list in the Run's own Project.
It is available alongside `task.create` on Project conversation surfaces and
uses the same `task.create` policy action, Project writer check, canonical Task
repository and work-event attribution. The executor additionally requires a
verified manual root; unattended Runs cannot use the batch exception.

Each call takes a request summary and 1–100 Tasks. Larger requested lists may
continue through more calls in the same turn without another user confirmation.
The ordinary five-Task turn ceiling remains on `task.create` and follow-ups;
it does not reject explicitly requested batch writes. Those Tasks still carry
`source_run_id` and count against any later ordinary creation or follow-up.

One batch is atomic. Under the existing Project and turn locks it matches
visible, non-deleted Tasks by trimmed, case-insensitive title and returns their
ids instead of duplicating them, including repeated items and retried batches.
It does not update existing Tasks or infer semantic duplicates with different
titles. Results distinguish created and existing counts. Timing and Artifact
requirements use the same input fields as single creation.

Reuse / Dependency Check: reuse the protocol Task input schema, canonical Task
repository, content-read predicate, Project aggregate lock, turn lock, effective
Run trigger and policy action. No new queue, package or parallel writer.

## Inquiry Task associations (P4)

[Inquiry problem engine](INQUIRY_PROBLEM_ENGINE.md) owns the association commands.
`task_entity_links` is the only relationship store, with its existing per-role
unique key and actor. The canonical link helper checks full access on both
endpoints and same Space/Project for Inquiry links. A new edge records
`task.entity_linked` through the work-event writer; retries create no duplicate
edge/event. Its reference-bearing event is hidden when the Thread is unreadable,
even if the Task is still visible. Agent links retain trusted originating Run
and actor. Task Work exposes an authorized Open question backlink.

Creation uses the canonical Task repository in the same transaction as links,
Inquiry event and scoped idempotency receipt. Existing Task IDs can serve many
Threads and each Thread can link many Tasks. Task results are explicit references
for later problem work, not an acceptance judgment or a round boundary. A Task
can run and finish without any Thread, Research or Plan. Existing completion,
review attention, responsibility, finalization, merge and retry rules remain the
Task/Run authorities. No Task status writes Inquiry cognition or close-outs.

### Task–problem association, visibility and status rules

Every Thread association entry — `task.create`, explicit batches (including
links added to an existing deduplicated Task), repository create/update `links`
and `inquiry.link_task` — dispatches through `linkTaskToProblem` inside the
canonical Task link transaction. It checks full access and matching Project,
locks Project then Thread, requires lifecycle `active`, and rechecks Task scope.
A newly inserted per-role edge advances `problem_revision` and records both the
problem work fact and Task audit event once. Duplicate active edges are no-ops;
archived/resolved/rejected/superseded Threads reject association writes, even
when the edge already exists. Existing historical associations remain readable.
Late failures roll back Tasks, edges, revisions and events together. No primary
Step or method stage is inferred from an association.

New Tasks created by `inquiry.link_task` with a verified initiating Run use
`space_shared`, matching `task.create`. Human creation remains private by
default; linking an existing Task never changes visibility. Source Run and
Room access still gate source-bearing events; sharing the Task does not share
its Room or Run.

`task.set_status` cancellation and reopening use the same existing
`task.status.set` Project-writer/origin policy as other Board moves: a verified
manual request authorizes the write; unattended writes require approval. There
is no extra cancellation/reopen approval layer. Existing completion/output and
review operations retain their own restrictions (a cancelled Task cannot be
completed before explicit reopening). `blocked` stores the supplied reason in
`blocked_reason`; changing that wording records one report, not another review
request. Leaving blocked clears it through Board, completion and review paths.
Reopening terminal states clears their current-row terminal timestamp while
retaining the historical events. Responsibility/claims still use the existing
status-aware person handback rule.

Execution Run admission (server and remote) now changes Task status through one
transactional helper and emits the canonical `task.flow_changed` with the
initiating user and admitted Run id. It emits nothing if already in progress,
or when `set_task_in_progress=false` (e.g. merge resolution). Event failure
rolls back Run/TaskRun/Job admission and Task status; no synthetic review or
notification is generated.

## Board operation transaction boundary

Project Board configuration and exact Task column movement now enter the shared
operation core from REST, generic API, existing Agent tools and typed Board UI
consumers. They reuse configureProjectBoard/updateTask and the canonical work
event/merge Job writers in one transaction. See
[Task Board core commands](TASK_BOARD_MODEL.md#core-project-board-configuration-and-exact-placement).
The old two Agent executors are removed. The separate status command still
routes done/review into complete/review work, and deletion retains its own
unfinished-execution/Host cleanup closure. Their subsequent core migration is
documented in the lifecycle section below.

## Core Task lifecycle boundary

Six public commands use taskLifecycleOperations.ts and the shared strict
taskLifecycle.ts protocol table: task.set_status, task.delete, task.report,
task.complete, task.request_review and task.handoff. The latter four retain
Agent-only authority; humans use status/delete with their existing permission
and completion acknowledgement semantics, including Space-only Tasks. No
execution owner, Run or manual origin is manufactured for a person.

Agent set_status(done/waiting_for_review) calls completeTask/requestTaskReview
directly inside the core transaction. Complete refuses missing file Artifacts,
records skipped evaluation requirements, closes and writes the paired report
and flow events plus merge intent. A report with outcome done still only reports.
Review records the decision request and returns responsibility to a human while
retaining the existing Agent claim; handoff validates the existing recipient
access rules. The actual Agent actor and Run remain on every generated event.

The core locks/revalidates Project and full Task access, live Run/current grants
and on-behalf authority, including replay. It owns transport key conflicts and
nonblocking concurrency admission. Existing work-event identities/domain
uniqueness and internal callers are preserved; the new command's event-chain
UUID is not a second transport dedupe store. No legacy Agent handler remains for
these six commands. Internal settlement/undo still call their domain writers.

Public PATCH status is refused under the Task lock, including mixed edits.
Formal status/delete adapters and typed web callers carry explicit keys;
ordinary metadata and standalone Board placement retain their separate legacy
scope. There is no automatic retry or fallback. Domain completion metadata is
allowlisted; unclassified private SQL/errors are never reflected.

Delete retains evidence and refuses every non-hard-terminal linked Run and active
Plan. Soft deletion, canonical work event, branch-delete and merge-withdrawal
Job intents, mandatory audit and result receipt share one transaction. Workers
retain actual Host/process cleanup and retry; no Host request is awaited in the
core transaction. Production approval mappings remain disabled: unattended
status/delete/complete fail closed with nonretryable approval-mapping 503, while
report/handoff/review retain their existing origin-independent admission.

The Task part of checkpoint 6 is implemented for review; Inquiry/Memory,
Task creation, settlement's own public commands and the rest of P5 remain separate.

### Task lifecycle discovery and contract editing

Task domain resolution retains its Run/Agent/grant, membership and Project
writer checks. Missing targets no longer trigger an inline discovery query
or acquire a Project lock to build a list that the formatter would discard.
The Agent formatter now normalizes every missing/hidden object failure to the
same 404 message for a given action with no inline Task catalogue or existence-dependent hint.
Status changes direct the Agent to the current Project list and Board edit access.
An Agent must explicitly read the current authorized list and visible objects;
it must not guess another id, replay a write or promise an unverified repair.
Human requests remain hidden. Revoked tool grants are explicit 403 refusals,
including when a caller still holds an earlier Run snapshot. None of this grants
new Task reach or restores legacy mutation handlers.

Agent completion refusals retain canonical safe missing/unacknowledged
metadata. The Agent formatter adds fixed Artifact-type/artifact.submit/review
guidance; it never forwards arbitrary domain exception messages.

Project Task contract editing omits board_id/column_id and has no standalone
Board selector. Exact Project placement remains on its named Board move command.
Standalone Task editing retains the existing Board selection and PATCH scope.
The locked backend placement guard still rejects a mixed Project contract/
placement payload atomically.

Human blocked_reason preserves its previous optionalString writer behavior:
trim whitespace and normalize empty to null. No migration-specific per-field
length quota was added. HTTP entry bodies are bounded by createServerApp's
existing 32 MiB bodyLimit (including generic and Run-tool HTTP requests);
in-process calls are not HTTP payloads. Human set_status reason remains an
accepted input/fingerprint field, not a persisted ProjectWork event reason,
matching the pre-migration human writer. The existing Agent event reason is
still recorded. No new human attribution or event mechanism is introduced.

What the Run or its conversation has read is not part of any of these decisions
([ADR 0030](../decisions/0030-plugin-agent-data-access.md) decision 7). A Task
status change, completion, report or edit needs full Task access, Project write
authority, the tool grant and the policy decision for that action. Unknown and
inaccessible Tasks, and Tasks the caller may not write, return the uniform 404.
When those checks pass and a policy rule still refuses, the answer is
`operation_policy_denied` (403) naming the rule, so an Agent can tell the person
the card exists and why it did not move.

## Live Project read invalidation

`projects/liveUpdates.ts` serves one authenticated SSE for all the Projects a
browser shows:
`GET /api/v1/me/project-updates/stream?watch=<space id>:<project id>`, with
`watch` repeated for up to 32 of them. Each frame (`ProjectUpdateFrameSchema`)
names its Project:

- `ready`: its changes are heard from now on.
- `changed`: `project` says that the Project's own facts, or who may read one of
  its conversations, moved. `conversations` lists the Room conversations whose
  messages, queue, discussions or title moved.
- `denied`: the person does not read it, or no longer does.

Frames carry no work content, counts or revisions, and a conversation's id only
to somebody who reads that conversation. Losing one is announced as a change of
its Project, without the id. Every subscriber uses its normal readers after an
invalidation.

Before anything is said the server checks the session, the Space membership,
each Project's read gate and the audience of every conversation it names; the
first three also on the 30-second heartbeat. A Project the person lost is denied
once and no longer watched while the others go on. A lost session denies them
all and ends the stream. Changes are gathered for half a second, and slow clients
reconnect rather than accumulating output. The stream shares one PostgreSQL
LISTEN client per database pool, releases it when its last viewer leaves, and
ends on listener failure. Initial ready/reconnect triggers a fresh read, so no
historical event replay is needed.

This address replaces a stream per Project. A tab of a release before it gets a
404 there, rereads once and stops listening: until it is reloaded, its Project
surfaces refresh when it returns to the foreground.

Migration `0018_workspace_operation_core` emits transaction-scoped PostgreSQL
notifications for Tasks, workspace generations/batches/integrations, Run status,
Project work events, Project metadata/membership and the built-in attention sources (proposals,
Inquiry candidates, decisions, operational activity, Project memory and Folders).
Rollbacks emit nothing.
Migration `0041_conversation_live_updates` adds what a Room conversation shows on
the same channel: messages, queued messages, discussions, a queued Run's wait for
quota or its turn, conversation title and state, Room state, rosters, audiences
and Space memberships. A payload holds ids only.
Run output/token/heartbeat-only writes are excluded. A Project reassignment
invalidates both old and new Project scopes. No background query polls data.
Apply the appended migration through the normal migration runner; no startup
DDL or independent writer path is introduced.

One visible tab holds the stream for all visible tabs of its account
(`lib/projectUpdates.ts` over [`TabFeed`](../modules/product-shell.md#connections-shared-by-the-tabs-of-a-browser)).
It watches what those tabs show and tells them which Projects and conversations
moved; each tab reads for itself. When it stops watching a Project, every tab is
told, so none goes on trusting a stream that no longer covers what it shows. A tab
that still shows it asks again at once and reads once when it is heard again.

**A stream that stopped working.** That the holding tab answers the others says
nothing about its connection, so the stream proves itself. It is closed and replaced
when it has not answered for all its Projects 30 s after the request, or when nothing
came for 75 s; the server's heartbeat is a comment every 30 s. The pause before the next
attempt doubles from 1 s to 60 s, with jitter, and only a stream that lasted 10 s
starts it over.

The pause holds whatever the tabs do. A Project opened or left meanwhile, in any of
them, neither shortens it nor replaces an attempt under way, and leaving the last
Project does not end it. A stream that still works goes on beside it. When it is over,
one request asks for what the tabs show by then, or none if that stream covers it.
A stream that is answered ends the pause, as does the browser coming back online; the
next failure still waits twice as long. A tab that comes to show a Project in a pause is
told that it is not heard, so its first read waits for no handshake. A tab that is hidden or gives the stream to
another one asks for nothing more, and whichever holds it next begins afresh.

**What is not heard.** While a visible tab shows a Project it does not hear of,
because the stream is down or already watches 32 others, the readers mounted for it
read again about once a minute (45 to 75 s) through their normal authorized reads.
One clock per tab covers all such Projects; those the stream does watch are left
alone. Hearing the Project again ends this with one read. A hidden tab reads nothing
this way, nor does a surface that was refused or shows a refusal (`enabled: 'heard'`).
A stream that dies without closing is noticed within about 76 s. If no new one
is answered either, a view can be two and a half minutes old once, then about one.

**Watching more Projects.** A stream that also watches a newly shown Project opens
beside the current one and takes over Project by Project. When it says `ready` for
one that was heard already, every tab showing that Project reads once more: a change
committed before then is in this read, even if the former stream was still checking
who may hear of it. What the former says of the Project afterwards is older and
is dropped, and it closes when the new one has answered for all its Projects, never
after a fixed time. A Project heard for the first time is read once, as after any
handshake.

`useProjectLiveRefresh` hands a Project's
invalidations to navigation attention, Pulse, Board, workspaces and
open Applications views, and `useConversationLiveRefresh` to an open Room
conversation. The plugin host exposes the invalidation as a revision
so bundled views reread through the scoped operation port without remounting.
Applications durable commands emit the same invalidation in their operation
transaction, including when the Agent turn itself has no Project field.
Bursts collapse into one read per subscriber; overlapping invalidations queue
one catch-up read. Hidden tabs take no part, return/focus revalidate, failures
reconnect with capped jittered backoff and authorization refusals stop retry.
There is no per-keystroke request and these surfaces no longer poll every five
seconds. Existing review-decision notifications still refresh attention locally.
`projectStreamRecovery.test.tsx` checks the final Board and Pulse through each of
these cases, and `shared-streams.browser.mjs` in real tabs.

Reuse / Dependency Check:
- Existing capability: SSE headers/reader, Project read gate and session cleanup.
- Installed dependency: pg and PostgreSQL's transactional LISTEN/NOTIFY.
- External option: n/a; domain invalidation uses the existing database, not a broker.
- Chosen approach: extend these mechanisms with content-free Project notifications.
- Why: catches Agent, UI and background writes after commit across server processes
  without repeated full-data reads or a new authority/storage subsystem.
- Stream health: `lib/deadline.ts`, the check Agent Attention already made, over the
  heartbeat the server already sends. No dependency.

## Task text edits

`task.update` edits an existing Task or subtask by its exact `task.list` id.
It is one core command (`server/src/modules/tasks/operations.ts`) for
`PATCH /tasks/:id` and the Agent tool, with one schema and one policy action
(origin-gated `task.content.update`). An Agent's tool schema is projected to
`title` and/or `description`, any other field is refused, and the Task must be
in its Run's Project. Missing and hidden ids share the uniform Agent 404,
without inline ids or titles; use an explicit authorized `task.list` read. A person may
also edit the rest of the contract (parent, assignees, Project/Folder, limits,
dates, links) under the Task write closure. Omitted fields remain unchanged,
`description: null` clears the description, an empty edit or empty title is
refused, and status, placement and deletion keep their named commands. It uses
operation-core grants, current Project writer/content access checks,
archived-Project locking and idempotent replay through
`PgTaskRepository.updateTask`; actual text changes emit `task.content_changed`
atomically through the canonical work-event writer, attributed to the Agent
when it made the edit.
No new dependency or database migration is needed: this reuses the existing
Task fields, operation executor, policy registry and repository transaction.

## Weekly review on Pulse

**This week’s review** opens beside Latest updates on the Project Overview
(`ProjectPulse`). Its button is there whatever the overview's own reads return:
in an empty Project, in one with only Notes, while they load and after the
updates read failed. The browser’s local
week runs from Monday at midnight through the next Monday at midnight. The
review reads the authorized Board for Tasks currently done whose completion
falls in that interval. It pages the authorized Updates feed for evidence in
the same interval and excludes reversed entries. Each evidence link opens
Updates at the originating page and highlights the event when it remains
readable and present. Task links and the existing Note backlinks can return
to the Task and its citing Note blocks.

The review shows a loading state on the initial read and when retrying after a
failure. Once the Board, Notes Query and weekly Updates reads all succeed, it
presents their results as one review snapshot. If the open review already has a
successful snapshot, that snapshot stays visible while a refresh is pending.
If any read fails, the review clears that snapshot and shows an error with
**Try again**. The button rereads the Board and Notes Query and starts the weekly
Updates read again from the first page.

The **Key project notes** section includes notes from any date. It evaluates the existing Notes Query without a host Note. That
form requires a Project, no collection, and the same current Project access,
Note access, and live Source checks. It returns up to 20 active shared Project
Notes, prioritizing role Notes and then recency. Restricted Source lineage
withholds excerpts. Only a Project writer is offered the personal Capture picker,
and filing requires confirmation with an excerpt of the selected capture under
the canonical writer checks. The review is a live read; confirming creates a shared
Project Note with its original capture retained as provenance.

Reuse / Dependency Check:
- Existing capability: Board, Updates, Notes Query, Note backlinks and Capture Filing.
- Installed dependency: React and the shared dialog controls.
- External option: unnecessary for an authorized projection of existing product data.
- Chosen approach: compose those readers and the canonical filing command.
- Why: authorization, Source access and durable writes remain with their owners.
