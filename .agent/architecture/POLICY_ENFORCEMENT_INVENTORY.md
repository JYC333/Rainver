# Policy Enforcement Inventory

The reviewed operation-core contract is recorded in
[ADR 0028](../decisions/0028-operation-execution-core.md). The opt-in stage-2
implementation is described below; unmigrated paths keep their existing behavior.

See `docs/POLICY_AND_PRIVACY_BOUNDARIES.md` for the canonical stable reference.
This file provides additional architectural detail for agents and tools that
operate on the `.agent` context tree.

## Legend

| Symbol | Meaning |
|--------|---------|
| ✅ Enforced | Code path actively checks and rejects violations |
| 📄 Documented | Gap is recorded; enforcement deferred |
| ❌ Not enforced | No check exists; behavior is undefined or permissive |

---

## Canonical policy query

**`engineCheck`** (`server/src/modules/policy/decisionCore.ts`) evaluates stateless built-in rules in priority order. When no rule matches, it uses the action registry's `default_decision` — not a permissive ALLOW. Unknown actions always fail closed with DENY (`audit_code="unknown_policy_action"`). It does not load `policies` rows.

There is no `PolicyEffectCatalog` and no generic persisted-policy proposal.
`policy_change` has no applier: no producer offers it and a stored one fails
closed on accept. There is no `policies` table. The
persisted policy that governs runs is the Runtime Context Policy
(`runtime_context_policy.change`).

**Policy service / gateway** (`server/src/modules/policy/service.ts` and `gateway.ts`) is the enforcement entry point for sensitive actions. It composes hard invariants, `engineCheck`, and PolicyDecisionRecord persistence. Business enforcement code must call one of:
- **`enforce(req)`** — direct-action path. Returns blocked on DENY/REQUIRE_APPROVAL and writes durable audit on ALLOW when required. Used by runtime, context, Project Folder read/patch, artifact, proposal creation, and automation sensitive gates. Agent config routes do not call it.
- **`enforceProposalApply(...)`** — proposal application path. Used by `PgProposalApplyService`.

Direct use of `engineCheck` or `checkHardInvariants` outside documented non-mutating simulations is a boundary violation. No automated test detects it; it is held by review.

### System actions and agent tools

`SYSTEM_ACTION_REGISTRY` maps each invokable application capability to a
canonical `PolicyActionId`; see [SYSTEM_ACTIONS.md](SYSTEM_ACTIONS.md).
`SystemActionGateway` (`server/src/modules/systemActions/gateway.ts`) rejects
unknown actions, disallowed actors, visibility surfaces, schemas, and a missing
idempotency key, then asks the policy enforcer. There is no second
agent-tool gateway. A Run is offered an action only when `buildRunToolGrants`
put it in the permission snapshot.

Managed retrieval actions continue through their retrieval policy adapter;
delegation uses `run.spawn_child` / `runtime.execute`. Generic managed source
actions (`source.channel.propose_activation`, `project.source.propose_bind`,
`source.backfill.propose_start`) force a PolicyDecisionRecord and can create
only proposals. Project and plan associations are revalidated inside their
application services. Best-effort action RunEvents record the decision id and
safe result summary; their persistence failure does not block or roll back an
action. Fail-closed record modes apply to PolicyGateway decision-record
persistence, which occurs before the action is allowed to proceed.

Human-managed `policy.action_grant.create` / `revoke` gates control advance
approval grants. Grant resolution never replaces `proposal.apply`: a matching
active, scoped, unexpired, non-exhausted grant causes the normal agent proposal
to be accepted through `ProposalApplyService`, which reruns policy and domain
authorization transactionally. Payload/action/type/Project/resource mismatch
leaves the proposal pending. Grant-management and proposal-apply actions are
not agent-visible.

**Non-mutating simulation exceptions (no PolicyDecisionRecord):** preflight simulation may call pure decision helpers only — it must not persist `PolicyDecisionRecord` and must not perform the action. The only current simulation call site is the automation policy preflight, which calls `computeDecision` (`server/src/modules/automations/service.ts`).

**Hard invariant guard** (`checkHardInvariants` in `server/src/modules/policy/decisionCore.ts`) runs before `engineCheck` and enforces non-overridable security/privacy invariants.

**PolicyDecisionRecord** is an append-only durable audit table for sensitive policy decisions. Created for: audit_required and `fail_closed` actions, DENY, REQUIRE_APPROVAL, CRITICAL risk, `automation`/`autonomous` trigger origins, and forced records (`isDurableAuditRequired` in `policy/gateway.ts`).

