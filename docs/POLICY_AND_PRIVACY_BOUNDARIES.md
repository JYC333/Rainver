# Policy and Privacy Boundaries

This document describes the canonical policy enforcement stack and privacy
invariants for rainver. All information here describes the current
enforced state.

---

## Policy Architecture

The policy stack is:

```
checkHardInvariants
  → engineCheck
  → computeDecision (composes the above; DB-free)
  → enforce / enforceProposalApply (enforcement entry points)
  → PolicyDecisionRecord (durable audit evidence)
  → optional RunEvent metadata
```

### 1. Hard invariants (`checkHardInvariants`)

Non-overridable security/privacy invariants. These cannot be weakened by
Policy rows, runtime configuration, or caller-supplied context. They run
before the engine rules.

Location: `server/src/modules/policy/decisionCore.ts`

### 2. Engine (`engineCheck`)

Stateless decision engine over canonical actions and built-in rules.
Returns `allow`, `require_approval`, or `deny`.

**Registry default behavior**: When no built-in rule matches, the engine
returns the action definition's `default_decision` — not a permissive ALLOW.
Unknown actions always return DENY with `audit_code="unknown_policy_action"`.

Location: `server/src/modules/policy/decisionCore.ts`

### 3. Decision composition (`computeDecision`)

DB-free composition of the hard invariants and engine for one request, plus the
durable-audit helpers (`isDurableAuditRequired`, `resolveFailureMode`,
`buildAuditEnvelope`) and the proposal-apply check (`checkProposalApplyPolicy`).

Location: `server/src/modules/policy/gateway.ts`

### 4. Enforcement (`enforce` / `enforceProposalApply`)

Business code must use the [policy service](../server/src/modules/policy/service.ts)
for sensitive actions. Use `enforce()` for direct enforcement and
`enforceProposalApply()` for proposal application. Both attempt required audit
writes and return an `EnforceResult` with status `allow`, `blocked` or `error`.
Only `blocked` and `error` carry an `error_code`. Business code must never use
`computeDecision`, `engineCheck` or `checkHardInvariants` directly to authorize
or perform a sensitive action.

**Read-only policy simulations.** Two callers in `server/src` outside the
policy package currently call `computeDecision()` directly. Neither simulation
performs the action or writes a `PolicyDecisionRecord`. This inventory grants
no permission for new direct calls.

