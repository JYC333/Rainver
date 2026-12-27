# System Actions, Dispatcher, and Agent Tool Surfaces

The reviewed operation-core contract is recorded in
[ADR 0028](../decisions/0028-operation-execution-core.md). The current opt-in
implementation is described below; unmigrated paths keep their existing behavior.

## Purpose and source of truth

System actions are the typed inventory of application capabilities that may be
exposed through HTTP, ACP Agent tools, internal jobs, or server-only calls.
They do not replace policy actions: a system action describes what can be
invoked, while its `policy_action` identifies the mandatory enforcement gate.

The canonical definition list is `SYSTEM_ACTION_REGISTRY` in
`packages/protocol/src/systemActions.ts`. Server loading and semantic
validation live in `server/src/modules/systemActions/registry.ts`.
`POLICY_ACTION_REGISTRY` in `packages/protocol/src/policy.ts` remains the
canonical policy vocabulary.

Every system action declares:

- stable dotted id and version;
- visibility (`internal_only`, `agent_tool`, `public_api`, `external_mcp`, or
  `system_job`);
- allowed actor types;
- input/output Zod schemas;
- owning module and application-service boundary;
- policy action, side-effect class, idempotency requirement, proposal type,
  and whether advance approval grants may apply;
- Agent-tool surface (`generic`, `retrieval`, `delegation`, or `research`) and
  policy adapter (`declared_resource`, `retrieval`, or `agent_delegate`) when
  the action is Agent-callable.

There are currently no public `external_mcp` actions, and no MCP surface.
`external_mcp` stays in the enum because its trigger is real and recorded —
an external MCP client becoming a requirement, which is a different question
from how Rainver's own dispatched agents call back.

## Agent discovery, failures and recovery

The current Run catalogue from `SystemActionDispatcher.listGrantedDefinitions`
is the single entry check for both CLI operation branches and ACP dispatch.
This includes binding/profile/plugin enablement, not just the grant snapshot.
`list` and `describe` expose only that catalogue. Describe and call return the
same permission refusal for an unknown name and an unavailable registered name
(status 403 and `system_action_not_granted` on the Run tool channel); neither confirms
what another Run can use. A live grant revoked after discovery returns
`operation_not_granted` / 403 from Operation Core. Object visibility failures
remain uniform `operation_not_found` / 404.

Request validation uses the existing Zod input schema. Public diagnostics expose
at most twenty schema-owned top-level field names (or `$`) and Zod issue codes,
plus `rainver describe` guidance. They omit input values, unknown keys, custom
validator messages, expected bounds and union internals. Operation Core and the
legacy gateway share this projection; invalid output and unexpected route
exceptions never echo raw validation/exception text.

Work Skill and shared Room rules require the Agent to stop guessing after 404:
check only its current catalogue and authorized visible reads, never try
alternate names/ids, automatically replay writes or promise an unverified fix.
The CLI prints the same stop guidance on 404 and describe guidance on 422;
it makes one request and never retries a write. There is no global counter,
mutable per-Agent failure budget or new permission framework.

A Project Run can call `project.resource_grant.list` with `{}`. Both Agent transports and
the advertised schema default a missing `project_id` to that Run's Project. An explicit
target still undergoes the usual checks. On invalid input, the Agent gets guidance
to retry this read once with `{}`. Direct HTTP callers and
`source.gmail.application_updates.project_create` still supply the Project id.

## Dispatch boundary

Three layers, each owning exactly one concern:

- **`SystemActionGateway`** (`systemActions/gateway.ts`) is the actor-neutral
  core: registry lookup, actor and visibility checks, idempotency validation,
  input validation, policy enforcement, executor lookup, and output
  validation, in that order. Unknown actions, missing executors, unsupported
  actor/visibility combinations, missing idempotency keys, invalid schemas,
  and denied policy decisions fail closed. It knows nothing about Runs, grants,
  or transports.
- **`SystemActionDispatcher`** (`systemActions/systemActionDispatcher.ts`) is
  the Run-scoped layer Agent-facing entry points call. Given a `RunRecord` and
  a request, it reads the Run's persisted tool grants
(`permission_snapshot_json.tool_grants`, via `assembleRunInputEnvelope`),
builds the gateway's executor
  map (via `registerModuleSystemActionExecutors` / `executorRegistry.ts`, one
  registration function per owning module) and policy enforcer, and
  normalizes gateway results/errors into one structured tool-call shape.
  `dispatch()` and `listGrantedDefinitions()` are its call surface. Runtime delegation
  materialization (Path B, below) is the one deliberate exception: it runs
  after the Run has already terminated, when a run-scoped in-flight dispatch
  does not apply, so it does not call `SystemActionDispatcher` at
  all — it independently checks the same grant snapshot and shares the
  schema and audit-event shape, but its own code is the dispatch path for
  that one case.
HTTP routes continue to call their owning application services and
`PolicyGateway` enforcement points directly; they do not go through
`SystemActionDispatcher`. Server jobs may use internal/system-job actions.

Migrated operations share one lazy `OperationExecutor` for each server
configuration and installed plugin set. The [server assembly](../../server/src/composition/operationRegistrations.ts)
lists the domain contributions: the ids of each registration function, and the
call that builds them. A contribution is built when one of its operations is
first used, so a test or process runs only the registration functions it needs.
Add a new operation's id to its contribution, or a new contribution with it.
An id listed twice is refused at assembly; a list that differs from what the
function registers, or a registration against the rules, is refused when built.
The server builds all of them before it listens and does not start otherwise;
`operationRoutes.test.ts` does the same. The [Operation Core runtime](../../server/src/modules/systemActions/operations/runtime.ts)
resolves the bound executor for HTTP adapters, CLI, Agent dispatch and nested
plugin ports. Plugin host activation and shutdown invalidate the assembled
executor for that configuration. Database-backed plugin enablement and
authorization remain live on each call. Standalone consumers bind the same
ports through `composeServerRuntime(config)` before calling domain services.
The app shell and standalone worker entry bind them automatically.

ACP Agent Runs reach `SystemActionDispatcher` through the `rainver` command
(`packages/agent-cli`) and the Host's authenticated WebSocket. The command
lists, describes and calls server-defined actions. The Host binds the local
bridge to the launch and retains the Run bearer. The server checks the Host,
launch and token, then runs `runs/cliToolTransport.ts`'s
`CliAgentToolTransport`. An explicit idempotency key travels in the tool frame.

The file bridge on Linux and macOS and the named pipe on Windows are private
to one launch. The local and remote channels enforce size and concurrency
bounds. Connection loss cancels pending calls without replaying uncertain
writes. The shared ACP controller exposes only the file bridge directory
through negotiated `additionalDirectories`.

Reuse / Dependency Check. Reuse the Host WebSocket, Run identity repository,
idempotency receipts and `CliAgentToolTransport`. Node filesystem and IPC
APIs provide the launch-local bridge. The Host protocol adds typed tool
messages and uses the existing action registry and policy.

The identity is a `run_tool_identities` row: a bearer token stored only as a
digest, issued for one Run, matched against the Run id rather than trusted
from the token, expiring, and revoked when the Run stops. Durable rather than
in-process because the caller outlives the process — a remote Run's CLI keeps
working across a server restart. The route reloads the Run and rejects unless
it is `running`; the transport (`assertActive()`) repeats that check before
every `list`/`call`. Legacy calls build a dispatcher; opt-in operations use the
core through `runs/operationToolDispatch.ts` —
neither computes tool permissions itself; that intersection is computed by
`buildRunToolGrants` (`systemActions/runToolGrants.ts`) when the Run is
created, and the dispatcher only reads the persisted result. The CLI never receives database
credentials or an internal service token.

Run creation computes that intersection from the Run's declared
`capabilities_json`, its immutable AgentVersion
`tool_permissions_json.allowed_tools`, and the agent-tool-visible entries in
`SYSTEM_ACTION_REGISTRY`. The result is persisted once in
`runs.permission_snapshot_json.tool_grants`; an unknown, undeclared, or
unpermitted action is absent. This snapshot controls CLI tool exposure, while
the normal call-time PolicyGateway decision remains mandatory and authoritative.
`authorization.request` is the sole built-in companion to capability
intersection: a Run receives it only when that intersection exposes at least
one other Agent tool, so an Agent can reference a denial from a tool it could
actually call. Tool-free Runs remain tool-free. The action does not grant authority; it can only create
a bounded `authorization_requests` row.

**Delivery carries no runtime name.** A dispatched Run is given environment
variables and the files behind them — the command, reachable at `RAINVER_CLI`
(the daemon resolves its own copy and writes a launcher into the Run's
directory), the Rainver Work Skill
(`skills/workSkill.ts`, rendered from `systemActions/conversationPolicy.ts`
constants the conversational surfaces share),
and a pointer to the Skill in the prompt the runtime is sent. Every launch
with a prompt supplies its current pointer, including resumed sessions,
because vendor compaction can discard the previous instructions. A resumed
prompt carries a short reminder for tool discovery and, when the Run has the
grant, formal Room delegation through `agent.delegate`. The live action list
and call-time authorization still decide what is available. There is no
per-vendor branch anywhere in that path. Do not add a
generated MCP configuration file per vendor. A newly
registered ACP agent needs nothing added.

Side-effecting calls use the caller's `Idempotency-Key` header as the
canonical tool-call/idempotency key; a caller that sends none gets a fresh one
per request rather than a constant, so a second call of the same action in one
attempt is not swallowed by the event writer.

The server builds that frame in `runs/runWorkSurface.ts` and the remote-host
adapter sends it on the launch. The daemon writes the files into the Run's
own directory under its config root and removes them with the Run
(`packages/host-daemon/src/execution.ts`). Do not write them into the
workspace. On a paired machine that directory is the user's checkout.

`artifact.submit` is granted to a dispatched Task Run on either kind of Host.
It declares that a file the Run leaves behind is a Task's output. Every Host
daemon uploads the Run's output directory — the strict namespace binds it
read-write — and `hosts/repository.ts` gives those files the declared type
and Task link whatever the trust mode, which is what lets settlement match
`tasks.required_outputs_json`.

The `task.create.required_outputs` field therefore carries only concrete file
Artifact type labels. Replies, reports, inspections, and edits to an existing
workspace file use `definition_of_done` and `task.report`; putting those
natural-language outcomes in `required_outputs` creates an unsatisfiable file
gate for a conversation Run.

## Declarative policy resources and derived schemas