`authorization_requests` references one same-Space PolicyDecisionRecord and
Run. Only the built-in `managed_system_action_grant_required` deny for an exact
grantable registry action may be referenced. The approved row has a composite
foreign key to the resulting same-Space, same-Agent, same-action, same-Run
ActionApprovalGrant. Hard-invariant, Space, credential, retrieval, and unknown
action boundaries remain non-requestable. The one other requestable deny is
`plugin_data_consent_required` (`rulePluginDataConsent`, ADR 0030): its
`request_kind = plugin_data` row approves into a `plugin_data_grants` row,
decided by the data owner for sensitive data. `plugin_data_scenario_refused`
is not requestable; it also covers a sensitive tool whose Run has no
server-recorded network-isolated launch (`plugin_data_isolated: false`), which
consent cannot cure. Plugin result release (`plugins/releaseGate.ts`) and the
`artifact.plugin_create` core-port action (`plugins/corePorts.ts`) fail closed
when their audit cannot be written. Hard invariant `hard_invariant_sensitive_plugin_read_egress`
(`sensitivePluginReadBlocksOutward`) refuses outward Agent writes once the
Run's taint holds an egress-restricted sensitive read; its context keys
`sensitive_plugin_read_taint`/`outward_action` are host-computed for both the
OperationExecutor and declared-resource dispatcher paths. A selected browser-tab
read keeps its sensitive provenance for visibility and audit. It does not on its
own trigger the outward-operation restriction, including for workspace integration
or public-original collection.
For `task.set_status`, the core may treat an explicitly requested cancellation
as confined to the verified Gmail Project when the locked Task is shared,
unstarted and free of execution or publication dependencies. Manual origin,
live original mailbox consents and current Project-writer authority are
required. The fixed reason `Duplicate task` bounds event text. The person's
request supplies the intent and the server performs no duplicate check.
See [Core Task lifecycle boundary](PROJECT_WORK.md#core-task-lifecycle-boundary).

Space membership role checks remain separate from persisted Policy rows.
Canonical roles (ascending authority): `guest < member < reviewer < admin <
owner`. General owner/admin role helpers live in
`server/src/modules/access/roles.ts`; proposal approval resolution remains in
`server/src/modules/policy/decisionCore.ts`. Approval matrix: owner=all risk
levels, admin=low/medium/high, reviewer=low/medium, member/guest=none.

---

## Policy decision tracing and durable records

**Structured log traces:** the server logger emits JSON log lines for domain policy decisions. Memory content is never included.

**Durable records:** `PolicyDecisionRecord` table persists sensitive policy decisions. `writePolicyAudit` (`server/src/modules/policy/auditWriter.ts`) writes only a `PolicyDecisionRecord`.

A blocking decision is audited by `writePolicyAudit` as one `PolicyDecisionRecord`. The operation fails, and no business row is committed merely to keep that audit.

Metadata is sanitized before persistence — no credentials, prompts, patch bodies, stdout, stderr, raw memory, or `personal_context_block`.

Persisted `policies` rows are not an enforcement input, and nothing writes
them: the generic `policy_change` proposal type was closed rather than left to
record rows no decision reads. The names `memory.private_placement`, `run.user_private_scope`, and
`memory.cross_space_read` are not policy domains in `server/src`.

What the code does instead:

- Private memory requires `owner_user_id`. It is valid in any Space, matching
  `docs/SPACE_MODEL.md`. The apply path rejects a private row with no owner
  (`memory/memoryApplyRepository.ts`). There is no personal-Space placement check.
- Cross-space memory reads on `context.inject_memory`, `context.use_personal_grant`,
  and `context.render_for_runtime` are denied by `hard_invariant_cross_space_memory`
  in `policy/decisionCore.ts` when the two space ids differ, unless
  `has_personal_memory_grant` is set. That denial does not consult a `policies` row.
- Targeted publication copies an immutable snapshot. It is not a cross-space memory read.
  `PersonalMemoryGrant` is the exception the hard invariant recognizes; see
  `docs/PERSONAL_MEMORY_GRANT.md`.

Policy traces are log lines and `PolicyDecisionRecord` rows. Context packages do not carry a `retrieval_trace_json` column.

---

## Content read oversight and disclosure upgrades

**Status:** ✅ Enforced

- The canonical content read predicate (`server/src/modules/access/contentAccess*.ts`) first
  requires active same-Space membership and project_folder/project scope, then merges ordinary
  visibility, active grants, and the Space's creation-time `oversight_mode` with
  `deny < summary < full` widest-wins semantics.
- Space owner/admin roles do **not** independently bypass content reads. The sole exception is
  an active owner/admin member of the resource's own Space when its immutable oversight mode is
  not `none`; it is read-only and never applies to proposal creation, publication, visibility,
  grant management, or other writes. Instance admins receive no such exception.
- `space_shared` grant rows are optional per-user disclosure upgrades. `selected_users` grants
  remain read grants and their `access_level` is authoritative for the grantee. `private` rows
  never consult grants.
- `highly_restricted` memory is an additional deny gate after content access: only its owner or
  an active owner/admin in a `full`-oversight Space can read it. Shared context blends, digests,
  public summaries, and maintenance scans still exclude it.
- Tests: `server/test/contentAccessPolicy.test.ts`,
  `server/test/contentAccessEquivalence.test.ts`, `server/test/memoryReadAuthMatrix.test.ts`,
  `server/test/usageOversight.test.ts`.

---

## Targeted Content Publications

**Status:** Active immutable snapshot publication/import; **no source read grant**

- Tables `content_publications`, `content_publication_targets`, and
  `content_publication_imports`; HTTP/service boundary under
  `server/src/modules/publications/`.
- Publish requires source ownership with full access and active membership in
  every explicit target Space.
- Only resource types with static serializer/importer adapters are publishable.
- Target discovery requires active target-Space membership and never resolves
  the live source resource.
- Import verifies snapshot schema/hash and creates an independent private copy.
- Revocation blocks later imports and preserves existing copies/provenance.
- Tests: `server/test/publicationsRoutes.test.ts` and baseline schema tests.

---

## PolicyGateway enforcement points (wired)

`PolicyGateway` is the **only enforcement** entry point for sensitive policy decisions.
`engineCheck` is internal to the policy package — calling it directly is not
enforcement and must not be used to authorize sensitive actions outside the policy
package. Business services must not call `engineCheck` or the
hard invariant guard (`checkHardInvariants`) directly. The documented direct-call exceptions are non-mutating preflight
simulations: they perform no action, mutate no state, and create no
`PolicyDecisionRecord`.

**The action registry is not full RBAC/ABAC.** It is a lightweight code-owned
permission manifest that routes risk and enables unknown-action fail-closed behaviour.

**Registry structure**: The registry has three lifecycle states, distinguished by `lifecycle_status`:
- **wired_direct**: `lifecycle_status=wired_direct` — have a preferred `PolicyGateway.enforce()` or `enforceProposalApply()` call site. `agent.config_update` is registered in this state and has no call site; owner agent routes append `AgentVersion` directly.
  Actions: `authorization.request.create`, `runtime.execute`, `run.spawn_child`,
  `runtime.use_credential`, `runtime_context_policy.change`, `work_context_setup.change`,
  `context.inject_memory`, `context.render_for_runtime`, `project_folder.write_patch`,
  `artifact.persist`, `proposal.create`, `proposal.apply`, `agent.config_update`,
  `project_folder.read`, `input_resource.read`, `input_resource.search`,
  `conversation.history.read`, `project_folder.apply_patch`, `automation.create`, `automation.fire`,
  `automation.update`, `source.goal.manage`, `source.connection.manage`, `source.item_create`, `source.item_update`,
  `evidence.create`, `evidence.update`, `evidence.link`, `source.custom.create`,
  `source.custom.generate`, `source.custom.test`, `source.custom.activate`, `source.custom.repair`,
  `source.custom.rollback`, `source.custom.credential_create`, `source.recipe.create`,
  `source.recipe.activate`, `source.recipe.dry_run`, `source.custom.settings_update`,
  `project.source.bind`, `inquiry.thread.create`, `project.monitoring.configure`,
  `project.operation.manage`, `research.result.read`, `research.result.adopt`,
  `research.acquisition.start`, `research.acquisition.cancel`, `retrieval.search`,
  `retrieval.brief`, `memory.retrieval.search`, `memory.retrieval.brief`, `project.summary.search`,
  `project.summary.brief`, `source.retrieval.search`, `source.retrieval.brief`,
  `source.retrieval.request`, `source.retrieval.reindex`,
  `policy.action_grant.create`, `policy.action_grant.revoke`, `source.backfill.plan`,
  `source.backfill.manage`, `task.plan.propose`, `project.brief.propose`, `task.list`,
  `proposal.list`, `research.operation.list`, `memory.write`,
  `inquiry.thread.list`, `inquiry.problem.read`, `inquiry.work.record`, `inquiry.round.close`,
  `inquiry.iteration.record`, `inquiry.knowledge.promote`, `task.create`,
  `proposal.decide`, `task.report`, `task.handoff`, `task.status.set`, `task.delete`, `artifact.declare`,
  `task.complete`, `handoff.write`, `task.request_review`.
- **wired_via_proposal**: `lifecycle_status=wired_via_proposal` — enforced exclusively via the `proposal.apply`
  gate (`PolicyGateway.enforceProposalApply()`).
  Actions: `memory.create`, `memory.update`, `memory.archive`, `knowledge.create`,
  `knowledge.update`, `knowledge.archive`, `claim.create`, `claim.update`, `claim.archive`,
  `object_relation.create`, `object_relation.delete`, `object_profile.create`,
  `object_profile.update`, `object_profile.deprecate`, `object_profile.archive`,
  `claim_candidate_packet`, `retrieval_maintenance_packet`, `memory_maintenance_packet`,
  `retrieval_diagnostics_packet`, `relation_discovery_packet`, `skill.import`,
  `runtime_skill.binding_update`,
  `source.connection.activate`, `source.backfill.start`.
- **reserved**: `lifecycle_status=reserved` — registered for vocabulary completeness and fail-closed
  defence-in-depth. `PolicyGateway` always denies reserved actions.
  `current_enforcement_point="not_implemented"` is a human-readable marker.
  Actions: `context.use_personal_grant`, `artifact.export`, `proposal.approve`,
  `memory.read_private`, `memory.promote_shared`, `tool_binding.enable`,
  `evidence.export`, `deployment.propose`, `deployment.execute`.

**record_failure_mode** (`PolicyRecordFailureModeEnum` in `packages/protocol/src/policy.ts`): Each action definition carries a typed `record_failure_mode` field:
- `best_effort` (default) — if `PolicyDecisionRecord` persistence fails, log a warning and continue.
- `fail_closed` — preferred enforcement raises `PolicyAuditPersistError` if durable persistence fails; the sensitive action must not proceed.
  Actions with `fail_closed`: `authorization.request.create`, `run.spawn_child`, `runtime.use_credential`,
  `runtime_context_policy.change`, `work_context_setup.change`, `project_folder.write_patch`,
  `artifact.persist`, `proposal.apply`, `skill.import`,
  `runtime_skill.binding_update`,
  `input_resource.read`, `input_resource.search`, `conversation.history.read`,
  `project_folder.apply_patch`, `automation.create`, `automation.fire`, `automation.update`,
  `source.goal.manage`, `inquiry.thread.create`, `project.monitoring.configure`,
  `research.result.adopt`, `research.acquisition.start`,
  `research.acquisition.cancel`, `retrieval.search`, `retrieval.brief`, `memory.retrieval.search`,
  `memory.retrieval.brief`, `project.summary.search`, `project.summary.brief`,
  `source.retrieval.search`, `source.retrieval.brief`, `policy.action_grant.create`,
  `source.connection.activate`, `policy.action_grant.revoke`, `source.backfill.plan`,
  `source.backfill.start`, `source.backfill.manage`, `task.plan.propose`, `project.brief.propose`,
  `memory.write`, `inquiry.work.record`, `inquiry.round.close`, `inquiry.iteration.record`,
  `inquiry.knowledge.promote`, `task.create`, `proposal.decide`, `task.report`, `task.handoff`, `task.status.set`, `task.delete`,
  `artifact.declare`, `task.complete`, `handoff.write`, `task.request_review`.
  Dynamic escalation to `fail_closed` also occurs for:
  - `force_record=True` on the request.
  - `trigger_origin` `automation` or `autonomous` + `audit_required=True` on the action — **regardless of ALLOW/DENY/REQUIRE_APPROVAL**.
  - CRITICAL risk level + `audit_required=True` on the action — **regardless of ALLOW/DENY/REQUIRE_APPROVAL**.
  - `trigger_origin` `automation` or `autonomous` + non-ALLOW on non-audit-required actions.
  - CRITICAL risk level + non-ALLOW on non-audit-required actions.

Actions completely absent from the registry (`agent.delegate`)
fail closed via `unknown_policy_action` DENY if ever passed to `engineCheck` or
`enforce`.

### context vs metadata_json semantics

| Field | Where it belongs | Why |
|-------|-----------------|-----|
| `context` | Decision inputs consumed by `checkHardInvariants` and `engineCheck` | Keys are flattened into the guard context. Fields such as `agent_status`, `tool_name`, `trigger_origin`, `derived_from_personal_memory_grant`, `raw_private_memory_included`, `target_visibility`, `target_space_id` must appear here. |
| `metadata_json` | Sanitized audit-only metadata written to `PolicyDecisionRecord` | Never grants permission or satisfies approval. Forbidden sentinel fields in this audit bag may still trigger defensive hard-DENY behavior, such as `personal_context_block` or approval-proof flags. Dangerous fields are stripped by `sanitizePolicyMetadata()` (`policy/sanitizer.ts`). |
| `payload` | Proposal payload | Only `checkHardInvariants` inspects payload (approval-proof flag check for `proposal.apply`). Not a decision input for any other action. |

### WIRED_DIRECT action inventory

| Action | File | Gate |
|--------|------|------|
| `browser.page.interact` | `server/src/modules/runs/browserPageOperation.ts` | Manual Run and live launch grant, normal outward-write policy and fail-closed audit. Delivery requires an interactively enabled attachment for the instructor. Control lists and prepare outcomes pass the browser read release gate as match observations scoped to this Run, launch and attachment; they keep the outward-write gate. The instructing person's own ordinary tab reads (direct or inherited) do not block interaction; another source's or person's sensitive read, or this Run's matches on a replaced attachment, refuse with an explained 409. The extension verifies the document, origin and one-use target. |
| `runtime.execute` | `server/src/modules/runs/orchestrationService.ts` | Uses `enforce()` before credentials, Runtime Context Delivery, and adapter execution. Decision fields are in `context`; safe duplicates are in `metadata_json`. |
| `runtime.use_credential` | `server/src/modules/policy/credentialSpend.ts` (`authorizeCredentialSpend`), called by provider invocation, proxy lease minting (`runs/remoteProviderBinding.ts`) and the Run executor (`runs/orchestrationService.ts`) | Uses `enforce()` before any ModelProvider key is resolved or proxy lease minted. The spend names its basis: a person (`manual`); a Run, decided on its root, whose `automation`/`autonomous` root needs the firing Automation's active grant read live through `automation_runs`; or an unattended setup re-read at spend time. A bound CLI proxy lease that depends on an Automation grant locks a qualifying current grant for the verified root at each send admission, before selecting the key. Unattended spend with no authorization record is DENY, never approval. A CLI runtime fetches no secret here — its login is held by its copy on the execution host (ADR 0016), so this gate applies to the provider channel only. **fail_closed**. |
| `context.inject_memory` | execution-control preflight and `server/src/modules/runtimeContext/` | Memory acquisition is bounded by the immutable control snapshot and live same-Space/user authorization. |
| `context.render_for_runtime` | `server/src/modules/runtimeContext/` and `server/src/modules/runs/` | Accepted Delivery is authorized before adapter execution; cross-space drift fails closed. |
| `project_folder.write_patch` | `server/src/modules/projectFolders/` and proposal appliers | Uses `enforce()` before Project Folder file writes, including `code_patch` rollback. **fail_closed**. |
| `project_folder.apply_patch` | `server/src/modules/projectFolders/repository.ts` | Uses `enforce()` for explicit user Save to Folder after draft/version and Host SHA validation. Requires `actor_type=user`, `direct_user_write=true`, and `file_operation=write`; history restore is draft-only. There is no direct browser-content write or user-facing rollback route, and a missing route is not a policy path. It never creates or applies a Proposal. **fail_closed**. |
| `project_folder.read` | `server/src/modules/projectFolders/repository.ts` | Uses `enforce()` before Project Folder tree/file/status/diff reads. Uses actual `ProjectFolder.space_id` as `resource_space_id`. Normal project reads default allow; protected-Folder, external-root, protected/restricted, full diff, and secret-like path reads use `force_record=True`. PathPolicy still blocks traversal and secret-like paths before content is returned. Full diff is bounded and secret-like diff values are redacted; secret-like diff paths are denied. |
| `artifact.persist` | `server/src/modules/runs/materializationService.ts` | Uses `enforce()` before persistence. Blocked decisions are audited once and write no file or row. **fail_closed**. |
| `proposal.create` | `server/src/modules/proposals/` and target modules | Uses `enforce()` for user-created proposals. |
| `proposal.create` | `server/src/modules/projectFolders/codePatch.ts` | Uses `enforce()` with `force_record=True` for system-created code_patch proposals. |
| `proposal.apply` | `server/src/modules/proposals/applyService.ts` | Uses `enforceProposalApply()` on accept and `code_patch` rollback; unsupported types deny first. An owner-only private type (`OWNER_ONLY_PROPOSAL_TYPES`: `gmail_monitor_create`, `gmail_digest_create`, `gmail_private_read`, `gmail_private_check`) is decided by its `owner_user_id` alone (others: hidden 404); for that owner the gate's `proposal_apply_private_owner_allow` branch (audit `approved_private_owner`) replaces the role rank, only with an active membership and no explicit required approver role. Such a card is decided only by its owner acting directly (`isPersonActingDirectly` → `ownerCardDecision`); `assertOwnerCardDecision` refuses any other path (Agent `proposal.decide`, which also never lists one, an action-grant auto-accept, a bundle) with a hidden 404 before anything is written, and the monitor, digest and check appliers refuse without it. **fail_closed**. |
| `agent.config_update` | registered in `packages/protocol/src/policy.ts`; not called from `server/src/modules/agents/` | Owner `PATCH /api/v1/agents/:agentId` and `POST /api/v1/agents/:agentId/config` append an `AgentVersion` directly. There is no `agents/service.ts`. `agent_config_update` has a `PROPOSAL_TYPE_RISK` entry and is an evolution review-artifact-only type (`evolution/prompt.ts`), but no applier is registered, so accepting one is denied as an unsupported type. |
| `automation.create` | `server/src/modules/automations/service.ts` | **Uses server `enforce()`**. Runtime preflight and policy preflight simulation must pass before the Automation row is written. `membership_role`, `agent_id`, `trigger_type` in `context`. **fail_closed** — persistence failure blocks creation. |
| `automation.update` | `server/src/modules/automations/service.ts` | **Uses server `enforce()`**. `membership_role`, `agent_id` in `context`. **fail_closed**. |
| `automation.fire` | `server/src/modules/automations/service.ts` | **Uses server `enforce()`**. Runtime preflight and policy preflight simulation rerun. `membership_role`, `agent_id`, `trigger_origin="automation"` in `context`. Creates a queued Run, an `agent_run` job, and an AutomationRun record; scheduled fire advances the schedule in the same transaction as the Run/Job/AutomationRun writes. **fail_closed**. |
| `retrieval.search` / `retrieval.brief` | `server/src/modules/retrieval/tool/service.ts` | Uses `enforce()` before managed-run Knowledge search/brief execution. Domain must be enabled, an instructed-user viewer must exist, and audit is pointer-only. **fail_closed**. |
| `memory.retrieval.search` / `memory.retrieval.brief` | `server/src/modules/retrieval/tool/service.ts`, `server/src/modules/runs/managedRetrievalTools.ts` | Uses `enforce()` before explicitly opted-in managed-run Memory retrieval. Disabled-domain calls are denied/audited before returning a model-visible domain-not-enabled tool result. **fail_closed**. |
| `project.summary.search` / `project.summary.brief` | `server/src/modules/retrieval/tool/service.ts`, `server/src/modules/runs/managedRetrievalSendGuard.ts` | Uses `enforce()` before explicitly opted-in Project public-summary retrieval. Disabled-domain calls are denied and audited. Each server-side Provider fetch rechecks Space egress for its destination, the instructing person's account and Space/Project access, and the tool launch. Physical rerank and synthesis also pin the exact publication, compare candidate content and recheck indirect Source consent for that destination in the same transaction. The reply pins the returned page's release closure, then the tool launch, and rechecks each returned publication's exact version, text and lineage in one transaction; withdrawn objects and any answer synthesized from them are withheld. See [Managed Project summary tool sends](CONTEXT_AND_RETRIEVAL_LAYER.md#managed-project-summary-tool-sends). **fail_closed**. |
| `source.retrieval.request` / `source.retrieval.reindex` | `server/src/modules/sources/retrievalOperations.ts` | Human-only core commands behind the retained Source search/brief/reindex URLs. Request admission and its single-attempt Job intent are audited in the operation transaction; provider work runs in the Job. Reindex requires Space owner/admin. **fail_closed**. The Custom Source and recipe actions (`source.custom.*`, `source.recipe.activate`, `source.recipe.dry_run`) are now enforced by `sources/customSources/operations.ts` / `sources/sourceRecipeOperations.ts`, fail-closed. |
| `source.gmail.connection.manage` | `server/src/modules/sources/gmail/gmailOperations.ts` | Human-only core commands `source.gmail.connection.disconnect` / `source.gmail.connection.forget` for the caller's own private Gmail connection (owner + Space; anyone else gets the hidden 404). Disconnect deletes the `gmail_oauth` credential with the audit and receipt for every entry and sends nothing to Google (receipt `remote_revocation: "not_requested"` plus the manual Google Account revocation URL). No Agent tool, no approval mapping. **fail_closed**. |
| `source.gmail.selection.manage` | `server/src/modules/sources/gmail/gmailOperations.ts` | Human-only core command `source.gmail.selection.remove` for the caller's own legacy Gmail thread references in a Project (owner-private even in a shared Project; Project owners, Space admins and members get the hidden 404). `source.gmail.selection.add` was retired with the manual search (Gmail V2); existing rows stay. Ids only, no mail content. No Agent tool, no approval mapping. **fail_closed**. |
| `source.gmail.monitor.manage` | `server/src/modules/sources/gmail/gmailOperations.ts` | Human-only core commands `source.gmail.monitor.set_status` / `source.gmail.monitor.delete` for the caller's own Gmail monitor (person → owner + Space mutex → monitor row; anyone else, Project owners and Space admins included, gets the hidden 404). Resume restarts from now. No Agent tool, no approval mapping. **fail_closed**. |
| `source.gmail.mail.read` | `server/src/modules/sources/gmail/gmailAgentReadOperation.ts` | An on-demand Agent read or search of mail (ADR 0033 §6): operation-core query on ADR 0030's sensitive path as a Project-bound core tool (`core:gmail` pin and the owner's standing Project consent bound to the connection generation, `rulePluginDataConsent`, data-owner approver; core consent requests are listed and decided by the mailbox owner alone), in any ordinary conversation of a Project (private, Room, mainline) in the owner's own `manual` turn after their opt-in, on the conversation's own runtime (no isolation proof); the conversation must be in the consent's Project and every reader must read it (`audienceWithinProject`, else 409 `gmail_agent_read_audience_outside_project`; without a consent the conversation's Project is checked the same way, so no card is offered, and the request, card projection and approval recheck it via `gmailAgentReadConsentTarget`); release gate rechecks under lock and writes taint, `agent_data_read_logs` and the `agent_read` Gmail audit row before release. **fail_closed**. |
| `gmail_private_read` proposal (withdrawn hand-off) | `server/src/modules/sources/gmail/gmailPrivateReadHandoff.ts` | No Agent tool creates one; migration `0038_gmail_private_checks` closes any still pending (`superseded`). The applier hides it from anyone but its owner (404) and refuses the owner (409) without writing a consent, conversation or Run; the preview projection never offers one, and Proposal lists and details show it without Accept / Reject. A Run carrying such a card's binding is refused every Gmail read (`gmailPrivateReadBinding.ts`). **fail_closed**. |
| `gmail_private_check` proposal (withdrawn in-place check) | `server/src/modules/sources/gmail/gmailPrivateCheck.ts` | ADR 0033 §6 (*Withdrawn paths*). `source.gmail.private_check.request`/`.get` are removed; migration `0039_gmail_private_check_withdrawn` closes pending cards (`superseded`) and ends unfinished checks. The applier hides a card from anyone but its owner (404) and refuses the owner (409) without writing anything; the preview projection never offers one. A Run a check started is refused before dispatch and at launch (`gmail_private_check_withdrawn`). **fail_closed**. |
| `source.gmail.digest.propose` | `server/src/modules/sources/gmail/gmailDigestProposal.ts` | Drafts one owner-only confirmation for a digest in the mailbox owner's own turn of a Project conversation (private, Room or mainline; a Room only while every reader reads the Project). Acceptance rechecks owner, Project, conversation and its audience, and connection generation, and writes the scoped grant with the digest (or reactivates a digest paused for re-confirmation by migration 0040). **fail_closed**. |
| `source.gmail.digest.read` | `server/src/modules/sources/gmail/gmailDigestReadOperation.ts` | A delivery Run, on its delivery conversation's own runtime (an owner-only turn, or one scheduled Room turn), reads its pinned inbox window or the frozen monitor matches under the corresponding standing grant. Admission, the Run's claim, each send, model release and reply persistence recheck authority and the audience by one rule (`gmailDigestConversationAdmits`: Project readers, every active Room roster row and the Run's own audience, all inside the Project). The read is audited before release. **fail_closed**. |
| `source.gmail.digest.manage` | `server/src/modules/sources/gmail/gmailOperations.ts` | Human-only pause, resume, time edit or revoke for the owner's private digest. Pausing or ending invalidates its in-flight delivery. An application-update automation (ADR 0034) is never resumed here (409): a shared one paused by hand resumes through `source.gmail.application_updates.project_set_status`, any other on a new card. **fail_closed**. |
| `source.gmail.application_updates.propose` / `.manage` (`.list`, `.set_status`) | `server/src/modules/sources/gmail/gmailApplicationUpdates.ts` | ADR 0034. Drafting is the owner-only `gmail_digest_create` card of kind `application` (effects and the frozen Agent/model binding) under `source.gmail.digest.propose`; list and pause/end under `source.gmail.application_updates.manage`. Each executor admits only the requesting person's own `manual` turn in a conversation of the Project whose readers all read it (`ownerTurn`); `.list` returns per-message outcomes only where the owner alone reads, and other members' shared automations content-free; `.set_status` pauses or ends the person's own, and lets a Project editor pause a shared automation or resume one paused by hand under its live consent (`gmailProjectApplicationUpdates.ts`, ADR 0034 §8) — ending another's or resuming a private one is refused; drafting also needs Application management enabled, bound and writable for them. Acceptance (owner deciding directly) rechecks the Project, conversation, connection generation and writes or changes the automation with its `application_update` consent. Allowed after a mail read (`TAINTED_RUN_WRITES`): they widen nothing and publish nothing to others. **fail_closed**. |
| `source.gmail.application_updates.project_manage` (`.project_list`, `.project_set_status`) | `server/src/modules/sources/gmail/gmailProjectApplicationUpdates.ts` | ADR 0034 §8. Human API only. Lists a Project's shared automations (enabled from a Room or the mainline) whose consent is live for exactly that Project and mailbox (`applicationDigestConsentLive`) to any Project reader, content-free (no mailbox, counts, per-message outcomes or ledger); others get the hidden 404. A Project editor (`canWriteProject` with `lockAuthority`) pauses one, or resumes one paused by hand (`resumeApplicationDigestIn`: no pause reason, the same card, Agent, model and consent; rechecks the owner's write access, package binding, Agent and private execution conversation); viewers get `gmail_digest_project_edit_required`, an ended consent `gmail_digest_consent_ended`/`gmail_reauth_required`, a reason pause `gmail_digest_owner_card_required`. Private automations and other Projects' are the hidden 404. **fail_closed**. |
| `source.gmail.application_updates.flag` | `server/src/modules/sources/gmail/gmailApplicationUpdates.ts` | Only the automation's running delivery Run, for a message frozen for it and released to it; writes `review`, a fixed reason and at most five application ids. **fail_closed**. |
| `plugin.phd_application.mail_fact.apply` | `server/src/modules/plugins/operationRegistry.ts`, `server/src/modules/plugins/egress.ts` → `gmailApplicationFactAdmitted` | ADR 0034. The host refuses (hidden 404) everything but the owner's application-update automation Run: the running delivery of an active automation in the targeted Project, live consent and owner-only audience (`gmailDigestRunAdmits`), the frozen runtime and model and the current rule version, a frozen message released to the Run with exactly its receipt time, an effect the rule allows, and no sensitive read besides the owner's own mail of this Project (an inherited on-demand read only with its verified scope and live consent); the same gate lifts the outward refusal after the mail read for this one action. The package then decides replay, revision and ordering under the application row lock. The gate locks person and Run (`FOR SHARE`, the actor pin) → Gmail mutex → connection → digest and reads taint `FOR SHARE`, never upgrading. `plugin.phd_application.mail_fact.list` passes `gmailApplicationFactsAudienceAdmitted` in the same `authorize` and again in `releasePluginResult`: the owner directly, or an Agent only in a Run of the owner's private conversation of the Project, whose taint then records a `core:gmail_digest` sensitive read of the owner (outward writes refused). **fail_closed**. |
| `source.gmail.summary.share` | `server/src/modules/sources/gmail/gmailSummaryShare.ts` | A human posts their edited preview under their own identity to a conversation in the same Project. The preview resolves effective readers. Posting rechecks the reviewed audience, source owner and destination membership and records provenance with the command receipt and policy audit. **fail_closed**. |
| `source.gmail.monitor.propose` | `server/src/modules/sources/gmail/gmailMonitorProposal.ts` | Drafts a private `gmail_monitor_create` proposal (visibility `private`, owner = the instructing person, no Project on the row). The executor refuses unless the stored Run is the person's own `manual` turn (not delegated, continuation or unattended) and `runAudience` is that person alone (ADR 0030 decision 4). It reads no mail and returns no criteria. Only the owner's acceptance applies it (`registerGmailMonitorProposalApplier`); scenario check, replay lookup and insert share one transaction behind the owner's locks. **fail_closed**. |
| `memory.write` | `server/src/modules/systemActions/systemActionDispatcher.ts` | An Agent's own bounded write (ADR 0003 §2). In `ORIGIN_GATED_PROJECT_WRITES`: allowed from a person's turn, `require_approval` from an unattended origin — **except** a persona write on an `agent`-scope entry, the single exception ADR 0003 §5 and ADR 0017 §1–§2 name, whose origin test runs the other way round. The exemption is scoped to that one write, never to the action: `memoryPolicyContext` resolves it server-side from the input for a create and from the target row for a revision, and `ruleUnattendedProjectWrite` reads only that flag. What the exemption grants is passage past the *origin* boundary; `decidePersonaWrite` then applies ADR 0003 §5's table, so an unattended Run whose responsible person is not the Agent's owner leaves a proposal for the owner rather than applying. Reach changes become proposals in `memoryDirectWriteExecutors.ts`. **fail_closed**. |

