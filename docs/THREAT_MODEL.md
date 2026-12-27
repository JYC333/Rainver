# Threat Model

Rainver manages personal, family, and team data and allows agents to run tools
and generate code. This document enumerates threats and the architectural mitigations
for each.

## Authentication and registration threats

**Scenario**: An attacker guesses a password, replays an invitation, or uses a
pending identity to reach product routes.

**Mitigations**:
- Email/password is normalized and validated at the Rainver facade; failures
  are generic and guarded by Better Auth limits plus bounded IP/normalized-email
  progressive throttling.
- The first account is restricted to `INSTANCE_ADMIN_EMAIL`; subsequent
  registration requires an invitation whose token is stored only as a digest.
- Registration intents reserve invitations, bind the pending Better Auth user,
  and complete Space provisioning under one PostgreSQL transaction. Pending and
  disabled users fail identity introspection. Stale reconciliation cannot undo
  a completed transaction.
- Invitation tokens are URL fragments and are cleared before the browser sends
  the first request, keeping them out of URLs, Referer values and request logs.

**Scenario**: OAuth or reset credentials leak through storage, logs, or an
over-permissive security UI.

**Mitigations**:
- Better Auth OAuth state/origin handling is used through explicit routes;
  provider access/refresh/ID tokens are scrubbed before persistence and Google
  profile updates cannot overwrite the Rainver profile.
- Sessions persist only a digest and user-facing session APIs expose safe ids
  and metadata, never raw cookie tokens or stored digests.
- Password-reset identifiers use Better Auth's hashed, single-use verification
  store. Public recovery responses are generic; manual reset links are returned
  only once to an authenticated instance administrator or the sole-admin local
  CLI. There is no mail delivery. Do not add a second token issuer.

---

## Threat 1: Cross-space memory leakage

**Scenario**: A user or Agent in Space A obtains Memory from Space B without authorization.

**Impact**: Privacy violation; exposure of family/team data to unauthorized users.

