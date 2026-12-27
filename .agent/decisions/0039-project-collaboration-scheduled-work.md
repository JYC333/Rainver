# ADR 0039 — Project collaboration on scheduled work

Date: 2026-12-19

Status: accepted

Numbered 0039: earlier code and guides already cite 0035–0038 for Gmail and
Room decisions recorded inside their module guides.

## Context

Scheduled and automatic work inside a Project was effectively personal: only
the person who set a task up could change, reschedule or restart it, even when
it was the Project's work and its results were the Project's. Fixing that one
scenario at a time (first Gmail application updates, then the next kind) would
never end. The owner decided on one general rule for Project collaboration,
covering every kind in the [Schedule control coverage table](../modules/automations.md#schedule-control-coverage),
and accepted that pre-upgrade task configuration is cleared once instead of
carried forward.

## Decision

### 1. One authority rule for a Project's shared work

A Project's shared automation and its related data are managed by the
Project's effective writers (owner/member write roles; Space owner/admin who
also read the Project). They create, change, reschedule, pause, resume, run
now and stop it. Its creator is recorded as provenance only and gains no
exclusive right; a viewer reads it. An explicit restriction may name the
people (or, for a resource, the Tasks, purposes and scopes) that may use it;
the Project's owner-level people keep managing it.

Personal work stays personal, Projects and Spaces stay isolated, and kinds
that belong to one person (their capture report, their reminders, their
private summaries) or that are derived/event-driven (a mailbox's checks, a
monitor that reacts to mail) keep that owner and get no artificial clock.

Every surface — direct API, Agent tool, list, card, UI and the queue at its
due time — applies the same rule, and it is read live when a change is
confirmed and when work executes, so departure, a role change, expiry,
revocation or a budget limit stops the next run. An Agent acts with the
intersection of the requesting person's and its own effective authority.

The person an unattended run uses is its **responsible person**: who last set
up what or when it runs (ADR 0003 §5 "who set the unattended work up"). A
collaborator who changes the rule or turns it back on becomes responsible and
their own consent is recorded; the previous person's consent for that task
ends. Nobody's schedule runs on another person's grant, and audit records the
real operator. The policy rules are not opened globally; the existing Project
access, policy, System Action and Automation mechanisms carry the rule.

### 2. Resource scopes are independent of membership

A connected source (Gmail and others) is offered to a Project only by its
owner's explicit authorization, with a Project scope by default and optional
limits to Tasks, members, purposes, read scopes, outputs, quotas and expiry.
Within scope, any number of the Project's tasks reuse it and changing their
timing needs no new approval; outside scope, the request goes to that
resource's owner and continues after approval without switching accounts.
Raw private data (mail bodies), credentials and revocation stay protected and
are never reachable through Project membership. A new member inherits only a
scope granted explicitly to current and future members, joining a Project is
decoupled from resource approvals, leaving ends access at once, and no earlier
personal authorization is widened.

### 3. Independent tasks

The same Project, source and kind may hold several independent tasks, also
identical ones when explicitly asked for. An explicit create always creates, an
explicit edit changes only its target, an ambiguous request asks which one.
Retries are idempotent; each task has its own schedule and state, while the
underlying source synchronization is shared and effects are deduplicated by
their business effect and remain traceable. `ScheduleSpec` free rules and
run-now-without-moving-the-schedule are kept.

### 4. One-time retirement of pre-upgrade configuration (option A)

The upgrade that introduces this rule clears every pre-upgrade user
automation task configuration once; people rebuild their tasks afterwards.
There is no compatibility layer and no dual read. Old pending work, cards and
task-specific consents never come back, and a repeated run never removes a
task created after the upgrade. Business data, mail, application facts,
history and outputs, account connections, independent authorizations,
memberships, Project board Tasks and system maintenance jobs stay. The
migration is maintenance-only (offline, after the pre-migration dump) and
records what it retired; recovery is restoring that dump.

## Implementation

The server steps numbered `0049`–`0057` below are now part of
`0025_information_notes_and_automation.sql` under ADR 0025.