### Non-PolicyGateway revalidation guards

These guards are policy-relevant but are not separate action-registry entries.
Runtime Context live-revalidates every canonical direct/retrieval source before
Delivery persistence; there is no manual context-artifact attachment guard.

#### Shared authorizers

One authorizer per kind of decision, so a new route inherits the rule instead of
restating it. None of these is an action-registry entry; each is the single
function every caller of its kind goes through. Listing them here is how a
reviewer finds every enforcement point: by finding the function's callers.

| Authorizer | Where | What it decides |
|---|---|---|
| `bodyWithheld` (`access/contentAccessTypes.ts`) | every body serializer | Whether a row's body is returned or withheld, from a computed `ContentAccessLevel`. Base rows carry no level, so a read path that forgets it cannot compile. |
| `assertAgentOwner` (`agents/agentAccess.ts`) | every Agent mutation | Who may change an Agent; an unowned system Agent belongs to the Space owner/admin. |
| `assertThreadReadable` (`inquiry/threadAccess.ts`) | every Thread path | Read, change, or publish on a Thread, with the purpose named at the call site. |
| `authorizeCredentialSpend` (`policy/credentialSpend.ts`) | every ModelProvider spend | See `runtime.use_credential` above. |
| `effectiveRunTrigger` (`systemActions/effectiveRunTrigger.ts`) | persona writes | A Run's origin **and** the person responsible for it, from one row. `authorizeCredentialSpend` uses the same resolver, which follows parent and continuation-cause links to the verified root. |
| `createOutboundGuard` / `fetchGuarded` (`@rainver/outbound-guard`, `sources/outboundUrlSafety.ts`) | every server-side fetch of a member-supplied URL | Which addresses may be dialled, pinned against DNS rebinding, with the redirect, credential and body rules. ModelProvider calls are deliberately outside it (D2). |
| `contentReadSql` + `runReadSql` / `proposalReadSql` / `artifactReadSql` / `runInheritedReadSql` (`access/contentAccessSql.ts`) | the cross-domain readers: tasks, projectWork, agentGroups, sources, plans, frontendSupport | The read predicate for its data class. Lives in `access/` rather than a product module so those domains can import it without coupling (B33). Not every reader: the canonical `runs`, `proposals`, `artifacts` and `projects` repositories still compose the same pair by hand beside their own predicates, which `contentAccessSql.ts` records at its own definition. A term added here does not reach them. |
| `assertWritableSpaceObject` (`knowledge/knowledgeWriteAccess.ts`) | every note and Knowledge-source mutation | Who may change a shared object: anything but `space_shared` belongs to its owner, and a Project-bound object also needs Project write. |
| `helperProcessEnv` (`packages/host-daemon/src/providerBinding.ts`) | every daemon helper that runs a vendor runtime | What a spawned helper inherits: the machine's environment minus that runtime's vendor credentials. |
| `csrfOriginAllowed` / `stateChangingReadAllowed` (`gateway/csrfOrigin.ts`) | every cookie-authenticated write, and the seven GETs whose effects reach past their response | Whether another site caused this request. The two are deliberately not the same rule: the write check refuses an explicit cross-site `Sec-Fetch-Site` or a foreign `Origin` and otherwise allows, leaving the rest to `SameSite=Lax`; the read check **fails closed**, because a top-level cross-site navigation carries no `Origin` at all. |

