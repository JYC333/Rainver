# Module: Policy

## Purpose

Centralized risk-routing layer. Decides whether sensitive actions are **allowed**,
**denied**, or must go through **approval/proposal review**. Policy is not an enterprise
RBAC/ABAC platform — it is a lightweight, code-owned permission layer that routes risk.

## What policy IS

- A risk-routing layer that gates sensitive actions.
- A canonical registry of every sensitive action the system can perform.
- An approval resolver that checks whether a human actor has authority to apply a proposal.
- A hard invariant enforcer for structural constraints (cross-space memory reads, unknown target Spaces, raw private-memory egress, approval-proof and personal-context sentinels).

## What policy IS NOT

- Not enterprise RBAC/ABAC.
- Not a policy DSL (no expression language).
- Not a policy UI.
- Not a membership system — `SpaceMembership` roles (`guest`, `member`, `reviewer`, `admin`, `owner`) are the membership source of truth.
- "Forbidden" is **not** a risk level. Forbidden behavior is represented as `decision=deny`.

## Owns

- `engineCheck` (`server/src/modules/policy/decisionCore.ts`) — stateless built-in rule evaluation (per-request).
- `PolicyActionDefinition` registry (`packages/protocol/src/policy.ts`) — canonical code-owned list of sensitive actions.
- `UnknownPolicyActionError` — raised by `requireActionDefinition()` for unregistered actions. Unknown actions never silently fall through.
- `PolicyDecision` — structured decision result with audit fields.
- Proposal apply gate (`server/src/modules/policy/gateway.ts`) — `checkProposalApplyPolicy`, `effectiveProposalRisk`, `ProposalRiskLevelError`.
- Active enforcement service (`server/src/modules/policy/service.ts`) — service-authenticated internal policy ports.
- Runtime Context Policy persistence and resolution (`server/src/modules/policy/runtimeContextPolicyRepository.ts`, `runtimeContextPolicyResolver.ts`).
- Durable policy decision tracing/audit (`server/src/modules/policy/auditWriter.ts`).
- Bounded post-denial authorization requests
  (`authorization_requests` and
  `server/src/modules/policy/authorizationRequestService.ts`). A request on an
  owner-only Run (`contentOwnerOnlySql('run', …)`) is listed and decidable by
  its owner alone. A pending core data tool consent request ends as `expired`
  (no decider, Run cancelled) when what it would allow goes away
  (`consentRequestLifecycle.ts`, ADR 0033). An approval writes only while,
  under the Run lock it holds, the Run still waits for exactly that request
  (`waiting_for_review` with that `authorization_request_id`, the resume's own
  predicate); otherwise it is a 409 `authorization_request_run_not_waiting`
  and the request can only be rejected. Approval lock order: Project audiences
  (the frozen consent Project included) → people → Agent → Run `FOR SHARE` →
  a core data tool's bound resource `FOR SHARE` (`CoreDataTool.lockBinding`)
  → request `FOR UPDATE` → consent rows. Every writer that ends a pending
  request keeps that order from where it starts: Project membership (Project →
  request), review timeout (Run → request), Gmail connection writers
  (connection `FOR UPDATE` → consents → request).

## Does Not Own

- User authentication (auth module).
- Proposal creation UI or workflow (proposals module).
- Agent runtime policy (stored on `AgentRuntimeProfile.runtime_policy_json` and
  snapshotted onto runs, then read by runners).

`POLICY_APPROVER_MAX_RISK` in `packages/protocol/src/policy.ts` is the shared
role ceiling value set (owner critical, admin high, reviewer medium), consumed by
`policy/decisions.ts` and web Run-control eligibility. Enforcement stays in
the server; the shared table grants no authority on its own.

Policy does not own proposal mutations. Authorization-request approval uses
the same transaction-bound ActionApprovalGrant writer as the public operations.
Its approve/reject URLs are formal core adapters with strict keyed inputs.
`AuthorizationRequestService.decideInTransaction` joins the same query port,
retaining grant policy admission and audit without recursively dispatching an
operation. Approval pins the original requester's Agent/Run release closure
(Project, Folder, Room, memberships and grants), separately checks their current
reach and the deciding Space owner, and commits the bounded grant, decision and
reconcile Job together. Owner rejection remains possible after requester exit.
The create-from-denial owner also joins existing transactions and locks its Run
before inserting/upserting the request. Real-PG `runToolGroup` cases cover keyed
REST/generic replay, requester/owner revocation, raw outer rollback and mandatory
operation audit commit failure with same-key recovery.