Most actions need no hand-written `if (definition.id === ...)` branch in
`SystemActionDispatcher`'s policy enforcer. A definition instead declares its
`policy_adapter` and, for the generic adapter, carries an optional
`policy_resource` (`SystemActionPolicyResource`,
`packages/protocol/src/systemActions.ts`):
`{resource_type?, resource_id_input_field?, resource_id_fallback: "run" |
"project_or_run", check_action_approval_grant}`. The generic adapter
(`enforceDeclaredResourcePolicy` / `resolveDeclaredResourceId`) reads
`resource_type` (or falls back to the action's own `owning_module`), reads
`resource_id` from the named input field when present or falls back per
`resource_id_fallback`, and consults `ActionApprovalGrantService` only when
`check_action_approval_grant` is true. This is the single place resource
resolution and grant-checking happen; adding an action with ordinary
resource-scoped policy is a data change to its definition, not a new code
branch.

Retrieval and `agent.delegate` are the declared custom adapters: they carry no
`policy_resource` and keep explicit adapter metadata, because their
enforcement genuinely differs (domain enablement; group budget and lineage)
rather than fitting the resource_type/resource_id/grant shape. An action
without either a `policy_resource` or a recognized custom adapter is denied.

Every registry-validated input schema is derived from one Zod authority, never
hand-maintained twice: `systemActionInputJsonSchema()`
(`packages/protocol/src/systemActions.ts`) converts a definition's
`input_schema` to Draft-7 JSON Schema (`zod-to-json-schema`, `$refStrategy:
"none"`, `$schema` stripped) for a generic tool/binding, and this is what
every ordinary generic action's model-visible schema comes from.
`agent.wait_for_results` follows the same authority rule: its registry and
dispatch schema is `AgentWaitForResultsInputSchema`, and
`agentWaitForResultsToolDefinition()` derives the model-facing JSON Schema
from it before adding descriptions and dynamic room context.

`agent.list_runs`, `agent.cancel_run` and `agent.message_run` likewise derive their schemas from
`AgentListRunsInputSchema` / `AgentCancelRunInputSchema` / `AgentMessageRunInputSchema`. They use the delegation
surface and the declared-resource adapter with the calling Run as policy resource;
the Room control executor additionally rechecks the caller and target's canonical
Run access/command standing, same instructing person and Room conversation before
using the canonical cancellation orchestrator or live-input path. They are included in new Room
scenario grants, never retroactively added to existing Run snapshots.

Dynamic tool presentation has two bounded exceptions:

- **Retrieval's eight actions** keep `objectInput` in the registry — a
  permissive placeholder, not the real authority — because the real schema is
  generated per binding at runtime from the binding's settings snapshot
  (`runs/managedRetrievalTools.ts`'s `retrievalToolInputSchema`), so it
  cannot be a static Zod at the definition at all.
- **`agent.delegate`** does have a real static registry Zod
  (`RuntimeDelegationOutputItemSchema`, shared with Path B's structured
  output validation), but its hand-written tool definition
  (`agentDelegateToolDefinition()`, same file) supplies the
  model-facing `target_agent_id` enum populated from that
  Run's live room roster — a per-request enrichment
  `systemActionInputJsonSchema()` cannot express from a static definition.
  `SystemActionGateway` still validates the actual call against the shared
  Zod at dispatch time; only the tool-definition JSON Schema shown to the
  model is hand-built.

## Agent tool exposure

`SystemActionDispatcher` resolves retrieval, delegation, and enabled generic
actions for an ACP Agent Run. The executing Host supplies the `rainver` CLI
transport; it does not run a second Server-side Agent loop. Exposure requires
all of:

1. registry visibility includes `agent_tool` and actor type includes `agent`;
2. the action is present in `runs.capabilities_json` **and** permitted by the
   run's allowance — normally the immutable AgentVersion
   `tool_permissions_json.allowed_tools`, or a scenario allowance where the
   capability belongs to the place the Run was opened in rather than to the
   Agent (see below);
3. a call-time PolicyGateway decision allows the registered policy action.

Conversation turns that contain a current-file attachment additionally receive
the read-only `input_resource.read` and `input_resource.search` grants. Their
executors revalidate that the server-issued resource belongs to the authorized
message, Run, Space, and session before returning bounded lines or literal
matches. The resource body is never copied into tool summaries, audit records,
or Host workspaces; a turn without an attached resource does not receive these
actions merely because the Agent requested them. A turn handed another Run's
`[Changes]` link (`rainver://artifacts/<id>`, `agentGroups/runChangeBlock.ts`)
receives the same pair: at dispatch through the same `has_input_resources`
input, and a parked Run resumed with such a link through
`grantRunChangeReadTools`, which adds only these two actions to its declared
capabilities and scenario allowance and recomputes its grants through
`buildRunToolGrants`. The executors then resolve the link only to a
`remote_diff` or `delegation_brief` Artifact of a Run in the reading Run's own
conversation that the instructing person can read through the Artifact read
gate (content ACL, Room Run grants, no admin oversight); the read is audited as
that person's. A `delegation_brief` is a delegated task too long to inline
(`agentGroups/delegationBrief.ts`); Room children already hold the two
resource actions.

### Scenario tool allowances

`buildRunToolGrants` intersects what a Run declares with what it is allowed,
and fails closed when the allowance is missing or malformed. That allowance
normally comes from the AgentVersion, which models a tool as a property of the
Agent. Some capabilities are properties of a *place* instead:
`modules/systemActions/scenarioToolAllowance.ts` declares them:
`CONVERSATION_TOOL_ALLOWANCE`, what an Agent may do because a person is
talking to it at all; `ROOM_CONVERSATION_TOOL_ALLOWANCE`, that plus the
Project write surface an Agent may use because it was spoken to in a Room or
in a direct chat opened in a Project (`conversationToolGrantInput` selects it
whenever the conversation has a Room or a Project);
`INPUT_RESOURCE_TOOL_ALLOWANCE`, added only for a turn whose persisted message
owns text resources; and `dispatchToolAllowance()`, what a Run Rainver
dispatched to work on a Task may call (the Task write surface including
`task.create_batch` and `task.delete`, the reads `inquiry.list_threads`,
`inquiry.read_problem` and `research.list_operations`, read-only
`retrieval.brief`/`retrieval.search`, and `artifact.submit`; one set for a
paired and a built-in Host, because host kind decides how the tool surface is
delivered, not what a Task Run may do — as for `conversationToolGrantInput`).
`PROJECT_APPLICATIONS_TOOL_ALLOWANCE` names the application management
package's Agent-eligible operations one by one (no `plugin.*` wildcard; a test
keeps it equal to the manifest's operations without `actors: ['user']`). It is
added to `conversationToolGrantInput` only when the conversation has a
`project_id` (direct chat, Room message, delegated child) and to every
`dispatchToolAllowance()`. Naming a tool there only makes it a candidate:
`buildRunToolGrants` still requires the package enabled for the instructing
person and `admitPluginDataTools` the personal-data consent (contacts), and
each call still needs the Project's `bound` binding, the Run's own Project and
the Agent's access Project (`assertPluginProjectTarget`). Routing ignores
declared plugin operation ids (`plugin.<package>.<entity>.<operation>`) as it
ignores core System Actions (`runtimeRequiredCapabilities`): they execute
through the dispatcher, not the runtime. Plugin operations exist only in the
registry the server configuration loads, so every entry builds its snapshot
with that configuration: the direct chat (`agents/chatOperations`), the Room
turn and the delegated child (`AgentGroupRunService` passes its config to
`PgRunRepository`) and Task dispatch (`PgTaskRepository` is constructed with the
server config by `task.run.create`, the Task routes and merge resolution). A
repository built without it silently drops every plugin operation from the
grants, which `server/test/applicationsAgentToolsDb.test.ts` guards through the
real entries.
`RunCreateInput.scenario_tool_allowance` supplies the
applicable one in place of the AgentVersion's for every conversation Run (via
`conversationToolGrantInput`) and every Task Run dispatched to a Workspace
Location, paired or built-in (`tasks/repository.ts`). A Task with no Location
gets no scenario allowance and declares no capabilities, so its Run is granted
no Rainver tool whatever the AgentVersion allows (no application tools either);
this default is kept, not widened. The conversation-summary turn carries
`HANDOFF_TOOL_ALLOWANCE` (`agentGroups/sessionHandoff.ts`). A
delegated child spawned inside a group carries the same conversation allowance
as its Room's turns — `createDelegatedChildRun` expands
`conversationToolGrantInput` for the group's Room and Project — behind the
root origin gate above; it declares no capabilities of its own.

The intersection is the allowance list: an action outside the list is denied,
and the Run must still declare it.
The Room allowance also carries the four id-discovery reads (`inquiry.list_threads`,
`task.list`, `proposal.list_pending`, `research.list_operations`; the dispatch
allowance carries all but `proposal.list_pending`), without
which the id-taking actions below could only be called with a composed id —
see "Where an Agent gets an id".

`CONVERSATION_TOOL_ALLOWANCE` also carries the conversation's own record:
`conversation.search` (words, optional time window; excerpts from messages
and Agent events, newest first) and `conversation.read` (whole messages by id
or window, bounded). By default both read the Run's conversation along its visible
message path (`sessions/conversationHistorySystemActionExecutors.ts`, policy
action `conversation.history.read`). The vendor session is the Agent's
working memory and Rainver keeps the record; a summary or a renewed session
points here for what it left out, instead of the transcript being replayed.
For the original records of a whole imported conversation, pass
`imported_session_id` from its visible reference or a history result.
`conversation.read` can page using the returned `next_after_record_id` as
`after_record_id`. The source must remain in the same Project and readable
at full access by the instructor and every current conversation reader.
Results are bounded and quoted as external transcript data.

`project.work_docs.capture` / `project.work_docs.read` (agent tools of every
conversation with a Project and every dispatched Task, `projectWorkDocs/agentTools.ts`): the current
Agent of an attended turn or Task Run records that turn's substantive changes as pending
work-document entries (audience decided from who reads both the conversation
and the Run through its own read gate, and what it holds — never from the Run's
visibility label; unattended roots are refused) and reads the Project's work
documents back, `00` first. `project.work_docs.edit` writes, merges, splits,
renames or retires the documents a person names in their own attended turn;
`.settle` records their answer about one unplaced record; `.confidential` marks
what they ask to keep out. All three refuse an unattended Run.
The documents' background also reaches each such Run
as a Runtime Context item without a call. See
[project-work-docs.md](../modules/project-work-docs.md).

Part of the allowance is proposal-gated (`project.propose_definition`,
`inquiry.promote_knowledge`); `inquiry.create_thread`,
`inquiry.record_conclusion`, `agent.delegate`, `research.start_acquisition`,
`research.cancel_acquisition`,
and `proposal.decide` (a person's decision on one of this conversation's own
proposals, carried by the Agent on the person's word in the person's own turn
— origin-gated, same-conversation only; see `modules/rooms.md`)
are the directly-executed exceptions — durable actions guarded
by idempotency rather than a human accept/reject step, because delegating a
specialist investigation, starting a tracked research acquisition, and
stopping one are all execution on an already-accepted Thread, not the
agent-drafted structure/content write ADR 0003 gates. Cancel is in the list so
a Room notification about running research always has a matching in-Room
action. Do not leave a report the user can only act on by leaving for the
web UI. A Room's roster
is fixed at creation and no product surface edits `tool_permissions_json` at
all, so binding Room conversation to Agent permissions means a Room built
around a differently configured Agent silently does nothing, with nowhere for
the user to see why. Non-Room agent groups keep the AgentVersion allowance
unchanged.

The allowance is also written to the Run's `capabilities_json`, because the
declaration side of the intersection has to be satisfied too. That field also carries retrieval-domain allowance:

- `explicitRetrievalToolDomainsFromRun` (`runs/managedRetrievalTools.ts`)
  treats a retrieval action id in `capabilities_json` as the *enablement
  switch* for that retrieval domain. `dispatchToolAllowance` includes
  `retrieval.brief` and `retrieval.search`. Those reads use
  `instructed_by_user_id`, the person who dispatched the Task. The Room
  conversation allowance does not include them: a Room reply is visible to
  every Room member, and the sender's private reads would otherwise surface
  in that shared reply.

Skill selection is separate: `PgRuntimeSkillProvider` delegates to the library's
`loadSelectedSkills`, using scoped bindings and canonical message selections.
Neither `runs.capability_id` stage tags nor `capabilities_json` select Skills.
Reading a package never grants a System Action.

The allowance and its resulting grants are persisted together in
`permission_snapshot_json`. Production execution binds queued Runs to their
effective Work Context before starting them; `bindRunToWorkContext` preserves
the snapshotted scenario allowance while recomputing the intersection, rather
than silently reverting a Room Run to the AgentVersion allowance.

The Inquiry proposal executors also preserve the Room Run's visibility. A
`selected_users` Run produces a `selected_users` Proposal and copies the
Run's active grants in the same transaction. Knowledge promotion keeps its
intermediate Candidate private to the instructing user; the reviewable
Proposal is the Room-visible shared result. This is the direct-executor
equivalent of Run materialization's derived-output clamp (B8A).

The proposal-shaped generic write tools are
`source.channel.propose_activation`, `project.source.propose_bind`,
`project.propose_definition`, `source.backfill.propose_start`,
`project.monitoring.propose`, `project.monitoring.propose_details`,
and `inquiry.promote_knowledge` (plus
`authorization.request`, which is not itself proposal-shaped).
`task.plan.propose` is a *conditional* proposal (`side_effects:
"conditional_proposal"`, `proposal_type: "plan_review"`, `gate_class:
"direction"`): a Plan inside its declared budget and risk is approved as
written, and one past them files a `plan_review` and waits — the Plan
repository reads that proposal type from the registry, so the two cannot
drift. They receive
the run's space, agent, instructed user, run, and Project scope. Project-only
actions reject an unscoped run; backfill proposal lookup also proves the plan
belongs to that Project. Agents do not receive direct activation, proposal-apply,
grant-management, credential, or deployment actions. They do receive the two
memory writes (`memory.remember`, `memory.revise`) — bounded rather than
withheld, on the terms ADR 0003 §2 sets and described below.

**Authorization follows cost, not authorship**
([ADR 0017](../decisions/0017-authorization-by-cost-not-authorship.md)). A
write waits for a person per instance when, and only when, it falls in one of
seven classes — self-modification, belief reach, real checkout, exposure,
money, credential or deployment, direction — and an action that registers as a
proposal names its class in the registry (`gate_class`, required by
`gatedProposalAction`; a protocol test asserts `side_effects === "proposal"`
and a non-null class imply each other). Nothing else is a proposal, because
"an Agent wrote it" is not a reason: under an Agent that advances work,
per-write approval degrades into a rubber stamp on exactly the writes that
matter. One decomposition a person asked for must not become a stack of
pending cards.

Every other Project-internal write is governed by two things instead. **The
trigger origin**, read as the Run's *effective* origin
(`systemActions/effectiveRunTrigger.ts`, the one lineage every origin gate —
memory, persona, credential spend, system actions, the update drain — reads):
the origin of the verified root, reached through parent hops (a delegated
child, a later Room recipient, a graph node) and cause hops (a `continuation`,
the turn the system starts to report a delegated result, a research outcome or
a discussion wave, records `cause_run_id`). A continuation inherits its cause's
origin only while inside the budget its cause's turn was given; one past it, or
with no verifiable cause, is recorded without a cause and is unattended, and a
chain that cannot be verified (a missing Run, a loop, a delegated child with no
parent) is `unverified` — never `manual`. A write from a person's own turn
(`manual`, stamped only by the server) executes, and a write from any other
effective origin — scheduled, automated, an unattended chain — is
`require_approval` (`ruleUnattendedProjectWrite`,
covering `task.create`, `task.status.set`, `task.delete`, `task.complete`,
`proposal.decide`, `inquiry.thread.create`, `inquiry.iteration.record`,
`inquiry.work.record`, `inquiry.round.close`, `research.acquisition.start`,
`research.result.adopt` and `memory.write`). And **bounds set before the work runs**: at
most five Threads opened per turn (`THREAD_FAN_OUT_PER_TURN`, counted from the
Project's own event stream so a resumed Run cannot spend the budget twice), at
most five Tasks per turn (`TASK_FAN_OUT_PER_TURN`, `tasks/turnFanOut.ts`),
counted from every Task the Run created — its `task.create` calls and the
follow-up Tasks applied for it after it succeeds — under one per-Run lock both
routes take, so concurrent writers cannot both see room for the last one;
follow-ups past the ceiling stay pending cards for the person. The one
exception is `task.create_batch`, for a list the person explicitly asked for:
it takes the same Project and per-Run locks, creates at most
`TASK_CREATE_BATCH_MAX_ITEMS` (100) Tasks per call, returns an existing
same-titled Task instead of a duplicate, and is not counted against the
five-Task ceiling. The last bound is a bounded acquisition corpus. Refusing a bound costs a turn, not a
decision — the sixth question is opened in the next one.

The counterpart is review-after: every such write is in the Project's updates
with a one-click undo, and attention carries only what a person must decide
(see `PROJECT_WORK.md`). `task.report`, `task.handoff` and
`task.request_review` are ungated at any origin because they are append-only
or self-limiting — a report only records, a handoff can only give work away, a
review request can only stop work. `handoff.write` is ungated for the same
reason and granted to one kind of Run only — the summary turn a person asks
of a Conversation × Agent (`modules/hosts.md`, "Conversation summary and
restart"): it writes one Artifact on the Agent's own thread and nothing else.

**Inquiry writes.** `inquiry.create_thread` and `inquiry.record_conclusion`
are direct writes. Still gated, each
naming its class: `inquiry.promote_knowledge` (exposure — it leaves the
Project for Space-level Knowledge), `project.propose_definition` (direction),
`project.monitoring.propose_details` (direction),
`source.channel.propose_activation` / `project.source.propose_bind` /
`source.backfill.propose_start` / `project.monitoring.propose` (money).

`task.create` is a core-owned command shared by the Run tool and the person's
`POST /tasks`. For an Agent it takes its Project from the stored Run (a
different input Project is a hidden 404), re-checks the instructing person's
Project writer authority under the aggregate lock, refuses person-only fields
and keeps the five-per-turn ceiling under the turn fan-out lock. `task.report`,
`task.handoff`, `task.set_status`, `task.complete` and `task.request_review`
resolve their Task through the content read predicate for the instructing user *and* the
Run's own Project: an Agent's reach is that person's and never wider, and a
Room is one Project's conversation (ADR 0018, 0019), so a Task from a sibling
Project the person can read answers as not found — with the ids this Project
actually has, the same reply an invented id gets. See
[`PROJECT_WORK.md`](PROJECT_WORK.md) §8.

`inquiry.create_thread` and `inquiry.record_conclusion` let a Room-dispatched
agent open an Inquiry Thread and record its conclusion directly, bounded and
origin-gated; `inquiry.promote_knowledge` stays a reviewable Proposal the user
accepts inline in the Room, because promoting leaves the Project for
Space-level Knowledge. Both direct writes run under the instructing person's
Project writer identity, checked under the Project lock by the domain command
itself — `InquiryThreadService.createThread` and
`InquiryIterationService.recordIteration`, the same commands a person's own
edit uses, with `trigger_kind: "agent_conclusion"` marking who wrote it. The
Thread create is additionally bounded and deduped: at most
`THREAD_FAN_OUT_PER_TURN` per turn, counted under that same lock, and a
retried tool call reuses its Thread through
`producer_idempotency_key`, the sha256 of `<run id>:<tool call id>` — hashed
because the column is bounded at 128 characters and a composed id is not.
`memory.remember` and `memory.revise` are granted in *any* conversation with
a person, Room or not: the allowance splits into the Room's Project write
surface and `CONVERSATION_TOOL_ALLOWANCE`, which every group-dispatched Run
gets. Remembering what someone told you is a capability of talking with them —
what it writes is private and touches no Project — so none of the reasoning
that binds the Project writes to a Room applies. That reasoning survives the
`agent` scope those two tools also write
([ADR 0003](../decisions/0003-memory-proposal-flow.md) §4): an agent-scope
entry is not private to the *speaker* but to the Agent and its owner, and it
still touches no Project and still crosses no audience that could not already
see it. A note's audience is its origin-Room filter, and a persona's gate is §5. They are also the one action family
registered for a Run with **no** instructing person, because §5 lets an
unattended Run revise a persona; everything else the family can do refuses
there with a reason rather than being invisible. They are the same shape applied to
memory
([ADR 0003](../decisions/0003-memory-proposal-flow.md)). A write that stays `private`,
`normal`-sensitivity and about the person in the turn applies through
`PgMemoryApplyRepository.applyDirect` as a new version with
`created_by = agent:<id>`, `approved_by = null` and the run, session and
rationale in its provenance; one that would change reach — a wider
visibility, a higher sensitivity, or replacing what a person or another Agent
wrote — is turned into a `memory_create`/`memory_update` proposal by the
executor rather than returned as an error.

`memory_type` also decides *whose* memory a write is: `note`, `decision` and
`lesson` are the Agent's own and carry the Room they were learned in;
`persona` is the one entry per Agent delivered everywhere, and its gate is the
Run's trigger rather than its reach — the owner's own turn proposes it, anyone
else's turn leaves a proposal only the owner may decide (by identity and not
by role: `memoryProposalDecider` (`memory/memoryProposalDecider.ts`) derives
the decider from what the canonical applier will write — the stored entry a
revision or archive names, or the scope and Agent a create's applier fields
name — never from a payload's scope claim, and an Agent nobody owns has nobody
to decide its persona; a revision can never move an entry into or out of an
Agent's scope), and an unattended
origin applies it. That last case is the one exemption from
`ORIGIN_GATED_PROJECT_WRITES`, resolved server-side by `memoryPolicyContext`
and scoped to a persona write on an `agent`-scope entry; every other memory
write stays origin-gated. Both actions refuse without a rationale, both allow
at most one persona write per Run — a create counts against it — and writing more than
`SERVER_MEMORY_DIRECT_WRITES_PER_SESSION` entries within one session — or
within one Run, where a conversation outside a Room has no session — is paused
with one `uncertain` attention item, counted under the person in the turn for a
user-scope write and under the **Agent's owner** for an agent-scope one. An Agent version with
`memory_policy_json.requires_proposal` writes only by proposal — the first
place that flag is enforced rather than merely displayed.

`inquiry.promote_knowledge` combines `KnowledgePromotionCandidateService
.createFromThread` and an immediate `decideCandidate({decision:"promote"})`
into one call so a conversational instruction produces one Proposal instead of
a Candidate stranded pending a second manual visit to Knowledge Review.
The manual review path is two steps: create a Candidate, then decide it.

`project.propose_definition` is the Room action for formal Project
initialization. Its Proposal records only what the proposer supplied (the goal
and any text fields it states), the active Brief it was drafted on
(`base_brief_version_id`) and, from an import, the decisions, citations and
constraint lines it adds (`added_*`); the base Brief's text is never copied
into the Proposal, its tool receipt (id and status only), its reads or its
review card, because its reader may have that Brief withheld. Accepting the
owner-review Proposal composes the next Brief server-side — omitted fields
inherited from the base version (`composeDefinitionBrief`; a base that no
longer exists refuses with 409) — and creates, reviews, publishes, and
activates that immutable version through `ProjectKernelService`. The base must
still be the Project's active Brief, read under the Project lock: a Brief
published after the draft refuses acceptance with 409, so an older base's
inherited fields never overwrite it. An agent's pending draft is reused (retry,
re-plan or the same wording) only when it was drafted on the current base;
otherwise it is superseded by one on the current Brief. A Proposal stored before
this shape carries its whole Brief and is applied as it is; because that Brief
may restate cited Sources (and an imported goal), its title is withheld by
Source lineage in lists, detail, run reads and Room review cards
(`legacyDefinitionRelease.ts`, `proposalDisplayWithheld`) while apply keeps its
existing checks. An Inquiry Thread is downstream work and is not used as
the Project-initialization marker.

These tools have concrete Zod input contracts and matching model-visible
JSON schemas. Missing connection, plan, or required connection-draft fields are
rejected before policy enforcement or executor dispatch.

Retrieval and delegation retain their domain-specific policy adapters behind
the gateway. An action without a canonical policy adapter is denied. Tool-call
failures are returned as structured tool results so one denied action does not
silently become an ungoverned execution path.

## Audit and idempotency

Managed action dispatch emits best-effort RunEvents `action_invoked` and
`action_completed`. Completion metadata includes the safe action summary and
PolicyDecisionRecord id; failures use `action_completed` with `ok=false` and a
safe error code. RunEvent persistence failure does not roll back or block an
action. The fail-closed audit boundary is PolicyGateway decision-record
persistence according to the policy action's `record_failure_mode`.

Path B runtime delegation materialization follows the same audit contract. An
admitted spawn emits the invocation/completion pair; a post-terminal grant
refusal emits a completed `delegation_not_granted` denial event because there
is no live tool-response channel. These events remain best-effort and never
turn a missing audit row into permission to spawn.

Side-effecting definitions require an idempotency key. Managed calls use the
canonical tool-call id. Proposal-producing services additionally persist
`created_by_run_id` plus `action_idempotency_key`, so replay returns the same
proposal rather than duplicating a draft or mutation.

## Proposal and approval-grant boundary

Agent-initiated durable source changes always create a normal proposal first.
`ProposalApplyService` is the only apply boundary and reruns `proposal.apply`
policy and domain authorization in the apply transaction.

`action_approval_grants` are human-created, revocable advance approvals scoped
to space, agent, action, and optional Project/resource, with expiry and optional
use limit. A matching grant may cause the just-created agent proposal to be
accepted immediately through the same apply service; it records the grant as
the approval source and increments usage atomically. Expired, revoked,
exhausted, or scope/payload/type-mismatched grants leave the proposal pending.

Only registry actions marked `grantable` can use this path. Grant create/revoke
are user-only public actions and are not agent tools. Proposal apply, memory
writes, credentials, policy override, and deployment remain fresh-human-review
boundaries.

## Authorization requests after deny

A denied Agent tool result carries its sanitized
`policy_decision_record_id`. The Agent may call `authorization.request` with
that id and a bounded, secret-redacted reason. Request creation and the
executing Run's transition to `waiting_for_review` commit together. The server
proves that the decision is the built-in
`managed_system_action_grant_required` deny, belongs to the same Space,
active Run, and Agent, and names the exact registry action in its audited
metadata. Only registry actions marked `grantable` are requestable. A Space
owner's approval is fulfilled through a one-use, one-hour
`ActionApprovalGrant` scoped to that Agent, action, and Run.

Hard-invariant, Space-boundary, credential, unknown-action, non-grantable,
proposal-apply, deployment, and policy-override denials cannot create a
request. Approval never edits a PolicyDecisionRecord. A grantable action still
re-enters the normal SystemActionGateway and proposal-apply path; the grant
cannot override a hard-invariant decision, and its use is consumed atomically
only by the proposal apply transaction.

The decision and an `authorization_request_reconcile` job commit together.
While the execution lock remains held, the reconciler durably returns its
Job to `pending` with a bounded future `scheduled_at` and restores the claim's
attempt budget instead of burning attempts in the worker loop. After release,
approval requeues the same Run exactly once; rejection uses canonical Run
cancellation and its chat, materialization, Room, and AgentGroup finalizers.
The generic Run resume endpoint cannot resume an authorization-request pause.

A plugin data-consent denial (`plugin_data_consent_required`, Agent error
`operation_consent_required`; [ADR 0030](../decisions/0030-plugin-agent-data-access.md))
is also requestable. Its request has `request_kind = plugin_data` and approves
into a `plugin_data_grants` row instead of an ActionApprovalGrant (for a core
data tool such as `source.gmail.mail.read`, the owner's standing `project`
consent bound to the conversation's Project and the request's resource, ADR
0033; otherwise a Run or Space consent). A sensitive
request is decided only by the data owner (the instructing person); a Space
owner cannot decide it for them, and a core data tool's request is listed for
nobody else either, in any conversation. Approving it requeues the same Run,
which continues its turn. Personal requests stay with a Space owner. The
Run-request list reports `approver: data_owner | space_owner`. Person-only
`plugin_data_grant.create|revoke|revoke_run|list` and `agent_data_read.list`
manage consent and read the content-free attribution log.

Person-only `official_plugin.project_binding.list|bind|unbind` (policy actions
`official_plugin.project_binding.view` / `.manage`) bind a Project-level
operation package to one Project. Every operation of such a package resolves
its input `project_id` and passes the host Project gate in `authorize`, so
replay and proposal apply recheck it; a replayed `proposal.accept` receipt
rechecks it through the linked registration's `authorizeApprovedResult`, and is
refused (410) once retention has pruned that linked request (origin from the
durable `proposals.operation_request_linked` marker, not `result_type`); see
[Project binding](OFFICIAL_OPTIONAL_MODULES.md#project-binding).

## Current source and Project actions

The registry covers recipe planning/creation/dry-run/activation, the gated
`source.channel.propose_activation`, Project binding/proposal and monitoring
actions, ProjectOperation read/create/cancel, history-import preview/plan/
proposal/pause/resume, and internal approved backfill start. Agent-callable
collection-goal actions (`source.goal.read`, `source.goal.sources`,
`source.goal.inspect`, `source.goal.write_version`,
`source.goal.repair_candidate`, `source.goal.source_adjust`) are described in
[Source goals](SOURCE_GOALS.md); the bound material actions
(`source.material.submit`, `source.material.investigate`) under "Bound
material submission" below. Sources owns
connection and history-import execution state; Projects owns binding,
operation, and corpus state.

Room is not a second execution pipeline. A message creates a canonical
collaboration task and queued Runs. Tool calls remain registry- and
policy-gated. Each Room Run declares a `conversation_capture` Run Exchange
output as a closing backstop; its structured changes become pending proposals
through the same proposal creation policy path and never apply directly.

### Information Center commands

`information.topic_relation.create`, `information.topic_relation.revoke`,
`information.supply.create` and `information.supply.revoke` are core-owned,
human-only `httpAction` commands (policy `information.center.manage`, person
admission, `idempotency-key` required) on `POST /me/information-center/relations`,
`/relations/:relationId/revoke`, `/supplies` and `/supplies/:grantId/revoke`.
They stay human-only. The Web personal Assistant has three Agent actions of
its own: `information.center.read` (policy `information.center.read`, read,
each row released through `personalSourceRelease` with launch
re-authorization, session source records and agent-read audit),
`information.follow.propose` (policy `information.follow.propose`, owner-only
`information_follow` proposal bound to the person's own executor when drafted,
whose applier, serialized per person and Space, re-checks that executor and
begins, reuses or adjusts a Source Goal) and `information.topic_relation.manage` (policy
`information.relation.manage`, durable, `created_by='agent'`, daily budget).
Pause, resume and run stay `schedule.*`. See
[Information Center](../modules/information-center.md#assistant-tools).
`information.library.keep`, `.remove` (requires `confirm: true`; a merged
same-text result must be named whole), `.block` (with `scope_entry_ids`, the
whole merged result confirmed), `.unblock` and `.backfill` (reports `complete`)
are human-only person commands under the same policy
on `POST /me/information-library/keep`, `/remove`, `/entries/:entryId/block`,
`/entries/:entryId/unblock` and `/backfill`; they write only the person's own
library rows. See
[Information Center](../modules/information-center.md#information-library).
`information.recommendation.feedback`, `.shown`, `.preference.set` and
`.reset` (requires `confirm: true`) are human-only person commands on `POST
/me/information-center/recommendations/feedback`, `/shown`, `/preferences` and
`/reset`; they write only the person's own `information_recommendation_*` rows
in their Personal Space and reorder only their Recommended view. See
[Information Center](../modules/information-center.md#personal-recommendation-preferences-recommendation).
`information.alert.rule.create`, `.rule.update`, `.rule.cancel` and
`.settings.set` are human person commands on `POST
/me/information-center/alerts/rules`, `/alerts/rules/:ruleId`,
`/alerts/rules/:ruleId/cancel` and `/alerts/settings`; they write only the
person's own `information_alert_*` rows. The Web personal Assistant's
`information.alert.manage` (policy `information.alert.manage`, durable,
recorded as the agent with the run, daily budget 30) does the same through
the same store. See
[Information Center](../modules/information-center.md#alerts-alerts).

## Object-bound actions

`SystemActionDefinition.applies_to` names the ontology object types an action
operates on. Most of the registry is not object-bound — connection creation,
backfill start, `authorization.request` — so the field is optional and its
absence is meaningful rather than an omission (ADR 0012 decision 8).

The first three are Note actions: `note.promote_to_knowledge`,
`note.raise_as_question`, and `note.link_to_evidence`. A surface rendering an
object can ask `systemActionsForObjectType()` for full definitions.
Browser surfaces use `objectActionIdsForType()` for the ordered IDs from
the same protocol-owned bindings as `applies_to`. This lets the Note selection
bar load the menu without importing service execution and validation schemas.
A registry parity test covers every bound kind. Only the
wording stays in the client — the registry's `title` is descriptive prose for
audit and policy surfaces, not a toolbar label — and its label map is typed on
`NoteSystemActionId`, so registering a fourth Note action fails the web build
until it has one.

All three are **`public_api` only, `allowed_actor_types: ["user"]`**. ADR 0012
decision 8 deferred the binding half partly because registering object actions
would mean "widening the agent's callable surface" — that does not happen here,
because the agent tool gateway admits a definition only when it is `agent_tool`
visible *and* lists `agent` as an actor. Making any of them agent-callable is a
separate product decision; `server/test/noteObjectActions.test.ts` fails if one
silently becomes so.

Their side effects follow the governance each target already has:
`note.promote_to_knowledge` is `proposal` (promotion changes nothing about the
knowledge review gate), while the other two are `durable` direct writes —
Thread structure stays direct and a `note_link` is navigational with no graph
authority (B12A).

`note.link.create` allows ordinary human navigation links. The retained link,
unlink and atomic-jot URLs are formal adapters for the human-only core commands
`knowledge.note.link.create/delete` and `knowledge.note.jot`, whose admission
records the decision in the operation transaction. The canonical repository
still requires current Note/Project write authority, a writable source for
incoming links and readable typed endpoints in the same Space. This is not an
Agent tool grant or canonical graph write. `inquiry.thread.create` is enforced
through its own core/dispatcher entry points.

Standing Project Research adds one Source action,
`source.raise_as_question`. A `new_direction` comparison stores this action id
and its typed input on a non-executing advice card. The browser invokes the
ordinary `InquiryThreadService.createThread` path only after a user clicks;
the engine never creates a Thread itself. The input carries a producer
idempotency key, persisted under the Project on `inquiry_threads`, so browser
retries return the same Thread and a conflicting replay fails closed.

## Where an Agent gets an id (id-discovery reads)

A conversation's rendered history carries no ids — `productionAcquisition.ts`
renders `role:\ncontent`, and the Room's Project-state block lists titles.
An id-taking action therefore has exactly one legitimate source for that id: a
read that returned it in the same turn. Every such action is paired with one:

| Read | Returns | Feeds |
| --- | --- | --- |
| `inquiry.list_threads` | Paginated compact Thread summaries (default 25, max 100, `after_thread_id` / `next_cursor`); includes actual primary/round and current version tokens | `research.start_acquisition`, `inquiry.read_problem`, `inquiry.record_work`, `inquiry.close_round`, `inquiry.record_conclusion`, `inquiry.link_task`, `inquiry.list_tasks`, `inquiry.reference_task_result`, `inquiry.promote_knowledge` |
| `task.list` | `{task_id, title, status, priority, due_at, start_after, blocked_reason, reported_done}` (optional `status` filter; `reported_done` marks an open Task last reported finished) — the state a "what next?" recommendation is grounded in, not only ids | `task.report`, `task.handoff`, `task.set_status`, `task.complete`, `task.delete`, `task.request_review`, `task.plan.propose`, `inquiry.link_task` (existing Task) |
| `proposal.list_pending` | `{proposal_id, proposal_type, title}` for *this conversation* | `proposal.decide` |
| `research.list_operations` | `{operation_id, title, status}` (`include_terminal` opt-in) | `research.cancel_acquisition`, `research.read_result`, `research.adopt_result` |

All four are `none`-side-effect reads scoped to the Run's own Project (and, for
proposals, its own conversation filtered by `proposalReadSql` for the
instructing person — the same predicate `proposal.decide` resolves its id
with, so a proposal that person cannot read is neither listed, suggested in a
404, nor decided; an owner-only card, `OWNER_ONLY_PROPOSAL_TYPES`, is
excluded the same way, and the apply service refuses one carried by an Agent,
`assertOwnerCardDecision`), carry
low-risk allow policy actions (`inquiry.thread.list`, `task.list`,
`proposal.list`, `research.operation.list`), and read under the instructing
person's identity — so a helpful failure can never name an object that person
could not already see.

Three layers keep a composed id out of an action:

1. **The rule.** `IDENTIFIER_POLICY` heads the Room execution rules: an id is
   never remembered or derived; call the matching read and copy it verbatim,
   and if nothing matches, ask instead of sending a constructed id.
2. **The schema.** Every `*_id` input for an already-existing object carries a
   `.describe()` naming the read it comes from.
3. **The failure.** Core Agent actions return a fixed 404 for missing and hidden
   targets, with no echoed id or inline object list. The Agent must stop guessing
   and use the matching explicit authorized read. A revoked action grant returns
   403 and directs the Agent to its current action catalogue. The legacy
   conversation-only `proposal.decide` still uses its own authorized pending-list
   hint; it has not migrated to the core Agent result adapter, so its refusals
   (unknown id, expired, already decided, not applied) are HTTP 200 receipts with
   `ok: false` and `error_code: system_action_failed`, the reason in `error`.

The Room focus sentence carries `task_id:` alongside the title, so the Task a
person is looking at is addressable without a `task.list` round trip.

### Module reads shared across entries

`systemActions/moduleReads.ts` registers reads that more than one entry serves.
Each reader is one typed table entry that calls its owning module's
access-checked query. The registry adds no access rule and grants no tool. Run
admission stays with `SystemActionDispatcher` and the gateway, and delivery
stays with the caller. Two scopes exist, each with one call function:

| Scope | Runs as | Call | Readers | Audience |
| --- | --- | --- | --- | --- |
| `project` | The Run's instructing person inside the Run's Project | `readProject` | `task.list` (`tasks/agentTaskRead.ts`) | That Run's Agent, as the action's tool result |
| `account` | The signed-in person (browser) or the instructing owner of a live Web personal Assistant launch | `readAccount` | `projects`, `spaces`, `tasks`, `notifications`, `settings`, `reader_appearance`, `wechat_connector`, `catalog`, `notes_search` (each covered Space's own `notes.list`), `entry`, `materials` (browser only) | That person's browser; the launch only as `personal.account.read` releases it |

The `task.list` executor in `projectWorkSystemActionExecutors.ts` calls
`readProject`. Its result shape is unchanged, and the Task repository's read
predicate still decides which Tasks the instructing person sees. A person who
has lost Project access gets an empty list.

#### Person reads shared with the browser route

`systemActions/personReadEntry.ts` defines a person read: the browser route's
whole body (parsing, the owning module's query, refusals as `HttpError`) as
one `read(deps, identity, input)` function plus a `deps(db)` factory. The
owning module keeps the entry beside its routes (`calendar/personReads.ts`,
`sessions/personReads.ts`, `tasks/personReads.ts`, `projects/personReads.ts`)
and registers its route with `registerPersonReadRoute`, passing its own
identity resolver and dependency factory so existing test seams stay. The
route is annotated `config.personRead`. `systemActions/personReads.ts` keys
every entry by its catalog id (`PERSON_READ_CATALOG` in
`packages/protocol/src/notifications.ts`, which also names the route and is
the model's discovery list); a catalog id without an entry fails the
typecheck. The table is built on first use because route modules sit on
import cycles with the Run executors. `readPersonEntry` runs an entry as the
person in the requested Space after the same active-membership check the
browser session makes (403 "Not a member of this space"), returns the route's
JSON body, and turns a 4xx into `{status, detail}`.

`jobs.handlers` and Job-handler notice pointers read the sorted core types
from the same configured registration function used by the worker. This
member-visible catalog includes core types only. The worker also applies
the activated host's plugin contributions with their existing scope checks.

Account readers have two callers, both in `agents`: the Assistant conversation
read, which re-resolves selectors a `personal.account.read` call recorded,
and `POST /api/v1/me/assistant/reads`; the `personal.account.read` executor
also calls `readAccount` itself. It reads in the launch's own transaction
after its live launch checks and releases to the model only rows of a Space
the person is an active member of (Personal, Team or Household), each under
that Space's own model egress setting, judged live, with the pointers the entry declares (`PersonReadEntry.pointers`) (see
[agents.md](../modules/agents.md#account-personal-assistant) and B38A). A
Project Run holding that grant is still refused by the executor's Web
Assistant launch check. Account results are never sent through WeChat;
WeChat navigation keeps its own pointer and release flow.

A new account kind needs its request and result types in
`packages/protocol/src/notifications.ts` and one reader entry. A new shared
person read needs a catalog row, the module's entry (with `pointers` when a
row's content is not just its own `id`, and `pagedArrays` for nested pages,
with `pagedKeepsNewest` when a smaller page keeps their — or a list's — newest rows, and
`browserBody` when the body holds a field only its attribution needs, which
the browser route then leaves out of its public DTO)
and its route registered through `registerPersonReadRoute`; `server/test/personReadCoverage.test.ts`
then moves its inventory row to `assistant_read`. The browser card needs a
branch only when the result has a new shape. `server/test/moduleReadsDb.test.ts`
covers both audiences and `server/test/personReadsDb.suite.ts` compares every
catalog read with its route on real PostgreSQL.

Reuse / Dependency Check. Existing capability: the readers reuse
`listReadableProjects`, `listReadableSpaces`, `readPersonalTasks`,
`readPersonalNotifications`, the Assistant model and shortcut settings, the
cross-Space lookup pointers, `PgTaskRepository.listTasks`, and for person
reads the routes' own repositories and services. Model delivery reuses the
managed-search egress setting and lock, `recordAgentDataRead` and the
`personal_web_retrieval` Session gate. Run exposure reuses the System Action
gateway, grants and policy. Installed dependency: none needed. External
option: not applicable, this is domain access wiring. Chosen approach: extend.
A static typed table replaced the per-kind `switch` and the route's own
branch, and person reads moved each route body into one shared function
instead of a second selector or an in-process HTTP call.

Action failures persist their reason: the dispatcher's `onFailed` writes
`error_message` onto the `action_completed` Run event (alongside
`error_code`), and `loadProjectChatActionPreviews` shows the message on the
failed card in preference to the code.

## `research.start_acquisition`

The Room's other research-execution tool alongside `agent.delegate`: given an
accepted Inquiry Thread, it atomically binds a Workflow/Operation/originating
Step and enqueues `research_pipeline_start`. The accepted-Thread Frame context
feeds query evaluation and existing Source materialization/admission; FINER is
optional rather than an automatically imposed prerequisite. Previously confirmed
scope constraints are retained. Intake continues the same call identity.

Requests coalesce by scoped logical request identity and fingerprint, not by
Thread/kind. Repeating a Job reuses its persisted outcome; an explicitly new
call respects the existing active-Workflow conflict. Preparation and admitted
execution retries retain the original Step/snapshot and expose failures. See
[Research calls](PROJECT_RESEARCH_CALLS.md) for exact attempts and recovery.

`research.read_result` reads a separately granted, permission-checked result
package after fixed-Run Source egress admission (`assertResearchResultRunEgress`:
every Source the Operation, its proven input origins and their persisted reports
rest on — a report-cited Source item or evidence row by its whole lineage, the
evidence's item, origin item, snapshot and copied Artifact each answering, the
same lineage every Artifact of a Research output carries). `research.adopt_result` explicitly assesses applicability in Inquiry
Verify with expected versions and idempotency; it cannot accept cognition or
complete a Task/problem. Both take their Operation id from
`research.list_operations` and enforce their own permissions.

**Bounded before it runs.** The acquisition passes
`max_items: SCREENING_AUTO_CONTINUE_CORPUS_LIMIT` (200). Do not run
`history_mode: "all_available"` with no cap. One Room turn would walk a
source's whole history and put every item through an LLM classification,
with no confirmation and nothing on screen.
The history walk is newest-first and the item budget is operation-wide, so the
cap buys the most recent 200 matches and stops; earlier history stays
reachable as a decision rather than a default. The `started` outcome carries
`screening_cap` and `matched_estimate`, so the Room is told what this pass
reads *before* it runs — the cap first, the match size second and labelled as
an upper bound. `matched_estimate` is the *largest* single provider's recorded
hit count, not the sum. Do not sum them. Providers overlap, and the sum
overstates the corpus.

**Scope is the caller's.** `max_items` and `since` are inputs on
`research.start_acquisition`, defaulting to the cap and to all available
history. "Only read the last year" and "500 is fine" are ordinary instructions
the Agent passes through, rather than a server constant nobody could reach —
`IDENTIFIER_POLICY` tells it to pass them when the user says how much, and
never to raise the cap on its own initiative.

**The rest is offered once, when it can be acted on.** A finished baseline
whose coverage does not reach the source's floor raises a pending
`research_history_extend` proposal (`researchHistoryExtendOffer.ts`), which
renders as an Accept/Reject card in the Room and as a Project attention row.
Accepting runs `startHistoricalBackfill` over the earlier range through the
applier — the same method the manual Extend-history path uses, so coverage
overlap, idempotency, and the Operation it produces are that method's
already. The offer is made at completion rather than at the start because
that is when there is a baseline to extend from; the start message already
says how much matched and how much this pass reads, so nothing about the size
waits for it. One standing offer per workflow. `startHistoricalBackfill`
refuses only coverage that already reaches the floor. An `all_available`
baseline can still have earlier history. `canExtendHistory` tests coverage,
not the history mode's name.

The same number bounds a daily incremental update, which answers differently:
it does not ask. `triggerIncremental` takes at most that many scanned items
into one update — backlog first — and leaves the remainder in the workflow's
`pending_incremental_source_item_ids`, which the next update drains, recording
`deferred_incremental_items` on the operation so a monitor falling behind is
visible. A cadence that runs daily drains its own backlog; a question nobody
is awake to answer would not.

The human `research.workflow.trigger` command keeps that input: optional
`source_item_ids` (at most 500, each an item of the Workflow's own monitored
connections that the person still reads in full, locked before the check) and
an optional business `idempotency_key`, which names one update and replays its
Operation. That key is separate from the transport Idempotency-Key of the
request; the deferred-backlog flush keeps its own system key.

The Thread's own statement is the authoritative question. Assessment
rewrites the question it plans queries from (translating or narrowing it).
`resolveResearchThreadScope` checks provenance: the strategy's research-context
version must belong to an assessment session for this Thread. Do not compare
the strategy's text with the Thread's: text equality rejects the pipeline's
own output and `research.start_acquisition` cannot start after one word
changes. A strategy built for a different Question is still a 409.

Queue admission binds every pipeline job to its Operation before it runs. A
run that stops before `startInitialIntake` marks that Operation `failed` with
the stage and reason, so a failure that produced no acquisition is visible
where the work is looked for rather than living only in `jobs.result_json`. Every domain failure
reports its own message; there is no catch-all remap of 409s.

Completion reports back through the `ConversationContinuationRegistry` event
side: `research_pipeline_outcome` (keyed by `<thread id>:<pipeline
job id>`, so each run reports its own outcome and a retry is never silently
answered with the previous attempt's message) covers
acquisition started, the question failing its FINER assessment (a first-class
outcome relayed to the user for question refinement, not an error), and a
stage failure; `research_workflow_terminal` (keyed by `<operation id>:<status>`)
covers the Operation's own later lifecycle. The Operation's Room origin is a
loose `origin_room_id`/`origin_session_id` pair written into
`project_operations.progress_json` at intake time (the established
non-FK-cross-domain-identifier pattern; `progress_json->>'workflow_id'`
already carries a unique index this way) — terminal paths that find it
notify the Room, paths that do not (every non-Room-originated research flow)
stay silent.

All three `research_workflow_terminal` variants are wired, through the single
`ProjectResearchOrchestrator.notifyRoomOfOperationStatus`: `failed` from
`failOperation`, `completed` from the idea-review advance, and
`waiting_review` from the one surviving screening pause. The status is part of
the event key because one Operation can legitimately report twice — pause over
the screening budget, then finish — and a bare operation id would make
`findRoomEventContinuation` swallow the second as a duplicate.

## `research.cancel_acquisition`

The symmetric stop for the action above. Direct execution, not
proposal-gated, for the same reason as its counterpart plus one of its own: a
stop that waits on a review is not a stop while a Run keeps spending.

`ResearchOperationCancelService` writes the Operation's `cancelled` status —
`startResearchReconcilePass` reads that status under `FOR UPDATE`, so no
later pass can begin — and enqueues `research_operation_cancel` in one
transaction with it (callers hand the service a plain pool, so the service
opens the transaction itself; without it a failed enqueue would leave a dead
Operation whose Runs keep spending and no path that ever re-enqueues the
kill). The handler then stops the four kinds of live work an Operation owns,
from the jobs worker where the process registry lives: its Runs (found by the
`operation_id` every research Run stamps into its contract snapshot, scoped
by `project_id` for the index), its screening batch jobs, its source backfill
plans (the acquisition itself — the segment scheduler never consults the
Operation's status), and its pass Execution. It also waives the Operation's
still-pending checkpoints. Stopping waives them. A surviving pending gate
keeps the web UI advertising a review whose approval no-ops. Do not leave the
checkpoint as the stop lever. A Run
that answers `cancelling` (kill requested, process exit unconfirmed) defers
the job for a later retry rather than being counted as cancelled. Managed API
Runs register their AbortController in the same process-wide execution
registry as ACP execution callbacks, so Stop aborts the live provider request and
waits for the adapter to unwind instead of only changing the database row.
Cancelled Runs are reselected because terminal finalization and delegation
projection are idempotent; the job fails and retries until both complete.
Everything skips other work already terminal, so
a Run that produced its report between the stop and the job keeps its result.

The web route enforces and durably records `research.acquisition.cancel`
before calling the service; the managed SystemAction dispatcher applies the
same policy action on the Agent path. An optional caller reason is carried in
the cancellation job and becomes the Run's terminal cancellation reason.

## Research checkpoint policy

`researchCheckpointPolicy.ts` is the single authority for which checkpoints
stop a workflow. Checkpoints are informational by default. The row is the
durable record of what the machine concluded, and the workflow continues.
Do not make them blocking gates.

`manuscript_gate` blocks, because its output is external-facing and
nothing downstream can un-send it. `screening_gate` blocks conditionally, on
corpus size (`SCREENING_AUTO_CONTINUE_CORPUS_LIMIT`). That is where the user
sees how many items matched before a synthesis over all of them. Do not drop
the gate. Under the limit the operation continues unattended; over it the
operation pauses and tells the Room why. That is a report the user acts on,
not a question they answer on every ordinary run. `idea_review`, `integrity_gate`, and
`review_gate` are records only.

An automatic pass writes `status='waived'` with `user_decision` and
`decided_by_user_id` left NULL, so an audit can still tell whether anybody
looked. Auto-continue additionally waits for classification to drain: on the
incremental path the checkpoint opens before classification finishes and each
reconcile tick refreshes its snapshot in place. The pending gate is that
sync point. Do not waive early. That would both freeze the snapshot (only
pending rows refresh) and send a partly-classified corpus to synthesis. A
human approving the still-pending gate from the web UI remains the manual
override for a classification that will never finish.

A classification that will never finish fails the Operation outright —
`failed` is the only status whose advertised remedies (retry, cancel) both
actually work. Two detections, because there are two shapes: a batch that
exhausted its retries is visible in `failed_batches`, but the incremental
path enqueues no recovery batches at all, so items left unclassified at the
current research-question version show every counter at zero. The second is
caught by watching whether the classified count moves
(`screening_stall_watch`, since `screening_progress.updated_at` is recomputed
each tick and cannot say): same count, nothing in flight, past the stall
window, is stuck rather than slow.

Room reporting rides `research_workflow_terminal` once per episode: `failed`
from `failOperation` (keyed with the pass generation, so a retried failure is
a new event), `completed` from every terminal-success path — the idea-review
advance and the three empty-result completions — and `waiting_review` only on
the tick that pauses over the screening budget. Approving a paused screening
checkpoint happens on the web UI's Operations surface; the Room's matching
action is cancel.

## Invariants

- Registry absence, policy-adapter absence, or unknown action means deny.
- An `applies_to` entry must name a registered ontology entity.
- Visibility metadata is an exposure ceiling, never authorization by itself.
- Agents create proposals; they do not apply them directly.
- A grant never changes the proposal payload or bypasses apply-time checks.
- Credentials are resolved by their owning service and never accepted as tool
  payload secrets.
- `external_mcp` remains empty until separately designed.
- RunEvent/action audit metadata contains no prompts, credentials, raw source
  content, stdout, or stderr.
- A new Agent entry point is a thin adapter over `SystemActionDispatcher`
  (`.agent/BOUNDARIES.md` B66): it may translate transport shapes and choose
  which actions to expose, but must not itself decide grants, evaluate
  policy, or mutate a domain table.
- Deterministic system projections stay outside this path. The shared
  Run-terminal → Task-status projector
  (`.agent/architecture/DATA_AUTHORITY_MATRIX.md`) is automatic domain
  bookkeeping with a single owning projector, not an agent-authorized action;
  it must not be reimplemented as, or routed through, a system action.

### Project manual information monitoring

The conversation surface registers `project.monitoring.read` and two typed
proposal actions: `project.monitoring.propose` for owner-required execution scope,
and `project.monitoring.propose_details` for low-risk/reviewer changes within the
approved scope. The server computes the diff and appliers revalidate Project
writer authority; both proposal actions are non-grantable and do not auto-accept.
`project.monitoring.configure` uses the Project policy resource and fail-closed
audit; Sources activation/bind/history retain their separate owner gates. These
actions do not start jobs or schedules; explicit authenticated human Run is the
P1 execution entry. See [Projects](PROJECTS.md#bounded-manual-information-monitoring-p1).

The P1 monitoring read executor calls `ProjectMonitoringService.agentStatus`, a
content-free projection, rather than returning the HTTP reader DTO. Titles,
abstract summaries, relevance reasons, Source names/queries and config text are
not model tool output. Read permission alone never substitutes for the canonical
Source prompt-egress gate; any later content-bearing action must enforce it.

Room standing guidance (`RESEARCH_EXECUTION_POLICY` → `roomExecutionRules`)
distinguishes routine monitoring from on-demand deep research. Monitoring needs
no FINER, refinement, Inquiry Thread, Research Workflow, synthesis, critique,
revision, ideas or experiments. This guidance grants no permission: configuration
and Sources owner proposals still require their real decision gates. The original
instruction to execute an explicitly requested search on an accepted question
remains in force. Monitoring uses human Run now or a confirmed P2 daily schedule;
visiting the new Research choice page starts neither. See the
[Research retention boundaries](PROJECTS.md#deep-research-compatibility-and-retirement).

### Bound material submission

Sources collection and saved-material processing Runs grant only `source.material.submit`;
a saved-material investigation Run additionally receives
`source.material.investigate` (search/read retained Source materials and check
the report draft before submitting). The
strict registry schema describes Agent-provided (not independently verified)
links, observation times and explicit failure/coverage. The Sources executor
rechecks the canonical collection/Run/Space/owner/Profile/version/deadline and
checks current Source retention before storing an attributed reading-content or
link-only submission for the existing settlement/materializer.
For explicitly registered invalid-input executors, the gateway checks registry,
actor/visibility/idempotency, policy and executor availability before invoking
bounded domain correction. Other actions keep their existing invalid-input path.
Malformed collection input consumes the same Run's finite correction allowance and
returns field paths; it does not create another Run. Final chat and native tool
names cannot substitute for this action. See
[Source goals](SOURCE_GOALS.md#selected-agent-assisted-search).

See [Source material processing](SOURCE_MATERIAL_PROCESSING.md) for the common
processing-ID contract, goal/item binding and Source-wide retention proposal.


`inquiry.read_problem` is a separately granted, full-content read under
`inquiry.problem.read`; its Step and close-out histories each have a bounded
page and an independent cursor. `inquiry.list_threads` returns compact summary
pages rather than full histories; callers must follow `next_cursor` when
necessary. Current work is selected explicitly through the problem command and its
expected version/revision; there is no legacy Advice adoption action.

Inquiry problem work is registered through `inquiry.record_work` and
`inquiry.close_round` (policy actions `inquiry.work.record` and
`inquiry.round.close`), with explicit Run grants, the ordinary manual-origin
gate, full Thread access and Updates/compensation. These actions share the
[Inquiry problem engine](INQUIRY_PROBLEM_ENGINE.md) commands with HTTP; they
never start Research or change Task status. Existing `inquiry.record_conclusion`
requires the new method, versions/key and explicit round intent.

### Problem–Task links and retired Task stages

`inquiry.link_task` creates/links atomically; `inquiry.list_tasks` returns bounded
linked Task summaries with actual Board status; `inquiry.reference_task_result`
records explicit result-collection work with expected problem versions. All
require their own explicit Run grants and fresh ids from the matching read.
The two writes take no model idempotency key; the dispatcher call id and Run
attempt form the receipt. They reuse `inquiry.work.record`, so unattended
origins still require approval. Task/Thread full access and matching Project are checked again in
the domain command. See [Inquiry](INQUIRY_PROBLEM_ENGINE.md).

The Task stage route/special dispatcher and Loop DTOs are removed (ADR 0027 decision 5).
Old calls use unknown-route/ungranted-tool refusal; no Board mapping occurs.
Imported history uses canonical Task permissions and paged history.

### task.delete

`task.delete` is available through the ordinary Agent CLI/action registry for
Project conversations and Task work. Input is the exact `task_id` from
`task.list` plus a nonempty `reason`. It shares the HTTP Task deletion service,
soft-deletes once, and refuses unfinished execution. Run/actor provenance and
Task/Project permissions remain server-owned; unattended origin requires
approval. Only an explicit request to remove work warrants this action.


### Agent Board tools

`board.read` is the bounded, content-filtered column/configuration read for the
Run's Project. `board.configure` is the single atomic write for column creation,
renaming, deletion, ordering, WIP limits and lifecycle remapping, with a reason
and expected revision. `task.move_to_column` selects an exact custom column;
Task creation optionally accepts `board_column` read selection. These tools
reuse `configureProjectBoard`, Project→Task lock ordering and the normal Task
mutation service; they do not call an unguarded HTTP adapter or introduce a
second writer. `board.configure` and `task.column.move` are structural writes
with the same origin gate as `task.status.set`. See [Task board model](TASK_BOARD_MODEL.md#agent-board-operations).

## Operation executor integration (ADR 0028)

Command admission now holds Run/Agent authorization rows through commit, in
addition to current membership and owning resource locks. Frozen approval mapping
mode/gate/Run-liveness requirements and requester namespace are rechecked before
canonical application; a metadata change cannot silently reinterpret a pending
request. The transaction port refuses ABORT as well as COMMIT/ROLLBACK.

Locked actor admission reuses `lockActivePerson` to hold users before Space
memberships with separate `FOR SHARE` statements. A joined lock cannot promise
that order against invitation acceptance's user lock and membership upsert.
Missing/inactive authority remains hidden as 404; SQL failures propagate.
Nonlocking preflight/query checks, Agent/Run/grant checks and replay stay intact.
This local lock order does not move actor admission ahead of a registration's
Project/Source authorization closure (see DATABASE_AND_TRANSACTIONS).
Admission (`OperationExecutor.admit`) also refuses, before any operation of
an Agent's Run, a plugin's companion Agent whose plugin is no longer set up for
that Run's Project and Room (`plugins/agentRoleAdmission.ts`, see
[OFFICIAL_OPTIONAL_MODULES](OFFICIAL_OPTIONAL_MODULES.md)); it is an unlocked
read, and is imported statically so it adds no module load inside a call. A
command repeats it inside its transaction, before the core pins the person and
the Run (where `lockBeforeActor` runs): the Run's Project `FOR UPDATE`, the
Room execution boundary, the plugin scope and binding `FOR SHARE`, then the
decision (`assertPluginRoleAgentAdmittedLocked`), so an unbind, disable or Room
withdrawal that committed after `admit` refuses the command and a later one
waits for it. A result that passes a `releaseGate` (fresh query or command
result and receipt replay alike) is decided once more in the release
transaction, before the gate: the Run's Project `FOR SHARE` (the strength every
release gate takes it at next), the Room boundary, the plugin locks, then the
decision (`assertPluginRoleAgentAdmittedLocked(…, 'release')`). A query's own
transaction is read-only and cannot lock, so a Room removal or conversation
audience freeze committed after the query ran is seen here: the result is
withheld with the admission's 409 refusal, and a Room write that leaves the
Agent authorized is waited for and then released. Any other release-gate
failure withholds the result as `operation_audit_unavailable` (503), except a
gate's deliberate `OperationReleaseRefusal` (`operations/errors.ts`): its
transaction rolls back like any failure, and the executor answers with the
wrapped fixed domain refusal instead (the delegated Gmail read names an
authorization that changed after its last send this way). The same decision is asked first by
`SystemActionDispatcher.dispatch` for every tool call, gateway actions
included, which refuses with the admission's `error_code`.

Stage-1 contracts were reviewed and committed. The stage-2 source now composes
`systemActions/operations/` as an opt-in execution path over the same protocol
registry. `execution: {kind, tx: "core_owned"}` is required; legacy visibility
metadata alone grants no new entry. `system.actions.list` is the first enabled
user query, returning only the enabled public-operation catalog through
`GET /api/v1/queries/system.actions.list`. Generic commands use
`POST /api/v1/actions/:opId`; stage 3 now enables the cancellation pilot below.
Both entries preserve session/Space authentication and gateway CSRF checks.
Generic queries are private/no-store. The Web API exposes typed `queryOperation`
and `callOperation` helpers derived from the shared schema table.

The executor joins a host-branded transaction port, revalidates live membership
and applicable Run grants, enforces PolicyGateway with a transaction-aware audit
writer, validates domain output and records command outcomes in
`operation_idempotency`. Key try-lock precedes linked Proposal/request and domain
locks. Commands require a key; stored outcomes reauthorize before replay.
Queries use PostgreSQL READ ONLY and a separate restricted access-audit port:
it only exposes canonical ContentAccessAuditService.recordReads with server-set
Space/viewer/Agent/Run, not an arbitrary writable client. Run adapters route only
explicitly migrated registrations to the core; all other dispatch families,
immutable grants, legacy outputs and material-submission invalid-attempt hooks
remain on their existing path. A try-lock conflict remains retryable HTTP409,
including the proposal UI/Agent decision adapter, never an approval rejection.

Canonical Proposal apply has optional host decision hooks for locking/rechecking
linked requests and completing the request outcome in its transaction. The
`operationProposalService` composes those hooks with the existing applier registry;
it creates no new Proposal type or decision API. Real-PG fixture integrations
cover pending replay, canonical acceptance/rejection, stale preconditions and
external supersession. There are **no production approval mappings** in the
composition. Their enablement still requires the full operation-specific effect
and status-writer inventory; an internal registration assertion alone is not
proof. Current status-writing owners found before enablement are:

| Owner | Migration obligation before its affected Proposal type is mapped |
|---|---|
| proposals/applyService.ts | acceptance, rejection, rollback and dependent Source supersession; shared multi-key lock/transition port |
| projects/projectDefinitionProposalService.ts | direct supersession of the prior pending definition |
| projects/monitoring/service.ts | replacement/supersession of monitoring proposals |
| memory/proposalRepository.ts | memory proposal payload updates (freeze integrity) |
| plans/repository.ts | plan review lifecycle transitions |
| runs/repository.ts | Run-associated Proposal lifecycle writes |
| importedSessions/extraction.ts | extraction-related Proposal payload updates (freeze integrity) |
| skills/proposalApplier.ts | Skill-related Proposal transitions |

These legacy writers are not silently rewritten. Enabling one of their mappings
before adapting all affected writers is disallowed. Replay/cleanup defensively
reconciles rejected/superseded/expired Proposals; accepted-without-atomic-result
fails closed and retains evidence. Ineligible compensation/required-postCommit
appliers cannot claim atomic execution. No production Source/Memory proposal operation or approval mapping has generic
reach in the current core. User-only action-grant commands are documented below.

The CLI supports `call <action> --idempotency-key <key> [input]`. A new call gets
a new key unless explicitly supplied; no write is automatically retried.
ToolRequest's correlation id remains fresh per transport attempt while a distinct
idempotency_key survives HTTP/file bridge/Host forwarding. The Host advertises
support in a bounded bridge capability file; explicit-key calls to an older Host
refuse before sending. This updates the shared CLI/Host library, not vendor
runtime configuration. Durable dedupe applies only to migrated commands; legacy
families retain their existing domain-specific semantics.

`operations/routeInventory.json` freezes exact mutating **core module and bundled official-plugin** method/path
pairs, distinguishing unmigrated business routes from existing auth/internal/
binary transport exemptions and the generic command adapter. `operationRoutes`
captures onRoute registrations from real modules and activated bundled plugins and fails on additions or drift;
an annotation or `/internal*` prefix cannot add an unlisted route.
The inventory records the current classification of each method and path.
The Project work document routes for releasing held documents and lifting
confidentiality marks are core adapters. Both check ownership before writing.
Exemptions retain their owning protocol authorization, audit and replay safety.
See [P5 closeout](OPERATION_CORE_ACCEPTANCE.md#p5-closeout) and
[P7 closeout](OPERATION_CORE_ACCEPTANCE.md#p7-closeout).
Plugin activation grants no exemption for bypasses.

The cancellation pilot and process-death/COMMIT-loss, worker recovery and local
historical-source cutover checks are implemented; executable evidence and limits
are in [Operation core acceptance](OPERATION_CORE_ACCEPTANCE.md). Source pause/
resume was not selected as a second pilot. Production approval mappings and the
eight legacy writer migrations remain disabled/deferred. No live schema change
or deployment has been performed.


Reuse / Dependency Check for stage-2 enforcement: existing transaction helpers,
PolicyGateway, ContentAccessAuditService, Proposal applier registry and Jobs are
reused. Node's built-in AsyncLocalStorage scopes canonical pool-getter refusal
to migrated business execution; no existing repository scoping mechanism was
found and no new dependency is added. The controlled query port and getter guard
prevent accidental independent transactions, not arbitrary trusted-code execution
or pre-retained raw-client misuse. Those remain ownership/review constraints.
The canonical applier's mapped execution also receives this branded query port;
unmapped appliers keep their original raw-client behavior. Named gate satisfaction
is an internal enforcement argument supplied only after canonical role/risk/owner
checks, never a request/payload field; all other require_approval/DENY checks still
run. A classified approved business failure rolls back its savepoint, stores the
failed request and marks the Proposal superseded with an operation_failure result.

Stage-2 review fixes: opt-in Agent calls share the existing RunEvent sink with
the dispatcher (`runs/actionEvents.ts`). Granted, schema-valid attempts emit
`action_invoked`; every result/replay/pending response or refusal emits
`action_completed`, including safe error code/message, policy id and call id.
Both paths resolve the canonical Agent Actor FK. The adapter repeats current
identity/grant/schema preflight for lifecycle evidence; core admission/replay
still rechecks authority. Completion evidence stays best effort and cannot turn
committed work into failure. Legacy invalid-input attempt recording remains on
the old dispatcher and is not available to strict core operations.

`OperationRegistration.classifyError` is an explicit domain allowlist for
recognized deterministic HttpError cases, returning an `OperationBusinessError`
with a safe registered code, fixed domain and 409/422 status. It never copies
exception prose or response bodies. The same classifier is used by command and
mapped applier savepoint failure handling. Unclassified HttpErrors stay generic
500 (403/404 remain hidden); infrastructure/output/audit errors are not cached.
The real-PG tests exercise note-service savepoints, two concurrent content queries
holding every slot of a two-connection data pool, independent approval denial
recovery, committed-audit deduplication and orphan pending retention. These are
fixture consumers; production approval mappings remain empty.


### Production cancellation pilot (Plan 1 overall dual review passed)

`projectResearch/researchCancelOperation.ts` registers `research.cancel_acquisition`
for users and Agents. The former REST URL and 200 receipt are adapters to the
same core used by generic POST and CLI. The old Agent executor is removed; the
existing ResearchOperationCancelService is the only status/Job writer. Project
write authority, exact Project/Operation binding, current Run grants and the
existing Research stop/Thread gates are rechecked, including before replay.
The generic envelope remains typed; Agent cancellation retains its flat legacy
receipt. Domain 403/404 are hidden by core, with the legacy REST writer preflight
retaining its existing status/error envelope. Only explicit cancellation conflict
and validation types translate to safe 409/422; unknown errors stay internal.
The legacy URL accepts an explicit retry header; omitted keys create new calls.
Core normalization fills the stable resolved project_id after verifying any
caller hint. REST and generic calls omitting project_id therefore fingerprint
identically. The Run Project is read live by the server; the CLI adapter neither
injects an overridable Project nor accepts a mismatched caller hint. There is no
automatic write retry. Status, cancellation Job, request and audit commit together;
process termination still belongs to the existing worker and stage-4 recovery.

The canonical RunEvent sink now always resolves `actors.id` using the shared
Agent resolver (pinned to the Agent id), including non-collection legacy calls.
Previously an absent Actor FK silently lost those events. Proposal previews
therefore deduplicate by actual proposal_id as well as call key, preserving one
private decision card rather than exposing a second completed card.
The Plan 1 historical inventory snapshot contained 631 entries: 598 legacy
business, 31 transport exemptions and two core adapters (generic POST and the
existing cancellation URL). The corrected baseline and subsequent grant-family
migration are recorded above and in Plan 5; the current inventory is 635 entries
(594 legacy business, 31 transport exemptions and ten core adapters).


REST compatibility exception: the legacy writer preflight keeps its 403 error
shape. PolicyGateway denial inside the shared core is intentionally hidden as
404 on both REST and generic entries (instead of the old REST 403 `{detail}`).
This is a stricter disclosure mapping, never an authorization fallback. The
Agent adapter returns one uniform missing/hidden-object 404 without target echoes
or inline discovery. Explicit list reads retain live Run Project and canonical
content gates; revoked Run action grants return 403.


Stage-4 fault and scope evidence is in [Operation core acceptance](OPERATION_CORE_ACCEPTANCE.md).
Cancellation targets are checked only within the actor Space: another Space's
existing UUID has exactly the same hidden 404 response as an absent UUID.
The canonical query never widens to inspect other Spaces. Production approval
mappings remain off; the eight legacy writer families are explicitly inventoried
in the acceptance guide, not claimed migrated by canonical fixture tests.


### Manifest plugin operations

PluginHost merges validated manifest registrations into the server loader and
per-config P1 runtime/policy catalog. Core literal ids and fixture order/count
remain unchanged; only plugin names use `PluginOperationId`. Dynamic consumers
(including advance-approval lookup) use the loader; the legacy Plan repository's
literal task.plan.propose lookup remains intentionally core-only. Plugins remain non-advance-grantable. Stage-2 declared proposal types now use
config-local schemas plus canonical ProposalApplyService/P1 atomic hooks; an
unmapped proposal action stays 503. No legacy production mapping is enabled. Built-in legacy finance
remains unchanged (Diary is an operation package since Plan 7); the manifest path currently has a real-PG integration fixture.

Run grant construction additionally requires enabled installed plugin scope and
matching runtime version, without extending the declared/allowed exact-id
intersection. Listing and every invocation/replay repeat live enablement; the
shared core still rechecks person/Run authority and immutable grants. Queries use
READ ONLY and separate audit capacity; eligible plugin content is caller-owned
only (cross-person B11 integration remains blocked). Sensitive manifest actions
are never exposed to Agents. Details and the executable fixture are in
[Official Optional Modules](OFFICIAL_OPTIONAL_MODULES.md#operation-manifest-platform).

Stage-2 runtime composition is config-local: config-less loaders expose core
only, and grant/authorization/apply callers pass their actual config. Offline
installed authority hashes, versions, dependency scopes and role flags fail
closed on drift. Background policy audit, fixed Job-intent host ports and
canonical proposal apply reuse P1 transactions; no new executor/approval engine.
Stage 2 passed dual review (`a2e623f3`); web/Project slot integration is implemented for stage-3 review.

Manifest views use the same action/query HTTP adapters, with explicit command
keys, manifest IO validation and no automatic write retry. Their minimal scoped
UI port is not a new actor or grant. Current UI/cross-layer evidence is in
[Operation platform acceptance](OFFICIAL_OPTIONAL_MODULES.md#operation-platform-acceptance).

## Human changes to task collaboration participants

`POST /api/v1/actions/room.collaboration.update_participants` is a user-only,
core-owned command. Supply `Idempotency-Key` and a strict body containing
`group_id` (the root task container), `expected_participant_agent_ids`,
`participant_agent_ids`, and `reason`. It requires the container's human manager
to remain an active Room user and Project writer. New participants must already
be active in both the group snapshot and Room roster. A stale expected set or
removing a member with unfinished delegated work returns 409. Invalid members
return 422; inaccessible groups are hidden. No Agent-tool exposure or
`user_confirmed` flag exists. Policy action `room.collaboration.manage` is audited
fail closed; the Room also records the old/new sets, reason and person.

Only the participant leaf changes. Task, coordinator, offsets, reminder
progress, charged turns, prior failures and delegation history retain their values. A replay
reauthorizes the person and does not append another notice. This endpoint does
not activate code in a running instance or itself authorize deployment.

There is no command to switch a collaboration's mode or remove a limit: a
collaboration has neither (the former `room.collaboration.set_mode` is gone,
not hidden). Pause, resume and stop use `agent_group.status.set`.
`GET /api/v1/queries/room.collaboration.get`
(`room_id`, `session_id`; policy `room.collaboration.read`) returns the
caller's own newest collaboration in that conversation (handoff and turn
counts, `next_reminder_at`, `active` and `stop_reason` from the server's admission
projection — no mode, limit or request field; Task title/status only when the caller can read that Task in the
container's active Project), or `invalid: true` when its stored JSON — `null`
included — cannot be read. Neither action has Agent-tool exposure. The Room notices
the participant command and admission post carry no Task title, status or content
(only the Task id as audit association), since every Room member reads them.

Reuse / Dependency Check: reuse the operation executor, session authentication,
Project access checks, container row lock, pinned membership tables and Room
system notices. This is application authority and accounting logic; an external
package would not replace it. No dependency or parallel budget mechanism added.

## Human action approval grant commands

`policy.action_grant.create/revoke` join the operation core alongside the
human collaboration participant command, metadata catalog and research
cancellation. Their authenticated public REST URLs are thin adapters to the
same registrations as generic POST. They require explicit keys, strict DTOs,
current Space owner authority and canonical operation envelopes; create returns
201 and revoke 200. Agent surfaces remain disabled and never grantable. See the
[policy guide](../modules/policy.md#action-approval-grant-commands) for inputs,
replay, locking, errors and the internal authorization-request writer boundary.
No production approval mapping is enabled. Registration alone is not migration:
[the bounded evidence](OPERATION_CORE_ACCEPTANCE.md#p5-action-grant-family)
covers the writer, transports, races, authority and rollback together.

## Human Project operation commands

`project.operation.create/cancel` are user-only core-owned commands. The formal
POST URLs `/projects/:projectId/operations` and
`/projects/:projectId/operations/:operationId/cancel` (under `/api/v1`) adapt to
the same registrations as generic POST, with explicit Idempotency-Key and strict
schemas/envelopes (201 create, 200 cancel). The URL owns target ids; body target
overrides and malformed/nonobject JSON return canonical 422. Browser helpers
use typed generic commands and never synthesize/retry keys.

Create accepts custom/source_setup/source_backfill draft labels and nullable
Run/Artifact references under current read and same-Space/Project scope gates.
Research creation and caller-provided progress/step status remain internal.
Labels and references do not grant execution authority. Intent/detail and step
count retain the shared 32 MiB HTTP whole-body bound, without new per-field
quotas. Both entries preserve the gateway cache-control and request-id headers. Cancel preserves the generic terminal 409 contract, including for
Research targets, while `research.cancel_acquisition` retains already_terminal
success. Research stop authorization and the atomic cancellation/Job writer are
shared, without a second policy gate or in-transaction process IO. Neither new
command is Agent-callable or approval-mapped. See
[Projects](PROJECTS.md#project-operations) for caller closure and
[acceptance](OPERATION_CORE_ACCEPTANCE.md#p5-project-operation-commands) for evidence.

## Project Board configure and exact Task column move

`board.configure` and `task.move_to_column` are core-owned user/Agent commands.
The existing PUT Board configuration URL and new POST Task move-to-column URL
are thin adapters to the generic/Run-tool registrations. Explicit keys, strict
schema/receipts, revision checks, live Project/full Task permissions and
canonical errors are shared. No old Agent executor or Project PATCH column_id
writer remains. Standalone Space Board placement uses the user-only
`task.place_in_space_board` core command; ordinary metadata edits remain an
unmigrated scope. The named Space command preserves atomic contract-plus-Board
saves through strict changes and the same Task writer. Raw PATCH placement is
retired for all Tasks. It adds no Agent surface and shares the existing
task.column.move policy with human Project movement.

Agent Run/Project, immutable grants, instructing identity, actual Agent actor
and unattended-origin policy remain authoritative. Configuration/relocation
join canonical domain/event/merge Job writers through the core transaction
port; no in-transaction external work or production approval mapping is added.
See [Task Board](TASK_BOARD_MODEL.md#core-project-board-configuration-and-exact-placement)
and [acceptance](OPERATION_CORE_ACCEPTANCE.md#p5-project-board-subfamily).


## Task lifecycle commands

The six core commands are task.set_status, task.delete, task.report,
task.complete, task.request_review and task.handoff. Existing human status and
delete authority is preserved through typed generic commands and formal
POST /api/v1/tasks/:id/status and DELETE /api/v1/tasks/:id adapters.
The other four remain Agent-only tools; registration does not add human
authority. All require explicit keys at the core entry. PATCH no longer accepts
status, including mixed edits, under the locked Task writer. Space-only human
status/delete remain available; standalone Board placement uses its dedicated
user-only core command.

Agent status delegates done/review to the existing ProjectWork writers; human
status uses the existing completion acknowledgement gate. Reports never close
Tasks. Review preserves the Agent claim while responsibility returns to a
person. Every Agent uses its actual principal, live Run/grants/on-behalf person,
Run Project and full Task access. Existing generated tool projections hide human
override fields and require Agent reasons. Unattended complete/status/delete
remain require_approval; absent production mapping returns nonretryable 503
with the existing safe Agent explanation. Report/handoff/review stay ungated by
origin. No production approval mapping is enabled.

Deletion refuses unfinished execution and active Plans. It records soft deletion,
work event, branch-delete/merge-withdrawal Job intents and receipt atomically.
The existing workers own Host requests and retries; no Host call occurs in core.
Internal settlement, undo and Task/Run writers retain their transaction ports.
See [Project Work lifecycle](PROJECT_WORK.md#core-task-lifecycle-boundary).


## Source history planning/control operations

`source.backfill.preview` is a core-owned metadata query. `create_plan`, `pause`
and `resume` under the same prefix are core-owned user-only commands. The four
existing Source POST URLs and the generic query/action gateway share strict
protocol schemas, current Source/Project authorization, policy admission and
one transaction-bound domain writer. Command transport keys are explicit and
separate from create's retained domain uniqueness key. Receipt replay rechecks
current authority; the typed browser create helper reloads full authorized
plan details. No Agent permission, start approval, provider IO or production
approval mapping is added. `source.backfill.propose_start` remains its existing
legacy gated/Agent-preauthorization capability. See [Sources](../modules/sources.md#history-import--backfill).


## Note selection to Inquiry Question

`note.raise_as_question` is a user-only core command under the existing
inquiry.thread.create policy, with strict input and a bounded Thread/Note receipt.
Its retained from-note URL and typed NoteEditor API share core admission,
current Project/Note/Thread authority and one canonical domain transaction.
Receipt replay never substitutes for current permission. Ordinary Thread
structure remains a human direct write; no Wiki approval or Agent surface is
added. Human Note linking is allowed under its separate access gates.


The same creation group also registers human-only `inquiry.thread.create`.
The existing POST Threads URL and typed Project workspace/dialog caller share
core policy/receipts and the canonical Thread writer. `inquiry.create_thread`
remains its independent Agent-only origin-gated tool; the new human command does
not confer Agent grants or bypass that path's approval conditions.


## Project Source consumption

project.source.bind/update/unbind/backfill are user-only core commands under
the existing project.source.bind policy. Retained formal URLs and Sources/
Projects typed browser facades share strict protocol contracts, explicit keys,
current Project and Source delivery authority and the canonical binding/routing
transaction. No Agent visibility, provider IO, approval mapping or Source
management permission is added. Proposal-first setup/bind and history execution
remain separate; these commands configure Project consumption and route already
retained material.


## Personal Source subscription decisions

source.channel.set_subscription and source.recommendation.decide are core-owned
user-only commands under source.subscription.manage. Formal URLs and typed
browser calls share strict own-row authority, explicit keys, policy audit and
one canonical transaction. State, delivery windows and deterministic interest
fact cleanup commit with the receipt. No new Source management, read/consent,
Agent or semantic-topic activation authority is created. Source withdrawal and
membership changes still gate replay; new recommendation decisions require a
pending recommendation even though a resolved original receipt can replay.


## Source recipe draft creation

`source.recipe.create` is a strict human-only draft command. Generic POST and
the retained POST `/sources/source-recipes` share explicit keys, canonical
creation placement, policy and a core-owned transaction. Context-free drafts
are private in the person's unique Personal Space; Project drafts require
current Project read/write and remain shared in that Project. Input Space and
owner fields are refused; visibility is always access-owned.

The existing Recipe/Channel writer creates the paused connection, channel,
draft version and scheduler intent together with the audit and receipt. No
fetch, dry-run, activation or approval is performed. Creator role, permitted
domains, credential scope, recipe origin and schedule validation remain
canonical; name conflicts and schedule/input failures have sanitized typed
responses. Cached content is withheld after current read authority is lost.
The browser uses the same typed command. Planning/dry-run/activation/bridge
retain their existing owners and are not enabled as generic commands here.


## Personal Gmail connection commands

`source.gmail.connection.disconnect` (POST `/api/v1/sources/gmail/connections/:connectionId/disconnect`)
and `source.gmail.connection.forget` (DELETE `/api/v1/sources/gmail/connections/:connectionId`)
are user-only, ungrantable core commands under `source.gmail.connection.manage`.
Authority is ownership of the row in the actor's Space; another person,
including a Space owner/admin, gets the hidden 404. Disconnect is local and
transactional (status, generation, credential deletion and the owner's OAuth
attempts commit with the audit and receipt). It sends nothing to
Google and enqueues no Job. Its receipt carries `remote_revocation:
"not_requested"` and `manual_revocation_url` (the person's Google Account
third-party access page). Both the REST adapter and
`POST /api/v1/actions/source.gmail.connection.disconnect` are plain entries to
that one operation. Both operations take the Gmail owner’s advisory mutex
(`lockGmailOwner`) in `authorize` before the connection row. A same-key replay of a disconnect is
admitted while the row exists; a fresh disconnect of a disconnected row is
`409`. Forget refuses an active row (`409`) and, once the row is gone, its
replay is the hidden 404. OAuth start/callback
are not operations (see [Sources](../modules/sources.md)). Connectors uses
account-scoped disconnect and forget with the same lifecycle writers and an
observed connection timestamp for safe retries.

No person reads mail through a Gmail route: there is no thread search,
selection or thread page. Mail is read only by the Agent-only consented read
queries (`source.gmail.mail.read`, `source.gmail.digest.read`,
`source.gmail.delegated.read`), which write the owner-read audit in their own
release (see [Sources](../modules/sources.md)).

`source.gmail.monitor.set_status` (POST `/api/v1/sources/gmail/monitors/:monitorId/status`)
and `source.gmail.monitor.delete` (DELETE `/api/v1/sources/gmail/monitors/:monitorId`)
are user-only, ungrantable core commands under `source.gmail.monitor.manage`:
`authorize` takes the person, the owner + Space mutex and the caller's own
monitor `FOR UPDATE`; outputs are ids and status only. A deleted monitor's
fresh result is released; a later replay is the hidden 404 when another
person's row holds the id. `source.gmail.monitor.propose` is an Agent-only
proposal tool (`agent_tool` only, `grantable: false`, gate class
`credential_or_deployment`, proposal type `gmail_monitor_create`), in
`CONVERSATION_TOOL_ALLOWANCE` because it is person-scoped like a memory, not a
Project write. The executor admits only the owner's own turn: a conversation of a
Project whose readers all read it (their private one, a Room or the mainline, as
`ownerTurn`), or their own active private chat outside any Project — the only
fallback (`ownerAloneOutsideProject`: a conversation, no Room, no Project on the Run
or the conversation, that person alone). A Room or mainline is shared however few
read it, and a Project conversation `ownerTurn` refused (access withdrawn, ended)
never falls back. Other turns get `gmail_monitor_owner_turn_required`. When the Project
has shared Gmail access or a shared application rule, the tool returns `project_context`
without drafting unless the person explicitly requested private reminders on their own
mailbox (`personal_reminder: true`). Where others read, its result names no
mailbox, rule or address and does not depend on `mailbox_email` or on whether the
owner has none, one or several mailboxes. The personal card offers the
mailbox as a choice (preselected when there is one; with none, the card connects
one in place). `source.gmail.monitor.mailbox_options` (query) and `.select_mailbox`
(command), also under `source.gmail.monitor.manage`, let only the card's owner
(anyone else: the hidden 404) read that choice — their active mailboxes in the
card's Space now — and save one active connection of theirs; such a card is chosen
on the card (`proposalChosenOnCard`), so acceptance names its `expected_revision`.
A card older than a pause of the identical monitor is refused
(`gmail_monitor_card_outdated`) rather than resuming it. The Pub/Sub push intake `POST /api/v1/sources/gmail/push`
is an exact transport exemption with no person actor (Google-signed OIDC token).

`source.gmail.digest.set_status` (POST `/api/v1/sources/gmail/digests/:digestId/status`),
`source.gmail.digest.set_time` (only through `POST /api/v1/actions/source.gmail.digest.set_time`)
and `source.gmail.digest.end` (POST `/api/v1/sources/gmail/digests/:digestId/end`)
are user-only, ungrantable core commands under `source.gmail.digest.manage`:
`authorize` takes the person, the owner + Space mutex, the connection
(`FOR SHARE`) and the caller's own digest `FOR UPDATE`; another person gets the
hidden 404. Set-time changes only a daily digest that has not ended and whose
consent is live (`409` otherwise), in its existing time zone.
Ending revokes the digest's consent and keeps the row as history; a replay
returns the same receipt. `source.gmail.digest.propose` is an Agent-only
proposal tool (`agent_tool` only, `grantable: false`, gate class
`credential_or_deployment`, proposal type `gmail_digest_create`), in
`CONVERSATION_TOOL_ALLOWANCE`; the executor admits it only in the mailbox
owner's own turn of an ordinary conversation of a Project the digest then
delivers into, and it reads no mail
([ADR 0033](../decisions/0033-gmail-project-consent-and-private-delivery.md)).
`source.gmail.application_updates.propose` (proposal type `gmail_digest_create`, kind
`application`), `.list` and `.set_status` (`source.gmail.application_updates.manage`) are
Agent-only conversation tools in `CONVERSATION_TOOL_ALLOWANCE` whose executors admit only the
requesting person's own turn in a conversation of the Project whose readers all read it
(per-message outcomes only where the owner alone reads; other members' shared automations
content-free, which a Project editor can pause or resume after a manual pause, ADR 0034 §8).
Direct proposals and the combined card's `application_updates` accept
`change_execution: true` for the picker and `add_sent: true` to request sent
mail. Omit effects to retain a live grant's fact scope. An effects edit
alone keeps the current mail coverage.
Both also accept `fallback_check` (`{mode:'daily', local_time, time_zone}`, `{mode:'schedule', schedule}` with any
`ScheduleSpec`, also one check at a later time, or `{mode:'frequent'}`). `schedule.update` on a live shared
`gmail_application_update` changes timing in place for Project editors without a card ([ADR 0039](../decisions/0039-project-collaboration-scheduled-work.md) §2–3);
on a private rule it still drafts a schedule-only owner card that changes when missed mail is
looked for, atomically on acceptance and nothing else; a paused rule stays paused
([ADR 0034 §1a](../decisions/0034-gmail-application-updates.md#1a-daily-catch-up-instead-of-frequent-checks)).
An ended, unreplaced authorization-lost rule (`gmail_reauth_required`, within 30 days) whose mailbox is
connected again stays its owner's ([ADR 0040](../decisions/0040-project-work-authority.md) §1):
`schedule.update` in the owner's own turn in a conversation of its Project drafts their rebuild card
(`rebuilds_digest_id`, `rebuilt_from_digest_id` on acceptance); any other member gets `schedule_not_manager` and
nothing is requested, whatever the Project offers (a member's rule that stopped otherwise is refused as stopped for
good). A Project rule that stopped (`gmail_project_rule_stopped`) is refused `schedule_not_permitted` to everyone, its
mailbox owner included. Another member's ended rule that the Project's ended list does not show (stopped by hand,
replaced) is `schedule_target_not_found`. Who may act is checked before the schedule asked for, so a refusal never
depends on the input. Reconnecting itself never restarts anything.
`.set_status` is never used to change a schedule: Agents use `schedule.update` (or draft the owner's card) instead of pausing first.
`source.gmail.monitoring.status` (own policy action, side effect `none`) is an Agent-only
conversation tool too. It answers whether monitoring works and is real-time, reads no mail and needs no Gmail
read permission; it also runs in the person's private conversation outside any Project
([Sources, Status in conversation](../modules/sources.md#new-mail-monitors-gmail-v2-first-version)).
Its mailboxes carry the owner's last five [fault history](../modules/sources.md#new-mail-monitors-gmail-v2-first-version)
entries where only they read; [`monitoring.status.list`](#monitoring-and-schedule-status) covers every other kind.
`.project_list` also returns `ended`: shared rules a lost authorization or consent ended (30 days,
not replaced by a newer *shared* rule of their owner on the same mailbox), with owner, reason and `owner_reconnect` /
`owner_new_card` (reconnected but not auto-restarted: only the owner's own new card sets it up again), or `stopped` when their owner stopped them, disconnected or turned Agent reads off,
or no longer reads the Project (nothing is owed). The status tool's rules carry the same
`ended_cause` (`authorization_lost`, `stopped`, `replaced`); its capped sections are named in `truncated`.
`.project_list` (query), `.project_set_status`, `.project_set_schedule` and `.project_check_now` (commands), under
`source.gmail.application_updates.project_manage`, are the same Project-level view,
pause/resume/stop, missed-mail schedule change and manual check ([ADR 0039](../decisions/0039-project-collaboration-scheduled-work.md), [ADR 0040](../decisions/0040-project-work-authority.md)) for people (`public_api` only, `gmailProjectApplicationUpdates.ts`).
Each listed rule carries `ownership`, `waiting_on` and the caller's `authority` (`decideWorkAuthority`); Project rules
(`ownership: project`) are managed by covered editors, personal ones by their owner only. `.project_check_now` runs one
missed-mail check (or one mailbox check) without moving a scheduled slot and reports `push_configured`; `.flag` exists only in the
automation's own Run (`APPLICATION_UPDATE_RUN_TOOLS`), as does
`plugin.phd_application.mail_fact.apply`, which no allowance names
([ADR 0034](../decisions/0034-gmail-application-updates.md)).

## Monitoring and schedule status

`monitoring.status.list` (policy `monitoring.status.read`, side effect `none`, owning
module [`monitoringStatus`](../../server/src/modules/monitoringStatus/monitoringStatusTool.ts))
is the one discoverable Agent read for "is my monitoring / schedule / automatic
follow-up working, real-time, stopped, and why?". It is in
`CONVERSATION_TOOL_ALLOWANCE`, so private chats (in a Project or not), Project
conversations and Rooms offer it, and the Room execution rules
(`MONITORING_STATUS_POLICY`) tell Agents to call it before answering such a
question. For Project Gmail, also read `project.resource_grant.list` for live permissions,
pending requests and `project_gmail.push_configured`. When false, only scheduled checks
can be promised. Even when true, verify delivery before claiming real-time monitoring.
Refer to the personal panel only for personal monitoring questions.
Its arguments and result are private tool-call payloads
(`PRIVATE_TOOL_CALL_ACTIONS`).

- **Who it answers.** Only the requesting person's own `manual` turn (also at its
  lineage root), from the stored Run (`monitoringAudience.ts`). `private`: the
  person's own active conversation with no Room, the Run private and theirs, on the
  same Project as its conversation (or none) that they still read, and its whole
  audience (`runAudience`) that person (`access/personAloneConversation.ts`).
  Decided from what the conversation is: a Room or the mainline is `project_shared`
  (`access/sharedProjectConversation.ts`)
  even while the person is its only reader, since whoever joins later reads its
  history (ADR 0018 §6), so their own kinds are withheld and offered in the
  owner-only panel. `project_shared`: an active conversation of a Project the person
  reads whose every reader reads it. Delegated, scheduled, Automation and system
  Runs, Space-shared Runs, a reader outside the Project, an ended or missing
  conversation, a Project the person no longer reads, or an unknown audience get
  `monitoring_own_turn_required`. `source.gmail.monitoring.status` answers the
  owner alone only through `ownerTurn` (their private conversation of the Project) or
  their own active private chat outside any Project; it never falls back from a
  Project conversation `ownerTurn` refused.
- **Kinds.** `gmail_mailbox`, `gmail_application_update` (both from
  `source.gmail.monitoring.status`'s own answer), `gmail_monitor`,
  `gmail_digest`, `project_monitoring` (confirmed Project information
  monitoring and its daily recommendations), `automation` (Agent, Workflow,
  built-in and plugin targets; `automationReadableSql` through the repository),
  `source_goal` (Following topics, `goalVisibleSql`), `source_channel`
  (scheduled collection the person created, only while its Source still admits
  them — `connectionAdmitsReaderClause`), `source_processing_rule` (the Sources
  processing list's read rule, `channelAdmitsReader` and
  `processingProjectReadable`: the person's own rules and the rules of Projects
  they read on those Projects' own Sources; `owner` is whether it runs for them,
  else the name of its responsible person), `daily_capture_report`, `phd_opportunity_search`
  (only for a Project the person still reads; `off` with
  `phd_application_not_enabled` while the package is not installed or enabled for
  them, as the scan checks) and `phd_reminders` (read through
  the Applications package's role, as the reminder scan does; `off` with
  `phd_application_not_enabled` when the package is not enabled for them). Each
  filter applies in SQL before the bound, so an item the person may no longer
  read is neither listed nor counted. Internal
  jobs, operational alerts and other people's private items are not kinds.
- **Audience filter.** A `project_shared` turn lists only what every Project
  reader may already see — that Project's Automations, Project monitoring,
  Following topics, processing rules on its own Sources (name, state, trigger and
  times only, never actions or settings; never a personal or another Project's
  rule) and Gmail application updates whose results are shared with
  it (another member's: content-free; ended ones as tombstones) — and reports
  every other requested kind in `withheld`, never as empty. Withheld kinds never
  reach the model. Instead the turn's Run evidence carries `owner_view` (no
  content), and the conversation shows its person — only them
  (`decidable_by_user_id`, never snapshotted into the shared message) — an
  owner-only panel under the reply. The panel reads `monitoring.status.mine`
  live when opened (further pages with its `next_cursor` on "Load more", and again
  after a change made in it): an HTTP query (user principal only, same policy action,
  never an Agent tool) that answers the signed-in person's own items exactly as
  a conversation only they read of that Project would, to their browser only.
  A `project_id` the person does not read (left, deleted, never theirs) is
  refused as not found, never answered Space-wide; with `scope: "project"` (the
  automation center's Project view) only that Project's work is read, bounded
  and counted, decided on the server per item.
  From it they manage their Gmail monitors in place (the Connectors → Gmail
  owner surface) or open each kind's own page. `source.gmail.monitoring.status`
  marks its shared answers the same way, so neither tool asks the person to
  move to a private conversation. A Project is named
  only in a private turn and only if the person reads it.
- **Each item.** Category, id, title (only where the audience may see it),
  owner (`you`/`other` and the other's name), Project name, `state` (`active`,
  `paused`, `failing`, `needs_owner`, `needs_operator`, `ended`, `off`),
  `delivery` (`realtime` only where proven), cadence, last run, last success,
  next run, retry, last outcome, a fixed `last_error_code`, `next_step` and the
  narrower `detail_tool`. A null time is unknown or does not apply. No mail,
  Source item, prompt, configuration, output or log text is read or returned.
  A Gmail application update that a lost authorization ended stays `needs_owner`
  while it is owed (reconnecting alone restarts nothing; only its owner sets it
  up again, on their own new card); one its owner stopped, disconnected or turned reads off for
  (also after a refusal, and staying so after a later reconnect),
  one whose owner lost the Project and one replaced by a new card or replacement task are `ended`. A
  Gmail mailbox's id is its connection's (its address is the title); a mailbox
  nothing checks for new mail now — only read on demand or summarised daily, or
  monitored once with no active rule left — is listed (`needs_owner` when Google
  refused it or a rule is owed, `off` when disconnected, `needs_operator` for an
  operator fault, `failing` for a temporary one, `paused` when its monitors are
  paused, else `off`), never `active`; an open operator fault makes
  a working mailbox `needs_operator`. A rule digest's cadence is "when a new-mail
  monitor of the mailbox matches", never a daily time.
  A Gmail application update's cadence names how new mail reaches it and, with a daily
  catch-up, the daily time and zone at which missed mail is looked for; its owner's active
  rule's next run is that next catch-up (ADR 0034 §1a).
- **Completeness.** Ordered by kind then id; `limit` (≤ 50, default 25) and an
  opaque `next_cursor` bound to the same kind selection (a foreign or forged
  cursor is `monitoring_cursor_invalid`). Each kind reads at most 200 items and
  lists itself in `truncated` past that; a kind whose read failed is
  `unavailable`; per-kind `counts` are returned.

## Schedule control

The writes that go with `monitoring.status.list` are five operation-core Agent
tools under policy action `schedule.manage` (owning module
[`monitoringStatus`](../../server/src/modules/monitoringStatus/scheduleControl.ts)),
in `CONVERSATION_TOOL_ALLOWANCE` (private chats, Project conversations, Rooms and
the mainline) and `PRIVATE_TOOL_CALL_ACTIONS`; the Room execution rules carry
`SCHEDULE_CONTROL_POLICY`, which tells the Agent to act in the turn instead of
declaring a schedule unchangeable.

Schedule control, owner requests and Project resource operations share the
direct-turn check in `monitoringStatus/monitoringAudience.ts`. It uses the
same SQL-backed conversation audience reads as monitoring status.

- `schedule.preview` (query): normalizes a `ScheduleSpec` and lists its next runs;
  writes and reads nothing stored.
- `schedule.update` (`category`, `id` copied from the status read, `schedule`):
  replaces the item's rule in place through its owning domain. Nothing is paused
  first; scope, permissions, history and work in progress stay; the answer is the
  stored rule's description and its actual next runs.
- `schedule.set_status` (`active`/`paused`), `schedule.run_now` (one run now; the
  next scheduled run does not move; an Automation may take a one-off
  `instruction`) and `schedule.create_automation` (an Agent task with a
  `prompt`, or a Workflow Automation with `workflow.asset_key` — its key or exact
  display name, with its `input` — and a rule, or `schedule: null` for one started
  by hand; `AutomationService.create` pins the Workflow's approved version and
  runs the same target preflight, Project writer and policy checks as the
  Automations page; bound to the conversation's Project and run in its primary
  active folder by default, and always bound where others read). The key, the
  name and the alternatives listed on a miss come from one candidate set
  (`workflowBindable` plus `canReadAssetOwnerScope`): the Space's and system's
  Workflows, the bound Project's own, and only where the person alone reads their
  own personal Workflow (for a personal Automation, resolved through their user
  pin: `userPinWhereAllowed`) or the running Agent's. Another Project's or
  person's Workflow is never bound or named. The Space's Automation policy
  (`ruleAutomation`): below admin, a member creates or changes an Agent task or
  Workflow bound to a Project they manage; a personal Automation is refused
  first with `schedule_automation_admin_only` and what they can do instead. A
  Project reader who does not manage a Project Automation (a viewer, or outside
  its explicit restriction) is refused with `schedule_not_manager`. A manager who
  changes its rule becomes its responsible person and the result says so
  ([Automations](../modules/automations.md#status)).
- `schedule.request_own` and `schedule.request_status` (owning module
  [`scheduleRequests.ts`](../../server/src/modules/monitoringStatus/scheduleRequests.ts)):
  where others read, the person's own items through an owner-only card (below).

`ScheduleSpec` (`packages/protocol/src/schedules.ts`) is one time rule for every
kind: `once` (an instant, or a local time in a zone), `interval` (any whole
number of minutes from an anchored first run, so every 17 minutes keeps its
phase across the hour and DST), `calendar` (several wall-clock times, every day,
weekdays, month days including the last, nth weekdays, months), and `cron` (a
list of expressions), each with a timezone and optional start/end. The server
engine is `scheduler/scheduleSpec.ts`; a legacy `{cron,timezone}` configuration
reads as a one-expression cron rule. Quotas, budgets and throttles are never
folded into the rule; a rule that never runs (a time already past, 30 February)
is refused with its reason.

- **Who.** Agent principal only, in the requesting person's own direct turn
  (`assertDirectInstructionActor` and `monitoringTurn`): a scheduled, delegated,
  continuation or Automation Run is refused, so nothing a schedule starts can
  change a schedule or widen its own authority. `private` addresses the person's
  own items of every kind; `project_shared` only that Project's items of the
  Project-visible kinds; the person's personal kinds are refused there
  (`schedule_private_here`) without being named, and a personal Automation reads
  as not found.
- **Replays.** The same tool call again (its idempotency key) is answered from
  its stored result (`domainAuthorizationFirst` with `authorizeResult`) after
  live checks only: still this person's own direct turn, and the item still one
  the turn may address (each adapter's `address`, the lookup its `prepare`
  starts with). The request's own preconditions are not asked again, so a
  one-time slot that has since passed or a pause since then does not refuse what
  already ran, and nothing runs twice. A stored refusal and every new request go
  through `prepare`. Only these schedule commands take this path.
- **The person's own items where others read.** `schedule.request_own` (the
  person's own direct turn, `project_shared` only; `update` with a rule,
  `set_status` or `run_now`, an optional kind and their request text) drafts a
  private, owner-only `schedule_request` Proposal (`OWNER_ONLY_PROPOSAL_TYPES`,
  chosen on its card). Its payload holds only what was said in the conversation:
  no item. The conversation shows the card under the reply to that person only
  (`decidable_by_user_id`; never in a shared snapshot), and the Agent's answer
  names no item. On the card they choose one of their own items: the user query
  `schedule.request.options` lists, live and only for their browser, their own
  non-ended items of the kinds that take that action (as `monitoring.status.mine`
  reads them for that Project), and the user command `schedule.request.choose`
  checks the item with its adapter's `prepare` (its locks and rules, no write) and
  redraws the card. Accepting names the revision shown; the applier rechecks the
  active person and Project read access and runs the item's adapter as that person
  (`sessionActor`), so the change is exactly what a private turn could make; a
  refusal leaves the card pending with its reason. `schedule.request_status`
  answers that person's direct turn in a conversation of the same Project with the
  state only (`pending`, `applied`, `declined`, `expired`) and the requested
  rule's description, never which item. Anyone else, the Space owner and admins
  included, gets the hidden 404 for the card's reads, choice and decision.
- **Domain authority.** Each category's adapter (`scheduleTargets.ts`) takes the
  owning domain's locks and calls its own write path, so owner-only changes,
  administrator stop-loss, Project writer authority, preflight, credential grants
  and the scheduler slot lock are the domain's own. Automations use
  `lockAutomationConfiguration`/`AutomationService.update` (a reschedule writes
  `config_json.schedule`, removes a legacy `cron`, and makes a manual Automation
  scheduled) and `lockAutomationFire`/`prepareFire`/`enqueueAutomationFire`.
  Source processing rules, Source collection (`source.channel.update`/`.scan`),
  Following topics (`source.goal.feedback`/`.pause`/`.resume`/`.check`) and Project
  monitoring (`project.monitoring.state.update`/`.run.start`) run those commands'
  own `resolve`/`authorize`/`execute`/`authorizeResult` steps inside the schedule
  operation's transaction (`scheduleTargetCommand.ts`), with the person as the
  acting identity and the command's own error classification. A processing rule
  changed or resumed this way runs for the person from then on, so it runs with
  an Agent they may use: `schedule.update` / `schedule.set_status` take
  `agent_id` for that category only (null: the system Source processing Agent;
  omitted: its own Agent when usable, else the system one, said in the reply).
  A pause takes none, and run now with an Agent the person cannot use is refused
  (`schedule_agent_unusable`). The commands
  themselves stay user-only and ungrantable; only this audited `schedule.manage`
  path reaches them, and only in the person's own direct turn. A Following
  topic's goal-pause post-commit step (stopping cancelled Runs) runs after the
  schedule operation commits. PhD application reminders' pause/resume runs the
  package's person-only `plugin.phd_application.reminder.update` steps as the
  person (`scheduleTargetPhdReminders.ts`); an Agent still cannot call that command
  itself. The PhD opportunity search goes through the PhD
  Application host scheduler (`authorizePhdSearchControl`: package enabled for
  the person now, writer of the bound active Project) and its own
  `reschedulePhdSearch`/`controlPhdSearchSchedule`.
- **Approval stays the domain's.** Where a domain changes a schedule only
  through an approval, the update drafts it and answers with `confirmation`
  (nothing changes until it is accepted): Gmail application updates (the owner's
  card) and Project monitoring (the Project owner's activation proposal through
  `ProjectMonitoringService.propose`). A Following topic takes any rule within
  its approved usage limit (kept apart from its cadence), faster is refused with
  `schedule_budget_confirmation_required` (only the owner's follow confirmation
  raises it).
- **Refusals.** A category or request its domain cannot take is refused with the
  concrete reason and nothing changes: a Gmail mailbox has no clock of its own
  (its checks follow the monitors, summaries and application updates that use
  it, and are never slowed or sped per item); a Gmail new-mail monitor is
  event-triggered; PhD application reminders follow each item's due date (only
  pause/resume, as the person's own reminder preference); a Following topic
  refuses a rule faster than its owner's approved limit;
  Project monitoring takes any rule (also one collection at a later time) only
  through its owner's activation proposal. No kind imposes a gap floor of its own (a Following topic's limit is its owner's approval): per-run limits apply when it is due
  ([Automations guide](../modules/automations.md#shortest-intervals-and-their-basis)). The
  current per-category support is listed in the
  [Automations guide](../modules/automations.md#schedule-control-coverage).

### Automation center (`work.center.control`, ADR 0040)

`work.center.control` (HTTP command, user principal only, idempotency key
required, policy `schedule.manage`) is what `/automations` sends:
`{category, id, operation, schedule?}` with `operation` one of `reschedule`
(needs `schedule`), `pause`, `resume`, `check_now`. It runs as the signed-in
person in a private turn (placed in the item's Project when it is Project work
the person reads, as from that Project's page) through the same `scheduleTarget()` adapters as the
tools above (`schedule.update`, `schedule.set_status`, `schedule.run_now`), so
the domain's checks and then the work decision apply; it never moves a schedule
to run now. Each `monitoring.status.mine` / `list` item carries `work`
(`WorkItemAuthoritySchema`): ownership, trigger, `can_manage` and allowed
`operations` with the refusal `reason` and `next_step`, whether it `executes`
and why not, kind `limits`, and first-run `verification`.

## Monitor management and manual scan enqueue

`source.channel.update` and `source.channel.scan` are user-only, ungrantable
core commands under the existing source.connection.manage policy. Retained
PATCH `/sources/channels/:channelId` and POST of its `/scan` subpath are thin
adapters; typed Sources browser APIs use the same core contracts and keys.
The current Monitor creator boundary is retained: admin/read authority does
not substitute for creator authority. Replays recheck that creator/membership
and, for scans, the Job/Monitor reference before releasing a receipt.

Update joins the existing canonical Channel writer: Monitor configuration,
optional parent Source label, scheduler, audit and receipt are atomic. Search
query versions cannot be silently edited in place. Goal-owned scheduling still
refuses legacy Monitor controls. Only explicit typed validation/ownership
conflicts and named existing Source-name constraints are cached safely.
Scan enqueues one existing extraction_jobs.connection_scan in the same tx and
returns a202 succeeded enqueue receipt; the unchanged worker performs IO later.
This enables no Agent, activation/proposal bypass or alternate scan executor.


## Human Note history and trash controls

`knowledge.note.rollback` and `knowledge.note.delete` are strict user-only,
ungrantable core commands under the new audited note.edit policy for the
existing manual capability. Formal rollback POST/Note DELETE and the typed
Notes client share the same explicit keys and canonical repository/NoteWriter.
They restore a revision or soft-delete; no Note/Wiki promotion, Note link,
Memory, Agent or purge permission is added. Human Note linking has its own policy and object access checks. Ordinary create/
update/placement/rollback-history reads retain their separate owners.

Current full-readable/writable Note authority is the canonical owner/shared
rule, excluding oversight as write authority; Project writer authority is
pinned before the Note row. The row is rechecked after waiting; Project scope
drift conflicts before executing. Note body/version/revision/outbox, mandatory
read audit, policy audit and receipt share the core transaction. Derived index
errors remain behind the existing private savepoint and cannot poison a valid
canonical write. No folder/placement write is performed by these controls.

Receipts contain id, actual Space and original resulting version, not cached
Note bodies. Replays recheck current write authority and never restore/trash
again, including after newer edits or a legitimate restore. Notes clients then
read the current body through the existing authorized GET in the receipt Space,
with its normal B11 audit. An optimistic restore conflict remains409.

P5-2 Source Monitor creation: `source.channel.create` is user-only, ungrantable,
core-owned and uses strict public input/output DTOs. Retained POST
`/api/v1/sources/channels` and the typed browser call share the generic command,
explicit keys, current authority, audit and receipt. Existing human placement
and domain fingerprint reuse remain; no Agent or approval mapping is enabled.

Source review correction: `source.channel.create` retains the old REST policy
resource scope `source_channel` with null id. Existing-parent Monitor creation
inherits that parent's current request-Space context; it does not require a
redundant Project input. Root creation retains canonical placement. Source web
helpers accept a caller key and retain it verbatim on an explicit repeated call;
there is no automatic retry. The Project-operation helper key rule is not a
blanket prohibition on all Source helper defaults. Current production UI has no
`createChannel` caller that retries this operation; the typed API remains callable
without inventing a new UI event/retry engine or breaking its existing signature.


### Isolated workspace commands

The feature-owned `workspace.change.complete`, `workspace.integration.retry`
and `workspace.change.abandon` registrations use Operation Core's authenticated
`POST /api/v1/actions/:actionId` and agent tool transports. They require the
normal idempotency key and an expected domain revision. Inputs and receipts are
in `packages/protocol/src/executionWorkspaces.ts`; execution is owned by
`projectFolders/workspaceOperations.ts`. Complete accepts a change-set id and
summary; retry accepts an integration id and its current revision; abandon
accepts a change-set id and reason. No caller supplies a Host path or target ref.
All use dedicated Project-scoped policy actions, current source Run visibility,
Project writer and personal Host ownership checks; agent calls additionally
require a live grant and matching Run/workspace binding. They save intents and
Jobs in the core transaction. Git, verification and cleanup run after it.

`workspace.retention.update` is the retention control (`reclaim_now`, `hold`,
`release_hold`, `retry`, `recover`, `acknowledge_missing`, `restore_quarantine` and
`cleanup_quarantine`) owned by
`projectFolders/workspaceRetentionOperations.ts`. Agents may call only `recover`
and `retry`; the other actions are person-only (see
[project-files.md](../modules/project-files.md#recovery-of-retained-lifecycle-obligations)). It takes a visible change-set
id, applies the same visibility, Host-owner and Project-writer checks, and records
retention intent plus a cleanup Job. It cannot release unmerged work.
Both quarantine actions require the latest change revision and an exact Host
review token. Recovery moves one directory into separate Host storage. Deletion
requires the Host to prove the same duplicate again under the workspace lease.
`reclaim_now` schedules that Job immediately; a hold does not mask a retained
reason; `retry` keeps an issued release's epoch and plan so the Host resumes it.
`acknowledge_missing` closes the unfinished records of a branch removed outside
Rainver without adoption proof (never as merged; see hosts.md, *Adoption and
record reconciliation*).

`workspace.change.get` and each visible `workspace.change.list` item additionally
return advisory `actions`: operation, optional completion action (`checkpoint`,
`prepare`, `publish`, `reconcile`), availability, blocker, safe guidance and input
requirements. Retry and abandon have separate entries. Only the Run's granted
operations are advertised. The owning workspace module reuses
`authorizedWorkspaceChange` with each action's existing recovery/closure mode,
shared-delegation restrictions and the same admission predicates used by native
completion, retry and closure. Read-only projection takes no authority locks.
A Project metadata row from another conversation stays outside completion
and retry authority; a shared delegated writer may checkpoint but may not
publish or close its coordinator's batch. Execution still rechecks all live
policy, revision, input/provenance and Host/Git conditions. `available` describes
server admission, not guaranteed success or advance approval. Existing
`can_retry` and `closable` remain compatibility hints.

`workspace.change.list` is an Agent/public query with the Agent workspaces
overview's visibility and per-item closability; `workspace.branch.align` is a
person-only durable command (intent + Job, Host-guarded CAS, recovery ref).
Both are owned by `projectFolders` (hosts.md, *Controlled Git publication* and
*Active management*). `workspace.change.complete` `publication` freezes a
rebase (default)/squash/fast_forward/merge plan and optional target branch at
prepare; squash from an Agent requires a provenance-checked quote of the
person's current request.

Retry also accepts an Agent-only `repair_instruction` for a blocked conflict.
This queues a candidate-editing Run through the same Operation, Job and Host
pipeline, using the requesting Run's runtime, lineage and bounded budget. The
server records that Run, responsible person and original conflict paths; it
rechecks authority and instruction provenance before execution and publication.
This is distinct from the original human's `resolution` field; the two inputs
are mutually exclusive. Neither accepts paths, refs or identity overrides.
The repair Run uses native file tools in the isolated candidate. Only the
permitted conflict paths are captured, then verified, sealed and published by
the existing worker. A changed conflict scope requires a fresh request.

The Source DB-only continuation exposes user-only `source.processing.rule.create`,
`source.processing.rule.update`, `source.processing.rule.dispatch` (run/drain),
and `source.extraction.dispatch`. Retained REST and typed browser entries share
core policy/audit/receipt ownership. Dispatch success means durable enqueue;
finished extraction returns a noop receipt, running extraction conflicts.
The existing workers own external execution/results. No new Agent grant or
production approval mapping is enabled.

## Scoped Note tools

`scenarioToolAllowance` offers the dedicated Note reader to Project
conversations and eligible private turns. Only the Web personal Assistant
gets account reads. The dedicated selector fixes the source Space and
Project on the server. Each returned Note must be a private Note in the
owner's grant or a shared Note of the current Project. Room release checks
the conversation audience and compares the model projection for every
reader. It refuses a mismatch. Note writes use the existing operation
runtime, admission locks, revision writer and receipts. A private guest
has its own grant and cannot inherit its chair's authority.

Automatic related Notes reuse the granted reader at the launch bind. A
receipt marked `automatic_note_recall` counts for lineage and retained
context isolation. Its `account_read` is the one passage read spanning the
delivered excerpts; `note_recall_ranges` lists the exact ranges sent. It creates no account display card or write authority.
An explicit read is still required to edit or cite the Note.

## Ordinary human Note object family (basis4cf62800)

The human adapters below use strict, explicit-key core commands under
note.edit. A manual Project conversation can also create Notes, edit a
paragraph or title, create or rename folders, and reorder Notes inside its
Project. A private writer can create Notes and folders and edit individual
paragraphs. Sharing, deletion and placement changes remain human actions.
The note.link.create default and approval mapping are unchanged.

| Command | Retained REST adapter |
|---|---|
| knowledge.note.create | POST /api/v1/knowledge/notes |
| knowledge.note.update | PATCH /api/v1/knowledge/notes/:noteId |
| knowledge.collection.create | POST /api/v1/notes/collections |
| knowledge.collection.update/delete | PATCH/DELETE /api/v1/notes/collections/:collectionId |
| knowledge.collection.ensure_project | POST /api/v1/notes/collections/project/:projectId |
| knowledge.note.placement.add | POST /api/v1/knowledge/notes/:noteId/placements |
| knowledge.note.placement.remove | DELETE /api/v1/knowledge/notes/:noteId/placements/:collectionId |
| knowledge.note.share.revoke | DELETE /api/v1/knowledge/notes/:noteId/shares/:projectId |
| knowledge.note.tree.reorder | PATCH /api/v1/knowledge/notes/tree/reorder |

The adapters return canonical envelopes, including a receipt for collection
DELETE (200 instead of the old204) and body-free Note results. The typed browser
preserves its Note/collection-returning interface by performing current reads in
the receipt Space. Source/Note helpers retain optional explicitly supplied keys;
this is not a claim that a random default prevents same-key retries. The editor
now retains a failed snapshot's key for explicit Retry, without an automatic
write retry engine. Known sharing/owning-entry metadata still drives the existing
human association dialogs. Changed input needs a new key; per-folder positions,
client-assigned collection id and placement/Project-role uniqueness remain
independent domain contracts.

P5-5 on1d156dfd: `note.promote_to_knowledge` now submits through core under
`proposal.create`, preserving public human-only selection applicability and the
exposure/knowledge_create draft metadata. `knowledge.create` still governs
accepted Knowledge writes; submission does not enable production mappings.
`knowledge.source.create/update/archive` use source.item_create/item_update for
ordinary evidence objects (`sources`), distinct from managed connection policy.
All four retain thin keyed REST adapters and body-free id/Space receipts. This
working projection is636=549 legacy/39 exempt/48 core, remaining534 after15
plugin URLs. Committed HEAD remains538 until coordinator submission.

P5-5 curated evidence/Candidate family on1d16069e: human-only commands are
knowledge.evidence.add/remove; knowledge.candidate.from_note/from_thread/
from_interpretation/decide/reopen/packet.open/packet.close. Candidate decision
submission uses proposal.create; ordinary Candidate review uses the existing
inquiry.knowledge.promote action; curated links use source.item_update. Canonical
proposal.apply remains the acceptance authority. No new Agent action/grant or
production operation approval mapping is enabled. Nine retained POST/DELETE URLs
are thin adapters, with body-free receipts and current reader calls. Packet GET
adds no mutating route. Working inventory636=540legacy/39exempt/57core, remaining525
after15 plugin paths; committed HEAD remains534 until coordinator submission.

P5-5 extraction on5c407024 adds knowledge.candidate.extract (user/public API only,
non-grantable, core-owned), using existing inquiry.knowledge.promote policy for the
manual extraction intent. POST /projects/:projectId/knowledge-candidate-extractions
is now a thin canonical adapter;202 is a queued Run/required Job receipt, not a
completed extraction. No Agent surface or production approval mapping changes.
Working inventory636=539legacy/39exempt/58core, remaining524 after15plugin URLs;
formal HEAD remains525 until coordinator commit. Only one retained URL migrated.

### Project total-package Research workspace increment

The eight operations documented in [Research calls](PROJECT_RESEARCH_CALLS.md#research-workspace-commands-in-the-project-migration-package)
are human-only core commands. Their REST adapters require Idempotency-Key and
return canonical ID/Space/Project receipts; the browser refreshes current content.
`research.workspace.update` is a fail-closed-audit policy action under the original
Project writer/content gates, with no approval capability or Agent grant surface.
Initialized-area reader inspection retains its existing non-repair behavior.
The 123-URL total package remains in progress; eight new Research writes plus the
existing extraction draft produce a working remaining projection of 516, not an
already committed or independently reviewed total-package completion.

### Parallel Project HTTP migration

The current five-group HTTP projection is 94/123 implemented URLs: Research
16/32, Inquiry 21/21, Experiment/Folder 24/24, ingress 6/14 and management 27/32.
The exact inventory is 636 = 446 legacy + 39 transport exceptions + 151 core
entries; excluding the unchanged 15 plugin writes leaves 431 P5 legacy entries.
These are working-tree implementation counts, not accepted capability closure.

The new human-only registrations reuse core transactions, mandatory policy audit,
strict input/output contracts and canonical domain writers. Formal URLs and
browser helpers require event keys and return metadata receipts; current content
is read in the receipt Space. Managed Experiment launch still commits its Run
and required Job together. Folder metadata/location/configuration controls do
no Host/file IO inside the core transaction. Create/scan/save/restore commit
private durable intent/Job receipts and run effects through the existing worker;
uncertain effects retain recovery state and block fresh same-scope writes.
Safe terminal state removes retained body copies. Project update/archive and
Research snapshot admission reuse the core host's exact prepared Run terminal
owner; cached replay cannot retire later work. Public-summary publication and
revocation commit their canonical retrieval projection atomically. Research Ask
AI and Notebook queue private Runs with frozen Source/Note authority, including
historical message provenance. Corpus commands validate canonical Source origins;
binding history submission creates the existing pending owner Proposal, without
starting the import or granting approval.

The final 29 Project URLs are now settled: 28 are formal core adapters and the
unused `POST /projects/public-summaries/search` is retired with its test caller.
Human-only registrations: `research.intake.start`, `research.workflow.trigger`,
`research.workflow.history_backfill`, `research.question.resolve` (also the
apply-forward URL), `research.checkpoint.decide`, `research.operation.retry` /
`.reconcile` / `.item_limit` / `.rescan`, `research.result.adopt`,
`research.acquisition.start`, `research.standing.action`, `research.report.integrity`,
`research.question.refine`, `project.corpus.backfill_sources` (Corpus and
evidence-matrix URLs), `project.monitoring.source.setup` / `.proposal.create` /
`.reconcile` / `.run.start` / `.feedback`, `project.source.bind.propose`,
`project.source.setup.propose`, `project.summary.feedback`,
`project.public_summary.draft.generate`, `project.imported_sessions.extract` and
`project.summary.brief.request`. Receipts are identifiers/status only; browser
helpers send one explicit-key command and then read current state (Run, Job or
owning GET) without resubmitting. Provider-backed work runs in the existing
`provider_task_run` worker or a dedicated Job after the admission commits.
Agent tools `research.start_acquisition` / `research.adopt_result` keep their own
IDs, grants and inputs and are now separate grant-bound core registrations
(`projectResearch/agentResearchOperations.ts`); they are not widened by these human
commands (see "Agent and Room commands" below).

Inquiry's existing Agent `record_work`, `close_round`, `record_conclusion`,
`link_task` and `reference_task_result` IDs now use separate grant-bound core
registrations with their existing input semantics, origin policy, Run provenance
and trusted attempt/call identity. Their old executor callbacks are removed.
Direct Dispatcher and CLI adapters reuse `dispatchRunOperation` and the same
core, without a second gateway policy decision. The host invocation context
supplies the verified transport key; a model cannot supply a trusted key or
choose another Project/Run. Unattended writes remain failclosed while approval
mappings are unavailable. Human-only operations gain no Agent surface. No unified
Project acceptance or production approval mapping is claimed.


### Agent verification and conflict repair

`workspace.change.complete` and Agent `workspace.integration.retry` bind their
publication to the current Run's reply. Before that Run answers, canonical output
validation/materialization, candidate repair/verification and target CAS must
finish. No hidden successor Run is created. Background Jobs defer to this owner.
`workspace.integration.verification.get` / `.configure` retain the Operation Core
query/command paths and exact Folder/candidate authorization. The current assigned
setup phase chooses real commands; only it may attest that repository inspection
found no applicable project checks, in which case labeled basic checks remain.
Users never enter commands or IDs. The recovery UI posts an ordinary visible
request to the original conversation ingress; the Agent resolves metadata and
uses these same Operations in its current Run. See
[Project Files](../modules/project-files.md#agent-verification-and-conflict-repair).


### Workspace publication recovery

The existing completion command can admit one explicit independent `commit`
from published target history, and integration retry supports a non-publishing
`reconcile_only` check and an explicit switch to rebase (or squash, on the
person's request) of a failed chain plan whose chain was never recorded (see
[hosts](../modules/hosts.md), "Controlled Git publication"). Both use Operation Core and existing Jobs, not a second
merge channel. Host commit reads and temporary-index Git adoption proofs never
run inside core transactions or mutate the user's index. Exact candidates still
require verification and CAS before publication. See
[Project Files](../modules/project-files.md) for intake, permissions, no-change settlement and UI behavior.

## Agent and Room commands

Every Agent, Agent-role, Room, Agent-group, Run and direct-session write
URL is a formal adapter (`systemActions/operations/routeAdapter.ts`) for one
human-only core command; the generic `/api/v1/actions/:opId` entry reaches the
same registrations. Families and owners:

| Family | Operations | Owner |
|---|---|---|
| Agent definition | `agent.create`, `agent.role.instantiate`, `agent.update`, `agent.config.update`, `agent.version.restore`, `agent.runtime_profile.create` / `.update` / `.ensure_host`, `agent.runtime_default.set`, `agent.assistant_settings.update` | `agents/operations.ts` |
| Direct conversation | `agent.run.create`, `agent.chat.send`, `agent.chat.retry`, `agent.chat.reset_context`, `conversation.session_config.save` | `agents/operations.ts`, `agents/chatOperations.ts` |
| Room | `room.create`, `room.agent.add` / `.add_preset` / `.remove` / `.reset_context` / `.summarize_context` / `.restart_from_summary`, `room.invitation.create` / `.decide`, `room.member.remove`, `room.owner.transfer` / `.claim`, `room.conversation.create` / `.attach_references`, `room.message.send` / `.withdraw_queued` / `.retry` / `.continue_after_proposal`, `room.quota.continue`, `room.discussion.start` / `.stop` / `.extend` | `rooms/operations.ts` |
| Project Agent list | `project.agent.add`, `project.agent.remove`, `project.agent.default_model.save` (policy action `project.management.write`; Project writer under the archive fence; the add accepts only an Agent the person may link) | `projects/projectAgentOperations.ts` |
| Agent group | `agent_group.create`, `.update`, `.message.send`, `.status.set` (pause/resume/cancel URLs fix `status`) | `agentGroups/operations.ts` |
| Run | `run.stop`, `run.abandon`, `run.resume`, `run.execute`, `run.finalize`, `run.quota_recovery.update`, `run.live_input.submit` | `runs/operations.ts` |
| Session | `session.create`, `session.delete`, `session.message.add`, `session.reflect` (`memory_create` Proposal), `conversation.execution.initialize`, `conversation.execution.attachment.mutate`; query `conversation.execution.preflight` | `sessions/operations.ts` |

Behavior kept from the retained routes: Personal/Project placement for
`agent.create`, `agent.role.instantiate`, `agent.run.create`,
`agent.chat.send` and `session.create` is the access owner's (the executor's
durable-placement allowlist); owner, configurer, Room writer/member, Host-owner
and Run command standing are rechecked under the transaction; Room sends are
always the authenticated person's. Receipts carry identities and the state a
command set; browser helpers send one explicit-key command and re-read through
the owning GETs. Marked domain refusals (`AgentMutationError`, `ChatTurnError`,
`RoomMutationError`, `HostDispatchRefusal`, `AgentGroupRefusal`,
`RunCommandRefusal`, `LiveInputRefusal`, conversation input/session-config
errors) reflect their person-written message and structured body as
`OperationRefusal` (for example disclosure or private-sharing confirmations);
any other `HttpError` stays internal or hidden.

Normal HTTP entries (`routeAdapter.ts` and `/api/v1/actions/:opId`) for
`room.message.send` and `run.stop` emit one structured `operation timing` log
summary via Fastify's logger (`systemActions/operations/timing.ts`, reusing
`performance.now()` and existing log redaction). The summary breaks down
`auth_ms`, `admit_ms`, `tx_connect_ms`, `tx_begin_ms`, `resolve_ms`,
`reserve_ms`, `actor_ms`, `authorize_ms`, `policy_ms`, `execute_ms`,
`record_ms`, `tx_commit_ms`, `tx_total_ms`, `after_commit_ms` (including
`run.stop` `cancelRun` sub-phases), `other_ms`, and top parameter-free SQL
statement classes (`lock.*`, `op.*`, `select.*`, `insert.*`, `update.*`,
`delete.*`, `tx.control`) plus `slowest_sql`. WITH queries skip CTE names when
choosing the primary table, including later names after `), name AS (`.
Production idempotency statements
are classified from `operation_idempotency`: a `FOR UPDATE` read is
`lock.op_idempotency`, and other reads/writes are `op.idempotency`.
`pg_advisory_xact_lock` is `lock.advisory`; the non-waiting
`pg_try_advisory_xact_lock` used by request reservation is `lock.advisory_try`.
`sql_lock_ms` sums wait-capable lock-class statement durations; that duration
includes execution plus any wait and is not PostgreSQL's measured lock-wait
time. Try-lock duration stays in its own class and is excluded from
`sql_lock_ms`. `reserve` / `record` / `reconcile` are observed statement by
statement on the operation port, so their SQL is counted once; the raw
transaction client remains the identity for commit guards and rollback.
Authentication rejection happens before the timed executor and does not emit
this summary. `room.message.send` `afterCommit` starts live-input delivery
without waiting for injection, so `after_commit_ms` is not the delivery
duration. Calls at or above 1000 ms or HTTP 5xx always log at `warn`; fast
calls sample at most once per 5 seconds per operation at `info` (overflow at
`debug`), never log message text, stop reasons, SQL text, SQL parameters, or
credentials, and leave untimed operations and command semantics unchanged.
A diagnostic observer or logger failure cannot fail the request or replace a
SQL error (`server/test/operationTimingDb.test.ts`).

No Host, process or provider IO runs in a core transaction:

- A direct turn's `restore_workspace` is frozen on the Run
  (`chat_turn.restore_managed_workspace`) and performed by the remote Host
  dispatch before launch; a failed restore fails that turn, which can be
  retried (the retry keeps the request).
- Room Agent removal and session deletion commit the durable
  `pending_archive_at` intent; the Host archive is attempted after commit and
  recovered on Host reconnect and, for a Host that stayed connected, by the
  jobs recovery pass (`hosts/managedWorkspaceArchiveRecovery.ts`, intents older
  than two minutes). A re-added Agent's restore commits with the membership as a
  `room_agent_workspace_restore` Job naming the exact closed thread, Host and
  conversation (`rooms/workspaceRestoreJob.ts`; one pending Job per thread, so a
  same-key replay or a repeated add adds none). The Job re-checks, before any
  Host call, that the Agent is still an active member, the requester still sees
  the Room, writes its Project and owns the non-revoked Host, and the thread is
  still the closed one with no newer active thread (otherwise it ends
  `withdrawn`/`superseded` without restoring). An offline or unconfirmed Host
  defers it until the Host settles it or the request is withdrawn; after a week
  one overdue notice is posted and reconciliation continues hourly. A retried
  attempt that finds nothing left to move posts no notice. The receipt still says only `restore_requested`.
- `run.stop` commits the cancellation intent, then stops the process after
  commit (stale `cancelling` Runs are swept); `run.abandon` and `run.finalize`
  finalize after commit (owed finalizations are swept); `run.execute` records
  the Run's `agent_run` Job instead of executing in the request;
  `run.live_input.submit` persists the message, its pending event and a
  `run_live_input_deliver` Job in one transaction; delivery is that Job's, with
  an immediate first attempt after commit (`GET /runs/:id/live-input?message_id=`
  reads `pending`/`injected`/`not_injected`/`unconfirmed`, and for a Run parked
  on its waited results `deferred`/`delivered_with_results`). `room.message.send`
  with `live_target` records the same input for an ordinary Room send and
  returns `status: "live_input"` (modules/rooms.md). Only the process
  owning the exact binding's live channel delivers; elsewhere the Job waits.
  An attempt enters the channel's serialized section, then appends a durable
  claim (`action_invoked`/`running`) before injecting, so an outcome lost after
  the claim settles `unconfirmed` and is never injected again; acknowledgement
  failures after injection never rewrite the outcome (the channel's close
  retries the acknowledgement before finalizing). A binding replaced by another
  attempt, or a Run that left execution, settles `not_injected` (the jobs
  recovery pass sweeps inputs of non-running Runs); input never crosses bindings.
- `run.resume` authorizes only Run visibility before the replay check; its
  waiting state and resume authority are the first execution's precondition, so
  a committed resume replays its receipt. A replay is released only to someone
  who could give that resume now: Run command standing for `new_attempt`, or
  approval authority for the risk recorded on the policy grant (`risk_level`,
  critical when absent) for `same_attempt`.
- The imported-session reference command attaches permission-checked
  original-history lookup instructions directly.
- `agent_group.status.set` to `active` commits an `agent_group_resume_wake` Job
  with the status (`agentGroups/resumeWakeJob.ts`, one pending per group). It
  re-evaluates Runs parked on a dependency only while the group is still active
  and the resumer still manages it; each Run is re-checked in its own
  transaction, so a repeat after a crash queues nothing twice. Only the domain
  answer (`managesGroup` false) ends it; a failed read throws to the Job's
  ordinary retry.

`room.invitation.decide` and `room.owner.claim` are the two Room commands whose
authority is not the roster: admission and replay accept a visible Room or the
relation their service decides by, re-read each time
(`hasRoomCommandStanding`): an invitation party (inviter, invitee, private-Agent
approval owner) who can read the Project, or the Project owner / Space
owner-admin for a claim. Every other Room command requires Room visibility.
Browser read-backs fetch the receipt's exact invitation
(`GET /rooms/:id/invitations?invitation_id=`) and message
(`GET .../messages?message_id=`), under the page's access, however old.

Run terminal transitions in `run.abandon` and in Room discussion
`start`/`stop`/`extend` are admitted by the host's Run terminal owner before
domain locks. The transport-only replay tables written by the old routes
(`room_creation_idempotencies`, `room_agent_preset_idempotencies`,
`conversation_turn_idempotencies`) are no longer written: the scoped core key
covers every caller. Domain uniqueness (one personal Room per Project, one
retry per failed Run, dispatch locks, turn claims) is unchanged.

Run tool frames use the shared Agent action admission and receipts. `POST
/agents/:agentId/host-state/reset` moved with the Host block to the journaled
`agent.host_state.reset` Host command (see "Host commands" below); Agent
Attention's two write markers are person-scoped core commands, described below.

## Host commands

The Host block's 20 human-only, non-grantable operations
(`packages/protocol/src/hostOperations.ts`; registrations in
`server/src/modules/hosts/operations.ts` and
`server/src/modules/importedSessions/operations.ts`) keep their retained URLs
as formal adapters. Thirteen have a Host effect and are durable Host commands:
the core transaction rechecks the legacy authority (paired-Host owner,
instance admin for the built-in Host, Project write, Agent owner, the caller's
own ordinary account), freezes the Host frame's parameters and commits one
`host_command_intents` row plus its `host_command` Job, answering 202 with a
receipt. The worker performs the Host request outside every transaction and the
owner-only `GET /api/v1/hosts/:hostId/commands/:commandId` is the only release
of the outcome; an outcome that cannot be proven is `needs_attention`, never
success. The full status matrix, journal capability and reset fence are in
[hosts.md](../modules/hosts.md), section "Host commands".
Seven are transactional with no Host effect (`host.runtime.provisioning.retry`,
`host.provider_proxy.set`, `host.revoke`, `host.location.ambient.policy.set`,
`host.location.ambient.reminder.set`, `imported_session.visibility.set`,
`imported_session.delete`). Policy actions: `host.manage`,
`host.workspace.register`, `host.account.manage`, `agent.host_state.reset`
and `host.import.manage` (`packages/protocol/src/policy.ts`).

Narrowings against legacy: results that used to arrive synchronously are read
from the command status (browser helpers poll; they never resubmit); a Host
answer lost after the frame left an unjournaled Host is `needs_attention`
rather than a 502; a non-owner gets the hidden 404 everywhere; a second
command for the same Host scope while one is active is 409 `host_command_busy`.
The transport `Idempotency-Key` and this active-scope rule are separate: the
key replays its receipt only to a caller who may still read the command.
Exemptions are exact method/path pairs in `server/test/operationRoutes.test.ts`:
pairing-code issuance, daemon registration, the exact remaining `/hosts/me/*`
transport routes, and five interactive relays whose payload or answer is never
stored. Bearer authentication alone never makes a business write exempt.

The two daemon workspace writes and instance-admin account enable/disable are
four additional corrected core entries. Their strict DTOs live in
`accountWorkspaceOperations.ts`; owner registrations in Hosts/auth reuse the
existing executor, branded transaction, audit writer and receipt store. Daemon
workspace admission accepts only the adapter's live bearer proof; serialized
system actors fail closed. Account status uses closed person admission and
current instance-admin authority without request-Space membership. Both paths
own their Project-before-person lock closure and reauthorize successful receipt
output. Location deletion preserves its Folder; disable revokes retained Room
consent and sessions atomically, and enable never restores them. No Host IO,
new Job engine, schema or approval mapping is introduced.

Reuse / Dependency Check: existing core executor/person admission, Host bearer
repository, Project writer fences, Folder/Location repositories, Room consent
revocation and PostgreSQL transaction/audit helpers; no new dependency.
Actual registered inventory after this correction is **630 = 575 core +
15 P4 legacy + 40 exact transport exemptions**. The original 90-entry batch
keeps its count; these four formerly misclassified writes are recorded
separately, without declaring independent review or whole-batch acceptance.

## System settings and tool configuration commands

The settings block's 33 human-only, non-grantable operations
(`packages/protocol/src/settingsOperations.ts`) keep their retained URLs and
bodies as formal adapters; each owning module registers its own
(`providers/operations.ts`, `networkProfiles/operations.ts`,
`acpAgents/operations.ts`, `plugins/settingsOperations.ts`,
`system/settingsOperations.ts`, `sources/sourceCatalogOperations.ts`,
`deployment/operations.ts`, `notifications/operations.ts`). Every one requires
an Idempotency-Key, uses a strict input schema (unknown fields are 422, no
longer ignored), rechecks the legacy authority inside its transaction and again
before a replayed result is released, and answers the hidden 404 to anyone
without it (several legacy 403s).

| Operations | Authority | Execution |
|---|---|---|
| `provider.create`, `.create_from_preset`, `.update`, `.delete`, `.credential.add`, `.credential.remove`, `.pool_config.update`, `.grant.set`, `.grant.revoke` | Provider owner (Space owner/admin for `trusted_local` and retrieval presets). A grant revoke is the Provider owner's or a target Space owner/admin's, rechecked from the Provider row and the target Space (never the grant row) at admission, every same-key replay and result release | transactional: `ProviderCommandStore` bound to the operation port |
| `provider.task_policy.set`, `.task_policy.delete`, `provider.subscription_quota_policy.set` | Space owner/admin | transactional; an embedding chain change resets the Space's vectors and queues its backfill Job in the same transaction |
| `provider.subscription.disconnect` | instance admin owning the managed-subscription Provider (its row and channel marker outlive the credential, so a same-key replay is still admitted; a fresh disconnect of a disconnected one is 404) | transactional (credential deleted with the audit and receipt) |
| `provider.plan_usage.link.set`, `.link.delete` | the person managing the Host (remote owner / instance admin for the built-in Host); a link also needs the copy currently reported and their own usable MiniMax plan connection in this Space, rechecked at admission, replay and result release | transactional: the person's `space_user` scoped setting under an advisory lock; no vendor or Host IO |
| `provider.test`, `provider.plan_usage.refresh`, `provider.subscription.quota.refresh` | a Provider the person can see / their own API-key Provider / instance admin's managed subscription | system command: vendor IO after commit |
| `network_profile.create`, `.update`, `.delete` | Space owner/admin | transactional (credential-free proxy URLs only) |
| `acp_agent.enable`, `acp_agent.disable` | instance admin | transactional; the registry is read before the transaction (adapter `prepare`), the process catalog republished after commit and by every process's 60 s refresh |
| `official_plugin.enable`, `.disable`, `.settings.update` | descriptor scope (B53): Space owner/admin, or the user for a user plugin | transactional; nothing local is touched before a new outcome commits (adapter `around`). A disable marks the scope's durable holds `releasing` (a release round) and records a delayed `official_plugin_scope_cleanup` Job in its transaction; each owner process releases its own holds after commit outside every DB transaction, retrying boundedly before `needs_attention`; another process settles a hold only as `owner_gone` after its owner's lease is verifiably free; reenable is 409 while any hold is releasing; a newer generation is a new hold no old round touches. A repeated disable is the retry round; `GET /api/v1/plugins` shows `cleanup` to the plugin's administrators, separating retryable holds from `awaiting_restart` ones (kept by a live original-contract owner process; no retry releases them, they settle after that process restarts or exits) |
| `system.instance_settings.update`, `source_catalog.provider.update`, `.connector.update`, `.mapping.update` | instance admin | transactional |
| `system.backup.create` | instance admin, service enabled | system command (archive + prune after commit) |
| `deployment.job.create`, `deployment.job.cancel` | instance admin | transactional job row; the deployer pulls it (B43, ADR 0017/0020) |
| `notification.webhook.dispatch` | any active member (as before), egress enabled and target allowlisted | system command; the policy is evaluated again before the send |

Policy actions (`packages/protocol/src/policy.ts`): `provider.manage`,
`provider.space_policy.manage`, `network_profile.manage`,
`instance.settings.manage`, `official_plugin.manage`, `deployment.job.manage`,
`notification.webhook.dispatch`. The `plugin.<id>.*` operation namespace stays
reserved for plugin-owned operations, so official plugin lifecycle commands are
`official_plugin.*`.

**System commands.** The six effects that are vendor, filesystem or network IO
(or, for plugin installation, multi-statement DDL the operation port refuses)
commit one `system_command_intents` row (migration 0025) plus its
`system_command` Job and answer 202 with a receipt
(`SystemCommandReceiptSchema`). The worker (`systemCommands/worker.ts`) runs
under its Job lease: before the effect it rechecks the issuer's live actor and
the kind's authority, audits the phase and records `dispatched_at`; after it,
a second short transaction rechecks authority again and records the result.
Each of these checks first share-locks the issuer's user and membership rows
(the basis of every kind's check: active user, active membership and its role,
the instance-admin email) and holds them until its transaction commits, so a
concurrent disable, membership change or instance-admin revocation is ordered
around it: it commits first and the check refuses, or it waits until the
dispatch record, the settlement, or an `atomic` effect (plugin installation's
DDL) has committed. An effect outside PostgreSQL still runs after the dispatch
transaction; a revocation then withholds its result. The status read
share-locks the same rows.
`GET /api/v1/system/commands/:commandId` is the only release: the issuer, in
the same Space, while that authority holds. Outcomes:

- never started within 10 minutes → `failed` `system_command_expired`;
- a definite refusal (backup in progress, webhook denied at send time, vendor
  refusal written for the person) → `failed` with its code;
- a non-repeatable effect (connection test, backup, webhook send) found started
  without an outcome, or one that threw → `needs_attention`
  `system_command_outcome_unknown`, never repeated;
- a repeatable read (plan usage, subscription quota) is repeated at most three
  times, then `needs_attention`. A subscription quota read may first renew the
  OAuth sign-in; that renewal is the credential channel's once-only step
  (`credentials.md` "OAuth refresh"), not part of what is repeated: an unknown
  renewal is `failed` `subscription_reconnect_required`, never re-sent;
- authority lost after the effect → `needs_attention`
  `system_command_authority_withdrawn` with no result kept;
- a cancelled or exhausted Job settles at the status read (`failed` if never
  started, `needs_attention` otherwise);
- plugin installation is atomic and never unknown.

One active command per scope (a person's test or plan read of one Provider in
one Space, one subscription quota read per Provider, one install per plugin,
one instance backup); a second is 409 `system_command_busy`, with the active
command's id when it is the same person's in the same Space (`error.metadata`
`{code, command_id}` on the 409 `operation_conflict`). Only the plan read's
browser client joins that command through its status read
(`systemCommandJoiningOwnActive`, Provider Policy); a joined plan read that
ended for an earlier connection revision (`plan_source_changed`) is followed
by at most one new submission after it is terminal. Terminal writes drop a webhook's
event payload.

**Secrets.** Provider API keys only reach `credentials.secret_ref` through the
store's encryption (ADR 0008); outputs carry `SecretResponseGuards`; no intent,
Job payload, audit context or receipt holds one. The request fingerprint
replaces `api_key`, `proxy_url`, `managed_host_proxy_url` and a webhook
`target_url` with an HMAC under the instance's Provider master key
(`fingerprintInput`), so a stored fingerprint never derives from a secret a
person typed, even one validation then refused.

**Exemption.** `POST /api/v1/providers/subscriptions/login/input` — the instance
admin's keystrokes into the live in-process OAuth login — is an exact transport
exemption (nothing persisted or replayed). The login stream itself is a
reviewed stateful GET (cross-site checked, instance admin, interactive).

Narrowings against legacy: results that were synchronous (connection test, plan
usage, subscription quota, plugin installation `{install,item}`, manual backup
name, webhook delivery) are read from the command status; browser helpers poll
exactly that command with a bounded window and never resubmit. Deletes answer
200 with `{..., deleted|removed|revoked|disabled: true}` instead of 204. Webhook
policy refusals are 409/422 refusals (were 403/413). A deployer-offline update is
409 `deployer_offline` (was 503).

`capture.file` is the first named person-scoped core command. Its strict keyed
`POST /me/filings` adapter and generic action share canonical personal receipt
storage. `admission: {kind: 'person'}` is server-only and closed to reviewed,
ungrantable human commands; it cannot accompany approval, placement or Run
preparation. Core validates the active person independently of the browsed
Space, locates their real owned Personal Space for audit/receipt storage, and
never turns that locator into destination authority. Filing pins all discovered
Project audiences before people, memberships and content roots, rechecks its
closure, requires ownership/full access to the canonical personal capture and
current destination Project writer authority. The existing filing/Note writer
joins core's transaction. Cached output rechecks capture, Project and Note
access; new keys cannot file an already filed capture.

Agent attention read markers and cross-Space retrieval remain legacy. They do
not inherit filing's closed person admission until their own complete domain
admission and replay contracts are migrated.

Reuse / Dependency Check: extends the existing OperationExecutor, Zod contracts,
formal REST adapter, branded transaction and canonical filing/Note writers;
reuses Project audience and Source-release closure locks. No dependency added;
third-party evaluation is inapplicable to Rainver authorization semantics.

Task editing is exposed as one `task.update` action for both parent Tasks and
subtasks: the Agent tool schema is projected to title and/or nullable
description, while a person's `PATCH /tasks/:id` keeps the full contract. It is
a core-owned command with current Task grants, Project writer checks and
origin-gated `task.content.update` policy, using the same Task repository as
Board edits.

### Workspace completion response compatibility

`workspace.change.get` returns optional nullable `lifecycle` alongside legacy
`progress` and `integration_status`. The lifecycle has a stable integration
`operation_id`, `phase`, exact workspace/generation/base/source/target/landing,
publication status and source cleanup key. `merged`/`no_changes` still complete
publication; a temporary lifecycle completes only after confirmed reclamation.
An Agent must report an outstanding cleanup phase accurately, and must not retry
prepare/publish to recover cleanup. Existing Jobs continue cleanup independently;
the publishing Agent's own cwd is never an awaited prerequisite for its reply.
Historical responses may omit lifecycle, which is not proof of resource release.


Workspace retention responses may include `preserved_commit` / `recovery_ref`
for a failed/cancelled temporary source retained under an exact durable recovery
pin. The CLI's ordinary JSON read displays these fields; checkpoint remains a
private save, and neither preservation nor slot reuse publishes the saved batch.
The internal Host cleanup frame's optional `preserve_commit` is server-owned,
capability-gated and exact-tip fenced; it is not an Agent discard command.

### Targeted Publication commands

`publication.create`, `publication.import`, and `publication.revoke` are
human-only core commands over the existing `PublicationService` and snapshot
registry. Retained `/publications` POST URLs are formal adapters; generic action
URLs share their key namespace and current authorization. Inputs are strict;
outputs preserve the existing Publication/import shapes within the core
`status`/`data` envelope. Import receipts permit a null resource ID for another
member's existing private copy. Source ownership/full read, all explicit target
memberships, immutable hash/version checks and canonical Memory import provenance
remain required. No approval mapping or Agent grant is enabled by this family.

### Skills and bounded authorization decisions

Skills exposes `skill.binding.propose`, `skill.review.propose`,
`skill.overlay.upsert`, `skill.source.scan`, `skill.source.preview` and
`skill.source.import`. Existing URLs are formal keyed adapters. Binding/review
commands create the existing canonical Proposals (receipts name their IDs);
they do not apply content or require approval of creating a Proposal. New review
creation is 201, existing pending review is 200, and core receipts preserve that
status on replay. Source commands return 202 with a single-attempt Job; the
owning source reader releases its result under current person/Host authority.
Retained import URLs accept up to5 MiB for bounded base64 package bytes.
Generic command JSON has a36 MiB transport ceiling for Activity uploads; Skill
schema/package limits remain unchanged.
No Agent surface or production approval mapping is added.

`policy.authorization_request.approve` / `.reject` adapt the existing owner-only
URLs to the canonical transaction-aware AuthorizationRequest writer. Approval
checks the requester's own Run/Agent/Room/Project/Folder reach and the deciding
owner separately; it never substitutes the approver for the requester. Grant,
decision, required audit and reconcile Job are atomic. Rejection is still
available after requester exit. The typed browser API rereads the decided
request through the existing Run request list. These commands do not enable
Proposal/Bundle mappings, which remain on their existing owner paths.

Focus classification, Graph private view-state and Learning's objective/item/
mastery writes now use seven human-only core commands. Their retained adapters
reuse `operations/routeAdapter.ts`; strict schemas, policy registry
and typed clients share the canonical operation keys. Focus/Learning retain their
actual transaction writers and reuse Source release locks for the full reference
closure before policy/effects and cached-result release. Classification grants
no reach; private Graph scope strings are not access references. See the Graph
and Spaced Repetition guides and Plan05's third-batch continuation.

The cross-Space retrieval owner also registers the human-only
`space.egress_notifications.update` command. Its retained PATCH binds the URL
Space through the shared adapter's `spaceParam`; generic input must match the
actor's Space. It uses the existing `space.settings.update` policy, current
owner/admin authority on first use and replay, and the canonical queryable
setting/notification writer. It does not turn any `/me` stateful reader into an
exempt GET or grant cross-Space authority to the Space-scoped operation core.


### Personal grant and attention commands

The retained POST grant preview/create/revoke URLs execute
`personal_memory_grant.preview|create|revoke`; attention views POST and
read-state PATCH execute `attention.views.record` and
`attention.read_state.change`. All five require an explicit Idempotency-Key,
strict protocol DTOs and human person admission. Their real owned Personal
Space stores policy audit/receipts only; it supplies no target authorization.
The typed clients unwrap success envelopes; attention conflicts carry the
canonical current state in `error.metadata.current`.

Grant creation pins the target Run/Agent Project/share/Folder/Room closure,
active granting person and current non-oversight Run read, then owned Personal
Space and sorted existing grant rows. Revocation needs the active grant owner,
including after target exit, and exclusively locks the grant; delivery's
conditional used transition is preserved. Domain events, state, mandatory audit
and receipt share one transaction. Replay rechecks current target authority
and usable grant state; revoke replay rechecks the owner.

Attention discovers the connected Run/Task/Proposal/Room/Session closure and
subject revisions before locking, pins canonical audiences/person/root/grants,
then message/authorization/merge rows, and rediscovers drift. Both canonical
writers join the core transaction. POST views writes real read decisions;
neither method is exempt. Replay reauthorizes visible subjects and never
overwrites a later manual unread. These commands add no external IO or Job.
Grant acquisition and derived egress retain their existing Source/consent and
proposal gates; no Memory applier or linked approval mapping is added.

### Calendar event creation

The Calendar POST and the conversation Agent's `calendar.event.create`
share one durable command and the CalendarService. The Agent needs a direct
human conversation with current message authority and a live Run grant. Its
confirmed calendar type must match the Run Space. Agent receipts are scoped to
that Run. The locked session, Room, Agent, calendar authority and applicable
Run context taint gate execution and replay. See the
[Calendar module](../modules/calendar.md#agent-creation) for the Household
audience and creator provenance.

### Library link saving

`library.link.save` (durable core command, policy `library.link.save`) and
`library.link.status` (read, policy `library.link.read`) are granted only to
the person's own Web personal Assistant (no Room, Project or delegation) and
both executors recheck that entry. Save requires the person's current direct
`user` message containing the exact link (no shortened path, query or
fragment), keeps the person's own hand-saved personal item, and optionally adds
a private Project link in the Assistant's Space; it never shares. Both tools
name only links the person saved by hand: save refuses an address whose
personal slot is a Source subscription's item (`library_link_other_source`);
status answers any item not saved by hand as no match. With the Space's
model egress off, save, receipt replay and status are refused. Status releases
what it names through the personal model channel (`personalSourceRelease`,
recorded as Session model context and Agent reads). Receipts and replay are
released only to the same person's personal Assistant without oversight. See the
[Library module](../modules/library.md#saving-links-from-a-conversation).

### Files

`file.list`, `file.get` (queries), `file.import`, `file.add` and `file.share.propose` (commands, gate class `exposure`
for the last) are the file actions of a conversation Agent; the first four are also a person's. The conversation of a
Project is offered all five, the Web personal Assistant the first three for the person's own Reading, a delegated Agent
none (`PROJECT_FILE_TOOL_ALLOWANCE`). The executors recheck the turn and its place on every call and replay, so an
allowance grants nothing by itself. Receipts of a turn lie under one authority (`agent-files:<run>`), from which its
bound of five writes to a Project is counted; `lockBeforeActor` holds the turn meanwhile. `releaseGate` applies the
Space's model egress and records the Agent read. `file_share` is a private, owner-only Proposal, decided on its card. See
[Files](../modules/files.md#agents).

### Annotations and the note of a document

`reader.annotation.list`, `reader.note.read` (queries), `reader.annotation.add`, `reader.annotation.comment`,
`reader.annotation.note` and `reader.note.organise` (commands) are for a conversation Agent only; a person has the
Reader's own commands. They follow the file actions above: the same admission of the turn, offered with them in a
Project's conversation and to the Web personal Assistant (`READER_TOOL_ALLOWANCE`), receipts under one authority
(`agent-reader:<run>`), twenty writes a turn. A quote is shown only when the server found it in the PDF; when it was
not looked for yet, the query asks for `prepare`, which reads the pages outside the transaction. See
[Reader](READER.md#what-an-agent-can-do-with-annotations).

### Questions about a PDF

`reader.question.ask`, `reader.question.forget` and `reader.answer.save` are a person's commands and no Agent has
them. `ask` reads the PDF before its transaction, then asks every gate again in it and queues one closed Run in the person's Personal Space; its receipt
holds the id and not the question. `forget` empties that Run. `save` takes the answer's origin from a finished question of
the same person about the same document, and writes through the Reader's annotation and note writers. See
[Reader](READER.md#questions-about-a-pdf).

### Personal cross-Space retrieval commands

The five retained `/me/retrieval` POSTs execute `personal.retrieval.search`,
`resolve`, `summary.store`, `egress.disclose` and `fused.store` (each under the
`personal.retrieval` prefix). All require strict DTOs and an explicit retry key;
search persists pointers and resolve writes B11 audit, so both are core commands.
Person admission uses the owned Personal Space only for audit/receipts. The
canonical retrieval owner discovers every source/destination before one global
Project/audience, person/Space, Folder/root/grant/Source, extension/lineage lock
sequence and rechecks drift. Search is lexical without provider IO and rereads
content after locking. Stored Artifact metadata records each pointer's original
required access level, preserving legitimate summary-only storage while refusing
a full-derived body after demotion; older unmarked artifacts require full access. Current source authority gates replay and ordinary
Artifact/Reader reads of stored summaries/conclusions; unresolved fresh pointers
remain unresolved. Summary placement, disclosure settings, fused provenance,
egress notifications, B11/policy audit and receipt retain one transaction.
Reuse / Dependency Check: existing executor/person admission, retrieval/Source
release closure, adapters, Artifact writer and typed operation client; no new
dependency, engine, Job, Memory writer or approval mapping.

The human-only Research strategy `research.strategy.materialize` and
`research.strategy.activate` commands retain their two POST URLs as formal core
adapters and require a transport key. Their canonical writers, both original
Source/binding policy gates, audit and receipt share one transaction; current
Project/Source/provenance authority is rechecked on replay. They enable no Agent
grant or approval mapping. See [Research calls](PROJECT_RESEARCH_CALLS.md#query-strategy-human-commands).

### Activity file and voice capture command

Human-only `activity.upload` and its retained multipart URL use strict inputs,
an explicit key, canonical current creation/replay authority, mandatory audit
and a single-attempt Job. The202 output reserves an Activity id and names its
Job; it never claims a stored Activity. Generic JSON accepts the same bounded
file bytes as base64. The owner worker stores the file outside transactions
and atomically commits Activity/audit/Job completion under current authority/
claim. Generic Job views withhold private byte input and results. See
[Activity](../modules/activity.md#file-and-voice-upload) for bounds, exact byte
payload ownership, uncertain-start and cleanup limits. P4 is unchanged.

### Note properties, tags and to-dos

`conversation.notes.read` accepts `include_metadata: true` on an explicit
`notes.get` request. It returns the active type definitions, field values and
tags through the Note's regular conversation release path.
`knowledge.note.update` accepts a single `changes.metadata` property, tag
or to-do change after an explicit read of the destination. Use the field
revision supplied with its value, or zero for a field without a value.
For to-dos use the body item's stable block ID. Human-only type choices,
templates, history restoration and private Note grants are not agent inputs.
