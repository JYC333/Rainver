# Execution Model

## Core Objects

**Run** — the central execution object. Every formal agent execution has a durable Run. A run is created by user request, task, automation trigger, API call, or scheduled job. Run produces RunSteps, RunEvents, artifacts, and proposals. A Run also stores an immutable-at-creation `contract_snapshot_json` containing the source, project/Project Folder, acceptance and required-output declarations, risk, budget caps, and route hints used for that execution.

`runs.run_role` separates executable Runs from orchestration aggregates. An
`execution` Run owns physical `run_attempts` and may enter routing, adapter,
verification, and supervision. A `coordinator` Run is the root identity and
budget scope for one Plan or Workflow Execution; it never has an Attempt and
cannot be dispatched or supervised. Run lists and execution statistics exclude
coordinators by default, while graph detail surfaces expose them explicitly.

Workflow-backed Runs additionally carry nullable `workflow_version_id`, which
points to the approved evolvable workflow definition used at launch. Fixed
Workflow Automation materializes that version into a `WorkflowExecution` and
durable execution-node/run links. Agent Plans are a separate Task-owned
aggregate: the Agent planning Run proposes Plan Nodes, and a retained
`reference_workflow_version_id` is context only, never the Plan execution
source.

**RunStep** — coarse execution steps within a run. Provides the replay spine for failure diagnosis without reading raw adapter logs.

**RunEvent** — structured append-only harness evidence records within a run. Finer-grained than RunStep but coarser than raw adapter logs. Each RunEvent captures one significant phase (context compilation, runtime selection, sandbox creation, adapter invocation/completion, governed action invocation/completion, artifact ingestion, patch collection, validation, proposal creation, evaluation, finalization). Used by run finalization as the primary structured evidence source.

**RunFinalization** — canonical post-run record created by the materialization
finalization boundary after a Run reaches a terminal state. Idempotent per
`(run_id, attempt_number, finalizer_version)`, so a successful retry receives a
fresh evaluation and downstream projection. Records run evaluation outcome,
task evaluation bridge result, and skipped reasons. Its evidence is
append-only. Its completion gate is `settled_at`: set after delegation
reconciliation, the Supervisor decision and every settlement reconciler (the
Plan and Workflow graphs, then each registered domain reconciler) have
committed. `settlement_json.completed` records the reconcilers already done
and `last_failure` the one a pass is still owed, so a resumed settlement does
only what is left. Completed step keys only accumulate, except that a step
whose completion is visible in state (`owed`, e.g. the Host-thread claim) is
reopened when that state shows it unmet; a later terminal transition or newly
required step can add obligations and reopen the gate without changing the
evaluation evidence.

**RunAttempt** — one physical runtime execution under a logical Run. A queued
execution Run creates queued attempt 1 atomically; Supervisor retries create
the next attempt while preserving the logical Run id. Coordinator Runs never
create attempts. Attempt rows retain start/end/activity timestamps, exit and
error evidence, cancellation request/confirmation, and `orphaned` recovery
state. Usage is retained separately in `token_usage_events` and is keyed to
the logical Run.

