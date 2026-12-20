# Task-first Agent Planning and Workflow Execution

Implemented separation: [ADR 0027](../decisions/0027-problem-engine-research-separation.md)
places method/round authority in [Inquiry](INQUIRY_PROBLEM_ENGINE.md) and
execution-call authority in [Research](PROJECT_RESEARCH_CALLS.md). Tasks retain
one Board status; Plan remains the execution graph of one source Task.



## Boundary

`Task` is a product goal. `Plan` is an Agent-generated dynamic execution path
for one source Task. A fixed Workflow Automation is a separate execution
domain and never creates a Plan.

```text
source Task → planning Run → task.plan.propose → PlanVersion → review → Plan execution
Automation → resolved Workflow Version → WorkflowExecution → node Runs
```

The server is the authority for graph validation, permissions, budgets,
approval, scheduling, evaluation, and reconciliation. The UI can request
planning and review results, but cannot create or revise a PlanVersion directly.

## Durable models

- `tasks.task_role` is `source` or `subtask`. A source Task may own one logical
  Plan through `plans.source_task_id`. Plan nodes are not Tasks.
- `plans` stores the aggregate and `plan_versions` stores immutable Agent
  revisions. `planner_mode` is always `agent`; an optional
  `reference_workflow_version_id` is context for the Agent, never the Plan's
  execution source.
- `plan_nodes`, `plan_node_dependencies`, and `plan_node_runs` store the
  bounded graph and its physical Run links. A node carries its A1 contract,
  risk, budget, assigned Agent, verification recipe, content hash, and explicit
  `input_bindings`. Bindings can read `output_text`, a JSON Pointer in
  `output_json`, or a durable Artifact from a direct dependency only.
- `workflow_executions`, `workflow_execution_nodes`,
  `workflow_execution_dependencies`, and `workflow_execution_node_runs` store
  an immutable Workflow definition snapshot, resolution trace, checkpoints,
  dependencies, and child Runs for one Automation fire.
- `automation_runs.workflow_execution_id` is the audit link for Workflow
  Automation fires. Automation does not write `plans` or `plan_review`
  proposals.

Plan nodes and Workflow Execution nodes are structural snapshots. After their
creation transaction, definition/contract fields (title, description,
dependencies, bindings, assigned capability/Agent, risk, acceptance criteria,
required outputs, and budgets) are immutable. Execution code may transition
only lifecycle fields such as `status`, `blocked_reason`, checkpoint proposal
references, and timestamps. A changed Plan definition requires a new
PlanVersion; a changed fixed Workflow requires a new Workflow Version and a
new WorkflowExecution. Editable product intent belongs only in `tasks`.

The schema is authored under `server/src/db/schema/`. The baseline migration
`server/migrations/0000_baseline.sql` creates these tables.

## Agent planning lifecycle

`POST /api/v1/tasks/:taskId/plan-requests` creates only a queued `planning`
Run. It links that Run to the source Task with `task_runs.role='planning'`,
copies the Task contract and optional Workflow reference into the Run context,
and grants only the Agent planning action. It does not create a Plan.

During that Run, the Agent-only `task.plan.propose` action submits a structured
`workflow_definition.v1` through `PgPlanRepository.createPlanFromAgent`. The
service derives Agent and planning Run identity from the current Run, checks
Task/Space ownership, loads inherited Space/Automation/Task/Workflow budget
sources only from server-owned settings and immutable snapshots, validates the
graph and budget sources, and uses the
planning Run plus tool-call id as an idempotency key. A repeated tool call
returns the existing PlanVersion.

The first proposal creates the Plan and Version; later Agent planning Runs add
the next Version. A source Task cannot have two logical Plans. Safe low-risk
graphs may be auto-approved; all other graphs create a `plan_review` Proposal
and keep their nodes blocked. Proposal application approves the Version and
unblocks nodes in the same transaction. A later Version supersedes the earlier
one and, with it, that one's still-pending `plan_review` Proposal, which could
never be applied. Human revision is a new planning Run,
not a direct `POST /plans/:id/revise` operation.

## Plan execution

The Plan read endpoints are:

- `GET /api/v1/plans` returns an array of visible Plans with current version
  counts, paged by `limit` and `offset`.
- `GET /api/v1/plans/:planId` returns Plan detail with the current version's
  nodes, or 404 when the Plan is missing or hidden.
- `GET /api/v1/tasks/:taskId/plan` is the Task Detail entry for the same Plan
  detail, looked up by its source Task. If the request reaches the read handler,
  the session and Space identity are resolved successfully, and the lookup finds
  no visible Plan, the response is HTTP 200 with a JSON `null` body. For example,
  this is the response for a readable Task with no associated Plan.

The Plan commands are:

- `POST /api/v1/plans/:planId/execute` for an approved Version
- `POST /api/v1/plans/:planId/reconcile` for owner/admin recovery

A Plan is read through its source Task. All three reads and Plan execution
require that the caller can read that Task. Execution of a Project Plan also
requires Project write access, the same gate as a Task-owned Run and an Agent
planning request.