Owner-started Reading goal setup can request a pending Source activation review
without a second Run grant merely to submit the proposal. The owning Sources
check proves the current user-message/goal/Agent/Session/Project/cycle binding;
only `source.channel.propose_activation` receives that request-only exception.
Activation still requires the canonical proposal applier or an independently
existing human grant. Source Goal authorization joins the caller's transaction
for its audit and uses the original server configuration to resolve policies.
An unavailable mandatory audit aborts approval. Best-effort connection audits
use a savepoint so a failed audit insert leaves the business transaction usable. See [Source Goals](../architecture/SOURCE_GOALS.md#source-setup-confirmation).

## Key Models

```
PolicyDecision (selected fields)
  decision        — allow | deny | require_approval
  message         — required string
  risk_level      — defaults to low
  policy_source   — defaults to builtin
  reason_code     — optional nullable outcome code for runtime branching
  policy_rule_id  — optional nullable rule or invariant identifier
  audit_code      — optional nullable audit search key
  actor_type      — optional nullable string
  actor_id, actor_ref, space_id, resource_type, resource_id

Engine context (selected PolicyCheckRequest fields, then req.context)
  action, space_id, resource_space_id, actor_type, actor_id, actor_ref
  resource_type, resource_id, proposal_id
  context examples: agent_status, agent_tool_permissions, tool_name

PolicyActionDefinition:
  action, resource_type, agent_resource_type (optional), default_risk_level, default_decision
  audit_required, approval_capability, default_required_approver_role
  current_enforcement_point, description, record_failure_mode
  lifecycle_status: wired_direct | wired_via_proposal | reserved

RiskLevel: low | medium | high | critical
Decision: allow | deny | require_approval
```

The [protocol](../../packages/protocol/src/policy.ts) declares `audit_code`
and `policy_rule_id` on the audit envelope. [PolicyDecisionRecord](../../docs/POLICY_AND_PRIVACY_BOUNDARIES.md#6-policydecisionrecord)
has no dedicated `reason_code` column. Neither policy service mapping copies
it automatically. Direct audit writers assemble their own metadata.
[Run events and Automation snapshots](../../docs/POLICY_AND_PRIVACY_BOUNDARIES.md#policy-decision-tracing)
can retain it separately.

## Canonical Action Registry

[Protocol `POLICY_ACTION_REGISTRY`](../../packages/protocol/src/policy.ts)
defines the core actions. [`loadActionRegistry(config)`](../../server/src/modules/policy/actionRegistry.ts)
combines the cached core definitions with [`pluginPolicies(config)`](../../server/src/modules/plugins/operationRegistry.ts)
for plugin operations and Jobs registered under that server configuration. Without
a configuration or registered contributions, the result contains only core actions.

**The policy service is the production enforcement entry point.** `engineCheck`
alone is not enforcement; it is the stateless rule evaluator inside the active
authority. Sensitive business actions call `enforce()` or
`enforceProposalApply()` through `server/src/modules/policy/service.ts`.
Compatibility fixtures lock the pure decision behavior.

For an unknown name, `requireActionDefinition()` throws `UnknownPolicyActionError`.
The [gateway](../../server/src/modules/policy/gateway.ts) returns DENY
(`unknown_policy_action`) for the same name. For standalone requests with
registered names, `computeDecision` uses the following lifecycle rules.

- `wired_direct` checks hard invariants before evaluating rules and defaults.
  This classification and `current_enforcement_point` alone cannot establish
  whether a business caller uses the action.
- `wired_via_proposal` returns DENY (`policy_action_via_proposal_only`).
  Acceptance uses the [proposal.apply gate](#proposal-apply-gate).
- `reserved` returns DENY (`policy_action_not_implemented`) regardless of the default.

The human commands `knowledge.note.link.create`, `knowledge.note.link.delete`
and `knowledge.note.jot` [map to `note.link.create`](../../packages/protocol/src/sourceObjectOperations.ts).
The operation executor enforces this `wired_direct` action (low risk, default
allow, mandatory fail-closed audit). [Note operations](../../server/src/modules/knowledge/noteLinkOperations.ts)
retain Note, target and Project access checks and grant no Agent authority.

### Wired actions

The table shows selected core definitions and their enforcement paths.

| Action | Resource | Risk | Default Decision | Enforcement |
|---|---|---|---|---|
| `runtime.execute` | run | medium | allow | `server/src/modules/runs/orchestrationService.ts` |
| `run.spawn_child` | run | medium | require_approval (decided by `ruleRunSpawnChild`) | `server/src/modules/agentGroups/service.ts` via `enforce()` |
| `authorization.request.create` | authorization_request | medium | allow (audit_required) | `server/src/modules/policy/authorizationRequestService.ts` |
| `policy.action_grant.create` | action_approval_grant | high | allow (audit_required) | Operation core via `policy/actionGrantOperations.ts`; internal request approval via `authorizationRequestService.ts` |
| `policy.action_grant.revoke` | action_approval_grant | high | allow (audit_required) | Operation core via `policy/actionGrantOperations.ts` |
| `runtime_context_policy.change` | runtime_context_policy | high | deny | `server/src/modules/policy/runtimeContextPolicyRepository.ts` |
| `work_context_setup.change` | work_context_setup | medium | deny | `server/src/modules/runtimeContext/workContextService.ts` |
| `runtime.use_credential` | credential | high | require_approval (never reached: the rule decides every origin) | `policy/credentialSpend.ts` (`authorizeCredentialSpend`) |
| `context.inject_memory` | memory | low | allow | [Automation preflight simulation only](#wired-enforcement-points) |
| `context.render_for_runtime` | context | low | allow | [Automation preflight simulation only](#wired-enforcement-points) |
| `project_folder.write_patch` | project_folder | high | require_approval | projectFolders/proposal appliers |
| `project_folder.apply_patch` | project_folder | high | require_approval by default; direct user Save to Folder context allows | `server/src/modules/projectFolders/repository.ts` via `enforce()` after draft/version and Host checks; no Proposal is created |
| `artifact.persist` | artifact | low | allow (audit_required) | run materialization |
| `proposal.create` | proposal | low | allow | [Mapped commands and specific insertion paths](#proposal-creation-and-application) |
| `proposal.apply` | proposal | medium | require_approval | proposal apply service via `enforceProposalApply()` |
| `project_folder.read` | project_folder | low | allow | projectFolders repository via `enforce()` |
| `input_resource.read` | conversation_input_resource | low | allow (audit_required) | `server/src/modules/sessions/conversationInputResourceService.ts` |
| `input_resource.search` | conversation_input_resource | low | allow (audit_required) | `server/src/modules/sessions/conversationInputResourceService.ts` |
| `agent.config_update` | agent | high | allow (audit_required) | Legacy `wired_direct` entry with no business caller. Human `agent.update` and `agent.config.update` use `agent.definition.manage`. |
| `source.connection.manage` | source_connection | medium | allow (audit_required) | sources routes via `enforce()` |
| `source.item_create` | source_item | low | allow (audit_required) | sources routes via `enforce()` |
| `source.item_update` | source_item | low | allow (audit_required) | sources routes via `enforce()` |
| `evidence.create` | evidence | low | allow (audit_required) | sources routes via `enforce()` |
| `evidence.update` | evidence | low | allow (audit_required) | sources routes via `enforce()` |
| `evidence.link` | evidence | low | allow (audit_required) | sources routes via `enforce()` |
| `project.source.bind` | project_source | medium | allow (audit_required) | projects routes via `enforce()` |
| `project.operation.manage` | project_operation | low | allow (audit_required) | projects routes via `enforce()` |
| `inquiry.thread.create` | project | low | allow (audit_required) | `server/src/modules/systemActions/systemActionDispatcher.ts` |
| `research.acquisition.start` | inquiry_thread | medium | allow (audit_required) | `server/src/modules/projectResearch/pipeline/researchAcquisitionService.ts` |
| `research.acquisition.cancel` | project_operation | low | allow (audit_required) | `server/src/modules/projectResearch/routes.ts` + system-action policy gate |
| `source.custom.create` | source_connection | medium | allow (audit_required) | sources routes via `enforce()` |
| `source.custom.generate` | source_connection | medium | allow (audit_required) | sources routes via `enforce()` |
| `source.custom.test` | source_connection | low | allow (audit_required) | sources routes via `enforce()` |
| `source.custom.activate` | source_connection | medium | allow (audit_required) | sources routes via `enforce()` |
| `source.custom.repair` | source_connection | medium | allow (audit_required) | sources custom source routes via `enforce()` |
| `source.custom.rollback` | source_connection | medium | allow (audit_required) | sources custom source routes via `enforce()` |
| `source.custom.credential_create` | custom_source_credential | high | allow (audit_required) | sources custom source routes via `enforce()` |
| `source.recipe.create` | source_connection | medium | allow (audit_required) | source recipe routes via `enforce()` |
| `source.recipe.activate` | source_connection | medium | allow (audit_required) | source recipe routes via `enforce()` |
| `source.recipe.dry_run` | source_connection | low | allow (audit_required) | source recipe routes via `enforce()` |
| `source.custom.settings_update` | custom_source_settings | medium | allow (audit_required) | sources settings routes via `enforce()` |
| `retrieval.search` | retrieval_tool | low | deny (allow only by rule) | managed retrieval tools via `enforce()` |
| `retrieval.brief` | retrieval_tool | low | deny (allow only by rule) | managed retrieval tools via `enforce()` |
| `memory.retrieval.search` | retrieval_tool | low | deny (allow only by rule) | managed retrieval tools via `enforce()` |
| `memory.retrieval.brief` | retrieval_tool | low | deny (allow only by rule) | managed retrieval tools via `enforce()` |
| `project.summary.search` | retrieval_tool | low | deny (allow only by rule) | managed retrieval tools via `enforce()` |
| `project.summary.brief` | retrieval_tool | low | deny (allow only by rule) | managed retrieval tools via `enforce()` |
| `source.retrieval.search` | retrieval_tool | low | deny (allow only by rule) | managed retrieval tools via `enforce()` |
| `source.retrieval.brief` | retrieval_tool | low | deny (allow only by rule) | managed retrieval tools via `enforce()` |
| `conversation.history.read` | session | low | allow (audit_required) | `server/src/modules/sessions/conversationHistorySystemActionExecutors.ts` |
| `relation.write` | space_object | medium | allow (audit_required) | `server/src/modules/relations/operations.ts`; owner/Project and source-reference authority under core transaction |
| `reader.write` | reader_document | low | allow (audit_required) | `server/src/modules/reader/operations.ts`; Reader target fence and nested document closure under core transaction; position/range bodies via the Reader write Job |
| `space.create` | space | low | allow (audit_required) | `server/src/modules/spaces/operations.ts`; household/team creation by an active person, creator becomes owner |
| `space.membership.manage` | space | medium | allow (audit_required) | `server/src/modules/spaces/operations.ts`; invitation at or below the live inviter role, hashed caller secret; atomic claim by the invited account |
| `space.settings.update` | space | medium | allow (audit_required) | `server/src/modules/spaces/operations.ts`; owner/admin under locked membership; embedding backfill Job intent in the same transaction |
| `content.access.manage` | content | medium | allow (audit_required) | `server/src/modules/contentAccess/operations.ts`; owner or Space owner/admin, disclosure-gated narrowing, canonical Memory version, tainted widening to `egress_review` |
| `source.goal.manage` | source_goal | medium | allow (audit_required) | `server/src/modules/sources/goals/operations.ts` (core goal commands); Agent goal actions through the Dispatcher |
| `project.monitoring.configure` | project | medium | allow (audit_required) | `server/src/modules/projects/monitoring/routes.ts` |
| `research.result.read` | project_operation | low | allow (audit_required) | `server/src/modules/systemActions/systemActionDispatcher.ts` |
| `research.result.adopt` | project_operation | medium | allow (audit_required) | `server/src/modules/systemActions/systemActionDispatcher.ts` |
| `source.backfill.plan` | source_backfill_plan | medium | allow (audit_required) | `server/src/modules/sources/sourceBackfillService.ts` |
| `source.backfill.manage` | source_backfill_plan | medium | allow (audit_required) | `server/src/modules/sources/routes.ts` |
| `task.plan.propose` | plan | medium | allow (audit_required) | `server/src/modules/systemActions/systemActionDispatcher.ts` |
| `project.brief.propose` | project_brief_version | medium | allow (audit_required) | `server/src/modules/systemActions/systemActionDispatcher.ts` |
| `task.list` | project | low | allow (audit_required) | `server/src/modules/systemActions/systemActionDispatcher.ts` |
| `proposal.list` | project | low | allow (audit_required) | `server/src/modules/systemActions/systemActionDispatcher.ts` |
| `research.operation.list` | project | low | allow (audit_required) | `server/src/modules/systemActions/systemActionDispatcher.ts` |
| `memory.write` | memory_entry | medium | allow (audit_required) | `server/src/modules/systemActions/systemActionDispatcher.ts` |
| `inquiry.thread.list` | project | low | allow (audit_required) | `server/src/modules/systemActions/systemActionDispatcher.ts` |
| `inquiry.problem.read` | inquiry_thread | low | allow (audit_required) | `server/src/modules/systemActions/systemActionDispatcher.ts` |
| `inquiry.work.record` | inquiry_thread | low | allow (audit_required) | `server/src/modules/systemActions/systemActionDispatcher.ts` |
| `inquiry.round.close` | inquiry_thread | low | allow (audit_required) | `server/src/modules/systemActions/systemActionDispatcher.ts` |
| `inquiry.iteration.record` | inquiry_thread | low | allow (audit_required) | `server/src/modules/systemActions/systemActionDispatcher.ts` |
| `inquiry.knowledge.promote` | knowledge_promotion_candidate | medium | allow (audit_required) | `server/src/modules/systemActions/systemActionDispatcher.ts` |
| `task.create` | project | medium | allow (audit_required) | `server/src/modules/systemActions/systemActionDispatcher.ts` |
| `proposal.decide` | proposal | medium | allow (audit_required) | `server/src/modules/systemActions/systemActionDispatcher.ts` |
| `task.report` | task | low | allow (audit_required) | `server/src/modules/systemActions/systemActionDispatcher.ts` |
| `task.handoff` | task | low | allow (audit_required) | `server/src/modules/systemActions/systemActionDispatcher.ts` |
| `task.delete` | task | medium | allow (audit_required) | `server/src/modules/systemActions/systemActionDispatcher.ts` |
| `task.status.set` | task | medium | allow (audit_required) | `server/src/modules/systemActions/systemActionDispatcher.ts` |
| `artifact.declare` | task | low | allow (audit_required) | `server/src/modules/systemActions/systemActionDispatcher.ts` |
| `task.complete` | task | medium | allow (audit_required) | `server/src/modules/systemActions/systemActionDispatcher.ts` |
| `handoff.write` | host_thread | low | allow (audit_required) | `server/src/modules/systemActions/systemActionDispatcher.ts` |
| `task.request_review` | task | low | allow (audit_required) | `server/src/modules/systemActions/systemActionDispatcher.ts` |
| `memory.create` | memory | medium | require_approval | via `proposal.apply` |
| `memory.update` | memory | medium | require_approval | via `proposal.apply` |
| `memory.archive` | memory | medium | require_approval | via `proposal.apply` |
| `knowledge.create` | knowledge | medium | require_approval | via `proposal.apply` |
| `knowledge.update` | knowledge | medium | require_approval | via `proposal.apply` |
| `knowledge.archive` | knowledge | medium | require_approval | via `proposal.apply` |
| `claim.create` | claim | medium | require_approval | via `proposal.apply` |
| `claim.update` | claim | medium | require_approval | via `proposal.apply` |
| `claim.archive` | claim | medium | require_approval | via `proposal.apply` |
| `object_relation.create` | object_relation | medium | require_approval | via `proposal.apply` |
| `object_relation.delete` | object_relation | medium | require_approval | via `proposal.apply` |
| `object_profile.create` | object_schema | high | require_approval | via `proposal.apply` |
| `object_profile.update` | object_schema | high | require_approval | via `proposal.apply` |
| `object_profile.deprecate` | object_schema | high | require_approval | via `proposal.apply` |
| `object_profile.archive` | object_schema | high | require_approval | via `proposal.apply` |
| `claim_candidate_packet` | proposal | medium | require_approval | via `proposal.apply` |
| `relation_discovery_packet` | proposal | medium | require_approval | via `proposal.apply` |
| `memory_maintenance_packet` | proposal | medium | require_approval | via `proposal.apply` |
| `retrieval_maintenance_packet` | proposal | medium | require_approval | via `proposal.apply` |
| `retrieval_diagnostics_packet` | proposal | medium | require_approval | via `proposal.apply` |
| `skill.import` | skill_package | medium | require_approval | via `proposal.apply` |
| `runtime_skill.binding_update` | skill_binding | high | require_approval | via `proposal.apply` |
| `source.connection.activate` | source_connection | high | require_approval | via `proposal.apply` (`source_channel_activation`) |
| `source.backfill.start` | source_backfill_plan | high | require_approval | via `proposal.apply` (`source_backfill_start`) |
| `automation.create` | automation | high | require_approval | [Configuration commands](../../server/src/modules/automations/operations.ts) and [service](../../server/src/modules/automations/service.ts) both enforce this action for creation and self-service `automation.autonomy.configure` (including reconfiguration). |
| `automation.update` | automation | high | require_approval | Command and `update()` enforce separately. Only the Automation owner can edit or reactivate. A Space admin/owner may only pause or archive another person's Automation. See [inputs and audit](../architecture/POLICY_ENFORCEMENT_INVENTORY.md#policy-table-wiring-summary). |
| `automation.fire` | automation | medium | require_approval | [Manual command](../../server/src/modules/automations/fireRequests.ts) plus `prepareFire()` enforcement. [Scheduled admission and worker rechecks](automations.md#trigger-model) also use `prepareFire()`. [Agent policy simulation](../../docs/POLICY_AND_PRIVACY_BOUNDARIES.md#automation-policy-preflight) is separate. |

Memory/Retrieval review packet actions keep private packet creator-only
authorization in their appliers. Space-wide review is a separate explicit path:
only `visibility = space_shared` packets with payload
`review_scope = space_ops` can be accepted by non-creators, and only when the
Space `context_ops_review_mode` setting permits that reviewer role.

See [proposal creation and application](#proposal-creation-and-application)
for the creation checks and audit requirements by source.

Ordinary Agent definition edits through `agent.update` or `agent.config.update`
are human commands under `agent.definition.manage`. An `agent.update` limited
to `name`, `description`, `role_instruction` or `status` updates the `agents`
row directly without creating a version. Versioned configuration changes
through either command append an immutable `AgentVersion`. Neither command
invokes the legacy policy action `agent.config_update` or creates an
`agent_config_update` proposal.
See [Agent configuration permissions](../../docs/THREAT_MODEL.md#threat-8-agent-self-modification--privilege-escalation).

### Reserved actions — lifecycle_status=RESERVED

These nine core policy names have `current_enforcement_point="not_implemented"`.
The restriction applies to the exact policy name. A related product operation
can use a separate gate, as proposal acceptance does with `proposal.apply`.

| Action | Resource | Risk | Default Decision |
|---|---|---|---|
| `context.use_personal_grant` | personal_memory_grant | high | require_approval |
| `artifact.export` | artifact | high | require_approval |
| `proposal.approve` | proposal | medium | require_approval |
| `memory.read_private` | memory | high | require_approval |
| `memory.promote_shared` | memory | high | require_approval |
| `tool_binding.enable` | tool_binding | high | require_approval |
| `evidence.export` | evidence | high | require_approval |
| `deployment.propose` | deployment | high | require_approval |
| `deployment.execute` | deployment | **critical** | require_approval |

### Room System Actions and policy actions

These [System Action IDs](../../packages/protocol/src/systemActions.ts) would
fail closed if passed directly as policy actions. The dispatcher uses their
registered policy mappings.

- `agent.delegate` uses `run.spawn_child` via `AgentGroupRunService`. Public
  callers cannot directly spawn agent-origin child Runs. The service checks
  same-space group membership, active statuses, parent Run agent identity, root
  lineage and capacity.
- `agent.wait_for_results`, `agent.list_runs`, `agent.cancel_run` and `agent.message_run` use
  [`runtime.execute`](#wired-enforcement-points) via `declared_resource`.
  Waiting is limited to dependencies in the same Space and Room and can
  park the calling Run until they reach a terminal state.

## Approval Resolver

The [Proposal Apply Gate](#proposal-apply-gate) denies unregistered types
before role checks. It evaluates `required_approver_role` and risk against
the **effective role**, which Project authority can raise to `owner`.
A null role cannot approve. Without a required role, the private-owner
exception can allow approval before [checkProposalApplyPolicy](../../server/src/modules/policy/gateway.ts)
applies the ordinary ceilings via [roleMayApproveRisk](../../server/src/modules/policy/decisions.ts).
[Public operations](#proposalapply-gate-wired)
still require active Space membership and enforce named-owner restrictions.

## Proposal Apply Gate

[PgProposalApplyService](../../server/src/modules/proposals/applyService.ts)
checks visibility, proposal state and any required context-owner approvals
during accept execution. Before calling the policy service, `enforceApplyPolicy`
checks the required owner's identity and resolves `effectiveApproverRole`.
It starts with the active Space role or null. For a proposal with a
`project_id`, [isProjectOwnerLevel](../../server/src/modules/projects/access.ts)
can raise that role to `owner` for the named Project owner, an active Project
member with the owner role or an active Space admin. The resulting role
applies to both rank and risk checks.
A role cannot substitute for a required person's identity.

Within [enforceProposalApply](../../server/src/modules/policy/service.ts),
the first matching outcome ends the check.

1. The [hard-invariant guard](../../server/src/modules/policy/decisionCore.ts)
   receives only `action`, `space_id` and the proposal payload as `payload`.
   A top-level approval flag, even `is_approved: false`, yields `deny` at
   `critical` risk. Both `reason_code` and `policy_rule_id` are
   `hard_invariant_payload_not_approval_proof`. The `audit_code` is
   `payload_flag_as_approval_proof`.
2. [checkProposalApplyPolicy](../../server/src/modules/policy/gateway.ts)
   checks the [live registry](../../server/src/modules/proposals/applierRegistry.ts).
   The service passes `registry.registeredTypes()`, the same set exposed by
   `supportedProposalTypes()`, including contributor registrations. The static
   `SUPPORTED_PROPOSAL_TYPES` derived from risk defaults does not limit this
   set. An unregistered type yields `deny` at `high` risk
   (`unsupported_proposal_type`, rule `proposal_type_not_supported`) before
   risk parsing or role checks.
3. For a registered type, `effectiveProposalRisk` takes the higher of the
   [type default](../../server/src/modules/policy/gateway.ts) and declared risk.
   For example, `memory_create` defaults to `medium`. A registered type absent
   from `PROPOSAL_TYPE_RISK`, such as [source_channel_activation](../../server/src/modules/sources/sourceChannelProposalApplier.ts),
   defaults to `high`. A missing, null or empty declaration uses the default.
   An invalid nonempty value throws `ProposalRiskLevelError` before a decision
   or audit attempt by this gate.
4. A null effective role yields `require_approval` (`no_membership`). A role
   below `required_approver_role` yields `require_approval`
   (`insufficient_required_approver_role`, rule `proposal_apply_required_role`).
   Rank descends from owner to admin to reviewer. An empty or absent requirement
   imposes no minimum. An unrecognized nonempty requirement means owner.
5. With a non-null role and no required role, `private_owner_decision: true`
   for an [owner-only type](../../server/src/modules/ontology/entities.ts)
   allows even a plain member (`approved_private_owner`, rule
   `proposal_apply_private_owner_allow`). The apply service sets this flag
   only for such a private proposal whose `owner_user_id` matches the actor.
6. Otherwise the [ordinary risk check](../../server/src/modules/policy/decisions.ts)
   allows owners through critical, admins through high and reviewers through
   medium (`approved_owner`, `approved_admin`, `approved_reviewer`). Exceeding
   the [ceiling](../../packages/protocol/src/policy.ts) or having any other role
   yields `require_approval` (`insufficient_role`).

Decisions identify the user (`actor_type: user`), Space, `proposal.apply` action,
proposal resource (`resource_id` is the proposal ID) and proposal type.
Only the gateway branches set `approval_capability` to
`approve_proposal` and use matching `reason_code` and `audit_code`.
The service [sanitizes](../../server/src/modules/policy/sanitizer.ts) caller
`metadata_json` (including `server_apply`, `decision_phase` and any code patch
audit fields) together with these branch-specific fields.

- The guard adds `proposal_type` and `decision_source: hard_invariant_guard`.
- Gateway decisions add `proposal_type`, `decision_source: check_proposal_apply_policy`
  and `supported_apply_type` (true for registered types, false otherwise).
- Only supported-type decisions also include `membership_role` (the effective
  role), `default_type_risk`, `proposal_declared_risk`, `effective_risk` and
  the original `proposal_required_approver_role`. The decision's top-level
  `required_approver_role` holds the normalized requirement.

## Additional Enforcement Boundaries

### proposal.apply gate (wired)

[Proposal operations](../../server/src/modules/proposals/operations.ts) check
visibility and the [active actor and Space membership](../../server/src/modules/systemActions/operations/actor.ts)
before invoking the [apply gate](#proposal-apply-gate). `proposal.accept` and
`proposal.rollback` (code patches only) can invoke it during authorization,
execution and result reauthorization, including on replay. `proposal.reject`
checks `canRejectProposal` separately and does not invoke this gate.

For [`OWNER_ONLY_PROPOSAL_TYPES`](../../server/src/modules/ontology/entities.ts),
only the named `owner_user_id` may **accept or reject**, acting directly.
Both operations pass the result of [isPersonActingDirectly](../../server/src/modules/systemActions/operations/personAdmission.ts)
as `ownerCardDecision`. The [apply service](../../server/src/modules/proposals/applyService.ts)
checks identity separately and calls `assertOwnerCardDecision` in both execution
paths. Other users and indirect decisions (including continuations and bundles)
get a hidden 404. [Agent decisions](../../server/src/modules/proposals/proposalDecisionExecutor.ts)
exclude these cards from listing and decision. Standing grants skip them.
The private-owner risk exception leaves these restrictions intact.

`enforceApplyPolicy` passes the transaction client for `linkedClosure`, a code
patch effect receipt or a positive `usesAtomicAudit` hook, otherwise the base
config. The [policy service](../../server/src/modules/policy/service.ts) attempts
a `PolicyDecisionRecord` write for each decision. A transaction can roll back
and [audit recovery](#audit-transactions-and-recovery) is best effort. The
dedicated gate returns no record ID.

For the public [accept and rollback routes](../../server/src/modules/proposals/routes.ts),
`proposalAuthority` wraps authorization and result reauthorization. It sends
`ProposalApplyHttpError` through `proposalApplyRefusal` to `markedRefusal`
and rethrows unclassified errors, including `CodePatchDecisionRefusal`.
The [executor](../../server/src/modules/systemActions/operations/executor.ts)
classifies execution failures and also checks errors escaping the outer
operation. The registration's `classifyError` uses `proposalApplyRefusal` for
`ProposalApplyHttpError` and calls [markedRefusal](../../server/src/modules/systemActions/operations/errors.ts)
directly for `CodePatchDecisionRefusal`. The [route adapter](../../server/src/modules/systemActions/operations/routeAdapter.ts)
forwards the executor's status and body.

- `deny` and `require_approval` return `blocked` with the decision even on
  audit write failure. The apply service raises 403 (`CodePatchDecisionRefusal`
  for `code_patch`, otherwise `ProposalApplyHttpError`). `markedRefusal` leaves
  403 unclassified, so `operationFailure` hides this gate refusal as
  404 `operation_not_found`. Existing `OperationError` instances retain their
  own status.
- Invalid declared risk raises `ProposalRiskLevelError` before a gate audit.
  The service converts it to `ProposalApplyHttpError` 422. `markedRefusal`
  returns 422 `operation_invalid_input` with `invalid_proposal_risk_level`
  in `error.metadata.code`.
- An ALLOW audit write failure returns `error` with `policy_audit_persist_failed`
  and **no decision**. The service raises 500, which stays unclassified and
  reaches the public caller as 500 `operation_internal_error`. The executor's
  separate operation audit has its own 503 `operation_audit_unavailable` path.
- `allow` carries the decision and lets the caller continue. The gate sets no
  proposal status. Hooks, payload validation and domain checks can still stop
  application. For example, the [Gmail monitor](../../server/src/modules/sources/gmail/gmailMonitors.ts)
  and [digest](../../server/src/modules/sources/gmail/gmailDigests.ts) appliers
  recheck `ownerCardDecision`, owner identity and private visibility.

### Memory placement
Private memory is valid in any Space. Apply requires `owner_user_id` and
rejects a private row that has none (`memory/memoryApplyRepository.ts`).
`decisionCore.ts` has no personal-Space placement invariant.

### Cross-space memory reads
For `context.inject_memory` and `context.render_for_runtime`,
[`hard_invariant_cross_space_memory`](../../server/src/modules/policy/decisionCore.ts)
denies when the effective `space_id` and `resource_space_id` are both truthy
and unequal, unless `has_personal_memory_grant === true`. That boolean skips
only this invariant. The engine's `ruleSpaceBoundary` still denies the mismatch
(`space_boundary`). Neither check reads `policies`.

The invariant also names `context.use_personal_grant`. The
[gateway](../../server/src/modules/policy/gateway.ts) rejects that `reserved`
action before checking invariants (`policy_action_not_implemented`).
[PersonalMemoryGrant summaries](../../docs/POLICY_AND_PRIVACY_BOUNDARIES.md#run-context-isolation)
have their own Delivery check.

## Active Enforcement Points

### Policy Service / Policy Gateway (enforcement entry point)

Business code must use [`enforce()` or `enforceProposalApply()`](../../server/src/modules/policy/service.ts)
for sensitive actions. Never call `engineCheck`, `computeDecision` or
`checkHardInvariants` directly to authorize or perform them.

The [two current read-only checks](../../docs/POLICY_AND_PRIVACY_BOUNDARIES.md#4-enforcement-enforce--enforceproposalapply)
use `computeDecision()` without executing the action or writing a
`PolicyDecisionRecord`. [Automation preflight](../../docs/POLICY_AND_PRIVACY_BOUNDARIES.md#automation-policy-preflight)
can feed a stored snapshot. [`canRequestDeepReadingCancel()`](../../server/src/modules/sources/deepReading/operations.ts)
supplies the GET eligibility flag. The [operation executor](../../server/src/modules/systemActions/operations/executor.ts)
independently authorizes and audits the cancellation command.

#### Audit transactions and recovery

See [PolicyDecisionRecord](../../docs/POLICY_AND_PRIVACY_BOUNDARIES.md#6-policydecisionrecord)
for the service results and ALLOW audit rules. [`writePolicyAudit`](../../server/src/modules/policy/auditWriter.ts)
uses the ordinary database pool by default. With `auditTransaction` it uses
the supplied connection or pool. An insert in a business transaction can
return an ID and still roll back. Never commit business changes solely to
preserve audit or lock rows.

- [Registered operation requests](../../server/src/modules/systemActions/operations/registrationSteps.ts)
  set `force_record: true`. The [executor](../../server/src/modules/systemActions/operations/executor.ts)
  writes command audits in the business transaction and query audits
  through a separate pool. After handling denials, it raises `operation_audit_unavailable`
  (503) on `error` or a missing record ID.
- When a transaction owner opts into `withPolicyAuditRecovery` and the
  wrapped work throws, the wrapper tries to reinsert captured transactional
  audit envelopes through the audit pool with `operation_outcome: "failed"`,
  then rethrows the original error. The executor enables this wrapper for
  `runTerminalOwner` or `policyAuditRecovery`.
- If the executor catches a command failure after capturing the policy
  request, it can independently call `enforce()` again through the audit
  pool with failure metadata. Both recovery paths check any returned ID
  to avoid duplicating a committed row after a lost commit response.
  They skip existing rows and reuse the ID for missing rows. Recovery
  is best effort. Without a returned ID, duplicate rows are possible.

### Wired enforcement points

The [policy service](#policy-service--policy-gateway-enforcement-entry-point)
is required for enforcement. Rows marked as simulations describe checks only.

| Action | File | When |
|---|---|---|
| `runtime.execute` | `server/src/modules/runs/orchestrationService.ts` | Before credentials, Runtime Context Delivery, and adapter execution |
| `runtime.execute` | `server/src/modules/systemActions/systemActionDispatcher.ts` | Before dispatch of the [three Room actions](#room-system-actions-and-policy-actions) using `declared_resource` |
| `runtime.use_credential` | `server/src/modules/policy/credentialSpend.ts` | Before any ModelProvider key is resolved or proxy lease minted |
| `run.spawn_child` | `server/src/modules/agentGroups/service.ts` (`AgentGroupRunService`) via `enforce()` | Before an Agent creates a delegated child Run; decided by `ruleRunSpawnChild` |
| `context.inject_memory` | [AutomationService.runPreflight](../../server/src/modules/automations/service.ts) | [Simulation only](../../docs/POLICY_AND_PRIVACY_BOUNDARIES.md#automation-policy-preflight). Memory retrieval follows the [Run’s own controls](../../docs/POLICY_AND_PRIVACY_BOUNDARIES.md#run-context-isolation). |
| `context.render_for_runtime` | [AutomationService.runPreflight](../../server/src/modules/automations/service.ts) | Simulation only. [Live Delivery authorization](../../docs/POLICY_AND_PRIVACY_BOUNDARIES.md#run-context-isolation) runs independently. |
| `artifact.persist` | [RunMaterializationService.insertArtifact](../../server/src/modules/runs/materializationService.ts) | `enforce()` receives derived visibility after file copy and hashing or inline preparation, before INSERT. See [request fields](../../docs/POLICY_AND_PRIVACY_BOUNDARIES.md#wired_direct-actions) and [failure handling](../architecture/EXECUTION_MODEL.md#runtime-policy-gates). |
| `proposal.create` | `systemActions/operations/{registrationSteps,executor}.ts`, `memory/proposalRepository.ts`, `runs/materializationService.ts`, `projectFolders/codePatch.ts` under `server/src/modules/` | Before dispatch of commands mapped to this action and before insertion on the listed repository and Run paths. See [audit requirements by source](#proposal-creation-and-application). |
| `proposal.apply` | `server/src/modules/proposals/applyService.ts` via `enforceProposalApply()` | Before accepted proposal side effects |
| `project_folder.read` | [PgProjectFolderRepository.enforceFolderRead](../../server/src/modules/projectFolders/repository.ts) | Before tree, file, Git status and diff operations, including current-file reads for drafts, and before returning a stored revision preview. |
| `project_folder.write_patch` | `server/src/modules/projectFolders/` and proposal appliers via `enforce()` | Before any Project Folder file writes |
| `project_folder.apply_patch` | `server/src/modules/projectFolders/repository.ts` via `enforce()` | Before human Save to Folder after exact draft/version and Host preconditions; direct user context is allowed and no Proposal is created. Restore as draft never mutates the Folder. There is no direct browser-content write or user-facing rollback route |
| `retrieval.search` | [retrieval/tool/policy.ts](../../server/src/modules/retrieval/tool/policy.ts) | Before Knowledge search |
| `retrieval.brief` | [retrieval/tool/policy.ts](../../server/src/modules/retrieval/tool/policy.ts) | Before Knowledge Context Brief generation |
| `memory.retrieval.search` | [retrieval/tool/policy.ts](../../server/src/modules/retrieval/tool/policy.ts) | Before opted-in Memory search |
| `memory.retrieval.brief` | [retrieval/tool/policy.ts](../../server/src/modules/retrieval/tool/policy.ts) | Before opted-in Memory Context Brief generation |
| `project.summary.search` | [retrieval/tool/policy.ts](../../server/src/modules/retrieval/tool/policy.ts) | Before opted-in Project public-summary search |
| `project.summary.brief` | [retrieval/tool/policy.ts](../../server/src/modules/retrieval/tool/policy.ts) | Before opted-in Project public-summary Context Brief generation |
| `source.retrieval.search` | [retrieval/tool/policy.ts](../../server/src/modules/retrieval/tool/policy.ts) | Before opted-in Source search |
| `source.retrieval.brief` | [retrieval/tool/policy.ts](../../server/src/modules/retrieval/tool/policy.ts) | Before opted-in Source Context Brief generation |

The eight [managed tools](../../packages/protocol/src/systemActions.ts) use the
`retrieval` adapter. The [policy registry](../../packages/protocol/src/policy.ts)
lists binding and execution files in `current_enforcement_point`.
[Run binding](../../server/src/modules/runs/managedRetrievalTools.ts) requires
an instructing user. A resolved Run mode of `off` blocks both paths. Production
bindings exclude isolated Agents and respect the conversation's retrieval
switch and domain selection. Memory, Project public summaries and Source
each require explicit Run configuration or capabilities.

- Ordinary Runs need `manual_tool_only` and must retain Knowledge. If the Run
  supplies no mode, the Space setting applies (default `off`).
- With no Run mode, the [browser personal Assistant](../../server/src/modules/agents/personalAssistant.ts)
  uses `manual_tool_only` even when the Space tool mode is `off`. It requires
  the owner's private Personal Space session, model egress enabled there and
  at least one domain with a positive result limit under both the Run's
  readable scope and current policy. It offers only local search (`exact`
  or `lexical`, default `lexical`).

The [dispatcher](../../server/src/modules/systemActions/systemActionDispatcher.ts)
intersects bound tools with [Run grants](../../server/src/modules/systemActions/runToolGrants.ts)
(declared capability and allowed tool), Agent eligibility and `agent_tool`
visibility. Definitions and services come from the same enabled domains, so
a missing binding or disabled domain normally yields `system_action_not_granted`
before the gateway. After any companion Agent check, the
[gateway](../../server/src/modules/systemActions/gateway.ts) checks actor,
visibility and object input. The dispatcher's `enforcePolicyForAction` calls
`validateRetrievalToolInput` (nonblank query, domain types, profiles, result
limit and mode) before `enforceRetrievalToolCallPolicy` calls `enforce()`.
Earlier refusals can emit action events without a retrieval policy decision.

The dispatcher derives the domain from the action and `domain_enabled` from
the bound service. For the Run's Agent, [`ruleRetrievalToolCall`](../../server/src/modules/policy/decisionCore.ts)
denies a disabled domain (`retrieval_tool_domain_not_enabled`), a missing
`instructed_by_user_id` viewer or a true `source_policy_denied` or
`egress_policy_denied` flag. The dispatcher supplies neither denial flag, so
both default to false. After ALLOW, `runRetrievalToolCall` uses the
instructing person's visibility. Neither its missing-service guard nor
[`RetrievalToolService`](../../server/src/modules/retrieval/tool/service.ts)
makes a second tool policy decision.

[Search](../../server/src/modules/retrieval/searchService.ts) revalidates
candidates and checks read consent for each linked Source connection.
For ordinary Knowledge, Memory, Source and Project tools,
[Provider invocation](../../server/src/modules/providers/invocation/invocation.ts)
checks the destination only if a Provider stage runs.
Query embedding sends only the query. Rerank and synthesis recheck their
candidate windows and include any linked Source policies in the
[egress decision](../../server/src/modules/retrieval/egress/egressPolicy.ts).
External destinations require Space permission. Each Source linked to
the payload must permit the selected destination. Only ordinary
Project summaries add the [launch-bound send and reply checks](../architecture/POLICY_ENFORCEMENT_INVENTORY.md#wired_direct-action-inventory).
[Personal Assistant search](../../server/src/modules/runs/personalLexicalSearch.ts)
independently verifies the active launch, model destination and retrieval
policy, then checks readability and Source release for that destination
before returning hits.

The tool policy helper identifies the tool as the `retrieval_tool` resource
and supplies Run and viewer identifiers without query or result text.
With `force_record: false`, all eight actions still require audit
(`audit_required: true`). The [policy service](../../server/src/modules/policy/service.ts)
blocks execution if recording ALLOW fails (`fail_closed`). A denial stands
even if its audit write fails. Without `databaseUrl` the helper returns
allow with no record ID for cases such as the injected Knowledge test service.
Production bindings supply `policyDatabaseUrl`. The adapter falls back to the
server URL only in the absence of a binding.

**`project_folder.read` requests**

[B19A](../BOUNDARIES.md#project-folder-boundaries) requires durable audit
records for protected-Folder, external-root, restricted/protected, full-diff
and secret-like reads. See also [Files & Code invariants](project-files.md#invariants)
and [path safety](../architecture/SECURITY_AND_ACCESS_BOUNDARIES.md#10-project-folder-and-artifact-path-safety).

Tree, file, Git status and diff first require a readable active Folder and
resolve the Location. `enforce()` receives the user as actor, the Folder as
resource and the Folder’s Space as both `space_id` and `resource_space_id`.

- Local `getFile` and local `getGitDiff` with a nonempty path call
  `resolveRelativePath` before policy. A refusal there never reaches this
  policy audit. Tree, status, full diff and local draft current-file reads call
  policy before their shared read helper.
- `readRemote` checks any supplied path with `isWireRelativePath`, calls policy, checks Host
  ownership and online status, then dispatches to the [Host](../../packages/host-daemon/src/folderRead.ts).
- `previewRevision` requires write access and fetches the stored revision.
  `enforceRevisionRead` looks up its Location and checks policy as `file`,
  then checks ownership for a remote Host. No live Host read is needed.

The [repository](../../server/src/modules/projectFolders/repository.ts)
checks four independent conditions in `folderReadAuditReasons`. It adds
`system_managed`, `protected_folder`, `full_diff` (Git diff with a null path)
and `secret_like_path` (a path heuristic). There is no separate external-root
or restricted condition.
Any reason sets `force_record`. Both remote paths force it even with an
empty list and supply `host_id`. These checks alone establish neither
external-root reachability nor whether other audits run.

The [registry](../../packages/protocol/src/policy.ts) defaults to low-risk
ALLOW with `audit_required: false` and `best_effort`. A forced ALLOW
audit failure yields `error` (`fail_closed`), which the repository maps to 500.
DENY and REQUIRE_APPROVAL stay `blocked` (403) even if the audit attempt fails.

Shared [PathPolicy](../../packages/folder-read/src/pathPolicy.ts) rejects
root escapes, listed credential paths and direct `.git` access in protected
Folders. Every path shown in a diff must meet single-file read restrictions.
[Git diff](../../packages/folder-read/src/read.ts) checks containment and
uses literal pathspecs for scoped reads. For nonempty scoped and whole-Folder
diffs, `assertDiffPathsReadable` checks each nonempty name returned by
`git diff --name-only -z --no-renames` against PathPolicy and rejects blocked
names. It reads only stdout from [`runLocationGit`](../../packages/folder-read/src/git.ts),
without checking the listing's exit code or `incomplete` flag.
An empty or partial list can therefore leave paths unchecked by this step.

The patch read separately tracks partial output and rejects secret-like
header matches. It caps Git patch output at 1 MiB, redacts matching values
and cuts the result at 512 KiB, reporting
`truncated` and `redacted`. Patterns can miss secrets.

**`runtime.execute` requests**

The [policy registry](../../packages/protocol/src/policy.ts) lists `run` as the
resource type for `runtime.execute`. The request fields vary by caller.

| Path | `actor_type`, `actor_id` | `resource_type`, `resource_id` | Selected `context` fields |
|---|---|---|---|
| [Run execution](../../server/src/modules/runs/orchestrationService.ts), including manual Runs | `run`, `run.id` | `runtime`, `run.runtime_key ?? "default"` | `runtime_key`, `command_source`, `risk_level`, `required_sandbox_level` |
| [Automation preflight](../../server/src/modules/automations/service.ts) (simulation only) | `run`, `null` | `agent`, `agentId` | `runtime_key`, `trigger_origin`, `agent_status`, `risk_level` |
| [Room dispatch](../../server/src/modules/systemActions/systemActionDispatcher.ts) for `agent.wait_for_results`, `agent.list_runs`, `agent.cancel_run`, `agent.message_run` | `agent`, `run.agent_id` | `run`, `run.id` (calling Run) | `action_id` and `tool_name` both carry the System Action ID |

Run execution and Room dispatch set `run_id` to `run.id`. Preflight omits it.
Run execution and preflight omit `tool_name`. All three paths omit
`agent_tool_permissions`, so [`ruleToolPermission`](#stateless-engine-rules)
makes no decision. The dispatcher still checks [Run grants and exposed actions](../../docs/THREAT_MODEL.md#threat-5-unsafe-tool-execution).

**runtime.use_credential**: covers ModelProvider credentials only — a CLI's login
is never resolved by the control plane (ADR 0016). One authorizer,
`authorizeCredentialSpend` (`policy/credentialSpend.ts`), decides every spend
before a key is resolved or a proxy lease minted:

- the provider invocation layer, for every chat, embedding and rerank call
  (`ProviderCommandStore.authorizeCredentialSpend`; every entry point requires
  a spend basis, so a caller that names none does not compile);
- proxy lease minting (`runs/remoteProviderBinding.ts`), since
  `ProviderProxyLeaseRegistry.create` takes the authorization it returns;
- bound CLI proxy sends that depend on an Automation grant reuse the mint's
  verified root Run ID and lock a current grant before selecting the key.
  This recheck runs inside send admission and the policy decision stays at mint;
- the Run executor, before a built-in-host Run starts. A paired machine is
  checked when its proxy lease is minted.

Each spend names its basis:

| Basis | Origin fed to the rule | Authorization record |
|---|---|---|
| `person` | `manual` | The person in the request being served |
| `run` | The root Run's origin | The root Run: a delegated, Plan or Workflow child is decided on it. An `automation` or `autonomous` root reads the firing Automation's active grant (`automation_runs` → `automation_credential_grants`) at spend time; a managed root reads its contract's setup authorization |
| `setup` | `job` | A setup record, re-read at spend time (below) |

| Setup | Re-read at spend time |
|---|---|
| `daily_report` | The person's daily-report setting is on, and they are still a member |
| `imported_session_extraction` | The Location's auto-extract switch for that runtime is on |
| `conversation_title` | The message's author is still an active member of the active Room |
| `retrieval_embedding` | The person whose action queued the backfill is still a member; source ingestion queues it as the source's owner |
| `research_pipeline` | The person who queued the pipeline can still write the Project |
| `source_post_processing` | A helper call: the rule is still active and its creator a member. A post-processing Run carries the setup in its contract |

The rule allows a setup kind only from the one origin it is registered with
(`managedExecutionPolicy.ts`), so a kind claimed from another origin
authorizes nothing. Unattended spend with no authorization record is DENY, not
REQUIRE_APPROVAL: nobody is present to approve it.

### Proposal creation and application

These [enforcement points](#wired-enforcement-points) are examples of
where Rainver checks `proposal.create`.

- The operation core sets `force_record: true` for the command's registered
  policy action. Without a decision record, execution stops with HTTP 503
  (`operation_audit_unavailable`). The public `memory.propose_create` and
  `memory.propose_update` commands use `proposal.create`, as do other commands
  such as `knowledge.item.propose_create` and `reader.memory.propose`.
  The outer check for `memory.archive` uses `memory.own.status`.
- `memory/proposalRepository.ts` requires a separate `proposal.create` allow
  decision before inserting a create or update proposal. The same check
  applies when an archive request becomes a proposal. Its `force_record: false`
  leaves normal audit rules in effect for this inner check only. The outer
  command still requires a decision record.
- Run output materialization sets `force_record: true` for every type in
  `SUPPORTED_PROPOSAL_TYPES`, including Memory, Knowledge, Claim,
  ObjectRelation, `follow_up_task` and `code_patch`.
- Project Folder worktree collection independently sets `force_record: true`
  for its `code_patch` proposals. Both Run paths block insertion if the
  policy service cannot record the allow decision.

The separate [`proposal.apply` gate](#proposal-apply-gate) checks accepted
proposals before side effects for proposal-gated Memory, Knowledge,
Claim/ObjectRelation, Skill review and runtime-skill binding changes.
The [Memory applier](memory.md#ownership-and-invariants) also handles bounded
Agent writes, permitted owner actions and manual publication imports directly.

### Memory apply accept context

There is no `accept_context` parameter on `PgProposalApplyService`; the memory
applier (`memory/memoryApplyRepository.ts`) records it fixed to
`explicit_user_accept`.

### Stateless Engine Rules

[Gateway `computeDecision`](../../server/src/modules/policy/gateway.ts) denies
unknown, `reserved` and standalone `wired_via_proposal` actions before the engine.
For `wired_direct` it checks hard invariants first, then flattens request
`context` into the engine inputs. [`engineCheck`](../../server/src/modules/policy/decisionCore.ts)
independently denies unregistered actions (`unknown_policy_action`).

The first non-null decision in `BUILTIN_RULES` wins. A server-supplied
`satisfiedApprovalRule` skips only a matching `require_approval` by
`policy_rule_id` and evaluation continues. If no decision remains, the
[registry](../../packages/protocol/src/policy.ts) supplies the default decision
and risk. Only `registry_default` can satisfy a default `require_approval`,
yielding `allow`. Neither case overrides a denial. [`enforce`](../../server/src/modules/policy/service.ts)
requires an audit transaction and `proposal_id` to accept `satisfiedApprovalRule`.

1. `rulePluginDataConsent` — deny Agent access to personal or sensitive plugin
   data unless `plugin_data_consent=true`, which lets evaluation continue.
   `plugin_data_requestable=true` makes the denial requestable.
2. `ruleSpaceBoundary` — deny when both Space IDs are truthy and differ.
3. `ruleAgentStatus` — deny `runtime.execute` and `memory.*` only when
   `agent_status` is truthy and differs from `active`.
4. `ruleMemoryScope` — require owner approval for `memory.create`, `memory.update`
   or `memory.archive` when `resource_id` is `user`, `project_folder`, `space` or
   `system`. All three are `wired_via_proposal`. Acceptance goes through the
   [proposal.apply gate](#proposal-apply-gate). This rule does not cover `memory.write`.
5. `ruleUseCredential` — deny cross-space use at critical risk. Allow a setup
   authorization from its registered origin. Otherwise allow only `manual`
   or `automation`/`autonomous` with `automation_pre_authorized=true`.
6. `ruleToolPermission` — deny `runtime.execute` only for a truthy `tool_name`
   missing from an `agent_tool_permissions` array (see [callers](#wired-enforcement-points)).
7. `ruleProjectFolderWritePatch` — allow `project_folder.write_patch` with a truthy
   `proposal_id`, `proposal_type="code_patch"` and `proposal_apply_allowed=true`.
8. `ruleProjectFolderDirectApply` — allow `project_folder.apply_patch` with
   `actor_type="user"`, `direct_user_write=true` and `file_operation="write"`.
   Otherwise both patch rules return no decision. Both registry defaults
   are `require_approval` (owner, high risk).
9. `ruleAutomation` — allow Automation create/update/fire for Space admin or higher.
   Other callers qualify for `agent_run` or `workflow` with a nonempty
   `project_id` and `project_writer=true`, which the caller sets only for a
   person who manages that Project Automation (`canManageAutomation`). Members or higher with `actor_is_owner=true` qualify
   for `autonomous_tick` and `information_digest` (the latter also requires
   `project_writer=true` when a Project ID is present). Otherwise deny.
   When reached, this rule decides all three actions before the registry
   default. The commands have no approval mapping. [Service access checks](../../docs/POLICY_AND_PRIVACY_BOUNDARIES.md#wired_direct-actions)
   still apply, including to Space admins and owners.
10. `ruleRuntimeExecuteRiskLevel` — allow `runtime.execute` at any valid
    `risk_level`, including `critical`. Missing or invalid risk falls through
    to the medium-risk allow default.
11. `ruleRunSpawnChild` — deny missing or invalid required context, self-targeting without the
    service's `independent_clone` finding ([clones](agents.md#own-clones)),
    inactive groups, agents or members, wider authority, or exceeded hard limits
    on depth, fanout, turns or concurrency. Soft budget overruns alone still allow.
12. `ruleRetrievalToolCall` — allow `RETRIEVAL_TOOL_ACTIONS` only with an enabled
    domain, an instructed viewer and no Source or egress policy denial. Otherwise deny.
13. `ruleManagedSystemActionGrant` — return no decision if `surface` differs from
    `managed_run_system_action_gateway` or `action_id` falls outside
    `REQUESTABLE_SYSTEM_ACTIONS`. Allow matching requests with a bounded Run
    grant (`has_action_approval_grant=true`). Goal setup
    (`source_goal_setup_request=true`) may submit `source.channel.propose_activation`
    without that grant. Activation still needs approval. Deny other matching
    requests without a grant.
14. `ruleUnattendedProjectWrite` — for policy actions in
    [`ORIGIN_GATED_PROJECT_WRITES`](../../server/src/modules/policy/decisionCore.ts),
    require approval unless `trigger_origin` is `manual`. Missing origins count
    as unattended. Agent-scope `memory.write` with server-resolved
    `memory_persona_write=true` and `memory_action_id` of `memory.remember` or
    `memory.revise` passes this origin check only.
    [`decidePersonaWrite`](../../server/src/modules/memory/memoryApplyRepository.ts)
    selects direct apply only for the Agent owner’s unattended work. Manual
    turns and work started by others require a proposal.

## Current wiring notes

- The gateway denies all nine [reserved policy names](#reserved-actions--lifecycle_statusreserved)
  before rule evaluation. Adding a caller alone cannot enable one.
- `memory.create`, `memory.update` and `memory.archive` describe proposal
  application. The [Memory applier](memory.md#ownership-and-invariants) also
  handles bounded Agent writes, permitted owner actions and manual publication
  imports directly.
- `skill.import` covers package review and `runtime_skill.binding_update`
  covers scoped binding of an immutable reviewed package. Both use
  `proposal.apply`. Runtime Context revalidates original-package selection
  and bytes before accepted Delivery. Neither approval grants native execution.

## Action approval grant commands

`policy.action_grant.create` and `policy.action_grant.revoke` are user-only
core-owned commands. Public POST adapters at `/api/v1/policy/action-grants` and
`/api/v1/policy/action-grants/:grantId/revoke` call the same OperationExecutor
as `/api/v1/actions/:opId`. All require an explicit `Idempotency-Key` and return
`{status: "succeeded", data: <grant DTO>}` (201 create, 200 revoke), or canonical
operation errors. Existing URLs are formal adapters; there is no old public
writer, transport dedupe or fallback. No browser grant-write caller exists.

Strict shared schemas reject unknown fields/coercion; optional create scope,
expiry and usage limit fields default to null. Malformed/nonobject JSON returns
`operation_invalid_input` (422). The revoke URL owns its grant id; the body is
empty. Generic revoke takes `{grant_id}`. Same-key replay across the entries
returns the original DTO after current authority checks; changed input returns
`idempotency_key_reused` (422), concurrent reservation returns retryable
`idempotency_in_progress` (409). Missing keys return 422. A new-key revoke of a
nonactive grant returns hidden 404; the original key can replay its success.

Current owner membership is locked before Agent/Project/Run scope or grant
locks. Cross-Space targets and lost owner authority return hidden 404. These
commands are never grantable or Agent-callable, even for owner-instructed Runs.
The registry's public metadata is not Agent authority. One final policy record
per admitted invocation (including replay) replaces duplicate route/service
enforcement. The core owns domain mutation, mandatory decision audit and receipt
in one transaction; failure withholds output and rolls back business effects.

`ActionApprovalGrantService.createInTransaction/revokeInTransaction` are the
canonical domain writers; callers own admission and the surrounding transaction.
Authorization-request approval remains a separate legacy command and uses this
same create writer with its own audited gate in its transaction. The complete
`decide` transaction owner is wrapped by `withPolicyAuditRecovery`: after a
refused approval or failed grant/Job write has rolled back and released its
connection, the existing helper restores the original decision record id with
`operation_outcome: failed`. Successful commits keep their single audit record;
unavailable audit storage never permits a grant or partial approval. Grant lookup,
consumption and proposal approval provenance keep their owning transactions.
The active-scope unique index and stale exact-scope expiry remain domain rules,
independent of core request deduplication. This family has no external effects,
Jobs or production approval mapping. Evidence and limits live in
[Operation core acceptance](../architecture/OPERATION_CORE_ACCEPTANCE.md).

### Reusable Agent context policy

Execution and policy preview resolve the same scope chain. An explicit Project
(or Folder's Project) supplies the Project policy; without one, the Agent's
owning or retained access Project supplies the legacy default. Agent policy
always contributes and intersects constraints, including when executing in a
different Project. Its original Project remains the policy-management parent,
not an additional Project policy layer on execution in B.
