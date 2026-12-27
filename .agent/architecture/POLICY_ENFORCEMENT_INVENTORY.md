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
- **`enforce(req)`** — returns `blocked` for DENY or REQUIRE_APPROVAL and
  attempts an audit write when required for ALLOW. Runtime execution, Project
  Folder reads and patches, artifacts, proposal creation and Automation management use
  this path. The [Agent edit routes](../../server/src/modules/agents/routes.ts) dispatch
  `agent.update` and `agent.config.update`. Both [map to `agent.definition.manage`](../../packages/protocol/src/systemActions.ts).
  [Registration](../../server/src/modules/systemActions/operations/registrationSteps.ts)
  sets `force_record: true` and the [operation executor](../../server/src/modules/systemActions/operations/executor.ts)
  calls `enforce()` in the command transaction. The legacy `agent.config_update`
  policy entry has no business caller.
- **`enforceProposalApply(...)`** — proposal application path. Used by `PgProposalApplyService`.

Business code must never use `computeDecision`, `engineCheck` or
`checkHardInvariants` directly to authorize or perform a sensitive action.

### System actions and agent tools

`SYSTEM_ACTION_REGISTRY` maps each invokable application capability to a
canonical `PolicyActionId`; see [SYSTEM_ACTIONS.md](SYSTEM_ACTIONS.md).
`SystemActionGateway` (`server/src/modules/systemActions/gateway.ts`) rejects
unknown actions, disallowed actors, visibility surfaces, schemas, and a missing
idempotency key, then asks the policy enforcer. There is no second
agent-tool gateway. A Run is offered an action only when `buildRunToolGrants`
put it in the permission snapshot.