### WIRED_VIA_PROPOSAL action inventory

These actions are enforced exclusively via the `proposal.apply` gate (`PolicyGateway.enforceProposalApply()`).
There are no standalone production enforcement call sites for these actions.

The `record_failure_mode` field on WIRED_VIA_PROPOSAL actions is **declarative intent only** — it documents
the expected audit posture of the action but does not drive direct enforcement. The `proposal.apply` gate
is the actual fail_closed audit and approval boundary for all of these actions.

| Action | Protected via | Notes |
|--------|--------------|-------|
| `memory.create` | `proposal.apply` gate | The proposal route. No direct PolicyGateway call site. |
| `memory.update` | `proposal.apply` gate | Memory updates require proposal approval. No direct PolicyGateway call site. |
| `memory.archive` | `proposal.apply` gate | Memory archive requires proposal approval. No direct PolicyGateway call site. |
| `knowledge.create` | `proposal.apply` gate | `knowledge_create` creates active KnowledgeItem rows only after proposal acceptance. No direct PolicyGateway call site. |
| `knowledge.update` | `proposal.apply` gate | `knowledge_update` creates a new KnowledgeItem version and marks the previous row superseded. No direct PolicyGateway call site. |
| `knowledge.archive` | `proposal.apply` gate | `knowledge_archive` archives an item. No direct PolicyGateway call site. |
| `claim.create` | `proposal.apply` gate | `claim_create` creates a global Claim atom. No direct PolicyGateway call site. |
| `claim.update` | `proposal.apply` gate | `claim_update` updates a global Claim atom. No direct PolicyGateway call site. |
| `claim.archive` | `proposal.apply` gate | `claim_archive` archives a global Claim atom. No direct PolicyGateway call site. |
| `object_relation.create` | `proposal.apply` gate | `object_relation_create` creates an FK-backed ObjectRelation. No direct PolicyGateway call site. |
| `object_relation.delete` | `proposal.apply` gate | `object_relation_delete` archives an ObjectRelation. No direct PolicyGateway call site. |
| `memory_maintenance_packet` | `proposal.apply` gate | Private packets remain creator-only. Explicit `visibility = space_shared` + `review_scope = space_ops` packets are reviewable only when the `retrieval.space.settings` `context_ops_review_mode` field permits the reviewer role. No canonical Memory writes and no direct PolicyGateway call site. |
| `retrieval_maintenance_packet` | `proposal.apply` gate | Private packets remain creator-only. Explicit `visibility = space_shared` + `review_scope = space_ops` packets are reviewable only when the `retrieval.space.settings` `context_ops_review_mode` field permits the reviewer role. May create child ObjectRelation proposals for supported findings. No direct PolicyGateway call site. |
| `retrieval_diagnostics_packet` | `proposal.apply` gate | Private packets remain creator-only. Explicit `visibility = space_shared` + `review_scope = space_ops` packets are reviewable only when the `retrieval.space.settings` `context_ops_review_mode` field permits the reviewer role. No canonical Knowledge or Memory writes and no direct PolicyGateway call site. |