Attempt evidence is append-per-attempt: `verification_results` rows are keyed
by `(run_id, attempt_number, verifier_type, verifier_version)` (re-verifying
the same attempt upserts; a retry never overwrites a prior attempt's rows),
`run_steps`/`run_events` are stamped with the attempt that produced them, and
evaluation classifies only the finalized attempt's stamped evidence plus
unstamped rows. `runs.output_json/error_json/exit_code` mirror the latest
attempt only. Usage is read from the canonical token ledger. A policy-pause
resume reuses the same attempt and merges
the approval grant into the attempt's `error_json` instead of clearing the
pause evidence; a dispatch that finds no reusable attempt backfills one marked
`attempt_backfilled_on_dispatch`.

### Task / Run / Attempt lifecycle invariants

1. One Attempt belongs to exactly one Run; `(space_id, run_id, attempt_number)`
   is unique and `attempt_number > 0`.
2. An execution Run has at least one Attempt from creation (same transaction);
   coordinator Runs never own Attempts.
3. `runs.status` and the max-attempt `run_attempts.status` move in the same
   transaction (single CTE dual-write path).
4. Retries only add Attempts; a terminal Attempt's error/exit evidence is never
   cleared or rewritten, and usage remains append-only in the token ledger.
   Events an execution produces (runtime semantic events, host thread events)
   carry the attempt that dispatch started (`claimRunExecution` returns it in
   its `started` outcome; `markRunRunning` is its nullable form); a
   write from an attempt a retry has superseded is dropped, so an adapter
   still unwinding cannot put its events into the newer attempt's turn.
5. A Run returns from a terminal status to `queued` only through a persisted
   `RunSupervisorDecision` for that attempt or an explicit human resume.
6. Crash recovery first terminalizes the orphaned Attempt, then the Supervisor
   creates a new Attempt; an Attempt is never moved from `orphaned` back to
   `running` in place.
7. Manually executing the same Task again creates a new Run and a new
   `task_runs` row through `max_runs` admission; terminal Runs are not reused.
8. `contract_snapshot_json` is immutable; routing/fallback replace `selected_*`
   state but never `requested_*` state.
9. A terminal Attempt (succeeded/failed/degraded/cancelled/orphaned) never
   returns to a non-terminal status; only a `waiting_for_review` policy pause
   resumes the same Attempt, and it must retain the pause evidence.
10. Finalization/evaluation/verification evidence is append-only per
    `(run_id, attempt_number)`. The finalization completion gate is the sole
    allowed metadata update; completed step keys accumulate and never rewrite
    evaluation evidence.

**RunSupervisorDecision** — an idempotent durable policy decision for a terminal
attempt. It aggregates `token_usage_events` across the logical Run,
classifies retryable structured error codes, including explicit semantic
rejection and deterministic acceptance/Run Exchange validation failure,
enforces the contract attempt/cost caps, and queues either a same-route retry
or a C2 fallback-chain reroute. The next physical Attempt receives bounded
failure-reason context without changing the original contract. There is no
natural-language failure classifier and no retry authority alongside
`RunEvaluation → RunSupervisorDecision`. When no eligible retry remains it
moves the Run to `waiting_for_review`; explicit runtime-profile selections
remain hard pins and therefore cannot be rerouted.

Without an explicit `max_attempts`, the default allows two Agent execution
attempts plus at most three confirmed `execution_controller_lost` recoveries
(five physical attempts total). A Server replacement is not a runtime failure:
recovery retains the previous eligible Profile, resumes the
[interrupted session](RUNS_AND_OUTPUTS.md#interrupted-session) when one was
saved, and checks completed progress before continuing. Explicit attempt caps and aggregate cost caps still bound
all attempts; the Supervisor remains the sole recovery authority.

Interactive Chat and Room Runs may use bounded automatic retry for retryable
failures, but an exhausted or non-retryable execution failure remains terminal
so the conversation can publish a failure reply. It must not be converted into
a generic `waiting_for_review` hold. Explicit policy and authorization pauses
still use `waiting_for_review` and must explain the required decision in the
conversation without marking the turn complete.

The worker records bounded completion evidence and usage and cleans Run-scoped
runtime state before publication. The repository then publishes the terminal
Run/Attempt state, synchronizes conversation state, resolves staged proposals,
and removes the execution lock in one database statement. A cancellation that
reaches `cancelling` first forces the execution owner to publish `cancelled`;
public cancellation cannot remove an active execution lock. The owner checks
for it wherever it would otherwise stop or proceed: when the Run will not go
`running` (a stop during preparation, or a revoked authorization), and once
more just before dispatch, so a stop that reached no process yet is published
instead of running the turn. Both ACP execution callbacks and managed-provider
AbortControllers are registered in the same process-wide active-execution
registry, so cancellation waits for real
execution exit/unwind before confirming terminal state. Crash recovery
orphans the Attempt, rejects its proposals, and removes its stale lock in the
same recovery statement. Consequently, neither automatic nor explicit
finalization can queue the next physical Attempt while the previous Attempt
still owns its execution authority. A committed redispatch retires the previous
Agent Job in the same Run transaction, including a resume of the same Attempt.
The old Job may finish its own cleanup. Its failure, cancellation and recovery
no longer change or retry the current Run dispatch.

For an explicit cancellation, once the exact recorded Host launch confirms exit,
the stop reconciliation Job can reclaim its backing execution Job after three
missed worker heartbeats. It rechecks the Run, launch, Job and lock in one
transaction. The reclaimed execution Job publishes the terminal state.

Runtime-output delegation has one execution entry: terminal finalization
replays the durable canonical output with a stable idempotency key before
creating RunEvaluation/Supervisor evidence. Explicit finalization uses the same
materializer path. Chat/Room completion recovery publishes after successful
materialization and a durable current-attempt finalization. The reply can be
published while independent settlement steps are still pending. Each failed
materialization or reply publication consumes one of the turn's recovery attempts.

A deferred Job keeps an explicit wakeup that moved `scheduled_at` after its
current claim, so a handler returning an older hold deadline cannot overwrite a
concurrent release. Deferral still refunds the claimed attempt. Pending and
already-claimed Agent Jobs both become due when a workspace hold is released;
the Operation's after-commit signal wakes local worker loops.

**Job** — background system task (import, consolidation, backup, agent-run dispatch). Separate from Run. Job handlers create or dispatch Runs; jobs themselves are not product execution records.

Terminal Run follow-up is contract-dispatched. The agent-run handler reads the
immutable `workflow_input_json` and queues exactly one applicable reconciliation
job for Project Research, Knowledge Candidate extraction, or a managed
Experiment. Domain reconcilers remain idempotent and own projection updates;
Job retries and the Run Supervisor remain the shared retry authorities. A
feature does not reopen a completed WorkflowExecution or add its own cyclic
retry state machine. Failure to enqueue the terminal reconciliation propagates
from the agent-run handler: retrying that Job observes the already-terminal Run
as a no-op and retries only the contract dispatch.

Project Research is a workflow-level consumer of these execution primitives.
Its `baseline`, `historical_backfill`, and `incremental` run kinds are persisted
as `project_operations` progress, not as a second execution table. Source
backfill and post-processing jobs remain owned by Sources; the research
orchestrator only advances operation stages, links materialized artifacts, and
creates screening/idea checkpoints. A historical operation serializes workflow
state changes while allowing Source ingestion to continue through a persisted
pending-incremental queue.

Project Research provisions a system research Agent and Runtime Profile. Its
screening (Source post-processing) Runs are ordinary Agent Runs pinned to that
Profile over ACP, and its pass coordinator Runs and synthesis-only snapshot
node use that Agent. Its queued stages — monitoring comparison, synthesis and
critique — are bounded `provider_task` Runs performed by the
`provider_task_run` worker: no Agent, AgentVersion or Profile, the provider and
model frozen at admission, and the completion published through the same
materialization, verification and finalization authorities an Agent Run uses
(`runs/providerTaskRunPublication.ts`), so a WorkflowExecution node delegating
to one settles from its evaluation. Bounded question refinement remains an
incidental ProviderTask call. Every research stage snapshots a JSON Schema
output contract in the Run contract; output that does not satisfy it is a
terminal structured-output failure.

**AgentRunGroup** — manager-owned multi-agent room for grouped runs. A group has
members, messages, delegations, one root run, and optional child runs. Human
users manage/review the group; child-run creation is server-owned and policy
gated through `run.spawn_child`. ACP Agent Runs can request child runs through
the authorized `agent.delegate` runtime tool and can pause on
other room results through `agent.wait_for_results`; frontend room
messages remain natural-language instructions, but the Tiptap composer resolves
structured `@agent` tokens into traceable recipient segments. No structured
mention defaults to the manager; a mention opening the message or a line
addresses that agent directly, adjacent mentions can fan out one segment to
multiple agents, and separate address groups create separate prompts. Mentions
only inside sentences route the full turn to the manager (`agent_coordination`)
with those agents as coordination targets to delegate to; the person can
switch either route in the composer (`modules/rooms.md`, "Addressing and
routing a message").

### Explicit read-only review delegation

`agent.delegate` and structured runtime delegations require
`workspace_access: "read" | "write"` as a required execution contract. Missing,
null or invalid access is rejected before delegation, budget, thread or Run
writes; instruction prose never supplies the value. The live tool, System
Action input, structured output and service admission enforce the same
protocol enum. A read-only parent can only request `read`; a write request
under a read parent is refused. Both explicit values are captured in the
immutable Run contract; `read` resolves to `read_only` at runtime admission,
independent of risk, Folder defaults or saved vendor session permissions.
Task titles and instruction prose never determine permissions.

The projector checks all active and queued siblings under one parent.
If each has a version-1 contract, a Location and a delegation ID, all parent
workspace bindings must have a saved checkpoint with a commit. The projector
then attempts to admit every unadmitted child, including writers. Legacy,
shared-directory or mixed sets use reader/writer FIFO. Readers at the head
can be admitted together. A writer is admitted alone and later readers cannot
pass it. Budget limits still apply. At admission, a subscription quota hold
can leave a child queued without an `agent_run` Job. Actual concurrency
depends on Host capacity, placement and leases.

The server Host and personal Linux Hosts reporting verified `bwrap-v1` support
can enforce read-only mounts. Unsupported Hosts fail closed. Enforced readers
can share ordinary [Location leases](../modules/hosts.md#location-lease-task-worktrees-and-git_after).
On a personal Host with verified read-only support and shared review enabled,
a primary `review_commit` review can also share the coordinator's existing
worktree key at the verified checkpoint. Regular Task worktree keys and
worktree keys for `execution_workspace` attachments stay exclusive even for readers.
Request read-only delegation through the Agent tool's access field. The Task
form has no toggle. Reports remain ordinary outputs. The Host can collect
and upload [review differences](../modules/hosts.md#review-diffs) without
creating a `remote_diff` artifact for the read-only Run.

In version-1 Location-backed Rooms, `review: {}` starts an independent code
review. `review.previous_run_id` requests continuity for the same reviewer,
in the same or a later coordinator turn. The previous review must have a verified Git
basis, an eligible session, matching identity and audience, and sufficiently
small known context. The new Run checks its own Git basis at launch. See
[isolated delegated execution](../modules/rooms.md#isolated-delegated-execution).

In those Rooms a serial writer can request the native session of the same
Agent's completed (or [interrupted](../modules/agents.md#interrupted-delegations))
Run using `workspace_access: "write"` and `continuation.previous_run_id`.
The previous write must have saved a checkpoint in the coordinator's same open
batch. Session reuse remains optional and Host placement and launch checks
still apply. The coordinator retains publication authority. An admitted Task
match can automatically continue that writer inside that open batch. Both also
work [across turns](../modules/agents.md#delegations-across-turns).
See [writer continuity](../modules/agents.md) and the
[Claude cache checks](../modules/runtime-adapters.md).

A restricted child can qualify when its current provenance summary matches
only the instructor's turn framing. The same checks apply to earlier work on
the thread. The claim rechecks the reserved workspace generation and exact
session before allowing delivery to omit an unchanged identity and rules
prefix. A fresh placement keeps the full prefix.

The coordinator creates every independent reader before yielding with
`agent.wait_for_results`. Children start only after the parent yields or
finishes. A successful live `agent.delegate` receipt returns the requested
`workspace_access` and sets `workspace_concurrency` to `isolated_workspace`
if the **parent** has a Location and `execution_workspace_version: 1`.
Otherwise it maps `read` to `shared_read` and `write` to `exclusive_write`.
`agent.list_runs` returns `runs[].scheduling` without prompts or results.
For every listed Run, even an isolated one, `scheduling.workspace_concurrency`
uses only the read/write mapping from its immutable contract. Older contracts
remain unchanged and missing access still means `write`. Neither the labels
nor queue status guarantee parallel execution.

For `scheduling.wait_reason`, Host `workspace` takes precedence. Queued Runs
then check `waiting_for_quota` before `waiting_for_turn`. Dependency waits
use their recognized scope or `waiting_for_dependency`. Only a remaining
generic `queued` wait can be refined for a delegated child with a known
parent and no current pending, claimed or running `agent_run` Job.
`waiting_for_parent` applies if the parent still holds an execution lock
or its status is neither hard-terminal nor `waiting_for_dependency`.
Otherwise the child shows `waiting_for_delegation_admission` under either
admission model.

A successful CLI dependency-wait receipt triggers an attempt-owned ACP cancel
after the response flushes, rather than waiting for the model to finish its
turn voluntarily. A five-second grace precedes the existing Host stop protocol,
bound to the launch nonce. Parent execution and workspace ownership remain held
until the runtime returns and cleanup finishes; dependency parking never calls
the logical Run cancellation path or admits children directly.

Reuse / Dependency Check: extends the existing protocol Zod schemas,
AgentGroup service/FIFO, Run/Room wait projection and Host reader/writer leases.
No dependency or migration is added; an external scheduler would duplicate
Rainver's existing admission and authorization authority.

**Artifact** — durable output produced by a run. Stored under the artifact storage root (`ARTIFACT_STORAGE_ROOT`, default `$RAINVER_HOME/storage/artifacts`). Exportable within the owning space. `storage_path` is always relative to that root.

**Proposal** — requested durable change. Created by runs; reviewed by humans; applied by `ProposalApplyService`.

## Runtime-neutral input contract

`RunOrchestrationService` computes a protocol-owned `run_input.v1` envelope
from the immutable Run contract, Run binding, and
permission snapshot. The envelope is not persisted as a second authority.

It carries the semantic instruction/task goal, canonical conversation
messages, direct/Workflow/upstream inputs, attachment references, optional
Project Folder access descriptor, output declarations, granted action subset,
and execution shape/risk/policy/budget references. It contains logical
references rather than physical Project Folder paths, credentials, rendered
private context, or raw file bodies. Secret-shaped keys and escaping declared
output paths fail closed during assembly.

The ACP execution path receives the typed envelope at the Host boundary;
runtime-specific file projection is owned by the Run Exchange lifecycle.

## Run contract snapshot

`runs.contract_snapshot_json` is written once when the Run is created and is
never refreshed from mutable Task, Automation, or Workflow configuration. The
snapshot is versioned as `run_contract.v1` and carries the source kind/id so a
later evaluation can distinguish a Task, Automation, Workflow, delegation, or
direct run.

Runtime request and routing outcome are separate. The immutable
`requested_runtime_profile_id` plus `runtime_profile_selection_source` record
the caller's intent. The current `runtime_profile_id`, `runtime_key`,
`model_provider_id`, runtime snapshot, and `route_decision_id` are selected
execution state. Public DTOs expose them with `selected_*` and
`active_route_decision_id` names. Routing and fallback retries may replace
selected state but never requested state; an explicit request remains a hard pin.

Route hints carry a runtime-neutral execution shape:
`conversational`, `structured_generation`, `agentic_files`, or
`code_execution`, plus required capabilities. (A parallel required-tools
channel exists and is reachable from a Task's `policy_json`, but nothing
populates the candidate side, so declaring one rejects every candidate; see
[ROUTING.md](ROUTING.md).) File/code shapes require a runtime that declares
file access. An explicit Runtime Profile remains a hard pin but must still pass
capability, tool, sandbox, trust, credential and shape filters. Fallback
chains contain only candidates that passed those hard filters; the selected
Profile/runtime key/Provider and decision id are recorded as route evidence.

TaskRun creation copies the Task contract and project binding. Automation fire
copies the automation's validated contract configuration. Direct runs get a
null-contract direct snapshot. When Task, Automation, and Workflow carriers
overlap, creation-time explicit precedence selects the highest-precedence cap;
without precedence the strictest cap wins. The snapshot records both the
declared carriers and the effective budget plus its resolution trace.

Agent Runs have no default wall-clock execution budget. An explicitly set
`max_duration_seconds` (Space run budget, Task, Plan node, automation or
workflow target, experiment `timeout_seconds`) resolves into the contract like
any other cap and is enforced per execution attempt, as is a dispatch's
`timeout_ms`; the shorter applies, and a Run that reaches it is stopped
through the normal stop path and fails with the non-retryable `run_timed_out`
(`runs/runTimeLimit.ts`). A new Task sets none by default. AgentVersion
`max_run_time_seconds` remains historical metadata and never caps execution. `max_runs` is resolved from the immutable budget source
precedence and enforced for Task, Automation, and Workflow/plan coordinator
admissions before dispatch. Plan child Runs carry `root_run_id`, so one
workflow fire is counted once rather than once per child; historical source
executions must remain below the cap,
`max_attempts` caps physical attempts for this logical Run, and `max_cost` is
enforced against the sum of `token_usage_events.estimated_cost_usd` before a
retry. The snapshot is exposed by the Run read model, while Task API mappings
expose the source contract fields.

Managed chat usage records cost at the same per-provider-call boundary as its
provider-reported token counts. The amount is pi-ai's catalog-derived total,
rounded to the ledger's eight-decimal USD precision. `cost_accuracy` records
`catalog` for a successful catalog lookup (including a genuine zero) and
`unknown` when no price is known; `cost_details_json` retains the
input/output/cache breakdown plus `source: "pi_ai_catalog"`, but does not
duplicate the accuracy classification. Anthropic's
`cache_creation_1h_input_tokens` is retained as a
priced subset of `cache_creation_input_tokens`; it is never added a second time
when deriving total tokens. `usage_accuracy` describes token evidence only.
CLI Run observations aggregate internal model calls where the runtime's ACP
prompt result does (`metadata_json.cli_usage.usage_scope =
"run_attempt_aggregate"`). Codex 2.5+ reports whole-turn deltas; missing or
unverified Codex identities have `unknown` scope. Only the current wrapper
contract is implemented; an unrecognized diagnostic scope is shown as unknown.
`usage_updates_used_total` is only the sum of context occupancy samples, which
may repeat or reset, never token spend or processed context volume. Actual
wrapper/native identities and per-model versioned IDs are recorded separately
from installation identity; `default` is not a concrete model. If the
runtime does not report a call count, the writer records zero as the numeric placeholder plus
`metadata_json.request_count_known=false`. Reads treat old `local_cli` rows
without affirmative count evidence as unknown too; no historical rows are
rewritten. The usage API's `request_count` sums only confirmed calls and
`unknown_request_count_events` reports incomplete coverage. Event DTOs carry
`request_count_known`, and the UI shows unknown or a lower bound and withholds
per-call averages while coverage is incomplete. Managed per-call observations
and transcript observations retain their existing counting contract.

CLI observations attach numeric diagnostics and generic attempt dimensions to
the same usage ledger: ACP requests sent (not internal model calls), runtime
occupancy/capacity, the accepted Delivery estimate and allocation buckets,
and whether the turn resumed the thread's vendor session. Attempt id, outcome,
and task/delegation/handoff purpose are filterable dimensions. When the canonical
Run attempt number is available, its number and initial/retry classification
are retained too; a missing number is not guessed. Provider-backed
CLI calls remain metered at the proxy only. These diagnostics do not change
pricing, quotas or authorization and contain no prompt or transcript bodies.
The Usage page expands these details separately from cumulative reported token
buckets. Cache creation's one-hour bucket remains a subset, not extra input.
Unknown custom models and CLI, embedding, or rerank paths remain uncosted rather
than falling back to a second local pricing engine.

After acquiring the execution lock and before resolving credentials, context,
or a sandbox, dispatch revalidates the instructing user's active Space,
Project, and Room membership. A bound Project Folder must also still be active,
belong to that Project, and remain execution-enabled; disabling it revokes
future execution even for an already queued Room turn.

When multiple sources occupy the effective `max_runs` precedence tier and
declare the same effective cap, admission locks and checks every such source;
the Task admission path performs this resolution before inserting either the
Run or its `task_runs` link. A dispatch check repeats the same source set from
the immutable snapshot, so inherited Automation/Workflow limits cannot first
fail after Task admission has already consumed a run count.

Source execution counts combine the owning domain's durable link
(`task_runs`/`automation_runs`) with immutable Run snapshots and deduplicate by
logical root Run. This lets a Plan child consume an inherited Task or
Automation allowance without creating a false domain-owned link, while every
child in the same Plan execution still counts as one admission.

Every budget source carrying a cap is validated before admission: Task,
Automation, and Plan IDs must resolve to a current-space record, Workflow IDs
must resolve to an approved version under an active Workflow Asset whose
version scope is valid in the current Space and allowed by the parent Asset's
ownership/user-override rules, and missing or foreign references fail closed. A direct Workflow Run
uses the same transaction for source validation, advisory-lock admission,
execution-control snapshot, Run row, and initial attempt; a rejected cap therefore
cannot return a queued Run that will fail only when dispatched. Dispatch
repeats invalid-source detection and turns a malformed historical snapshot
into a failed Run rather than treating it as zero prior executions.

RunStep records the coarse execution spine of a run:

| Step kind | Meaning |
|---|---|
| `run_created` | Run row created |
| `queued` | Run created, not yet started |
| `runtime_selected` | Runtime adapter resolved |
| `adapter_started` | Runtime adapter began execution |
| `adapter_completed` | Adapter returned a result |
| `artifact_created` | Artifact persisted from run output |
| `proposal_created` | Proposal created from run output |
| `validation_started` | Worktree validation commands started |
| `validation_completed` | Worktree validation commands completed |
| `completed` | Run completed |
| `failed` | Run failed; sanitized error captured in step |
| `cancelled` | Run cancelled |

The step kinds are the `ck_run_steps_step_type` CHECK in
`server/src/db/schema/runs.ts`.

RunSteps are **best-effort evidence**. Their writes are caught and swallowed apart from critical writes (run terminal state, memory, policy rows). A RunStep write failure must not poison the run's terminal state commit.

## RunEvent Taxonomy

RunEvent records the structured phase-level evidence spine of a run:

| event_type | Meaning |
|---|---|
| `context_compiled` | Event name stays `context_compiled`. Current Agent Runs record accepted Runtime Context Delivery and Invocation Snapshot evidence |
| `runtime_selected` | Runtime adapter resolved; sandbox level decided |
| `credential_granted` | Credentials resolved for adapter |
| `sandbox_created` | Server-prepared working directory recorded. A daemon Run does not write this event; its directory belongs to the daemon |
| `policy_checked` | Runtime-reported policy check for a tool call |
| `adapter_invoked` | Adapter.execute() called (status=running) |
| `adapter_completed` | Adapter returned; status succeeded/failed/cancelled |
| `artifact_ingested` | Produced artifact paths ingested |
| `patch_collected` | Code patch proposal collected; one per run attempt |
| `validation_started` | Worktree validation commands started |
| `validation_completed` | Worktree validation commands completed |
| `proposal_created` | Proposal created from run output |
| `evaluation_created` | RunEvaluation appended |
| `run_finalized` | RunFinalization completed or failed |
| `chat_completed` | Conversation turn reply completed |
| `delegation_requested` | Agent group child-run delegation requested |
| `delegation_policy_denied` | `run.spawn_child` blocked a child-run delegation |
| `delegation_queued` | Child run created and queued for dispatch |
| `delegation_started` | Delegated child run started and the group delegation moved to running |
| `delegation_completed` | Delegated child run reached a terminal state and the group delegation result was projected |
| `action_invoked` | `SystemActionDispatcher` began a registry action call after exposure checks |
| `action_completed` | Registry action call returned a success or model-visible failed tool result |
| `assistant_message_completed` | Runtime reported a completed assistant message |
| `tool_call_started` / `tool_call_completed` / `tool_call_failed` | Runtime reported a tool call's lifecycle |
| `approval_requested` / `approval_resolved` | Runtime reported an approval request and its resolution |
| `artifact_produced` | Runtime reported a produced artifact |
| `output_validation_completed` | Run output validation completed |
| `provider_compacted` | Provider compacted its session context |
| `warning` / `error` | Runtime or orchestration warning / error |
| `state_transition` | Runtime-reported state transition |
| `egress_refused` | The Run's egress proxy refused one or more network requests |

The event types are the `ck_run_events_event_type` CHECK in
`server/src/db/schema/runs.ts`.

RunEvent statuses: `pending`, `running`, `succeeded`, `failed`, `skipped`, `warning`, `cancelled`.

**RunEvent vs RunStep:** RunStep is the coarse lifecycle replay spine. RunEvent is the structured evidence spine used for classification. RunEvent references RunStep, Artifact, Proposal — it does not replace them.

**Append-only:** RunEvent rows are never updated or deleted. `event_index` is MAX()+1 scoped to `(space_id, run_id)`, allocated under a per-Run PostgreSQL transaction advisory lock (`PgRunRepository.appendRunEvent`). Two writers append to one Run at once — the orchestrator's runtime event sink and a tool call's own HTTP request through `SystemActionDispatcher`. Do not append without that lock. Unserialized MAX()+1 collides on `uq_run_events_space_run_event_index` and drops an event. RunStep keeps the documented MAX()+1 distributed-writer risk.

**Best-effort writes:** `RunOrchestrationService.appendRunEventBestEffort()` wraps instrumentation points in a try/catch that swallows the failure. A RunEvent write failure must not poison Run terminal-state commits, artifact persistence, proposal creation, or evaluation creation.

**Never stored in RunEvent metadata:** raw credentials, stdout/stderr content, full rendered context text, full patch body, raw private memory text, complete file contents.

### Registry actions and Room tasks

Agent tool calls dispatch through `SystemActionDispatcher` and
`SystemActionGateway`; see [SYSTEM_ACTIONS.md](SYSTEM_ACTIONS.md). Registry
visibility, run/profile capability exposure, and call-time policy
enforcement are separate gates. Side-effecting calls use the canonical tool
call id as their idempotency key. Best-effort `action_invoked` /
`action_completed` RunEvents carry safe summaries and PolicyDecisionRecord ids;
their persistence failure does not block or roll back the action. Required
PolicyDecisionRecord persistence remains the fail-closed audit boundary.

Autonomous Agent conversation state and multi-turn execution belong to the
external ACP runtime session on the selected Host. Runtime requests for
Rainver-owned actions return through `SystemActionDispatcher` and
`SystemActionGateway`, which remain the validation and authorization
authorities. Bounded single-purpose model work stays in ProviderTask and does
not create an Agent tool loop.

Room dispatch reuses the canonical session -> queued Run -> orchestration
pipeline. A Room is project-bound and may own multiple Conversations. A
Conversation draft is opened by an explicit user action; its execution-context
service resolves and displays the Agent roster, Host, CLI installation, Primary
Workspace, and attachments before initialization. The first message is
accepted only for that initialized Conversation. Every human message then
opens exactly one `agent_run_group` collaboration task; recipient Runs persist
the Room session, Project, trigger message, task group, and the message sender
as `instructed_by_user_id`. For an ordinary Host resume, the queued Run
also holds a pending prompt marker. The Worker resolves the vendor session
and composes the prompt under the same locks that admit the Run to execution.
Only the committed claim supplies the adapter's resume target. See
[Room message send](../modules/rooms.md#message-send-transaction).
Terminal top-level results are projected back into
the Room Conversation, while task trace and lifecycle evidence remain
available on the canonical Run/group read surfaces.

Draft CLI choices come from the same canonical Host execution-target projection
used by Project Settings: the daemon-reported installations are selectable for
each visible Agent and compatible managed workspace or active Project Location.
An Agent runtime profile is an optional reusable suggestion, not a prerequisite
for displaying a Host installation. A matching enabled profile is reused; if
none exists, initialization materializes one in the same transaction that pins
the Conversation. The Agent's default profile is the first preference; a sole
saved compatible profile is preferred over merely detected alternatives. The
user must still confirm the Host/CLI/Primary draft before the first Run.

Each Conversation × Agent has one pinned runtime binding and one host thread.
Initialization snapshots the selected profile's model/provider and runtime
configuration/policy onto the binding; later edits to the reusable profile do
not silently alter an existing Conversation.
The Conversation execution context owns the single Primary Workspace: a
managed workspace is keyed by Conversation, while a Location Primary and any
Attached Folder Locations are concrete same-Host bindings. Attachments carry
grants that are evaluated for each later Run. A configured Room Profile supplies
its CLI on the selected Host. A new Conversation can use a different authorized
Folder on that Host. Existing Conversations keep the Primary Workspace on their
Host thread when the Profile's directory preference changes.
Attachments leave the working directory unchanged. Any selected Host,
including the built-in server Host, may honor an explicit read
or write grant. Server-host Locations remain confined to the managed workspace
root, and the Host namespace enforces the grant's bind mode; the grant does not
bypass that containment boundary. A Location that becomes stale remains usable
by an initialized Conversation that already pins it as Primary or attachment.
A healthy vendor session resumes only its own Conversation × Agent thread.
Changing the Host or Primary Workspace requires a new Conversation. A CLI
change on the same Host and workspace starts a new native session. Vendor
state remains a disposable cache rather than a replay authority. Ordinary
Conversation × Agent threads are exclusive. Independent version-1
Location-backed delegations use separate Host threads outside the ordinary
continuity index, even for the same Agent. There is no Room-owned runtime
thread or Room Folder fallback.

RunStep error/metadata is filtered by `server/src/modules/runs/evidenceRedaction.ts` before persisting. Raw credential values are never stored in RunStep rows.

## Actor Identity on Execution Evidence

New audit, event, and RunStep surfaces carry actor identity via `actor_ref` (structured reference). Actor kinds (the `actors.actor_type` CHECK): `user`, `agent`, `system`, `automation`, `connector`, `integration`, `service`, `job`.

Existing Run and Proposal rows use separate nullable `*_user_id` and `*_agent_id` fields. New surfaces use `actor_ref`. These fields are not migrated in bulk; new records use actor_ref.

## Canonical Runtime Path

- **Canonical runtime registry:** `AgentRuntimeDefinition`s are built from the
  code-owned definitions in `server/src/modules/runtimeAdapters/`. One
  `AcpRuntimeAdapter` and shared `AcpController` execute Agent Runs; definitions
  supply runtime-specific command, installation, login, backend and capability
  facts. Runtime identity does not select a parallel protocol loop.
- **CLI copies:** installed on an execution host, never on the server. The
  host card installs, logs in, upgrades and rolls back a managed copy; the
  built-in host is instance-admin gated, a paired machine is its owner's.
- **Run authority:** server `runs` owns run execution, stop,
  top-level run read/status/trace, post-run evaluation/finalization, the
  internal `POST /internal/runs/execute` port, server execution locks, and
  `agent_run` job dispatch (the server entrypoint runs the worker loop).
  The agents module owns `POST /agents/{id}/runs`. The server authorizes, plans and snapshots Runtime
  Context Delivery before sending its semantic content through ACP. Project
  Folder paths and workspace mounts remain Host-owned; artifact/proposal
  materialization and finalization remain Server-owned.
- **Agent execution:** `runs/remoteHostCliAdapter.ts` resolves the selected
  Agent Profile and Host installation, launches the ACP runtime through the
  daemon, and consumes ACP events. The built-in Server Host and paired Hosts
  share this boundary. The Runtime Context Gateway Delivery is projected into
  ACP's single user-prompt channel: a follow-up that is only the person's new
  message goes through verbatim (adapter Run control and attachments follow
  under their own marked headings, `modules/runtime-context.md`), and
  section labels are added only when the
  Delivery also carries instructions or reference material; tool grants
  remain independently enforced by the Server gateway. Persistent Host-thread
  cursor state follows the same opaque ACP session id. `runtime_native` login
  state stays on its execution Host. An eligible ModelProvider backend uses an
  expiring proxy lease; its API key never enters the runtime process.
- **Isolation:** the built-in host's daemon runs inside `sandbox-runner` and
  builds a bubblewrap namespace for each Run. A paired trusted host executes
  natively, except for two kinds of Run: an explicit read-only Run, and a
  writable Run with a read-only attachment. On any platform
  these need a bubblewrap namespace, which takes a Linux Host with verified
  support (`bwrap-v1`); without it they are refused, never run natively. Their
  egress profile decides about the network
  ([personal namespaces](../modules/hosts.md#personal-namespaces)). Verification
  commands have a condition of their own (below). The daemon resolves all
  physical workspace/profile paths. There is no application-server CLI
  subprocess fallback or server-prepared CLI worktree/Run Exchange. Diffs and
  output files are uploaded as artifacts; execution can modify the selected
  workspace before review.
- **Version selection:** dispatch selects an installation the daemon reports.
  One current version per runtime key per host, with one kept behind it as the
  rollback target; there is no instance catalog and no per-Space policy.
- **HostExecutionPort:** `HostDaemonExecutionAdapter` represents every Agent
  dispatch, with its actual Host kind and Location or managed-container
  identity. Bounded ProviderTask calls do not enter this Agent execution port.
  Folder-less Agent Runs require a managed execution workspace; they do not
  fall back to an application-server temporary directory.
- **Verification:** `command_run` executes the server's recipe on the host
  holding that workspace; file-existence and Git checks use the same channel.
  Each command has a minimal environment. On the built-in host, and on a paired
  one if any attachment is `read`, it gets a namespace of its own or does not
  run: no network, the main workspace writable, `read` attachments read-only.
  Otherwise a paired host runs it natively, with the machine's network. What the
  host answers decides the result of a recipe command: a nonzero exit code, its
  time limit or its output limit is `failed`; no answer or any other error the
  host reports is `error`, even if the time limit was met too. A file or Git
  check without a usable answer, such as one that ran out of time, is `error`.
  See the
  [verifier catalog](VERIFICATION_ENGINE.md#deterministic-verifier-catalog) and
  the [host command's answer](../modules/hosts.md#ordinary-host-command-answer).
  [Development verification](../modules/hosts.md#development-verification) is a
  separate mechanism. Terminal Task projection is shared.

Do not add a second Agent execution loop to the agents module — Agent definition
and Profile management remain separate from ACP dispatch.

### Runtime delegation boundary

System-level delegation runs through ACP Agent Runs inside an
`AgentRunGroup`: `agent.delegate` and `agent.wait_for_results` are exposed
through the Rainver work surface and policy boundary. A runtime may also create
runtime-internal subagents, which are not represented as Rainver Agent Runs and
do not receive independent Run attribution. The CLI and its effective runtime
configuration govern whether it can start native subagents. Rainver observes
the ACP events that the adapter emits. Effective trust derives from the
execution target and owner.

### Containers and Agent-triggered budgets

In a Room conversation, every turn Agents set going is charged to the person
turn that started it. Work a person's own Room turn authorized has no total
handoff or turn limit: it is counted and reminded, and bounded per turn and by
the protections below. The implementation is `rooms/delegationBudget.ts`
(`defaultRoomDelegationBudget`, `personAuthorizedRoot`,
`noteRoomDelegationUsage`), `agentGroups/collaborationReminder.ts`
(`postWorkReminder`), `rooms/discussionService.ts` (`delegationBudget`,
`agentOriginContinuation`, `chargeContainer`, `containerTurns`) and
`agentGroups/service.ts` (`spawnCounts`, `chargeDelegatedChild`).

- **One container per person-originated turn.** The person's message opens a
  group, which is the shared container for its delegation and continuation
  chain. The default depth is one. With N active delegatable Room Agents
  excluding the coordinator (at least one), its stored budget is
  `max_fanout`/`soft_max_fanout` 10 × N and `hard_max_fanout` 20 × N.
  Explicit `delegation_budget` passed internally by the server takes
  precedence (there is no user-facing Room budget parameter); each subgroup
  may narrow but never widen the container bound. Ordinary multi-recipient
  turns and discussions remain serial. Delegated siblings follow
  [Room admission](../modules/rooms.md#isolated-delegated-execution).
- **Person-authorized work: counted, reminded, never stopped on a total.** A
  container whose root Run is a person's own Room turn (`trigger_origin =
  'manual'`, no parent; `personAuthorizedRoot`) — outside a discussion —
  admits temporary delegations and task-collaboration handoffs with no
  cumulative delegation or Agent-turn limit, and its completions keep the
  person's cause however long the chain runs. Its stored hard bound limits one
  turn's children outstanding at once (a coordinator Run resumes after
  waiting, so its lifetime count is not one turn). Three admitted children in a
  row without a result (a degraded child that replied is a result) close
  further fan-out and end the person's cause for the completion, which still
  reports. Under the container row lock, each admission compares the
  cumulative count with protocol `COLLABORATION_REMINDER_THRESHOLDS` (25, 50,
  100, 200, then each doubling) and the stored `reminder_notified_through`; a
  crossing — or a jump across several — posts exactly one non-blocking Room
  notice under a stable `<container>:delegation:reminder:<n>` (or
  `…:collaboration:<epoch>:reminder:<n>`) key that is never written twice.
  Continuation, automation and scheduled roots are never upgraded to this; a
  continuation never becomes `manual`.
- **Measured delegation usage.** On child settlement, the Room checks
  provider-reported local Run events for the same conversation and immediate
  parent across all its delegated children and attempts. The first notice
  starts at 100,000 output tokens or 20 million cache-read tokens. The larger
  fraction of its threshold determines a single reminder level, doubling
  thereafter. A jump posts only the highest level reached. These notices and
  the delegated ACP tool-count warnings do not stop work or estimate the
  remaining subscription allowance.
- **Bounded containers.** A container not rooted in a person's own turn keeps
  the cumulative bounds: temporary fanout counts all admitted delegations
  across its branches, its turn limits are twice the soft/hard counts (one
  child turn and one completion turn per delegation), both reach
  `decisionCore` in the `run.spawn_child` context, requests above hard are
  denied and audited without consuming capacity, and the first crossing of
  soft records one visible Room notice plus a flag on the container.
  Preflight and execution recheck under the container row lock; replaying an
  already admitted tool call charges nothing again.
- **Discussions and continuations.** Completion turns inherit the original
  container's bound fields, never a fresh allowance. Emergent discussion
  waves use the scaled hard turn limit; explicit discussion round, participant
  and spend caps still apply — person-authorized accounting does not widen a
  discussion. Agent-started research results carry their `origin_group_id`
  and charge this same chain. Human-started work opens a new container.
- **Explicit task collaboration.** A coordinator can declare exactly one open
  Project Task and one or more fixed participants from the other active Room
  members — nothing else: a mode, cap or reminder request is refused (422),
  never converted. There is no separate numeric participant cap and nothing
  for a person to confirm. Agent declarations cannot change an active
  collaboration (409). Handoffs and charged turns are counted and reminded as
  above, never a stop. An authenticated human manager can explicitly change
  participants through `room.collaboration.update_participants`; it does not
  change the Task, coordinator, offsets, history or already charged usage, it
  compares the expected participants under the container lock, requires
  active Room membership and Project writer authority, records a mandatory
  policy decision and a visible Room notice in the same transaction, and is
  unavailable to Agent tools. It validates pinned group membership and the
  current Room roster and refuses removal while that member has an unfinished
  delegation. Once that Task is `done` or `cancelled`, the coordinator may
  explicitly declare another open Task in the same container, including on a
  completion turn. Either the original turn or its coordinator completion can
  first declare after temporary delegations, rooted in the person's original
  manual Room turn; accounting begins at declaration. Each declaration
  records delegation/turn offsets, `declared_at` and its reminder progress;
  prior consumption, failure streaks and cancellations cannot consume or stop
  the new Task's declaration, and previous declarations remain in
  `collaboration_history` for audit. Delegations retain their collaboration
  Task id; a prior Task's late result remains charged to the container
  without being counted as the new Task's turn. Task holds, three consecutive
  children without a result, pause (resumable), stop or coordinator
  cancellation (terminal for the declaration), lost access, depth one and
  per-turn outstanding fan-out prevent admission. Only one stored shape is
  read; anything else fails closed (`collaboration_budget_invalid`).
  Migration `0024` converted once only the earlier records that release's
  strict schema accepted; one it refused stays as it was and fails closed. See [rooms.md](../modules/rooms.md).
- **An explicit discussion's caps.** A discussion a person opens is bounded by
  its round cap (default 3 open, 2 debate; one turn per Agent per round, at
  most 5 participants), and on priced Runs by a spend cap (default USD 2);
  its `turns_used` counts only what Agents started on their own (delegations
  and their results), which draw on the scaled hard turn ceiling. The
  Manager's closing turn is outside the round cap and inside the spend cap.
  Subscription Runs are bounded by rounds and by the account's window, with
  Agent-triggered admissions held at the Space's reserve line
  ([modules/rooms.md](../modules/rooms.md), Discussions).

### Runtime capability declarations

The spec fields `subagent_support`, `structured_output`, `checkpoint_resume`,
`cancellation_reliability`, `observability_level`, `side_effect_level`,
`data_exposure`, and `baseline_trust_level` describe registry-known runtime
behavior used by runtime selection and UI. Such declarations describe product
capability, not the enforcement installed for a specific Host Run. Planned
runtimes are not executable merely because a registry entry exists. Routing
trust must be based on controls actually enforced by current dispatch code.

The runtime execution lifecycle uses this external-call pattern:

1. Open short transaction → write run setup state → commit.
2. Call runtime adapter **outside** the transaction.
3. Open short transaction → write result or failure → commit.

## Runtime Policy Gates

Actual runtime execution must use the [policy service](../../server/src/modules/policy/service.ts)
and call `enforce()` before sensitive actions. Proposal application uses
`enforceProposalApply()`. Business code must never call `computeDecision()`
directly to authorize or perform an action. [Policy and Privacy Boundaries §4](../../docs/POLICY_AND_PRIVACY_BOUNDARIES.md#4-enforcement-enforce--enforceproposalapply)
documents both read-only simulations, Automation preflight and Deep Reading
cancellation eligibility. Neither simulation writes a `PolicyDecisionRecord`.

Run orchestration checks runtime policy and prepares context as follows:

1. **`runtime.execute`** — [Run execution](../modules/policy.md#wired-enforcement-points)
   checks this gate before credential resolution, Runtime Context Delivery
   preparation and ACP dispatch. A grant in `permission_snapshot_json.policy_grants`
   with `approval_code=policy_requires_approval_runtime_execute` satisfies this
   gate alone. Otherwise `enforceRuntimePolicy` calls `enforce()`. The request
   context contains only `runtime_key`, `command_source`, `risk_level` and
   `required_sandbox_level`. Audit metadata repeats all except `risk_level`,
   which the decision carries.

   The current [built-in rules](../modules/policy.md#stateless-engine-rules)
   and registry default do not produce `require_approval` for this request.
   `enforce()` attempts one best-effort audit for a blocked decision.
   For DENY, a returned `error` (such as an [audit failure at critical risk](../../docs/POLICY_AND_PRIVACY_BOUNDARIES.md#wired_direct-actions)),
   or an approval request without a decision, orchestration raises
   `RunPreparationError` and attempts to mark the Run `failed` with
   `policy_denied_runtime_execute`.

   If the enforcer returns `policy_requires_approval` with a decision,
   [orchestration](../../server/src/modules/runs/orchestrationService.ts)
   raises `RunApprovalRequiredError` before `claimRunExecution`. The handler
   passes the decision's risk to `markRunWaitingForReview` and returns
   `waiting_for_review` without checking the update result. The
   [repository](../../server/src/modules/runs/repository.ts) updates only
   `running` Runs. For a still-`queued` Run it returns `null` and leaves the
   row unchanged. The reported status alone establishes neither a persisted
   pause nor the ability to resume.

2. **`runtime.use_credential`** — decided by `authorizeCredentialSpend`
   **before** a server-owned ModelProvider key is fetched. The Run executor
   calls it before a built-in-host Run starts; the provider layer decides again on
   every managed-API turn, and proxy lease minting decides a paired machine. The
   resource is the selected ModelProvider in the Run's active Space; host-copy
   login is not a server-brokered CLI profile grant. Active-space grant
   resolution happens before secret material is loaded; missing or disabled
   grants fail closed. Cross-space credential → hard DENY (CRITICAL). A Run is
   decided on its root: a `manual` root → ALLOW; an `automation` or
   `autonomous` root → ALLOW only while the firing Automation holds an active
   credential grant, else DENY. DENY →
   `error_code=policy_denied_runtime_use_credential`.

3. **Memory retrieval** — [production acquisition](../../server/src/modules/runtimeContext/productionAcquisition.ts)
   applies the execution control snapshot and Work Context settings.
   The [Memory adapter](../../server/src/modules/memory/retrievalAdapter.ts)
   checks the Run's Space, viewer access and sensitivity.

4. **Delivery authorization** — the [Runtime Context gateway](../../server/src/modules/runtimeContext/gateway.ts)
   rechecks live authority, egress and selected sources before rendering and
   recording Delivery. [Run-scoped personal summaries](../../docs/POLICY_AND_PRIVACY_BOUNDARIES.md#run-context-isolation)
   require separate grant and content checks.

   Only [Automation preflight](../../docs/POLICY_AND_PRIVACY_BOUNDARIES.md#automation-policy-preflight)
   simulates `context.inject_memory` and `context.render_for_runtime`.
   A non-allow result fails that preflight (422). Neither action authorizes
   retrieval or adapter dispatch.

Context assembly also freezes each selected item's owner and visibility and
updates the Run's `context_taint_json`. Materialization treats that summary as
an output ceiling: cross-owner inputs produce selected-user outputs and require
owner-approved `egress_review` before Space-wide publication. This is a durable
data-flow boundary, independent of adapter behavior or prompt compliance.

5. **`run.spawn_child`** — called by `AgentGroupRunService` before creating a
   delegated child run. The service proves same-space group membership, active
   group/member/agent status, parent-run agent identity, root lineage, and
   capacity limits. Public HTTP callers may post room messages, but child-run
   creation is initiated by authorized agent runtime output such as
   `agent.delegate`; callers may not directly forge agent-origin child-run
   spawns. Audit write failure is fail-closed and rolls back child-run creation.

Each applicable gate must be satisfied before its operation. No secret material is resolved before `runtime.use_credential` passes. Adapter dispatch requires an authorized Delivery. As described in step 1, a non-allow result from `runtime.execute` stops dispatch before the execution claim.

**artifact.persist** — [Run materialization](../../server/src/modules/runs/materializationService.ts)
returns early from `materializeAdapterResult` if Run context taint contains
a sensitive plugin read. The same applies to private deep reading and Reading
method generation (truthy `deep_read` or `reading_method_generation` in the
Run contract's `workflow_input_json`). In each case the method returns empty
`items` before copying files or calling `artifact.persist`.
It returns one error only if at least one of `produced_artifact_paths`,
`exchange_artifact_paths`, `output_json.artifacts`, `output_json.proposed_changes`
or `output_json.activities` is a nonempty array. Otherwise `errors` is empty.
This early return applies only to adapter-result materialization.

For other adapter results, the service checks relative paths, lexical
containment and regular-file status for
`produced_artifact_paths` and `exchange_artifact_paths` (`run_exchange`).
It copies each file to Artifact storage and reads and hashes the copy
before calling `insertArtifact`. File requests start at `space_shared`.
Inline `output_json.artifacts` require content, use a null storage path
and accept `private`, `selected_users` or `space_shared` (the fallback).

`insertArtifact` [derives visibility](../../server/src/modules/runs/contextTaint.ts)
before policy. Non-instructing owners in Run taint force `selected_users`.
Otherwise the narrowest of request, Run and taint wins. The default enforcer
calls [`enforce()`](../../server/src/modules/policy/service.ts) with the Run
as actor, the new Artifact ID and [output metadata](../../docs/POLICY_AND_PRIVACY_BOUNDARIES.md#wired_direct-actions).
The gateway evaluates hard invariants within that check. The service
attempts an audit for each decision. A failed write leaves DENY and
REQUIRE_APPROVAL blocked and turns ALLOW into `error` (`fail_closed`).
Only ALLOW reaches the Artifact INSERT.

If `insertArtifact` throws, the file caller tries to remove just the target
copy and ignores removal errors. Earlier failures such as reading the copy
fall outside that cleanup. For `selected_users`, grant inheritance or owner
grants can fail after INSERT, so a row may remain even if cleanup succeeds.
Both callers report `output_artifact_materialization_error` for the failed
item and collection continues.

## Runtime Credential Resolver

`server/src/modules/providers` resolves server-owned ModelProvider and managed
subscription credentials. Host daemons link CLI copy login state into isolated
Agent profiles. CLI login is not resolved through the server credential grants.

- Resolves credentials through active-space grants: ModelProvider API keys from
  encrypted user-owned `Credential` rows. Host CLI login is resolved on the
  host holding the installation, not through those grants.
- Runtime adapters must not read `ANTHROPIC_API_KEY` or `OPENAI_API_KEY` from
  the ambient environment.
- Raw credential values are never stored in RunStep fields, artifact content, or logs.
- Managed Claude and OpenAI Codex subscription providers use encrypted DB OAuth
  credentials through the same server authority but remain owner-only and
  outside credential pools. Near-expiry refresh is serialized with a database
  row lock before pi-ai receives the in-memory access token. CLI login state is
  neither read nor modified by this path.
- `server/src/modules/runs/evidenceRedaction.ts` redacts sensitive
  content before persisting runtime evidence.

## RunStep Replay and Failure Diagnosis

`GET /api/v1/runs/{id}/trace` is the reconstruction endpoint and the read
path for ordered RunStep records; there is no separate steps endpoint. It
aggregates the safe replay spine for a run in one response: Run,
AgentVersion, RuntimeAdapter, ModelProvider, safe Invocation Snapshot metadata,
RunSteps, RunEvents, Artifacts, Proposals, parent, and children. It does not
inline artifact content, raw rendered context text, raw system prompt text, or
secret material.

This allows:
- Identifying which step failed and reading the sanitized error.
- Tracing artifact/proposal creation back to the step.
- Reconstructing a coarse run summary without raw adapter logs.

RunSteps are retained indefinitely (no auto-purge).

## Artifact and Proposal Linkage

- Artifacts carry `run_id` (FK to producing run).
- Proposals carry `run_id` (FK to producing run) when created from run output.
- `Proposal.payload_json["provenance_entries"]` links back to the ActivityRecord or run that produced the proposal.
- `PgArtifactRepository.resolveStoredFile` rejects paths escaping the artifact storage root or inside the sandbox root (`SANDBOX_ROOT`).

## Artifact Path Safety

`Artifact.storage_path` is always relative to the artifact storage root. Export never serves files outside artifact storage root. Missing file returns 404, does not leak host path.

## Run Lifecycle

```
queued → running → terminal → finalized
                       ↘ supervisor retry → queued → running → terminal → finalized
queued → running → waiting_for_dependency → queued → running → terminal
```

**Terminal** means runtime execution has ended (status: `succeeded`, `failed`, `degraded`, `cancelled`, or `orphaned`).

`waiting_for_dependency` is a non-terminal parked state for AgentRunGroup runs
that called `agent.wait_for_results`. The worker releases the execution lock and
the lifecycle projector requeues the same run after every declared dependency
run reaches a hard terminal state. A person's message requeues it earlier for one
read-only turn that ends in the same wait
([Rooms](../modules/rooms.md#a-message-for-a-coordinator-that-is-waiting)). A Room recipient parked behind the earlier
recipients of the same message enters it *before* its first dispatch (scope
`conversation_serialization`, never routed, no runtime snapshot yet), which
`ck_runs_execution_shape` (`server/src/db/schema/runs.ts`, baseline migration `0000`) admits alongside `queued`;
such a run is admitted with the prompt it was dispatched with rather than a
continue instruction (`modules/rooms.md`).

**Finalized** means the canonical materializer has reconciled durable
runtime-output delegation, `PostRunFinalizationService` has performed
deterministic evaluation and Supervisor handling, and the Run is **settled**:
every settlement reconciler — hard-terminal Host-thread release, automatic model
handoff, Plan graph, Workflow graph, managed Experiment outcomes, then each one in
`runFinalizationReconcilerRegistry` (project work, autonomy, follow-up Tasks,
Reading method generation and method-pair trials, Source material processing,
information briefings)
— has completed and `settled_at` is set. A reconciler that fails does not
stop the others; it leaves the finalization unsettled with its key and error
code, finalization answers `settlement_pending`, and the worker sweep
(`resumeUnsettledRuns`, backing off to at most an hour) finalizes again, which
runs only the reconcilers not yet completed. Settlement never re-runs the
Agent, a model call, or output materialization: a terminal Run's job retry and
the sweep both reach finalization of the existing attempt. Owed settlement is
not a failed `agent_run` job: the job still finalizes the chat turn and enqueues
the terminal domain reconcilers, once,
and the sweep finishes settlement on its own; any other finalization failure
fails the job before those steps, and its retry runs them. The finalization
read model separates the two: the Agent finished, and `settlement.status` is
`settled` or `pending` with a `settlement_pending:<reconciler>` reason code.
Recovery also finalizes managed Experiment Runs whose terminal outcomes were
never projected, including cancellation and Job exhaustion before dispatch.
Evolution signals, the `run_finalized` audit event and cost estimates stay
best-effort extras outside the gate.

Before finalization, the A2 Verification Engine evaluates declared
deterministic checks, those about the workspace through the execution host that
holds it, and persists attempt-scoped `verification_results` (keyed by run,
attempt number, verifier type, and verifier version; reads return the current
attempt's rows). The execution path emits `validation_started` and
`validation_completed` RunEvents. The verifier is server-owned and uses
`ValidationRecipe`/Project Folder Execution Config command declarations plus Run contract
checks; it executes argv without a shell and bounds command time. The result
rows, not the runtime exit code, are the completion evidence for declared
checks. `manual_review` and `model_judge` return `skipped`. A skipped result
cannot make a run pass. Do not implement `model_judge` with the same model
that generated the output.

Automation should create Runs and call `POST /runs/{id}/finalize` after the run reaches a terminal state. Do not call internal evaluation services directly.

## Materialization Finalization — Canonical Post-Run Boundary

`RunMaterializationService.finalizeRun` is the canonical entry. It replays
runtime-output delegation idempotently, then invokes
`PostRunFinalizationService` for evaluation, task bridging, Supervisor policy,
and the durable completion gate. A later cancellation of a review hold, or a
new required settlement step, can add work to a previously settled record;
the next pass records that work and any failure durably. API, worker, recovery, and explicit
finalization use this same entry. A PostgreSQL session advisory lock keyed by
space, Run, Attempt, and finalizer version serializes the evidence-writing
boundary, preventing concurrent recovery/API calls from creating duplicate
evaluations before the finalization uniqueness check. Contenders use
`pg_try_advisory_lock` on short-lived dedicated lock connections; an
unacquired contender closes that connection and returns
`finalization_in_progress` immediately (HTTP 409 for explicit finalization).
The job defers completion without consuming an execution retry; recovery
skips busy Runs and continues its pass. Lock ownership consumes no
business-pool connection needed by finalization dependencies.

### API

Person Run controls (`stop`, `abandon`, `resume`, `execute`, `finalize`,
`quota-recovery`, `live-input`) are operation-core commands (`runs/operations.ts`,
SYSTEM_ACTIONS "Agent and Room commands"): each takes a required
`Idempotency-Key`, answers an identity receipt, and runs process/Host/finalization
work only after its transaction commits. `POST /runs/{run_id}/execute` records the
Run's `agent_run` Job; the worker executes it (the request no longer runs the Run).

- **`POST /api/v1/runs/{run_id}/finalize`** — finalize a terminal run after the
  command commits; idempotent, and owed finalizations are also swept.
- **`GET /api/v1/runs/{run_id}/finalization`** — latest `RunFinalization` for the run.
- **`GET /api/v1/runs/{run_id}/finalizations`** — all `RunFinalization` records, newest first.
- **`POST /api/v1/runs/{run_id}/resume`** — human-approved requeue for a
  `waiting_for_review` Run; policy pauses resume the same attempt, while a
  Supervisor terminal hold starts a new explicitly authorized attempt and
  returns the held attempt to the terminal outcome it had before the hold.
  The requeue and its `agent_run` job are written in one transaction, and a
  policy-pause approval answers 409 while the Run's execution lock is still
  held (the pause is written before the executor releases it), because a job
  queued under the lock ends as a duplicate and leaves the Run `queued` with
  nothing to run it.
- **`POST /api/v1/runs/{run_id}/abandon`** — human-reviewed abandon path that
  records a cancelled terminal outcome.

Every command on a Run — execute, stop, finalize, resume, abandon — passes one
authorizer (`runs/runCommandAuthority.ts`): the Run is visible to the caller,
and the caller is its owner or the person who instructed it. A resume that
grants a policy pause's approval is the exception: an approval is decided by
approval authority over the risk the gate recorded (`roleMayApproveRisk`, the
same table proposal apply uses), not by owning the Run.

The finalize endpoint is the single write surface.

### What finalization does

1. Replays durable runtime-output delegation with stable idempotency keys.
2. Creates one `RunEvaluation`.
3. Bridges the evaluation to the Task: `PgRunRepository.bridgeTaskEvaluationForRunEvaluation` creates one `TaskEvaluation` bridge row when a `TaskRun` link exists, and otherwise records `no_task_run_link` as a skipped reason.
4. Creates one `RunFinalization` row with `status=completed`.
5. Awaits Supervisor handling, then settles: every settlement reconciler must complete before `settled_at` (the completion gate) is set; a failure leaves settlement owed for the sweep, and finalization answers `settlement_pending`.
6. Appends one `run_finalized` `RunEvent`.

When a Run has declared checks, finalization also includes the verification
summary in `RunEvaluation.evidence_json`; failed/error results map to the
`validation` layer and incomplete evidence cannot be classified as passed.

### What finalization does NOT do

- Does not mutate Run status outside the canonical Supervisor decision; that
  decision may requeue the logical Run or move it to `waiting_for_review`.
- Does not write MemoryEntry, Policy, ProjectFolderExecutionConfig, ValidationRecipe, Capability, Artifact, or Proposal.
- Does not create RunReflection.
- Does not create learning proposals.
- Does not auto-apply anything.
- Does not call an LLM.
- Does not execute validators; validator execution belongs to the pre-cleanup
  Verification Engine boundary.

### Idempotency

Repeated calls to `POST /finalize` for the same `(run_id, attempt_number, finalizer_version)` return the existing completed `RunFinalization` without creating additional `RunEvaluation`, `TaskEvaluation`, or `run_finalized` event rows. A pass that wrote its `RunEvaluation` and then failed before the `RunFinalization` row is retried by reusing that attempt's evaluation (`getRunEvaluationForAttempt`) rather than appending a second one. Under the lock, every path re-reads the Run and checks the current physical attempt before writing evidence or resuming supervision. A queued successor cannot inherit the prior attempt's terminal snapshot; an earlier finalization replay returns its existing record without settling a newer attempt. The Supervisor carries the evaluated attempt number and compares it again under the Run row lock, including when a later attempt has also failed. It rolls back a decision whose hold did not take effect. A later physical attempt has a different attempt number and is finalized independently.

Settlement checks the attempt again after Supervisor handling. If supervision
has already committed a successor, the older finalization performs no domain
reconciliation; the successor's own finalization settles its outcome. This
also covers a successor that finishes before the earlier finalizer returns.
The superseded finalization still closes its own completion gate, with no
remaining domain reconciliation owed by that attempt.

### Non-terminal rejection

Calling `POST /finalize` on a non-terminal Run (including `queued`, `running`
and `waiting_for_review`) returns HTTP 422. Internally, recovery may replay
owed settlement for a `waiting_for_review` Run with an existing current-attempt
finalization. A policy pause without that record remains ineligible; replay
neither approves the hold nor starts another execution attempt.

## RunEvaluation — Deterministic Harness Evaluation (Internal Primitive)

`RunEvaluation` is the canonical record for deterministic harness-level evaluation of a completed Run.

### Design principles

- **Append-only.** Each run finalization evaluation creates a new row. Existing evaluations are never deleted or overwritten. `GET /runs/{id}/evaluation` returns the most recent row.
- **Classifier-version auditable.** `evaluator_version` (e.g. `harness_eval.v1`) is stored per row, so classification history is preserved across version upgrades.
- **Harness-boundary evidence only.** Uses Run.status, the error codes in `error_json`/`output_json`, the evaluated attempt's RunSteps and RunEvents (plus unstamped rows), and the Run's verification results. No LLM-as-judge. No parsing of vendor CLI internal tool calls.
- **RunEvent as primary classification source.** RunEvent structured `error_code` fields are the canonical classification input for patch, artifact, adapter, and materialization event evidence. `output_json.materialization_errors` is never parsed as classifier evidence — it is a debug/summary field only.
- **Materialization outcomes are RunEvent-covered.** `RunMaterializationService` returns materialization items and failures. `RunOrchestrationService` emits `artifact_ingested` / `proposal_created` RunEvents for each output JSON artifact and proposal success and failure. Runtime output text persistence emits `artifact_ingested` on success and failure. All materialization error codes map to the `tool` failure_layer via `EXACT_ERROR_CODE_MAP`. Activity materialization failures are represented as artifact_ingested warning events with metadata_json.kind="activity" to avoid expanding the RunEvent enum.
- **Evidence-only for CLI runtimes.** Local CLI runtimes are black-box at the harness. No internal tool-call trajectory is reconstructed from stdout/stderr.
- **Verification results are authoritative for declared checks.** The engine
  persists bounded result summaries before sandbox cleanup. RunEvaluation
  consumes them and remains a classifier, while TaskEvaluation projects the
  verification summary and failed/incomplete checks into its checklist and
  known issues.

### RunStep adapter_started semantics

`RunOrchestrationService` creates an `adapter_started` step and later marks it succeeded/failed via `updateRunStepStatus`. There is no required separate `adapter_completed` step, and evaluation does not read adapter step state.

### Classification pipeline

Only terminal Runs are evaluated; finalization rejects a non-terminal Run first.
The classifier (`ts_post_run_finalization.v1` in `rule_trace_json`) collects
error codes, deduplicated, from RunEvent `error_code`s, the `error_code` or
`code` of `error_json` and `output_json`, and failed RunSteps' `error_type`.

**A. failure_layer / failure_reason_code** (first match wins):
1. The first collected code in the exact error-code map
   (`server/src/modules/runs/finalizationService.ts::EXACT_ERROR_CODE_MAP`)
   gives its layer and reason.
2. A Run with declared verification checks maps to `validation` with
   `verification_missing` (no results), `verification_failed` (a failed or
   error result) or `verification_incomplete` (a skipped result).
3. Any other collected code → `unknown`, with the first code as the reason.
4. Otherwise both are null.

**B. outcome_status / trajectory_status**:
- `succeeded`:
  - reason `verification_missing` or `verification_incomplete` → `unknown` / `insufficient_evidence`
  - verification summary `failed` → `failed` / `incomplete`
  - verification summary `incomplete` → `unknown` / `insufficient_evidence`
  - any other failure reason → `partial` / `incomplete`
  - no failure reason → `passed` / `acceptable`
- `degraded` → `partial` / `incomplete`
- `failed`, `cancelled`, `orphaned` → `failed` / `incomplete`

No rule assigns `trajectory_status = unsafe`. A cancelled Run that carries the
`run_cancelled` error code maps to `orchestration / run_cancelled`.

### Canonical error-code mappings

`file_access_adapter_requires_worktree_policy` → `policy` (not `sandbox`; exact map runs first).

Materialization error codes → `tool` failure_layer (all via exact map):
- `produced_artifact_ingestion_error` — produced artifact path ingestion failure
- `runtime_output_artifact` — runtime output text persistence failure
- `output_artifact_materialization_error` — adapter output_json artifact spec failure
- `output_proposal_materialization_error` — adapter output_json proposed_change spec failure
- `output_activity_materialization_error` — adapter output_json activity spec failure
- `code_patch_collection_error` — worktree patch collection exception

### What evaluation does NOT do

- Does not write MemoryEntry, Policy, Proposal, Capability, ProjectFolderExecutionConfig, or ValidationRecipe.
- Run finalization does not create RunReflection; task-level evaluation is created through the task evaluation bridge.
- Does not mutate Run, Artifact, or Proposal rows.
- Does not auto-apply any Proposal.

## Evolvable-Asset Evaluation Harness

The evaluation harness applies the Verification Engine to an
`evaluation_cases` fixture's stored baseline output and a system-produced
candidate run's stored output for comparison. Cases may be created directly with an
explicit read-only fixture or from a visible successful/degraded Run whose
latest `RunEvaluation` passed. The case records its input, expectation,
verification recipe, baseline version, and source run; sensitive fixture data
is sanitized and bounded before persistence.

`POST /api/v1/evolution/assets/:assetId/versions/:versionId/evaluation-cases/:caseId/execute`
requires a `candidate_run_id` and creates an `evolvable_asset_evaluation` job
(core command `evolution.asset.evaluation.execute`: the queued evaluation run
and the Job intent commit in the operation transaction under the asset lock).
The worker re-reads that run's durable output after validating its visibility,
terminal status, passed post-run evaluation, and exact candidate-version pin.
It then evaluates candidate and baseline outputs with
`verification_engine.v1`'s output-checking core, stores structured scores,
check evidence, and regression blockers in
`evolvable_asset_evaluation_runs`, and updates the candidate's latest
evaluation summary. Every write is settled under the Job's current claim
(`lockCurrentJobClaim`) and the Job's Space, so a reclaimed or superseded
attempt writes nothing; the result and the candidate's `eval_summary_json`
commit in one transaction. The Job has two attempts and the verification is
pure (no outside I/O or spend), so a failed first attempt leaves the run
non-terminal and the retry evaluates again; `failed` with an
`evaluation_executor_error` blocker is recorded only on the final attempt.
The job does not execute a candidate from `input_json`
inside the evaluation job; the candidate run must already have been produced
by the normal run authority. The evaluation job is read-only and has no shell,
network, or write-capable connector authority. Unsupported checks produce an
error/failed evaluation and never a pass.

Promotion proposals embed a database-derived evaluation summary and a policy.
The default is `warn_only`, so promotion can proceed with a visible warning.
The caller may request `hard_gate`; additionally, high/critical-risk assets
automatically switch to hard-gate after five active evaluation cases. The
applier re-queries evaluation rows and only accepts a passed
`verification_engine.v1` evaluation created by the evaluation-case executor.
Proposal payload summaries are evidence, not authorization. Public metadata
recording cannot forge a passed engine evaluation.

### Asset scopes, content binding and references

- **Built-in baseline.** A `system` asset or version is release content. Only
  the startup catalog sync writes it (`prompts/builtins.ts`), with no Space,
  and it owns the `system` production deployment ref. No Space role creates,
  promotes to, deploys to, pins or rolls back `system` scope (403), and the
  database refuses a Space row in `system` scope or a `system` row with a
  Space (`ck_evolvable_asset*_system_*_placement`). A Space customizes a
  built-in by its own Space, Project, Agent or personal versions, which
  resolution prefers to the baseline; sync never touches them.
- **A version keeps its scope.** Promotion approves a version where it lives;
  the proposal's target is only where its pin or deployment ref lands.
  `versionServesScope` (`evolution/assetAccess.ts`) decides which targets a
  version may serve: a built-in one every Space, a Space version its Space
  and that Space's Projects, Agents and people, a Project, Agent or personal
  version only itself. Pins, deployments and promotion targets share it.
- **Content is bound.** The server computes `content_hash` (canonical JSON,
  or the named `content_ref`); callers cannot set it. Content changes only in
  `draft`; statuses move forward only (draft → candidate → testing, any of
  them → archived), so a changed version is a child version. An evaluation
  run records the `candidate_content_hash` it judged and a promotion proposal
  the `candidate_content_hash` it proposes. The applier locks the version,
  counts only evaluations of that hash, and approves only while the version
  is still candidate/testing with that hash (409 otherwise).
- **`deprecate_previous` keeps what is still used.** After the promotion
  moves its own pin and deployment ref, earlier approved versions of the same
  scope are deprecated unless an active pin, an active prompt deployment ref,
  an Automation that is not archived pinned to it
  (`config_json.workflow_resolution = 'pin'`), an unfinished Run
  (`workflow_version_id`) or an unfinished workflow execution still names
  them. Pins and prompt deployment refs are written under the same asset lock
  the promotion holds and re-check the version there, so none can land on a
  version a concurrent promotion is deprecating. Those stay approved and are reported as
  `kept_referenced_version_ids` until their owners move the reference. A
  finished execution is history, not a live reference.
- **Rollback steps back once.** A prompt deployment ref written by a rollback
  records `rolled_back_from_ref_id`. Another rollback without `version_id`
  from such a ref answers 409, because the default target is the ref just
  left; naming the version rolls back to it.

## TaskEvaluation — Task-Level Evaluation Bridge

`TaskEvaluation` records task-level evaluation results. It is downstream of `RunEvaluation` and populated via the task evaluation bridge.

### Evaluation layers

| Layer | Class | Scope | Append-only |
|---|---|---|---|
| Harness | `RunEvaluation` | Per-Run, deterministic, harness-boundary evidence | Yes |
| Task bridge | `TaskEvaluation` | Per-Task, mapped from RunEvaluation | Yes |

### Design principles

- **Append-only.** Each task evaluation bridge call creates a new row. Old rows are never overwritten or deleted.
- **Task ↔ Run source of truth is `TaskRun`.** There is no `runs.task_id` column; all task-run linkage checks use `TaskRun` rows.
- **RunEvaluation bridge.** The task evaluation bridge maps an existing `RunEvaluation` to a new `TaskEvaluation` row during finalization when `TaskRun` linkage exists — do not call it directly from API routes.
- **Does not mutate Task.status.**
- **Does not write MemoryEntry, Policy, Proposal, RunReflection, or any learning object.**
- **Invoked by finalization.** `POST /runs/{id}/finalize` enters
  `RunMaterializationService.finalizeRun`, which invokes
  `PostRunFinalizationService` to orchestrate RunEvaluation and the
  TaskEvaluation bridge. There is no separate public API for creating
  TaskEvaluation bridge rows from a Run.
- **ValidationRecipe is an input/criteria source.** It flows in at the top of the execution loop alongside `ProjectFolderExecutionConfig` and informs `RunEvaluation` classification. It is not downstream of `TaskEvaluation`.

### Evidence artifact linkage rule

| Creation path | Evidence source | TaskArtifact required |
|---|---|---|
| Bridge (`PgRunRepository.bridgeTaskEvaluationForRunEvaluation`) | Artifacts linked to the evaluated Run via `Artifact.run_id` | No |
| Manual (`PgTaskRepository.createTaskEvaluation`) | Caller-supplied `evidence_artifact_ids` | Yes — all IDs must be linked through `TaskArtifact` |

When a manual task evaluation also supplies `run_id`, that run must be linked to
the task through `TaskRun`, and each evidence artifact must be linked through a
`TaskArtifact` row whose `run_id` matches the evaluation run. Bridge rows do not
create `TaskArtifact` rows as a side effect.

### Deterministic mapping from RunEvaluation.outcome_status

| outcome_status | score | recommendation | confidence |
|---|---|---|---|
| `passed` | 1.0 | `accept` | 1.0 |
| `partial` | 0.5 | `review` | 0.7 |
| `failed` | 0.0 | `retry` | 1.0 |
| `unknown` | null | `needs_evidence` | 0.3 |

`evaluator_type` is always `run_evaluation_bridge` for bridge-created rows.

### RunReflection

The `run_reflections` table exists. Run and task finalization do not write it, and no server module inserts a row.

### Learning Loop Apply Path

Accepted proposals are applied through `ProposalApplyService`.

**Supported apply types (from reflection):**
- `follow_up_task` — the proposal is always drafted, carrying the Run's
  context taint, its egress requirement and its preview flag. When the Run
  succeeded **and a person asked for it**, `tasks/followUpTaskReconciler.ts`
  applies it at finalization through the same accept path a click uses, so
  there is no card to approve
  ([ADR 0017](../decisions/0017-authorization-by-cost-not-authorship.md) §2):
  a Task inside the Project they are working in commits nobody to anything and
  is closed in one action. An unattended origin, a failed Run, a dry run, an
  unapproved egress owner or an instructing person whose role cannot apply a
  medium-risk proposal all leave the card exactly where it was. It is applied
  at finalization rather than at materialization because everything that makes
  the output provisional — staging, verification, the preview flag — is
  decided after the output is read.

**Unsupported apply types (remain pending-only):**
- A proposal type with no registered applier fails closed on acceptance with `UnknownProposalApplierError` (422) and the proposal stays `pending`. Legacy capability install/update/enable/disable appliers are removed; migration `0004_remove_capability_layer` supersedes their pending proposals with a reason. Skill review and original-package binding retain their registered appliers.

Automation manual and schedule-triggered fire commit single-attempt
`automation_fire` Jobs through one domain admission/intent owner. The keyed
manual core command commits intent/audit/receipt together; the scheduler commits
intent and exact-slot advancement together. The existing worker invokes the
target registry and current Run owners after rechecking configuration/version,
people, permissions, autonomy and trusted claim; target transactions and actual
external boundaries recheck them again. Started unknown work is never retried.
See [Automations](../modules/automations.md) for the HTTP 202 and private result
contract. Created Runs continue through the existing runtime gates. The `/automations` UI supports agent-run, maintenance, and
versioned Workflow targets. Workflow targets carry `workflow_asset_key`,
`workflow_resolution`, optional `workflow_version_id`, and `input_json`;
scheduled Workflow targets are pinned for reproducibility. Each fire creates a
`WorkflowExecution` and `automation_runs.workflow_execution_id`; it does not
create a Plan or `plan_review`. Schedule automations can carry same-space
`AutomationCredentialGrant` pre-authorization. No external trigger is
implemented. No proposal type auto-applies without user acceptance.

### Runtime session and Run Detail Resume

- Runtime session checkpoint/fork/resume semantics are delivered through the
  CLI-conversation path; see the "Runtime session" section of ADR 0007 and
  [../modules/rooms.md](../modules/rooms.md). The Run Detail Resume action is a
  different thing: it resumes a `waiting_for_review` Run through the existing
  server endpoint and is not a runtime-session checkpoint.

## What this model does not include

- Full tool-call ontology (individual tool invocation records per step).
- Token-level traces.
- Sub-agent orchestration schema.
- Cost accounting per step (cost is recorded per provider call on the token ledger).
- Vendor-specific trace schema.


Background execution uses a bounded job worker pool rather than awaiting one
Run before claiming the next job. `JOBS_WORKER_CONCURRENCY` defaults to 8
(range 1–64). Each lane appends its numeric index to the worker pool's
`ts-job-worker:<uuid>` identity. Verification and preverification have one dedicated
lane each, and large link downloads (`file_link_download`), imports of files (`file_import`) and copies of files into another Space (`file_space_copy`) two together, so a slow address never
takes an ordinary lane. The covers of PDFs (`file_cover`) have one lane, so that one is drawn at a time. With them, claim identities are at most 53 characters, within the
`jobs.claimed_by` 64-character limit. Idle lanes with the same
claimable types share one timed claim probe. An enqueue wakes a matching lane, and a
successful claim wakes another for any backlog. Recovery and shutdown wake all lanes. `RunRecoveryLoop`
starts maintenance on its own timer and permits no overlapping passes.
Cancellation intent, terminal Task, orphan, waiting Room reply and settlement recovery each advance a bounded
cursor even when individual Runs fail. The sweep wraps at the end so both stalled and later Runs
get another opportunity without restarting execution.
A running Job starts its heartbeat before writing the start event, so a slow
event write does not leave the lease idle. If renewal confirms ownership was
lost before the handler starts, the worker skips dispatch.

A handler gets `(job, signal)`. The signal aborts with the reason `worker_stopping`, a
`JobDeferredError` that returns the attempt, when the worker is asked to stop, and with
`claim_lost` when the heartbeat finds that another worker owns the Job. A handler that
stops by throwing the reason is recorded accordingly; one that ignores the signal runs to its end
as before. After `claim_lost` a handler writes nothing more. Plugin handlers do not get it.

A failed attempt that met a passing fault waits before the next one
(`jobs/retryBackoff.ts`): 2 s doubled per attempt already spent, capped at 60 s,
with half of it random. Passing faults are transient database errors, and errors
marked `retryable: true` or carrying a provider `transient` or `rate_limit` class,
found through `cause`. A handler that wraps an error without `cause` hides it. A
`JobRetryError` keeps its own delay, other failures keep their schedule, and no
delay pulls a later `scheduled_at` forward. Backoff adds no attempts, does not
touch a cancelled or finished Job, and leaves the reserved stop-reconciliation
claim immediate. When recording a finished handler's completion meets a transient
database error, only that write is tried again (three times in all), before the
Job can go back through its handler.

Recovery is never awaited or scheduled by a business lane. The
Runs-owned recovery service restores missing cancellation jobs, reclaims stale
preparation and replays finalization/settlement, isolating each step and Run;
a pass running past ten minutes is logged, not abandoned. Shutdown wakes idle
lanes and stops scheduling recovery before waiting for active handlers and any
running recovery pass. A queued recovery pass is skipped if shutdown starts
before it runs. This removes
cross-session and cross-CLI queue serialization, while conversation dispatch
locks, host capacity (`BUILTIN_HOST_MAX_CONCURRENT_RUNS`) and checkout write
leases remain independent protections. A host waiting for capacity or a shared
checkout can still queue; separate vendor sessions do not isolate shared files.

### Isolated Conversation and delegation execution

ADR 0029 adds `execution_workspace_version:1` to new Project-Location contracts.
Host capability version 2 is required. Conversation owners and delegation owners
are independent of individual Runs; same-Conversation prompts still remain
ordered. After a parent checkpoint, independent children use distinct workspaces
and vendor threads, including repeated delegation to the same Agent. Existing
admission, budget, subscription quota and Host capacity gates remain authoritative.
The parent resumes only after child results have been adopted at a safe boundary;
only its completed result publishes to the original target.

Verification consumes execution refs, canonical cwd scope and private attachment
mounts. Candidate verification uses frozen read-only mirrors for the other
repositories. Host checkpoint order is persisted; a late reply cannot replace a
newer workspace head. Runtime profile cache identity is Agent × workspace UUID,
or Agent × integration-attempt UUID for bounded repair. Failed work is saved and
kept private; terminal Run status alone never publishes changes.


### Manual Source Job execution ownership

`sourceDispatchExecution` retains its existing single-attempt start/receipt
fence. Its callback now carries an invocation-scoped Job execution credential
(`jobs/effectAuthority.ts`) through asynchronous preparation. Actual guarded
Source fetch, provider embedding/rerank/chat HTTP and Host Source/Agent launch
consume it with a claim-conditioned `UPDATE jobs` immediately before sending.
This is the irreversible-start linearization point, on the same row that
`cancelJob` and stuck reclaim transition; no DB transaction waits for a provider.
The marker retains `source_dispatch=started` and adds `effect_started=true`.
A cancellation/reclaim that wins first prevents the late worker's send. A start
that wins first remains potentially indeterminate until the receipt; cancellation
cannot retract I/O. Further boundaries still require the live claim. Reclaim
settles a started dispatch failed/unknown even with unused attempts, never queues
another physical attempt. Busy release cannot clear an effect-started marker.

Host capacity queues capture the credential for the actual later launch; the
pending entry reserves capacity while the admission write waits, and a replaced
or cancelled launch never sends. Source broker callbacks entering from a socket
also capture the credential. It is sealed when the handler exits. A denied boundary permanently marks this
invocation as having lost execution: SDK error wrapping or retrieval degradation
cannot convert it into a successful dispatch receipt. A durable Job
handoff (`enqueue`/`ensureAgentRunJob`) consumes the credential on the enqueue
transaction's client, holding the parent Job row until the downstream intent
commits or rolls back. That intent is an admitted transfer to the existing Job/Run
lifecycle, not a provider call inside a transaction. The credential grants no
content, consent, approval, spend or secret authority and replaces none of those
gates. Retrieval, recipe/custom requests, Goal preview, manual extraction and
manual post-processing share this path; automatic Jobs keep their existing
lifecycle. No new queue, retry engine, schema or migration is introduced.

Agent Run callers that ensure an active Job serialize on the Space and Run
identity in PostgreSQL. The next caller reuses a pending, claimed, or running
Job under that identity.

### Job status reads

The Web Job Queue pages through Jobs by creation time and ID, both descending.
Changing the status filter returns to the first page. The list keeps the latest
response for the current page, filter and session. The active count and automatic
refresh are based on the displayed page. Polling waits for an outstanding list read before issuing another.
Manual refresh can supersede a read that has not returned. Event results and
errors are discarded after the row unmounts or the session changes.
Switching account or Space remounts the list. A cancellation completed
in the current session refreshes the filter currently shown.

Job list, detail and event reads are scoped to the requesting person in the
current Space. For Job types with private diagnostics, list and detail return
`null` payload and error fields, and events return the event type as the message
and `null` data. List and detail also return `null` for private results. Digest
backfill keeps its result summary visible on both routes while its diagnostics
remain private.

Jobs with domain-specific result reads also have `result: null` in both the
generic list and detail responses by default. For a completed Project Summary
Brief, the detail route returns the result only after validating it and
rechecking the requesting person's current access to its contributing Project
public summaries. The detail route returns 404 if the result cannot be released.

### Generic Job cancellation (`job.cancel`)

`POST /api/v1/jobs/:jobId/cancel` is the formal adapter of the core
`job.cancel` command (explicit Idempotency-Key, one policy decision, receipt
in the same transaction). Only the Job's own requesting person in that Space
may cancel it; other Jobs answer as not found. It keeps the queue's terminal
contract: only `pending` or `claimed` Jobs, in the single status-guarded
`cancelJob` statement, so a Job a worker has started (or that ended) is a
deterministic 409 and keeps its state. For a Run-backed Job (`agent_run`,
`provider_task_run`, `daily_capture_report`, and a model-planned
`research_query_evaluation`) the Run behind it is admitted as a terminal owner
before the Job row lock and ends `cancelled` in the same transaction as the Job
and its `status_change` event. The operation reads the queue's single
`RUN_BACKED_JOB_TYPES` registration, which also drives queue cancel, final
failure and reclaim. Worker, Job cancellation, daily report and Research
evaluation composition provide `runs/jobSettlement.ts` to the queue. It calls
the canonical Run terminal writer on the same transaction after the queue has
locked the backing Run. It preserves the active canceller and checks the
current Agent Job generation before ending that Run. Run finalization
(Task settlement) runs after commit on the committed state; if the process stops first, the owed-finalization sweep
completes it. A claimed Job's worker loses its claim-conditioned start; a Job
whose irreversible effect already started keeps the existing outcome-unknown
marker. The same statement marks a `research_query_evaluation` Job that has not
recorded any dispatch as safe to replace under a fresh key
([PROJECT_RESEARCH_CALLS](PROJECT_RESEARCH_CALLS.md#query-evaluation-job-owner)).
This is not Research or deployment cancellation, which keep their own
commands and semantics.

The standalone Jobs worker composes dedicated claim lanes and the domain
recovery pass in `composition/jobsWorker.ts`. The worker manages leases and
reclaims stuck Jobs before calling that pass. Code patch decisions, Research
turns, bundle decisions, Run live input, Host archives and Run recovery keep
their existing order and domain services. Gmail chat finalization uses the
configured Run policy to settle the delivery through Gmail's own release
transaction.
