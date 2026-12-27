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
only: a Project manager (below) on an `agent_run` or `workflow` target in that Project, the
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

**Who manages an Automation** is one rule, `canManageAutomation`
(`server/src/modules/automations/sharedAuthority.ts`), shared by the REST
operations, the `schedule.*` tools, the card read model
(`current_user_can_manage`, `automationManageSql`) and every fire, manual or
scheduled:

- A personal Automation, and a Project-bound one of a target other than
  `agent_run`/`workflow` (the system-provisioned Project digest), is managed by
  its responsible person (`owner_user_id`) alone.
- A Project-bound Agent task or Workflow is the Project's shared work. Every
  person who currently reads and writes the Project (Project owner/member, the
  Project's owner, a Space owner/admin who is also a Project reader) may change
  its prompt, configuration, schedule, binding and name, pause, resume, run it
  now or archive it. A Project viewer reads it only. Its creator is recorded
  (`created_by_user_id`, provenance only) and has no extra authority.
- An explicit restriction (`manager_user_ids`, 1–50 current Project
  reader-writers; null = every writer) narrows that. The Project's owner-level
  people always keep managing it; a manager who is not owner-level must keep
  themselves in it. Once a restriction is in force only owner-level people
  lift it (`null` or `[]`) or add anyone to it; a manager it admits may only
  narrow it (a subset keeping themselves), otherwise 403.
- A shared Automation stays in its Project: unbinding it or moving it to
  another Project hands the Project's content and history to another
  audience, so only owner-level people may, only while it has no fire record
  or Workflow execution (otherwise 409: create a new one there), and the mover
  becomes its responsible person. A move clears the restriction.
- Authority is read live under the existing locks: leaving the Project, a
  viewer role or removal from the restriction refuses the person's next change
  and every fire that runs under them (a scheduled slot refused this way is
  consumed, with the owner-private failure alert).

**Responsible person.** `owner_user_id` is the person an unattended fire runs
under (ADR 0003 §5 "who set the unattended work up"). On a shared Project
Automation, a manager who changes what or when it runs (config, schedule,
trigger, Project) or turns it back on becomes the responsible person: the
previous person's credential grant is revoked (recorded as revoked by the
actor) and, when it stays scheduled, the new person's own grant is recorded;
the Agent must be readable to them. Pausing, archiving, renaming or a
restriction change hands nothing over. Nobody's schedule therefore runs on
another person's authority or grant, and a run now by another manager without
a prompt of their own is still the responsible person's configured work, with
the presser kept in `automation_runs.triggered_by_user_id`. Several Automations
may have the same Agent, prompt and schedule; each is independent (own
schedule, status, grant and history).

Anyone who does not manage an Automation is refused (404 when they cannot read
it, 403 when they can), except that a Space owner/admin may set `status` to
`paused` or `archived` as a stop-loss when the Automation is personal or its
bound Project is active — also one they once managed but can no longer read.
The repository rejects updates to Automations bound to archived Projects.
The stop-loss path preserves redaction in an operations-view receipt.
An administrator whose own card is in the operations view (no Project read
access) no longer manages it and gets the stop-loss path with a redacted
receipt. Firing runs the Automation's content, so it needs reading it: a
personal Automation is fired by its owner, a Project one by a person who
manages it there.

Agents → Automations opens the Space Automations page, which shows a single
list of non-archived Automation cards. The list area shows a loading indicator
while loading. If loading fails, the list area shows an error and lets the user
try again. After a successful load, the list shows “No automations yet.” if
there are no non-archived Automation cards.
The Space Automations page reads all pages of visible Project metadata and
uses the returned status to identify active and archived Projects. With
missing Project metadata, the card withholds bound actions. Run now and owner
edits require positive writer access to the active Project and the server's
`current_user_can_manage`. A shared Project card states who may manage it (every
Project writer, or the number of chosen members), whether its creator is the
reader, whose access scheduled runs use and, to a reader who does not manage
it, that it is read-only. Run now also
requires active Automation status, content access and the target policy above.
Owner status changes use the same target policy. The binding picker offers
active writable destinations and evaluates a move using the destination Project
(or the current Project for removal). Administrators can stop another
owner's eligible Automation in either view. Resume requires the owner's full
view and configuration authority. Binding and status writes are serialized per
card, and a successful update supersedes outstanding post-fire detail reads
that refresh the card through `automationsApi.get`.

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
and never replaces schedule advancement or the originating failure state. The same
failure details leave a previously dismissed alert dismissed.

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
- Make its status readable to Agents: [`monitoring.status.list`](../architecture/SYSTEM_ACTIONS.md#monitoring-and-schedule-status)
  reads every recurring kind through its owner's read rule (state, last and next
  run, retry, error code, next step). A new kind that is not an Automation adds
  a collector in `server/src/modules/monitoringStatus/monitoringCollectors.ts`
  and a category in `packages/protocol/src/monitoringStatus.ts`, never raw logs
  or content.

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
- `schedule` — `config_json.schedule` (a `ScheduleSpec`: once, any minute
  interval, calendar times/weekdays/month days, cron list, timezone, start/end)
  or the legacy `config_json.cron` with `config_json.timezone` (UTC by default)
  sets the cadence; naming both is refused. Create and update normalize the rule
  (a local single time resolved in its zone, an interval anchored one step from
  now unless given) and refuse one that never runs with its reason. A single run
  fires once and then stays active with nothing due. The owner may switch
  `trigger_type` between `manual` and `schedule` in place (`PATCH`): becoming
  scheduled records the owner's unattended credential grant, becoming manual
  revokes it; prompt, target, Project and history stay. A reschedule computes the
  next slot of the new rule from now under the row lock; a slot already queued
  keeps its fire intent and is not repeated, and an unswept due slot is replaced
  by the new rule rather than fired late in addition. `AutomationOut` carries a
  plain `schedule_description` (null for manual and in the operations view). Due state lives in `scheduler_tasks`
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

