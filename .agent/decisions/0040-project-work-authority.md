# ADR 0040 — One work authority, and Project-owned Gmail rules

Date: 2026-12-21

Status: accepted (stages 1 and 2 implemented; remaining limits under *Not yet*)

## Context

Each surface (Project pages, public actions, Agent tools, `schedule.*`, the
Gmail heartbeat, the PhD Application plugin) used to compose its own
permission rule for scheduled work. Gmail application updates were tied to
the person who set them up. They ended when that person left, when the
notification conversation changed, or when the mailbox reconnected, and the
code assumed one mailbox per Project. The owner asked for one decision
interface for the whole product and for a full Project-owned path for Gmail
application updates.

## Decision

### 1. One work authority

`decideWorkAuthority` ([`access/workAuthority.ts`](../../server/src/modules/access/workAuthority.ts);
wire shapes in [`protocol/workAuthority.ts`](../../packages/protocol/src/workAuthority.ts))
answers one capability for one work item:

| Capability | Meaning |
|---|---|
| `view` | read its content-free state |
| `manage` | create, change, reschedule, pause, resume, stop, check now |
| `execute` | an unattended run may start on the work's own recorded basis |
| `write` | a run's result may be written to the work's owner within authorized outputs |
| `notify` | a result may be posted to its notification conversation for that conversation's current audience |

Every answer carries a fixed, content-free `reason` (`WORK_DENY_REASONS`)
and a `next_step` (`WORK_NEXT_STEPS`). Surfaces show that answer instead of
building their own rule. `sharedAuthority.canManageAutomation` delegates to it.

- **Ownership** is explicit: `project`, `personal` or `system`
  (`gmail_digests.ownership`). It is never inferred from where the work was set
  up or where it notifies.
- **Person ∩ Agent.** When an Agent acts for a person, the Agent must be one of
  the Project's now (`agentAdmittedToProject`, `work_agent_not_admitted`).
- **These stay separate:** ownership, creator/modifier audit
  (`created_by_user_id`, `updated_by_user_id`), the execution basis (the
  resource offer and its per-rule consent), resource authorization,
  credentials, and the run version. A creator or modifier is provenance only.
  The basis never borrows an admin's identity or a departed person's private
  permissions.
- **Personal work** of another person is visible as state to a Project reader
  (where it already was). Managing it is the owner's alone
  (`personal_owner_only` / `ask_resource_owner`).

### 2. Gmail mailboxes offered to Projects

- A Project **reader** (no edit right needed) may offer their own mailbox
  (`project.resource_grant.save`) and read the approved results. The offer
  limits purpose, outputs (none named: the standard ones, never
  `item_progress` — `effectiveGrantOutputs`), read scope, caps and the one
  Agent that processes the original mail (`execution_agent_id` from the
  option's `execution_choices`, with the model it runs then; an edit naming
  none keeps it). Only **editors** create or manage rules
  (`gmail_digest_project_edit_required`), the offering member too when they
  edit the Project. `member_scope: future` covers current and future editors;
  an explicit member list binds everyone, Project-owner level included
  (`work_outside_authorized_scope`).
- **Many-to-many.** The mailbox↔Project pairing conflict is removed from
  create, recovery, scan, write and error state. When several offers exist,
  the caller names one (`project_resource_grant_ambiguous`).
- **Isolation.** Original mail is read only in the mailbox owner's private
  execution conversation, for one mailbox and one Project. The Project owns the
  approved structured results; it never sees the mail, the address, the
  credentials, private logs or personal monitoring.
- **Dedup.** PhD Application mail facts are unique per
  (space, Project, `source_mailbox_id`, message, effect, application). Plugin
  migration 0007 keyed older rows as `legacy:<user>`; with no such history, replays
  no longer match that key (superseded). `applyMailFact` refuses a
  write without a mailbox (`mailbox_unknown`). A different operator, another
  rule or a retry never duplicates a fact.
- **Write.** A running delivery of an active, non-waiting Project rule writes
  its facts through `projectRuleWriteAdmitted` → `write`. The mailbox owner
  then needs to read the Project only (`assertPluginProjectTarget({ruleWrite})`);
  the read lock is kept.

### 3. Independent Project rules