Both POSTs are formal adapters of core commands (`plan.execute`, 202;
`plan.reconcile`) with an explicit Idempotency-Key, one policy decision and the
outcome receipt in the domain transaction. Execute locks Project → source Task
(share) → Plan, the order Plan revision and Task writers use, and rechecks that
the Plan did not move; re-executing an executed Plan with a new key returns the
existing coordinator (`idempotent: true`). Reconcile keeps the retained REST
contract: a Space owner/admin (which `canWriteProject` already counts as a
writer) who can read the source Task; it adds no active-Project gate, because it
runs the same domain function as recovery. The root coordinator's terminal
transition is admitted before domain locks, and the command runs the same
`reconcilePlan` the recovery scan and the `plan_checkpoint` applier use.
Neither command decides a Proposal: `plan_review`/`plan_checkpoint` decisions
remain with the canonical Proposal applier.

Execution creates a parked coordinator Run and `plan_node_runs` for ready
nodes. Every layer is scheduled the same way: a node without its own Agent runs
on the coordinator's Agent (the one execution chose, not necessarily the
planner), with the caller's `workflow_input_json` from the coordinator's
contract, and with the node title as its prompt unless the caller gave one.
It never inserts graph nodes into `tasks` or `task_runs`. The scheduler
waits for dependency completion, creates checkpoint Proposals when required,
and consumes the latest `RunEvaluation`: a terminal adapter success without a
passed evaluation does not complete a node. Finalization discovers the graph
from `plan_node_runs`, so route hints are evidence only, not the primary link.
Plan-level budget sources are inherited by each child Run. Node-local flat
caps use the owning Plan ID, while explicitly declared node budget sources are
persisted separately; admission occurs before Run/link creation under the same
transaction and counts inherited source consumption by logical root Run.

Before creating a ready child Run, the scheduler resolves every declared input
from the latest dependency Run whose evaluation passed. A missing required
input fails the node with `input_binding_unresolved`; optional missing input is
recorded as null. Resolved values and provenance are snapshotted on the
node-run link and Run contract. Artifact inputs use durable context attachments,
never another Run's sandbox path. This extends `workflow_definition.v1`
without changing its version because there is no deployed compatibility boundary.

Plan reconciliation schedules newly-ready nodes, verifies integration nodes,
and completes the coordinator only after dependency and output checks pass.
An integration node requires each dependency to be done; a Run-backed
dependency must also have a passed evaluation and valid outputs, while an
approval checkpoint or integration dependency has no Run and needs only to be
done.
Retries are represented by new Run attempts/finalizations while preserving the
same node-to-Run relation.

## Fixed Workflow Automation lifecycle

Workflow Automation resolves `pin` or `follow` to one approved Workflow
Version, snapshots the definition and resolution trace, then creates a
`WorkflowExecution`. Scheduled Workflow Automation must be pinned. Materialized
nodes and dependencies live only in the Workflow Execution tables. Workflow
checkpoint approval uses `workflow_execution_checkpoint`; it never uses
`plan_checkpoint` and never creates a Plan. The execution records its
responsible person once, at start (`workflow_executions.responsible_user_id`,
from `fireResponsibility`); every later reconciliation — after a checkpoint
approval, a Run's finalization, or a recovery pass — schedules node Runs as
that person. The checkpoint's approver is audit only: `reviewed_by` on the
proposal and `approved_by_user_id`/`approved_at` in the node's
`metadata_json`. An execution without a recorded person schedules nothing.

The shared execution behavior is exposed through `PlanExecutionService` and
`WorkflowExecutionService`; both use durable node-run
links and post-finalization reconciliation. The Automation fire transaction
commits the Workflow Execution, coordinator Run, child scheduling, and
`automation_runs` audit link together.

Workflow and Plan nodes may be Model (`leaf`), deterministic `action`,
integration, or approval-checkpoint nodes. An `action` node in either graph
runs through one executor (`execution/actionNodeExecution.ts`): the handler
`actionNodeHandlerRegistry` holds for its `metadata_json.action_key`, with its
attempts in `workflow_execution_action_attempts` or
`plan_node_action_attempts`, never an Agent Run. A handler registers the
graphs it can run in (`workflow_execution`, `plan_version`; research handlers
read their Workflow execution and serve Workflows only), and a Plan naming an
action no Plan-capable handler serves is refused when it is proposed
(`action_not_executable`). A Plan node's attempts are its `max_runs`. Model and Action failures create bounded new Run
attempts on the same node according to `contract_json.max_attempts`; retry does
not reopen a completed execution or add a graph cycle. A domain that needs to
project terminal Workflow status into its own aggregate registers an outcome
handler keyed by `workflow_id`. The generic Automations service never writes
the domain table directly.

An Action may return a `delegatedRunId` for durable asynchronous work that it
started. Its own system Run completes immediately, but the node remains
`in_progress` and links the delegated Run with role `delegated`. The delegated
Run's evaluated terminal outcome becomes the node outcome and authoritative
downstream output (`plan_node_runs` carries the same `delegated` role). Attempt counts include only primary node Runs, so delegated
work does not consume a retry attempt. If delegated work fails and the node
has another attempt, its audit link is retained as `delegated_superseded`
before the new primary attempt becomes authoritative.

