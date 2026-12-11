# Module: Automations

## Status

Implemented: manual and scheduled triggers; targets `agent_run`, `workflow`,
`knowledge_retrieval_maintenance`, `context_ops_review_cycle`,
`information_digest`; optional project
binding for `agent_run` and `workflow`. Native targets are declared by the
protocol-owned `AUTOMATION_TARGET_REGISTRY` and dispatched through a
server-owned handler registry. `autonomous_tick` is declared as a non-user-
selectable control-plane target with a working handler (observe-only and
bounded-launch modes; see [autonomy.md](autonomy.md)).

`information_digest` is also non-user-selectable. The scheduler's provisioning
sweep creates a default 07:00 UTC daily schedule for every subscribed reader
and active Project once an active non-Room attribution Agent exists. The
managed Personal Assistant is never eligible: native digest execution is not a
Room conversation. Reconciliation is idempotent, preserves an existing
schedule's cadence and timezone, and repairs only a stale attribution Agent
binding. A member may fire only
their own personal schedule; the Project form additionally requires Project
writer authority. Its handler performs deterministic ranking over already
annotated rows and does not invoke the attribution Agent.

Personal scopes also receive one system-managed Monday 06:00 UTC `probe`
operation. It rotates through a configured hard budget of uncovered code-owned
domains (three by default),
reuses a configured credentialed Brave Source connector when available, and
fills a standby pool. The 07:00 daily operation reads only that pool, so
external latency or provider failure cannot block delivery. Project scopes do
not receive the probe operation.

`autonomous_tick` is unreachable through the generic `POST /api/v1/spaces/:spaceId/automations`
body — `assertUserSelectableTarget` rejects it there by design, since that
endpoint accepts an open-ended `config_json` for a control-plane target with a
fixed shape and identity model. The activation path is the dedicated,
self-service `PUT /api/v1/spaces/:spaceId/automations/autonomy` /
`GET .../automations/autonomy` pair: any active Space member (`role >= member`,
not just admin/owner) enables, reads back, or reconfigures only their own
tick, scoped to their own identity and whatever Agent they can already reach
in the Space — the same reachability rule manual Run creation already applies
(Space membership plus `agent_id` existing in-Space; no extra per-Agent
ownership check). It is a per-`(space_id, owner_user_id)` singleton: enabling
twice reconfigures the same row rather than creating a second one. The
`ruleAutomation` policy rule allows a non-admin/owner role in three branches
only: a Project writer on an `agent_run` target in that Project, the
`autonomous_tick`-and-`actor_is_owner` branch (`role >= member`), and the
`information_digest`-and-`actor_is_owner` branch (`role >= member`; the
Project form also needs Project writer). The tick branch cannot reach another
member's tick.

The generic reads (`GET .../automations`, `GET .../automations/:automationId`,
`GET .../automations/:automationId/workflow-executions`) apply a read rule: a
personal (non-Project) Automation, an `autonomous_tick` included, is read by
its owner alone; a Project-bound one by a reader of its Project (its
`project_id` is not a read grant). A Space owner/admin reads none of another
member's personal Automations by role: the list and detail answer them the
**operations view** instead (`access: "ops"`, `automationOpsView`) — identity,
owner, target type, status and schedule, with `name`, `description`, the
prompt and the rest of `config_json`, the preflight snapshot and executions
withheld.

Only the owner changes an Automation's prompt, target, configuration, Project
binding, name or enablement (`PATCH`), because it runs as their work. Anyone
else is refused (404 when they cannot read it, 403 when they can), except
that a Space owner/admin may set `status` to `paused` or `archived` as a
stop-loss when the Automation is personal or its bound Project is active.
The repository rejects updates to Automations bound to archived Projects.
The stop-loss path preserves redaction in an operations-view receipt.
An administrator who owns a card in the operations view goes through the owner
update path. If they lack Project read access, the formal PATCH result gate
rejects the full receipt and rolls back the update. Firing runs the
Automation's content, so it needs reading it: a personal Automation is
fired by its owner, a Project one by a Project reader who also writes there.

The Space Automations page reads all pages of visible Project metadata and
uses the returned status to identify active and archived Projects. With
missing Project metadata, the card withholds bound actions. Run now and owner
edits require positive writer access to the active Project. Run now also
requires active Automation status, content access and the target policy above.
Owner status changes use the same target policy. The binding picker offers
active writable destinations and evaluates a move using the destination Project
(or the current Project for removal). Administrators can stop another
owner's eligible Automation in either view. Resume requires the owner's full
view and configuration authority. Binding and status writes are serialized per
card, and a successful update supersedes outstanding post-fire detail reads.

## Purpose

