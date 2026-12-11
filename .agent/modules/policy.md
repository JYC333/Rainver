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
existing human grant. See [Source Goals](../architecture/SOURCE_GOALS.md#source-setup-confirmation).

## Key Models

```
PolicyDecision: allow | deny | require_approval
  reason_code     — stable machine-readable code for runtime branching (not persisted)
  policy_rule_id  — which rule/invariant produced the decision (persisted in PolicyDecisionRecord)
  audit_code      — stable durable search token persisted in PolicyDecisionRecord
  actor_type      — "user" | "run" | None
  actor_id, actor_ref, space_id, resource_type, resource_id

Engine context (`PolicyCheckRequest` flattened for `engineCheck`):
  action, space_id, resource_space_id
  user_id, agent_id, agent_status
  agent_tool_permissions, tool_name
  resource_type, resource_id

PolicyActionDefinition:
  action, resource_type, default_risk_level, default_decision
  audit_required, approval_capability, default_required_approver_role
  current_enforcement_point, description
  lifecycle_status: WIRED_DIRECT | WIRED_VIA_PROPOSAL | RESERVED

RiskLevel: low | medium | high | critical
Decision: allow | deny | require_approval
```

`reason_code` is an ephemeral in-process field — it is never stored in `PolicyDecisionRecord`.
Durable audit uses `audit_code` (DB-searchable) and `policy_rule_id` (DB column).

## Canonical Action Registry

Every sensitive action is registered in `packages/protocol/src/policy.ts`. Unknown sensitive
actions must raise through `requireActionDefinition()` — they do not silently fall
through as allow.

**The policy service is the production enforcement entry point.** `engineCheck`
alone is not enforcement; it is the stateless rule evaluator inside the active
authority. Sensitive business actions call `enforce()` or
`enforceProposalApply()` through `server/src/modules/policy/service.ts`.
Compatibility fixtures lock the pure decision behavior.

The registry has three lifecycle categories:

**Direct actions** (`lifecycle_status=WIRED_DIRECT`) have a real preferred enforcement call site.
**Proposal actions** (`lifecycle_status=WIRED_VIA_PROPOSAL`) are protected by `proposal.apply`.
**Reserved actions** (`lifecycle_status=RESERVED`) are registered for registry completeness and
fail-closed defence-in-depth. `current_enforcement_point="not_implemented"`. Not wired
to any business code. `computeDecision` (`gateway.ts`) always denies reserved actions
(`policy_action_not_implemented`) regardless of registry `default_decision`. Not full RBAC/ABAC — they express intent and default risk.

Human Note link/unlink/jot core commands enforce `note.link.create` (low risk,
allow, mandatory fail-closed audit) through the operation executor
(`knowledge/noteLinkOperations.ts`). Canonical object/Project access gates
remain mandatory; no Agent capability is added.

### Wired actions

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
| `context.inject_memory` | memory | low | allow | context/runs modules |
| `context.render_for_runtime` | context | low | allow | runs module |
| `project_folder.write_patch` | project_folder | high | require_approval | projectFolders/proposal appliers |
| `project_folder.apply_patch` | project_folder | high | require_approval by default; direct user Save to Folder context allows | `server/src/modules/projectFolders/repository.ts` via `enforce()` after draft/version and Host checks; no Proposal is created |
| `artifact.persist` | artifact | low | allow (audit_required) | run materialization |
| `proposal.create` | proposal | low | allow | proposals + target modules via `enforce()` |
| `proposal.apply` | proposal | medium | require_approval | proposal apply service via `enforceProposalApply()` |
| `project_folder.read` | project_folder | low | allow | projectFolders repository via `enforce()` |
| `input_resource.read` | conversation_input_resource | low | allow (audit_required) | `server/src/modules/sessions/conversationInputResourceService.ts` |
| `input_resource.search` | conversation_input_resource | low | allow (audit_required) | `server/src/modules/sessions/conversationInputResourceService.ts` |
| `agent.config_update` | agent | high | allow (audit_required) | registered only; owner agent routes append `AgentVersion` and do not call `enforce()` |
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
| `automation.create` | automation | high | require_approval | `server/src/modules/automations/service.ts` via `enforce()` |
| `automation.update` | automation | high | require_approval | `server/src/modules/automations/service.ts` via `enforce()` |
| `automation.fire` | automation | medium | require_approval | `server/src/modules/automations/service.ts` via `enforce()` |

Memory/Retrieval review packet actions keep private packet creator-only
authorization in their appliers. Space-wide review is a separate explicit path:
only `visibility = space_shared` packets with payload
`review_scope = space_ops` can be accepted by non-creators, and only when the
Space `context_ops_review_mode` setting permits that reviewer role.

`proposal.create` covers user-created memory proposals and system-created code_patch
proposals from CLI runs. Agent execution config is not one of those proposals:
the owner routes append `AgentVersion` directly and do not call
`agent.config_update`. The `proposal.apply` gate is the durable enforcement point for
proposal-gated Memory, Knowledge, Claim/ObjectRelation, Skill, Capability,
and runtime-skill binding.

### Reserved actions — lifecycle_status=RESERVED

Registered for registry completeness and fail-closed defence-in-depth.
Except for the wired direct Save to Folder action listed above, these actions have
`current_enforcement_point="not_implemented"`. `computeDecision` always denies
reserved actions. The registry is **not** full RBAC/ABAC.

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

**Actions not in the registry** (unknown, and fail closed):
- `agent.delegate`
- `agent.wait_for_results`

`agent.delegate` is not registered. Agent-to-agent delegation uses the server
child-run action `run.spawn_child` inside `AgentGroupRunService`. Public callers
cannot directly spawn agent-origin child runs; the service proves same-space
group membership, active statuses, parent-run agent identity, root lineage, and
capacity before calling `enforce()` for the registered `run.spawn_child` action. `agent.wait_for_results` is
also not a registry action; it can only reference same-space, same-room runs
from the currently executing room run and parks that run until dependencies are
terminal. `runtime.execute` is separate from delegation/waiting and only
controls adapter execution.

## Approval Resolver

`roleMayApproveRisk(role, risk)` in `server/src/modules/policy/decisions.ts`, applied by
`checkProposalApplyPolicy(...)` in `server/src/modules/policy/gateway.ts`.

- A proposal type without a registered applier is denied
  (`unsupported_proposal_type`) before any role check.
- A proposal's `required_approver_role` must also be met
  (`insufficient_required_approver_role`, rule `proposal_apply_required_role`).
- Default approval rules:
  - **owner**: can approve all currently supported proposal.apply actions including critical.
  - **admin**: can approve low, medium, and high risk actions; NOT critical.
  - **reviewer**: can approve low and medium risk actions; NOT high or critical.
  - **member / guest**: cannot approve by default.
  - No membership in the space: cannot approve.

## Proposal Apply Gate

`enforceProposalApply(...)` in `server/src/modules/policy/service.ts` (the pure
decision is `checkProposalApplyPolicy` in `gateway.ts`), called from
`server/src/modules/proposals/applyService.ts`. It returns an `EnforceResult`
(`allow` / `blocked` / `error`) carrying the decision.

The decision is a full `PolicyDecision` with:
- `decision`: allow / require_approval / deny
- `message`, `audit_code` (approved_owner, approved_admin, approved_reviewer, insufficient_role, insufficient_required_approver_role, no_membership, unsupported_proposal_type)
- `reason_code`: stable machine-readable code matching `audit_code` in all branches
- `policy_rule_id`: stable rule identifier (e.g. `proposal_apply_owner_allow`, `proposal_type_not_supported`)
- `actor_type="user"` on all branches
- `risk_level`: effective risk = `max(type_default_risk, proposal.risk_level)`
- `action="proposal.apply"`, `resource_type="proposal"`, `resource_id=proposal.id`
- `proposal_type`, `approval_capability`
- `metadata_json`: proposal_type, membership_role, effective_risk, proposal_declared_risk, default_type_risk, supported_apply_type

Effective risk computation (`PROPOSAL_TYPE_RISK` in `gateway.ts` is the table):
- `memory_create / memory_update / memory_archive / follow_up_task`,
  `plan_review / plan_checkpoint / prompt_update` → medium
- Knowledge/claim/object-relation proposal types and review packet types
  (`claim_candidate_packet`, `imported_history_memory_packet`,
  `memory_maintenance_packet`, `retrieval_maintenance_packet`,
  `retrieval_diagnostics_packet`, `relation_discovery_packet`) → medium
- `skill_import_approve`, `custom_source_policy_delta`,
  `custom_source_repair_activation`, `source_recipe_activation` → medium
- `code_patch / egress_review / agent_config_update`,
  `object_profile_*`,
  `runtime_skill_binding_update`, `custom_source_credentialed_source`,
  `evolution_bundle_rollback` → high
- Unknown proposal type → high (conservative)
- Effective risk = max(type default, explicit proposal.risk_level)
- Invalid proposal.risk_level string raises `ProposalRiskLevelError` before any role check

`supported_apply_type` in `metadata_json`:
- `true` for proposal types with a registered applier (the live registry set,
  `PgProposalApplyService.supportedProposalTypes()`); a type without a
  `PROPOSAL_TYPE_RISK` entry is supported at the conservative high default
- `false` for unsupported/unknown types — proposal.apply denies before dispatch

At proposal accept time:
- `allow` → `PgProposalApplyService` proceeds to the registered applier
- `require_approval` or `deny` → `enforceProposalApply()` returns `blocked`; the service raises a 403 and the proposal stays pending

## Additional Enforcement Boundaries

### proposal.apply gate (wired)
`PgProposalApplyService.accept()` in `server/src/modules/proposals/applyService.ts`
calls `enforceProposalApply(...)` before applying accepted proposal side effects.

- Accepted proposals represent the human approval event.
- The acting user must have approval authority for the proposal type and effective risk level.
- A `blocked` result (denied or approval required) becomes a 403 after the blocking audit record is written best-effort; an `error` result (a fail-closed ALLOW whose audit could not be written) becomes a 500.
- No durable write (MemoryEntry, Task, code patch) occurs on denial.
- `ProposalRiskLevelError` is raised for invalid proposal.risk_level; HTTP callers return 422.

### Memory placement
Private memory is valid in any Space. Apply requires `owner_user_id` and
rejects a private row that has none (`memory/memoryApplyRepository.ts`).
`decisionCore.ts` has no personal-Space placement invariant.

### Cross-space memory reads
`hard_invariant_cross_space_memory` in `decisionCore.ts` denies
`context.inject_memory`, `context.use_personal_grant`, and
`context.render_for_runtime` when the requesting space and the resource space
differ, unless `has_personal_memory_grant` is set. It does not read `policies`.

## Active Enforcement Points

### Policy Service / Policy Gateway (enforcement entry point)

`enforce(PolicyCheckRequest)` and `enforceProposalApply(...)` in
`server/src/modules/policy/service.ts` are the preferred production entry
points for sensitive policy decisions. Do not call `engineCheck`,
`computeDecision`, or hard-invariant helpers directly to authorize or perform
sensitive actions.
The documented non-mutating simulation points may call `computeDecision`; they do
not persist `PolicyDecisionRecord`, and actual runtime execution still uses
the active policy service.

`writePolicyAudit` (`auditWriter.ts`) writes only `PolicyDecisionRecord` using an
independent connection. `enforce()` returns `blocked` for DENY and
REQUIRE_APPROVAL and writes that audit once, best-effort; a fail-closed ALLOW
whose audit cannot be persisted returns `error` (`policy_audit_persist_failed`)
and the action does not proceed. Business transactions are never committed
just to commit audit or lock rows.

### Wired enforcement points

The policy service is the only production enforcement entry point. `computeDecision` is
internal to the policy package except for the documented non-mutating
simulation path: the automation policy preflight.

| Action | File | When |
|---|---|---|
| `runtime.execute` | `server/src/modules/runs/orchestrationService.ts` | Before credentials, Runtime Context Delivery, and adapter execution |
| `runtime.use_credential` | `server/src/modules/policy/credentialSpend.ts` | Before any ModelProvider key is resolved or proxy lease minted |
| `run.spawn_child` | `server/src/modules/agentGroups/service.ts` (`AgentGroupRunService`) via `enforce()` | Before an Agent creates a delegated child Run; decided by `ruleRunSpawnChild` |
| `context.inject_memory` | execution-control preflight + Runtime Context acquisition | Before Memory candidates may enter an accepted Delivery |
| `context.render_for_runtime` | execution-control preflight + Runtime Context gateway | Before accepted Delivery reaches an adapter |
| `artifact.persist` | `server/src/modules/runs/materializationService.ts` via `enforce()` | Before filesystem/row persistence; fail-closed audit |
| `proposal.create` | `server/src/modules/proposals/` and target modules via `enforce()` | Code patch collection uses `force_record=True` |
| `proposal.apply` | `server/src/modules/proposals/applyService.ts` via `enforceProposalApply()` | Before accepted proposal side effects |
| `project_folder.write_patch` | `server/src/modules/projectFolders/` and proposal appliers via `enforce()` | Before any Project Folder file writes |
| `project_folder.apply_patch` | `server/src/modules/projectFolders/repository.ts` via `enforce()` | Before human Save to Folder after exact draft/version and Host preconditions; direct user context is allowed and no Proposal is created. Restore as draft never mutates the Folder. There is no direct browser-content write or user-facing rollback route |
| `retrieval.search` | `server/src/modules/retrieval/tool/service.ts` via `enforce()` | Before managed-run Knowledge search execution |
| `retrieval.brief` | `server/src/modules/retrieval/tool/service.ts` via `enforce()` | Before managed-run Knowledge Context Brief execution |
| `memory.retrieval.search` | `server/src/modules/retrieval/tool/service.ts` + `server/src/modules/runs/managedRetrievalTools.ts` via `enforce()` | Before explicitly opted-in managed-run Memory search execution; disabled-domain calls are denied/audited |
| `memory.retrieval.brief` | `server/src/modules/retrieval/tool/service.ts` + `server/src/modules/runs/managedRetrievalTools.ts` via `enforce()` | Before explicitly opted-in managed-run Memory Context Brief execution; disabled-domain calls are denied/audited |
| `project.summary.search` | `server/src/modules/retrieval/tool/service.ts` + `server/src/modules/runs/managedRetrievalTools.ts` via `enforce()` | Before explicitly opted-in managed-run Project public-summary search execution; disabled-domain calls are denied/audited |
| `project.summary.brief` | `server/src/modules/retrieval/tool/service.ts` + `server/src/modules/runs/managedRetrievalTools.ts` via `enforce()` | Before explicitly opted-in managed-run Project public-summary Context Brief execution; disabled-domain calls are denied/audited |

**runtime.execute context fields**: Rule-relevant fields (`agent_status`, `agent_tool_permissions`,
`tool_name`, `runtime_key`, `trigger_origin`, `risk_level`, etc.) are passed in
`PolicyCheckRequest.context` so the engine rules can read them. Safe copies are
kept in `metadata_json` for audit only.

**runtime.execute actor semantics**: For manual/user-origin runs where
`instructed_by_user_id` is set and `trigger_origin == "manual"`, the actor is the
instructing user: `actor_type="user"`, `actor_id=instructed_by_user_id`. For
non-user-origin runs (automation, job, system), the actor is the run itself:
`actor_type="run"`, `actor_id=run.id`, with an `actor_ref` dict carrying
`{run_id, trigger_origin}` for traceability. `run_id` and `resource_id` always
refer to the run regardless of actor type.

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

**proposal.create coverage**: `proposal.create` gates user-created memory proposals
and system-created code_patch proposals. The latter uses `force_record=True`;
durable memory mutation still occurs only behind `proposal.apply`.

### Memory apply accept context

There is no `accept_context` parameter on `PgProposalApplyService`; the memory
applier (`memory/memoryApplyRepository.ts`) records it fixed to
`explicit_user_accept`.

### Stateless Engine Rules

`engineCheck()` (`decisionCore.ts`) first calls `requireActionDefinition(action)`. Unknown actions
return DENY with `audit_code="unknown_policy_action"`. `BUILTIN_RULES` evaluated in order:

1. `ruleSpaceBoundary` — deny cross-space access
2. `ruleAgentStatus` — deny `runtime.execute` and `memory.*` for non-active agents
3. `ruleMemoryScope` — `require_approval` for `memory.create/update/archive` to protected scopes
4. `ruleUseCredential` — cross-space DENY (CRITICAL); a setup authorization from its registered origin ALLOW; automation/autonomous ALLOW only with a standing grant, else DENY; `manual` ALLOW; every other or missing origin DENY
5. `ruleToolPermission` — deny `runtime.execute` if tool/adapter not in agent allowlist
6. `ruleProjectFolderWritePatch` — `require_approval` without proposal_id; `allow` with valid proposal
7. `ruleProjectFolderDirectApply` — allow `project_folder.apply_patch` for a direct user write
8. `ruleAutomation` — allow automation.create/update/fire for admin/owner; deny lower roles
9. `ruleRuntimeExecuteRiskLevel` — reflect context risk level on `runtime.execute`
10. `ruleRunSpawnChild` — deny `run.spawn_child` with missing context, a self target, inactive group/agents/members, or exceeded depth/fanout/concurrency limits; otherwise allow
11. `ruleRetrievalToolCall` — allow enabled retrieval-tool domains with an instructed viewer; deny disabled domains, missing viewers, source-policy denial, and egress-policy denial
12. `ruleManagedSystemActionGrant` — on the managed-run system-action surface, allow requestable system actions only with a bounded Run grant
13. `ruleUnattendedProjectWrite` — `require_approval` for origin-gated Project writes (`research.result.adopt`, `task.create`, `task.status.set`, `task.delete`, `task.complete`, `proposal.decide`, `inquiry.thread.create`, `inquiry.iteration.record`, `inquiry.work.record`, `inquiry.round.close`, `research.acquisition.start`, `memory.write`) from an unattended origin

Falls through to registry default only for **known** registered actions when no rule matches.

## Current wiring notes

- `memory.create/update/archive` are WIRED_VIA_PROPOSAL — enforced only through `proposal.apply`.
- Reserved / placeholder actions are registered and denied until a call site exists.


The retired capability layer has no policy actions for conversion, capability
mutation, normalized Skill rendering or native Skill execution. Review and
scoped immutable-package binding still use the proposal gate; Runtime Context
revalidates original-package selection and bytes before accepted Delivery.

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