### Token usage disclosure guard

The `usage` module resolves event ownership before normalization. User calls and
CLI imports require an active same-Space owner; Run/Agent calls snapshot the
registered source resource's owner, scope, visibility, disclosure level, and
active grants for both `selected_users` and `space_shared` sources. The repository embeds the canonical `token_usage_event` content
predicate in every dashboard query before aggregation. Detailed events and
subject/session/dimension drilldowns additionally require effective `full`
access. Instance-admin operations use a separate aggregate-only query and never
reuse the user detail read model.

### Knowledge policy and proposal boundary

Knowledge durable writes are implemented through `ProposalApplyService` and
protected by `proposal.apply`. The action registry marks `knowledge.create`,
`knowledge.update`, and `knowledge.archive` as `WIRED_VIA_PROPOSAL`. The same proposal-gated
boundary protects Claim/ObjectRelation writes through `claim.create`,
`claim.update`, `claim.archive`, `object_relation.create`, and
`object_relation.delete`.

The `proposal.apply` gate's supported set is the live applier registry
(`PgProposalApplyService.supportedProposalTypes()`), which registers
`knowledge_create`, `knowledge_update`, `knowledge_archive`, plus `claim_create`,
`claim_update`, `claim_archive`, `object_relation_create`, and
`object_relation_delete`. Unsupported proposal types still deny at the
`proposal.apply` gate with `unsupported_proposal_type`.