Automations are the user-facing objects that fire runs on demand (manual) or on
a cron schedule. Every automation-origin run goes through the same
enforce/preflight/policy path as a manual run.

Project attention receives an explicit audience from its caller. Personal
Pulse uses the Activity read policy and resolves authorized destinations.
Shared Room snapshots omit operational alerts matched by the canonical Activity
owner-only predicate, including Gmail matches, PhD opportunity updates and PhD
application reminders, before those snapshots are used in prompts.

Scheduled fire failures emit a deduplicated, owner-private `operational_alert` Activity
record so unattended failures appear in Activity Inbox. Alert persistence is best-effort
and never replaces schedule advancement or the originating failure state.

Source post-processing is not an Automation trigger. Source-level
summaries, evidence extraction, proposal creation, item marking, and per-source
cursors are owned by the Sources module. Its unattended agent runs use the
Sources-owned `job` execution origin and retain the user's rule/setup
authorization in the immutable run contract; they must not request an
Automation credential grant a second time. Ordinary Automation-origin runs
continue to require their own explicit pre-authorization.

## Scheduled execution standard

- For a new recurring automation, reuse the Automations scheduling and fire
  path. Prefer an existing `agent_run`, `workflow`, or native target. For new
  native behavior, declare the target in `AUTOMATION_TARGET_REGISTRY` and
  register its server handler. Use the existing scheduler, queued fire intent,
  and fire audit record. Reuse the existing owner, scope, and authorization
  checks so pausing or revoking access also stops future launches.