Project Research uses this mechanism for every run kind. One immutable
execution-per-pass graph invokes the deterministic coordinator, waits on any
queued research model Run, and applies bounded subsequent stage Runs. Retry,
resume, rescan, and later observations create a fresh Workflow Execution;
they never add a cycle or reopen an old graph. A registered terminal handler
marks a linked Project operation failed when a pass fails. Projection writes
are guarded by the operation's `current_execution_id`, so an older pass cannot
overwrite the outcome of a newer authoritative pass.

Post-finalization reconciliation is the immediate path, not the only recovery
path. It is part of the Run's completion gate (`EXECUTION_MODEL.md`,
"Finalized"): a graph reconciliation that fails leaves the Run's settlement
owed, and the worker resumes it. Within one Plan pass, a node that settles without a Run (an integration
verdict, a failed input binding) readies the nodes behind it and can finish
or fail the Plan in that same pass, rather than at the next scan.
`ExecutionGraphRecoveryService` scans active Plan and Workflow executions
at startup and periodically, then idempotently reconciles each graph under its
aggregate row lock. Each scan is a bounded page that continues where the
previous one stopped and wraps after the last page, so a graph that is still
waiting cannot hold its place at the front and starve the rest. Per-graph
failures are isolated and emit deduplicated operational alerts.
A Workflow Execution pass differs on purpose: a node it settles without a Run
(integration, action, failed input binding) finishes or fails the execution
on the next pass, because Project Research advances its operation stage after
the pass returns and before its coordinator may finish. An execution whose coordinator Run
already ended outside the graph (cancelled, failed, orphaned) is included in
the scan and is closed (`cancelled` for a cancelled root, otherwise `failed`)
without scheduling anything under that root; like every other close, the
outcome is handed once to the workflow's registered outcome handler, so
Project Research projects a cancelled or failed coordinator as a failed stage. A paused Automation only holds
its in-flight execution: the pass schedules nothing, the scan keeps visiting
it, and it continues once the Automation is active again.

AgentRunGroup owns interactive, policy-gated dynamic delegation inside an
Agent Room. Plan and Workflow Execution own persistent, reviewable DAG nodes.
Neither mechanism creates, adopts, or reschedules the other's nodes.

## UI boundary

- Task Detail is the planning entry point: **Ask Agent to plan**, planning Run
  status, current Plan, review link, history, nodes, and node Runs.
- `/plans` is an Agent Plan review/index surface. It has no New Plan, raw
  definition, LLM prompt, or direct revision form. Plan Detail provides source
  Task, review, Execute, Reconcile, version, node, and root Run links.
- `/automations` manages fixed Workflow targets and shows recent Workflow
  Executions, root Runs, node progress, and checkpoints.
- Workflow asset/version pages manage version lifecycle, evaluation, promotion,
  and Automation references; they do not create Plans.

There is no Workflow Canvas in this scope. Automatic candidate-run launch is
still open; it selects existing candidate Runs rather than starting one
automatically. Runtime session
checkpoint/resume is delivered — see the "Runtime session" section of ADR 0007
and [../modules/rooms.md](../modules/rooms.md).

## P5-4 review replacement boundary

Agent replanning preflights its planning Run without locking, resolves all old
review Proposal ids, and admits their request keys before locking Run/Task/Plan
or changing versions. Superseding reviews, linked requests and old/new versions
roll back together. A concurrently created review outside that admitted set
conflicts and requires rereading; no late key or automatic retry is used.
Budget/graph/human-review rules and plan_checkpoint semantics are unchanged.
Pool-owned Plan and Workflow reconciliation additionally pre-discovers the
existing coordinator Run and admits its linked requests before Project/Plan/
version/execution locks. Original integration, graph scheduling and terminal CTEs
run through the same prepared transaction port; a failed publication/request
transition rolls the graph/root back. Action node savepoints recognize this
existing transaction brand as well as checked-out clients.

Canonical accept's true BEGIN owner now preflights visibility and prepares the
combined checkpoint/cascade Proposal and related graph Run request set before
Proposal/domain locks. Child transition calls reuse that exact admitted closure;
Plan/Workflow checkpoint appliers retain their domain/event/scheduling behavior.
Research-bound Workflow checkpoints include the related Project graph Run set.
Required Job/publication failures roll back checkpoint approval, graph/root and
request state together, with canonical failed-audit recovery after release.

Research start/reconcile/checkpoint/post-processing roots also prepare their
existing Project graph Runs before domain locks. Canonical Run insertion can
register a newly created Run on the actual transaction scope; terminal publication
checks it has no linked requests, rather than admitting keys after domain locks.
Membership growth for existing Runs still conflicts. General handler effects,
Evolution and production mapped-decision qualification remain separate; no new
mapping or automatic write retry is enabled.