Knowledge read endpoints use canonical content access: `space_shared` is
member-readable after scope checks, `private` has owner base access, and
ordinary `selected_users` readers require an active explicit grant. Eligible
Space oversight is the sole additional read path. Proposal creation and apply
retain their separate mutation/ownership checks; oversight alone grants no
durable-write authority.
Relation reads omit rows unless both endpoints are visible to the viewer.
`ProposalApplyService` also performs domain-specific Knowledge authorization
after `proposal.apply` allows acceptance, so malformed proposals cannot mutate
or relate Knowledge the actor cannot read.

Knowledge source monitoring is not complete. The apply service has an explicit
Knowledge branch in source monitoring to document the boundary. There is no
evaluator for external or untrusted Activity/Artifact-derived Knowledge.

Knowledge must not automatically enter Memory or Runtime Context. A Knowledge
write does not create Memory.

The automation policy preflight calls `computeDecision` directly (non-mutating
simulation only — no `PolicyDecisionRecord`). It is absent from the wired
action inventories because it is not enforcement and must not emit
`PolicyDecisionRecord`.
**Real enforcement runs exclusively in `RunOrchestrationService`.**

Automation supports manual and schedule-triggered fire. Policy preflight is not
enforcement: it does not call `PolicyGateway.enforce()`, decrypt credentials, or
mutate Run, Automation, MemoryEntry, Proposal, Policy, Credential, or Artifact
rows.
The selected `AgentRuntimeProfile` is the only source of a Run's ModelProvider,
so there is nothing for a runtime-requirements registry to decide. A
`model_provider` Profile names an enabled Provider granted to the Space **and** an
explicit model — `runtimeProfileAdmission.ts` answers either half alone with
422 — while a `runtime_native` Profile stores no binding at all and relies on
the login its runtime copy holds on its execution Host. No runtime adapter,
AgentVersion, or Space default supplies a provider a Profile did not name: the
Space runtime default is a provisioning template for Profiles that do not exist
yet, and dispatch never reads it. Automation policy preflight reads exactly one
field for this, `agent_runtime_profiles.model_provider_id` of the Agent's
enabled default Profile (`AutomationsService.runPreflight` in
`server/src/modules/automations/service.ts`), and simulates
`runtime.use_credential` only when that field is set.

## Policy table wiring summary

| Domain | Runtime wired | Tracing |
|--------|---------------|---------|
| `runtime.execute` | `server/src/modules/runs/orchestrationService.ts` PolicyGateway (decision fields in `context`; audit duplicates in `metadata_json`) | PolicyDecisionRecord |
| `runtime.use_credential` | `authorizeCredentialSpend` for every ModelProvider spend (root Run origin, live Automation grant, or re-read setup in `context`) | PolicyDecisionRecord on every decision |
| `context.inject_memory` | context/runs PolicyGateway (`trigger_origin` in `context`) | PolicyDecisionRecord on DENY |
| `context.render_for_runtime` | runs PolicyGateway (`has_context_taint` in `context`) | PolicyDecisionRecord on DENY |
| `project_folder.read` | projectFolders PolicyGateway (`read_kind`, `relative_path`, Folder posture in `context`) | PolicyDecisionRecord on DENY/REQUIRE_APPROVAL and forced audit for protected-Folder/external-root/restricted/full-diff/secret-like reads |
| `artifact.persist` | run materialization PolicyGateway (`artifact_type`, `visibility`, project_folder/project IDs, storage shape in `context`) | PolicyDecisionRecord (audit_required=True) |
| `proposal.create` | proposals + target modules (`target_visibility`, `target_scope` in `context` for memory proposals) | PolicyDecisionRecord (force_record=True for code_patch) |
| `proposal.apply` | proposal apply service PolicyGateway | PolicyDecisionRecord (audit_required=True). Unsupported proposal types deny at gate (`audit_code="unsupported_proposal_type"`) before any role check. Role matrix: owner=all, admin=low/medium/high, reviewer=low/medium. |
| `knowledge.*` | proposals + knowledge proposal appliers via `proposal.apply` | No direct write gate. Accepted `knowledge_*` proposals create/version/archive KnowledgeItem or create/archive ObjectRelation rows. |
| `agent.config_update` | Registry entry only. Agent config routes do not call it | No proposal and no PolicyDecisionRecord on the owner write |
| `automation.create` | `server/src/modules/automations/service.ts` PolicyGateway | PolicyDecisionRecord (audit_required=True, fail_closed). `membership_role` in context; requires admin/owner. Runtime preflight + policy preflight snapshots are stored in `preflight_snapshot_json`. |
| `automation.update` | `server/src/modules/automations/service.ts` PolicyGateway | PolicyDecisionRecord (audit_required=True, fail_closed). `membership_role` in context; requires admin/owner. |
| `automation.fire` | `server/src/modules/automations/service.ts` PolicyGateway | PolicyDecisionRecord (audit_required=True, fail_closed). `membership_role`, `trigger_origin="automation"` in context. Runtime preflight + policy preflight snapshots are stored in `AutomationRun.preflight_snapshot_json`. |

