# Agent Runtime Authority

Rainver separates Agent definition, runtime deployment, and bounded provider
work. Each has one authority; none is a fallback for another.

## Agent definition: `AgentVersion`

`agent_versions` owns immutable Agent behavior and constraints: prompt and its
provenance, risk and maximum duration, context and memory policies,
capabilities, tool permissions/policy, output policy/schema, and scheduling
configuration. Publishing a version does not clone, rewrite, or select a
runtime Profile. AgentVersion has no runtime key, ModelProvider/model binding,
or runtime configuration/policy fallback.

## Deployment: `AgentRuntimeProfile`

`agent_runtime_profiles` is the mutable, Agent-scoped deployment authority. A
Profile identifies the ACP `runtime_key`, execution Host, installed copy,
workspace mode/location, backend mode, optional ModelProvider/model granted to the Space,
and narrowly scoped runtime options. Each Agent is provisioned with one
enabled default Profile. `agent.create` and `agent.role.instantiate` accept an
optional `runtime` (`AgentInitialRuntimeSchema`): that choice becomes the
default Profile, on a managed workspace, through the same validation as any
Profile write and in the creation's transaction. It replaces the Space
template for that Agent only, and it may name only a service of the Space the
Agent is placed in and a Host the person may use. Without it and with no Space
provisioning template, the product
default is the Server Runtime's managed OpenCode copy using
`backend_mode = runtime_native`.

The two backend modes are explicit:

- `runtime_native`: the runtime uses the login/configuration on that execution
  Host; no ModelProvider binding is stored.
- `model_provider`: a Profile selects a Space-selectable Provider and model.
  The server authorizes the spend and issues a short-lived proxy lease;
  upstream credentials never enter a runtime process.

Either backend mode is valid on either Host kind. `model_provider` is **not**
Server-only: the dispatched Run is handed a lease URL, never a key, and
`hostProviderProxyBaseUrl` resolves that address for a paired Host from its
per-host override, the instance-wide external proxy URL, or the control-plane
address plus the proxy port. The host daemon's bound-run environment filter
(`filterAmbientEnv`) keeps a paired machine's own
vendor keys from displacing the binding. What `model_provider` may not be is
*unbound*: a Profile with no execution Host, workspace mode and installation
has nothing to hand the lease to, and admission refuses it.

A Provider is selectable in a Space through exactly one mechanism: an enabled
`model_provider_space_grants` row for that Space joined to an enabled Provider.
A Provider owned by another Space and never granted is not selectable on a
Profile or on the Space provisioning template, whatever else the caller knows
about it.

The optional Space runtime default is a provisioning template for future
Profiles only. Dispatch does not consult it. Updating it never rewrites an
existing Profile. Disabling or ungranting the Provider it names does not
rewrite it either: the template keeps its selection, the read model reports
`state = "needs_repair"` with a reason, and Agent creation fails with the
`space_runtime_default_needs_repair` error naming the selection and the repair
rather than a Profile-level "provider is not selectable". Writing the template
back to `runtime_native` is the repair and the reset — absence of a row and an
explicit native row mean the same product default, so there is no separate
delete endpoint. The Server Runtime is instance-wide; a paired Host's native
account belongs to its owner. The UI must disclose the shared-account semantics
when the Server copy is signed in to a paid account.

What that default is right now has one answer, which creation binds to and
`GET /api/v1/agents/runtime-default/target` shows
(`SpaceAgentRuntimeDefaultTargetSchema`): the runtime, service and model, and
the installed copy. Only `ready` names a copy. While Rainver installs or
upgrades the runtime the state is `preparing`, even though the Host may still
report the older copy; `failed` and `not_installed` wait for an instance
administrator. `agent.create` and `agent.role.instantiate` then differ by what
the caller sends:

- `runtime` names a source of its own. It is held to the same rule as a
  Profile: the copy must be installed, and a pending one is refused.
- `expected_default_runtime` is the default the person was shown. The server
  refuses with 409, and writes nothing, when the default is now another
  (`space_runtime_default_changed`) or its runtime is not installed
  (`space_runtime_default_not_ready`). It cannot be combined with `runtime`
  (422).
- Neither keeps the automatic path for existing callers: the default as it
  stands is applied, and the Profile may wait for an installation in progress.
  Such an Agent cannot talk until that has finished.

A standard Agent's identity is reusable across Projects. A Location Profile
belongs to its Location's Project; Conversation candidate selection compares it
to the Session Project. Setup passes that Project into canonical Profile
admission, which requires Project writer and Agent-link authority in addition
to the existing Host-owner gate. Choosing a new Project's Profile never
replaces the default Profile or another Conversation's binding. Dispatch and
retry continue validating Location ownership against the current Run.