**Mitigations**:
- Ordinary Memory reads use the viewer's request Space. Runtime Context
  acquisition and Delivery check the Run against an explicit Space
  ([B4–B5](../.agent/BOUNDARIES.md#data-boundaries)). The
  [`space_boundary` rule](../server/src/modules/policy/decisionCore.ts)
  denies a mismatch when both `space_id` and `resource_space_id` are present.
- [Cross-Space exceptions](../.agent/architecture/SECURITY_AND_ACCESS_BOUNDARIES.md#8-intentional-cross-space-exceptions)
  have separate authority. For example, personal aggregated retrieval checks
  each source Space independently. Publication import creates a private copy
  from an authorized snapshot without granting live access to the source.
- The instructing user can grant a specific Run in a target Space
  [summary-only access](../.agent/architecture/SECURITY_AND_ACCESS_BOUNDARIES.md#8d-personalmemorygrants)
  to eligible private Memory in their Personal Space. [Runtime Context](../server/src/modules/runtimeContext/productionAcquisition.ts)
  acquires the `PersonalMemoryGrant` summary only during execution. Delivery
  requires a `local_runtime` destination whose sensitivity ceiling permits
  `highly_restricted` data. The
  [summary](../server/src/modules/runtimeContext/acquisitionRepository.ts)
  contains only aggregate metadata (count, types and latest update date).
  Only `normal` and `sensitive` entries outside Agent scope contribute.
  The summary excludes raw Memory text.
- Before Delivery, the [Gateway](../server/src/modules/runtimeContext/gateway.ts)
  locks the grant and verifies that the viewer is the grantor. It rechecks
  the target Space and Run, scope, mode, status and read expiry, and rejects
  any mismatch in the grant ID or regenerated summary. The grant authorizes
  neither external disclosure nor a derived write.
  [Egress approval](../.agent/architecture/SECURITY_AND_ACCESS_BOUNDARIES.md#8a-personal-memory-egress-approval)
  is separate.

---

## Threat 2: User memory leakage within a space

**Scenario**: An Agent exposes another member's Memory to an unauthorized audience in the same Space.

**Impact**: User-level privacy breach inside a shared household or team space.

**Mitigations**:
- [Memory creation proposals](../server/src/modules/memory/proposalRepository.ts)
  default omitted visibility to `private`. The [schema](../server/src/db/schema/memory.ts)
  requires an explicit visibility and defaults `access_level` to `full`.
- After active Space membership and applicable Project checks, the
  [content policy](../.agent/architecture/SHARED_SPACE_MEMORY_ISOLATION.md#access-model)
  gives the owner full access. For other members, `private` gives no ordinary
  access, `selected_users` uses the active grant's level, and `space_shared` sets
  a base level that a grant can raise. Summary access withholds the body.
- [Space oversight](../.agent/architecture/SECURITY_AND_ACCESS_BOUNDARIES.md#space-oversight-modes)
  can widen a Space owner's or admin's access even to private user or Project
  Memory. `highly_restricted` entries must be private and require `full`
  oversight for a non-owner. Agent scope must also be private. Its
  [person-facing reads](../server/src/modules/memory/memoryReadAuth.ts)
  remain limited to the Agent's owner even with oversight.
- Runtime Context uses the request identity as viewer and checks that the
  viewer owns the Run or instructed it. [Run invocation](../server/src/modules/runs/runtimeContextAttempts.ts)
  uses `instructed_by_user_id`, falling back to `owner_user_id`. Delivery
  revalidates retrieved Memory for that viewer against the live rows.
- The [Memory retrieval adapter](../server/src/modules/memory/retrievalAdapter.ts)
  excludes `agent` scope. The initial `memory_policy_json.readable_scopes`
  value (`user`, `project`) does not filter retrieval. Separate
  [Agent Memory delivery](../server/src/modules/memory/agentMemoryDelivery.ts)
  checks note audiences at dispatch and restricts Room-to-Room delivery to
  the same Project. See [Threat 3](#threat-3-prompt-injection-via-memory-content)
  for persona and retained-Project isolation.
- On paths that call [`recordReads`](../server/src/modules/contentAccess/audit.ts),
  successful reads enter `content_access_logs` only for active registered
  resources with a known owner other than the viewer. The owner can inspect
  the viewer and any supplied Agent and Run IDs. For same-owner reads,
  supplying Agent, Run and action IDs triggers separate attribution in
  `agent_data_read_logs` under [B11](../.agent/BOUNDARIES.md#memory-boundaries).
  [Room standing context](../server/src/modules/agentGroups/roomStandingContext.ts)
  delivers Agent Memory through the [identity prompt](../server/src/modules/agentGroups/agentIdentityPrompt.ts)
  without calling this audit service.

---

## Threat 3: Prompt injection via memory content

**Scenario**: Malicious content stored in a memory escapes into the agent's prompt and hijacks its instructions.

**Impact**: Agent takes unintended actions; policy bypass; data exfiltration.

**Mitigations**:
- Runtime Context labels retrieved Memory as `reference_data`. This helps the
  model distinguish data from instructions, but malicious text can still
  influence its response.
- The Room identity prompt is a separate path. It can include the current
  `agents.role_instruction`, the Agent's persona and notes whose source
  audience covers the current conversation's audience. These sections enter
  the prompt directly, outside Runtime Context's `reference_data` labeling.
  The renderer omits the role when the Agent's retained `access_project_id`
  and the Room's Project are both set and differ. In that case, dispatch
  also excludes the persona and admits only notes from this Room whose
  source audience covers the current conversation's audience.
- An Agent Run pins an `AgentVersion`. Runtime Context can include its nonblank
  `system_prompt` as the Agent's work guide (`delegated_instruction`). Acquisition
  omits the guide when the Agent's retained `access_project_id` and the execution
  snapshot's Project are both set and differ. The Delivery gateway rechecks
  isolation and verifies the guide's version and text against the Run.
- The Run, the Project's active instruction version and selected Skills can
  each supply additional instructions. [Threat 8](#threat-8-agent-self-modification--privilege-escalation)
  covers who can change the work guide.
- Creating or editing content through the Memory API and promoting Activity
  or external Source candidates to Memory require proposal approval.
  [ADR 0003](../.agent/decisions/0003-memory-proposal-flow.md)
  limits direct Agent writes to attributable, versioned changes and sets
  separate conditions for persona writes (§5).

---

## Threat 4: Malicious capability installation

**Scenario**: An Agent tries to gain execution authority through a catalog manifest or an imported Skill.

**Impact**: Unauthorized code execution or access to Host resources.

**Mitigations**:
- The [read-only catalog](CAPABILITY_SYSTEM.md#diagnostic-catalog) reports
  availability, counts, manifest summaries and Agent Roles. It grants no
  authority and never executes manifests. The
  [legacy capability lifecycle](../server/migrations/0004_remove_capability_layer.sql)
  and its install, update, enable and disable appliers have been retired.
- Rainver scans immutable [external Skill packages](CAPABILITY_SYSTEM.md#using-the-unified-skill-library)
  for risk at import. Delivery requires a reviewed package and an enabled
  binding for the effective scope. One Proposal can cover both. Import runs no
  scripts and installs no dependencies. Tool, script, hook and MCP declarations
  register nothing and confer no [System Action grants](#threat-5-unsafe-tool-execution).
- These controls govern Rainver Skill delivery and Tool authority, not files an ACP
  runtime writes directly. A runtime can create scripts in a read-write
  workspace; the built-in Host's namespace and the paired Host's machine-owner
  trust boundary constrain what those scripts can reach.

---

## Threat 5: Unsafe tool execution

**Scenario**: An agent invokes a destructive tool (`rm -rf`, `DROP TABLE`, `git push --force`) without authorization.

**Impact**: Data loss; irreversible state changes.

**Mitigations**:
- At [Run creation](../server/src/modules/runs/repository.ts), a supplied
  `scenario_tool_allowance` replaces the selected
  [AgentVersion](../server/src/db/schema/agents.ts)'s `tool_permissions_json.allowed_tools`.
  The [grant builder](../server/src/modules/systemActions/runToolGrants.ts)
  intersects the applicable allowance with Run declarations (`capabilities_json`)
  and registered `agent_tool` actions open to Agent actors. Plugin enablement,
  data consent and availability checks can narrow the set.
- If any grant survives, the builder adds `authorization.request` when
  registered, outside that intersection. It lets the Agent request review
  of an eligible denial. Run-specific filters still apply before persistence in
  `permission_snapshot_json.tool_grants`. For example, autonomous Runs
  drop the request and all other side-effecting actions.
- The [dispatcher](../server/src/modules/systemActions/systemActionDispatcher.ts)
  rejects calls outside the Run's granted, exposed actions. Gateway and
  Operation paths apply their respective policy and resource checks.
  [Agent Operations](../server/src/modules/systemActions/operations/actor.ts)
  also recheck the current actor, Run and persisted grant in the database.
  Prompt text grants no authority.
- In [`runtime.execute` requests](../.agent/modules/policy.md#wired-enforcement-points),
  Run execution and automation preflight omit both `tool_name` and
  `agent_tool_permissions`. For `agent.wait_for_results`, `agent.list_runs`,
  `agent.cancel_run` and `agent.message_run`, the Room dispatcher passes the System Action ID
  as `tool_name` via `declared_resource` but omits `agent_tool_permissions`.
  [`ruleToolPermission`](../.agent/modules/policy.md#stateless-engine-rules)
  makes no decision on any of these paths. `agent.delegate` uses `run.spawn_child`.
  System Actions neither authorize nor intercept direct Host shell commands.
- The Run's resolved `required_sandbox_level` is carried to its execution Host.
  Do not treat `runtime_policy_json.sandbox_required` as an active control: it
  is not a supported Profile option.
- [ACP normalization](../server/src/modules/runs/runtimeEventNormalization.ts)
  maps reported tool updates to [runtime events](../packages/protocol/src/runOrchestration.ts)
  (`tool_call_started`, `tool_call_completed`, `tool_call_failed`).
  The [general Run event writer](../server/src/modules/runs/actionEvents.ts)
  records System Action events (`action_invoked`, `action_completed`) on a
  best-effort basis. The dispatcher can reject an ungranted call before
  policy evaluation and emit only `action_completed`. For
  [`project.reading.read_public`](../server/src/modules/sources/publicOriginalRead.ts)
  and [`personal.account.read`](../server/src/modules/agents/personalAccountRead.ts),
  the executors write their own attempt-bound `action_completed` receipts
  before returning success. The dispatcher skips the duplicate success event.
  [Policy audit](../server/src/modules/policy/service.ts)
  depends on the decision and recording rules. Results may omit
  `policy_decision_record_id` or return it as null.

---

## Threat 6: Secrets / credential leakage to agents

**Scenario**: An agent reads `ANTHROPIC_API_KEY` or SSH keys from the environment or filesystem.

**Impact**: Credential theft; unauthorized external access.

**Mitigations**:
- `PathPolicy` checks Rainver-mediated folder and file operations. It does not
  mediate direct filesystem access by the ACP runtime: a read-write workspace
  can contain `.env` or other credentials that the runtime process can read.
- `credentials.secret_ref` — raw secrets are never stored in the DB.
- For `model_provider` Profiles, the upstream Provider key stays in the Server's
  Provider boundary; the runtime receives a short-lived proxy lease, not that
  key. A runtime's `runtime_native` login is different: its credential state
  lives on the execution Host and is available to that runtime under the Host's
  OS/namespace permissions. The Server Host account is shared by authorized
  Server-Runtime users; a paired Host's native account belongs to its owner.
- Provider spend and proxy use are authorized and recorded by the Provider
  subsystem; do not infer filesystem credential isolation from that audit.

---

## Threat 7: Sandbox escape

**Scenario**: An agent running in a sandbox accesses the host filesystem or network outside its declared workspace.

**Impact**: Host compromise; data exfiltration.

**Mitigations**:
- `validatePath()` (`@rainver/folder-read`) resolves paths for Rainver-mediated operations such
  as bounded folder reads. It does not constrain the ACP child process's own
  filesystem calls.
- The built-in Host's daemon constructs the Run namespace; the paired-Host
  trust boundary is the paired machine itself (ADR 0016).
- Only `read_only` narrows a daemon Run's workspace access. `worktree` and
  `one_shot_docker` do not add a daemon isolation layer. Do not treat those
  levels as stronger containment.
- A Task worktree is `git worktree add`, not a second clone of the repository.

---

## Threat 8: Agent self-modification / privilege escalation

**Scenario**: An Agent tries to change its work guide, memory policy or runtime settings to escalate its permissions.

**Impact**: Policy bypass; privilege escalation.

**Mitigations**:
- For ordinary Agents, `agent.update` edits `name`, `description`,
  `role_instruction` and `status` directly on the `agents` row. Edits limited
  to these fields leave the version unchanged. Versioned configuration edits
  through `agent.update` or `agent.config.update` and version restores append
  an immutable `AgentVersion` containing `system_prompt` and `memory_policy_json`.
  A separate mutable Runtime Profile holds deployment settings and
  `runtime_policy_json`.
- Pinning an `AgentVersion` fixes the Run's work guide. The Room identity
  prompt can still draw on the current owner-set `role_instruction`, the
  Agent's own persona and audience-restricted notes. [Threat 3](#threat-3-prompt-injection-via-memory-content)
  distinguishes this prompt content from Memory retrieved as `reference_data`.
- The public API reserves definition edits, restores and Runtime Profile
  writes for human users. Agents cannot call these commands as tools.
  For ordinary Agents, the owner can make these changes. For an unowned
  ordinary Agent, only an active Space owner or admin can do so.
- Managed Assistants (`system_assistant`) reject ordinary definition edits and
  restores. Only the personal Space owner, shared Space creator or Project
  owner can configure the corresponding Assistant's preferences, Runtime
  Profiles and [autonomous resources](../.agent/modules/agents.md#editing-autonomous-resources).
  `agent.assistant_settings.update` sets preferences without changing the
  version. A resource-only `agent.config.update` requires a matching
  `expected_current_version_id` and changes only validated `system_resources`
  in a new version. These permissions do not allow changes to the Assistant's
  core prompt or relaxation of hard policy.

---

## Threat 9: Approval bypass

**Scenario**: A memory or capability proposal is accepted without adequate review, or the approval workflow is skipped entirely.

**Impact**: Incorrect data enters long-term memory; unsafe capability becomes active.

**Mitigations**:
- The [Memory applier](../.agent/modules/memory.md#ownership-and-invariants)
  alone writes active Memory. It applies proposed changes only on acceptance.
  Direct paths are limited to bounded Agent writes under [B10](../.agent/BOUNDARIES.md#memory-boundaries),
  permitted owner actions and manual imports of user Memory snapshots
  published to the importing Space.
- `proposals` review fields (`status`, `reviewed_by`, `reviewed_at`), `proposal_approvals`
  rows, and `proposal.apply` PolicyDecisionRecords provide the audit trail (who, what decision, when).
- `required_approver_role` restricts who may approve high-risk proposals.
- The policy engine returns `REQUIRE_APPROVAL` for protected scope writes; agents cannot bypass this.

---

## Threat 10: Audit log tampering

**Scenario**: A compromised service deletes `content_access_logs`,
`policy_decision_records`, or `proposal_approvals` records to hide actions.

**Impact**: Loss of auditability; forensic gap.

**Mitigations**:
- Log tables are append-only by convention — no soft-delete columns, no update paths.
- Agents have no tool permission to delete log records.
- There is no export of these tables to an external immutable sink.

---

## Threat 11: PII / secrets in run logs

**Scenario**: Agent prompts or tool outputs contain PII or API keys stored verbatim in `runs.prompt` or Run event payloads.

**Impact**: PII exposure via log access.

**Mitigations**:
- `PathPolicy` keeps agents from reading `.env` files into prompts.
- `runs.prompt` is stored as the prompt that was sent. There is no
  column-level encryption of prompts or Run event payloads.
  `redactEvidenceText` scans some event text for a closed prefix set. That
  scan is not encryption, and it does not cover `runs.prompt`.
- There is no per-workspace `cleanup_after_days` setting. Log retention does
  not work that way.

---

## Threat 12: Workspace path traversal

**Scenario**: An agent constructs `../../instance/secrets/key.pem` to read files outside its workspace.

**Impact**: Secrets or system file access.

**Mitigations**:
- `validatePath()` (`packages/folder-read/src/pathPolicy.ts`) resolves the path and checks it stays inside the root (`isInside`) — any traversal attempt raises `PathPolicyError` before the filesystem is touched.
- Forbidden lists catch common targets: directory names (`.ssh`, `.aws`, `.gcp`, `.azure`, `credentials`), `instance/secrets` and `config/secrets`, `.git/config`, file names (`.env`, `id_rsa`, `id_ed25519`), `.pem` / `.key` suffixes, and script suffixes on writes.
- Server-managed Folder roots must stay under `WORKSPACE_ROOT` (`workspaceRoot` in `server/src/config.ts`); attaching an existing external directory is available only on a paired trusted Host. Cross-space Folder access returns the same not-found error as a missing Folder.

---

## Layered defense summary

| Layer | Mechanism |
|---|---|
| Space isolation | [Space-scoped reads and separately authorized exceptions](#threat-1-cross-space-memory-leakage) |
| User isolation | [Membership, Project scope, visibility, grants, oversight and sensitivity](#threat-2-user-memory-leakage-within-a-space) |
| Agent permissions | [Persisted Run grants and call-time checks](#threat-5-unsafe-tool-execution), [viewer checks](#threat-2-user-memory-leakage-within-a-space) and [Agent Memory audience and Project limits](#threat-3-prompt-injection-via-memory-content) |
| Write gating | Proposals module + Proposal + approval/apply gate |
| File access | `validatePath()` (`@rainver/folder-read`) |
| Credential access | `credentials.secret_ref` (no `CredentialAccessLog` table) |
| Capability and Skill controls | [Read-only catalog, external Skill review and scoped bindings](#threat-4-malicious-capability-installation) |
| Audit trail | `content_access_logs`, `proposal_approvals`, `policy_decision_records`, Run tool-call events |
