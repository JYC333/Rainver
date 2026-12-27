# Module: Agents

## Purpose

Define AI Agents as product-level actors, separate from their owner and from
the ACP runtime that executes them.

## Three-Way Separation

```
AgentVersion        — immutable behavior and constraint authority
AgentRuntimeProfile — mutable runtime/backend/Host deployment authority
ACP runtime         — external Agent loop launched by a Host daemon
ProviderTask        — separate bounded server-side model invocation authority
```

See [`runtime-adapters.md`](runtime-adapters.md) for the ACP registry and
execution boundary.

The access resolver places user-created standard Agents (including Role
instances) in the selected Project's Space with `visibility=space_shared`,
or privately in Personal Space when no Project is selected. For a
[reusable Agent](#reusable-agent-identity-and-project-boundaries), the selected
Project sets `agents.access_project_id` for content and policy, while
`agents.project_id` stays NULL. Visibility does not select a deployment.
Sessions and Runs retain their own Project context. System-managed Agents
are derived system resources and keep their declared scope. Managed
Assistants retain `agents.project_id` where Project-owned.

## Owns

- `Agent` ORM model and CRUD
- `AgentVersion` model (immutable Agent behavior/constraint snapshot per Run)
- `AgentRuntimeProfile` model (Agent-scoped runtime/backend/Host deployment)
- Agent roles — read-only file specs in `catalog/agent_roles/<key>/role.yaml`
  (NOT runtime objects), served by `server/src/modules/agentRoles/routes.ts` with
  copy-on-create `POST /api/v1/agent-roles/{id}/agents`
- `Run` rows persisted through `PgRunRepository` (`server/src/modules/runs/repository.ts`: queued work, lifecycle, delegation links)
- Built-in role catalog (factories; concrete system agents are provisioned on demand)
- Agent seeding and product-level agent configuration

### Project Research execution defaults

Project Research provisions or reuses a space-scoped
`agent_kind="system_research"` Agent and its selected AgentRuntimeProfile.
The Profile is pinned by the screening rules' Source post-processing Runs and
names the provider/model the queued stages run on; the Agent backs every
research pass's WorkflowExecution coordinator Run and the synthesis-only
snapshot's Agent node. Those are ordinary ACP Agent Runs. Monitoring
comparison, synthesis and critique are bounded `provider_task` Runs that select
no Agent or Profile, and question refinement remains incidental ProviderTask
work. Research does not introduce a server-managed Agent loop.

OpenCode supports either the login held on its execution Host or a
ModelProvider-backed Profile. Provider mode materializes a Run-scoped
`opencode.json` pointing at the expiring provider-proxy lease. Raw provider API
keys never enter the runtime process.

## Agent Role Model (factory → instance)

```
Agent role           — reusable factory; a catalog file spec; NOT a runtime object
    → role version       — the spec's config, exposed read-only as its single version
        ⇒ (copy-on-create)
Agent                    — the runtime instance
    → AgentVersion           — immutable prompt/policy/base config snapshot
    → AgentRuntimeProfile    — mutable named runtime binding; snapshotted onto each Run
```

Rules:
- A **role is a factory**, never executed. No `Run` / model-call path reads a
  role spec.
- **Agent behavior always comes from** `Agent.current_version_id` →
  `AgentVersion`; runtime deployment is independently selected from the Agent's
  `AgentRuntimeProfile` rows.
- Every Role keeps its system prompt and policies in one
  `catalog/agent_roles/<key>/role.yaml`. A key of the form `<plugin_id>.<role_key>`
  scopes discovery and creation to active Projects where the plugin is available.
  Role prompts have no active Prompt Registry assets.
- Creating an Agent from a role **copies** the role's prompt and config into a
  new `AgentVersion` (copy-on-create). The `agents` table records role
  provenance columns; the role is never used to assemble runtime config.
- **Role updates never mutate existing Agents.** Changing a catalog spec has no
  effect on already-created agents.
- A Role's optional `version` (default `v1`) names its release: the role version
  id is `<key>:<version>` and is stored on new Agents as `source_role_version_id`,
  so provenance shows which release an Agent copied.
- A Role may supply initial autonomous Skills and Data Packs in
  `context_policy.system_resources`. AgentVersions retain stable resource
  keys and ids. A new Run resolves the current eligible publication
  ([runtime-context](runtime-context.md#role-system-skills-and-data-packs)).
- **Version objects are immutable runtime snapshots.**
- No role inheritance, no runtime merging, no dynamic parent-role lookup.
- Allowed create-from-role overrides apply to the copied `AgentVersion` only:
  `name`, `description`, `schedule_config_json` (merge), and `system_prompt`.
  Runtime/backend selection is provisioned independently as a default Runtime
  Profile; it is not copied from AgentVersion.
- Allowed create-from-role overrides apply to the copied `AgentVersion` only and are
  **safety-clamped** server-side in the agents module: a memory override can never grant
  `writable_scopes` or drop `requires_proposal`; an output override can never expand
  `allowed_output_types` beyond the role ceiling, drop `proposal_only`, or drop a
  `required_run_outputs` entry; a context override can never expand `allowed_input_contexts`
  (and `default_input_contexts` is clamped to that ceiling). The same clamps apply to the owner
  config edit path.
- The [built-in Roles](#built-in-roles-no-built-in-concrete-agents) include
  five public reusable Roles, the internal `personal_assistant` seed for managed
  Assistants and the Project-scoped plugin Role `phd_application.assistant`.
- **Output policy uses `allowed_output_types`** (never a misleading `default_outputs`/`allowed_outputs`).
  The set is a ceiling; the model selects which output(s) to emit per run
  (`classification_mode: model_selects`), bounded by `allow_multiple_outputs_per_run` /
  `allow_multiple_outputs_per_activity`, with `required_run_outputs` and per-type
  `default_review_mode`. Durable changes are proposal-only (`proposal_only: true`).
- **Context policy uses product-level `allowed_input_contexts` (ceiling) + `default_input_contexts`**
  (enabled start set); the assistant narrows/selects within the ceiling at run time.
- **Chat is a queued Run, not a naked DirectChat.** A chat turn persists a user
  message and a queued Run, returns `chat_turn_accepted.v1`, and is executed by the
  `agent_run` worker. Clients follow the canonical RunEvent SSE stream until the
  worker-published `chat_completed` event, then read the durable assistant message. The
  request route never invokes a runtime adapter directly. Chat is not backed by a single
  space-wide default Assistant identity: a Room resolves a per-speaker,
  per-recipient host thread and vendor session (`modules/rooms.md`), so which
  Agent and runtime a turn runs against remains a per-conversation, per-user
  choice without making the Room session a vendor-state authority.
  Stops share `runs/executionControl.ts`; terminal cleanup shares the durable
  `composition/runSettlement.ts` ledger. Recovery has one background owner outside
  the job lanes. Missing local process state never confirms a persisted Host
  launch's exit, and finalization contention defers completion without another
  model attempt. See [RUNS_AND_OUTPUTS](../architecture/RUNS_AND_OUTPUTS.md).

  The internal `personal_assistant` seed supplies system-owned
  `system_assistant` Agents (`owner_user_id` NULL), hidden from ordinary Agent
  CRUD. Two partial unique indexes allow at most one active Assistant per
  scope.

  - **Space** (`uq_agents_system_assistant_per_space`, `project_id IS NULL`).
    Reading [personal Assistant](#account-personal-assistant) model options
    only looks up the existing Agent. Sending a personal message or saving a
    model choice via Web or WeChat can provision it in the account's personal
    Space. Space-level provisioning sets the Space's
    `agent.default_assistant.settings` pointer to this Agent. Project
    provisioning leaves that pointer alone.
  - **Project** (`uq_agents_system_assistant_per_project` on
    `(space_id, project_id)` where `project_id IS NOT NULL`). Opening a Conversation
    draft in a Room missing its manager creates or reuses the Project's
    `<Project name> Assistant` as the immutable manager. Dedicated
    [PhD Application setup](#adopting-a-new-role-release) provisions the
    mainline manager during Project creation alongside a separate Role member.
  - **`agents.project_id` is `ON DELETE NO ACTION`.** Projects are
    archived, never deleted. Do not delete the Project's Assistant. Archive
    it: a non-`active` status frees the partial-unique slot. The row owns
    Run and token-usage history.
  - Reconciliation refreshes the Assistant's name after a Project rename.

  **Seed reconciliation.** The first version carries
  `agent_versions.follows_seed_key = 'personal_assistant'`.
  [Resource-only edits](#editing-autonomous-resources) copy the current
  marker to the new version. Before comparing or publishing seed content,
  the repository preserves the current `context_policy_json.system_resources`
  if present, including empty lists. Otherwise the seed supplies the policy. A matching marker
  allows a new version only if the resulting content differs. Reconciliation
  marks an unmarked version only on an exact match and leaves divergent
  unmarked versions and other seed lineages untouched. Identity and runtime
  profiles can still be reconciled independently of a version change.

  At startup and every 24 hours, the scheduler calls
  `reconcileSeedFollowersForAllSpaces` with a configured database. It selects
  only active Project Assistants whose current version follows
  `personal_assistant` and whose Project has an owner and `deleted_at IS NULL`.
  It reconciles as that owner, logging and skipping individual failures.
  Space-level Assistants and unmarked versions are outside this sweep.

  **Run admission.** `runs/repository.ts` rejects a managed Assistant unless
  the internal caller sets `allow_system_assistant: true`. Examples include
  Room-backed Agent Group dispatch, personal turns after account and Session
  checks, and unattended Gmail application updates in a private Project
  conversation after `project_now` checks the Project's own Assistant.
  Ordinary direct chat excludes managed Assistants. The flag grants no
  access to a Project, Session or runtime.

Room-backed execution has one additional, deliberately narrow access path for
private or `selected_users` specialist Agents. `room_agent_access_grants` is
evaluated only when the Agent Group carries the matching `room_id`, the Agent
is an active Room roster member, and the requesting user is an active member of
that Room. It does not alter `contentReadSql`, ordinary Agent list/detail APIs,
Project visibility, or non-Room Run authorization. A grant is revocable and is
always rechecked at dispatch and Room runtime-context setup; Run snapshots
preserve history after a specialist or human member is removed.
- **Assistant preferences are a soft layer, never policy.** The
  `agent.default_assistant.settings` setting
  (`GET`/`PATCH /api/v1/agents/default-assistant/settings`, with
  `?project_id=` naming a Project's Assistant, otherwise the Space's own) holds
  response style, verbosity, default context toggles, default project, and
  proposal style, in one row per Assistant (`settings.scope_type` `space` or
  `project`). Reading needs Space membership, or reading the Project; the
  response carries `scope`, `project_id` and `can_configure`. Writing is
  `canConfigureAssistant` (`agents/agentAccess.ts`): the personal Space's
  Assistant is its person's, a shared Space's is its creator's by
  `spaces.created_by_user_id` (another owner/admin is refused), a Project's is
  its owner's by `projects.owner_user_id`. Nothing transfers this authority.
  `default_project_id` must name an active Project of the same Space the
  configurer can read, and for a Project's Assistant that Project itself. These shape default UI/context behavior only — they are never merged into the
  immutable `AgentVersion` and can never loosen the hard tool/runtime/output/memory/safety policy
  or edit the core system prompt. Per-invocation selection stays dynamic through
  Runtime Context typed acquisition, Delivery, and safe Invocation Snapshot and
  never mutates an `AgentVersion`.
- **Roles do not select a runtime or model.** New Agents receive a default
  Runtime Profile from the creation's own `runtime` when the person chose one,
  else from the Space provisioning template when present, otherwise
  Server Runtime + OpenCode + `runtime_native`. See
  [Creating an Agent](#creating-an-agent-one-flow).

## Agent Runtime Profiles

The Project model settings, Room defaults and direct Chat use the conversation
backend catalog to label runtime choices with the tool, device, installation
and any applicable model or folder name. Project and Room settings select a
runtime independently of the conversation workspace, so their catalog omits
folder names. The Project editor requires a concrete model. It can suggest the
viewer's last confirmed model on the same execution instance from their own
successful conversation in this Project, if that instance and model are still
offered. The suggestion only takes effect on Save. Room settings still take
precedence for new Room conversations.

`AgentRuntimeProfile` is the mutable deployment binding under an Agent. It lets
an Agent keep its identity, prompt and constraints while selecting an ACP
runtime, backend mode, execution Host/installation and workspace.

A profile may also be host-bound with `execution_host_id`, a `workspace_mode`,
and a pinned `runtime_installation`. `location` mode provides a default
Folder through `workspace_location_id` and requires the Agent's Project context.
`managed` mode stores no default Folder and lets the daemon derive a private workspace per Agent
× Room or direct owner. An ordinary Server Agent Run may also have neither a
Conversation thread nor a Location: its CLI state uses a stable Agent scope,
while the daemon gives each Run a private temporary working directory. The
selected host and installation are
validated against the caller's ownership and the daemon's reported
capabilities. A Room conversation or Task with its own workspace uses that
workspace with an eligible Profile on the same Host. Host-bound profiles do not require a server ModelProvider or
server runtime-tool installation: the paired host owns the CLI login and
runtime process. For input admission, an unbound Host-owned ACP profile uses
the installation's initialize prompt capability as the image authority; a
Provider-bound profile requires the conservative runtime/Provider-model
intersection. Room and direct chat dispatch apply the profile's owner-only
trigger and record the real Agent id on the remote Run.

A profile is the runtime an Agent runs on, not the Agent. What the CLI
remembers on that machine belongs to the Agent and its stable execution
container — Agent × Conversation, Agent × owner for direct chat, Workspace
Location, or the Agent itself for a Server Run without either ([`hosts.md`](hosts.md)).
This keeps sessions resumable without sharing CLI state between Agents or
Rooms. A no-Location Server Run's working directory is separate and temporary;
it is removed with the Run rather than becoming an unowned persistent folder.

The Server provisions release-pinned OpenCode asynchronously through its
built-in Host daemon. New default Profiles remain unavailable while the
installation is pending; readiness follows installation and ACP health checks,
not whether a native account is logged in. Paired Hosts remain under explicit
owner-controlled installation and upgrade.

Rules:

- Agent creation provisions a default Profile independently from AgentVersion.
- Profiles own `runtime_key`, `backend_mode`, Provider/model when applicable,
  execution Host/installation, workspace selection, and runtime-specific
  options. Credentials themselves are never stored on a Profile.
- Each Agent Run records its execution kind and AgentVersion. Successful
  routing writes the selected Profile id, runtime key and Profile snapshot
  before dispatch. AgentVersion never supplies a runtime/model fallback.
  A disabled/unavailable Profile fails closed.
- See [Run snapshots and pinned Conversations](../architecture/AGENT_RUNTIME_AUTHORITY.md#run-authority-and-snapshots)
  for retry behavior and the scope of Profile edits.
- Disabled non-Assistant Agents retain Profile read access and allow edits to
  existing Profiles under the usual Agent permissions. Run admission still
  requires an active Agent.
- Public Run creation accepts explicit `runtime_profile_id` when the caller
  owns that choice; it does not accept per-run `adapter_type` or
  AgentVersion model fields as alternate authority.
- `model_provider` is available on a paired Host as well as the Server
  Runtime; the daemon receives a short-lived proxy lease URL, never a key. A
  provider-bound Profile must name an execution target
  (`execution_host_id` + `workspace_mode` + `runtime_installation`).
- Cross-Space Provider use is guaranteed only by an enabled
  `model_provider_space_grants` row joined to an enabled Provider — on a
  Profile and on the Space provisioning template alike.

### Profile admission ownership

`runtimeProfileAdmission.ts` owns the `agent_runtime_profiles` row: the
Host/workspace binding check, the backend-mode rules, Provider selectability,
the option-bag schemas, the Agent-row lock every default flip takes, and the
one `INSERT` and one `UPDATE` that write a Profile. `repository.ts` owns
Agents, AgentVersions and the Space provisioning template, and reaches Profile
writes only through that module. Do not add a second profile writer on the
repository. Request bodies
for both surfaces are validated by the `@rainver/protocol` schemas
(`AgentRuntimeProfile{Create,Update}BodySchema`,
`SpaceAgentRuntimeDefaultWriteSchema`), whose `.strict()` rejects
`adapter_type`, `credential_profile_id`, and the other deployment aliases.
Do not keep a second list of those names on a route.

`runtime_config_json` and `runtime_policy_json` have disjoint authored keys
(see [AGENT_RUNTIME_AUTHORITY](../architecture/AGENT_RUNTIME_AUTHORITY.md));
admission refuses a key written to the bag that does not author it.

An invalid Space provisioning template fails Agent creation — including the
managed Project Assistant a Room mints when its first Conversation draft is
opened — with
`space_runtime_default_needs_repair` (409) naming the selection and the repair.
`GET /api/v1/agents/runtime-default` (shared with the personal Assistant as
`agents.runtime_default`, attributed to the Space) reports `state` and `state_reason` for the
same condition; `PUT` with `backend_mode: "runtime_native"` is the repair and
the reset to the product default. `GET /api/v1/agents/runtime-default/target`
answers what that template comes to right now, with the installed copy.

### Conversation development controls

Direct Agent chat and Room chat share the same development-facing controls.
The first Host-bound direct send creates and pins the Conversation execution
context; later direct sends resolve the existing Agent × owner Host thread and
use its pinned workspace when the Profile's default Folder changes on the
same Host. The backend catalog for the existing conversation shows that
workspace. A changed Host still needs a new Conversation. Git state is not a send gate: the
context's initialization-time `git_*` snapshot and the Run-start
`git_snapshot` are audit inputs, and the CLI reads the checkout itself.

`ConversationRunControls` stops active turns through the shared Run command
adapter, which sends a keyed `POST /api/v1/actions/run.stop`. The retained
`PATCH /api/v1/runs/{runId}/stop` routes to the same command. Both return an
HTTP 200 receipt on success. A retry with the same key and input replays that
receipt after current authorization checks. The receipt can still say
`cancelling` after the Run has reached `cancelled`. The controls reread Run
detail in the source Space after the command. When that read reports
`cancelling`, the controls keep polling detail until cancellation settles and
render the cancelled state with retained partial output.

Terminal Host-backed turns look up the exact `remote_diff` Artifact for that Run,
including managed workspaces, and link back to Files & Code for the current
Project view. Direct chat offers idempotent manual retry for failed execution.
A Room retry requires failed execution by every current recipient. The retry reuses the persisted user input and pinned execution context while
adding retry Run ids to the original message instead of inserting a duplicate
user message. Composer drafts are destination-scoped sessionStorage records
containing only text and server-issued logical input references, validated on
restore and discarded after seven days.

Member ACP options are saved explicitly through the shared composer controls.
The Conversation binding stores them independently of sending a message;
Room delegated Runs use the target member's saved options. The first direct
message can carry its initial choices while creating the Session. Run and Turn
views distinguish the requested picker value from the runtime-reported model;
unconfirmed reports and the runtime's `default` policy are never presented as
a verified model identity. See `modules/rooms.md`, "Saved member session options".

### Agent work projections

[Agent Attention](agent-attention.md) owns the user-level aggregation reader and
personal reading state, exposed through the `/api/v1/me/agent-attention` list,
`/item`, `/read-state`, `/views`, `/snapshot` and `/stream` endpoints.
Its `semantics.ts` pure functions and protocol DTOs preserve Task/Plan, Session,
non-Room group and explicit Run lineage identities. The repository supplies current
access decisions; Task responsibility, Session answering and Turn state stay in
their owning modules. Reading never writes their business lifecycle.
Queued members project as waiting; an executing member keeps the work working.
Explicit Room supersession and direct retry links remove old members' reasons and
results from current attention, preserving history. Result read revisions include the
physical Attempt identity, so a previous Attempt's read cannot consume a new result.

## Identity and memory

An Agent is the memory boundary; a Conversation is the context boundary; host ×
CLI is only the substrate
([ADR 0003](../decisions/0003-memory-proposal-flow.md) §4–§6). Three things are
kept apart deliberately, and they have three different authors:

| | Author | Where it lives | Reach |
|---|---|---|---|
| **Role** (`agents.role_instruction`) | the owner, as a setting | `agents` | wherever the Agent runs |
| **Persona** (`memory_type = 'persona'`) | the Agent, about itself | `memory_entries`, `scope_type = 'agent'` | every Room turn (not direct chat); one active entry per Agent |
| **Note** (`note` / `decision` / `lesson`) | the Agent, about a Room | the same scope, carrying `origin_room_id` | only where that Room's audience already reached |

The prompt renders role first and persona second. It is delivered through the
Host-bound ACP Run path — `agentGroups/agentIdentityPrompt.ts` on a Room turn
and Room delegation; a direct chat carries neither (`modules/rooms.md`,
"Host-bound specialists and direct chat"). There is no server-side Agent loop with a
separate memory-delivery path. Neither role nor persona is written to a vendor
context file, and the CLI's own auto-memory is scratch Rainver never reads,
imports or promotes.

**Who may change a persona is decided by who is responsible for the Run**,
read from the verified **root** Run's `trigger_origin` and
`instructed_by_user_id` together (`systemActions/effectiveRunTrigger.ts`,
through parent and continuation-cause hops, so a delegated child or a Room
continuation is judged by what started the chain, and an unverifiable chain by
nobody), and never
from the prompt. Person-facing run create always stamps `manual`; a client
cannot send `automation` to skip the in-turn proposal. The owner's own turn
produces a proposal decided in that turn; any other member's turn produces a
proposal only the owner can accept (`memoryProposalDecider`, by identity and
not by role, derived from the entry or the applier's own fields). Owner-only proposal text is never stored in the shared Room
message; the Room reader projects it from the proposal authority only for that
owner, so the member who asked gets nothing. An unattended Run applies it
directly — and records it where the write happened — **only when the person
responsible for that unattended work is the Agent's owner**; anyone else's
Automation, tick or job leaves the same proposal their turn would have
(ADR 0003 §5).
A **revision** is `agent.persona_revised`, carrying what it replaced as well as
what it now says, with a one-step `restore_memory` that retires the new version
and brings the previous one back. A **first** persona replaced nothing, so it
is an ordinary `memory.remembered` whose reversal is an archive. At most one
persona write per Run. An Agent with no owner — the
`space_shared` Space and Project Assistants — has no memory of its own at all.

A revision is a new version on the chain, so the Memory page's version chain
and restore are how a person reads and reverses what an Agent became. Widening
a note means promoting it to Project Memory as a proposal; the entry itself
never widens.

Outside a Project, an autonomous persona change creates a private, content-free
Activity Inbox pointer for the owner. It opens the Memory page, whose named
Agent filter identifies the relevant memory and where the same one-step
reversal is `POST /memory/:id/revert`; a Project-bound change appears in the
Project's updates. Both reversals are one action for the same reason: an Agent must
always have some persona, so archiving the head alone would leave it with
none.

## Does Not Own

- Memory content (memory module)
- Policy decisions (policy module)
- Project Folder/sandbox lifecycle (`server/src/modules/projectFolders/` and runtime adapter execution sandboxes)
- Capability definitions (capability module)
- Provider credentials (`ModelProvider` encrypted config + `server/src/modules/providers/`); a CLI runtime uses the login held by its copy on its execution host, which Rainver never sees
- Run execution orchestration (`server/src/modules/runs/` + job worker)

## Key Models

```
Agent:
  id, space_id, name, description, visibility
  role_instruction          — public identity/role description
  current_version_id        — convenience pointer to latest AgentVersion
  status (active|inactive|archived|disabled)

AgentVersion:
  id, agent_id, space_id
  version_label             — immutable version label
  system_prompt             — immutable execution prompt text
  risk_level                — Agent execution constraint
  max_run_time_seconds      — legacy metadata; no execution deadline
  context_policy_json       — {readable_scopes, writable_scopes}
  memory_policy_json        — {readable_scopes, writable_scopes, requires_proposal}
  capabilities_json         — list of capability IDs
  tool_permissions_json     — server-authorized tool allowlist
  tool_policy_json          — Agent tool-use constraints
  output_policy_json        — output and egress constraints
  schedule_config_json      — scheduling policy
  output_schema_json        — structured output contract
  source_proposal_id        — proposal that approved this version, when post-create
  source_activity_id        — activity record for the config change, when post-create
  created_at
  Note: AgentVersion is append-only. Agent.current_version_id is updated on save.
        It contains no runtime/model deployment fallback.

AgentRuntimeProfile:
  id, agent_id, space_id, name
  runtime_key                  — code-registered ACP runtime definition
  backend_mode                 — runtime_native | model_provider
  execution_host_id            — Server Runtime or paired Host
  runtime_installation         — concrete installed copy on that Host
  workspace_location_id/mode   — optional execution workspace binding
  model_provider_id/model_name — present for model_provider mode only
  runtime_config_json          — runtime-specific, secret-free options
  runtime_policy_json          — runtime-specific policy options
  enabled, is_default
  Note: mutable deployment configuration, independent of AgentVersion.
  Note: the profile has no credential column, and neither does anything else.
        Native login belongs to the execution Host; provider secrets stay in
        the server-side proxy boundary.

Run:
  id, space_id, execution_kind (agent | provider_task), run_role
  agent_id, agent_version_id     — required only for execution_kind=agent
  runtime_profile_id, runtime_key, runtime_profile_snapshot_json
                                  — Agent runtime selection and snapshot
  provider_task_control_id, provider_task_delivery_id, provider_task_snapshot_id
                                  — required for formal provider_task Runs
  status, mode, trigger_origin
  parent_run_id               — lineage link (follow-up/retry/manual continuation or delegated child run)
  cause_run_id                — only on a `continuation` Run: the Run its report is about, within budget
  root_run_id                 — root of an AgentRunGroup run tree when grouped
  run_group_id                — owning AgentRunGroup when grouped
  delegation_id               — RunDelegation that created a delegated child run
  instructed_by_agent_id      — internal-only ORM field for actor resolution; not settable via public API
  prompt, instruction, output_json, error_json, sandbox metadata fields
  Check constraints reject hybrid Agent/provider_task shapes.
```

## Tool failure recovery

All Agent calls use the current Run catalogue from the System Action dispatcher;
an absent operation is an explicit permission refusal, indistinguishable from an
unknown name. Domain-hidden objects remain 404. The Work Skill and shared Room
execution rules require checking only current tools and visible objects after
404, without alternate-name/id probing, automatic write replay or unverified
repair promises. Field errors point to `describe` and expose only safe field
names/codes. Workspace action hints use the owning module's live authorizer and
admission rules; they never confer write authority. See
[SYSTEM_ACTIONS](../architecture/SYSTEM_ACTIONS.md#agent-discovery-failures-and-recovery).

## Main Flows

**Queued run creation**

1. Agent Run producers create an explicit `execution_kind = agent` Run with its
   AgentVersion and optional requested Profile pin.
2. The router selects an eligible Profile (or honors an explicit pin), then
   stamps the selected Profile id, `runtime_key`, route decision and Profile
   snapshot before execution.
3. `RunOrchestrationService` dispatches through the execution Host daemon and
   shared ACP adapter/controller.
4. ProviderTask Runs are a separate bounded-call shape and are not dispatched
   as Agent Runs.

**Run lineage (parent_run_id)**

`parent_run_id` supports user-created lineage: follow-up runs, retries, manual continuations, and
external run imports. `trigger_origin="parent_run"` is not a valid trigger origin — parent lineage
is a structural link, not a trigger type. Valid trigger origins: `manual`, `automation`,
`autonomous`, `job`, `system`, `delegation`, `continuation`. `user`, `api`, and `workflow` are
accepted on read so existing rows parse. Do not write them as a new trigger origin.

Agent-to-agent child-run creation is represented by `run.spawn_child` inside
`AgentRunGroup`. The backend route surface lets a human manager create rooms,
post messages, and audit timeline/trace state. Direct public child-run spawning
is not exposed; child-run creation goes through `AgentGroupRunService`, active
same-space group membership checks, parent-run agent identity checks, and the
`run.spawn_child` policy gate. `runtime.execute` controls adapter execution
only; it is not a delegation replacement.

Agent Room budgets may shrink the default delegation depth, parent fanout, and
group concurrency ceilings; they cannot expand those server defaults. The
`run.spawn_child` policy request fails closed unless these budget/capacity
proofs are present.

Delegated child-run lifecycle is projected back into the group room after the
run state changes. Started child runs update `run_delegations.status` to
`running` and write `delegation_started` trace events. Terminal child runs write
the terminal delegation status, a bounded result summary, a
`delegation_result` group message, and `delegation_completed` trace events on
both the child run and root run. Child proposals stay proposals; the group flow
does not auto-apply them.

Room agents can explicitly wait for other room results through
`agent.wait_for_results`. A waiting run uses status `waiting_for_dependency`;
the worker is released, and the lifecycle projector requeues the same run with
dependency summaries once all declared dependency runs are terminal. A
message the person sends the parked run meanwhile wakes it at once for a
read-only turn, or is appended to that continuation where its Host cannot
([Rooms](rooms.md#a-message-for-a-coordinator-that-is-waiting)). Delegation
completion alone does not create an inferred follow-up run.

The CLI tool route flushes a successful `waiting` receipt before asking that
execution's live channel to yield through ACP `session/cancel`. Its cancelled
prompt completes as a dependency pause and preserves the vendor session. A
runtime still alive after five seconds is stopped through the Host's existing
nonce-scoped stop/force protocol. The worker still waits for runtime completion
and cleanup before admitting children; the request never releases execution
or directory ownership itself. Closed channels cannot target a resumed attempt.
Queued delegation turns expose `queue_wait_reason` from the same scheduling
reader used by `agent.list_runs`; the activity companion distinguishes waiting
for the parent to yield from waiting for delegation admission. State stream
frames update and clear this reason even when the turn state stays unchanged.

Each result in that continuation carries its `run_id`, the result summary
(2,000 characters at most) and the task the waiter assigned it, clipped to
2,000 characters by `runAssignedTaskExcerpt` (the delegating call keeps the
whole task). The same clip applies to the task in a `ready` tool result. A run
that waits again — `own_delegations` lists every delegation it ever made —
records the results it was handed in `waiting_for_results.delivered_run_ids`,
kept across later parks. Immediate reads of completed `own_delegations`
claim authorized results atomically per receiver. A mixed batch delivers
its fresh results on wake. The next continuation names at most four earlier
results with a count of the rest. Use `scope: run_ids` for an explicit reread.
Large batches share a 36,000-character allowance for optional excerpts.
IDs, outcomes, change references and new human instructions remain available.
A parked session with launch evidence already has the original task.

The same-task handoff follows Orca's
[worker follow-up](https://github.com/stablyai/orca/blob/e28abbea41d3c783cafb7c9104f0d104d2fd53f9/src/main/runtime/rpc/methods/orchestration/messaging/worker-follow-up.ts)
and [bounded earlier work](https://github.com/stablyai/orca/blob/e28abbea41d3c783cafb7c9104f0d104d2fd53f9/src/main/runtime/rpc/methods/orchestration/worker/follow-up/worker-earlier-work.ts).
Rainver applies its own placement, audience and provenance checks.

**Hand-over of long material.** The `agent.delegate` instruction's own
description tells the delegating Agent to refer to what the target can
already read (workspace files, earlier results by run id) instead of copying
it, and not to write hand-over files into the workspace or `/tmp` (a
read-only target's namespace has a fresh `/tmp`; the workspace is the
person's). In a Room, a task longer than 16,000 characters
(`DELEGATION_INLINE_INSTRUCTION_CHARS`, `agentGroups/delegationBrief.ts`) is
never refused: `spawnChildRun` stores it whole as a `delegation_brief`
Artifact of the delegating Run (`surface_role: operational`, inheriting that
Run's grants, B8A), and the delegation row, the `delegation_request` message
and the child's prompt carry its first 4,000 characters and its
`rainver://artifacts/<id>` link. Every Room child already holds
`input_resource.read/search`, which resolve that link on any Host and under
any isolation (`architecture/SYSTEM_ACTIONS.md`). Outside a Room the task
stays inline and the runtime's input limit is the bound
(`modules/runtime-adapters.md`). The threshold was set from this
deployment's delegations to 2026-11-05: median 1,240 characters, the longest
written instruction about 10,400, everything over 16,000 pasted material.

Every new live or structured delegation must declare `workspace_access` as
`read` or `write`; omission/null fails validation instead of silently choosing
write access. Independent research/review without workspace edits uses `read`;
workspace changes use `write`. The service validates before policy preflight
and creation, enforces the parent's read ceiling, and snapshots the selected
value on the child. Delegate all independent readers before yielding.
[Room admission](rooms.md#isolated-delegated-execution) uses reader/writer
FIFO for legacy, shared or mixed siblings. Fully isolated siblings can all
seek admission, including writers, once parent checkpoint requirements are met.
See [execution contracts](../architecture/EXECUTION_MODEL.md#explicit-read-only-review-delegation)
for live receipts and `agent.list_runs` scheduling evidence.

In an isolated Location-backed Room, an explicit code review uses
`workspace_access: "read"` and `review: {}`.
The review prompt carries the usual identity, compact review rules, and the
tool and workspace guidance needed for the review. A follow-up can set
`review.previous_run_id` to the same reviewer's completed Run, or to an
[interrupted one](#interrupted-delegations), from this or an
[earlier turn](#delegations-across-turns). Give the old/new commit, remaining findings, changed files
and relevant document sections in `instruction`. Inspect full sources when
they bear on the finding. Independently requested reviews start fresh.
The server checks the previous verified review, the audience, identity,
configuration, thread and workspace generation, and recorded occupancy before
requesting native resume. An ineligible source starts with a fresh session.
The new Run always receives its own Host-verified review basis. Audit
`model_override_json.delegated_review.session` records dispatch intent and the
runtime usage records whether it actually resumed.

For the same implementation, use
`workspace_access: "write"` and `continuation.previous_run_id` to point to the
same writer's last completed Run, or to an
[interrupted one](#interrupted-delegations), from this or an
[earlier turn](#delegations-across-turns). Include remaining changes and checks in the
instruction. The saved commit and bounded result accompany the follow-up when
the previous Run is fully readable and its checkpoint belongs to the same open
batch. A matching session can resume when its recorded context is at most a
quarter of its window. Other follow-ups start fresh. Independent writes omit
the continuation field. The ordinary write lease, checkpoint and publication
rules still apply. `model_override_json.delegated_write.session` records the
dispatch decision, and `reason` why a verified source's session was not
resumed (`aged_cache`, `context_too_large`, `used_by_later_run`,
`session_unavailable`) or that the source did not qualify at all
(`previous_write_not_continuable`).

A follow-up continues the last Run that worked in the named Run's session,
recorded as `continued_run_id` when it is another one. A Run that ended before
its prompt (`endedBeforePromptSql`: it never launched, or its launch was
refused the session or its model) left the session as it was, so it neither
blocks the session nor is continued itself, even when it is the one named.

<a id="own-clones"></a>
**Clones of the same Agent.** A Room Agent can target itself: the child is an
independent Run of the same Agent (`instructed_by_agent_id = agent_id`), not a
new Agent or member. It gets the instruction, the Agent's identity and a clone
notice, its own Host thread and workspace, and the account the Agent is working
with at that moment. It counts in every existing depth, fan-out, concurrency,
quota and spend bound. `mayStartOwnClone` (`agentGroups/ownClone.ts`) is the one
condition: a Room Run bound to a project folder that is not itself a delegated
child. A managed workspace holds one session per Agent, so it offers none. The
`agent.delegate` target list includes the Agent itself only then; the policy
admits a self-target only with the service's own `independent_clone` finding.
Nothing depends on the CLI: any ACP runtime that can run a delegation can run
clones.

One clone works at a time by default. While a clone of the same parent Run is
unfinished, another needs `several_clones_quote`: the person's exact words, from
their own visible message in this conversation, asking for several or agreeing to
a proposed split. `assertCloneCountRequested` checks where the words come from,
not what they mean, and otherwise refuses (409) before a Run exists. A turn no person's
message opened has no such words and starts one at a time. At most
`MAX_PARALLEL_CLONES` (4) hold a workspace at once, apart from the places of
other Agents ([Hosts](hosts.md#bounded-temporary-slots-and-failed-source-preservation)),
and a collaboration's completion turn counts them apart from its participants.

A clone never stands for its Agent's conversation: live input addressed
to the Agent, observed session options, the inherited option fallback and a
collaboration's coordinator cancellation all leave clones out. A clone is
continued only by a named `previous_run_id`, never by a Task match.

**The model of a delegation** (`agentGroups/delegatedModel.ts`), first match:

1. `model` / `effort` named in the `agent.delegate` call, for any Room target and
   that delegation only. Matched against what the target's runtime reports, by id
   or whole display name. An unknown, partial or ambiguous name is refused (422)
   with the list, before a Run exists, and the live session may not replace it.
2. For a clone, `session_conversation_backends.clone_config_json`
   ([Rooms](rooms.md#clone-settings)).
3. The target's own saved options in this conversation.

Another model drops the effort and model-specific options of the previous one;
all other options, such as the approval mode, stay the target's.

<a id="interrupted-delegations"></a>
A child counts as interrupted when it ended `cancelled`, `failed` or
`orphaned` and its last launched attempt ended with
`subscription_quota_exhausted` or `execution_controller_lost` (a server restart). Its coordinator is told so with the results,
with the field and Run id to name. `resolveDelegatedContinuation` holds it to the
same checks as a completed Run, with two differences: the standing identity is
sent again instead of being required in the session, and the session's age
does not disqualify it, because its unfinished work exists nowhere else. It is
never picked by a Task match.

For a declared Task collaboration, the same writer can automatically receive
its latest authorized report and saved commit in the same open batch. The
server matches the admitted Task on both the delegation and the writer Run.
The match resumes the native session under the same checks as a named Run.

<a id="delegations-across-turns"></a>
A later turn of the same coordinator can continue what an earlier turn
delegated, in its session. The earlier coordinator Run must have ended, in any
way, with its message still on the visible path, and with the same Agent
version, Project and instructor, and both turns must share the workspace
generation. The same holds for every Run the session contains. A writer also
needs the same open batch; after publication a follow-up starts fresh. The
batch contributors must be readable. A resumed writer receives only the new instruction when its exact
fallback and standing prefix have been verified.

Isolated Location-backed writers receive the Agent identity and compact
implementation rules covering scope, permissions, action evidence, targeted
checks and reporting. On return from a code delegation, the coordinator is
asked to batch remaining fixes and review changes and unresolved findings.
A fresh follow-up review still checks its current basis and dependencies.

The web Agent Rooms surface is the Projects module's `rooms` route
(`/projects/:projectId/rooms`, `apps/web/src/modules/agent_groups/AgentGroupsPage.tsx`).
It creates manager-led rooms, reads group timeline/trace, posts
natural-language room messages, and exposes room settings separately from the
chat surface. The default recipient is the manager. A structured Tiptap `@`
mention that opens the message or a line addresses that member directly
(adjacent mentions fan out one segment); mentions inside a sentence hand the
whole message to the manager with those members as coordination targets. The
composer shows the route and lets the person switch it (`modules/rooms.md`,
"Addressing and routing a message"). Room members define the `agent.delegate` target
pool and `agent.wait_for_results` can wait on sibling or delegated runs.
Child artifacts and proposals link to the existing Artifacts and Review
surfaces instead of creating a separate approval path.

**Agent definition changes**

Both paths are owner direct edits, gated by `assertAgentOwner`; there is no
public config-proposal route:

1. **Owner direct edit (no proposal).** `PATCH /agents/{agent_id}` applies
   identity fields directly on the `Agent` row. Agent definition changes
   (system prompt, execution constraints, context/memory/tool/output policy,
   schedule and output schema) append a new immutable `AgentVersion` and advance
   `Agent.current_version_id`; no Activity row is written. The owner is the
   authority and there is no second party to review, so a
   proposal would be pure ceremony. Runtime policy gates still apply at execution.

2. **Owner config UI edit → `POST /api/v1/agents/{agent_id}/config`.** This
   focused endpoint appends an immutable `AgentVersion` and accepts the prompt,
   context/memory/tool/output policy, schedule/output schema, and typed
   `execution_constraints` (`risk_level`; legacy `max_run_time_seconds` is
   accepted for compatibility but is not enforced or offered in the UI). It does not
   accept runtime identity, Provider/model binding, backend mode, Host,
   installation, or Profile options; those are changed through the Runtime
   Profile API. Safety clamps preserve memory-proposal and output-policy
   requirements, so an Agent definition edit cannot directly grant tools or
   write authority.

Every Agent definition, Runtime Profile, role, Run-start and direct-chat
write URL is an operation-core command (`agents/operations.ts`,
`agents/chatOperations.ts`; SYSTEM_ACTIONS "Agent and Room commands"): a required
`Idempotency-Key`, identity receipts re-read through the Agent/Profile/Run GETs,
and the same owner/configurer/placement gates below rechecked in the transaction.
The UI's create body's tool/output/schedule policies are now kept on the initial
version (the old route silently dropped them).

**Version restore — `POST /api/v1/agents/{agent_id}/versions/{version_id}/restore`.**
   Appends a brand-new `AgentVersion` whose config is copied from the selected prior version,
   then advances `current_version_id`. The selected version is never mutated or reactivated;
   history stays append-only. Restore, like the definition edits above, passes
   `assertAgentOwner` (`agents/agentAccess.ts`, 404 on refusal): the Agent's
   owner may; for an unowned system-managed Agent such as Project Research, the
   Space's owner or admin may; for a managed Assistant, no one may.

   Runtime Profile commands (`canWriteRuntimeProfiles`),
   [resource-only edits](#editing-autonomous-resources) and Agent-scope asset
   versions and pins follow `canConfigureLoadedAgent` instead: the same people,
   except that a managed Assistant's belong to the person who configures it
   (`canConfigureAssistant`, as for its settings), never to a Space admin or
   Project writer by role. See
   [Commands on shared records](../architecture/SECURITY_AND_ACCESS_BOUNDARIES.md#commands-on-shared-records).

Project overview **Runtime settings** opens the Project Assistant's reusable
profiles. The Project owner can add a Host/workspace profile and set its
default there. Before a new Room conversation is confirmed, each participating
Agent with multiple eligible profiles can pick one for the selected Host and
workspace. This choice pins that conversation without changing the Agent default.

**Read endpoints for the config UI:**
   `GET /agents/{id}/current-version` (current `AgentVersionOut` config snapshot),
   `GET /agents/{id}/versions` + `/versions/{version_id}` (history + detail).
   These use the same Agent content ACL as `GET /agents/{id}` (404 on deny).
   A `summary` viewer keeps version metadata and loses `system_prompt`.
   `GET /agents/{id}` (and the detail page's `/runs` and `/proposals` reads)
   also opens a managed Assistant, which `getVisible` keeps excluding: the
   same instance the system-assistant entry returns, to its Project's readers
   (the Space-level instance to its configurer), via `getVisibleSystemAssistant`.
   The read returns `can_manage` (`canChangeAgent`: definition, versions,
   status) and `can_configure_runtime` (`canWriteRuntimeProfiles`, the
   Assistant's configurer for its Profiles), and sets
   `system_prompt_withheld: true` only when the viewer's access hides the guide.
   The version reads (`/versions`, `/versions/{version_id}`, `/current-version`)
   open a managed Assistant through that same `getVisibleSystemAssistant`
   boundary and project `system_prompt` at the level that read computed, so a
   viewer withheld the guide on the detail is withheld it in every version.
   The work guide (`system_prompt` on the create, Role-create, config and
   identity paths) is stored verbatim; only a whitespace-only value or `null`
   clears it (a Role creation then uses the Role's own guide).
   `agent.config.update` accepts an optional `expected_current_version_id`
   (the version a whole-field edit such as Tools or Schedule was built on),
   compared with `current_version_id` on the Agent row locked in the write
   transaction; a mismatch is a 409 and appends nothing. Its receipt, and
   `agent.version.restore`'s (whose `version_id` is the restored source),
   carry `created_version_id`: the version that write's own transaction
   appended and made current, which a later read may already have replaced.
   Every new execution names it (the handler refuses a definition write that
   left no current version); the receipt schema accepts it missing only so a
   success stored before receipts named it still replays under its original
   idempotency key (the client then confirms by the current version moving).
   `agent.update` carries it only when its body changed the configuration.
   `agent.runtime_profile.update` accepts an optional `expected`
   (`is_default`, `backend_mode`, `model_provider_id`, `model_name`; null for
   no model; and, for a whole-form edit, `name`, `runtime_key`,
   `execution_host_id`, `workspace_location_id`, `workspace_mode`,
   `runtime_installation`, `enabled`) checked on the row locked
   in the write transaction; a mismatch is a 409 and writes nothing. The
   Runtime environment form sends every field it submits with the value it read
   as `expected` (`runtimeProfileBasis`), and omits `runtime_config_json` /
   `runtime_policy_json` on an update (it does not edit them), so a value saved
   elsewhere since that read is refused, never put back. A refused basis (here
   and for `expected_current_version_id`) carries the stable code
   `agent_write_basis_changed` (`AGENT_WRITE_BASIS_CHANGED`, in the operation
   error's `metadata.code`); only that 409 makes the page reread, and it says
   the values were reloaded only once the reread showed them. The refused
   write keeps its lane closed while that reread is in flight, so no second
   write goes out on the old basis. Otherwise (the
   detail, version or Profile read failed) it says they could not be loaded,
   and the same lock turns `stale` (never opening in between) behind a Retry
   notice above both tabs. Only a read that starts after the refusal and shows
   that lane reopens editing, on the new basis: for the definition, a version
   list holding the current version that read confirmed (a stale lane names no
   version of its own); for Profiles, a Profile list that read. Any other 409 — for example unsetting
   or disabling the only default Profile — is a rule, shown with the server's own
   message, with no reread and the edit kept. The detail page treats a missing
   `can_configure_runtime` as no right (fail closed), not as `can_manage`.
   Also:
   `GET /agents/{id}/proposals?status=pending` (proposals linked to the agent — config updates
   plus run-emitted proposals), `GET /agents/{id}/runs` (run history),
   `GET /agent-roles/{id}/versions/{version_id}` (role version config for the library
   cards and the create-from-role summary).

All edit paths preserve the version-immutability invariant (append, never mutate). Direct
version creation via `POST /agents/{id}/versions` remains disabled.

## Reusable Agent identity and Project boundaries

Standard Agents have no execution-owning `project_id`. `project_agent_links`
places the same identity in each Project; each Conversation chooses its own
Host, CLI installation and workspace. `access_project_id` independently retains
a Project content ACL and the management boundary of its Agent policy. Creating a standard
Agent with a Project sets that access scope and creates its Project link in
the same transaction. Linking elsewhere grants no content access.

Migration `0019_agent_workspace_and_conversation` performs the one-time cutover for
all old standard Agents, including archived identities. It copies their old
Project into `access_project_id`, adds missing original-Project links without
reactivating removed links (unattributable links are skipped), and clears only
their execution ownership. IDs,
versions, grants, policy versions, default Profiles, Sessions, Host threads and
Run snapshots stay unchanged. It requires stopped old writers; there is no
conversion button or runtime legacy adapter. Managed `system_assistant`
identities retain their Project ownership and provisioning rules.

An Agent policy keeps its original Project parent and management boundary and
contributes on every execution. With no explicit execution Project or Folder,
policy resolution falls back to the retained access Project, preserving legacy
direct-chat Project and Agent constraints. An explicit Project B resolves B's
Project policy plus the Agent policy, without loading A's Project policy.
Constraint intersection and preference clamping use the canonical resolver;
immutable AgentVersion constraints remain Agent behavior everywhere.

The retained access Project remains a mandatory dependency for Agent **content**
reads and ordinary direct use. It is not an execution grant. A Project-writer
Room member who owns the Agent may explicitly authorize its use in another
Project's Room. This reuses `room_agent_access_grants`, exact current-member
confirmation and the Room lock; it never clears `access_project_id` or changes
visibility. Even a `space_shared` Agent needs this owner confirmation when its
retained access Project differs. Non-owners cannot add such an Agent merely
because they can read both Projects.

`access/roomExecutionAccess.ts` is the execution-only predicate for roster dispatch,
Conversation preflight/init, queued binding/authorization and Work Context
Delivery. It checks active Space/Project/Room authority, active specialist
membership and a live grant from the Agent's current owner. For cross-Project
use, that owner must remain an active person, Space member, Project reader and
writer, and Room member. Room removal revokes both received and issued grants;
Project removal or loss of write authority revokes issued grants transactionally.
Restoring membership after Room/Project revocation needs fresh consent. Project audience and Room locks fence
Delivery against these changes; Agent locks protect owner changes. A B-only member can
execute in B without reading A, the Agent definition or its other work. A
Project link shown solely through this grant returns `room_only`, no description,
and only the viewer's Rooms; its UI opens the Room rather than direct chat,
configuration or global history. Generic Agent content gates do not accept it.

Cross-Project execution withholds the old role, AgentVersion system instruction,
capability descriptions, persona and Agent-bound Skill packages. Legacy free-text
fields cannot prove absence of Project-derived facts. Notes are delivered only
within the target Project (and in an isolated execution, only from this Room).
The reverse boundary is enforced too: an isolated Run cannot create or revise
global persona through direct writes, proposal creation, or owner acceptance.
The canonical applier rechecks canonical Run provenance and retention under
an Agent share lock; owner approval grants no cross-Project content transfer.
Delivery quarantines historical persona with foreign-Project Run provenance,
including provenance copied along revisions.
The target Project's published context and explicitly selected Project Skills
remain available. Runtime Context automatic retrieval filters to target-Project
objects before delivery; the final release closure rejects foreign Project
dependencies even for a viewer of both Projects. Interactive global search/brief
tools, whose LLM stages have no Project filter, are withheld for isolated use.
Typed Runtime Context constraints still intersect normally; arbitrary old Agent
policy bags are not a model-visible input.

Conversation × Agent Host threads, managed cwd and CLI profiles are separate
for A and B. There is no history/attachment replay from the original Project;
archive restoration is limited to this same Room. Removing a specialist or user
revokes future use, including queued Runs; invitation activation extends Room
use only after the current owner approves the exact roster snapshot. Delivery
holds Room/audience locks through commit, ordering release against revocation.

Location Profile admission requires the current actor's Host ownership,
Project writer access and an active Project Agent link (or that Project's
managed Assistant). Conversation setup passes its actual Project; an explicit
non-Project context cannot infer one from a Location. Candidate Profiles hide
Locations outside the Conversation's Project. For a draft direct chat,
`GET /agents/:id/conversation-backends?project_id=` carries a read-checked
Project until a Session exists; thereafter the Session is authoritative, and a
mismatched Project is refused. For an existing binding,
`GET /agents/:id/conversation-backends?session_id=…&catalog=local` returns
Host options, configured models and the saved selection without contacting
the provider. Omitting `catalog` keeps the live settings lookup. Drafts
without a pinned binding still load the full options. Dispatch and retry retain
the Run/Location Project check. Existing initialized Conversations keep their
pins after link removal; live Project and Agent content authority is rechecked
before queued execution. New direct Conversation setup resolves its explicitly
selected Agent before considering historical Host threads or an Assistant.

Reuse / Dependency Check: extend `project_agent_links`, canonical content ACL,
Profile admission, Conversation bindings and runtime-policy resolver. Drizzle
and the existing PostgreSQL migration runner own schema changes; shared real-PG
fixtures own verification. This is domain authorization, so no external engine
or additional dependency is needed.

## Project Agents and independent use

The Project Agent list, linked-Agent detail and candidate list share the
browser's Project and Agent access checks with the Web personal Assistant.
The model release attributes the Project and each returned Agent, together
with the Rooms whose titles the linked-Agent reads show. The Project gate,
Agent count and page, Room roster projection, and writer flag use one snapshot.
The Room list and Room detail are person reads too (`rooms.list`,
`rooms.get`). They keep the browser's active Room membership and Project read
gate, redact saved runtime and model defaults like every general Room
projection, and read each body in one snapshot. A list row points to its Room
and names its Project. The detail also names each user member and points to
each Agent member, whose runtime Host name and status the row shows (only
`host_online` and `host_owner_is_me`; the Host's raw status, heartbeat and
owner never leave the repository, so the body is exactly `RoomDetailSchema`).
Everyone the detail names is attributed as a user pointer: the Room's creator
and the person it is personal to, the roster, the audience by
`other_member_ids` (the ids the names come from, in their order, from
`ROOM_AUDIENCE_SQL` — a mainline Project reader who has not opened it has no
roster row) and each Agent's `private_shared_user_ids`, so the ledger and the
owner's Agent read log name every person the model was given. A list row and
the detail also name the Room's folder and each Agent its conversation
defaults list. `other_member_ids` serves attribution only: the read asks
`getRoom` for it (`{ attribution: true }`) and the browser route sends the
public `RoomDetail` without it (`PersonReadEntry.browserBody`), so the strict
wire contract and the Room mutation responses are unchanged by it. The
personal Assistant card is served the same browser body
(`readPersonalAccountResults` applies `browserBody`); only the model's release
and its attribution see the ids. The card names a Room detail by its nested Room's title and
status, then each Agent by name (`Rooms` / `Room details`).

A Room's conversation list and one conversation's transcript are person reads
too (`rooms.conversations`, `GET /api/v1/rooms/:roomId/conversations`;
`rooms.conversation_messages`, `GET /api/v1/rooms/:roomId/conversations/:sessionId/messages`,
`rooms/personReads.ts`). The browser routes and the person's card read them
exactly as before: the Room roster and Project gate, the conversation's frozen
audience, paging, `known_revision`, the archived list and the Project-writer
recycle bin, and a schema error answered 422 as `sendRoomError` answers it. The
model reads its own page of the list (`modelSelector`/`modelPage`), never the
browser's, and of a transcript its own pages among the messages people wrote:

- The list is the active list only; `status=archived` or `deleted` is refused
  before anything is read (a tool error, no receipt or ledger). The model's
  page is its own query (`RoomService.listConversationRecords` →
  `PgRoomRepository.listConversationRecords`), behind the same Room gate
  (`requireRoom`: active Room, the reader on its active roster, its Project
  read) and audience predicate as the browser's list, selecting only each
  conversation's own record: its id, Space, Room, Project, `created_at` and
  audience (names, and the ids they come from: `audience_other_member_ids`).
  It is ordered and paged by `created_at DESC, id DESC` and reads no message,
  title or Run, counts nothing and computes no revision, so nothing the model
  is not given — message activity, a new title, a Run — moves a conversation
  between its pages or changes a row. Never its title — an automatic title may
  be drawn from content the model is not given, such as a withheld Gmail
  summary or an Agent reply — nor `updated_at` (a message or a retitle moves
  it), anything derived from its messages or Runs (`last_message_at`,
  `is_running`, `can_delete_empty`), nor the browser's `total`; the page is
  `{ items, limit, offset }`. The browser route and the card keep the
  browser's activity-ordered query. The row
  points to the conversation (`room_conversation`, its root, given at summary
  level: `contentRead: false`, recorded on the release record's root as
  `level: "summary"`, never counted as read in the owner's Agent read log or
  B11) and names its Room, Project and each of those people, so the ledger and
  the members' notice name everyone the model was given. Its receipt names the
  projection (`room_conversation_projection`, `ROOM_CONVERSATION_PROJECTION`
  in `@rainver/protocol`, written by the formal read's completion event), and
  `readPersonalAccountResults` passes the latest receipt's value to the card
  (`model_projection`). Only a card carrying it says the model read its own
  page, newest created first, of each conversation's own record
  (`ROOM_CONVERSATION_PAGE`); a receipt without it was written by an earlier
  build (titles, or paging by message activity), so its card states only the
  receipt's counts, and a context gathered from a Run with such a delivered
  receipt is never continued (`PROJECTED_READS`,
  `legacyProjectedReadsDelivered`).
- The transcript is behind the same Room gate, conversation, audience and
  refusals as the browser's (a conversation the person cannot read is a 404 to
  the model too), but the model reads its own pages
  (`RoomService.listModelMessages` → `rooms/modelTranscript.ts`
  `listModelRoomMessages`), chosen on the visible transcript (the current
  branch, `visibleRoomTranscriptSql`) among the messages it may be given alone
  (`modelRoomMessageSql`): a person's message (role `user`, no Agent sender, an
  author) with text, shown in the conversation (no `room_display` but its own),
  carrying no marker of text a server writer copied from a private source
  (`shared_from`/`sensitive_reads` of a Gmail summary share, `gmail_result`,
  `gmail_digest`,
  `source_project_id`, any `source_goal_*` key — the same classification
  `contextTaint` uses for a shared Gmail summary). The judgement is the
  server's own record of the message, never the composer's description of how
  its text was entered (`room_message_text_origins`, [ROOMS](rooms.md#message-text-origin)):
  typed, pasted, a local text file, dictated, sent from WeChat, queued, or
  written before any description was kept, a person's message is what the
  Room shows its members, and the Space's existing model switch decides whether
  the model may read it. `limit` and `offset` count only those messages, newest
  page first and each page oldest first like the browser's, so what is left
  out never takes a place, leaves a gap or reaches the model; the page is
  `{ items, limit, offset }` and its receipt carries no withheld count for
  them (`skipsUntold`). Each is given as its id, Space, conversation, Room,
  role, author id and display name, `created_at` and text — never metadata,
  attachments (input parts: images, files, resources, Skills), Run ids or
  delegation state. A text longer than 2000 UTF-16 code units comes as its
  first passage with `text_offset`, `text_end`, `text_length` and
  `next_text_offset`; the model reads on with `message_id` and `text_offset`
  (`text_limit` 1–16000, default 8000; a text window without `message_id` is
  refused), each passage cut on whole characters (`readerPassage`). A message
  given without its attachments or as a passage is counted on the receipt as
  given in part (`narrowed`, `MODEL_NARROWED`). A given message is its own root
  (`room_message`, no level), named with its author and Room, its conversation
  by reference only (`referenceOnly`); the notice groups it under that
  conversation. The receipt names its projection (`room_message_projection`,
  `ROOM_MESSAGE_PROJECTION` = 2), `readPersonalAccountResults` passes the
  latest receipt's value to the card (`model_projection`), and only a card
  carrying the current value describes the model's pages (`ROOM_MESSAGE_PAGE`
  with the given-in-part note); a delivered receipt without it, or of the
  earlier private projection `1` (the browser's page with only messages
  declared typed), states only its counts and stops the context
  (`PROJECTED_READS`).

  What the server cannot prove is the deliverable scope stated here, not a
  per-read disclosure: a person's text is given as they put it in the Room, so
  something they pasted or typed from elsewhere is given as their message, as
  every Room member sees it. Not given: an Agent reply, a notice or internal
  instruction, a copied thread reference (`room_display = reference`), a
  Gmail summary shared into the Room, a Source goal's request, any attachment,
  a retry-superseded message or one on another branch, the archived list and
  the recycle bin.

`room_conversation` and `room_message` are domain-owned in the model lineage
(types of their own, never a generic `conversation` another record may cite; no
Source content) and judged at the release's final collect and on every
continuation by the Room's own read gate (`rooms/releaseGate.ts`,
`readableRoomConversationRoots`, in `deliveredRootsUnreadable`): an active
conversation of an active Room of the same Project, the reader on its roster,
the Project read by them and the reader inside the frozen audience; a message
must also still be on that conversation's visible transcript
(`roomMessageReadableSql`) and pass `modelRoomMessageSql`, so a message moved
off the branch the reader now reads, or marked as copied from a private source
since it was given, stops the context. With the lock, the Rooms,
then the conversations, then the messages are held `FOR SHARE` (the Room
writers' order), so an archive, deletion or head change committed after the
read's snapshot fails it with `40001` and it runs again, and a later one waits;
a conversation outside the page is neither locked nor counted. The
Room and Project generations stay pinned by the Team reader authority. A
conversation notice (`room_conversation`, and a WeChat lookup's `conversation`
in a Room) is judged by the same predicate (`roomConversationReadableSql`).

A Task root (`task`: `tasks.get`, the work view and history, a Board's cards)
and a calendar event root (`calendar_event`) are judged the same way, at the
release's final collect and on every continuation (queueing, bind and history
to a receiving Run), by their browser read gates: `tasks/releaseGate.ts`
(`taskReadableSql`, the predicate `getVisibleTaskRow` itself uses: live and
the content ACL — Project, visibility, the reader's own grant) and
`calendar/releaseGate.ts` (`calendarEventReadableSql`: the event's Household
calendar for any active member, or a Personal calendar for its owner). A Task
whose grant was revoked, made private or deleted, or an event deleted, since
it was read is neither given nor kept, while the Space and its Projects stay
readable. With the lock, the Tasks and then the reader's grant rows on them are
held `FOR SHARE` in id order after any own-gated Run (a Run's settlement holds
the Run before its Task), and only then judged, in a later statement
(`taskReadHolds`): an access-policy change (`content.access.update` takes the
Task `FOR UPDATE`, updates it, then revokes its grants) committed while the
lock waits is seen even by a READ COMMITTED caller (the queue, the Host bind),
and one committed after a REPEATABLE READ snapshot fails it with `40001`.
From record version 24 every Task a delivered row was served through without
carrying it — a Plan's source Task (`plans.*`, `tasks.plan`), the Task of
`tasks.runs`, the Task of `tasks.work_history` and a Task an event names
(`ReadPointer.gateLevel`, `servedThrough`) — is recorded with the level its
read needs (`summary`, or `full` for history) and its generation (`task_gates`:
`t<tasks.access_revision>:<grant@access_revision>`, `-` for no grant) — the
Task's own read-policy revision, advanced by a trigger on any change of its
Space, Project, Folder, owner, visibility, access level or deletion (migration
0048), with the reader's own grant — and judged at the final collect and every
continuation (`taskGateHolds`): a revocation, a revoke and re-grant, a share
withdrawn and restored or a deletion undone with no check between, or the Task
now read below that level stops the context while the Space and Project stay
readable. A Task gate recorded before migration 0050 has no `t…:` prefix and
stops its context once. A record before version
24 holding a `task` or `plan` root, a `task` root without its gate, or a
receipt of such a read without `task_gate_projection` (`TASK_GATED_READS`) is
never continued (`personReadsDb` "pins the Task a Plan, a Task's Runs and its
work history", "judges a Task grant revoked concurrently"). A calendar notice is judged by the same
predicate (`egressNotificationPointers`), at generation and when read back.
A direct chat root (`session`: `sessions.list`, `sessions.get`) and a message
of one (`message`: `sessions.messages`) are judged the same way by the browser
reads' own predicate (`sessions/releaseGate.ts`, `directSessionReadableSql`,
which `listSessions` and `getSession` use, in `readableDirectSessionRoots`):
the person's own active chat outside any Room, not the WeChat personal
conversation, in a Project they read when it has one, and a message still on
its visible transcript. A chat archived (`archiveDirectSession`), deleted or
left by a Project removal, or a message moved off the branch since it was
given, stops the context; with the lock, the chats and then the messages are
held `FOR SHARE` in id order. Bare `space_object` roots — a Note or Knowledge
object a read gave without its `content` gate, including a record written
before `notes.get` pinned it — are judged by that object's own content gate as
the person alone at any level (`ownRootGrants`, through `relationRootGrants`
in the Note link writer's order), so a formal revocation retires the context
however old its record; a pinned root is judged by its level and grant
generation as before (`personReadsDb` "stops a colleague's ordinary shared
Note", "stops a direct chat context"). A bare root alone cannot prove the level
or grant a Note's body was given under, so a read that gives one (`notes.get`,
`notes.block_reference`, `notes.revisions`: `NOTE_BODY_READS`) names
`note_body_projection` (`NOTE_BODY_PROJECTION`) on its receipt, and a delivered
receipt without it — written while the Note was recorded bare — never continues
its context or gives its replies back (`legacyProjectedReadsDelivered`), however
the share changed: narrowed to the summary, or revoked and granted again before
the next judgement, as much as revoked (`personReadsDb` "isolates a context given
a Note's body by a build that recorded the Note as a bare root").
An annotation's discussion (`reader.annotations.threads`) pins each thread and
comment it gives as bare `reader_comment_thread` and `reader_comment` roots
beside the annotation and its document, judged on every continuation by the
discussion read's own predicate (`reader/discussionReleaseGate.ts`,
`readableReaderDiscussionRoots`: a thread not archived, a comment active in a
thread not archived; held `FOR SHARE` thread then comment, after the
annotations, in their writers' order), each at the generation it was given
under (`access_revision`, migration 0055, stamped by the release's final
judgement in the read's own snapshot): a thread's advances when it is archived
or restored (a resolve, a reopen or a new comment leave it), a comment's on any
change of its text or status. Archiving one thread or one comment through
`updateThread` / `updateComment` stops exactly the contexts given it, and so
does an archive undone, or a comment rewritten (archived or not), even when no
judgement ran in between; a fresh read continues at the new generation.
A receipt without `reader_discussion_projection` (`READER_DISCUSSION_PROJECTION`
= 2) pinned only the annotation and document, and one of projection `1` pinned
threads and comments without their generation: both are isolated the same way
(`personReadsDb` "stops the context given an annotation's discussion once that
one thread alone", "once a thread given is archived and restored").
Other bare roots — objects a read delivers without an own gate (`ownGate`), a
Source gate or one of the gates above: for example Memory or Activity given
without its `content` gate, a Proposal, a Plan, a Board, a Task evaluation, a
Note collection or a Learning row — are still judged on continuation only by
the Space's live switch and membership, the Team reader authority (Projects,
Rooms) and their Source lineage, not by their own ACL: an object-level
revocation of one of them that keeps the Space and Project does not yet
retire a retained context holding it (open; each needs its browser gate wired
here as Task and calendar are).

An earlier private build gave the model conversation titles and unpinned
person-written message text. A release record holding what it wrote — a
`room_conversation` root without `level: "summary"`, a bare `conversation`
root, or a `room_message` root in a record before version 26
(`ROOM_MESSAGE_ROOTS_SINCE`) or with a level — is never continued
(`parseSourceDependencies`). A notice naming a `room_message` beside its
conversation is shown to a member only while every such message is still on
the visible transcript they read (`roomMessageReadableSql`), so a branch switch
drops the whole group and a switch back shows it again (`visibleEgressGroups`);
the context that holds the message stops and resumes with it. A transcript
card without the current projection is such an earlier receipt: its note
states only the receipt's counts and reason, never who wrote what the model got
or what of each message it got.
`personReadsDb` "shares a Room's active conversation list as each
conversation's own record" covers the list's projection, ledger, notices and
card, a transcript giving typed and pasted messages and never the Agent reply
or a shared Gmail summary (by page and by `message_id`), the members' notices
naming the messages and their branch switch, an undisclosed Team, an empty
page, a conversation archived outside and inside the page after the snapshot,
archive, removal from the Room or Project, a conversation under another Room,
and the earlier build's records and notices; "pages a Room's conversations for
the model by their own records alone" covers the creation order against a
browser list ordered by activity, `limit=1` and the next page, pages unchanged
by a later message, retitle and update, the receipt's projection on the card,
and an unmarked receipt whose context stops. `roomsDb` "gives a member's
personal Assistant the Room messages people wrote" sends through
`room.message.send` (direct and queued release, described typed, appended and
not at all), and covers history without a description, an attached message
given without its attachment, a long text read on to its end across passages,
`limit=1` pages that skip the reply and shared summary without a gap, the
receipt and the card `readPersonalAccountResults` builds from it, the ledger
and roots, the Space's model switch turned off alone stopping the context, and
a removal from the Room. The browser journeys cover the card's notes
(`personal-assistant.browser.mjs`) and the composer's description of a real
undo/redo and paste (`room-handoff.browser.mjs`).

The Agent library (`/agents`) creates, configures and directly uses Agents
with no Project or Room. A Project's Agent list is a separate, Project-owned
reference (`project_agent_links`, [PROJECTS](../architecture/PROJECTS.md#project-agents)):
the same Agent can be on several Projects' lists and in several Rooms without
being copied, and each Room conversation keeps its own Conversation × Agent
host thread and CLI state (see [rooms](rooms.md)). Ordinary direct chat in a
Project excludes managed Assistants and follows the
[Project Agent admission rules](../architecture/PROJECTS.md#project-agents).
That conversation is a direct session with Project context — it is in
no Room, carries no Room transcript, and its Run gets the same Project tool
allowance as other Project-placed direct turns. On a Host it is its own
Conversation container keyed by the Session (see
[Host container selection](hosts.md#direct-chat-containers-and-archives)).
After creation, a validated `return_to` (`projects/agentCreationReturn.ts`)
carries `created_agent` back to the [Project Agents page](../architecture/PROJECTS.md#project-agents)
or Room members. Adding the Agent to the Room still requires an explicit
roster action. An Agent page has no list of executions; its work is read in
Conversations, Tasks and Projects, where an old `/runs` link also leads.

## My Agents (cross-Space list)

`GET /api/v1/me/agents` (`agents/myAgents.ts`, DTO `MyAgentsPageSchema` in
`packages/protocol/src/myAgents.ts`) is one person's Agents across every
Space they are an active member of; the web page is the user-scoped
`/my-agents` (`MyAgentsPage`), reached from the rail, and an in-Space
`/agents` index redirects there. It is person-scoped: the route ignores the
browsed Space (`X-Rainver-Space-Id` or `?space_id=`) and the web call sends
none, so a direct open, a refresh or a Space the person left never refuses it;
a signed-in person with no active Space gets an empty page (`resolvePerson`),
while a missing, invalid or expired session is still refused.
An Agent name links to its detail page when the person can open that page.
The page keeps the Agents scene navigation (desktop sidebar, mobile tabs).
`?space=<id>` narrows it to one Space (a Space the person is not in has no
entries). Its in-Space scene entries and Roles/New agent buttons follow the shell's
[all-Spaces, choose-a-Space and unavailable-link rules](../architecture/FRONTEND_INFORMATION_ARCHITECTURE.md#3-home-and-space-scope-model).
It refreshes quietly while visible:
the refresh re-reads the whole loaded range in server-sized pages (so more
than 200 loaded entries are never cut back). Each page carries the `revision`
of the whole filtered list, computed in the same statement as the page and
its total: the SHA-256 of one JSON array per entry, in list order, of exactly
the values the response shows (`agent_id`, Space id and name, name, status,
description, `access`, `management`, `plugin_id`, home Project id and name —
not its Rooms, read per page after it). `access`, `management` and `plugin_id`
are projected once in SQL and returned as they were digested, so a Room-only
entry's hidden role source, description, home Project or ownership never
reaches the revision, and a null, an empty string and a field boundary stay
distinct. The pages are stitched only when they all carry one revision, so
they were cut from one list and repeat or skip nothing, whatever moved, and an
access change between the reads also counts. Otherwise the refresh starts
over, at most three times, then keeps the current answer
(`myAgentsPaging.ts`). Every page still runs the live gates. Only the latest
refresh writes: one is dropped if a newer refresh, a reload or "Show more"
started or finished meanwhile for the current filters. Pending reads are
discarded when the page unmounts or the session changes. Earlier filters’
pending requests do not block or invalidate a refresh. "Show more" (`readMore`) reads the page at the
server position after the last entry and appends it only when it carries the
shown list's revision; otherwise the list moved since it was shown (an entry
added, removed or moved across the pages), and the shown range together with
the new page is read again through the same bounded `readRange` and replaces
it, so it repeats and skips nothing. A list that never settles keeps what is
shown and offers Retry; a reload or filter change meanwhile drops the answer.
Rooms and plugin states are read live per page and change on the next
refresh. It adds no authority:

- An Agent is listed when the ordinary Agent content gate (`contentReadSql`)
  admits the person, or when `roomAgentUseSql` admits them in one of its
  Space's Rooms of an active Project (`access`: `owner`, `shared` or
  `room_only`); an archived Project's Room admits no entry. The listing
  form of that predicate (`anyAgentStatus`) ignores only the Agent's own
  status, so a stopped Agent stays listed for the people its Rooms admit; it
  never decides execution. Archived and managed Assistant Agents are not
  listed.
- A Room-only entry carries its name and the person's admitting Rooms only:
  no description, home Project, detail, direct chat or plugin source
  (`plugin_id`, `plugin_state` and the plugin page are omitted, only Rooms that
  work for the person now are named, and `source=plugin` never matches it). Every Project and Room
  named passes the person's own read/membership gates; a Room in a Project
  they do not read is never named.
- `management` is `canChangeAgent`'s rule (owner; Space owner/admin for an
  unowned Agent). `GET /agents/:id` returns the same answer as `can_manage`;
  the detail page disables every editing control otherwise and says who
  manages it.
- The Room summary counts Rooms where it works for the person now: the
  Agent is active, `roomAgentUseSql` admits them, the Project is active and,
  for a plugin's Agent, the companion admission's plugin conditions hold for
  that Project (`plugin_state`: `ready`, `unbound`, `disabled`). Zero shows
  "no Room available" and keeps the entry; one names its Room; several
  expand by Project. Each link opens the Room, detail, direct chat or the
  plugin's Project page in the Agent's own Space.
- Filters are server-side: `manage=all|manageable` and
  `source=all|mine|shared|room_only|plugin`.

The Web personal Assistant shares the My Agents browser read. Each result
follows its Agent's own Space model-release policy. A Room-only entry keeps
the browser's redactions. Released pointers name the Agent and each
Project and Room present in that entry. When a Space is withheld, the model
page excludes the cross-Space total and revision.

Reuse / Dependency Check. This entry reuses `listMyAgents`, its person-only
identity resolution and the catalog's existing per-Space delivery policy.

### Stopping an Agent

A manager stops an Agent from its detail page (`agent.update` with
`status: "disabled"`, after a confirmation) and restores it the same way.
Only the status changes: configuration, versions, Runtime Profiles, Project
links, Room seats, grants and history stay. Its definition and existing Runtime
Profiles stay editable (`agent.runtime_profile.update` admits a stopped
Agent), but a new Profile is not: `agent.runtime_profile.create` and
`ensure_host` refuse it, so the detail page offers no New profile and composes
no first Profile for it, and says to restore it first. A stopped Agent accepts no new
request from any entry: direct chat (`getAgentForChat`), Room dispatch and
Run claim (`roomAgentUseSql`, `checkRunExecutionAuthorization`), Room
candidates, delegation, and every new Run (`createQueuedRun` refuses a
non-active Agent with 409). Stop shares one row-lock boundary with Run
admission: enqueue reads the Agent `FOR SHARE` in the Run's own transaction,
and every claim (direct, Room or plugin) re-reads its status `FOR SHARE` as its
own statement after the Room, conversation and plugin locks, refusing a stopped
Agent (`agent_not_active`) before the Run is `running`. A stop that commits
first is seen by both; one that does not waits until the Run is queued or
running. A Run already `running` is not interrupted. Restoring re-admits it wherever current access
holds at that time. Removing it from one Room only ends that Room seat; it
is not a stop. Archiving a Project takes the same kind of boundary for Room Runs: every Room claim (ordinary or plugin) share-locks the Room's own Project row (never the Project the Run names), re-reads it as its own statement, and refuses (`project_not_active`) when it is no longer active, so an archive that commits first starts nothing there and one that does not waits until the Run is `running`. A Room Run works in its Room's Project: enqueue refuses one naming another Project (409; a Run Group's scope key already ties it), and a stored Run that names another is refused at claim (`run_project_mismatch`). A Room Run naming no Project keeps the Room's Project as its authority; a plugin's companion Agent still requires its Run's Project and is refused without one. Reading an archived Project's history is unchanged. Tests: `server/test/myAgentsDb.test.ts`.

## Frontend Agent Configuration Surfaces

Runtime environment has one model-source control
([provider policy](provider-policy.md#one-model-source-control)); the Profile's
backend mode follows from it and is not a separate choice. Below it
`RuntimeTrialPanel.tsx` re-runs the free check whenever the draft changes or
the window regains focus, and shows the source and who may be charged before
the separate button that sends a real trial message. A changed source marks an
earlier result no longer valid. Links to Host, Model Services and Retrieval
settings open in this Space in a new tab, so the draft stays; the Host
picker's own links do too, and it re-reads the Host on return. Where the viewer
cannot change that setting (the built-in Host without instance administration,
outside sending without Space administration) the panel names who can instead. See
[Checking and trying a model source](../architecture/AGENT_RUNTIME_AUTHORITY.md#checking-and-trying-a-model-source).

The React `agents` module (`apps/web/src/modules/agents/`) renders the product-level UI over
the backend role → AgentVersion model. No mock/hardcoded role or agent data
remains; every card is backed by an API call.

- **My Agents** (`MyAgentsPage.tsx`, `/my-agents`) — the cross-Space list
  described in "My Agents" above.
- **Role Library** (`RoleLibraryPage.tsx`, `/agents/roles`) — lists the
  system catalog roles from `GET /agent-roles` (no plugin Roles). Each card shows name, description,
  category, scope, visibility, status, current version, and input/output/safety summaries
  (derived from the current role version config). Actions: **Create agent**, **View details**.
  Roles are presented by their own identity (e.g. *Activity Reflector* = the reflection
  factory). "Daily Reflector" is not a role — it is simply a name a user might give an
  Agent created from *Activity Reflector* and scheduled daily; scheduling is an instance choice,
  not a role property, so the library does not conflate the two.
- **Role Detail** (`RoleDetailPage.tsx`, `/agents/roles/:id`) — read-only Inputs/
  Outputs/Schedule/Safety views of the current role version; deployment
  backend is provisioned separately from the role.
- **Create from Role** (`/agents/roles/:id/use`) — the New Agent form with the
  Role's defaults filled in; it creates through `agent.role.instantiate`. See
  [Creating an Agent](#creating-an-agent-one-flow).
- **Agent Detail** (`AgentDetailPage.tsx`, `/agents/:id`) — Stop/Restore and every
  editing control only when `can_manage`, otherwise read-only with who manages it
  (view controls such as Profile switching, raw JSON, version configs and catalog
  retry stay usable; a Space owner/admin is told Access remains theirs);
  direct chat, and Reset context on the viewer's own online Host, only for an
  active non-plugin Agent that is not a managed Assistant (an Assistant works
  in its Rooms and has no content Access of its own, so none of these controls
  is shown; a viewer who cannot configure its Runtime is told so). A Host the
  viewer's Host list does not include is named generically in the header and
  in Runtime environment's Host picker, never by id and never guessed offline
  (the picker calls it "not in your available list" only after its target list
  loaded, with or without a Project; in its first frame, while it loads or
  after it failed it is just the saved Host);
  a failed refresh of the viewer's Host list keeps the last one;
  a Provider is named by `provider_name`; a Profile being composed, not yet
  read back, not loaded or bound to no Host names no Host, and a Profile not
  read back yet (or none confirmed) gets no composer. Tools and Schedule
  drafts reseed only when the current version id (or the right to change it)
  changes, never on a reread of the same immutable version. Each visit to a detail
  is its own entry (A → B → A is three), and leaving the page for another
  route (chat, Work history, My Agents) ends its entry too: only the latest
  read of the current entry lands, a route change clears the previous Agent's
  detail, runs, proposals, dialogs and pending states at once, and a slow
  answer, save, toast, read back or lock of an earlier entry is dropped, even
  for the same Agent. A change of user or Space opens a new detail, and a
  session change invalidates in-flight callbacks. A failed first read shows that Agent's own error with
  Retry (not found for 404) instead of the last page. A 403/404 from any read
  of the page (detail, versions, Profiles, runs, proposals or Assistant
  preferences, even beside a detail that still answered or failed) or from a
  committed command's own read back is a withdrawal of access, acted on as
  soon as it answers, without waiting for the page's other reads (the Host
  list among them): the page drops everything read under it, open dialogs,
  editor drafts and pending writes, ends the entry and says not found.
  Refusals follow the visit, not the read generation: a refusal answering a
  read of this visit that a newer read already replaced, or a preferences read
  whose tab has since closed, withdraws access too; the read generation
  decides only which successful answer is shown. A command whose receipt
  arrives after its visit ended (the page left for another route) sends no
  read back: each command API call asks the coordinator's `beforeRead` between
  its receipt and its GET. Two main tabs; **Overview** is the
  default for every Agent, the managed Assistant included
  (`AgentOverviewPanel.tsx`): name and description (an identity edit sends only
  those fields), a readable source (role by name, plugin, system or direct;
  prompt-library source), the **default model** quick switch
  (`AgentDefaultModelCard.tsx`), the complete **work guide** and recent
  status (last run, pending proposals). The work guide is the current
  version's `system_prompt`: one free text shown with its paragraphs and saved
  whole, exactly as written (`agent.config.update` with only `system_prompt`).
  There are no fixed sections, summary or second guide document. The managed Assistant's
  identity and guide are marked system-managed and are not editable here. A viewer
  whose access withholds the prompt (`system_prompt_withheld`) is told none is
  shown; an empty guide is shown as empty. A blank or unchanged guide or identity
  is not saved (each save appends a version). The quick switch reads
  the Profile actually marked `is_default`, never a Profile previewed in Runtime
  environment, and writes only `model_name` through `agent.runtime_profile.update`
  with `expected` naming that it is still the default on the same backend,
  Provider whose catalog listed the model and model it replaces; on a 409 it
  reloads and asks to choose again. A model draft belongs to the Profile,
  backend mode, Provider and model it was typed against and is discarded (not
  merely hidden) when any of them changes, so it never returns after A → B → A.
  Every write goes through one coordinator owned by the detail page
  (`agentDetailWrites.ts`), with one lane per kind: definition (identity,
  guide, Tools, Schedule, restore), Profile (quick switch, Save, New profile
  and Profile switching), Assistant preferences, Stop/Restore and Reset
  context. A lane closes synchronously before its command is sent and stays
  closed, across tab switches (a remounted tab cannot send a second command
  with a new idempotency key), while the command is in flight and, once it
  committed, until a read that started after the commit shows its target: the
  version list holding the version the command's receipt says its own
  transaction created (`created_version_id`, never whatever a later read finds
  current), else a current version other than the one it was built on (every
  config write and restore appends one); the Profile list holding the receipt's Profile; a
  preferences read; any detail read for Stop/Restore. A command that committed
  (`commandSaved` on the API error when its own read back failed; a Profile
  command also carries the receipt's `profile_id`, and Stop/Restore's read back
  is wrapped the same way) is never reported as a failed write. When a newer
  read replaces the one a save awaits, the save follows the newer read instead
  of waiting, and a read superseded or for an ended entry never reports or
  relocks. Otherwise it is reported once as saved but not read back, with one
  notice and a read-only Retry above both tabs; the Retry reports failure only
  for the part it was for (definition, Profiles, or Stop/Restore, which the
  detail read alone confirms) or a lane still unread. A read-only Retry stays
  disabled with a spinner until its read answers. An
  open identity or guide editor stays open while its own write is in flight;
  a committed Profile not read back keeps its place in the Profile picker, and
  a quick switch keeps showing the model it wrote. Preferences show "saved but
  not read back" (not "could not load") when a remounted panel still cannot
  read them. The preferences shown are the detail's confirmed value, shared by
  every tab; reads and a save's read back land in the order they started (a
  read back starts when its receipt arrives), so a later-started read that
  answers first is not overwritten. A panel remounted while a save was in
  flight switches to what that save wrote when it answers, and its next save
  starts from it; a remounted panel shows only what was confirmed after its
  own read started, so a remount whose read fails says so rather than showing
  the earlier value. A save whose own read back failed is confirmed (reported
  saved, lane reopened) by a preferences read of the same entry that started
  after its receipt arrived and already answered; a read started before the
  receipt never confirms it. Rendered alone (outside the detail), the panel
  clears what it shows on any refusal, a save's own read back included, and
  offers only Retry, which reads under the new access (read-only if that is
  what remains). A read that answered renders as loading until its values
  are applied (before paint), never as a transient failure banner. A Runtime environment Host picker without the right to
  change it shows the saved Profile's target from the same render (an unbound
  Profile shows none), so no unsaved Host, folder or runtime choice stays on
  screen; any other reseed of the Profile form (a new definition version or
  reread Profile) remounts the picker too, so its unsaved Host does not
  outlive the reseeded target. The Host draft is bound to a seed derived in
  render (Profile, its `updated_at`, definition version, access), which is
  also the picker's key: each reseed mounts it once (one target read), with
  the reseeded target from its first render, and the draft is dropped, so a
  seed that recurs (access lost, then regained) starts from the saved target.
  Because a seed can recur, a picker's own requests are bound to its mount,
  not to the seed: an Install (or directory registration) that answers after
  that mount was replaced (Profile A → B, A → B → A, access lost and regained)
  neither rereads targets nor emits a selection, so it cannot change the
  current Host, runtime or provider binding. Within a live mount, every Host,
  workspace mode, Location, runtime or installation choice starts a new
  selection generation; an Install whose receipt or reread answers after one
  (switching away and back to the original choice included) still rereads
  targets but selects nothing, so it cannot overwrite the newer choice or
  reset the provider binding. The copy that reread lists stays unselected:
  the installation select shows a bound installation only, otherwise a
  disabled "Choose an installation" entry, so Save is not offered a target
  that only looks set; choosing the copy binds it. Without a newer choice the
  live mount selects the installed copy as before. Tools and Schedule are edited only from the version whose id equals the
  detail's `current_version_id` (a version list without it is treated as a
  failed read) and send that id as `expected_current_version_id`; a 409 is
  reported as changed elsewhere and rereads. Every version list, read or
  cached, is projected at the guide access the same detail read computed. An
  open identity or guide editor closes and drops its draft in the same render
  in which editing stops being allowed (access narrowed, guide withheld, or a
  committed change awaiting read back), and its Save rechecks that. A failed
  version read is reported with Retry; it neither disables definition edits
  (the Agent's `current_version_id` decides) nor hides Runtime environment,
  whose Profiles do not depend on a version. A failed refresh keeps cached
  versions only while they still contain the detail's current version, and
  removes the guide from them as soon as the detail withholds it, so version
  history never shows a guide the detail hides.
  A failed Profile read is reported with Retry (the last confirmed Profile
  stays shown), never as "no default Profile"; with no confirmed Profile,
  Runtime environment does not compose a new default Profile until a read succeeds.
  Losing the right to change a definition or Profile drops the Tools,
  Schedule, Runtime Profile (the Host picker's own unsaved Host, folder and
  runtime choice included) and quick-switch drafts, so they do not return
  when that right does.
  A viewer who cannot configure the Runtime gets no Provider catalog read there.
  The server keeps every omitted Profile field, and conversation session settings
  are untouched. It lists the bound ModelProvider's models, or takes a typed
  name when the Provider lists none or the list fails to load. A runtime-native
  default has no Profile-level model to switch. With no default Profile it
  offers Runtime environment instead of guessing one, except for a stopped
  Agent with no Profile at all: there it says to restore the Agent first, since
  Runtime environment could not create one. Writes follow the Runtime
  Profile permission (`can_configure_runtime`); a viewer who cannot write sees
  the current model without a catalog read. Tools, Schedule and Version history
  writes follow `can_manage`, so they stay disabled for the managed Assistant.
  **Advanced settings** groups the existing panels by purpose, unchanged in
  behaviour and permissions: **Runtime environment** (runtime profiles),
  **Tools & permissions**, **Inputs & outputs**, **Review & safety**,
  **Schedule** (editable), **Version history** (history + restore) and
  **Assistant preferences** (the managed Assistant only, read and written on
  that Assistant's own Project via `?project_id=`, or the Space's for the
  Space's own; `can_configure` decides editing). There is no
  per-Agent list of executions.
- **Policy → product mapping** (`policyMap.ts`, rendered by `ConfigCards.tsx`) is the single
  source of truth that translates `context_policy_json` → input cards (capture inbox / approved
  memory / previous reflection summaries / sessions / Project Folder), `output_policy_json` → output
  type cards (task/idea/memory proposals, reflection summary artifact, wiki/archive), with memory
  outputs always shown as review-required; `tool_policy_json` + `memory_policy_json` → the
  "this agent can / cannot" safety statements and a derived review posture (Strict/Balanced/
  Draft-friendly, read-only since the backend has no editable review_mode);
  `schedule_config_json` → manual/daily/interval/cron summary; runtime profiles → runtime/backend/
  Host/installation choices. Raw JSON appears only behind an explicit **Advanced** disclosure (Runtime
  environment, Version history).

Not built on this surface: full scheduled reflection execution, marketplace /
sharing / import / export, role inheritance, runtime use of roles,
direct memory writes, or faked frontend data. There are no role
create/publish endpoints; roles are catalog files and the Agents UI does
not author custom roles.


<a id="creating-an-agent-one-flow"></a>

## Creating an Agent

**Blank Agents and official Roles.** Both use `AgentFormPage`. My Agents
opens `/agents/new` without query parameters. A Project's Agents page and
a Room's **Create a new Agent…** open it with `project` and `return_to`.
The **Start from** card offers **Blank** or an official catalog Role.
Choosing a Role carries the query to `/agents/roles/:roleId/use`. The Role
Library and Role Detail pages can open that route directly.

Both routes load the Project list and submit `project_id`. A direct Role
link keeps any carried Project. **Start blank instead** clears all
Role-derived fields and policies. If the Role is unavailable here (for
example, a removed or plugin Role), the page offers a link to the blank
form and cannot submit to that Role. An accepted `return_to` is a way back for
an Agent of that Project only. **Create** follows it when the Agent was made
for the Project it belongs to, judged by what was submitted, also when the
answer was lost and asked for again; with another Project or none it opens the
Agent instead. **Cancel** returns to where the form was opened from, unless
another Space is open by then. Creation automatically links a standard Agent to
the selected Project. On return with `created_agent`, the
[Project Agents page](../architecture/PROJECTS.md#project-agents) may prompt
Project writers to add the Agent only if it is absent from the loaded list.
Adding the Agent to a Room still requires a separate roster action.

**Where its model comes from.** The form shows the default of the Space the
Agent will be placed in (the Project's, else the person's Personal Space,
whatever Space is open) and names that Space. Nothing has to be chosen: what
is shown, tried and created with is the copy the server would bind
([`runtime-default/target`](../architecture/AGENT_RUNTIME_AUTHORITY.md)), sent as
`expected_default_runtime`. While that runtime is being installed or upgraded
the default can be neither tried nor created with; the form says so, asks again
every five seconds, and offers a source of its own meanwhile. A default that
changed since it was shown is refused, read again and kept for the person to
confirm.
**Choose for this Agent** opens the [model source
control](provider-policy.md#one-model-source-control) and the Host picker,
starting from the default, and sends `runtime` (runtime, Host, installed copy
and an optional service with its model). `useNewAgentSource.ts` holds both.
Services are read from, and added to, the placement Space. When a changed
Project moves the Agent to another Space, a service that Space lacks is taken
back and has to be chosen again. A Host page link
(`?host=&runtime=&installation=`) preselects that copy; it is a suggestion,
checked against the person's own execution targets, and falls back to the
default when they cannot use it. The [free check and the
trial](../architecture/AGENT_RUNTIME_AUTHORITY.md#checking-and-trying-a-model-source)
work before anything is created. A trial still running when the form is left or
moves to another Space is stopped where it was started, and a notice says
whether it may be charged; another Project of the same Space goes on with it.

**Create once, lose nothing.** Only the two buttons create; Enter in a field
does nothing. **Create and start chatting** opens the conversation (a Project's
Agent in that Project); **Create agent** opens its page. With `return_to` only
**Create agent** is offered. A refusal keeps every entry, and the next press is
a new command. When the answer is lost the entries are locked and **Ask again**
sends the same command with the same key, so it finds or makes that one Agent.
A creation that succeeded but could not be read back continues from its
receipt. The draft lives in the page: leaving or reloading it discards it.

**Plugin Roles.** New Agent and the Role Library exclude plugin Roles.
The plugin's own page in the Project uses `PluginAgentSetup` to list Roles
with `?project_id=`. It reuses an authorized Agent or creates one
through `agent.role.instantiate` with that Project. It then calls
`room.agent.add` separately, with Room sharing confirmation when required.

Creating a plugin Agent requires Project write access in an active Project where the
plugin is bound and enabled for the person. Archived Projects list no
plugin Role. The server takes locks in binding order (shared plugin scope,
Project, binding row), then rechecks enablement and binding. A concurrent
disable or unbind either commits first and hides the Role or waits until
the Agent exists. The Agent runs only where the plugin is set up. See
[OFFICIAL_OPTIONAL_MODULES](../architecture/OFFICIAL_OPTIONAL_MODULES.md),
Agent Roles and Companion Agent admission.

**Room presets.** The Room roster uses `room.agent.add_preset` to create
and add a private Agent. See [Room-only sharing and preset confirmation](rooms.md#mutable-roster-and-room-only-privacy).

The [Project Agent link](../architecture/PROJECTS.md#project-agents) can
store a default model for that Project and Agent. There are no sub-agents
or custom Role publication. A Project preference an Agent learns is
proposed as Project memory through the existing approval.

## Editing autonomous resources

Open an Agent's **Advanced → Tools → Autonomous resources** to change the
Skill and Data Pack lists independently. New Agent forms start with the chosen
Role's lists and load the choices admitted for that Role. Creation and context-policy edits validate the same resource types, applicability, and limits. The resource-only edit on `POST /api/v1/agents/:agentId/config`
takes `system_resources` and `expected_current_version_id` and writes a new
AgentVersion. Standard Agents follow their Agent owner; managed Assistants
follow the same owner rule as Assistant preferences and Runtime Profiles.
A managed Assistant keeps its seed lineage and carries its explicitly
configured resource lists through later seed updates, including empty lists.
Existing AgentVersions without declarations continue with empty lists.

## Adopting a new Role release

An existing Agent keeps the AgentVersion it copied. The PhD Application
Assistant Role guides default opportunity batch saving, supervisor and lab research for
a chosen application, and draft review through that application's materials. Dedicated Project creation adds the current Role as a replaceable
mainline member alongside the managed Project Assistant. The discovery shortcut
addresses the active Role member through the ordinary Room message routing. To adopt it in an existing Project, create the assistant from the dedicated
Project Overview or, in an ordinary Project with the plugin bound, Applications (`PluginAgentSetup` → `agent.role.instantiate`), which copies the
published Role and records its source version. That page compares
each Agent's `source_role_version_id` with the Role's `current_version_id`.
Only an Agent read with the current release counts as current: a Room
candidate the Role's Agent list did not show is never the default either. A
placed current-release Agent wins over an earlier one, within a Room (an
upgrade adds the current Role beside the earlier Agent) and across the
Project's Rooms; an earlier-release Agent is shown only when no Room has a
current one, with a note to use Change (a read-only viewer is told a Project
writer can set it up instead). An earlier-release candidate is labelled as such
and is never the default pick (the default is a current-release Agent, else
Create), so reuse cannot silently select an older release; a candidate the Role list did not
show is labelled "release not confirmed". Each visit of the card (one plugin in
one Project while it is mounted) is a new, never-reused token: switching to
another Project or plugin drops its pick, open editor, pending share and an
Agent created for the previous Project, and after A → B → A or leaving the page
an answer for an earlier visit changes nothing, sends no further write, does
not end the current setup's busy state and opens no Room (an add that
succeeded but was left before its read back returned does not open the old
Room). Add it to the Room
through the ordinary Room add, and archive the old Agent from My Agents if it is
no longer wanted. Owner identity and Room roster changes stay the owner's.
There is no in-place "upgrade from Role" command. Agents already on v2 receive
newer Data Pack content and newer releases of the same builtin Skill key
automatically, because those resolve at run time by id and key.

## Built-in Roles (no built-in concrete agents)

The catalog supplies Role definitions without pre-creating an Agent in each
Space. The public Role Library offers five reusable Roles. Each requires
proposals for durable changes.

- `activity_reflector` (`reflection`) — model-only. The model classifies captures
  and activity (`classification_mode: model_selects`) and can emit typed
  proposals. Processing activities requires a run-level reflection summary.
- `memory_reflector` (`memory`) — model-only. It can propose updates, merges
  or deletions, or return `noop`. It never writes memory directly.
- `knowledge_curator` (`knowledge`) — proposes knowledge items, relations and
  source links. `answer` is a `knowledge_kind`. Sources remain separate from items.
- `research_reader` (`research`) — summarizes selected sources, raises open
  questions and proposes knowledge with source links. No web search or crawling.
- `coding_reviewer` (`workspace`) — read-only review, reports and suggestions.
  No file writes, shell commands or patch application.

Two other catalog entries have different access rules.

- `personal_assistant` (`assistant`, `system_internal`) supplies the seed for
  managed Space and Project Assistants. The public library and user creation
  flow exclude it. Its output policy allows `chat_message`, `noop` and proposals
  for follow-up tasks, memory updates and knowledge creation.
- `phd_application.assistant` (`applications`) is a plugin Role. It requires a
  readable, active Project with the plugin enabled for the viewer and bound
  to that Project. [Creating an Agent](#creating-an-agent) from this
  Role also requires Project write access.

Ordinary Project and Room creation stays independent of Assistant backend
configuration ([ADR 0018, decision 4](../decisions/0018-room-as-visibility-boundary.md)).
Opening a Conversation draft in a Room without a manager creates or reuses
the managed Project Assistant as its immutable manager. Dedicated
[PhD Application setup](#adopting-a-new-role-release) provisions that manager
during Project creation and adds the plugin Role's Agent as a separate,
replaceable mainline member.

See the [Agent Role Model](#agent-role-model-factory--instance) for personal
Space provisioning, the limits of scheduled seed reconciliation, Run admission
and who can configure each Assistant. Preferences (`agent.default_assistant.settings`)
shape defaults only. They cannot change the core prompt or hard policy.

There is no `general_chat` Role, generic DirectChat or implicit global Agent.
Each Agent Run pins an Agent and its version. Dispatch requires a runtime
profile snapshot. Undispatched Agent Runs may lack one, including coordinators
that finish without starting execution. ProviderTask Runs have neither an
Agent nor a runtime profile.

Room speakers share the initialized
[Conversation × Agent binding](rooms.md#conversation-backend). For ordinary
Host-bound direct chat, see [container selection, reset and archive](hosts.md#direct-chat-containers-and-archives).
In ordinary direct chat, `directTurnVisibility` sets Run visibility on send,
while `retryTurn` always queues a new `private` Run for an accepted retry.

The catalog also omits `coding_task_agent`, `research_scout`, `source_processor`,
`weekly_planner`, `finance_reviewer`, `health_reviewer` and `task_manager`.

Memory reflection (`POST /api/v1/sessions/:sessionId/reflect`) writes a
`memory_create` proposal from the recent transcript. It does not run a
capability or a built-in Agent. The `memory_reflector` role is the factory
for a standalone reflection Agent. Do not route that request through
`memory.reflect`.

Agent runtime tests exercise ACP or inject a narrow test execution port. The
planned `capability` entry is not an implemented no-credential Agent runtime.

## ACP Runtime Registry

The currently implemented Agent runtimes are `opencode`, `claude_code`, and
`codex_cli`; all use the shared ACP adapter/controller. OpenCode supports both
`runtime_native` and `model_provider`; Claude and Codex currently use their
Host-local native login. Planned `capability`, Gemini, and generic custom
entries are not selectable Agent execution paths. Runtime-specific Host,
workspace and isolation facts come from the runtime registry and are enforced
by routing and the Host daemon.

## Invariants

- Every Agent Run is dispatched to an execution Host and uses ACP; there is no
  Server-owned Agent loop or `model_api` Agent runtime
- Runtime identity and backend mode come from the selected AgentRuntimeProfile,
  never from AgentVersion or a Host-global provider default
- Provider secrets remain server-side; native logins remain on their execution
  Host
- Context snapshots captured at run creation stay immutable
- No vendor adapter is the source of truth for memory, policy, or audit
- `agent_version_id` on `Run` is immutable per row — historical runs stay reproducible after edits to `Agent`
- Profile edits leave historical Runs intact. [Later routing](../architecture/AGENT_RUNTIME_AUTHORITY.md#run-authority-and-snapshots) can overwrite `runtime_profile_snapshot_json` on the same Run.
- `AgentVersion` is append-only — prior rows are not rewritten in place
- Public post-create execution config mutation is owner-direct. `PATCH
  /agents/{agent_id}` and `POST /agents/{agent_id}/config` append an
  `AgentVersion` and may advance `Agent.current_version_id`. There is no
  config-proposal route, and these writes do not record proposal provenance.
- Agent configuration is loaded from the immutable AgentVersion path; it is not
  represented by a Memory row or Runtime Context checkpoint.
- The owner config UI (`POST /agents/{id}/config`) and create-from-role overrides
  cannot loosen hard-safety snapshots (tool/runtime policy copied verbatim) and cannot
  expand memory `writable_scopes`, disable memory `requires_proposal`, or turn off output
  `proposal_only` — those are re-stamped from the source version.

## Related Files

- `server/src/modules/agents/` — Agent CRUD and run creation helpers
- `server/src/modules/runs/` — Run creation, listing, and orchestration
- `server/src/modules/runs/orchestrationService.ts` — canonical orchestrator
- `server/src/modules/runs/` and `policy/` — risk/sandbox mapping and file-access adapter validation
- `server/src/modules/runtimeAdapters/specs.ts` — RuntimeAdapterSpec catalog
- `server/src/modules/runs/remoteHostCliAdapter.ts` — the host daemon CLI adapter local CLI execution
- `server/src/modules/agents/` — AgentVersion behavior
- `server/src/modules/agents/routes.ts` — agent HTTP API incl. `/config`, `/current-version`,
  `/versions/{id}/restore`, `/proposals`
- `server/src/modules/agentRoles/routes.ts` — role HTTP API over `catalog/agent_roles/` (the offered specs in `specs.ts`; its four GETs are person reads shared with the personal Assistant, `personReads.ts`)
- `apps/web/src/modules/agents/policyMap.ts` + `ConfigCards.tsx` — policy/config JSON → product cards
- `apps/web/src/modules/agents/{RoleLibraryPage,RoleDetailPage,CreateFromRolePage,AgentDetailPage,AgentOverviewPanel,AgentDefaultModelCard,RetryReadButton}.tsx`, `agentDetailWrites.ts`

## Related Decisions

- [0002-agent-model.md](../decisions/0002-agent-model.md)
- [0004-context-wrapper.md](../decisions/0004-context-wrapper.md)

## Related Docs

- [runtime-adapters.md](runtime-adapters.md) — adapter registry, three-way separation, license notes
- [hosts.md](hosts.md) — execution hosts and the strict-mode namespace
- [provider-policy.md](provider-policy.md) — model provider configuration

## Account personal assistant

The Web assistant uses the shared conversation composer and text editor. Voice
recording uses the personal Space and can append a transcript or send it
with the current draft. The assistant dialog uses the account’s conversation
voice shortcut and the mobile hold-to-talk mode. Images and
Skill references use the shared conversation input validation and message
storage. Local text files and long pastes use the editable text attachment
in the composer. Project Folder references require a Project conversation.

The panel's **Rooms** tab (`personal_assistant/RoomHandoff.tsx`) is how the
person asks a Room Agent for work from the Assistant. They choose one of
their active Rooms in any of their Spaces (`GET /api/v1/rooms` and
`GET /api/v1/projects`, read in each Space), then explicitly a conversation —
an existing one or a new one; none is preselected — and an active Agent on its
roster. Each Space's Rooms and the chosen Room's conversations are read one
page (50) at a time, with **More Rooms in <Space>** / **More conversations**
for the next page only when the person asks. A Space that cannot be read is
reported with its own **Try again** while the other Spaces' Rooms stay
choosable; a reply for a Space no longer listed, or for a read a newer one
replaced, is dropped. **Open in Room** links to that Room and conversation
with the Agent as the recipient ([rooms.md](rooms.md), "A person's message
routes by default") and closes the panel so the Room's composer is in view. It
is only a link. Nothing of the Assistant conversation, its attachments or the
model's output is carried, and the choice is not remembered. The Assistant's
model and Runs neither choose nor start the Room's work, and the Assistant has
no `agent.delegate`. A person can also use **Share selected context** before
opening an existing Room conversation. Write a summary, select any eligible
text from the loaded private history and review the exact message, destination,
chair, Host and audience. **Authorize and send once** starts the addressed
Room turn. A new chat or a Room with no initialized conversation needs setup
in the Room first. See [personal excerpts](rooms.md#personal-assistant-excerpts).
For either way of sending, the Room's
audience, participants and admission decide the Run, and the reply stays in
the Room. Coverage: `RoomHandoff.test.tsx`, `AgentGroupsPage.test.tsx`, the
`room-handoff.browser.mjs` journey (both widths, through the send, a second
handoff started from the open Room page and an older-conversation retry) and the
`personal-assistant.browser.mjs` fixture.

The signed-in shell opens the account assistant in a floating desktop panel
or a full-screen phone dialog. On desktop the background remains interactive,
and the title bar minimizes the panel while preserving the conversation draft. The shell's current Space and Project do not
participate in the account route. The owner's Personal Space stores the
Session and the model preference. A deployed session marked
`wechat_personal` supplies its existing history, and a legacy connector
preference is used until the owner saves a preference in that Session.

- `GET /api/v1/me/assistant?offset=0` returns a page of up to 50 visible-path
  messages and the current turn status, with the latest owned Run's Space
  and available controls. The send receipt triggers an immediate conversation read.
  Poll responses started before a successful send
  cannot replace its busy state. The chat displays the current phase beside
  the composer. Empty replies surface a distinct failure.
  Opening the chat goes to the newest message. Desktop minimization animates
  to the launcher's current position, including when project chrome shifts it.
- While closed, the launcher polls the latest visible reply ID and marks new replies
  with a red dot. Viewing the chat acknowledges the displayed reply.
- `POST /api/v1/me/assistant/turns` accepts text, shared input parts, and a caller-owned request
  UUID. An ambiguous response can be retried with the same message and UUID.
  Reusing that UUID for a different message returns a conflict. Every request
  queues a normal assistant turn.
- The Web personal assistant's `personal.account.read` tool reads what the
  owner can read and answers from it. Selectors: spaces, active or all
  projects, unfinished tasks, recent unread notifications, saved assistant
  model and voice shortcut, `reader_appearance` (the person's own Reader
  appearance — text size, line spacing, column width, typeface and page colour —
  as `GET /api/v1/reader/preferences/appearance` reads it from their user
  settings; it has no Space, so like `settings` it is released only under the
  Personal Space's model egress as the account's settings, `account_settings`
  by the person's id, in the owner's read log alone: never a Team ledger record,
  member notice or B11 read; its card shows the settings as read when its page
  of messages was last loaded (the latest page on each poll, an earlier page once,
  when "Load earlier messages" fetches it — no page is fetched again to refresh
  it), beside the receipt of the turn's last call of that read, and says so in
  both locales — the note below covers only that last call — so a setting
  changed since a successful read, or one withheld then, is not taken for what
  the model got; a card with no receipt says only when the settings were read;
  `personReadsDb` "gives the person's own Reader appearance"),
  `wechat_connector` (the person's own WeChat connection status —
  `connected`, `awaiting_message` or `disconnected` — as
  `GET /api/v1/me/connectors/wechat` reads it by their user id
  (`notifications/wechatConnectorState.ts`); released like `settings`, and its
  card, in the Connectors page's words, likewise says the status is as read
  when its page of messages was last loaded and, only when it has a receipt, that the note below covers the
  turn's last call of that read; `personReadsDb` "gives the person's own
  WeChat connection status"), `catalog` (the shared reads, for discovery) and
  `entry` (one catalog read with its `space_id`, path params and query,
  including paging). The Run tool gateway and its policy checks apply. A live
  owner Web launch reads inside its own transaction as the instructing owner,
  so revocation, a stop or a deleted row is seen on the next call. That
  transaction is one `REPEATABLE READ` snapshot (`withRepeatableRead`), opened
  only after the connection holds the person's Assistant lock and the
  readable Spaces' shared settings fences as session locks. A newly visible
  Space requires another attempt under its fence. The launch, membership,
  Session, attempt and Source Space locks, the
  rows, page and `total`, the lineage judged on them and the receipt see one
  state, never a separate snapshot connection beside the locks. A locked row
  changed after the snapshot (a stop, a membership or Source change) fails it
  with `40001`. An event appended after the snapshot can also claim the
  receipt's event index first. Both conflicts roll back the entire attempt,
  including its read audit, and retry on a fresh snapshot, up to four attempts
  before a 409. The browser card
  (`GET /api/v1/me/assistant`) re-reads its cards the same way. The event
  keeps only the selector and delivery counts. Model delivery
  (`agents/personalAccountDelivery.ts`) decides per row by its trusted source
  Space: the request Space for a catalog read scoped `space`, the row's own
  server-mapped `space_id` for one scoped `account` (`tasks.mine` lists the
  person's tasks across all their Spaces, as its browser route does). Rows
  from the owner's Personal Space return to the launch when that Space allows
  model egress (the same setting as managed search). Rows from any other Space
  the person is an active member of — Team or Household alike — return under
  that Space's own model egress setting, judged live at each read
  (`sourceVerdict` in `agents/sourceSpaceEgress.ts`, ADR 0013 decision 15,
  2026-12-06 amendment): the person no longer a member withholds them
  (`not_space_member`), the switch off withholds them (`model_egress_disabled`).
  Nothing is disclosed or confirmed per turn: `GET /api/v1/me/assistant`
  returns `model_sources` (every such Space whose egress is on, each
  non-Personal one with its live `notifies_members`) and the composer shows them
  for information; `POST /turns` no longer sends them, and an older client's
  `model_sources` is accepted in any shape or length and ignored (never 422). Sources are locked in one global
  order (by Space id). The ledger record and member notice use the Space's
  live notification setting at release; a setting change withholds nothing.
  Receipts written before 2026-12-06 may still name the retired reasons
  `source_not_disclosed` and `source_not_eligible`. Open decision (not
  changed by the 2026-12-06 amendment): a Source connection's reader list
  (`owner`, `allowed_reader_user_ids`, `allow_space_admins`) is the person's
  ACL for its content, but its separate model-facing settings —
  `allowed_agent_ids` and the egress class with `allow_external_model_egress`
  consent, chosen by the connection's owner and applied to every Agent — still
  withhold derived rows from the Assistant's model (`source_not_released`). A released row
  also passes the Source policy of every connection whose content its objects
  carry. The destination is the launch's own (`launchDestinationFor`): a
  provider-bound launch (the binding its executor recorded on the Run's row)
  must hold the proxy lease minted for exactly that launch on that Provider
  and runtime — a lease issued on an external upstream stays external though
  the Provider row is edited to look local, and a missing or foreign lease
  releases nothing. A lease is minted local only when the proxy's transport
  reaches the upstream directly under the profile the grant names
  (`providerNetworkBinding`: a proxied route, `NO_PROXY` not matching, is
  external), and it records that profile's id and digest; the release reads
  the binding again after the Provider and grant locks and releases nothing
  once the profile was replaced, changed, removed or now proxies the upstream,
  and the Provider proxy refuses such a lease's requests (`403
  provider_proxy_route_changed`, judged on the profile held in the same send
  admission transaction that chooses the key), sends them over an explicit direct
  connection (never an environment proxy) and follows no redirect
  (`502 provider_proxy_redirect_refused`) — and its grant must still be active in the Run's Space,
  pinned before the connections are locked; the stricter of the lease's
  class and the live one counts, local-provider trust judged
  in the Space that contributed the content (`agents/personalSourceRelease.ts`, by
  `retrieval/objectSourceConnections.ts`: `objectSourceLineage`, the one
  lineage retrieval projects, the person's reads gate on
  (`readableObjectLineage`) and the release checks. It covers a claim's
  evidence connections, cited objects (with their own lineage, a Note's
  captured text included) and typed references (an Artifact, extracted
  evidence, a snapshot or a Source item, by that record's lineage); a
  relation's source claim or object; a Note's, Knowledge item's or Memory
  entry's provenance (each registered `source_type` by `PROVENANCE_EDGE`: a
  Source record, or the Note, Artifact or Memory entry it was derived from,
  by that record's lineage; an activity, proposal, Run, confirmation,
  imported conversation or outside material as domain-owned; its pinned
  `source_connection_ids` and captured Reader Artifact; a type the registry
  does not record, a missing source id or a link to a missing record is
  unverifiable — a test keeps the map equal to the registry); a Project
  Brief version's `source_refs` citations (`briefCitations`: type and id, or
  a named Source connection; a list that is not one is unverifiable); an
  Artifact's provenance, the Source items holding it as raw or extracted
  document or naming it as their summary (`summary_artifact_id`), the
  snapshots storing it, the Source items, evidence and retrieval context its
  Source post-processing metadata names (`source_item_id`, `input_item_ids`,
  `input_evidence_ids`, `retrieval_context_refs`, a context type outside the
  known content and Project-summary types being unverifiable; a Project's
  published summary carries the connections its citations name — the version
  the writer quoted, which it binds with those connections in
  `project_summary_bindings` (a pinned or searched summary's text, version
  and connections read from the same publication row, the pinned Project not
  bound again from search, and only a summary whose connections are released
  to the run's Agent and destination), else the current publication, a Project
  with none being unverifiable; a retrieval brief's or explain report's
  summary reference likewise), a Project
  research Artifact's Source items and channels, and its canonical
  metadata lineage (`deep_read.following.connection_id`,
  `deep_read.original.snapshot_id`, `reading_history_refs`, the
  `source_connection_id(s)` an Evidence Matrix records, a retrieval
  brief's or explain report's contributing references); a Source item's
  (deleted ones too), snapshot's or evidence's connection; and a
  connection itself. The walk is batched breadth-first (one query per type
  per round, at most 12 levels and 2000 nodes, the roots resolved 250 at a
  time each within those bounds, so a large root set such as a body search's
  candidates costs batches instead of failing every root; a batch whose roots
  together pass the node bound is halved and resolved again, so only a root
  whose own lineage is past it stays unverifiable); a Knowledge item
  or claim list searched by body reads its candidates, their lineage,
  `total` and page in one `REPEATABLE READ, READ ONLY` snapshot
  (`inReadSnapshot`, as a Note list does; inside an Assistant launch the
  launch's own transaction is that snapshot, below); a cycle resolves to what it
  reaches, and a missing, malformed or unknown link, or a walk past its
  bounds, is unverifiable). The connection
  must be live (not archived), let the person and this Run's Agent read it
  (`allowed_agent_ids`) and consent to the Run's actual model destination
  (`runDestination`, judged external when it cannot be resolved or its
  runtime is unknown; the provider row is locked with the release) under its
  Space's egress setting, or the row stays on the card
  (`source_not_released`); the connections are held `FOR SHARE` until the
  release commits. An object whose Source cannot be resolved withholds the
  result (`unverifiable_source`). A refusal (404, 403, 422) of a Space whose
  rows may not reach the model (membership ended or model egress disabled) is
  withheld with that gate's reason like its rows, so the model cannot tell an
  existing object it may not receive from a missing one. A pointer marked `carriesContent: false`
  (the claim an evidence row belongs to) is attributed but lends the row no
  lineage. Before the read
  runs, every Space the person can read is pinned (egress settings and
  membership), so a revocation commits before the read or after the release.
  The Projects and Rooms the person reads in each consulted Team Space are
  pinned the same way once the rows are judged (`access/readerAuthority.ts`,
  `pinReaderAuthority`: Project rows and the person's `project_members` rows,
  then Room rows and their `room_user_members` rows, `FOR SHARE`, in the Room
  lock order, the person's own readable ones only): a Room or Project
  revocation committed after the snapshot fails the pin with `40001` and the
  read runs again, one started after it waits for the release's commit. A
  deadlock with such a writer (`40P01`) also retries. What is kept per Team
  Space on the Session (`personal_model_context_authority`, `version: 2`)
  beside the retained list is each grant's generation — the Space membership
  row (`id@updated_at`), each Project by ownership or its `project_members` row
  (`id@created_at`; removal deletes it), each limited Room by its roster row
  (`id@updated_at`; removal and re-invitation change it) — and the Room-backed
  Runs whose outputs were released (a Run, Proposal, Artifact or evaluation
  names its Run). A later release under the same grants extends it; one under
  another generation, or rows of a Space the retained list already held
  without a valid authority, leave `{ unverifiable: true }`.
  Beside it, for every Space whose rows enter the retained context (the
  Personal Space too), the Session keeps the Source dependencies of what was
  released (`personal_model_context_source_dependencies`, `version: 4`,
  `agents/personalSourceRelease.ts`): the union of the released rows' Source
  lineage — each connection by its grant generation
  (`source_connections.access_revision`, advanced by a database trigger on any
  change of owner, Project, visibility, access level, status, deletion,
  consent or policy, by every writer), and the Notes, normalized origins,
  Learning anchors and producing Runs on the way — the roots actually
  delivered (`roots`: every object the released rows carry content of, by
  canonical type, a Project's Source item link among them) and each model
  destination it was released to. A Source item or a Project's Source item
  link is recorded with the gate its read delivered it through and the level
  of the body it carried (`gate`, `level`; `PersonReadEntry.sourceGates`): the
  Library listing (`sources.items.list`, `library`: a live subscription with
  the Library enabled, or a delivered window), the item's own read
  (`sources.items.get`, `item`: also its connection's owner) or the Project's
  item list (`sources.project_items`, `project_link`, the link and the item it
  carries), at `full` or `summary` as `effective_access_level` served it. A
  continuation (a resume, or a reply given back as history) judges the roots
  as they stand then (`sourceDependenciesHeld`): a gated root by exactly its
  gate — a full delivery also needs the body still served in full, so an item
  served only as summary since stops it, while a summary delivery continues
  as long as its gate admits it; the Library listing stops with the Library
  switched off for the subscription though the item's own read still admits
  it — and a delivered link the Project's own read too. A Source item another
  read only cites (a Brief's citation: no item body, no gate recorded) is
  judged, like every other root, by its lineage. Each root's current lineage
  (`objectSourceLineage`) must be released too, so a Source attached to a
  delivered object since — a reverse edge such as an item naming an Artifact
  as its summary — stops it when it does not release; one that does release
  is pinned: the record the judgement returns carries every connection the
  roots' current lineage carries at the revision it holds now and the
  destination judged, and the continuation records it in the same
  transaction — the launch bind on the retained context (under the Session
  row lock, before `adoptLaunchContext` copies it to the bound Run; the
  judgement hands its record to `launchBindGuard`, which writes it only once
  the launch is actually bound, so a resume refused after the judgement, a
  stop or a bind the attempt refuses records nothing), a
  history read on the receiving Run and the retained context
  (`recordHistoryRelease`). A later withdrawal and re-grant of that Source
  therefore stops the next continuation too. Under a lock the links' Projects,
  the links and bindings, the reader's Project membership, items and the
  reader's grants on them, the items' connections, their channels and the
  reader's subscriptions and delivered windows are held `FOR SHARE`, in that
  order — the formal writers' own (a Project before its binding,
  `updateProjectSourceBinding`; a connection before its channel,
  `lockMonitorParent`), and a Team Space's reader authority (its Projects and
  Rooms) is judged before its Source connections; a first delivery takes, in
  one id-ordered `FOR SHARE` (`lockSourceProjects`), the Projects of its links,
  of the connections its lineage holds and of its items' connections before
  any connection (the monitor writer's Project-then-connection order), and a
  Run root is held after them (`runRootGrants`) — and so
  is every Artifact on the roots' lineage (resolved again after the lock until
  it names no Artifact not yet held): such a change commits before the
  judgement or waits for its commit. The account read's Team reader pin
  (`pinReaderAuthority`) still follows its release, and that read retries a
  deadlock (`40P01`). A version 1 record, which names no
  roots, counts as withdrawn; a version 2 record counts as withdrawn when it
  delivered a Source item or link (it cannot say at what level) and is read
  as it is otherwise. Account reads collect it in
  `personalSourceRelease`, only for rows actually delivered: a release
  judges candidates without recording them (`SourceRelease`'s `collect`),
  and a result is recorded only once it is released whole, so a page's
  skipped candidates, its probe row and a result later withheld (too large,
  unverifiable) record nothing. The rows delivered are judged once more in
  the read's REPEATABLE READ snapshot: their gated roots by their gates, with
  the same rows held `FOR SHARE`, and every Artifact on their lineage held
  `FOR SHARE`. A Library switch, unsubscribe, archive, level change or link,
  binding or channel change committed after the snapshot fails the lock with
  40001 and the whole read runs again; one committing later waits for the
  release. The Artifact side of this is `artifacts.lineage_revision`
  (migration 0039): every writer of a row that names an Artifact as Source
  content — a Source item's raw, Reader or summary document, a Source
  snapshot, a provenance link targeting it, a research Operation's read
  items, channels, synthesis Run or recorded Artifacts, a research report, a
  research workflow node Run — advances it in its own transaction through
  triggers, so the formal writers (`updateItemSummary` among them) serialize
  with every first delivery and continuation that holds the Artifact.
  Remaining limits, handled conservatively: a provenance row added to a
  Note, Knowledge item or Memory entry, and a change to an intermediate
  lineage row (an item's connection, a channel's connection) are not
  serialized with a first delivery by a row lock; the next continuation
  resolves and judges the lineage again, and managed search still releases
  no row whose lineage depends on an object its closure cannot pin. Managed
  personal search records the items it releases (by the item's own read, in
  full); a Space entering with no Source content is recorded empty. A connection pinned at two revisions,
  or rows of a Space the retained list held without a record, leave
  `{ unverifiable: true }`; nothing fills a missing record in. The same is
  kept per Run (`personal_model_context_run_source_dependencies`, by Run and
  Space): what the Run read, what a resumed context it was bound to held
  (`adoptLaunchContext`, a Space retained without a valid record taken as
  unverifiable) and what replies given back to it as history carried. It
  describes history rather than a vendor session, so no retirement or reset
  clears it. A Space a Run is attributed (`personal_model_context_runs`)
  with no per-Run record for it — replies recorded before per-Run Sources
  were kept — is stored as unverifiable on the Session's next write, before
  anything else is recorded: a Supervisor retry keeps the Run's id, so a
  later launch of the same Run reading that Space never vouches for text an
  earlier launch wrote (`conversation.search` and `conversation.read` keep it
  out; a new Run recorded in full is given back). The account read and a
  history read judge the destination by the launch's own proxy lease and
  commit only while that very lease is still the launch's
  (`launchDestinationFor`'s `guardCommit`, a commit guard as managed search
  uses); a lease revoked, expired or replaced after the judgement fails the
  call with 409 and nothing of it is kept.
  Each catalog entry declares the pointers one of its rows carries, read
  from the route's actual body (`PersonReadEntry.pointers`): a Project
  overview's Project, brief, attention sources and the objects an item
  carries besides its source (`subject_refs`: a blocked merge's Task, a
  signal candidate's Thread), and running Operations; a Project's attention
  items alike (`projects.attention`), with the Project by its path; a Brief
  version its Project, itself and every object its `source_refs` cite (by
  type and id, and the Source connection a citation names), so a Brief whose
  citation's lineage does not release it stays on the card and a citation
  naming no object withholds the result. A Brief version whose cited lineage
  the person cannot read is returned, for the browser and the Assistant
  alike, with its goal, scope, focus, decisions, workspace identity and
  boundary and citations withheld (`content_withheld`; `listBriefVersions`,
  `getActiveBriefVersion`, and the version a writer submits or publishes).
  Consumers outside the browser carry its text only to an audience that reads
  its whole lineage (`briefReadableByAll`): a reading context and a Project
  briefing the Project's whole reader audience, the WeChat overview goal, the
  question-refinement prompt and a Work Context's pinned Brief the person; the
  overview's `definition_status.goal_or_problem` and the guidance read the
  same gated Brief (the Room's shared guidance states only that a goal is
  defined; the goal reaches a Run's model as its Brief item, released per
  Agent and destination — `modules/runtime-context.md`), writers derive from the raw active version
  (`activeBriefVersionForWrite`) without copying it into what a reader sees —
  a definition proposal records only its base version's id and applies the
  inherited text on acceptance (`architecture/SYSTEM_ACTIONS.md`) — and the
  goal dialog refuses to save over a withheld Brief. An instruction version points to its Project
  and itself; a
  Project Board's Project and every card's Task (the pulse view by its path);
  a summary's `project_id`; an Inquiry Thread, each relation and Note link
  (the `object_relation` row itself and the objects it joins), Decision
  Cases and its problem summary; a problem projection's Thread, steps and
  closeouts, the Notes, Threads, Tasks and Artifacts their references name
  (a step's `context_refs`, a closeout's `input_refs`; the projection returns
  a step only when all its references are readable and a closeout's
  references only then, and a reference of another kind withholds the
  result), and its summary's focus step and round-start closeout even when
  they are not on the page; a Task evaluation's Task, the evaluation, the
  Run that recorded it and its evidence Artifacts (`evidence_artifact_ids`,
  narrowed by the shared read to those the reader can read, for the browser
  route too);
  history rows by their Thread; focus Threads and the Project. Types are
  canonical B11 keys (`resolveContentResourceType`: a Thread, Note or
  Decision Case is `space_object`). A released row without its pointers
  withholds the result (`unverifiable_source`). Each Run's released Team
  rows are one `content_egress_records` row per Run and source Space
  (`target_run_id`; pointers merged across reads; `notification_enabled` is the
  first release's setting, and each release appends its own delivery to
  `deliveries_json` — its receipt id, the setting read live for it and its
  pointers — so a setting changed between two releases of one Run is recorded
  for each; records written before migration 0049 have an empty list); when the Team's
  notification setting is on, each release announces its rows to the
  members, pointer metadata only: each released row is a group rooted in the
  read's own resource (`Delivery.rows`, `egressGroup`), and each member's
  notice holds the rows whose root they may read, less those already told to
  them for the record (none: no notice; `/me/notifications` judges the groups
  again at read time — see `architecture/SECURITY_AND_ACCESS_BOUNDARIES.md`);
  a Task–Inquiry Thread link row (`taskInquiryLink`: `inquiry.threads.tasks`,
  `tasks.inquiry_threads`, `inquiry.threads.tasks.result`) is a group naming
  its link (`EgressGroup.association`), announced and shown back only to a
  member who reads the whole link as the browser serves it — the link still
  recorded, the Project, the Thread live with its content in full and the Task
  in full, as the member alone (`readableTaskInquiryLinks`) — and otherwise
  dropped whole, never reduced to its Thread or Task (a grouped notice written
  before groups named their link has it recovered from its trusted receipt,
  `storedNoticeGroups` — a `tasks.work` receipt splits each Thread of a group
  with one Task root into its own link group; without a receipt, a group naming
  a Task beside a Thread is dropped, and so is a group naming either end alone
  unless the ledger Run's trusted read events prove it made no delivered read
  of the Space that carries links (`linkReadsPossible`; a flattened model
  notice follows the same rule); its Task pointer is served through the Task at `full`
  (`task_gates`), and from release version 25 the link itself is released only
  under the same judgement and pinned with its generation (`task_inquiry_links`:
  the Thread's grant generation and the link record's id, so a link removed and
  made again is another; receipt `task_inquiry_link_projection` version 2), so
  a demotion of either end, a Thread revoked, re-granted or deleted, or the
  link removed or remade stops a continued context. A Task's work view
  (`tasks.work`) and its history (`tasks.work_history`) carry links beside
  their Task (`PersonReadEntry.taskInquiryLinks`;
  `TASK_INQUIRY_LINK_BESIDE_READS` within `TASK_INQUIRY_LINK_CARRYING_READS`):
  the model is given only the links the person reads whole, each pinned and
  judged as a link read's, and only the events whose references the person
  reads alone, without the Space's oversight. The work view's model copy is
  the whole view read again as the person alone (`readTaskWorkView` with
  `includeOversight: false`): its Runs, its latest execution Run's
  evaluation, its present outputs and its events are only those the person
  reads without oversight — the evaluation only while they read its Run in
  full in their own right, an output only while its Artifact passes its own
  detail gate as the person alone (`artifactReadLevel` with `includeOversight:
  false`: the Artifact's own ACL and the level it serves, a Source-derived
  body's Source item or snapshot origin — a Reader document or raw snapshot —
  and every internal origin of the Source lineage it carries, each read without
  oversight, which `artifactRootGrants` judges the same way), an event only while its recording Run is
  held in full (`modelReadableEventIds`) — and its completion is judged from
  exactly those; a Task read only through oversight is withheld whole. What
  the copy rests on is pinned through each object's own gate with the
  person's grant generation there (`TaskWorkSupport`): each event's recording
  Run and the Run its evaluation is of in full (`ownGated`), the one Artifact
  supplying each present output type and each Run it lists at summary level
  (`pathGated`: the type, status and role alone, no body or lineage), so any
  one of them withdrawn alone — a plain Run's share as much as a Room Run's
  audience, or an output Artifact's — stops a continued context, and a re-grant
  does not restore it. The release judges each such Run as the person alone
  (`runRootGrants` with `includeOversight: false`, as `artifactRootGrants`
  judges an Artifact): the Space's oversight never raises a Run held at
  summary to the full level its event or evaluation needs. Whether the copy
  leaves out what the card shows is judged by the objects each part gives
  (links, events and Runs by id; evaluation, output types and completion by
  value), so a list refilled from older rows to the card's length still
  counts as given in part.
  An event naming an Inquiry
  Thread (a `task.entity_linked`, or one referring to a Thread) tells that
  link, so it is given only while its link is current — a link event only
  with its own link record (`linkEventCurrentSql`, by idempotency key), so a
  link removed or made again gives its old event to no one — and read whole
  (the Task in full and the Thread in full, no oversight: a Task held at
  summary or through oversight gives neither the event nor its Thread), then
  pinned and announced as that link (`eventLinkedThreads`,
  `modelReadableEventIds`, `readDeliverableTaskHistory`); a member notice of
  either read splits each link into its own group (`storedNoticeGroups`
  recovers older ones the same way), and a history's link event, which tells
  nothing but its link (`PersonReadEntry.linkOnly`), is announced only as that
  whole link with every pointer it names, never as a group of its Task alone,
  and is named by its own link record (`linkOnlyRecords`, the record its
  idempotency key names), so the same ends linked in another role neither keep
  its notice shown once that record is removed nor count it as told. A notice
  names each link by the link records that linked its ends when it was written
  (`EgressAssociation.records`, `anchorAssociations`; an older notice is
  anchored to the records that existed at its row's `created_at`): a link
  removed and made again is another, so the old notice is never shown again and
  does not count as told for a later release of the same Run. Within a Run's
  record a link group is told only by earlier groups shown by each of its
  records, and never tells a group bound to no link (a same-Run Task event
  stays announced after the link is withdrawn). A notice written now is marked
  (`link_groups` 1, `NOTICE_LINK_GROUPS`) and taken as stored; an unmarked
  history notice is an earlier build's, which gave a link event a group of its
  Task alone (its Thread filtered out per member) beside its link group: such a
  notice's group naming a Thread keeps only its link groups, and a group naming
  none is kept only when its receipt's page could hold no link event of the
  Task (`historyPageLinkEvents`). A history receipt names the events its model
  page actually gave, by id (`delivered_task_events`, `DELIVERED_TASK_EVENTS`:
  internal audit, never served in a Run's trace), and the notice is read back —
  shown, and counted as told for the same Run's later releases — by exactly
  those: a page that gave no link event keeps its ordinary groups, and a link
  group is bound to the record of the one link event the page gave for its
  ends, whatever link event was committed beside the delivery (before its
  receipt, or in the same millisecond); a delivered event no longer found
  (its Project deleted) proves nothing. An earlier receipt named no events and
  kept no snapshot of its page, and the time it was written proves nothing of
  what its page held, so no wall-clock bound is taken as proof: its ordinary
  group is kept only while no link event is recorded below its page's position
  (`before_seq`; from the newest when none) now — events are never rewritten,
  so one recorded since only adds to the doubt — and its link groups are never
  bound, shown or counted as told. A notice written now never depends on this:
  it is written with the receipt, from the rows actually delivered, and names
  each link it told with its records. A history event the model's page never examined —
  seen only through the Space's oversight (of a reference or of its recording
  Run), or naming a link no longer current — is counted on the receipt with the
  reason `oversight_or_removed_link`, for the card alone; the receipt's reason
  comes only from the events of the person's own page, never from an event the
  scan judged past it. A delivered receipt of a carrying read
  without projection version 2, or of the work view or history without
  `task_event_link_projection` 3 (`TASK_EVENT_LINK_PROJECTION`; 1 pinned an
  event's Run by its lineage alone and gave the browser's oversight-widened
  Runs, evaluation and outputs, 2 pinned nothing the work view's evaluation,
  completion, output types or Runs rest on), stops its
  Run's context and history (`legacyProjectedReadsDelivered`). So does a
  delivered work view receipt without `task_work_projection` 1
  (`TASK_WORK_PROJECTION`): either earlier build counted and pinned an output
  Artifact through a detail gate that read its Source item, its lineage's
  internal origins or its own ACL under the Space's oversight, so a projection 3
  receipt alone does not prove an output was given by the person's own right
  (a source readable then only through oversight and the person's own now
  would pass the gate on continuation; `personReadsDb` "counts a
  Source-derived output on a Task's model work view"). A delivered
  row whose model copy leaves out what the card shows (a Plan given as its
  own record alone, `text_withheld`; a work view without a link or event,
  `MODEL_NARROWED`) is counted on the receipt (`model_delivery.narrowed`,
  `PersonReadEntry.modelNarrowed`), and the card says it was given only in
  part, never in full — on a note of the model's own page (a continued card
  shows none of its rows) as rows of that page, never "of these";
  cross-person objects among them also enter the Team's B11
  `content_access_logs` (`context_injection`), by type. A page that also read
  withheld rows is paged for the model over the rows it may receive
  (`releasablePage`) — and so is every page of such a read, withheld rows or
  not, so the model's response is the same whatever the withheld set holds:
  the read is scanned batch by batch (`limit`/`offset` pages, including the
  bare arrays of `modelOffsetPage`: `runs.list`, `agents.runs.list`,
  `agents.agent_runs` and `plans.list`, whose browser body stays the array; or
  by cursor, `modelCursor`: the Inquiry Thread and Task lists), each row judged
  as the delivery judges it, stopping at the first releasable row past the
  page. The model's page is always `items`, `limit` and `offset` (or `items`
  alone for a cursor read), its `offset` counted over released rows alone —
  never the browser's total, revision, cursor or other fields, even when
  nothing was left out — continued only by `next_page_token`: an AES-256-GCM
  sealed position (`personalModelPageToken.ts`, HKDF from the instance master
  key) bound to the person, the read, its Space, params and query less its
  page position, passed back as query `page_token` (a changed `limit` is
  allowed; anything else, or a forged or altered token, is refused with 422).
  Every token has the same length (`MODEL_PAGE_TOKEN_CHARS`: the position is
  padded before sealing, within a selector value's 512 characters), so its
  length tells nothing of how far a scan went. A read with no releasable page
  (an object, a read that chooses its own model page, `modelPage`) refuses any
  `page_token`, and a `limit` 0 page refuses one that is not this read's own,
  rather than give a first page as if continued. The browser's read never sees
  `page_token`, and the person's card of a continued page (`page_token`)
  re-reads nothing — the browser would show its first page there — but shows
  the request and its receipt (`model_page: "continued"`). An account read
  that confines itself to given Spaces (`modelSpaces`: `tasks.mine`,
  `agents.mine`) is scanned over the Spaces whose switch is on alone
  (`PersonReadInput.spaces`), so its pages are those of the same list without
  the other Spaces' rows, which cost the scan nothing; its token is bound to
  that set too, and refused once it changes. Such a page — an empty or last
  page included — is recorded as consulting the Spaces it scanned (no row
  needs to name them), so closing one of them later stops the context; its
  receipt says so (`account_scan_projection` 1, `ACCOUNT_SCAN_PROJECTION`). An
  earlier build recorded none of them unless every Space the person read was
  open, and its receipt keeps neither the scan nor which Spaces were open, so
  a delivered page of such a read without that projection (rows or none, not a
  refusal) isolates its Session as an earlier build's Notes search does below
  (`legacyUnattributedFrom`: queue, bind and history stop until it is marked
  once); the
  receipt's reason for rows the scan never read (a closed Space's) is given
  only on the page read by its selector, never on a continuation, which counts
  only the rows its own scan passed over. A call scans from where the
  previous page stopped — never from the read's start, so a page costs its own
  rows, not its offset — and reads at most `MODEL_PAGE_SCAN` (2,000) rows of
  the read, its last batch cut to what remains; a call that reaches the bound
  before the read's end gives its page (possibly short or empty) with a token
  from where it stopped, never as the end, so every released row stays
  reachable however many withheld rows precede it. That remains the one way a
  withheld set still shapes a page: within one Space's read, rows the release
  withholds row by row (a Source, Run lineage or link not released to this
  model) are judged only as scanned, so more than 2,000 of them before the
  next releasable row give a short page and a token where the same list
  without them would give a full one — a difference of page size alone,
  never a row, count or position of what was withheld. A page ends with no token
  only at the read's own end (an offset batch shorter than the rows the read
  served, by its stated `limit`; a cursor read with no `next_cursor`). A read
  that drops rows after its own page (`listRuns`' domain gate) reports its
  pre-filter progress (`PersonReadInput.scan`, `ScanProgress`: rows read and
  each returned row's index), so a dropped row neither ends a page early nor
  shifts where the next starts. A list body stating `limit` 0 (where a read
  accepts it: Artifacts, Proposals, Memory, sessions) is given as
  `{items: [], limit: 0, offset}` whatever the read holds — no total. The
  model is never told how many rows were left out or why (no
  `withheld_count`), which the receipt keeps for the person's card: of a page
  read by its selector, the rows of the browser's own page for it the model's
  page left out; of a continuation, every row its scan passed over. A row the
  release cannot attribute (no Space, or no pointers even as its own record)
  ends the releasable page and the browser's page is judged whole as before,
  so it withholds the result (`unverifiable_source`) — and a continuation
  (`page_token`) is then given nothing, never the browser's first page; a row of a `space` read naming another Space,
  or an `account` row naming none, withholds the result
  (`unverifiable_source`). The model's result never echoes the `page_token` it
  passed. A result over 24,000 JSON characters is withheld
  whole (`too_large`), never cut; for a read paged by `limit` the tool result
  offers `retry_with.query.limit`: the largest page size whose actual page
  (the list's rows, or an object result's `limit`-paged nested arrays such
  as a problem projection's steps and closeouts, each cut to that size the
  way the read pages it: a problem projection and a Room transcript keep the
  newest rows, at the tail — what the same `offset` returns of a smaller
  `limit` (`pagedKeepsNewest`); an empty array adds nothing) fits with room for
  its cursors — a releasable page measured exactly as the retry returns it
  (its request with that `limit`, its first rows from the same position, its
  `limit`, `offset` and a full-length `next_page_token`), with no other room
  kept. The retried read
  is checked again, so paging at that size loses no row. When no smaller page
  fits because the row a page of one keeps is itself too large, a read with a
  row passage (`PersonReadEntry.rowPassage`: a direct chat's messages by
  `message_id`, a document's annotations by `annotation_id`) offers that row
  instead (`retry_with.query`: its id and `text_offset=0`). The offer tells the
  model the row's id, though none of its text, so that row is first judged
  again in the same snapshot and under the same locks as a delivered row, its
  Source dependencies collected and recorded for the retained context
  (`Delivery.dependsOn`, as a too-large Notes search's): its chat archived, its
  annotation archived or revoked, or its Source's release turned off stops a
  context holding only the offer at the queue, the bind and history. Nothing is
  given, so nothing is ledgered, announced or logged as read, and the result and
  receipt keep the withholding's contract (`withheld_reason`/`reason`
  `too_large`, `retry_with`). An older receipt for an oversized list with
  no smaller limit may have exposed an ID without recording its dependencies.
  Without the current internal `row_hint_projection` marker, that receipt
  retires the retained context and excludes earlier replies from replay. The
  isolation is recorded once per receipt so a fresh context can continue.
  The model then reads
  it alone, one passage of its text (`content`, `quote_text`) at a time with the
  Reader's window (`systemActions/rowTextPassage.ts`: `readerPassage`,
  `text_offset`, `text_limit` 8,000 by default and 16,000 at most, each passage
  naming the text's digest as `text_version` and `next_text_offset` while text
  remains; another `text_version` is refused with 409), then reads on at the
  next offset. A passage carries the row's bounded fields alone beside its text
  (`RowPassage.fields`: a message's ids, role, Run and time, never its
  `metadata_json` — its action previews — or input parts; an annotation's model
  fields), and is cut shorter, on whole characters, where the whole result as
  serialized would not fit (`fittedRowPassages`), so a reply whose metadata
  alone fills the budget is still read to its end. An offer from a filtered
  chat read (`reply_to_run`, `view`) merged into that read reads the row
  within the same filter (`messageById`'s `view`): a `message_id` outside it
  gives nothing. Only the model path and the person's card honour the id; the
  browser route's contract is unchanged, ordinary pages keep their whole rows,
  and the row keeps its pointers, gates
  and continuation judgement (`personReadsDb` "gives a direct chat's Agent reply
  too long to give even alone", "gives a verified annotation whose quote is too
  long", "binds the message_id or annotation_id offered", "reads to its end a
  direct chat reply whose action previews alone fill the result budget"). For a read not paged
  by `releasablePage` (no `limit`/`offset` body or declared cursor), a total, revision or
  cursor counts rows outside the page, so the model keeps it only when every
  row it can count would be released too: every page row released, every
  Space that can contribute open (an account list's are all the Spaces the
  person reads, so one closed Space drops it; each such Space is then recorded
  for the retained context), and, for an entry whose off-page rows have their
  own Source gates (`sourceGatedPage`), the page covering every match. Such an
  entry's later pages are reached by `limit`/`offset` with no total or cursor;
  a cursor-only `sourceGatedPage` read has no safe next page for the model
  unless it has a deliverable `modelPage` (open). Only released rows attribute a Team Space or
  generate its ledger records and notices. The browser card keeps the
  original pagination metadata. The receipt
  counts are exactly the released rows; `agent_data_read_logs` records every
  released pointer id under its own canonical type, 100 per log row, with
  the launch (an account summary's pointer is the owner's account). Any
  non-catalog result that reached the model, an empty page of a source
  Space, or a result that told it rows were withheld, marks the Session
  `personal_web_retrieval` so WeChat stops continuing it. Every such result
  and every managed search with results also records its source Spaces
  (`recordModelContextSources`): on the Session
  (`personal_model_context_sources`, the retained context) and per Run
  (`personal_model_context_runs`). Personal managed lexical search holds the
  Assistant lock, Space egress fence and runtime policy fences before its
  repeatable-read snapshot. It scans at most 24 ranked candidates and stays
  within the accepted policy's candidate limit. Release pins Project
  audiences, viewer membership and Folders first. It then confirms the
  current manual root Run, active Personal Assistant and Session, attempt
  and live tool identity before it locks the content and its Source
  dependencies through the retrieval release closure. A provider-bound
  launch needs its own live proxy lease and current grant. A former external
  lease remains external if the live provider is edited to be local. A local
  lease holds only on the network binding it was minted on
  (`localLeaseRouteHolds`, the judgement the launch release and the Provider
  proxy share): rerouted since, the search refuses with its own `409` and
  releases nothing — distinct from the proxy's `403` on the same launch's sends.
  Search applies the full read and destination checks before it fills the
  requested page. Only the selected hits enter the audit and context ledger.
  Zero hits write neither. A changed row retries on a fresh snapshot, up to
  four attempts; exhaustion withholds the result. A disconnect seen before
  the commit rolls back delivery and audit. Dependencies outside the pinned
  closure withhold the hit. For example, Source and research writers can
  attach reverse links without changing the referenced Artifact.
  A launch records what its model context
  is given only in its bind's transaction, after the attempt was bound (a
  cancellation committed first — on the attempt's status or request time,
  or on the Run — or a newer launch refuses the bind) and while the frame
  is still to leave (`launchBindGuard`, `adoptLaunchContext`). An
  in-process stop seen before the bind or before its commit rolls back the
  bind and its record (`LaunchResumeGuard.stopped`); one seen after the
  commit, before dispatch, gives the nonce back (`releaseUnsentLaunch`),
  and a stop left unconfirmed by the Host re-reads the attempt, so it never
  waits on a launch that was not sent (`RunExecutionControl.stop`). The
  adapter gives the launch back whenever its frame certainly never left —
  stopped, past its deadline or Host offline before dispatch, abandoned while
  queued for a Host slot, its Host connection replaced, reconnected or
  dropped (a reconnect that reports it missing, or the reconnect grace
  expiring) while its frame was not yet sent, its Job admission
  refused while the admission write waited, stopped or superseded by a retry
  before that write, or the executor or its preparation (model writes,
  controller, live-input registration) failing before the hand-over
  (`launch_not_sent`, `HostLaunchCompletion.not_sent`; the registry tracks
  `PendingRun.sent`, and a Host's own completion can never claim it). Once
  the frame was handed to the connection, even if that call threw, the
  outcome is unknown and the launch stays for a stop to confirm. A stop
  first waits (up to 5 s) for an in-process launch still being prepared
  (`markLaunching` … `markDispatched`, which the executor calls only when the
  frame is handed over — `dispatchLaunch`'s `onSent` — or after the launch
  was given back; `settledBeforeDispatch`) before reading the launch to
  stop, and one given back during the graceful wait is confirmed without a
  forced stop. The
  resume judgement is one function for the adapter and its tests
  (`launchResumeRefusal`). A
  resumed vendor session's retained list becomes the Run's sources, so a
  reply that only restates earlier rows is attributed like the reply that
  read them (ADR 0013 decision 18); a fresh session, given only history that
  passes, is attributed nothing, and when its thread holds no vendor session
  the retained list starts empty. The preflight before anything is prepared
  only reads (`personalResumeStale` with `lock: false`). A Session that
  received rows before sources were recorded (`personal_web_retrieval`
  without the list, or a list that is not an array) is unattributed; under the
  current version too, a malformed retained list marks it unattributed and a
  malformed per-Run record marks it legacy and unattributed, and a per-Run
  entry that is not a list of ids withholds that Run's replies. Clearing the
  retained list (a fresh launch, a reset) drops the unattributed flag only
  after marking the Session legacy with no verified launch, so replies so far
  stay out, and a malformed per-Run record is kept as it is when its Run
  reads again or is bound. A refused `space` read still records that Space
  as consulted. One
  with content recorded before the current attribution version
  (`personal_model_context_version` 3) may hold a reply that restated
  earlier rows with no entry, per-Run record or not and whether its list
  was kept or cleared, so all its replies so far stay out of history; the
  first write under the version — at the latest the next launch's bind,
  before that Run can reply — marks the Session
  (`personal_model_context_legacy`), and from then on only records written
  by a launch bound under the version
  (`personal_model_context_verified_launches`) are judged by their entries.
  Verification is per launch, not per Run: a Supervisor retry keeps the
  Run's id, so an earlier attempt's text stays out even when the retry's
  clean launch is verified. An Agent event names its launch by
  `host_thread_events.launch_id`; the personal Assistant's reply always
  carries its producing launch's opaque `output_ref` (`producingOutputRef`,
  never the nonce): the launch of the attempt recorded at the Run's terminal
  mark (`output_json.producing_attempt`), so a retry that bound a newer launch
  lends it nothing, and a personal reply with no recorded attempt carries no
  ref and stays out. It is matched against the verified launches' digests
  (`historyRecordWithheld`, `verifiedOutputRefs`). A record that names no
  launch stays out, and the older run-id list
  (`personal_model_context_verified_runs`) is ignored and dropped at the
  next mark. No time is compared, so a reply stamped by an application
  clock ahead of the database's stays out. Content is judged by every marker on its own
  (`legacyEvidence`, as `PERSONAL_CONTEXT_MARKED_SQL`): the empty list and
  record an earlier reset left on a Session that never read anything are
  not content, so its history and WeChat continuation stay. Every transaction that judges or changes this
  state takes the person's lock first (`lockPersonalAssistant`: queueing, a
  launch's bind and its refusal, account reads, managed search, history
  reads), then the thread row, the Session row for update (never a share
  lock upgraded later), the source Spaces and the attempt, so none waits on
  another in opposite orders. Before the next turn is queued, and again at launch in the
  bind's transaction under the thread lock (`personalResumeStale`, so a
  revocation committed after queueing is seen), a retained context that is
  unattributed or holds a Space that would no longer pass for that turn
  (model egress off or active membership ended), or a non-Personal Space whose
  recorded Projects and Rooms the person no longer all reads under the same
  grant generation, or whose
  recorded Room-backed Runs they no longer read (`readerAuthorityHeld`,
  pinned in the bind; a non-Personal Space recorded without an authority, in the
  ids-only form kept before generations, malformed or marked unverifiable
  counts as revoked), or a Space whose recorded Source dependencies are no
  longer all released to the person, the Agent and the destination
  (`sourceDependenciesHeld`: the same `lineagesRelease` a read applies, its
  connections held `FOR SHARE`, and each connection still at its recorded
  revision, so a withdrawal followed by a re-grant also stops it; queueing
  judges the destinations recorded at release, the bind and its preflight
  the launch's own destination (`launchDestinationFor`: the lease minted for
  that launch on the binding the adapter resolved — never the Run row's
  routed prediction — and its ModelProvider grant held); a Space recorded without
  Source dependencies, under another version, malformed or unverifiable
  counts as withdrawn), is not resumed: at queueing the settled vendor
  session is retired (`resetConversationAgent`, which also drops a pending
  summary handoff); at launch the Run fails `model_sources_changed` before
  anything is sent, retires that session, and the person sends again. The
  check does not depend on the model, so a model change or fallback within
  the session meets it too. The list then starts empty: it is cleared only in
  the same transaction as the reset of the session it describes, and only
  when that reset happened (a newer session that took the thread keeps it).
  A managed backend or model switch that closes or resets the vendor session
  (`reconcileWechatPersonalRuntime`) clears it the same way. An ACP fresh session
  is given no transcript (`modules/hosts.md`). History never re-releases
  Team rows: `personalHistoryWithheld` withholds every reply of a Run whose
  sources include a Space other than the Personal Space, whatever that
  Space's settings now (Team content leaves only through a read, with its
  ledger record and notice), replies of a Run drawing on the Personal Space
  while its egress is off, or whose per-Run Source record is missing (a Run
  recorded before it was kept), malformed or unverifiable, and replies that
  may carry unattributed rows; a Run that read nothing has no record and its
  replies stay history.
  Where a transcript is replayed (bounded provider work, outside any release
  transaction) even replies drawing on the Personal Space are replaced with
  a neutral placeholder and the semantic checkpoint is dropped; a recent
  window loaded for a turn with no message of its own withholds every reply
  while any is withheld (`withholdPersonalRecent`). `conversation.search`
  and `conversation.read` run in one transaction, after the person's lock
  and a check under row locks that the caller is the Run's current launch,
  running and not asked to stop (a stop committed first refuses the read;
  one asked later waits for its commit), with the Personal Space's
  settings pinned: withheld replies are left out of search before its limit
  (so newer withheld replies never hide an older visible match) and read as
  the placeholder, tool activity (whose results carry earlier reads' rows)
  is not searched there. A reply drawing on the Personal Space is given back
  only while its Run's recorded Sources are released again to the person,
  the receiving Run's Agent and its launch's destination
  (`launchDestinationFor`), each connection at its recorded revision
  (`sourceDependenciesHeld`), so a withdrawn, excluded or re-granted Source
  keeps it out of both tools, its text included. A released one makes the
  Personal Space a source of the receiving Run and of the retained context
  with the Sources those replies carried (`recordHistoryRelease`), so a later
  revocation retires that session and keeps the receiving Run's own replies
  out too.
  For a pending Room resume the execution claim performs the queued check
  once under its admission locks. A timeout rolls back the prompt, thread
  decision and attempt together and leaves the pending marker for retry.
  Each independently owned resume check (queued Run, Host preflight,
  launch bind) has a 10 s transaction budget, 2 s lock limit and 5 s
  statement limit (`withResumeCheck`). A timeout defers a queued Run for
  5 s. During preflight or bind it stops launch with `resume_check_busy`
  and keeps the earlier vendor session. Each bind retry judges its own
  Note release under lock before recording it for that launch. The Session
  stores unique proofs and receipt/proof pairs in `scoped_note_index`.
  `scopedNoteInputs` resolves only the ranges inherited by the requested
  Runs and verifies their original events. An unchanged release adds no
  copies. Migration 0059 requires the offline upgrade in [COMMANDS](../COMMANDS.md).
  Both tools judge only the Runs whose records the call could return (other
  Runs stay withheld unjudged), reuse one call's scoped-Note verdicts per
  receipt (`ScopedReleaseMemo`), and run bounded end to end
  (`CONVERSATION_HISTORY_LIMITS`: every statement of the call, judgement and
  source write included, is cut to the 30 s deadline; a call past a bound
  rolls back and answers the retryable `operation_temporarily_unavailable`
  503, which the Run tool channel returns as HTTP 503 and Run degradation
  does not count). See `architecture/CONVERSATION.md`.
  The person still sees every reply. WeChat neither continues such a Session
  nor sends its replies while any marker says its model context received
  account or search content (`PERSONAL_CONTEXT_MARKED_SQL`: the retrieval
  flag, a non-empty retained list, the unattributed flag, a non-empty
  per-Run record or an unattributed boundary), each marker on its own. While the retained
  context holds rows of a Space other than the Personal Space (or
  unattributed rows), `memory.remember` and `memory.revise` refuse: Team
  rows are not copied into the person's own Memory. Rows a delivered page left out stay on
  the owner's card alone (the receipt's `withheld`); a read withheld whole tells the model only its `withheld_reason`. The notifications summary is read for the model as the
  tasks summary below: its rows name their Space by id (`space_id`, from the
  alert's own row), the model reads the Personal Space's newest unread alerts
  alone, confined before they are ordered and cut
  (`readPersonalNotificationRecords` with a Space id), other Spaces' alerts of the
  person's summary are counted on the receipt and never told
  (`NOTIFICATIONS_MODEL_PAGE`), and the read log
  (`account_notifications`) and Personal Space egress gate are unchanged. Each
  Personal alert is an Activity record whose id the model read keeps as an
  internal pointer (never on the row the model, the card or the browser gets):
  it is judged as the formal Activity read judges that record
  (`personalAlertDelivery`: the `activity.list` entry's `modelBody`, pointers
  and Source gates, the reader's own gate on it as the person alone and the
  Source lineage of the Run that wrote it, `source_run_id`, through
  `personalSourceRelease`), and the alerts given are judged again with their
  dependencies recorded, so an archive, a revocation or a withdrawn Source
  retires a continued context and keeps its reply out of history. A Source
  annotation recovery notice carries every connection whose items it counts, as
  its writer records them (`annotationRecoveryOrigins`, in the Activity lineage
  every reader shares): it is given — on the formal `activity.list`/`.get` read
  and in this summary alike — only while all of them release, each recorded at
  its revision; one its writer's record does not attribute whole (written before
  `attribution.unconnected_items`, counting an item of no connection, naming a
  connection that is gone) is unverifiable and withheld. An alert the
  gate cannot vouch for — held through no gate of the person's own, or an
  owner-only kind (Gmail monitor matches, PhD updates and reminders, Project
  daily digests) that is no internal origin — is withheld. A withheld Personal
  alert is counted on the receipt and never told, as another Space's is, so an
  all-withheld summary reads as an empty one; the receipt's reason is
  `source_not_released` (or `unverifiable_source`) for these, and
  `outside_personal_space_and_source` when both kinds were withheld, which the
  card names (`notificationsModelPage`). The tasks summary's
  rows name their Space by id (`space_id`, from the Project read); the model
  reads its own summary of the Personal Space alone, confined before it is
  matched, ordered and cut (`readPersonalTasks` with a Space id), so another
  Space's Projects neither take its 30 places nor hide a Personal Project
  behind an exact name match elsewhere. The other Spaces' rows of the person's
  summary, as the query read them then, are counted on the receipt as withheld
  (`outside_personal_space`) and never told the model (`untold`); its note says
  the model's read covers the Personal Space only and counts that query's
  rows, never the card's re-read ones (`TASKS_MODEL_PAGE`), and a Team's Tasks
  are that Team's own `tasks.list`. An empty Personal summary (no Project
  matches, or only another Space's do) has no source: nothing is logged and
  the Session keeps WeChat, while one with a Personal Project marks it. The browser's tasks tab keeps its row shape (no `space_id`). The `spaces` and `projects` summaries do not tell the model
  of the Spaces and Projects they withhold (`Delivery.untold`): its result lists
  only the sources it may receive, and their count and reason are on the
  receipt alone — so, as for any untold row, they do not mark the Session for
  the WeChat history gate (an empty summary keeps WeChat continuing whether
  nothing existed or everything was withheld). To discover another eligible
  Space's Notes, the model uses that Space's `notes.list` with its id from
  `spaces` and the query `q`. The model gets one
  first batch, never a page to read on from (`knowledge/personReads.ts`,
  `notesModelPage`). Of the first 800 candidate Notes of the browser's list or
  tree for the same query (`NOTE_MODEL_SCAN`, counted whether given or not,
  those the view itself leaves out included), read 100 a statement with no
  count of the matches (`noteListModelBatch`, `noteTreeModelBatch`: a text
  query's body-only match whose lineage the person cannot read, and a tree Note
  whose lineage is hidden, are judged on that batch alone and left out, never
  read on past the budget), and judged in
  its order in batches of 100 by each Note's pointers and Source release for
  this Run (`skipsUntold`), the batch holds the first `limit` the model may
  receive; a Note it may not receive takes no place and is never told of. The
  100 and 800 bound the candidate rows each statement returns and the Notes the
  server judges (lineage, pointers, Source release), not the rows PostgreSQL
  examines: a statement's plan may still scan or filter more rows (its ACL,
  filter, text match and order clauses) before it returns its 100. The
  batch carries no cursor, total, offset or position (the list `{items,
  limit}`, the tree `{items}`), so nothing in it changes with how many Notes
  were passed over — only which Notes fall within the scan does, and no batch
  says whether the scan cut it. A later batch is refused alike for list and
  tree (`refuseLaterBatch`, 422: `cursor`, `after` or an `offset` past 0)
  before the launch opens its snapshot or reads any Note
  (`PersonReadEntry.modelSelector`, no receipt); a first batch reads only the
  model's own batches, never the browser's page (`ModuleReadScopes.account.model`),
  and a query its page refuses (a limit) is given to the model as that refusal,
  naming the filters that narrow that view — the list's `q`, `collection_id`,
  `collection_ids`, `project_id`, `status`, `include_project_notes`; the
  tree's `collection_ids`, `note_id` — and the catalog description lists
  each view's filters apart. A too-large batch is offered a smaller `limit`
  (the ordinary `PAGE_SLACK` room). The browser route and its
  `after`/`offset`/`total` contract are unchanged; the first batch's card
  re-reads the person's page, and its note says the model's own read holds
  only Notes it may receive from the first 800 (`MODEL_PAGES`). A receipt of
  an earlier version whose selector reads on by the model's former sealed
  cursor (`PersonReadEntry.retiredModelCursor`, a `cursor` query) is a card
  of `model_page: "continued"` (`PersonalAccountContinuedModelPage`): what the
  model got is not kept, so nothing is re-read; the card states only that the
  model asked to read on with a cursor and, for a delivered, unrefused receipt
  that proves one (rows given or passed over, or `empty`), that it was given a
  result — an older zero receipt marking neither keeps the neutral title, and
  its note says only that no result was given (`model_zero_unrecorded`); never
  where the cursor came from or a 800-Note range — and its receipt note says what it got (`MODEL_CONTINUED_PAGES`).
  One call can find Notes in several Spaces for the model: the account kind
  `notes_search` (`q`, `limit` 1–20 per Space, default 5;
  `agents/personalNotesSearch.ts`). It adds no read, gate or authorization of
  its own. Its candidates are the Personal Space first, then the other Spaces the
  person currently reads, including Team and Household Spaces. For each candidate,
  `sourceVerdict` rechecks active membership and the Space's model egress in
  Space ID order, matching the release lock order. The notification setting
  controls member notices independently of this gate. Only Spaces whose rows
  may reach the model take one of its 10 places
  (`NOTES_SEARCH_MAX_SPACES`), so a closed Space neither takes a place nor
  pushes an open one out and the same open Spaces give the model the same
  result. Open Spaces past the bound are counted on the receipt
  (`notes_search_not_searched`) for the card alone, never told the model; a
  closed Space is never read for it (`noteListModelBatch` never runs there).
  Each searched Space is delivered as that Space's own `notes.list` first
  batch searched by `q` through `entryDelivery` — the same model page, Source
  release, pointers, ledger, notices, B11 and owner logs and retained-context
  record as a direct `notes.list` read of that Space — given in the searched
  order, each Space's Notes in that Space's own list order, never ranked
  across Spaces; a Space withheld or refused, and a Note passed over, are left
  out untold (no count, reason or error), so the result is each Space's
  bounded first batch, not every match, with no total or next batch. A search
  with no open Space gives an empty list and records no Space. Its size is
  judged on the whole batch: too large, it is withheld whole with the largest
  smaller `limit` at which every given Space's batch fits together
  (`retry_with: { limit }`), offered only when every searched Space was given
  or refused. That withholding and its limit tell the model of the Spaces they
  were measured on, so those Spaces are recorded for the retained context and
  pinned as a release's are (`dependsOn`): each given Space with its measured
  Notes' pointers and Source dependencies, a withheld one by its Space with
  unverifiable Source dependencies (its rows have none to state, so the
  context is retired and the reply not given back) — rechecked at queue, bind
  and history and ending WeChat continuation, while no ledger record, notice
  or read log is written for a withholding; its receipt says so
  (`notes_search_withholding`). The model reads a found Note on by `entry` `notes.get` with that
  Note's `space_id`: through the Note's own content gate as the person alone, pinned to its level and grant
  generation, so a share revoked, narrowed or re-granted stops a continued context; a Note too large to give whole is
  withheld (`too_large`) with `retry_with.query` `text_offset=0`, and is then read one passage at a time (`text_offset`,
  `text_limit`, each passage naming the Note's `version` as `text_version` and `next_text_offset` while text remains;
  reading on from an edited Note is refused with 409). The receipt names how the search chose its Spaces
  (`notes_search_projection`) and keeps the Spaces it searched
  (`notes_search_spaces`) and those given with their counts (`model_spaces`)
  as internal audit (`INTERNAL_RUN_EVENT_METADATA`: never in a Run's trace or
  I/O). The card (`NotesSearchCard`) re-reads only those searched Spaces the
  person still reads, as the person now (never cached across Runs, never a
  Space the search did not cover), says per listed Space whether and how much
  the model got, and counts the given Spaces the person no longer reads
  (`model_spaces_gone`) without naming them. A search whose `q` was redacted
  (`search_unavailable: "query"`) — kept for display even when the redaction
  made it longer than any accepted query (`displayAccountSelection`; never
  searched again, the call's own check unchanged) — or whose receipt predates
  `notes_search_projection` (`"scope"`) is shown from its receipt alone, with
  nothing re-read or assumed. Such an earlier build's delivered receipt (its
  `delivered` anything but JSON `false`, a count of 0 included, without
  `notes_search_projection` at the JSON number `1` — a missing, null, string,
  boolean or other-version projection attributes nothing) may have told the
  model, under no Space, how many disclosed Spaces it left unsearched, and an
  earlier build's `too_large` withholding (any projection, with or without a
  limit, but no `notes_search_withholding` at the JSON number `1`, judged
  alike) told it of
  Spaces it recorded none of: its Session counts as unattributed
  (`legacyUnattributedSql`) — never resumed, its replies so far out of
  history, WeChat not continuing it — and is marked `LEGACY` once at its next
  record change, with no
  verified launch: one verified before it was seen verifies nothing more, so
  after a retirement its replies still stay out, and only launches bound from
  then on are verified again. The mark
  (`personal_model_context_notes_search_isolated`) stays the JSON number `2`
  that the build before judges isolated and never rewrites, and the receipts
  it processed sit beside it in
  `personal_model_context_notes_search_processed` (`{ [runId]: event_index }`
  of the last such receipt, given one past the Run's last under its event
  lock): those never isolate it again, so a server of either build sharing
  the database queues and binds the Session without retiring it again while
  no receipt is appended. One outside the range — on another Run or later in
  a listed one, as an earlier build's writer sharing the database appends it —
  stops queue, bind and history at once here and is processed the same way,
  once (`legacyUnattributedUnprocessed`); the build before does not see it
  (its own limit). A mark with no valid range beside the JSON `2` (`true`,
  the build before's bare `2`, a range in another form or any other mark) is
  isolated once more and its range recorded; the interim
  `{ version: 3, through }` mark keeps its range and moves to this form at
  the next record change, isolating nothing. A failed call, another withholding reason and a
  current receipt keep their contract. Managed search still stays within the Personal
  Space, and the cross-Space `materials` search below stays out of the model
  (B38A, `SECURITY_AND_ACCESS_BOUNDARIES.md` §8e). The
  owner's card lists up to 20 rows of an entry read and says how
  many more the page holds. Every card, account summaries included, shows
  what the model received from the receipt (`model_delivery`: a complete
  delivery with its count, what was withheld and why, or the offered page
  size), never rows. An evaluation's line leads with its score and
  recommendation.
  Refusals (status and detail only) always return; their receipt says
  `refused: true`, and the card says the model was given only the query's
  error then — never an empty page or a complete delivery, whatever the
  card's re-read shows now (a Folder unreadable then and readable now keeps
  that note; one given then and gone now keeps its count). A query that
  succeeded and gave the model no row (an empty page, a null body) is
  receipted `empty: true`; a query's zero receipt with neither mark predates
  them and cannot tell the two apart, so its card says only that the model got
  no results, not which (`model_zero_unrecorded`) — never inferred from the
  card's re-read. A receipt with rows given or withheld is a page either way;
  account summaries and the catalog carry no mark. Old project-list requests
  remain ordinary chat messages.
- `GET` and `PUT /api/v1/me/assistant/model` read and select from eligible
  managed backends. The Personal Settings page owns model selection for Web and WeChat.
- `POST /api/v1/me/assistant/reads` accepts `tasks` (optional project-name
  filter, empty query lists visible Projects), `materials` (lexical query),
  or `notifications` (recent unread operational alerts). It reads under the
  owner's current access. Web results are shown inside the dialog and are
  kept out of the model's prompt and transcript.
- Both browser entries resolve through the account readers registered in
  `server/src/modules/systemActions/moduleReads.ts`
  ([Module reads](../architecture/SYSTEM_ACTIONS.md#module-reads-shared-across-entries)).
  A reader runs as the signed-in person. The conversation read re-resolves
  each recorded selector at display time, as the person now (a revocation
  is seen), and records a read that records itself (`recordsReads`:
  `tasks.get`, `artifacts.get`, `notes.get`, `memory.get`,
  `memory.versions`) exactly once per selector of a Run: the launch's own
  successful read (`read_recorded: true` on its receipt, `false` when nothing was
  recorded), or else the card's first display that succeeds
  (`display_read_recorded`). Relations identities and notes use full-read
  flags as described below. A list read that records each row it serves
  (`recordsRowReads`: `decisions.cases.list`, `relations.people.list`,
  `relations.organizations.list`, `relations.affiliations`) names the objects
  it recorded on its receipt (`read_recorded_rows`); a display serving in full
  an object no receipt of the selector names yet — one raised to full since —
  records that object alone and adds it (`display_read_recorded_rows`) under
  the same lock, so it is recorded once; a receipt from before the list existed
  names none, and its first such display records once more. A later call of
  the same Run with exactly the same selector shares that record: inside its
  own transaction under the person's Assistant lock (which every display also
  holds before its snapshot) it records only the objects no receipt of the
  selector names yet and names just those, so a call and a display record an
  object once in either order or concurrently. The model's release audit
  (`context_injection`, the owner's Agent read log) still follows each actual
  delivery; another selector and the browser route keep their own records.
  Both keys name objects, so they are internal audit: the Run's trace and I/O
  event projection (`runEventToOut`) omits them
  (`runs/internalEventMetadata.ts`), and a reader of the Run cannot recover an
  object id after that object is revoked. "The same selector" is its key,
  not its stored form: the receipt's `account_read` is Run evidence and may be
  redacted (`sanitizeEvidenceJson` stores `q=token=Volunteer` and
  `q=token=Organizer` alike as `[REDACTED_SECRET]`), so each receipt also keeps
  `account_read_key`, an HMAC of the selector as the read received it,
  normalized (sorted keys; an empty `params`/`query` is the absent one), keyed
  from the instance master key by HKDF (`personalAccountSelector.ts`, as Gmail
  cursors are). Calls and cards dedupe and group by that key, so two selectors
  that redact alike stay two cards with their own records, and equivalent
  selectors are one. The key is internal audit as well
  (`runs/internalEventMetadata.ts`). A receipt from before keys were kept is
  identified by the key of its stored selector, unless that selector carries a
  redaction marker: it then matches no read (a later call whose literal
  selector equals the marker records its own rows) and is a card of its own.
  The raw selector is not kept
  anywhere (nothing authorizes retaining a secret-shaped value), so a card whose
  stored selector carries a redaction marker is never re-read with it: an entry
  card is shown unavailable (status 410) with what the model received and
  records nothing; a redacted `tasks` card is not shown. The selector a call
  reads, keys and keeps is admitted first (`admittedSelection`): `params`
  limited to the path parameters its catalog route names (the browser route is
  given no other) and a credential-shaped `query` name (one the evidence
  redaction would rewrite as a value, `ghp_…`) refused with a 422 that does not
  repeat it, so no name the caller made up reaches the receipt, model, trace,
  I/O, card or notice. An older receipt's stored selector is read again and
  shown as `publicAccountSelection` projects it (the trace and I/O too): only
  its route's params, and such a query name replaced by the marker, which makes
  its card unavailable. A receipt keyed before params were admitted has a key
  covering params no call is keyed with now; it is identified by the key of
  its stored selector without them (`receiptSelectorKey`), so an equivalent
  call joins its card (its `card_id` kept) and records no row again, only when
  what that key covers is kept exactly — a redaction marker in a dropped param
  alone does not matter. One whose kept part carries a marker keeps its stored
  key, which no current call can equal: a card of its own, unavailable. Both
  the key and the card drop undeclared params *before* validating what is kept
  (`storedAccountSelection`): the redaction can make a dropped value longer
  than any admitted one (`token=x ` → the marker), which must not keep a keyed
  or keyless receipt out of its card or its recorded rows (`personReadsDb`
  "drops the params a read does not name", the real `sanitizeEvidenceJson`).
  Each card carries `card_id`, its first receipt's event
  id: the Web card's React identity, stable across refreshes and later calls,
  distinct for two selectors stored alike, and neither the selector, its key
  nor a digest of it. Displays of one
  selector key of a Run take turns (a transaction lock on Run and key) and
  recheck every receipt of it, then claim the receipt by a conditional
  update, so concurrent displays and a newer receipt of a running Run record
  once; a display still refused gives the claim back. A receipt from before
  the key existed is judged by its delivery (`receiptRecorded`): a refusal was
  always a complete delivery of nothing, so an object read receipted otherwise
  was recorded by its launch and its first display records nothing again,
  while an old refusal's first successful display is recorded once; an old
  `memory.versions` receipt withheld whole cannot say whether it showed a
  version, so it is recorded once more rather than possibly never. `memory.versions` counts as recorded only when it showed
  a version — an unreadable entry answers an empty page. Every other
  display is a `redisplay` and records nothing. It renders `entry` results as a card (title-like fields
  per row; a Board's cards, an overview's goal and attention items, a
  summary's counts, Thread statements and state, problem steps and round
  closeouts, so a page of closeouts alone is not empty; a one-setting read
  such as `reading.preference` (On or Off), `conversation_inputs.voice` (voice input On or Off) or `inquiry.workspace_access` (Yes
  or No) as its own page's label where it has one and that value, so Off
  is not an empty result and a body without the setting shows none — the
  voice card also says, in both locales, that its switch is as read when its
  page of messages was last loaded and, only when it has a receipt, that the note below
  covers only the turn's last call of that read, so a switch turned off since
  a successful read is not taken for what the model got (`personReadsDb`
  "shares voice transcription's availability" re-displays such a card with no
  new call; the Chromium journey "earlier page keeps the values it loaded" turns
  the switch Off after loading an earlier page: the latest page's poll shows Off,
  the earlier page keeps its loaded On and each card its own receipt); a
  Relations source link by its kind, then its external reference or the
  Activity, Source item or evidence it names by id, then its note — each only
  as far as the read gives it, so a URL-only link or a summary-level link
  naming its target alone is not empty; a reference longer than its line keeps
  (120 characters and "…" there, so the note still follows) is shown whole as
  plain text on request through the shared Collapsible; a Project's screening criteria one line per criterion that is set,
  by the label its Sources page uses, then its values — a list longer than its line keeps shows every value on request
  through the same Collapsible, wrapped between words, while a short list carries no control; a reading position under
  a line naming its document by type and id as asked (only beside a position the re-read returned, never beside a
  refusal; control and bidirectional formatting characters dropped, cut at 80 characters), then its current and furthest
  percentages (never the quoted place), or a line saying the person has none, with a note in both locales that the model
  got progress and times only and that the line is as this page of messages read it, or that a Team Space's position
  was not given to it (`personal_activity`) or that a Source snapshot's never is (`snapshot_position`); or the refusal), live for the person even when the model was given nothing;
  `catalog` adds no card.
- Coverage of the owner's read entries is the frozen inventory
  `server/src/modules/systemActions/personReadCoverage.json`, checked by
  `server/test/personReadCoverage.test.ts` over every registered GET route and
  person query operation. At this version 173 GET routes (169 reads plus three
  trailing-slash aliases and the singular Run verification spelling, including a Project's overview, summary and Board,
  its Brief and Agent instruction versions — every version, or the published
  one — and its attention items, the person's Rooms and one Room's roster, one Room's active conversations and one conversation's transcript,
  its Inquiry threads with their problem work, iterations, revisions,
  steps, work events, linked Tasks and one linked Task's result, open steps, focus, the problem work list and the person's write access, its Decision Cases and one Case, and the Space's Artifacts and
  proposals with their details, one Task's linked Artifacts, proposals,
  evaluations and Inquiry Threads, its Plan (and the Space's Plans by id or
  as a list, `plans.get` / `plans.list`), Runs, progress view and work
  event history, the Space's Runs (`runs.list`) and one Run's page (`runs.get`, `GET /api/v1/runs/:runId`) its status (`runs.status`, `GET /api/v1/runs/:runId/status`) and its attempts with the supervisor's retry decisions (`runs.attempts`, `GET /api/v1/runs/:runId/attempts`), its verification results (`runs.verifications`, `GET /api/v1/runs/:runId/verifications`, also served at `/verification`), its evaluations (`runs.evaluations`, `GET /api/v1/runs/:runId/evaluations`), its finalizations (`runs.finalizations`, `GET /api/v1/runs/:runId/finalizations`), the latest of each (`runs.evaluation`, `runs.finalization`, the singular routes: the same Run gate, row and model copy, or a 404 while the Run has none; each attributed to the record it gives — its `run_evaluation` or `run_finalization` pointer is the row's root in the ledger and notice and what the owner's read log counts — with the Run its path names as the read's gate alone (`pathGated`: in the ledger and named beside the record, pinned through the Run's own gate at summary level with `path: true`, no lineage of its output, never counted as read), `personReadsDb` "attributes a Run's latest evaluation or finalization"), its latest route decision (`runs.route_decision`, `GET /api/v1/runs/:runId/route-decision`) and the proposals it created (`runs.proposals`, `GET /api/v1/runs/:runId/proposals`), the Agents Runs page (`agents.runs.list`, `GET /api/v1/agents/runs`) and one Agent Run there (`agents.runs.get`, `GET /api/v1/agents/runs/:runId`), one Agent's Runs (`agents.agent_runs`, `GET /api/v1/agents/:agentId/runs`), the Space's Notes — list or tree, one
  Note, its links and backlinks, its revisions, the Knowledge items
  promoted from it and the Projects it is shared into, the Note folders —
  its Knowledge items and
  claims — list, one item or claim, an item's relations, backlinks and
  cited Sources, a claim's evidence and relations, the Space's object links
  and object relations, and the Notes citing one object — its people and
  organizations (`relations.people.*`, `relations.organizations.*`) with their
  identities, notes and affiliations (`relations/personReads.ts`: each a Space
  object through its ACL, grants and level, a summary-level one by name, status
  and kind with what its owner wrote withheld as the browser withholds it and
  named in the ledger without being counted as read, `contentRead: false`, pinned
  through the object's own gate at summary level (`ownGatedSummary`, from record
  version 23) — an affiliation's tie and both its ends alike, the tie through its
  own gate (`relationRootGrants`: active, both ends held) — so revoking any of
  them alone, re-granting it or archiving the tie stops a continued context
  (`personReadsDb` "pins what a Relations read gives"); an
  affiliation by its `object_relation` with both ends read only when its role and
  title were served, the levels it is attributed by never sent to the browser or
  the model; each read records the browser's B11 `detail_read`/`list_read` except
  a card's redisplay of what it already recorded (a list card by each object it
  serves in full, `recordsRowReads`); `personReadsDb` "attributes the Relations reads"; its name search
  (`relations.search`) and one object's source links (`relations.source_links`) are shared too. The model receives what an owner wrote only through
  each object's own formal gate as the person alone (`ownGate`, `gate: "content"`,
  pinned to the level and generation the reader holds: `directContentRootGrants`),
  and an affiliation's role, title, dates and source only when Knowledge's own
  relation read would serve its metadata (`readableRelationRows`: both ends and the
  claim or object it was drawn from read in full) and through the relation's own
  gate (`gate: "relation"`, `agents/relationRoots.ts`: active, every object it names
  held in full), so a formal `content.access.update` demotion, revocation or
  re-grant of any of them, or the tie archived, stops a continued context; a row it
  cannot be pinned by reaches the model as a summary-level one
  (`personReadsDb` "pins what a Relations read gives"). The model's affiliation list
  orders by the date it can see, then by creation time and ID. The browser keeps
  its original order and fields. Release and continuation collect both endpoints
  and provenance objects into one ID-ordered Space-object lock batch, then lock
  the relations. Identities and notes use `full_read_recorded` and
  `display_full_read_recorded`. A successful full read counts even for an empty
  list. A card without either full-read flag records its first full display
  because a legacy launch or display flag could be set on a summary read
  (`personReadsDb` "receipts an identity or note read")) — its academic papers
  (`academic.papers.list`, `academic.papers.get`) with their authors, citations and
  citing papers (`academic.papers.authors`, `academic.papers.citations`,
  `academic.papers.cited_by`; `academic/personReads.ts`: each paper a Space object
  through its ACL, grants and level as the browser reads it, each author or citation
  row by its `authored_by` or `cites` `object_relation`, kept beside the row for its
  attribution alone and never sent to the browser (`browserBody`) or the model; no
  read records a B11 read, as the browser's does not. The model receives a paper's
  bibliographic fields — summary, identifiers, date, venue and counts — only when the
  reader holds it in full through its own gate (`gate: "content"`), else its name,
  status and kind, named in the ledger without being counted as read; and an author's
  position or a cited paper's identifiers only when the relation is released as an
  affiliation's is (`relationsReleased`: `readableRelationRows` and the relation's own
  gate, `agents/relationRoots.ts`), so a demotion or the tie archived stops a
  continued context; otherwise the row reaches the model by name with those fields
  null. Each pointer is what the row actually gives of its object: a paper given in
  full, an author's position and flag counted against the relation, a cited paper's
  identifiers against that paper (each `ownGate` in full); a name, status and kind
  or the tie alone pinned through the object's or relation's own gate at summary
  level (`ownGatedSummary`: in the ledger and notice, never counted as read, a
  revocation, deletion or the tie archived stops it — a relation is held at summary
  while it is active and both ends pass their gates, `relationRootGrants`); and the
  paper an edge read's path names as the read's gate alone (`pathGated`: pinned at
  summary level with `path: true`, its lineage judged neither at release nor at
  continuation, never counted as read). A summary-level paper's record timestamps
  are withheld with its other fields. The model's paper page is the same query
  ordered by title and id (`modelPage`), never by a publication date withheld from a
  row, and its author list by the positions it receives, then by name; the browser
  keeps its order. A paper the formal materializer wrote carries, on the model
  channel, every Source item linked to it (`source_item_references`: the item that
  created it and each one merged into it later). The model channel's lineage walk
  follows those links wherever it reaches such an object, within its bounds
  (`objectSourceLineage(…, { materialized: true })`, `modelSourceLineage`): a
  relation drawn from a materialized paper (`source_object_id`) carries its items'
  Sources too, while a read's path paper still lends none. The walk records each
  link it followed (`materializedEdges`), and every object a row carries — a paper
  or materialized document given itself, a relation drawn from one, anything that
  reaches one on the way — has each such link's item judged through the item's own
  read as the person alone (`gate: "materialized"`: `sourceItemReadableClause`
  without oversight, in full `sourceItemFullContentReadClause`) at the level the row
  gave that object at, and pinned to the reader's generation on it: an item of the
  same connection under another ACL withholds the row (`source_not_released`), and a
  revocation and re-grant, an item merged in since (on the same connection too:
  `materializationUnrecorded`, judged on each carried root's current walk) or a
  withdrawn Source stops a continued context. From version 21 each link is pinned for
  the root whose walk followed it, at the level that root was given at
  (`materialized_edges`): a continuation accepts a carried root's current link only
  as one pinned for that root, so a paper read on its own later in the same context
  never vouches for a relation drawn from it that was delivered without its link. The formal merges and the model
  channel share one lock order — the item, the merge's identity or document lock,
  then the merged object's `academic_papers` row or (a generic document) its
  `sources` record, rewritten before the link — which a release and a continuation
  hold `FOR SHARE` after the Source items they judge (`holdMaterializedObjects`), so
  a merge committed after a release's snapshot fails it with 40001 (it runs again),
  and one arriving later waits. Records before version 21 cannot show which root an
  item was pinned for: each of their roots is kept (`unpinned_materialization_roots`)
  and continued only while its lineage walks no materialization link. A row may carry an object with no gate of its
  own at summary level (`contentRead: false`; before version 23 an affiliation, or its person or organization, given
  by name and kind with what its owner recorded withheld); from version 22 that root keeps its level, so a link its walk followed,
  pinned for it at summary level, vouches for it at that level while nothing changed, and a link merged since stops
  it. An earlier record kept no level on such a root, which then reads as given in full: a summary-level pin does not
  cover it and the context stops once its walk follows one (`personReadsDb` "gives a paper the formal materializer
  wrote"). From version 23 a Relations read pins those through their own gates instead; a record before it is
  continued only while none of its bare Space objects or relations is a person, organization, paper or such a tie
  (`unpinned_relation_roots`, `legacyRelationRoots`). The paper list is Source-gated (`sourceGatedPage`).
  `personReadsDb` "attributes the Academic reads", "pins what an Academic read
  gives", "orders and pages what an Academic read gives", "gives a paper the
  formal materializer wrote", "serializes a formal merge into a delivered
  paper" and "serializes a formal document merge"), its Activity (`activity.list`, `GET /api/v1/activity`, refusing a
  `for_user_id` other than the reader with 403 as the route did, and
  `activity.get`, `GET /api/v1/activity/:activityId`, which records its B11
  detail read as the browser's does, never on a card's redisplay: the browser's
  rows, oversight included, are unchanged; the model receives a record through
  its own gate as the person alone (`directContentRootGrants`) — whole and pinned
  in full, by name without its body at summary level, and when held only through
  oversight by an explicit minimum alone (`OVERSEEN_FIELDS`: id, Space, type,
  status and times — never its title, owner, author, Run, Session, Project,
  audience or aggregate key, which for a private recommendation names its owner
  and channel), named by reference: never counted as read, pinned or announced to
  anyone but a member who reads it themselves — and its text only as the Run that
  wrote it is released (`modelSourceLineage`); a summary-level row whose record
  the reader's B11 decision does not give in full cannot vouch for its lineage
  and stays on the card. A formal daily briefing (`upsertDailyBriefingActivity`,
  which names no `source_run_id`) carries, at either level, what its writer
  recorded (`dailyBriefingOrigins`): its channel's connection, the post-processing
  Runs whose decisions it counts — given only with each read in full through its
  own gate with its closure (`runOutputModelInputs`), else it stays on the card —
  and the Artifacts it names — given in full, each through that Artifact's own
  gate at summary level (its id and kind, none of its body), pinned to the reader's
  generation, so an Artifact the reader may not read on its own keeps the briefing
  on the card (judged row by row before the delivery is collected, as every object a
  row gives through its own gate is, so the rest of a mixed page is still given; the
  collection judges it again under its locks and pins its generation); a briefing that cannot be attributed is unverifiable, and a Run it
  counts since a delivery, an Artifact withdrawn on its own, or a rewrite naming an
  Artifact the delivery did not pin stops the continued context (a post-processing
  Run new to a root's lineage must be held through its own gate). Each Activity read
  receipt names the projection it was given under (`activity_projection`); a record
  written before overseen records were reduced (before version 21) is marked
  (`unchecked_overseen_activity`, kept through merges) and is continued, or its
  Personal Space replies given back, only while no trusted receipt of an Activity read
  of that Space without it delivered rows among the Runs it was gathered from
  (`legacyActivityReadsDelivered`). From `ACTIVITY_PROJECTION` 3 an Activity read gives a
  Source annotation recovery notice only with every connection it counts; a trusted
  receipt of an earlier projection (or none) that delivered rows stops the context, and
  every reply whose lineage reaches its Run (queue, bind, history with or without a
  recipient), when that Run's own pinned Activity roots in the Space (its per-Run record,
  never the Session's merged one, which also holds what later Runs were given) hold a
  recovery notice, an id no longer an Activity there, or its record is missing or cannot
  be parsed (`legacyActivityRecoveryRuns`): the notifier fills a notice's attribution in on the
  same record without changing its access revision, so a connection withdrawn and
  granted again cannot be told from such a record. Earlier receipts whose Run was pinned
  only other Activities, and ones that delivered no row or a refusal, change nothing.
  Each Relations source link read receipt names how
  its targets were pinned (`source_link_projection`, `SOURCE_LINK_PROJECTION`), and each
  Knowledge review summary receipt how its count's items and sources were pinned
  (`review_summary_projection`, `REVIEW_SUMMARY_PROJECTION`; earlier receipts pinned the
  Project alone or its items alone), and each reading position receipt that positions are the Personal Space's alone
  (`reader_position_projection`, `READER_POSITION_PROJECTION` 2; earlier receipts released a Team's position into its
  ledger and notice, or were of version 1), and each notifications summary receipt that its alerts were pinned as
  their Activity records with a recovery notice's connections (`notifications_projection`,
  `NOTIFICATIONS_PROJECTION` 1, matched by `account:notifications`; earlier receipts released the alerts under the
  account's summary alone, or before a recovery notice carried its connections): a context or Personal Space reply gathered from a Run
  with a trusted receipt of such a read that delivered rows without the current one is
  never continued (queue and bind) or given back (`legacyProjectedReadsDelivered`,
  `PROJECTED_READS`), whatever its record says or however its Project reads now. A projected read's `withheld`
  selector names what it no longer delivers at all — a Source snapshot's reading position, whose versions 1 and 2 pinned
  its body Artifact but not every Source the body's history copies — and a receipt naming it that delivered anything
  (a position, none or a refusal), of any version, stops the context and every reply whose lineage reaches its Run the
  same way; other receipts and current ones change nothing. Which Runs a context or reply was gathered from is
  recorded, not the whole Session: a continued context is judged by the Runs its current
  vendor session carries (`personal_model_context_retained_runs`: each Run that read into
  it, resumed it or was given history in it, emptied with the retained list when the
  session is retired), and a reply by its own Run's lineage
  (`personal_model_context_run_lineage`: the Runs whose model content reached it through
  a resumed session or given-back history, closed transitively, `runLineage`). Each Run's
  entry keeps only what it inherited directly: a Run resuming the vendor session names one
  shared node standing for the retained list (`personal_model_context_retained_head`, a
  `retained:<n>` entry naming the previous node and the Runs added since; a list kept before
  nodes is taken whole once). The head is trusted only while its node stands for exactly the
  current list (`retainedHead`): an earlier server version resets or extends the list but keeps
  the head, so a node naming a Run reset away or missing one added since is replaced by the
  whole list once (`personalHistorySourcesDb` "trusts the retained list's node only while it
  stands for exactly the list"). So a long Session's record grows with its Runs and edges, not a
  closure per Run. History's legacy-receipt check is the part with a fixed cost: one receipt
  query per kind over the Runs the record names and one backward walk of it (`lineageGraph`),
  the same statements however many replies (`personalHistorySourcesDb` "keeps each Run's
  lineage to its direct inheritance"). Given back to a recipient (the formal history call,
  locked), each distinct recorded Source dependency set is still judged again in full
  (`sourceDependenciesHeld`: gates, lineage, release and revision of every connection) — replies
  recording the same set share that one call's judgement, and none is skipped or reused across
  calls — so its statements grow with the distinct sets, not the replies (`personReadsDb`
  "judges history for a recipient once per distinct recorded Source dependency set": one
  Artifact root with one feed costs 18 statements per set over a base of 5). So after
  a reset the old records stay and their replies — and a reply that resumed them — stay
  out, while a new vendor session's current reads are continued and given back. A
  Session or Run recorded before these were kept, or in another form, stands for every
  Run the Session records. A row's Source gates (`sourceGates`) are passed to the
  release's screening as to its final collection, so both judge the same roots. In a Space other than the Run's own, the release
  takes every Project the reader reads (with the Source Projects, then their
  membership rows) before any Source row, as `pinReaderAuthority` takes them later
  and as the Project triage writer takes its Project before merging a document into
  its `sources` record, whose lock and serialization failures fail the whole triage;
  then the Rooms the reader reads in them and the reader's Room member rows
  (`lockReaderRooms`), before any Run — a Room Run an item was normalized from among
  its internal origins — so the release takes Project → Room → Run as "Continue
  anyway" (`room.quota.continue`: Project audience → Room → every held Run of the
  conversation `FOR UPDATE`) does, and neither waits on the other while holding what
  the other needs (`personReadsDb` "takes the Rooms a Team source link read's reader
  reads"). A first release shares a raw snapshot's connection at screening and the
  snapshot only at its collection, while the formal `content.access.update` demotion of
  that snapshot takes it `FOR UPDATE` first and then only shares the connection in its
  disclosure closure: the shares are compatible, so either the demotion commits while the
  release waits or is retried (40001) and keeps the item on the card, or the release
  waits for the snapshot until the demotion commits — no cycle (`personReadsDb` "orders a
  first model release of a Source item copied from a raw snapshot Artifact"). The list is Source-gated; `personReadsDb` "gives the model an Activity
  record", "judges a context gathered before an Activity held only through oversight",
  "orders the formal Project triage writer", `personalRunModelClosureDb` "gives a
  formal daily briefing Activity")
  — and its Memory —
  list, one entry and its
  versions) are shared and 4 are summarized
  by account selectors. The Learning item lists reuse their Project ACL for
  browsers and cards. Model delivery resolves the item's pinned Knowledge
  version, its full access and its Source lineage. A stale or unresolvable
  anchor withholds the result. Published Project summaries use the published
  version's citations. Extraction profiles are attributed to their Project
  and profile key. Source bindings point to the Project, the binding, and
  its channel reference. The public Source setup catalog points to its
  active provider rows. The server's ModelProvider vendor and preset catalogs
  point to each returned row; its Source recipe step registry
  (`sources.recipe_primitives`, one `{primitives}` object) points to each
  primitive by name, and its worker's job types (`jobs.handlers`, `jobs/personReads.ts`,
  the running server's registry as the browser lists it) point to each `job_handler` by name, announced to and listed
  for an active member only by a name the running server's registry holds (`personReadsDb` "announces and lists the
  job types"); its notification webhook policy (`notifications.webhook_policy`, `notifications/personReads.ts`: whether
  webhook egress is on, a count of allowed targets — never an address — the event types and payload limit) points to
  the one `server_setting` `notification_webhook_policy`, shown in a member's notices only while they are an active
  member (`personReadsDb` "announces and lists the server's notification webhook policy"); and whether voice
  transcription is available for conversation drafts (`conversation_inputs.voice`, `sessions/personReads.ts`: the
  composer's `{ available }` alone — never the provider, model, key or cleanup binding the instance setting holds, and
  no probe of the provider) points to the one `server_setting` `system.voice_transcription` (the setting's key), under
  the same Space egress gate, notice rule and continuation as the webhook policy (`personReadsDb` "shares voice
  transcription's availability"); one Reader document's text (`reader.documents.get`, `reader/personReads.ts`, the
  Reader route itself: its browser read still marks a Source item opened; the model's and the card's reads mark
  nothing; the card reads inline bodies only and is given the title alone — a Source item whose shown body is kept in a
  file with no excerpt to fall back on included, its own title read under the same Reader gates, and a Source snapshot
  whose body is kept in a file its body Artifact's own title; the model's read gives
  a file-backed body only as its preparation sealed it, below): the model gets, from any Space the person is an active
  member of whose own model egress setting is on — Personal, Team or Household alike, by the person's own Reader gate
  and that switch with no disclosure (ADR 0013, 2026-12-06 amendment); a Team's ledgered, announced by pointers to its
  members and pinned with its reader authority as any Team read is, and a continued context stopping once the switch is
  off or the person's Source access or membership ends (`personReadsDb` "gives the model a Team Space's Reader
  document") — a Source item's title and one plain-text passage of whole characters (`text_offset`/`text_limit`, at least one character so reading on always
  moves; a later passage names the `text_version` it continues and is refused once the text changed — told only after every
  gate and the Source release let the document through (`PersonReadEntry.modelRefusal`), so a closed Source or a
  made-up version reads as the withholding a fresh read is, and the refusal records nothing), pinned on the
  item through the Reader's own document gate as the person alone in full (the release's `reader` item gate,
  `sourceItemReaderBodyReadClause`: a reader the Source's consent names admitted whether subscribed or not, as the
  Reader admits them, never a Space admin through the consent's admin admission; its generation by that admission, with
  the excerpt's `excerpt_revision`) and on the shown body version through its own gate in full — the file preparation
  and the queue and bind judge the same gate, and no other read's item gate changes; each member's notice of it is a
  Reader body group (`EgressGroup.reader`, `reader_groups` 1) shown only by those gates (`readerBodyRootsReadable`) when
  written, read back and judged as told (`personReadsDb` "gives a Team Reader body to a reader its Source's consent names
  who never subscribed"); a research Note section's the same way, pinned on the Note
  through its own gate in full (its `text_version` keyed on `notes.version`); a receipt without
  `reader_body_projection` 1 stops its Run; a snapshot or report selector is
  `snapshot_position` from any Space; a body kept in a file is read and sealed before each attempt of the read's transaction on
  that read's own connection (`PersonReadEntry.prepareModelRead`, `withRepeatableRead`'s `beforeAttempt(attempt, db)`:
  never a second connection of the pool; an attempt run again after a pointer moved or a serialization failure
  prepares the files its own snapshot names), in the Space the selector reads, only after the passage selector parses,
  the launch may still read, that Space still has the person as an active member and its model egress on, the item and
  then each body version whose file it would read — the extracted
  Artifact, or the snapshot the Reader fell back to, through its own gate as the person alone with its whole Source
  lineage — are released to this launch's model as the read's row would carry them (`ModelPreparationGates.released`,
  the delivery's own `personalSourceRelease`, unlocked; a version refused reads no file of it and no fallback after
  it, and the read's row names that version so the snapshot withholds it for its Source; the preparation is kept even
  when the item then resolves to no document), otherwise no file is read
  and the read refuses or withholds as before; what it read or refused is bound to that version — its Artifact,
  snapshot and path, never the path alone — so a version its snapshot resolves that it did not prepare (a pointer moved,
  or another version naming the same file) is never given the prepared text but is stale, the read's row naming the
  version the snapshot resolved; and withheld as `unverifiable_source` only once every gate and the
  Source release let it through (`modelRowUnverified`) — a closed Source or version withholds it as
  `source_not_released` whether its file exists, is missing or its body is inline — when
  that file cannot be read or was not prepared; an attempt whose preparation went stale or was skipped by a gate
  open by its snapshot is run again while attempts remain, and the last is judged on the version its own snapshot
  resolved, so a closed one is withheld for its Source then too (see [READER](../architecture/READER.md));
  the person's own reading position in one Reader document
  (`reader.documents.position`, `reader/personReads.ts`: the document's own Reader gate, then their row alone, nothing
  recorded) gives the browser its whole body. Where a person is in a document is their own activity, so the model
  receives it only from their Personal Space (`PersonReadEntry.personalSpaceOnly`): from a Team (or any other) Space a
  position, none and a refusal are withheld alike as `personal_activity` before any Space gate, so no egress ledger
  record, members' notice, read log or retained Team source names the document, while another read of that Space is
  released and announced as before (`personReadsDb` "withholds the person's own Reader position from the model whole in
  a Team Space"). In the Personal Space the model gets only how far (`current`/`furthest` progress) and when — never
  the place's quote or the text before it (possibly of a version the document no longer has), its offsets or the
  version hashes (`modelRow`) — attributed to the document through that document's own gate at summary level
  (`ownGatedSummary`: a Source item through its own read, `sourceGates` `item`/`summary`; a research Note as its
  `space_object`), never counted as read, its Source lineage judged, so a revocation or deletion stops a continued
  context. A Source snapshot's position never reaches the model: the Reader's snapshot gate also reads its body
  Artifact and the Sources that body's history copies, which no release gate pins as the Reader judges them, so in the
  Personal Space a snapshot's position, none and a refusal are withheld alike as `snapshot_position` by the selector
  alone (`readerPositionWithheld`, checked after the Team check, so a Team's stays `personal_activity`). Both withholdings
  are one selector judgement (`selectorWithheld`, `personalAccountDelivery.ts`) that the account-read executor makes
  inside its authorized transaction before it reads: no statement touches the document, its body or the position, so a
  position, none and a refusal cost the same work (`personReadsDb`'s SQL probe `documentQueries`); the receipt, the
  context-history record and the person's card re-read are unchanged, and `entryDelivery` judges it again. Nothing is
  judged, ledgered, logged or retained, and the snapshot has no attributable pointer
  even if it reached the release; a research report's position has no gate of its own to pin on (its Reader gate is
  its research call's) and is never attributed either. The browser and the person's card keep both
  (`personReadsDb` "gives the person's own Reader position in their Personal Space"); the Note the person keeps for
  one Reader document (`reader.documents.note`, `reader/personReads.ts`: the document's gate, their own association,
  the Note through its canonical read — its id, Space and status, never article text, title or annotation) is the
  same kind of activity and shares both selector withholdings (`READER_DOCUMENT_READS`): from the Personal Space the
  model gets the Note's id and status alone (not its Space), attributed to the document and to the Note through their
  own gates at summary level (`ownGatedSummary`), so deleting the Note or losing the document stops a continued
  context; a Note held in another Space is not found by its gate in the Space read and withholds the result as
  `unverifiable_source`. It is always the person's own Note, so its detail read writes no B11 row (`personReadsDb`
  "gives the Note the person keeps for a Reader document"); and so are the person's annotations of one document
  (`reader.documents.annotations`, `readerDocumentAnnotationsPersonRead`: the document's gate, then each active
  annotation the reader may see; `limit` 1–200 and `offset` page it, the page answering `{ items, limit, offset }`, so
  a list too large for the model is offered a `limit` that fits; an annotation whose quote does not fit even alone is
  offered by `annotation_id` with `text_offset=0` and read one passage of its `quote_text` at a time, `rowPassage`),
  with the same two selector withholdings and the Personal Space's model egress. An annotation's discussion threads (`reader.annotations.threads`,
  `readerAnnotationThreadsPersonRead`, `GET /api/v1/reader/annotations/:annotationId/threads`) are the person's own
  activity alike — the Personal Space alone (`personalSpaceOnly`, `personal_activity` elsewhere) — given as each
  thread's id, status and times with its comments' text and times (never their authors), pinned with the annotation
  through its own gate and its document and as each thread and comment itself (so archiving one alone stops a context
  given it), and withheld as `unverifiable_source` for an annotation of any document but a
  Source item or research Note; the browser route keeps its body and refusals. A Source item's retained versions
  (`reader.source_versions.list`, `readerSourceVersionsPersonRead`: each version's snapshot id, capture time and
  whether it is current) and one earlier version's text (`reader.source_versions.get`,
  `readerSourceVersionPersonRead`) are shared in any Space the person reads, as `reader.documents.get` is: the item
  through the person's Reader gate and each version's snapshot and Artifact through their own gates, its text one
  passage at a time with `text_offset`, `text_limit` and `text_version` as Reader passages count them (409 once the
  text changed), a body kept in a file prepared before the read's transaction (`prepareReaderFiles`); its notices are
  Reader body groups. The card shows the title and capture time, never the text; browsing a version marks nothing
  opened (`personReadsDb` "gives a Source item's retained versions"). Each
  annotation is a row of its own: the model gets its type, quoted text, label, colour, anchor state and times (never
  its anchor, Space, Project, owner or sharing), attributed to the annotation through its own gate in full
  (`ownGated`; `OWN_CONTENT_ROOT_TABLES` adds `reader_annotation` to the direct-provenance roots the release pins, not
  to a Proposal's or Run's inputs, judged as the person alone and pinned to its `access_revision`, migration 0051, and
  their grant generation) and to its document in full (a Source item through its own read, a research Note through its
  content gate). Its lineage is its document's (`objectSourceLineage`), so an annotation of a Source whose policy does
  not release it to this model is withheld (`source_not_released`, on the card alone; the model gets the list without
  it); one held only at summary level is never given, and a research report's list is withheld at the selector like a
  snapshot's (not even an empty list). A Source item's quote is bound to the body version the person saw
  (`reader_annotations.body_version_json`, migration 0052, a proof bound to its quote: recorded at create only when the
  client's `document_version` claim names the version the server actually parses and shows and the quote is that
  body's text at its range, and at range replace only when the new quote is that text of the hash-checked document —
  `quoteAtRange`: the range whole UTF-16 positions inside the normalized text, `0 <= start < end <= length`, never
  clipped, a fractional one refused at create as the range replace schema refuses it, and the quote the slice with each
  whitespace run collapsed to one space, as the Web Reader sends a selection across lines or in a code block; the Reader's
  own placeholder past the end for a quote it cannot place is kept unproven): that extracted Artifact or fallback
  snapshot is pinned through its own gates in full (`ownGated`) and closes the annotation's lineage
  (`provenAnnotationBodyVersions` in `objectSourceConnections`, with the Artifact's `reading_history_refs`), so a body
  Source that refuses this model withholds it and revoking that version alone stops a continued context. The proof is
  `quote_range_v2` (`ANNOTATION_BODY_PROOF`); an earlier build's `quote_slice_v1` compared the quote with `slice`, which
  truncates a fractional range and clips one past the text, so it is never taken as stored: it is judged again by
  `quoteAtRange` on the inline structured body of the extracted Artifact it names (and, for a snapshot fallback, only a
  snapshot of the annotation's own item with that Artifact), and proves nothing for the excerpt (no version, changed in
  place), a file-backed or no longer parsable body, a range that does not hold the quote, or one recorded in another
  unit than `utf16` (or none), which every writer records — such an annotation stays
  on the person's card and browser only. An older annotation without a proof (or with a version recorded before the
  slice check, or a proof of another quote) is withheld (`modelRowWithheld`, `unverifiable_source`), and receipts
  before `reader_annotation_projection` 3 are legacy (`PROJECTED_READS`; 2 took a `slice` proof as stored;
  `personReadsDb` "judges an earlier build's quote_slice_v1 proof"). An archived annotation, or its share
  narrowed and restored, stops a continued context; a label edit does not (`personReadsDb` "gives the person's
  annotations of a Reader document");
  its on-disk catalog summary (`catalog.summary`, one object
  of counts, `server_catalog` `summary`) and Agent role definitions
  (`catalog.agent_roles`, each item by its `key`) are shared too, read in the
  Space by any member as the browser reads them (`catalog/personReads.ts`; the
  capability list stays a technical probe), and so is the Role library over the same
  definitions (`agent_roles.list`, `agent_roles.get`, `agent_roles.versions`,
  `agent_roles.version`, `agentRoles/personReads.ts`): the offered specs as the Role library
  and New Agent pages read them (an internal role never; a plugin's role only with a
  `project_id` the reader reads where the plugin is enabled and bound, the Project then named
  beside it by reference alone, `referenceOnly`, so it is in the ledger and notice but never a
  content read), each row attributed to its `catalog_agent_role` key, never a `system_prompt`. A
  plugin's role is attributed to its key with the Project that offered it
  (`agentRoles/rolePointer.ts`, `<key>@<project id>`) through its own gate (`gate: "role"`): the
  release pins it to that offer — judged by the same supply gate as the Role library and the
  notice (`projectOffersPluginRoles`, `pluginOffersRoles` in `agentRoles/specs.ts`: the running
  server's catalog defines the role, the Project is read and active, this server runs the plugin's
  operation package, enabled at the installed version and operation contract with every dependency,
  and bound to the Project when its package requires it; without the server's configuration nothing
  is held), its generation the runtime package identity of the plugin and each dependency and every
  admission row the offer read (installs, enablements for the Space and reader by their
  `access_revision` — migration 0048, so a formal disable and re-enable within one millisecond, the
  row id and `updated_at` unchanged, is a new generation — binding with its `bound_at`, the
  Project's status), `pluginRoleRootGrants`, those rows held `FOR SHARE` in the binding writers'
  order (installs, enablements, the Project and the reader's Space and Project memberships, the
  binding) — and every continuation (queue, bind, history: each caller passes the server
  configuration) judges it again, so a formal unbind and rebind, a disable, a reinstall or another
  runtime package stops it, an archived Project or a reader no longer reading it refuses it, while a
  renamed Project or a binding elsewhere does not (a restored Project offers the role again: it is
  the server catalog's text, not Project content); its notice is shown only to a member that
  Project offers the role to now (`listSpecs` with the running configuration, `NoticeCatalogs.config`;
  without it none), never to one outside it. A catalog role and the catalog listing keep the bare
  key (`pluginAgentRolesDb` "pins a plugin Role read to the Project that offered it", "continues a
  plugin Role delivery only at the supply it was released under"). A stored notice written before
  plugin roles were named with their Project, holding a plugin role's key alone, is shown only by the
  source its linked receipt proves (`bareRoleSources`). The writer stores
  `receipt_event_id` internally. The receipt must belong to the ledger's Run
  and record a successful delivery of rows from this Space. A Project read
  needs a live role offer to that member, and a single-role read covers its
  selected key. A catalog read uses the catalog gate. A bare plugin role
  without that receipt link is hidden. Explicit Project role pointers and
  unrelated notification groups keep their own gates. Network profiles keep the settings page's Space
  owner/admin gate (a member is refused 403) and give the model each profile's
  id, name, mode, enabled flag and times, never its proxy address or bypass
  list. A Team member's notice of such a read is judged on the same gates
  (`egressNotificationPointers.ts`): a catalog row to every active member while
  the catalog holds its id — an Agent role by the running server's own catalog
  (`config.catalogRoot`, `SERVER_CATALOG_ROOT`), passed by the release that writes the notice
  and by the listing (`CrossSpaceRetrievalService.fromConfig`); a judgement without it shows no
  role — a network profile only to the Space's owner or an
  admin while the profile exists, judged again when the notice is listed. Library items and evidence use their canonical item,
  connection and origin lineage. Normalized Run events, Run-derived Activities
  and Artifacts also follow the producing Run's context-taint flag and
  personal model-context markers.
  The Project Source item page attributes its link, Project, binding, channel,
  connection and nested item. Library item and Evidence pages, Project Source
  links and public summaries, Artifacts (including Task links and evaluation
  evidence), Notes, Knowledge, claims, Knowledge Sources and Memory omit model
  totals and cursors unless every match is on the page and released. The
  browser still receives its own exact total or continuation cursor. Domain
  Projects and objects page independently. The model's objects reuse the
  browser's object ACL and order, scan up to 800 candidates under the model
  Source gate, and emit a cursor at the last delivered object only when a
  deliverable successor was found. A restricted tail or an exhausted scan
  without a successor ends the page without a cursor. The candidates and the
  probe row past the page are judged, never delivered: they enter no read
  log, ledger record, notice or Source dependency. The cursor is the probe's
  only trace — it tells the model that a releasable successor exists in the
  same Space the page already consulted, anchored at the last delivered
  object, never naming a skipped or probed row. The ledger and read
  logs record the delivered objects, and the browser keeps its own pages. Space detail, membership, retention
  defaults, copy-out settings and the Custom Source policy (`sources.custom_source_settings.space`: creator roles,
  default capture and retention, allowed domains, download limit, whether credentialed Sources and automatic repairs
  are allowed — no credential) and its subscription quota lines (`providers.subscription_quota_policy`,
  `providers/subscriptionQuotaPolicy.ts`: `warn_pct` and `reserve_pct` alone, the Space id its pointer is drawn from
  kept beside the body and sent to neither the browser nor the model), its provider task policies
  (`providers.task_policies`, `providers/personReads.ts`: each task's chain of Provider ids and models and whether it
  is enabled, each row pointing to the Space by an id kept beside it for the pointer alone) and its Agent runtime
  default (`agents.runtime_default`, `agents/personReads.ts`: the route's body — its timestamps as ISO strings, as its
  wire schema states; a set default used to fail that parse with a 500 — or null, pointing to the Space) reuse
  the browser's active membership check. The person's own Reading opt-in for one Project (`reading.preference`,
  `informationDigest/personReads.ts`: `show_in_my_reading` alone) is read only while they read that Project, and
  points to it; so is whether they may change its problem work (`inquiry.workspace_access`,
  `inquiry/personReads.ts`: `can_write` alone, an active Project they can write), and so are its research screening
  criteria (`research.screening_criteria`, `projectResearch/personReads.ts`: the route's body — the Project's own
  keywords, date range, allowed outlets, required evidence fields and the domain criteria its active Source profiles
  declare, no Source content; the path id as the router decoded it, never trimmed, so an id with surrounding spaces or
  spaces alone answers the route's 404 in both channels). How many of its Knowledge changes await review
  (`knowledge.candidates.review_summary`, `knowledgePromotion/personReads.ts`: the route's body — pending Candidates,
  of them new promotions and revalidation updates, revalidation results that needed no review (`no_impact`: one per
  Knowledge item and Note or Inquiry Thread change event checked, so one event checked against two items is two), and
  the route's one-line sentence of those counts; never a Candidate's title or content) counts only the Candidates the
  reader may see (shared, or private to the reader — unchanged) and the results whose Knowledge item they may see as the
  Wiki lists it (`knowledgeItemReadableSql`: owner, shared, an active selected-users grant, or oversight, within a
  Project they read) and whose change event's own Note or Thread (`domain_change_outbox.source_kind`/`source_id`, never
  a provenance link) they may read through its own gate (a Note also through its Source lineage, as its detail reads it,
  in the browser, the card's re-read and the model's page alike), read while they can read the Project and pointing to it;
  Candidates come from Notes, discussion threads and experiment interpretations, never a Source connection (an
  interpretation is immutable and has no change event). The Project gate alone never releases a count: the model's copy
  (`modelPage`) counts only the results attributed to the source the item's formal promotion pinned
  (`pinned_source_ref_json`, `noImpactResults`; a result of another source is left out) whose item and source the
  release both admit, each item and each source judged once as the summary naming it alone through its own gate as the
  person alone at summary level (`ownGatedSummary`: Source lineage and egress judged, never counted as read, pinned so a
  formal revocation, a re-grant or a Source egress change stops a continued context; oversight lends the model none). What
  it leaves out is untold (`skipsUntold`): the model's whole response — no `withheld_count`, reason or pointer — reads as
  that of a Project without those results, and only the receipt counts their items as withheld, so the card says that
  the count given then left their results out, never that its other counts match the card's re-read. Counted items and
  sources are named beside the Project in the ledger and a member's notice only as far as that member reads each; no
  change event is named and the notice carries no count. Its
  path id is trimmed as that route always trimmed it, spaces alone refused with 422 in both channels; the card shows
  each count on its own translated line, not the English sentence. A Project's Folders and one Folder (`projects.folders`,
  `projects.folder`, `projectFolders/personReads.ts`) are read through the Folder read gate the Project page uses
  (`projectFolderReadAccessSql`), with the route's page (`limit` 1–200, `offset`, optional `status`), order (primary
  first, then most recently updated), empty page for a Project the reader cannot read, 404 detail and untrimmed path
  ids. The browser and the person's card keep the whole DTO; the model receives each Folder's `id`, `project_id`,
  `kind`, `status` and `is_primary` alone (`modelRow`) — never its name, description, repository URL (a pasted URL may
  embed credentials; it is not rewritten and published), branch, metadata, Locations, Hosts, paths or files. The
  model's page is the same query's window ordered by what it is given — primary first, then by id (`modelPage`) —
  never by the update time it is not given, so an edit to a hidden field never chooses which Folder is on its page.
  Both cards say what the model received (the Folder's and its Project's ids and its status fields, and how many)
  instead of "in full". The list card's counts and withholding are of the model's own page, which can hold other
  Folders than the person's page listed on the card, so its note says so for a given, partly given, wholly withheld
  or empty model page (`MODEL_PAGES` in `PersonalAssistant.tsx`); a whole read withheld keeps its usual note, and a
  query the model was given only the refusal of (`limit=0`'s 422; receipt `refused: true`) says so, never "empty". A row points to the Folder (`project_folder`, a domain-owned type
  with no Source lineage) with its Project named beside it; a member's notice is rooted in the Folder and judged by the
  Folder's own gate (`readableIds`), never the Project's alone. The release's final judgement and every continuation
  judge each delivered Folder root again through that gate (`readableProjectFolders` in `deliveredRootsUnreadable`),
  its Project and then the Folder held `FOR SHARE` in id order — the formal unregister's order: an unregister committed
  after the read's snapshot fails it with 40001 and the read runs again without the Folder; one arriving while the
  release holds the Folder waits, then retires the context that received it. Stored Folder roots stay bare
  (`{resource_type, id}`), as earlier records hold them, so those are judged by the same gate. A continued context
  holding Folder rows is also retired by the Team reader authority once the reader's Project membership changes
  (removed, or removed and re-added). A formal unregister committed after the Host adapter's check before launch has
  passed is seen by the final Host bind (`launchResumeRefusal`), which resumes nothing and sends the Host no frame.
  The detail and settings point to the Space, and the roster also points to
  each returned user. Of the remaining GET routes, 36 are technical (streams, binary, auth, health,
  internal), 31 write, lazily create, mark read or call out on read and need
  their own release review, 31 plugin queries stay behind their ADR 0030
  grant, and 272 GET routes plus 21 core query operations are not yet
  reachable by the Assistant. A Task's Runs, the Space's Runs, a Task's Plan and the work events a
  Run recorded carry that Run's own text: those reads point at the Run as
  content, and the model channel (`modelSourceLineage`) releases a Run's text
  only as it releases the Run's other output (`releasableModelOutputRuns`:
  never a context-tainted Run's, a personal Assistant Run's only once settled
  and attributable), so such a row stays on the person's card
  (`source_not_released`); a single progress view or Plan is then withheld
  whole. A Run row (`runs.list`, `tasks.runs`, `runs.get`, `runs.status`) reaches the model as an explicit
  projection (`runs/runModelProjection.ts`, `PersonReadEntry.modelRow`; the
  browser keeps its DTO): status, timing, usage and the Run's own output and
  error, never its contract snapshot, instruction or prompt — a deep read's
  retained `deep_read.original`, a workflow input or upstream outputs are other
  objects' content. The Run's text is kept only with every input it was derived
  from shown, gated and released as content: the model path (and only it,
  `PersonReadEntry.modelBody`; the browser body is unchanged) records on each
  row the closure `runs/runModelClosure.ts` resolves from the contract, each
  input by the formal writer that froze it (`runDirectInputs`) — a material's
  Source item; its investigation's history (items, Reader Artifacts,
  snapshots), while it runs as its extraction job records it
  (`investigation.refs`) and, once its formal settlement
  (`materialProcessing/items.ts`) cleared that record, as the one analysis of
  the item recording this Run and job (`reading_history_refs`, with the
  original read beside it for a Project analysis) — a failed or cancelled
  job, or an analysis missing, another Run's or not one record, cannot be
  shown; a deep read's retained snapshot of that item with the body Artifact
  and hash it froze; the Source a reading follows (`reading_following`,
  `deep_read.following`); a Project Research synthesis's evidence matrix and a
  critique's report Archive and report Run (`synthesisCoordinator.ts`), each
  matrix and Archive at the version its writer froze on the Run
  (`evidence_matrix_sha256` and `evidence_matrix_source_connection_ids`;
  `archive_artifact_id` and `archive_sha256`) — `ensureEvidenceMatrix`
  rewrites the matrix in place on every later queue, so an earlier
  synthesis (and the critique over it) is then no longer shown, and a
  critique's Archive is that version or that version with only its own
  settlement's limitations appended (`critique_limitations`: this critique
  Run, the digest before and after); a contract written before these were
  frozen cannot say which version was read; each upstream Run and Artifact a
  Plan or workflow node was given; a Plan's launch input as its root Run froze
  it, a workflow execution's input as `workflow_executions.input_json` holds
  it (never a research pass's). Every upstream Run is walked the same way, up
  to 16 Runs and a longest upstream path of 8 hops (counted on the longest
  path, so a shared upstream Run named directly too still counts at its
  farthest), each read as its own page shows it (`getVisibleRun`: Room, read
  gate, domain gate and level) and in full; every Source item read on its own
  with its body in full, every Artifact as its own detail page reads it in
  full (`artifactReadLevel`: ACL, its producing Run's Room, Source-derived
  origin, research and release gates; no oversight), every snapshot read on
  its own in full (`sourceSnapshotFullReadClause`: its ACL and connection
  consent) and of the item it is said to be of. Any other input — another
  research stage (a revision's critique, a comparison's material, a pass), a
  domain's frozen workflow input, an upstream value with no Run or Artifact,
  an attachment manifest — a missing or not fully read upstream Run, a cycle
  or a closure past its bounds cannot be shown, so the text stays on the card
  (`body_withheld`) and the row only names the Run. The closure's objects are
  the row's pointers (`runModelPointers`): judged by the release for the
  launch's destination, recorded in the ledger, the read logs and the
  notices; an upstream Run is an `input` pointer, never the row's notice root
  (`egressGroup`), so a member who reads the Run is told of it, with each
  upstream Run beside it as far as they read it. A notice judges a Run
  pointer, its root or one beside it, as the Run's own page does — its ACL,
  Room and domain gate (`domainRunLevel`) — both when it is written and when
  it is read back (`visibleEgressGroups`).
  A Run's status (`runs.status`) gives it with the Run's model selection, its
  closure judged on the Run's contract, which the status body does not carry.
  When the closure is shown but the release refuses it for the launch's
  destination (a Source consenting to local processing only, an external
  model), a single Run's status or page still gives the Run's own record with
  its text withheld (`PersonReadEntry.modelWithoutBody`), naming the Run
  alone and pinning nothing; a page of Runs (`runs.list`, `tasks.runs`)
  counts such a row as withheld instead.
  A Run's attempts (`runs.attempts`) give the model each attempt's number,
  status, timing and exit code and each retry decision with its budget,
  never an attempt's error code or body nor a decision's reason or metadata
  (they can carry the Run's error text and stay on the person's card); the
  row names the Run alone (`namedOnly`) and pins nothing.
  A Run's verification results (`runs.verifications`) give the model each
  result's verifier, version, status, attempt and timing, never its summary,
  evidence references or details (the verifier's findings about the Run's
  output, which can quote it, stay on the person's card); the row names the
  Run alone and pins nothing.
  A Run's evaluations (`runs.evaluations`) give the model each evaluator,
  version, outcome, failure layer and code, trajectory status and time, never
  its evidence, rule trace or notes; its finalizations (`runs.finalizations`)
  give each attempt's status, outcome and failure codes, the evaluations it
  wrote and its settlement state (a stable reason code), never its skipped
  reasons, error or metadata. A failure reason code reaches the model only
  when it is a stable code the finalizer writes
  (`STABLE_RUN_FAILURE_REASON_CODES`: its exact map, the verification outcomes
  and the protocol's Run execution codes); any other value — a diagnostic an
  adapter or runtime reported as its error code — reaches it as `unknown`,
  while the person's page keeps the stored value. Both rows name the Run alone and pin nothing.
  A Run's latest route decision (`runs.route_decision`, served by the routing
  module behind the Run's own read gate) gives the model the route it took —
  the selected runtime profile, runtime and ModelProvider, its status, attempt
  and time — never its reason, hints, other candidates, rejections or score
  traces (they name and judge the Space's other runtime profiles and Hosts);
  the row names the Run alone and pins nothing, and a Run never routed is not
  found, as on its page.
  The Agent-scoped Run reads (`agents/personReads.ts`) keep their pages'
  gates — the Agents Runs page without managed Assistants' Runs, an Agent Run
  only of an Agent the person can see, one Agent's Runs only behind the
  Agent's detail gate — and give the model each Run exactly as `runs.list`
  (`runPageModel`) and `runs.get` less its work Skill hash (`runRowModel`) do.
  Proposal DTOs (`proposals.list`, `proposals.get` and a Run's proposals,
  `runs.proposals`, behind the Run's own read gate) keep the browser DTO; the
  model gets a Proposal's title, summary, rationale and provenance only as far
  as what they were derived from is released to its destination
  (`proposals/proposalModelProjection.ts`): the report Artifacts a
  report-derived Proposal repeats (each through its own gate, a context
  report's lineage being its own references, `contextReportLineageRefs`), a
  legacy definition Proposal's citations, its provenance as the browser DTO
  shows it (`provenanceEntriesFromPayload`: the payload's entries and the legacy
  `source_activity_id`, `source_run_id`, `source_memory_id` and
  `derived_from_memory_id`), each object read by the person in full through its
  own formal gate (`directProvenanceModelInputs`: a Source item by its own read,
  `gate: "item"`, pinned to its generation — its revision, the reader's grant and, as evidence from it
  is, the reader's admission through its connection (`sourceItemAdmissionSql`: the connection's
  revision, its owner, the window covering the item's delivery or the live subscriptions, each with its
  channel's revision, and a `selected_users` grant); a Source item the Library listed
  (`sources.items.list`, `gate: "library"`) is pinned to the Library's own admission instead
  (`sourceItemAdmissionSql(…, true)`, the Library mode of `connectionReaderBasisSql`: no owner branch —
  the Library lists by subscription only — a live subscription only with `library_enabled`, and each
  window and live subscription with the reader's subscription on that channel at its Library revision,
  `library_revision`, migration 0048, advanced when the Library is turned off or on, not by subscribing
  or unsubscribing; an open window counts only while its own channel's live subscription has the Library
  enabled, so with several channels of one connection a delivery listed through one channel is never
  pinned to another channel's open window whose Library is off, while a normally closed window keeps its
  history), so a channel archived and restored by the formal `source.channel.update` does not
  continue either read while pause and resume, and an ordinary unsubscribe that closes the covering
  window, do; an owner's Library delivery is not continued by their ownership, and the Library turned off
  and on again stops it while the owner's own read continues (`personalRunModelClosureDb` "gives evidence
  read on its own exactly as a Proposal borrowing it", its `sources.items.get` and Library channels;
  `personReadsDb` "pins a Library delivery to the Library's own admission", owner and member, closed
  window, item older than the subscription, unsubscribe and resubscribe, archive and restore; "pins a
  Library delivery through one channel of a connection", two channels and existing
  `library_enabled=false` data);
  an Artifact or Source snapshot by its own gate, pinned by level
  and generation; a Note or other Space object, Memory entry, evidence, activity or imported
  conversation by its own formal gate (`agents/directContentRoots.ts`,
  `directContentRootGrants`: the content decision at `full` without oversight,
  for a Memory entry the Memory read itself — sensitivity, Agent scope,
  Project access, redaction — and for extracted evidence its formal detail gate
  (`evidenceFormalHold`: the Source item, snapshot with its connection's consent
  and Space object it was derived from, each read in full, and its copies'
  origins; one not read in full gives the summary, i.e. the metadata alone; evidence
  normalized from an internal origin a Run produced — an Activity's `source_run_id`, a
  Run's event, its lineage's `modelOutputRuns` — is given only with each such Run read
  in full with its closure, `runOutputModelInputs`, else as metadata),
  pinned with `gate: "content"` to its generation —
  the object's `access_revision` (migration 0044, advanced by a trigger on the
  columns its gate reads; a Source item's on its ACL columns only, so a new
  Reader version is not a change of access), the reader's grant row and its
  revision, a Space object's Project shares and, for evidence, the id, revision
  and reader's grant of each source it carries (a source Space object with its
  Project shares' revisions; a Source item's or snapshot's connection with the
  reader's authority that admits that delivery, `connectionReaderBasisSql`: its owner,
  a consent-named reader for a snapshot, else the subscription window covering the
  delivery — the same id once that window closes, so historical eligibility continues —
  else the live subscriptions at their revision — `access_revision`, migration 0046, advanced
  by every status change, so an unsubscribe and resubscribe is a new generation even within
  one millisecond — each window and subscription with its channel's revision — `access_revision`,
  migration 0047, advanced when the channel is archived or brought back (not paused or resumed), so a
  channel archived and restored through `source.channel.update`, its id, subscription and window
  unchanged, does not continue while an ordinary unsubscribe that closes the window still does — and,
  on both subscription branches of a `selected_users` connection, the
  reader's grant on it by row and revision, since the connection's own ACL admits them only
  through it: a member removed and added back by `content.access.update`, the connection row
  unchanged, does not continue) and of each internal origin its lineage carries
  (an Activity, a Run whose event was normalized, an Artifact; an Activity's
  revision also advances when it is archived or failed and when it comes back,
  migration 0045; a Source-derived Artifact — a Reader document or raw snapshot —
  also with the Source item or snapshot its body copies, each by revision and the
  reader's grant — an item, and a snapshot's own Source item, also with the reader's
  admission through its connection (`sourceItemAdmissionSql`), as the snapshot's body
  gate reads that item's subscription gate even once its `raw_artifact_id` names a
  newer snapshot, so its only channel archived and restored stops the continuation
  (`personReadsDb` "pins a historical raw snapshot's Source item") —
  `artifactOriginSourcesGenerationSql`, since that Artifact's body
  is judged as the person alone through them too: `normalizedArtifactBodyReadable`
  with `includeOversight: false`, which `readableInternalOrigins` passes to the
  underlying item and snapshot gate, so oversight of the original never admits the
  copy to a model release or a member's notice) — and judged again by the same
  function at each continuation (queued turn, launch bind, history). The release
  and each continuation hold what those gates read `FOR SHARE` (not a key share,
  so an ordinary update such as `importedSessions.setVisibility` or an evidence
  status write either commits first and is seen, or waits): an evidence row's
  carried sources first (its resolved lineage's Source items, snapshots,
  connections with their channels and the reader's subscriptions, windows and grants on them —
  the Source release's order, which the formal `source.channel.set_subscription`
  writer waits for — and Space objects with their Project shares, in the Source
  writers' order), then the objects and the reader's grants, then the internal
  origins and the reader's grants on them (Activities, Runs, Artifacts); the
  lineage is resolved again under those locks and a row whose lineage moved
  meanwhile is not held (`personalRunModelClosureDb`, both orders on two
  connections, the formal `activity.archive`, a Project share revoked and
  restored, and the formal unsubscribe and resubscribe with a windowed delivery that
  continues). Evidence read on its own (`sources.evidence.get`, `sources.evidence.list`,
  `sources/evidenceModelProjection.ts`) passes the same judgement: a row served in full gives
  the model its text only through this gate in full with each producing Run's closure
  (`evidenceModelInputs`, shared with the Proposal path), pinned `ownGate` like a Proposal's
  borrowed evidence. Evidence a Run wrote (`created_by_run_id`: Source post-processing's
  `extract_evidence`, with or without an Artifact beside it) is that Run's output in its lineage
  (`objectSourceLineage` `modelOutputRuns`), so on every path the Run is read in full through its
  own gate with its closure, and released as its output. A Source post-processing Run's closure is
  what its instruction was rendered from, frozen by that writer in the Run's immutable contract
  (`source_post_processing_inputs_json`, version 1: the prompt batch's Source items and evidence,
  each item's extracted text with its Artifact and the content's `sha256`, the connection and the
  retrieval context's objects as content types) and shown to be that writer's by the
  post-processing record naming the Run (`ClosureReader.postProcessingInputs`: items and evidence
  within its batch, the connection its channel's); each is read in full through its own gate — the
  evidence with the Runs whose output it carries as upstream Runs, the extracted text at the version
  read (`versionsHeld`), a retrieval object as a Proposal's provenance is
  (`directProvenanceModelInputs`; a Project summary has no such gate) — so a mixed batch, a
  rewritten extracted text or a Run that record names without the frozen inputs (written before
  them) keeps the Run's text, and the evidence it wrote, on the card (`personalRunModelClosureDb`
  "freezes what the formal post-processing writer rendered", through `runRuleForItems` with the
  model execution stubbed). An Artifact such a Run wrote (its digest or per-item summary, `artifacts.run_id`) is that Run's
  output: `artifacts.get`/`list`, `runs.artifacts` and `tasks.artifacts` carry the writing Run read in full with
  its closure (`artifacts/artifactModelProjection.ts`, `runOutputModelInputs`), a Proposal citing it as a report
  likewise, and the release refuses any row giving content whose lineage carries a post-processing Run
  (`runs/postProcessingWriters.ts`) without that Run delivered through its own gate beside it, so a derived path
  (a Note drawn from a digest) keeps it on the card; the browser body is unchanged (`personalRunModelClosureDb`
  "gives an Artifact a post-processing Run wrote", the extracted text made private and rewritten). A closure walks
  the Runs whose output its inputs carry — evidence a Run wrote, an Activity it produced, an Artifact a
  post-processing Run wrote, its retrieval context's included — inside the same walk and bounds (`runClosure`
  takes several roots; `runOutputModelInputs` walks all its Runs at once; a Proposal's direct provenance's
  producing Runs, its signing Run and its report writers are roots of one walk, `provenanceAndRunsModelInputs`,
  so 16 Runs together are given and 17 are not — `personalRunModelClosureDb` "walks a Proposal's direct
  provenance's producing Runs"). The writer records in its outputs'
  batch record (`input_item_ids`, `input_evidence_ids`) the prompt batch the candidate prefilter sent, not the
  whole batch the post-processing record keeps; the model's copy of its evidence and Artifacts names only the
  ids its writing Run froze as its prompt batch (`RunModelInputs.batches`) that the release attributed
  (`sources/postProcessingModelMetadata.ts`), never an upstream Run's input the closure also carries (audited
  as a dependency), so an earlier row's whole batch stays on the card (`personalRunModelClosureDb` "names in a
  post-processing output's batch record only the prompt its writing Run froze", the real prefilter). Evidence given in full leaves out of its metadata the observations later
  writers appended (`evidence_observations`, `evidenceIdentity.ts`: another Run, its Artifact,
  snapshot and metadata, which the evidence's lineage does not carry); the browser keeps them. A
  withheld row's origin id (`source_object_id`) is kept only beside a type naming a resource the
  server reads. A summary-level row, or one whose closure
  cannot be shown, reaches the model as its own record (`text_withheld`, `evidenceModelRow`: an
  explicit list of its own fields — ids, times, level and the vocabularies the schema checks or the
  server writes; a free-text `extraction_method` from the formal `source.evidence.create` is null —
  with its title, excerpt, hash, Artifact, address, source title and author, metadata and the
  writing Run's id null), still judged by its Source lineage but not audited as read. The pointers
  the ledger, members' notice and both content-read audits take are built from that final copy:
  what it names by id is `referenceOnly`, and an Artifact or Run it withheld is not named. The
  browser body is unchanged. Stored records are judged by what they alone prove, and one record gathers
  all of a Run's reads, so a Run held through its own gate there may be a later read's and never vouches for
  an earlier delivery drawn from it: records before version 13 holding any evidence root (its writer's whole
  batch record, possibly naming ids the prefilter never sent) or a model-output Run (`model_output_runs`)
  beside any root other than a Run, Source item or snapshot (a Note, Artifact or other root possibly drawn
  from that Run's output without its closure) count as withdrawn; records before version 14 holding a
  Library-listed Source item or a plugin role (pinned then to the item's own read and to the role's install
  and binding alone) count as withdrawn too; records before version 15 holding a bare evidence root (the
  retrieval search's text, beside a model-output Run without its closure or with no producing Run at all,
  formal manual evidence) count as withdrawn; records before version 16 holding a Source item root recorded
  bare (a search snippet cannot be told from a citation) or a Library item (whose generation could name
  another channel's open window whose Library was off) count as withdrawn, and one holding a bare Space
  object or object relation root is continued only while none of them is a person, an organization or an
  affiliation. Version 17 keeps the exact bare roots from older records in
  `unpinned_relation_roots`. A v16 boolean marks the eligible bare roots already
  in that record. Later merges preserve those marks and can add v16 summaries
  independently. Version 18 pins Academic summary deliveries and path objects
  (`level: "summary"`, `path: true`); Academic reads first wrote version 17
  records, so every bare Space object and relation root of a version 17 record is
  marked, and one that is a paper, person, organization, affiliation, authorship or
  citation counts as withdrawn. A later full read does not establish the authority of an old
  body (`personalLaunchContextDb` "withdraws an old Source record by what it alone
  proves", at queue, bind and history). From version 15 the personal Assistant's retrieval search (`runs/personalLexicalSearch.ts`, every
  domain's `*.retrieval.search` for that Assistant) judges each hit as the release judges a read's row:
  evidence only as its own detail gives it (`evidenceModelInputs`: through its formal gate, with each Run
  whose output it is read in full with that Run's frozen closure, the extracted text at the version read),
  pinned at `gate: "content"` with those Runs and the closure, before its snippet, `search_hit` audit, read
  log or Session dependency record exist; a hit refused there is none of them (`roomsDb` "gives a personal
  Source search hit of evidence the formal post-processing wrote", evidence without an Artifact, its extracted
  text rewritten, made private and given back). From version 16 a Source item hit is pinned to the gate the
  search revalidates it by — the item's own read, in full (`gate: "item"`, with the reader's generation on
  it) — so the item demoted, or revoked and given back, stops the earlier delivery with the connection
  unchanged (`roomsDb` "gives a personal Source search hit on a Source item", with its audit and queue, bind
  and history). The browser search is unchanged.
  Stored records before version 12 that hold any evidence or Run
  root, or a plugin role by its key alone, count as withdrawn (`personalRunModelClosureDb` "gives evidence read on its own
  exactly as a Proposal borrowing it", both channels on the same formal fixtures, and "carries the
  Run that wrote evidence", the production writer with the Run private, shared and private again;
  `personalLaunchContextDb` at queue and bind), so a
  deletion, demotion, sensitivity raise, a new Memory version from the formal
  policy writer, or a revocation and re-grant stops it; a nested Proposal's own
  origins are not closed here, so a Proposal copied from one gives the metadata
  alone; an
  activity a Run produced — an Activity consolidation Proposal copies its title
  and body — also as that Run's output, by the Activity's formal record
  `source_run_id`), and the Runs that wrote it as each Run's output
  (`runOutputModelInputs`: the Run in full and its closure). In the model
  channel an `activity` pointer, its B11 type kept for the audit, carries its
  formal record's lineage (`modelSourceLineage`: the `activity_record` node's
  producing Run as a model output and the record as an internal origin), so
  it is released, pinned and continued only as that Run's output is. A Proposal whose origin cannot be shown — a person's
  own, a provenance type with no read gate (a confirmation, outside material),
  an object missing or not the person's in full though its connection still
  consents, a hidden or unreadable Run, a display the browser already
  withholds — and one whose origins the destination refuses give the model the
  reviewed metadata alone (`PROPOSAL_METADATA_FIELDS`, `body_withheld: true`).
  A Plan row names its source Task and root Run by id alone (`referenceOnly`), and
  each node's latest Run with its status (`namedOnly`, still audited)
  (`personReadsDb` "audits each Plan read", all three entries).
  A Task's Proposal links (`tasks.proposals`) carry the linked Proposal's title
  and give the model the same projection of it (`linkedProposalModel`); the
  browser rows are unchanged. A link names the Run that wrote its Proposal by
  reference alone (`referenceOnly`: `carriesContent: false`, `contentRead:
  false`): when the text is attributed that Run's output is among its carried
  inputs, and a link reduced to metadata neither carries the Run's text nor is
  audited as reading it — the named Run stays in the egress ledger and the
  members' notice, while the formal tool's content audits (the owner's
  `agent_data_read_logs` and B11 `context_injection`) count only pointers whose
  content a row gave (`personalAccountRead.ts` `carried`) — so a page mixing
  both returns each row (`personalRunModelClosureDb`, `personReadsDb` "audits a
  mixed Task Proposal page"). A `namedOnly` pointer that is not
  `referenceOnly` (a person in a Room, a copy's origin, a claim's sources) is
  still audited as given. These reads set `reducesUnverifiable`: their
  reduction is the Proposal's own record alone, so a row whose origins turn out
  unverifiable at the release is judged again as that reduction and the page
  keeps its other rows; a reduction still unverifiable, or any read without the
  flag, withholds the whole result as before. A Run's proposals name the Run
  alone.
  The singular latest-record routes (`/evaluation`, `/finalization`) answer
  404 when none exists and are not shared.
  A Run's page (`runs.get`) gives the model that projection with its work
  Skill hash; the Tasks it worked on (a title is the Task's content, behind a
  gate the model channel does not pin), its invocation snapshots and
  workspace changes stay on the card, and the model's ledger and notices
  neither carry nor name them.
  Such a Run, and each upstream Run, Artifact and snapshot its text drew on,
  is delivered through its own read gate (`ReadPointer.ownGate`), and each
  Source item through the item's own gate in full (`sourceGates`,
  `gate: "item"`), so the release pins them (`personalSourceRelease`,
  `ownRootGrants`): the delivered Runs are held
  `FOR KEY SHARE`, then the reader's grant rows on them `FOR SHARE` (the order
  of `content.access.update`, which takes the Run `FOR UPDATE` and then revokes
  and upserts its grants; a status or output write passes), and each Run root
  is recorded in full with its grant generation — `runs.access_revision`
  (migration 0040, advanced by a trigger on any change of the Run's Space,
  Project, owner, visibility or access level) with the reader's grant row and
  its `access_revision` (migration 0041: one sequence drawn on insert and on
  every update, so a revocation and re-grant within one millisecond, which keep
  the row's id and can repeat its `updated_at`, still give a new value). A grant
  change committed after the read's snapshot fails the lock with 40001 and the
  read runs again; one started after the pin waits for the release. A
  continuation (queue, launch bind, history) judges each Run again
  (`deliveredRootsUnreadable`): still read through `runReadSql` and its domain
  gate (`domainRunLevel`, whose own rows are read unlocked and judged at each
  continuation — except where a reading Run's own model call went: its
  ModelProviders, their grants in the Space and the network profiles those
  grants name, `domainRunProviders`, held `FOR SHARE` with the receiving
  launch's Provider in one phased hold at the end of the judgement — every
  Provider row, then every grant, then every profile, each in id order across
  Spaces (`holdProviderRoutes` inside `withProviderRouteHold`, the profile
  delete's order; see provider-policy); a
  revocation or route change committed after the snapshot fails the release
  with 40001, one arriving later waits, `personalRunModelDeepReadDb` "holds the
  upstream reading Run's Provider"), in full and at the same generation — a revocation, full to
  summary, or a revocation and re-grant of any Run on the way stops it, in the
  Personal Space and a Team alike. Each Artifact and snapshot in the closure is
  pinned and judged the same way, after the Runs (snapshots, then Artifacts):
  held `FOR KEY SHARE` with the reader's grant rows on it `FOR SHARE`,
  recorded in full (`gate: "artifact"` / `"snapshot"`) with its generation —
  `artifacts.access_revision` / `source_snapshots.access_revision` (migration
  0040, advanced by a trigger on any change of the columns its gate or body
  depends on: Space, Project, owner, visibility, access level, and an
  Artifact's producing Run, content and stored file, a snapshot's item,
  connection, body Artifact and hash; migration 0043 adds an Artifact's
  version proof: a matrix's `source_connection_ids`, an Archive's
  `critique_limitations`) with the reader's grant row and its
  revision — and judged again on continuation by its own gate in full at that
  generation, besides its lineage: a demotion, a revocation and re-grant, a
  body or version proof rewritten in place (a matrix or Archive) or leaving
  the producing Run's Room stops it; another object's grant, its title or
  another metadata key does not. `FOR KEY SHARE` does not hold a body write
  back, so every Artifact root is judged once more after it is held
  `FOR SHARE` with its lineage (`ownArtifactsChanged`, in the first delivery
  and in every continuation — a queued turn, a launch bind, history): a
  write committed while the release waited for that lock is seen, one not yet
  committed waits for the release. The one change continued past is the
  critique settlement's own append to the Archive version a delivery pinned
  (`appendCritiqueToArchive` records `from_revision`/`to_revision`; the append
  must be the Archive's last change, its result the current body, and its
  critique Run's contract must have frozen that Archive at `from_sha256`). A snapshot root's Source item is
  held `FOR SHARE` with the gated items (`sourceRootsUnreadable`, before the snapshot's `FOR KEY SHARE`), in the
  formal rebind's own order (`PgSourcesRepository.updateItem`: the item, then its snapshots, to another
  connection): a rebind either commits first and advances the snapshot's revision, or waits for the release
  (`personalRunModelClosureDb`, both orders on two connections). The Room and origin gates
  read their own rows unlocked and are judged at each continuation. The
  Source dependency record is `version: 9`; one before version 6 that
  delivered a Run cannot say which gate admitted it or its Artifacts and
  snapshots, or names its grant by a timestamp that can repeat, and counts as
  withdrawn; one before version 7 that delivered a Proposal may have carried
  its text under the bare Proposal root alone and counts as withdrawn too, as
  does a version 7 record that delivered a Proposal and names a direct-content
  or Source item root (pinned there by the generic decision, without its own
  gate or generation), and a version 8 record that names a Plan root (whose
  words were carried without their writing Runs' closure)
  (queued turn, launch bind and history read alike; a later read of the same Run
  never fills it in). A Plan's words are two Runs' output: its current version's planning Run (the
  nodes, budget and definition) and the Run whose graph wrote its name and description (only the
  formal create writes them, with the first version in one transaction and at
  one timestamp, and a revision leaves them; a Plan whose first version is not
  shown to be that write names none), so a clean revision never carries a tainted creator's wording.
  On the model path (`plans.list`, `plans.get`, `tasks.plan`, `planModel`) those Runs are read as the
  person over the read's own connection through `runOutputModelInputs`, as a Run's own page gives them:
  each in full through its own gate (pinned at its level and grant generation), with every Run, Artifact,
  snapshot and Source item its text was derived from. When any cannot be shown (another person's private
  or summary-only planning Run, an upstream Source no longer the reader's, an unknown origin, a current
  version whose planning Run is not recorded — never released under the first version's Run), the Plan
  reaches the model as its own record alone (`text_withheld`: status, source Task, root Run and its current
  version's state and counts, never its name, description, nodes, budget or definition, nor the version's
  `planning_run_id`, which is carried and audited only beside the words it wrote;
  `reducesUnverifiable`), and its main permission stays its source Task's. A stored record before
  version 10 holding a Plan root may have given a reduced copy still naming that Run, so it counts
  as withdrawn, queued or bound (`personalLaunchContextDb`). A node's execution record
  (`blocked_reason`, `metadata_json`, `policy_json`, `budget_sources_json`, its Run, status and outcome)
  is not its planner's output: the model's copy keeps only the fields the planner wrote
  (`PLANNED_NODE_FIELDS`) and each node's latest Run by reference; a copy reduced to its own record
  carries no nodes, so it names no node Run in the ledger or either read log (`personReadsDb` "audits each
  Plan read through the formal tool"). The version itself is projected
  explicitly (`plannedVersion`): its own record, the budget cap the planner declared (the Plan's own
  budget source, `declaredCap`; null when it declared none — never the stored effective `cap`) and its graph
  definition — never the budget's inherited sources, resolution, ownership or effective limits, the
  planner metadata stored with the definition, or the version's tool call and Workflow references; the
  browser keeps the whole version (`personalRunModelClosureDb` "gives a revised Plan's current version",
  two versions and one with no recorded planning Run). That origin
  Run's id is attribution only (`getPlan`'s `attribution`, read by
  `tasks.plan`'s pointers, `plans/personReads.ts` `planPointers`, shared by
  `plans.get` and `plans.list`): the Plan detail and list routes,
  `tasks.plan`'s browser body, the card and the model's copy carry no
  `origin_planning_run_id`, since a reader of the source Task need not read
  that Run. A listed Plan carries its name and description (no nodes): one
  whose origin cannot be shown, or whose origin Run's text this destination
  does not receive, reaches the model as its own record alone
  (`text_withheld`, `reducesUnverifiable`) and the page keeps its other Plans; `plans.get` and
  `tasks.plan` give that same reduction. A Run a row only names (its status, a
  node's latest Run, the Task's root Run) is `namedOnly`, as are the objects a
  work event refers to by id (its checked `reference_refs`, a settlement's
  evaluation; a report's free `refs` are its author's words). Every other
  reader still treats a Run as domain-owned. The work history pages by
  `limit` (1–50, default 50) and `before_seq`. The model receives its own page
  of the same read (`PersonReadEntry.modelPage`,
  `readDeliverableTaskHistory`): events are read newest first in batches of 51
  and each batch's actual events are judged with every pointer the final
  release judges (the recording Run and the objects an event names), so a
  candidate is admitted exactly when its final projection is — an anomalous
  event (a malformed evaluation id) is skipped rather than refusing the page.
  Its cursor names a delivered event and is offered only while a deliverable
  event is older — a withheld event neither drops the older ones nor is told of
  by a cursor. The scan examines at most 1020 events per page; one that
  reaches that bound before the page's successor is found ends the page there
  without a cursor, so a cursor always names a delivered event whose
  deliverable successor the scan found and never an examined event the model
  may not receive; deliverable events past a longer withheld run stay on the
  person's card. The withheld count covers the browser's own page
  for the request (the newest `limit` events from `before_seq`, what the card
  shows) and never the restricted events past it. A page too large for the model offers a
  smaller `limit`. A Plan's notice is gated by its source Task's read
  (`egressNotificationPointers.ts`), as the Plan itself is. A shared
  entry's `deps(db, config)` receives the route's server configuration, so a
  body that depends on it (the overview's alert links) is the same for both. A shared read keeps its route's audit: `tasks.get` and
  `notes.get` record the cross-person detail read, and `memory.get` its
  explicit-read trace and access count, for the Assistant as for the
  browser (a card's redisplay records nothing again). A Note link row
  points to the link (`object_relation`) and both objects whose titles it
  carries, and shows only when both Note ends pass their Source lineage
  (`lineageReadableLinks`, as the Note's detail read); a Memory version to
  the entry it carries (`memory`) and to the Run that wrote it (`run`) when
  the reader may read that Run's body — otherwise its `run_id` is null and
  nothing of the Run is released, logged or announced. The Note tree
  (`notes.list` with `view=tree`) pages by `limit` (1–1000, default 1000)
  and `after` in the browser; the model gets its first batch only (above),
  and a tree too large for it is offered a smaller `limit`. Browser
  continuation cursors stay on the card. `memory.list` refuses an
  invalid `since` with 400 for both entries, without aborting the caller's
  transaction. A Knowledge item or claim is a `space_object`; an item also
  points to the sources its provenance names, a relation or backlink row to
  the relation (`object_relation`) and both ends, and a claim's evidence
  row to the claim (named only), its source object, its Source connection
  and the record it references (a Run event by its Run, `source_ref_run_id`;
  an `external_pointer` by its connection alone). The shared readers, for the
  browser and the Assistant alike, return a claim's evidence row only when
  every object it names is readable now — the cited object (and a Note's
  Source lineage), the referenced record (a Run by its body), and every
  Source connection it carries content of, each typed reference by its
  own read gate (an Artifact by its read level, extracted evidence, a Source
  item's document, a snapshot's item or connection consent, a proposal) and
  the whole Source lineage of all of them — and withhold its quote, locator
  and metadata unless the claim and all of them are readable in full
  (`knowledge/claimEvidenceAccess.ts`). A claim's or item's own body, in the
  list and the detail, is served at summary level (text, hash, metadata and
  excerpt withheld) unless the reader may read its whole Source lineage, so a
  claim cited only through a Note, or through a typed reference, keeps the
  limits of those sources even when their evidence rows are filtered out; its
  evidence rows keep their own level. An item's provenance shows only sources
  the reader may read, its evidence only at full level; an item's Source link
  (`knowledge.items.sources`) only while the reader reads the cited Source's
  lineage (its connection live, not archived, and admitting them), with
  `content_withheld` saying whether it was read (and recorded) in full. The
  Source records themselves are person reads too: the Sources the person may
  read (`knowledge.sources.list`, newest first, paged by `limit`/`offset`),
  one Source (`knowledge.sources.get`, its body — `raw_text`, `content_ref`,
  `summary`, `metadata` — withheld at summary level and also while the person
  does not read its own lineage, the connections its metadata names. Detail
  and write-back read the body and lineage in one snapshot. A malformed
  connection field withholds the body. A card first shown with its lineage
  withheld records its first later full display once) and the items citing it
  (`knowledge.sources.items`, the same link rows and gate as the item's own
  list, seen from the Source); the model receives a Source row only as its
  own lineage (the connections its metadata names) releases it; a
  relation's `evidence_summary` and metadata only when both ends are readable
  in full and the reader reads the lineage of the claim or object it was
  drawn from (`source_claim_id`, `source_object_id`, which all three relation
  reads return and point to), and a relation or backlink with a Note end only
  when that Note passes its Source lineage (`knowledge/relationAccess.ts`).
  The Space's object-kind registry (`knowledge.object_profiles.list`, by
  base type and key, paged by `limit`/`offset`; `knowledge.object_profiles.get`,
  one kind with its relation hints) is a person read too: schema
  definitions every member reads, each row pointing at its own kind
  (`space_object_profile`, a domain-owned type carrying no Source content),
  released to the model under the Space's release rules alone. The
  Knowledge module's availability probe (`GET /api/v1/knowledge`) is a
  technical health entry, not a person read.
  A Note's revisions (`notes.revisions`, newest first, `limit` an integer
  1–50 or 422, 20 by default, so a page too large for the model is offered again smaller)
  point to the Note, whose body each carries, and to the Run that wrote one
  (`run`) only when the reader may read that Run's body — otherwise
  `created_by_run_id` is null for the browser too; the read records the
  Note's detail read once, as `notes.get`. The items promoted from a Note
  (`notes.promoted`) are each a `space_object` listed once however often it
  was promoted, naming the Note it came from without its body, their preview
  withheld unless the reader reads the item's whole Source lineage, which may
  name more than the Note. A Note's shares (`notes.shares`) name the Note without
  its body and each Project the reader may read. A Note's block backlinks
  (`notes.block_backlinks`, at most 100) are blocks of other Notes linking to
  it, each with that Note's title and an excerpt: each row points to its own
  Note, whose text it carries, and names the target Note; a linking Note whose
  lineage the reader does not read is left out, as in the browser. All four
  answer 404 when the Note's own Source lineage is not readable.
  The Note tree leaves out Notes whose lineage fails (its `next_cursor` is
  the last Note it returned, offered only while a readable Note follows),
  and the Note list withholds their excerpt. Knowledge item and claim
  search (`q`) matches a body (an item's `content`, a claim's `claim_text`
  and `subject_text`) only for rows whose Source lineage the reader reads,
  before paging and `total`, as Note search does; a title still matches. A
  relation is full only when both ends' Source lineage is readable too. A
  backlink read with a missing or blank `itemId` is refused (422) rather
  than widened to the Space. Neither read records a detail read, so their
  cards record nothing. A Task's
  linked rows point to the Task and to the linked Artifact or proposal, and
  to the Run and proposal an Artifact came from or the Run that created a
  proposal; an evaluation points to the Task, itself (`task_evaluation`), its
  recording Run, the Run evaluation it was bridged from (`run_evaluation`)
  and its readable evidence Artifacts. A Task's evaluation list
  (`tasks.evaluations`) gives the model an evaluation as the work view does:
  the browser's page (which the Space's oversight may widen) is unchanged, but
  the model's copy comes only from a Task the person reads in their own right:
  the model's read (`PersonReadInput.model`, set for the launch's read and its
  page scan, never the browser's or the card's) judges the Task as the person
  alone before any evaluation is queried, so a Task read only through
  oversight is refused with the same 404 as one never readable — whatever it
  holds, with no empty page and no continuation past `MODEL_PAGE_SCAN` (2,000)
  rows (`personReadsDb` "refuses a Task's evaluations to the model as a Task
  never readable is"). Each evaluation is given only
  while the person reads the Run it is of in full through that Run's own gate
  as themselves (`ownGated`, judged by `runRootGrants` without oversight and
  pinned to their grant generation, so that Run's access revoked, demoted to
  summary or re-granted alone stops a continued context), naming only the
  evidence Artifacts that pass their whole detail gate as the person alone
  (`artifactReadLevel` without oversight, the gate `artifactRootGrants` pins
  them through, so a kept id never withholds its evaluation), each by id at
  summary level through its own gate (`pathGated`; the evaluation is kept and
  its narrowed list counted on the receipt, `MODEL_NARROWED`, and a malformed
  id still withholds the row; `personReadsDb` "names on a Task's model
  evaluation only the evidence that passes its own whole detail gate"). The model's
  page is chosen from the evaluations it may receive (`sourceGatedPage`,
  continued by `next_page_token`). A delivered receipt without
  `task_evaluation_projection` 2 (`TASK_EVALUATION_PROJECTION`) was written
  when the Run was a bare pointer judged with oversight (none), or when the
  Task was judged after its evaluations were read and the evidence pinned
  through a gate that judged its lineage, ACL and level with oversight (1), and
  stops its Run
  (`legacyProjectedReadsDelivered`; `personReadsDb` "gives the model a Task's
  evaluations as tasks.work gives its evaluation") — an earlier build's empty
  page too, read on by a continuation token or not (`PROJECTED_READS` `zero`:
  the page told the model the Task existed where one read only through
  oversight is now refused); only a refusal is exempt (`personReadsDb` "never
  continues a Task's evaluations an earlier build gave as an empty page"). An
  evidence or output Artifact a Research call recorded is judged with that
  call's metadata and every input it names as the person alone too
  (`assertResearchArtifactReadable` / `assertProblemReferences` with
  `includeOversight: false`, the browser's readers unchanged; `personReadsDb`
  "judges a Research output's bound call as the person alone"). Every model path
  that can give a Research output — `artifacts.get`/`list`, `runs.artifacts`,
  `tasks.artifacts` (`artifactModel`), an evaluation's evidence and a work view's
  outputs (`RESEARCH_CARRYING_READS`) — uses that one unsupervised gate, as do
  `normalizedArtifactBodyReadable` and `contentDecisionFromDb` when asked as the
  person alone: an Artifact read gives a Research output only through its own
  detail gate (`ownGated`, `artifactReadLevel` without oversight; in full when
  the row carries its body), so an input read only through oversight withholds
  it while the browser keeps its body. The output's own pinned generation
  (`artifactRootGrants`) names the generation of everything that gate actually
  reads (`researchInputGenerations`, `projectResearch/researchModelPins.ts`):
  every producing call's binding, Thread and requesting Run, its input Notes,
  Threads and Tasks, the Task through which the person reads a Project-less input
  Artifact (never another `task_artifacts` link — a link to a Task the person
  cannot read is no gate of the output), every dependency Artifact, each Source
  item the call read (`progress_json.source_item_ids`, which the gate requires in
  full as the person alone) at its item generation, each channel's
  connection, and every Source item and evidence row the Operation's persisted
  reports alone may cite (`researchReportSourcesHeld`: a cited item read in full
  as the person alone, as the call's own items are; a cited evidence row through
  its own formal detail gate in full, `directContentRootGrants`, which reads the
  item, origin item, snapshot and Space object its text came from; the
  unsupervised gate requires each, so one narrowed for the person — the Space's
  egress and every connection open — withholds the output, leaves it out of an
  evaluation, a work view or a Run closure, and stops its contexts) — so one
  revoked and granted again, with no read in between, stops
  a continued context at the queue, the bind and history though the gate passes
  again (each Project-less input's owning Task named with its `task_artifacts`
  link id, so a link removed and written again changes it too). The Source rows
  that generation and the output's lineage rest on — those items, the channels'
  connections and, of every evidence row the Operation's persisted reports cite,
  the row itself and every Source item, snapshot and connection of its whole
  lineage (`researchSourceHolds`) — are held `FOR SHARE` with the reader's
  grants on them in the release's Source item phase (`sourceRootsUnreadable`,
  each object before the reader's grants on it, as `content.access.update` takes
  them: Projects, items, snapshots, their grants, connections, channels,
  subscriptions, windows, the connections' grants, then the cited evidence rows
  and their grants — never a connection's grant before the connection, which the
  formal policy writer holds `FOR UPDATE` while it rewrites those grants, so a
  bind racing it waits on the connection row instead of deadlocking), before the
  Artifact is judged and its generation read
  (`artifactRootGrants`), at a first delivery and at a continuation's bind alike:
  a formal narrowing committed after the read's REPEATABLE READ snapshot fails
  it with 40001 (run again, the output withheld), one arriving later waits for
  the release's commit, and a bind waits for one in flight and judges what it
  committed (`personReadsDb` "holds the Source items a Research output's call
  read", "holds a Research output's channel connection before the reader's grant
  on it", "judges what a Research output's persisted report alone cites").
  Those objects are named beside the output for the ledger and the
  members' notice only (`researchArtifactInputPins`: no root or `task_gates`
  entry of their own). An evaluation's evidence and a work view's supplying
  output name a Research output by id through its own gate with its Source
  lineage (`citedArtifact`, `ownGatedSummary`), each judged by the delivery's own
  release before the row is built (`PersonReadEntry.modelBody`'s `released`):
  one the release refuses is left out — the evaluation given in part, the work
  view's output types and completion recomputed without it — and neither is
  ever counted as read (B11 and the Agent read log unchanged). A Run text
  closure that borrowed a Research output (`runs.get` and the other shared Run
  closures: an Evidence Matrix given to a synthesis Run) pins it through the same
  `artifactRootGrants`, so its context stops exactly when the output's would.
  Its Source lineage walks the call's
  `input_refs` with the parse the Research result egress uses
  (`researchInputLineageRefs`: input Notes and Threads by their provenance, input
  Artifacts by their whole lineage — so a Research output read by another reaches
  that output's Note — and input Tasks by their provenance Sources), and every
  Source item and evidence row its Operation's persisted reports cite
  (`researchReportSources`: each `findings`/`sources`/`ideas` reference's
  `source_item_id` and `evidence_id`, each walked by its whole lineage — an
  evidence row's item, origin item, snapshot and the Artifact it was copied
  from, never one connection picked among them — the same parse and lineage the
  Research result egress (`research.read_result`) reads, over every report
  of the Operation), so an upstream Source closed to the model — one only a
  report's `evidence_id` names included, with the Space's egress on — withholds
  the output and stops its context, a context recorded before that Source was
  pinned too, since a continuation walks the output's lineage as it is now
  (`personReadsDb` "gives a Research output … only through one unsupervised
  Research gate", "walks a Research output's Source lineage through its call's
  inputs", "… through what its persisted report cites"). A delivered receipt of such a read without `research_input_projection`
  2 (`RESEARCH_INPUT_PROJECTION`) stops its Run's context and history only where
  that Run's own record pinned a Research output Artifact (or cannot be read;
  `legacyResearchRuns`); its other history is kept. A record pinned before the
  output's generation named its inputs (any read, a Run text closure included)
  never matches it, so it stops only where it pinned a Research output
  (`personReadsDb` "stops a record written before a Research output's
  generation named its inputs"). A linked Inquiry Thread
  (`tasks.inquiry_threads`, the Threads the reader may read in the Task's
  Project, paged by `after_thread_id` with `limit` 1–50, 50 by default, so a
  page too large for the model is offered again smaller) points to the Task
  and the Thread; the reverse, a Thread's linked Tasks (`inquiry.threads.tasks`,
  the Tasks the reader may read, paged by `after_task_id` with the same `limit`
  1–50, 50 by default, so the browser's page is unchanged), points to the
  Thread and each Task; one linked Task's result (`inquiry.threads.tasks.result`:
  its status and the linked Artifacts the reader may read, each by id and link
  role) points to the Thread, the Task and each Artifact. An Artifact there is
  given at summary level through its own formal gate (`ownGatedSummary`): it is
  in the ledger and the members' notice and its Source lineage is judged, but
  neither B11 nor the owner's Agent read log counts it, and its delivery is pinned
  to the reader's ACL and generation on the Artifact — judged again under the
  release's final lock and at every continuation, so a formal revocation stops a
  continued context and a later re-grant does not restore it (a fresh read does).
  A retained record holding a linked Artifact under the earlier bare summary-level
  root (judged by lineage alone) is never continued. The model's copy keeps
  each Artifact the release admits, judged one by one (`modelPage`): a withheld
  one is counted on the receipt for the card alone and leaves the Task's status and the other
  references in place. The model's copy never says whether more references
  follow: the browser's `artifacts_truncated` is not copied, so no reference
  after the page is judged, delivered or pinned for it. A Project's problem work list
  (`inquiry.workspace_threads`, the Threads the reader may read, each judgment
  only where they may read its content; `status`, `q`, `after_thread_id` and
  `limit` 1–50, 50 by default) points to the Project and each Thread. A
  Project's Decision Cases (`decisions.cases.list`, `status` filter) and one Case
  (`decisions.cases.get`) share `DecisionCaseService` with the browser — the
  Project read, each Case's `space_object` ACL, grants and level with oversight
  as the browser serves it, the B11 `list_read` / `detail_read` of full-level
  Cases, recorded once (a card's redisplay records nothing, `recordsReads`;
  a list card records each Case: its receipt names the Cases recorded, and a
  display serving a Case in full that no receipt names yet — one raised from
  summary to full since — records that Case alone and adds it, under the card's
  lock, so concurrent displays record it once, `recordsRowReads`; a receipt
  written before Cases were named records the Cases it serves in full at its
  first display, at most once more) — in `decisions/personReads.ts`. A list row points to the Project and the Case;
  a Case points to itself. The model is given what a Case's owner wrote (framing;
  a detail's Options, Criteria, scores and Commitments) only when the reader is
  served it in full and holds the Case in full through its own gate as the
  person alone (`spaceObjectsHeldInFull`), the Case pinned there (`ownGated`);
  otherwise — a summary-level Case, or one served in full only through
  oversight — the model's copy is the browser's summary-level Case, pinned
  through its own gate at summary level (`ownGatedSummary`), and a Case the
  reader holds only through oversight is withheld. A Case detail also points to
  each source Thread it names and the `derived_from` relation tying it, each at
  summary level through its own gate (`ownGatedSummary`), judged one by one
  (`modelPage`: a Thread the reader may not be given is left out and counted as
  withheld), and a released Case's Commitments name their delivery Task by id
  alone (`referenceOnly`). A member's notice of a Case detail is rooted in the
  Case alone (each source Thread is its `input`): a member who may read the Case
  is told of it, with a source Thread and its tie only as far as they may read
  them. A formal revocation of the Case or a source Thread,
  a re-grant after it, or the tie ended stops a continued context. A Decision
  Case carries no Source lineage of its own (no formal writer attaches one).
  Active membership and the Space's model egress setting govern release, as
  for other Space objects. Inquiry steps and closeouts also point to the Iteration
  their round closed into (`inquiry_iteration`) and a step to the object it
  produced (by its `target_ref_kind`); an Iteration to the Run that recorded
  it and to each object its own `input_refs_json` names. Those references
  are given only when the reader may read every one of them
  (`referenceReadableSql`, as a round closeout's); otherwise the list is
  empty and `input_refs_withheld` is true, for the browser and the
  Assistant alike (`listIterations`).

The browser personal Assistant can call managed search for Knowledge, Memory,
approved Project summaries and Source excerpts in its Personal Space when that
Space enables model egress. The Space's managed-run `retrieval_tool_mode`
governs other Agents' Runs and does not withhold the personal Assistant's
search (2026-12-06); the conversation's own knowledge-retrieval choice and the
Run retrieval policy still apply. Search uses the existing
Run retrieval policy and the current owner's access. Its search runs locally
under the active execution launch, with no external embedding or reranking
call: its tools offer only the `exact` and `lexical` modes (`lexical` by
default), run the one asked for, refuse any other rather than run it as
another, and record the mode run. The formal dispatcher checks this before any
policy is decided (`validateRetrievalToolInput` with the binding's
`personalAssistant`): a `mode` of another type or value is refused as
`system_action_invalid_input` naming the field (`{field: "mode", code:
"invalid_type" | "invalid_enum_value"}`, never the value) with no policy
decision record; other Agents keep their contract (any search mode they run,
a non-string `mode` read as none). This does not grant the
Run access to other Spaces: managed search stays in the Personal Space (other
Spaces' Notes are found by `notes_search` through `personal.account.read`;
open: cross-Space managed search for the personal Assistant). After a Web search returns results, the shared
Session continues on Web only. The WeChat adapter gives a neutral notice and
withholds personal replies from that Session, including already queued replies.
The reply check also refuses while the Session's retained model context lists any
source Space or is marked unattributed, so either marker alone keeps the reply on Web.

Browser and WeChat text share the account lock, persisted runtime binding,
and Run enqueue path. The browser path works independently of a WeChat
binding. WeChat handles Room routing and its own release confirmation and
egress policy. Standard Session routes and the attention projection exclude the
account Session. The pinned personal assistant in Conversations and the
floating panel present the same composer through the owner-only
`/me/assistant` API. Changing the open Web conversation has no effect on
WeChat routing. A runtime question ends its turn, and the owner answers as the next
message in the same Session. **Stop** uses the existing Run stop operation in
the Run's Personal Space. A turn that needs a review says so and points to
Conversations, whose own authorization checks apply. The assistant
dialog does not submit approval decisions.

Previously stored connector model preferences are read as a fallback until
a preference is saved to the Session. No schema or data migration is needed
for forward compatibility. A rollback to a version that reads only connector
preferences uses the old connector value. The preference saved in the Session
remains available when returning to this version.

### Additional Web assistant conversations

The **Chat with an agent** picker beside Personal assistant uses the authorized
My Agents directory and lists only rows with `can_direct_chat`. It opens the
existing direct chat in the Agent's Space with no Session, transcript or draft
from the current conversation. This does not add the Agent to the account
assistant's conversation.

In Conversations → Personal assistant, **New chat** creates an empty, project-free
Session. The selector restores the last choice on this browser after listing the
owner's active Sessions. The floating launcher always opens the original chat.
Switching keeps separate in-memory drafts, attachments and request ids. Text follow-ups wait on the server per conversation. A successful reply from the specified Run releases the next send, including a complete reply from a degraded Run. Stopping or failure leaves the text for review.
Reloading restores validated drafts from tab storage without scheduling sends. History and Run status live on
the server.

* GET `/api/v1/me/assistant/threads` lists additional conversations and the
  optional primary with their current placement and activity. POST creates
  a Web chat (empty JSON object or an explicit `source_id`, idempotency key,
  person-only operation receipt). See the [account commands](client-server-protocol.md#private-placement-and-reviewed-room-messages).
* GET `/api/v1/me/assistant` and POST `/api/v1/me/assistant/turns` take an optional
  session_id in the query and body respectively. Omission always addresses
  the primary. An inaccessible explicit id fails closed. Model preferences are
  account-wide. Account reads and model source gates remain in force.
* The deployed wechat_personal marker keeps all these Sessions outside direct
  chat and account history search. assistant_web_only additionally excludes a
  Session from primary resolution and WeChat delivery, including before the
  first primary turn. No connector binding moves.

### Personal organization and separate work

In Conversations → Personal assistant, **Change project** on a saved chat
selects a readable active Project. Choose another to move the entry or
**No project** to unlink. The heading still says **Only you**. In the Project
conversation switcher or All conversations, the private entry opens the same
personal chat. Other readers get neither the entry nor any private history.
Use the normal composer for follow-ups. **Start separate chat** opens a blank
Web conversation with a **From** link. An existing Run or waiting message
continues in the source. No message or execution is cloned.

### Questions from the PDF reader

The reader's panel asks the personal Assistant through a closed Run of its own
([Reader](../architecture/READER.md#questions-about-a-pdf)): the Assistant's Agent, runtime and model,
without its persona, memory, tools or conversation. The panel can choose another of the runtimes and
models that the Assistant's settings list; the choice holds for that panel. A Host that cannot mount a workspace
read-only is not offered. A person who never opened their Assistant has none to ask, and the panel says so. These Runs
appear in no history, attention or activity list, for their owner and for oversight alike: the content gate withholds them (`withheldPredicate` in
`ontology/entities.ts`).

### Private Note access

In My agents, open an Agent, Advanced settings, Tools & permissions. Choose
Off, Read only or Read and write. The folder selection limits access to
direct entries in one folder. Save access explicitly. After another tab saves
a change, reload before trying to save again.

Migration 0030 initializes unconfigured private standard Agents belonging to
the creator of their Personal Space. Creation applies the same default for
self-created Agents. Both exclude Project placement, Project access scope
and plugin roles. The owner alone sees the setting. Each save increments
the revision. A turn records the revision and each tool checks it again.
Removing and restoring access cannot restore an old turn's permission.
WeChat and unattended turns do not acquire these tools from the setting.

Off uses the normal direct workspace and supports restoring its archive
unless another private-data rule requires isolation. Read and write use a
Session workspace. The private participant also stays in its own Session.
A grant alone permits ordinary continuation there. Reading a Note or receiving
a related passage causes the next turn to start with a fresh model context.
Switching off cannot restore that Session through a direct workspace archive.
The direct chat panel hides shared restore on a Note-enabled chat and waits
for a Session before offering its reset.

### Participants and waiting messages in private Web chats

In the main conversation or an additional Web chat, type “把 Ada 拉进来”
or “Invite Ada to this conversation” and press Enter or Send. The composer
indicates when sending will update the roster. Pasted, dropped, quoted and
dictated instructions remain messages. A short removal such as “移除 Ada”
requires a current guest of that name. An invitation without a matching
personal Agent, such as “把昨天的会议纪要拉进来”, stays ordinary text.
Use the unique name of an
active standard Agent you own in your Personal Space, outside Projects. The
Agent needs one usable managed runtime (or one default among several) on the
conversation Host. Up to eight guests may participate. “Make Ada the chair”
routes ordinary messages to Ada. “Make Assistant the chair” restores the
personal Assistant. Once a guest has joined, the chair menu above the composer makes
the same change without touching the draft. Change chair before removing it with “Remove Ada from
this conversation”. Guests stay until explicitly removed. Changing the chair
keeps the Host. With no guests the Assistant follows account model changes and fallback.
The first invitation uses the Host selected by the current account model,
even if the last completed turn used a different Host.
WeChat always addresses the personal Assistant in the original primary Session.
Web chair and address routing never apply to the connector.

An opening address like `@Ada @Assistant Review this` schedules the person's
text once per named member in order (up to three). The longest exact
name wins. Unmatched prefixes such as `@types/node` stay in the message.
Addressing a member leaves the chair unchanged. The composer shows the
recipients before sending. Type the opening names yourself. Pasting a log,
attaching text or dictating the rest keeps those names, including after
draft recovery. Pasted and dictated names alone leave delivery with the
displayed chair. Deleting a Skill reference before a paste keeps the pasted
text as a message, even if it starts with a name or a removal instruction.
Editing, cancelling or removing a text attachment leaves the main draft's
typed addresses intact. After undo or redo in the main editor, check the
recipient preview. The editor clears the typed prefix when the browser
reports a history edit. Retype the opening address to direct the message.
The queue shows each recipient chosen at send time. Other mentions and Agent
output do not schedule work. Only text can go to guests or wait in the queue.
The owner sees replies together. Each invitation creates a fresh private
Session and conversation-scoped managed Host thread. The member receives
its own addressed turns, conversation history tools and any Note tools its
owner has enabled for that Agent. It works without the parent transcript, personal account
reader, WeChat routing or any other member's workspace. A removed member's
earlier messages stay readable by the owner. A later invitation starts fresh.

**Send after this reply** persists the text on the server. Closing the page
does not cancel it. Pending sends wait for the preceding turn to deliver a successful reply.
If that turn failed, stopped or changed, the owner can review the unsent text. Withdraw a pending request to
cancel its remaining deliveries. Later sends still wait for the last non-withdrawn predecessor. A failed release is visible and never silently
retargeted. Membership edits require an idle chat with no queued deliveries.