### Checking and trying a model source

`runs/runtimeTrial.ts` answers two different questions about an unsaved Profile
draft, for whoever may write the Agent's Profiles
(`/api/v1/agents/:agentId/runtime-trials`, DTOs in
`packages/protocol/src/runtimeTrials.ts`).

Before an Agent exists the same four routes answer at
`/api/v1/agents/new/runtime-trials`, with `project_id` when a Project is
chosen. They act in the Space the creation would be placed in
(`resolveContentCreationContext`) and need the right to create there. No Agent,
conversation or draft is stored for them. Metering, limits and results are the
same; all of a person's not-yet-created Agents share one running trial.

- `GET .../check` is free. It reads the database and the Host's last report and
  contacts neither the Host nor a vendor. It returns what is ready, unknown or
  failed for host, authorization and model, the exact source, who may be
  charged, and a fingerprint over every fact it read (Host online state is not
  one of them).
- `POST .../runtime-trials` is the person's explicit, possibly paid act. The
  fingerprint they were shown must still hold (409 otherwise). It sends one
  fixed message over the normal launch frame. A service goes through the normal
  proxy lease, authorized as that person's own spend, pinned to the chosen
  model, `model_only` (inference requests alone, no hosted provider tool), and
  revoked at the end. It is metered to them as `task = "runtime_trial"`. The
  lease and the usage row name no Agent, Run, conversation or Project, because
  usage visibility follows an Agent first and would show a private trial to
  whoever sees that Agent's usage. A native source's use is not metered by
  Rainver.

The trial is no Run. It writes no `runs`, session, message, Memory or Artifact
row and carries no Project, Agent instruction, work surface, account or tool.
It uses a one-off CLI profile in a launch directory the Host deletes (B68), in
a read-only namespace on the Server Runtime. The first permission request or
tool call ends it as a failure (`runs/toolFreeController.ts`, shared with the
[work-document Agent Run](../modules/project-work-docs.md), which is an ordinary
Run on the chosen Profile).

It passes only on a finished, non-empty generation with evidence of who wrote
it (`proxy/generationEvidence.ts`, `runs/trialModelEvidence.ts`):

- **A service.** The proxy reads the model named in the answer of a successful
  inference request on this lease. A model list, a token count, another HTTP
  success or an unfinished stream is no generation.
- **The Host's own account.** Only Claude Code passes on the vendor's own name
  for each message (`_claude/model`). Codex's adapter repeats the configured
  model and OpenCode names none, so their trials end `unverified`.