Managed retrieval actions continue through their retrieval policy adapter;
[`agent.delegate`](../modules/policy.md#room-system-actions-and-policy-actions) uses
`run.spawn_child`. The Room dispatcher uses `runtime.execute` via
`declared_resource` with `force_record: true` for `agent.wait_for_results`,
`agent.list_runs`, `agent.cancel_run` and `agent.message_run`. Generic managed source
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

**Read-only policy checks.** The [current direct callers of `computeDecision()`](../../docs/POLICY_AND_PRIVACY_BOUNDARIES.md#4-enforcement-enforce--enforceproposalapply)
outside the policy package are [Automation preflight](../../docs/POLICY_AND_PRIVACY_BOUNDARIES.md#automation-policy-preflight)
and [Deep Reading cancellation eligibility](../../server/src/modules/sources/deepReading/routes.ts).
Neither simulation executes the action or writes a `PolicyDecisionRecord`.
The GET uses the [cancellation registration](../../server/src/modules/sources/deepReading/operations.ts)
to resolve the target. The POST goes through the [executor](../../server/src/modules/systemActions/operations/executor.ts)
for domain authorization, policy enforcement and mandatory command audit.

**Hard invariant guard** (`checkHardInvariants` in `server/src/modules/policy/decisionCore.ts`) runs before `engineCheck` and enforces non-overridable security/privacy invariants.

**PolicyDecisionRecord** is the append-only audit table for sensitive decisions.
See [audit attempts and transaction outcomes](#policy-decision-tracing-and-durable-records).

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
when their audit cannot be written. A sensitive read the Run made or inherited
is not an input to any other action's decision
([ADR 0030](../decisions/0030-plugin-agent-data-access.md) decision 7).

**Policy denial and missing permission are answered differently.** A caller
that failed identity, visibility, grant or write-authority checks gets the
uniform hidden 404. Once `authorize` has proven that the caller may read and
write the target, a policy denial is `operation_policy_denied` (403, not
retryable) with the fixed `metadata.code = policy_denied` and the deciding
`policy_rule_id`, and never the target's content
(`systemActions/operations/errors.ts`, `policyDenied`). Rules whose existence is
itself private stay hidden: `space_boundary`,
`hard_invariant_cross_space_memory`, `plugin_data_scenario_refused` and
`unknown_action_deny`.

Space membership role checks remain separate from persisted Policy rows.
Canonical roles (ascending authority): `guest < member < reviewer < admin <
owner`. General owner/admin role helpers live in
`server/src/modules/access/roles.ts`; proposal approval resolution remains in
`server/src/modules/policy/decisionCore.ts`. Approval matrix: owner=all risk
levels, admin=low/medium/high, reviewer=low/medium, member/guest=none.

---

## Policy decision tracing and durable records

The policy service returns structured results without logging each decision
through the server JSON logger. See [Policy Decision Tracing](../../docs/POLICY_AND_PRIVACY_BOUNDARIES.md#policy-decision-tracing)
for independent logging, Run events and Automation snapshots.

For DENY and REQUIRE_APPROVAL, [`enforce()`](../../server/src/modules/policy/service.ts)
attempts one [audit write](../../server/src/modules/policy/auditWriter.ts) per call.
It returns `blocked` even if the write fails. DENY stops the operation.
REQUIRE_APPROVAL blocks direct execution, but with a decision record ID and
a matching approval mapping the [executor](../../server/src/modules/systemActions/operations/executor.ts)
can submit a pending proposal for review.

At acceptance, [`enforceProposalApply()`](../modules/policy.md#proposalapply-gate-wired)
attempts an audit write for every decision. A failed write leaves a refusal
in force and turns an ALLOW into `error` (`policy_audit_persist_failed`).

A returned record ID can refer to an insert that later rolls back. Never
commit business changes just to retain an audit row. [Transaction recovery](../modules/policy.md#audit-transactions-and-recovery)
is best effort and can produce duplicates when no ID was returned.

Only committed inserts yield durable policy records. See [PolicyDecisionRecord](../../docs/POLICY_AND_PRIVACY_BOUNDARIES.md#6-policydecisionrecord)
for the policy service's ALLOW rules and metadata mappings. Direct calls to
`writePolicyAudit()` outside the module and direct SQL inserts can also create
records without the service's metadata sanitizer. Even where applied,
key redaction and size limits cannot guarantee safe values. Callers must
keep raw content and credentials out of audit metadata.

Persisted `policies` rows are not an enforcement input, and nothing writes
them: the generic `policy_change` proposal type was closed rather than left to
record rows no decision reads. The names `memory.private_placement`, `run.user_private_scope`, and
`memory.cross_space_read` are not policy domains in `server/src`.

What the code does instead:

- Private memory requires `owner_user_id`. It is valid in any Space, matching
  `docs/SPACE_MODEL.md`. The apply path rejects a private row with no owner
  (`memory/memoryApplyRepository.ts`). There is no personal-Space placement check.
- For `context.inject_memory` and `context.render_for_runtime`,
  [`hard_invariant_cross_space_memory`](../modules/policy.md#cross-space-memory-reads)
  denies when both Space IDs are truthy and differ. `has_personal_memory_grant === true` skips
  only that invariant. `ruleSpaceBoundary` still denies the mismatch.
  The gateway rejects `context.use_personal_grant` as `reserved` first.
- Targeted publication copies an immutable snapshot. It is not a cross-space memory read.
- [PersonalMemoryGrant summaries](../../docs/POLICY_AND_PRIVACY_BOUNDARIES.md#run-context-isolation)
  use a separate [Run-scoped grant](../../docs/PERSONAL_MEMORY_GRANT.md).

Context packages do not carry a `retrieval_trace_json` column.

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

Sensitive actions require the [policy service](#canonical-policy-query).
The [read-only checks](#system-actions-and-agent-tools) confer no authority
to execute them.

**The action registry is not full RBAC/ABAC.** It is a lightweight code-owned
permission manifest that routes risk and enables unknown-action fail-closed behaviour.

**Registry and lifecycle.** [`loadActionRegistry(config)`](../../server/src/modules/policy/actionRegistry.ts)
combines the cached [core definitions](../../packages/protocol/src/policy.ts)
with [plugin operation and Job policies](../../server/src/modules/plugins/operationRegistry.ts)
registered for that server configuration. Without a configuration or plugin
contributions, only core definitions apply. The [gateway](../../server/src/modules/policy/gateway.ts)
uses `lifecycle_status` for standalone requests.

- `wired_direct` checks hard invariants before rules and defaults. Verify
  callers separately from `current_enforcement_point`. Examples include
  [`note.link.create`](../modules/policy.md#canonical-action-registry) and
  [`agent.definition.manage`](#canonical-policy-query).
- `wired_via_proposal` returns DENY (`policy_action_via_proposal_only`).
  At acceptance the [`proposal.apply` gate](#wired_via_proposal-action-inventory)
  controls approval and audit. The individual entry's failure mode is declarative.
- [`reserved`](../modules/policy.md#reserved-actions--lifecycle_statusreserved)
  returns DENY (`policy_action_not_implemented`) regardless of the default.
  `current_enforcement_point: "not_implemented"` labels these entries.

For names absent from the loaded registry, `requireActionDefinition()` throws
`UnknownPolicyActionError`. The gateway and `engineCheck` deny unknown names
(`unknown_policy_action`). For example, the [Room System Action](../modules/policy.md#room-system-actions-and-policy-actions)
`agent.delegate` maps to `run.spawn_child` via `AgentGroupRunService`.
Passing `agent.delegate` itself as a policy action yields that denial.

**ALLOW audit failures.** Only on ALLOW does `enforce()` check
`isDurableAuditRequired()` and, if a write is required, `resolveFailureMode()`.
The [ALLOW table](../../docs/POLICY_AND_PRIVACY_BOUNDARIES.md#record_failure_mode-policyrecordfailuremodeenum-in-packagesprotocolsrcpolicyts)
shows when to attempt a write and how `record_failure_mode` applies.
`force_record: true` forces fail-closed audit. An automated trigger or critical
risk escalates a best-effort write only with `audit_required: true`. [Blocking decisions](#policy-decision-tracing-and-durable-records)
return before this logic.

- `best_effort` returns `allow` with a null record ID on write failure.
  The service makes no logging guarantee.
- `fail_closed` returns `error` (`policy_audit_persist_failed`) and stops the
  protected action. The service catches audit writer errors, including
  `PolicyAuditPersistError`.

### context vs metadata_json semantics

| Field | Where it belongs | Why |
|-------|-----------------|-----|
| `context` | Decision fields as needed by the action | The [gateway](../../server/src/modules/policy/gateway.ts) merges supplied fields into both guard and engine inputs. The guard also receives the original object as `context`. |
| `metadata_json` | Audit data excluded from engine inputs | Never grants permission or proves approval. [Applicable hard invariants](../../docs/POLICY_AND_PRIVACY_BOUNDARIES.md#hard-invariants) can deny before audit sanitization. [`sanitizePolicyMetadata()`](../../server/src/modules/policy/sanitizer.ts) replaces values under dangerous keys with `[REDACTED]`. |
| `payload` | Guard input for `proposal.apply` approval flags | See [request fields and the dedicated apply guard](../../docs/POLICY_AND_PRIVACY_BOUNDARIES.md#policycheckrequest-field-semantics) for the distinction between `computeDecision()` and `enforceProposalApply()`. |

### WIRED_DIRECT action inventory

| Action | File | Gate |
|--------|------|------|
| `browser.page.use`, `browser.page.interact` | `server/src/modules/runs/browserPageOperation.ts` | Live launch, instructor, owned Agent, both Hosts and personal browser grant. Host checks exact site and operation. Sensitive results recheck the grant and audience and record taint and audit. Shared interaction requires explicit labels and summary consent, or a Project grant used in its owner's own conversation turn there. Interaction is refused while the Run holds another person's private content or a personal Memory grant (`browser_interaction_other_source`). See [Browser connector](../modules/client-server-protocol.md#browser-connector). |
| `runtime.execute` | [Run orchestration](../../server/src/modules/runs/orchestrationService.ts) and [Room dispatch](../../server/src/modules/systemActions/systemActionDispatcher.ts) | A matching `policy_requires_approval_runtime_execute` grant in the Run permission snapshot skips this orchestration check. Otherwise orchestration calls `enforce()` before credentials, Runtime Context Delivery and adapter execution. Its `metadata_json` repeats `runtime_key`, `command_source` and `required_sandbox_level` from `context`, omitting `risk_level`. [Room actions](#system-actions-and-agent-tools) have a separate dispatch check. [Automation preflight](../../server/src/modules/automations/service.ts) only simulates the decision with `computeDecision()`. |
| `runtime.use_credential` | `server/src/modules/policy/credentialSpend.ts` (`authorizeCredentialSpend`), called by provider invocation, proxy lease minting (`runs/remoteProviderBinding.ts`) and the Run executor (`runs/orchestrationService.ts`) | Uses `enforce()` before any ModelProvider key is resolved or proxy lease minted. The spend names its basis: a person (`manual`); a Run, decided on its root, whose `automation`/`autonomous` root needs the firing Automation's active grant read live through `automation_runs`; or an unattended setup re-read at spend time. A bound CLI proxy lease that depends on an Automation grant locks a qualifying current grant for the verified root at each send admission, before selecting the key. Unattended spend with no authorization record is DENY, never approval. A CLI runtime fetches no secret here — its login is held by its copy on the execution host (ADR 0016), so this gate applies to the provider channel only. **fail_closed**. |
| `context.inject_memory` | [Automation preflight](../../server/src/modules/automations/service.ts) only | `computeDecision()` simulation. [Memory retrieval](../../docs/POLICY_AND_PRIVACY_BOUNDARIES.md#run-context-isolation) checks Space and viewer access independently. |
| `context.render_for_runtime` | [Automation preflight](../../server/src/modules/automations/service.ts) only | `computeDecision()` simulation. The [Runtime Context gateway](../../server/src/modules/runtimeContext/gateway.ts) revalidates Delivery separately. |
| `project_folder.write_patch` | `server/src/modules/projectFolders/` and proposal appliers | Uses `enforce()` before Project Folder file writes, including `code_patch` rollback. **fail_closed**. |
| `project_folder.apply_patch` | `server/src/modules/projectFolders/repository.ts` | Uses `enforce()` for explicit user Save to Folder after draft/version and Host SHA validation. Requires `actor_type=user`, `direct_user_write=true`, and `file_operation=write`; history restore is draft-only. There is no direct browser-content write or user-facing rollback route, and a missing route is not a policy path. It never creates or applies a Proposal. **fail_closed**. |
| `project_folder.read` | [PgProjectFolderRepository](../../server/src/modules/projectFolders/repository.ts) | `enforceFolderRead` gates tree, file, Git status and diff, current-file reads for drafts and revision previews. Local `getFile` and scoped diff paths can fail validation before policy. See [read order, PathPolicy and bounded diff checks](../modules/policy.md#wired-enforcement-points). |
| `artifact.persist` | [RunMaterializationService](../../server/src/modules/runs/materializationService.ts) | `insertArtifact` requires ALLOW from `enforce()` before INSERT. File outputs (including `run_exchange`) are already copied and hashed. Inline outputs skip the copy. See [per-item failure and best-effort cleanup](EXECUTION_MODEL.md#runtime-policy-gates). |
| `proposal.create` | [Command registration](../../server/src/modules/systemActions/operations/registrationSteps.ts), [executor](../../server/src/modules/systemActions/operations/executor.ts) and [Memory repository](../../server/src/modules/memory/proposalRepository.ts) | The operation core forces a record before dispatch for commands mapped to `proposal.create`. The Memory repository separately requires ALLOW for create, update and archive proposals, with `target_scope` and `target_visibility` in `context` and `force_record: false`. The outer `memory.archive` command uses `memory.own.status`. |
| `proposal.create` | [Run output materialization](../../server/src/modules/runs/materializationService.ts) and [Project Folder worktree collection](../../server/src/modules/projectFolders/codePatch.ts) | Materialization sets `force_record: true` for every type in the `SUPPORTED_PROPOSAL_TYPES` set defined in `materializationService.ts`. Worktree collection independently forces a record for `code_patch`. Both pass `proposal_type` in `context` and block insertion on ALLOW audit failure. |
| `proposal.apply` | [PgProposalApplyService](../../server/src/modules/proposals/applyService.ts) | Accept and `code_patch` rollback use [enforceProposalApply](../modules/policy.md#proposal-apply-gate) after required-owner and effective-role resolution. The payload guard precedes live registration, risk parsing, membership and required rank. Only a private card in [`OWNER_ONLY_PROPOSAL_TYPES`](../../server/src/modules/ontology/entities.ts) with matching `owner_user_id`, a non-null effective role and no required role qualifies for `approved_private_owner` before ordinary risk ceilings. [Direct owner action](../modules/policy.md#proposalapply-gate-wired) is required to accept or reject these cards. Reject uses separate authorization. On public accept and rollback routes, a blocked gate's service 403 becomes a hidden 404. Invalid risk maps to 422 and an ALLOW audit write failure to 500. **fail_closed**. |
| `agent.config_update` | Registry only. Human commands [`agent.update` and `agent.config.update`](../../server/src/modules/agents/operations.ts) use `agent.definition.manage`. | An `agent.update` limited to `name`, `description`, `role_instruction` or `status` updates `agents` without a version. Versioned configuration changes through either command append an immutable `AgentVersion`. Neither creates an `agent_config_update` proposal. `agent_config_update` has a `PROPOSAL_TYPE_RISK` entry and is an evolution review-artifact-only type (`evolution/prompt.ts`), but no applier is registered, so accepting one is denied as an unsupported type. |
| `automation.create` | [Configuration operations](../../server/src/modules/automations/operations.ts) and [AutomationService](../../server/src/modules/automations/service.ts) | Both `automation.create` and `automation.autonomy.configure` use this policy. After operation authorization and outer enforcement, `create()` or `enableAutonomy()` calls `enforceAction()` with a null resource ID. Generic creation requires a readable Agent and selectable target. Only `agent_run` and `workflow` accept a Project binding here. Both require write access, and the [Project writer rule](../modules/policy.md#stateless-engine-rules) covers both for a person who manages that Project Automation. [Target preflight](../../docs/POLICY_AND_PRIVACY_BOUNDARIES.md#automation-policy-preflight) precedes persistence. |
| `automation.update` | [Configuration authority](../../server/src/modules/automations/configurationAuthority.ts) and `AutomationService.update()` | Both layers enforce against the Automation ID. The owner needs writer access to both old and new Projects on a move. Clearing the binding still uses the old Project for authority. Regardless of [policy](../modules/policy.md#stateless-engine-rules), only Space admins and owners can change another person’s Automation. They can set only `paused` or `archived`, without target preflight. |
| `automation.fire` | [Manual operation and worker](../../server/src/modules/automations/fireRequests.ts) and `AutomationService.prepareFire()` | Manual authorization calls `prepareFire()` before outer enforcement, and fresh execution calls it again before enqueue. It requires an active, readable Automation (personal owner or Project reader with write access). The operations view cannot fire. [Admission](../../server/src/modules/automations/configurationAuthority.ts) also checks Agent access for the responsible person and Project write access for both people when bound. Scheduler and worker reuse service admission outside the HTTP operation. |
| `retrieval.search` / `retrieval.brief` | [Dispatcher](../../server/src/modules/systemActions/systemActionDispatcher.ts) → [retrieval/tool/policy.ts](../../server/src/modules/retrieval/tool/policy.ts) | Knowledge is the base domain. All eight tools share the [Run grant, input, viewer and audit checks](../modules/policy.md#wired-enforcement-points) before execution. ALLOW is **fail_closed**. |
| `memory.retrieval.search` / `memory.retrieval.brief` | [retrieval/tool/policy.ts](../../server/src/modules/retrieval/tool/policy.ts) | Memory requires explicit domain opt-in. An unlisted tool fails before tool policy. ALLOW is **fail_closed**. |
| `project.summary.search` / `project.summary.brief` | [retrieval/tool/policy.ts](../../server/src/modules/retrieval/tool/policy.ts), then [send and reply guards](../../server/src/modules/runs/managedRetrievalSendGuard.ts) | Project public summaries require explicit domain opt-in. [Run binding](../../server/src/modules/runs/managedRetrievalTools.ts) installs both guards only for ordinary Project summary tools (`launchBound`). On this path, each server-side Provider fetch rechecks the destination against Space egress settings, the instructing person's account and Space/Project access, and the tool launch. Rerank and synthesis also pin the exact publication, compare candidate content and recheck indirect Source consent for that destination in the same transaction. Separately, the reply guard pins the returned page's release closure, then the tool launch, and rechecks each publication's exact version, text and lineage in one transaction. Withdrawn objects and any answer synthesized from them are withheld. The browser personal Assistant uses its own [local search and release checks](../../server/src/modules/runs/personalLexicalSearch.ts). See [Managed Project summary tool sends](CONTEXT_AND_RETRIEVAL_LAYER.md#managed-project-summary-tool-sends). **fail_closed**. |
| `source.retrieval.search` / `source.retrieval.brief` | [retrieval/tool/policy.ts](../../server/src/modules/retrieval/tool/policy.ts) | Source items and extracted evidence require explicit Source domain opt-in. Human requests use the separate commands below. ALLOW is **fail_closed**. |
| `source.retrieval.request` / `source.retrieval.reindex` | [Command mappings](../../packages/protocol/src/noteSourceBlockOperations.ts) and [Source retrieval operations](../../server/src/modules/sources/retrievalOperations.ts) | The retained Source URLs invoke human-only core commands. The `source.retrieval.request` policy covers `source.retrieval.search.request` and `source.retrieval.brief.request`. Each returns a 202 receipt for a single-attempt `source_retrieval_request` Job. Admission, policy audit and Job intent commit together. The worker performs provider calls outside the transaction. `source.retrieval.reindex` requires a Space owner or admin and queues a rebuild Job ([`retrieval/reindexJob.ts`](../../server/src/modules/retrieval/reindexJob.ts)), which checks that role again when it runs and before it queues the embedding backfill. Both policies require **fail_closed** audit. The Custom Source and recipe actions (`source.custom.*`, `source.recipe.activate`, `source.recipe.dry_run`) are enforced by `sources/customSources/operations.ts` / `sources/sourceRecipeOperations.ts`, fail-closed. |
| `source.gmail.connection.manage` | [Gmail operations](../../server/src/modules/sources/gmail/gmailOperations.ts) → [connection writers](../../server/src/modules/sources/gmail/gmailConnections.ts) | The account Connector's owner-only Project settings PUT can also save an explicit application offer for a subset of selected Projects via [the connector](../../server/src/modules/sources/gmail/gmailConnector.ts). Project edit, plugin, mailbox and default execution checks apply in the read-sharing transaction. Existing limits cannot be overwritten. For disconnect and forget, only the [`/api/v1/sources/gmail/connections/...` adapters](../../server/src/modules/sources/gmail/gmailRoutes.ts) and `/api/v1/actions/:opId` use this policy. Human-only `public_api` core commands require the caller's own private connection in the acting Space (hidden 404 otherwise). [`source.gmail.connection.disconnect` and `source.gmail.connection.forget`](../modules/sources.md#personal-gmail-connections-connection-lifecycle-new-mail-monitors-mail-reads) affect that owner's mailbox across Spaces. Disconnect clears all the owner's Gmail OAuth attempts and removes local credentials without contacting Google. [`source.gmail.connection.set_agent_read`](../modules/sources.md#on-demand-agent-reads) affects only the target connection. No Agent tool or approval mapping. Required audit is **fail_closed**. The Connectors page uses separate [`/api/v1/me/connectors/gmail/...` routes](../../server/src/modules/sources/gmail/gmailConnectorRoutes.ts) that check the active owner and `connected_at`. They share the writers but do not use this core policy, its audit or its idempotency receipts. |
| `source.gmail.monitor.manage` | `server/src/modules/sources/gmail/gmailOperations.ts` | Human-only core commands `source.gmail.monitor.set_status` / `source.gmail.monitor.delete` for the caller's own Gmail monitor (person → owner + Space mutex → monitor row; anyone else, Project owners and Space admins included, gets the hidden 404). Resume restarts from now. Also `source.gmail.monitor.mailbox_options` (query) / `.select_mailbox` (command, `gmailMonitorCardChoice.ts`): only the owner of a pending monitor card reads its mailbox choice and saves one of the offered, still active connections (proposal transitions → person → mutex); anyone else gets the hidden 404. No Agent tool, no approval mapping. **fail_closed**. |
| `source.gmail.mail.read` | `server/src/modules/sources/gmail/gmailAgentReadOperation.ts` | An on-demand Agent read or search of mail (ADR 0033 §6): operation-core query on ADR 0030's sensitive path as a Project-bound core tool (`core:gmail` pin and the owner's standing Project consent bound to the connection generation, `rulePluginDataConsent`, data-owner approver; core consent requests are listed and decided by the mailbox owner alone), in any ordinary conversation of a Project (private, Room, mainline) in the owner's own `manual` turn while Agent reads are on, on the conversation's own runtime (no isolation proof); while exactly the owner reads the answer the consent is written with the first call (`ensureGmailOwnerOnlyRead`), without a card and not where the owner ended Gmail in that Project; the conversation must be in the consent's Project and every reader must read it (`audienceWithinProject`, else 409 `gmail_agent_read_audience_outside_project`; without a consent the conversation's Project is checked the same way, so no card is offered, and the request, card projection and approval recheck it via `gmailAgentReadConsentTarget`); release gate rechecks under lock and writes taint, `agent_data_read_logs` and the `agent_read` Gmail audit row before release. **fail_closed**. |
| `source.gmail.delegation.manage` | [Agent dispatcher](../../server/src/modules/systemActions/systemActionDispatcher.ts) → [delegation tools and card applier](../../server/src/modules/sources/gmail/gmailDelegations.ts) · [operation core](../../server/src/modules/systemActions/operations/executor.ts) → [human revoke](../../server/src/modules/sources/gmail/gmailOperations.ts) | For `source.gmail.delegation.propose`, `.list` and `.end`, the dispatcher calls `enforceDeclaredResourcePolicy` through `SystemActionGateway`. The tools require the owner's own manual Project turn. Only the owner can directly approve the private [read-only delegation card](../modules/sources.md#shared-project-scope) for one member with a fixed search scope or the whole Project without one. The explicit Project-wide `include_application_updates` option also requires owner write access and creates the first Project automation offer via `saveGrant` in that same approval transaction. No action approval grant. The human-only `public_api` command `source.gmail.delegation.revoke` checks ownership in the acting Space (hidden 404). Both use the same writer to end one delegation without a card. Required audit is **fail_closed**. The separate [`PUT /api/v1/me/connectors/gmail/:connectionId/projects`](../../server/src/modules/sources/gmail/gmailConnectorRoutes.ts) runs a [direct transaction](../../server/src/modules/sources/gmail/gmailConnector.ts) that checks the active human owner, read access to each Project and the mailbox version (`connected_at`). It does not use the `source.gmail.delegation.manage` core policy, its audit or core idempotency receipts. |
| `source.gmail.delegated.read` | [Operation core](../../server/src/modules/systemActions/operations/executor.ts) → [delegated read registration and release gate](../../server/src/modules/sources/gmail/gmailDelegatedReadOperation.ts) | The dispatcher routes this Agent query through `dispatchRunOperation` for core policy enforcement. In the member's own manual turn, [delegated read gates](../modules/sources.md#shared-project-scope) check the Project audience and selected share at the call, before each Gmail request and at release. A Project-wide share takes precedence for the same mailbox. Release commits owner-attributed taint, read logs, audit and usage before returning mail. **fail_closed**. |
| `source.gmail.digest.propose` | `server/src/modules/sources/gmail/gmailDigestProposal.ts` | Drafts one owner-only confirmation for a digest in the mailbox owner's own turn of a Project conversation (private, Room or mainline; a Room only while every reader reads the Project). Acceptance rechecks owner, Project, conversation and its audience, and connection generation, and writes the scoped grant with the digest (or reactivates a digest paused for re-confirmation by migration 0040). **fail_closed**. |
| `source.gmail.digest.read` | `server/src/modules/sources/gmail/gmailDigestReadOperation.ts` | A delivery Run, on its delivery conversation's own runtime (an owner-only turn, or one scheduled Room turn), reads its pinned inbox window or the frozen monitor matches under the corresponding standing grant. Admission, the Run's claim, each send, model release and reply persistence recheck authority and the audience by one rule (`gmailDigestConversationAdmits`: Project readers, every active Room roster row and the Run's own audience, all inside the Project). The read is audited before release. **fail_closed**. |
| `source.gmail.digest.manage` | `server/src/modules/sources/gmail/gmailOperations.ts` | Human-only pause, resume, time edit or revoke for the owner's private digest. Pausing or ending invalidates its in-flight delivery. An application-update automation (ADR 0034) is never resumed here (409): a shared one paused by hand resumes through `source.gmail.application_updates.project_set_status`, any other on a new card. **fail_closed**. |
| `source.gmail.digest.manage` (also shared by `source.gmail.application_updates.execution_options` and `source.gmail.application_updates.select_execution`) | [Operation core](../../server/src/modules/systemActions/operations/executor.ts) → [card operations](../../server/src/modules/sources/gmail/gmailApplicationExecution.ts) | Both target the owner's private `proposal` through the human-only `public_api`. The read-only metadata query audits the policy decision through the separate operation audit pool. The keyed command commits its policy audit and receipt with the [in-place Agent/model choice](../modules/sources.md#agent-and-model-chosen-on-the-card). Approval remains separate (ADR 0034 §3). **fail_closed**. |
| `source.gmail.digest.propose` (Agent tool `source.gmail.application_updates.propose`) / `source.gmail.application_updates.manage` (Agent tools `.list`, `.set_status`) | [Agent executors](../../server/src/modules/sources/gmail/gmailApplicationUpdates.ts) | [Gateway and dispatcher](#system-actions-and-agent-tools) enforce the mapped policies. `ownerTurn` requires the requester's own `manual` turn in a Project conversation whose readers all read the Project. Drafting requires Project edit access and PhD Application enabled and bound. Only the owner can accept the `gmail_digest_create` application card (effects, Agent and model). Acceptance rechecks Project, conversation and connection generation and creates or changes the rule with its `application_update` consent. `.list` (`side_effects: none`) records a sensitive read only when `ownerOnlyConversation` holds and the result includes a requester-owned rule or a backfill report. Other members' shared status alone records none. `.set_status` uses owner commands for the requester's own pause/end. Pausing another member's shared rule or resuming any shared rule calls `setProjectApplicationAutomationStatus` (`lockAuthority: false`). [After a sensitive read](../modules/sources.md#automatic-application-updates-adr-0034), `TAINTED_RUN_WRITES` includes `.propose` and `.set_status`. **fail_closed**. |
| `source.gmail.monitoring.status` | [Status tool](../../server/src/modules/sources/gmail/gmailMonitoringStatusTool.ts) | Agent query of Rainver's own monitoring state, only in the requesting person's own `manual` turn: their private conversation (of a Project or not) or a Project conversation whose readers all read it. Address, counts and mailbox times only where that person alone reads; elsewhere the summary's content-free `owner_view` offers that person (only them) an in-place panel read through `monitoring.status.mine`. Other members' shared automations are content-free under `.project_list`'s rule, including ended ones (no times). Sends Google nothing, reads no mail and needs no Gmail consent. **fail_closed**. |
| `monitoring.status.read` (Agent tool `monitoring.status.list`; HTTP query `monitoring.status.mine`) | [Status tool](../../server/src/modules/monitoringStatus/monitoringStatusTool.ts) | Agent query of the status of every kind of monitoring, schedule and automatic follow-up ([System Actions](SYSTEM_ACTIONS.md#monitoring-and-schedule-status)). Only in the requesting person's own `manual` turn (also at its lineage root; delegated, scheduled and system Runs refused) where the Run's whole audience is that person (`private`) or every reader reads its Project (`project_shared`). Each kind is read under its owning module's read rule; a shared audience gets only Project-visible kinds and the rest as `withheld`, which its person reads (only they, user principal) in place through `monitoring.status.mine` — the private view of that Project, to their browser, never an Agent tool. Reads no mail, Source item, prompt, configuration, output or log; writes nothing. **fail_closed**. |
| `library.link.save` | [Save operation](../../server/src/modules/sources/libraryLinks/saveOperation.ts) | Agent core command, only the person's own Web personal Assistant `manual` turn (Rooms, Project/direct conversations, WeChat, delegated and scheduled Runs refused). The exact link (no dropped path, query or fragment; CJK punctuation ends a link) and any title must be in the person's current `user` message. Only the person's own hand-saved personal item in the Assistant Space (a slot taken by a Source subscription item is refused, `library_link_other_source`); refused, with receipt replay, while the Space's model egress is off; a named readable Project of that Space gets only a private link visible to them (`source_item_private_project_links`); another Space is refused without copies; no share parameter. Refused when the Run context holds sensitive or another owner's restricted material. Receipt/replay without oversight. Body fetch reuses the extraction job, retention and outbound guard ([Library](../modules/library.md#saving-links-from-a-conversation)). **fail_closed**. |
| `library.link.read` (Agent tool `library.link.status`) | [Status tool](../../server/src/modules/sources/libraryLinks/statusTool.ts) | Agent query of links the person saved by hand (by id or URL, at most five) in the Assistant Space, only in their Web personal Assistant launch. Any item not saved by hand (Source subscription, Project, another person) is answered as no match, by URL and id alike. Released through the personal model channel: Space model egress, each item's own read and Source release (`personalSourceRelease`), recorded as Session model context and Agent reads, so revocation retires the context. Returns the conversation's `space_id`, save/fetch state codes from the item's own fetch jobs only (`ITEM_FETCH_JOB_SQL`), the Reader path and still-readable private Project links, never page text. Writes no Library state. **fail_closed**. |
| `information.center.read` (Agent tool `information.center.read`) | [Assistant read](../../server/src/modules/informationCenter/assistantRead.ts) | Agent query of the person's follows and collected items, only in their Web personal Assistant launch. Every row is re-checked in one repeatable-read transaction under the personal Assistant lock and each Space's egress fence: launch re-authorization, goal and item read gates, Source consent for external model egress, and `personalSourceRelease` per item (`reader` at `summary`). Failures are counted as withheld, never named. Released Sources are recorded as Session model context and Agent reads. Returns pointers, times and reason kind only. **fail_closed**. |
| `information.follow.propose` (Agent tool `information.follow.propose`) | [Follow proposal](../../server/src/modules/informationCenter/followProposal.ts) | Owner-only private `information_follow` card from the personal Assistant: duplicate check and reuse of a compatible readable personal topic, adjust only a personal topic the person owns, idempotent per key; the executor (the person's own Agent, never the managed Assistant) is bound and shown when drafted. Nothing changes until the owner accepts; the applier, under a per-person-and-Space lock, re-checks that exact executor (no substitution) and equivalent or similar topics accepted since (no second topic, no fuzzy merge), then begins (`SourceGoalConversation`), follows or adjusts. **fail_closed**. |
| `information.relation.manage` (Agent tool `information.topic_relation.manage`) | [Assistant relations](../../server/src/modules/informationCenter/assistantRelations.ts) | Agent creates or revokes the person's topic relations through the page's repository and read checks, recorded `created_by='agent'` with the run, at most 20 creations plus revocations per person per day; unreadable ends refused. **fail_closed**. |
| `information.alert.manage` (Agent tool `information.alert.manage`) | [Assistant alerts](../../server/src/modules/informationCenter/alerts/assistant.ts) | Agent lists, creates, updates, pauses and cancels the person's own alert rules and sets their alert settings through the page's store, only in their Web personal Assistant launch; recorded as the agent with the run, at most 30 changes per person per day; a topic the person cannot read, or a Source they do not read themselves (consent, not archived or deleted, its own Project-scoped content gate — not merely bound to a topic they read), is refused; reads no result content and gives the model rules by id only (`target_name` null). Queueing, every quiet-hours retry and the WeChat send re-check the person, rule (and that it still covers this alert's topic and own Source), result, topic, Source, Project, follow and, for a summary-only copy, that what alerted is visible from the title; any loss withdraws. **fail_closed**. |
| `schedule.manage` (Agent tools `schedule.preview`, `schedule.update`, `schedule.set_status`, `schedule.run_now`, `schedule.create_automation`, `schedule.request_own`, `schedule.request_status`; user queries/commands `schedule.request.options`, `schedule.request.choose`) | [Schedule control](../../server/src/modules/monitoringStatus/scheduleControl.ts) | Operation-core commands (policy-audited, keyed by the tool call, one transaction) for an Agent principal only, in the requesting person's own direct turn (`assertDirectInstructionActor` + `monitoringTurn`; scheduled, delegated, continuation and Automation Runs refused, so a timer cannot change a schedule or raise its own authority). A `project_shared` audience addresses only that Project's own items of Project-visible kinds; personal kinds are refused without being named, and `schedule.request_own` drafts an owner-only `schedule_request` card instead (only its owner reads its options, chooses an item, whose adapter `prepare` checks it, and accepts the shown revision; acceptance rechecks the active person and Project read access and runs the adapter as that person; `schedule.request_status` returns only the state, to the same person's direct turn in the same Project). Workflow Automations resolve the Workflow among those the person may use (`canReadAssetOwnerScope`) and the service pins its approved version. Each category's adapter calls its owning domain's own locks and write path (Automations: `lockAutomationConfiguration`/`lockAutomationFire`, `AutomationService` with its owner, Project writer, preflight and credential-grant rules). A kind or request the domain cannot take is refused with its reason. **fail_closed**. |
| `source.gmail.application_updates.project_manage` (`.project_list`, `.project_set_status`, `.project_set_schedule`, `.project_check_now`) | [Project operations](../../server/src/modules/sources/gmail/gmailProjectApplicationUpdates.ts) | Human-only `public_api` ([ADR 0034 §8](../decisions/0034-gmail-application-updates.md#8-management-and-results)). Project readers see active or paused shared rules with live `application_update` consent for that Project and mailbox, and (`ended`) shared rules that a lost authorization or consent ended in the last 30 days and that no live rule of the same owner replaced: owner, reason and the owner's next action only. Status includes coverage start (`covered_until`) and `failure_count`. It excludes mailbox address, message counts, per-message outcomes, Gmail links and ledger. Non-readers, private rules and out-of-scope targets get a hidden 404. Editors (`canWriteProject`, `lockAuthority: true`) may pause an active shared rule or resume a paused one whose current `last_error_code` is null under the same live consent, card, Agent and model. Resume rechecks owner edit access, package enablement and binding, Agent and private execution conversation. Viewers get `gmail_digest_project_edit_required`, ended consent yields `gmail_digest_consent_ended` or `gmail_reauth_required`, and a reason-paused rule requires a new owner card (`gmail_digest_owner_card_required`). `.project_set_schedule` lets the same editors change only a shared rule's missed-mail check in place under the owner's live Project consent, no card, no mailbox read ([ADR 0039](../decisions/0039-project-collaboration-scheduled-work.md)). Project-owned rules (`ownership: project`, [ADR 0040](../decisions/0040-project-work-authority.md)) decide every change through `decideWorkAuthority` (`manage`: covered editors; the offering reader on their own offer); they are listed without live consent, carry `waiting_on`, may be rescheduled while waiting, `stopped` for good, resumed only under a live covering offer (`rebindProjectRule`), and `.project_check_now` sets `run_requested_at` without moving slots. Personal rules are owner-only (`gmail_digest_owner_only`). **fail_closed**. |
| `source.gmail.application_updates.flag` | [`flagGmailApplicationMessage`](../../server/src/modules/sources/gmail/gmailApplicationUpdates.ts) | Owner review only (`TAINTED_RUN_WRITES`). Shares the [delivery, current launch, consent, audience and message checks](../modules/sources.md#automatic-application-updates-adr-0034) with `mail_fact.apply`. Updates a `pending` or `review` item to `review` with a fixed reason and up to five distinct candidate application IDs. `conflict` requires a recorded conflict for the same Space, user, Project and source message. **fail_closed**. |
| Shared mail item Task projection | `plugins/corePorts.ts`, `policy/decisionCore.ts` | ADR 0034 §5a. An accepted item effect on the current locked rule is required. The host supplies the nested authorization only for Task creation, status or date inside the verified mail fact transaction. The automation retains Agent identity, Project authority checks and Task fan-out limits. Ordinary unattended Task operations still require approval. |
| `plugin.phd_application.mail_fact.apply` / `plugin.phd_application.mail_fact.list` | [Authorization](../../server/src/modules/plugins/operationRegistry.ts) · [release](../../server/src/modules/plugins/releaseGate.ts) | Only the owner's application-update delivery Run can apply facts to its Project. `gmailApplicationFactAdmitted` gates authorization (hidden 404). See [Sources, Writes](../modules/sources.md#automatic-application-updates-adr-0034) for release to the current launch, fact checks, digest versus on-demand provenance and lock order. The ledger admits the owner directly or an Agent only in a private conversation of that Project whose sole reader is the owner. Agent release rechecks that audience and records sensitive `core:gmail_digest` taint, so the Run's outputs stay private. **fail_closed**. |
| `source.gmail.summary.share` (also governs `source.gmail.summary.preview`) | [Gmail summary operations](../../server/src/modules/sources/gmail/gmailSummaryShare.ts) · [executor](../../server/src/modules/systemActions/operations/executor.ts) | Both human-only actions check the owner's private reply and Gmail read log, Project access and active membership in the destination Room with an active conversation in that Project. The metadata preview and each new post compute the [audience version](../modules/sources.md#sharing-a-private-gmail-summary) using Room-level reader IDs and `session_id`. Listing readers excluded from a frozen conversation grants no access. A new keyed command rechecks access, audience version and provenance under transaction locks. Only a new post checks the owner's conversation read access via `addRoomUserMessage` → `getRoomConversation` (hidden 404 on denial). The transaction commits the post, provenance, receipt and policy audit together and starts no Agent Run. **fail_closed**. |
| `source.gmail.monitor.propose` | `server/src/modules/sources/gmail/gmailMonitorProposal.ts` | With a shared Gmail context it returns guidance alone unless the person explicitly wants reminders for their own mailbox (`personal_reminder: true`). The personal path drafts a private `gmail_monitor_create` proposal (visibility `private`, owner = the instructing person, no Project on the row). The executor admits only the person's own `manual` turn (not delegated, continuation or unattended) in a Project conversation whose readers all read the Project (`ownerTurn`: private, Room or mainline) or in a conversation outside a Project whose `runAudience` is that person alone (ADR 0030 decision 4). It reads no mail and returns no criteria; where others read, its result names no mailbox, rule or address and the owner chooses among several mailboxes on the card. Only the owner's acceptance applies it (`registerGmailMonitorProposalApplier`); scenario check, replay lookup and insert share one transaction behind the owner's locks. **fail_closed**. |
| `memory.write` | [Dispatcher](../../server/src/modules/systemActions/systemActionDispatcher.ts) · [gateway](../../server/src/modules/systemActions/gateway.ts) | For `ORIGIN_GATED_PROJECT_WRITES`, [`ruleUnattendedProjectWrite`](../modules/policy.md#stateless-engine-rules) passes `manual` through the origin check without authorizing direct writes. The sole exception for unattended or missing origins requires policy action `memory.write`, `memory_persona_write=true` and `memory_action_id` of `memory.remember` or `memory.revise`. Otherwise `require_approval` stops dispatch before execution and creates no proposal. [`memoryPolicyContext`](../../server/src/modules/memory/memoryPolicyContext.ts) identifies an `agent`-scope persona by `memory_type` from validated create input (default `semantic`) or the Agent’s own active, undeleted `agent`-scope target in the same Space on revision. After policy allows execution, [executors](../../server/src/modules/memory/memoryDirectWriteExecutors.ts) route reach changes and `requires_proposal` writes to proposals. Under [Memory’s write limits](../modules/memory.md#main-write-flows), `decidePersonaWrite` permits direct persona writes only for the Agent owner’s unattended work. Other persona writes require a proposal for the owner (ADR 0003 §5, ADR 0017 §§1–2). **fail_closed**. |

### Non-PolicyGateway revalidation guards

These guards are policy-relevant but are not separate action-registry entries.
Runtime Context live-revalidates every canonical direct/retrieval source before
Delivery persistence; there is no manual context-artifact attachment guard.

#### Shared authorizers

This table lists reusable checks and their main call paths. To review an
entry point, follow the checks its caller combines, including any separate
Space or Project authorization. Callers may embed a predicate in a query,
call an assertion or filter a batch.

| Authorizer | Where | What it decides |
|---|---|---|
| [`bodyWithheld`](../../server/src/modules/access/contentAccessTypes.ts) | [`agentOut`](../../server/src/modules/agents/agentRepositoryHelpers.ts) and [Run mappers](../../server/src/modules/runs/runReadModel.ts) | Withholds guarded fields for any level other than `full`, including unexpected values. The compile-time check is local to mapper signatures. `agentOut` requires `effective_access_level` via `WithAccessLevel<AgentRecord>`. Run output uses `VisibleRunRecord` and detail mappers take an explicit level. |
| [Agent checks](../../server/src/modules/agents/agentAccess.ts) | [Operations](../../server/src/modules/agents/operations.ts) and [repository](../../server/src/modules/agents/repository.ts) | For definition/config edits and version restores, `canChangeAgent` checks content ownership or, for an unowned Agent, active Space owner/admin membership. It rejects `system_assistant`. `assertAgentOwner` turns refusal into a 404. For managed Assistant settings, `canConfigureAssistant` requires the personal Space’s active owner, the shared Space’s creator or the active, undeleted Project’s owner. Resource-only edits require the current version. `canConfigureLoadedAgent` applies the Assistant rule to a managed Assistant and `canChangeAgent` to any other Agent, given the Agent row its caller read by Space and ID. `canConfigureAgentResources` (which reads that row itself), `canWriteRuntimeProfiles`, [Agent-scope asset access](../../server/src/modules/evolution/assetAccess.ts), [Agent Skill overlay writes](../../server/src/modules/skills/repository.ts) and [Agent Skill bindings at apply](../../server/src/modules/skills/skillBindings.ts) use it beside their own status and read checks. |
| [`threadReadableSql`](../../server/src/modules/inquiry/threadAccess.ts) | [Problem queries](../../server/src/modules/inquiry/problemReadModel.ts) and [signals](../../server/src/modules/inquiry/signalService.ts) | The Thread root predicate counts Space oversight for `read` and `read_content`. Only `read_content` requires `full`. Both `change` and `publish` exclude oversight, and `publish` also requires `space_shared`. `assertThreadReadable` checks one Thread in the given Space and Project (404 on refusal). `readableThreadIds` filters same-Space Thread IDs without a Project filter. Callers separately authorize Project reads or writes. |
| `authorizeCredentialSpend` (`policy/credentialSpend.ts`) | every ModelProvider spend | See `runtime.use_credential` above. |
| `effectiveRunTrigger` (`systemActions/effectiveRunTrigger.ts`) | System action origin checks, persona writes and Run-based credential spend (`authorizeCredentialSpend`) | Follows `parent_run_id` or, for a `continuation`, `cause_run_id` within the Space. Reads origin (`trigger_origin`) and responsible person (`instructed_by_user_id`) together from the verified root. A continuation without a recorded cause stays `continuation`. Broken, cyclic or overlong chains yield `unverified`. Neither case identifies a responsible person or inherits `manual`. |
| [`createOutboundGuard`](../../packages/outbound-guard/src/guard.ts) / [`fetchGuarded`](../../server/src/modules/sources/outboundUrlSafety.ts) | Control-plane HTTP callers such as Source fetches. The [Folder clone proxy](../../server/src/modules/projectFolders/ioDomain.ts) reuses address checks and pinning only. | [Guarded HTTP](SECURITY_AND_ACCESS_BOUNDARIES.md#outbound-http) also enforces redirect, credential and body rules. ModelProvider calls use a separate transport. A private address alone does not establish [local egress](../modules/provider-policy.md#local-deployments). |
| [Shared read predicates](../../server/src/modules/access/contentAccessSql.ts) in `access/` avoid cross-domain imports from `runs/` (B33). | [`listActiveRoomRunIds`](../../server/src/modules/runs/repository.ts) uses `runReadSql`, as does [`lastUsedConversationModel`](../../server/src/modules/projects/projectAgents.ts) with oversight disabled. [Pending Proposal and decision lookups](../../server/src/modules/proposals/proposalDecisionExecutor.ts) use `proposalReadSql`. [Task Artifact and evaluation lists](../../server/src/modules/tasks/repository.ts) use `artifactReadSql` and `runInheritedReadSql` respectively. [`listRuns`](../../server/src/modules/runs/repository.ts), [Project summary Run, Proposal and Artifact counts](../../server/src/modules/projects/repository.ts) and [`loadDetailRow`](../../server/src/modules/artifacts/repository.ts) combine `contentReadSql` and `roomRunReadAccessSql` directly. | `contentReadSql` checks active Space membership, resource scope and content visibility. Run, Proposal and Artifact reads through the wrappers also require `roomRunReadAccessSql` on `id`, `created_by_run_id` and `run_id` respectively. For a Room-backed Run the viewer must be an active member of an active Room, read its Project and belong to any frozen conversation audience. `runInheritedReadSql` leaves a NULL Run reference to the parent checks. Otherwise a same-Space Run must exist and pass `runReadSql`. Only callers of a wrapper inherit changes specific to it. |
| [`assertWritableSpaceObject`](../../server/src/modules/knowledge/knowledgeWriteAccess.ts) | Examples include [Knowledge Source updates, Note rollback and placement changes](../../server/src/modules/knowledge/repository.ts), [tree reorder](../../server/src/modules/knowledge/notesTreeReorder.ts) and [capture relocation](../../server/src/modules/capture/relocationService.ts). | Looks up an existing `space_objects` row by ID in the caller’s Space. Missing or out-of-Space rows always yield 404. The owner passes the object check. Non-owners need both `space_shared` visibility and `full` access computed without oversight. If `primary_project_id` is set, everyone including the owner also needs [Project write access](../../server/src/modules/projects/access.ts). The check includes soft-deleted rows so Notes can be deleted again or rolled back. Permission refusals default to 404. After disclosing the object, callers such as `addNotePlacement` explicitly select 403. |
| [`helperProcessEnv`](../../packages/host-daemon/src/providerBinding.ts) | Examples include ACP probes, ambient history and the Source capability check. | Filters the supplied environment by runtime-specific vendor prefixes. OpenCode and missing or unknown runtimes use the full configured prefix list. [`keepStateRoots`](../modules/hosts.md#helper-process-env) restores only named state roots present in the input. |
| [`csrfOriginAllowed` / `stateChangingReadAllowed`](../../server/src/gateway/csrfOrigin.ts) | [Gateway `onRequest` hook](../../server/src/gateway/appShell.ts) and [individually guarded GET routes](SECURITY_AND_ACCESS_BOUNDARIES.md#guarded-get-routes) | The gateway origin check skips GET, HEAD and OPTIONS. For other methods it rejects any nonempty `Sec-Fetch-Site` outside `same-origin`, `same-site` and `none`, then rejects a nonempty `Origin` if malformed or foreign to `PUBLIC_BASE_URL`. It allows both headers to be absent. The separate GET check gives `Origin` precedence and fails closed without a recognized signal. The gateway or route responds with 403 on refusal. |

### WIRED_VIA_PROPOSAL action inventory

These actions are enforced exclusively via the `proposal.apply` gate (`PolicyGateway.enforceProposalApply()`).
There are no standalone production enforcement call sites for these actions.

The `record_failure_mode` field on WIRED_VIA_PROPOSAL actions is **declarative intent only** — it documents
the expected audit posture of the action but does not drive direct enforcement. The `proposal.apply` gate
is the actual fail_closed audit and approval boundary for all of these actions.

The three Memory [policy names](../../packages/protocol/src/policy.ts) describe
proposal paths. The [Memory repository](../modules/policy.md#proposal-creation-and-application)
checks `proposal.create` for all three. The [outer commands](../../packages/protocol/src/memoryOperations.ts)
use `proposal.create` for create and update proposals and `memory.own.status`
for archive. At acceptance, [`proposal.apply`](../../server/src/modules/policy/gateway.ts)
checks support for the `proposal_type`. The [registry](../../server/src/modules/proposals/applierRegistry.ts)
maps all three types to `applyMemoryProposal`, and [`applyByType`](../../server/src/modules/memory/memoryApplyRepository.ts)
selects create, update or archive by `proposal_type`. The [canonical applier](../modules/memory.md#ownership-and-invariants)
also handles permitted owner actions, manual publication imports and bounded Agent
writes. Agent writes remain subject to [ADR 0003](../decisions/0003-memory-proposal-flow.md)
(including §5 for persona) and retained-Project isolation.

| Action | Protected via | Notes |
|--------|--------------|-------|
| `memory.create` | `proposal.apply` gate | `memory.propose_create` submits a `memory_create` proposal for a new entry. |
| `memory.update` | `proposal.apply` gate | Human content edits through the Memory API use `memory.propose_update` to submit a `memory_update` proposal, even for the owner. |
| `memory.archive` | `proposal.apply` gate | The [`memory.archive` command](../../server/src/modules/memory/humanOperations.ts) uses `memory.own.status`. Owners can directly archive their active entries. A standalone owner archive of an Agent persona returns 409. For a [visible active entry with another owner or no owner](../modules/memory.md#main-write-flows), the command submits or reuses a `memory_archive` proposal. |
| `knowledge.create` | `proposal.apply` gate | `knowledge_create` creates an active KnowledgeItem on approval. [Manual snapshot import](#knowledge-policy-and-proposal-boundary) uses a separate action. |
| `knowledge.update` | `proposal.apply` gate | `knowledge_update` creates a new KnowledgeItem version and marks the previous row superseded. No direct PolicyGateway call site. |
| `knowledge.archive` | `proposal.apply` gate | `knowledge_archive` archives an item. No direct PolicyGateway call site. |
| `claim.create` | `proposal.apply` gate | `claim_create` creates a global Claim atom. No direct PolicyGateway call site. |
| `claim.update` | `proposal.apply` gate | `claim_update` updates a global Claim atom. No direct PolicyGateway call site. |
| `claim.archive` | `proposal.apply` gate | `claim_archive` archives a global Claim atom. No direct PolicyGateway call site. |
| `object_relation.create` | `proposal.apply` gate | `object_relation_create` creates an FK-backed ObjectRelation. No direct PolicyGateway call site. |
| `object_relation.delete` | `proposal.apply` gate | `knowledge.relation.propose_archive` submits `object_relation_delete`, which archives the relation on approval. |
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

**Proposal submission and application.** The [eight KnowledgeItem, Claim and ObjectRelation actions](#wired_via_proposal-action-inventory)
are `wired_via_proposal` in the [policy registry](../../packages/protocol/src/policy.ts).
The [operation definitions](../../packages/protocol/src/systemActions.ts) map the
[Item, Claim and relation commands](../../packages/protocol/src/knowledgeProposalOperations.ts)
to `proposal.create`. [Submission](../../server/src/modules/knowledge/proposalOperations.ts)
creates pending proposals. The `proposal.accept` command has a separate policy check.
Before dispatch, the [apply service](../../server/src/modules/proposals/applyService.ts)
checks the decider and calls `enforceProposalApply()` with the
[live applier registry](../../server/src/modules/proposals/applierRegistry.ts).
The [apply gate](../modules/policy.md#proposal-apply-gate) denies unsupported
types (`unsupported_proposal_type`) and fails closed on ALLOW audit failure.
The eight actions' `best_effort` declarations do not control that audit.

[Knowledge appliers](../../server/src/modules/knowledge/proposalApplier.ts) implement
the three item, three Claim and two ObjectRelation proposal types listed above.
When the proposal identifies a human creator or the human owner of an Agent-authored proposal,
`withKnowledgeAuthority` [rechecks that person's authority](../../server/src/modules/knowledge/proposalAuthority.ts)
under lock, including current Project reads, full access to resolved references
without oversight and ownership of target items and claims. Submission requires
Project write for the named Project or target's primary Project. Apply checks
Project read there and evaluates the approver separately. Relation creation
and archival also require the proposal creator to read and own both endpoints.

**Manual snapshot import.** The [publication route](../../server/src/modules/publications/routes.ts)
reaches a [registered](../../server/src/composition/operationRegistrations.ts)
human-only [import command](../../server/src/modules/publications/operations.ts).
Both publication creation and `publication.import` use `content.access.manage`
with [`force_record: true`](../../server/src/modules/systemActions/operations/registrationSteps.ts).
The [executor](../../server/src/modules/systemActions/operations/executor.ts)
requires a policy decision record in the command transaction before execution.
The [`space_object` registration](../../server/src/modules/ontology/entities.ts)
permits [publication](../../packages/protocol/src/publications.ts). Its adapter
serializes active KnowledgeItems only. The publisher must own the source,
have full access without oversight, pass any primary Project read check and
hold active membership in the source and every target Space.
The [service](../../server/src/modules/publications/service.ts) checks active
membership in an explicit target and locks the publication. An existing import
for that publication and Space returns the prior import details even after revocation.
Only the importer sees the copy ID. A new import requires an active publication,
matching snapshot version and SHA-256 hash. The [`space_object` adapter](../../server/src/modules/publications/publicationRegistry.ts)
validates the snapshot and inserts an independent, importer-owned `private`
SpaceObject and active version-1 KnowledgeItem without a Knowledge proposal.
The copy, import provenance and receipt [commit together](SECURITY_AND_ACCESS_BOUNDARIES.md#8c-targeted-publications).
This grants no live source access or general direct Wiki write authority.
[Later updates and archival](../modules/knowledge-base.md#canonical-lifecycle-ownership)
still require approved proposals.

**Source trust.** The [Memory applier](../../server/src/modules/memory/memoryApplyRepository.ts)
calls [`evaluateMemoryProposal()`](../../server/src/modules/memory/sourceMonitoring.ts).
The proposal apply service has no Knowledge source-monitoring branch. Item create/update pass
recognized `source_refs` to the [provenance writer](../../server/src/modules/memory/memoryApplyProvenance.ts).
The item command accepts optional string `source_trust` and the
[database](../../server/src/db/schema/memory.ts) constrains stored trust values.
Claim evidence has a [separate trust enum](../../server/src/db/schema/knowledge.ts)
checked by the applier. For `knowledge.claim.propose_create` and
`knowledge.claim.propose_update`, each supplied [evidence entry](../../packages/protocol/src/knowledge.ts)
accepts two optional snapshot objects. The [repository](../../server/src/modules/knowledge/repository.ts)
sets the proposal's `source_policy_snapshot` from `source_policy_snapshot` first,
then `source_policy_snapshot_json`, defaulting to `{}`. If `source_connection_id`
is present, submission verifies an undeleted connection in the same Space and
the [applier](../../server/src/modules/knowledge/proposalApplier.ts) queries its
current policy even when the payload supplies a snapshot. Apply checks the
payload fields in the same order and stores the first object, including the
normalized `{}`, in `claim_sources.source_policy_snapshot_json`. Only if neither
field holds an object does it fall back to the connection snapshot (or `{}`
without a connection).
These checks do not evaluate the trustworthiness of Activity or Artifact
content. [B24](../BOUNDARIES.md) still requires the proposal and Sources flow
for extraction from editor documents. Knowledge writes must never automatically
enter Memory or an accepted Runtime Context Delivery.

**Reads.** [Knowledge queries](../../server/src/modules/knowledge/repository.ts)
apply [content access](../../server/src/modules/access/contentAccessSql.ts).
Active Space membership and applicable Project and folder scope are required.
A Project share can satisfy Project scope only. Owners have object-level
`full` access, including to `private` rows. For ordinary non-owners,
`space_shared` admits scoped members and `selected_users` requires an unrevoked
grant. Read access may be summary only. Eligible Space oversight can widen
reads without granting write authority.
For KnowledgeItem and Claim lists and details, `withSourceLineage` also checks
that the viewer can read the [entire Source lineage](../../server/src/modules/retrieval/objectSourceConnections.ts).
If that check fails, even an owner's row becomes `summary` with `excerpt` set
to `null`. The [response mappers](../../server/src/modules/knowledge/knowledgeRepositoryMappers.ts)
withhold the body and return `null` for the item's `content_preview`.
[Item references and Claim evidence](../../server/src/modules/knowledge/claimEvidenceAccess.ts)
have their own current access and lineage checks. Relation queries require
both ends readable. [Relation filtering](../../server/src/modules/knowledge/relationAccess.ts)
also checks Note lineage and withholds evidence summaries and metadata unless
both ends and any source Claim or object are readable in full and lineage passes.

For the simulated checks in the [wiring summary](#policy-table-wiring-summary),
see [Automation preflight](../../docs/POLICY_AND_PRIVACY_BOUNDARIES.md#automation-policy-preflight)
and [snapshot persistence](../../docs/POLICY_AND_PRIVACY_BOUNDARIES.md#policy-decision-tracing).

[Automation management](#wired_direct-action-inventory) enforces create,
update and fire separately. At [execution](../modules/policy.md#wired-enforcement-points),
Run orchestration and selected Room actions check `runtime.execute`.
`authorizeCredentialSpend()` checks `runtime.use_credential` before
ModelProvider key resolution or proxy lease issuance.

## Policy table wiring summary

| Domain | Runtime wired | Tracing |
|--------|---------------|---------|
| `runtime.execute` | [Run execution, Room dispatch and Automation preflight](../modules/policy.md#wired-enforcement-points) | When checked, orchestration sets `force_record: false`. The [registry](../../packages/protocol/src/policy.ts) requires an audit attempt (`audit_required: true`). Orchestration omits `trigger_origin`, so ALLOW audit [escalates](#policygateway-enforcement-points-wired) from `best_effort` to `fail_closed` only at critical decision risk. Room dispatch always requires `fail_closed` audit on ALLOW. Preflight writes no `PolicyDecisionRecord`. |
| `runtime.use_credential` | `authorizeCredentialSpend` for every ModelProvider spend (root Run origin, live Automation grant, or re-read setup in `context`) | PolicyDecisionRecord on every decision |
| `context.inject_memory` | [Automation simulation only](../../docs/POLICY_AND_PRIVACY_BOUNDARIES.md#automation-policy-preflight) | No `PolicyDecisionRecord` from simulation, including DENY. |
| `context.render_for_runtime` | [Automation simulation only](../../docs/POLICY_AND_PRIVACY_BOUNDARIES.md#automation-policy-preflight) | No `PolicyDecisionRecord` from simulation. [Delivery metadata and snapshots](../../docs/POLICY_AND_PRIVACY_BOUNDARIES.md#run-context-isolation) are separate. |
| `project_folder.read` | [Folder read context](../modules/policy.md#wired-enforcement-points) | Ordinary low-risk ALLOW needs no record. `system_managed`, `protected_folder`, `full_diff` or `secret_like_path` forces `fail_closed` ALLOW audit. Remote reads and remote revision previews force it even without reasons and include `host_id`. [Blocked decisions stand if audit fails](#policy-decision-tracing-and-durable-records). |
| `artifact.persist` | [Run output context and metadata](../../docs/POLICY_AND_PRIVACY_BOUNDARIES.md#wired_direct-actions) | `audit_required: true` and `force_record: true`. ALLOW audit failure returns `error` (`fail_closed`). DENY and REQUIRE_APPROVAL remain `blocked` even if the audit attempt fails. |
| `proposal.create` | [Command and insertion checks by source](../modules/policy.md#proposal-creation-and-application) | Mapped commands and both Run paths require a record on ALLOW (`force_record: true`). The inner Memory check follows normal audit rules (`audit_required: false`, `best_effort`). |
| `proposal.apply` | [Proposal policy service](../../server/src/modules/policy/service.ts) | Each decision requires a `PolicyDecisionRecord` write attempt. A payload approval flag denies at critical risk (`audit_code=payload_flag_as_approval_proof`). An unregistered type denies at high risk (`unsupported_proposal_type`). Invalid declared risk on a registered type throws before this audit. Non-ALLOW stays blocked on write failure. ALLOW write failure returns `error` without a decision. [Transaction rollback and recovery](../modules/policy.md#audit-transactions-and-recovery) affect persistence. |
| `knowledge.*` | [Wiki create, update and archive](#knowledge-policy-and-proposal-boundary) use `knowledge_create`, `knowledge_update`, `knowledge_archive` via `proposal.apply`. Claim and ObjectRelation have their own proposal types. Manual snapshot import uses `content.access.manage`. | These three retrieval policy actions are `wired_direct` with fail-closed ALLOW audit. [Search, brief and explain requests](../../server/src/modules/retrieval/contentRequests.ts) use `knowledge.retrieval.request`. [Feedback](../../server/src/modules/retrieval/feedbackReindexOperations.ts) and [owner/admin reindex](../../server/src/modules/retrieval/reindexJob.ts) use `knowledge.retrieval.feedback` and `knowledge.retrieval.reindex`. |
| `agent.config_update` | Registry only. Human `agent.update` and `agent.config.update` use `agent.definition.manage`. | The operation core forces a `PolicyDecisionRecord` for both commands (`force_record: true`, fail-closed ALLOW audit). No `agent_config_update` proposal. |
| `automation.create` | [Operation request](../../server/src/modules/systemActions/operations/registrationSteps.ts) and `enforceAction()` | For these three actions the outer commands combine [locked facts](../../server/src/modules/automations/configurationAuthority.ts) with principal, `action_id`, effective `trigger_origin` (`manual` for sessions) and `instructed_by_user_id`. They set `force_record: true`, include `operation_request_id` in audit metadata and require a decision record ID. Service `enforce()` uses the acting user, [action-specific context](../../docs/POLICY_AND_PRIVACY_BOUNDARIES.md#wired_direct-actions), no audit metadata and `force_record: false`. The [registry](../../packages/protocol/src/policy.ts) sets `audit_required: true` and **fail_closed** for all three on ALLOW. Blocking decisions stand even if audit fails. See [rollback and recovery](../modules/policy.md#audit-transactions-and-recovery). |
| `automation.update` | Configuration command and manager (`canManageAutomation`) or administrator stop-loss service path | **fail_closed** ALLOW audit. Ordinary updates leave the [stored snapshot](../../docs/POLICY_AND_PRIVACY_BOUNDARIES.md#policy-decision-tracing) unchanged. Reconfiguring a tick via `enableAutonomy()` replaces it under `automation.create`. |
| `automation.fire` | Manual command, scheduled admission and worker rechecks | The outer check uses the stored `trigger_type`. Service checks use the actual trigger and [fire responsibility](../../docs/POLICY_AND_PRIVACY_BOUNDARIES.md#automation-policy-preflight), with **fail_closed** ALLOW audit. The [queued intent](../../server/src/modules/automations/fireIntent.ts) carries a [hash](../../server/src/modules/automations/fireSnapshot.ts). Target handlers that write `automation_runs` store the execution preflight snapshot there. See [trigger and transaction boundaries](../modules/automations.md#trigger-model). |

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
- [Run-scoped grants](../../docs/POLICY_AND_PRIVACY_BOUNDARIES.md#run-context-isolation) authorize a summary independently of the [Space boundary rules](../modules/policy.md#cross-space-memory-reads). No `policies` row opens cross-Space access.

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
`reclaim_now`, `hold`, `release_hold`, `acknowledge_missing`, `restore_quarantine`
and `cleanup_quarantine` are person-only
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

Shared files: `file.write` protects uploads, additions and copies, `file.remove` protects `file.use.remove`,
`file.restore` and `file.purge`, and `file.storage.manage` protects `file.storage.quota.set` and
`file.storage.accounts`, which only the instance admin passes. A saved page without a file is deleted and
brought back under `source.item_update` (`source.item.remove`, `source.item.restore`). All are core registrations with
transactional audit; the use-sites decide each object. An Agent has `file.list` and `file.get` (`file.read`), `file.import`
and `file.add` (`file.write`), and `file.share.propose` (its own policy action, `files/shareProposals.ts`; it drafts an
owner-only `file_share` card). Their executors admit only the person's own direct turn in its own place, apply the Space's
model egress to every answer and replay, refuse writes from a restricted context, and never show a file to anybody new
(`files/agents.ts`, `agents/fileTurns.ts`). **fail_closed**. The scheduled purge acts on no person's command and
only on files whose time in the recycle bin is over. See [the module guide](../modules/files.md).

Annotations by an Agent: `reader.agent.read` protects `reader.annotation.list` and `reader.note.read`, `reader.agent.write`
protects `reader.annotation.add`, `reader.annotation.comment`, `reader.annotation.note` and `reader.note.organise`
(`reader/agentOperations.ts`). They admit the turn as the file actions do. What they write is private to the person and names
its Run, what they read leaves through `reader/agentReading.ts` with the Space's model egress held until the commit, and
nothing of the person's own is reached from a conversation that others read. **fail_closed**.

Questions about a PDF: `reader.question.ask` has its own policy action, and `reader.question.forget` and
`reader.answer.save` are under `reader.write` (`reader/questionOperations.ts`). They are a person's; no Agent has them. The document
gate, the model egress of the document's and the Personal Space and the consent of a Source connection
are asked in the transaction that queues the Run and again before it leaves (`assertReaderQuestionDispatch`). **fail_closed**.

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

Project work documents: `project.work_docs.write` (fail-closed) covers the Agent
capture tool and the human Operation Core commands (settings, structure,
organise, backfill with its cancel and resume, share, review, deprecate) and the Agent tools
`project.work_docs.edit`, `.settle` and `.confidential`, in the person's own attended turn. Releasing a held
document and lifting a mark (`document.release`, `confidential.lift`, human) need Project read access and
that the content or mark is the person's own; anyone else gets the hidden 404. `project.work_docs.read`
(best-effort) covers the Agent read-back tool, which records B11 detail reads.
The background given to a Run is authorized by the Runtime Context Gateway
(`authorizeWorkDocsHandoff`) and records the same B11 reads.
Capture refuses unattended effective origins in its executor (no approval
mapping). Organisation and backfill are private bounded ProviderTask Runs on a
frozen provider with run-basis spend, `claimBound`, no provider fallback and a
single attempt; each attempt rechecks Project activity, write access, the
setting, the job, the frozen provider and its credential. A retry or a later
backfill batch is admitted anew as a child of the turn or request it continues, only on the
account, model and runtime that one had (`executionIdentity.ts`). With a chosen Agent they are closed
managed Agent Runs (policy kind `project_work_docs`: read-only, no tool grant,
the first tool call ends the Run) on a frozen Agent and Profile;
`assertWorkDocsRunDispatch` repeats the same checks, the requester's right to
that Agent and Host, and Space egress before the launch, without fallback. See
[the owner guide](../modules/project-work-docs.md).