No server path loads `policies` while making a decision, so a malformed effect on a stored row is not a deny input.

---

## Space isolation

**Status:** ✅ Enforced at data layer — `server/test/baselineSchema.test.ts` and
`server/test/leafDomainRepositoryBehavior.test.ts`

---

## Targeted publication / anonymous visibility

**Status:** Targeted publication active; anonymous/global publication unsupported.

- Publication is separate from visibility and has no anonymous or global catalog.

---

## PersonalMemoryGrant

**Status:** Active.

### Tables and entities

- `personal_memory_grants` — grant records (granting user, target run scope, status).
- `personal_memory_grant_events` — audit trail for grant lifecycle events (denied egress, revoke, etc.).
- `proposal_approvals` — first-class metadata-only approval rows (`egress_granting_user` type).

### Grant API (`server/src/modules/personalMemoryGrants/`)

- Preview, create, list, revoke, and audit endpoints are active.
- Cross-space memory reads covered by `hard_invariant_cross_space_memory` stay denied unless the grant flag is set. The grant is that exception. It is not a `policies` domain.

### Resolver and ephemeral context (`server/src/modules/personalMemoryGrants/`)

- Grant lifecycle enforced via atomic conditional UPDATE (`active → consuming`).
- Personal-grant content is acquired ephemerally through Runtime Context and never becomes canonical Memory or a normal trace body.
- Safe Invocation Snapshot source refs store only attribution metadata; raw Memory and generated summaries are not stored.
- `Run.context_taint_json` stores only safe attribution metadata: narrowest
  visibility, contributing owner IDs, non-instructing owner IDs, and personal
  memory grant IDs. It does not store memory content or summaries.

### Egress status

Run materialization consumes the durable context taint summary. Cross-owner
outputs default to selected-user access, and direct Artifact widening is
blocked. Space-wide publication is routed through `egress_review`; its applier
re-loads the target taint and requires database-backed, unrevoked
`egress_granting_user` approvals from every contributing owner. Payload flags
are declarations, never proof of approval.

Goal collection uses `source.goal.manage` for its own resource. Each bound source
still passes `source.connection.manage` with its real Source identity at domain
write/admission time, in addition to full content and owner/Project ACLs.


`inquiry.work.record` / `inquiry.round.close` use the Dispatcher and the
Project-internal-write origin gate. Their Inquiry command rechecks Project
writer/full Thread content permissions, versions and idempotency; close-out
also has Updates and compensating undo. See
[INQUIRY_PROBLEM_ENGINE](INQUIRY_PROBLEM_ENGINE.md). No Research execution or
Task-status authority is granted by these work classifications.

`inquiry.problem.read` is a separately granted, read-only Inquiry Thread action.
It requires full Thread content and returns bounded Step/close-out pages; it
does not inherit a grant merely from `inquiry.thread.list`. Compact Thread
listing retains summary-access roots but withholds their problem body.

Research result reads/adoption use separate explicit Run grants and policies
`research.result.read` / `research.result.adopt`; adoption retains the
Project-internal-write origin gate. Both revalidate the bound Thread, Run,
Source and Artifact access. Agent output additionally passes canonical Source
egress for the granted Run destination. These grants do not authorize new acquisition,
Source retention, spend, or Knowledge publication. See
[Research calls](PROJECT_RESEARCH_CALLS.md).

### Opt-in operation execution

`systemActions/operations/executor.ts` uses the existing enforcement service,
with a host-injected audit transaction for commands; this is not a second policy
engine. The enabled `system.actions.list` query checks current active Space
membership before returning enabled public-operation metadata. Legacy actions
receive no generic authority merely from public_api metadata. Run admission
also rechecks the stored grant and verified responsible person; the legacy
Run-bound dispatcher and invalid material-submission behavior remain intact.

Successful command policy audit joins business/output/request persistence.
Read-decision audit is separate from the constrained canonical content-access
port, which fixes the authenticated viewer and retains B11's cross-person rule.
Blocked/failed business work never commits merely to retain audit. No production
approval mapping is enabled; existing applier and side-writer coverage must pass
before mapping reach is widened. Try-lock contention is a retryable409, not a
policy denial or Proposal rejection. Current fixture tests cover the integration;
production operation/pilot and crash/cutover acceptance remain later-stage gates.