- **Comparison.** `claude-sonnet-4-5` is not `claude-sonnet-4`. Only a release
  date and the listed aliases count as the same model. Names that differ only in
  punctuation, or in a date or suffix one side leaves out, stay unconfirmed,
  under one prefix or two (`anthropic/claude-sonnet-4.5`,
  `anthropic/claude-sonnet-4-5-20250929`). So does one model name under two
  vendor prefixes (`a/x`, `b/x`). A Claude name without a prefix (`claude-…`, or
  Claude Code's own `sonnet`) is Anthropic's, for a service as for a Host's
  account, so `google/claude-sonnet-4-5` does not confirm it; other names take a
  prefix freely (`MiniMax-M2`, `minimax/minimax-m2`). Plainly different names
  (`a/gpt-5`, `b/claude-sonnet-4`), or two different dates of one model, are a
  replacement.

The configured model, the runtime's own default and session metadata are never
evidence. A different model, or a reported fallback, fails as `model_replaced`;
a real reply nobody names ends `unverified` (`model_unconfirmed`), neither a
pass nor a failure. A service is taken at its word: one that echoes the
requested name cannot be told from an honest one. Failures name a stage (host,
authorization, model, request), and `may_have_spent` says whether the message
may already have left. A request the proxy itself refused is reported as
Rainver's (`request_not_allowed`), not the service's. One trial runs at a time per person and Agent, for at
most two minutes. Results live in that server process for ten minutes, are
readable only by their starter, and stop counting once the fingerprint differs.

**Leaving.** A start may name its `holder`, the form that waits for it.
Starting the same trial again joins the running one and adds a holder. `DELETE
.../runtime-trials/:id` without `holder` is the person's Stop and ends it for
every form. With `holder` it gives up that form's part: the trial ends when no
other holder is left, else the answer is `still_held`. Only the starter can do
either. A trial being stopped cannot be joined (409 `runtime_trial_busy`). The
web panel leaves when it unmounts, when the Space changes and on `pagehide`,
always in the Space, Project or Agent the trial was started for; a start
answered after the form is gone is left then. It then says whether the message
had already been sent, because stopping does not take back a charge. After the
account on the browser changed, nothing is stopped or told. What cannot reach
the server (a tab closed before the start was answered, a lost answer) ends at
the two-minute limit.

Reuse / Dependency Check: launch frames, `RemoteWsCliCommandExecutor`, the ACP
controller, `buildRemoteProviderBinding`, the proxy lease and credential-spend
gate are reused. No new dependency or external option: this is domain logic
over those mechanisms.

### Profile option bags

A Profile carries two narrowly scoped option bags, and a key has exactly one
authoring authority between them:

| Bag | Authors | Read by |
|---|---|---|
| `runtime_config_json` | `tools`, `tool_ids`, `supports_live`, `supports_dry_run` | route candidate filtering |
| `runtime_policy_json` | `allow_permission_bypass` (a runtime's `permission_bypass_policy_key`) | CLI command rendering |

Admission refuses a key stored in the bag that does not author it, so no reader
resolves the same key from two bags by precedence. Everything else in either
bag is runtime-specific and belongs to whichever the author chose. Neither bag
may carry credential material, or shadow runtime identity or an immutable
AgentVersion constraint, at any depth; `RuntimeProfileOptionsJsonSchema` in
`@rainver/protocol` is the single implementation of that rule, parsed at the
route boundary and again in repository admission rather than re-walked.

## Runtime definitions and execution

`runtime_key` resolves through the code-owned runtime registry to an
`AgentRuntimeDefinition`; it is not a database identity. Only implemented ACP
definitions are selectable Agent runtimes. OpenCode, Claude Code and Codex CLI
all use the same Rainver `AcpRuntimeAdapter` and `AcpController`. The execution
Host daemon resolves and launches the installed copy. There is no private
Server Agent loop and no `model_api` Agent runtime.

Bounded model requests remain in the Provider subsystem. Incidental work such
as query rewriting or reranking uses its ProviderTask/policy/usage records
without a Run. A bounded operation that needs Run-level lifecycle or
attribution uses a `provider_task` Run linked to ProviderTask control,
delivery and snapshot records.

## Run authority and snapshots

`runs.execution_kind` determines the valid shape; `run_role` remains an
independent execution/coordinator dimension.

| Run kind | Agent / version | Runtime Profile and key | ProviderTask refs |
|---|---|---|---|
| `agent` | required | selected Profile and runtime key required; Profile snapshot is stamped before dispatch | absent, except for separately ledgered incidental subcalls |
| `provider_task` | absent | absent | required for the formal bounded operation |

[ADR 0022 §3](../decisions/0022-acp-runtime-authority-and-schema-epoch.md#3-run-shape)
requires immutable runtime and policy snapshots for Agent Runs. Editing a live
[Profile](../modules/agents.md#agent-runtime-profiles) does not itself rewrite
historical Runs. An Agent Run resolves its AgentVersion and Profile independently.
AgentVersion supplies no deployment fallback, and there is no Host-global
Provider fallback.

**Current dispatch path.** An undispatched Run may lack a Profile snapshot.
On the default Agent path, [`routeRun`](ROUTING.md#durable-decision-and-failure-behavior)
writes the selected Profile id, runtime key and a snapshot of the selected
candidate's deployment inputs to the Run after all routing checks pass.
Dispatch requires the selected Profile, runtime key, Host and matching snapshot.

**Retries.** The Supervisor requeues the same Run row for a new attempt.
Requeueing alone guarantees neither rerouting nor a configuration change.
A later successful `routeRun` can overwrite `runtime_profile_snapshot_json`
on that row. Even when [reusing a decision for the same attempt](ROUTING.md#scoring-and-retry),
routing looks up the saved Profile id among currently eligible candidates and
fails closed if it is absent. The Run field therefore cannot serve as a
permanent snapshot archive for each attempt.

**Pinned Conversations.** Changing the Host or Primary Workspace requires a
new Conversation. Routing applies the binding's persisted backend mode,
Provider/model, runtime configuration and policy to the matching candidate.
It rechecks eligibility, including the [bound Provider](../modules/provider-policy.md#agent-runtime-profile-model-binding)
and credentials where applicable. A Host thread alone does not imply this
binding.

For a bound Agent in an initialized Conversation, a current thread is a
non-delegated Conversation thread in `active` or `session_reset` state (or the
owner's shared `direct` thread for a direct chat outside a Project, where each
chat still keeps its own frozen backend snapshot).
With a current thread, admission cannot substitute another Profile.
Configuration-only Profile edits and backend edits leave the snapshot pinned:
ordinary turns never silently move billing between Host accounts and Model
Providers. Preflight reports a CLI or installation change without modifying the
binding, and blocks when a CLI type change also changes the backend or when a
pinned ModelProvider is no longer eligible in the Space.
Only authorized admission paths that call `rebindConversationRuntime` apply
a CLI copy change (preserving the frozen backend for another installation of the
same CLI, and refusing an unconfirmed CLI-type + backend change). Switching a
started Conversation to the Profile's current backend requires a person's
explicit confirmation (`adopt_backend` on `conversation.session_config.save`,
refused for Agents and refused if the Profile moved since it was shown).
In-flight Runs must settle and the installation (and Provider, if bound) must be
usable on the same Host and Primary Workspace. A confirmed switch updates the
snapshot, resets or replaces the idle thread so no earlier vendor session is
resumed, clears stale model selections while keeping non-model options (or all
selections on a CLI type change), and preserves files and conversation history.
Choosing another model of the same bound service is a conversation setting, not
a profile edit: the profile model remains the default, and the next message of
that conversation uses the selected model for its ACP session, proxy lease and
attribution. A model the service does not offer is refused. An in-flight run
keeps the model it started with.
A person can also move that one OpenCode conversation from the bound service to
a free model the installation's blank probe lists and the same copy prices at zero, or
back, without editing the profile. The switch is explicit, refused while a run
is in progress, and resets only that Agent's vendor session. The snapshot
becomes `runtime_native` with no provider, so the next turn does not take a
provider lease. Switching back names the service that was shown (`provider_id`).
If that service is no longer the one the confirmation would bill — the profile
now points at another service, including one that offers the same model name —
the confirmation is refused and the person refreshes. A conversation already
bound to a service stays on that service; this switch does not retarget it.
Permission for the named service is checked again either way. The chosen service
model is the session selection and is attributed to that service. An ordinary
save after the free switch may change mode or choose another free model this
copy still offers. An empty or mode-only save keeps the explicit free model. It
does not drop that model and run the runtime default, and it does not accept a
model this copy no longer prices at zero or this host no longer offers. A Host
that reports no prices offers no free model. The next Room turn, direct
chat and delegated run use that model only while it is still offered; otherwise
the turn does not start, and the person can choose another free model in
Conversation settings or switch back. An Agent cannot submit this switch. A
conversation that started on the CLI's own account is unchanged until the
person makes that switch.

If the binding exists but there is no current thread, `rebindConversationRuntime`
returns without changes. On reinitialization, if the primary `request.runtime`
selects that Agent and reaches `assertImmutableSelection`, the check returns
HTTP 409.

If that Agent appears in `additional_runtimes` instead, a non-null
`runtime_profile_id` must match the binding. Any selection added automatically
when restoring that participant uses the bound id. With `null`,
`resolveRuntime` finds an enabled Profile matching the Agent, Host, Primary
Workspace, CLI and installation or creates one. After validation, `bindRuntime`
refreshes the snapshot even if the CLI is unchanged. In the `null` case it
can also replace the bound Profile id, despite the comment in
`executionContextService.ts` that Profile identity stays pinned.

Project Research stage executions are ordinary Agent Runs pinned to the
provisioned research Agent's Profile. Its bounded incidental provider calls
remain ProviderTasks. Native Automation and deterministic Workflow Action
results retain their owning Automation/Workflow lifecycle rather than gaining
synthetic Agent Runs.

## Policy and credentials

AgentVersion constraints define what the Agent may do; Profile settings define
where and how its ACP runtime is deployed. Live Space membership, provider
eligibility, Host trust, workspace isolation, credential-spend policy and
System Action authorization may narrow the effective request. A runtime choice
cannot grant tools or weaken policy. Run snapshots and the route decision
record the effective execution selection and its source.

Provider API keys are resolved only in the server/provider boundary. ACP
runtimes use either their Host-local native login or the lease-based Provider
proxy path. Never pass provider secrets through ambient variables, CLI
arguments, or persisted runtime options.

## Source of truth

- Schema: `server/src/db/schema/agents.ts`, `runs.ts`, and ProviderTask schema.
- Profile admission and the single Profile row writer:
  `server/src/modules/agents/runtimeProfileAdmission.ts`.
- Agent/AgentVersion provisioning and the Space template:
  `server/src/modules/agents/repository.ts`.
- Request contracts for Profile and template writes:
  `packages/protocol/src/agents.ts`.
- ACP registry and adapter: `server/src/modules/runtimeAdapters/`.
- Route selection and persisted decision: `server/src/modules/routing/`.
- Run creation, snapshotting, and execution: `server/src/modules/runs/`.
- Bounded model calls and spend authorization: `server/src/modules/providers/`.

See [ROUTING.md](ROUTING.md), [RUNS_AND_OUTPUTS.md](RUNS_AND_OUTPUTS.md),
and [runtime-adapters.md](../modules/runtime-adapters.md) for the corresponding
execution details.