- Rule 1 for Automations (Agent tasks and Workflows bound to a Project):
  `canManageAutomation`, the responsible-person handover and
  `manager_user_ids` — [Automations](../modules/automations.md#status).
- Rules 1–2 for Gmail application updates shared with a Project: any Project
  editor changes a shared rule's missed-mail check in place, pauses, resumes or
  runs it now within the mailbox owner's live Project consent, without a card
  and without reading the mailbox (`setProjectApplicationAutomationSchedule`,
  `source.gmail.application_updates.project_set_schedule`, and the
  `schedule.*` tools) — [Sources](../modules/sources.md).
- Rule 2 for Gmail mailbox shares: joining a Project no longer drafts a
  mailbox approval; a Project-wide share covers the readers at approval unless
  its owner includes future members (`member_user_ids`, migration
  `0051_gmail_delegation_member_scope`) — [Sources](../modules/sources.md#shared-project-scope).
- Rule 2 for offered resources: Project resource grants (`server/src/modules/projectResources/`, migrations
  `0053_project_resource_grants` and `0054_project_resource_use_per_resource`). A member's Gmail mailbox offered
  for application updates (`source.gmail.application_updates.project_create`) and a member's Project Source
  offered for Project topics (`source.goal.follow`, `sources/goals/grantedSources.ts`), and for Project
  monitoring or processing rules (purposes `project_monitoring`, `processing_rule`, migration
  `0057_project_source_work_purposes`, `projectResources/sourceWork.ts`): a covered writer proposes, retimes,
  resumes and runs their own monitorings and Project rules on it without managing the connection, each running as
  them. Each run is checked again,
  and the daily cap counts only Runs that start. Requests beyond an offer go to the owner's card, and the Project
  menu's Shared resources shows offers and requests —
  [Projects](../architecture/PROJECTS.md#project-resource-grants),
  [Source Goals](../architecture/SOURCE_GOALS.md#sources-offered-to-a-project).
- Rule 4: migration `0049_retire_legacy_user_automations` (kept in
  `server/migrations/0025_information_notes_and_automation.sql`) ran once; no
  runtime path reads its marks any more, and `0032` drops its ledger table.
- Rule 3 for Gmail summaries and application updates: migration
  `0052_gmail_independent_digests` (drops `uq_gmail_digests_live`, consent per
  task `plugin_data_grants.subject_id`, `gmail_digests.rebuilt_from_digest_id`),
  `resolveGmailTaskTarget` (`digest_id` / `create_new`, ambiguous requests answered
  with candidates) — [Sources](../modules/sources.md#several-tasks-of-one-kind-adr-0039-3).
  This supersedes the one-live-rule-per-mailbox-and-Project statements of ADR
  0033–0036 for these kinds; the one mailbox ↔ one Project pairing of application
  updates stays.
- Rule 3 for Sources: several confirmed Following topics on one Channel join its
  scheduling instead of being refused (`takeGoalSchedulingOwnership`), each with its
  own tick, cursor, limits and pause, sharing the Channel's fetch unit; migration
  `0055_source_processing_rules_independent` lets processing rules share a name and
  configuration; `source.gmail.monitor.propose` `create_new` makes an identical
  monitor on purpose — [Source Goals](../architecture/SOURCE_GOALS.md),
  [Sources](../modules/sources.md).
- Rule 3 for PhD opportunity searches: several per person and Project, addressed by
  `search_id` (`opportunity_schedule.list`, `create_new`, ambiguity answered with
  candidates), each with its own Run and revision; opportunities stay deduplicated
  Project-wide — [Official optional modules](../architecture/OFFICIAL_OPTIONAL_MODULES.md#recurring-opportunity-search-and-reminders).
- Rule 3 for Project monitoring: several independent monitorings per Project
  (migration `0056_project_independent_monitorings`), addressed by `monitoring_id`
  (`create_new` adds one, identical ones too; ambiguity answered with candidates,
  `MonitoringTargetChoice`), each with its own versions, schedule, pause and runs;
  the Project's daily total, its digest and item deduplication stay shared —
  [Automations](../modules/automations.md#several-project-monitorings).
- Rule 2 follow-ups: an offer narrowed below a topic's version asks its owner again
  when the topic is followed again; previews and inspection of an offered Source count
  as runs; the owner revokes from their own conversation through an owner-only card
  (`project.resource_grant.propose_revoke`); the Shared resources dialog sets an
  offer's Tasks and recorded outputs and never shows Tasks the reader cannot read —
  [Projects](../architecture/PROJECTS.md#project-resource-grants).
- The per-kind status of rules 1–3 (which kinds already follow them and which
  remain) is kept in the coverage tables of the same guide
  ([rule 3](../modules/automations.md#independent-tasks-of-one-kind-adr-0039-3)).
