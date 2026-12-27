# Runs And Outputs

Runs are durable execution records. `execution_kind` distinguishes an ACP
Agent Run from a bounded ProviderTask Run; `run_role` independently marks an
execution or coordinator. A Run must be auditable: request metadata, selected
Profile/runtime, status, output, errors, activities, artifacts, and proposals
must be inspectable after execution.

The Run Artifact list shares its Run access check and Artifact repository with
the Web personal Assistant. The model release attributes the producing Run and
each returned Artifact, checks the Artifact's Source lineage and producing
Run, and omits totals over Artifacts outside the released page. The browser
retains its reader-visible pagination and count. The Run gate and Artifact
page use one writable browser snapshot because derived Artifact origin
checks can lock and audit reads. The Assistant joins its launch transaction.

Run reads apply the existing shared content and Room predicates in SQL before
the domain gate. `runs/runAccessProjection.ts` supplies the comparison
summary projection and the Provider IDs that a reader must hold before
committing a reading-method authorization decision.

`agents/modelOutputRelease.ts` supplies Retrieval and private transfers
with the read-only derivative release check for a producing Run. It checks
context taint, scoped Notes, and the producing Session's attribution and
legacy receipts. `agents/retainedModelContext.ts` uses the same attribution
markers when a Host runtime change clears retained model context under the
Session row lock.

Claim and dispatch share `runs/executionAuthorization.ts` for the
Gmail, plugin, Room and ordinary execution checks. Repository claim keeps
the backing Run transaction and takes Project, Room, plugin and Agent
locks in their existing order before asking that policy.

The immutable Gmail digest contract is read by `runs/gmailDigestContract.ts`.
At claim and dispatch, the configured Run policy calls the same Gmail
admission that guards mail release. Its consent, Room and Run audiences,
and Project Agent admission are checked on the caller's database connection.
The HTTP and standalone worker entries bind the policy in
`composeServerRuntime(config)`.

Work-document, Reader question and Knowledge extraction Runs recheck their owning domain's dispatch
authority through the configured Run policy. Task execution and merge identity
come from the frozen inputs in `runs/taskWorktreeContract.ts`.

Material processing, native collection, briefing and reading-method Runs use
the same composed policy for dispatch. Each domain owns its check. The
orchestrator repeats the checks at the queued, bound and adapter boundaries
in the existing order. The remote Host adapter also rechecks Source Runs
before sending a command.

Reading trials, Briefings, Source work and Room run controls use the composed
cancellation command. It stops the canonical runtime process and settles the
Run through the same orchestration service as the Run API.

## Logical input and output contracts

The protocol defines three runtime-neutral contracts:

- `run_input.v1` is a computed adapter input assembled from existing durable
  Run/contract/Context/permission authorities.
- `runtime_event.v1` is the bounded semantic adapter-event vocabulary; raw
  token deltas and stdout/stderr are not members of this persisted contract.
- `run_output.v1` is the canonical final result plus declared-output
  validation manifest.

`run_input.v1` is a server-computed logical I/O projection; it creates no new
database authority. ACP Agent prompts receive authorized context through
Runtime Context Delivery, not by serializing the whole envelope into a second
prompt channel.

Selectable Agent runtimes execute through ACP on a Host daemon. Declared output
artifacts are collected from the execution Host and checked against the Run's
output contract. Missing or invalid required outputs fail the Run; undeclared
files cannot satisfy a declaration.

Terminal `runs.output_json` is always the strict `run_output.v1` envelope.
Adapter-native structured values and materialization summaries live under
`result`; the top level contains only schema version, semantic status, bounded
summary, result, and the validated output manifest. Workflow JSON Pointer
bindings resolve against `result` and fail closed when the source Run has no
canonical envelope. The summary is evidence text, capped (32,000 characters,
`evidenceRedaction.ts`), so it is not a lossless channel. When the Run's
contract declares a structured output schema (`structured_output_json.schema`)
and the adapter returned that object only inside its reply text, as a CLI
runtime does, the execution owner keeps it as `result.structured_output`. The
kept object is the reply as JSON, or its last fenced JSON block, whose `schema`
is the declared one, at most 262,144 characters. The terminal writer's sanitize
then bounds each string in it, not the object, so a long valid reply survives
whole. Nothing is extracted without a declared schema, and redaction is not
relaxed.

ACP session and Agent events are normalized to `runtime_event.v1`. The shared
ACP controller consumes protocol messages as they arrive; stdout/stderr
chunks, raw token deltas, and unknown vendor payloads are not persisted as
RunEvent rows.

The Host daemon holds an opaque, short-lived Run tool bearer
(`run_tool_identities`). Tool requests use its authenticated Host WebSocket.
Each call is bound to its live Run and launch, and uses the intersection of
the Run's grants and the System Action Registry. The transport carries the
call's idempotency key. See
[`SYSTEM_ACTIONS.md`](SYSTEM_ACTIONS.md) for the surface and how it is
delivered. A
`require_approval` policy result moves the Run and current Attempt to
`waiting_for_review`. The adapter completion path re-checks CLI Run state and
does not overwrite that pause with a terminal result.