Editors manage several independent rules through the Project page, the public
actions, Agent tools and `schedule.*`, with the same decisions:
`project_create` (an explicitly chosen offer), `project_change`,
`project_list` (with `authority`, `can_*`), `project_set_status`
(`paused` / `active` / `stopped`), `project_set_schedule`, and
`project_check_now`. Personal commands and cards (`source.gmail.digest.*`,
the owner's card) never touch a Project rule
(`gmail_project_rule_not_personal`); `schedule.*` decides by `ownership`, never
by the notification conversation. A notification conversation is optional: it
decides only where results are posted, never whether a rule may be set up,
managed or run.

- **Changes** (`project_change`, effects and sent-mail coverage). Within the
  offer the rule stands on they apply at once as a new version
  (`proposal_id`); a round of the old version records nothing more. Beyond it,
  only the difference goes to the mailbox owner as one request frozen at the
  current version (`gmail_application_update.change`); the old version keeps
  running. An approval applies only to that version (`gmail_digest_changed`
  otherwise) and becomes the rule's basis (a use naming the request); a retried
  approval applies nothing again.

- New mail and the scheduled catch-up serve the same rule.
- A manual check (`run_requested_at`; migration 0027 allows it on application
  rules) runs once and moves no scheduled slot. Without Gmail push it says so
  (`push_configured: false`).
- A creator or modifier who leaves loses every right at once. The rule keeps
  running on its offer.
- A notification conversation that no longer admits its readers stops only
  the posting there: the post rechecks it under lock and the audience is never
  widened. The rule keeps running.
- Stopping a rule ends it with `gmail_project_rule_stopped`. Its results stay,
  and nothing revives it.

### 4. Dependencies wait and resume; nothing revives by itself

`gmail_digests.waiting_on` records what a Project rule waits for
([`gmailProjectRules.ts`](../../server/src/modules/sources/gmail/gmailProjectRules.ts)).

- `gmail_connection_unavailable`: a disconnect, a Google refusal, or a
  reconnect re-issuing consents. The offer stays. The rule can still be
  rescheduled. The rule's consent is revoked, so nothing is read. When the
  **same account** comes back with Agent reads on,
  `resumeProjectRulesOnConnection` re-checks the live offer. It then moves the
  offer to the new connection generation, issues a fresh per-rule consent and
  resumes the rule on its latest configuration. A rule paused meanwhile stays
  paused.
- `gmail_resource_authorization_ended`: the offer was revoked, expired or
  narrowed below the rule, the owner left the Project, or the owner turned
  reads off. The rule pauses, its use ends, and it never revives by itself. An
  editor resumes it under a live covering offer (`rebindProjectRule`).
- **Priority.** A revocation outranks a later disconnect (the rule keeps
  `gmail_resource_authorization_ended`, so a reconnect never revives it). A
  rule's own run fault (`last_error_code`) and a manual pause outlive a
  disconnect and reconnect; no editor resumes past a fault. Waiting rules ask
  for no mailbox sync. Forgetting a mailbox ends its offers and uses first
  (its rules go with the connection row).
- **Execution changes.** Any owner edit of an offer suspends, at once, every Project rule on it that
  it no longer covers, the Agent and model included (`applyGrantScopeToTasks`). A running round
  stops and the consent ends. Only an editor's explicit resume moves such a rule to the Agent and
  model the offer now names (`rebindProjectRuleWith`), keeping its history, schedule and
  isolation. A reconnect never does, and a run fault is never resumed past.
- **Forgetting a mailbox** ends its Project rules (`gmail_mailbox_forgotten`) and detaches them from
  the connection row (migration 0028). Their copies of the owner's mail are deleted: mail ledger,
  digest items and round message ids. Their content-free record and recorded results stay. A later
  connection of the same account is a new row and revives nothing.
- **Rebind** locks the mailbox, then the offer, then the rule, and resumes only
  on the same owner, Space and account, with the offer covering purpose,
  outputs, read scope, Task, the rule's Agent/model, expiry and its task cap
  (`max_tasks`): no quota is borrowed.
- A deliberate disconnect still means "nothing is owed" for **personal** rules
  ended by an earlier refusal (ADR 0034 unchanged).
- Other sources and other mailboxes are unaffected.

### 5. Re-checks and costs

One check, `projectRuleBasis`, decides a Project rule's basis at every step:
enqueue (due selection skips `waiting_on`), a manual check, a catch-up start,
dequeue/start (`admitGrantedApplicationRun`), every read of original mail and
release (`source.gmail.digest.read`), model egress (the owner's confirmed
runtime binding), every fact write (`projectRuleWriteAdmitted`; no fallback to
the owner's edit right, never for another Project) and before notifying. It
checks tenant, Project, mailbox and account; the rule's active use and its
offer — live, unexpired by the clock now (no heartbeat needed) and still
covering it (`offerShortfall`: purpose, effective outputs, read scope, Task,
Agent/model) — or the owner's approval of one request (its own basis, with or
without a standing offer); the owner still reading the Project; and the rule's
own consent. A refusal at an unattended step makes the rule wait
(`gmail_resource_authorization_ended` or `gmail_connection_unavailable`).
Changing the time switches no account and uses no one else's quota.

**Owner approvals** of a request beyond the offer (`lockApprovedGmailRequest`) take creation's
locks in its order: the owner's side of the Project, then person and Gmail mutex, then mailbox,
then offer. They then recheck:

- the mailbox is the owner's, live, at the asked generation;
- the requester still edits the Project, and the requesting Agent is still one of its Agents;
- an exception to a real offer still matches that offer. The offer is active, unexpired and at the
  request's `grant_revision`, with no shortfall beyond the approved `exceeded`.

A revoked, expired or changed offer refuses (`project_resource_grant_changed`) and is never turned
into a standalone approval or the owner's default Agent. A request made with no offer stands on the
approval alone, as before. An approved exception holds while the owner leaves its offer unchanged
(`offerChangedSince`). After an edit, the rule must fit the offer as changed. The same or less of
what was approved, such as fewer facts or sent mail already covered, needs no new request.

Credentials, budgets and execution environments reuse ADR 0008, ADR 0034 §3
and the offer's caps. There is no new cost authorization or cost sharing.

## Revision scope of earlier decisions

- **ADR 0003** (memory proposals): unchanged. Rule results are plugin records
  written through the plugin operation path, not memory.
- **ADR 0033** (Gmail Project consent): a Project rule's per-rule consent is
  now derived from the offer and re-issued on a same-account reconnect.
  Disconnects no longer end standing offers (an explicit reads-off or Project
  stop still does). Personal rules keep ADR 0033 as is.
- **ADR 0034** (application updates): the "one mailbox per Project" pairing is
  withdrawn. Project rules no longer end with their responsible person, their
  notification conversation, or a reconnect; §4 above replaces those endings
  for `ownership='project'`. Personal rules keep ADR 0034 §8 and are managed by
  their owner only.
- **ADR 0039** (Project collaboration): §1's writers-manage rule is now the
  `manage` decision. The "responsible-person handover" is superseded for Gmail
  Project rules, which need no responsible person. Creator and modifier are
  audit only. §2's scopes are evaluated by the offer (`offerCovers`), and a
  reader may offer and use their own resource.

## Implementation

- Protocol: `workAuthority.ts`; `gmail.ts` (automation `ownership`,
  `include_sent`, `waiting_on`, `authority`, `can_stop`, `can_change_schedule`,
  `can_check_now`; set_status `stopped`; `project_check_now`; personal digest
  `ownership`); `projectResources.ts` (`project_change`, operation
  `gmail_application_update.change`, offer `execution_agent_id` /
  `execution_choices`, nullable `notice_session_id`).
- Server: `access/workAuthority.ts`, `sources/gmail/gmailProjectRules.ts`,
  `gmailProjectApplicationUpdates.ts`, `projectResources/{grants,kinds,gmailApplicationUse}.ts`,
  `gmailAgentReadGrants.ts`, `gmailConnections.ts`, `gmailDigests.ts`,
  `gmailApplicationCatchUp.ts`, `monitoringStatus/scheduleTargetGmail.ts`,
  `plugins/{projectBindings,operationRegistry}.ts`.
- Migrations: server 0026 (ownership, audit columns, `waiting_on`), 0027
  (manual check on application rules), 0028 (an ended Project rule outlives
  its forgotten mailbox); PhD Application 0007 (mailbox dedup key).
- Web: `ProjectGmailUpdates` lists every Project rule (the viewer's own
  mailbox's too) with the server's `can_*`, and `ProjectGmailRuleForms` sets up
  a rule on an explicitly chosen offer and changes its facts, sent-mail
  coverage and missed-mail check; the owner's connection page shows a Project
  rule without personal controls; the offer dialog names the Agent.
- Tests: `gmailApplicationUpdatesDb.test.ts` ("ADR 0040 …" cases, including the
  §4–5 negatives, §6 changes and the two-mailbox, two-Project acceptance
  simulation, and the stage-1 follow-ups: fault vs. disconnected resume,
  mid-round expiry, approval rechecks and races, execution changes, forgetting),
  `applicationsMailFactMailbox.test.ts`, `gmailApplicationScheduleRecoveryDb.test.ts`,
  `gmailMonitoringStatusDb.test.ts`; web `GmailConnectionsCard.test.tsx`,
  `ProjectResourcesDialog.test.tsx`.

## Implementation (stage 2)

- Protocol: `workKinds.ts` (`WORK_KIND_REGISTRY`: ownerships, trigger, operations
  and limits of all 12 recurring kinds; `WorkItemAuthoritySchema`,
  `WorkVerificationSchema`); `monitoringStatus.ts` (item `work`);
  `scheduleOperations.ts` (`work.center.control`, policy `schedule.manage`).
- Server: `access/workSubjects.ts` (one work subject per kind: ownership,
  Project, owner and managers, status; last-run verification),
  `monitoringStatus/scheduleTargets.ts` (`scheduleTarget()` wraps every adapter
  in the work decision: `manage` before a change or run, `view` before a stored
  answer; a Space admin's stop-loss pause of an Automation stays the domain's, still
  with an Agent of the Project). Lock order: an Agent's `schedule.*` command locks
  the item's Project in `lockBeforeActor` (`lockWorkProjectBeforeActor`) before the
  core pins the person and the Run, the decision then takes its role and Agent-list
  locks, and only then does the domain lock its rows (Project → person → Run →
  roles → domain), so an archive, a role removal or an Agent's removal waits or is
  seen, never deadlocks; the domain's own refusal codes still speak first.
  Creation (`schedule.create_automation`) is person ∩ calling Agent for a
  Project-bound Automation, and its runner (`agent_id`) must separately be one of
  the Project's Agents (`work_execution_agent_not_admitted`),
  `monitoringStatusTool.ts` (each item carries the viewer's decision),
  `scheduleControl.ts` (`workCenterControlRegistration`, the signed-in person's
  own principal, same adapters), `access/workFailureRouting.ts` (failure routing).
  Project Gmail rule readers supply the owning Gmail authority to the shared
  work decision. The scheduler supplies that same authority for persistent
  failure routing. The Agent intersection applies to Project and system work;
  personal work is its owner's.
- First verification and history (`access/workRuns.ts`, migration 0029): each
  run records its configuration version, real trigger (scheduled, manual, push,
  catch-up, event) and outcome (`wrote`, `no_match`, `failed`, `unverified`) in
  `work_run_records`, idempotent per run key. Only current-version records
  count; policy allows and proposals are not writes; a missing record is
  `unverified`, never no-match. A manual check proves only itself
  (`manual_check_no_schedule_proof`), never the schedule, push or notification;
  without Gmail push the card says catch-up only. Redacted history for
  managers. Details and per-kind wiring: [modules/automations.md](../modules/automations.md#automation-center-adr-0040).
- Failure routing: a fixed code is classified as resource, credential, rule or
  environment and goes to the resource owner, the credential holder, the rule's
  Project managers (the `manage` decision), or the Space owners/admins. Timing is
  the failure's own (`work_failure_states`: first failure kept, cleared by a
  successful or no-match run, not by closing an alert); after 24 hours it reaches
  the Project lead once, also a lead who is a manager. Personal work notifies
  its owner only. `work_failure` alerts are deduplicated per item, code, role and
  person and carry no titles or content. Entry points: Automation fires and
  terminal runs, Gmail rounds and waits, mailbox syncs, Source processing,
  topic rounds and channel scans, Project monitoring operations, daily reports
  and PhD searches.
- Web: `/automations` (`WorkCenter`) lists every kind the person reads with the
  server's decision and acts through `work.center.control`; the Project menu
  opens it scoped to the Project (`?project=`), with no new navigation entry.
- Retirement (owner decision A): superseded. The one-time operator command
  (`retireLegacyWork{,Cli}.ts`) and its drill were removed after the owner
  confirmed no pre-cutoff configuration exists to retire; nothing at runtime
  depended on it, and the ADR 0039 migration retirement (`0049`) is unchanged.
- A Project rule that ended (stopped by its editors, or with its forgotten
  mailbox) stays listed to the Project as ended with its reason
  (`project_list.ended`, `ownership: project`); the connection is joined LEFT so
  a detached rule is not dropped.
- Tool exposure: Project resource offers and Project Gmail rule tools
  (`PROJECT_RESOURCE_TOOL_ALLOWANCE`) are declared only by a conversation that has a
  Project (a Room or a conversation opened in one); a conversation outside any
  Project keeps `schedule.*` for the person's own items only.
- Checks: `workAuthorityBoundary.test.ts` (anti-bypass), `scheduleControlLockOrderDb.test.ts`
  (real PG races with archive, member and Agent removal; stop-loss and creation
  intersection), `workCenterDb.test.ts`,
  `workRunsDb.test.ts` (versions, triggers, idempotent finish, failure timing),
  `scheduleControlSourceGoalDb.test.ts` (refused Source topics),
  `gmailMonitorSyncDb.test.ts` (superseded, quota-deferred and failing syncs'
  records); web `WorkCenter.test.tsx`; Chromium on the real backend and
  PostgreSQL: `gmailApplicationUpdatesDb.test.ts` ("Project Gmail rules and
  the automation center on real endpoints": a worker-finished manual check
  and its history, a running check closed by a pause, the same non-owner
  editor's Space-wide center, a reader, a departed member and personal
  isolation; screenshots in `WORK_CENTER_SCREENSHOTS`, default
  `/tmp/rainver-work-center`).

- Review fixes (execution basis, records, routing, center):
  - An Automation's execution basis is its responsible person's live authority
    (an active Space member; for a Project Automation also a manager of it now),
    not its creator's; archived or deleted Projects refuse execution, writes and
    notices (`project_not_active`), and a missing subject is not visible. A
    permanent refusal consumes the fire's slot (no retry spin, no private
    alert); a transient conflict retries. Gmail Project rules refuse archived
    Projects the same way.
  - Project monitoring stands on its responsible person's live write and Source
    authority at start, every dispatch and the seal (modules/automations.md
    *Several Project monitorings*).
  - Lock order includes the conversation's Project: a `schedule.*` command locks
    the Run's and the target's Projects (by id) before the person, a reader
    suffices to take that lock, and the center locks the item's Project before
    the person (`scheduleControlLockOrderDb.test.ts`: cross-Project, reader and
    center races on real PostgreSQL, no deadlock or lock timeout).
  - An approved request past its offer's expiry still counts toward the
    offer's task cap, so a second approval beyond `max_tasks` is refused before
    and after the expiry sweep.
  - Run records keep the real trigger (migration 0030), Gmail monitors and
    mailboxes record each sync, an unrecorded start never proves the current
    version, failure escalation runs from the scheduler without a new attempt,
    and the center reads every kind's stored rule (modules/automations.md
    *Automation center*).

## Integration checklist (other domains)

| Domain | Recurring work today | On the work decision |
|---|---|---|
| Automations, Gmail, Project monitoring, Sources (goal, channel, processing rule), capture report, PhD search/reminders | the 12 kinds | yes (list, schedule control, center) |
| Board tasks, reading, notes, Knowledge, files | none scheduled; one-off commands under their own authorizers | not applicable until they schedule work; a new kind must join `WORK_KIND_REGISTRY` (CI refuses otherwise) |
| Research workflow bridge, knowledge maintenance | system Automations | `system` ownership through the Automation subject |
| Plugin writes and permissions | through the owning kind's Run and consent | consent and offer stay the execution basis; not a second decision |
| Audit and integrations | `work_failure` alerts, policy decisions | routing reads the same decision; no separate audit store |

## Enforcement per kind (what is wired where)

Every kind is read, listed and controlled (page, API, Agent tool, automation
center) only through `loadWorkSubject` → `decideWorkAuthority` (`view`/`manage`
in `scheduleTargets.ts`, the list in `monitoringStatusTool.ts`), and every kind
that runs records its runs (`access/workRuns.ts`). Every kind's real execution
also asks the same decision as the work itself (`workCapabilityRefusal` /
`assertWorkCapability` in `access/workSubjects.ts`: the subject loaded fresh,
no actor, so a missing subject is `not_visible` and the work's own basis
decides). That gate reads each kind's status, Project state and execution
basis (`basis()`: the responsible person's live standing, never a stored
creator's id), so the center's "can run" and the runtime refusal share one
source; the domain's own rechecks stay under it. The gate never calls itself:
loaders, `budget.ts` and `gmailProjectRules.ts` build bases without it.
`workAuthorityBoundary.test.ts` fails CI when an entry point below stops
asking it.

| Kind | Dequeue / before each effect (`execute`) | Writes during the run (`write`) | Notification (`notify`) |
|---|---|---|---|
| Automation (Agent task, Workflow, native) | `prepareFire` → `assertWorkExecutes` in the admission transaction `fire` reruns before every effect; then its own manage/writer and policy checks | through the operation core: the Run's Agent and Project pinned, each action authorized live | the run's own conversation; failures via `work_failure` routing |
| Gmail application rule (Project / personal digest) | `startGmailDigestDelivery`: an archived Project is not due (no revocation, no alert); then the grant admission and the gate; each step `admitProjectRuleStep` / `projectRuleBasis` | `settleGmailDigestRun` writes only while consent and the `write` decision stand | the Project conversation (`notice`) / the owner |
| Gmail mailbox, monitor | `gmailMailboxSync.ts` claim: the mailbox's gate (refused → parked), monitors and Project rules filtered by `admittedRules` (an archived Project's rule is left out without holding up the others); `settle` filters the same way | ledger writes under the same lease and generation | the owner only |
| Project monitoring | `worker.ts`: the gate at start, then `monitoringExecutionBasis` re-read (`rebase`) at start, the processing phase, every annotation batch and every rule run, so a handover runs as the newly responsible person or refuses | collection through Source admission, as that person | Project digest |
| Source topic | `goals/worker.ts` `runSourceGoalTick`: `execute` before anything; refused → run failed `work_*`, binding untouched | `write` before materializing | its owner |
| Source channel | `extractionWorker.ts` `assertChannelScanAdmitted` before a scheduled scan's start | Source writers | its owner |
| Processing rule | `postProcessing/service.ts` `executeRule` (not a forced owner run), `fireScheduledRule`, `runRuleForItems` | processing writers | the rule's own destination |
| Daily report | `dailyReports/jobHandler.ts` `gate()` for automation-origin jobs, with `daily_capture.run` policy | the report job | the owner only |
| PhD search | `phdSearchSchedule.ts` slot admission (`execute`) and `phdSearchRunAdmission` (`write`) | plugin writes through the package's own role | the recipient check before a notice |
| PhD reminders | derived; no run | — | `phdApplicationReminders.ts` `deliver()` asks `notify` before each notice |

A person-bound resource or credential that stops standing (an owner who left,
a lost Project write) makes the work wait with `resource_owner_left` /
`editor_resumes`; it never borrows another member's authority. A manager or
creator leaving does not stop Project work whose responsible person still
stands. Work without such an independent basis keeps the stop-loss limits.

Run records: a stopped missed-mail check (pause, end, revocation, disconnect,
version change, retirement) is closed as `unverified` by the same write that
clears it (`closeStoppedCatchUpRuns`, with the heartbeat as a backstop); a
mailbox sync that loses its lease, is superseded by a reconnect or waits on a
quota ends its runs `unverified`, and a later claim closes a lost lease's runs.
A success with no recorded start clears no failure; failure and clearing
serialize per item (`lockWorkFailureItem`) together with their alerts.

The Space-wide center lists the person's own items plus every readable
Project's shared Gmail rules (deduplicated, one bound, with the Project's
name); a Project view lists that Project. Only managers receive stored rules
and run history; readers get the safe state, result and next time. Leaving a
Project removes its items at once.

## Not yet

- Domain refusals keep their own codes (`schedule_not_manager`, …); only the
  shared gate answers `work_*`.
- PhD reminders have no runs.
- The Agent/model comparison of an offer covers Agent, runtime profile, model
  provider and model name only.