- [Automation preflight](#automation-policy-preflight) uses
  [`AutomationService.runPreflight()`](../server/src/modules/automations/service.ts)
  for `agent_run` and `workflow` during configuration and firing. Callers can
  [store preflight snapshots](#policy-decision-tracing). Execution still uses
  the policy service.
- [Deep Reading cancellation eligibility](../server/src/modules/sources/deepReading/routes.ts)
  uses `GET /api/v1/spaces/:spaceId/projects/:projectId/reading/deep-reads/:operationId/cancel-eligibility`.
  The route sets `Cache-Control: private, no-store` and calls
  [`introspectIdentity()`](../server/src/modules/auth/identity.ts) for the path
  Space. This can refresh session cookies. The route preserves a 401 denial,
  maps other denials and Space mismatches to 404, and returns 503 when
  identity is unavailable. These responses precede the eligibility check.

For a matching Space, the route passes `sessionActor(identity)` to
[`canRequestDeepReadingCancel()`](../server/src/modules/sources/deepReading/operations.ts).
It checks the Space and input schema, then [validates the session actor](../server/src/modules/systemActions/operations/actor.ts),
including active user and Space membership. It calls `assertOperationGrant()`,
which checks Run tool grants only for Agents and returns immediately for this
user. The registration calls
[`ownedDeepReading()`](../server/src/modules/sources/deepReading/service.ts)
to verify the user's operation and its linked Run in that Space and Project
without requiring continued Source access. The helper builds the
[registered policy request](../server/src/modules/systemActions/operations/registrationSteps.ts)
and returns a boolean. Neither `ownedDeepReading()` nor `canRequestDeepReadingCancel()`
checks whether the Run is terminal. A `true` value for `can_request_cancel`
means the current policy decision is `allow`. It does not mean the Run can
still be stopped. Other decisions yield `false`. The route also returns `false`
for 403/404 errors caught during registration lookup or eligibility checking.
Other caught errors, including a missing registration,
go to `sendRouteError`.

The GET neither requests cancellation nor guarantees that a later request
will succeed. The sibling `POST …/deep-reads/:operationId/cancel` uses the
[registered](../server/src/modules/systemActions/operations/runtime.ts)
`reading.deep_read.cancel` command. The [executor](../server/src/modules/systemActions/operations/executor.ts)
rechecks the actor and applicable grants, invokes the registration’s domain
authorization and calls `enforce()` with mandatory audit in the command
transaction. The registration requests cancellation in `execute` and runs
stop handling in `afterCommit`. A stop request alone does not prove Host exit.

#### PolicyCheckRequest field semantics

| Field | Role |
|-------|------|
| `context` | Supply decision fields as needed for the action, such as `risk_level` or `target_visibility`. For `wired_direct` actions, the [gateway](../server/src/modules/policy/gateway.ts) merges them into guard and engine inputs and also gives the guard the original `context` object. |
| `metadata_json` | Audit metadata never enters the engine or proves approval. The [general guard](#hard-invariants) can deny on applicable keys before sanitization. For each dangerous key it processes, [`sanitizePolicyMetadata()`](../server/src/modules/policy/sanitizer.ts) replaces the value with `[REDACTED]`. The key budget can omit later keys. |
| `payload` | The general guard checks this field for approval flags only on `proposal.apply`. The dedicated [`enforceProposalApply()`](../server/src/modules/policy/service.ts) passes only `action`, `space_id` and `proposal_payload` as `payload` to its guard. It handles metadata separately for audit and passes neither `metadata_json` nor `context` to that guard. |

### 5. PolicyDecision fields

[`PolicyDecisionSchema`](../packages/protocol/src/policy.ts) requires
`decision` and `message`. It defaults `risk_level` to `low` and `policy_source`
to `builtin`. Each field below can be absent or null. For example, the
[registry fallback](../server/src/modules/policy/decisionCore.ts) sets
`reason_code` and `policy_rule_id` to `registry_default` and omits `audit_code`.

| Field | Purpose | Space boundary example |
|-------|---------|---------|
| `reason_code` | Lets consumers branch on the outcome without parsing `message`. | `space_boundary` |
| `policy_rule_id` | Identifies the rule or invariant that produced the decision. | `space_boundary` |
| `audit_code` | Provides a search key for committed audit records. | `cross_space_access_denied` |

### 6. PolicyDecisionRecord

The append-only [`policy_decision_records` table](../server/src/db/schema/policy.ts)
has nullable `audit_code` and `policy_rule_id` columns and no dedicated
`reason_code` column. Neither policy service audit mapping automatically copies
`decision.reason_code` into the record, even when its value matches
`audit_code`. Callers can record it [independently](#policy-decision-tracing).

**Policy service writes**

For DENY or REQUIRE_APPROVAL, [`enforce()`](../server/src/modules/policy/service.ts)
attempts one audit write per call and returns `blocked` even if the write
fails (`policy_denied` or `policy_requires_approval`, respectively). This
branch returns before `resolveFailureMode()`. The [ALLOW rules](#record_failure_mode-policyrecordfailuremodeenum-in-packagesprotocolsrcpolicyts)
govern only the remaining branch of `enforce()`.

The separate [proposal application gate](../.agent/modules/policy.md#proposalapply-gate-wired)
uses `enforceProposalApply()`. It attempts a write for every decision and
keeps refusals blocked on write failure. A failed ALLOW write returns
`error` (`policy_audit_persist_failed`). This gate returns no record ID.

Only a committed insert leaves a durable row. Even an ID returned by
`enforce()` can refer to a rolled-back insert. See [audit transactions and recovery](../.agent/modules/policy.md#audit-transactions-and-recovery).

**Policy service metadata**

- [`buildAuditEnvelope()`](../server/src/modules/policy/gateway.ts) sanitizes
  `req.metadata_json` alone for the general audit metadata. It maps
  `actor_ref_json` separately from `req.actor_ref ?? decision.actor_ref ?? null`.
- [`enforceProposalApply()`](../server/src/modules/policy/service.ts) starts
  with `input.metadata_json`. On invariant denial it overlays `proposal_type`
  and `decision_source: "hard_invariant_guard"`. Otherwise it overlays the
  gate's decision metadata, then sets `decision_source: "check_proposal_apply_policy"`.
  It sanitizes the merged object and uses it as `decision.metadata_json`
  for the audit.

[`sanitizePolicyMetadata()`](../server/src/modules/policy/sanitizer.ts)
replaces a value with `[REDACTED]` when its key contains a listed dangerous
substring (case-insensitive). It limits depth to 4, object keys to 128 in total,
array entries to 32 per array and strings to 512 UTF-16 code units. It can
omit keys and cannot detect arbitrary sensitive values under other names.

**Other writers**

These paths assemble their own `metadata_json` without `sanitizePolicyMetadata()`.
Their audit writes are separate from the checks that authorize the operation.

- Retrieval [query rewriting](../server/src/modules/retrieval/queryRewriteProvider/providerQueryRewriter.ts),
  [synthesis](../server/src/modules/retrieval/synthesisProvider/providerSynthesizer.ts),
  [reranking](../server/src/modules/retrieval/rerankProvider/providerReranker.ts),
  [embedding backfill](../server/src/modules/retrieval/embedding/job.ts) and
  [public summary generation](../server/src/modules/projects/publicSummaryGenerator.ts)
  can send ALLOW records with model and count fields directly to
  [`writePolicyAudit()`](../server/src/modules/policy/auditWriter.ts).
  The writer performs no redaction.
- After scope checks, [Runtime Context policy changes](../server/src/modules/policy/runtimeContextPolicyRepository.ts)
  and [Work Context Setup changes](../server/src/modules/runtimeContext/workContextService.ts)
  insert ALLOW records directly via SQL. The former records scope type and ID.
  The latter records the work scope ID, base version and `input.reason`.

Keep raw memory content, `personal_context_block`, credentials,
API keys, prompts, patch bodies, stdout/stderr, other raw output and full
file content out of all audit fields, events and logs.

---

## Action Registry

[`POLICY_ACTION_REGISTRY`](../packages/protocol/src/policy.ts) defines core policy
actions. [`loadActionRegistry(config)`](../server/src/modules/policy/actionRegistry.ts)
builds a fresh map from the cached core and the plugin policies registered
for that server configuration. [`pluginPolicies(config)`](../server/src/modules/plugins/operationRegistry.ts)
supplies definitions for plugin operations and Jobs. Without a configuration
or registered contributions, the map contains only core definitions.

Each definition includes the following fields.

- `default_decision` — fallback when no rule decides
- `default_risk_level`
- `audit_required`
- `approval_capability`
- `default_required_approver_role`
- `current_enforcement_point` — declared path or label (`"not_implemented"` for reserved names)
- `lifecycle_status` — how the gateway treats a standalone request
- `record_failure_mode` — `best_effort` or `fail_closed`

### lifecycle_status

The [gateway](../server/src/modules/policy/gateway.ts) returns DENY
(`unknown_policy_action`) for a name absent from the loaded registry.
For registered names, `computeDecision` follows these rules.

| Value | Standalone request |
|-------|--------------------|
| `wired_direct` | Check hard invariants, then evaluate rules and defaults if the checks pass. Verify actual callers separately. |
| `wired_via_proposal` | DENY (`policy_action_via_proposal_only`). Acceptance goes through `enforceProposalApply()` under `proposal.apply`. |
| `reserved` | DENY (`policy_action_not_implemented`) regardless of the default decision. |

### record_failure_mode (`PolicyRecordFailureModeEnum` in `packages/protocol/src/policy.ts`)

For ALLOW, [`enforce()`](../server/src/modules/policy/service.ts) uses the
[gateway](../server/src/modules/policy/gateway.ts) to decide whether to write
and, only if a write is required, how to handle failure. Read the first
matching row. An automated trigger means `req.context.trigger_origin` is
`automation` or `autonomous`. Critical risk means `decision.risk_level` is
`critical`.

| ALLOW condition | Audit attempt | Service result if the write fails |
|---|---|---|
| `force_record: true` or the definition sets `record_failure_mode: "fail_closed"` | Required | `fail_closed` → `error` (`policy_audit_persist_failed`) |
| The definition sets `audit_required: true` and either the trigger is automated or risk is critical | Required | `fail_closed` → `error` (`policy_audit_persist_failed`) |
| `audit_required: true` alone, or an automated trigger or critical risk with `audit_required: false` | Required | `best_effort` → `allow` with a null record ID |
| Otherwise | Skipped | No write to fail |

`force_record: false` leaves the other conditions in effect. A fail-closed
error stops the protected action. An `allow` result passes this gate only.
The [operation executor](../server/src/modules/systemActions/operations/executor.ts)
requires a record ID before dispatch. For REQUIRE_APPROVAL, a matching
approval mapping can lead to a pending proposal. Even a returned ID does
not guarantee persistence. See [audit transactions and recovery](../.agent/modules/policy.md#audit-transactions-and-recovery).

### WIRED_VIA_PROPOSAL clarification

The [proposal actions](#wired_via_proposal-actions) classify policy checks
at acceptance. For example, `memory.archive` is a proposal-only policy name.
The public command of the same name uses `memory.own.status` and can archive
directly for an eligible owner. When it creates a proposal, the Memory
repository checks `proposal.create` before insertion and acceptance requires
the fail-closed `proposal.apply` gate.

- [Automation management](../.agent/architecture/POLICY_ENFORCEMENT_INVENTORY.md#wired_direct-action-inventory) uses `enforce()` for create, update and fire. [Preflight](#automation-policy-preflight) varies by target. Only `agent_run` and `workflow` use `computeDecision()` for read-only policy simulation.
- Automations support manual and scheduled fire only, with no external event triggers. [Scheduled admission](../.agent/modules/automations.md#trigger-model) starts in `scanAndFire()`, which calls `prepareFire()` before enqueueing an `automation_fire` Job. The worker calls `fire()` to repeat admission before execution.

---

## Hard Invariants

These invariants are enforced unconditionally and cannot be overridden:

1. **Space isolation** — for `context.inject_memory` and `context.render_for_runtime`,
   [`hard_invariant_cross_space_memory`](../.agent/modules/policy.md#cross-space-memory-reads)
   denies when both effective Space IDs are truthy and differ.
   `has_personal_memory_grant === true` skips only this check.
   `ruleSpaceBoundary` still denies the mismatch. The gateway rejects
   `context.use_personal_grant` as `reserved` before checking invariants.
   No Policy row can open cross-Space access.

2. **Targeted publication does not grant source access** — target Spaces receive
   immutable snapshots and imports, never a live source read.

3. **personal_context_block is ephemeral** — it must never be persisted.
   For actions in [`PERSISTENCE_ACTIONS`](../server/src/modules/policy/decisionCore.ts),
   the general guard denies if this key is present at the top level of
   `metadata_json` or `context`, regardless of value. This check does not inspect
   `payload`. The [dedicated apply guard](#policycheckrequest-field-semantics)
   receives neither of the two objects checked here.

4. **Raw private Memory must never leave the personal Space.** Checks 4, 5
   and 7 apply to [`EGRESS_SENSITIVE_ACTIONS`](../server/src/modules/policy/decisionCore.ts)
   (`artifact.export`, `artifact.persist`, `proposal.apply`,
   `context.use_personal_grant`). Check 4 denies when
   `raw_private_memory_included === true` on the guard input or its
   `context` object. The string `"true"` does not trigger it.

5. **Public visibility for grant-derived output** — deny when the guard input
   has `derived_from_personal_memory_grant === true` and a string
   `target_visibility` equal to `public` after lowercasing, without trimming.

6. **Payload metadata is not approval proof** — caller-supplied flags can never
   establish approval. Only for `proposal.apply`, the general guard denies
   if any [`APPROVAL_PROOF_FLAGS`](../server/src/modules/policy/decisionCore.ts) key
   (such as `approved_by_user`, `auto_approved` or `pre_approved`) is present at
   the top level of `payload`, `metadata_json` or `context`, even if set to `false`.
   [`enforceProposalApply()`](#policycheckrequest-field-semantics) checks these
   keys only at the top level of the proposal payload.

7. **Target Space field** — missing, `undefined` or `null` `target_space_id`
   skips this check. Deny any other non-string or a string empty after
   trimming. This check does not verify that a nonblank ID exists. See
   [which fields reach these checks](#personal-memory-grant-egress-guard).

---

## Product Roles

Canonical roles (ascending authority):

| Role     | Approval authority | Other authority |
|----------|--------------------|-----------------|
| guest    | None | Read invited content only |
| member   | None | Create activity, artifacts, proposals; run low-risk allowed actions |
| reviewer | Low and medium risk | Approve memory/wiki/task proposals with effective risk ≤ medium |
| admin    | Low, medium, and high risk | Approve policy/capability/credential/workspace proposals with effective risk ≤ high |
| owner    | All risk levels including critical | Full authority inside the space (hard invariants still apply) |

Role helpers: `server/src/modules/policy/decisionCore.ts`

---

## Wired Sensitive Actions

Business code must use `enforce()` for `wired_direct` sensitive actions.
The [read-only checks in §4](#4-enforcement-enforce--enforceproposalapply)
cannot authorize execution.

### WIRED_DIRECT Actions

The table shows selected core actions. Verify callers against the
[command mappings](../packages/protocol/src/systemActions.ts) and owning
services. For example, the legacy `agent.config_update` entry declares a route
but has no business caller. The human commands `agent.update` and
`agent.config.update` use [`agent.definition.manage`](../server/src/modules/agents/operations.ts)
with fail-closed audit. Neither creates an `agent_config_update` proposal.
An `agent.update` limited to `name`, `description`, `role_instruction` or
`status` changes the `agents` row
without creating a version. Versioned configuration changes through either
command append an immutable [`AgentVersion`](THREAT_MODEL.md#threat-8-agent-self-modification--privilege-escalation).

| Action | Enforcement Point | Decision inputs (context) | Behavior |
|--------|------------------|-----------------------------|----------|
| `runtime.execute` | `RunOrchestrationService` (see [three request paths](../.agent/modules/policy.md#wired-enforcement-points)) | Run execution sends `runtime_key`, `command_source`, `risk_level`, `required_sandbox_level` | [Run preparation](../.agent/architecture/EXECUTION_MODEL.md#runtime-policy-gates) accepts a matching grant. DENY and returned errors trigger failure handling. Current built-in rules and the default do not request approval here. If an enforcer requested approval with a decision, orchestration would report `waiting_for_review` even if the row remained `queued`. ALLOW audit is `best_effort` except at critical risk (`fail_closed`) on this path. |
| `runtime.use_credential` | `authorizeCredentialSpend`, before any ModelProvider key is resolved or proxy lease minted (provider invocation, lease minting, and the Run executor) | `trigger_origin` of the person, the root Run, or an unattended setup; the live Automation grant; `resource_space_id` | DENY prevents credential resolution; unattended spend with no authorization record is denied, not sent for approval. A CLI runtime resolves no credential here — its login is held by its copy on the execution host (ADR 0016). **fail_closed**. |
| `context.inject_memory` | [Automation preflight only](#automation-policy-preflight) | Same requesting and resource Space, `trigger_origin`, `has_context_taint: false` | Non-allow fails preflight (422). Simulation writes no `PolicyDecisionRecord`. |
| `context.render_for_runtime` | [Automation preflight only](#automation-policy-preflight) | Same requesting and resource Space, `trigger_origin`, `has_context_taint: false` | Non-allow fails preflight (422). Simulation writes no `PolicyDecisionRecord`. |
| `artifact.persist` | [Run materialization](../.agent/architecture/EXECUTION_MODEL.md#runtime-policy-gates) after file copy or inline preparation, before INSERT | `artifact_type`, `title`, `mime_type`, derived `visibility`, `project_folder_id`, `project_id`, `storage_path`, `content_inline`. Policy `metadata_json` contains only `artifact_type`, `visibility` and `project_folder_id`. | `force_record: true`. ALLOW audit failure returns `error` (`fail_closed`). DENY and REQUIRE_APPROVAL remain blocked if audit fails. Either outcome stops this item before INSERT. See [egress inputs](#personal-memory-grant-egress-guard). |
| `proposal.create` | [Mapped commands, Memory proposal repository, Run output materialization and Project Folder patch collection](../.agent/modules/policy.md#proposal-creation-and-application) | The Memory repository supplies `target_visibility` and `target_scope`. Run paths supply `proposal_type`. | Mapped commands and both Run paths set `force_record: true`. The inner Memory check uses normal audit rules. |
| `proposal.apply` | [Acceptance and code patch rollback](../.agent/modules/policy.md#proposalapply-gate-wired) via `enforceProposalApply()` | The guard gets only `action`, `space_id` and `payload`. The [approval checks](../.agent/modules/policy.md#proposal-apply-gate) use registered types, declared risk, effective role, required role and the server-derived private-owner flag. | Approval flags deny at critical risk before the registration check. Registered types use a high default when unmapped. Membership and required rank precede the private-owner exception and ordinary risk ceilings. ALLOW audit failure stops execution (**fail_closed**). |
| `project_folder.read` | [Folder repository read order and path checks](../.agent/modules/policy.md#wired-enforcement-points) | `read_kind`, `relative_path`, `audit_reasons` and remote `host_id` also go into policy `metadata_json`. Only `context` adds `folder_protected` and `folder_system_managed`. | Ordinary low-risk ALLOW skips audit. Any audit reason or remote Location forces `fail_closed` ALLOW audit. The [repository](../server/src/modules/projectFolders/repository.ts) throws [`ProjectFolderFileRefusal`](../server/src/modules/projectFolders/operationErrors.ts) with an internal `safeCode` (no public response field guaranteed). A `blocked` read carries 403 (`operation_not_found`) even if its audit fails. A forced ALLOW audit failure returns `error` and leads to 500 (`operation_audit_unavailable`). The [Folder I/O worker](../server/src/modules/projectFolders/ioWorker.ts) rethrows the latter. For a blocked read, retry and write state determine whether `terminal()` attempts `failed` or `needs_attention`. Before updating the intent, `terminal()` forces a separate audit of `project_folder.apply_patch` for `save_draft` or `project.folder.command` otherwise. On audit status `error` it throws `operation_audit_unavailable` and skips this update. On `blocked` it proceeds to the update. |
| `project_folder.write_patch` | `projectFolders/codePatch.ts` via `enforce()` before any file writes | `proposal_id`, `proposal_type`, `proposal_apply_allowed` | Safe patch summary only; **fail_closed**. |
| `automation.create` | [Configuration operation](../server/src/modules/automations/operations.ts), then `create()` or `enableAutonomy()` | Service context includes `membership_role`, `agent_id`, `target_type`, `project_id`, `project_writer` and `trigger_type`. Only the dedicated tick path adds `actor_is_owner: true`. | Requires a readable Agent. Generic creation admits selectable targets only, with Project write access for bound `agent_run` or `workflow`. The dedicated command upserts the caller's scheduled tick. [Digest provisioning](../server/src/modules/informationDigest/automationProvisioning.ts) supplies its own snapshot directly to the repository. See [snapshot storage](#policy-decision-tracing). |
| `automation.update` | Configuration operation, then `update()` | Service sends the same role, Agent, target and Project facts plus `actor_is_owner`, omitting trigger fields. | Owner edits require write access to affected Projects. Other callers must be Space admin/owner and supply only a pause or archive status. [Conditional preflight](#automation-policy-preflight) leaves the stored snapshot intact. |
| `automation.fire` | [Manual operation](../server/src/modules/automations/fireRequests.ts) and shared `prepareFire()` | Service adds actual `trigger_type`, [derived](../server/src/modules/automations/targetSupport.ts) `trigger_origin` and live same-Space grant status (`automation_pre_authorized`) to the update facts. | Requires active status, personal ownership or Project read and write access, and [policy allow](../.agent/modules/policy.md#stateless-engine-rules). Manual acceptance returns HTTP 202 with a pending [Job receipt](../packages/protocol/src/automationOperations.ts). Execution follows separately. |

### Persisted Policy Effect Contract

There is no `PolicyEffectCatalog`. The engine stays stateless and does not load
`policies`. There is no generic persisted-policy proposal: `policy_change` has
no applier and fails closed, so no row can claim to change a decision that
nothing enforces. Runtime Context Policy versions are the persisted policy
that governs runs.
The [Space checks](#hard-invariants) run independently of persisted Policy rows.

### Automation Policy Preflight

The [operation and service checks](../.agent/architecture/POLICY_ENFORCEMENT_INVENTORY.md#wired_direct-action-inventory)
enforce management policy independently of target preflight.
`create()` and `enableAutonomy()` run the selected target’s preflight and store its snapshot.
Ordinary owner updates run it only for a resulting active target other than
`agent_run` when the caller supplies non-null `config_json`, changes the
Project binding or switches to active. Configuration preflight uses
`automation` origin and assumes pre-authorization for schedules.
The [repository](../server/src/modules/automations/repository.ts) issues a
same-Space credential grant when inserting a new schedule, including a new
tick. Archiving revokes grants. An owner who passes the update checks can
reactivate an archived Automation through `update()`. Neither reactivation
nor reconfiguration of a non-archived tick issues a replacement grant.

Each `prepareFire()` reads the current same-Space grant status, enforces
`automation.fire` and passes that status to target preflight. An observe-only
tick can proceed without a grant. For `automation` origin, the
`runtime.use_credential` simulation denies access without a grant.
Actual provider spend has its own
[authorization](../.agent/modules/policy.md#wired-enforcement-points).

[`fireResponsibility`](../server/src/modules/automations/targetSupport.ts)
selects `manual` and the caller only for a manual fire with a supplied
`prompt` or `instruction` that remains nonempty after trimming. Otherwise
it selects `automation` and the Automation owner, including for schedules.
This drives service fire context, Agent simulation and the `agent_run` Run
or Workflow root. The firing user remains `triggered_by_user_id` on those
AutomationRun rows. The [manual API](../packages/protocol/src/automationOperations.ts)
accepts either text field and only a manual trigger. The [Automations page](../apps/web/src/modules/automations/AutomationsPage.tsx)
supplies neither field, so its button selects `automation` even on a manual trigger.

For `agent_run`, [`runPreflight()`](../server/src/modules/automations/service.ts)
checks runtime readiness and simulates `runtime.execute`, conditionally
`runtime.use_credential`, and the two context actions. `workflow` first
resolves the Workflow version and adds `workflow_preflight` to the Agent
snapshot. For `context.inject_memory` and `context.render_for_runtime`,
`runPreflight()` calls `computeDecision()` with equal
`space_id` and `resource_space_id`,
the supplied `trigger_origin` and a fixed `has_context_taint: false`.
Any decision other than `allow` fails preflight with HTTP 422.

The [registry](../packages/protocol/src/policy.ts) marks both context actions
`wired_direct`. Their `current_enforcement_point` values name
`productionAcquisition.ts` and `invocationSnapshotService.ts` respectively.
Those descriptions do not establish a call to `enforce()`. In `server/src`
only Automation preflight selects these actions. [Run context authorization](#run-context-isolation)
operates independently.

The simulation does **not** call `enforce()`, does **not** write
`PolicyDecisionRecord`, does **not** decrypt credentials, and does **not** mutate
Run, Automation, MemoryEntry, Proposal, Policy, Credential, or Artifact rows.
For `runtime.execute` and `runtime.use_credential`, preflight decides from the
same authority real execution uses: the selected `AgentRuntimeProfile`. There is
no credential chain to walk. A `model_provider` Profile names an enabled
Space-selectable ModelProvider and an explicit model, and that one provider is what
credential preflight inspects — metadata only, never a decrypted key. A
`runtime_native` Profile stores no binding and relies on the login its runtime
copy holds on its execution Host, so `runtime.use_credential` is not simulated
for it at all. Nothing falls back to a runtime adapter provider, an AgentVersion
provider, or the Space default: the Space runtime default is a provisioning
template for Profiles that do not exist yet, and neither dispatch nor preflight
reads it. There is no runtime-requirements registry and no
`runtime_requirements_missing` failure; an Agent with no enabled default Profile
fails preflight on that, not on a missing requirements entry.

The other [targets](../.agent/modules/automations.md#native-target-authority)
use their own checks and snapshots. [Retrieval maintenance](../server/src/modules/retrieval/automationTarget.ts)
and [Context review](../server/src/modules/contextOps/automationTarget.ts)
require Space admin/owner. [Information Digest](../server/src/modules/informationDigest/automationTarget.ts)
checks membership, scope and any Project binding and write authority.
All three record an AutomationRun with a null Run ID.
[Autonomy](../server/src/modules/autonomy/automationTarget.ts) in observe-only
mode records a tick without an AutomationRun. Launch requires pre-authorization
and a budget policy. Its [coordinator](../server/src/modules/autonomy/service.ts)
uses `automation` and records an AutomationRun. Admitted children use `autonomous`.

[`scanAndFire()`](../server/src/modules/automations/service.ts) prepares as the
owner and commits the single-attempt `automation_fire` Job and advancement of
the matching due slot together. Failed admission can also advance a still
current slot. The [worker](../server/src/modules/automations/fireRequests.ts)
repeats admission for manual and scheduled Jobs, rejects a hash mismatch and
rechecks its claim at effect boundaries. [Target execution](../.agent/modules/automations.md#trigger-model)
uses separate transactions. `agent_run` queues a Run and an `agent_run` Job.
`workflow` starts a WorkflowExecution. Runtime enforcement remains separate.

### WIRED_VIA_PROPOSAL Actions

At acceptance, [`enforceProposalApply()`](../server/src/modules/policy/service.ts)
checks the proposal under `proposal.apply` before dispatch to the applier.
The table pairs selected core policy names with their proposal types.

| Policy action | Proposal type | Scope |
|---------------|---------------|-------|
| `memory.create` | `memory_create` | Apply an approved new entry |
| `memory.update` | `memory_update` | Apply an approved revision |
| `memory.archive` | `memory_archive` | Apply an approved archive request |
| `skill.import` | `skill_import_approve` | Review an imported Skill package |
| `runtime_skill.binding_update` | `runtime_skill_binding_update` | Change a scoped binding to an immutable reviewed package |

The [Memory applier](../.agent/modules/memory.md#ownership-and-invariants)
also handles bounded Agent writes, permitted owner actions and manual
publication imports directly. Human content edits through the Memory API
still require proposals.

---

## Reserved Actions (lifecycle_status=RESERVED, not wired to enforcement)

The [nine core reserved names](../.agent/modules/policy.md#reserved-actions--lifecycle_statusreserved)
have `lifecycle_status="reserved"` and `current_enforcement_point="not_implemented"`.
The gateway always denies them with `policy_action_not_implemented` as both
`reason_code` and `audit_code`. This status applies to the policy name alone.

| Area | Reserved core policy names |
|------|----------------------------|
| Tools and context | `tool_binding.enable`, `context.use_personal_grant` |
| Export | `artifact.export`, `evidence.export` |
| Proposals | `proposal.approve` |
| Memory | `memory.read_private`, `memory.promote_shared` |
| Deployment | `deployment.propose`, `deployment.execute` |

For example, proposal acceptance uses `proposal.apply`. Instance admins create
deployment jobs through the separate [deployment path](../.agent/decisions/0020-instance-update-through-deployer-pull.md).

Human [Note link, unlink and jot commands](../packages/protocol/src/sourceObjectOperations.ts)
use `note.link.create` (`wired_direct`, low risk, default allow, fail-closed
audit). [Note operations](../server/src/modules/knowledge/noteLinkOperations.ts)
retain object and Project access checks and grant no Agent authority.

The [Room System Action](../.agent/modules/policy.md#room-system-actions-and-policy-actions)
`agent.delegate` maps to `run.spawn_child` in `AgentGroupRunService`.
Submitting the literal name `agent.delegate` as a policy action yields
`unknown_policy_action`.

---

## Enforced Memory and Context Boundaries

### Memory private placement

`visibility=private` is valid in any Space. The memory apply path requires
`owner_user_id` and rejects a private row that has none
(`server/src/modules/memory/memoryApplyRepository.ts`). There is no
personal-Space placement check. Private content in a shared Space is the
case `docs/SPACE_MODEL.md` describes: owner-only, with oversight only when
that Space's creation-time mode grants it.

### Run context isolation

[Production acquisition](../server/src/modules/runtimeContext/productionAcquisition.ts)
limits retrieval to the execution control snapshot's readable scope and Work
Context settings. The [Memory adapter](../server/src/modules/memory/retrievalAdapter.ts)
checks viewer access and sensitivity and excludes Agent Memory, inactive or
deleted entries, and entries outside the Run’s Space even for the same user.

Before rendering and recording a Delivery, [`InvocationSnapshotService`](../server/src/modules/runtimeContext/invocationSnapshotService.ts)
calls the [live authorizer](../server/src/modules/runtimeContext/gateway.ts).
It rechecks setup, Agent, Project and egress, and rejects retrieved items
whose access, version or text no longer matches. Delivery metadata and safe
snapshots provide a record separate from policy preflight.

For a [Run-scoped grant](PERSONAL_MEMORY_GRANT.md#runtime-behavior), execution
planning loads an aggregate without consuming the grant. The [public filter](../packages/protocol/src/personalMemoryGrantOperations.ts)
allows only `max_items` (1–50). [Acquisition](../server/src/modules/runtimeContext/acquisitionRepository.ts)
summarizes the limited result set (default 10, maximum 20).
Preview and execution without a matching grant omit the item. Once loaded,
even a no-entries summary is required. Planning fails with `invalid_context_item`
unless the destination is `local_runtime` and the ceiling permits `highly_restricted`.
The [current Agent CLI paths](PERSONAL_MEMORY_GRANT.md#current-limitations),
including dynamic ACP, resolve to `local_cli` or `model_provider` in the code.
Delivery locks the grant and recomputes the aggregate. A failed recheck
refuses Delivery even if a fresh plan could proceed without the grant.

### Personal memory grant egress guard

The [registry](../packages/protocol/src/policy.ts) and the calling path
determine which [hard invariants](#hard-invariants) can fire. The
[general gateway](../server/src/modules/policy/gateway.ts) merges request
`context` into the guard input. Checks 4, 5 and 7 do not search
`metadata_json` or `payload` for those fields or inspect output text.

| Policy action | Enforcement path |
|---|---|
| `artifact.export`, `context.use_personal_grant` | Both are `reserved`. The gateway denies them before the guard. Runtime Context authorizes grant use separately at Delivery. |
| `artifact.persist` | `wired_direct`. [Run materialization](../server/src/modules/runs/materializationService.ts) supplies `visibility` and the Run's Space as `space_id` and `resource_space_id`. It omits both egress flags, `target_visibility` and `target_space_id`. |
| `proposal.apply` | Also `wired_direct`. [Proposal acceptance](../server/src/modules/proposals/applyService.ts) uses [`enforceProposalApply()`](../server/src/modules/policy/service.ts). Its guard receives only `action`, `space_id` and `payload`. Payload approval flags can trigger check 6, but payload fields cannot trigger 4, 5 or 7. |

Run proposal creation uses `proposal.create`, outside this set.
[Taint-based visibility narrowing](PERSONAL_MEMORY_GRANT.md#egress-review-status)
here applies to Artifacts and Proposals saved by `RunMaterializationService`.
The [Host repository](../server/src/modules/hosts/repository.ts) inserts
`remote_output` and `remote_diff` directly as `space_shared` without that
taint metadata. Reply text also follows a separate path.
[Room audience and content access checks](../server/src/modules/access/contentAccessSql.ts)
still apply. These differences alone do not demonstrate disclosure.

Saving a restricted output does not itself require an `egress_review`.
Widening access can require separate [content-owner approvals](PERSONAL_MEMORY_GRANT.md#proposal-approval-rows).
Proposal acceptance and [Artifact publication](../server/src/modules/proposals/egressReviewApplier.ts)
require `grant_id IS NULL` for each required owner's approval. Grant-specific
consent cannot substitute for those rows. No approval permits raw private Memory egress.

Runtime Context supplies the [aggregate](PERSONAL_MEMORY_GRANT.md#runtime-behavior)
as `reference_data`. It does not inject a `personal_context_block`. Check 3
guards that key. Neither it nor Run materialization compares output against
the summary to redact exact echoes or detect paraphrases.

### Targeted publication

Publications are explicit target-Space immutable snapshots. Discovery requires
active target membership; import creates an independent private resource and
records snapshot hash/version provenance. Revocation blocks future imports and
does not delete existing copies.

---

## Policy Decision Tracing

The [policy service](../server/src/modules/policy/service.ts) returns a
structured result and follows the [audit write rules](#6-policydecisionrecord).
It does not emit a server JSON log line for each decision. The server can
[log route errors](../server/src/gateway/errorEnvelope.ts) independently.

For example, two callers copy `reason_code` (or null) outside the policy audit table.

- In [Agent Groups](../server/src/modules/agentGroups/service.ts), only a
  `blocked` result that reaches `appendRunEvent()` in `spawnChildRunInTransaction()`
  adds it to the parent Run's `delegation_policy_denied` event.
  An `error` result raises HTTP 503 earlier. If the
  [Dispatcher's delegation preflight](../server/src/modules/systemActions/systemActionDispatcher.ts)
  refuses the request, the [Gateway](../server/src/modules/systemActions/gateway.ts)
  stops before execution. Neither path emits this event.
  [`appendRunEvent()`](../server/src/modules/runs/repository.ts) applies
  `sanitizeEvidenceJson()` before inserting `run_events.metadata_json`.
- [Automation `runPreflight()`](../server/src/modules/automations/service.ts) includes
  it in `policy_preflight.checks[]`. The simulation writes no policy audit
  record. A non-allow check raises HTTP 422 before the snapshot can return.
  On success the [repository](../server/src/modules/automations/repository.ts)
  can store the snapshot in `automations.preflight_snapshot_json` on creation
  or `automation_runs.preflight_snapshot_json` when recording a fire.

On success, `enableAutonomy()` passes a [target-specific snapshot](../server/src/modules/autonomy/automationTarget.ts)
with `autonomy_preflight` and no `policy_preflight.checks[]` to
`upsertAutonomyAutomation()`. The repository writes `automations.preflight_snapshot_json`
on creation and replaces it when reconfiguring an existing non-archived
`autonomous_tick`. Ordinary `update()` leaves that column unchanged even
when it runs preflight.