`GET /api/v1/runs` batches remote Location lookups and loads the ModelProvider
summaries of the list in one read. `GET /api/v1/runs/details` reads several Runs'
details in the statements of one
([Run read model](../modules/client-server-protocol.md#run-read-model-runsrunreadmodelts-runtoout)).

## Trace Read Model

`GET /api/v1/runs/{id}/trace` is the replay-oriented read model for failed and
succeeded runs. It returns one space-scoped aggregate containing:

- `Run`
- safe `Agent` summary
- immutable `AgentVersion` snapshot with system-prompt presence/hash metadata, not raw prompt text
- execution kind and selected `runtime_key`/Profile summary (Agent Runs only)
- `ModelProvider` summary without secrets
- safe Invocation Snapshot metadata, hashes, source refs, acknowledgements, and redaction metadata without raw rendered context text
- `context_trace` (`run_context_trace.v1`): live-reauthorized per-attempt context diagnostics separating `planned` context & window trimming, `actual` Note recall & ACP dispatch stage evidence (`last_confirmed_stage`), and `unobservable` model/vendor boundaries — without raw bodies, titles, search terms, prompts, or secrets; withheld (`withheld: true`) for `summary` viewers and backward-compatible with historical Runs
- ordered `RunStep`
- ordered `RunEvent`
- linked artifact summaries without artifact content
- linked proposal summaries without raw proposal payload/content
- parent run summary
- child run summaries

The trace endpoint is for reconstruction and debugging. Artifact content,
export, and any raw context/prompt inspection remain separate gated reads.
Cross-space trace reads return not found and must not reveal whether the run
exists.

`GET /api/v1/runs/{id}/io` is the user-facing logical I/O view. It reconstructs
the runtime-neutral input without rendered hidden context or physical Exchange
paths, returns only a validated `run_output.v1`, filters the event list to the
semantic runtime vocabulary, and permission-filters Artifact references. The
event filter is applied in SQL (`listRunEvents` with the vocabulary), so a long
Run's operational events are not read to be discarded; a `summary` viewer's
read does not query events at all. `/trace` still returns every event.
Both project events through `runEventToOut`, which omits internal audit keys
of event metadata (`runs/internalEventMetadata.ts`: a personal account read's
per-object receipt, whose object ids a Run reader may since have lost, and
its selector key, an HMAC of the selector before evidence redaction); the
stored event keeps them. An account read's stored selector is served as a
reader may see it (`publicAccountSelection`): only the path params its route
names, and a credential-shaped query name an older receipt kept redacted.
Run Detail opens on the **Input / output** tab for this view.
The page keeps routing/model/profile provenance, verification,
attempt/fallback evidence, Artifacts, Proposals, and actionable review recovery
available without exposing physical Exchange paths or hidden rendered context.

Ordinary Assistant Chat uses the same queued Run pipeline. `POST
/api/v1/agents/{id}/chat` atomically persists the session/user message, Run,
and `agent_run` job in one database transaction, then returns
HTTP 202 with `chat_turn_accepted.v1`; it never
executes an adapter on the request path. The client then follows the Run's
turn (`/runs/{runId}/turn/stream`), which projects whichever event log this Run
wrote to into one ordered list of parts. A `summary` viewer may see Run
metadata with `output_json` withheld; the turn, turn-stream, and `/io` bodies
require effective `full`. The accepted `run_id` is also attached
to the durable user message, so a reload retains a direct recovery link even if
the live stream disconnects. The worker persists one assistant message keyed by
`run_id` before appending the sole terminal `chat_completed` event, and that
event — not the Run going terminal — is what moves the turn to `done`, because
everything earlier happens while the reply does not yet exist. On `done` the
client reads the durable message, including Artifact and canonical tool-call
references. Worker recovery periodically reconciles any terminal Chat Run
missing this event, including stale/orphaned and retry-exhausted work; a turn
whose finalization keeps failing is completed as failed after a bounded number
of passes (`recordChatTurnFinalizationFailure`), each failure visible as a
turn warning. While
the adapter is running, non-durable `chat.text_delta` frames reach the client
as a growing `text` part, so the reply renders incrementally.

Conversation backend selection is frozen in the selected Runtime Profile and
Conversation/Host-thread snapshot. Every Agent Run uses the canonical Runtime
Context Gateway Delivery, projected into ACP's single user-prompt channel, and
the immutable permission snapshot. Persistent Host-thread context cursors are
bound to the same opaque ACP session; a context/session mismatch starts a fresh
session. Native login remains on that Host; ModelProvider-backed OpenCode uses
the server proxy lease. There is no synchronous Chat endpoint or second Chat
execution path. Run stop persists the cancellation intent and a separate,
immediately due cancellation Job in the same transaction. That Job reconciles
the stop even when the original execution Job has a future schedule.

Room review notices are written only for the current paused Run version. A
delayed pause notice cannot replace an already published terminal reply.

Each Room message creates one `agent_run_group`; the group is a collaboration
task, not the persistent conversation. The group records `room_id`,
`session_id`, `trigger_message_id`, `project_id`, and the Room's nullable
`project_folder_id`. Every recipient Run
records the speaking human as `instructed_by_user_id`, uses that human's
conversation backend binding, and declares `conversation_capture.json` as an
output-contract proposal packet for the ACP Agent Run. Its schema requires an explicit
`status=succeeded|rejected`; `rejected` is a semantic failure signal, while
`proposed_changes` remains the proposal payload. The server never infers
semantic failure from natural-language output. Materialization first creates
staged proposals through normal policy enforcement. Terminal publication
atomically promotes them to pending only for accepted Runs, or rejects them for
failed/cancelled/orphaned Runs; it never activates memory directly.
Room Runs use `selected_users` visibility with active content grants for the
current Room roster, still bounded by the canonical Project ACL. Every Run,
Artifact, and Proposal read (and every Proposal decision/apply path) also
rechecks active Room membership for Room-backed Runs, so a permanent selected-
user grant cannot preserve a removed member's historical output. Artifacts and
proposals materialized from those Runs remain `selected_users` and inherit the
Run grants; adapter output cannot widen them to `space_shared`. Room members may
read task evidence, but only the speaking task's `manager_user_id` may mutate,
pause, cancel, or append directly to that task — and only while they remain an
active Room member: `manager_user_id` is provenance, not authority (B8A), so
removal from the Room ends the manager's reads of and controls over the Room
tasks they started, in the list as well as the detail.

Internal execution and provenance callers that already establish authority use
`readRunRecord` in `runs/runRecordRead.ts`. It reads the Run in its Space,
projects the Agent and version fields, and uses the same ledger summary as
`PgUsageRepository.summarizeRunUsage`. Viewer-facing Run reads continue to apply
content, Room and domain gates before returning their result. Reading Method
generation reuses the internal Run projection for provenance and the shared
latest-attempt read for its execution retry limit.

Project Reading theme Runs additionally keep their complete frozen Source,
original Snapshot/Artifact, audience and context/comparison dependency gate on
`PgRunRepository.getVisibleRun` and `listRuns`. `topics/runAccess.ts` is the domain
read rule behind the Information Digest facade; a private Run grant alone does
not expose prompt/output after Source retention, egress or Project access is
withdrawn. Historical permission checks use the actual frozen Run destination,
not current Profile configuration equality. Existing reading-method private Run
gates remain conjunctive; ordinary Runs, old briefings and Research are unchanged.
Plugin Note draft Runs (`plugin_note_draft`, `plugins/noteDraftPort.ts`
`draftRunReadable`) take the same place in that gate: only the person who started
the Run reads it (no Space oversight), and only while they still read its Project
and every pinned input Note, so a revoked source withholds the derived draft from
Run detail, status, I/O and lists.
Monitoring comparison batch Runs (focused `monitor_compare` and standing) are held
at `summary` for every viewer on those reads (`domainRunAccessLevel`), and on the
projections built outside `getVisibleRun` — a Task's Run list and the owner-side
response view `runViewFor`: their output is internal staging that only the
comparison's own publication releases.
A visible Run is not a licence to copy its body: an external caller that copies
or derives from `prompt` / `output_json` (Evolution case-from-Run, candidate
evaluation, workflow from Run, Reading trial text) requires the `getVisibleRun`
level to be `full` (`bodyWithheld`), so a summary-level Run — including a
comparison batch Run — yields a refusal rather than its body. The Evolution
callers, which keep what they copy, also require `ownRunBodyLevel(run, user)`
to be `full`: the caller's own level with oversight excluded, so an owner/admin
who reads a Run only through Space oversight is refused. `listChildRuns`
applies the same content, Room and domain read gates as `getVisibleRun`
(a Reading method, Reading theme or plugin Note draft child is listed only
while its domain gate admits the viewer).

`GET /api/v1/agent-groups/{group_id}/trace` is the grouped-run companion read
model. It returns the group, members, task messages, delegations, root run id,
child run ids, linked artifact/proposal ids, and `run.spawn_child`
policy-decision ids. It is manager-scoped for ordinary groups and readable by
active Project-authorized Room members for Room tasks; it must not inline artifact content,
raw rendered context, or secret material. A newly created task group has no
root run until its triggering message is dispatched.

## RunStep vs RunEvent — grain rule

`RunStep` and `RunEvent` are intentionally kept as two tables with a strict
division of responsibility. They must not duplicate the same payload:

- **`RunEvent` is the append-only audit source of truth.** It carries the
  detailed phase payload — `summary`, `metadata_json`, exposure/trust levels,
  error codes — and is written through the server runs repository. Rows are never
  updated or deleted. Event writes are best-effort and must not block terminal
  run status writes.
- **`RunStep` is the coarse lifecycle/status projection.** A step carries only
  `step_type`, `status`, `title`, structured FKs (artifact_id,
  proposal_id, …), timing, and `error_type`/`error_message`.
  RunStep writers must **not** receive `metadata_json` or `*_summary`
  detail that already lives on a `RunEvent`. Step writes are best-effort
  lifecycle summaries.

Rule of thumb: rich, queryable phase detail goes on `RunEvent`; a `RunStep` is a
human-/UI-facing lifecycle marker. New orchestration code must not write the same
detail to both.

## Durable Outputs

- A run may produce an `Artifact`.
- A run produces a `Proposal` only for durable mutation requests.
- Artifacts and proposals materialized from a Run may narrow visibility but never widen beyond
  the Run: a `private` Run always produces owner-private outputs, and a `selected_users` Run
  retains its selected-user boundary and inherited grants.
- Accepted Runtime Context items freeze `owner_user_id` and `visibility` in the
  safe Delivery audit projection. Runs persist their aggregate
  `context_taint_json`. Another user's
  input forces outputs to `selected_users` over the instructing user and all
  contributing owners, even when the Run itself is `space_shared`.
- Widening a tainted Artifact uses a high-risk `egress_review` proposal.
  `ContentAccessService` rejects direct widening, and the proposal remains
  unappliable until every non-instructing content owner has recorded an
  `egress_granting_user` approval.
- `output_text` alone is display output and does not create an Artifact or
  Proposal.
- Durable mutations are review-gated; run execution does not auto-apply proposals.
- Run output does not directly create active Knowledge or Memory. A Knowledge
  write from run output goes through a `knowledge_*` proposal and human
  acceptance.
- Knowledge proposal apply uses proposal approval and the `proposal.apply`
  policy gate. It does not classify through source monitoring.

## Materialization

Adapter result materialization supports these fields before the canonical
terminal envelope is written:

- `output_json.artifacts` for content-backed artifacts.
- `output_json.activities` for run-event activity records.
- `output_json.proposed_changes` for proposal creation.
- `output_json.delegations` for structured agent-group child-run requests.
- `produced_artifact_paths` from the runtime result for file-backed artifacts.

Materialization records errors in
`run.output_json.result.materialization_errors` when structured output cannot
be safely converted into durable records. Safe records are still created when
possible. If the adapter succeeds but artifact/proposal/finalization
materialization partially fails, the run is marked `degraded`.

A successful adapter result is also `degraded` when a governed tool call this
Run made failed. The evidence is the Run's own `action_completed` events: the
System Action dispatcher records every governed call as one, and marks a
refusal `failed`, so `degraded` is derived from the `failed` ones at the
**latest attempt** — a retry that went through cleanly is not a degraded
answer. Both an ungranted refusal and a `wait_for_results` park failure count;
a vendor-internal tool failure inside the ACP runtime deliberately does not,
because a runtime's own grep missing is its business and not a statement about
Rainver's surface. Such a Run still produces an answer, but it produced it
without the tool, and a terminal `succeeded` would make an answer written
without a granted tool indistinguishable from one written with it. The Run
additionally carries a `warning` event with `error_code`
`managed_tool_degraded` naming the tools and their error codes. That status and
that event are what an unattended Run leaves behind for a reader who was not
there; see the Always-on enablement gate in
[../tasks/deferred-register.md](../tasks/deferred-register.md).

An isolated-workspace reply (`workspaceRunReply.ts`) follows the same rule:
tool degradation and partial materialization settle the Run as `degraded` with
its reply kept; only a semantic failure such as `usage_recording_failed`
withholds the reply, and the withheld result carries that reason as its
`error_code`. Revision and input mistakes on the workspace operations
themselves (`operation_conflict`, `operation_invalid_input`, or
`operation_not_found` from `workspace.change.get`, `workspace.change.complete`,
`workspace.integration.retry` or `workspace.integration.verification.configure`)
are ordinary Agent recovery, not degradation, once the same native session has
settled its requested workspace effect. Permission denials always count.

ACP Agent tools dispatch through Rainver's Agent Tool/System Action Gateways.
Bounded ProviderTask calls use their own policy, Delivery, snapshot, error,
and usage ledger; they do not pass through the Agent runtime adapter. A formal
bounded operation needing Run-level lifecycle records its ProviderTask refs on
a `provider_task` Run; incidental calls do not create Runs. One bounded task is
one Run however many provider attempts its key pool makes: each attempt links
itself to the same Run, and the Run's terminal state is decided once, when the
task itself succeeds or fails. `runs/boundedProviderTaskRun.ts` is the single
implementation of that rule for both `text` and `structured` completions; a
domain contributes the request and, optionally, a `finalize` step that turns
the accepted completion into the Run's durable result. `finalize` runs *before*
the Run is marked terminal, so a terminal bounded Run always has its output
applied. A bounded Run whose contract declares outputs (artifacts, proposals,
verification) uses `runs/providerTaskRunPublication.ts` as that step: the
canonical `RunMaterializationService` persists them behind their policy gates,
`PgVerificationEngine` runs the declared checks, the terminal output carries
`materialization` and `verification_results` exactly as an Agent Run's does
(`degraded` when a declared output failed to persist, `failed` when
verification failed), and `finalizeRun` then records the evaluation and runs
settlement. Output materialization, verification and the terminal write hold
the Run row lock and commit together. A Run cancelled before publication
publishes nothing. The Run Supervisor never redispatches a `provider_task` Run; its
retries are its job's attempts and key pool.

A `provider_task` Run has two database shapes, mirroring the Agent shape's
"snapshot required before dispatch". A **queued** row has no ModelProvider and
no ProviderTask control/delivery/snapshot references and no `started_at`; it
may only be `queued`, `cancelling`, or terminal without ever having started. A
**started** row has all four. The attempt that starts the task fills them in
the attempt's own transaction, so the Run cannot be `running` while pointing at
a ledger record that was rolled back, and it refuses to start a Run that has
left `queued` (`run_not_queued`) rather than spending the provider on work
already called off. Cancellation and job exhaustion treat a queued ProviderTask
Run as ordinary queued work: `cancelJob`, `reclaimStuckJobs` and a final
`failJob` (the last attempt failed, including no handler) end the Run behind
a `provider_task_run` job exactly as they end an `agent_run`'s, under the same
Run-terminal owner (a launched `agent_run` attempt still running is left to
stop reconciliation, as reclaim does: its job returns to `pending` with one
reserved claim, `attempts = max_attempts - 1`, so the handler can stop the
Host attempt and settle the Run without a new physical attempt) —
through the Run repository's one terminal write, never by writing `runs`
themselves; its Task is then settled from finalization
(`PROJECT_WORK.md`, "Trigger"). A Run ended this way (`run_abandoned`,
`run_cancelled`) that nobody finalized is picked up by the orphan-finalization
step of recovery (`listOrphanedRunIds`), so every domain's settlement
reconciler runs for it (a briefing version is settled, not left queued
behind its dead job) — and
the handler settles the Run `failed` when its own last attempt throws — which
is the only thing that finishes a Run the worker never dispatched, because
`recoverStaleRuns` reclaims only rows that actually started.
A failure ending never takes a committed stop's Run: while a Run is
`cancelling` and its `run_cancellation_reconcile` Job is still active
(`PgRunRepository.cancellationOwnsRun`, read under the Run row lock), neither
a final `failJob`/reclaim exhaustion (`endRunBehindJob`) nor
`failBoundedProviderTaskRun` writes it; the Job still ends, and the canceller
settles the Run `cancelled`. A `cancelling` Run without such an owner is still
failed by them. If the canceller itself exhausts after its Run's own Job has
already ended, recovery's `cancellation_intent` step ensures a new reconcile Job
(`listCancellingRunsWithoutCanceller`) for a ProviderTask Run that never started
(no provider references, so no send to confirm or repeat), as it does for an Agent
Run; that Job settles it `cancelled` without redispatching the task. A started
ProviderTask Run is not swept by that step. It records no Host launch, so
recovery's `stale_preparation` step (`recoverStaleRuns`) settles it once
`started_at` is an hour old: `cancelled` with `error_code: "cancelled"`
(`orphaned` if it was still `running`). For a started ProviderTask, `cancelled`
is not evidence that no send happened — an ordinary stop also settles it
`cancelled` with no process to confirm while its send may still be in flight —
and neither step redispatches anything; whether the task may run again is
decided by the owning domain's Job effect markers (daily reports:
[activity](../modules/activity.md)).

A bounded task whose caller should not wait for it — because it writes durable
records the request path must not lose — is admitted on the request path and
performed by the worker. The request creates the queued Run through the same
budget admission a queued Agent Run uses and enqueues one `provider_task_run`
job carrying only `run_id`; the handler reloads the Run, rebuilds the request
from its frozen contract, applies the same instance-update drain admission
`agent_run` applies, and settles the Run failed only once the job has no
retries left. Nothing about what the task does comes from the job payload.
A preparer may declare its task claim-bound (`claimBound`; the plugin Note draft
does): the handler then writes the Job's one-attempt `source_dispatch` start fence
under the current claim and runs the task inside `withJobEffectAuthority`, so the
domain's send fence (`lockCurrentJobClaim`/`authorizeJobEffect`) and settlement
refuse once the claim moved. A worker that lost it neither sends, nor publishes,
nor fails the Run (`runBoundedProviderTask` returns `job_claim_lost` without
settling); the reclaim or cancel that took the Job ends the Run, and the start
fence makes reclaim fail the Job as outcome-unknown instead of repeating it.
A domain that admits each physical send in its own transaction, rather than
declaring the task claim-bound, takes the Run and Job half of that admission
with `lockSendableProviderTaskRun`: the Run row `FOR SHARE` while it is still
`running` (else `run_not_sendable`), then the Job row `FOR UPDATE` under its
current claim (else `JobEffectLeaseLost`), the order cancel and reclaim take
them; a worker refused either way settles nothing (the synthesis critique,
`PROJECTS.md`). A refused send or attempt gate settles as
`provider_send_refused` and a redirected guarded send as
`provider_redirect_refused` (`provider-policy.md`).
`providerTaskRunHandler` settles the outcomes a Job retry cannot change
whatever budget the Job has left: a refusal (`BOUNDED_TASK_PERMANENT_REFUSALS`)
fails the Run under the Job's claim on its first attempt and is not retried; a
Run another authority took out of `queued`/`running`
(`BOUNDED_TASK_OWNERSHIP_EXITS`, a cancel) is skipped for its canceller; a lost
claim rethrows `JobEffectLeaseLost`. Anything else, an attempt gate's database
error included, throws for the next attempt, and on the last one
`job_exhausted` never overwrites a `cancelling` Run.
Every failure terminal the worker writes is settled under the Job's current
claim, claim-bound or not: `failBoundedProviderTaskRunUnderClaim` fails the Run
in a Run-terminal transaction that locks the Run row and then the Job row under
that claim (`lockCurrentJobClaim`) — the order queue cancel (`cancelJob`) and the
send admission take — and, under those locks, writes nothing over a Run already
terminal or `cancelling` (its canceller settles it), for a provider or contract failure of any task the handler
performs (it passes its Job as `failureClaim`; Reading and Research tasks included),
an unregistered task kind and the exhaustion path — a preparer that
throws before any claim-bound work started included. A worker whose Job was
reclaimed or cancelled meanwhile writes nothing and still reports the task's
own failure; the Job's current owner settles the Run.

Artifact INSERTs run the `artifact.persist` policy gate first. Proposal INSERTs
run the `proposal.create` policy gate first.

Delegation materialization is available only for grouped runs. Each
`output_json.delegations[]` entry must be structured (`target_agent_id`,
`instruction`, optional trace-safe `budget` and `context`). The server does not
parse free text to authorize delegation. Materialization calls
`AgentGroupRunService.spawnChildRun`, which performs membership, parent-agent,
authority-envelope, and `run.spawn_child` policy checks before queueing any
child run.

ACP Agent Runs inside an AgentRunGroup expose authorized room tools through the
same `SystemActionGateway`: `agent.delegate`, `agent.wait_for_results`,
`agent.list_runs`, `agent.cancel_run` and `agent.message_run`, each through the corresponding
snapshotted Run tool grant. They are available to every active room agent, not
only the manager. Natural-language requests such as
"ask two reviewers" should be handled by the current recipient agent calling
`agent.delegate` for selected room members rather than by the model simulating
their answers. If the current agent needs sibling or delegated results before it
can answer, it calls `agent.wait_for_results`; the run moves to
`waiting_for_dependency`, releases the worker, and is requeued as the same run
after all declared dependency runs are terminal. A person's message wakes it
earlier for one read-only turn, after which it returns to the same wait
([Rooms](../modules/rooms.md#a-message-for-a-coordinator-that-is-waiting)). A wait on runs that are
themselves waiting, directly or through others, for the caller is refused
(`dependency_cycle`) instead of parking both: a later recipient of the same
message is parked behind the first at creation, so the first waiting on
`current_turn` would otherwise never wake.

The default `own_delegations` result feed is incremental across immediate
reads and parked resumes. Per-Run delivery records serialize competing
immediate readers after authorization. A mixed batch returns pending IDs
and delivers the results together on wake. Explicit `run_ids` can reread a
result. See [handoff budgets](../modules/agents.md).

Product UI room messages create one manager/root run for an initialized
Conversation, not at Room creation. Conversation setup is an explicit draft
action that pins execution before the first message. The room `goal` is optional, can be edited after creation, and
is used as run instruction/background only when present; it is not inserted as a
synthetic chat message. Structured `@agent` mention tokens from the Tiptap room
composer are classified by one protocol rule (`agentMentionRoute` in
`packages/protocol/src/roomDiscussions.ts`): a mention cluster that opens the
message or a line (only whitespace and list markers before it; a quoted `>`
line does not count, and a line break ends a cluster) is an **address**; any
other mention is a **reference**. A message with an address
is sent `direct` with trace-safe `recipient_segments`: one address cluster
receives the whole message, adjacent mentions fan the same segment out to
several agents, and separate address clusters (for example one per line)
create separate recipient prompts. A message whose mentions are all
references is sent as `agent_coordination`: the full message goes to the
manager, with the referenced agents as `coordination_target_agent_ids`, which
the server checks are active Agent members of the Room (422 otherwise), records
on the message and in the manager Run's `model_override_json.room_coordination`,
and states in the manager's prompt as a "[The person asked you to arrange this
with]" block so the manager delegates to them through room tools. The composer
shows this route as one line under the editor whenever the draft mentions
anyone, and the person can switch it to the other route for that draft. Segment
and message content keep the `@Name` text as written. Plain text resembling an
`@agent` mention is not trusted for routing. When no structured mention is
present, the message goes to the manager by default. A retry routes the
message the way it was sent, including its still-active coordination targets.
Direct segmented routing does not contain server-side hard-coded summary
semantics; a manager or other recipient that needs the other segment results
must use `agent.wait_for_results(scope=current_turn)`. Multi-recipient direct
turns include the original user message, recipient segment plan, and current
recipient marker in each recipient run's model context so the agent can decide
whether to wait on sibling runs instead of seeing only its own segment. Internal
agent IDs and run IDs are tool/audit identifiers and should not be included in
user-facing room replies unless the user explicitly asks for debug/audit
identifiers. Each
`agent.delegate` tool call routes through the same
`AgentGroupRunService.spawnChildRun` path and produces normal `run_delegations`
and delegated child `runs`.

Delegated child-run lifecycle is projected back into the group audit surface by
`AgentGroupRunLifecycleProjector`. When the child run starts, the linked
`run_delegations` row moves to `running` and `delegation_started` events are
written on the child run and root run trace spine. When the child reaches a
terminal state, the delegation row moves to `succeeded`, `failed`, or
`cancelled` (`degraded` child runs map to failed delegations), stores a bounded
`result_summary`, appends a `delegation_result` group message, and writes
`delegation_completed` events on the child/root trace spine. Child artifacts and
proposals remain normal run outputs: group trace exposes their IDs for
drill-down and never auto-applies proposals.
The projector does not infer automatic follow-up summaries. Instead, it watches
for runs in `waiting_for_dependency`; when a completed run satisfies one of
their declared dependencies and all declared dependencies are terminal, it
requeues the same waiting run with the dependency result summaries in its
continuation prompt. Non-delegated grouped agent runs project their
`output_text`/summary back into the room as `agent_message` rows linked to the
original user conversation. Product chat surfaces should keep delegation
internals folded by user turn by default and show the recipient/delegating
agent's final `agent_message` as the main reply for that turn.

Claim/ObjectRelation proposal materialization is packet-only: `claim_*` and
`object_relation_*` entries must carry a structured
`payload_json` or `payload` object with a matching `operation`. The materializer
does not infer claims or relations from free text, gap-analysis strings, or flat
proposal-envelope fields.

## Boundaries

- Runtime/provider execution is outside the core product boundary and should be represented through adapter results.
- Managed artifacts and proposals are durable product records.
- Native capability execution is not active. System bookkeeping runs may
  carry `capability_id` / `capabilities_json` provenance, but they do not execute
  `runtime_key="capability"`; that runtime definition is disabled.
- There is no external-capability execution path: no enable switch or
  `capability_disabled` resolution error exists, and the `capability` runtime
  definition is `planned` and disabled by default.
- `one_shot_docker` is the sandbox level a critical-risk vendor CLI run receives
  from `resolveSandboxLevelForRuntime`. File-access CLI specs set
  `supports_one_shot_docker`; an adapter whose spec does not fails preparation
  with `docker_sandbox_not_supported` and does not run. The level does not start
  a container. `workingDirScopeForLevel` maps it to `worktree`. On a daemon run
  the level is carried on the isolation policy; the workspace is the Location,
  and only `read_only` changes what the run is given. Worktree execution scopes
  repository changes and does not provide OS, network, or resource isolation.

## Validation status

A failed deterministic verification keeps its failed Run/evaluation status and
the completed Agent reply. Direct and Room conversation finalization persists
that reply with an explicit validation-failure note and error metadata; the chat
completion includes both the saved message and the failure. It does not replace
a completed explanation with only a generic Room failure banner.

The A2 Verification Engine runs before a worktree sandbox is cleaned up and
persists one `verification_results` row per `(run, attempt_number,
verifier_type, verifier_version)`. It consumes the immutable Run contract, the Project Folder's
enabled `ValidationRecipe`/profile checks, adapter output, materialization
summaries, and the live sandbox. Supported deterministic checks are
`command`, `test`, `lint`, `typecheck`, `file_exists`, `file_changed`,
`diff_scope`, `artifact_exists`, `artifact_schema`, `output_schema`,
`proposal_created`, and `no_forbidden_change`. Code-patch collection
records structural validation metadata and the engine verifies changed files
and forbidden-path boundaries.

Command execution and Git inspection use the typed `command_run` host frame:
one workspace identity, any attachments, and a direct argv. There is no shell
or ambient environment inheritance. When a host uses a namespace, and what the
command can write and reach, is in the
[verifier catalog](VERIFICATION_ENGINE.md#deterministic-verifier-catalog).
The aggregate stdout/stderr budget is 256 KiB; overflow terminates the command
and reports an error, so a partial changed-file list cannot pass verification.
There is no application-server subprocess fallback.

`PostRunFinalizationService` reads these results. A declared failed/error
check makes a successful runtime evaluation `failed`; a declared but skipped
or missing check is `unknown` with `insufficient_evidence`; a successful
runtime exit alone cannot produce `passed` when deterministic checks are
declared. Result evidence stores references, paths, exit metadata, and bounded
schema error codes, never raw stdout/stderr, full patches, credentials, or
file contents. `GET /api/v1/runs/{run_id}/verification(s)` exposes the
space-scoped result read model.

## Attempts, cancellation, and supervision

`runs.status_version` counts the Run's status changes. The database owns it:
the `runs_status_version` trigger bumps it whenever `status` changes (a failed
Run requeued under its id, a review hold resumed, any writer) and keeps it on
every other update, so no writer sets it. Readers use it only to order two
reads of the same Run by server state (the conversation directory against the
attention projection; see [Agent Attention](../modules/agent-attention.md)),
never as a clock or a cross-Run order.

ACP failures keep safe normalized evidence in `error_json.runtime_failure` on
the Run and physical attempt: RPC/vendor codes, category, human message,
observation time and an optional reset instant. The original `error.data` is
not stored. Codex's generic `Internal error` can therefore carry a subscription
refusal into the quota gate instead of hiding its cause. Authentication becomes
non-retryable `runtime_auth_required`; known rate limits and transient failures
reuse existing Supervisor codes, while an unknown internal error remains
unknown. A vendor reset timestamp or declared relative delay is preferred to a
clock; an unzoned clock requires the executing Host's timezone. Missing timezone
does not fall back to the application server's clock.

<a id="quota-recovery"></a>
On `subscription_quota_exhausted`, the Supervisor can park a native-login Agent
Run in `waiting_for_quota` within its attempt and cost caps. Managed fail-fast
work keeps its own failure path. The failed attempt and usage remain intact.
The Run stays queued without a successor Job, releases its dispatch lock and
conversation turn, and remains nonterminal to its parent. Recovery grants no
new collaboration budget. Where the person allowed or named another account of the
same CLI, the successor goes on there (`recovery.switched_account`), before another model is
tried ([Conversation accounts](../modules/rooms.md#conversation-accounts)). Despite the
`retry_same_route` label, [routing](ROUTING.md#scoring-and-retry) can select another Profile.

<a id="interrupted-session"></a>
The vendor session of an attempt interrupted by the usage limit, or by a
[server restart](#interrupted-session-checkpoint), is recorded on the Run before it goes
terminal (`recordParkedHostThreadSession` with `interrupted`,
[`runInterruption.ts`](../../server/src/modules/runs/runInterruption.ts)),
and the successor resumes it under the ordinary resume checks. A session the
Run opened itself can be given up: when it is refused, gone or needs a model
handoff, the Supervisor excludes it and queues one fresh attempt, beyond the
default attempt budget but never beyond an explicit `max_attempts`. Choosing
another model also gives it up. A session the Run had joined keeps the
ordinary failure path. Recording is best-effort; without it the successor
starts fresh.

Matching [advance switch consent](../modules/runtime-adapters.md#quota-model-switch)
enables `auto_continue` even without an eligible alternative. Otherwise a Task
contract or explicit Task-scoped collaboration supplies continuation intent.
Other chats default to paused unless the instructing user (or owner in their
absence) enabled Conversation auto-continue. Admission rechecks a setting only
while it supplies consent and pauses recovery if it no longer applies.

`PATCH /api/v1/runs/:runId/quota-recovery` requires Run visibility and owner or
instructing-user authority. The body requires boolean `auto_continue` and accepts
optional boolean `switch_model`. A one-time `switch_model: true` requires
`auto_continue: true` (otherwise 422). The server rechecks the alternative and
returns 409 if none qualifies or this retry already has a switch selection.
`auto_continue: false` pauses without losing progress or the selected model.
Explicit `auto_continue: true` replaces settings-based consent for this retry,
clears the pause and renews intent and the seven-day expiry. The next check
is due now unless an unswitched retry has a future reset. The Run row lock
serializes edits with admission. After admission the command returns 409 and
directs the person to stop the active Run.

The minute pass checks enabled recoveries that are due, queued behind their
conversation's turn, or older than the login's cached reading. `recovery` records refusal
and intent times, next check, expiry and pause reason, the reading the marker
was last judged against (`evaluated_at`), the reset the refusal itself named
(`refusal_resets_at`), whether `resets_at` is only an estimate
(`resets_estimated`) and whether another turn of the
same conversation is under way (`turn_busy`). Admission uses the fullest
unreset window, preferring later or unknown resets on ties. Cached displays keep
the original reading and refusal-derived windows retain the refusal timestamp.
A window is judged by its own clock (`host_runtime_usage.quota_json.window_checked_at`),
not by the row's, which a finished Run moves by reporting one window.

- With `switched_model`, the first check is due immediately. The quota check
  passes only for a missing window or utilization below the Space reserve
  line. A refusal is not held against the new model, nor is the reset it
  named; the measured account window behind it still blocks at the line.
- Otherwise recovery needs every account window below reserve and measured
  (or reset) after the refusal, or a recorded reset that has passed. One
  window's newer number proves nothing about the other. A window at or above
  reserve blocks until its known reset, however old the number; one without a
  known reset blocks only as newer evidence than the refusal.

The reset the refusal named (`refusal_resets_at`) is a floor no other window's
reading lifts, and the time the marker looks again. The Supervisor copies the
CLI's words onto the refused attempt before requeueing (`keepRefusalOnAttempt`),
so older attempts without a `runtime_failure` keep that time too. A refusal that
named none is taken to last five hours; that estimate never replaces a known
reset unless the refusal came after it. The window that blocks replaces the
marker's stored reset, so an older, later one does not outlast it; a window
below reserve never becomes the wait. Other unresolved checks back off at least
fifteen minutes.

Only a due check may probe the Host. A reading newer than `evaluated_at` judges
a marker before its check time, from the cache and recorded refusals alone. One
Run whose check fails never keeps the rest of the pass from theirs.
Recovery pauses on
expiry, new user messages, Task edits, closure, blocks or review holds, paused,
cancelled or failed groups, or loss of membership, Task read or Project write
access. Admission rechecks retained-session eligibility for a switch and
waits for a free conversation turn and dispatch lock. Other conversations on the
same login never hold a recovery back: every recovered one resumes in the same
pass, as people's own messages already run side by side. A recovery whose quota
has recovered but whose own conversation is mid-turn records `turn_busy`. Every pass judges it again by the same rules, from the record:
a window that filled up, a moved reserve line or a newer refusal returns it to
waiting, and otherwise it resumes on the first pass that finds the turn free.
A pause or a cancellation clears that state. Only
then does it clear the marker and enqueue a fresh successor Job atomically
under the Run lock. Dispatch still checks policy, Profile and fresh context
authority. Generic execution, FIFO and reserve overrides cannot bypass the
choice. Normal Stop cancels the Run altogether.
The same scoped controls appear in the transcript and its fixed bottom activity
bar. A queued quota hold is a blocked Turn with `blocked_on =
quota`, not active model work. The retry context requires inspecting completed
actions/current files before continuing; external CLI side effects still have
no universal exactly-once guarantee, and uncertain outcomes need the person.

A logical Run owns physical `run_attempts`. First dispatch claims queued
attempt 1 when available. The [Supervisor](../../server/src/modules/runs/supervisor.ts)
backfills a missing first attempt and records at most one decision per attempt.
It labels a retry `retry_fallback_route` if the latest route decision has a
selection and an untried chain member. Otherwise it uses `retry_same_route`.
Orphaned controller loss and prepared quota recovery skip that check and
use `retry_same_route`.
[Routing](ROUTING.md#scoring-and-retry) selects and stamps the Profile.
Both retry decisions queue a new attempt on the same Run and supersede prior
Jobs. The Supervisor ensures an `agent_run` Job immediately except for quota
recovery, which holds the queued Run until admission creates the Job.

The supervisor retries classified transient failures plus explicit
semantic rejection, deterministic verification failure, and required Run
Exchange output validation failure. A successful adapter process with an
explicit `status=rejected` or failed/error acceptance check is terminalized as
a failed Attempt before finalization. `RunEvaluation` classifies the structured
reason, and the existing Supervisor remains the sole physical-attempt authority.
Finalization rechecks the Run and physical attempt under its existing lock;
the Supervisor compares that attempt number again under the Run row lock.
An earlier attempt's evaluation cannot finalize or supervise a newer one.
Settlement rechecks the attempt after supervision as well: once a retry has
superseded it, the earlier finalization leaves domain reconciliation to the
successor's own finalization, even if another worker has already finished it.
The superseded finalization closes its own completion gate without running
reconcilers, because it owes no further domain settlement.

Retries retain the task and bounded failure context. A requeued grouped or
Room Run stays nonterminal. Only `failed`, `degraded` or `orphaned` Runs can
reach a Supervisor decision. Early exits create no review hold.
`canRetry` requires a [retryable code](../../server/src/modules/runs/retryPolicy.ts),
prepared quota recovery or a lost [interrupted session](#interrupted-session), within `max_attempts`, controller recovery and cost caps.
If `!canRetry`, either [managed fail-fast](../../server/src/modules/policy/managedExecutionPolicy.ts)
or interactive chat (`chat_turn.v1`) suffices to leave the Run terminal.

For Runs reaching the decision, a known estimated cost across all attempts
(`token_usage_events`) at or above `max_cost` takes precedence
(`budget_exceeded`). Otherwise, `!canRetry`
or missing retry identity (neither owner nor instructing user) yields
`human_review`. Both decisions hold the Run in `waiting_for_review`.

Pre-materialization checks run before proposal, artifact, delegation, or code
patch side effects. Output-dependent checks run after passive outputs have been
staged. Runtime delegation is deferred to terminal finalization and replayed
from the durable canonical output using a stable idempotency key, so worker
reclaim and explicit finalization use one recoverable path. A finalization
failure leaves the committed Run outcome intact and retries the Job; chat/Room
completion is withheld until that finalization succeeds.

Finalization has one PostgreSQL owner per Run attempt. Contenders, including
reentrant domain callbacks, return `finalization_in_progress` immediately;
jobs defer completion without consuming a model attempt and explicit finalize
requests return HTTP 409. They never wait on the owner's advisory lock.
An existing current-attempt finalization can resume its owed settlement after
the Supervisor moves the Run to `waiting_for_review`; this does not resume
execution or grant approval. A policy pause without that finalization remains
ineligible. Failed settlement backs off to at most one hour, including after
many failed passes.
`composition/runSettlement.ts` composes the durable completion steps. Host-thread outcome
and dispatch release are a required `host_thread` step for hard terminal Runs,
shared by cancellation, adapter completion and recovery. Failed steps remain
owed while completed steps are skipped on replay. A review hold does not mark
Host release done: later cancellation adds that obligation. Recovery also finds
legacy settled records whose dispatch claim is still held, independently of
whether `chat_completed` was already written. Terminal Run update results
retain the Host-thread dispatch metadata needed for this replay.

The `host_thread` step settles two obligations in one transaction
(`PgHostThreadRepository.settleRunOutcome`), locking the Run row (FOR SHARE)
before the thread row, the order quota admission uses. Nothing is written
unless the Run, under that lock, is hard terminal and on this thread: a
terminal snapshot held after a Supervisor successor attempt queued the Run
again leaves claim, session, identity, occupancy and `last_run_id` unchanged.
- **Outcome** (vendor session, identity/standing digests, occupancy,
  `last_run_id`) is written only when it is the thread's latest word: refused
  when a newer Run already reported, a handoff rotated the session, or another
  turn holds the thread. A Room turn held for quota and re-admitted after the
  person's newer turn finished therefore never replaces that turn's session.
  A Run stopped while it waited for quota, or ended by a server restart, reports
  no session; the one recorded when its last launch was interrupted is its outcome, with its occupancy and
  without an identity digest, so the next turn can continue it.
- **Claim release** clears `dispatch_lock_id` only when it equals this Run's
  id on its own thread and the Run is hard terminal under that lock. Another
  Run's claim, an admission nonce, or the Run's claim while a Supervisor
  successor attempt has it queued again is never touched.
The linearization point is that transaction's commit. The step completes only
when the Run no longer holds the claim; a claim held by a Run that is not
terminal throws `host_thread_claim_held` and stays owed (settlement retry and
backoff). A refused outcome is not a failure. Settlement steps may declare an
`owed` state check: a ledger that recorded `host_thread` done while the claim
is still held (written before the claim was its own obligation) is reopened by
the settlement sweep, which selects terminal Runs still holding a claim.

`RunRecoveryService` replays these durable obligations; `RunRecoveryLoop` owns
one background pass on its own timer independently of business job lanes;
even occupied lanes cannot stop maintenance, and passes never overlap. Each
step of a pass (cancellation intent, stale preparation, orphan finalization,
chat completion, Task finalization, settlement) and each Run inside a step
fails on its own: it is logged and retried next pass while the rest proceeds;
this includes failures reading an individual Run before its reconciliation.
Stuck-job reclaim failing does not skip the lifecycle replay. A pass still
running after ten minutes is reported once in the server log with the last
completed pass; it is not abandoned or raced, so no second pass starts beside
a hung one. A hung database call still holds that pass (no statement timeout
is imposed on recovery). Sources settlement callbacks
project only the named Run's terminal result; deadline cancellation runs in
the ordinary read/tick path outside finalization ownership.

Supervisor holds retain the original sanitized error and runtime diagnostics in
`error_json.supervisor_failure` on the Run and held attempt. The review reason is
separate from the underlying execution failure. Conversation and Run-detail
surfaces use the same decision controls; supervisor recovery is labelled retry
execution, while exact authorization requests retain approve/reject. Failed action
reads offer reload and remain closed until authority is known. A failed command
stays visible rather than leaving an unexplained decision badge.

Runs in `waiting_for_review` have explicit human controls: `POST /resume`
requeues after approval (`same_attempt` for an in-flight policy pause,
`new_attempt` for a Supervisor terminal hold) and `POST /abandon` records a
cancelled terminal outcome after review. There is no implicit automatic resume.
Who may issue these and the other Run commands is one rule, stated with the
API in [EXECUTION_MODEL.md](EXECUTION_MODEL.md).

CLI cancellation is two-phase: the Run enters `cancelling`, the control plane
asks the host daemon to terminate the process group, and the Run is marked
`cancelled` only after the daemon confirms exit; otherwise it stays
`cancelling` with a `cancel_confirmation_timeout` result. The cancel signals
are the daemon's (ADR 0016). `RunExecutionControl` owns this protocol for user
cancellation, explicit deadlines and lost-worker recovery; however many of them
stop one launch at the same time, the Host is asked by [one stop](../modules/hosts.md)
with one grace. An empty local
process registry is not proof that a persisted Host launch exited. Persisted
`cancelling` intent with no live job is re-enqueued through the canonical queue,
so a request-process crash or an exhausted reconcile Job does not lose the stop
obligation.
When the cancellation Job gets confirmation from the recorded Host for the
current launch, it can reclaim the exact backing `agent_run` Job after three
missed 30-second worker heartbeats. The queue rechecks the nonce, current
dispatch and matching lock under the Run and Job locks, then requeues the Job
and releases the abandoned lock together. The resumed Job owns terminal
publication and workspace settlement. A fresh heartbeat or missing Host
confirmation leaves the existing ownership and recovery schedule in effect.
No CLI process runs in the server. On worker
startup, stale preparation without a recorded Host launch can be recovered
directly. A dispatched attempt is recovered by its reclaimed `agent_run` job:
after acquiring the abandoned execution lock, it sends a forced stop naming
the persisted `launch_id` and waits for that Host's matching `complete`.
Only then does the Run become `orphaned` and pass through the existing
Supervisor, or `cancelled` if a person had already stopped it. An offline Host
or missing confirmation defers the job without consuming its retry budget;
even an exhausted job retains a reconciliation claim to stop its old process.
Recovery failure events carry the interrupted attempt number, so a delayed
recovery cannot add its error evidence to a successor attempt.
For native Claude, confirmed exit allows recovery to record an unmetered
attempt's last matching numeric usage checkpoint. The failure event records
`interrupted_usage` as `partial`, `recorded` or `unknown` when accounting is
available. The [adapter](../modules/runtime-adapters.md) keeps the checkpoint
separate from final usage and excludes provider-bound launches.
<a id="interrupted-session-checkpoint"></a>
Every CLI launch on a Host thread also saves which vendor session it is in, and
its last reported occupancy, on its `adapter_started` step
([`sessionCheckpoint.ts`](../../server/src/modules/runs/sessionCheckpoint.ts)),
from its first prompt on: a restart takes away the result that normally names
the session. After confirmed exit, recovery of a `running` Run records that
session as [interrupted](#interrupted-session), so the next attempt resumes it.
Only the Run's current launch can be recorded. A launch lost before its first
prompt saved nothing, and its successor starts fresh.
Confirmed controller loss uses `execution_controller_lost`, rather than the
generic `orphaned` reason. The existing Supervisor grants up to three such
recoveries when no explicit `max_attempts` is configured; these interruptions
do not spend the default allowance of two Agent execution attempts. This is
bounded to five physical attempts altogether, and a fourth controller loss
ends automatic recovery. An explicit `max_attempts` still caps every physical
attempt, and aggregate cost caps and cancellation always apply. Recovery stays
on the previous eligible Runtime Profile, retaining its C2 fallback chain for
an actual runtime failure. Its task context requires inspecting saved progress
and completed actions before continuing, without replaying completed effects.
This is the same Run and canonical Supervisor/Job path, not another runner.
Resuming a queued/parked Run also confirms its previous persisted Host launch
has exited before recording another launch nonce. The binding compares both the
old nonce and attempt identity, so cancellation or a competing resume cannot
silently replace newer execution evidence. Missing physical confirmation keeps
the previous binding intact and starts no second process. The Host rejects a
different launch of the same Run while its original launch is preparing,
queued, active or finishing; it never lets the Run wait behind itself.
A parked parent's workspace-checkpoint Job uses the same exact-launch stop
confirmation if its execution lock is gone after a Server restart. It captures
the parent's files only after the Host confirms exit; an unconfirmed stop is
deferred, and a parent with a live execution lock is left to its controller.
An Attempt can park and resume through several Host launches. Workspace capture
is therefore fenced separately by `(Run, workspace, launch_sequence)`, not by
the logical Run id alone. `workspaceCheckpoints.ts` is the single checkpoint
lifecycle used after runtime exit and by recovery Jobs. Binding-local
`checkpoint_recovery_json` controls bounded retries for that launch; new launch
evidence clears only that binding's recovery and old checkpoint result. Replayed
or older launch evidence is a no-op. A failed sibling cannot exhaust the parent.
Jobs carry the binding sequence and recovery request id. A stale Job reports
`checkpointed:false, superseded:true`; a current Job reports completion and
admits children only after every requested binding is durably saved. Unknown,
pending and safety-blocked checkpoints never count as a successful save.
Recovery never rebinds a running Run as queued work. A daemon attempt has no default run
deadline and no no-output watchdog: prolonged silence records one
informational `run_quiet` status event and the attempt keeps running until it
finishes, is stopped, loses its host connection, or reaches an explicitly set
time limit — the contract's `max_duration_seconds` or the dispatch's
`timeout_ms` — which stops it through the normal stop path and fails it with
the non-retryable `run_timed_out` (`modules/hosts.md`, "no default whole-run
time budget").

`manual_review` and `model_judge` return `skipped`. A skipped result cannot
make a run pass. Do not implement `model_judge` with the same model that
generated the output. Root and integration verification are implemented by the
Plan graph layer.

The runtime registry exposes `AgentRuntimeDefinition`s for selectable ACP
runtimes. One `AcpRuntimeAdapter` and `AcpController` implement Agent execution;
runtime definitions provide command, installation, backend and capability
facts. Native subagents execute inside the owning Run under the CLI’s
effective configuration. Effective trust is determined by the execution target
and responsible owner.

Workflow definitions are versioned through the evolvable-asset control plane.
`runs.workflow_version_id` records the approved version selected for a fixed
Workflow launch. Workflow Automation materializes that version into a durable
`WorkflowExecution` and its execution-node tables. An Agent Plan may retain a
`reference_workflow_version_id` as planning context, but its Plan Nodes are
independent and are never copied into `tasks`.

Task/Automation/Workflow contract fields such as `acceptance_criteria_json`,
`definition_of_done`, `required_outputs_json`, `risk_level`, `max_runs`,
`max_cost`, and `max_duration_seconds` are declared in the task schema but
are snapshotted into the Run contract. A run contract may additionally declare
`max_attempts`; budget dimensions are resolved from immutable Space, Task,
Automation, Workflow, and Plan sources. Explicit precedence selects the
highest tier per dimension and the strictest cap wins within a tier; without
precedence the strictest cap wins across all sources. The Run snapshot and
PlanVersion `budget_json` retain the effective values, selected source,
declared precedence, and server-owned authority trace. Agent tool input can
narrow its Plan declaration but cannot manufacture an inherited authority.
`max_runs` limits
logical executions for the selected Space, Task, Automation, or Workflow/plan
coordinator source. Plan children carry `root_run_id`, so one workflow fire
is not multiplied by its child count. `max_attempts` limits physical
executions of one Run. A1 carries the applicable project/route context
forward; A2 owns verification of acceptance and required outputs; A3 enforces
both limits at their respective boundaries.

`trigger_origin='autonomous'` is an Automation-authorized execution subtype,
not a credential-policy bypass. Its separate Space/owner/UTC-day pool uses a
transaction-scoped advisory lock, root execution Run count, optional measured
cost, and fresh subscription-utilization telemetry. Missing, stale, or
over-ceiling quota refuses admission. The decision callback, domain-budget
check, Run/link creation, and audit persistence share one transaction.
Autonomous execution permission snapshots remove `authorization.request` and
all side-effecting system actions, so unattended work cannot park itself for a
new interactive grant. A scheduled recovery task cancels an autonomous
Run that remains `waiting_for_review` beyond one hour.

## Run model config (`resolved_model`)

`RunOut.resolved_model` is a safe read projection of the selected Profile's
backend/model and whether the runtime definition consumes model configuration.
It does not imply that a native runtime exposes its account's actual model.
`runs.runtime_profile_id`, `runtime_key` and
`runtime_profile_snapshot_json` preserve the selected deployment authority;
AgentVersion is never a model/runtime fallback. A daemon resolves the selected
Profile backend at launch. Provider-backed OpenCode receives the explicitly
selected model through its short-lived proxy configuration; native runtimes
use their Host-local account/configuration. ProviderTask Runs record their
bounded invocation separately and have no Agent runtime model projection.

Conversation text deltas are ephemeral transport events. The server keeps a
bounded, five-minute in-process replay buffer so an SSE subscriber that connects
after a queued Run starts can catch up before the durable assistant message is
available. This transport assumes the official single-server deployment: a
multi-server or separately deployed worker topology must replace the process
local bus with shared pub/sub while preserving the same `chat.text_delta`
contract. The durable message remains the canonical conversation record.

`RunOut.model_selection` and the status/Turn projections additionally expose
requested ACP selection and runtime-reported identity separately. The shared
ACP controller reports the current model only after option application, then
persists subsequent model updates. A queued retry suppresses its previous
attempt's observation; dispatch clears it before opening ACP. Missing reports
and `default` remain unknown rather than being inferred from the selected
Profile or requested alias. The Turn stream updates this metadata through
`turn.model_changed` without replacing in-flight text.

## ModelProvider secrets

Provider API keys are write-only on the API. Storage uses `Credential.secret_ref` with scheme `model_provider_api_key:v1:` (encrypted payload + nonce). Runtime credential resolution decrypts via `Credential.secret_ref` through the canonical `runtimes.credentials` boundary. `ModelProvider.credential_id` is the single source of truth for provider API keys.

## Shared web Run actions

The web app has no page or list of single Runs: `/runs/:id` locates the owning
work ([product surface](../modules/agent-attention.md#product-surface-whole-work-not-executions)).
`apps/web/src/modules/runs/useRunActions.ts` owns the web command adapter behind
ConversationRunControls: resume, abandon, stop and exact pending authorization
decisions. It accepts the source Space and abort signal,
serializes a component's in-flight commands, discards responses after a Run/Space
change, and rereads the canonical Run before refreshing its caller. If only that
reread (or the caller refresh) fails, the command still reports success and
exposes a separate `refreshError` note, so an applied command is not retried. Authorization
reconciliation remains server-owned and is never followed by a duplicate resume.
`hasRunAuthorizationPause` is the shared UI distinction between that hold and a
Run review; server command authorization remains authoritative. Combined request signals use
the listener-based `lib/mergeAbortSignals.ts` for older browser targets. There is no new Run state classifier or polling engine.

Completed Run commands abort their local controller after delivering the canonical
Run and clearing busy state; this releases listeners on the shared panel signal.

`runs/WorkOptions.tsx` holds the occasional choices about a work: sharing,
personal context and Save as workflow. ContentAccessControl (`spaceId`) and
evolutionApi.previewWorkflowFromRun/saveWorkflowFromRun take the Run's own Space,
so they act there from any page, and the saved draft or Proposal opens under
`/spaces/:spaceId`. A reader who may not manage access, or whose work has not
finished successfully, is told so instead of seeing no entry. The server still
authorizes every command.

Agent Work embeds scoped ConversationTurn/ConversationRunControls. The displayed
work reads its canonical Run and Turn in the source Space, and shared useRunActions handles
stop/resume/abandon and authorization decisions followed by a canonical reread.
Workbench controls filter UI eligibility by source membership and Run standing;
Task/Proposal lifecycle changes remain linked to their existing owning pages.
The attention DTO adds optional bounded Agent label, runtime key and start time
from existing Run facts; it adds no state machine or database columns.

## Conversation previews

`GET /api/v1/runs/{runId}/file-preview?path=...` resolves an authorized primary
workspace file into a Files & Code destination, or returns bounded published
Run output text/raster bytes for an in-page preview. Run and artifact bodies
must be readable now; no arbitrary host pathname is served. See
[Conversation file previews](CONVERSATION.md#file-links-and-temporary-previews).


### Headless domain work surface

A headless Sources goal explore/repair Run with domain grants and no `task.report` receives a domain work
skill listing its actual grants. It is not instructed to call unavailable Task
or Artifact actions. Conversation turns and Task Runs retain their existing
work skill. This changes the bound Run context, not Room sibling admission,
Conversation locking, Host workspace leases or collaboration budgets. Sources
goal Runs use this path through the same Profile/router/dispatcher.

This headless variant is restricted to the Sources goal explore/repair contract;
an unrelated headless Run without Task reporting does not select it. Its rendered
skill retains the normal `name`/`description` frontmatter.

Sources collection Runs use ordinary ACP launch and the existing Run-scoped
system-action transport. Only `source.material.submit` is granted;
the bound Work Skill describes its strict fields and finite same-Run corrections.
No overlay/CLI hash handshake or search-only Host permission claim is made.
Submissions are Agent-provided, not independently verified. Final model output
and native tool events cannot replace the action. Selected Profile/model/mode,
cost/consent admission, deadline/cancellation and Source authority are rechecked;
accepted results use the existing materializer and cursor transaction. See
[SOURCE_GOALS](SOURCE_GOALS.md#selected-agent-assisted-search) for provenance,
reference-only retention, manual Reading and ongoing collection semantics.

## P5-4 Proposal lifecycle admission

Recovery discovers its eligible Run set before locking and processes one Run
transaction at a time, sorting its complete linked request key set. Run closure gates, Proposal/request rows and
Run rows follow that admission; the existing terminal CTE retains Run output,
Attempt, execution-lock and Proposal transitions in one transaction. It only
recovers that snapshot's still-eligible Runs; later candidates await another
sweep. Request attachment shares the Run fence. Proposal insertion rechecks late staged status:
succeeded/degraded output becomes pending, failed/cancelled/orphaned output
becomes rejected. Proposal materialization performs policy audit, insertion and
audience/provenance grants in a short DB transaction after external IO, recovering
failed audits through the canonical audit writer.

Standalone Run terminal calls use the same transition port. Pool-owned Plan and
Workflow reconciliation, Project archive (including status update), backing Job
cancellation/exhaustion, stale autonomous child cancellation, queued Host merge
resolution cancellation and Reading provider generation/trial finalization now
use `withRunTerminalOwner`. The true root discovers all affected Runs without
locking, admits their globally sorted request keys/fences and Proposal/request
rows, then calls the original domain writers through an expiring transaction
port. A nested caller can only use the exact Run set prepared by that owner;
new membership conflicts instead of taking late keys. The root finishes request
transitions once, after all domain/required Job writes. Canonical audit recovery
surrounds rollback and release. Host/model IO remains outside the DB owner.

An already checked-out client must have BEGIN. It cannot prepare linked keys
late or claim readiness through a boolean. Canonical checkpoint Proposal apply
and Research-owned graph callbacks still need combined Proposal/Run admission
at their true outer owner. Autonomous coordinator settlement and held Room closing-turn cancellation now
use the canonical terminal writer. Tick/candidate and Room discussion root owners
prepare coordinator/closing Run sets before domain locks, so publication and
linked request outcomes join those same transactions. Independent cancellation and
provider execution still use their existing root Run writers. Daily Report
creates and ends a fresh unlinked Run in one transaction, not an existing linked
Run. Full Run and Evolution closure still blocks approval mapping qualification;
no production mapping is enabled.

Review correction: ordinary Proposal insertion no longer acquires the Run
advisory gate. P1 request attachment takes the exclusive try fence. Unlinked
terminal owners share try admission, recheck that no linked request
appeared, and retains the original terminal CTE without additional Proposal or
Skill/package admission locks. Linked owners retain full sorted-key admission and
unprepared composed owners still refuse linked work before late keys.

Every staged insertion now writes a required `run_proposal_publication` Job in
its own DB transaction. Existing CTE publication remains authoritative; the Job
is idempotent and closes an insertion that committed after that CTE's snapshot.
The worker waits for a terminal Run using the existing JobDeferred/lease mechanism,
then resolves only still-staged output through the transition port. No Host IO,
network wait, in-process retry loop or fake terminal success is added. Failed
Job intent persistence rolls back the insertion. Recovery is a sequence of
independent per-Run transactions, not a cross-Space all-or-nothing batch: busy
request admission or locked Run rows leave that Run eligible for a later sweep,
while other Runs/Spaces progress. Each transaction sorts its entire request set;
no locks survive into the next candidate's transaction.


R1 concurrency correction: concurrent unlinked mark/publish callers share
admission and serialize only at the existing Run row lock. The first committed
terminal result wins; a later caller returns the original terminal writer's null
noop without rewriting output/timestamps. Attachment's exclusive try fence
excludes these shared admissions in both directions; a committed link appearing
before shared admission is still caught by the post-fence recheck, never by
late key acquisition. Linked transitions retain exclusive admission after all
sorted request keys. No advisory wait, write retry or synthetic success is added.

## Domain checks on Run reads

`visibleRunRead.ts` applies the domain read checks after SQL visibility. It
requires the corresponding Reading, theme or Note draft check for a Run
carrying that domain, and a missing check is a read error. The Run repository
uses this projection for its normal reads and adds usage to the rows that
passed. A batch isolates each Run’s domain error from the other rows.

Server composition in `composition/runReadAuthority.ts` supplies these three
checks to the Run projection through the database read authority bound at the
entry. The projection uses the authority of its current queryable. A normalized Run event reuses that projection
on the caller's queryable and receives the same domain result without loading
the Run write repository or attaching usage. Reading history uses its
retained dependency checks independently of dispatch freshness. Theme history
uses the same scope and version authorization as briefing reads.