`/automations` lists the automatic work of every Space, each read and labelled on
its own, so a slow or failing Space leaves the others. Creating asks for the Space
first; run, pause and edit act in the Space a card is listed under.

The Automation UI shows up to five Workflow Executions per card in descending
creation time order. Each row displays its creation time, pending and total
node counts, execution status, and **View source work** when a root Run exists.
`GET .../automations/:automationId/workflow-executions` returns `node_count`
and `pending_node_count`. The pending count excludes nodes in `done`,
`failed`, and `cancelled`. Read the execution status for the outcome.
Plan creation and Plan approval remain part of the separate Agent Plan path.

`autonomous_tick` remains non-user-selectable through the generic create body;
it is reachable only through the self-service `.../automations/autonomy`
routes described in Status above. A member's own instance may run it
observe-only or with bounded launch enabled. Its `automation_runs` row points
to a private coordinator Run and its trigger context records the full
candidates-seen/ranked/admitted/launched/refused fan-out. Candidate and report
ownership remains in `autonomy`.

## Schedule control coverage

Agents change schedules through the `schedule.*` tools
([System Actions](../architecture/SYSTEM_ACTIONS.md#schedule-control)); each
`monitoring.status.list` category is handled by its owning domain's adapter in
`server/src/modules/monitoringStatus/scheduleTargets.ts`. Current support:

| Category | Change rule | Pause/resume | Run once now | Notes |
|---|---|---|---|---|
| `automation` | yes, any `ScheduleSpec`; manual becomes scheduled; a Project Agent task or Workflow by any of its managers, who then becomes its responsible person | yes (its managers; a non-managing admin may only pause) | yes, next run unchanged | `schedule.create_automation` creates an Agent task (`prompt`) or a Workflow Automation (`workflow.asset_key`, key or exact name, among the Space's/system's, the bound Project's and, where only the person reads, their own for a personal Automation; the service pins the approved version and runs its preflight). Members below admin keep the policy's limit (Project-bound Agent tasks and Workflows) and are told so first; a Project reader who does not manage it is told who can (`schedule_not_manager`) |
| `source_processing_rule` | yes, any `ScheduleSpec` (other trigger settings kept); manual or new-item rule becomes scheduled. A Project's rule on its own Source by any writer who manages the Source or is within its owner's offer for the rule's actions, who then becomes its responsible person (`responsible_user_id`; the creator is provenance) | yes (pause: any writer of its Project; resume: as a change, handing it over; a change or resume beyond the offer changes nothing and asks the Source owner, reported as waiting, `owner_request`) | yes (manual dispatch) for the person who starts it, under their own access; next run unchanged and it stays the responsible person's: a manual run never takes or moves the scheduled or one-time slot; the sweep claims a due slot under rule and task locks and re-checks it, so concurrent sweeps fire it once and a reschedule in between is kept | Runs the `source.processing.rule.update` / `.dispatch` steps (managed Source or offer, Project writer, monitor-parent and rule locks; a change or resume runs with an Agent the person may use: `agent_id` named, else its own when usable, else the system Source processing Agent, said in the reply; a pause takes none; run now with an Agent the person cannot use is refused with `schedule_agent_unusable`; beyond the offer the choice is frozen in the owner's request and rechecked at approval). Shared kind since ADR 0039 §1: where others read, only the conversation's Project's rules on its own Sources (name, state, trigger, times; never actions or settings); personal rules stay where only the person reads |
| `gmail_application_update` | missed-mail check: any `ScheduleSpec` with any gap (also a start or end, or one check at a later time, unlike a check now), by drafting the owner's schedule-only card for a private rule (ADR 0034 §1a; nothing changes until accepted); a live Project rule (`ownership='project'`) of the turn's Project is changed at once by whoever the work authority lets manage it, without reading the mailbox; a personal rule, wherever it posts, only by its owner ([ADR 0039](../decisions/0039-project-collaboration-scheduled-work.md) §2; `.project_set_schedule` is the same path for people). An ended personal rule whose earlier Gmail authorization was lost (`gmail_reauth_required`, within 30 days) stays its owner's: `schedule.update` in the owner's own turn drafts their rebuild card (`confirmation`); any other member gets `schedule_not_manager` and nothing is requested, whatever the Project offers (ADR 0040 §1). Manually stopped and already-replaced rules are refused and never revived; disconnected/reauth/reads-off mailboxes fail accurately without requesting. After a one-time or ended rule's last check nothing is due and the mailbox is not switched back to frequent checks by itself (only a card does); a last slot reached while a check runs waits for it | pause (a personal rule's owner; a Project rule's managers); resume under its live consent (ended rules refused) | yes (a personal rule by its owner; a live Project rule by its managers): the current catch-up slot becomes due, later slots unchanged; without a rule, one mailbox check | New mail keeps triggering it (push, other rules' mailbox checks, the watch's own renewal schedule, also after its last check); next slots shown only where the owner alone reads |
| `gmail_digest` | scheduled summary: any `ScheduleSpec` with any gap (every 17 minutes as well as monthly), a start or end, or one delivery at a later time after which nothing is due (one plain daily time stays its daily time), in place without a card; a card can also be drafted with a rule | yes (owner) | yes: one extra delivery of the mail since the previous one (`run_requested_at`, cleared only when a delivery covering it is delivered, so a failed one is retried after its backoff even with no slot left); next slot unchanged | A matching-mail summary follows its monitor (no clock); consecutive windows start at `covered_until`, so slots never repeat or skip mail. An interval given without a zone keeps the summary's zone. A new time or a request now keeps only the hard cooldown (15 min after the last failure) of an earlier failure's backoff; a busy-conversation wait and the mailbox's own pacing and quota stay |
| `gmail_mailbox` | no — derived | no | no | No clock of its own: checks follow the monitors, summaries and application updates that use it; one mailbox serves them all and is not slowed or sped per item |
| `gmail_monitor` | no — event-triggered | yes (owner, `setGmailMonitorStatusIn`) | no — event-triggered | Reminds when matching mail arrives |
| `daily_capture_report` | any `ScheduleSpec` as the trigger, with any gap or one later trigger (one plain daily time stays its daily time); the data window stays whole local days: a rule's trigger reports every complete local day not yet reported (at most 7), one report per day; a trigger with every complete day already reported advances without a request (`skipped`) | yes (`enabled`) | yes: the previous local day's report (`daily_capture.run` steps, one per day) | Settings write under the active-person lock; status and settings page show what each trigger reports; an interval given without a zone keeps the report's zone (its local days); private kind |
| `phd_reminders` | no — derived from item due dates (refused with that reason) | yes: the person's own reminder preference (`reminder.update` steps run as the person; resume ends a snooze) | no — the about-10-minute check is internal | Agents still cannot call the person-only reminder command directly; private kind |
| `phd_opportunity_search` | yes, any `ScheduleSpec` with any gap, a start or end, or one round at a later time (stored as the search's `schedule`, replacing the daily/weekly 09:00 cadence); after its last slot the search stays on with nothing due until a new rule, a confirmation on the Opportunities page (which then returns to its daily/weekly cadence) or a round now; a paused search stays paused | yes (the search's own pause/resume; resume rechecks assistant and runtime) | yes: one immediate round (`run_now`); the rule's next slot does not move | PhD Application host scheduler (a round that ends without saving is reconciled as failed also after the last slot of a one-time or ended rule, never left queued); package enabled for the person and Project writer; re-confirming on the Opportunities page with the same cadence fields keeps the rule; private kind |
| `source_channel` | yes, any `ScheduleSpec` with any gap, a start or end, or one collection at a later time (`once`, unlike a scan now), stored as the channel's rule (`schedule_rule_json.schedule`, nearest `fetch_frequency` label); every later scan is rescheduled from it, and after its last slot nothing is due (never the label's interval; also after a scan now or a resume) | yes (channel status; rule kept) | yes: manual scan, next scheduled scan unchanged (connector, Custom Source and Recipe scans alike) | Runs the `source.channel.update`/`.scan` steps (creator, managed Source, Project writer, Goal ownership); private kind |
| `source_goal` | yes, any `ScheduleSpec` (an elapsed interval, calendar times, weekdays, month days, cron, any time zone, a start or end, or one collection at a later time) whose slots are never closer than the owner-approved usage limit (`follow_json.interval_seconds`, independent of the cadence: slowing down never lowers it); applied as feedback `schedule` (a plain interval up to 7 days without an explicit anchor as `budget_json.interval_seconds`, other rules, longer or anchored intervals as `compatibility_json.schedule`; gaps counted on the rule's wall clock, so a daily time stays valid across DST; a slot sooner than the limit after the previous due time is delayed until it, never skipped, and shown at its actual time, but never past the rule's end — exactly at it is taken, a rule the limit would push wholly past its end is refused `schedule_invalid`); faster refused (`schedule_budget_confirmation_required`, only the owner's follow confirmation raises it); after a one-time or ended rule's last slot nothing is due (still followed; a check now neither takes nor moves it) | yes (`source.goal.pause`/`.resume`; resume rechecks Source fingerprints and collects within the limit since the last collection and the rule's start/end) | yes: the goal's manual check (its refusals, e.g. `source_cooldown`, relayed), cadence unchanged | A personal topic: its owner only. A Project topic: any writer of its Project changes the rule (within the owner's approved limit), pauses, resumes or checks it (ADR 0039 §1; `source.goal.*` commands mark these as shared timing and run their domain checks as the owner, who must still write in the Project, with the writer recorded as operator); it keeps collecting on the owner's Source and Agent (their resource offered to the Project), so a faster limit, content, scope and deletion stay the owner's (`can_manage_timing` on the detail read). Project topics addressable in that Project's shared conversations |
| `project_monitoring` | yes, any `ScheduleSpec` (every N minutes, several times a day, weekdays, calendar days, cron, any time zone, a start or end, or one collection at a later time, unlike a check now: read in the current rule's zone, else the Project's day zone, when given without one), stored as `schedule.collection` in the zone it names, apart from the Project's day boundary (`timezone`: local days, daily total, digest), which no rule moves; after its last slot nothing is due (monitoring stays on; upcoming times follow the due slot); on a monitoring that already collects automatically, a rule in any zone with the same digest time is changed at once by any Project writer who manages its Source or is within its owner's offer for Project monitoring (`project.monitoring.details.update` with `schedule`, ADR 0039 §1–2), who then is the person its collections run as (beyond the offer the command changes nothing and asks the Source owner, frozen at the active version; the result is waiting, `owner_request`); turning automatic collection on, another day boundary or digest time drafts the Project owner's activation proposal (`confirmation`, the card shows new and current timing), nothing changes until accepted and the current schedule keeps running; drafted by a writer who cannot approve it, it is placed in the Project for the owner, unlinked from their private chat or Room (`reviewPlacement`); Source, scope, limits, relevance rule and approved history stay, a paused monitoring stays paused. Every slot is one collection; the Project digest still recommends each complete local day at its own time | yes (`project.monitoring.state.update`; resume keeps a due slot whose window is still open, otherwise the next slot from now, never a late collection; the resumer runs it from then on, so they manage its Source or are within its owner's offer; otherwise it stays paused and the Source owner is asked, reported as waiting) | yes: one check run (`project.monitoring.run.start`), next slot unchanged | Project writer; shared kind |


### Independent tasks of one kind (ADR 0039 §3)

Migration numbers `0049`–`0056` below refer to the original steps of
`0025_information_notes_and_automation.sql`.

[ADR 0039 §3](../decisions/0039-project-collaboration-scheduled-work.md#3-independent-tasks):
a Project, source and kind may hold several independent tasks, identical ones
too when asked for; an explicit create creates, an edit names its target, an
ambiguous request asks. Per kind, as implemented now:

| Category | Several in one Project and source | Addressed by | Gap or kept limit |
|---|---|---|---|
| `automation` | yes (no uniqueness) | its id | — |
| `gmail_digest` | yes, also identical (migration `0052_gmail_independent_digests`) | its id; propose tools take `digest_id` / `create_new`, naming none while some exist asks with candidates; consent per task (`plugin_data_grants.subject_id`) | — |
| `gmail_application_update` | yes, also identical, for the same mailbox and Project | as `gmail_digest`; facts deduplicated by business effect across them | mailboxes and Projects pair many-to-many (ADR 0040 §2); each rule is isolated to its own Project and consent |
| `gmail_monitor` | yes, also identical when asked explicitly (`source.gmail.monitor.propose` `create_new`) | its id | without `create_new` an identical monitor of the owner is kept or resumed on its card (`identicalGmailMonitor`); at most `rulesPerConnection` per mailbox |
| `source_channel` | yes, with different queries | its id | an identical query on the same connection is one shared collection (`uq_source_channels_active_fingerprint`), by design the shared fetch unit |
| `source_processing_rule` | yes, also with the same name and configuration (migration `0055_source_processing_rules_independent` drops `uq_source_post_processing_rules_active_name`) | its id (`rule_id`; a create always creates, a retry with its idempotency key returns the same rule) | — |
| `source_goal` | yes, also several confirmed topics on one Channel, each with its own tick, cursor, limits and pause; they share the Channel's fetch unit (items once, each topic its own link; the account's request quota) | its id; a retried creation is idempotent (`uq_source_goal_creation`) | Project monitoring of a Channel a topic follows stays paused (`assertMonitoringOwnsSource`) |
| `project_monitoring` | yes, also identical when asked (migration `0056_project_independent_monitorings`, a `project_information_monitorings` row each, versions keyed by monitoring) | its id (`monitoring_id`; propose takes `monitoring_id` / `create_new`, naming none while several exist drafts nothing and returns content-free candidates, `MonitoringTargetChoice`); status, schedule control and the work authority take the monitoring id only (a Project id is `schedule_target_not_found`) | one daily total per Project shared by all its monitorings (never raised by adding one), one Project digest, items deduplicated by Source item across them; all monitorings of a Project share one day boundary (`timezone`) and digest time (`assertProjectMonitoringClock`), while each collection rule keeps its own zone (one on Tokyo time, another on New York time); no create form in the UI (a new one is drafted from the conversation) |
| `phd_opportunity_search` | yes, also identical, per person and Project (`opportunity_schedule.confirm` / `configure` `create_new`; further searches keyed `[project, user, id]`) | its id (`search_id`, the status list's id); naming none while several exist asks with candidates (`opportunity_search_ambiguous`) | opportunities deduplicated by business key across them; the plugin has no Project run budget of its own |
| `daily_capture_report` | no: one per person (personal kind) | the person | personal by definition |
| `phd_reminders`, `gmail_mailbox` | derived | — | no task of their own |

#### Several Project monitorings

A Project keeps any number of independent monitorings
(`project_information_monitorings`: id, `active_version_id`, `paused`,
`created_by_user_id`). Versions are keyed by monitoring
(`uq_project_monitoring_version` on Space, monitoring and version); migration
`0056_project_independent_monitorings` turned each Project's live pointer into
its first monitoring, re-keyed its `project_information_monitoring` task and
live operation keys to the monitoring, and dropped the Project's
`active_information_monitoring_version_id` / `information_monitoring_paused`;
nothing reads the old Project columns.

- Target: `resolveMonitoringTarget` (`projects/monitoring/monitorings.ts`).
  `create_new` always drafts another one, identical ones too; `monitoring_id`
  changes only that one; naming neither changes the only one or drafts the
  first; with several (or an unknown id, or both forms) nothing is drafted and
  `MonitoringTargetChoice` (409) returns candidates without the objective, which
  the Agent tool hands back to ask the person. Details, state and run commands
  address the monitoring through the version they name.
- Schedule and runs: the task key is the monitoring id (Project in its
  metadata), operations carry `progress_json.monitoring_id`, idempotency keys
  are `information_monitoring:<monitoring>:<key>`, the session lock is per
  monitoring; each has its own slots, pause/resume, check now and audit, and
  monitorings due at one slot each run once even under concurrent sweeps.
- Execution basis (ADR 0040, `monitoringExecutionBasis` in
  `projects/monitoring/budget.ts`): read live when a collection starts, at every
  dispatch and again at the seal: its Project active, the monitoring not paused,
  and its responsible person now (its schedule's person, who last set it up or
  turned it on) still writing the Project and standing on the Source as its
  manager or within its owner's offer. The collection runs as that person; who
  started the operation is provenance (a handover mid-run continues as the new
  person). A refusal at the seal (archived, paused, person gone) delivers no
  recommendation and ends the run with the reason.
- Budget: one ledger per Project and local day, bounded by the lowest daily
  limits among its confirmed monitorings (`projectDailyLimits`), so adding one
  never raises the total; one day boundary (`timezone`) and digest time per
  Project (`assertProjectMonitoringClock`). When each monitoring collects is its
  own: its `schedule.collection` names its zone, so one may collect on Tokyo
  time and another on New York time (each on its own wall clock across DST),
  while both count toward the same Project day.
- Delivery and digest: candidates are deduplicated by Source item across the
  Project's monitorings (an item already recommended or digested is not
  delivered again); the Project digest reads every confirmed monitoring and
  reports `analysis_pending` while another one still runs in its window.
- Status and schedule control: one status item per monitoring (id = the
  monitoring, titled "N of M" when there are several); schedule control and
  the work authority address a monitoring by that id only (a Project id is
  `schedule_target_not_found`).
- Topic takeover (`sources/goals/{compatibility,transferState}.ts`) pauses and
  snapshots every monitoring of the Project on that Channel; resume stays
  refused while the topic follows it.
- UI: the Project's monitoring panel selects one monitoring
  (`GET …/information-monitoring?monitoring_id=`) and pauses, resumes, runs or
  recovers only that one.

Evidence: `server/test/projectMonitoringIndependentDb.test.ts`,
`apps/web/src/__tests__/project-monitoring.browser.mjs`.

### Shortest intervals and their basis

Schedule control sets no minimum gap of its own: "every 17 minutes" is stored and
run as every 17 minutes. The shared slot engine accepts any whole number of
minutes (`ScheduleSpecSchema`, at least 1) and every heartbeat that runs these
kinds polls well inside that (Sources 30 s, capture report 60 s, Automations by
default; `SERVER_*_SCHEDULER_INTERVAL_SECONDS`). What still bounds a run is
checked when it is due and is reported, never converted into a refusal of the rule:

| Kind | No floor of its own since | What still bounds a run, and its basis |
|---|---|---|
| `gmail_digest` | removed the 30-minute floor | One delivery at a time (a slot reached while one runs waits for it, then covers the mail since `covered_until`); per delivery `GMAIL_DIGEST_LIMITS` (5 reads × 10 messages, 600 s); the owner's turn in progress (5-minute wait); failure backoff 15 min doubling. These are existing per-Run limits, not cadence limits |
| `daily_capture_report` | removed the 60-minute floor | The data unit is a whole local day (product definition): triggers between midnights report nothing new and are recorded `skipped`; one report per local day; a failed day is resent only when safe |
| `source_channel` | removed the 60-minute floor | At most one pending scan per channel (`enqueueChannelScanIfDue`); provider request quota windows (`sourceRequestQuota.ts`, minute/hour/day, a refused send waits for its window); Custom Source runner limits |
| `gmail_application_update` | had none | Mailbox sync pacing against Google's daily quota (`gmailSyncPace.ts`), 5 pages × 100 ids and 7 days per check (`GMAIL_SYNC_LIMITS`); a slot reached while the owner's recovery scan runs waits 5 min |
| `phd_opportunity_search` | had none | One round at a time: a slot reached while the previous round runs is skipped (not stacked); its runtime and package checks |
| `automation`, `source_processing_rule` | had none | Their target's own admission, credential grant and spend checks |
| `source_goal` (kept) | — | The usage limit its owner approved when following the topic (`follow_json.interval_seconds`, 1 h–7 d, `SourceGoalBudgetSchema` since 2026-10), kept apart from the cadence: any rule up to it applies (rules may be slower than 7 days), faster needs the owner's own follow confirmation; measured between due times, a too-early slot is delayed, not skipped. An existing permission budget, so it stays |
| `project_monitoring` | removed the once-per-day limit | Each rule is the Project owner's approval (activation proposal). One collection at a time (a slot reached while one runs waits for it, then continues from the last recent cutoff); the approved daily limits (candidates, pages, Source requests, model runs) bound all of a local day's collections of all the Project's monitorings together, and each collection's batch limits; the Source's request quota windows |
| `gmail_mailbox` (kept) | — | No clock of its own: `GMAIL_SYNC_LIMITS.pollIntervalMs` 3 min (5 with push), paced by Google's per-account quota; one mailbox serves every rule |

Single-run and end semantics: an Automation, a Gmail summary, the capture report,
the PhD search, a Source channel, a Following topic, Project monitoring and the
missed-mail check take a one-time rule and rules with
`starts_at`/`ends_at`; after the last slot the item stays on with nothing due
(`next_run_at` null) and run now still works (the missed-mail check stays off the
mailbox's frequent checks; push and its watch renewal go on). Run now never moves or takes the next slot for any kind.

Where others read the conversation (a Project's mainline or a Room), the person's
own kinds are never named to the Agent (a Project's processing rules on its own
Sources are the Project's, listed and changed there directly; personal rules are
the person's own). `schedule.request_own` drafts an
owner-only `schedule_request` card with the action and rule they asked for; under
the reply only they see it, choose one of their own items
(`schedule.request.options`/`.choose`, read live for their browser) and accept the
revision shown. Acceptance applies it through the same adapter as above, as that
person, after rechecking their membership and Project access; the Agent reads back
only `pending`/`applied`/`declined`/`expired` (`schedule.request_status`). On the
card, the chosen item's own domain refusal (an HTTP error such as
`DailyReportRefusal`) is answered as that refusal, never a server error; an item
the person cannot reach reads like an unknown id (`schedule_target_not_found`),
and the card's own hidden answers stay hidden. A card
can update `automation`, `gmail_digest`, `source_channel`,
`source_processing_rule`, `source_goal`, `daily_capture_report` and
`phd_opportunity_search`; pause or resume those, `gmail_monitor` and
`phd_reminders` (a Following topic's pause stops its live Run after the accept's
commit, `scheduleRequestAfterCommit`); and run those once. Project monitoring and Gmail
application updates are the Project's and are changed directly there.

## Automation center (ADR 0040)

`/automations` opens with `WorkCenter`: every recurring item of the 12 kinds the
person reads (`monitoring.status.mine`, all Projects), filterable as all /
Project / personal, or scoped to one Project (`/automations?project=<id>`). A
Project's **Automations** tab (`/projects/:projectId/automations`, `ProjectAutomations`) is the same
page fixed to that Project: it asks the server for that Project's items and Automations only,
drops any other row, offers no wider list, binds what is created there to the Project, leaves out
Space-wide targets and rebinding, and offers creation only to a Project writer. With nothing
in the center it says which kinds that covers (Gmail, sources, monitoring, reports) and that
Agent tasks and Workflows are listed below, so an empty center never contradicts the rows under it. It adds no route,
permission or executor. Each card shows ownership,
event or scheduled trigger, state, last and next run, verification, the failure
next step, why something is read-only or cannot run, and the kind's limits; its
buttons are exactly the server's `work.operations` (pause, resume, check now,
change time), sent through `work.center.control` and followed by a reread.
Its trigger line is the item's actual capability (`work.trigger`, computed by
the server: a Gmail item without push is "On a schedule"; a processing rule by
its own trigger). A running item without a next time says why (no clock: it
runs on arrival; for a personal item, the mailbox owner alone sees its next
missed-mail check; no time rule; its rule has no time left). A hidden rule is
not "no rule": `work.has_schedule` tells readers a rule exists, and a Project
rule's next missed-mail check is shown to every member who reads it. A Gmail item says how new mail actually reaches it: push live
(`delivery: realtime`), push set up but not reaching the mailbox now (its
regular checks find mail meanwhile), or no Gmail push on this instance.
Creating stays on each kind's home page (Open). Failures are routed by `access/workFailureRouting.ts`
(ADR 0040 *Implementation (stage 2)*).

**Run records, verification and history** (`access/workRuns.ts`, migration
`0029_work_run_records`). Each run of an item writes one `work_run_records` row,
idempotent per `run_key`, keyed by the item's current configuration version
(`access/workRunRead.ts`, `CONFIG_VERSION_SQL` per kind: what the item does, not its
schedule, so rescheduling keeps the proof and a changed prompt, criteria or plan
starts afresh) and by its real trigger (`scheduled`, `manual`, `push`,
`catch_up`, `event`). A run is `started`, then finished as `wrote` (a recorded
result: artifacts, collected items, recorded application facts, findings),
`no_match` (the run positively checked and found nothing), `failed` (with its
code) or `unverified` (finished without evidence either way: a proposal alone, a
skipped round, a superseded rule). Policy allows, proposals and an older
version's runs prove nothing; a missing record is `unverified`, never "no
match". The card's verification reads only current-version records
(`running`, `wrote`, `checked_no_match`, `failed`, `unverified`) and says which
trigger proved it; a manual check proves only itself
(`manual_check_no_schedule_proof`): it does not move the schedule nor prove
push or the timer. The history (10 newest, redacted: times,
trigger, outcome, failure code, whether the version is current) is shown to
people who can manage the item. Recording never undoes the caller's work: inside
its transaction each record runs behind a savepoint, and on a pool or an idle
client (the heartbeats hand over a pool) each write stands by itself, a failure
state with its routing in one transaction. `queryableState` reads which it is
from the connection; no caller declares it and no savepoint is sent outside a
transaction. Wired: Automations (native and Agent runs),
Gmail rounds (application, daily, rule; an application round takes the trigger of
the mail it processes, `gmail_digest_mail_items.found_by`: manual > catch-up >
push > scheduled > event; migration 0030) and the missed-mail check itself
(`catch_up_trigger`: a hand check stays requested until it finishes, then
records `manual`; it moves no slot; a check stopped by a pause, an end, a
revocation, a disconnect, or a version change is closed
`unverified` by the write that stops it, `closeStoppedCatchUpRuns`, with the
heartbeat as a backstop),
Source processing runs, Source topic rounds, Source channel scans (backfill pages
excluded; an HTTP status reads `source_http_<status>`), Project monitoring
operations, daily reports (the report job; a slot every day of which was
refused fails) and PhD searches (queued Run, saved batch, a fault of the slot).
Gmail monitors and their mailbox record one run per sync (`gmail_sync:<lease>`,
trigger from `sync_requested_by`: push, else the monitor's own schedule; `wrote`
only when the sync recorded mail; a sync superseded by a reconnect, whose lease
went, or that waits on a quota ends them `unverified`; the next claim closes a
lost lease's runs, also one that parks the mailbox and clears that lease). A finish without a recorded start
(`start_unrecorded`) never proves the current version; a skipped round or a
success without an explicit zero count is `unverified`, not `no_match`; a Run
orphaned by a restart ends its record `failed` (`automation_run_orphaned`).
PhD reminders are derived from due dates and have no runs.

**Execution gates added at the remaining entry points.** A channel scan is
decided on its connection's real scope (`workSubjects.ts` `source_channel`: the
connection's Project and status), so an archived Project, a creator who no
longer reads it, or an archived or soft-deleted (`deleted_at`) connection stops
automatic scans, and a paused connection pauses them. A queued scan refused at
dequeue as a stop (`workRefusalIsStop`) ends `skipped` with its `work_<reason>`
code, collects nothing, closes its run `unverified` and opens no failure, backoff
or schedule change; a lost basis (its creator no longer reading its Project or
Space) fails like any scan. A topic batch
takes the `write` decision inside the shared commit (`materializeGoalBatch`,
under its locks, after the lease check and before any item, membership or
cursor write) for a collection, a history read and an Agent search landing
later; the native landing decides it first, so an archive is never read as a
revoked Source (no pause, no notice). A refused landing ends its own claim's
collection in one transaction (topic, then binding locked) and returns its
binding from `collecting` to `active` only when it is still that claim's
(revision, lease); a binding changed, claimed again or stopped meanwhile is
left as it is. A refused ordinary collection keeps its binding's state, so the
next due round decides again. A processing rule's automatic deep analysis takes
`execute` before it collects a batch. A personal Gmail application rule's
missed-mail check takes `execute` before it starts (any rule of an archived
Project likewise): only its slot moves and no run opens. A Gmail round whose
rule's `write` is refused at settlement as a stop (`workRefusalIsStop`) fails
its delivery with `gmail_work_<reason>` and changes nothing else (no failure
count, pause, end or revocation; its window and mail stay for after an
unarchive). An ended consent keeps its own refusal and path; a refusal for a
lost basis (an offer expired or narrowed) fails like any refused delivery:
nothing is posted, it is counted, backs off and is routed, and the next start
waits on the basis (a Project rule pauses `waiting_on` the offer; an editor's
resume clears that code, `projectRuleWaitCode`). A stop by the
decision itself (`paused`, `stopped`, `project_not_active`,
`workRefusalIsStop`) closes its run `unverified` and opens no failure; a lost
basis is a failure.

**Failure timing.** `work_failure_states` holds one row per item: the first and
last failure and when it escalated. A failure records it (keeping the first
time); a `wrote` or `no_match` run clears it; closing an old alert changes
nothing. After 24 hours of continuous failure it routes once to the Project
lead, also when the lead is a manager too (dedupe is per code, role and
person), and also without a new attempt: the scheduler's
`work_failure_escalation` sweep (every 15 minutes) escalates each due item in
one transaction under the item's own lock (try-lock: an item a failure or
clearing holds waits for the next sweep), re-reading its state there and
routing in the same transaction, so a success that cleared it first sends no
late alert and two sweeps escalate it once. A different code restarts the timing and
archives the old code's alerts; a successful run clears it and archives its
alerts, but only a run with a recorded start after the last failure (a stale
success, or one whose start was never recorded, clears nothing). Recording and
clearing serialize per item (a transaction-scoped advisory lock,
`lockWorkFailureItem`), so concurrent first failures leave one state and the
open alerts always match it. Automation failures go only through this routing: a Project
Automation sends no `automation_fire_failed` to its creator; a personal one
sends its owner a generic, content-free notice.

The center (`WorkCenter.tsx`) is separate from the Agent task and Workflow
list below it (`AutomationsPage`, its own heading and empty state). A Project
view lists only that Project's items, decided on the server
(`monitoring.status.mine` with `scope: "project"`: collectors read within the
Project in their query, before the bound — Source channels by their Source's
Project, PhD searches by theirs — then each item's work subject must belong to
it; counts are of it
alone; a Project the person does not read is refused, never widened to the
Space); the Space-wide view lists the person's own
and unscoped items plus the shared Gmail rules of every Project they read
(deduplicated, one bound, each with its Project's name; more than 200 such
Projects is reported `truncated`). A Gmail summary or application rule is bound
to its Project: it leaves its owner's center when they leave the Project or it
is deleted; a private rule that concerns a Project is never listed to its other
readers, and mailbox monitors stay the person's own. The center reads 50-item
pages, ten at once, then offers "Load more" (a cursor returned twice ends the
list; the cursors read are kept only with a batch that succeeded, so a retry
after a failed page reads it again) and says which kinds the server could not
read whole. Only people who can
manage an item receive its stored rule and history; readers get its safe
state, result and next time. Leaving a Project removes its items at once. The time editor starts from the item's stored rule
(`work.schedule`, read for every reschedulable kind in `monitoringStatus/workItemAuthority.ts`
`storedSchedule`: an Automation's or processing rule's `schedule` or legacy
`{cron, timezone}`, a Gmail summary's or missed-mail check's rule or daily time,
a Project monitoring's collection rule, a topic's rule or elapsed interval, a
channel's rule or legacy UTC scan label, the daily report's, a PhD search's or
its older daily/weekly 09:00) and keeps its kind (calendar, interval or cron),
its other fields and its timezone. Where no rule can be read it says so and
prefills nothing (no default time).

## Related Architecture

- [Information Digest module](information-digest.md)
- [PROJECTS.md](../architecture/PROJECTS.md)
- [Sources module](sources.md)
- [ROADMAP_AND_FUTURE_RISKS.md](../architecture/ROADMAP_AND_FUTURE_RISKS.md) — Capability 6

## Project monitoring cadence coordination

An explicit owner-approved Project monitoring schedule (a daily window or any
collection rule) may coordinate its single existing information_digest daily row through Information Digest's
`monitoringSchedule.ts`. It uses the provisioning lock and rejects another owner's
row or duplicate daily rows, preserving their configuration on failure. Sources
acquisition uses its own existing scheduler task store/heartbeat; it is not a new
Automation target and does not trigger an Agent Automation or grant. Digest remains
a deterministic, no-fetch complete-day delivery. A late monitoring slot that would
fill a day before a newer sealed snapshot is recorded as skipped and advanced.

### Browser inspection

A scheduled Agent Run may use its owner's active standing grant with scheduled
sharing enabled. A grant can name a single schedule. An optional 1–1440 minute
window keeps that schedule due until its personal Host and official connection
are ready. A private Activity notice records waiting or expiry. The scheduler
admits unrelated plans in a bounded set of short DB transactions before waiting
for browser probes. Each distinct Host and browser channel is probed outside
the transaction with a bounded response time. Under lock the scheduler rechecks
the original configuration, grant revision and cursor. It computes the latest
slot with the existing cron and timezone. The enqueue and cursor advancement
commit together. Explicit expiry and definitive authorization or validation
refusals can consume the due slot without enqueue. The cursor is compared under
lock with the original configuration and slot. Connection failures and other
transient admission errors leave the cursor due for another bounded sweep.
The scheduler never replays a browser command. Fire snapshots include the applicable grant
identity and pause state. Run operations check live ownership and authority again.
Shared controls need explicit labels, summary consent and effect permission.