Workspace version 1: `workspace.change.complete`, `workspace.integration.retry` and
`workspace.change.abandon` are dedicated Project-scoped policy actions, enforced through Operation Core with a mandatory durable audit
and current Run grant/Project writer/Host owner checks. It participates in the
existing origin-gated Project writes; marking completion does not itself grant
permission to publish, skip verification, or choose a different target ref.
`workspace.retention.update` is a Project-scoped policy action with the
same origin-visibility, Host-owner and Project-writer checks; it cannot release
unmerged work. Agents may call only its `recover` and `retry` actions;
`reclaim_now`, `hold`, `release_hold` and `acknowledge_missing` are person-only
(see [project-files.md](../modules/project-files.md#recovery-of-retained-lifecycle-obligations)).
`workspace.change.list` (low risk, Agent and person) reads with Project read and
the overview's Host/Run-body visibility, other conversations as metadata only.
`workspace.branch.align` (high risk, person-only, ungranted to Agents) requires
Project write and personal Host ownership, rechecked by its Job; it never pushes.

Human Note history/trash core commands now enforce note.edit (wired_direct,
low risk, audited fail_closed). This instruments the pre-existing canonical
manual write capability; registration is user-only and ungrantable. It does
not authorize Note promotion, Memory, Agent mutation or purge. The protocol registry fixture adds
only this policy, reaching 126 entries together with the three dedicated workspace policies.

`note.edit` also covers Note draft/edit, collection and reorder operations through
`noteObjectOperations`. The policy registry declares `note` as its default
resource and `project` for the Agent adapter. Granted Agent working edits are
limited to the current Project. Existing Note writer and Project access checks
remain authoritative. Human Note linking has its own policy and access checks.

P5-5 passage/evidence migration on1d156dfd adds transactional core enforcement at
knowledge/knowledgeObjectOperations.ts: pending Note promotion uses proposal.create,
while evidence Source create and update/archive use source.item_create and
source.item_update respectively. Core force-records and requires the audit decision
in the same transaction despite those registry actions' legacy best-effort modes.
This is submission/ordinary evidence authority, not accepted Knowledge authority:
knowledge.create/proposal.apply and canonical approver permissions remain unchanged.
No operation approval mapping or Agent surface is enabled by these four commands.

P5-5 curated evidence/Candidate core registration lives in
knowledgePromotion/reviewOperations.ts. Core records one mandatory transactional
policy decision per invocation: source.item_update for citation mutations,
proposal.create for Candidate decisions and inquiry.knowledge.promote for other
ordinary Candidate/review commands. The decision field distinguishes promote
(proposal submission) from dismiss/defer (Candidate-only state); none accepts a
Knowledge proposal. Existing canonical ProposalApplyService and accepted domain
appliers retain their roles/provenance checks. Full citation reads record B11
endpoint audits; mandatory storage failure withholds quotes. No policy default,
approval mapping is changed.

Candidate extraction core enforcement: knowledgePromotion/extractionOperation.ts
uses existing inquiry.knowledge.promote with mandatory transactional audit for the
queued intent. B11 source-body reads, Run, required agent_run Job and request receipt
share the transaction. Purpose-bound extractionDispatch checks existing live
Project/user/Agent/source authority at orchestration's existing pre-dispatch seams.
Publication rechecks authority before new Candidate rows and records its required
Run-event receipt atomically; it never changes the original Run's paid execution
or terminal output. No Source activation/consent/egress policy default or proposal
approval/Agent authority is broadened by this migration.

Project total-package Research workspace increment: `research.workspace.update`
(policy.ts) is checked once per command/replay by OperationExecutor, with required
transactional audit and current Project/content checks in workspaceOperations.ts.
It covers the fourteen user-only workspace entries (including intake drafts,
stage records, initial-limit, assessment confirmation and standing retry/dismiss), not other Research pipeline or
Agent calls. No production approval mapping or Agent permission is added.

Project package closure: `research.workspace.update` additionally covers the
human Research controls in controlOperations.ts (checkpoint, operation repair,
standing advice action, integrity, refine admission and Corpus rebuild). Commands
that kept a legacy Source gate reuse it as their single core decision:
`source.connection.manage` (intake start, incremental trigger, question resolve,
monitoring/Project Source setup), `source.backfill.plan` (history extension),
`source.backfill.manage` (item limit/rescan), `project.source.bind` (binding
proposal), `project.monitoring.configure` (monitoring proposal/reconcile/run and
private feedback), `research.result.adopt` and `research.acquisition.start`
(human adoption/start). Built-in rules are not action-configurable, so for a
person this matches the former multi-gate outcome. New human-only actions
`project.summary.feedback` and `project.summary.brief.request` (low risk, allow,
fail-closed audit) cover private summary feedback and the queued Context Brief.
None is grantable to Agents and no approval mapping is enabled.

Agent/Room block: human-only actions `agent.definition.manage`, `agent.run.start`,
`agent.conversation.write`, `room.roster.manage`, `room.conversation.write`,
`agent_group.manage`, `run.control` and `session.write` (fail-closed audit, allow)
are the single core decision for their families; `session.reflect` records under
`proposal.create`. The old routes made no policy call, so this adds one audited
decision without changing who may act (the owning standing checks remain). The
Agent tools `research.start_acquisition` / `research.adopt_result` keep
`research.acquisition.start` / `research.result.adopt` as their one core
decision (unattended origins stay fail-closed: no approval mapping). None is
grantable to Agents.

The Project parallel migration adds human-only `inquiry.workspace.update`,
`experiment.command`, `project.folder.command` and `project.management.write`
registrations. Each uses one mandatory core transactional policy decision;
the owning admission retains Thread/content, Project role, owner/member,
version review, Host and referenced-resource checks. Personal Inquiry focus and
Project attention retain their reader-only private-state semantics. These
registrations are not grantable Agent tools and enable no production approval
mapping. Five existing Inquiry Agent IDs separately migrate under their original
inquiry.work.record / inquiry.round.close / inquiry.iteration.record policies,
immutable grants and effective origin; legacy callbacks are retired. Direct
Dispatcher and CLI both use the operation adapter, recording one core policy
decision. Unattended calls remain failclosed without a production mapping.
Other legacy Agent actions retain their explicitly pending status.

Monitoring details and pause/resume use the existing
`project.monitoring.configure` policy through monitoring/operations.ts. The
core owns their CAS, lower-limit validation, version/scheduler writes, receipt
and mandatory audit transaction. A successful old-key replay returns its
original metadata without reapplying a later superseded edit or pause. Source
setup, monitoring proposals, run/reconciliation and private feedback remain
separate pending migration entries.

The continuation adds two user-only Corpus commands under fail-closed-audit
`project.corpus.update` and the composite binding history proposal under the
existing `source.backfill.plan`. The latter retains its money gate and creates
the existing pending owner Proposal; approval is not granted by command
submission. Neither action is Agent-grantable. Project update/archive reuse the
core host's exact Run terminal owner; replay does not retire work created after
reactivation. Summary publication/revocation retain owner/version authority and
commit the retrieval projection with the domain result; publication also stores
its required embedding Job atomically.

Folder IO commands store private frozen intents and required Jobs under the
existing Folder authority. Draft save retains `project_folder.apply_patch` and
its direct-user context; create/scan/restore and closing a failed save use
`project.folder.command`. The close command validates the original requester,
the terminal Job and the Folder write gate before releasing the save's scope.
Workers recheck live actor, Project, Folder, Location/Host and policy before IO
and before the final short transaction. No filesystem/Host effect occurs in the
core transaction. Unknown effects and independent file changes cannot be
retried as a fresh same-scope write. Ask AI and Notebook similarly commit private
Run/Job admission and recheck frozen Source/Note audience before dispatch and
publication. None of these changes enables a production approval mapping.

Human Note navigation policy: `note.link.create` is wired_direct, low-risk/
default allow, enforced by the core operations `knowledge.note.link.create/
delete` and `knowledge.note.jot` (`knowledge/noteLinkOperations.ts`) with the
executor's mandatory fail-closed audit. Canonical repository Note/Project write
and endpoint read checks remain in force. No Agent tool or canonical graph
authority is implied. `evidence.create/update/link` are enforced the same way by
`source.evidence.*` (`sources/sourceObjectOperations.ts`), now fail-closed; the
former route gate allowed on audit error.

Reading preference policy: `reading.preference.write` is human-only,
low-risk/default allow, enforced in `informationDigest/readingOperations.ts`.
The canonical owner rechecks and holds active account, Space membership and
Project reader authority through commit; its private opt-in, mandatory policy
audit and operation receipt share one transaction. Replays retain current
read-authority checks. No generation, Source grant, spending or proposal is
created by this command.

Reading item state policy: `reading.item_state.write` protects the three
human-only commands for exact-item favorite, Project state and personal state.
Formal retained adapters and typed clients require a key. Canonical Source and
Reading membership checks run under the discovered dependency locks through
commit, including replay; private state, required audit and receipt share the
core transaction. Immutable topic-change acknowledgments retain their independent
state and collecting-Source gate. No Agent capability, generation, Job or spend
is introduced by these three commands.

Reading Job commands (`reading.composition.retry`, `reading.deep_read.start`,
`reading.deep_read.cancel`, `reading.annotation.retry`) are human-only keyed
core registrations with fail-closed audit. Canonical owners hold current Source
and reference closure through commit; workers retain claim/Delivery/result gates,
and deep cancellation retains owner-only stopping after input withdrawal.

Interest Profile policy: `interest.profile.write` protects all eight owner-only,
human API commands with required keys and fail-closed transactional audit.
Explicit settings/topic/candidate writes join the canonical profile transaction;
Source-backed starter/history effects pin and recheck the complete current
Reading/release authority closure, including cached-result replay. Mandatory
history annotation Job intents commit with state and receipt. No Agent activation,
subscription activation, Memory write or approval mapping is granted. See
[the owner guide](../modules/information-digest.md#interest-profile-operation-boundary).

Serendipity feedback: `digest.serendipity.feedback` is a keyed owner-private
core command. The existing owner serializes item/domain state and commits
feedback, bounded pending-recommendation updates, mandatory audit and receipt
in one transaction. Source/recommendation roots are discovered and pinned
before effects; replay checks active person/membership and personal digest
ownership, without releasing Source content. B54 forbids interest-fact writes;
no Memory, provider or Job capability is added.

Daily capture report: `daily_capture.run` admits its private queued ProviderTask
Run and single-attempt Job through the core with required key/audit/receipt.
The scheduler uses that same admission owner. `dailyReports/authority.ts` pins
and rechecks frozen capture/settings versions and the complete Source release
closure, with current consent/derived-write and actual-provider egress gates.
The handler checks its stored intent, worker/attempt and canonical Delivery
references before sends and transactional result/audit/Run/Job settlement.
Unknown starts do not retry. Generic Job views withhold report content; B10
remains proposal-only. See [Activity](../modules/activity.md#daily-capture-reports).