- Some recurring work already has a domain-owned entry point, such as Gmail
  delivery and Sources collection. Extend that entry point when it owns the
  trigger, state and authorization. Preserve the persisted execution provenance
  used by [Agent Work](agent-attention.md#reading-automation-and-result-presentation).
  A genuinely new scheduler-owned Agent launch path must explicitly record
  unattended provenance and integrate it with that shared classifier before
  release. Classify by durable origin and lineage, independent of job names.
- Verify that a routine execution stays out of Agent Work's current list and
  does not change its conversation's recency or unread state, that actionable
  reasons assigned to the viewer still surface, and that authorized history
  remains readable. Test manual fire separately when the target supports it.

## Owns

- `automations` rows (name, agent, optional Project Folder/project, trigger, config).
- `automation_runs` fire audit rows (`trigger_type`, preflight snapshot,
  `trigger_context_json` when a target needs structured audit context).
- `automation_credential_grants` pre-authorization for unattended schedule
  fires; archiving revokes. Credential spend reads the grant live, through the
  `automation_runs` row that links the fire to its root Run. Revocation stops
  queued Runs at lease mint and stops new proxy requests on a bound CLI launch
  that depends on the grant, including launches of derived Runs. The send
  admission holds the current grant through its commit. Requests admitted
  before revocation can finish.
- Cron due state in `scheduler_tasks` for `task_type='automation'`. Lists fetch
  schedule state for the selected Automation rows in one query.

## Trigger model

REST create, update and self-service autonomy configuration are formal keyed
core adapters (`automation.create`, `automation.update`,
`automation.autonomy.configure`). Strict protocol DTOs retain target-owned
recursive JSON config and the Service's size, depth, secret, target and preflight
checks. The typed web client unwraps receipts and accepts retry keys.
The Space create form uses the target registry's credential-grant flag for its
schedule notice. Only the Knowledge scan and Context Review Cycle expose their
respective packet options. A pending submission locks the draft. An explicit
retry of the same draft after a lost response, 5xx or in-progress receipt uses
the original key. A definite refusal, a changed submission or closing the
draft starts a new intent. The key stays in the mounted form and submissions
and callbacks are scoped to its Space and browser session.
`AutomationService.forConfigurationTransaction` binds configuration, schedule,
credential grants, policy audit and preflight to the core's transaction; mandatory
audit/receipt failure rolls these writes back together. Current authorization
runs before replay. Configuration authority discovers Project/Folder/Agent and
Workflow asset scopes before locking, uses the canonical content closure, pins
the referenced version/profile/Host rows, and refuses changed discovery.

`AutomationService.prepareFire` is the common manual/scheduler admission and
preflight path. `forFireAdmissionTransaction` prepares it on a caller-owned
transaction without executing a target. That entry shares the configuration
closure's Project/Folder/Agent/Workflow locks, pins the responsible person and
any actually used credential grant's granting person, and checks discovery
again under locks. Observe-only ticks do not require an unused grant's person.
The shared content closure pins all person roots before their membership rows.

`automation.fire` is a strict keyed core command and formal POST adapter.
It atomically commits a single-attempt `automation_fire` Job, mandatory policy
audit and core receipt. HTTP now returns **202** with the operation envelope's
`data: {space_id, automation_id, job_id, status: "pending"}`; no Run exists yet.
`GET .../automations/:automationId/fire-requests/:jobId` releases the result only
to the requesting person under current Automation/Project/Agent authority.
Generic Job payloads, results and event details withhold this private content.
The typed client exposes `requestFire`/`fireRequest`; its existing `fire` method
waits for the private result, preserving the Automation page's completed-target
feedback and configured-prompt versus supplied-prompt semantics. Reuse a key
when retrying the POST; an unknown outcome never issues a second POST.

The worker rechecks the saved runnable configuration, responsible/granting
people, Agent version/profile, resolved Workflow version, autonomy and policy.
It invokes the existing target registry and Run owners, with current admission
and the trusted Job claim held in each target's write/enqueue transaction and
rechecked immediately before external effects. No DB transaction spans external
IO. Native report/digest/probe/briefing and autonomy write owners participate in
the same invocation capability. Claim loss or a started-but-unreceipted outcome
never permits repeating work; the existing Job start fence and max_attempts=1
remain durable, and the private reader reports `unknown` separately from failure.
When a target or effect check throws after claim loss, the old worker reports
`skipped` and leaves the Job status, receipt and terminal events to the current
owner or recovery. If live authorization is revoked while the worker still
holds the claim, the worker records `failed` and appends a failure event.
The private reader shows a still-running Job as `pending`. When recovery marks
a started Job without a receipt as failed, the reader reports `unknown`. The
same POST key returns the original accepted receipt while the requester retains
authority.
A persisted effect receipt remains readable even if worker acknowledgement was
lost. New reads still require current access.

Scheduler sweeps commit this same intent and advance the exact due slot in one
transaction, deduplicating concurrent sweeps. Advancing (including after a
failed fire) is compared under the Automation row lock with the slot the
caller read; a slot another sweep or a reschedule already wrote is left as
written (`PgAutomationRepository.advanceSchedule`). The saved slot reaches the worker
so a delayed digest retains its original day. Scheduler and manual Jobs use the
same worker/target engine. Internal target execution uses that same domain
admission and effect owner. These adapters enable no approval mapping or B10
exception.

`trigger_type` is the enum of peer trigger kinds:

- `manual` — fired by a user via `POST .../fire`.
- `schedule` — cron in `config_json`; due state lives in `scheduler_tasks`
  (`task_type='automation'`, `next_run_at`/`last_run_at`); the
  `automation_scheduler` heartbeat sweeps `listDue` and fires. There is no
  per-automation registration into the scheduler — it is a poll/sweep model.
  A fire re-reads the Automation's status under its row lock in the
  transaction that queues its intent and again in the worker that creates its
  work, so a pause or archive committed after
  the sweep (or a manual fire) read the row stops it; schedule advancement
  re-reads the row too and leaves a no-longer-active schedule as the pause or
  archive wrote it.
There is no external or webhook trigger kind.

An update runs the target preflight only when the Automation will be active
and its runnable shape changes (config, Project, or the status turning
active). Pausing, archiving, or renaming never preflights, so an Automation
whose target stopped being runnable can always be stopped.

`trigger_type` is not the Run's `trigger_origin`. `fireResponsibility`
(`targetSupport.ts`) decides the origin and the instructing person from what
the fire carried, because ADR 0003 §5 reads both off the Run:

- a **manual** fire carrying a `prompt` or `instruction` is that person asking,
  so the Run is `manual`, instructed by them — the same Run they could have
  started against the Agent directly;
- a **manual** fire with nothing supplied runs the automation's configured
  prompt, which is the owner's work whoever pressed the button (an admin or a
  Project writer may fire another member's automation), so the Run is
  `automation`, instructed by `automations.owner_user_id`, exactly as the
  schedule stamps it. Who pressed it is the audit fact, kept in
  `automation_runs.triggered_by_user_id`;
- a **schedule** fire is always `automation`, instructed by the owner.

The `agent_run` and `workflow` targets stamp their Runs from that decision.
The retrieval-maintenance, context-ops and information-digest targets do not:
they stamp the firing person and a literal `automation`. Those Runs complete in
process, queue no agent turn and write no memory, and the person they name owns
the owner-private output. That stamp is not a gate.


## Native target authority

A user-chosen reusable process is a Workflow — an approved
`workflow_definition.v1` version. A maintenance or control-plane job that a
user only enables or disables is a registered native Automation target. The protocol registry records every target's kind,
selectability, Run fan-out, Project-binding requirement, credential-grant
requirement, enforcement point, and description. A frozen fixture pins its
count, order, and fields.

The server derives valid target types from that registry. Unknown targets fail
at create/update/fire, and a registered target with no active handler fails
closed. Fastify startup validates exact registry-to-handler coverage after all
domain modules register. Handler registration is upsert-by-key so module load
order and test resets cannot leave stale one-shot registration state.

Automations owns the `agent_run` and `workflow` handlers. Retrieval owns
`knowledge_retrieval_maintenance`, Context Ops owns
`context_ops_review_cycle`, Autonomy owns `autonomous_tick`, and Information
Digest owns `information_digest`. Runtime control flows from Automation to the
selected handler, while compile-time
dependencies flow from each owning domain to the Automations registry
interface. The Automations module does not import those owning domains.

Project Research history expansion is not an Automation fire. Its
`historical_backfill` operation is created by the Project Research
orchestrator, is proposal-gated through Sources, and uses the existing source
cursor and operation reconciliation path. Source events that arrive while it
is active are queued on the research workflow and become an incremental
operation only after the historical checkpoints finish.

## Project Binding

`project_id` is optional for `agent_run` and `workflow` targets, and requires
project writer authority to bind. Fired runs carry the project, so run context
pulls project evidence/memory and outputs are project-attributed. Preflight
fails closed if the bound project was deleted.

Scheduled non-agent targets run as owner/admin operational work and save private
operational reports or packets according to each target's config. Agent-run
targets use the configured agent and optional configured prompt.

Workflow targets require `config_json.workflow_asset_key` and an explicit
`workflow_resolution` of `pin` or `follow`. A pin captures the approved
workflow version when the automation is saved; a manual follow resolves the
approved version at fire time. Scheduled workflow automations must pin, so an
unattended trigger cannot silently move to a later workflow version. Workflow
fire creates a `WorkflowExecution` with an immutable resolved-version and
definition snapshot, materializes `workflow_execution_nodes`, and records the
root/child Runs through `automation_runs.workflow_execution_id`. It never
creates a Plan or `plan_review`; a fixed Workflow is not dynamically planned.

If an automation needs an adaptive execution path, it must explicitly create or
select a source Task and ask its Agent to plan. That is the separate
`Task → planning Run → Plan` product path.

## Cross-Module Boundary

Sources materialization enqueues Sources-owned
`source_post_processing_event` jobs. Automations does not consume source item
deltas and does not own per-source cursors. Project Research is a separate
orchestration consumer: a successful project-bound post-processing run may
notify `ProjectResearchOrchestrator`, which creates or merges a managed
incremental Project operation. It reuses the existing Source cursor and Run
pipeline; Automations must not create a second research scheduler or bypass
the screening/idea checkpoints.

## Related Files

- `server/src/modules/automations/`
- `server/src/modules/retrieval/automationTarget.ts`
- `server/src/modules/contextOps/automationTarget.ts`
- `server/src/modules/autonomy/automationTarget.ts`
- `server/src/modules/informationDigest/automationTarget.ts`
- `packages/protocol/src/automationTargets.ts`
- `server/src/modules/projects/projectSourceRoutingService.ts`
- `server/src/modules/runs/finalizationService.ts`
- `server/src/modules/scheduler/`
- `apps/web/src/modules/automations/AutomationsPage.tsx`

The Automation UI shows recent Workflow Executions, node progress, execution
status, timestamps, and root Run links. It does not expose Plan creation or Plan approval as
part of an Automation fire.

`autonomous_tick` remains non-user-selectable through the generic create body;
it is reachable only through the self-service `.../automations/autonomy`
routes described in Status above. A member's own instance may run it
observe-only or with bounded launch enabled. Its `automation_runs` row points
to a private coordinator Run and its trigger context records the full
candidates-seen/ranked/admitted/launched/refused fan-out. Candidate and report
ownership remains in `autonomy`.

## Related Architecture

- [Information Digest module](information-digest.md)
- [PROJECTS.md](../architecture/PROJECTS.md)
- [Sources module](sources.md)
- [ROADMAP_AND_FUTURE_RISKS.md](../architecture/ROADMAP_AND_FUTURE_RISKS.md) — Capability 6

## Project monitoring cadence coordination

An explicit owner-approved Project monitoring schedule may coordinate its single
existing information_digest daily row through Information Digest's
`monitoringSchedule.ts`. It uses the provisioning lock and rejects another owner's
row or duplicate daily rows, preserving their configuration on failure. Sources
acquisition uses its own existing scheduler task store/heartbeat; it is not a new
Automation target and does not trigger an Agent Automation or grant. Digest remains
a deterministic, no-fetch complete-day delivery. A late monitoring slot that would
fill a day before a newer sealed snapshot is recorded as skipped and advanced.
